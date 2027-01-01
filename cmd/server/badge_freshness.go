package main

// #2111 — an age limit for every badge kind, the rule #2093 gave the
// Firewall badge. Each pass a badge rests on publishes a new result only
// when it succeeds; a failed or not-ready pass keeps the last one. Without
// a limit, a pass that keeps failing leaves its last result on show for
// ever, with no sign that it is old.
//
// The rule (badgeFresh): a result of a pass that runs every `every` is
// served from its time stamp up to, not including, every + badgeGrace
// later. Older, or dated after now, it counts as no result: its badges,
// and the time stamp the answer carries for that pass, are left out, and
// the answer's expired field names the kinds that lost their badges, so
// the Badges page can say the server could not count them. The first pass
// that succeeds brings them back. Kinds whose passes are fresh keep their
// badges when another kind's pass is old.
//
// The passes, their time stamps and their intervals:
//
//   - the traffic walk (links, busiest): areaTrafficSnapshot.builtAt, the
//     walk's start; every startAreaTrafficRecomputer's interval (15 min).
//     The next try starts an interval after the last one ended
//     (runAreaTrafficLoop).
//   - the neighbour graph (depends): the graph's builtAt, the end of its
//     build (areaLinksSnapshot.graphAt); every rebuild period of
//     startNeighborGraphRecomputer (5 min, or neighborGraph.
//     cacheRecomputeIntervalSeconds rounded as neighborGraphRebuildEvery
//     does). On a ticker.
//   - the DAGI area pass (hub, busiest): dagiAreaStats.generatedAt, the
//     pass's start; every the recomputer's interval (analytics). On a
//     ticker.
//   - the bridge pass (hub): bridgeScoreSet.at, the pass's start; every
//     StartBridgeScoreRecomputer's interval. On a ticker.
//   - the Firewall pass (firewall): its builtAt against firewallInterval
//     (#2093, firewallFresh).
//
// busiest ranks on the walk's counts, so an old walk under a fresh area
// pass is old counts: it needs both. A pass whose loop does not run (the
// interval was never recorded: tests that publish by hand, a feature that
// is off) has no schedule to miss and is not judged; the Firewall pass is
// judged on its fixed hour as #2093 made it.
//
// badgeGrace covers the two pass lengths around an interval: a result is
// served until the next pass ends, so up to its own length plus the
// interval plus the next pass's length. Two passes of up to 7 minutes
// each never make a badge blink. On the timer loops (walk, Firewall) one
// failed pass waits a whole interval again, so it ends the badge; on the
// tickers a 5 min pass ends it after about three missed passes.
//
// Cost: one clock read per request (badgeKey), then per pass two
// comparisons; the set of expired passes is part of the answer's cache
// key, so a warm answer built before a pass expired no longer matches.
// No lock beyond the recomputer lookup the handlers already take, no
// allocation, no recompute.

import (
	"sync/atomic"
	"time"
)

// badgeGrace is the room over a pass's interval (#2093, #2111).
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
	badgeScores                           // the bridge pass: hub
	badgeFirewall                         // the Firewall pass: firewall
)

// badgeKindPasses is what each kind rests on, in display order.
var badgeKindPasses = [...]struct {
	kind   string
	passes badgePasses
}{
	{nodeBadgeLinks, badgeWalk},
	{nodeBadgeHub, badgeAreas | badgeScores},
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
// (badgeFresh). key's links, areas and scores are the ones the answer is
// built from; the walk is the published one (the links carry it, and the
// area pass ranked on it or an older one).
func (s *Server) badgeExpired(key *nodeBadgesCache, now time.Time) badgePasses {
	var e badgePasses
	old := func(at time.Time, every int64) bool { return every > 0 && !badgeFresh(at, now, time.Duration(every)) }
	if w := s.areaTrafficSnap.Load(); w != nil && old(w.builtAt, s.trafficEvery.Load()) {
		e |= badgeWalk
	}
	if key.links != nil && old(key.links.graphAt, s.graphEvery.Load()) {
		e |= badgeGraph
	}
	if s.store == nil {
		return e
	}
	if key.areas != nil {
		// No recomputer: the pass ran on this request (GetDagiAreaStats).
		if rc := s.store.recomputer(&s.store.recompDagiAreas); rc != nil && old(key.areas.generatedAt, int64(rc.interval)) {
			e |= badgeAreas
		}
	}
	if key.scores != nil && old(key.scores.at, s.store.bridgeEvery.Load()) {
		e |= badgeScores
	}
	return e
}

// badgeKey sets key's freshness inputs (#2093, #2111) from one clock
// read: the Firewall switch and its snapshot while it is fresh (an
// expired one is none, as before the first pass), and the set of expired
// passes. The page and the share card both key by them, so neither
// replaces the other's answer, and a warm answer built from a result that
// has since expired no longer matches the key. Call it once key's links,
// areas and scores are final.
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
