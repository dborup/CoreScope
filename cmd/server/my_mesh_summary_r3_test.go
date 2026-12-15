package main

import (
	"strings"
	"testing"
	"time"
)

// #1303 M1, review round 2: the result cache must survive the prefix map's
// 30 s rebuild (finding 1), and its prefix-map key must be pinned by
// behaviour (finding 2). packetsToday at exactly midnight (finding 4).

// mmAgePrefixMap makes the next getCachedNodesAndPM rebuild the prefix map,
// as 30 s without a request would.
func mmAgePrefixMap(srv *Server) {
	srv.store.cacheMu.Lock()
	srv.store.nodeCacheTime = srv.store.nodeCacheTime.Add(-31 * time.Second)
	srv.store.cacheMu.Unlock()
}

// A rebuild with no node change keeps every entry: the key is what the walk
// reads from the map, not the map's address.
func TestMyMeshCoreCacheSurvivesPrefixMapRebuild(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	keys := []string{mmRepeater, mmCompanion, mmRoom}
	mmSummary(t, router, keys...) // fill
	_, before := srv.store.getCachedNodesAndPM()
	cache := &srv.store.myMeshCores
	for round := 0; round < 2; round++ {
		mmAgePrefixMap(srv)
		_, _, h0, m0 := cache.stats()
		mmSummary(t, router, keys...)
		_, _, h1, m1 := cache.stats()
		_, after := srv.store.getCachedNodesAndPM()
		if after == before {
			t.Fatalf("round %d: the prefix map was not rebuilt, the test proves nothing", round)
		}
		before = after
		if h1-h0 != 3 || m1-m0 != 0 {
			t.Fatalf("round %d, after the 30 s rebuild with no node change: %d hits, %d misses; want 3 and 0", round, h1-h0, m1-m0)
		}
	}
}

// A real change of the prefix map misses, for the node it concerns only,
// and the answer follows it. mmPfxNode's advert has two observations: A
// with path [77, 001fab] (the longest, so the transmission's path and the
// only one in byPathHop) and B with path [001f]. B is a direct reception
// while 001f is unique to the node. A new node 001fcd… makes 001f
// ambiguous: B stops being direct. Neither the node's own transmissions nor
// its relay candidates change (byPathHop[001f] is empty, 001fab stays
// unique), so only the prefix-map part of the key can tell (mutant M1).
func TestMyMeshCoreCachePrefixMapChangeMisses(t *testing.T) {
	mmPfxNode := mmKey(31) // 001fabab…
	srv, router := setupMyMeshServerWith(t, func(db *DB, now time.Time) {
		recent := now.Add(-time.Hour).Format(time.RFC3339)
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES (?, 'MM Prefix', 'repeater', ?, '2026-01-01T00:00:00Z', 1)`, mmPfxNode, recent); err != nil {
			t.Fatal(err)
		}
		id := mmAdvert(t, db, mmPfxNode, now.Add(-time.Hour), mmObsRow(t, db, "MMOBS3"), 1, true)
		if _, err := db.conn.Exec(`UPDATE observations SET path_json = '["77","001fab"]', observer_idx = ? WHERE transmission_id = ?`, mmObsRow(t, db, "MMOBS1"), id); err != nil {
			t.Fatal(err)
		}
		if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, 2, -90, '["001f"]', ?)`, id, mmObsRow(t, db, "MMOBS2"), now.Add(-time.Hour).Unix()); err != nil {
			t.Fatal(err)
		}
	})
	keys := []string{mmRepeater, mmCompanion, mmPfxNode}
	mmSummary(t, router, keys...) // fill
	if e := mmParity(t, router, mmPfxNode); e.Heard.DirectCount != 2 {
		t.Fatalf("before: %d direct observers, want 2 (A via 001fab, B via 001f)", e.Heard.DirectCount)
	}

	if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES (?, 'MM Collide', 'repeater', ?, '2026-01-01T00:00:00Z', 1)`,
		"001fcd"+strings.Repeat("ef", 29), time.Now().UTC().Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	mmAgePrefixMap(srv)
	cache := &srv.store.myMeshCores
	_, _, h0, m0 := cache.stats()
	mmSummary(t, router, keys...)
	_, _, h1, m1 := cache.stats()
	if m1-m0 != 1 || h1-h0 != 2 {
		t.Errorf("after 001f became ambiguous: %d misses, %d hits; want 1 and 2 (only %s rebuilt)", m1-m0, h1-h0, mmPfxNode[:6])
	}
	if e := mmParity(t, router, mmPfxNode); e.Heard.DirectCount != 1 {
		t.Errorf("after: %d direct observers, want 1 (B's 001f is ambiguous now)", e.Heard.DirectCount)
	}
}

// packetsToday counts first_seen after today's 00:00:00Z, as /health does: a
// transmission at exactly midnight is yesterday's (mutant M2: >=).
func TestMyMeshSummaryPacketsTodayMidnight(t *testing.T) {
	var midnight time.Time
	_, router := setupMyMeshServerWith(t, func(db *DB, now time.Time) {
		midnight = now.UTC().Truncate(24 * time.Hour)
		obs := mmObsRow(t, db, "MMOBS1")
		mmAdvert(t, db, mmSnrDays, midnight, obs, 3, true)
		mmAdvert(t, db, mmSnrDays, midnight.Add(time.Second), obs, 3, true)
	})
	if time.Now().UTC().Truncate(24*time.Hour) != midnight {
		t.Skip("the day changed during setup")
	}
	for i := 0; i < 2; i++ { // the miss, then the hit
		e := mmParity(t, router, mmSnrDays)
		if e.Stats.PacketsToday != 1 {
			t.Errorf("request %d: packetsToday = %d, want 1 (00:00:01 only)", i, e.Stats.PacketsToday)
		}
	}
}

// The fingerprint keeps the prefix map's content, not its address.
func TestMyMeshFingerprintPrefixMapContent(t *testing.T) {
	k := mmKey(21)
	s := &PacketStore{byNode: map[string][]*StoreTx{k: {{ID: 1, FirstSeen: "2026-12-15T12:00:00Z"}}}, byPathHop: map[string][]*StoreTx{}}
	unique := &prefixMap{m: map[string][]nodeInfo{k[:4]: {{PublicKey: k}}, k[:6]: {{PublicKey: k}}}}
	rebuilt := &prefixMap{m: map[string][]nodeInfo{k[:4]: {{PublicKey: k}}, k[:6]: {{PublicKey: k}}}}
	if s.myMeshFingerprintLocked(k, unique, nil) != s.myMeshFingerprintLocked(k, rebuilt, nil) {
		t.Error("a rebuilt prefix map with the same content changed the fingerprint")
	}
	// No relay candidates at all, so both folds are equal: only the
	// matcher can tell an ambiguous prefix from a unique one.
	ambiguous := &prefixMap{m: map[string][]nodeInfo{k[:4]: {{PublicKey: k}, {PublicKey: k[:4] + strings.Repeat("0", 60)}}, k[:6]: {{PublicKey: k}}}}
	if s.myMeshFingerprintLocked(k, unique, nil) == s.myMeshFingerprintLocked(k, ambiguous, nil) {
		t.Error("an ambiguous prefix kept the fingerprint")
	}
}
