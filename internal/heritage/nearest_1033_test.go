package heritage

import (
	"strconv"
	"testing"
)

// #1033 item 2: the monument popup lists every zone at a point, not only
// the one Nearest picks. Ranked returns them best first, at most limit.

// nested is n square zones centred on (0, 0), zone i half-width 100+10i,
// system number "s<i>". The centre lies inside all of them, deepest inside
// the widest, so the best-first order is n-1, n-2, …, 0.
func nested(n int) []Zone {
	zones := make([]Zone, n)
	for i := range zones {
		w := 100 + 10*float64(i)
		zones[i] = Zone{Type: "zone " + strconv.Itoa(i), SystemNo: "s" + strconv.Itoa(i),
			Polygons: [][][][2]float64{{rect(-w, -w, w, w)}}}
	}
	return zones
}

func hitTypes(hits []Hit) []string {
	out := make([]string, len(hits))
	for i, h := range hits {
		out[i] = h.Zone.Type
	}
	return out
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// Overlapping zones, one more within the radius and one beyond it: every
// qualifying zone is listed, inside ones by depth, then outside ones by
// distance.
func TestRankedOverlappingZones(t *testing.T) {
	zones := nested(3)
	zones = append(zones,
		Zone{Type: "near", SystemNo: "n", Polygons: [][][][2]float64{{rect(170, -10, 190, 10)}}}, // 170 m from the point
		Zone{Type: "far", SystemNo: "f", Polygons: [][][][2]float64{{rect(400, -10, 420, 10)}}},  // 400 m away
	)
	hits, count := Ranked(zones, 0, 0, 200, ListedZones)
	if want := []string{"zone 2", "zone 1", "zone 0", "near"}; !sameStrings(hitTypes(hits), want) || count != 4 {
		t.Fatalf("hits %v count %d, want %v count 4", hitTypes(hits), count, want)
	}
	for i, h := range hits[:3] {
		if !h.Inside || h.DistanceM != 0 {
			t.Fatalf("hit %d %+v", i, h)
		}
	}
	if h := hits[3]; h.Inside || h.DistanceM != 170 {
		t.Fatalf("outside hit %+v", h)
	}
}

func TestRankedExactlyFive(t *testing.T) {
	hits, count := Ranked(nested(5), 0, 0, 100, ListedZones)
	if want := []string{"zone 4", "zone 3", "zone 2", "zone 1", "zone 0"}; !sameStrings(hitTypes(hits), want) || count != 5 {
		t.Fatalf("hits %v count %d", hitTypes(hits), count)
	}
}

// More zones than the limit: the best ListedZones are listed and count
// says how many there are, so the popup can say "+N more".
func TestRankedMoreThanFive(t *testing.T) {
	zones := nested(8)
	// Upstream order must not matter.
	zones[0], zones[7] = zones[7], zones[0]
	zones[2], zones[5] = zones[5], zones[2]
	hits, count := Ranked(zones, 0, 0, 100, ListedZones)
	if want := []string{"zone 7", "zone 6", "zone 5", "zone 4", "zone 3"}; !sameStrings(hitTypes(hits), want) || count != 8 {
		t.Fatalf("hits %v count %d", hitTypes(hits), count)
	}
	if cap(hits) > ListedZones+1 {
		t.Fatalf("hits capacity %d: the list must stay bounded by the limit", cap(hits))
	}
}

func TestRankedNone(t *testing.T) {
	if hits, count := Ranked(nil, 0, 0, 100, ListedZones); len(hits) != 0 || count != 0 {
		t.Fatalf("nil zones: %v %d", hits, count)
	}
	far := []Zone{{Type: "far", Polygons: [][][][2]float64{{rect(400, -10, 420, 10)}}}}
	if hits, count := Ranked(far, 0, 0, 100, ListedZones); len(hits) != 0 || count != 0 {
		t.Fatalf("beyond the radius: %v %d", hitTypes(hits), count)
	}
	// A zero limit still counts.
	if hits, count := Ranked(nested(3), 0, 0, 100, 0); len(hits) != 0 || count != 3 {
		t.Fatalf("limit 0: %v %d", hitTypes(hits), count)
	}
}

// Equal depth: the lower system number first, numerically, as Nearest.
func TestRankedTiesFollowSystemNumber(t *testing.T) {
	sq := [][][][2]float64{{rect(0, 0, 100, 100)}}
	zones := []Zone{{Type: "ten", SystemNo: "10", Polygons: sq}, {Type: "nine", SystemNo: "9", Polygons: sq}, {Type: "a", SystemNo: "A", Polygons: sq}}
	hits, _ := Ranked(zones, 50, 50, 10, ListedZones)
	if want := []string{"nine", "ten", "a"}; !sameStrings(hitTypes(hits), want) {
		t.Fatalf("%v", hitTypes(hits))
	}
}

// Nearest is the head of the ranked list.
func TestNearestIsTheFirstRankedZone(t *testing.T) {
	zones := nested(8)
	zones[1], zones[6] = zones[6], zones[1]
	hits, count := Ranked(zones, 30, -20, 100, ListedZones)
	r := Nearest(zones, 30, -20, 100)
	if r.Zone != hits[0].Zone || r.Inside != hits[0].Inside || r.DistanceM != hits[0].DistanceM || r.Count != count {
		t.Fatalf("Nearest %+v, Ranked[0] %+v count %d", r, hits[0], count)
	}
}

// BenchmarkRankedFullPage is BenchmarkNearestFullPage with the list.
func BenchmarkRankedFullPage(b *testing.B) {
	zones := make([]Zone, MaxFeatures)
	for i := range zones {
		w := 100 + float64(i)
		zones[i] = Zone{Polygons: [][][][2]float64{{rect(-w, -w, w, w)}}}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		Ranked(zones, 0, 0, 250, ListedZones)
	}
}
