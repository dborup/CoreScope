package main

// Issue #2114 part 1: Node › Reach selects its rows with the packet store's
// help when the window is in memory. Every test here compares the memory
// answer with the database scan on the same data: they must be identical,
// rows, SNR bits and truncation included, or the memory path must decline.
// Sized to run in well under a minute together under -race.

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

const reach2114Fixture = "e2e-fixture.db"

// reach2114Prepare gives a fixture copy what production has and the fixture
// lacks: transmissions.last_seen (#1690) and the (transmission_id,
// timestamp) index (dbschema), so the memory read runs the production plan.
func reach2114Prepare(t testing.TB, conn *sql.DB, fillLastSeen bool) {
	t.Helper()
	qs := []string{`ALTER TABLE transmissions ADD COLUMN last_seen INTEGER`}
	if fillLastSeen {
		qs = append(qs, `UPDATE transmissions SET last_seen = COALESCE((SELECT MAX(timestamp) FROM observations o WHERE o.transmission_id = transmissions.id), CAST(strftime('%s', first_seen) AS INTEGER))`)
	}
	qs = append(qs,
		`CREATE INDEX idx_transmissions_last_seen ON transmissions(last_seen)`,
		`CREATE INDEX IF NOT EXISTS idx_observations_tx_ts ON observations(transmission_id, timestamp)`)
	for _, q := range qs {
		if _, err := conn.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
}

// reach2114FixtureCopy copies the e2e fixture and prepares it.
func reach2114FixtureCopy(t testing.TB) string {
	t.Helper()
	path := rpm2CopyFile(t, filepath.Join("..", "..", "test-fixtures", reach2114Fixture))
	conn, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	reach2114Prepare(t, conn, true)
	return path
}

// reach2114Server opens path and loads a store the way the server does.
func reach2114Server(t testing.TB, path string, pcfg *PacketStoreConfig, cfg *Config) *Server {
	t.Helper()
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	store := NewPacketStore(db, pcfg)
	store.graph.Store(loadNeighborEdgesFromDB(db.conn)) // main.go order: graph before packets
	if err := store.RunStartupLoad(500); err != nil {
		t.Fatal(err)
	}
	store.hashMigrationComplete.Store(true) // main.go runs it after the load
	if cfg == nil {
		cfg = &Config{}
	}
	srv := &Server{store: store, db: db, cfg: cfg, perfStats: NewPerfStats()}
	reach2114Late(t, srv)
	return srv
}

// reach2114Late builds the late set for the store's edge now, as the
// refresher does (no set when memory is not eligible).
func reach2114Late(t testing.TB, srv *Server) {
	t.Helper()
	var edge time.Time
	var ok bool
	srv.store.withRLock(func() { edge, ok = srv.store.reachEdgeLocked() })
	if !ok || !srv.reachMemoryEligible() {
		srv.reachLate.v.Store(nil)
		return
	}
	if err := srv.buildReachLate(context.Background(), edge, time.Now()); err != nil {
		t.Fatal(err)
	}
}

// reach2114Targets returns every node with reliable tokens.
func reach2114Targets(t testing.TB, srv *Server) map[string]map[string]bool {
	t.Helper()
	nodes, pm, ok := srv.store.getCachedNodesAndPMOK()
	if !ok {
		t.Fatal("node snapshot unavailable")
	}
	out := map[string]map[string]bool{}
	for _, n := range nodes {
		pk := strings.ToLower(n.PublicKey)
		if toks := reliableTokens(pk, pm); len(toks) > 0 {
			out[pk] = toks
		}
	}
	if len(out) == 0 {
		t.Fatal("no node has a reliable token")
	}
	return out
}

// reach2114Sample returns every step-th target in pubkey order.
func reach2114Sample(targets map[string]map[string]bool, step int) []string {
	keys := make([]string, 0, len(targets))
	for pk := range targets {
		keys = append(keys, pk)
	}
	slices.Sort(keys)
	var out []string
	for i := 0; i < len(keys); i += step {
		out = append(out, keys[i])
	}
	return out
}

// reach2114Compare runs both selections for one window. It fails on any
// difference and reports whether memory answered and with how many rows.
func reach2114Compare(t testing.TB, srv *Server, label string, tokens map[string]bool, since int64) (bool, int) {
	t.Helper()
	ctx := context.Background()
	mem, memSel, ok := srv.reachRowsFromMemory(ctx, tokens, since)
	reachMemoryOff.Store(true)
	db, dbSel, err := srv.scanReachRows(ctx, tokens, since)
	reachMemoryOff.Store(false)
	if err != nil {
		t.Fatalf("%s: db scan: %v", label, err)
	}
	if !ok {
		return false, 0
	}
	if memSel != dbSel || len(mem) != len(db) || !reflect.DeepEqual(mem, db) {
		t.Fatalf("%s since=%d: memory %d rows %+v, database %d rows %+v\nmemory: %+v\ndatabase: %+v",
			label, since, len(mem), memSel, len(db), dbSel, reach2114Head(mem), reach2114Head(db))
	}
	return true, len(mem)
}

func reach2114Head(r []pathRow) []pathRow { return r[:min(len(r), 6)] }

// reach2114Writer opens a second connection that writes as the ingestor.
func reach2114Writer(t testing.TB, path string) *sql.DB {
	t.Helper()
	w, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.Close() })
	return w
}

// reach2114Max returns the highest transmission and observation ids.
func reach2114Max(w *sql.DB) (tx, obs int) {
	w.QueryRow(`SELECT MAX(id) FROM transmissions`).Scan(&tx)
	w.QueryRow(`SELECT MAX(id) FROM observations`).Scan(&obs)
	return tx, obs
}

// reach2114Path returns the path of the first observation that has one.
func reach2114Path(t testing.TB, w *sql.DB) (pj string) {
	t.Helper()
	if err := w.QueryRow(`SELECT path_json FROM observations WHERE path_json != '[]' ORDER BY id LIMIT 1`).Scan(&pj); err != nil {
		t.Fatal(err)
	}
	return pj
}

// reach2114Tx and reach2114Obs write one row as the ingestor does.
func reach2114Tx(t testing.TB, w *sql.DB, id int, hash string, first time.Time, lastSeen int64) {
	t.Helper()
	if _, err := w.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen) VALUES (?,'0100',?,?,1,1,1,'{}',?)`,
		id, hash, first.UTC().Format(time.RFC3339), lastSeen); err != nil {
		t.Fatal(err)
	}
}

func reach2114Obs(t testing.TB, w *sql.DB, id, tx int, observer interface{}, snr float64, path string, ts int64) {
	t.Helper()
	if _, err := w.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,?,'rx',?,-80,?,?)`,
		id, tx, observer, snr, path, ts); err != nil {
		t.Fatal(err)
	}
}

// reach2114TargetFor returns a target whose token is a hop of path_json.
func reach2114TargetFor(t testing.TB, srv *Server, pathJSON string) map[string]bool {
	t.Helper()
	var hops []string
	json.Unmarshal([]byte(pathJSON), &hops)
	targets := reach2114Targets(t, srv)
	for _, pk := range reach2114Sample(targets, 1) {
		for _, h := range hops {
			if targets[pk][strings.ToUpper(h)] {
				return targets[pk]
			}
		}
	}
	t.Fatalf("no target has a hop of %s", pathJSON)
	return nil
}

// TestReachMemoryMatchesDatabase_Fixture: a sample of the fixture's nodes,
// windows at every 50th observation time and at both sides of each, with
// and without the row cap.
func TestReachMemoryMatchesDatabase_Fixture(t *testing.T) {
	srv := reach2114Server(t, reach2114FixtureCopy(t), nil, nil)
	targets := reach2114Targets(t, srv)
	var stamps []int64
	rows, err := srv.db.conn.Query(`SELECT DISTINCT timestamp FROM observations ORDER BY timestamp`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var ts int64
		if err := rows.Scan(&ts); err != nil {
			t.Fatal(err)
		}
		stamps = append(stamps, ts)
	}
	rows.Close()
	var sinces []int64
	for i := 0; i < len(stamps); i += 50 {
		sinces = append(sinces, stamps[i]-1, stamps[i], stamps[i]+1)
	}
	sinces = append(sinces, stamps[len(stamps)-1]+1, time.Now().Unix()-30*86400)
	keys := reach2114Sample(targets, 16)

	for _, limit := range []int{reachScanRowLimit, 3} {
		t.Run(fmt.Sprintf("limit=%d", limit), func(t *testing.T) {
			defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
			reachScanRowLimit = limit
			served, nonEmpty := 0, 0
			for _, pk := range keys {
				for _, since := range sinces {
					if ok, n := reach2114Compare(t, srv, pk[:8], targets[pk], since); ok {
						served++
						if n > 0 {
							nonEmpty++
						}
					}
				}
			}
			t.Logf("%d nodes × %d windows: memory answered %d (%d with rows)", len(keys), len(sinces), served, nonEmpty)
			if nonEmpty == 0 {
				t.Fatal("memory answered no window with rows: the comparison proves nothing")
			}
		})
	}
}

// reach2114Synthetic fills a fixture copy (its nodes and observers) with
// generated traffic relative to now: paths of 1-3 byte hops, tokens in
// either case, SNRs that are not multiples of 0.25, TX reports, adverts
// whose from_pubkey is upper case, late receptions (up to 40 h after
// first_seen), clock skew, and pairs of rows without an observer on the same
// path (the database keeps both, the store one). Up to maxObs observations
// per transmission.
func reach2114Synthetic(t testing.TB, nTx, maxObs int, seed uint64) (path string, now time.Time) {
	t.Helper()
	path = rpm2CopyFile(t, filepath.Join("..", "..", "test-fixtures", reach2114Fixture))
	conn, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	mustExec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := conn.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	mustExec(`DELETE FROM observations`)
	mustExec(`DELETE FROM transmissions`)
	reach2114Prepare(t, conn, false)
	var relays, observers []string
	var observerIdx []int64
	rs, err := conn.Query(`SELECT public_key FROM nodes WHERE role IN ('repeater','room') ORDER BY public_key`)
	if err != nil {
		t.Fatal(err)
	}
	for rs.Next() {
		var pk string
		rs.Scan(&pk)
		relays = append(relays, strings.ToUpper(pk))
	}
	rs.Close()
	rs, err = conn.Query(`SELECT rowid, id FROM observers ORDER BY rowid`)
	if err != nil {
		t.Fatal(err)
	}
	for rs.Next() {
		var idx int64
		var id string
		rs.Scan(&idx, &id)
		observerIdx = append(observerIdx, idx)
		observers = append(observers, id)
	}
	rs.Close()

	r := rand.New(rand.NewPCG(seed, 2114))
	now = time.Now().UTC().Truncate(time.Second)
	mustExec(`BEGIN`)
	txStmt, err := conn.Prepare(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, from_pubkey, last_seen) VALUES (?,?,?,?,?,?,1,'{}',?,?)`)
	if err != nil {
		t.Fatal(err)
	}
	defer txStmt.Close()
	obsStmt, err := conn.Prepare(`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,?,?,?,?,?,?)`)
	if err != nil {
		t.Fatal(err)
	}
	defer obsStmt.Close()
	obsID := 0
	for i := 1; i <= nTx; i++ {
		first := now.Add(-time.Duration(r.Int64N(int64(80 * time.Hour))))
		width := 1 + r.IntN(3)
		hops := r.IntN(6)
		var path []string
		for h := 0; h < hops; h++ {
			tok := relays[r.IntN(len(relays))][:2*width]
			if r.IntN(10) == 0 {
				tok = strings.ToLower(tok)
			}
			path = append(path, tok)
		}
		pt, from := []int{1, 2, 5, 4, 4}[r.IntN(5)], interface{}(nil)
		if pt == 4 {
			from = relays[r.IntN(len(relays))] // upper case: the scan lowers it
		}
		type obs struct {
			idx  interface{}
			path string
			ts   int64
		}
		var list []obs
		nObs := 1 + r.IntN(min(maxObs, len(observerIdx)))
		perm := r.Perm(len(observerIdx))
		for j := 0; j < nObs; j++ {
			n := len(path)
			if n > 0 {
				n = 1 + r.IntN(n) // a prefix: nearer observers hear fewer hops
			}
			pj, _ := json.Marshal(path[:n])
			if path == nil {
				pj = []byte("[]")
			}
			ts := first.Unix() + r.Int64N(120)
			switch r.IntN(40) {
			case 0: // late: heard again long after first_seen
				ts = first.Unix() + 3600 + r.Int64N(40*3600)
			case 1: // observer clock behind
				ts = first.Unix() - 30
			}
			list = append(list, obs{observerIdx[perm[j]], string(pj), ts})
		}
		if r.IntN(25) == 0 { // two rows with no observer on one path
			pj, _ := json.Marshal(path)
			if path == nil {
				pj = []byte("[]")
			}
			list = append(list, obs{nil, string(pj), first.Unix() + 5}, obs{nil, string(pj), first.Unix() + 9})
		}
		last := first.Unix()
		for _, o := range list {
			last = max(last, o.ts)
		}
		if _, err := txStmt.Exec(i, "0100", fmt.Sprintf("syn%07d", i), first.Format(time.RFC3339), 1, pt, from, last); err != nil {
			t.Fatal(err)
		}
		for _, o := range list {
			obsID++
			dir := "rx"
			if r.IntN(30) == 0 {
				dir = "TX"
			}
			snr := float64(r.IntN(400)-200)/10 + 0.013
			if _, err := obsStmt.Exec(obsID, i, o.idx, dir, snr, -90.0, o.path, o.ts); err != nil {
				t.Fatal(err)
			}
		}
	}
	mustExec(`COMMIT`)
	return path, now
}

// reach2114Windows are window starts relative to now: inside 48 h, at the
// 48 h retention edge, and beyond it.
var reach2114Windows = []time.Duration{time.Hour, 6 * time.Hour, 24 * time.Hour, 47 * time.Hour, 72 * time.Hour, 30 * 24 * time.Hour}

// TestReachMemoryMatchesDatabase_Synthetic: unlimited retention, a sample
// of the nodes, every window, with and without the cap. The rows without an
// observer that the store keeps once come back twice, as the scan has them.
func TestReachMemoryMatchesDatabase_Synthetic(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 6, 1)
	srv := reach2114Server(t, path, nil, nil)
	targets := reach2114Targets(t, srv)
	keys := reach2114Sample(targets, 6)
	for _, limit := range []int{reachScanRowLimit, 7} {
		t.Run(fmt.Sprintf("limit=%d", limit), func(t *testing.T) {
			defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
			reachScanRowLimit = limit
			served, overCap := 0, 0
			for _, pk := range keys {
				for _, w := range reach2114Windows {
					since := now.Add(-w).Unix()
					if ok, _ := reach2114Compare(t, srv, pk[:8]+" "+w.String(), targets[pk], since); ok {
						served++
						continue
					}
					// Unlimited retention covers every window: memory declines
					// only above the cap, where the scan answers (review 4, F5).
					reachMemoryOff.Store(true)
					_, dbSel, err := srv.scanReachRows(context.Background(), targets[pk], since)
					reachMemoryOff.Store(false)
					if err != nil || !dbSel.truncated {
						t.Fatalf("%s %s: memory declined a window the scan does not truncate (err %v)", pk[:8], w, err)
					}
					overCap++
				}
			}
			t.Logf("%d windows identical, %d over the cap answered by the scan", served, overCap)
			if served == 0 || (limit < 100 && overCap == 0) {
				t.Fatalf("served %d, over the cap %d: the sweep proves nothing", served, overCap)
			}
		})
	}
}

// TestReachMemory_RetentionEvictionAndLateRows: 48 h of memory. Windows
// inside it are answered from memory, including late receptions of evicted
// transmissions (the late set; TestReachMemory_RowsAfterTheLoad adds one the
// poller skipped); windows beyond it go to the database.
func TestReachMemory_RetentionEvictionAndLateRows(t *testing.T) {
	path, now := reach2114Synthetic(t, 500, 6, 2)
	srv := reach2114Server(t, path, &PacketStoreConfig{RetentionHours: 48}, nil)
	store := srv.store
	store.mu.Lock()
	evicted := store.EvictStale()
	store.mu.Unlock()
	if evicted == 0 {
		t.Fatal("the test needs evicted transmissions")
	}

	targets := reach2114Targets(t, srv)
	servedInside, declinedBeyond := 0, 0
	for _, pk := range reach2114Sample(targets, 6) {
		for _, w := range reach2114Windows {
			ok, _ := reach2114Compare(t, srv, pk[:8]+" "+w.String(), targets[pk], now.Add(-w).Unix())
			switch {
			case w <= 47*time.Hour && !ok:
				t.Fatalf("%s %s: inside retention, memory declined", pk[:8], w)
			case w > 48*time.Hour && ok:
				t.Fatalf("%s %s: beyond retention, memory answered", pk[:8], w)
			case ok:
				servedInside++
			default:
				declinedBeyond++
			}
		}
	}
	t.Logf("inside 48 h: %d identical from memory; beyond: %d from the database", servedInside, declinedBeyond)
}

// TestReachMemory_HashMerges: an in-memory hash merge drops a duplicate the
// database keeps under the merged-away transmission until the ingestor
// merges it; and an ingestor merge moves rows to a transmission the store
// does not know holds them. Both stay identical.
func TestReachMemory_HashMerges(t *testing.T) {
	path, now := reach2114Synthetic(t, 200, 6, 16)
	w := reach2114Writer(t, path)
	maxTx, maxObs := reach2114Max(w)
	pj := reach2114Path(t, w)
	// Two pairs (winner, loser), the winner an hour older than the window,
	// the loser's row in it. Pair 0 is merged by the ingestor: the winner's
	// row has another path and the loser's row (another observer) moves to
	// it. Pair 1 is merged in memory: the loser's row is the same observer
	// and path as the winner's, a duplicate the store drops.
	ts := now.Add(-time.Hour).Unix()
	type row struct {
		observer int
		path     string
	}
	pairs := [][2]row{{{1, "[]"}, {2, pj}}, {{1, pj}, {1, pj}}, {{3, pj}, {3, pj}}}
	for k, pair := range pairs {
		for j, r := range pair {
			id := maxTx + 1 + 2*k + j
			at := ts - 3600*int64(1-j)
			reach2114Tx(t, w, id, fmt.Sprintf("merge%d%d", k, j), time.Unix(at, 0), at)
			reach2114Obs(t, w, maxObs+1+2*k+j, id, r.observer, 1.5+float64(j), r.path, at)
		}
	}
	srv := reach2114Server(t, path, nil, nil)
	toks := reach2114TargetFor(t, srv, pj)
	since := ts - 60
	_, before := reach2114Compare(t, srv, "before", toks, since)

	// In memory: the second and third pairs merge, one after the other; each
	// loser's row is a duplicate, and the first stays named (review 3, R4).
	store := srv.store
	for _, winner := range []int{maxTx + 3, maxTx + 5} {
		store.withLock(func() {
			l := store.byTxID[winner+1]
			store.applyContentHashUpdates([]hashUpdate{{tx: l, oldHash: l.Hash, newHash: store.byTxID[winner].Hash}})
		})
	}
	if store.byTxID[maxTx+4] != nil || store.byTxID[maxTx+6] != nil || len(store.reachMerged) != 2 {
		t.Fatal("the in-memory merge did not happen")
	}
	if ok, n := reach2114Compare(t, srv, "memory merge", toks, since); !ok || n != before {
		t.Fatalf("after the in-memory merge: served=%v rows %d, want %d", ok, n, before)
	}
	// In the database: the first pair merges as the ingestor does; the store
	// still holds both.
	for _, q := range []string{
		fmt.Sprintf(`UPDATE OR IGNORE observations SET transmission_id = %d WHERE transmission_id = %d`, maxTx+1, maxTx+2),
		fmt.Sprintf(`DELETE FROM observations WHERE transmission_id = %d`, maxTx+2),
		fmt.Sprintf(`DELETE FROM transmissions WHERE id = %d`, maxTx+2),
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	if ok, n := reach2114Compare(t, srv, "database merge", toks, since); !ok || n != before {
		t.Fatalf("after the database merge: served=%v rows %d, want %d", ok, n, before)
	}
}

// TestReachMemory_MergeWinnerTookEarlierFirstSeen: an in-memory merge gives
// the winner (the lower id) the loser's earlier first_seen, and the store
// re-sorts it into the head. Retention eviction then removes the winner while
// its database row, with its own later first_seen, is past the edge: the
// query for transmissions older than the edge does not find it, so the merge
// must name it.
func TestReachMemory_MergeWinnerTookEarlierFirstSeen(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 6, 18)
	w := reach2114Writer(t, path)
	maxTx, maxObs := reach2114Max(w)
	pj := reach2114Path(t, w)
	winnerAt := now.Add(-47 * time.Hour)
	loserAt := now.Add(-49 * time.Hour)
	late := now.Add(-time.Hour)
	reach2114Tx(t, w, maxTx+1, "mergewin", winnerAt, winnerAt.Unix())
	reach2114Tx(t, w, maxTx+2, "mergelose", loserAt, late.Unix())
	reach2114Obs(t, w, maxObs+1, maxTx+1, 1, 1.5, pj, winnerAt.Unix())
	reach2114Obs(t, w, maxObs+2, maxTx+2, 2, 2.5, "[]", loserAt.Unix())
	reach2114Obs(t, w, maxObs+3, maxTx+2, 2, 3.5, pj, late.Unix())
	srv := reach2114Server(t, path, &PacketStoreConfig{RetentionHours: 48}, nil)
	store := srv.store
	if store.byTxID[maxTx+1] == nil || store.byTxID[maxTx+2] == nil {
		t.Fatal("both transmissions should be loaded")
	}
	store.withLock(func() {
		l := store.byTxID[maxTx+2]
		store.applyContentHashUpdates([]hashUpdate{{tx: l, oldHash: l.Hash, newHash: store.byTxID[maxTx+1].Hash}})
	})
	if wtx := store.byTxID[maxTx+1]; wtx == nil || store.byTxID[maxTx+2] != nil || wtx.FirstSeen != loserAt.Format(time.RFC3339) {
		t.Fatal("the merge should keep the winner with the loser's first_seen")
	}
	store.mu.Lock()
	store.EvictStale()
	store.mu.Unlock()
	if store.byTxID[maxTx+1] != nil {
		t.Fatal("the winner should be evicted at the loser's first_seen")
	}
	toks := reach2114TargetFor(t, srv, pj)
	since := winnerAt.Add(-10 * time.Minute).Unix()
	if ok, n := reach2114Compare(t, srv, "winner evicted", toks, since); !ok || n == 0 {
		t.Fatalf("served=%v rows=%d, want the winner's row from memory", ok, n)
	}
}

// TestReachMemory_EmptyPathBackfilled: the ingestor's path_json backfill
// fills a path the store read empty (review F2). Memory reads that
// transmission's rows from the database and stays identical.
func TestReachMemory_EmptyPathBackfilled(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 6, 11)
	w := reach2114Writer(t, path)
	var oid int
	var pj string
	// The transmission's only observation: nothing else names it.
	if err := w.QueryRow(`SELECT o.id, o.path_json FROM observations o WHERE o.path_json != '[]' AND o.timestamp > ?
		AND (SELECT COUNT(*) FROM observations o2 WHERE o2.transmission_id = o.transmission_id) = 1 ORDER BY o.id LIMIT 1`, now.Add(-20*time.Hour).Unix()).Scan(&oid, &pj); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Exec(`UPDATE observations SET path_json = NULL WHERE id = ?`, oid); err != nil {
		t.Fatal(err)
	}
	srv := reach2114Server(t, path, nil, nil)
	toks := reach2114TargetFor(t, srv, pj)
	since := now.Add(-24 * time.Hour).Unix()
	_, before := reach2114Compare(t, srv, "before", toks, since)
	if _, err := w.Exec(`UPDATE observations SET path_json = ? WHERE id = ?`, pj, oid); err != nil {
		t.Fatal(err)
	}
	if ok, after := reach2114Compare(t, srv, "after", toks, since); !ok || after != before+1 {
		t.Fatalf("served=%v rows %d → %d, want the backfilled row", ok, before, after)
	}
}

// TestReachMemory_DeclinesWhenNotProvable: a merge during the scan, a store
// without proven coverage, a window before the edge and a schema without
// last_seen all leave the answer to the database.
func TestReachMemory_DeclinesWhenNotProvable(t *testing.T) {
	path, now := reach2114Synthetic(t, 300, 6, 3)
	srv := reach2114Server(t, path, nil, nil)
	var toks map[string]bool
	for _, toks = range reach2114Targets(t, srv) {
		break
	}
	since := now.Add(-24 * time.Hour).Unix()
	ctx := context.Background()
	if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); !ok {
		t.Fatal("baseline: memory should answer")
	}
	t.Run("hash migration running", func(t *testing.T) {
		srv.store.hashMigrationComplete.Store(false)
		defer srv.store.hashMigrationComplete.Store(true)
		if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); ok {
			t.Fatal("memory answered while the migration can still merge")
		}
	})
	t.Run("too many late receptions", func(t *testing.T) {
		defer func(orig int) { reachLateMax = orig; reach2114Late(t, srv) }(reachLateMax)
		reachLateMax = 0
		reach2114Late(t, srv)
		if _, _, ok := srv.reachRowsFromMemory(ctx, toks, now.Add(-time.Hour).Unix()); ok {
			t.Fatal("memory answered over the late-reception cap")
		}
	})
	t.Run("eviction during scan moves the edge past since", func(t *testing.T) {
		reachMemScanHook = func() {
			srv.store.mu.Lock()
			srv.store.analyticsHistory.evictedFrom = time.Unix(since+1, 0)
			srv.store.mu.Unlock()
		}
		defer func() { reachMemScanHook = nil }()
		if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); ok {
			t.Fatal("memory answered a window the edge passed")
		}
		if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since+1); ok {
			t.Fatal("memory answered with the late set of the old edge")
		}
		reach2114Late(t, srv) // the refresher's next pass
		if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since+1); !ok {
			t.Fatal("a window at the edge should be answered")
		}
	})
	t.Run("no proven coverage", func(t *testing.T) {
		s2 := reach2114Server(t, path, nil, nil)
		s2.store.mu.Lock()
		s2.store.retainedHistoryFrom = time.Time{}
		s2.store.mu.Unlock()
		if _, _, ok := s2.reachRowsFromMemory(ctx, toks, since); ok {
			t.Fatal("memory answered without proven coverage")
		}
	})
	t.Run("no last_seen", func(t *testing.T) {
		s3 := reach2114Server(t, rpm2CopyFile(t, filepath.Join("..", "..", "test-fixtures", reach2114Fixture)), nil, nil)
		if _, _, ok := s3.reachRowsFromMemory(ctx, toks, 0); ok {
			t.Fatal("memory answered on a schema without transmissions.last_seen")
		}
	})
}

// TestReachMemory_ReadQueryPlan: the read and the late receptions go
// through the indexes production has: observations by (transmission_id,
// timestamp) and by timestamp, never a scan of either table.
func TestReachMemory_ReadQueryPlan(t *testing.T) {
	path, _ := reach2114Synthetic(t, 50, 6, 17)
	srv := reach2114Server(t, path, nil, nil)
	like, likeArgs := reachLikeClause(map[string]bool{"AB": true})
	for _, q := range []struct {
		sql  string
		args []interface{}
		want []string
	}{
		{reachTxRowsSQL(like), append([]interface{}{"[1,2]", "[]", 0, 0, 0}, likeArgs...), []string{"idx_observations_tx_ts"}},
		{reachLateSQL, []interface{}{"2026-01-01T00:00:00", 0, 10}, []string{"idx_observations_timestamp"}},
	} {
		rs, err := srv.db.conn.Query(`EXPLAIN QUERY PLAN `+q.sql, q.args...)
		if err != nil {
			t.Fatal(err)
		}
		var plan []string
		for rs.Next() {
			var id, parent, notused int
			var detail string
			if err := rs.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		rs.Close()
		joined := strings.Join(plan, "\n")
		for _, want := range q.want {
			if !strings.Contains(joined, want) {
				t.Errorf("plan does not use %s:\n%s", want, joined)
			}
		}
		for _, line := range plan {
			if f := strings.Fields(line); len(f) >= 2 && f[0] == "SCAN" && slices.Contains([]string{"o", "t", "observations", "transmissions"}, f[1]) {
				t.Errorf("plan scans a table: %q\n%s", line, joined)
			}
		}
	}
}

// TestPathLikeAny_MatchesSQLiteLike: the memory match is SQLite's
// LIKE '%"TOK"%' (substring, ASCII case-insensitive) on random paths.
func TestPathLikeAny_MatchesSQLiteLike(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	r := rand.New(rand.NewPCG(7, 2114))
	alphabet := `"0123456789abcdefABCDEF,[] xé`
	randStr := func(n int) string {
		var b strings.Builder
		for i := 0; i < n; i++ {
			b.WriteString(string([]rune(alphabet)[r.IntN(len([]rune(alphabet)))]))
		}
		return b.String()
	}
	like := func(path, tok string) bool {
		var v bool
		if err := db.QueryRow(`SELECT ? LIKE ?`, path, `%"`+tok+`"%`).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	for i := 0; i < 2000; i++ {
		tok := strings.ToUpper(fmt.Sprintf("%x", r.IntN(1<<12)))
		other := strings.ToUpper(fmt.Sprintf("%x", r.IntN(1<<8)))
		path := randStr(r.IntN(24))
		if r.IntN(3) == 0 {
			ins := `"` + tok + `"`
			if r.IntN(2) == 0 {
				ins = strings.ToLower(ins)
			}
			at := r.IntN(len(path) + 1)
			path = path[:at] + ins + path[at:]
		}
		want := like(path, tok)
		if got := pathLikeAny(path, []string{tok}); got != want {
			t.Fatalf("path %q token %q: memory %v, LIKE %v", path, tok, got, want)
		}
		if got, want := pathLikeAny(path, []string{other, tok}), like(path, other) || want; got != want {
			t.Fatalf("path %q tokens %q %q: memory %v, LIKE %v", path, other, tok, got, want)
		}
	}
}

// TestNodeReach_EndpointFromMemoryIdentical: the whole answer of the
// endpoint, with a blacklisted neighbour and a hidden name prefix, is the
// same from memory and from the database, and the memory answer runs no
// window scan: the Go endpoint test that goes through the memory path
// (review F5).
func TestNodeReach_EndpointFromMemoryIdentical(t *testing.T) {
	path, _ := reach2114Synthetic(t, 600, 6, 4)
	probe := reach2114Server(t, path, nil, nil)
	keys := reach2114Sample(reach2114Targets(t, probe), 1)
	// Hide one identity by blacklist and one by name, both among the
	// neighbours of the first targets.
	cfg := &Config{NodeBlacklist: []string{keys[1]}}
	var hiddenName string
	probe.db.conn.QueryRow(`SELECT name FROM nodes WHERE public_key = ?`, keys[2]).Scan(&hiddenName)
	if hiddenName != "" {
		cfg.HiddenNamePrefixes = []string{hiddenName}
	}
	srv := reach2114Server(t, path, nil, cfg)
	resetReachState(t, srv)

	served := 0
	for _, pk := range keys[:min(len(keys), 12)] {
		for _, days := range []string{"1", "2", "7"} {
			url := "/api/nodes/" + pk + "/reach?days=" + days
			var mem, db string
			var memCode, dbCode int
			for attempt := 0; attempt < 3; attempt++ { // "since" moves with the clock second
				resetReachState(t, srv)
				scans, serves := reachDBScans.Load(), reachMemServes.Load()
				rr := serveReach(srv, url)
				mem, memCode = rr.Body.String(), rr.Code
				if memCode == 200 && (reachDBScans.Load() != scans || reachMemServes.Load() == serves) {
					t.Fatalf("%s: the memory answer ran the database scan (scans %d→%d)", url, scans, reachDBScans.Load())
				}
				resetReachState(t, srv)
				reachMemoryOff.Store(true)
				rr = serveReach(srv, url)
				reachMemoryOff.Store(false)
				db, dbCode = rr.Body.String(), rr.Code
				mem, db = reach2114Canonical(t, mem), reach2114Canonical(t, db)
				if mem == db {
					break
				}
			}
			if memCode != dbCode || mem != db {
				t.Fatalf("%s: memory %d %s\ndatabase %d %s", url, memCode, mem, dbCode, db)
			}
			if memCode == 200 {
				served++
			}
		}
	}
	if served == 0 {
		t.Fatal("no answer was served")
	}
	t.Logf("%d answers identical", served)
}

// reach2114Canonical orders links and direct observers by pubkey. The
// endpoint sorts them by count and leaves ties in map order, so two answers
// from the same path can list tied entries differently (true before #2114).
func reach2114Canonical(t *testing.T, body string) string {
	t.Helper()
	var r NodeReachResponse
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		return body // an error body is compared as it is
	}
	slices.SortFunc(r.Links, func(a, b NodeReachLink) int { return strings.Compare(a.Pubkey, b.Pubkey) })
	slices.SortFunc(r.DirectObservers, func(a, b NodeReachObserver) int { return strings.Compare(a.Pubkey, b.Pubkey) })
	out, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

// TestReachMemory_ScanHoldsLockPerChunk measures how long a writer waits for
// s.mu while memory selections run: the scan takes the read lock per chunk
// of reachMemChunkTxs transmissions, so the wait does not grow with the
// store. Logged for the PR; the bound is loose for loaded machines.
func TestReachMemory_ScanHoldsLockPerChunk(t *testing.T) {
	path, now := reach2114Synthetic(t, 2000, 6, 5)
	srv := reach2114Server(t, path, nil, nil)
	var toks map[string]bool
	for _, toks = range reach2114Targets(t, srv) {
		break
	}
	since := now.Add(-72 * time.Hour).Unix()
	stop := make(chan struct{})
	var wg sync.WaitGroup
	var maxWait time.Duration
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			t0 := time.Now()
			srv.store.mu.Lock()
			d := time.Since(t0)
			srv.store.mu.Unlock()
			maxWait = max(maxWait, d)
			time.Sleep(50 * time.Microsecond)
		}
	}()
	t0 := time.Now()
	n := 0
	for time.Since(t0) < 300*time.Millisecond {
		if _, _, ok := srv.reachRowsFromMemory(context.Background(), toks, since); !ok {
			t.Fatal("memory declined")
		}
		n++
	}
	close(stop)
	wg.Wait()
	t.Logf("%d scans of %d transmissions, %.1f ms each; longest writer wait %v", n, len(srv.store.packets),
		float64(time.Since(t0).Milliseconds())/float64(n), maxWait)
	if maxWait > 50*time.Millisecond {
		t.Fatalf("a writer waited %v for s.mu during memory selections", maxWait)
	}
}

// TestReachMemory_MemoryCapEviction: a store that loaded everything (no
// cutoff) evicts its oldest half to a memory cap. A window that reaches
// below the new edge goes to the database; one above it stays in memory,
// with the evicted transmissions' later receptions found by the query for
// transmissions first seen before the edge. Both are identical to the scan.
func TestReachMemory_MemoryCapEviction(t *testing.T) {
	path, now := reach2114Synthetic(t, 1000, 6, 6)
	srv := reach2114Server(t, path, nil, nil)
	store := srv.store
	store.mu.Lock()
	store.maxMemoryMB = 1 // the eviction below is a memory-cap eviction
	edgeTx := store.packets[len(store.packets)/2-1]
	store.evictHeadLocked(len(store.packets) / 2)
	head, _ := parseObsTimestamp(store.packets[0].FirstSeen)
	edge := store.analyticsHistory.evictedFrom
	store.mu.Unlock()
	reach2114Late(t, srv) // the refresher's pass after the eviction

	// A late reception of the transmission that set the edge (edge =
	// its first_seen + 1 ns), written after the load (review 3, R5b).
	w := reach2114Writer(t, path)
	_, maxObs := reach2114Max(w)
	edgePath := reach2114Path(t, w)
	reach2114Obs(t, w, maxObs+1, edgeTx.ID, 3, 1.1, edgePath, now.Add(-time.Minute).Unix())
	if ok, n := reach2114Compare(t, srv, "edge transmission", reach2114TargetFor(t, srv, edgePath), edge.Unix()+1); !ok || n == 0 {
		t.Fatalf("edge transmission's late reception: served=%v rows=%d", ok, n)
	}
	// A second eviction moves the edge past the late set's bound, which must
	// be rebuilt. A loaded last reception, exactly at since, of a transmission
	// first seen between the two bounds, with the edge on its second: the new
	// set reads it (review 3, R6).
	oldBound := srv.reachLate.v.Load().boundAt.UTC().Format("2006-01-02T15:04:05")
	store.withLock(func() { store.evictHeadLocked(len(store.packets) / 2) })
	var lateTS int64
	var latePath string
	if err := w.QueryRow(`SELECT o.timestamp, o.path_json FROM observations o JOIN transmissions t ON t.id = o.transmission_id
		WHERE o.id <= ? AND t.first_seen >= ? AND t.first_seen < ? AND o.timestamp > ? AND o.path_json != '[]'
		AND NOT EXISTS (SELECT 1 FROM observations o2 WHERE o2.transmission_id = t.id AND o2.timestamp > o.timestamp) ORDER BY o.timestamp LIMIT 1`,
		maxObs, oldBound, store.packets[0].FirstSeen, store.analyticsHistory.evictedFrom.Unix()+1).Scan(&lateTS, &latePath); err != nil {
		t.Fatal(err)
	}
	store.withLock(func() { store.analyticsHistory.evictedFrom = time.Unix(lateTS, 0) })
	lateToks := reach2114TargetFor(t, srv, latePath)
	if _, _, ok := srv.reachRowsFromMemory(context.Background(), lateToks, lateTS); ok {
		t.Fatal("memory answered with a late set whose bound the edge passed")
	}
	reach2114Late(t, srv) // the refresher's pass after the eviction
	if ok, n := reach2114Compare(t, srv, "late at since", lateToks, lateTS); !ok || n == 0 {
		t.Fatalf("late reception at since: served=%v rows=%d", ok, n)
	}
	head, _ = parseObsTimestamp(store.packets[0].FirstSeen)
	above, below := 0, 0
	targets := reach2114Targets(t, srv)
	for _, pk := range reach2114Sample(targets, 6) {
		for _, since := range []int64{head.Unix() + 3600, head.Unix() - 3600, now.Add(-30 * 24 * time.Hour).Unix()} {
			ok, _ := reach2114Compare(t, srv, pk[:8], targets[pk], since)
			switch {
			case since < head.Unix() && ok:
				t.Fatalf("%s: a window below the new head (%v) was answered from memory", pk[:8], head)
			case since > head.Unix() && !ok:
				t.Fatalf("%s: a window above the new head was declined", pk[:8])
			case ok:
				above++
			default:
				below++
			}
		}
	}
	t.Logf("above the head: %d from memory; below: %d from the database", above, below)
}

// TestReachMemory_RowsAfterTheLoad: rows the ingestor wrote after the load.
// Unpolled (review 3, F1), each named only by the lower of the store's and
// the late set's highest observation id, or by the transmission id: a
// reception of a held transmission that names it nowhere else, with a late
// set newer than it; a late reception of an evicted transmission, with the
// store newer than the late set; a new transmission whose row the
// observation poller passed. Polled (review F3): rows the database keeps
// twice and the store once, through both pollers, one of them the in-window
// duplicate of a kept row older than the window.
func TestReachMemory_RowsAfterTheLoad(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 6, 21)
	srv := reach2114Server(t, path, &PacketStoreConfig{RetentionHours: 48}, nil)
	srv.store.withLock(func() { srv.store.EvictStale() })
	w := reach2114Writer(t, path)
	maxTx, maxObs := reach2114Max(w)
	pj := reach2114Path(t, w)
	toks := reach2114TargetFor(t, srv, pj)
	like, likeArgs := reachLikeClause(toks)
	var heldTx, evictedTx int
	if err := w.QueryRow(`SELECT t.id FROM transmissions t WHERE t.first_seen > ? AND NOT EXISTS (SELECT 1 FROM observations o
		WHERE o.transmission_id = t.id AND (o.path_json IS NULL OR o.path_json = '' OR `+like+`)) LIMIT 1`,
		append([]interface{}{now.Add(-40 * time.Hour).Format(time.RFC3339)}, likeArgs...)...).Scan(&heldTx); err != nil {
		t.Fatal(err)
	}
	if err := w.QueryRow(`SELECT id FROM transmissions WHERE first_seen < ? LIMIT 1`, now.Add(-50*time.Hour).Format(time.RFC3339)).Scan(&evictedTx); err != nil {
		t.Fatal(err)
	}
	since := now.Add(-time.Hour).Unix()
	_, want := reach2114Compare(t, srv, "before", toks, since)
	at, old := now.Add(-10*time.Minute), now.Add(-30*time.Hour)
	insert := func(id, tx int, observer interface{}) {
		reach2114Obs(t, w, maxObs+id, tx, observer, 1.5, pj, at.Unix()+int64(id))
		want++
	}
	for i, step := range []func(){
		func() { insert(1, heldTx, 3); reach2114Late(t, srv) },
		func() {
			reach2114Tx(t, w, maxTx+1, "unpolled", at, at.Unix())
			insert(2, evictedTx, 3)
			insert(3, maxTx+1, 3)
			insert(4, heldTx, 4)
			srv.store.IngestNewObservations(maxObs, 100) // the held ones only
		},
		func() { reach2114Late(t, srv) },
		func() { insert(5, heldTx, nil); insert(6, heldTx, nil); srv.store.IngestNewObservations(maxObs+4, 100) },
		func() {
			reach2114Tx(t, w, maxTx+2, "polled", at, at.Unix())
			insert(7, maxTx+2, nil)
			insert(8, maxTx+2, nil)
			reach2114Tx(t, w, maxTx+3, "oldkept", old, old.Unix())
			reach2114Obs(t, w, maxObs+9, maxTx+3, nil, 6.5, pj, old.Unix())
			srv.store.IngestNewFromDB(maxTx, 100)
			insert(10, maxTx+3, nil)
			srv.store.IngestNewObservations(maxObs+9, 100)
		},
	} {
		step()
		if ok, n := reach2114Compare(t, srv, fmt.Sprint("step ", i), toks, since); !ok || n != want {
			t.Fatalf("step %d: served=%v rows %d, want %d", i, ok, n, want)
		}
	}
}

// reach2114FreshLate gives srv a late set newer than every row written so
// far, as the refresher can have built just before a request.
func reach2114FreshLate(t testing.TB, srv *Server) {
	t.Helper()
	reach2114Late(t, srv)
}

// reach2114LateFor builds and publishes a late set for edge.
func reach2114LateFor(t testing.TB, srv *Server, edge time.Time) {
	t.Helper()
	if err := srv.buildReachLate(context.Background(), edge, time.Now()); err != nil {
		t.Fatal(err)
	}
}

// reach2114HeldTxNoMatch returns a held transmission first seen after
// `after` whose rows neither match toks nor are empty.
func reach2114HeldTxNoMatch(t testing.TB, w *sql.DB, toks map[string]bool, after time.Time) int {
	t.Helper()
	like, likeArgs := reachLikeClause(toks)
	var id int
	if err := w.QueryRow(`SELECT t.id FROM transmissions t WHERE t.first_seen > ? AND NOT EXISTS (SELECT 1 FROM observations o
		WHERE o.transmission_id = t.id AND (o.path_json IS NULL OR o.path_json = '' OR `+like+`)) ORDER BY t.id LIMIT 1`,
		append([]interface{}{after.Format(time.RFC3339)}, likeArgs...)...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// reach2114MustServe compares and requires a memory answer.
func reach2114MustServe(t *testing.T, srv *Server, label string, toks map[string]bool, since int64) int {
	t.Helper()
	ok, n := reach2114Compare(t, srv, label, toks, since)
	if !ok {
		t.Fatalf("%s: memory declined", label)
	}
	return n
}

// TestReachMemory_RowsPolledDuringTheScan (review 4, F1): the poller
// ingests rows while a selection scans, after the pointer copy: a new
// transmission (never scanned) and a new row of a held transmission whose
// other rows do not match (its chunk already scanned). The late set is
// newer than both rows, so only the floors of the unpolled ranges can name
// them: they must be the ones from before the scan.
func TestReachMemory_RowsPolledDuringTheScan(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 6, 31)
	srv := reach2114Server(t, path, nil, nil)
	w := reach2114Writer(t, path)
	maxTx, maxObs := reach2114Max(w)
	pj := reach2114Path(t, w)
	toks := reach2114TargetFor(t, srv, pj)
	held := reach2114HeldTxNoMatch(t, w, toks, now.Add(-40*time.Hour))
	since := now.Add(-48 * time.Hour).Unix()
	want := reach2114MustServe(t, srv, "before", toks, since)
	at := now.Add(-time.Minute)
	defer func() { reachMemScanHook = nil }()
	for i, step := range []struct {
		write func()
		poll  func()
	}{
		{func() { // a new transmission, polled during the scan (a whole tick)
			reach2114Tx(t, w, maxTx+1, "duringscan", at, at.Unix())
			reach2114Obs(t, w, maxObs+1, maxTx+1, 3, 2.5, pj, at.Unix())
		}, func() { srv.store.IngestNewFromDB(maxTx, 100); srv.store.IngestNewObservations(maxObs, 100) }},
		{func() { // a new row of a held transmission, polled during the scan
			reach2114Obs(t, w, maxObs+2, held, 3, 3.5, pj, at.Unix())
		}, func() { srv.store.IngestNewFromDB(maxTx+1, 100); srv.store.IngestNewObservations(maxObs+1, 100) }},
	} {
		step.write()
		want++
		t.Run(fmt.Sprint("step ", i), func(t *testing.T) {
			reach2114FreshLate(t, srv)
			poll := step.poll
			reachMemScanHook = func() { reachMemScanHook = nil; poll() }
			if n := reach2114MustServe(t, srv, fmt.Sprint("step ", i), toks, since); n != want {
				t.Fatalf("step %d: %d rows, want %d", i, n, want)
			}
		})
	}
}

// TestReachMemory_ObservationPollerBehind (review 4, F2): IngestNewFromDB
// raises the store's highest observation id past a row of a held
// transmission that IngestNewObservations has not read yet (the first half
// of a poller tick, or a backlog of more than 500 rows a tick).
func TestReachMemory_ObservationPollerBehind(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 6, 33)
	srv := reach2114Server(t, path, nil, nil)
	w := reach2114Writer(t, path)
	maxTx, maxObs := reach2114Max(w)
	pj := reach2114Path(t, w)
	toks := reach2114TargetFor(t, srv, pj)
	held := reach2114HeldTxNoMatch(t, w, toks, now.Add(-40*time.Hour))
	since := now.Add(-48 * time.Hour).Unix()
	want := reach2114MustServe(t, srv, "before", toks, since)
	at := now.Add(-time.Minute)
	reach2114Obs(t, w, maxObs+1, held, 3, 2.5, pj, at.Unix())      // a reception of a held transmission
	reach2114Tx(t, w, maxTx+1, "pollerbehind", at, at.Unix())      // then a new transmission
	reach2114Obs(t, w, maxObs+2, maxTx+1, 4, 1.5, "[]", at.Unix()) // with a row that does not match
	srv.store.IngestNewFromDB(maxTx, 100)
	if srv.store.maxObsID != maxObs+2 {
		t.Fatalf("the store's highest observation id is %d, want %d", srv.store.maxObsID, maxObs+2)
	}
	reach2114FreshLate(t, srv)
	if n := reach2114MustServe(t, srv, "poller behind", toks, since); n != want+1 {
		t.Fatalf("poller behind: %d rows, want %d", n, want+1)
	}
	srv.store.IngestNewObservations(maxObs, 100)
	if n := reach2114MustServe(t, srv, "after the tick", toks, since); n != want+1 {
		t.Fatalf("after the tick: %d rows, want %d", n, want+1)
	}
}

// TestReachMemory_LateSetOfALaterEdge (review 4, F3): a late set built for
// a later edge than the store's holds no observation before that edge, so
// a window starting between the two edges must not use it.
func TestReachMemory_LateSetOfALaterEdge(t *testing.T) {
	path, now := reach2114Synthetic(t, 500, 6, 34)
	srv := reach2114Server(t, path, &PacketStoreConfig{RetentionHours: 48}, nil)
	srv.store.withLock(func() { srv.store.EvictStale() })
	w := reach2114Writer(t, path)
	_, maxObs := reach2114Max(w)
	pj := reach2114Path(t, w)
	toks := reach2114TargetFor(t, srv, pj)
	var evicted int
	if err := w.QueryRow(`SELECT id FROM transmissions WHERE first_seen < ? ORDER BY id LIMIT 1`, now.Add(-60*time.Hour).Format(time.RFC3339)).Scan(&evicted); err != nil {
		t.Fatal(err)
	}
	var edge time.Time
	srv.store.withRLock(func() { edge, _ = srv.store.reachEdgeLocked() })
	since := edge.Unix() + 1
	// A reception of an evicted transmission at since, and a polled row of a
	// held transmission, so the store's ids pass it: only the late set names it.
	reach2114Obs(t, w, maxObs+1, evicted, 3, 2.5, pj, since)
	held := reach2114HeldTxNoMatch(t, w, toks, now.Add(-40*time.Hour))
	reach2114Obs(t, w, maxObs+2, held, 4, 1.5, "[]", now.Add(-time.Minute).Unix())
	srv.store.IngestNewObservations(maxObs, 100)
	reach2114LateFor(t, srv, edge.Add(10*time.Minute)) // built after an eviction tick another request saw
	if ok, n := reach2114Compare(t, srv, "late set of a later edge", toks, since); ok && n == 0 {
		t.Fatal("served without rows")
	}
	reach2114LateFor(t, srv, edge)
	reach2114MustServe(t, srv, "late set of the edge", toks, since)
}

// TestReachMemory_RequestNeverBuildsLateSet (review 4, F4): a request only
// reads the late set. Without a usable one it declines before the store
// scan, so the database scan answers at its own cost, and it wakes the
// refresher. A site with one Reach request every ten minutes finds a set
// the refresher kept usable, with retention eviction moving the edge.
func TestReachMemory_RequestNeverBuildsLateSet(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 6, 41)
	srv := reach2114Server(t, path, &PacketStoreConfig{RetentionHours: 48}, nil)
	srv.store.withLock(func() { srv.store.EvictStale() })
	reach2114Late(t, srv)
	w := reach2114Writer(t, path)
	toks := reach2114TargetFor(t, srv, reach2114Path(t, w))
	since := now.Add(-47 * time.Hour).Unix()
	ctx := context.Background()
	defer func() { reachMemScanHook = nil }()

	t.Run("no usable set: the scan answers, nothing is built", func(t *testing.T) {
		late := srv.reachLate.v.Swap(nil)
		defer srv.reachLate.v.Store(late)
		scanned, builds := false, srv.reachLate.builds.Load()
		reachMemScanHook = func() { scanned = true }
		if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); ok {
			t.Fatal("memory answered without a late set")
		}
		reachMemScanHook = nil
		if scanned || srv.reachLate.builds.Load() != builds {
			t.Fatalf("the request scanned the store (%v) or built the late set (%d builds)", scanned, srv.reachLate.builds.Load()-builds)
		}
		select {
		case <-srv.reachLate.kick:
		default:
			t.Fatal("the refresher was not woken")
		}
		scans := reachDBScans.Load()
		if _, _, err := srv.scanReachRows(ctx, toks, since); err != nil || reachDBScans.Load() != scans+1 {
			t.Fatalf("the database scan did not answer (err %v)", err)
		}
	})

	t.Run("one request every ten minutes", func(t *testing.T) {
		var edge0 time.Time
		srv.store.withRLock(func() { edge0, _ = srv.store.reachEdgeLocked() })
		t0 := time.Now()
		reach2114MustServe(t, srv, "first request", toks, since)
		builds := srv.reachLate.builds.Load()
		// Ten minutes of refresher ticks, no request; retention eviction
		// moves the edge with the clock.
		for step := reachLateTick; step <= 10*time.Minute; step += reachLateTick {
			srv.store.withLock(func() { srv.store.analyticsHistory.evictedFrom = edge0.Add(step) })
			srv.refreshReachLate(ctx, t0.Add(step))
		}
		background := srv.reachLate.builds.Load() - builds
		if background < 1 || background > 3 {
			t.Fatalf("%d background builds in ten minutes, want about two", background)
		}
		before := srv.reachLate.builds.Load()
		reach2114MustServe(t, srv, "ten minutes later", toks, since)
		if srv.reachLate.builds.Load() != before {
			t.Fatal("the request built the late set")
		}
		// An hour without a covered request: the refresher stops building.
		srv.reachLate.asked.Store(t0.Add(10 * time.Minute).UnixNano())
		idle := t0.Add(10*time.Minute + reachLateIdle + time.Minute)
		srv.store.withLock(func() { srv.store.analyticsHistory.evictedFrom = edge0.Add(time.Hour) })
		if srv.refreshReachLate(ctx, idle) {
			t.Fatal("the refresher built a set nobody asked for within an hour")
		}
	})

	t.Run("the refresher loop answers a wake-up", func(t *testing.T) {
		since := now.Add(-46 * time.Hour).Unix() // the edge moved an hour above
		srv.reachLate.v.Store(nil)
		stop := make(chan struct{})
		defer close(stop)
		if !srv.startReachLateRefresher(stop) {
			t.Fatal("refresher not started")
		}
		if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); ok {
			t.Fatal("memory answered without a late set")
		}
		deadline := time.Now().Add(10 * time.Second)
		for srv.reachLate.v.Load() == nil && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		reach2114MustServe(t, srv, "after the refresher's pass", toks, since)
	})
}

// TestReachMemory_FoldedTransmission (review 4): the server rehashed a held
// transmission in memory while the database keeps its older hash; the
// ingestor then writes the same content as a new transmission under the new
// hash. The poller folds its first row into the held transmission, and its
// later rows are read by transmission id, which the store does not map: the
// merge list must name it.
func TestReachMemory_FoldedTransmission(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 6, 51)
	srv := reach2114Server(t, path, nil, nil)
	w := reach2114Writer(t, path)
	maxTx, maxObs := reach2114Max(w)
	pj := reach2114Path(t, w)
	toks := reach2114TargetFor(t, srv, pj)
	held := reach2114HeldTxNoMatch(t, w, toks, now.Add(-40*time.Hour))
	since := now.Add(-48 * time.Hour).Unix()
	want := reach2114MustServe(t, srv, "before", toks, since)
	st := srv.store
	st.withLock(func() { // the in-memory rehash; the database row keeps its hash
		tx := st.byTxID[held]
		delete(st.byHash, tx.Hash)
		tx.Hash = "rehashed"
		st.byHash[tx.Hash] = tx
	})
	at := now.Add(-time.Minute)
	reach2114Tx(t, w, maxTx+1, "rehashed", at, at.Unix())
	reach2114Obs(t, w, maxObs+1, maxTx+1, 5, 1.5, "[]", at.Unix()) // does not match
	st.IngestNewFromDB(maxTx, 100)
	if st.byTxID[maxTx+1] != nil {
		t.Fatal("the poller should fold the new transmission into the held one")
	}
	reach2114Obs(t, w, maxObs+2, maxTx+1, 6, 2.5, pj, at.Unix()+5) // matches
	// Traffic goes on: a new transmission and a row of a held one.
	reach2114Tx(t, w, maxTx+2, "later", at, at.Unix()+6)
	reach2114Obs(t, w, maxObs+3, maxTx+2, 7, 3.5, "[]", at.Unix()+6)
	reach2114Obs(t, w, maxObs+4, held, 7, 4.5, "[]", at.Unix()+7)
	st.IngestNewFromDB(maxTx+1, 100)
	st.IngestNewObservations(maxObs, 100)
	if st.maxTxID != maxTx+2 || st.maxObsID != maxObs+4 || st.byObsID[maxObs+2] != nil {
		t.Fatal("the store should hold the later rows and skip the folded transmission's")
	}
	reach2114FreshLate(t, srv)
	if n := reach2114MustServe(t, srv, "after the fold", toks, since); n != want+1 {
		t.Fatalf("after the fold: %d rows, want %d", n, want+1)
	}
}

// TestAdvanceReachPolled: a poll extends the cursor only when it starts at
// or below it, so every row up to the cursor has been read.
func TestAdvanceReachPolled(t *testing.T) {
	for _, c := range []struct{ cursor, since, next, want int }{
		{10, 10, 15, 15}, // contiguous
		{10, 8, 15, 15},  // an overlapping poll
		{10, 12, 15, 10}, // a gap: rows 11 and 12 were not read
		{10, 10, 10, 10}, // nothing read
		{10, 4, 7, 10},   // behind the cursor
	} {
		got := c.cursor
		advanceReachPolled(&got, c.since, c.next)
		if got != c.want {
			t.Errorf("cursor %d, poll (%d, %d]: got %d, want %d", c.cursor, c.since, c.next, got, c.want)
		}
	}
}
