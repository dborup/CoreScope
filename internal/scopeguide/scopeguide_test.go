package scopeguide

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"testing"
)

func mustGuide(t testing.TB) *Guide {
	t.Helper()
	g, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	return g
}

func names(scopes []Scope) []string {
	out := make([]string, 0, len(scopes))
	for _, s := range scopes {
		out = append(out, s.Name)
	}
	return out
}

// The vendored files on disk hash to what the generated table recorded, so
// the table and the embedded regions.json come from the same meshguide commit.
func TestVendoredFilesMatchTableHashes(t *testing.T) {
	g := mustGuide(t)
	if g.Upstream().Commit != "ea9e83ba08bd09b7735c53ab8d522905850e6872" {
		t.Fatalf("commit %q", g.Upstream().Commit)
	}
	if len(g.Upstream().Files) != 6 {
		t.Fatalf("files %v", g.Upstream().Files)
	}
	for f, want := range g.Upstream().Files {
		b, err := os.ReadFile(filepath.Join("meshguide", filepath.FromSlash(f)))
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(b)
		if got := hex.EncodeToString(sum[:]); got != want {
			t.Errorf("%s: sha256 %s, table says %s", f, got, want)
		}
	}
	sum := sha256.Sum256(regionsJSON)
	if hex.EncodeToString(sum[:]) != g.Upstream().Files["regions.json"] {
		t.Error("embedded regions.json differs from the table's hash")
	}
}

// Table spot checks through the public lookup: a Fyn postnummer, a Sjælland
// one, Aarhus, the Copenhagen K street group and Bornholm.
func TestRecommendSpotChecks(t *testing.T) {
	g := mustGuide(t)
	cases := []struct {
		name, code     string
		lat, lon       float64
		wantKey, wantN string
		want           []string
		postal         bool
	}{
		{"Odense (Fyn)", "5000", 55.3959, 10.3883, "5000", "Odense C",
			[]string{"eu", "europe", "dk", "dk-fyn-odense", "dk-fyn", "dk5", "dk50", "dk52", "dk53", "dk54", "dk500", "dk5000"}, true},
		{"Roskilde (Sjælland)", "4000", 55.6415, 12.0803, "4000", "Roskilde",
			nil, true},
		{"Aarhus", "8000", 56.1629, 10.2039, "8000", "Aarhus C",
			[]string{"eu", "europe", "dk", "dk-aarhus", "dk-mj", "dk-oj", "dk-jylland"}, false},
		{"København K street code", "1051", 55.6760916, 12.568838, "1050", "København K",
			[]string{"eu", "europe", "dk", "dk-sjl", "se12", "oresund", "dk-kbh"}, false},
		{"Rønne (Bornholm)", "3700", 55.1009, 14.7066, "3700", "Rønne",
			[]string{"eu", "europe", "dk", "dk-bhm", "se12", "oresund"}, false}, // meshguide's se12/oresund polygons reach Bornholm
	}
	for _, c := range cases {
		r := g.Recommend(c.lat, c.lon, c.code)
		if !r.Covered || r.Postnummer != c.wantKey || r.PostnummerName != c.wantN || r.Default != "dk" || r.PostalData != c.postal {
			t.Errorf("%s: %+v", c.name, r)
		}
		if c.want != nil && !reflect.DeepEqual(names(r.Scopes), c.want) {
			t.Errorf("%s: scopes %v, want %v", c.name, names(r.Scopes), c.want)
		}
	}
	// Roskilde: postal layers dk4, dk40, dk400, dk4000 and the region dk-sjl.
	r := g.Recommend(55.6415, 12.0803, "4000")
	for _, want := range []Scope{{"dk-sjl", KindRegion}, {"dk4", KindPostal}, {"dk40", KindPostal}, {"dk400", KindPostal}, {"dk4000", KindPostal}, {"dk", KindFixed}} {
		found := false
		for _, s := range r.Scopes {
			found = found || s == want
		}
		if !found {
			t.Errorf("Roskilde lacks %+v: %v", want, r.Scopes)
		}
	}
}

// Outside any DAGI postnummer (Sweden, the sea) there is no recommendation,
// even where meshguide's se12/oresund polygons reach.
func TestRecommendOutsideDenmark(t *testing.T) {
	g := mustGuide(t)
	for _, code := range []string{"", "9999", "0000"} {
		r := g.Recommend(55.605, 13.0038, code) // Malmö, inside se12 and oresund
		if r.Covered || len(r.Scopes) != 0 || r.Default != "" {
			t.Errorf("code %q: %+v", code, r)
		}
	}
	if hits := g.RegionHits(55.605, 13.0038); len(hits) == 0 {
		t.Error("Malmö should still hit meshguide's se12/oresund polygons")
	}
}

// #1420: these public geographic points have different region hits in
// meshguide's updated polygons. Keep fixed expectations rather than relying
// solely on regenerated conformance data (the grid misses the Virum polygon).
func TestMeshguidePinRegionChanges1420(t *testing.T) {
	g := mustGuide(t)
	cases := []struct {
		name     string
		lat, lon float64
		want     []string
	}{
		{"Lemvig", 56.5487, 8.307, []string{"dk-mj", "dk-jylland", "dk-vj", "dk-lemvig"}},
		{"Virum", 55.795, 12.474, []string{"dk-sjl", "se12", "oresund", "dk-nordsjaelland", "dk-kbh", "dk-virum-sorgenfri"}},
		{"Vestjylland added", 55.95, 9.44, []string{"dk-mj", "dk-oj", "dk-jylland", "dk-vj"}},
		{"Vestjylland removed", 55.45, 8.48, []string{"dk-sdk", "dk-jylland"}},
		{"Vestjylland no remaining hits", 55.5, 8.16, []string{}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := nonNil(g.RegionHits(c.lat, c.lon)); !reflect.DeepEqual(got, c.want) {
				t.Errorf("region hits %v, want %v", got, c.want)
			}
		})
	}
	for _, s := range []string{"dk-lemvig", "dk-virum-sorgenfri"} {
		if !g.IsMeshguideScope(s) {
			t.Errorf("updated guide does not know %s", s)
		}
	}
}

// ForPostnummer (for #1039) resolves street codes to their group.
func TestPostnummerLookup(t *testing.T) {
	g := mustGuide(t)
	p, ok := g.Postnummer("1799")
	if !ok || p.Code != "1550" || p.Name != "København V" || len(p.Postal) != 0 {
		t.Errorf("1799: %+v %v", p, ok)
	}
	p, ok = g.Postnummer("5800")
	if !ok || !reflect.DeepEqual(p.Postal, []string{"dk5", "dk42", "dk53", "dk55", "dk58", "dk580", "dk5800"}) {
		t.Errorf("5800: %+v %v", p, ok)
	}
	if _, ok := g.Postnummer("12345"); ok {
		t.Error("12345 found")
	}
}

type conformancePoint struct {
	Name   string   `json:"name"`
	Lat    float64  `json:"lat"`
	Lon    float64  `json:"lon"`
	Hits   []string `json:"hits"`
	Scopes []string `json:"scopes"`
}

var postalKey = regexp.MustCompile(`^dk(\d{4})$`)

// Go reproduces meshguide's scopesForPoint (vendored JS, run by the
// generator) for every grid and named point: the region hits in order, and
// the whole scope list wherever the point lies in at most one meshguide
// postnummer.
func TestConformanceWithMeshguideEngine(t *testing.T) {
	g := mustGuide(t)
	b, err := os.ReadFile("testdata/conformance.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Points []conformancePoint `json:"points"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Points) < 3000 {
		t.Fatalf("only %d conformance points", len(doc.Points))
	}
	compared := 0
	for _, p := range doc.Points {
		var regions, postal []string
		for _, h := range p.Hits {
			if m := postalKey.FindStringSubmatch(h); m != nil {
				postal = append(postal, m[1])
			} else {
				regions = append(regions, h)
			}
		}
		if got := g.RegionHits(p.Lat, p.Lon); !reflect.DeepEqual(nonNil(got), nonNil(regions)) {
			t.Errorf("%s %v,%v: region hits %v, meshguide %v", p.Name, p.Lat, p.Lon, got, regions)
			continue
		}
		if len(postal) > 1 {
			continue
		}
		code := "8000" // a DAGI postnummer meshguide has no data for
		if len(postal) == 1 {
			code = postal[0]
		}
		r := g.Recommend(p.Lat, p.Lon, code)
		if got := names(r.Scopes)[3:]; !reflect.DeepEqual(nonNil(got), nonNil(p.Scopes)) {
			t.Errorf("%s %v,%v (%s): scopes %v, meshguide %v", p.Name, p.Lat, p.Lon, code, got, p.Scopes)
		}
		if len(r.Scopes) > g.MaxScopes() {
			t.Errorf("%v,%v: %d scopes over the firmware cap", p.Lat, p.Lon, len(r.Scopes))
		}
		compared++
	}
	t.Logf("%d points, %d compared in full", len(doc.Points), compared)
	if compared < len(doc.Points)*9/10 {
		t.Errorf("only %d of %d points compared in full", compared, len(doc.Points))
	}
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func TestMeshguideScopeUniverse(t *testing.T) {
	g := mustGuide(t)
	for _, s := range []string{"dk", "eu", "europe", "dk-fyn", "se12", "oresund", "dk5", "dk5200", "#dk-kbh"} {
		if !g.IsMeshguideScope(s) {
			t.Errorf("%s should be a meshguide scope", s)
		}
	}
	for _, s := range []string{"", "*", "dk-kb", "DK", "#DK", "se", "dk2100", "dk8000", "$private", "europa"} {
		if g.IsMeshguideScope(s) {
			t.Errorf("%s should not be a meshguide scope", s)
		}
	}
}

func TestParseList(t *testing.T) {
	cases := []struct {
		in       string
		want     []string
		wildcard bool
	}{
		{"", []string{}, false},
		{"*", []string{}, true},
		{"#dk,#eu", []string{"dk", "eu"}, false},
		{"*,#dk, #dk-aarhus ,#dk,,#DK", []string{"dk", "dk-aarhus", "DK"}, true},
	}
	for _, c := range cases {
		got, wc := ParseList(c.in)
		if !reflect.DeepEqual(nonNil(got), c.want) || wc != c.wildcard {
			t.Errorf("ParseList(%q) = %v,%v; want %v,%v", c.in, got, wc, c.want, c.wildcard)
		}
	}
}

// Load parses once; every call returns the same guide.
func TestLoadOnce(t *testing.T) {
	a, b := mustGuide(t), mustGuide(t)
	if a != b {
		t.Error("Load returned two guides")
	}
}
