package dbschema

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

// #1129: the #1018 database (accounts.identity_pubkey UNIQUE, account_proofs
// limited to 'login' and 'link') is migrated to account_identities. Every
// account keeps its id, session_gen, list, links, notices and proofs; its
// key becomes its first companion; the old column is gone; foreign keys
// still hold; and running it again changes nothing.

// legacy1018DDL is the #1018 account schema as master had it before #1129.
var legacy1018DDL = []string{
	`CREATE TABLE accounts (
		account_id TEXT PRIMARY KEY CHECK(length(account_id) = 32),
		identity_pubkey TEXT NOT NULL UNIQUE CHECK(length(identity_pubkey) = 64),
		display_name TEXT NULL CHECK(display_name IS NULL OR length(display_name) BETWEEN 1 AND 32),
		session_gen INTEGER NOT NULL DEFAULT 1 CHECK(session_gen >= 1),
		created_at INTEGER NOT NULL,
		last_login_at INTEGER NOT NULL
	)`,
	`CREATE INDEX idx_accounts_last_login ON accounts(last_login_at)`,
	`CREATE TABLE account_proofs (
		request_id TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK(kind IN ('login','link')),
		account_id TEXT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL,
		code TEXT NOT NULL,
		redeem_hash TEXT NULL CHECK((kind = 'login') = (redeem_hash IS NOT NULL)),
		status TEXT NOT NULL CHECK(status IN ('pending','proven','expired')),
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		proven_at INTEGER NULL,
		proof_hash TEXT NULL,
		proven_gen INTEGER NULL,
		redeemed_at INTEGER NULL,
		batch_id TEXT NULL,
		refusal TEXT NULL CHECK(refusal IS NULL OR refusal IN ('cap','rate')),
		CHECK((status = 'proven') = (proven_at IS NOT NULL)),
		CHECK(kind != 'login' OR status != 'proven' OR account_id IS NOT NULL),
		CHECK(kind != 'link' OR account_id IS NOT NULL)
	)`,
	`CREATE TABLE account_my_nodes (
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		name_hint TEXT NULL, added_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, pubkey)
	) WITHOUT ROWID`,
}

func open1129(t *testing.T, name string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), name)+"?_pragma=foreign_keys(ON)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func TestAccountIdentities1129_MigratesA1018Database(t *testing.T) {
	db := open1129(t, "m.db")
	exec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	for _, q := range legacy1018DDL {
		exec(q)
	}
	aid, bid := strings.Repeat("a1", 16), strings.Repeat("b2", 16)
	pkA, pkB, node := strings.Repeat("c3", 32), strings.Repeat("d4", 32), strings.Repeat("e5", 32)
	exec(`INSERT INTO accounts (account_id, identity_pubkey, display_name, session_gen, created_at, last_login_at) VALUES (?, ?, 'Anna', 4, 100, 900)`, aid, pkA)
	exec(`INSERT INTO accounts (account_id, identity_pubkey, session_gen, created_at, last_login_at) VALUES (?, ?, 1, 200, 300)`, bid, pkB)
	exec(`INSERT INTO account_my_nodes (account_id, pubkey, added_at) VALUES (?, ?, 5)`, aid, node)
	exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, redeem_hash, status, created_at, expires_at, proven_at, proven_gen)
		VALUES ('p1', 'login', ?, ?, 'ABC123', ?, 'proven', 1, 2, 1, 4)`, aid, pkA, strings.Repeat("f", 64))
	exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, refusal, proven_at)
		VALUES ('p2', 'link', ?, ?, 'ABC124', 'proven', 1, 2, 'rate', 1)`, bid, node)

	// EnsureAccounts creates the newer tables around the old ones, then
	// migrates; twice is the same as once.
	for i := 0; i < 2; i++ {
		if err := EnsureAccounts(db); err != nil {
			t.Fatalf("run %d: %v", i, err)
		}
	}
	if has, _ := TableHasColumn(db, "accounts", "identity_pubkey"); has {
		t.Fatal("accounts.identity_pubkey is still there: two sources of truth")
	}
	var gen int64
	var dn string
	if err := db.QueryRow(`SELECT session_gen, display_name FROM accounts WHERE account_id = ?`, aid).Scan(&gen, &dn); err != nil || gen != 4 || dn != "Anna" {
		t.Fatalf("account A: gen %d name %q err %v", gen, dn, err)
	}
	type ident struct {
		id, account string
		added       int64
		last        sql.NullInt64
		label       sql.NullString
	}
	read := func(pk string) ident {
		t.Helper()
		var i ident
		if err := db.QueryRow(`SELECT identity_id, account_id, added_at, last_login_at, label FROM account_identities WHERE pubkey = ?`, pk).
			Scan(&i.id, &i.account, &i.added, &i.last, &i.label); err != nil {
			t.Fatalf("identity %s…: %v", pk[:8], err)
		}
		return i
	}
	a, b := read(pkA), read(pkB)
	if a.account != aid || a.added != 100 || a.last.Int64 != 900 || a.label.Valid || len(a.id) != 32 || strings.Trim(a.id, "0123456789abcdef") != "" {
		t.Fatalf("A's companion: %+v", a)
	}
	if b.account != bid || a.id == b.id {
		t.Fatalf("B's companion: %+v (A %s)", b, a.id)
	}
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM account_identities`).Scan(&n)
	if n != 2 {
		t.Fatalf("%d identities after two runs, want 2", n)
	}
	var proofs, nodes int
	db.QueryRow(`SELECT COUNT(*) FROM account_proofs`).Scan(&proofs)
	db.QueryRow(`SELECT COUNT(*) FROM account_my_nodes WHERE account_id = ?`, aid).Scan(&nodes)
	if proofs != 2 || nodes != 1 {
		t.Fatalf("proofs %d, my nodes %d: rows were lost", proofs, nodes)
	}
	var idx int
	db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND (name LIKE 'idx_account_proofs_%' OR name = 'idx_accounts_last_login')`).Scan(&idx)
	if idx != 4 {
		t.Fatalf("%d account indexes after the rebuild, want 4", idx)
	}
	var refusal string
	db.QueryRow(`SELECT refusal FROM account_proofs WHERE request_id = 'p2'`).Scan(&refusal)
	if refusal != "rate" {
		t.Fatalf("p2 refusal %q", refusal)
	}
	// The new shapes: an identity proof, its refusals, and one key on one
	// account only.
	exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, proven_at, refusal)
		VALUES ('p3', 'identity', ?, ?, 'ABC125', 'proven', 1, 2, 1, 'taken')`, aid, pkB)
	if _, err := db.Exec(`INSERT INTO account_proofs (request_id, kind, pubkey, code, status, created_at, expires_at)
		VALUES ('p4', 'identity', ?, 'ABC126', 'pending', 1, 2)`, pkB); err == nil {
		t.Fatal("an identity proof without an account was stored")
	}
	if _, err := db.Exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, 1)`,
		strings.Repeat("99", 16), aid, pkB); err == nil {
		t.Fatal("B's companion was added to A: a key is on one account only")
	}
	// Foreign keys still hold after the rebuild: an unknown account is
	// refused and a delete cascades.
	if _, err := db.Exec(`INSERT INTO account_my_nodes (account_id, pubkey, added_at) VALUES (?, ?, 1)`, strings.Repeat("00", 16), node); err == nil {
		t.Fatal("a list entry of an unknown account was stored: foreign keys are off")
	}
	exec(`DELETE FROM accounts WHERE account_id = ?`, aid)
	db.QueryRow(`SELECT COUNT(*) FROM account_identities WHERE account_id = ?`, aid).Scan(&n)
	db.QueryRow(`SELECT COUNT(*) FROM account_my_nodes WHERE account_id = ?`, aid).Scan(&nodes)
	if n != 0 || nodes != 0 {
		t.Fatalf("delete left %d identities and %d list entries", n, nodes)
	}
	var fk int
	db.QueryRow(`PRAGMA foreign_keys`).Scan(&fk)
	if fk != 1 {
		t.Fatal("foreign_keys stays off after the migration")
	}
}

// A fresh database gets the #1129 shape directly; the migration is a no-op.
func TestAccountIdentities1129_FreshDatabase(t *testing.T) {
	db := open1129(t, "f.db")
	if err := EnsureAccounts(db); err != nil {
		t.Fatal(err)
	}
	if has, _ := TableHasColumn(db, "accounts", "identity_pubkey"); has {
		t.Fatal("a fresh accounts table has identity_pubkey")
	}
	for _, col := range []string{"identity_id", "account_id", "pubkey", "label", "added_at", "last_login_at"} {
		if has, err := TableHasColumn(db, "account_identities", col); err != nil || !has {
			t.Fatalf("account_identities.%s: %v %v", col, has, err)
		}
	}
	var idx int
	db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_account_proofs_%'`).Scan(&idx)
	if idx != 3 {
		t.Fatalf("%d account_proofs indexes, want 3", idx)
	}
}
