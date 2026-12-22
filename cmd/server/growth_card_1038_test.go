package main

// #1038 M4 — the network-growth share card (growth_card.go): /p?growth= with
// the card as og:image, the card route, its numbers from M1's growth answer
// (foreign hidden, hidden identities left out, a short history never padded,
// the active line only from a snapshot of the month), the grammar, the
// cache and v, the budget, and the client config.

import (
	"bytes"
	"context"
	"image/png"
	"net/http"
	"net/http/httptest"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/growthcard"
)

type growthCardWorld struct {
	*growth1038
	doc *indexDoc
}

// newGrowthCardWorld is newGrowth1038 (clock 2026-12-15T12:00Z) with
// share.growth on (unless off), the card route and /p.
func newGrowthCardWorld(t *testing.T, cfg *Config, on bool) *growthCardWorld {
	t.Helper()
	if cfg == nil {
		cfg = &Config{}
	}
	cfg.Share.Growth.Enabled = on
	g := newGrowth1038(t, cfg)
	g.srv.initGrowthCards()
	doc := newIndexDoc(sharePublicDir, newOGMeta(brandPick(map[string]string{"siteName": "MeshView", "publicBaseUrl": "https://mesh.example"}), sharePublicDir, nil))
	g.router.HandleFunc("/api/analytics/growth/{month}/card.png", g.srv.handleGrowthCard).Methods("GET")
	g.srv.registerShareRoutes(g.router, doc)
	return &growthCardWorld{growth1038: g, doc: doc}
}

func (w *growthCardWorld) req(path string) *httptest.ResponseRecorder {
	w.t.Helper()
	rec := httptest.NewRecorder()
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("User-Agent", "Discordbot/2.0")
	w.router.ServeHTTP(rec, r)
	return rec
}

// seedNovember1038: the history starts in September 2026; November has two
// repeaters, a companion and a room server in Denmark, plus a foreign
// repeater (Flensburg), a blacklisted repeater and a hidden-prefix one,
// which no count may include. Snapshots on 29 and 30 November (the newest
// counts) and 14 December, with foreign and observer rows.
func seedNovember1038(w *growthCardWorld) {
	const lat, lon = 57.048, 9.919 // Aalborg
	w.node("nodes", "cc01", "R1", "repeater", lat, lon, "2026-09-03T10:00:00Z", false)
	w.node("nodes", "cc02", "R2", "repeater", lat, lon, "2026-11-02T10:00:00Z", false)
	w.node("inactive_nodes", "cc03", "R3", "repeater", lat, lon, "2026-11-20T10:00:00Z", false)
	w.node("nodes", "cc04", "C1", "companion", lat, lon, "2026-11-05T10:00:00Z", false)
	w.node("nodes", "cc05", "Room", "room_server", lat, lon, "2026-11-06T10:00:00Z", false)
	w.node("nodes", "cc06", "Flensburg", "repeater", 54.7937, 9.4470, "2026-11-07T10:00:00Z", true)
	w.node("nodes", "cc07", "Blacklisted", "repeater", lat, lon, "2026-11-08T10:00:00Z", false)
	w.node("nodes", "cc08", "zzHidden", "repeater", lat, lon, "2026-11-09T10:00:00Z", false)
	w.node("nodes", "cc09", "C2", "companion", lat, lon, "2026-12-03T10:00:00Z", false)
	w.snapshot(map[string]bool{"2026-11-29": false, "2026-11-30": false, "2026-12-14": false},
		"2026-11-29 all  repeater 0 40 1", "2026-11-29 all  companion 0 9 0",
		"2026-11-30 all  repeater 0 41 0", "2026-11-30 all  companion 0 10 0", "2026-11-30 all  room 0 2 0",
		"2026-11-30 all  repeater 1 7 0", "2026-11-30 all  observer 0 5 0",
		"2026-12-14 all  repeater 0 50 0")
}

func cfg1038M4() *Config {
	return &Config{NodeBlacklist: []string{"CC07"}, HiddenNamePrefixes: []string{"zz"}}
}

func (w *growthCardWorld) input(month, scope string) growthcard.GrowthCardInput {
	w.t.Helper()
	kind, id, err := parseGrowthScope(scope, w.srv.dagiIndex())
	if err != nil {
		w.t.Fatal(err)
	}
	in, err := w.srv.growthCardInput(context.Background(), w.srv.dagiIndex(), sharedGrowth{month: month, kind: kind, id: id}, growthNow())
	if err != nil {
		w.t.Fatalf("%s: %v", month, err)
	}
	return in
}

// The card's numbers: domestic first-heard counts per role (foreign,
// blacklisted and hidden left out), the trend from the first month, the
// active line from the month's newest snapshot day (node roles only, the
// foreign and observer rows left out).
func TestGrowthCard_Numbers1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	seedNovember1038(w)
	in := w.input("2026-11", "")
	if in.Scope != "Denmark" || in.Month != "2026-11" || in.Partial {
		t.Errorf("scope %q month %q partial %v", in.Scope, in.Month, in.Partial)
	}
	if want := (growthcard.Counts{Repeaters: 2, Companions: 1, RoomServers: 1}); in.New != want {
		t.Errorf("new %+v, want %+v (foreign, blacklisted and hidden left out)", in.New, want)
	}
	if in.Active == nil || *in.Active != (growthcard.ActiveDay{Day: "2026-11-30", Nodes: 53}) {
		t.Errorf("active %+v, want 30 Nov 41+10+2 (no foreign, no observers)", in.Active)
	}
	want := []growthcard.Bar{{Month: "2026-09", New: 1}, {Month: "2026-10", New: 0}, {Month: "2026-11", New: 4}}
	if len(in.Trend) != len(want) {
		t.Fatalf("trend %+v, want %+v", in.Trend, want)
	}
	for i := range want {
		if in.Trend[i] != want[i] {
			t.Errorf("trend %+v, want %+v", in.Trend, want)
		}
	}
	// The current month is "so far", and its trend ends at it.
	dec := w.input("2026-12", "")
	if !dec.Partial || dec.New.Companions != 1 || dec.Trend[len(dec.Trend)-1].Month != "2026-12" || dec.Active == nil || dec.Active.Day != "2026-12-14" {
		t.Errorf("December: %+v", dec)
	}
	// A month whose days have no snapshot: no active line, never a zero.
	if oct := w.input("2026-10", ""); oct.Active != nil || len(oct.Trend) != 2 {
		t.Errorf("October: active %+v, trend %+v", oct.Active, oct.Trend)
	}
}

// Foreign nodes are hidden: adding one changes neither the numbers nor v.
func TestGrowthCard_ForeignHidden1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	seedNovember1038(w)
	img := mustMeta(t, w.req("/p?growth=2026-11").Body.String(), "og:image")
	w.node("nodes", "cc10", "Malmö", "companion", 55.6050, 13.0038, "2026-11-10T10:00:00Z", false)
	w.snapshot(map[string]bool{"2026-12-14": true}) // a new generation: the answer is rebuilt
	if got := w.input("2026-11", "").New; got.Companions != 1 {
		t.Errorf("a foreign companion counted: %+v", got)
	}
	if again := mustMeta(t, w.req("/p?growth=2026-11").Body.String(), "og:image"); again != img {
		t.Errorf("v changed for a foreign node: %q → %q", img, again)
	}
	// A domestic one is a new card URL.
	w.node("nodes", "cc11", "C3", "companion", 57.048, 9.919, "2026-11-11T10:00:00Z", false)
	w.snapshot(map[string]bool{"2026-12-13": false})
	if again := mustMeta(t, w.req("/p?growth=2026-11").Body.String(), "og:image"); again == img {
		t.Error("v unchanged after a new domestic node")
	}
}

// /p?growth= carries the card: og:image with its size and alt text, the
// title and description saying the card's numbers, og:url rebuilt from
// parsed values; the card is a 1200×630 PNG, cached by v.
func TestGrowthCard_PageCarriesTheCard1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	seedNovember1038(w)
	r := w.req("/p?growth=2026-11&fbclid=x&utm_source=nl&v=abc")
	if r.Code != 200 {
		t.Fatalf("status %d", r.Code)
	}
	body := r.Body.String()
	img := mustMeta(t, body, "og:image")
	if !regexp.MustCompile(`^https://mesh\.example/api/analytics/growth/2026-11/card\.png\?v=[0-9a-f]{12}$`).MatchString(img) {
		t.Fatalf("og:image %q", img)
	}
	if mustMeta(t, body, "og:url") != "https://mesh.example/p?growth=2026-11" {
		t.Errorf("og:url %q", mustMeta(t, body, "og:url"))
	}
	if mustMeta(t, body, "og:image:width") != "1200" || mustMeta(t, body, "og:image:height") != "630" {
		t.Error("og:image dimensions")
	}
	if got := mustMeta(t, body, "og:title"); got != "Network growth in Denmark, November 2026 on MeshView" {
		t.Errorf("title %q", got)
	}
	desc := mustMeta(t, body, "og:description")
	for _, want := range []string{"4 new nodes first heard by MeshView: 2 repeaters, 1 companions, 1 room servers", "53 nodes heard on 30 Nov", "Foreign nodes not counted"} {
		if !strings.Contains(desc, want) {
			t.Errorf("description %q lacks %q", desc, want)
		}
	}
	if alt := mustMeta(t, body, "og:image:alt"); !strings.HasPrefix(alt, "Network growth in Denmark, November 2026. 4 new nodes") || !strings.Contains(alt, "September 2026 to November 2026") {
		t.Errorf("alt %q", alt)
	}
	c := w.req(strings.TrimPrefix(img, "https://mesh.example"))
	if c.Code != 200 || c.Header().Get("Content-Type") != "image/png" || c.Header().Get("X-CoreScope-Card") != "miss" {
		t.Fatalf("card %d %q %q", c.Code, c.Header().Get("Content-Type"), c.Header().Get("X-CoreScope-Card"))
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(c.Body.Bytes()))
	if err != nil || cfg.Width != 1200 || cfg.Height != 630 {
		t.Fatalf("card %dx%d %v", cfg.Width, cfg.Height, err)
	}
	if got := c.Header().Get("Cache-Control"); got != "public, max-age=600" {
		t.Errorf("Cache-Control %q", got)
	}
	if again := w.req(strings.TrimPrefix(img, "https://mesh.example")); again.Header().Get("X-CoreScope-Card") != "hit" || !bytes.Equal(again.Body.Bytes(), c.Body.Bytes()) {
		t.Errorf("second fetch %q", again.Header().Get("X-CoreScope-Card"))
	}
	// The current month says so.
	if d := mustMeta(t, w.req("/p?growth=2026-12").Body.String(), "og:description"); !strings.Contains(d, "first heard by MeshView so far") {
		t.Errorf("December description %q", d)
	}
}

// A short history: the months before it, after now and too far back are
// 404 (the plain site document on /p, no card); malformed requests 400.
func TestGrowthCard_RefusalsAndShortHistory1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	seedNovember1038(w)
	for path, want := range map[string]int{
		"/api/analytics/growth/2026-09/card.png":                              200, // the first month
		"/api/analytics/growth/2026-08/card.png":                              404, // before the history
		"/api/analytics/growth/2027-01/card.png":                              404, // after now
		"/api/analytics/growth/2016-12/card.png":                              404, // before growthMaxMonths
		"/api/analytics/growth/2026-1/card.png":                               400,
		"/api/analytics/growth/2026-13/card.png":                              400,
		"/api/analytics/growth/abcd-ef/card.png":                              400,
		"/api/analytics/growth/2026-11/card.png?x=1":                          400,
		"/api/analytics/growth/2026-11/card.png?fbclid=1":                     400, // the card takes scope and v only
		"/api/analytics/growth/2026-11/card.png?v=1&v=2":                      400,
		"/api/analytics/growth/2026-11/card.png?scope=":                       400,
		"/api/analytics/growth/2026-11/card.png?scope=bogus":                  400,
		"/api/analytics/growth/2026-11/card.png?scope=area:abc":               400,
		"/api/analytics/growth/2026-11/card.png?scope=area:9999":              404,
		"/api/analytics/growth/2026-11/card.png?scope=all":                    200,
		"/api/analytics/growth/2026-11/card.png?scope=region:1081":            200,
		"/api/analytics/growth/2026-11/card.png?v=" + strings.Repeat("a", 65): 400,
	} {
		if r := w.req(path); r.Code != want {
			t.Errorf("%s: %d, want %d", path, r.Code, want)
		} else if want != 200 && strings.Contains(r.Body.String(), "2026") {
			t.Errorf("%s: the refusal echoes the request: %q", path, r.Body.String())
		}
	}
	for path, want := range map[string]int{
		"/p?growth=2026-08":                 404,
		"/p?growth=2027-01":                 404,
		"/p?growth=2026-1":                  400,
		"/p?growth=":                        400,
		"/p?growth=2026-11&growth=2026-10":  400,
		"/p?growth=2026-11&x=1":             400,
		"/p?growth=2026-11&scope=area:9999": 404,
	} {
		r := w.req(path)
		if r.Code != want {
			t.Errorf("%s: %d, want %d", path, r.Code, want)
		}
		if strings.Contains(r.Body.String(), "/api/analytics/growth/") {
			t.Errorf("%s: a refused page names a card", path)
		}
	}
	// The card reads the Growth tab's cached answer: no month, refused or
	// not, adds an entry to the growth cache.
	w.srv.growth.mu.Lock()
	var keys []string
	for k := range w.srv.growth.responses {
		keys = append(keys, k)
	}
	w.srv.growth.mu.Unlock()
	sort.Strings(keys)
	// The keys of the tab's requests (requestPath: 731 days ending yesterday).
	if want := []string{"all||2024-12-14|2026-12-14", "region:1081||2024-12-14|2026-12-14"}; strings.Join(keys, " ") != strings.Join(want, " ") {
		t.Errorf("growth cache keys %v, want %v", keys, want)
	}
	// Two bars for the second month of history: never padded.
	if got := len(w.input("2026-10", "").Trend); got != 2 {
		t.Errorf("October trend %d bars", got)
	}
}

// The first day of a month: no day of it can have a snapshot yet; the card
// still draws, without the active line.
func TestGrowthCard_FirstOfMonth1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	seedNovember1038(w)
	// 31 December has a snapshot: it must not be January's active line.
	w.snapshot(map[string]bool{"2026-12-31": false}, "2026-12-31 all  repeater 0 60 0")
	growthNow = func() time.Time { return time.Date(2027, 1, 1, 0, 30, 0, 0, time.UTC) }
	in := w.input("2027-01", "")
	if !in.Partial || in.Active != nil || in.New.Total() != 0 || len(in.Trend) != 5 {
		t.Errorf("1 January: %+v", in)
	}
	if r := w.req("/api/analytics/growth/2027-01/card.png"); r.Code != 200 {
		t.Errorf("card %d", r.Code)
	}
}

// The scope (M3 passes an area later): the card names the area, and the
// link and card carry the scope.
func TestGrowthCard_Scope1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	seedNovember1038(w)
	if got := w.input("2026-11", "area:0851").Scope; got != "Aalborg Kommune" {
		t.Errorf("area scope %q", got)
	}
	if got := w.input("2026-11", "region:1081").Scope; got != "Region Nordjylland" {
		t.Errorf("region scope %q", got)
	}
	body := w.req("/p?growth=2026-11&scope=area:0851").Body.String()
	if got := mustMeta(t, body, "og:url"); got != "https://mesh.example/p?growth=2026-11&scope=area%3A0851" {
		t.Errorf("og:url %q", got)
	}
	img := mustMeta(t, body, "og:image")
	if !strings.Contains(img, "/api/analytics/growth/2026-11/card.png?scope=area%3A0851&v=") {
		t.Errorf("og:image %q", img)
	}
	if r := w.req(strings.TrimPrefix(img, "https://mesh.example")); r.Code != 200 {
		t.Errorf("area card %d", r.Code)
	}
	if !strings.Contains(mustMeta(t, body, "og:title"), "Aalborg Kommune, November 2026") {
		t.Errorf("title %q", mustMeta(t, body, "og:title"))
	}
}

// Off: no card (404), /p with growth is the plain site document (200), and
// the client config does not offer growth links.
func TestGrowthCard_Off1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), false)
	seedNovember1038(w)
	if r := w.req("/api/analytics/growth/2026-11/card.png"); r.Code != 404 {
		t.Errorf("card %d", r.Code)
	}
	r := w.req("/p?growth=2026-11")
	if r.Code != 200 || strings.Contains(r.Body.String(), "/api/analytics/growth/") {
		t.Errorf("/p %d", r.Code)
	}
	if sc := w.srv.shareClientConfig(); sc != nil && sc.Growth {
		t.Error("growth offered while off")
	}
}

// /api/config/client's share block offers growth links with the card look.
func TestGrowthCard_ClientConfig1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	sc := w.srv.shareClientConfig()
	if sc == nil || !sc.Growth || sc.Card == nil || sc.Nodes || sc.Areas {
		t.Fatalf("share %+v", sc)
	}
}

// v covers every drawn value: the same input is the same v, a changed
// number, scope, site or palette a different one.
func TestGrowthCard_VersionInputs1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	seedNovember1038(w)
	c := w.srv.growthCards
	g := sharedGrowth{month: "2026-11", kind: "all"}
	in := w.input("2026-11", "")
	base := c.version(g, in)
	if c.version(g, in) != base {
		t.Fatal("v is not stable")
	}
	// version reads palFP and site only; a fresh value with those (growthCards
	// holds a lock and must not be copied).
	type look struct{ palFP, site string }
	for name, mut := range map[string]func(*growthcard.GrowthCardInput, *sharedGrowth, *look){
		"count":   func(in *growthcard.GrowthCardInput, _ *sharedGrowth, _ *look) { in.New.Sensors++ },
		"active":  func(in *growthcard.GrowthCardInput, _ *sharedGrowth, _ *look) { in.Active = nil },
		"trend":   func(in *growthcard.GrowthCardInput, _ *sharedGrowth, _ *look) { in.Trend[0].New++ },
		"partial": func(in *growthcard.GrowthCardInput, _ *sharedGrowth, _ *look) { in.Partial = true },
		"scope":   func(_ *growthcard.GrowthCardInput, g *sharedGrowth, _ *look) { g.kind, g.id = "area", "0851" },
		"site":    func(_ *growthcard.GrowthCardInput, _ *sharedGrowth, c *look) { c.site = "other.example" },
		"palette": func(_ *growthcard.GrowthCardInput, _ *sharedGrowth, c *look) { c.palFP = "x" },
	} {
		in2 := in
		in2.Trend = append([]growthcard.Bar(nil), in.Trend...)
		g2, l := g, look{c.palFP, c.site}
		mut(&in2, &g2, &l)
		c2 := &growthCards{palFP: l.palFP, site: l.site}
		if c2.version(g2, in2) == base {
			t.Errorf("v ignores the %s", name)
		}
	}
}

// A miss is charged to the shared per-client budget; a cached card is not.
func TestGrowthCard_Budget1038(t *testing.T) {
	one := 1
	cfg := cfg1038M4()
	cfg.DHM.Profile.RateLimitPerMin = &one
	w := newGrowthCardWorld(t, cfg, true)
	seedNovember1038(w)
	c := w.srv.growthCards
	if c.limiter == nil || c.admit == nil {
		t.Fatal("no limiter or render slots")
	}
	renders := 0
	c.render = func(growthcard.GrowthCardInput, growthcard.Options) ([]byte, error) {
		renders++
		return []byte("png"), nil
	}
	for i, want := range []int{200, 200, 429} {
		month := "2026-11"
		if i == 2 {
			month = "2026-10"
		}
		if r := w.req("/api/analytics/growth/" + month + "/card.png"); r.Code != want {
			t.Errorf("request %d: %d, want %d", i, r.Code, want)
		}
	}
	if renders != 1 {
		t.Errorf("%d renders, want 1", renders)
	}
}

// The site line is the configured public host, never a request's.
func TestGrowthCard_SiteIsThePublicHost1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	seedNovember1038(w)
	var site string
	w.srv.growthCards.render = func(_ growthcard.GrowthCardInput, o growthcard.Options) ([]byte, error) {
		site = o.Site
		return []byte("png"), nil
	}
	req := httptest.NewRequest("GET", "/api/analytics/growth/2026-11/card.png", nil)
	req.Host = "evil.example"
	w.router.ServeHTTP(httptest.NewRecorder(), req)
	if site != "mesh.example" {
		t.Errorf("site %q", site)
	}
}

// The production router serves the card route.
func TestGrowthCard_Registered1038(t *testing.T) {
	r := mux.NewRouter()
	(&Server{cfg: &Config{}}).RegisterRoutes(r)
	var m mux.RouteMatch
	if !r.Match(httptest.NewRequest(http.MethodGet, "/api/analytics/growth/2026-11/card.png", nil), &m) || m.Route.GetName() == "x" {
		t.Fatal("card route not registered")
	}
	if tpl, _ := m.Route.GetPathTemplate(); tpl != "/api/analytics/growth/{month}/card.png" {
		t.Errorf("matched %q", tpl)
	}
}

// A month after now's or older than growthMaxMonths is refused before any
// database read: with the database gone it is still 404, never 500.
func TestGrowthCard_OutOfRangeReadsNothing1038(t *testing.T) {
	w := newGrowthCardWorld(t, cfg1038M4(), true)
	w.srv.db.conn.Close()
	for _, m := range []string{"2027-01", "2099-12", "2016-12"} {
		if r := w.req("/api/analytics/growth/" + m + "/card.png"); r.Code != 404 {
			t.Errorf("%s: %d, want 404", m, r.Code)
		}
	}
	if r := w.req("/api/analytics/growth/2026-11/card.png"); r.Code != 500 {
		t.Errorf("a month in range with the database gone: %d, want 500", r.Code)
	}
}

func TestGrowthCard_MonthMilestone1038(t *testing.T) {
	cfg := cfg1038M4()
	cfg.Growth.Events = []GrowthEvent{
		{Date: "2026-11-08", Label: "DR article"},
		{Date: "2026-11-30", Label: "Another report"},
		{Date: "2026-12-20", Label: "Later this month"},
	}
	w := newGrowthCardWorld(t, cfg, true)
	seedNovember1038(w)
	in := w.input("2026-11", "")
	if in.Milestone != "8 Nov · DR article" || !strings.Contains(growthCardAlt(in), in.Milestone) {
		t.Fatalf("first milestone in November and image alt: %q, %q", in.Milestone, growthCardAlt(in))
	}
	g := sharedGrowth{month: in.Month, kind: "all"}
	v := w.srv.growthCards.version(g, in)
	in.Milestone = "8 Nov · Corrected title"
	if v == w.srv.growthCards.version(g, in) {
		t.Fatal("changed milestone must invalidate the image URL")
	}
	for _, month := range []string{"2026-10", "2026-12"} {
		if got := w.input(month, "").Milestone; got != "" {
			t.Errorf("%s unexpected milestone %q", month, got)
		}
	}
}
