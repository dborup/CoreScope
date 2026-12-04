package main

import (
	"database/sql"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

// TestServerSourceHasNoCachedRWCalls enforces issue #1287: after the
// follow-up to #1283, cmd/server/ must contain ZERO writer call sites.
// Specifically, no `cachedRW(`, no `mode=rw`, and no `sql.Open(...rw...)`
// in non-test source files. All schema migrations, backfills, and
// neighbor-edge persistence must live in cmd/ingestor or a shared
// package — the server is the read path.
func TestServerSourceHasNoCachedRWCalls(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read cmd/server dir: %v", err)
	}
	// Patterns that indicate write-side DB usage on the server.
	patterns := []*regexp.Regexp{
		regexp.MustCompile(`\bcachedRW\s*\(`),
		regexp.MustCompile(`mode=rw`),
		regexp.MustCompile(`sql\.Open\([^)]*\?[^)]*_journal_mode=WAL[^)]*\)`),
		// Setting a journal mode takes a write lock; WAL is the
		// ingestor's to set (#576).
		regexp.MustCompile(`_pragma=journal_mode`),
		// The node directory is ingestor-owned; the server opens mode=ro
		// since #1289 and may never write it.
		//
		// This deliberately matches ANY column rather than naming them.
		// The column-specific form (`UPDATE nodes SET multibyte_`) let a
		// real bug through: touchRelayLastSeen wrote `SET last_seen`
		// from a mode=ro handle, failing on every call for months with
		// the error discarded at the call site — nodes.last_seen
		// silently degraded into an advert-age proxy. Enumerating
		// shapes does not scale — forbid the table instead. Now removed
		// (the writer lives in cmd/ingestor's touchRelayNodesLocked);
		// this broadened pattern guards against reintroduction.
		nodeTableWritePattern(`UPDATE(\s+OR\s+\w+)?`, `SET`),
		nodeTableWritePattern(`INSERT\s+(OR\s+\w+\s+)?INTO`, ``),
		nodeTableWritePattern(`REPLACE\s+INTO`, ``),
		nodeTableWritePattern(`DELETE\s+FROM`, ``),
		regexp.MustCompile(`\bpersistMultibyteCapability\s*\(`),
		regexp.MustCompile(`\bmaybePersistMultibyteCapability\s*\(`),
	}
	violations := []string{}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() {
			continue
		}
		if !strings.HasSuffix(name, ".go") {
			continue
		}
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(".", name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		for _, p := range patterns {
			if loc := p.FindIndex(b); loc != nil {
				// Get line number
				line := 1 + strings.Count(string(b[:loc[0]]), "\n")
				violations = append(violations, fmt.Sprintf("%s:%d: %s", name, line, p.String()))
			}
		}
	}
	if len(violations) > 0 {
		t.Errorf("cmd/server/ contains forbidden writer call sites (#1287):\n  %s",
			strings.Join(violations, "\n  "))
	}
}

// TestServerDBHasNoWriteMethods enforces the architectural invariant from
// issue #1283: cmd/server is the read path. All write/maintenance methods
// (PruneOldPackets, PruneOldMetrics, RemoveStaleObservers) MUST live on
// the ingestor's *Store, not on the server's *DB.
//
// Before the fix, these methods existed on cmd/server/*DB and used
// cachedRW(db.path) to acquire a write lock, racing with the ingestor's
// concurrent INSERTs and producing SQLITE_BUSY (the bug in #1283).
// After the fix, this test passes because the methods are gone.
func TestServerDBHasNoWriteMethods(t *testing.T) {
	forbidden := []string{
		"PruneOldPackets",
		"PruneOldMetrics",
		"RemoveStaleObservers",
		// #329 opt-in table retention: ingestor-only.
		"PruneInactiveNodes",
		"PruneNodeChanges",
		"PurgeStaleObservers",
		// #738 / one-click geo-prune: the DELETE must live on the
		// ingestor's *Store. The server's HTTP handler now enqueues a
		// marker file (see internal/prunequeue); it does not write.
		"DeleteNodesByPubkeys",
		// #1324 follow-up: PR #903 originally added these to *PacketStore
		// (not *DB), and they UPDATEd nodes/inactive_nodes from a
		// mode=ro handle. After relocation, the methods live in the
		// ingestor's *Store (cmd/ingestor/multibyte_persist.go). Server
		// must expose neither on *DB nor on *PacketStore — see the
		// dedicated test below for *PacketStore.
	}
	typ := reflect.TypeOf((*DB)(nil))
	for _, name := range forbidden {
		if _, ok := typ.MethodByName(name); ok {
			t.Errorf("server *DB exposes forbidden write method %q — must be relocated to ingestor (#1283)", name)
		}
	}
}

// TestServerDBConnIsReadOnly asserts that the *sql.DB the server opens
// cannot acquire a write lock. The server has always opened mode=ro, but
// before #1283 it routed around that by calling cachedRW(path) to get a
// second RW handle. After the fix, server-side writes are impossible
// because there is no helper to open a writable connection.
func TestServerDBConnIsReadOnly(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/ro_invariant.db"

	// Bootstrap a minimal DB with the ingestor-style WAL opener so the
	// server can attach in read-only mode.
	if err := bootstrapMinimalDB(path); err != nil {
		t.Fatalf("bootstrap: %v", err)
	}

	d, err := OpenDB(path)
	if err != nil {
		t.Fatalf("OpenDB: %v", err)
	}
	defer d.conn.Close()

	_, err = d.conn.Exec(`INSERT INTO nodes (public_key, name) VALUES ('x','y')`)
	if err == nil {
		t.Fatalf("expected INSERT via server *DB to fail (read-only invariant)")
	}
}

// bootstrapMinimalDB creates a tiny DB with the columns these tests
// need, opened with WAL so the read-only opener in OpenDB can attach.
// Kept in *_test.go so it does NOT add any write capability to the
// production server binary.
func bootstrapMinimalDB(path string) error {
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)", path)
	rw, err := sql.Open("sqlite", dsn)
	if err != nil {
		return err
	}
	defer rw.Close()
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS nodes (public_key TEXT PRIMARY KEY, name TEXT)`); err != nil {
		return err
	}
	return nil
}

// TestPacketStoreHasNoMultibytePersistMethods enforces the #1324 follow-up:
// PR #903 wired persistMultibyteCapability + maybePersistMultibyteCapability
// onto *PacketStore in cmd/server. Both executed UPDATEs on
// nodes/inactive_nodes from a mode=ro DB handle — impossible since #1289.
// After relocation the persistence lives in cmd/ingestor/*Store; the
// server only publishes a snapshot via internal/mbcapqueue. This test
// fails if a future change re-introduces these methods on *PacketStore.
func TestPacketStoreHasNoMultibytePersistMethods(t *testing.T) {
	forbidden := []string{
		"persistMultibyteCapability",
		"maybePersistMultibyteCapability",
	}
	typ := reflect.TypeOf((*PacketStore)(nil))
	for _, name := range forbidden {
		if _, ok := typ.MethodByName(name); ok {
			t.Errorf("server *PacketStore exposes forbidden write method %q — must be relocated to ingestor (#1324)", name)
		}
	}
}

// nodeTableWritePattern builds a matcher for DML against the
// ingestor-owned node directory. verb is the leading keyword(s); trailer
// is what must follow the table name (e.g. SET for UPDATE), or empty.
//
// Covers the shapes a plain `UPDATE nodes SET` regex misses:
//
//	UPDATE OR REPLACE nodes SET ...
//	UPDATE "nodes" SET ... / `nodes` / [nodes]
//	UPDATE nodes AS n SET ...
//	REPLACE INTO nodes ...
//
// Residual gap, stated rather than papered over: SQL assembled at
// runtime (fmt.Sprintf("UPDATE %s SET ...", tbl)) cannot be caught by
// source grepping. That is what TestServerDBHasNoWriteMethods and the
// dedicated *PacketStore test above are for — the write helpers do not
// exist on the type at all. This test is the cheap first line that names
// the offending file and line; those are the structural backstop.
func nodeTableWritePattern(verb, trailer string) *regexp.Regexp {
	const table = "[\"`\\[]?(nodes|inactive_nodes)[\"`\\]]?"
	const alias = `(\s+(AS\s+)?[a-z]\w*)?`
	expr := `(?i)` + verb + `\s+` + table + alias
	if trailer != "" {
		expr += `\s+` + trailer
	} else {
		expr += `\b`
	}
	return regexp.MustCompile(expr)
}

// txTableWritePattern matches DML against the ingestor-owned packet tables
// (transmissions, observations, observers, dropped_packets) and the tables
// hung off them, in the shapes nodeTableWritePattern covers, plus the owner
// antenna-height claims (#789 M2a) and their admin contacts (#898), and the
// owner-account tables (#1018 M1, and the node links, notices and
// objections of M2a), and the station photos (#1017 M5), which only the
// ingestor writes.
func txTableWritePattern(verb string) *regexp.Regexp {
	const table = "[\"`\\[]?(transmissions|observations|observers|dropped_packets|ping_triggers|route_mask_changes|node_antenna_claims|node_claim_admin_contacts|accounts|account_identities|account_proofs|account_my_nodes|account_node_links|account_notices|link_objections|node_claim_photos)[\"`\\]]?"
	return regexp.MustCompile(`(?i)` + verb + `\s+` + table + `\b`)
}

// packetTableWritePatterns are the statements TestServerHasNoPacketTableWrites
// forbids in every server source file.
func packetTableWritePatterns() []*regexp.Regexp {
	return []*regexp.Regexp{
		txTableWritePattern(`INSERT\s+(OR\s+\w+\s+)?INTO`),
		txTableWritePattern(`UPDATE(\s+OR\s+\w+)?`),
		txTableWritePattern(`DELETE\s+FROM`),
		txTableWritePattern(`REPLACE\s+INTO`),
	}
}

// TestServerHasNoPacketTableWrites keeps cmd/server/ off the packet tables;
// writing them is the ingestor's job (#1283).
//   - #215: the content-hash migration UPDATEd transmissions/observations and
//     DELETEd transmissions from the server's mode=ro handle. Every statement
//     failed, was logged as a collision, and was retried at every start. It
//     now lives in cmd/ingestor/hash_migrate.go.
//   - #223: POST /api/packets INSERTed into transmissions, observers and
//     observations on the same handle and answered 500. It was removed.
//
// INSERT, UPDATE, DELETE and REPLACE on these tables are forbidden in every
// server source file, with no exceptions: the documented write exceptions
// (ping_score_history.go, its own database; backup.go, VACUUM INTO) do not
// touch them. The hash migration files (hash_migrate*.go) may not issue any
// statement at all: no transaction or Exec on the connection either.
func TestServerHasNoPacketTableWrites(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	everywhere := packetTableWritePatterns()
	migrationOnly := []*regexp.Regexp{
		regexp.MustCompile(`\.conn\.(Begin|BeginTx|Exec|ExecContext|Prepare|PrepareContext)\s*\(`),
	}
	var violations []string
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(".", name))
		if err != nil {
			t.Fatal(err)
		}
		patterns := everywhere
		if strings.HasPrefix(name, "hash_migrate") {
			patterns = append(append([]*regexp.Regexp{}, everywhere...), migrationOnly...)
		}
		for _, p := range patterns {
			for _, loc := range p.FindAllIndex(b, -1) {
				line := 1 + strings.Count(string(b[:loc[0]]), "\n")
				violations = append(violations, fmt.Sprintf("%s:%d: %s", name, line, strings.Join(strings.Fields(string(b[loc[0]:loc[1]])), " ")))
			}
		}
	}
	if len(violations) > 0 {
		t.Errorf("cmd/server/ writes the packet tables; that belongs in cmd/ingestor (#215, #223, #1283):\n  %s", strings.Join(violations, "\n  "))
	}
}

// TestServerHasNoPacketTableWritesIsSensitive keeps the guard honest: it must
// match the statements the old migration (#215) and the removed POST
// handler (#223) issued, and must not match reads or look-alike tables.
func TestServerHasNoPacketTableWritesIsSensitive(t *testing.T) {
	matches := func(stmt string) bool {
		for _, p := range packetTableWritePatterns() {
			if p.MatchString(stmt) {
				return true
			}
		}
		return false
	}
	for _, stmt := range []string{
		`UPDATE transmissions SET hash = ? WHERE id = ?`,
		`UPDATE observations SET transmission_id = ? WHERE transmission_id = ?`,
		`DELETE FROM transmissions WHERE id = ?`,
		`update "observations" set x = 1`,
		`UPDATE OR IGNORE observations SET transmission_id = 1`,
		`INSERT INTO transmissions (hash, raw_hex) VALUES (?, ?)`,
		`INSERT OR IGNORE INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)`,
		`INSERT INTO observations (transmission_id, observer_idx) VALUES (?, ?)`,
		"insert into\n\t\"observations\" (x) values (1)",
		`REPLACE INTO dropped_packets (id) VALUES (1)`,
		`DELETE FROM route_mask_changes`,
		`UPDATE node_antenna_claims SET status = 'approved'`,
		`INSERT INTO node_antenna_claims (request_id) VALUES (?)`,
		`DELETE FROM node_antenna_claims WHERE status = 'expired'`,
		`DELETE FROM node_claim_admin_contacts WHERE request_id = ?`,
		`INSERT INTO node_claim_admin_contacts (request_id, contact) VALUES (?, ?)`,
		`INSERT INTO accounts (account_id, created_at) VALUES (?, ?)`,
		`INSERT INTO account_identities (identity_id, account_id, pubkey) VALUES (?, ?, ?)`,
		`DELETE FROM account_identities WHERE identity_id = ?`,
		`UPDATE account_identities SET label = ?`,
		`UPDATE accounts SET session_gen = session_gen + 1`,
		`DELETE FROM accounts WHERE account_id = ?`,
		`UPDATE account_proofs SET status = 'proven'`,
		`INSERT INTO account_proofs (request_id) VALUES (?)`,
		`INSERT OR IGNORE INTO account_my_nodes (account_id, pubkey) VALUES (?, ?)`,
		`DELETE FROM account_my_nodes WHERE account_id = ?`,
		`INSERT INTO account_node_links (link_id) VALUES (?)`,
		`UPDATE account_node_links SET status = 'removed'`,
		`DELETE FROM account_node_links WHERE account_id = ?`,
		`INSERT INTO account_notices (notice_id) VALUES (?)`,
		`UPDATE account_notices SET read_at = ?`,
		`DELETE FROM account_notices WHERE created_at < ?`,
		`INSERT INTO link_objections (objection_id) VALUES (?)`,
		`UPDATE link_objections SET status = 'upheld'`,
		`DELETE FROM link_objections WHERE link_id = ?`,
		`INSERT INTO node_claim_photos (photo_id) VALUES (?)`,
		`UPDATE node_claim_photos SET status = 'approved'`,
		`DELETE FROM node_claim_photos WHERE photo_id = ?`,
	} {
		if !matches(stmt) {
			t.Errorf("the guard does not match %q", stmt)
		}
	}
	for _, stmt := range []string{
		`INSERT INTO ping_score_history_entries (a) VALUES (1)`,
		`SELECT COUNT(*) FROM observations`,
		`INSERT INTO observations_archive (a) VALUES (1)`,
		`INSERT INTO observer_neighbors (a) VALUES (1)`,
		`SELECT pubkey FROM node_antenna_claims WHERE status = 'approved'`,
		`LEFT JOIN node_claim_admin_contacts ac ON ac.request_id = c.request_id`,
		`SELECT session_gen FROM accounts WHERE account_id = ?`,
		`FROM account_my_nodes m LEFT JOIN nodes n ON n.public_key = m.pubkey`,
		`FROM account_proofs p LEFT JOIN accounts a ON a.account_id = p.account_id`,
		`FROM account_node_links l LEFT JOIN nodes n ON n.public_key = l.pubkey`,
		`SELECT COUNT(*) FROM link_objections WHERE objection_id = ?`,
		`FROM account_notices x LEFT JOIN nodes n ON n.public_key = x.pubkey`,
		`FROM node_claim_photos p JOIN node_antenna_claims c ON c.request_id = p.request_id`,
		`tx_inserted`,
	} {
		if matches(stmt) {
			t.Errorf("the guard must not match %q", stmt)
		}
	}
}

// fileWriteFuncs are the os calls that create, change or remove files.
var fileWriteFuncs = map[string]bool{
	"WriteFile": true, "Create": true, "CreateTemp": true, "OpenFile": true, "Mkdir": true, "MkdirAll": true,
	"MkdirTemp": true, "Rename": true, "Remove": true, "RemoveAll": true, "Symlink": true, "Link": true,
	"Chmod": true, "Chtimes": true, "Truncate": true, "Chown": true, "Lchown": true,
}

// photoInboxWriters are the only functions that may write under the photo
// store, and they write only under its inbox (#1017 M5).
var photoInboxWriters = map[string]bool{"writePhotoInbox": true, "removePhotoInbox": true, "writeSyncedFile": true}

// TestServerPhotoWritesOnlyInbox keeps the station photo store read-only
// for the server except its inbox (#1017 M5, #1283): in the station photo
// files every file-writing os call sits in one of photoInboxWriters, and no
// other server file names the photo store at all. The behaviour is pinned
// by TestStationPhotos1017M5_UploadWritesOnlyTheInbox.
func TestServerPhotoWritesOnlyInbox(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	sawWriter := map[string]bool{}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		photoFile := strings.HasPrefix(name, "station_photo")
		for _, decl := range f.Decls {
			fn, _ := decl.(*ast.FuncDecl)
			ast.Inspect(decl, func(n ast.Node) bool {
				switch x := n.(type) {
				case *ast.SelectorExpr:
					pkg, ok := x.X.(*ast.Ident)
					if !ok {
						return true
					}
					if pkg.Name == "antennaclaim" && (x.Sel.Name == "PhotoDirName" || x.Sel.Name == "PhotoDir" || x.Sel.Name == "PhotoInboxName") && !photoFile {
						t.Errorf("%s names the photo store (%s): only station_photos.go may", fset.Position(x.Pos()), x.Sel.Name)
					}
					if pkg.Name == "os" && fileWriteFuncs[x.Sel.Name] && photoFile {
						if fn == nil || !photoInboxWriters[fn.Name.Name] {
							t.Errorf("%s: os.%s outside the inbox writers", fset.Position(x.Pos()), x.Sel.Name)
						} else {
							sawWriter[fn.Name.Name] = true
						}
					}
				}
				return true
			})
		}
	}
	if !sawWriter["writePhotoInbox"] {
		t.Fatal("writePhotoInbox has no os write: the scan is not looking at the right code")
	}
}
