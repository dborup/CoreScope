package main

// #2093 — a Firewall snapshot older than firewallMaxAge counts as no
// snapshot, on the node badges API and on the share card alike, so a run
// of failed or not-ready passes can no longer keep an old badge up. The
// clock is firewallNow (a controlled clock, never a sleep).

import (
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// fwClock2093 is a controlled clock for Server.firewallNow; safe to read
// from the request path while the test sets it.
type fwClock2093 struct{ ns atomic.Int64 }

func (c *fwClock2093) now() time.Time   { return time.Unix(0, c.ns.Load()).UTC() }
func (c *fwClock2093) set(at time.Time) { c.ns.Store(at.UnixNano()) }

func fwClockOn(s *Server, at time.Time) *fwClock2093 {
	c := &fwClock2093{}
	c.set(at)
	s.firewallNow = c.now
	return c
}

// The limit: an hour between passes plus a grace for the two passes
// around it, with room to spare over the measured pass.
func TestFirewallMaxAge2093(t *testing.T) {
	if firewallMaxAge != firewallInterval+firewallGrace || firewallGrace != 15*time.Minute {
		t.Fatalf("max age %v (grace %v), want the interval plus 15 minutes", firewallMaxAge, firewallGrace)
	}
	// A normal schedule: the snapshot built at the start of pass k is
	// replaced when pass k+1 ends, pass k's length plus the interval plus
	// pass k+1's length later (runAreaTrafficLoop resets its timer after
	// build returns). Two passes of 7 minutes each still fit.
	if worst := 7*time.Minute + firewallInterval + 7*time.Minute; worst >= firewallMaxAge {
		t.Errorf("two 7-minute passes (%v) reach the limit", worst)
	}
	// One failed pass waits the interval again: that no longer fits.
	if missed := 2 * firewallInterval; missed < firewallMaxAge {
		t.Errorf("a missed pass (%v) is still within the limit", missed)
	}
	at := fwNow
	snap := &firewallSnapshot{builtAt: at}
	for _, c := range []struct {
		name string
		now  time.Time
		want bool
	}{
		{"just built", at, true},
		{"one failed refresh, within the limit", at.Add(firewallInterval + 5*time.Minute), true},
		{"just under the limit", at.Add(firewallMaxAge - time.Nanosecond), true},
		{"at the limit", at.Add(firewallMaxAge), false},
		{"just over the limit", at.Add(firewallMaxAge + time.Nanosecond), false},
		{"repeated failures", at.Add(5 * time.Hour), false},
		{"clock jumped back before the pass", at.Add(-time.Nanosecond), false},
		{"clock jumped back an hour", at.Add(-time.Hour), false},
	} {
		if got := firewallFresh(snap, c.now); got != c.want {
			t.Errorf("%s: fresh %v, want %v", c.name, got, c.want)
		}
	}
	// A real clock reading carries the monotonic clock: a change of the
	// wall clock does not move the age.
	now := time.Now()
	if !firewallFresh(&firewallSnapshot{builtAt: now}, now.Add(time.Minute)) {
		t.Error("a monotonic reading a minute later is not fresh")
	}
}

// firewallKey, the one place both surfaces take the snapshot from: an
// expired one is left out of the key; a clock that comes back (after a
// jump backwards) serves it again while it is within the limit.
func TestFirewallKeyFreshness2093(t *testing.T) {
	srv := &Server{cfg: &Config{}}
	at := fwNow
	clock := fwClockOn(srv, at)
	snap := &firewallSnapshot{builtAt: at, hours: 168}
	srv.firewallSnap.Store(snap)
	key := func() *firewallSnapshot {
		k := &nodeBadgesCache{}
		srv.firewallKey(k)
		if !k.fwOn {
			t.Fatal("firewall off")
		}
		return k.fw
	}
	steps := []struct {
		name string
		now  time.Time
		want *firewallSnapshot
	}{
		{"fresh", at.Add(10 * time.Minute), snap},
		{"clock jumped back", at.Add(-time.Hour), nil},
		{"clock came back", at.Add(10 * time.Minute), snap},
		{"just under", at.Add(firewallMaxAge - time.Nanosecond), snap},
		{"at", at.Add(firewallMaxAge), nil},
		{"over", at.Add(firewallMaxAge + time.Nanosecond), nil},
	}
	for _, s := range steps {
		clock.set(s.now)
		if got := key(); got != s.want {
			t.Errorf("%s: key.fw %p, want %p", s.name, got, s.want)
		}
	}
}

func fwCardState(t *testing.T, e *nodeShareEnv, pk string) (labels, state, control string) {
	t.Helper()
	w := e.get(nodeCardPath(pk, "old"))
	if w.Code != 200 {
		t.Fatalf("card status %d", w.Code)
	}
	return strings.Join(e.input(t, pk).Badges, ","), w.Header().Get("X-CoreScope-Card"), w.Header().Get("Cache-Control")
}

func fwPageHas(t *testing.T, w *world1002, pk string) (has bool, resp NodeBadgesResponse) {
	t.Helper()
	resp = nbGet(t, w)
	for _, b := range nbBadges(resp, pk) {
		if b.Kind == nodeBadgeFirewall {
			has = true
		}
	}
	return has, resp
}

// Both surfaces with warm caches: fresh, one failed refresh within the
// limit, expiry (a new answer, a new card image), repeated failures, and
// recovery with and without the holder.
func TestFirewallExpiryBothSurfaces2093(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	pk := strings.ToLower(pk1002(n1002AarC))
	w.srv.cfg.Share.Nodes.Enabled = true
	e := &nodeShareEnv{srv: w.srv, now: w.now}
	e.build(t)
	at := w.now
	clock := fwClockOn(w.srv, at)
	first := &firewallSnapshot{builtAt: at, hours: 168, holders: map[string]firewallHolder{pk: fwHolderUp(2, 10, 30, 5)}}
	w.srv.firewallSnap.Store(first)
	w.passRelays()
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()

	// Fresh: the page and the card say it; the card is drawn, then cached.
	if has, resp := fwPageHas(t, w, pk); !has || resp.FirewallAt != at.Format(time.RFC3339) {
		t.Fatalf("fresh page: %v %+v", has, resp)
	}
	if l, st, _ := fwCardState(t, e, pk); l != "Firewall" || st != "miss" {
		t.Fatalf("fresh card: %q %s", l, st)
	}
	if l, st, _ := fwCardState(t, e, pk); l != "Firewall" || st != "hit" {
		t.Fatalf("warm card: %q %s", l, st)
	}
	warm := w.srv.nodeBadgesSnap.Load()

	// One failed refresh (nothing published), still within the limit:
	// the same answer and the cached card.
	clock.set(at.Add(firewallInterval + 5*time.Minute))
	if has, _ := fwPageHas(t, w, pk); !has || w.srv.nodeBadgesSnap.Load() != warm {
		t.Fatalf("after one failed refresh: badge %v, answer rebuilt %v", has, w.srv.nodeBadgesSnap.Load() != warm)
	}
	if l, st, _ := fwCardState(t, e, pk); l != "Firewall" || st != "hit" {
		t.Fatalf("card after one failed refresh: %q %s", l, st)
	}

	// Expired, with both caches warm: neither surface keeps the old badge.
	clock.set(at.Add(firewallMaxAge))
	has, resp := fwPageHas(t, w, pk)
	if has || resp.FirewallAt != "" || resp.Rules.Firewall == nil {
		t.Fatalf("expired page: badge %v firewallAt %q rules %+v", has, resp.FirewallAt, resp.Rules.Firewall)
	}
	if ns, ok := w.srv.resolveNodeShare(t.Context(), e.c, pk); !ok || !ns.badgesPending {
		t.Errorf("expired card: pending %v, want pending (no current Firewall count)", ns.badgesPending)
	}
	l, st, control := fwCardState(t, e, pk)
	if l != "" || st != "miss" || control == "no-cache, must-revalidate" {
		t.Fatalf("expired card: %q %s %q, want no label, a new image", l, st, control)
	}

	// Repeated failures: still nothing.
	for _, h := range []time.Duration{3, 5, 24} {
		clock.set(at.Add(h * time.Hour))
		if has, _ := fwPageHas(t, w, pk); has {
			t.Fatalf("%dh: badge back without a pass", h)
		}
		if l, _, _ := fwCardState(t, e, pk); l != "" {
			t.Fatalf("%dh: card %q", h, l)
		}
	}

	// Recovery: a new pass that still has the holder shows it at once.
	later := at.Add(24 * time.Hour)
	w.srv.firewallSnap.Store(&firewallSnapshot{builtAt: later, hours: 168, holders: map[string]firewallHolder{pk: fwHolderUp(2, 10, 30, 5)}})
	if has, resp := fwPageHas(t, w, pk); !has || resp.FirewallAt != later.Format(time.RFC3339) {
		t.Fatalf("recovered page: %v %q", has, resp.FirewallAt)
	}
	if l, _, _ := fwCardState(t, e, pk); l != "Firewall" {
		t.Fatalf("recovered card: %q", l)
	}
	// Recovery without it: no badge, firewallAt the new pass.
	w.srv.firewallSnap.Store(&firewallSnapshot{builtAt: later.Add(time.Hour), hours: 168, holders: map[string]firewallHolder{}})
	clock.set(later.Add(time.Hour))
	if has, resp := fwPageHas(t, w, pk); has || resp.FirewallAt == "" {
		t.Fatalf("recovered without the holder: %v %q", has, resp.FirewallAt)
	}
	if l, _, _ := fwCardState(t, e, pk); l != "" {
		t.Fatalf("card without the holder: %q", l)
	}
}

// fwPassWorld2093 is a server whose scheduled pass (recomputeFirewall)
// runs over m's transmissions: four placed repeaters a111..d444, the
// transmissions a minute before w.now, eight days of history and the
// startup load done.
func fwPassWorld2093(t *testing.T, m *fwMesh) *world1002 {
	t.Helper()
	w := newWorld1002(t, cfg1002(), func(t *testing.T, db *DB, now time.Time) {
		for _, c := range []string{"role TEXT", "lat REAL", "lon REAL"} {
			mustExec(t, db, "ALTER TABLE inactive_nodes ADD COLUMN "+c)
		}
		for _, id := range []string{"a111", "b222", "c333", "d444"} {
			mustExec(t, db, "INSERT INTO nodes (public_key,name,role,lat,lon,last_seen,first_seen) VALUES (?,?,'repeater',56.1800,10.2000,?,?)", fwKey(id), id, now.Format(time.RFC3339), now.Add(-time.Hour).Format(time.RFC3339))
		}
	})
	w.store.mu.Lock()
	for i, tx := range m.txs {
		ts := w.now.Add(time.Duration(i-60) * time.Second).Format(time.RFC3339)
		tx.obs[0].Timestamp = ts
		tx.obs[0].ObserverID = pk1002(n1002AarC)
		raw := "1500"
		if tx.code == fwCodeScoped {
			raw = "143412000000"
		}
		p := &StoreTx{ID: i + 1, FirstSeen: ts, LatestSeen: ts, RawHex: raw, Observations: tx.obs}
		w.store.packets = append(w.store.packets, p)
		w.store.byTxID[p.ID] = p
	}
	w.store.analyticsHistory = nodeAnalyticsHistory{known: true, from: w.now.Add(-8 * 24 * time.Hour), reason: "available_history"}
	w.store.mu.Unlock()
	w.store.signalStartupLoadDone()
	return w
}

// The scheduled pass itself, the issue's case: a pass while the resolver
// is unavailable publishes nothing, the last snapshot expires by its own
// builtAt, further failures change nothing, and the next pass that runs
// (on the same clock) brings the holder back only when it still qualifies.
func TestFirewallFailedPassExpires2093(t *testing.T) {
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	w := fwPassWorld2093(t, m)
	pk := fwKey("c333")
	at := w.now
	clock := fwClockOn(w.srv, at)

	if w.srv.recomputeFirewall() != areaTrafficBuilt {
		t.Fatal("first pass not built")
	}
	snap := w.srv.firewallSnap.Load()
	if !snap.builtAt.Equal(at) {
		t.Fatalf("builtAt %v, want the pass clock %v", snap.builtAt, at)
	}
	if has, _ := fwPageHas(t, w, pk); !has {
		t.Fatalf("precondition: no holder (%+v)", snap.holders)
	}

	// The resolver is unavailable: the pass is not ready and publishes
	// nothing; within the limit the old badge stands.
	inactive := w.store.prop.inactive.Load()
	w.store.prop.inactive.Store(nil)
	clock.set(at.Add(firewallInterval + time.Minute))
	if try := w.srv.recomputeFirewall(); try != areaTrafficNotReady || w.srv.firewallSnap.Load() != snap {
		t.Fatalf("failed pass: %v, snapshot replaced %v", try, w.srv.firewallSnap.Load() != snap)
	}
	if has, _ := fwPageHas(t, w, pk); !has {
		t.Fatal("one failed refresh within the limit took the badge")
	}
	// Past the limit, and after more failures: no badge.
	for _, d := range []time.Duration{firewallMaxAge, 2*firewallInterval + 2*time.Minute, 4 * firewallInterval} {
		clock.set(at.Add(d))
		if d > firewallMaxAge && w.srv.recomputeFirewall() != areaTrafficNotReady {
			t.Fatal("pass ran without a resolver")
		}
		if has, resp := fwPageHas(t, w, pk); has || resp.FirewallAt != "" {
			t.Fatalf("%v old: badge %v firewallAt %q", d, has, resp.FirewallAt)
		}
	}

	// Recovery: the resolver is back; the holder still qualifies.
	w.store.prop.inactive.Store(inactive)
	back := at.Add(5 * firewallInterval)
	clock.set(back)
	if w.srv.recomputeFirewall() != areaTrafficBuilt {
		t.Fatal("recovery pass not built")
	}
	if has, resp := fwPageHas(t, w, pk); !has || resp.FirewallAt != back.Format(time.RFC3339) {
		t.Fatalf("recovered: badge %v firewallAt %q", has, resp.FirewallAt)
	}
	// Recovery where it no longer qualifies: its only supplier is hidden
	// now, so the next pass has no offers for it.
	w.srv.cfg.SetNodeBlacklist([]string{fwKey("b222")})
	clock.set(back.Add(firewallInterval))
	if w.srv.recomputeFirewall() != areaTrafficBuilt {
		t.Fatal("second recovery pass not built")
	}
	if has, resp := fwPageHas(t, w, pk); has || resp.FirewallAt == "" {
		t.Fatalf("no longer qualifies: badge %v firewallAt %q", has, resp.FirewallAt)
	}
}

// The keep limit (hysteresis) after an expired snapshot, on the real
// scheduled pass (PR #2095 review F1/F2): once the snapshot has expired its
// holders no longer have the badge anywhere, so the next good pass takes
// no pass before and asks MinExpect, exactly as after a restart. On the
// normal schedule (the snapshot still fresh when the pass starts) a
// holder with expect between MinExpectKeep and MinExpect keeps it.
func TestFirewallKeepAfterExpiry2093(t *testing.T) {
	m := base(30, 9)
	send(m, 1, 'S', 10, "a111 b222")  // B's share 9/10
	send(m, 10, 'U', 10, "a111 b222") // expect 9
	w := fwPassWorld2093(t, m)
	pk := fwKey("c333")
	at := w.now
	clock := fwClockOn(w.srv, at)
	rules, _ := w.srv.cfg.FirewallRules()
	if rules.MinExpectKeep >= rules.MinExpect {
		t.Fatalf("precondition: keep limit %d not under %d", rules.MinExpectKeep, rules.MinExpect)
	}
	// pass runs one scheduled pass at start after prev, and returns c333's
	// holder in the new snapshot.
	pass := func(prev *firewallSnapshot, start time.Time) (firewallHolder, bool) {
		t.Helper()
		w.srv.firewallSnap.Store(prev)
		clock.set(start)
		if try := w.srv.recomputeFirewall(); try != areaTrafficBuilt {
			t.Fatalf("pass at %v: %v, want built", start.Sub(at), try)
		}
		snap := w.srv.firewallSnap.Load()
		if snap == prev || !snap.builtAt.Equal(start) {
			t.Fatalf("pass at %v published nothing new", start.Sub(at))
		}
		h, ok := snap.holders[pk]
		return h, ok
	}
	holderAt := func(built time.Time) *firewallSnapshot {
		return &firewallSnapshot{builtAt: built, hours: 168, holders: map[string]firewallHolder{pk: {Variant: firewallUpToHop, Hop: 2}}}
	}
	holder := func() *firewallSnapshot { return holderAt(at) }

	// Control, the normal schedule: the pass an hour and a minute later
	// keeps the holder, with expect between the two limits.
	h, ok := pass(holder(), at.Add(firewallInterval+time.Minute))
	if !ok || !h.Kept || !(h.Expect >= float64(rules.MinExpectKeep) && h.Expect < float64(rules.MinExpect)) {
		t.Fatalf("fresh snapshot: holder %+v %v, want kept with expect in [%d, %d)", h, ok, rules.MinExpectKeep, rules.MinExpect)
	}
	// Just under the limit: still the pass before.
	if h, ok := pass(holder(), at.Add(firewallMaxAge-time.Nanosecond)); !ok || !h.Kept {
		t.Errorf("snapshot just under the limit: holder %+v %v, want kept", h, ok)
	}
	// Expired (at the limit, after one missed pass, after hours of
	// failures): no pass before, as after a restart.
	for _, d := range []time.Duration{firewallMaxAge, 2*firewallInterval + 2*time.Minute, 5 * time.Hour} {
		if h, ok := pass(holder(), at.Add(d)); ok {
			t.Errorf("snapshot %v old: holder %+v, want none (expect under %d)", d, h, rules.MinExpect)
		}
	}
	// The same pass after a restart (no snapshot at all) agrees.
	if h, ok := pass(nil, at.Add(5*time.Hour)); ok {
		t.Errorf("after a restart: holder %+v, want none", h)
	}
	// A snapshot dated after the pass's start (a clock that jumped back
	// without a monotonic reading) cannot be judged: no pass before.
	start := at.Add(firewallInterval)
	if h, ok := pass(holderAt(start.Add(time.Minute)), start); ok {
		t.Errorf("snapshot from the future: holder %+v, want none", h)
	}
	// Control after a fresh snapshot built by the pass itself: the kept
	// holder of the pass before is kept again an hour later.
	w.srv.firewallSnap.Store(holder())
	clock.set(at.Add(firewallInterval))
	if w.srv.recomputeFirewall() != areaTrafficBuilt {
		t.Fatal("pass not built")
	}
	clock.set(at.Add(2 * firewallInterval))
	if w.srv.recomputeFirewall() != areaTrafficBuilt {
		t.Fatal("next pass not built")
	}
	if h, ok := w.srv.firewallSnap.Load().holders[pk]; !ok || !h.Kept {
		t.Errorf("the pass after a kept pass: holder %+v %v, want kept", h, ok)
	}
}
