package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"sort"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1326 M3b: which areas a meshguide channel belongs to.

func testDagiIndex(t testing.TB) *dagiIndex {
	t.Helper()
	idx := dagiIndexOrNil()
	if idx == nil {
		t.Fatal("embedded DAGI asset does not load")
	}
	return idx
}

// dagiCodeByName is the code of the feature named name in layer l.
func dagiCodeByName(t testing.TB, idx *dagiIndex, l DagiLayer, name string) string {
	t.Helper()
	for _, f := range idx.layers[l].features {
		if f.area.Name == name {
			return f.area.Code
		}
	}
	t.Fatalf("no %s named %q", l, name)
	return ""
}

func kommuneNames(t testing.TB, idx *dagiIndex, codes []string) []string {
	t.Helper()
	out := make([]string, 0, len(codes))
	for _, c := range codes {
		i, ok := idx.layers[DagiKommune].byCode[c]
		if !ok {
			t.Fatalf("unknown kommune code %s", c)
		}
		out = append(out, idx.layers[DagiKommune].features[i].area.Name)
	}
	sort.Strings(out)
	return out
}

// annotatedFixture is today's list with its areas, as a file load makes it.
func annotatedFixture(t testing.TB) (*meshguideList, *dagiIndex) {
	t.Helper()
	idx := testDagiIndex(t)
	l := parseMeshguideFixture(t)
	if err := annotateMeshguideAreas(l, idx); err != nil {
		t.Fatal(err)
	}
	return l, idx
}

func fixtureArea(t testing.TB, l *meshguideList, name string) MeshguideAreas {
	t.Helper()
	for i, c := range l.Channels {
		if c.Channel == name {
			return l.Areas[i]
		}
	}
	t.Fatalf("%s not in the list", name)
	return MeshguideAreas{}
}

func TestMeshguideAreasFixture(t *testing.T) {
	l, idx := annotatedFixture(t)
	if len(l.Areas) != len(l.Channels) {
		t.Fatalf("%d areas for %d channels", len(l.Areas), len(l.Channels))
	}
	want := map[string][]string{
		// A scope polygon that covers at least half of a kommune.
		"#dk-fyn":           {"Assens", "Faaborg-Midtfyn", "Kerteminde", "Langeland", "Middelfart", "Nordfyns", "Nyborg", "Odense", "Svendborg", "Ærø"},
		"#djursland":        {"Norddjurs", "Syddjurs"},
		"#dk-fyn-svendborg": {"Langeland", "Svendborg", "Ærø"},
		// A town scope too small for half a kommune: the position decides.
		"#gilleleje":   {"Gribskov"},
		"#skanderborg": {"Skanderborg"},
		"#aalborg":     {"Aalborg"},
		// Spills over the border but is listed only in its own kommune.
		"#aarhus": {"Aarhus"},
		// A blank scope uses the position.
		"#hornslet":   {"Syddjurs"},
		"#fredericia": {"Fredericia"},
	}
	for ch, names := range want {
		a := fixtureArea(t, l, ch)
		if got := kommuneNames(t, idx, a.Kommuner); !slices.Equal(got, names) {
			t.Errorf("%s kommuner = %v, want %v", ch, got, names)
		}
		if a.National {
			t.Errorf("%s must not be national", ch)
		}
	}
	// Sizes from the plan's table.
	for ch, n := range map[string]int{"#jylland": 41, "#dk-sjaelland": 43, "#dk-kbh": 20, "#nordjylland": 12, "#oestjylland": 14} {
		if got := len(fixtureArea(t, l, ch).Kommuner); got < n-2 || got > n+2 {
			t.Errorf("%s: %d kommuner, plan measured %d", ch, got, n)
		}
	}
	// #virum-sorgenfri shares dk-nordsjaelland and adds its own kommune
	// by position.
	nord, virum := fixtureArea(t, l, "#dk-nordsjaelland"), fixtureArea(t, l, "#virum-sorgenfri")
	lyngby := dagiCodeByName(t, idx, DagiKommune, "Lyngby-Taarbæk")
	if !slices.Contains(virum.Kommuner, lyngby) || len(virum.Kommuner) < len(nord.Kommuner) {
		t.Errorf("virum %v, nordsjaelland %v", virum.Kommuner, nord.Kommuner)
	}
	// #aarhus is not in Favrskov.
	if slices.Contains(fixtureArea(t, l, "#aarhus").Kommuner, dagiCodeByName(t, idx, DagiKommune, "Favrskov")) {
		t.Error("#aarhus listed in Favrskov")
	}
	// Scope dk is national, with no kommune from its placeholder position.
	for _, ch := range []string{"#dk", "#danmark"} {
		a := fixtureArea(t, l, ch)
		if !a.National || len(a.Kommuner)+len(a.Landsdele)+len(a.Regions) != 0 {
			t.Errorf("%s = %+v, want national only", ch, a)
		}
	}
	// Region Sjælland is covered by #dk-sjaelland; a town channel covers
	// no region.
	sjl := dagiCodeByName(t, idx, DagiRegion, "Region Sjælland")
	if !slices.Contains(fixtureArea(t, l, "#dk-sjaelland").Regions, sjl) {
		t.Errorf("#dk-sjaelland regions = %v", fixtureArea(t, l, "#dk-sjaelland").Regions)
	}
	if a := fixtureArea(t, l, "#gilleleje"); len(a.Regions)+len(a.Landsdele) != 0 {
		t.Errorf("#gilleleje covers %+v", a)
	}
	if a := fixtureArea(t, l, "#dk-fyn"); len(a.Landsdele) != 1 || a.Landsdele[0] != dagiCodeByName(t, idx, DagiLandsdel, "Fyn") {
		t.Errorf("#dk-fyn landsdele = %v", a.Landsdele)
	}
}

// A scope with no polygon in the vendored meshguide copy falls back to
// the position.
func TestMeshguideAreasUnknownScope(t *testing.T) {
	idx := testDagiIndex(t)
	l, err := parseMeshguideChats([]byte(`{"chats":[` + meshguideRowJSON("#roskilde", "Roskilde", "dk-roskilde-new", 12.0803, 55.6415) + `]}`))
	if err != nil {
		t.Fatal(err)
	}
	if err := annotateMeshguideAreas(l, idx); err != nil {
		t.Fatal(err)
	}
	if got := kommuneNames(t, idx, l.Areas[0].Kommuner); !slices.Equal(got, []string{"Roskilde"}) {
		t.Fatalf("kommuner %v", got)
	}
}

func areaServer(t testing.TB) *Server {
	t.Helper()
	l, _ := annotatedFixture(t)
	return &Server{meshguide: newMeshguideServed(l), cfg: &Config{}}
}

func knownChannelsArea(t testing.TB, srv *Server, area string) ([]string, int) {
	t.Helper()
	r := mux.NewRouter()
	r.HandleFunc("/api/known-channels", srv.handleKnownChannels).Methods("GET")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/known-channels?area="+area, nil))
	if w.Code != http.StatusOK {
		return nil, w.Code
	}
	var resp KnownChannelsSnapshot
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	out := make([]string, len(resp.Entries))
	for i, e := range resp.Entries {
		out[i] = e.Channel
	}
	return out, w.Code
}

func TestMeshguideAreaFilter(t *testing.T) {
	srv := areaServer(t)
	idx := testDagiIndex(t)
	roskilde := dagiCodeByName(t, idx, DagiKommune, "Roskilde")

	got, _ := knownChannelsArea(t, srv, "kommune:"+roskilde)
	for _, want := range []string{"#dk-sjaelland", "#dk", "#danmark"} {
		if !slices.Contains(got, want) {
			t.Errorf("kommune Roskilde lacks %s: %v", want, got)
		}
	}
	if slices.Contains(got, "#dk-fyn") || slices.Contains(got, "#aarhus") {
		t.Errorf("kommune Roskilde: %v", got)
	}
	// Postnummer 4000 Roskilde gets Roskilde's rows, and those of the other
	// kommuner it has land in (DAGI: Høje-Taastrup, Lejre, Frederikssund),
	// as the plan's rule says: #dk-kbh covers Høje-Taastrup.
	pn, _ := knownChannelsArea(t, srv, "postnr:4000")
	for _, ch := range got {
		if !slices.Contains(pn, ch) {
			t.Errorf("postnr 4000 lacks Roskilde's %s: %v", ch, pn)
		}
	}
	if !slices.Contains(pn, "#dk-kbh") || slices.Contains(pn, "#dk-fyn") {
		t.Errorf("postnr 4000 = %v", pn)
	}
	// Region Sjælland: the channels that cover it, the national ones and,
	// for the card to fold, the local channels inside it.
	sjl := dagiCodeByName(t, idx, DagiRegion, "Region Sjælland")
	reg, _ := knownChannelsArea(t, srv, "dkregion:"+sjl)
	for _, want := range []string{"#dk-sjaelland", "#dk", "#dk-sjl-slagelse"} {
		if !slices.Contains(reg, want) {
			t.Errorf("region Sjælland lacks %s: %v", want, reg)
		}
	}
	if slices.Contains(reg, "#jylland") || slices.Contains(reg, "#dk-fyn") {
		t.Errorf("region Sjælland: %v", reg)
	}
	fyn := dagiCodeByName(t, idx, DagiLandsdel, "Fyn")
	if ld, _ := knownChannelsArea(t, srv, "landsdel:"+fyn); !slices.Contains(ld, "#dk-fyn-odense") || !slices.Contains(ld, "#dk-fyn") || slices.Contains(ld, "#jylland") {
		t.Errorf("landsdel Fyn: %v", ld)
	}
	// Lolland gets only the national rows.
	lolland := dagiCodeByName(t, idx, DagiKommune, "Lolland")
	if got, _ := knownChannelsArea(t, srv, "kommune:"+lolland); !slices.Equal(got, []string{"#danmark", "#dk"}) {
		t.Errorf("Lolland: %v", got)
	}
	// Malformed or unknown areas are refused.
	for _, bad := range []string{"kommune:9999", "postnr:0001", "kommune", "town:0265", "kommune:", "dkregion:" + roskilde} {
		if _, code := knownChannelsArea(t, srv, bad); code != http.StatusBadRequest {
			t.Errorf("%s: status %d", bad, code)
		}
	}
}

// With DAGI off there are no areas and ?area= is refused.
func TestMeshguideAreaDagiOff(t *testing.T) {
	off := false
	srv := areaServer(t)
	srv.cfg = &Config{Dagi: &DagiConfig{Enabled: &off}}
	if _, code := knownChannelsArea(t, srv, "kommune:0265"); code != http.StatusBadRequest {
		t.Fatalf("status %d", code)
	}
}

// The area entries are served with each row.
func TestMeshguideAreaFieldsServed(t *testing.T) {
	srv := areaServer(t)
	var resp KnownChannelsSnapshot
	if err := json.Unmarshal([]byte(getKnownChannels(t, srv, "/api/known-channels")), &resp); err != nil {
		t.Fatal(err)
	}
	for _, e := range resp.Entries {
		switch e.Channel {
		case "#dk":
			if !e.National || e.Kommuner != nil {
				t.Errorf("#dk: %+v", e)
			}
		case "#dk-fyn":
			if len(e.Kommuner) != 10 || len(e.Landsdele) != 1 || len(e.Regions) != 0 {
				t.Errorf("#dk-fyn: %+v", e)
			}
		}
	}
}

// The grid behind the coverage share is built once per process; the
// per-file step is small. Budget from the plan: under 250 ms on CI.
func TestMeshguideAreaBuildBudget(t *testing.T) {
	idx := testDagiIndex(t)
	start := time.Now()
	g, err := buildMeshguideCoverage(idx)
	grid := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	l := parseMeshguideFixture(t)
	start = time.Now()
	if err := annotateMeshguideAreasWith(l, idx, g); err != nil {
		t.Fatal(err)
	}
	perFile := time.Since(start)
	t.Logf("coverage grid: %v for %d points in a kommune; per-file annotation: %v for %d channels", grid, g.points, perFile, len(l.Channels))
	budget := 250 * time.Millisecond
	if raceBuild {
		budget *= 10
	}
	if grid+perFile > budget {
		t.Fatalf("area index build %v over %v", grid+perFile, budget)
	}
}

// A postnummer's kommuner include an inland kommune the DAGI coast rule
// misses: 2600 Glostrup lies mostly in 0161 Glostrup (dagi.go notes that no
// postnummer key has 0161 by that rule).
func TestMeshguidePostnummerKommunerGlostrup(t *testing.T) {
	idx := testDagiIndex(t)
	cov, err := meshguideCoverageFor(idx)
	if err != nil {
		t.Fatal(err)
	}
	pl := &idx.layers[DagiPostnummer]
	key, _ := pl.filterKey("2600")
	got := meshguidePostnummerKommuner(idx, cov, pl.members(key))
	if !slices.Contains(got, "0161") {
		t.Fatalf("2600 kommuner %v lack 0161 Glostrup", kommuneNames(t, idx, got))
	}
	key, _ = pl.filterKey("4000")
	if got := meshguidePostnummerKommuner(idx, cov, pl.members(key)); !slices.Contains(got, dagiCodeByName(t, idx, DagiKommune, "Roskilde")) {
		t.Fatalf("4000: %v", kommuneNames(t, idx, got))
	}
}
