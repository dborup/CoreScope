package main

// #1780 M1 — repeater badges: small, measured facts about what a repeater
// means for the mesh around it, shown on the node page and on My Mesh.
// A repeater may hold several, in this order:
//
//   - links: the repeater that carried the most packets across a pair of
//     regioner or landsdele (AreaTraffic.Busiest, #1036 M3), when at least
//     nodeBadgeLinkMinPackets crossed, with its share (BusiestShare). No
//     badge for the pair when that repeater is hidden (BusiestWithheld):
//     never the second one. A repeater busiest on several pairs gets one
//     badge: region before landsdel, then the pair with most packets, then
//     the codes; the others are listed in Also.
//   - hub: the repeater with the highest bridge score (bridge_score.go) of
//     every repeater placed in its kommune by the DAGI membership, hidden
//     ones included, when it is at least nodeBadgeHubMinScore and at least
//     nodeBadgeHubLead times the next (a lone one needs the score only).
//     It keeps it until it falls below nodeBadgeHubKeepScore or
//     nodeBadgeHubKeepLead times the next (stepHubHold). A hidden holder
//     means no badge in that kommune. Only scores from a bridge pass that
//     began after the startup load, over a graph built from all of it (not
//     partial, #1855), count (bridgeScoreFull).
//   - busiest: the Key relay in its kommune (the Areas tab's
//     busiestRepeaters, last 24 h) when its busyCount is at least
//     nodeBadgeKommuneMinPassedOn. Steady: the kommune is handed on only
//     when another repeater was at least nodeBadgeLeadPercent ahead of the
//     holder on nodeBadgeLeadPasses scheduled DAGI passes in a row
//     (stepKommuneHold, nextKommuneHolders). No pass that began before the
//     startup load finished seeds or steps; the first that began after it
//     seeds from scratch, whatever kind of pass it is; a forced pass
//     (RecomputeNow) never steps after that.
//   - depends: a repeater of the main network whose removal cuts at least
//     nodeBadgeMinCutOff repeaters off it, in all (cutPieces.cutOffCount:
//     the total AreaCut.CutOff carries on every layer, counted once per
//     repeater before any area, so it does not depend on the layer).
//   - firewall (#1817): a repeater seen keeping far unscoped floods out,
//     from the hourly pass of firewall_badge.go (its holders, with the
//     numbers of its text); area: its kommune, none abroad or without a
//     position, as hub and busiest.
//
// hub and busiest need at least nodeBadgeKommuneMinActive active
// repeaters in the kommune (the Areas tab's activeRepeaters).
//
// Every number is read from the builds the Areas (DAGI) tab serves (the
// links snapshot with its traffic, the DAGI area pass) or the bridge score
// the node page shows; none is counted a second time, so a badge and the
// tab cannot disagree. Hidden and blacklisted repeaters never get a badge:
// the links build withholds their links and never names them in the
// traffic, the area pass counts no hidden relay, and the build drops any
// badge whose node the current rule hides. Both builds are replaced on a
// blacklist or hidden-prefix change before a request reads them, and the
// answer is keyed by them and by the rule's generations, so a change is
// never answered from an older result. The holders live in memory, at
// most one per kommune each; after a restart Key relay and Main hub are
// missing until the first full pass after the startup load (Main hub: the
// first bridge pass after it over a graph from the whole load). A pass
// that keeps failing loses its kinds' badges once its last result is older
// than its interval plus badgeGrace (#2111, badge_freshness.go).
//
// Cost: one build per input change: O(pairs) over region and landsdel,
// O(V) cutOffCount calls over the main network (the cut structure is
// already built), O(nodes) for the hub candidates, O(kommuner) for the
// holders. Encoded once; a request is a few pointer checks and the bytes.
// At most a few hundred entries.
//
// Config for later (AGENTS.md rule 8): the limits below as server config
// nodeBadges.*; nodeBadges.enabled switches the endpoint. The firewall's
// limits are nodeBadges.firewall.* already (#1817).

import (
	"math"
	"net/http"
	"sort"
	"strings"
	"time"
)

const (
	nodeBadgeLinkMinPackets     = 100  // packets that crossed a pair before its busiest repeater gets a badge
	nodeBadgeMinCutOff          = 3    // repeaters cut off, in all
	nodeBadgeKommuneMinActive   = 3    // active repeaters in the kommune (hub, busiest)
	nodeBadgeKommuneMinPassedOn = 50   // packets of the busiest holder that another repeater passed on in the 24 h
	nodeBadgeLeadPercent        = 10   // how far ahead a challenger must be ...
	nodeBadgeLeadPasses         = 2    // ... on this many passes in a row
	nodeBadgeHubMinScore        = 0.05 // bridge score a new hub needs ...
	nodeBadgeHubLead            = 1.5  // ... and times the next repeater's
	nodeBadgeHubKeepScore       = 0.04 // the holder keeps it down to this ...
	nodeBadgeHubKeepLead        = 1.3  // ... and this many times the next
)

// NodeBadgesConfig is config.json's "nodeBadges" block.
type NodeBadgesConfig struct {
	Enabled *bool `json:"enabled,omitempty"`
	// Firewall is the #1817 badge's switch and limits.
	Firewall *FirewallBadgeConfig `json:"firewall,omitempty"`
}

// NodeBadgesEnabled reports whether nodeBadges.enabled is on (missing: on).
func (c *Config) NodeBadgesEnabled() bool {
	return c == nil || c.NodeBadges == nil || c.NodeBadges.Enabled == nil || *c.NodeBadges.Enabled
}

// NodeBadgesResponse is GET /api/analytics/node-badges.
type NodeBadgesResponse struct {
	// LinksBuiltAt is when the neighbour graph behind depends was built;
	// absent before the first graph build. TrafficBuiltAt is when the
	// traffic walk behind links ran; absent before the first walk.
	LinksBuiltAt   string `json:"linksBuiltAt,omitempty"`
	TrafficBuiltAt string `json:"trafficBuiltAt,omitempty"`
	// AreasAt is when the DAGI pass behind busiest and hub ran; absent
	// before it.
	AreasAt string `json:"areasAt,omitempty"`
	// FirewallAt is when the pass behind firewall ran (#1817); absent
	// before it, with it off, and once that pass started firewallMaxAge
	// (75 minutes) ago or more with no newer one (#2093).
	FirewallAt string `json:"firewallAt,omitempty"`
	// Expired names the kinds, in display order, whose pass has not
	// succeeded for longer than its limit (#2111, badgeFresh): their
	// badges are left out, and so is that pass's time stamp above, until a
	// pass succeeds. Absent when none is.
	Expired []string       `json:"expired,omitempty"`
	Rules   NodeBadgeRules `json:"rules"`
	// Nodes are the repeaters with at least one badge, by pubkey.
	Nodes []NodeBadgeEntry `json:"nodes"`
}

// NodeBadgeRules are the limits the badges were given by.
type NodeBadgeRules struct {
	LinkMinPackets     int     `json:"linkMinPackets"`
	MinCutOff          int     `json:"minCutOff"`
	KommuneMinActive   int     `json:"kommuneMinActive"`
	KommuneMinPassedOn int     `json:"kommuneMinPassedOn"`
	LeadPercent        int     `json:"leadPercent"`
	LeadPasses         int     `json:"leadPasses"`
	HubMinScore        float64 `json:"hubMinScore"`
	HubLead            float64 `json:"hubLead"`
	HubKeepScore       float64 `json:"hubKeepScore"`
	HubKeepLead        float64 `json:"hubKeepLead"`
	// Firewall: the #1817 pass's limits; absent with it off
	// (nodeBadges.firewall.enabled false).
	Firewall *NodeBadgeFirewallRules `json:"firewall,omitempty"`
}

// NodeBadgeFirewallRules are firewallRules as the answer says them.
type NodeBadgeFirewallRules struct {
	MaxHop     int `json:"maxHop"`
	MinOffered int `json:"minOffered"`
	MinExpect  int `json:"minExpect"`
	// MinExpectKeep: a holder keeps the badge down to this expect (#1925);
	// not after a restart or once its pass expired (#2093).
	MinExpectKeep int `json:"minExpectKeep"`
	MinNear       int `json:"minNear"`
	MinScopedFar  int `json:"minScopedFar"`
	MinScoped     int `json:"minScoped"`
	Days          int `json:"days"`
}

// NodeBadgeEntry is one repeater's badges, each kind at most once, in the
// order links, hub, busiest, depends, firewall.
type NodeBadgeEntry struct {
	Pubkey string      `json:"pubkey"` // lower case
	Badges []NodeBadge `json:"badges"`
}

// Badge kinds, in display order.
const (
	nodeBadgeLinks    = "links"
	nodeBadgeHub      = "hub"
	nodeBadgeBusiest  = "busiest"
	nodeBadgeDepends  = "depends"
	nodeBadgeFirewall = "firewall"
)

var nodeBadgeOrder = map[string]int{nodeBadgeLinks: 0, nodeBadgeHub: 1, nodeBadgeBusiest: 2, nodeBadgeDepends: 3, nodeBadgeFirewall: 4}

// NodeBadge is one badge. Area is the area its link opens on the Areas
// (DAGI) tab: links, the repeater's own side of the pair; hub, busiest and
// firewall, the kommune; depends, the finest area whose list names it
// (else its kommune).
type NodeBadge struct {
	Kind string        `json:"kind"`
	Area NodeBadgeArea `json:"area"`
	// links: the far side of the pair, the repeater's share of the packets
	// that crossed it (0..1, 3 decimals, AreaTraffic.BusiestShare), those
	// packets, and the other pairs it is busiest on (Also, same order).
	Other   *DagiArea       `json:"other,omitempty"`
	Share   float64         `json:"share,omitempty"`
	Packets int             `json:"packets,omitempty"`
	Also    []NodeBadgePair `json:"also,omitempty"`
	// Hours is the traffic walk's window (the store window): links; absent
	// when it is unlimited. firewall: the whole hours of the pass's window
	// the store held (its coverage, firewallCoveredHours), at most
	// nodeBadges.firewall.days × 24 and at least firewallMinHours (23):
	// with fewer the pass gives no badge (#1925).
	Hours int `json:"hours,omitempty"`
	// hub: the repeater's bridge score (3 decimals).
	Score float64 `json:"score,omitempty"`
	// busiest: the holder's packets of the last 24 h that another repeater
	// passed on (#1782).
	PassedOn int `json:"passedOn,omitempty"`
	// depends: the repeaters it cuts off the main network, in all.
	CutOff int `json:"cutOff,omitempty"`
	// firewall (#1817): Variant upToHop ("only up to hop Hop") or
	// noUnscoped ("no unscoped flood seen"); Offered, the unscoped floods
	// visible neighbours passed on in packets it was not seen with
	// (upToHop: from hop Hop on), Near the unscoped
	// floods it was seen passing on (upToHop only), Scoped the scoped
	// floods it passed on (upToHop: from hop Hop on).
	Variant string `json:"variant,omitempty"`
	Hop     int    `json:"hop,omitempty"`
	Offered int    `json:"offered,omitempty"`
	Near    int    `json:"near,omitempty"`
	Scoped  int    `json:"scoped,omitempty"`
}

// NodeBadgeArea is a DAGI area and how to ask for it: layer is the asset
// name (region, landsdel, kommune), param the filter param (dkregion,
// landsdel, kommune) the Areas tab's deep link takes.
type NodeBadgeArea struct {
	Layer string `json:"layer"`
	Param string `json:"param"`
	Code  string `json:"code"`
	Name  string `json:"name"`
}

// NodeBadgePair is another pair a links badge's repeater is busiest on.
type NodeBadgePair struct {
	Area    NodeBadgeArea `json:"area"`
	Other   DagiArea      `json:"other"`
	Share   float64       `json:"share"`
	Packets int           `json:"packets"`
}

func nodeBadgeAreaOf(l DagiLayer, a DagiArea) NodeBadgeArea {
	return NodeBadgeArea{Layer: l.String(), Param: dagiParams[l], Code: a.Code, Name: a.Name}
}

// hubHolder is a kommune's hub holder and its score.
type hubHolder struct {
	pk, name string
	score    float64
}

// nodeBadgeInput is what a build reads.
type nodeBadgeInput struct {
	links *areaLinksSnapshot // nil: no graph built yet
	areas *dagiAreaStats     // nil: no pass yet
	hubs  map[string]hubHolder
	// Current node list by lower-case key. Synthetic tests may supply
	// only the ranking snapshots. The endpoint always supplies the list.
	nodes map[string]*nodeInfo
	// hidden is the current rule (blacklist, hidden keys, hidden prefixes);
	// nil: nothing hidden. name may be "" where the build has none.
	hidden func(pubkey, name string) bool
	// #1817: the last firewall pass (nil: none yet, or off), the rules it
	// is on by (nil: off) and the DAGI places for its areas.
	firewall      *firewallSnapshot
	firewallRules *firewallRules
	dagi          *dagiMembershipSnapshot
	// expired: the passes whose result is too old to serve (#2111); the
	// kinds resting on one get no badge.
	expired badgePasses
}

// currentName is pk's name now, else fallback (the name a build saw).
func (in nodeBadgeInput) currentName(pk, fallback string) string {
	if n := in.nodes[pk]; n != nil {
		return n.Name
	}
	return fallback
}

func (in nodeBadgeInput) hides(pk, name string) bool {
	return in.hidden != nil && in.hidden(pk, name)
}

type keyedBadge struct {
	pk    string
	badge NodeBadge
}

// buildNodeBadges is one build.
func buildNodeBadges(in nodeBadgeInput) NodeBadgesResponse {
	resp := NodeBadgesResponse{
		Rules: NodeBadgeRules{LinkMinPackets: nodeBadgeLinkMinPackets, MinCutOff: nodeBadgeMinCutOff, KommuneMinActive: nodeBadgeKommuneMinActive,
			KommuneMinPassedOn: nodeBadgeKommuneMinPassedOn, LeadPercent: nodeBadgeLeadPercent, LeadPasses: nodeBadgeLeadPasses,
			HubMinScore: nodeBadgeHubMinScore, HubLead: nodeBadgeHubLead, HubKeepScore: nodeBadgeHubKeepScore, HubKeepLead: nodeBadgeHubKeepLead},
		Nodes: []NodeBadgeEntry{},
	}
	var all []keyedBadge
	// #2111: a pass too old to serve gives no badge and no time stamp, as
	// before its first result; expired names the kinds it cost.
	walk, graph, areas := !in.expired.has(badgeWalk), !in.expired.has(badgeGraph), !in.expired.has(badgeAreas)
	resp.Expired = in.expired.kinds()
	if in.links != nil {
		if walk && in.links.traffic != nil && in.links.traffic.idx == in.links.dagi.idx {
			resp.TrafficBuiltAt = in.links.traffic.builtAt.UTC().Format(time.RFC3339)
			all = append(all, linkBadges(in)...)
		}
		if graph {
			resp.LinksBuiltAt = in.links.layers[DagiRegion].resp.BuiltAt
			all = append(all, dependBadges(in)...)
		}
	}
	if in.areas != nil && areas {
		resp.AreasAt = in.areas.generatedAt.UTC().Format(time.RFC3339)
		if !in.expired.has(badgeScores) {
			all = append(all, hubBadges(in)...)
		}
		if walk {
			all = append(all, busiestBadges(in)...)
		}
	}
	if r := in.firewallRules; r != nil {
		resp.Rules.Firewall = &NodeBadgeFirewallRules{MaxHop: r.MaxHop, MinOffered: r.MinOffered, MinExpect: r.MinExpect, MinExpectKeep: r.MinExpectKeep, MinNear: r.MinNear,
			MinScopedFar: r.MinScopedFar, MinScoped: r.MinScoped, Days: r.Days}
		if in.firewall != nil {
			resp.FirewallAt = in.firewall.builtAt.UTC().Format(time.RFC3339)
			all = append(all, firewallBadges(in)...)
		}
	}
	byKey := map[string]*NodeBadgeEntry{}
	for _, kb := range all {
		// Check after ranking so a stale holder never promotes a runner-up.
		// Any of the independent snapshots may predate a role change.
		if in.nodes != nil {
			n := in.nodes[kb.pk]
			if n == nil || normalizeRole(n.Role) != "repeater" {
				continue
			}
		}
		e := byKey[kb.pk]
		if e == nil {
			e = &NodeBadgeEntry{Pubkey: kb.pk}
			byKey[kb.pk] = e
		}
		e.Badges = append(e.Badges, kb.badge)
	}
	for _, e := range byKey {
		sort.SliceStable(e.Badges, func(i, j int) bool { return nodeBadgeOrder[e.Badges[i].Kind] < nodeBadgeOrder[e.Badges[j].Kind] })
		resp.Nodes = append(resp.Nodes, *e)
	}
	sort.Slice(resp.Nodes, func(i, j int) bool { return resp.Nodes[i].Pubkey < resp.Nodes[j].Pubkey })
	return resp
}

// linkBadges is one links badge per repeater that carried the most
// packets across a pair of regioner or landsdele with enough traffic.
func linkBadges(in nodeBadgeInput) []keyedBadge {
	type cand struct {
		rank int // region 0, landsdel 1
		pair NodeBadgePair
	}
	byKey := map[string][]cand{}
	for rank, l := range [...]DagiLayer{DagiRegion, DagiLandsdel} {
		for _, p := range in.links.layers[l].resp.Pairs {
			t := p.Traffic
			if t == nil || t.Packets < nodeBadgeLinkMinPackets || t.BusiestWithheld || t.Busiest == nil || t.Busiest.Room {
				continue // a withheld busiest: no badge for the pair, never the second one
			}
			pk := strings.ToLower(t.Busiest.Pubkey)
			if in.hides(pk, t.Busiest.Name) {
				continue // never: the merge withholds hidden ones; a newer rule drops it
			}
			own, other := p.A, p.B
			if t.Busiest.Area.Code == p.B.Code {
				own, other = p.B, p.A
			}
			byKey[pk] = append(byKey[pk], cand{rank: rank, pair: NodeBadgePair{Area: nodeBadgeAreaOf(l, own), Other: other, Share: t.BusiestShare, Packets: t.Packets}})
		}
	}
	out := make([]keyedBadge, 0, len(byKey))
	for pk, cs := range byKey {
		sort.Slice(cs, func(i, j int) bool {
			x, y := cs[i], cs[j]
			if x.rank != y.rank {
				return x.rank < y.rank
			}
			if x.pair.Packets != y.pair.Packets {
				return x.pair.Packets > y.pair.Packets
			}
			if x.pair.Area.Code != y.pair.Area.Code {
				return x.pair.Area.Code < y.pair.Area.Code
			}
			return x.pair.Other.Code < y.pair.Other.Code
		})
		first := cs[0].pair
		other := first.Other
		b := NodeBadge{Kind: nodeBadgeLinks, Area: first.Area, Other: &other, Share: first.Share, Packets: first.Packets, Hours: in.links.traffic.hours}
		for _, c := range cs[1:] {
			b.Also = append(b.Also, c.pair)
		}
		out = append(out, keyedBadge{pk: pk, badge: b})
	}
	return out
}

// dependBadges is a depends badge for every repeater of the main network
// that cuts at least nodeBadgeMinCutOff others off it.
func dependBadges(in nodeBadgeInput) []keyedBadge {
	g := in.links.cutGraph
	if g == nil || g.main < 0 {
		return nil
	}
	listed := cutListings(in.links)
	cp := g.cp
	run := cp.comps[g.main]
	var out []keyedBadge
	for _, u := range cp.order[run.start:run.end] {
		n := cp.cutOffCount(u)
		if n < nodeBadgeMinCutOff || !g.placed(u) || g.room[u] {
			continue // none abroad (#1813)
		}
		pk := cp.keys[u]
		if in.hides(pk, "") {
			continue
		}
		area, ok := listed[pk]
		if !ok {
			// Its own kommune, from the cut graph's places (keys there are
			// lower case; the DAGI snapshot is keyed by the stored key).
			area = nodeBadgeAreaOf(DagiKommune, in.links.dagi.idx.layers[DagiKommune].features[g.at[u][DagiKommune]].area)
		}
		out = append(out, keyedBadge{pk: pk, badge: NodeBadge{Kind: nodeBadgeDepends, Area: area, CutOff: n}})
	}
	return out
}

// cutListings is, per repeater, the area the Areas tab lists it under as a
// cut: the finest layer that lists it, there the area it cuts off most of
// (ties: the lower code).
func cutListings(s *areaLinksSnapshot) map[string]NodeBadgeArea {
	out := map[string]NodeBadgeArea{}
	for _, l := range [...]DagiLayer{DagiKommune, DagiLandsdel, DagiRegion} {
		type best struct {
			here int
			area DagiArea
		}
		layer := map[string]best{}
		for _, a := range s.layers[l].cuts.Areas {
			for _, c := range a.Cuts {
				b, seen := layer[c.Repeater.Pubkey]
				if !seen || c.CutOffHere > b.here || (c.CutOffHere == b.here && a.Area.Code < b.area.Code) {
					layer[c.Repeater.Pubkey] = best{here: c.CutOffHere, area: a.Area}
				}
			}
		}
		for pk, b := range layer {
			if _, finer := out[pk]; !finer {
				out[pk] = nodeBadgeAreaOf(l, b.area)
			}
		}
	}
	return out
}

// kommuneSlot is the area pass's row of a kommune code with enough active
// repeaters for a hub or busiest badge; nil otherwise.
func kommuneSlot(st *dagiAreaStats, code string) (*dagiAreaCounts, *dagiAreaSlot) {
	si, ok := st.table.slotOf[DagiKommune][code]
	if !ok || st.rows[si].activeRepeaters < nodeBadgeKommuneMinActive {
		return nil, nil
	}
	return &st.rows[si], &st.table.slots[si]
}

func kommuneArea(sl *dagiAreaSlot) NodeBadgeArea {
	return NodeBadgeArea{Layer: DagiKommune.String(), Param: dagiParams[DagiKommune], Code: sl.key, Name: sl.name}
}

// hubBadges is a hub badge for every kommune whose holder is visible.
func hubBadges(in nodeBadgeInput) []keyedBadge {
	var out []keyedBadge
	for code, h := range in.hubs {
		_, sl := kommuneSlot(in.areas, code)
		if sl == nil || h.pk == "" || in.hides(h.pk, h.name) {
			continue // a hidden holder: nobody gets it
		}
		out = append(out, keyedBadge{pk: h.pk, badge: NodeBadge{Kind: nodeBadgeHub, Area: kommuneArea(sl), Score: math.Round(h.score*1000) / 1000}})
	}
	return out
}

// busiestBadges is a busiest badge for every kommune whose holder still
// qualifies on this pass.
func busiestBadges(in nodeBadgeInput) []keyedBadge {
	st := in.areas
	var out []keyedBadge
	for code, h := range st.holders {
		row, sl := kommuneSlot(st, code)
		if row == nil || h.pk == "" {
			continue
		}
		var r *DagiAreaRepeater
		for i := range row.busiest {
			if row.busiest[i].PublicKey == h.pk {
				r = &row.busiest[i]
			}
		}
		pk := strings.ToLower(h.pk)
		if r == nil || busyCount(*r) < nodeBadgeKommuneMinPassedOn || in.hides(pk, in.currentName(pk, r.Name)) {
			continue // hidden by the current rule and the current name, as the hub
		}
		out = append(out, keyedBadge{pk: pk, badge: NodeBadge{Kind: nodeBadgeBusiest, Area: kommuneArea(sl), PassedOn: busyCount(*r)}})
	}
	return out
}

// firewallBadges is a firewall badge for every holder of the last pass
// that is a visible repeater placed in a kommune now.
func firewallBadges(in nodeBadgeInput) []keyedBadge {
	if in.dagi == nil || in.nodes == nil {
		return nil
	}
	feats := in.dagi.idx.layers[DagiKommune].features
	var out []keyedBadge
	for pk, h := range in.firewall.holders {
		n := in.nodes[pk]
		if n == nil || in.hides(pk, n.Name) {
			continue
		}
		p, ok := in.dagi.nodes[n.PublicKey]
		if !ok || p.at[DagiKommune] < 0 {
			continue // abroad or without a position: no area, no badge
		}
		b := NodeBadge{Kind: nodeBadgeFirewall, Area: nodeBadgeAreaOf(DagiKommune, feats[p.at[DagiKommune]].area), Hours: in.firewall.hours,
			Variant: h.Variant, Hop: h.Hop, Offered: h.Offered, Near: h.Near, Scoped: h.Scoped}
		out = append(out, keyedBadge{pk: pk, badge: b})
	}
	return out
}

// busyCount is the number Key relay ranks by and holds its limit against
// (#1782): the packets another repeater passed on.
func busyCount(r DagiAreaRepeater) int { return r.PassedOn }

// kommuneHold is a kommune's busiest holder and how many passes in a row
// another repeater was clearly ahead of it.
type kommuneHold struct {
	pk     string
	streak int
}

// stepKommuneHold is the holder after one pass whose busiest list (in
// dagiRepeaterLess order, visible repeaters only) is list. The holder
// keeps it while the top is less than nodeBadgeLeadPercent ahead; the top
// takes it on the nodeBadgeLeadPasses-th pass in a row that it (or
// another) is that far ahead, and at once when there is no holder or the
// holder is off the list (hidden now, or below five others).
func stepKommuneHold(prev kommuneHold, list []DagiAreaRepeater) kommuneHold {
	if len(list) == 0 {
		return kommuneHold{}
	}
	top := list[0]
	if prev.pk == "" || prev.pk == top.PublicKey {
		return kommuneHold{pk: top.PublicKey}
	}
	held := -1
	for _, r := range list {
		if r.PublicKey == prev.pk {
			held = busyCount(r)
		}
	}
	if held < 0 {
		return kommuneHold{pk: top.PublicKey}
	}
	if busyCount(top)*100 < held*(100+nodeBadgeLeadPercent) {
		return kommuneHold{pk: prev.pk}
	}
	if prev.streak+1 >= nodeBadgeLeadPasses {
		return kommuneHold{pk: top.PublicKey}
	}
	return kommuneHold{pk: prev.pk, streak: prev.streak + 1}
}

// stepKommuneHolders steps every kommune of a pass from the previous
// pass's holders; a kommune with no busiest repeater has none.
func stepKommuneHolders(prev map[string]kommuneHold, st *dagiAreaStats) map[string]kommuneHold {
	out := map[string]kommuneHold{}
	for _, si := range st.table.byLayer[DagiKommune] {
		code := st.table.slots[si].key
		if h := stepKommuneHold(prev[code], st.rows[si].busiest); h.pk != "" {
			out[code] = h
		}
	}
	return out
}

// nextKommuneHolders is the holders after pass st (dagiHoldMu held):
// none before the first pass that began after the startup load (loaded)
// and has the traffic walk's counts (#1782: without them every list is
// empty, and a forced pass right after would not step it); that pass seeds them from scratch; after it a scheduled pass steps and a
// forced one keeps them (a holder it no longer lists just shows no badge).
// A forced pass (RecomputeNow) also restarts the recomputer's ticker, so
// forced passes delay the scheduled ones: if they came more often than the
// interval (blacklist or hidden-prefix changes), the holders would never
// step (#1855).
func (s *PacketStore) nextKommuneHolders(st *dagiAreaStats, loaded, forced bool) map[string]kommuneHold {
	switch {
	case !loaded || st.passedOn == nil:
		return nil
	case !s.dagiHoldSeeded:
		s.dagiHolders, s.dagiHoldSeeded = stepKommuneHolders(nil, st), true
	case !forced:
		s.dagiHolders = stepKommuneHolders(s.dagiHolders, st)
	}
	return s.dagiHolders
}

// hubCand is a repeater of a kommune and its bridge score.
type hubCand struct {
	pk, name string
	score    float64
}

// atLeast is a >= b with room for the rounding of a product (1.5 × 0.1).
func atLeast(a, b float64) bool { return a >= b-1e-9 }

// stepHubHold is a kommune's hub after a step: the holder prev keeps it
// while its score is at least nodeBadgeHubKeepScore and
// nodeBadgeHubKeepLead times the best other; otherwise the top (cands is
// by score, then key) takes it when it is at least nodeBadgeHubMinScore
// and nodeBadgeHubLead times the second (a lone one: the score only).
// "" when nobody leads clearly.
func stepHubHold(prev string, cands []hubCand) string {
	if len(cands) == 0 {
		return ""
	}
	if prev != "" {
		for i, c := range cands {
			if c.pk != prev {
				continue
			}
			next := 0.0
			if i == 0 && len(cands) > 1 {
				next = cands[1].score
			} else if i > 0 {
				next = cands[0].score
			}
			if atLeast(c.score, nodeBadgeHubKeepScore) && atLeast(c.score, nodeBadgeHubKeepLead*next) {
				return prev
			}
			break
		}
	}
	top, second := cands[0], 0.0
	if len(cands) > 1 {
		second = cands[1].score
	}
	if atLeast(top.score, nodeBadgeHubMinScore) && atLeast(top.score, nodeBadgeHubLead*second) {
		return top.pk
	}
	return ""
}

// hubCandidates is every repeater placed in a kommune with its bridge
// score, hidden and blacklisted ones included, by kommune code, each list
// by score then key. A repeater the graph does not know scores 0.
func hubCandidates(nodes []nodeInfo, dagi *dagiMembershipSnapshot, scores map[string]float64) map[string][]hubCand {
	out := map[string][]hubCand{}
	feats := dagi.idx.layers[DagiKommune].features
	for i := range nodes {
		n := &nodes[i]
		if normalizeRole(n.Role) != "repeater" {
			continue
		}
		p, ok := dagi.nodes[n.PublicKey]
		if !ok || p.at[DagiKommune] < 0 {
			continue
		}
		pk := strings.ToLower(n.PublicKey)
		code := feats[p.at[DagiKommune]].area.Code
		out[code] = append(out[code], hubCand{pk: pk, name: n.Name, score: scores[pk]})
	}
	for _, list := range out {
		sort.Slice(list, func(i, j int) bool {
			if list[i].score != list[j].score {
				return list[i].score > list[j].score
			}
			return list[i].pk < list[j].pk
		})
	}
	return out
}

// stepHubHolders steps every kommune from prev.
func stepHubHolders(prev map[string]hubHolder, cands map[string][]hubCand) map[string]hubHolder {
	out := map[string]hubHolder{}
	for code, list := range cands {
		pk := stepHubHold(prev[code].pk, list)
		if pk == "" {
			continue
		}
		for _, c := range list {
			if c.pk == pk {
				out[code] = hubHolder{pk: c.pk, name: c.name, score: c.score}
			}
		}
	}
	return out
}

// nodeBadgesCache is one encoded answer and what it was built from.
type nodeBadgesCache struct {
	links  *areaLinksSnapshot
	areas  *dagiAreaStats
	dagi   *dagiMembershipSnapshot
	scores *bridgeScoreSet
	fw     *firewallSnapshot // #1817
	fwOn   bool
	// expired: the passes too old to serve at the key's time (#2111).
	expired badgePasses
	gen     visibilityGen
	epoch   uint64
	json    []byte
	labels  map[string][]string // #1780 M2, same ordered badges as json
}

func (c *nodeBadgesCache) same(o *nodeBadgesCache) bool {
	return c != nil && c.links == o.links && c.areas == o.areas && c.dagi == o.dagi && c.scores == o.scores && c.fw == o.fw && c.fwOn == o.fwOn && c.expired == o.expired && c.gen == o.gen && c.epoch == o.epoch
}

// nodeBadgesJSON is the current answer; nil with DAGI off. The links come
// only once the graph tick has built them (never a cold graph build on a
// request); the area pass is the Areas tab's (GetDagiAreaStats, replaced
// first after a blacklist or hidden-prefix change).
func (s *Server) nodeBadgesJSON() []byte {
	key := &nodeBadgesCache{gen: currentVisibilityGen(s.cfg)}
	hidden := s.hiddenIdentities()
	key.epoch = hiddenKeyEpochOf(hidden)
	if s.areaLinksSnap.Load() != nil {
		key.links = s.areaLinks()
	}
	key.areas = s.store.GetDagiAreaStats()
	key.dagi = s.store.dagiSnapshot()
	key.scores = s.store.bridgeScoreFull.Load() // #1780: never scores from part of the startup load
	idx := s.dagiIndex()
	if key.links != nil && key.links.dagi.idx != idx {
		key.links = nil
	}
	if key.areas != nil && key.areas.idx != idx {
		key.areas = nil
	}
	s.badgeKey(key)
	return s.badgeAnswer(key, hidden).json
}

// badgeHides is the badges' hidden rule: the blacklist, hidden names and
// hidden keys (the firewall pass uses it for neighbours too, #1817).
func badgeHides(cfg *Config, hidden *hiddenPredicate) func(pubkey, name string) bool {
	return func(pk, name string) bool {
		return nodeListHidden(cfg, pk, name) || hidden.hidesIdentity(pk, name)
	}
}

// Both consumers publish the same answer, including the hub hold step.
func (s *Server) badgeAnswer(key *nodeBadgesCache, hidden *hiddenPredicate) *nodeBadgesCache {
	idx := s.dagiIndex()
	if c := s.nodeBadgesSnap.Load(); c.same(key) {
		return c
	}
	s.nodeBadgesMu.Lock()
	defer s.nodeBadgesMu.Unlock()
	if c := s.nodeBadgesSnap.Load(); c.same(key) {
		return c
	}
	cfg := s.cfg
	in := nodeBadgeInput{links: key.links, areas: key.areas, hidden: badgeHides(cfg, hidden), expired: key.expired}
	nodes, _ := s.store.getCachedNodesAndPM()
	in.nodes = dagiNodesByKey(nodes)
	if rules, on := cfg.FirewallRules(); on && key.fwOn {
		in.firewallRules = &rules
		if key.dagi != nil && key.dagi.idx == idx {
			in.firewall, in.dagi = key.fw, key.dagi
		}
	}
	// The hub is stepped here, lazily: on the first request after an
	// input changed, not on every change. Repeating a step on the same
	// inputs changes nothing, but states no request saw in between are
	// skipped: a holder that fell out of the keep band and came back
	// between two requests keeps the badge.
	if key.dagi != nil && key.dagi.idx == idx && key.scores != nil {
		s.hubHolders = stepHubHolders(s.hubHolders, hubCandidates(nodes, key.dagi, key.scores.scores))
		in.hubs = s.hubHolders
	}
	answer := buildNodeBadges(in)
	key.json = encodeJSONBytes(answer)
	key.labels = make(map[string][]string, len(answer.Nodes))
	for _, entry := range answer.Nodes {
		key.labels[entry.Pubkey] = cardBadgeLabels(entry.Badges)
	}
	s.nodeBadgesSnap.Store(key)
	return key
}

// handleAnalyticsNodeBadges serves GET /api/analytics/node-badges: every
// repeater's badges in one answer; 404 with DAGI or the badges off.
func (s *Server) handleAnalyticsNodeBadges(w http.ResponseWriter, r *http.Request) {
	if s.store == nil || s.dagiIndex() == nil {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	if !s.cfg.NodeBadgesEnabled() {
		writeError(w, http.StatusNotFound, "node badges are off")
		return
	}
	setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompDagiAreas))
	writeJSONBytes(w, s.nodeBadgesJSON())
}
