package main

// Issue #2043: the default /api/analytics/topology answer carries the
// per-observer reach rings only as far as the Analytics page shows them.
//
// perObserverReach lists, for every observer, every hop prefix it heard at
// each distance: on a mesh with thousands of nodes and tens of observers it
// was ~87 % of a 9–12 MB answer, while the page draws the first
// topologyReachRingNodes nodes of a ring (the most heard ones; rings are
// sorted by count) and the ring's size. The default answer keeps every
// field, cuts each ring's nodes to those, and gives every ring nodeCount,
// its full size. ?reach=all returns every node, as before.

// topologyReachRingNodes is how many nodes of a reach ring the default
// answer carries: what renderPerObserverReach (public/analytics.js) shows.
// A display limit: to be exposed in the customizer later (AGENTS.md rule 8).
const topologyReachRingNodes = 8

// topologyReachRing is one ring of the answer: its distance, its nodes
// (the store's entries, not copied) and how many nodes it has in all.
type topologyReachRing struct {
	Hops      interface{}  `json:"hops"`
	Nodes     []jsonObject `json:"nodes"`
	NodeCount int          `json:"nodeCount"`
}

// topologyObserverReach is one observer's entry of perObserverReach.
type topologyObserverReach struct {
	ObserverName interface{}         `json:"observer_name"`
	Rings        []topologyReachRing `json:"rings"`
}

// topologyReachView returns data with perObserverReach rebuilt: every ring
// gets nodeCount, and unless all is set its nodes are cut to
// topologyReachRingNodes. data is the store's shared result (or the privacy
// filter's copy of it) and is never modified: the top level is copied, the
// node entries are shared. An observer entry of an unexpected shape is
// passed through unchanged (the privacy filter has already dropped what it
// cannot read). O(observers × rings) plus the kept nodes.
func topologyReachView(data jsonObject, all bool) jsonObject {
	reach, ok := data["perObserverReach"].(jsonObject)
	if !ok {
		return data
	}
	view := make(jsonObject, len(reach))
	for id, ov := range reach {
		obs, ok := ov.(jsonObject)
		if !ok {
			view[id] = ov
			continue
		}
		rings, _, ok := topologyEntries(obs["rings"])
		if !ok {
			view[id] = ov
			continue
		}
		out := topologyObserverReach{ObserverName: obs["observer_name"], Rings: make([]topologyReachRing, 0, len(rings))}
		for _, ring := range rings {
			nodes, _, ok := topologyEntries(ring["nodes"])
			if !ok {
				continue
			}
			kept := nodes
			if !all && len(kept) > topologyReachRingNodes {
				kept = kept[:topologyReachRingNodes:topologyReachRingNodes]
			}
			if kept == nil {
				kept = []jsonObject{}
			}
			out.Rings = append(out.Rings, topologyReachRing{Hops: ring["hops"], Nodes: kept, NodeCount: len(nodes)})
		}
		view[id] = out
	}
	cp := make(jsonObject, len(data))
	for k, v := range data {
		cp[k] = v
	}
	cp["perObserverReach"] = view
	return cp
}
