package main

// #1111 M1 benchmarks on the M0 synthetic network (m0SynthNetwork, 35,000
// transmissions, ~557K observations, 1,695 nodes, 95 observers).
//
//	go test -run '^$' -bench 'Propagation_1111' -benchmem ./cmd/server/
//
//   - Load: the store's full Load of the same network written to SQLite,
//     detector off (before) and on (after);
//   - BulkClassify: the detector's own share of a load (addTx per tx);
//   - LiveObs: one live observation into a warm index (addObs);
//   - Request: GET /api/analytics/propagation?hours=168 with the edge map
//     filled to its 5,000-edge cap;
//   - RequestLockHold: how long a request at the cap keeps ingest waiting
//     for prop.mu, sparse and dense (every hour of 14 days);
//   - MemoryAtCap: retained heap of the index with every cap filled;
//   - ResolverMemory: retained heap of the resolver.

import (
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"
)

type propBenchNet struct {
	nodes     []nodeInfo
	observers []string
	txs       []*StoreTx
	nObs      int
}

func propBenchNetwork(nTx int) *propBenchNet {
	f := m0SynthNetwork(nTx)
	net := &propBenchNet{txs: f.txs}
	for _, n := range f.r.nodes {
		role := "companion"
		if n.pathCap {
			role = "repeater"
		}
		net.nodes = append(net.nodes, nodeInfo{PublicKey: n.pk, Name: "n" + n.pk[:6], Role: role, Lat: n.lat, Lon: n.lon, HasGPS: n.hasPos})
	}
	for id := range f.obsPos {
		net.observers = append(net.observers, id)
	}
	for i, tx := range f.txs {
		tx.ID = i + 1
		net.nObs += len(tx.Observations)
	}
	return net
}

func (n *propBenchNet) resolver() *propResolver {
	return newPropResolver(n.nodes, n.observers, nil)
}

// BenchmarkPropagation_1111_BulkClassify: one bulk pass of the detector.
func BenchmarkPropagation_1111_BulkClassify(b *testing.B) {
	net := propBenchNetwork(35000)
	r := net.resolver()
	b.ReportAllocs()
	b.ResetTimer()
	var edges, longTx int
	for i := 0; i < b.N; i++ {
		ix := newPropagationIndex()
		for _, tx := range net.txs {
			ix.addTx(r, tx)
		}
		edges, longTx = len(ix.edges), len(ix.marks)
	}
	b.StopTimer()
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/float64(len(net.txs)), "ns/tx")
	b.ReportMetric(float64(edges), "edges")
	b.ReportMetric(float64(longTx), "longTx")
	b.Logf("tx=%d obs=%d", len(net.txs), net.nObs)
}

// BenchmarkPropagation_1111_LiveObs: one live observation into a warm
// index, cycling through every observation of the network.
func BenchmarkPropagation_1111_LiveObs(b *testing.B) {
	net := propBenchNetwork(35000)
	r := net.resolver()
	ix := newPropagationIndex()
	for _, tx := range net.txs {
		ix.addTx(r, tx)
	}
	type ref struct {
		tx *StoreTx
		o  *StoreObs
	}
	refs := make([]ref, 0, net.nObs)
	for _, tx := range net.txs {
		for _, o := range tx.Observations {
			refs = append(refs, ref{tx, o})
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		x := refs[i%len(refs)]
		ix.addObs(r, x.tx, x.o, nil)
	}
}

// propBenchFullIndex fills an index to the edge cap: 5,000 edges seen over
// 14 days with SNR samples, every node with short-neighbour hours.
func propBenchFullIndex(now time.Time) (*PacketStore, *propResolver) {
	nodes := make([]nodeInfo, 0, 2*propEdgeCap)
	for i := 0; i < propEdgeCap; i++ {
		nodes = append(nodes, propNode(fmt.Sprintf("a%07x", i), "repeater", 50.0+float64(i%100)*0.01), propNode(fmt.Sprintf("b%07x", i), "repeater", 52.5))
	}
	obs := []string{strings.ToUpper(propKey(fmt.Sprintf("b%07x", 0)))}
	r := newPropResolver(nodes, obs, nil)
	ix := newPropagationIndex()
	ix.r = r
	s := &PacketStore{prop: ix, propClock: func() time.Time { return now }}
	id := 0
	for i := 0; i < propEdgeCap; i++ {
		for d := 0; d < 14; d += 1 + i%3 {
			id++
			at := now.Add(-time.Duration(d)*24*time.Hour - time.Duration(i%24)*time.Hour)
			path := fmt.Sprintf(`["A%07X","B%07X"]`, i, i)
			ix.addTx(r, propTx(id, RouteFlood, at, propObs(obs[0], path, float64(i%20-10)), propObs("x", path)))
		}
	}
	return s, r
}

// BenchmarkPropagation_1111_Request: the request at the edge cap.
func BenchmarkPropagation_1111_Request(b *testing.B) {
	s, _ := propBenchFullIndex(propTestNow)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = s.GetPropagation(168)
	}
	b.ReportMetric(float64(len(s.prop.edges)), "edges")
}

// propBenchHeap is the live heap after two GCs.
func propBenchHeap() float64 {
	runtime.GC()
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return float64(m.HeapAlloc)
}

// propBenchFillCaps fills every bounded structure of a full index to its
// cap: an SNR histogram on every edge (as if every edge were a last hop ->
// observer edge), propNodeCap short-neighbour rows and propTxMarkCap marks.
func propBenchFillCaps(ix *propagationIndex, r *propResolver, now time.Time) {
	hour := int32(now.Unix() / 3600)
	var any propEdgeKey
	for k, e := range ix.edges {
		any = k
		if e.snr == nil {
			e.snr = new([propSNRBins]uint16)
			e.snr[0], e.snrN = 1, 1
		}
	}
	for i := 0; len(ix.short) < propNodeCap && i < len(r.raw); i++ {
		for j := 1; j <= propNbrCap; j++ { // every row full (#1225)
			ix.markShort(r.raw[i], r.raw[(i+j)%len(r.raw)], hour)
		}
	}
	for id := 1 << 30; len(ix.marks) < propTxMarkCap; id++ {
		ix.remember(id, []propEdgeKey{any})
	}
}

// BenchmarkPropagation_1111_MemoryAtCap: retained heap of the index with
// every cap filled (5,000 edges with SNR histograms, 5,000 short-neighbour
// rows, 2,048 per-tx marks), split into edges, short rows and marks. The
// resolver is measured on its own (_ResolverMemory); the node snapshot is
// not counted: the store keeps it anyway.
func BenchmarkPropagation_1111_MemoryAtCap(b *testing.B) {
	var all, edgesKiB, shortKiB, marksKiB float64
	var edges, short, marks int
	for i := 0; i < b.N; i++ {
		s, r := propBenchFullIndex(propTestNow)
		ix := s.prop
		propBenchFillCaps(ix, r, propTestNow)
		ix.r, ix.pairs, ix.pairs2, ix.resBuf, ix.txEdges = nil, nil, nil, nil, nil
		edges, short, marks = len(ix.edges), len(ix.short), len(ix.marks)
		withAll := propBenchHeap()
		ix.marks = nil
		noMarks := propBenchHeap()
		ix.short = nil
		edgesOnly := propBenchHeap()
		ix.edges = nil
		none := propBenchHeap()
		runtime.KeepAlive(ix)
		all = (withAll - none) / 1024
		marksKiB, shortKiB, edgesKiB = (withAll-noMarks)/1024, (noMarks-edgesOnly)/1024, (edgesOnly-none)/1024
	}
	b.ReportMetric(all, "KiB-index")
	b.ReportMetric(edgesKiB, "KiB-edges")
	b.ReportMetric(shortKiB, "KiB-short")
	b.ReportMetric(marksKiB, "KiB-marks")
	b.ReportMetric(edgesKiB*1024/float64(edges), "B/edge")
	b.ReportMetric(float64(edges), "edges")
	b.ReportMetric(float64(short), "shortRows")
	b.ReportMetric(float64(marks), "marks")
}

// BenchmarkPropagation_1111_ResolverMemory: retained heap of the resolver
// on the M0 network (1,695 nodes, 95 observers), without the node slice
// it shares with the store.
func BenchmarkPropagation_1111_ResolverMemory(b *testing.B) {
	net := propBenchNetwork(1)
	var kib float64
	for i := 0; i < b.N; i++ {
		before := propBenchHeap()
		r := newPropResolver(net.nodes, net.observers, nil)
		after := propBenchHeap()
		runtime.KeepAlive(r)
		kib = (after - before) / 1024
	}
	b.ReportMetric(kib, "KiB-resolver")
	b.ReportMetric(float64(len(net.nodes)), "nodes")
}

// propBenchDB writes the network into SQLite the way the ingestor does.
func propBenchDB(b *testing.B, net *propBenchNet) *DB {
	db := setupTestDB(b)
	txn, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for _, n := range net.nodes {
		var lat, lon interface{}
		if n.HasGPS {
			lat, lon = n.Lat, n.Lon
		}
		if _, err := txn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon) VALUES (?, ?, ?, ?, ?)`, n.PublicKey, n.Name, n.Role, lat, lon); err != nil {
			b.Fatal(err)
		}
	}
	obsIdx := map[string]int{}
	for i, id := range net.observers {
		obsIdx[id] = i + 1
		if _, err := txn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (?, ?, ?, 'TST')`, i+1, id, "o"+id[:6]); err != nil {
			b.Fatal(err)
		}
	}
	insTx, _ := txn.Prepare(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (?, '11', ?, ?, ?, 5, '{}')`)
	insObs, _ := txn.Prepare(`INSERT INTO observations (transmission_id, observer_idx, path_json, snr, timestamp) VALUES (?, ?, ?, ?, ?)`)
	for i, tx := range net.txs {
		if _, err := insTx.Exec(i+1, tx.Hash, tx.FirstSeen, *tx.RouteType); err != nil {
			b.Fatal(err)
		}
		ts, _ := propParseUnix(tx.FirstSeen)
		for _, o := range tx.Observations {
			if _, err := insObs.Exec(i+1, obsIdx[o.ObserverID], o.PathJSON, *o.SNR, ts); err != nil {
				b.Fatal(err)
			}
		}
	}
	if err := txn.Commit(); err != nil {
		b.Fatal(err)
	}
	return db
}

// BenchmarkPropagation_1111_Load: the store's whole Load, detector off
// (before #1111) and on (after).
func BenchmarkPropagation_1111_Load(b *testing.B) {
	net := propBenchNetwork(35000)
	db := propBenchDB(b, net)
	for _, on := range []bool{false, true} {
		name := "detector=off"
		if on {
			name = "detector=on"
		}
		b.Run(name, func(b *testing.B) {
			var edges int
			for i := 0; i < b.N; i++ {
				s := NewPacketStore(db, nil)
				if !on {
					s.prop = nil
				}
				if err := s.Load(); err != nil {
					b.Fatal(err)
				}
				s.WaitIndexesReady(30 * time.Second)
				if on {
					edges = len(s.prop.edges)
				}
			}
			b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/float64(len(net.txs)), "ns/tx")
			if on {
				b.ReportMetric(float64(edges), "edges")
			}
		})
	}
}

// propBenchDenseIndex is the request's worst case at the edge cap: 5,000
// edges, each seen in every hour of the 14-day window, with SNR samples,
// and the short-neighbour map at its cap with every hour set.
func propBenchDenseIndex(now time.Time) *PacketStore {
	nodes := make([]nodeInfo, 0, 2*propEdgeCap)
	for i := 0; i < propEdgeCap; i++ {
		nodes = append(nodes, propNode(fmt.Sprintf("a%07x", i), "repeater", 50.0+float64(i%100)*0.01), propNode(fmt.Sprintf("b%07x", i), "repeater", 52.5))
	}
	r := newPropResolver(nodes, nil, nil)
	ix := newPropagationIndex()
	ix.r = r
	nowHour := int32(now.Unix() / 3600)
	for i := 0; i < propEdgeCap; i++ {
		k, _ := r.edgeKey(int32(2*i), int32(2*i+1))
		e := &propEdge{km: 280, packets: propMaxHours, first: int64(nowHour-propMaxHours+1) * 3600, last: now.Unix(), snrN: 1}
		e.snr = new([propSNRBins]uint16)
		e.snr[i%propSNRBins] = 1
		for h := nowHour - propMaxHours + 1; h <= nowHour; h++ {
			e.hours.set(h)
		}
		ix.edges[k] = e
	}
	// Each a/b node's neighbour is the next a/b node, whose partner sits at
	// the same place as its own (#1225): every neighbour travels with it,
	// so the co-moving test runs for every node in every hour.
	for i := 0; i < propNodeCap; i++ {
		for h := nowHour - propMaxHours + 1; h <= nowHour; h++ {
			ix.markShort(r.raw[i], r.raw[(i+2)%len(r.raw)], h)
		}
	}
	return &PacketStore{prop: ix, propClock: func() time.Time { return now }}
}

// BenchmarkPropagation_1111_RequestLockHold: how long a request at the edge
// cap keeps ingest waiting (ingest takes prop.mu.Lock while it holds s.mu).
// One goroutine serves hours=168 requests back to back; the benchmark loop
// takes the write lock as ingest does and times the wait. ns/op is the
// writer's mean wait, wait-max-µs its worst, req-µs one request alone.
//
//	go test -run '^$' -bench 'Propagation_1111_RequestLockHold' -benchtime 2000x ./cmd/server/
func BenchmarkPropagation_1111_RequestLockHold(b *testing.B) {
	for _, tc := range []struct {
		name  string
		store func() *PacketStore
	}{
		{"sparse", func() *PacketStore { s, _ := propBenchFullIndex(propTestNow); return s }},
		{"dense", func() *PacketStore { return propBenchDenseIndex(propTestNow) }},
		{"opening", func() *PacketStore { return propBenchOpeningIndex(propTestNow) }}, // #1111 M2a
	} {
		b.Run(tc.name, func(b *testing.B) {
			s := tc.store()
			const reqs = 20
			t0 := time.Now()
			for i := 0; i < reqs; i++ {
				_ = s.GetPropagation(propDefaultHours)
			}
			req := time.Since(t0) / reqs
			stop := make(chan struct{})
			done := make(chan struct{})
			go func() {
				defer close(done)
				for {
					select {
					case <-stop:
						return
					default:
						_ = s.GetPropagation(propDefaultHours)
					}
				}
			}()
			var maxWait, total time.Duration
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				w0 := time.Now()
				s.prop.mu.Lock()
				w := time.Since(w0)
				s.prop.mu.Unlock()
				total += w
				if w > maxWait {
					maxWait = w
				}
				time.Sleep(time.Duration(37+i%113) * time.Microsecond) // vary the phase against the request
			}
			b.StopTimer()
			close(stop)
			<-done
			b.ReportMetric(float64(total.Nanoseconds())/float64(b.N), "ns/op")
			b.ReportMetric(float64(maxWait.Microseconds()), "wait-max-µs")
			b.ReportMetric(float64(req.Microseconds()), "req-µs")
		})
	}
}
