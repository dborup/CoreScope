package dhm

import (
	"math"
	"testing"
)

// #1504: ForeignLand is the foreign polygon alone, without Covers' extent.
func TestForeignLand1504(t *testing.T) {
	for _, c := range []struct {
		name string
		p    LatLon
		want bool
	}{
		{"Flensburg", flensburg, true},
		{"Malmö", malmo, true},
		{"Germany 2 km south of Padborg", LatLon{54.8083, 9.3500}, true},
		{"Padborg", LatLon{54.8256, 9.3640}, false},
		{"Copenhagen", copenhagen, false},
		{"Rønne", ronne, false},
		{"Skagen harbour, off the DAGI coast", LatLon{57.7150, 10.5938}, false},
		{"Aarhus Bugt", LatLon{56.1500, 10.3000}, false},
		// Outside RasterExtent: not covered, and not foreign either.
		{"North Sea, 60 km off Hvide Sande", LatLon{56.0000, 7.1500}, false},
	} {
		e, n := ToUTM32(c.p.Lat, c.p.Lon)
		if got := ForeignLand(e, n); got != c.want {
			t.Errorf("%s: ForeignLand = %v, want %v", c.name, got, c.want)
		}
	}
	for _, p := range [][2]float64{{math.NaN(), 6200000}, {600000, math.NaN()}, {math.Inf(1), 6200000}} {
		if ForeignLand(p[0], p[1]) {
			t.Errorf("ForeignLand(%v, %v) = true", p[0], p[1])
		}
	}
}
