package main

// #2111 — an age limit for every badge kind, the rule #2093 gave the
// Firewall badge. A pass publishes only when it succeeds, so a pass that
// keeps failing (or hangs) would leave its last result on show for ever.
// badgeFresh: a result of a pass that runs every `every` is served up to,
// not including, every + badgeGrace after its time stamp; older, or dated
// after now, its kinds lose their badges and the answer's time stamp for
// that pass, and expired names those kinds, until a pass succeeds. The
// other kinds keep theirs. Each loop records its own interval when it
// starts; a pass whose loop does not run is not judged. The passes and
// their kinds are badgeKindPasses. Main hub is judged on the DAGI pass
// only: a hung bridge pass alone is not seen. Cost per request: one
// clock read and a few comparisons in badgeKey, no allocation.

import (
	"sync/atomic"
	"time"
)

// badgeGrace is the room over a pass's interval (#2093, #2111): a result
// is served until the next pass ends, so the interval plus two pass
// lengths; two passes of up to 7 minutes each never make a badge blink.
const badgeGrace = 15 * time.Minute

// badgeFresh is the one rule: whether a result stamped at may still be
// served at now, for a pass that runs every `every`. A result dated after
// now (a wall clock that jumped back, only possible without a monotonic
// reading) cannot be judged and counts as expired.
func badgeFresh(at, now time.Time, every time.Duration) bool {
	age := now.Sub(at)
	return age >= 0 && age < every+badgeGrace
}

// badgeClock is the badges' clock (the Firewall pass's too): time.Now,
// whose reading carries the monotonic clock, so a time stamp taken with
// time.Now and a request's now are compared on it and a change of the
// wall clock moves no age.
func (s *Server) badgeClock() time.Time {
	if s.badgeNow != nil {
		return s.badgeNow()
	}
	return time.Now()
}

// badgePasses is a set of the passes badges rest on.
type badgePasses uint8

const (
	badgeWalk     badgePasses = 1 << iota // the traffic walk: links, busiest
	badgeGraph                            // the neighbour graph: depends
	badgeAreas                            // the DAGI area pass: hub, busiest
	badgeFirewall                         // the Firewall pass: firewall
)

// badgeKindPasses is what each kind rests on, in display order. busiest
// ranks on the walk's counts, so it needs a fresh walk too.
var badgeKindPasses = [...]struct {
	kind   string
	passes badgePasses
}{
	{nodeBadgeLinks, badgeWalk},
	{nodeBadgeHub, badgeAreas},
	{nodeBadgeBusiest, badgeAreas | badgeWalk},
	{nodeBadgeDepends, badgeGraph},
	{nodeBadgeFirewall, badgeFirewall},
}

func (e badgePasses) has(p badgePasses) bool { return e&p != 0 }

// kinds is the kinds that rest on a pass of e, in display order; nil when
// none does.
func (e badgePasses) kinds() []string {
	var out []string
	for _, k := range badgeKindPasses {
		if e.has(k.passes) {
			out = append(out, k.kind)
		}
	}
	return out
}

// recordEvery records a loop's interval when it starts (0: no loop).
func recordEvery(v *atomic.Int64, every time.Duration) { v.Store(int64(every)) }

// badgeExpired is the set of key's passes whose result is too old at now
// (badgeFresh). key's links and areas are the ones the answer is built
// from; the walk is the published one (the links carry it, and the area
// pass ranked on it or an older one).
func (s *Server) badgeExpired(key *nodeBadgesCache, now time.Time) badgePasses {
	var e badgePasses
	old := func(at time.Time, every int64) bool { return every > 0 && !badgeFresh(at, now, time.Duration(every)) }
	if w := s.areaTrafficSnap.Load(); w != nil && old(w.builtAt, s.trafficEvery.Load()) {
		e |= badgeWalk
	}
	if key.links != nil && old(key.links.graphAt, s.graphEvery.Load()) {
		e |= badgeGraph
	}
	if s.store == nil || key.areas == nil {
		return e
	}
	// No recomputer: the pass ran on this request (GetDagiAreaStats).
	// startedAt, not generatedAt: it keeps the monotonic reading.
	// A recomputer paused by analytics.pauseWhenIdle (#492) skipped its
	// refresh, it did not fail: missedRefresh stays set until the pass the
	// next read wakes publishes, and lastPassOK turns false only if that
	// pass fails, which makes the age count again. The price: a wake-up
	// pass that hangs is not seen until it returns.
	if rc := s.store.recomputer(&s.store.recompDagiAreas); rc != nil && !(rc.missedRefresh.Load() && rc.lastPassOK.Load()) &&
		old(key.areas.startedAt, int64(rc.interval)) {
		e |= badgeAreas
	}
	return e
}

// badgeKey sets key's freshness inputs (#2093, #2111) from one clock
// read: the Firewall switch and its snapshot while it is fresh (an
// expired one is none, as before the first pass), and the set of expired
// passes. The page and the share card both key by them, so neither
// replaces the other's answer, and a warm answer built from a result that
// has since expired no longer matches the key. Call it once key's links
// and areas are final.
func (s *Server) badgeKey(key *nodeBadgesCache) {
	now := s.badgeClock()
	key.expired = s.badgeExpired(key, now)
	_, key.fwOn = s.cfg.FirewallRules()
	if !key.fwOn {
		return
	}
	if snap := s.firewallSnap.Load(); snap != nil {
		if firewallFresh(snap, now) {
			key.fw = snap
		} else {
			key.expired |= badgeFirewall
		}
	}
}
