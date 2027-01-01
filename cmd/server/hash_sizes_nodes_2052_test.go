package main

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strconv"
	"strings"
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

// hashSizesBody2052 is the part of the hash-sizes answer the hidden tests read.
type hashSizesBody2052 struct {
	Nodes                   []HashSizeNode `json:"nodes"`
	DistributionByRepeaters map[string]int `json:"distributionByRepeaters"`
}

// visibleRepeatersBySize counts the repeater rows of nodes per hash size, keyed
// like distributionByRepeaters.
func visibleRepeatersBySize(nodes []HashSizeNode) map[string]int {
	out := map[string]int{"1": 0, "2": 0, "3": 0}
	for _, n := range nodes {
		if strings.Contains(strings.ToLower(n.Role), "repeater") {
			out[strconv.Itoa(n.HashSize)]++
		}
	}
	return out
}

// Review of PR #2053, nits 1, 3 and 4: a blacklisted repeater, one hidden by
// its own name, one hidden only by its observer's name and an unknown-size
// one hidden by name, each of a different hash size, inside the seeded
// Aarhus kommune. In every scope none of them is in the answer, and
// distributionByRepeaters counts exactly the visible repeater rows, so it no
// longer gives away how many repeaters of a size are hidden. A visible
// unknown-size repeater stays listed when a region is set.
func TestHashSizeHiddenRepeatersNotCounted2052(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	recent := now.Add(-30 * time.Second)
	const aarLat, aarLon = 56.1567, 10.2108 // Aarhus C: 0751, 8000, 1082, AARC
	hidden := map[string]string{
		pkDagi("a"): "2-byte, blacklisted",
		pkDagi("b"): "1-byte, hidden name",
		pkDagi("d"): "3-byte, hidden observer name",
		pkDagi("e"): "unknown size, hidden name",
	}
	unknownVisible := pkDagi("f")
	seed := func(t *testing.T, db *DB) {
		seedDagiRows(t, db, now)
		for _, n := range []struct{ pk, name string }{
			{pkDagi("d"), "Visible own name"},
			{pkDagi("e"), "zzHidden unknown"},
			{unknownVisible, "Unknown visible"},
		} {
			if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, ?, '2026-01-01T00:00:00Z')`,
				n.pk, n.name, aarLat, aarLon, recent.Format(time.RFC3339)); err != nil {
				t.Fatal(err)
			}
		}
		// d's key is also an observer, and that observer's name is hidden.
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'zzHidden obs', 'AAR', ?, '2026-01-01T00:00:00Z')`,
			pkDagi("d"), now.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
		for i, f := range []struct{ pk, name, raw string }{
			{pkDagi("a"), "Blacklisted no GPS", "1141ABCD00"},
			{pkDagi("b"), "zzHidden no GPS", "1101AA00"},
			{pkDagi("d"), "Visible own name", "1181ABCDEF00"},
			{pkDagi("e"), "zzHidden unknown", "120000"}, // zero-hop direct: declares nothing
			{unknownVisible, "Unknown visible", "120000"},
			{pkDagi("1"), "Aarhus C", "1141ABCD00"}, // visible 2-byte, heard in Aarhus
			{pkDagi("3"), "Kbh K", "1101AA00"},      // visible 1-byte, heard in Copenhagen
		} {
			obs := 1
			if f.pk == pkDagi("3") {
				obs = 2
			}
			dagiSeedFrame(t, db, 400+i, f.raw, `[]`, fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":%q}`, f.pk, f.name), PayloadADVERT, f.pk, obs, recent)
		}
	}
	srv, router := newDagiServerSeeded(t, dagiSeedConfig(), "memory", seed)
	srv.store.rfCacheTTL = time.Hour
	load := func(query string) (hashSizesBody2052, string) {
		t.Helper()
		w := dagiGet(t, router, "/api/analytics/hash-sizes"+query)
		if w.Code != 200 {
			t.Fatalf("%q: %d %s", query, w.Code, w.Body.String())
		}
		var body hashSizesBody2052
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("%q: %v", query, err)
		}
		return body, w.Body.String()
	}
	// The hidden nodes are in the store's (cached, unfiltered) answer with
	// the sizes above, so each one is a repeater the count could leak.
	raw := hashNodes2052(t, srv.store.GetAnalyticsHashSizes("", "", TimeWindow{}))
	for pk, size := range map[string]int{pkDagi("a"): 2, pkDagi("b"): 1, pkDagi("d"): 3, pkDagi("e"): 0, unknownVisible: 0, pkDagi("1"): 2, pkDagi("3"): 1} {
		if n, ok := raw[pk]; !ok || n.HashSize != size || n.Role != "repeater" {
			t.Fatalf("seed: %s = %+v (listed %v), want a %d-byte repeater", pk[:1], n, ok, size)
		}
	}
	for _, q := range []string{"", "?window=1h", "?window=24h", "?region=AAR", "?region=CPH", "?area=AARC",
		"?kommune=0751", "?postnr=8000", "?dkregion=1082", "?region=AAR&kommune=0751", "?region=AAR&kommune=0751&window=1h"} {
		body, text := load(q)
		for pk, what := range hidden {
			if strings.Contains(text, pk) {
				t.Errorf("%q: hidden %s repeater %s is in the answer", q, what, pk[:1])
			}
		}
		if strings.Contains(text, "zzHidden") || strings.Contains(text, "Blacklisted") {
			t.Errorf("%q: a hidden name is in the answer", q)
		}
		if want := visibleRepeatersBySize(body.Nodes); !reflect.DeepEqual(body.DistributionByRepeaters, want) {
			t.Errorf("%q: distributionByRepeaters = %v, visible repeater rows by size = %v", q, body.DistributionByRepeaters, want)
		}
		if q == "?region=CPH" {
			continue // the unknown-size repeater is heard in Aarhus only
		}
		found := false
		for _, n := range body.Nodes {
			if n.Pubkey == unknownVisible {
				found = n.HashSize == 0
			}
		}
		if !found {
			t.Errorf("%q: the visible unknown-size repeater is not listed with hashSize 0", q)
		}
	}

	// It hides itself while its answer is cached: the next answer leaves it
	// out of nodes and out of the count at once.
	before, _ := load("?region=AAR")
	if _, err := srv.db.conn.Exec(`UPDATE nodes SET name = 'zzHidden now' WHERE public_key = ?`, unknownVisible); err != nil {
		t.Fatal(err)
	}
	srv.store.rebuildHiddenIdentities()
	if _, still := hashNodes2052(t, srv.store.GetAnalyticsHashSizes("AAR", "", TimeWindow{}))[unknownVisible]; !still {
		t.Fatal("the store recomputed: this no longer tests the cached answer")
	}
	after, text := load("?region=AAR")
	if strings.Contains(text, unknownVisible) {
		t.Error("a node renamed into a hidden prefix is still in the cached answer")
	}
	if got, want := after.DistributionByRepeaters["0"], before.DistributionByRepeaters["0"]-1; got != want {
		t.Errorf("unknown-size repeaters after hiding one = %d, want %d", got, want)
	}
	if want := visibleRepeatersBySize(after.Nodes); !reflect.DeepEqual(after.DistributionByRepeaters, want) {
		t.Errorf("after hiding: distributionByRepeaters = %v, visible repeater rows by size = %v", after.DistributionByRepeaters, want)
	}
}
