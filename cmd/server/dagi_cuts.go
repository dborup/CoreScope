package main

// #1036 M2 — single points of failure per DAGI area: for each area, the
// repeaters whose removal cuts 3 or more of the area's repeaters off the
// largest radio network, and the separate networks (Bornholm).
//
// The input is M1's filtered edge set (areaLinksSnapshot.edges: repeater ↔
// repeater, both placed in a kommune, heard ≥ MinHeard, ≤ MaxKm), as it is.
// The articulation structure is computeCutPieces (redundancy_score.go), the
// same Tarjan DFS ComputeRedundancyScores reads; it says which nodes each
// cut vertex separates, so #1037 (resilience per kommune) only adds power.
//
// Rules:
//   - The main network is the largest connected component (ties: the one
//     with the lowest key). Every other component is a separate network:
//     listed with its repeaters per area, never as a cut. A cut inside a
//     separate network is not reported: that network already has no
//     counted link to the main one.
//   - Removing a repeater of the main network splits it into pieces. The
//     largest piece stays (ties: the one with the lowest key); every other
//     piece is cut off. A repeater is listed under an area when it cuts off
//     at least MinCutOff of that area's repeaters. The repeater itself may
//     be in another area (the far end of a crossing).
//
// What it means, and what it does not (the page says so, plan §6): every
// counted link from those repeaters to the rest went through this one in
// the window. A link heard fewer than MinHeard times, longer than MaxKm, to
// a repeater without a position, abroad or hidden, or not heard at all
// (few observers there) may be the second path. It never says the repeater
// will fail. Hidden repeaters are not in the edge set at all: no name, no
// trace; the response carries M1's totals, withheld included, so the page
// can say links were left out.
//
// Cost: built with M1's links, once per graph rebuild, pre-encoded per
// layer. The DFS is O(V + E); counting what each cut cuts off is O(the
// nodes it cuts off) per cut with at least MinCutOff, so O(V × the cut
// depth): small on a mesh, quadratic only on a chain (measured in the
// PR). A request writes the bytes, or with area= filters O(areas + networks).
//
// Config for later (AGENTS.md rule 8): MinCutOff and the list cap with the M1 rules as
// server config dagi.links.

import (
	"net/http"
	"sort"
)

// areaCutMinCutOff is how many of an area's repeaters a cut must cut off
// to be listed under it (plan #1036 M2: "≥ 3 of this area's repeaters").
const areaCutMinCutOff = 3

// areaCutMaxPerArea is the most cuts listed under one area, the ones that
// cut off most of it first; cutsTotal counts them all. It bounds the answer
// on a chain-like network, where nearly every repeater is a cut.
const areaCutMaxPerArea = 20

// AreaCutsResponse is GET /api/analytics/dagi-links/cuts.
type AreaCutsResponse struct {
	Layer   string       `json:"layer"`
	Area    *DagiArea    `json:"area,omitempty"` // with area=
	BuiltAt string       `json:"builtAt"`        // when the graph was built
	Hours   int          `json:"hours"`          // the store window; 0 = unlimited
	Rules   AreaCutRules `json:"rules"`
	// Totals is M1's: every graph edge in one bucket. Only placed links
	// are in the network; the others (withheld, unpositioned, …) may hold
	// a second path.
	Totals AreaLinkTotals `json:"totals"`
	// Repeaters have at least one placed link; MainRepeaters of them are
	// in the largest network.
	Repeaters     int `json:"repeaters"`
	MainRepeaters int `json:"mainRepeaters"`
	// Areas with at least one cut, by their largest cutOffHere, then code;
	// with area=: that area's entry, cuts or not.
	Areas []AreaCuts `json:"areas"`
	// Networks are the components other than the largest, by repeaters
	// (ties: lowest key); with area=: those with a repeater in it.
	Networks []AreaNetwork `json:"networks"`
}

// AreaCutRules are M1's rules and the cut threshold.
type AreaCutRules struct {
	AreaLinkRules
	MinCutOff int `json:"minCutOff"`
}

// AreaCuts is one area's repeaters and the cuts listed under it.
type AreaCuts struct {
	Area      DagiArea  `json:"area"`
	Repeaters int       `json:"repeaters"` // the area's repeaters with a placed link
	Separate  int       `json:"separate"`  // of them, in a network other than the largest
	Cuts      []AreaCut `json:"cuts"`      // by cutOffHere, cutOff, pubkey; at most areaCutMaxPerArea
	CutsTotal int       `json:"cutsTotal"` // all of them, listed or not
}

// AreaCut is a repeater whose removal cuts repeaters off the largest network.
type AreaCut struct {
	Repeater   AreaLinkNode `json:"repeater"`
	CutOff     int          `json:"cutOff"`     // repeaters cut off, in all
	CutOffHere int          `json:"cutOffHere"` // of them in this area
	// Areas is what it cuts off per area of the layer, by count, then code.
	Areas []DagiAreaCount `json:"areas"`
	// Power is the repeater's power-cut class (#1037 M3), unknown when its
	// station is not shown; only on an area= answer with station details on.
	Power string `json:"power,omitempty"`
}

// AreaNetwork is a component other than the largest.
type AreaNetwork struct {
	Repeaters int             `json:"repeaters"`
	Areas     []DagiAreaCount `json:"areas"` // by count, then code
}

// DagiAreaCount is a count of repeaters in an area.
type DagiAreaCount struct {
	Area  DagiArea `json:"area"`
	Count int      `json:"count"`
}

// areaCutGraph is the cut structure of a build, kept for cutOffRepeaters
// (#1037) and the per-area counts an area= answer needs.
type areaCutGraph struct {
	cp   *cutPieces
	main int32 // the largest component; -1 when there is none
	// counts[l][code] is an area's {repeaters, separate}.
	counts [dagiLayerCount]map[string][2]int
	// at is each key's feature index per layer (by cp.keys' index).
	at [][dagiLayerCount]int32
}

// buildAreaCuts is every layer's cuts over the placed links (M1's filtered
// edge set). The answers lack the build fields (builtAt, hours, rules,
// totals), which buildAreaLinks sets.
func buildAreaCuts(idx *dagiIndex, placed []areaLink, names map[string]string) (out [dagiLayerCount]AreaCutsResponse, g *areaCutGraph) {
	pairs := make([][2]string, len(placed))
	for i, e := range placed {
		pairs[i] = [2]string{e.A, e.B}
	}
	keys, adj := newCutGraph(pairs)
	cp := computeCutPieces(keys, adj)
	at := make([][dagiLayerCount]int32, len(keys))
	for _, e := range placed {
		// M1 leaves out a self-loop (ends that differ only in case). Were
		// one here, newCutGraph would have left its repeater out.
		for end, k := range [2]string{e.A, e.B} {
			if i := sort.SearchStrings(keys, k); i < len(keys) && keys[i] == k {
				at[i] = e.At[end]
			}
		}
	}
	g = &areaCutGraph{cp: cp, main: cp.largestComp(), at: at}
	mainSize := 0
	if g.main >= 0 {
		mainSize = int(cp.compSize(g.main))
	}

	type layerAcc struct {
		feats    []dagiFeature
		repeater []int   // per feature
		separate []int   // per feature
		cnt      []int   // per feature, one cut at a time
		touched  []int32 // features with cnt > 0
		cuts     map[int32][]AreaCut
	}
	var acc [dagiLayerCount]*layerAcc
	for _, l := range areaLinkLayers {
		n := len(idx.layers[l].features)
		acc[l] = &layerAcc{feats: idx.layers[l].features, repeater: make([]int, n), separate: make([]int, n), cnt: make([]int, n), cuts: map[int32][]AreaCut{}}
	}
	for u := range keys {
		for _, l := range areaLinkLayers {
			f := at[u][l]
			acc[l].repeater[f]++
			if cp.comp[u] != g.main {
				acc[l].separate[f]++
			}
		}
	}

	// The cuts of the main network, in discovery order (deterministic).
	if g.main >= 0 {
		run := cp.comps[g.main]
		for _, u := range cp.order[run.start:run.end] {
			if cp.cutOffCount(u) < areaCutMinCutOff {
				continue
			}
			total := 0
			cp.cutOff(u, func(w int32) {
				total++
				for _, l := range areaLinkLayers {
					a, f := acc[l], at[w][l]
					if a.cnt[f] == 0 {
						a.touched = append(a.touched, f)
					}
					a.cnt[f]++
				}
			})
			for _, l := range areaLinkLayers {
				a := acc[l]
				areas := make([]DagiAreaCount, len(a.touched))
				for i, f := range a.touched {
					areas[i] = DagiAreaCount{Area: a.feats[f].area, Count: a.cnt[f]}
				}
				sortAreaCounts(areas)
				node := AreaLinkNode{Pubkey: keys[u], Name: names[keys[u]], Area: a.feats[at[u][l]].area}
				for _, f := range a.touched {
					if a.cnt[f] >= areaCutMinCutOff {
						a.cuts[f] = append(a.cuts[f], AreaCut{Repeater: node, CutOff: total, CutOffHere: a.cnt[f], Areas: areas})
					}
					a.cnt[f] = 0
				}
				a.touched = a.touched[:0]
			}
		}
	}

	// The separate networks, per layer.
	var networks [dagiLayerCount][]AreaNetwork
	for c, run := range cp.comps {
		if int32(c) == g.main {
			continue
		}
		for _, l := range areaLinkLayers {
			a := acc[l]
			for _, u := range cp.order[run.start:run.end] {
				f := at[u][l]
				if a.cnt[f] == 0 {
					a.touched = append(a.touched, f)
				}
				a.cnt[f]++
			}
			areas := make([]DagiAreaCount, len(a.touched))
			for i, f := range a.touched {
				areas[i] = DagiAreaCount{Area: a.feats[f].area, Count: a.cnt[f]}
				a.cnt[f] = 0
			}
			a.touched = a.touched[:0]
			sortAreaCounts(areas)
			networks[l] = append(networks[l], AreaNetwork{Repeaters: int(run.len()), Areas: areas})
		}
	}

	for _, l := range areaLinkLayers {
		a := acc[l]
		resp := AreaCutsResponse{Layer: l.String(), Repeaters: len(keys), MainRepeaters: mainSize, Areas: []AreaCuts{}, Networks: []AreaNetwork{}}
		g.counts[l] = map[string][2]int{}
		for f, n := range a.repeater {
			if n > 0 {
				g.counts[l][a.feats[f].area.Code] = [2]int{n, a.separate[f]}
			}
		}
		for f, cuts := range a.cuts {
			sort.Slice(cuts, func(i, j int) bool {
				x, y := cuts[i], cuts[j]
				if x.CutOffHere != y.CutOffHere {
					return x.CutOffHere > y.CutOffHere
				}
				if x.CutOff != y.CutOff {
					return x.CutOff > y.CutOff
				}
				return x.Repeater.Pubkey < y.Repeater.Pubkey
			})
			total := len(cuts)
			if total > areaCutMaxPerArea {
				// A copy, so the snapshot does not keep the dropped ones.
				cuts = append([]AreaCut(nil), cuts[:areaCutMaxPerArea]...)
			}
			resp.Areas = append(resp.Areas, AreaCuts{Area: a.feats[f].area, Repeaters: a.repeater[f], Separate: a.separate[f], Cuts: cuts, CutsTotal: total})
		}
		sort.Slice(resp.Areas, func(i, j int) bool {
			x, y := resp.Areas[i], resp.Areas[j]
			if x.Cuts[0].CutOffHere != y.Cuts[0].CutOffHere {
				return x.Cuts[0].CutOffHere > y.Cuts[0].CutOffHere
			}
			return x.Area.Code < y.Area.Code
		})
		// Components are numbered by their lowest key, so a stable sort by
		// size breaks ties by the lowest key.
		resp.Networks = append(resp.Networks, networks[l]...)
		sort.SliceStable(resp.Networks, func(i, j int) bool { return resp.Networks[i].Repeaters > resp.Networks[j].Repeaters })
		out[l] = resp
	}
	return out, g
}

func sortAreaCounts(list []DagiAreaCount) {
	sort.Slice(list, func(i, j int) bool {
		if list[i].Count != list[j].Count {
			return list[i].Count > list[j].Count
		}
		return list[i].Area.Code < list[j].Area.Code
	})
}

// cutOffRepeaters is the repeaters (lowercase keys, sorted) that removing
// the repeater with key pk cuts off the largest network; nil when it cuts
// nothing off, is in a separate network or has no placed link. For #1037.
func (s *areaLinksSnapshot) cutOffRepeaters(pk string) []string {
	g := s.cutGraph
	if g == nil {
		return nil
	}
	keys := g.cp.keys
	i := sort.SearchStrings(keys, pk)
	if i >= len(keys) || keys[i] != pk || g.cp.comp[i] != g.main {
		return nil
	}
	var out []string
	g.cp.cutOff(int32(i), func(u int32) { out = append(out, keys[u]) })
	sort.Strings(out)
	return out
}

// cutOffCount is how many repeaters removing the repeater with key pk cuts
// off the largest network (cutOffRepeaters' length, without the list); 0
// when it is in a separate network or has no placed link. For #1037 M3.
func (s *areaLinksSnapshot) cutOffCount(pk string) int {
	g := s.cutGraph
	if g == nil {
		return 0
	}
	keys := g.cp.keys
	i := sort.SearchStrings(keys, pk)
	if i >= len(keys) || keys[i] != pk || g.cp.comp[i] != g.main {
		return 0
	}
	return g.cp.cutOffCount(int32(i))
}

// forAreaCuts is the layer's cuts kept to the area: its entry (with or
// without cuts) and the separate networks with a repeater in it.
func (s *areaLinksSnapshot) forAreaCuts(l DagiLayer, area DagiArea) AreaCutsResponse {
	ll := &s.layers[l]
	resp := ll.cuts
	resp.Area = &area
	entry := AreaCuts{Area: area, Cuts: []AreaCut{}}
	if s.cutGraph != nil {
		c := s.cutGraph.counts[l][area.Code]
		entry.Repeaters, entry.Separate = c[0], c[1]
	}
	for _, a := range ll.cuts.Areas {
		if a.Area.Code == area.Code {
			entry.Cuts, entry.CutsTotal = a.Cuts, a.CutsTotal
		}
	}
	resp.Areas = []AreaCuts{entry}
	resp.Networks = []AreaNetwork{}
	for _, n := range ll.cuts.Networks {
		for _, a := range n.Areas {
			if a.Area.Code == area.Code {
				resp.Networks = append(resp.Networks, n)
				break
			}
		}
	}
	return resp
}

// handleAnalyticsDagiCuts serves GET /api/analytics/dagi-links/cuts?layer=
// <region|landsdel|kommune> (default landsdel) [&area=<code of the layer>].
func (s *Server) handleAnalyticsDagiCuts(w http.ResponseWriter, r *http.Request) {
	l, area, snap, ok := s.areaLinksRequest(w, r)
	if !ok {
		return
	}
	if area.Code == "" {
		writeJSONBytes(w, snap.layers[l].cutsJSON)
		return
	}
	// #1037 M3: the listed cuts' power classes, joined per request (the
	// claims change apart from the graph).
	writeJSON(w, withCutPower(snap.forAreaCuts(l, area), s.dagiPower(r.Context(), nil)))
}
