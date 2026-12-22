package main

// Managing a node's station photos (#1304 M2) — the read-only server side.
//
// A verified owner of a node (any verified co-owner, owner Q6):
//   - GET  /api/account/nodes/{pubkey}/photos lists every photo of the
//     node, pending ones included, with the per-node caps;
//   - GET  /api/account/nodes/{pubkey}/photos/{photoId}.jpg serves one of
//     them privately, never cached (Q7: the owner sees what waits);
//   - POST …/photos/order, POST …/photos/{photoId}/primary-on-approve and
//     DELETE …/photos/{photoId} each queue one claim-queue command
//     (antennaclaim.PhotoOwnerOp).
//
// The administrator approves every pending photo of one node with
// POST /api/admin/antenna-claims/nodes/{pubkey}/photos/approve (Q10).
//
// No SQLite write here (#1283): the ingestor applies the commands and
// checks the link, the session generation and the photos again
// (cmd/ingestor/station_photos_manage.go). Every owner write is
// same-origin and charged to the account write windows (chargeWrite).
//
// Answers, in this order: 403 with accounts off, or photos off (except a
// removal: an owner can always take a photo down); 403 for a
// cross-site write; 401 signed out; 404 unless the account has an active
// link to the node and the node is visible (ownedNodeLink: a hidden node
// exposes nothing, #1023); 403 for a self-reported link; then 400 for a
// malformed request, 404 for a photo that is not the node's, 409 for one
// in the wrong state, 429 from the write windows.
//
// The owner polls a write's request id at GET
// /api/antenna-claims/requests/{requestId}, as the admin page does for a
// photo decision: queued, then error with the ingestor's reason, or 404
// once applied. The public /station and its cover follow within the
// snapshot's 30 s.

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"strings"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// AccountNodePhoto is one photo of GET /api/account/nodes/{pubkey}/photos.
// Position orders the approved photos (pending ones keep 0); Primary marks
// the first approved one by antennaclaim.PhotoOrderSQL, the node's cover.
// The admin list (photoSelect) and /station (readApprovedPhotos) name the
// same photo by the same order (review PR#1350 N2): every approved photo
// belongs to the node's servable details, so /station's servable filter
// drops none. Only while /station shows no photos at all (the node is
// stale, or station details or photos are off) is there no cover there; the
// owner and the administrator still see which photo is the primary.
type AccountNodePhoto struct {
	ID               string `json:"id"`
	Status           string `json:"status"`
	Position         int    `json:"position"`
	Primary          bool   `json:"primary,omitempty"`
	PrimaryOnApprove bool   `json:"primaryOnApprove,omitempty"`
	CreatedAt        int64  `json:"createdAt"`
	ApprovedAt       *int64 `json:"approvedAt,omitempty"`
	AutoApproved     bool   `json:"autoApproved,omitempty"`
}

// AccountNodePhotosResponse is GET /api/account/nodes/{pubkey}/photos: the
// approved photos in the owner's order, then the pending ones in upload
// order, and the operator's per-node caps.
type AccountNodePhotosResponse struct {
	Photos             []AccountNodePhoto `json:"photos"`
	MaxPendingPerNode  int                `json:"maxPendingPerNode"`
	MaxApprovedPerNode int                `json:"maxApprovedPerNode"`
}

// AccountPhotoOrderRequest is the body of POST …/photos/order: the node's
// approved photos in the new order. "Set primary" is the order with that
// photo first.
type AccountPhotoOrderRequest struct {
	Order []string `json:"order"`
}

// AdminNodePhotosApproveRequest is the body of POST
// /api/admin/antenna-claims/nodes/{pubkey}/photos/approve (#1304 M3 review
// F1): the pending photos of the node the review page showed. Only those
// are approved; a photo uploaded after the page was drawn stays pending.
type AdminNodePhotosApproveRequest struct {
	PhotoIDs []string `json:"photoIds"`
}

// AccountPhotoPrimaryRequest is the body of POST
// …/photos/{photoId}/primary-on-approve.
type AccountPhotoPrimaryRequest struct {
	On *bool `json:"on"`
}

// AccountPhotoChange is one photo order change or removal in the station
// history (#1304 M2, owner Q6), labelled like AccountStationHistoryEntry.
type AccountPhotoChange struct {
	At   int64  `json:"at"`
	By   string `json:"by"`
	Mine bool   `json:"mine,omitempty"`
	Op   string `json:"op"`
}

// Owner photo refusals.
const (
	errOwnerPhotoManage = "only a verified owner of this node can manage its photos"
	errPhotoOrderSet    = "the order must name each approved photo of the node exactly once"
)

// ownerPhotoRoute is what kind of owner photo route a request is.
type ownerPhotoRoute struct {
	write    bool // a state change: same-origin only
	withBody bool // with a JSON body
	whileOff bool // also while photos are off: a removal, as an administrator's reject
}

var (
	ownerPhotoRead   = ownerPhotoRoute{}
	ownerPhotoChange = ownerPhotoRoute{write: true, withBody: true}
	ownerPhotoDelete = ownerPhotoRoute{write: true, whileOff: true}
)

// ownerPhotoAccess is the front every owner photo route shares (see the
// file comment for the answers). It returns the session and the node.
func (s *Server) ownerPhotoAccess(w http.ResponseWriter, r *http.Request, kind ownerPhotoRoute) (accountSession, string, bool) {
	a, c := s.accountsSvc(), s.antennaClaims()
	noStore(w)
	if !a.enabled || (!c.photos.enabled && !kind.whileOff) {
		writeError(w, http.StatusForbidden, "station photos are disabled")
		return accountSession{}, "", false
	}
	if kind.write && !sameOriginWrite(r, kind.withBody, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return accountSession{}, "", false
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return sess, "", false
	}
	pk, _, ok := s.ownedNodeLink(w, r, sess.claims.AccountID)
	if !ok {
		return sess, "", false
	}
	verified, err := a.ownsNode(r.Context(), sess.claims.AccountID, pk, true)
	if err != nil {
		log.Printf("[accounts] owner check failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the link")
		return sess, "", false
	}
	if !verified {
		writeError(w, http.StatusForbidden, errOwnerPhotoManage)
		return sess, "", false
	}
	return sess, pk, true
}

// ownerPhotoCommand is op for node pk as the session's account, at its
// session generation.
func (s *Server) ownerPhotoCommand(sess accountSession, op, pk string) antennaclaim.Command {
	return antennaclaim.Command{RequestID: channelregistry.NewID(), Op: op, PubKey: pk,
		AccountID: sess.claims.AccountID, AccountGen: sess.claims.Gen, CreatedAt: s.antennaClaims().now().UnixMilli()}
}

// queueOwnerPhotoOp charges cmd to the account write windows and queues it
// in the claim queue (a failed enqueue gives the charge back), then
// answers 202 {requestId}.
func (s *Server) queueOwnerPhotoOp(w http.ResponseWriter, cmd antennaclaim.Command) {
	refund, ok := s.accountsSvc().chargeWrite(w, cmd.AccountID)
	if !ok {
		return
	}
	if !s.antennaClaims().enqueue(w, cmd) {
		refund()
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(AntennaClaimAcceptedResponse{RequestID: cmd.RequestID})
}

// photoIDVar reads {photoId}, answering 400 for a malformed one.
func photoIDVar(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := mux.Vars(r)["photoId"]
	if !antennaclaim.ValidPhotoID(id) {
		writeError(w, http.StatusBadRequest, "invalid photo id")
		return "", false
	}
	return id, true
}

// nodePhotoStatus is the status of photo id of node pk; found is false
// when the node has no such photo (unknown, or another node's).
func (c *antennaClaimService) nodePhotoStatus(ctx context.Context, pk, id string) (status string, found bool, err error) {
	if c.db == nil {
		return "", false, nil
	}
	err = c.db.QueryRowContext(ctx, `SELECT status FROM node_claim_photos WHERE photo_id = ? AND pubkey = ?`, id, pk).Scan(&status)
	if err == sql.ErrNoRows || isMissingPhotoTable(err) {
		return "", false, nil
	}
	return status, err == nil, err
}

// GET /api/account/nodes/{pubkey}/photos
func (s *Server) handleAccountPhotos(w http.ResponseWriter, r *http.Request) {
	_, pk, ok := s.ownerPhotoAccess(w, r, ownerPhotoRead)
	if !ok {
		return
	}
	resp, err := s.antennaClaims().readNodePhotos(r.Context(), pk)
	if err != nil {
		log.Printf("[antenna-claims] owner photo list %s…: %v", pk[:8], err)
		writeError(w, http.StatusInternalServerError, "could not list photos")
		return
	}
	writeJSON(w, resp)
}

// readNodePhotos is one indexed read of node pk's photos: the approved
// ones in the owner's order (antennaclaim.PhotoOrderSQL), then the pending
// ones by upload time. The caps bound them; the LIMIT is the largest the
// bounds allow.
func (c *antennaClaimService) readNodePhotos(ctx context.Context, pk string) (AccountNodePhotosResponse, error) {
	resp := AccountNodePhotosResponse{Photos: []AccountNodePhoto{}, MaxPendingPerNode: c.photos.limits.MaxPendingPerNode,
		MaxApprovedPerNode: c.photos.limits.MaxApprovedPerNode}
	if c.db == nil {
		return resp, nil
	}
	rows, err := c.db.QueryContext(ctx, `SELECT photo_id, status, position, primary_on_approve, auto_approved, created_at, reviewed_at
		FROM node_claim_photos WHERE pubkey = ?
		ORDER BY status = 'pending', CASE WHEN status = 'pending' THEN created_at END, `+antennaclaim.PhotoOrderSQL("")+` LIMIT ?`,
		pk, antennaclaim.MaxPhotoMaxApprovedPerNode+antennaclaim.MaxPhotoMaxPendingPerNode)
	if isMissingPhotoTable(err) {
		return resp, nil
	}
	if err != nil {
		return resp, err
	}
	defer rows.Close()
	primaryTaken := false
	for rows.Next() {
		var p AccountNodePhoto
		var reviewed sql.NullInt64
		if err := rows.Scan(&p.ID, &p.Status, &p.Position, &p.PrimaryOnApprove, &p.AutoApproved, &p.CreatedAt, &reviewed); err != nil {
			return resp, err
		}
		p.ApprovedAt = claimInt(reviewed)
		if p.Status == antennaclaim.PhotoApproved && !primaryTaken {
			p.Primary, primaryTaken = true, true
		}
		resp.Photos = append(resp.Photos, p)
	}
	return resp, rows.Err()
}

// GET /api/account/nodes/{pubkey}/photos/{photoId}.jpg?size=thumb|full —
// a photo of the node, pending or approved, for its owner only:
// Cache-Control private, no-store.
func (s *Server) handleAccountPhotoImage(w http.ResponseWriter, r *http.Request) {
	_, pk, ok := s.ownerPhotoAccess(w, r, ownerPhotoRead)
	if !ok {
		return
	}
	c := s.antennaClaims()
	id, ok := strings.CutSuffix(mux.Vars(r)["file"], ".jpg")
	name := photoFileName(r.URL.Query().Get("size"))
	if !ok || name == "" || !antennaclaim.ValidPhotoID(id) {
		writeError(w, http.StatusNotFound, "photo not found")
		return
	}
	_, found, err := c.nodePhotoStatus(r.Context(), pk, id)
	if err != nil {
		log.Printf("[antenna-claims] owner photo %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the photo")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "photo not found")
		return
	}
	f, size, err := c.photos.openStoredPhoto(id, name)
	if err != nil {
		writeError(w, http.StatusNotFound, "photo not found")
		return
	}
	servePhotoFile(w, r, f, size, `"`+id+"-"+strings.TrimSuffix(name, ".jpg")+`"`, "private, no-store")
}

// POST /api/account/nodes/{pubkey}/photos/order
func (s *Server) handleAccountPhotoOrder(w http.ResponseWriter, r *http.Request) {
	sess, pk, ok := s.ownerPhotoAccess(w, r, ownerPhotoChange)
	if !ok {
		return
	}
	var body AccountPhotoOrderRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	cmd := s.ownerPhotoCommand(sess, antennaclaim.OpPhotoOrder, pk)
	cmd.PhotoIDs = body.Order
	if cmd.Validate() != nil {
		writeError(w, http.StatusBadRequest, "order must list 1 to 10 distinct photo ids")
		return
	}
	approved, err := s.antennaClaims().approvedPhotoIDs(r.Context(), pk)
	if err != nil {
		log.Printf("[antenna-claims] owner photo order %s…: %v", pk[:8], err)
		writeError(w, http.StatusInternalServerError, "could not read the photos")
		return
	}
	if !antennaclaim.PhotoOrderMatches(cmd.PhotoIDs, approved) {
		writeError(w, http.StatusConflict, errPhotoOrderSet)
		return
	}
	s.queueOwnerPhotoOp(w, cmd)
}

// approvedPhotoIDs is node pk's approved photo ids: one indexed read of at
// most MaxPhotoMaxApprovedPerNode rows.
func (c *antennaClaimService) approvedPhotoIDs(ctx context.Context, pk string) ([]string, error) {
	if c.db == nil {
		return nil, nil
	}
	rows, err := c.db.QueryContext(ctx, `SELECT photo_id FROM node_claim_photos WHERE pubkey = ? AND status = 'approved'`, pk)
	if isMissingPhotoTable(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// POST /api/account/nodes/{pubkey}/photos/{photoId}/primary-on-approve
func (s *Server) handleAccountPhotoPrimaryOnApprove(w http.ResponseWriter, r *http.Request) {
	sess, pk, ok := s.ownerPhotoAccess(w, r, ownerPhotoChange)
	if !ok {
		return
	}
	id, ok := photoIDVar(w, r)
	if !ok {
		return
	}
	var body AccountPhotoPrimaryRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil || body.On == nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if !s.requireNodePhoto(w, r, pk, id, antennaclaim.PhotoPending) {
		return
	}
	cmd := s.ownerPhotoCommand(sess, antennaclaim.OpPhotoPrimaryOnApprove, pk)
	cmd.PhotoID, cmd.PrimaryOnApprove = id, *body.On
	s.queueOwnerPhotoOp(w, cmd)
}

// DELETE /api/account/nodes/{pubkey}/photos/{photoId}
func (s *Server) handleAccountPhotoRemove(w http.ResponseWriter, r *http.Request) {
	sess, pk, ok := s.ownerPhotoAccess(w, r, ownerPhotoDelete)
	if !ok {
		return
	}
	id, ok := photoIDVar(w, r)
	if !ok || !s.requireNodePhoto(w, r, pk, id, "") {
		return
	}
	cmd := s.ownerPhotoCommand(sess, antennaclaim.OpPhotoRemove, pk)
	cmd.PhotoID = id
	s.queueOwnerPhotoOp(w, cmd)
}

// requireNodePhoto answers 404 unless photo id is node pk's, and 409
// unless it has status want ("" takes any).
func (s *Server) requireNodePhoto(w http.ResponseWriter, r *http.Request, pk, id, want string) bool {
	status, found, err := s.antennaClaims().nodePhotoStatus(r.Context(), pk, id)
	switch {
	case err != nil:
		log.Printf("[antenna-claims] owner photo %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the photo")
		return false
	case !found:
		writeError(w, http.StatusNotFound, "photo not found")
		return false
	case want != "" && status != want:
		writeError(w, http.StatusConflict, "photo is "+status)
		return false
	}
	return true
}

// POST /api/admin/antenna-claims/nodes/{pubkey}/photos/approve — the
// pending photos the review page showed ({photoIds}), whose claim is
// servable, in one command (Q10; #1304 M3 review F1). Photos on, the node
// visible (a hidden node answers 404, as approve does for its photo), and
// at least one of those photos still pending and one that approval would
// show; the ingestor decides again.
func (s *Server) handleAdminNodePhotosApprove(w http.ResponseWriter, r *http.Request) {
	c := s.antennaClaims()
	noStore(w)
	pk := strings.ToLower(mux.Vars(r)["pubkey"])
	if !antennaclaim.ValidPubKey(pk) {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return
	}
	if !c.photos.enabled {
		writeError(w, http.StatusForbidden, "station photos are disabled")
		return
	}
	var body AdminNodePhotosApproveRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	cmd := antennaclaim.Command{RequestID: channelregistry.NewID(), Op: antennaclaim.OpPhotoApproveNode, PubKey: pk, PhotoIDs: body.PhotoIDs, CreatedAt: c.now().UnixMilli()}
	if cmd.Validate() != nil {
		writeError(w, http.StatusBadRequest, "photoIds must list 1 to 10 distinct photo ids")
		return
	}
	hidden, err := s.isIdentityHidden(r.Context(), pk)
	if err != nil {
		log.Printf("[antenna-claims] approve all photos of %s…: %v", pk[:8], err)
		writeError(w, http.StatusInternalServerError, "could not read the node")
		return
	}
	if hidden {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	pending, servable, err := c.pendingNodePhotos(r.Context(), pk, cmd.PhotoIDs)
	if err != nil {
		log.Printf("[antenna-claims] approve all photos of %s…: %v", pk[:8], err)
		writeError(w, http.StatusInternalServerError, "could not read the photos")
		return
	}
	switch {
	case pending == 0:
		writeError(w, http.StatusConflict, antennaclaim.NoShownPhotoPendingRefusal)
		return
	case servable == 0:
		writeError(w, http.StatusConflict, "approve the claim before its photo: a photo is shown only with approved station details")
		return
	}
	if !c.enqueue(w, cmd) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(AntennaClaimAcceptedResponse{RequestID: cmd.RequestID})
}

// pendingNodePhotos counts which of ids are pending photos of node pk, and
// those of them whose claim is servable (antennaclaim.PhotoServableSQL):
// one indexed read; ids is 1 to MaxPhotoMaxPendingPerNode ids (Validate).
func (c *antennaClaimService) pendingNodePhotos(ctx context.Context, pk string, ids []string) (pending, servable int, err error) {
	if c.db == nil || len(ids) == 0 {
		return 0, 0, nil
	}
	args := make([]interface{}, 0, len(ids)+1)
	args = append(args, pk)
	for _, id := range ids {
		args = append(args, id)
	}
	err = c.db.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(EXISTS(SELECT 1 FROM node_antenna_claims
		WHERE request_id = p.request_id AND `+antennaclaim.PhotoServableSQL+`)), 0)
		FROM node_claim_photos p WHERE p.pubkey = ? AND p.status = 'pending'
		AND p.photo_id IN (?`+strings.Repeat(", ?", len(ids)-1)+`)`, args...).Scan(&pending, &servable)
	if isMissingPhotoTable(err) {
		return 0, 0, nil
	}
	return pending, servable, err
}

// readPhotoChanges is node pk's photo change log for the station history,
// newest first, at most MaxHistoryEntries rows (the ingestor keeps no
// more): "You" for account aid, the co-owner label of the link, or "A
// former owner". A database whose ingestor has not created the log yet
// has none.
func readPhotoChanges(ctx context.Context, db *sql.DB, aid, pk string, labels map[string]string) ([]AccountPhotoChange, error) {
	out := []AccountPhotoChange{}
	rows, err := db.QueryContext(ctx, `SELECT created_at, op, account_id, link_id FROM node_claim_photo_changes
		WHERE pubkey = ? ORDER BY created_at DESC, change_id DESC LIMIT ?`, pk, account.MaxHistoryEntries)
	if err != nil && strings.Contains(err.Error(), "no such table: node_claim_photo_changes") {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var ch AccountPhotoChange
		var acc, link string
		if err := rows.Scan(&ch.At, &ch.Op, &acc, &link); err != nil {
			return out, err
		}
		switch {
		case acc == aid:
			ch.By, ch.Mine = historyYou, true
		case labels[link] != "":
			ch.By = labels[link]
		default:
			ch.By = historyFormerOwner
		}
		out = append(out, ch)
	}
	return out, rows.Err()
}
