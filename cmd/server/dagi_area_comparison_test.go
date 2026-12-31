package main

// #1002 M2 — the comparison across DAGI areas:
// GET /api/analytics/dagi-areas?layer=kommune|landsdel|region|postnummer,
// served from the same background pass as the overview
// (dagi_area_stats.go).

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func (w *world1002) comparison(layer string) DagiAreaComparisonResponse {
	w.t.Helper()
	var resp DagiAreaComparisonResponse
	dagiGetJSON(w.t, w.router, "/api/analytics/dagi-areas?layer="+layer, &resp)
	return resp
}

func rowByCode(rows []DagiAreaRow, code string) *DagiAreaRow {
	for i := range rows {
		if rows[i].Code == code {
			return &rows[i]
		}
	}
	return nil
}

// Every area of every layer is a row, the empty ones too, once each, in the
// order /api/config/dagi lists them; the header says which layer and param.
func TestDagiAreaComparisonShape(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	var cfgResp DagiConfigResponse
	dagiGetJSON(t, w.router, "/api/config/dagi", &cfgResp)
	want := map[string]int{"kommune": 99, "landsdel": 11, "region": 5, "postnummer": 605}
	ov := w.overview("kommune=0751")
	for _, cl := range cfgResp.Layers {
		resp := w.comparison(cl.Layer)
		if resp.Layer != cl.Layer || resp.Param != cl.Param {
			t.Errorf("%s: layer %q param %q, want %q %q", cl.Layer, resp.Layer, resp.Param, cl.Layer, cl.Param)
		}
		if len(resp.Rows) != want[cl.Layer] || len(resp.Rows) != len(cl.Areas) {
			t.Errorf("%s: %d rows, want %d (%d config areas)", cl.Layer, len(resp.Rows), want[cl.Layer], len(cl.Areas))
		}
		seen := map[string]bool{}
		for i, r := range resp.Rows {
			if seen[r.Code] {
				t.Errorf("%s: %s twice", cl.Layer, r.Code)
			}
			seen[r.Code] = true
			if i < len(cl.Areas) && cl.Areas[i].Code != r.Code {
				t.Errorf("%s row %d: %s, config lists %s", cl.Layer, i, r.Code, cl.Areas[i].Code)
			}
			if r.Name == "" || r.AreaKm2 <= 0 {
				t.Errorf("%s %s: name %q area %v", cl.Layer, r.Code, r.Name, r.AreaKm2)
			}
		}
		empty := 0
		for _, r := range resp.Rows {
			if r.Nodes == 0 {
				empty++
			}
		}
		if empty == 0 {
			t.Errorf("%s: no empty row; empty areas must be listed", cl.Layer)
		}
		if resp.Credit == "" || resp.GeneratedAt != ov.GeneratedAt || resp.WindowFrom != ov.WindowFrom || resp.WindowTo != ov.WindowTo ||
			resp.CoveredHours != ov.CoveredHours || resp.PartialWindow != ov.PartialWindow || resp.Totals != ov.Totals {
			t.Errorf("%s header %+v, overview %+v", cl.Layer, resp, ov)
		}
	}
	// A row is the overview's row for the same area: one source.
	if got := rowByCode(w.comparison("kommune").Rows, "0751"); got == nil || !reflect.DeepEqual(*got, ov.Row) {
		t.Errorf("Aarhus comparison row %+v, overview row %+v", got, ov.Row)
	}
}

// 605 postnummer rows: the street-postcode groups are one row each, keyed by
// the group key, and no member is a row of its own.
func TestDagiAreaComparisonPostnummerGroups(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	rows := w.comparison("postnummer").Rows
	if len(rows) != 605 {
		t.Fatalf("postnummer rows %d, want 605", len(rows))
	}
	groups := []string{}
	for _, r := range rows {
		if r.Group {
			groups = append(groups, r.Code)
		}
	}
	if strings.Join(groups, ",") != "1050,1550,1800" {
		t.Errorf("groups %v, want 1050,1550,1800", groups)
	}
	if rowByCode(rows, "1051") != nil || rowByCode(rows, "1801") != nil {
		t.Error("a street-postcode member is its own row")
	}
	// No density for postnumre (owner, 2026-12-02), the groups included.
	if g := rowByCode(rows, "1050"); g == nil || g.Nodes != 1 || g.Repeaters != 1 || g.RepeatersPer100Km2 != nil || g.ObserversPer100Km2 != nil {
		t.Errorf("1050 group %+v, want Kbh K counted, with no density", g)
	}
}

// Density (owner, 2026-12-02): kommuner, landsdele and regioner have
// repeaters per 100 km² over the active repeaters only, and observers per
// 100 km²; Christiansø has none (nil, "—" in the UI); postnumre have none
// at all, the street-postcode groups included, though their counts stay.
func TestDagiAreaComparisonDensity(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for _, layer := range []string{"kommune", "landsdel", "region"} {
		for _, r := range w.comparison(layer).Rows {
			if r.OutsideKommune {
				continue
			}
			if r.RepeatersPer100Km2 == nil || r.ObserversPer100Km2 == nil {
				t.Errorf("%s %s: density nil", layer, r.Code)
				continue
			}
			if r.ActiveRepeaters > r.Repeaters || r.ActiveRepeaters < 0 {
				t.Errorf("%s %s: %d active of %d repeaters", layer, r.Code, r.ActiveRepeaters, r.Repeaters)
			}
			if want := float64(r.ActiveRepeaters) / (r.AreaKm2 / 100); math.Abs(*r.RepeatersPer100Km2-want) > 1e-9 {
				t.Errorf("%s %s: repeaters/100 km² %v, want %v (active only, unrounded)", layer, r.Code, *r.RepeatersPer100Km2, want)
			}
			if want := float64(r.Observers) / (r.AreaKm2 / 100); math.Abs(*r.ObserversPer100Km2-want) > 1e-9 {
				t.Errorf("%s %s: observers/100 km² %v, want %v", layer, r.Code, *r.ObserversPer100Km2, want)
			}
		}
	}
	counted := 0
	for _, r := range w.comparison("postnummer").Rows {
		if r.RepeatersPer100Km2 != nil || r.ObserversPer100Km2 != nil {
			t.Errorf("postnummer %s (group %v): density %v / %v, want none", r.Code, r.Group, r.RepeatersPer100Km2, r.ObserversPer100Km2)
		}
		counted += r.Repeaters
		if r.ActiveRepeaters > r.Repeaters {
			t.Errorf("postnummer %s: %d active of %d repeaters", r.Code, r.ActiveRepeaters, r.Repeaters)
		}
	}
	if counted == 0 {
		t.Error("postnumre count no repeater: the counts must stay")
	}
	chr := rowByCode(w.comparison("kommune").Rows, "0411")
	if chr == nil || !chr.OutsideKommune || chr.Nodes != 1 || chr.Repeaters != 1 || chr.ActiveRepeaters != 1 || chr.RepeatersPer100Km2 != nil || chr.ObserversPer100Km2 != nil {
		t.Errorf("Christiansø %+v", chr)
	}
	for _, layer := range []string{"kommune", "postnummer"} {
		body := w.get("/api/analytics/dagi-areas?layer=" + layer).Body.String()
		if strings.Contains(body, `"repeatersPer100Km2":0`) && layer == "postnummer" {
			t.Errorf("postnummer body has a zero density, want null")
		}
		code := map[string]string{"kommune": `"code":"0411"`, "postnummer": `"code":"8200"`}[layer]
		i := strings.Index(body, code)
		if i < 0 || !strings.Contains(body[i:i+800], `"repeatersPer100Km2":null`) || !strings.Contains(body[i:i+800], `"observersPer100Km2":null`) {
			t.Errorf("%s %s: densities are not null in the body", layer, code)
		}
		if !strings.Contains(body[i:i+800], `"activeRepeaters":`) {
			t.Errorf("%s %s: no activeRepeaters in the body", layer, code)
		}
	}
}

// The gap definition is #1034's (owner, 2026-12-03; more cases in
// TestDagiAreaGapsSharedDefinition1034): any repeater and any listed
// observer with a position counts, and an empty area misses both.
func TestDagiAreaGaps(t *testing.T) {
	for _, c := range []struct {
		name string
		in   dagiAreaCounts
		want []string
	}{
		{"empty", dagiAreaCounts{}, []string{"no-nodes", "no-repeater", "no-observer"}},
		{"companions only, heard", dagiAreaCounts{nodes: 2, companions: 2, observersTotal: 1, heard: 3}, []string{"no-repeater"}},
		{"companions only, nothing", dagiAreaCounts{nodes: 2, companions: 2}, []string{"no-repeater", "no-observer", "nothing-heard"}},
		{"repeaters, no observer, relays", dagiAreaCounts{nodes: 2, repeaters: 2, relayed: 4}, []string{"no-observer"}},
		{"repeaters, nothing at all", dagiAreaCounts{nodes: 2, repeaters: 2}, []string{"no-observer", "nothing-heard"}},
		{"covered", dagiAreaCounts{nodes: 3, repeaters: 2, observers: 1, observersTotal: 1, heard: 9}, nil},
	} {
		if got := dagiAreaGaps(&c.in); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: gaps %v, want %v", c.name, got, c.want)
		}
	}
	// Through the endpoint: Aarhus with no traffic (its listed observer is
	// silent, and counts), then heard by its own observer; an empty
	// kommune; Hvide Sande relaying what only Aarhus heard.
	w := newWorld1002(t, cfg1002())
	if g := rowByCode(w.comparison("kommune").Rows, "0751").Gaps; !reflect.DeepEqual(g, []string{"nothing-heard"}) {
		t.Errorf("quiet Aarhus gaps %v", g)
	}
	w.addTx(time.Hour, 2, []obs1002{obsNamed(n1002AarC)}, n1002HvSande)
	rows := w.comparison("kommune").Rows
	if g := rowByCode(rows, "0751").Gaps; g != nil {
		t.Errorf("heard Aarhus gaps %v, want none", g)
	}
	if g := rowByCode(rows, "0860").Gaps; !reflect.DeepEqual(g, []string{"no-nodes", "no-repeater", "no-observer"}) {
		t.Errorf("empty kommune gaps %v", g)
	}
	if g := rowByCode(rows, "0760").Gaps; !reflect.DeepEqual(g, []string{"no-observer"}) {
		t.Errorf("Ringkøbing-Skjern gaps %v, want no-observer (it relayed)", g)
	}
	if body := w.get("/api/analytics/dagi-areas?layer=kommune").Body.String(); !strings.Contains(body, `"gaps":["no-nodes","no-repeater","no-observer"]`) {
		t.Error(`no "gaps":["no-nodes","no-repeater","no-observer"] in the body`)
	}
}

// Hidden identities are in no row (research §7.2): Aarhus counts 7, the
// Nodes page total; a layer's rows add up to the visible positioned nodes.
func TestDagiAreaComparisonHiddenIdentities(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	resp := w.comparison("kommune")
	var page struct {
		Total int `json:"total"`
	}
	dagiGetJSON(t, w.router, "/api/nodes?limit=500&kommune=0751", &page)
	if a := rowByCode(resp.Rows, "0751"); a == nil || a.Nodes != 7 || a.Nodes != page.Total {
		t.Errorf("Aarhus %+v, /api/nodes total %d, want 7", a, page.Total)
	}
	for _, layer := range []string{"kommune", "region"} {
		sum := 0
		for _, r := range w.comparison(layer).Rows {
			sum += r.Nodes
		}
		tot := resp.Totals
		if want := tot.Nodes - tot.Unpositioned - tot.OutsideDenmark; sum != want {
			t.Errorf("%s rows add up to %d nodes, want %d visible positioned", layer, sum, want)
		}
	}
	// Nothing hidden: Black and zzHidden Aarhus count.
	if a := rowByCode(newWorld1002(t, &Config{}).comparison("kommune").Rows, "0751"); a.Nodes != 9 {
		t.Errorf("unhidden Aarhus %d nodes, want 9", a.Nodes)
	}
}

func TestDagiAreaComparisonErrors(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for path, want := range map[string]string{
		"/api/analytics/dagi-areas":                "layer must be kommune, landsdel, region or postnummer",
		"/api/analytics/dagi-areas?layer=":         "layer must be",
		"/api/analytics/dagi-areas?layer=dkregion": "layer must be",
		"/api/analytics/dagi-areas?layer=Kommune":  "layer must be",
	} {
		rec := w.get(path)
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), want) {
			t.Errorf("%s: %d %s, want 400 %q", path, rec.Code, rec.Body.String(), want)
		}
	}
	// A DAGI selection, region, area and window are ignored: the whole layer.
	rec := w.get("/api/analytics/dagi-areas?layer=region&kommune=0751&region=AAR&area=nope&window=1h")
	var resp DagiAreaComparisonResponse
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &resp) != nil || len(resp.Rows) != 5 {
		t.Errorf("with ignored params: %d %s", rec.Code, rec.Body.String())
	}
	off := newWorld1002(t, dagiOff())
	if c := off.get("/api/analytics/dagi-areas?layer=kommune").Code; c != 404 {
		t.Errorf("DAGI off: %d, want 404", c)
	}
}

// The comparison reads the published pass: a request runs no pass of its
// own while the recomputer's is current. The clock moves on every read, so
// a pass per request would show in generatedAt.
func TestDagiAreaComparisonFromSnapshot(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	var tick atomic.Int64
	w.store.dagiAreaNow = func() time.Time { return w.now.Add(time.Duration(tick.Add(1)) * time.Second) }
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	first := w.comparison("kommune")
	runs := w.store.recompDagiAreas.ComputeRuns()
	for _, l := range []string{"kommune", "landsdel", "region", "postnummer", "kommune"} {
		if got := w.comparison(l); got.GeneratedAt != first.GeneratedAt {
			t.Errorf("%s generatedAt %s, the published pass is %s: a pass per request", l, got.GeneratedAt, first.GeneratedAt)
		}
	}
	if got := w.store.recompDagiAreas.ComputeRuns(); got != runs {
		t.Errorf("%d passes for five reads, want 0", got-runs)
	}
}

// The postnummer answer, the largest (605 rows): its size and the work to
// build and encode it at the research's 2,500 nodes / 70K transmissions.
// Asserted on work, not on a fixed time (#2027):
//   - the encoded size;
//   - allocations and bytes per row of one build and encode (2.9 and
//     341 bytes measured, 3.8 under -race): extra allocations per row or
//     a copy of the rows per row go past the ceilings;
//   - the time per row of the 605 postnummer rows against the kommune
//     layer's 98, in the same run, for a scan over the rows per row that
//     allocates nothing (linear is 1x, quadratic 6x).
//
// Not caught: a constant delay in comparison or the encoder, which has no
// clock-free signal and no reference to compare with.
func TestDagiAreaComparisonEncodeBudget(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	store := perfWorld1002(t, 2500, 70000)
	st := store.computeDagiAreaStats(store.dagiAreaClock())
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(st.comparison(DagiPostnummer)); err != nil {
		t.Fatal(err)
	}
	size := buf.Len()
	rows := len(st.comparison(DagiPostnummer).Rows)
	small := len(st.comparison(DagiKommune).Rows)
	t.Logf("postnummer comparison: %d rows, %d bytes; kommune %d rows", rows, size, small)
	if size > 400_000 {
		t.Errorf("postnummer comparison encodes to %d bytes", size)
	}
	if rows < 500 || small < 50 || rows < 4*small {
		t.Fatalf("%d postnummer rows and %d kommune rows: the layers cannot show growth", rows, small)
	}
	encode := func(l DagiLayer) func() {
		return func() { _ = json.NewEncoder(io.Discard).Encode(st.comparison(l)) }
	}
	allocs, bytes := workPerCall(10, encode(DagiPostnummer))
	t.Logf("postnummer comparison encode: %.0f allocations, %.0f bytes for %d rows", allocs, bytes, rows)
	if per := allocs / float64(rows); per > 4.5 {
		t.Errorf("postnummer encode makes %.1f allocations per row, ceiling 4.5 (2.9 plain, 3.8 -race)", per)
	}
	if per := bytes / float64(rows); per > 450 {
		t.Errorf("postnummer encode allocates %.0f bytes per row, ceiling 450 (341 plain, 375 -race)", per)
	}
	smallAllocs, smallBytes := workPerCall(10, encode(DagiKommune))
	requireLinearWork(t, "comparison allocations", float64(rows)/float64(small), 1.25, smallAllocs, allocs)
	requireLinearWork(t, "comparison bytes", float64(rows)/float64(small), 1.5, smallBytes, bytes)
	requireNotQuadraticTime(t, "comparison encode", 15, float64(rows)/float64(small), encode(DagiKommune), encode(DagiPostnummer))
}

func BenchmarkDagiAreaComparisonPostnummer(b *testing.B) {
	store := perfWorld1002(b, 2500, 70000)
	st := store.computeDagiAreaStats(store.dagiAreaClock())
	b.ReportAllocs()
	b.ResetTimer()
	var buf bytes.Buffer
	for i := 0; i < b.N; i++ {
		buf.Reset()
		_ = json.NewEncoder(&buf).Encode(st.comparison(DagiPostnummer))
	}
	b.ReportMetric(float64(buf.Len()), "bytes")
}
