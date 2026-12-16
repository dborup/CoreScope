package main

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"testing"

	"github.com/meshcore-analyzer/geofilter"
)

// namedPoint is a place the polygon must put inside (Danish) or outside
// (foreign). Coordinates are approximate town or landmark positions; the
// fixture tests below check them against DAGI, so a wrong coordinate
// fails the fixture rather than passing silently.
type namedPoint struct {
	Name     string
	Lat, Lon float64
}

var danishPoints = []namedPoint{
	{"Skagen", 57.7209, 10.5839},
	{"Grenen", 57.7400, 10.6360},
	{"Hanstholm", 57.1170, 8.6200},
	{"Thyborøn", 56.6990, 8.2120},
	{"Blåvandshuk", 55.5580, 8.0830},
	{"Fanø, Nordby", 55.4450, 8.3990},
	{"Fanø, Sønderho", 55.3520, 8.4730},
	{"Mandø", 55.2770, 8.5560},
	{"Rømø, Lakolk", 55.1460, 8.4970},
	{"Rømø, Havneby", 55.0880, 8.5650},
	{"Tønder", 54.9333, 8.8667},
	{"Møgeltønder", 54.9380, 8.8040},
	{"Padborg", 54.8260, 9.3640},
	{"Kruså", 54.8500, 9.4020},
	{"Kollund", 54.8370, 9.4560},
	{"Sønderborg", 54.9100, 9.7920},
	{"Nordborg", 55.0570, 9.7400},
	{"Ærø, Ærøskøbing", 54.8880, 10.4110},
	{"Ærø, Marstal", 54.8540, 10.5170},
	{"Lyø", 55.0440, 10.1540},
	{"Avernakø", 55.0250, 10.2700},
	{"Strynø", 54.9030, 10.6230},
	{"Bågø", 55.3080, 9.8040},
	{"Barsø", 55.1290, 9.5470},
	{"Æbelø", 55.6400, 10.1700},
	{"Endelave", 55.7570, 10.2510},
	{"Tunø", 55.9500, 10.4420},
	{"Samsø, Tranebjerg", 55.8340, 10.5960},
	{"Sejerø", 55.8800, 11.1500},
	{"Sprogø", 55.3330, 10.9700},
	{"Omø", 55.1650, 11.1430},
	{"Agersø", 55.2120, 11.1960},
	{"Fejø", 54.9450, 11.4000},
	{"Askø", 54.8920, 11.4900},
	{"Femø", 54.9720, 11.5370},
	{"Gedser", 54.5740, 11.9270},
	{"Møns Klint", 54.9650, 12.5450},
	{"Stevns Klint", 55.2900, 12.4500},
	{"Dragør", 55.5940, 12.6710},
	{"Saltholm", 55.6370, 12.7680},
	{"Helsingør", 56.0335, 12.6135},
	{"Kronborg", 56.0390, 12.6214},
	{"Gilleleje", 56.1230, 12.3100},
	{"Hesselø", 56.1969, 11.7119},
	{"Anholt, havn", 56.7172, 11.5114},
	{"Læsø, Byrum", 57.2553, 11.0006},
	{"Læsø, Østerby", 57.3200, 11.1350},
	{"Hirsholmene", 57.4850, 10.6240},
	{"Livø", 56.8830, 9.1000},
	{"Bornholm, Rønne", 55.1009, 14.7066},
	{"Bornholm, Hammeren", 55.2985, 14.7750},
	{"Bornholm, Svaneke", 55.1366, 15.1428},
	{"Bornholm, Dueodde", 54.9908, 15.0752},
	{"Christiansø", 55.3203, 15.1867},
	{"Frederiksø", 55.3214, 15.1840},
	{"Græsholm", 55.3240, 15.1730},
}

var foreignPoints = []namedPoint{
	{"Helsingborg", 56.0465, 12.6945},
	{"Helsingborg, Knutpunkten", 56.0430, 12.6950},
	{"Höganäs", 56.2000, 12.5570},
	{"Kullaberg, Kullens fyr", 56.3010, 12.4530},
	{"Mölle", 56.2820, 12.4950},
	{"Landskrona", 55.8700, 12.8300},
	{"Ven", 55.9080, 12.6920},
	{"Malmö", 55.6050, 13.0038},
	{"Malmö, Turning Torso", 55.6131, 12.9763},
	{"Falsterbo", 55.3950, 12.8180},
	{"Trelleborg", 55.3750, 13.1570},
	{"Smygehuk", 55.3380, 13.3590},
	{"Ystad", 55.4295, 13.8200},
	{"Hallands Väderö", 56.4470, 12.5600},
	{"Laholm", 56.5120, 13.0440},
	{"Halmstad", 56.6740, 12.8570},
	{"Varberg", 57.1060, 12.2500},
	{"Göteborg", 57.7070, 11.9670},
	{"Fredrikstad", 59.2180, 10.9300},
	{"Kristiansand", 58.1460, 7.9960},
	{"Mandal", 58.0290, 7.4600},
	{"Flensburg", 54.7833, 9.4333},
	{"Harrislee", 54.7990, 9.3890},
	{"Glücksburg", 54.8340, 9.5490},
	{"Süderlügum", 54.8710, 8.9140},
	{"Niebüll", 54.7880, 8.8290},
	{"Sylt, Westerland", 54.9070, 8.3100},
	{"Sylt, List", 55.0170, 8.4290},
	{"Fehmarn, Burg", 54.4370, 11.1930},
	{"Fehmarn, Puttgarden", 54.4990, 11.2230},
	{"Kiel", 54.3233, 10.1228},
	{"Rügen, Kap Arkona", 54.6790, 13.4320},
	{"Rügen, Sassnitz", 54.5160, 13.6420},
}

const outPath = "../out/dk-polygon.json"

// regenEnv turns on the one test that runs the generator. A run peaks at
// about 2.5 GB and takes from about 5 s (24-CPU workstation) to 70-90 s
// (4-vCPU VM, GitHub runner), so plain `go test` (and CI) only checks the
// checked-in file; run DK_POLYGON_REGEN=1 go test ./... after changing
// the generator or its inputs.
const regenEnv = "DK_POLYGON_REGEN"

func readOutput(t *testing.T) polygonFile {
	t.Helper()
	b, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read %s: %v (run: cd scripts/dk-polygon && go run .)", outPath, err)
	}
	var pf polygonFile
	if err := json.Unmarshal(b, &pf); err != nil {
		t.Fatalf("parse %s: %v", outPath, err)
	}
	return pf
}

func config(pf polygonFile) *geofilter.Config {
	return &geofilter.Config{Polygon: pf.Polygon, BufferKm: pf.BufferKm}
}

func loadKommuneRings(t *testing.T) [][][2]float64 {
	t.Helper()
	rings, err := loadDagiRings(defaultInputs().Dagi)
	if err != nil {
		t.Fatalf("load DAGI: %v", err)
	}
	return rings
}

// inRings is the even-odd test over every ring. For DAGI: the kommuner do
// not overlap, so a shared border counts twice and cancels.
func inRings(lat, lon float64, rings [][][2]float64) bool {
	in := false
	for _, r := range rings {
		if geofilter.PointInPolygon(lat, lon, r) {
			in = !in
		}
	}
	return in
}

func distToRingsKm(lat, lon float64, rings [][][2]float64) float64 {
	best := math.Inf(1)
	for _, r := range rings {
		for i := range r {
			a, b := r[i], r[(i+1)%len(r)]
			// cheap reject: more than about 0.2 degrees away in latitude
			if math.Min(a[0], b[0]) > lat+0.2 || math.Max(a[0], b[0]) < lat-0.2 {
				continue
			}
			if d := geofilter.DistToSegmentKm(lat, lon, a, b); d < best {
				best = d
			}
		}
	}
	return best
}

// The fixtures themselves: a Danish name must be on or next to DAGI land,
// a foreign one clearly off it.
func TestFixturesAgainstDagi(t *testing.T) {
	rings := loadKommuneRings(t)
	for _, p := range danishPoints {
		if !inRings(p.Lat, p.Lon, rings) {
			if d := distToRingsKm(p.Lat, p.Lon, rings); d > 0.5 {
				t.Errorf("Danish fixture %s (%.4f, %.4f) is %.2f km from DAGI land", p.Name, p.Lat, p.Lon, d)
			}
		}
	}
	for _, p := range foreignPoints {
		if inRings(p.Lat, p.Lon, rings) {
			t.Errorf("foreign fixture %s (%.4f, %.4f) is in a DAGI kommune", p.Name, p.Lat, p.Lon)
			continue
		}
		if d := distToRingsKm(p.Lat, p.Lon, rings); d < 1 {
			t.Errorf("foreign fixture %s (%.4f, %.4f) is only %.2f km from DAGI land", p.Name, p.Lat, p.Lon, d)
		}
	}
}

// (a) every DAGI kommune ring vertex is inside.
func TestEveryDagiVertexInside(t *testing.T) {
	gf := config(readOutput(t))
	rings := loadKommuneRings(t)
	n, bad := 0, 0
	for _, r := range rings {
		for _, v := range r {
			n++
			if !geofilter.PassesFilter(v[0], v[1], gf) {
				bad++
				if bad <= 10 {
					t.Errorf("DAGI vertex (%.5f, %.5f) is outside", v[0], v[1])
				}
			}
		}
	}
	if bad > 0 {
		t.Errorf("%d of %d DAGI vertices outside", bad, n)
	}
	if n < 30000 {
		t.Errorf("only %d DAGI vertices read", n)
	}
}

// (b) every named Danish point is inside.
func TestDanishPointsInside(t *testing.T) {
	gf := config(readOutput(t))
	for _, p := range danishPoints {
		if !geofilter.PassesFilter(p.Lat, p.Lon, gf) {
			t.Errorf("%s (%.4f, %.4f) is outside", p.Name, p.Lat, p.Lon)
		}
	}
}

// (c) every named foreign point is outside.
func TestForeignPointsOutside(t *testing.T) {
	gf := config(readOutput(t))
	for _, p := range foreignPoints {
		if geofilter.PassesFilter(p.Lat, p.Lon, gf) {
			t.Errorf("%s (%.4f, %.4f) is inside", p.Name, p.Lat, p.Lon)
		}
	}
}

// (d) one ring of 200 to 500 points, no buffer, no repeated closing vertex.
func TestPointCountAndShape(t *testing.T) {
	pf := readOutput(t)
	n := len(pf.Polygon)
	if n < 200 || n > 500 {
		t.Errorf("polygon has %d points, want 200..500", n)
	}
	if pf.BufferKm != 0 {
		t.Errorf("bufferKm = %v, want 0", pf.BufferKm)
	}
	if n > 0 && pf.Polygon[0] == pf.Polygon[n-1] {
		t.Errorf("closing vertex repeated; the ring is closed implicitly")
	}
	if i, j, ok := selfIntersection(pf.Polygon); ok {
		t.Errorf("ring is not simple: edge %d crosses edge %d", i, j)
	}
}

// (e) the checked-in file is current: one fresh run writes it byte for
// byte. The file came from another process, so this also checks that the
// output is deterministic. Slow; only with DK_POLYGON_REGEN=1.
func TestDeterministicAndCurrent(t *testing.T) {
	if os.Getenv(regenEnv) != "1" {
		t.Skipf("set %s=1 to regenerate (5-90 s, 2.5 GB) and compare", regenEnv)
	}
	got, err := generate(defaultInputs())
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	cur, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read %s: %v", outPath, err)
	}
	if !bytes.Equal(got, cur) {
		t.Errorf("%s is stale: run cd scripts/dk-polygon && go run .", outPath)
	}
}

// The checked-in file is in the generator's own format, so a hand edit
// that changes its layout or precision shows up without a regeneration.
func TestCheckedInIsCanonical(t *testing.T) {
	cur, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read %s: %v", outPath, err)
	}
	if got := formatPolygon(readOutput(t).Polygon); !bytes.Equal(got, cur) {
		t.Errorf("%s is not as formatPolygon writes it: run cd scripts/dk-polygon && go run .", outPath)
	}
}

// The coast keeps about 1.5 km of sea: every DAGI vertex that is not
// near foreign land (where the median line or the land border rules)
// is at least 1.45 km from the ring.
func TestCoastalMargin(t *testing.T) {
	pf := readOutput(t)
	rings := loadKommuneRings(t)
	foreign, err := loadForeignLand(defaultInputs().Foreign)
	if err != nil {
		t.Fatalf("load foreign land: %v", err)
	}
	fidx := newEdgeIndex(foreign.Rings, 0.1)
	ridx := newEdgeIndex([][][2]float64{pf.Polygon}, 0.1)
	worst, worstAt := math.Inf(1), [2]float64{}
	for _, r := range rings {
		for _, v := range r {
			if fidx.near(v[0], v[1], 8) {
				continue
			}
			d := ridx.dist(v[0], v[1], 3)
			if d < worst {
				worst, worstAt = d, v
			}
		}
	}
	if worst < 1.45 {
		t.Errorf("DAGI vertex (%.5f, %.5f) is %.3f km from the ring, want >= 1.45", worstAt[0], worstAt[1], worst)
	}
	t.Logf("smallest coastal margin away from foreign land: %.3f km", worst)
}

// borderStrip is the stretch of the DK–DE land border, [lat0, lon0,
// lat1, lon1]: from the Wadden Sea dike to Flensborg Fjord.
var borderStrip = [4]float64{54.78, 8.70, 54.92, 9.41}

// ringsNear keeps the rings whose bounding box comes within padDeg of
// box. For a point in box, even-odd over them is even-odd over all rings,
// and the distance to them is the distance to all rings up to padDeg.
func ringsNear(rings [][][2]float64, box [4]float64, padDeg float64) [][][2]float64 {
	var out [][][2]float64
	for _, r := range rings {
		lat0, lon0, lat1, lon1 := math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)
		for _, v := range r {
			lat0, lat1 = math.Min(lat0, v[0]), math.Max(lat1, v[0])
			lon0, lon1 = math.Min(lon0, v[1]), math.Max(lon1, v[1])
		}
		if lat1 >= box[0]-padDeg && lat0 <= box[2]+padDeg && lon1 >= box[1]-padDeg && lon0 <= box[3]+padDeg {
			out = append(out, r)
		}
	}
	return out
}

// edgeSamples returns points along every edge of the closed ring, at most
// stepKm apart, that lie in box.
func edgeSamples(ring [][2]float64, box [4]float64, stepKm float64) [][2]float64 {
	in := func(p [2]float64) bool { return p[0] >= box[0] && p[0] <= box[2] && p[1] >= box[1] && p[1] <= box[3] }
	var out [][2]float64
	for k := range ring {
		a, b := ring[k], ring[(k+1)%len(ring)]
		if math.Max(a[0], b[0]) < box[0] || math.Min(a[0], b[0]) > box[2] ||
			math.Max(a[1], b[1]) < box[1] || math.Min(a[1], b[1]) > box[3] {
			continue
		}
		kmLon := kmPerDegLat * math.Cos((a[0]+b[0])/2*math.Pi/180)
		lenKm := math.Hypot((b[0]-a[0])*kmPerDegLat, (b[1]-a[1])*kmLon)
		n := int(math.Ceil(lenKm/stepKm)) + 1
		for s := 0; s < n; s++ { // b is the next edge's first sample
			t := float64(s) / float64(n)
			p := [2]float64{a[0] + t*(b[0]-a[0]), a[1] + t*(b[1]-a[1])}
			if in(p) {
				out = append(out, p)
			}
		}
	}
	return out
}

// No margin at the land border, and no more than 0.2 km into Germany:
// every point of the ring in the border strip, sampled every 10 m along
// its edges, that lies on German land (neighbour_land.txt, clipped to the
// DAGI land border) is within 0.2 km of DAGI land. Vertices alone are not
// enough: a chord between two vertices on the border can cut a corner of
// Germany.
func TestLandBorderFollowsDagi(t *testing.T) {
	pf := readOutput(t)
	dk := ringsNear(loadKommuneRings(t), borderStrip, 0.05)
	fl, err := loadForeignLand(defaultInputs().Foreign)
	if err != nil {
		t.Fatalf("load foreign land: %v", err)
	}
	fo := ringsNear(fl.Rings, borderStrip, 0)
	samples := edgeSamples(pf.Polygon, borderStrip, 0.01)
	german, bad := 0, 0
	worst, worstAt := 0.0, [2]float64{}
	for _, p := range samples {
		if inRings(p[0], p[1], dk) || !inRings(p[0], p[1], fo) {
			continue
		}
		german++
		d := distToRingsKm(p[0], p[1], dk)
		if d > worst {
			worst, worstAt = d, p
		}
		if d > 0.2 {
			bad++
			if bad <= 10 {
				t.Errorf("ring point (%.5f, %.5f) is %.3f km into Germany", p[0], p[1], d)
			}
		}
	}
	if bad > 0 {
		t.Errorf("%d of %d ring samples on German land are more than 0.2 km into it", bad, german)
	}
	if len(samples) < 2000 || german < 1000 {
		t.Errorf("only %d ring samples along the land border, %d on German land", len(samples), german)
	}
	t.Logf("%d ring samples along the land border, %d on German land; deepest %.3f km at (%.5f, %.5f)",
		len(samples), german, worst, worstAt[0], worstAt[1])
}

// The border box comes from neighbour_land.txt's header, so a rerun of
// gen-areacard-land.py with another box cannot drift from it. The want
// below is the header's box today: if it changes, regenerate (the
// slivers dropped change with it) and update want.
func TestBorderBoxFromHeader(t *testing.T) {
	fl, err := loadForeignLand(defaultInputs().Foreign)
	if err != nil {
		t.Fatalf("load foreign land: %v", err)
	}
	if want := [4]float64{54.70, 8.30, 54.95, 9.95}; fl.BorderBox != want {
		t.Errorf("border box %v, want %v (header border_box=8.3,54.7,9.95,54.95)", fl.BorderBox, want)
	}
	for _, bad := range []string{"", "8.3,54.7,9.95", "8.3,54.7,x,54.95", "9.95,54.7,8.3,54.95", "8.3,54.95,9.95,54.7"} {
		if b, err := parseBorderBox(bad); err == nil {
			t.Errorf("parseBorderBox(%q) = %v, want an error", bad, b)
		}
	}
	dir := t.TempDir()
	for name, body := range map[string]string{
		"no box":  "# extent=4,52.8,17.5,59.5\nring 1,1 2,1 2,2\n",
		"two box": "# border_box=1,1,2,2\n# border_box=1,1,2,2\nring 1,1 2,1 2,2\n",
	} {
		path := dir + "/land.txt"
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := loadForeignLand(path); err == nil {
			t.Errorf("%s: loadForeignLand accepted it", name)
		}
	}
}

// Ven and Hallands Väderö are foreign land in the raster. Natural Earth
// lacks both, so only the hand-made ellipses (foreignIslands) make them
// so, and with them the median line against Ven in the Øresund.
func TestForeignIslandsAreForeign(t *testing.T) {
	g := newGrid(0.25) // coarse: the islands are kilometres across
	fl, err := loadForeignLand(defaultInputs().Foreign)
	if err != nil {
		t.Fatalf("load foreign land: %v", err)
	}
	fo := foreignMask(g, fl, danishMask(g, loadKommuneRings(t)))
	// points on each island: its centre and offsets (km north, km east)
	// well inside its coast
	islands := []struct {
		Name     string
		Lat, Lon float64
		Offsets  [][2]float64
	}{
		{"Ven", 55.9080, 12.6920, [][2]float64{{0, 0}, {1.5, 0}, {-1.5, 0}, {0, 0.7}, {0, -0.7}}},
		{"Hallands Väderö", 56.4470, 12.5600, [][2]float64{{0, 0}, {0.5, 0}, {-0.5, 0}, {0, 0.5}, {0, -0.5}}},
	}
	for _, is := range islands {
		for _, o := range is.Offsets {
			p := [2]float64{is.Lat + o[0]/kmPerDegLat, is.Lon + o[1]/(kmPerDegLat*math.Cos(is.Lat*math.Pi/180))}
			if inRings(p[0], p[1], fl.Rings) {
				t.Errorf("%s (%.4f, %.4f) is in Natural Earth now: the ellipse may be redundant", is.Name, p[0], p[1])
			}
			x, y := g.xy(p)
			if !fo[int(math.Floor(y))*g.nx+int(math.Floor(x))] {
				t.Errorf("%s (%.4f, %.4f) is not foreign land", is.Name, p[0], p[1])
			}
		}
	}
}
