package areacard

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// The fixtures are the real DAGI asset the server embeds
// (cmd/server/dagi), read directly: the card is drawn from the same
// geometry production draws, and the largest areas are the real ones.

type dagiFile struct {
	Credit   string `json:"credit"`
	Features []struct {
		Code  string    `json:"code"`
		Name  string    `json:"name"`
		Rings [][]int64 `json:"rings"`
	} `json:"features"`
}

var (
	dagiOnce  sync.Once
	dagiFiles map[string]*dagiFile
	dagiErr   error
	baseOnce  sync.Once
	fxBase    *Basemap
	fxBaseErr error
)

func loadDagi(t testing.TB) map[string]*dagiFile {
	t.Helper()
	dagiOnce.Do(func() {
		dagiFiles = map[string]*dagiFile{}
		for _, l := range []string{"kommune", "landsdel", "region"} {
			b, err := os.ReadFile(filepath.Join("..", "..", "cmd", "server", "dagi", "dagi-"+l+".json"))
			if err != nil {
				dagiErr = err
				return
			}
			var f dagiFile
			if err := json.Unmarshal(b, &f); err != nil {
				dagiErr = err
				return
			}
			dagiFiles[l] = &f
		}
	})
	if dagiErr != nil {
		t.Fatal(dagiErr)
	}
	return dagiFiles
}

// decodeRings turns the asset's delta rings into Q-unit rings.
func decodeRings(rs [][]int64) []Ring {
	out := make([]Ring, 0, len(rs))
	for _, r := range rs {
		x, y := r[0], r[1]
		ring := Ring{{Lon: int32(x), Lat: int32(y)}}
		for i := 2; i+1 < len(r); i += 2 {
			x, y = x+r[i], y+r[i+1]
			ring = append(ring, Point{Lon: int32(x), Lat: int32(y)})
		}
		out = append(out, ring)
	}
	return out
}

// fxArea is one area of the asset as cmd/server would pass it.
func fxArea(t testing.TB, layer, code string) AreaCardInput {
	t.Helper()
	f := loadDagi(t)[layer]
	for _, ft := range f.Features {
		if ft.Code == code {
			in := AreaCardInput{Rings: decodeRings(ft.Rings), Credit: f.Credit}
			switch layer {
			case "kommune":
				in.Layer, in.Name = "Kommune", ft.Name+" Kommune"
			case "landsdel":
				in.Layer, in.Name = "Landsdel", "Landsdel "+ft.Name
			default:
				in.Layer, in.Name = "Region", ft.Name
			}
			return in
		}
	}
	t.Fatalf("no %s %s in the asset", layer, code)
	return AreaCardInput{}
}

// basemap is the production basemap: Denmark from the region layer.
func basemap(t testing.TB) *Basemap {
	t.Helper()
	baseOnce.Do(func() {
		var dk []Ring
		for _, ft := range loadDagi(t)["region"].Features {
			dk = append(dk, decodeRings(ft.Rings)...)
		}
		fxBase, fxBaseErr = NewBasemap(dk)
	})
	if fxBaseErr != nil {
		t.Fatal(fxBaseErr)
	}
	return fxBase
}

func fxCounts() *Counts {
	return &Counts{
		Repeaters:   Count{Active: 12, Total: 18},
		Companions:  Count{Active: 30, Total: 41},
		RoomServers: Count{Active: 3, Total: 3},
		Observers:   Count{Active: 4, Total: 5},
	}
}

// The three golden areas of the research's §8: a kommune on the North Sea
// next to nothing but sea (Lemvig), the largest region by vertices
// (Syddanmark, with the German border), an island kommune (Vordingborg).
// Plus the two largest regions the perf proof names (Midtjylland and
// Hovedstaden, with Bornholm and Sweden across the Sound) and a landsdel.
func fxLemvig(t testing.TB) AreaCardInput {
	in := fxArea(t, "kommune", "0665")
	in.Kind, in.Counts = "Kommune in Region Midtjylland", fxCounts()
	return in
}

func fxSyddanmark(t testing.TB) AreaCardInput {
	in := fxArea(t, "region", "1083")
	in.Kind = "Region of Denmark"
	in.Counts = &Counts{Repeaters: Count{140, 162}, Companions: Count{201, 388}, RoomServers: Count{9, 14},
		Sensors: Count{2, 3}, Observers: Count{17, 21}}
	return in
}

func fxVordingborg(t testing.TB) AreaCardInput {
	in := fxArea(t, "kommune", "0390")
	in.Kind, in.Counts = "Kommune in Region Sjælland", fxCounts()
	return in
}

func fxMidtjylland(t testing.TB) AreaCardInput {
	in := fxArea(t, "region", "1082")
	in.Kind, in.Counts = "Region of Denmark", fxCounts()
	return in
}

func fxHovedstaden(t testing.TB) AreaCardInput {
	in := fxArea(t, "region", "1084")
	in.Kind, in.Counts = "Region of Denmark", fxCounts()
	return in
}
