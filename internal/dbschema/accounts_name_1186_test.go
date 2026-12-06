package dbschema

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// #1186: accounts gains show_name_public, the account-wide opt-in to show
// the display name on the public owner list. It is off (0) on every
// existing account, added to a table from before it, idempotent, kept by
// the #1129 rebuild, and only 0 or 1.
func TestEnsureAccountsAddsShowNamePublic1186(t *testing.T) {
	open := func(name string) *sql.DB {
		db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), name))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		return db
	}
	read := func(db *sql.DB, aid string) int {
		t.Helper()
		var v int
		if err := db.QueryRow(`SELECT show_name_public FROM accounts WHERE account_id = ?`, aid).Scan(&v); err != nil {
			t.Fatalf("show_name_public of %s: %v", aid, err)
		}
		return v
	}
	aid := strings.Repeat("a", 32)

	// A #1129 accounts table from before #1186, with an account in it.
	db := open("old.db")
	if _, err := db.Exec(`CREATE TABLE accounts (
		account_id TEXT PRIMARY KEY CHECK(length(account_id) = 32),
		display_name TEXT NULL CHECK(display_name IS NULL OR length(display_name) BETWEEN 1 AND 32),
		session_gen INTEGER NOT NULL DEFAULT 1 CHECK(session_gen >= 1),
		created_at INTEGER NOT NULL,
		last_login_at INTEGER NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO accounts (account_id, display_name, created_at, last_login_at) VALUES (?, 'Anna', 1, 1)`, aid); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := EnsureAccounts(db); err != nil {
			t.Fatalf("run %d: %v", i, err)
		}
	}
	if v := read(db, aid); v != 0 {
		t.Fatalf("an existing account is opted in: %d", v)
	}
	if _, err := db.Exec(`UPDATE accounts SET show_name_public = 2`); err == nil {
		t.Error("show_name_public = 2 was accepted")
	}

	// A #1018 table (identity_pubkey): the #1129 rebuild keeps the column.
	m := open("m1018.db")
	if _, err := m.Exec(`CREATE TABLE accounts (account_id TEXT PRIMARY KEY, identity_pubkey TEXT NOT NULL UNIQUE,
		display_name TEXT NULL, session_gen INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_login_at INTEGER NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Exec(`INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, aid, strings.Repeat("b", 64)); err != nil {
		t.Fatal(err)
	}
	if err := EnsureAccounts(m); err != nil {
		t.Fatal(err)
	}
	if v := read(m, aid); v != 0 {
		t.Fatalf("after the #1129 rebuild: %d", v)
	}

	// A fresh table.
	fresh := open("fresh.db")
	if err := EnsureAccounts(fresh); err != nil {
		t.Fatal(err)
	}
	if has, err := TableHasColumn(fresh, "accounts", "show_name_public"); err != nil || !has {
		t.Fatalf("a fresh table: has=%v err=%v", has, err)
	}
}

// The column is defined once, as AccountNamePublicColumnDDL: the CREATE
// TABLE and the self-healing ALTER cannot drift.
func TestAccountNamePublicColumnDefinedOnce1186(t *testing.T) {
	if !strings.Contains(accountsTableDDL, AccountNamePublicColumnDDL) {
		t.Fatalf("accountsTableDDL does not use AccountNamePublicColumnDDL:\n%s", accountsTableDDL)
	}
	src, err := os.ReadFile("dbschema.go")
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(src), "show_name_public INTEGER"); n != 1 {
		t.Fatalf("the show_name_public definition is written %d times in dbschema.go, want once", n)
	}
}
