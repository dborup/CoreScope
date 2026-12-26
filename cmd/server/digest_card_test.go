package main

import (
	"bytes"
	"fmt"
	"html"
	"image/png"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/meshcore-analyzer/cardkit"
	"github.com/meshcore-analyzer/dhm"
)

var digestOGImage = regexp.MustCompile(`<meta property="og:image" content="([^"]+)"`)

func TestDigestSharePreviewAndPNG(t *testing.T) {
	s, _ := newDigestScopeServer(t, digestScopeConfig())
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
	router := newHTTPRouter(w.srv, NewHub(), sharePublicDir)
	const share = "/p?digest=kommune:0751"
	before := dagiGet(t, router, share).Body.String()
	if !strings.Contains(before, "Busiest repeater: Aarhus C") {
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
	after := dagiGet(t, router, share).Body.String()
	if strings.Contains(after, "Busiest repeater: Aarhus C") || strings.Contains(after, "zzHidden live rename") || !strings.Contains(after, "Busiest repeater: Aarhus N") {
		t.Fatal("leader was not re-filtered on the preview")
	}
	current := dagiGet(t, router, img.RequestURI())
	if current.Code != 200 || current.Header().Get("X-CoreScope-Card") != "miss" || bytes.Equal(old.Body.Bytes(), current.Body.Bytes()) {
		t.Fatalf("old image URL returned stale card, HTTP %d headers %v", current.Code, current.Header())
	}
	w.srv.cfg.SetNodeBlacklist([]string{pk1002(n1002AarN)})
	bl := dagiGet(t, router, share).Body.String()
	if strings.Contains(bl, "Busiest repeater: Aarhus") {
		t.Fatal("blacklisted leader still appears in the preview")
	}
	blocked := dagiGet(t, router, img.RequestURI())
	if blocked.Code != 200 || bytes.Equal(blocked.Body.Bytes(), current.Body.Bytes()) || bytes.Equal(blocked.Body.Bytes(), old.Body.Bytes()) {
		t.Fatal("old image served a previously visible leader after a blacklist change")
	}
}

func TestDigestShareCachedHiddenQuietRepeater(t *testing.T) {
	w := newWorldM2(t, cfgM2())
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
		in.Date != "Made 27 Dec 2026 (UTC)" || in.Busiest != "Busiest repeater" || in.PassedOn != "6 passed on in less than 24 h of data" {
		t.Fatalf("capped card %+v", in)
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
		s.digestCards.cache = dhm.NewCache[string](digestCardEntries, digestCardEntries*digestCardMaxBytes, digestCardTTL)
		site = append(site, measure("/p?digest=kommune:0751", ""))
		cold = append(cold, measure(target, "miss"))
		warm = append(warm, measure(target, "hit"))
	}
	for _, a := range [][]time.Duration{site, cold, warm} {
		sort.Slice(a, func(i, j int) bool { return a[i] < a[j] })
	}
	t.Logf("median of %d with warm DB, including visibility and digest DB work: /p HTML %v, PNG cold %v, PNG warm %v", samples, site[samples/2], cold[samples/2], warm[samples/2])
}
