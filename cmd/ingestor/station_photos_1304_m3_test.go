package main

import (
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1304 M3 review F1: "Approve all for this node" approves only the photos
// the administrator saw. The review page sends the pending photos it drew;
// a photo uploaded after that stays pending, and so does a shown photo
// that was decided in the meantime (it is skipped, not re-approved).
func TestPhoto1304M3_ApproveNodeOnlyShown(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1)
	r.mustUpload(photo2, photo3)
	// The administrator's page is drawn now: photo2 and photo3 wait.
	shown := []string{photo2, photo3}
	// After that, the owner uploads photo4, and photo3 is rejected by
	// another administrator.
	r.mustUpload(photo4)
	if res := r.decidePhoto(antennaclaim.OpPhotoReject, photo3); res.Error != "" {
		t.Fatalf("reject 3: %+v", res)
	}
	if res := r.approveNode(r.pk, shown...); res.Status != antennaclaim.PhotoApproved || res.Error != "" {
		t.Fatalf("approve all: %+v", res)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != photo1+","+photo2 {
		t.Fatalf("approved: %s, want %s", got, photo1+","+photo2)
	}
	if p := r.photo(photo4); p.status != antennaclaim.PhotoPending {
		t.Fatalf("the photo uploaded after the page was drawn: %+v, want pending", p)
	}
	// Only photos that are no longer pending: refused, photo4 untouched.
	if res := r.approveNode(r.pk, shown...); res.Error != errNoPendingPhotos.Error() {
		t.Fatalf("approve all again: %+v", res)
	}
	if p := r.photo(photo4); p.status != antennaclaim.PhotoPending {
		t.Fatalf("after the refused repeat: %+v, want pending", p)
	}
	// A command with no ids (an older server's shape) approves nothing.
	if res := r.approveNode(r.pk); res.Error == "" {
		t.Fatalf("approve all without ids: %+v", res)
	}
	if p := r.photo(photo4); p.status != antennaclaim.PhotoPending {
		t.Fatalf("after approve all without ids: %+v, want pending", p)
	}
}
