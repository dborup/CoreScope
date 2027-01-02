package main

// Owner accounts (#1018 M1) — the writer side.
//
// The read-only server issues a sign-in code bound to one companion public
// key as a command file in the account queue, and queues every account write
// the same way. This file stores them, proves sign-ins at advert ingest,
// creates the session key file and applies the writes.
//
// Sign-in proof: an advert that is new (not a re-received copy: same content
// hash), whose ed25519 signature verified, and whose type is ADV_TYPE_CHAT (a
// companion, firmware src/helpers/AdvertDataHelpers.h:8; BaseChatMesh builds
// its self advert with that type, src/helpers/BaseChatMesh.cpp:21-41) is
// looked up by its full public key in a bounded in-memory map; a pending code
// found as a whole token in the on-air part of its name proves the sign-in
// and is used up. A repeater, room or sensor advert never signs in (owner
// decision 2), whatever its name carries. The on-air part is
// antennaclaim.NameBudget of the advert's own flags: 31 bytes for a
// companion without a position, 23 with one (firmware
// src/helpers/AdvertDataHelpers.cpp:4-29, MAX_ADVERT_DATA_SIZE in
// src/MeshCore.h:12).
//
// Why nobody else can prove it, and why seeing the code on air is useless:
// the signature covers the name (src/Mesh.cpp:404-437); the code is drawn from
// crypto/rand after it was issued; a replayed advert is never new; and the
// session is only handed to the browser that holds the redeem secret, whose
// hash alone is stored here.
//
// Sign-in by signature (#1170 M2) never reaches this file: the server
// checks the signature and signs a companion that is already on an account
// in by itself, with no command and no write. A signature never creates an
// account (owner decision 2026-12-05); #1018 M1b's login-signed op is gone,
// so an old queued file of it is refused by Validate as an unknown op.
//
// Writes carry the session generation of the token that asked for them; a
// command whose generation is no longer the account's is refused, so nothing
// queued before "sign out everywhere" or a delete applies after it. A proof
// records the generation it was proven under (proven_gen) and, once the
// server redeemed it, when (redeemed_at, OpRedeem): the server refuses a
// proof that was redeemed or whose generation has moved on.

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// User-facing outcomes, returned verbatim in the request status.
var (
	errTooManyLogins     = errors.New("too many sign-ins are waiting, please try again later")
	errTooManyKeyLogins  = errors.New("this companion already has the maximum number of sign-ins waiting")
	errAccountNotFound   = errors.New("account not found")
	errSessionEnded      = errors.New("this session has ended, please sign in again")
	errTooManyMyNodes    = errors.New("the list has reached its maximum number of nodes")
	errAccountReqExpired = errors.New("the request expired before it could be processed")
	errAccountStorage    = errors.New("the request could not be saved")
	errChallengeUsed     = errors.New("this challenge was used already, please try again")
)

// pendingLogin is one code waiting for its companion's advert: a sign-in,
// or adding the companion to a signed-in account (kind
// account.ProofKindIdentity, #1129). Both prove the same way.
type pendingLogin struct {
	id        string
	kind      string // account.ProofKindLogin or account.ProofKindIdentity
	code      string
	expiresAt int64 // Unix ms
}

func (pl pendingLogin) pendingID() string       { return pl.id }
func (pl pendingLogin) pendingCode() string     { return pl.code }
func (pl pendingLogin) pendingExpiresAt() int64 { return pl.expiresAt }

type accountRunner struct {
	store  *Store
	queue  *channelregistry.Queue
	limits account.Limits
	now    func() time.Time
	// blacklisted reports a key in nodeBlacklist (nil: none). An add of a
	// blacklisted companion is refused when it is proven (#1129).
	blacklisted func(pubkey string) bool
	// observerBlacklisted reports a key in observerBlacklist (nil: none).
	// A succession naming one is refused, as the server refuses it (#1340).
	observerBlacklisted func(pubkey string) bool

	mu sync.Mutex
	// pending maps a companion key to its pending sign-ins: at most
	// MaxPendingPerKey each and MaxPendingLogins in all, both enforced at
	// insert. A new code goes in just before its commit (logins, #1999);
	// rebuilt from the table after every pass that changed it.
	pending pendingCodes[pendingLogin]
	// links maps a node key to its pending link codes (#1018 M2a): at most
	// MaxPendingLinksPerNode each and MaxPendingLinks in all, enforced at
	// insert; filled and rebuilt as pending is (linkCodes).
	links  pendingCodes[pendingLink]
	loaded bool
	// passkeys is accounts.passkeys.enabled (#1170): a passkey-add is
	// refused while it is off; removing or recording use still applies.
	passkeys bool
	// snapshot is the daily owner snapshot's config (#1114 M4b); nil while
	// owner accounts are off, and then no snapshot is written.
	snapshot *ownerSnapshotConfig
}

// logins is the sign-in matcher a new sign-in or add-companion code is
// committed into; linkCodes the node-link one (#1999).
func (r *accountRunner) logins() codeBook[pendingLogin] {
	return codeBook[pendingLogin]{&r.mu, &r.pending}
}

func (r *accountRunner) linkCodes() codeBook[pendingLink] {
	return codeBook[pendingLink]{&r.mu, &r.links}
}

// isBlacklisted reports whether pubkey is in nodeBlacklist.
func (r *accountRunner) isBlacklisted(pubkey string) bool {
	return r.blacklisted != nil && r.blacklisted(pubkey)
}

// isSuccessionBlacklisted reports whether pubkey is in nodeBlacklist or
// observerBlacklist: the server's pre-check reads the same two lists
// (#1340 owner decision 2).
func (r *accountRunner) isSuccessionBlacklisted(pubkey string) bool {
	return r.isBlacklisted(pubkey) || (r.observerBlacklisted != nil && r.observerBlacklisted(pubkey))
}

func newAccountRunner(store *Store, cfg *account.Config) *accountRunner {
	return &accountRunner{
		store:    store,
		queue:    channelregistry.NewQueue(account.QueueDir(store.path)),
		limits:   cfg.Limits(),
		passkeys: cfg.PasskeysRequested(),
		now:      time.Now,
		pending:  pendingCodes[pendingLogin]{},
		links:    pendingCodes[pendingLink]{},
	}
}

// accountLoadOrCreateKey makes sure the session key file exists next to the
// database: 32 bytes from crypto/rand, mode 0600, written atomically. An
// existing file is kept, and tightened to 0600 if it was looser. The key is
// never logged.
func accountLoadOrCreateKey(dbPath string) error {
	p := account.KeyPath(dbPath)
	info, err := os.Stat(p)
	if err == nil {
		if info.Size() < account.KeyLen {
			return account.ErrKeyTooShort
		}
		if info.Mode().Perm() != 0o600 {
			return os.Chmod(p, 0o600)
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	key := make([]byte, account.KeyLen)
	if _, err := rand.Read(key); err != nil {
		return err
	}
	return writeFileAtomic0600(p, key)
}

// observeAdvert is the ingest hook, called for every advert after it was
// stored. Cost on the hot path: a nil check, the advert's type and, only
// for a companion advert while sign-ins wait, one O(1) map lookup and a scan
// of at most MaxPendingPerKey codes over at most 32 bytes.
func (r *accountRunner) observeAdvert(p *Payload, hash string, isNew bool) {
	if r == nil || !isNew || p == nil || p.SignatureValid == nil || !*p.SignatureValid || p.Flags == nil || !p.Flags.Chat {
		return
	}
	pubkey := strings.ToLower(p.PubKey)
	budget := antennaclaim.NameBudget(p.Flags.HasLocation, p.Flags.HasFeat1, p.Flags.HasFeat2)
	pl, ok := r.match(pubkey, p.Name, budget)
	if !ok {
		return
	}
	prove, what := r.store.proveLogin, "sign-in"
	if pl.kind == account.ProofKindIdentity {
		prove, what = r.proveIdentity, "companion"
	}
	proved, err := prove(context.Background(), pl.id, pubkey, hash, r.now().UnixMilli())
	if err != nil {
		r.restore(pubkey, pl)
		log.Printf("[accounts] proving %s %s failed: %v", what, pl.id, err)
		return
	}
	if proved {
		log.Printf("[accounts] %s %s proven", what, pl.id)
	}
}

// match finds and removes the pending sign-in of pubkey whose code is a
// whole token within the first budget bytes of name.
func (r *accountRunner) match(pubkey, name string, budget int) (pendingLogin, bool) {
	nowMs := r.now().UnixMilli()
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pending.take(pubkey, name, budget, nowMs, nil)
}

func (r *accountRunner) restore(pubkey string, pl pendingLogin) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pending.put(pubkey, pl)
}

// proveLogin records the proof of a pending sign-in and creates the account
// of the companion, or refreshes its last sign-in. Returns false when the
// sign-in was no longer pending or had expired, or when its key is blocked
// as a Scout's (the code then expires).
func (s *Store) proveLogin(ctx context.Context, id, pubkey, hash string, nowMs int64) (bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var stored string
	err = tx.QueryRowContext(ctx, `SELECT pubkey FROM account_proofs
		WHERE request_id = ? AND kind = 'login' AND status = 'pending' AND expires_at >= ?`, id, nowMs).Scan(&stored)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if stored != pubkey { // the map and the table disagree: never cross keys
		return false, nil
	}
	// A key that became a Scout's since the code (the server refuses one
	// before a code) is not signed in: the code expires, as a code add's
	// does (proveIdentity), so no account is made with it as its only
	// companion. The redeem would refuse it too.
	scout, err := scoutSince(ctx, tx, pubkey, account.ScoutSignInCutoff(nowMs))
	if err != nil {
		return false, err
	}
	if scout {
		if _, err := tx.ExecContext(ctx, `UPDATE account_proofs SET status = 'expired' WHERE request_id = ? AND status = 'pending'`, id); err != nil {
			return false, err
		}
		return false, tx.Commit()
	}
	aid, gen, err := signInAccount(ctx, tx, pubkey, nowMs)
	if err != nil {
		return false, err
	}
	// proven_gen binds the proof to this generation: a sign-out everywhere
	// before the redeem makes it useless (#1020 review F2).
	if _, err := tx.ExecContext(ctx, `UPDATE account_proofs SET status = 'proven', proven_at = ?, proof_hash = ?, account_id = ?, proven_gen = ?
		WHERE request_id = ? AND status = 'pending'`, nowMs, hash, aid, gen, id); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

// signInAccount returns the account of the companion pubkey and its session
// generation inside q (a transaction): the lookup goes pubkey →
// account_identities → account (#1129), so any of the account's companions
// lands on the same account. An unknown companion creates a new account
// with it as the first companion; a known one refreshes the account's and
// the companion's last sign-in. Three statements either way, one indexed
// lookup among them. Used by the advert proof with the code
// (proveLogin), the only way an account is created.
func signInAccount(ctx context.Context, q queryer, pubkey string, nowMs int64) (string, int64, error) {
	var aid, iid string
	gen := int64(1) // a new account's first generation (the column default)
	err := q.QueryRowContext(ctx, `SELECT a.account_id, a.session_gen, i.identity_id FROM account_identities i
		JOIN accounts a ON a.account_id = i.account_id WHERE i.pubkey = ?`, pubkey).Scan(&aid, &gen, &iid)
	switch {
	case err == sql.ErrNoRows:
		if aid, err = account.NewID(); err != nil {
			return "", 0, err
		}
		if iid, err = account.NewID(); err != nil {
			return "", 0, err
		}
		if _, err := q.ExecContext(ctx, `INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, ?, ?)`, aid, nowMs, nowMs); err != nil {
			return "", 0, err
		}
		if _, err := q.ExecContext(ctx, `INSERT INTO account_identities (identity_id, account_id, pubkey, added_at, last_login_at)
			VALUES (?, ?, ?, ?, ?)`, iid, aid, pubkey, nowMs, nowMs); err != nil {
			return "", 0, err
		}
	case err != nil:
		return "", 0, err
	default:
		if _, err := q.ExecContext(ctx, `UPDATE accounts SET last_login_at = ? WHERE account_id = ?`, nowMs, aid); err != nil {
			return "", 0, err
		}
		if _, err := q.ExecContext(ctx, `UPDATE account_identities SET last_login_at = ? WHERE identity_id = ?`, nowMs, iid); err != nil {
			return "", 0, err
		}
	}
	return aid, gen, nil
}

// insertLogin stores a new pending sign-in, or reports the stored status of
// a replayed command. A sign-in over a cap is refused; it never evicts
// another, so a stranger cannot cancel the owner's. The code is in book
// before the row can be seen (#1999).
func (s *Store) insertLogin(ctx context.Context, cmd account.Command, l account.Limits, nowMs int64, book codeBook[pendingLogin]) (string, error) {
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
	if err := checkPendingCaps(ctx, tx, cmd.PubKey, l, nowMs); err != nil {
		return "", err
	}
	created := cmd.CreatedAt
	if created <= 0 {
		created = nowMs
	}
	pl := pendingLogin{id: cmd.RequestID, kind: account.ProofKindLogin, code: cmd.Code, expiresAt: created + l.LoginTTL.Milliseconds()}
	if _, err := tx.ExecContext(ctx, `INSERT INTO account_proofs
		(request_id, kind, pubkey, code, redeem_hash, status, created_at, expires_at)
		VALUES (?, 'login', ?, ?, ?, 'pending', ?, ?)`,
		pl.id, cmd.PubKey, pl.code, cmd.RedeemHash, created, pl.expiresAt); err != nil {
		return "", err
	}
	return account.StatusPending, book.commit(tx, pendingCodes[pendingLogin]{cmd.PubKey: {pl}})
}

// checkPendingCaps refuses a new code for the companion pubkey when the
// sign-in map is full: sign-in and add-companion codes (#1129) share it,
// MaxPendingLogins in all and MaxPendingPerKey per companion. A code over a
// cap is refused; it never evicts another, so a stranger cannot cancel the
// owner's.
func checkPendingCaps(ctx context.Context, q queryer, pubkey string, l account.Limits, nowMs int64) error {
	var total, forKey int
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(pubkey = ?), 0) FROM account_proofs
		WHERE kind IN ('login', 'identity') AND status = 'pending' AND expires_at >= ?`, pubkey, nowMs).Scan(&total, &forKey); err != nil {
		return err
	}
	if total >= l.MaxPendingLogins {
		return errTooManyLogins
	}
	if forKey >= l.MaxPendingPerKey {
		return errTooManyKeyLogins
	}
	return nil
}

// applyAccountWrite runs one account write in a transaction, after checking
// that the account exists and that the command's generation is current.
// favOff is what turning favorites off deleted (#342 M2), else nil.
func (s *Store) applyAccountWrite(ctx context.Context, cmd account.Command, l account.Limits, nowMs int64) (*account.FavoritesOff, error) {
	var dropped []string // photos a station edit deleted (#1017 M5)
	var favOff *account.FavoritesOff
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := checkGen(ctx, tx, cmd); err != nil {
		return nil, err
	}
	aid := cmd.AccountID
	switch cmd.Op {
	case account.OpMyNodesSet:
		if len(cmd.Nodes) > l.MaxMyNodes {
			return nil, errTooManyMyNodes
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM account_my_nodes WHERE account_id = ?`, aid); err != nil {
			return nil, err
		}
		for _, n := range cmd.Nodes {
			if err := insertMyNode(ctx, tx, aid, n, nowMs); err != nil {
				return nil, err
			}
		}
	case account.OpMyNodeAdd:
		n := cmd.Nodes[0]
		var have, count int
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(SUM(pubkey = ?), 0), COUNT(*) FROM account_my_nodes WHERE account_id = ?`,
			n.PubKey, aid).Scan(&have, &count); err != nil {
			return nil, err
		}
		if have > 0 {
			break
		}
		if count >= l.MaxMyNodes {
			return nil, errTooManyMyNodes
		}
		if err := insertMyNode(ctx, tx, aid, n, nowMs); err != nil {
			return nil, err
		}
	case account.OpMyNodeRemove:
		if _, err := tx.ExecContext(ctx, `DELETE FROM account_my_nodes WHERE account_id = ? AND pubkey = ?`, aid, cmd.PubKey); err != nil {
			return nil, err
		}
	case account.OpProfileSet:
		// #1186: show_name_public is the opt-in to show the name on the
		// public owner list. A write without it keeps it; clearing the name
		// turns it off, so a later name is never shown without a new opt-in.
		// A nil ShowNamePublic is bound as NULL (database/sql), so
		// COALESCE keeps the stored flag.
		if _, err := tx.ExecContext(ctx, `UPDATE accounts SET display_name = ?1,
			show_name_public = CASE WHEN ?1 IS NULL THEN 0 ELSE COALESCE(?2, show_name_public) END WHERE account_id = ?3`,
			nullString(*cmd.DisplayName), cmd.ShowNamePublic, aid); err != nil {
			return nil, err
		}
	case account.OpRedeem:
		// Records the one redeem a proof allows; the server already refused
		// any other in memory, this keeps it refused after a restart.
		if _, err := tx.ExecContext(ctx, `UPDATE account_proofs SET redeemed_at = ?
			WHERE request_id = ? AND account_id = ? AND kind = 'login' AND status = 'proven' AND redeemed_at IS NULL`,
			nowMs, cmd.ProofID, aid); err != nil {
			return nil, err
		}
	case account.OpSignOutAll:
		if err := endSessions(ctx, tx, aid); err != nil {
			return nil, err
		}
	case account.OpIdentityRemove, account.OpIdentityLabel:
		if err := applyIdentityWrite(ctx, tx, cmd); err != nil {
			return nil, err
		}
	case account.OpPasskeyAdd, account.OpPasskeyRemove, account.OpPasskeyUsed:
		if err := applyPasskeyWrite(ctx, tx, cmd, nowMs); err != nil {
			return nil, err
		}
	case account.OpDelete:
		if err := deleteAccounts(ctx, tx, nowMs, `account_id = ?`, aid); err != nil {
			return nil, err
		}
	case account.OpLinkAdminLogin, account.OpLeave, account.OpLinkVisibility, account.OpNoticesRead, account.OpObject, account.OpObjectionWithdraw:
		if err := applyLinkWrite(ctx, tx, cmd, l, nowMs); err != nil {
			return nil, err
		}
	case account.OpStationSet:
		if dropped, err = applyStationEdit(ctx, tx, cmd, l, nowMs); err != nil {
			return nil, err
		}
	case account.OpAdminKeyReport, account.OpAccessListReport:
		if err := applyAdminReport(ctx, tx, cmd, l.AdminKeysMax, nowMs); err != nil {
			return nil, err
		}
	case account.OpSyncSet, account.OpFavoriteAdd, account.OpFavoriteRemove, account.OpFavoritesAdd:
		if favOff, err = applyFavoriteWrite(ctx, tx, cmd, l, nowMs); err != nil {
			return nil, err
		}
	default:
		return nil, account.ErrInvalidCommand
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.unlinkPhotos(dropped)
	return favOff, nil
}

func insertMyNode(ctx context.Context, tx *sql.Tx, aid string, n account.MyNode, nowMs int64) error {
	added := n.AddedAt
	if added <= 0 || added > nowMs {
		added = nowMs
	}
	_, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO account_my_nodes (account_id, pubkey, name_hint, added_at) VALUES (?, ?, ?, ?)`,
		aid, n.PubKey, nullString(n.Name), added)
	return err
}

// deleteAccounts removes the accounts matching where (on accounts) with
// their lists, proofs, node links, notices, objections and successions
// (#1340), inside tx; the
// other owners of their nodes are told (#1018 M2a). The deletes are
// explicit rather than left to ON DELETE CASCADE alone, except
// account_identities (#1129), which only the cascade removes: the
// ingestor's one write connection always opens with foreign_keys(ON)
// (openStoreWith), and an explicit delete could never be told apart from it.
// The Scout grants the accounts decided stand; only their decided_by is
// emptied.
func deleteAccounts(ctx context.Context, tx *sql.Tx, nowMs int64, where string, args ...interface{}) error {
	sel := `SELECT account_id FROM accounts WHERE ` + where
	if err := deleteAccountLinks(ctx, tx, sel, nowMs, args...); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM account_my_nodes WHERE account_id IN (`+sel+`)`, args...); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM account_proofs WHERE account_id IN (`+sel+`)`, args...); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM account_passkeys WHERE account_id IN (`+sel+`)`, args...); err != nil {
		return err
	}
	for _, t := range []string{"account_admin_keys", "account_access_lists", "account_favorites", "account_node_successions"} {
		if _, err := tx.ExecContext(ctx, `DELETE FROM `+t+` WHERE account_id IN (`+sel+`)`, args...); err != nil {
			return err
		}
	}
	// A Scout's grants stand without the account that decided them: only
	// the record of who did goes (decided_by has no foreign key).
	if _, err := tx.ExecContext(ctx, `UPDATE gateway_scout_grants SET decided_by = NULL WHERE decided_by IN (`+sel+`)`, args...); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `DELETE FROM accounts WHERE `+where, args...)
	return err
}

// expireLogins marks pending sign-ins whose code ran out as expired.
func (s *Store) expireLogins(ctx context.Context, nowMs int64) error {
	_, err := s.db.ExecContext(ctx, `UPDATE account_proofs SET status = 'expired' WHERE status = 'pending' AND expires_at < ?`, nowMs)
	return err
}

// PruneAccounts deletes finished sign-in rows ProofRetention after their
// code ran out, and the accounts without a sign-in since inactiveCutoffMs
// (24 months by default, owner decision 9), with their lists. One
// transaction. Returns the number of accounts removed.
func (s *Store) PruneAccounts(ctx context.Context, nowMs, proofCutoffMs, inactiveCutoffMs int64) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM account_proofs WHERE status != 'pending' AND expires_at < ?`, proofCutoffMs); err != nil {
		return 0, err
	}
	var n int64
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM accounts WHERE last_login_at < ?`, inactiveCutoffMs).Scan(&n); err != nil {
		return 0, err
	}
	if n > 0 {
		if err := deleteAccounts(ctx, tx, nowMs, `last_login_at < ?`, inactiveCutoffMs); err != nil {
			return 0, err
		}
	}
	if err := pruneLinks(ctx, tx, nowMs); err != nil {
		return 0, err
	}
	return n, tx.Commit()
}

// RunOnce applies the waiting commands, expires sign-ins whose code ran out
// and rebuilds the pending map after any change. With nothing to do it lists
// the queue directory and writes nothing.
func (r *accountRunner) RunOnce(ctx context.Context) {
	changed := !r.loaded
	cmds, err := r.queue.PendingValues()
	if err != nil {
		log.Printf("[accounts] list queue failed: %v", err)
	}
	for _, rc := range cmds {
		if rc.Err != nil {
			log.Printf("[accounts] discarding unreadable command %s: %v", rc.Path, rc.Err)
			if err := r.queue.Discard(rc.Path); err != nil {
				log.Printf("[accounts] discard %s failed: %v", rc.Path, err)
			}
			continue
		}
		res := r.apply(ctx, rc.Data)
		res.RequestID = rc.RequestID
		if err := r.queue.CompleteValue(rc.RequestID, res); err != nil {
			log.Printf("[accounts] write result %s failed: %v", rc.RequestID, err)
		}
		changed = true
	}
	nowMs := r.now().UnixMilli()
	if !r.loaded || r.hasExpired(nowMs) {
		if err := r.store.expireLogins(ctx, nowMs); err != nil {
			log.Printf("[accounts] expiry failed: %v", err)
		}
		changed = true
	}
	if changed {
		r.reload(ctx, nowMs)
	}
}

func (r *accountRunner) hasExpired(nowMs int64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pending.anyExpired(nowMs) || r.links.anyExpired(nowMs)
}

// reload rebuilds the pending maps from the table, bounded by
// MaxPendingLogins and MaxPendingLinks.
func (r *accountRunner) reload(ctx context.Context, nowMs int64) {
	rows, err := r.store.db.QueryContext(ctx, `SELECT request_id, kind, pubkey, code, expires_at FROM account_proofs
		WHERE kind IN ('login', 'identity') AND status = 'pending' AND expires_at >= ?
		ORDER BY created_at LIMIT ?`, nowMs, r.limits.MaxPendingLogins)
	if err != nil {
		log.Printf("[accounts] loading pending sign-ins failed: %v", err)
		return
	}
	defer rows.Close()
	next := pendingCodes[pendingLogin]{}
	for rows.Next() {
		var pl pendingLogin
		var pubkey string
		if err := rows.Scan(&pl.id, &pl.kind, &pubkey, &pl.code, &pl.expiresAt); err != nil {
			log.Printf("[accounts] loading pending sign-ins failed: %v", err)
			return
		}
		next[pubkey] = append(next[pubkey], pl)
	}
	if err := rows.Err(); err != nil {
		log.Printf("[accounts] loading pending sign-ins failed: %v", err)
		return
	}
	links, err := r.reloadLinks(ctx, nowMs)
	if err != nil {
		log.Printf("[accounts] loading pending link codes failed: %v", err)
		return
	}
	r.mu.Lock()
	r.pending, r.links, r.loaded = next, links, true
	r.mu.Unlock()
}

func (r *accountRunner) apply(ctx context.Context, data []byte) account.Result {
	nowMs := r.now().UnixMilli()
	res := account.Result{CompletedAt: nowMs}
	fail := func(err error) account.Result {
		res.Status, res.Error = account.RequestError, userFacingAccountError(err)
		return res
	}
	var cmd account.Command
	if err := json.Unmarshal(data, &cmd); err != nil {
		return fail(account.ErrInvalidCommand)
	}
	if err := cmd.Validate(); err != nil {
		return fail(err)
	}
	ttl := r.limits.ResultTTL
	if cmd.Op == account.OpLogin || cmd.Op == account.OpIdentityAdd {
		ttl = r.limits.LoginTTL
	}
	if cmd.CreatedAt > 0 && nowMs-cmd.CreatedAt > ttl.Milliseconds() {
		return fail(errAccountReqExpired)
	}
	if cmd.Op == account.OpPasskeyAdd && !r.passkeys {
		return fail(errPasskeysOff)
	}
	switch {
	case cmd.Op == account.OpLogin || cmd.Op == account.OpLink ||
		cmd.Op == account.OpIdentityAdd || cmd.Op == account.OpIdentityAddSigned:
		var status string
		var err error
		switch cmd.Op {
		case account.OpLogin:
			status, err = r.store.insertLogin(ctx, cmd, r.limits, nowMs, r.logins())
		case account.OpLink:
			status, err = r.store.insertLinks(ctx, cmd, r.limits, nowMs, r.linkCodes())
		case account.OpIdentityAdd:
			status, err = r.store.insertIdentityAdd(ctx, cmd, r.limits, nowMs, r.logins())
		default:
			status, err = r.store.insertSignedIdentity(ctx, cmd, r.limits, nowMs, r.isBlacklisted)
		}
		if err != nil {
			return fail(err)
		}
		res.Status = status
		return res
	case cmd.Op == account.OpSignInTouch:
		if err := r.store.touchSignIn(ctx, cmd, nowMs, r.isBlacklisted); err != nil {
			return fail(err)
		}
	case cmd.Op == account.OpSuccessionAdd || cmd.Op == account.OpSuccessionRemove:
		if err := r.store.applySuccessionWrite(ctx, cmd, r.limits, nowMs, r.isSuccessionBlacklisted); err != nil {
			return fail(err)
		}
	case account.IsAdminOp(cmd.Op):
		if err := r.store.applyAdminLink(ctx, cmd, nowMs); err != nil {
			return fail(err)
		}
	default:
		favOff, err := r.store.applyAccountWrite(ctx, cmd, r.limits, nowMs)
		if err != nil {
			return fail(err)
		}
		res.FavoritesOff = favOff
	}
	res.Status = account.RequestDone
	return res
}

// userFacingAccountError keeps known outcomes readable and hides storage
// details, which are logged instead.
func userFacingAccountError(err error) string {
	switch {
	case errors.Is(err, errTooManyLogins), errors.Is(err, errTooManyKeyLogins), errors.Is(err, errAccountNotFound),
		errors.Is(err, errSessionEnded), errors.Is(err, errTooManyMyNodes), errors.Is(err, errAccountReqExpired),
		errors.Is(err, errChallengeUsed), errors.Is(err, account.ErrInvalidCommand), isLinkOutcome(err), isIdentityOutcome(err), isPasskeyOutcome(err), isAdminKeyOutcome(err), isFavoritesOutcome(err),
		isSuccessionOutcome(err):
		return err.Error()
	}
	log.Printf("[accounts] command failed: %v", err)
	return errAccountStorage.Error()
}

// Prune applies retention to the tables and to this queue's result files.
func (r *accountRunner) Prune(ctx context.Context) {
	now := r.now()
	proofCutoff := now.Add(-account.ProofRetention).UnixMilli()
	inactiveCutoff := now.Add(-r.limits.InactiveAfter).UnixMilli()
	if n, err := r.store.PruneAccounts(ctx, now.UnixMilli(), proofCutoff, inactiveCutoff); err != nil {
		log.Printf("[accounts] retention failed: %v", err)
	} else if n > 0 {
		log.Printf("[accounts] retention removed %d inactive account(s)", n)
	}
	if _, err := r.queue.Prune(now, r.limits.ResultTTL, r.limits.MaxResults); err != nil {
		log.Printf("[accounts] queue prune failed: %v", err)
	}
	r.snapshotOwners(ctx)
}

// Start runs RunOnce every tick and Prune every pruneEvery. The returned func
// stops the loop and waits for it.
func (r *accountRunner) Start(tick, pruneEvery time.Duration) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(tick)
		defer t.Stop()
		lastPrune := time.Time{}
		for {
			r.RunOnce(ctx)
			if time.Since(lastPrune) >= pruneEvery {
				r.Prune(ctx)
				lastPrune = time.Now()
			}
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}
