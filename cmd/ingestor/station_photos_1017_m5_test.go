package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1017 M5 — station photos, the writer side: the submit re-checks the
// claim, the files and the caps and moves the inbox entry; photos are never
// approved automatically; every deletion trigger removes the row and the
// files; the sweep heals a crash between a commit and its unlink.

func photosOn(mod func(*antennaclaim.Config)) *antennaclaim.Config {
	on := true
	c := &antennaclaim.Config{Enabled: &on, DetailsEnabled: true}
	if mod != nil {
		mod(c)
	}
	return c
}

// testJPEG encodes a w×h JPEG with no metadata.
func testJPEG(t *testing.T, w, h int, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for i := 0; i < len(img.Pix); i += 4 {
		img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = c.R, c.G, c.B, 255
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func sum256(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// inboxPhoto writes a photo's two files into the inbox as the server does
// and returns what the server would announce.
func (r *claimRig) inboxPhoto(id string) antennaclaim.PhotoFiles {
	r.t.Helper()
	full, thumb := testJPEG(r.t, 160, 120, color.RGBA{200, 40, 40, 255}), testJPEG(r.t, 48, 36, color.RGBA{200, 40, 40, 255})
	dir := r.store.photoInbox(id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		r.t.Fatal(err)
	}
	for name, b := range map[string][]byte{antennaclaim.PhotoFullName: full, antennaclaim.PhotoThumbName: thumb} {
		if err := os.WriteFile(filepath.Join(dir, name), b, 0o600); err != nil {
			r.t.Fatal(err)
		}
	}
	return antennaclaim.PhotoFiles{FullSHA256: sum256(full), ThumbSHA256: sum256(thumb), FullBytes: len(full), ThumbBytes: len(thumb),
		Width: 160, Height: 120, ThumbWidth: 48, ThumbHeight: 36}
}

// submitPhoto queues OpPhotoSubmit for files already in the inbox.
func (r *claimRig) submitPhoto(id, claimID string, f antennaclaim.PhotoFiles) antennaclaim.Result {
	r.t.Helper()
	r.enqueue(antennaclaim.Command{RequestID: id, Op: antennaclaim.OpPhotoSubmit, PhotoID: id, ClaimID: claimID, Photo: &f})
	r.runner.RunOnce(context.Background())
	r.clock = r.clock.Add(time.Second)
	return r.result(id)
}

func (r *claimRig) uploadPhoto(id, claimID string) antennaclaim.Result {
	r.t.Helper()
	return r.submitPhoto(id, claimID, r.inboxPhoto(id))
}

func (r *claimRig) decidePhoto(op, photoID string) antennaclaim.Result {
	r.t.Helper()
	r.ts++
	id := fmt.Sprintf("f%015x", r.ts)
	r.enqueue(antennaclaim.Command{RequestID: id, Op: op, PhotoID: photoID})
	r.runner.RunOnce(context.Background())
	r.clock = r.clock.Add(time.Second)
	return r.result(id)
}

// photoState is a photo's row status ("" when there is none), its claim,
// and whether its stored and inbox directories exist.
type photoState struct {
	status, claim string
	stored, inbox bool
}

func (r *claimRig) photo(id string) photoState {
	r.t.Helper()
	var p photoState
	err := r.store.db.QueryRow(`SELECT status, request_id FROM node_claim_photos WHERE photo_id = ?`, id).Scan(&p.status, &p.claim)
	if err != nil && !strings.Contains(err.Error(), "no rows") {
		r.t.Fatal(err)
	}
	_, err = os.Stat(r.store.photoStored(id))
	p.stored = err == nil
	_, err = os.Stat(r.store.photoInbox(id))
	p.inbox = err == nil
	return p
}

func (r *claimRig) wantGone(what, id string) {
	r.t.Helper()
	if p := r.photo(id); p.status != "" || p.stored || p.inbox {
		r.t.Fatalf("%s: photo %s still there: %+v", what, id, p)
	}
}

// provenDetails issues and proves a details claim.
func (r *claimRig) provenDetails(id, code string, mod func(*antennaclaim.Command)) {
	r.t.Helper()
	r.claim898(id, code, func(c *antennaclaim.Command) {
		setDetails(c)
		if mod != nil {
			mod(c)
		}
	})
	r.prove898(code, true)
}

// approvedDetails issues, proves and approves a details claim.
func (r *claimRig) approvedDetails(id, code string, mod func(*antennaclaim.Command)) {
	r.t.Helper()
	r.provenDetails(id, code, mod)
	if r.parts898(id).status != antennaclaim.StatusApproved {
		if res := r.decide898(antennaclaim.OpApprove, id); res.Status != antennaclaim.StatusApproved {
			r.t.Fatalf("approve %s: %+v", id, res)
		}
	}
}

const (
	photo1 = "1000000000000001"
	photo2 = "2000000000000002"
	photo3 = "3000000000000003"
	photo4 = "4000000000000004"
	photo5 = "5000000000000005"
	codeB  = "8KX9QM"
	codeC  = "9KX9QM"
)

func TestPhoto1017M5_SubmitMovesInboxAndInsertsPending(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.provenDetails(claimA, claimCode, nil)
	res := r.uploadPhoto(photo1, claimA)
	if res.Status != antennaclaim.PhotoPending || res.ClaimID != claimA || res.Error != "" {
		t.Fatalf("submit: %+v", res)
	}
	p := r.photo(photo1)
	if p.status != antennaclaim.PhotoPending || p.claim != claimA || !p.stored || p.inbox {
		t.Fatalf("after submit: %+v, want pending, moved out of the inbox", p)
	}
	for _, name := range []string{antennaclaim.PhotoFullName, antennaclaim.PhotoThumbName} {
		if _, err := os.Stat(filepath.Join(r.store.photoStored(photo1), name)); err != nil {
			t.Fatalf("%s not stored: %v", name, err)
		}
	}
	var bytesStored, w, h int
	if err := r.store.db.QueryRow(`SELECT bytes, width, height FROM node_claim_photos WHERE photo_id = ?`, photo1).Scan(&bytesStored, &w, &h); err != nil {
		t.Fatal(err)
	}
	if w != 160 || h != 120 || bytesStored <= 0 {
		t.Fatalf("row: bytes=%d %dx%d", bytesStored, w, h)
	}
	// A replayed command (the result was lost) reports the stored status.
	r.enqueue(antennaclaim.Command{RequestID: photo1, Op: antennaclaim.OpPhotoSubmit, PhotoID: photo1, ClaimID: claimA,
		Photo: &antennaclaim.PhotoFiles{FullSHA256: strings.Repeat("a", 64), ThumbSHA256: strings.Repeat("a", 64), FullBytes: 1, ThumbBytes: 1, Width: 1, Height: 1, ThumbWidth: 1, ThumbHeight: 1}})
	r.runner.RunOnce(context.Background())
	if res := r.result(photo1); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("replay: %+v", res)
	}
}

// Owner decision: a photo is never approved automatically, whatever the
// switches say (4 combinations), even on an auto-approved claim.
func TestPhoto1017M5_NeverAutoApproved(t *testing.T) {
	for _, tc := range []struct{ proven, details bool }{{false, false}, {true, false}, {false, true}, {true, true}} {
		t.Run(fmt.Sprintf("autoApproveProven=%v,autoApproveDetails=%v", tc.proven, tc.details), func(t *testing.T) {
			r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) {
				c.AutoApproveProven, c.AutoApproveDetails = tc.proven, tc.details
			}))
			r.provenDetails(claimA, claimCode, nil)
			if res := r.uploadPhoto(photo1, claimA); res.Status != antennaclaim.PhotoPending {
				t.Fatalf("submit: %+v", res)
			}
			// Further runs, a re-sent advert and an auto-approved claim
			// change nothing.
			r.advert(r.pub, r.priv, "Roof "+claimCode, true)
			r.runner.RunOnce(context.Background())
			r.runner.Prune(context.Background())
			if p := r.photo(photo1); p.status != antennaclaim.PhotoPending {
				t.Fatalf("photo is %q, want pending", p.status)
			}
			var approved int
			if err := r.store.db.QueryRow(`SELECT COUNT(*) FROM node_claim_photos WHERE status = 'approved'`).Scan(&approved); err != nil || approved != 0 {
				t.Fatalf("approved photos: %d (%v)", approved, err)
			}
		})
	}
}

func TestPhoto1017M5_SubmitRefusals(t *testing.T) {
	no := false
	for name, tc := range map[string]struct {
		cfg     *antennaclaim.Config
		setup   func(r *claimRig) // leaves claimA in some state
		tamper  func(r *claimRig, f *antennaclaim.PhotoFiles)
		wantErr string
	}{
		"photos off": {
			cfg:     photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} }),
			setup:   func(r *claimRig) { r.provenDetails(claimA, claimCode, nil) },
			wantErr: errPhotosDisabled.Error(),
		},
		"details off": {
			cfg:     &antennaclaim.Config{Enabled: photosOn(nil).Enabled},
			setup:   func(r *claimRig) { r.claim(claimA, 10, claimCode); r.prove898(claimCode, true) },
			wantErr: errPhotosDisabled.Error(),
		},
		"claim not proven": {
			setup:   func(r *claimRig) { r.claim898(claimA, claimCode, setDetails) },
			wantErr: errPhotoClaim.Error(),
		},
		"height-only claim": {
			setup:   func(r *claimRig) { r.claim(claimA, 10, claimCode); r.prove898(claimCode, true) },
			wantErr: errPhotoClaim.Error(),
		},
		"rejected claim": {
			setup: func(r *claimRig) {
				r.provenDetails(claimA, claimCode, nil)
				r.decide898(antennaclaim.OpReject, claimA)
			},
			wantErr: errPhotoClaim.Error(),
		},
		"outside the upload window": {
			setup: func(r *claimRig) {
				r.provenDetails(claimA, claimCode, nil)
				r.clock = r.clock.Add(7*24*time.Hour + time.Minute)
			},
			wantErr: errPhotoClaim.Error(),
		},
		"unknown claim": {
			setup:   func(r *claimRig) {},
			wantErr: errPhotoClaim.Error(),
		},
		"hash differs": {
			setup:   func(r *claimRig) { r.provenDetails(claimA, claimCode, nil) },
			tamper:  func(r *claimRig, f *antennaclaim.PhotoFiles) { f.FullSHA256 = strings.Repeat("0", 64) },
			wantErr: errPhotoFiles.Error(),
		},
		"size differs": {
			setup:   func(r *claimRig) { r.provenDetails(claimA, claimCode, nil) },
			tamper:  func(r *claimRig, f *antennaclaim.PhotoFiles) { f.ThumbBytes++ },
			wantErr: errPhotoFiles.Error(),
		},
		"dimensions differ": {
			setup:   func(r *claimRig) { r.provenDetails(claimA, claimCode, nil) },
			tamper:  func(r *claimRig, f *antennaclaim.PhotoFiles) { f.Width = 161 },
			wantErr: errPhotoFiles.Error(),
		},
		"not a JPEG": {
			setup: func(r *claimRig) { r.provenDetails(claimA, claimCode, nil) },
			tamper: func(r *claimRig, f *antennaclaim.PhotoFiles) {
				var buf bytes.Buffer
				png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 160, 120)))
				os.WriteFile(filepath.Join(r.store.photoInbox(photo1), antennaclaim.PhotoFullName), buf.Bytes(), 0o600)
				f.FullSHA256, f.FullBytes = sum256(buf.Bytes()), buf.Len()
			},
			wantErr: errPhotoFiles.Error(),
		},
		"symlinked file": {
			setup: func(r *claimRig) { r.provenDetails(claimA, claimCode, nil) },
			tamper: func(r *claimRig, f *antennaclaim.PhotoFiles) {
				p := filepath.Join(r.store.photoInbox(photo1), antennaclaim.PhotoThumbName)
				target := filepath.Join(r.t.TempDir(), "elsewhere.jpg")
				b, _ := os.ReadFile(p)
				os.WriteFile(target, b, 0o600)
				os.Remove(p)
				if err := os.Symlink(target, p); err != nil {
					r.t.Skip("no symlinks here")
				}
			},
			wantErr: errPhotoFiles.Error(),
		},
		"files missing": {
			setup:   func(r *claimRig) { r.provenDetails(claimA, claimCode, nil) },
			tamper:  func(r *claimRig, f *antennaclaim.PhotoFiles) { os.RemoveAll(r.store.photoInbox(photo1)) },
			wantErr: errPhotoFiles.Error(),
		},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := tc.cfg
			if cfg == nil {
				cfg = photosOn(nil)
			}
			r := newClaimRig(t, cfg)
			tc.setup(r)
			f := r.inboxPhoto(photo1)
			if tc.tamper != nil {
				tc.tamper(r, &f)
			}
			res := r.submitPhoto(photo1, claimA, f)
			if res.Status != antennaclaim.RequestError || res.Error != tc.wantErr {
				t.Fatalf("result %+v, want error %q", res, tc.wantErr)
			}
			r.wantGone("refused", photo1)
		})
	}
}

func TestPhoto1017M5_Caps(t *testing.T) {
	t.Run("pending in all", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxPending: 1} }))
		r.provenDetails(claimA, claimCode, nil)
		if res := r.uploadPhoto(photo1, claimA); res.Status != antennaclaim.PhotoPending {
			t.Fatalf("first: %+v", res)
		}
		// Another node's upload is refused while the cap is reached …
		other := r.pk
		r.pub, r.priv = testKey(3)
		r.pk = hex.EncodeToString(r.pub)
		r.provenDetails(claimB, codeB, nil)
		if res := r.uploadPhoto(photo2, claimB); res.Error != errPhotosPending.Error() {
			t.Fatalf("over the cap: %+v", res)
		}
		r.wantGone("over the cap", photo2)
		// … and so is the same node's second (#1304 M1: nothing is
		// replaced, so its own pending photo counts too).
		r.pub, r.priv = testKey(1)
		r.pk = other
		if res := r.uploadPhoto(photo3, claimA); res.Error != errPhotosPending.Error() {
			t.Fatalf("same node over the cap: %+v", res)
		}
		if p := r.photo(photo1); p.status != antennaclaim.PhotoPending {
			t.Fatalf("the node's pending photo was replaced: %+v", p)
		}
	})
	t.Run("store bytes", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxStoreMiB: 1} }))
		r.provenDetails(claimA, claimCode, nil)
		if _, err := r.store.db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
			VALUES (?, ?, ?, 'approved', ?, ?, ?, 10, 10, 1, 1)`, photo5, claimA, r.pk, strings.Repeat("a", 64), strings.Repeat("a", 64), 1<<20-100); err != nil {
			t.Fatal(err)
		}
		if res := r.uploadPhoto(photo1, claimA); res.Error != errPhotoStoreFull.Error() {
			t.Fatalf("over the store cap: %+v", res)
		}
		r.wantGone("store full", photo1)
	})
}

// ── Deletion triggers: each removes the row and the files ──────────────────

func TestPhoto1017M5_DeletionTriggers(t *testing.T) {
	// #1304 M1: a newer upload no longer replaces a pending photo
	// (station_photos_1304_m1_test.go); the approved cap still evicts,
	// never the primary (photo1, the first approved).
	t.Run("replaced approved beyond the per-node cap", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxApprovedPerNode: 3} }))
		r.approvedDetails(claimA, claimCode, nil)
		for _, id := range []string{photo1, photo2, photo3, photo4} {
			r.uploadPhoto(id, claimA)
			if res := r.decidePhoto(antennaclaim.OpPhotoApprove, id); res.Status != antennaclaim.PhotoApproved {
				t.Fatalf("approve %s: %+v", id, res)
			}
		}
		r.wantGone("oldest of 4 approved that is not the primary", photo2)
		for _, id := range []string{photo1, photo3, photo4} {
			if p := r.photo(id); p.status != antennaclaim.PhotoApproved || !p.stored {
				t.Fatalf("%s: %+v", id, p)
			}
		}
	})
	t.Run("photo rejected, pending and approved", func(t *testing.T) {
		r := newClaimRig(t, photosOn(nil))
		r.approvedDetails(claimA, claimCode, nil)
		r.uploadPhoto(photo1, claimA)
		r.decidePhoto(antennaclaim.OpPhotoApprove, photo1)
		r.uploadPhoto(photo2, claimA)
		for _, id := range []string{photo2, photo1} {
			if res := r.decidePhoto(antennaclaim.OpPhotoReject, id); res.Status != antennaclaim.PhotoRejected {
				t.Fatalf("reject %s: %+v", id, res)
			}
			r.wantGone("rejected", id)
		}
		if res := r.decidePhoto(antennaclaim.OpPhotoReject, photo1); res.Error != errPhotoNotFound.Error() {
			t.Fatalf("reject again: %+v", res)
		}
	})
	t.Run("claim revoked", func(t *testing.T) {
		r := newClaimRig(t, photosOn(nil))
		r.approvedDetails(claimA, claimCode, nil)
		r.uploadPhoto(photo1, claimA)
		r.decidePhoto(antennaclaim.OpPhotoApprove, photo1)
		r.uploadPhoto(photo2, claimA)
		r.decide898(antennaclaim.OpRevoke, claimA)
		r.wantGone("claim revoked (approved photo)", photo1)
		r.wantGone("claim revoked (pending photo)", photo2)
	})
	t.Run("claim rejected", func(t *testing.T) {
		r := newClaimRig(t, photosOn(nil))
		r.provenDetails(claimA, claimCode, nil)
		r.uploadPhoto(photo1, claimA)
		r.decide898(antennaclaim.OpReject, claimA)
		r.wantGone("claim rejected", photo1)
	})
	t.Run("details cleared by an approved clear", func(t *testing.T) {
		r := newClaimRig(t, photosOn(nil))
		r.approvedDetails(claimA, claimCode, nil)
		r.uploadPhoto(photo1, claimA)
		r.decidePhoto(antennaclaim.OpPhotoApprove, photo1)
		// A clear-only claim takes effect at its proof (approved by the owner).
		r.claim898(claimB, codeB, func(c *antennaclaim.Command) { c.ClearDetails = true })
		r.prove898(codeB, true)
		if p := r.parts898(claimB); p.status != antennaclaim.StatusApproved {
			t.Fatalf("clear claim: %+v", p)
		}
		r.wantGone("details cleared", photo1)
	})
	t.Run("superseded by a newer details set", func(t *testing.T) {
		r := newClaimRig(t, photosOn(nil))
		r.approvedDetails(claimA, claimCode, nil)
		r.uploadPhoto(photo1, claimA)
		r.decidePhoto(antennaclaim.OpPhotoApprove, photo1)
		r.approvedDetails(claimB, codeB, nil)
		r.wantGone("superseded without keep", photo1)
	})
	t.Run("a height-only claim keeps them", func(t *testing.T) {
		r := newClaimRig(t, photosOn(nil))
		r.approvedDetails(claimA, claimCode, nil)
		r.uploadPhoto(photo1, claimA)
		r.decidePhoto(antennaclaim.OpPhotoApprove, photo1)
		r.claim898(claimB, codeB, setHeight(12))
		r.prove898(codeB, true)
		r.decide898(antennaclaim.OpApprove, claimB)
		if p := r.photo(photo1); p.status != antennaclaim.PhotoApproved || p.claim != claimA || !p.stored {
			t.Fatalf("after a height-only claim: %+v", p)
		}
	})
	t.Run("pruned claim: cascade, then the sweep", func(t *testing.T) {
		r := newClaimRig(t, photosOn(nil))
		r.provenDetails(claimA, claimCode, nil)
		r.uploadPhoto(photo1, claimA)
		r.clock = r.clock.Add(31 * 24 * time.Hour)
		r.runner.Prune(context.Background())
		var n int
		if err := r.store.db.QueryRow(`SELECT COUNT(*) FROM node_antenna_claims WHERE request_id = ?`, claimA).Scan(&n); err != nil || n != 0 {
			t.Fatalf("claim not pruned: %d (%v)", n, err)
		}
		r.wantGone("claim pruned", photo1)
	})
}

// "photo: keep" (open question 12): the approval moves the photos to the
// new claim in the same transaction; the files stay.
func TestPhoto1017M5_KeepMovesPhotos(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.uploadPhoto(photo1, claimA)
	r.decidePhoto(antennaclaim.OpPhotoApprove, photo1)
	r.uploadPhoto(photo2, claimA)
	r.approvedDetails(claimB, codeB, func(c *antennaclaim.Command) { c.KeepPhotos = true })
	if p := r.photo(photo1); p.status != antennaclaim.PhotoApproved || p.claim != claimB || !p.stored {
		t.Fatalf("approved photo with keep: %+v", p)
	}
	if p := r.photo(photo2); p.status != antennaclaim.PhotoPending || p.claim != claimB || !p.stored {
		t.Fatalf("pending photo with keep: %+v", p)
	}
	// The sweep leaves them: claim B is in force.
	r.runner.Prune(context.Background())
	if p := r.photo(photo1); p.status != antennaclaim.PhotoApproved || !p.stored {
		t.Fatalf("after the sweep: %+v", p)
	}
	// keepPhotos is stored only with details.
	var keep bool
	if err := r.store.db.QueryRow(`SELECT keep_photos FROM node_antenna_claims WHERE request_id = ?`, claimB).Scan(&keep); err != nil || !keep {
		t.Fatalf("keep_photos = %v (%v)", keep, err)
	}
}

// A photo is approved only once its claim's details are approved and in
// force, so every approved photo belongs to the claim that is shown.
func TestPhoto1017M5_ApproveNeedsServableClaim(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.provenDetails(claimA, claimCode, nil)
	r.uploadPhoto(photo1, claimA)
	if res := r.decidePhoto(antennaclaim.OpPhotoApprove, photo1); res.Error != errPhotoNotServed.Error() {
		t.Fatalf("approve on a proven claim: %+v", res)
	}
	r.decide898(antennaclaim.OpApprove, claimA)
	if res := r.decidePhoto(antennaclaim.OpPhotoApprove, photo1); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("approve on an approved claim: %+v", res)
	}
	if res := r.decidePhoto(antennaclaim.OpPhotoApprove, photo1); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("approve again: %+v", res)
	}
	if res := r.decidePhoto(antennaclaim.OpPhotoApprove, photo5); res.Error != errPhotoNotFound.Error() {
		t.Fatalf("approve unknown: %+v", res)
	}
}

// ── The sweep ─────────────────────────────────────────────────────────────

// A crash between a commit and its unlink (or between the move and the
// insert) leaves a directory without a row; a database restored without
// the photo directory leaves rows without files. The next prune heals both
// and removes stale inbox entries, and touches nothing it does not own.
func TestPhoto1017M5_SweepHeals(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.uploadPhoto(photo1, claimA)                     // its row is deleted below, files left: commit, then crash
	r.decidePhoto(antennaclaim.OpPhotoReject, photo1) // deletes photo1; re-create its files below
	r.uploadPhoto(photo2, claimA)
	r.decidePhoto(antennaclaim.OpPhotoApprove, photo2)
	r.uploadPhoto(photo3, claimA) // its files are deleted below: a restored database
	// Commit, then crash before the unlink: the row is gone, the files stay.
	if err := os.MkdirAll(r.store.photoStored(photo1), 0o700); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(r.store.photoStored(photo1), antennaclaim.PhotoFullName), []byte("x"), 0o600)
	// Moved, then crash before the commit: a directory, no row.
	os.MkdirAll(r.store.photoStored(photo4), 0o700)
	// A restored database: a row, no files.
	os.RemoveAll(r.store.photoStored(photo3))
	// Inbox: one stale entry, one fresh, one stale temp directory.
	stale, fresh := r.store.photoInbox(photo5), r.store.photoInbox("6000000000000006")
	tmp := filepath.Join(r.store.photoRoot(), antennaclaim.PhotoInboxName, ".tmp-7000000000000007")
	for _, d := range []string{stale, fresh, tmp} {
		os.MkdirAll(d, 0o700)
	}
	old := time.Now().Add(-25 * time.Hour)
	os.Chtimes(stale, old, old)
	os.Chtimes(tmp, old, old)
	// Not ours: left alone.
	foreign := filepath.Join(r.store.photoRoot(), "README.txt")
	os.WriteFile(foreign, []byte("operator note"), 0o600)
	foreignDir := filepath.Join(r.store.photoRoot(), "backup-2026")
	os.MkdirAll(foreignDir, 0o700)

	r.clock = time.Now() // the inbox age is measured on the real clock
	r.runner.Prune(context.Background())

	r.wantGone("directory without a row (crash after commit)", photo1)
	r.wantGone("directory without a row (crash before commit)", photo4)
	r.wantGone("row without files", photo3)
	if p := r.photo(photo2); p.status != antennaclaim.PhotoApproved || !p.stored {
		t.Fatalf("a healthy photo was swept: %+v", p)
	}
	for path, want := range map[string]bool{stale: false, tmp: false, fresh: true, foreign: true, foreignDir: true} {
		if _, err := os.Stat(path); (err == nil) != want {
			t.Errorf("%s exists=%v, want %v", path, err == nil, want)
		}
	}
}

// Defence in depth: a row whose claim left the live states without its
// transition deleting it (an older ingestor, a manual edit) is swept.
func TestPhoto1017M5_SweepDropsPhotosOfDeadClaims(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.uploadPhoto(photo1, claimA)
	if _, err := r.store.db.Exec(`UPDATE node_antenna_claims SET status = 'revoked', details_in_force = 0 WHERE request_id = ?`, claimA); err != nil {
		t.Fatal(err)
	}
	r.runner.Prune(context.Background())
	r.wantGone("photo of a revoked claim", photo1)
}
