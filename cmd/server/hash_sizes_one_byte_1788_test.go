package main

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

// #1788: Analytics → Hash Sizes lists the nodes that still send with a
// 1-byte path hash (oneByteNodes). A node is listed when its own adverts
// show a 1-byte width by the node badge's rule (computeNodeHashSizeInfo,
// then the #807 last-known size); the repeaters among them are exactly the
// 1-byte figure of distributionByRepeaters for the same window and filter.
//
// Path-byte facts these tests rest on (MeshCore src/Mesh.cpp):
//   - sendFlood / sendFlood(transport) call setPathHashSizeAndCount(size, 0)
//     (Mesh.cpp:649, :678), so a flood advert carries its width even at zero
//     hops: path byte 0x00 on a flood advert is a 1-byte declaration.
//   - sendZeroHop sets path_len = 0 (Mesh.cpp:721, :734), wiping the size
//     bits, so a zero-hop DIRECT advert with path byte 0x00 says nothing
//     (advertDeclaredHashSize skips it; the width is unknown, not 1 byte).

const (
	ob1788Rep1Byte  = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"
	ob1788RepMoved  = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"
	ob1788RepZeroD  = "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"
	ob1788RepZeroF  = "d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4"
	ob1788Companion = "e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5"
)

// ob1788Store is a store over five nodes and their adverts:
//   - a 1-byte repeater: two 1-byte flood adverts (one 3 h old, one recent)
//     and a recent zero-hop direct advert (path byte 0x00, says nothing);
//   - a repeater that moved: a 1-byte advert 3 h ago, a 2-byte one 1 h ago
//     (written first, so insertion order is not time order);
//   - a repeater with only a zero-hop direct advert 0x00: width unknown;
//   - a repeater with only a zero-hop FLOOD advert 0x00: 1 byte declared;
//   - a 1-byte companion.
func ob1788Store(t *testing.T) *PacketStore {
	t.Helper()
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES ('obs1', 'Obs', 'AAR', ?, '2026-01-01T00:00:00Z')`, now.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	for _, n := range []struct{ pk, name, role string }{
		{ob1788Rep1Byte, "One Byte", "repeater"},
		{ob1788RepMoved, "Moved", "repeater"},
		{ob1788RepZeroD, "Zero Direct", "repeater"},
		{ob1788RepZeroF, "Zero Flood", "repeater"},
		{ob1788Companion, "Companion", "companion"},
	} {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
			n.pk, n.name, n.role, now.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	id := 0
	advert := func(raw, pk, name string, route int, at time.Time) {
		id++
		insertAdvert(t, db, id, raw, fmt.Sprintf("ob1788%04d", id), pk, name, route, at.Format(time.RFC3339), at.Unix())
	}
	old, hourAgo, recent := now.Add(-3*time.Hour), now.Add(-time.Hour), now.Add(-10*time.Minute)
	advert("1101AB00", ob1788Rep1Byte, "One Byte", 1, old)
	advert("1101AB00", ob1788Rep1Byte, "One Byte", 1, recent)
	advert("120000", ob1788Rep1Byte, "One Byte", 2, recent.Add(time.Minute))
	advert("1141ABCD00", ob1788RepMoved, "Moved", 1, hourAgo)
	advert("1101AB00", ob1788RepMoved, "Moved", 1, old)
	advert("120000", ob1788RepZeroD, "Zero Direct", 2, recent)
	advert("110000", ob1788RepZeroF, "Zero Flood", 1, recent)
	advert("1101AB00", ob1788Companion, "Companion", 1, old)

	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	return s
}

func oneByteByPK(t *testing.T, res map[string]interface{}) map[string]OneByteNode {
	t.Helper()
	list, ok := res["oneByteNodes"].([]OneByteNode)
	if !ok {
		t.Fatalf("oneByteNodes is %T, want []OneByteNode", res["oneByteNodes"])
	}
	out := make(map[string]OneByteNode, len(list))
	for _, n := range list {
		out[n.Pubkey] = n
	}
	return out
}

func repeatersIn(list []OneByteNode) int {
	n := 0
	for _, e := range list {
		if strings.Contains(strings.ToLower(e.Role), "repeater") {
			n++
		}
	}
	return n
}

// Acceptance 1: a repeater whose adverts carry 1-byte paths is listed; one
// that moved to 2 bytes is not, because its newer advert says so; a zero-hop
// direct advert 0x00 makes no node 1-byte; a zero-hop flood advert 0x00 does.
// Every listed node has hash size 1 by the badge's own function.
func TestOneByteNodesFollowTheBadgeRule1788(t *testing.T) {
	s := ob1788Store(t)
	res := s.computeAnalyticsHashSizes("", "", TimeWindow{})
	got := oneByteByPK(t, res)

	want := []string{ob1788Rep1Byte, ob1788RepZeroF, ob1788Companion} // sorted
	keys := make([]string, 0, len(got))
	for pk := range got {
		keys = append(keys, pk)
	}
	sort.Strings(keys)
	if fmt.Sprint(keys) != fmt.Sprint(want) {
		t.Fatalf("oneByteNodes = %v, want %v", keys, want)
	}

	hashInfo := s.GetNodeHashSizeInfo()
	for pk := range got {
		if hs := badgeHashSize(hashInfo[pk], s.LastKnownAdverts()[pk].HashSize); hs != 1 {
			t.Errorf("%s listed but its badge hash size is %d", pk[:4], hs)
		}
	}
	if hs := badgeHashSize(hashInfo[ob1788RepMoved], 0); hs != 2 {
		t.Errorf("moved repeater: badge hash size %d, want 2 (the newer advert)", hs)
	}
	if _, ok := hashInfo[ob1788RepZeroD]; ok {
		t.Error("a zero-hop direct advert 0x00 gave the node a hash size")
	}

	// The moved repeater is an adopter now, not a 1-byte node.
	adopter := false
	for _, n := range res["multiByteNodes"].([]map[string]interface{}) {
		if n["pubkey"] == ob1788RepMoved && n["hashSize"] == 2 {
			adopter = true
		}
	}
	if !adopter {
		t.Error("the moved repeater is not a 2-byte adopter")
	}

	// Own 1-byte adverts: the zero-hop direct one does not count.
	if n := got[ob1788Rep1Byte]; n.OneBytePackets != 2 || n.Role != "repeater" || n.Name != "One Byte" || n.LastAdvert == "" {
		t.Errorf("1-byte repeater row = %+v, want 2 own 1-byte adverts, role, name and last advert", n)
	}
	if n := got[ob1788RepZeroF]; n.OneBytePackets != 1 {
		t.Errorf("zero-hop flood repeater counted %d 1-byte adverts, want 1", n.OneBytePackets)
	}

	dr := res["distributionByRepeaters"].(map[string]int)
	list := res["oneByteNodes"].([]OneByteNode)
	if dr["1"] != 2 || repeatersIn(list) != dr["1"] || dr["2"] != 1 || dr["0"] != 1 {
		t.Errorf("distributionByRepeaters = %v, repeaters in the list = %d; want 1:2 (= list) 2:1 0:1", dr, repeatersIn(list))
	}

	// Most own 1-byte adverts first, then by pubkey.
	if list[0].Pubkey != ob1788Rep1Byte {
		t.Errorf("first row %s, want the repeater with the most 1-byte adverts", list[0].Pubkey[:4])
	}
}

// Acceptance 1, second half: while only the 1-byte advert exists the node is
// listed; once a newer 2-byte advert arrives it leaves the list.
func TestOneByteNodeLeavesWhenNewerAdvertSaysTwoBytes1788(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC().Truncate(time.Second)
	db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES ('obs1', 'Obs', 'AAR', ?, '2026-01-01T00:00:00Z')`, now.Format(time.RFC3339))
	db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen) VALUES (?, 'Mover', 'repeater', ?, '2026-01-01T00:00:00Z')`, ob1788RepMoved, now.Format(time.RFC3339))
	old := now.Add(-2 * time.Hour)
	insertAdvert(t, db, 1, "1101AB00", "mover1", ob1788RepMoved, "Mover", 1, old.Format(time.RFC3339), old.Unix())

	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	if _, ok := oneByteByPK(t, s.computeAnalyticsHashSizes("", "", TimeWindow{}))[ob1788RepMoved]; !ok {
		t.Fatal("repeater with only a 1-byte advert is not listed")
	}

	newer := now.Add(-time.Minute)
	insertAdvert(t, db, 2, "1141ABCD00", "mover2", ob1788RepMoved, "Mover", 1, newer.Format(time.RFC3339), newer.Unix())
	s2 := NewPacketStore(db, nil)
	if err := s2.Load(); err != nil {
		t.Fatal(err)
	}
	if _, ok := oneByteByPK(t, s2.computeAnalyticsHashSizes("", "", TimeWindow{}))[ob1788RepMoved]; ok {
		t.Error("repeater still listed after a newer 2-byte advert")
	}
}

// Review round 2: out-of-order ingest. The store holds the moved repeater's
// newer 2-byte advert first and its older 1-byte advert last (late MQTT
// delivery, chunked cold load). The badge orders adverts by time, so the
// node is 2-byte: an adopter, not a 1-byte node, and counted under "2" in
// distributionByRepeaters. A rule that takes the advert last in store order
// gets all three wrong.
func TestOneByteNodesIgnoreStoreOrder1788(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	newer := makeHashSizeAdvert(ob1788RepMoved, "Moved", now.Add(-time.Hour).Format(time.RFC3339)) // path byte 0x41: 2 bytes
	older := makeHashSizeAdvert(ob1788RepMoved, "Moved", now.Add(-3*time.Hour).Format(time.RFC3339))
	older.RawHex = "1101aa00" // path byte 0x01: 1 byte
	older.Hash = "adv-moved-older"
	// A repeater that stays on 1 byte, so the 1-byte figure is not trivially 0.
	stay := makeHashSizeAdvert(ob1788Rep1Byte, "Stays", now.Add(-2*time.Hour).Format(time.RFC3339))
	stay.RawHex = "1101aa00"
	packets := []*StoreTx{newer, stay, older} // the older 1-byte advert is last
	s := newTieOrderStore(packets)
	s.byPayloadType[PayloadADVERT] = packets
	s.nodeCache = []nodeInfo{
		{PublicKey: ob1788RepMoved, Name: "Moved", Role: "repeater"},
		{PublicKey: ob1788Rep1Byte, Name: "Stays", Role: "repeater"},
	}

	res := s.computeAnalyticsHashSizes("", "", TimeWindow{})
	got := oneByteByPK(t, res)
	if _, ok := got[ob1788RepMoved]; ok {
		t.Error("oneByteNodes lists the moved repeater: its 1-byte advert is last in store order but older")
	}
	if _, ok := got[ob1788Rep1Byte]; !ok {
		t.Error("oneByteNodes lost the repeater that stays on 1 byte")
	}
	adopter := false
	for _, n := range res["multiByteNodes"].([]map[string]interface{}) {
		if n["pubkey"] == ob1788RepMoved && n["hashSize"] == 2 {
			adopter = true
		}
	}
	if !adopter {
		t.Errorf("multiByteNodes = %v, want the moved repeater at 2 bytes", res["multiByteNodes"])
	}
	if dr := res["distributionByRepeaters"].(map[string]int); dr["1"] != 1 || dr["2"] != 1 {
		t.Errorf("distributionByRepeaters = %v, want 1:1 2:1", dr)
	}
}

// A node the 7-day packet window knows nothing about takes its width from the
// #807 last-known snapshot, as its badge does.
func TestOneByteNodesUseLastKnownSize1788(t *testing.T) {
	if got := badgeHashSize(nil, 1); got != 1 {
		t.Errorf("badgeHashSize(nil, 1) = %d, want 1", got)
	}
	if got := badgeHashSize(&hashSizeNodeInfo{HashSize: 2}, 1); got != 2 {
		t.Errorf("badgeHashSize(window 2, last-known 1) = %d, want 2: the window wins", got)
	}
	if got := badgeHashSize(nil, 0); got != 0 {
		t.Errorf("badgeHashSize(nil, 0) = %d, want 0 (unknown)", got)
	}
	// Same as the node API's own enrichment.
	for _, c := range []struct {
		info *hashSizeNodeInfo
		lk   int
	}{{nil, 0}, {nil, 1}, {nil, 3}, {&hashSizeNodeInfo{HashSize: 1, AllSizes: map[int]bool{1: true}}, 2}, {&hashSizeNodeInfo{HashSize: 3, AllSizes: map[int]bool{3: true}}, 0}} {
		node := map[string]interface{}{}
		EnrichNodeWithHashSize(node, c.info)
		EnrichNodeWithLastKnownHashSize(node, c.lk)
		want := 0
		if v, ok := node["hash_size"].(int); ok {
			want = v
		}
		if got := badgeHashSize(c.info, c.lk); got != want {
			t.Errorf("badgeHashSize(%v, %d) = %d, node API hash_size = %d", c.info, c.lk, got, want)
		}
	}
}

// Acceptance 2, over the API with a window and a filter (region, kommune):
// the repeaters in oneByteNodes are as many as distributionByRepeaters' 1-byte
// figure. A node with no 1-byte advert in the window stays listed (the list
// spans the retained history like the repeater figure) with a 0 count.
func TestOneByteRepeatersEqualDistributionByRepeaters1788(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	old, recent := now.Add(-2*time.Hour), now.Add(-10*time.Minute)
	extra := []struct{ pk, name, role string }{
		{pkDagi("d"), "Aarhus 1-byte repeater", "repeater"},
		{pkDagi("e"), "Aarhus companion", "companion"},
		{pkDagi("f"), "Aarhus zero-hop direct", "repeater"},
	}
	seed := func(t *testing.T, db *DB) {
		t.Helper()
		seedDagiRows(t, db, now)
		for _, n := range extra {
			if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, 56.1567, 10.2108, ?, '2026-01-01T00:00:00Z')`,
				n.pk, n.name, n.role, now.Format(time.RFC3339)); err != nil {
				t.Fatal(err)
			}
		}
		frames := []struct {
			pk, name, raw, path string
			at                  time.Time
		}{
			{dagiSeedNodes[0].pk, dagiSeedNodes[0].name, "1101AA00", `["AA"]`, old},
			{dagiSeedNodes[0].pk, dagiSeedNodes[0].name, "1101AA00", `["AA"]`, recent},
			{extra[0].pk, extra[0].name, "1101AA00", `["AA"]`, recent},
			{extra[1].pk, extra[1].name, "1101AA00", `["AA"]`, old},
			{extra[2].pk, extra[2].name, "120000", `[]`, recent},
			// Hidden identities (blacklisted, hidden name prefix) with 1-byte adverts.
			{pkDagi("a"), "Blacklisted no GPS", "1101AA00", `["AA"]`, recent},
			{pkDagi("b"), "zzHidden no GPS", "1101AA00", `["AA"]`, recent},
		}
		for i, f := range frames {
			dagiSeedFrame(t, db, 300+i, f.raw, f.path, fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":%q}`, f.pk, f.name), PayloadADVERT, f.pk, 1, f.at)
		}
	}
	srv, router := newDagiServerSeeded(t, dagiSeedConfig(), "memory", seed)

	type resp struct {
		DistributionByRepeaters map[string]int
		OneByteNodes            []OneByteNode
	}
	load := func(q string) resp {
		t.Helper()
		var got resp
		dagiGetJSON(t, router, "/api/analytics/hash-sizes"+q, &got)
		return got
	}
	count := func(r resp, pk string) (int, bool) {
		for _, n := range r.OneByteNodes {
			if n.Pubkey == pk {
				return n.OneBytePackets, true
			}
		}
		return 0, false
	}

	scope := "?region=AAR&kommune=0751"
	for _, q := range []string{scope, scope + "&window=1h"} {
		r := load(q)
		if r.DistributionByRepeaters["1"] != 2 || repeatersIn(r.OneByteNodes) != r.DistributionByRepeaters["1"] {
			t.Errorf("%s: repeaters in oneByteNodes = %d, distributionByRepeaters = %v; want both 2", q, repeatersIn(r.OneByteNodes), r.DistributionByRepeaters)
		}
		if len(r.OneByteNodes) != 3 {
			t.Errorf("%s: oneByteNodes = %+v, want the two repeaters and the companion", q, r.OneByteNodes)
		}
		if _, ok := count(r, extra[2].pk); ok {
			t.Errorf("%s: the repeater with an unknown width is listed", q)
		}
	}
	if c, _ := count(load(scope), dagiSeedNodes[0].pk); c != 2 {
		t.Errorf("Aarhus C: %d 1-byte adverts over the retained history, want 2", c)
	}
	win := load(scope + "&window=1h")
	if c, _ := count(win, dagiSeedNodes[0].pk); c != 1 {
		t.Errorf("Aarhus C: %d 1-byte adverts in the last hour, want 1", c)
	}
	if c, ok := count(win, extra[1].pk); !ok || c != 0 {
		t.Errorf("companion with only an old 1-byte advert: listed=%t count=%d, want listed with 0", ok, c)
	}

	// Hidden identities: left out of the list like the adopters list; the
	// repeater figure (not filtered by identity today) still counts them.
	unscoped := load("")
	for _, pk := range []string{pkDagi("a"), pkDagi("b")} {
		if _, ok := count(unscoped, pk); ok {
			t.Errorf("hidden identity %s… listed", pk[:4])
		}
	}
	raw := oneByteByPK(t, srv.store.GetAnalyticsHashSizes("", "", TimeWindow{}))
	if _, ok := raw[pkDagi("a")]; !ok {
		t.Error("the store's answer lost the blacklisted node: hiding belongs to the response, not the computation")
	}
}

// The adopters list and the 1-byte list never share a node, and both agree
// with the node API's hash_size on the real fixture. Logs what it counted.
func TestOneByteNodesOnFixture1788(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "fixture.db")
	copyFileForMeasure(t, filepath.Join("..", "..", "test-fixtures", "e2e-fixture.db"), dbPath)
	db, err := OpenDB(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := NewPacketStore(db, nil)
	s.graph.Store(loadNeighborEdgesFromDB(db.conn))
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	s.refreshLastKnownAdverts()
	res := s.computeAnalyticsHashSizes("", "", TimeWindow{})
	list := res["oneByteNodes"].([]OneByteNode)
	dr := res["distributionByRepeaters"].(map[string]int)
	hashInfo, lastKnown := s.GetNodeHashSizeInfo(), s.LastKnownAdverts()

	roles := map[string]int{}
	for _, n := range list {
		roles[n.Role]++
		if hs := badgeHashSize(hashInfo[n.Pubkey], lastKnown[n.Pubkey].HashSize); hs != 1 {
			t.Errorf("%s listed with badge hash size %d", n.Pubkey[:8], hs)
		}
	}
	for _, n := range res["multiByteNodes"].([]map[string]interface{}) {
		pk := n["pubkey"].(string)
		for _, o := range list {
			if o.Pubkey == pk {
				t.Errorf("%s is both an adopter and a 1-byte node", pk[:8])
			}
		}
	}
	if repeatersIn(list) != dr["1"] || dr["1"] == 0 {
		t.Errorf("repeaters in the list %d, distributionByRepeaters %v", repeatersIn(list), dr)
	}
	t.Logf("fixture: total=%v distribution=%v distributionByRepeaters=%v multiByteNodes=%d oneByteNodes=%d by role %v",
		res["total"], res["distribution"], dr, len(res["multiByteNodes"].([]map[string]interface{})), len(list), roles)
}

// BenchmarkComputeAnalyticsHashSizes1788 measures the whole Hash Sizes
// computation on a synthetic store: 2,000 nodes, 60,000 adverts (a mix of
// 1-, 2- and 3-byte flood adverts and zero-hop direct ones) and 40,000
// relayed non-advert packets, all in the last 24 h.
func BenchmarkComputeAnalyticsHashSizes1788(b *testing.B) {
	s := hashSizes1788World(b)
	s.GetNodeHashSizeInfo() // warm, as the recomputer's capability pass does
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = s.computeAnalyticsHashSizes("", "", TimeWindow{})
	}
}

// BenchmarkGetAnalyticsHashSizes2052 measures a cold full request at fleet
// scale, including capability inference and response construction.
func BenchmarkGetAnalyticsHashSizes2052(b *testing.B) {
	s := hashSizes1788WorldN(b, 2500)
	s.rfCacheTTL = 0
	s.GetNodeHashSizeInfo()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = s.GetAnalyticsHashSizes("", "", TimeWindow{})
	}
}

// BenchmarkNodeHashSizeInfoCold1788 is the badge's per-node pass on the same
// store: what a Hash Sizes request pays on top when the 15 s badge cache has
// expired and no capability pass refreshed it.
func BenchmarkNodeHashSizeInfoCold1788(b *testing.B) {
	s := hashSizes1788World(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = s.computeNodeHashSizeInfo()
	}
}

func hashSizes1788World(b *testing.B) *PacketStore {
	return hashSizes1788WorldN(b, 2000)
}

func hashSizes1788WorldN(b *testing.B, nodes int) *PacketStore {
	b.Helper()
	const adverts, others = 60000, 40000
	db := setupTestDB(b)
	b.Cleanup(func() { db.Close() })
	now := time.Now().UTC().Truncate(time.Second)
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	tx.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES ('obs1', 'Obs', 'AAR', ?, '2026-01-01T00:00:00Z')`, now.Format(time.RFC3339))
	roles := []string{"repeater", "repeater", "repeater", "companion", "room"}
	pks := make([]string, nodes)
	for i := range pks {
		pks[i] = fmt.Sprintf("%064x", 0x1788000+i)
		tx.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
			pks[i], fmt.Sprintf("n%d", i), roles[i%len(roles)], now.Format(time.RFC3339))
	}
	pathBytes := []string{"01AB", "41ABCD", "81ABCDEF", "00"}
	id := 0
	insert := func(raw, path, decoded string, payload int, at time.Time) {
		id++
		res, err := tx.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (?, ?, ?, 1, ?, ?)`,
			raw, fmt.Sprintf("b1788%011d", id), at.Format(time.RFC3339), payload, decoded)
		if err != nil {
			b.Fatal(err)
		}
		txID, _ := res.LastInsertId()
		tx.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, 1, 5, -90, ?, ?)`, txID, path, at.Unix())
	}
	for i := 0; i < adverts; i++ {
		at := now.Add(-time.Duration(adverts-i) * time.Second)
		pb := pathBytes[i%len(pathBytes)]
		raw, path := "11"+pb+"00", `["AB"]`
		if pb == "00" {
			raw, path = "120000", `[]`
		}
		pk := pks[(i*7)%nodes]
		insert(raw, path, fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":"n"}`, pk), PayloadADVERT, at)
	}
	for i := 0; i < others; i++ {
		at := now.Add(-time.Duration(others-i) * time.Second)
		insert("15"+pathBytes[i%3]+"00", `["AB"]`, `{"type":"GRP_TXT"}`, 5, at)
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		b.Fatal(err)
	}
	return s
}
