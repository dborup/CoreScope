package main

// #1123 — the Danish layers on the sea: the land the DHM proxy clips its
// ortho and hillshade tiles to is the DAGI regions (#740), already
// embedded for the DAGI filters. Their 60 m Douglas–Peucker outline has
// lakes and Lammefjord inside; islets under 1000 m² are dropped, which is
// harmless for the ortho (their photo is not white) and accepted for the
// hillshade (owner decision on #1123, 2026-12-03). Read-only, in memory,
// built once (#1283).

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"sync"

	"github.com/meshcore-analyzer/dhm"
)

// dhmLandClip is the embedded DAGI regions as a dhm.LandClip with
// dhm.SeaBufferM, built on first use.
var dhmLandClip = sync.OnceValues(func() (*dhm.LandClip, error) {
	return loadDagiLand(dagiAssets, "dagi", dhm.SeaBufferM)
})

// loadDagiLand reads dir/dagi-region.json from fsys and builds a LandClip
// of all its rings, tested even-odd: the regions do not overlap, so that
// is their union.
func loadDagiLand(fsys fs.FS, dir string, bufferM float64) (*dhm.LandClip, error) {
	name := dir + "/dagi-" + DagiRegion.String() + ".json"
	raw, err := fs.ReadFile(fsys, name)
	if err != nil {
		return nil, err
	}
	var file dagiAssetFile
	if err := json.Unmarshal(raw, &file); err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	if file.Format != dagiFormat || file.Layer != DagiRegion.String() || !(file.Quantum > 0) {
		return nil, fmt.Errorf("%s: format %q layer %q quantum %v", name, file.Format, file.Layer, file.Quantum)
	}
	var rings [][][2]float64
	for _, f := range file.Features {
		for ri, ring := range f.Rings {
			if len(ring)%2 != 0 || len(ring) < 6 {
				return nil, fmt.Errorf("%s: feature %s ring %d: %d values", name, f.Code, ri, len(ring))
			}
			pts := make([][2]float64, 0, len(ring)/2)
			var x, y int64
			for i := 0; i < len(ring); i += 2 {
				x, y = x+ring[i], y+ring[i+1]
				pts = append(pts, [2]float64{float64(x) * file.Quantum, float64(y) * file.Quantum})
			}
			rings = append(rings, pts)
		}
	}
	return dhm.NewLandClip(rings, bufferM)
}
