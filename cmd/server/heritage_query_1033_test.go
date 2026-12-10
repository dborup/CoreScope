package main

// #1033 item 2 — GET /api/terrain/heritage lists every zone at a point:
// zones carries up to heritage.ListedZones of them, best first, and count
// says how many there are in all.

import (
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/heritage"
)

// The point the overlap tests click: the Rundhøj fixture zone's centre.
const overlapE, overlapN = 526400.0, 6179600.0

// overlapPage is n square zones centred on (overlapE, overlapN), zone i
// half-width 50+10i: the centre lies inside all of them, deepest inside
// the widest, so the best-first order is n-1, …, 0.
func overlapPage(n int) heritage.Page {
	zones := make([]heritage.Zone, n)
	for i := range zones {
		w := 50 + 10*float64(i)
		ring := [][2]float64{{overlapE - w, overlapN - w}, {overlapE + w, overlapN - w}, {overlapE + w, overlapN + w},
			{overlapE - w, overlapN + w}, {overlapE - w, overlapN - w}}
		zones[i] = heritage.Zone{Type: "Høj " + strconv.Itoa(i), Dating: "Oldtid", Status: "Fredet",
			ProtectionNo: "1:" + strconv.Itoa(i), SystemNo: strconv.Itoa(1000 + i), Polygons: [][][][2]float64{{ring}}}
	}
	return heritage.Page{Zones: zones}
}

func zoneTypes(zs []HeritageMonument) string {
	out := make([]string, len(zs))
	for i, z := range zs {
		out[i] = z.Type
	}
	return strings.Join(out, ",")
}

func TestHeritageQuery_ListsOverlappingZones(t *testing.T) {
	env := newHeritageEnv(t, HeritageConfig{}, &fakeHeritage{page: overlapPage(3)})
	resp := decodeHeritage(t, env.get(at(overlapE, overlapN)))
	if got := zoneTypes(resp.Zones); got != "Høj 2,Høj 1,Høj 0" || resp.Count != 3 {
		t.Fatalf("zones %s count %d", got, resp.Count)
	}
	want := HeritageMonument{Type: "Høj 2", Dating: "Oldtid", Status: "Fredet", ProtectionNumber: "1:2",
		SystemNumber: "1002", DistanceM: 0, InsideZone: true}
	if resp.Zones[0] != want || resp.Nearest == nil || *resp.Nearest != want {
		t.Fatalf("first zone %+v nearest %+v", resp.Zones[0], resp.Nearest)
	}
}

func TestHeritageQuery_ListsExactlyFive(t *testing.T) {
	env := newHeritageEnv(t, HeritageConfig{}, &fakeHeritage{page: overlapPage(5)})
	resp := decodeHeritage(t, env.get(at(overlapE, overlapN)))
	if got := zoneTypes(resp.Zones); got != "Høj 4,Høj 3,Høj 2,Høj 1,Høj 0" || resp.Count != 5 {
		t.Fatalf("zones %s count %d", got, resp.Count)
	}
}

// More zones than the list holds: the best heritage.ListedZones, and count
// carries the rest for the popup's "+N more".
func TestHeritageQuery_ListsAtMostFive(t *testing.T) {
	env := newHeritageEnv(t, HeritageConfig{}, &fakeHeritage{page: overlapPage(9)})
	resp := decodeHeritage(t, env.get(at(overlapE, overlapN)))
	if heritage.ListedZones != 5 {
		t.Fatalf("heritage.ListedZones = %d, want 5", heritage.ListedZones)
	}
	if got := zoneTypes(resp.Zones); got != "Høj 8,Høj 7,Høj 6,Høj 5,Høj 4" || resp.Count != 9 {
		t.Fatalf("zones %s count %d", got, resp.Count)
	}
	if resp.Nearest == nil || *resp.Nearest != resp.Zones[0] {
		t.Fatalf("nearest %+v is not the first zone %+v", resp.Nearest, resp.Zones[0])
	}
}

// No zone: zones is an empty array, never null, so a client can always
// iterate it; nearest stays null.
func TestHeritageQuery_NoZoneIsAnEmptyList(t *testing.T) {
	env := newHeritageEnv(t, HeritageConfig{}, &fakeHeritage{page: heritageFixturePage(t)})
	w := env.get(at(526650, 6179600)) // 138.5 m and 114 m from the two zones
	if !strings.Contains(w.Body.String(), `"zones":[]`) || !strings.Contains(w.Body.String(), `"nearest":null`) {
		t.Fatalf("body %s", w.Body.String())
	}
	if resp := decodeHeritage(t, w); len(resp.Zones) != 0 || resp.Count != 0 {
		t.Fatalf("%+v", resp)
	}
	// Outside the extent, answered without an upstream call: the same shape.
	w = env.get("lat=48.85&lon=2.35")
	if !strings.Contains(w.Body.String(), `"zones":[]`) {
		t.Fatalf("outside the extent: %s", w.Body.String())
	}
}

// The response shape: zones is an array of the same objects as nearest,
// each with exactly nearest's keys.
func TestHeritageQuery_ZonesShape(t *testing.T) {
	env := newHeritageEnv(t, HeritageConfig{}, &fakeHeritage{page: overlapPage(7)})
	w := env.get(at(overlapE, overlapN))
	var top map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &top); err != nil {
		t.Fatal(err)
	}
	var zones []map[string]json.RawMessage
	if err := json.Unmarshal(top["zones"], &zones); err != nil {
		t.Fatalf("zones is not an array of objects: %s", top["zones"])
	}
	if len(zones) != 5 || string(top["count"]) != "7" {
		t.Fatalf("%d zones, count %s", len(zones), top["count"])
	}
	for i, z := range zones {
		var ks []string
		for k := range z {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		if got := strings.Join(ks, ","); got != "dating,distanceM,insideZone,protectionNumber,status,systemNumber,type" {
			t.Fatalf("zone %d keys %s", i, got)
		}
	}
}

// Inside and outside zones mixed, more than the list holds: every listed
// zone carries every field, not only zones[0] (#1255 review F2). Two
// squares hold the point (70 m and 50 m deep); four lie east of it, their
// west edges 30, 60, 90 and 95 m away, all within the 100 m radius. The
// upstream order is shuffled so only the ranking orders the list.
func TestHeritageQuery_EveryListedZoneCarriesEveryField(t *testing.T) {
	square := func(e0, n0, e1, n1 float64) [][][][2]float64 {
		return [][][][2]float64{{{{e0, n0}, {e1, n0}, {e1, n1}, {e0, n1}, {e0, n0}}}}
	}
	inside := func(name, sys string, w float64) heritage.Zone {
		return heritage.Zone{Type: name, Dating: "Oldtid " + sys, Status: "Fredet " + sys, ProtectionNo: "1:" + sys,
			SystemNo: sys, Polygons: square(overlapE-w, overlapN-w, overlapE+w, overlapN+w)}
	}
	east := func(name, sys string, d float64) heritage.Zone {
		return heritage.Zone{Type: name, Dating: "Middelalder " + sys, Status: "Fredet " + sys, ProtectionNo: "2:" + sys,
			SystemNo: sys, Polygons: square(overlapE+d, overlapN-20, overlapE+d+40, overlapN+20)}
	}
	page := heritage.Page{Zones: []heritage.Zone{
		east("out 60", "306", 60), inside("in 50", "102", 50), east("out 95", "308", 95),
		east("out 30", "304", 30), inside("in 70", "101", 70), east("out 90", "307", 90),
	}}
	env := newHeritageEnv(t, HeritageConfig{}, &fakeHeritage{page: page})
	resp := decodeHeritage(t, env.get(at(overlapE, overlapN)))
	want := []HeritageMonument{
		{Type: "in 70", Dating: "Oldtid 101", Status: "Fredet 101", ProtectionNumber: "1:101", SystemNumber: "101", DistanceM: 0, InsideZone: true},
		{Type: "in 50", Dating: "Oldtid 102", Status: "Fredet 102", ProtectionNumber: "1:102", SystemNumber: "102", DistanceM: 0, InsideZone: true},
		{Type: "out 30", Dating: "Middelalder 304", Status: "Fredet 304", ProtectionNumber: "2:304", SystemNumber: "304", DistanceM: 30, InsideZone: false},
		{Type: "out 60", Dating: "Middelalder 306", Status: "Fredet 306", ProtectionNumber: "2:306", SystemNumber: "306", DistanceM: 60, InsideZone: false},
		{Type: "out 90", Dating: "Middelalder 307", Status: "Fredet 307", ProtectionNumber: "2:307", SystemNumber: "307", DistanceM: 90, InsideZone: false},
	}
	if resp.Count != 6 || len(resp.Zones) != len(want) {
		t.Fatalf("count %d, %d zones: %+v", resp.Count, len(resp.Zones), resp.Zones)
	}
	for i := range want {
		if resp.Zones[i] != want[i] {
			t.Errorf("zone %d = %+v, want %+v", i, resp.Zones[i], want[i])
		}
	}
	if resp.Nearest == nil || *resp.Nearest != want[0] {
		t.Fatalf("nearest %+v", resp.Nearest)
	}
}
