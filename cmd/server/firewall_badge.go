package main

// #1817 — the Firewall badge: a repeater seen keeping far-away unscoped
// flood traffic out of its area. Label "Keeps far floods out"; the Badges
// page's filter is "Firewall". It is observed behaviour, whatever the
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
//   - offered: in a transmission R was not seen with at all, the lowest
//     position+1 of a neighbour B that passed it on. A copy R had already
//     seen proves nothing (wasSeen comes first), and offers count only in
//     hours R was seen passing on anything (that hour or the one before or
//     after), so a repeater that was off is not read as a filter.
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
//     MinNear unscoped floods passed on, at least MinScopedFar scoped floods
//     passed on from N or later (an edge repeater or a general flood.max
//     cuts those too), and expect >= MinExpect over positions N and later;
//   - "no unscoped flood seen": none passed on and none possible, at least
//     MinOffered unscoped offers, at least MinScoped scoped floods passed
//     on, and expect >= MinExpect over every position.
//
// expect (fwExpect; PR #1897 reviews F1 and N1) is how many of the
// unscoped offers would be expected among its forwards if it treated them
// as it treats scoped floods, judged per neighbour. For each neighbour B
// that supplied unscoped offers (an offer several neighbours passed on is
// split evenly between them): B's part times the share of B's own scoped
// floods from as far (B's position + 1 >= N) that it was seen taking from
// B (named right after B), out of all of them (under the offers' rules).
// One it was seen with from another neighbour only counts as not taken
// (second delta review F1): a repeater drops the second copy, so its path
// cannot tell whether it heard B too. Left out, B's share would read near
// 100 % for a repeater behind a firewall that carries B's scoped floods.
// So the share is a lower bound. A neighbour with fewer than MinScopedFar
// such scoped floods adds nothing: too few to judge. So
// a weakly heard neighbour, few downstream observers or a general
// flood.max all keep expect low, and a strong neighbour that is itself a
// firewall (it passes on no far unscoped flood) cannot lend its share to
// the offers of a weak one.
//
// Load: the pass runs in the background once per firewallInterval (one
// hour), never on a request. copyFirewallTxs holds the store's read lock
// for one header per transmission (the observation slices, as the area
// traffic walk does: an observation never changes once stored, and ingest
// appends past the copied length); the walks over the observations run
// outside every lock: O(observations × hops), three passes (the third,
// with every N known, for expect), no allocation per observation
// (TestFirewallPassBound1817). The previous snapshot is served until the
// next one is published. Memory: per node a few words, per repeater it
// ever counts nine short histograms, per neighbour edge four scalars and
// per supplying neighbour one entry, all dropped after the pass; the
// snapshot keeps only the holders.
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
	Enabled      *bool `json:"enabled,omitempty"`
	MaxHop       *int  `json:"maxHop,omitempty"`
	MinOffered   *int  `json:"minOffered,omitempty"`
	MinExpect    *int  `json:"minExpect,omitempty"`
	MinNear      *int  `json:"minNear,omitempty"`
	MinScopedFar *int  `json:"minScopedFar,omitempty"`
	MinScoped    *int  `json:"minScoped,omitempty"`
	MinEdge      *int  `json:"minEdge,omitempty"`
	Days         *int  `json:"days,omitempty"`
}

// firewallRules are the limits a pass and its verdicts use.
type firewallRules struct {
	MaxHop       int // N at most
	MinOffered   int // K: unscoped offers (both variants)
	MinExpect    int // far unscoped forwards observers would have seen (fwExpect; both variants)
	MinNear      int // M: unscoped floods passed on below N
	MinScopedFar int // scoped floods passed on at N or later; also per supplying neighbour, to judge its share
	MinScoped    int // "no unscoped flood": scoped floods passed on
	MinEdge      int // transmissions that make B a neighbour of R
	Days         int // the window
}

func defaultFirewallRules() firewallRules {
	return firewallRules{MaxHop: 4, MinOffered: 10, MinExpect: 10, MinNear: 30, MinScopedFar: 5, MinScoped: 30, MinEdge: 3, Days: 7}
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
	// bound test.
	passes, paths int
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
	rd.hops = rd.hops[:0]
	it := newPropHopIter(o.PathJSON)
	for {
		h, more := it.next()
		if !more {
			break
		}
		rd.hops = append(rd.hops, rd.name(h))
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
	touched []int32 // named nodes, in first-seen order
	amb     []fwAmb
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
			c := fwClass(route, tx.code)
			if c < 0 {
				continue // neither class
			}
			g := &groups[c]
			if g.stamp != stamp {
				g.stamp, g.hour, g.touched, g.amb = stamp, at.Unix()/3600, g.touched[:0], g.amb[:0]
			}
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
				o := uint8(min(int(fwdMin[c][b])+1, fwMaxPos))
				for _, x := range out[b] {
					r := x.r
					if fwdStamp[c][r] == stamp || !cand[r] {
						continue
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
	fwSupplierWalk(&in, rd, st, stats, fwSupplierIn{out: out, edgeOf: edgeOf, nEdges: len(edges), candPrefix: candPrefix, seen: seen, fromH: fromH})
	for i, s := range stats {
		if s != nil {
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
// seen with from another neighbour only, or not seen with at all (under
// the offers' rules: no ambiguous hop that could be it, seen active in
// that hour).
type fwSupplier struct {
	pk          string
	offered     float64
	taken, left int32
}

// fwSupplierIn is what walk 3 reuses from walks 1 and 2.
type fwSupplierIn struct {
	out        [][]fwOut
	edgeOf     map[uint64]int32
	nEdges     int
	candPrefix map[uint64][]int32
	seen       func(r int32, hour int64) bool
	fromH      int64
}

// fwSupplierWalk is walk 3: with each repeater's far position known, it
// fills fwStats.suppliers of every repeater with unscoped offers from
// there. Per edge it keeps three scalars, no histogram; nothing runs when
// no repeater has such offers. O(observations × hops), no allocation per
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
	offered := make([]float64, w.nEdges)
	taken, left := make([]int32, w.nEdges), make([]int32, w.nEdges)
	adj := make([]int32, w.nEdges) // group stamp: B -> R named in a path of it
	var (
		fwdStamp   [2][]int32
		fwdMin     [2][]uint8
		groups     [2]fwGroup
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
			c := fwClass(route, tx.code)
			if c < 0 {
				continue
			}
			g := &groups[c]
			if g.stamp != stamp {
				g.stamp, g.hour, g.touched, g.amb = stamp, at.Unix()/3600, g.touched[:0], g.amb[:0]
			}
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
					if prev >= 0 && prev != hp.id && need[hp.id] {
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
				for _, b := range g.touched {
					o := uint8(min(int(fwdMin[c][b])+1, fwMaxPos))
					for _, x := range w.out[b] {
						switch r := x.r; {
						case !need[r] || o < far[r]:
						case fwdStamp[c][r] == stamp:
							if adj[x.e] == gs {
								taken[x.e]++
							} else {
								left[x.e]++
							}
						case ambStamp[r] != gs && w.seen(r, hour):
							left[x.e]++
						}
					}
				}
				continue
			}
			// Unscoped: the offer counts as in walk 2 (its lowest position,
			// no ambiguous hop, active) and is split between its suppliers.
			offTouched = offTouched[:0]
			for _, b := range g.touched {
				o := uint8(min(int(fwdMin[c][b])+1, fwMaxPos))
				for _, x := range w.out[b] {
					r := x.r
					if !need[r] || fwdStamp[c][r] == stamp {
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
				for _, x := range w.out[b] {
					if r := x.r; need[r] && offStamp[r] == gs && offCnt[r] > 0 && fwdStamp[c][r] != stamp {
						offered[x.e] += 1 / float64(offCnt[r])
					}
				}
			}
		}
	}
	// One backing slice for every repeater's suppliers.
	cnt := make([]int32, nn)
	total := 0
	for k, e := range w.edgeOf {
		if r := int32(uint32(k)); need[r] && offered[e] > 0 {
			cnt[r]++
			total++
		}
	}
	all := make([]fwSupplier, 0, total)
	at := make([]int32, nn)
	for i := range stats {
		if cnt[i] > 0 {
			at[i] = int32(len(all))
			all = all[:len(all)+int(cnt[i])]
			stats[i].suppliers = all[at[i]:at[i]:len(all)]
		}
	}
	for k, e := range w.edgeOf {
		if r := int32(uint32(k)); need[r] && offered[e] > 0 {
			stats[r].suppliers = append(stats[r].suppliers, fwSupplier{pk: in.r.pks[k>>32], offered: offered[e], taken: taken[e], left: left[e]})
		}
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
	ScopedOffered int     // scoped offers it was not seen with (offS; dump only)
	Expect        float64 // fwExpect over its supplying neighbours
}

// fwExpect is, summed over the supplying neighbours, the unscoped offers
// each gave times the share of its own far scoped floods the repeater
// took: taken / (taken + left). A neighbour with fewer than minJudge such
// floods adds nothing: too few to judge. See the file comment.
func fwExpect(sup []fwSupplier, minJudge int) float64 {
	e := 0.0
	for _, x := range sup {
		if n := int(x.taken) + int(x.left); n > 0 && n >= minJudge {
			e += x.offered * float64(x.taken) / float64(n)
		}
	}
	return e
}

// firewallVerdict is the rule (see the file comment).
func firewallVerdict(s *fwStats, r firewallRules) (firewallHolder, bool) {
	top := s.fwdUMax.maxPos()
	if top < 0 {
		h := firewallHolder{Variant: firewallNoUnscoped, Offered: s.offU.sumFrom(0), Scoped: s.fwdSMax.sumFrom(0), ScopedOffered: s.offS.sumFrom(0),
			Expect: fwExpect(s.suppliers, r.MinScopedFar)}
		return h, s.ambUMax.sumFrom(0) == 0 && h.Offered >= r.MinOffered && h.Scoped >= r.MinScoped && h.Expect >= float64(r.MinExpect)
	}
	n := top + 1
	h := firewallHolder{Variant: firewallUpToHop, Hop: n, Offered: s.offU.sumFrom(n), Near: s.fwdUMin.sumFrom(0),
		Scoped: s.fwdSMax.sumFrom(n), ScopedOffered: s.offS.sumFrom(n), Expect: fwExpect(s.suppliers, r.MinScopedFar)}
	return h, n <= r.MaxHop && s.ambUMax.sumFrom(n) == 0 && h.Offered >= r.MinOffered && h.Near >= r.MinNear &&
		h.Scoped >= r.MinScopedFar && h.Expect >= float64(r.MinExpect)
}

// firewallSnapshot is one pass's holders; never changed after.
type firewallSnapshot struct {
	builtAt time.Time
	hours   int // the hours of observations the window held
	rules   firewallRules
	holders map[string]firewallHolder // lower-case key
}

// firewallSnapshotOf keeps the holders of a pass.
func firewallSnapshotOf(st *firewallStats, rules firewallRules, builtAt time.Time, hours int) *firewallSnapshot {
	snap := &firewallSnapshot{builtAt: builtAt, hours: hours, rules: rules, holders: map[string]firewallHolder{}}
	for pk, s := range st.byPK {
		if h, ok := firewallVerdict(s, rules); ok {
			snap.holders[pk] = h
		}
	}
	return snap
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
	start := time.Now()
	in, ok := s.firewallInputAt(rules, start)
	if !ok {
		return areaTrafficNotReady
	}
	locked := time.Since(start)
	st := buildFirewallStats(in)
	hours := rules.Days * 24
	if h := int(s.store.retentionHours); h > 0 && h < hours {
		hours = h
	}
	snap := firewallSnapshotOf(st, rules, start, hours)
	s.firewallSnap.Store(snap)
	log.Printf("[firewall] pass ok in %v (headers %v): %d transmissions, %d repeaters counted, %d holders",
		time.Since(start).Round(time.Millisecond), locked.Round(time.Millisecond), len(in.txs), len(st.byPK), len(snap.holders))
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
