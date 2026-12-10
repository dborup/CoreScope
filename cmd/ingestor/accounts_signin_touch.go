package main

// Sign-in touch (#1170, owner decision 2026-12-05) — the writer side; see
// internal/channelregistry/account/signin_touch.go.
//
// touchSignIn moves accounts.last_login_at, the column retention's 24-month
// inactivity rule reads, for a sign-in that wrote nothing else (a passkey;
// the companion signature of #1172). In one transaction and bounded: the
// generation check (a deleted account, or one whose sessions ended since,
// is refused and never created), at most account.HardMaxIdentities
// companion keys by index, and one primary-key update that never moves the
// clock back, so a repeated or late touch is a no-op. An account whose every
// companion is blacklisted is left alone: it cannot sign in by any method,
// and a touch must not keep it alive. A touch that names a companion (a
// companion signature sign-in, #1170 R3) also moves that companion's own
// last_login_at the same way, when it is on this account and not
// blacklisted.

import (
	"context"

	"github.com/meshcore-analyzer/channelregistry/account"
)

func (s *Store) touchSignIn(ctx context.Context, cmd account.Command, nowMs int64, blacklisted func(string) bool) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := checkGen(ctx, tx, cmd); err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, `SELECT identity_id, pubkey FROM account_identities WHERE account_id = ? LIMIT ?`, cmd.AccountID, account.HardMaxIdentities)
	if err != nil {
		return err
	}
	usable, touchIdentity := false, false
	for rows.Next() {
		var iid, pk string
		if err := rows.Scan(&iid, &pk); err != nil {
			rows.Close()
			return err
		}
		if blacklisted == nil || !blacklisted(pk) {
			usable = true
			if iid == cmd.IdentityID {
				touchIdentity = true
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if !usable {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `UPDATE accounts SET last_login_at = MAX(last_login_at, ?) WHERE account_id = ?`, nowMs, cmd.AccountID); err != nil {
		return err
	}
	if touchIdentity {
		if _, err := tx.ExecContext(ctx, `UPDATE account_identities SET last_login_at = MAX(COALESCE(last_login_at, 0), ?) WHERE identity_id = ? AND account_id = ?`,
			nowMs, cmd.IdentityID, cmd.AccountID); err != nil {
			return err
		}
	}
	return tx.Commit()
}
