package main

// #1036 M1 — links between DAGI areas: which regioner, landsdele and
// kommuner have a radio link between a relay in one and a relay in
// the other, and through which relays.
//
// The input is the server's neighbour graph (neighbor_graph.go), built from
// the in-memory store window: advert origin ↔ first hop and observer ↔
// last hop on flood observations. So an edge's Count is how often the two
// repeaters were heard hearing each other, mostly from adverts. It is NOT
// how many packets crossed the link; the page says so ("heard").
//
// Rules (every edge lands in exactly one AreaLinkTotals bucket, in this
// order, except a self-loop, which is no link and is in none):
//   - ambiguous: an end is an unresolved hop prefix (never guessed);
//   - withheld: an end is a hidden identity (#1023 M3's predicate);
//   - nonRepeater: an end is neither a repeater nor a room server seen
//     forwarding in this window. A room's own advert is not proof;
//   - belowMinHeard: heard fewer than MinHeard times;
//   - unpositioned: an end has no usable position (estimated positions are
//     not used: they come from these same links, so a link would confirm
//     itself);
//   - abroad: an end is in no DAGI kommune (abroad or at sea);
//   - doubtful: longer than MaxKm. Never counted; listed per layer so a
//     reader sees why a pair is missing and an owner sees a bad position;
//   - placed: everything else. These are the filtered edge set
//     (areaLinksSnapshot.edges), which #1036 M2 (single points of failure)
//     and #1037 read as they are.
//
// A placed link is one pair per layer whose areas differ at its two ends,
// so a Fyn–Sjælland link counts once at landsdel, once at region, once at
// kommune. Isolated areas have repeaters with placed links but none out of
// the area.
//
// Cost: one pass over the graph's edges and one map lookup per end in the
// node list and the DAGI membership snapshot (no point-in-polygon test),
// then per layer one pass over the placed links. Built once per graph
// rebuild (recomputeNeighborGraphCacheTick), pre-encoded per layer; a
// request writes the bytes, or with area= filters O(pairs). A request
// rebuilds only when the graph, the DAGI snapshot, the hidden-identity
// config or the hidden key set moved since the build (about 1 ms on the
// live graph); the check itself is O(1). Memory is
// bounded by the graph's edges.
//
// Config for later (AGENTS.md rule 8): MinHeard, MaxKm and TopN as server
// config dagi.links; the list length as a customizer display value.

import (
	"bytes"
	"encoding/json"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"
)

const (
	areaLinkMinHeard    = 5
	areaLinkMaxKm       = 120.0
	areaLinkTopN        = 5
	areaLinkDoubtfulMax = 50
	areaLinkRole        = "repeater"
)

// areaLinkOpts are the build's rules.
type areaLinkOpts struct {
	MinHeard    int
	MaxKm       float64
	TopN        int // top links per pair
	DoubtfulMax int // doubtful links listed per layer (all are counted)
}

func defaultAreaLinkOpts() areaLinkOpts {
	return areaLinkOpts{MinHeard: areaLinkMinHeard, MaxKm: areaLinkMaxKm, TopN: areaLinkTopN, DoubtfulMax: areaLinkDoubtfulMax}
}

// areaLinkLayers are the layers links are built for, coarse to fine.
var areaLinkLayers = [...]DagiLayer{DagiRegion, DagiLandsdel, DagiKommune}

const areaLinkLayerError = "layer must be region, landsdel or kommune"

// AreaLinksResponse is GET /api/analytics/dagi-links.
type AreaLinksResponse struct {
	Layer   string        `json:"layer"`
	Area    *DagiArea     `json:"area,omitempty"` // with area=
	BuiltAt string        `json:"builtAt"`        // when the graph was built
	Hours   int           `json:"hours"`          // the store window; 0 = unlimited
	Rules   AreaLinkRules `json:"rules"`
	// Totals covers the whole network, with or without area=.
	Totals AreaLinkTotals `json:"totals"`
	// Within and Crossing are the placed links inside one area and between
	// two areas of the layer (with area=: inside it, and out of it).
	Within   int                `json:"within"`
	Crossing int                `json:"crossing"`
	Pairs    []AreaLinkPair     `json:"pairs"`    // by links, then heard, then codes
	Isolated []AreaLinkIsolated `json:"isolated"` // by repeaters, then code
	// Doubtful are links over maxKm between two areas of the layer: never
	// counted, at most DoubtfulMax listed, by heard. DoubtfulCrossing is
	// how many there are.
	Doubtful         []AreaLinkEdge `json:"doubtful"`
	DoubtfulCrossing int            `json:"doubtfulCrossing"`
	// Traffic (#1036 M3, dagi_traffic.go) is what the last traffic walk
	// counted; null before the first one.
	Traffic *AreaTrafficTotals `json:"traffic"`
}

// AreaLinkRules are the rules the links were filtered by.
type AreaLinkRules struct {
	MinHeard int      `json:"minHeard"`
	MaxKm    float64  `json:"maxKm"`
	Roles    []string `json:"roles"`
}

// AreaLinkTotals counts every edge of the graph in exactly one bucket; a
// self-loop is in none.
type AreaLinkTotals struct {
	Links         int `json:"links"`
	Placed        int `json:"placed"`
	Ambiguous     int `json:"ambiguous"`
	Withheld      int `json:"withheld"`
	NonRepeater   int `json:"nonRepeater"`
	BelowMinHeard int `json:"belowMinHeard"`
	Unpositioned  int `json:"unpositioned"`
	Abroad        int `json:"abroad"`
	Doubtful      int `json:"doubtful"`
}

// AreaLinkPair is the placed links between two areas; A's code < B's.
type AreaLinkPair struct {
	Rooms     int      `json:"rooms,omitempty"`
	A         DagiArea `json:"a"`
	B         DagiArea `json:"b"`
	Links     int      `json:"links"`
	Heard     int      `json:"heard"`
	Repeaters int      `json:"repeaters"` // distinct repeaters on the pair's links
	// Busiest is the repeater with the largest sum of heard over the pair's
	// links (ties: the lower key), and TopShare that sum's share of Heard
	// (0..1, 3 decimals).
	Busiest  *AreaLinkNode  `json:"busiest"`
	TopShare float64        `json:"topShare"`
	Top      []AreaLinkEdge `json:"top"` // at most TopN, by heard; From in A
	// Traffic (#1036 M3) is the packets that crossed between A and B; null
	// before the first traffic walk. A pair with traffic and no counted
	// link has Links 0, Busiest null and no Top.
	Traffic *AreaTraffic `json:"traffic"`
}

// AreaLinkEdge is one link; Km has one decimal.
type AreaLinkEdge struct {
	From  AreaLinkNode `json:"from"`
	To    AreaLinkNode `json:"to"`
	Heard int          `json:"heard"`
	Km    float64      `json:"km"`
}

// AreaLinkNode is a relay and its area at the response's layer.
type AreaLinkNode struct {
	Room   bool     `json:"room,omitempty"`
	Pubkey string   `json:"pubkey"`
	Name   string   `json:"name"`
	Area   DagiArea `json:"area"`
}

// AreaLinkIsolated is an area with placed links, none of them out of it.
type AreaLinkIsolated struct {
	Rooms     int      `json:"rooms,omitempty"`
	Area      DagiArea `json:"area"`
	Repeaters int      `json:"repeaters"`
}

// areaLink is one link of the filtered edge set: both ends placed
// repeaters, A < B (lowercase pubkeys), with their feature index per layer.
// In the cuts' network an end may be abroad: index -1 in every layer (#1813).
type areaLink struct {
	A, B  string
	Heard int
	Km    float64
	At    [2][dagiLayerCount]int32
}

// areaLinkInput is what a build reads; nothing else.
type areaLinkInput struct {
	edges   []*NeighborEdge
	nodes   []nodeInfo
	dagi    *dagiMembershipSnapshot
	hidden  func(pubkey, name string) bool // nil: nothing hidden
	hours   int
	builtAt time.Time
	traffic *areaTrafficSnapshot // #1036 M3; nil before the first walk
	// cutsPending: the graph or the traffic walk does not cover the whole
	// store yet, so no cut is reported (#1813).
	cutsPending bool
}

// areaLinksSnapshot is one build; never changed after.
type areaLinksSnapshot struct {
	graph *NeighborGraph
	dagi  *dagiMembershipSnapshot
	gen   visibilityGen
	// keyEpoch is the hidden-identity snapshot's key epoch the build hid
	// by (0: nothing hidden). It moves only when the hidden key set does.
	keyEpoch uint64
	// traffic is the traffic walk merged into the pairs (#1036 M3).
	traffic *areaTrafficSnapshot
	// edges is the filtered edge set, sorted by (A, B).
	edges  []areaLink
	layers [dagiLayerCount]areaLinksLayer // region, landsdel, kommune
	// cutGraph is the cut structure over edges (#1036 M2, dagi_cuts.go).
	cutGraph *areaCutGraph
	// graphAt is when graph was built, the builtAt the answers say: the
	// Depend on it badge's age (#2111).
	graphAt time.Time
}

type areaLinksLayer struct {
	resp     AreaLinksResponse
	json     []byte
	within   map[string]int   // placed links inside an area, by code
	doubtful []AreaLinkEdge   // every crossing doubtful link, by heard
	cuts     AreaCutsResponse // #1036 M2
	cutsJSON []byte
}

type areaRelay struct {
	name string
	room bool
}
type areaRelays map[string]areaRelay

// Each build reads names and roles together from one immutable node list.
// These pointers live only during the build.
func dagiNodesByKey(nodes []nodeInfo) map[string]*nodeInfo {
	byKey := make(map[string]*nodeInfo, len(nodes))
	for i := range nodes {
		byKey[strings.ToLower(nodes[i].PublicKey)] = &nodes[i]
	}
	return byKey
}

func areaRoomRole(role string) bool {
	return strings.EqualFold(role, "room") || strings.EqualFold(role, "room_server")
}

// M1 and the route supplements in M2 share the role gate. Use the
// current node list as well as the walk, so a role change fails closed.
func (in areaLinkInput) eligible(pk string, n *nodeInfo) bool {
	return n != nil && (strings.EqualFold(n.Role, areaLinkRole) ||
		(areaRoomRole(n.Role) && in.traffic != nil && in.traffic.rooms[pk]))
}
func (names areaRelays) add(pk string, n *nodeInfo) {
	names[pk] = areaRelay{name: n.Name, room: areaRoomRole(n.Role)}
}

// filterAreaLinks applies the rules to every edge: the placed links (sorted),
// the doubtful ones, the totals and the names of the nodes on either.
func filterAreaLinks(in areaLinkInput, opt areaLinkOpts) (placed, doubtful, abroad []areaLink, tot AreaLinkTotals, names areaRelays) {
	byKey := dagiNodesByKey(in.nodes)
	names = areaRelays{}
	ambiguous := func(k string) bool { return k == "" || strings.HasPrefix(k, "prefix:") }
	for _, e := range in.edges {
		a, b := strings.ToLower(e.NodeA), strings.ToLower(e.NodeB)
		if a == b && !ambiguous(a) {
			continue // ends that differ only in case: one repeater, no link
		}
		tot.Links++
		if e.Ambiguous || ambiguous(a) || ambiguous(b) {
			tot.Ambiguous++
			continue
		}
		na, nb := byKey[a], byKey[b]
		if in.hidden != nil && (in.hidden(a, nameOfNode(na)) || in.hidden(b, nameOfNode(nb))) {
			tot.Withheld++
			continue
		}
		if !in.eligible(a, na) || !in.eligible(b, nb) {
			tot.NonRepeater++
			continue
		}
		if e.Count < opt.MinHeard {
			tot.BelowMinHeard++
			continue
		}
		pa, okA := in.dagi.nodes[na.PublicKey]
		pb, okB := in.dagi.nodes[nb.PublicKey]
		if !okA || !okB {
			tot.Unpositioned++
			continue
		}
		if !placedEverywhere(pa.at) || !placedEverywhere(pb.at) {
			tot.Abroad++
			if l := newAreaLink(a, b, e.Count, pa, pb); l.Km <= opt.MaxKm {
				names.add(a, na)
				names.add(b, nb)
				abroad = append(abroad, l)
			}
			continue
		}
		l := newAreaLink(a, b, e.Count, pa, pb)
		names.add(a, na)
		names.add(b, nb)
		if l.Km > opt.MaxKm {
			tot.Doubtful++
			doubtful = append(doubtful, l)
			continue
		}
		tot.Placed++
		placed = append(placed, l)
	}
	sort.Slice(placed, func(i, j int) bool { return lessLink(placed[i], placed[j]) })
	sort.Slice(doubtful, func(i, j int) bool {
		if doubtful[i].Heard != doubtful[j].Heard {
			return doubtful[i].Heard > doubtful[j].Heard
		}
		return lessLink(doubtful[i], doubtful[j])
	})
	return placed, doubtful, abroad, tot, names
}

// newAreaLink is the link between repeaters a and b (lower case, any order)
// at pa and pb. An end that is not in an area of every layer is in none.
func newAreaLink(a, b string, heard int, pa, pb dagiNodePlace) areaLink {
	if a > b {
		a, b, pa, pb = b, a, pb, pa
	}
	at := [2][dagiLayerCount]int32{pa.at, pb.at}
	for i := range at {
		if !placedEverywhere(at[i]) {
			for l := range at[i] {
				at[i][l] = -1
			}
		}
	}
	return areaLink{A: a, B: b, Heard: heard, Km: haversineKm(pa.lat, pa.lon, pb.lat, pb.lon), At: at}
}

func lessLink(x, y areaLink) bool {
	if x.A != y.A {
		return x.A < y.A
	}
	return x.B < y.B
}

func nameOfNode(n *nodeInfo) string {
	if n == nil {
		return ""
	}
	return n.Name
}

// placedEverywhere reports whether a node is in a feature of every links layer.
func placedEverywhere(at [dagiLayerCount]int32) bool {
	for _, l := range areaLinkLayers {
		if at[l] < 0 {
			return false
		}
	}
	return true
}

// buildAreaLinks is one build: the filter, then every layer's answer.
func buildAreaLinks(in areaLinkInput, opt areaLinkOpts) *areaLinksSnapshot {
	placed, doubtful, abroad, tot, names := filterAreaLinks(in, opt)
	snap := &areaLinksSnapshot{dagi: in.dagi, edges: placed, traffic: in.traffic}
	builtAt := in.builtAt
	if builtAt.IsZero() {
		builtAt = time.Now()
	}
	snap.graphAt = builtAt
	base := AreaLinksResponse{
		BuiltAt: builtAt.UTC().Format(time.RFC3339),
		Hours:   in.hours,
		Rules:   AreaLinkRules{MinHeard: opt.MinHeard, MaxKm: opt.MaxKm, Roles: []string{areaLinkRole, "room"}},
		Totals:  tot,
	}
	var cutLinks []areaLink // none while pending: no cut, no network
	fromRoutes := 0
	if !in.cutsPending {
		cutLinks, fromRoutes = addRouteLinks(append(abroad, placed...), in, opt, names)
	}
	cuts, cutGraph := buildAreaCuts(in.dagi.idx, cutLinks, names)
	snap.cutGraph = cutGraph
	tm := newAreaTrafficMerge(in)
	for _, l := range areaLinkLayers {
		ll := buildAreaLinksLayer(in.dagi.idx, l, placed, doubtful, names, base, opt)
		tm.merge(&ll.resp, l)
		ll.json = encodeJSONBytes(ll.resp)
		c := cuts[l]
		c.BuiltAt, c.Hours, c.Totals = base.BuiltAt, base.Hours, base.Totals
		c.RouteLinks, c.Pending = fromRoutes, in.cutsPending
		c.Rules = AreaCutRules{AreaLinkRules: base.Rules, MinCutOff: areaCutMinCutOff}
		ll.cuts, ll.cutsJSON = c, encodeJSONBytes(c)
		snap.layers[l] = ll
	}
	return snap
}

type areaPairAcc struct {
	a, b       int32 // feature indices, a's code < b's code
	links      int
	heard      int
	byRepeater map[string]int
	edgeIdx    []int // indices into placed
}

func buildAreaLinksLayer(idx *dagiIndex, l DagiLayer, placed, doubtful []areaLink, names areaRelays, base AreaLinksResponse, opt areaLinkOpts) areaLinksLayer {
	feats := idx.layers[l].features
	resp := base
	resp.Layer = l.String()
	ll := areaLinksLayer{within: map[string]int{}}
	pairs := map[[2]int32]*areaPairAcc{}
	repeaters := map[int32]map[string]struct{}{}
	out := map[int32]bool{} // areas with a crossing link
	addRepeater := func(f int32, pk string) {
		set := repeaters[f]
		if set == nil {
			set = map[string]struct{}{}
			repeaters[f] = set
		}
		set[pk] = struct{}{}
	}
	for i, e := range placed {
		fa, fb := e.At[0][l], e.At[1][l]
		addRepeater(fa, e.A)
		addRepeater(fb, e.B)
		if fa == fb {
			resp.Within++
			ll.within[feats[fa].area.Code]++
			continue
		}
		resp.Crossing++
		out[fa], out[fb] = true, true
		if feats[fa].area.Code > feats[fb].area.Code {
			fa, fb = fb, fa
		}
		p := pairs[[2]int32{fa, fb}]
		if p == nil {
			p = &areaPairAcc{a: fa, b: fb, byRepeater: map[string]int{}}
			pairs[[2]int32{fa, fb}] = p
		}
		p.links++
		p.heard += e.Heard
		p.byRepeater[e.A] += e.Heard
		p.byRepeater[e.B] += e.Heard
		p.edgeIdx = append(p.edgeIdx, i)
	}

	resp.Pairs = make([]AreaLinkPair, 0, len(pairs))
	for _, p := range pairs {
		resp.Pairs = append(resp.Pairs, p.pair(feats, l, placed, names, opt.TopN))
	}
	sortAreaLinkPairs(resp.Pairs)

	resp.Isolated = []AreaLinkIsolated{}
	for f, set := range repeaters {
		if !out[f] {
			var rooms int
			for pk := range set {
				if names[pk].room {
					rooms++
				}
			}
			resp.Isolated = append(resp.Isolated, AreaLinkIsolated{Area: feats[f].area, Repeaters: len(set) - rooms, Rooms: rooms})
		}
	}
	sort.Slice(resp.Isolated, func(i, j int) bool {
		x, y := resp.Isolated[i], resp.Isolated[j]
		if x.Repeaters != y.Repeaters {
			return x.Repeaters > y.Repeaters
		}
		return x.Area.Code < y.Area.Code
	})

	ll.doubtful = []AreaLinkEdge{}
	for _, e := range doubtful {
		fa, fb := e.At[0][l], e.At[1][l]
		if fa == fb {
			continue
		}
		from, to := 0, 1
		if feats[fa].area.Code > feats[fb].area.Code {
			from, to = 1, 0
		}
		ll.doubtful = append(ll.doubtful, areaLinkJSON(e, from, to, feats, l, names))
	}
	resp.DoubtfulCrossing = len(ll.doubtful)
	resp.Doubtful = capEdges(ll.doubtful, opt.DoubtfulMax)
	ll.resp = resp
	return ll
}

// sortAreaLinkPairs orders pairs by links, then heard, then packets
// (#1036 M3: a pair with traffic and no link comes after the linked ones),
// then codes.
func sortAreaLinkPairs(pairs []AreaLinkPair) {
	sort.Slice(pairs, func(i, j int) bool {
		x, y := pairs[i], pairs[j]
		if x.Links != y.Links {
			return x.Links > y.Links
		}
		if x.Heard != y.Heard {
			return x.Heard > y.Heard
		}
		if px, py := trafficPackets(x.Traffic), trafficPackets(y.Traffic); px != py {
			return px > py
		}
		if x.A.Code != y.A.Code {
			return x.A.Code < y.A.Code
		}
		return x.B.Code < y.B.Code
	})
}

func (p *areaPairAcc) pair(feats []dagiFeature, l DagiLayer, placed []areaLink, names areaRelays, topN int) AreaLinkPair {
	out := AreaLinkPair{A: feats[p.a].area, B: feats[p.b].area, Links: p.links, Heard: p.heard, Repeaters: len(p.byRepeater)}
	busiest, most := "", -1
	for pk, h := range p.byRepeater {
		if names[pk].room {
			out.Rooms++
			out.Repeaters--
		}
		if h > most || (h == most && pk < busiest) {
			busiest, most = pk, h
		}
	}
	idx := append([]int(nil), p.edgeIdx...)
	sort.Slice(idx, func(i, j int) bool {
		x, y := placed[idx[i]], placed[idx[j]]
		if x.Heard != y.Heard {
			return x.Heard > y.Heard
		}
		return lessLink(x, y)
	})
	out.Top = make([]AreaLinkEdge, 0, min(len(idx), topN))
	for _, i := range idx {
		if len(out.Top) == topN {
			break
		}
		e := placed[i]
		from, to := 0, 1
		if e.At[0][l] != p.a {
			from, to = 1, 0
		}
		out.Top = append(out.Top, areaLinkJSON(e, from, to, feats, l, names))
	}
	if busiest != "" {
		f := p.a
		for _, i := range idx {
			if e := placed[i]; e.A == busiest {
				f = e.At[0][l]
				break
			} else if e.B == busiest {
				f = e.At[1][l]
				break
			}
		}
		out.Busiest = &AreaLinkNode{Pubkey: busiest, Name: names[busiest].name, Room: names[busiest].room, Area: feats[f].area}
		if p.heard > 0 {
			out.TopShare = math.Round(float64(most)/float64(p.heard)*1000) / 1000
		}
	}
	return out
}

// areaLinkJSON is e as a JSON link from end `from` to end `to`.
func areaLinkJSON(e areaLink, from, to int, feats []dagiFeature, l DagiLayer, names areaRelays) AreaLinkEdge {
	keys := [2]string{e.A, e.B}
	node := func(end int) AreaLinkNode {
		return AreaLinkNode{Pubkey: keys[end], Name: names[keys[end]].name, Room: names[keys[end]].room, Area: feats[e.At[end][l]].area}
	}
	return AreaLinkEdge{From: node(from), To: node(to), Heard: e.Heard, Km: math.Round(e.Km*10) / 10}
}

func capEdges(list []AreaLinkEdge, n int) []AreaLinkEdge {
	if len(list) > n {
		return list[:n:n]
	}
	return list
}

// encodeJSONBytes is v as writeJSON would write it; v is one of the named
// response structs of this file and dagi_cuts.go.
func encodeJSONBytes(v any) []byte {
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(v); err != nil {
		return nil // every field is a plain value: cannot fail
	}
	return buf.Bytes()
}

// forArea is the layer's answer kept to what touches the area with code.
func (s *areaLinksSnapshot) forArea(l DagiLayer, area DagiArea, opt areaLinkOpts) AreaLinksResponse {
	ll := &s.layers[l]
	resp := ll.resp
	resp.Area = &area
	resp.Within = ll.within[area.Code]
	resp.Crossing = 0
	resp.Pairs = []AreaLinkPair{}
	for _, p := range ll.resp.Pairs {
		if p.A.Code == area.Code || p.B.Code == area.Code {
			resp.Pairs = append(resp.Pairs, p)
			resp.Crossing += p.Links
		}
	}
	resp.Isolated = []AreaLinkIsolated{}
	for _, a := range ll.resp.Isolated {
		if a.Area.Code == area.Code {
			resp.Isolated = append(resp.Isolated, a)
		}
	}
	doubtful := []AreaLinkEdge{}
	for _, e := range ll.doubtful {
		if e.From.Area.Code == area.Code || e.To.Area.Code == area.Code {
			doubtful = append(doubtful, e)
		}
	}
	resp.DoubtfulCrossing = len(doubtful)
	resp.Doubtful = capEdges(doubtful, opt.DoubtfulMax)
	return resp
}

// hiddenKeyEpochOf is the key epoch of the snapshot p hides by; 0 when
// nothing is hidden.
func hiddenKeyEpochOf(p *hiddenPredicate) uint64 {
	if p == nil || p.snap == nil {
		return 0
	}
	return p.snap.keyEpoch
}

// areaLinks is the current build, rebuilt first when the graph, the DAGI
// snapshot, the hidden-identity config, the hidden key set or the traffic
// walk (#1036 M3, which rebuilds the links itself) moved since;
// nil with DAGI off. A node renamed to a hidden prefix moves the DAGI
// snapshot (its fingerprint holds names and roles), so the check is O(1). A
// request can build (about 1 ms on the live graph) when the node snapshot
// moved after the graph tick; two such requests at once may both build,
// and the last one stored wins (no single flight: the result is the same).
func (s *Server) areaLinks() *areaLinksSnapshot {
	if s.store == nil {
		return nil
	}
	dagi := s.store.dagiSnapshot()
	if dagi == nil {
		return nil
	}
	g := s.getNeighborGraph()
	gen := currentVisibilityGen(s.cfg) // before the rule is read: a racing change forces one more build
	hidden := s.hiddenIdentities()
	epoch := hiddenKeyEpochOf(hidden)
	traffic := s.areaTrafficSnap.Load()
	if snap := s.areaLinksSnap.Load(); snap != nil && snap.graph == g && snap.dagi == dagi && snap.gen == gen && snap.keyEpoch == epoch && snap.traffic == traffic {
		return snap
	}
	nodes, _ := s.store.getCachedNodesAndPM()
	in := areaLinkInput{edges: g.AllEdges(), nodes: nodes, dagi: dagi, hours: int(s.store.retentionHours), traffic: traffic}
	if hidden != nil {
		in.hidden = hidden.hidesIdentity
	}
	g.mu.RLock()
	in.builtAt = g.builtAt
	in.cutsPending = g.partial || traffic == nil
	g.mu.RUnlock()
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	snap.graph, snap.gen, snap.keyEpoch = g, gen, epoch
	s.areaLinksSnap.Store(snap)
	return snap
}

// handleAnalyticsDagiLinks serves GET /api/analytics/dagi-links?layer=
// <region|landsdel|kommune> (default landsdel) [&area=<code of the layer>].
func (s *Server) handleAnalyticsDagiLinks(w http.ResponseWriter, r *http.Request) {
	l, area, snap, ok := s.areaLinksRequest(w, r)
	if !ok {
		return
	}
	if area.Code == "" {
		writeJSONBytes(w, snap.layers[l].json)
		return
	}
	writeJSON(w, snap.forArea(l, area, defaultAreaLinkOpts()))
}

// areaLinksRequest reads ?layer= (default landsdel) and &area= of the links
// and cuts endpoints and the current build; ok false when it answered with
// 404 (DAGI off) or 400 (another layer, an unknown area).
func (s *Server) areaLinksRequest(w http.ResponseWriter, r *http.Request) (l DagiLayer, area DagiArea, snap *areaLinksSnapshot, ok bool) {
	idx := s.dagiIndex()
	if idx == nil || s.store == nil {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	q := r.URL.Query()
	name := q.Get("layer")
	if name == "" {
		name = DagiLandsdel.String()
	}
	l, known := parseDagiLayerName(name)
	if !known || l == DagiPostnummer {
		writeError(w, http.StatusBadRequest, areaLinkLayerError)
		return
	}
	if code := q.Get("area"); code != "" {
		fi, found := idx.layers[l].byCode[code]
		if !found {
			writeError(w, http.StatusBadRequest, "unknown area")
			return
		}
		area = idx.layers[l].features[fi].area
	}
	snap = s.areaLinks()
	if snap == nil || snap.dagi.idx != idx {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	return l, area, snap, true
}
