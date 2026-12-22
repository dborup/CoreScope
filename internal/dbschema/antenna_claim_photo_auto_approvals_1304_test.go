package dbschema

import "testing"

// #1304 M4 — antenna_claim_photo_auto_approvals_v1: the ingestor's record
// of its photo auto-approvals, for the per-node 24 h cap. Created by Apply
// in one transaction, recorded, idempotent; the CHECKs refuse what the
// ingestor never writes.
func TestPhotoAutoApprovals1304M4_ApplyCreatesTable(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()
	for i := 0; i < 2; i++ { // idempotent
		if err := Apply(db, nil); err != nil {
			t.Fatalf("Apply #%d: %v", i+1, err)
		}
	}
	for _, c := range []string{"photo_id", "pubkey", "approved_at"} {
		if has, err := TableHasColumn(db, "node_claim_photo_auto_approvals", c); err != nil || !has {
			t.Fatalf("node_claim_photo_auto_approvals.%s missing (%v)", c, err)
		}
	}
	var idx, recorded int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_node_claim_photo_auto_approvals_pubkey'`).Scan(&idx); err != nil || idx != 1 {
		t.Fatalf("index: %d (%v)", idx, err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM _migrations WHERE name = ?`, AntennaClaimPhotoAutoApprovalsMigration).Scan(&recorded); err != nil || recorded != 1 {
		t.Fatalf("migration recorded %d times (%v)", recorded, err)
	}
	ins := func(id, pk string) error {
		_, err := db.Exec(`INSERT INTO node_claim_photo_auto_approvals (photo_id, pubkey, approved_at) VALUES (?, ?, 1)`, id, pk)
		return err
	}
	if err := ins("a000000000000001", pkA); err != nil {
		t.Fatalf("valid row: %v", err)
	}
	for name, row := range map[string][2]string{
		"short pubkey":  {"a000000000000002", "abc"},
		"short id":      {"a00000000000003", pkA},
		"upper-case id": {"A000000000000004", pkA},
		"duplicate id":  {"a000000000000001", pkA},
	} {
		if err := ins(row[0], row[1]); err == nil {
			t.Errorf("%s: inserted", name)
		}
	}
	// AssertReady does not depend on it: the server never reads it.
	mustExec(t, db, `DROP TABLE node_claim_photo_auto_approvals`)
	mustExec(t, db, `DELETE FROM _migrations WHERE name = '`+AntennaClaimPhotoAutoApprovalsMigration+`'`)
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady without the record: %v", err)
	}
}
