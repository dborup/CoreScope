package main

// #1038 M3 — GET /api/analytics/growth/areas (network_growth.go): one
// request with every DAGI region and kommune's first-heard counts per month
// for one node role, so the Growth tab's per-area table switches area with
// no request. The counts are M1's firstHeardByMonth, split by area: the same
// first-heard table, the same visibility and the same foreign rule.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const growthAreasPath1038 = "/api/analytics/growth/areas"

// newGrowthAreas1038 is newGrowth1038 with the areas endpoint routed too.
func newGrowthAreas1038(t *testing.T, cfg *Config) *growth1038 {
	t.Helper()
	g := newGrowth1038(t, cfg)
	g.router.HandleFunc(growthAreasPath1038, g.srv.handleAnalyticsGrowthAreas).Methods("GET")
	return g
}

func (g *growth1038) areas(query string) (*httptest.ResponseRecorder, GrowthAreasResponse) {
	g.t.Helper()
	w := httptest.NewRecorder()
	g.router.ServeHTTP(w, httptest.NewRequest("GET", growthAreasPath1038+query, nil))
	var resp GrowthAreasResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			g.t.Fatal(err)
		}
	}
	return w, resp
}

func (g *growth1038) areasOK(query string) GrowthAreasResponse {
	g.t.Helper()
	w, resp := g.areas(query)
	if w.Code != http.StatusOK {
		g.t.Fatalf("%s: %d %s", query, w.Code, w.Body)
	}
	return resp
}

// areaMonths renders the areas that have a count as "code: month d/f ...".
func areaMonths(areas []GrowthArea) string {
	var b strings.Builder
	for _, a := range areas {
		if len(a.Months) == 0 {
			continue
		}
		fmt.Fprintf(&b, "%s:%s\n", a.Code, monthCounts(a.Months))
	}
	return b.String()
}

func monthCounts(months []GrowthAreaMonth) string {
	var b strings.Builder
	for _, m := range months {
		fmt.Fprintf(&b, " %s %d/%d", m.Month, m.Domestic, m.Foreign)
	}
	return b.String()
}

func areaCodes(areas []GrowthArea) []string {
	out := make([]string, len(areas))
	for i, a := range areas {
		out[i] = a.Code
	}
	return out
}

const aalborgLat1038, aalborgLon1038 = 57.048, 9.919 // 0851 Aalborg, region 1081
const odenseLat1038, odenseLon1038 = 55.396, 10.388  // 0461 Odense, region 1083
const aarhusLat1038, aarhusLon1038 = 56.157, 10.211  // 0751 Aarhus, region 1082

// Every region and kommune of the DAGI asset is listed in code order, each
// with its months that have a first-heard node of the role (oldest first);
// a node with no area (no position, abroad) is in unplaced; hidden
// identities, other roles, months older than the cap and months after
// now's (a clock ahead, #1379 review N1) are in no count.
func TestGrowthAreasShape1038(t *testing.T) {
	g := newGrowthAreas1038(t, &Config{NodeBlacklist: []string{"AA05"}, HiddenNamePrefixes: []string{"zz"}})
	g.node("nodes", "aa01", "R1", "repeater", aalborgLat1038, aalborgLon1038, "2026-09-03T10:00:00Z", false)
	g.node("nodes", "aa02", "R2", "repeater", aalborgLat1038, aalborgLon1038, "2026-11-30 23:59:59", false)
	g.node("nodes", "aa03", "R3", "repeater", odenseLat1038, odenseLon1038, "2026-11-02T08:00:00Z", false)
	// A returning node counts in the month it was first heard.
	g.node("nodes", "aa04", "Back", "repeater", aarhusLat1038, aarhusLon1038, "2026-12-14T08:00:00Z", false)
	g.node("inactive_nodes", "aa04", "Back", "repeater", aarhusLat1038, aarhusLon1038, "2026-10-01T08:00:00Z", false)
	g.node("nodes", "aa05", "Blacklisted", "repeater", aalborgLat1038, aalborgLon1038, "2026-11-02T08:00:00Z", false)
	g.node("nodes", "aa06", "zzHidden", "repeater", aalborgLat1038, aalborgLon1038, "2026-11-02T08:00:00Z", false)
	g.node("nodes", "aa07", "Companion", "companion", aalborgLat1038, aalborgLon1038, "2026-11-02T08:00:00Z", false)
	g.node("nodes", "aa08", "NoPos", "repeater", 0, 0, "2026-12-02T08:00:00Z", false)
	g.node("nodes", "aa09", "Hamburg", "repeater", 53.551, 9.994, "2026-12-01T00:00:00Z", true)
	g.node("nodes", "aa10", "Ancient", "repeater", aalborgLat1038, aalborgLon1038, "2016-01-01T00:00:00Z", false)
	g.node("nodes", "aa11", "Future", "repeater", aalborgLat1038, aalborgLon1038, "2027-01-02T08:00:00Z", false)
	g.node("nodes", "aa12", "FutureNoPos", "repeater", 0, 0, "2027-01-02T08:00:00Z", false)

	resp := g.areasOK("")
	if resp.Role != "repeater" || !resp.Available {
		t.Fatalf("role %q available %v, want repeater true", resp.Role, resp.Available)
	}
	if got := strings.Join(areaCodes(resp.Regions), ","); got != "1081,1082,1083,1084,1085" {
		t.Fatalf("regions %s", got)
	}
	if len(resp.Areas) != 99 || resp.Areas[0].Code != "0101" {
		t.Fatalf("%d kommuner starting %v, want all 99 in code order", len(resp.Areas), areaCodes(resp.Areas[:1]))
	}
	for i := 1; i < len(resp.Areas); i++ {
		if resp.Areas[i-1].Code >= resp.Areas[i].Code {
			t.Fatalf("kommuner not in code order at %d: %s, %s", i, resp.Areas[i-1].Code, resp.Areas[i].Code)
		}
	}
	if got, want := areaMonths(resp.Regions), ""+
		"1081: 2026-09 1/0 2026-11 1/0\n"+
		"1082: 2026-10 1/0\n"+
		"1083: 2026-11 1/0\n"; got != want {
		t.Fatalf("regions:\n%s\nwant:\n%s", got, want)
	}
	if got, want := areaMonths(resp.Areas), ""+
		"0461: 2026-11 1/0\n"+
		"0751: 2026-10 1/0\n"+
		"0851: 2026-09 1/0 2026-11 1/0\n"; got != want {
		t.Fatalf("kommuner:\n%s\nwant:\n%s", got, want)
	}
	if got, want := monthCounts(resp.Unplaced), " 2026-12 1/1"; got != want {
		t.Fatalf("unplaced %q, want %q", got, want)
	}

	comp := g.areasOK("?role=companion")
	if got, want := areaMonths(comp.Areas), "0851: 2026-11 1/0\n"; comp.Role != "companion" || got != want {
		t.Fatalf("companions (%s):\n%s\nwant:\n%s", comp.Role, got, want)
	}
}

// The per-area counts are M1's: an area's months, zeros added, are what
// GET /api/analytics/growth?scope=… answers for the role, for every area.
func TestGrowthAreasMatchScopedFirstHeard1038(t *testing.T) {
	g := newGrowthAreas1038(t, &Config{})
	pos := [][2]float64{{aalborgLat1038, aalborgLon1038}, {odenseLat1038, odenseLon1038}, {aarhusLat1038, aarhusLon1038}, {55.6761, 12.5683}, {55.1009, 14.7066}}
	for i := 0; i < 40; i++ {
		p := pos[i%len(pos)]
		g.node("nodes", fmt.Sprintf("cc%02d", i), fmt.Sprintf("N%d", i), "repeater", p[0], p[1], fmt.Sprintf("2026-%02d-10T00:00:00Z", 3+i%10), false)
	}
	// First heard after now (a clock ahead): the scoped series drops the
	// month, so the areas must too (#1379 review N1).
	for i, p := range pos {
		g.node("nodes", fmt.Sprintf("dd%02d", i), fmt.Sprintf("Future%d", i), "repeater", p[0], p[1], "2027-02-10T00:00:00Z", false)
	}
	resp := g.areasOK("?role=repeater")
	check := func(kind string, areas []GrowthArea) {
		for _, a := range areas {
			byMonth := map[string]GrowthAreaMonth{}
			for _, m := range a.Months {
				byMonth[m.Month] = m
			}
			scoped := g.ok("?role=repeater&scope=" + kind + ":" + a.Code).FirstHeardByMonth
			seen := 0
			for _, m := range scoped {
				got := byMonth[m.Month]
				if got.Domestic != m.Roles[0].Domestic || got.Foreign != m.Roles[0].Foreign {
					t.Fatalf("%s:%s %s: areas %d/%d, scoped %d/%d", kind, a.Code, m.Month, got.Domestic, got.Foreign, m.Roles[0].Domestic, m.Roles[0].Foreign)
				}
				if got.Domestic+got.Foreign > 0 {
					seen++
				}
			}
			if seen != len(a.Months) {
				t.Fatalf("%s:%s: %d months listed, %d in the scoped series", kind, a.Code, len(a.Months), seen)
			}
		}
	}
	check("region", resp.Regions)
	check("area", resp.Areas)
}

func TestGrowthAreasBadRequests1038(t *testing.T) {
	g := newGrowthAreas1038(t, nil)
	for _, q := range []string{"?role=observer", "?role=bogus", "?role=Repeater"} {
		if w, _ := g.areas(q); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d, want 400", q, w.Code)
		}
	}
}

// With DAGI off there are no areas: available false, every node unplaced.
func TestGrowthAreasDagiOff1038(t *testing.T) {
	off := false
	g := newGrowthAreas1038(t, &Config{Dagi: &DagiConfig{Enabled: &off}})
	g.node("nodes", "dd01", "R", "repeater", aalborgLat1038, aalborgLon1038, "2026-12-01T00:00:00Z", false)
	resp := g.areasOK("")
	if resp.Available || len(resp.Regions) != 0 || len(resp.Areas) != 0 {
		t.Fatalf("DAGI off: %+v", resp)
	}
	if got := monthCounts(resp.Unplaced); got != " 2026-12 1/0" {
		t.Fatalf("unplaced %q", got)
	}
}

// The answer is cached per role until the generation moves; a visibility
// change drops it, as for /api/analytics/growth.
func TestGrowthAreasCache1038(t *testing.T) {
	g := newGrowthAreas1038(t, &Config{})
	g.snapshot(map[string]bool{"2026-12-14": false})
	g.node("nodes", "ee01", "R1", "repeater", aalborgLat1038, aalborgLon1038, "2026-12-01T00:00:00Z", false)
	g.node("nodes", "ee02", "R2", "repeater", aalborgLat1038, aalborgLon1038, "2026-12-01T00:00:00Z", false)
	count := func(step string, want int) {
		t.Helper()
		if got := areaMonths(g.areasOK("").Areas); got != fmt.Sprintf("0851: 2026-12 %d/0\n", want) {
			t.Fatalf("%s: %q, want %d", step, got, want)
		}
	}
	count("before", 2)
	g.areasOK("?role=companion")
	if n := len(g.srv.growth.areaResponses); n != 2 {
		t.Fatalf("%d cached area answers, want 2 (one per role)", n)
	}
	mustExec(t, g.srv.db, `INSERT INTO nodes (public_key, name, role, lat, lon, first_seen) VALUES ('ee03', 'R3', 'repeater', 57.048, 9.919, '2026-12-01T00:00:00Z')`)
	count("a new node before the next snapshot (cached)", 2)
	g.srv.cfg.SetNodeBlacklist([]string{"EE01"})
	count("after the node blacklist", 2) // ee03 counted, ee01 hidden
	g.snapshot(map[string]bool{"2026-12-15": false})
	count("after the next snapshot", 2)
	g.srv.cfg.SetNodeBlacklist(nil)
	count("after the blacklist is cleared", 3)
	if n := len(g.srv.growth.areaResponses); n != 1 {
		t.Fatalf("%d cached area answers after the generation moved, want 1", n)
	}
}

// Review finding 4: an answer depends on the month (its window ends at
// now's month), so a month change is a new answer even when the generation
// does not move (no snapshot tables, or the ingestor stalled).
func TestGrowthAreasMonthRollsOver1038(t *testing.T) {
	g := newGrowthAreas1038(t, &Config{})
	g.node("nodes", "ff01", "R1", "repeater", aalborgLat1038, aalborgLon1038, "2017-01-20T00:00:00Z", false)
	if got := areaMonths(g.areasOK("").Areas); got != "0851: 2017-01 1/0\n" {
		t.Fatalf("Dec 2026, 120 months back to Jan 2017: %q", got)
	}
	growthNow = func() time.Time { return time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC) }
	if got := areaMonths(g.areasOK("").Areas); got != "" {
		t.Fatalf("Jan 2027: Jan 2017 is past the 120-month window, still %q", got)
	}
}
