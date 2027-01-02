package main

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1340 owner M1 — "my new node replaces my old one", the writer side: the
// add needs an active verified link to both keys (owner decision 1), is
// refused for a blacklisted key (decision 2), refuses a loop, a second
// successor or predecessor and anything past accounts.maxSuccessions, all in
// one transaction; leaving a node keeps the record, the administrator's
// removal (directly or by an upheld objection) and deleting the account
// delete it (decision 5). Every advert is signed with a TEST key.

// newSucRig is a link rig whose eight test nodes are known repeaters.
func newSucRig(t *testing.T, cfg *account.Config) *linkRig {
	t.Helper()
	r := newLinkRig(t, cfg)
	for i := range r.nodes {
		r.heard(i, advRepeater)
	}
	return r
}

func (r *linkRig) succession(aid string, old, new int) account.Result {
	r.t.Helper()
	return r.cmd(account.Command{Op: account.OpSuccessionAdd, AccountID: aid, OldPubKey: r.nodes[old].pk, PubKey: r.nodes[new].pk})
}

func (r *linkRig) successions(aid string) map[string]string {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT old_pubkey, new_pubkey FROM account_node_successions WHERE account_id = ?`, aid)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var o, n string
		if err := rows.Scan(&o, &n); err != nil {
			r.t.Fatal(err)
		}
		out[o] = n
	}
	return out
}

func (r *linkRig) successionID(aid string, old int) string {
	r.t.Helper()
	var id string
	if err := r.store.db.QueryRow(`SELECT succession_id FROM account_node_successions WHERE account_id = ? AND old_pubkey = ?`,
		aid, r.nodes[old].pk).Scan(&id); err != nil {
		r.t.Fatalf("succession of %s from node %d: %v", aid, old, err)
	}
	return id
}

func sucDone(t *testing.T, what string, res account.Result) {
	t.Helper()
	if res.Status != account.RequestDone {
		t.Fatalf("%s: %+v", what, res)
	}
}

func sucRefused(t *testing.T, what string, res account.Result, err error) {
	t.Helper()
	if res.Status != account.RequestError || res.Error != err.Error() {
		t.Fatalf("%s: %+v, want %q", what, res, err.Error())
	}
}

// Both keys verified: the record is stored with the links that proved it.
func TestSuccession1340_VerifiedBothStores(t *testing.T) {
	r := newSucRig(t, nil)
	a := r.acct(1)
	r.linked(a, 0)
	r.linked(a, 1)
	sucDone(t, "add", r.succession(a, 0, 1))
	if got := r.successions(a); got[r.nodes[0].pk] != r.nodes[1].pk || len(got) != 1 {
		t.Fatalf("records %v", got)
	}
	var oldLink, newLink string
	if err := r.store.db.QueryRow(`SELECT old_link_id, new_link_id FROM account_node_successions WHERE account_id = ?`, a).Scan(&oldLink, &newLink); err != nil {
		t.Fatal(err)
	}
	if oldLink != r.linkID(a, 0) || newLink != r.linkID(a, 1) {
		t.Errorf("links %s %s", oldLink, newLink)
	}
	// The same add again (a retry) changes nothing and is not an error.
	sucDone(t, "repeat", r.succession(a, 0, 1))
	if n := r.count(`SELECT COUNT(*) FROM account_node_successions`); n != 1 {
		t.Fatalf("%d rows after a repeat", n)
	}
}

// The old node renamed into hiding (the 🚫 prefix) after it was linked can
// still be named as the old key: the account proved it controls it.
func TestSuccession1340_HiddenOldNodeAllowed(t *testing.T) {
	r := newSucRig(t, nil)
	a := r.acct(1)
	r.linked(a, 0)
	r.linked(a, 1)
	r.nodeAdvert(0, advRepeater, "🚫 Mast-Old")
	sucDone(t, "add with a hidden old node", r.succession(a, 0, 1))
}

// Every refusal that would tell whether a node exists, is someone else's or
// is blacklisted gives the one identical answer.
func TestSuccession1340_OneRefusalForEveryUnprovenKey(t *testing.T) {
	r := newSucRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.linked(a, 0)
	r.linked(a, 1)
	r.linked(b, 2)       // another account's node
	r.selfReported(a, 3) // only self-reported
	// node 4 is known, not linked
	r.linked(a, 5)
	r.acc.blacklisted = func(pk string) bool { return pk == r.nodes[5].pk }
	// Review F3 (PR#2008): a key put on the observer blacklist after the
	// server's check is refused here too, in the same transaction.
	r.linked(a, 6)
	r.acc.observerBlacklisted = func(pk string) bool { return pk == r.nodes[6].pk }
	unknown := strings.Repeat("9e", 32)
	cases := map[string]account.Command{
		"another account's node as old": {OldPubKey: r.nodes[2].pk, PubKey: r.nodes[1].pk},
		"another account's node as new": {OldPubKey: r.nodes[0].pk, PubKey: r.nodes[2].pk},
		"self-reported old":             {OldPubKey: r.nodes[3].pk, PubKey: r.nodes[1].pk},
		"self-reported new":             {OldPubKey: r.nodes[0].pk, PubKey: r.nodes[3].pk},
		"an unlinked node":              {OldPubKey: r.nodes[4].pk, PubKey: r.nodes[1].pk},
		"an unknown key":                {OldPubKey: unknown, PubKey: r.nodes[1].pk},
		"a blacklisted old node":        {OldPubKey: r.nodes[5].pk, PubKey: r.nodes[1].pk},
		"a blacklisted new node":        {OldPubKey: r.nodes[0].pk, PubKey: r.nodes[5].pk},
		"an observer-blacklisted old":   {OldPubKey: r.nodes[6].pk, PubKey: r.nodes[1].pk},
		"an observer-blacklisted new":   {OldPubKey: r.nodes[0].pk, PubKey: r.nodes[6].pk},
	}
	for name, c := range cases {
		c.Op, c.AccountID = account.OpSuccessionAdd, a
		sucRefused(t, name, r.cmd(c), errSuccessionRefused)
	}
	// A link that ended no longer proves anything.
	sucDone(t, "leave", r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[0].pk}))
	sucRefused(t, "a node the account left", r.succession(a, 0, 1), errSuccessionRefused)
	if n := r.count(`SELECT COUNT(*) FROM account_node_successions`); n != 0 {
		t.Fatalf("%d rows written by refused adds", n)
	}
}

// A key has one successor and one predecessor per account; a loop is
// refused; a chain is fine.
func TestSuccession1340_ChainsAndLoops(t *testing.T) {
	r := newSucRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	for i := 0; i < 4; i++ {
		r.linked(a, i)
	}
	r.linked(b, 0)
	r.linked(b, 1)
	sucDone(t, "0→1", r.succession(a, 0, 1))
	sucDone(t, "1→2 (a chain)", r.succession(a, 1, 2))
	sucRefused(t, "0→3 (a second successor)", r.succession(a, 0, 3), errSuccessionTaken)
	sucRefused(t, "3→2 (a second predecessor)", r.succession(a, 3, 2), errSuccessionTaken)
	sucRefused(t, "2→0 (a loop of three)", r.succession(a, 2, 0), errSuccessionLoop)
	if got := len(r.successions(a)); got != 2 {
		t.Fatalf("%d records", got)
	}
	// Records are per account: b records the same pair, and the opposite
	// way round, without touching a's.
	sucDone(t, "b: 1→0", r.succession(b, 1, 0))
	sucRefused(t, "b: 0→1 (a loop of two)", r.succession(b, 0, 1), errSuccessionLoop)
	if got := r.successions(a); len(got) != 2 || got[r.nodes[0].pk] != r.nodes[1].pk {
		t.Fatalf("a's records changed: %v", got)
	}
}

// accounts.maxSuccessions is counted in the transaction.
func TestSuccession1340_Cap(t *testing.T) {
	r := newSucRig(t, &account.Config{MaxSuccessions: 2})
	a := r.acct(1)
	for i := 0; i < 6; i++ {
		r.linked(a, i)
	}
	sucDone(t, "first", r.succession(a, 0, 1))
	sucDone(t, "second", r.succession(a, 2, 3))
	res := r.succession(a, 4, 5)
	if res.Status != account.RequestError || res.Error != "you have reached the limit of 2 replacements" {
		t.Fatalf("past the cap: %+v", res)
	}
	// Removing one makes room again.
	sucDone(t, "remove", r.cmd(account.Command{Op: account.OpSuccessionRemove, AccountID: a, SuccessionID: r.successionID(a, 0)}))
	sucDone(t, "third after a remove", r.succession(a, 4, 5))
}

// A command from before a sign-out everywhere never applies.
func TestSuccession1340_StaleGenerationRefused(t *testing.T) {
	r := newSucRig(t, nil)
	a := r.acct(1)
	r.linked(a, 0)
	r.linked(a, 1)
	sucDone(t, "sign out everywhere", r.cmd(account.Command{Op: account.OpSignOutAll, AccountID: a}))
	res := r.succession(a, 0, 1) // Gen 1, the account is at 2 now
	if res.Status != account.RequestError || len(r.successions(a)) != 0 {
		t.Fatalf("a stale generation applied: %+v", res)
	}
}

// Removing names the record by its id and only ever removes the sender's
// own: another account's id changes nothing.
func TestSuccession1340_RemoveOwnOnly(t *testing.T) {
	r := newSucRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	for _, acc := range []string{a, b} {
		r.linked(acc, 0)
		r.linked(acc, 1)
		sucDone(t, "add", r.succession(acc, 0, 1))
	}
	theirs := r.successionID(b, 0)
	sucDone(t, "remove another account's record", r.cmd(account.Command{Op: account.OpSuccessionRemove, AccountID: a, SuccessionID: theirs}))
	if len(r.successions(b)) != 1 || len(r.successions(a)) != 1 {
		t.Fatal("a remove crossed accounts")
	}
	sucDone(t, "remove own", r.cmd(account.Command{Op: account.OpSuccessionRemove, AccountID: a, SuccessionID: r.successionID(a, 0)}))
	if len(r.successions(a)) != 0 || len(r.successions(b)) != 1 {
		t.Fatal("own remove did not apply, or touched the other account")
	}
	sucDone(t, "remove again (nothing left)", r.cmd(account.Command{Op: account.OpSuccessionRemove, AccountID: a, SuccessionID: theirs}))
}

// Owner decision 5: leaving either node keeps the record, also once the
// ended links are past their retention.
func TestSuccession1340_LeavingKeeps(t *testing.T) {
	r := newSucRig(t, nil)
	a := r.acct(1)
	r.linked(a, 0)
	r.linked(a, 1)
	sucDone(t, "add", r.succession(a, 0, 1))
	sucDone(t, "leave old", r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[0].pk}))
	sucDone(t, "leave new", r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[1].pk}))
	r.clock = r.clock.Add(time.Duration(account.LinkHistoryRetentionDays+1) * 24 * time.Hour)
	if _, err := r.store.db.Exec(`UPDATE accounts SET last_login_at = ?`, r.clock.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	r.acc.Prune(context.Background())
	if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ?`, a); n != 0 {
		t.Fatalf("the ended links were not pruned: %d", n)
	}
	if len(r.successions(a)) != 1 {
		t.Fatal("leaving or link retention deleted the record")
	}
}

// The administrator removing the account's link to either node deletes the
// account's records naming it, and nothing of another account's.
func TestSuccession1340_AdminRemovalDeletes(t *testing.T) {
	for _, side := range []int{0, 1} {
		r := newSucRig(t, nil)
		a, b := r.acct(1), r.acct(2)
		for _, acc := range []string{a, b} {
			r.linked(acc, 0)
			r.linked(acc, 1)
			sucDone(t, "add", r.succession(acc, 0, 1))
		}
		r.linked(a, 2)
		r.linked(a, 3)
		sucDone(t, "an unrelated record", r.succession(a, 2, 3))
		sucDone(t, "admin remove", r.cmd(account.Command{Op: account.OpAdminLinkRemove, LinkID: r.linkID(a, side)}))
		if got := r.successions(a); len(got) != 1 || got[r.nodes[2].pk] != r.nodes[3].pk {
			t.Fatalf("side %d: a's records %v", side, got)
		}
		if len(r.successions(b)) != 1 {
			t.Fatalf("side %d: the other account's record was deleted", side)
		}
	}
}

// An upheld objection removes the link, and so the record.
func TestSuccession1340_UpheldObjectionDeletes(t *testing.T) {
	r := newSucRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.linked(b, 0) // b was there first
	r.linked(a, 0)
	r.linked(a, 1)
	sucDone(t, "add", r.succession(a, 0, 1))
	sucDone(t, "object", r.cmd(account.Command{Op: account.OpObject, AccountID: b, LinkID: r.linkID(a, 0), Reason: account.ObjectionNotAnOwner}))
	var obj string
	if err := r.store.db.QueryRow(`SELECT objection_id FROM link_objections WHERE status = 'open'`).Scan(&obj); err != nil {
		t.Fatal(err)
	}
	sucDone(t, "uphold", r.cmd(account.Command{Op: account.OpAdminObjectionDecide, ObjectionID: obj, Decision: account.ObjectionUpheld}))
	if len(r.successions(a)) != 0 {
		t.Fatal("the record outlived an upheld objection")
	}
}

// Deleting the account, and the inactivity prune, delete its records.
func TestSuccession1340_AccountDeletionDeletes(t *testing.T) {
	r := newSucRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	for _, acc := range []string{a, b} {
		r.linked(acc, 0)
		r.linked(acc, 1)
		sucDone(t, "add", r.succession(acc, 0, 1))
	}
	sucDone(t, "delete", r.cmd(account.Command{Op: account.OpDelete, AccountID: a}))
	if n := r.count(`SELECT COUNT(*) FROM account_node_successions WHERE account_id = ?`, a); n != 0 {
		t.Fatalf("%d records outlived the deleted account", n)
	}
	// b goes quiet past accounts.inactiveMonths: the prune deletes it.
	r.clock = r.clock.Add(r.acc.limits.InactiveAfter + 24*time.Hour)
	r.acc.Prune(context.Background())
	if n := r.count(`SELECT COUNT(*) FROM account_node_successions`); n != 0 {
		t.Fatalf("%d records outlived the inactivity prune", n)
	}
}

// An older database (before #1340) gets the table when the ingestor opens
// it, with its accounts and links intact, and the add works on it.
func TestSuccession1340_OlderDatabase(t *testing.T) {
	r := newSucRig(t, nil)
	a := r.acct(1)
	r.linked(a, 0)
	r.linked(a, 1)
	if _, err := r.store.db.Exec(`DROP TABLE account_node_successions`); err != nil {
		t.Fatal(err)
	}
	path := r.store.path
	r.store.Close()
	store, err := OpenStoreWithInterval(path, 300)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	if filepath.Base(store.path) != filepath.Base(path) {
		t.Fatalf("reopened %s", store.path)
	}
	r.store = store
	r.acc.store = store
	store.accounts = r.acc
	if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND status = 'active'`, a); n != 2 {
		t.Fatalf("links after reopening: %d", n)
	}
	sucDone(t, "add on the migrated file", r.succession(a, 0, 1))
}

// Review F4 (PR#2008): repeating an add is a retry only while both links
// still prove it. After the account left either node, the same add is
// refused, not read as done, and the record stays as it was.
func TestSuccession1340_RetryAfterLeavingRefused(t *testing.T) {
	for _, side := range []int{0, 1} {
		r := newSucRig(t, nil)
		a := r.acct(1)
		r.linked(a, 0)
		r.linked(a, 1)
		sucDone(t, "add", r.succession(a, 0, 1))
		sucDone(t, "leave", r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[side].pk}))
		sucRefused(t, "the same add after leaving", r.succession(a, 0, 1), errSuccessionRefused)
		if got := r.successions(a); len(got) != 1 || got[r.nodes[0].pk] != r.nodes[1].pk {
			t.Fatalf("side %d: records %v", side, got)
		}
	}
}

// Review F4 (PR#2008): deleteAccounts removes the records itself, not only
// through the cascade: with foreign keys off (a connection that did not
// turn them on) they still go, and another account's stay.
func TestSuccession1340_DeleteIsExplicit(t *testing.T) {
	r := newSucRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	for _, acc := range []string{a, b} {
		r.linked(acc, 0)
		r.linked(acc, 1)
		sucDone(t, "add", r.succession(acc, 0, 1))
	}
	ctx := context.Background()
	conn, err := r.store.db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys = OFF`); err != nil {
		t.Fatal(err)
	}
	defer conn.ExecContext(ctx, `PRAGMA foreign_keys = ON`)
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := deleteAccounts(ctx, tx, r.clock.UnixMilli(), `account_id = ?`, a); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var mine, theirs int
	conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_node_successions WHERE account_id = ?`, a).Scan(&mine)
	conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_node_successions WHERE account_id = ?`, b).Scan(&theirs)
	if mine != 0 || theirs != 1 {
		t.Fatalf("without the cascade: %d of the deleted account's records left, %d of the other's", mine, theirs)
	}
}
