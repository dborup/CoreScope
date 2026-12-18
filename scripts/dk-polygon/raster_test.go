package main

import (
	"math"
	"testing"

	"github.com/meshcore-analyzer/geofilter"
)

// small is a test raster at the frame's origin.
var small = grid{nx: 60, ny: 50, cellKm: 0.05}

// star is a concave ring in [lat, lon], given in cell units.
func star(g grid) [][2]float64 {
	var r [][2]float64
	for k := 0; k < 14; k++ {
		a := 2 * math.Pi * float64(k) / 14
		rad := 21.3
		if k%2 == 1 {
			rad = 9.7
		}
		r = append(r, g.latLon(30.2+rad*math.Cos(a), 25.1+rad*math.Sin(a)))
	}
	return r
}

func TestFillEvenOddMatchesPointInPolygon(t *testing.T) {
	g := small
	ring := star(g)
	hole := [][2]float64{g.latLon(28, 23), g.latLon(33, 23), g.latLon(33, 27), g.latLon(28, 27)}
	mask := make([]bool, g.nx*g.ny)
	g.fillEvenOdd([][][2]float64{ring, hole}, mask)
	n := 0
	for j := 0; j < g.ny; j++ {
		for i := 0; i < g.nx; i++ {
			c := g.latLon(float64(i)+0.5, float64(j)+0.5)
			want := geofilter.PointInPolygon(c[0], c[1], ring) != geofilter.PointInPolygon(c[0], c[1], hole)
			if mask[j*g.nx+i] != want {
				t.Errorf("cell (%d,%d): fill %v, PointInPolygon %v", i, j, mask[j*g.nx+i], want)
			}
			if want {
				n++
			}
		}
	}
	if n < 100 {
		t.Fatalf("only %d cells inside", n)
	}
}

func TestEDTMatchesBruteForce(t *testing.T) {
	g := small
	mask := make([]bool, g.nx*g.ny)
	var src [][2]int
	for k := 0; k < 9; k++ {
		i, j := (k*37+5)%g.nx, (k*23+11)%g.ny
		mask[j*g.nx+i] = true
		src = append(src, [2]int{i, j})
	}
	d := g.edt(mask)
	for j := 0; j < g.ny; j++ {
		for i := 0; i < g.nx; i++ {
			best := math.Inf(1)
			for _, s := range src {
				best = math.Min(best, math.Hypot(float64(i-s[0]), float64(j-s[1])))
			}
			if math.Abs(float64(d[j*g.nx+i])-best) > 1e-4 {
				t.Fatalf("cell (%d,%d): edt %v, brute force %v", i, j, d[j*g.nx+i], best)
			}
		}
	}
	if d := g.edt(make([]bool, g.nx*g.ny)); !math.IsInf(float64(d[0]), 1) {
		t.Errorf("empty mask: %v, want +Inf", d[0])
	}
}

// Tracing a region and filling the traced ring gives the region back.
func TestTraceRoundTrip(t *testing.T) {
	g := small
	m := &cellMasks{g: g, region: make([]bool, g.nx*g.ny)}
	m.in, m.out = make([]bool, len(m.region)), make([]bool, len(m.region))
	g.fillEvenOdd([][][2]float64{star(g)}, m.region)
	if err := m.fillHolesAndSaddles(); err != nil {
		t.Fatal(err)
	}
	ring, err := m.trace()
	if err != nil {
		t.Fatal(err)
	}
	ll := make([][2]float64, len(ring))
	for k, p := range ring {
		ll[k] = g.latLon(p[0], p[1])
	}
	back := make([]bool, len(m.region))
	g.fillEvenOdd([][][2]float64{ll}, back)
	for c := range back {
		if back[c] != m.region[c] {
			t.Fatalf("cell %d: traced %v, region %v", c, back[c], m.region[c])
		}
	}
	// counter-clockwise: positive shoelace area
	area := 0.0
	for k := range ring {
		a, b := ring[k], ring[(k+1)%len(ring)]
		area += a[0]*b[1] - b[0]*a[1]
	}
	if area <= 0 {
		t.Errorf("trace is clockwise (area %v)", area)
	}
}

func TestSelfIntersection(t *testing.T) {
	square := [][2]float64{{0, 0}, {0, 1}, {1, 1}, {1, 0}}
	if _, _, bad := selfIntersection(square); bad {
		t.Errorf("square reported as crossing")
	}
	bow := [][2]float64{{0, 0}, {1, 1}, {0, 1}, {1, 0}}
	if _, _, bad := selfIntersection(bow); !bad {
		t.Errorf("bow tie not reported")
	}
	spike := [][2]float64{{0, 0}, {0, 2}, {0, 1}, {1, 1}, {1, 0}}
	if _, _, bad := selfIntersection(spike); !bad {
		t.Errorf("spike not reported")
	}
}
