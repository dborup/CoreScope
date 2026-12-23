package dbschema

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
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
	for _, tbl := range []string{"account_node_links", "account_notices", "link_objections", "account_admin_keys", "account_access_lists"} {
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
		mustExec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, a)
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

// #1114 (owner decision on the #1115 review): account_node_links gains
// show_public_consent, the label an opt-in was given under, also on a table
// from before it. An existing opt-in keeps 0 (the old "N verified owners"
// label), so the public owner list starts empty.
func TestEnsureAccountsAddsLinkConsentColumn(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "c.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE account_node_links (link_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, pubkey TEXT NOT NULL,
		tier TEXT NOT NULL, method TEXT NOT NULL, status TEXT NOT NULL, proof_hash TEXT NULL, created_at INTEGER NOT NULL,
		ended_at INTEGER NULL, show_public INTEGER NOT NULL DEFAULT 0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, show_public)
		VALUES ('old', 'a', 'p', 'verified', 'manual', 'active', 'h', 1, 1)`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := EnsureAccounts(db); err != nil {
			t.Fatalf("run %d: %v", i, err)
		}
	}
	var consent int
	if err := db.QueryRow(`SELECT show_public_consent FROM account_node_links WHERE link_id = 'old'`).Scan(&consent); err != nil || consent != 0 {
		t.Fatalf("the existing opt-in has consent %d (%v), want 0", consent, err)
	}
	if _, err := db.Exec(`UPDATE account_node_links SET show_public_consent = -1 WHERE link_id = 'old'`); err == nil {
		t.Error("a negative consent was accepted")
	}
	fresh, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "d.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if err := EnsureAccounts(fresh); err != nil {
		t.Fatal(err)
	}
	if has, err := TableHasColumn(fresh, "account_node_links", "show_public_consent"); err != nil || !has {
		t.Fatalf("a fresh table: has=%v err=%v", has, err)
	}
}

// #1114 (review "CS-Testmachine3 PR#1115" R5): the show_public_consent
// column is defined once, as LinkConsentColumnDDL, and the CREATE TABLE
// interpolates it, so a fresh table and the self-healing ALTER cannot drift.
func TestLinkConsentColumnDefinedOnce(t *testing.T) {
	var create string
	for _, s := range accountDDL {
		if strings.Contains(s, "CREATE TABLE IF NOT EXISTS account_node_links (") {
			create = s
		}
	}
	if !strings.Contains(create, LinkConsentColumnDDL+",") {
		t.Fatalf("the account_node_links CREATE TABLE does not use LinkConsentColumnDDL:\n%s", create)
	}
	src, err := os.ReadFile("dbschema.go")
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(src), "show_public_consent INTEGER"); n != 1 {
		t.Fatalf("the show_public_consent column definition is written %d times in dbschema.go, want once (LinkConsentColumnDDL)", n)
	}
}

// The admin keys and access lists the admin console reports, their
// constraints, and that they go with the account.
func TestEnsureAccountsAdminKeyTables(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "k.db")+"?_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := EnsureAccounts(db); err != nil {
		t.Fatal(err)
	}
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
	aid, pk, key := "a0000000000000000000000000000001", strings.Repeat("c1", 32), strings.Repeat("d2", 32)
	mustExec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, aid)
	ins := `INSERT INTO account_admin_keys (account_id, pubkey, admin_key, status, first_at, reported_at, request_id) VALUES (?, ?, ?, ?, 1, 1, 'r')`
	for _, st := range []string{"pending", "enrolled", "removal_requested"} {
		mustExec(ins, aid, pk, strings.Repeat(st[:1]+"0", 32), st)
	}
	mustExec(ins, aid, pk, key, "removed")
	mustFail("the same key twice", ins, aid, pk, key, "pending")
	mustFail("an unknown status", ins, aid, pk, strings.Repeat("e3", 32), "locked")
	mustFail("a short key", ins, aid, pk, key[:62], "pending")
	mustFail("no account", ins, "a0000000000000000000000000000009", pk, strings.Repeat("e3", 32), "pending")
	list := `INSERT OR REPLACE INTO account_access_lists (account_id, pubkey, entries, read_at, request_id) VALUES (?, ?, ?, 1, 'r')`
	mustExec(list, aid, pk, "aabbccddeeff03")
	mustExec(list, aid, pk, strings.Repeat("aabbccddeeff03", 23))
	mustFail("24 entries", list, aid, pk, strings.Repeat("aabbccddeeff03", 24))
	mustFail("half an entry", list, aid, pk, "aabbccddeeff0")
	mustFail("no entries", list, aid, pk, "")
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM account_access_lists`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("one list per account and node: %d %v", n, err)
	}
	mustExec(`DELETE FROM accounts WHERE account_id = ?`, aid)
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM account_admin_keys) + (SELECT COUNT(*) FROM account_access_lists)`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("left after the account: %d %v", n, err)
	}
}
