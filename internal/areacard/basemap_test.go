package areacard

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// neighbourLandSHA256 pins the asset scripts/gen-areacard-land.py wrote;
// regenerating it means updating this and the goldens.
const neighbourLandSHA256 = "87b784267f0f205a4b379e4382abb4741aa17c9a3f0445d231f910a3d3875fb1"

func TestNeighbourLandAsset(t *testing.T) {
	sum := sha256.Sum256([]byte(neighbourLand))
	if got := hex.EncodeToString(sum[:]); got != neighbourLandSHA256 {
		t.Errorf("neighbour_land.txt sha256 %s, pinned %s", got, neighbourLandSHA256)
	}
	// The header names its source and licence: Natural Earth, public domain.
	for _, want := range []string{"Natural Earth 1:10m", "Admin 0 - Countries v5.1.1", "public domain", "scripts/gen-areacard-land.py", "Made with Natural Earth"} {
		if !strings.Contains(neighbourLand, want) {
			t.Errorf("asset header lacks %q", want)
		}
	}
	rings, err := parseLand(neighbourLand)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, r := range rings {
		for _, p := range r {
			n++
			// The generator's extent: lon 4–17.5, lat 52.8–59.5.
			if p.Lon < 4*Q || p.Lon > 17.5*Q || p.Lat < 52.8*Q || p.Lat > 59.5*Q {
				t.Fatalf("vertex %v outside the extent", p)
			}
		}
	}
	if len(rings) < 10 || n < 1000 {
		t.Errorf("%d rings, %d vertices: the asset looks truncated", len(rings), n)
	}
}

// The generator is checked in and pins the Natural Earth download the
// asset came from (the same file gen-dhm-foreign-land.py pins).
func TestGeneratorPinsSource(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "scripts", "gen-areacard-land.py"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"ne_10m_admin_0_countries.zip", "ce1ac7036499a0edd641fbc093cd209a98f96a49d2eca8480aaacad35138a7f6", "shapely==2.2.0", "naturalearthdata.com/about/terms-of-use"} {
		if !strings.Contains(string(b), want) {
			t.Errorf("generator lacks %q", want)
		}
	}
}

func TestParseLandRejectsJunk(t *testing.T) {
	for _, s := range []string{"ring 1,2 3,4", "ring 1,2 3,4 x,y", "poly 1,2 3,4 5,6", "ring 1,2 3 5,6"} {
		if _, err := parseLand(s); err == nil {
			t.Errorf("%q parsed", s)
		}
	}
	if r, err := parseLand("# c\n\nring 1,2 3,4 5,6\n"); err != nil || len(r) != 1 || len(r[0]) != 3 {
		t.Errorf("good asset: %v %v", r, err)
	}
}

func TestNewBasemap(t *testing.T) {
	if _, err := NewBasemap(nil); err == nil {
		t.Error("a basemap without Danish land was built")
	}
	b := basemap(t)
	if len(b.denmark) == 0 || len(b.neighbours) == 0 || len(b.insetLand) != len(b.denmark) {
		t.Errorf("basemap: %d Danish, %d neighbour, %d inset rings", len(b.denmark), len(b.neighbours), len(b.insetLand))
	}
	// The fingerprint follows what is drawn.
	other, err := NewBasemap([]Ring{{{8 * Q, 56 * Q}, {9 * Q, 56 * Q}, {9 * Q, 57 * Q}}})
	if err != nil {
		t.Fatal(err)
	}
	if b.Fingerprint() == "" || b.Fingerprint() == other.Fingerprint() {
		t.Errorf("fingerprints %q and %q", b.Fingerprint(), other.Fingerprint())
	}
}
