// Command dk-polygon generates one Denmark boundary polygon for geo_filter
// and areas.DK (#1342): a single ring of [lat, lon] pairs that the server's
// ray casting (internal/geofilter) reads with bufferKm 0.
//
//	cd scripts/dk-polygon && go run .
//
// writes ../out/dk-polygon.json as {"polygon": [[lat, lon], ...],
// "bufferKm": 0}. The output is deterministic; the tests check that the
// checked-in file is what the generator writes.
//
// Inputs, both already in the repo:
//   - internal/dagi/dagi/dagi-kommune.json: DAGI kommune boundaries
//     (Klimadatastyrelsen, CC BY 4.0), Christiansø included. Danish land.
//   - internal/areacard/neighbour_land.txt: Natural Earth 1:10m foreign
//     land (public domain), already clipped to the DAGI land border. Its
//     header's border_box is read too (dropBorderBoxSlivers).
//     Ven and Hallands Väderö, which that source lacks, are added as
//     hand-made ellipses (foreignIslands).
//
// Method (build.go): on a 50 m raster in a frame that is affine in
// lon/lat, so a straight edge there is a straight edge for the ray
// casting too:
//  1. Danish land grown by OutlineKm, closed with BridgeKm so sea gaps
//     between land parts close, and cut at the median line against
//     foreign land.
//  2. Islands still apart (Anholt, Hesselø, Bornholm) joined by
//     corridors along a minimum spanning tree of sea routes; holes
//     filled.
//  3. The outline traced and simplified greedily: a chord may not move
//     any protected cell across the ring. Danish land and MarginKm of sea
//     must stay inside, foreign land and the foreign side of the median
//     must stay outside. DAGI vertices too close to the edge for that are
//     pinned and checked exactly.
//  4. Checked exactly: every DAGI vertex inside, the ring simple.
//
// It peaks at about 2.5 GB. Its run time depends on the machine: about
// 5 s on a 24-CPU workstation, but 67-74 s on a 4-vCPU VM and about 90 s
// on a GitHub runner (the distance transforms' strided column passes
// over the 93-million-cell raster dominate). So plain `go test` checks
// the checked-in file without running the generator;
// DK_POLYGON_REGEN=1 go test ./... also regenerates and compares.
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// inputs are the generator's source files.
type inputs struct {
	Dagi    string
	Foreign string
}

func defaultInputs() inputs {
	return inputs{
		Dagi:    "../../internal/dagi/dagi/dagi-kommune.json",
		Foreign: "../../internal/areacard/neighbour_land.txt",
	}
}

// polygonFile is the output, in the shape of geofilter.Config.
type polygonFile struct {
	Polygon  [][2]float64 `json:"polygon"`
	BufferKm float64      `json:"bufferKm"`
}

// dagiFile is the part of a DAGI asset (internal/dagi) read here.
type dagiFile struct {
	Format   string        `json:"format"`
	Quantum  float64       `json:"quantum"`
	Features []dagiFeature `json:"features"`
}

type dagiFeature struct {
	Code  string    `json:"code"`
	Name  string    `json:"name"`
	Rings [][]int64 `json:"rings"`
}

// loadDagiRings reads every ring of every feature as [lat, lon] pairs.
// Rings are [lon0, lat0, dlon, dlat, ...] in quantum degrees, the closing
// vertex implicit.
func loadDagiRings(path string) ([][][2]float64, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var f dagiFile
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if f.Format != "corescope-dagi/1" || f.Quantum <= 0 {
		return nil, fmt.Errorf("%s: format %q quantum %v", path, f.Format, f.Quantum)
	}
	var rings [][][2]float64
	for _, ft := range f.Features {
		for _, r := range ft.Rings {
			if len(r) < 6 || len(r)%2 != 0 {
				return nil, fmt.Errorf("%s: feature %s: ring of %d numbers", path, ft.Code, len(r))
			}
			ring := make([][2]float64, 0, len(r)/2)
			var x, y int64
			for i := 0; i < len(r); i += 2 {
				x += r[i]
				y += r[i+1]
				ring = append(ring, [2]float64{float64(y) * f.Quantum, float64(x) * f.Quantum})
			}
			rings = append(rings, ring)
		}
	}
	return rings, nil
}

// foreignLand is neighbour_land.txt.
type foreignLand struct {
	Rings [][][2]float64
	// BorderBox is the header's border_box, as [lat0, lon0, lat1, lon1]:
	// the box in which scripts/gen-areacard-land.py counts Natural
	// Earth's Denmark minus DAGI Denmark as foreign land (see
	// dropBorderBoxSlivers).
	BorderBox [4]float64
}

// loadForeignLand reads neighbour_land.txt: "ring lon,lat lon,lat ..."
// lines in 1e-5 degrees, even-odd, '#' comments. One comment line must
// carry border_box=lon0,lat0,lon1,lat1.
func loadForeignLand(path string) (foreignLand, error) {
	var fl foreignLand
	fh, err := os.Open(path)
	if err != nil {
		return fl, err
	}
	defer fh.Close()
	haveBox := false
	sc := bufio.NewScanner(fh)
	sc.Buffer(make([]byte, 1<<20), 1<<24)
	for line := 1; sc.Scan(); line++ {
		s := strings.TrimSpace(sc.Text())
		if s == "" {
			continue
		}
		if strings.HasPrefix(s, "#") {
			for _, f := range strings.Fields(s) {
				v, ok := strings.CutPrefix(f, "border_box=")
				if !ok {
					continue
				}
				if haveBox {
					return fl, fmt.Errorf("%s:%d: second border_box", path, line)
				}
				box, err := parseBorderBox(v)
				if err != nil {
					return fl, fmt.Errorf("%s:%d: %w", path, line, err)
				}
				fl.BorderBox, haveBox = box, true
			}
			continue
		}
		fields := strings.Fields(s)
		if fields[0] != "ring" || len(fields) < 4 {
			return fl, fmt.Errorf("%s:%d: want a ring of at least three points", path, line)
		}
		ring := make([][2]float64, 0, len(fields)-1)
		for _, p := range fields[1:] {
			lonS, latS, ok := strings.Cut(p, ",")
			lon, err1 := strconv.ParseInt(lonS, 10, 64)
			lat, err2 := strconv.ParseInt(latS, 10, 64)
			if !ok || err1 != nil || err2 != nil {
				return fl, fmt.Errorf("%s:%d: bad point %q", path, line, p)
			}
			ring = append(ring, [2]float64{float64(lat) * 1e-5, float64(lon) * 1e-5})
		}
		fl.Rings = append(fl.Rings, ring)
	}
	if err := sc.Err(); err != nil {
		return fl, err
	}
	if len(fl.Rings) == 0 {
		return fl, fmt.Errorf("%s: no rings", path)
	}
	if !haveBox {
		return fl, fmt.Errorf("%s: no border_box in the header", path)
	}
	return fl, nil
}

// parseBorderBox reads "lon0,lat0,lon1,lat1" (the order
// gen-areacard-land.py writes, shapely's box) as [lat0, lon0, lat1, lon1].
func parseBorderBox(s string) ([4]float64, error) {
	var b [4]float64
	parts := strings.Split(s, ",")
	if len(parts) != 4 {
		return b, fmt.Errorf("border_box %q: want lon0,lat0,lon1,lat1", s)
	}
	var v [4]float64
	for i, p := range parts {
		f, err := strconv.ParseFloat(p, 64)
		if err != nil {
			return b, fmt.Errorf("border_box %q: %w", s, err)
		}
		v[i] = f
	}
	b = [4]float64{v[1], v[0], v[3], v[2]}
	if !(b[0] < b[2] && b[1] < b[3]) {
		return b, fmt.Errorf("border_box %q: empty box", s)
	}
	return b, nil
}

// generate builds the polygon and returns the output file's bytes.
func generate(in inputs) ([]byte, error) {
	res, err := build(in, defaultParams())
	if err != nil {
		return nil, err
	}
	return formatPolygon(res.Polygon), nil
}

// formatPolygon writes one point per line, five decimals (DAGI's quantum).
func formatPolygon(poly [][2]float64) []byte {
	var sb strings.Builder
	sb.WriteString("{\n  \"polygon\": [\n")
	for i, p := range poly {
		sb.WriteString("    [")
		sb.WriteString(strconv.FormatFloat(p[0], 'f', 5, 64))
		sb.WriteString(", ")
		sb.WriteString(strconv.FormatFloat(p[1], 'f', 5, 64))
		sb.WriteString("]")
		if i < len(poly)-1 {
			sb.WriteString(",")
		}
		sb.WriteString("\n")
	}
	sb.WriteString("  ],\n  \"bufferKm\": 0\n}\n")
	return []byte(sb.String())
}

func main() {
	def := defaultInputs()
	dagi := flag.String("dagi", def.Dagi, "DAGI kommune asset")
	foreign := flag.String("foreign", def.Foreign, "foreign land rings")
	out := flag.String("out", "../out/dk-polygon.json", "output file")
	flag.Parse()
	res, err := build(inputs{Dagi: *dagi, Foreign: *foreign}, defaultParams())
	if err != nil {
		fmt.Fprintln(os.Stderr, "dk-polygon:", err)
		os.Exit(1)
	}
	if err := os.MkdirAll(filepath.Dir(*out), 0o755); err != nil {
		fmt.Fprintln(os.Stderr, "dk-polygon:", err)
		os.Exit(1)
	}
	if err := os.WriteFile(*out, formatPolygon(res.Polygon), 0o644); err != nil {
		fmt.Fprintln(os.Stderr, "dk-polygon:", err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "dk-polygon: %d points, %d corridors, %d pinned DAGI vertices, %d repair rounds, %d traced vertices -> %s\n",
		len(res.Polygon), res.Corridors, res.Pins, res.Repairs, res.Traced, *out)
}
