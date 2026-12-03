package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/scopeguide"
)

// #1035 M2: GET /api/nodes/{pubkey}/scope-check sets a repeater's or room's
// own scopes next to what meshguide.dk recommends for where it stands. The
// verdict is M1's engine (internal/scopeguide); these tests pin the wiring:
// which position, which postnummer, which node columns, and when there is
// no recommendation at all.

const (
	scOdensePK     = "5c00000000000000000000000000000000000000000000000000000000000001" // Fyn
	scRoskildePK   = "5c00000000000000000000000000000000000000000000000000000000000002" // Sjælland
	scAarhusPK     = "5c00000000000000000000000000000000000000000000000000000000000003" // Jylland
	scKbhKPK       = "5c00000000000000000000000000000000000000000000000000000000000004" // København K (street postcode group)
	scRonnePK      = "5c00000000000000000000000000000000000000000000000000000000000005" // Bornholm
	scNoPosPK      = "5c00000000000000000000000000000000000000000000000000000000000006" // repeater without a position
	scCompanionPK  = "5c00000000000000000000000000000000000000000000000000000000000007" // companion in Odense
	scMalmoPK      = "5c00000000000000000000000000000000000000000000000000000000000008" // repeater in Sweden
	scHiddenPK     = "5c00000000000000000000000000000000000000000000000000000000000009" // hidden by name prefix
	scRoomPK       = "5c0000000000000000000000000000000000000000000000000000000000000a" // room in Aarhus
	scBlacklistPK  = "5c0000000000000000000000000000000000000000000000000000000000000b"
	scUnknownPK    = "5c0000000000000000000000000000000000000000000000000000000000000c" // no row
	scConfirmedPK  = "5c0000000000000000000000000000000000000000000000000000000000000d" // firmware-confirmed default
	scPreScopeDBPK = "5c0000000000000000000000000000000000000000000000000000000000000e"
	scZeroPosPK    = "5c0000000000000000000000000000000000000000000000000000000000000f" // 0,0 = no position
)

type scSeed struct {
	pk, name, role string
	lat, lon       interface{}
	def            interface{} // nodes.default_scope: nil = NULL
	conf, confAt   interface{} // nodes.configured_scope / _at
	defAt          interface{} // nodes.default_scope_confirmed_at
}

var scSeeds = []scSeed{
	{scOdensePK, "SC Odense", "repeater", 55.3959, 10.3883, "dk", "*,#dk,#dk-fyn,#dk-kb", "2026-12-01T10:00:00Z", nil},
	{scRoskildePK, "SC Roskilde", "repeater", 55.6415, 12.0803, "dk-sjl", nil, nil, nil},
	{scAarhusPK, "SC Aarhus", "repeater", 56.1572, 10.2107, "", "#dk,#dk-aarhus", "2026-12-02T08:00:00Z", nil},
	{scKbhKPK, "SC Kbh K", "repeater", 55.6805, 12.5860, nil, nil, nil, nil},
	{scRonnePK, "SC Ronne", "repeater", 55.1009, 14.7067, "dk-bhm", "", "2026-12-02T09:00:00Z", nil},
	{scNoPosPK, "SC NoPos", "repeater", nil, nil, "dk", nil, nil, nil},
	{scCompanionPK, "SC Companion", "companion", 55.3959, 10.3883, "dk", nil, nil, nil},
	{scMalmoPK, "SC Malmo", "repeater", 55.6050, 13.0038, "se", nil, nil, nil},
	{scHiddenPK, "ZZhidden SC", "repeater", 56.1572, 10.2107, "dk", nil, nil, nil},
	{scRoomPK, "SC Room", "room", 56.1572, 10.2107, "europe", nil, nil, nil},
	{scBlacklistPK, "SC Blacklisted", "repeater", 56.1572, 10.2107, "dk", nil, nil, nil},
	{scZeroPosPK, "SC ZeroPos", "repeater", 0.0, 0.0, "dk", nil, nil, nil},
	{scConfirmedPK, "SC Confirmed", "repeater", 56.1572, 10.2107, "dk", nil, nil, "2026-12-02T12:00:00Z"},
}

func setupScopeCheckServer(t *testing.T, mutate func(*Config)) (*Server, http.Handler) {
	t.Helper()
	srv, _ := setupTestServer(t)
	for _, col := range []string{"default_scope", "configured_scope", "configured_scope_at", "default_scope_confirmed_at"} {
		if _, err := srv.db.conn.Exec(`ALTER TABLE nodes ADD COLUMN ` + col + ` TEXT`); err != nil {
			t.Fatalf("alter nodes add %s: %v", col, err)
		}
	}
	srv.db.detectSchema()
	for _, s := range scSeeds {
		if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen,
			default_scope, configured_scope, configured_scope_at, default_scope_confirmed_at)
			VALUES (?, ?, ?, ?, ?, '2026-12-02T12:00:00Z', '2026-11-01T00:00:00Z', ?, ?, ?, ?)`,
			s.pk, s.name, s.role, s.lat, s.lon, s.def, s.conf, s.confAt, s.defAt); err != nil {
			t.Fatalf("seed %s: %v", s.name, err)
		}
	}
	srv.cfg.SetHiddenNamePrefixes([]string{"ZZhidden"})
	srv.cfg.SetNodeBlacklist([]string{scBlacklistPK})
	if mutate != nil {
		mutate(srv.cfg)
	}
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

func getScopeCheck(t *testing.T, h http.Handler, pk string) (*httptest.ResponseRecorder, NodeScopeCheckResponse) {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/nodes/"+pk+"/scope-check", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	var out NodeScopeCheckResponse
	if rr.Code == http.StatusOK {
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode: %v\n%s", err, rr.Body.String())
		}
	}
	return rr, out
}

func scNames(s []scopeguide.Scope, kind scopeguide.Kind) []string {
	var out []string
	for _, x := range s {
		if kind == "" || x.Kind == kind {
			out = append(out, x.Name)
		}
	}
	return out
}

func scHas(list []string, name string) bool {
	for _, s := range list {
		if s == name {
			return true
		}
	}
	return false
}

func mustOK(t *testing.T, rr *httptest.ResponseRecorder) {
	t.Helper()
	if rr.Code != http.StatusOK {
		t.Fatalf("status %d, want 200: %s", rr.Code, rr.Body.String())
	}
}

func TestScopeCheckFyn(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	rr, v := getScopeCheck(t, h, scOdensePK)
	mustOK(t, rr)
	if !v.Applicable || v.NotApplicable != "" {
		t.Fatalf("Odense repeater must be applicable: %+v", v)
	}
	rec := v.Recommendation
	if rec.Postnummer != "5000" || rec.PostnummerName != "Odense C" || !rec.PostalData || rec.Default != "dk" {
		t.Fatalf("Odense recommendation: %+v", rec)
	}
	regions := scNames(rec.Scopes, scopeguide.KindRegion)
	postal := scNames(rec.Scopes, scopeguide.KindPostal)
	if !scHas(regions, "dk-fyn-odense") || !scHas(regions, "dk-fyn") {
		t.Errorf("Fyn region scopes missing: %v", regions)
	}
	if !scHas(postal, "dk5000") || !scHas(postal, "dk5") {
		t.Errorf("Fyn postal scopes missing: %v", postal)
	}
	if !scHas(scNames(rec.Scopes, scopeguide.KindFixed), "dk") {
		t.Errorf("dk missing: %v", rec.Scopes)
	}
	if v.Default.Status != scopeguide.DefaultRecommended || v.Default.Scope != "dk" {
		t.Errorf("default: %+v", v.Default)
	}
	l := v.List
	if !l.Reported || !l.Wildcard || !scHas(l.Listed, "dk") || !scHas(l.Listed, "dk-fyn") || !scHas(l.NotMeshguide, "dk-kb") {
		t.Errorf("list: %+v", l)
	}
	if v.ListReportedAt != "2026-12-01T10:00:00Z" {
		t.Errorf("listReportedAt %q", v.ListReportedAt)
	}
	if v.Source.URL != meshguideScopesURL || v.Source.Commit == "" || v.Source.Repo == "" {
		t.Errorf("source: %+v", v.Source)
	}
	if v.Pubkey != scOdensePK {
		t.Errorf("pubkey %q", v.Pubkey)
	}
}

func TestScopeCheckSjaelland(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	rr, v := getScopeCheck(t, h, scRoskildePK)
	mustOK(t, rr)
	rec := v.Recommendation
	if !v.Applicable || rec.Postnummer != "4000" || !rec.PostalData {
		t.Fatalf("Roskilde: %+v", v)
	}
	if !scHas(scNames(rec.Scopes, scopeguide.KindRegion), "dk-sjl") || !scHas(scNames(rec.Scopes, scopeguide.KindPostal), "dk4000") {
		t.Errorf("Sjælland scopes: %v", rec.Scopes)
	}
	if v.Default.Status != scopeguide.DefaultInList || v.Default.Scope != "dk-sjl" {
		t.Errorf("default: %+v", v.Default)
	}
	if v.List.Reported || v.ListReportedAt != "" {
		t.Errorf("no report: list must be unreported: %+v %q", v.List, v.ListReportedAt)
	}
}

func TestScopeCheckAarhusNoPostalAndUndecodedDefault(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	rr, v := getScopeCheck(t, h, scAarhusPK)
	mustOK(t, rr)
	rec := v.Recommendation
	if !v.Applicable || rec.Postnummer != "8000" || rec.PostalData {
		t.Fatalf("Aarhus: %+v", v)
	}
	if p := scNames(rec.Scopes, scopeguide.KindPostal); len(p) != 0 {
		t.Errorf("Jylland must get no postal scopes (owner decision 4): %v", p)
	}
	if !scHas(scNames(rec.Scopes, scopeguide.KindRegion), "dk-aarhus") {
		t.Errorf("Aarhus regions: %v", rec.Scopes)
	}
	// default_scope "" = a scoped advert this instance could not name.
	if v.Default.Status != scopeguide.DefaultUndecoded {
		t.Errorf("default_scope '' must be undecoded: %+v", v.Default)
	}
}

func TestScopeCheckCopenhagenKGroup(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	rr, v := getScopeCheck(t, h, scKbhKPK)
	mustOK(t, rr)
	rec := v.Recommendation
	if !v.Applicable || rec.Postnummer != "1050" || rec.PostnummerName != "København K" || rec.PostalData {
		t.Fatalf("København K group: %+v", rec)
	}
	if !scHas(scNames(rec.Scopes, scopeguide.KindRegion), "dk-kbh") {
		t.Errorf("Copenhagen regions: %v", rec.Scopes)
	}
	if v.Default.Status != scopeguide.DefaultNone {
		t.Errorf("NULL default_scope must be none: %+v", v.Default)
	}
}

func TestScopeCheckBornholm(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	rr, v := getScopeCheck(t, h, scRonnePK)
	mustOK(t, rr)
	rec := v.Recommendation
	if !v.Applicable || rec.PostalData || !scHas(scNames(rec.Scopes, scopeguide.KindRegion), "dk-bhm") {
		t.Fatalf("Bornholm: %+v", rec)
	}
	if !strings.HasPrefix(rec.Postnummer, "37") {
		t.Errorf("Rønne postnummer %q", rec.Postnummer)
	}
	// An empty reported list is a report, not "no report".
	if !v.List.Reported || len(v.List.Listed) != 0 || len(v.List.NotListed) != len(rec.Scopes) {
		t.Errorf("empty list: %+v", v.List)
	}
}

func TestScopeCheckNotApplicable(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	for _, c := range []struct {
		pk, want string
	}{
		{scNoPosPK, NotApplicablePosition},
		{scZeroPosPK, NotApplicablePosition},
		{scCompanionPK, scopeguide.NotApplicableRole},
		{scMalmoPK, scopeguide.NotApplicableOutside},
	} {
		rr, v := getScopeCheck(t, h, c.pk)
		mustOK(t, rr)
		if v.Applicable || v.NotApplicable != c.want {
			t.Errorf("%s: applicable=%v notApplicable=%q, want %q", c.pk[len(c.pk)-2:], v.Applicable, v.NotApplicable, c.want)
		}
		if len(v.Recommendation.Scopes) != 0 || v.List.Reported || v.Default.Status != "" {
			t.Errorf("%s: a node without a recommendation must carry nothing: %+v", c.pk[len(c.pk)-2:], v)
		}
	}
}

func TestScopeCheckRoomAndConfirmedDefault(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	rr, v := getScopeCheck(t, h, scRoomPK)
	mustOK(t, rr)
	if !v.Applicable || v.Default.Status != scopeguide.DefaultInList {
		t.Fatalf("room: %+v", v)
	}
	if v.DefaultConfirmedAt != "" {
		t.Errorf("unconfirmed default carries a time: %q", v.DefaultConfirmedAt)
	}
	rr, v = getScopeCheck(t, h, scConfirmedPK)
	mustOK(t, rr)
	if v.DefaultConfirmedAt != "2026-12-02T12:00:00Z" {
		t.Errorf("confirmed default time %q", v.DefaultConfirmedAt)
	}
}

func TestScopeCheckRejectsAndHides(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	for _, c := range []struct {
		pk   string
		code int
	}{
		{"nothex", http.StatusBadRequest},
		{scOdensePK[:20], http.StatusBadRequest},
		{scUnknownPK, http.StatusNotFound},
		{scHiddenPK, http.StatusNotFound},
		{scBlacklistPK, http.StatusNotFound},
		{strings.ToUpper(scBlacklistPK), http.StatusNotFound},
	} {
		rr, _ := getScopeCheck(t, h, c.pk)
		if rr.Code != c.code {
			t.Errorf("%s: status %d, want %d", c.pk, rr.Code, c.code)
		}
	}
	// Upper-case keys are the same node.
	rr, v := getScopeCheck(t, h, strings.ToUpper(scOdensePK))
	mustOK(t, rr)
	if v.Pubkey != scOdensePK {
		t.Errorf("pubkey %q", v.Pubkey)
	}
}

func TestScopeCheckGatedByDagi(t *testing.T) {
	off := false
	_, h := setupScopeCheckServer(t, func(c *Config) { c.Dagi = &DagiConfig{Enabled: &off} })
	rr, _ := getScopeCheck(t, h, scOdensePK)
	if rr.Code != http.StatusNotFound {
		t.Fatalf("dagi.enabled=false: status %d, want 404", rr.Code)
	}
}

// A DB from before #899/#1865 has none of the scope columns: still a
// recommendation, the node's side simply unknown.
func TestScopeCheckPreScopeSchema(t *testing.T) {
	srv, _ := setupTestServer(t)
	if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen)
		VALUES (?, 'SC Old', 'repeater', 55.3959, 10.3883, '2026-12-02T12:00:00Z', '2026-11-01T00:00:00Z')`, scPreScopeDBPK); err != nil {
		t.Fatal(err)
	}
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	rr, v := getScopeCheck(t, router, scPreScopeDBPK)
	mustOK(t, rr)
	if !v.Applicable || v.Default.Status != scopeguide.DefaultNone || v.List.Reported {
		t.Fatalf("pre-scope schema: %+v", v)
	}
}

// The response is a named struct end to end: no new map[string]interface{}
// in the handler file (AGENTS.md, #1383).
func TestScopeCheckNoInterfaceMaps(t *testing.T) {
	src, err := os.ReadFile("node_scope_check.go")
	if err != nil {
		t.Fatal(err)
	}
	if regexp.MustCompile(`map\[string\]interface\{\}|map\[string\]any`).Match(src) {
		t.Fatal("node_scope_check.go must not use map[string]interface{}")
	}
}

// The work per request is one node row, one DAGI point lookup and M1's
// Recommend+Compare: well under a millisecond, nothing proportional to the
// number of nodes or packets.
func TestScopeCheckComputeBudget(t *testing.T) {
	if raceBuild {
		t.Skip("timing is not meaningful under -race")
	}
	g, err := scopeguide.Load()
	if err != nil {
		t.Fatal(err)
	}
	idx := dagiIndexOrNil()
	if idx == nil {
		t.Fatal("no DAGI index")
	}
	row := nodeScopeRow{Role: "repeater", Lat: 55.6761, Lon: 12.5683, HasPosition: true,
		DefaultKnown: true, DefaultScope: "dk", ListKnown: true, List: "*,#dk,#dk-kbh,#dk-sjl,#dk-kb"}
	buildNodeScopeCheck(g, idx, scKbhKPK, row) // warm
	const n = 5000
	start := time.Now()
	for i := 0; i < n; i++ {
		buildNodeScopeCheck(g, idx, scKbhKPK, row)
	}
	per := time.Since(start) / n
	t.Logf("buildNodeScopeCheck: %v per call (%d calls)", per, n)
	if per > time.Millisecond {
		t.Fatalf("buildNodeScopeCheck %v per call, budget 1ms", per)
	}
}

func BenchmarkNodeScopeCheck(b *testing.B) {
	g, _ := scopeguide.Load()
	idx := dagiIndexOrNil()
	row := nodeScopeRow{Role: "repeater", Lat: 55.3959, Lon: 10.3883, HasPosition: true,
		DefaultKnown: true, DefaultScope: "dk", ListKnown: true, List: "*,#dk,#dk-fyn,#dk-kb"}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		buildNodeScopeCheck(g, idx, scOdensePK, row)
	}
}
