package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// Admin keys and access lists through the account queue (gateway phase 2,
// contract §11 step 5), the writer side: stored per account, only
// for a node the account has an active verified link to, the last write
// winning by command time then request id, at most adminKeysMax keys per
// account and node (the oldest removed one makes room), one list per
// account and node, and gone with the account.

func akKey(i int) string { return fmt.Sprintf("%064x", 0xe000+i) }

// akRig is a link rig whose nodes 0 to 3 are known repeaters.
func akRig(t *testing.T) *linkRig {
	t.Helper()
	r := newLinkRig(t, &account.Config{})
	for i := 0; i < 4; i++ {
		r.heard(i, advRepeater)
	}
	return r
}

// keyReport sends OpAdminKeyReport for node from aid, with request id id
// (random when empty) and command time at (the clock when 0).
func (r *linkRig) keyReport(aid string, node int, key, status, id string, at int64) account.Result {
	r.t.Helper()
	if id == "" {
		id = r.id()
	}
	if at == 0 {
		at = r.clock.UnixMilli()
	}
	r.send(account.Command{RequestID: id, Op: account.OpAdminKeyReport, AccountID: aid, Gen: 1, PubKey: r.nodes[node].pk,
		AdminKey: key, KeyStatus: status, CreatedAt: at})
	res := r.res(id)
	r.clock = r.clock.Add(time.Second)
	return res
}

func (r *linkRig) mustKeyReport(aid string, node int, key, status string) {
	r.t.Helper()
	if res := r.keyReport(aid, node, key, status, "", 0); res.Status != account.RequestDone {
		r.t.Fatalf("report %s %s: %+v", key[:8], status, res)
	}
}

func (r *linkRig) listReport(aid string, node int, entries, id string, at int64) account.Result {
	r.t.Helper()
	if id == "" {
		id = r.id()
	}
	if at == 0 {
		at = r.clock.UnixMilli()
	}
	r.send(account.Command{RequestID: id, Op: account.OpAccessListReport, AccountID: aid, Gen: 1, PubKey: r.nodes[node].pk,
		AccessList: entries, CreatedAt: at})
	res := r.res(id)
	r.clock = r.clock.Add(time.Second)
	return res
}

// keyRow is a stored key's status, first time and status time ("" when
// there is none).
func (r *linkRig) keyRow(aid string, node int, key string) (status string, first, reported int64) {
	r.t.Helper()
	err := r.store.db.QueryRow(`SELECT status, first_at, reported_at FROM account_admin_keys WHERE account_id = ? AND pubkey = ? AND admin_key = ?`,
		aid, r.nodes[node].pk, key).Scan(&status, &first, &reported)
	if err != nil && !strings.Contains(err.Error(), "no rows") {
		r.t.Fatal(err)
	}
	return status, first, reported
}

func (r *linkRig) listRow(aid string, node int) (entries string, readAt int64) {
	r.t.Helper()
	err := r.store.db.QueryRow(`SELECT entries, read_at FROM account_access_lists WHERE account_id = ? AND pubkey = ?`,
		aid, r.nodes[node].pk).Scan(&entries, &readAt)
	if err != nil && !strings.Contains(err.Error(), "no rows") {
		r.t.Fatal(err)
	}
	return entries, readAt
}

const akList = "aabbccddeeff03"

func TestAdminKeysStoredPerAccount(t *testing.T) {
	r := akRig(t)
	a, b := r.acct(1), r.acct(2)
	r.linked(a, 0)
	r.linked(b, 0)
	t0 := r.clock.UnixMilli()
	r.mustKeyReport(a, 0, akKey(1), account.KeyPending)
	if st, first, rep := r.keyRow(a, 0, akKey(1)); st != account.KeyPending || first != t0 || rep != t0 {
		t.Fatalf("first report: %s %d %d", st, first, rep)
	}
	t1 := r.clock.UnixMilli()
	r.mustKeyReport(a, 0, akKey(1), account.KeyEnrolled)
	if st, first, rep := r.keyRow(a, 0, akKey(1)); st != account.KeyEnrolled || first != t0 || rep != t1 {
		t.Fatalf("enrolled: %s %d %d", st, first, rep)
	}
	// A co-owner's reports are its own, even for the same key.
	r.mustKeyReport(b, 0, akKey(1), account.KeyRemoved)
	if st, _, _ := r.keyRow(a, 0, akKey(1)); st != account.KeyEnrolled {
		t.Fatalf("a co-owner's report changed the account's: %s", st)
	}
	if st, _, _ := r.keyRow(b, 0, akKey(1)); st != account.KeyRemoved {
		t.Fatalf("co-owner: %s", st)
	}
	if res := r.listReport(a, 0, akList, "", 0); res.Status != account.RequestDone {
		t.Fatalf("list: %+v", res)
	}
	if e, at := r.listRow(a, 0); e != akList || at == 0 {
		t.Fatalf("list row: %q %d", e, at)
	}
	if e, _ := r.listRow(b, 0); e != "" {
		t.Fatalf("the co-owner got a list: %q", e)
	}
}

func TestAdminKeysNeedAnActiveVerifiedLink(t *testing.T) {
	r := akRig(t)
	a := r.acct(1)
	r.linked(a, 1)       // verified, but another node
	r.selfReported(a, 2) // self-reported
	r.linked(a, 3)
	if res := r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[3].pk}); res.Status != account.RequestDone {
		t.Fatalf("leave: %+v", res)
	}
	for _, node := range []int{0, 2, 3} {
		if res := r.keyReport(a, node, akKey(1), account.KeyPending, "", 0); res.Status != account.RequestError || res.Error != errNotVerifiedOwner.Error() {
			t.Errorf("key, node %d: %+v", node, res)
		}
		if res := r.listReport(a, node, akList, "", 0); res.Status != account.RequestError || res.Error != errNotVerifiedOwner.Error() {
			t.Errorf("list, node %d: %+v", node, res)
		}
	}
	if n := r.count(`SELECT (SELECT COUNT(*) FROM account_admin_keys) + (SELECT COUNT(*) FROM account_access_lists)`); n != 0 {
		t.Fatalf("stored %d", n)
	}
	// The queue is never trusted: a list with no admin entry is refused here too.
	if res := r.listReport(a, 1, "11223344556601", "", 0); res.Status != account.RequestError {
		t.Fatalf("a list with no admin: %+v", res)
	}
}

func TestAdminKeysLastWriteWins(t *testing.T) {
	r := akRig(t)
	a := r.acct(1)
	r.linked(a, 0)
	now := r.clock.UnixMilli()
	r.keyReport(a, 0, akKey(1), account.KeyEnrolled, "00000000000000b0", now)
	for name, c := range map[string]struct {
		id string
		at int64
	}{
		"an older report":                     {"00000000000000c0", now - 1},
		"the same time, a smaller request id": {"00000000000000a0", now},
		"the same report again (a replay)":    {"00000000000000b0", now},
	} {
		r.keyReport(a, 0, akKey(1), account.KeyPending, c.id, c.at)
		if st, _, rep := r.keyRow(a, 0, akKey(1)); st != account.KeyEnrolled || rep != now {
			t.Errorf("%s: %s %d", name, st, rep)
		}
	}
	r.keyReport(a, 0, akKey(1), account.KeyRemovalRequested, "00000000000000b1", now)
	if st, _, _ := r.keyRow(a, 0, akKey(1)); st != account.KeyRemovalRequested {
		t.Fatalf("the same time, a larger request id: %s", st)
	}
	newer := "aabbccddeeff03" + "11223344556601"
	r.listReport(a, 0, newer, "00000000000000b0", now)
	r.listReport(a, 0, akList, "00000000000000c0", now-1)
	r.listReport(a, 0, akList, "00000000000000a0", now)
	if e, at := r.listRow(a, 0); e != newer || at != now {
		t.Fatalf("an older list won: %q %d", e, at)
	}
	r.listReport(a, 0, akList, "", now+1)
	if e, at := r.listRow(a, 0); e != akList || at != now+1 {
		t.Fatalf("the newer list: %q %d", e, at)
	}
}

func TestAdminKeysCap(t *testing.T) {
	r := akRig(t)
	r.acc.limits.AdminKeysMax = 3
	a, b := r.acct(1), r.acct(2)
	r.linked(a, 0)
	r.linked(a, 1)
	r.linked(b, 0)
	for i := 1; i <= 3; i++ {
		r.mustKeyReport(a, 0, akKey(i), account.KeyPending)
	}
	full := func(key string) {
		t.Helper()
		if res := r.keyReport(a, 0, key, account.KeyPending, "", 0); res.Status != account.RequestError || res.Error != errTooManyAdminKeys.Error() {
			t.Fatalf("a key over the cap: %+v", res)
		}
	}
	full(akKey(4))
	// At the cap a known key's status still changes, and other nodes and
	// accounts have their own room.
	r.mustKeyReport(a, 0, akKey(2), account.KeyEnrolled)
	r.mustKeyReport(a, 1, akKey(4), account.KeyPending)
	r.mustKeyReport(b, 0, akKey(4), account.KeyPending)
	// The oldest key reported removed makes room; one not removed never does.
	r.mustKeyReport(a, 0, akKey(3), account.KeyRemoved)
	r.mustKeyReport(a, 0, akKey(1), account.KeyRemoved)
	r.mustKeyReport(a, 0, akKey(4), account.KeyPending)
	if st, _, _ := r.keyRow(a, 0, akKey(3)); st != "" {
		t.Fatalf("the oldest removed key is still there: %s", st)
	}
	for _, k := range []int{1, 2, 4} {
		if st, _, _ := r.keyRow(a, 0, akKey(k)); st == "" {
			t.Errorf("key %d is gone", k)
		}
	}
	r.mustKeyReport(a, 0, akKey(5), account.KeyPending)
	if st, _, _ := r.keyRow(a, 0, akKey(1)); st != "" {
		t.Fatalf("the next removed key stayed: %s", st)
	}
	full(akKey(6))
	if n := r.count(`SELECT COUNT(*) FROM account_admin_keys WHERE account_id = ? AND pubkey = ?`, a, r.nodes[0].pk); n != 3 {
		t.Fatalf("kept %d", n)
	}
}

func TestAdminKeysDefaultCap(t *testing.T) {
	r := akRig(t)
	a := r.acct(1)
	r.linked(a, 0)
	if r.acc.limits.AdminKeysMax != 0 {
		t.Fatalf("the rig set a cap: %d", r.acc.limits.AdminKeysMax)
	}
	for i := 1; i <= 20; i++ {
		r.mustKeyReport(a, 0, akKey(i), account.KeyPending)
	}
	if res := r.keyReport(a, 0, akKey(21), account.KeyPending, "", 0); res.Status != account.RequestError || res.Error != errTooManyAdminKeys.Error() {
		t.Fatalf("the 21st key: %+v", res)
	}
}

func TestAdminKeysGoWithTheAccount(t *testing.T) {
	r := akRig(t)
	a, b := r.acct(1), r.acct(2)
	r.linked(a, 0)
	r.linked(b, 0)
	for _, aid := range []string{a, b} {
		r.mustKeyReport(aid, 0, akKey(1), account.KeyEnrolled)
		if res := r.listReport(aid, 0, akList, "", 0); res.Status != account.RequestDone {
			t.Fatalf("list: %+v", res)
		}
	}
	if res := r.cmd(account.Command{Op: account.OpDelete, AccountID: a}); res.Status != account.RequestDone {
		t.Fatalf("delete: %+v", res)
	}
	if n := r.count(`SELECT (SELECT COUNT(*) FROM account_admin_keys WHERE account_id = ?1) + (SELECT COUNT(*) FROM account_access_lists WHERE account_id = ?1)`, a); n != 0 {
		t.Fatalf("left after the account: %d", n)
	}
	if n := r.count(`SELECT (SELECT COUNT(*) FROM account_admin_keys WHERE account_id = ?1) + (SELECT COUNT(*) FROM account_access_lists WHERE account_id = ?1)`, b); n != 2 {
		t.Fatalf("the co-owner's rows: %d", n)
	}
}
