package ownertrend

import (
	"math/rand"
	"reflect"
	"strings"
	"testing"
)

const day0 = int64(1764547200000) // 2025-12-01T00:00:00Z

func TestDayKeyAndParse(t *testing.T) {
	if got := DayKey(day0 + DayMs - 1); got != "2025-12-01" {
		t.Fatalf("DayKey(last ms) = %s", got)
	}
	if got := DayKey(day0 + DayMs); got != "2025-12-02" {
		t.Fatalf("DayKey(next midnight) = %s", got)
	}
	if got := DayStart(-1); got != -DayMs {
		t.Fatalf("DayStart(-1) = %d, want %d (floor, not truncation)", got, -DayMs)
	}
	if ms, ok := ParseDay("2025-12-01"); !ok || ms != day0 {
		t.Fatalf("ParseDay = %d %v", ms, ok)
	}
	for _, bad := range []string{"", "2025-12-1", "2025-13-01", "2025-12-01T00", "x"} {
		if _, ok := ParseDay(bad); ok {
			t.Fatalf("ParseDay(%q) ok", bad)
		}
	}
}

func TestActiveAtBoundaries(t *testing.T) {
	l := Link{Created: day0, Ended: day0 + DayMs}
	if l.ActiveAt(day0) {
		t.Fatal("a link is not active at the instant it is created")
	}
	if !l.ActiveAt(day0 + 1) {
		t.Fatal("active after it was created")
	}
	if !l.ActiveAt(day0 + DayMs) {
		t.Fatal("a link that ended at midnight counts on the day before")
	}
	if l.ActiveAt(day0 + DayMs + 1) {
		t.Fatal("not active after it ended")
	}
	if !(Link{Created: day0}).ActiveAt(day0 + 1000*DayMs) {
		t.Fatal("an active link (Ended 0) stays active")
	}
}

// An upgrade ends the self-reported link at the instant the verified one
// starts: one link on every day, never two.
func TestAtUpgradeCountsOnce(t *testing.T) {
	up := day0 + DayMs/2
	links := []Link{
		{AccountID: "a", PubKey: "n", Tier: "self_reported", Method: MethodAdminLogin, Created: day0 - DayMs, Ended: up},
		{AccountID: "a", PubKey: "n", Tier: TierVerified, Method: MethodManual, Created: up},
	}
	for _, at := range []int64{day0, up, up + 1, day0 + DayMs, day0 + 2*DayMs} {
		c := At(links, at)
		if c.Links != 1 || c.Owners != 1 || c.LinkedNodes != 1 {
			t.Fatalf("At(%d) = %+v, want one link", at, c)
		}
	}
	if c := At(links, day0+DayMs); c.Verified != 1 || c.SelfReported != 0 || c.Manual != 1 || c.AdminLogin != 0 {
		t.Fatalf("after the upgrade: %+v", c)
	}
	if c := At(links, up); c.Verified != 0 || c.SelfReported != 1 || c.AdminLogin != 1 {
		t.Fatalf("at the upgrade instant: %+v", c)
	}
	d := Daily(links, day0-2*DayMs, 4)
	for i, c := range d {
		want := 1
		if i == 0 {
			want = 0
		}
		if c.Links != want || c.Owners != want {
			t.Fatalf("Daily[%d] = %+v, want %d link(s)", i, c, want)
		}
	}
}

func TestAtSplitsTiersMethodsDistinct(t *testing.T) {
	links := []Link{
		{AccountID: "a", PubKey: "n1", Tier: TierVerified, Method: MethodManual, Created: 1},
		{AccountID: "a", PubKey: "n2", Tier: "self_reported", Method: MethodAdminLogin, Created: 1},
		{AccountID: "b", PubKey: "n1", Tier: "self_reported", Method: "browser", Created: 1},
		{AccountID: "c", PubKey: "n3", Tier: TierVerified, Method: MethodManual, Created: 1, Ended: 5},
	}
	got := At(links, 10)
	want := LinkCounts{Links: 3, Verified: 1, SelfReported: 2, Manual: 1, AdminLogin: 1, Owners: 2, LinkedNodes: 2}
	if got != want {
		t.Fatalf("At = %+v, want %+v", got, want)
	}
}

// Daily is At at the end of every day: the reconstruction the server serves
// and the snapshot the ingestor writes agree on every day (the hand-off).
func TestDailyMatchesAtRandom(t *testing.T) {
	r := rand.New(rand.NewSource(1114))
	for round := 0; round < 200; round++ {
		var links []Link
		for i, n := 0, r.Intn(40); i < n; i++ {
			created := day0 + int64(r.Intn(40)-10)*DayMs/2 + int64(r.Intn(3)-1)
			l := Link{
				AccountID: string(rune('a' + r.Intn(5))),
				PubKey:    string(rune('p' + r.Intn(6))),
				Tier:      []string{TierVerified, "self_reported"}[r.Intn(2)],
				Method:    []string{MethodManual, MethodAdminLogin, "browser"}[r.Intn(3)],
				Created:   created,
			}
			switch r.Intn(3) {
			case 0:
				l.Ended = created + int64(r.Intn(6))*DayMs/2
			case 1:
				l.Ended = DayStart(created) + int64(1+r.Intn(4))*DayMs // exactly a midnight
			}
			links = append(links, l)
		}
		first := day0 + int64(r.Intn(6)-3)*DayMs
		days := 1 + r.Intn(15)
		got := Daily(links, first, days)
		if len(got) != days {
			t.Fatalf("len = %d", len(got))
		}
		for i := range got {
			if want := At(links, first+int64(i+1)*DayMs); got[i] != want {
				t.Fatalf("round %d day %d: Daily %+v, At %+v\nlinks %+v", round, i, got[i], want, links)
			}
		}
	}
	if Daily(nil, day0, 0) != nil {
		t.Fatal("no days: nil")
	}
}

func TestThresholdsResolve(t *testing.T) {
	th := (*ThresholdConfig)(nil).Resolve()
	if th.InfraDegradedMs != 24*3600000 || th.InfraSilentMs != 72*3600000 || th.NodeDegradedMs != 3600000 || th.NodeSilentMs != 24*3600000 || th.ObserverOnlineMs != 0 {
		t.Fatalf("defaults %+v", th)
	}
	th = (&ThresholdConfig{InfraDegradedHours: 2, InfraSilentHours: 3, NodeDegradedHours: 0.5, NodeSilentHours: -1, ObserverOnlineMinutes: 5}).Resolve()
	if th.InfraDegradedMs != 2*3600000 || th.InfraSilentMs != 3*3600000 || th.NodeDegradedMs != 1800000 || th.NodeSilentMs != 24*3600000 || th.ObserverOnlineMs != 300000 {
		t.Fatalf("overrides %+v", th)
	}
}

func TestHealth(t *testing.T) {
	th := (*ThresholdConfig)(nil).Resolve()
	now := day0
	h := int64(3600000)
	obs := strings.Repeat("ab", 32)
	cases := []struct {
		role, pk string
		age      int64
		known    bool
		reports  map[string]int64
		want     string
	}{
		{"repeater", "x", 23 * h, true, nil, "active"},
		{"repeater", "x", 24 * h, true, nil, "degraded"},
		{"room", "x", 71 * h, true, nil, "degraded"},
		{"room", "x", 72 * h, true, nil, "silent"},
		// room_server takes the node thresholds, as on the server.
		{"room_server", "x", 2 * h, true, nil, "degraded"},
		{"room_server", "x", 30 * h, true, nil, "silent"},
		{"repeater", "x", 0, false, nil, "silent"},
		{"repeater", obs, 100 * h, true, map[string]int64{obs: now - 10*60000}, "active"},
		{"repeater", strings.ToUpper(obs), 100 * h, true, map[string]int64{obs: now - h - 29000}, "active"},
		{"repeater", obs, 100 * h, true, map[string]int64{obs: now - h - 30000}, "silent"},
		{"repeater", obs, 100 * h, true, map[string]int64{obs: now + 31000}, "silent"},
		{"repeater", obs, 100 * h, true, map[string]int64{obs: now + 30000}, "active"},
	}
	for i, c := range cases {
		if got := Health(c.role, c.pk, now-c.age, c.known, now, th, c.reports); got != c.want {
			t.Fatalf("case %d (%s, age %dh): %s, want %s", i, c.role, c.age/h, got, c.want)
		}
	}
}

func TestVisibility(t *testing.T) {
	v := NewVisibility([]string{" AA ", ""}, []string{"Bb"}, []string{"", "~hide", "X"})
	if !reflect.DeepEqual(v.Prefixes(), []string{"~hide", "X"}) {
		t.Fatalf("prefixes %v", v.Prefixes())
	}
	for _, c := range []struct {
		pk    string
		names []string
		want  bool
	}{
		{"aa", nil, true},
		{"AA", nil, true},
		{"bb", nil, true},
		{"cc", nil, false},
		{"cc", []string{"ok", "~hide me"}, true},
		{"cc", []string{"x lower"}, false},
		{"cc", []string{"Xtra"}, true},
		{"cc", []string{""}, false},
	} {
		if got := v.Hidden(c.pk, c.names...); got != c.want {
			t.Fatalf("Hidden(%q, %q) = %v", c.pk, c.names, got)
		}
	}
	if !v.ObserverBlacklisted(" BB") || v.ObserverBlacklisted("aa") {
		t.Fatal("ObserverBlacklisted")
	}
}

func TestCoverageOf(t *testing.T) {
	th := (*ThresholdConfig)(nil).Resolve()
	now := day0
	h := int64(3600000)
	nodes := []Node{
		{PubKey: "r1", Role: "Repeater", LastSeenMs: now - h, Known: true},
		{PubKey: "r2", Role: "repeater", LastSeenMs: now - h, Known: true},
		{PubKey: "r3", Role: "repeater", LastSeenMs: now - 100*h, Known: true},
		{PubKey: "m1", Role: "room", LastSeenMs: now - h, Known: true},
		{PubKey: "m2", Role: "room_server", LastSeenMs: now - 10*60000, Known: true},
		{PubKey: "c1", Role: "companion", LastSeenMs: now, Known: true},
		{PubKey: "r4", Role: "repeater"},
	}
	owned := map[string]Ownership{
		"r1": {Owned: true, Verified: true},
		"r3": {Owned: true},
		"m2": {Owned: true},
		"c1": {Owned: true, Verified: true},
	}
	got := CoverageOf(nodes, owned, now, th, nil)
	want := Coverage{ActiveRepeaters: 2, OwnedActiveRepeaters: 1, ActiveRooms: 2, OwnedActiveRooms: 1, VerifiedActive: 1, OwnedNotActive: 1}
	if got != want {
		t.Fatalf("CoverageOf = %+v, want %+v", got, want)
	}
}

func TestParseSeen(t *testing.T) {
	if ms, ok := ParseSeen("2025-12-01T00:00:00Z"); !ok || ms != day0 {
		t.Fatalf("RFC3339: %d %v", ms, ok)
	}
	if ms, ok := ParseSeen("2025-12-01 00:00:01"); !ok || ms != day0+1000 {
		t.Fatalf("sqlite: %d %v", ms, ok)
	}
	if _, ok := ParseSeen("yesterday"); ok {
		t.Fatal("garbage parsed")
	}
}

func BenchmarkDaily180(b *testing.B) {
	r := rand.New(rand.NewSource(1))
	links := make([]Link, 10000)
	for i := range links {
		c := day0 - int64(r.Intn(400))*DayMs
		links[i] = Link{AccountID: string(rune(r.Intn(3000))), PubKey: string(rune(r.Intn(2500))), Tier: TierVerified, Method: MethodManual, Created: c}
		if r.Intn(3) == 0 {
			links[i].Ended = c + int64(r.Intn(200))*DayMs
		}
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		Daily(links, day0-180*DayMs, 180)
	}
}
