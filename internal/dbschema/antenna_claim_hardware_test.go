package dbschema

import (
	"database/sql"
	"fmt"
	"strings"
	"testing"
)

// #1017 M1 — the hardware columns of node_antenna_claims: ADD COLUMN in the
// ingestor's Apply (the server stays read-only, #1283), their CHECKs, old rows
// unchanged, idempotent, and AssertReady.

// pre1017ClaimsDB is a database whose claims table has the #898 parts but
// not the #1017 columns, with one row of each part shape.
func pre1017ClaimsDB(t *testing.T) *sql.DB {
	t.Helper()
	db := minimalDB(t)
	t.Cleanup(func() { db.Close() })
	if err := ensureNodeAntennaClaimsTable(db); err != nil {
		t.Fatal(err)
	}
	if err := ensureAntennaClaimParts(db, func(string, ...interface{}) {}); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO node_antenna_claims (request_id, pubkey, height_m, height_op, code, status, created_at, expires_at, height_in_force)
			VALUES ('h', 'ab', 12, 'set', '7KX9QM', 'approved', 1, 2, 1)`,
		`INSERT INTO node_antenna_claims (request_id, pubkey, details_op, antenna_type, gain_dbi, power_mask, installation, contact_public, code, status, created_at, expires_at, details_in_force)
			VALUES ('d', 'ab', 'set', 'omni', 5.8, 6, 'mast', 'OZ1ABC', '7KX9QM', 'approved', 1, 2, 1)`,
		`INSERT INTO node_antenna_claims (request_id, pubkey, details_op, code, status, created_at, expires_at)
			VALUES ('c', 'cd', 'clear', '7KX9QM', 'pending', 1, 2)`,
	} {
		mustExec(t, db, q)
	}
	return db
}

// dumpClaims is every column of every claim, as text, keyed by request id.
func dumpClaims(t *testing.T, db *sql.DB, cols string) map[string]string {
	t.Helper()
	rows, err := db.Query(`SELECT request_id, ` + cols + ` FROM node_antenna_claims ORDER BY request_id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	names, _ := rows.Columns()
	out := map[string]string{}
	for rows.Next() {
		vals := make([]interface{}, len(names))
		ptrs := make([]interface{}, len(names))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatal(err)
		}
		out[fmt.Sprint(vals[0])] = fmt.Sprint(vals[1:]...)
	}
	return out
}

const pre1017Cols = `pubkey, height_m, code, status, needs_review, created_at, expires_at, proven_at, proof_hash, proof_lat, proof_lon,
	reviewed_at, approved_by, height_op, details_op, height_in_force, details_in_force,
	antenna_type, gain_dbi, power_mask, installation, contact_public`

func TestAntennaClaimHardware1017_MigrationKeepsOldRows(t *testing.T) {
	db := pre1017ClaimsDB(t)
	before := dumpClaims(t, db, pre1017Cols)
	var logs []string
	logf := Logger(func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) })
	if err := Apply(db, logf); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if after := dumpClaims(t, db, pre1017Cols); fmt.Sprint(after) != fmt.Sprint(before) {
		t.Fatalf("old rows changed:\n%v\n→\n%v", before, after)
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM node_antenna_claims WHERE hardware IS NOT NULL OR hardware_model IS NOT NULL`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("new columns on old rows: %d (%v), want all NULL", n, err)
	}
	if countLogs(logs, "#1017 hardware") != 1 {
		t.Fatalf("migration log lines: %v", logs)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady: %v", err)
	}
	// Idempotent: a second Apply logs nothing and changes nothing.
	snap := dumpClaims(t, db, pre1017Cols+", hardware, hardware_model")
	logs = nil
	if err := Apply(db, logf); err != nil {
		t.Fatal(err)
	}
	if countLogs(logs, "#1017 hardware") != 0 {
		t.Fatalf("second Apply logged the migration: %v", logs)
	}
	if again := dumpClaims(t, db, pre1017Cols+", hardware, hardware_model"); fmt.Sprint(again) != fmt.Sprint(snap) {
		t.Fatal("second Apply changed rows")
	}
	// The test-only entry point builds the same table.
	fresh := minimalDB(t)
	defer fresh.Close()
	if err := EnsureNodeAntennaClaims(fresh); err != nil {
		t.Fatal(err)
	}
	for _, c := range antennaClaimHardwareColumns {
		if has, err := TableHasColumn(fresh, "node_antenna_claims", c.name); err != nil || !has {
			t.Fatalf("EnsureNodeAntennaClaims lacks %s (%v)", c.name, err)
		}
	}
}

// The CHECKs: shape only for the key (membership is Go's job, so a
// catalogue update never rebuilds the table), and the model only under
// `other`, both only on a details set.
func TestAntennaClaimHardware1017_Checks(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	ins := func(cols, vals string) error {
		_, err := db.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, ` + cols + `)
			VALUES (lower(hex(randomblob(8))), 'ab', '7KX9QM', 'approved', 1, 2, ` + vals + `)`)
		return err
	}
	for name, tc := range map[string]struct {
		cols, vals string
		ok         bool
	}{
		"hardware on a details set":    {"details_op, hardware", "'set', 'heltec-v3'", true},
		"any slug passes the shape":    {"details_op, hardware", "'set', 'future-board-9'", true},
		"40-byte key":                  {"details_op, hardware", "'set', '" + strings.Repeat("a", 40) + "'", true},
		"41-byte key":                  {"details_op, hardware", "'set', '" + strings.Repeat("a", 41) + "'", false},
		"empty key":                    {"details_op, hardware", "'set', ''", false},
		"upper case key":               {"details_op, hardware", "'set', 'Heltec-v3'", false},
		"key with a space":             {"details_op, hardware", "'set', 'heltec v3'", false},
		"key with an underscore":       {"details_op, hardware", "'set', 'heltec_v3'", false},
		"hardware on a details clear":  {"details_op, hardware", "'clear', 'heltec-v3'", false},
		"hardware without details":     {"height_m, height_op, hardware", "3, 'set', 'heltec-v3'", false},
		"model under other":            {"details_op, hardware, hardware_model", "'set', 'other', 'Heltec CT62'", true},
		"model 32 chars":               {"details_op, hardware, hardware_model", "'set', 'other', '" + strings.Repeat("ø", 32) + "'", true},
		"model 33 chars":               {"details_op, hardware, hardware_model", "'set', 'other', '" + strings.Repeat("x", 33) + "'", false},
		"empty model":                  {"details_op, hardware, hardware_model", "'set', 'other', ''", false},
		"model under a catalogue key":  {"details_op, hardware, hardware_model", "'set', 'heltec-v3', 'x'", false},
		"model without hardware":       {"details_op, hardware_model", "'set', 'x'", false},
		"model on a clear":             {"details_op, hardware, hardware_model", "'clear', 'other', 'x'", false},
		"details set without hardware": {"details_op, antenna_type", "'set', 'omni'", true},
	} {
		if err := ins(tc.cols, tc.vals); (err == nil) != tc.ok {
			t.Errorf("%s: err = %v, want ok=%v", name, err, tc.ok)
		}
	}
}

// AssertReady: a claims table without the #1017 migration is the migration
// still to come (transient); a recorded migration with a column gone is
// permanent.
func TestAntennaClaimHardware1017_AssertReady(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	// Roll the claims table back to its #898 form.
	mustExec(t, db, `DROP TABLE node_claim_admin_contacts`)
	mustExec(t, db, `DROP TABLE node_antenna_claims`)
	mustExec(t, db, `DELETE FROM _migrations WHERE name IN ('`+AntennaClaimPartsMigration+`', '`+AntennaClaimHardwareMigration+`')`)
	if err := ensureNodeAntennaClaimsTable(db); err != nil {
		t.Fatal(err)
	}
	if err := ensureAntennaClaimParts(db, func(string, ...interface{}) {}); err != nil {
		t.Fatal(err)
	}
	nr := notReady(t, AssertReady(db))
	if len(nr.Missing) != 1 || nr.Missing[0] != AntennaClaimHardwareItem || !nr.Transient() {
		t.Fatalf("pre-#1017 claims table: missing=%v transient=%v, want only %s, transient", nr.Missing, nr.Transient(), AntennaClaimHardwareItem)
	}
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("after Apply: %v", err)
	}
	mustExec(t, db, `ALTER TABLE node_antenna_claims DROP COLUMN hardware_model`)
	nr = notReady(t, AssertReady(db))
	if !strings.Contains(strings.Join(nr.Missing, ","), "node_antenna_claims.hardware_model") || nr.Transient() {
		t.Fatalf("recorded migration, column gone: missing=%v transient=%v, want permanent", nr.Missing, nr.Transient())
	}
}
