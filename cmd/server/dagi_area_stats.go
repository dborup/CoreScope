package main

// #1002 M1 — the "Areas (DAGI)" Analytics tab: an overview of one DAGI
// area (kommune, landsdel, region, postnummer).
//
// One background pass per analytics cycle computes every area of every
// layer at once (99 + 11 + 5 + 605 slots), so a request is one slot lookup
// and the JSON encoding: no per-request scan, no per-area query, and no
// cache keyed by request params (AGENTS.md rule 0). The pass reads:
//
//   - the node snapshot (getCachedNodesAndPM) and the DAGI membership
//     snapshot (dagi_membership.go): nodes count by their own position,
//     through the same members sets the DAGI filter on /api/nodes uses, so
//     an area's node count is the Nodes page total for that filter;
//   - the observer roster once (GetListedObservers), for classifyNodeHealth
//     and, #1030 M2, an area's listed observers;
//   - one bulk inactive_nodes lookup for the new-node candidates (the New
//     Nodes "returning key" rule);
//   - one pass over the last 24 h of transmissions under s.mu.RLock, from a
//     binary search for the window start: "heard" counts a transmission
//     once per area with at least one observation by a visible observer in
//     it (an observer's position is its node's), "relayed" once per area
//     with at least one resolved relay hop (resolvedPubkeyReverse) on a
//     visible node in it.
//
// Privacy (#1002 research §7.2): a node the node list hides (nodeListHidden:
// blacklisted key, hidden name prefix) is in no count. Observations and relay
// hops attribute nothing when their identity is hidden (identityHidden, which
// adds the observer blacklist and the observer's own name), and a hidden
// relay is never a busiest repeater. The snapshot records the blacklist and
// hidden-prefix generations; a request that sees a change waits for a new
// pass first, so a newly hidden identity is never served from a stale one.
// #2115: a node renamed to a hidden name moves no generation; every list an
// answer carries is checked against the current names when it is served
// (dropHiddenNow, areaMembersHiddenNow), as the digest does, with no pass.
//
// #1042 M2 adds the national top 5 for the Network Digest: the same
// ranking over every visible repeater, the ones in no area too.
//
// #1782: the busiest lists rank by packets another repeater passed on
// (DagiAreaRepeater.PassedOn), not by every packet relayed: a flood
// repeater repeats all it hears, and an end station beside an observer is
// heard doing so. The count comes from the traffic walk (dagi_traffic.go,
// passedOnCounts), which has each flood copy's path in order; the reverse
// index this pass reads has no positions. This pass owns the list: it
// takes the walk's counts as they were at its start (PacketStore.passedOn)
// and ranks only the repeaters visible now (relayBy, the same rule as
// before), so the card, Home, the digest and the badge read one order and
// one set of numbers, and a blacklist or hidden-prefix change is answered
// by a new pass, never by an older walk. Before the first walk there are
// no counts: the lists are empty and busiestPending says why. The walk
// runs every 15 minutes, so its 24 h may end up to that much before
// windowTo.
//
// Memory is fixed by the asset: one row per slot (two 24-int32 hour series
// and at most five repeaters). The transient maps of a pass are bounded by
// the node count.
//
// #1030 M2 adds, for the area share card, the active count per role and an
// area's observer total: the observers with an observation in the window
// (Observers) plus the other listed, visible observers in the area. The
// share reads them through publishedDagiAreaStats, which never starts a
// pass.
//
// Config for the customizer later (AGENTS.md rule 8, #1002 M4): the 24 h
// window, the 7-day "new" age and the top 5; the recompute interval is
// analytics.recomputeIntervalSeconds.dagiAreas.

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	dagiAreaWindow       = 24 * time.Hour
	dagiAreaHours        = 24
	dagiAreaNewAge       = 7 * 24 * time.Hour
	dagiAreaTopRepeaters = 5
)

// dagiAreaSlot is one area of one layer: a filter key (a grouped
// postnummer's group key) and what the asset says about it.
type dagiAreaSlot struct {
	layer          DagiLayer
	key            string
	name           string
	grouped        bool
	outsideKommune bool
	areaM2         float64 // summed over a group's members
	region         string  // a kommune's regionskode
}

// dagiAreaSlots is every slot of an index, built once per index.
type dagiAreaSlots struct {
	slots  []dagiAreaSlot
	slotOf [dagiLayerCount]map[string]int32
	// byLayer is each layer's slots by code, the order /api/config/dagi
	// lists them (#1002 M2).
	byLayer [dagiLayerCount][]int32
	// #1034: each slot's border for the gap distances, its population (-1:
	// none) and the population table's source (nil: no table).
	geom       []dagiSlotGeom
	population []int
	popSource  *DagiPopulationSource
}

var (
	dagiAreaSlotsMu    sync.Mutex
	dagiAreaSlotsCache = map[*dagiIndex]*dagiAreaSlots{}
)

// dagiAreaSlotsFor is idx's slot table. The index is loaded once per
// process (and once per test asset), so the cache holds one or two entries.
func dagiAreaSlotsFor(idx *dagiIndex) *dagiAreaSlots {
	dagiAreaSlotsMu.Lock()
	defer dagiAreaSlotsMu.Unlock()
	if t := dagiAreaSlotsCache[idx]; t != nil {
		return t
	}
	t := &dagiAreaSlots{}
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		t.slotOf[l] = make(map[string]int32, len(idx.layers[l].features))
		for i := range idx.layers[l].features {
			f := &idx.layers[l].features[i]
			si, ok := t.slotOf[l][f.key]
			if !ok {
				si = int32(len(t.slots))
				t.slotOf[l][f.key] = si
				t.slots = append(t.slots, dagiAreaSlot{layer: l, key: f.key})
				t.byLayer[l] = append(t.byLayer[l], si)
			}
			s := &t.slots[si]
			s.areaM2 += f.areaM2
			s.grouped = s.grouped || f.grouped
			if f.area.Code == f.key {
				s.name, s.outsideKommune, s.region = f.area.Name, f.outsideKommune, f.region
			}
		}
	}
	for l := range t.byLayer {
		ls := t.byLayer[l]
		sort.Slice(ls, func(i, j int) bool { return t.slots[ls[i]].key < t.slots[ls[j]].key })
	}
	t.geom = make([]dagiSlotGeom, len(t.slots))
	for si := range t.slots {
		t.geom[si] = dagiSlotGeometry(&idx.layers[t.slots[si].layer], t.slots[si].key)
	}
	if pop, err := dagiPopulationLoad(); err == nil {
		t.population, t.popSource = dagiSlotPopulations(idx, t, pop), &pop.source
	} else {
		// The areas show no population; say why, once (review F6).
		dagiPopulationLog.Do(func() { log.Printf("[dagi] the population table does not load, areas show no population: %v", err) })
		t.population = dagiSlotPopulations(idx, t, &dagiPopulation{})
	}
	dagiAreaSlotsCache[idx] = t
	return t
}

// dagiAreaCounts is one slot's numbers.
type dagiAreaCounts struct {
	nodes, repeaters, rooms, companions, sensors, otherRoles int
	active, degraded, silent, new7d, observers               int
	heard, relayed                                           int
	heardHopSum, heardHopN, relayedHopSum, relayedHopN       int
	heardPerHour, relayedPerHour                             [dagiAreaHours]int32
	busiest                                                  []DagiAreaRepeater

	// #1030 M2: active per role, and every listed observer in the area
	// (observers, plus the listed ones with no observation in the window).
	activeRepeaters, activeRooms, activeCompanions, activeSensors int
	observersTotal                                                int

	// #1034: the latest last-seen of the area's repeaters, and the gap
	// distances (nil: no such gap, or no candidate).
	repeaterLastSeen                     time.Time
	nearestRepeaterKm, nearestObserverKm *float64

	// #1829 M2: a kommune's seen relay airtime list, in order (kommune
	// slots only; dagi_area_relay_airtime.go).
	relayAirtime []DagiAreaRelayAirtimeRepeater
}

// dagiAreaStats is one published pass; never changed after.
type dagiAreaStats struct {
	idx         *dagiIndex
	table       *dagiAreaSlots
	rows        []dagiAreaCounts // by slot
	generatedAt time.Time
	startedAt   time.Time // generatedAt with the monotonic reading UTC() drops: the badges' age (#2111)
	windowFrom  time.Time // max(now-24h, oldest loaded)
	windowTo    time.Time
	partial     bool
	totals      DagiAreaTotals
	// busiest is the national top 5 (#1042 M2): every visible repeater,
	// the ones in no area too.
	busiest []DagiAreaRepeater
	// passedOn is the walk's counts the lists were ranked by (#1782); nil:
	// none yet, the lists are empty (pending).
	relayTotals   map[string]nodeAreaRelay // #1824: visible repeaters, including those outside the top five
	passedOn      *passedOnCounts
	blacklistGen  uint64
	prefixGen     uint64
	lockHeld      time.Duration // the transmission pass under s.mu.RLock
	transmissions int           // transmissions the pass read
	// #1034: the gap distance step (outside the lock) and how many (row,
	// missing kind) distances it measured.
	gapDistance  time.Duration
	distanceRows int
	// #1230: the visible nodes in at least one area, by name then key, and
	// each slot's members (indexes into members, in that order): what a
	// card's list reads, so it lists what the counts counted.
	members []dagiAreaMember
	bySlot  [][]int32
	// holders is each kommune's busiest holder after this pass (#1780,
	// stepKommuneHolders), by kommune code; at most one per kommune.
	holders map[string]kommuneHold
	// relayAirtimeAt is when the relay pass the airtime lists read ran
	// (#1829 M2); zero: none.
	relayAirtimeAt time.Time
}

// DagiAreaTotals is national, from the same pass: visible nodes only.
type DagiAreaTotals struct {
	Nodes          int `json:"nodes"`          // visible nodes
	Unpositioned   int `json:"unpositioned"`   // visible, no usable position: in no area
	OutsideDenmark int `json:"outsideDenmark"` // visible, positioned, in no kommune
	// ObserversUnpositioned is the listed, visible observers whose node has
	// no usable position: they count in no area, so an area can show
	// no-observer while one runs there (#1034).
	ObserversUnpositioned int `json:"observersUnpositioned"`
}

// DagiAreaRow is one area's numbers.
type DagiAreaRow struct {
	Code           string `json:"code"` // the filter key (a group's key for street postcodes)
	Name           string `json:"name"`
	OutsideKommune bool   `json:"outsideKommune,omitempty"`
	Group          bool   `json:"group,omitempty"`
	// AreaKm2 is the asset's areaM2: land only, postnumre too (#1032).
	AreaKm2   float64 `json:"areaKm2"`
	Nodes     int     `json:"nodes"`
	Repeaters int     `json:"repeaters"`
	// ActiveRepeaters is how many of Repeaters are active
	// (classifyNodeHealth); the rest are degraded or silent.
	ActiveRepeaters int `json:"activeRepeaters"`
	Rooms           int `json:"rooms"`
	Companions      int `json:"companions"`
	Sensors         int `json:"sensors"`
	OtherRoles      int `json:"otherRoles"`
	// Active, Degraded and Silent are classifyNodeHealth's buckets.
	Active    int `json:"active"`
	Degraded  int `json:"degraded"`
	Silent    int `json:"silent"`
	New7d     int `json:"new7d"`
	Observers int `json:"observers"` // visible observers in the area with an observation in the window
	Heard     int `json:"heard"`     // distinct transmissions heard in the area in the window
	Relayed   int `json:"relayed"`   // distinct transmissions relayed by nodes in the area
	// AvgHopsHeard is the mean path length of the heard transmissions that
	// have a path; AvgHopsRelayed the same over the relayed ones (the
	// relay-based definition Topology uses). nil: no such transmission.
	AvgHopsHeard   *float64 `json:"avgHopsHeard"`
	AvgHopsRelayed *float64 `json:"avgHopsRelayed"`
	// RepeatersPer100Km2 is the active repeaters with a position in the
	// area (ActiveRepeaters: not degraded or silent) divided by AreaKm2 in
	// units of 100 km², unrounded; ObserversPer100Km2 the same for
	// Observers (#1002 M2; owner, 2026-12-02). Both nil for Christiansø
	// (outside the kommune division, 0.35 km²) and for every postnummer.
	RepeatersPer100Km2 *float64 `json:"repeatersPer100Km2"`
	ObserversPer100Km2 *float64 `json:"observersPer100Km2"`
	// Gaps flags missing coverage (#1002 M2; one definition since #1034,
	// dagiAreaGaps): "no-nodes", "no-repeater", "no-observer",
	// "nothing-heard". Absent: none.
	Gaps []string `json:"gaps,omitempty"`
	// #1034 M1, the gap list's data, from the same pass:
	// ObserversListed is every listed (registered) observer with a position
	// in the area, the silent ones too: what no-observer looks at.
	ObserversListed int `json:"observersListed"`
	// Region is a kommune's regionskode (for grouping), absent elsewhere.
	Region string `json:"region,omitempty"`
	// StaleRepeaterLastSeen is the latest last-seen of the area's
	// repeaters when none of them is active (RFC 3339); absent otherwise.
	StaleRepeaterLastSeen string `json:"staleRepeaterLastSeen,omitempty"`
	// NearestRepeaterKm (with no-repeater) and NearestObserverKm (with
	// no-observer) are the distance from the area's border to the nearest
	// repeater / listed observer that counts in another area; absent
	// without that gap or without any candidate.
	NearestRepeaterKm *float64 `json:"nearestRepeaterKm,omitempty"`
	NearestObserverKm *float64 `json:"nearestObserverKm,omitempty"`
	// Population is Danmarks Statistik's population on the table's
	// reference date (kommune, postnummer; a street-postcode group sums its
	// members); absent where the table has none.
	Population *int `json:"population,omitempty"`
}

// DagiAreaComparisonResponse is GET /api/analytics/dagi-areas?layer= (#1002
// M2): every area of one layer, the empty ones too, from the same pass as
// the overview, so a row is the overview's row for that area.
type DagiAreaComparisonResponse struct {
	Layer         string         `json:"layer"` // the asset layer name
	Param         string         `json:"param"` // its filter param (kommune, landsdel, dkregion, postnr)
	GeneratedAt   string         `json:"generatedAt"`
	WindowFrom    string         `json:"windowFrom"`
	WindowTo      string         `json:"windowTo"`
	PartialWindow bool           `json:"partialWindow"`
	CoveredHours  float64        `json:"coveredHours"`
	Credit        string         `json:"credit"`
	Totals        DagiAreaTotals `json:"totals"`
	// Population is the population table's source and credit, for the
	// layers that have one (#1034).
	Population *DagiPopulationSource `json:"population,omitempty"`
	// Rows are in /api/config/dagi's order (by code); the client sorts.
	Rows []DagiAreaRow `json:"rows"`
}

// DagiAreaRepeater is one of an area's busiest repeaters.
type DagiAreaRepeater struct {
	PublicKey string `json:"publicKey"`
	Name      string `json:"name"`
	Relayed   int    `json:"relayed"` // distinct transmissions relayed in the window
	// PassedOn is the packets of the last 24 h that another repeater
	// passed on after it (#1782): what the list ranks by. A lower bound:
	// only routes that reached an observer are seen.
	PassedOn int `json:"passedOn"`
}

// DagiAreaOverviewResponse is GET /api/analytics/dagi-area.
type DagiAreaOverviewResponse struct {
	Layer       string `json:"layer"`
	Param       string `json:"param"`
	GeneratedAt string `json:"generatedAt"`
	WindowFrom  string `json:"windowFrom"`
	WindowTo    string `json:"windowTo"`
	// PartialWindow: the store holds less than the 24 h; CoveredHours is
	// what it holds, for per-hour rates.
	PartialWindow bool    `json:"partialWindow"`
	CoveredHours  float64 `json:"coveredHours"`
	Credit        string  `json:"credit"`
	// Region is a kommune's region.
	Region *DagiArea   `json:"region,omitempty"`
	Row    DagiAreaRow `json:"row"`
	// HeardPerHour and RelayedPerHour are the window's 24 hours, oldest
	// first; the last bucket ends at windowTo.
	HeardPerHour     [dagiAreaHours]int32 `json:"heardPerHour"`
	RelayedPerHour   [dagiAreaHours]int32 `json:"relayedPerHour"`
	BusiestRepeaters []DagiAreaRepeater   `json:"busiestRepeaters"`
	// BusiestPending: the traffic walk has not run yet since the start,
	// so there is no passed-on count and BusiestRepeaters is empty (#1782).
	BusiestPending bool `json:"busiestPending,omitempty"`
	// RelayAirtime is a kommune's "Seen relay airtime, at least" list
	// (#1829 M2); absent for the other layers.
	RelayAirtime *DagiAreaRelayAirtime `json:"relayAirtime,omitempty"`
	Totals       DagiAreaTotals        `json:"totals"`
	// Population is as in the comparison (#1034).
	Population *DagiPopulationSource `json:"population,omitempty"`
	// Power is the area's power block (#1037 M1, dagi_power.go); absent
	// with station details off.
	Power *DagiAreaPower `json:"power,omitempty"`
}

// dagiAreaNode is one visible node of a pass and its slot per layer (-1:
// none). m is what the card kinds read (#1230): filled by the node pass,
// and observed and the last observation by the transmissions.
type dagiAreaNode struct {
	n     *nodeInfo
	slots [dagiLayerCount]int32
	m     dagiAreaMember
}

// dagiAreaBuilder is one pass: newDagiAreaBuilder does the node pass, addTx
// takes the transmissions one by one, finish publishes the result.
type dagiAreaBuilder struct {
	cfg      *Config
	table    *dagiAreaSlots
	rows     []dagiAreaCounts
	nodes    map[string]*dagiAreaNode   // visible nodes in at least one area, by pubkey (lower case)
	relayBy  map[uint64]*dagiAreaNode   // resolvedPubkeyHash → node, identityHidden ones left out
	observer map[string]dagiObserverVis // raw observer ID → its node, for the observer name it was checked with
	roster   map[string]string          // the listed observers' current names (observers table), by lower-case key
	heardAt  []int32                    // per slot: the last tx (seq) that counted, for the per-tx dedupe
	relayAt  []int32
	seq      int32
	seenObs  map[*dagiAreaNode]bool
	from     time.Time // now - 24 h: hour 0 starts here
	totals   DagiAreaTotals
	busiest  []DagiAreaRepeater // national (#1042 M2)

	relayTotals map[string]nodeAreaRelay
	passed      *passedOnCounts // #1782; nil before the first walk

	listed map[*dagiAreaNode]bool  // #1030 M2: visible listed observers
	snap   *dagiMembershipSnapshot // #1034: candidate positions
	names  map[string]string       // #1829: every node's name, hidden ones too, by lower-case key
}

// dagiAreaInput is what a pass reads besides the transmissions.
type dagiAreaInput struct {
	idx   *dagiIndex
	snap  *dagiMembershipSnapshot
	nodes []nodeInfo
	cfg   *Config
	obs   ObserverReports
	// roster is the listed observers' names by lower-case key (#1030 M2).
	roster map[string]string
	now    time.Time
	// passed is the traffic walk's passed-on counts (#1782); nil: none yet.
	passed *passedOnCounts
	// returning reports which of the keys have an inactive_nodes row (a key
	// seen before, pruned and back): not new. nil: none.
	returning func(keys []string) map[string]bool
}

func newDagiAreaBuilder(in dagiAreaInput) *dagiAreaBuilder {
	t := dagiAreaSlotsFor(in.idx)
	b := &dagiAreaBuilder{
		cfg: in.cfg, table: t, rows: make([]dagiAreaCounts, len(t.slots)),
		nodes: map[string]*dagiAreaNode{}, observer: map[string]dagiObserverVis{}, roster: in.roster,
		heardAt: make([]int32, len(t.slots)), relayAt: make([]int32, len(t.slots)),
		seenObs: map[*dagiAreaNode]bool{}, listed: map[*dagiAreaNode]bool{},
		from: in.now.Add(-dagiAreaWindow), snap: in.snap, passed: in.passed,
	}
	byPK := make(map[string]*nodeInfo, len(in.nodes))
	b.names = make(map[string]string, len(in.nodes))
	var hidden map[string]bool
	for i := range in.nodes {
		n := &in.nodes[i]
		b.names[strings.ToLower(n.PublicKey)] = n.Name
		if nodeListHidden(in.cfg, n.PublicKey, n.Name) {
			if hidden == nil {
				hidden = map[string]bool{}
			}
			hidden[n.PublicKey] = true
			continue
		}
		byPK[n.PublicKey] = n
		b.totals.Nodes++
	}
	// #1034: listed, visible observers with no usable position count in no
	// area; the gap view says how many.
	for pk, name := range in.roster {
		nodeName := ""
		if n := byPK[pk]; n != nil {
			nodeName = n.Name
		}
		if _, positioned := in.snap.nodes[pk]; positioned || hidden[pk] || identityHidden(in.cfg, pk, nodeName, name) {
			continue
		}
		b.totals.ObserversUnpositioned++
	}
	b.totals.Unpositioned = in.snap.unpositionedVisible(in.cfg)
	for pk, p := range in.snap.nodes {
		if byPK[pk] != nil && p.at[DagiKommune] < 0 {
			b.totals.OutsideDenmark++
		}
	}
	// The filter's own sets: an area counts exactly the nodes the DAGI
	// filter on /api/nodes matches.
	for l := range in.snap.members {
		for key, set := range in.snap.members[l] {
			si, ok := t.slotOf[l][key]
			if !ok {
				continue
			}
			for pk := range set {
				n := byPK[pk]
				if n == nil {
					continue
				}
				an := b.nodes[pk]
				if an == nil {
					an = &dagiAreaNode{n: n, slots: [dagiLayerCount]int32{-1, -1, -1, -1}}
					b.nodes[pk] = an
				}
				an.slots[l] = si
			}
		}
	}
	nowMs := in.now.UnixMilli()
	th := in.cfg.GetHealthThresholds()
	var candidates []string
	newSince := in.now.Add(-dagiAreaNewAge)
	for pk, an := range b.nodes {
		role := normalizeRole(an.n.Role)
		an.m = dagiAreaMember{pk: an.n.PublicKey, name: an.n.Name, role: role, lastSeen: an.n.LastSeen, slots: an.slots,
			health: classifyNodeHealthAt(role, pk, an.n.LastSeen.UnixMilli(), !an.n.LastSeen.IsZero(), nowMs, th, in.obs)}
		if name, ok := in.roster[pk]; ok && !identityHidden(in.cfg, pk, an.n.Name, name) {
			b.listed[an] = true
		}
		if dagiIsRepeater(&an.m) {
			for _, si := range an.slots {
				if si >= 0 && an.n.LastSeen.After(b.rows[si].repeaterLastSeen) {
					b.rows[si].repeaterLastSeen = an.n.LastSeen
				}
			}
		}
		if dagiFirstSeenNew(parseNodeTimestamp(an.n.FirstSeen), newSince) {
			candidates = append(candidates, pk)
		}
		if !identityHidden(in.cfg, pk, an.n.Name) {
			if b.relayBy == nil {
				b.relayBy = make(map[uint64]*dagiAreaNode, len(b.nodes))
			}
			b.relayBy[resolvedPubkeyHash(pk)] = an
		}
	}
	// #1042 M2: the national busiest list counts the visible relays in no
	// area too (no position, abroad, at sea); their slots are all -1, so no
	// area counts them.
	for pk, n := range byPK {
		if b.nodes[pk] != nil || identityHidden(in.cfg, pk, n.Name) {
			continue
		}
		if b.relayBy == nil {
			b.relayBy = make(map[uint64]*dagiAreaNode, len(byPK))
		}
		b.relayBy[resolvedPubkeyHash(pk)] = &dagiAreaNode{n: n, slots: [dagiLayerCount]int32{-1, -1, -1, -1}}
	}
	var returning map[string]bool
	if len(candidates) > 0 && in.returning != nil {
		returning = in.returning(candidates)
	}
	for _, pk := range candidates {
		b.nodes[pk].m.new7d = !returning[pk]
	}
	return b
}

// dagiObserverVis is observerNode's answer for one raw observer ID and the
// observer name it was checked with; an is nil when it attributes nothing.
type dagiObserverVis struct {
	an   *dagiAreaNode
	name string
}

// observerNode is the node an observation's observer ID attributes to, nil
// when it attributes nothing: no visible node with a position, or a hidden
// identity (observer blacklist, the node's name, this observation's
// observer name, or the observer's current name in the observers table).
// #1231 review F1: visibility is checked per observation name, never cached
// from an earlier observation, so the name a list shows (addTx: the latest
// attributing observation's) is always one that was checked.
func (b *dagiAreaBuilder) observerNode(o *StoreObs) *dagiAreaNode {
	if v, ok := b.observer[o.ObserverID]; ok && v.name == o.ObserverName {
		return v.an
	}
	id := strings.ToLower(o.ObserverID)
	an := b.nodes[id]
	if an != nil && identityHidden(b.cfg, id, an.n.Name, o.ObserverName, b.roster[id]) {
		an = nil
	}
	b.observer[o.ObserverID] = dagiObserverVis{an: an, name: o.ObserverName}
	return an
}

// hour is t's bucket, -1 when t is before the window.
func (b *dagiAreaBuilder) hour(t time.Time) int {
	if t.Before(b.from) {
		return -1
	}
	h := int(t.Sub(b.from) / time.Hour)
	if h >= dagiAreaHours {
		h = dagiAreaHours - 1 // the last instant, or a clock slightly ahead
	}
	return h
}

// addTx counts one transmission of the window. relayHashes are its
// resolved relay hops (resolvedPubkeyReverse). Must hold the store's read
// lock (it reads tx and its observations).
func (b *dagiAreaBuilder) addTx(tx *StoreTx, relayHashes []uint64) {
	ts, err := parseAnyRFC3339(tx.FirstSeen)
	if err != nil {
		return
	}
	h := b.hour(ts)
	if h < 0 {
		return
	}
	b.seq++
	hops := len(hopStatsPath(tx)) // firmware path limits, TRACE completed hops (#1033)
	for _, o := range tx.Observations {
		an := b.observerNode(o)
		if an == nil {
			continue
		}
		b.seenObs[an] = true
		if !ts.Before(an.m.lastObs) {
			an.m.lastObs, an.m.obsID, an.m.obsName = ts, o.ObserverID, o.ObserverName
		}
		for _, si := range an.slots {
			if si < 0 || b.heardAt[si] == b.seq {
				continue
			}
			b.heardAt[si] = b.seq
			c := &b.rows[si]
			c.heard++
			c.heardPerHour[h]++
			if hops > 0 {
				c.heardHopSum += hops
				c.heardHopN++
			}
		}
	}
	for _, hash := range relayHashes {
		an := b.relayBy[hash]
		if an == nil {
			continue
		}
		for _, si := range an.slots {
			if si < 0 || b.relayAt[si] == b.seq {
				continue
			}
			b.relayAt[si] = b.seq
			c := &b.rows[si]
			c.relayed++
			c.relayedPerHour[h]++
			if hops > 0 {
				c.relayedHopSum += hops
				c.relayedHopN++
			}
		}
	}
}

// dagiRepeaterLess ranks busiest repeaters: most passed on first (#1782),
// then most relayed, then name, then key, so equal counts keep a stable
// order.
func dagiRepeaterLess(a, b DagiAreaRepeater) bool {
	if a.PassedOn != b.PassedOn {
		return a.PassedOn > b.PassedOn
	}
	if a.Relayed != b.Relayed {
		return a.Relayed > b.Relayed
	}
	if a.Name != b.Name {
		return a.Name < b.Name
	}
	return a.PublicKey < b.PublicKey
}

// finish counts every card kind per area (#1230: through dagiAreaKinds,
// the predicates the lists use), returns the rows, and the members and
// bySlot the lists read.
func (b *dagiAreaBuilder) finish() ([]dagiAreaCounts, []dagiAreaMember, [][]int32) {
	for an := range b.seenObs {
		an.m.observed = true
	}
	members := make([]dagiAreaMember, 0, len(b.nodes))
	for an := range b.listed {
		if b.seenObs[an] {
			continue
		}
		for _, si := range an.slots {
			if si >= 0 {
				b.rows[si].observersTotal++ // listed with no observation in the window
			}
		}
	}
	for _, an := range b.nodes {
		members = append(members, an.m)
		for _, si := range an.slots {
			if si >= 0 {
				b.rows[si].addMember(&an.m)
			}
		}
	}
	sort.Slice(members, func(i, j int) bool { return dagiMemberLess(&members[i], &members[j]) })
	bySlot := make([][]int32, len(b.rows))
	for i := range members {
		for _, si := range members[i].slots {
			if si >= 0 {
				bySlot[si] = append(bySlot[si], int32(i))
			}
		}
	}
	// #1824: never mix the area pass's newer window or index-only
	// counts with the walk. Keep the pair even for unranked repeaters.
	if b.passed == nil {
		return b.rows, members, bySlot
	}
	b.relayTotals = make(map[string]nodeAreaRelay, len(b.passed.byPK))
	for _, an := range b.relayBy {
		if normalizeRole(an.n.Role) != "repeater" {
			continue
		}
		pk := strings.ToLower(an.n.PublicKey)
		counts := b.passed.byPK[pk]
		b.relayTotals[pk] = counts
		if counts.PassedOn <= 0 {
			continue
		}
		r := DagiAreaRepeater{PublicKey: an.n.PublicKey, Name: an.n.Name, Relayed: counts.Relayed, PassedOn: int(counts.PassedOn)}
		b.busiest = addBusiest(b.busiest, r)
		for _, si := range an.slots {
			if si >= 0 {
				b.rows[si].busiest = addBusiest(b.rows[si].busiest, r)
			}
		}
	}
	return b.rows, members, bySlot
}

// addBusiest puts r into a top-dagiAreaTopRepeaters list in
// dagiRepeaterLess order, dropping the last one past the limit.
func addBusiest(list []DagiAreaRepeater, r DagiAreaRepeater) []DagiAreaRepeater {
	if len(list) == dagiAreaTopRepeaters && !dagiRepeaterLess(r, list[dagiAreaTopRepeaters-1]) {
		return list
	}
	i := sort.Search(len(list), func(i int) bool { return dagiRepeaterLess(r, list[i]) })
	list = append(list, DagiAreaRepeater{})
	copy(list[i+1:], list[i:])
	list[i] = r
	if len(list) > dagiAreaTopRepeaters {
		list = list[:dagiAreaTopRepeaters]
	}
	return list
}

// inactiveNodeKeys is which of keys have an inactive_nodes row: one bulk
// read (no per-key query). A schema without the table has none.
func (db *DB) inactiveNodeKeys(keys []string) (map[string]bool, error) {
	if db == nil || db.conn == nil || len(keys) == 0 {
		return nil, nil
	}
	if ok, err := db.hasInactiveNodes(); !ok {
		return nil, err
	}
	arg, err := json.Marshal(keys)
	if err != nil {
		return nil, err
	}
	rows, err := db.conn.Query(`SELECT i.public_key FROM inactive_nodes i WHERE i.public_key IN (SELECT value FROM json_each(?))`, string(arg))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			return nil, err
		}
		out[pk] = true
	}
	return out, rows.Err()
}

// hasInactiveNodes reports whether the schema has the inactive_nodes table
// (the ingestor creates it; a test schema may not).
func (db *DB) hasInactiveNodes() (bool, error) {
	var n int
	err := db.conn.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'inactive_nodes'`).Scan(&n)
	return err == nil && n > 0, err
}

// computeDagiAreaStats is one pass over every area; nil when DAGI is off.
// Must not be called with s.mu held.
func (s *PacketStore) computeDagiAreaStats(now time.Time) *dagiAreaStats {
	return s.computeDagiAreaStatsPass(now, false)
}

// computeDagiAreaStatsPass is computeDagiAreaStats; forced is true for a
// pass that was asked for (RecomputeNow) rather than scheduled (#1780).
func (s *PacketStore) computeDagiAreaStatsPass(now time.Time, forced bool) *dagiAreaStats {
	loaded := s.startupLoaded() // at the start: a pass that began on part of the data never seeds
	m := s.dagiMembership()
	if m == nil {
		return nil
	}
	cfg := s.config
	st := &dagiAreaStats{idx: m.idx, table: dagiAreaSlotsFor(m.idx), generatedAt: now.UTC(), startedAt: now, windowTo: now.UTC(),
		blacklistGen: cfg.BlacklistGeneration(), prefixGen: cfg.HiddenNamePrefixesGeneration()}
	nodes, _ := s.getCachedNodesAndPM()
	snap := s.dagiSnapshot()
	st.passedOn = s.passedOn.Load() // #1782
	var obs ObserverReports
	var roster map[string]string
	var listed []Observer
	if s.db != nil {
		var err error
		if listed, err = s.db.GetListedObservers(cfg.IsObserverBlacklisted); err == nil {
			obs, roster = observerReportsOf(listed), observerRoster(listed)
		}
	}
	b := newDagiAreaBuilder(dagiAreaInput{idx: m.idx, snap: snap, nodes: nodes, cfg: cfg, obs: obs, roster: roster, now: now, passed: st.passedOn,
		returning: func(keys []string) map[string]bool {
			r, _ := s.db.inactiveNodeKeys(keys)
			return r
		}})
	// #1829 M2: the published relay pass and the listed repeater-observers'
	// own airtime, read before s.mu (one query, never per node).
	relay := s.publishedRelaySnapshot()
	reported, _ := s.db.reportedTxAirtime(listedObserverIDs(listed, b.relayAirtimeReporters(relay)), now)
	if relay != nil {
		st.relayAirtimeAt = relay.generatedAt
	}
	// One second early, so a FirstSeen with a fraction in the bound's
	// second (it sorts before the bound) is not skipped; addTx checks the
	// parsed time.
	bound := b.from.Add(-time.Second).UTC().Format(time.RFC3339)
	t0 := time.Now()
	s.mu.RLock()
	st.windowFrom = b.from.UTC()
	if t, err := parseAnyRFC3339(s.oldestLoaded); err == nil && t.After(b.from) {
		st.windowFrom, st.partial = t.UTC(), true
	}
	i := sort.Search(len(s.packets), func(i int) bool { return s.packets[i].FirstSeen >= bound })
	for _, tx := range s.packets[i:] {
		var relays []uint64
		if s.useResolvedPathIndex {
			relays = s.resolvedPubkeyReverse[tx.ID]
		}
		b.addTx(tx, relays)
	}
	st.transmissions = len(s.packets) - i
	s.mu.RUnlock()
	st.lockHeld = time.Since(t0)
	st.rows, st.members, st.bySlot = b.finish()
	b.fillRelayAirtime(relay, reported)
	st.totals, st.busiest = b.totals, b.busiest
	st.relayTotals = b.relayTotals
	if s.dagiPassReadHook != nil {
		s.dagiPassReadHook()
	}
	s.dagiHoldMu.Lock()
	st.holders = s.nextKommuneHolders(st, loaded, forced)
	s.dagiHoldMu.Unlock()
	t1 := time.Now()
	st.distanceRows = b.gapDistances(st.table.geom, m.idx.quantum) // #1034, outside the lock
	st.gapDistance = time.Since(t1)
	return st
}

// row is slot si's public row.
func (st *dagiAreaStats) row(si int32) DagiAreaRow {
	sl := &st.table.slots[si]
	c := &st.rows[si]
	r := DagiAreaRow{Code: sl.key, Name: sl.name, OutsideKommune: sl.outsideKommune, Group: sl.grouped,
		AreaKm2: sl.areaM2 / 1e6, Nodes: c.nodes, Repeaters: c.repeaters, ActiveRepeaters: c.activeRepeaters, Rooms: c.rooms, Companions: c.companions,
		Sensors: c.sensors, OtherRoles: c.otherRoles, Active: c.active, Degraded: c.degraded, Silent: c.silent,
		New7d: c.new7d, Observers: c.observers, Heard: c.heard, Relayed: c.relayed}
	if c.heardHopN > 0 {
		v := float64(c.heardHopSum) / float64(c.heardHopN)
		r.AvgHopsHeard = &v
	}
	if c.relayedHopN > 0 {
		v := float64(c.relayedHopSum) / float64(c.relayedHopN)
		r.AvgHopsRelayed = &v
	}
	// No density for postnumre (owner, 2026-12-02): most are < 20 km², so
	// one repeater gives an extreme value. Their counts stay.
	if sl.layer != DagiPostnummer && !sl.outsideKommune && sl.areaM2 > 0 {
		per100 := sl.areaM2 / 1e8 // m² → units of 100 km²
		rep, obs := float64(c.activeRepeaters)/per100, float64(c.observers)/per100
		r.RepeatersPer100Km2, r.ObserversPer100Km2 = &rep, &obs
	}
	r.Gaps = dagiAreaGaps(c)
	// #1034: the gap list's data.
	r.ObserversListed = c.observersTotal
	if sl.layer == DagiKommune {
		r.Region = sl.region
	}
	if c.repeaters > 0 && c.activeRepeaters == 0 && !c.repeaterLastSeen.IsZero() {
		r.StaleRepeaterLastSeen = c.repeaterLastSeen.UTC().Format(time.RFC3339)
	}
	r.NearestRepeaterKm, r.NearestObserverKm = c.nearestRepeaterKm, c.nearestObserverKm
	if p := st.table.population[si]; p >= 0 {
		r.Population = &p
	}
	return r
}

// populationSource is the population credit for layer l's responses, with
// the StatBank tables l's numbers come from; nil when there is no table.
// Every layer has a population: landsdel and region are summed from
// kommuner (#1119).
func (st *dagiAreaStats) populationSource(l DagiLayer) *DagiPopulationSource {
	if st.table.popSource == nil {
		return nil
	}
	src := *st.table.popSource
	src.TableLinks = src.linksFor(l)
	return &src
}

// comparison is every row of layer l, by code.
func (st *dagiAreaStats) comparison(l DagiLayer) DagiAreaComparisonResponse {
	slots := st.table.byLayer[l]
	resp := DagiAreaComparisonResponse{
		Layer: l.String(), Param: dagiParams[l],
		GeneratedAt: st.generatedAt.Format(time.RFC3339), WindowFrom: st.windowFrom.Format(time.RFC3339), WindowTo: st.windowTo.Format(time.RFC3339),
		PartialWindow: st.partial, CoveredHours: st.windowTo.Sub(st.windowFrom).Hours(), Credit: st.idx.credit,
		Totals: st.totals, Rows: make([]DagiAreaRow, 0, len(slots)), Population: st.populationSource(l),
	}
	for _, si := range slots {
		resp.Rows = append(resp.Rows, st.row(si))
	}
	return resp
}

// overview is the response for the area key of layer l; ok false when the
// key is no slot (the handler has checked it against the same index).
func (st *dagiAreaStats) overview(l DagiLayer, key string) (DagiAreaOverviewResponse, bool) {
	si, ok := st.table.slotOf[l][key]
	if !ok {
		return DagiAreaOverviewResponse{}, false
	}
	c := &st.rows[si]
	resp := DagiAreaOverviewResponse{
		Layer: l.String(), Param: dagiParams[l],
		GeneratedAt: st.generatedAt.Format(time.RFC3339), WindowFrom: st.windowFrom.Format(time.RFC3339), WindowTo: st.windowTo.Format(time.RFC3339),
		PartialWindow: st.partial, CoveredHours: st.windowTo.Sub(st.windowFrom).Hours(), Credit: st.idx.credit,
		Row: st.row(si), HeardPerHour: c.heardPerHour, RelayedPerHour: c.relayedPerHour,
		BusiestRepeaters: append([]DagiAreaRepeater{}, c.busiest...), BusiestPending: st.passedOn == nil, Totals: st.totals, Population: st.populationSource(l),
		RelayAirtime: st.relayAirtime(l, si),
	}
	if sl := &st.table.slots[si]; l == DagiKommune && sl.region != "" {
		if ri, ok := st.idx.layers[DagiRegion].byCode[sl.region]; ok {
			a := st.idx.layers[DagiRegion].features[ri].area
			resp.Region = &a
		}
	}
	return resp, true
}

// dropHiddenNow leaves out of resp's repeater lists those hidden now
// (#2115), as the digest does (addDigestSections): the pass ranked them
// under the names and the blacklist of its start, so a rename to a hidden
// name, or a blacklist entry, since is checked here with identityHiddenNow
// over the node names the pass read its relays by (relayBy). One bulk
// lookup over the listed keys, none without a hidden-name prefix; no pass.
// The lists are resp's own copies; the rest keep their order and no list
// is refilled from below.
func (s *Server) dropHiddenNow(ctx context.Context, resp *DagiAreaOverviewResponse) error {
	var keys []string
	if len(s.cfg.EnforcedHiddenNamePrefixes()) > 0 {
		for _, r := range resp.BusiestRepeaters {
			keys = append(keys, r.PublicKey)
		}
		if ra := resp.RelayAirtime; ra != nil {
			for _, r := range ra.Repeaters {
				keys = append(keys, r.PublicKey)
			}
		}
	}
	var current map[string][]string
	if len(keys) > 0 {
		var err error
		if current, err = s.lookupHiddenIdentityNamesWith(ctx, keys, currentNodeNamesSQL); err != nil {
			return err
		}
	}
	busiest := resp.BusiestRepeaters[:0]
	for _, r := range resp.BusiestRepeaters {
		if !identityHiddenNow(s.cfg, current, r.PublicKey, r.Name) {
			busiest = append(busiest, r)
		}
	}
	resp.BusiestRepeaters = busiest
	if ra := resp.RelayAirtime; ra != nil {
		kept := ra.Repeaters[:0]
		for _, r := range ra.Repeaters {
			if !identityHiddenNow(s.cfg, current, r.PublicKey, r.Name) {
				kept = append(kept, r)
			}
		}
		ra.Repeaters = kept
	}
	return nil
}

// dagiAreaClock is the pass's now (a test hook pins it).
func (s *PacketStore) dagiAreaClock() time.Time {
	if s.dagiAreaNow != nil {
		return s.dagiAreaNow()
	}
	return time.Now()
}

// GetDagiAreaStats is the recomputer's snapshot (a pass on request when the
// recomputers are not running, as in tests). A snapshot computed before the
// current blacklist or hidden-prefix generation is replaced first: one
// request runs the pass, the ones queued behind it reuse it. So is a pass
// from before the first traffic walk once that walk is published (#1782):
// its busiest lists are empty (pending), and the next cycle may be far.
// That pass is forced once per published walk (review F2): when it fails,
// the pending snapshot stays until the next cycle instead of every request
// running a pass. Later walks are picked up by the next cycle.
func (s *PacketStore) GetDagiAreaStats() *dagiAreaStats {
	rc := s.recomputer(&s.recompDagiAreas)
	if rc == nil {
		return s.computeDagiAreaStats(s.dagiAreaClock())
	}
	// newWalk is the published walk a pending pass has not been forced
	// for yet; nil: none.
	newWalk := func(st *dagiAreaStats) *passedOnCounts {
		if w := s.passedOn.Load(); st != nil && st.passedOn == nil && w != nil && s.dagiAreaForcedWalk.Load() != w {
			return w
		}
		return nil
	}
	stale := func(st *dagiAreaStats) bool {
		return st == nil || st.blacklistGen != s.config.BlacklistGeneration() || st.prefixGen != s.config.HiddenNamePrefixesGeneration() ||
			newWalk(st) != nil
	}
	st, _ := rc.Load().(*dagiAreaStats)
	if !stale(st) {
		return st
	}
	s.dagiAreaFreshMu.Lock()
	defer s.dagiAreaFreshMu.Unlock()
	if st, _ = rc.Load().(*dagiAreaStats); stale(st) {
		if w := newWalk(st); w != nil {
			s.dagiAreaForcedWalk.Store(w)
		}
		rc.RecomputeNow()
		st, _ = rc.Load().(*dagiAreaStats)
	}
	return st
}

type nodeAreaRelay struct {
	Relayed  int   `json:"relayed"`
	PassedOn int32 `json:"passedOn"`
}

// Only read a published pass. GetDagiAreaStats may force a rebuild, which
// belongs on the area page, never on a node detail request. The totals are
// measurements, not badges: nodeBadges.enabled false keeps them (#1852).
func (s *Server) nodeAreaRelay(pk, name string) (nodeAreaRelay, bool) {
	rc := s.store.recomputer(&s.store.recompDagiAreas)
	if rc == nil {
		return nodeAreaRelay{}, false
	}
	st, _ := rc.Load().(*dagiAreaStats)
	if st == nil || st.passedOn == nil || st.idx == nil || st.idx != s.dagiIndex() ||
		st.blacklistGen != s.cfg.BlacklistGeneration() || st.prefixGen != s.cfg.HiddenNamePrefixesGeneration() {
		return nodeAreaRelay{}, false
	}
	pk = strings.ToLower(pk)
	count, ok := st.relayTotals[pk]
	if !ok || s.hiddenIdentities().hidesIdentity(pk, name) {
		return nodeAreaRelay{}, false
	}
	return count, true
}

// handleAnalyticsDagiArea serves GET /api/analytics/dagi-area?<one of
// kommune|landsdel|dkregion|postnr>=<code>. Region, area and window params
// do not apply: the numbers cover the whole network, last 24 h.
func (s *Server) handleAnalyticsDagiArea(w http.ResponseWriter, r *http.Request) {
	idx := s.dagiIndex()
	if idx == nil || s.store == nil {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	q := r.URL.Query()
	asked := 0
	for _, p := range dagiParams {
		if q.Get(p) != "" {
			asked++
		}
	}
	if asked != 1 {
		writeError(w, http.StatusBadRequest, "one DAGI area param is required")
		return
	}
	d := parseDagiRequest(idx, q)
	if d.unknown != "" {
		writeError(w, http.StatusBadRequest, "unknown "+d.unknown)
		return
	}
	setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompDagiAreas)) // #492
	st := s.store.GetDagiAreaStats()
	if st == nil || st.idx != idx {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	for l, key := range d.sel {
		if key == "" {
			continue
		}
		if resp, ok := st.overview(DagiLayer(l), key); ok {
			if err := s.dropHiddenNow(r.Context(), &resp); err != nil {
				writeError(w, http.StatusInternalServerError, "identity names unavailable")
				return
			}
			if p := s.dagiPower(r.Context(), st); p != nil {
				resp.Power = p.forSlot(st.table.slotOf[l][key], resp.Row.Repeaters)
			}
			writeJSON(w, resp)
			return
		}
	}
	writeError(w, http.StatusNotFound, "unknown area")
}

// handleAnalyticsDagiAreas serves GET /api/analytics/dagi-areas?layer=
// <kommune|landsdel|region|postnummer> (#1002 M2): the comparison table,
// one layer per request (postnummer is the largest, 605 rows). A DAGI
// selection, region, area and window do not apply: every area of the
// layer, whole network, last 24 h.
func (s *Server) handleAnalyticsDagiAreas(w http.ResponseWriter, r *http.Request) {
	idx := s.dagiIndex()
	if idx == nil || s.store == nil {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	l, ok := parseDagiLayerName(r.URL.Query().Get("layer"))
	if !ok {
		writeError(w, http.StatusBadRequest, dagiLayerNameError)
		return
	}
	setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompDagiAreas)) // #492
	st := s.store.GetDagiAreaStats()
	if st == nil || st.idx != idx {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	writeJSON(w, st.comparison(l))
}
