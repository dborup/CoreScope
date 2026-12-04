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
// entry of an analytics view names, keys or positions it as a node. Only
// the observer blacklist (obs-blacklist mode lists m3HidObsID) removes the
// observer role as well.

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

// m3TopologyObserverFields returns, per observer-role field of a decoded
// topology answer, the lower-cased observer ids it holds: observers[].id,
// the perObserverReach keys, multiObsNodes[].observers[].observer_id and
// bestPathList[].observer_id. Each field is asserted on its own, so
// dropping (or keeping) the observer in one of them is caught.
func m3TopologyObserverFields(topo map[string]interface{}) map[string]map[string]bool {
	out := map[string]map[string]bool{"observers": {}, "perObserverReach": {}, "multiObsNodes": {}, "bestPathList": {}}
	add := func(field string, v interface{}) {
		if s, ok := v.(string); ok {
			out[field][strings.ToLower(s)] = true
		}
	}
	list := func(v interface{}) []map[string]interface{} {
		var l []map[string]interface{}
		arr, _ := v.([]interface{})
		for _, e := range arr {
			if m, ok := e.(map[string]interface{}); ok {
				l = append(l, m)
			}
		}
		return l
	}
	for _, o := range list(topo["observers"]) {
		add("observers", o["id"])
	}
	reach, _ := topo["perObserverReach"].(map[string]interface{})
	for id := range reach {
		add("perObserverReach", id)
	}
	for _, n := range list(topo["multiObsNodes"]) {
		for _, o := range list(n["observers"]) {
			add("multiObsNodes", o["observer_id"])
		}
	}
	for _, b := range list(topo["bestPathList"]) {
		add("bestPathList", b["observer_id"])
	}
	return out
}

func TestHiddenAggregates1023_HiddenObserverRoles(t *testing.T) {
	for _, mode := range []string{"none", "prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			hidden := mode != "none"
			// The node list and node detail follow /api/nodes, which
			// shows an observer-blacklisted node (m3NodeLevel).
			listHidden := mode == "prefix" || mode == "blacklist"
			obsKept := m3ObserverModeKept(mode)
			obsName := "obshide"
			pk := m3HidObsPK

			// Node role: the node list, its detail and its node sections.
			if body := strings.ToLower(f.get("/api/nodes").Body.String()); strings.Contains(body, pk) != !listHidden {
				t.Errorf("/api/nodes lists the node = %v, want %v", strings.Contains(body, pk), !listHidden)
			}
			if w := f.get("/api/nodes/" + pk); listHidden && w.Code != http.StatusNotFound || !listHidden && w.Code != http.StatusOK {
				t.Errorf("/api/nodes/{pk}: status %d (hidden %v)", w.Code, listHidden)
			}

			// Observer role: the observer list (the Map's observer marker).
			if body := strings.ToLower(f.get("/api/observers").Body.String()); strings.Contains(body, pk) != obsKept || strings.Contains(body, obsName) != obsKept {
				t.Errorf("/api/observers lists the observer = %v, want %v: %.600s", strings.Contains(body, pk), obsKept, body)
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
			if asObserver != obsKept {
				t.Errorf("observer neighbours: its own report listed = %v, want %v: %+v", asObserver, obsKept, all.Neighbors)
			}
			if asNeighbour != !hidden {
				t.Errorf("observer neighbours: listed as a neighbour = %v, want %v", asNeighbour, !hidden)
			}
			// Its observer page lists its neighbours; obs1's leaves it out.
			if w := f.get("/api/observers/" + m3HidObsID + "/neighbors"); obsKept && (w.Code != http.StatusOK || !strings.Contains(w.Body.String(), visPK)) ||
				!obsKept && w.Code != http.StatusNotFound {
				t.Errorf("its observer neighbours (observer kept %v): status %d: %.300s", obsKept, w.Code, w.Body.String())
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
			if observers[pk] != obsKept {
				t.Errorf("topology: listed as an observer = %v, want %v: %v", observers[pk], obsKept, observers)
			}
			// Each observer-role field on its own: the observer in all four
			// when kept, in none under the observer blacklist; obs1 (the
			// visible control observer) in every field in every mode, except
			// multiObsNodes under the observer blacklist: each of its nodes
			// was heard by obs1 and the blacklisted observer, and a node left
			// with one observer leaves that list.
			fields := m3TopologyObserverFields(topo)
			if !obsKept && len(fields["multiObsNodes"]) != 0 {
				t.Errorf("topology multiObsNodes: want no node left with a single observer: %v", fields["multiObsNodes"])
			}
			for field, ids := range fields {
				if ids[pk] != obsKept {
					t.Errorf("topology %s: holds the observer = %v, want %v: %v", field, ids[pk], obsKept, ids)
				}
				if !ids["obs1"] && (obsKept || field != "multiObsNodes") {
					t.Errorf("topology %s: the visible observer obs1 is missing: %v", field, ids)
				}
			}
			if !obsKept && strings.Contains(strings.ToLower(f.get("/api/analytics/topology").Body.String()), obsName) {
				t.Errorf("topology: an observer-blacklisted observer's name is served")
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
