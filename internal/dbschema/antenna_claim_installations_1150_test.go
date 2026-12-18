package dbschema

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

// #1150 — the 13 installations: node_antenna_claims is rebuilt in the
// ingestor's Apply (the server stays read-only, #1283) to widen the
// installation CHECK, and gains installation_note. The rebuild must keep
// every claim and every child row (admin contacts, photos) although the
// ingestor's connections run with foreign_keys ON.

const oldInstallationDDL = `installation TEXT NULL CHECK(installation IS NULL OR (details_op IS 'set' AND installation IN ('roof','mast','indoor','portable')))`

// fkDB opens a scratch database whose every connection has foreign_keys
// ON, as the ingestor's do (cmd/ingestor/db.go), with the minimal schema.
func fkDB(t *testing.T) (*sql.DB, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "fk.db")
	base := minimalDBAt(t, path)
	base.Close()
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	// One connection: the pinned connection of the rebuild is the one
	// every later statement uses, so a foreign_keys left OFF shows.
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	return db, path
}

// legacyClaimsDB builds node_antenna_claims as a v0.2.10 ingestor left it:
// every claim migration applied, with the 4-value installation CHECK, plus
// claims, admin contacts and photos. quoted renames the table back and
// forth first, so the stored DDL names it in quotes.
func legacyInstallClaimsDB(t *testing.T, quoted bool) *sql.DB {
	t.Helper()
	db, _ := fkDB(t)
	if err := ensureNodeAntennaClaimsTable(db); err != nil {
		t.Fatal(err)
	}
	if quoted {
		mustExec(t, db, `ALTER TABLE node_antenna_claims RENAME TO nac_tmp`)
		mustExec(t, db, `ALTER TABLE nac_tmp RENAME TO node_antenna_claims`)
	}
	for _, c := range antennaClaimPartColumns {
		ddl := c.ddl
		if c.name == "installation" {
			ddl = oldInstallationDDL
		}
		mustExec(t, db, `ALTER TABLE node_antenna_claims ADD COLUMN `+ddl)
	}
	noLog := func(string, ...interface{}) {}
	for _, f := range []func(*sql.DB, Logger) error{ensureAntennaClaimParts, ensureAntennaClaimHardware,
		ensureAntennaClaimStationFields, ensureAntennaClaimPhotos, ensureAntennaClaimPhotosV2,
		func(db *sql.DB, _ Logger) error { return ensureAntennaClaimPhotoChanges(db) }, ensureAntennaClaimLinkColumns} {
		if err := f(db, noLog); err != nil {
			t.Fatal(err)
		}
	}
	if got := claimsInstallationList(t, db); got != "'roof','mast','indoor','portable'" {
		t.Fatalf("legacy DDL list = %s", got)
	}
	for i, inst := range []string{"roof", "mast", "indoor", "portable", ""} {
		id := fmt.Sprintf("r%d", i)
		instSQL := "NULL"
		if inst != "" {
			instSQL = "'" + inst + "'"
		}
		mustExec(t, db, fmt.Sprintf(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at,
			details_op, details_in_force, installation, antenna_type, hardware, hardware_model, proof_lat, proof_lon, reviewed_at, approved_by)
			VALUES ('%s', '%s', '7KX9QM', 'approved', %d, %d, 'set', 1, %s, 'omni', 'other', 'Box %d', 55.5, 12.5, %d, 'auto')`,
			id, strings.Repeat(fmt.Sprint(i), 64), i+1, i+100, instSQL, i, i+2))
		mustExec(t, db, fmt.Sprintf(`INSERT INTO node_claim_admin_contacts (request_id, contact) VALUES ('%s', 'admin %d')`, id, i))
		mustExec(t, db, fmt.Sprintf(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
			VALUES ('%016x', '%s', '%s', 'approved', '%s', '%s', 10, 10, 10, 1, 2)`,
			i+1, id, strings.Repeat(fmt.Sprint(i), 64), strings.Repeat("a", 64), strings.Repeat("b", 64)))
	}
	mustExec(t, db, `INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, height_op, height_m)
		VALUES ('h1', 'ab', 'QQQQQQ', 'pending', 1, 2, 'set', 12.5)`)
	return db
}

// claimsInstallationList is the IN list of the stored installation CHECK.
func claimsInstallationList(t *testing.T, db *sql.DB) string {
	t.Helper()
	var ddl string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'node_antenna_claims'`).Scan(&ddl); err != nil {
		t.Fatal(err)
	}
	m := installationInRe.FindAllStringSubmatch(ddl, -1)
	if len(m) != 1 {
		t.Fatalf("installation IN lists in DDL: %d\n%s", len(m), ddl)
	}
	return m[0][1]
}

func countRows(t *testing.T, db *sql.DB, q string) int {
	t.Helper()
	var n int
	if err := db.QueryRow(q).Scan(&n); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
	return n
}

func claimIndexes(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'node_antenna_claims' AND sql IS NOT NULL ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var n string
		rows.Scan(&n)
		out = append(out, n)
	}
	return strings.Join(out, ",")
}

const claims1150Cols = `pubkey, height_m, code, status, needs_review, created_at, expires_at, proven_at, proof_hash, proof_lat, proof_lon,
	reviewed_at, approved_by, height_op, details_op, height_in_force, details_in_force,
	antenna_type, gain_dbi, power_mask, installation, contact_public, hardware, hardware_model,
	tx_power_dbm, cable_loss_db, azimuth_deg, beamwidth_deg, battery_wh, solar_w, keep_photos, via, account_id, link_id`

func dumpChildren(t *testing.T, db *sql.DB) string {
	t.Helper()
	var out []string
	for _, q := range []string{`SELECT request_id || '=' || contact FROM node_claim_admin_contacts ORDER BY 1`,
		`SELECT photo_id || '=' || request_id FROM node_claim_photos ORDER BY 1`} {
		rows, err := db.Query(q)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var s string
			rows.Scan(&s)
			out = append(out, s)
		}
		rows.Close()
	}
	return strings.Join(out, ";")
}

func wantInList() string {
	return "'" + strings.Join(InstallationValues, "','") + "'"
}

func TestAntennaClaimInstallations1150_RebuildKeepsRowsAndChildren(t *testing.T) {
	for _, quoted := range []bool{false, true} {
		t.Run(fmt.Sprintf("quoted=%v", quoted), func(t *testing.T) {
			db := legacyInstallClaimsDB(t, quoted)
			before := dumpClaims(t, db, claims1150Cols)
			children := dumpChildren(t, db)
			if children == "" || strings.Count(children, ";") != 9 {
				t.Fatalf("fixture children: %q", children)
			}
			indexes := claimIndexes(t, db)
			if strings.Count(indexes, ",") != 2 {
				t.Fatalf("fixture indexes: %q", indexes)
			}
			// AssertReady before: the new item is missing, and transient.
			assertOnlyInstallationsPending(t, db)
			var logs []string
			logf := Logger(func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) })
			if err := Apply(db, logf); err != nil {
				t.Fatalf("Apply: %v", err)
			}
			if got := claimsInstallationList(t, db); got != wantInList() {
				t.Fatalf("installation list after Apply = %s, want %s", got, wantInList())
			}
			if after := dumpClaims(t, db, claims1150Cols); fmt.Sprint(after) != fmt.Sprint(before) {
				t.Fatalf("claims changed:\n%v\n→\n%v", before, after)
			}
			if got := dumpChildren(t, db); got != children {
				t.Fatalf("child rows changed (FK cascade on DROP?):\n%s\n→\n%s", children, got)
			}
			if got := claimIndexes(t, db); got != indexes {
				t.Fatalf("indexes %q → %q", indexes, got)
			}
			if n := countRows(t, db, `SELECT COUNT(*) FROM node_antenna_claims WHERE installation_note IS NOT NULL`); n != 0 {
				t.Fatalf("installation_note on old rows: %d", n)
			}
			if n := countRows(t, db, `SELECT foreign_keys FROM pragma_foreign_keys`); n != 1 {
				t.Fatalf("foreign_keys after Apply = %d, want restored to 1", n)
			}
			if countLogs(logs, "#1150") == 0 {
				t.Fatalf("no #1150 log line: %v", logs)
			}
			if err := AssertReady(db); err != nil {
				t.Fatalf("AssertReady after: %v", err)
			}
			// The cascade still works after the rebuild (the children
			// reference the new table).
			mustExec(t, db, `DELETE FROM node_antenna_claims WHERE request_id = 'r0'`)
			if n := countRows(t, db, `SELECT COUNT(*) FROM node_claim_admin_contacts WHERE request_id = 'r0'`) +
				countRows(t, db, `SELECT COUNT(*) FROM node_claim_photos WHERE request_id = 'r0'`); n != 0 {
				t.Fatalf("cascade after rebuild left %d child rows", n)
			}
		})
	}
}

// assertOnlyInstallationsPending: of the claim items, AssertReady misses
// only #1150's (the scratch schema lacks unrelated tables), and that item
// alone is transient: the server waits for the ingestor.
func assertOnlyInstallationsPending(t *testing.T, db *sql.DB) {
	t.Helper()
	nr := notReady(t, AssertReady(db))
	if !containsItem(nr.Missing, AntennaClaimInstallationsItem) {
		t.Fatalf("AssertReady misses no #1150 item: %v", nr)
	}
	for _, m := range nr.Missing {
		if strings.Contains(m, "antenna_claim") && m != AntennaClaimInstallationsItem || strings.Contains(m, "node_antenna_claims") {
			t.Fatalf("AssertReady misses another claim item %q", m)
		}
	}
	if !(&NotReadyError{Missing: []string{AntennaClaimInstallationsItem}}).Transient() {
		t.Fatal("the #1150 item is not transient")
	}
}

func containsItem(items []string, want string) bool {
	for _, s := range items {
		if s == want {
			return true
		}
	}
	return false
}

func TestAntennaClaimInstallations1150_ChecksAfterRebuild(t *testing.T) {
	db := legacyInstallClaimsDB(t, false)
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	ins := func(id, cols, vals string) error {
		_, err := db.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, ` + cols + `)
			VALUES ('` + id + `', 'ab', 'X', 'pending', 1, 2, ` + vals + `)`)
		return err
	}
	for i, v := range InstallationValues {
		if err := ins(fmt.Sprint("ok", i), "details_op, installation", "'set', '"+v+"'"); err != nil {
			t.Errorf("installation %s refused: %v", v, err)
		}
	}
	cases := map[string]struct {
		cols, vals string
		ok         bool
	}{
		"other with note":       {"details_op, installation, installation_note", "'set', 'other', 'Grain silo'", true},
		"other without note":    {"details_op, installation", "'set', 'other'", true},
		"garage":                {"details_op, installation", "'set', 'garage'", false},
		"note under mast":       {"details_op, installation, installation_note", "'set', 'mast', 'x'", false},
		"note without inst":     {"details_op, installation_note", "'set', 'x'", false},
		"note on a clear":       {"details_op, installation_note", "'clear', 'x'", false},
		"note empty":            {"details_op, installation, installation_note", "'set', 'other', ''", false},
		"note 33 chars":         {"details_op, installation, installation_note", "'set', 'other', '" + strings.Repeat("a", 33) + "'", false},
		"installation on clear": {"details_op, installation", "'clear', 'attic'", false},
	}
	i := 0
	for name, c := range cases {
		i++
		err := ins(fmt.Sprint("c", i), c.cols, c.vals)
		if (err == nil) != c.ok {
			t.Errorf("%s: err %v, want ok=%v", name, err, c.ok)
		}
	}
}

func TestAntennaClaimInstallations1150_Idempotent(t *testing.T) {
	db := legacyInstallClaimsDB(t, false)
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	var ddl1 string
	db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'node_antenna_claims'`).Scan(&ddl1)
	snap := dumpClaims(t, db, claims1150Cols+", installation_note")
	var logs []string
	logf := Logger(func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) })
	rebuilt, err := rebuildAntennaClaimInstallations(db)
	if err != nil || rebuilt {
		t.Fatalf("second rebuild: rebuilt=%v err=%v, want a skip", rebuilt, err)
	}
	if err := Apply(db, logf); err != nil {
		t.Fatal(err)
	}
	if countLogs(logs, "#1150") != 0 {
		t.Fatalf("second Apply logged the migration: %v", logs)
	}
	var ddl2 string
	db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'node_antenna_claims'`).Scan(&ddl2)
	if ddl1 != ddl2 {
		t.Fatalf("second Apply changed the DDL")
	}
	if again := dumpClaims(t, db, claims1150Cols+", installation_note"); fmt.Sprint(again) != fmt.Sprint(snap) {
		t.Fatal("second Apply changed rows")
	}
}

// A fresh database gets the full list from the column DDL and needs no
// rebuild; EnsureNodeAntennaClaims (the server tests' entry) builds the same.
func TestAntennaClaimInstallations1150_FreshNeedsNoRebuild(t *testing.T) {
	for _, viaApply := range []bool{true, false} {
		db, _ := fkDB(t)
		var err error
		if viaApply {
			err = Apply(db, nil)
		} else {
			err = EnsureNodeAntennaClaims(db)
		}
		if err != nil {
			t.Fatal(err)
		}
		if got := claimsInstallationList(t, db); got != wantInList() {
			t.Fatalf("fresh list = %s", got)
		}
		if strings.Contains(installationCheckIn(), "garage") || installationCheckIn() != wantInList() {
			t.Fatalf("installationCheckIn = %s", installationCheckIn())
		}
		rebuilt, err := rebuildAntennaClaimInstallations(db)
		if err != nil || rebuilt {
			t.Fatalf("fresh rebuild: rebuilt=%v err=%v", rebuilt, err)
		}
		if has, err := TableHasColumn(db, "node_antenna_claims", "installation_note"); err != nil || !has {
			t.Fatalf("fresh installation_note: %v %v", has, err)
		}
	}
}

// A crash after the rebuild's commit and before the column is added: the
// next start skips the rebuild and adds the column.
func TestAntennaClaimInstallations1150_CrashRecovery(t *testing.T) {
	db := legacyInstallClaimsDB(t, false)
	before := dumpClaims(t, db, claims1150Cols)
	rebuilt, err := rebuildAntennaClaimInstallations(db)
	if err != nil || !rebuilt {
		t.Fatalf("rebuild: rebuilt=%v err=%v", rebuilt, err)
	}
	// "Crash": the column and the marker are missing.
	if has, _ := TableHasColumn(db, "node_antenna_claims", "installation_note"); has {
		t.Fatal("rebuild added the column itself")
	}
	assertOnlyInstallationsPending(t, db)
	if err := Apply(db, nil); err != nil {
		t.Fatalf("Apply after crash: %v", err)
	}
	if has, _ := TableHasColumn(db, "node_antenna_claims", "installation_note"); !has {
		t.Fatal("installation_note missing after recovery")
	}
	if after := dumpClaims(t, db, claims1150Cols); fmt.Sprint(after) != fmt.Sprint(before) {
		t.Fatal("rows changed across the recovery")
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady: %v", err)
	}
}

// Values are only ever added: a stored list that is not a subset of the
// new one stops the ingestor loudly, and so does an unexpected shape.
func TestAntennaClaimInstallations1150_FailsLoudly(t *testing.T) {
	db, _ := fkDB(t)
	mustExec(t, db, `CREATE TABLE node_antenna_claims (request_id TEXT PRIMARY KEY, details_op TEXT,
		installation TEXT NULL CHECK(installation IS NULL OR installation IN ('roof','garage')))`)
	if _, err := rebuildAntennaClaimInstallations(db); err == nil || !strings.Contains(err.Error(), "garage") {
		t.Fatalf("a removed value: err %v, want it named", err)
	}
	db2, _ := fkDB(t)
	mustExec(t, db2, `CREATE TABLE node_antenna_claims (request_id TEXT PRIMARY KEY, installation TEXT)`)
	if _, err := rebuildAntennaClaimInstallations(db2); err == nil {
		t.Fatal("no installation IN list: want an error")
	}
}

// The rebuild verifies itself: a child row that would be lost is caught
// before the commit, so nothing changes.
func TestAntennaClaimInstallations1150_ChildCountGuard(t *testing.T) {
	db := legacyInstallClaimsDB(t, false)
	before := dumpChildren(t, db)
	rebuildHook = func(tx *sql.Tx) { tx.Exec(`DELETE FROM node_claim_photos WHERE photo_id = '0000000000000001'`) }
	defer func() { rebuildHook = nil }()
	if _, err := rebuildAntennaClaimInstallations(db); err == nil {
		t.Fatal("a lost child row was committed")
	}
	if got := dumpChildren(t, db); got != before {
		t.Fatal("a failed rebuild changed the children")
	}
	if got := claimsInstallationList(t, db); got != "'roof','mast','indoor','portable'" {
		t.Fatalf("a failed rebuild changed the DDL: %s", got)
	}
}

// The foreign_key_check half of the guard: a child row re-pointed at a claim
// that does not exist keeps every row count, but is a violation the rebuild
// did not have before. Nothing may be committed.
func TestAntennaClaimInstallations1150_ForeignKeyCheckGuard(t *testing.T) {
	db := legacyInstallClaimsDB(t, false)
	before := dumpChildren(t, db)
	rebuildHook = func(tx *sql.Tx) {
		tx.Exec(`UPDATE node_claim_photos SET request_id = 'no-such-claim' WHERE photo_id = '0000000000000001'`)
	}
	defer func() { rebuildHook = nil }()
	_, err := rebuildAntennaClaimInstallations(db)
	if err == nil || !strings.Contains(err.Error(), "fk:") {
		t.Fatalf("a new foreign key violation was committed: err %v", err)
	}
	if got := dumpChildren(t, db); got != before {
		t.Fatal("a failed rebuild changed the children")
	}
	if got := claimsInstallationList(t, db); got != "'roof','mast','indoor','portable'" {
		t.Fatalf("a failed rebuild changed the DDL: %s", got)
	}
}

// If the deferred PRAGMA foreign_keys restore fails, the connection must not
// go back to the pool with foreign keys OFF, and the error is returned.
func TestAntennaClaimInstallations1150_RestoreFailureDiscardsConn(t *testing.T) {
	db := legacyInstallClaimsDB(t, false) // one connection, foreign_keys ON
	restoreForeignKeys = func(context.Context, *sql.Conn, int) error { return fmt.Errorf("boom") }
	defer func() { restoreForeignKeys = defaultRestoreForeignKeys }()
	if _, err := rebuildAntennaClaimInstallations(db); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("restore failure not reported: %v", err)
	}
	restoreForeignKeys = defaultRestoreForeignKeys
	if fk := countRows(t, db, `PRAGMA foreign_keys`); fk != 1 {
		t.Fatalf("the pool handed out a connection with foreign_keys = %d", fk)
	}
}
