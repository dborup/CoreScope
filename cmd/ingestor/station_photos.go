package main

// Station photos (#1017 M5) — the writer side.
//
// The read-only server re-encodes an upload and writes the two JPEG files
// to antennaclaim.PhotoDir/inbox/<photoId>/, then queues OpPhotoSubmit: for
// a claim's request id within the upload window, or (#1145) for a signed-in
// owner's verified link with no window. This
// file owns everything after that: it re-checks the claim, the files and the
// caps, moves the directory to PhotoDir/<photoId>/ and inserts the row; it
// applies the administrator's decisions; and it deletes rows and files.
//
// A photo is not approved automatically: OpPhotoSubmit inserts 'pending',
// whatever autoApproveProven and autoApproveDetails say, and OpPhotoApprove
// moves it on. The one exception is antennaClaims.photos.autoApproveVerified
// (#1304 M4, off by default): see autoApprovable.
//
// Several photos per node (#1304 M1): an upload adds a pending photo and
// never replaces one, up to maxPendingPerNode per node. Approving places
// the photo in the node's order (node_claim_photos.position): last, or
// first with "make primary when approved". The first is the primary
// photo, and eviction at maxApprovedPerNode never takes it.
//
// Files are deleted after the transaction that deleted their rows commits.
// A crash in between leaves a directory without a row; the sweep at every
// prune removes those, rows whose files are gone, rows whose claim is no
// longer live, pending photos that waited longer than the upload window,
// and inbox entries older than antennaclaim.PhotoInboxTTL.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"image/jpeg"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// photoPolicy is the operator's photo switch and caps, resolved once.
type photoPolicy struct {
	on     bool
	limits antennaclaim.PhotoLimits
	// #1304 M4: autoApprove is antennaClaims.photos.autoApproveVerified
	// with photos on. guards come from the rest of the ingestor config
	// (newIngestorAntennaClaimRunner); while they are not wired nothing is
	// auto-approved.
	autoApprove bool
	guards      *photoGuards
}

// photoGuards are the auto-approval checks configured outside
// antennaClaims (#1304 M4, F16 and Q9). They fail closed: a nil
// *photoGuards or a nil blacklisted keeps every upload pending.
type photoGuards struct {
	blacklisted func(pubkey string) bool // nodeBlacklist
	probation   time.Duration            // accounts.probationHours; 0 is off
}

// photoRefusal is a photo command refused for a reason the owner or the
// administrator can act on; its text is returned verbatim.
type photoRefusal string

func (e photoRefusal) Error() string { return string(e) }

func isPhotoRefusal(err error) bool {
	var r photoRefusal
	return errors.As(err, &r)
}

// User-facing photo outcomes.
var (
	errPhotosDisabled  = photoRefusal("station photos are disabled")
	errPhotoClaim      = photoRefusal("a photo can be added only to a proven or approved claim that sets station details, within the upload window after its proof")
	errPhotoOwner      = photoRefusal("a photo can be added only by a verified owner of the node, to the station details in force")
	errPhotoOwnerHeld  = photoRefusal(antennaclaim.OwnerPhotoHeldRefusal)
	errPhotoNotServed  = photoRefusal("approve the claim before its photo: a photo is shown only with approved station details")
	errPhotoFiles      = photoRefusal("the photo could not be verified")
	errPhotosPending   = photoRefusal("too many photos are waiting for review, please try again later")
	errPhotoStoreFull  = photoRefusal("photo storage is full")
	errPhotoNotFound   = photoRefusal("photo not found")
	errPhotoNotPending = photoRefusal("photo is not waiting for review")
	// #1304 M2: the owner and administrator photo ops.
	errPhotoOwnerManage = photoRefusal("only a verified owner of the node can change its photos")
	errPhotoOrderSet    = photoRefusal("the order must name each approved photo of the node exactly once")
	errNoPendingPhotos  = photoRefusal("no photo of this node waits for review")
)

// errPhotosPendingNode (#1304 Q4) refuses an upload at the per-node pending
// cap, naming the cap; nothing is replaced.
func errPhotosPendingNode(n int) photoRefusal {
	return photoRefusal(fmt.Sprintf("this node already has %d photos waiting for review: wait for the review, or remove one, before adding another", n))
}

// photoRoot is the photo store next to the database.
func (s *Store) photoRoot() string { return antennaclaim.PhotoDir(s.path) }

// photoInbox is the inbox entry of a photo id (already validated).
func (s *Store) photoInbox(id string) string {
	return filepath.Join(s.photoRoot(), antennaclaim.PhotoInboxName, id)
}

// photoStored is the stored directory of a photo id (already validated).
func (s *Store) photoStored(id string) string { return filepath.Join(s.photoRoot(), id) }

// unlinkPhotos removes the stored directories of photos whose rows a
// committed transaction deleted. An error is logged: the sweep removes what
// is left.
func (s *Store) unlinkPhotos(ids []string) {
	for _, id := range ids {
		if !antennaclaim.ValidPhotoID(id) {
			continue
		}
		if err := os.RemoveAll(s.photoStored(id)); err != nil {
			log.Printf("[antenna-claims] removing photo %s failed (the sweep retries): %v", id, err)
		}
	}
}

// deletePhotos deletes the photo rows matching where (args bound in order)
// inside tx and returns their ids, to be unlinked after the commit.
func deletePhotos(ctx context.Context, tx *sql.Tx, where string, args ...interface{}) ([]string, error) {
	rows, err := tx.QueryContext(ctx, `DELETE FROM node_claim_photos WHERE `+where+` RETURNING photo_id`, args...)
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

// verifyPhotoFiles re-reads the inbox files of photo id and checks them
// against what the server announced: sizes, hashes, a JPEG header and the
// dimensions. The server is trusted no more than the queue file is.
func (s *Store) verifyPhotoFiles(id string, f antennaclaim.PhotoFiles) error {
	dir := s.photoInbox(id)
	for _, want := range []struct {
		name          string
		size          int
		sum           string
		width, height int
	}{
		{antennaclaim.PhotoFullName, f.FullBytes, f.FullSHA256, f.Width, f.Height},
		{antennaclaim.PhotoThumbName, f.ThumbBytes, f.ThumbSHA256, f.ThumbWidth, f.ThumbHeight},
	} {
		b, err := readBounded(filepath.Join(dir, want.name), antennaclaim.MaxPhotoStoredBytes)
		if err != nil || len(b) != want.size {
			return errPhotoFiles
		}
		sum := sha256.Sum256(b)
		if hex.EncodeToString(sum[:]) != want.sum {
			return errPhotoFiles
		}
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(b))
		if err != nil || cfg.Width != want.width || cfg.Height != want.height {
			return errPhotoFiles
		}
	}
	return nil
}

// readBounded reads at most limit bytes of a regular file; a larger file,
// a directory or a symlink is an error.
func readBounded(path string, limit int) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > int64(limit) {
		return nil, errPhotoFiles
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, int64(limit)+1))
}

// submitPhoto applies OpPhotoSubmit: the photo becomes one more pending
// photo of its claim's node (#1304 M1: nothing is replaced). A replayed
// command reports the stored status. Any refusal removes the inbox entry.
func (s *Store) submitPhoto(ctx context.Context, cmd antennaclaim.Command, p photoPolicy, nowMs int64) (string, error) {
	var status string
	err := s.db.QueryRowContext(ctx, `SELECT status FROM node_claim_photos WHERE photo_id = ?`, cmd.PhotoID).Scan(&status)
	if err == nil {
		return status, nil
	}
	if err != sql.ErrNoRows {
		return "", err
	}
	status, err = s.insertPhoto(ctx, cmd, p, nowMs)
	if err != nil {
		if rmErr := os.RemoveAll(s.photoInbox(cmd.PhotoID)); rmErr != nil {
			log.Printf("[antenna-claims] removing refused inbox photo %s failed: %v", cmd.PhotoID, rmErr)
		}
		return "", err
	}
	return status, nil
}

// ownerDetailsHeld says whether a refused owner upload was refused because
// a claim of the claim's node that sets or clears details waits for the
// administrator (review PR#1148 G1; owner decisions 2026-12-04, any
// owner's link edit, and 2026-12-05, an advert claim too): only to word
// the refusal; PhotoOwnerUploadSQL has already decided.
func ownerDetailsHeld(ctx context.Context, tx *sql.Tx, claimID string) bool {
	var pk string
	if tx.QueryRowContext(ctx, `SELECT pubkey FROM node_antenna_claims WHERE request_id = ?`, claimID).Scan(&pk) != nil {
		return false
	}
	var held bool
	return tx.QueryRowContext(ctx, antennaclaim.OwnerDetailsHeldSQL, pk).Scan(&held) == nil && held
}

// insertPhoto checks the claim, the files and the caps inside one
// transaction and inserts the pending row: the node's own pending photos
// (maxPendingPerNode), all pending photos (maxPending) and all stored bytes
// (maxStoreMiB) each count every row, the node's own included.
func (s *Store) insertPhoto(ctx context.Context, cmd antennaclaim.Command, p photoPolicy, nowMs int64) (string, error) {
	if !p.on {
		return "", errPhotosDisabled
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	// An anonymous upload holds the claim's request id and has the upload
	// window; a signed-in owner's (#1145) has their verified link and none.
	cond, args, refusal := antennaclaim.PhotoUploadSQL, []interface{}{cmd.ClaimID, nowMs - p.limits.UploadWindow.Milliseconds()}, errPhotoClaim
	if cmd.AccountID != "" {
		cond, args, refusal = antennaclaim.PhotoOwnerUploadSQL, []interface{}{cmd.ClaimID, cmd.AccountID, cmd.AccountGen}, errPhotoOwner
	}
	var pubkey string
	err = tx.QueryRowContext(ctx, `SELECT pubkey FROM node_antenna_claims WHERE request_id = ? AND `+cond, args...).Scan(&pubkey)
	if err == sql.ErrNoRows {
		if cmd.AccountID != "" && ownerDetailsHeld(ctx, tx, cmd.ClaimID) {
			return "", errPhotoOwnerHeld
		}
		return "", refusal
	}
	if err != nil {
		return "", err
	}
	f := *cmd.Photo
	if err := s.verifyPhotoFiles(cmd.PhotoID, f); err != nil {
		return "", err
	}
	// One pass over the photo table, which the caps bound (≤ maxPending
	// pending rows plus ≤ maxApprovedPerNode approved rows per node).
	var nodePending, allPending, allBytes int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(SUM(status = 'pending' AND pubkey = ?), 0),
		COALESCE(SUM(status = 'pending'), 0), COALESCE(SUM(bytes), 0) FROM node_claim_photos`,
		pubkey).Scan(&nodePending, &allPending, &allBytes); err != nil {
		return "", err
	}
	size := int64(f.FullBytes + f.ThumbBytes)
	if nodePending >= int64(p.limits.MaxPendingPerNode) {
		return "", errPhotosPendingNode(p.limits.MaxPendingPerNode)
	}
	if allPending >= int64(p.limits.MaxPending) {
		return "", errPhotosPending
	}
	if allBytes+size > p.limits.MaxStoreBytes {
		return "", errPhotoStoreFull
	}
	created := cmd.CreatedAt
	if created <= 0 {
		created = nowMs
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO node_claim_photos
		(photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, primary_on_approve)
		VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
		cmd.PhotoID, cmd.ClaimID, pubkey, f.FullSHA256, f.ThumbSHA256, size, f.Width, f.Height, created, cmd.PrimaryOnApprove); err != nil {
		return "", err
	}
	status, dropped := antennaclaim.PhotoPending, []string(nil)
	if p.autoApprove && cmd.AccountID != "" {
		ok, err := autoApprovable(ctx, tx, cmd, pubkey, p, nowMs)
		if err != nil {
			return "", err
		}
		if ok {
			if dropped, err = autoApprove(ctx, tx, cmd, pubkey, p.limits.MaxApprovedPerNode, nowMs); err != nil {
				return "", err
			}
			status = antennaclaim.PhotoApproved
		}
	}
	// Move, then commit: a crash in between leaves a directory without a
	// row, which the sweep removes.
	stored := s.photoStored(cmd.PhotoID)
	if err := os.Rename(s.photoInbox(cmd.PhotoID), stored); err != nil {
		return "", err
	}
	syncPhotoDir(s.photoRoot())
	if err := tx.Commit(); err != nil {
		os.RemoveAll(stored)
		return "", err
	}
	s.unlinkPhotos(dropped)
	return status, nil
}

// autoApprovable decides, inside the upload's transaction, whether an
// owner's upload of node pubkey is approved without an administrator
// (#1304 M4). The caller has checked the switch and the account route;
// PhotoOwnerUploadSQL has checked the active verified link at the session
// generation and the servable claim. It is true only when, besides:
//   - neither the node nor any companion of the account is in
//     nodeBlacklist (F16; at most account.HardMaxIdentities rows);
//   - the link is not on probation and has no open objection (Q9,
//     mustReview, as for the owner's station edits);
//   - fewer than maxApprovedPerNode photos of the node were auto-approved
//     in the last antennaclaim.PhotoAutoApproveWindow (Q9), by the
//     ingestor's own record, which keeps approvals whose photos are gone.
//
// Guards that are not wired (p.guards or its blacklist nil) fail closed:
// false. Every query is indexed and reads a handful of rows.
func autoApprovable(ctx context.Context, tx *sql.Tx, cmd antennaclaim.Command, pubkey string, p photoPolicy, nowMs int64) (bool, error) {
	g := p.guards
	if g == nil || g.blacklisted == nil {
		return false, nil
	}
	blacklisted := g.blacklisted
	if blacklisted(pubkey) {
		return false, nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT pubkey FROM account_identities WHERE account_id = ? LIMIT ?`, cmd.AccountID, account.HardMaxIdentities)
	if err != nil {
		return false, err
	}
	var companions []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			rows.Close()
			return false, err
		}
		companions = append(companions, k)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return false, err
	}
	for _, k := range companions {
		if blacklisted(k) {
			return false, nil
		}
	}
	link, err := photoOwnerLink(ctx, tx, antennaclaim.Command{AccountID: cmd.AccountID, AccountGen: cmd.AccountGen, PubKey: pubkey})
	if err == errPhotoOwnerManage {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if review, err := mustReview(ctx, tx, link, g.probation, nowMs); err != nil || review {
		return false, err
	}
	var recent int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM node_claim_photo_auto_approvals WHERE pubkey = ? AND approved_at > ?`,
		pubkey, nowMs-antennaclaim.PhotoAutoApproveWindow.Milliseconds()).Scan(&recent); err != nil {
		return false, err
	}
	return recent < p.limits.MaxApprovedPerNode, nil
}

// autoApprove approves the just-inserted pending photo of cmd inside tx as
// an administrator's approval would (placeApproved: last in the order, or
// first with "make primary when approved", evicting at maxApproved), marks
// it auto_approved and records the approval for the 24 h cap. It returns
// the evicted ids, to be unlinked after the commit.
func autoApprove(ctx context.Context, tx *sql.Tx, cmd antennaclaim.Command, pubkey string, maxApproved int, nowMs int64) ([]string, error) {
	dropped, err := placeApproved(ctx, tx, cmd.PhotoID, pubkey, cmd.PrimaryOnApprove, maxApproved, nowMs)
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE node_claim_photos SET auto_approved = 1 WHERE photo_id = ?`, cmd.PhotoID); err != nil {
		return nil, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO node_claim_photo_auto_approvals (photo_id, pubkey, approved_at) VALUES (?, ?, ?)`,
		cmd.PhotoID, pubkey, nowMs)
	return dropped, err
}

// pruneAutoApprovals deletes the auto-approval records older than the
// cap's window: they no longer count.
func (s *Store) pruneAutoApprovals(ctx context.Context, now time.Time) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM node_claim_photo_auto_approvals WHERE approved_at <= ?`,
		now.Add(-antennaclaim.PhotoAutoApproveWindow).UnixMilli())
	return err
}

// approvePhoto applies OpPhotoApprove. Only a pending photo of a claim whose
// details are approved and in force can be approved. It goes last in the
// node's order, or first when it was sent with "make primary when
// approved" (#1304 M1). When the node already has MaxApprovedPerNode
// approved photos, the oldest that is not the primary is deleted in the
// same transaction (owner Q3); only with a single slot does the primary
// itself make way.
func (s *Store) approvePhoto(ctx context.Context, id string, p photoPolicy, nowMs int64) (string, error) {
	if !p.on {
		return "", errPhotosDisabled
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var status, pubkey string
	var servable, makePrimary bool
	err = tx.QueryRowContext(ctx, `SELECT p.status, p.pubkey, COALESCE((SELECT 1 FROM node_antenna_claims
		WHERE request_id = p.request_id AND `+antennaclaim.PhotoServableSQL+`), 0), p.primary_on_approve
		FROM node_claim_photos p WHERE p.photo_id = ?`, id).Scan(&status, &pubkey, &servable, &makePrimary)
	if err == sql.ErrNoRows {
		return "", errPhotoNotFound
	}
	if err != nil {
		return "", err
	}
	if status == antennaclaim.PhotoApproved {
		return status, nil
	}
	if !servable {
		return "", errPhotoNotServed
	}
	dropped, err := placeApproved(ctx, tx, id, pubkey, makePrimary, p.limits.MaxApprovedPerNode, nowMs)
	if err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	s.unlinkPhotos(dropped)
	return antennaclaim.PhotoApproved, nil
}

// placeApproved approves the pending photo id of node pubkey inside tx:
// it first evicts what one more approval would push over maxApproved
// (evictForApproval), then places the photo last in the node's order, or
// first when makePrimary. It returns the evicted ids, to be unlinked after
// the commit. approvePhoto and approveNodePhotos (#1304 M2) share it, so
// approving all of a node's photos places and evicts exactly as approving
// them one by one in the same order.
func placeApproved(ctx context.Context, tx *sql.Tx, id, pubkey string, makePrimary bool, maxApproved int, nowMs int64) ([]string, error) {
	dropped, err := evictForApproval(ctx, tx, pubkey, maxApproved)
	if err != nil {
		return nil, err
	}
	// Placed after the eviction, so the new photo goes last (or first)
	// among those that stay.
	place := `COALESCE((SELECT MAX(position) + 1 FROM node_claim_photos WHERE pubkey = ?1 AND status = 'approved'), 0)`
	if makePrimary {
		place = `COALESCE((SELECT MIN(position) - 1 FROM node_claim_photos WHERE pubkey = ?1 AND status = 'approved'), 0)`
	}
	if _, err := tx.ExecContext(ctx, `UPDATE node_claim_photos SET status = 'approved', reviewed_at = ?2, position = `+place+`
		WHERE photo_id = ?3 AND status = 'pending'`, pubkey, nowMs, id); err != nil {
		return nil, err
	}
	return dropped, nil
}

// evictForApproval deletes, inside tx, the approved photos of node pubkey
// that one more approval would push over maxApproved: the oldest by
// approval first, the node's primary (the first in
// antennaclaim.PhotoOrderSQL) last, so it goes only when maxApproved is 1.
// Photos approved together (one approve-all, #1304 M2) share an approval
// time; among them the earliest upload goes first, as approving them one
// by one in upload order would.
// It returns the deleted ids, to be unlinked after the commit. A node
// holds at most MaxPhotoMaxApprovedPerNode approved rows, so this reads a
// handful of rows through the (pubkey, status) index.
func evictForApproval(ctx context.Context, tx *sql.Tx, pubkey string, maxApproved int) ([]string, error) {
	var approved int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM node_claim_photos WHERE pubkey = ? AND status = 'approved'`,
		pubkey).Scan(&approved); err != nil {
		return nil, err
	}
	excess := approved - maxApproved + 1
	if excess <= 0 {
		return nil, nil
	}
	return deletePhotos(ctx, tx, `photo_id IN (SELECT photo_id FROM node_claim_photos
		WHERE pubkey = ?1 AND status = 'approved'
		ORDER BY photo_id = (SELECT photo_id FROM node_claim_photos WHERE pubkey = ?1 AND status = 'approved'
			ORDER BY `+antennaclaim.PhotoOrderSQL("")+` LIMIT 1),
			reviewed_at, created_at, photo_id
		LIMIT ?2)`, pubkey, excess)
}

// rejectPhoto applies OpPhotoReject: a pending or approved photo is
// deleted, row and files. It works with photos switched off, so an
// administrator can always take one down.
func (s *Store) rejectPhoto(ctx context.Context, id string) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	dropped, err := deletePhotos(ctx, tx, `photo_id = ?`, id)
	if err != nil {
		return "", err
	}
	if len(dropped) == 0 {
		return "", errPhotoNotFound
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	s.unlinkPhotos(dropped)
	return antennaclaim.PhotoRejected, nil
}

// sweepPhotos is the orphan sweep, run at every prune. It deletes the rows
// whose claim is no longer live (antennaclaim.PhotoLiveSQL), the pending
// photos uploaded more than pendingTTL (the upload window) ago, and the
// rows whose files are gone (a database restored without the photo
// directory), then the stored directories without a row (a crash between a
// commit and its unlink, or a pruned claim's cascade) and the inbox entries
// older than antennaclaim.PhotoInboxTTL. It removes only entries named like
// ours.
func (s *Store) sweepPhotos(ctx context.Context, now time.Time, pendingTTL time.Duration) {
	if err := s.sweepPhotoRows(ctx, now.Add(-pendingTTL).UnixMilli()); err != nil {
		log.Printf("[antenna-claims] photo sweep failed: %v", err)
		return
	}
	known := map[string]bool{}
	rows, err := s.db.QueryContext(ctx, `SELECT photo_id FROM node_claim_photos`)
	if err != nil {
		log.Printf("[antenna-claims] photo sweep failed: %v", err)
		return
	}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			known[id] = true
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		log.Printf("[antenna-claims] photo sweep failed: %v", err)
		return
	}
	root := s.photoRoot()
	entries, err := os.ReadDir(root)
	if err != nil && !os.IsNotExist(err) {
		log.Printf("[antenna-claims] photo sweep failed: %v", err)
		return
	}
	removed := 0
	for _, e := range entries {
		if e.IsDir() && antennaclaim.ValidPhotoID(e.Name()) && !known[e.Name()] {
			if os.RemoveAll(filepath.Join(root, e.Name())) == nil {
				removed++
			}
		}
	}
	inbox := filepath.Join(root, antennaclaim.PhotoInboxName)
	entries, err = os.ReadDir(inbox)
	if err != nil && !os.IsNotExist(err) {
		log.Printf("[antenna-claims] photo inbox sweep failed: %v", err)
	}
	for _, e := range entries {
		name := strings.TrimPrefix(e.Name(), photoTmpPrefix)
		if !antennaclaim.ValidPhotoID(name) {
			continue
		}
		info, err := e.Info()
		if err == nil && now.Sub(info.ModTime()) > antennaclaim.PhotoInboxTTL && os.RemoveAll(filepath.Join(inbox, e.Name())) == nil {
			removed++
		}
	}
	if removed > 0 {
		log.Printf("[antenna-claims] photo sweep removed %d orphaned file set(s)", removed)
	}
}

// photoTmpPrefix is the server's in-flight inbox directory prefix
// (cmd/server writes .tmp-<photoId> and renames it into place).
const photoTmpPrefix = ".tmp-"

// sweepPhotoRows deletes the rows of claims that are no longer live, the
// pending photos created before pendingBefore (ms) and the rows whose files
// are missing, in one transaction; their directories go in the directory
// pass that follows.
func (s *Store) sweepPhotoRows(ctx context.Context, pendingBefore int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := deletePhotos(ctx, tx, `request_id NOT IN (SELECT request_id FROM node_antenna_claims WHERE `+antennaclaim.PhotoLiveSQL+`)
		OR (status = 'pending' AND created_at < ?)`, pendingBefore); err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, `SELECT photo_id FROM node_claim_photos`)
	if err != nil {
		return err
	}
	var missing []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		if !antennaclaim.ValidPhotoID(id) || !s.photoFilesPresent(id) {
			missing = append(missing, id)
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, id := range missing {
		if _, err := tx.ExecContext(ctx, `DELETE FROM node_claim_photos WHERE photo_id = ?`, id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) photoFilesPresent(id string) bool {
	for _, name := range []string{antennaclaim.PhotoFullName, antennaclaim.PhotoThumbName} {
		info, err := os.Lstat(filepath.Join(s.photoStored(id), name))
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	return true
}

// syncPhotoDir fsyncs a directory so a rename into it survives a power
// loss; best effort, as for the queue.
func syncPhotoDir(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	d.Sync()
	d.Close()
}
