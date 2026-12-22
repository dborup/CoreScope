package main

// #1038 M6 — the network-growth timelapse GIF (growth_timelapse.go): the
// off switch, the GIF and its timing, the exclusions (hidden identities,
// no position, foreign unless asked for), the scope (a region and a
// kommune draw only their nodes and their outline), crafted parameters
// falling back to the defaults, and the per-day cache with one render per
// key.

import (
	"bytes"
	"context"
	"fmt"
	"image/gif"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dhm"
	"github.com/meshcore-analyzer/timelapse"
)

const timelapsePath1038 = "/api/analytics/growth/timelapse.gif"

type timelapseWorld struct {
	*growthCardWorld
	mu      sync.Mutex
	inputs  []timelapse.Input
	renders atomic.Int32
}

// newTimelapseWorld is the growth card world (clock 2026-12-15T12:00Z,
// share.growth on unless off) with the timelapse route, recording every
// input it renders.
func newTimelapseWorld(t *testing.T, cfg *Config, on bool) *timelapseWorld {
	t.Helper()
	w := &timelapseWorld{growthCardWorld: newGrowthCardWorld(t, cfg, on)}
	w.router.HandleFunc(timelapsePath1038, w.srv.handleGrowthTimelapse).Methods("GET")
	if c := w.srv.growthCards; c != nil {
		c.timelapse.render = func(ctx context.Context, in timelapse.Input, opt timelapse.Options) ([]byte, error) {
			w.renders.Add(1)
			w.mu.Lock()
			w.inputs = append(w.inputs, in)
			w.mu.Unlock()
			return timelapse.Render(ctx, in, opt)
		}
	}
	return w
}

// lastInput is the input of the newest render.
func (w *timelapseWorld) lastInput() timelapse.Input {
	w.t.Helper()
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.inputs) == 0 {
		w.t.Fatal("nothing rendered")
	}
	return w.inputs[len(w.inputs)-1]
}

// tlNode adds a node with its first and last heard; lat and lon nil is
// no position.
func (w *timelapseWorld) tlNode(table, pk, name, role string, lat, lon interface{}, first, last string, foreign bool) {
	w.t.Helper()
	mustExec(w.t, w.srv.db, `INSERT INTO `+table+` (public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		pk, name, role, lat, lon, first, last, foreign)
}

// Positions: Aalborg (Region Nordjylland 1081, Aalborg Kommune 0851),
// Copenhagen (Region Hovedstaden 1084, Københavns Kommune 0101),
// Flensburg (Germany).
const (
	aalborgLat, aalborgLon       = 57.048, 9.919
	copenhagenLat, copenhagenLon = 55.676, 12.568
)

func seedTimelapse1038(w *timelapseWorld) {
	w.tlNode("nodes", "dd01", "R1", "repeater", aalborgLat, aalborgLon, "2026-09-03T10:00:00Z", "2026-12-14T10:00:00Z", false)
	w.tlNode("nodes", "dd02", "C1", "companion", copenhagenLat, copenhagenLon, "2026-11-02T10:00:00Z", "2026-12-10T10:00:00Z", false)
	w.tlNode("inactive_nodes", "dd03", "R3", "repeater", aalborgLat, aalborgLon, "2026-10-05T10:00:00Z", "2026-10-20T10:00:00Z", false)
	w.tlNode("nodes", "dd04", "Room", "room_server", copenhagenLat, copenhagenLon, "2026-12-01T10:00:00Z", "2026-12-15T10:00:00Z", false)
	w.tlNode("nodes", "dd05", "Flensburg", "repeater", 54.7937, 9.4470, "2026-11-07T10:00:00Z", "2026-12-15T10:00:00Z", true)
	w.tlNode("nodes", "dd06", "Blacklisted", "repeater", aalborgLat, aalborgLon, "2026-11-08T10:00:00Z", "2026-12-15T10:00:00Z", false)
	w.tlNode("nodes", "dd07", "zzHidden", "repeater", aalborgLat, aalborgLon, "2026-11-09T10:00:00Z", "2026-12-15T10:00:00Z", false)
	w.tlNode("nodes", "dd08", "NoPos", "repeater", nil, nil, "2026-11-10T10:00:00Z", "2026-12-15T10:00:00Z", false)
	w.tlNode("nodes", "dd09", "ZeroPos", "repeater", 0.0, 0.0, "2026-11-11T10:00:00Z", "2026-12-15T10:00:00Z", false)
}

func cfg1038M6() *Config {
	return &Config{NodeBlacklist: []string{"DD06"}, HiddenNamePrefixes: []string{"zz"}}
}

func (w *timelapseWorld) get(query string) *httptest.ResponseRecorder {
	w.t.Helper()
	rec := httptest.NewRecorder()
	w.router.ServeHTTP(rec, httptest.NewRequest("GET", timelapsePath1038+query, nil))
	return rec
}

// getFrom is get from the client at remote ("192.0.2.7:1"), so the per-IP
// budget of one client is not another's.
func (w *timelapseWorld) getFrom(query, remote string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	r := httptest.NewRequest("GET", timelapsePath1038+query, nil)
	r.RemoteAddr = remote
	w.router.ServeHTTP(rec, r)
	return rec
}

// holdRenders replaces the GIF render with one that signals started and
// waits for release (or its context), then answers body(in).
func (w *timelapseWorld) holdRenders(body func(timelapse.Input) []byte) (started chan struct{}, release chan struct{}) {
	started, release = make(chan struct{}, 64), make(chan struct{})
	w.srv.growthCards.timelapse.render = func(ctx context.Context, in timelapse.Input, _ timelapse.Options) ([]byte, error) {
		w.renders.Add(1)
		started <- struct{}{}
		select {
		case <-release:
			return body(in), nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return started, release
}

// ok fetches query, checks a 200 GIF and returns its input.
func (w *timelapseWorld) ok(query string) (timelapse.Input, *gif.GIF) {
	w.t.Helper()
	rec := w.get(query)
	if rec.Code != http.StatusOK {
		w.t.Fatalf("%s: %d %s", query, rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "image/gif" {
		w.t.Errorf("%s: Content-Type %q, want image/gif", query, ct)
	}
	g, err := gif.DecodeAll(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		w.t.Fatalf("%s: the GIF does not decode: %v", query, err)
	}
	return w.lastInput(), g
}

// roles is the input's nodes as sorted "role@first" strings.
func roles(in timelapse.Input) string {
	var out []string
	for _, n := range in.Nodes {
		out = append(out, n.Role+"@"+time.Unix(int64(n.First)*86400, 0).UTC().Format("01-02"))
	}
	sort.Strings(out)
	return strings.Join(out, " ")
}

// Off unless share.growth.enabled: 404, nothing rendered.
func TestGrowthTimelapse_OffIs404_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), false)
	seedTimelapse1038(w)
	rec := w.get("")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("off: %d, want 404", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); strings.HasPrefix(ct, "image/") {
		t.Errorf("off: Content-Type %q", ct)
	}
}

// The GIF: one frame per week from the first first-heard node (Thursday 3
// September, week of 31 August) to today's week (14 December), 150 ms
// each, the last held for 3 s, looping; or one per month.
func TestGrowthTimelapse_FramesAndTiming_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	for _, c := range []struct {
		query  string
		frames int
	}{{"", 16}, {"?step=week", 16}, {"?step=month", 4}} {
		in, g := w.ok(c.query)
		if len(g.Image) != c.frames {
			t.Errorf("%q: %d frames, want %d", c.query, len(g.Image), c.frames)
		}
		for k, d := range g.Delay {
			want := 15
			if k == len(g.Delay)-1 {
				want = 300
			}
			if d != want {
				t.Errorf("%q frame %d: delay %d, want %d", c.query, k, d, want)
			}
		}
		if g.LoopCount != 0 || g.Config.Width != 1080 || g.Config.Height != 1080 {
			t.Errorf("%q: loop %d, %dx%d", c.query, g.LoopCount, g.Config.Width, g.Config.Height)
		}
		if in.Today != timelineDay(growthNow()) || in.Scope != "Denmark" {
			t.Errorf("%q: today %d scope %q", c.query, in.Today, in.Scope)
		}
	}
}

// The time machine's exclusions: hidden identities (the blacklist and the
// hidden prefixes) and nodes without a position are never drawn; foreign
// nodes (dagi.IsForeign) only with foreign=1. An inactive-only node is
// drawn for the time it was heard.
func TestGrowthTimelapse_Exclusions_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	in, _ := w.ok("")
	if got, want := roles(in), "companion@11-02 repeater@09-03 repeater@10-05 room@12-01"; got != want {
		t.Errorf("default: %s, want %s (no hidden, no unpositioned, no foreign)", got, want)
	}
	for _, n := range in.Nodes {
		if n.First == timelapseDay(t, "2026-10-05") && n.Last != timelapseDay(t, "2026-10-20") {
			t.Errorf("the inactive node's last heard %d, want 20 Oct", n.Last)
		}
	}
	in, _ = w.ok("?foreign=1")
	if got, want := roles(in), "companion@11-02 repeater@09-03 repeater@10-05 repeater@11-07 room@12-01"; got != want {
		t.Errorf("foreign=1: %s, want %s (the Flensburg node too)", got, want)
	}
}

func timelapseDay(t *testing.T, s string) int {
	d, err := time.Parse("2006-01-02", s)
	if err != nil {
		t.Fatal(err)
	}
	return timelineDay(d)
}

// A region and a kommune draw only their nodes and their own outline,
// named in the header; a crafted scope falls back to the whole network.
func TestGrowthTimelapse_Scope_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	idx := w.srv.dagiIndex()
	if idx == nil {
		t.Fatal("DAGI is off in the test server")
	}
	rings := func(l DagiLayer, code string) int {
		li := &idx.layers[l]
		return len(li.features[li.byCode[code]].rings)
	}
	all := 0
	for i := range idx.layers[DagiRegion].features {
		all += len(idx.layers[DagiRegion].features[i].rings)
	}

	in, g := w.ok("?scope=region:1081")
	if got := roles(in); got != "repeater@09-03 repeater@10-05" {
		t.Errorf("Region Nordjylland: %s, want the two Aalborg repeaters", got)
	}
	if len(in.Land) != rings(DagiRegion, "1081") || in.Scope != growthScopeName(idx, "region", "1081") || in.Scope == "" {
		t.Errorf("region: %d rings named %q, want the region's %d", len(in.Land), in.Scope, rings(DagiRegion, "1081"))
	}
	if len(g.Image) != 16 {
		t.Errorf("region: %d frames", len(g.Image))
	}

	in, g = w.ok("?scope=area:0101&step=month")
	if got := roles(in); got != "companion@11-02 room@12-01" {
		t.Errorf("Københavns Kommune: %s, want the companion and the room", got)
	}
	if len(in.Land) != rings(DagiKommune, "0101") || !strings.Contains(in.Scope, "København") {
		t.Errorf("kommune: %d rings named %q", len(in.Land), in.Scope)
	}
	if len(g.Image) != 2 {
		t.Errorf("kommune by month: %d frames, want Nov and Dec", len(g.Image))
	}

	for _, q := range []string{"?scope=area:9999", "?scope=region:abc", "?scope=bogus", "?scope=" + strings.Repeat("9", 80),
		"?scope=region:1081&scope=area:0101", "?scope=all"} {
		in, _ := w.ok(q)
		if in.Scope != "Denmark" || len(in.Land) != all || len(in.Nodes) != 4 {
			t.Errorf("%s: scope %q, %d rings, %d nodes: want the whole network", q, in.Scope, len(in.Land), len(in.Nodes))
		}
	}
}

// Crafted step and foreign values fall back to the defaults (week, foreign
// off); unknown keys are ignored. Nothing from the request is echoed.
// (#1460: step=day is a step now; the crafted "Day" still falls back.)
func TestGrowthTimelapse_ParamsFallBack_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	for _, q := range []string{"?step=Day", "?step=MONTH", "?step=month&step=month", "?foreign=yes", "?foreign=1&foreign=1", "?x=<script>", "?step=" + strings.Repeat("m", 100)} {
		rec := w.get(q)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: %d", q, rec.Code)
		}
		in := w.lastInput()
		if in.Step != timelapse.Week || len(in.Nodes) != 4 {
			t.Errorf("%s: step %d, %d nodes; want week, foreign off", q, in.Step, len(in.Nodes))
		}
		if strings.Contains(rec.Header().Get("Content-Disposition"), "script") {
			t.Errorf("%s: the request is echoed in %q", q, rec.Header().Get("Content-Disposition"))
		}
	}
	for q, want := range map[string]string{
		"?step=month&foreign=1":       `inline; filename="network-growth-month-foreign.gif"`,
		"?scope=area:0101&step=month": `inline; filename="network-growth-area-0101-month.gif"`,
	} {
		if got := w.get(q).Header().Get("Content-Disposition"); got != want {
			t.Errorf("%s: Content-Disposition %q, want %q", q, got, want)
		}
	}
}

// PR #1442 review F4: foreign=1 with a region or kommune scope is that
// scope's GIF as it is (a node the scope places inside a Danish area is
// never foreign), so it is the same request: one cache entry, one flight,
// a file name without -foreign. The whole network keeps foreign=1 apart.
func TestGrowthTimelapse_ForeignIsOffForAScope_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	for _, scope := range []string{"region:1081", "area:0101"} {
		before := w.renders.Load()
		rec := w.get("?scope=" + scope + "&foreign=1")
		if rec.Code != http.StatusOK {
			t.Fatalf("%s with foreign=1: %d", scope, rec.Code)
		}
		want := `inline; filename="network-growth-` + strings.Replace(scope, ":", "-", 1) + `-week.gif"`
		if got := rec.Header().Get("Content-Disposition"); got != want {
			t.Errorf("%s with foreign=1: Content-Disposition %q, want %q", scope, got, want)
		}
		if s := w.get("?scope=" + scope).Header().Get("X-CoreScope-Card"); s != "hit" {
			t.Errorf("%s after the same scope with foreign=1: %s, want hit (one cache entry)", scope, s)
		}
		if n := w.renders.Load() - before; n != 1 {
			t.Errorf("%s with and without foreign=1: %d renders, want 1", scope, n)
		}
	}
	if s := w.get("?foreign=1").Header().Get("X-CoreScope-Card"); s != "miss" {
		t.Fatalf("the whole network with foreign=1 first: %s", s)
	}
	if s := w.get("").Header().Get("X-CoreScope-Card"); s != "miss" {
		t.Errorf("the whole network without foreign after foreign=1: %s, want miss (two GIFs)", s)
	}

	// Concurrent misses of a scope with and without foreign=1: one flight.
	w.srv.growthCards.timelapse.admit = dhm.NewAdmission(2)
	started, release := w.holdRenders(func(timelapse.Input) []byte { return []byte("GIF89a") })
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i, q := range []string{"?scope=region:1084&step=month", "?scope=region:1084&step=month&foreign=1"} {
		wg.Add(1)
		go func(i int, q string) {
			defer wg.Done()
			codes[i] = w.getFrom(q, fmt.Sprintf("192.0.2.%d:1", 40+i)).Code
		}(i, q)
	}
	<-started
	// Both callers are on the flight (or the second has a render of its
	// own) before the render ends.
	deadline := time.Now().Add(3 * time.Second)
	for w.srv.growthCards.timelapse.flight.Pending() < 2 && len(started) == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	close(release)
	wg.Wait()
	if extra := len(started); extra != 0 || codes[0] != http.StatusOK || codes[1] != http.StatusOK {
		t.Errorf("a scope with and without foreign=1 at once: %d more renders, codes %v; want one render, both 200", extra, codes)
	}
}

// One render per (scope, step, foreign, UTC day): a second request is a
// hit, another key or the next day a miss; concurrent misses of one key
// share one render; the cache holds at most timelapseCacheEntries.
func TestGrowthTimelapse_Cache_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	state := func(q string) string {
		rec := w.get(q)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: %d", q, rec.Code)
		}
		return rec.Header().Get("X-CoreScope-Card")
	}
	if s := state(""); s != "miss" {
		t.Errorf("first: %s", s)
	}
	if s := state("?step=week&foreign=0&utm_source=fb"); s != "hit" {
		t.Errorf("the same parsed key: %s, want hit", s)
	}
	if s := state("?step=month"); s != "miss" {
		t.Errorf("another step: %s", s)
	}
	if n := w.renders.Load(); n != 2 {
		t.Errorf("%d renders, want 2", n)
	}
	rec := w.get("")
	// Downstream caches keep a GIF no longer than the share cards (a node
	// hidden since must not stay drawn there for an hour).
	if cc := rec.Header().Get("Cache-Control"); cc != growthCardCacheControl {
		t.Errorf("Cache-Control %q, want the share cards' %q", cc, growthCardCacheControl)
	}
	old := growthNow
	growthNow = func() time.Time { return time.Date(2026, 12, 16, 0, 30, 0, 0, time.UTC) }
	t.Cleanup(func() { growthNow = old })
	if s := state(""); s != "miss" {
		t.Errorf("the next UTC day: %s, want miss", s)
	}

	// Concurrent misses of one key: one render.
	before := w.renders.Load()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.get("?scope=region:1081")
		}()
	}
	wg.Wait()
	if n := w.renders.Load() - before; n != 1 {
		t.Errorf("8 concurrent requests rendered %d times, want 1", n)
	}
	if timelapseCacheEntries != 16 {
		t.Errorf("timelapseCacheEntries %d, want 16 (LRU-bounded)", timelapseCacheEntries)
	}
}

// A blacklist change is a new key: a node hidden since is never served
// from an older GIF.
func TestGrowthTimelapse_VisibilityChangeIsAMiss_1038(t *testing.T) {
	cfg := cfg1038M6()
	w := newTimelapseWorld(t, cfg, true)
	seedTimelapse1038(w)
	in, _ := w.ok("")
	if len(in.Nodes) != 4 {
		t.Fatalf("%d nodes", len(in.Nodes))
	}
	cfg.SetNodeBlacklist([]string{"DD06", "DD01"})
	rec := w.get("")
	if s := rec.Header().Get("X-CoreScope-Card"); s != "miss" {
		t.Errorf("after a blacklist change: %s, want miss", s)
	}
	if got := roles(w.lastInput()); got != "companion@11-02 repeater@10-05 room@12-01" {
		t.Errorf("after blacklisting dd01: %s", got)
	}
}

// A row with a date the renderer cannot draw (a zero-time first_seen gives
// a day before 1970, a year-9999 last_seen one after its bound) is left out,
// never a 500 for every GIF the node would be in (review finding).
func TestGrowthTimelapse_OutOfRangeDatesAreLeftOut_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	w.tlNode("nodes", "dd10", "ZeroTime", "repeater", aalborgLat, aalborgLon, "0001-01-01T00:00:00Z", "0001-01-01T00:00:00Z", false)
	w.tlNode("nodes", "dd11", "FarFuture", "repeater", aalborgLat, aalborgLon, "2026-11-20T10:00:00Z", "9999-12-31T00:00:00Z", false)
	in, g := w.ok("")
	if got, want := roles(in), "companion@11-02 repeater@09-03 repeater@10-05 room@12-01"; got != want {
		t.Errorf("%s, want %s (the out-of-range rows left out)", got, want)
	}
	if len(g.Image) != 16 {
		t.Errorf("%d frames, want 16", len(g.Image))
	}
}

// The other two visibility inputs are new keys as well: a new hidden name
// prefix, and a rename the hidden-identity snapshot picks up (the hidden-key
// epoch moves, the config does not). Neither is served from the GIF cached
// before it, and the node is gone from the next render.
func TestGrowthTimelapse_HiddenPrefixAndEpochAreMisses_1038(t *testing.T) {
	cfg := cfg1038M6()
	w := newTimelapseWorld(t, cfg, true)
	// The store's config is the server's, as in production (NewPacketStore).
	w.srv.store = &PacketStore{config: cfg}
	w.srv.store.hiddenSnap.Store(&hiddenIdentitySnapshot{keyEpoch: 1})
	seedTimelapse1038(w)
	state := func(step string) string {
		t.Helper()
		rec := w.get("")
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: %d", step, rec.Code)
		}
		return rec.Header().Get("X-CoreScope-Card")
	}
	if s := state("first"); s != "miss" {
		t.Fatalf("first: %s", s)
	}

	cfg.SetHiddenNamePrefixes([]string{"zz", "C1"})
	if s := state("after a new hidden prefix"); s != "miss" {
		t.Errorf("after a new hidden prefix: %s, want miss", s)
	}
	if got := roles(w.lastInput()); got != "repeater@09-03 repeater@10-05 room@12-01" {
		t.Errorf("after hiding C1 by prefix: %s", got)
	}

	// A rename in the database: cached until the snapshot's epoch moves.
	mustExec(t, w.srv.db, `UPDATE nodes SET name = 'zzGone' WHERE public_key = 'dd04'`)
	if s := state("after the rename, before the epoch"); s != "hit" {
		t.Errorf("after the rename, before the epoch moves: %s, want hit", s)
	}
	w.srv.store.hiddenSnap.Store(&hiddenIdentitySnapshot{keyEpoch: 2})
	if s := state("after the epoch"); s != "miss" {
		t.Errorf("after the hidden-key epoch moved: %s, want miss", s)
	}
	if got := roles(w.lastInput()); got != "repeater@09-03 repeater@10-05" {
		t.Errorf("after the rename to a hidden name: %s", got)
	}
}

// The render runs on the flight's context: when the render timeout ends it
// (the caller still waiting, or gone), the render stops, the request is a
// 503 with Retry-After rather than a hang, and the render slot is free for
// the next GIF.
func TestGrowthTimelapse_RenderStopsAtItsTimeout_1038(t *testing.T) {
	old := timelapseRenderTimeout
	timelapseRenderTimeout = 100 * time.Millisecond
	t.Cleanup(func() { timelapseRenderTimeout = old })
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	stuck := true
	w.srv.growthCards.timelapse.render = func(ctx context.Context, in timelapse.Input, opt timelapse.Options) ([]byte, error) {
		if stuck {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(5 * time.Second):
				return nil, nil
			}
		}
		return timelapse.Render(ctx, in, opt)
	}
	start := time.Now()
	rec := w.get("")
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("the request took %v: the render did not stop at its %v timeout", d, timelapseRenderTimeout)
	}
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" {
		t.Errorf("a render past its timeout: %d, Retry-After %q; want 503 with Retry-After", rec.Code, rec.Header().Get("Retry-After"))
	}
	stuck = false
	timelapseRenderTimeout = old // a real render, under -race too
	if rec := w.get("?step=month"); rec.Code != http.StatusOK {
		t.Errorf("the next GIF: %d, want 200 (its render slot was given back)", rec.Code)
	}
}

// PR #1442 review F1: a GIF miss costs many times a share card's render, so
// the GIF has its own single render slot and never takes the cards'. With
// that slot taken, the next GIF miss is a 503 with Retry-After, and an
// uncached share card still renders.
func TestGrowthTimelapse_OwnRenderSlot_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedNovember1038(w.growthCardWorld)
	started, release := w.holdRenders(func(timelapse.Input) []byte { return []byte("GIF89a") })
	var held sync.WaitGroup
	defer held.Wait()
	defer close(release)
	// Distinct keys from distinct clients, until one is refused: more than
	// the share cards' slots, so the old shared admission fills up too.
	queries := []string{"", "?step=month", "?scope=region:1081", "?scope=region:1084", "?scope=area:0101",
		"?scope=area:0851", "?scope=region:1081&step=month", "?scope=region:1084&step=month"}
	running := 0
	var refused *httptest.ResponseRecorder
	for i, q := range queries {
		done := make(chan *httptest.ResponseRecorder, 1)
		held.Add(1)
		go func(q, remote string) {
			defer held.Done()
			done <- w.getFrom(q, remote)
		}(q, fmt.Sprintf("192.0.2.%d:1", 10+i))
		select {
		case <-started:
			running++
			continue
		case refused = <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("GIF %q neither started nor was refused", q)
		}
		break
	}
	if refused == nil {
		t.Fatalf("%d GIF renders ran at once and none was refused", running)
	}
	if running != 1 {
		t.Errorf("%d GIF renders ran at once, want 1 (its own slot)", running)
	}
	if refused.Code != http.StatusServiceUnavailable || refused.Header().Get("Retry-After") == "" {
		t.Errorf("the GIF past its slot: %d, Retry-After %q; want 503 with Retry-After", refused.Code, refused.Header().Get("Retry-After"))
	}
	if c := w.srv.growthCards; c.timelapse.admit == c.admit || c.timelapse.admit.Cap() != timelapseRenderSlots || timelapseRenderSlots != 1 {
		t.Errorf("the GIF's render slots: %d (the cards' %v), want its own 1", c.timelapse.admit.Cap(), c.timelapse.admit == c.admit)
	}
	// A share card nobody asked for yet: drawn in the cards' own slots.
	if rec := w.req("/api/analytics/growth/2026-11/card.png"); rec.Code != http.StatusOK {
		t.Errorf("an uncached share card while the GIF slot is taken: %d, want 200", rec.Code)
	}
}

// PR #1442 review F2a: concurrent foreign=0 and foreign=1 misses are two
// renders, each caller answered with its own GIF. A flight key without
// Foreign would make the second join the first and hand it the other GIF.
func TestGrowthTimelapse_ForeignIsItsOwnFlight_1038(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1038(w)
	// Room for both renders at once: the test is about the flight, not
	// the slot.
	w.srv.growthCards.timelapse.admit = dhm.NewAdmission(2)
	started, release := w.holdRenders(func(in timelapse.Input) []byte { return []byte(fmt.Sprintf("nodes=%d", len(in.Nodes))) })
	queries := []string{"?foreign=0", "?foreign=1"}
	recs := make([]*httptest.ResponseRecorder, len(queries))
	var wg sync.WaitGroup
	for i, q := range queries {
		wg.Add(1)
		go func(i int, q string) {
			defer wg.Done()
			recs[i] = w.getFrom(q, fmt.Sprintf("192.0.2.%d:1", 20+i))
		}(i, q)
	}
	n := 0
	for timeout := time.After(3 * time.Second); n < len(queries); n++ {
		select {
		case <-started:
			continue
		case <-timeout:
		}
		break
	}
	close(release)
	wg.Wait()
	if n != 2 {
		t.Errorf("%d renders for foreign=0 and foreign=1 at once, want 2 (one flight each)", n)
	}
	// seedTimelapse1038: four drawable nodes, the Flensburg one foreign.
	for i, want := range []string{"nodes=4", "nodes=5"} {
		if got := recs[i].Body.String(); recs[i].Code != http.StatusOK || got != want {
			t.Errorf("%s: %d %q, want 200 %q (its own render)", queries[i], recs[i].Code, got, want)
		}
	}
}

// PR #1442 review F2b: a GIF refused as busy (its slot taken) or past its
// render timeout gives the client's charge back. At one miss a minute, the
// client's next miss renders rather than a 429.
func TestGrowthTimelapse_BusyAndTimeoutAreRefunded_1038(t *testing.T) {
	one := 1
	cfg := cfg1038M6()
	cfg.DHM.Profile.RateLimitPerMin = &one
	w := newTimelapseWorld(t, cfg, true)
	seedTimelapse1038(w)
	const busyClient, slowClient = "192.0.2.31:1", "192.0.2.32:1"

	// Busy: another client's render holds the GIF's slot.
	started, release := w.holdRenders(func(timelapse.Input) []byte { return []byte("GIF89a") })
	held := make(chan int, 1)
	go func() { held <- w.getFrom("", "192.0.2.30:1").Code }()
	<-started
	if rec := w.getFrom("?step=month", busyClient); rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("with the GIF's slot taken: %d, want 503 with Retry-After", rec.Code)
	}
	close(release)
	if code := <-held; code != http.StatusOK {
		t.Fatalf("the held render: %d", code)
	}
	w.srv.growthCards.timelapse.render = timelapse.Render
	if rec := w.getFrom("?step=month", busyClient); rec.Code != http.StatusOK {
		t.Errorf("the busy client's next miss: %d, want 200 (the 503 was refunded)", rec.Code)
	}

	// Timeout: the client's own render runs past timelapseRenderTimeout.
	old := timelapseRenderTimeout
	timelapseRenderTimeout = 50 * time.Millisecond
	t.Cleanup(func() { timelapseRenderTimeout = old })
	w.srv.growthCards.timelapse.render = func(ctx context.Context, _ timelapse.Input, _ timelapse.Options) ([]byte, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	if rec := w.getFrom("?scope=region:1081", slowClient); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("past the render timeout: %d, want 503", rec.Code)
	}
	timelapseRenderTimeout = old
	w.srv.growthCards.timelapse.render = timelapse.Render
	if rec := w.getFrom("?scope=region:1084", slowClient); rec.Code != http.StatusOK {
		t.Errorf("the timed-out client's next miss: %d, want 200 (the 503 was refunded)", rec.Code)
	}
	// The budget itself holds: a third miss from that client is a 429.
	if rec := w.getFrom("?scope=area:0101", slowClient); rec.Code != http.StatusTooManyRequests {
		t.Errorf("a further miss within the minute: %d, want 429", rec.Code)
	}
}
