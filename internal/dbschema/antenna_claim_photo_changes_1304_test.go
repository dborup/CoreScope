package dbschema

import (
	"strings"
	"testing"
)

// #1304 M2 — antenna_claim_photo_changes_v1: node_claim_photo_changes, the
// change log of a verified owner's photo order changes and removals (owner
// Q6), created by the ingestor's Apply in one transaction and recorded.
// Idempotent; AssertReady reports it as a transient item nested under the
// v2 photo order; the CHECKs refuse what the ingestor never writes.

func TestPhotoChanges1304M2_ApplyCreatesTableAndIndex(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	for i := 0; i < 2; i++ { // idempotent
		if err := Apply(db, nil); err != nil {
			t.Fatalf("Apply #%d: %v", i+1, err)
		}
	}
	for _, c := range []string{"change_id", "pubkey", "op", "account_id", "link_id", "created_at"} {
		if has, err := TableHasColumn(db, "node_claim_photo_changes", c); err != nil || !has {
			t.Fatalf("node_claim_photo_changes.%s missing (%v)", c, err)
		}
	}
	var idx int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_node_claim_photo_changes_pubkey'`).Scan(&idx); err != nil || idx != 1 {
		t.Fatalf("index: %d (%v)", idx, err)
	}
	var recorded int
	if err := db.QueryRow(`SELECT COUNT(*) FROM _migrations WHERE name = ?`, AntennaClaimPhotoChangesMigration).Scan(&recorded); err != nil || recorded != 1 {
		t.Fatalf("migration recorded %d times (%v)", recorded, err)
	}
	// The test fixture the server's tests use has it too.
	fresh := minimalDB(t)
	defer fresh.Close()
	if err := EnsureNodeAntennaClaims(fresh); err != nil {
		t.Fatal(err)
	}
	if has, err := TableHasColumn(fresh, "node_claim_photo_changes", "op"); err != nil || !has {
		t.Fatalf("EnsureNodeAntennaClaims lacks node_claim_photo_changes (%v)", err)
	}
}

func TestPhotoChanges1304M2_Checks(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	ins := func(id, pk, op string) error {
		_, err := db.Exec(`INSERT INTO node_claim_photo_changes (change_id, pubkey, op, account_id, link_id, created_at)
			VALUES (?, ?, ?, 'acc', 'lnk', 1)`, id, pk, op)
		return err
	}
	if err := ins("a000000000000001", pkA, "order"); err != nil {
		t.Fatalf("order: %v", err)
	}
	if err := ins("a000000000000002", pkA, "remove"); err != nil {
		t.Fatalf("remove: %v", err)
	}
	for name, row := range map[string][3]string{
		"unknown op":    {"a000000000000003", pkA, "approve"},
		"short pubkey":  {"a000000000000004", "abc", "order"},
		"short id":      {"a00000000000005", pkA, "order"},
		"upper-case id": {"A000000000000006", pkA, "order"},
		"duplicate id":  {"a000000000000001", pkA, "order"},
	} {
		if err := ins(row[0], row[1], row[2]); err == nil {
			t.Errorf("%s: inserted", name)
		}
	}
}

// AssertReady: a photo table at v2 without the change log is the migration
// still to come (transient); after Apply it passes; a recorded migration
// with the table gone is permanent.
func TestPhotoChanges1304M2_AssertReady(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `DROP TABLE node_claim_photo_changes`)
	mustExec(t, db, `DELETE FROM _migrations WHERE name = '`+AntennaClaimPhotoChangesMigration+`'`)
	nr := notReady(t, AssertReady(db))
	if len(nr.Missing) != 1 || nr.Missing[0] != AntennaClaimPhotoChangesItem || !nr.Transient() {
		t.Fatalf("no change log: missing=%v transient=%v, want only %s, transient", nr.Missing, nr.Transient(), AntennaClaimPhotoChangesItem)
	}
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("after Apply: %v", err)
	}
	mustExec(t, db, `DROP TABLE node_claim_photo_changes`)
	nr = notReady(t, AssertReady(db))
	if !strings.Contains(strings.Join(nr.Missing, ","), "node_claim_photo_changes") || nr.Transient() {
		t.Fatalf("recorded migration, table gone: missing=%v transient=%v, want permanent", nr.Missing, nr.Transient())
	}
}
