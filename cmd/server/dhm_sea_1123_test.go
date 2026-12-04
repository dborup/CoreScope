package main

// #1123 — the Danish layers on the sea, against the real DAGI land and real
// coast tiles (testdata/dhm-1123, see its README for the credit). Every
// proxy here runs on a fake upstream (httptest); none reaches the network.

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dhm"
)

const seaFixtureDir = "testdata/dhm-1123"

// seaFixture reads a fixture and the tile its name holds.
func seaFixture(t testing.TB, name string) ([]byte, dhm.TileKey) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(seaFixtureDir, name))
	if err != nil {
		t.Fatal(err)
	}
	p := strings.Split(strings.TrimSuffix(name, filepath.Ext(name)), "-")
	var v [3]int
	for i := range v {
		if v[i], err = strconv.Atoi(p[len(p)-3+i]); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	return data, dhm.TileKey{Z: v[0], X: v[1], Y: v[2]}
}

func seaLand(t testing.TB) *dhm.LandClip {
	t.Helper()
	c, err := dhmLandClip()
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func seaNRGBA(t testing.TB, data []byte) *image.NRGBA {
	t.Helper()
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	out := image.NewNRGBA(image.Rect(0, 0, 256, 256))
	draw.Draw(out, out.Rect, img, img.Bounds().Min, draw.Src)
	return out
}

func seaMin(p []uint8) uint8 { return min3u8(p[0], p[1], p[2]) }

func min3u8(a, b, c uint8) uint8 {
	if b < a {
		a = b
	}
	if c < a {
		a = c
	}
	return a
}

// ── The orthophoto ──────────────────────────────────────────────────────────

// The white no-photo sea becomes transparent: z8 (the whole-country view)
// and a z12 Kattegat coast tile come back as PNGs with every pure-white
// pixel beyond the buffer cleared (a few isolated ones, such as a white
// boat, may stay: they have no seed square), and nothing on land plus the
// buffer touched.
func TestSea1123_NoPhotoIsTransparent(t *testing.T) {
	c := seaLand(t)
	for _, name := range []string{"ortho-mols-8-135-79.jpg", "ortho-kattegat-12-2167-1247.jpg"} {
		data, k := seaFixture(t, name)
		out, changed, err := c.ClipOrtho(data, k)
		if err != nil || !changed || !bytes.HasPrefix(out, pngSignature) {
			t.Fatalf("%s: changed %v, err %v, png %v", name, changed, err, bytes.HasPrefix(out, pngSignature))
		}
		src, got := seaNRGBA(t, data), seaNRGBA(t, out)
		land, _ := c.LandMask(k)
		pure, cleared := 0, 0
		for i, on := range land {
			s, g := src.Pix[4*i:4*i+4], got.Pix[4*i:4*i+4]
			if on {
				if !bytes.Equal(s, g) {
					t.Fatalf("%s: pixel %d on land plus the buffer changed %v → %v", name, i, s, g)
				}
				continue
			}
			if seaMin(s) >= dhm.OrthoPureMin {
				pure++
				if g[3] == 0 {
					cleared++
				}
			}
		}
		if pure == 0 || cleared*1000 < pure*995 {
			t.Fatalf("%s: %d of %d pure-white sea pixels cleared, want at least 99.5 %%", name, cleared, pure)
		}
	}
}

// Real sea photo is never touched: in the Kattegat tile every sea pixel
// below the white range keeps its colour, opaque; Anholt's Totten, bright
// sand beyond the DAGI coast plus the buffer with no no-photo area near
// it, stays the upstream JPEG byte for byte.
func TestSea1123_SeaPhotoAndSandUntouched(t *testing.T) {
	c := seaLand(t)
	data, k := seaFixture(t, "ortho-kattegat-12-2167-1247.jpg")
	out, _, err := c.ClipOrtho(data, k)
	if err != nil {
		t.Fatal(err)
	}
	src, got := seaNRGBA(t, data), seaNRGBA(t, out)
	photo := 0
	for i := 0; i < 256*256; i++ {
		s, g := src.Pix[4*i:4*i+4], got.Pix[4*i:4*i+4]
		if seaMin(s) < dhm.OrthoWhiteMin {
			photo++
			if !bytes.Equal(s, g) {
				t.Fatalf("photo pixel %d changed %v → %v", i, s, g)
			}
		}
	}
	if photo < 30000 {
		t.Fatalf("only %d photo pixels: the fixture is not the coast tile", photo)
	}

	sand, k := seaFixture(t, "ortho-anholt-14-8722-5041.jpg")
	land, _ := c.LandMask(k)
	img := seaNRGBA(t, sand)
	white := 0
	for i, on := range land {
		if !on && seaMin(img.Pix[4*i:4*i+4]) >= dhm.OrthoWhiteMin {
			white++
		}
	}
	if white < 100 {
		t.Fatalf("Anholt: %d near-white pixels beyond the buffer; the fixture should show the spit", white)
	}
	out, changed, err := c.ClipOrtho(sand, k)
	if err != nil || changed || !bytes.Equal(out, sand) {
		t.Fatalf("Anholt's sand: changed %v err %v; want the upstream JPEG", changed, err)
	}
}

// White roofs on land are never touched: a white square painted on the
// land of a coast tile stays opaque white, and a wholly white inland tile
// stays the upstream JPEG.
func TestSea1123_WhiteRoofsInlandUntouched(t *testing.T) {
	c := seaLand(t)
	data, k := seaFixture(t, "ortho-kattegat-12-2167-1247.jpg")
	land, _ := c.LandMask(k)
	img := seaNRGBA(t, data)
	// A 24×24 roof whose 64×64 surroundings are land plus the buffer.
	rx, ry := -1, -1
	for y := 0; y+64 <= 256 && rx < 0; y += 8 {
		for x := 0; x+64 <= 256; x += 8 {
			all := true
			for i := 0; i < 64*64 && all; i++ {
				all = land[(y+i/64)*256+x+i%64]
			}
			if all {
				rx, ry = x+20, y+20
				break
			}
		}
	}
	if rx < 0 {
		t.Fatal("no land in the coast tile")
	}
	draw.Draw(img, image.Rect(rx, ry, rx+24, ry+24), &image.Uniform{color.NRGBA{255, 255, 255, 255}}, image.Point{}, draw.Src)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 75}); err != nil {
		t.Fatal(err)
	}
	out, _, err := c.ClipOrtho(buf.Bytes(), k)
	if err != nil {
		t.Fatal(err)
	}
	got := seaNRGBA(t, out)
	for y := ry; y < ry+24; y++ {
		for x := rx; x < rx+24; x++ {
			if a := got.Pix[got.PixOffset(x, y)+3]; a != 255 {
				t.Fatalf("roof pixel (%d,%d) alpha %d", x, y, a)
			}
		}
	}

	_, inland := seaFixture(t, "ortho-arresoe-12-2185-1275.jpg")
	if c.Classify(inland) != dhm.TileInland {
		t.Fatalf("Arresø %v is %v, want inland", inland, c.Classify(inland))
	}
	white := image.NewNRGBA(image.Rect(0, 0, 256, 256))
	for i := range white.Pix {
		white.Pix[i] = 255
	}
	buf.Reset()
	jpeg.Encode(&buf, white, nil)
	out, changed, err := c.ClipOrtho(buf.Bytes(), inland)
	if err != nil || changed || !bytes.Equal(out, buf.Bytes()) {
		t.Fatalf("white inland tile: changed %v err %v", changed, err)
	}
}

// ── The proxy ──────────────────────────────────────────────────────────────

// seaUpstream answers the ortho service with ortho and every WMS request
// with wms, and counts the requests.
func seaUpstream(t *testing.T, ortho, wms []byte) *fakeUpstream {
	t.Helper()
	return newFakeUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == orthoUpstreamPath {
			w.Header().Set("Content-Type", "image/jpeg")
			w.Write(ortho)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Write(wms)
	})
}

// seaProxy is a proxy with ortho on and the shipped land clip.
func seaProxy(t *testing.T, up *fakeUpstream) *dhmProxy {
	t.Helper()
	return newTestOrthoProxy(t, up, &dhmLogSink{}, func(o *dhmProxyOptions) { o.land = dhmLandClip })
}

func seaWMS(id string, k dhm.TileKey) string {
	q := leafletQuery(k.Z, k.X, k.Y)
	q.Set("layers", id)
	return dhmClientPath + "?" + q.Encode()
}

func seaOrthoPath(k dhm.TileKey) string { return orthoPath(k.Z, k.X, k.Y) }

// An inland tile is the upstream tile byte for byte, as a JPEG, on the
// miss and from the cache; so is a coast tile with no no-photo area
// (Limfjorden).
func TestSea1123_InlandTileByteIdentical(t *testing.T) {
	for _, name := range []string{"ortho-arresoe-12-2185-1275.jpg", "ortho-limfjord-12-2153-1255.jpg"} {
		data, k := seaFixture(t, name)
		p := seaProxy(t, seaUpstream(t, data, pngStub))
		h := orthoRouter(p)
		for _, state := range []string{"miss", "hit"} {
			w := doOrtho(h, seaOrthoPath(k))
			if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), data) || w.Header().Get("Content-Type") != "image/jpeg" ||
				w.Header().Get("X-CoreScope-Tile") != state {
				t.Fatalf("%s %s: status %d, %d bytes, %v", name, state, w.Code, w.Body.Len(), w.Header())
			}
		}
	}
}

// A coast tile is clipped once, cached clipped, and served as a PNG.
func TestSea1123_CoastTileClippedAndCached(t *testing.T) {
	data, k := seaFixture(t, "ortho-kattegat-12-2167-1247.jpg")
	up := seaUpstream(t, data, pngStub)
	p := seaProxy(t, up)
	h := orthoRouter(p)
	want, _, _ := seaLand(t).ClipOrtho(data, k)
	for _, state := range []string{"miss", "hit"} {
		w := doOrtho(h, seaOrthoPath(k))
		if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), want) || w.Header().Get("Content-Type") != "image/png" ||
			w.Header().Get("X-CoreScope-Tile") != state || w.Header().Get("Cache-Control") != "public, max-age=86400" {
			t.Fatalf("%s: status %d, %d bytes, %v", state, w.Code, w.Body.Len(), w.Header())
		}
	}
	if up.hits.Load() != 1 {
		t.Fatalf("upstream hits %d, want 1", up.hits.Load())
	}
}

// A sea-only tile is in the mask and never fetched, at the mask zoom,
// above it and below it (z9, whose z12 tiles are all marked), for the
// ortho and the hillshades. The contour lines are unchanged (#1123: out
// of scope), so their sea tile still goes upstream.
func TestSea1123_SeaOnlyMaskedAndNotFetched(t *testing.T) {
	up := seaUpstream(t, orthoJPEG, pngStub)
	p := seaProxy(t, up)
	h := orthoRouter(p)
	for _, k := range []dhm.TileKey{{Z: 12, X: 2175, Y: 1254}, {Z: 9, X: 272, Y: 156}, {Z: 14, X: 8701, Y: 5019}} {
		if c := p.land.Classify(k); c != dhm.TileSeaOnly {
			t.Fatalf("%v is %v; the test needs open Kattegat", k, c)
		}
		if !p.seaMask.Skips(k) || !p.orthoMask.Skips(k) {
			t.Fatalf("%v not skipped by the mask", k)
		}
		assertTransparentOrtho(t, "ortho "+k.String(), doOrtho(h, seaOrthoPath(k)), "outside", "public, max-age=86400")
		if k.Z >= dhm.MinZoom {
			for _, id := range []string{"terrain", "surface"} {
				w := doOrtho(h, seaWMS(id, k))
				if w.Header().Get("X-CoreScope-Tile") != "outside" || !bytes.Equal(w.Body.Bytes(), dhmTransparentPNG) {
					t.Fatalf("%s %v: %q, %d bytes", id, k, w.Header().Get("X-CoreScope-Tile"), w.Body.Len())
				}
			}
		}
	}
	// Inside a coast z12 tile, which the mask leaves open, the proxy still
	// knows a sea-only z14 tile (the Sæby tile's white corner).
	var inCoast *dhm.TileKey
	for i := 0; i < 16 && inCoast == nil; i++ {
		k := dhm.TileKey{Z: 14, X: 2167*4 + i%4, Y: 1247*4 + i/4}
		if p.land.Classify(k) == dhm.TileSeaOnly && !p.seaMask.Skips(k) {
			inCoast = &k
		}
	}
	if inCoast == nil {
		t.Fatal("no sea-only z14 tile in the Sæby z12 tile")
	}
	assertTransparentOrtho(t, "ortho in a coast tile", doOrtho(h, seaOrthoPath(*inCoast)), "outside", "public, max-age=86400")
	if w := doOrtho(h, seaWMS("terrain", *inCoast)); w.Header().Get("X-CoreScope-Tile") != "outside" {
		t.Fatalf("terrain %v in a coast tile: %q", *inCoast, w.Header().Get("X-CoreScope-Tile"))
	}
	if n := up.hits.Load(); n != 0 {
		t.Fatalf("%d upstream requests for sea-only tiles", n)
	}
	if w := doOrtho(h, seaWMS("contours", dhm.TileKey{Z: 14, X: 8701, Y: 5019})); w.Header().Get("X-CoreScope-Tile") != "miss" || up.hits.Load() != 1 {
		t.Fatalf("contours at sea: %q, hits %d; want them unchanged", w.Header().Get("X-CoreScope-Tile"), up.hits.Load())
	}
}

// A foreign tile (Lund, Skåne) is still marked, and never fetched.
func TestSea1123_ForeignStillMasked(t *testing.T) {
	up := seaUpstream(t, orthoJPEG, pngStub)
	p := seaProxy(t, up)
	x, y := lonLatTile(12, 13.19, 55.70)
	k := dhm.TileKey{Z: 12, X: x, Y: y}
	if !dhm.OrthoForeignMask().Has(k) || !p.orthoMask.Has(k) || !p.seaMask.Has(k) {
		t.Fatalf("Lund %v: foreign %v, ortho mask %v, sea mask %v", k, dhm.OrthoForeignMask().Has(k), p.orthoMask.Has(k), p.seaMask.Has(k))
	}
	assertTransparentOrtho(t, "Lund", doOrtho(orthoRouter(p), seaOrthoPath(k)), "outside", "public, max-age=86400")
	if up.hits.Load() != 0 {
		t.Fatalf("Lund fetched upstream")
	}
	// Every foreign bit is kept in the sea mask.
	f := dhm.OrthoForeignMask()
	for i, b := range f.Bits {
		if p.seaMask.Bits[i]&b != b {
			t.Fatalf("foreign bits %08b lost at byte %d: %08b", b, i, p.seaMask.Bits[i])
		}
	}
}

// ── The hillshades ─────────────────────────────────────────────────────────

// The flat grey sea relief beyond the buffer is cleared (Mols, z12), and
// the tile is clipped once and cached clipped.
func TestSea1123_HillshadeSeaClipped(t *testing.T) {
	c := seaLand(t)
	data, k := seaFixture(t, "terrain-mols-12-2167-1273.png")
	out, changed, err := c.ClipOverlay(data, k)
	if err != nil || !changed {
		t.Fatalf("changed %v err %v", changed, err)
	}
	src, got := seaNRGBA(t, data), seaNRGBA(t, out)
	land, _ := c.LandMask(k)
	greyBefore := 0
	for i, on := range land {
		s, g := src.Pix[4*i:4*i+4], got.Pix[4*i:4*i+4]
		if on && !bytes.Equal(s, g) {
			t.Fatalf("pixel %d on land plus the buffer changed", i)
		}
		if !on {
			if s[3] != 0 {
				greyBefore++
			}
			if g[3] != 0 {
				t.Fatalf("sea pixel %d still painted %v", i, g)
			}
		}
	}
	if greyBefore < 10000 {
		t.Fatalf("only %d painted sea pixels before: the fixture should show the grey band", greyBefore)
	}

	up := seaUpstream(t, orthoJPEG, data)
	p := seaProxy(t, up)
	h := orthoRouter(p)
	for _, state := range []string{"miss", "hit"} {
		w := doOrtho(h, seaWMS("surface", k))
		if !bytes.Equal(w.Body.Bytes(), out) || w.Header().Get("X-CoreScope-Tile") != state {
			t.Fatalf("surface %s: %q, %d bytes, want the clipped %d", state, w.Header().Get("X-CoreScope-Tile"), w.Body.Len(), len(out))
		}
	}
	if up.hits.Load() != 1 {
		t.Fatalf("upstream hits %d, want 1", up.hits.Load())
	}
}

// Relief past the DAGI coast but inside the buffer is kept (Sæby, z14):
// the buffer is what keeps it.
func TestSea1123_ReliefInsideBufferKept(t *testing.T) {
	c := seaLand(t)
	bare, err := loadDagiLand(dagiAssets, "dagi", 0)
	if err != nil {
		t.Fatal(err)
	}
	data, k := seaFixture(t, "terrain-kattegat-14-8671-4991.png")
	out, _, err := c.ClipOverlay(data, k)
	if err != nil {
		t.Fatal(err)
	}
	src, got := seaNRGBA(t, data), seaNRGBA(t, out)
	onLand, _ := bare.LandMask(k)
	relief := 0
	for i, on := range onLand {
		s := src.Pix[4*i : 4*i+4]
		// Flat sea relief is grey 180 give or take a step (#1123 M0).
		if on || s[3] != 255 || flatSeaGrey(s) {
			continue
		}
		relief++ // relief beyond the DAGI coast
		if g := got.Pix[4*i : 4*i+4]; !bytes.Equal(s, g) {
			t.Fatalf("relief pixel %d beyond the coast cleared: %v → %v", i, s, g)
		}
	}
	if relief < 500 {
		t.Fatalf("only %d relief pixels beyond the DAGI coast; the fixture should have them", relief)
	}
}

// Lakes are kept: Arresø's lake is flat grey like the sea, inside DAGI, and
// its inland tile passes through byte for byte; Lammefjord, below sea
// level, is land.
func TestSea1123_LakesKept(t *testing.T) {
	c := seaLand(t)
	data, k := seaFixture(t, "terrain-arresoe-12-2185-1275.png")
	if !c.ContainsLonLat(12.10, 56.0) || !c.ContainsLonLat(11.47, 55.78) {
		t.Fatalf("Arresø %v, Lammefjord %v: want land", c.ContainsLonLat(12.10, 56.0), c.ContainsLonLat(11.47, 55.78))
	}
	up := seaUpstream(t, orthoJPEG, data)
	p := seaProxy(t, up)
	w := doOrtho(orthoRouter(p), seaWMS("terrain", k))
	if !bytes.Equal(w.Body.Bytes(), data) || w.Header().Get("X-CoreScope-Tile") != "miss" {
		t.Fatalf("Arresø terrain: %q, %d bytes, want the upstream %d", w.Header().Get("X-CoreScope-Tile"), w.Body.Len(), len(data))
	}
}

// ── Cache, config, options ─────────────────────────────────────────────────

// A tile cached before the clip (the key without the clip version) is
// never served: the white JPEG stays where it is and the clipped tile is
// fetched.
func TestSea1123_OldCacheEntriesNotServed(t *testing.T) {
	data, k := seaFixture(t, "ortho-kattegat-12-2167-1247.jpg")
	terrain, tk := seaFixture(t, "terrain-mols-12-2167-1273.png")
	up := seaUpstream(t, data, terrain)
	p := seaProxy(t, up)
	stale := []byte("pre-1123 tile")
	p.orthoCache.Put(dhmCacheKey{Product: dhmProductOrtho, Tile: k}, stale, p.now())
	p.cache.Put(dhmCacheKey{Product: dhmProductTerrain, Tile: tk}, stale, p.now())
	h := orthoRouter(p)
	if w := doOrtho(h, seaOrthoPath(k)); bytes.Equal(w.Body.Bytes(), stale) || w.Header().Get("X-CoreScope-Tile") != "miss" {
		t.Fatalf("ortho: %q, the pre-#1123 entry served", w.Header().Get("X-CoreScope-Tile"))
	}
	if w := doOrtho(h, seaWMS("terrain", tk)); bytes.Equal(w.Body.Bytes(), stale) || w.Header().Get("X-CoreScope-Tile") != "miss" {
		t.Fatalf("terrain: %q, the pre-#1123 entry served", w.Header().Get("X-CoreScope-Tile"))
	}
	if got := p.cacheKey(dhmProductOrtho, k); got.Clip != dhm.SeaClipVersion {
		t.Fatalf("ortho cache key %+v", got)
	}
	// Products the proxy does not clip keep their key.
	for _, pr := range []dhmProduct{dhmProductContours, dhmProductElevation} {
		if got := p.cacheKey(pr, k); got.Clip != "" || pr.seaClipped() {
			t.Fatalf("product %v: key %+v, clipped %v", pr.name(), got, pr.seaClipped())
		}
	}
}

// /api/config/client sends the sea mask, gives the ortho layer the same
// mask, and marks the clipped overlays.
func TestSea1123_ClientConfig(t *testing.T) {
	up := seaUpstream(t, orthoJPEG, pngStub)
	srv, router := setupTestServer(t)
	srv.cfg.DHM = orthoTestConfig()
	srv.dhm = seaProxy(t, up)
	body := clientConfigBody(t, router)
	var block DHMClientConfig
	if err := json.Unmarshal(body["dhm"], &block); err != nil {
		t.Fatal(err)
	}
	want := dhm.SeaTileMask(dhm.OrthoForeignMask(), seaLand(t))
	if block.SeaMask == nil || !reflect.DeepEqual(*block.SeaMask, want) {
		t.Fatalf("seaMask %+v", block.SeaMask)
	}
	if block.Ortho == nil || !reflect.DeepEqual(*block.Ortho.ForeignMask, want) {
		t.Fatalf("ortho.foreignMask is not the sea mask")
	}
	skip := map[string]bool{}
	for _, o := range block.Overlays {
		skip[o.ID] = o.SkipSea
	}
	if !reflect.DeepEqual(skip, map[string]bool{"terrain": true, "surface": true, "contours": false, "elevation": false, "elevation-raw": false}) {
		t.Fatalf("skipSea %v", skip)
	}
}

// F2: the clipped tiles' URLs carry the clip's version, so a browser that
// cached a tile before #1123 (24 h, public) asks for a new URL: the ortho
// template's one query, the hillshades' styles. Pages loaded before it
// (no version) are still served; any other version or query is 400.
func TestSea1123_TileURLsCarryTheClip(t *testing.T) {
	up := seaUpstream(t, orthoJPEG, pngStub)
	srv, router := setupTestServer(t)
	srv.cfg.DHM = orthoTestConfig()
	srv.dhm = seaProxy(t, up)
	var block DHMClientConfig
	if err := json.Unmarshal(clientConfigBody(t, router)["dhm"], &block); err != nil {
		t.Fatal(err)
	}
	if block.Ortho == nil || block.Ortho.URL != dhmOrthoRoute+"?v="+dhm.SeaClipVersion {
		t.Fatalf("ortho url %+v", block.Ortho)
	}
	style := map[string]string{}
	for _, o := range block.Overlays {
		style[o.ID] = o.Style
	}
	want := map[string]string{"terrain": dhm.SeaClipVersion, "surface": dhm.SeaClipVersion, "contours": "", "elevation": dhm.ElevationStyle,
		"elevation-raw": dhm.ElevationRawStyle}
	if !reflect.DeepEqual(style, want) {
		t.Fatalf("styles %v, want %v", style, want)
	}

	h := orthoRouter(srv.dhm)
	inland := dhm.TileKey{Z: 12, X: 2185, Y: 1275} // Arresø
	for q, code := range map[string]int{"": 200, "?v=" + dhm.SeaClipVersion: 200, "?": 400, "?v=sea0": 400,
		"?v=" + dhm.SeaClipVersion + "&x=1": 400, "?x=1": 400} {
		if w := doOrtho(h, seaOrthoPath(inland)+q); w.Code != code {
			t.Errorf("ortho %q: %d, want %d", q, w.Code, code)
		}
	}
	// Contours start at z14 (R4): at z12 every contours tile is 400 for
	// the zoom alone, so its case uses a z14 tile under the same one, and
	// the empty style shows that tile is served at all.
	inland14 := dhm.TileKey{Z: 14, X: inland.X * 4, Y: inland.Y * 4}
	wms := func(k dhm.TileKey, id, style string) int {
		q := leafletQuery(k.Z, k.X, k.Y)
		q.Set("layers", id)
		q.Set("styles", style)
		return doOrtho(h, dhmClientPath+"?"+q.Encode()).Code
	}
	for _, c := range []struct {
		k         dhm.TileKey
		id, style string
		code      int
	}{
		{inland, "terrain", dhm.SeaClipVersion, 200}, {inland, "surface", dhm.SeaClipVersion, 200}, {inland, "terrain", "", 200},
		{inland, "terrain", "sea0", 400}, {inland, "terrain", dhm.ElevationStyle, 400},
		{inland14, "contours", "", 200}, {inland14, "contours", dhm.SeaClipVersion, 400},
		{inland, "elevation", dhm.ElevationStyle, 200}, {inland, "elevation", dhm.SeaClipVersion, 400},
		{inland, "elevation-raw", dhm.ElevationRawStyle, 200}, {inland, "elevation-raw", dhm.SeaClipVersion, 400},
	} {
		if got := wms(c.k, c.id, c.style); got != c.code {
			t.Errorf("%s z%d styles=%q: %d, want %d", c.id, c.k.Z, c.style, got, c.code)
		}
	}
}

// Without the land clip nothing is clipped, so the ortho URL and the
// hillshade styles stay as before #1123.
func TestSea1123_NoClipNoVersion(t *testing.T) {
	p := newTestOrthoProxy(t, seaUpstream(t, orthoJPEG, pngStub), &dhmLogSink{}, func(o *dhmProxyOptions) { o.land = nil })
	if p.seaMask != nil {
		t.Fatal("proxy without land has a sea mask")
	}
	if c := dhmOrthoClientConfig(p); c.URL != dhmOrthoRoute {
		t.Fatalf("ortho url %q", c.URL)
	}
}

// The shipped options clip; the server built from a config has the land.
func TestSea1123_ShippedProxyClips(t *testing.T) {
	if defaultDHMProxyOptions().land == nil {
		t.Fatal("defaultDHMProxyOptions has no land clip")
	}
	p := newDHMProxyFromConfig(&Config{DHM: DHMConfig{Enabled: true, DatafordelerAPIKey: dhmTestAPIKey}})
	if p == nil || p.land == nil || p.seaMask == nil {
		t.Fatalf("proxy from config: %+v", p)
	}
}

// ── Perf proof ─────────────────────────────────────────────────────────────

// BenchmarkSea1123 is the per-tile cost on real coast tiles: Classify
// (every request), LandMask, and the whole clip (decode, mask, PNG
// encode) of the coast tiles, paid once per tile and upstream fetch.
func BenchmarkSea1123(b *testing.B) {
	c := seaLand(b)
	for _, name := range []string{"ortho-mols-8-135-79.jpg", "ortho-kattegat-12-2167-1247.jpg", "ortho-anholt-14-8722-5041.jpg",
		"terrain-mols-12-2167-1273.png", "terrain-kattegat-14-8671-4991.png"} {
		data, k := seaFixture(b, name)
		b.Run("classify/"+name, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				c.Classify(k)
			}
		})
		b.Run("landmask/"+name, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				c.LandMask(k)
			}
		})
		clip := c.ClipOverlay
		if strings.HasPrefix(name, "ortho") {
			clip = c.ClipOrtho
		}
		b.Run("clip/"+name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				if _, _, err := clip(data, k); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
	b.Run("startup", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			land, err := loadDagiLand(dagiAssets, "dagi", dhm.SeaBufferM)
			if err != nil {
				b.Fatal(err)
			}
			dhm.SeaTileMask(dhm.OrthoForeignMask(), land)
		}
	})
}

// TestSea1123_CacheEffect reports the ortho cache effect on the real
// coast tiles, per PNG level, and holds the shipped level's size: a
// clipped coast tile is a PNG, about 4–5× its JPEG, so the ortho cache's
// byte cap, not its entry cap, binds once most entries are coast tiles.
func TestSea1123_CacheEffect(t *testing.T) {
	c := seaLand(t)
	var jpegB, clipB int
	levels := []png.CompressionLevel{png.BestSpeed, png.DefaultCompression, png.BestCompression}
	sizes := make([]int, len(levels))
	times := make([]time.Duration, len(levels))
	for _, name := range []string{"ortho-mols-8-135-79.jpg", "ortho-kattegat-12-2167-1247.jpg"} {
		data, k := seaFixture(t, name)
		out, _, err := c.ClipOrtho(data, k)
		if err != nil {
			t.Fatal(err)
		}
		jpegB += len(data)
		clipB += len(out)
		img := seaNRGBA(t, out)
		for i, l := range levels {
			var buf bytes.Buffer
			start := time.Now()
			(&png.Encoder{CompressionLevel: l}).Encode(&buf, img)
			times[i] += time.Since(start)
			sizes[i] += buf.Len()
		}
	}
	for i, l := range levels {
		t.Logf("PNG level %d: %d bytes (%.1f× JPEG), encode %v for 2 tiles", l, sizes[i], float64(sizes[i])/float64(jpegB), times[i])
	}
	opts := defaultDHMProxyOptions()
	perTile := clipB / 2
	t.Logf("JPEG %d → clipped %d bytes (%.1f×); ortho cache %d entries / %d MiB holds %d such coast tiles (%d JPEGs of the same size)",
		jpegB, clipB, float64(clipB)/float64(jpegB), opts.orthoCacheMaxEntries, opts.orthoCacheMaxBytes>>20,
		min(opts.orthoCacheMaxEntries, opts.orthoCacheMaxBytes/perTile), min(opts.orthoCacheMaxEntries, opts.orthoCacheMaxBytes/(jpegB/2)))
	if clipB > 6*jpegB {
		t.Fatalf("clipped tiles are %.1f× their JPEGs, want at most 6×", float64(clipB)/float64(jpegB))
	}
	if sizes[0] != clipB {
		t.Fatalf("the shipped level is not BestSpeed: %d vs %d bytes", clipB, sizes[0])
	}
	// F3: a clipped hillshade coast tile is re-encoded as an RGBA PNG at
	// BestSpeed and grows a little against the upstream PNG; the hillshade
	// cache's entry cap, not its byte cap, still binds.
	var upB, hsB int
	for _, name := range []string{"terrain-mols-12-2167-1273.png", "terrain-kattegat-14-8671-4991.png"} {
		data, k := seaFixture(t, name)
		out, clipped, err := c.ClipOverlay(data, k)
		if err != nil || !clipped {
			t.Fatalf("%s: clipped %v, %v", name, clipped, err)
		}
		t.Logf("hillshade %s: %d → %d bytes (%+.0f%%)", name, len(data), len(out), 100*float64(len(out)-len(data))/float64(len(data)))
		upB += len(data)
		hsB += len(out)
	}
	t.Logf("hillshade cache %d entries / %d MiB holds %d such clipped tiles (%d upstream ones)",
		opts.cacheMaxEntries, opts.cacheMaxBytes>>20,
		min(opts.cacheMaxEntries, opts.cacheMaxBytes/(hsB/2)), min(opts.cacheMaxEntries, opts.cacheMaxBytes/(upB/2)))
	if hsB > 2*upB || opts.cacheMaxBytes/(hsB/2) < opts.cacheMaxEntries {
		t.Fatalf("clipped hillshades %d bytes against %d upstream: the byte cap binds before %d entries", hsB, upB, opts.cacheMaxEntries)
	}
}

func flatSeaGrey(p []uint8) bool {
	d := 0
	for _, v := range p[:3] {
		if v > 180 {
			d += int(v - 180)
		} else {
			d += int(180 - v)
		}
	}
	return d <= 6
}
