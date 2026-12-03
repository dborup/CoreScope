package dbschema

import (
	"database/sql"
	"fmt"
	"strings"
	"testing"
)

// #1017 M5 — station photos: node_claim_photos and keep_photos, created by
// the ingestor's Apply (the server stays read-only, #1283), their CHECKs
// (an insert that bypasses Go fails), the cascade from a pruned claim,
// old rows unchanged, idempotent, and AssertReady.

func TestAntennaClaimPhotos1017M5_MigrationKeepsOldRows(t *testing.T) {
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
	if err := db.QueryRow(`SELECT COUNT(*) FROM node_antenna_claims WHERE keep_photos != 0`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("keep_photos on old rows: %d (%v), want all 0", n, err)
	}
	if countLogs(logs, "#1017 M5") != 1 {
		t.Fatalf("migration log lines: %v", logs)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady: %v", err)
	}
	logs = nil
	if err := Apply(db, logf); err != nil {
		t.Fatal(err)
	}
	if countLogs(logs, "#1017 M5") != 0 {
		t.Fatalf("second Apply logged the migration: %v", logs)
	}
	var recorded int
	if err := db.QueryRow(`SELECT COUNT(*) FROM _migrations WHERE name = ?`, AntennaClaimPhotosMigration).Scan(&recorded); err != nil || recorded != 1 {
		t.Fatalf("migration recorded %d times (%v)", recorded, err)
	}
	for _, idx := range []string{"idx_node_claim_photos_pubkey", "idx_node_claim_photos_request"} {
		var k int
		if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, idx).Scan(&k); err != nil || k != 1 {
			t.Fatalf("index %s: %d (%v)", idx, k, err)
		}
	}
	// The test-only entry point builds the same tables.
	fresh := minimalDB(t)
	defer fresh.Close()
	if err := EnsureNodeAntennaClaims(fresh); err != nil {
		t.Fatal(err)
	}
	if has, err := TableHasColumn(fresh, "node_antenna_claims", "keep_photos"); err != nil || !has {
		t.Fatalf("EnsureNodeAntennaClaims lacks keep_photos (%v)", err)
	}
	if _, err := fresh.Exec(`SELECT photo_id FROM node_claim_photos`); err != nil {
		t.Fatalf("EnsureNodeAntennaClaims lacks node_claim_photos: %v", err)
	}
}

// The CHECKs refuse what antennaclaim.PhotoFiles.Valid refuses, for an
// insert that bypasses Go.
func TestAntennaClaimPhotos1017M5_Checks(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	foreignKeysOn(t, db)
	mustExec(t, db, `INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, details_op, installation)
		VALUES ('aaaaaaaaaaaaaaaa', '`+strings.Repeat("a", 64)+`', '7KX9QM', 'approved', 1, 2, 'set', 'mast')`)
	sha := strings.Repeat("c", 64)
	ins := func(over map[string]string) error {
		v := map[string]string{
			"photo_id": "'0123456789abcdef'", "request_id": "'aaaaaaaaaaaaaaaa'", "pubkey": "'" + strings.Repeat("a", 64) + "'",
			"status": "'pending'", "sha256": "'" + sha + "'", "thumb_sha256": "'" + sha + "'", "bytes": "1000",
			"width": "1600", "height": "1200", "created_at": "1", "reviewed_at": "NULL",
		}
		for k, x := range over {
			v[k] = x
		}
		var cols, vals []string
		for k, x := range v {
			cols = append(cols, k)
			vals = append(vals, x)
		}
		_, err := db.Exec(`INSERT INTO node_claim_photos (` + strings.Join(cols, ",") + `) VALUES (` + strings.Join(vals, ",") + `)`)
		if err == nil {
			mustExec(t, db, `DELETE FROM node_claim_photos`)
		}
		return err
	}
	for name, tc := range map[string]struct {
		over map[string]string
		ok   bool
	}{
		"valid pending":           {nil, true},
		"valid approved":          {map[string]string{"status": "'approved'", "reviewed_at": "5"}, true},
		"approved without review": {map[string]string{"status": "'approved'"}, false},
		"pending with review":     {map[string]string{"reviewed_at": "5"}, false},
		"status rejected":         {map[string]string{"status": "'rejected'"}, false},
		"id 15":                   {map[string]string{"photo_id": "'0123456789abcde'"}, false},
		"id 17":                   {map[string]string{"photo_id": "'0123456789abcdef0'"}, false},
		"id upper":                {map[string]string{"photo_id": "'0123456789ABCDEF'"}, false},
		"id traversal":            {map[string]string{"photo_id": "'../../../etc/pa'"}, false},
		"bytes 0":                 {map[string]string{"bytes": "0"}, false},
		"bytes 1 MiB":             {map[string]string{"bytes": "1048576"}, true},
		"bytes over 1 MiB":        {map[string]string{"bytes": "1048577"}, false},
		"width 1601":              {map[string]string{"width": "1601"}, false},
		"height 0":                {map[string]string{"height": "0"}, false},
		"short sha":               {map[string]string{"sha256": "'abc'"}, false},
		"short pubkey":            {map[string]string{"pubkey": "'ab'"}, false},
		"unknown claim (FK)":      {map[string]string{"request_id": "'bbbbbbbbbbbbbbbb'"}, false},
	} {
		if err := ins(tc.over); (err == nil) != tc.ok {
			t.Errorf("%s: err = %v, want ok=%v", name, err, tc.ok)
		}
	}
	// keep_photos only on a details set.
	for name, tc := range map[string]struct {
		vals string
		ok   bool
	}{
		"keep on a set":    {"'set', 1", true},
		"keep on a clear":  {"'clear', 1", false},
		"keep, no details": {"NULL, 1", false},
		"keep 2":           {"'set', 2", false},
	} {
		_, err := db.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, height_m, height_op, details_op, keep_photos)
			VALUES (lower(hex(randomblob(8))), 'ab', '7KX9QM', 'pending', 1, 2, 3, 'set', ` + tc.vals + `)`)
		if (err == nil) != tc.ok {
			t.Errorf("%s: err = %v, want ok=%v", name, err, tc.ok)
		}
	}
}

// Deleting a claim drops its photo rows (the ingestor opens SQLite with
// foreign_keys on); the sweep removes the files.
func TestAntennaClaimPhotos1017M5_CascadeOnClaimDelete(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	foreignKeysOn(t, db)
	mustExec(t, db, `INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, details_op, installation)
		VALUES ('aaaaaaaaaaaaaaaa', '`+strings.Repeat("a", 64)+`', '7KX9QM', 'approved', 1, 2, 'set', 'mast')`)
	sha := strings.Repeat("c", 64)
	mustExec(t, db, `INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at)
		VALUES ('0123456789abcdef', 'aaaaaaaaaaaaaaaa', '`+strings.Repeat("a", 64)+`', 'pending', '`+sha+`', '`+sha+`', 10, 10, 10, 1)`)
	mustExec(t, db, `DELETE FROM node_antenna_claims WHERE request_id = 'aaaaaaaaaaaaaaaa'`)
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM node_claim_photos`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("photo rows after the claim was deleted: %d (%v)", n, err)
	}
}

// AssertReady: a claims table with the M3 columns but not the photo
// migration is the migration still to come (transient); a recorded
// migration with the table gone is permanent.
func TestAntennaClaimPhotos1017M5_AssertReady(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `DROP TABLE node_claim_photos`)
	mustExec(t, db, `ALTER TABLE node_antenna_claims DROP COLUMN keep_photos`)
	mustExec(t, db, `DELETE FROM _migrations WHERE name = '`+AntennaClaimPhotosMigration+`'`)
	nr := notReady(t, AssertReady(db))
	if len(nr.Missing) != 1 || nr.Missing[0] != AntennaClaimPhotosItem || !nr.Transient() {
		t.Fatalf("M3 claims table: missing=%v transient=%v, want only %s, transient", nr.Missing, nr.Transient(), AntennaClaimPhotosItem)
	}
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("after Apply: %v", err)
	}
	mustExec(t, db, `DROP TABLE node_claim_photos`)
	nr = notReady(t, AssertReady(db))
	if !strings.Contains(strings.Join(nr.Missing, ","), "node_claim_photos") || nr.Transient() {
		t.Fatalf("recorded migration, table gone: missing=%v transient=%v, want permanent", nr.Missing, nr.Transient())
	}
}

// foreignKeysOn pins db to one connection with foreign keys on, as the
// ingestor's DSN sets them on every connection.
func foreignKeysOn(t *testing.T, db *sql.DB) {
	t.Helper()
	db.SetMaxOpenConns(1)
	mustExec(t, db, `PRAGMA foreign_keys = ON`)
}
