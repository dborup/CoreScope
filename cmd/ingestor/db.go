package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meshcore-analyzer/channelregistry/silencetrial"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/lora"
	"github.com/meshcore-analyzer/packetpath"
	"github.com/meshcore-analyzer/regions"
	_ "modernc.org/sqlite"
)

// DBStats tracks operational metrics for the ingestor database.
type DBStats struct {
	TransmissionsInserted  atomic.Int64
	ObservationsInserted   atomic.Int64
	DuplicateTransmissions atomic.Int64
	NodeUpserts            atomic.Int64
	ObserverUpserts        atomic.Int64
	WriteErrors            atomic.Int64
	SignatureDrops         atomic.Int64
	// RelayTouches counts nodes.last_seen refreshes driven by relay
	// participation rather than an ADVERT.
	RelayTouches atomic.Int64
	// WALCommits tracks every successful tx.Commit() that may have flushed
	// WAL pages.
	WALCommits atomic.Int64
	// BackfillUpdates tracks per-named-backfill row write counts so an
	// infinite-loop backfill (cf #1119) is obvious from the perf page.
	BackfillUpdates sync.Map // name (string) -> *atomic.Int64
}

// IncBackfill increments the backfill counter for the given name, allocating
// the counter on first use.
func (s *DBStats) IncBackfill(name string) {
	v, ok := s.BackfillUpdates.Load(name)
	if !ok {
		nc := new(atomic.Int64)
		actual, loaded := s.BackfillUpdates.LoadOrStore(name, nc)
		if loaded {
			v = actual
		} else {
			v = nc
		}
	}
	v.(*atomic.Int64).Add(1)
}

// SnapshotBackfills returns a name->count copy of all backfill counters.
func (s *DBStats) SnapshotBackfills() map[string]int64 {
	out := make(map[string]int64)
	s.BackfillUpdates.Range(func(k, v interface{}) bool {
		out[k.(string)] = v.(*atomic.Int64).Load()
		return true
	})
	return out
}

// Store wraps the SQLite database for packet ingestion.
type Store struct {
	db           *sql.DB
	path         string // filesystem path to the SQLite DB (used to resolve queue dirs)
	Stats        DBStats
	scopeSupport regions.SupportCache

	stmtGetTxByHash            *sql.Stmt
	stmtInsertTransmission     *sql.Stmt
	stmtOrTxRouteMask          *sql.Stmt
	stmtInsertRouteMaskChange  *sql.Stmt
	stmtBumpTxLastSeen         *sql.Stmt
	stmtInsertObservation      *sql.Stmt
	stmtUpsertNode             *sql.Stmt
	stmtUpdateNode             *sql.Stmt
	stmtIncrementAdvertCount   *sql.Stmt
	stmtUpsertObserver         *sql.Stmt
	stmtGetObserverRowid       *sql.Stmt
	stmtUpdateObserverLastSeen *sql.Stmt
	stmtUpdateNodeTelemetry    *sql.Stmt
	stmtUpsertMetrics          *sql.Stmt
	stmtInsertPingTrigger      *sql.Stmt
	stmtSelectNodeForChange    *sql.Stmt
	stmtCheckInactiveNode      *sql.Stmt
	stmtInsertNodeChange       *sql.Stmt
	stmtTouchNodeLastSeen      *sql.Stmt

	sampleIntervalSec int
	backfillWg        sync.WaitGroup
	vacuumMu          sync.Mutex // coalesce overlapping maintenance passes, never blocks ingest

	// antennaClaims proves owner antenna-height claims at advert ingest
	// (#789 M2a); nil: no claims are matched. Set before ingest starts.
	antennaClaims *antennaClaimRunner

	// accounts proves owner sign-ins at advert ingest (#1018 M1); nil: no
	// sign-in is matched. Set before ingest starts.
	accounts *accountRunner

	// pruneMu serialises the channelDays prunes of PruneTransmissions.
	// packetPruneFloor is the packet cutoff of the last completed one (""
	// before the first), where the next one starts its walk (#296).
	pruneMu          sync.Mutex
	packetPruneFloor string
	// firstSeenLow is the lowest first_seen InsertTransmission has written
	// since PruneTransmissions last took it ("" for none), so a backdated
	// row below packetPruneFloor is still walked (#296). A leaf lock: the
	// ingest path takes it under writerMu, never under pruneMu's long hold.
	firstSeenLowMu sync.Mutex
	firstSeenLow   string

	// ingestBusy reports whether the ingest path has work waiting (#1253:
	// IngestBuffer.Busy). The transmission prune yields the writer to it
	// between batches (yieldToIngest); nil: it never yields. Set by
	// openIngest before any prune runs next to ingest.
	ingestBusy func() bool

	// prefixIdx holds the prefix → pubkey index used by the
	// resolved_path writer (#1547). Rebuilt on startup and once per
	// neighbor-edges builder tick (60s).
	prefixIdx prefixIdxHolder

	// networkDailyEmpty is the closed days the daily network snapshot found
	// without any observation (#1038 F3): day key → struct{}, pruned to the
	// run's window, so at most networkDailyMaxDays entries. Kept for the
	// process only, so a restart looks at them once more.
	networkDailyEmpty emptyDays
	// observerDailyEmpty is the same for the daily observer summary
	// (#1397 M5), at most observerDailyMaxDays entries.
	observerDailyEmpty emptyDays

	// neighborGraph holds the in-memory NeighborGraph snapshot used
	// by the context-aware resolver (#1560). Rebuilt on startup and
	// once per neighbor-edges builder tick (60s).
	neighborGraph neighborGraphHolder

	// relayTouched is the debounce map for touchRelayNodesLocked:
	// pubkey -> rxTime of the last last_seen write. Guarded by writerMu,
	// which InsertTransmission holds for its whole body.
	relayTouched map[string]time.Time

	// heardBy is the hidden trial log's list of the observers that last
	// heard each node (#1389, silence_heard_by.go); nil unless the trial
	// is on.
	heardBy silenceHeardByRef

	// advertState holds the newest applied advert per pubkey (#1048),
	// see advert_apply.go.
	advertState
}

// relayTouchDebounce is the minimum interval between two last_seen writes
// for the same relay node. A backbone repeater appears in thousands of
// paths per hour; without this the ingest path would issue one UPDATE per
// observation for no added freshness.
const relayTouchDebounce = 5 * time.Minute

// relayTouchedMaxEntries caps the debounce map. One entry per node ever
// seen relaying -- on real deployments this stays small, but a long-lived
// process on a large mesh should not grow it without bound. On overflow we
// drop entries older than two debounce windows, which can only cause an
// extra UPDATE, never a missed one.
const relayTouchedMaxEntries = 50000

// OpenStore opens or creates a SQLite DB at the given path, applying the
// v3 schema that is compatible with the Node.js server.
func OpenStore(dbPath string) (*Store, error) {
	return OpenStoreWithInterval(dbPath, 300)
}

// OpenStoreWithInterval opens or creates a SQLite DB with a configurable sample interval.
func OpenStoreWithInterval(dbPath string, sampleIntervalSec int) (*Store, error) {
	return openStoreWith(dbPath, sampleIntervalSec, time.Now)
}

// openStoreWith opens the store with the clock the #1048 advert rule and
// its warm-up use (time.Now outside tests).
func openStoreWith(dbPath string, sampleIntervalSec int, now func() time.Time) (*Store, error) {
	dir := filepath.Dir(dbPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("creating data dir: %w", err)
	}

	db, err := sql.Open("sqlite", dbPath+"?_pragma=auto_vacuum(INCREMENTAL)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, fmt.Errorf("opening db: %w", err)
	}

	if err := db.Ping(); err != nil {
		return nil, fmt.Errorf("pinging db: %w", err)
	}

	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	log.Printf("SQLite config: busy_timeout=5000ms, max_open_conns=1, max_idle_conns=1, journal=WAL")

	if err := applySchema(db); err != nil {
		return nil, fmt.Errorf("applying schema: %w", err)
	}

	// Apply the additional server-originated migrations (now owned by
	// the ingestor per #1287). Adds the indexes/columns that used to live
	// in cmd/server/ensure_*.go: server now ASSERTS these exist.
	if err := dbschema.Apply(db, log.Printf); err != nil {
		return nil, fmt.Errorf("dbschema.Apply: %w", err)
	}
	// Background telemetry's old readings table is dropped, not
	// copied. A failure leaves an unused table, so it is logged
	// and the start goes on; the next start tries again.
	if err := dropOldTelemetryTable(context.Background(), db, log.Printf); err != nil {
		log.Printf("[telemetry] dropping gateway_telemetry, the old readings table, failed: %v", err)
	}

	s := &Store{db: db, path: dbPath, sampleIntervalSec: sampleIntervalSec}
	if err := s.prepareStatements(); err != nil {
		return nil, fmt.Errorf("preparing statements: %w", err)
	}
	s.initAdvertState(now)
	s.warmAdvertApplied()

	// Schedule async migrations. These must NOT block boot. See
	// async_migration.go for the convention.
	// PREFLIGHT: async=true reason="composite index build on observations (1.9M+ rows in prod) — converted from sync after v3.8.3"
	var idxDone int
	if s.db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'obs_observer_ts_idx_v1'").Scan(&idxDone) != nil {
		if err := s.RunAsyncMigration(context.Background(), "obs_observer_ts_idx_v1",
			func(ctx context.Context, d *sql.DB) error {
				log.Println("[migration/async] Building (observer_idx, timestamp) composite index on observations...")
				if _, err := d.ExecContext(ctx, `CREATE INDEX IF NOT EXISTS idx_observations_observer_idx_timestamp ON observations(observer_idx, timestamp)`); err != nil {
					return err
				}
				if _, err := d.ExecContext(ctx, `INSERT OR IGNORE INTO _migrations (name) VALUES ('obs_observer_ts_idx_v1')`); err != nil {
					return err
				}
				log.Println("[migration/async] observations(observer_idx, timestamp) index created")
				return nil
			}); err != nil {
			log.Printf("[migration/async] scheduling obs_observer_ts_idx_v1 failed: %v", err)
		}
	}

	// #1690: backfill transmissions.last_seen from MAX(observations.timestamp)
	// per transmission. The column is added inline by dbschema.Apply (cheap
	// metadata-only ALTER); the populate query is potentially expensive
	// (full obs scan + group) so we run it async. Subsequent observation
	// inserts maintain the column inline (see InsertTransmission below).
	//
	// #1735 (ported from upstream): a single correlated UPDATE across the
	// whole table held the ingestor's one write connection
	// (SetMaxOpenConns(1)) for the entire backfill — at prod scale
	// (1.9M+ observations, 86k+ transmissions) that is minutes during
	// which every concurrent InsertTransmission blocks waiting for the
	// pool's only connection. Chunk it: bounded batches with a sleep
	// between them so queued writers get a turn.
	//
	// maxID is snapshotted once, up front, so rows inserted concurrently
	// (which already arrive with last_seen populated — see
	// InsertTransmission) cannot extend the loop indefinitely. The
	// EXISTS filter excludes transmissions with zero observations from
	// ever being selected — without it, a row whose MAX(timestamp)
	// resolves to NULL keeps COALESCE-ing back to its own last_seen=0
	// and would be re-selected by every subsequent batch forever.
	// PREFLIGHT: async=true reason="full-table backfill JOIN (1.9M+ obs × 86k+ tx in prod) — must not block ingestor boot"
	if err := s.RunAsyncMigration(context.Background(), "tx_last_seen_backfill_v1", backfillTxLastSeen); err != nil {
		log.Printf("[migration/async] scheduling tx_last_seen_backfill_v1 failed: %v", err)
	}

	return s, nil
}

// txLastSeenBackfillBatchSize and txLastSeenBackfillYield are package
// vars (not const) so tests can shrink them and exercise the multi-batch
// loop in backfillTxLastSeen without seeding thousands of rows.
var (
	txLastSeenBackfillBatchSize = 2000
	txLastSeenBackfillYield     = 50 * time.Millisecond
)

// backfillTxLastSeen is the tx_last_seen_backfill_v1 async migration body
// (#1690), pulled into its own named function so tests can call it
// directly.
//
// #1735 (ported from upstream): originally a single correlated UPDATE
// across the whole table. That held the ingestor's one write connection
// (SetMaxOpenConns(1)) for the entire backfill — at prod scale (1.9M+
// observations, 86k+ transmissions) that is minutes during which every
// concurrent InsertTransmission blocks waiting for the pool's only
// connection. This chunks it into bounded batches with a yield between
// them so queued writers get a turn.
//
// maxID is snapshotted once, up front, so transmissions inserted
// concurrently (which already arrive with last_seen populated — see
// InsertTransmission) cannot extend the loop indefinitely. The EXISTS
// filter excludes transmissions with zero observations from ever being
// selected — without it, a row whose MAX(timestamp) resolves to NULL
// keeps COALESCE-ing back to its own last_seen=0 and would be
// re-selected by every subsequent batch forever.
func backfillTxLastSeen(ctx context.Context, d *sql.DB) error {
	log.Println("[migration/async] Backfilling transmissions.last_seen from MAX(observations.timestamp)...")

	var maxID int64
	if err := d.QueryRowContext(ctx, `SELECT COALESCE(MAX(id), 0) FROM transmissions`).Scan(&maxID); err != nil {
		return err
	}

	var total int64
	for {
		res, err := d.ExecContext(ctx, `
			UPDATE transmissions
			SET last_seen = COALESCE((
				SELECT MAX(timestamp) FROM observations WHERE transmission_id = transmissions.id
			), last_seen)
			WHERE id IN (
				SELECT id FROM transmissions
				WHERE last_seen = 0 AND id <= ?
					AND EXISTS (SELECT 1 FROM observations WHERE observations.transmission_id = transmissions.id)
				ORDER BY id
				LIMIT ?
			)
		`, maxID, txLastSeenBackfillBatchSize)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		total += n
		if n == 0 {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(txLastSeenBackfillYield):
		}
	}
	log.Printf("[migration/async] transmissions.last_seen backfill complete: %d rows updated", total)
	return nil
}

func applySchema(db *sql.DB) error {
	// auto_vacuum=INCREMENTAL is set via DSN pragma (must be before journal_mode).
	// Logging of current mode is handled by CheckAutoVacuum — no duplicate log here.

	schema := `
		CREATE TABLE IF NOT EXISTS nodes (
			public_key TEXT PRIMARY KEY,
			name TEXT,
			role TEXT,
			lat REAL,
			lon REAL,
			last_seen TEXT,
			first_seen TEXT,
			advert_count INTEGER DEFAULT 0,
			battery_mv INTEGER,
			temperature_c REAL,
			foreign_advert INTEGER DEFAULT 0
		);

		CREATE TABLE IF NOT EXISTS observers (
			id TEXT PRIMARY KEY,
			name TEXT,
			iata TEXT,
			last_seen TEXT,
			first_seen TEXT,
			packet_count INTEGER DEFAULT 0,
			model TEXT,
			firmware TEXT,
			client_version TEXT,
			radio TEXT,
			battery_mv INTEGER,
			uptime_secs INTEGER,
			noise_floor REAL,
			inactive INTEGER DEFAULT 0,
			last_packet_at TEXT DEFAULT NULL,
			last_neighbors_report_at TEXT DEFAULT NULL,
			last_neighbors_total INTEGER DEFAULT NULL,
			clock_skew_seconds INTEGER DEFAULT NULL,
			clock_skew_count_24h INTEGER DEFAULT 0,
			clock_last_naive_at TEXT DEFAULT NULL,
			can_relay INTEGER DEFAULT 1,
			can_relay_seen INTEGER DEFAULT 0,
			role TEXT,
			role_seen_at TEXT
		);

		CREATE INDEX IF NOT EXISTS idx_nodes_last_seen ON nodes(last_seen);
		CREATE INDEX IF NOT EXISTS idx_observers_last_seen ON observers(last_seen);

		CREATE TABLE IF NOT EXISTS inactive_nodes (
			public_key TEXT PRIMARY KEY,
			name TEXT,
			role TEXT,
			lat REAL,
			lon REAL,
			last_seen TEXT,
			first_seen TEXT,
			advert_count INTEGER DEFAULT 0,
			battery_mv INTEGER,
			temperature_c REAL,
			foreign_advert INTEGER DEFAULT 0
		);

		CREATE INDEX IF NOT EXISTS idx_inactive_nodes_last_seen ON inactive_nodes(last_seen);

		CREATE TABLE IF NOT EXISTS transmissions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			raw_hex TEXT NOT NULL,
			hash TEXT NOT NULL UNIQUE,
			first_seen TEXT NOT NULL,
			route_type INTEGER,
			payload_type INTEGER,
			payload_version INTEGER,
			decoded_json TEXT,
			from_pubkey TEXT,
			last_seen INTEGER NOT NULL DEFAULT 0,
			created_at TEXT DEFAULT (datetime('now'))
		);

		CREATE INDEX IF NOT EXISTS idx_transmissions_hash ON transmissions(hash);
		CREATE INDEX IF NOT EXISTS idx_transmissions_first_seen ON transmissions(first_seen);
		CREATE INDEX IF NOT EXISTS idx_transmissions_payload_type ON transmissions(payload_type);
		-- idx_transmissions_from_pubkey is created by the from_pubkey_v1
		-- migration after the column is added on legacy DBs (#1143).
		-- idx_tx_last_seen_zero (partial, WHERE last_seen=0) is created by
		-- dbschema.Apply after ensuring the last_seen column exists (#1690,
		-- partial-index swap #1740) — keep it OUT of this base schema block
		-- so legacy DBs (table-exists, column-missing) don't trip on the
		-- CREATE INDEX before the ALTER runs.

		-- Mobile client RX coverage: a roaming companion = a mobile observer
		-- with a moving GPS position, so it gets its own table rather than
		-- observations (which assumes a fixed observer/location).
		CREATE TABLE IF NOT EXISTS client_receptions (
			id            INTEGER PRIMARY KEY AUTOINCREMENT,
			rx_pubkey     TEXT NOT NULL,
			heard_key     TEXT NOT NULL,
			heard_keylen  INTEGER NOT NULL,
			rssi          INTEGER,
			snr           REAL,
			lat           REAL NOT NULL,
			lon           REAL NOT NULL,
			pos_acc_m     REAL,
			rx_at         TEXT NOT NULL,
			ingested_at   TEXT NOT NULL,
			src           TEXT NOT NULL,
			UNIQUE(rx_pubkey, heard_key, rx_at)
		);
		-- Coverage queries filter by bbox AND match the heard node either by full
		-- key (heard_keylen=32 AND heard_key=?) or by 2-3 byte prefix. The composite
		-- (heard_key, heard_keylen, lat, lon) serves the heard_key-equality seek and
		-- carries lat/lon so the bbox range is satisfied from the index; it also
		-- supersedes the old single-column heard_key index. idx_client_recept_latlon
		-- lets the planner instead drive from a selective bbox. (#5, #18)
		CREATE INDEX IF NOT EXISTS idx_client_recept_heard_geo ON client_receptions(heard_key, heard_keylen, lat, lon);
		CREATE INDEX IF NOT EXISTS idx_client_recept_latlon ON client_receptions(lat, lon);
		-- rx_at backs both the retention reaper (DELETE WHERE rx_at < ?) and the
		-- leaderboard, which range-scans WHERE rx_at >= ? and aggregates per
		-- rx_pubkey in Go (see rxLeaderboard's frontier-weighted scoring). Without
		-- this index either would full-scan the table under the writer lock
		-- (verified by an EXPLAIN test). A dedicated rx_pubkey index stays
		-- redundant — the leaderboard no longer groups by rx_pubkey in SQL.
		CREATE INDEX IF NOT EXISTS idx_client_recept_rxat ON client_receptions(rx_at);
		DROP INDEX IF EXISTS idx_client_recept_rxpk;

		-- Self-reported name of each mobile client (companion), from the SELF_INFO
		-- name the app sends as "origin". Lets the leaderboard show a name even
		-- when the companion never advertised (so it isn't in the nodes table).
		CREATE TABLE IF NOT EXISTS client_observers (
			pubkey    TEXT PRIMARY KEY,
			name      TEXT,
			last_seen TEXT
		);

		-- Declared-region reports relayed on meshcore/client/{pubkey}/regions
		-- (#126, docs/client-regions.md). One row per report, never per-target
		-- state. The UNIQUE index makes a redelivery a no-op and also serves the
		-- per-target read ordered by reported_at; idx_cdr_reported backs
		-- retention, idx_cdr_collector the admin delete-client-rx erasure.
		CREATE TABLE IF NOT EXISTS client_declared_regions (
			id               INTEGER PRIMARY KEY AUTOINCREMENT,
			collector_pubkey TEXT NOT NULL,
			target_pubkey    TEXT NOT NULL,
			regions_csv      TEXT NOT NULL,
			truncated        INTEGER NOT NULL DEFAULT 0,
			reported_at      TEXT NOT NULL,
			ingested_at      TEXT NOT NULL,
			repeater_clock   INTEGER,
			lat              REAL,
			lon              REAL,
			pos_acc_m        REAL,
			mqtt_source      TEXT NOT NULL DEFAULT '',
			UNIQUE(target_pubkey, reported_at, collector_pubkey)
		);
		CREATE INDEX IF NOT EXISTS idx_cdr_reported ON client_declared_regions(reported_at);
		CREATE INDEX IF NOT EXISTS idx_cdr_collector ON client_declared_regions(collector_pubkey);
	`
	if _, err := db.Exec(schema); err != nil {
		return fmt.Errorf("base schema: %w", err)
	}

	// Create observations table (v3 schema)
	obsExists := false
	row := db.QueryRow("SELECT name FROM sqlite_master WHERE type='table' AND name='observations'")
	var dummy string
	if row.Scan(&dummy) == nil {
		obsExists = true
	}

	if !obsExists {
		obs := `
			CREATE TABLE observations (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				transmission_id INTEGER NOT NULL REFERENCES transmissions(id),
				observer_idx INTEGER,
				direction TEXT,
				snr REAL,
				rssi REAL,
				score INTEGER,
				path_json TEXT,
				timestamp INTEGER NOT NULL
			);
			CREATE INDEX idx_observations_transmission_id ON observations(transmission_id);
			CREATE INDEX idx_observations_observer_idx ON observations(observer_idx);
			CREATE INDEX idx_observations_timestamp ON observations(timestamp);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_observations_dedup ON observations(transmission_id, observer_idx, COALESCE(path_json, ''));
		`
		if _, err := db.Exec(obs); err != nil {
			return fmt.Errorf("observations schema: %w", err)
		}
	}

	// Create/rebuild packets_v view (v3 schema: observer_idx → observers.rowid)
	// The Go server reads this view; without it fresh installs get "no such table: packets_v".
	db.Exec(`DROP VIEW IF EXISTS packets_v`)
	_, vErr := db.Exec(`
		CREATE VIEW packets_v AS
			SELECT o.id, COALESCE(o.raw_hex, t.raw_hex) AS raw_hex,
				   datetime(o.timestamp, 'unixepoch') AS timestamp,
				   obs.id AS observer_id, obs.name AS observer_name,
				   o.direction, o.snr, o.rssi, o.score, t.hash, t.route_type,
				   t.payload_type, t.payload_version, o.path_json, t.decoded_json,
				   t.created_at
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx AND (obs.inactive IS NULL OR obs.inactive = 0)
	`)
	if vErr != nil {
		return fmt.Errorf("packets_v view: %w", vErr)
	}

	// One-time migration: recalculate advert_count to count unique transmissions only
	db.Exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`)
	var migDone int
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'advert_count_unique_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Recalculating advert_count (unique transmissions only)...")
		// Note: this migration is gated on a one-shot _migrations row, so it
		// runs at most once per DB. The historical version used a LIKE-on-JSON
		// substring match (#1143). Switching to from_pubkey here is safe even
		// though the column may not yet be backfilled on legacy DBs: the
		// migration is already marked done on those DBs and won't re-run.
		db.Exec(`
			UPDATE nodes SET advert_count = (
				SELECT COUNT(*) FROM transmissions t
				WHERE t.payload_type = 4
				  AND t.from_pubkey = nodes.public_key
			)
		`)
		db.Exec(`INSERT INTO _migrations (name) VALUES ('advert_count_unique_v1')`)
		log.Println("[migration] advert_count recalculated")
	}

	// One-time migration: change noise_floor from INTEGER to REAL affinity.
	// SQLite doesn't support ALTER COLUMN, but existing float values are stored
	// as REAL regardless of column affinity. New table definition already uses REAL.
	// This migration casts any integer-stored noise_floor values to real.
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'noise_floor_real_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Ensuring noise_floor values are stored as REAL...")
		db.Exec(`UPDATE observers SET noise_floor = CAST(noise_floor AS REAL) WHERE noise_floor IS NOT NULL AND typeof(noise_floor) = 'integer'`)
		db.Exec(`INSERT INTO _migrations (name) VALUES ('noise_floor_real_v1')`)
		log.Println("[migration] noise_floor migration complete")
	}

	// One-time migration: add telemetry columns to nodes and inactive_nodes tables.
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'node_telemetry_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding telemetry columns to nodes/inactive_nodes...")

		// checkAndAddColumn checks whether `column` already exists in `table`
		// using PRAGMA table_info, and adds it if missing. All call sites pass
		// hardcoded table/column/type literals so there is no SQL injection risk.
		checkAndAddColumn := func(table, column, colType string) error {
			rows, err := db.Query(fmt.Sprintf("PRAGMA table_info(%s)", table))
			if err != nil {
				return fmt.Errorf("querying table info for %s: %w", table, err)
			}
			defer rows.Close()

			exists := false
			for rows.Next() {
				var cid int
				var name, ctype string
				var notnull, pk int
				var dfltValue sql.NullString
				if err := rows.Scan(&cid, &name, &ctype, &notnull, &dfltValue, &pk); err != nil {
					return fmt.Errorf("scanning table info for %s: %w", table, err)
				}
				if name == column {
					exists = true
					break
				}
			}
			if err := rows.Err(); err != nil {
				return fmt.Errorf("iterating table info for %s: %w", table, err)
			}
			if exists {
				return nil
			}
			if _, err := db.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", table, column, colType)); err != nil {
				return fmt.Errorf("adding column %s to %s: %w", column, table, err)
			}
			return nil
		}

		if err := checkAndAddColumn("nodes", "battery_mv", "INTEGER"); err != nil {
			return err
		}
		if err := checkAndAddColumn("nodes", "temperature_c", "REAL"); err != nil {
			return err
		}
		if err := checkAndAddColumn("inactive_nodes", "battery_mv", "INTEGER"); err != nil {
			return err
		}
		if err := checkAndAddColumn("inactive_nodes", "temperature_c", "REAL"); err != nil {
			return err
		}
		if _, err := db.Exec(`INSERT INTO _migrations (name) VALUES ('node_telemetry_v1')`); err != nil {
			return fmt.Errorf("recording node_telemetry_v1 migration: %w", err)
		}
		log.Println("[migration] node telemetry columns added")
	}

	// One-time migration: add timestamp index on observations for fast stats queries.
	// Older databases created before this index was added suffer from full table scans
	// on COUNT(*) WHERE timestamp > ?, causing /api/stats to take 30s+.
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'obs_timestamp_index_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding timestamp index on observations...")
		db.Exec(`CREATE INDEX IF NOT EXISTS idx_observations_timestamp ON observations(timestamp)`)
		db.Exec(`INSERT INTO _migrations (name) VALUES ('obs_timestamp_index_v1')`)
		log.Println("[migration] observations timestamp index created")
	}

	// #1481 P0-3: covering index for GetObserverPacketCounts. The query
	// joins observations → observers and GROUP BYs observer_idx with a
	// timestamp WHERE filter; a composite (observer_idx, timestamp)
	// index lets SQLite resolve the grouping + range filter from the
	// index alone instead of a 1.9M-row scan.
	//
	// CONVERTED TO ASYNC (preflight-async-migration-gate). Scheduling
	// happens in OpenStore() once the real *Store exists so the
	// backfill WaitGroup is shared with the rest of the ingestor.
	// The legacy `_migrations` gate is preserved by the async fn so
	// DBs that already completed the sync build stay no-op.

	// #1483: normalize nodes.public_key to lowercase. The server's
	// GetNodeLocationsByKeys lookup dropped LOWER(public_key) for perf
	// (#1481 P0-3) and now relies on stored keys being lowercase. The
	// decoder writes lowercase today, but legacy/admin/API inserts may
	// have left mixed-case rows. Idempotent: counts and lowers any
	// non-lowercase rows on every boot, runs once via _migrations gate
	// for the bulk fix. Re-running stays cheap because subsequent
	// passes match zero rows.
	if r := db.QueryRow("SELECT COUNT(*) FROM nodes WHERE public_key != lower(public_key)"); r != nil {
		var n int64
		_ = r.Scan(&n)
		if n > 0 {
			log.Printf("[migration] Normalizing %d nodes.public_key row(s) to lowercase (#1483)...", n)
			if _, err := db.Exec(`UPDATE nodes SET public_key = lower(public_key) WHERE public_key != lower(public_key)`); err != nil {
				log.Printf("[migration] public_key lowercase normalize failed: %v", err)
			} else {
				log.Printf("[migration] public_key lowercase normalize complete (%d rows)", n)
			}
		}
	}

	// observer_metrics table for RF health dashboard
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'observer_metrics_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Creating observer_metrics table...")
		_, err := db.Exec(`
			CREATE TABLE IF NOT EXISTS observer_metrics (
				observer_id TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				noise_floor REAL,
				tx_air_secs INTEGER,
				rx_air_secs INTEGER,
				recv_errors INTEGER,
				battery_mv INTEGER,
				PRIMARY KEY (observer_id, timestamp)
			)
		`)
		if err != nil {
			return fmt.Errorf("observer_metrics schema: %w", err)
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('observer_metrics_v1')`)
		log.Println("[migration] observer_metrics table created")
	}

	// Migration: add timestamp index for cross-observer time-range queries
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'observer_metrics_ts_idx'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Creating observer_metrics timestamp index...")
		_, err := db.Exec(`CREATE INDEX IF NOT EXISTS idx_observer_metrics_timestamp ON observer_metrics(timestamp)`)
		if err != nil {
			return fmt.Errorf("observer_metrics timestamp index: %w", err)
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('observer_metrics_ts_idx')`)
		log.Println("[migration] observer_metrics timestamp index created")
	}

	// Migration: add inactive column to observers for soft-delete retention
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'observers_inactive_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding inactive column to observers...")
		_, err := db.Exec(`ALTER TABLE observers ADD COLUMN inactive INTEGER DEFAULT 0`)
		if err != nil {
			// Column may already exist (e.g. fresh install with schema above)
			log.Printf("[migration] observers.inactive: %v (may already exist)", err)
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('observers_inactive_v1')`)
		log.Println("[migration] observers.inactive column added")
	}

	// Migration: add packets_sent and packets_recv columns to observer_metrics
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'observer_metrics_packets_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding packets_sent/packets_recv columns to observer_metrics...")
		db.Exec(`ALTER TABLE observer_metrics ADD COLUMN packets_sent INTEGER`)
		db.Exec(`ALTER TABLE observer_metrics ADD COLUMN packets_recv INTEGER`)
		db.Exec(`INSERT INTO _migrations (name) VALUES ('observer_metrics_packets_v1')`)
		log.Println("[migration] packets_sent/packets_recv columns added")
	}

	// Migration: add channel_hash column for fast channel queries (#762)
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'channel_hash_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding channel_hash column to transmissions...")
		db.Exec(`ALTER TABLE transmissions ADD COLUMN channel_hash TEXT DEFAULT NULL`)
		db.Exec(`CREATE INDEX IF NOT EXISTS idx_tx_channel_hash ON transmissions(channel_hash) WHERE payload_type = 5`)
		// Backfill: extract channel name for decrypted (CHAN) packets
		res, err := db.Exec(`UPDATE transmissions SET channel_hash = json_extract(decoded_json, '$.channel') WHERE payload_type = 5 AND channel_hash IS NULL AND json_extract(decoded_json, '$.type') = 'CHAN'`)
		if err == nil {
			n, _ := res.RowsAffected()
			log.Printf("[migration] Backfilled channel_hash for %d CHAN packets", n)
		}
		// Backfill: extract channelHashHex for encrypted (GRP_TXT) packets, prefixed with 'enc_'
		res, err = db.Exec(`UPDATE transmissions SET channel_hash = 'enc_' || json_extract(decoded_json, '$.channelHashHex') WHERE payload_type = 5 AND channel_hash IS NULL AND json_extract(decoded_json, '$.type') = 'GRP_TXT'`)
		if err == nil {
			n, _ := res.RowsAffected()
			log.Printf("[migration] Backfilled channel_hash for %d GRP_TXT packets", n)
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('channel_hash_v1')`)
		log.Println("[migration] channel_hash column added and backfilled")
	}

	// Migration: dropped_packets table for signature validation failures (#793)
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'dropped_packets_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Creating dropped_packets table...")
		_, err := db.Exec(`
			CREATE TABLE IF NOT EXISTS dropped_packets (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				hash TEXT,
				raw_hex TEXT,
				reason TEXT NOT NULL,
				observer_id TEXT,
				observer_name TEXT,
				node_pubkey TEXT,
				node_name TEXT,
				dropped_at DATETIME DEFAULT CURRENT_TIMESTAMP
			);
			CREATE INDEX IF NOT EXISTS idx_dropped_observer ON dropped_packets(observer_id);
			CREATE INDEX IF NOT EXISTS idx_dropped_node ON dropped_packets(node_pubkey);
		`)
		if err != nil {
			return fmt.Errorf("dropped_packets schema: %w", err)
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('dropped_packets_v1')`)
		log.Println("[migration] dropped_packets table created")
	}

	// Migration: observations.raw_hex (#881) is now owned by
	// internal/dbschema/dbschema.go (#1321). The server PRAGMA-detects
	// this column as hasObsRawHex; keeping a single canonical Apply
	// path closes the startup race where the server's detector ran
	// before this ALTER finished.

	// Migration: transmissions.scope_name (#899) is now owned by
	// internal/dbschema/dbschema.go (#1321). See above.

	// Migration: add last_packet_at column to observers (#last-packet-at)
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'observers_last_packet_at_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding last_packet_at column to observers...")
		_, alterErr := db.Exec(`ALTER TABLE observers ADD COLUMN last_packet_at TEXT DEFAULT NULL`)
		if alterErr != nil && !strings.Contains(alterErr.Error(), "duplicate column") {
			return fmt.Errorf("observers last_packet_at ALTER: %w", alterErr)
		}
		// Backfill: set last_packet_at = last_seen only for observers that actually have
		// observation rows (packet_count alone is unreliable — UpsertObserver sets it to 1
		// on INSERT even for status-only observers).
		res, err := db.Exec(`UPDATE observers SET last_packet_at = last_seen
			WHERE last_packet_at IS NULL
			AND rowid IN (SELECT DISTINCT observer_idx FROM observations WHERE observer_idx IS NOT NULL)`)
		if err == nil {
			n, _ := res.RowsAffected()
			log.Printf("[migration] Backfilled last_packet_at for %d observers with packets", n)
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('observers_last_packet_at_v1')`)
		log.Println("[migration] observers.last_packet_at column added")
	}

	// Migration: per-observer naive-clock skew tracking (#1478).
	// When the ingestor clamps a packet's envelope timestamp because the
	// observer emitted a zone-less local-time string off from UTC by >15min
	// (resolveRxTime in main.go), we record the event here so the UI can
	// surface a ⚠️ chip + banner. Decays after 24h via server-side read sweep.
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'observers_clock_naive_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding clock-naive columns to observers (#1478)...")
		// Each ALTER is independent — ignore "duplicate column" so reruns are safe.
		for _, stmt := range []string{
			`ALTER TABLE observers ADD COLUMN clock_skew_seconds INTEGER DEFAULT NULL`,
			`ALTER TABLE observers ADD COLUMN clock_skew_count_24h INTEGER DEFAULT 0`,
			`ALTER TABLE observers ADD COLUMN clock_last_naive_at TEXT DEFAULT NULL`,
		} {
			if _, err := db.Exec(stmt); err != nil && !strings.Contains(err.Error(), "duplicate column") {
				return fmt.Errorf("clock_naive migration: %w", err)
			}
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('observers_clock_naive_v1')`)
		log.Println("[migration] observers.clock_naive columns added")
	}

	// Migration: backfill observations.path_json from raw_hex (#888)
	// NOTE: This runs ASYNC via BackfillPathJSONAsync() to avoid blocking MQTT startup.
	// See staging outage where ~502K rows blocked ingest for 15+ hours.

	// One-time cleanup: delete legacy packets with empty hash or empty first_seen (#994)
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'cleanup_legacy_null_hash_ts'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Cleaning up legacy packets with empty hash/timestamp...")
		db.Exec(`DELETE FROM observations WHERE transmission_id IN (SELECT id FROM transmissions WHERE hash = '' OR first_seen = '')`)
		res, err := db.Exec(`DELETE FROM transmissions WHERE hash = '' OR first_seen = ''`)
		if err == nil {
			deleted, _ := res.RowsAffected()
			log.Printf("[migration] deleted %d legacy packets with empty hash/timestamp", deleted)
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('cleanup_legacy_null_hash_ts')`)
	}

	// Migration: foreign_advert column on nodes/inactive_nodes (#730)
	// Marks nodes whose ADVERT GPS lies outside the configured geofilter polygon.
	// Default 0; set to 1 by the ingestor when GeoFilter is configured and
	// PassesFilter() returns false. Allows operators to surface bridged/leaked
	// adverts without silently dropping them.
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'foreign_advert_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding foreign_advert column to nodes/inactive_nodes...")
		if _, err := db.Exec(`ALTER TABLE nodes ADD COLUMN foreign_advert INTEGER DEFAULT 0`); err != nil {
			log.Printf("[migration] nodes.foreign_advert: %v (may already exist)", err)
		}
		if _, err := db.Exec(`ALTER TABLE inactive_nodes ADD COLUMN foreign_advert INTEGER DEFAULT 0`); err != nil {
			log.Printf("[migration] inactive_nodes.foreign_advert: %v (may already exist)", err)
		}
		db.Exec(`CREATE INDEX IF NOT EXISTS idx_nodes_foreign_advert ON nodes(foreign_advert) WHERE foreign_advert = 1`)
		db.Exec(`INSERT INTO _migrations (name) VALUES ('foreign_advert_v1')`)
		log.Println("[migration] foreign_advert column added")
	}

	// Migration: from_pubkey column on transmissions (#1143).
	// Replaces the unsound `decoded_json LIKE '%pubkey%'` attribution path with
	// an exact-match indexed column. Synchronously adds the column + index;
	// row-level backfill is run by the SERVER asynchronously
	// (cmd/server/from_pubkey_migration.go) so we don't block ingestor boot.
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'from_pubkey_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Adding from_pubkey column + index to transmissions (#1143)...")
		if _, err := db.Exec(`ALTER TABLE transmissions ADD COLUMN from_pubkey TEXT`); err != nil {
			log.Printf("[migration] transmissions.from_pubkey: %v (may already exist)", err)
		}
		if _, err := db.Exec(`CREATE INDEX IF NOT EXISTS idx_transmissions_from_pubkey ON transmissions(from_pubkey)`); err != nil {
			log.Printf("[migration] idx_transmissions_from_pubkey: %v", err)
		}
		db.Exec(`INSERT INTO _migrations (name) VALUES ('from_pubkey_v1')`)
		log.Println("[migration] from_pubkey column + index added")
	}

	// Migration: nodes.default_scope (#899 Feature 3) is now owned by
	// internal/dbschema/dbschema.go (#1321). The server PRAGMA-detects
	// this column as hasDefaultScope; keeping a single canonical Apply
	// path closes the startup race that #1321 documented.

	// Migration: normalize known channel_hash values for existing rows.
	// Before this PR, config key "public" was stored as channel_hash="public".
	// After this PR, new rows use channel_hash="Public". Without backfill,
	// channel grouping queries split into two buckets across the upgrade boundary.
	row = db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'channel_hash_casing_v1'")
	if row.Scan(&migDone) != nil {
		log.Println("[migration] Normalizing known channel_hash values...")
		res, err := db.Exec(`UPDATE transmissions SET channel_hash = 'Public' WHERE channel_hash = 'public' AND payload_type = 5`)
		if err != nil {
			log.Printf("[migration] ERROR: failed to normalize channel_hash: %v", err)
			return fmt.Errorf("migration channel_hash_casing_v1 UPDATE failed: %w", err)
		}
		n, _ := res.RowsAffected()
		log.Printf("[migration] Normalized %d channel_hash rows from 'public' to 'Public'", n)
		if _, err := db.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('channel_hash_casing_v1')`); err != nil {
			log.Printf("[migration] WARNING: failed to record migration: %v", err)
		}
		log.Println("[migration] channel_hash casing normalization complete")
	}

	return nil
}

func (s *Store) prepareStatements() error {
	var err error

	s.stmtGetTxByHash, err = s.db.Prepare("SELECT id, route_mask FROM transmissions WHERE hash = ?")
	if err != nil {
		return err
	}

	s.stmtInsertTransmission, err = s.db.Prepare(`
		INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash, scope_name, from_pubkey, last_seen, route_mask)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`)
	if err != nil {
		return err
	}

	// #89: OR a newly observed route bit into a known route_mask. The OR runs
	// in SQL, so it is atomic against any other writer; NULL rows are left to
	// the backfill (backfillTxRouteMask), which owns un-backfilled legacy rows.
	s.stmtOrTxRouteMask, err = s.db.Prepare(`UPDATE transmissions SET route_mask = route_mask | ?
		WHERE id = ? AND route_mask IS NOT NULL AND (route_mask & ?) = 0`)
	if err != nil {
		return err
	}
	// Change log for running servers (route_mask_changes): the transmission's
	// full mask as it is inside the current transaction, right after the OR.
	s.stmtInsertRouteMaskChange, err = s.db.Prepare(`INSERT INTO route_mask_changes (transmission_id, route_mask, created_at)
		SELECT id, route_mask, ? FROM transmissions WHERE id = ? AND route_mask IS NOT NULL`)
	if err != nil {
		return err
	}

	// Ping-score highscore/leaderboard feature (see ping_triggers.go and
	// internal/dbschema's ensurePingTriggersTable). INSERT OR IGNORE on
	// tx_id (PRIMARY KEY) makes this idempotent -- only ever written once
	// per transmission, at the isNew branch in InsertTransmission.
	s.stmtInsertPingTrigger, err = s.db.Prepare(`
		INSERT OR IGNORE INTO ping_triggers (tx_id, hash, channel_hash, sender, first_seen)
		VALUES (?, ?, ?, ?, ?)
	`)
	if err != nil {
		return err
	}

	// Node-change audit log (dborup, 2026-07-29 follow-up to New Nodes).
	// See UpsertNode's detectAndLogNodeChange for how these three are used
	// together: read the node's current state, compare against the
	// incoming ADVERT, and (only if it existed already, or was previously
	// pruned to inactive_nodes) write a node_changes row before upserting.
	s.stmtSelectNodeForChange, err = s.db.Prepare(`SELECT name, role, lat, lon FROM nodes WHERE public_key = ?`)
	if err != nil {
		return err
	}
	s.stmtCheckInactiveNode, err = s.db.Prepare(`SELECT last_seen FROM inactive_nodes WHERE public_key = ? LIMIT 1`)
	if err != nil {
		return err
	}
	s.stmtInsertNodeChange, err = s.db.Prepare(`
		INSERT INTO node_changes (public_key, change_type, old_value, new_value, detected_at)
		VALUES (?, ?, ?, ?, ?)
	`)
	if err != nil {
		return err
	}

	// #1690: bump transmissions.last_seen to MAX(current, ?) on every
	// observation insert so cold-load can filter on effective recency.
	// This is NOT a migration — it's the steady-state writer path. The
	// one-time backfill (BackfillPathJSONAsync-shaped) runs via
	// RunAsyncMigration above; this prepared-statement UPDATE is the
	// per-row maintenance that keeps the column current after the
	// backfill completes. Recorded in _migrations under
	// "tx_last_seen_backfill_v1".
	// PREFLIGHT: async=true reason="prepared-statement row-level UPDATE BY PRIMARY KEY (transmissions.id) — single-row touch per observation, indexed by PK, constant-time at any scale. Not a migration."
	s.stmtBumpTxLastSeen, err = s.db.Prepare("UPDATE transmissions SET last_seen = ? WHERE id = ? AND last_seen < ?")
	if err != nil {
		return err
	}

	// Relay-aware last_seen touch: a resolved hop proves the node was
	// forwarding traffic at rxTime, so its last_seen should advance even
	// when it adverts rarely or not at all. Ownership: nodes is written
	// by the ingestor only (the server opens SQLite mode=ro), so this
	// writer lives here, not in cmd/server. See touchRelayNodesLocked.
	s.stmtTouchNodeLastSeen, err = s.db.Prepare(
		"UPDATE nodes SET last_seen = ? WHERE public_key = ? AND (last_seen IS NULL OR last_seen < ?)")
	if err != nil {
		return fmt.Errorf("preparing touch node last_seen: %w", err)
	}

	s.stmtInsertObservation, err = s.db.Prepare(`
		INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, raw_hex, resolved_path)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(transmission_id, observer_idx, COALESCE(path_json, '')) DO UPDATE SET
			snr           = COALESCE(excluded.snr,           snr),
			rssi          = COALESCE(excluded.rssi,          rssi),
			score         = COALESCE(excluded.score,         score),
			raw_hex       = COALESCE(excluded.raw_hex,       raw_hex),
			resolved_path = COALESCE(excluded.resolved_path, resolved_path)
	`)
	if err != nil {
		return err
	}

	s.stmtUpsertNode, err = s.db.Prepare(`
		INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(public_key) DO UPDATE SET ` + nodeUpdateAssignments)
	if err != nil {
		return err
	}
	s.stmtUpdateNode, err = s.db.Prepare(`UPDATE nodes SET ` + nodeUpdateAssignments + ` WHERE public_key = ?`)
	if err != nil {
		return err
	}

	s.stmtIncrementAdvertCount, err = s.db.Prepare(`
		UPDATE nodes SET advert_count = advert_count + 1 WHERE public_key = ?
	`)
	if err != nil {
		return err
	}

	s.stmtUpsertObserver, err = s.db.Prepare(`
		INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count, model, firmware, client_version, radio, battery_mv, uptime_secs, noise_floor, can_relay, can_relay_seen, role, role_seen_at)
		VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 1), CASE WHEN ? IS NULL THEN 0 ELSE 1 END, NULLIF(?, ''), ?)
		ON CONFLICT(id) DO UPDATE SET
			name = COALESCE(?, name),
			iata = COALESCE(?, iata),
			last_seen = MAX(MIN(COALESCE(last_seen, ''), ?), ?),
			packet_count = packet_count + 1,
			model = COALESCE(?, model),
			firmware = COALESCE(?, firmware),
			client_version = COALESCE(?, client_version),
			radio = COALESCE(?, radio),
			battery_mv = COALESCE(?, battery_mv),
			uptime_secs = COALESCE(?, uptime_secs),
			noise_floor = COALESCE(?, noise_floor),
			can_relay = COALESCE(?, can_relay),
			can_relay_seen = CASE WHEN ? IS NULL THEN can_relay_seen ELSE 1 END,
			role = CASE WHEN ? IS NULL THEN role ELSE NULLIF(?, '') END,
			role_seen_at = COALESCE(?, role_seen_at)
	`)
	if err != nil {
		return err
	}

	s.stmtGetObserverRowid, err = s.db.Prepare("SELECT rowid FROM observers WHERE id = ?")
	if err != nil {
		return err
	}

	// Args: ingestNow, rxTime, ingestNow, rxTime, rowid
	// MIN(existing, ingestNow) clamps any future value already in the DB before
	// taking MAX with rxTime, so the guard never locks in a past bug's stale future.
	s.stmtUpdateObserverLastSeen, err = s.db.Prepare(`
		UPDATE observers SET
			last_seen      = MAX(MIN(COALESCE(last_seen, ''), ?), ?),
			last_packet_at = MAX(MIN(COALESCE(last_packet_at, ''), ?), ?)
		WHERE rowid = ?`)
	if err != nil {
		return err
	}

	s.stmtUpdateNodeTelemetry, err = s.db.Prepare(`
		UPDATE nodes SET
			battery_mv = COALESCE(?, battery_mv),
			temperature_c = COALESCE(?, temperature_c)
		WHERE public_key = ?
	`)
	if err != nil {
		return err
	}

	s.stmtUpsertMetrics, err = s.db.Prepare(`
		INSERT OR REPLACE INTO observer_metrics (observer_id, timestamp, noise_floor, tx_air_secs, rx_air_secs, recv_errors, battery_mv, packets_sent, packets_recv)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`)
	if err != nil {
		return err
	}

	return nil
}

// pathHopsTransmitted reports whether data's path lists relays that already
// transmitted the packet, which is what makes a hop evidence of liveness.
// Two conditions, both read off this observation's own decoded header:
//
//   - the payload type must not repurpose the path bytes. A TRACE's header
//     path carries per-hop SNR (Mesh.cpp:60-61) and the decoder replaces the
//     hops with the route the trace was asked to take (BuildPacketData), so
//     those hops name nodes the packet was aimed at, not nodes that sent it.
//     That is packetpath.PathBytesAreHops.
//   - the route must be FLOOD or TRANSPORT_FLOOD. A flood forwarder appends
//     its own hash as it retransmits (Mesh::routeRecvPacket), so the path is
//     a record of who transmitted. A direct route's path is the remaining
//     planned route and each forwarder strips itself from the FRONT
//     (Mesh::removeSelfFromPath), so its hops are still to come.
//
// Without this gate, tracing or direct-messaging a switched-off repeater
// refreshed its last_seen and kept it looking recently heard (#623, upstream
// 2308/2307). It is the same rule deriveHeardKey applies to RX capture
// (client_reception.go) and the server to confirmed relays
// (txHasObservedFloodPath in cmd/server/node_activity.go).
//
// The gate covers the touch only: observations.resolved_path is still written
// for every observation, so hop analytics are unchanged.
func pathHopsTransmitted(data *PacketData) bool {
	return hopsTransmitted(data.PayloadType, data.RouteType)
}

// hopsTransmitted is pathHopsTransmitted for a stored observation: its
// payload type and its own route type (observationRouteType). The daily
// network snapshot (#1038) reads relay evidence by this rule.
func hopsTransmitted(payloadType, routeType int) bool {
	if !packetpath.PathBytesAreHops(byte(payloadType)) {
		return false
	}
	return isFloodRoute(routeType)
}

// touchRelayNodesLocked refreshes nodes.last_seen for nodes observed as
// relay hops, so a node that forwards traffic stays fresh even when it
// adverts rarely or not at all.
//
// MUST be called with writerMu held. InsertTransmission holds it for its
// entire body, so the debounce map needs no lock of its own; the name
// carries the requirement for future callers.
//
// Ownership: nodes is written by the ingestor only. The server opens
// SQLite mode=ro; its former touchRelayLastSeen was failing on every call
// since that refactor (the error was discarded at the call site) and is
// removed in this change.
//
// Callers pass only unique-prefix results from resolvePath, deduplicated
// by resolvedPubkeys, so a prefix collision cannot keep a silent node alive.
// That is the server's rule for relay evidence (confirmedRelayKey in
// cmd/server/node_activity.go). The contextual resolution stored in
// observations.resolved_path must not refresh liveness (#897).
//
// Never inserts: the UPDATE matches an existing row or does nothing.
// Never rewinds: the last_seen guard makes out-of-order ingest a no-op.
//
// observerID is the observation's observer; while the hidden trial log is
// on (#1389) each write also notes it as one that heard the node.
func (s *Store) touchRelayNodesLocked(pubkeys []string, rxTime, observerID string) {
	if len(pubkeys) == 0 || s.stmtTouchNodeLastSeen == nil {
		return
	}
	// Reject unparsable timestamps rather than writing them into the node
	// directory. Callers hand us the observation rxTime, which comes off
	// the wire and is not guaranteed well-formed.
	ts, err := time.Parse(time.RFC3339, rxTime)
	if err != nil {
		return
	}
	stamp := ts.UTC().Format(time.RFC3339)

	if s.relayTouched == nil {
		s.relayTouched = make(map[string]time.Time)
	}
	if len(s.relayTouched) >= relayTouchedMaxEntries {
		s.compactRelayTouched(ts)
	}
	heardBy := s.silenceHeardBy()
	for _, pk := range pubkeys {
		if pk == "" {
			continue
		}
		if last, ok := s.relayTouched[pk]; ok && ts.Sub(last) < relayTouchDebounce {
			continue
		}
		res, err := s.stmtTouchNodeLastSeen.Exec(stamp, pk, stamp)
		if err != nil {
			s.Stats.WriteErrors.Add(1)
			continue
		}
		// Debounce on attempt, not on row match: an unknown pubkey would
		// otherwise be retried on every observation it appears in.
		s.relayTouched[pk] = ts
		if n, _ := res.RowsAffected(); n > 0 {
			s.Stats.RelayTouches.Add(n)
			if heardBy != nil {
				heardBy.note(pk, observerID, ts)
			}
		}
	}
}

// compactRelayTouched drops debounce entries older than two windows.
// Caller must hold writerMu.
func (s *Store) compactRelayTouched(now time.Time) {
	cutoff := now.Add(-2 * relayTouchDebounce)
	for pk, t := range s.relayTouched {
		if t.Before(cutoff) {
			delete(s.relayTouched, pk)
		}
	}
}

// InsertTransmission inserts a decoded packet into transmissions + observations.
// Returns true if a new transmission was created (not a duplicate hash).
func (s *Store) InsertTransmission(data *PacketData) (bool, error) {
	hash := data.Hash
	if hash == "" {
		return false, nil
	}

	// Wait/hold instrumentation (#1340). The hot path uses prepared
	// statements that auto-commit; gate the whole function under
	// writerMu so concurrent mqtt_handler inserts queue behind any
	// other writer (vacuum, prune, neighbor-builder) and the wait is
	// Go-visible.
	mqttWaitStart := time.Now()
	writerMu.Lock()
	mqttWait := time.Since(mqttWaitStart)
	mqttHoldStart := time.Now()
	defer func() {
		mqttHold := time.Since(mqttHoldStart)
		writerMu.Unlock()
		recordWriterTiming("mqtt_handler", mqttWait, mqttHold, "InsertTransmission")
	}()

	rxTime := data.Timestamp
	ingestNow := time.Now().UTC().Format(time.RFC3339)
	if rxTime == "" {
		rxTime = ingestNow
	}

	var txID int64
	isNew := false

	// Check for existing transmission
	var existingID int64
	var existingMask sql.NullInt64
	routeBit := packetpath.RouteMaskBit(data.RouteType)
	err := s.stmtGetTxByHash.QueryRow(hash).Scan(&existingID, &existingMask)
	if err == nil {
		// Existing transmission. first_seen is never lowered (#1725): the
		// server's store reads it once, when it ingests the row, and does
		// not read it again before a restart. Copies are stamped with this
		// process's clock in arrival order (BuildPacketData, #1370), so a
		// later copy is earlier only when the host clock stepped back; it
		// keeps that time on its own observation row.
		txID = existingID
	} else {
		// New transmission
		isNew = true
		result, err := s.stmtInsertTransmission.Exec(
			data.RawHex, hash, rxTime,
			data.RouteType, data.PayloadType, data.PayloadVersion,
			data.DecodedJSON, nilIfEmpty(data.ChannelHash),
			scopeNameForDB(data),
			nilIfEmpty(data.FromPubkey),
			epochSecondsForLastSeen(rxTime),
			routeBit,
		)
		if err != nil {
			s.Stats.WriteErrors.Add(1)
			return false, fmt.Errorf("insert transmission: %w", err)
		}
		txID, _ = result.LastInsertId()
		s.Stats.TransmissionsInserted.Add(1)
		s.noteFirstSeen(rxTime)

		// Ping-score detection: only for a brand-new CHAN transmission
		// (payload_type 5), never re-checked on a repeat observation of
		// the same hash -- one row per unique ping, matching the
		// transmissions table's own find-or-create semantics.
		if data.PayloadType == 5 {
			if sender, displayText, ok := pingTriggerSenderAndText(data.DecodedJSON); ok && isPingTrigger(displayText) {
				if _, err := s.stmtInsertPingTrigger.Exec(txID, hash, nilIfEmpty(data.ChannelHash), nilIfEmpty(sender), rxTime); err != nil {
					log.Printf("[db] ping_triggers insert (non-fatal): %v", err)
				}
			}
		}
	}

	if !isNew {
		s.Stats.DuplicateTransmissions.Add(1)
	}

	// Resolve observer_idx and update last_seen
	var observerIdx *int64
	if data.ObserverID != "" {
		var rowid int64
		err := s.stmtGetObserverRowid.QueryRow(data.ObserverID).Scan(&rowid)
		if err == nil {
			observerIdx = &rowid
			// observer.last_seen and last_packet_at answer "when did the analyzer
			// last hear from this observer" — both are ingest-time questions.
			// Per-packet rxTime is stored separately on observations/transmissions
			// using envelope time (see InsertTransmission above). See #1465.
			_, _ = s.stmtUpdateObserverLastSeen.Exec(ingestNow, ingestNow, ingestNow, ingestNow, rowid)
		}
	}

	// Insert observation
	epochTs := time.Now().Unix()
	if t, err := time.Parse(time.RFC3339, rxTime); err == nil {
		epochTs = t.Unix()
	}

	// Resolve hop prefixes to full pubkeys for `observations.resolved_path`.
	// Per #1547: this writer was lost in the #1289 refactor and lives in
	// the ingestor now. Per #1560: use the context-aware resolver so
	// 1-byte prefix collisions are disambiguated via NeighborGraph
	// adjacency (anchored on from_pubkey for ADVERTs, previous hop
	// otherwise). Per #188: flood paths are also walked backwards from the
	// observer, whose neighbour the last hop is. Empty resolved JSON → NULL
	// via nilIfEmpty.
	hops := parsePathArray(data.PathJSON)
	prefixIdx := s.prefixIdx.load()
	resolved := resolveObservationPath(
		hops,
		strings.ToLower(data.FromPubkey),
		data.ObserverID,
		data.RouteType,
		s.neighborGraph.load(),
		prefixIdx,
	)
	resolvedJSON := marshalResolvedPath(resolved)

	// #1371: the signal is stored as measured (internal/lora signal.go): a
	// companion's wrapped RSSI byte as dBm, RSSI 0 and the SNR of a 0/0 pair
	// as no reading, and no signal on a TX report.
	direction := ""
	if data.Direction != nil {
		direction = *data.Direction
	}
	snr, rssi := lora.ReceptionSignal(direction, data.SNR, data.RSSI)
	obsArgs := []interface{}{
		txID, observerIdx, data.Direction,
		snr, rssi, storedScore(data.Score),
		data.PathJSON, epochTs, nilIfEmpty(data.RawHex),
		nilIfEmpty(resolvedJSON),
	}
	// #89: an observation that brings a route bit its transmission does not
	// have yet is written together with that bit, in one transaction: an
	// observation must never be visible without its bit, and a known mask is
	// never backfilled again. Skipped when the bit is already set or the row
	// is still an un-backfilled legacy row (NULL), which the backfill owns.
	if !isNew && routeBit != 0 && existingMask.Valid && existingMask.Int64&routeBit == 0 {
		err = s.insertObservationWithRouteBit(txID, routeBit, obsArgs)
	} else {
		_, err = s.stmtInsertObservation.Exec(obsArgs...)
	}
	if err != nil {
		s.Stats.WriteErrors.Add(1)
		log.Printf("[db] observation insert (non-fatal): %v", err)
	} else {
		s.Stats.ObservationsInserted.Add(1)
		// Refresh last_seen from relay activity, not just ADVERTs. Only a
		// flood path is that proof -- see pathHopsTransmitted (#623). And
		// only a hop whose prefix names one relay: adjacency can settle a
		// colliding prefix for the displayed path, but cannot prove which
		// of the colliding nodes transmitted (#897, upstream 2334/2329).
		// Same hops and prefix snapshot as the stored path, not the same
		// rule: a unique hop the stored path leaves nil because of its
		// position (the observer as last hop, the advert originator) is
		// still touched, as confirmedRelayKey counts it on the server.
		// That node is alive at rxTime either way (PR #899).
		if pathHopsTransmitted(data) {
			s.touchRelayNodesLocked(resolvedPubkeys(resolvePath(hops, prefixIdx)), rxTime, data.ObserverID)
		}
		// #1690: bump transmissions.last_seen so cold-load can filter on
		// effective recency. Conditional `last_seen < ?` so we never go
		// backwards on out-of-order ingest.
		if _, err := s.stmtBumpTxLastSeen.Exec(epochTs, txID, epochTs); err != nil {
			log.Printf("[db] tx last_seen bump (non-fatal): %v", err)
		}
	}

	// Each prepared-stmt Exec auto-commits. Count one WAL commit per
	// successful InsertTransmission so the perf page sees commit pressure.
	s.Stats.WALCommits.Add(1)

	return isNew, nil
}

// insertObservationWithRouteBit ORs routeBit into the transmission's
// route_mask, inserts (or upserts) the observation and, when the mask
// actually changed, appends a route_mask_changes row with the resulting mask,
// all in one transaction: either everything becomes visible or nothing does.
// The change row is what tells a running server about a bit that arrived
// through an upsert of an existing observation row (same id, so its
// new-observation poll never sees it). Caller holds writerMu. The pool has a
// single connection, which this transaction holds until it ends: every
// statement in between must run on dbTx, never on s.db.
func (s *Store) insertObservationWithRouteBit(txID, routeBit int64, obsArgs []interface{}) error {
	dbTx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin route_mask transaction: %w", err)
	}
	defer dbTx.Rollback() // no-op after a successful Commit
	res, err := dbTx.Stmt(s.stmtOrTxRouteMask).Exec(routeBit, txID, routeBit)
	if err != nil {
		return fmt.Errorf("route_mask update: %w", err)
	}
	if _, err := dbTx.Stmt(s.stmtInsertObservation).Exec(obsArgs...); err != nil {
		return err
	}
	if changed, _ := res.RowsAffected(); changed > 0 {
		if _, err := dbTx.Stmt(s.stmtInsertRouteMaskChange).Exec(time.Now().Unix(), txID); err != nil {
			return fmt.Errorf("route_mask change row: %w", err)
		}
	}
	return dbTx.Commit()
}

// UpsertNode inserts or updates a node.
func (s *Store) UpsertNode(pubKey, name, role string, lat, lon *float64, lastSeen string) error {
	return s.upsertNodeRow(pubKey, name, role, lat, lon, lastSeen, true)
}

// Both the active fast path and the raced-insert conflict path retain the
// existing identity/last_seen policy. Lifetime fields never change on UPDATE.
const nodeUpdateAssignments = `name = COALESCE(?, name),
	role = COALESCE(?, role),
	lat = COALESCE(?, lat),
	lon = COALESCE(?, lon),
	last_seen = MAX(MIN(COALESCE(last_seen, ''), ?), ?)`

// upsertNodeRow is UpsertNode's write. identity=false still creates the
// row of an unknown node with the advert's values and refreshes last_seen
// the same way, but leaves an existing row's name/role/position alone and
// logs no Node Change (a copy or an older advert, #1048).
func (s *Store) upsertNodeRow(pubKey, name, role string, lat, lon *float64, lastSeen string, identity bool) error {
	ingestNow := time.Now().UTC().Format(time.RFC3339)
	now := lastSeen
	if now == "" {
		now = ingestNow
	}
	var setName, setRole, setLat, setLon interface{}
	if identity {
		s.detectAndLogNodeChange(pubKey, name, role, lat, lon, ingestNow)
		setName, setRole, setLat, setLon = name, role, lat, lon
	}
	// Most adverts update an active row. Do not query or parse stale archive
	// data on that path (including an UPDATE whose values are unchanged).
	result, err := s.stmtUpdateNode.Exec(setName, setRole, setLat, setLon, ingestNow, now, pubKey)
	if err == nil {
		var matched int64
		matched, err = result.RowsAffected()
		if err == nil && matched == 0 {
			err = s.insertNodeWithLifetime(pubKey, name, role, lat, lon, now, ingestNow, setName, setRole, setLat, setLon)
		}
	}
	if err != nil {
		s.Stats.WriteErrors.Add(1)
	} else {
		s.Stats.NodeUpserts.Add(1)
	}
	return err
}

// insertNodeWithLifetime reads one archived row by primary key and writes
// the returning lifetime atomically. Every statement uses tx: the Store has
// one connection, so a pool-level statement inside this transaction deadlocks.
// A concurrent creator may win before BEGIN; ON CONFLICT then preserves that
// active row's lifetime instead of re-adding the archived count.
// Forward-only: already-active damaged lifetimes are not repaired. Their next
// archival may still replace older evidence; overlapping totals cannot be
// reconstructed safely without provenance, so neither sum nor max repairs it.
func (s *Store) insertNodeWithLifetime(pubKey, name, role string, lat, lon *float64, now, ingestNow string, setName, setRole, setLat, setLon interface{}) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var archivedFirst sql.NullString
	var archivedCount int64
	err = tx.QueryRow(`SELECT first_seen,
		CASE WHEN typeof(advert_count)='integer' AND advert_count>=0 THEN advert_count ELSE 0 END
		FROM inactive_nodes WHERE public_key=?`, pubKey).Scan(&archivedFirst, &archivedCount)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	// Strict RFC3339 parsing rejects invalid calendar dates, and compares
	// offsets/fractions chronologically rather than lexically or at SQLite's
	// millisecond precision. Invalid/NULL archive timestamps are not evidence;
	// an invalid incoming timestamp falls back to this receipt's ingest time.
	first := now
	firstTime, parseErr := time.Parse(time.RFC3339Nano, first)
	if parseErr != nil {
		first = ingestNow
		firstTime, _ = time.Parse(time.RFC3339Nano, first)
	}
	if archivedFirst.Valid {
		if at, err := time.Parse(time.RFC3339Nano, archivedFirst.String); err == nil && at.Before(firstTime) {
			first = archivedFirst.String
		}
	}
	// NULL, negative, fractional or non-integer archived counters contribute
	// zero; they are not cast/coerced into invented history. No archived field
	// except this count and first_seen is inherited, and the archive stays put.
	stmt := tx.Stmt(s.stmtUpsertNode)
	defer stmt.Close()
	if _, err := stmt.Exec(pubKey, name, role, lat, lon, now, first, archivedCount,
		setName, setRole, setLat, setLon, ingestNow, now); err != nil {
		return err
	}
	return tx.Commit()
}

// nodeChangePositionThresholdKm: a position "change" below this is just
// GPS jitter, not a real move -- dborup, 2026-07-29.
const nodeChangePositionThresholdKm = 1.0

// detectAndLogNodeChange compares the incoming ADVERT's name/role/position
// against the node's CURRENT stored state (read fresh, right before
// UpsertNode's write) and records any meaningful change to node_changes.
// Must run BEFORE the upsert -- afterward the "current" state IS the new
// state, and there'd be nothing left to diff against.
//
// Deliberately conservative to avoid noise: a field is only compared when
// BOTH the old and new values are present. Adverts routinely omit name/
// location (see AdvertDataHelpers' hasName/hasLocation bits), and treating
// "this advert didn't carry a name" as "name changed to empty" would flag
// nearly every node constantly. Same reasoning as New Nodes' resurrected-
// node exclusion (cmd/server/new_nodes.go) -- fail toward silence, not noise.
//
// Errors from the two read-side lookups are logged and swallowed (best-
// effort auditing must never block the actual node upsert, which is the
// thing that matters for correctness).
func (s *Store) detectAndLogNodeChange(pubKey, name, role string, lat, lon *float64, detectedAt string) {
	if pubKey == "" {
		return
	}
	var curName, curRole sql.NullString
	var curLat, curLon sql.NullFloat64
	err := s.stmtSelectNodeForChange.QueryRow(pubKey).Scan(&curName, &curRole, &curLat, &curLon)
	if err == sql.ErrNoRows {
		// No current row -- this INSERT will create a fresh one. Check
		// whether it's actually a RETURNING node (previously pruned to
		// inactive_nodes for going quiet) rather than genuinely new; New
		// Nodes (cmd/server/new_nodes.go) already excludes these from its
		// feed on the same reasoning, this is where that signal originates.
		var inactiveLastSeen sql.NullString
		ierr := s.stmtCheckInactiveNode.QueryRow(pubKey).Scan(&inactiveLastSeen)
		if ierr == nil && inactiveLastSeen.Valid {
			s.insertNodeChange(pubKey, "resurrected", inactiveLastSeen.String, "", detectedAt)
		} else if ierr != nil && ierr != sql.ErrNoRows {
			log.Printf("[node-changes] check inactive_nodes for %s (non-fatal): %v", pubKey, ierr)
		}
		return
	}
	if err != nil {
		log.Printf("[node-changes] read current node state for %s (non-fatal): %v", pubKey, err)
		return
	}

	if curRole.Valid && curRole.String != "" && role != "" && curRole.String != role {
		s.insertNodeChange(pubKey, "role", curRole.String, role, detectedAt)
	}
	if curName.Valid && curName.String != "" && name != "" && curName.String != name {
		s.insertNodeChange(pubKey, "name", curName.String, name, detectedAt)
	}
	if curLat.Valid && curLon.Valid && lat != nil && lon != nil {
		if haversineKm(curLat.Float64, curLon.Float64, *lat, *lon) >= nodeChangePositionThresholdKm {
			oldPos := fmt.Sprintf("%f,%f", curLat.Float64, curLon.Float64)
			newPos := fmt.Sprintf("%f,%f", *lat, *lon)
			s.insertNodeChange(pubKey, "position", oldPos, newPos, detectedAt)
		}
	}
}

func (s *Store) insertNodeChange(pubKey, changeType, oldValue, newValue, detectedAt string) {
	if _, err := s.stmtInsertNodeChange.Exec(pubKey, changeType, oldValue, newValue, detectedAt); err != nil {
		log.Printf("[node-changes] insert %s change for %s (non-fatal): %v", changeType, pubKey, err)
	}
}

// haversineKm mirrors cmd/server/store.go's haversineKm -- duplicated
// rather than shared because cmd/ingestor and cmd/server are separate Go
// modules with no shared geo-math package.
func haversineKm(lat1, lon1, lat2, lon2 float64) float64 {
	const earthRadiusKm = 6371.0
	dLat := (lat2 - lat1) * math.Pi / 180
	dLon := (lon2 - lon1) * math.Pi / 180
	a := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(lat1*math.Pi/180)*math.Cos(lat2*math.Pi/180)*
			math.Sin(dLon/2)*math.Sin(dLon/2)
	return earthRadiusKm * 2 * math.Atan2(math.Sqrt(a), math.Sqrt(1-a))
}

// IncrementAdvertCount increments advert_count for a node by public key.
func (s *Store) IncrementAdvertCount(pubKey string) error {
	_, err := s.stmtIncrementAdvertCount.Exec(pubKey)
	return err
}

// MarkNodeForeign sets foreign_advert=1 on the node row identified by pubKey.
// Used when an ADVERT arrives whose GPS lies outside the configured geofilter
// polygon (#730). Idempotent — safe to call repeatedly. No-op if pubKey is
// empty.
func (s *Store) MarkNodeForeign(pubKey string) error {
	if pubKey == "" {
		return nil
	}
	_, err := s.db.Exec(`UPDATE nodes SET foreign_advert = 1 WHERE public_key = ?`, pubKey)
	if err != nil {
		s.Stats.WriteErrors.Add(1)
	}
	return err
}

// UpdateNodeTelemetry updates battery and temperature for a node.
func (s *Store) UpdateNodeTelemetry(pubKey string, batteryMv *int, temperatureC *float64) error {
	var bv, tc interface{}
	if batteryMv != nil {
		bv = *batteryMv
	}
	if temperatureC != nil {
		tc = *temperatureC
	}
	_, err := s.stmtUpdateNodeTelemetry.Exec(bv, tc, pubKey)
	if err != nil {
		s.Stats.WriteErrors.Add(1)
	}
	return err
}

// ObserverMeta holds optional observer hardware metadata.
type ObserverMeta struct {
	Model         *string  // e.g., L1
	Firmware      *string  // firmware version string
	ClientVersion *string  // client app version string
	Radio         *string  // radio chipset/platform string
	BatteryMv     *int     // millivolts, always integer
	UptimeSecs    *int64   // seconds, always integer
	NoiseFloor    *float64 // dBm, may have decimals
	TxAirSecs     *int     // cumulative TX seconds since boot
	RxAirSecs     *int     // cumulative RX seconds since boot
	RecvErrors    *int     // cumulative CRC/decode failures since boot
	PacketsSent   *int     // cumulative packets sent since boot
	PacketsRecv   *int     // cumulative packets received since boot
	// CanRelay reflects the firmware 1.16 /status `repeat` flag (#1290).
	// nil means the firmware did not send the field — caller must
	// preserve the existing observers.can_relay value (default 1).
	// true → relay-capable (`repeat:on`); false → listener-only
	// (`repeat:off`), which causes the server-side disambiguator to
	// exclude this observer's pubkey from path-hop candidate sets.
	CanRelay *bool
	// Role is the device's own `role` key (#1247), trimmed and bounded.
	// nil: the key was missing (or not a string), keep the stored value;
	// "": the device withdrew its role, clear it; anything else is stored
	// as-is (the server shows only "exitnode"). A label only: it never
	// changes how packets are trusted or weighted.
	Role *string
}

// UpsertObserver inserts or updates an observer using the current wall-clock
// time as last_seen. Use UpsertObserverAt when the message envelope provides
// an observer receive-time (e.g. MQTT status and data packet handlers).
func (s *Store) UpsertObserver(id, name, iata string, meta *ObserverMeta) error {
	return s.UpsertObserverAt(id, name, iata, meta, time.Now().UTC().Format(time.RFC3339))
}

// UpsertObserverAt inserts or updates an observer with an explicit lastSeen
// timestamp (typically the observer receive-time from the MQTT envelope). The
// SQL uses MAX so last_seen never moves backwards — a retained or replayed
// message whose rxTime pre-dates the existing last_seen is a no-op for that
// field, preventing offline observers from flashing as Online on reconnect.
func (s *Store) UpsertObserverAt(id, name, iata string, meta *ObserverMeta, lastSeen string) error {
	ingestNow := time.Now().UTC().Format(time.RFC3339)
	if lastSeen == "" {
		lastSeen = ingestNow
	}
	// #338: bound the display-text metadata before it is stored. The id is NOT
	// touched here — it is validated and rejected (never truncated) at the
	// handleMessage gate, upstream of every caller; see
	// observer_metadata_bounds.go. name/region/model/firmware/client_version/
	// radio are normalized (controls stripped, rune-truncated) so no untrusted
	// publisher string reaches the row unbounded, and so the bound holds for
	// every caller of this method, not just the status/packet handlers.
	name = normalizeObserverText(name, maxObserverNameRunes)
	normalizedIATA := normalizeObserverRegion(iata)
	meta = boundObserverMeta(meta)

	model, firmware, clientVersion, radio, batteryMv, uptimeSecs, noiseFloor, canRelay := observerMetaColumns(meta)
	role, roleSeenAt := observerRoleColumns(meta, ingestNow)

	_, err := s.stmtUpsertObserver.Exec(
		id, name, normalizedIATA, lastSeen, lastSeen, model, firmware, clientVersion, radio, batteryMv, uptimeSecs, noiseFloor, canRelay, canRelay, role, roleSeenAt,
		name, normalizedIATA, ingestNow, lastSeen, model, firmware, clientVersion, radio, batteryMv, uptimeSecs, noiseFloor, canRelay, canRelay, role, role, roleSeenAt,
	)
	if err != nil {
		s.Stats.WriteErrors.Add(1)
		return err
	}
	s.Stats.ObserverUpserts.Add(1)

	// Reactivate if this observer was previously marked inactive
	s.db.Exec(`UPDATE observers SET inactive = 0 WHERE id = ? AND inactive = 1`, id)
	return nil
}

// UpsertObserverRetained applies the metadata from a RETAINED status message
// without treating it as a sign of life. The broker replays retained messages
// on every subscribe, so an ingestor restart would otherwise stamp last_seen
// with the restart time for every observer that ever published one — making
// dead observers permanently un-ageable by RemoveStaleObservers, and undoing
// any inactive flag it did manage to set.
//
// Deliberately narrower than UpsertObserverAt: it updates metadata columns on
// an existing row only. It does not advance last_seen, does not clear
// inactive, does not bump packet_count, and does not INSERT — a retained-only
// observer the analyzer has never heard from live describes a past that may be
// months old and does not belong in the list. A live message from the same
// observer arrives moments later and creates the row through the normal path.
func (s *Store) UpsertObserverRetained(id, name, iata string, meta *ObserverMeta) error {
	// #338: same display-text bounds as UpsertObserverAt (see the note there);
	// the id is validated at the handleMessage gate, not rewritten here.
	name = normalizeObserverText(name, maxObserverNameRunes)
	normalizedIATA := normalizeObserverRegion(iata)
	meta = boundObserverMeta(meta)
	model, firmware, clientVersion, radio, batteryMv, uptimeSecs, noiseFloor, canRelay := observerMetaColumns(meta)
	// #1247: a replay applies the role but is not a sign of life, so it
	// stamps role_seen_at only when the device's key was never seen.
	role, roleSeenAt := observerRoleColumns(meta, time.Now().UTC().Format(time.RFC3339))

	_, err := s.db.Exec(`
		UPDATE observers SET
			name = COALESCE(?, name),
			iata = COALESCE(?, iata),
			model = COALESCE(?, model),
			firmware = COALESCE(?, firmware),
			client_version = COALESCE(?, client_version),
			radio = COALESCE(?, radio),
			battery_mv = COALESCE(?, battery_mv),
			uptime_secs = COALESCE(?, uptime_secs),
			noise_floor = COALESCE(?, noise_floor),
			can_relay = COALESCE(?, can_relay),
			can_relay_seen = CASE WHEN ? IS NULL THEN can_relay_seen ELSE 1 END,
			role = CASE WHEN ? IS NULL THEN role ELSE NULLIF(?, '') END,
			role_seen_at = COALESCE(role_seen_at, ?)
		WHERE id = ?`,
		name, normalizedIATA, model, firmware, clientVersion, radio,
		batteryMv, uptimeSecs, noiseFloor, canRelay, canRelay, role, role, roleSeenAt, id,
	)
	if err != nil {
		s.Stats.WriteErrors.Add(1)
		return err
	}
	return nil
}

// observerMetaColumns flattens an *ObserverMeta into the driver args the
// observer upserts bind. A nil field stays nil so the COALESCE in the SQL
// leaves the existing column untouched (#1290).
func observerMetaColumns(meta *ObserverMeta) (model, firmware, clientVersion, radio, batteryMv, uptimeSecs, noiseFloor, canRelay interface{}) {
	if meta != nil {
		if meta.Model != nil {
			model = *meta.Model
		}
		if meta.Firmware != nil {
			firmware = *meta.Firmware
		}
		if meta.ClientVersion != nil {
			clientVersion = *meta.ClientVersion
		}
		if meta.Radio != nil {
			radio = *meta.Radio
		}
		if meta.BatteryMv != nil {
			batteryMv = *meta.BatteryMv
		}
		if meta.UptimeSecs != nil {
			uptimeSecs = *meta.UptimeSecs
		}
		if meta.NoiseFloor != nil {
			noiseFloor = *meta.NoiseFloor
		}
		// Issue #1290: nil → leave DB column unchanged (COALESCE in
		// the prepared stmt); 0/1 written when firmware provided
		// the `repeat` field. INSERT branch defaults to 1 via the
		// COALESCE in the VALUES clause.
		if meta.CanRelay != nil {
			if *meta.CanRelay {
				canRelay = 1
			} else {
				canRelay = 0
			}
		}
	}
	return model, firmware, clientVersion, radio, batteryMv, uptimeSecs, noiseFloor, canRelay
}

// observerRoleColumns flattens meta.Role (#1247) into the upserts' driver
// args: role is nil when the key was missing (the SQL keeps the column) and
// otherwise the string, where "" clears the column through NULLIF;
// roleSeenAt is seenAt whenever the key was present, nil otherwise.
func observerRoleColumns(meta *ObserverMeta, seenAt string) (role, roleSeenAt interface{}) {
	if meta == nil || meta.Role == nil {
		return nil, nil
	}
	return *meta.Role, seenAt
}

// Close checkpoints the WAL and closes the database.
func (s *Store) Close() error {
	s.backfillWg.Wait()
	s.Checkpoint()
	return s.db.Close()
}

// RoundToInterval rounds a time to the nearest sample interval boundary.
func RoundToInterval(t time.Time, intervalSec int) time.Time {
	if intervalSec <= 0 {
		intervalSec = 300
	}
	epoch := t.Unix()
	half := int64(intervalSec) / 2
	rounded := ((epoch + half) / int64(intervalSec)) * int64(intervalSec)
	return time.Unix(rounded, 0).UTC()
}

// MetricsData holds the fields to insert into observer_metrics.
type MetricsData struct {
	ObserverID  string
	NoiseFloor  *float64
	TxAirSecs   *int
	RxAirSecs   *int
	RecvErrors  *int
	BatteryMv   *int
	PacketsSent *int
	PacketsRecv *int
}

// InsertMetrics inserts a metrics sample for an observer using ingestor wall clock.
func (s *Store) InsertMetrics(data *MetricsData) error {
	ts := RoundToInterval(time.Now().UTC(), s.sampleIntervalSec)
	tsStr := ts.Format(time.RFC3339)

	var nf, txAir, rxAir, recvErr, batt, pktSent, pktRecv interface{}
	if data.NoiseFloor != nil {
		nf = *data.NoiseFloor
	}
	if data.TxAirSecs != nil {
		txAir = *data.TxAirSecs
	}
	if data.RxAirSecs != nil {
		rxAir = *data.RxAirSecs
	}
	if data.RecvErrors != nil {
		recvErr = *data.RecvErrors
	}
	if data.BatteryMv != nil {
		batt = *data.BatteryMv
	}
	if data.PacketsSent != nil {
		pktSent = *data.PacketsSent
	}
	if data.PacketsRecv != nil {
		pktRecv = *data.PacketsRecv
	}

	_, err := s.stmtUpsertMetrics.Exec(data.ObserverID, tsStr, nf, txAir, rxAir, recvErr, batt, pktSent, pktRecv)
	if err != nil {
		s.Stats.WriteErrors.Add(1)
		return fmt.Errorf("insert metrics: %w", err)
	}
	return nil
}

// PruneOldMetrics deletes observer_metrics rows older than retentionDays.
func (s *Store) PruneOldMetrics(retentionDays int) (int64, error) {
	cutoff := time.Now().UTC().AddDate(0, 0, -retentionDays).Format(time.RFC3339)
	// Tagged for /api/perf writer-lock visibility (#1340).
	result, err := s.instrumentedExec("prune_metrics", `DELETE FROM observer_metrics WHERE timestamp < ?`, cutoff)
	if err != nil {
		return 0, fmt.Errorf("prune metrics: %w", err)
	}
	n, _ := result.RowsAffected()
	if n > 0 {
		log.Printf("[metrics] Pruned %d rows older than %d days", n, retentionDays)
	}
	return n, nil
}

// CheckAutoVacuum inspects the current auto_vacuum mode and logs a warning
// if not INCREMENTAL. Performs opt-in full VACUUM if db.vacuumOnStartup is set (#919).
func (s *Store) CheckAutoVacuum(cfg *Config) {
	var autoVacuum int
	if err := s.db.QueryRow("PRAGMA auto_vacuum").Scan(&autoVacuum); err != nil {
		log.Printf("[db] warning: could not read auto_vacuum: %v", err)
		return
	}

	if autoVacuum == 2 {
		log.Printf("[db] auto_vacuum=INCREMENTAL")
		return
	}

	modes := map[int]string{0: "NONE", 1: "FULL", 2: "INCREMENTAL"}
	mode := modes[autoVacuum]
	if mode == "" {
		mode = fmt.Sprintf("UNKNOWN(%d)", autoVacuum)
	}

	log.Printf("[db] auto_vacuum=%s — DB needs one-time VACUUM to enable incremental auto-vacuum. "+
		"Set db.vacuumOnStartup: true in config to migrate (will block startup for several minutes on large DBs). "+
		"See https://github.com/Kpa-clawbot/CoreScope/issues/919", mode)

	if cfg.DB != nil && cfg.DB.VacuumOnStartup {
		// WARNING: Full VACUUM creates a temporary copy of the entire DB file.
		// Requires ~2× the DB file size in free disk space or it will fail.
		log.Printf("[db] vacuumOnStartup=true — starting one-time full VACUUM (ensure 2x DB size free disk space)...")
		start := time.Now()

		if _, err := s.instrumentedExec("vacuum", "PRAGMA auto_vacuum = INCREMENTAL"); err != nil {
			log.Printf("[db] VACUUM failed: could not set auto_vacuum: %v", err)
			return
		}
		if _, err := s.instrumentedExec("vacuum", "VACUUM"); err != nil {
			log.Printf("[db] VACUUM failed: %v", err)
			return
		}

		elapsed := time.Since(start)
		log.Printf("[db] VACUUM complete in %v — auto_vacuum is now INCREMENTAL", elapsed.Round(time.Millisecond))
	}
}

// RunIncrementalVacuum returns free pages to the OS (#919).
// Safe to call on auto_vacuum=NONE databases (noop).
func (s *Store) RunIncrementalVacuum(pages int) {
	s.RunIncrementalVacuumContext(context.Background(), pages)
}

// Checkpoint runs a WAL checkpoint (TRUNCATE mode).
// Returns the number of WAL frames checkpointed (0 if WAL was already empty).
// TRUNCATE resets the WAL file to zero bytes when all frames are checkpointed;
// if active readers hold frames, it checkpoints what it can and leaves the rest.
func (s *Store) Checkpoint() int {
	var busy, walFrames, checkpointed int
	if err := s.db.QueryRow("PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &walFrames, &checkpointed); err != nil {
		log.Printf("[db] WAL checkpoint error: %v", err)
		return 0
	}
	if walFrames > 0 {
		log.Printf("[db] WAL checkpoint: %d/%d frames checkpointed (blocked=%v)", checkpointed, walFrames, busy != 0)
	}
	return checkpointed
}

// BackfillPathJSONAsync launches the path_json backfill in a background goroutine.
// It processes observations with NULL/empty path_json that have raw_hex available,
// decoding hop paths and updating the column. Safe to run concurrently with ingest
// because new observations get path_json at write time; this only touches NULL rows.
// Idempotent: skips if migration already recorded.
func (s *Store) BackfillPathJSONAsync() {
	s.backfillWg.Add(1)
	go func() {
		defer s.backfillWg.Done()
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[backfill] path_json async panic recovered: %v", r)
			}
		}()

		var migDone int
		row := s.db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'backfill_path_json_from_raw_hex_v1'")
		if row.Scan(&migDone) == nil {
			return // already done
		}

		log.Println("[backfill] Starting async path_json backfill from raw_hex...")
		updated := 0
		errored := false
		const batchSize = 1000
		batchNum := 0
		for {
			rows, err := s.db.Query(`
				SELECT o.id, o.raw_hex
				FROM observations o
				JOIN transmissions t ON o.transmission_id = t.id
				WHERE o.raw_hex IS NOT NULL AND o.raw_hex != ''
				-- NB: '[]' is the "already attempted, no hops" sentinel; excluded
				-- to prevent the infinite re-UPDATE loop fixed in #1119.
				AND (o.path_json IS NULL OR o.path_json = '')
				AND t.payload_type != 9
				LIMIT ?`, batchSize)
			if err != nil {
				log.Printf("[backfill] path_json query error: %v", err)
				errored = true
				break
			}
			type pendingRow struct {
				id     int64
				rawHex string
			}
			var batch []pendingRow
			for rows.Next() {
				var r pendingRow
				if err := rows.Scan(&r.id, &r.rawHex); err == nil {
					batch = append(batch, r)
				}
			}
			rows.Close()
			if len(batch) == 0 {
				break
			}
			for _, r := range batch {
				hops, err := packetpath.DecodePathFromRawHex(r.rawHex)
				if err != nil || len(hops) == 0 {
					if _, execErr := s.db.Exec(`UPDATE observations SET path_json = '[]' WHERE id = ?`, r.id); execErr != nil {
						log.Printf("[backfill] write error (id=%d): %v", r.id, execErr)
					} else {
						s.Stats.IncBackfill("path_json")
					}
					continue
				}
				b, _ := json.Marshal(hops)
				if _, execErr := s.db.Exec(`UPDATE observations SET path_json = ? WHERE id = ?`, string(b), r.id); execErr != nil {
					log.Printf("[backfill] write error (id=%d): %v", r.id, execErr)
				} else {
					updated++
					s.Stats.IncBackfill("path_json")
				}
			}
			batchNum++
			if batchNum%50 == 0 {
				log.Printf("[backfill] progress: %d observations updated so far (%d batches)", updated, batchNum)
			}
			// Throttle: yield to ingest writers between batches
			time.Sleep(50 * time.Millisecond)
		}
		log.Printf("[backfill] Async path_json backfill complete: %d observations updated", updated)
		if !errored {
			s.db.Exec(`INSERT INTO _migrations (name) VALUES ('backfill_path_json_from_raw_hex_v1')`)
		} else {
			log.Printf("[backfill] NOT recording migration due to errors — will retry on next restart")
		}
	}()
}

// BackfillDefaultScopeAsync populates default_scope for existing nodes that have
// transport-scoped ADVERT rows (scope_name IS NOT NULL AND scope_name != “).
// Runs in a background goroutine so it does not block MQTT startup.
// Uses the from_pubkey index — O(nodes × indexed lookup), not a full table scan.
//
// Concurrency: the store uses SetMaxOpenConns(1) so all DB writes — including
// MQTT packet inserts and any concurrent backfill goroutines — serialize through
// the single connection pool. busy_timeout(5000) handles transient cross-process
// contention with the read-only server process. No additional locking is needed.
//
// Cross-table protection (#7 default_scope follow-up): the guard below only
// ever writes a row that has no confirmed evidence of its own AND no
// confirmed evidence for the same public key in inactive_nodes -- the same
// invariant UpdateNodeDefaultScope enforces for the live ingest path. The
// _migrations marker makes this a one-time operation on any long-running
// database, but a fresh or restored database (no marker recorded yet) could
// otherwise have this backfill race ahead of a firmware confirmation and
// overwrite it with a lower-quality packet-inferred guess.
func (s *Store) BackfillDefaultScopeAsync(regionKeys map[string][]byte) {
	// No region keys configured — all scope_name values will be NULL, nothing to backfill.
	if len(regionKeys) == 0 {
		return
	}
	s.backfillWg.Add(1)
	go func() {
		defer s.backfillWg.Done()
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[backfill] default_scope async panic recovered: %v", r)
			}
		}()

		var done int
		if s.db.QueryRow("SELECT 1 FROM _migrations WHERE name = 'backfill_default_scope_v1'").Scan(&done) == nil {
			return // already ran
		}

		res, err := s.db.Exec(`
			UPDATE nodes SET default_scope = (
				SELECT t.scope_name FROM transmissions t
				WHERE t.from_pubkey = nodes.public_key
				  AND t.payload_type = 4
				  AND t.scope_name IS NOT NULL AND t.scope_name != ''
				ORDER BY t.first_seen DESC LIMIT 1  -- most-recently observed scope wins; first_seen is insertion time
			) WHERE EXISTS (
				SELECT 1 FROM transmissions t
				WHERE t.from_pubkey = nodes.public_key
				  AND t.payload_type = 4
				  AND t.scope_name IS NOT NULL AND t.scope_name != ''
			)
			AND (default_scope_confirmed_at IS NULL OR default_scope_confirmed_at = '')
			AND NOT EXISTS (
				SELECT 1 FROM inactive_nodes i
				WHERE i.public_key = nodes.public_key
				  AND i.default_scope_confirmed_at IS NOT NULL
				  AND i.default_scope_confirmed_at != ''
			)`)
		if err != nil {
			log.Printf("[backfill] default_scope: %v", err)
			return
		}
		n, _ := res.RowsAffected()
		s.Stats.IncBackfill("default_scope")
		log.Printf("[backfill] default_scope populated for %d nodes", n)
		s.db.Exec(`INSERT INTO _migrations (name) VALUES ('backfill_default_scope_v1')`)
	}()
}

// LogStats logs current operational metrics.
func (s *Store) LogStats() {
	log.Printf("[stats] tx_inserted=%d tx_dupes=%d obs_inserted=%d node_upserts=%d observer_upserts=%d write_errors=%d sig_drops=%d",
		s.Stats.TransmissionsInserted.Load(),
		s.Stats.DuplicateTransmissions.Load(),
		s.Stats.ObservationsInserted.Load(),
		s.Stats.NodeUpserts.Load(),
		s.Stats.ObserverUpserts.Load(),
		s.Stats.WriteErrors.Load(),
		s.Stats.SignatureDrops.Load(),
	)
}

// staleNodesWhere selects the nodes MoveStaleNodes retires: no advert in
// nodeDays (?1 = cutoff), unless the pubkey is an observer seen since the
// cutoff (#199). An observer never hears its own adverts, so an online
// observer can go nodeDays without one reaching another observer. last_seen
// stays the last advert. Observer ids arrive upper-case from the MQTT topic
// and node keys are lower-case, hence lower() on both sides; NULL ids are
// skipped because a single NULL makes NOT IN false for every node.
const staleNodesWhere = `last_seen < ?1 AND lower(public_key) NOT IN (
	SELECT lower(id) FROM observers WHERE id IS NOT NULL AND last_seen >= ?1)`

// MoveStaleNodes moves nodes not seen in nodeDays to the inactive_nodes table.
// Returns the number of nodes moved.
func (s *Store) MoveStaleNodes(nodeDays int) (int64, error) {
	cutoff := time.Now().UTC().AddDate(0, 0, -nodeDays).Format(time.RFC3339)
	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback()

	_, err = tx.Exec(`INSERT OR REPLACE INTO inactive_nodes SELECT * FROM nodes WHERE `+staleNodesWhere, cutoff)
	if err != nil {
		return 0, fmt.Errorf("insert inactive: %w", err)
	}
	result, err := tx.Exec(`DELETE FROM nodes WHERE `+staleNodesWhere, cutoff)
	if err != nil {
		return 0, fmt.Errorf("delete stale: %w", err)
	}
	moved, _ := result.RowsAffected()
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit: %w", err)
	}
	if moved > 0 {
		log.Printf("Moved %d node(s) to inactive_nodes (not seen in %d days)", moved, nodeDays)
	}
	return moved, nil
}

// RemoveStaleObservers marks observers that have not actively sent data in observerDays
// as inactive (soft-delete). This preserves JOIN integrity for observations.observer_idx
// and observer_metrics.observer_id — historical data still references the correct observer.
// An observer must actively send data to stay listed — being seen by another node does not count.
// observerDays <= -1 means never remove (keep forever).
func (s *Store) RemoveStaleObservers(observerDays int) (int64, error) {
	if observerDays <= -1 {
		return 0, nil // keep forever
	}
	cutoff := time.Now().UTC().AddDate(0, 0, -observerDays).Format(time.RFC3339)
	// Tagged for /api/perf writer-lock visibility (#1340).
	result, err := s.instrumentedExec("prune_observers", `UPDATE observers SET inactive = 1 WHERE last_seen < ? AND (inactive IS NULL OR inactive = 0)`, cutoff)
	if err != nil {
		return 0, fmt.Errorf("mark stale observers inactive: %w", err)
	}
	removed, _ := result.RowsAffected()
	if removed > 0 {
		// Clean up orphaned metrics for now-inactive observers
		_, _ = s.instrumentedExec("prune_observers", `DELETE FROM observer_metrics WHERE observer_id IN (SELECT id FROM observers WHERE inactive = 1)`)
		log.Printf("Marked %d observer(s) as inactive (not seen in %d days)", removed, observerDays)
	}
	return removed, nil
}

// DroppedPacket holds data for a packet rejected during ingest.
type DroppedPacket struct {
	Hash         string
	RawHex       string
	Reason       string
	ObserverID   string
	ObserverName string
	NodePubKey   string
	NodeName     string
}

// InsertDroppedPacket records a rejected packet in the dropped_packets table.
func (s *Store) InsertDroppedPacket(dp *DroppedPacket) error {
	_, err := s.db.Exec(
		`INSERT INTO dropped_packets (hash, raw_hex, reason, observer_id, observer_name, node_pubkey, node_name) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		dp.Hash, dp.RawHex, dp.Reason, dp.ObserverID, dp.ObserverName, dp.NodePubKey, dp.NodeName,
	)
	if err != nil {
		s.Stats.WriteErrors.Add(1)
		return fmt.Errorf("insert dropped packet: %w", err)
	}
	s.Stats.SignatureDrops.Add(1)
	return nil
}

// PruneDroppedPackets removes dropped_packets older than retentionDays.
func (s *Store) PruneDroppedPackets(retentionDays int) (int64, error) {
	if retentionDays <= 0 {
		return 0, nil
	}
	cutoff := time.Now().UTC().AddDate(0, 0, -retentionDays).Format(time.RFC3339)
	result, err := s.db.Exec(`DELETE FROM dropped_packets WHERE dropped_at < ?`, cutoff)
	if err != nil {
		return 0, fmt.Errorf("prune dropped packets: %w", err)
	}
	n, _ := result.RowsAffected()
	if n > 0 {
		log.Printf("Pruned %d dropped packet(s) older than %d days", n, retentionDays)
	}
	return n, nil
}

// PacketData holds the data needed to insert a packet into the DB.
type PacketData struct {
	RawHex            string
	Timestamp         string
	ObserverID        string
	ObserverName      string
	SNR               *float64
	RSSI              *float64
	Score             *float64
	Direction         *string
	Hash              string
	RouteType         int
	PayloadType       int
	PayloadVersion    int
	PathJSON          string
	DecodedJSON       string
	ChannelHash       string // grouping key for channel queries (#762)
	ScopeName         string // matched region name, or "" for unknown-scoped
	IsTransportScoped bool   // true when route_type IN (0,3) AND Code1 ≠ "0000"
	Region            string // observer region: payload > topic > source config (#788)
	Foreign           bool   // true when ADVERT GPS lies outside configured geofilter (#730)
	FromPubkey        string // pubkey of the originating node, for exact-match attribution (#1143)
}

// storedScore is the observations.score value of a reported score: the
// whole number 0..1000 the firmware reports, or NULL for anything else
// (#1742, lora.ReportedScore).
func storedScore(v *float64) interface{} {
	if v == nil {
		return nil
	}
	if n, ok := lora.ReportedScore(*v); ok {
		return int64(n)
	}
	return nil
}

// nilIfEmpty returns nil for empty strings (for nullable DB columns).
func nilIfEmpty(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

// scopeNameForDB encodes PacketData scope semantics for DB storage:
// non-transport-scoped → nil (SQL NULL); transport-scoped → pointer to ScopeName
// (may be "" for unknown region, "#name" for matched region).
func scopeNameForDB(data *PacketData) *string {
	if !data.IsTransportScoped {
		return nil
	}
	s := data.ScopeName
	return &s
}

// UpdateNodeDefaultScope records the most-recently observed region scope for
// a node, INFERRED from a transport-scoped advert. Called on nearly every
// ADVERT with a matched transport scope -- the hottest MQTT-ingest write in
// this file -- so it is deliberately optimized to avoid opening a write
// transaction on its dominant paths (already-correct value, confirmed
// evidence present anywhere, unknown pubkey).
//
// Defense-in-depth (#1534): an empty scope is treated as a no-op. The call
// site at handleMessage is the primary guard (shouldUpdateDefaultScope),
// but this layer refuses the invalid write so a future caller cannot
// reintroduce the bug by passing "" directly.
//
// Cross-table protection (#7 default_scope follow-up): a packet-inferred
// value is a strictly lower evidence class than a firmware-confirmed
// self-report (UpdateNodeDefaultScopeConfirmed) and carries no timestamp of
// its own to arbitrate against one -- so unlike the confirmed write path
// (which compares same-class evidence via row-local timestamp LWW), this
// method must never write to EITHER nodes or inactive_nodes when a
// non-empty default_scope_confirmed_at exists for that public key in EITHER
// table. A node can transiently exist in both (resurrection after retention
// moved it to inactive_nodes does not delete that row), and the resurrected
// active row starts unconfirmed -- UpsertNode's INSERT never sets
// default_scope_confirmed_at -- even when the old inactive_nodes row is
// still confirmed. Without this cross-table check, inference would silently
// downgrade that confirmed evidence the moment the node re-adverts, and the
// downgrade would be directly visible via /api/nodes (the active row is
// what that endpoint reads).
//
// Implementation: a cheap two-row UNION ALL read decides up front whether a
// write can possibly be needed at all -- no rows, a confirmed row anywhere,
// or every existing row already matching scope all short-circuit with zero
// writes and no transaction. This is an optimization only, never a
// correctness authority: the final UPDATE statements below carry the exact
// same row-local + cross-table NOT EXISTS guards regardless of what the read
// saw, so the read can never be responsible for a WRONG write -- it can
// never cause confirmed evidence to be overwritten, and it can never write a
// value other than the one this call was asked to write.
//
// The one thing a stale read CAN cause: if table state changes in the gap
// between this SELECT and the (skipped) transaction -- e.g. a concurrent
// call for the same pubkey lands a different inferred value in the narrow
// window after allSame was computed true -- an early return here can defer
// an otherwise-useful inferred update rather than apply it immediately. That
// is acceptable: inferred scope is opportunistic best-effort data, not
// evidence that must land on any particular call, and the next ADVERT for
// the same node (which re-reads fresh state) self-heals it. The one case
// that must never happen -- writing over confirmed evidence -- cannot occur
// this way, because confirmations are only ever added, never removed, so a
// confirmed-anywhere read can only become "more confirmed," never less, by
// the time the (already-skipped) write would have run.
//
// This choice -- fast-path read over always running the guarded transaction
// unconditionally -- is based on a reproducible, measured comparison; see
// default_scope_bench_test.go (BenchmarkDefaultScope_CrossTableTx vs.
// BenchmarkDefaultScope_FastPathThenTx) for the two candidates and how to
// reproduce the numbers.
func (s *Store) UpdateNodeDefaultScope(pubkey, scope string) error {
	if scope == "" {
		return nil
	}

	rows, err := s.db.Query(
		`SELECT default_scope, default_scope_confirmed_at FROM nodes WHERE public_key = ?
		 UNION ALL
		 SELECT default_scope, default_scope_confirmed_at FROM inactive_nodes WHERE public_key = ?`,
		pubkey, pubkey)
	if err != nil {
		return err
	}
	found := false
	allSame := true
	anyConfirmed := false
	for rows.Next() {
		var cur, confirmedAt sql.NullString
		if err := rows.Scan(&cur, &confirmedAt); err != nil {
			rows.Close()
			return err
		}
		found = true
		if confirmedAt.Valid && confirmedAt.String != "" {
			anyConfirmed = true
		}
		if !(cur.Valid && cur.String == scope) {
			allSame = false
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	// No row for this pubkey anywhere, a confirmation exists somewhere (which
	// cross-table-blocks inference in BOTH tables, not just the confirmed
	// one), or every existing row already matches scope -- nothing to write.
	if !found || anyConfirmed || allSame {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(
		`UPDATE nodes SET default_scope = ?
		 WHERE public_key = ?
		   AND (default_scope_confirmed_at IS NULL OR default_scope_confirmed_at = '')
		   AND (default_scope IS NULL OR default_scope != ?)
		   AND NOT EXISTS (
		       SELECT 1 FROM inactive_nodes i
		       WHERE i.public_key = nodes.public_key
		         AND i.default_scope_confirmed_at IS NOT NULL
		         AND i.default_scope_confirmed_at != ''
		   )`,
		scope, pubkey, scope); err != nil {
		return err
	}
	// Mirror to inactive_nodes under its own independent row-local +
	// cross-table guard (node may be there if recently moved by retention,
	// or transiently present in both tables -- see doc comment above).
	if _, err := tx.Exec(
		`UPDATE inactive_nodes SET default_scope = ?
		 WHERE public_key = ?
		   AND (default_scope_confirmed_at IS NULL OR default_scope_confirmed_at = '')
		   AND (default_scope IS NULL OR default_scope != ?)
		   AND NOT EXISTS (
		       SELECT 1 FROM nodes n
		       WHERE n.public_key = inactive_nodes.public_key
		         AND n.default_scope_confirmed_at IS NOT NULL
		         AND n.default_scope_confirmed_at != ''
		   )`,
		scope, pubkey, scope); err != nil {
		return err
	}
	return tx.Commit()
}

// UpdateNodeDefaultScopeConfirmed records the region a node floods to by
// default as CONFIRMED evidence -- taken from the observer /neighbors
// report's self.default_scope (#1865 follow-up), a direct firmware
// self-report rather than an inference from observed packets. Unlike
// UpdateNodeDefaultScope, this stamps default_scope_confirmed_at, which in
// turn makes UpdateNodeDefaultScope refuse to overwrite the value it sets
// here -- in EITHER table, not just the one a given confirmed write happens
// to land in (see UpdateNodeDefaultScope's cross-table protection). "*"
// (the firmware's "no default region set" sentinel) is passed through
// unchanged, same as UpdateNodeConfiguredScope treats it.
//
// reportedAt is the report envelope timestamp (ISO-8601), normalized to
// canonical UTC RFC3339. A missing or unparseable reportedAt is rejected
// outright: the update is a complete no-op (pubkey and scope are never even
// normalized) rather than falling back to the server's own receive time,
// which would let a stale or replayed report masquerade as fresh. Reject as
// early as possible, before any other work -- same contract as
// UpdateNodeConfiguredScope.
//
// A scope that normalizes to empty is also a no-op: normalizeSingleScope
// trims raw, passes a blank/whitespace-only result or "*" through as-is, and
// otherwise syntactically "#"-prefixes any other non-empty string -- it does
// not look up a known-region list, so there is no "unrecognized region"
// outcome distinct from blank input. Unlike configured_scope, default_scope
// has no legitimate "confirmed empty" state -- "*" is the firmware's only
// "no default region set" signal -- so a blank value here is noise, not
// evidence, the same contract UpdateNodeDefaultScope's own scope=="" guard
// already enforces for inference.
//
// Last-write-wins is enforced independently for nodes and inactive_nodes via
// two conditional UPDATE statements inside one transaction (not a
// SELECT-then-UPDATE, which would race two concurrent reports for the same
// node), so the two tables either both apply the update or neither does.
// Each table's own default_scope_confirmed_at is the source of truth for
// whether IT should accept this report -- row-local timestamp comparison is
// correct here, unlike the inferred write path above, because both sides of
// the comparison are the same evidence class: a firmware self-report
// timestamp against a previous firmware self-report timestamp. A NULL,
// empty, or strictly older existing value is superseded; an equal or newer
// timestamp leaves that table's row untouched (idempotent no-op on
// equality).
func (s *Store) UpdateNodeDefaultScopeConfirmed(pubkey, scope, reportedAt string) error {
	if pubkey == "" {
		return nil
	}
	reportedAt = normalizeReportTS(reportedAt)
	if reportedAt == "" {
		return nil
	}
	// #337: same bound as UpdateNodeConfiguredScope. self.default_scope is a
	// single region name, so this is enormously generous for legitimate
	// input; it exists to keep one number for both scope fields rather than
	// two thresholds an operator has to remember.
	if reportScopeTooLong(scope) {
		return nil
	}
	scope = normalizeSingleScope(scope)
	if scope == "" {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(
		`UPDATE nodes SET default_scope = ?, default_scope_confirmed_at = ?
		 WHERE public_key = ? AND (default_scope_confirmed_at IS NULL OR default_scope_confirmed_at = '' OR default_scope_confirmed_at < ?)`,
		scope, reportedAt, pubkey, reportedAt); err != nil {
		return err
	}
	if _, err := tx.Exec(
		`UPDATE inactive_nodes SET default_scope = ?, default_scope_confirmed_at = ?
		 WHERE public_key = ? AND (default_scope_confirmed_at IS NULL OR default_scope_confirmed_at = '' OR default_scope_confirmed_at < ?)`,
		scope, reportedAt, pubkey, reportedAt); err != nil {
		return err
	}
	return tx.Commit()
}

// reportTSNow is the package-level clock hook normalizeReportTS reads "now"
// from when applying the #337 future bound, following the same
// swap-in-test/restore-in-cleanup pattern as pruneNeighborMetricsNow later in
// this file: production always leaves this as time.Now, and the #337 tests pin
// it to a fixed instant so "far future" is deterministic rather than racing the
// wall clock.
var reportTSNow = time.Now

// normalizeReportTS parses an observer report timestamp and returns it in
// canonical UTC RFC3339 form ("2006-01-02T15:04:05Z"). It accepts both the
// firmware's fractional/offset form (e.g. "2026-07-26T09:43:48.000000+00:00")
// and plain "Z"/offset variants. An empty or unparseable input returns "" so
// the caller writes an empty configured_scope_at and skips the ordering guard;
// this keeps every stored timestamp either canonical or empty, never a mix of
// offset/precision formats that would break lexicographic last-write-wins.
//
// #337: a timestamp more than maxReportFutureSkew ahead of now is also
// rejected, returning "" exactly like an unparseable one. Every evidence and
// freshness path in the report pipeline funnels through here —
// UpdateNodeConfiguredScope, UpdateNodeDefaultScopeConfirmed,
// TouchObserverNeighborsReport, ReplaceObserverNeighbors,
// RecordObserverNeighborMetrics and handleNeighborsReport's log line — so the
// bound applies to all of them from one place rather than being bolted onto
// one helper.
//
// The bound matters because ordering here is lexicographic on the canonical
// RFC3339 string. A publisher-chosen timestamp far in the future therefore
// wins every subsequent comparison until real time catches up: a single
// year-9999 report would pin configured_scope / default_scope for millennia,
// and would be even worse on the freshness path, where
// TouchObserverNeighborsReport stores MAX(stored, incoming) and
// ReplaceObserverNeighbors then skips any report whose timestamp is not the
// stored one — permanently freezing that observer's Direct Neighbors
// snapshot. Rejecting rather than clamping to now() is the same contract the
// invalid-timestamp case already has (#7/#8/#9): the ingestor never
// substitutes its own receive time for a timestamp the publisher got wrong,
// because that would launder a bad report into fresh-looking evidence.
//
// A valid, in-window timestamp is NOT an authentication signal — see the
// trust model in neighbor_report_bounds.go.
func normalizeReportTS(raw string) string {
	t, ok := parseReportTS(raw)
	if !ok || reportTSTooFarAhead(t) {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// parseReportTS is normalizeReportTS's layout-matching half, split out so
// handleNeighborsReport can tell the two rejection reasons apart for its
// single per-report log line (an unparseable envelope and a far-future one are
// different observer faults) without duplicating the accepted layout list.
func parseReportTS(raw string) (time.Time, bool) {
	if raw == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, raw); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// reportTSTooFarAhead is normalizeReportTS's #337 future bound (see
// maxReportFutureSkew for why 15 minutes). A timestamp at exactly the
// tolerance boundary is accepted; one byte past it is not.
func reportTSTooFarAhead(t time.Time) bool {
	return t.After(reportTSNow().UTC().Add(maxReportFutureSkew))
}

// UpdateNodeConfiguredScope records the region scopes a node has CONFIGURED,
// as concrete evidence from an observer /neighbors report (#1865). Unlike
// UpdateNodeDefaultScope (inferred, overwritten on every observation), this is
// only called for the observer's own `self` scopes and for neighbors whose OTA
// scope query returned status="responded" — so the caller, not this method,
// gates on status. An empty scope IS a valid "responded, no scopes configured"
// statement and is stored; a timeout must simply not reach this method.
//
// reportedAt is the report envelope timestamp (ISO-8601), normalized to
// canonical UTC RFC3339 and stored in configured_scope_at. A missing or
// unparseable reportedAt is rejected outright: the update is a complete no-op
// (pubkey and scope are never even normalized) rather than falling back to
// the server's own receive time, which would let a stale or replayed report
// masquerade as fresh. Reject as early as possible, before any other work.
//
// Last-write-wins is enforced independently for nodes and inactive_nodes via
// two conditional UPDATE statements (not a SELECT-then-UPDATE, which would
// race two concurrent reports for the same node) inside one transaction, so
// the two tables either both apply the update or neither does. A node can
// transiently exist in both tables at once (resurrection after retention
// moved it to inactive_nodes does not delete the old inactive_nodes row), so
// each table's own configured_scope_at — not a single cross-table read — is
// the source of truth for whether IT should accept this report. An existing
// value that is NULL, empty (pre-fix rows may have been stamped with an
// empty configured_scope_at before this guard existed), or strictly older
// than the incoming timestamp is superseded; an equal or newer timestamp
// leaves that table's row untouched (idempotent no-op on equality).
func (s *Store) UpdateNodeConfiguredScope(pubkey, scope, reportedAt string) error {
	if pubkey == "" {
		return nil
	}
	// Normalize to canonical UTC RFC3339 first and reject invalid evidence
	// immediately — scope is normalized only once we know the timestamp is
	// usable, so malformed/missing timestamps do the least possible work.
	reportedAt = normalizeReportTS(reportedAt)
	if reportedAt == "" {
		return nil
	}
	// #337: an oversized scope string is malformed input, not evidence.
	// Rejected before normalization — both so a hostile string is never
	// expanded and stored, and so an over-limit report cannot clobber
	// previously confirmed evidence the way an accepted-but-truncated one
	// would. Checked here rather than only at the handler so the bound holds
	// for every caller of this method.
	if reportScopeTooLong(scope) {
		return nil
	}
	scope = normalizeConfiguredScopeList(scope)

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(
		`UPDATE nodes SET configured_scope = ?, configured_scope_at = ?
		 WHERE public_key = ? AND (configured_scope_at IS NULL OR configured_scope_at = '' OR configured_scope_at < ?)`,
		scope, reportedAt, pubkey, reportedAt); err != nil {
		return err
	}
	// Mirror to inactive_nodes under its own independent LWW guard (node may
	// be there if recently moved by retention, or transiently present in
	// both tables — see doc comment above).
	if _, err := tx.Exec(
		`UPDATE inactive_nodes SET configured_scope = ?, configured_scope_at = ?
		 WHERE public_key = ? AND (configured_scope_at IS NULL OR configured_scope_at = '' OR configured_scope_at < ?)`,
		scope, reportedAt, pubkey, reportedAt); err != nil {
		return err
	}
	return tx.Commit()
}

// TouchObserverNeighborsReport records that the given observer sent a
// /neighbors report (#1865 follow-up, cwichura on PR #1867): the feature is
// opt-in firmware and unavailable on non-PSRAM devices, so operators asked
// for a way to see which observers have it enabled. Called once per report,
// regardless of whether any individual neighbor entry carried scope
// evidence. Uses MAX so an out-of-order older report can't roll the
// displayed timestamp backwards; a blank/unparseable reportedAt is a no-op
// (never regresses a known-good value to empty).
func (s *Store) TouchObserverNeighborsReport(observerID, reportedAt string) error {
	if observerID == "" {
		return nil
	}
	reportedAt = normalizeReportTS(reportedAt)
	if reportedAt == "" {
		return nil
	}
	_, err := s.db.Exec(
		`UPDATE observers SET last_neighbors_report_at = MAX(COALESCE(last_neighbors_report_at, ''), ?) WHERE id = ?`,
		reportedAt, observerID)
	return err
}

// ObserverNeighborEntry is one entry from an observer's /neighbors report,
// carrying enough to populate the observer_neighbors and
// observer_neighbor_metrics tables.
type ObserverNeighborEntry struct {
	Pubkey       string   // full 64-char node key; re-validated by both writers below (#337)
	Scopes       string   // normalized "#"-prefixed form; empty for timeout entries and for a scope string over the #337 bound
	Status       string   // "responded" | "timeout"; empty if the reported status was over the #337 bound
	SNR          *float64 // dBm signal-to-noise for this direct neighbor; present regardless of status
	HeardSecsAgo *int     // seconds since the observer last heard this neighbor directly
}

// ReplaceObserverNeighbors stores the observer's CURRENT direct (zero-hop)
// neighbor set from its own firmware neighbor table -- ground truth, distinct
// from the packet-path-inferred neighbor_edges graph (#1865 follow-up,
// "Direct Neighbors" panel). Deliberately a full replace (delete + re-insert)
// rather than an upsert: a neighbor that drops off a subsequent report is a
// real signal (it's no longer a direct neighbor) and must disappear, not
// linger as stale data.
//
// Call this AFTER TouchObserverNeighborsReport in the same handler: it reuses
// the just-updated observers.last_neighbors_report_at as an out-of-order
// guard. If the given reportedAt doesn't match what's now stored there, a
// newer report already won the MAX race and this one is stale -- skip the
// replace so an older, out-of-order report can't clobber a newer snapshot.
//
// #633 M0: total is the report's believed total_neighbors (nil = absent or
// not believed). It is part of the same snapshot, so it is written in the
// same transaction and under the same guard: an out-of-order or undated
// report leaves the stored total alone, and every accepted report overwrites
// it, with NULL when this report carried no believable total. It is
// re-checked here against the entries handed in, like the #337 bounds.
func (s *Store) ReplaceObserverNeighbors(observerID string, neighbors []ObserverNeighborEntry, reportedAt string, total *int) error {
	if observerID == "" {
		return nil
	}
	reportedAt = normalizeReportTS(reportedAt)
	if reportedAt == "" {
		return nil
	}
	var curAt sql.NullString
	row := s.db.QueryRow(`SELECT last_neighbors_report_at FROM observers WHERE id = ?`, observerID)
	if row.Scan(&curAt) == nil && curAt.Valid && curAt.String != "" && curAt.String != reportedAt {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM observer_neighbors WHERE observer_id = ?`, observerID); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES (?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, n := range neighbors {
		// #337: observer_neighbors rows are inserted verbatim with no
		// foreign key back to nodes, so a malformed key becomes a permanent
		// row that can never join to anything. Re-validate here, at the row-
		// creating boundary, rather than trusting the caller: the full key is
		// preserved (lowercased, never truncated) so node identity is
		// unchanged for every key that passes.
		pubkey, ok := normalizeNodePubkey(n.Pubkey)
		if !ok {
			continue
		}
		// #337: the same boundary bounds the two free-form strings, with
		// the handler's policy -- keep the neighbor, drop the unusable field.
		scopes, status := n.Scopes, n.Status
		if storedScopeTooLong(scopes) {
			scopes = ""
		}
		if reportStatusTooLong(status) {
			status = ""
		}
		if _, err := stmt.Exec(observerID, pubkey, scopes, status, reportedAt); err != nil {
			return err
		}
	}
	var storedTotal interface{}
	if total != nil && neighborsTotalBelievable(*total, len(neighbors)) {
		storedTotal = *total
	}
	if _, err := tx.Exec(`UPDATE observers SET last_neighbors_total = ? WHERE id = ?`, storedTotal, observerID); err != nil {
		return err
	}
	return tx.Commit()
}

// RecordObserverNeighborMetrics appends one SNR/heard_secs_ago history row
// per neighbor entry that carries an SNR reading (#1865 follow-up: dborup
// noticed the raw report also carries snr/heard_secs_ago per neighbor,
// previously dropped entirely). Unlike ReplaceObserverNeighbors' current-
// only snapshot, this is pure time-series -- every report is valid
// historical data at its own timestamp regardless of arrival order, so
// there is deliberately NO ordering guard here. The
// (observer_id, neighbor_pubkey, timestamp) primary key makes a retried/
// duplicate MQTT delivery a no-op via INSERT OR IGNORE.
func (s *Store) RecordObserverNeighborMetrics(observerID string, neighbors []ObserverNeighborEntry, reportedAt string) error {
	if observerID == "" {
		return nil
	}
	reportedAt = normalizeReportTS(reportedAt)
	if reportedAt == "" {
		return nil
	}
	stmt, err := s.db.Prepare(`INSERT OR IGNORE INTO observer_neighbor_metrics (observer_id, neighbor_pubkey, timestamp, snr, heard_secs_ago) VALUES (?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, n := range neighbors {
		// #337: same row-creating boundary as ReplaceObserverNeighbors, and
		// the more important of the two — this table is append-only
		// time-series, so a malformed key would accrue one junk row per
		// report until retention eventually ages them out.
		pubkey, ok := normalizeNodePubkey(n.Pubkey)
		if !ok || n.SNR == nil {
			continue
		}
		var heardSecsAgo interface{}
		if n.HeardSecsAgo != nil {
			heardSecsAgo = *n.HeardSecsAgo
		}
		if _, err := stmt.Exec(observerID, pubkey, reportedAt, *n.SNR, heardSecsAgo); err != nil {
			return err
		}
	}
	return nil
}

// pruneNeighborMetricsNow is the package-level clock hook PruneOldNeighborMetrics
// reads "now" from, following the same swap-in-test/restore-in-cleanup pattern
// as readProcSelfIOFn (stats_file.go): production always leaves this as
// time.Now, and TestPruneOldNeighborMetrics overrides it with a fixed instant
// so the exact retention-boundary row (timestamp == cutoff) can be asserted
// deterministically instead of racing a second live time.Now() call.
var pruneNeighborMetricsNow = time.Now

// PruneOldNeighborMetrics deletes observer_neighbor_metrics rows older than
// retentionDays, mirroring PruneOldMetrics' retention model for
// observer_metrics (same MetricsRetentionDays config knob, no separate
// setting for this table).
func (s *Store) PruneOldNeighborMetrics(retentionDays int) (int64, error) {
	cutoff := pruneNeighborMetricsNow().UTC().AddDate(0, 0, -retentionDays).Format(time.RFC3339)
	result, err := s.instrumentedExec("prune_neighbor_metrics", `DELETE FROM observer_neighbor_metrics WHERE timestamp < ?`, cutoff)
	if err != nil {
		return 0, fmt.Errorf("prune neighbor metrics: %w", err)
	}
	n, _ := result.RowsAffected()
	if n > 0 {
		log.Printf("[neighbor-metrics] Pruned %d rows older than %d days", n, retentionDays)
	}
	return n, nil
}

// normalizeConfiguredScopeList applies the same "#"-prefix normalization
// default_scope already gets (regions.Normalize, via matchScope) to a
// comma-separated /neighbors-report scope list, so both fields display
// consistently (flagged by cwichura on PR #1867: configured_scope was
// stored as the observer's raw OTA-query string -- "dk", not "#dk").
//
// "*" is passed through UNCHANGED: it's a MeshCore protocol wildcard
// ("responds to any scope"), not a real hashRegion name, so "#"-prefixing
// it would misleadingly present it as one. Empty input stays empty -- a
// responded-with-no-scopes report is a valid, meaningful "none configured"
// state (see UpdateNodeConfiguredScope's doc comment) and must not gain a
// stray "#".
func normalizeConfiguredScopeList(raw string) string {
	if raw == "" {
		return ""
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if p == "*" {
			out = append(out, p)
			continue
		}
		if name, ok := regions.Normalize(p); ok {
			out = append(out, name)
		}
	}
	return strings.Join(out, ",")
}

// normalizeSingleScope applies normalizeConfiguredScopeList's same "#"-prefix
// + "*"-passthrough rule to a single scope value rather than a
// comma-separated list -- used for self.default_scope (#1865 follow-up),
// which is always exactly one region name or "*", never a list.
func normalizeSingleScope(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "*" {
		return raw
	}
	if name, ok := regions.Normalize(raw); ok {
		return name
	}
	return ""
}

// RecordNaiveSkew is called when resolveRxTime() clamps a packet's envelope
// timestamp because the observer is emitting a zone-less local-time string
// off from UTC by more than 15 min (issue #1478). Stamps the observer's
// clock_skew_seconds / clock_skew_count_24h / clock_last_naive_at so the
// server can surface a ⚠️ chip + banner in the UI.
//
// The count is reset to 1 (not incremented) if no event has been recorded in
// the past 24h, otherwise incremented. deltaSec is signed: negative = observer
// clock is behind UTC, positive = ahead.
func (s *Store) RecordNaiveSkew(observerID string, deltaSec int64, now time.Time) error {
	if observerID == "" {
		return nil
	}
	nowStr := now.UTC().Format(time.RFC3339)
	cutoff := now.Add(-24 * time.Hour).UTC().Format(time.RFC3339)
	// One INSERT-or-UPDATE round trip. ON CONFLICT path resets the rolling
	// counter when the previous event is older than the 24h window, otherwise
	// increments it.
	_, err := s.db.Exec(`
		INSERT INTO observers (id, clock_skew_seconds, clock_skew_count_24h, clock_last_naive_at)
		VALUES (?, ?, 1, ?)
		ON CONFLICT(id) DO UPDATE SET
			clock_skew_seconds = excluded.clock_skew_seconds,
			clock_last_naive_at = excluded.clock_last_naive_at,
			clock_skew_count_24h = CASE
				WHEN clock_last_naive_at IS NULL OR clock_last_naive_at < ?
					THEN 1
				ELSE COALESCE(clock_skew_count_24h, 0) + 1
			END
	`, observerID, deltaSec, nowStr, cutoff)
	return err
}

// MQTTPacketMessage is the JSON payload from an MQTT raw packet message.
type MQTTPacketMessage struct {
	Raw       string   `json:"raw"`
	SNR       *float64 `json:"SNR"`
	RSSI      *float64 `json:"RSSI"`
	Score     *float64 `json:"score"`
	Direction *string  `json:"direction"`
	Origin    string   `json:"origin"`
	Region    string   `json:"region,omitempty"`    // optional region override (#788)
	Timestamp string   `json:"timestamp,omitempty"` // observer receive time, resolved by handler
}

// BuildPacketData constructs a PacketData from a decoded packet and MQTT message.
// path_json is derived directly from raw_hex header bytes (not decoded.Path.Hops)
// to guarantee the stored path always matches the raw bytes. This matters for
// TRACE packets where decoded.Path.Hops is overwritten with payload hops (#886).
//
// Timestamp is server ingest time (time.Now()), NOT msg.Timestamp (#1370):
// PR #1233 (commit 498fbc03) routed the envelope timestamp into
// PacketData.Timestamp on the premise that uploader-stamped envelope time
// was trustworthy. Issue #1370 disproved that premise — observers with
// broken client clocks (staging Voodoo3 tx 304114: 4/5 obs stamped 18:42
// while genuine receive was 01:42) poisoned transmissions.first_seen /
// observations.timestamp and dragged the /api/channels lastActivity 7h
// into the past. Packet ordering is owned by the server clock; client
// clocks are untrusted. msg.Timestamp still flows into observer.last_seen
// via UpsertObserverAt — that's #1233's MAX/MIN guarded path and is fine.
func BuildPacketData(msg *MQTTPacketMessage, decoded *DecodedPacket, observerID, region string, regionKeys map[string][]byte, support ...*regions.SupportCache) *PacketData {
	return buildPacketData(msg, decoded, observerID, region, regionKeys, nil, support...)
}

func buildPacketData(msg *MQTTPacketMessage, decoded *DecodedPacket, observerID, region string, regionKeys map[string][]byte, matchedLabels []string, support ...*regions.SupportCache) *PacketData {
	pathJSON := "[]"
	// For TRACE packets, path_json must be the payload-decoded route hops
	// (decoded.Path.Hops), NOT the raw_hex header bytes which are SNR values.
	// For all other packet types, derive path from raw_hex (#886).
	if !packetpath.PathBytesAreHops(byte(decoded.Header.PayloadType)) {
		if len(decoded.Path.Hops) > 0 {
			b, _ := json.Marshal(decoded.Path.Hops)
			pathJSON = string(b)
		}
	} else if hops, err := packetpath.DecodePathFromRawHex(msg.Raw); err == nil && len(hops) > 0 {
		b, _ := json.Marshal(hops)
		pathJSON = string(b)
	}

	pd := &PacketData{
		RawHex:         msg.Raw,
		Timestamp:      time.Now().UTC().Format(time.RFC3339), // #1370 (counters #1233)
		ObserverID:     observerID,
		ObserverName:   msg.Origin,
		SNR:            msg.SNR,
		RSSI:           msg.RSSI,
		Score:          msg.Score,
		Direction:      msg.Direction,
		Hash:           ComputeContentHash(msg.Raw),
		RouteType:      decoded.Header.RouteType,
		PayloadType:    decoded.Header.PayloadType,
		PayloadVersion: decoded.Header.PayloadVersion,
		PathJSON:       pathJSON,
		DecodedJSON:    PayloadJSON(&decoded.Payload),
	}

	// Region priority: payload field > topic-derived parameter (#788)
	if msg.Region != "" {
		pd.Region = msg.Region
	} else {
		pd.Region = region
	}

	// Populate channel_hash for fast channel queries (#762)
	if decoded.Header.PayloadType == PayloadGRP_TXT {
		if decoded.Payload.Type == "CHAN" && decoded.Payload.Channel != "" {
			pd.ChannelHash = decoded.Payload.Channel
		} else if decoded.Payload.Type == "GRP_TXT" && decoded.Payload.ChannelHashHex != "" {
			pd.ChannelHash = "enc_" + decoded.Payload.ChannelHashHex
		}
	}

	if decoded.TransportCodes != nil && decoded.TransportCodes.Code1 != "0000" {
		pd.IsTransportScoped = true
		var snapshot *regions.ScopeSupport
		if len(support) > 0 && support[0] != nil {
			snapshot, _ = support[0].Current(time.Now())
		}
		pd.ScopeName = labelObservedScope(regionKeys, byte(decoded.Header.PayloadType), decoded.payloadRaw, decoded.TransportCodes.Code1, snapshot, matchedLabels)
	}

	// Populate from_pubkey at write time (#1143). ADVERTs carry the
	// originating node's pubkey directly; other packet types stay NULL
	// (downstream attribution queries handle NULL gracefully).
	if decoded.Header.PayloadType == PayloadADVERT && decoded.Payload.PubKey != "" {
		pd.FromPubkey = decoded.Payload.PubKey
	}

	return pd
}

// ─── Writer-lock instrumentation (issue #1340) ────────────────────────────
//
// Make SQLite writer-lock starvation visible to operators. Per-component
// wait_ms / hold_ms / contention_total histograms, surfaced via
// /api/perf/write-sources under the "writer_perf" key. Component tags:
// neighbor_builder, mqtt_handler, prune_packets, prune_observers,
// prune_metrics, mbcap_persist (deferred — see PR body), vacuum.
//
// The single writer connection (SetMaxOpenConns(1)) means writes serialise
// inside the driver and the wait is invisible to Go. writerMu measures the
// wait Go can see (everyone queueing behind the current holder) by gating
// every wrapped call site through the same package-level mutex.

// WriterStatsSnapshot is a per-component wait/hold latency snapshot
// surfaced via /api/perf to make SQLite writer-lock starvation visible
// to operators (issue #1340). Times are in milliseconds.
type WriterStatsSnapshot struct {
	Count           int64   `json:"count"`
	ContentionTotal int64   `json:"contention_total"`
	WaitMsP50       float64 `json:"wait_ms_p50"`
	WaitMsP95       float64 `json:"wait_ms_p95"`
	WaitMsP99       float64 `json:"wait_ms_p99"`
	WaitMsMax       float64 `json:"wait_ms_max"`
	HoldMsP50       float64 `json:"hold_ms_p50"`
	HoldMsP95       float64 `json:"hold_ms_p95"`
	HoldMsP99       float64 `json:"hold_ms_p99"`
	HoldMsMax       float64 `json:"hold_ms_max"`
}

const (
	// writerSampleWindow bounds the per-component rolling window so a
	// long-running ingestor doesn't grow this unbounded.
	writerSampleWindow = 1024
	// contentionThresholdMs: wait_ms above this counts as a "contended"
	// write (per #1340 spec).
	contentionThresholdMs = 100.0
	defaultSlowWriterMs   = 500.0
)

// slowWriterThresholdMsAtomic — hold_ms threshold above which writes
// emit a [db-slow-writer] log line. Read on the hot path; written once
// at startup by SetSlowWriterThresholdMs.
var slowWriterThresholdMsAtomic atomic.Uint64

// SetSlowWriterThresholdMs sets the [db-slow-writer] log threshold.
// ms<=0 restores the 500ms default. Operators can also set
// CORESCOPE_DB_SLOW_WRITER_MS at process start — see initSlowWriterFromEnv.
func SetSlowWriterThresholdMs(ms float64) {
	if ms <= 0 {
		ms = defaultSlowWriterMs
	}
	slowWriterThresholdMsAtomic.Store(uint64(ms))
}

func getSlowWriterThresholdMs() float64 {
	v := slowWriterThresholdMsAtomic.Load()
	if v == 0 {
		return defaultSlowWriterMs
	}
	return float64(v)
}

// initSlowWriterFromEnv is called once from package init so operators can
// override the threshold via CORESCOPE_DB_SLOW_WRITER_MS without a
// Go-side Config change.
func initSlowWriterFromEnv() {
	v := os.Getenv("CORESCOPE_DB_SLOW_WRITER_MS")
	if v == "" {
		return
	}
	var ms float64
	if _, err := fmt.Sscanf(v, "%f", &ms); err == nil && ms > 0 {
		SetSlowWriterThresholdMs(ms)
	}
}

func init() { initSlowWriterFromEnv() }

type writerComponentStats struct {
	mu              sync.Mutex
	count           int64
	contentionTotal int64
	waitMs          []float64
	holdMs          []float64
	waitMax         float64
	holdMax         float64
}

func (c *writerComponentStats) record(waitMs, holdMs float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.count++
	if waitMs > contentionThresholdMs {
		c.contentionTotal++
	}
	if waitMs > c.waitMax {
		c.waitMax = waitMs
	}
	if holdMs > c.holdMax {
		c.holdMax = holdMs
	}
	c.waitMs = appendBoundedFloat(c.waitMs, waitMs, writerSampleWindow)
	c.holdMs = appendBoundedFloat(c.holdMs, holdMs, writerSampleWindow)
}

func appendBoundedFloat(s []float64, v float64, max int) []float64 {
	if len(s) < max {
		return append(s, v)
	}
	copy(s, s[1:])
	s[len(s)-1] = v
	return s
}

func (c *writerComponentStats) snapshot() WriterStatsSnapshot {
	c.mu.Lock()
	wait := append([]float64(nil), c.waitMs...)
	hold := append([]float64(nil), c.holdMs...)
	snap := WriterStatsSnapshot{
		Count:           c.count,
		ContentionTotal: c.contentionTotal,
		WaitMsMax:       c.waitMax,
		HoldMsMax:       c.holdMax,
	}
	c.mu.Unlock()
	sort.Float64s(wait)
	sort.Float64s(hold)
	snap.WaitMsP50 = nearestRankPercentile(wait, 0.50)
	snap.WaitMsP95 = nearestRankPercentile(wait, 0.95)
	snap.WaitMsP99 = nearestRankPercentile(wait, 0.99)
	snap.HoldMsP50 = nearestRankPercentile(hold, 0.50)
	snap.HoldMsP95 = nearestRankPercentile(hold, 0.95)
	snap.HoldMsP99 = nearestRankPercentile(hold, 0.99)
	return snap
}

func nearestRankPercentile(sorted []float64, p float64) float64 {
	n := len(sorted)
	if n == 0 {
		return 0
	}
	if n == 1 {
		return sorted[0]
	}
	idx := int(p*float64(n-1) + 0.5)
	if idx < 0 {
		idx = 0
	}
	if idx >= n {
		idx = n - 1
	}
	return sorted[idx]
}

type writerStatsAggregator struct {
	mu         sync.Mutex
	components map[string]*writerComponentStats
}

var writerStatsAgg = &writerStatsAggregator{
	components: make(map[string]*writerComponentStats),
}

func (a *writerStatsAggregator) get(component string) *writerComponentStats {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, ok := a.components[component]
	if !ok {
		c = &writerComponentStats{}
		a.components[component] = c
	}
	return c
}

// reset clears all per-component samples. Test-only: lets a single
// scenario assert against a clean aggregator without prior-test noise
// in the same package run (TestWriterStarvationVisibleInPerf would
// otherwise mix this run's 5 starved samples with thousands of fast
// InsertTransmission samples from earlier tests and the p99 would
// collapse below the 50s threshold).
func (a *writerStatsAggregator) reset() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.components = make(map[string]*writerComponentStats)
}

// ResetWriterStatsForTest wipes the per-component writer stats
// aggregator. Test-only; not safe to call from production code paths.
func ResetWriterStatsForTest() { writerStatsAgg.reset() }

func (a *writerStatsAggregator) snapshot() map[string]WriterStatsSnapshot {
	a.mu.Lock()
	keys := make([]string, 0, len(a.components))
	stats := make([]*writerComponentStats, 0, len(a.components))
	for k, v := range a.components {
		keys = append(keys, k)
		stats = append(stats, v)
	}
	a.mu.Unlock()
	out := make(map[string]WriterStatsSnapshot, len(keys))
	for i, k := range keys {
		out[k] = stats[i].snapshot()
	}
	return out
}

// WriterStatsSnapshot returns a per-component wait/hold/contention
// snapshot for exposure on /api/perf/write-sources (issue #1340).
func (s *Store) WriterStatsSnapshot() map[string]WriterStatsSnapshot {
	return writerStatsAgg.snapshot()
}

// recordWriterTiming aggregates a single sample under component and
// emits [db-slow-writer] if hold_ms > configured threshold (default
// 500ms). queryForLog is truncated to 200 chars.
func recordWriterTiming(component string, wait, hold time.Duration, queryForLog string) {
	waitMs := float64(wait.Nanoseconds()) / 1e6
	holdMs := float64(hold.Nanoseconds()) / 1e6
	if !unlistedWriterComponents[component] {
		writerStatsAgg.get(component).record(waitMs, holdMs)
	}
	if holdMs > getSlowWriterThresholdMs() {
		q := queryForLog
		if len(q) > 200 {
			q = q[:200]
		}
		log.Printf("[db-slow-writer] component=%s duration=%.1fms query=%s", component, holdMs, q)
	}
}

// unlistedWriterComponents still take writerMu, so the wait the others see
// stays true, but their timings are never published: the hidden trial log
// of likely power cuts (#1389) must not show on the public
// /api/perf/write-sources. Its slow writes are still logged. Read-only
// after init.
var unlistedWriterComponents = map[string]bool{silencetrial.WriterComponent: true}

// writerMu serialises every wrapped writer call so the wait the next
// caller sees is the wait the perf snapshot can attribute. The
// SQLite driver also enforces serial writes (SetMaxOpenConns(1)),
// but the wait inside the driver is invisible to Go — writerMu makes
// it Go-visible.
var writerMu sync.Mutex

// WriterExec wraps s.db.Exec with per-component wait/hold/contention
// instrumentation (issue #1340).
func (s *Store) WriterExec(component, query string, args ...interface{}) (sql.Result, error) {
	waitStart := time.Now()
	writerMu.Lock()
	wait := time.Since(waitStart)
	holdStart := time.Now()
	res, err := s.db.Exec(query, args...)
	hold := time.Since(holdStart)
	writerMu.Unlock()
	recordWriterTiming(component, wait, hold, query)
	return res, err
}

// WriterTx wraps Begin → fn → Commit under component tagging.
// hold_ms covers the whole tx so a slow body counts against its owner.
func (s *Store) WriterTx(component string, fn func(*sql.Tx) error) error {
	_, err := s.timedWriterTx(context.Background(), component, fn)
	return err
}

// timedWriterTx preserves WriterTx attribution while exposing the actual
// writerMu hold (including BEGIN/COMMIT, excluding queue wait) to maintenance.
func (s *Store) timedWriterTx(ctx context.Context, component string, fn func(*sql.Tx) error) (hold time.Duration, err error) {
	waitStart := time.Now()
	writerMu.Lock()
	wait := time.Since(waitStart)
	holdStart := time.Now()
	phase := "BEGIN"
	defer func() {
		hold = time.Since(holdStart)
		writerMu.Unlock()
		recordWriterTiming(component, wait, hold, phase)
	}()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	phase = "tx-body"
	if err := fn(tx); err != nil {
		return 0, err
	}
	phase = "COMMIT"
	return 0, tx.Commit()
}

// Wrap helpers below tag existing call sites with the canonical
// component names so the call sites read naturally. These keep the
// instrumentation out of the hot-path business logic.

// instrumentedExec is the package-internal pass-through used by call
// sites already inside db.go (PruneOldMetrics, RemoveStaleObservers,
// vacuum). Equivalent to WriterExec, kept short for readability.
func (s *Store) instrumentedExec(component, query string, args ...interface{}) (sql.Result, error) {
	return s.WriterExec(component, query, args...)
}

// epochSecondsForLastSeen parses an RFC3339 timestamp to a unix-second
// value for the transmissions.last_seen denormalized column (#1690).
// Falls back to the current time on parse failure so the column is
// never seeded with 0 for a brand-new row.
func epochSecondsForLastSeen(rfc3339 string) int64 {
	if t, err := time.Parse(time.RFC3339, rfc3339); err == nil {
		return t.Unix()
	}
	return time.Now().UTC().Unix()
}
