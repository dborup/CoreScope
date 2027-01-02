package main

// Node links (#1018 M2a) — the writer side: link codes, their proof at
// advert ingest, the admin-login link of the one-click flow (M2b,
// linkAdminLogin), co-owners and the cap, notices, objections and the
// administrator's decisions. The rules shared with the server are in
// internal/channelregistry/account (links.go).
//
// Proof: the M1 sign-in rule, for repeater and room adverts and a companion
// Scout's (account/scout.go). A link code is
// proven by an advert of the node that is new, has a verified signature, is
// newer than the last advert applied for that node (#1050: the node write
// decided to apply it, so a late copy of an older advert never proves), and
// whose on-air name carries the code as a whole token. Like a sign-in the
// lookup is O(1) by the advert's key in a bounded map.
//
// Co-owners: a proof adds an owner in one transaction with the cap check,
// the per-node daily limit, the eviction of the newest self-reported link at
// the cap, and the notices to the other owners. No op an account sends ends
// another account's link: OpLeave ends the sender's own link to a node, and
// only the administrator's ops remove one.

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"strings"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// User-facing outcomes of the link ops.
var (
	errTooManyLinks       = errors.New("too many link codes are waiting, please try again later")
	errTooManyAcctLinks   = errors.New("your account already has the maximum number of link codes waiting")
	errTooManyNodeLinks   = errors.New("this node already has the maximum number of link codes waiting")
	errTooManyLinkedNodes = errors.New("your account has reached its maximum number of linked nodes")
	errNotLinkable        = errors.New("only a repeater, a room server or a companion Scout that has been heard here can be linked")
	errAlreadyOwner       = errors.New("you are already a verified owner of this node")
	errNodeFull           = errors.New("this node already has the maximum number of owners")
	errNodeRate           = errors.New("this node has had too many new owners today, please try again tomorrow")
	errCannotObject       = errors.New("you cannot object to this owner")
	errTooManyObjections  = errors.New("you have the maximum number of open objections")
	errAlreadyObjected    = errors.New("you already have an open objection to this owner")
	errObjectionNotOpen   = errors.New("the objection is not open")
	errLinkNotActive      = errors.New("the link is not active")
	errRelinkTooSoon      = errors.New("your link to this node ended less than a day ago, please try again tomorrow")
)

func isLinkOutcome(err error) bool {
	for _, e := range []error{errTooManyLinks, errTooManyAcctLinks, errTooManyNodeLinks, errTooManyLinkedNodes, errNotLinkable,
		errAlreadyOwner, errNodeFull, errNodeRate, errCannotObject, errTooManyObjections, errAlreadyObjected,
		errObjectionNotOpen, errLinkNotActive, errRelinkTooSoon, errNotAnOwner, errNoPosition, errTooManyEdits} {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}

// pendingLink is one node waiting for its link advert.
type pendingLink struct {
	id        string // account_proofs.request_id
	code      string
	expiresAt int64 // Unix ms
}

func (pl pendingLink) pendingID() string       { return pl.id }
func (pl pendingLink) pendingCode() string     { return pl.code }
func (pl pendingLink) pendingExpiresAt() int64 { return pl.expiresAt }

// observeLinkAdvert is the node-link ingest hook, called for every advert
// after the node write. applied is the #1050 decision for this advert (new,
// and newer than the last one applied for the node) and that it was stored.
// Cost on the hot path: a nil check, the advert's type and, for a repeater,
// room or companion advert, one O(1) map lookup and a scan of that node's
// few codes (at most MaxPendingLinksPerNode) over at most 32 bytes. A
// companion's code exists only for a Scout (linkable), so nearly every
// companion advert is a miss that allocates nothing; a match reads the
// observer row once, in the proof's transaction.
func (r *accountRunner) observeLinkAdvert(p *Payload, hash string, applied bool) {
	if r == nil || !applied || p == nil || p.SignatureValid == nil || !*p.SignatureValid || p.Flags == nil ||
		!(p.Flags.Repeater || p.Flags.Room || p.Flags.Chat) {
		return
	}
	pubkey := strings.ToLower(p.PubKey)
	budget := antennaclaim.NameBudget(p.Flags.HasLocation, p.Flags.HasFeat1, p.Flags.HasFeat2)
	nowMs := r.now().UnixMilli()
	r.mu.Lock()
	pl, ok := r.links.take(pubkey, p.Name, budget, nowMs, nil)
	r.mu.Unlock()
	if !ok {
		return
	}
	outcome, err := r.store.proveLink(context.Background(), pl.id, pubkey, hash, p.Flags.Chat, r.limits, nowMs)
	if errors.Is(err, errNotLinkable) { // a companion advert of a key that is not a Scout now: the code waits
		r.mu.Lock()
		r.links.put(pubkey, pl)
		r.mu.Unlock()
		return
	}
	if err != nil {
		r.mu.Lock()
		r.links.put(pubkey, pl)
		r.mu.Unlock()
		log.Printf("[accounts] proving link %s failed: %v", pl.id, err)
		return
	}
	if outcome != "" {
		log.Printf("[accounts] link %s for %s…: %s", pl.id, pubkey[:16], outcome)
	}
}

// proveLink records the proof of a pending link code and, in the same
// transaction, adds the owner: the cap (evicting the newest self-reported
// link of another account at it), the per-node daily limit, the upgrade of
// the account's own self-reported link, and the notices. A proof that
// cannot add the owner is still used up, with its refusal recorded.
// Returns "" when the code was no longer pending. companion is a companion's
// advert: its node must be a Scout now, or errNotLinkable leaves the code
// pending (a Scout that went quiet between the code and its advert links
// with its next advert once it reports again).
func (s *Store) proveLink(ctx context.Context, proofID, pubkey, hash string, companion bool, l account.Limits, nowMs int64) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var aid, stored string
	err = tx.QueryRowContext(ctx, `SELECT account_id, pubkey FROM account_proofs
		WHERE request_id = ? AND kind = 'link' AND status = 'pending' AND expires_at >= ?`, proofID, nowMs).Scan(&aid, &stored)
	if err == sql.ErrNoRows {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if stored != pubkey { // the map and the table disagree: never cross keys
		return "", nil
	}
	if companion {
		scout, err := scoutNow(ctx, tx, pubkey)
		if err != nil {
			return "", err
		}
		if !scout {
			return "", errNotLinkable
		}
	}
	finish := func(refusal string) (string, error) {
		if _, err := tx.ExecContext(ctx, `UPDATE account_proofs SET status = 'proven', proven_at = ?, proof_hash = ?, refusal = ?
			WHERE request_id = ?`, nowMs, hash, nullString(refusal), proofID); err != nil {
			return "", err
		}
		if err := tx.Commit(); err != nil {
			return "", err
		}
		if refusal != "" {
			return "refused (" + refusal + ")", nil
		}
		return "linked", nil
	}
	var ownID, ownTier string
	err = tx.QueryRowContext(ctx, `SELECT link_id, tier FROM account_node_links WHERE account_id = ? AND pubkey = ? AND status = 'active'`,
		aid, pubkey).Scan(&ownID, &ownTier)
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	if ownTier == account.TierVerified {
		return finish("") // proven again: already an owner
	}
	// Only verified links count (review PR#1067 F1): anyone can create a
	// self-reported one, so those must never use up a verified owner's
	// budget. linkAdminLogin counts every tier.
	var recent int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(DISTINCT account_id) FROM account_node_links
		WHERE pubkey = ? AND account_id != ? AND tier = 'verified' AND created_at > ?`, pubkey, aid, nowMs-dayMs).Scan(&recent); err != nil {
		return "", err
	}
	if recent >= l.NewOwnersPerNodePerDay {
		return finish(account.RefusalRate)
	}
	total, selfReported, err := activeOwners(ctx, tx, pubkey)
	if err != nil {
		return "", err
	}
	if ownID != "" { // its own self-reported link becomes this one
		total--
		selfReported--
	}
	if total >= l.MaxOwnersPerNode {
		if selfReported <= 0 {
			return finish(account.RefusalCap)
		}
		if err := evictNewestSelfReported(ctx, tx, pubkey, aid, nowMs); err != nil {
			return "", err
		}
	}
	if ownID != "" {
		if _, err := tx.ExecContext(ctx, `UPDATE account_node_links SET status = 'upgraded', ended_at = ?, ended_by = 'upgrade'
			WHERE link_id = ?`, nowMs, ownID); err != nil {
			return "", err
		}
	}
	linkID, err := account.NewID()
	if err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO account_node_links
		(link_id, account_id, pubkey, tier, method, status, proof_id, proof_hash, created_at)
		VALUES (?, ?, ?, 'verified', 'manual', 'active', ?, ?, ?)`, linkID, aid, pubkey, proofID, hash, nowMs); err != nil {
		return "", err
	}
	if err := carryObjections(ctx, tx, aid, pubkey, linkID); err != nil {
		return "", err
	}
	if err := noticeOtherOwners(ctx, tx, pubkey, aid, notice{kind: account.NoticeCoOwnerAdded, linkID: linkID, tier: account.TierVerified}, nowMs); err != nil {
		return "", err
	}
	return finish("")
}

// carryObjections moves the open objections against any earlier link of
// account aid to node pubkey onto its new link linkID, inside the link's
// transaction. An objection is about an account owning a node, so neither
// proving the node by advert (an upgrade, review PR#1095 F1) nor leaving
// and linking again, by code or by admin login (N2), settles it: it keeps
// forcing review (account.ObjectedSQL) and an uphold removes the active
// link. OR IGNORE keeps one open objection per objector on the new link
// (idx_one_open_objection) should older data hold two.
func carryObjections(ctx context.Context, tx *sql.Tx, aid, pubkey, linkID string) error {
	_, err := tx.ExecContext(ctx, `UPDATE OR IGNORE link_objections SET link_id = ?1 WHERE status = 'open' AND link_id IN
		(SELECT link_id FROM account_node_links WHERE account_id = ?2 AND pubkey = ?3 AND link_id != ?1)`, linkID, aid, pubkey)
	return err
}

const dayMs = 24 * 3600 * 1000

type queryer interface {
	QueryRowContext(ctx context.Context, query string, args ...interface{}) *sql.Row
	QueryContext(ctx context.Context, query string, args ...interface{}) (*sql.Rows, error)
	ExecContext(ctx context.Context, query string, args ...interface{}) (sql.Result, error)
}

func activeOwners(ctx context.Context, q queryer, pubkey string) (total, selfReported int, err error) {
	err = q.QueryRowContext(ctx, account.ActiveOwnersSQL, pubkey).Scan(&total, &selfReported)
	return
}

// evictNewestSelfReported ends the newest active self-reported link of
// another account to pubkey (a verified proof at the cap) and tells that
// account.
func evictNewestSelfReported(ctx context.Context, tx *sql.Tx, pubkey, prover string, nowMs int64) error {
	var linkID, owner string
	if err := tx.QueryRowContext(ctx, `SELECT link_id, account_id FROM account_node_links
		WHERE pubkey = ? AND status = 'active' AND tier = 'self_reported' AND account_id != ?
		ORDER BY created_at DESC, link_id DESC LIMIT 1`, pubkey, prover).Scan(&linkID, &owner); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE account_node_links SET status = 'evicted', ended_at = ?, ended_by = 'verified_at_cap'
		WHERE link_id = ?`, nowMs, linkID); err != nil {
		return err
	}
	return addNotice(ctx, tx, notice{account: owner, kind: account.NoticeEvictedAtCap, pubkey: pubkey, linkID: linkID, tier: account.TierSelfReported}, nowMs)
}

// notice is one account_notices row to write.
type notice struct {
	account, kind, pubkey, linkID, tier, outcome string
}

// addNotice writes n and keeps the account's newest MaxNoticesPerAccount.
func addNotice(ctx context.Context, tx *sql.Tx, n notice, nowMs int64) error {
	id, err := account.NewID()
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO account_notices (notice_id, account_id, kind, pubkey, link_id, tier, outcome, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, n.account, n.kind, n.pubkey, nullString(n.linkID), nullString(n.tier), nullString(n.outcome), nowMs); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `DELETE FROM account_notices WHERE account_id = ?1 AND notice_id NOT IN
		(SELECT notice_id FROM account_notices WHERE account_id = ?1 ORDER BY created_at DESC, notice_id DESC LIMIT ?2)`,
		n.account, account.MaxNoticesPerAccount)
	return err
}

// noticeOtherOwners writes n to every account with an active link to
// pubkey other than except.
func noticeOtherOwners(ctx context.Context, tx *sql.Tx, pubkey, except string, n notice, nowMs int64) error {
	rows, err := tx.QueryContext(ctx, `SELECT DISTINCT account_id FROM account_node_links WHERE pubkey = ? AND status = 'active' AND account_id != ?`,
		pubkey, except)
	if err != nil {
		return err
	}
	var owners []string
	for rows.Next() {
		var a string
		if err := rows.Scan(&a); err != nil {
			rows.Close()
			return err
		}
		owners = append(owners, a)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	n.pubkey = pubkey
	for _, a := range owners {
		n.account = a
		if err := addNotice(ctx, tx, n, nowMs); err != nil {
			return err
		}
	}
	return nil
}

// insertLinks stores a link command: one pending proof per node, sharing
// the code and the batch id (the command's request id). A replayed command
// reports pending. Every bound is checked for the whole command, so a
// command is applied in full or refused.
func (s *Store) insertLinks(ctx context.Context, cmd account.Command, l account.Limits, nowMs int64, book codeBook[pendingLink]) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if err := checkGen(ctx, tx, cmd); err != nil {
		return "", err
	}
	var have int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_proofs WHERE batch_id = ?`, cmd.RequestID).Scan(&have); err != nil {
		return "", err
	}
	if have > 0 {
		return account.StatusPending, nil
	}
	n := len(cmd.PubKeys)
	if len(cmd.PubKeys) > l.MaxNodesPerCode {
		return "", errTooManyAcctLinks
	}
	var all, mine, owned int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(account_id = ?), 0) FROM account_proofs
		WHERE kind = 'link' AND status = 'pending' AND expires_at >= ?`, cmd.AccountID, nowMs).Scan(&all, &mine); err != nil {
		return "", err
	}
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND status = 'active'`,
		cmd.AccountID).Scan(&owned); err != nil {
		return "", err
	}
	switch {
	case all+n > l.MaxPendingLinks:
		return "", errTooManyLinks
	case mine+n > l.MaxPendingLinksPerAcct:
		return "", errTooManyAcctLinks
	case owned+mine+n > l.MaxLinkedNodes:
		return "", errTooManyLinkedNodes
	}
	for _, pk := range cmd.PubKeys {
		if err := linkable(ctx, tx, cmd.AccountID, pk, l, nowMs); err != nil {
			return "", err
		}
	}
	created := cmd.CreatedAt
	if created <= 0 {
		created = nowMs
	}
	add := pendingCodes[pendingLink]{}
	for _, pk := range cmd.PubKeys {
		id, err := account.NewID()
		if err != nil {
			return "", err
		}
		pl := pendingLink{id: id, code: cmd.Code, expiresAt: created + l.LinkTTL.Milliseconds()}
		if _, err := tx.ExecContext(ctx, `INSERT INTO account_proofs
			(request_id, kind, account_id, pubkey, code, status, created_at, expires_at, batch_id)
			VALUES (?, 'link', ?, ?, ?, 'pending', ?, ?, ?)`,
			pl.id, cmd.AccountID, pk, pl.code, created, pl.expiresAt, cmd.RequestID); err != nil {
			return "", err
		}
		add[pk] = append(add[pk], pl)
	}
	// The codes are in book before the rows can be seen (#1999).
	return account.StatusPending, book.commit(tx, add)
}

// linkable checks one node of a link command: a repeater or room heard
// here, or a companion that is a Scout now (account.LinkableRole), with a
// free pending slot, not already the account's verified node, and with room
// for an owner (or a self-reported link of another account to give way at
// the cap).
func linkable(ctx context.Context, tx *sql.Tx, aid, pk string, l account.Limits, nowMs int64) error {
	var role sql.NullString
	err := tx.QueryRowContext(ctx, `SELECT role FROM nodes WHERE public_key = ?`, pk).Scan(&role)
	if err == sql.ErrNoRows {
		return errNotLinkable
	}
	if err != nil {
		return err
	}
	scout := false
	if strings.EqualFold(role.String, "companion") {
		if scout, err = scoutNow(ctx, tx, pk); err != nil {
			return err
		}
	}
	if !account.LinkableRole(role.String, scout) {
		return errNotLinkable
	}
	var waiting int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_proofs WHERE pubkey = ? AND kind = 'link' AND status = 'pending' AND expires_at >= ?`,
		pk, nowMs).Scan(&waiting); err != nil {
		return err
	}
	if waiting >= l.MaxPendingLinksPerNode {
		return errTooManyNodeLinks
	}
	var ownTier string
	if err := tx.QueryRowContext(ctx, `SELECT tier FROM account_node_links WHERE account_id = ? AND pubkey = ? AND status = 'active'`,
		aid, pk).Scan(&ownTier); err != nil && err != sql.ErrNoRows {
		return err
	}
	if ownTier == account.TierVerified {
		return errAlreadyOwner
	}
	total, selfReported, err := activeOwners(ctx, tx, pk)
	if err != nil {
		return err
	}
	if ownTier == account.TierSelfReported {
		total--
		selfReported--
	}
	if total >= l.MaxOwnersPerNode && selfReported <= 0 {
		return errNodeFull
	}
	return nil
}

// linkAdminLogin applies an admin-login link (#1018 M2b, owner decision
// 2026-12-02) inside tx: the account logged in to the node as admin, as its
// browser reports, so the link is self-reported. The bounds of a code apply
// (a repeater or room heard here, the account's linked nodes, the node's new
// owners per day and its cap), except that it never evicts anyone: only a
// verified proof does, and that an account whose own link to the node
// ended in the last 24 h waits out the day. A repeat adds nothing; a
// verified owner is told so.
func linkAdminLogin(ctx context.Context, tx *sql.Tx, cmd account.Command, l account.Limits, nowMs int64) error {
	aid, pk := cmd.AccountID, cmd.PubKey
	var role sql.NullString
	err := tx.QueryRowContext(ctx, `SELECT role FROM nodes WHERE public_key = ?`, pk).Scan(&role)
	// A companion has no admin login, so a companion Scout is not linked
	// this way (account/scout.go): scout false.
	if err == sql.ErrNoRows || (err == nil && !account.LinkableRole(role.String, false)) {
		return errNotLinkable
	}
	if err != nil {
		return err
	}
	var ownTier string
	if err := tx.QueryRowContext(ctx, `SELECT tier FROM account_node_links WHERE account_id = ? AND pubkey = ? AND status = 'active'`,
		aid, pk).Scan(&ownTier); err != nil && err != sql.ErrNoRows {
		return err
	}
	switch ownTier {
	case account.TierVerified:
		return errAlreadyOwner
	case account.TierSelfReported:
		return nil
	}
	// A day's cooldown after the account's own link to the node ended
	// (review PR#1067 F2): leaving and linking again in a loop would send
	// the other owners a notice each way, and no proof is needed here.
	var ended int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_node_links
		WHERE account_id = ? AND pubkey = ? AND status != 'active' AND ended_at > ?`, aid, pk, nowMs-dayMs).Scan(&ended); err != nil {
		return err
	}
	if ended > 0 {
		return errRelinkTooSoon
	}
	var owned, pending int
	if err := tx.QueryRowContext(ctx, `SELECT
		(SELECT COUNT(*) FROM account_node_links WHERE account_id = ?1 AND status = 'active'),
		(SELECT COUNT(*) FROM account_proofs WHERE account_id = ?1 AND kind = 'link' AND status = 'pending' AND expires_at >= ?2)`,
		aid, nowMs).Scan(&owned, &pending); err != nil {
		return err
	}
	if owned+pending >= l.MaxLinkedNodes {
		return errTooManyLinkedNodes
	}
	var recent int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(DISTINCT account_id) FROM account_node_links
		WHERE pubkey = ? AND account_id != ? AND created_at > ?`, pk, aid, nowMs-dayMs).Scan(&recent); err != nil {
		return err
	}
	if recent >= l.NewOwnersPerNodePerDay {
		return errNodeRate
	}
	total, _, err := activeOwners(ctx, tx, pk)
	if err != nil {
		return err
	}
	if total >= l.MaxOwnersPerNode {
		return errNodeFull
	}
	linkID, err := account.NewID()
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO account_node_links
		(link_id, account_id, pubkey, tier, method, status, reported_perms, reported_fw, created_at)
		VALUES (?, ?, ?, 'self_reported', 'admin_login', 'active', ?, ?, ?)`, linkID, aid, pk, *cmd.Perms, nullInt(cmd.FwLevel), nowMs); err != nil {
		return err
	}
	if err := carryObjections(ctx, tx, aid, pk, linkID); err != nil {
		return err
	}
	return noticeOtherOwners(ctx, tx, pk, aid, notice{kind: account.NoticeCoOwnerAdded, linkID: linkID, tier: account.TierSelfReported}, nowMs)
}

// nullInt is p as a nullable column, like nullString.
func nullInt(p *int) sql.NullInt64 {
	if p == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: int64(*p), Valid: true}
}

// checkGen refuses a command for an account that is gone or whose session
// generation moved on.
func checkGen(ctx context.Context, q queryer, cmd account.Command) error {
	var gen int64
	err := q.QueryRowContext(ctx, `SELECT session_gen FROM accounts WHERE account_id = ?`, cmd.AccountID).Scan(&gen)
	if err == sql.ErrNoRows {
		return errAccountNotFound
	}
	if err != nil {
		return err
	}
	if gen != cmd.Gen {
		return errSessionEnded
	}
	return nil
}

// applyLinkWrite applies an account's link op inside tx (the account and
// its generation are checked). Every statement is scoped to the sender's
// account: none of them ends another account's link.
func applyLinkWrite(ctx context.Context, tx *sql.Tx, cmd account.Command, l account.Limits, nowMs int64) error {
	aid := cmd.AccountID
	switch cmd.Op {
	case account.OpLinkAdminLogin:
		return linkAdminLogin(ctx, tx, cmd, l, nowMs)
	case account.OpLeave:
		var linkID string
		err := tx.QueryRowContext(ctx, `SELECT link_id FROM account_node_links WHERE account_id = ? AND pubkey = ? AND status = 'active'`,
			aid, cmd.PubKey).Scan(&linkID)
		if err == sql.ErrNoRows {
			return nil // nothing to leave
		}
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE account_node_links SET status = 'left', ended_at = ?, ended_by = 'owner'
			WHERE link_id = ? AND account_id = ?`, nowMs, linkID, aid); err != nil {
			return err
		}
		return noticeOtherOwners(ctx, tx, cmd.PubKey, aid, notice{kind: account.NoticeCoOwnerLeft, linkID: linkID}, nowMs)
	case account.OpLinkVisibility:
		// Either tier opts in (#1114 owner decision 1). The consent is the
		// label the opt-in was given under: only account.ConsentOwnerList
		// lists the link in the public owner list; an opt-out clears it
		// (Validate refuses a label on one). The node page's "N verified
		// owners" still counts verified links only (the server's
		// readPublicOwners).
		res, err := tx.ExecContext(ctx, `UPDATE account_node_links SET show_public = ?, show_public_consent = ?
			WHERE account_id = ? AND pubkey = ? AND status = 'active'`, boolInt(*cmd.ShowPublic), cmd.Consent, aid, cmd.PubKey)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errNotAnOwner
		}
		return nil
	case account.OpNoticesRead:
		_, err := tx.ExecContext(ctx, `UPDATE account_notices SET read_at = ?1 WHERE account_id = ?2 AND read_at IS NULL
			AND created_at <= (SELECT created_at FROM account_notices WHERE notice_id = ?3 AND account_id = ?2)`, nowMs, aid, cmd.NoticeID)
		return err
	case account.OpObject:
		var pk string
		err := tx.QueryRowContext(ctx, account.ObjectableLinkSQL, cmd.LinkID, aid, nowMs, l.ObjectionWindow.Milliseconds()).Scan(&pk)
		if err == sql.ErrNoRows {
			return errCannotObject
		}
		if err != nil {
			return err
		}
		var open, same int
		if err := tx.QueryRowContext(ctx, account.OpenObjectionsSQL, cmd.LinkID, aid).Scan(&open, &same); err != nil {
			return err
		}
		if same > 0 {
			return errAlreadyObjected
		}
		if open >= account.MaxOpenObjectionsPerAccount {
			return errTooManyObjections
		}
		id, err := account.NewID()
		if err != nil {
			return err
		}
		var note interface{}
		if cmd.Note != nil {
			note = *cmd.Note
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO link_objections (objection_id, link_id, by_account, reason, note, status, created_at)
			VALUES (?, ?, ?, ?, ?, 'open', ?)`, id, cmd.LinkID, aid, cmd.Reason, note, nowMs); err != nil {
			return err
		}
		var objected string
		if err := tx.QueryRowContext(ctx, `SELECT account_id FROM account_node_links WHERE link_id = ?`, cmd.LinkID).Scan(&objected); err != nil {
			return err
		}
		return addNotice(ctx, tx, notice{account: objected, kind: account.NoticeObjectionOpened, pubkey: pk, linkID: cmd.LinkID}, nowMs)
	case account.OpObjectionWithdraw:
		res, err := tx.ExecContext(ctx, `UPDATE link_objections SET status = 'withdrawn', decided_at = ?
			WHERE objection_id = ? AND by_account = ? AND status = 'open'`, nowMs, cmd.ObjectionID, aid)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errObjectionNotOpen
		}
		return nil
	}
	return account.ErrInvalidCommand
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// applyAdminLink applies an administrator op in one transaction.
func (s *Store) applyAdminLink(ctx context.Context, cmd account.Command, nowMs int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	switch cmd.Op {
	case account.OpAdminLinkRemove:
		if err := adminRemoveLink(ctx, tx, cmd.LinkID, nowMs); err != nil {
			return err
		}
	case account.OpAdminObjectionDecide:
		var linkID, by string
		err := tx.QueryRowContext(ctx, `SELECT link_id, by_account FROM link_objections WHERE objection_id = ? AND status = 'open'`,
			cmd.ObjectionID).Scan(&linkID, &by)
		if err == sql.ErrNoRows {
			return errObjectionNotOpen
		}
		if err != nil {
			return err
		}
		var active int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_node_links WHERE link_id = ? AND status = 'active'`, linkID).Scan(&active); err != nil {
			return err
		}
		if cmd.Decision == account.ObjectionUpheld && active > 0 {
			// Removing the link upholds every open objection to it,
			// this one included, and tells each objector.
			if err := adminRemoveLink(ctx, tx, linkID, nowMs); err != nil {
				return err
			}
			break
		}
		if err := decideObjections(ctx, tx, `objection_id = ?`, cmd.ObjectionID, cmd.Decision, nowMs); err != nil {
			return err
		}
	default:
		return account.ErrInvalidCommand
	}
	return tx.Commit()
}

// adminRemoveLink ends an active link (ended_by admin), deletes the owner's
// successions naming the node (#1340), upholds its open objections and
// tells the owner, the objectors and the other owners.
func adminRemoveLink(ctx context.Context, tx *sql.Tx, linkID string, nowMs int64) error {
	var owner, pk string
	err := tx.QueryRowContext(ctx, `SELECT account_id, pubkey FROM account_node_links WHERE link_id = ? AND status = 'active'`, linkID).Scan(&owner, &pk)
	if err == sql.ErrNoRows {
		return errLinkNotActive
	}
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE account_node_links SET status = 'removed', ended_at = ?, ended_by = 'admin' WHERE link_id = ?`,
		nowMs, linkID); err != nil {
		return err
	}
	// #1340 owner decision 5: the owner's records naming the node go with
	// the administrator's removal (leaving keeps them).
	if err := deleteSuccessionsOf(ctx, tx, owner, pk); err != nil {
		return err
	}
	if err := addNotice(ctx, tx, notice{account: owner, kind: account.NoticeLinkRemovedByAdmin, pubkey: pk, linkID: linkID}, nowMs); err != nil {
		return err
	}
	if err := decideObjections(ctx, tx, `link_id = ?`, linkID, account.ObjectionUpheld, nowMs); err != nil {
		return err
	}
	return noticeOtherOwners(ctx, tx, pk, owner, notice{kind: account.NoticeCoOwnerLeft, linkID: linkID}, nowMs)
}

// decideObjections closes the open objections matching where (one column
// = arg) with decision and tells each objector.
func decideObjections(ctx context.Context, tx *sql.Tx, where, arg, decision string, nowMs int64) error {
	rows, err := tx.QueryContext(ctx, `SELECT o.objection_id, o.by_account, l.pubkey, o.link_id FROM link_objections o
		JOIN account_node_links l ON l.link_id = o.link_id WHERE o.status = 'open' AND o.`+where, arg)
	if err != nil {
		return err
	}
	type decided struct{ id, by, pk, link string }
	var list []decided
	for rows.Next() {
		var d decided
		if err := rows.Scan(&d.id, &d.by, &d.pk, &d.link); err != nil {
			rows.Close()
			return err
		}
		list = append(list, d)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, d := range list {
		if _, err := tx.ExecContext(ctx, `UPDATE link_objections SET status = ?, decided_at = ? WHERE objection_id = ?`, decision, nowMs, d.id); err != nil {
			return err
		}
		if err := addNotice(ctx, tx, notice{account: d.by, kind: account.NoticeObjectionDecided, pubkey: d.pk, linkID: d.link, outcome: decision}, nowMs); err != nil {
			return err
		}
	}
	return nil
}

// deleteAccountLinks removes the links, notices and objections of the
// accounts selected by sel (a SELECT of account ids), inside tx, after
// telling the other owners of their active links that a co-owner left.
func deleteAccountLinks(ctx context.Context, tx *sql.Tx, sel string, nowMs int64, args ...interface{}) error {
	// One notice per other owner and node; the ids are random like every
	// other notice's.
	notify := `INSERT INTO account_notices (notice_id, account_id, kind, pubkey, link_id, created_at)
		SELECT lower(hex(randomblob(16))), o.account_id, 'co_owner_left', l.pubkey, l.link_id, ?
		FROM account_node_links l JOIN account_node_links o ON o.pubkey = l.pubkey AND o.status = 'active'
		WHERE l.status = 'active' AND l.account_id IN (` + sel + `) AND o.account_id NOT IN (` + sel + `)`
	if _, err := tx.ExecContext(ctx, notify, append(append([]interface{}{nowMs}, args...), args...)...); err != nil {
		return err
	}
	// The notified accounts keep their newest MaxNoticesPerAccount notices,
	// as addNotice does for one (review PR#1062 N2): one statement for all
	// of them, before the links that name them are deleted.
	trim := `DELETE FROM account_notices WHERE notice_id IN (SELECT notice_id FROM (
		SELECT notice_id, ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY created_at DESC, notice_id DESC) AS rn
		FROM account_notices WHERE account_id IN (SELECT o.account_id
			FROM account_node_links l JOIN account_node_links o ON o.pubkey = l.pubkey AND o.status = 'active'
			WHERE l.status = 'active' AND l.account_id IN (` + sel + `) AND o.account_id NOT IN (` + sel + `))
	) WHERE rn > ?)`
	if _, err := tx.ExecContext(ctx, trim, append(append(append([]interface{}{}, args...), args...), account.MaxNoticesPerAccount)...); err != nil {
		return err
	}
	for _, q := range []string{
		`DELETE FROM link_objections WHERE by_account IN (` + sel + `)`,
		`DELETE FROM link_objections WHERE link_id IN (SELECT link_id FROM account_node_links WHERE account_id IN (` + sel + `))`,
		`DELETE FROM account_notices WHERE account_id IN (` + sel + `)`,
		`DELETE FROM account_node_links WHERE account_id IN (` + sel + `)`,
	} {
		if _, err := tx.ExecContext(ctx, q, args...); err != nil {
			return err
		}
	}
	return nil
}

// pruneLinks applies the node-link retention inside tx: notices older than
// NoticeRetentionDays, and ended links and decided objections older than
// LinkHistoryRetentionDays. Active links and open objections are kept.
func pruneLinks(ctx context.Context, tx *sql.Tx, nowMs int64) error {
	noticeCutoff := nowMs - account.NoticeRetentionDays*dayMs
	historyCutoff := nowMs - account.LinkHistoryRetentionDays*dayMs
	for _, q := range []struct {
		sql    string
		cutoff int64
	}{
		{`DELETE FROM account_notices WHERE created_at < ?`, noticeCutoff},
		{`DELETE FROM link_objections WHERE status != 'open' AND decided_at < ?`, historyCutoff},
		{`DELETE FROM link_objections WHERE link_id IN (SELECT link_id FROM account_node_links WHERE status != 'active' AND ended_at < ?)`, historyCutoff},
		{`DELETE FROM account_node_links WHERE status != 'active' AND ended_at < ?`, historyCutoff},
	} {
		if _, err := tx.ExecContext(ctx, q.sql, q.cutoff); err != nil {
			return err
		}
	}
	return nil
}

// reloadLinks reads the pending link codes, bounded by MaxPendingLinks.
func (r *accountRunner) reloadLinks(ctx context.Context, nowMs int64) (pendingCodes[pendingLink], error) {
	rows, err := r.store.db.QueryContext(ctx, `SELECT request_id, pubkey, code, expires_at FROM account_proofs
		WHERE kind = 'link' AND status = 'pending' AND expires_at >= ?
		ORDER BY created_at LIMIT ?`, nowMs, r.limits.MaxPendingLinks)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	next := pendingCodes[pendingLink]{}
	for rows.Next() {
		var pl pendingLink
		var pubkey string
		if err := rows.Scan(&pl.id, &pubkey, &pl.code, &pl.expiresAt); err != nil {
			return nil, err
		}
		next[pubkey] = append(next[pubkey], pl)
	}
	return next, rows.Err()
}
