package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/gorilla/mux"
)

// #1030 M1 — /p share links for DAGI areas (area_share.go): the route,
// its Open Graph tags and the handoff. Since M2 the page carries the card
// (area_card_test.go has the card and its counts); this env has no packet
// store, so no counts.

type areaShareEnv struct {
	srv    *Server
	doc    *indexDoc
	router *mux.Router
}

// newAreaShareEnv is a server with share.areas.enabled set to enabled,
// edit applied to the config, and the production route composition
// (RegisterRoutes, /p, the SPA). The /p page needs neither the DB nor the
// packet store, so the server has neither: a handler that reached for
// one would panic.
func newAreaShareEnv(t testing.TB, enabled bool, brand map[string]string, edit func(*Config)) *areaShareEnv {
	t.Helper()
	cfg := &Config{Port: 3000}
	cfg.Share.Areas.Enabled = enabled
	if edit != nil {
		edit(cfg)
	}
	srv := &Server{cfg: cfg}
	srv.initAreaCards() // as NewServer does (#1030 M2)
	doc := newIndexDoc(sharePublicDir, newOGMeta(brandPick(brand), sharePublicDir, nil))
	router := mux.NewRouter()
	srv.registerShareRoutes(router, doc)
	router.PathPrefix("/").Handler(spaHandlerDoc(sharePublicDir, http.FileServer(http.Dir(sharePublicDir)), doc))
	return &areaShareEnv{srv: srv, doc: doc, router: router}
}

func (e *areaShareEnv) get(target string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", "http://example.test"+target, nil)
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	return w
}

func (e *areaShareEnv) siteDocument(t testing.TB) string {
	t.Helper()
	w := e.get("/")
	if w.Code != 200 {
		t.Fatalf("/ status %d", w.Code)
	}
	return w.Body.String()
}

func areaDagiOff(c *Config) {
	off := false
	c.Dagi = &DagiConfig{Enabled: &off}
}

// ── Grammar ────────────────────────────────────────────────────────────────

func TestAreaShare_Parse(t *testing.T) {
	for _, c := range []struct {
		query string
		layer DagiLayer
		code  string
		ok    bool
	}{
		{"kommune=0665", DagiKommune, "0665", true},
		{"landsdel=218544", DagiLandsdel, "218544", true},
		{"dkregion=1082", DagiRegion, "1082", true},
		{"postnr=7620", DagiPostnummer, "7620", true},
		{"kommune=12345678", DagiKommune, "12345678", true},
		{"kommune=0665&v=abc&fbclid=x&utm_source=discord&gclid=y", DagiKommune, "0665", true},
		{"kommune=123456789", 0, "", false},          // 9 digits
		{"kommune=", 0, "", false},                   // empty
		{"kommune=06a5", 0, "", false},               // not a digit
		{"kommune=-665", 0, "", false},               // sign
		{"kommune=%EF%BC%90665", 0, "", false},       // a full-width digit
		{"kommune=0665&kommune=0665", 0, "", false},  // repeated
		{"kommune=0665&dkregion=1082", 0, "", false}, // two layers
		{"kommune=0665&evil=1", 0, "", false},        // unknown key
		{"kommune=0665&region=1082", 0, "", false},   // region is the IATA filter
		{"region=1082", 0, "", false},
		{"kommune=0665&profile=a,b", 0, "", false},
		{"kommune=0665&v=1&v=2", 0, "", false},
		{"kommune=0665&v=" + strings.Repeat("a", 65), 0, "", false},
		{"v=abc", 0, "", false}, // no layer
	} {
		t.Run(c.query, func(t *testing.T) {
			q, err := url.ParseQuery(c.query)
			if err != nil {
				t.Fatal(err)
			}
			a, ok := parseSharedArea(q)
			if ok != c.ok {
				t.Fatalf("ok %v, want %v", ok, c.ok)
			}
			if ok && (a.layer != c.layer || a.code != c.code) {
				t.Fatalf("got %v %q, want %v %q", a.layer, a.code, c.layer, c.code)
			}
		})
	}
}

// ── The page ───────────────────────────────────────────────────────────────

func TestAreaShare_EachLayer(t *testing.T) {
	e := newAreaShareEnv(t, true, map[string]string{"siteName": "MeshView"}, nil)
	for _, c := range []struct {
		query, title, url, desc string
	}{
		{"kommune=0665", "Lemvig Kommune on MeshView", "/p?kommune=0665", "Kommune in Region Midtjylland, Denmark"},
		{"kommune=0101", "Københavns Kommune on MeshView", "/p?kommune=0101", "Kommune in Region Hovedstaden, Denmark"},
		{"kommune=0400", "Bornholms Regionskommune on MeshView", "/p?kommune=0400", "Kommune in Region Hovedstaden, Denmark"},
		{"kommune=0411", "Christiansø on MeshView", "/p?kommune=0411", "Outside the kommune division, Denmark"},
		{"landsdel=218540", "Landsdel Fyn on MeshView", "/p?landsdel=218540", "Landsdel of Denmark"},
		{"dkregion=1082", "Region Midtjylland on MeshView", "/p?dkregion=1082", "Region of Denmark"},
		// #1030 M4: postnumre, clipped to land (#1032). A street-postcode
		// member is the group, by its filter key and its code range.
		{"postnr=7620", "7620 Lemvig on MeshView", "/p?postnr=7620", "Postnummer in Denmark"},
		{"postnr=1051", "1050–1473 København K on MeshView", "/p?postnr=1050", "Postnummer group in Denmark"},
	} {
		t.Run(c.query, func(t *testing.T) {
			w := e.get("/p?" + c.query)
			if w.Code != 200 {
				t.Fatalf("status %d", w.Code)
			}
			if cc := w.Header().Get("Cache-Control"); cc != "no-cache, no-store, must-revalidate" {
				t.Errorf("Cache-Control %q", cc)
			}
			if ct := w.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
				t.Errorf("Content-Type %q", ct)
			}
			body := w.Body.String()
			if got := titleOf(t, body); got != c.title {
				t.Errorf("<title> %q, want %q", got, c.title)
			}
			if got := mustMeta(t, body, "og:title"); got != c.title {
				t.Errorf("og:title %q, want %q", got, c.title)
			}
			if got := mustMeta(t, body, "og:url"); got != "http://example.test"+c.url {
				t.Errorf("og:url %q", got)
			}
			if got := mustMeta(t, body, "og:site_name"); got != "MeshView" {
				t.Errorf("og:site_name %q", got)
			}
			desc := mustMeta(t, body, "og:description")
			if !strings.HasPrefix(desc, c.desc+" · ") {
				t.Errorf("description %q, want it to start with %q", desc, c.desc)
			}
			// The DAGI credit, as the map shows it (CC BY 4.0).
			if !strings.HasSuffix(desc, dagiIndexOrNil().credit) {
				t.Errorf("description %q has no DAGI credit", desc)
			}
			// No counts in M1: the description carries no digit except
			// the credit's (and a Region's or Landsdel's name has none).
			if strings.ContainsAny(strings.TrimSuffix(desc, dagiIndexOrNil().credit), "0123456789") {
				t.Errorf("description %q has a number before the credit", desc)
			}
			if _, ok := metaContent(body, "robots"); !ok {
				t.Error("no robots noindex")
			}
			// #1030 M2: the area's card, 1200×630, with alt text naming
			// the area and the credit (no counts without a store).
			layer, code, _ := strings.Cut(strings.TrimPrefix(c.url, "/p?"), "=")
			if asset, ok := map[string]string{"dkregion": "region", "postnr": "postnummer"}[layer]; ok {
				layer = asset
			}
			if img := mustMeta(t, body, "og:image"); !regexp.MustCompile(`^http://example\.test/api/dagi/` + layer + `/` + code + `/card\.png\?v=[0-9a-f]{12}$`).MatchString(img) {
				t.Errorf("og:image %q is not the area card", img)
			}
			if mustMeta(t, body, "og:image:width") != "1200" || mustMeta(t, body, "og:image:height") != "630" {
				t.Error("og:image dimensions")
			}
			if alt := mustMeta(t, body, "og:image:alt"); !strings.HasPrefix(alt, "Map of ") || !strings.Contains(alt, "Klimadatastyrelsen") {
				t.Errorf("og:image:alt %q", alt)
			}
			for _, k := range []string{"og:description", "twitter:description"} {
				if d := mustMeta(t, body, k); utf8.RuneCountInString(d) > ogDescriptionMaxRunes {
					t.Errorf("%s over %d runes", k, ogDescriptionMaxRunes)
				}
			}
		})
	}
}

// The title uses the configured site name, never a hardcoded one.
func TestAreaShare_SiteNameFromBranding(t *testing.T) {
	e := newAreaShareEnv(t, true, map[string]string{"siteName": `Mesh & "Co"`}, nil)
	body := e.get("/p?kommune=0665").Body.String()
	if got := titleOf(t, body); got != `Lemvig Kommune on Mesh & "Co"` {
		t.Fatalf("title %q", got)
	}
	if strings.Contains(body, "&amp;amp;") {
		t.Fatal("the site name is escaped twice")
	}
	def := newAreaShareEnv(t, true, nil, nil)
	if got := titleOf(t, def.get("/p?kommune=0665").Body.String()); got != "Lemvig Kommune on "+ogDefaultSiteName {
		t.Fatalf("default title %q", got)
	}
}

// og:url is rebuilt from the parsed values: tracking keys, v and the
// spelling of the request never reach it, and every accepted spelling of
// one area is the same document.
func TestAreaShare_OGURLIsCanonical(t *testing.T) {
	e := newAreaShareEnv(t, true, nil, nil)
	plain := e.get("/p?kommune=0665").Body.String()
	for _, q := range []string{
		"kommune=0665&v=abc",
		"fbclid=x&kommune=0665&utm_campaign=%3Cscript%3E",
		"kommune=0665&igshid=1&mc_eid=2&msclkid=3&dclid=4&gclid=5",
	} {
		w := e.get("/p?" + q)
		if w.Code != 200 {
			t.Fatalf("%s: status %d", q, w.Code)
		}
		if w.Body.String() != plain {
			t.Errorf("%s: the document differs from the plain link's: something was echoed", q)
		}
	}
	if got := mustMeta(t, plain, "og:url"); got != "http://example.test/p?kommune=0665" {
		t.Fatalf("og:url %q", got)
	}
	// With branding.publicBaseUrl the origin is the configured one, never
	// the request's Host.
	pub := newAreaShareEnv(t, true, map[string]string{"publicBaseUrl": "https://meshview.example/"}, nil)
	if got := mustMeta(t, pub.get("/p?dkregion=1082").Body.String(), "og:url"); got != "https://meshview.example/p?dkregion=1082" {
		t.Fatalf("og:url with publicBaseUrl %q", got)
	}
}

// Refused requests: the plain site document with the error status,
// nothing from the request echoed.
func TestAreaShare_Refused(t *testing.T) {
	e := newAreaShareEnv(t, true, nil, nil)
	site := e.siteDocument(t)
	for _, c := range []struct {
		query string
		code  int
	}{
		{"kommune=06a5", 400},
		{"kommune=%3Cscript%3Ealert(1)%3C%2Fscript%3E", 400},
		{"kommune=123456789", 400},
		{"kommune=0665&kommune=0101", 400},
		{"kommune=0665&landsdel=218540", 400},
		{"kommune=0665&evil=%3Cb%3E", 400},
		{"kommune=0665&region=1082", 400},
		{"kommune=0665&profile=" + shareKeyA + "," + shareKeyB, 400},
		{"kommune=9999", 404},
		{"kommune=0", 404},
		{"landsdel=999999", 404},
		{"dkregion=1099", 404},
		{"dkregion=0665", 404}, // a kommune code is no region
		{"kommune=1082", 404},  // and a region code no kommune
		// #1030 M4: postnummer is previewed; an unknown one is a 404.
		{"postnr=9999", 404},
		{"postnr=0", 404},
		{"postnr=0665", 404}, // a kommune code is no postnummer
		{"postnr=7620&kommune=0665", 400},
	} {
		w := e.get("/p?" + c.query)
		if w.Code != c.code {
			t.Errorf("%s: status %d, want %d", c.query, w.Code, c.code)
		}
		if w.Body.String() != site {
			t.Errorf("%s: not the plain site document", c.query)
		}
	}
}

// Off, an area link is the plain site document with 200 — junk too — and
// the handoff script still opens the map with the area.
func TestAreaShare_Off(t *testing.T) {
	if (&Config{}).Share.Areas.Enabled {
		t.Fatal("share.areas.enabled defaults on")
	}
	for name, e := range map[string]*areaShareEnv{
		"share.areas off": newAreaShareEnv(t, false, nil, nil),
		"dagi off":        newAreaShareEnv(t, true, nil, areaDagiOff),
	} {
		site := e.siteDocument(t)
		for _, q := range []string{"kommune=0665", "dkregion=1082", "kommune=06a5", "kommune=9999&evil=1"} {
			w := e.get("/p?" + q)
			if w.Code != 200 || w.Body.String() != site {
				t.Errorf("%s, %s: status %d, plain site document %t", name, q, w.Code, w.Body.String() == site)
			}
		}
		if e.srv.shareClientConfig() != nil {
			t.Errorf("%s: /api/config/client offers a share block", name)
		}
	}
}

// share.areas.enabled is read from its canonical key only.
func TestAreaShare_ConfigKey(t *testing.T) {
	for doc, want := range map[string]bool{
		`{"share":{"areas":{"enabled":true}}}`:  true,
		`{"share":{"areas":{"enabled":false}}}`: false,
		`{"share":{"Areas":{"enabled":true}}}`:  false,
		`{"share":{"areas":{"Enabled":true}}}`:  false,
		`{}`:                                    false,
	} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(doc), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(dir)
		if err != nil {
			t.Fatal(err)
		}
		if cfg.Share.Areas.Enabled != want {
			t.Errorf("%s: enabled %v, want %v", doc, cfg.Share.Areas.Enabled, want)
		}
	}
}

// /api/config/client's share block says whether area links preview, so
// the customizer's hint can name them.
func TestAreaShare_ClientConfig(t *testing.T) {
	sc := newAreaShareEnv(t, true, nil, nil).srv.shareClientConfig()
	if sc == nil || !sc.Areas || sc.Nodes || sc.Packets {
		t.Fatalf("areas only: %+v", sc)
	}
	raw, err := json.Marshal(sc)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"areas":true`) {
		t.Fatalf("share block %s", raw)
	}
	// Nodes on, areas off: the block as before, without areas.
	e := newNodeShareEnv(t, true, nil)
	raw, _ = json.Marshal(e.srv.shareClientConfig())
	if strings.Contains(string(raw), `"areas"`) {
		t.Fatalf("areas off but named: %s", raw)
	}
	e.srv.cfg.Share.Areas.Enabled = true
	if sc := e.srv.shareClientConfig(); sc == nil || !sc.Nodes || !sc.Areas {
		t.Fatalf("nodes and areas: %+v", sc)
	}
}

// Every value the page shows goes through ogText: a hostile name in the
// asset (or the site name) is escaped, stripped of controls and clipped.
func TestAreaShare_EveryValueThroughOGText(t *testing.T) {
	idx := dagiIndexOrNil()
	pg, ok := areaSharePage(idx, sharedArea{DagiKommune, "0665"}, `<script>"x"</script>`+strings.Repeat("é", 200))
	if !ok {
		t.Fatal("0665 not found")
	}
	if !strings.Contains(pg.Title, "<script>") {
		t.Fatal("test setup: the page should carry the raw site name; escaping is renderProfile's")
	}
	o := newOGMeta(nil, sharePublicDir, nil)
	raw, err := os.ReadFile(filepath.Join(sharePublicDir, "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	out := string(o.renderProfile(string(raw), httptest.NewRequest("GET", "http://example.test/p", nil), pg))
	if strings.Contains(out, `<script>"x"`) {
		t.Fatal("the title reached the document unescaped")
	}
	title := titleOf(t, out)
	if utf8.RuneCountInString(title) > ogTitleMaxRunes || !strings.HasSuffix(title, "…") {
		t.Fatalf("title not clipped: %d runes", utf8.RuneCountInString(title))
	}
	if strings.ContainsAny(title, "<>") {
		t.Fatalf("title keeps angle brackets: %q", title)
	}
}

// A refused request never echoes its value: the body is byte-identical to
// the site document (pinned in Refused); here the hostile value is also
// absent from the headers.
func TestAreaShare_NothingEchoedInHeaders(t *testing.T) {
	e := newAreaShareEnv(t, true, nil, nil)
	w := e.get("/p?kommune=%3Cscript%3E&x=evil-marker")
	for k, vs := range w.Header() {
		for _, v := range vs {
			if strings.Contains(v, "script") || strings.Contains(v, "evil-marker") {
				t.Fatalf("header %s echoes the request: %q", k, v)
			}
		}
	}
}

// HEAD works, and /p/?kommune= is a 301 to /p with the query kept.
func TestAreaShare_HeadAndSlash(t *testing.T) {
	e := newAreaShareEnv(t, true, nil, nil)
	w := e.get("/p/?kommune=0665")
	if w.Code != http.StatusMovedPermanently || w.Header().Get("Location") != "/p?kommune=0665" {
		t.Fatalf("/p/: %d → %q", w.Code, w.Header().Get("Location"))
	}
	hw := httptest.NewRecorder()
	e.router.ServeHTTP(hw, httptest.NewRequest("HEAD", "http://example.test/p?kommune=0665", nil))
	if hw.Code != 200 || !strings.HasPrefix(hw.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("HEAD: %d %q", hw.Code, hw.Header().Get("Content-Type"))
	}
}

// The other /p types are unchanged by the area branch: a node or packet
// key still wins, and a profile link with sharing off is still the site.
func TestAreaShare_DispatchOrder(t *testing.T) {
	e := newAreaShareEnv(t, true, nil, nil)
	site := e.siteDocument(t)
	// Node and packet sharing are off on this env: their branches answer
	// with the plain site and 200, before the area branch could refuse
	// the mixed query.
	for _, q := range []string{"node=" + nsRepeater + "&kommune=0665", "packet=0123456789abcdef&kommune=0665"} {
		if w := e.get("/p?" + q); w.Code != 200 || w.Body.String() != site {
			t.Errorf("%s: %d", q, w.Code)
		}
	}
	// No terrain profiler: a profile link is the plain site, as before.
	if w := e.get(shareQ(shareKeyA, shareKeyB)); w.Code != 200 || w.Body.String() != site {
		t.Errorf("profile link: %d", w.Code)
	}
}

// ── Perf proof ─────────────────────────────────────────────────────────────

// The page is one map lookup in the layer's code index plus the
// document's one Replacer pass: the cost is the same for the 5-feature
// region layer and the 99-feature kommune layer, and nothing reads the DB
// or the store (the env has neither).
func BenchmarkShareArea(b *testing.B) {
	e := newAreaShareEnv(b, true, nil, nil)
	// "/" is the plain site document on the same env, for scale.
	for _, target := range []string{"/p?kommune=0665", "/p?dkregion=1082", "/p?landsdel=218540", "/p?kommune=9999", "/"} {
		b.Run(target, func(b *testing.B) {
			req := httptest.NewRequest("GET", "http://example.test"+target, nil)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				w := httptest.NewRecorder()
				e.router.ServeHTTP(w, req)
			}
		})
	}
}

// BenchmarkAreaSharePage is the page text alone, without the document.
func BenchmarkAreaSharePage(b *testing.B) {
	idx := dagiIndexOrNil()
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if _, ok := areaSharePage(idx, sharedArea{DagiKommune, "0665"}, "MeshView"); !ok {
			b.Fatal("not found")
		}
	}
}

// The lookup is the layer's code index, not a scan of its features: in
// an index whose byCode points past a decoy with the same code, the page
// names the indexed feature.
func TestAreaShare_LookupIsTheCodeIndex(t *testing.T) {
	real := dagiIndexOrNil()
	lemvig := real.layers[DagiKommune].features[real.layers[DagiKommune].byCode["0665"]]
	decoy := lemvig
	decoy.area.Name = "Decoy"
	idx := *real
	idx.layers[DagiKommune] = dagiLayerIndex{features: []dagiFeature{decoy, lemvig}, byCode: map[string]int32{"0665": 1}}
	pg, ok := areaSharePage(&idx, sharedArea{DagiKommune, "0665"}, "MeshView")
	if !ok || pg.Title != "Lemvig Kommune on MeshView" {
		t.Fatalf("page %+v, %v: not the indexed feature", pg, ok)
	}
}
