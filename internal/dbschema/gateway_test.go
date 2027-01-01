package dbschema

import (
	"database/sql"
	"strings"
	"testing"
)

// A database migrated before phase 2 has the first six observer columns and
// the log table; the next start adds downlink_cli (contract §6) and
// ObserverIDNocaseIndex, and keeps the stored state.
func TestGatewaySchemaAddsCliToAnOlderMigration(t *testing.T) {
	db := minimalDB(t)
	for _, col := range []string{"downlink_v", "downlink_state", "downlink_budget_ms", "downlink_left_ms", "downlink_at", "downlink_source"} {
		if _, err := db.Exec(`ALTER TABLE observers ADD COLUMN ` + col + ` ` + gatewayObserverColumnTypes[col]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO observers (id, downlink_state, downlink_source) VALUES ('X', 'on', 'gw')`); err != nil {
		t.Fatal(err)
	}
	if has, _ := TableHasColumn(db, "observers", "downlink_cli"); has {
		t.Fatal("setup: downlink_cli already there")
	}
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	if has, err := TableHasColumn(db, "observers", "downlink_cli"); err != nil || !has {
		t.Fatalf("downlink_cli not added (%v)", err)
	}
	var state string
	var cli *int64
	if err := db.QueryRow(`SELECT downlink_state, downlink_cli FROM observers WHERE id = 'X'`).Scan(&state, &cli); err != nil {
		t.Fatal(err)
	}
	if state != "on" || cli != nil {
		t.Fatalf("state %q cli %v after the migration", state, cli)
	}
	if gatewayObserverColumnTypes["downlink_cli"] != "INTEGER" {
		t.Errorf("downlink_cli type %q", gatewayObserverColumnTypes["downlink_cli"])
	}
	var def string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = 'observers'`,
		ObserverIDNocaseIndex).Scan(&def); err != nil || !strings.Contains(def, "(id COLLATE NOCASE)") {
		t.Fatalf("%s: %q (%v)", ObserverIDNocaseIndex, def, err)
	}
}

// A database migrated before the ingestor kept the publish time of the last
// result that moved an observer's budget has the seven observer columns;
// the next start adds downlink_result_published_at, empty on the rows
// there, and keeps the stored state. It is the ingestor's own: it is not
// one of GatewayObserverColumns, which the server reads.
func TestGatewaySchemaAddsResultPublishedAtToAnOlderMigration(t *testing.T) {
	db := minimalDB(t)
	for _, col := range GatewayObserverColumns {
		if col == "downlink_result_published_at" {
			t.Fatal("downlink_result_published_at is among the columns the server reads")
		}
		if _, err := db.Exec(`ALTER TABLE observers ADD COLUMN ` + col + ` ` + gatewayObserverColumnTypes[col]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO observers (id, downlink_state, downlink_left_ms, downlink_source) VALUES ('X', 'on', 30000, 'gw')`); err != nil {
		t.Fatal(err)
	}
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	var state string
	var left int
	var at sql.NullInt64
	if err := db.QueryRow(`SELECT downlink_state, downlink_left_ms, downlink_result_published_at FROM observers WHERE id = 'X'`).
		Scan(&state, &left, &at); err != nil {
		t.Fatal(err)
	}
	if state != "on" || left != 30000 || at.Valid {
		t.Fatalf("state %q left %d result published_at %v after the migration", state, left, at)
	}
	if err := EnsureGateway(db); err != nil {
		t.Fatalf("second run: %v", err)
	}
}

func TestGatewaySchemaApplied(t *testing.T) {
	db := minimalDB(t)
	if err := Apply(db, nil); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	for _, col := range append(append([]string(nil), GatewayObserverColumns...), "downlink_result_published_at") {
		has, err := TableHasColumn(db, "observers", col)
		if err != nil || !has {
			t.Errorf("observers.%s missing (%v)", col, err)
		}
	}
	for _, col := range []string{"id", "seq", "created_at", "account_id", "observer", "target", "source",
		"route", "payload_type", "len", "packet_hash", "sender_key", "status", "reason", "exp",
		"published_at", "airtime_ms", "left_ms", "result_at", "observer_at", "kind", "via", "site_admin", "started_at"} {
		has, err := TableHasColumn(db, "gateway_log", col)
		if err != nil || !has {
			t.Errorf("gateway_log.%s missing (%v)", col, err)
		}
	}
	for _, idx := range []string{"idx_gateway_log_seq", "idx_gateway_log_created", "idx_gateway_log_hash",
		"idx_gateway_log_observer", "idx_gateway_log_account", "idx_gateway_log_update", ObserverIDNocaseIndex} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?`, idx).Scan(&n); err != nil || n != 1 {
			t.Errorf("index %s missing", idx)
		}
	}
	for table, cols := range map[string][]string{
		"gateway_telemetry_key": {"id", "pubkey", "created_at"},
		"gateway_telemetry_nodes": {"pubkey", "account_id", "observer", "enabled_at", "last_try_at", "last_ok_at", "last_flood_at", "path_at", "last_error", "try_id", "awaiting", "sensors_at", "last_status", "last_status_at", "misses",
			"owner_at", "firmware", "firmware_at", "neighbours_at", "neighbours_answer_at", "neighbours_total", "owner_retry", "neighbours_retry",
			"clock_at", "clock_retry", "clock_offset", "forwarding_off", "clock_answer_at", "last_ok_observer"},
		"gateway_telemetry_series":     {"id", "pubkey", "name", "channel"},
		"gateway_telemetry_readings":   {"series", "at", "value"},
		"gateway_telemetry_daily":      {"series", "day", "n", "sum", "min", "max"},
		"gateway_telemetry_hidden":     {"pubkey", "hidden_at"},
		"gateway_telemetry_floods":     {"at", "pubkey", "observer"},
		"gateway_telemetry_neighbours": {"pubkey", "prefix", "heard_secs", "snr"},
	} {
		for _, col := range cols {
			has, err := TableHasColumn(db, table, col)
			if err != nil || !has {
				t.Errorf("%s.%s missing (%v)", table, col, err)
			}
		}
	}
	for _, idx := range []string{"idx_gateway_telemetry_floods_at", "idx_gateway_telemetry_floods_observer"} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?`, idx).Scan(&n); err != nil || n != 1 {
			t.Errorf("index %s missing", idx)
		}
	}
	// The readings table from before is not created,
	// nor its two indexes.
	for _, name := range []string{"gateway_telemetry", "idx_gateway_telemetry_node", "idx_gateway_telemetry_at"} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name = ?`, name).Scan(&n); err != nil || n != 0 {
			t.Errorf("%s created (%d, %v)", name, n, err)
		}
	}
	// One key row only.
	if _, err := db.Exec(`INSERT INTO gateway_telemetry_key (id, pubkey, created_at) VALUES (2, 'x', 1)`); err == nil {
		t.Error("a second key row was taken")
	}
	// One row per neighbour of a repeater.
	ins := `INSERT INTO gateway_telemetry_neighbours (pubkey, prefix, heard_secs, snr) VALUES ('p', 'a1a1a1a1a1a1', 1, 2.5)`
	if _, err := db.Exec(ins); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ins); err == nil {
		t.Error("a neighbour was taken twice")
	}
	// Idempotent.
	if err := Apply(db, nil); err != nil {
		t.Fatalf("second Apply: %v", err)
	}
}

// The readings' shape (with a daily rollup): one series
// per (repeater, name, channel); one reading per series and second, and one
// day row per series and day, both keyed without a rowid. An older
// database's gateway_telemetry is left alone here: the ingestor drops it at
// start.
func TestGatewayTelemetryReadingsShape(t *testing.T) {
	db := minimalDB(t)
	if _, err := db.Exec(`CREATE TABLE gateway_telemetry (pubkey TEXT NOT NULL, at INTEGER NOT NULL, name TEXT NOT NULL,
		channel INTEGER NOT NULL, value REAL NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	var old int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'gateway_telemetry'`).Scan(&old); err != nil || old != 1 {
		t.Fatalf("the schema step touched the older table: %d %v", old, err)
	}
	mustExec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	mustExec(`INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES ('p', 'voltage', 1)`)
	if _, err := db.Exec(`INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES ('p', 'voltage', 1)`); err == nil {
		t.Error("a series was taken twice")
	}
	mustExec(`INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES ('p', 'voltage', 2)`)
	mustExec(`INSERT INTO gateway_telemetry_readings (series, at, value) VALUES (1, 100, 4.1)`)
	if _, err := db.Exec(`INSERT INTO gateway_telemetry_readings (series, at, value) VALUES (1, 100, 4.2)`); err == nil {
		t.Error("two readings of one series in one second")
	}
	mustExec(`INSERT INTO gateway_telemetry_readings (series, at, value) VALUES (2, 100, 4.2)`)
	if _, err := db.Exec(`INSERT INTO gateway_telemetry_readings (series, at, value) VALUES (1, 101, NULL)`); err == nil {
		t.Error("a reading without a value")
	}
	mustExec(`INSERT INTO gateway_telemetry_daily (series, day, n, sum, min, max) VALUES (1, 0, 1, 4.1, 4.1, 4.1)`)
	if _, err := db.Exec(`INSERT INTO gateway_telemetry_daily (series, day, n, sum, min, max) VALUES (1, 0, 1, 4.1, 4.1, 4.1)`); err == nil {
		t.Error("two day rows of one series and day")
	}
	for _, table := range []string{"gateway_telemetry_readings", "gateway_telemetry_daily"} {
		if _, err := db.Exec(`SELECT rowid FROM ` + table); err == nil {
			t.Errorf("%s has a rowid", table)
		}
	}
	if err := Apply(db, nil); err != nil {
		t.Fatalf("second Apply: %v", err)
	}
}

// seq orders the result stream the server polls; two rows may not share one.
func TestGatewayLogSeqIsUnique(t *testing.T) {
	db := minimalDB(t)
	if err := Apply(db, nil); err != nil {
		t.Fatal(err)
	}
	ins := `INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route,
		payload_type, len, packet_hash, status) VALUES (?, ?, 1, 'a', 'O', 't', 's', 2, 0, 22, 'h', 'published')`
	if _, err := db.Exec(ins, "a1", 1); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ins, "a2", 1); err == nil {
		t.Fatal("a repeated seq was accepted")
	}
}

// A database an earlier ingestor migrated gets the newer columns: the log's
// kind, the nodes' back-off counters (0), the awaited request's id (none),
// when the sensors were last asked and the last status (none), and the
// daily requests' (none, and not to be asked once more), and the neighbours
// table, and the clock's (none, not to be asked once more). The oldest had
// none of them; the next had the counters but no try_id; then came try_id,
// the status's columns, the daily ones, the once more's and, last, the
// clock's, each case below having all but what came after it.
func TestGatewaySchemaAddsNewerColumns(t *testing.T) {
	firstCols := ", try_id TEXT, awaiting INTEGER NOT NULL DEFAULT 0, sensors_at INTEGER, last_status BLOB, last_status_at INTEGER," +
		" misses INTEGER NOT NULL DEFAULT 0"
	for name, backoff := range map[string]string{"no counters": "",
		"counters, no try_id": ", awaiting INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0",
		"no status":           ", try_id TEXT, awaiting INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0",
		"no daily columns":    firstCols,
		"no once more": firstCols + ", owner_at INTEGER, firmware TEXT, firmware_at INTEGER, neighbours_at INTEGER, neighbours_answer_at INTEGER," +
			" neighbours_total INTEGER",
		"no clock": firstCols + ", owner_at INTEGER, firmware TEXT, firmware_at INTEGER, neighbours_at INTEGER," +
			" neighbours_answer_at INTEGER, neighbours_total INTEGER, owner_retry INTEGER NOT NULL DEFAULT 0," +
			" neighbours_retry INTEGER NOT NULL DEFAULT 0"} {
		t.Run(name, func(t *testing.T) {
			db := minimalDB(t)
			for _, stmt := range []string{
				`CREATE TABLE gateway_log (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, created_at INTEGER NOT NULL,
					account_id TEXT NOT NULL, observer TEXT NOT NULL, target TEXT NOT NULL, source TEXT NOT NULL,
					route INTEGER NOT NULL, payload_type INTEGER NOT NULL, len INTEGER NOT NULL, packet_hash TEXT NOT NULL,
					sender_key TEXT, status TEXT NOT NULL, reason TEXT, exp INTEGER, published_at INTEGER,
					airtime_ms INTEGER, left_ms INTEGER, result_at INTEGER, observer_at INTEGER)`,
				`CREATE TABLE gateway_telemetry_nodes (pubkey TEXT PRIMARY KEY, account_id TEXT NOT NULL,
					observer TEXT NOT NULL, enabled_at INTEGER NOT NULL, last_try_at INTEGER, last_ok_at INTEGER,
					last_flood_at INTEGER, path_at INTEGER, last_error TEXT` + backoff + `)`,
				`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES ('p', 'a', 'O', 1)`,
			} {
				if _, err := db.Exec(stmt); err != nil {
					t.Fatal(err)
				}
			}
			if err := Apply(db, nil); err != nil {
				t.Fatalf("Apply: %v", err)
			}
			for _, c := range [][2]string{{"gateway_log", "kind"}, {"gateway_log", "via"}, {"gateway_telemetry_nodes", "awaiting"},
				{"gateway_telemetry_nodes", "try_id"}, {"gateway_telemetry_nodes", "sensors_at"}, {"gateway_telemetry_nodes", "last_status"},
				{"gateway_telemetry_nodes", "last_status_at"}, {"gateway_telemetry_nodes", "misses"},
				{"gateway_telemetry_nodes", "owner_at"}, {"gateway_telemetry_nodes", "firmware"}, {"gateway_telemetry_nodes", "firmware_at"},
				{"gateway_telemetry_nodes", "neighbours_at"}, {"gateway_telemetry_nodes", "neighbours_answer_at"},
				{"gateway_telemetry_nodes", "neighbours_total"}, {"gateway_telemetry_nodes", "owner_retry"},
				{"gateway_telemetry_nodes", "neighbours_retry"}, {"gateway_telemetry_neighbours", "snr"},
				{"gateway_telemetry_nodes", "clock_at"}, {"gateway_telemetry_nodes", "clock_retry"},
				{"gateway_telemetry_nodes", "clock_offset"}, {"gateway_telemetry_nodes", "forwarding_off"},
				{"gateway_telemetry_nodes", "clock_answer_at"}, {"gateway_telemetry_nodes", "last_ok_observer"}} {
				if has, err := TableHasColumn(db, c[0], c[1]); err != nil || !has {
					t.Errorf("%s.%s not added (%v)", c[0], c[1], err)
				}
			}
			var daily int
			if err := db.QueryRow(`SELECT COUNT(*) FROM gateway_telemetry_nodes WHERE pubkey = 'p' AND owner_at IS NULL AND firmware IS NULL
				AND firmware_at IS NULL AND neighbours_at IS NULL AND neighbours_answer_at IS NULL AND neighbours_total IS NULL
				AND owner_retry = 0 AND neighbours_retry = 0 AND clock_at IS NULL AND clock_retry = 0
				AND clock_offset IS NULL AND forwarding_off IS NULL AND clock_answer_at IS NULL AND last_ok_observer IS NULL`).Scan(&daily); err != nil || daily != 1 {
				t.Fatalf("old row's daily columns not empty (%v)", err)
			}
			var awaiting, misses int
			var tryID sql.NullString
			var sensorsAt, lastStatusAt sql.NullInt64
			var lastStatus []byte
			if err := db.QueryRow(`SELECT awaiting, try_id, sensors_at, last_status, last_status_at, misses FROM gateway_telemetry_nodes WHERE pubkey = 'p'`).
				Scan(&awaiting, &tryID, &sensorsAt, &lastStatus, &lastStatusAt, &misses); err != nil || awaiting != 0 || tryID.Valid ||
				sensorsAt.Valid || lastStatus != nil || lastStatusAt.Valid || misses != 0 {
				t.Fatalf("old row: %d %v %v %x %v %d %v", awaiting, tryID, sensorsAt, lastStatus, lastStatusAt, misses, err)
			}
		})
	}
}

// A database migrated before updates through MeshView has the observer
// columns up to downlink_cli and the log table; the next start adds
// downlink_update (contract §6) and keeps the stored state.
func TestGatewaySchemaAddsUpdateToAnOlderMigration(t *testing.T) {
	db := minimalDB(t)
	n := len(GatewayObserverColumns)
	if GatewayObserverColumns[n-2] != "downlink_update" || GatewayObserverColumns[n-1] != "downlink_seen_at" {
		t.Fatalf("the last observer columns are %v, want downlink_update then downlink_seen_at", GatewayObserverColumns[n-2:])
	}
	for _, col := range GatewayObserverColumns[:n-2] {
		if _, err := db.Exec(`ALTER TABLE observers ADD COLUMN ` + col + ` ` + gatewayObserverColumnTypes[col]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO observers (id, downlink_state, downlink_source, downlink_cli) VALUES ('X', 'on', 'gw', 1)`); err != nil {
		t.Fatal(err)
	}
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	if has, err := TableHasColumn(db, "observers", "downlink_update"); err != nil || !has {
		t.Fatalf("downlink_update not added (%v)", err)
	}
	var state string
	var cli, update *int64
	if err := db.QueryRow(`SELECT downlink_state, downlink_cli, downlink_update FROM observers WHERE id = 'X'`).Scan(&state, &cli, &update); err != nil {
		t.Fatal(err)
	}
	if state != "on" || cli == nil || *cli != 1 || update != nil {
		t.Fatalf("state %q cli %v update %v after the migration", state, cli, update)
	}
	if gatewayObserverColumnTypes["downlink_update"] != "INTEGER" {
		t.Errorf("downlink_update type %q", gatewayObserverColumnTypes["downlink_update"])
	}
}

// A database migrated before companion Scouts has the observer columns up
// to downlink_update; the next start adds downlink_seen_at last, empty, and
// keeps the stored state, so the sign-in rule falls back to downlink_at.
func TestGatewaySchemaAddsSeenAtToAnOlderMigration(t *testing.T) {
	db := minimalDB(t)
	for _, col := range GatewayObserverColumns[:len(GatewayObserverColumns)-1] {
		if _, err := db.Exec(`ALTER TABLE observers ADD COLUMN ` + col + ` ` + gatewayObserverColumnTypes[col]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO observers (id, downlink_state, downlink_at, downlink_source) VALUES ('X', 'on', 1700000000, 'gw')`); err != nil {
		t.Fatal(err)
	}
	if err := EnsureGateway(db); err != nil {
		t.Fatal(err)
	}
	var state string
	var at int64
	var seen *int64
	if err := db.QueryRow(`SELECT downlink_state, downlink_at, downlink_seen_at FROM observers WHERE id = 'X'`).Scan(&state, &at, &seen); err != nil {
		t.Fatal(err)
	}
	if state != "on" || at != 1700000000 || seen != nil {
		t.Fatalf("state %q at %d seen %v after the migration", state, at, seen)
	}
	if gatewayObserverColumnTypes["downlink_seen_at"] != "INTEGER" {
		t.Errorf("downlink_seen_at type %q", gatewayObserverColumnTypes["downlink_seen_at"])
	}
}

// A database from the quick fix on top of v0.2.14.1 has downlink_seen_at
// right after downlink_cli and no downlink_update: that version came before
// updates through MeshView. The next start adds downlink_update and keeps
// every stored value, the sign-in period's time included.
func TestGatewaySchemaAddsUpdateAfterSeenAt(t *testing.T) {
	db := minimalDB(t)
	for _, col := range GatewayObserverColumns {
		if col == "downlink_update" {
			continue
		}
		if _, err := db.Exec(`ALTER TABLE observers ADD COLUMN ` + col + ` ` + gatewayObserverColumnTypes[col]); err != nil {
			t.Fatal(err)
		}
	}
	if has, err := TableHasColumn(db, "observers", "downlink_update"); err != nil || has {
		t.Fatalf("the starting database has downlink_update (%v)", err)
	}
	if _, err := db.Exec(`INSERT INTO observers (id, downlink_state, downlink_at, downlink_source, downlink_cli, downlink_seen_at)
		VALUES ('X', 'on', 1700000000, 'gw', 1, 1700000100)`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ { // the second start changes nothing
		if err := EnsureGateway(db); err != nil {
			t.Fatal(err)
		}
	}
	if has, err := TableHasColumn(db, "observers", "downlink_update"); err != nil || !has {
		t.Fatalf("downlink_update not added (%v)", err)
	}
	var state, source string
	var at, cli, seen int64
	var update *int64
	if err := db.QueryRow(`SELECT downlink_state, downlink_at, downlink_source, downlink_cli, downlink_seen_at, downlink_update
		FROM observers WHERE id = 'X'`).Scan(&state, &at, &source, &cli, &seen, &update); err != nil {
		t.Fatal(err)
	}
	if state != "on" || at != 1700000000 || source != "gw" || cli != 1 || seen != 1700000100 || update != nil {
		t.Fatalf("state %q at %d source %q cli %d seen %d update %v after the migration", state, at, source, cli, seen, update)
	}
}
