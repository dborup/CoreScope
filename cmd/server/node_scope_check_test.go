package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"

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
	scUnscopedPK   = "5c00000000000000000000000000000000000000000000000000000000000010" // newest flood advert unscoped
	scStarPK       = "5c00000000000000000000000000000000000000000000000000000000000011" // firmware reported "*"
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
	// default_scope NULL: what the ingestor leaves after an undecodable advert.
	{scAarhusPK, "SC Aarhus", "repeater", 56.1572, 10.2107, nil, "#dk,#dk-aarhus", "2026-12-02T08:00:00Z", nil},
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
	{scUnscopedPK, "SC Unscoped", "repeater", 56.1572, 10.2107, "#dk", nil, nil, nil},
	{scStarPK, "SC Star", "repeater", 56.1572, 10.2107, "*", nil, nil, "2026-12-02T11:00:00Z"},
}

// scAdvert is a transmissions row as the ingestor stores it
// (BuildPacketData + scopeNameForDB, pinned by the ingestor's
// TestHandleMessageAdvert_UndecodableScopeRowShape): route 0 TRANSPORT_FLOOD,
// 1 FLOOD, 2 DIRECT; payload 4 ADVERT; scope NULL = not transport-scoped,
// "" = a code this instance has no name for. Inserted in slice order, so a
// later row has the higher id (= newer, #1345).
type scAdvert struct {
	pk          string
	route, ptyp int
	scope       interface{}
	at          string
}

var scAdverts = []scAdvert{
	// Odense: an older unscoped flood, then a named one.
	{scOdensePK, 1, 4, nil, "2026-12-01T09:00:00Z"},
	{scOdensePK, 0, 4, "#dk", "2026-12-02T09:00:00Z"},
	// Aarhus: a named flood, then one this instance cannot name (the
	// newest flood advert), then a newer direct advert and a non-advert
	// row, which do not count.
	{scAarhusPK, 0, 4, "#dk-aarhus", "2026-12-01T09:00:00Z"},
	{scAarhusPK, 0, 4, "", "2026-12-02T07:30:00Z"},
	{scAarhusPK, 2, 4, nil, "2026-12-02T10:00:00Z"},
	{scAarhusPK, 1, 5, nil, "2026-12-02T10:30:00Z"},
	// Unscoped: default_scope still holds an older inference; the newest
	// flood advert is unscoped.
	{scUnscopedPK, 0, 4, "#dk", "2026-12-01T09:00:00Z"},
	{scUnscopedPK, 1, 4, nil, "2026-12-02T09:30:00Z"},
	// Star: the firmware's "*" outranks a newer advert.
	{scStarPK, 0, 4, "", "2026-12-02T12:30:00Z"},
}

func setupScopeCheckServer(t *testing.T, mutate func(*Config)) (*Server, http.Handler) {
	t.Helper()
	srv, _ := setupTestServer(t)
	sampleScopeSupport(t, srv.db, "#dk", "#dk-sjl", "#dk-fyn", "#dk-aarhus", "#dk-bhm", "#europe", "#se", "#dk2100")
	for _, col := range []string{"default_scope", "configured_scope", "configured_scope_at", "default_scope_confirmed_at"} {
		if _, err := srv.db.conn.Exec(`ALTER TABLE nodes ADD COLUMN ` + col + ` TEXT`); err != nil {
			t.Fatalf("alter nodes add %s: %v", col, err)
		}
	}
	if _, err := srv.db.conn.Exec(`ALTER TABLE transmissions ADD COLUMN scope_name TEXT`); err != nil {
		t.Fatalf("alter transmissions add scope_name: %v", err)
	}
	srv.db.detectSchema()
	for i, a := range scAdverts {
		if _, err := srv.db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, from_pubkey, scope_name)
			VALUES ('10', ?, ?, ?, ?, ?, ?)`, fmt.Sprintf("5c%014d", i), a.at, a.route, a.ptyp, a.pk, a.scope); err != nil {
			t.Fatalf("seed advert %d: %v", i, err)
		}
	}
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
	if v.DefaultSource != DefaultSourceAdvert || v.DefaultAdvertAt != "2026-12-02T09:00:00Z" || v.DefaultConfirmedAt != "" {
		t.Errorf("default from the newest flood advert: source %q advertAt %q confirmedAt %q", v.DefaultSource, v.DefaultAdvertAt, v.DefaultConfirmedAt)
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
	// No flood advert stored: the ingestor's inference (nodes.default_scope).
	if v.DefaultSource != DefaultSourceInferred || v.DefaultAdvertAt != "" || v.DefaultConfirmedAt != "" {
		t.Errorf("inferred default: source %q advertAt %q confirmedAt %q", v.DefaultSource, v.DefaultAdvertAt, v.DefaultConfirmedAt)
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
	// The newest flood advert carries scope_name '' (a transport code this
	// instance cannot name); nodes.default_scope is NULL, as the ingestor
	// leaves it. The newer direct advert and non-advert row do not count.
	if v.Default.Status != scopeguide.DefaultUndecoded || v.Default.Scope != "" {
		t.Errorf("newest flood advert with scope_name '' must be undecoded: %+v", v.Default)
	}
	if v.DefaultSource != DefaultSourceAdvert || v.DefaultAdvertAt != "2026-12-02T07:30:00Z" {
		t.Errorf("undecoded default: source %q advertAt %q", v.DefaultSource, v.DefaultAdvertAt)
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
	if v.Default.Status != scopeguide.DefaultNone || v.DefaultSource != "" || v.DefaultAdvertAt != "" || v.DefaultConfirmedAt != "" {
		t.Errorf("no advert and NULL default_scope must be none, source unknown: %+v", v)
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
	if v.DefaultSource != DefaultSourceInferred {
		t.Errorf("room default source %q", v.DefaultSource)
	}
	rr, v = getScopeCheck(t, h, scConfirmedPK)
	mustOK(t, rr)
	if v.DefaultConfirmedAt != "2026-12-02T12:00:00Z" || v.DefaultSource != DefaultSourceConfirmed || v.DefaultAdvertAt != "" {
		t.Errorf("confirmed default: time %q source %q advertAt %q", v.DefaultConfirmedAt, v.DefaultSource, v.DefaultAdvertAt)
	}
}

// The newest flood advert outranks an older inference in nodes.default_scope:
// a node that now floods unscoped has no default scope.
func TestScopeCheckNewestFloodAdvertUnscoped(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	rr, v := getScopeCheck(t, h, scUnscopedPK)
	mustOK(t, rr)
	if v.Default.Status != scopeguide.DefaultNone || v.Default.Scope != "" {
		t.Errorf("unscoped newest flood advert: %+v", v.Default)
	}
	if v.DefaultSource != DefaultSourceAdvert || v.DefaultAdvertAt != "2026-12-02T09:30:00Z" || v.DefaultConfirmedAt != "" {
		t.Errorf("unscoped: source %q advertAt %q confirmedAt %q", v.DefaultSource, v.DefaultAdvertAt, v.DefaultConfirmedAt)
	}
}

// The firmware's own "*" ("no default region set") is a report: status
// none, with its time, and it outranks a newer advert, as in the ingestor.
func TestScopeCheckConfirmedStar(t *testing.T) {
	_, h := setupScopeCheckServer(t, nil)
	rr, v := getScopeCheck(t, h, scStarPK)
	mustOK(t, rr)
	if v.Default.Status != scopeguide.DefaultNone {
		t.Errorf("confirmed *: %+v", v.Default)
	}
	if v.DefaultSource != DefaultSourceConfirmed || v.DefaultConfirmedAt != "2026-12-02T11:00:00Z" || v.DefaultAdvertAt != "" {
		t.Errorf("confirmed *: source %q confirmedAt %q advertAt %q", v.DefaultSource, v.DefaultConfirmedAt, v.DefaultAdvertAt)
	}
}

// nodeDefaultEvidence is the whole precedence; the table pins each step.
func TestNodeDefaultEvidence(t *testing.T) {
	for _, c := range []struct {
		name      string
		row       nodeScopeRow
		scope     string
		undecoded bool
		source    string
	}{
		{"nothing", nodeScopeRow{}, "", false, ""},
		{"inferred", nodeScopeRow{DefaultScope: "#dk"}, "#dk", false, DefaultSourceInferred},
		{"blank inferred is nothing", nodeScopeRow{DefaultScope: " "}, "", false, ""},
		{"advert named", nodeScopeRow{DefaultScope: "#old", Advert: nodeFloodAdvert{Seen: true, Scoped: true, Scope: "#dk"}}, "#dk", false, DefaultSourceAdvert},
		{"advert undecoded", nodeScopeRow{Advert: nodeFloodAdvert{Seen: true, Scoped: true}}, "", true, DefaultSourceAdvert},
		{"advert unscoped", nodeScopeRow{DefaultScope: "#old", Advert: nodeFloodAdvert{Seen: true}}, "", false, DefaultSourceAdvert},
		{"confirmed wins", nodeScopeRow{DefaultScope: "*", DefaultConfirmedAt: "2026-12-02T11:00:00Z", Advert: nodeFloodAdvert{Seen: true, Scoped: true, Scope: "#dk"}}, "*", false, DefaultSourceConfirmed},
	} {
		n, src := nodeDefaultEvidence(c.row)
		if n.DefaultScope != c.scope || n.DefaultUndecoded != c.undecoded || src != c.source {
			t.Errorf("%s: scope %q undecoded %v source %q; want %q %v %q", c.name, n.DefaultScope, n.DefaultUndecoded, src, c.scope, c.undecoded, c.source)
		}
	}
}

// The advert read must stay on the from_pubkey index, never a walk of all
// adverts through the payload_type index, for the node read and for the
// list's bulk read (#1035 M3) alike.
func TestNodeFloodAdvertUsesPubkeyIndex(t *testing.T) {
	srv, _ := setupScopeCheckServer(t, nil)
	for _, q := range []string{
		`CREATE INDEX IF NOT EXISTS idx_transmissions_payload_type ON transmissions(payload_type)`,
		`CREATE INDEX IF NOT EXISTS idx_transmissions_from_pubkey ON transmissions(from_pubkey)`,
	} {
		if _, err := srv.db.conn.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	var sc nodeScopeScan
	cols, from, _ := srv.db.nodeScopeSelect(&sc)
	for _, c := range []struct {
		name, sql string
		args      []interface{}
	}{
		{"node", "SELECT " + cols + " FROM " + from + " WHERE n.public_key = ?", []interface{}{scAarhusPK}},
		{"list", "SELECT n.public_key, " + cols + " FROM " + from + " WHERE lower(n.role) IN ('repeater','room')", nil},
	} {
		rows, err := srv.db.conn.Query("EXPLAIN QUERY PLAN "+c.sql, c.args...)
		if err != nil {
			t.Fatal(err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		rows.Close()
		got := strings.Join(plan, " | ")
		if !strings.Contains(got, "idx_transmissions_from_pubkey") || strings.Contains(got, "idx_transmissions_payload_type") || strings.Contains(got, "SCAN t ") || strings.Contains(got, "SCAN fa") {
			t.Errorf("%s plan %q: want one idx_transmissions_from_pubkey probe per node", c.name, got)
		}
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
// Recommend+Compare: nothing proportional to the number of nodes or packets.
// Asserted on work, not on a fixed time (#2027):
//   - allocations and bytes per call (13 and 0.83 KB measured, 15 under
//     -race): a per-call walk over a node or packet set that allocates, or
//     a copy of one, goes far past the ceilings;
//   - the call against its own parts, nodeScopeVerdict and
//     nodeScopeCheckSource, timed in the same run: the call is nothing but
//     the two, so a delay added in buildNodeScopeCheck itself is far over
//     the bound.
//
// Not caught: a delay inside nodeScopeVerdict (the DAGI lookup, Recommend or
// Compare) or work that allocates nothing and is proportional to a set the
// call never sees: a fixed time for a call this short is what #2027 removed,
// and there is no second measure of the verdict's own cost to compare with.
func TestScopeCheckComputeBudget(t *testing.T) {
	g, err := scopeguide.Load()
	if err != nil {
		t.Fatal(err)
	}
	idx := dagiIndexOrNil()
	if idx == nil {
		t.Fatal("no DAGI index")
	}
	row := nodeScopeRow{Role: "repeater", Lat: 55.6761, Lon: 12.5683, HasPosition: true,
		DefaultScope: "dk", ListKnown: true, List: "*,#dk,#dk-kbh,#dk-sjl,#dk-kb"}
	call := func() { buildNodeScopeCheck(g, idx, scKbhKPK, row, meshguideScopesURL) }
	allocs, bytes := workPerCall(200, call)
	t.Logf("buildNodeScopeCheck: %.1f allocations, %.0f bytes per call", allocs, bytes)
	if allocs > 20 {
		t.Errorf("buildNodeScopeCheck makes %v allocations per call, ceiling 20 (13 plain, 15 -race)", allocs)
	}
	if ceiling := 1000.0; bytes > ceiling {
		t.Errorf("buildNodeScopeCheck allocates %.0f bytes per call, ceiling %.0f", bytes, ceiling)
	}

	const batch = 200
	var verdict NodeScopeCheck
	var source NodeScopeCheckSource
	whole := bestOf(15, func() {
		for i := 0; i < batch; i++ {
			call()
		}
	})
	parts := bestOf(15, func() {
		for i := 0; i < batch; i++ {
			verdict = nodeScopeVerdict(g, idx, scKbhKPK, row)
			source = nodeScopeCheckSource(g, meshguideScopesURL)
		}
	})
	t.Logf("buildNodeScopeCheck %v per call, its parts %v", whole/batch, parts/batch)
	if limit := 3 * parts; whole > limit {
		t.Errorf("buildNodeScopeCheck took %v per call, over 3x the %v of nodeScopeVerdict and nodeScopeCheckSource", whole/batch, parts/batch)
	}
	_, _ = verdict, source
}

func BenchmarkNodeScopeCheck(b *testing.B) {
	g, _ := scopeguide.Load()
	idx := dagiIndexOrNil()
	row := nodeScopeRow{Role: "repeater", Lat: 55.3959, Lon: 10.3883, HasPosition: true,
		DefaultScope: "dk", ListKnown: true, List: "*,#dk,#dk-fyn,#dk-kb"}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		buildNodeScopeCheck(g, idx, scOdensePK, row, meshguideScopesURL)
	}
}
