package main

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"sync"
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

// generated runs the generator once for the whole test binary.
var generated = sync.OnceValues(func() ([]byte, error) { return generate(defaultInputs()) })

func mustGenerate(t *testing.T) []byte {
	t.Helper()
	b, err := generated()
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	return b
}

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

// inDagi is the even-odd test over every kommune ring: the kommuner do not
// overlap, so a shared border counts twice and cancels.
func inDagi(lat, lon float64, rings [][][2]float64) bool {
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
		if !inDagi(p.Lat, p.Lon, rings) {
			if d := distToRingsKm(p.Lat, p.Lon, rings); d > 0.5 {
				t.Errorf("Danish fixture %s (%.4f, %.4f) is %.2f km from DAGI land", p.Name, p.Lat, p.Lon, d)
			}
		}
	}
	for _, p := range foreignPoints {
		if inDagi(p.Lat, p.Lon, rings) {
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

// (e) the output is deterministic and the checked-in file is current.
func TestDeterministicAndCurrent(t *testing.T) {
	a := mustGenerate(t)
	b, err := generate(defaultInputs())
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	if !bytes.Equal(a, b) {
		t.Fatalf("two runs differ")
	}
	cur, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read %s: %v", outPath, err)
	}
	if !bytes.Equal(a, cur) {
		t.Errorf("%s is stale: run cd scripts/dk-polygon && go run .", outPath)
	}
}

// The coast keeps about 1.5 km of sea: every DAGI vertex that is not
// near foreign land (where the median line or the land border rules)
// is at least 1.45 km from the ring.
func TestCoastalMargin(t *testing.T) {
	pf := readOutput(t)
	rings := loadKommuneRings(t)
	foreign, err := loadForeignRings(defaultInputs().Foreign)
	if err != nil {
		t.Fatalf("load foreign land: %v", err)
	}
	fidx := newEdgeIndex(foreign, 0.1)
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

// No margin at the land border: every ring vertex in the border strip
// lies within 0.2 km of DAGI land, so German land next to the border
// stays outside.
func TestLandBorderFollowsDagi(t *testing.T) {
	pf := readOutput(t)
	rings := loadKommuneRings(t)
	n := 0
	for _, p := range pf.Polygon {
		if p[0] < 54.78 || p[0] > 54.92 || p[1] < 8.70 || p[1] > 9.41 {
			continue
		}
		n++
		if inDagi(p[0], p[1], rings) {
			continue
		}
		if d := distToRingsKm(p[0], p[1], rings); d > 0.2 {
			t.Errorf("border vertex (%.5f, %.5f) is %.3f km into Germany", p[0], p[1], d)
		}
	}
	if n < 10 {
		t.Errorf("only %d ring vertices along the land border", n)
	}
}
