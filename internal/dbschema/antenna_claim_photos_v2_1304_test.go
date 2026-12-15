package dbschema

import (
	"database/sql"
	"fmt"
	"strings"
	"testing"
)

// #1304 M1 — antenna_claim_photos_v2: position, primary_on_approve and
// auto_approved on node_claim_photos, added by the ingestor's Apply in one
// transaction with the backfill (owner Q5: the newest approved photo of
// each node becomes its primary, position 0, so the shown cover does not
// change on deploy; the others follow in approval order). Idempotent,
// self-healing, CHECKs that hold on existing rows, and AssertReady.

// v1PhotosDB is a database migrated up to antenna_claim_photos_v1 only:
// node_claim_photos has the #1017 M5 columns and the v2 migration is not
// recorded, as on a site upgraded from before #1304.
func v1PhotosDB(t *testing.T) *sql.DB {
	t.Helper()
	db := minimalDB(t)
	t.Cleanup(func() { db.Close() })
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `DROP TABLE node_claim_photos`)
	mustExec(t, db, CreateNodeClaimPhotosSQL)
	mustExec(t, db, `DELETE FROM _migrations WHERE name = '`+AntennaClaimPhotosV2Migration+`'`)
	for _, c := range []string{"position", "primary_on_approve", "auto_approved"} {
		if has, err := TableHasColumn(db, "node_claim_photos", c); err != nil || has {
			t.Fatalf("v1 table already has %s (%v)", c, err)
		}
	}
	return db
}

const v2Sha = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

func v2Claim(t *testing.T, db *sql.DB, claim, pk string) {
	t.Helper()
	mustExec(t, db, `INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, details_op, installation)
		VALUES ('`+claim+`', '`+pk+`', '7KX9QM', 'approved', 1, 2, 'set', 'mast')`)
}

// v2Photo inserts a v1-shaped row: reviewed is 0 for a pending photo.
func v2Photo(t *testing.T, db *sql.DB, id, claim, pk string, reviewed int64) {
	t.Helper()
	status, rev := "'approved'", fmt.Sprint(reviewed)
	if reviewed == 0 {
		status, rev = "'pending'", "NULL"
	}
	mustExec(t, db, `INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
		VALUES ('`+id+`', '`+claim+`', '`+pk+`', `+status+`, '`+v2Sha+`', '`+v2Sha+`', 10, 10, 10, 1, `+rev+`)`)
}

func positions(t *testing.T, db *sql.DB) map[string]int64 {
	t.Helper()
	rows, err := db.Query(`SELECT photo_id, position FROM node_claim_photos`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var id string
		var pos int64
		if err := rows.Scan(&id, &pos); err != nil {
			t.Fatal(err)
		}
		out[id] = pos
	}
	return out
}

var (
	pkA = strings.Repeat("a", 64)
	pkB = strings.Repeat("b", 64)
	pkC = strings.Repeat("c", 64)
)

func seedV1Photos(t *testing.T, db *sql.DB) {
	t.Helper()
	v2Claim(t, db, "aaaaaaaaaaaaaaaa", pkA)
	v2Claim(t, db, "bbbbbbbbbbbbbbbb", pkB)
	v2Claim(t, db, "cccccccccccccccc", pkC)
	// Node A: approved at 10, 30, 20 and one pending.
	v2Photo(t, db, "a000000000000001", "aaaaaaaaaaaaaaaa", pkA, 10)
	v2Photo(t, db, "a000000000000002", "aaaaaaaaaaaaaaaa", pkA, 30)
	v2Photo(t, db, "a000000000000003", "aaaaaaaaaaaaaaaa", pkA, 20)
	v2Photo(t, db, "a000000000000004", "aaaaaaaaaaaaaaaa", pkA, 0)
	// Node B: one approved.
	v2Photo(t, db, "b000000000000001", "bbbbbbbbbbbbbbbb", pkB, 5)
	// Node C: two approved at the same time; the old cover took the
	// later in (reviewed_at, photo_id) order.
	v2Photo(t, db, "c00000000000000a", "cccccccccccccccc", pkC, 7)
	v2Photo(t, db, "c00000000000000b", "cccccccccccccccc", pkC, 7)
}

func TestPhotosV21304M1_BackfillNewestApprovedIsPrimary(t *testing.T) {
	db := v1PhotosDB(t)
	seedV1Photos(t, db)
	var logs []string
	logf := Logger(func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) })
	if err := Apply(db, logf); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	want := map[string]int64{
		"a000000000000002": 0, "a000000000000001": 1, "a000000000000003": 2, "a000000000000004": 0,
		"b000000000000001": 0,
		"c00000000000000b": 0, "c00000000000000a": 1,
	}
	if got := positions(t, db); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("positions after the backfill:\n got %v\nwant %v", got, want)
	}
	// The old cover rule (newest by reviewed_at, ties by the later id) and
	// the new one (first by position) name the same photo on every node.
	rows, err := db.Query(`SELECT DISTINCT pubkey FROM node_claim_photos WHERE status = 'approved'`)
	if err != nil {
		t.Fatal(err)
	}
	var pks []string
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			t.Fatal(err)
		}
		pks = append(pks, pk)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	rows.Close()
	for _, pk := range pks {
		var oldCover, newCover string
		if err := db.QueryRow(`SELECT photo_id FROM node_claim_photos WHERE pubkey = ? AND status = 'approved'
			ORDER BY reviewed_at DESC, photo_id DESC LIMIT 1`, pk).Scan(&oldCover); err != nil {
			t.Fatal(err)
		}
		if err := db.QueryRow(`SELECT photo_id FROM node_claim_photos WHERE pubkey = ? AND status = 'approved'
			ORDER BY position, reviewed_at, photo_id LIMIT 1`, pk).Scan(&newCover); err != nil {
			t.Fatal(err)
		}
		if oldCover != newCover {
			t.Errorf("node %s: cover %s before, %s after the migration", pk[:4], oldCover, newCover)
		}
	}
	var pending, auto int
	if err := db.QueryRow(`SELECT COUNT(*) FROM node_claim_photos WHERE primary_on_approve != 0`).Scan(&pending); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM node_claim_photos WHERE auto_approved != 0`).Scan(&auto); err != nil {
		t.Fatal(err)
	}
	if pending != 0 || auto != 0 {
		t.Fatalf("flags on old rows: primary_on_approve %d, auto_approved %d, want 0", pending, auto)
	}
	if countLogs(logs, "#1304") != 1 {
		t.Fatalf("migration log lines: %v", logs)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady: %v", err)
	}
}

// A second Apply neither logs nor touches positions: an owner's order
// (M2) survives every restart.
func TestPhotosV21304M1_Idempotent(t *testing.T) {
	db := v1PhotosDB(t)
	seedV1Photos(t, db)
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `UPDATE node_claim_photos SET position = 7 WHERE photo_id = 'a000000000000002'`)
	mustExec(t, db, `UPDATE node_claim_photos SET position = -3 WHERE photo_id = 'a000000000000003'`)
	before := positions(t, db)
	var logs []string
	logf := Logger(func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) })
	if err := Apply(db, logf); err != nil {
		t.Fatal(err)
	}
	if after := positions(t, db); fmt.Sprint(after) != fmt.Sprint(before) {
		t.Fatalf("second Apply changed positions:\n%v\n→\n%v", before, after)
	}
	if countLogs(logs, "#1304") != 0 {
		t.Fatalf("second Apply logged the migration: %v", logs)
	}
	var recorded int
	if err := db.QueryRow(`SELECT COUNT(*) FROM _migrations WHERE name = ?`, AntennaClaimPhotosV2Migration).Scan(&recorded); err != nil || recorded != 1 {
		t.Fatalf("migration recorded %d times (%v)", recorded, err)
	}
}

// Self-healing: a recorded migration whose table lost the columns (a
// rebuild, a restore) gets them back, with the backfill, so the cover
// stays the newest approved photo instead of every row at 0.
func TestPhotosV21304M1_SelfHealsLostColumns(t *testing.T) {
	db := v1PhotosDB(t)
	seedV1Photos(t, db)
	mustExec(t, db, `INSERT OR IGNORE INTO _migrations (name) VALUES ('`+AntennaClaimPhotosV2Migration+`')`)
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	if got := positions(t, db)["a000000000000002"]; got != 0 {
		t.Fatalf("newest approved photo of A at position %d, want 0", got)
	}
	if got := positions(t, db)["a000000000000001"]; got != 1 {
		t.Fatalf("oldest approved photo of A at position %d, want 1", got)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady: %v", err)
	}
}

// The new CHECKs hold on the existing rows when they are added (SQLite
// ≥ 3.37 tests an added CHECK against them) and refuse a bad insert that
// bypasses Go.
func TestPhotosV21304M1_Checks(t *testing.T) {
	db := v1PhotosDB(t)
	seedV1Photos(t, db) // pending and approved rows exist when the CHECKs arrive
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	v2Claim(t, db, "dddddddddddddddd", strings.Repeat("d", 64))
	ins := func(status, reviewed, extra string) error {
		_, err := db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at, primary_on_approve, auto_approved, position)
			VALUES ('d000000000000001', 'dddddddddddddddd', '` + strings.Repeat("d", 64) + `', '` + status + `', '` + v2Sha + `', '` + v2Sha + `', 10, 10, 10, 1, ` + reviewed + `, ` + extra + `)`)
		if err == nil {
			mustExec(t, db, `DELETE FROM node_claim_photos WHERE photo_id = 'd000000000000001'`)
		}
		return err
	}
	for name, tc := range map[string]struct {
		status, reviewed, extra string
		ok                      bool
	}{
		"pending, flags off":             {"pending", "NULL", "0, 0, 0", true},
		"pending, primary on approve":    {"pending", "NULL", "1, 0, 0", true},
		"approved, auto":                 {"approved", "5", "0, 1, 3", true},
		"negative position":              {"approved", "5", "0, 0, -4", true},
		"primary_on_approve 2":           {"pending", "NULL", "2, 0, 0", false},
		"auto_approved 2":                {"approved", "5", "0, 2, 0", false},
		"auto on a pending photo":        {"pending", "NULL", "0, 1, 0", false},
		"primary_on_approve -1":          {"pending", "NULL", "-1, 0, 0", false},
		"position NULL":                  {"approved", "5", "0, 0, NULL", false},
		"primary_on_approve NULL":        {"pending", "NULL", "NULL, 0, 0", false},
		"auto_approved NULL on approved": {"approved", "5", "0, NULL, 0", false},
	} {
		if err := ins(tc.status, tc.reviewed, tc.extra); (err == nil) != tc.ok {
			t.Errorf("%s: err = %v, want ok=%v", name, err, tc.ok)
		}
	}
	// The test-only entry point builds the same columns.
	fresh := minimalDB(t)
	defer fresh.Close()
	if err := EnsureNodeAntennaClaims(fresh); err != nil {
		t.Fatal(err)
	}
	for _, c := range []string{"position", "primary_on_approve", "auto_approved"} {
		if has, err := TableHasColumn(fresh, "node_claim_photos", c); err != nil || !has {
			t.Fatalf("EnsureNodeAntennaClaims lacks node_claim_photos.%s (%v)", c, err)
		}
	}
}

// AssertReady: a v1 photo table without the v2 migration is the migration
// still to come (transient, nested under the v1 item); after Apply it
// passes; a recorded migration with a column gone is permanent.
func TestPhotosV21304M1_AssertReady(t *testing.T) {
	db := v1PhotosDB(t)
	nr := notReady(t, AssertReady(db))
	if len(nr.Missing) != 1 || nr.Missing[0] != AntennaClaimPhotosV2Item || !nr.Transient() {
		t.Fatalf("v1 photo table: missing=%v transient=%v, want only %s, transient", nr.Missing, nr.Transient(), AntennaClaimPhotosV2Item)
	}
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("after Apply: %v", err)
	}
	mustExec(t, db, `ALTER TABLE node_claim_photos DROP COLUMN position`)
	nr = notReady(t, AssertReady(db))
	if !strings.Contains(strings.Join(nr.Missing, ","), "node_claim_photos.position") || nr.Transient() {
		t.Fatalf("recorded migration, column gone: missing=%v transient=%v, want permanent", nr.Missing, nr.Transient())
	}
}

// Review PR#1325 N2: the columns exist but the migration is not recorded
// (a _migrations row lost in a restore). AssertReady reports the
// transient item; Apply then records the migration without adding a
// column, logging or rewriting an owner's order.
func TestPhotosV21304M1_ColumnsPresentMigrationUnrecorded(t *testing.T) {
	db := v1PhotosDB(t)
	seedV1Photos(t, db)
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `UPDATE node_claim_photos SET position = 5 WHERE photo_id = 'a000000000000002'`)
	mustExec(t, db, `UPDATE node_claim_photos SET position = -2 WHERE photo_id = 'a000000000000001'`)
	mustExec(t, db, `DELETE FROM _migrations WHERE name = '`+AntennaClaimPhotosV2Migration+`'`)
	nr := notReady(t, AssertReady(db))
	if len(nr.Missing) != 1 || nr.Missing[0] != AntennaClaimPhotosV2Item || !nr.Transient() {
		t.Fatalf("unrecorded migration: missing=%v transient=%v, want only %s, transient", nr.Missing, nr.Transient(), AntennaClaimPhotosV2Item)
	}
	before := positions(t, db)
	var logs []string
	logf := Logger(func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) })
	if err := Apply(db, logf); err != nil {
		t.Fatal(err)
	}
	if after := positions(t, db); fmt.Sprint(after) != fmt.Sprint(before) {
		t.Fatalf("Apply rewrote positions:\n%v\n→\n%v", before, after)
	}
	if countLogs(logs, "#1304") != 0 {
		t.Fatalf("Apply logged added columns: %v", logs)
	}
	var recorded int
	if err := db.QueryRow(`SELECT COUNT(*) FROM _migrations WHERE name = ?`, AntennaClaimPhotosV2Migration).Scan(&recorded); err != nil || recorded != 1 {
		t.Fatalf("migration recorded %d times (%v)", recorded, err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady after Apply: %v", err)
	}
}
