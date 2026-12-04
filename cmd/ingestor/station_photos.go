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
// A photo is never approved automatically: OpPhotoSubmit always inserts
// 'pending', whatever autoApproveProven and autoApproveDetails say, and only
// OpPhotoApprove moves it on.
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
	"image/jpeg"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// photoPolicy is the operator's photo switch and caps, resolved once.
type photoPolicy struct {
	on     bool
	limits antennaclaim.PhotoLimits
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
)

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

// submitPhoto applies OpPhotoSubmit: the photo becomes the pending photo of
// its claim's node, replacing the node's previous pending photo. A replayed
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
	status, dropped, err := s.insertPhoto(ctx, cmd, p, nowMs)
	if err != nil {
		if rmErr := os.RemoveAll(s.photoInbox(cmd.PhotoID)); rmErr != nil {
			log.Printf("[antenna-claims] removing refused inbox photo %s failed: %v", cmd.PhotoID, rmErr)
		}
		return "", err
	}
	s.unlinkPhotos(dropped)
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

func (s *Store) insertPhoto(ctx context.Context, cmd antennaclaim.Command, p photoPolicy, nowMs int64) (string, []string, error) {
	if !p.on {
		return "", nil, errPhotosDisabled
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", nil, err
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
			return "", nil, errPhotoOwnerHeld
		}
		return "", nil, refusal
	}
	if err != nil {
		return "", nil, err
	}
	f := *cmd.Photo
	if err := s.verifyPhotoFiles(cmd.PhotoID, f); err != nil {
		return "", nil, err
	}
	// The node's pending photo is replaced, so it counts against neither
	// cap.
	var otherPending, otherBytes int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(SUM(status = 'pending' AND pubkey != ?), 0),
		COALESCE(SUM(CASE WHEN status = 'pending' AND pubkey = ? THEN 0 ELSE bytes END), 0) FROM node_claim_photos`,
		pubkey, pubkey).Scan(&otherPending, &otherBytes); err != nil {
		return "", nil, err
	}
	size := int64(f.FullBytes + f.ThumbBytes)
	if otherPending >= int64(p.limits.MaxPending) {
		return "", nil, errPhotosPending
	}
	if otherBytes+size > p.limits.MaxStoreBytes {
		return "", nil, errPhotoStoreFull
	}
	dropped, err := deletePhotos(ctx, tx, `pubkey = ? AND status = 'pending'`, pubkey)
	if err != nil {
		return "", nil, err
	}
	created := cmd.CreatedAt
	if created <= 0 {
		created = nowMs
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO node_claim_photos
		(photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at)
		VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
		cmd.PhotoID, cmd.ClaimID, pubkey, f.FullSHA256, f.ThumbSHA256, size, f.Width, f.Height, created); err != nil {
		return "", nil, err
	}
	// Move, then commit: a crash in between leaves a directory without a
	// row, which the sweep removes.
	stored := s.photoStored(cmd.PhotoID)
	if err := os.Rename(s.photoInbox(cmd.PhotoID), stored); err != nil {
		return "", nil, err
	}
	syncPhotoDir(s.photoRoot())
	if err := tx.Commit(); err != nil {
		os.RemoveAll(stored)
		return "", nil, err
	}
	return antennaclaim.PhotoPending, dropped, nil
}

// approvePhoto applies OpPhotoApprove. Only a pending photo of a claim whose
// details are approved and in force can be approved. When the node already
// has MaxApprovedPerNode approved photos, the oldest is replaced: deleted in
// the same transaction.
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
	var servable bool
	err = tx.QueryRowContext(ctx, `SELECT p.status, p.pubkey, COALESCE((SELECT 1 FROM node_antenna_claims
		WHERE request_id = p.request_id AND `+antennaclaim.PhotoServableSQL+`), 0)
		FROM node_claim_photos p WHERE p.photo_id = ?`, id).Scan(&status, &pubkey, &servable)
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
	dropped, err := deletePhotos(ctx, tx, `photo_id IN (SELECT photo_id FROM node_claim_photos
		WHERE pubkey = ? AND status = 'approved' ORDER BY reviewed_at DESC, photo_id DESC LIMIT -1 OFFSET ?)`,
		pubkey, p.limits.MaxApprovedPerNode-1)
	if err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE node_claim_photos SET status = 'approved', reviewed_at = ?
		WHERE photo_id = ? AND status = 'pending'`, nowMs, id); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	s.unlinkPhotos(dropped)
	return antennaclaim.PhotoApproved, nil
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
