package main

// Station photos (#1017 M5) — the read-only server side.
//
// An owner uploads a photo with the request id of their claim (the
// capability they already hold) within the upload window after its proof,
// or (#1145) signed in, through an active verified link, to the details in
// force with no window (station_photos_owner.go).
// The server checks the claim, refuses an oversize upload or a header that
// would decode too large before any pixel is decoded, re-encodes the image
// in memory (station_photo_image.go) and writes the two JPEG files only
// under antennaclaim.PhotoDir/inbox/ (#1283: no SQLite write; the raw upload
// never reaches the disk). The ingestor does the rest
// (cmd/ingestor/station_photos.go).
//
// Bounds: antennaClaims.photos (operator config, not the customizer); at
// most photoDecodeSlots uploads are read and decoded at once, beyond that
// 503 with Retry-After; uploadsPerHourPerIP per client, refunded when an
// upload is refused before its decode (one refused after a full decode has
// cost the decode, so it is not); the queue bound; the ingestor's caps.
//
// Public: GET /api/nodes/{pubkey}/photo/{photoId}.jpg serves an approved
// photo of approved, in-force, non-stale station details of a visible node
// while photos are on, with an immutable cache (the URL changes with the
// photo), or a one-day cache for a photo auto-approved without review
// (#1304 M4, Q13). Every other case answers the same 404 as an unknown
// node.
//
// Hidden identities (#743): the owner's status and the admin list leave a
// hidden node's photos out, and approve refuses them, as for claims. The
// admin image and reject still take one by its id, behind the API key, so
// an administrator can always look at a photo and take it down.

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dhm"
)

const (
	// photoDecodeSlots bounds the uploads read and decoded at once,
	// server-wide: peak memory is about photoDecodeSlots × the decode
	// budget (4 bytes per allowed pixel).
	photoDecodeSlots = 2
	// photoBusyRetry is the Retry-After of a 503 when every slot is taken.
	photoBusyRetry = 5 * time.Second
	// maxAdminPhotosListed caps the admin photo list.
	maxAdminPhotosListed = 1000
	// photoCacheControl: a photo's URL names its id, and a photo's bytes
	// never change, so the browser and CDNs may keep it.
	photoCacheControl = "public, max-age=31536000, immutable"
	// photoAutoCacheControl (#1304 Q13) is an auto-approved photo's:
	// nobody reviewed it, so an administrator's removal must leave the
	// browser and CDN caches within a day.
	photoAutoCacheControl = "public, max-age=86400"
)

// StationPhotoUploadResponse is the 202 body of an accepted upload: the
// photo id, which the owner polls at GET /api/antenna-claims/photos/{id}.
type StationPhotoUploadResponse struct {
	PhotoID string `json:"photoId"`
	Status  string `json:"status"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

// StationPhotoStatusResponse is GET /api/antenna-claims/photos/{photoId}:
// queued, pending, approved, or error with the ingestor's reason.
type StationPhotoStatusResponse struct {
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
}

// AdminClaimPhoto is one row of GET /api/admin/antenna-claims/photos.
// Servable: its claim's details are approved and in force, so approving the
// photo shows it.
type AdminClaimPhoto struct {
	ID          string `json:"id"`
	ClaimID     string `json:"claimId"`
	PubKey      string `json:"pubkey"`
	Name        string `json:"name"`
	Role        string `json:"role"`
	Status      string `json:"status"`
	ClaimStatus string `json:"claimStatus"`
	Servable    bool   `json:"servable"`
	Bytes       int    `json:"bytes"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	CreatedAt   int64  `json:"createdAt"`
	ReviewedAt  *int64 `json:"reviewedAt,omitempty"`
	// #1304 M2: the photo's place in its node's order (meaningful once
	// approved), whether it is the node's primary photo (the first
	// approved one, antennaclaim.PhotoOrderSQL: the owner list's primary
	// and /station's coverPhotoId too, see AccountNodePhoto), and whether
	// nobody reviewed its approval (#1304 M4).
	Position     int  `json:"position"`
	Primary      bool `json:"primary,omitempty"`
	AutoApproved bool `json:"autoApproved,omitempty"`
}

// AdminClaimPhotoListResponse is GET /api/admin/antenna-claims/photos.
type AdminClaimPhotoListResponse struct {
	Photos  []AdminClaimPhoto `json:"photos"`
	Enabled bool              `json:"enabled"`
}

// ownerPhotos are a node's approved photos and where their claim was proven.
type ownerPhotos struct {
	lat, lon float64
	list     []antennaclaim.StationPhoto // ≤ MaxPhotoMaxApprovedPerNode, the owner's order (#1304), first = primary
}

// photoService is the station photo part of antennaClaimService.
type photoService struct {
	enabled bool
	limits  antennaclaim.PhotoLimits
	root    string // antennaclaim.PhotoDir; "" without a database path
	slots   chan struct{}
	perIP   *ipRateLimiter
	set     claimSnapshot[ownerPhotos]
}

// init resolves the photo settings; the photo store sits next to the claim
// queue, beside the database.
func (p *photoService) init(cc *antennaclaim.Config, detailsEnabled bool, queueDir string, trusted []string) {
	p.limits, p.slots = cc.PhotoLimits(), make(chan struct{}, photoDecodeSlots)
	if queueDir != "" {
		p.root = filepath.Join(filepath.Dir(queueDir), antennaclaim.PhotoDirName)
	}
	p.enabled = detailsEnabled && cc.PhotosRequested() && p.root != ""
	if p.enabled {
		p.perIP = newIPRateLimiterPer("antenna-claims", "antennaClaims.photos.uploadsPerHourPerIP",
			p.limits.UploadsPerHourPerIP, time.Hour, parseCIDRListQuiet(trusted), log.Printf)
	}
}

func isMissingPhotoTable(err error) bool {
	return isMissingClaimsTable(err) || (err != nil && strings.Contains(err.Error(), "no such table: node_claim_photos"))
}

// approvedPhotos returns the approved photos by public key (claimSnapshot).
func (c *antennaClaimService) approvedPhotos(ctx context.Context) map[string]ownerPhotos {
	if c == nil || c.db == nil {
		return nil
	}
	return c.photos.set.get(ctx, c.now, "station photos", c.readApprovedPhotos)
}

// readApprovedPhotos is one indexed SELECT of the approved photos of claims
// whose details are approved and in force, with their proof position. Each
// node's list is in the owner's order (#1304 M1, antennaclaim.PhotoOrderSQL,
// the order the ingestor's eviction uses), and its first entry is marked
// Primary.
func (c *antennaClaimService) readApprovedPhotos(ctx context.Context) (map[string]ownerPhotos, error) {
	rows, err := c.db.QueryContext(ctx, `SELECT p.pubkey, p.photo_id, p.width, p.height, p.reviewed_at, p.auto_approved, c.proof_lat, c.proof_lon
		FROM node_claim_photos p JOIN node_antenna_claims c ON c.request_id = p.request_id
		WHERE p.status = 'approved' AND c.status = 'approved' AND c.details_op = 'set' AND c.details_in_force = 1
		  AND c.proof_lat IS NOT NULL AND c.proof_lon IS NOT NULL
		ORDER BY `+antennaclaim.PhotoOrderSQL("p")+` LIMIT ?`, maxOwnerHeights*antennaclaim.MaxPhotoMaxApprovedPerNode)
	if isMissingPhotoTable(err) {
		return map[string]ownerPhotos{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]ownerPhotos{}
	var (
		pk       string
		ph       antennaclaim.StationPhoto
		lat, lon float64
	)
	for rows.Next() {
		if err := rows.Scan(&pk, &ph.ID, &ph.Width, &ph.Height, &ph.ApprovedAt, &ph.AutoApproved, &lat, &lon); err != nil {
			return nil, err
		}
		pk = strings.ToLower(pk)
		set := out[pk]
		set.lat, set.lon = lat, lon
		ph.Primary = len(set.list) == 0
		set.list = append(set.list, ph)
		out[pk] = set
	}
	return out, rows.Err()
}

// nodePhotos is the approved photos of node pubkey standing at pt, or nil:
// photos off, none, or the node moved away from where its claim was proven.
// The caller has already refused hidden, unknown and unpositioned nodes.
func (c *antennaClaimService) nodePhotos(ctx context.Context, pubkey string, pt dhm.LatLon) []antennaclaim.StationPhoto {
	if !c.photos.enabled {
		return nil
	}
	set, ok := c.approvedPhotos(ctx)[pubkey]
	if !ok || c.limits.Stale(dhm.GroundDistance(pt, dhm.LatLon{Lat: set.lat, Lon: set.lon})) {
		return nil
	}
	return set.list
}

// shownStation is the approved station of node pubkey standing at pt, as
// /station shows it: ok is false with station details off or none; stale
// is true when the node moved away from where they were proven, and then
// nothing of them is shown. The caller has already refused hidden, unknown
// and unpositioned nodes.
func (c *antennaClaimService) shownStation(ctx context.Context, pubkey string, pt dhm.LatLon) (st ownerStation, stale, ok bool) {
	if !c.detailsEnabled {
		return ownerStation{}, false, false
	}
	st, ok = c.ownerStations(ctx)[pubkey]
	if !ok {
		return ownerStation{}, false, false
	}
	if st.staleAt(c, pt) {
		return ownerStation{}, true, false
	}
	return st, false, true
}

// shownPhotoSet is what shownPhotos answers.
type shownPhotoSet struct {
	list  []antennaclaim.StationPhoto // what /station lists, the owner's order
	cover *antennaclaim.StationPhoto  // the primary, list[0]; nil when list is empty
}

// shownPhotos (#1146 D3) is the one place that says which photos of node
// pubkey standing at pt are shown: the approved photos /station lists
// (details on, approved and not stale, then nodePhotos), and its cover
// photo, the node's primary photo (#1304 M1: the first in the owner's
// order; it replaced #1146's "newest approved", which the migration made
// the primary). The Map popup and the share card both show the cover, so
// they cannot disagree. The caller has already refused hidden, unknown and
// unpositioned nodes.
func (c *antennaClaimService) shownPhotos(ctx context.Context, pubkey string, pt dhm.LatLon) shownPhotoSet {
	if _, _, ok := c.shownStation(ctx, pubkey, pt); !ok {
		return shownPhotoSet{}
	}
	list := c.nodePhotos(ctx, pubkey, pt)
	return shownPhotoSet{list: list, cover: coverPhoto(list)}
}

// coverPhoto is the primary photo of list: its first entry, as the
// snapshot orders it (#1304 M1). Nil for an empty list.
func coverPhoto(list []antennaclaim.StationPhoto) *antennaclaim.StationPhoto {
	if len(list) == 0 {
		return nil
	}
	p := list[0]
	return &p
}

// photoFileName is the file of a size query value: "" and "full" are the
// full image, "thumb" the thumbnail; anything else is no file.
func photoFileName(size string) string {
	switch size {
	case "", "full":
		return antennaclaim.PhotoFullName
	case "thumb":
		return antennaclaim.PhotoThumbName
	}
	return ""
}

// openStoredPhoto opens a stored photo file. id must be a valid photo id and
// name one of the two constants: no part of the path comes from the request
// unchecked, and a symlink or anything else that is not a regular file is
// refused.
func (p *photoService) openStoredPhoto(id, name string) (*os.File, int64, error) {
	if p.root == "" || !antennaclaim.ValidPhotoID(id) || (name != antennaclaim.PhotoFullName && name != antennaclaim.PhotoThumbName) {
		return nil, 0, os.ErrNotExist
	}
	path := filepath.Join(p.root, id, name)
	info, err := os.Lstat(path)
	if err != nil {
		return nil, 0, err
	}
	if !info.Mode().IsRegular() {
		return nil, 0, os.ErrNotExist
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, 0, err
	}
	return f, info.Size(), nil
}

// servePhotoFile writes an open photo file with the given Cache-Control.
func servePhotoFile(w http.ResponseWriter, r *http.Request, f *os.File, size int64, etag, cacheControl string) {
	defer f.Close()
	h := w.Header()
	h.Set("Content-Type", "image/jpeg")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", cacheControl)
	h.Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Length", strconv.FormatInt(size, 10))
	w.WriteHeader(http.StatusOK)
	io.Copy(w, io.LimitReader(f, size))
}

// writePhotoInbox writes a re-encoded photo as inbox/<id>/{full,thumb}.jpg:
// into a temp directory first, each file synced, then renamed into place, so
// the ingestor never sees a partial entry. It is the server's only write
// under antennaclaim.PhotoDir, and it writes nowhere else.
func writePhotoInbox(root, id string, out photoOutput) error {
	if root == "" || !antennaclaim.ValidPhotoID(id) {
		return channelregistry.ErrInvalidID
	}
	inbox := filepath.Join(root, antennaclaim.PhotoInboxName)
	if err := os.MkdirAll(inbox, 0o700); err != nil {
		return err
	}
	tmp := filepath.Join(inbox, ".tmp-"+id)
	if err := os.Mkdir(tmp, 0o700); err != nil {
		return err
	}
	for _, f := range []struct {
		name string
		data []byte
	}{{antennaclaim.PhotoFullName, out.full}, {antennaclaim.PhotoThumbName, out.thumb}} {
		if err := writeSyncedFile(filepath.Join(tmp, f.name), f.data); err != nil {
			os.RemoveAll(tmp)
			return err
		}
	}
	if err := os.Rename(tmp, filepath.Join(inbox, id)); err != nil {
		os.RemoveAll(tmp)
		return err
	}
	syncDirBestEffort(inbox)
	return nil
}

// removePhotoInbox removes an inbox entry the server wrote but could not
// queue.
func removePhotoInbox(root, id string) {
	if root != "" && antennaclaim.ValidPhotoID(id) {
		os.RemoveAll(filepath.Join(root, antennaclaim.PhotoInboxName, id))
	}
}

func writeSyncedFile(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

func syncDirBestEffort(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	d.Sync()
	d.Close()
}

// photoUploadable reports whether an owner may add a photo to claim row now
// (antennaclaim.PhotoUploadSQL): it sets details and is proven, or approved
// with its details in force, and was proven within the upload window.
func photoUploadable(row claimRow, now time.Time, window time.Duration) bool {
	live := row.DetailsOp == antennaclaim.PartSet &&
		(row.Status == antennaclaim.StatusProven || (row.Status == antennaclaim.StatusApproved && row.DetailsInForce))
	return live && row.ProvenAt != nil && *row.ProvenAt >= now.Add(-window).UnixMilli()
}

// ── Owner routes ──────────────────────────────────────────────────────────

var errPhotoClaimClosed = errors.New("a photo can be added only to a proven or approved claim that sets station details, within the upload window after its proof")

// POST /api/antenna-claims/requests/{requestId}/photo — the body is the
// image itself, image/jpeg or image/png.
func (s *Server) handleStationPhotoUpload(w http.ResponseWriter, r *http.Request) {
	c := s.antennaClaims()
	p := &c.photos
	noStore(w)
	if !p.enabled {
		writeError(w, http.StatusForbidden, "station photos are disabled")
		return
	}
	id := mux.Vars(r)["requestId"]
	if !channelregistry.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid request id")
		return
	}
	declared, ok := p.uploadHeaders(w, r)
	if !ok {
		return
	}
	row, ok, err := s.visibleClaim(r.Context(), id)
	if err != nil {
		log.Printf("[antenna-claims] photo upload %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the claim")
		return
	}
	if !ok {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	if !photoUploadable(row, c.now(), p.limits.UploadWindow) {
		writeError(w, http.StatusConflict, errPhotoClaimClosed.Error())
		return
	}
	s.uploadStationPhoto(w, r, antennaclaim.Command{ClaimID: row.ID}, declared)
}

// uploadHeaders checks what can be checked before the body is read: the
// declared type (image/jpeg or image/png, which it returns) and a declared
// length over the cap.
func (p *photoService) uploadHeaders(w http.ResponseWriter, r *http.Request) (string, bool) {
	declared, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if declared != photoFormatJPEG && declared != photoFormatPNG {
		writeError(w, http.StatusUnsupportedMediaType, errPhotoFormat.Error())
		return "", false
	}
	if r.ContentLength > p.limits.MaxUploadBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "the photo is too large to upload")
		return "", false
	}
	return declared, true
}

// uploadStationPhoto is the tail both upload routes share once they know
// the claim: the per-IP budget, a decode slot, then acceptStationPhoto.
// target carries the claim id and, for an owner (#1145), the account and
// its session generation, and (#1304 M2) "make primary when approved".
func (s *Server) uploadStationPhoto(w http.ResponseWriter, r *http.Request, target antennaclaim.Command, declared string) {
	p := &s.antennaClaims().photos
	if ok, wait := p.perIP.allow(r); !ok {
		writeRateLimited(w, wait)
		return
	}
	select {
	case p.slots <- struct{}{}:
		defer func() { <-p.slots }()
	default:
		p.perIP.refund(r)
		setRetryAfter(w, photoBusyRetry)
		writeError(w, http.StatusServiceUnavailable, "photo processing is busy, please try again shortly")
		return
	}
	status, msg, resp, decoded := s.acceptStationPhoto(w, r, target, declared)
	if status != http.StatusAccepted {
		if !decoded {
			p.perIP.refund(r)
		}
		if msg != "" {
			writeError(w, status, msg)
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(resp)
}

// acceptStationPhoto reads, checks, re-encodes, stores and queues one
// upload inside a decode slot. It returns the status to answer, for a
// refusal the message ("" when the response was already written), and
// whether the decode ran.
func (s *Server) acceptStationPhoto(w http.ResponseWriter, r *http.Request, target antennaclaim.Command, declared string) (status int, msg string, resp StationPhotoUploadResponse, decoded bool) {
	c := s.antennaClaims()
	p := &c.photos
	var none StationPhotoUploadResponse
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, p.limits.MaxUploadBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return http.StatusRequestEntityTooLarge, "the photo is too large to upload", none, false
		}
		return http.StatusBadRequest, "could not read the photo", none, false
	}
	if sniffPhoto(body) != declared {
		return http.StatusUnsupportedMediaType, errPhotoFormat.Error(), none, false
	}
	probe, err := probePhoto(body, declared, p.limits.MaxPixels)
	if err != nil {
		return photoErrorStatus(err), err.Error(), none, false
	}
	out, err := reencodePhoto(body, probe)
	body = nil
	if err != nil {
		return photoErrorStatus(err), err.Error(), none, true
	}
	photoID := channelregistry.NewID()
	if err := writePhotoInbox(p.root, photoID, out); err != nil {
		log.Printf("[antenna-claims] writing photo %s failed: %s", capTag(photoID), capErr(err, photoID))
		return http.StatusInternalServerError, "could not store the photo", none, true
	}
	files := antennaclaim.PhotoFiles{FullSHA256: sha256Hex(out.full), ThumbSHA256: sha256Hex(out.thumb),
		FullBytes: len(out.full), ThumbBytes: len(out.thumb), Width: out.width, Height: out.height,
		ThumbWidth: out.thumbWidth, ThumbHeight: out.thumbH}
	cmd := antennaclaim.Command{RequestID: photoID, Op: antennaclaim.OpPhotoSubmit, PhotoID: photoID,
		ClaimID: target.ClaimID, AccountID: target.AccountID, AccountGen: target.AccountGen, PrimaryOnApprove: target.PrimaryOnApprove,
		Photo: &files, CreatedAt: c.now().UnixMilli()}
	if !c.enqueue(w, cmd) {
		removePhotoInbox(p.root, photoID)
		return http.StatusServiceUnavailable, "", none, true
	}
	return http.StatusAccepted, "", StationPhotoUploadResponse{PhotoID: photoID, Status: antennaclaim.RequestQueued, Width: out.width, Height: out.height}, true
}

// photoErrorStatus maps an image refusal to its HTTP status.
func photoErrorStatus(err error) int {
	switch {
	case errors.Is(err, errPhotoFormat):
		return http.StatusUnsupportedMediaType
	case errors.Is(err, errPhotoTooLarge), errors.Is(err, errPhotoJPEGHeavy):
		return http.StatusRequestEntityTooLarge
	case errors.Is(err, errPhotoDetailed):
		return http.StatusUnprocessableEntity
	}
	return http.StatusBadRequest
}

// photoRow is a stored photo as the status and admin routes read it.
type photoRow struct {
	AdminClaimPhoto
	detailsInForce bool
}

// photoSelect reads a stored photo. Primary (#1304 M2) is one indexed
// lookup per row of the node's first approved photo, over at most
// MaxPhotoMaxApprovedPerNode rows of the (pubkey, status) index.
var photoSelect = `SELECT p.photo_id, p.request_id, p.pubkey, p.status, p.bytes, p.width, p.height, p.created_at, p.reviewed_at,
	COALESCE(n.name, ''), COALESCE(n.role, ''), c.status, c.details_op = 'set' AND c.status = 'approved' AND c.details_in_force = 1,
	p.position, p.auto_approved, p.status = 'approved' AND p.photo_id = (SELECT q.photo_id FROM node_claim_photos q
		WHERE q.pubkey = p.pubkey AND q.status = 'approved' ORDER BY ` + antennaclaim.PhotoOrderSQL("q") + ` LIMIT 1)
	FROM node_claim_photos p JOIN node_antenna_claims c ON c.request_id = p.request_id
	LEFT JOIN nodes n ON n.public_key = p.pubkey`

func scanPhoto(sc interface{ Scan(...interface{}) error }) (photoRow, error) {
	var r photoRow
	var reviewed sql.NullInt64
	err := sc.Scan(&r.ID, &r.ClaimID, &r.PubKey, &r.Status, &r.Bytes, &r.Width, &r.Height, &r.CreatedAt, &reviewed,
		&r.Name, &r.Role, &r.ClaimStatus, &r.Servable, &r.Position, &r.AutoApproved, &r.Primary)
	r.ReviewedAt = claimInt(reviewed)
	return r, err
}

// loadPhoto loads photo id: found is false when it is unknown, hidden is
// true when its node is hidden.
func (s *Server) loadPhoto(ctx context.Context, id string) (row photoRow, found, hidden bool, err error) {
	c := s.antennaClaims()
	if c.db == nil {
		return photoRow{}, false, false, nil
	}
	row, err = scanPhoto(c.db.QueryRowContext(ctx, photoSelect+` WHERE p.photo_id = ?`, id))
	if err == sql.ErrNoRows || isMissingPhotoTable(err) {
		return row, false, false, nil
	}
	if err != nil {
		return row, false, false, err
	}
	hidden, err = s.isIdentityHidden(ctx, row.PubKey)
	return row, err == nil, hidden, err
}

// visiblePhoto loads photo id unless it is unknown or its node is hidden.
func (s *Server) visiblePhoto(ctx context.Context, id string) (photoRow, bool, error) {
	row, found, hidden, err := s.loadPhoto(ctx, id)
	return row, found && !hidden, err
}

// GET /api/antenna-claims/photos/{photoId}: the owner's upload status. The
// random photo id is the capability, as the request id is for a claim.
func (s *Server) handleStationPhotoStatus(w http.ResponseWriter, r *http.Request) {
	c := s.antennaClaims()
	noStore(w)
	id := mux.Vars(r)["photoId"]
	if !antennaclaim.ValidPhotoID(id) {
		writeError(w, http.StatusBadRequest, "invalid photo id")
		return
	}
	row, ok, err := s.visiblePhoto(r.Context(), id)
	if err != nil {
		log.Printf("[antenna-claims] photo status %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the photo status")
		return
	}
	if ok {
		writeJSON(w, StationPhotoStatusResponse{Status: row.Status})
		return
	}
	if row.ID != "" || c.queue == nil {
		writeError(w, http.StatusNotFound, "Not found") // hidden: like unknown
		return
	}
	var res antennaclaim.Result
	queued, err := c.queue.LookupValue(id, &res)
	switch {
	case errors.Is(err, channelregistry.ErrUnknownRequest):
		writeError(w, http.StatusNotFound, "Not found")
	case err != nil:
		log.Printf("[antenna-claims] photo lookup %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the photo status")
	case queued:
		writeJSON(w, StationPhotoStatusResponse{Status: antennaclaim.RequestQueued})
	case res.Status == antennaclaim.RequestError:
		writeJSON(w, StationPhotoStatusResponse{Status: res.Status, Error: res.Error})
	default:
		// Accepted once, gone now (rejected, or removed: an approved photo at the
		// cap, an expired pending one, or with its claim): never say which.
		writeError(w, http.StatusNotFound, "Not found")
	}
}

// GET /api/nodes/{pubkey}/photo/{photoId}.jpg?size=thumb|full — PUBLIC.
// Only an approved photo of approved, in-force, non-stale station details of
// a visible node, while photos are on; every other case answers exactly the
// 404 of an unknown node.
func (s *Server) handleStationPhotoPublic(w http.ResponseWriter, r *http.Request) {
	notFound := func() { writeError(w, http.StatusNotFound, "Not found") }
	c := s.antennaClaims()
	pk := strings.ToLower(mux.Vars(r)["pubkey"])
	id, ok := strings.CutSuffix(mux.Vars(r)["file"], ".jpg")
	name := photoFileName(r.URL.Query().Get("size"))
	if !c.photos.enabled || !ok || name == "" || !antennaclaim.ValidPubKey(pk) || !antennaclaim.ValidPhotoID(id) {
		notFound()
		return
	}
	end, ok := s.resolveTerrainEnd(r.Context(), terrainRef{pubkey: pk})
	if !ok {
		notFound()
		return
	}
	found, cache := false, photoCacheControl
	for _, ph := range c.nodePhotos(r.Context(), pk, end.pt) {
		if ph.ID == id {
			found = true
			if ph.AutoApproved {
				cache = photoAutoCacheControl
			}
		}
	}
	if !found {
		notFound()
		return
	}
	f, size, err := c.photos.openStoredPhoto(id, name)
	if err != nil {
		notFound()
		return
	}
	servePhotoFile(w, r, f, size, `"`+id+"-"+strings.TrimSuffix(name, ".jpg")+`"`, cache)
}

// ── Admin routes ──────────────────────────────────────────────────────────

// GET /api/admin/antenna-claims/photos?status=pending|approved&auto=1 —
// auto=1 (#1304 M4) lists only the auto-approved photos, newest approval
// first: the "Recently auto-approved" list.
func (s *Server) handleAdminStationPhotos(w http.ResponseWriter, r *http.Request) {
	c := s.antennaClaims()
	noStore(w)
	status := r.URL.Query().Get("status")
	if status != "" && status != antennaclaim.PhotoPending && status != antennaclaim.PhotoApproved {
		writeError(w, http.StatusBadRequest, "status must be pending or approved")
		return
	}
	auto := r.URL.Query().Get("auto")
	if auto != "" && auto != "1" {
		writeError(w, http.StatusBadRequest, "auto must be 1")
		return
	}
	resp := AdminClaimPhotoListResponse{Photos: []AdminClaimPhoto{}, Enabled: c.photos.enabled}
	if c.db == nil {
		writeJSON(w, resp)
		return
	}
	q, args := photoSelect+` WHERE 1`, []interface{}{}
	if status != "" {
		q += ` AND p.status = ?`
		args = append(args, status)
	}
	order := ` ORDER BY p.created_at DESC, p.photo_id LIMIT ?`
	if auto != "" {
		q += ` AND p.auto_approved = 1`
		order = ` ORDER BY p.reviewed_at DESC, p.photo_id LIMIT ?`
	}
	q += order
	args = append(args, maxAdminPhotosListed)
	rows, err := c.db.QueryContext(r.Context(), q, args...)
	if isMissingPhotoTable(err) {
		writeJSON(w, resp)
		return
	}
	if err != nil {
		log.Printf("[antenna-claims] admin photo list failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not list photos")
		return
	}
	defer rows.Close()
	var list []AdminClaimPhoto
	var keys []string
	for rows.Next() {
		row, err := scanPhoto(rows)
		if err != nil {
			log.Printf("[antenna-claims] admin photo list failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not list photos")
			return
		}
		list = append(list, row.AdminClaimPhoto)
		keys = append(keys, row.PubKey)
	}
	if err := rows.Err(); err != nil {
		log.Printf("[antenna-claims] admin photo list failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not list photos")
		return
	}
	// A hidden node's photos are not listed (#743), failing closed.
	names, err := s.hiddenIdentityNames(r.Context(), keys)
	if err != nil {
		log.Printf("[antenna-claims] admin photo visibility lookup failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not list photos")
		return
	}
	for _, a := range list {
		if !identityHidden(s.cfg, a.PubKey, append(names[strings.ToLower(a.PubKey)], a.Name)...) {
			resp.Photos = append(resp.Photos, a)
		}
	}
	writeJSON(w, resp)
}

// GET /api/admin/antenna-claims/photos/{photoId}?size=thumb|full — the
// image itself, pending or approved, for review, also of a hidden node. The
// admin page fetches it with the key as a blob: the key is never in a URL.
func (s *Server) handleAdminStationPhotoImage(w http.ResponseWriter, r *http.Request) {
	c := s.antennaClaims()
	noStore(w)
	id := mux.Vars(r)["photoId"]
	name := photoFileName(r.URL.Query().Get("size"))
	if !antennaclaim.ValidPhotoID(id) || name == "" {
		writeError(w, http.StatusNotFound, "photo not found")
		return
	}
	_, found, _, err := s.loadPhoto(r.Context(), id)
	if err != nil {
		log.Printf("[antenna-claims] admin photo %s failed: %s", capTag(id), capErr(err, id))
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
	servePhotoFile(w, r, f, size, `"`+id+"-"+strings.TrimSuffix(name, ".jpg")+`"`, "no-store")
}

// POST /api/admin/antenna-claims/photos/{photoId}/approve|reject. Approve
// needs a pending photo of a claim whose details are approved and in force,
// and photos on, of a visible node; reject takes a pending or approved
// photo down, always, also while photos are off or its node is hidden. The
// ingestor checks again and is the source of truth.
func (s *Server) handleAdminStationPhotoDecision(op string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c := s.antennaClaims()
		noStore(w)
		id := mux.Vars(r)["photoId"]
		if !antennaclaim.ValidPhotoID(id) {
			writeError(w, http.StatusBadRequest, "invalid photo id")
			return
		}
		row, found, hidden, err := s.loadPhoto(r.Context(), id)
		if err != nil {
			log.Printf("[antenna-claims] photo %s failed: %s", capTag(id), capErr(err, id))
			writeError(w, http.StatusInternalServerError, "could not read the photo")
			return
		}
		if !found || (hidden && op == antennaclaim.OpPhotoApprove) {
			writeError(w, http.StatusNotFound, "photo not found")
			return
		}
		if op == antennaclaim.OpPhotoApprove {
			switch {
			case !c.photos.enabled:
				writeError(w, http.StatusForbidden, "station photos are disabled")
				return
			case row.Status != antennaclaim.PhotoPending:
				writeError(w, http.StatusConflict, "photo is "+row.Status)
				return
			case !row.Servable:
				writeError(w, http.StatusConflict, "approve the claim before its photo: a photo is shown only with approved station details")
				return
			}
		}
		cmd := antennaclaim.Command{RequestID: channelregistry.NewID(), Op: op, PhotoID: id, CreatedAt: c.now().UnixMilli()}
		if !c.enqueue(w, cmd) {
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		json.NewEncoder(w).Encode(AntennaClaimAcceptedResponse{RequestID: cmd.RequestID})
	}
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
