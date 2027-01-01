package main

// Hidden identities in aggregate and analytics views (#1023 M3).
//
// M1 stopped serving a hidden identity's own packets and M2 its key as a
// hop in the packets that stay. M3 applies the same rule (M1's
// hiddenPredicate: the hiddenPK snapshot plus the live config's blacklists
// and hidden-name prefixes) to the aggregate and analytics endpoints and
// node-page sections that name, key or position an identity:
//
//   - a hop through a hidden node is shown as its raw hop prefix, like a hop
//     that resolves to no node (node paths, hash-size top hops), and path
//     inspect never picks it;
//   - a hidden node is left out of node lists (neighbours, the neighbour
//     graph, topology, distance, hash sizes, hash collisions, hop depth,
//     scope stats, fleet clock skew, GPS sanity, observer neighbours, the
//     ping-score leaderboards) and a ping-score record does not name it;
//   - a hidden node's own node-page sections answer 404 like its detail.
//
// Counts and histograms keep their meaning over all traffic, as the packet
// counts do (owner decision 3) and Route Patterns do (#410). A count of
// identities is not traffic: hash sizes' distributionByRepeaters counts
// repeater nodes, so it leaves the hidden ones out like the node list it is
// built from (#2052).
//
// Results the store caches and shares (recomputer snapshots, TTL caches)
// are never written: they are filtered when served, copy-on-write, so a
// list is copied only when it holds a hidden node. That costs O(entries of
// the response), never O(packets), and hiding follows the identity's
// current state without invalidating a cache. (Filtering inside the cached
// passes would need the caches keyed by the hidden set, whose epoch also
// moves on every hidden advert, so the analytics would be recomputed far
// more often than the set of hidden keys changes; and the roles analytics
// reads the fleet clock-skew snapshot.) Results computed per request are
// filtered inside the loop that builds them.

import (
	"math"
	"strconv"
	"strings"
)

// hiddenIdentities is the predicate of a request's aggregate views: M1's
// row predicate (name-aware, so a cached result that still carries a
// hidden name is caught before the next rebuild), or nil when nothing can
// be hidden. A DB error (no store) fails closed to the configured rules.
func (s *Server) hiddenIdentities() *hiddenPredicate {
	p, err := s.hiddenRows()
	if err != nil {
		return &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: s.cfg, from: math.MinInt}
	}
	return p
}

// hidesNode applies hidesIdentity to a node of the prefix map.
func (p *hiddenPredicate) hidesNode(n *nodeInfo) bool {
	return p != nil && n != nil && p.hidesIdentity(n.PublicKey, n.Name)
}

// visibleOf returns list without the entries hidden reports: list itself
// when there are none, a new slice otherwise (list may be a shared cached
// result).
func visibleOf[T any](p *hiddenPredicate, list []T, hidden func(*hiddenPredicate, *T) bool) []T {
	if p == nil {
		return list
	}
	for i := range list {
		if hidden(p, &list[i]) {
			out := make([]T, i, len(list)-1)
			copy(out, list[:i])
			for j := i + 1; j < len(list); j++ {
				if !hidden(p, &list[j]) {
					out = append(out, list[j])
				}
			}
			return out
		}
	}
	return list
}

// redactPathHop returns a node-paths hop as an unresolved hop (its raw
// prefix, no key, name or position) when it names a hidden node.
func (p *hiddenPredicate) redactPathHop(h PathHopResp) (PathHopResp, bool) {
	pk, _ := h.Pubkey.(string)
	if p == nil || pk == "" || !p.hidesIdentity(pk, h.Name) {
		return h, false
	}
	return PathHopResp{Prefix: h.Prefix, Name: h.Prefix}, true
}

// jsonString reads a string field of a JSON-shaped object ("" otherwise).
func jsonString(m jsonObject, key string) string {
	v, _ := m[key].(string)
	return v
}

// withField returns a shallow copy of m with key set to v (m may be shared).
func withField(m jsonObject, key string, v interface{}) jsonObject {
	out := make(jsonObject, len(m)+1)
	for k, val := range m {
		out[k] = val
	}
	out[key] = v
	return out
}

// --- Fleet clock skew ---

func hidesClockSkew(p *hiddenPredicate, n **NodeClockSkew) bool {
	return *n != nil && p.hidesIdentity((*n).Pubkey, (*n).NodeName)
}

// --- Hop depth ---

func hidesHopDepthRepeater(p *hiddenPredicate, r *RepeaterUnscopedHopDepth) bool {
	return p.hidesIdentity(r.PublicKey, r.Name)
}

// visibleHopDepth returns resp without hidden repeaters in its per-repeater
// list; resp itself when there are none (it is cached and shared).
func visibleHopDepth(p *hiddenPredicate, resp *HopDepthAnalyticsResponse) *HopDepthAnalyticsResponse {
	if p == nil || resp == nil {
		return resp
	}
	kept := visibleOf(p, resp.UnscopedByRepeater, hidesHopDepthRepeater)
	if len(kept) == len(resp.UnscopedByRepeater) {
		return resp
	}
	cp := *resp
	cp.UnscopedByRepeater = kept
	return &cp
}

// --- Scope stats (built per request) ---

func hidesRepeaterRef(p *hiddenPredicate, r *RepeaterRef) bool {
	return p.hidesIdentity(r.PublicKey, r.Name)
}

func hidesScopeAdoptionNode(p *hiddenPredicate, n *nodeAreaScopeInput) bool {
	return p.hidesIdentity(n.PublicKey, n.Name)
}

// --- Distance ---

func hidesDistanceHop(p *hiddenPredicate, m *jsonObject) bool {
	return p.hidesIdentity(jsonString(*m, "fromPk"), jsonString(*m, "fromName")) ||
		p.hidesIdentity(jsonString(*m, "toPk"), jsonString(*m, "toName"))
}

func hidesDistancePath(p *hiddenPredicate, m *jsonObject) bool {
	hops, _ := (*m)["hops"].([]jsonObject)
	for i := range hops {
		if hidesDistanceHop(p, &hops[i]) {
			return true
		}
	}
	return false
}

// visibleDistance returns the distance analytics without the top hops and
// top paths that touch a hidden node; data itself when none does.
func visibleDistance(p *hiddenPredicate, data jsonObject) jsonObject {
	if p == nil || data == nil {
		return data
	}
	out := data
	for key, hidden := range map[string]func(*hiddenPredicate, *jsonObject) bool{"topHops": hidesDistanceHop, "topPaths": hidesDistancePath} {
		if list, ok := data[key].([]jsonObject); ok {
			if kept := visibleOf(p, list, hidden); len(kept) != len(list) {
				out = withField(out, key, kept)
			}
		}
	}
	return out
}

// --- Hash sizes ---

func hidesHashSizeNode(p *hiddenPredicate, m *jsonObject) bool {
	return p.hidesIdentity(jsonString(*m, "pubkey"), jsonString(*m, "name"))
}

// visibleHashSizes returns the hash-size analytics with hidden nodes left
// out of nodes, multiByteNodes, oneByteNodes, multiByteCapability and the
// distributionByRepeaters counts and unnamed in topHops (a top hop keeps its raw
// prefix and counts, like a hop that matches no node); data itself when
// nothing is hidden.
func visibleHashSizes(p *hiddenPredicate, data jsonObject) jsonObject {
	if p == nil || data == nil {
		return data
	}
	out := data
	if hops, ok := data["topHops"].([]jsonObject); ok {
		var cp []jsonObject
		for i := range hops {
			if !hidesHashSizeNode(p, &hops[i]) {
				continue
			}
			if cp == nil {
				cp = make([]jsonObject, len(hops))
				copy(cp, hops)
			}
			h := withField(hops[i], "pubkey", nil)
			h["name"] = nil
			cp[i] = h
		}
		if cp != nil {
			out = withField(out, "topHops", cp)
		}
	}
	if nodes, ok := data["multiByteNodes"].([]jsonObject); ok {
		if kept := visibleOf(p, nodes, hidesHashSizeNode); len(kept) != len(nodes) {
			out = withField(out, "multiByteNodes", kept)
		}
	}
	if nodes, ok := data["oneByteNodes"].([]OneByteNode); ok { // #1788: as multiByteNodes
		if kept := visibleOf(p, nodes, hidesOneByteNode); len(kept) != len(nodes) {
			out = withField(out, "oneByteNodes", kept)
		}
	}
	if nodes, ok := data["nodes"].([]HashSizeNode); ok {
		if kept := visibleOf(p, nodes, hidesHashSizeRow); len(kept) != len(nodes) {
			out = withField(out, "nodes", kept)
			if dr, ok := data["distributionByRepeaters"].(map[string]int); ok {
				out["distributionByRepeaters"] = visibleRepeaterCounts(p, dr, nodes)
			}
		}
	}
	// The capability list is also the ingestor's handoff snapshot, so it
	// is filtered here, never where it is computed.
	if caps, ok := data["multiByteCapability"].([]MultiByteCapEntry); ok {
		if kept := visibleOf(p, caps, hidesMultiByteCap); len(kept) != len(caps) {
			out = withField(out, "multiByteCapability", kept)
		}
	}
	return out
}

// visibleRepeaterCounts is distributionByRepeaters without the hidden
// repeaters (#2052). nodes holds one row per node that figure counts, with
// the same role and size, so the hidden repeater rows are taken off their
// size. The "0" key, which only exists when an unknown-size repeater does,
// goes when none of them is visible: the answer is then the one the store
// would give if the hidden nodes did not exist. dr is the shared cached map
// and is copied, never changed.
func visibleRepeaterCounts(p *hiddenPredicate, dr map[string]int, nodes []HashSizeNode) map[string]int {
	out := make(map[string]int, len(dr))
	for k, v := range dr {
		out[k] = v
	}
	for i := range nodes {
		if strings.Contains(strings.ToLower(nodes[i].Role), "repeater") && hidesHashSizeRow(p, &nodes[i]) {
			out[strconv.Itoa(nodes[i].HashSize)]--
		}
	}
	if out["0"] <= 0 {
		delete(out, "0")
	}
	return out
}

func hidesHashSizeRow(p *hiddenPredicate, n *HashSizeNode) bool {
	return p.hidesIdentity(n.Pubkey, n.Name)
}

func hidesOneByteNode(p *hiddenPredicate, n *OneByteNode) bool {
	return p.hidesIdentity(n.Pubkey, n.Name)
}

func hidesMultiByteCap(p *hiddenPredicate, e *MultiByteCapEntry) bool {
	return p.hidesIdentity(e.PublicKey, e.Name)
}

// --- Hash collisions ---

func hidesCollisionNode(p *hiddenPredicate, n *collisionNode) bool {
	return p.hidesIdentity(n.PublicKey, n.Name)
}

// visibleHashCollisions returns the collision analytics with hidden nodes
// left out of every node list: the inconsistent nodes, each collision (one
// left with fewer than two nodes is no longer a collision and is left out)
// and the 1- and 2-byte matrix cells. data itself when nothing is hidden;
// parts are copied only where something changes.
func visibleHashCollisions(p *hiddenPredicate, data jsonObject) jsonObject {
	if p == nil || data == nil {
		return data
	}
	out := data
	if inc, ok := data["inconsistent_nodes"].([]collisionNode); ok {
		if kept := visibleOf(p, inc, hidesCollisionNode); len(kept) != len(inc) {
			out = withField(out, "inconsistent_nodes", kept)
		}
	}
	bySize, ok := data["by_size"].(jsonObject)
	if !ok {
		return out
	}
	var sizes jsonObject
	for size, v := range bySize {
		sd, ok := v.(jsonObject)
		if !ok {
			continue
		}
		if nsd, changed := visibleCollisionSize(p, sd); changed {
			if sizes == nil {
				sizes = withField(bySize, size, nsd)
			} else {
				sizes[size] = nsd
			}
		}
	}
	if sizes != nil {
		out = withField(out, "by_size", sizes)
	}
	return out
}

// visibleCollisionSize filters one hash size's collisions and cells, and
// recounts the prefixes in use over the visible repeaters (#1587).
func visibleCollisionSize(p *hiddenPredicate, sd jsonObject) (jsonObject, bool) {
	out, changed, cellsChanged := sd, false, false
	set := func(key string, v interface{}) { // copy-on-write: sd is shared
		if !changed {
			out, changed = withField(sd, key, v), true
			return
		}
		out[key] = v
	}
	if list, ok := sd["collisions"].([]collisionEntry); ok {
		// #1786: a collision with a hidden member or neighbour is redone
		// over what is left (pairs, distances, label), and the list is
		// ordered again, so no number or position counts a hidden node.
		var hiddenNbrs map[string]struct{}
		if st, ok := sd["stats"].(collisionSizeStats); ok {
			hiddenNbrs = hiddenCollisionNbrs(p, st.nbrs)
		}
		var kept []collisionEntry
		for i, c := range list {
			nc, keep, changed := visibleCollisionEntry(p, c, hiddenNbrs)
			if !changed {
				if kept != nil {
					kept = append(kept, c)
				}
				continue
			}
			if kept == nil {
				kept = make([]collisionEntry, i, len(list))
				copy(kept, list[:i])
			}
			if keep {
				kept = append(kept, nc)
			}
		}
		if kept != nil {
			sortCollisions(kept)
			set("collisions", kept)
		}
	}
	if cells, ok := sd["one_byte_cells"].(map[string][]collisionNode); ok {
		var cp map[string][]collisionNode
		for hex, nodes := range cells {
			if kept := visibleOf(p, nodes, hidesCollisionNode); len(kept) != len(nodes) {
				if cp == nil {
					cp = make(map[string][]collisionNode, len(cells))
					for k, v := range cells {
						cp[k] = v
					}
				}
				cp[hex] = kept
			}
		}
		if cp != nil {
			set("one_byte_cells", cp)
			cellsChanged = true
		}
	}
	if cells, ok := sd["two_byte_cells"].(map[string]*twoByteCellInfo); ok {
		var cp map[string]*twoByteCellInfo
		for hex, cell := range cells {
			if ncell, cellChanged := visibleTwoByteCell(p, cell); cellChanged {
				if cp == nil {
					cp = make(map[string]*twoByteCellInfo, len(cells))
					for k, v := range cells {
						cp[k] = v
					}
				}
				cp[hex] = ncell
			}
		}
		if cp != nil {
			set("two_byte_cells", cp)
			cellsChanged = true
		}
	}
	if st, ok := sd["stats"].(collisionSizeStats); ok {
		if n, recount := visibleUniquePrefixes(p, st, out, cellsChanged); recount {
			st.setUniquePrefixes(n)
			set("stats", st)
		}
	}
	return out, changed
}

// visibleUniquePrefixes counts the prefixes the visible repeaters of one
// size use, as the matrix shows them: "Prefix space used" leaves hidden
// repeaters out like the cells, the list and the Prefix collisions card do
// (#1587). The other stats keep counting every node (decision 3 above).
// The 1- and 2-byte cells hold every repeater of their size, so their
// filtered cells give the count; the 3-byte size has no cells and keeps its
// repeaters in uncelled. recount is false when nothing of this size is
// hidden.
func visibleUniquePrefixes(p *hiddenPredicate, st collisionSizeStats, sd jsonObject, cellsChanged bool) (n int, recount bool) {
	if cells, ok := sd["one_byte_cells"].(map[string][]collisionNode); ok {
		if !cellsChanged {
			return 0, false
		}
		for _, ns := range cells {
			if len(ns) > 0 {
				n++
			}
		}
		return n, true
	}
	if cells, ok := sd["two_byte_cells"].(map[string]*twoByteCellInfo); ok {
		if !cellsChanged {
			return 0, false
		}
		for _, cell := range cells {
			if cell != nil {
				n += len(cell.TwoByteMap)
			}
		}
		return n, true
	}
	hidden := false
	for i := range st.uncelled {
		if hidesCollisionNode(p, &st.uncelled[i]) {
			hidden = true
			break
		}
	}
	if !hidden {
		return 0, false
	}
	// The prefix upper-cased into a fixed key, as computeHashCollisions
	// keys it (strings.ToUpper), without a string per repeater.
	seen := make(map[[6]byte]struct{}, len(st.uncelled))
	w := st.bytes * 2
	if w > 6 {
		w = 6
	}
	for i := range st.uncelled {
		cn := &st.uncelled[i]
		if len(cn.PublicKey) < st.bytes*2 || hidesCollisionNode(p, cn) {
			continue
		}
		var k [6]byte
		for j := 0; j < w; j++ {
			c := cn.PublicKey[j]
			if 'a' <= c && c <= 'z' {
				c -= 'a' - 'A'
			}
			k[j] = c
		}
		seen[k] = struct{}{}
	}
	return len(seen), true
}

// visibleTwoByteCell filters a 2-byte matrix cell and recounts its
// collisions over the visible nodes.
func visibleTwoByteCell(p *hiddenPredicate, cell *twoByteCellInfo) (*twoByteCellInfo, bool) {
	if cell == nil {
		return cell, false
	}
	group := visibleOf(p, cell.GroupNodes, hidesCollisionNode)
	if len(group) == len(cell.GroupNodes) {
		return cell, false
	}
	cp := &twoByteCellInfo{GroupNodes: group, TwoByteMap: make(map[string][]collisionNode, len(cell.TwoByteMap))}
	for k, ns := range cell.TwoByteMap {
		ns = visibleOf(p, ns, hidesCollisionNode)
		if len(ns) == 0 {
			continue
		}
		cp.TwoByteMap[k] = ns
		if len(ns) > 1 {
			cp.CollisionCount++
			if len(ns) > cp.MaxCollision {
				cp.MaxCollision = len(ns)
			}
		}
	}
	return cp, true
}

// --- GPS sanity (Tools → Suspicious GPS Positions) ---

func hidesSuspiciousGPSNode(p *hiddenPredicate, n *SuspiciousGPSNode) bool {
	return p.hidesIdentity(n.PublicKey, n.Name)
}

// visibleGPSSanity returns resp without hidden flagged nodes; resp itself
// when there are none (it is the handler's shared 30 s cache). The pass
// that builds it already leaves hidden nodes out of the positioned set,
// so they are neither flagged nor part of a visible node's cluster; this
// catches a node hidden after the cached pass ran.
func visibleGPSSanity(p *hiddenPredicate, resp *GPSSanityResponse) *GPSSanityResponse {
	if p == nil || resp == nil {
		return resp
	}
	kept := visibleOf(p, resp.Nodes, hidesSuspiciousGPSNode)
	if len(kept) == len(resp.Nodes) {
		return resp
	}
	cp := *resp
	cp.Nodes = kept
	return &cp
}

// --- Observer neighbours (observer page, Tools → Observer Neighbors) ---

func derefString(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func hidesObserverNeighbor(p *hiddenPredicate, n *ObserverNeighbor) bool {
	return p.hidesIdentity(n.Pubkey, derefString(n.Name))
}

func hidesAllObserverNeighborsEntry(p *hiddenPredicate, e *AllObserverNeighborsEntry) bool {
	return p.hidesIdentity(e.NeighborPubkey, derefString(e.NeighborName))
}

// --- Ping scores (Tools → Ping Scores) ---

func hidesPingLeaderboardEntry(p *hiddenPredicate, e *PingLeaderboardEntry) bool {
	return p.hidesIdentity(e.Pubkey, e.Name)
}

// hidesObserverRole is the observer-role rule: an observer stays public for
// a node hidden by the 🚫 prefix or the node blacklist (owner decision on
// #1023, 2026-12-03); only the observer blacklist removes it. One set
// lookup; false when no observer blacklist is configured.
func (p *hiddenPredicate) hidesObserverRole(id string) bool {
	return p != nil && p.cfg != nil && p.cfg.IsObserverBlacklisted(id)
}

// hidesPingObserverEntry: the observer board ranks stations in their
// observer role.
func hidesPingObserverEntry(p *hiddenPredicate, e *PingLeaderboardEntry) bool {
	return p.hidesObserverRole(e.Pubkey)
}

// visiblePingScore returns sc with an observer-blacklisted deepest or
// farthest station blanked; sc itself when neither is. The stations are the
// observers that heard the branch ("via …", "heard by …"), so they follow
// the observer-role rule, as the observer board in the same response does.
// The record keeps its numbers (hops, km, spread), which name no station.
func visiblePingScore(p *hiddenPredicate, sc *PingScore) (*PingScore, bool) {
	if sc == nil {
		return nil, false
	}
	deep := p.hidesObserverRole(sc.DeepestPubkey)
	far := p.hidesObserverRole(sc.FarthestPubkey)
	if !deep && !far {
		return sc, false
	}
	cp := *sc
	if deep {
		cp.DeepestPubkey, cp.DeepestName = "", ""
	}
	if far {
		cp.FarthestPubkey, cp.FarthestName = "", ""
	}
	return &cp, true
}

// visiblePingScores applies the rule to the shared ping-score snapshot,
// copy-on-write as its comment asks: hidden relays leave the relay board,
// observer-blacklisted observers the observer board (a hidden node keeps
// its observer role there), and an observer-blacklisted record station is
// blanked (a hidden node keeps that observer role too). snap itself is
// returned when nothing in it is hidden. The leaderboards are cut to ten
// when the snapshot is built, so a filtered one may show fewer rows. The
// sender leaderboard keys channel display names, which M1 does not treat
// as identities (channel messages stay served), so it is left as it is.
func visiblePingScores(p *hiddenPredicate, snap *PingScoresSnapshot) *PingScoresSnapshot {
	if p == nil || snap == nil {
		return snap
	}
	cp := *snap
	changed := false
	slot := func(dst **PingScore) {
		if v, ok := visiblePingScore(p, *dst); ok {
			*dst, changed = v, true
		}
	}
	for _, f := range []**PingScore{&cp.FarthestPing, &cp.MostHopsPing, &cp.WidestSpreadPing, &cp.FastestSpreadPing, &cp.MostEfficientPing} {
		slot(f)
	}
	if snap.ThisWeek != nil {
		week := *snap.ThisWeek
		before := changed
		changed = false
		for _, f := range []**PingScore{&week.FarthestPing, &week.MostHopsPing, &week.WidestSpreadPing, &week.FastestSpreadPing, &week.MostEfficientPing} {
			slot(f)
		}
		if changed {
			cp.ThisWeek = &week
		}
		changed = changed || before
	}
	relays := visibleOf(p, snap.RelayLeaderboard, hidesPingLeaderboardEntry)
	observers := visibleOf(p, snap.ObserverLeaderboard, hidesPingObserverEntry)
	if len(relays) != len(snap.RelayLeaderboard) || len(observers) != len(snap.ObserverLeaderboard) {
		cp.RelayLeaderboard, cp.ObserverLeaderboard, changed = relays, observers, true
	}
	if !changed {
		return snap
	}
	return &cp
}

// --- Wardriving (Analytics → Wardriving, #1648) ---

// hidesWardrivingObserver: "Coverage by Observer" lists stations in their
// observer role.
func hidesWardrivingObserver(p *hiddenPredicate, o *WardrivingObserverCoverage) bool {
	return p.hidesObserverRole(o.observerPubkey)
}

// hidesWardrivingObservation: one observer's reception of a sender's
// message names that observer.
func hidesWardrivingObservation(p *hiddenPredicate, o *WardrivingMessageObservation) bool {
	return p.hidesObserverRole(o.observerPubkey)
}
