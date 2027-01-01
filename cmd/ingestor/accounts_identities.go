package main

// Several companions per account (#1129) — the writer side.
//
// Adding a companion needs a fresh proof from it while signed in to the
// account (owner decision 2):
//   - identity-add queues a code bound to the account, the companion's key
//     and the session generation. It waits in the same bounded map as the
//     sign-in codes (accountRunner.pending, kind 'identity'), and the
//     companion's next new, signature-valid companion advert with the code
//     in its on-air name proves it (observeAdvert → proveIdentity).
//   - identity-add-signed carries the companion's signature over an
//     add-companion challenge (account.AddIDPrefix, bound to the public
//     host, #1170), checked by Validate here again, and is proven at once
//     (insertSignedIdentity). The server gives that challenge only to a
//     known companion (heard on air, not blacklisted). Owner decision
//     2026-12-05 keeps this path; it only ever adds to an existing account.
//
// Either way a key in nodeBlacklist is refused when the proof arrives, even
// if it was blacklisted after the server issued the code or challenge (the
// server checks the blacklist only when it issues them and when a signed
// add arrives): a proven code expires unused, a signed add answers
// errIdentityBlacklisted. Then addIdentity decides in the proof's transaction: a key that is
// on another account is refused ('taken': no merging, owner decision 1), as
// is one on this account already ('mine') or one past maxIdentities
// ('cap'). Nothing is decided before the proof, so a refusal never tells
// anyone whether a key they did not prove has an account.
//
// identity-remove removes one companion, never the last, and bumps
// session_gen: every session of the account ends, and every code asked for
// under the old generation expires (endSessions). identity-label sets or
// clears a companion's label. Both are scoped to the sender's account.

import (
	"context"
	"database/sql"
	"errors"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// User-facing outcomes of the identity ops.
var (
	errIdentityTaken       = errors.New(account.IdentityRefusalText(account.RefusalTaken))
	errIdentityMine        = errors.New(account.IdentityRefusalText(account.RefusalMine))
	errTooManyIdentities   = errors.New(account.IdentityRefusalText(account.RefusalCap))
	errIdentityNotFound    = errors.New("this companion is not on your account")
	errLastIdentity        = errors.New("this is the account's only companion. Delete the account instead")
	errTooManyIdentityAdds = errors.New("your account has the maximum number of companions waiting to be added")
	errIdentityBlacklisted = errors.New("this companion cannot be added")
	errIdentityScout       = errors.New(account.IdentityRefusalText(account.RefusalScout))
)

func isIdentityOutcome(err error) bool {
	for _, e := range []error{errIdentityTaken, errIdentityMine, errTooManyIdentities, errIdentityNotFound, errLastIdentity, errTooManyIdentityAdds, errIdentityBlacklisted,
		errIdentityScout} {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}

// refusalErr is the error of an add-companion refusal.
func refusalErr(refusal string) error {
	switch refusal {
	case account.RefusalTaken:
		return errIdentityTaken
	case account.RefusalMine:
		return errIdentityMine
	default:
		return errTooManyIdentities
	}
}

// endSessions bumps the account's session_gen, which ends every session,
// and expires the link and add-companion codes asked for under the old
// generation: they are queued writes too (#1018 M2a, #1129).
func endSessions(ctx context.Context, q queryer, aid string) error {
	if _, err := q.ExecContext(ctx, `UPDATE accounts SET session_gen = session_gen + 1 WHERE account_id = ?`, aid); err != nil {
		return err
	}
	_, err := q.ExecContext(ctx, `UPDATE account_proofs SET status = 'expired'
		WHERE account_id = ? AND kind IN ('link', 'identity') AND status = 'pending'`, aid)
	return err
}

// addIdentity adds the companion pubkey to account aid inside q, after its
// proof: refusal is non-empty (and nothing is added) when the key is on
// another account (taken), on this one (mine), or the account has
// maxIdentities companions (cap). Two reads, one indexed by the key's
// UNIQUE index and one by the account's, and one insert.
func addIdentity(ctx context.Context, q queryer, aid, pubkey string, maxIdentities int, nowMs int64) (refusal string, err error) {
	var owner string
	err = q.QueryRowContext(ctx, `SELECT account_id FROM account_identities WHERE pubkey = ?`, pubkey).Scan(&owner)
	switch {
	case err == nil && owner == aid:
		return account.RefusalMine, nil
	case err == nil:
		return account.RefusalTaken, nil
	case err != sql.ErrNoRows:
		return "", err
	}
	var n int
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_identities WHERE account_id = ?`, aid).Scan(&n); err != nil {
		return "", err
	}
	if n >= maxIdentities {
		return account.RefusalCap, nil
	}
	iid, err := account.NewID()
	if err != nil {
		return "", err
	}
	_, err = q.ExecContext(ctx, `INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, ?)`,
		iid, aid, pubkey, nowMs)
	return "", err
}

// insertIdentityAdd stores a pending add-companion code for the signed-in
// account (its generation checked), or reports the stored status of a
// replayed command. It shares the sign-in caps (checkPendingCaps) and an
// account has at most maxIdentities codes waiting. The code is in book
// before the row can be seen (#1999).
func (s *Store) insertIdentityAdd(ctx context.Context, cmd account.Command, l account.Limits, nowMs int64, book codeBook[pendingLogin]) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var status string
	err = tx.QueryRowContext(ctx, `SELECT status FROM account_proofs WHERE request_id = ?`, cmd.RequestID).Scan(&status)
	if err == nil {
		return status, nil
	}
	if err != sql.ErrNoRows {
		return "", err
	}
	if err := checkGen(ctx, tx, cmd); err != nil {
		return "", err
	}
	if err := checkPendingCaps(ctx, tx, cmd.PubKey, l, nowMs); err != nil {
		return "", err
	}
	var waiting int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_proofs WHERE account_id = ? AND kind = 'identity'
		AND status = 'pending' AND expires_at >= ?`, cmd.AccountID, nowMs).Scan(&waiting); err != nil {
		return "", err
	}
	if waiting >= l.MaxIdentities {
		return "", errTooManyIdentityAdds
	}
	created := cmd.CreatedAt
	if created <= 0 {
		created = nowMs
	}
	pl := pendingLogin{id: cmd.RequestID, kind: account.ProofKindIdentity, code: cmd.Code, expiresAt: created + l.LoginTTL.Milliseconds()}
	if _, err := tx.ExecContext(ctx, `INSERT INTO account_proofs
		(request_id, kind, account_id, pubkey, code, status, created_at, expires_at)
		VALUES (?, 'identity', ?, ?, ?, 'pending', ?, ?)`,
		pl.id, cmd.AccountID, cmd.PubKey, pl.code, created, pl.expiresAt); err != nil {
		return "", err
	}
	return account.StatusPending, book.commit(tx, pendingCodes[pendingLogin]{cmd.PubKey: {pl}})
}

// proveIdentity records the advert that proved add-companion code id of the
// companion pubkey, and adds the companion unless addIdentity refuses it;
// a refused proof is used up with its refusal recorded, for the account's
// status poll. A companion blacklisted since the code was issued is not
// added: the code expires, as the server shows a blacklisted key as an
// unknown node. So does one whose key became a Scout's since (the server
// refuses a Scout's key before a code; account_proofs.refusal's CHECK has
// no "scout"). Returns false when the code was no longer pending.
func (r *accountRunner) proveIdentity(ctx context.Context, id, pubkey, hash string, nowMs int64) (bool, error) {
	tx, err := r.store.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var stored, aid string
	err = tx.QueryRowContext(ctx, `SELECT pubkey, account_id FROM account_proofs
		WHERE request_id = ? AND kind = 'identity' AND status = 'pending' AND expires_at >= ?`, id, nowMs).Scan(&stored, &aid)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if stored != pubkey { // the map and the table disagree: never cross keys
		return false, nil
	}
	scout, err := scoutSince(ctx, tx, pubkey, account.ScoutSignInCutoff(nowMs))
	if err != nil {
		return false, err
	}
	if scout || r.isBlacklisted(pubkey) {
		if _, err := tx.ExecContext(ctx, `UPDATE account_proofs SET status = 'expired' WHERE request_id = ? AND status = 'pending'`, id); err != nil {
			return false, err
		}
		return false, tx.Commit()
	}
	refusal, err := addIdentity(ctx, tx, aid, pubkey, r.limits.MaxIdentities, nowMs)
	if err != nil {
		return false, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE account_proofs SET status = 'proven', proven_at = ?, proof_hash = ?, refusal = ?
		WHERE request_id = ? AND status = 'pending'`, nowMs, hash, nullString(refusal), id); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

// insertSignedIdentity adds the companion that signed an add-companion
// challenge (Validate checked the signature already): the challenge must
// not have expired nor added a companion before (its nonce is kept as the
// row's code), the account's generation must be the command's, the key
// must not be in nodeBlacklist (blacklisted; nil means none), and it must
// not be a Scout's or have been within ScoutSignInBlockDays (account/
// scout.go: a Scout's key never signs in). A refusal
// answers the command with its text and stores nothing. A replayed command
// is answered with the stored status.
func (s *Store) insertSignedIdentity(ctx context.Context, cmd account.Command, l account.Limits, nowMs int64,
	blacklisted func(string) bool) (string, error) {
	_, _, nonce, exp, ok := account.ParseAddIdentityChallenge(cmd.Challenge)
	if !ok {
		return "", account.ErrInvalidCommand
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var status string
	err = tx.QueryRowContext(ctx, `SELECT status FROM account_proofs WHERE request_id = ?`, cmd.RequestID).Scan(&status)
	if err == nil {
		return status, nil
	}
	if err != sql.ErrNoRows {
		return "", err
	}
	if nowMs > exp {
		return "", errAccountReqExpired
	}
	if blacklisted != nil && blacklisted(cmd.PubKey) {
		return "", errIdentityBlacklisted
	}
	if err := checkGen(ctx, tx, cmd); err != nil {
		return "", err
	}
	if scout, err := scoutSince(ctx, tx, cmd.PubKey, account.ScoutSignInCutoff(nowMs)); err != nil {
		return "", err
	} else if scout {
		return "", errIdentityScout
	}
	var used int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_proofs WHERE pubkey = ? AND kind = 'identity' AND code = ?`,
		cmd.PubKey, nonce).Scan(&used); err != nil {
		return "", err
	}
	if used > 0 {
		return "", errChallengeUsed
	}
	refusal, err := addIdentity(ctx, tx, cmd.AccountID, cmd.PubKey, l.MaxIdentities, nowMs)
	if err != nil {
		return "", err
	}
	if refusal != "" {
		return "", refusalErr(refusal)
	}
	created := cmd.CreatedAt
	if created <= 0 {
		created = nowMs
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO account_proofs
		(request_id, kind, account_id, pubkey, code, status, created_at, expires_at, proven_at)
		VALUES (?, 'identity', ?, ?, ?, 'proven', ?, ?, ?)`,
		cmd.RequestID, cmd.AccountID, cmd.PubKey, nonce, created, exp, nowMs); err != nil {
		return "", err
	}
	return account.StatusProven, tx.Commit()
}

// applyIdentityWrite removes or labels one of the sender's companions
// inside tx (the account and its generation are checked). Removing one
// never removes the last, and ends every session (endSessions).
func applyIdentityWrite(ctx context.Context, tx *sql.Tx, cmd account.Command) error {
	var n, mine int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(identity_id = ?), 0) FROM account_identities WHERE account_id = ?`,
		cmd.IdentityID, cmd.AccountID).Scan(&n, &mine); err != nil {
		return err
	}
	if mine == 0 {
		return errIdentityNotFound
	}
	if cmd.Op == account.OpIdentityLabel {
		_, err := tx.ExecContext(ctx, `UPDATE account_identities SET label = ? WHERE identity_id = ? AND account_id = ?`,
			nullString(*cmd.Label), cmd.IdentityID, cmd.AccountID)
		return err
	}
	if n <= 1 {
		return errLastIdentity
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM account_identities WHERE identity_id = ? AND account_id = ?`, cmd.IdentityID, cmd.AccountID); err != nil {
		return err
	}
	return endSessions(ctx, tx, cmd.AccountID)
}
