package main

// A permanent station photo upload for signed-in owners (#1145, owner
// decision 2026-12-04: no upload window for them) — the read-only server
// side.
//
// POST /api/account/nodes/{pubkey}/photo takes the image as the body, as
// the anonymous route does. It is authorised by the account session and an
// active verified link to the node, not by a claim's request id, and adds
// the photo to the node's station details in force
// (antennaclaim.PhotoServableSQL) whenever they were proven. Everything
// after that is the anonymous route's: the per-IP budget, the decode slots,
// the re-encode, the inbox and the one OpPhotoSubmit in the claim queue
// (#1283: no SQLite write here). The command carries the account and the
// session generation; the ingestor checks the link, the generation and the
// details in force again (antennaclaim.PhotoOwnerUploadSQL) and applies the
// same caps. Every photo still waits for the administrator.
//
// Answers: 403 for photos or accounts off, a cross-site request, no session
// and any account without an active verified link to the node (the same
// body whatever the node, so it tells nothing about it); the claim's one
// 404 for a hidden, unknown or unplaced node the account is linked to; 409
// while a claim that sets or clears the node's details waits for the
// administrator (review PR#1148 G1; any owner's link edit, owner decision
// 2026-12-04, and an advert claim, 2026-12-05), and without station
// details in force.

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// Owner photo refusals.
const (
	errOwnerPhotoForbidden = "only a signed-in, verified owner of this node can add a photo here"
	errOwnerPhotoNoDetails = "save station details first: a photo is added to the station details in force"
)

// POST /api/account/nodes/{pubkey}/photo
func (s *Server) handleAccountStationPhoto(w http.ResponseWriter, r *http.Request) {
	a, c := s.accountsSvc(), s.antennaClaims()
	p := &c.photos
	noStore(w)
	if !a.enabled || !p.enabled {
		writeError(w, http.StatusForbidden, "station photos are disabled")
		return
	}
	if !sameOriginWrite(r, false, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	pk, ok := linkPubKey(w, r)
	if !ok {
		return
	}
	sess, err := s.session(w, r)
	switch {
	case errors.Is(err, errNoSession):
		writeError(w, http.StatusForbidden, errOwnerPhotoForbidden)
		return
	case errors.Is(err, errAccountsUpgrading):
		setRetryAfter(w, time.Minute)
		writeError(w, http.StatusServiceUnavailable, "accounts are being upgraded, please try again in a minute")
		return
	case err != nil:
		log.Printf("[accounts] session check failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not check the session")
		return
	}
	owns, err := a.ownsNode(r.Context(), sess.claims.AccountID, pk, true)
	if err != nil {
		log.Printf("[accounts] owner check failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the link")
		return
	}
	if !owns {
		writeError(w, http.StatusForbidden, errOwnerPhotoForbidden)
		return
	}
	declared, ok := p.uploadHeaders(w, r)
	if !ok {
		return
	}
	// Hidden, unknown and unplaced nodes: the claim's one 404.
	if _, ok := s.resolveTerrainEnd(r.Context(), terrainRef{pubkey: pk}); !ok {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	// A claim that sets or clears the details waits for the administrator:
	// an owner's link edit under probation or an objection, this owner's or
	// a co-owner's (owner decision 2026-12-04), or an advert claim (owner
	// decision 2026-12-05). Its approval replaces the details in force and
	// their photos, so a photo added to them now would be lost. Checked
	// before the details in force: right after such a save there may be
	// none yet (review PR#1148 G1). The ingestor decides again
	// (antennaclaim.PhotoOwnerUploadSQL).
	held, err := c.ownerDetailsHeld(r.Context(), pk)
	if err != nil {
		log.Printf("[antenna-claims] owner photo %s…: %v", pk[:8], err)
		writeError(w, http.StatusInternalServerError, "could not read the station details")
		return
	}
	if held {
		writeError(w, http.StatusConflict, antennaclaim.OwnerPhotoHeldRefusal)
		return
	}
	claimID, err := c.detailsInForce(r.Context(), pk)
	if err != nil {
		log.Printf("[antenna-claims] owner photo %s…: %v", pk[:8], err)
		writeError(w, http.StatusInternalServerError, "could not read the station details")
		return
	}
	if claimID == "" {
		writeError(w, http.StatusConflict, errOwnerPhotoNoDetails)
		return
	}
	// ?primary=1 (#1304 M2): "make primary when approved".
	s.uploadStationPhoto(w, r, antennaclaim.Command{ClaimID: claimID, AccountID: sess.claims.AccountID, AccountGen: sess.claims.Gen,
		PrimaryOnApprove: r.URL.Query().Get("primary") == "1"}, declared)
}

// ownerDetailsHeld reports whether a claim that sets or clears pk's station
// details waits for the administrator, whoever made it: one indexed read
// (antennaclaim.OwnerDetailsHeldSQL).
func (c *antennaClaimService) ownerDetailsHeld(ctx context.Context, pk string) (bool, error) {
	if c.db == nil {
		return false, nil
	}
	var held bool
	err := c.db.QueryRowContext(ctx, antennaclaim.OwnerDetailsHeldSQL, pk).Scan(&held)
	if isMissingClaimsTable(err) {
		return false, nil
	}
	return held, err
}

// detailsInForce is the request id of the claim whose station details are
// in force for pk, or "" when there is none: one indexed read (at most one
// row is in force; the newest proof wins if a race ever left two).
func (c *antennaClaimService) detailsInForce(ctx context.Context, pk string) (string, error) {
	if c.db == nil {
		return "", nil
	}
	var id string
	err := c.db.QueryRowContext(ctx, `SELECT request_id FROM node_antenna_claims
		WHERE pubkey = ? AND `+antennaclaim.PhotoServableSQL+` ORDER BY proven_at DESC, request_id DESC LIMIT 1`, pk).Scan(&id)
	if err == sql.ErrNoRows || isMissingClaimsTable(err) {
		return "", nil
	}
	return id, err
}
