package dbschema

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// #342 M2: favorites follow the account. The schema change is additive: a
// table account_favorites and a column accounts.sync_favorites (off on
// every account), added to an older database by EnsureAccounts, so a
// version from before #342 keeps running on the same file (a rollback
// does not restore the database).

func open342(t *testing.T, name string) *sql.DB {
	t.Helper()
	// The ingestor's write connection opens with foreign_keys(ON)
	// (cmd/ingestor/db.go): so do these.
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), name)+"?_pragma=foreign_keys(ON)")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	return db
}

func exec342(t *testing.T, db *sql.DB, q string, args ...interface{}) {
	t.Helper()
	if _, err := db.Exec(q, args...); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}

func count342(t *testing.T, db *sql.DB, q string, args ...interface{}) int {
	t.Helper()
	var n int
	if err := db.QueryRow(q, args...).Scan(&n); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
	return n
}

// asBeforeFavorites342 turns a database EnsureAccounts made into the one a
// version from before #342 makes: no account_favorites, no
// accounts.sync_favorites. Everything else in accountDDL is unchanged by
// #342, so this is that schema exactly.
func asBeforeFavorites342(t *testing.T, db *sql.DB) {
	t.Helper()
	exec342(t, db, `DROP TABLE account_favorites`)
	exec342(t, db, `ALTER TABLE accounts DROP COLUMN sync_favorites`)
}

func TestEnsureAccountsAddsFavorites342(t *testing.T) {
	aid := strings.Repeat("a", 32)
	pk := strings.Repeat("b", 64)

	db := open342(t, "fresh.db")
	if err := EnsureAccounts(db); err != nil {
		t.Fatal(err)
	}
	if has, err := TableHasColumn(db, "accounts", "sync_favorites"); err != nil || !has {
		t.Fatalf("sync_favorites: has=%v err=%v", has, err)
	}
	exec342(t, db, `INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, aid)
	if n := count342(t, db, `SELECT sync_favorites FROM accounts WHERE account_id = ?`, aid); n != 0 {
		t.Fatalf("a new account keeps its favorites on the account: %d", n)
	}
	if _, err := db.Exec(`UPDATE accounts SET sync_favorites = 2`); err == nil {
		t.Error("sync_favorites = 2 was accepted")
	}
	exec342(t, db, `INSERT INTO account_favorites (account_id, pubkey, added_at) VALUES (?, ?, 1)`, aid, pk)
	if _, err := db.Exec(`INSERT INTO account_favorites (account_id, pubkey, added_at) VALUES (?, ?, 2)`, aid, pk); err == nil {
		t.Error("the same favorite was stored twice")
	}
	if _, err := db.Exec(`INSERT INTO account_favorites (account_id, pubkey, added_at) VALUES (?, ?, 1)`, aid, pk[:63]); err == nil {
		t.Error("a 63-character key was accepted")
	}
	if _, err := db.Exec(`INSERT INTO account_favorites (account_id, pubkey, added_at) VALUES (?, ?, 1)`, strings.Repeat("c", 32), strings.Repeat("d", 64)); err == nil {
		t.Error("a favorite of no account was accepted")
	}
	// Deleting the account by the accounts row alone (what an older
	// version's delete does) takes its favorites along.
	exec342(t, db, `DELETE FROM accounts WHERE account_id = ?`, aid)
	if n := count342(t, db, `SELECT COUNT(*) FROM account_favorites`); n != 0 {
		t.Fatalf("%d favorites outlived their account", n)
	}
	found := false
	for _, tbl := range AccountTables {
		found = found || tbl == "account_favorites"
	}
	if !found {
		t.Error("AccountTables has no account_favorites")
	}
}

// Old, new, old on one file: the database a version from before #342 made
// gets the table and the column, keeps every row, and the older version's
// own statements still run on it afterwards.
func TestFavorites342_OldNewOldOnOneFile(t *testing.T) {
	aid := strings.Repeat("a", 32)
	other := strings.Repeat("e", 32)
	node := strings.Repeat("b", 64)
	fav := strings.Repeat("f", 64)
	db := open342(t, "rollback.db")

	// Old: the schema as before #342, an account with a display name, a
	// companion and a My nodes entry.
	if err := EnsureAccounts(db); err != nil {
		t.Fatal(err)
	}
	asBeforeFavorites342(t, db)
	for _, id := range []string{aid, other} {
		exec342(t, db, `INSERT INTO accounts (account_id, display_name, created_at, last_login_at) VALUES (?, 'Anna', 1, 1)`, id)
		exec342(t, db, `INSERT INTO account_my_nodes (account_id, pubkey, name_hint, added_at) VALUES (?, ?, 'Roof', 1)`, id, node)
	}

	// New: twice, as every start runs it. Nothing is lost and every account
	// starts with the switch off.
	for i := 0; i < 2; i++ {
		if err := EnsureAccounts(db); err != nil {
			t.Fatalf("new run %d: %v", i, err)
		}
	}
	if n := count342(t, db, `SELECT COUNT(*) FROM accounts WHERE sync_favorites = 0 AND display_name = 'Anna'`); n != 2 {
		t.Fatalf("%d accounts kept with the switch off", n)
	}
	if n := count342(t, db, `SELECT COUNT(*) FROM account_my_nodes`); n != 2 {
		t.Fatalf("%d My nodes rows after the upgrade", n)
	}
	exec342(t, db, `UPDATE accounts SET sync_favorites = 1 WHERE account_id IN (?, ?)`, aid, other)
	for _, id := range []string{aid, other} {
		exec342(t, db, `INSERT INTO account_favorites (account_id, pubkey, added_at) VALUES (?, ?, 2)`, id, fav)
	}

	// Old again: the older version's statements on the newer file. Its
	// sign-in creates an account without the new column, its reads name
	// their columns, its writes and its delete (cmd/ingestor deleteAccounts:
	// explicit deletes, then the accounts row) run as before; the favorites
	// of the deleted account go with it, the other account keeps its own.
	exec342(t, db, `INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 3, 3)`, strings.Repeat("9", 32))
	var dn sql.NullString
	var gen int64
	if err := db.QueryRow(`SELECT display_name, session_gen FROM accounts WHERE account_id = ?`, aid).Scan(&dn, &gen); err != nil || dn.String != "Anna" {
		t.Fatalf("old read: %q %v", dn.String, err)
	}
	exec342(t, db, `UPDATE accounts SET display_name = ?1, show_name_public = CASE WHEN ?1 IS NULL THEN 0 ELSE COALESCE(?2, show_name_public) END WHERE account_id = ?3`, "Bo", nil, aid)
	exec342(t, db, `UPDATE accounts SET session_gen = session_gen + 1 WHERE account_id = ?`, aid)
	for _, q := range []string{
		`DELETE FROM account_my_nodes WHERE account_id IN (SELECT account_id FROM accounts WHERE account_id = ?)`,
		`DELETE FROM account_proofs WHERE account_id IN (SELECT account_id FROM accounts WHERE account_id = ?)`,
		`DELETE FROM account_passkeys WHERE account_id IN (SELECT account_id FROM accounts WHERE account_id = ?)`,
		`DELETE FROM accounts WHERE account_id = ?`,
	} {
		exec342(t, db, q, aid)
	}
	if n := count342(t, db, `SELECT COUNT(*) FROM account_favorites WHERE account_id = ?`, aid); n != 0 {
		t.Fatalf("the old delete left %d favorites of the deleted account", n)
	}
	if n := count342(t, db, `SELECT COUNT(*) FROM account_favorites WHERE account_id = ?`, other); n != 1 {
		t.Fatalf("the other account has %d favorites after the old delete", n)
	}
	// And new once more: the rows the old version left are served as they
	// were.
	if err := EnsureAccounts(db); err != nil {
		t.Fatal(err)
	}
	if n := count342(t, db, `SELECT COUNT(*) FROM accounts a JOIN account_favorites f USING (account_id) WHERE a.sync_favorites = 1`); n != 1 {
		t.Fatalf("after old, new, old: %d", n)
	}
}

// A #1018 database (identity_pubkey) is rebuilt by #1129: the rebuilt
// accounts table has the switch, off.
func TestFavorites342_KeptBy1129Rebuild(t *testing.T) {
	m := open342(t, "m1018.db")
	exec342(t, m, `CREATE TABLE accounts (account_id TEXT PRIMARY KEY, identity_pubkey TEXT NOT NULL UNIQUE,
		display_name TEXT NULL, session_gen INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_login_at INTEGER NOT NULL)`)
	exec342(t, m, `INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, strings.Repeat("a", 32), strings.Repeat("b", 64))
	if err := EnsureAccounts(m); err != nil {
		t.Fatal(err)
	}
	if n := count342(t, m, `SELECT COUNT(*) FROM accounts WHERE sync_favorites = 0`); n != 1 {
		t.Fatalf("after the #1129 rebuild: %d", n)
	}
}

// The column is defined once, as AccountSyncFavoritesColumnDDL: the
// CREATE TABLE and the self-healing ALTER cannot drift.
func TestFavorites342_ColumnDefinedOnce(t *testing.T) {
	if !strings.Contains(accountsTableDDL, AccountSyncFavoritesColumnDDL) {
		t.Fatalf("accountsTableDDL does not use AccountSyncFavoritesColumnDDL:\n%s", accountsTableDDL)
	}
	src, err := os.ReadFile("dbschema.go")
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(src), "sync_favorites INTEGER"); n != 1 {
		t.Fatalf("the sync_favorites definition is written %d times in dbschema.go, want once", n)
	}
}
