package main

// Passkeys (#1170 M1) — the writer side.
//
// The read-only server runs the WebAuthn ceremonies (go-webauthn) and queues
// what they change; this file stores it, inside the account write's
// transaction after its generation check (applyAccountWrite):
//   - passkey-add stores a registration the server verified: refused while
//     accounts.passkeys.enabled is off here, at account.MaxPasskeys per
//     account (counted in the transaction), for a credential id that is
//     stored already, and when its user handle is not the account's (two
//     registrations raced before the first was stored: the owner adds it
//     again).
//   - passkey-remove removes one of the sender's passkeys and ends every
//     session of the account (endSessions), like removing a companion: a
//     passkey a stolen session added must not outlive it.
//   - passkey-used records a sign-in, queued by the server at most once per
//     credential per day: last_used_at, the sign counter (never lowered) and
//     accounts.last_login_at, so an account that signs in only by passkey is
//     not pruned as inactive.
//
// Nothing here parses a key or a signature: the ingestor stores the opaque
// base64url values Command.Validate bounded.

import (
	"context"
	"database/sql"
	"errors"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// User-facing outcomes of the passkey ops.
var (
	errPasskeysOff     = errors.New("passkeys are not switched on")
	errTooManyPasskeys = errors.New("your account has the maximum number of passkeys. Remove one first")
	errPasskeyExists   = errors.New("this passkey is registered already")
	errPasskeyHandle   = errors.New("the passkey could not be saved, please add it again")
	errPasskeyNotFound = errors.New("this passkey is not on your account")
	passkeyOutcomeErrs = []error{errPasskeysOff, errTooManyPasskeys, errPasskeyExists, errPasskeyHandle, errPasskeyNotFound}
)

func isPasskeyOutcome(err error) bool {
	for _, e := range passkeyOutcomeErrs {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}

func isPasskeyOp(op string) bool {
	return op == account.OpPasskeyAdd || op == account.OpPasskeyRemove || op == account.OpPasskeyUsed
}

// applyPasskeyWrite applies one passkey op for account aid inside tx.
// Bounded: one indexed count, two primary-key reads and one write.
func applyPasskeyWrite(ctx context.Context, tx *sql.Tx, cmd account.Command, nowMs int64) error {
	aid := cmd.AccountID
	switch cmd.Op {
	case account.OpPasskeyAdd:
		p := cmd.Passkey
		var n int
		var handle sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*), MIN(user_handle) FROM account_passkeys WHERE account_id = ?`, aid).Scan(&n, &handle); err != nil {
			return err
		}
		if n >= account.MaxPasskeys {
			return errTooManyPasskeys
		}
		if handle.Valid && handle.String != p.UserHandle {
			return errPasskeyHandle
		}
		var have int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_passkeys WHERE credential_id = ?`, p.CredentialID).Scan(&have); err != nil {
			return err
		}
		if have > 0 {
			return errPasskeyExists
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO account_passkeys (credential_id, account_id, user_handle, public_key, sign_count, flags, name, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, p.CredentialID, aid, p.UserHandle, p.PublicKey, p.SignCount, p.Flags, p.Name, nowMs)
		return err
	case account.OpPasskeyRemove:
		res, err := tx.ExecContext(ctx, `DELETE FROM account_passkeys WHERE credential_id = ? AND account_id = ?`, cmd.CredentialID, aid)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return errPasskeyNotFound
		}
		return endSessions(ctx, tx, aid)
	case account.OpPasskeyUsed:
		res, err := tx.ExecContext(ctx, `UPDATE account_passkeys SET last_used_at = ?, sign_count = MAX(sign_count, ?)
			WHERE credential_id = ? AND account_id = ?`, nowMs, *cmd.SignCount, cmd.CredentialID, aid)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return errPasskeyNotFound
		}
		_, err = tx.ExecContext(ctx, `UPDATE accounts SET last_login_at = MAX(last_login_at, ?) WHERE account_id = ?`, nowMs, aid)
		return err
	}
	return account.ErrInvalidCommand
}
