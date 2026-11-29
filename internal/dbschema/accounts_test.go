package dbschema

import (
	"database/sql"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"
)

// #1020 review F2: account_proofs gains proven_gen and redeemed_at, also on
// a table created by the earlier #1018 M1 shape, and EnsureAccounts stays
// idempotent.
func TestEnsureAccountsAddsProofColumns(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "a.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE account_proofs (request_id TEXT PRIMARY KEY, kind TEXT NOT NULL, account_id TEXT NULL,
		pubkey TEXT NOT NULL, code TEXT NOT NULL, redeem_hash TEXT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL, proven_at INTEGER NULL, proof_hash TEXT NULL)`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := EnsureAccounts(db); err != nil {
			t.Fatalf("run %d: %v", i, err)
		}
	}
	for _, col := range []string{"proven_gen", "redeemed_at", "batch_id", "refusal"} {
		if has, err := TableHasColumn(db, "account_proofs", col); err != nil || !has {
			t.Fatalf("%s: has=%v err=%v", col, has, err)
		}
	}
	fresh, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "b.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if err := EnsureAccounts(fresh); err != nil {
		t.Fatal(err)
	}
	if has, _ := TableHasColumn(fresh, "account_proofs", "redeemed_at"); !has {
		t.Fatal("a fresh table has no redeemed_at")
	}
}

// #1018 M2a: the node-link tables, their constraints, and the two
// account_proofs columns a link proof needs (batch_id, refusal), also on a
// table from before them.
func TestEnsureAccountsNodeLinkTables(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "l.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for i := 0; i < 2; i++ {
		if err := EnsureAccounts(db); err != nil {
			t.Fatalf("run %d: %v", i, err)
		}
	}
	for _, tbl := range []string{"account_node_links", "account_notices", "link_objections"} {
		found := false
		for _, have := range AccountTables {
			found = found || have == tbl
		}
		if !found {
			t.Errorf("AccountTables has no %s", tbl)
		}
	}
	for _, col := range []string{"batch_id", "refusal"} {
		if has, err := TableHasColumn(db, "account_proofs", col); err != nil || !has {
			t.Fatalf("account_proofs.%s: has=%v err=%v", col, has, err)
		}
	}
	aid, other := "a0000000000000000000000000000001", "a0000000000000000000000000000002"
	pk := "c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"
	mustExec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	mustFail := func(why, q string, args ...interface{}) {
		t.Helper()
		if _, err := db.Exec(q, args...); err == nil {
			t.Errorf("%s: accepted", why)
		}
	}
	for _, a := range []string{aid, other} {
		mustExec(`INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, a, a+a)
	}
	link := `INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, ended_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
	mustExec(link, "l1", aid, pk, "verified", "manual", "active", "abcd", nil)
	mustFail("a second active link of one account to one node", link, "l2", aid, pk, "verified", "manual", "active", "abcd", nil)
	mustExec(link, "l3", other, pk, "verified", "manual", "active", "abcd", nil)
	mustExec(link, "l4", aid, pk, "verified", "manual", "left", "abcd", 5)
	mustFail("a verified link without a proof", link, "l5", other, pk+"x", "verified", "manual", "active", nil, nil)
	mustFail("a self-reported link with a proof hash", link, "l6", other, pk, "self_reported", "admin_login", "active", "abcd", nil)
	mustFail("an active link with an end", link, "l7", other, pk, "verified", "manual", "active", "abcd", 9)
	mustFail("an ended link without an end", link, "l8", other, pk, "verified", "manual", "left", "abcd", nil)
	mustFail("an unknown tier", link, "l9", other, pk, "trusted", "manual", "active", "abcd", nil)
	obj := `INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at) VALUES (?, 'l3', ?, ?, ?, 1)`
	mustExec(obj, "o1", aid, "not_an_owner", "open")
	mustFail("a second open objection by one owner to one link", obj, "o2", aid, "other", "open")
	mustExec(obj, "o3", aid, "other", "dismissed")
	mustFail("an unknown reason", obj, "o4", other, "spite", "open")
	note := `INSERT INTO account_notices (notice_id, account_id, kind, pubkey, created_at) VALUES (?, ?, ?, ?, 1)`
	mustExec(note, "n1", aid, "co_owner_added", pk)
	mustFail("an unknown notice kind", note, "n2", aid, "hello", pk)
	mustExec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, batch_id)
		VALUES ('p1', 'link', ?, ?, '3HQ7ZB', 'pending', 1, 2, 'b1')`, aid, pk)
	mustFail("a link proof without an account", `INSERT INTO account_proofs (request_id, kind, pubkey, code, status, created_at, expires_at)
		VALUES ('p2', 'link', ?, '3HQ7ZB', 'pending', 1, 2)`, pk)
	mustFail("an unknown refusal", `UPDATE account_proofs SET refusal = 'nope' WHERE request_id = 'p1'`)
}
