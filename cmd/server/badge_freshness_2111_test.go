package main

// #2111 — every badge kind has the age limit #2093 gave the Firewall
// badge (badgeFresh): a pass that keeps failing no longer leaves its last
// result on show, on the node badges API and the share card alike, the
// other kinds stay, and the first good pass brings the badges back.

import (
	"slices"
	"strings"
	"testing"
	"time"
)

// The one rule, for the intervals the passes run on: served up to, not
// including, the interval plus badgeGrace; a result dated after now is
// expired. The Firewall check is the same rule on its hour.
func TestBadgeFresh2111(t *testing.T) {
	if badgeGrace != 15*time.Minute || firewallMaxAge != firewallInterval+badgeGrace {
		t.Fatalf("grace %v, firewall limit %v", badgeGrace, firewallMaxAge)
	}
	at := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	for _, every := range []time.Duration{5 * time.Minute, areaTrafficInterval, time.Hour} {
		limit := every + badgeGrace
		for _, c := range []struct {
			name string
			now  time.Time
			want bool
		}{
			{"just built", at, true},
			{"one interval and a slow pass", at.Add(every + 7*time.Minute), true},
			{"just under the limit", at.Add(limit - time.Nanosecond), true},
			{"at the limit", at.Add(limit), false},
			{"just over", at.Add(limit + time.Nanosecond), false},
			{"a day of failures", at.Add(24 * time.Hour), false},
			{"clock jumped back", at.Add(-time.Nanosecond), false},
		} {
			if got := badgeFresh(at, c.now, every); got != c.want {
				t.Errorf("every %v, %s: fresh %v, want %v", every, c.name, got, c.want)
			}
		}
	}
	snap := &firewallSnapshot{builtAt: at}
	for _, d := range []time.Duration{0, firewallMaxAge - time.Nanosecond, firewallMaxAge, -time.Nanosecond} {
		if firewallFresh(snap, at.Add(d)) != badgeFresh(at, at.Add(d), firewallInterval) {
			t.Errorf("firewallFresh differs from badgeFresh at %v", d)
		}
	}
}

// What each kind rests on, in display order.
func TestBadgeKindPasses2111(t *testing.T) {
	for _, c := range []struct {
		e    badgePasses
		want []string
	}{
		{0, nil},
		{badgeWalk, []string{"links", "busiest"}},
		{badgeGraph, []string{"depends"}},
		{badgeAreas, []string{"hub", "busiest"}},
		{badgeFirewall, []string{"firewall"}},
		{badgeWalk | badgeGraph | badgeAreas | badgeFirewall, []string{"links", "hub", "busiest", "depends", "firewall"}},
	} {
		if got := c.e.kinds(); !slices.Equal(got, c.want) {
			t.Errorf("%05b: %v, want %v", c.e, got, c.want)
		}
	}
}

// The loops record the intervals the limits are taken from; a pass whose
// loop does not run is not judged.
func TestBadgeScheduleRecorded2111(t *testing.T) {
	srv, _ := newDagiServer(t, dagiSeedConfig(), "memory")
	stop := make(chan struct{})
	defer close(stop)
	if !srv.startAreaTrafficRecomputer(7*time.Minute, stop) || srv.trafficEvery.Load() != int64(7*time.Minute) {
		t.Errorf("walk interval %v", time.Duration(srv.trafficEvery.Load()))
	}
	srv.startNeighborGraphRecomputer(90*time.Second, stop)
	if got := time.Duration(srv.graphEvery.Load()); got != 6*time.Minute { // every 4th 90 s tick
		t.Errorf("graph period %v, want 6m", got)
	}

	// Not recorded: a published result is served whatever its age.
	idle, _ := newDagiServer(t, dagiSeedConfig(), "memory")
	old := time.Now().Add(-48 * time.Hour)
	idle.areaTrafficSnap.Store(&areaTrafficSnapshot{builtAt: old})
	key := &nodeBadgesCache{links: &areaLinksSnapshot{graphAt: old}, areas: &dagiAreaStats{generatedAt: old.UTC(), startedAt: old}}
	if e := idle.badgeExpired(key, time.Now()); e != 0 {
		t.Errorf("no loop: expired %05b", e)
	}
}

// bf2111 is a server where Aarhus C holds all five kinds, with the loops'
// intervals recorded and the DAGI recomputer running.
type bf2111 struct {
	w     *world1002
	e     *nodeShareEnv
	pk    string
	edges []*NeighborEdge
	tr    *areaTrafficSnapshot
	rc    *analyticsRecomputer
}

func newBF2111(t *testing.T) *bf2111 {
	t.Helper()
	w := newWorld1002(t, cfg1002(), nbSeedAarhusV)
	w.srv.cfg.Share.Nodes.Enabled = true
	b := &bf2111{w: w, e: &nodeShareEnv{srv: w.srv, now: w.now}}
	b.e.build(t)
	pk := func(n int) string { return strings.ToLower(pk1002(n)) }
	b.pk = pk(n1002AarC)
	// Depends: a star around Aarhus C that cuts 3 off (as
	// TestNodeBadgesEndpointMatchesAreas).
	b.edges = []*NeighborEdge{
		{NodeA: b.pk, NodeB: pk(n1002AarN), Count: 10}, {NodeA: b.pk, NodeB: pk(n1002AarStale), Count: 10},
		{NodeA: b.pk, NodeB: pk(n1002AarDead), Count: 10}, {NodeA: b.pk, NodeB: pk(nbAarhusV), Count: 10},
	}
	now := time.Now()
	b.publishGraph(now)
	// Links: 400 packets crossed Midtjylland–Hovedstaden, 87.5 % through it.
	idx := w.srv.dagiIndex()
	dagi := w.store.dagiSnapshot()
	ra, rb := idx.layers[DagiRegion].byCode[nbRegionMidt], idx.layers[DagiRegion].byCode[nbRegionHovd]
	b.tr = &areaTrafficSnapshot{idx: idx}
	b.tr.layers[DagiRegion] = []areaTrafficPair{{a: ra, b: rb, packets: 400, ab: 400, repeaters: 2,
		top: []areaTrafficRep{{pk: b.pk, name: "Aarhus C", at: dagi.nodes[pk1002(n1002AarC)].at, packets: 350},
			{pk: pk(n1002KbhK), name: "Kbh K", at: dagi.nodes[pk1002(n1002KbhK)].at, packets: 50}}}}
	b.publishWalk(now)
	for i := 0; i < 70; i++ { // Key relay
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	b.publishScores() // Main hub
	b.publishFirewall(now)
	w.passRelays()
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	t.Cleanup(stop)
	b.rc = w.store.recomputer(&w.store.recompDagiAreas)
	recordEvery(&w.srv.trafficEvery, areaTrafficInterval)
	recordEvery(&w.srv.graphEvery, 5*time.Minute)
	return b
}

func (b *bf2111) publishGraph(at time.Time) {
	g := alSeedGraph(b.edges...)
	g.builtAt = at
	b.w.srv.neighborGraph.Store(g)
	b.w.srv.areaLinks()
}

func (b *bf2111) publishWalk(at time.Time) {
	tr := *b.tr
	tr.builtAt = at
	b.w.srv.areaTrafficSnap.Store(&tr)
	b.w.srv.areaLinks()
}

// publishScores publishes full bridge scores; they carry no time stamp:
// Main hub is judged on the DAGI pass (a hung bridge pass alone is not seen).
func (b *bf2111) publishScores() {
	b.w.store.bridgeScoreFull.Store(&map[string]float64{b.pk: 0.4, strings.ToLower(pk1002(n1002AarN)): 0.1})
}

func (b *bf2111) publishFirewall(at time.Time) {
	b.w.srv.firewallSnap.Store(&firewallSnapshot{builtAt: at, hours: 168, holders: map[string]firewallHolder{b.pk: fwHolderUp(2, 10, 30, 5)}})
}

// areasAt re-dates the DAGI area pass's published result (the recomputer
// is idle between its hourly ticks): its start, with at's monotonic
// reading, and the wall stamp the answer shows.
func (b *bf2111) areasAt(t *testing.T, at time.Time) {
	t.Helper()
	st, _ := b.rc.Load().(*dagiAreaStats)
	if st == nil {
		t.Fatal("no area pass")
	}
	st.startedAt, st.generatedAt = at, at.UTC()
}

// cardKind is the kind of a card label (cardBadgeLabels).
func cardKind(label string) string {
	switch {
	case strings.HasPrefix(label, "Links "):
		return nodeBadgeLinks
	case strings.HasPrefix(label, "Main hub "):
		return nodeBadgeHub
	case strings.HasPrefix(label, "Key relay "):
		return nodeBadgeBusiest
	case strings.Contains(label, " on it"):
		return nodeBadgeDepends
	case label == nodeBadgeFirewallLabel:
		return nodeBadgeFirewall
	}
	return "?" + label
}

// state is Aarhus C's kinds on the page and on the card, the card's
// pending flag and the whole answer.
func (b *bf2111) state(t *testing.T) (page, card string, pending bool, resp NodeBadgesResponse) {
	t.Helper()
	dagiGetJSON(t, b.w.router, "/api/analytics/node-badges", &resp)
	page = nbKinds(nbBadges(resp, b.pk))
	ns, ok := b.w.srv.resolveNodeShare(t.Context(), b.e.c, b.pk)
	if !ok || !ns.carded {
		t.Fatalf("no card for Aarhus C")
	}
	var kinds []string
	for _, l := range ns.in.Badges {
		kinds = append(kinds, cardKind(l))
	}
	return page, strings.Join(kinds, ","), ns.badgesPending, resp
}

const bfAll2111 = "links,hub,busiest,depends,firewall"

// without is all minus gone, in display order.
func without(gone []string) string {
	var out []string
	for _, k := range strings.Split(bfAll2111, ",") {
		if !slices.Contains(gone, k) {
			out = append(out, k)
		}
	}
	return strings.Join(out, ",")
}

// stamps is the answer's time stamps, by the pass they belong to.
func stamps(r NodeBadgesResponse) map[string]string {
	return map[string]string{"walk": r.TrafficBuiltAt, "graph": r.LinksBuiltAt, "areas": r.AreasAt, "firewall": r.FirewallAt}
}

// Per pass: a failed pass (a real one where the pass has a failing path a
// test can reach) keeps the result within the limit; past it the kinds
// that rest on it lose their badges on both surfaces, the answer leaves
// out that pass's time stamp and names them in expired, the card is
// pending and the other kinds stay; a later failure changes nothing; the
// next good pass brings them back.
func TestBadgeExpiryPerKind2111(t *testing.T) {
	cases := []struct {
		name  string
		stamp string // the answer's time stamp for the pass; "" none
		gone  []string
		every func(b *bf2111) time.Duration
		at    func(t *testing.T, b *bf2111, at time.Time) // publish (or re-date) the result stamped at
		fail  func(t *testing.T, b *bf2111)               // a real failing pass; nil: none reachable
	}{
		{"traffic walk", "walk", []string{"links", "busiest"},
			func(*bf2111) time.Duration { return areaTrafficInterval },
			func(_ *testing.T, b *bf2111, at time.Time) { b.publishWalk(at) },
			func(t *testing.T, b *bf2111) {
				// No relay resolver in this world: the real walk is not
				// ready and publishes nothing.
				before := b.w.srv.areaTrafficSnap.Load()
				if got := b.w.srv.recomputeAreaTraffic(); got == areaTrafficBuilt || b.w.srv.areaTrafficSnap.Load() != before {
					t.Fatalf("walk %v published %v", got, b.w.srv.areaTrafficSnap.Load() != before)
				}
			}},
		{"neighbour graph", "graph", []string{"depends"},
			func(*bf2111) time.Duration { return 5 * time.Minute },
			func(_ *testing.T, b *bf2111, at time.Time) { b.publishGraph(at) },
			nil}, // its failures are a recovered panic in the tick: nothing published
		{"DAGI area pass", "areas", []string{"hub", "busiest"},
			func(b *bf2111) time.Duration { return b.rc.interval },
			func(t *testing.T, b *bf2111, at time.Time) { b.areasAt(t, at) },
			func(t *testing.T, b *bf2111) {
				// The recomputer's own failing path: a pass with no
				// result keeps the last snapshot.
				before := b.rc.Load()
				pass := b.rc.computePass
				b.rc.computePass = func(bool) interface{} { return nil }
				b.rc.runPass(false)
				b.rc.computePass = pass
				if b.rc.Load() != before {
					t.Fatal("a failed area pass published")
				}
			}},
		{"Firewall pass", "firewall", []string{"firewall"},
			func(*bf2111) time.Duration { return firewallInterval },
			func(_ *testing.T, b *bf2111, at time.Time) { b.publishFirewall(at) },
			nil}, // TestFirewallFailedPassExpires2093 runs the real failing pass
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			b := newBF2111(t)
			limit := c.every(b) + badgeGrace
			expect := func(step, want string, pendingWant bool) NodeBadgesResponse {
				t.Helper()
				page, card, pending, resp := b.state(t)
				if page != want || card != want {
					t.Fatalf("%s: page %q card %q, want %q", step, page, card, want)
				}
				if pending != pendingWant {
					t.Errorf("%s: card pending %v, want %v", step, pending, pendingWant)
				}
				return resp
			}
			resp := expect("fresh", bfAll2111, false)
			if len(resp.Expired) != 0 {
				t.Fatalf("fresh: expired %v", resp.Expired)
			}
			fresh := stamps(resp)

			// Failed passes, still within the limit: nothing changes.
			c.at(t, b, time.Now().Add(-limit+time.Minute))
			if c.fail != nil {
				c.fail(t, b)
			}
			expect("within the limit", bfAll2111, false)

			// Past the limit.
			c.at(t, b, time.Now().Add(-limit-time.Second))
			resp = expect("expired", without(c.gone), true)
			if !slices.Equal(resp.Expired, c.gone) {
				t.Errorf("expired %v, want %v", resp.Expired, c.gone)
			}
			for pass, v := range stamps(resp) {
				switch {
				case pass == c.stamp && v != "":
					t.Errorf("the expired pass's %s stamp %q is still served", pass, v)
				case pass != c.stamp && (v == "") != (fresh[pass] == ""):
					t.Errorf("%s stamp %q, fresh it was %q", pass, v, fresh[pass])
				}
			}
			if resp.Rules.Firewall == nil {
				t.Error("the firewall rules went with the badge")
			}
			if c.fail != nil {
				c.fail(t, b)
				expect("a further failure", without(c.gone), true)
			}

			// A good pass brings them back.
			c.at(t, b, time.Now())
			if resp = expect("recovered", bfAll2111, false); len(resp.Expired) != 0 {
				t.Errorf("recovered: expired %v", resp.Expired)
			}
		})
	}
}

// The real DAGI pass after expiry brings Main hub and Key relay back (its
// generatedAt is the pass's start on the area clock).
func TestBadgeAreaPassRecovers2111(t *testing.T) {
	b := newBF2111(t)
	b.areasAt(t, time.Now().Add(-b.rc.interval-badgeGrace-time.Second))
	if page, _, _, _ := b.state(t); page != without([]string{"hub", "busiest"}) {
		t.Fatalf("expired: %q", page)
	}
	b.w.store.dagiAreaNow = func() time.Time { return time.Now() }
	b.rc.runPass(false)
	if page, card, pending, _ := b.state(t); page != bfAll2111 || card != bfAll2111 || pending {
		t.Fatalf("after a good pass: page %q card %q pending %v", page, card, pending)
	}
}

// Several passes old at once: each kind follows its own passes.
func TestBadgeExpiryTogether2111(t *testing.T) {
	b := newBF2111(t)
	old := time.Now().Add(-24 * time.Hour)
	b.publishGraph(old)
	b.areasAt(t, old)
	page, card, _, resp := b.state(t)
	if want := "links,firewall"; page != want || card != want {
		t.Fatalf("graph and DAGI pass old: page %q card %q, want %q", page, card, want)
	}
	if !slices.Equal(resp.Expired, []string{"hub", "busiest", "depends"}) || resp.AreasAt != "" || resp.LinksBuiltAt != "" || resp.TrafficBuiltAt == "" {
		t.Errorf("expired %v areasAt %q linksBuiltAt %q trafficBuiltAt %q", resp.Expired, resp.AreasAt, resp.LinksBuiltAt, resp.TrafficBuiltAt)
	}
	b.publishWalk(old)
	b.publishFirewall(old)
	if page, card, _, resp = b.state(t); page != "" || card != "" {
		t.Fatalf("all old: page %q card %q", page, card)
	}
	if !slices.Equal(resp.Expired, strings.Split(bfAll2111, ",")) {
		t.Errorf("all old: expired %v", resp.Expired)
	}
}

// A DAGI recomputer that paused with analytics.pauseWhenIdle (#492) skipped
// its refresh; it did not fail. Its snapshot may be older than the limit
// when the first request after a quiet spell wakes it, and that answer
// must not say the server could not count Main hub and Key relay.
func TestBadgePausedAreaPassNotExpired2111(t *testing.T) {
	b := newBF2111(t)
	rc := b.rc
	// The pass the first read wakes waits until released, then fails:
	// the answer in between is built while that pass runs. Set before the
	// read, whose wake-up orders them before the loop reads them.
	release := make(chan struct{})
	woke := make(chan string, 4)
	rc.computePass = func(bool) interface{} { <-release; return nil }
	rc.onLoopEvent = func(ev string) { woke <- ev }
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})
	rc.pauseWhenIdle = true
	rc.lastPassOK.Store(true)
	rc.settled.Store(true)
	rc.paused.Store(true)
	rc.missedRefresh.Store(true) // as pauseTick sets it on a skipped tick
	b.areasAt(t, time.Now().Add(-rc.interval-badgeGrace-time.Minute))
	var resp NodeBadgesResponse
	dagiGetJSON(t, b.w.router, "/api/analytics/node-badges", &resp)
	if page := nbKinds(nbBadges(resp, b.pk)); page != bfAll2111 || len(resp.Expired) != 0 || resp.AreasAt == "" {
		t.Fatalf("a paused, healthy area pass: page %q expired %v areasAt %q", page, resp.Expired, resp.AreasAt)
	}

	// The pass the read woke failed: the age limit applies again.
	close(release)
	select {
	case ev := <-woke:
		if ev != "kick-run" {
			t.Fatalf("loop event %q, want kick-run", ev)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the read woke no pass")
	}
	dagiGetJSON(t, b.w.router, "/api/analytics/node-badges", &resp)
	if !slices.Equal(resp.Expired, []string{"hub", "busiest"}) {
		t.Errorf("after a failed wake-up pass: expired %v, want [hub busiest]", resp.Expired)
	}
}

// A step of the wall clock moves no age: the DAGI pass is judged on its
// start with the monotonic reading, as the walk, the graph and the
// Firewall pass are. A test cannot step the wall clock; a step changes
// the difference of two wall readings while the monotonic one keeps
// counting, which is what moving the pass's wall stamp (generatedAt, the
// areasAt the answer shows) does here, forward past the limit and back
// to after now.
func TestBadgeAreaPassWallClockStep2111(t *testing.T) {
	b := newBF2111(t)
	b.w.store.dagiAreaNow = nil // production: time.Now, with its monotonic reading
	b.rc.runPass(false)
	st, _ := b.rc.Load().(*dagiAreaStats)
	if st == nil {
		t.Fatal("no area pass")
	}
	if !strings.Contains(st.startedAt.String(), " m=") {
		t.Fatalf("the pass's start %v has no monotonic reading", st.startedAt)
	}
	wall := st.generatedAt
	for _, step := range []time.Duration{24 * time.Hour, -time.Hour} {
		st.generatedAt = wall.Add(-step)
		var resp NodeBadgesResponse
		dagiGetJSON(t, b.w.router, "/api/analytics/node-badges", &resp)
		if page := nbKinds(nbBadges(resp, b.pk)); page != bfAll2111 || len(resp.Expired) != 0 {
			t.Errorf("wall clock stepped %v: page %q expired %v", step, page, resp.Expired)
		}
	}
}
