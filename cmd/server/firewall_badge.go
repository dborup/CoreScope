package main

// #1817 — the Firewall badge: a repeater seen keeping far-away unscoped
// flood traffic out of its area. Its name is "Firewall" everywhere (#2082): the
// badge, the share card, the Badges page's filter and the guide. It is observed behaviour, whatever the
// reason (a setting, the terrain, reception): never a prize and never a
// fault, so the Badges page does not count it as an award (like "Depend on
// it").
//
// Firmware (MeshCore): a repeater does not forward a flood when
// RoutingPolicy.h isFloodHopLimitExceeded says hops >= flood.max (any
// flood), hops >= flood.max.unscoped (ROUTE_TYPE_FLOOD, and
// TRANSPORT_FLOOD with transport code 0) or hops >= flood.max.advert
// (adverts); simple_repeater allowPacketForward drops a flood of an
// unknown or denied region (region denyf *: no unscoped flood at all).
// Mesh::onRecvPacket drops a packet it has already seen (wasSeen) before
// any of that. The position of a hop in an observed path is the number of
// hops the packet had when that repeater got it (Mesh::routeRecvPacket
// appends self).
//
// What one pass counts, over the last days (7) of the store, per repeater:
//
//   - passed on: its named hops in flood observations, by position, per
//     transmission and class: unscoped (FLOOD, or TRANSPORT_FLOOD whose
//     transmission frame has transport code 0) or scoped (any other code).
//     The route is the observation's own frame (wireRoute), else the
//     transmission's; the code is the transmission's frame (the store keeps
//     no observation frame, #881). Adverts and payloads repeaters never
//     flood-forward are left out, and so is every observation whose path
//     uses 1-byte hashes: with them nobody passes (#1817 measurement).
//   - neighbours: B -> R when R was named right after B in the paths of at
//     least minEdge transmissions (R heard B); every flood observation
//     counts here, adverts too. A hidden or blacklisted B is nobody's
//     neighbour (hides), so its floods never count as offers.
//   - offered: in a transmission R was not seen with at all (in no flood
//     observation of it, whatever the class: #1925 F2), the lowest
//     position+1 of a neighbour B that passed it on, when R could still
//     have added itself after B (fwRoom: the firmware's 64-byte path,
//     #1925 F3). A copy R had already seen proves nothing (wasSeen comes
//     first), and offers count only in hours R was seen passing on
//     anything: that clock hour, the one before or the one after, so
//     "active" means heard within about an hour either side (#1925 F6: a
//     repeater off for a shorter while, or a link that fell out, is not
//     told apart from a filter).
//   - possible: an ambiguous hop (a prefix two or more keys hold) that
//     could be R counts against R, never for it.
//
// Hop names (step 0 of the build): a 2- or 3-byte hop names a node only
// when exactly one key holds the prefix among every node row (any role),
// every observer, every hidden or blacklisted key and every archived node
// (inactive_nodes) last seen after the cutoff (propYieldCutoff: 30 days, or
// 7 days before the window, whole days); older archived nodes give way.
// That key must be a node that can relay and no listener-only observer.
// The measurement script once resolved against the repeaters of the nodes
// table only: two repeaters whose 2-byte prefixes sat on one busy route of
// other nodes got the same count. Under this rule a shared prefix never
// gives evidence for a badge.
//
// Verdict (firewallVerdict), per active repeater, N = the highest position
// it was seen passing an unscoped flood on at, plus one:
//
//   - "only up to hop N" (N <= MaxHop): no possible unscoped forward at N
//     or later, at least MinOffered unscoped offers at N or later, at least
//     MinNear unscoped floods passed on or (the gap, #1925: one near flood
//     no longer takes the badge away) at least MinScoped scoped floods
//     passed on, at least MinScopedFar scoped floods passed on from N or
//     later (an edge repeater cuts those too), and expect >= MinExpect over
//     positions N and later;
//   - "no unscoped flood seen": none passed on and none possible, at least
//     MinOffered unscoped offers, at least MinScoped scoped floods passed
//     on, and expect >= MinExpect over every position.
//
// Get and keep (#1925): a holder of the pass before, with the same variant
// and hop, keeps the badge while expect >= MinExpectKeep (8; as the hub
// badge keeps its own), so a repeater near the limit does not come and go
// from hour to hour. Only expect has a keep limit: hiding, an ambiguous hop
// or a new far flood ends it at once, and the first pass after a restart,
// or after a snapshot that expired (firewallMaxAge, #2093), asks
// MinExpect. A limit on expect counts as reached within 1e-9
// (atLeast), the rounding of offers split between neighbours (#1925 F7).
// With fewer than 23 whole hours of the window held (the store's coverage,
// firewallMinHours) no repeater holds it; the badge says those hours
// (#1925 F4). The snapshot
// is replaced once an hour, so a neighbour hidden since the last pass can
// still count until the next pass ends, about an hour (#1925 F5). A
// snapshot is served for less than firewallMaxAge (75 minutes) from its
// pass's start (#2093): when no later pass succeeded by then, both the
// node badges API and the share card have no Firewall badge and no
// firewallAt, as before the first pass, until one does. The next pass
// that succeeds takes no pass before (recomputeFirewall), as after a
// restart: the expired snapshot's holders no longer have the badge, so
// they need MinExpect again, not the keep limit.
//
// expect (fwExpect; PR #1897 reviews F1 and N1) is how many of the
// unscoped offers would be expected among its forwards if it treated them
// as it treats scoped floods, judged per neighbour and per depth. For each
// neighbour B that supplied unscoped offers (an offer several neighbours
// passed on is split evenly between them), at each depth d (B's position
// + 1, at N or later): B's part of the offers at d times the share of B's
// own scoped floods at depth d or deeper that it was seen taking from B
// (named right after B), out of all of them (under the offers' rules,
// room after B included). Only as deep or deeper (#1925 F1): a hop limit
// that let those through would have let the offer through too, so a
// general flood.max that stops both classes alike never earns the badge.
// One it was seen with after B from another neighbour only counts as not
// taken (second delta review F1): a repeater drops the second copy, so its
// path cannot tell whether it heard B too. Left out, B's share would read
// near 100 % for a repeater behind a firewall that carries B's scoped
// floods. One where it stands before B (or level with B) counts as
// neither (#1925 N1): it passed it on to B, or got it first elsewhere, and
// that says nothing about whether it hears B. A transmission that also has
// unscoped observations is no proof of a scoped flood taken (#1925 F2).
// So the share is a lower bound. Fewer than MinScopedFar such scoped
// floods from that deep: the offer adds nothing, too few to judge. So a
// weakly heard neighbour, few downstream observers or a general flood.max
// all keep expect low, and a strong neighbour that is itself a firewall
// (it passes on no far unscoped flood) cannot lend its share to the offers
// of a weak one.
//
// Load: the pass runs in the background once per firewallInterval (one
// hour), never on a request. copyFirewallTxs holds the store's read lock
// for one header per transmission (the observation slices, as the area
// traffic walk does: an observation never changes once stored, and ingest
// appends past the copied length); the walks over the observations run
// outside every lock: O(observations × hops), three passes (the third,
// with every N known, for expect; per event a walk of the edge's few depth
// cells), no allocation per observation (TestFirewallPassBound1817). The
// previous snapshot is served until the next one is published, or until
// it is firewallMaxAge old (firewallKey: one clock read and two
// comparisons per request, no lock). Memory:
// per node a few words, per repeater it ever counts nine short histograms,
// per neighbour edge four scalars, per edge into a repeater with far
// unscoped offers one cell per depth it saw (fwCells: at most 32 each, at
// most fwMaxCells in all) and per supplying neighbour one entry, all
// dropped after the pass; the snapshot keeps only the holders.
//
// Config: nodeBadges.firewall.* (FirewallBadgeConfig), on by default; later
// in the customizer (AGENTS.md rule 8).

import (
	"cmp"
	"log"
	"runtime/debug"
	"slices"
	"strings"
	"time"
)

const (
	firewallInterval = time.Hour
	// firewallMaxAge (#2093): a snapshot this old or older counts as no
	// snapshot, on the node badges API and the share card alike
	// (firewallKey), so failed or not-ready passes cannot keep an old
	// badge up. The schedule (runAreaTrafficLoop): once a pass was built,
	// the next try starts firewallInterval after the last one ended,
	// built, failed or not ready alike (the 10 s retry applies only before
	// the first built pass). builtAt is a pass's start, so a normal
	// snapshot is served until the next pass ends: its own length plus the
	// interval plus the next pass's length. firewallGrace covers those two
	// lengths: a pass over 2 million observations takes about 1 s
	// (BenchmarkFirewallPass2M1817), so two passes of up to 7 minutes each
	// never make a badge blink. One failed or not-ready pass puts the next
	// try an interval later still (about 2 h): the badge is gone from
	// 75 minutes until a pass succeeds.
	firewallGrace  = 15 * time.Minute
	firewallMaxAge = firewallInterval + firewallGrace
	// fwMaxPos caps a position; deeper hops count at fwMaxPos.
	fwMaxPos = 64
	// fwMaxEdges bounds the neighbour pairs one pass tracks (the live
	// network has about 9,000); a pair first seen past it is not counted.
	fwMaxEdges = 200000
)

// Transport classes of a transmission's frame.
const (
	fwCodeNone   uint8 = iota // not TRANSPORT_FLOOD, or the code is unreadable
	fwCodeZero                // TRANSPORT_FLOOD, transport code 0: unscoped
	fwCodeScoped              // TRANSPORT_FLOOD, any other code
)

// Badge variants.
const (
	firewallUpToHop    = "upToHop"
	firewallNoUnscoped = "noUnscoped"
)

// firewallForwarded is the payload types a repeater flood-forwards, adverts
// aside (Mesh::onRecvPacket): REQ RESPONSE TXT ACK GRP_TXT GRP_DATA
// ANON_REQ PATH.
var firewallForwarded = [16]bool{0: true, 1: true, 2: true, 3: true, 5: true, 6: true, 7: true, 8: true}

// FirewallBadgeConfig is config.json's nodeBadges.firewall block. Missing
// values (or ones out of range) keep the defaults of defaultFirewallRules.
type FirewallBadgeConfig struct {
	Enabled    *bool `json:"enabled,omitempty"`
	MaxHop     *int  `json:"maxHop,omitempty"`
	MinOffered *int  `json:"minOffered,omitempty"`
	MinExpect  *int  `json:"minExpect,omitempty"`
	// MinExpectKeep is the holder's lower limit (#1925); at most MinExpect.
	MinExpectKeep *int `json:"minExpectKeep,omitempty"`
	MinNear       *int `json:"minNear,omitempty"`
	MinScopedFar  *int `json:"minScopedFar,omitempty"`
	MinScoped     *int `json:"minScoped,omitempty"`
	MinEdge       *int `json:"minEdge,omitempty"`
	Days          *int `json:"days,omitempty"`
}

// firewallRules are the limits a pass and its verdicts use.
type firewallRules struct {
	MaxHop     int // N at most
	MinOffered int // K: unscoped offers (both variants)
	MinExpect  int // far unscoped forwards observers would have seen (fwExpect; both variants)
	// MinExpectKeep: expect a holder of the pass before keeps the badge
	// down to (#1925, like the hub badge's keep limits); at most MinExpect.
	// Not after a restart or an expired snapshot (#2093).
	MinExpectKeep int
	MinNear       int // M: unscoped floods passed on below N
	MinScopedFar  int // scoped floods passed on at N or later; also per supplying neighbour, to judge its share
	MinScoped     int // "no unscoped flood": scoped floods passed on
	MinEdge       int // transmissions that make B a neighbour of R
	Days          int // the window
}

func defaultFirewallRules() firewallRules {
	return firewallRules{MaxHop: 4, MinOffered: 10, MinExpect: 10, MinExpectKeep: 8, MinNear: 30, MinScopedFar: 5, MinScoped: 30, MinEdge: 3, Days: 7}
}

// FirewallRules is the pass's limits and whether it runs: on unless
// nodeBadges.enabled or nodeBadges.firewall.enabled is false.
func (c *Config) FirewallRules() (firewallRules, bool) {
	r := defaultFirewallRules()
	if !c.NodeBadgesEnabled() {
		return r, false
	}
	if c == nil || c.NodeBadges == nil || c.NodeBadges.Firewall == nil {
		return r, true
	}
	f := c.NodeBadges.Firewall
	set := func(dst *int, v *int, lo, hi int) {
		if v != nil && *v >= lo && *v <= hi {
			*dst = *v
		}
	}
	set(&r.MaxHop, f.MaxHop, 1, fwMaxPos-1)
	set(&r.MinOffered, f.MinOffered, 1, 1<<30)
	set(&r.MinExpect, f.MinExpect, 1, 1<<30)
	set(&r.MinExpectKeep, f.MinExpectKeep, 1, 1<<30)
	r.MinExpectKeep = min(r.MinExpectKeep, r.MinExpect)
	set(&r.MinNear, f.MinNear, 1, 1<<30)
	set(&r.MinScopedFar, f.MinScopedFar, 1, 1<<30)
	set(&r.MinScoped, f.MinScoped, 1, 1<<30)
	set(&r.MinEdge, f.MinEdge, 1, 1<<30)
	set(&r.Days, f.Days, 1, 30)
	return r, f.Enabled == nil || *f.Enabled
}

// firewallTx is one transmission's header, copied under the store's read
// lock: its observations, route state, payload type and transport class.
type firewallTx struct {
	obs   []*StoreObs
	route txRoute
	ptype int8 // -1: unknown
	code  uint8
}

// firewallTxOf copies tx's header (caller holds the store's read lock).
func firewallTxOf(tx *StoreTx) firewallTx {
	out := firewallTx{obs: tx.Observations, route: snapshotTxRoute(tx), ptype: -1}
	raw := tx.RawHex
	if h, ok := hexByte(raw, 0); ok {
		out.ptype = int8(h >> 2 & 15)
		if h&3 == RouteTransportFlood && len(raw) >= 6 {
			if code, ok := hexWord(raw[2:6]); ok {
				out.code = fwCodeScoped
				if code == 0 {
					out.code = fwCodeZero
				}
			}
		}
	} else if tx.PayloadType != nil && *tx.PayloadType >= 0 && *tx.PayloadType < 16 {
		out.ptype = int8(*tx.PayloadType)
	}
	return out
}

// hexWord is the 4-hex word at the start of s (hexByte, automatic_senders.go).
func hexWord(s string) (uint16, bool) {
	a, ok1 := hexByte(s, 0)
	b, ok2 := hexByte(s, 1)
	return uint16(a)<<8 | uint16(b), ok1 && ok2
}

// copyFirewallTxs copies one header per transmission that has
// observations: O(transmissions) under the read lock, no observation
// copied (see copyAreaTrafficTxs). The walks pick the window's
// observations by their own time.
func (s *PacketStore) copyFirewallTxs() []firewallTx {
	s.mu.RLock()
	n := len(s.packets)
	s.mu.RUnlock()
	out := make([]firewallTx, 0, n+n/16) // sized outside the lock
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, tx := range s.packets {
		if len(tx.Observations) != 0 {
			out = append(out, firewallTxOf(tx))
		}
	}
	return out
}

// firewallResolverFrom is the pass's hop names (see the file comment):
// newPropResolverYielding over the active nodes, the archived ones in
// inactive, the observers and the hidden keys in extra, where an archived
// node last seen before cutoff gives way. extra is changed.
func firewallResolverFrom(nodes []nodeInfo, inactive *propInactiveSnapshot, observers []string, extra map[string]struct{}, now, cutoff time.Time) *propResolver {
	combined, yield, _ := inactive.mergeBy(nodes, extra, now, func(n *nodeInfo) bool {
		return !n.LastSeen.IsZero() && n.LastSeen.Before(cutoff)
	})
	return newPropResolverYielding(combined, observers, extra, yield)
}

// firewallResolver is firewallResolverFrom on the store's node snapshot,
// archived roster, observers and hidden keys; nil while any of them is not
// usable. active is how many of its node rows are current.
func (s *PacketStore) firewallResolver(now, from time.Time) (r *propResolver, active int) {
	ix := s.prop
	if ix == nil {
		return nil, 0
	}
	nodes, pm, ok := s.getCachedNodesAndPMOK()
	if !ok {
		return nil, 0
	}
	nodes = pm.propNodes(nodes)
	inactive := ix.inactive.Load()
	if s.db != nil && s.db.conn != nil && !s.propInactiveUsable(inactive) {
		return nil, 0
	}
	ix.mu.Lock()
	ids := make([]string, 0, len(ix.observers))
	for id := range ix.observers {
		ids = append(ids, id)
	}
	ix.mu.Unlock()
	extra := map[string]struct{}{}
	if snap := s.hiddenSnap.Load(); snap != nil {
		for k := range snap.pk {
			extra[k] = struct{}{}
		}
	}
	if s.config != nil {
		hiddenConfigKeys(s.config, extra)
	}
	return firewallResolverFrom(nodes, inactive, ids, extra, now, propYieldCutoff(now, from)), len(nodes)
}

// fwHist is a histogram by position.
type fwHist [fwMaxPos + 1]int32

// sumFrom is the count at position p or later.
func (h *fwHist) sumFrom(p int) int {
	n := 0
	for i := max(p, 0); i <= fwMaxPos; i++ {
		n += int(h[i])
	}
	return n
}

// maxPos is the highest position with a count, -1 without any.
func (h *fwHist) maxPos() int {
	for i := fwMaxPos; i >= 0; i-- {
		if h[i] != 0 {
			return i
		}
	}
	return -1
}

// fwStats is one repeater's counts. Per transmission and class: fwdUMin and
// fwdUMax its lowest and highest unscoped position, fwdSMax its highest
// scoped one; offU, offS the offer position; offUAmb unscoped offers set
// aside because an ambiguous hop there could be it; ambUMax, ambSMax the
// highest ambiguous hop that could be it; inactive offers set aside
// because it was not seen in that hour.
type fwStats struct {
	fwdUMin, fwdUMax, fwdSMax, offU, offS, offUAmb, ambUMax, ambSMax fwHist
	inactive                                                         int
	hidden                                                           bool // the badges' hidden rule: no holder
	// suppliers: the neighbours behind its unscoped offers from far on
	// (walk 3), most offers first.
	suppliers []fwSupplier
}

// far is the first position the verdict counts: N, one past the highest
// unscoped position it was seen at; 0 (every position) without any.
func (s *fwStats) far() int {
	return s.fwdUMax.maxPos() + 1
}

// firewallStats is one pass's counts, by lower-case key of every active
// repeater with any count (hidden ones too: the badge build drops them).
type firewallStats struct {
	byPK map[string]*fwStats
	// passes and paths count the walks and the paths they read, for the
	// bound test; saturated the edges that ran out of depth cells.
	passes, paths, saturated int
}

// firewallInput is what a pass reads; nothing else.
type firewallInput struct {
	txs      []firewallTx
	r        *propResolver
	active   int                 // r.nodes[:active] are the current node rows
	nonRelay map[string]struct{} // listener-only observers, lower case; nil: none
	from     time.Time
	now      time.Time
	minEdge  int
	// hides is the badges' hidden rule (badgeHides); a node it hides is no
	// neighbour, so its floods are nobody's offers. nil: nothing hidden.
	hides func(pubkey, name string) bool
}

// fwHop is one hop of the observation being read.
type fwHop struct {
	id  int32  // named node index, -1 none
	amb bool   // a prefix two or more keys hold
	key uint64 // packed prefix (propHexKey), 0 when not a 2- or 3-byte hex hop
}

// fwObsReader reads the window's flood observations and names their hops.
type fwObsReader struct {
	in    *firewallInput
	relay []bool // can be named: relays, no listener-only observer
	hops  []fwHop
	hs    uint8 // the path's hash size in bytes (its widest hop)
}

// read names the hops of o; ok false when o is not a flood observation of
// the window with a readable path of at least one hop.
func (rd *fwObsReader) read(tx *firewallTx, o *StoreObs) (route int, at time.Time, ok bool) {
	if o == nil || strings.EqualFold(o.Direction, "tx") {
		return 0, at, false
	}
	route, ok = tx.route.observationRouteType(o)
	if !ok || (route != RouteFlood && route != RouteTransportFlood) {
		return 0, at, false
	}
	at, ok = o.ParsedTime()
	if !ok || at.Before(rd.in.from) || at.After(rd.in.now) {
		return 0, at, false
	}
	rd.hops, rd.hs = rd.hops[:0], 0
	it := newPropHopIter(o.PathJSON)
	for {
		h, more := it.next()
		if !more {
			break
		}
		rd.hops = append(rd.hops, rd.name(h))
		rd.hs = max(rd.hs, uint8(min(len(h)/2, 255)))
	}
	return route, at, !it.bad && len(rd.hops) > 0
}

// name is a hop's node index (only a 2- or 3-byte prefix that exactly one
// key holds, and that key a relay), or whether it is ambiguous.
func (rd *fwObsReader) name(tok string) fwHop {
	// A 1-byte hop is never named nor ambiguous: an observation with
	// 1-byte hashes gives no evidence at all (the resolver holds no 2-hex
	// prefix either).
	if len(tok) != 4 && len(tok) != 6 {
		return fwHop{id: -1}
	}
	k, ok := propHexKey(tok)
	if !ok {
		return fwHop{id: -1}
	}
	idx, held := rd.in.r.uniq[k]
	switch {
	case !held:
		return fwHop{id: -1, key: k}
	case idx == -1:
		return fwHop{id: -1, amb: true, key: k}
	case idx < 0 || !rd.relay[idx]:
		return fwHop{id: -1, key: k}
	}
	return fwHop{id: idx, key: k}
}

// fwGroup is one transmission's observations of one class.
type fwGroup struct {
	stamp   int32 // the transmission's stamp while in use
	hour    int64
	hs      uint8   // hash size (fwObsReader.hs), the widest of its observations
	touched []int32 // named nodes, in first-seen order
	amb     []fwAmb
}

// fwMaxPath is the firmware's MAX_PATH_SIZE (MeshCore.h): a path holds at
// most 64 bytes of hashes.
const fwMaxPath = 64

// fwRoom reports whether a repeater could still add itself to the path
// after a neighbour at position pos (#1925 F3): that copy has pos+1 hashes
// of hs bytes, and Mesh::routeRecvPacket forwards a flood only while
// (n+1) × hash size <= MAX_PATH_SIZE. A copy with no room is no offer and
// no scoped flood of that neighbour's to judge it by.
func fwRoom(pos, hs uint8) bool {
	return (int(pos)+2)*int(hs) <= fwMaxPath
}

// fwInTx marks, per transmission, every node named in any of its flood
// observations, whatever the class (#1925 F2): a repeater seen with a
// transmission in one class was never offered it in the other.
type fwInTx []int32

func (t fwInTx) mark(rd *fwObsReader, stamp int32) {
	for _, hp := range rd.hops {
		if hp.id >= 0 {
			t[hp.id] = stamp
		}
	}
}

type fwAmb struct {
	key uint64
	pos uint8
}

type fwEdge struct{ count, stamp int32 }

// buildFirewallStats is one pass: three walks over in.txs, the first for
// the neighbours and the hours each node was seen in, the second for the
// counts, the third for the supplying neighbours (fwSupplierWalk).
// O(observations × hops); no allocation per observation.
func buildFirewallStats(in firewallInput) *firewallStats {
	st := &firewallStats{byPK: map[string]*fwStats{}}
	if in.r == nil {
		return st
	}
	nn := len(in.r.nodes)
	rd := &fwObsReader{in: &in, relay: make([]bool, nn)}
	cand := make([]bool, nn)
	quiet := make([]bool, nn) // hidden: offers nothing
	candPrefix := map[uint64][]int32{}
	for i := range in.r.nodes {
		n := &in.r.nodes[i]
		if !canAppearInPath(n.Role) || !in.r.rawOK[i] {
			continue
		}
		quiet[i] = in.hides != nil && in.hides(in.r.pks[i], n.Name)
		if _, listener := in.nonRelay[in.r.pks[i]]; listener {
			continue
		}
		rd.relay[i] = true
		if i < in.active && normalizeRole(n.Role) == "repeater" {
			cand[i] = true
			for _, l := range [...]int{4, 6} {
				if k, ok := propHexKey(in.r.pks[i][:l]); ok {
					candPrefix[k] = append(candPrefix[k], int32(i))
				}
			}
		}
	}

	// Walk 1: neighbours (distinct transmissions per heard-after pair) and
	// the hours each node was seen passing anything on.
	fromH := in.from.Unix() / 3600
	nH := in.now.Unix()/3600 - fromH + 1
	words := int((nH + 63) / 64)
	seenAt := make([]uint64, nn*words)
	edgeOf := map[uint64]int32{}
	var edges []fwEdge
	st.passes++
	for ti := range in.txs {
		tx := &in.txs[ti]
		stamp := int32(ti + 1)
		for _, o := range tx.obs {
			if _, at, ok := rd.read(tx, o); ok {
				st.paths++
				h := at.Unix()/3600 - fromH
				prev := int32(-1)
				for _, hp := range rd.hops {
					if hp.id >= 0 {
						seenAt[int(hp.id)*words+int(h>>6)] |= 1 << (h & 63)
						if prev >= 0 && prev != hp.id {
							k := uint64(uint32(prev))<<32 | uint64(uint32(hp.id))
							e, known := edgeOf[k]
							if !known && len(edges) < fwMaxEdges {
								e, known = int32(len(edges)), true
								edgeOf[k] = e
								edges = append(edges, fwEdge{})
							}
							if known && edges[e].stamp != stamp {
								edges[e].stamp = stamp
								edges[e].count++
							}
						}
					}
					prev = hp.id
				}
			}
		}
	}
	out := make([][]fwOut, nn)
	for k, e := range edgeOf {
		if a := int32(k >> 32); int(edges[e].count) >= in.minEdge && !quiet[a] {
			out[a] = append(out[a], fwOut{r: int32(uint32(k)), e: e})
		}
	}
	seen := func(r int32, hour int64) bool {
		for h := hour - 1; h <= hour+1; h++ {
			if h >= 0 && h < nH && seenAt[int(r)*words+int(h>>6)]&(1<<(h&63)) != 0 {
				return true
			}
		}
		return false
	}

	// Walk 2: per transmission and class, who passed it on where, who was
	// offered it and which ambiguous hops could have been whom.
	stats := make([]*fwStats, nn)
	statOf := func(i int32) *fwStats {
		if stats[i] == nil {
			stats[i] = &fwStats{}
		}
		return stats[i]
	}
	var (
		fwdStamp   [2][]int32
		fwdMin     [2][]uint8
		fwdMax     [2][]uint8
		groups     [2]fwGroup
		inTx       = make(fwInTx, nn)
		offDeep    = make([]uint8, len(edges)) // per edge: its deepest unscoped offer, 0 none
		offStamp   = make([]int32, nn)
		offPos     = make([]uint8, nn)
		ambStamp   = make([]int32, nn)
		ambPos     = make([]uint8, nn)
		offTouched []int32
		ambTouched []int32
	)
	for c := range fwdStamp {
		fwdStamp[c], fwdMin[c], fwdMax[c] = make([]int32, nn), make([]uint8, nn), make([]uint8, nn)
	}
	st.passes++
	for ti := range in.txs {
		tx := &in.txs[ti]
		stamp := int32(ti + 1)
		if !tx.forwarded() {
			// Counted in walk 1 only; the paths still count for the bound.
			for _, o := range tx.obs {
				if _, _, ok := rd.read(tx, o); ok {
					st.paths++
				}
			}
			continue
		}
		for _, o := range tx.obs {
			route, at, ok := rd.read(tx, o)
			if !ok {
				continue
			}
			st.paths++
			inTx.mark(rd, stamp)
			c := fwClass(route, tx.code)
			if c < 0 {
				continue // neither class
			}
			g := &groups[c]
			if g.stamp != stamp {
				g.stamp, g.hour, g.hs, g.touched, g.amb = stamp, at.Unix()/3600, 0, g.touched[:0], g.amb[:0]
			}
			g.hs = max(g.hs, rd.hs)
			for i, hp := range rd.hops {
				pos := uint8(min(i, fwMaxPos))
				switch {
				case hp.id >= 0:
					if fwdStamp[c][hp.id] != stamp {
						fwdStamp[c][hp.id], fwdMin[c][hp.id], fwdMax[c][hp.id] = stamp, pos, pos
						g.touched = append(g.touched, hp.id)
					} else {
						// No min on uint8 here: routes_test.go declares an
						// int min that shadows the builtin in the test build.
						if pos < fwdMin[c][hp.id] {
							fwdMin[c][hp.id] = pos
						}
						fwdMax[c][hp.id] = max(fwdMax[c][hp.id], pos)
					}
				case hp.amb:
					found := false
					for j := range g.amb {
						if g.amb[j].key == hp.key {
							g.amb[j].pos, found = max(g.amb[j].pos, pos), true
						}
					}
					if !found {
						g.amb = append(g.amb, fwAmb{key: hp.key, pos: pos})
					}
				}
			}
		}
		for c := range groups {
			g := &groups[c]
			if g.stamp != stamp {
				continue
			}
			gs := stamp*2 + int32(c) // distinct per group: offer and ambiguity stamps
			offTouched, ambTouched = offTouched[:0], ambTouched[:0]
			for _, b := range g.touched {
				if !fwRoom(fwdMin[c][b], g.hs) {
					continue
				}
				o := uint8(min(int(fwdMin[c][b])+1, fwMaxPos))
				for _, x := range out[b] {
					r := x.r
					if inTx[r] == stamp || !cand[r] {
						continue
					}
					if c == 0 {
						offDeep[x.e] = max(offDeep[x.e], o)
					}
					if offStamp[r] != gs {
						offStamp[r], offPos[r] = gs, o
						offTouched = append(offTouched, r)
					} else if o < offPos[r] {
						offPos[r] = o
					}
				}
			}
			for _, a := range g.amb {
				for _, r := range candPrefix[a.key] {
					if fwdStamp[c][r] == stamp {
						continue
					}
					if ambStamp[r] != gs {
						ambStamp[r], ambPos[r] = gs, a.pos
						ambTouched = append(ambTouched, r)
					} else if a.pos > ambPos[r] {
						ambPos[r] = a.pos
					}
				}
			}
			for _, r := range g.touched {
				if !cand[r] {
					continue
				}
				s := statOf(r)
				if c == 0 {
					s.fwdUMin[fwdMin[c][r]]++
					s.fwdUMax[fwdMax[c][r]]++
				} else {
					s.fwdSMax[fwdMax[c][r]]++
				}
			}
			for _, r := range ambTouched {
				if c == 0 {
					statOf(r).ambUMax[ambPos[r]]++
				} else {
					statOf(r).ambSMax[ambPos[r]]++
				}
			}
			for _, r := range offTouched {
				s := statOf(r)
				switch {
				case ambStamp[r] == gs:
					if c == 0 {
						s.offUAmb[offPos[r]]++
					}
				case !seen(r, g.hour-fromH):
					s.inactive++
				case c == 0:
					s.offU[offPos[r]]++
				default:
					s.offS[offPos[r]]++
				}
			}
		}
	}
	fwSupplierWalk(&in, rd, st, stats, fwSupplierIn{out: out, edgeOf: edgeOf, nEdges: len(edges), offDeep: offDeep, candPrefix: candPrefix, seen: seen, fromH: fromH})
	for i, s := range stats {
		if s != nil {
			s.hidden = quiet[i]
			st.byPK[in.r.pks[i]] = s
		}
	}
	return st
}

// forwarded reports whether repeaters flood-forward tx's payload type,
// adverts aside.
func (tx *firewallTx) forwarded() bool {
	return tx.ptype >= 0 && tx.ptype != PayloadADVERT && firewallForwarded[tx.ptype]
}

// fwClass is an observation's class: 0 unscoped, 1 scoped, -1 neither.
func fwClass(route int, code uint8) int {
	if route != RouteTransportFlood {
		return 0
	}
	switch code {
	case fwCodeZero:
		return 0
	case fwCodeScoped:
		return 1
	}
	return -1
}

// fwOut is a neighbour edge B -> R in B's list: R and the edge's index.
type fwOut struct{ r, e int32 }

// fwSupplier is one neighbour that supplied a repeater unscoped offers
// (PR #1897 N1), over the verdict's positions (far): its part of those
// offers (an offer several neighbours passed on is split evenly between
// them), and of its own scoped floods from that far the ones the repeater
// was seen taking from it (named right after it) and the ones it was not:
// seen after it in the path from another neighbour only, or not seen with
// at all (under the offers' rules: no ambiguous hop that could be it, seen
// active in that hour). depths splits the three by depth (#1925 F1),
// deepest first; nil is one depth, the totals.
type fwSupplier struct {
	pk          string
	offered     float64
	taken, left int32
	depths      []fwDepth
}

// fwDepth is a supplier's counts at one depth: the position the repeater
// would have had right after the neighbour (the neighbour's position + 1).
type fwDepth struct {
	offered     float64
	taken, left int32
	depth       uint8
}

// fwDepthCell is one fwDepth of an edge in fwCells: next is the edge's next
// cell, shallower (-1: none).
type fwDepthCell struct {
	fwDepth
	next int32
}

// fwMaxCells bounds the depth cells of one pass. The firmware's 64-byte
// path keeps a depth at 31 or less (fwRoom), so an edge holds at most 32;
// an edge that would need a cell past the bound is saturated and supplies
// nothing (never a partial count).
const fwMaxCells = 1 << 20

// fwSaturated is the head of an edge that ran out of cells.
const fwSaturated = -2

// fwCells are the sparse counters of walk 3: per edge a list of the depths
// it saw, deepest first, in one slab. Only an edge that made unscoped offers
// to a repeater from its far on gets cells, and only at the depths it saw.
type fwCells struct {
	head  []int32 // per edge: the deepest cell, -1 none, fwSaturated
	cells []fwDepthCell
}

// at is edge e's cell at depth d, made when missing; nil when the edge is
// saturated. The pointer is good until the next call.
func (c *fwCells) at(e int32, d uint8) *fwDepthCell {
	prev, i := int32(-1), c.head[e]
	if i == fwSaturated {
		return nil
	}
	for i >= 0 && c.cells[i].depth > d {
		prev, i = i, c.cells[i].next
	}
	if i >= 0 && c.cells[i].depth == d {
		return &c.cells[i]
	}
	if len(c.cells) >= fwMaxCells {
		c.head[e] = fwSaturated
		return nil
	}
	n := int32(len(c.cells))
	c.cells = append(c.cells, fwDepthCell{fwDepth: fwDepth{depth: d}, next: i})
	if prev < 0 {
		c.head[e] = n
	} else {
		c.cells[prev].next = n
	}
	return &c.cells[n]
}

// fwSupplierIn is what walk 3 reuses from walks 1 and 2.
type fwSupplierIn struct {
	out        [][]fwOut
	edgeOf     map[uint64]int32
	nEdges     int
	offDeep    []uint8 // per edge: the deepest unscoped offer walk 2 saw it make, 0 none
	candPrefix map[uint64][]int32
	seen       func(r int32, hour int64) bool
	fromH      int64
}

// fwSupplierWalk is walk 3: with each repeater's far position known, it
// fills fwStats.suppliers of every repeater with unscoped offers from
// there. Per edge into such a repeater it keeps a cell per depth seen
// (fwCells), no histogram; nothing runs when no repeater has such offers.
// O(observations × hops × depths of an edge), no allocation per
// observation.
func fwSupplierWalk(in *firewallInput, rd *fwObsReader, st *firewallStats, stats []*fwStats, w fwSupplierIn) {
	nn := len(in.r.nodes)
	need := make([]bool, nn)
	far := make([]uint8, nn)
	anyNeed := false
	for i, s := range stats {
		if s == nil {
			continue
		}
		if n := s.far(); s.offU.sumFrom(n) > 0 {
			need[i], far[i], anyNeed = true, uint8(n), true
		}
	}
	if !anyNeed {
		return
	}
	cells := fwCells{head: make([]int32, w.nEdges)}
	for e := range cells.head {
		cells.head[e] = -1
	}
	adj := make([]int32, w.nEdges) // group stamp: B -> R named in a scoped path of it
	var (
		fwdStamp   [2][]int32
		fwdMin     [2][]uint8
		groups     [2]fwGroup
		inTx       = make(fwInTx, nn)
		offStamp   = make([]int32, nn)
		offPos     = make([]uint8, nn)
		offCnt     = make([]int32, nn)
		ambStamp   = make([]int32, nn)
		offTouched []int32
	)
	for c := range fwdStamp {
		fwdStamp[c], fwdMin[c] = make([]int32, nn), make([]uint8, nn)
	}
	st.passes++
	for ti := range in.txs {
		tx := &in.txs[ti]
		stamp := int32(ti + 1)
		if !tx.forwarded() {
			for _, o := range tx.obs {
				if _, _, ok := rd.read(tx, o); ok {
					st.paths++
				}
			}
			continue
		}
		for _, o := range tx.obs {
			route, at, ok := rd.read(tx, o)
			if !ok {
				continue
			}
			st.paths++
			inTx.mark(rd, stamp)
			c := fwClass(route, tx.code)
			if c < 0 {
				continue
			}
			g := &groups[c]
			if g.stamp != stamp {
				g.stamp, g.hour, g.hs, g.touched, g.amb = stamp, at.Unix()/3600, 0, g.touched[:0], g.amb[:0]
			}
			g.hs = max(g.hs, rd.hs)
			gs := stamp*2 + int32(c)
			prev := int32(-1)
			for i, hp := range rd.hops {
				pos := uint8(min(i, fwMaxPos))
				switch {
				case hp.id >= 0:
					if fwdStamp[c][hp.id] != stamp {
						fwdStamp[c][hp.id], fwdMin[c][hp.id] = stamp, pos
						g.touched = append(g.touched, hp.id)
					} else if pos < fwdMin[c][hp.id] {
						fwdMin[c][hp.id] = pos
					}
					// Scoped copies only: an unscoped copy of the same
					// transmission must not hide the scoped one (F2).
					if c == 1 && prev >= 0 && prev != hp.id && need[hp.id] {
						if e, ok := w.edgeOf[uint64(uint32(prev))<<32|uint64(uint32(hp.id))]; ok {
							adj[e] = gs
						}
					}
				case hp.amb:
					found := false
					for j := range g.amb {
						found = found || g.amb[j].key == hp.key
					}
					if !found {
						g.amb = append(g.amb, fwAmb{key: hp.key, pos: pos})
					}
				}
				prev = hp.id
			}
		}
		for c := range groups {
			g := &groups[c]
			if g.stamp != stamp {
				continue
			}
			gs := stamp*2 + int32(c)
			for _, a := range g.amb {
				for _, r := range w.candPrefix[a.key] {
					if need[r] && fwdStamp[c][r] != stamp {
						ambStamp[r] = gs
					}
				}
			}
			hour := g.hour - w.fromH
			if c == 1 {
				fwScopedControls(&cells, w, g, stamp, gs, groups[0].stamp == stamp, need, far, adj, fwdStamp[1], fwdMin[1], inTx, ambStamp, hour)
				continue
			}
			// Unscoped: the offer counts as in walk 2 (its lowest position,
			// no ambiguous hop, active, a neighbour with room) and is split
			// between its suppliers, each at its own depth.
			offTouched = offTouched[:0]
			for _, b := range g.touched {
				if !fwRoom(fwdMin[c][b], g.hs) {
					continue
				}
				o := uint8(min(int(fwdMin[c][b])+1, fwMaxPos))
				for _, x := range w.out[b] {
					r := x.r
					if !need[r] || inTx[r] == stamp {
						continue
					}
					if offStamp[r] != gs {
						offStamp[r], offPos[r], offCnt[r] = gs, o, 1
						offTouched = append(offTouched, r)
					} else {
						if o < offPos[r] { // no min on uint8: see walk 2
							offPos[r] = o
						}
						offCnt[r]++
					}
				}
			}
			for _, r := range offTouched {
				if offPos[r] < far[r] || ambStamp[r] == gs || !w.seen(r, hour) {
					offCnt[r] = 0
				}
			}
			for _, b := range g.touched {
				if !fwRoom(fwdMin[c][b], g.hs) {
					continue
				}
				o := uint8(min(int(fwdMin[c][b])+1, fwMaxPos))
				for _, x := range w.out[b] {
					if r := x.r; need[r] && offStamp[r] == gs && offCnt[r] > 0 && inTx[r] != stamp {
						if cell := cells.at(x.e, o); cell != nil {
							cell.offered += 1 / float64(offCnt[r])
						}
					}
				}
			}
		}
	}
	fwSuppliersOf(in, st, stats, w, need, &cells)
}

// fwScopedControls counts one scoped transmission for walk 3 (#1925): for
// every neighbour B with room after it and every repeater R that needs it,
// at B's depth when that is at least R's far: taken when R was named right
// after B, unless the transmission also has unscoped observations (F2: no
// proof); not taken when R was named after B's lowest position (N1: one R
// passed on to B, or got first from another, says nothing about hearing
// B), or R was not seen with it at all in either class (no ambiguous hop
// that could be it, active in that hour).
func fwScopedControls(cells *fwCells, w fwSupplierIn, g *fwGroup, stamp, gs int32, mixed bool, need []bool, far []uint8, adj []int32,
	fwdStamp []int32, fwdMin []uint8, inTx fwInTx, ambStamp []int32, hour int64) {
	for _, b := range g.touched {
		if !fwRoom(fwdMin[b], g.hs) {
			continue
		}
		o := uint8(min(int(fwdMin[b])+1, fwMaxPos))
		for _, x := range w.out[b] {
			r := x.r
			// Only an edge that made an unscoped offer from far on needs
			// its scoped floods (no cell for the others).
			if !need[r] || o < far[r] || w.offDeep[x.e] < max(far[r], 1) {
				continue
			}
			taken, left := false, false
			switch {
			case fwdStamp[r] == stamp:
				if adj[x.e] == gs {
					taken = !mixed
				} else {
					left = fwdMin[r] > fwdMin[b]
				}
			case inTx[r] == stamp: // seen with it in the other class only
			default:
				left = ambStamp[r] != gs && w.seen(r, hour)
			}
			if !taken && !left {
				continue
			}
			if cell := cells.at(x.e, o); cell != nil {
				if taken {
					cell.taken++
				} else {
					cell.left++
				}
			}
		}
	}
}

// fwSuppliersOf turns walk 3's cells into each repeater's suppliers: one
// backing slice for the suppliers and one for their depths, most offers
// first. A saturated edge supplies nothing.
func fwSuppliersOf(in *firewallInput, st *firewallStats, stats []*fwStats, w fwSupplierIn, need []bool, cells *fwCells) {
	nn := len(in.r.nodes)
	offered := func(e int32) float64 {
		t := 0.0
		for i := cells.head[e]; i >= 0; i = cells.cells[i].next {
			t += cells.cells[i].offered
		}
		return t
	}
	cnt := make([]int32, nn)
	total, depths := 0, 0
	for k, e := range w.edgeOf {
		if cells.head[e] == fwSaturated {
			st.saturated++
			continue
		}
		if r := int32(uint32(k)); need[r] && offered(e) > 0 {
			cnt[r]++
			total++
			for i := cells.head[e]; i >= 0; i = cells.cells[i].next {
				depths++
			}
		}
	}
	all := make([]fwSupplier, 0, total)
	allDepths := make([]fwDepth, 0, depths)
	for i := range stats {
		if cnt[i] > 0 {
			at := len(all)
			all = all[:at+int(cnt[i])]
			stats[i].suppliers = all[at:at:len(all)]
		}
	}
	for k, e := range w.edgeOf {
		r := int32(uint32(k))
		if !need[r] || cells.head[e] < 0 || offered(e) == 0 {
			continue
		}
		x := fwSupplier{pk: in.r.pks[k>>32]}
		at := len(allDepths)
		for i := cells.head[e]; i >= 0; i = cells.cells[i].next {
			d := cells.cells[i].fwDepth
			x.offered += d.offered
			x.taken += d.taken
			x.left += d.left
			allDepths = append(allDepths, d)
		}
		x.depths = allDepths[at:len(allDepths):len(allDepths)]
		stats[r].suppliers = append(stats[r].suppliers, x)
	}
	for _, s := range stats {
		if s != nil && len(s.suppliers) > 1 {
			slices.SortFunc(s.suppliers, func(a, b fwSupplier) int {
				if a.offered != b.offered {
					return cmp.Compare(b.offered, a.offered)
				}
				return strings.Compare(a.pk, b.pk)
			})
		}
	}
}

// firewallHolder is a repeater's verdict: Variant, Hop (N, upToHop only),
// the numbers its text gives and the expectation behind it. Every count is
// over the same positions: N or later (noUnscoped: any).
type firewallHolder struct {
	Variant       string
	Hop           int
	Offered       int     // unscoped offers
	Near          int     // unscoped floods passed on (upToHop only; any position)
	Scoped        int     // scoped floods passed on (fwdS)
	ScopedAll     int     // scoped floods passed on at any position (the gap, #1925; dump only)
	ScopedOffered int     // scoped offers it was not seen with (offS; dump only)
	Expect        float64 // fwExpect over its supplying neighbours
	Kept          bool    // held only by the keep limit (MinExpectKeep, #1925; dump only)
}

// fwExpect is, summed over the supplying neighbours, the unscoped offers
// each gave times the share of its own scoped floods the repeater took
// from it, judged per depth (#1925 F1): an offer at depth d counts with
// taken / (taken + left) over that neighbour's scoped floods at depth d or
// deeper, the ones a hop limit that let them through would have let the
// offer through too. Fewer than minJudge of them: the offer adds nothing,
// too few to judge (so does a depth with none). See the file comment.
func fwExpect(sup []fwSupplier, minJudge int) float64 {
	e := 0.0
	for i := range sup {
		e += sup[i].expect(minJudge)
	}
	return e
}

// expect is one supplier's part of fwExpect.
func (x *fwSupplier) expect(minJudge int) float64 {
	if len(x.depths) == 0 {
		return fwShare(x.offered, int(x.taken), int(x.left), minJudge)
	}
	e, taken, left := 0.0, 0, 0
	for _, d := range x.depths { // deepest first: taken and left from d on
		taken += int(d.taken)
		left += int(d.left)
		if d.offered > 0 {
			e += fwShare(d.offered, taken, left, minJudge)
		}
	}
	return e
}

// fwShare is offered × taken / (taken + left), 0 below minJudge floods.
func fwShare(offered float64, taken, left, minJudge int) float64 {
	if n := taken + left; n > 0 && n >= minJudge {
		return offered * float64(taken) / float64(n)
	}
	return 0
}

// firewallVerdict is the rule (see the file comment) for a repeater that
// held no badge in the pass before.
func firewallVerdict(s *fwStats, r firewallRules) (firewallHolder, bool) {
	return firewallVerdictAfter(s, r, nil)
}

// firewallVerdictAfter is the rule for a repeater whose verdict in the
// pass before was prev (nil: no badge, or no pass since the start). expect
// needs MinExpect to get the badge; a holder with the same variant and hop
// keeps it down to MinExpectKeep (#1925, as the hub badge keeps its own).
// Every other limit holds as it is: a new far flood (another hop or
// variant) or an ambiguous hop ends it at once. expect reaches a limit
// within atLeast's 1e-9, the rounding of offers split between neighbours
// (#1925 F7: ten offers split between seven neighbours sum to 9.999…).
func firewallVerdictAfter(s *fwStats, r firewallRules, prev *firewallHolder) (firewallHolder, bool) {
	h := firewallHolder{ScopedAll: s.fwdSMax.sumFrom(0), Expect: fwExpect(s.suppliers, r.MinScopedFar)}
	var met bool
	if top := s.fwdUMax.maxPos(); top < 0 {
		h.Variant, h.Offered, h.Scoped, h.ScopedOffered = firewallNoUnscoped, s.offU.sumFrom(0), h.ScopedAll, s.offS.sumFrom(0)
		met = s.ambUMax.sumFrom(0) == 0 && h.Offered >= r.MinOffered && h.Scoped >= r.MinScoped
	} else {
		n := top + 1
		h.Variant, h.Hop, h.Offered, h.Near = firewallUpToHop, n, s.offU.sumFrom(n), s.fwdUMin.sumFrom(0)
		h.Scoped, h.ScopedOffered = s.fwdSMax.sumFrom(n), s.offS.sumFrom(n)
		// The gap (#1925): Near is at least 1 here. Fewer than MinNear near
		// floods do when it passed on MinScoped scoped ones, as without any.
		met = n <= r.MaxHop && s.ambUMax.sumFrom(n) == 0 && h.Offered >= r.MinOffered &&
			(h.Near >= r.MinNear || h.ScopedAll >= r.MinScoped) && h.Scoped >= r.MinScopedFar
	}
	switch {
	case !met:
		return h, false
	case atLeast(h.Expect, float64(r.MinExpect)):
		return h, true
	}
	h.Kept = prev != nil && prev.Variant == h.Variant && prev.Hop == h.Hop && atLeast(h.Expect, float64(r.MinExpectKeep))
	return h, h.Kept
}

// firewallSnapshot is one pass's holders; never changed after.
type firewallSnapshot struct {
	builtAt time.Time
	hours   int // the hours of the window the store held (firewallCoveredHours)
	rules   firewallRules
	holders map[string]firewallHolder // lower-case key
}

// firewallMinHours: with fewer whole hours of the window held, a pass keeps
// no holder at all (#1925 F4). 23, not 24: a store with retentionHours 24
// holds 23 whole hours right after a load (PR #1932 review, finding 1). A
// store whose history load failed or is unknown counts from its load or its
// first live packet, so it shows no Firewall badge until then plus 23 hours.
const firewallMinHours = 23

// firewallCoveredHours is how many whole hours of the window the store
// holds (its coverage, nodeAnalyticsCoverageLocked: retention, eviction,
// the history loaded), at most days × 24.
func firewallCoveredHours(c NodeAnalyticsCoverage, days int) int {
	return max(0, min(int(c.Seconds/3600), days*24))
}

// firewallHours is firewallCoveredHours of the store's coverage at now, and
// the coverage's reason (NodeAnalyticsCoverage.Reason).
func (s *PacketStore) firewallHours(days int, now time.Time) (int, string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	c := s.nodeAnalyticsCoverageLocked(days, now)
	return firewallCoveredHours(c, days), c.Reason
}

// firewallSnapshotOf keeps the holders of a pass with no pass before it.
func firewallSnapshotOf(st *firewallStats, rules firewallRules, builtAt time.Time, hours int) *firewallSnapshot {
	return firewallNextSnapshot(nil, st, rules, builtAt, hours)
}

// firewallNextSnapshot keeps the holders of a pass; prev (nil: none, as
// after a restart or an expired snapshot, #2093) is the pass before,
// whose holders keep the badge down to MinExpectKeep. A hidden or blacklisted repeater is no holder, so
// hiding ends a badge at once and a repeater shown again needs MinExpect.
// Under firewallMinHours hours held: no holder.
func firewallNextSnapshot(prev *firewallSnapshot, st *firewallStats, rules firewallRules, builtAt time.Time, hours int) *firewallSnapshot {
	snap := &firewallSnapshot{builtAt: builtAt, hours: hours, rules: rules, holders: map[string]firewallHolder{}}
	if hours < firewallMinHours {
		return snap
	}
	for pk, s := range st.byPK {
		if s.hidden {
			continue
		}
		var was *firewallHolder
		if prev != nil {
			if h, ok := prev.holders[pk]; ok {
				was = &h
			}
		}
		if h, ok := firewallVerdictAfter(s, rules, was); ok {
			snap.holders[pk] = h
		}
	}
	return snap
}

// firewallFresh reports whether snap may still be served at now (#2093):
// from its builtAt up to, not including, firewallMaxAge later. A snapshot
// dated after now (a wall clock that jumped back, only possible without a
// monotonic reading) cannot be judged and counts as expired. One clock
// read by the caller and two comparisons; no lock.
func firewallFresh(snap *firewallSnapshot, now time.Time) bool {
	age := now.Sub(snap.builtAt)
	return age >= 0 && age < firewallMaxAge
}

// firewallClock is the pass's and the freshness check's clock: time.Now,
// whose reading carries the monotonic clock, so builtAt and a request's
// now are compared on it and a change of the wall clock moves no age.
func (s *Server) firewallClock() time.Time {
	if s.firewallNow != nil {
		return s.firewallNow()
	}
	return time.Now()
}

// kept is how many holders only the keep limit holds.
func (s *firewallSnapshot) kept() int {
	n := 0
	for _, h := range s.holders {
		if h.Kept {
			n++
		}
	}
	return n
}

// recomputeFirewall is one scheduled pass; not ready before the startup
// load ended or while the node snapshot or the resolver is missing.
func (s *Server) recomputeFirewall() (try areaTrafficTry) {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("[firewall] pass panic: %v\n%s", r, debug.Stack())
			try = areaTrafficFailed
		}
	}()
	rules, on := s.cfg.FirewallRules()
	if s.store == nil || !on || s.dagiIndex() == nil {
		return areaTrafficNotReady
	}
	select {
	case <-s.store.StartupLoadDone():
	default:
		return areaTrafficNotReady
	}
	start, t0 := s.firewallClock(), time.Now() // t0: the log's durations
	in, ok := s.firewallInputAt(rules, start)
	if !ok {
		return areaTrafficNotReady
	}
	locked := time.Since(t0)
	st := buildFirewallStats(in)
	hours, reason := s.store.firewallHours(rules.Days, start)
	if hours < firewallMinHours {
		log.Printf("[firewall] %d whole hours of the window held (coverage: %s), under %d: no Firewall badge this pass", hours, reason, firewallMinHours)
	}
	// The pass before is the last snapshot only while it is fresh at this
	// pass's start (#2093): once it expired its holders had the badge on no
	// surface, so the keep limit no longer applies and MinExpect is asked
	// again, as after a restart. On the normal schedule it is at most a
	// pass's length plus firewallInterval old here, well inside the limit.
	prev := s.firewallSnap.Load()
	if prev != nil && !firewallFresh(prev, start) {
		prev = nil
	}
	snap := firewallNextSnapshot(prev, st, rules, start, hours)
	s.firewallSnap.Store(snap)
	log.Printf("[firewall] pass ok in %v (headers %v): %d transmissions, %d repeaters counted, %d hours held, %d holders (%d kept, %d edges saturated)",
		time.Since(t0).Round(time.Millisecond), locked.Round(time.Millisecond), len(in.txs), len(st.byPK), hours, len(snap.holders), snap.kept(), st.saturated)
	return areaTrafficBuilt
}

// firewallInputAt is a pass's input at start: the hop names, the
// listener-only observers, the badges' hidden rule and the copied
// headers; ok false while the resolver or the observers cannot be read.
func (s *Server) firewallInputAt(rules firewallRules, start time.Time) (firewallInput, bool) {
	from := start.Add(-time.Duration(rules.Days) * 24 * time.Hour)
	r, active := s.store.firewallResolver(start, from)
	if r == nil {
		return firewallInput{}, false
	}
	var nonRelay map[string]struct{}
	if s.db != nil {
		keys, err := s.db.GetNonRelayObserverPubkeys()
		if err != nil {
			log.Printf("[firewall] listener-only observers: %v", err)
			return firewallInput{}, false
		}
		nonRelay = make(map[string]struct{}, len(keys))
		for _, k := range keys {
			nonRelay[strings.ToLower(k)] = struct{}{}
		}
	}
	// The badge build's predicate (hiddenIdentities: it always carries the
	// hidden keys, and takes no store lock).
	return firewallInput{txs: s.store.copyFirewallTxs(), r: r, active: active, nonRelay: nonRelay, from: from, now: start,
		minEdge: rules.MinEdge, hides: badgeHides(s.cfg, s.hiddenIdentities())}, true
}

// startFirewallRecomputer runs the pass now, then every interval until stop
// closes (runAreaTrafficLoop's schedule). Nothing starts with DAGI or the
// pass off: the config is read once at startup.
func (s *Server) startFirewallRecomputer(interval time.Duration, stop <-chan struct{}) bool {
	if _, on := s.cfg.FirewallRules(); !on || !s.cfg.DagiEnabled() {
		return false
	}
	if interval <= 0 {
		interval = firewallInterval
	}
	var loaded <-chan struct{}
	if s.store != nil {
		loaded = s.store.StartupLoadDone()
	}
	go runAreaTrafficLoop(s.recomputeFirewall, interval, areaTrafficRetry, loaded, stop)
	return true
}
