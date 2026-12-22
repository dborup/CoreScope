package main

// Admin keys and access lists through the account queue (gateway phase 2,
// contract docs/specs/gateway-downlink.md §11, step 5).
//
// The admin console reports a phase 2 key's status on a node
// (account.OpAdminKeyReport) and the last access list an admin session read
// from it (account.OpAccessListReport). The server queues both only from the
// console's listener; here they are checked again and stored per account:
// only for a node the account has an active verified link to, at most
// gateway.adminKeysMax keys and one list per account and node. The last
// write wins by the command's time (the server's clock when it queued it),
// then its request id, so a report applied late never undoes a newer one and
// a replayed file changes nothing. A new key at the cap takes the place of
// the account's oldest key reported removed on that node; with none removed
// it is refused.

import (
	"context"
	"database/sql"
	"errors"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

var (
	errNotVerifiedOwner = errors.New("only a verified owner of this node can report its admin keys")
	errTooManyAdminKeys = errors.New("your account has the maximum number of admin keys for this node. Remove one first")
)

// isAdminKeyOutcome reports the refusals the account is told as they are.
func isAdminKeyOutcome(err error) bool {
	return errors.Is(err, errNotVerifiedOwner) || errors.Is(err, errTooManyAdminKeys)
}

// applyAdminReport applies OpAdminKeyReport or OpAccessListReport inside tx;
// max is gateway.adminKeysMax (its default when unset).
func applyAdminReport(ctx context.Context, tx *sql.Tx, cmd account.Command, max int, nowMs int64) error {
	var verified bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM account_node_links
		WHERE account_id = ? AND pubkey = ? AND status = 'active' AND tier = 'verified')`, cmd.AccountID, cmd.PubKey).Scan(&verified); err != nil {
		return err
	}
	if !verified {
		return errNotVerifiedOwner
	}
	at := cmd.CreatedAt
	if at <= 0 {
		at = nowMs
	}
	if cmd.Op == account.OpAccessListReport {
		_, err := tx.ExecContext(ctx, `INSERT INTO account_access_lists (account_id, pubkey, entries, read_at, request_id)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (account_id, pubkey) DO UPDATE SET entries = excluded.entries, read_at = excluded.read_at, request_id = excluded.request_id
			WHERE (excluded.read_at, excluded.request_id) > (read_at, request_id)`,
			cmd.AccountID, cmd.PubKey, cmd.AccessList, at, cmd.RequestID)
		return err
	}
	var known bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM account_admin_keys WHERE account_id = ? AND pubkey = ? AND admin_key = ?)`,
		cmd.AccountID, cmd.PubKey, cmd.AdminKey).Scan(&known); err != nil {
		return err
	}
	if !known {
		if max <= 0 {
			max = gateway.DefaultAdminKeysMax
		}
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_admin_keys WHERE account_id = ? AND pubkey = ?`,
			cmd.AccountID, cmd.PubKey).Scan(&n); err != nil {
			return err
		}
		if n >= max {
			res, err := tx.ExecContext(ctx, `DELETE FROM account_admin_keys WHERE account_id = ?1 AND pubkey = ?2 AND admin_key = (
				SELECT admin_key FROM account_admin_keys WHERE account_id = ?1 AND pubkey = ?2 AND status = ?3
				ORDER BY reported_at, admin_key LIMIT 1)`, cmd.AccountID, cmd.PubKey, account.KeyRemoved)
			if err != nil {
				return err
			}
			if gone, err := res.RowsAffected(); err != nil || gone == 0 {
				if err == nil {
					err = errTooManyAdminKeys
				}
				return err
			}
		}
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO account_admin_keys (account_id, pubkey, admin_key, status, first_at, reported_at, request_id)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (account_id, pubkey, admin_key) DO UPDATE SET status = excluded.status, reported_at = excluded.reported_at,
			request_id = excluded.request_id
		WHERE (excluded.reported_at, excluded.request_id) > (reported_at, request_id)`,
		cmd.AccountID, cmd.PubKey, cmd.AdminKey, cmd.KeyStatus, at, at, cmd.RequestID)
	return err
}
