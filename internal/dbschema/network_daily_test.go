package dbschema

import "testing"

// #1038 M1: Apply creates network_daily and network_daily_days,
// idempotently, and the checks refuse a row the ingestor never writes.
func TestEnsureNetworkDaily(t *testing.T) {
	db := minimalDB(t)
	for i := 0; i < 2; i++ {
		if err := Apply(db, t.Logf); err != nil {
			t.Fatalf("Apply %d: %v", i, err)
		}
	}
	for _, c := range []string{"day", "scope_kind", "scope_id", "role", "is_foreign", "active", "new_heard"} {
		if has, err := TableHasColumn(db, "network_daily", c); err != nil || !has {
			t.Fatalf("network_daily.%s: has=%v err=%v", c, has, err)
		}
	}
	for _, c := range []string{"day", "taken_at", "backfilled"} {
		if has, err := TableHasColumn(db, "network_daily_days", c); err != nil || !has {
			t.Fatalf("network_daily_days.%s: has=%v err=%v", c, has, err)
		}
	}
	for _, r := range []string{"repeater", "companion", "room", "sensor", "observer"} {
		if _, err := db.Exec(`INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign, active) VALUES ('2026-12-14', 'all', '', ?, 0, 1)`, r); err != nil {
			t.Fatalf("role %s: %v", r, err)
		}
	}
	for name, q := range map[string]string{
		"a duplicate key":  `INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign) VALUES ('2026-12-14', 'all', '', 'repeater', 0)`,
		"a malformed day":  `INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign) VALUES ('2026-12-1', 'all', '', 'repeater', 0)`,
		"an unknown scope": `INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign) VALUES ('2026-12-14', 'postnr', '8000', 'repeater', 0)`,
		"an unknown role":  `INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign) VALUES ('2026-12-14', 'all', '', 'unknown', 0)`,
		"a foreign of 2":   `INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign) VALUES ('2026-12-14', 'all', '', 'repeater', 2)`,
		"a negative count": `INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign, active) VALUES ('2026-12-13', 'all', '', 'repeater', 0, -1)`,
		"a second marker":  `INSERT INTO network_daily_days (day, taken_at) VALUES ('2026-12-14', 1); INSERT INTO network_daily_days (day, taken_at) VALUES ('2026-12-14', 2)`,
	} {
		if _, err := db.Exec(q); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	// AssertReady does not require the tables: a server may run against a
	// database the new ingestor has not migrated yet.
	if _, err := db.Exec(`DROP TABLE network_daily; DROP TABLE network_daily_days`); err != nil {
		t.Fatal(err)
	}
	if err := AssertReady(db); err != nil {
		t.Fatalf("AssertReady requires network_daily: %v", err)
	}
}
