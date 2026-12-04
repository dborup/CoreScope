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
//   - MemoryAtCap: retained heap of the index at the cap.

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

// BenchmarkPropagation_1111_MemoryAtCap: retained heap of a full index
// (edges at the cap, short-neighbour rows and per-tx marks at their caps),
// and of the edge map alone. The node snapshot is not counted: the store
// keeps it anyway.
func BenchmarkPropagation_1111_MemoryAtCap(b *testing.B) {
	var all, edgesOnly float64
	var edges, short, marks int
	for i := 0; i < b.N; i++ {
		s, _ := propBenchFullIndex(propTestNow)
		ix := s.prop
		ix.r, ix.pairs, ix.pairs2, ix.resBuf, ix.txEdges = nil, nil, nil, nil, nil
		edges, short, marks = len(ix.edges), len(ix.short), len(ix.marks)
		heap := func() float64 {
			runtime.GC()
			runtime.GC()
			var m runtime.MemStats
			runtime.ReadMemStats(&m)
			return float64(m.HeapAlloc)
		}
		withAll := heap()
		ix.short, ix.marks = nil, nil
		withEdges := heap()
		ix.edges = nil
		none := heap()
		runtime.KeepAlive(ix)
		all, edgesOnly = (withAll-none)/1024, (withEdges-none)/1024
	}
	b.ReportMetric(all, "KiB-index")
	b.ReportMetric(edgesOnly, "KiB-edges")
	b.ReportMetric(edgesOnly*1024/float64(edges), "B/edge")
	b.ReportMetric(float64(edges), "edges")
	b.ReportMetric(float64(short), "shortRows")
	b.ReportMetric(float64(marks), "marks")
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
