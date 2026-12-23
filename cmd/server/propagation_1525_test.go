package main

import (
	"fmt"
	"math"
	"testing"
	"time"
)

// propLatAtKm1525 is the latitude due north of (lat0, 10.0) whose
// haversine distance from it is km, to float64 precision.
func propLatAtKm1525(lat0, km float64) float64 {
	lo, hi := lat0, lat0+20
	for i := 0; i < 200; i++ {
		mid := (lo + hi) / 2
		if haversineKm(lat0, 10.0, mid, 10.0) < km {
			lo = mid
		} else {
			hi = mid
		}
	}
	return (lo + hi) / 2
}

// #1525: the 700 km limit of #1456 at its boundary. A link exactly
// rules.maxKm long decides the longest link and the hour's maxKm; one a
// little over it does not, even when its distance is shown rounded to
// "700". The limit is judged on the distance itself, with a strict ">"
// as ingest, and a link over the limit is skipped, not the end of the
// longest-link search. The other link, within the limit, is heard in the
// same hour. Edges come in map order, so each case asks several times: a
// search that stopped at the first link over the limit would miss the
// one within it in about half of the asks.
func TestPropagation_MaxKmBoundary_1525(t *testing.T) {
	cases := []struct {
		km      float64 // the moved link's distance now
		shown   float64 // its km in the list (0.1 km)
		counted bool    // decides longestLink and the hour's maxKm
	}{
		{700.0, 700, true},
		{700.04, 700, false},
		{700.1, 700.1, false},
	}
	for _, c := range cases {
		t.Run(fmt.Sprint(c.km), func(t *testing.T) {
			nodes := []nodeInfo{
				propNode("a1b2", "repeater", 55.0),
				propNode("c3d4", "repeater", 57.0), // 222.4 km from a1b2
				propNode("0e0f", "repeater", 50.0),
				propNode("1e1f", "repeater", 52.5), // 278 km from 0e0f
			}
			s, _ := propTestStore(nodes, nil)
			h2 := propTestNow.Add(-2 * time.Hour)
			propIngest1456(s, nodes,
				propTx(1, RouteFlood, h2, propObs("x", `["A1B2","C3D4"]`)),
				propTx(2, RouteFlood, h2, propObs("x", `["0E0F","1E1F"]`)))
			counts := propCounts1456(propServeKm1456(t, s, 24))

			lat := propLatAtKm1525(55.0, c.km)
			if d := haversineKm(55.0, 10.0, lat, 10.0); math.Abs(d-c.km) > 1e-9 {
				t.Fatalf("placed %v km apart, want %v", d, c.km)
			}
			propMove1456(s, nodes, "c3d4", lat)
			wantMax := 278.0
			if c.counted {
				wantMax = c.shown
			}
			for ask := 0; ask < 32; ask++ {
				resp := propServeKm1456(t, s, 24)
				if got := propCounts1456(resp); got != counts {
					t.Fatalf("counts changed by the move:\n got %s\nwas %s", got, counts)
				}
				e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
				if e == nil || e.Km != c.shown || resp.TopEdges[0].Km != c.shown {
					t.Fatalf("the moved link is listed first at %v km: %+v", c.shown, resp.TopEdges)
				}
				if l := resp.LongestLink; l == nil || l.Km != wantMax {
					t.Fatalf("ask %d: longest link %+v, want %v km", ask, l, wantMax)
				}
				if b := resp.Buckets[21]; b.MaxKm != wantMax || b.Edges != 2 {
					t.Fatalf("the hour of both links: %+v, want maxKm %v", b, wantMax)
				}
			}
		})
	}
}
