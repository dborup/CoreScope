package main

// #1034 M1 — DAGI gap data: one gap definition for the comparison badges
// and the gap list, the distance from a gap area's border to the nearest
// repeater / observer, the stale-repeater hint, the population per kommune
// and postnummer (Danmarks Statistik) and the typed dagi.gapLinks config.

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// Extra seed nodes for the #1034 worlds (numbers after seed1002's).
const (
	n1034Hou        = 40 // repeater, Odder (0727), across the water from Samsø
	n1034SamsoBlack = 41 // blacklisted repeater on Samsø: never a candidate
	n1034Naestved   = 42 // repeater, Næstved (0370), near the Vordingborg border
	n1034LemvigOld  = 43 // repeater, Lemvig (0665), silent (100 h)
	n1034LemvigOld2 = 44 // repeater, Lemvig (0665), degraded (50 h): the later last-seen
	n1034NoPosObs   = 45 // listed observer with no node row: no position
	n1034HiddenObs  = 46 // listed observer, no node, hidden name prefix
)

var seed1034 = []node1002{
	{n1034Hou, "Hou", "repeater", 55.9120, 10.2480, time.Minute, 400 * 24 * time.Hour},
	{n1034SamsoBlack, "Samsø black", "repeater", 55.8700, 10.6200, time.Minute, 400 * 24 * time.Hour},
	{n1034Naestved, "Næstved south", "repeater", 55.2000, 11.7900, time.Minute, 400 * 24 * time.Hour},
	{n1034LemvigOld, "Lemvig old", "repeater", 56.5486, 8.3102, 100 * time.Hour, 400 * 24 * time.Hour},
	{n1034LemvigOld2, "Lemvig old 2", "repeater", 56.5450, 8.3200, 50 * time.Hour, 400 * 24 * time.Hour},
}

func cfg1034() *Config {
	c := cfg1002()
	c.NodeBlacklist = append(c.NodeBlacklist, pk1002(n1034SamsoBlack))
	return c
}

// seed1034Rows adds seed1034 and three listed observers: one with no node
// (no position), one on the unpositioned node, one hidden by name.
func seed1034Rows(t *testing.T, db *DB, now time.Time) {
	for _, n := range seed1034 {
		mustExec(t, db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			pk1002(n.n), n.name, n.role, n.lat, n.lon, now.Add(-n.lastSeen).Format(time.RFC3339), now.Add(-n.first).Format(time.RFC3339))
	}
	for _, o := range []struct {
		n    int
		name string
	}{{n1034NoPosObs, "Observer at home"}, {n1002NoGPS, "No GPS observer"}, {n1034HiddenObs, "zzHidden observer"}} {
		mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, 'AAR', ?, '2026-01-01T00:00:00Z')`,
			pk1002(o.n), o.name, now.Add(-2*time.Hour).Format(time.RFC3339))
	}
}

func newWorld1034(t *testing.T) *world1002 { return newWorld1002(t, cfg1034(), seed1034Rows) }

func hasGap(r *DagiAreaRow, g string) bool {
	for _, x := range r.Gaps {
		if x == g {
			return true
		}
	}
	return false
}

// oracleBorderKm is the distance from (lat, lon) to the border of area key
// in layer l, brute force: every edge of every member feature sampled every
// 10 m, haversine to each sample. Independent of the pass's pruning and of
// its planar approximation.
func oracleBorderKm(idx *dagiIndex, l DagiLayer, key string, lat, lon float64) float64 {
	q := idx.quantum
	best := math.Inf(1)
	for _, fi := range idx.layers[l].members(key) {
		for _, s := range idx.layers[l].features[fi].Segs {
			la0, lo0, la1, lo1 := s.Y0*q, s.X0*q, s.Y1*q, s.X1*q
			n := int(math.Ceil(haversineKm(la0, lo0, la1, lo1)/0.01)) + 1
			for i := 0; i <= n; i++ {
				f := float64(i) / float64(n)
				if d := haversineKm(lat, lon, la0+f*(la1-la0), lo0+f*(lo1-lo0)); d < best {
					best = d
				}
			}
		}
	}
	return best
}

// ---------- 1. one gap definition ----------

// The owner's definitions (2026-12-03): any repeater with a position counts,
// stale ones too; any listed observer with a position counts, silent ones
// too; an empty area misses both.
func TestDagiAreaGapsSharedDefinition1034(t *testing.T) {
	for _, c := range []struct {
		name string
		in   dagiAreaCounts
		want []string
	}{
		{"empty", dagiAreaCounts{}, []string{"no-nodes", "no-repeater", "no-observer"}},
		{"stale repeater only, a listed observer", dagiAreaCounts{nodes: 2, repeaters: 1, observersTotal: 1, heard: 1}, nil},
		{"silent listed observer counts", dagiAreaCounts{nodes: 2, repeaters: 2, activeRepeaters: 2, observers: 0, observersTotal: 1, relayed: 3}, nil},
		{"companions only, nothing", dagiAreaCounts{nodes: 2, companions: 2}, []string{"no-repeater", "no-observer", "nothing-heard"}},
		{"companion observer, heard", dagiAreaCounts{nodes: 2, companions: 2, observers: 1, observersTotal: 1, heard: 3}, []string{"no-repeater"}},
		{"repeaters, no observer, relays", dagiAreaCounts{nodes: 2, repeaters: 2, relayed: 4}, []string{"no-observer"}},
		{"covered", dagiAreaCounts{nodes: 3, repeaters: 2, observers: 1, observersTotal: 1, heard: 9}, nil},
	} {
		if got := dagiAreaGaps(&c.in); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: gaps %v, want %v", c.name, got, c.want)
		}
	}
}

// No drift: on every row of every layer the badges, the counts and the gap
// data (distances, stale hint) say the same thing, because they come from
// the same two predicates.
func TestDagiAreaGapsNoDrift1034(t *testing.T) {
	w := newWorld1034(t)
	for _, layer := range []string{"kommune", "landsdel", "region", "postnummer"} {
		rows := w.comparison(layer).Rows
		for i := range rows {
			r := &rows[i]
			if hasGap(r, "no-repeater") != (r.Repeaters == 0) {
				t.Errorf("%s %s: no-repeater %v with %d repeaters", layer, r.Code, hasGap(r, "no-repeater"), r.Repeaters)
			}
			if hasGap(r, "no-observer") != (r.ObserversListed == 0) {
				t.Errorf("%s %s: no-observer %v with %d listed observers", layer, r.Code, hasGap(r, "no-observer"), r.ObserversListed)
			}
			if hasGap(r, "no-nodes") && !(hasGap(r, "no-repeater") && hasGap(r, "no-observer")) {
				t.Errorf("%s %s: no-nodes without both gaps: %v", layer, r.Code, r.Gaps)
			}
			if (r.NearestRepeaterKm != nil) != hasGap(r, "no-repeater") {
				t.Errorf("%s %s: nearestRepeaterKm %v, gaps %v", layer, r.Code, r.NearestRepeaterKm, r.Gaps)
			}
			if (r.NearestObserverKm != nil) != hasGap(r, "no-observer") {
				t.Errorf("%s %s: nearestObserverKm %v, gaps %v", layer, r.Code, r.NearestObserverKm, r.Gaps)
			}
			if r.ObserversListed < r.Observers {
				t.Errorf("%s %s: %d listed < %d heard", layer, r.Code, r.ObserversListed, r.Observers)
			}
		}
	}
}

// The comparison's own rows through the endpoint: quiet Aarhus has a silent
// listed observer (no no-observer any more), Lemvig's only repeaters are
// stale (no no-repeater), an empty kommune misses everything.
func TestDagiAreaGapsEndpoint1034(t *testing.T) {
	w := newWorld1034(t)
	rows := w.comparison("kommune").Rows
	if g := rowByCode(rows, "0751").Gaps; !reflect.DeepEqual(g, []string{"nothing-heard"}) {
		t.Errorf("quiet Aarhus gaps %v, want [nothing-heard]: its silent listed observer counts", g)
	}
	if g := rowByCode(rows, "0665").Gaps; !reflect.DeepEqual(g, []string{"no-observer", "nothing-heard"}) {
		t.Errorf("Lemvig gaps %v, want no-observer and nothing-heard: stale repeaters count", g)
	}
	if g := rowByCode(rows, "0860").Gaps; !reflect.DeepEqual(g, []string{"no-nodes", "no-repeater", "no-observer"}) {
		t.Errorf("empty kommune gaps %v", g)
	}
	body := w.get("/api/analytics/dagi-areas?layer=kommune").Body.String()
	if !strings.Contains(body, `"gaps":["no-nodes","no-repeater","no-observer"]`) {
		t.Error("the body lacks the empty kommune's three gaps")
	}
}

// ---------- 2. stale-repeater hint ----------

func TestDagiAreaStaleRepeaterLastSeen1034(t *testing.T) {
	w := newWorld1034(t)
	rows := w.comparison("kommune").Rows
	lem := rowByCode(rows, "0665")
	if lem == nil || lem.Repeaters != 2 || lem.ActiveRepeaters != 0 {
		t.Fatalf("Lemvig %+v, want 2 repeaters, none active", lem)
	}
	if want := w.now.Add(-50 * time.Hour).UTC().Format(time.RFC3339); lem.StaleRepeaterLastSeen != want {
		t.Errorf("Lemvig staleRepeaterLastSeen %q, want %q (the later of the two)", lem.StaleRepeaterLastSeen, want)
	}
	for _, code := range []string{"0751", "0860", "0101"} { // active repeaters; no repeater; active
		if r := rowByCode(rows, code); r.StaleRepeaterLastSeen != "" {
			t.Errorf("%s: staleRepeaterLastSeen %q, want none", code, r.StaleRepeaterLastSeen)
		}
	}
	if body := w.get("/api/analytics/dagi-areas?layer=kommune").Body.String(); strings.Count(body, `"staleRepeaterLastSeen"`) != 1 {
		t.Errorf("staleRepeaterLastSeen on %d rows, want only Lemvig's", strings.Count(body, `"staleRepeaterLastSeen"`))
	}
}

// ---------- 3. border distances on real geometry ----------

// candidates1034 are the visible repeaters with a position in Denmark of the
// #1034 world (the blacklisted Samsø one and the ones at sea or abroad left
// out), and its listed observers with a position.
var (
	repeaterCands1034 = []int{n1002AarC, n1002AarN, n1002AarStale, n1002AarDead, n1002KbhK, n1002HvSande, n1002ObsBlack,
		n1002ObsName, n1002Chr, n1034Hou, n1034Naestved, n1034LemvigOld, n1034LemvigOld2}
	observerCands1034 = []int{n1002AarDead}
)

func seedPos1034(n int) (float64, float64) {
	for _, s := range append(append([]node1002{}, seed1002...), seed1034...) {
		if s.n == n {
			return s.lat.(float64), s.lon.(float64)
		}
	}
	panic("no seed node")
}

func oracleNearest1034(idx *dagiIndex, l DagiLayer, key string, cands []int) float64 {
	best := math.Inf(1)
	for _, n := range cands {
		lat, lon := seedPos1034(n)
		best = math.Min(best, oracleBorderKm(idx, l, key, lat, lon))
	}
	return best
}

func TestDagiAreaNearestKmRealGeometry1034(t *testing.T) {
	idx := dagiTestIndex(t)
	for n, want := range map[int]string{n1034Hou: "0727", n1034Naestved: "0370", n1034SamsoBlack: "0741", n1034LemvigOld: "0665"} {
		lat, lon := seedPos1034(n)
		if p := idx.Lookup(lat, lon); p.Kommune == nil || p.Kommune.Code != want {
			t.Fatalf("seed %d at %v,%v is in %+v, want kommune %s", n, lat, lon, p.Kommune, want)
		}
	}
	w := newWorld1034(t)
	rows := w.comparison("kommune").Rows
	for _, c := range []struct {
		code, what string
	}{
		{"0741", "Samsø, an island kommune"},
		{"0390", "Vordingborg, a long kommune with islands"},
	} {
		r := rowByCode(rows, c.code)
		if r == nil || r.NearestRepeaterKm == nil || r.NearestObserverKm == nil {
			t.Fatalf("%s: %+v, want both distances", c.what, r)
		}
		wantRep := oracleNearest1034(idx, DagiKommune, c.code, repeaterCands1034)
		wantObs := oracleNearest1034(idx, DagiKommune, c.code, observerCands1034)
		if math.Abs(*r.NearestRepeaterKm-wantRep) > 0.05 {
			t.Errorf("%s: nearest repeater %.3f km, oracle %.3f km", c.what, *r.NearestRepeaterKm, wantRep)
		}
		if math.Abs(*r.NearestObserverKm-wantObs) > 0.05 {
			t.Errorf("%s: nearest observer %.3f km, oracle %.3f km (the silent listed Aarhus observer counts)", c.what, *r.NearestObserverKm, wantObs)
		}
		t.Logf("%s: nearest repeater %.3f km (oracle %.3f), observer %.3f km (oracle %.3f)", c.what, *r.NearestRepeaterKm, wantRep, *r.NearestObserverKm, wantObs)
	}
	// From the border, not the centre: Næstved south is a few km from
	// Vordingborg's border but much further from the middle of its bbox.
	vord := rowByCode(rows, "0390")
	f := idx.layers[DagiKommune].features[idx.layers[DagiKommune].byCode["0390"]]
	lat, lon := seedPos1034(n1034Naestved)
	centre := haversineKm(lat, lon, (f.MinY+f.MaxY)/2*idx.quantum, (f.MinX+f.MaxX)/2*idx.quantum)
	if *vord.NearestRepeaterKm > 10 || *vord.NearestRepeaterKm >= centre/2 {
		t.Errorf("Vordingborg nearest repeater %.2f km, centre distance %.2f km: not measured from the border", *vord.NearestRepeaterKm, centre)
	}
	// The blacklisted repeater on Samsø itself is never the nearest.
	if sam := rowByCode(rows, "0741"); *sam.NearestRepeaterKm < 1 {
		t.Errorf("Samsø nearest repeater %.3f km: the hidden repeater on the island was used", *sam.NearestRepeaterKm)
	}
	// Postnumre too (owner: kommuner and postnumre).
	pn := w.comparison("postnummer").Rows
	var checked int
	for i := range pn {
		r := &pn[i]
		if r.Code != "8305" && r.Code != "4780" { // Samsø; Stege
			continue
		}
		checked++
		if r.NearestRepeaterKm == nil {
			t.Fatalf("postnummer %s: no nearest repeater", r.Code)
		}
		if want := oracleNearest1034(idx, DagiPostnummer, r.Code, repeaterCands1034); math.Abs(*r.NearestRepeaterKm-want) > 0.05 {
			t.Errorf("postnummer %s: nearest repeater %.3f km, oracle %.3f km", r.Code, *r.NearestRepeaterKm, want)
		}
	}
	if checked != 2 {
		t.Errorf("checked %d postnumre, want 8305 and 4780", checked)
	}
}

// No candidate: with every listed observer hidden there is no observer to
// measure to, so every row has no-observer and no distance.
func TestDagiAreaNearestKmNoCandidate1034(t *testing.T) {
	cfg := cfg1002()
	cfg.ObserverBlacklist = append(cfg.ObserverBlacklist, pk1002(n1002AarDead))
	w := newWorld1002(t, cfg)
	for _, r := range w.comparison("kommune").Rows {
		if !hasGap(&r, "no-observer") || r.NearestObserverKm != nil {
			t.Errorf("%s: gaps %v nearestObserverKm %v, want no-observer and no distance", r.Code, r.Gaps, r.NearestObserverKm)
		}
	}
	if d, ok := dagiNearestKm(dagiTestIndex(t), nil, DagiKommune, "0741"); ok || d != 0 {
		t.Errorf("no candidates: %v %v, want none", d, ok)
	}
}

// ---------- 4. observers without a position ----------

func TestDagiAreaObserversUnpositioned1034(t *testing.T) {
	if got := newWorld1002(t, cfg1002()).comparison("kommune").Totals.ObserversUnpositioned; got != 0 {
		t.Errorf("base fixture: %d unpositioned observers, want 0", got)
	}
	w := newWorld1034(t)
	resp := w.comparison("kommune")
	if resp.Totals.ObserversUnpositioned != 2 {
		t.Errorf("unpositioned observers %d, want 2 (no node row; unpositioned node), the hidden one left out", resp.Totals.ObserversUnpositioned)
	}
	if !strings.Contains(w.get("/api/analytics/dagi-areas?layer=region").Body.String(), `"observersUnpositioned":2`) {
		t.Error("the body lacks observersUnpositioned")
	}
}

// ---------- 5. population (Danmarks Statistik) ----------

// populationFile1034 is the checked-in table, read independently of the
// loader.
func populationFile1034(t *testing.T) (kommune, postnummer map[string]int, credit string) {
	raw, err := os.ReadFile("../../internal/dagi/dagi/dagi-population.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Credit     string         `json:"credit"`
		Kommune    map[string]int `json:"kommune"`
		Postnummer map[string]int `json:"postnummer"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f.Kommune, f.Postnummer, f.Credit
}

func TestDagiPopulationTable1034(t *testing.T) {
	pop, err := dagiPopulationDefault()
	if err != nil {
		t.Fatalf("embedded population table: %v", err)
	}
	// FOLK1A 2026K1, OMRÅDE 000 (All Denmark): the kommuner add up to it.
	sum := 0
	for _, v := range pop.kommune {
		sum += v
	}
	if len(pop.kommune) != 99 || sum != 6025603 {
		t.Errorf("%d kommuner, sum %d; want 99 and 6,025,603 (FOLK1A 2026K1, All Denmark)", len(pop.kommune), sum)
	}
	if len(pop.postnummer) < 1000 {
		t.Errorf("%d postnumre", len(pop.postnummer))
	}
	for _, s := range []string{"Danmarks Statistik", "FOLK1A", "POSTNR1", "2026"} {
		if !strings.Contains(pop.source.Credit, s) {
			t.Errorf("credit %q lacks %q", pop.source.Credit, s)
		}
	}
	if pop.source.ReferenceDate != "2026-01-01" || pop.source.TermsURL == "" || len(pop.source.Tables) != 2 {
		t.Errorf("source %+v", pop.source)
	}
	// A broken table is refused, not half-loaded.
	for _, bad := range []string{`{}`, `{"format":"corescope-dagi-population/1","credit":"x","kommune":{"0101":-1}}`,
		`{"format":"corescope-dagi-population/1","kommune":{"0101":1}}`, `not json`} {
		if _, err := parseDagiPopulation([]byte(bad)); err == nil {
			t.Errorf("%s: accepted", bad)
		}
	}
}

func TestDagiAreaPopulationRows1034(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	idx := dagiTestIndex(t)
	kom, pnr, credit := populationFile1034(t)
	resp := w.comparison("kommune")
	if resp.Population == nil || resp.Population.Credit != credit || credit == "" {
		t.Fatalf("kommune population source %+v, want the file's credit %q", resp.Population, credit)
	}
	for _, r := range resp.Rows {
		if r.Population == nil || *r.Population != kom[r.Code] {
			t.Errorf("kommune %s population %v, want %d", r.Code, r.Population, kom[r.Code])
		}
	}
	if chr := rowByCode(resp.Rows, "0411"); *chr.Population != 92 {
		t.Errorf("Christiansø %d", *chr.Population)
	}
	pResp := w.comparison("postnummer")
	if pResp.Population == nil || pResp.Population.Credit != credit {
		t.Errorf("postnummer population source %+v", pResp.Population)
	}
	for _, r := range pResp.Rows {
		want, any := 0, false
		for _, fi := range idx.layers[DagiPostnummer].members(r.Code) {
			if v, ok := pnr[idx.layers[DagiPostnummer].features[fi].area.Code]; ok {
				want, any = want+v, true
			}
		}
		switch {
		case !any && r.Population != nil:
			t.Errorf("postnummer %s: population %d, want none", r.Code, *r.Population)
		case any && (r.Population == nil || *r.Population != want):
			t.Errorf("postnummer %s (group %v): population %v, want %d", r.Code, r.Group, r.Population, want)
		}
	}
	if g := rowByCode(pResp.Rows, "1050"); g == nil || g.Population == nil || *g.Population <= pnr["1050"] {
		t.Errorf("1050 group population %v: want the sum of its members", g)
	}
	// Landsdel and region are summed from their kommuner since the #1119
	// fix round: TestDagiAreaPopulationSummed1034.
	// The overview carries the same row and the credit.
	ov := w.overview("kommune=0751")
	if ov.Row.Population == nil || *ov.Row.Population != kom["0751"] || ov.Population == nil || ov.Population.Credit != credit {
		t.Errorf("Aarhus overview population %v source %+v", ov.Row.Population, ov.Population)
	}
	// A postnummer the table lacks has no population (not 0).
	table := &dagiPopulation{kommune: map[string]int{}, postnummer: map[string]int{"8000": 5}}
	slots := dagiAreaSlotsFor(idx)
	p8000, p8200 := slots.slotOf[DagiPostnummer]["8000"], slots.slotOf[DagiPostnummer]["8200"]
	got := dagiSlotPopulations(idx, slots, table)
	if got[p8000] != 5 || got[p8200] != -1 {
		t.Errorf("8000 %d 8200 %d, want 5 and -1 (none)", got[p8000], got[p8200])
	}
}

// ---------- 6. region on kommune rows ----------

func TestDagiAreaRowRegion1034(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for _, r := range w.comparison("kommune").Rows {
		if len(r.Region) != 4 {
			t.Errorf("kommune %s region %q", r.Code, r.Region)
		}
	}
	if r := rowByCode(w.comparison("kommune").Rows, "0751"); r.Region != "1082" {
		t.Errorf("Aarhus region %q, want 1082 (Midtjylland)", r.Region)
	}
	for _, r := range w.comparison("postnummer").Rows {
		if r.Region != "" {
			t.Fatalf("postnummer %s region %q, want none", r.Code, r.Region)
		}
	}
}

// ---------- 7. dagi.gapLinks config ----------

func dagiGapLinksServed(t *testing.T, cfg *Config) (*DagiGapLinks, string) {
	w := newWorld1002(t, cfg)
	body := w.get("/api/config/dagi").Body.String()
	var resp DagiConfigResponse
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	return resp.GapLinks, body
}

func TestDagiGapLinksConfig1034(t *testing.T) {
	for _, tc := range []struct {
		name, cfg string
		want      *DagiGapLinks
		warn      bool
	}{
		{"absent", `{}`, nil, false},
		{"dagi without gapLinks", `{"dagi":{"enabled":true}}`, nil, false},
		{"empty block", `{"dagi":{"gapLinks":{}}}`, nil, false},
		{"both set", `{"dagi":{"gapLinks":{"observerGuideUrl":"/observer/","hardwareUrl":"https://example.org/hardware/"}}}`,
			&DagiGapLinks{ObserverGuideURL: "/observer/", HardwareURL: "https://example.org/hardware/"}, false},
		{"one set", `{"dagi":{"gapLinks":{"hardwareUrl":"/hardware/"}}}`, &DagiGapLinks{HardwareURL: "/hardware/"}, false},
		{"javascript refused", `{"dagi":{"gapLinks":{"observerGuideUrl":"javascript:alert(1)"}}}`, nil, true},
		{"protocol-relative refused", `{"dagi":{"gapLinks":{"observerGuideUrl":"//evil.example/"}}}`, nil, true},
		// Review F4: a browser reads "/\x" as "//x" (protocol-relative), and
		// whitespace has no place in a link.
		{"backslash refused", `{"dagi":{"gapLinks":{"observerGuideUrl":"/\\evil.example"}}}`, nil, true},
		{"inner backslash refused", `{"dagi":{"gapLinks":{"hardwareUrl":"/hardware\\x"}}}`, nil, true},
		{"space refused", `{"dagi":{"gapLinks":{"observerGuideUrl":"/observer guide/"}}}`, nil, true},
		{"tab refused", `{"dagi":{"gapLinks":{"observerGuideUrl":"/observer\t/"}}}`, nil, true},
		{"newline refused", `{"dagi":{"gapLinks":{"hardwareUrl":"/hardware/\n"}}}`, nil, true},
		{"one refused, one kept", `{"dagi":{"gapLinks":{"observerGuideUrl":"/\\evil.example","hardwareUrl":"/hardware/"}}}`,
			&DagiGapLinks{HardwareURL: "/hardware/"}, true},
		// Empty is the documented "no link" (config.example.json ships it).
		{"empty strings, no warning", `{"dagi":{"gapLinks":{"observerGuideUrl":"","hardwareUrl":""}}}`, nil, false},
		{"other case ignored", `{"dagi":{"GapLinks":{"hardwareUrl":"/hardware/"}}}`, nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg, logged := loadConfigLogged(t, tc.cfg)
			var got *DagiGapLinks
			if cfg.Dagi != nil {
				got = cfg.Dagi.GapLinks
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("resolved %+v, want %+v", got, tc.want)
			}
			if warned := strings.Contains(logged, "apLinks"); warned != tc.warn {
				t.Errorf("gapLinks warning %v, want %v: %q", warned, tc.warn, logged)
			}
			served, body := dagiGapLinksServed(t, cfg)
			if !reflect.DeepEqual(served, tc.want) {
				t.Errorf("/api/config/dagi gapLinks %+v, want %+v", served, tc.want)
			}
			if tc.want == nil && strings.Contains(body, "gapLinks") {
				t.Errorf("/api/config/dagi has gapLinks with none configured")
			}
		})
	}
	// #1527: a wrong JSON type used to drop the whole file; now it stops
	// the start.
	assertConfigStopFor(t, `{"dagi":{"gapLinks":{"hardwareUrl":7}}}`, "dagi.gapLinks.hardwareUrl")
	assertConfigStopFor(t, `{"dagi":{"gapLinks":true}}`, "dagi.gapLinks")
}

// ---------- 8. perf (AGENTS.md rule 0) ----------

// The distance step runs only for the gap rows that need it, and only in the
// pass: one distance per (row, missing kind).
func TestDagiAreaGapDistanceOnlyGapRows1034(t *testing.T) {
	w := newWorld1034(t)
	st := w.store.GetDagiAreaStats()
	want := 0
	for si := range st.rows {
		c := &st.rows[si]
		if c.noRepeater() {
			want++
		}
		if c.noObserver() {
			want++
		}
	}
	if st.distanceRows != want || want == 0 || want >= 2*len(st.rows) {
		t.Errorf("distances for %d (row, kind) pairs, want %d of %d", st.distanceRows, want, 2*len(st.rows))
	}
}

// TestDagiAreaGapDistanceWithinBudget1034: the distance step of one pass at
// 2,500 nodes, best of five, within 10 ms (the M0 budget is +5 ms at 20K
// nodes; this catches an all-pairs scan), with room for -race.
func TestDagiAreaGapDistanceWithinBudget1034(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	store := perfWorld1002(t, 2500, 70000)
	budget := 10 * time.Millisecond
	if raceBuild {
		budget *= 12
	}
	var best time.Duration
	var st *dagiAreaStats
	for i := 0; i < 5; i++ {
		st = store.computeDagiAreaStats(store.dagiAreaClock())
		if best == 0 || st.gapDistance < best {
			best = st.gapDistance
		}
	}
	t.Logf("gap distances: %v for %d (row, kind) pairs", best, st.distanceRows)
	if st.distanceRows < 100 {
		t.Fatalf("only %d distances: the perf world must have gaps", st.distanceRows)
	}
	if best > budget {
		t.Errorf("gap distance step %v, budget %v", best, budget)
	}
}

// The ring search keeps going until no unvisited cell can be nearer: a
// candidate in Samsø's own grid cells (13 km off the north-east coast) is
// found first, but one a cell further out, 1 km east of the island, is
// nearer.
func TestDagiAreaNearestKmRingSearch1034(t *testing.T) {
	idx := dagiTestIndex(t)
	q := idx.quantum
	far := newDagiGapCandidate(q, 56.0900, 10.7900)  // cell (107, 560): inside the bbox's cells
	near := newDagiGapCandidate(q, 55.9340, 10.8100) // cell (108, 559): one ring out
	got, ok := dagiNearestKm(idx, []dagiGapCandidate{far, near}, DagiKommune, "0741")
	want := math.Min(oracleBorderKm(idx, DagiKommune, "0741", 56.0900, 10.7900), oracleBorderKm(idx, DagiKommune, "0741", 55.9340, 10.8100))
	if !ok || math.Abs(got-want) > 0.05 || want > 2 {
		t.Errorf("Samsø nearest %.3f km (ok %v), oracle %.3f km: the search stopped at the first candidate", got, ok, want)
	}
}

// ---------- 9. sparse and regional networks (review F1) ----------

// sparseWorlds1034 are networks where (almost) every row is a gap: every
// positioned node inside one small box, so nearly all 720 slots search far
// for a candidate. The worst case for the distance step (AGENTS.md rule 0).
//
// #1431: gap step / perfReference1034 with both -race and coverage, as in
// go-server-3. raceRatio and lowest are the median and minimum of ten green
// jobs on Dec 21–22, 2026. loaded is the ratio in the failed job on #1429.
// Coverage instruments the production loop but not the reference in this file.
var sparseWorlds1034 = []struct {
	name                      string
	nodes                     int
	lat0, lat1, lon0, lon1    float64
	raceRatio, lowest, loaded float64
}{
	{"Copenhagen60", 60, 55.62, 55.74, 12.45, 12.65, 9.80, 9.12, 11.30},
	{"Bornholm20", 20, 55.02, 55.28, 14.72, 15.12, 5.37, 4.74, 6.31},
	{"Aalborg150", 150, 56.98, 57.08, 9.82, 10.05, 12.78, 11.87, 15.36},
}

func sparseWorld1034(tb testing.TB, i int) *PacketStore {
	w := sparseWorlds1034[i]
	return perfWorldPlaced(tb, w.nodes, 2000, func(r *rand.Rand) (float64, float64) {
		return w.lat0 + r.Float64()*(w.lat1-w.lat0), w.lon0 + r.Float64()*(w.lon1-w.lon0)
	})
}

func BenchmarkDagiAreaGapsSparseCopenhagen60(b *testing.B) { benchmarkDagiAreaGapsSparse(b, 0) }
func BenchmarkDagiAreaGapsSparseBornholm20(b *testing.B)   { benchmarkDagiAreaGapsSparse(b, 1) }
func BenchmarkDagiAreaGapsSparseAalborg150(b *testing.B)   { benchmarkDagiAreaGapsSparse(b, 2) }

func benchmarkDagiAreaGapsSparse(b *testing.B, i int) {
	store := sparseWorld1034(b, i)
	b.ReportAllocs()
	b.ResetTimer()
	var st *dagiAreaStats
	var gap time.Duration
	for n := 0; n < b.N; n++ {
		st = store.computeDagiAreaStats(store.dagiAreaClock())
		gap += st.gapDistance
	}
	b.ReportMetric(float64(gap.Microseconds())/1000/float64(b.N), "gap-ms")
	b.ReportMetric(float64(st.distanceRows), "gap-pairs")
}

// The search's work is bounded by the grid, not by the distance: one search
// examines each grid cell at most once and never a cell outside the grid,
// however far the area is from every candidate. Deterministic, so it pins
// the bound on any machine. Before the fix a far area walked every empty
// ring out to the candidates (Bornholm only: ~43 rings, hundreds of cells
// per search, against a grid of a dozen cells).
//
// It bounds one search, not how many run. The grids here have 6-15 cells,
// so a search that visits each cell twice fails, but running every search
// twice, or more work inside a cell, passes. Against that,
// TestDagiAreaGapDistanceSparseWithinBudget1034 is the only guard.
func TestDagiAreaNearestKmWorkBounded1034(t *testing.T) {
	idx := dagiTestIndex(t)
	q := idx.quantum
	geoms := dagiAreaSlotsFor(idx).geom
	r := rand.New(rand.NewSource(1034))
	for _, w := range sparseWorlds1034 {
		var cands []dagiGapCandidate
		for i := 0; i < w.nodes; i++ {
			cands = append(cands, newDagiGapCandidate(q, w.lat0+r.Float64()*(w.lat1-w.lat0), w.lon0+r.Float64()*(w.lon1-w.lon0)))
		}
		g := newDagiGapGrid(q, cands)
		for si := range geoms {
			before := g.cellVisits
			g.nearest(&geoms[si])
			if n := g.cellVisits - before; n > g.nx*g.ny {
				t.Fatalf("%s: slot %d: one search examined %d cells, the grid has %d", w.name, si, n, g.nx*g.ny)
			}
		}
		t.Logf("%s: %d cells examined in %d searches, grid %dx%d", w.name, g.cellVisits, len(geoms), g.nx, g.ny)
	}
}

// perfRefSegs1034 is the reference workload's fixed input: segments
// scattered over a unit square, from a fixed seed.
var perfRefSegs1034 = func() []dagiSeg {
	r := rand.New(rand.NewSource(1034))
	segs := make([]dagiSeg, 4096)
	for i := range segs {
		x, y := r.Float64(), r.Float64()
		segs[i] = dagiSeg{X0: x, Y0: y, X1: x + 0.01*r.Float64(), Y1: y + 0.01*r.Float64()}
	}
	return segs
}()

// perfReference1034 times a fixed amount of work that shares no code with
// the gap search: the squared distance from each of 96 points to the
// nearest of 4096 segments, brute force, written out here. Its instruction
// mix (float math over a slice, a running best through pointers) is the
// distance step's, so a slower CI runner, or -race, slows it by about as
// much; a slower gap search does not touch it.
func perfReference1034() time.Duration {
	segs := perfRefSegs1034
	t0 := time.Now()
	sum := 0.0
	for p := 0; p < 96; p++ {
		cx, cy := float64(p%12)/12, float64(p/12)/8
		best, bx, by := math.Inf(1), 0.0, 0.0
		pb, px, py := &best, &bx, &by
		for i := range segs {
			s := &segs[i]
			ax, ay := s.X0-cx, s.Y0-cy
			dx, dy := s.X1-s.X0, s.Y1-s.Y0
			t := 0.0
			if l2 := dx*dx + dy*dy; l2 > 0 {
				t = math.Max(0, math.Min(1, -(ax*dx+ay*dy)/l2))
			}
			ex, ey := ax+t*dx, ay+t*dy
			if d2 := ex*ex + ey*ey; d2 < *pb {
				*pb, *px, *py = d2, s.X0+t*dx, s.Y0+t*dy
			}
		}
		sum += best + bx + by
	}
	perfRefSink1034 = sum
	return time.Since(t0)
}

var perfRefSink1034 float64

// perfRatioMargin1034 is the room above a world's CI raceRatio before the
// test fails. Even the loaded run was below 1.21x the new medians, while
// twice the lowest ratios are all above 1.76x.
const perfRatioMargin1034 = 1.3

// Under -race keep each gap measurement with the reference timed just
// before it. The two independent minima could come from different runner
// speeds (#1431). The median of five pairs resists an isolated interruption
// of either workload. A wall-clock budget did not hold: the step took 102-183
// ms for Aalborg150 depending on the runner's CPU, so a 180 ms budget
// failed on the slowest runners and would pass a 2x regression on the
// fastest; the ratio moves by under 30% across the same runners. Without
// -race keep the 15 ms best-of-five budget, about 5x the 1.3-2.8 ms on arm64
// after the fix (9.7-20 ms before). The deterministic bound is
// TestDagiAreaNearestKmWorkBounded1034.
func TestDagiAreaGapDistanceSparseWithinBudget1034(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	for i, w := range sparseWorlds1034 {
		limit := w.raceRatio * perfRatioMargin1034
		// Check the CI calibration even when running locally without coverage.
		if limit < w.loaded || limit >= 2*w.lowest {
			t.Errorf("%s: race limit %.2fx must admit the loaded run (%.2fx) and reject twice the lowest ratio (%.2fx)", w.name, limit, w.loaded, 2*w.lowest)
		}
		store := sparseWorld1034(t, i)
		var best time.Duration
		var ratios [5]float64
		var st *dagiAreaStats
		for n := range ratios {
			ref := perfReference1034()
			st = store.computeDagiAreaStats(store.dagiAreaClock())
			ratios[n] = float64(st.gapDistance) / float64(ref)
			if best == 0 || st.gapDistance < best {
				best = st.gapDistance
			}
		}
		slices.Sort(ratios[:])
		ratio := ratios[len(ratios)/2]
		t.Logf("%s: best gap step %v for %d (row, kind) pairs, median ratio %.3f, samples %.3f", w.name, best, st.distanceRows, ratio, ratios)
		if st.distanceRows < 1300 {
			t.Fatalf("%s: only %d distances: a sparse world has a gap in nearly every row", w.name, st.distanceRows)
		}
		if raceBuild {
			if ratio > limit {
				t.Errorf("%s: median gap step/reference ratio %.2fx, limit %.2fx (CI median %.2fx)", w.name, ratio, limit, w.raceRatio)
			}
		} else if budget := 15 * time.Millisecond; best > budget {
			t.Errorf("%s: gap distance step %v, budget %v", w.name, best, budget)
		}
	}
}

// ---------- 10. the search equals brute force (review F2) ----------

// bruteNearest1034 is the planar minimum the search must find, with no grid,
// no stop rule and no box pruning: every candidate to every edge of the
// area, as great-circle km.
func bruteNearest1034(q float64, geom *dagiSlotGeom, cands []dagiGapCandidate) (float64, bool) {
	midLat := (geom.minY + geom.maxY) / 2 * q
	best := math.Inf(1)
	var bc *dagiGapCandidate
	var bx, by float64
	for i := range cands {
		c := cands[i].at(midLat)
		d2, found := best, false
		var px, py float64
		for _, ch := range geom.chunks {
			c.nearestOn(ch.segs, &d2, &px, &py, &found)
		}
		if found {
			best, bc, bx, by = d2, &cands[i], px, py
		}
	}
	if bc == nil {
		return 0, false
	}
	return haversineKm(bc.lat, bc.lon, by*q, bx*q), true
}

// Exhaustive equivalence: on every slot of every layer (720), for seeded
// candidate sets of every shape (dense, sparse, clustered, a single
// island, one candidate), the ring search returns the brute-force
// distance. A stop rule one ring early, a wrong cell bound or a skipped
// ring shows up as a slot where a nearer candidate was never measured.
func TestDagiAreaNearestKmEqualsBruteForce1034(t *testing.T) {
	idx := dagiTestIndex(t)
	q := idx.quantum
	geoms := dagiAreaSlotsFor(idx).geom
	r := rand.New(rand.NewSource(1034))
	box := func(n int, lat0, lat1, lon0, lon1 float64) []dagiGapCandidate {
		var out []dagiGapCandidate
		for i := 0; i < n; i++ {
			out = append(out, newDagiGapCandidate(q, lat0+r.Float64()*(lat1-lat0), lon0+r.Float64()*(lon1-lon0)))
		}
		return out
	}
	clusters := func(k, n int) []dagiGapCandidate {
		var out []dagiGapCandidate
		for i := 0; i < k; i++ {
			lat, lon := 54.6+r.Float64()*3.1, 8.1+r.Float64()*6.9
			out = append(out, box(n, lat, lat+0.05, lon, lon+0.08)...)
		}
		return out
	}
	sets := []struct {
		name  string
		cands []dagiGapCandidate
	}{
		{"dense", box(300, 54.55, 57.75, 8.05, 15.2)},
		{"sparse", box(6, 54.55, 57.75, 8.05, 15.2)},
		{"sparse2", box(3, 54.55, 57.75, 8.05, 15.2)},
		{"clustered", clusters(3, 20)},
		{"Bornholm only", box(12, 55.0, 55.3, 14.7, 15.15)},
		{"one", box(1, 54.55, 57.75, 8.05, 15.2)},
	}
	for _, set := range sets {
		g := newDagiGapGrid(q, set.cands) // one grid per pass, as gapDistances
		bad := 0
		for si := range geoms {
			got, ok := g.nearest(&geoms[si])
			want, wok := bruteNearest1034(q, &geoms[si], set.cands)
			if ok != wok || math.Abs(got-want) > 1e-6 {
				if bad++; bad <= 5 {
					t.Errorf("%s: slot %d: search %.6f km (%v), brute force %.6f km (%v)", set.name, si, got, ok, want, wok)
				}
			}
		}
		if bad > 0 {
			t.Errorf("%s: %d of %d slots differ from brute force", set.name, bad, len(geoms))
		}
	}
}

// A cell's bound is a lower bound: never above the bound of any candidate
// in it, for any area box and latitude. The search skips a whole cell on
// it, so one too high loses the nearest candidate. Random cells of two to
// five candidates, the latitude spread inside one cell and areas around
// Denmark (a bound off by 0.1 % is enough to fail).
func TestDagiGapCellBoundIsLower1034(t *testing.T) {
	q := dagiTestIndex(t).quantum
	ky := q * dagiKmPerDegree
	r := rand.New(rand.NewSource(10341))
	for trial := 0; trial < 20000; trial++ {
		lat0, lon0 := 54.6+r.Float64()*3.1, 8.1+r.Float64()*6.9
		var cands []dagiGapCandidate
		for i := 0; i < 2+r.Intn(4); i++ {
			cands = append(cands, newDagiGapCandidate(q, lat0+r.Float64()*0.1, lon0+r.Float64()*0.1))
		}
		g := newDagiGapGrid(q, cands)
		alat, alon := 54.6+r.Float64()*3.1, 8.1+r.Float64()*6.9
		minX, minY := alon/q, alat/q
		maxX, maxY := minX+r.Float64()*0.5/q, minY+r.Float64()*0.3/q
		midLat := (minY + maxY) / 2 * q
		for k, ids := range g.cells {
			lb := g.boxes[k].lb(ky, midLat, minX, minY, maxX, maxY)
			for _, i := range ids {
				c := g.cands[i].at(midLat)
				if d := c.boxD2(minX, minY, maxX, maxY); lb > d*(1+1e-12) {
					t.Fatalf("trial %d: cell bound %.9f above candidate %d's %.9f", trial, lb, i, d)
				}
			}
		}
	}
}

// ---------- 11. who is a candidate (review F3) ----------

// More seed nodes (after seed1034's).
const (
	n1034SamsoRoom   = 47 // room on Samsø: never a repeater candidate
	n1034PrefixNoPos = 48 // hidden name prefix, no position; its observer name is not hidden
)

var samsoRoom1034 = [2]float64{55.8560, 10.5900} // Tranebjerg, mid-island

func seedCandidates1034(t *testing.T, db *DB, now time.Time) {
	seed1034Rows(t, db, now)
	mustExec(t, db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, 'Samsø room', 'room', ?, ?, ?, ?)`,
		pk1002(n1034SamsoRoom), samsoRoom1034[0], samsoRoom1034[1], now.Add(-time.Minute).Format(time.RFC3339), now.Add(-400*24*time.Hour).Format(time.RFC3339))
	mustExec(t, db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, 'zzHidden home', 'companion', NULL, NULL, ?, ?)`,
		pk1002(n1034PrefixNoPos), now.Add(-time.Minute).Format(time.RFC3339), now.Add(-400*24*time.Hour).Format(time.RFC3339))
	mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'Plain observer', 'AAR', ?, '2026-01-01T00:00:00Z')`,
		pk1002(n1034PrefixNoPos), now.Add(-2*time.Hour).Format(time.RFC3339))
}

// Rooms are not repeater candidates; an observer heard in the window counts
// as an observer candidate though it is not listed. Samsø (no repeater, no
// observer) is the probe: the room mid-island is a few km from its coast,
// nearer than any repeater, and Hou, heard as an observer, is nearer than
// the only listed one (quiet Aarhus).
func TestDagiAreaGapCandidates1034(t *testing.T) {
	idx := dagiTestIndex(t)
	if p := idx.Lookup(samsoRoom1034[0], samsoRoom1034[1]); p.Kommune == nil || p.Kommune.Code != "0741" {
		t.Fatalf("the room is in %+v, want Samsø", p.Kommune)
	}
	w := newWorld1002(t, cfg1034(), seedCandidates1034)
	w.addTx(time.Hour, 1, []obs1002{obsNamed(n1034Hou)}) // Hou heard as an observer; it is not listed
	sam := rowByCode(w.comparison("kommune").Rows, "0741")
	if sam == nil || !hasGap(sam, "no-repeater") || !hasGap(sam, "no-observer") || sam.NearestRepeaterKm == nil || sam.NearestObserverKm == nil {
		t.Fatalf("Samsø %+v: want both gaps and both distances", sam)
	}

	roomKm := oracleBorderKm(idx, DagiKommune, "0741", samsoRoom1034[0], samsoRoom1034[1])
	wantRep := oracleNearest1034(idx, DagiKommune, "0741", repeaterCands1034)
	if roomKm >= wantRep-1 {
		t.Fatalf("probe: the room is %.2f km from the coast, the nearest repeater %.2f km: not a test of rooms", roomKm, wantRep)
	}
	if math.Abs(*sam.NearestRepeaterKm-wantRep) > 0.05 {
		t.Errorf("Samsø nearest repeater %.3f km, want %.3f km (the room is %.3f km): a room was a repeater candidate", *sam.NearestRepeaterKm, wantRep, roomKm)
	}

	listedKm := oracleNearest1034(idx, DagiKommune, "0741", observerCands1034)
	wantObs := oracleNearest1034(idx, DagiKommune, "0741", append([]int{n1034Hou}, observerCands1034...))
	if wantObs >= listedKm-1 {
		t.Fatalf("probe: Hou %.2f km, the listed observer %.2f km: not a test of heard observers", wantObs, listedKm)
	}
	if math.Abs(*sam.NearestObserverKm-wantObs) > 0.05 {
		t.Errorf("Samsø nearest observer %.3f km, want %.3f km via Hou heard in the window (listed only: %.3f km)", *sam.NearestObserverKm, wantObs, listedKm)
	}
}

// ---------- 12. hidden observers without a position (review F5) ----------

// A node hidden by its name prefix, with no position, whose observer row has
// an unhidden name, is still hidden: it stays out of observersUnpositioned.
// (The node's name is only known through the hidden set, since the visible
// node list leaves it out.)
func TestDagiAreaObserversUnpositionedHiddenNode1034(t *testing.T) {
	w := newWorld1002(t, cfg1034(), seedCandidates1034)
	if got := w.comparison("kommune").Totals.ObserversUnpositioned; got != 2 {
		t.Errorf("unpositioned observers %d, want 2: the observer of a prefix-hidden node was counted", got)
	}
}

// ---------- 13. the population table's load error (review F6) ----------

// A table that does not load leaves the areas without a population and is
// logged once, however many indexes build their slots.
func TestDagiPopulationLoadErrorLoggedOnce1034(t *testing.T) {
	load := dagiPopulationLoad
	t.Cleanup(func() {
		dagiPopulationLoad = load
		dagiPopulationLog = sync.Once{}
	})
	dagiPopulationLoad = func() (*dagiPopulation, error) { return nil, errors.New("broken table") }
	dagiPopulationLog = sync.Once{}
	idx := dagiTestIndex(t)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	for i := 0; i < 3; i++ {
		dagiAreaSlotsMu.Lock()
		saved := dagiAreaSlotsCache[idx]
		delete(dagiAreaSlotsCache, idx) // force a rebuild
		dagiAreaSlotsMu.Unlock()
		tbl := dagiAreaSlotsFor(idx)
		dagiAreaSlotsMu.Lock()
		dagiAreaSlotsCache[idx] = saved // the shared index keeps its real table
		if saved == nil {
			delete(dagiAreaSlotsCache, idx)
		}
		dagiAreaSlotsMu.Unlock()
		if tbl.popSource != nil {
			t.Fatal("a source with no table")
		}
		for si, p := range tbl.population {
			if p != -1 {
				t.Fatalf("slot %d population %d with no table", si, p)
			}
		}
	}
	if n := strings.Count(buf.String(), "population table does not load"); n != 1 || !strings.Contains(buf.String(), "broken table") {
		t.Errorf("logged %d times, want once with the error:\n%s", n, buf.String())
	}
}

// ---------- 14. dagi.gapLinks in config.example.json (review F4) ----------

// The example config ships both links as "": no link and no warning.
func TestDagiGapLinksExampleConfig1034(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"observerGuideUrl": ""`) {
		t.Fatal("config.example.json no longer ships observerGuideUrl \"\"; update this test")
	}
	cfg, logged := loadConfigLogged(t, string(data))
	if strings.Contains(logged, "apLinks") {
		t.Errorf("config.example.json logs a gapLinks warning:\n%s", logged)
	}
	if cfg.Dagi == nil || cfg.Dagi.GapLinks != nil {
		t.Errorf("config.example.json gapLinks %+v, want none", cfg.Dagi)
	}
}

// The stop rule's narrowest cell width holds for an area reaching further
// from the equator south than north (review of the fix round): a
// candidate's scale is cos of half |lat + midLat|, and midLat can exceed
// both the candidates' and the area's north edge in size. A tall synthetic
// area in the southern hemisphere, candidates near its north edge, checked
// against brute force. Denmark never hits this; the search must not
// depend on it.
func TestDagiAreaNearestKmSouthernArea1034(t *testing.T) {
	q := dagiTestIndex(t).quantum
	ring := [][2]float64{{0, -80}, {0.3, -80}, {0.3, -1}, {0, -1}, {0, -80}} // lon, lat
	var segs []dagiSeg
	for i := 0; i+1 < len(ring); i++ {
		segs = append(segs, dagiSeg{X0: ring[i][0] / q, Y0: ring[i][1] / q, X1: ring[i+1][0] / q, Y1: ring[i+1][1] / q})
	}
	ch := dagiGeomChunk{minX: 0, minY: -80 / q, maxX: 0.3 / q, maxY: -1 / q, segs: segs}
	geom := dagiSlotGeom{minX: ch.minX, minY: ch.minY, maxX: ch.maxX, maxY: ch.maxY, chunks: []dagiGeomChunk{ch},
		blocks: []dagiGeomBlock{{minX: ch.minX, minY: ch.minY, maxX: ch.maxX, maxY: ch.maxY, lo: 0, hi: 1}}}
	r := rand.New(rand.NewSource(10342))
	bad := 0
	for trial := 0; trial < 400; trial++ {
		var cands []dagiGapCandidate
		for i := 0; i < 2+r.Intn(30); i++ {
			cands = append(cands, newDagiGapCandidate(q, -1.5+r.Float64()*1.4, 0.35+r.Float64()*6))
		}
		got, ok := newDagiGapGrid(q, cands).nearest(&geom)
		want, wok := bruteNearest1034(q, &geom, cands)
		if ok != wok || math.Abs(got-want) > 1e-6 {
			if bad++; bad <= 3 {
				t.Errorf("trial %d: search %.6f km, brute force %.6f km", trial, got, want)
			}
		}
	}
	if bad > 0 {
		t.Errorf("%d of 400 trials differ from brute force", bad)
	}
}
