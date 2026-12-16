package main

// Managing a node's station photos (#1304 M2) — the writer side.
//
// The read-only server queues four claim-queue ops; this file applies them:
//   - a verified owner's photo-order, photo-primary-on-approve and
//     photo-remove. Each carries the account, its session generation and
//     the node, and is re-checked against an active verified link at that
//     generation (antennaclaim.PhotoOwnerLinkSQL): any verified co-owner
//     may, a self-reported owner may not (owner Q6). The server has
//     already refused hidden nodes; like the other claim ops this file
//     knows nothing about hidden identities (#743).
//   - the administrator's photo-approve-node (Q10): every pending photo of
//     the node in one transaction.
//
// An order change and a removal each write one row of the change log
// (node_claim_photo_changes, Q6), which the node's station history shows
// its owners. The log keeps the newest account.MaxHistoryEntries rows per
// node, and the prune drops rows older than the link history retention.
//
// The primary photo is the first in the order (antennaclaim.PhotoOrderSQL),
// so removing it, or any photo, needs no repair step.

import (
	"context"
	"database/sql"
	"strings"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// Change-log ops, as stored in node_claim_photo_changes.op.
const (
	photoChangeOrder  = "order"
	photoChangeRemove = "remove"
)

// photoOwnerLink is the link through which cmd's account, at its session
// generation, owns cmd's node as a verified owner, read inside tx;
// errPhotoOwnerManage when there is none.
func photoOwnerLink(ctx context.Context, tx *sql.Tx, cmd antennaclaim.Command) (string, error) {
	var link string
	err := tx.QueryRowContext(ctx, antennaclaim.PhotoOwnerLinkSQL, cmd.AccountID, cmd.AccountGen, cmd.PubKey).Scan(&link)
	if err == sql.ErrNoRows {
		return "", errPhotoOwnerManage
	}
	return link, err
}

// logPhotoChange writes the change-log row of cmd, an owner's order change
// or removal through link, inside tx, and trims the node's log to its
// newest account.MaxHistoryEntries rows. The row is keyed by the command's
// request id, so a command applied again after a crash logs once.
func logPhotoChange(ctx context.Context, tx *sql.Tx, cmd antennaclaim.Command, op, link string, nowMs int64) error {
	if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO node_claim_photo_changes
		(change_id, pubkey, op, account_id, link_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		cmd.RequestID, cmd.PubKey, op, cmd.AccountID, link, nowMs); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `DELETE FROM node_claim_photo_changes WHERE pubkey = ?1 AND change_id NOT IN
		(SELECT change_id FROM node_claim_photo_changes WHERE pubkey = ?1 ORDER BY created_at DESC, change_id DESC LIMIT ?2)`,
		cmd.PubKey, account.MaxHistoryEntries)
	return err
}

// prunePhotoChanges deletes the change-log rows created before cutoffMs.
func (s *Store) prunePhotoChanges(ctx context.Context, cutoffMs int64) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM node_claim_photo_changes WHERE created_at < ?`, cutoffMs)
	return err
}

// orderPhotos applies OpPhotoOrder: cmd.PhotoIDs must be exactly the
// node's approved photos (antennaclaim.PhotoOrderMatches); they get
// positions 0…n-1 in that order, so the first is the primary. A node holds
// at most MaxPhotoMaxApprovedPerNode approved photos: a handful of rows
// through the (pubkey, status) index.
func (s *Store) orderPhotos(ctx context.Context, cmd antennaclaim.Command, p photoPolicy, nowMs int64) (string, error) {
	if !p.on {
		return "", errPhotosDisabled
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	link, err := photoOwnerLink(ctx, tx, cmd)
	if err != nil {
		return "", err
	}
	rows, err := tx.QueryContext(ctx, `SELECT photo_id FROM node_claim_photos WHERE pubkey = ? AND status = 'approved'`, cmd.PubKey)
	if err != nil {
		return "", err
	}
	var approved []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return "", err
		}
		approved = append(approved, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return "", err
	}
	if !antennaclaim.PhotoOrderMatches(cmd.PhotoIDs, approved) {
		return "", errPhotoOrderSet
	}
	for i, id := range cmd.PhotoIDs {
		if _, err := tx.ExecContext(ctx, `UPDATE node_claim_photos SET position = ? WHERE photo_id = ?`, i, id); err != nil {
			return "", err
		}
	}
	if err := logPhotoChange(ctx, tx, cmd, photoChangeOrder, link, nowMs); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return antennaclaim.PhotoOrdered, nil
}

// setPrimaryOnApprove applies OpPhotoPrimaryOnApprove: "make primary when
// approved" on or off for a pending photo of the node. It changes no
// order, so it is not logged.
func (s *Store) setPrimaryOnApprove(ctx context.Context, cmd antennaclaim.Command, p photoPolicy) (string, error) {
	if !p.on {
		return "", errPhotosDisabled
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if _, err := photoOwnerLink(ctx, tx, cmd); err != nil {
		return "", err
	}
	var status string
	err = tx.QueryRowContext(ctx, `SELECT status FROM node_claim_photos WHERE photo_id = ? AND pubkey = ?`, cmd.PhotoID, cmd.PubKey).Scan(&status)
	if err == sql.ErrNoRows {
		return "", errPhotoNotFound
	}
	if err != nil {
		return "", err
	}
	if status != antennaclaim.PhotoPending {
		return "", errPhotoNotPending
	}
	if _, err := tx.ExecContext(ctx, `UPDATE node_claim_photos SET primary_on_approve = ? WHERE photo_id = ?`,
		cmd.PrimaryOnApprove, cmd.PhotoID); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return antennaclaim.PhotoPending, nil
}

// removePhoto applies OpPhotoRemove: a pending or approved photo of the
// node is deleted, row and files, as an administrator's reject deletes
// it, and the removal is logged. Like reject it works with photos switched
// off, so an owner can always take their photo down.
func (s *Store) removePhoto(ctx context.Context, cmd antennaclaim.Command, nowMs int64) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	link, err := photoOwnerLink(ctx, tx, cmd)
	if err != nil {
		return "", err
	}
	dropped, err := deletePhotos(ctx, tx, `photo_id = ? AND pubkey = ?`, cmd.PhotoID, cmd.PubKey)
	if err != nil {
		return "", err
	}
	if len(dropped) == 0 {
		return "", errPhotoNotFound
	}
	if err := logPhotoChange(ctx, tx, cmd, photoChangeRemove, link, nowMs); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	s.unlinkPhotos(dropped)
	return antennaclaim.PhotoRemoved, nil
}

// pendingPhoto is one pending photo of a node as approveNodePhotos reads
// it.
type pendingPhoto struct {
	id                    string
	servable, makePrimary bool
}

// approveNodePhotos applies OpPhotoApproveNode (#1304 Q10): of the photos
// ids (the ones the administrator's review page showed, #1304 M3 review
// F1), those still pending for node pubkey whose claim is servable are
// approved in one transaction, in upload order (created_at, then id), each
// exactly as approvePhoto approves one (placeApproved): eviction at the cap
// never takes the primary, and a photo flagged "make primary when
// approved" goes first. A photo of a claim that cannot be shown yet stays
// pending, and so does every pending photo not in ids, such as one
// uploaded after the page was drawn. ids is bounded by
// antennaclaim.MaxPhotoMaxPendingPerNode (Validate).
func (s *Store) approveNodePhotos(ctx context.Context, pubkey string, ids []string, p photoPolicy, nowMs int64) (string, error) {
	if !p.on {
		return "", errPhotosDisabled
	}
	if len(ids) == 0 {
		return "", errNoPendingPhotos
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	args := make([]interface{}, 0, len(ids)+1)
	args = append(args, pubkey)
	for _, id := range ids {
		args = append(args, id)
	}
	rows, err := tx.QueryContext(ctx, `SELECT p.photo_id, COALESCE((SELECT 1 FROM node_antenna_claims
		WHERE request_id = p.request_id AND `+antennaclaim.PhotoServableSQL+`), 0), p.primary_on_approve
		FROM node_claim_photos p WHERE p.pubkey = ? AND p.status = 'pending'
		AND p.photo_id IN (?`+strings.Repeat(", ?", len(ids)-1)+`) ORDER BY p.created_at, p.photo_id`, args...)
	if err != nil {
		return "", err
	}
	var pending []pendingPhoto
	for rows.Next() {
		var ph pendingPhoto
		if err := rows.Scan(&ph.id, &ph.servable, &ph.makePrimary); err != nil {
			rows.Close()
			return "", err
		}
		pending = append(pending, ph)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return "", err
	}
	if len(pending) == 0 {
		return "", errNoPendingPhotos
	}
	var dropped []string
	approved := 0
	for _, ph := range pending {
		if !ph.servable {
			continue
		}
		d, err := placeApproved(ctx, tx, ph.id, pubkey, ph.makePrimary, p.limits.MaxApprovedPerNode, nowMs)
		if err != nil {
			return "", err
		}
		dropped = append(dropped, d...)
		approved++
	}
	if approved == 0 {
		return "", errPhotoNotServed
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	s.unlinkPhotos(dropped)
	return antennaclaim.PhotoApproved, nil
}
