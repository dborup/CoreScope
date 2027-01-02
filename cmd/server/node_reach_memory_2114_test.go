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
	if cfg == nil {
		cfg = &Config{}
	}
	return &Server{store: store, db: db, cfg: cfg, perfStats: NewPerfStats()}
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

// reach2114TargetFor returns a target whose token is a hop of path_json.
func reach2114TargetFor(t testing.TB, srv *Server, pathJSON string) map[string]bool {
	t.Helper()
	toks := reach2114TargetOf(t, srv, pathJSON)
	if toks == nil {
		t.Fatalf("no target has a hop of %s", pathJSON)
	}
	return toks
}

// reach2114TargetOf is reach2114TargetFor, nil when no target has a hop.
func reach2114TargetOf(t testing.TB, srv *Server, pathJSON string) map[string]bool {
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
// path (the database keeps both, the store one).
func reach2114Synthetic(t testing.TB, nTx int, seed uint64) (path string, now time.Time) {
	t.Helper()
	return reach2114SyntheticObs(t, nTx, 6, seed)
}

// reach2114SyntheticObs is reach2114Synthetic with up to maxObs
// observations per transmission.
func reach2114SyntheticObs(t testing.TB, nTx, maxObs int, seed uint64) (path string, now time.Time) {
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
	path, now := reach2114Synthetic(t, 400, 1)
	srv := reach2114Server(t, path, nil, nil)
	targets := reach2114Targets(t, srv)
	keys := reach2114Sample(targets, 6)
	for _, limit := range []int{reachScanRowLimit, 7} {
		t.Run(fmt.Sprintf("limit=%d", limit), func(t *testing.T) {
			defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
			reachScanRowLimit = limit
			served := 0
			for _, pk := range keys {
				for _, w := range reach2114Windows {
					if ok, _ := reach2114Compare(t, srv, pk[:8]+" "+w.String(), targets[pk], now.Add(-w).Unix()); !ok {
						t.Fatalf("%s %s: unlimited retention covers every window, memory declined", pk[:8], w)
					}
					served++
				}
			}
			t.Logf("%d windows identical", served)
		})
	}
}

// TestReachMemory_RetentionEvictionAndLateRows: 48 h of memory. Windows
// inside it are answered from memory, including late receptions of evicted
// transmissions and a reception the poller skipped because its transmission
// was evicted (both found by the query for transmissions first seen before
// the edge); windows beyond it go to the database.
func TestReachMemory_RetentionEvictionAndLateRows(t *testing.T) {
	path, now := reach2114Synthetic(t, 500, 2)
	srv := reach2114Server(t, path, &PacketStoreConfig{RetentionHours: 48}, nil)
	store := srv.store
	store.mu.Lock()
	evicted := store.EvictStale()
	store.mu.Unlock()
	if evicted == 0 {
		t.Fatal("the test needs evicted transmissions")
	}

	// A new reception of an evicted transmission: the poller skips it.
	var evictedTx int
	var evictedPath string
	if err := srv.db.conn.QueryRow(`SELECT t.id, o.path_json FROM transmissions t JOIN observations o ON o.transmission_id = t.id
		WHERE t.first_seen < ? AND o.path_json != '[]' ORDER BY t.id LIMIT 1`, now.Add(-50*time.Hour).Format(time.RFC3339)).Scan(&evictedTx, &evictedPath); err != nil {
		t.Fatal(err)
	}
	if store.byTxID[evictedTx] != nil {
		t.Fatalf("tx %d should be evicted", evictedTx)
	}
	var maxObs int
	srv.db.conn.QueryRow(`SELECT MAX(id) FROM observations`).Scan(&maxObs)
	w := reach2114Writer(t, path)
	if _, err := w.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,NULL,'rx',1.1,-80,?,?)`,
		maxObs+1, evictedTx, evictedPath, now.Add(-time.Minute).Unix()); err != nil {
		t.Fatal(err)
	}
	store.IngestNewObservations(maxObs, 100)
	lateToks := reach2114TargetFor(t, srv, evictedPath)
	mem, _, ok := srv.reachRowsFromMemory(context.Background(), lateToks, now.Add(-time.Hour).Unix())
	if !ok || len(mem) == 0 {
		t.Fatalf("the late reception's window: served=%v rows=%d", ok, len(mem))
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
	reach2114Compare(t, srv, "late reception", lateToks, now.Add(-time.Hour).Unix())
	t.Logf("inside 48 h: %d identical from memory; beyond: %d from the database", servedInside, declinedBeyond)
}

// TestReachMemory_PollerDuplicates: rows the database keeps twice and the
// store once, arriving through both poller paths after the load (review
// F3): observer-less receptions of a held transmission
// (IngestNewObservations) and a new transmission with two of them
// (IngestNewFromDB).
func TestReachMemory_PollerDuplicates(t *testing.T) {
	path, now := reach2114Synthetic(t, 400, 14)
	srv := reach2114Server(t, path, nil, nil)
	w := reach2114Writer(t, path)
	var maxTx, maxObs int
	w.QueryRow(`SELECT MAX(id) FROM transmissions`).Scan(&maxTx)
	w.QueryRow(`SELECT MAX(id) FROM observations`).Scan(&maxObs)
	var txID int
	var pj string
	if err := w.QueryRow(`SELECT transmission_id, path_json FROM observations WHERE path_json != '[]' AND timestamp > ? ORDER BY id LIMIT 1`,
		now.Add(-20*time.Hour).Unix()).Scan(&txID, &pj); err != nil {
		t.Fatal(err)
	}
	toks := reach2114TargetFor(t, srv, pj)
	since := now.Add(-24 * time.Hour).Unix()
	_, before := reach2114Compare(t, srv, "before", toks, since)
	ts := now.Add(-time.Minute).Unix()
	insObs := func(id, tx int, snr float64) {
		t.Helper()
		if _, err := w.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,NULL,'rx',?,-80,?,?)`, id, tx, snr, pj, ts); err != nil {
			t.Fatal(err)
		}
	}
	insObs(maxObs+1, txID, 2.5)
	insObs(maxObs+2, txID, 3.5)
	w.Exec(`UPDATE transmissions SET last_seen = ? WHERE id = ?`, ts, txID)
	srv.store.IngestNewObservations(maxObs, 100)
	if _, err := w.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen) VALUES (?,?,?,?,1,1,1,'{}',?)`,
		maxTx+1, "0100", "rvnew0001", now.Add(-time.Minute).Format(time.RFC3339), ts); err != nil {
		t.Fatal(err)
	}
	insObs(maxObs+3, maxTx+1, 4.5)
	insObs(maxObs+4, maxTx+1, 5.5)
	// A transmission whose kept observer-less row is older than the window
	// and whose duplicate, heard again, is in it.
	old := now.Add(-30 * time.Hour)
	if _, err := w.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen) VALUES (?,?,?,?,1,1,1,'{}',?)`,
		maxTx+2, "0100", "rvnew0002", old.Format(time.RFC3339), old.Unix()); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,NULL,'rx',6.5,-80,?,?)`, maxObs+5, maxTx+2, pj, old.Unix()); err != nil {
		t.Fatal(err)
	}
	srv.store.IngestNewFromDB(maxTx, 100)
	insObs(maxObs+6, maxTx+2, 7.5)
	w.Exec(`UPDATE transmissions SET last_seen = ? WHERE id = ?`, ts, maxTx+2)
	srv.store.IngestNewObservations(maxObs+5, 100)

	ok, after := reach2114Compare(t, srv, "after", toks, since)
	if !ok || after != before+5 {
		t.Fatalf("served=%v rows %d → %d, want the 5 new rows in the window", ok, before, after)
	}
}

// TestReachMemory_WindowAtNewestObservation: a window that starts exactly
// at a transmission's newest observation (review F3).
func TestReachMemory_WindowAtNewestObservation(t *testing.T) {
	path, _ := reach2114Synthetic(t, 400, 15)
	srv := reach2114Server(t, path, nil, nil)
	rows, err := srv.db.conn.Query(`SELECT o.path_json, o.timestamp FROM observations o
		WHERE o.path_json != '[]' AND o.timestamp = (SELECT MAX(timestamp) FROM observations o2 WHERE o2.transmission_id = o.transmission_id)
		ORDER BY o.id LIMIT 70`)
	if err != nil {
		t.Fatal(err)
	}
	type edge struct {
		pj string
		ts int64
	}
	var edges []edge
	for rows.Next() {
		var e edge
		rows.Scan(&e.pj, &e.ts)
		edges = append(edges, e)
	}
	rows.Close()
	checked := 0
	for _, e := range edges {
		toks := reach2114TargetOf(t, srv, e.pj)
		if toks == nil {
			continue // only ambiguous hops
		}
		if ok, n := reach2114Compare(t, srv, "edge", toks, e.ts); !ok || n == 0 {
			t.Fatalf("since=%d: served=%v rows=%d, want the newest observation", e.ts, ok, n)
		}
		checked++
	}
	if checked < 20 {
		t.Fatalf("only %d windows checked", checked)
	}
	t.Logf("%d windows at a newest observation identical", checked)
}

// TestReachMemory_HashMerges: an in-memory hash merge drops a duplicate the
// database keeps under the merged-away transmission until the ingestor
// merges it; and an ingestor merge moves rows to a transmission the store
// does not know holds them. Both stay identical.
func TestReachMemory_HashMerges(t *testing.T) {
	path, now := reach2114Synthetic(t, 200, 16)
	w := reach2114Writer(t, path)
	var maxTx, maxObs int
	w.QueryRow(`SELECT MAX(id) FROM transmissions`).Scan(&maxTx)
	w.QueryRow(`SELECT MAX(id) FROM observations`).Scan(&maxObs)
	var pj string
	if err := w.QueryRow(`SELECT path_json FROM observations WHERE path_json != '[]' ORDER BY id LIMIT 1`).Scan(&pj); err != nil {
		t.Fatal(err)
	}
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
	pairs := [][2]row{{{1, "[]"}, {2, pj}}, {{1, pj}, {1, pj}}}
	for k, pair := range pairs {
		for j, r := range pair {
			id := maxTx + 1 + 2*k + j
			at := ts - 3600*int64(1-j)
			if _, err := w.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen) VALUES (?,?,?,?,1,1,1,'{}',?)`,
				id, "0100", fmt.Sprintf("merge%d%d", k, j), time.Unix(at, 0).UTC().Format(time.RFC3339), at); err != nil {
				t.Fatal(err)
			}
			if _, err := w.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,?,'rx',?,-80,?,?)`,
				maxObs+1+2*k+j, id, r.observer, 1.5+float64(j), r.path, at); err != nil {
				t.Fatal(err)
			}
		}
	}
	srv := reach2114Server(t, path, nil, nil)
	toks := reach2114TargetFor(t, srv, pj)
	since := ts - 60
	_, before := reach2114Compare(t, srv, "before", toks, since)

	// In memory: the second pair merges; the loser's row is a duplicate.
	store := srv.store
	store.withLock(func() {
		l := store.byTxID[maxTx+4]
		store.applyContentHashUpdates([]hashUpdate{{tx: l, oldHash: l.Hash, newHash: store.byTxID[maxTx+3].Hash}})
	})
	if store.byTxID[maxTx+4] != nil || len(store.reachMerged) != 1 {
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
	path, now := reach2114Synthetic(t, 400, 18)
	w := reach2114Writer(t, path)
	var maxTx, maxObs int
	w.QueryRow(`SELECT MAX(id) FROM transmissions`).Scan(&maxTx)
	w.QueryRow(`SELECT MAX(id) FROM observations`).Scan(&maxObs)
	var pj string
	if err := w.QueryRow(`SELECT path_json FROM observations WHERE path_json != '[]' ORDER BY id LIMIT 1`).Scan(&pj); err != nil {
		t.Fatal(err)
	}
	winnerAt := now.Add(-47 * time.Hour)
	loserAt := now.Add(-49 * time.Hour)
	late := now.Add(-time.Hour)
	for _, q := range []struct {
		sql  string
		args []interface{}
	}{
		{`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen) VALUES (?,?,?,?,1,1,1,'{}',?)`,
			[]interface{}{maxTx + 1, "0100", "mergewin", winnerAt.Format(time.RFC3339), winnerAt.Unix()}},
		{`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen) VALUES (?,?,?,?,1,1,1,'{}',?)`,
			[]interface{}{maxTx + 2, "0100", "mergelose", loserAt.Format(time.RFC3339), late.Unix()}},
		{`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,1,'rx',1.5,-80,?,?)`,
			[]interface{}{maxObs + 1, maxTx + 1, pj, winnerAt.Unix()}},
		{`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,2,'rx',2.5,-80,'[]',?)`,
			[]interface{}{maxObs + 2, maxTx + 2, loserAt.Unix()}},
		{`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,2,'rx',3.5,-80,?,?)`,
			[]interface{}{maxObs + 3, maxTx + 2, pj, late.Unix()}},
	} {
		if _, err := w.Exec(q.sql, q.args...); err != nil {
			t.Fatal(err)
		}
	}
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
	path, now := reach2114Synthetic(t, 400, 11)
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
	path, now := reach2114Synthetic(t, 300, 3)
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
	t.Run("hash merge during scan", func(t *testing.T) {
		reachMemScanHook = func() { srv.store.reachMergeGen.Add(1) }
		defer func() { reachMemScanHook = nil }()
		if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); ok {
			t.Fatal("memory answered across a merge")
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

// TestReachMemory_ReadQueryPlan: the read goes through the indexes
// production has: transmissions by first_seen and observations by
// (transmission_id, timestamp), never a scan of either table.
func TestReachMemory_ReadQueryPlan(t *testing.T) {
	path, _ := reach2114Synthetic(t, 50, 17)
	srv := reach2114Server(t, path, nil, nil)
	like, likeArgs := reachLikeClause(map[string]bool{"AB": true})
	args := append([]interface{}{"[1,2]", "[]", "2026-01-01T00:00:00", 0, 0}, likeArgs...)
	rs, err := srv.db.conn.Query(`EXPLAIN QUERY PLAN `+reachTxRowsSQL(like), args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rs.Close()
	var plan []string
	for rs.Next() {
		var id, parent, notused int
		var detail string
		if err := rs.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	joined := strings.Join(plan, "\n")
	for _, want := range []string{"idx_transmissions_first_seen", "idx_observations_tx_ts"} {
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
	path, _ := reach2114Synthetic(t, 600, 4)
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
	path, now := reach2114Synthetic(t, 2000, 5)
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
	path, now := reach2114Synthetic(t, 500, 6)
	srv := reach2114Server(t, path, nil, nil)
	store := srv.store
	store.mu.Lock()
	store.maxMemoryMB = 1 // the eviction below is a memory-cap eviction
	store.evictHeadLocked(len(store.packets) / 2)
	head, _ := parseObsTimestamp(store.packets[0].FirstSeen)
	store.mu.Unlock()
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
