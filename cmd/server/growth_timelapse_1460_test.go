package main

// #1460 — the timelapse GIF follows every setting chosen on the page: the
// node types (role), the range (range), day steps (step=day) and the
// article milestones (growth.events). Parsing and normalising (one cache
// key and one file name per picture), counts per role and range against a
// hand-counted fixture, the milestones' validated list, a GIF over the
// size budget as a clean answer, and the limits with the new keys.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/timelapse"
)

// seedTimelapse1460 is seedTimelapse1038 (today Tuesday 15 December 2026)
// and four more Danish nodes: a repeater first heard today, a sensor, a
// repeater first heard before every range (10 September) and a node of no
// known role.
//
// The drawable nodes, foreign off:
//
//	dd01 repeater  Aalborg     3 Sep .. 14 Dec
//	dd02 companion Copenhagen  2 Nov .. 10 Dec
//	dd03 repeater  Aalborg     5 Oct .. 20 Oct (inactive_nodes)
//	dd04 room      Copenhagen  1 Dec .. 15 Dec
//	ee01 repeater  Aalborg    15 Dec .. 15 Dec
//	ee02 sensor    Copenhagen 20 Nov .. 15 Dec
//	ee03 repeater  Copenhagen 10 Sep .. 15 Dec
//	ee04 (none)    Aalborg     1 Nov .. 15 Dec
//
// and with foreign=1 dd05, a repeater in Flensburg, 7 Nov .. 15 Dec.
func seedTimelapse1460(w *timelapseWorld) {
	seedTimelapse1038(w)
	w.tlNode("nodes", "ee01", "R new", "repeater", aalborgLat, aalborgLon, "2026-12-15T08:00:00Z", "2026-12-15T09:00:00Z", false)
	w.tlNode("nodes", "ee02", "Sensor", "sensor", copenhagenLat, copenhagenLon, "2026-11-20T10:00:00Z", "2026-12-15T10:00:00Z", false)
	w.tlNode("nodes", "ee03", "R old", "repeater", copenhagenLat, copenhagenLon, "2026-09-10T10:00:00Z", "2026-12-15T10:00:00Z", false)
	w.tlNode("nodes", "ee04", "Unknown", "", aalborgLat, aalborgLon, "2026-11-01T10:00:00Z", "2026-12-15T10:00:00Z", false)
}

// gifComments1460 is the GIF's comment extensions: one per frame,
// "frame=k lo=… hi=… active=N new=M" (internal/timelapse frameComment).
func gifComments1460(t *testing.T, b []byte) []string {
	t.Helper()
	if len(b) < 13 || string(b[:6]) != "GIF89a" {
		t.Fatalf("not a GIF89a: %q", b[:min(len(b), 6)])
	}
	i := 13
	if b[10]&0x80 != 0 {
		i += 3 << (b[10]&7 + 1)
	}
	var out []string
	blocks := func() []byte {
		var data []byte
		for b[i] != 0 {
			data = append(data, b[i+1:i+1+int(b[i])]...)
			i += int(b[i]) + 1
		}
		i++
		return data
	}
	for {
		switch b[i] {
		case 0x3B:
			return out
		case 0x21:
			label := b[i+1]
			i += 2
			if data := blocks(); label == 0xFE {
				out = append(out, string(data))
			}
		case 0x2C:
			i += 11
			blocks()
		default:
			t.Fatalf("bad GIF block %#x at %d", b[i], i)
		}
	}
}

// Parsing: every new key read once, unknown or crafted values the
// default, the node types in a fixed order with duplicates dropped, all
// four (or none known) no filter, observers no node type. The file name is
// built from the parsed values only.
func TestGrowthTimelapse_NewKeysParse_1460(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1460(w)
	for _, c := range []struct {
		q     string
		step  timelapse.Step
		roles string
		rng   int
		file  string
	}{
		{"", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?step=day", timelapse.Day, "", 0, "network-growth-day.gif"},
		{"?role=repeater&range=90d&step=day", timelapse.Day, "repeater", 90, "network-growth-repeater-90d-day.gif"},
		{"?role=room,repeater", timelapse.Week, "repeater,room", 0, "network-growth-repeater-room-week.gif"},
		{"?role=repeater,room,repeater", timelapse.Week, "repeater,room", 0, "network-growth-repeater-room-week.gif"},
		{"?role=sensor,companion,room,repeater", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?role=repeater,companion,room,sensor,observer", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?role=sensor,observer", timelapse.Week, "sensor", 0, "network-growth-sensor-week.gif"},
		{"?role=observer", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?role=bogus,<script>", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?role=repeater&role=room", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?role=REPEATER", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?role=" + strings.Repeat("repeater,", 10), timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?range=30d", timelapse.Week, "", 30, "network-growth-30d-week.gif"},
		{"?range=1y&step=month", timelapse.Month, "", 365, "network-growth-1y-month.gif"},
		{"?range=all", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?range=7d", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?range=1Y", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?range=90d&range=30d", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?step=DAY", timelapse.Week, "", 0, "network-growth-week.gif"},
		{"?scope=area:0101&role=room&range=1y&step=month&foreign=1", timelapse.Month, "room", 365, "network-growth-area-0101-room-1y-month.gif"},
		{"?role=companion&step=day&range=30d&foreign=1", timelapse.Day, "companion", 30, "network-growth-companion-30d-day-foreign.gif"},
	} {
		rec := w.get(c.q)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", c.q, rec.Code, rec.Body.String())
		}
		in := w.lastInput()
		if rec.Header().Get("X-CoreScope-Card") == "hit" {
			// A hit renders nothing: parse the request the way the
			// handler does instead.
			req := parseTimelapseRequest(httpQuery(t, c.q), w.srv.dagiIndex())
			in = timelapse.Input{Step: req.step, Roles: req.roleNames(), Range: req.rangeDays}
		}
		if in.Step != c.step || strings.Join(in.Roles, ",") != c.roles || in.Range != c.rng {
			t.Errorf("%s: step %d roles %q range %d; want %d %q %d", c.q, in.Step, strings.Join(in.Roles, ","), in.Range, c.step, c.roles, c.rng)
		}
		if got, want := rec.Header().Get("Content-Disposition"), `inline; filename="`+c.file+`"`; got != want {
			t.Errorf("%s: Content-Disposition %q, want %q", c.q, got, want)
		}
		if cd := rec.Header().Get("Content-Disposition"); strings.Contains(cd, "script") || strings.Contains(cd, "bogus") || strings.Contains(cd, "observer") {
			t.Errorf("%s: the request is echoed in %q", c.q, cd)
		}
	}
}

func httpQuery(t *testing.T, q string) map[string][]string {
	t.Helper()
	r, err := http.NewRequest("GET", timelapsePath1038+q, nil)
	if err != nil {
		t.Fatal(err)
	}
	return r.URL.Query()
}

// One picture, one cache key: the same choice spelled another way is a
// hit, never a second render; another choice is a miss.
func TestGrowthTimelapse_OneKeyPerPicture_1460(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1460(w)
	for i, c := range []struct{ q, want string }{
		{"?role=room,repeater&range=90d&step=day", "miss"},
		{"?step=day&range=90d&role=repeater,room", "hit"},
		{"?role=repeater,room,room&range=90d&step=day&utm_source=fb", "hit"},
		{"?role=repeater,room,observer&range=90d&step=day", "hit"},
		{"?role=repeater&range=90d&step=day", "miss"},
		{"", "miss"},
		{"?role=repeater,companion,room,sensor", "hit"},
		{"?range=all&step=week&foreign=0", "hit"},
		{"?role=observer&range=bogus", "hit"},
		{"?range=1y", "miss"},
		{"?scope=region:1081&role=repeater&foreign=1", "miss"},
		{"?scope=region:1081&role=repeater", "hit"},
	} {
		rec := w.get(c.q)
		if rec.Code != http.StatusOK {
			t.Fatalf("%d %s: %d", i, c.q, rec.Code)
		}
		if got := rec.Header().Get("X-CoreScope-Card"); got != c.want {
			t.Errorf("%d %s: %s, want %s", i, c.q, got, c.want)
		}
	}
	if n := w.renders.Load(); n != 5 {
		t.Errorf("%d renders, want 5 (one per picture)", n)
	}
}

// The counts per role and range, read from the GIF's frame comments,
// against the hand count in seedTimelapse1460's comment. A node first heard
// before the range is active in the first frame, never new.
func TestGrowthTimelapse_HandCounted_1460(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1460(w)
	for _, c := range []struct {
		q, nodes          string
		frames            int
		first, last, more string
	}{
		{
			// Repeaters, 90 days by day: 17 September .. 15 December.
			// dd01 and ee03 were first heard before the range: active, not
			// new, on its first day. dd01 was last heard yesterday; ee01 is
			// new today. dd03 is new on 5 October.
			q: "?role=repeater&range=90d&step=day", nodes: "repeater@09-03 repeater@09-10 repeater@10-05 repeater@12-15", frames: 90,
			first: "frame=0 lo=2026-09-17 hi=2026-09-17 active=2 new=0",
			last:  "frame=89 lo=2026-12-15 hi=2026-12-15 active=2 new=1",
			more:  "frame=18 lo=2026-10-05 hi=2026-10-05 active=3 new=1",
		},
		{
			// Repeaters and rooms with foreign nodes, 30 days by week: the
			// range starts Monday 16 November. The Flensburg repeater (7
			// Nov) and ee03 are active in the first week, not new; the
			// last week (14..20 Dec) has the room and ee01, ee01 new.
			q: "?role=room,repeater&range=30d&foreign=1", nodes: "repeater@09-03 repeater@09-10 repeater@10-05 repeater@11-07 repeater@12-15 room@12-01", frames: 5,
			first: "frame=0 lo=2026-11-16 hi=2026-11-22 active=3 new=0",
			last:  "frame=4 lo=2026-12-14 hi=2026-12-20 active=5 new=1",
		},
		{
			// Every type: the node of no known role is drawn and counted;
			// with a role filter it is not (the cases above).
			q: "?range=30d&step=month", nodes: "(none)@11-01 companion@11-02 repeater@09-03 repeater@09-10 repeater@10-05 repeater@12-15 room@12-01 sensor@11-20", frames: 2,
			first: "frame=0 lo=2026-11-01 hi=2026-11-30 active=5 new=3",
			last:  "frame=1 lo=2026-12-01 hi=2026-12-31 active=7 new=2",
		},
	} {
		rec := w.get(c.q)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: %d", c.q, rec.Code)
		}
		in := w.lastInput()
		// roles() writes a node of no known role as "@<day>".
		if got := strings.ReplaceAll(" "+roles(in), " @", " (none)@")[1:]; got != c.nodes {
			t.Errorf("%s: nodes %s, want %s", c.q, roles(in), c.nodes)
		}
		cm := gifComments1460(t, rec.Body.Bytes())
		if len(cm) != c.frames {
			t.Fatalf("%s: %d frames, want %d", c.q, len(cm), c.frames)
		}
		if cm[0] != c.first || cm[len(cm)-1] != c.last {
			t.Errorf("%s: first %q last %q; want %q and %q", c.q, cm[0], cm[len(cm)-1], c.first, c.last)
		}
		if c.more != "" && !strings.Contains(strings.Join(cm, "\n"), c.more) {
			t.Errorf("%s: no frame %q", c.q, c.more)
		}
	}
}

// The milestones are the validated growth.events list (an invalid entry is
// never drawn), by UTC day, with no link. They are part of the cache key:
// a list with another date or label is another key, a link changes
// nothing drawn and is the same key.
func TestGrowthTimelapse_Milestones_1460(t *testing.T) {
	cfg := cfg1038M6()
	var warned []string
	cfg.Growth = readGrowthConfig(json.RawMessage(`[
		{"date": "2026-12-10", "label": "Article in the local paper", "url": "https://example.org/a"},
		{"date": "2026-11-03", "label": "Launch"},
		{"date": "2026-13-40", "label": "Bad date"},
		{"date": "2026-12-01", "label": "Bad link", "url": "javascript:alert(1)"}
	]`), func(f string, a ...interface{}) { warned = append(warned, fmt.Sprintf(f, a...)) })
	if len(warned) != 2 {
		t.Fatalf("the config warned %d times, want 2 (the two invalid events): %v", len(warned), warned)
	}
	w := newTimelapseWorld(t, cfg, true)
	seedTimelapse1460(w)
	in, _ := w.ok("?range=90d&step=day")
	want := []timelapse.Milestone{{Day: timelapseDay(t, "2026-11-03"), Label: "Launch"}, {Day: timelapseDay(t, "2026-12-10"), Label: "Article in the local paper"}}
	if fmt.Sprint(in.Milestones) != fmt.Sprint(want) {
		t.Errorf("milestones %v, want %v", in.Milestones, want)
	}

	plain := timelapseEventsKey(nil)
	base := timelapseEventsKey(cfg.Growth.Events)
	if base == plain {
		t.Error("a list of milestones has the key of none")
	}
	alter := func(f func(e []GrowthEvent)) uint64 {
		e := append([]GrowthEvent(nil), cfg.Growth.Events...)
		f(e)
		return timelapseEventsKey(e)
	}
	if alter(func(e []GrowthEvent) { e[0].Label = "Launched" }) == base {
		t.Error("another label, the same key")
	}
	if alter(func(e []GrowthEvent) { e[0].Date = "2026-11-04" }) == base {
		t.Error("another date, the same key")
	}
	if alter(func(e []GrowthEvent) { e[1].URL = "https://example.org/b" }) != base {
		t.Error("another link (never drawn) is another key: one picture, two cache entries")
	}
	if got := w.srv.growthCards.timelapse.eventsKey; got != base {
		t.Errorf("the server's events key %d, want the list's %d", got, base)
	}
}

// A GIF over the size budget is a clean answer: a 500 in plain text, no
// GIF, no file name, nothing cached (the next request renders again).
func TestGrowthTimelapse_OverBudgetIsACleanAnswer_1460(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	seedTimelapse1460(w)
	w.srv.growthCards.timelapse.render = func(context.Context, timelapse.Input, timelapse.Options) ([]byte, error) {
		w.renders.Add(1)
		return nil, timelapse.ErrTooBig
	}
	for i := 0; i < 2; i++ {
		rec := w.get("?step=day&range=1y&foreign=1")
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("over the budget: %d, want 500", rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); strings.HasPrefix(ct, "image/") {
			t.Errorf("over the budget: Content-Type %q", ct)
		}
		if cd := rec.Header().Get("Content-Disposition"); cd != "" {
			t.Errorf("over the budget: Content-Disposition %q", cd)
		}
		if strings.HasPrefix(rec.Body.String(), "GIF") {
			t.Error("over the budget: a GIF body")
		}
		// The answer names the reason, not the generic internal error
		// (PR #1466 review, mutant M7).
		if body := rec.Body.String(); !strings.Contains(body, "timelapse over its size budget") || strings.Contains(body, "internal error") {
			t.Errorf("over the budget: body %q, want the size budget named", body)
		}
	}
	if n := w.renders.Load(); n != 2 {
		t.Errorf("%d renders, want 2 (a refusal is not cached)", n)
	}
}

// The limits hold with the new keys: distinct choices are distinct
// misses, still one render at a time, still charged to the client's
// per-IP budget; a hit is free.
func TestGrowthTimelapse_LimitsHoldForNewKeys_1460(t *testing.T) {
	one := 1
	cfg := cfg1038M6()
	cfg.DHM.Profile.RateLimitPerMin = &one
	w := newTimelapseWorld(t, cfg, true)
	seedTimelapse1460(w)
	started, release := w.holdRenders(func(timelapse.Input) []byte { return []byte("GIF89a") })
	held := make(chan int, 1)
	go func() { held <- w.getFrom("?role=repeater&range=90d&step=day", "192.0.2.50:1").Code }()
	<-started
	if rec := w.getFrom("?role=room&range=30d&step=day", "192.0.2.51:1"); rec.Code != http.StatusServiceUnavailable {
		t.Errorf("a second choice while one renders: %d, want 503 (one render at a time)", rec.Code)
	}
	close(release)
	if code := <-held; code != http.StatusOK {
		t.Fatalf("the held render: %d", code)
	}
	w.srv.growthCards.timelapse.render = timelapse.Render
	const c = "192.0.2.52:1"
	if rec := w.getFrom("?role=sensor&step=day", c); rec.Code != http.StatusOK {
		t.Fatalf("a client's first miss: %d", rec.Code)
	}
	if rec := w.getFrom("?step=day&role=sensor,sensor", c); rec.Code != http.StatusOK || rec.Header().Get("X-CoreScope-Card") != "hit" {
		t.Errorf("the same picture again: %d %s, want a free hit", rec.Code, rec.Header().Get("X-CoreScope-Card"))
	}
	if rec := w.getFrom("?role=companion&step=day", c); rec.Code != http.StatusTooManyRequests {
		t.Errorf("another choice within the minute: %d, want 429", rec.Code)
	}
	if timelapseCacheEntries != 16 || timelapseCacheBytes != 32<<20 || timelapseRenderSlots != 1 || timelapse.MaxFrames != 104 || timelapse.MaxBytes != 4<<20 {
		t.Errorf("limits %d entries, %d bytes, %d slots, %d frames, %d bytes per GIF; want 16, 32 MiB, 1, 104, 4 MiB",
			timelapseCacheEntries, timelapseCacheBytes, timelapseRenderSlots, timelapse.MaxFrames, timelapse.MaxBytes)
	}
}

// The plan's worst case through the server: 3,000 nodes, a tenth of them
// foreign near the border, by day over a year with foreign on: the newest
// 104 days, under the size budget. Logs the time of the miss (read and
// render) and the size.
func TestGrowthTimelapse_WorstCase_1460(t *testing.T) {
	w := newTimelapseWorld(t, cfg1038M6(), true)
	tx, err := w.srv.db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	towns := [][2]float64{{57.048, 9.919}, {55.676, 12.568}, {56.157, 10.211}, {55.403, 10.402}, {55.471, 8.452}, {56.460, 10.036}}
	foreign := [][2]float64{{54.7937, 9.4470}, {55.605, 13.003}}
	for i := 0; i < 3000; i++ {
		p := towns[i%len(towns)]
		if i%10 == 0 {
			p = foreign[i/10%len(foreign)]
		}
		lat, lon := p[0]+float64(i%97-48)*0.002, p[1]+float64(i%89-44)*0.003
		first := time.Date(2026, 7, 1, 10, 0, 0, 0, time.UTC).AddDate(0, 0, i*167/3000)
		last := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
		if i%3 == 2 {
			last = first.AddDate(0, 0, i%40)
		}
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			fmt.Sprintf("ff%062x", i), fmt.Sprintf("W%d", i), []string{"repeater", "repeater", "companion", "room", "sensor"}[i%5], lat, lon,
			first.Format(time.RFC3339), last.Format(time.RFC3339), i%10 == 0); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	rec := w.get("?step=day&range=1y&foreign=1")
	took := time.Since(start)
	if rec.Code != http.StatusOK {
		t.Fatalf("worst case: %d %s", rec.Code, rec.Body.String())
	}
	cm := gifComments1460(t, rec.Body.Bytes())
	if len(cm) != timelapse.MaxFrames || !strings.HasPrefix(cm[0], "frame=0 lo=2026-09-03 ") {
		t.Errorf("worst case: %d frames from %q, want the newest 104 days (from 3 September)", len(cm), cm[0])
	}
	if n := len(w.lastInput().Nodes); n != 3000 {
		t.Errorf("worst case: %d nodes in the input, want 3000", n)
	}
	if rec.Body.Len() > timelapse.MaxBytes {
		t.Errorf("worst case: %d bytes, over MaxBytes", rec.Body.Len())
	}
	t.Logf("worst case: 3,000 nodes (300 foreign), 104 day frames: %d bytes (%.2f MB), miss in %v", rec.Body.Len(), float64(rec.Body.Len())/(1<<20), took)
}
