package main

// #1504 — a node on a pier, in a harbour or on reclaimed land just off the
// simplified kommune coast gets the nearest kommune (and its landsdel,
// region and a postnummer) within dagiCoastKm, in locate() itself, so the
// filters, the node page's place, the Areas counts and "Find your area"
// all agree. The German side of the land border, Sweden and the open sea
// do not.

import (
	"fmt"
	"math"
	"sort"
	"testing"

	"github.com/meshcore-analyzer/dagi"
	"github.com/meshcore-analyzer/dhm"
)

// Real harbour positions in no kommune polygon (the asset's 60 m
// simplification moved the coast inland of them), each 50–200 m off it.
var dagiCoast1504Harbours = []struct {
	name     string
	lat, lon float64
	want     dagiCodes
}{
	{"Aarhus Ø", 56.1600, 10.2306, dagiCodes{"0751", dagiLandsdelOestjylland, "1082", "8000"}},
	{"Rønne harbour", 55.0991, 14.6892, dagiCodes{"0400", dagiLandsdelBornholm, "1084", "3700"}},
	{"Skagen harbour", 57.7150, 10.5938, dagiCodes{"0813", dagiLandsdelNordjylland, "1081", "9990"}},
	{"Skagen, #740's coast node", 57.7118, 10.58, dagiCodes{"0813", dagiLandsdelNordjylland, "1081", "9990"}},
}

// dagiCoast1504PadborgDE is in Germany, south of the land border at
// Padborg and within dagiCoastKm of the Danish kommune Aabenraa.
var dagiCoast1504PadborgDE = [2]float64{54.8083, 9.3500}

func TestDagiCoast1504Harbours(t *testing.T) {
	idx := dagiTestIndex(t)
	kl := &idx.layers[DagiKommune]
	for _, c := range dagiCoast1504Harbours {
		t.Run(c.name, func(t *testing.T) {
			x, y, _ := idx.units(c.lat, c.lon)
			if kl.find(x, y) >= 0 {
				t.Fatalf("precondition: %v, %v is inside a kommune polygon", c.lat, c.lon)
			}
			if kl.nearest(c.lat, c.lon, x, y, 0.05, idx.quantum) >= 0 || kl.nearest(c.lat, c.lon, x, y, 0.2, idx.quantum) < 0 {
				t.Fatalf("precondition: %v, %v is not 50–200 m off the kommune coast", c.lat, c.lon)
			}
			if got := dagiCodesOf(idx.Lookup(c.lat, c.lon)); got != c.want {
				t.Errorf("Lookup = %+v, want %+v", got, c.want)
			}
			at := idx.locate(c.lat, c.lon)
			for l := DagiLayer(0); l < dagiLayerCount; l++ {
				if _, ok := idx.memberKey(at, l); !ok {
					t.Errorf("no %s filter key", l)
				}
			}
			// The observer's GPS postnummer is the same answer.
			if area, ok := idx.gpsPostnummer(c.lat, c.lon); !ok || area.Code != c.want.postnummer {
				t.Errorf("gpsPostnummer = %+v %v, want %s", area, ok, c.want.postnummer)
			}
		})
	}
}

func TestDagiCoast1504Refused(t *testing.T) {
	idx := dagiTestIndex(t)
	kl := &idx.layers[DagiKommune]
	// The German side of Padborg is the case: within the tolerance of a
	// Danish kommune, refused only because it is on foreign land.
	p := dagiCoast1504PadborgDE
	x, y, _ := idx.units(p[0], p[1])
	if kl.find(x, y) >= 0 || kl.nearest(p[0], p[1], x, y, dagiCoastKm, idx.quantum) < 0 {
		t.Fatalf("precondition: Padborg DE %v is not just outside a kommune", p)
	}
	if e, n := dhm.ToUTM32(p[0], p[1]); !dhm.ForeignLand(e, n) {
		t.Fatalf("precondition: Padborg DE %v is not on foreign land", p)
	}
	for _, c := range []struct {
		name     string
		lat, lon float64
	}{
		{"Padborg, German side", p[0], p[1]},
		{"Flensburg", 54.7833, 9.4333},
		{"Malmö", 55.6050, 13.0038},
		{"Helsingborg", 56.0465, 12.6945},
		{"North Sea, 56N 7E", 56.0, 7.0},
		{"2.5 km off Hvide Sande", 56.0045, 8.0900},
		{"Kattegat west of Anholt", 56.6, 12.0},
		{"Between Bornholm and Christiansø", 55.2500, 15.1000},
	} {
		if got := dagiCodesOf(idx.Lookup(c.lat, c.lon)); got != (dagiCodes{}) {
			t.Errorf("%s: Lookup = %+v, want none", c.name, got)
		}
		if area, ok := idx.gpsPostnummer(c.lat, c.lon); ok {
			t.Errorf("%s: gpsPostnummer = %+v, want none", c.name, area)
		}
	}
}

// Every kommune lies in exactly one landsdel and region (one topology), so
// a coast position takes them from its kommune.
func TestDagiCoast1504KommuneParents(t *testing.T) {
	idx := dagiTestIndex(t)
	kl, ll, rl := &idx.layers[DagiKommune], &idx.layers[DagiLandsdel], &idx.layers[DagiRegion]
	if len(idx.kommuneParent) != len(kl.features) {
		t.Fatalf("%d parents for %d kommuner", len(idx.kommuneParent), len(kl.features))
	}
	for i := range kl.features {
		f := &kl.features[i]
		par := idx.kommuneParent[i]
		if par[0] < 0 || par[1] < 0 {
			t.Errorf("kommune %s: parents %v", f.area.Code, par)
			continue
		}
		if got := rl.features[par[1]].area.Code; got != f.region {
			t.Errorf("kommune %s: region %s, want %s", f.area.Code, got, f.region)
		}
		// Every vertex of the kommune is in (or on) its landsdel and region.
		for _, s := range f.Segs {
			if !ll.features[par[0]].Contains(s.X0, s.Y0) || !rl.features[par[1]].Contains(s.X0, s.Y0) {
				t.Errorf("kommune %s: vertex %v,%v outside its parents", f.area.Code, s.X0, s.Y0)
				break
			}
		}
	}
}

// The dense coast grid: points off every kommune coast edge at 5 m to
// 400 m. A point in no kommune gets one exactly when it is within
// dagiCoastKm of a kommune and not on foreign land; a placed point has all
// four layers; and every node's place names only areas whose filter lists
// it, and every filter that lists it is named by its place.
func TestDagiCoast1504CoastGrid(t *testing.T) {
	idx := dagiTestIndex(t)
	kl := &idx.layers[DagiKommune]
	var edges [][4]int64
	for e, n := range dagiTestEdges(t, DagiKommune) {
		if n == 1 {
			edges = append(edges, e)
		}
	}
	sort.Slice(edges, func(i, j int) bool {
		a, b := edges[i], edges[j]
		for k := range a {
			if a[k] != b[k] {
				return a[k] < b[k]
			}
		}
		return false
	})
	step := max(1, len(edges)/6000)
	var nodes []nodeInfo
	offshore, placed, foreign, beyond := 0, 0, 0, 0
	for ei := 0; ei < len(edges); ei += step {
		e := edges[ei]
		mx, my := float64(e[0]+e[2])/2, float64(e[1]+e[3])/2
		dx, dy := float64(e[2]-e[0]), float64(e[3]-e[1])
		l := math.Hypot(dx, dy)
		nx, ny := -dy/l, dx/l
		if kl.find(mx+3*nx, my+3*ny) < 0 { // point the normal out to sea
			nx, ny = -nx, -ny
		}
		mx, my = mx-0.5, my-0.5 // off the vertex grid
		for _, d := range []float64{8, 80, 200, 300, 380, 600} {
			x, y := mx-d*nx, my-d*ny
			lat, lon := y*idx.quantum, x*idx.quantum
			nodes = append(nodes, nodeInfo{PublicKey: fmt.Sprintf("%064x", len(nodes)), Lat: lat, Lon: lon, HasGPS: true})
			if kl.find(x, y) >= 0 {
				continue // a strait or a fjord narrower than d
			}
			offshore++
			at := idx.locate(lat, lon)
			e, n := dhm.ToUTM32(lat, lon)
			isForeign := dhm.ForeignLand(e, n)
			inside := kl.nearest(lat, lon, x, y, dagiCoastKm-0.002, idx.quantum) >= 0
			outside := kl.nearest(lat, lon, x, y, dagiCoastKm+0.002, idx.quantum) < 0
			switch {
			case isForeign:
				foreign++
				if at[DagiKommune] >= 0 {
					t.Errorf("%.5f,%.5f on foreign land got kommune %s", lat, lon, kl.features[at[DagiKommune]].area.Code)
				}
			case inside:
				placed++
				for l := DagiLayer(0); l < dagiLayerCount; l++ {
					if _, ok := idx.memberKey(at, l); !ok {
						t.Errorf("%.5f,%.5f within the tolerance: no %s", lat, lon, l)
					}
				}
			case outside:
				beyond++
				if at != [dagiLayerCount]int32{-1, -1, -1, -1} {
					t.Errorf("%.5f,%.5f beyond the tolerance got %v", lat, lon, at)
				}
			}
		}
	}
	t.Logf("coast edges %d (every %d): samples %d, offshore %d, placed %d, foreign %d, beyond %d",
		len(edges), step, len(nodes), offshore, placed, foreign, beyond)
	if placed < 5000 || beyond < 5000 || foreign < 20 {
		t.Errorf("thin grid: placed %d, beyond %d, foreign %d", placed, beyond, foreign)
	}

	// The ingestor's daily snapshot (dagi.Places, #1038) places every
	// sample in the same kommune and region.
	places, err := dagi.DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	for i := range nodes {
		n := &nodes[i]
		at := idx.locate(n.Lat, n.Lon)
		wantK, _ := idx.memberKey(at, DagiKommune)
		wantR, _ := idx.memberKey(at, DagiRegion)
		if got, _ := places.Locate(n.Lat, n.Lon); got.Kommune != wantK || got.Region != wantR {
			t.Fatalf("%.5f,%.5f: places %+v, server kommune %q region %q", n.Lat, n.Lon, got, wantK, wantR)
		}
	}

	m := newDagiMembership(idx)
	m.Refresh(nodes)
	snap := m.Snapshot()
	inLayer := func(l DagiLayer, pk string) int {
		c := 0
		for _, set := range snap.members[l] {
			if _, ok := set[pk]; ok {
				c++
			}
		}
		return c
	}
	withPlace := 0
	for i := range nodes {
		n := &nodes[i]
		np := snap.NodePlace(n.PublicKey, n.Lat, n.Lon)
		if np == nil {
			if inLayer(DagiKommune, n.PublicKey) != 0 {
				t.Errorf("%.5f,%.5f: in a kommune filter without a place", n.Lat, n.Lon)
			}
			continue
		}
		withPlace++
		if !snap.Contains(DagiKommune, np.Kommune.Code, n.PublicKey) || inLayer(DagiKommune, n.PublicKey) != 1 {
			t.Errorf("%.5f,%.5f: kommune %s does not list the node alone", n.Lat, n.Lon, np.Kommune.Code)
		}
		// A point on land can be in a pinned gap of the postnummer layer
		// (dagiCoastPostnrGap): no postnummer, and no postnummer filter.
		if np.Postnummer == nil {
			if inLayer(DagiPostnummer, n.PublicKey) != 0 {
				t.Errorf("%.5f,%.5f: in a postnummer filter without one in its place", n.Lat, n.Lon)
			}
		} else if !snap.Contains(DagiPostnummer, np.Postnummer.Code, n.PublicKey) || inLayer(DagiPostnummer, n.PublicKey) != 1 {
			t.Errorf("%.5f,%.5f: postnummer %+v does not list the node alone", n.Lat, n.Lon, np.Postnummer)
		}
		p, _ := snap.Place(n.PublicKey)
		if p.Region == nil || !snap.Contains(DagiRegion, p.Region.Code, n.PublicKey) ||
			p.Landsdel == nil || !snap.Contains(DagiLandsdel, p.Landsdel.Code, n.PublicKey) {
			t.Errorf("%.5f,%.5f: place %+v not in its region and landsdel filters", n.Lat, n.Lon, p)
		}
		// The region is the kommune's.
		if ki := idx.layers[DagiKommune].byCode[np.Kommune.Code]; p.Region != nil && idx.layers[DagiKommune].features[ki].region != p.Region.Code {
			t.Errorf("%.5f,%.5f: region %s is not kommune %s's", n.Lat, n.Lon, p.Region.Code, np.Kommune.Code)
		}
	}
	if withPlace < placed {
		t.Errorf("%d nodes with a place, fewer than the %d placed offshore samples", withPlace, placed)
	}
}

// The membership refresh places a harbour node in the filters, the
// German-side node in none.
func TestDagiCoast1504Membership(t *testing.T) {
	idx := dagiTestIndex(t)
	nodes := []nodeInfo{{PublicKey: "de", Lat: dagiCoast1504PadborgDE[0], Lon: dagiCoast1504PadborgDE[1], HasGPS: true}}
	for i, c := range dagiCoast1504Harbours {
		nodes = append(nodes, nodeInfo{PublicKey: fmt.Sprint("h", i), Lat: c.lat, Lon: c.lon, HasGPS: true})
	}
	m := newDagiMembership(idx)
	m.Refresh(nodes)
	for i, c := range dagiCoast1504Harbours {
		pk := fmt.Sprint("h", i)
		if !m.Contains(DagiKommune, c.want.kommune, pk) || !m.Contains(DagiRegion, c.want.region, pk) ||
			!m.Contains(DagiLandsdel, c.want.landsdel, pk) || !m.Contains(DagiPostnummer, c.want.postnummer, pk) {
			t.Errorf("%s: not in its filters", c.name)
		}
		if !idx.positionMatches(c.lat, c.lon, dagiSelection{DagiKommune: c.want.kommune}) {
			t.Errorf("%s: positionMatches refuses its kommune", c.name)
		}
	}
	if p, _ := m.Place("de"); p != (DagiPlace{}) {
		t.Errorf("Padborg DE: place %+v", p)
	}
}
