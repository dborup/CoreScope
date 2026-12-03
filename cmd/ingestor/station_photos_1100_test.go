package main

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// PR #1100 review N1 — plan §8.6: "Pending photos expire with the 7-day
// window and the 24 h inbox rule". A pending photo that waited longer than
// the upload window is swept, row and files, even while its claim stays
// live (an approved claim in force lives on, and a proven one until
// retention). Approved photos are not affected. Inbox entries go after 24 h.
func TestPhoto1100_PendingExpiresWithTheUploadWindow(t *testing.T) {
	r := newClaimRig(t, photosOn(nil)) // uploadWindowDays: the default 7
	window := r.runner.photos.limits.UploadWindow
	if window != 7*24*time.Hour {
		t.Fatalf("window %v", window)
	}
	r.approvedDetails(claimA, claimCode, nil)
	r.uploadPhoto(photo1, claimA)
	if res := r.decidePhoto(antennaclaim.OpPhotoApprove, photo1); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("approve: %+v", res)
	}
	uploaded := r.clock
	r.uploadPhoto(photo2, claimA) // pending, created at uploaded
	// Inbox entries, aged on the rig's clock.
	staleInbox, freshInbox := r.store.photoInbox(photo3), r.store.photoInbox(photo4)
	for _, d := range []string{staleInbox, freshInbox} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// Inside the window: kept. 23 h old inbox entry: kept.
	r.clock = uploaded.Add(window - time.Hour)
	ageInbox(t, freshInbox, r.clock.Add(-23*time.Hour))
	ageInbox(t, staleInbox, r.clock.Add(-25*time.Hour))
	r.runner.Prune(context.Background())
	if p := r.photo(photo2); p.status != antennaclaim.PhotoPending || !p.stored {
		t.Fatalf("pending photo inside the window was swept: %+v", p)
	}
	if _, err := os.Stat(staleInbox); !os.IsNotExist(err) {
		t.Fatalf("inbox entry older than 24 h kept: %v", err)
	}
	if _, err := os.Stat(freshInbox); err != nil {
		t.Fatalf("inbox entry younger than 24 h removed: %v", err)
	}

	// Past the window: the pending photo goes; the approved one and its
	// claim stay.
	r.clock = uploaded.Add(window + time.Hour)
	r.runner.Prune(context.Background())
	r.wantGone("pending photo past the upload window", photo2)
	if p := r.photo(photo1); p.status != antennaclaim.PhotoApproved || !p.stored {
		t.Fatalf("approved photo swept with the window: %+v", p)
	}
	if st := r.parts898(claimA).status; st != antennaclaim.StatusApproved {
		t.Fatalf("claim %s", st)
	}
}

func ageInbox(t *testing.T, dir string, at time.Time) {
	t.Helper()
	if err := os.Chtimes(dir, at, at); err != nil {
		t.Fatal(err)
	}
}
