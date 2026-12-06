package dbschema

import (
	"strings"
	"testing"
)

// #633 M0: observers.last_neighbors_total is owned by Apply (the ingestor is
// its only writer) and required by AssertReady, so the server can read it
// without a startup race (#1321).
func TestObserversLastNeighborsTotal_AppliedAndAsserted(t *testing.T) {
	db := minimalDB(t)
	defer db.Close()

	if err := Apply(db, nil); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	has, err := TableHasColumn(db, "observers", "last_neighbors_total")
	if err != nil {
		t.Fatal(err)
	}
	if !has {
		t.Fatal("after Apply: observers.last_neighbors_total missing")
	}
	// Idempotent: a second Apply must not try to add it again.
	if err := Apply(db, nil); err != nil {
		t.Fatalf("second Apply: %v", err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady after Apply: %v", err)
	}

	// A DB that has everything else but not this column is not ready.
	if _, err := db.Exec(`ALTER TABLE observers DROP COLUMN last_neighbors_total`); err != nil {
		t.Fatalf("drop column: %v", err)
	}
	err = AssertReady(db)
	if err == nil || !strings.Contains(err.Error(), "observers.last_neighbors_total") {
		t.Fatalf("AssertReady without observers.last_neighbors_total = %v, want it named as missing", err)
	}
}
