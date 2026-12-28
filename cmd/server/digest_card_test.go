package main

import (
	"bytes"
	"context"
	"fmt"
	"html"
	"image/png"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/meshcore-analyzer/cardkit"
	"github.com/meshcore-analyzer/dhm"
)

var digestOGImage = regexp.MustCompile(`<meta property="og:image" content="([^"]+)"`)

// enableDigestShare turns share.digest on for a test server built without
// it; build the router (newHTTPRouter) after it.
func enableDigestShare(s *Server) *digestCards {
	s.cfg.Share.Digest.Enabled = true
	s.initDigestCards()
	return s.digestCards
}

func TestDigestSharePreviewAndPNG(t *testing.T) {
	s, _ := newDigestScopeServer(t, digestScopeConfig())
	enableDigestShare(s)
	router := newHTTPRouter(s, NewHub(), sharePublicDir)
	d := digestGet(t, router, "?kommune=0751")
	if d.NewNodes != 2 || d.Resurrections != 0 || d.GoneQuiet == nil {
		t.Fatalf("test fixture: unexpected digest %+v", d)
	}
	const share = "/p?digest=kommune:0751"
	w := dagiGet(t, router, share+"&utm_source=DO_NOT_ECHO", "Host", "example.test")
	if w.Code != 200 {
		t.Fatalf("preview status %d", w.Code)
	}
	body := w.Body.String()
	for _, text := range []string{"Aarhus: the last 7 days", fmt.Sprintf("%d new nodes", d.NewNodes),
		fmt.Sprintf("%d back on the air", d.Resurrections), fmt.Sprintf("%d repeaters went quiet", d.GoneQuiet.Repeaters), time.Now().UTC().Format("2 Jan 2006")} {
		if !strings.Contains(body, text) {
			t.Errorf("preview is missing %q", text)
		}
	}
	if strings.Contains(body, "DO_NOT_ECHO") {
		t.Error("preview echoed tracking text")
	}
	scopes := []string{"landsdel:" + dagiLandsdelOestjylland, "region:1082", "dk"}
	for _, scope := range scopes {
		preview := dagiGet(t, router, "/p?digest="+scope)
		if preview.Code != 200 || !strings.Contains(preview.Body.String(), digestPNGPath+"?") {
			t.Errorf("valid %s did not get a digest preview", scope)
		}
	}
	match := digestOGImage.FindStringSubmatch(body)
	if len(match) != 2 || !strings.Contains(match[1], "/api/analytics/network-digest/card.png?") {
		t.Fatalf("missing digest image: %v", match)
	}
	img, err := url.Parse(html.UnescapeString(match[1]))
	if err != nil {
		t.Fatal(err)
	}
	for _, cache := range []string{"miss", "hit"} {
		w = dagiGet(t, router, img.RequestURI())
		if w.Code != 200 || w.Header().Get("X-CoreScope-Card") != cache || w.Header().Get("Content-Type") != "image/png" || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
			t.Fatalf("image status %d headers %v, want %s", w.Code, w.Header(), cache)
		}
		pic, err := png.DecodeConfig(w.Body)
		if err != nil || pic.Width != ogCardWidth || pic.Height != ogCardHeight {
			t.Fatalf("image %+v, %v", pic, err)
		}
	}
	for _, q := range []string{"digest=kommune:99999999", "digest=region:0751", "digest=", "digest=kommune:%3Cunknown%3E", "digest=dk&digest=kommune:0751"} {
		w = dagiGet(t, router, "/p?"+q)
		if w.Code != 200 || strings.Contains(w.Body.String(), "/api/analytics/network-digest/card.png?") || strings.Contains(w.Body.String(), "<unknown>") {
			t.Errorf("%q: status %d, want general preview with no injected text", q, w.Code)
		}
	}
	plain := dagiGet(t, router, "/#/tools/network-digest?kommune=0751")
	if strings.Contains(plain.Body.String(), digestPNGPath+"?") {
		t.Error("an ordinary browser hash link must keep the general preview")
	}
}

func TestDigestShareCachedHiddenRepeater(t *testing.T) {
	w := newWorldM2(t, cfgM2())
	c := enableDigestShare(w.srv)
	router := newHTTPRouter(w.srv, NewHub(), sharePublicDir)
	const share = "/p?digest=kommune:0751"
	before := dagiGet(t, router, share).Body.String()
	if !strings.Contains(before, "Most passed on: Aarhus C") || strings.Contains(before, "Busiest") {
		t.Fatal("visible fixture leader missing from preview")
	}
	m := digestOGImage.FindStringSubmatch(before)
	if len(m) != 2 {
		t.Fatal("visible fixture leader has no image")
	}
	img, err := url.Parse(html.UnescapeString(m[1]))
	if err != nil {
		t.Fatal(err)
	}
	old := dagiGet(t, router, img.RequestURI())
	if old.Code != 200 {
		t.Fatalf("initial image HTTP %d", old.Code)
	}
	// This is an actual DB rename, not a fresh pass: the cached DAGI list
	// still calls this repeater its old public name. The next view must not.
	mustExec(t, w.srv.db, `UPDATE nodes SET name = 'zzHidden live rename' WHERE public_key = ?`, pk1002(n1002AarC))
	if d := digestGet(t, router, "?kommune=0751"); d.BusiestRepeaters == nil || len(d.BusiestRepeaters.Repeaters) != 1 || d.BusiestRepeaters.Repeaters[0].PublicKey != pk1002(n1002AarN) {
		t.Fatalf("digest disclosed stale ranking: %+v", d.BusiestRepeaters)
	}
	// This preview reuses the digest built for the first one (F3): the
	// visibility recheck, not a rebuild, must drop the renamed leader.
	if e := c.entries["kommune:0751"]; e == nil || e.src == nil {
		t.Fatal("the first preview's digest was not kept for reuse")
	}
	builtAt := c.entries["kommune:0751"].srcAt
	after := dagiGet(t, router, share).Body.String()
	if c.entries["kommune:0751"].srcAt != builtAt {
		t.Fatal("a digest under 60 s old was rebuilt instead of reused")
	}
	if strings.Contains(after, "Most passed on: Aarhus C") || strings.Contains(after, "zzHidden live rename") || !strings.Contains(after, "Most passed on: Aarhus N") {
		t.Fatal("leader was not re-filtered on the preview")
	}
	current := dagiGet(t, router, img.RequestURI())
	if current.Code != 200 || current.Header().Get("X-CoreScope-Card") != "miss" || bytes.Equal(old.Body.Bytes(), current.Body.Bytes()) {
		t.Fatalf("old image URL returned stale card, HTTP %d headers %v", current.Code, current.Header())
	}
	// N1: one entry per scope; the new image replaced the old one.
	if len(c.entries) != 1 || !bytes.Equal(c.entries["kommune:0751"].png, current.Body.Bytes()) {
		t.Fatalf("cache holds %d entries, or still the old image", len(c.entries))
	}
	w.srv.cfg.SetNodeBlacklist([]string{pk1002(n1002AarN)})
	bl := dagiGet(t, router, share).Body.String()
	if strings.Contains(bl, "Most passed on: Aarhus") {
		t.Fatal("blacklisted leader still appears in the preview")
	}
	blocked := dagiGet(t, router, img.RequestURI())
	if blocked.Code != 200 || bytes.Equal(blocked.Body.Bytes(), current.Body.Bytes()) || bytes.Equal(blocked.Body.Bytes(), old.Body.Bytes()) {
		t.Fatal("old image served a previously visible leader after a blacklist change")
	}
}

// A kept digest also loses new and returned nodes that were blacklisted or
// renamed to a hidden name since it was built.
func TestDigestCardVisibleDropsNewAndReturnedNodes(t *testing.T) {
	w := newWorldM2(t, cfgM2())
	src := &NetworkDigest{NewNodes: 2, Resurrections: 2,
		newKeys:  []string{pk1002(n1002AarC), pk1002(n1002AarN)},
		backKeys: []string{pk1002(n1002AarC), pk1002(m2AarGone)}}
	counts := func(wantNew, wantBack int) {
		t.Helper()
		v, err := w.srv.digestCardVisible(context.Background(), src)
		if err != nil {
			t.Fatal(err)
		}
		if v.NewNodes != wantNew || v.Resurrections != wantBack {
			t.Fatalf("new %d, returned %d; want %d and %d", v.NewNodes, v.Resurrections, wantNew, wantBack)
		}
	}
	counts(2, 2)
	w.srv.cfg.SetNodeBlacklist([]string{pk1002(n1002AarC)})
	counts(1, 1)
	mustExec(t, w.srv.db, `UPDATE nodes SET name = 'zzHidden now' WHERE public_key IN (?, ?)`, pk1002(n1002AarN), pk1002(m2AarGone))
	counts(0, 0)
	if src.NewNodes != 2 || src.Resurrections != 2 {
		t.Fatal("the kept digest was changed")
	}
}

func TestDigestShareCachedHiddenQuietRepeater(t *testing.T) {
	w := newWorldM2(t, cfgM2())
	enableDigestShare(w.srv)
	router := newHTTPRouter(w.srv, NewHub(), sharePublicDir)
	const share = "/p?digest=kommune:0751"
	before := dagiGet(t, router, share).Body.String()
	if !strings.Contains(before, "2 repeaters went quiet") {
		t.Fatal("expected two quiet repeaters before the rename")
	}
	m := digestOGImage.FindStringSubmatch(before)
	if len(m) != 2 {
		t.Fatal("digest share has no image")
	}
	img, err := url.Parse(html.UnescapeString(m[1]))
	if err != nil {
		t.Fatal(err)
	}
	old := dagiGet(t, router, img.RequestURI())
	if old.Code != 200 {
		t.Fatalf("initial image HTTP %d", old.Code)
	}
	// Don't invalidate the cached node snapshot. The current visibility
	// check must remove this row from the full totals, not only the list.
	mustExec(t, w.srv.db, `UPDATE nodes SET name = 'zzHidden live quiet rename' WHERE public_key = ?`, pk1002(m2AarGone))
	var lookups int
	var quietKeyChecked bool
	w.srv.db.identityNamesQueryHook = func(keys []string) {
		lookups++
		for _, key := range keys {
			quietKeyChecked = quietKeyChecked || key == pk1002(m2AarGone)
		}
	}
	d := digestGet(t, router, "?kommune=0751")
	if d.GoneQuiet == nil || d.GoneQuiet.Repeaters != 1 || strings.Contains(fmt.Sprint(d.GoneQuiet.Nodes), pk1002(m2AarGone)) {
		t.Fatalf("stale quiet identity escaped in JSON: %+v", d.GoneQuiet)
	}
	if lookups != 1 || !quietKeyChecked {
		t.Fatalf("current quiet identities should be included in the one bulk lookup; got %d calls, checked=%t", lookups, quietKeyChecked)
	}
	after := dagiGet(t, router, share).Body.String()
	current := dagiGet(t, router, img.RequestURI())
	if !strings.Contains(after, "1 repeater went quiet") || current.Code != 200 || bytes.Equal(old.Body.Bytes(), current.Body.Bytes()) {
		t.Fatal("preview or old image still has the old quiet count")
	}
	// An archived hidden name also wins over the stale public snapshot,
	// while the quiet archive row for a different visible node still counts.
	mustExec(t, w.srv.db, `DELETE FROM nodes WHERE public_key = ?`, pk1002(m2AarGone))
	mustExec(t, w.srv.db, `INSERT INTO inactive_nodes (public_key, name, role, last_seen) VALUES (?, 'zzHidden archive', 'repeater', ?)`, pk1002(m2AarGone), w.now.Add(-4*24*time.Hour).Format(time.RFC3339))
	if d = digestGet(t, router, "?kommune=0751"); d.GoneQuiet == nil || d.GoneQuiet.Repeaters != 1 {
		t.Fatalf("hidden archive fell through a stale snapshot: %+v", d.GoneQuiet)
	}
	w.srv.cfg.SetNodeBlacklist([]string{pk1002(m2BlackGone), pk1002(m2InactiveAar)})
	if d = digestGet(t, router, "?kommune=0751"); d.GoneQuiet == nil || d.GoneQuiet.Repeaters != 0 {
		t.Fatalf("blacklisted archive still counted: %+v", d.GoneQuiet)
	}
}

func TestDigestCardProjection(t *testing.T) {
	now := time.Date(2026, 12, 26, 23, 59, 0, 0, time.UTC)
	empty := digestCardProjection(&NetworkDigest{}, now, true)
	if empty.Date != "Made 26 Dec 2026 (UTC)" || empty.Counts[0] != "No new nodes or returns to report." || empty.Counts[1] != "" {
		t.Fatalf("empty card %+v", empty)
	}
	known := digestCardProjection(&NetworkDigest{GoneQuiet: &DigestGoneQuiet{}}, now, true)
	if known.Counts[0] != "No new nodes, returns or newly quiet repeaters." {
		t.Fatalf("known-zero card %+v", known)
	}
	capped := &NetworkDigest{NewNodes: 1, NewNodesCapped: true, ChangesCapped: true, GoneQuiet: &DigestGoneQuiet{InactiveCapped: true},
		BusiestRepeaters: &DigestBusiest{PartialWindow: true, Repeaters: []DagiAreaRepeater{{Name: "Public repeater", Relayed: 99, PassedOn: 6}}}}
	in := digestCardProjection(capped, now.Add(2*time.Minute), false)
	if in.Counts != [3]string{"at least 1 new node", "at least 0 back on the air", "at least 0 repeaters went quiet"} ||
		in.Date != "Made 27 Dec 2026 (UTC)" || in.Busiest != "Repeaters by packets passed on" || in.PassedOn != "Most passed on: 6 in less than 24 h of data" {
		t.Fatalf("capped card %+v", in)
	}
	// F2: the page's words, never "Busiest" (the Key relay badge's).
	named := digestCardProjection(capped, now, true)
	if named.Busiest != "Most passed on: Public repeater" || named.PassedOn != "6 passed on in less than 24 h of data" {
		t.Fatalf("named card %+v", named)
	}
}

func TestDigestCardLongestKommune(t *testing.T) {
	table := dagiAreaSlotsFor(dagiTestIndex(t))
	fonts, err := cardkit.LoadFonts()
	if err != nil {
		t.Fatal(err)
	}
	var widest, longest dagiAreaSlot
	var widestPX int
	for _, si := range table.byLayer[DagiKommune] {
		a := table.slots[si]
		if a.outsideKommune {
			continue
		}
		title := a.name + ": the last 7 days"
		if width := fonts.Measure(title, digestCardTitleSize, true); width > widestPX {
			widest, widestPX = a, width
		}
		if utf8.RuneCountInString(a.name) > utf8.RuneCountInString(longest.name) {
			longest = a
		}
	}
	if widestPX <= 0 || widestPX > digestCardLineWidth || longest.name == "" {
		t.Fatalf("widest kommune %q spans %d px of %d", widest.name, widestPX, digestCardLineWidth)
	}
	for _, quiet := range []*DigestGoneQuiet{nil, {}} {
		in := digestCardProjection(&NetworkDigest{Scope: &DigestScope{Name: longest.name}, GoneQuiet: quiet}, time.Now().UTC(), false)
		if summaryPX := fonts.Measure(in.Counts[0], digestCardCountSize, true); summaryPX == 0 || summaryPX > digestCardLineWidth {
			t.Errorf("empty summary %q spans %d px of %d", in.Counts[0], summaryPX, digestCardLineWidth)
		} else {
			t.Logf("empty summary %d/%d px at %d px font", summaryPX, digestCardLineWidth, digestCardCountSize)
		}
	}
	s, _ := newDigestScopeServer(t, digestScopeConfig())
	enableDigestShare(s)
	router := newHTTPRouter(s, NewHub(), sharePublicDir)
	w := dagiGet(t, router, digestPNGPath+"?digest=kommune:"+longest.key)
	if w.Code != 200 {
		t.Fatalf("longest kommune %q returned HTTP %d", longest.name, w.Code)
	}
	if d, err := png.DecodeConfig(bytes.NewReader(w.Body.Bytes())); err != nil || d.Width != 1200 || d.Height != 630 {
		t.Fatalf("image size: %+v %v", d, err)
	}
	t.Logf("widest kommune %q: title %d/%d px at %d px font; longest by runes %q: real 1200x630 PNG, %d bytes", widest.name, widestPX, digestCardLineWidth, digestCardTitleSize, longest.name, w.Body.Len())
	if dir := os.Getenv("DIGEST_CARD_SCREENSHOT_DIR"); dir != "" {
		if err := os.WriteFile(filepath.Join(dir, "digest-longest-kommune.png"), w.Body.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDigestCardColdWarmCost(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("plain-build synthetic measurement")
	}
	s, _ := digestPerfServer(t) // 3K nodes, 2K inactive rows, 300 observers
	enableDigestShare(s)
	router := newHTTPRouter(s, NewHub(), sharePublicDir)
	const samples = 5
	var site, cold, warm []time.Duration
	measure := func(target, header string) time.Duration {
		t.Helper()
		now := time.Now()
		w := dagiGet(t, router, target)
		d := time.Since(now)
		if w.Code != 200 || w.Header().Get("X-CoreScope-Card") != header {
			t.Fatalf("%s: %d %v", target, w.Code, w.Header())
		}
		return d
	}
	const target = digestPNGPath + "?digest=kommune:0751"
	for i := 0; i < samples; i++ {
		s.digestCards.entries = map[string]*digestCardEntry{} // a cold digest and a cold image
		site = append(site, measure("/p?digest=kommune:0751", ""))
		cold = append(cold, measure(target, "miss"))
		warm = append(warm, measure(target, "hit"))
	}
	for _, a := range [][]time.Duration{site, cold, warm} {
		sort.Slice(a, func(i, j int) bool { return a[i] < a[j] })
	}
	t.Logf("median of %d with warm DB: /p HTML with a digest build %v; PNG cold (digest reused after the visibility check) %v, PNG warm %v", samples, site[samples/2], cold[samples/2], warm[samples/2])
}

// F4: share.digest is off by default, as the other share cards: the link
// gets the site's own preview, the image is 404 and the browser is not
// told to hand out /p?digest= links.
func TestDigestShareOffByDefault(t *testing.T) {
	s, _ := newDigestScopeServer(t, digestScopeConfig())
	if s.digestCards != nil {
		t.Fatal("digest cards on without share.digest.enabled")
	}
	router := newHTTPRouter(s, NewHub(), sharePublicDir)
	w := dagiGet(t, router, "/p?digest=kommune:0751")
	if w.Code != 200 || strings.Contains(w.Body.String(), digestPNGPath) || strings.Contains(w.Body.String(), "Aarhus: the last 7 days") {
		t.Fatalf("off: HTTP %d, want the site preview", w.Code)
	}
	if card := dagiGet(t, router, digestPNGPath+"?digest=kommune:0751"); card.Code != 404 {
		t.Fatalf("off: card HTTP %d, want 404", card.Code)
	}
	if sc := s.shareClientConfig(); sc != nil && sc.Digest {
		t.Fatal("off: client config offers digest links")
	}
	enableDigestShare(s)
	if sc := s.shareClientConfig(); sc == nil || !sc.Digest || sc.Card == nil {
		t.Fatalf("on: client config %+v", sc)
	}
}

// F3: every request that has to build a digest is charged to the client's
// budget, and so is one that has to draw a card; a digest under 60 s old
// is reused uncharged. With the limiter removed this test fails.
func TestDigestShareChargesEveryBuild(t *testing.T) {
	one := 1
	cfg := digestScopeConfig()
	cfg.DHM.Profile.RateLimitPerMin = &one
	s, _ := newDigestScopeServer(t, cfg)
	enableDigestShare(s)
	router := newHTTPRouter(s, NewHub(), sharePublicDir)
	if w := dagiGet(t, router, "/p?digest=kommune:0751"); w.Code != 200 || !strings.Contains(w.Body.String(), digestPNGPath) {
		t.Fatalf("first build HTTP %d", w.Code)
	}
	if w := dagiGet(t, router, "/p?digest=kommune:0751"); w.Code != 200 || !strings.Contains(w.Body.String(), digestPNGPath) {
		t.Fatalf("reused digest HTTP %d, want 200 uncharged", w.Code)
	}
	w := dagiGet(t, router, "/p?digest=landsdel:"+dagiLandsdelOestjylland)
	if w.Code != 429 || w.Header().Get("Retry-After") == "" || strings.Contains(w.Body.String(), digestPNGPath) {
		t.Fatalf("second build: HTTP %d, want 429 with the site preview", w.Code)
	}
	if card := dagiGet(t, router, digestPNGPath+"?digest=region:1082"); card.Code != 429 || card.Header().Get("X-CoreScope-Card") != "refused" {
		t.Fatalf("card that has to build: HTTP %d, want 429", card.Code)
	}
	if card := dagiGet(t, router, digestPNGPath+"?digest=kommune:0751"); card.Code != 429 {
		t.Fatalf("card that has to be drawn: HTTP %d, want 429", card.Code)
	}
	other := httptest.NewRequest("GET", digestPNGPath+"?digest=kommune:0751", nil)
	other.RemoteAddr = "198.51.100.7:1"
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, other)
	if rec.Code != 200 || rec.Header().Get("X-CoreScope-Card") != "miss" {
		t.Fatalf("another client: HTTP %d", rec.Code)
	}
}

// F3: one scope's digest is reused for 60 s, then built again.
func TestDigestShareReusesDigestFor60s(t *testing.T) {
	s, _ := newDigestScopeServer(t, digestScopeConfig())
	c := enableDigestShare(s)
	router := newHTTPRouter(s, NewHub(), sharePublicDir)
	start := time.Now()
	now := start
	c.now = func() time.Time { return now }
	dagiGet(t, router, "/p?digest=kommune:0751")
	first := c.entries["kommune:0751"]
	if first == nil || !first.srcAt.Equal(start.UTC()) {
		t.Fatal("first build not kept")
	}
	now = start.Add(59 * time.Second)
	dagiGet(t, router, "/p?digest=kommune:0751")
	if !c.entries["kommune:0751"].srcAt.Equal(start.UTC()) {
		t.Fatal("rebuilt under 60 s")
	}
	now = start.Add(60 * time.Second)
	dagiGet(t, router, "/p?digest=kommune:0751")
	if !c.entries["kommune:0751"].srcAt.Equal(now.UTC()) {
		t.Fatal("not rebuilt at 60 s")
	}
	if len(c.entries) != 1 {
		t.Fatalf("%d entries for one scope", len(c.entries))
	}
}

// N2: the card's numbers are the page's, for the whole network, a region,
// a landsdel and a kommune.
func TestDigestShareCardEqualsPage(t *testing.T) {
	s, _ := newDigestScopeServer(t, digestScopeConfig())
	enableDigestShare(s)
	router := newHTTPRouter(s, NewHub(), sharePublicDir)
	for _, tc := range []struct{ share, query string }{
		{"dk", ""},
		{"region:1082", "?dkregion=1082"},
		{"landsdel:" + dagiLandsdelOestjylland, "?landsdel=" + dagiLandsdelOestjylland},
		{"kommune:0751", "?kommune=0751"},
	} {
		d := digestGet(t, router, tc.query)
		if d.NewNodes == 0 || d.GoneQuiet == nil {
			t.Fatalf("%s: the fixture has nothing to compare: %+v", tc.share, d)
		}
		want := digestCardProjection(&d, time.Now().UTC(), s.digestCards.names)
		body := dagiGet(t, router, "/p?digest="+tc.share).Body.String()
		for _, part := range append(want.Counts[:], want.Title, want.Busiest, want.PassedOn) {
			if part != "" && !strings.Contains(body, html.EscapeString(part)) {
				t.Errorf("%s: the card is missing the page's %q", tc.share, part)
			}
		}
	}
}

// F3: digest work never takes every shared render slot, and slots full is
// a 503 with the charge refunded.
func TestDigestCardSlotsLeaveOthersASlot(t *testing.T) {
	for n, want := range map[int]int{1: 1, 2: 1, 3: 1, 4: 2} {
		if got := digestCardSlots(dhm.NewAdmission(n)).Cap(); got != want {
			t.Errorf("%d shared slots: the digest may take %d, want %d", n, got, want)
		}
	}
	cfg := digestScopeConfig()
	cfg.Share.Areas.Enabled = true // a card built before: its slots are the shared ones
	s, _ := newDigestScopeServer(t, cfg)
	c := enableDigestShare(s)
	shared := s.areaCards.admit
	if shared == nil || c.admit.Cap() != digestCardSlots(shared).Cap() {
		t.Fatal("the digest has no share of the area card's slots")
	}
	if shared.Cap() >= 2 {
		var f dhm.Flight[int]
		release := make(chan struct{})
		var wg sync.WaitGroup
		for i := 0; i < c.admit.Cap(); i++ {
			wg.Add(1)
			go func(k string) {
				defer wg.Done()
				f.DoAdmitted(context.Background(), k, 0, c.admit, func(context.Context) (int, error) { <-release; return 0, nil })
			}(fmt.Sprint(i))
		}
		for deadline := time.Now().Add(5 * time.Second); c.admit.InUse() < c.admit.Cap(); {
			if time.Now().After(deadline) {
				t.Fatal("digest slots never filled")
			}
			time.Sleep(time.Millisecond)
		}
		if shared.InUse() >= shared.Cap() {
			t.Errorf("digest work holds all %d shared slots", shared.Cap())
		}
		close(release)
		wg.Wait()
	}

	one := 1
	cfg = digestScopeConfig()
	cfg.DHM.Profile.RateLimitPerMin = &one
	s, _ = newDigestScopeServer(t, cfg)
	c = enableDigestShare(s)
	router := newHTTPRouter(s, NewHub(), sharePublicDir)
	c.admit = dhm.NewAdmission(1)
	var f dhm.Flight[int]
	release, started := make(chan struct{}), make(chan struct{})
	go f.DoAdmitted(context.Background(), "hold", 0, c.admit, func(context.Context) (int, error) { close(started); <-release; return 0, nil })
	<-started
	if w := dagiGet(t, router, "/p?digest=kommune:0751"); w.Code != 503 || w.Header().Get("Retry-After") == "" {
		t.Fatalf("preview with slots full: HTTP %d, want 503", w.Code)
	}
	if w := dagiGet(t, router, digestPNGPath+"?digest=kommune:0751"); w.Code != 503 {
		t.Fatalf("card with slots full: HTTP %d, want 503", w.Code)
	}
	close(release)
	for deadline := time.Now().Add(5 * time.Second); c.admit.InUse() > 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("slot never returned")
		}
	}
	if w := dagiGet(t, router, "/p?digest=kommune:0751"); w.Code != 200 || !strings.Contains(w.Body.String(), digestPNGPath) {
		t.Fatalf("after the refunds: HTTP %d, want 200", w.Code)
	}
}
