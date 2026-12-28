package main

import (
	"testing"
	"time"
)

// #1807 point 1: "neighbours in common" (common_neighbors, are_neighbors,
// max_common_neighbors) counts the stored neighbour edges: the
// neighbor_edges rows the ingestor writes (cmd/ingestor/neighbor_builder.go),
// loaded into PacketStore.graph by loadNeighborEdgesFromDB. That table also
// holds an edge between two repeaters next to each other in a path, which is
// a real radio neighbour, so it counts. This test goes through the table
// itself: rows in, loadNeighborEdgesFromDB, computeHashCollisions.
func TestCollisionPairsCountStoredNeighborEdges1807(t *testing.T) {
	db := setupTestDB(t)
	now := time.Now().UTC()
	nowStr := now.Format(time.RFC3339)
	a, b := pk1786("49", "a1"), pk1786("49", "b2")
	r1, r2, weak := pk1786("01", "r1"), pk1786("02", "r2"), pk1786("03", "w3")
	for _, n := range []struct {
		pk, name string
		lat      float64
	}{{a, "Alpha", 56.10}, {b, "Bravo", 56.11}, {r1, "Relay one", 56.2}, {r2, "Relay two", 56.3}, {weak, "Weak", 56.4}} {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'repeater', ?, 10.0, ?)`,
			n.pk, n.name, n.lat, nowStr); err != nil {
			t.Fatal(err)
		}
	}
	// Relay-to-relay edges (a path ... A, R1 ... and ... B, R1 ...), as the
	// builder stores them: one row per pair, node_a <= node_b.
	row := func(x, y string, count int) {
		if x > y {
			x, y = y, x
		}
		if _, err := db.conn.Exec(`INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, ?, ?)`, x, y, count, nowStr); err != nil {
			t.Fatal(err)
		}
	}
	row(a, r1, 20)
	row(b, r1, 20)
	row(a, r2, 20)
	row(b, r2, 20)
	row(a, b, 20)
	// Below the minimums (count 5, score 0.1 = count/100 when fresh): not a
	// neighbour.
	row(a, weak, 3)
	row(b, weak, 3)

	// The startup order (main.go, #1643): the graph from the table, then
	// the packets.
	st := NewPacketStore(db, nil)
	st.graph.Store(loadNeighborEdgesFromDB(db.conn))
	if err := st.Load(); err != nil {
		t.Fatal(err)
	}
	st.hashSizeInfoMu.Lock()
	st.hashSizeInfoCache = map[string]*hashSizeNodeInfo{
		a: {HashSize: 1, AllSizes: map[int]bool{1: true}},
		b: {HashSize: 1, AllSizes: map[int]bool{1: true}},
	}
	st.hashSizeInfoAt = time.Now().Add(time.Hour)
	st.hashSizeInfoMu.Unlock()

	c := entry1786(t, oneByte1786(t, st.hashCollisionsOnly("", "")), "49")
	if c.PairCount != 1 || len(c.Pairs) != 1 {
		t.Fatalf("49: pair_count %d, %d pairs; want one pair", c.PairCount, len(c.Pairs))
	}
	p := c.Pairs[0]
	if p.CommonNeighbors == nil || *p.CommonNeighbors != 2 {
		t.Errorf("common_neighbors %s, want 2 (R1 and R2 from the stored rows; the weak edges stay out)", intStr1786(p.CommonNeighbors))
	}
	if p.AreNeighbors == nil || !*p.AreNeighbors {
		t.Errorf("are_neighbors %v, want true (the stored A-B row)", p.AreNeighbors)
	}
	if c.MaxCommonNeighbors == nil || *c.MaxCommonNeighbors != 2 {
		t.Errorf("max_common_neighbors %s, want 2", intStr1786(c.MaxCommonNeighbors))
	}
}
