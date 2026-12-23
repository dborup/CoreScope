package main

import (
	"strings"
	"testing"
	"time"
)

// #1564: the 1-byte Collision Risk list must count the same repeaters as the
// 1-byte matrix cells (#1218). MeshCore matches a path hop with the packet's
// own path hash size (Mesh.cpp: self_id.isHashMatch(pkt->path,
// pkt->getPathHashSize())), so a repeater set to 2- or 3-byte paths still
// answers to its first byte on a 1-byte-path packet.
func setupCollisions1564(t *testing.T, sizes map[string]int) map[string]interface{} {
	t.Helper()
	db := setupTestDB(t)
	now := time.Now().Format("2006-01-02 15:04:05")
	for pk := range sizes {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, 'repeater', ?)`,
			pk, "R-"+pk[:6], now); err != nil {
			t.Fatal(err)
		}
	}
	store := NewPacketStore(db, nil)
	store.Load()
	info := make(map[string]*hashSizeNodeInfo, len(sizes))
	for pk, sz := range sizes {
		info[pk] = &hashSizeNodeInfo{HashSize: sz, AllSizes: map[int]bool{sz: true}}
	}
	store.hashSizeInfoMu.Lock()
	store.hashSizeInfoCache = info
	store.hashSizeInfoAt = time.Now()
	store.hashSizeInfoMu.Unlock()
	return store.computeHashCollisions("", "")["by_size"].(map[string]interface{})
}

func TestOneByteCollisionListMatchesCells1564(t *testing.T) {
	bySize := setupCollisions1564(t, map[string]int{
		"1f11223344556677": 1, // 1-byte repeater
		"1f22aabbccddeeff": 2, // 2-byte repeater, same first byte
		"2a33bbddeeff0011": 2, // 2-byte + 3-byte share 2A, no 1-byte repeater
		"2a44556677889900": 3,
		"3b55667788990011": 1, // alone
	})
	size1 := bySize["1"].(map[string]interface{})
	cells := size1["one_byte_cells"].(map[string][]collisionNode)
	list := size1["collisions"].([]collisionEntry)
	stats := size1["stats"].(map[string]interface{})

	byPrefix := map[string]collisionEntry{}
	for _, c := range list {
		byPrefix[c.Prefix] = c
	}
	shared := 0
	for hex, nodes := range cells {
		if len(nodes) < 2 {
			if _, ok := byPrefix[hex]; ok {
				t.Errorf("collision list has %s, but its cell has %d node(s)", hex, len(nodes))
			}
			continue
		}
		shared++
		c, ok := byPrefix[hex]
		if !ok {
			t.Errorf("cell %s holds %d repeaters but the collision list has no row for it", hex, len(nodes))
			continue
		}
		if len(c.Nodes) != len(nodes) || c.Appearances != len(nodes) {
			t.Errorf("row %s has %d nodes (appearances %d), cell has %d", hex, len(c.Nodes), c.Appearances, len(nodes))
		}
	}
	if shared != 2 || len(list) != 2 {
		t.Fatalf("want 2 shared cells (1F, 2A) and 2 rows, got %d cells and %d rows", shared, len(list))
	}
	if got := stats["collision_count"]; got != 2 {
		t.Errorf("collision_count = %v, want 2", got)
	}
	if got := stats["unique_prefixes"]; got != 3 {
		t.Errorf("unique_prefixes = %v, want 3 (1F, 2A, 3B)", got)
	}
	// Using 1-byte ID still counts only repeaters set to 1 byte.
	if got := stats["using_this_size"]; got != 2 {
		t.Errorf("using_this_size = %v, want 2", got)
	}
	for _, pk := range []string{"1f11223344556677", "1f22aabbccddeeff"} {
		found := false
		for _, n := range byPrefix["1F"].Nodes {
			found = found || strings.EqualFold(n.PublicKey, pk)
		}
		if !found {
			t.Errorf("row 1F lacks %s", pk)
		}
	}
}

// The 2- and 3-byte views keep counting repeaters set to that size.
func TestMultiByteCollisionListUnchanged1564(t *testing.T) {
	bySize := setupCollisions1564(t, map[string]int{
		"ab12000000000001": 2,
		"ab12000000000002": 2,
		"ab12000000000003": 3, // 3-byte, not in the 2-byte view
		"ab13000000000004": 1, // 1-byte, not in the 2-byte view
	})
	list2 := bySize["2"].(map[string]interface{})["collisions"].([]collisionEntry)
	if len(list2) != 1 || list2[0].Prefix != "AB12" || len(list2[0].Nodes) != 2 {
		t.Fatalf("2-byte list = %+v, want one AB12 row with 2 nodes", list2)
	}
	list3 := bySize["3"].(map[string]interface{})["collisions"].([]collisionEntry)
	if len(list3) != 0 {
		t.Fatalf("3-byte list = %+v, want none", list3)
	}
}
