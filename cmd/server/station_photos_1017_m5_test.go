package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1017 M5 — station photos, the read-only server side: the upload's gates
// and refusals, the decode semaphore, the inbox as the only write, the
// public route and its single 404, /station, the owner's status and the
// admin routes.

const (
	photoClaim   = "a000000000000001"
	photoIDTest  = "0123456789abcdef"
	photoIDOther = "fedcba9876543210"
)

func photosEnv(t *testing.T, mod func(*antennaclaim.Config)) *claim789Env {
	t.Helper()
	env := newClaim789Env(t, claimAdminKey, detailsOn(mod), nil)
	if env.svc.photos.root == "" {
		t.Fatal("no photo root")
	}
	return env
}

// upload POSTs body as the photo of claim id with Content-Type ct.
func (e *claim789Env) upload(id, ct string, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/api/antenna-claims/requests/"+id+"/photo", bytes.NewReader(body))
	if ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	e.now = e.now.Add(time.Millisecond)
	return w
}

// approvedStation inserts an approved details claim in force for pk.
func (e *claim789Env) approvedStation(t *testing.T, id, pk string) {
	t.Helper()
	e.insert898(t, stationRow(id, pk))
}

// storePhoto writes a photo as the ingestor leaves it: the files under
// PhotoDir/<id>/ and the row; an approved photo goes last in the node's
// order (#1304 M1), as the ingestor's approvePhoto places it.
func (e *claim789Env) storePhoto(t *testing.T, id, claimID, pk, status string) (full, thumb []byte) {
	t.Helper()
	full, thumb = encodeTestJPEG(t, quadImage(160, 120)), encodeTestJPEG(t, quadImage(48, 36))
	dir := filepath.Join(e.svc.photos.root, id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, antennaclaim.PhotoFullName), full, 0o600)
	os.WriteFile(filepath.Join(dir, antennaclaim.PhotoThumbName), thumb, 0o600)
	var reviewed interface{}
	if status == antennaclaim.PhotoApproved {
		reviewed = e.now.UnixMilli()
	}
	sha := strings.Repeat("a", 64)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at, position)
		VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, 160, 120, ?7, ?8, CASE WHEN ?4 = 'approved'
			THEN COALESCE((SELECT MAX(position) + 1 FROM node_claim_photos WHERE pubkey = ?3 AND status = 'approved'), 0) ELSE 0 END)`,
		id, claimID, pk, status, sha, len(full)+len(thumb), e.now.UnixMilli(), reviewed); err != nil {
		t.Fatal(err)
	}
	e.svc.invalidateOwners()
	return full, thumb
}

// treeFiles lists every regular file under root, relative.
func treeFiles(t *testing.T, root string) []string {
	t.Helper()
	var out []string
	filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			rel, _ := filepath.Rel(root, p)
			out = append(out, rel)
		}
		return nil
	})
	sort.Strings(out)
	return out
}

func sha(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// ── Upload ────────────────────────────────────────────────────────────────

// An accepted upload writes the re-encoded files under inbox/ and queues
// one command: no other file appears next to the database, the raw upload
// never reaches the disk, and the database is untouched.
func TestStationPhotos1017M5_UploadWritesOnlyTheInbox(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.approvedStation(t, photoClaim, pk)
	base := filepath.Dir(env.svc.photos.root)
	before := treeFiles(t, base)
	var rowsBefore int
	env.srv.db.conn.QueryRow(`SELECT COUNT(*) FROM node_claim_photos`).Scan(&rowsBefore)

	in := withMetadata(encodeTestJPEG(t, quadImage(400, 300)), 6)
	w := env.upload(photoClaim, "image/jpeg", in)
	if w.Code != http.StatusAccepted {
		t.Fatalf("upload: %d %s", w.Code, w.Body)
	}
	resp := decode[StationPhotoUploadResponse](t, w)
	if !antennaclaim.ValidPhotoID(resp.PhotoID) || resp.Status != antennaclaim.RequestQueued || resp.Width != 300 || resp.Height != 400 {
		t.Fatalf("response %+v", resp)
	}
	cmds := env.queued(t)
	if len(cmds) != 1 {
		t.Fatalf("%d commands queued", len(cmds))
	}
	c := cmds[0]
	if c.Op != antennaclaim.OpPhotoSubmit || c.RequestID != resp.PhotoID || c.PhotoID != resp.PhotoID || c.ClaimID != photoClaim || c.Validate() != nil {
		t.Fatalf("command %+v", c)
	}
	var newFiles []string
	for _, f := range treeFiles(t, base) {
		if !inList(before, f) {
			newFiles = append(newFiles, f)
		}
	}
	inbox := filepath.Join(antennaclaim.PhotoDirName, antennaclaim.PhotoInboxName, resp.PhotoID)
	for _, f := range newFiles {
		if !strings.HasPrefix(f, inbox+string(filepath.Separator)) && !strings.HasPrefix(f, antennaclaim.QueueDirName+string(filepath.Separator)) {
			t.Errorf("the server wrote %s, outside the inbox and the queue", f)
		}
	}
	full, err := os.ReadFile(filepath.Join(base, inbox, antennaclaim.PhotoFullName))
	if err != nil {
		t.Fatal(err)
	}
	thumb, err := os.ReadFile(filepath.Join(base, inbox, antennaclaim.PhotoThumbName))
	if err != nil {
		t.Fatal(err)
	}
	if sha(full) != c.Photo.FullSHA256 || len(full) != c.Photo.FullBytes || sha(thumb) != c.Photo.ThumbSHA256 || len(thumb) != c.Photo.ThumbBytes {
		t.Fatal("the queued hashes and sizes do not match the inbox files")
	}
	assertClean(t, "stored full", full)
	for _, f := range newFiles {
		b, _ := os.ReadFile(filepath.Join(base, f))
		if bytes.Equal(b, in) {
			t.Errorf("the raw upload reached the disk as %s", f)
		}
	}
	if info, err := os.Stat(filepath.Join(base, inbox)); err != nil || info.Mode().Perm() != 0o700 {
		t.Errorf("inbox entry mode: %v %v", info, err)
	}
	var rowsAfter int
	env.srv.db.conn.QueryRow(`SELECT COUNT(*) FROM node_claim_photos`).Scan(&rowsAfter)
	if rowsAfter != rowsBefore {
		t.Fatal("the server wrote a photo row")
	}
}

// A full claim queue refuses the upload (503) and removes the inbox entry
// it had written: nothing stays behind next to the database.
func TestStationPhotos1017M5_QueueFullLeavesNothing(t *testing.T) {
	env := photosEnv(t, func(c *antennaclaim.Config) { c.MaxQueuedRequests = 1 })
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.approvedStation(t, photoClaim, pk)
	if w := env.post(pk, `{"heightM":12}`); w.Code != http.StatusAccepted {
		t.Fatalf("filling the queue: %d %s", w.Code, w.Body)
	}
	base := filepath.Dir(env.svc.photos.root)
	before := treeFiles(t, base)
	w := env.upload(photoClaim, "image/jpeg", encodeTestJPEG(t, quadImage(64, 48)))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("upload into a full queue: %d %s", w.Code, w.Body)
	}
	if after := treeFiles(t, base); strings.Join(after, ",") != strings.Join(before, ",") {
		t.Fatalf("files left behind: %v → %v", before, after)
	}
}

func TestStationPhotos1017M5_UploadGates(t *testing.T) {
	no := false
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	for name, tc := range map[string]struct {
		mod   func(*antennaclaim.Config)
		key   string
		setup func(e *claim789Env, pk string)
		want  int
	}{
		"photos off": {mod: func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} },
			setup: func(e *claim789Env, pk string) { e.approvedStation(t, photoClaim, pk) }, want: http.StatusForbidden},
		"details off": {mod: func(c *antennaclaim.Config) { c.DetailsEnabled = false },
			setup: func(e *claim789Env, pk string) { e.approvedStation(t, photoClaim, pk) }, want: http.StatusForbidden},
		"weak api key": {key: "changeme",
			setup: func(e *claim789Env, pk string) { e.approvedStation(t, photoClaim, pk) }, want: http.StatusForbidden},
		"unknown claim": {setup: func(e *claim789Env, pk string) {}, want: http.StatusNotFound},
		"hidden node": {setup: func(e *claim789Env, pk string) {
			e.srv.cfg.SetHiddenNamePrefixes([]string{"Roo"})
			e.approvedStation(t, photoClaim, pk)
		}, want: http.StatusNotFound},
		"pending claim": {setup: func(e *claim789Env, pk string) {
			r := stationRow(photoClaim, pk)
			r.status, r.dIn = antennaclaim.StatusPending, false
			e.insert898(t, r)
		}, want: http.StatusConflict},
		"height-only claim": {setup: func(e *claim789Env, pk string) {
			h := 10.0
			e.insertClaim(t, photoClaim, pk, &h, antennaclaim.StatusApproved, est789Lat, est789Lon)
		}, want: http.StatusConflict},
		"details no longer in force": {setup: func(e *claim789Env, pk string) {
			r := stationRow(photoClaim, pk)
			r.dIn = false
			e.insert898(t, r)
		}, want: http.StatusConflict},
		"rejected claim": {setup: func(e *claim789Env, pk string) {
			r := stationRow(photoClaim, pk)
			r.status, r.dIn = antennaclaim.StatusRejected, false
			e.insert898(t, r)
		}, want: http.StatusConflict},
		"outside the upload window": {setup: func(e *claim789Env, pk string) {
			r := stationRow(photoClaim, pk)
			r.provenAt = e.now.Add(-7*24*time.Hour - time.Second).UnixMilli()
			e.insert898(t, r)
		}, want: http.StatusConflict},
		"proven claim, in the window": {setup: func(e *claim789Env, pk string) {
			r := stationRow(photoClaim, pk)
			r.status, r.dIn = antennaclaim.StatusProven, false
			r.provenAt = e.now.Add(-7*24*time.Hour + time.Minute).UnixMilli()
			e.insert898(t, r)
		}, want: http.StatusAccepted},
	} {
		t.Run(name, func(t *testing.T) {
			key := tc.key
			if key == "" {
				key = claimAdminKey
			}
			env := newClaim789Env(t, key, detailsOn(tc.mod), nil)
			pk := pk789("a")
			env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
			tc.setup(env, pk)
			w := env.upload(photoClaim, "image/jpeg", jpg)
			if w.Code != tc.want {
				t.Fatalf("status %d (%s), want %d", w.Code, w.Body, tc.want)
			}
			if tc.want == http.StatusAccepted {
				return
			}
			if n := len(env.queued(t)); n != 0 {
				t.Fatalf("%d commands queued", n)
			}
			if env.svc.photos.root != "" {
				if files := treeFiles(t, env.svc.photos.root); len(files) != 0 {
					t.Fatalf("files written: %v", files)
				}
			}
		})
	}
}

// Wrong types, oversize bodies and bombs are refused, each before any
// decode, and a refusal costs no budget.
func TestStationPhotos1017M5_UploadRefusals(t *testing.T) {
	env := photosEnv(t, func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{UploadsPerHourPerIP: 2} })
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.approvedStation(t, photoClaim, pk)
	decodes := countDecodes(t)
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	var pngBuf bytes.Buffer
	pngEncode(t, &pngBuf)
	for name, tc := range map[string]struct {
		ct   string
		body []byte
		want int
	}{
		"no content type":          {"", jpg, http.StatusUnsupportedMediaType},
		"text/html":                {"text/html", jpg, http.StatusUnsupportedMediaType},
		"image/gif":                {"image/gif", []byte("GIF89a"), http.StatusUnsupportedMediaType},
		"image/svg+xml":            {"image/svg+xml", []byte("<svg/>"), http.StatusUnsupportedMediaType},
		"png declared, jpeg sent":  {"image/png", jpg, http.StatusUnsupportedMediaType},
		"jpeg declared, png sent":  {"image/jpeg", pngBuf.Bytes(), http.StatusUnsupportedMediaType},
		"jpeg declared, html sent": {"image/jpeg", []byte("<!doctype html><script>alert(1)</script>"), http.StatusUnsupportedMediaType},
		"jpeg declared, svg sent":  {"image/jpeg", []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`), http.StatusUnsupportedMediaType},
		"30000x30000 header JPEG":  {"image/jpeg", jpegHeaderOnly(30000, 30000, 0xC0, 0x22), http.StatusRequestEntityTooLarge},
		"PNG decompression bomb":   {"image/png", pngHeader(30000, 30000, 8, 6, 0), http.StatusRequestEntityTooLarge},
		"garbage after JPEG magic": {"image/jpeg", []byte{0xFF, 0xD8, 0xFF, 0x00, 0x01, 0x02}, http.StatusBadRequest},
		"over 8 MiB, chunked":      {"image/jpeg", append(append([]byte{}, jpg...), make([]byte, 8<<20)...), http.StatusRequestEntityTooLarge},
	} {
		req := httptest.NewRequest("POST", "/api/antenna-claims/requests/"+photoClaim+"/photo", io.MultiReader(bytes.NewReader(tc.body)))
		req.ContentLength = -1 // chunked: only the reader's cap stops it
		if tc.ct != "" {
			req.Header.Set("Content-Type", tc.ct)
		}
		w := httptest.NewRecorder()
		env.router.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Errorf("%s: %d %s, want %d", name, w.Code, w.Body, tc.want)
		}
	}
	// A declared Content-Length over the cap is refused before the body is
	// read at all.
	req := httptest.NewRequest("POST", "/api/antenna-claims/requests/"+photoClaim+"/photo", readerThatFails{t})
	req.Header.Set("Content-Type", "image/jpeg")
	req.ContentLength = 8<<20 + 1
	w := httptest.NewRecorder()
	env.router.ServeHTTP(w, req)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("Content-Length over the cap: %d", w.Code)
	}
	if n := decodes.Load(); n != 0 {
		t.Fatalf("%d decodes ran for refused uploads", n)
	}
	if n := len(env.queued(t)); n != 0 {
		t.Fatalf("%d commands queued", n)
	}
	// None of the refusals spent the per-IP budget of 2: two uploads pass,
	// the third is limited.
	for i, want := range []int{http.StatusAccepted, http.StatusAccepted, http.StatusTooManyRequests} {
		if w := env.upload(photoClaim, "image/jpeg", jpg); w.Code != want {
			t.Fatalf("upload %d: %d %s, want %d", i+1, w.Code, w.Body, want)
		}
	}
}

func inList(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

type readerThatFails struct{ t *testing.T }

func (r readerThatFails) Read([]byte) (int, error) {
	r.t.Error("the body was read")
	return 0, io.EOF
}

func pngEncode(t *testing.T, w io.Writer) {
	t.Helper()
	if err := png.Encode(w, quadImage(64, 48)); err != nil {
		t.Fatal(err)
	}
}

// Perf: at most photoDecodeSlots (2) uploads decode at once; the third gets
// 503 with Retry-After at once, without waiting and without spending its
// per-IP budget; a freed slot is reused.
func TestStationPhotos1017M5_DecodeSemaphoreAtTwo(t *testing.T) {
	if photoDecodeSlots != 2 {
		t.Fatalf("photoDecodeSlots = %d, want 2", photoDecodeSlots)
	}
	env := photosEnv(t, func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{UploadsPerHourPerIP: 3} })
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.approvedStation(t, photoClaim, pk)
	entered, release := make(chan struct{}, 4), make(chan struct{})
	orig := decodePhoto
	decodePhoto = func(b []byte, f string) (image.Image, error) {
		entered <- struct{}{}
		<-release
		return orig(b, f)
	}
	t.Cleanup(func() { decodePhoto = orig })
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	post := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/antenna-claims/requests/"+photoClaim+"/photo", bytes.NewReader(jpg))
		req.Header.Set("Content-Type", "image/jpeg")
		w := httptest.NewRecorder()
		env.router.ServeHTTP(w, req)
		return w
	}
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i := range codes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i] = post().Code
		}(i)
	}
	for i := 0; i < 2; i++ {
		select {
		case <-entered:
		case <-time.After(30 * time.Second):
			t.Fatal("the first two uploads did not both reach the decoder")
		}
	}
	var once sync.Once
	free := func() { once.Do(func() { close(release) }) }
	t.Cleanup(free)
	start := time.Now()
	third := make(chan *httptest.ResponseRecorder, 1)
	go func() { third <- post() }()
	var w *httptest.ResponseRecorder
	select {
	case w = <-third:
	case <-entered:
		free()
		t.Fatal("a third upload reached the decoder while two held it")
	case <-time.After(30 * time.Second):
		free()
		t.Fatal("the third upload waited for a slot instead of answering 503")
	}
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") != "5" {
		t.Fatalf("third concurrent upload: %d Retry-After=%q, want 503 and 5", w.Code, w.Header().Get("Retry-After"))
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("the busy answer waited %v", d)
	}
	free()
	wg.Wait()
	if codes[0] != http.StatusAccepted || codes[1] != http.StatusAccepted {
		t.Fatalf("held uploads: %v", codes)
	}
	// The slot is free again, and the 503 cost no budget (3 per hour: 2
	// used, the third is this one).
	if w := post(); w.Code != http.StatusAccepted {
		t.Fatalf("after release: %d %s", w.Code, w.Body)
	}
}

// ── Owner status ──────────────────────────────────────────────────────────

func TestStationPhotos1017M5_Status(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.approvedStation(t, photoClaim, pk)
	w := env.upload(photoClaim, "image/jpeg", encodeTestJPEG(t, quadImage(64, 48)))
	id := decode[StationPhotoUploadResponse](t, w).PhotoID
	get := func(id string) *httptest.ResponseRecorder {
		return env.do("GET", "/api/antenna-claims/photos/"+id, "", "")
	}
	if got := decode[StationPhotoStatusResponse](t, get(id)); got.Status != antennaclaim.RequestQueued {
		t.Fatalf("queued: %+v", got)
	}
	env.queue.CompleteValue(id, antennaclaim.Result{RequestID: id, Status: antennaclaim.RequestError, Error: "photo storage is full"})
	if got := decode[StationPhotoStatusResponse](t, get(id)); got.Status != antennaclaim.RequestError || got.Error != "photo storage is full" {
		t.Fatalf("refused: %+v", got)
	}
	env.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoPending)
	if got := decode[StationPhotoStatusResponse](t, get(photoIDTest)); got.Status != antennaclaim.PhotoPending {
		t.Fatalf("stored: %+v", got)
	}
	for name, path := range map[string]string{"unknown": photoIDOther, "bad id": "0123", "long id": photoIDTest + "00"} {
		if w := get(path); w.Code != http.StatusNotFound && w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	// Accepted once, gone now: 404, never which.
	env.queue.CompleteValue(photoIDOther, antennaclaim.Result{RequestID: photoIDOther, Status: antennaclaim.PhotoPending})
	if w := get(photoIDOther); w.Code != http.StatusNotFound {
		t.Fatalf("gone: %d", w.Code)
	}
	env.srv.cfg.SetHiddenNamePrefixes([]string{"Roo"})
	if w := get(photoIDTest); w.Code != http.StatusNotFound {
		t.Fatalf("hidden: %d", w.Code)
	}
}

// ── Public ────────────────────────────────────────────────────────────────

func photoURL(pk, id, size string) string {
	u := "/api/nodes/" + pk + "/photo/" + id + ".jpg"
	if size != "" {
		u += "?size=" + size
	}
	return u
}

func TestStationPhotos1017M5_PublicServesImmutable(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.approvedStation(t, photoClaim, pk)
	full, thumb := env.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoApproved)
	for size, want := range map[string][]byte{"": full, "full": full, "thumb": thumb} {
		w := env.do("GET", photoURL(pk, photoIDTest, size), "", "")
		if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), want) {
			t.Fatalf("size %q: %d, %d bytes", size, w.Code, w.Body.Len())
		}
		h := w.Header()
		if h.Get("Cache-Control") != "public, max-age=31536000, immutable" || h.Get("Content-Type") != "image/jpeg" ||
			h.Get("X-Content-Type-Options") != "nosniff" || h.Get("ETag") == "" {
			t.Fatalf("size %q headers: %v", size, h)
		}
		req := httptest.NewRequest("GET", photoURL(pk, photoIDTest, size), nil)
		req.Header.Set("If-None-Match", h.Get("ETag"))
		w2 := httptest.NewRecorder()
		env.router.ServeHTTP(w2, req)
		if w2.Code != http.StatusNotModified || w2.Body.Len() != 0 {
			t.Fatalf("size %q revalidation: %d", size, w2.Code)
		}
	}
	// /station lists it; the pending one is not listed.
	env.storePhoto(t, photoIDOther, photoClaim, pk, antennaclaim.PhotoPending)
	st := env.station(t, pk)
	if len(st.Photos) != 1 || st.Photos[0].ID != photoIDTest || st.Photos[0].Width != 160 || st.Photos[0].Height != 120 || st.Photos[0].ApprovedAt == 0 {
		t.Fatalf("/station photos: %+v", st.Photos)
	}
}

// Every case that does not serve a photo answers exactly the 404 of an
// unknown node: status, headers and body (#743).
func TestStationPhotos1017M5_Public404Identical(t *testing.T) {
	no := false
	type variant struct {
		mod   func(*antennaclaim.Config)
		setup func(e *claim789Env, pk string)
		path  func(pk string) string
	}
	approved := func(e *claim789Env, pk string) {
		e.approvedStation(t, photoClaim, pk)
		e.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoApproved)
	}
	std := func(pk string) string { return photoURL(pk, photoIDTest, "") }
	cases := map[string]variant{
		"unknown node": {setup: func(e *claim789Env, pk string) {}, path: func(string) string { return photoURL(pk789("b"), photoIDTest, "") }},
		"hidden node":  {setup: func(e *claim789Env, pk string) { approved(e, pk); e.srv.cfg.SetHiddenNamePrefixes([]string{"Roo"}) }, path: std},
		"stale":        {setup: func(e *claim789Env, pk string) { approved(e, pk); e.move(t, pk, est789Lat+60/111320.0, est789Lon) }, path: std},
		"pending photo": {setup: func(e *claim789Env, pk string) {
			e.approvedStation(t, photoClaim, pk)
			e.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoPending)
		}, path: std},
		"photos off":  {mod: func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} }, setup: approved, path: std},
		"details off": {mod: func(c *antennaclaim.Config) { c.DetailsEnabled = false }, setup: approved, path: std},
		"claim not in force": {setup: func(e *claim789Env, pk string) {
			r := stationRow(photoClaim, pk)
			r.dIn = false
			e.insert898(t, r)
			e.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoApproved)
		}, path: std},
		"files gone": {setup: func(e *claim789Env, pk string) {
			approved(e, pk)
			os.RemoveAll(filepath.Join(e.svc.photos.root, photoIDTest))
		}, path: std},
		"unknown photo":       {setup: approved, path: func(pk string) string { return photoURL(pk, photoIDOther, "") }},
		"another node's":      {setup: approved, path: func(string) string { return photoURL(pk789("c"), photoIDTest, "") }},
		"bad size":            {setup: approved, path: func(pk string) string { return photoURL(pk, photoIDTest, "original") }},
		"png extension":       {setup: approved, path: func(pk string) string { return "/api/nodes/" + pk + "/photo/" + photoIDTest + ".png" }},
		"no extension":        {setup: approved, path: func(pk string) string { return "/api/nodes/" + pk + "/photo/" + photoIDTest }},
		"upper-case id":       {setup: approved, path: func(pk string) string { return photoURL(pk, strings.ToUpper("abcdef0123456789"), "") }},
		"backslash traversal": {setup: approved, path: func(pk string) string { return "/api/nodes/" + pk + "/photo/..%5c..%5cetc%5cpasswd.jpg" }},
		"dot-dot id":          {setup: approved, path: func(pk string) string { return "/api/nodes/" + pk + "/photo/...........jpg" }},
		"inbox name":          {setup: approved, path: func(pk string) string { return "/api/nodes/" + pk + "/photo/inbox.jpg" }},
		"bad pubkey":          {setup: approved, path: func(string) string { return photoURL("zz", photoIDTest, "") }},
	}
	type answer struct {
		code             int
		ct, cache, nosni string
		body             string
	}
	var ref *answer
	refName := ""
	names := make([]string, 0, len(cases))
	for n := range cases {
		names = append(names, n)
	}
	sort.Strings(names)
	// The pass case proves the fixture serves at all.
	{
		env := photosEnv(t, nil)
		pk := pk789("a")
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		approved(env, pk)
		if w := env.do("GET", std(pk), "", ""); w.Code != http.StatusOK {
			t.Fatalf("the approved photo is not served (%d): the 404s prove nothing", w.Code)
		}
	}
	for _, name := range names {
		tc := cases[name]
		env := photosEnv(t, tc.mod)
		if tc.mod != nil && !env.svc.photos.enabled && name != "photos off" && name != "details off" {
			t.Fatalf("%s: photos off", name)
		}
		pk := pk789("a")
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.addNode(t, pk789("c"), "Hill", "repeater", est789Lat, est789Lon)
		tc.setup(env, pk)
		w := env.do("GET", tc.path(pk), "", "")
		got := answer{w.Code, w.Header().Get("Content-Type"), w.Header().Get("Cache-Control"), w.Header().Get("X-Content-Type-Options"), w.Body.String()}
		if got.code != http.StatusNotFound {
			t.Errorf("%s: %d %s, want 404", name, got.code, got.body)
			continue
		}
		if ref == nil {
			ref, refName = &got, name
			continue
		}
		if got != *ref {
			t.Errorf("%s answers %+v, %s answers %+v: not identical", name, got, refName, *ref)
		}
	}
	if ref == nil || ref.cache != "no-store" {
		t.Fatalf("reference 404: %+v", ref)
	}
	// A slash, encoded or not, never reaches the handler: the router
	// cleans the path and redirects, so no file outside the store is read.
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	approved(env, pk)
	for _, p := range []string{"/api/nodes/" + pk + "/photo/..%2f..%2f..%2fetc%2fpasswd.jpg", "/api/nodes/" + pk + "/photo/../../../../etc/passwd"} {
		if w := env.do("GET", p, "", ""); w.Code == http.StatusOK || strings.Contains(w.Body.String(), "root:") {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
}

func TestStationPhotos1017M5_StationPhotosGate(t *testing.T) {
	no := false
	for name, tc := range map[string]struct {
		mod  func(*antennaclaim.Config)
		move bool
		want int
	}{
		"on":    {nil, false, 1},
		"off":   {func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} }, false, 0},
		"stale": {nil, true, 0},
	} {
		env := photosEnv(t, tc.mod)
		pk := pk789("a")
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.approvedStation(t, photoClaim, pk)
		env.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoApproved)
		if tc.move {
			env.move(t, pk, est789Lat+60/111320.0, est789Lon)
		}
		st := env.station(t, pk)
		if len(st.Photos) != tc.want {
			t.Errorf("%s: %d photos, want %d", name, len(st.Photos), tc.want)
		}
		if raw := env.do("GET", "/api/nodes/"+pk+"/station", "", "").Body.String(); tc.want == 0 && strings.Contains(raw, "photos") {
			t.Errorf("%s: the body names photos: %s", name, raw)
		}
	}
	// The config route reports the switch.
	env := photosEnv(t, nil)
	var cfg AntennaClaimConfigResponse
	json.Unmarshal(env.do("GET", "/api/antenna-claims/config", "", "").Body.Bytes(), &cfg)
	if !cfg.PhotosEnabled {
		t.Fatal("config: photosEnabled false with details on (default on)")
	}
}

// ── Admin ─────────────────────────────────────────────────────────────────

func TestStationPhotos1017M5_AdminRoutes(t *testing.T) {
	env := photosEnv(t, nil)
	pk, hidden := pk789("a"), pk789("d")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.addNode(t, hidden, "private-mast", "repeater", est789Lat, est789Lon)
	env.srv.cfg.SetHiddenNamePrefixes([]string{"private-"})
	env.approvedStation(t, photoClaim, pk)
	env.approvedStation(t, "a000000000000009", hidden)
	full, _ := env.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoPending)
	env.storePhoto(t, photoIDOther, photoClaim, pk, antennaclaim.PhotoApproved)
	env.storePhoto(t, "1111111111111111", "a000000000000009", hidden, antennaclaim.PhotoPending)

	for _, path := range []string{"/api/admin/antenna-claims/photos", "/api/admin/antenna-claims/photos/" + photoIDTest} {
		if w := env.do("GET", path, "", ""); w.Code == http.StatusOK {
			t.Fatalf("%s without the key: 200", path)
		}
	}
	for _, path := range []string{"approve", "reject"} {
		if w := env.do("POST", "/api/admin/antenna-claims/photos/"+photoIDTest+"/"+path, "", ""); w.Code == http.StatusAccepted {
			t.Fatalf("%s without the key: 202", path)
		}
	}
	list := decode[AdminClaimPhotoListResponse](t, env.do("GET", "/api/admin/antenna-claims/photos", "", claimAdminKey))
	if !list.Enabled || len(list.Photos) != 2 {
		t.Fatalf("list: %+v (the hidden node's photo must be left out)", list)
	}
	pending := decode[AdminClaimPhotoListResponse](t, env.do("GET", "/api/admin/antenna-claims/photos?status=pending", "", claimAdminKey))
	if len(pending.Photos) != 1 || pending.Photos[0].ID != photoIDTest || !pending.Photos[0].Servable || pending.Photos[0].ClaimID != photoClaim || pending.Photos[0].Name != "Roof" {
		t.Fatalf("pending list: %+v", pending.Photos)
	}
	if w := env.do("GET", "/api/admin/antenna-claims/photos?status=rejected", "", claimAdminKey); w.Code != http.StatusBadRequest {
		t.Fatalf("bad filter: %d", w.Code)
	}
	img := env.do("GET", "/api/admin/antenna-claims/photos/"+photoIDTest, "", claimAdminKey)
	if img.Code != http.StatusOK || !bytes.Equal(img.Body.Bytes(), full) || img.Header().Get("Cache-Control") != "no-store" || img.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("admin image: %d %v", img.Code, img.Header())
	}
	// A hidden node's photo is out of the list, but an administrator can
	// still look at it and take it down by its id (#1100 N4), with the key.
	if w := env.do("GET", "/api/admin/antenna-claims/photos/1111111111111111", "", claimAdminKey); w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("hidden node's image: %d %v", w.Code, w.Header())
	}
	if w := env.do("GET", "/api/admin/antenna-claims/photos/1111111111111111", "", ""); w.Code == http.StatusOK {
		t.Fatal("hidden node's image without the key: 200")
	}
	if w := env.do("GET", "/api/admin/antenna-claims/photos/2222222222222222", "", claimAdminKey); w.Code != http.StatusNotFound {
		t.Fatalf("unknown photo's image: %d", w.Code)
	}
	// Decisions.
	if w := env.do("POST", "/api/admin/antenna-claims/photos/"+photoIDOther+"/approve", "", claimAdminKey); w.Code != http.StatusConflict {
		t.Fatalf("approve an approved photo: %d", w.Code)
	}
	if w := env.do("POST", "/api/admin/antenna-claims/photos/"+photoIDTest+"/approve", "", claimAdminKey); w.Code != http.StatusAccepted {
		t.Fatalf("approve: %d %s", w.Code, w.Body)
	}
	if w := env.do("POST", "/api/admin/antenna-claims/photos/"+photoIDOther+"/reject", "", claimAdminKey); w.Code != http.StatusAccepted {
		t.Fatalf("reject an approved photo: %d", w.Code)
	}
	if w := env.do("POST", "/api/admin/antenna-claims/photos/1111111111111111/approve", "", claimAdminKey); w.Code != http.StatusNotFound {
		t.Fatalf("approve a hidden node's photo: %d", w.Code)
	}
	if w := env.do("POST", "/api/admin/antenna-claims/photos/1111111111111111/reject", "", claimAdminKey); w.Code != http.StatusAccepted {
		t.Fatalf("reject a hidden node's photo: %d", w.Code)
	}
	if w := env.do("POST", "/api/admin/antenna-claims/photos/2222222222222222/reject", "", claimAdminKey); w.Code != http.StatusNotFound {
		t.Fatalf("reject an unknown photo: %d", w.Code)
	}
	byOp := map[string][]string{}
	for _, c := range env.queued(t) {
		byOp[c.Op] = append(byOp[c.Op], c.PhotoID)
	}
	sort.Strings(byOp[antennaclaim.OpPhotoReject])
	if len(byOp) != 2 || len(byOp[antennaclaim.OpPhotoApprove]) != 1 || byOp[antennaclaim.OpPhotoApprove][0] != photoIDTest ||
		strings.Join(byOp[antennaclaim.OpPhotoReject], ",") != "1111111111111111,"+photoIDOther {
		t.Fatalf("queued: %+v", byOp)
	}
	// The owner's status still answers a hidden node's photo like an
	// unknown one.
	if w := env.do("GET", "/api/antenna-claims/photos/1111111111111111", "", ""); w.Code != http.StatusNotFound {
		t.Fatalf("owner status of a hidden node's photo: %d", w.Code)
	}
}

func TestStationPhotos1017M5_AdminApproveNeedsServableClaim(t *testing.T) {
	no := false
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	r := stationRow(photoClaim, pk)
	r.status, r.dIn = antennaclaim.StatusProven, false
	env.insert898(t, r)
	env.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoPending)
	if w := env.do("POST", "/api/admin/antenna-claims/photos/"+photoIDTest+"/approve", "", claimAdminKey); w.Code != http.StatusConflict {
		t.Fatalf("approve on a proven claim: %d", w.Code)
	}
	off := photosEnv(t, func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} })
	off.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	off.approvedStation(t, photoClaim, pk)
	off.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoPending)
	if w := off.do("POST", "/api/admin/antenna-claims/photos/"+photoIDTest+"/approve", "", claimAdminKey); w.Code != http.StatusForbidden {
		t.Fatalf("approve while off: %d", w.Code)
	}
	if w := off.do("POST", "/api/admin/antenna-claims/photos/"+photoIDTest+"/reject", "", claimAdminKey); w.Code != http.StatusAccepted {
		t.Fatalf("reject while off: %d (a photo can always be taken down)", w.Code)
	}
}

// photo:"keep" rides the claim; it needs details.
func TestStationPhotos1017M5_ClaimKeepPhotos(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	for body, want := range map[string]int{
		`{"details":{"installation":"mast"},"photo":"keep"}`: http.StatusAccepted,
		`{"heightM":12,"photo":"keep"}`:                      http.StatusBadRequest,
		`{"clearDetails":true,"photo":"keep"}`:               http.StatusBadRequest,
		`{"details":{"installation":"mast"},"photo":"drop"}`: http.StatusBadRequest,
	} {
		if w := env.post(pk, body); w.Code != want {
			t.Errorf("%s: %d %s, want %d", body, w.Code, w.Body, want)
		}
	}
	cmds := env.queued(t)
	if len(cmds) != 1 || !cmds[0].KeepPhotos {
		t.Fatalf("queued: %+v", cmds)
	}
}

// The station photo response types join the public types the contact
// reflection test walks.
func init() {
	publicResponseTypes = append(publicResponseTypes,
		StationPhotoUploadResponse{}, StationPhotoStatusResponse{}, antennaclaim.StationPhoto{})
}
