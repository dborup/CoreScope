package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// #1389 M1: the silence detector of the hidden trial log, on a fake clock.
// Every test drives it the way the runner does: one tick a minute, fed the
// node rows whose last_seen changed.

var stBase = time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

const (
	stLat = 56.1360 // Herning
	stLon = 8.9760
	stKm  = 0.009 // about 1 km of latitude
)

type stNode struct {
	pk, name, role string
	lat, lon       float64
	every          int // minutes between two last-heard updates
	stopAt         int // minute after which it is not heard (0: never stops)
	resumeAt       int // minute it is heard again after stopping (0: never)
	last           time.Time
}

type stFix struct {
	t      *testing.T
	d      *silenceDetector
	nodes  []*stNode
	minute int
	opened []*silenceEntry
	ended  []silenceEnd
	status silenceStatus
}

func stSettings(mod func(*silencetrial.Settings)) silencetrial.Settings {
	s := silencetrial.Defaults()
	s.Enabled = true
	s.WarmupMinutes = 30
	if mod != nil {
		mod(&s)
	}
	return s
}

func newSTFix(t *testing.T, mod func(*silencetrial.Settings), vis ownertrend.Visibility) *stFix {
	t.Helper()
	return &stFix{t: t, d: newSilenceDetector(stSettings(mod), vis, stBase)}
}

func (f *stFix) node(pk string, dLatKm, dLonKm float64, every int) *stNode {
	n := &stNode{pk: pk, name: "DK_7400_" + pk, role: "repeater",
		lat: stLat + dLatKm*stKm, lon: stLon + dLonKm*stKm/0.558, every: every}
	f.nodes = append(f.nodes, n)
	return n
}

// controls adds n busy repeaters far from everything else, so the national
// guard sees enough sensors.
func (f *stFix) controls(n int) {
	for i := 0; i < n; i++ {
		f.node(fmt.Sprintf("ctrl%02d", i), 60+float64(i)*10, 0, 5)
	}
}

func (f *stFix) heard(n *stNode, m int) bool {
	if n.stopAt > 0 && m > n.stopAt && (n.resumeAt == 0 || m < n.resumeAt) {
		return false
	}
	if n.resumeAt > 0 && m == n.resumeAt {
		return true
	}
	return m%n.every == 0
}

// run ticks the detector once a minute until minute end.
func (f *stFix) run(end int) {
	f.t.Helper()
	for ; f.minute <= end; f.minute++ {
		now := stBase.Add(time.Duration(f.minute) * time.Minute)
		var rows []silenceNodeRow
		for _, n := range f.nodes {
			if f.heard(n, f.minute) {
				n.last = now
			}
			if n.last.IsZero() {
				continue
			}
			// The runner re-reads ten minutes of changes; rows seen twice
			// must be harmless, so feed every node heard in that window.
			if now.Sub(n.last) <= 10*time.Minute {
				rows = append(rows, silenceNodeRow{PubKey: n.pk, Name: n.name, Role: n.role,
					Lat: n.lat, Lon: n.lon, HasPos: true, LastSeen: n.last.Format(time.RFC3339)})
			}
		}
		res := f.d.tick(rows, now)
		for _, e := range res.Opened {
			e.ID = int64(len(f.opened) + 1)
		}
		f.opened = append(f.opened, res.Opened...)
		f.ended = append(f.ended, res.Ended...)
		f.status = res.Status
	}
}

func (f *stFix) groups() []*silenceEntry {
	var out []*silenceEntry
	for _, e := range f.opened {
		if e.Kind == silencetrial.KindGroup {
			out = append(out, e)
		}
	}
	return out
}

func memberKeys(e *silenceEntry) string {
	var ks []string
	for _, m := range e.Members {
		ks = append(ks, m.PubKey)
	}
	return strings.Join(ks, ",")
}

// The base scene: two repeaters at one site (100 m apart) and a third at a
// second site 1.5 km away go quiet together at minute 100; two busy
// neighbours 2 km away keep talking; 15 far controls keep the national guard
// quiet (3 of 20 overdue is 15 %).
func stScene(t *testing.T, mod func(*silencetrial.Settings)) (*stFix, []*stNode) {
	f := newSTFix(t, mod, ownertrend.Visibility{})
	a := f.node("aaaa", 0, 0, 5)
	b := f.node("bbbb", 0.1, 0, 5)
	c := f.node("cccc", 1.5, 0, 5)
	f.node("dddd", -2, 0, 5)
	f.node("eeee", 0, 2, 5)
	f.controls(15)
	for _, n := range []*stNode{a, b, c} {
		n.stopAt = 100
	}
	return f, []*stNode{a, b, c}
}

func TestSilenceGroupOpensForThreeRepeatersFromTwoSites1389(t *testing.T) {
	f, _ := stScene(t, nil)
	f.run(140)
	if len(f.groups()) != 0 {
		t.Fatalf("a group opened before the members were overdue (45 min): %+v", f.groups()[0])
	}
	f.run(150)
	g := f.groups()
	if len(g) != 1 {
		t.Fatalf("want one group, got %d", len(g))
	}
	e := g[0]
	if e.Repeaters != 3 || e.Sites != 2 || memberKeys(e) != "aaaa,bbbb,cccc" {
		t.Fatalf("group = repeaters %d sites %d members %s", e.Repeaters, e.Sites, memberKeys(e))
	}
	if want := stBase.Add(100 * time.Minute); !e.Since.Equal(want) {
		t.Fatalf("since = %v, want %v", e.Since, want)
	}
	if e.StillHeard != 2 || len(e.Heard) != 2 {
		t.Fatalf("still heard = %d (%d listed), want the 2 busy neighbours", e.StillHeard, len(e.Heard))
	}
	if e.SpreadSec != 0 {
		t.Fatalf("spread = %d", e.SpreadSec)
	}
	for _, m := range append(append([]silenceEntryNode{}, e.Members...), e.Heard...) {
		if m.NormalGapSec != 300 || m.Lat == 0 || m.Lon == 0 || m.Name == "" {
			t.Fatalf("node row %+v: want its 5-min normal gap, position and name", m)
		}
	}
	if f.status.Sensors != 20 || f.status.Overdue != 3 || f.status.NetworkWide || f.status.WarmingUp {
		t.Fatalf("status = %+v", f.status)
	}
	f.run(200)
	if len(f.groups()) != 1 {
		t.Fatalf("the same silence opened %d groups", len(f.groups()))
	}
}

func TestSilenceOneSilentRepeaterOpensNothing1389(t *testing.T) {
	f := newSTFix(t, nil, ownertrend.Visibility{})
	a := f.node("aaaa", 0, 0, 5)
	f.node("bbbb", 0.1, 0, 5)
	f.node("cccc", 1.5, 0, 5)
	f.controls(15)
	a.stopAt = 100
	f.run(240)
	if len(f.opened) != 0 {
		t.Fatalf("one silent repeater opened %d entries", len(f.opened))
	}
	if f.status.Overdue != 1 {
		t.Fatalf("overdue = %d, want 1", f.status.Overdue)
	}
}

func TestSilenceThreeAtOneSiteOpenNothing1389(t *testing.T) {
	f := newSTFix(t, nil, ownertrend.Visibility{})
	for i, pk := range []string{"aaaa", "bbbb", "cccc"} {
		n := f.node(pk, float64(i)*0.1, 0, 5) // 0, 100 and 200 m: one house
		n.stopAt = 100
	}
	f.controls(17)
	f.run(240)
	if len(f.opened) != 0 {
		t.Fatalf("three repeaters at one site opened %+v", f.opened[0])
	}
}

func TestSilenceSpreadOverWindowOpensNothing1389(t *testing.T) {
	f, ns := stScene(t, nil)
	ns[2].stopAt = 125 // 25 min after the others; the window is 20
	f.run(260)
	if len(f.groups()) != 0 {
		t.Fatalf("members 25 min apart opened %s", memberKeys(f.groups()[0]))
	}
}

func TestSilenceFarApartOpensNothing1389(t *testing.T) {
	f, ns := stScene(t, nil)
	ns[2].lat = stLat + 4*stKm // 4 km away; the radius is 3
	f.run(240)
	if len(f.groups()) != 0 {
		t.Fatalf("members 4 km apart opened %s", memberKeys(f.groups()[0]))
	}
}

func TestSilenceQuietRepeaterIsNoSensor1389(t *testing.T) {
	f, ns := stScene(t, nil)
	ns[2].every = 30 // heard every 30 min: its silence means nothing
	f.run(300)
	if len(f.groups()) != 0 {
		t.Fatalf("a quiet repeater made a group: %s", memberKeys(f.groups()[0]))
	}
	if f.status.Sensors != 19 {
		t.Fatalf("sensors = %d, want 19 (the quiet one is not watched)", f.status.Sensors)
	}
}

func TestSilenceIgnoresOtherRolesAndUnpositioned1389(t *testing.T) {
	f, ns := stScene(t, nil)
	ns[1].role = "companion"
	f.run(240)
	if len(f.groups()) != 0 {
		t.Fatalf("a companion counted: %s", memberKeys(f.groups()[0]))
	}
	g, ms := stScene(t, nil)
	ms[1].lat, ms[1].lon = 0, 0
	g.run(240)
	if len(g.groups()) != 0 {
		t.Fatalf("a repeater without a position counted: %s", memberKeys(g.groups()[0]))
	}
}

func TestSilenceNationalGuard1389(t *testing.T) {
	f, ns := stScene(t, nil)
	// Six of 20 sensors overdue is 30 %: ingestor or broker trouble.
	for _, pk := range []string{"ctrl00", "ctrl01", "ctrl02"} {
		for _, n := range f.nodes {
			if n.pk == pk {
				n.stopAt = 100
				n.resumeAt = 200
			}
		}
	}
	for _, n := range ns {
		n.resumeAt = 200
	}
	f.run(190)
	if len(f.groups()) != 0 {
		t.Fatalf("a group opened while the guard held: %s", memberKeys(f.groups()[0]))
	}
	if len(f.opened) != 1 || f.opened[0].Kind != silencetrial.KindNetworkWide {
		t.Fatalf("want one network-wide entry, got %+v", f.opened)
	}
	w := f.opened[0]
	if w.Repeaters != 6 || w.StillHeard != 14 || len(w.Members) != 0 {
		t.Fatalf("network-wide entry = overdue %d still heard %d members %d", w.Repeaters, w.StillHeard, len(w.Members))
	}
	if !f.status.NetworkWide {
		t.Fatal("status must say network-wide")
	}
	f.run(210)
	if len(f.ended) != 1 || f.ended[0].Entry != w || f.ended[0].Reason != silencetrial.EndCleared {
		t.Fatalf("want the network-wide entry ended as cleared, got %+v", f.ended)
	}
}

func TestSilenceWarmupOpensNothing1389(t *testing.T) {
	f, _ := stScene(t, func(s *silencetrial.Settings) { s.WarmupMinutes = 240 })
	f.run(230)
	if len(f.opened) != 0 {
		t.Fatalf("an entry opened during the warm-up: %+v", f.opened[0])
	}
	if !f.status.WarmingUp {
		t.Fatal("status must say warming up")
	}
	f.run(245)
	if len(f.groups()) != 1 {
		t.Fatalf("after the warm-up the standing silence must open its group, got %d", len(f.groups()))
	}
}

func TestSilenceGroupEndsWhenAMemberIsHeardAgain1389(t *testing.T) {
	f, ns := stScene(t, nil)
	g := f.node("gggg", 1.6, 0.1, 5) // a fourth member at the second site
	g.stopAt = 100
	ns[0].resumeAt = 170
	f.run(169)
	if len(f.groups()) != 1 || f.groups()[0].Repeaters != 4 {
		t.Fatalf("want one group of 4, got %+v", f.groups())
	}
	f.run(171)
	if len(f.ended) != 1 || f.ended[0].Reason != silencetrial.EndHeardAgain {
		t.Fatalf("want the group ended as heard again, got %+v", f.ended)
	}
	if want := stBase.Add(170 * time.Minute); !f.ended[0].At.Equal(want) {
		t.Fatalf("ended at %v, want the member's new last heard %v", f.ended[0].At, want)
	}
	// bbbb, cccc and gggg are still silent: 3 repeaters at 2 sites. Their
	// silence was logged once; it must not open a second entry.
	f.run(300)
	if len(f.groups()) != 1 {
		t.Fatalf("the rest of an ended group reopened as %d groups", len(f.groups()))
	}
}

func TestSilenceOpenGroupTimesOut1389(t *testing.T) {
	f, _ := stScene(t, func(s *silencetrial.Settings) { s.MaxSilenceHours = 2 })
	f.run(219)
	if len(f.groups()) != 1 || len(f.ended) != 0 {
		t.Fatalf("want one open group, got %d opened, %d ended", len(f.groups()), len(f.ended))
	}
	f.run(222)
	if len(f.ended) != 1 || f.ended[0].Reason != silencetrial.EndTimeout {
		t.Fatalf("want the group timed out after maxSilenceHours, got %+v", f.ended)
	}
	if f.status.Sensors != 17 {
		t.Fatalf("sensors = %d: repeaters silent past maxSilenceHours are no sensors", f.status.Sensors)
	}
}

func TestSilenceHiddenIdentitiesAreLeftOut1389(t *testing.T) {
	vis := ownertrend.NewVisibility([]string{"AAAA"}, nil, []string{"🚫"})
	f := newSTFix(t, nil, vis)
	a := f.node("aaaa", 0, 0, 5)
	b := f.node("bbbb", 0.1, 0, 5)
	c := f.node("cccc", 1.5, 0, 5)
	h := f.node("hhhh", 1.6, 0, 5)
	h.name = "🚫 private"
	x := f.node("xxxx", 0.2, 0, 5)
	f.controls(15)
	for _, n := range []*stNode{a, b, c, h, x} {
		n.stopAt = 100
	}
	f.run(160)
	g := f.groups()
	if len(g) != 1 || memberKeys(g[0]) != "bbbb,cccc,xxxx" {
		t.Fatalf("want a group of the visible members only, got %+v", g)
	}
	if f.status.Sensors != 18 {
		t.Fatalf("sensors = %d: hidden identities must not be watched", f.status.Sensors)
	}
}

func TestSilenceSensorMapIsBounded1389(t *testing.T) {
	d := newSilenceDetector(stSettings(nil), ownertrend.Visibility{}, stBase)
	d.maxSensors = 50
	var rows []silenceNodeRow
	for i := 0; i < 120; i++ {
		rows = append(rows, silenceNodeRow{PubKey: fmt.Sprintf("%04x", i), Role: "repeater", HasPos: true,
			Lat: stLat, Lon: stLon + float64(i)*0.1,
			LastSeen: stBase.Add(time.Duration(i) * time.Second).Format(time.RFC3339)})
	}
	d.tick(rows, stBase.Add(5*time.Minute))
	if len(d.sensors) > 50 {
		t.Fatalf("sensor map holds %d, cap 50", len(d.sensors))
	}
	if _, ok := d.sensors["0077"]; !ok {
		t.Fatal("eviction must keep the most recently heard")
	}
}

func TestSilenceFutureAndBadTimestampsAreIgnored1389(t *testing.T) {
	d := newSilenceDetector(stSettings(nil), ownertrend.Visibility{}, stBase)
	now := stBase.Add(time.Hour)
	d.tick([]silenceNodeRow{
		{PubKey: "aaaa", Role: "repeater", HasPos: true, Lat: stLat, Lon: stLon, LastSeen: now.Add(time.Hour).Format(time.RFC3339)},
		{PubKey: "bbbb", Role: "repeater", HasPos: true, Lat: stLat, Lon: stLon, LastSeen: "yesterday"},
		{PubKey: "cccc", Role: "Repeater", HasPos: true, Lat: stLat, Lon: stLon, LastSeen: "2026-12-20 12:59:00"},
	}, now)
	if _, ok := d.sensors["aaaa"]; ok {
		t.Fatal("a last_seen an hour in the future must be ignored")
	}
	if _, ok := d.sensors["bbbb"]; ok {
		t.Fatal("an unparsable last_seen must be ignored")
	}
	if s, ok := d.sensors["cccc"]; !ok || s.last != stBase.Add(59*time.Minute).UnixMilli() {
		t.Fatal("the SQLite timestamp format and a capitalised role must be read")
	}
}

func TestSilenceNormalGapIsTheNinetiethPercentile1389(t *testing.T) {
	var s silenceSensor
	for _, g := range []uint32{300, 300, 300, 300, 300, 300, 300, 300, 300, 300, 300, 300, 300, 300, 900, 3600} {
		s.pushGap(g)
	}
	if s.normalGap != 900 {
		t.Fatalf("normal gap = %d, want 900 (nearest-rank p90 of 16)", s.normalGap)
	}
	for i := 0; i < 16; i++ {
		s.pushGap(600)
	}
	if s.normalGap != 600 || s.n != 16 {
		t.Fatalf("the ring must keep only the last 16 gaps: normal %d n %d", s.normalGap, s.n)
	}
}

// Review F2: a silence the national guard logged is logged; when the guard
// clears, the sensors not yet heard back must not open groups.
func TestSilenceGuardClearingOpensNoGroups1389(t *testing.T) {
	f, _ := stScene(t, nil)
	for _, pk := range []string{"ctrl00", "ctrl01", "ctrl02"} {
		for _, n := range f.nodes {
			if n.pk == pk {
				n.stopAt, n.resumeAt = 100, 200
			}
		}
	}
	// aaaa, bbbb and cccc stay silent after the guard clears at 200.
	f.run(260)
	if len(f.ended) != 1 || f.ended[0].Reason != silencetrial.EndCleared {
		t.Fatalf("want the guard cleared, got %+v", f.ended)
	}
	if len(f.groups()) != 0 {
		t.Fatalf("the guard's silence reopened as a group: %s", memberKeys(f.groups()[0]))
	}
}

// Review F4: a network-wide entry ends only when sensors are heard, or
// after maxSilenceHours, never because every sensor aged out.
func TestSilenceGuardTimesOutInsteadOfClearing1389(t *testing.T) {
	f, ns := stScene(t, func(s *silencetrial.Settings) { s.MaxSilenceHours = 2 })
	for _, n := range f.nodes {
		n.stopAt = 100
	}
	_ = ns
	f.run(400)
	if len(f.opened) != 1 || f.opened[0].Kind != silencetrial.KindNetworkWide {
		t.Fatalf("want one network-wide entry, got %+v", f.opened)
	}
	if len(f.ended) != 1 || f.ended[0].Reason != silencetrial.EndTimeout {
		t.Fatalf("an outage that outlived maxSilenceHours must time out, got %+v", f.ended)
	}
	if len(f.groups()) != 0 {
		t.Fatal("no group may open after the guard's timeout")
	}
}

// Review F6: the listed sensors still heard are the same every run.
func TestSilenceStillHeardListIsDeterministic1389(t *testing.T) {
	var first string
	for run := 0; run < 5; run++ {
		f, _ := stScene(t, nil)
		for i := 0; i < 60; i++ { // more neighbours than the list holds
			f.node(fmt.Sprintf("n%03d", i), -1-float64(i%6)*0.2, float64(i/6)*0.2, 5)
		}
		f.controls(60) // keep the guard quiet
		f.run(150)
		g := f.groups()
		if len(g) != 1 || g[0].StillHeard <= silenceMaxHeard || len(g[0].Heard) != silenceMaxHeard {
			t.Fatalf("run %d: %+v", run, g)
		}
		var ks []string
		for _, h := range g[0].Heard {
			ks = append(ks, h.PubKey)
		}
		got := strings.Join(ks, ",")
		if run == 0 {
			first = got
		} else if got != first {
			t.Fatalf("run %d listed other nodes:\n%s\n%s", run, got, first)
		}
	}
}
