package main

import (
	"database/sql"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1018 M2b — the one-click link (owner decision 2026-12-02): an admin login
// to the node, made by the owner's browser through their companion, links
// the node to the account as a self-reported owner (method admin_login, the
// login answer's permissions and firmware level kept for the administrator).
// The server cannot check the login, so the link is never verified: it is
// counted against the cap, gives way to a verified proof there, and the
// account's own advert proof upgrades it.

// adminLogin sends an admin-login link for node i from account aid.
func (r *linkRig) adminLogin(aid string, node int) account.Result {
	r.t.Helper()
	perms, fw := account.PermACLAdmin, 2
	return r.cmd(account.Command{Op: account.OpLinkAdminLogin, AccountID: aid, PubKey: r.nodes[node].pk, Perms: &perms, FwLevel: &fw})
}

func TestLinks1018_AdminLoginLinksSelfReported(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(b, 0) // an owner already there is told
	if res := r.adminLogin(a, 0); res.Status != account.RequestDone {
		t.Fatalf("admin login link: %+v", res)
	}
	var tier, method, status string
	var hash sql.NullString
	var perms, fw sql.NullInt64
	if err := r.store.db.QueryRow(`SELECT tier, method, status, proof_hash, reported_perms, reported_fw FROM account_node_links
		WHERE account_id = ? AND pubkey = ?`, a, r.nodes[0].pk).Scan(&tier, &method, &status, &hash, &perms, &fw); err != nil {
		t.Fatal(err)
	}
	if tier != account.TierSelfReported || method != account.MethodAdminLogin || status != account.LinkActive || hash.Valid ||
		perms.Int64 != account.PermACLAdmin || fw.Int64 != 2 {
		t.Fatalf("link %s %s %s hash=%v perms=%v fw=%v", tier, method, status, hash, perms, fw)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ? AND kind = ? AND tier = ?`,
		b, account.NoticeCoOwnerAdded, account.TierSelfReported); n != 1 {
		t.Fatalf("the verified owner got %d notices", n)
	}
	if n := r.notices(a, account.NoticeCoOwnerAdded); n != 0 {
		t.Fatalf("the new owner told about themself: %d", n)
	}
	// No proof row: nothing waits for an advert.
	if n := r.count(`SELECT COUNT(*) FROM account_proofs WHERE account_id = ?`, a); n != 0 {
		t.Fatalf("%d proof rows", n)
	}
}

// A second admin login of the same account adds nothing; a verified owner
// is told it already is one.
func TestLinks1018_AdminLoginOfAnOwner(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.adminLogin(a, 0)
	if res := r.adminLogin(a, 0); res.Status != account.RequestDone {
		t.Fatalf("again: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ?`, a); n != 1 {
		t.Fatalf("%d links after two logins", n)
	}
	r.linked(b, 0)
	if res := r.adminLogin(b, 0); res.Status != account.RequestError || res.Error != errAlreadyOwner.Error() {
		t.Fatalf("verified owner: %+v", res)
	}
	if o := r.owners(0); o[b] != account.TierVerified {
		t.Fatalf("owners %v", o)
	}
}

// Only a repeater or room server heard here can be linked.
func TestLinks1018_AdminLoginOnlyARepeaterOrRoom(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advChat)
	r.heard(1, advSensor)
	r.heard(2, advRoom)
	for _, n := range []int{0, 1, 3} {
		if res := r.adminLogin(a, n); res.Status != account.RequestError || res.Error != errNotLinkable.Error() {
			t.Fatalf("node %d: %+v", n, res)
		}
	}
	if res := r.adminLogin(a, 2); res.Status != account.RequestDone {
		t.Fatalf("room: %+v", res)
	}
}

// At the cap the login is refused: only a verified proof makes another
// self-reported owner give way.
func TestLinks1018_AdminLoginAtTheCap(t *testing.T) {
	r := newLinkRig(t, &account.Config{MaxOwnersPerNode: 2})
	r.heard(0, advRepeater)
	r.linked(r.acct(1), 0)
	r.selfReported(r.acct(2), 0)
	if res := r.adminLogin(r.acct(3), 0); res.Status != account.RequestError || res.Error != errNodeFull.Error() {
		t.Fatalf("at the cap: %+v", res)
	}
	if o := r.owners(0); len(o) != 2 || o[r.acct(2)] != account.TierSelfReported {
		t.Fatalf("owners %v", o)
	}
	// A verified proof at the cap still evicts the newest self-reported.
	r.linked(r.acct(3), 0)
	if o := r.owners(0); len(o) != 2 || o[r.acct(3)] != account.TierVerified {
		t.Fatalf("after a verified proof: %v", o)
	}
}

// The node's daily cap of new owners and the account's cap of linked nodes
// apply as to a code.
func TestLinks1018_AdminLoginLimits(t *testing.T) {
	r := newLinkRig(t, &account.Config{NewOwnersPerNodePerDay: 2, MaxLinkedNodes: 2})
	for i := 0; i < 4; i++ {
		r.heard(i, advRepeater)
	}
	r.adminLogin(r.acct(1), 0)
	r.adminLogin(r.acct(2), 0)
	if res := r.adminLogin(r.acct(3), 0); res.Status != account.RequestError || res.Error != errNodeRate.Error() {
		t.Fatalf("third new owner in a day: %+v", res)
	}
	r.clock = r.clock.Add(24*time.Hour + time.Second)
	if res := r.adminLogin(r.acct(3), 0); res.Status != account.RequestDone {
		t.Fatalf("a day later: %+v", res)
	}
	a := r.acct(4)
	r.adminLogin(a, 1)
	if _, res := r.link(a, linkCode, 2); res.Status != account.StatusPending {
		t.Fatalf("a code: %+v", res)
	}
	if res := r.adminLogin(a, 3); res.Status != account.RequestError || res.Error != errTooManyLinkedNodes.Error() {
		t.Fatalf("one link and one code waiting, a limit of 2: %+v", res)
	}
}

// A queued admin-login link from before a sign-out everywhere does nothing.
func TestLinks1018_AdminLoginAfterSignOutEverywhere(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advRepeater)
	perms := account.PermACLAdmin
	if res := r.cmd(account.Command{Op: account.OpLinkAdminLogin, AccountID: a, Gen: 2, PubKey: r.nodes[0].pk, Perms: &perms}); res.Status != account.RequestError || res.Error != errSessionEnded.Error() {
		t.Fatalf("old generation: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links`); n != 0 {
		t.Fatalf("%d links", n)
	}
}

// The account's own advert proof later makes the self-reported link a
// verified one.
func TestLinks1018_AdminLoginUpgradedByTheCode(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advRepeater)
	r.adminLogin(a, 0)
	r.linked(a, 0)
	if o := r.owners(0); len(o) != 1 || o[a] != account.TierVerified {
		t.Fatalf("owners %v", o)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND method = 'admin_login' AND status = 'upgraded'`, a); n != 1 {
		t.Fatalf("%d upgraded admin-login links", n)
	}
}

// Review PR#1067 F1: self-reported links never use up a node's verified
// budget. Three scripted admin-login links from other accounts must not
// refuse the real owner's advert proof (by rate) or burn their code; the
// admin-login path itself still counts every tier.
func TestLinks1018_SelfReportedNeverBlocksAVerifiedProof(t *testing.T) {
	r := newLinkRig(t, nil) // the default NewOwnersPerNodePerDay (3)
	r.heard(0, advRepeater)
	for i := 1; i <= 3; i++ {
		if res := r.adminLogin(r.acct(i), 0); res.Status != account.RequestDone {
			t.Fatalf("admin login %d: %+v", i, res)
		}
	}
	owner := r.acct(4)
	r.linked(owner, 0) // fails the test on a refusal (rate)
	if o := r.owners(0); o[owner] != account.TierVerified || len(o) != 4 {
		t.Fatalf("owners %v", o)
	}
	if res := r.adminLogin(r.acct(5), 0); res.Status != account.RequestError || res.Error != errNodeRate.Error() {
		t.Fatalf("a fourth new owner by admin login: %+v", res)
	}
}

// Review PR#1067 F2: an account that leaves a node cannot link it again by
// admin login for 24 h, so it cannot spam the other owners with
// co_owner_added / co_owner_left notices. Another account is not held back,
// and the cooldown is over a day later.
func TestLinks1018_AdminLoginCooldownAfterLeaving(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(b, 0)
	for round := 0; round < 5; round++ {
		res := r.adminLogin(a, 0)
		if round > 0 {
			if res.Status != account.RequestError || res.Error != errRelinkTooSoon.Error() {
				t.Fatalf("round %d: %+v", round, res)
			}
			continue
		}
		if res.Status != account.RequestDone {
			t.Fatalf("first link: %+v", res)
		}
		if res := r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[0].pk}); res.Status != account.RequestDone {
			t.Fatalf("leave: %+v", res)
		}
		r.clock = r.clock.Add(time.Minute)
	}
	if added, left := r.notices(b, account.NoticeCoOwnerAdded), r.notices(b, account.NoticeCoOwnerLeft); added != 1 || left != 1 {
		t.Fatalf("the verified owner got added=%d left=%d", added, left)
	}
	if res := r.adminLogin(r.acct(3), 0); res.Status != account.RequestDone {
		t.Fatalf("another account: %+v", res)
	}
	r.clock = r.clock.Add(24 * time.Hour)
	if res := r.adminLogin(a, 0); res.Status != account.RequestDone {
		t.Fatalf("a day later: %+v", res)
	}
}
