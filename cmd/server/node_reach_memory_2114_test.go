package main

// Issue #2114 part 1: Node › Reach selects its rows from the packet store
// when the window is in memory. Every test here compares the memory answer
// with the database scan on the same data: they must be identical, rows,
// SNR bits and truncation included, or the memory path must decline.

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

// reach2114FixtureCopy copies the e2e fixture and gives it the column
// production has and the fixture lacks: transmissions.last_seen, the newest
// observation time, as the ingestor keeps it (#1690).
func reach2114FixtureCopy(t testing.TB) string {
	t.Helper()
	path := rpm2CopyFile(t, filepath.Join("..", "..", "test-fixtures", reach2114Fixture))
	conn, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	for _, q := range []string{
		`ALTER TABLE transmissions ADD COLUMN last_seen INTEGER`,
		`UPDATE transmissions SET last_seen = COALESCE((SELECT MAX(timestamp) FROM observations o WHERE o.transmission_id = transmissions.id), CAST(strftime('%s', first_seen) AS INTEGER))`,
		`CREATE INDEX idx_transmissions_last_seen ON transmissions(last_seen)`,
	} {
		if _, err := conn.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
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

// reach2114Compare runs both selections for one window. It fails on any
// difference and reports whether memory answered.
func reach2114Compare(t testing.TB, srv *Server, label string, tokens map[string]bool, since int64) bool {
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
		return false
	}
	if memSel != dbSel || len(mem) != len(db) || !reflect.DeepEqual(mem, db) {
		t.Fatalf("%s since=%d: memory %d rows %+v, database %d rows %+v\nmemory: %+v\ndatabase: %+v",
			label, since, len(mem), memSel, len(db), dbSel, reach2114Head(mem), reach2114Head(db))
	}
	return true
}

func reach2114Head(r []pathRow) []pathRow { return r[:min(len(r), 6)] }

// TestReachMemoryMatchesDatabase_Fixture: every node of the fixture, windows
// at every 10th observation time, at both sides of each edge, with and
// without the row cap.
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
	for i := 0; i < len(stamps); i += 10 {
		sinces = append(sinces, stamps[i]-1, stamps[i], stamps[i]+1)
	}
	sinces = append(sinces, stamps[len(stamps)-1]+1, time.Now().Unix()-30*86400)

	for _, limit := range []int{reachScanRowLimit, 3} {
		t.Run(fmt.Sprintf("limit=%d", limit), func(t *testing.T) {
			defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
			reachScanRowLimit = limit
			served, nonEmpty := 0, 0
			for pk, toks := range targets {
				for _, since := range sinces {
					if reach2114Compare(t, srv, pk[:8], toks, since) {
						served++
						if r, _, _ := srv.reachRowsFromMemory(context.Background(), toks, since); len(r) > 0 {
							nonEmpty++
						}
					}
				}
			}
			t.Logf("%d nodes × %d windows: memory answered %d (%d with rows)", len(targets), len(sinces), served, nonEmpty)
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
	mustExec(`ALTER TABLE transmissions ADD COLUMN last_seen INTEGER`)
	mustExec(`CREATE INDEX idx_transmissions_last_seen ON transmissions(last_seen)`)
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

// TestReachMemoryMatchesDatabase_Synthetic: unlimited retention, every node,
// every window, with and without the cap. The rows without an observer that
// the store dedups must be recorded and come back from the database.
func TestReachMemoryMatchesDatabase_Synthetic(t *testing.T) {
	path, now := reach2114Synthetic(t, 4000, 1)
	srv := reach2114Server(t, path, nil, nil)
	if n := len(srv.store.reachDropped.rows); n == 0 {
		t.Fatal("no deduplicated observer-less row was recorded as dropped")
	}
	targets := reach2114Targets(t, srv)
	for _, limit := range []int{reachScanRowLimit, 7} {
		t.Run(fmt.Sprintf("limit=%d", limit), func(t *testing.T) {
			defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
			reachScanRowLimit = limit
			served := 0
			for pk, toks := range targets {
				for _, w := range reach2114Windows {
					if !reach2114Compare(t, srv, pk[:8]+" "+w.String(), toks, now.Add(-w).Unix()) {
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
// transmissions (kept in reachDropped) and a reception the poller skipped
// because its transmission was evicted; windows beyond it go to the database.
func TestReachMemory_RetentionEvictionAndLateRows(t *testing.T) {
	path, now := reach2114Synthetic(t, 4000, 2)
	srv := reach2114Server(t, path, &PacketStoreConfig{RetentionHours: 48}, nil)
	store := srv.store
	store.mu.Lock()
	evicted := store.EvictStale()
	store.mu.Unlock()
	if evicted == 0 || len(store.reachDropped.rows) == 0 {
		t.Fatalf("evicted=%d dropped=%d: the test needs evicted transmissions with late receptions", evicted, len(store.reachDropped.rows))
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
	w, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if _, err := w.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?,?,NULL,'rx',1.1,-80,?,?)`,
		maxObs+1, evictedTx, evictedPath, now.Add(-time.Minute).Unix()); err != nil {
		t.Fatal(err)
	}
	before := len(store.reachDropped.rows)
	store.IngestNewObservations(maxObs, 100)
	if len(store.reachDropped.rows) != before+1 {
		t.Fatalf("the skipped reception was not recorded: %d → %d", before, len(store.reachDropped.rows))
	}

	targets := reach2114Targets(t, srv)
	servedInside, declinedBeyond := 0, 0
	for pk, toks := range targets {
		for _, w := range reach2114Windows {
			since := now.Add(-w).Unix()
			ok := reach2114Compare(t, srv, pk[:8]+" "+w.String(), toks, since)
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

// TestReachMemory_DeclinesWhenNotProvable: a merge or a lost dropped row
// during the scan, a store without proven coverage and a schema without
// last_seen all leave the answer to the database.
func TestReachMemory_DeclinesWhenNotProvable(t *testing.T) {
	path, now := reach2114Synthetic(t, 600, 3)
	srv := reach2114Server(t, path, nil, nil)
	var pk string
	var toks map[string]bool
	for pk, toks = range reach2114Targets(t, srv) {
		break
	}
	since := now.Add(-24 * time.Hour).Unix()
	ctx := context.Background()
	if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); !ok {
		t.Fatal("baseline: memory should answer")
	}
	for name, hook := range map[string]func(){
		"hash merge during scan": func() { srv.store.reachMergeGen.Add(1) },
		"dropped row lost":       func() { srv.store.reachDropped.lose(now.Unix()) },
	} {
		t.Run(name, func(t *testing.T) {
			reachMemScanHook = hook
			defer func() { reachMemScanHook = nil }()
			if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); ok {
				t.Fatalf("%s: memory answered", pk[:8])
			}
		})
	}
	// The lost row stays: a window that starts after it is answered again.
	if _, _, ok := srv.reachRowsFromMemory(ctx, toks, since); ok {
		t.Fatal("a window containing a lost row was answered from memory")
	}
	if _, _, ok := srv.reachRowsFromMemory(ctx, toks, now.Unix()+1); !ok {
		t.Fatal("a window after the lost row should be answered from memory")
	}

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

// TestReachDroppedSet_Bounded: the set never grows past its cap; a row it
// cannot keep closes the windows that contain it, and rows older than the
// floor make room.
func TestReachDroppedSet_Bounded(t *testing.T) {
	s := &PacketStore{}
	now := time.Now().Unix()
	floor := now - 3600
	for i := 0; i < reachDroppedCap; i++ {
		s.noteReachDroppedAt(i, floor-10, `["AA"]`, floor-100) // kept: above the floor given
	}
	s.noteReachDroppedAt(-1, floor-50, `["AA"]`, floor-100) // full, nothing older than that floor
	if got := len(s.reachDropped.rows); got != reachDroppedCap || s.reachDropped.lost != floor-50 {
		t.Fatalf("rows=%d lost=%d, want cap and lost=%d", got, s.reachDropped.lost, floor-50)
	}
	if _, ok := s.reachDropped.matches(floor-50, []string{"AA"}); ok {
		t.Fatal("a window containing the lost row must decline")
	}
	if _, ok := s.reachDropped.matches(floor-49, []string{"AA"}); !ok {
		t.Fatal("a window after the lost row must not decline")
	}
	s.noteReachDroppedAt(-2, now, `["BB"]`, floor) // a higher floor frees the old rows
	if got := len(s.reachDropped.rows); got != 1 {
		t.Fatalf("rows=%d after the floor moved, want 1", got)
	}
	s.noteReachDroppedAt(-3, floor-1, `["BB"]`, floor) // below the floor: never answerable
	if got := len(s.reachDropped.rows); got != 1 {
		t.Fatalf("a row below the floor was kept")
	}
	s.noteReachDropped(-4, "not a time", `["BB"]`, floor)
	if _, ok := s.reachDropped.matches(now, []string{"BB"}); ok {
		t.Fatal("a dropped row without a time must close every window")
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
	for i := 0; i < 3000; i++ {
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
// same byte for byte from memory and from the database, and the memory
// answer runs no window scan.
func TestNodeReach_EndpointFromMemoryIdentical(t *testing.T) {
	path, _ := reach2114Synthetic(t, 3000, 4)
	probe := reach2114Server(t, path, nil, nil)
	targets := reach2114Targets(t, probe)
	var keys []string
	for pk := range targets {
		keys = append(keys, pk)
	}
	slices.Sort(keys)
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
	for _, pk := range keys[:min(len(keys), 40)] {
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
	if testing.Short() {
		t.Skip("builds a 20k-transmission store")
	}
	path, now := reach2114Synthetic(t, 20000, 5)
	srv := reach2114Server(t, path, nil, nil)
	targets := reach2114Targets(t, srv)
	var toks map[string]bool
	for _, toks = range targets {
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
	for time.Since(t0) < 2*time.Second {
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
// below the new head must go to the database (the evicted rows are still
// there); one above it stays in memory. Both are identical to the scan.
func TestReachMemory_MemoryCapEviction(t *testing.T) {
	path, now := reach2114Synthetic(t, 3000, 6)
	srv := reach2114Server(t, path, nil, nil)
	store := srv.store
	store.mu.Lock()
	store.maxMemoryMB = 1 // the eviction below is a memory-cap eviction
	store.evictHeadLocked(len(store.packets) / 2)
	head, _ := parseObsTimestamp(store.packets[0].FirstSeen)
	store.mu.Unlock()
	above, below := 0, 0
	for pk, toks := range reach2114Targets(t, srv) {
		for _, since := range []int64{head.Unix() + 3600, head.Unix() - 3600, now.Add(-30 * 24 * time.Hour).Unix()} {
			ok := reach2114Compare(t, srv, pk[:8], toks, since)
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
