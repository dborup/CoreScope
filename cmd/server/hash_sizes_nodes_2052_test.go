package main

import (
	"fmt"
	"testing"
	"time"
)

func hashNodes2052(t *testing.T, data map[string]interface{}) map[string]HashSizeNode {
	t.Helper()
	rows, ok := data["nodes"].([]HashSizeNode)
	if !ok {
		t.Fatalf("nodes has type %T, want []HashSizeNode", data["nodes"])
	}
	byPK := make(map[string]HashSizeNode, len(rows))
	for _, row := range rows {
		if _, duplicate := byPK[row.Pubkey]; duplicate {
			t.Errorf("duplicate node %s", row.Pubkey)
		}
		byPK[row.Pubkey] = row
	}
	return byPK
}

func TestHashSizeNodesBadgeRoleWindow2052(t *testing.T) {
	s := ob1788Store(t)
	now := time.Now().UTC().Truncate(time.Second)
	cutoff := now.Add(-2 * time.Hour).Format(time.RFC3339)
	rows := hashNodes2052(t, s.computeAnalyticsHashSizes("", "", TimeWindow{Since: cutoff}))
	if len(rows) != 5 {
		t.Fatalf("nodes = %d, want five adverts' originators", len(rows))
	}
	if n := rows[ob1788Rep1Byte]; n.Kommune != nil || n.Postnummer != nil {
		t.Errorf("DAGI off: unexpected place %+v", n)
	}
	for _, tc := range []struct {
		pk, role      string
		size, adverts int
	}{
		{ob1788Rep1Byte, "repeater", 1, 2},
		{ob1788RepMoved, "repeater", 2, 1},
		{ob1788RepZeroD, "repeater", 0, 1},
		{ob1788RepZeroF, "repeater", 1, 1},
		{ob1788Companion, "companion", 1, 0},
	} {
		n, ok := rows[tc.pk]
		if !ok {
			t.Errorf("missing %s", tc.pk[:4])
			continue
		}
		if n.Role != tc.role || n.HashSize != tc.size || n.Adverts != tc.adverts || n.LastAdvert == "" {
			t.Errorf("%s = %+v, want role %s size %d window adverts %d and last advert", tc.pk[:4], n, tc.role, tc.size, tc.adverts)
		}
	}
}

func TestHashSizeNodesThreeByteAndEvidence2052(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES ('obs1', 'Obs', 'AAR', ?, '2026-01-01T00:00:00Z')`, now.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	for i, tc := range []struct{ role, raw string }{
		{"repeater", "1101AB00"}, {"companion", "1141ABCD00"},
		{"room", "1181ABCDEF00"}, {"sensor", "120000"},
	} {
		pk := fmt.Sprintf("%064x", i+1)
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')`, pk, tc.role, tc.role, now.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
		insertAdvert(t, db, i+1, tc.raw, fmt.Sprintf("hs2052-%d", i), pk, tc.role, 1, now.Format(time.RFC3339), now.Unix())
	}
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	rows := hashNodes2052(t, s.computeAnalyticsHashSizesWithCapability("", "", TimeWindow{}))
	for i, tc := range []struct {
		role, evidence, source string
		size                   int
	}{
		{"repeater", "unknown", "", 1}, {"companion", "confirmed", "advert", 2},
		{"room", "confirmed", "advert", 3}, {"sensor", "unknown", "", 0},
	} {
		pk := fmt.Sprintf("%064x", i+1)
		n := rows[pk]
		if n.Role != tc.role || n.HashSize != tc.size || n.Evidence != tc.evidence || n.EvidenceSource != tc.source {
			t.Errorf("%s = %+v, want %s/%d/%s/%s", pk[:4], n, tc.role, tc.size, tc.evidence, tc.source)
		}
	}
}

func TestHashSizeNodesDagiScopeAndHidden2052(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	seed := func(t *testing.T, db *DB) {
		seedDagiRows(t, db, now)
		for i, pk := range []string{pkDagi("1"), pkDagi("3"), pkDagi("b")} {
			name := []string{"Aarhus C", "Kbh K", "zzHidden no GPS"}[i]
			dagiSeedFrame(t, db, 300+i, "1101AA00", `["AA"]`, fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":%q}`, pk, name), PayloadADVERT, pk, 1, now.Add(-time.Minute))
		}
	}
	_, router := newDagiServerSeeded(t, dagiSeedConfig(), "memory", seed)
	load := func(query string) map[string]HashSizeNode {
		t.Helper()
		var response struct {
			Nodes []HashSizeNode `json:"nodes"`
		}
		dagiGetJSON(t, router, "/api/analytics/hash-sizes"+query, &response)
		rows := make(map[string]HashSizeNode, len(response.Nodes))
		for _, n := range response.Nodes {
			rows[n.Pubkey] = n
		}
		return rows
	}
	all := load("")
	if _, hidden := all[pkDagi("b")]; hidden {
		t.Error("hidden node appears in nodes")
	}
	aarhus := all[pkDagi("1")]
	if aarhus.Kommune == nil || aarhus.Kommune.Code != "0751" || aarhus.Kommune.Name == "" || aarhus.Postnummer == nil || aarhus.Postnummer.Code != "8000" || aarhus.Postnummer.Name == "" {
		t.Errorf("Aarhus place = %+v", aarhus)
	}
	for _, q := range []string{"?kommune=0751", "?region=AAR&kommune=0751"} {
		rows := load(q)
		if _, ok := rows[pkDagi("1")]; !ok {
			t.Errorf("%s excludes Aarhus C", q)
		}
		if _, ok := rows[pkDagi("3")]; ok {
			t.Errorf("%s includes Kbh K", q)
		}
	}
}
