package main

import (
	"fmt"
	"testing"
)

// #1290: a suspected repeater's maxHashSize must be the largest hash size
// seen for its prefix, not the hash size of the first transmission in
// byPathHop order.
//
// byPathHop is keyed by the hop string from tx.PathJSON (the best
// observation), while the hash size comes from the header path byte in
// tx.RawHex, so one key's list can hold transmissions with different header
// hash sizes. Both orders must give 3.
func TestMultiByteCapability_SuspectedMaxHashSizeOrderIndependent(t *testing.T) {
	for _, order := range [][]int{{2, 3}, {3, 2}} {
		t.Run(fmt.Sprintf("%d_then_%d", order[0], order[1]), func(t *testing.T) {
			db := setupCapabilityTestDB(t)
			defer db.conn.Close()
			db.conn.Exec("INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, ?, ?)",
				"aabbccdd11223344", "RepOrder", "repeater", recentTS(24))
			store := NewPacketStore(db, nil)
			for _, hs := range order {
				pt := 1
				addTestPacket(store, &StoreTx{
					RawHex:      "01" + buildPathByte(hs, 1) + "aabbcc",
					PayloadType: &pt,
					PathJSON:    `["aabb"]`,
					FirstSeen:   recentTS(24),
				})
			}

			caps := store.computeMultiByteCapability(nil)
			if len(caps) != 1 {
				t.Fatalf("expected 1 entry, got %d", len(caps))
			}
			c := caps[0]
			if c.Status != "suspected" || c.Evidence != "path" || c.MaxHashSize != 3 {
				t.Errorf("got status=%q evidence=%q maxHashSize=%d, want suspected/path/3",
					c.Status, c.Evidence, c.MaxHashSize)
			}
		})
	}
}

// #1290: a header path byte with hash-size bits 11 (4 bytes) is reserved and
// rejected by firmware (Packet::isValidPathLen), so it is not evidence and
// must not stop the scan before a valid multi-byte transmission.
func TestMultiByteCapability_SuspectedIgnoresReservedHashSize(t *testing.T) {
	db := setupCapabilityTestDB(t)
	defer db.conn.Close()
	db.conn.Exec("INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, ?, ?)",
		"aabbccdd11223344", "RepReserved", "repeater", recentTS(24))
	store := NewPacketStore(db, nil)
	pt := 1
	for _, pathByte := range []string{"c1", buildPathByte(2, 1)} {
		addTestPacket(store, &StoreTx{
			RawHex:      "01" + pathByte + "aabb",
			PayloadType: &pt,
			PathJSON:    `["aabb"]`,
			FirstSeen:   recentTS(24),
		})
	}

	caps := store.computeMultiByteCapability(nil)
	if len(caps) != 1 {
		t.Fatalf("expected 1 entry, got %d", len(caps))
	}
	if c := caps[0]; c.Status != "suspected" || c.MaxHashSize != 2 {
		t.Errorf("got status=%q maxHashSize=%d, want suspected/2", c.Status, c.MaxHashSize)
	}
}

// #1290: a header whose hop count times hash size exceeds the 64-byte path
// limit is rejected by firmware (Packet::isValidPathLen), so it is not
// evidence either. The exact limit (64) is still valid.
func TestMultiByteCapability_SuspectedIgnoresOverlongPath(t *testing.T) {
	cases := []struct {
		name       string
		pathBytes  []string
		wantStatus string
		wantMax    int
	}{
		// 2-byte x 33 hops = 66 bytes: invalid, so no evidence at all.
		{"2x33_alone", []string{buildPathByte(2, 33)}, "unknown", 0},
		// 3-byte x 22 hops = 66 bytes: invalid, must not beat a valid 2-byte header.
		{"3x22_then_2x1", []string{buildPathByte(3, 22), buildPathByte(2, 1)}, "suspected", 2},
		// Boundaries: 2-byte x 32 = 64 and 3-byte x 21 = 63 are valid.
		{"2x32_alone", []string{buildPathByte(2, 32)}, "suspected", 2},
		{"3x21_alone", []string{buildPathByte(3, 21)}, "suspected", 3},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := setupCapabilityTestDB(t)
			defer db.conn.Close()
			db.conn.Exec("INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, ?, ?)",
				"aabbccdd11223344", "RepOverlong", "repeater", recentTS(24))
			store := NewPacketStore(db, nil)
			pt := 1
			for _, pathByte := range tc.pathBytes {
				addTestPacket(store, &StoreTx{
					RawHex:      "01" + pathByte + "aabb",
					PayloadType: &pt,
					PathJSON:    `["aabb"]`,
					FirstSeen:   recentTS(24),
				})
			}

			caps := store.computeMultiByteCapability(nil)
			if len(caps) != 1 {
				t.Fatalf("expected 1 entry, got %d", len(caps))
			}
			c := caps[0]
			if c.Status != tc.wantStatus || (tc.wantMax > 0 && c.MaxHashSize != tc.wantMax) {
				t.Errorf("got status=%q maxHashSize=%d, want %s/%d",
					c.Status, c.MaxHashSize, tc.wantStatus, tc.wantMax)
			}
		})
	}
}

// BenchmarkComputeMultiByteCapability1290 measures computeMultiByteCapability
// at production scale: 2000 repeaters and 30000 transmissions with 3 hops
// each, all with the same header hash size.
//   - hs2 is the worst case for #1290: no key reaches size 3, so the scan
//     cannot stop early and walks each 2-byte prefix's whole list (the old
//     code stopped at the first multi-byte match).
//   - hs1 is the common case: the old code also walked those lists whole,
//     because a 1-byte header never matched.
func BenchmarkComputeMultiByteCapability1290(b *testing.B) {
	for _, hs := range []int{1, 2} {
		b.Run(fmt.Sprintf("hs%d", hs), func(b *testing.B) { benchMultiByteCapability(b, hs) })
	}
}

func benchMultiByteCapability(b *testing.B, hs int) {
	const nodes, txs = 2000, 30000
	db := setupCapabilityTestDB(b)
	defer db.conn.Close()
	keys := make([]string, nodes)
	for i := range keys {
		keys[i] = fmt.Sprintf("%04x%012x", i*31%65536, i)
		db.conn.Exec("INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, ?, ?)",
			keys[i], fmt.Sprintf("Rep%d", i), "repeater", recentTS(24))
	}
	store := NewPacketStore(db, nil)
	pt := 1
	for i := 0; i < txs; i++ {
		w := hs * 2
		h := [3]string{keys[i%nodes][:w], keys[(i*7+1)%nodes][:w], keys[(i*13+2)%nodes][:w]}
		addTestPacket(store, &StoreTx{
			RawHex:      "01" + buildPathByte(hs, 3) + h[0] + h[1] + h[2],
			PayloadType: &pt,
			PathJSON:    `["` + h[0] + `","` + h[1] + `","` + h[2] + `"]`,
			FirstSeen:   recentTS(24),
		})
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if caps := store.computeMultiByteCapability(nil); len(caps) != nodes {
			b.Fatalf("got %d entries", len(caps))
		}
	}
}
