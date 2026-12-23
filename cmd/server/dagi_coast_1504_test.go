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
	"slices"
	"sort"
	"sync"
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
	// Every (kommune, postnummer filter key) pair a point just inland of a
	// coast edge has, at a quarter, half and three quarters along it.
	pl := &idx.layers[DagiPostnummer]
	type shorePair struct {
		kommune int32
		key     string
	}
	shorePairs := map[shorePair]bool{}
	for _, e := range edges {
		dx, dy := float64(e[2]-e[0]), float64(e[3]-e[1])
		l := math.Hypot(dx, dy)
		for _, f := range []float64{0.25, 0.5, 0.75} {
			mx, my := float64(e[0])+f*dx, float64(e[1])+f*dy
			for _, side := range []float64{3, -3} {
				x, y := mx-side*dy/l, my+side*dx/l
				if k, pn := kl.find(x, y), pl.find(x, y); k >= 0 && pn >= 0 {
					shorePairs[shorePair{k, pl.features[pn].key}] = true
				}
			}
		}
	}
	step := max(1, len(edges)/6000)
	var nodes []nodeInfo
	offshore, placed, foreign, beyond, noPostnummer := 0, 0, 0, 0, 0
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
				for _, l := range []DagiLayer{DagiKommune, DagiLandsdel, DagiRegion} {
					if _, ok := idx.memberKey(at, l); !ok {
						t.Errorf("%.5f,%.5f within the tolerance: no %s", lat, lon, l)
					}
				}
				// The postnummer is one with land in the kommune, on the
				// kommune's own shore, or none (#1504 review F1).
				switch pn := at[DagiPostnummer]; {
				case pn < 0:
					noPostnummer++
				case !shorePairs[shorePair{at[DagiKommune], pl.features[pn].key}]:
					t.Errorf("%.5f,%.5f: kommune %s with postnummer %s, a pair no shore point has", lat, lon,
						kl.features[at[DagiKommune]].area.Code, pl.features[pn].key)
				}
			case outside:
				beyond++
				if at != [dagiLayerCount]int32{-1, -1, -1, -1} {
					t.Errorf("%.5f,%.5f beyond the tolerance got %v", lat, lon, at)
				}
			}
		}
	}
	t.Logf("coast edges %d (every %d): samples %d, offshore %d, placed %d (%d without a postnummer), foreign %d, beyond %d",
		len(edges), step, len(nodes), offshore, placed, noPostnummer, foreign, beyond)
	if noPostnummer > dagiCoast1504NoPostnummer {
		t.Errorf("%d placed samples without a postnummer, want at most %d", noPostnummer, dagiCoast1504NoPostnummer)
	}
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

// dagiCoast1504NoPostnummer pins the coast-grid samples placed in a kommune
// with no postnummer of that kommune within dagiCoastKm (coastPostnummer).
const dagiCoast1504NoPostnummer = 2

// #1504 review F1: where a kommune border meets the coast, the nearest
// postnummer can be the neighbour kommune's (the postnummer layer is
// simplified at 225 m, the kommune layer at 60 m). A coast position gets a
// postnummer with land in its own kommune: Kolding Fjord got Kolding
// Kommune with 7000 Fredericia, Flensborg Fjord Sønderborg with 6340
// Kruså (Aabenraa Kommune). Golden codes: the town postnumre of the
// picked kommune's shore there.
func TestDagiCoast1504PostnummerOfKommune(t *testing.T) {
	idx := dagiTestIndex(t)
	kl, pl := &idx.layers[DagiKommune], &idx.layers[DagiPostnummer]
	for _, c := range []struct {
		name               string
		lat, lon           float64
		kommune, neighbour string // the plain nearest postnummer is the neighbour's
		want               string
	}{
		{"Kolding Fjord", 55.5251, 9.5731, "0621", "7000", "6000"},
		{"Flensborg Fjord", 54.8761, 9.5261, "0540", "6340", "6300"},
	} {
		t.Run(c.name, func(t *testing.T) {
			x, y, _ := idx.units(c.lat, c.lon)
			if kl.find(x, y) >= 0 {
				t.Fatalf("precondition: in a kommune polygon")
			}
			if i := pl.nearest(c.lat, c.lon, x, y, dagiCoastKm, idx.quantum); i < 0 || pl.features[i].key != c.neighbour {
				t.Fatalf("precondition: the nearest postnummer is not %s", c.neighbour)
			}
			got := dagiCodesOf(idx.Lookup(c.lat, c.lon))
			if got.kommune != c.kommune || got.postnummer != c.want {
				t.Errorf("Lookup = %+v, want kommune %s postnummer %s", got, c.kommune, c.want)
			}
			if area, ok := idx.gpsPostnummer(c.lat, c.lon); !ok || area.Code != c.want {
				t.Errorf("gpsPostnummer = %+v %v, want %s", area, ok, c.want)
			}
		})
	}
}

// #1504 review F3: a coast position with no postnummer of its kommune
// within dagiCoastKm gets none: no wider search, as a land position in a
// gap of the postnummer layer gets none. Off Struer Kommune's shore at
// Oddesund, the nearest postnummer is 7760 Hurup Thy (Thisted Kommune)
// and Struer's 7790 Thyholm is some 300 m farther.
func TestDagiCoast1504NoWiderPostnummer(t *testing.T) {
	idx := dagiTestIndex(t)
	kl, pl := &idx.layers[DagiKommune], &idx.layers[DagiPostnummer]
	lat, lon := 56.67698, 8.40761
	x, y, _ := idx.units(lat, lon)
	k := kl.nearest(lat, lon, x, y, dagiCoastKm, idx.quantum)
	if kl.find(x, y) >= 0 || k < 0 || kl.features[k].area.Code != "0671" {
		t.Fatalf("precondition: not just off Struer Kommune")
	}
	if i := pl.nearest(lat, lon, x, y, dagiCoastKm, idx.quantum); i < 0 || pl.features[i].key != "7760" {
		t.Fatalf("precondition: the nearest postnummer is not 7760")
	}
	member := pl.Grid.NearestWhere(lat, lon, x, y, 1, idx.quantum,
		func(i int32) *dagi.Shape { return &pl.features[i].Shape },
		func(a, b int32) bool { return a < b },
		func(i int32) bool { return slices.Contains(idx.postnummerKommuner[i](), k) })
	if member < 0 || pl.features[member].key != "7790" || pl.nearest(lat, lon, x, y, dagiCoastKm, idx.quantum) == member {
		t.Fatalf("precondition: Struer's 7790 is not the nearest of its postnumre, beyond the strip")
	}
	want := dagiCodes{kommune: "0671", landsdel: dagiLandsdelVestjylland, region: "1082"}
	if got := dagiCodesOf(idx.Lookup(lat, lon)); got != want {
		t.Errorf("Lookup = %+v, want %+v", got, want)
	}
	if area, ok := idx.gpsPostnummer(lat, lon); ok {
		t.Errorf("gpsPostnummer = %+v, want none", area)
	}
}

// #1504 review F4: an observer inside a kommune polygon but in a gap of
// the postnummer layer still gets the nearest code (gapPostnummer), while
// locate and the filters give it none. Near Højer, Tønder Kommune.
func TestDagiCoast1504GPSPostnummerGap(t *testing.T) {
	idx := dagiTestIndex(t)
	kl, pl := &idx.layers[DagiKommune], &idx.layers[DagiPostnummer]
	lat, lon := 54.89360, 8.76834
	x, y, _ := idx.units(lat, lon)
	if k := kl.find(x, y); k < 0 || kl.features[k].area.Code != "0550" || pl.find(x, y) >= 0 {
		t.Fatalf("precondition: not in Tønder Kommune in a gap of the postnummer layer")
	}
	if got := dagiCodesOf(idx.Lookup(lat, lon)); got.kommune != "0550" || got.postnummer != "" {
		t.Errorf("Lookup = %+v, want kommune 0550 and no postnummer", got)
	}
	if area, ok := idx.gpsPostnummer(lat, lon); !ok || area.Code != "6280" {
		t.Errorf("gpsPostnummer = %+v %v, want 6280", area, ok)
	}
}

// #1504 review F5: the tolerance itself, by behaviour. In Storebælt off
// Slagelse Kommune, 275–295 m from the nearest kommune and not on foreign
// land: unplaced, on the server and in the ingestor's snapshot.
func TestDagiCoast1504BeyondTolerance(t *testing.T) {
	idx := dagiTestIndex(t)
	kl := &idx.layers[DagiKommune]
	lat, lon := 55.19809, 11.40178
	x, y, _ := idx.units(lat, lon)
	k := kl.nearest(lat, lon, x, y, 0.295, idx.quantum)
	if kl.find(x, y) >= 0 || k < 0 || kl.features[k].area.Code != "0330" || kl.nearest(lat, lon, x, y, 0.275, idx.quantum) >= 0 {
		t.Fatalf("precondition: not 275–295 m off Slagelse Kommune")
	}
	if e, n := dhm.ToUTM32(lat, lon); dhm.ForeignLand(e, n) {
		t.Fatalf("precondition: on foreign land")
	}
	if got := dagiCodesOf(idx.Lookup(lat, lon)); got != (dagiCodes{}) {
		t.Errorf("Lookup = %+v, want none", got)
	}
	if area, ok := idx.gpsPostnummer(lat, lon); ok {
		t.Errorf("gpsPostnummer = %+v, want none", area)
	}
	places, err := dagi.DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := places.Locate(lat, lon); !ok || got != (dagi.Place{}) {
		t.Errorf("Places.Locate = %+v %v, want none", got, ok)
	}
}

// The kommuner a postnummer key has land in (postnummerKommuner): a
// postnummer reaching a few metres into a neighbour kommune (the two
// layers' simplification) does not count there, and one whose vertices
// all lie near a kommune border still counts in its own (its label
// point). Every key has a kommune.
func TestDagiCoast1504PostnummerKommuner(t *testing.T) {
	idx := dagiTestIndex(t)
	kl, pl := &idx.layers[DagiKommune], &idx.layers[DagiPostnummer]
	codes := func(key string) []string {
		var out []string
		for _, k := range idx.postnummerKommuner[pl.members(key)[0]]() {
			out = append(out, kl.features[k].area.Code)
		}
		return out
	}
	for _, c := range []struct {
		key, in, notIn string
	}{
		{"7000", "0607", "0621"}, // Fredericia: not Kolding
		{"6340", "0580", "0540"}, // Kruså: Aabenraa, not Sønderborg
		{"6000", "0621", ""},     // Kolding
		{"6300", "0540", ""},     // Gråsten: Sønderborg
		{"2730", "0163", ""},     // Herlev: every vertex near a kommune border
		{"1550", "0101", ""},     // København V: a street-postcode group
		// Pins of the depth itself (dagiPostnummerDepthKm = 0.3).
		{"2100", "0101", "0157"}, // København Ø: at 0.25 km also Gentofte
		{"4160", "0320", ""},     // Herlufmagle: at 0.4 km no longer Faxe
		{"2650", "0153", ""},     // Hvidovre: at 0.4 km no longer Brøndby
	} {
		got := codes(c.key)
		if !slices.Contains(got, c.in) || (c.notIn != "" && slices.Contains(got, c.notIn)) {
			t.Errorf("%s: kommuner %v, want %s and not %q", c.key, got, c.in, c.notIn)
		}
	}
	for i := range pl.features {
		if len(idx.postnummerKommuner[i]()) == 0 {
			t.Errorf("postnummer %s (%s): no kommune", pl.features[i].area.Code, pl.features[i].key)
		}
	}
}

// The land sets are worked out on first use, and the requests that need one
// first can come at the same time: run with -race (CI does).
func TestDagiCoast1504ConcurrentFirstUse(t *testing.T) {
	idx, err := loadDagiIndex(dagiAssets, "dagi")
	if err != nil {
		t.Fatal(err)
	}
	want := dagiTestIndex(t)
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i, kommuner := range idx.postnummerKommuner {
				if got := kommuner(); !slices.Equal(got, want.postnummerKommuner[i]()) {
					t.Errorf("postnummer feature %d: kommuner %v", i, got)
				}
			}
		}()
	}
	wg.Wait()
}
