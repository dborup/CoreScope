package main

// Successions (#1340, owner part, M1) — the writer side: "O was replaced by
// N", one account's own record. The rules shared with the server are in
// internal/channelregistry/account (succession.go).
//
// An add runs in one transaction with checkGen: the account's active
// verified link to both keys (owner decision 1; a self-reported link never
// counts), neither key on nodeBlacklist or observerBlacklist (decision 2;
// the same lists the server checks before it queues the add, read again
// here, so a key blacklisted in between is refused), at most one successor
// and one predecessor per key, no loop, and at most accounts.maxSuccessions
// records. Every refusal that could tell whether a node exists, is another
// account's or is blacklisted is the one errSuccessionRefused. A remove
// names the record by its id and only ever deletes the sender's own.
//
// Lifetime (decision 5): leaving a node keeps the record; adminRemoveLink
// (the administrator's removal and an upheld objection) deletes the
// account's records naming that node, and deleteAccounts deletes them all.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// User-facing outcomes of the succession ops.
var (
	// The page puts "This could not be saved: " in front of every reason.
	errSuccessionRefused = errors.New("both nodes must be linked to your account as verified")
	errSuccessionTaken   = errors.New("one of these nodes already has a replacement recorded: remove that one first")
	errSuccessionLoop    = errors.New("this would make a loop: the old node already replaces the new one")
	errSuccessionCap     = errors.New("you have reached the limit of replacements")
)

func isSuccessionOutcome(err error) bool {
	return errors.Is(err, errSuccessionRefused) || errors.Is(err, errSuccessionTaken) ||
		errors.Is(err, errSuccessionLoop) || errors.Is(err, errSuccessionCap)
}

// cappedSuccessions is errSuccessionCap with the account's limit in its words.
type cappedSuccessions int

func (c cappedSuccessions) Error() string {
	return fmt.Sprintf("you have reached the limit of %d replacements", int(c))
}
func (c cappedSuccessions) Is(target error) bool { return target == errSuccessionCap }

// applySuccessionWrite applies one succession op in its own transaction,
// after checkGen. blacklisted is nodeBlacklist and observerBlacklist
// together (nil: none).
func (s *Store) applySuccessionWrite(ctx context.Context, cmd account.Command, l account.Limits, nowMs int64, blacklisted func(string) bool) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := checkGen(ctx, tx, cmd); err != nil {
		return err
	}
	switch cmd.Op {
	case account.OpSuccessionAdd:
		err = addSuccession(ctx, tx, cmd.AccountID, cmd.OldPubKey, cmd.PubKey, l.MaxSuccessions, nowMs, blacklisted)
	case account.OpSuccessionRemove:
		_, err = tx.ExecContext(ctx, `DELETE FROM account_node_successions WHERE succession_id = ? AND account_id = ?`,
			cmd.SuccessionID, cmd.AccountID)
	default:
		err = account.ErrInvalidCommand
	}
	if err != nil {
		return err
	}
	return tx.Commit()
}

// addSuccession records old→new for account aid inside tx. Cost: two
// indexed link reads and one read of the account's records (at most
// maxSuccessions rows), walked in memory for the loop check.
func addSuccession(ctx context.Context, tx *sql.Tx, aid, old, new string, max int, nowMs int64, blacklisted func(string) bool) error {
	// Both link reads always run, so the work does not depend on which
	// key failed.
	oldLink, errOld := verifiedLink(ctx, tx, aid, old)
	newLink, errNew := verifiedLink(ctx, tx, aid, new)
	for _, err := range []error{errOld, errNew} {
		if err != nil && err != sql.ErrNoRows {
			return err
		}
	}
	if errOld != nil || errNew != nil || (blacklisted != nil && (blacklisted(old) || blacklisted(new))) {
		return errSuccessionRefused
	}
	rows, err := tx.QueryContext(ctx, `SELECT old_pubkey, new_pubkey FROM account_node_successions WHERE account_id = ?`, aid)
	if err != nil {
		return err
	}
	next := map[string]string{}
	hasPred := map[string]bool{}
	for rows.Next() {
		var o, n string
		if err := rows.Scan(&o, &n); err != nil {
			rows.Close()
			return err
		}
		next[o] = n
		hasPred[n] = true
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if next[old] == new {
		return nil // already recorded: a retry
	}
	if _, ok := next[old]; ok || hasPred[new] {
		return errSuccessionTaken
	}
	if account.SuccessionCycle(next, old, new) {
		return errSuccessionLoop
	}
	if len(next) >= max {
		return cappedSuccessions(max)
	}
	id, err := account.NewID()
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO account_node_successions
		(succession_id, account_id, old_pubkey, new_pubkey, old_link_id, new_link_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		id, aid, old, new, oldLink, newLink, nowMs)
	return err
}

// verifiedLink is account aid's active verified link to pk, or
// sql.ErrNoRows.
func verifiedLink(ctx context.Context, tx *sql.Tx, aid, pk string) (string, error) {
	var id string
	err := tx.QueryRowContext(ctx, account.VerifiedLinkSQL, aid, pk).Scan(&id)
	return id, err
}

// deleteSuccessionsOf deletes account aid's records naming node pk, inside
// tx: the administrator removed the account's link to it.
func deleteSuccessionsOf(ctx context.Context, tx *sql.Tx, aid, pk string) error {
	_, err := tx.ExecContext(ctx, `DELETE FROM account_node_successions WHERE account_id = ?1 AND (old_pubkey = ?2 OR new_pubkey = ?2)`, aid, pk)
	return err
}
