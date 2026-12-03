package main

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

// #1023 M3 perf: the serve-time filters over cached analytics results, at
// the response sizes of a 2K-node mesh, and the neighbour-graph response,
// whose per-edge hidden check was a DB query (isPubkeyHidden) per side and
// is now a map lookup. Modes as M1's benchmarks: off (no hiding
// configured, the predicate is nil), a prefix nobody uses, and 50 of the
// 2K nodes named 🚫.

const m3BenchNodes = 2000

func m3BenchKey(i int) string { return fmt.Sprintf("%064x", i+1) }

func m3BenchName(i int) string {
	if i < 50 {
		return fmt.Sprintf("🚫Node %d", i)
	}
	return fmt.Sprintf("Node %d", i)
}

// m3BenchCollisions is a collision result of the shape computeHashCollisions
// returns, over m3BenchNodes repeaters.
func m3BenchCollisions() jsonObject {
	nodes := make([]collisionNode, m3BenchNodes)
	for i := range nodes {
		// Spread over the 256 first bytes; the 50 hidden ones keep the
		// hidden keys of m3BenchKey.
		pk := fmt.Sprintf("%02x%062x", i%256, i)
		if i < 50 {
			pk = m3BenchKey(i)
		}
		nodes[i] = collisionNode{PublicKey: pk, Name: m3BenchName(i), Role: "repeater", HashSize: 1}
	}
	cells := map[string][]collisionNode{}
	two := map[string]*twoByteCellInfo{}
	var cols []collisionEntry
	for _, n := range nodes {
		hex := n.PublicKey[:2]
		cells[hex] = append(cells[hex], n)
		c := two[hex]
		if c == nil {
			c = &twoByteCellInfo{TwoByteMap: map[string][]collisionNode{}}
			two[hex] = c
		}
		c.GroupNodes = append(c.GroupNodes, n)
		c.TwoByteMap[n.PublicKey[:4]] = append(c.TwoByteMap[n.PublicKey[:4]], n)
	}
	for hex, ns := range cells {
		if len(ns) > 1 {
			cols = append(cols, collisionEntry{Prefix: hex, ByteSize: 1, Appearances: len(ns), Nodes: ns})
		}
	}
	return jsonObject{
		"inconsistent_nodes": nodes[:100],
		"by_size": jsonObject{
			"1": jsonObject{"collisions": cols, "one_byte_cells": cells},
			"2": jsonObject{"collisions": []collisionEntry{}, "two_byte_cells": two},
			"3": jsonObject{"collisions": []collisionEntry{}},
		},
	}
}

func m3BenchHashSizes() jsonObject {
	top := make([]jsonObject, 50)
	for i := range top {
		top[i] = jsonObject{"hex": fmt.Sprintf("%02x", i), "count": 100, "pubkey": m3BenchKey(i * 40), "name": m3BenchName(i * 40)}
	}
	mb := make([]jsonObject, m3BenchNodes)
	caps := make([]MultiByteCapEntry, m3BenchNodes)
	for i := range mb {
		mb[i] = jsonObject{"pubkey": m3BenchKey(i), "name": m3BenchName(i), "hashSize": 2}
		caps[i] = MultiByteCapEntry{PublicKey: m3BenchKey(i), Name: m3BenchName(i), MaxHashSize: 2}
	}
	return jsonObject{"topHops": top, "multiByteNodes": mb, "multiByteCapability": caps}
}

func m3BenchDistance() jsonObject {
	hops := make([]jsonObject, 20)
	paths := make([]jsonObject, 20)
	for i := range hops {
		h := jsonObject{"fromPk": m3BenchKey(i * 100), "fromName": m3BenchName(i * 100), "toPk": m3BenchKey(i*100 + 1), "toName": m3BenchName(i*100 + 1)}
		hops[i] = h
		paths[i] = jsonObject{"hops": []jsonObject{h, h, h, h}}
	}
	return jsonObject{"topHops": hops, "topPaths": paths}
}

func m3BenchClockSkews() []*NodeClockSkew {
	out := make([]*NodeClockSkew, m3BenchNodes)
	for i := range out {
		out[i] = &NodeClockSkew{Pubkey: m3BenchKey(i), NodeName: m3BenchName(i)}
	}
	return out
}

// m3BenchTools are the Tools answers of the fix round: a GPS-sanity answer
// flagging 200 nodes, 2K reported observer neighbours (the network-wide
// list) and a full ping-score board (ten records, three boards of ten).
func m3BenchTools() (*GPSSanityResponse, []AllObserverNeighborsEntry, *PingScoresSnapshot) {
	gps := &GPSSanityResponse{}
	for i := 0; i < 200; i++ {
		gps.Nodes = append(gps.Nodes, SuspiciousGPSNode{PublicKey: m3BenchKey(i * 10), Name: m3BenchName(i * 10)})
	}
	nb := make([]AllObserverNeighborsEntry, m3BenchNodes)
	for i := range nb {
		name := m3BenchName(i)
		nb[i] = AllObserverNeighborsEntry{ObserverID: "obs1", NeighborPubkey: m3BenchKey(i), NeighborName: &name}
	}
	snap := &PingScoresSnapshot{TotalPings: 1000, ThisWeek: &WeeklyPingRecords{}}
	rec := func(i int) *PingScore {
		return &PingScore{DeepestPubkey: m3BenchKey(i), DeepestName: m3BenchName(i), FarthestPubkey: m3BenchKey(i + 100), FarthestName: m3BenchName(i + 100)}
	}
	snap.FarthestPing, snap.MostHopsPing, snap.WidestSpreadPing, snap.FastestSpreadPing, snap.MostEfficientPing = rec(60), rec(70), rec(80), rec(90), rec(100)
	snap.ThisWeek.FarthestPing, snap.ThisWeek.MostHopsPing = rec(110), rec(120)
	for i := 0; i < 10; i++ {
		// relay 0 is one of the 50 🚫 nodes
		snap.RelayLeaderboard = append(snap.RelayLeaderboard, PingLeaderboardEntry{Pubkey: m3BenchKey(i * 200), Name: m3BenchName(i * 200), Count: 10 - i})
		snap.ObserverLeaderboard = append(snap.ObserverLeaderboard, PingLeaderboardEntry{Pubkey: m3BenchKey(i*200 + 1), Name: m3BenchName(i*200 + 1), Count: 10 - i})
	}
	return gps, nb, snap
}

func BenchmarkHiddenAggregatesFilter(b *testing.B) {
	s := hidBenchStore(b, 3000, m3BenchNodes, 50, "off")
	coll, sizes, dist, skews := m3BenchCollisions(), m3BenchHashSizes(), m3BenchDistance(), m3BenchClockSkews()
	gps, nb, pings := m3BenchTools()
	for _, m := range hidBenchModes {
		hidBenchConfigure(s, m.prefixes)
		p := s.hiddenRowPredicate()
		for _, c := range []struct {
			name string
			run  func()
		}{
			{"collisions", func() { visibleHashCollisions(p, coll) }},
			{"hash-sizes", func() { visibleHashSizes(p, sizes) }},
			{"distance", func() { visibleDistance(p, dist) }},
			{"fleet-clock-skew", func() { visibleOf(p, skews, hidesClockSkew) }},
			{"gps-sanity", func() { visibleGPSSanity(p, gps) }},
			{"observer-neighbors", func() { visibleOf(p, nb, hidesAllObserverNeighborsEntry) }},
			{"ping-scores", func() { visiblePingScores(p, pings) }},
			// The encoding each answer costs anyway, for scale.
			{"gps-sanity-json", func() { json.Marshal(gps) }},
			{"observer-neighbors-json", func() { json.Marshal(nb) }},
			{"ping-scores-json", func() { json.Marshal(pings) }},
		} {
			b.Run(c.name+"/"+m.name, func(b *testing.B) {
				b.ReportAllocs()
				for i := 0; i < b.N; i++ {
					c.run()
				}
			})
		}
	}
}

// BenchmarkHiddenNeighborGraphResponse builds the neighbour-graph response
// over a graph of 2K nodes and 6K edges with the 🚫 prefix configured. It
// uses only code that exists before and after M3, so the same benchmark
// measures both.
func BenchmarkHiddenNeighborGraphResponse(b *testing.B) {
	for _, m := range hidBenchModes {
		b.Run(m.name, func(b *testing.B) {
			db := setupTestDB(b)
			defer db.Close()
			tx, _ := db.conn.Begin()
			infos := make([]nodeInfo, m3BenchNodes)
			for i := 0; i < m3BenchNodes; i++ {
				if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, ?, 'repeater')`, m3BenchKey(i), m3BenchName(i)); err != nil {
					b.Fatal(err)
				}
				infos[i] = nodeInfo{PublicKey: m3BenchKey(i), Name: m3BenchName(i), Role: "repeater"}
			}
			tx.Commit()
			cfg := &Config{}
			if m.prefixes != nil {
				cfg.SetHiddenNamePrefixes(m.prefixes)
			}
			srv := NewServer(db, cfg, NewHub())
			store := NewPacketStore(db, nil)
			store.config = cfg
			if err := store.Load(); err != nil {
				b.Fatal(err)
			}
			srv.store = store
			g := NewNeighborGraph()
			now := time.Now()
			for i := 0; i < 3*m3BenchNodes; i++ {
				a, c := i%m3BenchNodes, (i*7+1)%m3BenchNodes
				if a == c {
					continue
				}
				for k := 0; k < 5; k++ {
					g.upsertEdge(m3BenchKey(a), m3BenchKey(c), m3BenchKey(c)[:2], "obs1", nil, now)
				}
			}
			srv.neighborGraph.Store(g)
			b.ResetTimer()
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				if r := srv.computeNeighborGraphResponse(5, 0.1, "", ""); len(r.Edges) == 0 {
					b.Fatal("no edges")
				}
			}
		})
	}
}
