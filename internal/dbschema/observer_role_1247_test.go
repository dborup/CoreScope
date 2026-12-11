package dbschema

import "testing"

// #1247 M1: observers.role and observers.role_seen_at are owned by Apply
// (the ingestor is their only writer). Both are optional for the server,
// which detects them through a self-healing schema flag, so AssertReady
// must not require them: a server that starts before the ingestor's Apply
// must not exit.
func TestObserversRole_AppliedNotAsserted(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()

	if err := Apply(db, nil); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	for _, col := range []string{"role", "role_seen_at"} {
		has, err := TableHasColumn(db, "observers", col)
		if err != nil {
			t.Fatal(err)
		}
		if !has {
			t.Fatalf("after Apply: observers.%s missing", col)
		}
	}
	// Idempotent: a second Apply must not try to add them again.
	if err := Apply(db, nil); err != nil {
		t.Fatalf("second Apply: %v", err)
	}
	// An existing row is unreported until the device speaks.
	if _, err := db.Exec(`INSERT INTO observers (id, name) VALUES ('o1', 'o1')`); err != nil {
		t.Fatal(err)
	}
	var role, seen *string
	if err := db.QueryRow(`SELECT role, role_seen_at FROM observers WHERE id = 'o1'`).Scan(&role, &seen); err != nil {
		t.Fatal(err)
	}
	if role != nil || seen != nil {
		t.Fatalf("new row: role/role_seen_at = %v/%v, want NULL/NULL", role, seen)
	}

	for _, col := range []string{"role_seen_at", "role"} {
		if _, err := db.Exec(`ALTER TABLE observers DROP COLUMN ` + col); err != nil {
			t.Fatalf("drop %s: %v", col, err)
		}
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady without the role columns = %v, want ready (optional)", err)
	}
	// A database migrated before #1247 gets both on the next Apply.
	if err := Apply(db, nil); err != nil {
		t.Fatalf("Apply on a pre-#1247 database: %v", err)
	}
	if has, _ := TableHasColumn(db, "observers", "role_seen_at"); !has {
		t.Fatal("Apply did not add role_seen_at to a pre-#1247 database")
	}
}
