-- The statements ensureGatewayTelemetrySchema ran before the daily rollup, verbatim
-- from internal/dbschema/gateway.go at that time, in its order: the
-- first statement loop, the column adds (each only if the column is
-- missing; "-- column <name> <decl>"), then gateway_telemetry_neighbours.
-- A rollback image runs these at start (internal/dbschema/dbschema.go).
-- Statements end with a line holding only ";".

CREATE TABLE IF NOT EXISTS gateway_telemetry_key (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			pubkey TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)
;
CREATE TABLE IF NOT EXISTS gateway_telemetry_nodes (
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
			clock_answer_at INTEGER
		)
;
CREATE TABLE IF NOT EXISTS gateway_telemetry (
			pubkey TEXT NOT NULL,
			at INTEGER NOT NULL,
			name TEXT NOT NULL,
			channel INTEGER NOT NULL,
			value REAL NOT NULL
		)
;
CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_node ON gateway_telemetry(pubkey, at)
;
CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_at ON gateway_telemetry(at)
;
CREATE TABLE IF NOT EXISTS gateway_telemetry_hidden (
			pubkey TEXT PRIMARY KEY,
			hidden_at INTEGER NOT NULL
		)
;
CREATE TABLE IF NOT EXISTS gateway_telemetry_floods (
			at INTEGER NOT NULL,
			pubkey TEXT NOT NULL,
			observer TEXT NOT NULL
		)
;
CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_floods_at ON gateway_telemetry_floods(at)
;
CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_floods_observer ON gateway_telemetry_floods(observer, at)
;
-- column awaiting INTEGER NOT NULL DEFAULT 0
-- column try_id TEXT
-- column sensors_at INTEGER
-- column last_status BLOB
-- column last_status_at INTEGER
-- column misses INTEGER NOT NULL DEFAULT 0
-- column owner_at INTEGER
-- column firmware TEXT
-- column firmware_at INTEGER
-- column neighbours_at INTEGER
-- column neighbours_answer_at INTEGER
-- column neighbours_total INTEGER
-- column owner_retry INTEGER NOT NULL DEFAULT 0
-- column neighbours_retry INTEGER NOT NULL DEFAULT 0
-- column clock_at INTEGER
-- column clock_retry INTEGER NOT NULL DEFAULT 0
-- column clock_offset INTEGER
-- column forwarding_off INTEGER
-- column clock_answer_at INTEGER
CREATE TABLE IF NOT EXISTS gateway_telemetry_neighbours (
			pubkey TEXT NOT NULL,
			prefix TEXT NOT NULL,
			heard_secs INTEGER NOT NULL,
			snr REAL NOT NULL,
			PRIMARY KEY (pubkey, prefix)
		)
;
