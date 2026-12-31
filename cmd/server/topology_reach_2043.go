package main

// Issue #2043: the Analytics page asks /api/analytics/topology for the
// per-observer reach rings only as far as it shows them.
//
// perObserverReach lists, for every observer, every hop prefix it heard at
// each distance: on a mesh with thousands of nodes and tens of observers it
// was ~87 % of a 9–12 MB answer, while the page draws the first
// topologyReachRingNodes nodes of a ring (the most heard ones; rings are
// sorted by count) and the ring's size. Every ring gets nodeCount, its full
// size. The public answer stays whole; ?reach=shown, which the page sends,
// cuts each ring's nodes to those it draws (#2049 review F4).

// topologyReachRingNodes is how many nodes of a reach ring the short form
// carries: what renderPerObserverReach (public/analytics.js) shows.
// A display limit: to be exposed in the customizer later (AGENTS.md rule 8).
const topologyReachRingNodes = 8

// topologyReachRing is one ring of the answer: its distance, its nodes
// (the store's entries, not copied) and how many nodes it has in all.
type topologyReachRing struct {
	Hops      int          `json:"hops"`
	Nodes     []jsonObject `json:"nodes"`
	NodeCount int          `json:"nodeCount"`
}

// topologyObserverReach is one observer's entry of perObserverReach.
type topologyObserverReach struct {
	ObserverName string              `json:"observer_name"`
	Rings        []topologyReachRing `json:"rings"`
}

// topologyReachView returns data with perObserverReach rebuilt as typed
// entries: every ring gets nodeCount, and with shown set its nodes are cut
// to topologyReachRingNodes. data is the store's shared result (or the
// privacy filter's copy of it) and is never modified: the top level is
// copied (the store's result is untyped, so the copy is too), the node
// entries are shared. A perObserverReach of an unexpected shape is
// returned whole and unchanged, without nodeCount (the page then counts
// nodes itself). O(observers × rings) plus the kept nodes.
func topologyReachView(data jsonObject, shown bool) jsonObject {
	reach, ok := data["perObserverReach"].(jsonObject)
	if !ok {
		return data
	}
	view := make(map[string]topologyObserverReach, len(reach))
	for id, ov := range reach {
		obs, ok := topologyReachObserver(ov, shown)
		if !ok {
			return data
		}
		view[id] = obs
	}
	cp := make(jsonObject, len(data))
	for k, v := range data {
		cp[k] = v
	}
	cp["perObserverReach"] = view
	return cp
}

// topologyReachObserver reads one store entry of perObserverReach; false
// when it is not of the shape the store builds.
func topologyReachObserver(ov interface{}, shown bool) (topologyObserverReach, bool) {
	obs, ok := ov.(jsonObject)
	if !ok {
		return topologyObserverReach{}, false
	}
	name, ok := obs["observer_name"].(string)
	if !ok {
		return topologyObserverReach{}, false
	}
	rings, _, ok := topologyEntries(obs["rings"])
	if !ok {
		return topologyObserverReach{}, false
	}
	out := topologyObserverReach{ObserverName: name, Rings: make([]topologyReachRing, 0, len(rings))}
	for _, ring := range rings {
		hops, ok := reachHops(ring["hops"])
		if !ok {
			return topologyObserverReach{}, false
		}
		nodes, _, ok := topologyEntries(ring["nodes"])
		if !ok {
			return topologyObserverReach{}, false
		}
		kept := nodes
		if shown && len(kept) > topologyReachRingNodes {
			kept = kept[:topologyReachRingNodes:topologyReachRingNodes]
		}
		if kept == nil {
			kept = []jsonObject{}
		}
		out.Rings = append(out.Rings, topologyReachRing{Hops: hops, Nodes: kept, NodeCount: len(nodes)})
	}
	return out, true
}

// reachHops reads a ring's distance from the store's result (int) or a decoded
// one (float64).
func reachHops(v interface{}) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case float64:
		if n == float64(int(n)) {
			return int(n), true
		}
	}
	return 0, false
}
