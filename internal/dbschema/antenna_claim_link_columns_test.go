package dbschema

import (
	"fmt"
	"strings"
	"testing"
)

// #1018 M2d — node_antenna_claims says how a row came (via) and, for an
// owner's edit through an account link, which account and link: ADD COLUMN
// in the ingestor's Apply (the server stays read-only, #1283), old rows
// unchanged and read as advert claims, idempotent, CHECKs, AssertReady.

const linkCols = "via, account_id, link_id"

func TestAntennaClaimLinkColumns1018_MigrationKeepsOldRows(t *testing.T) {
	db := pre1017ClaimsDB(t)
	before := dumpClaims(t, db, pre1017Cols)
	var logs []string
	logf := Logger(func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) })
	if err := Apply(db, logf); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if after := dumpClaims(t, db, pre1017Cols); fmt.Sprint(after) != fmt.Sprint(before) {
		t.Fatalf("old rows changed")
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM node_antenna_claims WHERE COALESCE(` + linkCols + `) IS NOT NULL`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("new columns on old rows: %d (%v)", n, err)
	}
	if countLogs(logs, "#1018 M2d") != 1 {
		t.Fatalf("migration log lines: %v", logs)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady: %v", err)
	}
	logs = nil
	if err := Apply(db, logf); err != nil {
		t.Fatal(err)
	}
	if countLogs(logs, "#1018 M2d") != 0 {
		t.Fatalf("second Apply logged the migration: %v", logs)
	}
	fresh := minimalDB(t)
	defer fresh.Close()
	if err := EnsureNodeAntennaClaims(fresh); err != nil {
		t.Fatal(err)
	}
	for _, c := range antennaClaimLinkColumns {
		if has, err := TableHasColumn(fresh, "node_antenna_claims", c.name); err != nil || !has {
			t.Fatalf("EnsureNodeAntennaClaims lacks %s (%v)", c.name, err)
		}
	}
}

// Until the ingestor recorded the migration, the server is not ready: it
// reads the columns.
func TestAntennaClaimLinkColumns1018_AssertReadyNeedsThem(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DELETE FROM _migrations WHERE name = ?`, AntennaClaimLinkMigration); err != nil {
		t.Fatal(err)
	}
	err := AssertReady(db)
	if err == nil || !strings.Contains(err.Error(), AntennaClaimLinkMigration) {
		t.Fatalf("AssertReady without the M2d migration: %v", err)
	}
}

func TestAntennaClaimLinkColumns1018_Checks(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	ins := func(vals string) error {
		_, err := db.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, height_m, height_op, ` + linkCols + `)
			VALUES (lower(hex(randomblob(8))), 'ab', '', 'approved', 1, 2, 10, 'set', ` + vals + `)`)
		return err
	}
	id := "'" + strings.Repeat("a", 32) + "'"
	for _, ok := range []string{"NULL, NULL, NULL", "'advert', NULL, NULL", "'link', " + id + ", " + id} {
		if err := ins(ok); err != nil {
			t.Errorf("refused %s: %v", ok, err)
		}
	}
	for _, bad := range []string{"'radio', NULL, NULL", "'advert', " + id + ", NULL", "NULL, NULL, " + id, "'link', 'short', " + id} {
		if err := ins(bad); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
}
