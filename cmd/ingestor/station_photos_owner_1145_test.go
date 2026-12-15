package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1145 — a signed-in owner's photo, the writer side: the submit carries
// the account and its session generation, and the ingestor takes it for
// the claim whose details are in force while that account has an active
// verified link to the node, with no upload window. The anonymous submit
// keeps its window; the caps apply to both.

var ownerAID = strings.Repeat("9a", 16)

// ownerAccount writes an account (session generation gen) with a link of
// tier and status to the rig's node, as the ingestor's own account writes
// leave them.
func (r *claimRig) ownerAccount(aid string, gen int64, tier, status string) {
	r.t.Helper()
	if _, err := r.store.db.Exec(`INSERT INTO accounts (account_id, session_gen, created_at, last_login_at) VALUES (?, ?, 1, 1)`, aid, gen); err != nil {
		r.t.Fatal(err)
	}
	var hash, method interface{} = "ab12cd34ef567890", "manual"
	if tier == "self_reported" {
		hash, method = nil, "admin_login"
	}
	var ended interface{}
	if status != "active" {
		ended = 2
	}
	if _, err := r.store.db.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, ended_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`, strings.Repeat("1", 31)+aid[:1], aid, r.pk, tier, method, status, hash, ended); err != nil {
		r.t.Fatal(err)
	}
}

// ownerUpload submits photo id for claimID as account aid with generation gen.
func (r *claimRig) ownerUpload(id, claimID, aid string, gen int64) antennaclaim.Result {
	r.t.Helper()
	f := r.inboxPhoto(id)
	r.enqueue(antennaclaim.Command{RequestID: id, Op: antennaclaim.OpPhotoSubmit, PhotoID: id, ClaimID: claimID, Photo: &f, AccountID: aid, AccountGen: gen})
	r.runner.RunOnce(context.Background())
	r.clock = r.clock.Add(time.Second)
	return r.result(id)
}

// An owner adds a photo to details proven long ago; the same upload without
// the account is refused by the window, as before.
func TestPhotoOwner1145_NoWindowForAVerifiedOwner(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.ownerAccount(ownerAID, 1, "verified", "active")
	r.clock = r.clock.Add(90 * 24 * time.Hour)
	if res := r.uploadPhoto(photo1, claimA); res.Error != errPhotoClaim.Error() {
		t.Fatalf("anonymous upload outside the window: %+v", res)
	}
	r.wantGone("anonymous outside the window", photo1)
	res := r.ownerUpload(photo2, claimA, ownerAID, 1)
	if res.Status != antennaclaim.PhotoPending || res.ClaimID != claimA {
		t.Fatalf("owner upload: %+v", res)
	}
	if p := r.photo(photo2); p.status != antennaclaim.PhotoPending || p.claim != claimA || !p.stored || p.inbox {
		t.Fatalf("owner photo: %+v", p)
	}
	// Still never approved automatically; the administrator's approval
	// shows it.
	if res := r.decidePhoto(antennaclaim.OpPhotoApprove, photo2); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("approve: %+v", res)
	}
}

// An account at a later session generation (it signed out everywhere or
// removed a companion) adds a photo with that generation; the same upload
// with generation 1 is refused (review PR#1148 F2; cmd/server
// TestOwnerPhoto1145_CarriesTheSessionGeneration checks the server sends
// the session's generation).
func TestPhotoOwner1145_LaterGeneration(t *testing.T) {
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.ownerAccount(ownerAID, 3, "verified", "active")
	if res := r.ownerUpload(photo1, claimA, ownerAID, 1); res.Status != antennaclaim.RequestError || res.Error != errPhotoOwner.Error() {
		t.Fatalf("generation 1 for an account at 3: %+v", res)
	}
	r.wantGone("old generation", photo1)
	res := r.ownerUpload(photo2, claimA, ownerAID, 3)
	if res.Status != antennaclaim.PhotoPending || res.ClaimID != claimA {
		t.Fatalf("owner upload at generation 3: %+v", res)
	}
	if p := r.photo(photo2); p.status != antennaclaim.PhotoPending || p.claim != claimA || !p.stored {
		t.Fatalf("owner photo: %+v", p)
	}
}

func TestPhotoOwner1145_Refusals(t *testing.T) {
	for name, tc := range map[string]struct {
		setup func(r *claimRig)
		aid   string
		gen   int64
		want  error // errPhotoOwner when nil
	}{
		"self-reported link": {setup: func(r *claimRig) {
			r.approvedDetails(claimA, claimCode, nil)
			r.ownerAccount(ownerAID, 1, "self_reported", "active")
		}},
		"link ended": {setup: func(r *claimRig) {
			r.approvedDetails(claimA, claimCode, nil)
			r.ownerAccount(ownerAID, 1, "verified", "left")
		}},
		"no link": {setup: func(r *claimRig) {
			r.approvedDetails(claimA, claimCode, nil)
			r.ownerAccount(ownerAID, 1, "verified", "active")
		}, aid: strings.Repeat("7b", 16)},
		"session ended (generation moved on)": {setup: func(r *claimRig) {
			r.approvedDetails(claimA, claimCode, nil)
			r.ownerAccount(ownerAID, 2, "verified", "active")
		}},
		// A details claim still waiting for the administrator: not in
		// force, and (owner decision 2026-12-05) a held advert claim, so the
		// refusal says the node's details wait.
		"details only proven, not in force": {setup: func(r *claimRig) {
			r.provenDetails(claimA, claimCode, nil)
			r.ownerAccount(ownerAID, 1, "verified", "active")
		}, want: errPhotoOwnerHeld},
		"height-only claim": {setup: func(r *claimRig) {
			r.claim(claimA, 10, claimCode)
			r.prove898(claimCode, true)
			r.decide898(antennaclaim.OpApprove, claimA)
			r.ownerAccount(ownerAID, 1, "verified", "active")
		}},
		"unknown claim": {setup: func(r *claimRig) { r.ownerAccount(ownerAID, 1, "verified", "active") }},
	} {
		t.Run(name, func(t *testing.T) {
			r := newClaimRig(t, photosOn(nil))
			tc.setup(r)
			aid, gen, want := tc.aid, tc.gen, tc.want
			if aid == "" {
				aid = ownerAID
			}
			if gen == 0 {
				gen = 1
			}
			if want == nil {
				want = errPhotoOwner
			}
			res := r.ownerUpload(photo1, claimA, aid, gen)
			if res.Status != antennaclaim.RequestError || res.Error != want.Error() {
				t.Fatalf("result %+v, want %q", res, want.Error())
			}
			r.wantGone("refused", photo1)
		})
	}
}

// The pending and storage caps apply to an owner's upload as to any; the
// per-node approved cap replaces the oldest approved photo (with a single
// slot, #1304 M1: the primary itself).
func TestPhotoOwner1145_CapsStillApply(t *testing.T) {
	t.Run("pending in all", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxPending: 1} }))
		r.approvedDetails(claimA, claimCode, nil)
		r.ownerAccount(ownerAID, 1, "verified", "active")
		if _, err := r.store.db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at)
			VALUES (?, ?, ?, 'pending', ?, ?, 100, 10, 10, ?)`, photo5, claimA, strings.Repeat("c", 64), strings.Repeat("a", 64), strings.Repeat("a", 64), r.clock.UnixMilli()); err != nil {
			t.Fatal(err)
		}
		if res := r.ownerUpload(photo1, claimA, ownerAID, 1); res.Error != errPhotosPending.Error() {
			t.Fatalf("over the pending cap: %+v", res)
		}
		r.wantGone("over the pending cap", photo1)
	})
	t.Run("store bytes", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxStoreMiB: 1} }))
		r.approvedDetails(claimA, claimCode, nil)
		r.ownerAccount(ownerAID, 1, "verified", "active")
		if _, err := r.store.db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
			VALUES (?, ?, ?, 'approved', ?, ?, ?, 10, 10, 1, 1)`, photo5, claimA, r.pk, strings.Repeat("a", 64), strings.Repeat("a", 64), 1<<20-100); err != nil {
			t.Fatal(err)
		}
		if res := r.ownerUpload(photo1, claimA, ownerAID, 1); res.Error != errPhotoStoreFull.Error() {
			t.Fatalf("over the store cap: %+v", res)
		}
		r.wantGone("store full", photo1)
	})
	t.Run("approved per node", func(t *testing.T) {
		r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{MaxApprovedPerNode: 1} }))
		r.approvedDetails(claimA, claimCode, nil)
		r.ownerAccount(ownerAID, 1, "verified", "active")
		for _, id := range []string{photo1, photo2} {
			if res := r.ownerUpload(id, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoPending {
				t.Fatalf("upload %s: %+v", id, res)
			}
			if res := r.decidePhoto(antennaclaim.OpPhotoApprove, id); res.Status != antennaclaim.PhotoApproved {
				t.Fatalf("approve %s: %+v", id, res)
			}
		}
		r.wantGone("over the approved cap", photo1)
		if p := r.photo(photo2); p.status != antennaclaim.PhotoApproved {
			t.Fatalf("newest: %+v", p)
		}
	})
}

// Review PR#1148 G1: while a link edit that sets or clears the node's
// details waits for the administrator (probation or an open objection),
// the ingestor refuses an owner's upload to the details in force, from the
// edit's author and from a co-owner alike (owner decision 2026-12-04):
// approving the edit would replace them and delete the photo without a
// word. A held height-only edit blocks nothing, and once the
// administrator decided the edit the upload goes through. cmd/server
// TestOwnerPhoto1145_HeldEditBlocks checks the server's pre-check.
func TestPhotoOwner1145_HeldEditBlocks(t *testing.T) {
	for _, why := range []string{"probation", "objection"} {
		t.Run(why, func(t *testing.T) {
			probation := &probationOff
			if why == "probation" {
				probation = &probationOn
			}
			r := stationRig(t, probation)
			r.runner.photos = photoPolicy{on: true, limits: photosOn(nil).PhotoLimits()}
			a, b := r.acct(1), r.acct(2)
			r.heard(0, advRepeater)
			r.linked(a, 0)
			first := r.mustEdit(a, 0, detailsEdit(antennaclaim.StationDetails{AntennaType: "omni"}, ""))
			r.linked(b, 0)
			if why == "objection" {
				if res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: r.linkID(b, 0), Reason: account.ObjectionNotAnOwner}); res.Status != account.RequestDone {
					t.Fatalf("objection: %+v", res)
				}
			}
			// A held height-only edit leaves the details and their photos alone.
			if c := r.stationRow(r.mustEdit(b, 0, heightEdit(20))); c.status != antennaclaim.StatusProven {
				t.Fatalf("height edit not held: %+v", c)
			}
			if res := r.ownerUpload(photo1, first, b, 1); res.Status != antennaclaim.PhotoPending {
				t.Fatalf("upload with a held height-only edit: %+v", res)
			}
			for i, e := range []*antennaclaim.Edit{
				detailsEdit(antennaclaim.StationDetails{AntennaType: "yagi"}, ""),
				{ClearDetails: true},
			} {
				held := r.mustEdit(b, 0, e)
				if c := r.stationRow(held); c.status != antennaclaim.StatusProven || c.detailsInForce {
					t.Fatalf("edit %d not held: %+v", i, c)
				}
				id := []string{photo2, photo3}[i]
				if res := r.ownerUpload(id, first, b, 1); res.Status != antennaclaim.RequestError || res.Error != errPhotoOwnerHeld.Error() {
					t.Fatalf("edit %d held: upload %+v, want %q", i, res, errPhotoOwnerHeld.Error())
				}
				r.wantGone("held edit", id)
				// The first owner, whose own edits apply at once, is refused
				// too: the co-owner's held edit would take their photo with
				// it (owner decision 2026-12-04: per node, whoever made it).
				coID := []string{"6000000000000006", "7000000000000007"}[i]
				if res := r.ownerUpload(coID, first, a, 1); res.Status != antennaclaim.RequestError || res.Error != errPhotoOwnerHeld.Error() {
					t.Fatalf("edit %d held by a co-owner: upload %+v, want %q", i, res, errPhotoOwnerHeld.Error())
				}
				r.wantGone("a co-owner's held edit", coID)
				if res := r.decide898(antennaclaim.OpReject, held); res.Status != antennaclaim.StatusRejected {
					t.Fatalf("reject %s: %+v", held, res)
				}
			}
			// Decided: the owner adds the photo to the details in force.
			if res := r.ownerUpload(photo4, first, b, 1); res.Status != antennaclaim.PhotoPending || res.ClaimID != first {
				t.Fatalf("upload after the decision: %+v", res)
			}
		})
	}
}

// Owner decision 2026-12-05 (review PR#1148 round 3, H2): a held advert
// claim that sets details blocks an owner's upload too. With
// autoApproveDetails off (the default) it waits proven; approving it
// replaces the details in force and their photos, so a photo added to
// them meanwhile would be deleted without a word. The upload is refused
// instead (nothing stored, nothing lost); a held height-only advert claim
// blocks nothing; once the administrator decided, the owner adds the photo
// to the details then in force and it stays.
func TestPhotoOwner1145_HeldAdvertClaimBlocks(t *testing.T) {
	const code2, code3 = "8PW2ZG", "9QM7KX"
	r := newClaimRig(t, photosOn(nil))
	r.approvedDetails(claimA, claimCode, nil)
	r.ownerAccount(ownerAID, 1, "verified", "active")
	// A held height-only advert claim: no effect on the details.
	r.claim(claimC, 10, code3)
	r.prove898(code3, true)
	if p := r.parts898(claimC); p.status != antennaclaim.StatusProven {
		t.Fatalf("height-only claim not held: %+v", p)
	}
	if res := r.ownerUpload(photo1, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("upload with a held height-only advert claim: %+v", res)
	}
	// An anonymous advert claim with new details, waiting.
	r.provenDetails(claimB, code2, nil)
	if p := r.parts898(claimB); p.status != antennaclaim.StatusProven || p.dIn {
		t.Fatalf("advert claim not held: %+v", p)
	}
	if res := r.ownerUpload(photo2, claimA, ownerAID, 1); res.Status != antennaclaim.RequestError || res.Error != errPhotoOwnerHeld.Error() {
		t.Fatalf("upload with a held advert claim: %+v, want %q", res, errPhotoOwnerHeld.Error())
	}
	r.wantGone("held advert claim", photo2)
	// The administrator approves it: the new details are in force, and the
	// owner adds the photo to them.
	if res := r.decide898(antennaclaim.OpApprove, claimB); res.Status != antennaclaim.StatusApproved {
		t.Fatalf("approve the advert claim: %+v", res)
	}
	res := r.ownerUpload(photo3, claimB, ownerAID, 1)
	if res.Status != antennaclaim.PhotoPending || res.ClaimID != claimB {
		t.Fatalf("upload after the decision: %+v", res)
	}
	if p := r.photo(photo3); p.status != antennaclaim.PhotoPending || p.claim != claimB || !p.stored {
		t.Fatalf("owner photo: %+v", p)
	}
}
