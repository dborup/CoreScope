package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/scopeguide"
)

// #1035 M3: GET /api/scope-check lists every repeater and room with an
// advertised position in Denmark, each row the same NodeScopeCheck the node
// page (M2, GET /api/nodes/{pubkey}/scope-check) answers for that node. It
// feeds the "Location" view of Scope Audit. Information only.
//
// The seeds are M2's (scSeeds) plus the shapes the M0 report found on the
// live network: a postal-looking default no meshguide scope has (#dk2100 in
// Frederiksberg), a Danish region scope recommended for another part of the
// country (#dk-sjl in Aarhus), a list without dk and with a name that is not
// a meshguide scope (europa), and a local default that is in the list
// (#dk-fyn in Odense).

const (
	slFrbPK         = "5d00000000000000000000000000000000000000000000000000000000000001" // Frederiksberg, default dk2100
	slAarhusSjlPK   = "5d00000000000000000000000000000000000000000000000000000000000002" // Aarhus, default dk-sjl
	slNoDkListPK    = "5d00000000000000000000000000000000000000000000000000000000000003" // Aarhus, list without dk
	slOdenseFynPK   = "5d00000000000000000000000000000000000000000000000000000000000004" // Odense, default dk-fyn
	slHiddenOutPK   = "5d00000000000000000000000000000000000000000000000000000000000005"
	slHiddenNoPosPK = "5d00000000000000000000000000000000000000000000000000000000000006"
)

var slSeeds = []scSeed{
	{slFrbPK, "SL Frederiksberg", "repeater", 55.6786, 12.5320, "dk2100", nil, nil, nil},
	{slAarhusSjlPK, "SL Aarhus sjl", "repeater", 56.1500, 10.2000, "dk-sjl", nil, nil, nil},
	{slNoDkListPK, "SL Aarhus list", "room", 56.1600, 10.2050, "dk", "#dk-aarhus,#dk-mj,#europa", "2026-12-02T10:00:00Z", nil},
	{slOdenseFynPK, "SL Odense fyn", "repeater", 55.3900, 10.3800, "dk-fyn", nil, nil, nil},
	// Hidden by name, outside Denmark and without a position: in no count.
	{slHiddenOutPK, "ZZhidden Malmo", "repeater", 55.6050, 13.0038, "se", nil, nil, nil},
	{slHiddenNoPosPK, "ZZhidden NoPos", "room", nil, nil, "dk", nil, nil, nil},
}

func setupScopeListServer(t *testing.T, mutate func(*Config)) (*Server, http.Handler) {
	t.Helper()
	srv, h := setupScopeCheckServer(t, mutate)
	for _, s := range slSeeds {
		if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen,
			default_scope, configured_scope, configured_scope_at, default_scope_confirmed_at)
			VALUES (?, ?, ?, ?, ?, '2026-12-02T12:00:00Z', '2026-11-01T00:00:00Z', ?, ?, ?, ?)`,
			s.pk, s.name, s.role, s.lat, s.lon, s.def, s.conf, s.confAt, s.defAt); err != nil {
			t.Fatalf("seed %s: %v", s.name, err)
		}
	}
	return srv, h
}

func getScopeList(t *testing.T, h http.Handler, header map[string]string) (*httptest.ResponseRecorder, ScopeCheckListResponse) {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/scope-check", nil)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	var out ScopeCheckListResponse
	if rr.Code == http.StatusOK {
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode: %v\n%s", err, rr.Body.String())
		}
	}
	return rr, out
}

// slBaseCounts is the summary of the base test server alone.
func slBaseCounts(t *testing.T) ScopeCheckListSummary {
	t.Helper()
	srv, _ := setupTestServer(t)
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	rr, resp := getScopeList(t, router, nil)
	mustOK(t, rr)
	if resp.Summary.Total != 0 {
		t.Fatalf("the base test server lists %d nodes in Denmark; the counts below assume none", resp.Summary.Total)
	}
	return resp.Summary
}

func slRow(t *testing.T, resp ScopeCheckListResponse, pk string) ScopeCheckListRow {
	t.Helper()
	for _, r := range resp.Rows {
		if r.Pubkey == pk {
			return r
		}
	}
	t.Fatalf("no row for %s", pk)
	return ScopeCheckListRow{}
}

// Which nodes are listed: applicable repeaters and rooms only; companions,
// positionless nodes, nodes outside Denmark, hidden and blacklisted nodes
// are not, and the first three are counted.
func TestScopeCheckListPopulation(t *testing.T) {
	_, h := setupScopeListServer(t, nil)
	rr, resp := getScopeList(t, h, nil)
	mustOK(t, rr)
	want := map[string]bool{scOdensePK: true, scRoskildePK: true, scAarhusPK: true, scKbhKPK: true, scRonnePK: true,
		scRoomPK: true, scConfirmedPK: true, scUnscopedPK: true, scStarPK: true,
		slFrbPK: true, slAarhusSjlPK: true, slNoDkListPK: true, slOdenseFynPK: true}
	got := map[string]bool{}
	for _, r := range resp.Rows {
		got[r.Pubkey] = true
		if !r.Applicable || r.Recommendation.Postnummer == "" {
			t.Errorf("row %s (%s) is not an applicable verdict: %+v", r.Name, r.Pubkey, r.Verdict)
		}
	}
	for pk := range want {
		if !got[pk] {
			t.Errorf("missing row %s", pk)
		}
	}
	for pk := range got {
		if !want[pk] {
			t.Errorf("unexpected row %s", pk)
		}
	}
	if resp.Summary.Total != len(want) {
		t.Errorf("summary.total %d, want %d", resp.Summary.Total, len(want))
	}
	// Malmö; NoPos and 0,0, on top of the base test server's own repeaters
	// (none of them in Denmark). The companion, hidden and blacklisted
	// nodes are in no count.
	base := slBaseCounts(t)
	if resp.Summary.Outside != base.Outside+1 || resp.Summary.Unpositioned != base.Unpositioned+2 {
		t.Errorf("outside %d unpositioned %d, want %d and %d", resp.Summary.Outside, resp.Summary.Unpositioned, base.Outside+1, base.Unpositioned+2)
	}
	if resp.Source.Name != "meshguide.dk" || resp.Source.Commit == "" || resp.Source.URL == "" {
		t.Errorf("source: %+v", resp.Source)
	}
	if resp.GeneratedAt == "" {
		t.Error("generatedAt empty")
	}
}

// Every row is exactly what the node page's endpoint answers for that node:
// one helper, no second verdict.
func TestScopeCheckListRowsEqualNodeEndpoint(t *testing.T) {
	_, h := setupScopeListServer(t, nil)
	rr, resp := getScopeList(t, h, nil)
	mustOK(t, rr)
	for _, r := range resp.Rows {
		rr1, single := getScopeCheck(t, h, r.Pubkey)
		mustOK(t, rr1)
		a, _ := json.Marshal(r.NodeScopeCheck)
		b, _ := json.Marshal(single.NodeScopeCheck)
		if string(a) != string(b) {
			t.Errorf("%s: list row\n%s\nnode endpoint\n%s", r.Name, a, b)
		}
	}
}

// The M0 findings, as the list reports them (in neutral categories).
func TestScopeCheckListM0Findings(t *testing.T) {
	_, h := setupScopeListServer(t, nil)
	_, resp := getScopeList(t, h, nil)

	frb := slRow(t, resp, slFrbPK)
	if frb.Recommendation.Postnummer != "2000" || frb.Default.Scope != "dk2100" || frb.Default.Status != scopeguide.DefaultNotMeshguide {
		t.Errorf("Frederiksberg dk2100: %+v / %+v", frb.Recommendation.Postnummer, frb.Default)
	}
	sjl := slRow(t, resp, slAarhusSjlPK)
	if sjl.Default.Status != scopeguide.DefaultOtherMeshguide {
		t.Errorf("dk-sjl in Aarhus: %+v", sjl.Default)
	}
	noDk := slRow(t, resp, slNoDkListPK)
	if !noDk.List.Reported || !scHas(scNames(noDk.List.NotListed, ""), "dk") || !scHas(noDk.List.NotMeshguide, "europa") {
		t.Errorf("list without dk: %+v", noDk.List)
	}
	if noDk.ListReportedAt != "2026-12-02T10:00:00Z" || noDk.Role != "room" || noDk.Name != "SL Aarhus list" {
		t.Errorf("row identity/time: %+v", noDk)
	}
	fyn := slRow(t, resp, slOdenseFynPK)
	if fyn.Default.Status != scopeguide.DefaultInList {
		t.Errorf("dk-fyn in Odense: %+v", fyn.Default)
	}
	// The node page's precedence (review F1 on #1106): Aarhus's newest
	// flood advert carries a scope this instance cannot name, Unscoped's
	// is unscoped, Star's firmware reported "*".
	und := slRow(t, resp, scAarhusPK)
	if und.Default.Status != scopeguide.DefaultUndecoded || und.DefaultSource != DefaultSourceAdvert || und.DefaultAdvertAt == "" {
		t.Errorf("undecodable default: %+v %q %q", und.Default, und.DefaultSource, und.DefaultAdvertAt)
	}
	if r := slRow(t, resp, scUnscopedPK); r.Default.Status != scopeguide.DefaultNone || r.DefaultSource != DefaultSourceAdvert {
		t.Errorf("unscoped newest flood advert: %+v %q", r.Default, r.DefaultSource)
	}
	if r := slRow(t, resp, scStarPK); r.Default.Status != scopeguide.DefaultNone || r.DefaultSource != DefaultSourceConfirmed {
		t.Errorf("confirmed *: %+v %q", r.Default, r.DefaultSource)
	}

	s := resp.Summary
	base := slBaseCounts(t)
	// Recommended dk: Odense, NoDkList(room, default dk), Confirmed.
	// In list: Roskilde (dk-sjl), Odense fyn, Ronne (dk-bhm), Room (europe).
	// Other meshguide: Aarhus sjl. Not meshguide: Frederiksberg.
	// Undecoded: Aarhus. None: Kbh K (nothing known), Unscoped, Star.
	want := ScopeCheckListSummary{Total: 13, Outside: base.Outside + 1, Unpositioned: base.Unpositioned + 2,
		DefaultRecommended: 3, DefaultInList: 4, DefaultOtherMeshguide: 1, DefaultNotMeshguide: 1,
		DefaultUndecoded: 1, DefaultNone: 3,
		// Reported: Odense (has dk), Aarhus (has dk), Ronne (empty), NoDkList.
		ListReported: 4, ListWithoutDk: 2, ListNotMeshguide: 2}
	if s != want {
		t.Errorf("summary\n got %+v\nwant %+v", s, want)
	}
}

// Rows come sorted by postnummer, then name, then key: stable for the pager.
func TestScopeCheckListOrder(t *testing.T) {
	_, h := setupScopeListServer(t, nil)
	_, resp := getScopeList(t, h, nil)
	for i := 1; i < len(resp.Rows); i++ {
		a, b := resp.Rows[i-1], resp.Rows[i]
		ka := a.Recommendation.Postnummer + "\x00" + a.Name + "\x00" + a.Pubkey
		kb := b.Recommendation.Postnummer + "\x00" + b.Name + "\x00" + b.Pubkey
		if ka > kb {
			t.Fatalf("rows out of order at %d: %q before %q", i, ka, kb)
		}
	}
}

// One build serves repeated requests (TTL + singleflight); hidden identities
// are filtered per request, also on a cache hit.
func TestScopeCheckListCachedAndHiddenOnHit(t *testing.T) {
	srv, h := setupScopeListServer(t, nil)
	builds := 0
	srv.scopeCheckList.buildHook = func() { builds++ }
	_, first := getScopeList(t, h, nil)
	srv.cfg.SetHiddenNamePrefixes([]string{"ZZhidden", "SL Frederiksberg"})
	_, second := getScopeList(t, h, nil)
	if builds != 1 {
		t.Fatalf("builds = %d, want 1", builds)
	}
	for _, r := range second.Rows {
		if r.Pubkey == slFrbPK {
			t.Fatal("a node hidden after the build is still served from the cache")
		}
	}
	if second.Summary.Total != first.Summary.Total-1 || second.Summary.DefaultNotMeshguide != 0 {
		t.Fatalf("summary not recomputed for the visible rows: %+v", second.Summary)
	}
}

// scopeCheck.publicList: missing means public; false needs the API key.
func TestScopeCheckListPublicSwitch(t *testing.T) {
	off := false
	const key = "a-strong-test-key-1035-m3-0123456789abcdef"
	_, h := setupScopeListServer(t, func(c *Config) {
		c.ScopeCheck = &ScopeCheckConfig{PublicList: &off}
		c.APIKey = key
	})
	if rr, _ := getScopeList(t, h, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("publicList=false without key: %d, want 403", rr.Code)
	}
	if rr, _ := getScopeList(t, h, map[string]string{"X-API-Key": "wrong"}); rr.Code != http.StatusForbidden {
		t.Fatalf("publicList=false with a wrong key: %d, want 403", rr.Code)
	}
	if rr, _ := getScopeList(t, h, map[string]string{"X-API-Key": key}); rr.Code != http.StatusOK {
		t.Fatalf("publicList=false with the key: %d, want 200", rr.Code)
	}
	// Restricting the list never touches the node page.
	if rr, _ := getScopeCheck(t, h, scOdensePK); rr.Code != http.StatusOK {
		t.Fatalf("node endpoint with publicList=false: %d, want 200", rr.Code)
	}
	on := true
	_, hOn := setupScopeListServer(t, func(c *Config) { c.ScopeCheck = &ScopeCheckConfig{PublicList: &on} })
	if rr, _ := getScopeList(t, hOn, nil); rr.Code != http.StatusOK {
		t.Fatalf("publicList=true: %d", rr.Code)
	}
	_, hDefault := setupScopeListServer(t, nil)
	if rr, _ := getScopeList(t, hDefault, nil); rr.Code != http.StatusOK {
		t.Fatalf("publicList missing: %d", rr.Code)
	}
	// Restricted with no API key configured at all: closed, never open.
	_, hNoKey := setupScopeListServer(t, func(c *Config) { c.ScopeCheck = &ScopeCheckConfig{PublicList: &off}; c.APIKey = "" })
	if rr, _ := getScopeList(t, hNoKey, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("publicList=false and no apiKey: %d, want 403", rr.Code)
	}
}

// The switch is read from its canonical key only, like every gate (#884).
func TestScopeCheckPublicListConfigKey(t *testing.T) {
	cases := []struct {
		json string
		want bool
	}{
		{`{}`, true},
		{`{"scopeCheck":{}}`, true},
		{`{"scopeCheck":{"publicList":true}}`, true},
		{`{"scopeCheck":{"publicList":false}}`, false},
		{`{"scopeCheck":{"PublicList":false}}`, true},
	}
	for _, c := range cases {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(c.json), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(dir)
		if err != nil {
			t.Fatalf("%s: %v", c.json, err)
		}
		if got := cfg.ScopeCheckPublicList(); got != c.want {
			t.Errorf("%s: ScopeCheckPublicList() = %v, want %v", c.json, got, c.want)
		}
	}
}

func TestScopeCheckListGatedByDagi(t *testing.T) {
	off := false
	_, h := setupScopeListServer(t, func(c *Config) { c.Dagi = &DagiConfig{Enabled: &off} })
	if rr, _ := getScopeList(t, h, nil); rr.Code != http.StatusNotFound {
		t.Fatalf("dagi.enabled=false: %d, want 404", rr.Code)
	}
}

// A DB without the scope columns still lists positioned repeaters, each
// with its side unknown.
func TestScopeCheckListPreScopeSchema(t *testing.T) {
	srv, _ := setupTestServer(t)
	if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen)
		VALUES (?, 'SC Old', 'repeater', 55.3959, 10.3883, '2026-12-02T12:00:00Z', '2026-11-01T00:00:00Z')`, scPreScopeDBPK); err != nil {
		t.Fatal(err)
	}
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	rr, resp := getScopeList(t, router, nil)
	mustOK(t, rr)
	r := slRow(t, resp, scPreScopeDBPK)
	if r.Default.Status != scopeguide.DefaultNone || r.List.Reported {
		t.Fatalf("pre-scope row: %+v", r)
	}
}

func TestScopeCheckListNoInterfaceMaps(t *testing.T) {
	src, err := os.ReadFile("scope_check_list.go")
	if err != nil {
		t.Fatal(err)
	}
	if regexp.MustCompile(`map\[string\]interface\{\}|map\[string\]any`).Match(src) {
		t.Fatal("scope_check_list.go must not use map[string]interface{}")
	}
}

// slBenchRows makes n positioned repeaters spread over Denmark with the
// shapes the live network has (most dk, some local, some with a list).
func slBenchRows(n int) []nodeScopeListRow {
	defs := []string{"dk", "dk", "dk", "dk-mj", "", "dk2100", "dk-sjl"}
	// Land points: Odense, Roskilde, Aarhus, København, Aalborg, Esbjerg,
	// Rønne, Vejle, Hillerød, Næstved; each row a small offset from one.
	towns := [][2]float64{{55.3959, 10.3883}, {55.6415, 12.0803}, {56.1572, 10.2107}, {55.6761, 12.5683}, {57.0488, 9.9217},
		{55.4765, 8.4594}, {55.1009, 14.7067}, {55.7093, 9.5357}, {55.9281, 12.3005}, {55.2299, 11.7609}}
	out := make([]nodeScopeListRow, n)
	for i := range out {
		town := towns[i%len(towns)]
		lat := town[0] + float64(i%7-3)*0.003
		lon := town[1] + float64(i%11-5)*0.003
		out[i] = nodeScopeListRow{
			pubkey: fmt.Sprintf("%064x", i), name: fmt.Sprintf("bench %d", i),
			row: nodeScopeRow{Role: "repeater", Lat: lat, Lon: lon, HasPosition: true,
				DefaultScope: defs[i%len(defs)]},
		}
		if defs[i%len(defs)] == "" {
			// A newest flood advert this instance cannot name.
			out[i].row.Advert = nodeFloodAdvert{Seen: true, Scoped: true}
		}
		if i%5 == 0 {
			out[i].row.ListKnown, out[i].row.List = true, "*,#dk,#dk-mj,#dk-kb,#dk5000"
		}
	}
	return out
}

// The build is O(positioned repeaters and rooms): one DAGI point lookup and
// M1's Recommend + Compare per row. 5,000 rows are about 6x the live
// network's positioned repeaters and rooms. Asserted on work, not on a fixed
// time (#2027):
//   - allocations and bytes per row (5.7 allocations and 1.06 KB measured, 7.2 and 1.1 KB under
//     -race), and their growth from 1250 to 5000 rows (4x for a linear
//     build; a copy of the row set per row is 16x in bytes);
//   - the build's own time at 1250 and at 5000 rows in the same run, for a
//     scan that allocates nothing (16x for a quadratic one).
//
// Not caught: a constant delay in the build, which has no clock-free signal
// and no reference to compare with.
func TestScopeCheckListBuildBudget(t *testing.T) {
	g, err := scopeguide.Load()
	if err != nil {
		t.Fatal(err)
	}
	idx := dagiIndexOrNil()
	now := time.Now()
	build := func(rows []nodeScopeListRow) func() {
		return func() { buildScopeCheckList(g, idx, rows, now, meshguideScopesURL) }
	}
	small, big := slBenchRows(1250), slBenchRows(5000)
	smallAllocs, smallBytes := workPerCall(3, build(small))
	allocs, bytes := workPerCall(3, build(big))
	applicable := len(buildScopeCheckList(g, idx, big, now, meshguideScopesURL).resp.Rows)
	t.Logf("buildScopeCheckList: %.0f allocations, %.0f bytes for 1250 rows; %.0f, %.0f for 5000 (%d applicable)", smallAllocs, smallBytes, allocs, bytes, applicable)
	if applicable < 4000 {
		t.Fatalf("only %d of 5000 bench rows applicable; the bench points left Denmark", applicable)
	}
	if per := allocs / 5000; per > 8 {
		t.Errorf("buildScopeCheckList makes %.1f allocations per row, ceiling 8 (5.7 measured, 7.2 under -race)", per)
	}
	if per := bytes / 5000; per > 1250 {
		t.Errorf("buildScopeCheckList allocates %.0f bytes per row, ceiling %d", per, 1250)
	}
	requireLinearWork(t, "buildScopeCheckList allocations", 4, 1.25, smallAllocs, allocs)
	requireLinearWork(t, "buildScopeCheckList bytes", 4, 1.5, smallBytes, bytes)
	requireNotQuadraticTime(t, "buildScopeCheckList", 9, 4, build(small), build(big))
}

func BenchmarkScopeCheckList(b *testing.B) {
	g, _ := scopeguide.Load()
	idx := dagiIndexOrNil()
	rows := slBenchRows(5000)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildScopeCheckList(g, idx, rows, time.Now(), meshguideScopesURL)
	}
}

// The bulk read joins each node's newest flood advert with one
// idx_transmissions_from_pubkey probe per node (review F1 on #1106). 5,000
// repeaters with 30 adverts each (a third of them flood, so most probes
// stop at once and the rest walk their 30) must read well inside the 30 s
// cache. Measured locally: about 40 ms for 5,000 nodes over 750k rows.
func TestScopeCheckListReadBudget(t *testing.T) {
	if raceBuild {
		t.Skip("timing is not meaningful under -race")
	}
	srv, _ := setupScopeCheckServer(t, nil)
	if _, err := srv.db.conn.Exec(`CREATE INDEX IF NOT EXISTS idx_transmissions_from_pubkey ON transmissions(from_pubkey)`); err != nil {
		t.Fatal(err)
	}
	tx, err := srv.db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	const nodes, adverts = 5000, 30
	for i := 0; i < nodes; i++ {
		pk := fmt.Sprintf("b5%062x", i)
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', 55.4, 10.4, '2026-12-02T12:00:00Z', '2026-11-01T00:00:00Z')`, pk, "budget"); err != nil {
			t.Fatal(err)
		}
		for j := 0; j < adverts; j++ {
			if _, err := tx.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, from_pubkey, scope_name) VALUES ('10', ?, '2026-12-01T00:00:00Z', ?, 4, ?, NULL)`,
				fmt.Sprintf("b5%d-%d", i, j), (i+j)%3, pk); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	rows, err := srv.db.nodeScopeListRows(context.Background())
	took := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, r := range rows {
		if r.row.Advert.Seen {
			seen++
		}
	}
	t.Logf("nodeScopeListRows: %v for %d rows (%d with a flood advert)", took, len(rows), seen)
	if len(rows) < nodes || seen < nodes {
		t.Fatalf("rows %d, with a flood advert %d; want ≥ %d each", len(rows), seen, nodes)
	}
	if took > time.Second {
		t.Fatalf("nodeScopeListRows took %v, budget 1s", took)
	}
}

// #1035 M4 (rule 8): scopeCheck.meshguideUrl, the "rules from" link both
// scope-check answers carry in source.url. Read from its canonical key
// only; anything but an absolute https URL keeps meshguide.dk's page.
func TestScopeCheckMeshguideURLConfigKey(t *testing.T) {
	const mirror = "https://mirror.example/#/defaults/region-scopes"
	cases := []struct {
		json string
		want string
	}{
		{`{}`, meshguideScopesURL},
		{`{"scopeCheck":{}}`, meshguideScopesURL},
		{`{"scopeCheck":{"meshguideUrl":"` + mirror + `"}}`, mirror},
		{`{"scopeCheck":{"meshguideUrl":"  ` + mirror + ` "}}`, mirror},
		{`{"scopeCheck":{"meshguideUrl":""}}`, meshguideScopesURL},
		{`{"scopeCheck":{"meshguideUrl":"http://mirror.example/"}}`, meshguideScopesURL},
		{`{"scopeCheck":{"meshguideUrl":"javascript:alert(1)"}}`, meshguideScopesURL},
		{`{"scopeCheck":{"meshguideUrl":"https://"}}`, meshguideScopesURL},
		{`{"scopeCheck":{"meshguideUrl":"/relative"}}`, meshguideScopesURL},
		{`{"scopeCheck":{"MeshguideUrl":"` + mirror + `"}}`, meshguideScopesURL},
		{`{"ScopeCheck":{"meshguideUrl":"` + mirror + `"}}`, meshguideScopesURL},
	}
	for _, c := range cases {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(c.json), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(dir)
		if err != nil {
			t.Fatalf("%s: %v", c.json, err)
		}
		if got := cfg.ScopeCheckMeshguideURL(); got != c.want {
			t.Errorf("%s: ScopeCheckMeshguideURL() = %q, want %q", c.json, got, c.want)
		}
	}
	// #1527: a number used to drop the whole file; now it stops the start.
	assertConfigStopFor(t, `{"scopeCheck":{"meshguideUrl":42}}`, "scopeCheck.meshguideUrl")
	var nilCfg *Config
	if got := nilCfg.ScopeCheckMeshguideURL(); got != meshguideScopesURL {
		t.Errorf("nil config: %q", got)
	}
}

// Both answers carry the configured link: the node page and the list.
func TestScopeCheckMeshguideURLInResponses(t *testing.T) {
	const mirror = "https://mirror.example/scopes"
	_, h := setupScopeListServer(t, func(c *Config) { c.ScopeCheck = &ScopeCheckConfig{MeshguideURL: mirror} })
	rr, v := getScopeCheck(t, h, scOdensePK)
	mustOK(t, rr)
	if v.Source.URL != mirror {
		t.Errorf("node endpoint source.url = %q, want %q", v.Source.URL, mirror)
	}
	rr, l := getScopeList(t, h, nil)
	mustOK(t, rr)
	if l.Source.URL != mirror {
		t.Errorf("list source.url = %q, want %q", l.Source.URL, mirror)
	}
	_, hDefault := setupScopeListServer(t, nil)
	if _, l := getScopeList(t, hDefault, nil); l.Source.URL != meshguideScopesURL {
		t.Errorf("default list source.url = %q", l.Source.URL)
	}
}
