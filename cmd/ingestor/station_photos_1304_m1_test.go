package main

import (
	"context"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1304 M1 — several photos per node, the writer side:
//   - a new upload adds a pending photo and never replaces one; the node
//     holds up to maxPendingPerNode (default 5, at most 10), and one more
//     is refused with a clear message (owner Q4), on both upload routes
//     (Q11);
//   - the global maxPending and the byte cap now count the node's own
//     pending photos too;
//   - approving places the photo last in the node's order, or first with
//     "make primary when approved";
//   - at maxApprovedPerNode the oldest approved photo goes, never the
//     primary (Q3);
//   - reject, keep and the sweep work per photo, and positions survive.

// uploadPrimary uploads photo id with "make primary when approved".
func (r *claimRig) uploadPrimary(id, claimID string) antennaclaim.Result {
	r.t.Helper()
	f := r.inboxPhoto(id)
	r.enqueue(antennaclaim.Command{RequestID: id, Op: antennaclaim.OpPhotoSubmit, PhotoID: id, ClaimID: claimID, Photo: &f, PrimaryOnApprove: true})
	r.runner.RunOnce(context.Background())
	r.clock = r.clock.Add(time.Second)
	return r.result(id)
}

// approvedOrder is the node's approved photos in the shared order; the
// first is the primary.
func (r *claimRig) approvedOrder() []string {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT photo_id FROM node_claim_photos WHERE pubkey = ? AND status = 'approved'
		ORDER BY `+antennaclaim.PhotoOrderSQL(""), r.pk)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			r.t.Fatal(err)
		}
		out = append(out, id)
	}
	if err := rows.Err(); err != nil {
		r.t.Fatal(err)
	}
	return out
}

// position is a photo's stored position.
func (r *claimRig) position(id string) int64 {
	r.t.Helper()
	var pos int64
	if err := r.store.db.QueryRow(`SELECT position FROM node_claim_photos WHERE photo_id = ?`, id).Scan(&pos); err != nil {
		r.t.Fatalf("position of %s: %v", id, err)
	}
	return pos
}

func (r *claimRig) mustApprove(ids ...string) {
	r.t.Helper()
	for _, id := range ids {
		if res := r.decidePhoto(antennaclaim.OpPhotoApprove, id); res.Status != antennaclaim.PhotoApproved {
			r.t.Fatalf("approve %s: %+v", id, res)
		}
	}
}

func (r *claimRig) mustUpload(ids ...string) {
	r.t.Helper()
	for _, id := range ids {
		if res := r.uploadPhoto(id, claimA); res.Status != antennaclaim.PhotoPending {
			r.t.Fatalf("upload %s: %+v", id, res)
		}
	}
}

func TestPhoto1304M1_PendingPhotosCoexist(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.provenDetails(claimA, claimCode, nil)
	r.mustUpload(photo1, photo2, photo3)
	for _, id := range []string{photo1, photo2, photo3} {
		if p := r.photo(id); p.status != antennaclaim.PhotoPending || !p.stored || p.inbox {
			t.Fatalf("%s after three uploads: %+v", id, p)
		}
	}
}

func pendingCapRefusal(n int) string {
	return fmt.Sprintf("this node already has %d photos waiting for review: wait for the review, or remove one, before adding another", n)
}

func TestPhoto1304M1_PerNodePendingCap(t *testing.T) {
	for name, tc := range map[string]struct {
		cfg  int // antennaClaims.photos.maxPendingPerNode
		want int // resolved cap
	}{
		"default":        {0, 5},
		"operator 2":     {2, 2},
		"bound 10":       {10, 10},
		"over the bound": {11, 5},
		"negative":       {-3, 5},
		"one, as before": {1, 1},
	} {
		t.Run(name, func(t *testing.T) {
			r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) {
				c.Photos = &antennaclaim.PhotoConfig{MaxPendingPerNode: tc.cfg, MaxPending: 100}
			}))
			r.approvedDetails(claimA, claimCode, nil)
			var ids []string
			for i := 0; i < tc.want; i++ {
				ids = append(ids, fmt.Sprintf("%016x", 0xa0+i))
			}
			r.mustUpload(ids...)
			over := "f00000000000000f"
			if res := r.uploadPhoto(over, claimA); res.Error != pendingCapRefusal(tc.want) {
				t.Fatalf("upload %d: %+v, want %q", tc.want+1, res, pendingCapRefusal(tc.want))
			}
			r.wantGone("over the per-node cap", over)
			for _, id := range ids {
				if p := r.photo(id); p.status != antennaclaim.PhotoPending {
					t.Fatalf("%s was touched by the refusal: %+v", id, p)
				}
			}
			// Approving one frees a slot.
			r.mustApprove(ids[0])
			if res := r.uploadPhoto(over, claimA); res.Status != antennaclaim.PhotoPending {
				t.Fatalf("after an approval: %+v", res)
			}
		})
	}
}

// Q11: the anonymous claim-id route and the owner's route share the cap.
func TestPhoto1304M1_PerNodeCapSpansBothRoutes(t *testing.T) {
	r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxPendingPerNode: 3} }))
	r.approvedDetails(claimA, claimCode, nil)
	r.ownerAccount(ownerAID, 1, "verified", "active")
	r.mustUpload(photo1, photo2)
	if res := r.ownerUpload(photo3, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("owner upload 3: %+v", res)
	}
	if res := r.ownerUpload(photo4, claimA, ownerAID, 1); res.Error != pendingCapRefusal(3) {
		t.Fatalf("owner upload 4: %+v", res)
	}
	r.wantGone("owner over the cap", photo4)
}

// The per-node cap counts this node only.
func TestPhoto1304M1_PerNodeCapIsPerNode(t *testing.T) {
	r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxPendingPerNode: 1} }))
	r.provenDetails(claimA, claimCode, nil)
	r.mustUpload(photo1)
	r.pub, r.priv = testKey(3)
	r.pk = hex.EncodeToString(r.pub)
	r.provenDetails(claimB, codeB, nil)
	if res := r.uploadPhoto(photo2, claimB); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("another node's first: %+v", res)
	}
}

// The global cap and the byte cap now count the node's own pending
// photos: nothing is replaced, so they all stay.
func TestPhoto1304M1_GlobalCapsCountOwnPending(t *testing.T) {
	t.Run("pending in all", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxPending: 2} }))
		r.provenDetails(claimA, claimCode, nil)
		r.mustUpload(photo1, photo2)
		if res := r.uploadPhoto(photo3, claimA); res.Error != errPhotosPending.Error() {
			t.Fatalf("third with maxPending 2: %+v", res)
		}
		r.wantGone("over the global cap", photo3)
	})
	t.Run("store bytes", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxStoreMiB: 1} }))
		r.provenDetails(claimA, claimCode, nil)
		if _, err := r.store.db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at)
			VALUES (?, ?, ?, 'pending', ?, ?, ?, 10, 10, ?)`, photo5, claimA, r.pk, strings.Repeat("a", 64), strings.Repeat("a", 64), 1<<20-100, r.clock.UnixMilli()); err != nil {
			t.Fatal(err)
		}
		if res := r.uploadPhoto(photo1, claimA); res.Error != errPhotoStoreFull.Error() {
			t.Fatalf("own pending bytes not counted: %+v", res)
		}
		if p := r.photo(photo5); p.status != antennaclaim.PhotoPending {
			t.Fatalf("the node's pending photo was replaced: %+v", p)
		}
	})
}

func TestPhoto1304M1_RejectOneLeavesOthers(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.mustUpload(photo1, photo2, photo3)
	if res := r.decidePhoto(antennaclaim.OpPhotoReject, photo2); res.Status != antennaclaim.PhotoRejected {
		t.Fatalf("reject: %+v", res)
	}
	r.wantGone("rejected", photo2)
	for _, id := range []string{photo1, photo3} {
		if p := r.photo(id); p.status != antennaclaim.PhotoPending || !p.stored {
			t.Fatalf("%s after rejecting another: %+v", id, p)
		}
	}
}

// Approving places the photo last; "make primary when approved" first.
// The primary is the first in the order; the plain flag is stored.
func TestPhoto1304M1_ApprovePlacement(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.mustUpload(photo1, photo2)
	if res := r.uploadPrimary(photo3, claimA); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("upload with primary: %+v", res)
	}
	var flag int
	if err := r.store.db.QueryRow(`SELECT primary_on_approve FROM node_claim_photos WHERE photo_id = ?`, photo3).Scan(&flag); err != nil || flag != 1 {
		t.Fatalf("primary_on_approve = %d (%v)", flag, err)
	}
	r.mustApprove(photo2, photo1)
	if got := strings.Join(r.approvedOrder(), ","); got != photo2+","+photo1 {
		t.Fatalf("order after two plain approvals: %s", got)
	}
	r.mustApprove(photo3)
	if got := strings.Join(r.approvedOrder(), ","); got != photo3+","+photo2+","+photo1 {
		t.Fatalf("order after approving the primary-on-approve photo: %s", got)
	}
	// A plain approval after it still goes last.
	r.mustUpload(photo4)
	r.mustApprove(photo4)
	if got := r.approvedOrder(); got[0] != photo3 || got[len(got)-1] != photo4 {
		t.Fatalf("order: %v", got)
	}
	// Approving again is a no-op that reports the status.
	r.mustApprove(photo4)
	if got := r.approvedOrder(); len(got) != 4 || got[len(got)-1] != photo4 {
		t.Fatalf("order after a repeated approval: %v", got)
	}
}

// Q3: at maxApprovedPerNode the oldest approved photo goes, never the
// primary, whether the primary is the oldest or the newest.
func TestPhoto1304M1_EvictionSkipsPrimary(t *testing.T) {
	cap3 := photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxApprovedPerNode: 3} })
	t.Run("primary is the oldest", func(t *testing.T) {
		r := newClaimRig(t, cap3)
		r.approvedDetails(claimA, claimCode, nil)
		for _, id := range []string{photo1, photo2, photo3, photo4} {
			r.mustUpload(id)
			r.mustApprove(id)
		}
		r.wantGone("oldest non-primary", photo2)
		if got := strings.Join(r.approvedOrder(), ","); got != photo1+","+photo3+","+photo4 {
			t.Fatalf("order: %s", got)
		}
		r.mustUpload(photo5)
		r.mustApprove(photo5)
		r.wantGone("next oldest non-primary", photo3)
		if got := r.approvedOrder(); got[0] != photo1 || len(got) != 3 {
			t.Fatalf("primary lost: %v", got)
		}
	})
	t.Run("primary is the newest", func(t *testing.T) {
		r := newClaimRig(t, cap3)
		r.approvedDetails(claimA, claimCode, nil)
		r.mustUpload(photo1, photo2)
		r.mustApprove(photo1, photo2)
		r.uploadPrimary(photo3, claimA)
		r.mustApprove(photo3)
		r.mustUpload(photo4)
		r.mustApprove(photo4)
		r.wantGone("oldest approved", photo1)
		if got := strings.Join(r.approvedOrder(), ","); got != photo3+","+photo2+","+photo4 {
			t.Fatalf("order: %s", got)
		}
	})
	t.Run("approving a new primary at the cap keeps the old one too", func(t *testing.T) {
		r := newClaimRig(t, cap3)
		r.approvedDetails(claimA, claimCode, nil)
		r.mustUpload(photo1, photo2, photo3)
		r.mustApprove(photo1, photo2, photo3)
		r.uploadPrimary(photo4, claimA)
		r.mustApprove(photo4)
		r.wantGone("oldest non-primary", photo2)
		if got := strings.Join(r.approvedOrder(), ","); got != photo4+","+photo1+","+photo3 {
			t.Fatalf("order: %s", got)
		}
	})
	t.Run("a lowered cap trims to it, primary kept", func(t *testing.T) {
		r := newClaimRig(t, photosOn(nil))
		r.approvedDetails(claimA, claimCode, nil)
		r.mustUpload(photo1, photo2, photo3, photo4)
		r.mustApprove(photo1, photo2, photo3, photo4)
		r.runner.photos.limits.MaxApprovedPerNode = 2 // the operator lowered it and restarted
		r.mustUpload(photo5)
		r.mustApprove(photo5)
		if got := strings.Join(r.approvedOrder(), ","); got != photo1+","+photo5 {
			t.Fatalf("order after trimming to 2: %s", got)
		}
		for _, id := range []string{photo2, photo3, photo4} {
			r.wantGone("trimmed", id)
		}
	})
	t.Run("one slot: the new photo replaces the primary", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxApprovedPerNode: 1} }))
		r.approvedDetails(claimA, claimCode, nil)
		r.mustUpload(photo1, photo2)
		r.mustApprove(photo1, photo2)
		r.wantGone("the only slot", photo1)
		if got := strings.Join(r.approvedOrder(), ","); got != photo2 {
			t.Fatalf("order: %s", got)
		}
	})
}

// Review PR#1325 N1: eviction takes the oldest non-primary photo by
// approval time (reviewed_at), not the one first in the order. Two
// "make primary when approved" approvals in a row put the older approval
// after the newer one in the order, so the two rules name different photos.
func TestPhoto1304M1_EvictionByApprovalTimeNotPosition(t *testing.T) {
	r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxApprovedPerNode: 3} }))
	r.approvedDetails(claimA, claimCode, nil)
	r.mustUpload(photo1)
	r.uploadPrimary(photo2, claimA)
	r.uploadPrimary(photo3, claimA)
	r.mustApprove(photo1, photo2, photo3) // approved in this order, one second apart
	if got := strings.Join(r.approvedOrder(), ","); got != photo3+","+photo2+","+photo1 {
		t.Fatalf("order before the eviction: %s", got)
	}
	// By position the oldest non-primary is photo2; by approval it is photo1.
	r.mustUpload(photo4)
	r.mustApprove(photo4)
	r.wantGone("oldest non-primary by approval time", photo1)
	if got := strings.Join(r.approvedOrder(), ","); got != photo3+","+photo2+","+photo4 {
		t.Fatalf("order after the eviction: %s", got)
	}
}

// Review PR#1325 N2: "make primary when approved" on a node with no
// approved photo takes the COALESCE default, position 0; the next one
// goes below it and a plain approval after the highest.
func TestPhoto1304M1_PrimaryOnApproveFirstPhoto(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.uploadPrimary(photo1, claimA)
	r.mustApprove(photo1)
	if pos := r.position(photo1); pos != 0 {
		t.Fatalf("first approved photo, made primary: position %d, want 0", pos)
	}
	r.uploadPrimary(photo2, claimA)
	r.mustUpload(photo3)
	r.mustApprove(photo2, photo3)
	if p2, p3 := r.position(photo2), r.position(photo3); p2 != -1 || p3 != 1 {
		t.Fatalf("positions: primary %d (want -1), plain %d (want 1)", p2, p3)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != photo2+","+photo1+","+photo3 {
		t.Fatalf("order: %s", got)
	}
}

// Review PR#1325 N2: when the node's own pending cap and the global one
// are both reached, the per-node refusal wins: it names the cap and says
// what the owner can do, while the global one only says "try later".
func TestPhoto1304M1_PerNodeRefusalWinsOverGlobal(t *testing.T) {
	r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) {
		c.Photos = &antennaclaim.PhotoConfig{MaxPendingPerNode: 2, MaxPending: 2}
	}))
	r.approvedDetails(claimA, claimCode, nil)
	r.mustUpload(photo1, photo2)
	if res := r.uploadPhoto(photo3, claimA); res.Error != pendingCapRefusal(2) {
		t.Fatalf("both caps reached: %+v, want %q", res, pendingCapRefusal(2))
	}
	r.wantGone("over both caps", photo3)
}

// Rejecting the primary makes the next photo primary, with no repair.
func TestPhoto1304M1_RejectPrimaryPromotesNext(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.mustUpload(photo1, photo2, photo3)
	r.mustApprove(photo1, photo2, photo3)
	if res := r.decidePhoto(antennaclaim.OpPhotoReject, photo1); res.Status != antennaclaim.PhotoRejected {
		t.Fatalf("reject: %+v", res)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != photo2+","+photo3 {
		t.Fatalf("order: %s", got)
	}
}

// "photo: keep" moves the rows with their positions and flags.
func TestPhoto1304M1_KeepKeepsPositions(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.mustUpload(photo1, photo2)
	r.mustApprove(photo1, photo2)
	r.uploadPrimary(photo3, claimA)
	r.mustApprove(photo3)
	r.uploadPrimary(photo4, claimA) // still pending, flag set
	before := strings.Join(r.approvedOrder(), ",")
	r.approvedDetails(claimB, codeB, func(c *antennaclaim.Command) { c.KeepPhotos = true })
	if after := strings.Join(r.approvedOrder(), ","); after != before || before != photo3+","+photo1+","+photo2 {
		t.Fatalf("order before %s, after keep %s", before, after)
	}
	var claim string
	var flag int
	if err := r.store.db.QueryRow(`SELECT request_id, primary_on_approve FROM node_claim_photos WHERE photo_id = ?`, photo4).Scan(&claim, &flag); err != nil ||
		claim != claimB || flag != 1 {
		t.Fatalf("kept pending photo: claim %s flag %d (%v)", claim, flag, err)
	}
}

// The sweep removes each expired pending photo on its own.
func TestPhoto1304M1_SweepExpiresPendingOneByOne(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.provenDetails(claimA, claimCode, nil)
	r.mustUpload(photo1)
	r.clock = r.clock.Add(3 * 24 * time.Hour)
	r.mustUpload(photo2)
	r.clock = r.clock.Add(4*24*time.Hour + time.Hour) // photo1 is 7 d 1 h old, photo2 4 d 1 h
	r.runner.Prune(context.Background())
	r.wantGone("expired pending", photo1)
	if p := r.photo(photo2); p.status != antennaclaim.PhotoPending || !p.stored {
		t.Fatalf("a younger pending photo was swept: %+v", p)
	}
}
