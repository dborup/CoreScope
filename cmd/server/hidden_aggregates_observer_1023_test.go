package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// #1023, owner decision 2026-12-03: observers are public. A node hidden by
// the 🚫 prefix or the node blacklist that is also an observer
// (m3HidObsPK) keeps its observer role in every observer view — the
// observer list (the Map's observer marker), Observer Neighbors as the
// reporting observer, the observers of the Topology tab — and is hidden in
// its node role only: no node list, node detail, neighbour list or node
// entry of an analytics view names, keys or positions it as a node.

// m3TopologyRoles walks a decoded topology answer. nodes are the keys of
// node-role entries (pubkey, pubkeyA, pubkeyB) and the names next to them;
// observers are the observer ids (observers[].id, observer_id fields and
// the perObserverReach keys). observers[] (topology's own list and the
// observers of a multiObsNodes entry) is observer role: its names are not
// node names.
func m3TopologyRoles(v interface{}, parent string, nodes, observers map[string]bool) {
	switch x := v.(type) {
	case map[string]interface{}:
		for k, val := range x {
			s, isStr := val.(string)
			switch {
			case isStr && parent != "observers" && (k == "pubkey" || k == "pubkeyA" || k == "pubkeyB" || k == "name" || k == "nameA" || k == "nameB"):
				nodes[strings.ToLower(s)] = true
			case isStr && (k == "observer_id" || (k == "id" && parent == "observers")):
				observers[strings.ToLower(s)] = true
			}
			if parent == "perObserverReach" {
				observers[strings.ToLower(k)] = true
			}
			m3TopologyRoles(val, k, nodes, observers)
		}
	case []interface{}:
		for _, e := range x {
			m3TopologyRoles(e, parent, nodes, observers)
		}
	}
}

func TestHiddenAggregates1023_HiddenObserverRoles(t *testing.T) {
	for _, mode := range []string{"none", "prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			hidden := mode != "none"
			obsName := "obshide"
			pk := m3HidObsPK

			// Node role: the node list, its detail and its node sections.
			if body := strings.ToLower(f.get("/api/nodes").Body.String()); strings.Contains(body, pk) != !hidden {
				t.Errorf("/api/nodes lists the node = %v, want %v", strings.Contains(body, pk), !hidden)
			}
			if w := f.get("/api/nodes/" + pk); hidden && w.Code != http.StatusNotFound || !hidden && w.Code != http.StatusOK {
				t.Errorf("/api/nodes/{pk}: status %d (hidden %v)", w.Code, hidden)
			}

			// Observer role: the observer list (the Map's observer marker).
			if body := strings.ToLower(f.get("/api/observers").Body.String()); !strings.Contains(body, pk) || !strings.Contains(body, obsName) {
				t.Errorf("/api/observers: the observer is missing: %.600s", body)
			}

			// Tools → Observer Neighbors: listed as the reporting observer,
			// left out as a reported neighbour.
			var all ObserverNeighborsResponse
			if err := json.Unmarshal(f.get("/api/observers/neighbors").Body.Bytes(), &all); err != nil {
				t.Fatal(err)
			}
			asObserver, asNeighbour := false, false
			for _, e := range all.Neighbors {
				if strings.EqualFold(e.ObserverID, pk) && e.NeighborPubkey == visPK {
					asObserver = true
				}
				if strings.EqualFold(e.NeighborPubkey, pk) || strings.Contains(strings.ToLower(derefString(e.NeighborName)), obsName) {
					asNeighbour = true
				}
			}
			if !asObserver {
				t.Errorf("observer neighbours: its own report is missing: %+v", all.Neighbors)
			}
			if asNeighbour != !hidden {
				t.Errorf("observer neighbours: listed as a neighbour = %v, want %v", asNeighbour, !hidden)
			}
			// Its observer page lists its neighbours; obs1's leaves it out.
			if w := f.get("/api/observers/" + m3HidObsID + "/neighbors"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), visPK) {
				t.Errorf("its observer neighbours: status %d: %.300s", w.Code, w.Body.String())
			}
			if body := strings.ToLower(f.get("/api/observers/obs1/neighbors").Body.String()); strings.Contains(body, pk) != !hidden {
				t.Errorf("obs1's neighbours list it = %v, want %v", strings.Contains(body, pk), !hidden)
			}

			// Analytics → Topology: an observer of it, no node entry.
			var topo map[string]interface{}
			if err := json.Unmarshal(f.get("/api/analytics/topology").Body.Bytes(), &topo); err != nil {
				t.Fatal(err)
			}
			nodes, observers := map[string]bool{}, map[string]bool{}
			m3TopologyRoles(topo, "", nodes, observers)
			if !observers[pk] {
				t.Errorf("topology: not listed as an observer: %v", observers)
			}
			named := nodes[pk]
			for n := range nodes {
				if strings.Contains(n, obsName) {
					named = true
				}
			}
			if named != !hidden {
				t.Errorf("topology: a node entry names it = %v, want %v", named, !hidden)
			}
			if !nodes[visPK] {
				t.Errorf("topology: the visible control is missing")
			}
			// Its node position (also its observer position, which the
			// observer list serves) is in no node-role view.
			if hidden {
				for _, path := range []string{"/api/analytics/distance", "/api/analytics/neighbor-graph?min_count=1&min_score=0", "/api/nodes/" + visPK + "/paths"} {
					body := strings.ToLower(f.get(path).Body.String())
					for _, n := range []string{pk, obsName, "55.4411", "12.3322"} {
						if strings.Contains(body, n) {
							t.Errorf("%s names the hidden node (%q)", path, n)
						}
					}
				}
			}
		})
	}
}
