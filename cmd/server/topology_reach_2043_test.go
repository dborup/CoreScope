package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #2043: the default /api/analytics/topology answer carries each
// per-observer reach ring only as far as the Analytics page draws it (the
// first topologyReachRingNodes nodes) plus the ring's size, nodeCount; the
// other fields are unchanged. ?reach=all returns every node.

type reach2043Ring struct {
	Hops      int               `json:"hops"`
	Nodes     []json.RawMessage `json:"nodes"`
	NodeCount *int              `json:"nodeCount"`
}

type reach2043Observer struct {
	ObserverName string          `json:"observer_name"`
	Rings        []reach2043Ring `json:"rings"`
}

func reach2043Router(t *testing.T, cfg *Config) (*PacketStore, *mux.Router) {
	t.Helper()
	s, keys := heardByBenchStore(t, 40, 1200, 6)
	reach2043Wide(s, keys)
	if cfg == nil {
		cfg = &Config{Port: 3000}
	}
	srv := NewServer(s.db, cfg, NewHub())
	s.config = cfg
	srv.store = s
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return s, router
}

// reach2043Wide adds, for two observers, one transmission per node heard
// through that node alone and one through it and a second relay, so each
// of their reach rings holds far more than topologyReachRingNodes nodes.
func reach2043Wide(s *PacketStore, keys []string) {
	ts := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)
	id := len(s.packets) + 1
	obsID := 1_000_000
	for _, observer := range []string{"obsWideA", "obsWideB"} {
		for i, key := range keys {
			for _, path := range []string{
				`["` + strings.ToUpper(key[:4]) + `"]`,
				`["` + strings.ToUpper(keys[(i+1)%len(keys)][:4]) + `","` + strings.ToUpper(key[:4]) + `"]`,
			} {
				pt, rt := PayloadGRP_TXT, RouteFlood
				snr, rssi := 5.0, -90.0
				tx := &StoreTx{ID: id, Hash: fmt.Sprintf("wide%06d", id), FirstSeen: ts, LatestSeen: ts,
					PayloadType: &pt, RouteType: &rt, DecodedJSON: `{"type":"GRP_TXT"}`, PathJSON: path}
				obsID++
				tx.Observations = []*StoreObs{{ID: obsID, TransmissionID: id, ObserverID: observer, ObserverName: observer,
					SNR: &snr, RSSI: &rssi, PathJSON: path, Timestamp: ts}}
				tx.ObservationCount, tx.ObserverID, tx.ObserverName, tx.SNR, tx.RSSI = 1, observer, observer, &snr, &rssi
				s.packets = append(s.packets, tx)
				s.byHash[tx.Hash], s.byTxID[tx.ID] = tx, tx
				id++
			}
		}
	}
}

func reach2043Get(t *testing.T, router *mux.Router, url string) (map[string]json.RawMessage, map[string]reach2043Observer) {
	t.Helper()
	req := httptest.NewRequest("GET", url, nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status %d: %.300s", url, w.Code, w.Body.String())
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &top); err != nil {
		t.Fatal(err)
	}
	var reach map[string]reach2043Observer
	if err := json.Unmarshal(top["perObserverReach"], &reach); err != nil {
		t.Fatal(err)
	}
	return top, reach
}

func TestTopologyReach2043_DefaultCarriesShownNodesAndCount(t *testing.T) {
	_, router := reach2043Router(t, nil)
	top, reach := reach2043Get(t, router, "/api/analytics/topology")
	fullTop, full := reach2043Get(t, router, "/api/analytics/topology?reach=all")

	keys := func(m map[string]json.RawMessage) []string {
		var out []string
		for k := range m {
			out = append(out, k)
		}
		sort.Strings(out)
		return out
	}
	if !reflect.DeepEqual(keys(top), keys(fullTop)) {
		t.Errorf("default fields %v, reach=all fields %v: the default must keep every field", keys(top), keys(fullTop))
	}
	for k := range fullTop {
		if k != "perObserverReach" && string(top[k]) != string(fullTop[k]) {
			t.Errorf("field %s differs between the default and reach=all", k)
		}
	}
	if len(reach) == 0 || len(reach) != len(full) {
		t.Fatalf("observers: default %d, reach=all %d", len(reach), len(full))
	}
	cut, kept, all := 0, 0, 0
	for id, obs := range full {
		d, ok := reach[id]
		if !ok || d.ObserverName != obs.ObserverName || len(d.Rings) != len(obs.Rings) {
			t.Fatalf("observer %s: default %+v does not match reach=all", id, d)
		}
		for i, ring := range obs.Rings {
			dr := d.Rings[i]
			if ring.NodeCount == nil || dr.NodeCount == nil {
				t.Fatalf("observer %s ring %d has no nodeCount", id, ring.Hops)
			}
			if *ring.NodeCount != len(ring.Nodes) {
				t.Errorf("reach=all: nodeCount %d, %d nodes", *ring.NodeCount, len(ring.Nodes))
			}
			if *dr.NodeCount != len(ring.Nodes) || dr.Hops != ring.Hops {
				t.Errorf("default ring %d: nodeCount %d, want %d", dr.Hops, *dr.NodeCount, len(ring.Nodes))
			}
			want := ring.Nodes
			if len(want) > topologyReachRingNodes {
				want = want[:topologyReachRingNodes]
				cut++
			}
			if !reflect.DeepEqual(dr.Nodes, want) {
				t.Errorf("observer %s ring %d: the default nodes are not the first %d of reach=all", id, ring.Hops, topologyReachRingNodes)
			}
			kept += len(dr.Nodes)
			all += len(ring.Nodes)
		}
	}
	if cut == 0 {
		t.Fatalf("fixture: no ring has more than %d nodes, nothing is tested", topologyReachRingNodes)
	}
	t.Logf("%d rings cut; default carries %d of %d ring nodes", cut, kept, all)
}

// The store's shared result is never cut: a default request leaves the
// cached rings whole for the next reach=all reader.
func TestTopologyReach2043_SharedResultUntouched(t *testing.T) {
	s, router := reach2043Router(t, nil)
	reach2043Get(t, router, "/api/analytics/topology")
	data := s.GetAnalyticsTopology("", "")
	b, err := json.Marshal(data["perObserverReach"])
	if err != nil {
		t.Fatal(err)
	}
	var reach map[string]reach2043Observer
	if err := json.Unmarshal(b, &reach); err != nil {
		t.Fatal(err)
	}
	longest := 0
	for _, obs := range reach {
		for _, ring := range obs.Rings {
			if ring.NodeCount != nil {
				t.Fatal("the store's shared result gained nodeCount: the handler wrote to it")
			}
			if len(ring.Nodes) > longest {
				longest = len(ring.Nodes)
			}
		}
	}
	if longest <= topologyReachRingNodes {
		t.Errorf("the store's longest ring has %d nodes: the handler cut the shared result", longest)
	}
}

// Hidden nodes leave the rings before the cut: the default shows the first
// visible nodes, and nodeCount counts visible nodes only.
func TestTopologyReach2043_HiddenBeforeCut(t *testing.T) {
	cfg := &Config{Port: 3000, HiddenNamePrefixes: []string{"Node 1"}}
	_, router := reach2043Router(t, cfg)
	_, reach := reach2043Get(t, router, "/api/analytics/topology")
	_, full := reach2043Get(t, router, "/api/analytics/topology?reach=all")
	for id, obs := range full {
		for i, ring := range obs.Rings {
			for _, n := range ring.Nodes {
				if strings.Contains(string(n), `"name":"Node 1`) {
					t.Fatalf("reach=all shows a hidden node: %s", n)
				}
			}
			if dr := reach[id].Rings[i]; *dr.NodeCount != len(ring.Nodes) {
				t.Errorf("default nodeCount %d, visible nodes %d", *dr.NodeCount, len(ring.Nodes))
			}
		}
	}
}
