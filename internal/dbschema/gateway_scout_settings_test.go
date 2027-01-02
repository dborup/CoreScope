package dbschema

import (
	"database/sql"
	"testing"
)

// Others' share of a Scout's hourly budget: gateway_scout_settings keeps
// a Scout owner's own value (one row per Scout, upper case as rows keep
// it; NULL for the default), with no account, so nothing is left to clear
// when one is deleted. gateway_log.shared and gateway_telemetry_floods.shared
// mark what a row of another account used, for the count.

// oldSharingDB is a database an ingestor from before the share migrated:
// the gateway schema without the settings table and the two marks, with
// a log row and a flood answer in it.
func oldSharingDB(t *testing.T) *sql.DB {
	t.Helper()
	db := minimalDB(t)
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`DROP TABLE gateway_scout_settings`,
		`DROP INDEX idx_gateway_scout_grants_approved`,
		`ALTER TABLE gateway_log DROP COLUMN shared`,
		`ALTER TABLE gateway_telemetry_floods DROP COLUMN shared`,
		`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route, payload_type, len, packet_hash, status, kind)
			VALUES ('l1', 1, 1, 'acct', 'B0B0', 'ab', 'gw', 2, 0, 10, 'h1', 'published', 'telemetry')`,
		`INSERT INTO gateway_telemetry_floods (at, pubkey, observer) VALUES (1, 'ab', 'B0B0')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	return db
}

func sharingMade(t *testing.T, db *sql.DB) {
	t.Helper()
	for table, cols := range map[string][]string{
		"gateway_scout_settings":   {"observer", "shared_per_hour", "updated_at"},
		"gateway_log":              {"shared"},
		"gateway_telemetry_floods": {"shared"},
	} {
		for _, col := range cols {
			if has, err := TableHasColumn(db, table, col); err != nil || !has {
				t.Errorf("%s.%s missing (%v)", table, col, err)
			}
		}
	}
	if has, _ := TableHasColumn(db, "gateway_scout_settings", "account_id"); has {
		t.Error("the settings name an account")
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_gateway_scout_grants_approved'
		AND tbl_name = 'gateway_scout_grants' AND sql LIKE '%WHERE state = ''approved''%'`).Scan(&n); err != nil || n != 1 {
		t.Errorf("the approved pairs' index: %d (%v)", n, err)
	}
}

// The migration twice on an old database: the table and the marks come
// in, the old rows stay unmarked (not shared), a stored value survives
// the second run.
func TestGatewayScoutSharingMigrateOldDatabaseTwice(t *testing.T) {
	db := oldSharingDB(t)
	if has, _ := TableHasColumn(db, "gateway_scout_settings", "observer"); has {
		t.Fatal("setup: the table is there already")
	}
	for run := 1; run <= 2; run++ {
		if err := EnsureGateway(db); err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		sharingMade(t, db)
		var logShared, floodShared sql.NullInt64
		if err := db.QueryRow(`SELECT (SELECT shared FROM gateway_log WHERE id = 'l1'), (SELECT shared FROM gateway_telemetry_floods WHERE pubkey = 'ab')`).
			Scan(&logShared, &floodShared); err != nil || logShared.Int64 != 0 || floodShared.Int64 != 0 {
			t.Fatalf("run %d: the old rows: %v %v (%v)", run, logShared, floodShared, err)
		}
		if run == 1 {
			if _, err := db.Exec(`INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES ('B0B0', 4, 1)`); err != nil {
				t.Fatal(err)
			}
		}
	}
	var v int
	if err := db.QueryRow(`SELECT shared_per_hour FROM gateway_scout_settings WHERE observer = 'B0B0'`).Scan(&v); err != nil || v != 4 {
		t.Fatalf("a value did not survive the second run: %d (%v)", v, err)
	}
}

// Apply makes them on a new database, twice without an error.
func TestGatewayScoutSharingApplied(t *testing.T) {
	db := minimalDB(t)
	for run := 1; run <= 2; run++ {
		if err := Apply(db, nil); err != nil {
			t.Fatalf("Apply %d: %v", run, err)
		}
	}
	sharingMade(t, db)
}

// One row per Scout, upper case; a value of 0 or more, or NULL for the
// default; updated_at always set.
func TestGatewayScoutSettingsConstraints(t *testing.T) {
	db := minimalDB(t)
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	ins := `INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, ?, ?)`
	for i, v := range []interface{}{nil, 0, 10, 600} {
		if _, err := db.Exec(ins, []string{"B0B0", "C0C0", "D0D0", "E0E0"}[i], v, 1); err != nil {
			t.Errorf("value %v: %v", v, err)
		}
	}
	for name, args := range map[string][]interface{}{
		"a second row for a Scout": {"B0B0", 3, 1},
		"a lower-case Scout":       {"f0f0", 3, 1},
		"a negative value":         {"F1F1", -1, 1},
		"no time":                  {"F2F2", 3, nil},
		"no Scout":                 {nil, 3, 1},
	} {
		if _, err := db.Exec(ins, args...); err == nil {
			t.Errorf("%s: taken", name)
		}
	}
}
