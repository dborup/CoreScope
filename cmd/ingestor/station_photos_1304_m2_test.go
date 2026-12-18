package main

import (
	"context"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1304 M2 — the owner and administrator photo ops, the writer side:
//   - a verified owner (any co-owner, owner Q6) reorders the node's approved
//     photos (photo-order; "set primary" is the order with that photo
//     first), toggles "make primary when approved" on a pending photo, and
//     removes a pending or approved photo; each is re-checked against an
//     active verified link at the session generation, and a self-reported,
//     ended, foreign or signed-out-everywhere account is refused;
//   - an order must name exactly the node's approved photos;
//   - every order change and removal writes one change-log row (Q6),
//     bounded per node and by age;
//   - the administrator approves every pending photo of one node in one
//     transaction (Q10), in upload order, honouring "make primary when
//     approved" and the approved cap, never touching another node.

const ownerLink = "1111111111111111111111111111111" + "9" // ownerAccount's link id for ownerAID

// ownerOp queues owner op for the rig's node as account aid at generation
// gen; mod sets the op's own fields.
func (r *claimRig) ownerOp(op, aid string, gen int64, mod func(*antennaclaim.Command)) antennaclaim.Result {
	r.t.Helper()
	r.ts++
	c := antennaclaim.Command{RequestID: fmt.Sprintf("c%015x", r.ts), Op: op, PubKey: r.pk, AccountID: aid, AccountGen: gen}
	if mod != nil {
		mod(&c)
	}
	r.enqueue(c)
	r.runner.RunOnce(context.Background())
	r.clock = r.clock.Add(time.Second)
	return r.result(c.RequestID)
}

func (r *claimRig) order(ids ...string) antennaclaim.Result {
	r.t.Helper()
	return r.ownerOp(antennaclaim.OpPhotoOrder, ownerAID, 1, func(c *antennaclaim.Command) { c.PhotoIDs = ids })
}

func (r *claimRig) removeAs(id string) antennaclaim.Result {
	r.t.Helper()
	return r.ownerOp(antennaclaim.OpPhotoRemove, ownerAID, 1, func(c *antennaclaim.Command) { c.PhotoID = id })
}

func (r *claimRig) primaryOnApprove(id string, on bool) antennaclaim.Result {
	r.t.Helper()
	return r.ownerOp(antennaclaim.OpPhotoPrimaryOnApprove, ownerAID, 1, func(c *antennaclaim.Command) { c.PhotoID, c.PrimaryOnApprove = id, on })
}

// approveNode is the administrator's "Approve all for this node" for the
// pending photos shown (#1304 M3 review F1).
func (r *claimRig) approveNode(pk string, shown ...string) antennaclaim.Result {
	r.t.Helper()
	r.ts++
	id := fmt.Sprintf("d%015x", r.ts)
	r.enqueue(antennaclaim.Command{RequestID: id, Op: antennaclaim.OpPhotoApproveNode, PubKey: pk, PhotoIDs: shown})
	r.runner.RunOnce(context.Background())
	r.clock = r.clock.Add(time.Second)
	return r.result(id)
}

func (r *claimRig) flag(id string) bool {
	r.t.Helper()
	var on bool
	if err := r.store.db.QueryRow(`SELECT primary_on_approve FROM node_claim_photos WHERE photo_id = ?`, id).Scan(&on); err != nil {
		r.t.Fatalf("flag of %s: %v", id, err)
	}
	return on
}

// photoChange is one change-log row.
type photoChange struct {
	id, pubkey, op, account, link string
	at                            int64
}

func (r *claimRig) photoChanges() []photoChange {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT change_id, pubkey, op, account_id, link_id, created_at FROM node_claim_photo_changes
		ORDER BY created_at, change_id`)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	var out []photoChange
	for rows.Next() {
		var c photoChange
		if err := rows.Scan(&c.id, &c.pubkey, &c.op, &c.account, &c.link, &c.at); err != nil {
			r.t.Fatal(err)
		}
		out = append(out, c)
	}
	return out
}

// asNode runs fn with the rig's key switched to test key seed, so the
// rig's claim helpers act on a second node.
func (r *claimRig) asNode(seed byte, fn func()) string {
	r.t.Helper()
	pub, priv, pk := r.pub, r.priv, r.pk
	r.pub, r.priv = testKey(seed)
	r.pk = hex.EncodeToString(r.pub)
	other := r.pk
	defer func() { r.pub, r.priv, r.pk = pub, priv, pk }()
	fn()
	return other
}

// ownedWithApproved is the common start: details in force, a verified
// owner, and ids uploaded and approved in that order.
func ownedWithApproved(t *testing.T, cfg *antennaclaim.Config, ids ...string) *claimRig {
	t.Helper()
	r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) {
		if cfg != nil && cfg.Photos != nil {
			c.Photos = cfg.Photos
		}
	}))
	r.approvedDetails(claimA, claimCode, nil)
	r.ownerAccount(ownerAID, 1, "verified", "active")
	r.mustUpload(ids...)
	r.mustApprove(ids...)
	return r
}

func TestPhoto1304M2_OrderRewritesPositions(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1, photo2, photo3)
	if got := strings.Join(r.approvedOrder(), ","); got != photo1+","+photo2+","+photo3 {
		t.Fatalf("start: %s", got)
	}
	res := r.order(photo3, photo1, photo2)
	if res.Status != antennaclaim.PhotoOrdered || res.Error != "" {
		t.Fatalf("order: %+v", res)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != photo3+","+photo1+","+photo2 {
		t.Fatalf("after the order: %s", got)
	}
	for i, id := range []string{photo3, photo1, photo2} {
		if p := r.position(id); p != int64(i) {
			t.Fatalf("position of %s = %d, want %d", id, p, i)
		}
	}
	ch := r.photoChanges()
	if len(ch) != 1 || ch[0].op != "order" || ch[0].pubkey != r.pk || ch[0].account != ownerAID || ch[0].link != ownerLink ||
		ch[0].at != r.clock.Add(-time.Second).UnixMilli() {
		t.Fatalf("change log: %+v", ch)
	}
	// "Set primary" is the same op: the photo first, the rest as they were.
	if res := r.order(photo2, photo3, photo1); res.Status != antennaclaim.PhotoOrdered {
		t.Fatalf("set primary: %+v", res)
	}
	if got := r.approvedOrder()[0]; got != photo2 {
		t.Fatalf("primary %s, want %s", got, photo2)
	}
}

// An order must name exactly the node's approved photos: a missing,
// extra, pending, unknown or repeated id refuses the whole order, which
// changes nothing and logs nothing.
func TestPhoto1304M2_OrderSetMustMatch(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1, photo2, photo3)
	r.mustUpload(photo4) // pending
	before := strings.Join(r.approvedOrder(), ",")
	for name, tc := range map[string]struct {
		ids  []string
		want string
	}{
		"missing one": {[]string{photo2, photo1}, errPhotoOrderSet.Error()},
		"a pending":   {[]string{photo4, photo1, photo2, photo3}, errPhotoOrderSet.Error()},
		"an unknown":  {[]string{photo1, photo2, photo3, photo5}, errPhotoOrderSet.Error()},
		"swapped in":  {[]string{photo1, photo2, photo4}, errPhotoOrderSet.Error()},
		"repeated":    {[]string{photo1, photo2, photo2}, antennaclaim.ErrInvalidCommand.Error()},
	} {
		if res := r.order(tc.ids...); res.Status != antennaclaim.RequestError || res.Error != tc.want {
			t.Errorf("%s: %+v, want %q", name, res, tc.want)
		}
	}
	if got := strings.Join(r.approvedOrder(), ","); got != before {
		t.Fatalf("a refused order changed the order: %s → %s", before, got)
	}
	if ch := r.photoChanges(); len(ch) != 0 {
		t.Fatalf("a refused order was logged: %+v", ch)
	}
}

// Every owner op is refused for a self-reported link, an ended link, an
// account without a link, and a session generation that moved on (a sign
// out everywhere); nothing changes and nothing is logged.
func TestPhoto1304M2_OwnerOpsRefusedForNonOwners(t *testing.T) {
	for name, tc := range map[string]struct {
		tier, status string
		accountGen   int64
		aid          string
		gen          int64
	}{
		"self-reported link":    {"self_reported", "active", 1, ownerAID, 1},
		"link ended":            {"verified", "left", 1, ownerAID, 1},
		"another account":       {"verified", "active", 1, strings.Repeat("7b", 16), 1},
		"stale session":         {"verified", "active", 2, ownerAID, 1},
		"generation from later": {"verified", "active", 1, ownerAID, 2},
	} {
		t.Run(name, func(t *testing.T) {
			r := newClaimRig(t, photosOn(nil))
			r.approvedDetails(claimA, claimCode, nil)
			r.ownerAccount(ownerAID, tc.accountGen, tc.tier, tc.status)
			r.mustUpload(photo1, photo2, photo3)
			r.mustApprove(photo1, photo2)
			for op, mod := range map[string]func(*antennaclaim.Command){
				antennaclaim.OpPhotoOrder:            func(c *antennaclaim.Command) { c.PhotoIDs = []string{photo2, photo1} },
				antennaclaim.OpPhotoRemove:           func(c *antennaclaim.Command) { c.PhotoID = photo1 },
				antennaclaim.OpPhotoPrimaryOnApprove: func(c *antennaclaim.Command) { c.PhotoID, c.PrimaryOnApprove = photo3, true },
			} {
				if res := r.ownerOp(op, tc.aid, tc.gen, mod); res.Status != antennaclaim.RequestError || res.Error != errPhotoOwnerManage.Error() {
					t.Errorf("%s: %+v", op, res)
				}
			}
			if got := strings.Join(r.approvedOrder(), ","); got != photo1+","+photo2 {
				t.Fatalf("order changed: %s", got)
			}
			if p := r.photo(photo1); p.status != antennaclaim.PhotoApproved || !p.stored {
				t.Fatalf("photo removed: %+v", p)
			}
			if r.flag(photo3) {
				t.Fatal("flag set")
			}
			if ch := r.photoChanges(); len(ch) != 0 {
				t.Fatalf("logged: %+v", ch)
			}
		})
	}
}

// An owner of one node cannot touch another node's photos: the op names
// the owner's node, so another node's photo is not found there; and an op
// naming the other node is refused as not owned.
func TestPhoto1304M2_AnotherNodesPhoto(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1)
	other := r.asNode(2, func() {
		r.approvedDetails(claimB, codeB, nil)
		for _, id := range []string{photo4, photo5} {
			if res := r.uploadPhoto(id, claimB); res.Status != antennaclaim.PhotoPending {
				t.Fatalf("upload %s to the other node: %+v", id, res)
			}
		}
		r.mustApprove(photo4)
	})
	for name, res := range map[string]antennaclaim.Result{
		"remove its approved":   r.removeAs(photo4),
		"remove its pending":    r.removeAs(photo5),
		"flag its pending":      r.primaryOnApprove(photo5, true),
		"order with its photo":  r.order(photo4, photo1),
		"order of its own only": r.order(photo1),
	} {
		switch name {
		case "remove its approved", "remove its pending", "flag its pending":
			if res.Error != errPhotoNotFound.Error() {
				t.Errorf("%s: %+v", name, res)
			}
		case "order with its photo":
			if res.Error != errPhotoOrderSet.Error() {
				t.Errorf("%s: %+v", name, res)
			}
		case "order of its own only":
			if res.Status != antennaclaim.PhotoOrdered {
				t.Errorf("%s: %+v", name, res)
			}
		}
	}
	for name, mod := range map[string]func(*antennaclaim.Command){
		antennaclaim.OpPhotoOrder:            func(c *antennaclaim.Command) { c.PubKey, c.PhotoIDs = other, []string{photo4} },
		antennaclaim.OpPhotoRemove:           func(c *antennaclaim.Command) { c.PubKey, c.PhotoID = other, photo4 },
		antennaclaim.OpPhotoPrimaryOnApprove: func(c *antennaclaim.Command) { c.PubKey, c.PhotoID, c.PrimaryOnApprove = other, photo5, true },
	} {
		if res := r.ownerOp(name, ownerAID, 1, mod); res.Error != errPhotoOwnerManage.Error() {
			t.Errorf("%s naming the other node: %+v", name, res)
		}
	}
	if p := r.photo(photo4); p.status != antennaclaim.PhotoApproved || !p.stored {
		t.Fatalf("the other node's approved photo: %+v", p)
	}
	if p := r.photo(photo5); p.status != antennaclaim.PhotoPending || !p.stored || r.flag(photo5) {
		t.Fatalf("the other node's pending photo: %+v", p)
	}
}

// "Make primary when approved" is set and cleared on a pending photo of
// the node, and approving the flagged photo puts it first. An approved
// photo has no flag to set; an unknown photo is not found.
func TestPhoto1304M2_PrimaryOnApprove(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1, photo2)
	r.mustUpload(photo3, photo4)
	if res := r.primaryOnApprove(photo3, true); res.Status != antennaclaim.PhotoPending || res.Error != "" {
		t.Fatalf("set: %+v", res)
	}
	if !r.flag(photo3) || r.flag(photo4) {
		t.Fatalf("flags: %v %v", r.flag(photo3), r.flag(photo4))
	}
	if res := r.primaryOnApprove(photo4, true); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("set 4: %+v", res)
	}
	if res := r.primaryOnApprove(photo4, false); res.Status != antennaclaim.PhotoPending || r.flag(photo4) {
		t.Fatalf("clear 4: %+v flag=%v", res, r.flag(photo4))
	}
	if res := r.primaryOnApprove(photo1, true); res.Error != errPhotoNotPending.Error() {
		t.Fatalf("approved photo: %+v", res)
	}
	if res := r.primaryOnApprove(photo5, true); res.Error != errPhotoNotFound.Error() {
		t.Fatalf("unknown photo: %+v", res)
	}
	r.mustApprove(photo3, photo4)
	if got := strings.Join(r.approvedOrder(), ","); got != photo3+","+photo1+","+photo2+","+photo4 {
		t.Fatalf("after approval: %s", got)
	}
	// Not a change of the order, so not logged.
	if ch := r.photoChanges(); len(ch) != 0 {
		t.Fatalf("logged: %+v", ch)
	}
}

// Remove deletes a pending or an approved photo, row and files, and logs
// it; removing the primary makes the next photo the primary with no
// repair step; the other photos are untouched.
func TestPhoto1304M2_Remove(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1, photo2, photo3)
	r.mustUpload(photo4)
	if res := r.removeAs(photo4); res.Status != antennaclaim.PhotoRemoved || res.Error != "" {
		t.Fatalf("remove pending: %+v", res)
	}
	r.wantGone("removed pending", photo4)
	if res := r.removeAs(photo1); res.Status != antennaclaim.PhotoRemoved {
		t.Fatalf("remove the primary: %+v", res)
	}
	r.wantGone("removed primary", photo1)
	if got := strings.Join(r.approvedOrder(), ","); got != photo2+","+photo3 {
		t.Fatalf("after removing the primary: %s", got)
	}
	for _, id := range []string{photo2, photo3} {
		if p := r.photo(id); p.status != antennaclaim.PhotoApproved || !p.stored {
			t.Fatalf("%s touched: %+v", id, p)
		}
	}
	if res := r.removeAs(photo1); res.Error != errPhotoNotFound.Error() {
		t.Fatalf("remove twice: %+v", res)
	}
	ch := r.photoChanges()
	if len(ch) != 2 || ch[0].op != "remove" || ch[1].op != "remove" || ch[0].link != ownerLink {
		t.Fatalf("change log: %+v", ch)
	}
}

// With photos switched off, an owner can still take a photo down (as an
// administrator can reject one), but not reorder or flag.
func TestPhoto1304M2_PhotosOff(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1, photo2)
	r.mustUpload(photo3)
	r.runner.photos.on = false
	if res := r.order(photo2, photo1); res.Error != errPhotosDisabled.Error() {
		t.Fatalf("order: %+v", res)
	}
	if res := r.primaryOnApprove(photo3, true); res.Error != errPhotosDisabled.Error() {
		t.Fatalf("flag: %+v", res)
	}
	if res := r.approveNode(r.pk, photo3); res.Error != errPhotosDisabled.Error() {
		t.Fatalf("approve all: %+v", res)
	}
	if res := r.removeAs(photo1); res.Status != antennaclaim.PhotoRemoved {
		t.Fatalf("remove: %+v", res)
	}
	r.wantGone("removed with photos off", photo1)
}

// Approve-all (Q10) approves the node's pending photos in upload order in
// one command: at the cap it evicts the oldest approved photo that is not
// the primary, as one approval at a time would, and a flagged photo goes
// first. Cap 3; approved 1, 2 (1 primary); pending 3, 4 (flagged), 5:
//   - 3: three approved, none evicted → 1, 2, 3;
//   - 4: evicts 2 (oldest non-primary), goes first → 4, 1, 3;
//   - 5: evicts 1 (now oldest non-primary) → 4, 3, 5.
func TestPhoto1304M2_ApproveNodeCapAndPrimary(t *testing.T) {
	cap3 := &antennaclaim.Config{Photos: &antennaclaim.PhotoConfig{MaxApprovedPerNode: 3}}
	r := ownedWithApproved(t, cap3, photo1, photo2)
	r.mustUpload(photo3)
	if res := r.uploadPrimary(photo4, claimA); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("upload 4: %+v", res)
	}
	r.mustUpload(photo5)
	res := r.approveNode(r.pk, photo3, photo4, photo5)
	if res.Status != antennaclaim.PhotoApproved || res.Error != "" {
		t.Fatalf("approve all: %+v", res)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != photo4+","+photo3+","+photo5 {
		t.Fatalf("after approve all: %s", got)
	}
	r.wantGone("evicted 2", photo2)
	r.wantGone("evicted 1", photo1)
	if n := r.pendingPhotos(); n != 0 {
		t.Fatalf("%d still pending", n)
	}
	// Nothing left to approve.
	if res := r.approveNode(r.pk, photo3, photo4, photo5); res.Error != errNoPendingPhotos.Error() {
		t.Fatalf("approve all again: %+v", res)
	}
}

func (r *claimRig) pendingPhotos() int {
	r.t.Helper()
	var n int
	if err := r.store.db.QueryRow(`SELECT COUNT(*) FROM node_claim_photos WHERE status = 'pending'`).Scan(&n); err != nil {
		r.t.Fatal(err)
	}
	return n
}

// Approve-all takes only photos whose claim is servable (approved, details
// in force): a photo of a claim still waiting for the administrator stays
// pending; and only that node's photos.
func TestPhoto1304M2_ApproveNodeServableAndOneNode(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1)
	r.mustUpload(photo2)
	// A second claim of the same node, proven, not yet approved, with an
	// anonymous photo inside its upload window.
	r.provenDetails(claimB, codeB, nil)
	if res := r.uploadPhoto(photo3, claimB); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("upload to the held claim: %+v", res)
	}
	other := r.asNode(2, func() {
		r.approvedDetails("c000000000000003", codeC, nil)
		if res := r.uploadPhoto(photo4, "c000000000000003"); res.Status != antennaclaim.PhotoPending {
			t.Fatalf("upload to the other node: %+v", res)
		}
	})
	// photo4 (another node's) is named too: it is not this node's, so it
	// stays pending.
	if res := r.approveNode(r.pk, photo2, photo3, photo4); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("approve all: %+v", res)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != photo1+","+photo2 {
		t.Fatalf("approved: %s", got)
	}
	if p := r.photo(photo3); p.status != antennaclaim.PhotoPending {
		t.Fatalf("the held claim's photo: %+v", p)
	}
	if p := r.photo(photo4); p.status != antennaclaim.PhotoPending {
		t.Fatalf("the other node's photo: %+v", p)
	}
	// Only a photo that cannot be shown yet: the claim's refusal.
	if res := r.approveNode(r.pk, photo3); res.Error != errPhotoNotServed.Error() {
		t.Fatalf("approve all with only a held photo: %+v", res)
	}
	if res := r.approveNode(other, photo4); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("approve all of the other node: %+v", res)
	}
}

// The change log keeps the newest account.MaxHistoryEntries rows per node
// and, at every prune, none older than the link history retention.
func TestPhoto1304M2_ChangeLogBounded(t *testing.T) {
	r := ownedWithApproved(t, nil, photo1, photo2)
	old := r.clock.Add(-time.Duration(account.LinkHistoryRetentionDays+1) * 24 * time.Hour).UnixMilli()
	for i := 0; i < account.MaxHistoryEntries; i++ {
		if _, err := r.store.db.Exec(`INSERT INTO node_claim_photo_changes (change_id, pubkey, op, account_id, link_id, created_at)
			VALUES (?, ?, 'order', ?, ?, ?)`, fmt.Sprintf("e%015x", i), r.pk, ownerAID, ownerLink, old+int64(i)); err != nil {
			t.Fatal(err)
		}
	}
	// Another node's rows are not counted against this node.
	if _, err := r.store.db.Exec(`INSERT INTO node_claim_photo_changes (change_id, pubkey, op, account_id, link_id, created_at)
		VALUES ('f000000000000001', ?, 'remove', ?, ?, ?)`, strings.Repeat("b", 64), ownerAID, ownerLink, r.clock.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if res := r.order(photo2, photo1); res.Status != antennaclaim.PhotoOrdered {
		t.Fatalf("order: %+v", res)
	}
	ch := r.photoChanges()
	mine := 0
	for _, c := range ch {
		if c.pubkey == r.pk {
			mine++
		}
		if c.id == fmt.Sprintf("e%015x", 0) {
			t.Fatal("the oldest row of the node was kept over the cap")
		}
	}
	if mine != account.MaxHistoryEntries || len(ch) != account.MaxHistoryEntries+1 {
		t.Fatalf("%d rows of the node, %d in all", mine, len(ch))
	}
	r.runner.Prune(context.Background())
	ch = r.photoChanges()
	if len(ch) != 2 {
		t.Fatalf("after prune: %+v", ch)
	}
}

// Review finding F2: the photos one approve-all approves share one
// approval time, so eviction among them must fall back to upload order,
// as approving them one by one in that order would, not to the random
// photo id. Cap 3; approved A (primary); pending P1…P4 uploaded in that
// order, with ids that sort the other way round:
//   - P1, P2 fit → A, P1, P2;
//   - P3 evicts P1, the earliest upload → A, P2, P3;
//   - P4 evicts P2 → A, P3, P4.
func TestPhoto1304M2_ApproveNodeEvictsInUploadOrder(t *testing.T) {
	cap3 := &antennaclaim.Config{Photos: &antennaclaim.PhotoConfig{MaxApprovedPerNode: 3}}
	const a, p1, p2, p3, p4 = "a0000000000000a0", "f1000000000000f1", "e2000000000000e2", "d3000000000000d3", "c4000000000000c4"
	r := ownedWithApproved(t, cap3, a)
	r.mustUpload(p1, p2, p3, p4)
	if res := r.approveNode(r.pk, p4, p3, p2, p1); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("approve all: %+v", res)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != a+","+p3+","+p4 {
		t.Fatalf("after approve all: %s, want %s", got, a+","+p3+","+p4)
	}
	r.wantGone("evicted first", p1)
	r.wantGone("evicted second", p2)
}
