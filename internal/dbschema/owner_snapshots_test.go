package dbschema

import "testing"

// #1114 M4b: Apply creates owner_daily_snapshots with every count column,
// idempotently, keyed by day, and rejects a malformed day or a negative
// count.
func TestEnsureOwnerSnapshots(t *testing.T) {
	db := minimalDB(t)
	for i := 0; i < 2; i++ {
		if err := Apply(db, t.Logf); err != nil {
			t.Fatalf("Apply %d: %v", i, err)
		}
	}
	for _, c := range append([]string{"day", "taken_at"}, OwnerSnapshotColumns...) {
		if has, err := TableHasColumn(db, "owner_daily_snapshots", c); err != nil || !has {
			t.Fatalf("%s: has=%v err=%v", c, has, err)
		}
	}
	if _, err := db.Exec(`INSERT INTO owner_daily_snapshots (day, taken_at, links) VALUES ('2026-12-03', 1, 2)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO owner_daily_snapshots (day, taken_at) VALUES ('2026-12-03', 2)`); err == nil {
		t.Fatal("a second row for one day was accepted")
	}
	if _, err := db.Exec(`INSERT INTO owner_daily_snapshots (day, taken_at) VALUES ('2026-12-3', 2)`); err == nil {
		t.Fatal("a malformed day was accepted")
	}
	if _, err := db.Exec(`INSERT INTO owner_daily_snapshots (day, taken_at, owners) VALUES ('2026-12-04', 2, -1)`); err == nil {
		t.Fatal("a negative count was accepted")
	}
	var pending int
	if err := db.QueryRow(`SELECT pending_photos FROM owner_daily_snapshots WHERE day = '2026-12-03'`).Scan(&pending); err != nil || pending != 0 {
		t.Fatalf("default: %d %v", pending, err)
	}
}
