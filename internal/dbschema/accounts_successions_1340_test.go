package dbschema

import (
	"strings"
	"testing"
)

// #1340 owner M1: account_node_successions, "O was replaced by N" per
// account. Additive: EnsureAccounts adds the table to an older database,
// and a version from before #1340 keeps running on the same file.

func sucInsert(aid, id, old, new string) string {
	return `INSERT INTO account_node_successions (succession_id, account_id, old_pubkey, new_pubkey, old_link_id, new_link_id, created_at)
		VALUES ('` + id + `', '` + aid + `', '` + old + `', '` + new + `', 'l1', 'l2', 1)`
}

func TestEnsureAccountsAddsSuccessions1340(t *testing.T) {
	aid := strings.Repeat("a", 32)
	other := strings.Repeat("e", 32)
	o, n, x := strings.Repeat("1", 64), strings.Repeat("2", 64), strings.Repeat("3", 64)
	id := func(i string) string { return strings.Repeat(i, 32) }

	db := open342(t, "fresh.db")
	if err := EnsureAccounts(db); err != nil {
		t.Fatal(err)
	}
	exec342(t, db, `INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1), (?, 1, 1)`, aid, other)
	exec342(t, db, sucInsert(aid, id("c"), o, n))
	for name, q := range map[string]string{
		"a node replacing itself":         sucInsert(aid, id("d"), o, o),
		"a second successor of one key":   sucInsert(aid, id("d"), o, x),
		"a second predecessor of one key": sucInsert(aid, id("d"), x, n),
		"a short key":                     sucInsert(aid, id("d"), x[:63], n),
		"a short id":                      sucInsert(aid, "abc", x, strings.Repeat("4", 64)),
		"a record of no account":          sucInsert(strings.Repeat("f", 32), id("d"), x, strings.Repeat("4", 64)),
	} {
		if _, err := db.Exec(q); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	// Another account may record the same pair: records are per account.
	exec342(t, db, sucInsert(other, id("d"), o, n))
	// A chain is fine: n is the new key of one record and the old of the next.
	exec342(t, db, sucInsert(aid, id("e"), n, x))

	// Deleting the account by its row alone (what an older version's
	// delete does) takes its records along.
	exec342(t, db, `DELETE FROM accounts WHERE account_id = ?`, aid)
	if c := count342(t, db, `SELECT COUNT(*) FROM account_node_successions WHERE account_id = ?`, aid); c != 0 {
		t.Fatalf("%d records outlived their account", c)
	}
	if c := count342(t, db, `SELECT COUNT(*) FROM account_node_successions`); c != 1 {
		t.Fatalf("the other account's record: %d rows", c)
	}
	found := false
	for _, tbl := range AccountTables {
		found = found || tbl == "account_node_successions"
	}
	if !found {
		t.Error("AccountTables has no account_node_successions")
	}
}

// Old, new, old on one file: a database from before #1340 gets the table,
// keeps every row, and the older version's own statements still run.
func TestSuccessions1340_OldNewOldOnOneFile(t *testing.T) {
	aid := strings.Repeat("a", 32)
	node := strings.Repeat("b", 64)
	db := open342(t, "rollback.db")
	if err := EnsureAccounts(db); err != nil {
		t.Fatal(err)
	}
	exec342(t, db, `DROP TABLE account_node_successions`) // the schema before #1340
	exec342(t, db, `INSERT INTO accounts (account_id, display_name, created_at, last_login_at) VALUES (?, 'Anna', 1, 1)`, aid)
	exec342(t, db, `INSERT INTO account_my_nodes (account_id, pubkey, name_hint, added_at) VALUES (?, ?, 'Roof', 1)`, aid, node)

	for i := 0; i < 2; i++ { // every start runs it
		if err := EnsureAccounts(db); err != nil {
			t.Fatalf("run %d: %v", i, err)
		}
	}
	if c := count342(t, db, `SELECT COUNT(*) FROM account_node_successions`); c != 0 {
		t.Fatalf("new table holds %d rows", c)
	}
	if c := count342(t, db, `SELECT COUNT(*) FROM account_my_nodes WHERE account_id = ?`, aid); c != 1 {
		t.Fatalf("my nodes lost: %d", c)
	}
	exec342(t, db, sucInsert(aid, strings.Repeat("c", 32), node, strings.Repeat("d", 64)))

	// Old again: the older version deletes an account by its row (and its
	// lists explicitly); the cascade removes the record it does not know.
	exec342(t, db, `DELETE FROM account_my_nodes WHERE account_id = ?`, aid)
	exec342(t, db, `DELETE FROM accounts WHERE account_id = ?`, aid)
	if c := count342(t, db, `SELECT COUNT(*) FROM account_node_successions`); c != 0 {
		t.Fatalf("%d records outlived the account under the old version", c)
	}
}
