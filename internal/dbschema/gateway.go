package dbschema

import (
	"database/sql"
	"fmt"
)

// GatewayObserverColumns are the observers columns that hold an observer's
// last reported downlink object (docs/specs/gateway-downlink.md §6), the
// time it reported it, and the MQTT source it came through. The server
// reads them only behind its self-healing hasGateway flag, which probes
// downlink_source. downlink_cli (phase 2), downlink_update (a Scout's
// update, §6) and then downlink_seen_at come last: a database migrated
// before them gets them after the log table, so a server that reads one
// must probe for it itself. downlink_seen_at is the time of the last status
// that carried the object; unlike downlink_at, a status without it never
// clears it, so a Scout's key stays blocked from signing in for its period
// (channelregistry/account scout.go) after the downlink is turned off.
var GatewayObserverColumns = []string{
	"downlink_v", "downlink_state", "downlink_budget_ms", "downlink_left_ms", "downlink_at", "downlink_source",
	"downlink_cli", "downlink_update", "downlink_seen_at",
}

var gatewayObserverColumnTypes = map[string]string{
	"downlink_v":         "INTEGER",
	"downlink_state":     "TEXT",
	"downlink_budget_ms": "INTEGER",
	"downlink_left_ms":   "INTEGER",
	"downlink_at":        "INTEGER",
	"downlink_source":    "TEXT",
	"downlink_cli":       "INTEGER",
	"downlink_update":    "INTEGER",
	"downlink_seen_at":   "INTEGER",
}

// ObserverIDNocaseIndex is the index on observers(id COLLATE NOCASE). The
// identity rule reads an observer's name by its node's key in any case
// (gateway.SQLObserverNames), as ids are stored as their topics spell
// them; the primary key's index compares bytes, so without this one each
// read would scan observers.
const ObserverIDNocaseIndex = "idx_observers_id_nocase"

// EnsureGateway applies the gateway migration exactly as Apply does, for
// tests that need it on a database without the rest of the schema. The
// observers table must exist.
func EnsureGateway(rw *sql.DB) error {
	return ensureGatewaySchema(rw, func(string, ...interface{}) {})
}

// ensureGatewaySchema adds the observer downlink columns,
// ObserverIDNocaseIndex and the gateway audit log (§9). One row per
// command: who sent what where (packet header fields only, never the
// payload), and what became of it. seq is bumped on every status change,
// so the server can stream results by polling seq > its cursor.
func ensureGatewaySchema(rw *sql.DB, logf Logger) error {
	for _, col := range GatewayObserverColumns {
		has, err := TableHasColumn(rw, "observers", col)
		if err != nil {
			return err
		}
		if has {
			continue
		}
		// PREFLIGHT: async=true reason="single nullable column ALTER on observers (~1k rows in prod), no default, so SQLite only updates the schema, no row scan"
		if _, err := rw.Exec(fmt.Sprintf("ALTER TABLE observers ADD COLUMN %s %s", col, gatewayObserverColumnTypes[col])); err != nil {
			return err
		}
		logf("[dbschema] added %s column to observers", col)
	}
	// downlink_result_published_at is the published_at of the command whose
	// result last moved downlink_left_ms, so an older decision that arrives
	// later does not replace a newer one. NULL until a result moves it, and
	// again after each live status: a status starts the comparison afresh.
	// The ingestor's own: the server does not read it, so it is not one of
	// GatewayObserverColumns.
	if err := addColumnIfMissing(rw, "observers", "downlink_result_published_at", "INTEGER", logf); err != nil {
		return err
	}
	// Made before the gateway tables the server probes for, so a server that
	// reads observer names for the gateway finds it.
	// PREFLIGHT: async=false reason="index on observers (~1k rows in prod): one pass over a small table, once"
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS ` + ObserverIDNocaseIndex + ` ON observers(id COLLATE NOCASE)`); err != nil {
		return fmt.Errorf("%s: %w", ObserverIDNocaseIndex, err)
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS gateway_log (
		id TEXT PRIMARY KEY,
		seq INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		account_id TEXT NOT NULL,
		observer TEXT NOT NULL,
		target TEXT NOT NULL,
		source TEXT NOT NULL,
		route INTEGER NOT NULL,
		payload_type INTEGER NOT NULL,
		len INTEGER NOT NULL,
		packet_hash TEXT NOT NULL,
		sender_key TEXT,
		status TEXT NOT NULL,
		reason TEXT,
		exp INTEGER,
		published_at INTEGER,
		airtime_ms INTEGER,
		left_ms INTEGER,
		result_at INTEGER,
		observer_at INTEGER,
		kind TEXT
	)`); err != nil {
		return fmt.Errorf("create gateway_log: %w", err)
	}
	// kind is 'telemetry' for background telemetry's own packets,
	// NULL for a browser's: the two count against different limits.
	if err := addColumnIfMissing(rw, "gateway_log", "kind", "TEXT", logf); err != nil {
		return err
	}
	// via is the listener a browser's command came through (phase 2, §10):
	// 'console' for the admin console's, NULL for the main app's and for
	// telemetry. Only the console's may carry CLI.
	if err := addColumnIfMissing(rw, "gateway_log", "via", "TEXT", logf); err != nil {
		return err
	}
	// site_admin is 1 for a command the server marked as a site admin's
	// (gateway.siteAdminAccounts, §9): to a repeater, or through an
	// observer, the account has no link to. NULL otherwise. It records the
	// server's claim, not how the command went out: the ingestor checks the
	// account against its own list again and refuses the command when it is
	// not there, and a refused row keeps the mark. Rarely, a link made
	// between the two checks lets a marked command go out by ownership.
	// Read it together with the row's status.
	if err := addColumnIfMissing(rw, "gateway_log", "site_admin", "INTEGER", logf); err != nil {
		return err
	}
	// started_at is when a Scout answered an update message (kind
	// 'update') started, our clock, set once: the per-Scout limit counts
	// it whatever result follows. NULL otherwise. It comes after kind, so
	// a server that probes it may read kind.
	if err := addColumnIfMissing(rw, "gateway_log", "started_at", "INTEGER", logf); err != nil {
		return err
	}
	// What became of an update the Scout answered started (gateway's
	// Outcome* names), all NULL on other rows: firmware_before is the build
	// the Scout reported when the update was published, firmware_after the
	// other build a status showed after started (set with the outcome
	// "unconfirmed" and kept after it), outcome_at when the outcome was
	// decided (Unix s, our clock). outcome comes last, so a server that
	// reads these probes it.
	for _, c := range []struct{ col, decl string }{
		{"firmware_before", "TEXT"},
		{"firmware_after", "TEXT"},
		{"outcome_at", "INTEGER"},
		{"outcome", "TEXT"},
	} {
		if err := addColumnIfMissing(rw, "gateway_log", c.col, c.decl, logf); err != nil {
			return err
		}
	}
	for _, stmt := range []string{
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_gateway_log_seq ON gateway_log(seq)`,
		`CREATE INDEX IF NOT EXISTS idx_gateway_log_created ON gateway_log(created_at)`,
		`CREATE INDEX IF NOT EXISTS idx_gateway_log_hash ON gateway_log(packet_hash)`,
		`CREATE INDEX IF NOT EXISTS idx_gateway_log_observer ON gateway_log(observer, published_at)`,
		`CREATE INDEX IF NOT EXISTS idx_gateway_log_account ON gateway_log(account_id, created_at)`,
		// The update rows of one Scout, for the update runner's two reads
		// (gateway.SQLUpdateInProgress and SQLUpdatesStarted), which name
		// the kind as this literal.
		// PREFLIGHT: async=true reason="partial index over the update rows only (a handful per Scout); building it reads gateway_log once, which logDays bounds (30 days by default)"
		`CREATE INDEX IF NOT EXISTS idx_gateway_log_update ON gateway_log(observer) WHERE kind = 'update'`,
	} {
		if _, err := rw.Exec(stmt); err != nil {
			return fmt.Errorf("gateway_log index: %w", err)
		}
	}
	return ensureGatewayTelemetrySchema(rw, logf)
}

// ensureGatewayTelemetrySchema adds background telemetry:
//   - gateway_telemetry_key: MeshView's telemetry public key, one row, so
//     the server can show owners the key to grant (`setperm <key> 1`). The
//     private key stays in a file only the ingestor reads;
//   - gateway_telemetry_nodes: the repeaters their verified owner opted in,
//     the observer to ask through, and how collecting goes;
//   - gateway_telemetry_series, _readings and _daily: the readings (with a
//     daily rollup). A series is one
//     (repeater, name, channel); a reading is one value of a series in one
//     second, the first kept; a day row is n, sum, min and max of a series'
//     readings in one UTC day (day = at / 86400), written with each reading
//     that went in. Readings and day rows are pruned to the retention. The
//     readings table of the old shape, gateway_telemetry, is no longer
//     created: the ingestor drops it at start;
//   - gateway_telemetry_hidden: repeaters the instance admin hid from the
//     public (gateway.telemetry.adminCanHide); kept when the owner opts out;
//   - gateway_telemetry_floods: answers that came by flood, for telemetry's
//     own budget, pruned after a few hours.
//
// awaiting and misses on gateway_telemetry_nodes count unanswered requests
// for the back-off; try_id is the command id of the request awaited, so its
// observer's result finds it. With the status on, sensors_at is
// when the sensors were last asked, and last_status the stats of the last
// status answer (RepeaterStats, 56 bytes as they came) with its time, for
// the next answer's rates.
//
// The daily requests: owner_at and neighbours_at are when they
// were last asked; firmware and firmware_at the version from the last owner
// answer; neighbours_answer_at and neighbours_total the last neighbours
// answer, whose list (the strongest, by key prefix) is
// gateway_telemetry_neighbours, replaced on each answer. owner_retry and
// neighbours_retry are 1 while the last ask went out as the day's first:
// unanswered, it is asked once more at the next answered turn. They are the
// ingestor's own; the server does not read them.
//
// The clock: clock_at is when it was last asked and clock_retry
// its once more, as above; clock_offset (the repeater's clock minus ours, in
// seconds), forwarding_off (0 or 1) and clock_answer_at the last answer.
//
// last_ok_observer is the observer the request of the last stored answer
// went through (last_ok_at's): the Scout's list shows last_ok_at only on
// that observer's list, so a move to another observer starts its list with
// no time. It is the last column added, after every
// other the server reads, and gateway_telemetry_neighbours the last table:
// the server takes both as the sign the migration is in.
func ensureGatewayTelemetrySchema(rw *sql.DB, logf Logger) error {
	for _, stmt := range []string{
		`CREATE TABLE IF NOT EXISTS gateway_telemetry_key (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			pubkey TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS gateway_telemetry_nodes (
			pubkey TEXT PRIMARY KEY,
			account_id TEXT NOT NULL,
			observer TEXT NOT NULL,
			enabled_at INTEGER NOT NULL,
			last_try_at INTEGER,
			last_ok_at INTEGER,
			last_flood_at INTEGER,
			path_at INTEGER,
			last_error TEXT,
			try_id TEXT,
			awaiting INTEGER NOT NULL DEFAULT 0,
			sensors_at INTEGER,
			last_status BLOB,
			last_status_at INTEGER,
			misses INTEGER NOT NULL DEFAULT 0,
			owner_at INTEGER,
			firmware TEXT,
			firmware_at INTEGER,
			neighbours_at INTEGER,
			neighbours_answer_at INTEGER,
			neighbours_total INTEGER,
			owner_retry INTEGER NOT NULL DEFAULT 0,
			neighbours_retry INTEGER NOT NULL DEFAULT 0,
			clock_at INTEGER,
			clock_retry INTEGER NOT NULL DEFAULT 0,
			clock_offset INTEGER,
			forwarding_off INTEGER,
			clock_answer_at INTEGER,
			last_ok_observer TEXT,
			hop TEXT,
			path_due INTEGER NOT NULL DEFAULT 0,
			path_ok INTEGER NOT NULL DEFAULT 0,
			auto_switch INTEGER NOT NULL DEFAULT 0,
			switched_at INTEGER,
			switched_from_observer TEXT,
			switched_from_hop TEXT,
			own_observer TEXT,
			own_hops TEXT
		)`,
		`CREATE TABLE IF NOT EXISTS gateway_telemetry_series (
			id INTEGER PRIMARY KEY,
			pubkey TEXT NOT NULL,
			name TEXT NOT NULL,
			channel INTEGER NOT NULL,
			UNIQUE (pubkey, name, channel)
		)`,
		`CREATE TABLE IF NOT EXISTS gateway_telemetry_readings (
			series INTEGER NOT NULL,
			at INTEGER NOT NULL,
			value REAL NOT NULL,
			PRIMARY KEY (series, at)
		) WITHOUT ROWID`,
		`CREATE TABLE IF NOT EXISTS gateway_telemetry_daily (
			series INTEGER NOT NULL,
			day INTEGER NOT NULL,
			n INTEGER NOT NULL,
			sum REAL NOT NULL,
			min REAL NOT NULL,
			max REAL NOT NULL,
			PRIMARY KEY (series, day)
		) WITHOUT ROWID`,
		`CREATE TABLE IF NOT EXISTS gateway_telemetry_hidden (
			pubkey TEXT PRIMARY KEY,
			hidden_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS gateway_telemetry_floods (
			at INTEGER NOT NULL,
			pubkey TEXT NOT NULL,
			observer TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_floods_at ON gateway_telemetry_floods(at)`,
		`CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_floods_observer ON gateway_telemetry_floods(observer, at)`,
	} {
		if _, err := rw.Exec(stmt); err != nil {
			return fmt.Errorf("gateway telemetry schema: %w", err)
		}
	}
	for _, c := range []struct{ col, decl string }{
		{"awaiting", "INTEGER NOT NULL DEFAULT 0"},
		{"try_id", "TEXT"},
		{"sensors_at", "INTEGER"},
		{"last_status", "BLOB"},
		{"last_status_at", "INTEGER"},
		{"misses", "INTEGER NOT NULL DEFAULT 0"},
		{"owner_at", "INTEGER"},
		{"firmware", "TEXT"},
		{"firmware_at", "INTEGER"},
		{"neighbours_at", "INTEGER"},
		{"neighbours_answer_at", "INTEGER"},
		{"neighbours_total", "INTEGER"},
		{"owner_retry", "INTEGER NOT NULL DEFAULT 0"},
		{"neighbours_retry", "INTEGER NOT NULL DEFAULT 0"},
		{"clock_at", "INTEGER"},
		{"clock_retry", "INTEGER NOT NULL DEFAULT 0"},
		{"clock_offset", "INTEGER"},
		{"forwarding_off", "INTEGER"},
		{"clock_answer_at", "INTEGER"},
		{"last_ok_observer", "TEXT"},
		// One hop: hop is the repeater in between, the first 2
		// bytes of its key as lowercase hex (NULL: none). path_due is 1 while
		// the target may keep another way back for our key than the row's,
		// path_ok 1 once an answer followed the last PATH along it.
		{"hop", "TEXT"},
		{"path_due", "INTEGER NOT NULL DEFAULT 0"},
		{"path_ok", "INTEGER NOT NULL DEFAULT 0"},
		// The automatic switch of route: auto_switch 1 while
		// the owner has it on; switched_at the last switch (Unix s), kept
		// across the owner's own changes; switched_from_* the route switched
		// from, until the owner picks a route again.
		{"auto_switch", "INTEGER NOT NULL DEFAULT 0"},
		{"switched_at", "INTEGER"},
		{"switched_from_observer", "TEXT"},
		{"switched_from_hop", "TEXT"},
		// The owner's own route, kept apart from the route in
		// use so an automatic switch leaves it: own_observer is NULL while
		// the route in use is one the page offered, own_hops NULL for an own
		// route with no hops. The server reads the schema as ready by
		// switched_from_hop until it reads these.
		{"own_observer", "TEXT"},
		{"own_hops", "TEXT"},
	} {
		if err := addColumnIfMissing(rw, "gateway_telemetry_nodes", c.col, c.decl, logf); err != nil {
			return err
		}
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS gateway_telemetry_neighbours (
			pubkey TEXT NOT NULL,
			prefix TEXT NOT NULL,
			heard_secs INTEGER NOT NULL,
			snr REAL NOT NULL,
			PRIMARY KEY (pubkey, prefix)
		)`); err != nil {
		return fmt.Errorf("gateway telemetry schema: %w", err)
	}
	// The server's routes look for the lists that name a
	// repeater: by prefix, the key's second column.
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_neighbours_prefix
		ON gateway_telemetry_neighbours (prefix)`); err != nil {
		return fmt.Errorf("gateway telemetry schema: %w", err)
	}
	if err := ensureGatewayScoutGrantsSchema(rw); err != nil {
		return err
	}
	return ensureGatewayScoutSharingSchema(rw, logf)
}

// ensureGatewayScoutGrantsSchema makes gateway_scout_grants: a Scout's
// answer for one repeater whose owner asked for telemetry through it, one
// row per (Scout, repeater) pair. observer is the Scout in upper case and
// target the repeater in lower case, as gateway_telemetry_nodes keeps
// them. state is requested (asked, not decided), approved, declined or
// stopped (approved, then stopped). requested_at is when it was last
// asked, decided_at the last decision and approved_at the first approval
// (all Unix s; approved_at stays through a later stop or decline, for the
// public filter). decided_by is the account that decided, for the record
// only: it is never shown, has no foreign key, and deleting the account
// empties it while the grant stays. The ingestor writes it; the server
// reads it behind a probe flag.
func ensureGatewayScoutGrantsSchema(rw *sql.DB) error {
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS gateway_scout_grants (
			observer TEXT NOT NULL CHECK (observer = upper(observer)),
			target TEXT NOT NULL CHECK (target = lower(target)),
			state TEXT NOT NULL CHECK (state IN ('requested', 'approved', 'declined', 'stopped')),
			requested_at INTEGER NOT NULL,
			decided_at INTEGER,
			approved_at INTEGER,
			decided_by TEXT,
			PRIMARY KEY (observer, target)
		)`); err != nil {
		return fmt.Errorf("gateway scout grants schema: %w", err)
	}
	return nil
}

// ensureGatewayScoutSharingSchema adds others' share of a Scout's hourly
// budget: the marks on what a row of an account that did not own the
// Scout used (gateway_log.shared and gateway_telemetry_floods.shared, 1 or
// NULL, as site_admin is), a partial index on the approved pairs' target
// (the Scouts an automatic switch may take), then gateway_scout_settings,
// a Scout owner's own value (NULL for gateway.telemetry.sharedPerHour; no
// account, so nothing to clear when one is deleted). The server's probe
// looks for the table and the marks, the table last.
func ensureGatewayScoutSharingSchema(rw *sql.DB, logf Logger) error {
	if err := addColumnIfMissing(rw, "gateway_log", "shared", "INTEGER", logf); err != nil {
		return fmt.Errorf("gateway scout sharing schema: %w", err)
	}
	if err := addColumnIfMissing(rw, "gateway_telemetry_floods", "shared", "INTEGER", logf); err != nil {
		return fmt.Errorf("gateway scout sharing schema: %w", err)
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_gateway_scout_grants_approved ON gateway_scout_grants (target) WHERE state = 'approved'`); err != nil {
		return fmt.Errorf("gateway scout sharing schema: %w", err)
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS gateway_scout_settings (
			observer TEXT NOT NULL PRIMARY KEY CHECK (observer = upper(observer)),
			shared_per_hour INTEGER CHECK (shared_per_hour IS NULL OR shared_per_hour >= 0),
			updated_at INTEGER NOT NULL
		)`); err != nil {
		return fmt.Errorf("gateway scout sharing schema: %w", err)
	}
	return nil
}

// addColumnIfMissing adds a column to a table that lacks it.
func addColumnIfMissing(rw *sql.DB, table, col, decl string, logf Logger) error {
	has, err := TableHasColumn(rw, table, col)
	if err != nil || has {
		return err
	}
	// PREFLIGHT: async=true reason="nullable or constant-default column ALTER on a gateway table (small, new with the gateway) or on observers (~1k rows in prod), SQLite only updates the schema, no row scan"
	if _, err := rw.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", table, col, decl)); err != nil {
		return err
	}
	logf("[dbschema] added %s column to %s", col, table)
	return nil
}
