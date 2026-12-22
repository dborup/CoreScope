package timelapse

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/meshcore-analyzer/areacard"
)

// The outlines are the real DAGI asset the server embeds (internal/dagi/
// dagi), read directly, as internal/areacard's fixtures: the GIF is drawn
// from the geometry production draws.

type dagiFile struct {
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
)

func loadDagi(t testing.TB) map[string]*dagiFile {
	t.Helper()
	dagiOnce.Do(func() {
		dagiFiles = map[string]*dagiFile{}
		for _, l := range []string{"kommune", "region"} {
			b, err := os.ReadFile(filepath.Join("..", "dagi", "dagi", "dagi-"+l+".json"))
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

// decodeRings turns the asset's delta rings into Q-unit rings (cmd/server
// dagiCardRings).
func decodeRings(rs [][]int64) []areacard.Ring {
	out := make([]areacard.Ring, 0, len(rs))
	for _, r := range rs {
		x, y := r[0], r[1]
		ring := areacard.Ring{{Lon: int32(x), Lat: int32(y)}}
		for i := 2; i+1 < len(r); i += 2 {
			x, y = x+r[i], y+r[i+1]
			ring = append(ring, areacard.Point{Lon: int32(x), Lat: int32(y)})
		}
		out = append(out, ring)
	}
	return out
}

// fxDenmark is every region's rings, as cmd/server passes Denmark.
func fxDenmark(t testing.TB) []areacard.Ring {
	var out []areacard.Ring
	for _, ft := range loadDagi(t)["region"].Features {
		out = append(out, decodeRings(ft.Rings)...)
	}
	return out
}

// fxKommune is one kommune's rings and name.
func fxKommune(t testing.TB, code string) ([]areacard.Ring, string) {
	for _, ft := range loadDagi(t)["kommune"].Features {
		if ft.Code == code {
			return decodeRings(ft.Rings), ft.Name + " Kommune"
		}
	}
	t.Fatalf("no kommune %s", code)
	return nil, ""
}

// towns are Danish towns (lat, lon in Q units) the fixture nodes cluster
// around, as a real network does.
var towns = [][2]int32{
	{5_567_600, 1_256_800}, {5_615_700, 1_021_000}, {5_540_300, 1_040_200}, {5_704_800, 991_900},
	{5_547_600, 845_900}, {5_646_000, 1_003_600}, {5_549_000, 947_200}, {5_586_100, 985_000},
	{5_570_900, 953_600}, {5_564_200, 1_208_000}, {5_613_800, 897_300}, {5_617_000, 954_500},
	{5_523_000, 1_176_000}, {5_556_600, 975_200}, {5_645_300, 940_200}, {5_545_800, 1_218_200},
	{5_636_000, 861_600}, {5_506_000, 1_060_700}, {5_746_400, 998_200}, {5_510_000, 1_470_000},
	{5_695_500, 869_400}, {5_476_900, 1_187_400}, {5_654_800, 831_000}, {5_744_100, 1_053_700},
}

// lcg is a fixed pseudo-random sequence: the fixtures are the same on
// every run and every machine.
type lcg uint32

func (l *lcg) next(n int) int {
	*l = *l*1664525 + 1013904223
	return int(uint32(*l)>>8) % n
}

// denmarkPos is the i-th fixture position: a town, jittered by up to
// about 13 km.
func denmarkPos(i int) areacard.Point {
	l := lcg(uint32(i)*2654435761 + 12345)
	l.next(2)
	t := towns[i%len(towns)]
	return areacard.Point{Lat: t[0] + int32(l.next(24_001)-12_000), Lon: t[1] + int32(l.next(40_001)-20_000)}
}

var fxRoles = []string{"repeater", "repeater", "repeater", "repeater", "repeater", "repeater", "companion", "companion", "companion", "room"}

// fxNodes is n nodes first heard over the days [from, today], most of
// them still heard today, every third one silent some weeks after its
// first heard; a few sensors and one with an unknown role.
func fxNodes(n, from, today int) []Node {
	out := make([]Node, n)
	l := lcg(42)
	for i := range out {
		first := from + (today-from)*i/n
		last := today
		if i%3 == 2 {
			last = min(today, first+l.next(60))
		}
		role := fxRoles[i%len(fxRoles)]
		switch {
		case i%50 == 49:
			role = "sensor"
		case i%97 == 96:
			role = ""
		}
		out[i] = Node{Pos: denmarkPos(i), Role: role, First: first, Last: last}
	}
	return out
}
