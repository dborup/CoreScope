package dbschema

import (
	"database/sql"
	"strings"
	"testing"
)

// gateway_scout_grants: one row per (Scout, repeater) pair, the Scout in
// upper case and the repeater in lower case as the telemetry rows keep
// them, in one of four states, with when it was asked, last decided and
// first approved, and the deciding account for the record only (no
// foreign key: deleting the account empties it, the grant stays).

var scoutGrantColumns = []string{"observer", "target", "state", "requested_at", "decided_at", "approved_at", "decided_by"}

// oldGatewayDB is a database an ingestor from before the grants migrated:
// the gateway schema as it is today without gateway_scout_grants, with an
// observer and a telemetry row in it.
func oldGatewayDB(t *testing.T) *sql.DB {
	t.Helper()
	db := minimalDB(t)
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`DROP TABLE gateway_scout_grants`,
		`INSERT INTO observers (id, downlink_state, downlink_source) VALUES ('B0B0', 'on', 'gw')`,
		`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES ('ab', 'acct', 'B0B0', 1)`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	return db
}

func scoutGrantsMade(t *testing.T, db *sql.DB) {
	t.Helper()
	for _, col := range scoutGrantColumns {
		if has, err := TableHasColumn(db, "gateway_scout_grants", col); err != nil || !has {
			t.Errorf("gateway_scout_grants.%s missing (%v)", col, err)
		}
	}
	var def string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gateway_scout_grants'`).Scan(&def); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToUpper(def), "REFERENCES") {
		t.Errorf("a foreign key: %s", def)
	}
}

// The migration twice on an old database: the table comes in, the stored
// rows stay, and the second run changes nothing.
func TestGatewayScoutGrantsMigrateOldDatabaseTwice(t *testing.T) {
	db := oldGatewayDB(t)
	if has, _ := TableHasColumn(db, "gateway_scout_grants", "state"); has {
		t.Fatal("setup: the table is there already")
	}
	for run := 1; run <= 2; run++ {
		if err := EnsureGateway(db); err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		scoutGrantsMade(t, db)
		var obs, state string
		if err := db.QueryRow(`SELECT t.observer, o.downlink_state FROM gateway_telemetry_nodes t JOIN observers o ON o.id = t.observer
			WHERE t.pubkey = 'ab'`).Scan(&obs, &state); err != nil || obs != "B0B0" || state != "on" {
			t.Fatalf("run %d: the old rows: %q %q (%v)", run, obs, state, err)
		}
		if run == 1 {
			if _, err := db.Exec(`INSERT INTO gateway_scout_grants (observer, target, state, requested_at, decided_at, approved_at, decided_by)
				VALUES ('B0B0', 'ab', 'approved', 1, 2, 2, 'acct2')`); err != nil {
				t.Fatal(err)
			}
		}
	}
	var state, by string
	if err := db.QueryRow(`SELECT state, decided_by FROM gateway_scout_grants WHERE observer = 'B0B0' AND target = 'ab'`).Scan(&state, &by); err != nil ||
		state != "approved" || by != "acct2" {
		t.Fatalf("a grant did not survive the second run: %q %q (%v)", state, by, err)
	}
}

// Apply makes it on a new database, twice without an error.
func TestGatewayScoutGrantsApplied(t *testing.T) {
	db := minimalDB(t)
	for run := 1; run <= 2; run++ {
		if err := Apply(db, nil); err != nil {
			t.Fatalf("Apply %d: %v", run, err)
		}
	}
	scoutGrantsMade(t, db)
}

// One row per pair; the four states only; the Scout in upper case and the
// repeater in lower case; requested_at always set. decided_by may name an
// account that is not there.
func TestGatewayScoutGrantsConstraints(t *testing.T) {
	db := minimalDB(t)
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	ins := `INSERT INTO gateway_scout_grants (observer, target, state, requested_at, decided_by) VALUES (?, ?, ?, ?, ?)`
	for _, s := range []string{"requested", "approved", "declined", "stopped"} {
		if _, err := db.Exec(ins, "B0B0", "a"+s, s, 1, "no-such-account"); err != nil {
			t.Errorf("state %s: %v", s, err)
		}
	}
	for name, args := range map[string][]interface{}{
		"a second row for a pair":  {"B0B0", "arequested", "approved", 1, nil},
		"an unknown state":         {"B0B0", "ab", "maybe", 1, nil},
		"a lower-case Scout":       {"b0b0", "ab", "requested", 1, nil},
		"an upper-case repeater":   {"B0B0", "AB", "requested", 1, nil},
		"no time of the request":   {"B0B0", "ac", "requested", nil, nil},
		"no Scout":                 {nil, "ad", "requested", 1, nil},
		"no repeater":              {"B0B0", nil, "requested", 1, nil},
		"no state":                 {"B0B0", "ae", nil, 1, nil},
		"an empty state":           {"B0B0", "af", "", 1, nil},
		"a state in capitals":      {"B0B0", "ag", "APPROVED", 1, nil},
		"a state with a space":     {"B0B0", "ah", "approved ", 1, nil},
		"a Scout in mixed case":    {"B0b0", "ai", "requested", 1, nil},
		"a repeater in mixed case": {"B0B0", "aJ", "requested", 1, nil},
	} {
		if _, err := db.Exec(ins, args...); err == nil {
			t.Errorf("%s: taken", name)
		}
	}
}
