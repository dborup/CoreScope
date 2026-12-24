package main

// Favorites on the account (#342 M2) — the writer side.
//
// accounts.sync_favorites is the owner's "Keep my favorites on my account"
// switch, off on every account. While it is off every favorites write is
// refused (errFavoritesOff), so a device that has not noticed the switch
// going off cannot store anything again; turning it off deletes the
// account's favorites in the same transaction. Writes name single nodes,
// and the browser's "Add all" is a union: nothing removes a favorite it
// does not name, so a star set on another device in the meantime stays.
// For the same node the command applied last (queue order: createdAt, the
// time the server received it) wins. The cap (accounts.maxFavorites) is
// counted inside the transaction; an "Add all" that does not fit is
// refused whole, never cut.

import (
	"context"
	"database/sql"
	"errors"

	"github.com/meshcore-analyzer/channelregistry/account"
)

var (
	errFavoritesOff     = errors.New("favorites are not kept on this account, turn on Keep my favorites on my account first")
	errTooManyFavorites = errors.New("your account's favorites list is full")
)

// isFavoritesOutcome reports a refusal the owner reads as it is.
func isFavoritesOutcome(err error) bool {
	return errors.Is(err, errFavoritesOff) || errors.Is(err, errTooManyFavorites)
}

// applyFavoriteWrite runs one favorites op inside tx, after checkGen. At
// most one read of the switch, one count and maxFavorites inserts. Turning
// the switch off returns what it deleted (review F1), else off is nil.
func applyFavoriteWrite(ctx context.Context, tx *sql.Tx, cmd account.Command, l account.Limits, nowMs int64) (off *account.FavoritesOff, err error) {
	aid := cmd.AccountID
	if cmd.Op == account.OpSyncSet {
		if *cmd.SyncFavorites {
			_, err := tx.ExecContext(ctx, `UPDATE accounts SET sync_favorites = 1 WHERE account_id = ?`, aid)
			return nil, err
		}
		return turnFavoritesOff(ctx, tx, aid, l.MaxFavorites)
	}
	var on bool
	if err := tx.QueryRowContext(ctx, `SELECT sync_favorites = 1 FROM accounts WHERE account_id = ?`, aid).Scan(&on); err != nil {
		return nil, err
	}
	if !on {
		return nil, errFavoritesOff
	}
	switch cmd.Op {
	case account.OpFavoriteRemove:
		_, err := tx.ExecContext(ctx, `DELETE FROM account_favorites WHERE account_id = ? AND pubkey = ?`, aid, cmd.PubKey)
		return nil, err
	case account.OpFavoriteAdd:
		return nil, addFavorites(ctx, tx, aid, []string{cmd.PubKey}, l.MaxFavorites, nowMs)
	default: // account.OpFavoritesAdd
		return nil, addFavorites(ctx, tx, aid, cmd.PubKeys, l.MaxFavorites, nowMs)
	}
}

// turnFavoritesOff turns the switch off and deletes every favorite of the
// account, returning the ones it deleted in the order and at the cap of
// GET /api/account (oldest first, at most max): one indexed read of the
// account's primary-key range, then one delete.
func turnFavoritesOff(ctx context.Context, tx *sql.Tx, aid string, max int) (*account.FavoritesOff, error) {
	if _, err := tx.ExecContext(ctx, `UPDATE accounts SET sync_favorites = 0 WHERE account_id = ?`, aid); err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, `SELECT pubkey FROM account_favorites WHERE account_id = ?
		ORDER BY added_at, pubkey LIMIT ?`, aid, max)
	if err != nil {
		return nil, err
	}
	off := &account.FavoritesOff{AccountID: aid, Deleted: []string{}}
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			rows.Close()
			return nil, err
		}
		off.Deleted = append(off.Deleted, pk)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM account_favorites WHERE account_id = ?`, aid); err != nil {
		return nil, err
	}
	return off, nil
}

// addFavorites adds the keys the account does not have yet, refusing all of
// them when the list would pass max. The keys are distinct (Validate).
func addFavorites(ctx context.Context, tx *sql.Tx, aid string, keys []string, max int, nowMs int64) error {
	rows, err := tx.QueryContext(ctx, `SELECT pubkey FROM account_favorites WHERE account_id = ?`, aid)
	if err != nil {
		return err
	}
	have := make(map[string]bool)
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			rows.Close()
			return err
		}
		have[pk] = true
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	var add []string
	for _, k := range keys {
		if !have[k] {
			add = append(add, k)
		}
	}
	if len(have)+len(add) > max {
		return errTooManyFavorites
	}
	for _, k := range add {
		if _, err := tx.ExecContext(ctx, `INSERT INTO account_favorites (account_id, pubkey, added_at) VALUES (?, ?, ?)`, aid, k, nowMs); err != nil {
			return err
		}
	}
	return nil
}
