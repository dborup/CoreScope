package main

import (
	"context"
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
)

// #1111 M1, review round 1 of PR #1144: pins for rules the first test set
// left open, and the request's lock discipline (AGENTS.md rule 0).

// Persistent = >= 7 of the last 14 UTC days, independent of the request
// window. At the default hours=168 an edge seen today and on days 8-13 ago
// has only one day inside the window but seven in the last 14: it is
// persistent and stays out of topEdges. Counting days over the window
// (persistFrom := fromHour) would list it in topEdges with daysSeen 1.
func TestPropagation_PersistentUses14DaysAtDefaultWindow_1111(t *testing.T) {
	nodes := []nodeInfo{
		propNode("a1b2", "repeater", 55.0), propNode("c3d4", "repeater", 57.0), // days 0, 8..13
		propNode("a2a2", "repeater", 54.0), propNode("c2c2", "repeater", 56.0), // days 0..5: 6 days
	}
	s, r := propTestStore(nodes, nil)
	id := 0
	seen := func(a, b string, daysAgo ...int) {
		for _, d := range daysAgo {
			id++
			at := propTestNow.Add(-time.Duration(d)*24*time.Hour - time.Hour)
			s.prop.addTx(r, propTx(id, RouteFlood, at, propObs("x", `["`+a+`","`+b+`"]`)))
		}
	}
	seen("A1B2", "C3D4", 0, 8, 9, 10, 11, 12, 13)
	seen("A2A2", "C2C2", 0, 1, 2, 3, 4, 5)
	resp := s.GetPropagation(propDefaultHours)
	if resp.Hours != 168 {
		t.Fatalf("default window %d", resp.Hours)
	}
	e := propEdgeOf(resp, resp.PersistentEdges, "a1b2", "c3d4")
	if e == nil || !e.Persistent || e.DaysSeen != 7 || e.HoursSeen != 7 {
		t.Fatalf("7 of the last 14 days at hours=168 not persistent: %+v (persistent %+v)", e, resp.PersistentEdges)
	}
	if propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4") != nil {
		t.Fatalf("persistent edge listed in topEdges")
	}
	if e := propEdgeOf(resp, resp.TopEdges, "a2a2", "c2c2"); e == nil || e.Persistent || e.DaysSeen != 6 {
		t.Fatalf("6-day edge: %+v", e)
	}
	if b := resp.Buckets[len(resp.Buckets)-2]; b.Edges != 2 || b.PersistentEdges != 1 {
		t.Fatalf("today's bucket: %+v", b)
	}
}

// The resolver is rebuilt when the observer set changes: an observer id
// that is not a node row but shares a hop's 2-byte prefix makes that hop
// ambiguous from then on, so the next transmission over it is not counted.
func TestPropagation_NewObserverKeyRebuildsResolver_1111(t *testing.T) {
	nodes := propBaseNodes()
	s := &PacketStore{prop: newPropagationIndex(), byObserver: map[string][]*StoreObs{},
		propClock: func() time.Time { return propTestNow }}
	at := propTestNow.Add(-time.Hour)
	s.propIngestTxsLocked(nodes, []*StoreTx{propTx(1, RouteFlood, at, propObs("x", `["A1B2","C3D4"]`))})
	r0 := s.prop.r
	resp := s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 1 {
		t.Fatalf("baseline edge: %+v", resp.TopEdges)
	}

	s.byObserver[strings.ToUpper(propKey("c3d4ff"))] = nil // observer-only key, prefix C3D4
	s.byObserverGen++                                      // as addByObserver does for a new key
	s.propIngestTxsLocked(nodes, []*StoreTx{propTx(2, RouteFlood, at, propObs("x", `["A1B2","C3D4"]`))})
	if s.prop.r == r0 || s.prop.r.nObs != 1 {
		t.Fatalf("resolver not rebuilt after the observer set changed")
	}
	resp = s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 1 {
		t.Fatalf("ambiguous C3D4 still counted: %+v", e)
	}
}

// propPointAtKm returns a point (lat, lon) north of (lat0, 10.0) at which
// haversineKm gives exactly km, or ok=false. Latitude alone moves the
// distance in steps of ~28 float64 ulps of 150 km, so it is set to just
// under km; the longitude offset, whose effect is second order, then
// closes the gap. Searched at run time, so a platform's floating-point
// rounding cannot move the boundary.
func propPointAtKm(lat0, km float64) (lat, lon float64, ok bool) {
	dist := func(lat, lon float64) float64 { return haversineKm(lat0, 10.0, lat, lon) }
	lo, hi := lat0, lat0+5
	for i := 0; i < 200; i++ {
		mid := (lo + hi) / 2
		if dist(mid, 10.0) < km {
			lo = mid
		} else {
			hi = mid
		}
	}
	lat = lo
	for k := 0; k < 16; k++ {
		a, b := 10.0, 10.01
		for i := 0; i < 200; i++ {
			mid := (a + b) / 2
			if dist(lat, mid) < km {
				a = mid
			} else {
				b = mid
			}
		}
		for _, l := range []float64{a, b} {
			if dist(lat, l) == km {
				return lat, l, true
			}
		}
		lat = math.Nextafter(lat, math.Inf(-1))
	}
	return 0, 0, false
}

// An edge of exactly propLongHopKm is long (>=, not >).
func TestPropagation_LongHopBoundaryExactly150Km_1111(t *testing.T) {
	lat, lon, ok := propPointAtKm(55.0, propLongHopKm)
	if !ok {
		t.Fatal("no point at exactly 150 km found")
	}
	far := propNode("c3d4", "repeater", lat)
	far.Lon = lon
	nodes := []nodeInfo{propNode("a1b2", "repeater", 55.0), far}
	if km := haversineKm(nodes[0].Lat, nodes[0].Lon, nodes[1].Lat, nodes[1].Lon); km != 150.0 {
		t.Fatalf("fixture distance %v, want exactly 150", km)
	}
	s, r := propTestStore(nodes, nil)
	s.prop.addTx(r, propTx(1, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["A1B2","C3D4"]`)))
	resp := s.GetPropagation(24)
	e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
	if e == nil || e.Km != 150 || e.Packets != 1 {
		t.Fatalf("exactly 150 km not a long hop: %+v", resp.TopEdges)
	}
	// The live path takes the same rule: a new transmission over the pair
	// arriving as a single observation.
	tx := propTx(2, RouteFlood, propTestNow.Add(-time.Hour))
	o := propObs("y", `["A1B2","C3D4"]`)
	tx.Observations = append(tx.Observations, o)
	s.prop.addObs(r, tx, o, nil)
	resp = s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 2 {
		t.Fatalf("live observation at exactly 150 km: %+v", e)
	}
}

// Last hop -> observer pairs never make short neighbours (as in M0's
// analysis): only relay <-> relay pairs under propShortNbrKm do. Here
// c3d4's only short pair is the 22 km hop to the observer's own node, so
// c3d4 stays isolated in all 5 hours and the edge is suspect. Marking it
// would make c3d4 non-isolated and the edge not suspect.
func TestPropagation_ObserverPairIsNotShortNeighbour_1111(t *testing.T) {
	nodes := propBaseNodes() // a1b2 55.0, c3d4 57.0, e5f6 55.3 (33 km from a1b2), 0a0b 57.2 (22 km from c3d4)
	obsID := strings.ToUpper(propKey("0a0b"))
	s, r := propTestStore(nodes, []string{obsID})
	for h := 1; h <= 5; h++ {
		s.prop.addTx(r, propTx(h, RouteFlood, propTestNow.Add(-time.Duration(h)*time.Hour), propObs(obsID, `["E5F6","A1B2","C3D4"]`, 3)))
	}
	if s.prop.short[r.raw[r.byPk[propKey("c3d4")]]] != nil || s.prop.short[r.raw[r.byPk[propKey("0a0b")]]] != nil {
		t.Fatalf("last hop -> observer pair marked as short neighbours")
	}
	if s.prop.short[r.raw[r.byPk[propKey("a1b2")]]] == nil || s.prop.short[r.raw[r.byPk[propKey("e5f6")]]] == nil {
		t.Fatalf("relay pair under 100 km not marked")
	}
	resp := s.GetPropagation(24)
	e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
	if e == nil || e.HoursSeen != 5 || e.IsolatedHours != 5 || !e.Suspect {
		t.Fatalf("c3d4 got a neighbour from the observer pair: %+v", e)
	}
	if propEdgeOf(resp, resp.SuspectEdges, "a1b2", "c3d4") == nil {
		t.Fatalf("edge not in suspectEdges")
	}
}

// propNoPointers reports a field path that can reference shared memory
// (pointer, map, slice, chan, func, interface, string), or "".
func propNoPointers(t reflect.Type, path string) string {
	switch t.Kind() {
	case reflect.Struct:
		for i := 0; i < t.NumField(); i++ {
			if p := propNoPointers(t.Field(i).Type, path+"."+t.Field(i).Name); p != "" {
				return p
			}
		}
		return ""
	case reflect.Array:
		return propNoPointers(t.Elem(), path+"[]")
	case reflect.Ptr, reflect.Map, reflect.Slice, reflect.Chan, reflect.Func, reflect.Interface, reflect.String, reflect.UnsafePointer:
		return path + " (" + t.Kind().String() + ")"
	}
	return ""
}

// AGENTS.md rule 0: the request copies the index under prop.mu and does
// the per-edge hour walk, the isolation tests, the hidden check and the
// endpoint lookups after releasing it. The build runs to completion while
// a writer (as ingest, under s.mu) holds prop.mu and changes the index,
// and its result is the index as it was at the copy.
func TestPropagation_RequestBuildRunsOutsideIndexLock_1111(t *testing.T) {
	nodes := propBaseNodes()
	obsID := strings.ToUpper(propKey("0a0b"))
	s, r := propTestStore(nodes, []string{obsID})
	s.config = &Config{NodeBlacklist: []string{propKey("ffff")}} // a hidden-identity predicate is in play
	for h := 1; h <= 5; h++ {
		s.prop.addTx(r, propTx(h, RouteFlood, propTestNow.Add(-time.Duration(h)*time.Hour), propObs(obsID, `["E5F6","A1B2","C3D4"]`, float64(h))))
	}
	want, _ := json.Marshal(s.GetPropagation(propDefaultHours))

	resp, w := propNewResponse(propDefaultHours, propMaxHours, s.propNow())
	// copied and judged (or reused) before ingest takes the lock
	snap, jd, err := s.prop.serve(context.Background(), w)
	if err != nil {
		t.Fatal(err)
	}
	s.prop.mu.Lock() // ingest holds the write lock for the whole build
	for h := 6; h <= 9; h++ {
		s.prop.addTx(r, propTx(h, RouteFlood, propTestNow.Add(-time.Duration(h)*time.Hour), propObs("x", `["A1B2","C3D4"]`)))
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		propBuild(&resp, &snap, jd, s.hiddenRowPredicate(), w, propLinkSelection{})
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		s.prop.mu.Unlock()
		t.Fatal("propBuild waited for prop.mu: the walk is not outside the lock")
	}
	s.prop.mu.Unlock()
	got, _ := json.Marshal(resp)
	if string(got) != string(want) {
		t.Fatalf("build read the live index, not the snapshot:\n got %s\nwant %s", got, want)
	}
	if p := propNoPointers(reflect.TypeOf(propSnapEdge{}), "propSnapEdge"); p != "" {
		t.Fatalf("snapshot edge can share memory with the index: %s", p)
	}
	if after := s.GetPropagation(propDefaultHours); propEdgeOf(after, after.TopEdges, "a1b2", "c3d4").Packets != 9 {
		t.Fatalf("index change lost")
	}
}
