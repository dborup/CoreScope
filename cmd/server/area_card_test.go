package main

// #1030 M2 — the DAGI area share card: GET /api/dagi/{layer}/{code}/card.png
// (internal/areacard) and its og:image on /p (area_card.go), with the
// counts from the published #1002 area snapshot.

import (
	"bytes"
	"image/png"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/dhm"
)

// cardWorld is the #1002 world (seeded nodes, observers, a store) with
// share.areas on, the production routes, /p, and the DAGI recomputer
// running, so the published snapshot exists.
type cardWorld struct {
	*world1002
	doc  *indexDoc
	stop func()
}

func newCardWorld(t *testing.T, cfg *Config, recompute bool) *cardWorld {
	t.Helper()
	cfg.Share.Areas.Enabled = true
	w := newWorld1002(t, cfg)
	w.srv.initAreaCards()
	doc := newIndexDoc(sharePublicDir, newOGMeta(brandPick(map[string]string{"siteName": "MeshView", "publicBaseUrl": "https://mesh.example"}), sharePublicDir, nil))
	router := mux.NewRouter()
	w.srv.RegisterRoutes(router)
	w.srv.registerShareRoutes(router, doc)
	router.PathPrefix("/").Handler(spaHandlerDoc(sharePublicDir, http.FileServer(http.Dir(sharePublicDir)), doc))
	w.router = router
	cw := &cardWorld{world1002: w, doc: doc, stop: func() {}}
	if recompute {
		cw.stop = w.store.StartAnalyticsRecomputers(time.Hour)
		t.Cleanup(cw.stop)
	}
	return cw
}

// recompute publishes a new #1002 pass, as the analytics cycle does.
func (w *cardWorld) recompute() {
	w.store.recomputer(&w.store.recompDagiAreas).RecomputeNow()
}

// cfg1030 is cfg1002 plus roster observers: one whose roster name is
// hidden (it must not count) and the observer-blacklisted one (which the
// roster leaves out).
func cfg1030() *Config { return cfg1002() }

func seedRoster1030(t *testing.T, w *cardWorld) {
	t.Helper()
	db := w.srv.db
	now := w.now.Format(time.RFC3339)
	// Last reported ten days ago: listed, but no observer credit, so the
	// stale repeater stays degraded.
	mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'zzHidden roster', 'AAR', ?, '2026-01-01T00:00:00Z')`, pk1002(n1002AarStale), w.now.Add(-240*time.Hour).Format(time.RFC3339))
	mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'Black obs', 'AAR', ?, '2026-01-01T00:00:00Z')`, pk1002(n1002Black), now)
	mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'Obs black', 'AAR', ?, '2026-01-01T00:00:00Z')`, pk1002(n1002ObsBlack), now)
}

// Per role, active of total; observers: active = an observation in the
// last 24 h (#1002), total = that plus every listed, visible observer in
// the area. Hidden identities are in no count.
func TestAreaCard_CountsFromTheSnapshot(t *testing.T) {
	w := newCardWorld(t, cfg1030(), true)
	seedRoster1030(t, w)
	both := []obs1002{obsNamed(n1002AarC), obsNamed(n1002AarN)}
	w.addTx(30*time.Minute, 2, both, n1002AarC)
	// Heard by the blacklisted and the hidden-prefix nodes: they attribute
	// nothing, and are no observer of Aarhus.
	w.addTx(20*time.Minute, 2, []obs1002{obsNamed(n1002Black), obsNamed(n1002Prefix)})
	w.recompute()
	st := w.store.publishedDagiAreaStats()
	if st == nil {
		t.Fatal("no published snapshot")
	}
	got, ok := st.cardCounts(DagiKommune, "0751")
	if !ok {
		t.Fatal("no counts for 0751")
	}
	want := areacard.Counts{
		// C, N, the credited quiet one and the observer-blacklisted one
		// are active; the stale one is degraded. Black and zzHidden are
		// left out.
		Repeaters:   areacard.Count{Active: 4, Total: 5},
		Companions:  areacard.Count{Active: 1, Total: 1},
		RoomServers: areacard.Count{Active: 1, Total: 1},
		// Active: C and N heard something. Total adds the quiet one, a
		// listed observer (upper-case roster ID). Not the stale one (its
		// roster name is hidden), not Black (node blacklist), not the
		// observer-blacklisted one (not listed).
		Observers: areacard.Count{Active: 2, Total: 3},
	}
	if got != want {
		t.Errorf("Aarhus counts %+v, want %+v", got, want)
	}
	fr, _ := st.cardCounts(DagiKommune, "0147")
	if fr.Sensors != (areacard.Count{Active: 1, Total: 1}) {
		t.Errorf("Frederiksberg sensors %+v", fr.Sensors)
	}
	if _, ok := st.cardCounts(DagiKommune, "9999"); ok {
		t.Error("counts for an unknown code")
	}
}

// The share reads the published snapshot only: no recomputer, nothing; a
// snapshot older than the current blacklist or hidden-prefix generation,
// nothing (its counts could include a newly hidden node) and no pass is
// started for it, whatever the request rate.
func TestAreaCard_PublishedSnapshotNeverRecomputes(t *testing.T) {
	w := newCardWorld(t, cfg1030(), false)
	if st := w.store.publishedDagiAreaStats(); st != nil {
		t.Fatal("a snapshot without a recomputer")
	}
	w2 := newCardWorld(t, cfg1030(), true)
	rc := w2.store.recomputer(&w2.store.recompDagiAreas)
	if w2.store.publishedDagiAreaStats() == nil {
		t.Fatal("no published snapshot")
	}
	var passes atomic.Int64
	inner := rc.compute
	rc.compute = func() interface{} { passes.Add(1); return inner() }
	w2.store.config.SetNodeBlacklist(append(w2.store.config.NodeBlacklist, pk1002(n1002AarN)))
	for i := 0; i < 20; i++ {
		if st := w2.store.publishedDagiAreaStats(); st != nil {
			t.Fatal("a snapshot of an older blacklist generation was served")
		}
		if r := w2.get("/p?kommune=0751"); r.Code != 200 {
			t.Fatalf("/p %d", r.Code)
		}
		if r := w2.get("/api/dagi/kommune/0751/card.png"); r.Code != 200 {
			t.Fatalf("card %d", r.Code)
		}
	}
	time.Sleep(20 * time.Millisecond)
	if n := passes.Load(); n != 0 {
		t.Errorf("%d passes started by share requests", n)
	}
}

// /p carries the card: og:image with its v, 1200×630, alt text with the
// counts, and the counts in the description, worded as the card draws
// them.
func TestAreaCard_PageCarriesTheCard(t *testing.T) {
	w := newCardWorld(t, cfg1030(), true)
	seedRoster1030(t, w)
	w.addTx(30*time.Minute, 2, []obs1002{obsNamed(n1002AarC), obsNamed(n1002AarN)})
	w.recompute()
	r := w.get("/p?kommune=0751")
	if r.Code != 200 {
		t.Fatalf("status %d", r.Code)
	}
	body := r.Body.String()
	img := mustMeta(t, body, "og:image")
	m := regexp.MustCompile(`^https://mesh\.example/api/dagi/kommune/0751/card\.png\?v=([0-9a-f]{12})$`).FindStringSubmatch(img)
	if m == nil {
		t.Fatalf("og:image %q", img)
	}
	if mustMeta(t, body, "og:image:width") != "1200" || mustMeta(t, body, "og:image:height") != "630" {
		t.Error("og:image dimensions")
	}
	desc := mustMeta(t, body, "og:description")
	for _, want := range []string{"Kommune in Region Midtjylland, Denmark", "Active / total: 4 / 5 repeaters, 1 / 1 companions, 1 / 1 room servers, 2 / 3 observers (24 h)"} {
		if !strings.Contains(desc, want) {
			t.Errorf("description %q lacks %q", desc, want)
		}
	}
	alt := mustMeta(t, body, "og:image:alt")
	if !strings.HasPrefix(alt, "Map of Aarhus Kommune. Active / total: 4 / 5 repeaters") || !strings.Contains(alt, "Klimadatastyrelsen") {
		t.Errorf("alt %q", alt)
	}
	// The card at that URL renders: a 1200×630 PNG.
	c := w.get(strings.TrimPrefix(img, "https://mesh.example"))
	if c.Code != 200 || c.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("card %d %q", c.Code, c.Header().Get("Content-Type"))
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(c.Body.Bytes()))
	if err != nil || cfg.Width != 1200 || cfg.Height != 630 {
		t.Fatalf("card %dx%d %v", cfg.Width, cfg.Height, err)
	}
	if got := c.Header().Get("Cache-Control"); got != "public, max-age=600" {
		t.Errorf("Cache-Control %q", got)
	}
	// Each previewed layer has a card.
	for _, q := range []string{"landsdel=218546", "dkregion=1082"} {
		img := mustMeta(t, w.get("/p?"+q).Body.String(), "og:image")
		if !strings.Contains(img, "/card.png?v=") {
			t.Errorf("%s: og:image %q", q, img)
		}
		if c := w.get(strings.TrimPrefix(img, "https://mesh.example")); c.Code != 200 {
			t.Errorf("%s card %d", q, c.Code)
		}
	}
}

// Without a published snapshot the card and the page drop the counts
// (the node card's rule) but keep the card.
func TestAreaCard_NoSnapshotNoCounts(t *testing.T) {
	w := newCardWorld(t, cfg1030(), false)
	body := w.get("/p?kommune=0751").Body.String()
	if img := mustMeta(t, body, "og:image"); !strings.Contains(img, "/api/dagi/kommune/0751/card.png?v=") {
		t.Fatalf("og:image %q", img)
	}
	if desc := mustMeta(t, body, "og:description"); strings.Contains(desc, "Active") || !strings.Contains(desc, areaShareMapClause) {
		t.Errorf("description %q", desc)
	}
	var drawn *areacard.Counts
	w.srv.areaCards.render = func(in areacard.AreaCardInput, o areacard.Options) ([]byte, error) {
		drawn = in.Counts
		return areacard.Render(in, o)
	}
	if c := w.get("/api/dagi/kommune/0751/card.png"); c.Code != 200 || drawn != nil {
		t.Errorf("card %d, counts %+v", c.Code, drawn)
	}
}

// v changes exactly when a drawn value changes: a new observer in the
// area moves it, a pass with the same counts does not.
func TestAreaCard_CacheBustOnCountChange(t *testing.T) {
	w := newCardWorld(t, cfg1030(), true)
	w.recompute()
	v := func() string {
		return mustMeta(t, w.get("/p?kommune=0751").Body.String(), "og:image")
	}
	v0 := v()
	w.recompute()
	if v1 := v(); v1 != v0 {
		t.Errorf("v moved without a count change: %s → %s", v0, v1)
	}
	w.addTx(10*time.Minute, 1, []obs1002{obsNamed(n1002AarC)})
	w.recompute()
	v2 := v()
	if v2 == v0 {
		t.Fatalf("v did not move when an observer became active: %s", v2)
	}
	// The cache is keyed by v: the new card is a miss, then a hit.
	path := strings.TrimPrefix(v2, "https://mesh.example")
	if c := w.get(path); c.Header().Get("X-CoreScope-Card") != "miss" {
		t.Errorf("first fetch %q", c.Header().Get("X-CoreScope-Card"))
	}
	if c := w.get(path); c.Header().Get("X-CoreScope-Card") != "hit" {
		t.Errorf("second fetch %q", c.Header().Get("X-CoreScope-Card"))
	}
}

// v covers the renderer, the palette, the site, the basemap, the area and
// every count.
func TestAreaCard_VersionInputs(t *testing.T) {
	mk := func(site, pal, base string) *areaCards { return &areaCards{site: site, palFP: pal, baseFP: base} }
	in := func() areacard.AreaCardInput {
		return areacard.AreaCardInput{Layer: "Kommune", Name: "Lemvig Kommune", Kind: "k", Credit: "c",
			Counts: &areacard.Counts{Repeaters: areacard.Count{Active: 1, Total: 2}}}
	}
	c := mk("mesh.example", "p", "b")
	base := c.version(DagiKommune, "0665", in())
	if base != c.version(DagiKommune, "0665", in()) {
		t.Fatal("v is not stable")
	}
	for name, mut := range map[string]func(*areacard.AreaCardInput){
		"active":   func(i *areacard.AreaCardInput) { i.Counts.Repeaters.Active = 2 },
		"total":    func(i *areacard.AreaCardInput) { i.Counts.Repeaters.Total = 3 },
		"observer": func(i *areacard.AreaCardInput) { i.Counts.Observers.Active = 1 },
		"sensor":   func(i *areacard.AreaCardInput) { i.Counts.Sensors.Total = 1 },
		"room":     func(i *areacard.AreaCardInput) { i.Counts.RoomServers.Total = 1 },
		"comp":     func(i *areacard.AreaCardInput) { i.Counts.Companions.Active = 1 },
		"nil":      func(i *areacard.AreaCardInput) { i.Counts = nil },
		"name":     func(i *areacard.AreaCardInput) { i.Name = "x" },
		"kind":     func(i *areacard.AreaCardInput) { i.Kind = "x" },
		"credit":   func(i *areacard.AreaCardInput) { i.Credit = "x" },
	} {
		i := in()
		mut(&i)
		if c.version(DagiKommune, "0665", i) == base {
			t.Errorf("%s: v unchanged", name)
		}
	}
	for name, o := range map[string]*areaCards{"site": mk("other.example", "p", "b"), "palette": mk("mesh.example", "x", "b"), "basemap": mk("mesh.example", "p", "x")} {
		if o.version(DagiKommune, "0665", in()) == base {
			t.Errorf("%s: v unchanged", name)
		}
	}
	if c.version(DagiRegion, "0665", in()) == base || c.version(DagiKommune, "0666", in()) == base {
		t.Error("v ignores the area")
	}
	// Rings are not hashed (the asset is fixed per process; the basemap
	// fingerprint and the code cover it), so passing them changes nothing.
	i := in()
	i.Rings = []areacard.Ring{{{Lon: 1}}}
	if c.version(DagiKommune, "0665", i) != base {
		t.Error("v depends on the ring slice")
	}
}

// The card route's grammar: the layer by its asset name, the code as the
// filter key, v only. Unknown codes and the feature off
// are 404; nothing from the request is echoed.
func TestAreaCard_RouteRefusals(t *testing.T) {
	w := newCardWorld(t, cfg1030(), false)
	for path, code := range map[string]int{
		"/api/dagi/kommune/0665/card.png":            200,
		"/api/dagi/kommune/0665/card.png?v=abc":      200,
		"/api/dagi/landsdel/218540/card.png":         200,
		"/api/dagi/region/1082/card.png":             200,
		"/api/dagi/kommune/9999/card.png":            404,
		"/api/dagi/postnummer/7620/card.png":         200, // #1030 M4
		"/api/dagi/postnummer/1051/card.png":         200, // a group member
		"/api/dagi/postnummer/9999/card.png":         404,
		"/api/dagi/dkregion/1082/card.png":           404,
		"/api/dagi/nope/1082/card.png":               404,
		"/api/dagi/kommune/06a5/card.png":            400,
		"/api/dagi/kommune/123456789/card.png":       400,
		"/api/dagi/kommune/0665/card.png?x=1":        400,
		"/api/dagi/kommune/0665/card.png?v=1&v=2":    400,
		"/api/dagi/kommune/0665/card.png?fbclid=abc": 400,
	} {
		r := w.get(path)
		if r.Code != code {
			t.Errorf("%s: %d, want %d", path, r.Code, code)
		}
		if r.Code != 200 && (strings.Contains(r.Body.String(), "0665") || strings.Contains(r.Body.String(), "nope")) {
			t.Errorf("%s: refusal echoes the request: %q", path, r.Body.String())
		}
	}
	// Off: 404, and /p is the plain document.
	w.srv.cfg.Share.Areas.Enabled = false
	w.srv.initAreaCards()
	if r := w.get("/api/dagi/kommune/0665/card.png"); r.Code != 404 {
		t.Errorf("off: %d", r.Code)
	}
}

// Invalid codes still get the plain site document on /p, with no card.
func TestAreaCard_InvalidCodesPlainDocument(t *testing.T) {
	w := newCardWorld(t, cfg1030(), true)
	site := w.get("/").Body.String()
	for q, code := range map[string]int{"kommune=9999": 404, "kommune=06a5": 400, "postnr=9999": 404, "kommune=0665&x=1": 400} {
		r := w.get("/p?" + q)
		if r.Code != code {
			t.Errorf("%s: %d, want %d", q, r.Code, code)
		}
		if r.Body.String() != site {
			t.Errorf("%s: not the plain site document", q)
		}
		if strings.Contains(r.Body.String(), "card.png") {
			t.Errorf("%s: a card on a refused page", q)
		}
	}
}

// The card and the page touch neither the DB nor the packet store's lock:
// both complete while another goroutine holds the store's write lock.
func TestAreaCard_NoStoreLock(t *testing.T) {
	w := newCardWorld(t, cfg1030(), true)
	w.store.mu.Lock()
	done := make(chan [2]int, 1)
	go func() {
		done <- [2]int{w.get("/p?kommune=0751").Code, w.get("/api/dagi/region/1082/card.png").Code}
	}()
	select {
	case got := <-done:
		w.store.mu.Unlock()
		if got != [2]int{200, 200} {
			t.Errorf("codes %v", got)
		}
	case <-time.After(5 * time.Second):
		w.store.mu.Unlock()
		t.Fatal("the area share waited for the store lock")
	}
}

// A miss is charged to the shared per-IP budget and drawn in the shared
// render slots; slots full is a 503 with the charge refunded.
func TestAreaCard_BudgetAndSlots(t *testing.T) {
	one := 1
	cfg := cfg1030()
	cfg.DHM.Profile.RateLimitPerMin = &one
	w := newCardWorld(t, cfg, false)
	c := w.srv.areaCards
	if c.limiter == nil || c.admit == nil || c.admit.Cap() != cardRenderSlots() {
		t.Fatal("no limiter or render slots")
	}
	c.render = func(areacard.AreaCardInput, areacard.Options) ([]byte, error) { return []byte("png"), nil }
	if r := w.get("/api/dagi/kommune/0665/card.png"); r.Code != 200 {
		t.Fatalf("first card %d", r.Code)
	}
	if r := w.get("/api/dagi/kommune/0665/card.png"); r.Code != 200 {
		t.Fatalf("cached card %d", r.Code)
	}
	if r := w.get("/api/dagi/kommune/0101/card.png"); r.Code != 429 || r.Header().Get("Retry-After") == "" {
		t.Fatalf("second uncached card %d", r.Code)
	}

	w2 := newCardWorld(t, cfg1030(), false)
	c2 := w2.srv.areaCards
	c2.admit = dhm.NewAdmission(1)
	release, started := make(chan struct{}), make(chan struct{})
	c2.render = func(areacard.AreaCardInput, areacard.Options) ([]byte, error) {
		close(started)
		<-release
		return []byte("png"), nil
	}
	done := make(chan int)
	go func() {
		req := httptest.NewRequest("GET", "/api/dagi/kommune/0101/card.png", nil)
		req.RemoteAddr = "192.0.2.99:1"
		rec := httptest.NewRecorder()
		w2.router.ServeHTTP(rec, req)
		done <- rec.Code
	}()
	<-started
	if r := w2.get("/api/dagi/kommune/0665/card.png"); r.Code != 503 || r.Header().Get("Retry-After") == "" {
		t.Errorf("slots full: %d", r.Code)
	}
	close(release)
	if code := <-done; code != 200 {
		t.Errorf("the running render: %d", code)
	}
}

// The card's site line is the configured public host, never a request's.
func TestAreaCard_SiteIsThePublicHost(t *testing.T) {
	w := newCardWorld(t, cfg1030(), false)
	var site string
	w.srv.areaCards.render = func(_ areacard.AreaCardInput, o areacard.Options) ([]byte, error) {
		site = o.Site
		return []byte("png"), nil
	}
	req := httptest.NewRequest("GET", "/api/dagi/kommune/0665/card.png", nil)
	req.Host = "evil.example"
	w.router.ServeHTTP(httptest.NewRecorder(), req)
	if site != "mesh.example" {
		t.Errorf("site %q", site)
	}
}

// /api/config/client's share block carries the card look once area cards
// exist, so the viewer's card theme applies to them too.
func TestAreaCard_ClientConfigHasCardLook(t *testing.T) {
	w := newCardWorld(t, cfg1030(), false)
	sc := w.srv.shareClientConfig()
	if sc == nil || !sc.Areas || sc.Card == nil {
		t.Fatalf("share block %+v", sc)
	}
}
