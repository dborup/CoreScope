package main

// #1258 measurements of the propagation history walk.
//
//	go test -run '^$' -bench 'PropagationHistory_Chunk_1258' -benchmem ./cmd/server/
//
//   - Chunk: one chunk of the walk on the M0 synthetic network written to
//     SQLite (propBenchDB, with the production indexes): reading it (the
//     query and the scan, no lock) and classifying it, under prop.mu in
//     slices of propHistLockObs observations: a slice is the longest ingest
//     and requests can wait for the walk.
//
// The production-scale numbers (#1258: about 1M transmissions and 8M
// observations over 30 days) come from a DB too large to keep in the repo.
// Write one into a migrated copy of the E2E fixture and walk it:
//
//	cp test-fixtures/e2e-fixture.db /tmp/big.db && ./corescope-migrate -db /tmp/big.db
//	PROP_1258_GEN=/tmp/big.db go test -run GenerateLargeDB_1258 -timeout 60m ./cmd/server/
//	PROP_1258_DB=/tmp/big.db go test -run WalkLargeDB_1258 -v -timeout 60m ./cmd/server/

import (
	"context"
	"database/sql"
	"fmt"
	"math/rand"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// BenchmarkPropagationHistory_Chunk_1258: read and classify one chunk of
// propHistChunk transmissions, chunk after chunk through the network.
func BenchmarkPropagationHistory_Chunk_1258(b *testing.B) {
	net := propBenchNetwork(35000)
	db := propBenchDB(b, net)
	// The production indexes the walk's query uses (internal/dbschema).
	for _, q := range []string{`CREATE INDEX IF NOT EXISTS idx_observations_transmission_id ON observations(transmission_id)`,
		`CREATE INDEX IF NOT EXISTS idx_transmissions_first_seen ON transmissions(first_seen)`} {
		if _, err := db.conn.Exec(q); err != nil {
			b.Fatal(err)
		}
	}
	newStore := func() *PacketStore {
		s := NewPacketStore(db, nil)
		s.prop.hist.obsMax = 1 << 62
		return s
	}
	s := newStore()
	s.getCachedNodesAndPM()
	q := propHistQuery(db, propHistChunk)
	from := "2000-01-01T00:00:00"
	batch := &propHistBatch{observers: make(map[string]struct{}, 16)}
	nChunks := (len(net.txs) + propHistChunk - 1) / propHistChunk
	var read, apply time.Duration
	var obs, slices int
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c := i % nChunks
		if c == 0 && i > 0 {
			b.StopTimer()
			s = newStore() // a fresh index for every pass
			s.getCachedNodesAndPM()
			b.StartTimer()
		}
		t0 := time.Now()
		// chunk c, newest first: ids (c+1)*propHistChunk down to c*propHistChunk+1
		rows, err := db.conn.QueryContext(context.Background(), q, int64((c+1)*propHistChunk+1), int64(1), from, int64(1<<62))
		if err != nil {
			b.Fatal(err)
		}
		if _, _, err := batch.read(rows); err != nil {
			b.Fatal(err)
		}
		rows.Close()
		t1 := time.Now()
		o, sl, err := s.propApplyHistory(batch)
		if err != nil {
			b.Fatal(err)
		}
		obs, slices = obs+o, slices+sl
		read += t1.Sub(t0)
		apply += time.Since(t1)
	}
	b.StopTimer()
	b.ReportMetric(float64(read.Nanoseconds())/float64(b.N)/1e6, "read-ms/chunk")
	b.ReportMetric(float64(apply.Nanoseconds())/float64(b.N)/1e6, "classify-ms/chunk")
	b.ReportMetric(float64(apply.Nanoseconds())/float64(slices)/1e6, "hold-ms/slice")
	b.ReportMetric(float64(s.prop.hist.maxHold.Load())/1e6, "max-hold-ms")
	b.ReportMetric(float64(obs)/float64(b.N), "obs/chunk")
}

// propHistGenNet is a streaming variant of m0SynthNetwork: the same kind
// of network (1,695 nodes, 95 observers, random walks over neighbours
// under 60 km with a 1/500 long jump), with transmissions written to the
// DB as they are made instead of kept.
type propHistGenNet struct {
	pks      []string
	lat, lon []float64
	relays   []int
	nbr      map[int][]int
	nearObs  map[int][]int // relay -> observer indices (1-based observer rowids - 1)
	obsNodes []int
}

func propHistGenNetwork(rng *rand.Rand) *propHistGenNet {
	n := &propHistGenNet{nbr: map[int][]int{}, nearObs: map[int][]int{}}
	add := func(relay, pos bool) {
		n.pks = append(n.pks, fmt.Sprintf("%016x%016x%016x%016x", rng.Uint64(), rng.Uint64(), rng.Uint64(), rng.Uint64()))
		la, lo := 0.0, 0.0
		if pos {
			la, lo = 54.5+rng.Float64()*3.5, 8.0+rng.Float64()*7.5
			if relay {
				n.relays = append(n.relays, len(n.pks)-1)
			}
		}
		n.lat, n.lon = append(n.lat, la), append(n.lon, lo)
	}
	for i := 0; i < 1207; i++ {
		add(true, i%13 != 0)
	}
	for i := 0; i < 69; i++ {
		add(true, i%4 != 0)
	}
	for i := 0; i < 419; i++ {
		add(false, i%2 == 0)
	}
	for _, a := range n.relays {
		for _, b := range n.relays {
			if a != b && haversineKm(n.lat[a], n.lon[a], n.lat[b], n.lon[b]) < 60 {
				n.nbr[a] = append(n.nbr[a], b)
			}
		}
	}
	for i := 0; i < 95; i++ {
		n.obsNodes = append(n.obsNodes, n.relays[(i*len(n.relays))/95])
	}
	for _, a := range n.relays {
		for oi, o := range n.obsNodes {
			if haversineKm(n.lat[a], n.lon[a], n.lat[o], n.lon[o]) < 60 {
				n.nearObs[a] = append(n.nearObs[a], oi)
			}
		}
	}
	return n
}

// TestPropagationHistory_GenerateLargeDB_1258 writes PROP_1258_TX
// transmissions (default 1,000,000) with 1 to 15 observations each (about
// 8 on average) over the 30 days before now into the migrated DB at
// PROP_1258_GEN, plus the network's nodes and observers. Not a test: it
// only runs with PROP_1258_GEN set.
func TestPropagationHistory_GenerateLargeDB_1258(t *testing.T) {
	path := os.Getenv("PROP_1258_GEN")
	if path == "" {
		t.Skip("PROP_1258_GEN not set")
	}
	nTx := 1_000_000
	if v, err := strconv.Atoi(os.Getenv("PROP_1258_TX")); err == nil && v > 0 {
		nTx = v
	}
	conn, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=synchronous(OFF)")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetMaxOpenConns(1)
	rng := rand.New(rand.NewSource(1258))
	net := propHistGenNetwork(rng)
	now := time.Now().UTC()
	exec := func(tx *sql.Tx, q string, args ...interface{}) {
		if _, err := tx.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	hasCol := func(table, col string) bool {
		var n int
		_ = conn.QueryRow(`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, table, col).Scan(&n)
		return n > 0
	}
	txLastSeen := hasCol("transmissions", "last_seen")
	var obsBase int
	if err := conn.QueryRow(`SELECT COALESCE(MAX(rowid), 0) FROM observers`).Scan(&obsBase); err != nil {
		t.Fatal(err)
	}
	tx, err := conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i, pk := range net.pks {
		role := "repeater"
		if i >= 1207+69 {
			role = "companion"
		} else if i >= 1207 {
			role = "room"
		}
		var la, lo interface{}
		if net.lat[i] != 0 {
			la, lo = net.lat[i], net.lon[i]
		}
		exec(tx, `INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			pk, "G1258-"+pk[:6], role, la, lo, now.Format(time.RFC3339), now.Add(-40*24*time.Hour).Format(time.RFC3339))
	}
	for i, o := range net.obsNodes {
		exec(tx, `INSERT INTO observers (rowid, id, name, iata, last_seen) VALUES (?, ?, ?, 'GEN', ?)`,
			obsBase+1+i, strings.ToUpper(net.pks[o]), "G1258-obs-"+strconv.Itoa(i), now.Format(time.RFC3339))
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	txCols := `raw_hex, hash, first_seen, route_type, payload_type, decoded_json`
	txVals := `'11', ?, ?, ?, 5, '{}'`
	if txLastSeen {
		txCols += `, last_seen`
		txVals += `, ?`
	}
	start := now.Add(-30 * 24 * time.Hour)
	span := 30 * 24 * time.Hour
	var nObs int
	t0 := time.Now()
	for done := 0; done < nTx; {
		tx, err := conn.Begin()
		if err != nil {
			t.Fatal(err)
		}
		insTx, err := tx.Prepare(`INSERT INTO transmissions (` + txCols + `) VALUES (` + txVals + `)`)
		if err != nil {
			t.Fatal(err)
		}
		insObs, err := tx.Prepare(`INSERT INTO observations (transmission_id, observer_idx, snr, path_json, timestamp) VALUES (?, ?, ?, ?, ?)`)
		if err != nil {
			t.Fatal(err)
		}
		for k := 0; k < 20000 && done < nTx; k++ {
			at := start.Add(time.Duration(float64(span) * float64(done) / float64(nTx)))
			route := RouteFlood
			if done%5 == 0 {
				route = RouteTransportFlood
			} else if done%7 == 0 {
				route = RouteDirect
			}
			walk := []int{net.relays[rng.Intn(len(net.relays))]}
			for want := 2 + rng.Intn(10); len(walk) < want; {
				cur := walk[len(walk)-1]
				if rng.Intn(500) == 0 {
					cur = net.relays[rng.Intn(len(net.relays))]
				} else if ns := net.nbr[cur]; len(ns) > 0 {
					cur = ns[rng.Intn(len(ns))]
				} else {
					break
				}
				walk = append(walk, cur)
			}
			args := []interface{}{fmt.Sprintf("g1258%016x", rng.Uint64()), at.Format("2006-01-02T15:04:05.000Z"), route}
			if txLastSeen {
				args = append(args, at.Unix())
			}
			res, err := insTx.Exec(args...)
			if err != nil {
				t.Fatal(err)
			}
			id, _ := res.LastInsertId()
			for j, n := 0, 1+rng.Intn(15); j < n; j++ {
				cut := 1 + rng.Intn(len(walk))
				near := net.nearObs[walk[cut-1]]
				if len(near) == 0 {
					continue
				}
				hops := make([]string, cut)
				for h := range hops {
					hops[h] = `"` + strings.ToUpper(net.pks[walk[h]][:4]) + `"`
				}
				if _, err := insObs.Exec(id, obsBase+1+near[rng.Intn(len(near))], float64(rng.Intn(30)-15), "["+strings.Join(hops, ",")+"]",
					at.Unix()+int64(j)); err != nil {
					t.Fatal(err)
				}
				nObs++
			}
			done++
		}
		insTx.Close()
		insObs.Close()
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		if done%100000 == 0 {
			t.Logf("%d transmissions, %d observations, %v", done, nObs, time.Since(t0).Round(time.Second))
		}
	}
	t.Logf("wrote %d transmissions and %d observations in %v", nTx, nObs, time.Since(t0).Round(time.Second))
}

// propHistVmHWM is the process's peak RSS so far, in MiB (Linux).
func propHistVmHWM() float64 {
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "VmHWM:") {
			f := strings.Fields(l)
			if len(f) >= 2 {
				kb, _ := strconv.ParseFloat(f[1], 64)
				return kb / 1024
			}
		}
	}
	return 0
}

// TestPropagationHistory_WalkLargeDB_1258 walks the DB at PROP_1258_DB (a
// copy written by GenerateLargeDB_1258) as the server does after its
// startup load, alone: the walk's time, its peak RSS and the index it
// leaves. Only runs with PROP_1258_DB set.
func TestPropagationHistory_WalkLargeDB_1258(t *testing.T) {
	path := os.Getenv("PROP_1258_DB")
	if path == "" {
		t.Skip("PROP_1258_DB not set")
	}
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.conn.Close()
	s := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 168})
	s.config = &Config{Retention: &RetentionConfig{PacketDays: 30}}
	var obsMax, txMax, txN, obsN int64
	if err := db.conn.QueryRow(`SELECT MAX(id), (SELECT COUNT(*) FROM observations), (SELECT MAX(id) FROM transmissions) FROM observations`).Scan(&obsMax, &obsN, &txMax); err != nil {
		t.Fatal(err)
	}
	_ = db.conn.QueryRow(`SELECT COUNT(*) FROM transmissions`).Scan(&txN)
	s.prop.hist.obsMax = obsMax
	s.getCachedNodesAndPM()
	runtime.GC()
	before := propHistVmHWM()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	heap0 := ms.HeapInuse
	days := 30
	fromUnix := (time.Now().Unix()/3600 - int64(days)*24 + 1) * 3600
	t0 := time.Now()
	nTx, nObs, _, err := s.propWalkHistory(context.Background(), fromUnix, obsMax, txMax, days)
	if err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	walkHold := s.prop.hist.maxHold.Load()
	hwm := propHistVmHWM()
	runtime.GC()
	runtime.ReadMemStats(&ms)
	resp := s.GetPropagation(720)
	t.Logf("DB: %d transmissions, %d observations", txN, obsN)
	t.Logf("walk: %d transmissions, %d observations (duplicates dropped) in %v (%.0f tx/s)", nTx, nObs, took.Round(time.Millisecond), float64(nTx)/took.Seconds())
	t.Logf("index: %d edges (%d evicted), %d neighbour rows, %d neighbours, %d marks", len(s.prop.edges), s.prop.evicted, len(s.prop.short), s.prop.nbrN, len(s.prop.marks))
	t.Logf("peak RSS: %.0f MiB before the walk, %.0f MiB after (+%.0f MiB); live heap after GC: +%.1f MiB",
		before, hwm, hwm-before, (float64(ms.HeapInuse)-float64(heap0))/(1<<20))
	// The lock hold of one chunk: 50 chunks spread over the window, into
	// a fresh index (the counts are not looked at).
	s.prop = newPropagationIndex()
	s.prop.hist.obsMax = obsMax
	q := propHistQuery(db, propHistChunk)
	batch := &propHistBatch{observers: make(map[string]struct{}, 16)}
	var lo, hi int64
	from := time.Unix(fromUnix, 0).UTC().Format("2006-01-02T15:04:05")
	_ = db.conn.QueryRow(`SELECT COALESCE(MIN(id), 0), COALESCE(MAX(id), 0) FROM transmissions WHERE first_seen >= ?`, from).Scan(&lo, &hi)
	var locked []time.Duration
	for i := 0; i < 50; i++ {
		rows, err := db.conn.Query(q, lo+(hi-lo)*int64(i)/50+propHistChunk+1, lo, from, obsMax)
		if err != nil {
			t.Fatal(err)
		}
		n, _, err := batch.read(rows)
		rows.Close()
		if err != nil || n == 0 {
			break
		}
		c0 := time.Now()
		_, sl, err := s.propApplyHistory(batch)
		if err != nil {
			t.Fatal(err)
		}
		locked = append(locked, time.Since(c0)/time.Duration(sl))
	}
	sort.Slice(locked, func(i, j int) bool { return locked[i] < locked[j] })
	if len(locked) > 0 {
		t.Logf("prop.mu hold per slice of <= %d observations, %d chunks: median %v, longest of the walk %v", propHistLockObs, len(locked),
			locked[len(locked)/2].Round(time.Microsecond), time.Duration(walkHold).Round(time.Microsecond))
	}
	t.Logf("response: %d top, %d persistent, %d suspect, %d openings, history %+v", len(resp.TopEdges), len(resp.PersistentEdges), len(resp.SuspectEdges), len(resp.Openings), resp.History)
}
