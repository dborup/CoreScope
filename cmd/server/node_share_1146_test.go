package main

// #1146 M2 — the station photo on the node share card: the card draws the
// cover photo /station names (shownPhotos: the primary photo, #1304; the
// newest approved on a migrated site, as twoApproved builds it), v changes
// with it, a hidden node never reaches a photo, and a
// photo that cannot be read is drawn without and never cached.

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dhm"
	"github.com/meshcore-analyzer/nodecard"
)

type photoCardEnv struct {
	*claim789Env
	ns    *nodeShareEnv
	reads atomic.Int32
	mu    sync.Mutex
	drawn []image.Image // in.Photo of every render, in order
}

// newPhotoCardEnv is photosEnv with node sharing on, the production route
// composition (/p and the card), a recording renderer and a counting photo
// reader around the real one.
func newPhotoCardEnv(t *testing.T, mod func(*antennaclaim.Config)) *photoCardEnv {
	t.Helper()
	env := &photoCardEnv{claim789Env: photosEnv(t, mod)}
	env.srv.cfg.Share.Nodes.Enabled = true
	// Isolate photo recovery from the short lifetime of pending badges.
	off := false
	env.srv.cfg.NodeBadges = &NodeBadgesConfig{Enabled: &off}
	env.ns = &nodeShareEnv{srv: env.srv, now: nsNow}
	env.ns.build(t)
	c := env.ns.c
	read := c.readPhoto
	c.readPhoto = func(id string) ([]byte, error) {
		env.reads.Add(1)
		return read(id)
	}
	c.render = func(in nodecard.NodeCardInput, _ nodecard.Options) ([]byte, error) {
		env.mu.Lock()
		env.drawn = append(env.drawn, in.Photo)
		env.mu.Unlock()
		return []byte("png"), nil
	}
	return env
}

func (e *photoCardEnv) card(t *testing.T, pk string) (status int, cache string) {
	t.Helper()
	w := e.ns.get("/api/nodes/" + pk + "/card.png")
	return w.Code, w.Header().Get("X-CoreScope-Card")
}

func (e *photoCardEnv) cacheControl(pk string) string {
	return e.ns.get("/api/nodes/" + pk + "/card.png").Header().Get("Cache-Control")
}

func (e *photoCardEnv) lastDrawn(t *testing.T) image.Image {
	t.Helper()
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.drawn) == 0 {
		t.Fatal("no card was rendered")
	}
	return e.drawn[len(e.drawn)-1]
}

func (e *photoCardEnv) share(t *testing.T, pk string) nodeShare {
	t.Helper()
	ns, ok := e.srv.resolveNodeShare(context.Background(), e.ns.c, pk)
	if !ok || !ns.carded {
		t.Fatalf("%s…: found %t carded %t", pk[:8], ok, ns.carded)
	}
	return ns
}

// writeThumb replaces photo id's thumbnail with a w×h JPEG, so each photo
// is recognisable by its size on the card.
func (e *photoCardEnv) writeThumb(t *testing.T, id string, w, h int) {
	t.Helper()
	p := filepath.Join(e.svc.photos.root, id, antennaclaim.PhotoThumbName)
	if err := os.WriteFile(p, encodeTestJPEG(t, quadImage(w, h)), 0o600); err != nil {
		t.Fatal(err)
	}
}

func sizeOf(img image.Image) image.Point {
	if img == nil {
		return image.Point{}
	}
	return img.Bounds().Size()
}

// The node with two approved photos and distinct thumbnails: the older
// 320×240, the newer (the cover) 300×200.
func (e *photoCardEnv) twoPhotoNode(t *testing.T) string {
	t.Helper()
	pk := pk789("a")
	e.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	twoApproved(t, e.claim789Env, pk)
	e.writeThumb(t, photoIDOther, 320, 240)
	e.writeThumb(t, photoIDNewer, 300, 200)
	return pk
}

var coverSize = image.Pt(300, 200)

// With a photo the card draws the cover, the primary photo, and v
// is not the photo-less v.
func TestNodeShare1146_DrawsTheCover(t *testing.T) {
	e := newPhotoCardEnv(t, nil)
	pk := e.twoPhotoNode(t)
	ns := e.share(t, pk)
	if ns.photoID != photoIDNewer {
		t.Fatalf("photoID %q, want the primary %s", ns.photoID, photoIDNewer)
	}
	if code, _ := e.card(t, pk); code != 200 {
		t.Fatalf("card %d", code)
	}
	if got := sizeOf(e.lastDrawn(t)); got != coverSize {
		t.Fatalf("drew a %v photo, want the cover's %v", got, coverSize)
	}
	if e.ns.c.version(ns.in, ns.photoID) == e.ns.c.version(ns.in, "") {
		t.Fatal("v is the same with and without the photo")
	}
	// og:image carries the photo's v.
	page := e.ns.get("/p?node=" + pk).Body.String()
	if !strings.Contains(page, nodeCardPath(pk, e.ns.c.version(ns.in, ns.photoID))) {
		t.Fatal("og:image is not the photo card's v")
	}
}

// D3: the card's photo is /station's coverPhotoId for the same state.
func TestNodeShare1146_SameCoverAsStation(t *testing.T) {
	e := newPhotoCardEnv(t, nil)
	pk := e.twoPhotoNode(t)
	if st := e.station(t, pk); st.CoverPhotoID == "" || st.CoverPhotoID != e.share(t, pk).photoID {
		t.Fatalf("/station coverPhotoId %q, card %q", st.CoverPhotoID, e.share(t, pk).photoID)
	}
}

// Without a photo nothing is read or drawn, and v is the photo-less v.
func TestNodeShare1146_NoPhoto(t *testing.T) {
	e := newPhotoCardEnv(t, nil)
	pk := pk789("a")
	e.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	e.approvedStation(t, photoClaim, pk)
	ns := e.share(t, pk)
	if ns.photoID != "" {
		t.Fatalf("photoID %q without a photo", ns.photoID)
	}
	if code, _ := e.card(t, pk); code != 200 || e.lastDrawn(t) != nil || e.reads.Load() != 0 {
		t.Fatalf("card %d, photo %v, %d reads", code, sizeOf(e.lastDrawn(t)), e.reads.Load())
	}
}

// A hidden node with an approved photo: /p and the card are 404 and the
// photo file is never opened.
func TestNodeShare1146_HiddenNodeNeverReadsThePhoto(t *testing.T) {
	for name, hide := range map[string]func(*Config, string){
		"blacklist":   func(c *Config, pk string) { c.SetNodeBlacklist([]string{pk}) },
		"name prefix": func(c *Config, _ string) { c.SetHiddenNamePrefixes([]string{"Roo"}) },
	} {
		t.Run(name, func(t *testing.T) {
			e := newPhotoCardEnv(t, nil)
			pk := e.twoPhotoNode(t)
			if e.share(t, pk).photoID == "" {
				t.Fatal("visible node has no photo: the hidden case proves nothing")
			}
			hide(e.srv.cfg, pk)
			if w := e.ns.get("/p?node=" + pk); w.Code != http.StatusNotFound || strings.Contains(w.Body.String(), "card.png") {
				t.Errorf("/p: %d", w.Code)
			}
			if code, _ := e.card(t, pk); code != http.StatusNotFound {
				t.Errorf("card: %d", code)
			}
			if n := e.reads.Load(); n != 0 {
				t.Errorf("hidden node: photo read %d times", n)
			}
		})
	}
}

// A rejected cover: the card falls back to the remaining photo, and with
// none left to no photo and the photo-less v.
func TestNodeShare1146_RejectedPhotoLeavesTheCard(t *testing.T) {
	e := newPhotoCardEnv(t, nil)
	pk := e.twoPhotoNode(t)
	v0 := e.ns.c.version(e.share(t, pk).in, photoIDNewer)
	rejectPhoto(t, e.claim789Env, photoIDNewer)
	ns := e.share(t, pk)
	if ns.photoID != photoIDOther || e.ns.c.version(ns.in, ns.photoID) == v0 {
		t.Fatalf("after rejecting the cover: photoID %q (want %s), v unchanged %t", ns.photoID, photoIDOther, e.ns.c.version(ns.in, ns.photoID) == v0)
	}
	rejectPhoto(t, e.claim789Env, photoIDOther)
	ns = e.share(t, pk)
	if ns.photoID != "" {
		t.Fatalf("no approved photo left: photoID %q", ns.photoID)
	}
	e.card(t, pk)
	if e.lastDrawn(t) != nil {
		t.Fatal("drew a rejected photo")
	}
}

// A replaced photo (a new id) changes v: the card cached with the old
// photo is never served again.
func TestNodeShare1146_ReplacedPhotoIsNeverServedFromCache(t *testing.T) {
	e := newPhotoCardEnv(t, nil)
	pk := e.twoPhotoNode(t)
	if _, c := e.card(t, pk); c != "miss" {
		t.Fatalf("first: %s", c)
	}
	if _, c := e.card(t, pk); c != "hit" {
		t.Fatalf("second: %s", c)
	}
	const replacement = "00000000000000bb"
	rejectPhoto(t, e.claim789Env, photoIDNewer)
	e.now = e.now.Add(time.Minute)
	e.storePhoto(t, replacement, photoClaim, pk, antennaclaim.PhotoApproved)
	setPosition(t, e.claim789Env, replacement, -2) // approved as "make primary when approved" (#1304)
	e.writeThumb(t, replacement, 120, 90)
	if _, c := e.card(t, pk); c != "miss" {
		t.Fatalf("after the replacement: %s, want a miss", c)
	}
	if got := sizeOf(e.lastDrawn(t)); got != image.Pt(120, 90) {
		t.Fatalf("drew %v, want the replacement's 120×90", got)
	}
}

// Photos off, details off and a moved (stale) node: no photo, nothing read.
func TestNodeShare1146_GatesDrawNoPhoto(t *testing.T) {
	no := false
	for name, tc := range map[string]struct {
		mod  func(*antennaclaim.Config)
		move bool
	}{
		"photos off":  {mod: func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} }},
		"details off": {mod: func(c *antennaclaim.Config) { c.DetailsEnabled = false }},
		"stale":       {move: true},
	} {
		t.Run(name, func(t *testing.T) {
			e := newPhotoCardEnv(t, tc.mod)
			pk := e.twoPhotoNode(t)
			if tc.move {
				e.move(t, pk, est789Lat+60/111320.0, est789Lon)
			}
			if ns := e.share(t, pk); ns.photoID != "" {
				t.Fatalf("photoID %q", ns.photoID)
			}
			e.card(t, pk)
			if e.lastDrawn(t) != nil || e.reads.Load() != 0 {
				t.Fatalf("drew %v after %d reads", sizeOf(e.lastDrawn(t)), e.reads.Load())
			}
		})
	}
}

// A photo that cannot be used (file gone, not a JPEG, larger than the
// thumbnail bound) is drawn without and not cached, so the next request
// tries again.
func TestNodeShare1146_UnreadablePhotoIsNotCached(t *testing.T) {
	for name, spoil := range map[string]func(t *testing.T, e *photoCardEnv){
		"missing": func(t *testing.T, e *photoCardEnv) {
			os.Remove(filepath.Join(e.svc.photos.root, photoIDNewer, antennaclaim.PhotoThumbName))
		},
		"not a jpeg": func(t *testing.T, e *photoCardEnv) {
			os.WriteFile(filepath.Join(e.svc.photos.root, photoIDNewer, antennaclaim.PhotoThumbName), []byte("GIF89a not a jpeg"), 0o600)
		},
		"too wide": func(t *testing.T, e *photoCardEnv) { e.writeThumb(t, photoIDNewer, nodecard.PhotoMaxPx+1, 10) },
		"too tall": func(t *testing.T, e *photoCardEnv) { e.writeThumb(t, photoIDNewer, 10, nodecard.PhotoMaxPx+1) },
	} {
		t.Run(name, func(t *testing.T) {
			e := newPhotoCardEnv(t, nil)
			pk := e.twoPhotoNode(t)
			spoil(t, e)
			for i := 0; i < 2; i++ {
				code, c := e.card(t, pk)
				if code != 200 || c != "degraded" {
					t.Fatalf("request %d: %d %s, want an uncached degraded 200", i, code, c)
				}
				// A degraded card must not be kept downstream under the
				// photo's URL (review finding 1).
				if cc := e.cacheControl(pk); cc != cardCacheDegraded {
					t.Fatalf("request %d: Cache-Control %q, want %q", i, cc, cardCacheDegraded)
				}
				if e.lastDrawn(t) != nil {
					t.Fatalf("request %d drew %v", i, sizeOf(e.lastDrawn(t)))
				}
			}
			if n := e.ns.c.cache.Len(); n != 0 {
				t.Fatalf("%d cards cached", n)
			}
		})
	}
	// Over the 1 MiB read cap: a valid JPEG padded past MaxPhotoStoredBytes
	// is refused by readStationThumb, not decoded (review finding 2).
	t.Run("over the read cap", func(t *testing.T) {
		e := newPhotoCardEnv(t, nil)
		pk := e.twoPhotoNode(t)
		big := append(encodeTestJPEG(t, quadImage(300, 200)), make([]byte, 2<<20)...)
		if err := os.WriteFile(filepath.Join(e.svc.photos.root, photoIDNewer, antennaclaim.PhotoThumbName), big, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := e.srv.readStationThumb(photoIDNewer); err == nil {
			t.Fatal("readStationThumb accepted a 2 MiB thumbnail")
		}
		for i := 0; i < 2; i++ {
			if code, c := e.card(t, pk); code != 200 || c != "degraded" {
				t.Fatalf("request %d: %d %s", i, code, c)
			}
			if e.lastDrawn(t) != nil {
				t.Fatalf("request %d drew %v", i, sizeOf(e.lastDrawn(t)))
			}
		}
		if n := e.ns.c.cache.Len(); n != 0 {
			t.Fatalf("%d cards cached", n)
		}
	})
	// Recovery: a degraded card is not remembered. Once the photo is readable
	// again the next request draws the real card with the photo, caches it
	// and serves it with the long lifetime (review r2 nit 1, mutant MX9).
	t.Run("recovers when the photo is readable again", func(t *testing.T) {
		e := newPhotoCardEnv(t, nil)
		pk := e.twoPhotoNode(t)
		thumb := filepath.Join(e.svc.photos.root, photoIDNewer, antennaclaim.PhotoThumbName)
		if err := os.WriteFile(thumb, []byte("GIF89a not a jpeg"), 0o600); err != nil {
			t.Fatal(err)
		}
		if code, c := e.card(t, pk); code != 200 || c != "degraded" {
			t.Fatalf("unreadable: %d %s, want degraded", code, c)
		}
		if n := e.ns.c.cache.Len(); n != 0 {
			t.Fatalf("%d cards cached while degraded", n)
		}
		e.writeThumb(t, photoIDNewer, 300, 200)
		if code, c := e.card(t, pk); code != 200 || c != "miss" {
			t.Fatalf("recovered: %d %s, want a miss with the real card", code, c)
		}
		if got := sizeOf(e.lastDrawn(t)); got != image.Pt(300, 200) {
			t.Fatalf("recovered card drew %v, want the 300×200 photo", got)
		}
		if cc := e.cacheControl(pk); cc != nodeCardCacheControl {
			t.Fatalf("recovered Cache-Control %q, want %q", cc, nodeCardCacheControl)
		}
		if _, c := e.card(t, pk); c != "hit" {
			t.Fatalf("after recovery: %s, want hit", c)
		}
	})
	// A healthy photo card keeps the long lifetime.
	t.Run("healthy keeps max-age=600", func(t *testing.T) {
		e := newPhotoCardEnv(t, nil)
		pk := e.twoPhotoNode(t)
		if cc := e.cacheControl(pk); cc != nodeCardCacheControl {
			t.Fatalf("Cache-Control %q, want %q", cc, nodeCardCacheControl)
		}
		if cc := e.cacheControl(pk); cc != nodeCardCacheControl {
			t.Fatalf("hit: Cache-Control %q, want %q", cc, nodeCardCacheControl)
		}
	})
	// The bound itself is the thumbnail's.
	if nodecard.PhotoMaxPx != antennaclaim.PhotoThumbMaxPx {
		t.Fatalf("nodecard.PhotoMaxPx %d, thumbnail bound %d", nodecard.PhotoMaxPx, antennaclaim.PhotoThumbMaxPx)
	}
}

// A cache hit reads no file.
func TestNodeShare1146_CacheHitReadsNothing(t *testing.T) {
	e := newPhotoCardEnv(t, nil)
	pk := e.twoPhotoNode(t)
	e.card(t, pk)
	if e.reads.Load() != 1 {
		t.Fatalf("miss: %d reads", e.reads.Load())
	}
	for i := 0; i < 3; i++ {
		if _, c := e.card(t, pk); c != "hit" {
			t.Fatalf("request %d: %s", i, c)
		}
	}
	if e.reads.Load() != 1 {
		t.Fatalf("hits read the photo: %d reads", e.reads.Load())
	}
}

// noisyThumb is a worst-case 480×480 thumbnail: noise, which PNG cannot
// compress once it is in the card.
func noisyThumb(t testing.TB) image.Image {
	img := image.NewRGBA(image.Rect(0, 0, nodecard.PhotoMaxPx, nodecard.PhotoMaxPx))
	r := rand.New(rand.NewSource(1146))
	for i := range img.Pix {
		img.Pix[i] = uint8(r.Intn(256))
		if i%4 == 3 {
			img.Pix[i] = 255
		}
	}
	return img
}

// The cache budget is the photo card's: a real render of the worst-case
// photo is cached, and the cache keeps nodeCardCacheEntries such cards.
func TestNodeShare1146_PhotoCardFitsTheCacheBudget(t *testing.T) {
	if nodeCardBytesPerEntry < nodecard.MaxCardBytes {
		t.Fatalf("nodeCardBytesPerEntry %d is under nodecard.MaxCardBytes %d", nodeCardBytesPerEntry, nodecard.MaxCardBytes)
	}
	e := newPhotoCardEnv(t, nil)
	e.ns.c.render = nodecard.Render
	pk := pk789("a")
	e.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	e.approvedStation(t, photoClaim, pk)
	e.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoApproved)
	if err := os.WriteFile(filepath.Join(e.svc.photos.root, photoIDTest, antennaclaim.PhotoThumbName), encodeTestJPEG(t, noisyThumb(t)), 0o600); err != nil {
		t.Fatal(err)
	}
	w := e.ns.get("/api/nodes/" + pk + "/card.png")
	if w.Code != 200 {
		t.Fatalf("card %d", w.Code)
	}
	size := w.Body.Len()
	t.Logf("worst-case photo card: %d bytes (budget %d per entry)", size, nodeCardBytesPerEntry)
	if size <= cardBytesPerEntry {
		t.Fatalf("a noise photo card is %d bytes: no longer above the old 128 KiB bound, the test proves nothing", size)
	}
	if _, c := e.card(t, pk); c != "hit" {
		t.Fatalf("a %d-byte photo card is not cached: %s", size, c)
	}
	// The cache keeps a full set of such cards.
	cache := dhm.NewCache[nodeCardKey](nodeCardCacheEntries, nodeCardCacheEntries*nodeCardBytesPerEntry, nodeCardCacheTTL)
	body := make([]byte, size)
	for i := 0; i < nodeCardCacheEntries; i++ {
		cache.Put(nodeCardKey{PubKey: pk, V: string(rune('a' + i))}, body, nsNow)
	}
	if cache.Len() != nodeCardCacheEntries {
		t.Fatalf("cache holds %d of %d worst-case photo cards", cache.Len(), nodeCardCacheEntries)
	}
	if e.ns.c.cache.Size() > nodeCardCacheEntries*nodeCardBytesPerEntry {
		t.Fatal("cache over its byte bound")
	}
}

// pseudoPhotoJPEG is a 480×360 thumbnail with photo-like entropy (smooth
// gradients, texture noise, hard edges), JPEG at the thumbnail quality:
// its card lands inside the range measured on real photos (157–437 KB).
func pseudoPhotoJPEG(tb testing.TB) []byte {
	img := image.NewRGBA(image.Rect(0, 0, nodecard.PhotoMaxPx, 360))
	r := rand.New(rand.NewSource(1146))
	for y := 0; y < 360; y++ {
		for x := 0; x < nodecard.PhotoMaxPx; x++ {
			n := r.Intn(48) - 24
			base := [3]int{x * 255 / nodecard.PhotoMaxPx, y * 255 / 360, 140}
			if (x/60+y/45)%3 == 0 {
				base = [3]int{60, 110, 40} // a hard-edged patch, like foliage or a mast
			}
			i := img.PixOffset(x, y)
			for c := 0; c < 3; c++ {
				img.Pix[i+c] = uint8(max(0, min(255, base[c]+n)))
			}
			img.Pix[i+3] = 255
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: antennaclaim.PhotoThumbQuality}); err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

// BenchmarkNodeCard1146_Draw is what a cache miss draws for the
// benchmark's realistic repeater (BenchmarkNodeCard_Cold's node, 2000
// nodes): without a photo, and with one (thumbnail decode, panel, PNG
// encode). It reports the PNG size.
func BenchmarkNodeCard1146_Draw(b *testing.B) {
	thumb := pseudoPhotoJPEG(b)
	for _, photo := range []bool{false, true} {
		name := "no-photo"
		if photo {
			name = "photo"
		}
		b.Run(name, func(b *testing.B) {
			e := benchNodeShareEnv(b, 2000)
			ns, ok := e.srv.resolveNodeShare(context.Background(), e.c, nsRepeater)
			if !ok || !ns.carded {
				b.Fatal("no share")
			}
			if photo {
				ns.photoID = photoIDTest
				e.c.readPhoto = func(string) ([]byte, error) { return thumb, nil }
			}
			var size int
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				out, cacheable, err := e.c.draw(ns)
				if err != nil || !cacheable {
					b.Fatal(err, cacheable)
				}
				size = len(out)
			}
			b.ReportMetric(float64(size), "png-bytes")
		})
	}
}

// BenchmarkNodeCard1146_PhotoDecode is the thumbnail decode alone.
func BenchmarkNodeCard1146_PhotoDecode(b *testing.B) {
	thumb := pseudoPhotoJPEG(b)
	c := &nodeCards{readPhoto: func(string) ([]byte, error) { return thumb, nil }}
	b.ReportMetric(float64(len(thumb)), "jpeg-bytes")
	for i := 0; i < b.N; i++ {
		if _, err := c.photo(photoIDTest); err != nil {
			b.Fatal(err)
		}
	}
}

// An unpositioned node has no station (/station 404s it) and so no photo,
// even with an approved one on file.
func TestNodeShare1146_UnpositionedNodeNoPhoto(t *testing.T) {
	e := newPhotoCardEnv(t, nil)
	pk := e.twoPhotoNode(t)
	if _, err := e.srv.db.conn.Exec(`UPDATE nodes SET lat = NULL, lon = NULL WHERE public_key = ?`, pk); err != nil {
		t.Fatal(err)
	}
	e.srv.store.InvalidateNodeCache()
	if ns := e.share(t, pk); ns.photoID != "" {
		t.Fatalf("unpositioned node: photoID %q", ns.photoID)
	}
	e.card(t, pk)
	if e.lastDrawn(t) != nil || e.reads.Load() != 0 {
		t.Fatalf("drew %v after %d reads", sizeOf(e.lastDrawn(t)), e.reads.Load())
	}
}

// The card draws differently with a photo, so the renderer version moved
// on from #811's: no crawler keeps a card drawn by the old layout.
func TestNodeShare1146_RendererVersionBumped(t *testing.T) {
	if nodeCardRendererVersion == "811m3.1" {
		t.Fatal("nodeCardRendererVersion is still #811's")
	}
}
