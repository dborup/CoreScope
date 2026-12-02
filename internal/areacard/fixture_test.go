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
		Code   string    `json:"code"`
		Name   string    `json:"name"`
		Street bool      `json:"street"`
		Rings  [][]int64 `json:"rings"`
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
		for _, l := range []string{"kommune", "landsdel", "region", "postnummer"} {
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
			case "postnummer":
				in.Layer, in.Name = "Postnummer", ft.Code+" "+ft.Name
			default:
				in.Layer, in.Name = "Region", ft.Name
			}
			return in
		}
	}
	t.Fatalf("no %s %s in the asset", layer, code)
	return AreaCardInput{}
}

// fxPostnrKeys are the postnummer cards /p offers (#1030 M4), as
// cmd/server keys them: every postnummer that shares its name with a
// street postcode is one group under its lowest code, the others are
// their own. Each card's rings are all its members'.
func fxPostnrKeys(t testing.TB) []AreaCardInput {
	t.Helper()
	f := loadDagi(t)["postnummer"]
	street := map[string]bool{}
	for _, ft := range f.Features {
		if ft.Street {
			street[ft.Name] = true
		}
	}
	var out []AreaCardInput
	groups := map[string]int{} // name → index in out
	for _, ft := range f.Features {
		if !street[ft.Name] {
			in := fxArea(t, "postnummer", ft.Code)
			in.Kind = "Postnummer in Denmark"
			out = append(out, in)
			continue
		}
		if _, ok := groups[ft.Name]; !ok {
			groups[ft.Name] = len(out)
			out = append(out, fxPostnrGroup(t, ft.Name))
		}
	}
	return out
}

// fxPostnrGroup is the card of the street-postcode group named name:
// every member's rings, named by its code range.
func fxPostnrGroup(t testing.TB, name string) AreaCardInput {
	t.Helper()
	f := loadDagi(t)["postnummer"]
	in := AreaCardInput{Layer: "Postnummer", Kind: "Postnummer group in Denmark", Credit: f.Credit}
	lo, hi := "", ""
	for _, ft := range f.Features {
		if ft.Name != name {
			continue
		}
		in.Rings = append(in.Rings, decodeRings(ft.Rings)...)
		if lo == "" || ft.Code < lo {
			lo = ft.Code
		}
		hi = max(hi, ft.Code)
	}
	if lo == "" {
		t.Fatalf("no postnummer %s", name)
	}
	in.Name = lo + "–" + hi + " " + name
	return in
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
