package main

// #1042 M1 — the Network Digest per DAGI area.
//
// The CI fixture has no node inside Denmark and only old timestamps, so
// every test here seeds its own nodes at real Danish places (the positions
// of dagiSeedNodes, checked against the lookup in TestDagiSeedPlaces) with
// timestamps relative to the run.

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// digestScopeNode is one seeded node: its position, first_seen offset and
// origin.
type digestScopeNode struct {
	pk, name string
	lat, lon interface{}
	age      time.Duration // first_seen = now - age
	foreign  bool
}

func pkDigest(c string) string { return pkDagi("d") + c }

var (
	digestAarhusC   = pkDigest("1") // Østjylland, domestic, new
	digestAarhusN   = pkDigest("2") // Østjylland, foreign, new
	digestOdense    = pkDigest("3") // Fyn, new
	digestOdenseBL  = pkDigest("4") // Fyn, blacklisted, new
	digestNoGPS     = pkDigest("5") // unpositioned, new
	digestAarhusOld = pkDigest("6") // Østjylland, first seen before the window
	digestHiddenGPS = pkDigest("7") // unpositioned, hidden name prefix
)

var digestScopeNodes = []digestScopeNode{
	{digestAarhusC, "Aarhus C", 56.1567, 10.2108, time.Hour, false},
	{digestAarhusN, "Aarhus N", 56.1800, 10.2000, 2 * time.Hour, true},
	{digestOdense, "Odense", 55.3959, 10.3883, 3 * time.Hour, false},
	{digestOdenseBL, "Odense BL", 55.3960, 10.3884, time.Hour, false},
	{digestNoGPS, "No GPS", nil, nil, time.Hour, false},
	{digestAarhusOld, "Aarhus old", 56.1570, 10.2110, 30 * 24 * time.Hour, false},
	{digestHiddenGPS, "zzHidden no GPS", nil, nil, 30 * 24 * time.Hour, false},
}

// digestScopeChange is one seeded node_changes row.
type digestScopeChange struct {
	pk, kind, old, new string
	age                time.Duration
}

var digestScopeChanges = []digestScopeChange{
	{digestAarhusC, "role", "companion", "repeater", 30 * time.Minute},
	{digestAarhusOld, "name", "Aarhus older", "Aarhus old", 40 * time.Minute},
	{digestOdense, "position", "55.30,10.30", "55.3959,10.3883", 50 * time.Minute},
	{digestOdenseBL, "name", "Odense B", "Odense BL", 20 * time.Minute},
	{digestNoGPS, "role", "companion", "repeater", 25 * time.Minute},
	{digestAarhusC, "name", "Aarhus", "Aarhus C", 10 * 24 * time.Hour}, // before the window
}

func digestScopeConfig() *Config {
	return &Config{
		Areas:              map[string]AreaEntry{"AARC": dagiSeedArea},
		NodeBlacklist:      []string{digestOdenseBL},
		HiddenNamePrefixes: []string{"zzHidden"},
	}
}

// ensureDigestTables creates the tables the digest reads that the test DB
// leaves out.
func ensureDigestTables(t testing.TB, db *DB) {
	t.Helper()
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL, last_seen TEXT, first_seen TEXT)`,
		`CREATE TABLE IF NOT EXISTS node_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, public_key TEXT NOT NULL, change_type TEXT NOT NULL, old_value TEXT, new_value TEXT, detected_at TEXT NOT NULL)`,
	} {
		if _, err := db.conn.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
}

func seedDigestNodes(t testing.TB, db *DB, now time.Time, nodes []digestScopeNode, changes []digestScopeChange) {
	t.Helper()
	ensureDigestTables(t, db)
	tx, err := db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range nodes {
		seen := now.Add(-n.age).Format(time.RFC3339)
		foreign := 0
		if n.foreign {
			foreign = 1
		}
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, foreign_advert) VALUES (?, ?, 'repeater', ?, ?, ?, ?, ?)`,
			n.pk, n.name, n.lat, n.lon, now.Add(-time.Minute).Format(time.RFC3339), seen, foreign); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range changes {
		if _, err := tx.Exec(`INSERT INTO node_changes (public_key, change_type, old_value, new_value, detected_at) VALUES (?, ?, ?, ?, ?)`,
			c.pk, c.kind, c.old, c.new, now.Add(-c.age).Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func newDigestScopeServer(t *testing.T, cfg *Config) (*Server, http.Handler) {
	t.Helper()
	now := time.Now().UTC()
	srv, router := newDagiServerSeeded(t, cfg, "memory", func(t *testing.T, db *DB) {
		seedDigestNodes(t, db, now, digestScopeNodes, digestScopeChanges)
	})
	return srv, router
}

func digestGet(t *testing.T, router http.Handler, query string) NetworkDigest {
	t.Helper()
	w := dagiGet(t, router, "/api/analytics/network-digest"+query)
	if w.Code != 200 {
		t.Fatalf("%s: %d %s", query, w.Code, w.Body.String())
	}
	var d NetworkDigest
	if err := json.Unmarshal(w.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	return d
}

// digestCounts is the counted part of a digest.
type digestCounts struct{ newNodes, role, name, position, resurrected int }

func countsOf(d NetworkDigest) digestCounts {
	return digestCounts{d.NewNodes, d.RoleChanges, d.NameChanges, d.PositionMoves, d.Resurrections}
}

// Each scope counts the new nodes and changes of the nodes whose current
// position is in it, and nothing else.
func TestNetworkDigestScopeCounts(t *testing.T) {
	_, router := newDigestScopeServer(t, digestScopeConfig())
	cases := []struct {
		q    string
		want digestCounts
	}{
		// National: Aarhus C, Aarhus N, Odense, No GPS are new (the
		// blacklisted node is not); role ×2 (Aarhus C, No GPS), name ×1
		// (Aarhus old), position ×1 (Odense).
		{"", digestCounts{4, 2, 1, 1, 0}},
		{"?landsdel=" + dagiLandsdelOestjylland, digestCounts{2, 1, 1, 0, 0}},
		{"?landsdel=" + dagiLandsdelFyn, digestCounts{1, 0, 0, 1, 0}},
		{"?kommune=0751", digestCounts{2, 1, 1, 0, 0}},
		{"?dkregion=1082", digestCounts{2, 1, 1, 0, 0}},
		{"?postnr=5000", digestCounts{1, 0, 0, 1, 0}},
		// A known area nobody is in: everything filtered out.
		{"?landsdel=" + dagiLandsdelBornholm, digestCounts{}},
	}
	for _, c := range cases {
		if got := countsOf(digestGet(t, router, c.q)); got != c.want {
			t.Errorf("%q: got %+v, want %+v", c.q, got, c.want)
		}
	}
}

// The scope is ANDed with origin.
func TestNetworkDigestScopeAndOrigin(t *testing.T) {
	_, router := newDigestScopeServer(t, digestScopeConfig())
	cases := []struct {
		q    string
		want digestCounts
	}{
		{"?origin=domestic&landsdel=" + dagiLandsdelOestjylland, digestCounts{1, 1, 1, 0, 0}},
		{"?origin=foreign&landsdel=" + dagiLandsdelOestjylland, digestCounts{1, 0, 0, 0, 0}},
		{"?origin=foreign&landsdel=" + dagiLandsdelFyn, digestCounts{}},
		{"?origin=foreign", digestCounts{1, 0, 0, 0, 0}},
	}
	for _, c := range cases {
		d := digestGet(t, router, c.q)
		if got := countsOf(d); got != c.want {
			t.Errorf("%q: got %+v, want %+v", c.q, got, c.want)
		}
	}
}

// The response names the scope and reports the visible nodes without a
// position, which no scope can include; without a scope both are absent.
func TestNetworkDigestScopeFields(t *testing.T) {
	_, router := newDigestScopeServer(t, digestScopeConfig())
	d := digestGet(t, router, "?landsdel="+dagiLandsdelOestjylland)
	if d.Scope == nil || d.Scope.Param != "landsdel" || d.Scope.Code != dagiLandsdelOestjylland || d.Scope.Name != "Østjylland" {
		t.Errorf("scope = %+v", d.Scope)
	}
	// No GPS counts; the hidden-name node without a position does not.
	if d.Unpositioned == nil || *d.Unpositioned != 1 {
		t.Errorf("unpositioned = %v, want 1", d.Unpositioned)
	}
	// The configured-area breakdown is narrowed too: Aarhus C only.
	if len(d.AreaBreakdown) != 1 || d.AreaBreakdown[0].Count != 1 || d.AreaBreakdown[0].Nodes[0].PublicKey != digestAarhusC {
		t.Errorf("areaBreakdown = %+v", d.AreaBreakdown)
	}
	fyn := digestGet(t, router, "?landsdel="+dagiLandsdelFyn)
	if len(fyn.AreaBreakdown) != 0 {
		t.Errorf("Fyn areaBreakdown = %+v", fyn.AreaBreakdown)
	}
	// A street postcode reports its group's code (the group's lowest), not
	// the code it was asked by.
	group, ok := dagiIndexOrNil().layers[DagiPostnummer].filterKey("1100")
	if !ok || group == "1100" {
		t.Fatalf("seed check: 1100 is in group %q (%v)", group, ok)
	}
	kbh := digestGet(t, router, "?postnr=1100")
	if kbh.Scope == nil || kbh.Scope.Param != "postnr" || kbh.Scope.Code != group || kbh.Scope.Name == "" {
		t.Errorf("postnr scope = %+v, want code %s", kbh.Scope, group)
	}
	// A known area nobody is in still reports its scope and the count.
	empty := digestGet(t, router, "?landsdel="+dagiLandsdelBornholm)
	if empty.Scope == nil || empty.Scope.Code != dagiLandsdelBornholm || empty.Unpositioned == nil {
		t.Errorf("empty scope = %+v %v", empty.Scope, empty.Unpositioned)
	}
	national := digestGet(t, router, "")
	if national.Scope != nil || national.Unpositioned != nil {
		t.Errorf("national: scope %+v unpositioned %v", national.Scope, national.Unpositioned)
	}
}

// An unknown code, more than one DAGI param, and any code while DAGI is
// off answer 400, as the other analytics endpoints do.
func TestNetworkDigestScopeRejects(t *testing.T) {
	_, router := newDigestScopeServer(t, digestScopeConfig())
	for _, q := range []string{
		"?landsdel=999999",
		"?kommune=9999",
		"?postnr=0001",
		"?dkregion=1",
		"?landsdel=" + dagiLandsdelFyn + "&kommune=0461",
		"?origin=domestic&landsdel=nope",
		// A known code beside an unknown one is not a scope of one.
		"?landsdel=" + dagiLandsdelFyn + "&kommune=9999",
	} {
		if w := dagiGet(t, router, "/api/analytics/network-digest"+q); w.Code != 400 {
			t.Errorf("%s: %d %s", q, w.Code, w.Body.String())
		}
	}
	if w := dagiGet(t, router, "/api/analytics/network-digest?landsdel="+dagiLandsdelFyn+"&kommune=9999"); !strings.Contains(w.Body.String(), "unknown kommune") {
		t.Errorf("known + unknown: %s", w.Body.String())
	}
	cfg := digestScopeConfig()
	off := false
	cfg.Dagi = &DagiConfig{Enabled: &off}
	_, offRouter := newDigestScopeServer(t, cfg)
	// The message names the cause: DAGI is off, not an unknown code.
	for _, q := range []string{"?landsdel=" + dagiLandsdelFyn, "?kommune=9999"} {
		if w := dagiGet(t, offRouter, "/api/analytics/network-digest"+q); w.Code != 400 || !strings.Contains(w.Body.String(), "DAGI is off") {
			t.Errorf("DAGI off %s: %d %s", q, w.Code, w.Body.String())
		}
	}
	if w := dagiGet(t, offRouter, "/api/analytics/network-digest"); w.Code != 200 {
		t.Errorf("DAGI off, no params: %d", w.Code)
	}
}

// Without a packet store there is no membership: a DAGI param answers 400
// rather than an unscoped digest.
func TestNetworkDigestScopeNoStore(t *testing.T) {
	srv, router := newDigestScopeServer(t, digestScopeConfig())
	srv.store = nil
	// The message names the missing store, not DAGI, which is on.
	if w := dagiGet(t, router, "/api/analytics/network-digest?landsdel="+dagiLandsdelFyn); w.Code != 400 ||
		!strings.Contains(w.Body.String(), "no packet store") || strings.Contains(w.Body.String(), "DAGI is off") {
		t.Errorf("no store: %d %s", w.Code, w.Body.String())
	}
	if w := dagiGet(t, router, "/api/analytics/network-digest"); w.Code != 200 {
		t.Errorf("no store, no params: %d", w.Code)
	}
}

// With every visible node positioned, a scoped digest still carries
// unpositioned, as 0: the page reads the field, so it must not be dropped.
func TestNetworkDigestScopeUnpositionedZero(t *testing.T) {
	var nodes []digestScopeNode
	for _, n := range digestScopeNodes {
		if n.pk != digestNoGPS { // zzHidden no GPS stays: hidden, so not counted
			nodes = append(nodes, n)
		}
	}
	now := time.Now().UTC()
	_, router := newDagiServerSeeded(t, digestScopeConfig(), "memory", func(t *testing.T, db *DB) {
		seedDigestNodes(t, db, now, nodes, nil)
	})
	w := dagiGet(t, router, "/api/analytics/network-digest?landsdel="+dagiLandsdelOestjylland)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"unpositioned":0`) {
		t.Errorf("scoped, all positioned: %d %s", w.Code, w.Body.String())
	}
}

// A hidden node inside the scope is counted nowhere: not as new, not in a
// change, not in the area breakdown and not as unpositioned.
func TestNetworkDigestScopeHiddenNode(t *testing.T) {
	cfg := digestScopeConfig()
	cfg.NodeBlacklist = nil
	_, open := newDigestScopeServer(t, cfg)
	// Unhidden, Odense BL is a new node in Fyn with a name change.
	if got := countsOf(digestGet(t, open, "?landsdel="+dagiLandsdelFyn)); got != (digestCounts{2, 0, 1, 1, 0}) {
		t.Fatalf("seed check, unhidden: %+v", got)
	}
	_, router := newDigestScopeServer(t, digestScopeConfig())
	if got := countsOf(digestGet(t, router, "?landsdel="+dagiLandsdelFyn)); got != (digestCounts{1, 0, 0, 1, 0}) {
		t.Errorf("hidden: %+v", got)
	}
	// A hidden name prefix hides it the same way.
	cfg = digestScopeConfig()
	cfg.NodeBlacklist = nil
	cfg.HiddenNamePrefixes = []string{"zzHidden", "Odense B"}
	_, prefix := newDigestScopeServer(t, cfg)
	if got := countsOf(digestGet(t, prefix, "?landsdel="+dagiLandsdelFyn)); got != (digestCounts{1, 0, 0, 1, 0}) {
		t.Errorf("hidden prefix: %+v", got)
	}
}

// The capped flags keep their meaning under a scope: they say the
// network-wide fetch was cut inside the window, so an area's counts can be
// a floor even when the area itself is quiet.
func TestNetworkDigestScopeCappedFlags(t *testing.T) {
	now := time.Now().UTC()
	var nodes []digestScopeNode
	var changes []digestScopeChange
	for i := 0; i < newNodesSQLFetchCap; i++ {
		pk := fmt.Sprintf("%063x%d", i, 1)
		nodes = append(nodes, digestScopeNode{pk, "Fyn", 55.3959, 10.3883, time.Duration(i+1) * time.Minute, false})
		changes = append(changes, digestScopeChange{pk, "role", "companion", "repeater", time.Duration(i+1) * time.Minute})
	}
	_, router := newDagiServerSeeded(t, digestScopeConfig(), "memory", func(t *testing.T, db *DB) {
		seedDigestNodes(t, db, now, nodes, changes)
	})
	d := digestGet(t, router, "?landsdel="+dagiLandsdelOestjylland)
	if !d.NewNodesCapped || !d.ChangesCapped {
		t.Errorf("Østjylland: newNodesCapped %v changesCapped %v, want both", d.NewNodesCapped, d.ChangesCapped)
	}
	if got := countsOf(d); got != (digestCounts{}) {
		t.Errorf("Østjylland counts %+v", got)
	}
	fyn := digestGet(t, router, "?landsdel="+dagiLandsdelFyn)
	if !fyn.NewNodesCapped || !fyn.ChangesCapped || fyn.NewNodes != newNodesSQLFetchCap || fyn.RoleChanges != nodeChangesSQLFetchCap {
		t.Errorf("Fyn: %+v", fyn)
	}
}

var digestTimestamp = regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ`)

// digestNoSectionsJSON is the M2 sections (#1042) of a digest in which
// nothing went quiet or missing and nothing was relayed: lists are [], not
// null. No traffic walk ran, so the busiest list is pending (#1782).
const digestNoSectionsJSON = `,"goneQuiet":{"nodes":[],"repeaters":0,"rooms":0,"companions":0,"sensors":0},"missingObservers":{"observers":[],"count":0,"missingBefore":0,"gapList":"#/analytics?tab=dagi-areas\u0026gap=observer"},"busiestRepeaters":{"windowFrom":"<ts>","windowTo":"<ts>","partialWindow":false,"repeaters":[],"pending":true}`

// Without DAGI params the response is byte for byte what it was before
// #1042 (timestamps aside, which move with the clock), plus M2's sections.
func TestNetworkDigestNoScopeGolden(t *testing.T) {
	_, router := newDigestScopeServer(t, digestScopeConfig())
	for _, c := range []struct{ q, want string }{
		{"", `{"window":"7d","origin":"all","since":"<ts>","newNodes":4,"roleChanges":2,"nameChanges":1,"positionMoves":1,"resurrections":0,"areaBreakdown":[{"label":"Aarhus C box","count":1,"nodes":[{"publicKey":"` + digestAarhusC + `","name":"Aarhus C","firstSeen":"<ts>"}]}]` + digestNoSectionsJSON + `}`},
		{"?window=30d&origin=foreign", `{"window":"30d","origin":"foreign","since":"<ts>","newNodes":1,"roleChanges":0,"nameChanges":0,"positionMoves":0,"resurrections":0` + digestNoSectionsJSON + `}`},
	} {
		w := dagiGet(t, router, "/api/analytics/network-digest"+c.q)
		got := digestTimestamp.ReplaceAllString(w.Body.String(), "<ts>")
		if w.Code != 200 || got != c.want+"\n" {
			t.Errorf("%q:\n got %s\nwant %s", c.q, got, c.want)
		}
	}
}

// digestPerfServer is the plan's scale: 3K nodes across Denmark (a quarter
// around Aarhus, 1 in 25 without a position), 500 of them first seen inside
// the window, and 500 changes inside it. #1042 M2 adds the sections' data
// (seedDigestSectionsPerf) and runs the recomputers, as production does.
func digestPerfServer(t testing.TB) (*Server, http.Handler) {
	t.Helper()
	now := time.Now().UTC()
	r := rand.New(rand.NewSource(1042))
	nodes := make([]digestScopeNode, 0, 3000)
	changes := make([]digestScopeChange, 0, nodeChangesSQLFetchCap)
	kinds := []string{"role", "name", "position", "resurrected"}
	for i := 0; i < 3000; i++ {
		age := time.Duration(8*24+r.Intn(300*24)) * time.Hour
		if i < newNodesSQLFetchCap {
			age = time.Duration(i+1) * 10 * time.Minute
		}
		var lat, lon interface{} = 54.55 + r.Float64()*3.25, 8.05 + r.Float64()*7.1
		switch {
		case i%25 == 0:
			lat, lon = nil, nil
		case i%4 == 0: // a quarter around Aarhus, so Østjylland holds a real share
			lat, lon = 56.12+r.Float64()*0.08, 10.10+r.Float64()*0.12
		}
		pk := fmt.Sprintf("%060x%04d", i, i)
		nodes = append(nodes, digestScopeNode{pk, fmt.Sprintf("Node %d", i), lat, lon, age, i%7 == 0})
		if i < nodeChangesSQLFetchCap {
			changes = append(changes, digestScopeChange{fmt.Sprintf("%060x%04d", (i*37)%3000, (i*37)%3000), kinds[i%4], "a", "b", time.Duration(i+1) * 15 * time.Minute})
		}
	}
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	seedDigestNodes(t, db, now, nodes, changes)
	seedDigestSectionsPerf(t, db, now, r)
	cfg := digestScopeConfig()
	srv := NewServer(db, cfg, NewHub())
	srv.store = NewPacketStore(db, nil)
	srv.store.config = cfg
	if err := srv.store.Load(); err != nil {
		t.Fatal(err)
	}
	if !srv.store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	t.Cleanup(srv.store.StartAnalyticsRecomputers(time.Hour))
	srv.store.recomputer(&srv.store.recompDagiAreas).RecomputeNow()
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

// seedDigestSectionsPerf gives the perf world's nodes roles (a fifth
// companions, a fifth rooms, 1 in 13 sensors) and a third of them a last
// advert 3-11 days ago; adds 2K inactive_nodes rows spread over the last 20
// days (about 900 in a 7d window's read range, so the 500 cap is hit) and
// 300 observers, half of them gone 1-10 days.
func seedDigestSectionsPerf(t testing.TB, db *DB, now time.Time, r *rand.Rand) {
	t.Helper()
	tx, err := db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	roles := func(i int) string {
		switch {
		case i%5 == 0:
			return "companion"
		case i%5 == 1:
			return "room"
		case i%13 == 0:
			return "sensor"
		}
		return "repeater"
	}
	for i := 0; i < 3000; i++ {
		pk := fmt.Sprintf("%060x%04d", i, i)
		lastSeen := now.Add(-time.Minute)
		if i%3 == 0 {
			lastSeen = now.Add(-time.Duration(72+r.Intn(8*24)) * time.Hour)
		}
		if _, err := tx.Exec(`UPDATE nodes SET role = ?, last_seen = ? WHERE public_key = ?`, roles(i), lastSeen.Format(time.RFC3339), pk); err != nil {
			t.Fatal(err)
		}
		if i < 300 {
			seen := now.Add(-10 * time.Minute)
			if i%2 == 0 {
				seen = now.Add(-time.Duration(24+r.Intn(9*24)) * time.Hour)
			}
			if _, err := tx.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, 'AAR', ?, '2026-01-01T00:00:00Z')`,
				strings.ToUpper(pk), fmt.Sprintf("Obs %d", i), seen.Format(time.RFC3339)); err != nil {
				t.Fatal(err)
			}
		}
	}
	for i := 0; i < 2000; i++ {
		lat, lon := 54.55+r.Float64()*3.25, 8.05+r.Float64()*7.1
		if i%4 == 0 {
			lat, lon = 56.12+r.Float64()*0.08, 10.10+r.Float64()*0.12
		}
		ls := now.Add(-time.Duration(24+r.Intn(19*24)) * time.Hour)
		if _, err := tx.Exec(`INSERT INTO inactive_nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, ?, ?, ?, ?)`,
			fmt.Sprintf("%060x%04d", 9000+i, i), fmt.Sprintf("Gone %d", i), roles(i), lat, lon, ls.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

// digestBest is the fastest of runs requests for q after a warm-up one.
func digestBest(t testing.TB, router http.Handler, q string, runs int) time.Duration {
	t.Helper()
	times := make([]time.Duration, 0, runs)
	for i := 0; i <= runs; i++ {
		req := httptest.NewRequest("GET", "/api/analytics/network-digest"+q, nil)
		w := httptest.NewRecorder()
		start := time.Now()
		router.ServeHTTP(w, req)
		d := time.Since(start)
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", q, w.Code, w.Body.String())
		}
		if i > 0 { // the first run warms the node and membership snapshots
			times = append(times, d)
		}
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	return times[0]
}

// A scoped digest at the plan's scale stays under an allocation ceiling
// and costs no more than the national one plus a set lookup per row.
func TestNetworkDigestScopePerf(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	_, router := digestPerfServer(t)
	// The scope must hold a real share of the rows, or the timing measures
	// nothing.
	d := digestGet(t, router, "?landsdel="+dagiLandsdelOestjylland)
	if d.NewNodes < 20 || d.NewNodes > 400 {
		t.Fatalf("Østjylland holds %d of 500 new nodes", d.NewNodes)
	}
	national := digestBest(t, router, "", 8)
	scoped := digestBest(t, router, "?landsdel="+dagiLandsdelOestjylland, 8)
	t.Logf("network digest, 3K nodes / 500 new / 500 changes: national %v, landsdel %v (%d new)", national, scoped, d.NewNodes)
	// The absolute bounds are on the work of a request, which load and
	// -race barely change (#2027): allocations and bytes, where an N+1 read
	// or a per-row copy of the member set goes past the ceilings. The
	// relative bound on time stays: both sides are measured in this run.
	// Not caught here: a constant delay shared by the national and the scoped
	// digest; TestNetworkDigestSectionsPerf compares the digest with its own
	// reads for that.
	requireDigestWork(t, router, "?landsdel="+dagiLandsdelOestjylland)
	if scoped > national*3/2+2*time.Millisecond {
		t.Errorf("scoped %v vs national %v", scoped, national)
	}
}

// The ceilings of one digest request at the perf world's scale. Measured:
// 49.7K allocations and 3.3 MB national, 48.4K and 2.5 MB scoped (-race:
// 49.8K and 3.9 MB, 48.4K and 2.8 MB).
const (
	digestAllocCeiling = 54000
	digestByteCeiling  = 4_400_000
)

// digestWork is the allocations and bytes of one digest request for q,
// warmed up.
func digestWork(router http.Handler, q string) (allocs, bytes float64) {
	return workPerCall(3, func() {
		router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/analytics/network-digest"+q, nil))
	})
}

// requireDigestWork fails when a digest request for q is over the ceilings.
func requireDigestWork(t *testing.T, router http.Handler, q string) {
	t.Helper()
	allocs, bytes := digestWork(router, q)
	t.Logf("digest %q: %.0f allocations, %.0f bytes", q, allocs, bytes)
	if allocs > digestAllocCeiling {
		t.Errorf("digest %q makes %.0f allocations, ceiling %d", q, allocs, digestAllocCeiling)
	}
	if bytes > digestByteCeiling {
		t.Errorf("digest %q allocates %.0f bytes, ceiling %d", q, bytes, digestByteCeiling)
	}
}

// TestNetworkDigestScopeCostWithinBudget times the scope's own work in
// isolation, at the plan's scale: the request's DAGI params, the member
// set (matching), the unpositioned count and one inDigestScope per row the
// digest fetches (500 new nodes + 500 changes), without the SQL reads.
// The end-to-end test above cannot guard this under -race, the only mode
// CI runs cmd/server in: there the shared SQLite reads slow ~40x and
// swamp the scope's cost. Measured locally (arm64) ~50 µs, ~130 µs under
// -race; a member lookup by linear scan (O(rows x members)) takes ~5 ms,
// ~14 ms under -race. The budget, 0.5 ms (6 ms under -race), sits between
// them with room on both sides.
func TestNetworkDigestScopeCostWithinBudget(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	srv, _ := digestPerfServer(t)
	newNodes, _, _, err := srv.fetchNewNodes(newNodesSQLFetchCap)
	if err != nil {
		t.Fatal(err)
	}
	changes, _, _, err := srv.fetchNodeChanges(nodeChangesSQLFetchCap)
	if err != nil {
		t.Fatal(err)
	}
	keys := make([]string, 0, len(newNodes)+len(changes))
	for _, n := range newNodes {
		keys = append(keys, n.PublicKey)
	}
	for _, c := range changes {
		keys = append(keys, c.PublicKey)
	}
	snap := srv.store.dagiSnapshot()
	if snap == nil || len(keys) < 900 {
		t.Fatalf("perf world: snapshot %v, %d rows", snap != nil, len(keys))
	}
	q := url.Values{"landsdel": {dagiLandsdelOestjylland}}
	var best time.Duration
	in := 0
	for i := 0; i < 20; i++ {
		t0 := time.Now()
		members := snap.matching(srv.dagiRequest(q).sel)
		_ = snap.unpositionedVisible(srv.cfg)
		in = 0
		for _, pk := range keys {
			if inDigestScope(members, pk) {
				in++
			}
		}
		if d := time.Since(t0); best == 0 || d < best {
			best = d
		}
	}
	t.Logf("digest scope work: %v over %d rows, %d in Østjylland", best, len(keys), in)
	if in < 20 || in > len(keys)*3/4 {
		t.Fatalf("Østjylland holds %d of %d rows", in, len(keys))
	}
	// The bounds hold on any machine (#2027): the scope's work is compared
	// with plain map reads of the same keys, measured in this run (a member
	// lookup by linear scan is ~100x slower than that), and the lookups
	// themselves must not allocate.
	members := snap.matching(srv.dagiRequest(q).sel)
	var ref time.Duration
	for i := 0; i < 20; i++ {
		t0 := time.Now()
		n := 0
		for _, pk := range keys {
			if members[pk] {
				n++
			}
		}
		if d := time.Since(t0); ref == 0 || d < ref {
			ref = d
		}
		_ = n
	}
	if limit := 40 * max(ref, time.Microsecond); best > limit {
		t.Errorf("digest scope work took %v, over 40x the %v of plain map reads of the same %d keys", best, ref, len(keys))
	}
	// The lowest of several rounds, not the mean of AllocsPerRun: a burst
	// of another goroutine's allocations in the process would count as the
	// lookups' own, and a lookup that allocates does so in every round.
	if a, b := workPerCall(5, func() {
		for _, pk := range keys {
			_ = inDigestScope(members, pk)
		}
	}); a != 0 || b != 0 {
		t.Errorf("%d scope lookups allocate %v times, %v bytes", len(keys), a, b)
	}
}

// A scoped digest never takes the packet store's lock: with the store
// write-locked it still answers.
//
// #1042 M2: the busiest list comes from the published #1002 pass, which the
// recomputers keep, as in production (without them a request runs the pass
// itself, under the read lock).
func TestNetworkDigestScopeTakesNoStoreLock(t *testing.T) {
	srv, router := newDigestScopeServer(t, digestScopeConfig())
	stop := srv.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	srv.store.recomputer(&srv.store.recompDagiAreas).RecomputeNow()
	if d := digestGet(t, router, "?landsdel="+dagiLandsdelFyn); d.BusiestRepeaters == nil { // warm the snapshots
		t.Fatal("no busiest list")
	}
	srv.store.mu.Lock()
	done := make(chan int, 1)
	go func() {
		w := dagiGet(t, router, "/api/analytics/network-digest?landsdel="+dagiLandsdelFyn)
		done <- w.Code
	}()
	select {
	case code := <-done:
		srv.store.mu.Unlock()
		if code != 200 {
			t.Errorf("status %d", code)
		}
	case <-time.After(5 * time.Second):
		srv.store.mu.Unlock()
		<-done
		t.Fatal("the scoped digest waited for the store lock")
	}
}

func benchmarkNetworkDigest(b *testing.B, q string) {
	_, router := digestPerfServer(b)
	digestBest(b, router, q, 1)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/network-digest"+q, nil))
		if w.Code != 200 {
			b.Fatal(w.Code)
		}
	}
}

// BenchmarkNetworkDigestScope compares the national digest (the request
// as it was before #1042) with a landsdel and a kommune scope.
func BenchmarkNetworkDigestScope(b *testing.B) {
	b.Run("national", func(b *testing.B) { benchmarkNetworkDigest(b, "") })
	b.Run("landsdel", func(b *testing.B) { benchmarkNetworkDigest(b, "?landsdel="+dagiLandsdelOestjylland) })
	b.Run("kommune", func(b *testing.B) { benchmarkNetworkDigest(b, "?kommune=0751") })
}

// digestJSONFields is the JSON names of a struct type's own fields.
func digestJSONFields(t reflect.Type) []string {
	var out []string
	for i := 0; i < t.NumField(); i++ {
		name := strings.Split(t.Field(i).Tag.Get("json"), ",")[0]
		if name != "" && name != "-" {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out
}

// The spec documents every field of the digest's structs, and nothing
// else, and the endpoint's DAGI params.
func TestNetworkDigestOpenAPI(t *testing.T) {
	spec := fetchSpec(t)
	schemas := asMap(t, asMap(t, spec["components"], "components")["schemas"], "schemas")
	for name, typ := range map[string]reflect.Type{
		"NetworkDigest": reflect.TypeOf(NetworkDigest{}),
		"DigestScope":   reflect.TypeOf(DigestScope{}),
		"AreaGrowth":    reflect.TypeOf(AreaGrowth{}),
		"AreaNodeRef":   reflect.TypeOf(AreaNodeRef{}),
		// #1042 M2
		"DigestGoneQuiet":        reflect.TypeOf(DigestGoneQuiet{}),
		"DigestQuietNode":        reflect.TypeOf(DigestQuietNode{}),
		"DigestMissingObservers": reflect.TypeOf(DigestMissingObservers{}),
		"DigestMissingObserver":  reflect.TypeOf(DigestMissingObserver{}),
		"DigestBusiest":          reflect.TypeOf(DigestBusiest{}),
		"DagiAreaRepeater":       reflect.TypeOf(DagiAreaRepeater{}),
	} {
		props := asMap(t, asMap(t, schemas[name], name)["properties"], name+".properties")
		var got []string
		for k := range props {
			got = append(got, k)
		}
		sort.Strings(got)
		if want := digestJSONFields(typ); !reflect.DeepEqual(got, want) {
			t.Errorf("%s properties %v, struct fields %v", name, got, want)
		}
	}
	nd := asMap(t, asMap(t, schemas["NetworkDigest"], "NetworkDigest")["properties"], "NetworkDigest.properties")
	for field, schema := range map[string]string{"scope": "DigestScope", "goneQuiet": "DigestGoneQuiet", "missingObservers": "DigestMissingObservers", "busiestRepeaters": "DigestBusiest"} {
		if ref, _ := asMap(t, nd[field], field)["$ref"].(string); !strings.HasSuffix(ref, "/"+schema) {
			t.Errorf("%s $ref = %q", field, ref)
		}
	}
	op := asMap(t, asMap(t, asMap(t, spec["paths"], "paths")["/api/analytics/network-digest"], "path")["get"], "get")
	params, _ := op["parameters"].([]interface{})
	have := map[string]bool{}
	for _, p := range params {
		have[asMap(t, p, "param")["name"].(string)] = true
	}
	for _, p := range append([]string{"window", "origin"}, dagiParams[:]...) {
		if !have[p] {
			t.Errorf("param %s undocumented (%v)", p, have)
		}
	}
}
