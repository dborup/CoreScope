package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meshcore-analyzer/dagi"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/geofilter"
	"github.com/meshcore-analyzer/lora"
	"github.com/meshcore-analyzer/packetpath"
	regionutil "github.com/meshcore-analyzer/regions"
	"golang.org/x/sync/singleflight"
	_ "modernc.org/sqlite"
)

// schemaFlag is a self-healing, monotonic "does this optional column
// exist" cache. true is permanent (ADD-only columns never disappear, so
// once seen, never re-verified); false just means "not yet observed as
// true." This replaces the old pattern of a plain bool set once in
// OpenDB's detectSchema pass: the server and ingestor are separate
// processes started ~simultaneously, sharing one SQLite file, and the
// ingestor's ALTER TABLE migration for a newly-added column can still be
// in flight when detectSchema's one-time PRAGMA scan ran -- freezing the
// bool at false for the server's entire process lifetime even though the
// column existed microseconds later (reproduced live while testing
// #1865/#1867 on a fresh stg deploy).
//
// get() is a PURE ATOMIC READ, deliberately never issuing its own query.
// An earlier version of this fix re-probed via PRAGMA on every miss
// inside get() itself -- that self-deadlocks the instant a caller reads
// the flag from inside a loop that already holds this DB's connection
// checked out via an open, not-yet-closed *sql.Rows cursor on a
// single-connection pool (exactly the shape store.go's Load/LoadChunked
// row-scan loops and several MaxOpenConns(1) test fixtures use -- see
// getCachedNodesAndPM's ordering comment in store.go for the same
// constraint bitten elsewhere). All re-probing instead happens on
// (*DB).healSchemaFlags, a background ticker started once in OpenDB that
// is never nested inside another caller's callstack, so it cannot
// deadlock the pool the way an eager reprobe-on-read would.
type schemaFlag struct {
	v atomic.Bool
}

func (f *schemaFlag) get() bool { return f.v.Load() }

// forceTrue latches the flag true without a PRAGMA probe. Used by
// detectSchema (already has the answer from its own PRAGMA scan, no need
// to re-query) and by tests that ALTER a column into an in-memory
// fixture and want the flag to reflect that immediately.
func (f *schemaFlag) forceTrue() {
	f.v.Store(true)
}

// routeTypeTransport covers TRANSPORT_FLOOD (0) and TRANSPORT_DIRECT (3) —
// the only route types that carry transport_code_1 (transport-level scope).
// Per firmware/docs/packet_format.md § Route Types:
//
//	0 = TRANSPORT_FLOOD, 1 = FLOOD, 2 = DIRECT, 3 = TRANSPORT_DIRECT.
//
// Routes 1 (FLOOD) and 2 (DIRECT) never carry a scope by protocol — they are
// inherently unscoped and are counted separately in GetScopeStats (#1838).
const routeTypeTransportSQL = "route_type IN (0, 3)"

// routeTypeNonTransportSQL matches FLOOD (1) and DIRECT (2) — non-transport
// routes that carry no transport_code_1 and are therefore inherently unscoped
// per MeshCore protocol (#1838).
const routeTypeNonTransportSQL = "route_type IN (1, 2)"

// DB wraps a read-only connection to the MeshCore SQLite database.
type DB struct {
	conn                           *sql.DB
	path                           string // filesystem path to the database file
	scopeSupport                   regionutil.SupportCache
	scopeSupportLoad               singleflight.Group
	scopeSupportPacketDays         int
	scopeSupportChannelDays        int
	scopeSupportBackground         bool          // set once before production readers start
	isV3Flag                       schemaFlag    // v3 schema: observer_idx in observations (vs observer_id in v2) -- read via isV3()
	hasResolvedPathFlag            schemaFlag    // observations.resolved_path (#791) -- read via hasResolvedPath()
	hasObsRawHexFlag               schemaFlag    // observations.raw_hex (#881) -- read via hasObsRawHex()
	hasScopeNameFlag               schemaFlag    // transmissions.scope_name (#899) -- read via hasScopeName()
	hasDefaultScopeFlag            schemaFlag    // nodes.default_scope (#899) -- read via hasDefaultScope()
	hasConfiguredScopeFlag         schemaFlag    // nodes.configured_scope (#1865) -- read via hasConfiguredScope()
	hasDefaultScopeConfirmedAtFlag schemaFlag    // nodes.default_scope_confirmed_at (#1865 follow-up) -- read via hasDefaultScopeConfirmedAt()
	hasMultibyteSupColsFlag        schemaFlag    // nodes.multibyte_sup (#903) -- read via hasMultibyteSupCols()
	hasLastSeenFlag                schemaFlag    // transmissions.last_seen (#1690) -- read via hasLastSeen()
	hasRouteMaskFlag               schemaFlag    // transmissions.route_mask (#89) -- read via hasRouteMask()
	hasClientDeclaredRegionsFlag   schemaFlag    // client_declared_regions table (#126) -- read via hasClientDeclaredRegions()
	hasProposalApprovedByFlag      schemaFlag    // channel_proposals.approved_by (#616) -- read via hasProposalApprovedBy()
	hasObserverMetricsFlag         schemaFlag    // observer_metrics table (#1196) -- read via hasObserverMetrics()
	hasNeighborsTotalFlag          schemaFlag    // observers.last_neighbors_total (#633) -- read via hasNeighborsTotal()
	hasObserverRoleFlag            schemaFlag    // observers.role + role_seen_at (#1247) -- read via hasObserverRole()
	hasGatewayFlag                 schemaFlag    // gateway_log table + observers.downlink_* -- read via hasGateway()
	hasGatewayTelemetryFlag        schemaFlag    // the gateway_telemetry_* tables and columns (gateway) -- read via hasGatewayTelemetry()
	hasGatewayCliFlag              schemaFlag    // observers.downlink_cli -- read via hasGatewayCli()
	hasGatewayUpdateFlag           schemaFlag    // observers.downlink_update + gateway_log.started_at, outcome + idx_gateway_log_update -- read via hasGatewayUpdate()
	hasGatewaySeenFlag             schemaFlag    // observers.downlink_seen_at (companion Scouts) -- read via hasGatewaySeen()
	hasGatewayGrantsFlag           schemaFlag    // gateway_scout_grants (telemetry through another owner's Scout) -- read via hasGatewayGrants()
	hasGatewaySharedFlag           schemaFlag    // gateway_scout_settings + the shared marks (others' share of a Scout) -- read via hasGatewayShared()
	schemaHealerStop               chan struct{} // closed by Close() to stop healSchemaFlags; nil if OpenDB never started it

	// route_mask backfill status cache (#89), see route_mask.go. Its queries
	// run outside routeMaskStatusMu (#583).
	routeMaskStatusMu         sync.Mutex
	routeMaskStatus           RouteMaskBackfillStatus
	routeMaskStatusOK         bool // routeMaskStatus was read successfully
	routeMaskStatusExp        time.Time
	routeMaskStatusRefreshing bool
	routeMaskStatusLoad       singleflight.Group

	// Channel list caches (60s TTL, #762): keyed by normalized region, with
	// concurrent misses coalesced into one query per key (#109). See
	// channels_list_cache.go.
	// Observer metrics summary cache (30s TTL, #506), see metrics_summary_cache.go.
	metricsSummary   metricsSummaryCache
	channelsCache    channelListCache
	encChannelsCache channelListCache
	// channelsPinFallbacks counts GetChannels queries that fell back to the
	// unpinned SQL because channelHashIndex was not usable; the first is logged.
	channelsPinFallbacks atomic.Int64
	// channelPictures (#1986) lists GRP_DATA pictures in Channels; nil when
	// channelPictures.enabled is false (and in tests that do not set it).
	// See channel_picture_index.go.
	channelPictures *channelPictureIndex
	// channelPicturesErrs counts failed picture index reads; the first is logged.
	channelPicturesErrs atomic.Int64
	// Test seams (#109), nil in production. channelsMissHook runs after a
	// cache miss, before the query is built; channelsQueryHook runs right
	// before the query executes, once per real query. kind is "channels"
	// (GetChannels) or "encrypted" (GetEncryptedChannels).
	channelsMissHook  func(kind, region string)
	channelsQueryHook func(kind, region string) error
	// channelsRowsHook wraps the result rows of each real query, so a test
	// can fail the iteration part-way.
	channelsRowsHook func(kind string, rows channelRows) channelRows
	// schemaProbeHook (#184), nil in production, runs at the start of every
	// detectSchema pass. A non-nil error makes the pass give up the way a
	// failed PRAGMA table_info does: no flag is set.
	schemaProbeHook func() error

	// Region-membership cache for GetNodes (see nodes_region_cache.go).
	// nodeRegionUsed holds the LRU tick of each cached key and is written
	// together with nodeRegionCache under nodeRegionCacheMu.
	nodeRegionCacheMu sync.Mutex
	nodeRegionCache   map[string]*nodeRegionEntry
	nodeRegionUsed    map[string]int64
	nodeRegionTick    int64
	nodeRegionSF      singleflight.Group
	nodeRegionFullMu  sync.Mutex
	// nodeRegionColdMu serialises the per-set builds cold requests fall
	// back to while the region index build fails (coldNodeRegion).
	nodeRegionColdMu sync.Mutex
	// nodeRegionQueryHook (test seam, nil in production) runs once per
	// per-set refresh, before it reads the region index; a non-nil error
	// fails that refresh the way a failing scan does.
	nodeRegionQueryHook func() error
	// nodeRegionPerSetHook (test seam, nil in production) runs at the start
	// of every per-set build (buildNodeRegionCold).
	nodeRegionPerSetHook func()

	// Global region indexes the per-set entries are cut from (#618,
	// region_index.go): one per region rule, the heard rule's and the
	// direct-evidence placement's (#488 M2, region_placement.go).
	// regionPlacement is set once at startup, before the first request,
	// and selects the one served.
	regionPlacement regionPlacementSettings
	regionHeard     regionIndex
	regionPlaced    regionIndex
	// identityNamesQueryHook (#410, test seam, nil in production) runs once
	// per real hidden-name lookup query, right before it executes, with the
	// lower-case keys it looks up.
	identityNamesQueryHook func(keys []string)
}

// channelRows is the part of *sql.Rows the channel list scans use.
type channelRows interface {
	Next() bool
	Scan(dest ...interface{}) error
	Err() error
}

// channelsRows returns rows, wrapped by channelsRowsHook when a test set it.
func (db *DB) channelsRows(kind string, rows *sql.Rows) channelRows {
	if db.channelsRowsHook == nil {
		return rows
	}
	return db.channelsRowsHook(kind, rows)
}

// channelListEntry is one cached GetChannels / GetEncryptedChannels result.
// Never modified after it is stored (see channelListCache).
type channelListEntry struct {
	channels []map[string]interface{}
	expires  time.Time
}

// isV3, hasResolvedPath, hasObsRawHex, hasScopeName, hasDefaultScope,
// hasConfiguredScope, hasDefaultScopeConfirmedAt, hasMultibyteSupCols, and
// hasLastSeen are pure atomic-load accessors over the corresponding
// schemaFlag fields above -- see schemaFlag's doc comment for why these
// are methods, not bools, and why they never issue a query themselves.
func (db *DB) isV3() bool                       { return db.isV3Flag.get() }
func (db *DB) hasResolvedPath() bool            { return db.hasResolvedPathFlag.get() }
func (db *DB) hasObsRawHex() bool               { return db.hasObsRawHexFlag.get() }
func (db *DB) hasScopeName() bool               { return db.hasScopeNameFlag.get() }
func (db *DB) hasDefaultScope() bool            { return db.hasDefaultScopeFlag.get() }
func (db *DB) hasConfiguredScope() bool         { return db.hasConfiguredScopeFlag.get() }
func (db *DB) hasDefaultScopeConfirmedAt() bool { return db.hasDefaultScopeConfirmedAtFlag.get() }
func (db *DB) hasMultibyteSupCols() bool        { return db.hasMultibyteSupColsFlag.get() }
func (db *DB) hasLastSeen() bool                { return db.hasLastSeenFlag.get() }
func (db *DB) hasRouteMask() bool               { return db.hasRouteMaskFlag.get() }

// hasClientDeclaredRegions reports whether the ingestor has created
// client_declared_regions. Same contract as the column flags: a pure atomic
// read, latched by detectSchema, so a server that starts before the ingestor
// creates the table finds it on a later healer tick instead of caching
// "absent" for its lifetime.
func (db *DB) hasClientDeclaredRegions() bool { return db.hasClientDeclaredRegionsFlag.get() }

// hasProposalApprovedBy reports whether the ingestor has added
// channel_proposals.approved_by (#616). Same contract as the other flags.
func (db *DB) hasProposalApprovedBy() bool { return db.hasProposalApprovedByFlag.get() }

// hasObserverMetrics reports whether the ingestor has created observer_metrics
// (#1196). The server's startup schema gate does not require the table, so a
// server may run against a database the ingestor has not migrated yet. Same
// contract as the other flags: a pure atomic read, latched by detectSchema.
func (db *DB) hasObserverMetrics() bool { return db.hasObserverMetricsFlag.get() }

// hasNeighborsTotal reports whether the ingestor has added
// observers.last_neighbors_total (#633 M0). Same contract as the other
// flags: until it latches, the neighbour total is left out, and the server
// starts without the column instead of failing AssertReady.
func (db *DB) hasNeighborsTotal() bool { return db.hasNeighborsTotalFlag.get() }

// hasObserverRole reports whether the ingestor has added observers.role and
// role_seen_at (#1247; role_seen_at is added second, so it is the one
// probed). Same contract as the other flags: until it latches, observers
// read as never having reported a role, and the firmware rule applies.
func (db *DB) hasObserverRole() bool { return db.hasObserverRoleFlag.get() }

// observerRoleCols is the SELECT tail and nothing else for the #1247
// columns: the stored role and whether the device ever sent the key. One
// flag read per query, so the SELECT list and the Scan always agree.
func (db *DB) observerRoleCols() string {
	if db.hasObserverRole() {
		return "role, role_seen_at IS NOT NULL"
	}
	return "NULL, 0"
}

// hasGateway reports whether the ingestor has created the gateway downlink
// schema: the gateway_log table and the observers.downlink_* columns (added
// together by dbschema.ensureGatewaySchema). Same contract as the other flags.
func (db *DB) hasGateway() bool { return db.hasGatewayFlag.get() }

// hasGatewayTelemetry reports whether the ingestor has created the
// background telemetry schema (dbschema.ensureGatewayTelemetrySchema): its
// six tables and the nodes' back-off and daily columns. A database an
// ingestor from before telemetry migrated has the gateway without them.
// Same contract as the other flags.
func (db *DB) hasGatewayTelemetry() bool { return db.hasGatewayTelemetryFlag.get() }

// hasGatewayCli reports whether observers.downlink_cli exists: whether an
// observer's slot passes CLI replies. A database migrated before that column
// gets it after the log table, so hasGateway does not imply it. Same
// contract as the other flags.
func (db *DB) hasGatewayCli() bool { return db.hasGatewayCliFlag.get() }

// hasGatewayUpdate reports whether the update migration is in:
// observers.downlink_update, a Scout's update (§6), gateway_log.started_at,
// the update rows' start, gateway_log.outcome, the last of what became of
// one, and idx_gateway_log_update, their partial index, made after them. A
// database migrated before them gets them after the log table, so
// hasGateway does not imply them. started_at comes after the log's kind,
// so with this flag set a query may read kind and every outcome column,
// and pin the index; without it there are no update rows, and the
// operator's door answers not ready. Same contract as the other flags.
func (db *DB) hasGatewayUpdate() bool { return db.hasGatewayUpdateFlag.get() }

// hasGatewaySeen reports whether observers.downlink_seen_at exists: the
// time of an observer's last status with the downlink object, which a
// status without it never clears (channelregistry/account scout.go). A
// database migrated before it gets it after the log table, so hasGateway
// does not imply it; without it the Scout sign-in rule reads downlink_at.
// Same contract as the other flags.
func (db *DB) hasGatewaySeen() bool { return db.hasGatewaySeenFlag.get() }

// hasGatewayGrants reports whether gateway_scout_grants exists: a Scout's
// answers to the owners who asked for telemetry through it, with the
// first approval (approved_at) the public filter reads. The ingestor makes
// it after the telemetry tables, so hasGatewayTelemetry does not imply
// it; without it no pair exists, nothing is filtered and nothing was
// given before. Same contract as the other flags.
func (db *DB) hasGatewayGrants() bool { return db.hasGatewayGrantsFlag.get() }

// hasGatewayShared reports whether gateway_scout_settings exists, with the
// shared marks on gateway_log and gateway_telemetry_floods: each Scout's
// own value for others' share of its hourly budget, and what others used.
// The ingestor adds them after the grants (the table last), so
// hasGatewayGrants does not imply them; without them every Scout has the
// default. Same contract as the other flags.
func (db *DB) hasGatewayShared() bool { return db.hasGatewaySharedFlag.get() }

// ingestCols is one reading of the optional-column flags an ingest query
// depends on. A caller takes ONE snapshot and uses it for both the SELECT
// list and the Scan destinations: the flags are atomics that the schema
// healer (or main.go's forceTrue) may latch between two reads, and a query
// built with one answer scanned with the other fails Scan with the wrong
// destination count -- an error the ingest loops swallow, silently dropping
// the row (#158 follow-up).
type ingestCols struct {
	obsRawHex, resolvedPath, scopeName, routeMask bool
}

func (db *DB) ingestCols() ingestCols {
	return ingestCols{
		obsRawHex:    db.hasObsRawHex(),
		resolvedPath: db.hasResolvedPath(),
		scopeName:    db.hasScopeName(),
		routeMask:    db.hasRouteMask(),
	}
}

// OpenDB opens a read-only SQLite connection. Each pooled connection waits
// up to 5 s on a lock instead of failing with SQLITE_BUSY. It does not set
// the journal mode: that takes a write lock, and the ingestor already keeps
// the file in WAL (#1283). modernc.org/sqlite applies only _pragma (and
// _time_format, _txlock) from a DSN; the _busy_timeout/_journal_mode this
// used to pass were ignored, leaving busy_timeout=0 (#576).
func OpenDB(path string) (*DB, error) {
	dsn := fmt.Sprintf("file:%s?mode=ro&_pragma=busy_timeout(5000)", path)
	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	conn.SetMaxOpenConns(4)
	conn.SetMaxIdleConns(2)
	if err := conn.Ping(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("ping failed: %w", err)
	}
	d := &DB{conn: conn, path: path, schemaHealerStop: make(chan struct{})}
	// One synchronous warm pass so the common case (columns already exist
	// at boot) is already true by the time OpenDB returns.
	d.detectSchema()
	// Background healer for the race case (a column's ALTER TABLE was
	// still in flight when the warm pass above ran) -- see
	// healSchemaFlags's doc comment for why this runs independently
	// rather than reprobing from inside hasX().
	go d.healSchemaFlags()
	return d, nil
}

// healSchemaFlags re-probes any still-false optional-column flag on a
// low-frequency ticker until every flag is true, then exits. Runs on its
// own goroutine, decoupled from every request code path -- unlike an
// eager reprobe-on-read inside hasX(), it never nests inside another
// caller's already-open *sql.Rows cursor, so it cannot self-deadlock a
// single-connection pool. Closes over db.detectSchema, which already
// calls schemaFlag.forceTrue() for whatever it finds.
func (db *DB) healSchemaFlags() {
	flags := []*schemaFlag{
		&db.isV3Flag, &db.hasResolvedPathFlag, &db.hasObsRawHexFlag, &db.hasScopeNameFlag,
		&db.hasDefaultScopeFlag, &db.hasConfiguredScopeFlag, &db.hasDefaultScopeConfirmedAtFlag,
		&db.hasMultibyteSupColsFlag, &db.hasLastSeenFlag, &db.hasRouteMaskFlag,
		&db.hasClientDeclaredRegionsFlag, &db.hasProposalApprovedByFlag, &db.hasObserverMetricsFlag,
		&db.hasNeighborsTotalFlag, &db.hasObserverRoleFlag, &db.hasGatewayFlag,
		&db.hasGatewayTelemetryFlag, &db.hasGatewayCliFlag, &db.hasGatewayUpdateFlag, &db.hasGatewaySeenFlag,
		&db.hasGatewayGrantsFlag, &db.hasGatewaySharedFlag,
	}
	allTrue := func() bool {
		for _, f := range flags {
			if !f.v.Load() {
				return false
			}
		}
		return true
	}
	if allTrue() {
		return
	}
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-db.schemaHealerStop:
			return
		case <-ticker.C:
			db.detectSchema()
			if allTrue() {
				return
			}
		}
	}
}

func (db *DB) Close() error {
	if db.schemaHealerStop != nil {
		close(db.schemaHealerStop)
	}
	// No WAL checkpoint: the connection is mode=ro (#1283), and a read-only
	// handle cannot checkpoint. With busy_timeout it would first wait up to
	// 5 s for an in-flight ingestor write transaction, then fail (#583).
	// Checkpointing is the ingestor's job.
	err := db.conn.Close()
	log.Println("[db] closed")
	return err
}

// detectSchema checks if the observations table uses v3 schema (observer_idx).
func (db *DB) detectSchema() {
	if db.schemaProbeHook != nil {
		if err := db.schemaProbeHook(); err != nil {
			return
		}
	}
	// Probed first and closed at once: the PRAGMA passes below can return
	// early, and these are independent of them. One query and one Scan
	// destination for every probe here, so the healer's tick costs no extra
	// round trip or allocation for any of them
	// (TestDetectSchemaApprovedByAddsNoQueryToHealerTick):
	// client_declared_regions (#126), channel_proposals.approved_by (#616;
	// added by the ingestor, absent together with the whole table on an older
	// database — a missing table is an empty pragma_table_info, not an
	// error), the observer_metrics table (#1196),
	// observers.last_neighbors_total (#633), observers.role_seen_at (#1247),
	// and the gateway's six steps: the downlink schema, background
	// telemetry, the CLI column, the update migration, the time of the
	// last downlink status (companion Scouts), the Scouts' grants and
	// others' share of a Scout.
	const (
		probeDeclaredRegions = 1 << iota
		probeApprovedBy
		probeObserverMetrics
		probeNeighborsTotal
		probeObserverRole
		probeGateway
		probeGatewayTelemetry
		probeGatewayCli
		probeGatewayUpdate
		probeGatewaySeen
		probeGatewayGrants
		probeGatewayShared
	)
	var found int
	if db.conn.QueryRow(`SELECT
		  EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'client_declared_regions')
		+ EXISTS(SELECT 1 FROM pragma_table_info('channel_proposals') WHERE name = 'approved_by') * 2
		+ EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observer_metrics') * 4
		+ EXISTS(SELECT 1 FROM pragma_table_info('observers') WHERE name = 'last_neighbors_total') * 8
		+ EXISTS(SELECT 1 FROM pragma_table_info('observers') WHERE name = 'role_seen_at') * 16
		+ (EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_log')
			AND EXISTS(SELECT 1 FROM pragma_table_info('observers') WHERE name = 'downlink_source')) * 32
		+ ((SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'
			AND name IN ('gateway_telemetry_key', 'gateway_telemetry_nodes', 'gateway_telemetry_series',
				'gateway_telemetry_readings', 'gateway_telemetry_daily', 'gateway_telemetry_hidden',
				'gateway_telemetry_floods', 'gateway_telemetry_neighbours')) = 8
			AND EXISTS(SELECT 1 FROM pragma_table_info('gateway_telemetry_nodes') WHERE name = 'own_hops')) * 64
		+ EXISTS(SELECT 1 FROM pragma_table_info('observers') WHERE name = 'downlink_cli') * 128
		+ (EXISTS(SELECT 1 FROM pragma_table_info('observers') WHERE name = 'downlink_update')
			AND EXISTS(SELECT 1 FROM pragma_table_info('gateway_log') WHERE name = 'started_at')
			AND EXISTS(SELECT 1 FROM pragma_table_info('gateway_log') WHERE name = 'outcome')
			AND EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_gateway_log_update')) * 256
		+ EXISTS(SELECT 1 FROM pragma_table_info('observers') WHERE name = 'downlink_seen_at') * 512
		+ EXISTS(SELECT 1 FROM pragma_table_info('gateway_scout_grants') WHERE name = 'approved_at') * 1024
		+ (EXISTS(SELECT 1 FROM pragma_table_info('gateway_scout_settings') WHERE name = 'shared_per_hour')
			AND EXISTS(SELECT 1 FROM pragma_table_info('gateway_log') WHERE name = 'shared')
			AND EXISTS(SELECT 1 FROM pragma_table_info('gateway_telemetry_floods') WHERE name = 'shared')) * 2048`).Scan(&found) == nil {
		if found&probeDeclaredRegions != 0 {
			db.hasClientDeclaredRegionsFlag.forceTrue()
		}
		if found&probeApprovedBy != 0 {
			db.hasProposalApprovedByFlag.forceTrue()
		}
		if found&probeObserverMetrics != 0 {
			db.hasObserverMetricsFlag.forceTrue()
		}
		if found&probeNeighborsTotal != 0 {
			db.hasNeighborsTotalFlag.forceTrue()
		}
		if found&probeObserverRole != 0 {
			db.hasObserverRoleFlag.forceTrue()
		}
		// The ingestor adds the observer columns first (downlink_source
		// last), then the log table, so both mean the whole migration is in.
		if found&probeGateway != 0 {
			db.hasGatewayFlag.forceTrue()
		}
		// Background telemetry: all eight of its tables (the ingestor creates
		// gateway_telemetry_neighbours last), and the nodes' own_hops
		// column, the last it adds (read last; before it
		// switched_from_hop, path_ok and
		// last_ok_observer).
		// The readings are the
		// series, readings and daily tables; the table from
		// before, gateway_telemetry, is not looked for.
		if found&probeGatewayTelemetry != 0 {
			db.hasGatewayTelemetryFlag.forceTrue()
		}
		// Phase 2: whether an observer's slot passes CLI replies.
		if found&probeGatewayCli != 0 {
			db.hasGatewayCliFlag.forceTrue()
		}
		// Updates through MeshView: a Scout's update (§6), the update
		// rows' start time and outcome, and their partial index.
		if found&probeGatewayUpdate != 0 {
			db.hasGatewayUpdateFlag.forceTrue()
		}
		// Companion Scouts: the time of the last downlink status, kept
		// after the state is cleared.
		if found&probeGatewaySeen != 0 {
			db.hasGatewaySeenFlag.forceTrue()
		}
		// The Scouts' grants: the table, made whole in one statement.
		if found&probeGatewayGrants != 0 {
			db.hasGatewayGrantsFlag.forceTrue()
		}
		// Others' share of a Scout: the settings table (made last) and
		// the two shared marks.
		if found&probeGatewayShared != 0 {
			db.hasGatewaySharedFlag.forceTrue()
		}
	}

	rows, err := db.conn.Query("PRAGMA table_info(observations)")
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var colName string
		var colType sql.NullString
		var notNull, pk int
		var dflt sql.NullString
		if rows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk) == nil {
			if colName == "observer_idx" {
				db.isV3Flag.forceTrue()
			}
			if colName == "resolved_path" {
				db.hasResolvedPathFlag.forceTrue()
			}
			if colName == "raw_hex" {
				db.hasObsRawHexFlag.forceTrue()
			}
		}
	}

	txRows, err := db.conn.Query("PRAGMA table_info(transmissions)")
	if err != nil {
		return
	}
	defer txRows.Close()
	for txRows.Next() {
		var cid int
		var colName string
		var colType sql.NullString
		var notNull, pk int
		var dflt sql.NullString
		if txRows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk) == nil {
			if colName == "scope_name" {
				db.hasScopeNameFlag.forceTrue()
			}
			if colName == "last_seen" {
				db.hasLastSeenFlag.forceTrue()
			}
			if colName == "route_mask" {
				db.hasRouteMaskFlag.forceTrue()
			}
		}
	}

	nodeRows, err := db.conn.Query("PRAGMA table_info(nodes)")
	if err != nil {
		return
	}
	defer nodeRows.Close()
	for nodeRows.Next() {
		var cid int
		var colName string
		var colType sql.NullString
		var notNull, pk int
		var dflt sql.NullString
		if nodeRows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk) == nil {
			switch colName {
			case "default_scope":
				db.hasDefaultScopeFlag.forceTrue()
			case "configured_scope":
				db.hasConfiguredScopeFlag.forceTrue()
			case "default_scope_confirmed_at":
				db.hasDefaultScopeConfirmedAtFlag.forceTrue()
			case "multibyte_sup":
				db.hasMultibyteSupColsFlag.forceTrue()
			}
		}
	}
}

// nodeSelectCols returns the SELECT column list for nodes queries.
// When hasDefaultScope is true, default_scope is appended as the last column.
func (db *DB) nodeSelectCols() string {
	cols := "public_key, name, role, lat, lon, last_seen, first_seen, advert_count, battery_mv, temperature_c, foreign_advert"
	if db.hasDefaultScope() {
		cols += ", default_scope"
	}
	// #1865: confirmed scopes appended after default_scope; scan order must match.
	if db.hasConfiguredScope() {
		cols += ", configured_scope, configured_scope_at"
	}
	// #1865 follow-up: non-NULL means default_scope was last set from the
	// firmware's self-reported self.default_scope, not packet inference.
	if db.hasDefaultScopeConfirmedAt() {
		cols += ", default_scope_confirmed_at"
	}
	return cols
}

// observationEpochSQL normalizes observations aliased as o. Keep the v3
// timestamp column bare so its index can serve time-window predicates.
func (db *DB) observationEpochSQL() string {
	return observationEpochSQLForSchema(db.isV3())
}

// Some multi-stage reads must keep their initially chosen schema even if
// the asynchronous schema healer promotes the sticky flag during a query.
func observationEpochSQLForSchema(v3 bool) string {
	if v3 {
		return "o.timestamp"
	}
	return "CASE WHEN typeof(o.timestamp) = 'integer' THEN o.timestamp ELSE CAST(strftime('%s', o.timestamp) AS INTEGER) END"
}

// headerObservationOrderSQL orders a transmission's observations as
// outranksHeader does in memory, best header first: the longer path, then
// the lower observation id (#1653). Path length is compared as text: all
// hops of one packet have the hash size its path_len byte sets
// (Packet::getPathHashSize in the firmware), so within a transmission a
// longer path is a longer string. "[]" counts as no path, as NULL does
// (pathLen gives 0 for both). path_json appears only inside the COALESCE
// that idx_observations_dedup indexes, so the subquery keeps reading that
// covering index.
const headerObservationOrderSQL = `ORDER BY CASE COALESCE(path_json, '') WHEN '[]' THEN 0 ELSE length(COALESCE(path_json, '')) END DESC, id ASC`

// transmissionBaseSQL returns the SELECT columns and JOIN clause for transmission-centric queries.
func (db *DB) transmissionBaseSQL() (selectCols, observerJoin string) {
	if db.isV3() {
		selectCols = `t.id, t.raw_hex, t.hash, t.first_seen, t.route_type, t.payload_type, t.decoded_json,
			COALESCE((SELECT COUNT(*) FROM observations WHERE transmission_id = t.id), 0) AS observation_count,
			obs.id AS observer_id, obs.name AS observer_name, COALESCE(obs.iata, '') AS observer_iata,
			o.snr, o.rssi, o.path_json, o.direction`
		observerJoin = `LEFT JOIN observations o ON o.id = (
				SELECT id FROM observations WHERE transmission_id = t.id
				` + headerObservationOrderSQL + ` LIMIT 1
			)
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx`
	} else {
		selectCols = `t.id, t.raw_hex, t.hash, t.first_seen, t.route_type, t.payload_type, t.decoded_json,
			COALESCE((SELECT COUNT(*) FROM observations WHERE transmission_id = t.id), 0) AS observation_count,
			o.observer_id, o.observer_name, COALESCE(obs2.iata, '') AS observer_iata,
			o.snr, o.rssi, o.path_json, o.direction`
		observerJoin = `LEFT JOIN observations o ON o.id = (
				SELECT id FROM observations WHERE transmission_id = t.id
				` + headerObservationOrderSQL + ` LIMIT 1
			)
			LEFT JOIN observers obs2 ON obs2.id = o.observer_id`
	}
	if db.hasScopeName() {
		selectCols += `, t.scope_name`
	}
	return
}

// scanTransmissionRow scans a row from the transmission-centric query.
// Returns a map matching the Node.js packet-store transmission shape.
func (db *DB) scanTransmissionRow(rows *sql.Rows, support *regionutil.ScopeSupport) map[string]interface{} {
	var id, observationCount int
	var rawHex, hash, firstSeen, decodedJSON, observerID, observerName, observerIATA, pathJSON, direction sql.NullString
	var routeType, payloadType sql.NullInt64
	var snr, rssi sql.NullFloat64
	var scopeName sql.NullString

	scanArgs := []interface{}{&id, &rawHex, &hash, &firstSeen, &routeType, &payloadType, &decodedJSON,
		&observationCount, &observerID, &observerName, &observerIATA, &snr, &rssi, &pathJSON, &direction}
	if db.hasScopeName() {
		scanArgs = append(scanArgs, &scopeName)
	}
	if err := rows.Scan(scanArgs...); err != nil {
		return nil
	}

	m := map[string]interface{}{
		"id":                id,
		"raw_hex":           nullStr(rawHex),
		"hash":              nullStr(hash),
		"first_seen":        nullStr(firstSeen),
		"timestamp":         nullStr(firstSeen),
		"route_type":        nullInt(routeType),
		"payload_type":      nullInt(payloadType),
		"decoded_json":      nullStr(decodedJSON),
		"observation_count": observationCount,
		"observer_id":       nullStr(observerID),
		"observer_name":     nullStr(observerName),
		"observer_iata":     nullStr(observerIATA),
		"snr":               floatPtrOrNil(obsSNR(snr, rssi, direction.String)),
		"rssi":              floatPtrOrNil(obsRSSI(rssi, direction.String)),
		"path_json":         nullStr(pathJSON),
		"direction":         nullStr(direction),
	}
	if db.hasScopeName() {
		m["scope_name"] = scopeNameValue(support, scopeName)
	}
	return m
}

// Node represents a row from the nodes table.
type Node struct {
	PublicKey    string   `json:"public_key"`
	Name         *string  `json:"name"`
	Role         *string  `json:"role"`
	Lat          *float64 `json:"lat"`
	Lon          *float64 `json:"lon"`
	LastSeen     *string  `json:"last_seen"`
	FirstSeen    *string  `json:"first_seen"`
	AdvertCount  int      `json:"advert_count"`
	BatteryMv    *int     `json:"battery_mv"`
	TemperatureC *float64 `json:"temperature_c"`
}

// Observer represents a row from the observers table.
type Observer struct {
	ID            string   `json:"id"`
	Name          *string  `json:"name"`
	IATA          *string  `json:"iata"`
	LastSeen      *string  `json:"last_seen"`
	FirstSeen     *string  `json:"first_seen"`
	PacketCount   int      `json:"packet_count"`
	Model         *string  `json:"model"`
	Firmware      *string  `json:"firmware"`
	ClientVersion *string  `json:"client_version"`
	Radio         *string  `json:"radio"`
	BatteryMv     *int     `json:"battery_mv"`
	UptimeSecs    *int64   `json:"uptime_secs"`
	NoiseFloor    *float64 `json:"noise_floor"`
	LastPacketAt  *string  `json:"last_packet_at"`
	// #1865 follow-up: timestamp of the observer's most recent /neighbors
	// MQTT report (opt-in firmware feature). Written by the ingestor's
	// TouchObserverNeighborsReport; nil means the observer has never sent
	// one (may be legacy firmware, non-PSRAM hardware, or feature disabled
	// — the UI must not present this as a fault, per cwichura's request).
	LastNeighborsReportAt *string `json:"last_neighbors_report_at"`
	// Issue #1478: per-observer naive-clock skew tracking.
	// Written by the ingestor in cmd/ingestor/db.go RecordNaiveSkew whenever
	// resolveRxTime clamps a naive envelope timestamp >15 min off UTC. The
	// server reads these as-is; the handler derives the bool `clock_naive`
	// from clock_last_naive_at being within the last 24h.
	ClockSkewSeconds  *int64  `json:"clock_skew_seconds"`
	ClockSkewCount24h int     `json:"clock_skew_count_24h"`
	ClockLastNaiveAt  *string `json:"clock_last_naive_at"`
	// Issue #1290: firmware 1.16 `repeat: on|off` flag persisted by the
	// ingestor. true = relay-capable, false = listener-only, nil =
	// unknown (legacy observer that never sent the field — drives the
	// tri-state UI badge so legacy rows don't masquerade as confirmed
	// repeaters). The ingestor sets can_relay_seen=1 only when it has
	// an explicit value; the read layer returns nil when seen=0.
	CanRelay *bool `json:"can_relay,omitempty"`
	// #1247: the device's own status `role` as stored (nil: none or
	// cleared) and whether it ever sent the key (role_seen_at non-NULL).
	// Raw inputs to resolveObserverRole, never served as they are.
	ReportedRole *string `json:"-"`
	RoleReported bool    `json:"-"`
}

// Transmission represents a row from the transmissions table.
type Transmission struct {
	ID             int     `json:"id"`
	RawHex         *string `json:"raw_hex"`
	Hash           string  `json:"hash"`
	FirstSeen      string  `json:"first_seen"`
	RouteType      *int    `json:"route_type"`
	PayloadType    *int    `json:"payload_type"`
	PayloadVersion *int    `json:"payload_version"`
	DecodedJSON    *string `json:"decoded_json"`
	CreatedAt      *string `json:"created_at"`
}

// Observation (observation-level data).
type Observation struct {
	ID           int      `json:"id"`
	RawHex       *string  `json:"raw_hex"`
	Timestamp    *string  `json:"timestamp"`
	ObserverID   *string  `json:"observer_id"`
	ObserverName *string  `json:"observer_name"`
	Direction    *string  `json:"direction"`
	SNR          *float64 `json:"snr"`
	RSSI         *float64 `json:"rssi"`
	Score        *int     `json:"score"`
	Hash         *string  `json:"hash"`
	RouteType    *int     `json:"route_type"`
	PayloadType  *int     `json:"payload_type"`
	PayloadVer   *int     `json:"payload_version"`
	PathJSON     *string  `json:"path_json"`
	DecodedJSON  *string  `json:"decoded_json"`
	CreatedAt    *string  `json:"created_at"`
}

// Stats holds system statistics.
type Stats struct {
	TotalPackets       int `json:"totalPackets"`
	TotalTransmissions int `json:"totalTransmissions"`
	TotalObservations  int `json:"totalObservations"`
	TotalNodes         int `json:"totalNodes"`
	TotalNodesAllTime  int `json:"totalNodesAllTime"`
	TotalObservers     int `json:"totalObservers"`
	PacketsLastHour    int `json:"packetsLastHour"`
	PacketsLast24h     int `json:"packetsLast24h"`
}

// GetStats returns aggregate counts (matches Node.js db.getStats shape).
func (db *DB) GetStats() (*Stats, error) {
	s := &Stats{}
	err := db.conn.QueryRow("SELECT COUNT(*) FROM transmissions").Scan(&s.TotalTransmissions)
	if err != nil {
		return nil, err
	}
	s.TotalPackets = s.TotalTransmissions

	db.conn.QueryRow("SELECT COUNT(*) FROM observations").Scan(&s.TotalObservations)
	// Node.js uses 7-day active nodes for totalNodes
	sevenDaysAgo := time.Now().Add(-7 * 24 * time.Hour).Format(time.RFC3339)
	db.conn.QueryRow("SELECT COUNT(*) FROM nodes WHERE last_seen > ?", sevenDaysAgo).Scan(&s.TotalNodes)
	db.conn.QueryRow("SELECT COUNT(*) FROM nodes").Scan(&s.TotalNodesAllTime)
	db.conn.QueryRow("SELECT COUNT(*) FROM observers WHERE inactive IS NULL OR inactive = 0").Scan(&s.TotalObservers)

	oneHourAgo := time.Now().Add(-1 * time.Hour).Unix()
	db.conn.QueryRow("SELECT COUNT(*) FROM observations WHERE timestamp > ?", oneHourAgo).Scan(&s.PacketsLastHour)

	oneDayAgo := time.Now().Add(-24 * time.Hour).Unix()
	db.conn.QueryRow("SELECT COUNT(*) FROM observations WHERE timestamp > ?", oneDayAgo).Scan(&s.PacketsLast24h)

	return s, nil
}

// GetDBSizeStats returns SQLite file sizes and row counts (matching Node.js /api/perf sqlite shape).
func (db *DB) GetDBSizeStats() map[string]interface{} {
	// Retain the legacy shape while sharing the read-only measurement path.
	stats := db.GetDBSizeStatsTyped()
	return map[string]interface{}{
		"dbSizeMB":   stats.DbSizeMB,
		"walSizeMB":  stats.WalSizeMB,
		"freelistMB": stats.FreelistMB,
		"walPages":   nil,
		"rows": map[string]int{
			"transmissions": stats.Rows.Transmissions,
			"observations":  stats.Rows.Observations,
			"nodes":         stats.Rows.Nodes,
			"observers":     stats.Rows.Observers,
		},
	}
}

// GetDBSizeStatsTyped returns SQLite file sizes and row counts as a typed struct.
func (db *DB) GetDBSizeStatsTyped() SqliteStats {
	result := SqliteStats{}

	if db.path != "" && db.path != ":memory:" {
		if info, err := os.Stat(db.path); err == nil {
			result.DbSizeMB = math.Round(float64(info.Size())/1048576*10) / 10
		}
	}

	if db.path != "" && db.path != ":memory:" {
		if info, err := os.Stat(db.path + "-wal"); err == nil {
			result.WalSizeMB = math.Round(float64(info.Size())/1048576*10) / 10
		}
	}

	var pageSize, freelistCount int64
	db.conn.QueryRow("PRAGMA page_size").Scan(&pageSize)
	db.conn.QueryRow("PRAGMA freelist_count").Scan(&freelistCount)
	result.FreelistMB = math.Round(float64(pageSize*freelistCount)/1048576*10) / 10

	// A checkpoint, even PASSIVE, is writer maintenance and not a diagnostic
	// read (#1374). The read-only server cannot measure checkpoint counters;
	// leave WalPages nil rather than attempting a write or inventing zeros.

	rows := &SqliteRowCounts{}
	for _, table := range []string{"transmissions", "observations", "nodes", "observers"} {
		var count int
		db.conn.QueryRow("SELECT COUNT(*) FROM " + table).Scan(&count)
		switch table {
		case "transmissions":
			rows.Transmissions = count
		case "observations":
			rows.Observations = count
		case "nodes":
			rows.Nodes = count
		case "observers":
			rows.Observers = count
		}
	}
	result.Rows = rows

	return result
}

// GetRoleCounts returns count per role (7-day active, matching Node.js /api/stats).
func (db *DB) GetRoleCounts() map[string]int {
	sevenDaysAgo := time.Now().Add(-7 * 24 * time.Hour).Format(time.RFC3339)
	counts := map[string]int{}
	for _, role := range []string{"repeater", "room", "companion", "sensor"} {
		var c int
		db.conn.QueryRow("SELECT COUNT(*) FROM nodes WHERE role = ? AND last_seen > ?", role, sevenDaysAgo).Scan(&c)
		counts[role+"s"] = c
	}
	return counts
}

// GetAllRoleCounts returns count per role (all nodes, no time filter — matching Node.js /api/nodes).
func (db *DB) GetAllRoleCounts() map[string]int {
	counts := map[string]int{}
	for _, role := range []string{"repeater", "room", "companion", "sensor"} {
		var c int
		db.conn.QueryRow("SELECT COUNT(*) FROM nodes WHERE role = ?", role).Scan(&c)
		counts[role+"s"] = c
	}
	return counts
}

// PacketQuery holds filter params for packet listing.
type PacketQuery struct {
	Limit              int
	Offset             int
	Type               *int
	ExcludeTypes       packetTypeExclusions
	Route              *int
	Observer           string
	Hash               string
	Since              string
	Until              string
	Region             string
	Area               string // area key; filters by transmitting node's GPS position
	Node               string
	Channel            string // channel_hash filter (#812). Plain names like "#test"/"public" or "enc_<HEX>" for encrypted
	Order              string // ASC or DESC
	ExpandObservations bool   // when true, include observation sub-maps in txToMap output
	// MaxObservations caps the observations in one expanded answer (#1502):
	// the page ends before the packet that would pass it, but always holds
	// at least one packet. 0 = no cap. Ignored without ExpandObservations.
	MaxObservations int
	// AfterID keeps only transmissions with an id above it (#1502): a
	// keyset cursor that eviction of the oldest packets cannot move, unlike
	// Offset. Applied before Offset, Limit and Total. 0 = no cursor.
	AfterID int

	// AreaNodes is Area resolved to its member pubkeys (resolveAreaNodes /
	// areaMemberSet) — the DB layer has no config.Areas. nil applies no area
	// filter, exactly like the in-memory path's nil set for an unknown or
	// empty area (#569).
	AreaNodes map[string]bool

	// HiddenSenders are the lower-case keys of hidden identities (#1023):
	// their ADVERT and ANON_REQ rows are left out (hiddenSQLClause).
	HiddenSenders []string

	// dagiSnap is the #740 DAGI membership the handler read when Area
	// carries a DAGI selection (nodeScopeKey), so the store filters with
	// the state the response's hidden count came from.
	dagiSnap *dagiMembershipSnapshot
}

// PacketResult wraps paginated packet list.
type PacketResult struct {
	Packets []map[string]interface{} `json:"packets"`
	Total   int                      `json:"total"`
	Limit   int                      `json:"limit"`
	Offset  int                      `json:"offset"`
	// Dagi is set when a DAGI filter applied (#740).
	Dagi *DagiFilterInfo `json:"dagi,omitempty"`
	// Truncated says MaxObservations ended the page before the packet limit;
	// NextOffset is where the next page starts (#1502). Both are absent from
	// an answer that was not cut.
	Truncated  bool `json:"truncated,omitempty"`
	NextOffset int  `json:"nextOffset,omitempty"`
	// Partial says packets in the query's window are no longer in memory
	// and SQLite could not be read (#1533), or was not asked because its
	// node= filter is narrower than memory's (#1653), so the answer may
	// leave some out. Absent from a complete answer.
	Partial bool `json:"partial,omitempty"`
}

// QueryPackets returns paginated, filtered packets as transmissions (matching Node.js shape).
func (db *DB) QueryPackets(q PacketQuery) (*PacketResult, error) {
	return db.QueryPacketsContext(context.Background(), q)
}

// QueryPacketsContext is QueryPackets under ctx: when ctx ends, the running
// statement is interrupted and ctx's error returned (#1697).
func (db *DB) QueryPacketsContext(ctx context.Context, q PacketQuery) (*PacketResult, error) {
	support := db.packetScopeSupport(ctx)
	if q.Limit <= 0 {
		q.Limit = 50
	}
	if q.Order == "" {
		q.Order = "DESC"
	}

	where, args := db.buildTransmissionWhere(q)
	if q.AfterID > 0 {
		where = append(where, "t.id > ?") // #1502 keyset cursor
		args = append(args, q.AfterID)
	}
	w := ""
	if len(where) > 0 {
		w = "WHERE " + strings.Join(where, " AND ")
	}

	// Count transmissions (not observations)
	var total int
	if err := db.conn.QueryRowContext(ctx, fmt.Sprintf("SELECT COUNT(*) FROM transmissions t %s", w), args...).Scan(&total); err != nil {
		return nil, err
	}

	// #1345: order by ingest id, NOT first_seen. PR #1233 made first_seen=rxTime,
	// so buffered-then-uploaded observer packets with hours-old rxTime were
	// sorting to the top/middle and hiding fresh ingest. Ordering by id keeps
	// "latest activity" semantically equal to "what we ingested last" — which
	// is what the packets page is showing. The `since=` filter still uses
	// first_seen, preserving "received-by-radio since X" (#1692).
	selectCols, observerJoin := db.transmissionBaseSQL()
	querySQL := fmt.Sprintf("SELECT %s FROM transmissions t %s %s ORDER BY t.id %s LIMIT ? OFFSET ?",
		selectCols, observerJoin, w, q.Order)

	qArgs := make([]interface{}, len(args))
	copy(qArgs, args)
	qArgs = append(qArgs, q.Limit, q.Offset)

	rows, err := db.conn.QueryContext(ctx, querySQL, qArgs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	packets := make([]map[string]interface{}, 0)
	for rows.Next() {
		p := db.scanTransmissionRow(rows, support)
		if p != nil {
			packets = append(packets, p)
		}
	}
	if err := rows.Err(); err != nil { // interrupted mid-page: not a whole answer
		return nil, err
	}

	return &PacketResult{Packets: packets, Total: total}, nil
}

// QueryGroupedPackets groups by hash (transmissions) — queries transmissions table directly for performance.
func (db *DB) QueryGroupedPackets(q PacketQuery) (*PacketResult, error) {
	return db.QueryGroupedPacketsContext(context.Background(), q)
}

// QueryGroupedPacketsContext is QueryGroupedPackets under ctx, as
// QueryPacketsContext (#1697).
func (db *DB) QueryGroupedPacketsContext(ctx context.Context, q PacketQuery) (*PacketResult, error) {
	support := db.packetScopeSupport(ctx)
	if q.Limit <= 0 {
		q.Limit = 50
	}
	hops := hiddenKeysPredicate(q.HiddenSenders) // #1023 M2

	where, args := db.buildTransmissionWhere(q)
	w := ""
	if len(where) > 0 {
		w = "WHERE " + strings.Join(where, " AND ")
	}

	// Count total transmissions (fast — queries transmissions directly, not a VIEW)
	var total int
	if err := db.conn.QueryRowContext(ctx, fmt.Sprintf("SELECT COUNT(*) FROM transmissions t %s", w), args...).Scan(&total); err != nil {
		return nil, err
	}

	// Build grouped query using transmissions table with correlated subqueries.
	// #1189 R2: distinct_iatas is a NEW column — comma-separated DISTINCT IATA
	// codes across all observers of the transmission, with empty/NULL IATAs
	// excluded. Frontend needs this on the DEFAULT COLLAPSED VIEW (where
	// p._children is empty), so we compute it server-side.
	groupedScopeCol := ""
	if db.hasScopeName() {
		groupedScopeCol = ", t.scope_name"
	}
	// #165 — the displayed observation's resolved_path. Always one column
	// (NULL without the column), so the Scan below does not depend on it.
	groupedRPCol := "NULL"
	if db.hasResolvedPath() {
		groupedRPCol = "o.resolved_path"
	}
	// Ties of `latest` (rows heard in the same second) go by transmission id
	// DESC, as in the in-memory sort (PacketStore.QueryGroupedPackets), so
	// pages and reloads keep one order (#1578).
	// A transmission never heard has first_seen as its `latest`; strftime
	// puts it in the observations' form ("…:05.000Z", not "…:05Z"), as
	// latestSeenForm does in memory, so the two tie within a second.
	var querySQL string
	if db.isV3() {
		querySQL = fmt.Sprintf(`SELECT t.id, t.hash, t.first_seen, t.raw_hex, t.decoded_json, t.payload_type, t.route_type,
			COALESCE((SELECT COUNT(*) FROM observations oi WHERE oi.transmission_id = t.id), 0) AS count,
			COALESCE((SELECT COUNT(DISTINCT oi.observer_idx) FROM observations oi WHERE oi.transmission_id = t.id), 0) AS observer_count,
			COALESCE((SELECT MAX(strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ', oi.timestamp, 'unixepoch')) FROM observations oi WHERE oi.transmission_id = t.id), strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ', t.first_seen), t.first_seen) AS latest,
			obs.id AS observer_id, obs.name AS observer_name, COALESCE(obs.iata, '') AS observer_iata,
			o.snr, o.rssi, o.direction, o.path_json, `+groupedRPCol+`,
			COALESCE((SELECT GROUP_CONCAT(DISTINCT obi.iata) FROM observations oi JOIN observers obi ON obi.rowid = oi.observer_idx WHERE oi.transmission_id = t.id AND obi.iata IS NOT NULL AND obi.iata != ''), '') AS distinct_iatas`+groupedScopeCol+`
		FROM transmissions t
		LEFT JOIN observations o ON o.id = (
			SELECT id FROM observations WHERE transmission_id = t.id
			`+headerObservationOrderSQL+` LIMIT 1
		)
		LEFT JOIN observers obs ON obs.rowid = o.observer_idx
		%s ORDER BY latest DESC, t.id DESC LIMIT ? OFFSET ?`, w)
	} else {
		querySQL = fmt.Sprintf(`SELECT t.id, t.hash, t.first_seen, t.raw_hex, t.decoded_json, t.payload_type, t.route_type,
			COALESCE((SELECT COUNT(*) FROM observations oi WHERE oi.transmission_id = t.id), 0) AS count,
			COALESCE((SELECT COUNT(DISTINCT oi.observer_id) FROM observations oi WHERE oi.transmission_id = t.id), 0) AS observer_count,
			COALESCE((SELECT MAX(oi.timestamp) FROM observations oi WHERE oi.transmission_id = t.id), strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ', t.first_seen), t.first_seen) AS latest,
			o.observer_id, o.observer_name, COALESCE(obs2.iata, '') AS observer_iata,
			o.snr, o.rssi, o.direction, o.path_json, `+groupedRPCol+`,
			COALESCE((SELECT GROUP_CONCAT(DISTINCT obi.iata) FROM observations oi JOIN observers obi ON obi.id = oi.observer_id WHERE oi.transmission_id = t.id AND obi.iata IS NOT NULL AND obi.iata != ''), '') AS distinct_iatas`+groupedScopeCol+`
		FROM transmissions t
		LEFT JOIN observations o ON o.id = (
			SELECT id FROM observations WHERE transmission_id = t.id
			`+headerObservationOrderSQL+` LIMIT 1
		)
		LEFT JOIN observers obs2 ON obs2.id = o.observer_id
		%s ORDER BY latest DESC, t.id DESC LIMIT ? OFFSET ?`, w)
	}

	qArgs := make([]interface{}, len(args))
	copy(qArgs, args)
	qArgs = append(qArgs, q.Limit, q.Offset)

	rows, err := db.conn.QueryContext(ctx, querySQL, qArgs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	packets := make([]map[string]interface{}, 0)
	for rows.Next() {
		var hash, firstSeen, rawHex, decodedJSON, latest, observerID, observerName, observerIATA, direction, pathJSON, resolvedPath, distinctIatasCSV sql.NullString
		var payloadType, routeType sql.NullInt64
		var txID, count, observerCount int
		var snr, rssi sql.NullFloat64
		var scopeName sql.NullString

		scanArgs := []interface{}{&txID, &hash, &firstSeen, &rawHex, &decodedJSON, &payloadType, &routeType,
			&count, &observerCount, &latest,
			&observerID, &observerName, &observerIATA, &snr, &rssi, &direction, &pathJSON, &resolvedPath, &distinctIatasCSV}
		if db.hasScopeName() {
			scanArgs = append(scanArgs, &scopeName)
		}
		if err := rows.Scan(scanArgs...); err != nil {
			continue
		}

		row := map[string]interface{}{
			"id":                txID,
			"hash":              nullStr(hash),
			"first_seen":        nullStr(firstSeen),
			"count":             count,
			"observer_count":    observerCount,
			"observation_count": count,
			"latest":            nullStr(latest),
			"observer_id":       nullStr(observerID),
			"observer_name":     nullStr(observerName),
			"observer_iata":     nullStr(observerIATA),
			"distinct_iatas":    parseDistinctIatasCSV(nullStr(distinctIatasCSV)),
			"path_json":         nullStr(pathJSON),
			"payload_type":      nullInt(payloadType),
			"route_type":        nullInt(routeType),
			"raw_hex":           nullStr(rawHex),
			"decoded_json":      nullStr(decodedJSON),
			"snr":               floatPtrOrNil(obsSNR(snr, rssi, direction.String)),
			"rssi":              floatPtrOrNil(obsRSSI(rssi, direction.String)),
			"scope_name":        scopeNameValue(support, scopeName),
		}
		// #165 — the displayed observation's resolved_path, as the in-memory
		// store sends it (groupedPageWithRP).
		// #1023 M2: a hidden identity's hop is served as null.
		if resolvedPath.Valid {
			if rp := resolvedPathRaw(resolvedPath.String); rp != nil {
				row["resolved_path"] = hops.redactRaw(rp)
			}
		}
		packets = append(packets, row)
	}
	if err := rows.Err(); err != nil { // interrupted mid-page: not a whole answer
		return nil, err
	}

	return &PacketResult{Packets: packets, Total: total}, nil
}

// parseDistinctIatasCSV turns SQLite GROUP_CONCAT output ("SJC,SFO,OAK") into
// a sorted, deduped []string. Returns an empty (non-nil) slice when the input
// is empty/nil so JSON serialization stays consistent (`[]` not `null`).
func parseDistinctIatasCSV(v interface{}) []string {
	s, ok := v.(string)
	if !ok || s == "" {
		return []string{}
	}
	parts := strings.Split(s, ",")
	seen := make(map[string]bool, len(parts))
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		code := strings.TrimSpace(p)
		if code == "" || seen[code] {
			continue
		}
		seen[code] = true
		out = append(out, code)
	}
	sort.Strings(out)
	return out
}

func (db *DB) buildPacketWhere(q PacketQuery) ([]string, []interface{}) {
	var where []string
	var args []interface{}
	where, args = q.ExcludeTypes.appendSQL(where, args, "payload_type")

	if q.Type != nil {
		where = append(where, "payload_type = ?")
		args = append(args, *q.Type)
	}
	if q.Route != nil {
		where = append(where, "route_type = ?")
		args = append(args, *q.Route)
	}
	if q.Observer != "" {
		where = append(where, "observer_id = ?")
		args = append(args, q.Observer)
	}
	if q.Hash != "" {
		where = append(where, "hash = ?")
		args = append(args, strings.ToLower(q.Hash))
	}
	if q.Since != "" {
		where = append(where, "timestamp > ?")
		args = append(args, q.Since)
	}
	if q.Until != "" {
		where = append(where, "timestamp < ?")
		args = append(args, q.Until)
	}
	if codes := normalizeRegionCodes(q.Region); len(codes) > 0 {
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(codes)), ",")
		where = append(where, "observer_id IN (SELECT id FROM observers WHERE UPPER(TRIM(iata)) IN ("+placeholders+"))")
		for _, code := range codes {
			args = append(args, code)
		}
	}
	if q.Node != "" {
		pk := db.resolveNodePubkey(q.Node)
		// #1143: exact-match on the dedicated from_pubkey column instead of
		// LIKE-on-JSON substring (adversarial spoof + same-name false positives).
		where = append(where, "from_pubkey = ?")
		args = append(args, pk)
	}
	return where, args
}

// buildTransmissionWhere builds WHERE clauses for transmission-centric queries.
// Uses t. prefix for transmission columns and EXISTS subqueries for observation filters.
func (db *DB) buildTransmissionWhere(q PacketQuery) ([]string, []interface{}) {
	var where []string
	var args []interface{}
	where, args = q.ExcludeTypes.appendSQL(where, args, "t.payload_type")

	if q.Type != nil {
		where = append(where, "t.payload_type = ?")
		args = append(args, *q.Type)
	}
	if q.Route != nil {
		where = append(where, "t.route_type = ?")
		args = append(args, *q.Route)
	}
	if q.Hash != "" {
		where = append(where, "t.hash = ?")
		args = append(args, strings.ToLower(q.Hash))
	}
	// #1692: since/until select a packet by its first time heard, with the
	// string compare the in-memory filter uses (filterPacketsPrepared), so
	// both sources give the same packets on the borders. A packet first
	// heard before the window and heard again inside it is not in the
	// window. evictedMayMatchLocked's edge relies on this rule.
	if q.Since != "" {
		where = append(where, "t.first_seen > ?")
		args = append(args, q.Since)
	}
	if q.Until != "" {
		where = append(where, "t.first_seen < ?")
		args = append(args, q.Until)
	}
	if q.Node != "" {
		clause, nodeArgs := db.nodePacketClause(db.resolveNodePubkey(q.Node))
		where = append(where, clause)
		args = append(args, nodeArgs...)
	}
	if q.Channel != "" {
		// channel_hash column is indexed for payload_type = 5; filter is exact match.
		where = append(where, "t.channel_hash = ?")
		args = append(args, q.Channel)
	}
	if q.Observer != "" {
		ids := strings.Split(q.Observer, ",")
		placeholders := strings.Repeat("?,", len(ids))
		placeholders = placeholders[:len(placeholders)-1]
		if db.isV3() {
			where = append(where, "EXISTS (SELECT 1 FROM observations oi JOIN observers obi ON obi.rowid = oi.observer_idx WHERE oi.transmission_id = t.id AND obi.id IN ("+placeholders+"))")
		} else {
			where = append(where, "EXISTS (SELECT 1 FROM observations oi WHERE oi.transmission_id = t.id AND oi.observer_id IN ("+placeholders+"))")
		}
		for _, id := range ids {
			args = append(args, strings.TrimSpace(id))
		}
	}
	if codes := normalizeRegionCodes(q.Region); len(codes) > 0 {
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(codes)), ",")
		if db.isV3() {
			where = append(where, "EXISTS (SELECT 1 FROM observations oi JOIN observers obi ON obi.rowid = oi.observer_idx WHERE oi.transmission_id = t.id AND UPPER(TRIM(obi.iata)) IN ("+placeholders+"))")
		} else {
			where = append(where, "EXISTS (SELECT 1 FROM observations oi JOIN observers obi ON obi.id = oi.observer_id WHERE oi.transmission_id = t.id AND UPPER(TRIM(obi.iata)) IN ("+placeholders+"))")
		}
		for _, code := range codes {
			args = append(args, code)
		}
	}
	if q.AreaNodes != nil {
		// An empty set (a DAGI code nobody is in, #740) matches nothing;
		// area itself resolves to nil or a non-empty set (areaMemberSet).
		// #569: same originator contract as filterPacketsPrepared — the
		// decoded ADVERT pubkey, which the ingestor copies into the indexed
		// from_pubkey column (#1143). One bound JSON array regardless of the
		// member count; the plan probes idx_transmissions_from_pubkey once
		// per member instead of parsing decoded_json per row.
		where = append(where, "t.from_pubkey IN (SELECT value FROM json_each(?))")
		args = append(args, areaMembersJSON(q.AreaNodes))
	}
	if len(q.HiddenSenders) > 0 {
		where = append(where, hiddenSQLClause)
		args = append(args, hiddenKeysJSON(q.HiddenSenders))
	}
	return where, args
}

// nodePacketClause selects the transmissions the store's byNode index lists
// under pk (#1672), so a node filter answers the same from SQLite as from
// memory:
//   - sent: the indexed from_pubkey, which the ingestor fills from the
//     decoded pubKey (#1143);
//   - addressed: the full sender key an ANON_REQ (payload type 7) carries as
//     srcPubKey, the only key field besides pubKey that the decoder writes;
//   - relayed: a hop of any observation's resolved_path. The ingestor writes
//     null for a hop it could not resolve (#1560), so an ambiguous prefix
//     lists no node here either. The exact quoted key is matched, never a
//     prefix of it. pk may be the raw query value: only hex goes into the
//     needle, because a value with a quote in it could match a hop of a
//     hidden node that the caller's check of the value did not see.
//
// json_valid guards json_extract against a malformed row, as hiddenSQLClause
// does. An observation written before the ingestor persisted resolved_path
// (NULL column) is not matched as a relay: memory resolves its path_json on
// unique prefixes at load, which SQL cannot repeat.
func (db *DB) nodePacketClause(pk string) (string, []interface{}) {
	parts := []string{
		"t.from_pubkey = ?",
		"(t.payload_type = 7 AND CASE WHEN json_valid(t.decoded_json) THEN json_extract(t.decoded_json, '$.srcPubKey') END = ?)",
	}
	args := []interface{}{pk, pk}
	if db.hasResolvedPath() && isHexLower(pk) {
		parts = append(parts, `EXISTS (SELECT 1 FROM observations o WHERE o.transmission_id = t.id AND instr(o.resolved_path, ?) > 0)`)
		args = append(args, `"`+pk+`"`)
	}
	return "(" + strings.Join(parts, " OR ") + ")", args
}

// areaMembersJSON encodes an area member set as a sorted JSON array for
// json_each. "" is dropped: the in-memory path never matches an empty
// originator, and "" is the from_pubkey backfill's no-pubkey sentinel.
func areaMembersJSON(members map[string]bool) string {
	keys := make([]string, 0, len(members))
	for pk, ok := range members {
		if ok && pk != "" {
			keys = append(keys, pk)
		}
	}
	sort.Strings(keys)
	b, _ := json.Marshal(keys)
	return string(b)
}

func (db *DB) resolveNodePubkey(nodeIDOrName string) string {
	var pk string
	err := db.conn.QueryRow("SELECT public_key FROM nodes WHERE public_key = ? OR name = ? LIMIT 1", nodeIDOrName, nodeIDOrName).Scan(&pk)
	if err != nil {
		return nodeIDOrName
	}
	return pk
}

// GetTransmissionByID fetches from transmissions table with observer data.
func (db *DB) GetTransmissionByID(id int) (map[string]interface{}, error) {
	support := db.packetScopeSupport(context.Background())
	selectCols, observerJoin := db.transmissionBaseSQL()
	querySQL := fmt.Sprintf("SELECT %s FROM transmissions t %s WHERE t.id = ?", selectCols, observerJoin)

	rows, err := db.conn.Query(querySQL, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if rows.Next() {
		return db.scanTransmissionRow(rows, support), nil
	}
	return nil, nil
}

// GetPacketByHash fetches a transmission by content hash with observer data.
func (db *DB) GetPacketByHash(hash string) (map[string]interface{}, error) {
	support := db.packetScopeSupport(context.Background())
	selectCols, observerJoin := db.transmissionBaseSQL()
	querySQL := fmt.Sprintf("SELECT %s FROM transmissions t %s WHERE t.hash = ?", selectCols, observerJoin)

	rows, err := db.conn.Query(querySQL, strings.ToLower(hash))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if rows.Next() {
		return db.scanTransmissionRow(rows, support), nil
	}
	return nil, nil
}

// GetObservationsForHash returns all observations for the transmission with
// the given content hash. Used as a fallback by the packet-detail handler
// when the in-memory PacketStore has pruned the entry but the DB still has it.
func (db *DB) GetObservationsForHash(hash string) []map[string]interface{} {
	var txID int
	err := db.conn.QueryRow("SELECT id FROM transmissions WHERE hash = ?",
		strings.ToLower(hash)).Scan(&txID)
	if err != nil {
		return nil
	}
	obsByTx := db.getObservationsForTransmissions([]int{txID})
	return obsByTx[txID]
}

// ObservationRawHexForHash returns the stored wire bytes per observation id for
// one transmission, keyed by observations.id. Empty when the schema has no
// observations.raw_hex column (#881 made it optional) or nothing is stored.
//
// Why this is read on demand instead of held in memory (upstream #1999): the
// store deliberately does not retain obs.RawHex (#881, ~98MB on a
// ~1.7M-observation store), on the belief that one content hash implies one
// frame. It does not: the firmware hashes payload and type independently of the
// relay path, so observations of one transmission legitimately carry different
// bytes. Keeping the memory saving and paying one query on the packet-detail
// path, which is a single packet a human is looking at, is the trade this makes.
//
// Two indexed lookups regardless of observation count: transmissions.hash,
// then observations.transmission_id. Which index SQLite picks is the planner's
// choice; on the migrated e2e fixture EXPLAIN QUERY PLAN shows the UNIQUE
// autoindex sqlite_autoindex_transmissions_1 and the composite
// idx_observations_tx_ts (idx_transmissions_hash and
// idx_observations_transmission_id also cover these columns).
func (db *DB) ObservationRawHexForHash(hash string) (map[int]string, error) {
	if db == nil || db.conn == nil || !db.hasObsRawHex() || hash == "" {
		return nil, nil
	}
	var txID int
	if err := db.conn.QueryRow("SELECT id FROM transmissions WHERE hash = ?",
		strings.ToLower(hash)).Scan(&txID); err != nil {
		if err == sql.ErrNoRows {
			return nil, nil
		}
		return nil, fmt.Errorf("lookup transmission for observation frames: %w", err)
	}
	rows, err := db.conn.Query(
		`SELECT id, raw_hex FROM observations
		 WHERE transmission_id = ? AND raw_hex IS NOT NULL AND raw_hex <> ''`, txID)
	if err != nil {
		return nil, fmt.Errorf("query observation frames: %w", err)
	}
	defer rows.Close()
	out := make(map[int]string)
	for rows.Next() {
		var id int
		var hx sql.NullString
		if err := rows.Scan(&id, &hx); err != nil {
			return nil, fmt.Errorf("scan observation frame: %w", err)
		}
		if hx.Valid && hx.String != "" {
			out[id] = hx.String
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate observation frames: %w", err)
	}
	return out, nil
}

// GetNodes returns filtered, paginated node list.
func (db *DB) GetNodes(limit, offset int, role, search, before, lastHeard, sortBy, region string) ([]map[string]interface{}, int, map[string]int, error) {
	support := db.ownScopeSupport()
	var where []string
	var args []interface{}

	if role != "" {
		where = append(where, "role = ?")
		args = append(args, role)
	}
	if search != "" {
		where = append(where, "name LIKE ?")
		args = append(args, "%"+search+"%")
	}
	if before != "" {
		where = append(where, "first_seen <= ?")
		args = append(args, before)
	}
	if lastHeard != "" {
		if d, ok := lastHeardDuration(lastHeard); ok {
			// UTC so the string comparison matches stored "Z" timestamps.
			since := time.Now().Add(-d).UTC().Format(time.RFC3339)
			where = append(where, "last_seen > ?")
			args = append(args, since)
		}
	}

	// The region filter is served from the bounded membership cache in
	// nodes_region_cache.go, cut from the per-IATA region index
	// (region_index.go) rather than evaluated twice per request (COUNT(*)
	// and the page). #38's from_pubkey contract — and the trap that comes
	// with it — lives with the query, in scanHeardRegions.
	if codes := normalizeRegionCodes(region); len(codes) > 0 {
		keysJSON, err := db.nodeRegionKeysJSON(codes)
		if err != nil {
			return nil, 0, nil, err
		}
		where = append(where, "public_key IN (SELECT value FROM json_each(?))")
		args = append(args, keysJSON)
	}

	w := ""
	if len(where) > 0 {
		w = "WHERE " + strings.Join(where, " AND ")
	}

	sortMap := map[string]string{
		"name": "name ASC", "lastSeen": "last_seen DESC", "packetCount": "advert_count DESC",
	}
	order := "last_seen DESC"
	if s, ok := sortMap[sortBy]; ok {
		order = s
	}

	if limit <= 0 {
		limit = 50
	}

	var total int
	db.conn.QueryRow(fmt.Sprintf("SELECT COUNT(*) FROM nodes %s", w), args...).Scan(&total)

	querySQL := fmt.Sprintf("SELECT %s FROM nodes %s ORDER BY %s LIMIT ? OFFSET ?", db.nodeSelectCols(), w, order)
	qArgs := append(args, limit, offset)

	rows, err := db.conn.Query(querySQL, qArgs...)
	if err != nil {
		return nil, 0, nil, err
	}
	defer rows.Close()

	nodes := make([]map[string]interface{}, 0)
	for rows.Next() {
		n := db.scanNodeRow(rows, support)
		if n != nil {
			nodes = append(nodes, n)
		}
	}

	counts := db.GetAllRoleCounts()
	return nodes, total, counts, nil
}

// SearchNodes searches nodes by name or pubkey prefix, newest first.
// keep (may be nil) drops rows the caller must not show (blacklist, hidden
// names) BEFORE the limit counts them (#1232): filtering a LIMITed page
// afterwards could return fewer than `limit` rows while more matches exist,
// so a caller could not tell a complete answer from a truncated one. With
// keep the rows stream in last_seen order and reading stops at `limit` kept.
func (db *DB) SearchNodes(query string, limit int, keep func(pubkey, name string) bool) ([]map[string]interface{}, error) {
	support := db.ownScopeSupport()
	if limit <= 0 {
		limit = 10
	}
	qs := fmt.Sprintf("SELECT %s FROM nodes WHERE name LIKE ? OR public_key LIKE ? ORDER BY last_seen DESC", db.nodeSelectCols())
	args := []interface{}{"%" + query + "%", query + "%"}
	if keep == nil {
		qs += " LIMIT ?"
		args = append(args, limit)
	}
	rows, err := db.conn.Query(qs, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	nodes := make([]map[string]interface{}, 0)
	for len(nodes) < limit && rows.Next() {
		n := db.scanNodeRow(rows, support)
		if n == nil {
			continue
		}
		if keep != nil {
			pk, _ := n["public_key"].(string)
			name, _ := n["name"].(string)
			if !keep(pk, name) {
				continue
			}
		}
		nodes = append(nodes, n)
	}
	return nodes, rows.Err()
}

// GetNodeByPrefix resolves a hex prefix (>=8 chars) to a unique node.
// Returns (node, ambiguous, error). When multiple nodes share the prefix,
// returns (nil, true, nil). Used by the short-URL feature (issue #772).
//
// Trade-off vs an opaque ID lookup table: prefixes are stable across
// restarts, self-describing (no allocator needed), and resolve to the
// authoritative pubkey on the server. Cost: ambiguity grows with the
// node directory; we mitigate with a hard 8-hex-char (32-bit) minimum
// and surface 409 Conflict when collisions occur.
func (db *DB) GetNodeByPrefix(prefix string) (map[string]interface{}, bool, error) {
	if len(prefix) < 8 {
		return nil, false, nil
	}
	// Validate hex (avoid SQL LIKE wildcards leaking through).
	for _, c := range prefix {
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !isHex {
			return nil, false, nil
		}
	}
	support := db.ownScopeSupport()
	rows, err := db.conn.Query(
		fmt.Sprintf("SELECT %s FROM nodes WHERE public_key LIKE ? LIMIT 2", db.nodeSelectCols()),
		prefix+"%",
	)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	var first map[string]interface{}
	count := 0
	for rows.Next() {
		n := db.scanNodeRow(rows, support)
		if n == nil {
			continue
		}
		count++
		if count == 1 {
			first = n
		} else {
			return nil, true, nil
		}
	}
	if count == 0 {
		return nil, false, nil
	}
	return first, false, nil
}

// GetNodeByPubkey returns a single node.
func (db *DB) GetNodeByPubkey(pubkey string) (map[string]interface{}, error) {
	support := db.ownScopeSupport()
	rows, err := db.conn.Query(fmt.Sprintf("SELECT %s FROM nodes WHERE public_key = ?", db.nodeSelectCols()), pubkey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if rows.Next() {
		return db.scanNodeRow(rows, support), nil
	}
	return nil, nil
}

// GetRecentTransmissionsForNode returns recent transmissions originated by a
// node, identified by exact pubkey match on the indexed from_pubkey column
// (#1143). The legacy `name` substring fallback was removed: it produced
// same-name false positives and an adversarial spoof path where any node
// could attribute its transmissions to a victim by naming itself with the
// victim's pubkey. Pubkey is unique by design — that's the whole point.
//
// withRouteClass (node detail with include=advertRoutes, #2073) adds
// route_class to the ADVERT rows; without it the rows are unchanged.
func (db *DB) GetRecentTransmissionsForNode(pubkey string, limit int, withRouteClass bool) (NodeAdvertRows, error) {
	if limit <= 0 {
		limit = 20
	}
	// #1345: order by ingest id, not first_seen (=rxTime). Buffered observer
	// uploads with old rxTime would otherwise displace fresh activity from
	// the "recent transmissions for node" list.
	return db.queryNodeAdvertRows(true, withRouteClass, "t.from_pubkey = ? ORDER BY t.id DESC LIMIT ?", pubkey, limit)
}

// queryNodeAdvertRows runs the transmission-centric query with the given
// WHERE tail (including ORDER BY/LIMIT). With observations it attaches every
// observation (otherwise the rows keep the transmission shape and the best
// observation's fields only: the lean #2073 per-class rows). With
// routeClass it adds, for ADVERTs, route_class (#2073: classifyAdvertRoute
// over route_mask with the route_type fallback); a failed mask read only
// leaves route_class out.
func (db *DB) queryNodeAdvertRows(observations, routeClass bool, whereTail string, args ...interface{}) (NodeAdvertRows, error) {
	support := db.packetScopeSupport(context.Background())
	selectCols, observerJoin := db.transmissionBaseSQL()
	querySQL := fmt.Sprintf("SELECT %s FROM transmissions t %s WHERE %s", selectCols, observerJoin, whereTail)

	rows, err := db.conn.Query(querySQL, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	packets := make(NodeAdvertRows, 0)
	var txIDs []int
	for rows.Next() {
		p := db.scanTransmissionRow(rows, support)
		if p != nil {
			if observations {
				// Placeholder for observations — filled below
				p["observations"] = []map[string]interface{}{}
			}
			if id, ok := p["id"].(int); ok {
				txIDs = append(txIDs, id)
			}
			packets = append(packets, p)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(txIDs) == 0 {
		return packets, nil
	}

	// Fetch observations for all transmissions
	if observations {
		obsMap := db.getObservationsForTransmissions(txIDs)
		for _, p := range packets {
			if id, ok := p["id"].(int); ok {
				if obs, found := obsMap[id]; found {
					p["observations"] = obs
				}
			}
		}
	}
	if !routeClass {
		return packets, nil
	}
	masks := make(map[int]sql.NullInt64, len(txIDs))
	if db.hasRouteMask() {
		if err := db.readRouteMasks(txIDs, masks); err != nil {
			log.Printf("[node-adverts] route_mask read failed, route_class omitted: %v", err)
			return packets, nil
		}
	}
	for _, p := range packets {
		if id, ok := p["id"].(int); ok {
			setAdvertRouteClass(p, masks[id])
		}
	}
	return packets, nil
}

// getObservationsForTransmissions fetches all observations for a set of transmission IDs,
// returning a map of txID → []observation maps (matching Node.js recentAdverts shape),
// each first heard first: the lowest id (heardFirst), not the observer's clock (#1547).
func (db *DB) getObservationsForTransmissions(txIDs []int) map[int][]map[string]interface{} {
	result := make(map[int][]map[string]interface{})
	if len(txIDs) == 0 {
		return result
	}

	// Build IN clause
	placeholders := make([]string, len(txIDs))
	args := make([]interface{}, len(txIDs))
	for i, id := range txIDs {
		placeholders[i] = "?"
		args[i] = id
	}

	var querySQL string
	if db.isV3() {
		querySQL = fmt.Sprintf(`SELECT o.transmission_id, o.id, obs.id AS observer_id, obs.name AS observer_name, COALESCE(obs.iata, '') AS observer_iata,
			o.direction, o.snr, o.rssi, o.score, o.path_json, strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ', o.timestamp, 'unixepoch') AS obs_timestamp
			FROM observations o
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx
			WHERE o.transmission_id IN (%s)
			ORDER BY o.transmission_id, o.id`, strings.Join(placeholders, ","))
	} else {
		querySQL = fmt.Sprintf(`SELECT o.transmission_id, o.id, o.observer_id, o.observer_name, COALESCE(obs.iata, '') AS observer_iata,
			o.direction, o.snr, o.rssi, o.score, o.path_json, o.timestamp AS obs_timestamp
			FROM observations o
			LEFT JOIN observers obs ON obs.id = o.observer_id
			WHERE o.transmission_id IN (%s)
			ORDER BY o.transmission_id, o.id`, strings.Join(placeholders, ","))
	}

	rows, err := db.conn.Query(querySQL, args...)
	if err != nil {
		return result
	}
	defer rows.Close()

	for rows.Next() {
		var txID, obsID int
		var observerID, observerName, observerIATA, direction, pathJSON, obsTimestamp sql.NullString
		var snr, rssi sql.NullFloat64
		var score lora.StoredScore // #1742: a bad score is no score, never a lost row

		if err := rows.Scan(&txID, &obsID, &observerID, &observerName, &observerIATA, &direction,
			&snr, &rssi, &score, &pathJSON, &obsTimestamp); err != nil {
			continue
		}

		ts := nullStr(obsTimestamp)
		if s, ok := ts.(string); ok {
			ts = normalizeTimestamp(s)
		}

		obs := map[string]interface{}{
			"id":              obsID,
			"transmission_id": txID,
			"observer_id":     nullStr(observerID),
			"observer_name":   nullStr(observerName),
			"observer_iata":   nullStr(observerIATA),
			"snr":             floatPtrOrNil(obsSNR(snr, rssi, direction.String)),
			"rssi":            floatPtrOrNil(obsRSSI(rssi, direction.String)),
			"score":           intPtrOrNil(score.Ptr()),
			"path_json":       nullStr(pathJSON),
			"timestamp":       ts,
		}
		result[txID] = append(result[txID], obs)
	}

	return result
}

// GetObservers returns active observers (not soft-deleted) sorted by last_seen DESC.
func (db *DB) GetObservers() ([]Observer, error) {
	// Issue #1290: can_relay is read via COALESCE(can_relay, 1). The
	// column is added by internal/dbschema; older test fixtures and
	// pre-migration DBs may lack it, so we probe and fall back.
	// PR #1624 MAJOR-2: can_relay_seen is the tri-state sentinel — 1
	// means the ingestor explicitly wrote a value, 0 means "unknown"
	// and the server returns CanRelay=nil so the UI shows no badge.
	canRelayClause := "COALESCE(can_relay, 1)"
	canRelaySeenClause := "0"
	if hasCol, _ := dbschema.TableHasColumn(db.conn, "observers", "can_relay"); !hasCol {
		canRelayClause = "1"
	}
	if hasCol, _ := dbschema.TableHasColumn(db.conn, "observers", "can_relay_seen"); hasCol {
		canRelaySeenClause = "COALESCE(can_relay_seen, 0)"
	}
	rows, err := db.conn.Query(`SELECT id, name, iata, last_seen, first_seen, packet_count,
		model, firmware, client_version, radio, battery_mv, uptime_secs, noise_floor, last_packet_at,
		last_neighbors_report_at,
		clock_skew_seconds, clock_skew_count_24h, clock_last_naive_at,
		` + canRelayClause + `, ` + canRelaySeenClause + `, ` + db.observerRoleCols() + `
		FROM observers WHERE inactive IS NULL OR inactive = 0 ORDER BY last_seen DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var observers []Observer
	for rows.Next() {
		var o Observer
		var batteryMv, uptimeSecs, clockSkewSec sql.NullInt64
		var clockSkewCount sql.NullInt64
		var noiseFloor sql.NullFloat64
		var canRelay, canRelaySeen int
		if err := rows.Scan(&o.ID, &o.Name, &o.IATA, &o.LastSeen, &o.FirstSeen, &o.PacketCount,
			&o.Model, &o.Firmware, &o.ClientVersion, &o.Radio, &batteryMv, &uptimeSecs, &noiseFloor, &o.LastPacketAt,
			&o.LastNeighborsReportAt,
			&clockSkewSec, &clockSkewCount, &o.ClockLastNaiveAt, &canRelay, &canRelaySeen,
			&o.ReportedRole, &o.RoleReported); err != nil {
			continue
		}
		if canRelaySeen != 0 {
			b := canRelay != 0
			o.CanRelay = &b
		}
		if batteryMv.Valid {
			v := int(batteryMv.Int64)
			o.BatteryMv = &v
		}
		if uptimeSecs.Valid {
			o.UptimeSecs = &uptimeSecs.Int64
		}
		if noiseFloor.Valid {
			o.NoiseFloor = &noiseFloor.Float64
		}
		if clockSkewSec.Valid {
			v := clockSkewSec.Int64
			o.ClockSkewSeconds = &v
		}
		if clockSkewCount.Valid {
			o.ClockSkewCount24h = int(clockSkewCount.Int64)
		}
		observers = append(observers, o)
	}
	return observers, nil
}

// GetListedObservers returns the observer roster /api/observers serves, and
// so the one the client indexes: GetObservers (soft-deleted rows dropped)
// minus the ids blacklisted reports true for (nil: none). The server-side
// observer credit (#918) reads this same roster so it cannot credit an
// observer the client never sees.
func (db *DB) GetListedObservers(blacklisted func(id string) bool) ([]Observer, error) {
	observers, err := db.GetObservers()
	if err != nil || blacklisted == nil {
		return observers, err
	}
	listed := observers[:0]
	for _, o := range observers {
		if !blacklisted(o.ID) {
			listed = append(listed, o)
		}
	}
	return listed, nil
}

// GetNonRelayObserverPubkeys returns the lowercase observer.id pubkeys
// for observers that have advertised `repeat:off` (#1290). The server's
// path-hop disambiguator consumes this to exclude listener-only nodes
// from the candidate set. Inactive observers are excluded for
// consistency with GetObservers; reactivation flips can_relay only on
// the next status message.
func (db *DB) GetNonRelayObserverPubkeys() ([]string, error) {
	// Graceful no-op when can_relay column is absent (legacy DB / older
	// test fixture). Avoids noisy schema-degradation log spam.
	if hasCol, _ := dbschema.TableHasColumn(db.conn, "observers", "can_relay"); !hasCol {
		return nil, nil
	}
	rows, err := db.conn.Query(`SELECT LOWER(id) FROM observers
		WHERE COALESCE(can_relay, 1) = 0
		  AND (inactive IS NULL OR inactive = 0)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err == nil && pk != "" {
			out = append(out, pk)
		}
	}
	return out, rows.Err()
}

// GetCanRelaySeenObserverPubkeys returns the lowercase observer.id
// pubkeys for which the ingestor has explicitly written a repeat-field
// value (can_relay_seen=1). PR #1624 MAJOR-2: the badge surface uses
// this to render tri-state — observers NOT in this set are "unknown"
// and the UI shows no badge.
func (db *DB) GetCanRelaySeenObserverPubkeys() ([]string, error) {
	if hasCol, _ := dbschema.TableHasColumn(db.conn, "observers", "can_relay_seen"); !hasCol {
		return nil, nil
	}
	rows, err := db.conn.Query(`SELECT LOWER(id) FROM observers
		WHERE COALESCE(can_relay_seen, 0) = 1
		  AND (inactive IS NULL OR inactive = 0)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err == nil && pk != "" {
			out = append(out, pk)
		}
	}
	return out, rows.Err()
}

// GetObserverByID returns a single observer.
func (db *DB) GetObserverByID(id string) (*Observer, error) {
	var o Observer
	var batteryMv, uptimeSecs, clockSkewSec sql.NullInt64
	var clockSkewCount sql.NullInt64
	var noiseFloor sql.NullFloat64
	var canRelay, canRelaySeen int
	canRelayClause := "COALESCE(can_relay, 1)"
	canRelaySeenClause := "0"
	if hasCol, _ := dbschema.TableHasColumn(db.conn, "observers", "can_relay"); !hasCol {
		canRelayClause = "1"
	}
	if hasCol, _ := dbschema.TableHasColumn(db.conn, "observers", "can_relay_seen"); hasCol {
		canRelaySeenClause = "COALESCE(can_relay_seen, 0)"
	}
	err := db.conn.QueryRow(`SELECT id, name, iata, last_seen, first_seen, packet_count,
		model, firmware, client_version, radio, battery_mv, uptime_secs, noise_floor, last_packet_at,
		last_neighbors_report_at,
		clock_skew_seconds, clock_skew_count_24h, clock_last_naive_at,
		`+canRelayClause+`, `+canRelaySeenClause+`, `+db.observerRoleCols()+`
		FROM observers WHERE id = ?`, id).
		Scan(&o.ID, &o.Name, &o.IATA, &o.LastSeen, &o.FirstSeen, &o.PacketCount,
			&o.Model, &o.Firmware, &o.ClientVersion, &o.Radio, &batteryMv, &uptimeSecs, &noiseFloor, &o.LastPacketAt,
			&o.LastNeighborsReportAt,
			&clockSkewSec, &clockSkewCount, &o.ClockLastNaiveAt, &canRelay, &canRelaySeen,
			&o.ReportedRole, &o.RoleReported)
	if err != nil {
		return nil, err
	}
	if canRelaySeen != 0 {
		b := canRelay != 0
		o.CanRelay = &b
	}
	if batteryMv.Valid {
		v := int(batteryMv.Int64)
		o.BatteryMv = &v
	}
	if uptimeSecs.Valid {
		o.UptimeSecs = &uptimeSecs.Int64
	}
	if noiseFloor.Valid {
		o.NoiseFloor = &noiseFloor.Float64
	}
	if clockSkewSec.Valid {
		v := clockSkewSec.Int64
		o.ClockSkewSeconds = &v
	}
	if clockSkewCount.Valid {
		o.ClockSkewCount24h = int(clockSkewCount.Int64)
	}
	return &o, nil
}

// ObserverNeighbor is one row of an observer's CURRENT direct (zero-hop)
// neighbor set (#1865 follow-up "Direct Neighbors" panel) -- ground truth
// from the observer's own firmware /neighbors report, joined against nodes
// for a display name/role when the pubkey resolves to a known node.
type ObserverNeighbor struct {
	Pubkey string  `json:"pubkey"`
	Name   *string `json:"name"`
	Role   *string `json:"role"`
	Scopes *string `json:"scopes"`
	Status string  `json:"status"`
	// SeenViaPackets is true when this firmware-confirmed neighbor also has
	// an edge in the packet-path-inferred neighbor_edges graph. false is a
	// diagnostic signal, NOT necessarily a fault: it means we've never
	// resolved a packet path connecting these two stations despite RF
	// adjacency, which can point at a coverage gap, packet loss, or simply
	// that the neighbor hasn't transmitted since neighbor_edges last built
	// (#1865 follow-up, requested by dborup to help "make the disambiguator
	// smarter" -- this surfaces the mismatch; it does not yet feed the
	// disambiguator's own scoring, which would be a separate, larger change).
	SeenViaPackets bool `json:"seenViaPackets"`
	// SNR and HeardSecsAgo are this neighbour's readings in the snapshot's
	// own report (#633): the observer_neighbor_metrics row whose timestamp
	// is the snapshot's reported_at, a primary-key lookup. Both are null
	// when that report carried no SNR (no metrics row); heardSecsAgo is
	// also null when the firmware did not know it (it never sends 0).
	SNR          *float64 `json:"snr"`
	HeardSecsAgo *int     `json:"heardSecsAgo"`
}

// packetGraphNeighbors returns the set of lowercase pubkeys that
// neighbor_edges records as adjacent to pubkey, in either edge direction
// (canonEdge in cmd/ingestor/neighbor_builder.go stores node_a<=node_b, so
// callers must check both columns rather than assuming a side).
func (db *DB) packetGraphNeighbors(pubkey string) (map[string]bool, error) {
	rows, err := db.conn.Query(`SELECT node_a, node_b FROM neighbor_edges WHERE node_a = ? OR node_b = ?`, pubkey, pubkey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	set := make(map[string]bool)
	for rows.Next() {
		var a, b string
		if err := rows.Scan(&a, &b); err != nil {
			return nil, err
		}
		if a == pubkey {
			set[b] = true
		} else {
			set[a] = true
		}
	}
	return set, rows.Err()
}

// GetObserverNeighbors returns the observer's current direct-neighbor
// snapshot (empty slice if none/never reported -- not an error) alongside
// the shared report timestamp all rows carry (from observer_neighbors.
// reported_at, which the ingestor sets identically for every row in a
// single replace). Each entry is cross-referenced against the
// packet-derived neighbor_edges graph via SeenViaPackets, and carries its
// SNR and heard time from the same report (#633). total is the report's
// own total_neighbors as the ingestor stored it (#633 M0), nil when not
// stored or believed, or while the column does not exist yet (a
// self-healing optional column); the caller decides what of it may be
// served.
func (db *DB) GetObserverNeighbors(observerID string) (neighbors []ObserverNeighbor, reportedAt string, total *int, err error) {
	packetNeighbors, err := db.packetGraphNeighbors(strings.ToLower(observerID))
	if err != nil {
		return nil, "", nil, err
	}

	if db.hasNeighborsTotal() {
		var storedTotal sql.NullInt64
		if err := db.conn.QueryRow(`SELECT last_neighbors_total FROM observers WHERE id = ?`, observerID).Scan(&storedTotal); err != nil && err != sql.ErrNoRows {
			return nil, "", nil, err
		}
		if storedTotal.Valid {
			v := int(storedTotal.Int64)
			total = &v
		}
	}

	// The metrics row of the snapshot's own report: the ingestor writes
	// both with the same normalised report time, so this is a primary-key
	// lookup. A newer row (an out-of-order report whose snapshot lost) is
	// never picked.
	rows, err := db.conn.Query(`
		SELECT on2.neighbor_pubkey, on2.scopes, on2.status, on2.reported_at, n.name, n.role,
		       m.snr, m.heard_secs_ago
		FROM observer_neighbors on2
		LEFT JOIN nodes n ON n.public_key = on2.neighbor_pubkey
		LEFT JOIN observer_neighbor_metrics m
		       ON m.observer_id = on2.observer_id
		      AND m.neighbor_pubkey = on2.neighbor_pubkey
		      AND m.timestamp = on2.reported_at
		WHERE on2.observer_id = ?
		ORDER BY on2.neighbor_pubkey`, observerID)
	if err != nil {
		return nil, "", nil, err
	}
	defer rows.Close()

	result := []ObserverNeighbor{}
	for rows.Next() {
		var n ObserverNeighbor
		var scopes, reportedAtCol, name, role sql.NullString
		var snr sql.NullFloat64
		var heard sql.NullInt64
		if err := rows.Scan(&n.Pubkey, &scopes, &n.Status, &reportedAtCol, &name, &role, &snr, &heard); err != nil {
			return nil, "", nil, err
		}
		n.SeenViaPackets = packetNeighbors[n.Pubkey]
		if snr.Valid {
			v := snr.Float64
			n.SNR = &v
		}
		if heard.Valid {
			v := int(heard.Int64)
			n.HeardSecsAgo = &v
		}
		if scopes.Valid && scopes.String != "" {
			s := scopes.String
			n.Scopes = &s
		}
		if name.Valid {
			s := name.String
			n.Name = &s
		}
		if role.Valid {
			s := role.String
			n.Role = &s
		}
		if reportedAtCol.Valid {
			reportedAt = reportedAtCol.String
		}
		result = append(result, n)
	}
	return result, reportedAt, total, rows.Err()
}

// ObserverNeighborTally is one observer's latest /neighbors snapshot as
// /api/observers counts it (#633): its stored rows split into those whose
// neighbour key is in the caller's hidden set and the rest, and the
// report's stored total_neighbors (nil when none).
type ObserverNeighborTally struct {
	Visible, Hidden int
	Total           *int
}

// TallyObserverNeighbors counts every observer's snapshot rows in SQL: all
// rows per observer, then the rows whose neighbour key is in hidden (lower
// case), so no row is read into Go; the hidden keys are looked up through
// the ingestor's index on neighbor_pubkey. Observers with a stored total
// but no rows are included. Totals are read only once the
// last_neighbors_total column exists. One small struct per observer.
func (db *DB) TallyObserverNeighbors(hidden map[string]struct{}) (map[string]ObserverNeighborTally, error) {
	out := map[string]ObserverNeighborTally{}
	count := func(query string, args []interface{}, add func(t *ObserverNeighborTally, n int)) error {
		rows, err := db.conn.Query(query, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			var n int
			if err := rows.Scan(&id, &n); err != nil {
				return err
			}
			t := out[id]
			add(&t, n)
			out[id] = t
		}
		return rows.Err()
	}
	if err := count(`SELECT observer_id, COUNT(*) FROM observer_neighbors GROUP BY observer_id`, nil,
		func(t *ObserverNeighborTally, n int) { t.Visible += n }); err != nil {
		return nil, err
	}
	keys := make([]interface{}, 0, len(hidden))
	for k := range hidden {
		keys = append(keys, k)
	}
	const chunk = 500 // under SQLite's parameter limit
	for i := 0; i < len(keys); i += chunk {
		part := keys[i:min(i+chunk, len(keys))]
		q := `SELECT observer_id, COUNT(*) FROM observer_neighbors WHERE neighbor_pubkey IN (?` +
			strings.Repeat(",?", len(part)-1) + `) GROUP BY observer_id`
		if err := count(q, part, func(t *ObserverNeighborTally, n int) { t.Visible -= n; t.Hidden += n }); err != nil {
			return nil, err
		}
	}
	if !db.hasNeighborsTotal() {
		return out, nil
	}
	return out, count(`SELECT id, last_neighbors_total FROM observers WHERE last_neighbors_total IS NOT NULL`, nil,
		func(t *ObserverNeighborTally, n int) { v := n; t.Total = &v })
}

// nodeNameByPubkey is the current nodes name of pubkey, "" when it has no
// nodes row; an error only when the lookup itself fails.
func (db *DB) nodeNameByPubkey(pubkey string) (string, error) {
	var name sql.NullString
	err := db.conn.QueryRow(`SELECT name FROM nodes WHERE public_key = ?`, pubkey).Scan(&name)
	if err == sql.ErrNoRows {
		return "", nil
	}
	return name.String, err
}

// AllObserverNeighborsEntry is one row of the network-wide "every
// observer's reported direct neighbors" listing (Tools > Observer
// Neighbors), flattening ObserverNeighbor with which observer it came
// from -- dborup asked for a single place to see this across ALL
// observers, distinct from the per-observer Direct Neighbors panel this
// reuses the same fields/semantics from.
type AllObserverNeighborsEntry struct {
	ObserverID     string  `json:"observerId"`
	ObserverName   *string `json:"observerName"`
	ObserverIATA   *string `json:"observerIata"`
	NeighborPubkey string  `json:"neighborPubkey"`
	NeighborName   *string `json:"neighborName"`
	NeighborRole   *string `json:"neighborRole"`
	Scopes         *string `json:"scopes"`
	Status         string  `json:"status"`
	SeenViaPackets bool    `json:"seenViaPackets"`
	ReportedAt     string  `json:"reportedAt"`
}

// GetAllObserverNeighbors returns every observer_neighbors row network-wide,
// joined with observer/neighbor display names and cross-referenced against
// the packet-derived neighbor_edges graph exactly like GetObserverNeighbors
// does per-observer. Reads the whole result set into memory FIRST and closes
// that cursor before running any packetGraphNeighbors lookups -- issuing a
// second query per row while the first cursor is still open is the
// single-connection-pool deadlock class documented on schemaFlag; memoizing
// per distinct observer_id (mesh has few observers, many neighbor rows each)
// also avoids redundant repeat queries for the same observer.
func (db *DB) GetAllObserverNeighbors() ([]AllObserverNeighborsEntry, error) {
	rows, err := db.conn.Query(`
		SELECT on2.observer_id, obs.name, obs.iata, on2.neighbor_pubkey, n.name, n.role, on2.scopes, on2.status, on2.reported_at
		FROM observer_neighbors on2
		LEFT JOIN observers obs ON obs.id = on2.observer_id
		LEFT JOIN nodes n ON n.public_key = on2.neighbor_pubkey
		ORDER BY on2.observer_id, on2.neighbor_pubkey`)
	if err != nil {
		return nil, err
	}
	type rawRow struct {
		observerID                                     string
		observerName, observerIATA                     sql.NullString
		neighborPubkey                                 string
		neighborName, neighborRole, scopes, reportedAt sql.NullString
		status                                         string
	}
	var raws []rawRow
	for rows.Next() {
		var r rawRow
		if err := rows.Scan(&r.observerID, &r.observerName, &r.observerIATA, &r.neighborPubkey, &r.neighborName, &r.neighborRole, &r.scopes, &r.status, &r.reportedAt); err != nil {
			rows.Close()
			return nil, err
		}
		raws = append(raws, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	packetNeighborsCache := make(map[string]map[string]bool)
	result := make([]AllObserverNeighborsEntry, 0, len(raws))
	for _, r := range raws {
		observerLower := strings.ToLower(r.observerID)
		set, cached := packetNeighborsCache[observerLower]
		if !cached {
			set, _ = db.packetGraphNeighbors(observerLower)
			packetNeighborsCache[observerLower] = set
		}
		entry := AllObserverNeighborsEntry{
			ObserverID:     r.observerID,
			NeighborPubkey: r.neighborPubkey,
			Status:         r.status,
			SeenViaPackets: set[r.neighborPubkey],
		}
		if r.observerName.Valid {
			s := r.observerName.String
			entry.ObserverName = &s
		}
		if r.observerIATA.Valid {
			s := r.observerIATA.String
			entry.ObserverIATA = &s
		}
		if r.neighborName.Valid {
			s := r.neighborName.String
			entry.NeighborName = &s
		}
		if r.neighborRole.Valid {
			s := r.neighborRole.String
			entry.NeighborRole = &s
		}
		if r.scopes.Valid && r.scopes.String != "" {
			s := r.scopes.String
			entry.Scopes = &s
		}
		if r.reportedAt.Valid {
			entry.ReportedAt = r.reportedAt.String
		}
		result = append(result, entry)
	}
	return result, nil
}

// UnknownScopeEntry is one region-scope name that turned up in an
// observer's reported neighbor scope list but isn't part of the
// deployment's configured hashRegions -- a scope the mesh is actually
// using that CoreScope doesn't know about yet. dborup asked for this
// after seeing how cluttered a real observer's scope list can get (e.g.
// "*,#eu,#dk,#dk-sjl,#nordic,...").
type UnknownScopeEntry struct {
	Scope string `json:"scope"`
	// Count is the number of DISTINCT neighbors (by display name, falling
	// back to pubkey) that reported this scope -- not a raw row count,
	// which would double-count a neighbor seen by multiple observers.
	Count    int      `json:"count"`
	Examples []string `json:"examples"`
}

// computeUnknownScopes finds scope names present in observer-reported
// neighbor scope lists that aren't in the configured hashRegions set.
// "*" (the catch-all wildcard some firmware includes) is excluded, it's
// not a real region. Pure function over already-fetched
// AllObserverNeighborsEntry rows -- no DB access, so callers can reuse
// data they already have (handleAllObserverNeighbors does exactly that,
// no second query needed).
func computeUnknownScopes(entries []AllObserverNeighborsEntry, configuredHashRegions []string) []UnknownScopeEntry {
	configured := make(map[string]bool)
	for _, r := range regionutil.NormalizeNames(configuredHashRegions) {
		configured[r] = true
	}

	neighborsByScope := make(map[string]map[string]bool)
	for _, e := range entries {
		if e.Scopes == nil || *e.Scopes == "" {
			continue
		}
		label := e.NeighborPubkey
		if e.NeighborName != nil && *e.NeighborName != "" {
			label = *e.NeighborName
		}
		for _, raw := range strings.Split(*e.Scopes, ",") {
			if strings.TrimSpace(raw) == "*" {
				continue
			}
			// Same rules as the configured list and the ingestor's
			// observed check, so an offered name is the one it finds.
			s, ok := regionutil.Normalize(raw)
			if !ok || configured[s] {
				continue
			}
			if neighborsByScope[s] == nil {
				neighborsByScope[s] = make(map[string]bool)
			}
			neighborsByScope[s][label] = true
		}
	}

	const maxExamples = 5
	result := make([]UnknownScopeEntry, 0, len(neighborsByScope))
	for scope, labelSet := range neighborsByScope {
		labels := make([]string, 0, len(labelSet))
		for l := range labelSet {
			labels = append(labels, l)
		}
		sort.Strings(labels)
		examples := labels
		if len(examples) > maxExamples {
			examples = examples[:maxExamples]
		}
		result = append(result, UnknownScopeEntry{Scope: scope, Count: len(labels), Examples: examples})
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Count != result[j].Count {
			return result[i].Count > result[j].Count
		}
		return result[i].Scope < result[j].Scope
	})
	return result
}

// NeighborMetricPoint is one time-series sample of an observer<->neighbor
// direct-RF link (#1865 follow-up: the /neighbors report's snr and
// heard_secs_ago fields, previously dropped). Mirrors MetricsSample's
// shape but deliberately simpler -- report volume per neighbor pair is
// inherently low (one row per /neighbors report, which arrive hours
// apart), so unlike GetObserverMetrics there's no resolution/downsampling.
type NeighborMetricPoint struct {
	Timestamp    string   `json:"timestamp"`
	SNR          *float64 `json:"snr"`
	HeardSecsAgo *int     `json:"heardSecsAgo"`
}

// GetObserverNeighborMetrics returns raw SNR/heard_secs_ago history for one
// observer<->neighbor pair, oldest first, optionally bounded by since/until
// (RFC3339; either may be "" to leave that bound open).
func (db *DB) GetObserverNeighborMetrics(observerID, neighborPubkey, since, until string) ([]NeighborMetricPoint, error) {
	query := `SELECT timestamp, snr, heard_secs_ago FROM observer_neighbor_metrics WHERE observer_id = ? AND neighbor_pubkey = ?`
	args := []interface{}{observerID, neighborPubkey}
	if since != "" {
		query += ` AND timestamp >= ?`
		args = append(args, since)
	}
	if until != "" {
		query += ` AND timestamp <= ?`
		args = append(args, until)
	}
	query += ` ORDER BY timestamp ASC`

	rows, err := db.conn.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	result := []NeighborMetricPoint{}
	for rows.Next() {
		var p NeighborMetricPoint
		var snr sql.NullFloat64
		var heardSecsAgo sql.NullInt64
		if err := rows.Scan(&p.Timestamp, &snr, &heardSecsAgo); err != nil {
			return nil, err
		}
		if snr.Valid {
			v := snr.Float64
			p.SNR = &v
		}
		if heardSecsAgo.Valid {
			v := int(heardSecsAgo.Int64)
			p.HeardSecsAgo = &v
		}
		result = append(result, p)
	}
	return result, rows.Err()
}

// GetObserverIdsForRegion returns observer IDs for given IATA codes.
func (db *DB) GetObserverIdsForRegion(regionParam string) ([]string, error) {
	codes := normalizeRegionCodes(regionParam)
	if len(codes) == 0 {
		return nil, nil
	}
	placeholders := make([]string, len(codes))
	args := make([]interface{}, len(codes))
	for i, c := range codes {
		placeholders[i] = "?"
		args[i] = c
	}
	rows, err := db.conn.Query(fmt.Sprintf("SELECT id FROM observers WHERE UPPER(TRIM(iata)) IN (%s)", strings.Join(placeholders, ",")), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return ids, nil
}

// normalizeRegionCodes parses a region query parameter into a list of upper-case
// IATA codes. Returns nil to signal "no filter" (match all regions).
//
// Sentinel handling (issue #770): the frontend region filter dropdown labels its
// catch-all option "All". When that option is selected the UI may send
// ?region=All; older code interpreted that literally and tried to match an
// IATA code "ALL", which never exists, returning an empty result set. Treat
// "All" / "ALL" / "all" (case-insensitive, optionally surrounded by whitespace
// or mixed with empty CSV slots) as equivalent to an empty value.
//
// Real IATA codes (e.g. "SJC", "PDX") still pass through unchanged.
func normalizeRegionCodes(regionParam string) []string {
	if regionParam == "" {
		return nil
	}
	tokens := strings.Split(regionParam, ",")
	codes := make([]string, 0, len(tokens))
	for _, token := range tokens {
		code := strings.TrimSpace(strings.ToUpper(token))
		if code == "" || code == "ALL" {
			continue
		}
		codes = append(codes, code)
	}
	if len(codes) == 0 {
		return nil
	}
	return codes
}

// GetDistinctIATAs returns all distinct IATA codes from observers.
func (db *DB) GetDistinctIATAs() ([]string, error) {
	rows, err := db.conn.Query("SELECT DISTINCT iata FROM observers WHERE iata IS NOT NULL")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var codes []string
	for rows.Next() {
		var code string
		rows.Scan(&code)
		codes = append(codes, code)
	}
	return codes, nil
}

// GetNetworkStatus returns overall network health status. blacklisted is the
// observer blacklist (see LoadObserverReports); nil blacklists nothing.
func (db *DB) GetNetworkStatus(healthThresholds HealthThresholds, blacklisted func(id string) bool) (map[string]interface{}, error) {
	observers, err := db.LoadObserverReports(blacklisted)
	if err != nil {
		return nil, err
	}
	rows, err := db.conn.Query("SELECT public_key, name, role, last_seen FROM nodes")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	now := time.Now().UnixMilli()
	active, degraded, silent, total := 0, 0, 0, 0
	roleCounts := map[string]int{}

	for rows.Next() {
		var pk string
		var name, role, lastSeen sql.NullString
		rows.Scan(&pk, &name, &role, &lastSeen)
		total++
		r := "unknown"
		if role.Valid {
			r = role.String
		}
		roleCounts[r]++

		switch classifyNodeHealth(r, pk, lastSeen, now, healthThresholds, observers) {
		case "active":
			active++
		case "degraded":
			degraded++
		default:
			silent++
		}
	}

	return map[string]interface{}{
		"total": total, "active": active, "degraded": degraded, "silent": silent,
		"roleCounts": roleCounts,
	}, nil
}

// GetTraces returns observations for a hash using direct table queries, first
// heard first (heardFirst): an observer's clock can be wrong (#1547).
func (db *DB) GetTraces(hash string) ([]map[string]interface{}, error) {
	var querySQL string
	if db.isV3() {
		querySQL = `SELECT obs.id AS observer_id, obs.name AS observer_name,
			strftime('%Y-%m-%dT%H:%M:%fZ', o.timestamp, 'unixepoch') AS timestamp,
			o.snr, o.rssi, o.direction, o.path_json
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx
			WHERE t.hash = ?
			ORDER BY o.id`
	} else {
		querySQL = `SELECT o.observer_id, o.observer_name,
			strftime('%Y-%m-%dT%H:%M:%fZ', o.timestamp, 'unixepoch') AS timestamp,
			o.snr, o.rssi, o.direction, o.path_json
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			WHERE t.hash = ?
			ORDER BY o.id`
	}
	rows, err := db.conn.Query(querySQL, strings.ToLower(hash))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var traces []map[string]interface{}
	for rows.Next() {
		var obsID, obsName, ts, direction, pathJSON sql.NullString
		var snr, rssi sql.NullFloat64
		rows.Scan(&obsID, &obsName, &ts, &snr, &rssi, &direction, &pathJSON)
		traces = append(traces, map[string]interface{}{
			"observer":      nullStr(obsID),
			"observer_name": nullStr(obsName),
			"time":          nullStr(ts),
			"snr":           floatPtrOrNil(obsSNR(snr, rssi, direction.String)),
			"rssi":          floatPtrOrNil(obsRSSI(rssi, direction.String)),
			"path_json":     nullStr(pathJSON),
		})
	}
	if traces == nil {
		traces = make([]map[string]interface{}, 0)
	}
	return traces, nil
}

// PacketPathPoint is one hop's position along a packet's resolved relay
// path, for map visualization (public/packet-path-map.js). Lat/Lon are
// nil when that node has never advertised a GPS position -- the caller
// draws a gap rather than guessing.
type PacketPathPoint struct {
	PublicKey string   `json:"publicKey"`
	Name      string   `json:"name"`
	Role      string   `json:"role,omitempty"`
	Lat       *float64 `json:"lat"`
	Lon       *float64 `json:"lon"`
	// Approx is true when Lat/Lon are a weighted centroid of this node's
	// positioned neighbor_edges neighbors rather than its own position
	// (used as a last-resort stand-in when the node itself has no known
	// fix). ApproxNeighborCount/ApproxSpreadKm are only meaningful when
	// Approx is true.
	Approx bool `json:"approx,omitempty"`
	// ApproxNeighborCount is how many positioned neighbors fed the
	// centroid -- a rough confidence signal, higher is more confident.
	ApproxNeighborCount int `json:"approxNeighborCount,omitempty"`
	// ApproxSpreadKm is the widest distance (km) between any two of
	// those neighbors -- 0 (and omitted) with a single contributor;
	// larger means the neighbors disagree more about where "nearby" is.
	ApproxSpreadKm *float64 `json:"approxSpreadKm,omitempty"`
}

// PacketPathObserver is the station that produced a given branch's
// observation of a packet (see getPacketPath), positioned from its own
// self-advertised GPS (the same source /api/observers uses) when known,
// falling back to its configured IATA code, and finally its strongest
// neighbor_edges neighbor's position (Approx=true), otherwise -- not a
// stored per-observer lat/lon column.
type PacketPathObserver struct {
	// PublicKey is the observer's mesh pubkey (observers.id for v3,
	// observer_id for legacy), when it has one -- lets callers link out
	// to the node detail page. Empty for an observer whose id never
	// resembled a pubkey.
	PublicKey string   `json:"publicKey,omitempty"`
	Name      string   `json:"name"`
	IATA      string   `json:"iata,omitempty"`
	Role      string   `json:"role,omitempty"`
	Lat       *float64 `json:"lat"`
	Lon       *float64 `json:"lon"`
	// Approx is true when Lat/Lon are a weighted centroid of this
	// station's positioned neighbors instead of its own position -- see
	// PacketPathPoint.Approx (and ApproxNeighborCount/ApproxSpreadKm).
	Approx              bool     `json:"approx,omitempty"`
	ApproxNeighborCount int      `json:"approxNeighborCount,omitempty"`
	ApproxSpreadKm      *float64 `json:"approxSpreadKm,omitempty"`
	// PositionSource records where Lat/Lon came from: the observer's own
	// self-advertised GPS matched by pubkey or (for bridge-type observers
	// that publish under a device name instead) by name -- either way
	// PositionSourceReal -- its configured IATA code's fixed centroid when
	// no real position exists (PositionSourceIATA), or PositionSourceNone
	// when Lat/Lon is nil. Left empty (omitted) when positioned via the
	// neighbor-centroid estimate instead -- that is the distinct, already
	// self-describing Approx fallback, not part of this three-way
	// distinction (#381). Airport coordinates are a display fallback, not
	// proof that an observer's own GPS still exists -- ping score history
	// (preservePingDistanceWithoutGPS) relies on PositionSource != IATA to
	// tell the two apart.
	PositionSource PositionSource `json:"positionSource,omitempty"`
}

// PacketPathBranch is one station's route to a packet: how far it
// traveled to reach them (hop count taken straight from that
// observation's path_json, independent of how much of it resolved) and,
// where resolvable, each hop's name/role/lat/lon in path order.
type PacketPathBranch struct {
	Hops     int                 `json:"hops"`
	Points   []PacketPathPoint   `json:"points"`
	Observer *PacketPathObserver `json:"observer,omitempty"`
	SNR      *float64            `json:"snr,omitempty"`
	// SecondsAfterFirst is how long after the earliest-arriving
	// observation (see PacketPathResponse.First) this branch's own
	// deepest observation arrived, in seconds. Zero for First itself.
	// Omitted when either timestamp is unknown.
	SecondsAfterFirst *float64 `json:"secondsAfterFirst,omitempty"`
	// DistanceFromFirstKm is the great-circle distance between this
	// branch's own Observer and First's Observer. Zero for First itself.
	// Omitted when either station's position is unknown (including when
	// one or both are Approx -- an estimate compounding another estimate
	// isn't worth surfacing).
	DistanceFromFirstKm *float64 `json:"distanceFromFirstKm,omitempty"`
}

// TouchedAreaShape is one touched area's display label plus its
// configured boundary -- a real Polygon when the area was drawn as one,
// otherwise a bounding box (LatMin/LatMax/LonMin/LonMax), matching
// whichever AreaEntry (cmd/server/config.go) was configured with. Exactly
// one of Polygon or the LatMin.../LonMax... quartet is populated.
type TouchedAreaShape struct {
	Label   string       `json:"label"`
	Polygon [][2]float64 `json:"polygon,omitempty"`
	LatMin  *float64     `json:"latMin,omitempty"`
	LatMax  *float64     `json:"latMax,omitempty"`
	LonMin  *float64     `json:"lonMin,omitempty"`
	LonMax  *float64     `json:"lonMax,omitempty"`
}

// PacketPathResponse is every branch a packet is known to have reached --
// one per distinct observer, kept at that observer's own deepest
// observation -- used to draw the full flood spread on a map (the
// ping-bot reply's "View path" link), not just the single farthest route.
// First is the single EARLIEST-arriving observation across every station
// (regardless of observer or hop depth) -- the same "first observation
// wins" pick already used for a ping message's own meta line -- included
// separately since it approximates where the message entered the visible
// mesh, a landmark the deepest-first Branches ordering doesn't surface.
type PacketPathResponse struct {
	Hash     string             `json:"hash"`
	Branches []PacketPathBranch `json:"branches"`
	First    *PacketPathBranch  `json:"first,omitempty"`
	// TouchedAreas is every configured area any point or observer on this
	// path resolved to (deduped, alphabetized, uncapped -- unlike the
	// ping-bot reply's capped list, the map has room to show all of them),
	// each carrying its configured boundary so the map can shade it, not
	// just list it as text. Populated by routes.go's
	// annotatePacketPathTouchedAreas, not here: area resolution needs
	// config.Areas, not available at this SQL-only DB layer.
	TouchedAreas []TouchedAreaShape `json:"touchedAreas,omitempty"`
	// EstimatedAirtimeMs/AirtimeRelayCount are the LoRa Time-on-Air ×
	// distinct-relay-count estimate for this packet's whole flood --
	// same "score" formula as the Relay Airtime Share analytics metric
	// (issue #1768), applied to a single packet instead of aggregated
	// across a window. An ESTIMATE: relay count is inferred from the
	// union of every hearing station's resolved_path, not a literal
	// per-retransmission log, and assumes the configured/default LoRa
	// PHY preset. Populated by routes.go's annotatePacketPathAirtime
	// (needs the in-memory PacketStore, not available at this SQL-only
	// DB layer); omitted when the store doesn't have this transmission
	// in memory (evicted, or DB-only mode).
	EstimatedAirtimeMs *float64 `json:"estimatedAirtimeMs,omitempty"`
	AirtimeRelayCount  int      `json:"airtimeRelayCount,omitempty"`
	// TxID is the packet's transmissions.id -- the ingestor dedups on
	// hash (stmtGetTxByHash), so a packet hash always maps to exactly
	// one transmission row, however many observations (stations that
	// heard it) hang off it. Used by routes.go's annotatePacketPathAirtime
	// to look up the in-memory store's LoRa airtime estimate for this
	// packet; never serialized to the client, it's meaningless outside
	// the server process.
	TxID int64 `json:"-"`
}

// getPacketPath resolves every distinct station that observed a packet to
// its own branch: hop count and (where resolvable) relay names/positions
// in path order, plus that station's own position. A station can hear a
// packet more than once as flood copies arrive via different routes; only
// its deepest observation (by raw hop count, same "farthest leg"
// reasoning as the ping-bot reply -- see pingBotReply's doc comment) is
// kept, so each station contributes exactly one branch. Branches are
// returned deepest-first. The single earliest-arriving observation
// (usually 0 hops, close to the sender) is additionally surfaced via
// First, independent of which station it came from or how deep it was.
// maxEdgeKm is threaded straight through to nearestPositionedNeighbor's
// geo-sanity filter for the Approx position fallback (see its doc
// comment) -- pass Config.NeighborMaxEdgeKm().
// obsBranch is one candidate branch of a packet's path: the deepest-hop
// observation attributed to a single observer. Shared by getPacketPath
// (built from one hash's rows) and getPacketPathsBulk (built the same way,
// per hash, from a multi-hash result set) via parsePacketPathObsRow so the
// two can never parse a row differently.
type obsBranch struct {
	hops           int
	resolvedPath   []*string
	observerName   string
	observerPubkey string
	observerIATA   sql.NullString
	snr            sql.NullFloat64
	ts             int64 // unix epoch seconds of the observation that produced this branch's hops/resolvedPath; 0 if unknown
	obsID          int64 // observations.id -- a stable, monotonic DB identity used only to break ties deterministically (see packetPathReduction.fold); never displayed
}

// packetPathNodeInfo is the subset of a `nodes` row packet-path branch
// building needs. Named distinctly from store.go's topology-analytics
// nodeInfo (different fields, different purpose) to avoid colliding with it.
type packetPathNodeInfo struct {
	name string
	role string
	lat  *float64
	lon  *float64
}

// packetPathReduction accumulates one hash's observation rows into the
// deepest-hop branch per observer (best) and the single earliest-arriving
// branch overall (first), exactly as getPacketPath's original inline loop
// did. getPacketPathsBulk keeps one packetPathReduction per hash while
// scanning a combined multi-hash result set.
type packetPathReduction struct {
	best    map[string]*obsBranch
	first   *obsBranch
	firstTS int64
	txID    int64 // transmissions.id -- same value on every row for a given hash, captured for annotatePacketPathAirtime
}

func newPacketPathReduction() *packetPathReduction {
	return &packetPathReduction{best: make(map[string]*obsBranch)}
}

// fold's tie-breaks are deliberately explicit rather than relying on SQL
// row-scan order: "deepest wins" ties on equal hops by lowest obsID
// (observations.id), and "earliest wins" ties on equal timestamp the same
// way. obsID is a real, stable, monotonically-assigned DB identity (unlike
// scan order, which the query planner is free to vary between the
// single-hash query getPacketPath issues and the multi-hash query
// getPacketPathsBulk issues) -- so both paths pick the identical branch on
// a tie regardless of any difference in how their rows happen to arrive.
// This determinizes previously-undefined behavior; it does not preserve
// any order that was ever guaranteed before.
func (r *packetPathReduction) fold(key string, branch *obsBranch, tsValid bool, ts int64) {
	if existing, ok := r.best[key]; !ok ||
		branch.hops > existing.hops ||
		(branch.hops == existing.hops && branch.obsID < existing.obsID) {
		r.best[key] = branch
	}
	if tsValid && (r.first == nil ||
		ts < r.firstTS ||
		(ts == r.firstTS && branch.obsID < r.first.obsID)) {
		r.first, r.firstTS = branch, ts
	}
}

// parsePacketPathObsRow parses one row of the packet-path observations/
// transmissions join (getPacketPath and getPacketPathsBulk use the same
// column order, bulk with one leading `hash` column and both with a
// trailing `o.id` column) into an obsBranch and its best-map key. ok is
// false for rows that can't contribute a branch -- missing/unparsable
// path_json, or no attributable observer key/name -- matching the original
// tolerant per-row skip behavior; these are expected data shapes, not
// errors. obsID (observations.id) is carried through purely as a
// deterministic tie-break identity for packetPathReduction.fold -- never
// displayed, never used for lookup.
func parsePacketPathObsRow(obsKey, obsPubkey, obsName, obsIATA, pathJSON, resolvedPathJSON sql.NullString, snr sql.NullFloat64, ts sql.NullInt64, obsID int64) (branch *obsBranch, key string, ok bool) {
	if !pathJSON.Valid {
		return nil, "", false
	}
	var h []string
	if json.Unmarshal([]byte(pathJSON.String), &h) != nil {
		return nil, "", false
	}
	var resolvedPath []*string
	if resolvedPathJSON.Valid {
		resolvedPath = unmarshalResolvedPath(resolvedPathJSON.String)
	}
	key = obsKey.String
	if key == "" {
		key = obsName.String
	}
	if key == "" {
		return nil, "", false // no way to attribute this observation to a station
	}
	var tsVal int64
	if ts.Valid {
		tsVal = ts.Int64
	}
	branch = &obsBranch{
		hops: len(h), resolvedPath: resolvedPath,
		observerName: obsName.String, observerPubkey: strings.ToLower(strings.TrimSpace(obsPubkey.String)),
		observerIATA: obsIATA, snr: snr, ts: tsVal, obsID: obsID,
	}
	return branch, key, true
}

// collectPacketPathPubkeys returns every resolved-path pubkey and observer
// pubkey referenced by first and every branch in best -- the set that
// needs a bulk `nodes` position lookup.
func collectPacketPathPubkeys(first *obsBranch, best map[string]*obsBranch) map[string]bool {
	set := map[string]bool{}
	add := func(b *obsBranch) {
		if b == nil {
			return
		}
		for _, pk := range b.resolvedPath {
			if pk != nil && *pk != "" {
				set[*pk] = true
			}
		}
		// An observer is itself a mesh node -- if it has ever self-advertised
		// a GPS position, that's a more precise fix than its (often manually
		// typed, sometimes wrong or missing) configured IATA code. Folded
		// into the same batched lookup rather than a second query.
		if b.observerPubkey != "" {
			set[b.observerPubkey] = true
		}
	}
	add(first)
	for _, b := range best {
		add(b)
	}
	return set
}

// collectPacketPathNameFallback returns observer display names that need
// the by-name node fallback lookup -- any observer whose own pubkey lookup
// in nodeByPK didn't yield a position. See resolveNodesByName's caller for
// why: an MQTT-bridge-type observer (observed: openHop-Repeater firmware)
// can publish its status keyed by device name rather than pubkey.
func collectPacketPathNameFallback(first *obsBranch, best map[string]*obsBranch, nodeByPK map[string]packetPathNodeInfo) map[string]bool {
	needed := map[string]bool{}
	consider := func(b *obsBranch) {
		if b == nil || b.observerName == "" {
			return
		}
		if ni, ok := nodeByPK[b.observerPubkey]; ok && ni.lat != nil && ni.lon != nil {
			return
		}
		needed[b.observerName] = true
	}
	for _, b := range best {
		consider(b)
	}
	consider(first)
	return needed
}

// collectPacketPathFallbackCandidates returns every pubkey that would need
// the nearestPositionedNeighbor fallback -- every resolved-path pubkey
// without a position in nodeByPK, plus every observer pubkey without a
// position in nodeByPK, nodeByName, or its IATA code -- computed the exact
// same way buildPacketPathResponseFromReduction's buildBranch decides to
// call neighborLookup. Used only by the bulk path to pre-fetch the whole
// batch's neighbor estimates in one call; the single-hash path calls
// nearestPositionedNeighbor on demand instead and doesn't need this.
func collectPacketPathFallbackCandidates(first *obsBranch, best map[string]*obsBranch, nodeByPK, nodeByName map[string]packetPathNodeInfo) map[string]bool {
	needed := map[string]bool{}
	consider := func(b *obsBranch) {
		if b == nil {
			return
		}
		for _, pk := range b.resolvedPath {
			if pk == nil || *pk == "" {
				continue
			}
			if ni, ok := nodeByPK[*pk]; !ok || ni.lat == nil {
				needed[*pk] = true
			}
		}
		if b.observerName == "" {
			return
		}
		hasPos := false
		if ni, ok := nodeByPK[b.observerPubkey]; ok && ni.lat != nil && ni.lon != nil {
			hasPos = true
		} else if _, ok := nodeByName[b.observerName]; ok {
			hasPos = true
		} else if b.observerIATA.Valid {
			iata := strings.ToUpper(strings.TrimSpace(b.observerIATA.String))
			if _, ok := iataCoords[iata]; ok {
				hasPos = true
			}
		}
		if !hasPos && b.observerPubkey != "" {
			needed[b.observerPubkey] = true
		}
	}
	consider(first)
	for _, b := range best {
		consider(b)
	}
	return needed
}

// packetPathNodeLookupChunkSize bounds bind parameters per query for every
// chunked node lookup in this file (pubkey, name, and neighbor-candidate),
// matching the codebase's existing chunking convention (namesAndRolesForPubkeys,
// foreignFlagsForPubkeys in this same file).
const packetPathNodeLookupChunkSize = 499

// dedupPacketPathStrings returns s with duplicates removed, preserving
// first-occurrence order. Used to dedupe pubkeys/names before chunking so
// no chunk ever re-queries a value another chunk already covers -- the
// precondition every chunked lookup below relies on to keep per-chunk
// results non-overlapping and therefore trivially safe to merge.
func dedupPacketPathStrings(ss []string) []string {
	seen := make(map[string]bool, len(ss))
	out := make([]string, 0, len(ss))
	for _, s := range ss {
		if seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

// resolveNodesByPubkey bulk-resolves pubkeys against `nodes`, excluding the
// (0,0) sentinel position the same way GetNodesForScopeAdoption and
// geofilter.PassesFilter do. Input is deduped and chunked at
// packetPathNodeLookupChunkSize bind parameters per query -- the caller may
// pass an arbitrarily large pubkey set (e.g. getPacketPathsBulk's whole-batch
// union). If any chunk's query or scan fails, the entire call fails --
// (nil, error), never a partial map, even though earlier chunks may have
// already resolved cleanly; there is no cross-chunk aggregation logic
// needed beyond that abort, since each pubkey is confined to exactly one
// chunk (dedup happens before chunking) and therefore writes exactly one
// map entry regardless of chunk order. Shared by getPacketPath (which
// discards the error, preserving its existing tolerant-on-query-failure
// behavior unchanged) and getPacketPathsBulk (which propagates it, per the
// bulk helpers' explicit-error contract).
func (db *DB) resolveNodesByPubkey(pubkeys []string) (map[string]packetPathNodeInfo, error) {
	nodeByPK := make(map[string]packetPathNodeInfo, len(pubkeys))
	if len(pubkeys) == 0 {
		return nodeByPK, nil
	}
	unique := dedupPacketPathStrings(pubkeys)
	for i := 0; i < len(unique); i += packetPathNodeLookupChunkSize {
		end := i + packetPathNodeLookupChunkSize
		if end > len(unique) {
			end = len(unique)
		}
		chunk := unique[i:end]
		placeholders := make([]byte, 0, len(chunk)*2)
		args := make([]interface{}, len(chunk))
		for j, pk := range chunk {
			if j > 0 {
				placeholders = append(placeholders, ',')
			}
			placeholders = append(placeholders, '?')
			args[j] = pk
		}
		rows, err := db.conn.Query(
			"SELECT public_key, name, role, lat, lon FROM nodes WHERE public_key IN ("+string(placeholders)+")", args...)
		if err != nil {
			return nil, fmt.Errorf("packet path node lookup: %w", err)
		}
		scanErr := func() error {
			defer rows.Close()
			for rows.Next() {
				var pk string
				var name, role sql.NullString
				var lat, lon sql.NullFloat64
				if err := rows.Scan(&pk, &name, &role, &lat, &lon); err != nil {
					return fmt.Errorf("packet path node scan: %w", err)
				}
				ni := packetPathNodeInfo{name: name.String, role: role.String}
				if lat.Valid && lon.Valid && isValidNodePosition(lat.Float64, lon.Float64) {
					v1, v2 := lat.Float64, lon.Float64
					ni.lat, ni.lon = &v1, &v2
				}
				nodeByPK[pk] = ni
			}
			return rows.Err()
		}()
		if scanErr != nil {
			return nil, fmt.Errorf("packet path node iteration: %w", scanErr)
		}
	}
	return nodeByPK, nil
}

// resolveNodesByName bulk-resolves observer display names against `nodes`
// for observers whose pubkey lookup left them unpositioned (see
// collectPacketPathNameFallback). A name matching more than one positioned
// node is dropped entirely -- ambiguous, don't guess which one. Input is
// deduped and chunked at packetPathNodeLookupChunkSize bind parameters per
// query; ambiguity tracking (the `ambiguous` set) and the final delete pass
// both span the WHOLE call, not any one chunk, so a name whose matches were
// ever split across chunks (impossible today, since dedup confines each
// unique name to exactly one chunk, but the logic doesn't rely on that) is
// still detected correctly rather than only within its own chunk. Any
// chunk's query/scan failure fails the entire call -- (nil, error), never a
// partial map. Shared by getPacketPath (discards the error, preserving
// existing behavior) and getPacketPathsBulk (propagates it).
func (db *DB) resolveNodesByName(names []string) (map[string]packetPathNodeInfo, error) {
	nodeByName := make(map[string]packetPathNodeInfo, len(names))
	if len(names) == 0 {
		return nodeByName, nil
	}
	unique := dedupPacketPathStrings(names)
	ambiguous := map[string]bool{} // global across all chunks -- see func doc
	for i := 0; i < len(unique); i += packetPathNodeLookupChunkSize {
		end := i + packetPathNodeLookupChunkSize
		if end > len(unique) {
			end = len(unique)
		}
		chunk := unique[i:end]
		placeholders := make([]byte, 0, len(chunk)*2)
		args := make([]interface{}, len(chunk))
		for j, n := range chunk {
			if j > 0 {
				placeholders = append(placeholders, ',')
			}
			placeholders = append(placeholders, '?')
			args[j] = n
		}
		rows, err := db.conn.Query(
			"SELECT name, role, lat, lon FROM nodes WHERE name IN ("+string(placeholders)+") AND lat IS NOT NULL AND lon IS NOT NULL AND lat != 0 AND lon != 0", args...)
		if err != nil {
			return nil, fmt.Errorf("packet path name lookup: %w", err)
		}
		scanErr := func() error {
			defer rows.Close()
			for rows.Next() {
				var name, role sql.NullString
				var lat, lon sql.NullFloat64
				if err := rows.Scan(&name, &role, &lat, &lon); err != nil {
					return fmt.Errorf("packet path name scan: %w", err)
				}
				if !isValidNodePosition(lat.Float64, lon.Float64) {
					// The SQL filter above already excludes NULL/0,0; this
					// also catches out-of-range or NaN values the SQL
					// filter can't express (#381 review round 2, finding 3).
					continue
				}
				if _, exists := nodeByName[name.String]; exists {
					ambiguous[name.String] = true // >1 positioned node shares this name -- don't guess which one
					continue
				}
				v1, v2 := lat.Float64, lon.Float64
				nodeByName[name.String] = packetPathNodeInfo{role: role.String, lat: &v1, lon: &v2}
			}
			return rows.Err()
		}()
		if scanErr != nil {
			return nil, fmt.Errorf("packet path name iteration: %w", scanErr)
		}
	}
	for n := range ambiguous {
		delete(nodeByName, n)
	}
	return nodeByName, nil
}

// neighborEstimate mirrors nearestPositionedNeighbor's return values (minus
// ok, which becomes map membership in nearestPositionedNeighborsBulk). Name
// is carried for fidelity even though buildPacketPathResponseFromReduction
// never consumes it, matching nearestPositionedNeighbor's own callers today.
type neighborEstimate struct {
	Name             string
	Lat, Lon         float64
	ContributorCount int
	SpreadKm         float64
}

// buildPacketPathResponseFromReduction builds a PacketPathResponse from an
// already-reduced (best-per-observer, single first) set of branches for one
// hash, given already-resolved node position maps and a neighbor-estimate
// lookup. This is the single shared implementation of branch assembly,
// hop-point/observer position resolution, DistanceFromFirstKm, and sort
// order -- used identically by getPacketPath (single hash, maps resolved
// via a per-hash query, neighborLookup calling nearestPositionedNeighbor
// directly on demand, unchanged from before this refactor) and
// getPacketPathsBulk (many hashes, maps resolved via one batched query
// across the whole request, neighborLookup reading a pre-fetched map so no
// per-point query happens here). Changing this function changes both paths
// identically -- they cannot silently diverge.
func buildPacketPathResponseFromReduction(
	hash string,
	txID int64,
	first *obsBranch,
	best map[string]*obsBranch,
	nodeByPK map[string]packetPathNodeInfo,
	nodeByName map[string]packetPathNodeInfo,
	neighborLookup func(pubkey string) (neighborEstimate, bool),
) *PacketPathResponse {
	resp := &PacketPathResponse{Hash: hash, Branches: []PacketPathBranch{}, TxID: txID}
	if len(best) == 0 {
		return resp
	}

	buildBranch := func(b *obsBranch) PacketPathBranch {
		branch := PacketPathBranch{Hops: b.hops, Points: []PacketPathPoint{}}
		for _, pk := range b.resolvedPath {
			if pk == nil || *pk == "" {
				continue
			}
			ni := nodeByPK[*pk]
			name := ni.name
			if name == "" {
				name = *pk
			}
			point := PacketPathPoint{PublicKey: *pk, Name: name, Role: ni.role, Lat: ni.lat, Lon: ni.lon}
			if point.Lat == nil {
				// Last resort: this node has never itself reported a
				// position -- borrow a weighted centroid of its
				// positioned neighbors instead, clearly flagged as
				// approximate rather than a real fix.
				if est, ok := neighborLookup(*pk); ok {
					lat, lon := est.Lat, est.Lon
					point.Lat, point.Lon, point.Approx, point.ApproxNeighborCount = &lat, &lon, true, est.ContributorCount
					if est.ContributorCount > 1 {
						s := est.SpreadKm
						point.ApproxSpreadKm = &s
					}
				}
			}
			branch.Points = append(branch.Points, point)
		}
		if b.observerName != "" {
			obs := &PacketPathObserver{Name: b.observerName, PublicKey: b.observerPubkey}
			if b.observerIATA.Valid {
				obs.IATA = strings.ToUpper(strings.TrimSpace(b.observerIATA.String))
			}
			// Prefer the observer's own self-advertised GPS (same source as
			// /api/observers and the Wardriving tab), falling back to a
			// name match against `nodes` (some bridge-type observers --
			// seen on openHop-Repeater firmware -- publish their MQTT
			// status keyed by device name rather than mesh pubkey, so the
			// pubkey lookup above never finds their real, positioned node
			// row), and only then the configured IATA code -- which only
			// covers a fixed list of real airports plus a handful of
			// hand-added local codes, so a custom/regional code an
			// operator typed in (or a typo) falls through it even when
			// the node itself knows exactly where it is.
			if ni, ok := nodeByPK[b.observerPubkey]; ok && ni.role != "" {
				obs.Role = ni.role
			} else if ni, ok := nodeByName[b.observerName]; ok && ni.role != "" {
				obs.Role = ni.role
			}
			if ni, ok := nodeByPK[b.observerPubkey]; ok && ni.lat != nil && ni.lon != nil {
				obs.Lat, obs.Lon = ni.lat, ni.lon
				obs.PositionSource = PositionSourceReal
			} else if ni, ok := nodeByName[b.observerName]; ok {
				obs.Lat, obs.Lon = ni.lat, ni.lon
				obs.PositionSource = PositionSourceReal
			} else if obs.IATA != "" {
				if coord, ok := iataCoords[obs.IATA]; ok {
					lat, lon := coord.Lat, coord.Lon
					obs.Lat, obs.Lon = &lat, &lon
					obs.PositionSource = PositionSourceIATA
				}
			}
			if obs.Lat == nil && b.observerPubkey != "" {
				// Last resort, same as the hop-point fallback above: no
				// position of its own anywhere, so borrow a weighted
				// centroid of its positioned neighbors, flagged as approximate.
				// PositionSource is deliberately left unset here (see its
				// doc comment) -- Approx already self-describes this case.
				if est, ok := neighborLookup(b.observerPubkey); ok {
					lat, lon := est.Lat, est.Lon
					obs.Lat, obs.Lon, obs.Approx, obs.ApproxNeighborCount = &lat, &lon, true, est.ContributorCount
					if est.ContributorCount > 1 {
						s := est.SpreadKm
						obs.ApproxSpreadKm = &s
					}
				}
			}
			if obs.Lat == nil {
				obs.PositionSource = PositionSourceNone
			}
			branch.Observer = obs
		}
		if b.snr.Valid {
			v := b.snr.Float64
			branch.SNR = &v
		}
		if b.ts > 0 && first != nil && first.ts > 0 {
			d := float64(b.ts - first.ts)
			branch.SecondsAfterFirst = &d
		}
		return branch
	}

	// Build First first so its Observer position is known before computing
	// every other branch's DistanceFromFirstKm against it.
	var firstLat, firstLon *float64
	if first != nil {
		fb := buildBranch(first)
		if fb.Observer != nil && !fb.Observer.Approx {
			firstLat, firstLon = fb.Observer.Lat, fb.Observer.Lon
		}
		if firstLat != nil {
			zero := 0.0
			fb.DistanceFromFirstKm = &zero
		}
		resp.First = &fb
	}

	// best's map iteration order is randomized by Go -- build in a
	// deterministic order first (sorted by the observer key: pubkey, or
	// display name when no pubkey, the same identity parsePacketPathObsRow
	// grouped observations by) so the stable sort below has a reproducible
	// starting order to preserve on a Hops tie.
	keys := make([]string, 0, len(best))
	for k := range best {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		branch := buildBranch(best[k])
		if firstLat != nil && branch.Observer != nil && !branch.Observer.Approx && branch.Observer.Lat != nil {
			d := haversineKm(*branch.Observer.Lat, *branch.Observer.Lon, *firstLat, *firstLon)
			branch.DistanceFromFirstKm = &d
		}
		resp.Branches = append(resp.Branches, branch)
	}
	// SliceStable, not Slice: two branches tied on Hops keep their
	// deterministic build order above (observer-key ascending) rather than
	// an arbitrary one. This determinizes previously-undefined ordering; it
	// does not preserve any order that was ever guaranteed before.
	sort.SliceStable(resp.Branches, func(i, j int) bool { return resp.Branches[i].Hops > resp.Branches[j].Hops })

	return resp
}

// getPacketPath takes the caller's immutable operator policy explicitly;
// shared DB handles never hold mutable instance configuration. There is
// deliberately no always-estimating exported wrapper: a caller that did
// not state a policy would bypass the operator's #315 setting.
func (db *DB) getPacketPath(hash string, maxEdgeKm float64, estimatesEnabled bool) (*PacketPathResponse, error) {
	return db.getVisiblePacketPath(hash, maxEdgeKm, estimatesEnabled, nil)
}

// getVisiblePacketPath is getPacketPath for /api/packets/{hash}/path (#1023
// M2): a hidden identity's hop is left out like a hop that did not resolve
// (the branch keeps its hop count), an observation heard by a hidden
// identity is left out whole, and a visible hop's estimated position is
// not taken from a hidden neighbour. A nil hidden keeps everything.
func (db *DB) getVisiblePacketPath(hash string, maxEdgeKm float64, estimatesEnabled bool, hidden *hiddenPredicate) (*PacketPathResponse, error) {
	if !db.hasResolvedPath() {
		return nil, fmt.Errorf("resolved_path not available on this server")
	}
	var querySQL string
	if db.isV3() {
		querySQL = `SELECT obs.rowid, obs.id, obs.name, obs.iata, o.path_json, o.resolved_path, o.snr, o.rssi, o.direction, o.timestamp, t.id, o.id
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx
			WHERE t.hash = ?`
	} else {
		querySQL = `SELECT o.observer_id, o.observer_id, o.observer_name, NULL, o.path_json, o.resolved_path, o.snr, o.rssi, o.direction, o.timestamp, t.id, o.id
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			WHERE t.hash = ?`
	}
	rows, err := db.conn.Query(querySQL, strings.ToLower(hash))
	if err != nil {
		return nil, fmt.Errorf("packet path query: %w", err)
	}
	defer rows.Close()

	red := newPacketPathReduction()
	for rows.Next() {
		var obsKey, obsPubkey, obsName, obsIATA, pathJSON, resolvedPathJSON, direction sql.NullString
		var snr, rssi sql.NullFloat64
		var ts sql.NullInt64
		var rowTxID sql.NullInt64
		var obsID int64
		if err := rows.Scan(&obsKey, &obsPubkey, &obsName, &obsIATA, &pathJSON, &resolvedPathJSON, &snr, &rssi, &direction, &ts, &rowTxID, &obsID); err != nil {
			continue
		}
		if rowTxID.Valid {
			red.txID = rowTxID.Int64
		}
		branch, key, ok := parsePacketPathObsRow(obsKey, obsPubkey, obsName, obsIATA, pathJSON, resolvedPathJSON, measuredSNR(snr, rssi, direction.String), ts, obsID)
		if !ok {
			continue
		}
		// A hidden identity that is also an observer is left out whole,
		// as filterPingScorePath drops its branch: its key and exact
		// position must not be served as the observer.
		if hidden.hidesIdentity(branch.observerPubkey, branch.observerName) {
			continue
		}
		branch.resolvedPath = hidden.redactPath(branch.resolvedPath)
		red.fold(key, branch, ts.Valid, ts.Int64)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("packet path iteration: %w", err)
	}

	if len(red.best) == 0 {
		return &PacketPathResponse{Hash: hash, Branches: []PacketPathBranch{}, TxID: red.txID}, nil
	}
	hiddenNeighbour := hidden.hidesNeighbour()

	pubkeySet := collectPacketPathPubkeys(red.first, red.best)
	pubkeys := make([]string, 0, len(pubkeySet))
	for pk := range pubkeySet {
		pubkeys = append(pubkeys, pk)
	}
	// Error discarded here on purpose -- preserves getPacketPath's existing
	// tolerant-on-query-failure behavior (a failed lookup just leaves
	// positions unresolved, same as before this refactor). getPacketPathsBulk
	// propagates this same helper's error instead; see its own call site.
	nodeByPK, _ := db.resolveNodesByPubkey(pubkeys)

	nameFallbackSet := collectPacketPathNameFallback(red.first, red.best, nodeByPK)
	names := make([]string, 0, len(nameFallbackSet))
	for n := range nameFallbackSet {
		names = append(names, n)
	}
	nodeByName, _ := db.resolveNodesByName(names) // discarded for the same reason as above

	neighborLookup := func(pk string) (neighborEstimate, bool) {
		if !estimatesEnabled {
			return neighborEstimate{}, false
		}
		_, nLat, nLon, nCount, nSpread, ok := db.nearestVisiblePositionedNeighbor(pk, maxEdgeKm, hiddenNeighbour)
		if !ok {
			return neighborEstimate{}, false
		}
		return neighborEstimate{Lat: nLat, Lon: nLon, ContributorCount: nCount, SpreadKm: nSpread}, true
	}

	return buildPacketPathResponseFromReduction(hash, red.txID, red.first, red.best, nodeByPK, nodeByName, neighborLookup), nil
}

// EstimateMaxEdgeKm is the geo-sanity threshold nearestPositionedNeighbor's
// callers pass -- deliberately much tighter than Config.NeighborMaxEdgeKm()
// (500km, default), which governs a different, coarser question (see
// nearestPositionedNeighbor's doc comment for the real-world case that
// motivated this). Genuine LoRa RF adjacency rarely exceeds a few tens of
// km, so 30km errs toward excluding a real-but-unusually-long neighbor
// link over including an MQTT-bridge artifact that happens to have
// accumulated a large edge count.
const EstimateMaxEdgeKm = 30.0

// nearestPositionedNeighbor estimates pubkey's position from its
// neighbor_edges neighbors that themselves have a real, known position,
// for use as an approximate stand-in when pubkey has none of its own --
// e.g. a node that's never advertised a GPS fix, but is almost
// certainly physically near wherever its neighbors are. Weighted by
// each edge's observation count (a neighbor seen relaying to/from
// pubkey many times pulls the estimate harder than one seen once), so
// with several positioned neighbors this settles somewhere among them
// rather than collapsing onto a single neighbor's exact coordinates --
// each neighbor's OWN position is a real, precise fix; only pubkey's
// position relative to them is unknown, so more of them narrows it
// down. With exactly one positioned neighbor this is identical to
// using that neighbor's position outright.
//
// contributorCount is how many positioned neighbors fed the estimate,
// and spreadKm is the widest distance between any two of them (0 when
// there's only one) -- together a rough confidence signal callers can
// use to size an "uncertainty" marker: more contributors that broadly
// agree (small spread) means a tighter estimate than a single neighbor
// or several that disagree (large spread).
//
// maxEdgeKm geo-sanity-filters the candidate pool before averaging:
// neighbor_edges isn't purely RF adjacency -- it also carries
// observer↔last-hop edges (cmd/ingestor/neighbor_builder.go), and an
// MQTT-bridged remote observer can be genuinely hundreds of km from a
// repeater it merely "heard" over the bridge, not next to it. Anchored
// on the single highest-weight (most-observed) candidate as the most
// trustworthy data point, any other candidate further than maxEdgeKm
// from it is dropped before the centroid/spread math runs -- otherwise
// one rare distant outlier both skews the estimate and inflates
// spreadKm into something like "800km", which reads as "this whole
// estimate is garbage" when in practice the real local neighbors
// dominate by weight.
//
// Callers pass EstimateMaxEdgeKm, NOT Config.NeighborMaxEdgeKm() (500km) --
// that default is tuned for deciding which edges are implausible enough to
// exclude from the general-purpose NeighborGraph entirely, a much coarser
// question than "is this specific candidate close enough to trust for a
// single-point position estimate". A real case (dborup, #Bornholm test
// repeater) showed why 500km is far too loose here: the correct anchor
// (DK_Bornholm_Olsker, on the island) had a Swedish MQTT-bridge neighbor
// 177km away with a MASSIVE accumulated count (6403, vs the anchor's
// 11917) -- big enough on its own to drag the weighted centroid out into
// the sea between Bornholm and Sweden. Genuine LoRa RF range rarely
// exceeds a few tens of km even with favorable terrain, so a much tighter
// cap catches this class of bug. maxEdgeKm <= 0 disables the filter.
//
// Returns ok=false when pubkey has no neighbor with a position at all.
func (db *DB) nearestPositionedNeighbor(pubkey string, maxEdgeKm float64) (name string, lat, lon float64, contributorCount int, spreadKm float64, ok bool) {
	return db.nearestVisiblePositionedNeighbor(pubkey, maxEdgeKm, nil)
}

// nearestVisiblePositionedNeighbor is nearestPositionedNeighbor with the
// neighbours for which hidden(lowercase pubkey, stored name) is true dropped
// before the anchor and centroid are chosen, so a hidden identity's position
// never shapes a visible node's estimate (#1005). A nil hidden keeps all.
// It is the tuple form of positionEstimateFor, which the observer placement
// reads for its contributors (#1197).
func (db *DB) nearestVisiblePositionedNeighbor(pubkey string, maxEdgeKm float64, hidden func(pubkey, name string) bool) (name string, lat, lon float64, contributorCount int, spreadKm float64, ok bool) {
	est, ok := db.positionEstimateFor(pubkey, maxEdgeKm, hidden)
	if !ok {
		return "", 0, 0, 0, 0, false
	}
	return est.firstName(), est.Lat, est.Lon, len(est.Contributors), est.SpreadKm, true
}

// estimateContributor is one positioned neighbour of a position estimate
// (#1197): its key and stored name as the nodes row has them, its own
// public position and the neighbour_edges count that weights it.
type estimateContributor struct {
	Pubkey, Name string
	Lat, Lon     float64
	Count        int
}

// positionEstimate is a neighbour-centroid estimate: the weighted mean, the
// widest distance between two contributors, and the contributors that made
// it, strongest (highest count) first. Internal only: the node APIs serve
// the tuple (neighborEstimate), the observer placement only what #1197
// allows (never Lat/Lon, the raw estimate).
type positionEstimate struct {
	Lat, Lon, SpreadKm float64
	Contributors       []estimateContributor
}

// firstName is the name of the strongest contributor that has one, "" when
// none has: the name the tuple wrappers (nearestVisiblePositionedNeighbor,
// nearestPositionedNeighborsBulk) have always returned, so an unnamed
// strongest neighbour does not blank it (#1201 review N1).
func (e positionEstimate) firstName() string {
	for _, c := range e.Contributors {
		if c.Name != "" {
			return c.Name
		}
	}
	return ""
}

// estimateWeight is a contributor's weight: its edge count, at least 1.
func estimateWeight(count int) float64 {
	if count <= 0 {
		return 1
	}
	return float64(count)
}

// estimateFromCandidates is the one estimator both the single and the bulk
// query feed (#1197): cands are the positioned, visible neighbours in
// count DESC, neighbour ASC order. The strongest is the geo-sanity anchor
// (always kept); one beyond maxEdgeKm of it is dropped (maxEdgeKm <= 0
// keeps all); the rest give the count-weighted mean and the spread. ok is
// false without candidates. cands is not modified.
func estimateFromCandidates(cands []estimateContributor, maxEdgeKm float64) (positionEstimate, bool) {
	if len(cands) == 0 {
		return positionEstimate{}, false
	}
	contributors := make([]estimateContributor, 0, len(cands))
	anchor := cands[0]
	for i, c := range cands {
		if i > 0 && maxEdgeKm > 0 && haversineKm(anchor.Lat, anchor.Lon, c.Lat, c.Lon) > maxEdgeKm {
			continue
		}
		contributors = append(contributors, c)
	}
	var sumLat, sumLon, sumWeight float64
	for _, c := range contributors {
		w := estimateWeight(c.Count)
		sumLat += c.Lat * w
		sumLon += c.Lon * w
		sumWeight += w
	}
	var spread float64
	for i := 0; i < len(contributors); i++ {
		for j := i + 1; j < len(contributors); j++ {
			if d := haversineKm(contributors[i].Lat, contributors[i].Lon, contributors[j].Lat, contributors[j].Lon); d > spread {
				spread = d
			}
		}
	}
	return positionEstimate{Lat: sumLat / sumWeight, Lon: sumLon / sumWeight, SpreadKm: spread, Contributors: contributors}, true
}

// positionEstimateFor is the estimate for one pubkey: its top 20 edges by
// count (neighbour ASC on a tie), the positioned ones, without those
// hidden(lowercase pubkey, stored name) hides, through
// estimateFromCandidates. ok is false without a positioned neighbour.
func (db *DB) positionEstimateFor(pubkey string, maxEdgeKm float64, hidden func(pubkey, name string) bool) (positionEstimate, bool) {
	pk := strings.ToLower(strings.TrimSpace(pubkey))
	if pk == "" {
		return positionEstimate{}, false
	}
	// Secondary sort `neighbor ASC` is a deterministic tie-break for
	// candidates with exactly equal count -- previously undefined (whichever
	// row SQLite happened to return first), which meant this single-item
	// query and nearestPositionedNeighborsBulk's differently-shaped
	// per-target window query weren't guaranteed to pick the same top-20 on
	// a tie. This determinizes it; it does not preserve any order that was
	// ever guaranteed before. Both queries must stay in lockstep here.
	rows, err := db.conn.Query(`
		SELECT CASE WHEN node_a = ? THEN node_b ELSE node_a END AS neighbor, count
		FROM neighbor_edges
		WHERE node_a = ? OR node_b = ?
		ORDER BY count DESC, neighbor ASC
		LIMIT 20`, pk, pk, pk)
	if err != nil {
		return positionEstimate{}, false
	}
	var edges []estimateEdge
	for rows.Next() {
		var e estimateEdge
		if rows.Scan(&e.neighbor, &e.count) == nil {
			edges = append(edges, e)
		}
	}
	rows.Close()
	if len(edges) == 0 {
		return positionEstimate{}, false
	}

	placeholders := make([]byte, 0, len(edges)*2)
	args := make([]interface{}, len(edges))
	for i, e := range edges {
		if i > 0 {
			placeholders = append(placeholders, ',')
		}
		placeholders = append(placeholders, '?')
		args[i] = e.neighbor
	}
	posByPK := make(map[string]estimatePos, len(edges))
	nodeRows, err := db.conn.Query(
		"SELECT public_key, name, lat, lon FROM nodes WHERE public_key IN ("+string(placeholders)+") AND lat IS NOT NULL AND lon IS NOT NULL AND lat != 0 AND lon != 0", args...)
	if err == nil {
		for nodeRows.Next() {
			var candPK string
			var candName sql.NullString
			var candLat, candLon float64
			if nodeRows.Scan(&candPK, &candName, &candLat, &candLon) == nil {
				posByPK[candPK] = estimatePos{name: candName.String, lat: candLat, lon: candLon}
			}
		}
		nodeRows.Close()
	}
	return estimateFromCandidates(estimateCandidates(edges, posByPK, hidden), maxEdgeKm)
}

// estimateEdge is one ranked neighbour_edges row of an estimate query.
type estimateEdge struct {
	neighbor string
	count    int
}

// estimatePos is a candidate neighbour's nodes row.
type estimatePos struct {
	name     string
	lat, lon float64
}

// estimateCandidates keeps, in edge order, the edges whose neighbour has a
// position and is not hidden: the input of estimateFromCandidates.
func estimateCandidates(edges []estimateEdge, posByPK map[string]estimatePos, hidden func(pubkey, name string) bool) []estimateContributor {
	var out []estimateContributor
	for _, e := range edges {
		p, found := posByPK[e.neighbor]
		if !found || (hidden != nil && hidden(strings.ToLower(e.neighbor), p.name)) {
			continue
		}
		out = append(out, estimateContributor{Pubkey: e.neighbor, Name: p.name, Lat: p.lat, Lon: p.lon, Count: e.count})
	}
	return out
}

// channelHashIndex is the ingestor's partial index
// transmissions(channel_hash) WHERE payload_type = 5 (cmd/ingestor/db.go).
const channelHashIndex = "idx_tx_channel_hash"

// channelRegionSQL tests transmission membership, never observation count.
// Both the aggregate and representative-message query use this predicate.
// Numbered SQLite parameters let those two predicates bind the SAME region
// arguments without duplicating the argument slice. Aliases/placeholders are
// constructed by this package; user-provided region codes are bound values.
func channelRegionSQL(v3 bool, txAlias, regionPlaceholder string) string {
	placeholders := make([]string, strings.Count(regionPlaceholder, "?"))
	for i := range placeholders {
		placeholders[i] = "?" + strconv.Itoa(i+1)
	}
	observerJoin := "obs.id = o.observer_id"
	if v3 {
		observerJoin = "obs.rowid = o.observer_idx"
	}
	return fmt.Sprintf(`EXISTS (
		SELECT 1 FROM observations o
		JOIN observers obs ON %s
		WHERE o.transmission_id = %s.id
		AND UPPER(TRIM(obs.iata)) IN (%s)
	)`, observerJoin, txAlias, strings.Join(placeholders, ","))
}

// channelsSQL is GetChannels' query: every decrypted channel (payload_type 5,
// channel_hash set and not enc_*) with its message count, last activity and
// the decoded_json of its newest message. regionPlaceholder is "" for all
// regions, else one "?" per region code; v3 picks the observer join.
//
// pinned adds INDEXED BY channelHashIndex to both transmissions references:
// the outer scan and the correlated sample subquery (issue #100). That is
// the plan SQLite chooses itself once ANALYZE statistics exist - the outer
// scan walks the index in channel_hash order, so GROUP BY needs no temp
// B-tree, and each sample lookup is a channel_hash=? search. Neither binary
// runs ANALYZE (on a 5 GB database it holds the write lock for ~65 s, PR
// #106), and without statistics SQLite takes idx_transmissions_payload_type
// for the outer scan, and for the subquery too when the payload_type index is
// the newer one, which then visits every GRP_TXT row once per channel.
//
// The partial index is only usable when the WHERE clause itself contains its
// predicate "payload_type = 5", so the payload_type index cannot be avoided
// with a unary + here (the nodeAdvertScanSQL technique): "+payload_type = 5"
// no longer implies the index predicate and SQLite falls back to full table
// scans. Pinning changes the plan only; rows, order and values are those of
// the unpinned query (TestGetChannels_PinnedMatchesUnpinned).
func channelsSQL(v3 bool, regionPlaceholder string, pinned bool) string {
	hint := ""
	if pinned {
		hint = " INDEXED BY " + channelHashIndex
	}
	if regionPlaceholder == "" {
		return fmt.Sprintf(`SELECT channel_hash,
				COUNT(*) AS msg_count,
				MAX(first_seen) AS last_activity,
				MIN(first_seen) AS oldest,
				(SELECT t2.decoded_json FROM transmissions t2%[1]s
				 WHERE t2.channel_hash = t.channel_hash AND t2.payload_type = 5
				 ORDER BY t2.first_seen DESC LIMIT 1) AS sample_json
			FROM transmissions t%[1]s
			WHERE payload_type = 5
			AND channel_hash IS NOT NULL
			AND channel_hash NOT LIKE 'enc_%%'
			GROUP BY channel_hash
			ORDER BY last_activity DESC`, hint)
	}
	return fmt.Sprintf(`SELECT t.channel_hash,
			COUNT(*) AS msg_count,
			MAX(t.first_seen) AS last_activity,
			MIN(t.first_seen) AS oldest,
			(SELECT t2.decoded_json FROM transmissions t2%[1]s
			 WHERE t2.channel_hash = t.channel_hash AND t2.payload_type = 5
			 AND %[3]s
			 ORDER BY t2.first_seen DESC LIMIT 1) AS sample_json
		FROM transmissions t%[1]s
		WHERE t.payload_type = 5
		AND t.channel_hash IS NOT NULL
		AND t.channel_hash NOT LIKE 'enc_%%'
		AND %[2]s
		GROUP BY t.channel_hash
		ORDER BY last_activity DESC`, hint, channelRegionSQL(v3, "t", regionPlaceholder), channelRegionSQL(v3, "t2", regionPlaceholder))
}

// GetChannels returns channel list from GRP_TXT packets.
// Queries transmissions directly (not a VIEW) to avoid observation-level
// duplicates that could cause stale lastMessage when an older message has
// a later re-observation timestamp.
func (db *DB) GetChannels(region ...string) ([]map[string]interface{}, error) {
	regionParam := ""
	if len(region) > 0 {
		regionParam = region[0]
	}
	key := channelsRegionKey(regionParam)
	e, err := db.channelsCache.load(key, db.channelsMissFunc("channels", key), func() (*channelListEntry, error) {
		return db.queryChannels(key)
	})
	if err != nil {
		return nil, err
	}
	return e.channels, nil
}

// queryChannels runs the GetChannels query for a normalized region key.
func (db *DB) queryChannels(key string) (*channelListEntry, error) {
	regionCodes := normalizeRegionCodes(key)
	regionPlaceholder := ""
	args := make([]interface{}, 0, len(regionCodes))
	if len(regionCodes) > 0 {
		placeholders := make([]string, len(regionCodes))
		for i, code := range regionCodes {
			placeholders[i] = "?"
			args = append(args, code)
		}
		regionPlaceholder = strings.Join(placeholders, ",")
	}

	if db.channelsQueryHook != nil {
		if err := db.channelsQueryHook("channels", key); err != nil {
			return nil, err
		}
	}
	// Pinned to channelHashIndex first; INDEXED BY fails at prepare time
	// (before any row is read) when that index is missing or unusable, and
	// then the unpinned query - the pre-pinning SQL - runs instead.
	rows, err := db.conn.Query(channelsSQL(db.isV3(), regionPlaceholder, true), args...)
	if err != nil {
		if db.channelsPinFallbacks.Add(1) == 1 {
			log.Printf("[db] GetChannels: %s not usable (%v); using the unpinned query", channelHashIndex, err)
		}
		rows, err = db.conn.Query(channelsSQL(db.isV3(), regionPlaceholder, false), args...)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	it := db.channelsRows("channels", rows)

	var listRows []channelListRow
	for it.Next() {
		var chHash, lastActivity, oldest, sampleJSON sql.NullString
		var msgCount int
		if err := it.Scan(&chHash, &msgCount, &lastActivity, &oldest, &sampleJSON); err != nil {
			continue
		}
		channelName := nullStr(chHash)
		if channelName == "" {
			continue
		}

		var lastMessage, lastSender interface{}
		if sampleJSON.Valid {
			var decoded map[string]interface{}
			if json.Unmarshal([]byte(sampleJSON.String), &decoded) == nil {
				if text, ok := decoded["text"].(string); ok && text != "" {
					idx := strings.Index(text, ": ")
					if idx > 0 {
						lastMessage = text[idx+2:]
					} else {
						lastMessage = text
					}
					if sender, ok := decoded["sender"].(string); ok {
						lastSender = sender
					}
				}
			}
		}

		listRows = append(listRows, channelListRow{
			name: channelName, lastMessage: lastMessage, lastSender: lastSender,
			count: msgCount, lastActivity: nullStr(lastActivity), oldest: nullStr(oldest),
		})
	}
	// A step that fails part-way ends the loop like the last row does; the
	// truncated list must not be returned (and cached) as a success.
	if err := it.Err(); err != nil {
		return nil, err
	}
	if db.channelPictures != nil {
		listRows = db.addChannelPictures(listRows, regionPlaceholder, args)
	}

	// Grown by append as on master: the cache tests rely on the same
	// spare capacity (channels_cache_append_test.go).
	channels := make([]map[string]interface{}, 0)
	for _, r := range listRows {
		channels = append(channels, map[string]interface{}{
			"hash": r.name, "name": r.name,
			"lastMessage": r.lastMessage, "lastSender": r.lastSender,
			"messageCount": r.count, "lastActivity": r.lastActivity,
			"oldestMessage": r.oldest,
		})
	}
	return &channelListEntry{channels: channels}, nil
}

// channelListRow is one /api/channels entry of a readable channel while
// the list is built. lastMessage, lastSender, lastActivity and oldest hold
// a string or nil (JSON null), and name the value of nullStr: exactly the
// values the list's map carries, so its JSON is unchanged (#1383).
type channelListRow struct {
	name                    interface{}
	lastMessage, lastSender interface{}
	count                   int
	lastActivity, oldest    interface{}
}

// refreshChannelPictures brings the picture index up to date; false (the
// first failure logged) means the caller lists text messages only.
func (db *DB) refreshChannelPictures() bool {
	if err := db.channelPictures.refresh(db.conn); err != nil {
		if db.channelPicturesErrs.Add(1) == 1 {
			log.Printf("[db] channel pictures: %v; listing text messages only", err)
		}
		return false
	}
	return true
}

// addChannelPictures (#1986) counts each channel's pictures into the
// channel list: messageCount, lastActivity, oldestMessage and, when a
// picture is the newest message, lastMessage ("im4:…") and lastSender. A
// channel that has only pictures is added. With a region, only pictures
// heard there count, as for text.
func (db *DB) addChannelPictures(channels []channelListRow, regionPlaceholder string, regionArgs []interface{}) []channelListRow {
	idx := db.channelPictures
	if !db.refreshChannelPictures() {
		return channels
	}
	var keep map[int64]bool
	if regionPlaceholder != "" {
		keep = map[int64]bool{}
		q := `SELECT t.id FROM transmissions t
			WHERE t.id IN (SELECT value FROM json_each(?` + strconv.Itoa(len(regionArgs)+1) + `))
			AND ` + channelRegionSQL(db.isV3(), "t", regionPlaceholder)
		args := append(regionArgs[:len(regionArgs):len(regionArgs)], idx.allIDs())
		rows, err := db.conn.Query(q, args...)
		if err != nil {
			if db.channelPicturesErrs.Add(1) == 1 {
				log.Printf("[db] channel pictures: %v; listing text messages only", err)
			}
			return channels
		}
		for rows.Next() {
			var id int64
			if rows.Scan(&id) == nil {
				keep[id] = true
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return channels
		}
	}
	sums := idx.summaries(keep)
	if len(sums) == 0 {
		return channels
	}
	str := func(v interface{}) string { s, _ := v.(string); return s }
	pos := make(map[string]int, len(channels))
	for i, c := range channels {
		// A row stored before the ingestor's casing migration says "public";
		// its pictures are indexed as "Public".
		pos[normalizeChannelName(str(c.name))] = i
	}
	names := make([]string, 0, len(sums))
	for ch := range sums {
		names = append(names, ch)
	}
	sort.Strings(names) // a fixed order for channels with equal times
	for _, ch := range names {
		p := sums[ch]
		i, ok := pos[ch]
		if !ok {
			channels = append(channels, channelListRow{
				name: ch, lastMessage: p.lastText, lastSender: p.lastSender,
				count: p.count, lastActivity: p.lastActivity, oldest: p.oldest,
			})
			continue
		}
		c := &channels[i]
		c.count += p.count
		if p.lastActivity > str(c.lastActivity) {
			c.lastActivity, c.lastMessage, c.lastSender = p.lastActivity, p.lastText, p.lastSender
		}
		if old := str(c.oldest); old == "" || p.oldest < old {
			c.oldest = p.oldest
		}
	}
	sort.SliceStable(channels, func(a, b int) bool {
		return str(channels[a].lastActivity) > str(channels[b].lastActivity)
	})
	return channels
}

// channelsMissFunc returns the channelsMissHook call for one lookup, or nil.
func (db *DB) channelsMissFunc(kind, key string) func() {
	if db.channelsMissHook == nil {
		return nil
	}
	return func() { db.channelsMissHook(kind, key) }
}

// GetEncryptedChannels returns channels where all messages are undecryptable (no key).
// Uses channel_hash column (prefixed with 'enc_') for fast grouped queries.
func (db *DB) GetEncryptedChannels(region ...string) ([]map[string]interface{}, error) {
	regionParam := ""
	if len(region) > 0 {
		regionParam = region[0]
	}
	key := channelsRegionKey(regionParam)
	e, err := db.encChannelsCache.load(key, db.channelsMissFunc("encrypted", key), func() (*channelListEntry, error) {
		return db.queryEncryptedChannels(key)
	})
	if err != nil {
		return nil, err
	}
	return e.channels, nil
}

// queryEncryptedChannels runs the GetEncryptedChannels query for a
// normalized region key.
func (db *DB) queryEncryptedChannels(key string) (*channelListEntry, error) {
	regionCodes := normalizeRegionCodes(key)

	var querySQL string
	args := make([]interface{}, 0, len(regionCodes))

	if len(regionCodes) > 0 {
		placeholders := make([]string, len(regionCodes))
		for i, code := range regionCodes {
			placeholders[i] = "?"
			args = append(args, code)
		}
		regionPlaceholder := strings.Join(placeholders, ",")
		querySQL = fmt.Sprintf(`SELECT t.channel_hash,
				COUNT(*) AS msg_count,
				MAX(t.first_seen) AS last_activity
			FROM transmissions t
			WHERE t.payload_type = 5
			AND t.channel_hash LIKE 'enc_%%'
			AND %s
			GROUP BY t.channel_hash
			ORDER BY last_activity DESC`, channelRegionSQL(db.isV3(), "t", regionPlaceholder))
	} else {
		querySQL = `SELECT channel_hash,
				COUNT(*) AS msg_count,
				MAX(first_seen) AS last_activity
			FROM transmissions
			WHERE payload_type = 5
			AND channel_hash LIKE 'enc_%%'
			GROUP BY channel_hash
			ORDER BY last_activity DESC`
	}

	if db.channelsQueryHook != nil {
		if err := db.channelsQueryHook("encrypted", key); err != nil {
			return nil, err
		}
	}
	rows, err := db.conn.Query(querySQL, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	it := db.channelsRows("encrypted", rows)

	channels := make([]map[string]interface{}, 0)
	for it.Next() {
		var chHash, lastActivity sql.NullString
		var msgCount int
		if err := it.Scan(&chHash, &msgCount, &lastActivity); err != nil {
			continue
		}
		fullHash := nullStrVal(chHash) // e.g. "enc_3A"
		hexPart := strings.TrimPrefix(fullHash, "enc_")
		channels = append(channels, map[string]interface{}{
			"hash":         fullHash,
			"name":         "Encrypted (0x" + hexPart + ")",
			"lastMessage":  nil,
			"lastSender":   nil,
			"messageCount": msgCount,
			"lastActivity": nullStr(lastActivity),
			"encrypted":    true,
		})
	}
	if err := it.Err(); err != nil {
		return nil, err
	}
	return &channelListEntry{channels: channels}, nil
}

// GetChannelMessages returns messages for a specific channel.
// Uses transmission-level ordering (first_seen) to ensure correct message
// sequence even when observations arrive out of order.
//
// Pagination is applied at the SQL level on the transmissions table (not on
// observations). The transmission.hash UNIQUE constraint means each
// transmission is one logical message; multiple observations of the same
// transmission collapse into one row with `repeats` = observation count.
// This avoids loading every observation row for a channel into Go memory
// before paginating (issue #1225: 5703 tx × ~50 obs ≈ 275K rows → ~30s
// for limit=50).
// channelMentionPrefixRe strips a leading "@target " reply-address the
// same way the frontend does (public/channels.js replyMatch) before
// matching the ping trigger, so "@CoreScopeBot ping" triggers the same as
// a bare "ping".
var channelMentionPrefixRe = regexp.MustCompile(`^@[A-Za-z0-9_-]{1,32}\s+`)

// pingTriggerWords are the exact (case-insensitive) message bodies that
// trigger a pong reply. Mirrored by pingTriggerWords in
// public/channels.js -- keep both lists in sync by hand.
var pingTriggerWords = map[string]bool{
	"ping":  true,
	"/ping": true,
}

// isPingTrigger reports whether displayText, after stripping a leading
// "@target " mention the same way the frontend does (public/channels.js
// replyMatch), exactly matches one of pingTriggerWords.
func isPingTrigger(displayText string) bool {
	trigger := strings.TrimSpace(displayText)
	trigger = channelMentionPrefixRe.ReplaceAllString(trigger, "")
	return pingTriggerWords[strings.ToLower(strings.TrimSpace(trigger))]
}

// pingBotReply synthesizes a "pong" reply for a channel message whose
// text matched isPingTrigger — CoreScope-side only, never transmitted
// back onto the mesh (CoreScope has no publish path to a MeshCore
// broker/radio). Purely a read-time annotation over data this message's
// own row already carries (hop count + relay path, SNR, hearing
// observer, region scope), not a persisted message.
//
// repeaterNames is the resolved relay path in hop order (element i is
// hop i's node name, falling back to its pubkey/hash-prefix when a name
// couldn't be resolved); nil/empty when hops == 0 or resolution wasn't
// available -- the hop count itself is unaffected either way.
//
// farthestKm is the same "how wide did this spread geographically" signal
// View Path's map shows (farthest any hearing station was from whoever
// heard it first), computed from stations' own GPS fixes only -- nil when
// fewer than two distinct stations have a position on file.
func pingBotReply(hops int, snr sql.NullFloat64, observer string, repeaterNames []string, farthestKm *float64) map[string]interface{} {
	parts := make([]string, 0, 4)
	if hops > 0 {
		s := "s"
		if hops == 1 {
			s = ""
		}
		hopDesc := fmt.Sprintf("%d hop%s", hops, s)
		if len(repeaterNames) > 0 {
			hopDesc += " (via " + strings.Join(repeaterNames, " → ") + ")"
		}
		parts = append(parts, hopDesc)
	} else {
		parts = append(parts, "0 hops (direct)")
	}
	if snr.Valid {
		parts = append(parts, fmt.Sprintf("SNR %.1fdB", snr.Float64))
	}
	if farthestKm != nil {
		parts = append(parts, fmt.Sprintf("spread up to %.1fkm", *farthestKm))
	}
	if observer != "" {
		parts = append(parts, "heard by "+observer)
	}
	// Deliberately no scope/area here -- both are already shown on the
	// triggering message's own meta line right above this reply, so
	// repeating them would just be redundant.
	return map[string]interface{}{
		"sender": "CoreScopeBot",
		"text":   "🏓 pong! " + strings.Join(parts, " · "),
		"hops":   hops,
		"snr":    nullFloat(snr),
	}
}

func (db *DB) GetChannelMessages(channelHash string, limit, offset int, region ...string) ([]map[string]interface{}, int, error) {
	r := ""
	if len(region) > 0 {
		r = region[0]
	}
	return db.getVisibleChannelMessages(channelHash, limit, offset, r, nil, nil)
}

// channelMessagesWithPicturesFrom is a channel's messages as a table t of
// ids: its text messages (channel_hash = the 1st parameter, read from the
// covering partial index idx_tx_channel_hash alone, as the text-only query
// reads them) and its pictures (a JSON array of ids, the 2nd parameter,
// each looked up by rowid, so a row removed since the index read is left
// out).
const channelMessagesWithPicturesFrom = `(
		SELECT id FROM transmissions WHERE channel_hash = ? AND payload_type = 5
		UNION ALL
		SELECT id FROM transmissions WHERE id IN (SELECT value FROM json_each(?))) t`

// getVisibleChannelMessages is GetChannelMessages for
// /api/channels/{hash}/messages (#1023 M2): the ping-bot reply does not
// name a hidden relay. Its hop is shown by its raw path prefix, as the
// Packets page shows a hop that did not resolve, and its key is not
// looked up. A nil hidden names every relay. known is the hop test of a
// message's airtime (#2067, visibleRelayHashes); nil knows no repeater.
func (db *DB) getVisibleChannelMessages(channelHash string, limit, offset int, regionParam string, hidden *hiddenPredicate, known relayHashKnown) ([]jsonObject, int, error) {
	support := db.packetScopeSupport(context.Background())
	if limit <= 0 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}

	regionCodes := normalizeRegionCodes(regionParam)
	regionArgs := make([]interface{}, 0, len(regionCodes))
	regionPlaceholders := ""
	if len(regionCodes) > 0 {
		placeholders := make([]string, len(regionCodes))
		for i, code := range regionCodes {
			placeholders[i] = "?"
			regionArgs = append(regionArgs, code)
		}
		regionPlaceholders = strings.Join(placeholders, ",")
	}

	// regionFilter: a transmission is included only if at least one of its
	// observations has an observer in one of the requested regions.
	regionFilter := ""
	if len(regionCodes) > 0 {
		if db.isV3() {
			regionFilter = fmt.Sprintf(` AND EXISTS (
				SELECT 1 FROM observations o
				JOIN observers obs ON obs.rowid = o.observer_idx
				WHERE o.transmission_id = t.id
				  AND UPPER(TRIM(obs.iata)) IN (%s))`, regionPlaceholders)
		} else {
			regionFilter = fmt.Sprintf(` AND EXISTS (
				SELECT 1 FROM observations o
				JOIN observers obs ON obs.id = o.observer_id
				WHERE o.transmission_id = t.id
				  AND UPPER(TRIM(obs.iata)) IN (%s))`, regionPlaceholders)
		}
	}

	// #1986: a channel's pictures (GRP_DATA, which has no channel_hash)
	// join its text messages by id, so the count, the page order, the
	// offset and the region filter treat a picture as one message.
	txFrom, txWhere := `transmissions t`, `t.channel_hash = ? AND t.payload_type = 5`
	whereArgs := []interface{}{channelHash}
	pictures := false
	if db.channelPictures != nil && db.refreshChannelPictures() {
		if ids, n := db.channelPictures.ids(channelHash); n > 0 {
			txFrom, txWhere = channelMessagesWithPicturesFrom, `1`
			whereArgs = append(whereArgs, ids)
			pictures = true
		}
	}

	// 1) Total count (after region filter, before pagination).
	countSQL := `SELECT COUNT(*) FROM ` + txFrom + `
		WHERE ` + txWhere + regionFilter
	countArgs := append([]interface{}{}, whereArgs...)
	countArgs = append(countArgs, regionArgs...)
	var total int
	if err := db.conn.QueryRow(countSQL, countArgs...).Scan(&total); err != nil {
		return nil, 0, err
	}

	// 2) Page of transmission IDs — newest LIMIT msgs minus OFFSET.
	//    Issue #1366 follow-up (fix #2): select page by latest observation
	//    timestamp (LatestSeen) DESC, NOT by t.first_seen DESC — otherwise
	//    a heartbeat tx whose FirstSeen is 24h old but whose latest
	//    observation is fresh gets pushed off page 1.
	//
	//    PR #1368 perf fix: use a correlated subquery for MAX(timestamp) per
	//    transmission. With the composite index idx_observations_tx_ts
	//    (transmission_id, timestamp) sqlite resolves MAX as an index-only
	//    rightmost-leaf lookup — total O(N_tx · log N_obs). The previously-
	//    used grouped derived table (`GROUP BY transmission_id` over the
	//    whole observations table) scanned all observation rows (O(N_obs))
	//    and blew the 1.5s perf budget on 1500 tx × 50 obs under -race.
	//    LEFT JOIN + GROUP BY t.id was even slower because GROUP BY forced
	//    a temp B-tree on the full transmissions×observations join.
	//
	//    The returned page is in newest-LatestSeen-FIRST (DESC) order.
	//    The Go side re-orders the emitted rows ASC below (fix #3) so the
	//    contract matches the in-memory path's tail-of-msgOrder convention.
	pageSQL := `SELECT t.id,
		COALESCE((SELECT MAX(timestamp) FROM observations WHERE transmission_id = t.id), 0) AS latest_obs_epoch
		FROM ` + txFrom + `
		WHERE ` + txWhere + regionFilter + `
		ORDER BY latest_obs_epoch DESC, t.id DESC
		LIMIT ? OFFSET ?`
	pageArgs := append([]interface{}{}, whereArgs...)
	pageArgs = append(pageArgs, regionArgs...)
	pageArgs = append(pageArgs, limit, offset)

	idRows, err := db.conn.Query(pageSQL, pageArgs...)
	if err != nil {
		return nil, 0, err
	}
	pageIDs := make([]int, 0, limit)
	for idRows.Next() {
		var id int
		var le sql.NullInt64
		if err := idRows.Scan(&id, &le); err == nil {
			pageIDs = append(pageIDs, id)
		}
	}
	idRows.Close()

	if len(pageIDs) == 0 {
		return []map[string]interface{}{}, total, nil
	}

	// 3) Fetch observations for just this page of transmissions. We keep
	//    the original "first observation wins" semantic for hops/snr/observer
	//    by ordering observations by id ASC and breaking after first per tx.
	idPlaceholders := make([]string, len(pageIDs))
	obsArgs := make([]interface{}, len(pageIDs))
	for i, id := range pageIDs {
		idPlaceholders[i] = "?"
		obsArgs[i] = id
	}
	scopeCol := ""
	if db.hasScopeName() {
		scopeCol = ", t.scope_name"
	}
	// resolvedPathCol feeds the ping-bot reply's "via RepeaterA → RepeaterB"
	// hop names (see the bulk-resolve pass below) -- optional like
	// scopeCol since not every DB/test fixture has this column.
	resolvedPathCol := ""
	if db.hasResolvedPath() {
		resolvedPathCol = ", o.resolved_path"
	}
	var obsSQL string
	if db.isV3() {
		obsSQL = `SELECT o.id, t.id, t.hash, t.decoded_json, t.first_seen, substr(t.raw_hex, 1, 12), length(t.raw_hex),
				obs.id, obs.name, o.snr, o.rssi, o.direction, o.path_json, o.timestamp, t.route_type` + scopeCol + resolvedPathCol + `
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx
			WHERE t.id IN (` + strings.Join(idPlaceholders, ",") + `)
			ORDER BY o.id ASC`
	} else {
		obsSQL = `SELECT o.id, t.id, t.hash, t.decoded_json, t.first_seen, substr(t.raw_hex, 1, 12), length(t.raw_hex),
				o.observer_id, o.observer_name, o.snr, o.rssi, o.direction, o.path_json, o.timestamp, t.route_type` + scopeCol + resolvedPathCol + `
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			WHERE t.id IN (` + strings.Join(idPlaceholders, ",") + `)
			ORDER BY o.id ASC`
	}

	rows, err := db.conn.Query(obsSQL, obsArgs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	type msg struct {
		Data             map[string]interface{}
		Repeats          int
		LatestEpoch      int64 // max observation timestamp (unix seconds) — issue #1366
		PathHashSizeMask uint8
		// Observers (#2057) holds the distinct observers among the rows
		// Repeats counts; an observation with no observer at all makes
		// the count unknown (ObserverUnknown), and observerCount is left
		// out.
		Observers       map[string]struct{}
		ObserverUnknown bool
		// Hops (#2067) are the different hop hashes of every observation's
		// path, with the observers that saw them; MinFrame is its frame
		// without any path hash. Hops is nil when there is no figure (not
		// flood, a frame that does not read).
		Hops     *hopTally
		MinFrame int
	}
	msgMap := make(map[int]*msg, len(pageIDs))

	// pendingPing collects a ping-triggering message's REACH across every
	// observation of it, not just the first: hops/snr/resolvedPath track
	// the DEEPEST (max-hop) observation seen so far -- how far the packet
	// had propagated before the farthest-along observer heard it -- and
	// observers is every distinct observer that heard it at all (breadth).
	// A single arbitrary "first observation wins" data point understates
	// both: two observers can hear the same flood at very different hop
	// depths depending on which relay leg reached them.
	type pendingPing struct {
		hops         int
		snr          sql.NullFloat64
		resolvedPath []*string
		pathHops     []string // the raw path prefixes, for a hidden relay (#1023 M2)
		observers    map[string]bool
		// observerPubkeys/firstPubkey/firstTS feed the "spread up to Nkm"
		// reply text -- the same farthest-from-first-hearer distance View
		// Path shows on its map, computed here as a cheap position-only
		// pass (no neighbor-centroid approximation) rather than reusing
		// getPacketPath's heavier per-branch query for every ping.
		observerPubkeys map[string]bool
		firstPubkey     string
		firstTS         int64
	}
	pendingPings := make(map[int]*pendingPing)

	for rows.Next() {
		var pktID, txID int
		var pktHash, dj, fs, rawHexHead, obsID, obsName, direction, pathJSON, resolvedPathJSON sql.NullString
		var snr, rssi sql.NullFloat64
		var obsTs sql.NullInt64
		var routeType, rawHexLen sql.NullInt64
		var scopeName sql.NullString
		scanArgs := []interface{}{&pktID, &txID, &pktHash, &dj, &fs, &rawHexHead, &rawHexLen, &obsID, &obsName, &snr, &rssi, &direction, &pathJSON, &obsTs, &routeType}
		if db.hasScopeName() {
			scanArgs = append(scanArgs, &scopeName)
		}
		if db.hasResolvedPath() {
			scanArgs = append(scanArgs, &resolvedPathJSON)
		}
		if err := rows.Scan(scanArgs...); err != nil {
			return nil, 0, err
		}
		snr = measuredSNR(snr, rssi, direction.String) // #1371
		if !dj.Valid {
			continue
		}

		// Hop count, relay path, and hearing station for THIS observation
		// row -- computed for every row (not just the first) so a ping's
		// reach can be tracked across every station that heard it.
		var hops int
		var entryPrefix string
		var pathHops []string
		if pathJSON.Valid {
			if json.Unmarshal([]byte(pathJSON.String), &pathHops) == nil {
				hops = len(pathHops)
				if len(pathHops) > 0 {
					entryPrefix = pathHops[0]
				}
			}
		}
		var resolvedPath []*string
		if resolvedPathJSON.Valid {
			resolvedPath = unmarshalResolvedPath(resolvedPathJSON.String)
		}
		observerName := ""
		if obsName.Valid {
			observerName = obsName.String
		} else if obsID.Valid {
			observerName = obsID.String
		}

		// #2057: the observer this row counts for, as the ping reply's
		// breadth counts them (its key, else its name).
		observerKey := ""
		if obsID.Valid && obsID.String != "" {
			observerKey = strings.ToLower(strings.TrimSpace(obsID.String))
		} else {
			observerKey = observerName
		}

		pathHashSizeMask := observedPathHashSizeMask(nullStrVal(pathJSON))
		if existing, ok := msgMap[txID]; ok {
			existing.Repeats++
			if existing.Hops != nil { // #2067
				existing.Hops.addPath(pathHops, observerTag(observerKey))
			}
			if observerKey == "" {
				existing.ObserverUnknown = true
			} else {
				existing.Observers[observerKey] = struct{}{}
			}
			existing.PathHashSizeMask |= pathHashSizeMask
			existing.Data["observedPathHashSizes"] = observedPathHashSizes(existing.PathHashSizeMask)
			if obsTs.Valid && obsTs.Int64 > existing.LatestEpoch {
				existing.LatestEpoch = obsTs.Int64
			}
			if agg, ok := pendingPings[txID]; ok {
				if observerName != "" {
					agg.observers[observerName] = true
				}
				if obsID.Valid && obsID.String != "" {
					pk := strings.ToLower(strings.TrimSpace(obsID.String))
					agg.observerPubkeys[pk] = true
					if obsTs.Valid && (agg.firstPubkey == "" || obsTs.Int64 < agg.firstTS) {
						agg.firstPubkey = pk
						agg.firstTS = obsTs.Int64
					}
				}
				if hops > agg.hops {
					agg.hops, agg.snr, agg.resolvedPath, agg.pathHops = hops, snr, resolvedPath, pathHops
				}
			}
			continue
		}
		var decoded map[string]interface{}
		if json.Unmarshal([]byte(dj.String), &decoded) != nil {
			continue
		}
		text, _ := decoded["text"].(string)
		sender, _ := decoded["sender"].(string)
		if sender == "" && text != "" {
			if idx := strings.Index(text, ": "); idx > 0 && idx < 50 {
				sender = text[:idx]
			}
		}
		displaySender := sender
		displayText := text
		if text != "" {
			if idx := strings.Index(text, ": "); idx > 0 && idx < 50 {
				displaySender = text[:idx]
				displayText = text[idx+2:]
			}
		}
		// #1986: a picture's sender is the envelope's, and its text the one
		// a picture sent as channel text carries ("im4:…").
		isPicture := false
		if pictures && decoded["type"] == "GRP_DATA" {
			if p, ok := channelPictureFromJSON(dj.String); ok {
				sender, displaySender, displayText = p.Sender, p.Sender, p.Text
				isPicture = true
			}
		}
		// #2057: a picture sent as channel text, while pictures are on.
		if !isPicture && db.channelPictures != nil && channelPictureTextShape(displayText) {
			isPicture = true
		}
		senderTs := decoded["sender_timestamp"]
		// entryObserverPubkey: a 0-hop (direct) reception has no relay path,
		// so entryPrefix is empty and annotateMessageAreas has nothing to
		// resolve -- even though the hearing station's own position is a
		// reasonable stand-in for "where this happened" at 0 hops. Only
		// captured for the direct case; a message with an unresolvable
		// multi-hop path deliberately still gets no fallback (an estimate
		// from the wrong end of a relay chain isn't worth showing).
		var entryObserverPubkey string
		if hops == 0 && obsID.Valid && obsID.String != "" {
			entryObserverPubkey = strings.ToLower(strings.TrimSpace(obsID.String))
		}
		m := &msg{
			Data: map[string]interface{}{
				"sender":                displaySender,
				"text":                  displayText,
				"timestamp":             nullStr(fs),
				"first_seen":            nullStr(fs),
				"sender_timestamp":      senderTs,
				"packetId":              pktID,
				"packetHash":            nullStr(pktHash),
				"repeats":               1,
				"observers":             []string{},
				"hops":                  hops,
				"snr":                   nullFloat(snr),
				"scope":                 scopeNameValue(support, scopeName),
				"routeType":             nullInt(routeType),
				"entryPrefix":           entryPrefix,
				"entryObserverPubkey":   entryObserverPubkey,
				"observedPathHashSizes": observedPathHashSizes(pathHashSizeMask),
				"senderPathHashSize":    packetpath.SenderHashSize(rawHexHead.String),
			},
			Repeats:          1,
			PathHashSizeMask: pathHashSizeMask,
			Observers:        make(map[string]struct{}, 4),
		}
		if observerKey == "" {
			m.ObserverUnknown = true
		} else {
			m.Observers[observerKey] = struct{}{}
		}
		// #2067: the hop hashes and the frame without a path, for "airtime
		// at least …".
		if rawHexLen.Valid {
			if n, w, ok := messageMinFrameBytes(rawHexHead.String, int(rawHexLen.Int64/2)); ok {
				m.MinFrame = n
				m.Hops = newHopTally(w)
				m.Hops.addPath(pathHops, observerTag(observerKey))
			}
		}
		// #2057: a picture's frame length, for "On the air: N bytes"; the
		// page reads its airtime from /api/config/client frameAirtimeMs.
		if isPicture && rawHexLen.Valid && rawHexLen.Int64 > 0 {
			m.Data["airBytes"] = int(rawHexLen.Int64 / 2)
		}
		setChannelHashHex(m.Data, decoded[channelHashHexKey])
		if obsTs.Valid {
			m.LatestEpoch = obsTs.Int64
		}
		if observerName != "" {
			m.Data["observers"] = []string{observerName}
		}
		if isPingTrigger(displayText) {
			agg := &pendingPing{
				hops: hops, snr: snr, resolvedPath: resolvedPath, pathHops: pathHops,
				observers: map[string]bool{}, observerPubkeys: map[string]bool{},
			}
			if observerName != "" {
				agg.observers[observerName] = true
			}
			if obsID.Valid && obsID.String != "" {
				pk := strings.ToLower(strings.TrimSpace(obsID.String))
				agg.observerPubkeys[pk] = true
				if obsTs.Valid {
					agg.firstPubkey = pk
					agg.firstTS = obsTs.Int64
				}
			}
			pendingPings[txID] = agg
		}
		msgMap[txID] = m
	}

	// Bulk-resolve every pubkey referenced by any ping's DEEPEST relay path
	// in ONE query, then build each pending reply's "via RepeaterA →
	// RepeaterB" text plus its observer-breadth label. Names default to
	// the raw pubkey/prefix when unresolved rather than being dropped, so
	// the hop count and reply still make sense.
	if len(pendingPings) > 0 {
		pubkeySet := map[string]bool{}
		for _, p := range pendingPings {
			for _, pk := range p.resolvedPath {
				if pk != nil && *pk != "" && !hidden.hidesKey(*pk) {
					pubkeySet[*pk] = true
				}
			}
		}
		pubkeys := make([]string, 0, len(pubkeySet))
		for pk := range pubkeySet {
			pubkeys = append(pubkeys, pk)
		}
		names, _ := db.namesAndRolesForPubkeys(pubkeys)

		// Bulk-resolve observer positions too, for the "spread up to Nkm"
		// part of the reply -- only for pings that could possibly show one
		// (a first-hearer plus at least one other distinct station), and
		// deliberately WITHOUT getPacketPath's neighbor-centroid fallback
		// for unpositioned stations: that's a per-node query each, too
		// expensive to run for every ping on a page of channel messages.
		// A station missing its own GPS fix just doesn't contribute here.
		posPubkeySet := map[string]bool{}
		for _, p := range pendingPings {
			if p.firstPubkey == "" || len(p.observerPubkeys) < 2 {
				continue
			}
			for pk := range p.observerPubkeys {
				posPubkeySet[pk] = true
			}
		}
		posByPK := map[string][2]float64{}
		if len(posPubkeySet) > 0 {
			posPubkeys := make([]string, 0, len(posPubkeySet))
			for pk := range posPubkeySet {
				posPubkeys = append(posPubkeys, pk)
			}
			placeholders := make([]byte, 0, len(posPubkeys)*2)
			args := make([]interface{}, len(posPubkeys))
			for i, pk := range posPubkeys {
				if i > 0 {
					placeholders = append(placeholders, ',')
				}
				placeholders = append(placeholders, '?')
				args[i] = pk
			}
			posRows, err := db.conn.Query(
				"SELECT public_key, lat, lon FROM nodes WHERE public_key IN ("+string(placeholders)+")", args...)
			if err == nil {
				for posRows.Next() {
					var pk string
					var lat, lon sql.NullFloat64
					// (0,0) is the ocean off Ghana, not a real fix -- same
					// exclusion getPacketPath applies.
					if posRows.Scan(&pk, &lat, &lon) == nil && lat.Valid && lon.Valid && !(lat.Float64 == 0 && lon.Float64 == 0) {
						posByPK[pk] = [2]float64{lat.Float64, lon.Float64}
					}
				}
				posRows.Close()
			}
		}

		for txID, p := range pendingPings {
			var repeaterNames []string
			for i, pk := range p.resolvedPath {
				if pk == nil || *pk == "" {
					continue
				}
				if hidden.hidesKey(*pk) {
					// #1023 M2: the raw prefix, never the name or key.
					prefix := "?"
					if i < len(p.pathHops) && p.pathHops[i] != "" {
						prefix = p.pathHops[i]
					}
					repeaterNames = append(repeaterNames, prefix)
					continue
				}
				if name := names[*pk]; name != "" {
					repeaterNames = append(repeaterNames, name)
				} else {
					repeaterNames = append(repeaterNames, *pk)
				}
			}
			// Breadth: name the single observer when there's only one (as
			// specific as before), otherwise report the count -- "heard by
			// 4 observers" says more about actual reach than an arbitrarily
			// picked single name once more than one observer heard it.
			observerLabel := ""
			switch len(p.observers) {
			case 0:
				// leave empty
			case 1:
				for name := range p.observers {
					observerLabel = name
				}
			default:
				observerLabel = fmt.Sprintf("%d observers", len(p.observers))
			}
			var farthestKm *float64
			if firstPos, ok := posByPK[p.firstPubkey]; ok {
				var maxKm float64
				sawOther := false
				for pk := range p.observerPubkeys {
					if pk == p.firstPubkey {
						continue
					}
					if pos, ok2 := posByPK[pk]; ok2 {
						d := haversineKm(firstPos[0], firstPos[1], pos[0], pos[1])
						if !sawOther || d > maxKm {
							maxKm, sawOther = d, true
						}
					}
				}
				if sawOther {
					farthestKm = &maxKm
				}
			}
			if m, ok := msgMap[txID]; ok {
				br := pingBotReply(p.hops, p.snr, observerLabel, repeaterNames, farthestKm)
				// touchedObserverPubkeys never reaches the client -- routes.go's
				// annotateBotReplyTouchedAreas resolves it to area labels
				// (needs s.cfg.Areas, not available at this SQL-only DB
				// layer) and deletes it before the response is written.
				if len(p.observerPubkeys) > 0 {
					pks := make([]string, 0, len(p.observerPubkeys))
					for pk := range p.observerPubkeys {
						pks = append(pks, pk)
					}
					br["touchedObserverPubkeys"] = pks
				}
				m.Data["botReply"] = br
			}
		}
	}

	// Issue #1366 follow-up: emit batch sorted by LatestSeen ascending
	// (newest LAST) — matches the in-memory path's tail-of-msgOrder
	// convention and the frontend's scrollToBottom() behavior. pageIDs
	// order is not LatestSeen-ordered for in-page rows after fix #2.
	type emitted struct {
		latestEpoch int64
		txID        int
		data        map[string]interface{}
	}
	rowsOut := make([]emitted, 0, len(pageIDs))
	for _, id := range pageIDs {
		m, ok := msgMap[id]
		if !ok {
			// Transmission had no observations (shouldn't happen via normal
			// ingest) or decoded_json was NULL/invalid — skip silently to
			// preserve prior behavior.
			continue
		}
		m.Data["repeats"] = m.Repeats
		if !m.ObserverUnknown {
			m.Data["observerCount"] = len(m.Observers) // #2057
		}
		if m.Hops != nil { // #2067
			m.Data["relayHashCount"] = m.Hops.count(known)
			m.Data["minFrameBytes"] = m.MinFrame
		}
		// Issue #1366: emit LatestSeen (max obs timestamp) as the rendered
		// `timestamp` field. `first_seen` stays alongside for debug.
		if m.LatestEpoch > 0 {
			m.Data["timestamp"] = time.Unix(m.LatestEpoch, 0).UTC().Format(time.RFC3339)
		}
		rowsOut = append(rowsOut, emitted{latestEpoch: m.LatestEpoch, txID: id, data: m.Data})
	}
	sort.SliceStable(rowsOut, func(i, j int) bool {
		if rowsOut[i].latestEpoch != rowsOut[j].latestEpoch {
			return rowsOut[i].latestEpoch < rowsOut[j].latestEpoch
		}
		return rowsOut[i].txID < rowsOut[j].txID
	})
	messages := make([]map[string]interface{}, 0, len(rowsOut))
	for _, e := range rowsOut {
		messages = append(messages, e.data)
	}

	return messages, total, nil
}

// GetNewTransmissionsSince returns new transmissions after a given ID for WebSocket polling.
func (db *DB) GetNewTransmissionsSince(lastID int, limit int) ([]map[string]interface{}, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := db.conn.Query(`SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type, t.payload_type, t.payload_version, t.decoded_json
		FROM transmissions t WHERE t.id > ? ORDER BY t.id ASC LIMIT ?`, lastID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var result []map[string]interface{}
	for rows.Next() {
		var id int
		var rawHex, hash, firstSeen, decodedJSON sql.NullString
		var routeType, payloadType, payloadVersion sql.NullInt64
		rows.Scan(&id, &rawHex, &hash, &firstSeen, &routeType, &payloadType, &payloadVersion, &decodedJSON)
		result = append(result, map[string]interface{}{
			"id":              id,
			"raw_hex":         nullStr(rawHex),
			"hash":            nullStr(hash),
			"first_seen":      nullStr(firstSeen),
			"route_type":      nullInt(routeType),
			"payload_type":    nullInt(payloadType),
			"payload_version": nullInt(payloadVersion),
			"decoded_json":    nullStr(decodedJSON),
		})
	}
	return result, nil
}

// GetMaxTransmissionID returns the current max ID for polling.
func (db *DB) GetMaxTransmissionID() int {
	var maxID int
	db.conn.QueryRow("SELECT COALESCE(MAX(id), 0) FROM transmissions").Scan(&maxID)
	return maxID
}

// GetMaxObservationID returns the current max observation ID for polling.
func (db *DB) GetMaxObservationID() int {
	var maxID int
	db.conn.QueryRow("SELECT COALESCE(MAX(id), 0) FROM observations").Scan(&maxID)
	return maxID
}

// GetObserverPacketCounts returns packetsLastHour for all observers (batch
// query): observer id → observations newer than sinceEpoch, observers with
// none left out.
//
// #1743: one range count per observer on the (observer_idx, timestamp)
// index, so the cost is the window's rows, read from the index only, and
// nothing is sorted. The former JOIN ... GROUP BY read the same rows through
// the timestamp index and sorted them all in a temp B-tree (spilled to disk
// at 240,000 rows: ~270 ms). Same rows, same answer.
func (db *DB) GetObserverPacketCounts(sinceEpoch int64) map[string]int {
	counts := make(map[string]int)
	var rows *sql.Rows
	var err error
	if db.isV3() {
		// Zero counts are dropped below, not by WHERE cnt > 0: SQLite
		// would run the correlated count a second time for the filter.
		rows, err = db.conn.Query(`SELECT obs.id, (SELECT COUNT(*) FROM observations o
				WHERE o.observer_idx = obs.rowid AND o.timestamp > ?)
			FROM observers obs`, sinceEpoch)
	} else {
		rows, err = db.conn.Query(`SELECT o.observer_id, COUNT(*) as cnt
			FROM observations o
			WHERE o.observer_id IS NOT NULL AND o.timestamp > ?
			GROUP BY o.observer_id`, sinceEpoch)
	}
	if err != nil {
		return counts
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var cnt int
		rows.Scan(&id, &cnt)
		if cnt > 0 {
			counts[id] = cnt
		}
	}
	return counts
}

// GetObserverPacketCount is GetObserverPacketCounts(sinceEpoch)[id] for one
// observer (#1743): the observer detail's packetsLastHour, one range count
// on the (observer_idx, timestamp) index. id is matched as stored, as the
// map key was.
func (db *DB) GetObserverPacketCount(id string, sinceEpoch int64) int {
	var n int
	var err error
	if db.isV3() {
		err = db.conn.QueryRow(`SELECT COUNT(*) FROM observations
			WHERE observer_idx = (SELECT rowid FROM observers WHERE id = ?) AND timestamp > ?`,
			id, sinceEpoch).Scan(&n)
	} else {
		err = db.conn.QueryRow(`SELECT COUNT(*) FROM observations
			WHERE observer_id = ? AND timestamp > ?`, id, sinceEpoch).Scan(&n)
	}
	if err != nil {
		return 0
	}
	return n
}

// GetNodeLocations returns a map of lowercase public_key → {lat, lon, role} for node geo lookups.
func (db *DB) GetNodeLocations() map[string]map[string]interface{} {
	result := make(map[string]map[string]interface{})
	rows, err := db.conn.Query("SELECT public_key, lat, lon, role FROM nodes")
	if err != nil {
		return result
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		var role sql.NullString
		var lat, lon sql.NullFloat64
		rows.Scan(&pk, &lat, &lon, &role)
		result[strings.ToLower(pk)] = map[string]interface{}{
			"lat":  nullFloat(lat),
			"lon":  nullFloat(lon),
			"role": nullStr(role),
		}
	}
	return result
}

// GetNodeLocationsByKeys returns location data only for the given public keys.
// This avoids fetching ALL nodes when only a few keys need to be matched.
func (db *DB) GetNodeLocationsByKeys(keys []string) map[string]map[string]interface{} {
	result := make(map[string]map[string]interface{})
	if len(keys) == 0 {
		return result
	}
	placeholders := make([]string, len(keys))
	args := make([]interface{}, len(keys))
	for i, k := range keys {
		placeholders[i] = "?"
		args[i] = strings.ToLower(k)
	}
	// #1481 P0-3: drop LOWER(public_key) — that wrap is non-sargable and
	// forces a full scan. Nodes are stored lowercase already; we lowercase
	// args in Go above so a plain IN matches the index on public_key.
	query := "SELECT public_key, lat, lon, role FROM nodes WHERE public_key IN (" + strings.Join(placeholders, ",") + ")"
	rows, err := db.conn.Query(query, args...)
	if err != nil {
		return result
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		var role sql.NullString
		var lat, lon sql.NullFloat64
		rows.Scan(&pk, &lat, &lon, &role)
		result[strings.ToLower(pk)] = map[string]interface{}{
			"lat":  nullFloat(lat),
			"lon":  nullFloat(lon),
			"role": nullStr(role),
		}
	}
	return result
}

// NodePosition is a real, self-reported node position -- never an IATA
// centroid or neighbor-estimate stand-in.
type NodePosition struct {
	Lat float64
	Lon float64
}

// isValidNodePosition reports whether (lat, lon) is a plausible real-world
// position, not a placeholder or garbage value that would otherwise be
// treated as "real" by a positionSource resolver (#381 review round 2):
//   - (0,0) is the DB's own sentinel for "no fix" (same convention as
//     GetNodesForScopeAdoption, geofilter.PassesFilter, and the
//     resolveNodesByPubkey/resolveNodesByName 0,0 exclusions below), not a
//     real position off the coast of west Africa.
//   - NaN/Inf can round-trip through SQLite's REAL columns but are never a
//     valid coordinate.
//   - out-of-range values (|lat| > 90, |lon| > 180) indicate corrupt or
//     malformed input, not a real fix.
func isValidNodePosition(lat, lon float64) bool {
	return dagi.ValidPosition(lat, lon)
}

// GetNodePositionsByKeys batch-resolves pubkey -> real node position for
// wardriving observer coverage (#381): unlike GetNodeLocationsByKeys (the
// untyped wire shape /api/observers already depends on), this returns a
// typed value only for nodes that actually have a position, so a caller
// gets a plain map-membership check instead of nil-checking interface{}
// values -- and a static-analysis-visible guarantee this is not a new
// map[string]interface{} (AGENTS.md #1383). A row whose lat/lon fails
// isValidNodePosition (0,0 sentinel, NaN/Inf, or out of range) is omitted
// entirely so the caller falls through to the IATA/none fallback instead of
// treating garbage as a real fix (#381 review round 2, finding 2).
func (db *DB) GetNodePositionsByKeys(keys []string) map[string]NodePosition {
	result := make(map[string]NodePosition)
	if len(keys) == 0 {
		return result
	}
	placeholders := make([]string, len(keys))
	args := make([]interface{}, len(keys))
	for i, k := range keys {
		placeholders[i] = "?"
		args[i] = strings.ToLower(k)
	}
	query := "SELECT public_key, lat, lon FROM nodes WHERE public_key IN (" + strings.Join(placeholders, ",") + ") AND lat IS NOT NULL AND lon IS NOT NULL"
	rows, err := db.conn.Query(query, args...)
	if err != nil {
		return result
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		var lat, lon float64
		if err := rows.Scan(&pk, &lat, &lon); err != nil {
			continue
		}
		if !isValidNodePosition(lat, lon) {
			continue
		}
		result[strings.ToLower(pk)] = NodePosition{Lat: lat, Lon: lon}
	}
	return result
}

// GetRepeaterNamesByKeys batch-resolves pubkey -> display name, restricted
// to role IN ('repeater','room'). The candidate key set (e.g. from
// PacketStore.byPathHop) mixes full pubkeys with short hex-prefix bucket
// keys used internally for ambiguous-hop resolution (#1751 follow-up) —
// those never match a real nodes.public_key row, so the role-filtered IN
// query doubles as the "is this actually a distinct node" existence check.
// A matched pubkey with an empty/unset name falls back to itself so a
// real repeater is never silently dropped just because it has no name yet.
//
// Queried in chunks of repeaterNamesByKeysBatchSize — SQLite's default
// SQLITE_MAX_VARIABLE_NUMBER is 999 on older builds, and a large mesh's
// byPathHop candidate set can exceed that in one IN (...) clause.
const repeaterNamesByKeysBatchSize = 500

func (db *DB) GetRepeaterNamesByKeys(keys []string) map[string]string {
	result := make(map[string]string)
	if len(keys) == 0 {
		return result
	}
	for start := 0; start < len(keys); start += repeaterNamesByKeysBatchSize {
		end := start + repeaterNamesByKeysBatchSize
		if end > len(keys) {
			end = len(keys)
		}
		chunk := keys[start:end]
		placeholders := make([]string, len(chunk))
		args := make([]interface{}, len(chunk))
		for i, k := range chunk {
			placeholders[i] = "?"
			args[i] = strings.ToLower(k)
		}
		query := "SELECT public_key, name FROM nodes WHERE role IN ('repeater','room') AND public_key IN (" + strings.Join(placeholders, ",") + ")"
		rows, err := db.conn.Query(query, args...)
		if err != nil {
			continue
		}
		for rows.Next() {
			var pk string
			var name sql.NullString
			if rows.Scan(&pk, &name) != nil {
				continue
			}
			pk = strings.ToLower(pk)
			if name.Valid && name.String != "" {
				result[pk] = name.String
			} else {
				result[pk] = pk
			}
		}
		rows.Close()
	}
	return result
}

// GetNodesByDefaultScope groups nodes by their own configured region
// (nodes.default_scope, #899) — the region a node's ADVERTs actually carry,
// as opposed to GetRepeaterNamesByKeys/TransportedScopes which is about
// repeaters *relaying* traffic scoped by other senders. Distinguishes
// "runs this region" from "has carried this region's traffic".
func (db *DB) GetNodesByDefaultScope() (map[string][]RepeaterRef, error) {
	result := make(map[string][]RepeaterRef)
	if !db.hasDefaultScope() {
		return result, nil
	}
	support := db.ownScopeSupport()
	rows, err := db.conn.Query(`SELECT public_key, name, default_scope, ` + db.defaultScopeConfirmationColumn() + ` FROM nodes WHERE default_scope IS NOT NULL AND default_scope != ''`)
	if err != nil {
		return nil, fmt.Errorf("nodes by default_scope query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var pk, scope string
		var name, confirmedAt sql.NullString
		if rows.Scan(&pk, &name, &scope, &confirmedAt) != nil {
			continue
		}
		if scope = support.OwnLabel(scope, confirmedAt.String); scope == "" {
			continue
		}
		displayName := pk
		if name.Valid && name.String != "" {
			displayName = name.String
		}
		result[scope] = append(result[scope], RepeaterRef{Name: displayName, PublicKey: strings.ToLower(pk)})
	}
	return result, rows.Err()
}

// nodeAreaScopeInput is one node's position + name + default_scope +
// pubkey — the raw input to computeScopeAdoptionByArea. DefaultScope is ""
// when unset or when this DB predates #899 (no default_scope column at
// all). PublicKey is lowercase, for looking a node up in a
// RepeaterRelayInfo map.
type nodeAreaScopeInput struct {
	PublicKey    string
	Name         string
	Lat, Lon     float64
	DefaultScope string
}

// GetNodesForScopeAdoption returns every node with a real GPS fix (0,0
// excluded, same convention as geofilter.PassesFilter) and its
// default_scope, for computeScopeAdoptionByArea to bucket by configured
// area. Unlike GetNodesByDefaultScope, this includes nodes with NO scope
// too — the whole point is measuring adoption, not just listing who has one.
func (db *DB) GetNodesForScopeAdoption() ([]nodeAreaScopeInput, error) {
	support := db.ownScopeSupport()
	hasDefaultScope := db.hasDefaultScope()
	query := "SELECT public_key, name, lat, lon"
	if hasDefaultScope {
		query += ", default_scope, " + db.defaultScopeConfirmationColumn()
	}
	query += " FROM nodes WHERE lat IS NOT NULL AND lon IS NOT NULL AND lat != 0 AND lon != 0"
	rows, err := db.conn.Query(query)
	if err != nil {
		return nil, fmt.Errorf("nodes for scope adoption query: %w", err)
	}
	defer rows.Close()
	var out []nodeAreaScopeInput
	for rows.Next() {
		var pk string
		var name sql.NullString
		var lat, lon float64
		var scope, confirmedAt sql.NullString
		var scanErr error
		if hasDefaultScope {
			scanErr = rows.Scan(&pk, &name, &lat, &lon, &scope, &confirmedAt)
		} else {
			scanErr = rows.Scan(&pk, &name, &lat, &lon)
		}
		if scanErr != nil {
			continue
		}
		displayName := pk
		if name.Valid && name.String != "" {
			displayName = name.String
		}
		out = append(out, nodeAreaScopeInput{PublicKey: strings.ToLower(pk), Name: displayName, Lat: lat, Lon: lon, DefaultScope: support.OwnLabel(scope.String, confirmedAt.String)})
	}
	return out, rows.Err()
}

// computeScopeAdoptionByArea buckets nodes by their most specific
// configured area and tallies, per area: how many nodes sit there at all,
// how many "use scope" in ANY sense, and (when the area itself has a
// RegionScopes link) how many specifically use THAT region — i.e. does
// this geographic community actually engage with the scope the area is
// nominally tied to, or something else entirely (or nothing at all). A
// node outside every configured area is excluded.
//
// Unlike the per-node area *badges* (AreaForPoint/AreaKeyForPoint, which
// pick a single most-specific area), this uses AreaKeysForPoint so a node
// counts toward EVERY containing area — a node in "Aarhus by" also counts
// toward "Jylland" and "Danmark (alle)". Without this, a broad roll-up
// area like "Danmark (alle)" would only ever show the handful of nodes not
// claimed by any smaller, more specific area (dborup flagged this: DK
// showed almost nothing because nearly every real node already belonged
// to a narrower sub-area), instead of the whole country's actual adoption.
//
// "Uses scope" counts two distinct signals, same runs-this-region vs
// carried-this-region's-traffic distinction as OriginatingNodesByRegion vs
// RepeatersByRegion above: (1) the node's own default_scope, and (2) any
// region it has ever RELAYED (relayInfo/TransportedScopes) — a repeater
// can carry dk-horsens traffic and thereby support the Horsens area
// without ever configuring dk-horsens as its own default_scope. relayInfo
// may be nil (in-memory store unavailable), in which case matching falls
// back to default_scope only.
//
// For areas with a RegionScopes link, also returns the actual node lists
// (Matching/NotMatching) — dborup wanted to see which specific nodes in
// e.g. Østjylland relay dk-oj (correctly "support" the area) and which
// don't, not just an aggregate count.
func computeScopeAdoptionByArea(nodes []nodeAreaScopeInput, areas map[string]AreaEntry, relayInfo map[string]RepeaterRelayInfo) []AreaScopeAdoption {
	counts := make(map[string]*AreaScopeAdoption)
	for _, n := range nodes {
		keys := AreaKeysForPoint(n.Lat, n.Lon, areas)
		if len(keys) == 0 {
			continue
		}

		ownScope := strings.ToLower(strings.TrimPrefix(n.DefaultScope, "#"))
		relayedRegions := make(map[string]bool)
		if info, ok := relayInfo[n.PublicKey]; ok {
			for _, r := range info.TransportedScopes {
				relayedRegions[strings.ToLower(strings.TrimPrefix(r, "#"))] = true
			}
		}
		hasAnyScope := ownScope != "" || len(relayedRegions) > 0

		for _, key := range keys {
			c, exists := counts[key]
			if !exists {
				a := areas[key]
				c = &AreaScopeAdoption{AreaKey: key, Label: a.Label, RegionScopes: a.RegionScopes}
				counts[key] = c
			}
			c.TotalNodes++
			if hasAnyScope {
				c.NodesWithAnyScope++
			}
			// Matching/NotMatching per-node lists only make sense when the
			// area actually has region(s) to compare against — an area
			// with no RegionScopes link has nothing to be "not matching".
			if len(c.RegionScopes) > 0 {
				var matchedScopes []string
				for _, rs := range c.RegionScopes {
					normalizedRegion := strings.ToLower(rs)
					if ownScope == normalizedRegion || relayedRegions[normalizedRegion] {
						matchedScopes = append(matchedScopes, rs)
					}
				}
				if len(matchedScopes) > 0 {
					c.NodesMatchingArea++
					c.Matching = append(c.Matching, AreaScopeMatch{Name: n.Name, PublicKey: n.PublicKey, MatchedScopes: matchedScopes})
				} else {
					c.NotMatching = append(c.NotMatching, RepeaterRef{Name: n.Name, PublicKey: n.PublicKey})
				}
			}
		}
	}
	result := make([]AreaScopeAdoption, 0, len(counts))
	for _, c := range counts {
		sort.Slice(c.Matching, func(i, j int) bool { return c.Matching[i].Name < c.Matching[j].Name })
		sort.Slice(c.NotMatching, func(i, j int) bool { return c.NotMatching[i].Name < c.NotMatching[j].Name })
		result = append(result, *c)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].TotalNodes != result[j].TotalNodes {
			return result[i].TotalNodes > result[j].TotalNodes
		}
		return result[i].Label < result[j].Label
	})
	return result
}

// areaAnalyticsNode is one node with a real GPS fix plus the role/last_seen
// fields computeAreaDensity needs for its active/degraded/silent breakdown
// (GetNodesForScopeAdoption/nodeAreaScopeInput don't carry these — they
// were built for scope adoption, not health).
type areaAnalyticsNode struct {
	PublicKey string
	Name      string
	Role      string
	LastSeen  sql.NullString
	Lat, Lon  float64
}

// GetNodesForAreaAnalytics returns every node split into those with a real
// GPS fix (positioned, for computeAreaDensity/computeAreaBridgeNodes) and
// those without one (unpositioned, for computeAreaPositionGaps to feed
// through nearestPositionedNeighbor). Same "real fix" convention as
// GetNodesForScopeAdoption: lat/lon both present and non-zero. A node for
// which hidden(lowercase pubkey, stored name) is true is left out of both
// (#1005); a nil hidden keeps every node.
func (db *DB) GetNodesForAreaAnalytics(hidden func(pubkey, name string) bool) (positioned []areaAnalyticsNode, unpositioned []RepeaterRef, err error) {
	rows, err := db.conn.Query("SELECT public_key, name, role, last_seen, lat, lon FROM nodes")
	if err != nil {
		return nil, nil, fmt.Errorf("nodes for area analytics query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		var name, role, lastSeen sql.NullString
		var lat, lon sql.NullFloat64
		if rows.Scan(&pk, &name, &role, &lastSeen, &lat, &lon) != nil {
			continue
		}
		pkLower := strings.ToLower(pk)
		if hidden != nil && hidden(pkLower, name.String) {
			continue
		}
		displayName := pk
		if name.Valid && name.String != "" {
			displayName = name.String
		}
		if lat.Valid && lon.Valid && lat.Float64 != 0 && lon.Float64 != 0 {
			positioned = append(positioned, areaAnalyticsNode{
				PublicKey: pkLower, Name: displayName,
				Role: role.String, LastSeen: lastSeen,
				Lat: lat.Float64, Lon: lon.Float64,
			})
		} else {
			unpositioned = append(unpositioned, RepeaterRef{Name: displayName, PublicKey: pkLower})
		}
	}
	return positioned, unpositioned, rows.Err()
}

// computeAreaDensity buckets positioned nodes by every containing area
// (AreaKeysForPoint, same multi-membership as computeScopeAdoptionByArea —
// a node in "Aarhus by" also counts toward "Jylland") and tallies role mix
// plus the same active/degraded/silent breakdown GetNetworkStatus uses
// network-wide, but per area.
func computeAreaDensity(nodes []areaAnalyticsNode, areas map[string]AreaEntry, healthThresholds HealthThresholds, observers ObserverReports) []AreaDensity {
	now := time.Now().UnixMilli()
	counts := make(map[string]*AreaDensity)
	for _, n := range nodes {
		keys := AreaKeysForPoint(n.Lat, n.Lon, areas)
		if len(keys) == 0 {
			continue
		}
		role := n.Role
		if role == "" {
			role = "unknown"
		}
		status := classifyNodeHealth(role, n.PublicKey, n.LastSeen, now, healthThresholds, observers)
		for _, key := range keys {
			c, exists := counts[key]
			if !exists {
				a := areas[key]
				c = &AreaDensity{AreaKey: key, Label: a.Label, RoleCounts: map[string]int{}}
				counts[key] = c
			}
			c.Total++
			switch status {
			case "active":
				c.Active++
			case "degraded":
				c.Degraded++
			default:
				c.Silent++
			}
			c.RoleCounts[role]++
		}
	}
	result := make([]AreaDensity, 0, len(counts))
	for _, c := range counts {
		result = append(result, *c)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Total != result[j].Total {
			return result[i].Total > result[j].Total
		}
		return result[i].Label < result[j].Label
	})
	return result
}

// computeAreaBridgeNodes ranks positioned nodes by how many OTHER areas
// their packet-derived neighbor_edges reach into — the "who's actually
// load-bearing between areas" list. Unlike computeAreaDensity's
// multi-membership, each node here uses its single most-specific area
// (AreaKeyForPoint) since a bridge node needs one home to measure "other"
// against. Distinct from bridge_score (bridge_recomputer.go): that's
// network-wide betweenness centrality with no area awareness at all.
func computeAreaBridgeNodes(nodes []areaAnalyticsNode, areas map[string]AreaEntry, graph *NeighborGraph) []AreaBridgeNode {
	if graph == nil || len(areas) == 0 {
		return nil
	}
	type nodeMeta struct {
		name    string
		areaKey string
		label   string
	}
	byPubkey := make(map[string]nodeMeta, len(nodes))
	for _, n := range nodes {
		key, ok := AreaKeyForPoint(n.Lat, n.Lon, areas)
		if !ok {
			continue
		}
		byPubkey[n.PublicKey] = nodeMeta{name: n.Name, areaKey: key, label: areas[key].Label}
	}
	if len(byPubkey) == 0 {
		return nil
	}

	bridges := make(map[string]*AreaBridgeNode)
	otherAreaSets := make(map[string]map[string]bool)
	for _, e := range graph.AllEdges() {
		if e == nil || e.NodeA == "" || e.NodeB == "" {
			continue
		}
		a, aOK := byPubkey[strings.ToLower(e.NodeA)]
		b, bOK := byPubkey[strings.ToLower(e.NodeB)]
		if !aOK || !bOK || a.areaKey == b.areaKey {
			continue
		}
		for _, pair := range []struct {
			pk    string
			self  nodeMeta
			other nodeMeta
		}{
			{strings.ToLower(e.NodeA), a, b},
			{strings.ToLower(e.NodeB), b, a},
		} {
			bn, exists := bridges[pair.pk]
			if !exists {
				bn = &AreaBridgeNode{PublicKey: pair.pk, Name: pair.self.name, AreaKey: pair.self.areaKey, Label: pair.self.label}
				bridges[pair.pk] = bn
				otherAreaSets[pair.pk] = make(map[string]bool)
			}
			bn.EdgeCount++
			if !otherAreaSets[pair.pk][pair.other.label] {
				otherAreaSets[pair.pk][pair.other.label] = true
				bn.OtherAreas = append(bn.OtherAreas, pair.other.label)
			}
		}
	}
	result := make([]AreaBridgeNode, 0, len(bridges))
	for _, bn := range bridges {
		sort.Strings(bn.OtherAreas)
		bn.OtherAreaCount = len(bn.OtherAreas)
		result = append(result, *bn)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].OtherAreaCount != result[j].OtherAreaCount {
			return result[i].OtherAreaCount > result[j].OtherAreaCount
		}
		if result[i].EdgeCount != result[j].EdgeCount {
			return result[i].EdgeCount > result[j].EdgeCount
		}
		return result[i].Name < result[j].Name
	})
	if len(result) > 25 {
		result = result[:25]
	}
	return result
}

// computeAreaPositionGaps reports, per area, how many nodes have a real
// GPS fix vs. how many were only reachable via nearestPositionedNeighbor's
// weighted-centroid estimate (the same technique View Path's "approx"
// markers use) — purely as an internal coverage signal here, not exposed
// as a map pin. Each unpositioned node's estimated point lands in exactly
// one most-specific area (AreaKeyForPoint), same reasoning as
// computeAreaBridgeNodes. Nodes with no positioned neighbor to estimate
// from at all (nearestPositionedNeighbor ok=false) can't be placed
// anywhere and are counted only in unpositionedNoNeighborFix, not in any
// area's Approximated total. maxEdgeKm is threaded through to
// nearestPositionedNeighbor's geo-sanity filter (see its doc comment) --
// pass Config.NeighborMaxEdgeKm(). hidden is passed to
// nearestVisiblePositionedNeighbor so hidden neighbours contribute nothing
// (nil keeps all); the node slices are expected to be pre-filtered.
func computeAreaPositionGaps(db *DB, positioned []areaAnalyticsNode, unpositioned []RepeaterRef, areas map[string]AreaEntry, maxEdgeKm float64, hidden func(pubkey, name string) bool) (gaps []AreaPositionGap, unpositionedNoNeighborFix int, estimatedNodes []EstimatedAreaNode) {
	counts := make(map[string]*AreaPositionGap)
	get := func(key string) *AreaPositionGap {
		g, exists := counts[key]
		if !exists {
			g = &AreaPositionGap{AreaKey: key, Label: areas[key].Label}
			counts[key] = g
		}
		return g
	}
	for _, n := range positioned {
		key, ok := AreaKeyForPoint(n.Lat, n.Lon, areas)
		if !ok {
			continue
		}
		get(key).RealFix++
	}
	for _, n := range unpositioned {
		_, estLat, estLon, contributorCount, spreadKm, ok := db.nearestVisiblePositionedNeighbor(n.PublicKey, maxEdgeKm, hidden)
		if !ok {
			unpositionedNoNeighborFix++
			continue
		}
		key, ok := AreaKeyForPoint(estLat, estLon, areas)
		if !ok {
			continue
		}
		get(key).Approximated++
		estimatedNodes = append(estimatedNodes, EstimatedAreaNode{
			PublicKey: n.PublicKey, Name: n.Name, AreaKey: key, Label: areas[key].Label,
			Lat: estLat, Lon: estLon, ContributorCount: contributorCount, SpreadKm: spreadKm,
		})
	}
	result := make([]AreaPositionGap, 0, len(counts))
	for _, g := range counts {
		result = append(result, *g)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].RealFix != result[j].RealFix {
			return result[i].RealFix > result[j].RealFix
		}
		return result[i].Label < result[j].Label
	})
	sort.Slice(estimatedNodes, func(i, j int) bool { return estimatedNodes[i].Name < estimatedNodes[j].Name })
	return result, unpositionedNoNeighborFix, estimatedNodes
}

// QueryMultiNodePackets returns transmissions referencing any of the given pubkeys.
func (db *DB) QueryMultiNodePackets(pubkeys []string, limit, offset int, order, since, until string) (*PacketResult, error) {
	return db.QueryMultiNodePacketsHidden(pubkeys, limit, offset, order, since, until, nil)
}

// QueryMultiNodePacketsHidden is QueryMultiNodePackets without the ADVERT
// and ANON_REQ rows of the hidden keys (#1023).
func (db *DB) QueryMultiNodePacketsHidden(pubkeys []string, limit, offset int, order, since, until string, hidden []string) (*PacketResult, error) {
	if len(pubkeys) == 0 {
		return &PacketResult{Packets: []map[string]interface{}{}, Total: 0}, nil
	}
	support := db.packetScopeSupport(context.Background())
	if limit <= 0 {
		limit = 50
	}
	if order == "" {
		order = "DESC"
	}

	// Build IN(?, ?, ...) on the dedicated from_pubkey column (#1143):
	// exact match, indexed lookup, no JSON substring scan.
	var args []interface{}
	placeholders := make([]string, 0, len(pubkeys))
	for _, pk := range pubkeys {
		resolved := db.resolveNodePubkey(pk)
		args = append(args, resolved)
		placeholders = append(placeholders, "?")
	}
	pkWhere := "t.from_pubkey IN (" + strings.Join(placeholders, ",") + ")"

	var timeFilters []string
	if since != "" {
		timeFilters = append(timeFilters, "t.first_seen >= ?")
		args = append(args, since)
	}
	if until != "" {
		timeFilters = append(timeFilters, "t.first_seen <= ?")
		args = append(args, until)
	}

	if len(hidden) > 0 {
		timeFilters = append(timeFilters, hiddenSQLClause)
		args = append(args, hiddenKeysJSON(hidden))
	}

	w := "WHERE " + pkWhere
	if len(timeFilters) > 0 {
		w += " AND " + strings.Join(timeFilters, " AND ")
	}

	var total int
	db.conn.QueryRow(fmt.Sprintf("SELECT COUNT(*) FROM transmissions t %s", w), args...).Scan(&total)

	selectCols, observerJoin := db.transmissionBaseSQL()
	// #1345: order by ingest id (see QueryPackets comment above).
	querySQL := fmt.Sprintf("SELECT %s FROM transmissions t %s %s ORDER BY t.id %s LIMIT ? OFFSET ?",
		selectCols, observerJoin, w, order)

	qArgs := make([]interface{}, len(args))
	copy(qArgs, args)
	qArgs = append(qArgs, limit, offset)

	rows, err := db.conn.Query(querySQL, qArgs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	packets := make([]map[string]interface{}, 0)
	for rows.Next() {
		p := db.scanTransmissionRow(rows, support)
		if p != nil {
			packets = append(packets, p)
		}
	}
	return &PacketResult{Packets: packets, Total: total}, nil
}

// --- Helpers ---

// scanNodeRow scans a node row. When hasDefaultScope is true the SELECT must
// include default_scope as the last column.
func (db *DB) scanNodeRow(rows *sql.Rows, support *regionutil.ScopeSupport) map[string]interface{} {
	var pk string
	var name, role, lastSeen, firstSeen sql.NullString
	var lat, lon sql.NullFloat64
	var advertCount int
	var batteryMv sql.NullInt64
	var temperatureC sql.NullFloat64
	var foreign sql.NullInt64
	var defaultScope sql.NullString
	var configuredScope, configuredScopeAt sql.NullString
	var defaultScopeConfirmedAt sql.NullString

	scanArgs := []interface{}{&pk, &name, &role, &lat, &lon, &lastSeen, &firstSeen, &advertCount, &batteryMv, &temperatureC, &foreign}
	if db.hasDefaultScope() {
		scanArgs = append(scanArgs, &defaultScope)
	}
	if db.hasConfiguredScope() {
		scanArgs = append(scanArgs, &configuredScope, &configuredScopeAt)
	}
	if db.hasDefaultScopeConfirmedAt() {
		scanArgs = append(scanArgs, &defaultScopeConfirmedAt)
	}
	if err := rows.Scan(scanArgs...); err != nil {
		return nil
	}
	m := map[string]interface{}{
		"public_key":             pk,
		"name":                   nullStr(name),
		"role":                   nullStr(role),
		"lat":                    nullFloat(lat),
		"lon":                    nullFloat(lon),
		"last_seen":              nullStr(lastSeen),
		"first_seen":             nullStr(firstSeen),
		"advert_count":           advertCount,
		"last_heard":             nullStr(lastSeen),
		"hash_size":              nil,
		"hash_size_inconsistent": false,
		"foreign":                foreign.Valid && foreign.Int64 != 0,
	}
	if batteryMv.Valid {
		m["battery_mv"] = int(batteryMv.Int64)
	} else {
		m["battery_mv"] = nil
	}
	if temperatureC.Valid {
		m["temperature_c"] = temperatureC.Float64
	} else {
		m["temperature_c"] = nil
	}
	if db.hasDefaultScope() {
		m["default_scope"] = ownScopeValue(support, defaultScope, defaultScopeConfirmedAt)
	}
	if db.hasConfiguredScope() {
		m["configured_scope"] = nullStr(configuredScope)
		m["configured_scope_at"] = nullStr(configuredScopeAt)
	}
	if db.hasDefaultScopeConfirmedAt() {
		m["default_scope_confirmed_at"] = nullStr(defaultScopeConfirmedAt)
	}
	return m
}

func nullStr(ns sql.NullString) interface{} {
	if ns.Valid {
		return ns.String
	}
	return nil
}

func nullStrVal(ns sql.NullString) string {
	if ns.Valid {
		return ns.String
	}
	return ""
}

func nilIfEmpty(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

func nullFloat(nf sql.NullFloat64) interface{} {
	if nf.Valid {
		return nf.Float64
	}
	return nil
}

func nullInt(ni sql.NullInt64) interface{} {
	if ni.Valid {
		return int(ni.Int64)
	}
	return nil
}

// PruneOldPackets, PruneOldMetrics, and RemoveStaleObservers were
// removed in #1283 — they are write operations and now live on the
// ingestor's *Store (cmd/ingestor/maintenance.go and cmd/ingestor/db.go).
// The server is the read path; it must not hold the SQLite write lock.

// MetricsSample represents a single row from observer_metrics with computed deltas.
type MetricsSample struct {
	Timestamp     string   `json:"timestamp"`
	NoiseFloor    *float64 `json:"noise_floor"`
	TxAirSecs     *int     `json:"tx_air_secs,omitempty"`
	RxAirSecs     *int     `json:"rx_air_secs,omitempty"`
	RecvErrors    *int     `json:"recv_errors,omitempty"`
	BatteryMv     *int     `json:"battery_mv"`
	PacketsSent   *int     `json:"packets_sent,omitempty"`
	PacketsRecv   *int     `json:"packets_recv,omitempty"`
	TxAirtimePct  *float64 `json:"tx_airtime_pct"`
	RxAirtimePct  *float64 `json:"rx_airtime_pct"`
	RecvErrorRate *float64 `json:"recv_error_rate"`
	IsReboot      bool     `json:"is_reboot_sample,omitempty"`
}

// rawMetricsSample is the raw DB row before delta computation.
type rawMetricsSample struct {
	Timestamp   string
	NoiseFloor  *float64
	TxAirSecs   *int
	RxAirSecs   *int
	RecvErrors  *int
	BatteryMv   *int
	PacketsSent *int
	PacketsRecv *int
}

// GetObserverMetrics returns time-series metrics with server-side delta computation.
// resolution: "5m" (raw), "1h", "1d"
// sampleIntervalSec: expected interval between samples (default 300)
func (db *DB) GetObserverMetrics(observerID, since, until, resolution string, sampleIntervalSec int) ([]MetricsSample, []string, error) {
	// The ingestor creates observer_metrics; a database it has not migrated yet
	// answers the normal empty shape (#1196).
	if !db.hasObserverMetrics() {
		return nil, nil, nil
	}
	if sampleIntervalSec <= 0 {
		sampleIntervalSec = 300
	}

	// Build query based on resolution
	var query string
	args := []interface{}{observerID}

	// Determine the effective bucket size for gap threshold scaling.
	// For raw data (5m), use sampleIntervalSec. For aggregated resolutions,
	// use the bucket duration so consecutive buckets aren't treated as gaps.
	bucketSizeSec := sampleIntervalSec
	switch resolution {
	case "1h":
		bucketSizeSec = 3600
		// Use LAST value per bucket (latest timestamp) instead of MAX to preserve
		// reboot semantics: if a device reboots mid-bucket, the last sample is the
		// post-reboot baseline, not the pre-reboot high-water mark.
		query = `SELECT ts, noise_floor, tx_air_secs, rx_air_secs, recv_errors, battery_mv, packets_sent, packets_recv FROM (
			SELECT
				strftime('%Y-%m-%dT%H:00:00Z', timestamp) as ts,
				noise_floor, tx_air_secs, rx_air_secs, recv_errors, battery_mv, packets_sent, packets_recv,
				ROW_NUMBER() OVER (PARTITION BY observer_id, strftime('%Y-%m-%dT%H:00:00Z', timestamp) ORDER BY timestamp DESC) as rn
			FROM observer_metrics WHERE observer_id = ?`
	case "1d":
		bucketSizeSec = 86400
		query = `SELECT ts, noise_floor, tx_air_secs, rx_air_secs, recv_errors, battery_mv, packets_sent, packets_recv FROM (
			SELECT
				strftime('%Y-%m-%dT00:00:00Z', timestamp) as ts,
				noise_floor, tx_air_secs, rx_air_secs, recv_errors, battery_mv, packets_sent, packets_recv,
				ROW_NUMBER() OVER (PARTITION BY observer_id, strftime('%Y-%m-%dT00:00:00Z', timestamp) ORDER BY timestamp DESC) as rn
			FROM observer_metrics WHERE observer_id = ?`
	default: // "5m" or raw
		query = `SELECT timestamp, noise_floor, tx_air_secs, rx_air_secs, recv_errors, battery_mv, packets_sent, packets_recv
			FROM observer_metrics WHERE observer_id = ?`
	}

	if since != "" {
		query += " AND timestamp >= ?"
		args = append(args, since)
	}
	if until != "" {
		query += " AND timestamp <= ?"
		args = append(args, until)
	}

	switch resolution {
	case "1h", "1d":
		query += ") WHERE rn = 1 ORDER BY ts ASC"
	default:
		query += " ORDER BY timestamp ASC"
	}

	rows, err := db.conn.Query(query, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	var raw []rawMetricsSample
	for rows.Next() {
		var s rawMetricsSample
		if err := rows.Scan(&s.Timestamp, &s.NoiseFloor, &s.TxAirSecs, &s.RxAirSecs, &s.RecvErrors, &s.BatteryMv, &s.PacketsSent, &s.PacketsRecv); err != nil {
			return nil, nil, err
		}
		raw = append(raw, s)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	// Compute deltas between consecutive samples.
	// bucketSizeSec determines gap threshold: for raw data it's sampleIntervalSec,
	// for aggregated resolutions it's the bucket duration (3600 for 1h, 86400 for 1d).
	return computeDeltas(raw, bucketSizeSec)
}

// computeDeltas computes per-interval rates from cumulative counters.
// Handles reboots (counter reset) and gaps (missing samples).
// bucketSizeSec is the expected interval between consecutive points
// (sampleInterval for raw data, bucket duration for aggregated resolutions).
func computeDeltas(raw []rawMetricsSample, bucketSizeSec int) ([]MetricsSample, []string, error) {
	if len(raw) == 0 {
		return nil, nil, nil
	}

	gapThreshold := float64(bucketSizeSec) * 2.0
	result := make([]MetricsSample, 0, len(raw))
	var reboots []string

	for i, cur := range raw {
		s := MetricsSample{
			Timestamp:  cur.Timestamp,
			NoiseFloor: cur.NoiseFloor,
			BatteryMv:  cur.BatteryMv,
		}

		if i == 0 {
			// First sample: no delta possible
			result = append(result, s)
			continue
		}

		prev := raw[i-1]

		// Check for gap
		curT, err1 := time.Parse(time.RFC3339, cur.Timestamp)
		prevT, err2 := time.Parse(time.RFC3339, prev.Timestamp)
		if err1 != nil || err2 != nil {
			result = append(result, s)
			continue
		}
		intervalSecs := curT.Sub(prevT).Seconds()
		if intervalSecs > gapThreshold {
			// Gap detected: insert null deltas (don't interpolate)
			result = append(result, s)
			continue
		}
		if intervalSecs <= 0 {
			result = append(result, s)
			continue
		}

		// Detect reboot: any cumulative counter decreased
		isReboot := false
		if cur.TxAirSecs != nil && prev.TxAirSecs != nil && *cur.TxAirSecs < *prev.TxAirSecs {
			isReboot = true
		}
		if cur.RxAirSecs != nil && prev.RxAirSecs != nil && *cur.RxAirSecs < *prev.RxAirSecs {
			isReboot = true
		}
		if cur.RecvErrors != nil && prev.RecvErrors != nil && *cur.RecvErrors < *prev.RecvErrors {
			isReboot = true
		}
		if cur.PacketsSent != nil && prev.PacketsSent != nil && *cur.PacketsSent < *prev.PacketsSent {
			isReboot = true
		}
		if cur.PacketsRecv != nil && prev.PacketsRecv != nil && *cur.PacketsRecv < *prev.PacketsRecv {
			isReboot = true
		}

		if isReboot {
			s.IsReboot = true
			reboots = append(reboots, cur.Timestamp)
			// Skip delta computation for reboot samples — use as new baseline
			result = append(result, s)
			continue
		}

		// Compute TX airtime percentage
		if cur.TxAirSecs != nil && prev.TxAirSecs != nil {
			delta := float64(*cur.TxAirSecs - *prev.TxAirSecs)
			pct := (delta / intervalSecs) * 100.0
			if pct < 0 {
				pct = 0
			}
			if pct > 100 {
				pct = 100
			}
			result_pct := math.Round(pct*100) / 100
			s.TxAirtimePct = &result_pct
		}

		// Compute RX airtime percentage
		if cur.RxAirSecs != nil && prev.RxAirSecs != nil {
			delta := float64(*cur.RxAirSecs - *prev.RxAirSecs)
			pct := (delta / intervalSecs) * 100.0
			if pct < 0 {
				pct = 0
			}
			if pct > 100 {
				pct = 100
			}
			result_pct := math.Round(pct*100) / 100
			s.RxAirtimePct = &result_pct
		}

		// Compute recv error rate
		if cur.RecvErrors != nil && prev.RecvErrors != nil &&
			cur.PacketsRecv != nil && prev.PacketsRecv != nil {
			deltaErrors := float64(*cur.RecvErrors - *prev.RecvErrors)
			deltaRecv := float64(*cur.PacketsRecv - *prev.PacketsRecv)
			total := deltaRecv + deltaErrors
			if total > 0 {
				rate := (deltaErrors / total) * 100.0
				rate = math.Round(rate*100) / 100
				s.RecvErrorRate = &rate
			}
		}

		result = append(result, s)
	}

	return result, reboots, nil
}

// MetricsSummaryRow holds summary data for one observer.
type MetricsSummaryRow struct {
	ObserverID    string     `json:"observer_id"`
	ObserverName  *string    `json:"observer_name"`
	IATA          string     `json:"iata,omitempty"`
	CurrentNF     *float64   `json:"current_noise_floor"`
	AvgNF         *float64   `json:"avg_noise_floor_24h"`
	MaxNF         *float64   `json:"max_noise_floor_24h"`
	CurrentBattMv *int       `json:"battery_mv"`
	SampleCount   int        `json:"sample_count"`
	Sparkline     []*float64 `json:"sparkline"`
	// Airtime share over the hour before now, whatever the window (#479).
	TxAirtimePct1h *float64 `json:"tx_airtime_pct_1h"`
	RxAirtimePct1h *float64 `json:"rx_airtime_pct_1h"`
}

// GetMetricsSummary returns a fleet summary of observer metrics within a time window.
// Uses a CTE with ROW_NUMBER to get latest values in a single pass (no correlated subqueries).
// Also returns sparkline data (noise_floor time series) per observer, and the
// TX/RX airtime share over the hour before now.
func (db *DB) GetMetricsSummary(since string, now time.Time) ([]MetricsSummaryRow, error) {
	// The ingestor creates observer_metrics; before it has, there are no
	// metrics yet, not an error (#1196).
	if !db.hasObserverMetrics() {
		return nil, nil
	}
	query := `
		WITH ranked AS (
			SELECT observer_id, noise_floor, battery_mv,
				ROW_NUMBER() OVER (PARTITION BY observer_id ORDER BY timestamp DESC) as rn
			FROM observer_metrics
			WHERE timestamp >= ?
		)
		SELECT m.observer_id, o.name, COALESCE(o.iata, '') as iata,
			r.noise_floor as current_nf,
			AVG(m.noise_floor) as avg_nf,
			MAX(m.noise_floor) as max_nf,
			r.battery_mv as current_batt,
			COUNT(*) as sample_count
		FROM observer_metrics m
		LEFT JOIN observers o ON o.id = m.observer_id
		LEFT JOIN ranked r ON r.observer_id = m.observer_id AND r.rn = 1
		WHERE m.timestamp >= ?
		GROUP BY m.observer_id
		ORDER BY max_nf DESC
	`
	rows, err := db.conn.Query(query, since, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var result []MetricsSummaryRow
	for rows.Next() {
		var s MetricsSummaryRow
		if err := rows.Scan(&s.ObserverID, &s.ObserverName, &s.IATA, &s.CurrentNF, &s.AvgNF, &s.MaxNF, &s.CurrentBattMv, &s.SampleCount); err != nil {
			return nil, err
		}
		result = append(result, s)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Fetch sparkline data (noise_floor series) for all observers in one query
	if len(result) > 0 {
		sparkQuery := `SELECT observer_id, noise_floor FROM observer_metrics
			WHERE timestamp >= ? ORDER BY observer_id, timestamp ASC`
		sparkRows, err := db.conn.Query(sparkQuery, since)
		if err != nil {
			return nil, err
		}
		defer sparkRows.Close()

		sparkMap := make(map[string][]*float64)
		for sparkRows.Next() {
			var oid string
			var nf *float64
			if err := sparkRows.Scan(&oid, &nf); err != nil {
				return nil, err
			}
			sparkMap[oid] = append(sparkMap[oid], nf)
		}
		if err := sparkRows.Err(); err != nil {
			return nil, err
		}

		for i := range result {
			if s, ok := sparkMap[result[i].ObserverID]; ok {
				result[i].Sparkline = s
			}
		}

		if err := db.fillAirtime1h(result, now); err != nil {
			return nil, err
		}
	}

	return result, nil
}

// fillAirtime1h sets the rolling 1 h TX/RX airtime share on each row from
// the cumulative counters sampled in the hour before now, in one query.
func (db *DB) fillAirtime1h(rows []MetricsSummaryRow, now time.Time) error {
	since := now.Add(-airtimeWindow).Format(time.RFC3339)
	q, err := db.conn.Query(`SELECT observer_id, timestamp, tx_air_secs, rx_air_secs
		FROM observer_metrics WHERE timestamp >= ? ORDER BY observer_id, timestamp ASC`, since)
	if err != nil {
		return err
	}
	defer q.Close()

	tx := make(map[string][]airtimePoint)
	rx := make(map[string][]airtimePoint)
	for q.Next() {
		var oid, ts string
		var txSecs, rxSecs *int
		if err := q.Scan(&oid, &ts, &txSecs, &rxSecs); err != nil {
			return err
		}
		at, err := time.Parse(time.RFC3339, ts)
		if err != nil {
			continue
		}
		tx[oid] = append(tx[oid], airtimePoint{At: at, Secs: txSecs})
		rx[oid] = append(rx[oid], airtimePoint{At: at, Secs: rxSecs})
	}
	if err := q.Err(); err != nil {
		return err
	}
	for i := range rows {
		rows[i].TxAirtimePct1h = rollingAirtimePct(tx[rows[i].ObserverID], now)
		rows[i].RxAirtimePct1h = rollingAirtimePct(rx[rows[i].ObserverID], now)
	}
	return nil
}

// (PruneOldMetrics / RemoveStaleObservers removed in #1283 — see note
// above the MetricsSample type. Ingestor owns these writes now.)

// GetDroppedPackets returns recently dropped packets, newest first.
func (db *DB) GetDroppedPackets(limit int, observerID, nodePubkey string) ([]map[string]interface{}, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	query := `SELECT id, hash, raw_hex, reason, observer_id, observer_name, node_pubkey, node_name, dropped_at FROM dropped_packets`
	var conditions []string
	var args []interface{}
	if observerID != "" {
		conditions = append(conditions, "observer_id = ?")
		args = append(args, observerID)
	}
	if nodePubkey != "" {
		conditions = append(conditions, "node_pubkey = ?")
		args = append(args, nodePubkey)
	}
	if len(conditions) > 0 {
		query += " WHERE " + strings.Join(conditions, " AND ")
	}
	query += " ORDER BY dropped_at DESC LIMIT ?"
	args = append(args, limit)

	rows, err := db.conn.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var results []map[string]interface{}
	for rows.Next() {
		var id int
		var hash, rawHex, reason, obsID, obsName, pubkey, name, droppedAt sql.NullString
		if err := rows.Scan(&id, &hash, &rawHex, &reason, &obsID, &obsName, &pubkey, &name, &droppedAt); err != nil {
			continue
		}
		row := map[string]interface{}{
			"id":            id,
			"hash":          nullStr(hash),
			"reason":        nullStr(reason),
			"observer_id":   nullStr(obsID),
			"observer_name": nullStr(obsName),
			"node_pubkey":   nullStr(pubkey),
			"node_name":     nullStr(name),
			"dropped_at":    nullStr(droppedAt),
		}
		// Only include raw_hex if explicitly requested (it's large)
		if rawHex.Valid {
			row["raw_hex"] = rawHex.String
		}
		results = append(results, row)
	}
	if results == nil {
		results = []map[string]interface{}{}
	}
	return results, nil
}

// GetNodePubkeysInArea returns public keys of nodes whose GPS coordinates
// fall inside the given area polygon or bounding box.
func (db *DB) GetNodePubkeysInArea(entry AreaEntry) ([]string, error) {
	rows, err := db.conn.Query("SELECT public_key, lat, lon FROM nodes WHERE lat IS NOT NULL AND lon IS NOT NULL")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	gf := &geofilter.Config{
		Polygon: entry.Polygon,
		LatMin:  entry.LatMin,
		LatMax:  entry.LatMax,
		LonMin:  entry.LonMin,
		LonMax:  entry.LonMax,
	}

	var result []string
	for rows.Next() {
		var pk string
		var lat, lon sql.NullFloat64
		if err := rows.Scan(&pk, &lat, &lon); err != nil {
			continue
		}
		if !lat.Valid || !lon.Valid {
			continue
		}
		// Skip (0,0) — PassesFilter allows it but these nodes have no real GPS.
		if lat.Float64 == 0 && lon.Float64 == 0 {
			continue
		}
		if geofilter.PassesFilter(lat.Float64, lon.Float64, gf) {
			result = append(result, pk)
		}
	}
	return result, rows.Err()
}

// GetSignatureDropCount returns the total number of dropped packets.
func (db *DB) GetSignatureDropCount() int64 {
	var count int64
	// Table may not exist yet if ingestor hasn't run the migration
	err := db.conn.QueryRow("SELECT COUNT(*) FROM dropped_packets").Scan(&count)
	if err != nil {
		return 0
	}
	return count
}

func (db *DB) GetScopeStats(window string) (*ScopeStatsResponse, error) {
	if !db.hasScopeName() {
		return nil, fmt.Errorf("scope_name column not present — run ingestor to apply migrations")
	}
	support := db.scopeSupportSnapshot(context.Background())

	var since string
	var bucketExpr string
	switch window {
	case "1h":
		since = time.Now().Add(-1 * time.Hour).UTC().Format(time.RFC3339)
		// 5-minute buckets
		bucketExpr = `strftime('%Y-%m-%dT%H:', first_seen) || printf('%02d', (CAST(strftime('%M', first_seen) AS INTEGER) / 5) * 5) || ':00Z'`
	case "7d":
		since = time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
		// 6-hour buckets
		bucketExpr = `strftime('%Y-%m-%dT', first_seen) || printf('%02d', (CAST(strftime('%H', first_seen) AS INTEGER) / 6) * 6) || ':00:00Z'`
	default: // "24h"
		window = "24h"
		since = time.Now().Add(-24 * time.Hour).UTC().Format(time.RFC3339)
		// 1-hour buckets
		bucketExpr = `strftime('%Y-%m-%dT%H:00:00Z', first_seen)`
	}

	resp := &ScopeStatsResponse{Window: window}

	// Summary counts
	row := db.conn.QueryRow(`
		SELECT
			COUNT(*) AS transport_total,
			COUNT(scope_name) AS scoped,
			COALESCE(SUM(CASE WHEN scope_name IS NULL THEN 1 ELSE 0 END), 0) AS unscoped,
			COALESCE(SUM(CASE WHEN scope_name = '' THEN 1 ELSE 0 END), 0) AS unknown_scope
		FROM transmissions
		WHERE `+routeTypeTransportSQL+` AND first_seen >= ?
	`, since)
	if err := row.Scan(
		&resp.Summary.TransportTotal,
		&resp.Summary.Scoped,
		&resp.Summary.Unscoped,
		&resp.Summary.UnknownScope,
	); err != nil {
		return nil, fmt.Errorf("scope summary query: %w", err)
	}

	// #1838: non-transport routes (FLOOD=1, DIRECT=2) never carry
	// transport_code_1 per MeshCore protocol, so they are inherently unscoped.
	// Fold their count into Summary.Unscoped so the analytics denominator
	// reflects total-observed-transmissions rather than only transport-eligible.
	var nonTransportUnscoped int
	if err := db.conn.QueryRow(`
		SELECT COUNT(*) FROM transmissions
		WHERE `+routeTypeNonTransportSQL+` AND first_seen >= ?
	`, since).Scan(&nonTransportUnscoped); err != nil {
		return nil, fmt.Errorf("scope non-transport count query: %w", err)
	}
	resp.Summary.Unscoped += nonTransportUnscoped

	// Per-region counts (named regions only)
	rows, err := db.conn.Query(`
		SELECT scope_name, COUNT(*) AS cnt
		FROM transmissions
		WHERE `+routeTypeTransportSQL+` AND scope_name IS NOT NULL AND scope_name != '' AND first_seen >= ?
		GROUP BY scope_name
		ORDER BY cnt DESC
	`, since)
	if err != nil {
		return nil, fmt.Errorf("scope byRegion query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var rc ScopeRegionCount
		if rows.Scan(&rc.Name, &rc.Count) == nil {
			if support.Has(rc.Name) {
				resp.ByRegion = append(resp.ByRegion, rc)
			} else {
				resp.Summary.UnknownScope += rc.Count
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("scope byRegion iteration: %w", err)
	}
	if resp.ByRegion == nil {
		resp.ByRegion = []ScopeRegionCount{}
	}

	// Time series
	tsQuery := fmt.Sprintf(`
		SELECT %s AS bucket,
			COUNT(scope_name) AS scoped,
			SUM(CASE WHEN scope_name IS NULL THEN 1 ELSE 0 END) AS unscoped
		FROM transmissions
		WHERE `+routeTypeTransportSQL+` AND first_seen >= ?
		GROUP BY bucket
		ORDER BY bucket
	`, bucketExpr)
	tsRows, err := db.conn.Query(tsQuery, since)
	if err != nil {
		return nil, fmt.Errorf("scope timeseries query: %w", err)
	}
	defer tsRows.Close()
	for tsRows.Next() {
		var pt ScopeTimePoint
		if tsRows.Scan(&pt.T, &pt.Scoped, &pt.Unscoped) == nil {
			resp.TimeSeries = append(resp.TimeSeries, pt)
		}
	}
	if err := tsRows.Err(); err != nil {
		return nil, fmt.Errorf("scope timeseries iteration: %w", err)
	}
	if resp.TimeSeries == nil {
		resp.TimeSeries = []ScopeTimePoint{}
	}

	// Hour-of-day activity per region: same named-region set as ByRegion,
	// but bucketed by hour-of-day (0-23, UTC) instead of chronological
	// time — answers "when during a typical day is this region active"
	// rather than "how did volume change over the window". Aggregated
	// across every day in the window, so this reads best on 7d (a single
	// 1h/24h window won't show a meaningful daily shape).
	hourRows, err := db.conn.Query(`
		SELECT scope_name, CAST(strftime('%H', first_seen) AS INTEGER) AS hour, COUNT(*) AS cnt
		FROM transmissions
		WHERE `+routeTypeTransportSQL+` AND scope_name IS NOT NULL AND scope_name != '' AND first_seen >= ?
		GROUP BY scope_name, hour
	`, since)
	if err != nil {
		return nil, fmt.Errorf("scope hourly activity query: %w", err)
	}
	defer hourRows.Close()
	hourly := make(map[string]*ScopeHourlyActivity)
	var hourlyOrder []string
	for hourRows.Next() {
		var region string
		var hour, cnt int
		if hourRows.Scan(&region, &hour, &cnt) != nil {
			continue
		}
		if hour < 0 || hour > 23 || !support.Has(region) {
			continue
		}
		ha, ok := hourly[region]
		if !ok {
			ha = &ScopeHourlyActivity{Region: region}
			hourly[region] = ha
			hourlyOrder = append(hourlyOrder, region)
		}
		ha.Hours[hour] = cnt
	}
	if err := hourRows.Err(); err != nil {
		return nil, fmt.Errorf("scope hourly activity iteration: %w", err)
	}
	resp.HourlyActivityByRegion = make([]ScopeHourlyActivity, 0, len(hourlyOrder))
	for _, region := range hourlyOrder {
		resp.HourlyActivityByRegion = append(resp.HourlyActivityByRegion, *hourly[region])
	}
	sort.Slice(resp.HourlyActivityByRegion, func(i, j int) bool {
		return resp.HourlyActivityByRegion[i].Region < resp.HourlyActivityByRegion[j].Region
	})

	return resp, nil
}

// GetHopDepthAnalytics answers, network-wide over the given window, two
// questions that share the same expensive "walk every resolved relay path"
// pass — see HopDepthAnalyticsResponse's doc comment for the full
// rationale. "Scoped" here is derived purely from route_type
// (TRANSPORT_FLOOD=0/TRANSPORT_DIRECT=3 vs FLOOD=1/DIRECT=2, the same
// convention used throughout this codebase — e.g. computeHopAnalyticsTransport),
// not the scope_name column, so this works even on schemas predating #899.
//
// A transmission can have resolved_path stored on more than one
// observation; this keeps whichever has the MOST entries per transmission
// (a proxy for "most complete"), matching fetchResolvedPathForTxBest's
// "longest wins" selection without needing per-tx round trips.
func (db *DB) GetHopDepthAnalytics(window string) (*HopDepthAnalyticsResponse, error) {
	var since string
	var bucketExpr string
	switch window {
	case "1h":
		since = time.Now().Add(-1 * time.Hour).UTC().Format(time.RFC3339)
		// 5-minute buckets -- same bucketing as GetScopeStats' TimeSeries.
		bucketExpr = `strftime('%Y-%m-%dT%H:', t.first_seen) || printf('%02d', (CAST(strftime('%M', t.first_seen) AS INTEGER) / 5) * 5) || ':00Z'`
	case "7d":
		since = time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
		// 6-hour buckets
		bucketExpr = `strftime('%Y-%m-%dT', t.first_seen) || printf('%02d', (CAST(strftime('%H', t.first_seen) AS INTEGER) / 6) * 6) || ':00:00Z'`
	default:
		window = "24h"
		since = time.Now().Add(-24 * time.Hour).UTC().Format(time.RFC3339)
		// 1-hour buckets
		bucketExpr = `strftime('%Y-%m-%dT%H:00:00Z', t.first_seen)`
	}

	rows, err := db.conn.Query(`
		SELECT t.id, t.route_type, t.payload_type, o.resolved_path, `+bucketExpr+` AS bucket
		FROM transmissions t
		JOIN observations o ON o.transmission_id = t.id
		WHERE t.first_seen > ? AND o.resolved_path IS NOT NULL AND o.resolved_path != ''`, since)
	if err != nil {
		return nil, fmt.Errorf("hop depth analytics query: %w", err)
	}
	defer rows.Close()

	type txInfo struct {
		routeType   sql.NullInt64
		payloadType sql.NullInt64
		bestPath    []*string
		bucket      string
	}
	byTx := make(map[int]*txInfo)
	for rows.Next() {
		var txID int
		var routeType, payloadType sql.NullInt64
		var rpJSON, bucket string
		if err := rows.Scan(&txID, &routeType, &payloadType, &rpJSON, &bucket); err != nil {
			continue
		}
		rp := unmarshalResolvedPath(rpJSON)
		if len(rp) == 0 {
			continue
		}
		cur, ok := byTx[txID]
		if !ok {
			byTx[txID] = &txInfo{routeType: routeType, payloadType: payloadType, bestPath: rp, bucket: bucket}
			continue
		}
		if len(rp) > len(cur.bestPath) {
			cur.bestPath = rp
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("hop depth analytics iteration: %w", err)
	}

	scopedBuckets := map[int]int{}
	unscopedBuckets := map[int]int{}
	repeaterHops := map[string][]int{}
	// Same scoped/unscoped hop-index tally as scopedBuckets/unscopedBuckets
	// above, but split by time bucket too -- feeds TimeSeries, answering
	// "is containment getting better or worse over the window" instead of
	// just a single window-wide snapshot.
	scopedByTimeBucket := map[string]map[int]int{}
	unscopedByTimeBucket := map[string]map[int]int{}

	for _, info := range byTx {
		if !info.routeType.Valid {
			continue
		}
		rt := int(info.routeType.Int64)
		isFlood := rt == routeTypeFlood || rt == RouteTransportFlood
		if !isFlood {
			continue
		}
		scoped := rt == RouteTransportFlood
		isAdvert := info.payloadType.Valid && int(info.payloadType.Int64) == payloadTypeAdvert
		isUnscopedFlood := rt == routeTypeFlood && !isAdvert

		for idx, pk := range info.bestPath {
			if scoped {
				scopedBuckets[idx]++
				if scopedByTimeBucket[info.bucket] == nil {
					scopedByTimeBucket[info.bucket] = map[int]int{}
				}
				scopedByTimeBucket[info.bucket][idx]++
			} else {
				unscopedBuckets[idx]++
				if unscopedByTimeBucket[info.bucket] == nil {
					unscopedByTimeBucket[info.bucket] = map[int]int{}
				}
				unscopedByTimeBucket[info.bucket][idx]++
			}
			if isUnscopedFlood && pk != nil && *pk != "" {
				repeaterHops[*pk] = append(repeaterHops[*pk], idx)
			}
		}
	}

	toSortedBuckets := func(m map[int]int) []HopDepthBucket {
		out := make([]HopDepthBucket, 0, len(m))
		for hops, count := range m {
			out = append(out, HopDepthBucket{Hops: hops, Count: count})
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Hops < out[j].Hops })
		return out
	}

	// medianHopFromCounts mirrors the frontend's hopDepthBucketStats: the
	// smallest hop value whose cumulative count reaches half the total --
	// a histogram-based median consistent with how ScopedHopDepth/
	// UnscopedHopDepth's medians are read client-side, rather than
	// introducing a second, subtly different median definition here.
	medianHopFromCounts := func(counts map[int]int) *int {
		total := 0
		for _, c := range counts {
			total += c
		}
		if total == 0 {
			return nil
		}
		hops := make([]int, 0, len(counts))
		for h := range counts {
			hops = append(hops, h)
		}
		sort.Ints(hops)
		cum := 0
		for _, h := range hops {
			cum += counts[h]
			if cum*2 >= total {
				v := h
				return &v
			}
		}
		return nil
	}

	bucketSet := map[string]bool{}
	for b := range scopedByTimeBucket {
		bucketSet[b] = true
	}
	for b := range unscopedByTimeBucket {
		bucketSet[b] = true
	}
	timeBuckets := make([]string, 0, len(bucketSet))
	for b := range bucketSet {
		timeBuckets = append(timeBuckets, b)
	}
	sort.Strings(timeBuckets)
	timeSeries := make([]HopDepthTimePoint, 0, len(timeBuckets))
	for _, b := range timeBuckets {
		timeSeries = append(timeSeries, HopDepthTimePoint{
			T:                 b,
			ScopedMedianHop:   medianHopFromCounts(scopedByTimeBucket[b]),
			UnscopedMedianHop: medianHopFromCounts(unscopedByTimeBucket[b]),
		})
	}

	// Only repeater/room nodes are meaningful here (matches the Foreign
	// Traffic tab's existing "Repeaters Relaying Unscoped Traffic" role
	// filter) -- look up name/role for the pubkeys that actually relayed
	// unscoped flood traffic in this window, rather than every known node.
	pubkeys := make([]string, 0, len(repeaterHops))
	for pk := range repeaterHops {
		pubkeys = append(pubkeys, pk)
	}
	names, roles := db.namesAndRolesForPubkeys(pubkeys)

	unscopedByRepeater := make([]RepeaterUnscopedHopDepth, 0, len(repeaterHops))
	for pk, hops := range repeaterHops {
		if roles[pk] != "repeater" && roles[pk] != "room" {
			continue
		}
		sort.Ints(hops)
		n := len(hops)
		median := float64(hops[n/2])
		if n%2 == 0 {
			median = float64(hops[n/2-1]+hops[n/2]) / 2
		}
		name := names[pk]
		if name == "" {
			name = pk
		}
		unscopedByRepeater = append(unscopedByRepeater, RepeaterUnscopedHopDepth{
			PublicKey:  pk,
			Name:       name,
			Count:      n,
			MinHops:    hops[0],
			MedianHops: median,
			MaxHops:    hops[n-1],
		})
	}
	sort.Slice(unscopedByRepeater, func(i, j int) bool { return unscopedByRepeater[i].Count > unscopedByRepeater[j].Count })

	return &HopDepthAnalyticsResponse{
		Window:             window,
		ScopedHopDepth:     toSortedBuckets(scopedBuckets),
		UnscopedHopDepth:   toSortedBuckets(unscopedBuckets),
		UnscopedByRepeater: unscopedByRepeater,
		TimeSeries:         timeSeries,
	}, nil
}

// namesAndRolesForPubkeys bulk-looks-up name/role for a set of pubkeys,
// chunked to stay under SQLite's parameter limit. Missing pubkeys are
// simply absent from the returned maps.
func (db *DB) namesAndRolesForPubkeys(pubkeys []string) (names, roles map[string]string) {
	names = make(map[string]string, len(pubkeys))
	roles = make(map[string]string, len(pubkeys))
	if len(pubkeys) == 0 {
		return names, roles
	}
	const chunkSize = 499
	for start := 0; start < len(pubkeys); start += chunkSize {
		end := start + chunkSize
		if end > len(pubkeys) {
			end = len(pubkeys)
		}
		chunk := pubkeys[start:end]
		placeholders := make([]byte, 0, len(chunk)*2)
		args := make([]interface{}, len(chunk))
		for i, pk := range chunk {
			if i > 0 {
				placeholders = append(placeholders, ',')
			}
			placeholders = append(placeholders, '?')
			args[i] = pk
		}
		query := "SELECT public_key, name, role FROM nodes WHERE public_key IN (" + string(placeholders) + ")"
		rows, err := db.conn.Query(query, args...)
		if err != nil {
			continue
		}
		for rows.Next() {
			var pk string
			var name, role sql.NullString
			if err := rows.Scan(&pk, &name, &role); err != nil {
				continue
			}
			names[pk] = name.String
			roles[pk] = role.String
		}
		rows.Close()
	}
	return names, roles
}

// foreignFlagsForPubkeys bulk-resolves nodes.foreign_advert for a set of
// FULL pubkeys, same chunking/missing-key convention as
// namesAndRolesForPubkeys -- used by the Network Digest origin filter to
// classify node_changes rows (which don't store foreign_advert
// themselves) as domestic/foreign via the node's current state. A pubkey
// absent from the result (deleted from nodes since, e.g. re-pruned) is
// treated as domestic by the caller, matching computeNewNodes' own
// "not set means false" default for this flag.
func (db *DB) foreignFlagsForPubkeys(pubkeys []string) map[string]bool {
	out := make(map[string]bool, len(pubkeys))
	if len(pubkeys) == 0 {
		return out
	}
	const chunkSize = 499
	for start := 0; start < len(pubkeys); start += chunkSize {
		end := start + chunkSize
		if end > len(pubkeys) {
			end = len(pubkeys)
		}
		chunk := pubkeys[start:end]
		placeholders := make([]byte, 0, len(chunk)*2)
		args := make([]interface{}, len(chunk))
		for i, pk := range chunk {
			if i > 0 {
				placeholders = append(placeholders, ',')
			}
			placeholders = append(placeholders, '?')
			args[i] = pk
		}
		query := "SELECT public_key, foreign_advert FROM nodes WHERE public_key IN (" + string(placeholders) + ")"
		rows, err := db.conn.Query(query, args...)
		if err != nil {
			continue
		}
		for rows.Next() {
			var pk string
			var foreignAdvert sql.NullInt64
			if err := rows.Scan(&pk, &foreignAdvert); err != nil {
				continue
			}
			out[pk] = foreignAdvert.Valid && foreignAdvert.Int64 != 0
		}
		rows.Close()
	}
	return out
}

// gpsByPubkeysExact bulk-resolves GPS positions for a set of FULL pubkeys
// via an exact match -- unlike the path-hop prefix machinery (buildPrefixMap
// /resolveEntryPointArea), which only indexes repeater/room-server roles as
// path-hop candidates, this has no role filter: any node type qualifies,
// since a hearing station's own position doesn't depend on whether it could
// ever appear as a relay hop in someone else's path.
func (db *DB) gpsByPubkeysExact(pubkeys []string) map[string][2]float64 {
	result := make(map[string][2]float64, len(pubkeys))
	if len(pubkeys) == 0 {
		return result
	}
	const chunkSize = 499
	for start := 0; start < len(pubkeys); start += chunkSize {
		end := start + chunkSize
		if end > len(pubkeys) {
			end = len(pubkeys)
		}
		chunk := pubkeys[start:end]
		placeholders := make([]byte, 0, len(chunk)*2)
		args := make([]interface{}, len(chunk))
		for i, pk := range chunk {
			if i > 0 {
				placeholders = append(placeholders, ',')
			}
			placeholders = append(placeholders, '?')
			args[i] = pk
		}
		query := "SELECT public_key, lat, lon FROM nodes WHERE public_key IN (" + string(placeholders) + ")"
		rows, err := db.conn.Query(query, args...)
		if err != nil {
			continue
		}
		for rows.Next() {
			var pk string
			var lat, lon sql.NullFloat64
			if rows.Scan(&pk, &lat, &lon) != nil {
				continue
			}
			// (0,0) is the ocean off Ghana, not a real fix -- same
			// exclusion getPacketPath/packetSpreadStats apply.
			if lat.Valid && lon.Valid && !(lat.Float64 == 0 && lon.Float64 == 0) {
				result[pk] = [2]float64{lat.Float64, lon.Float64}
			}
		}
		rows.Close()
	}
	return result
}

// GetChannelMessageScopeStats narrows the scoped/unscoped/unknown question
// to channel chat specifically (payload_type=5), for the given window.
// Unlike GetScopeStats' TransportTotal (route_type 0/3 only), TotalMessages
// here covers ALL route types — most channel chat is plain FLOOD, so
// restricting to transport routes would answer a different question than
// "how many of our channel messages are scoped".
func (db *DB) GetChannelMessageScopeStats(window string) (*ChannelScopeStats, error) {
	if !db.hasScopeName() {
		return nil, fmt.Errorf("scope_name column not present — run ingestor to apply migrations")
	}
	support := db.scopeSupportSnapshot(context.Background())

	var since string
	switch window {
	case "1h":
		since = time.Now().Add(-1 * time.Hour).UTC().Format(time.RFC3339)
	case "7d":
		since = time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
	default:
		since = time.Now().Add(-24 * time.Hour).UTC().Format(time.RFC3339)
	}

	stats := &ChannelScopeStats{}
	rows, err := db.conn.Query(`
		SELECT CASE WHEN `+routeTypeTransportSQL+` THEN scope_name END, COUNT(*)
		FROM transmissions WHERE payload_type = 5 AND first_seen >= ?
		AND route_type IN (0, 1, 2, 3) GROUP BY 1
	`, since)
	if err != nil {
		return nil, fmt.Errorf("channel scope summary query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var scope sql.NullString
		var n int
		if err := rows.Scan(&scope, &n); err != nil {
			return nil, err
		}
		stats.TotalMessages += n
		if !scope.Valid {
			stats.Unscoped += n
		} else {
			stats.Scoped += n
			if !support.Has(scope.String) {
				stats.UnknownScope += n
			}
		}
	}
	return stats, rows.Err()
}

// GetChannelScopeAdoption breaks the channel-messages-only scoped/unscoped
// question (see GetChannelMessageScopeStats) down PER CHANNEL — which
// specific channels (#test, #wardriving, ...) actually use region scoping
// vs which never do. Ordered by message volume; uncapped.
//
// Cardinality isn't a hard bound like the 1-byte hash space alone would
// suggest: encrypted channels ARE bounded to 256 'enc_%02x' buckets, but
// plain-text CHAN channels use the free-form channel name string
// (ingestor/db.go's `json_extract(decoded_json, '$.channel')`), so in
// principle a mesh with many ad-hoc named channels could grow this
// unbounded. In practice payload_type=5 rows within a single window stay
// small enough that this hasn't needed a cap.
func (db *DB) GetChannelScopeAdoption(window string) ([]ChannelScopeAdoption, error) {
	if !db.hasScopeName() {
		return nil, fmt.Errorf("scope_name column not present — run ingestor to apply migrations")
	}
	support := db.scopeSupportSnapshot(context.Background())

	var since string
	switch window {
	case "1h":
		since = time.Now().Add(-1 * time.Hour).UTC().Format(time.RFC3339)
	case "7d":
		since = time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
	default:
		since = time.Now().Add(-24 * time.Hour).UTC().Format(time.RFC3339)
	}

	rows, err := db.conn.Query(`
		SELECT
			COALESCE(NULLIF(channel_hash, ''), '(unknown channel)') AS channel,
			CASE WHEN `+routeTypeTransportSQL+` THEN scope_name END AS label,
			COUNT(*) AS total
		FROM transmissions
		WHERE payload_type = 5 AND first_seen >= ?
		GROUP BY channel, label
		ORDER BY channel, total DESC, label
	`, since)
	if err != nil {
		return nil, fmt.Errorf("channel scope adoption query: %w", err)
	}
	defer rows.Close()

	result := make([]ChannelScopeAdoption, 0)
	for rows.Next() {
		var channel string
		var scope sql.NullString
		var n int
		if err := rows.Scan(&channel, &scope, &n); err != nil {
			return nil, err
		}
		if len(result) == 0 || result[len(result)-1].Channel != channel {
			result = append(result, ChannelScopeAdoption{Channel: channel})
		}
		ca := &result[len(result)-1]
		ca.TotalMessages += n
		switch {
		case !scope.Valid:
			ca.Unscoped += n
		case !support.Has(scope.String):
			ca.UnknownScope += n
		default:
			ca.Scoped += n
			ca.Regions = append(ca.Regions, scope.String)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("channel scope adoption iteration: %w", err)
	}

	sort.SliceStable(result, func(i, j int) bool { return result[i].TotalMessages > result[j].TotalMessages })
	return result, nil
}

// GetWardrivingStats aggregates activity on the given channel (normally
// "#wardriving") over the requested window: message volume over time, who's
// actively sending, which repeater first relayed each message (raw hash
// prefixes — the caller resolves names via /api/resolve-hops), which
// observer stations actually heard the traffic, signal quality (SNR/RSSI)
// over the same time buckets as the activity series, each sender's messages
// grouped into distinct sessions/runs (see buildWardrivingSessions), and any
// senders who explicitly shared their own position (see
// detectWardrivingGPSShares). See WardrivingObserverCoverage
// doc for why observer coverage — not sender GPS — is the reliable half of
// a "where did this reach" picture: MeshMapper's #wardriving messages carry
// an anonymous per-session token by default, not the sender's live
// coordinates (those go to MeshMapper's own server via a separate API call
// we have no visibility into).
func (db *DB) GetWardrivingStats(window, channel string) (*WardrivingStatsResponse, error) {
	var since string
	var bucketExpr string
	windowDur := 24 * time.Hour
	switch window {
	case "1h":
		windowDur = time.Hour
		since = time.Now().Add(-1 * time.Hour).UTC().Format(time.RFC3339)
		bucketExpr = `strftime('%Y-%m-%dT%H:', first_seen) || printf('%02d', (CAST(strftime('%M', first_seen) AS INTEGER) / 5) * 5) || ':00Z'`
	case "7d":
		windowDur = 7 * 24 * time.Hour
		since = time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
		bucketExpr = `strftime('%Y-%m-%dT', first_seen) || printf('%02d', (CAST(strftime('%H', first_seen) AS INTEGER) / 6) * 6) || ':00:00Z'`
	default:
		window = "24h"
		since = time.Now().Add(-24 * time.Hour).UTC().Format(time.RFC3339)
		bucketExpr = `strftime('%Y-%m-%dT%H:00:00Z', first_seen)`
	}

	resp := &WardrivingStatsResponse{Window: window, Channel: channel}

	if err := db.conn.QueryRow(
		`SELECT COUNT(*) FROM transmissions WHERE channel_hash = ? AND payload_type = 5 AND first_seen >= ?`,
		channel, since,
	).Scan(&resp.TotalMessages); err != nil {
		return nil, fmt.Errorf("wardriving total query: %w", err)
	}

	tsQuery := fmt.Sprintf(`
		SELECT %s AS bucket, COUNT(*) AS cnt
		FROM transmissions
		WHERE channel_hash = ? AND payload_type = 5 AND first_seen >= ?
		GROUP BY bucket
		ORDER BY bucket
	`, bucketExpr)
	tsRows, err := db.conn.Query(tsQuery, channel, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving timeseries query: %w", err)
	}
	resp.TimeSeries = make([]WardrivingTimePoint, 0)
	for tsRows.Next() {
		var pt WardrivingTimePoint
		if tsRows.Scan(&pt.T, &pt.Count) == nil {
			resp.TimeSeries = append(resp.TimeSeries, pt)
		}
	}
	tsRows.Close()
	if err := tsRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving timeseries iteration: %w", err)
	}

	senderRows, err := db.conn.Query(`
		SELECT json_extract(decoded_json, '$.sender') AS sender, COUNT(*) AS cnt
		FROM transmissions
		WHERE channel_hash = ? AND payload_type = 5 AND first_seen >= ?
			AND json_extract(decoded_json, '$.sender') IS NOT NULL
			AND json_extract(decoded_json, '$.sender') != ''
		GROUP BY sender
		ORDER BY cnt DESC
	`, channel, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving senders query: %w", err)
	}
	resp.TopSenders = make([]WardrivingSenderCount, 0)
	for senderRows.Next() {
		var sc WardrivingSenderCount
		if senderRows.Scan(&sc.Sender, &sc.Count) == nil {
			resp.TopSenders = append(resp.TopSenders, sc)
		}
	}
	senderRows.Close()
	if err := senderRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving senders iteration: %w", err)
	}

	entryRows, err := db.conn.Query(`
		SELECT json_extract(o.path_json, '$[0]') AS prefix,
			COUNT(*) AS observation_count,
			COUNT(DISTINCT o.transmission_id) AS message_count
		FROM observations o
		JOIN transmissions t ON t.id = o.transmission_id
		WHERE t.channel_hash = ? AND t.payload_type = 5 AND t.first_seen >= ?
			AND o.path_json IS NOT NULL AND json_array_length(o.path_json) > 0
		GROUP BY prefix
		ORDER BY observation_count DESC
	`, channel, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving entry points query: %w", err)
	}
	resp.EntryPoints = make([]WardrivingEntryPrefix, 0)
	for entryRows.Next() {
		var ep WardrivingEntryPrefix
		if entryRows.Scan(&ep.Prefix, &ep.ObservationCount, &ep.MessageCount) == nil {
			resp.EntryPoints = append(resp.EntryPoints, ep)
		}
	}
	entryRows.Close()
	if err := entryRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving entry points iteration: %w", err)
	}

	// observer_pubkey is obs.id in both schemas -- v3's own observer_id
	// column is obs.rowid (the internal key observations.observer_idx
	// references), which is never a real mesh pubkey, so it cannot be
	// joined against nodes.public_key the way the legacy schema's
	// observer_id (== obs.id) can. Selecting obs.id separately gives both
	// schemas the same real-position lookup key (#381).
	var obsQuery string
	if db.isV3() {
		obsQuery = `
			SELECT obs.rowid AS observer_id, obs.id AS observer_pubkey, obs.name, COALESCE(obs.iata, ''),
				COUNT(*) AS observation_count, COUNT(DISTINCT o.transmission_id) AS message_count
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			JOIN observers obs ON obs.rowid = o.observer_idx
			WHERE t.channel_hash = ? AND t.payload_type = 5 AND t.first_seen >= ?
			GROUP BY observer_id
			ORDER BY observation_count DESC`
	} else {
		obsQuery = `
			SELECT obs.id AS observer_id, obs.id AS observer_pubkey, obs.name, COALESCE(obs.iata, ''),
				COUNT(*) AS observation_count, COUNT(DISTINCT o.transmission_id) AS message_count
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			JOIN observers obs ON obs.id = o.observer_id
			WHERE t.channel_hash = ? AND t.payload_type = 5 AND t.first_seen >= ?
			GROUP BY observer_id
			ORDER BY observation_count DESC`
	}
	obsRows, err := db.conn.Query(obsQuery, channel, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving observers query: %w", err)
	}
	type wardrivingObserverRow struct {
		coverage WardrivingObserverCoverage
		pubkey   string
	}
	var obsRowsList []wardrivingObserverRow
	pubkeys := make([]string, 0, 8)
	for obsRows.Next() {
		var oc WardrivingObserverCoverage
		var name, pubkey sql.NullString
		if err := obsRows.Scan(&oc.ObserverID, &pubkey, &name, &oc.IATA, &oc.ObservationCount, &oc.MessageCount); err != nil {
			continue
		}
		oc.ObserverName = name.String
		if oc.ObserverName == "" {
			oc.ObserverName = oc.ObserverID
		}
		pk := strings.ToLower(strings.TrimSpace(pubkey.String))
		if pk != "" {
			pubkeys = append(pubkeys, pk)
		}
		obsRowsList = append(obsRowsList, wardrivingObserverRow{coverage: oc, pubkey: pk})
	}
	obsRows.Close()
	if err := obsRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving observers iteration: %w", err)
	}

	// #381: prefer the observer's real node position over its IATA
	// centroid -- an observer with a real position but an unmapped code
	// must not lose map placement just because the static table doesn't
	// have its code. Unknown stays unknown rather than being guessed.
	positions := db.GetNodePositionsByKeys(pubkeys)
	resp.Observers = make([]WardrivingObserverCoverage, 0, len(obsRowsList))
	for _, row := range obsRowsList {
		oc := row.coverage
		oc.observerPubkey = row.pubkey
		if pos, ok := positions[row.pubkey]; row.pubkey != "" && ok {
			lat, lon := pos.Lat, pos.Lon
			oc.Lat, oc.Lon = &lat, &lon
			oc.PositionSource = PositionSourceReal
		} else if coord, ok := iataCoords[strings.ToUpper(strings.TrimSpace(oc.IATA))]; ok {
			lat, lon := coord.Lat, coord.Lon
			oc.Lat, oc.Lon = &lat, &lon
			oc.PositionSource = PositionSourceIATA
		} else {
			oc.PositionSource = PositionSourceNone
		}
		resp.Observers = append(resp.Observers, oc)
	}

	// Signal quality over time — same bucketing as the activity time series,
	// but averaged across every observation (any observer) in that bucket.
	sigBucketExpr := strings.ReplaceAll(bucketExpr, "first_seen", "t.first_seen")
	sigQuery := fmt.Sprintf(`
		SELECT %s AS bucket, AVG(`+measuredSNRSQL("o.")+`) AS avg_snr, AVG(`+measuredRSSISQL("o.")+`) AS avg_rssi, COUNT(*) AS cnt
		FROM observations o
		JOIN transmissions t ON t.id = o.transmission_id
		WHERE t.channel_hash = ? AND t.payload_type = 5 AND t.first_seen >= ?
		GROUP BY bucket
		ORDER BY bucket
	`, sigBucketExpr)
	sigRows, err := db.conn.Query(sigQuery, channel, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving signal timeseries query: %w", err)
	}
	resp.SignalTimeSeries = make([]WardrivingSignalPoint, 0)
	for sigRows.Next() {
		var sp WardrivingSignalPoint
		if sigRows.Scan(&sp.T, &sp.AvgSNR, &sp.AvgRSSI, &sp.ObservationCount) == nil {
			resp.SignalTimeSeries = append(resp.SignalTimeSeries, sp)
		}
	}
	sigRows.Close()
	if err := sigRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving signal timeseries iteration: %w", err)
	}

	var avgSNR, avgRSSI sql.NullFloat64
	if err := db.conn.QueryRow(`
		SELECT AVG(`+measuredSNRSQL("o.")+`), AVG(`+measuredRSSISQL("o.")+`)
		FROM observations o
		JOIN transmissions t ON t.id = o.transmission_id
		WHERE t.channel_hash = ? AND t.payload_type = 5 AND t.first_seen >= ?
	`, channel, since).Scan(&avgSNR, &avgRSSI); err != nil {
		return nil, fmt.Errorf("wardriving avg signal query: %w", err)
	}
	if avgSNR.Valid {
		v := avgSNR.Float64
		resp.AvgSNR = &v
	}
	if avgRSSI.Valid {
		v := avgRSSI.Float64
		resp.AvgRSSI = &v
	}

	sessions, err := db.buildWardrivingSessions(channel, since)
	if err != nil {
		return nil, err
	}
	resp.Sessions = sessions

	gpsShares, err := db.detectWardrivingGPSShares(channel, since)
	if err != nil {
		return nil, err
	}
	resp.GPSShares = gpsShares

	// Passive wardriving (#1643): discovery requests and answers. Not
	// tied to the channel; the handler names it per request.
	discovery, err := db.getWardrivingDiscovery(since, bucketExpr, windowDur)
	if err != nil {
		return nil, err
	}
	resp.Discovery = discovery

	return resp, nil
}

// wardrivingSessionGapMinutes is the max gap between two consecutive
// messages from the same sender before buildWardrivingSessions treats them
// as separate wardriving runs rather than one continuous session.
const wardrivingSessionGapMinutes = 15.0

// buildWardrivingSessions groups each sender's messages (ordered by time)
// into runs, splitting on any gap over wardrivingSessionGapMinutes. For
// each session it also computes how many distinct entry-point repeaters
// and observers were involved, by unioning the per-transmission
// observation data across every message in that session.
func (db *DB) buildWardrivingSessions(channel, since string) ([]WardrivingSession, error) {
	msgRows, err := db.conn.Query(`
		SELECT id, json_extract(decoded_json, '$.sender') AS sender, first_seen
		FROM transmissions
		WHERE channel_hash = ? AND payload_type = 5 AND first_seen >= ?
			AND json_extract(decoded_json, '$.sender') IS NOT NULL
			AND json_extract(decoded_json, '$.sender') != ''
		ORDER BY sender, first_seen ASC
	`, channel, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving sessions message query: %w", err)
	}
	type txInfo struct {
		id     int64
		sender string
		ts     time.Time
	}
	var txs []txInfo
	for msgRows.Next() {
		var id int64
		var sender, tsStr string
		if err := msgRows.Scan(&id, &sender, &tsStr); err != nil {
			continue
		}
		ts, err := time.Parse(time.RFC3339, tsStr)
		if err != nil {
			continue
		}
		txs = append(txs, txInfo{id: id, sender: sender, ts: ts})
	}
	msgRows.Close()
	if err := msgRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving sessions message iteration: %w", err)
	}

	// Per-transmission entry-point prefixes and observer IDs, so each
	// session can report how many distinct ones it touched.
	var perTxQuery string
	if db.isV3() {
		perTxQuery = `
			SELECT o.transmission_id, json_extract(o.path_json, '$[0]'), obs.rowid
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			JOIN observers obs ON obs.rowid = o.observer_idx
			WHERE t.channel_hash = ? AND t.payload_type = 5 AND t.first_seen >= ?`
	} else {
		perTxQuery = `
			SELECT o.transmission_id, json_extract(o.path_json, '$[0]'), obs.id
			FROM observations o
			JOIN transmissions t ON t.id = o.transmission_id
			JOIN observers obs ON obs.id = o.observer_id
			WHERE t.channel_hash = ? AND t.payload_type = 5 AND t.first_seen >= ?`
	}
	perTxRows, err := db.conn.Query(perTxQuery, channel, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving sessions per-tx query: %w", err)
	}
	txPrefixes := make(map[int64]map[string]bool)
	txObservers := make(map[int64]map[string]bool)
	for perTxRows.Next() {
		var txID int64
		var prefix sql.NullString
		var observerID string
		if err := perTxRows.Scan(&txID, &prefix, &observerID); err != nil {
			continue
		}
		if prefix.Valid && prefix.String != "" {
			if txPrefixes[txID] == nil {
				txPrefixes[txID] = make(map[string]bool)
			}
			txPrefixes[txID][prefix.String] = true
		}
		if txObservers[txID] == nil {
			txObservers[txID] = make(map[string]bool)
		}
		txObservers[txID][observerID] = true
	}
	perTxRows.Close()
	if err := perTxRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving sessions per-tx iteration: %w", err)
	}

	sessions := make([]WardrivingSession, 0)
	var cur *WardrivingSession
	var curPrefixes, curObservers map[string]bool
	var lastTS time.Time
	flush := func() {
		if cur == nil {
			return
		}
		cur.EntryPointCount = len(curPrefixes)
		cur.ObserverCount = len(curObservers)
		for p := range curPrefixes {
			cur.EntryPointPrefixes = append(cur.EntryPointPrefixes, p)
		}
		sort.Strings(cur.EntryPointPrefixes)
		start, errS := time.Parse(time.RFC3339, cur.StartTime)
		end, errE := time.Parse(time.RFC3339, cur.EndTime)
		if errS == nil && errE == nil {
			cur.DurationMinutes = end.Sub(start).Minutes()
		}
		sessions = append(sessions, *cur)
	}
	for _, tx := range txs {
		newSession := cur == nil || cur.Sender != tx.sender || tx.ts.Sub(lastTS).Minutes() > wardrivingSessionGapMinutes
		if newSession {
			flush()
			cur = &WardrivingSession{Sender: tx.sender, StartTime: tx.ts.UTC().Format(time.RFC3339)}
			curPrefixes = make(map[string]bool)
			curObservers = make(map[string]bool)
		}
		cur.EndTime = tx.ts.UTC().Format(time.RFC3339)
		cur.MessageCount++
		cur.TransmissionIDs = append(cur.TransmissionIDs, tx.id)
		for p := range txPrefixes[tx.id] {
			curPrefixes[p] = true
		}
		for o := range txObservers[tx.id] {
			curObservers[o] = true
		}
		lastTS = tx.ts
	}
	flush()

	sort.Slice(sessions, func(i, j int) bool { return sessions[i].StartTime > sessions[j].StartTime })
	return sessions, nil
}

// wardrivingGPSSharePattern matches the plaintext coordinate suffix some
// wardriving clients append after the standard token — e.g.
// "MM:c3e_zJ1rUA:55.59743,13.00128" — confirmed empirically against live
// traffic. This is an explicit choice by that sender's client to share
// their position in-band; CoreScope reads the plaintext numbers, it does
// not decode or infer them from the token itself.
var wardrivingGPSSharePattern = regexp.MustCompile(`^[A-Za-z0-9_-]+:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$`)

// detectWardrivingGPSShares scans every #wardriving message — stored as
// "<sender>: MM:<message>" in decoded_json.text, per decodeGrpTxt's
// "<sender>: <message>" convention — for that coordinate-suffix shape, and
// returns one entry per sender with the most recent position they shared.
// Messages without a coordinate suffix (the standard anonymous token, or
// anything else) are ignored entirely.
func (db *DB) detectWardrivingGPSShares(channel, since string) ([]WardrivingGPSShare, error) {
	rows, err := db.conn.Query(`
		SELECT json_extract(decoded_json, '$.sender'), json_extract(decoded_json, '$.text'), first_seen
		FROM transmissions
		WHERE channel_hash = ? AND payload_type = 5 AND first_seen >= ?
		ORDER BY first_seen ASC
	`, channel, since)
	if err != nil {
		return nil, fmt.Errorf("wardriving gps-share query: %w", err)
	}
	defer rows.Close()

	type shareAgg struct {
		lat, lon float64
		count    int
		lastSeen string
	}
	agg := make(map[string]*shareAgg)

	for rows.Next() {
		var sender, text sql.NullString
		var ts string
		if err := rows.Scan(&sender, &text, &ts); err != nil {
			continue
		}
		if !sender.Valid || !text.Valid || sender.String == "" {
			continue
		}
		// decodeGrpTxt (cmd/ingestor/decoder.go) builds Text as
		// "<sender>: <message>", so the wardriving payload prefix is
		// "<sender>: MM:" — not a bare "MM:" at the start of text.
		prefix := sender.String + ": MM:"
		if !strings.HasPrefix(text.String, prefix) {
			continue
		}
		rest := strings.TrimPrefix(text.String, prefix)
		m := wardrivingGPSSharePattern.FindStringSubmatch(rest)
		if m == nil {
			continue
		}
		lat, errLat := strconv.ParseFloat(m[1], 64)
		lon, errLon := strconv.ParseFloat(m[2], 64)
		if errLat != nil || errLon != nil || lat < -90 || lat > 90 || lon < -180 || lon > 180 {
			continue
		}
		a := agg[sender.String]
		if a == nil {
			a = &shareAgg{}
			agg[sender.String] = a
		}
		a.count++
		// Rows are ordered first_seen ASC, so the last write below wins
		// as the most recent shared position.
		a.lat, a.lon, a.lastSeen = lat, lon, ts
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving gps-share iteration: %w", err)
	}

	shares := make([]WardrivingGPSShare, 0, len(agg))
	for senderName, a := range agg {
		shares = append(shares, WardrivingGPSShare{
			Sender:       senderName,
			Lat:          a.lat,
			Lon:          a.lon,
			MessageCount: a.count,
			LastSeen:     a.lastSeen,
		})
	}
	sort.Slice(shares, func(i, j int) bool { return shares[i].LastSeen > shares[j].LastSeen })
	return shares, nil
}

// wardrivingSenderMessagesLimit caps how many individual messages
// GetWardrivingSenderMessages returns per request — this is a drill-down
// view (one sender, optionally one session), not a bulk export.
const wardrivingSenderMessagesLimit = 200

// GetWardrivingSenderMessages returns one sender's individual #wardriving
// messages in [since, until], most-recent-first: each message's entry-point
// path (path[0] first, same convention as WardrivingEntryPrefix), the
// observers that heard it with their own SNR/RSSI, and Lat/Lon when that
// specific message carried an explicit shared position (see
// detectWardrivingGPSShares). This is the per-message detail behind the
// aggregate Sessions/Entry Points/Coverage views — used when a user drills
// into one sender or one session.
func (db *DB) GetWardrivingSenderMessages(sender, channel, since, until string) (*WardrivingSenderMessagesResponse, error) {
	resp := &WardrivingSenderMessagesResponse{
		Sender: sender, Channel: channel, Since: since, Until: until,
		Messages: make([]WardrivingMessage, 0),
	}

	txRows, err := db.conn.Query(`
		SELECT id, first_seen, json_extract(decoded_json, '$.text')
		FROM transmissions
		WHERE channel_hash = ? AND payload_type = 5 AND first_seen >= ? AND first_seen <= ?
			AND json_extract(decoded_json, '$.sender') = ?
		ORDER BY first_seen DESC
		LIMIT ?
	`, channel, since, until, sender, wardrivingSenderMessagesLimit)
	if err != nil {
		return nil, fmt.Errorf("wardriving sender messages query: %w", err)
	}
	type txRow struct {
		id   int64
		ts   string
		text sql.NullString
	}
	var txs []txRow
	for txRows.Next() {
		var t txRow
		if err := txRows.Scan(&t.id, &t.ts, &t.text); err != nil {
			continue
		}
		txs = append(txs, t)
	}
	txRows.Close()
	if err := txRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving sender messages iteration: %w", err)
	}
	if len(txs) == 0 {
		return resp, nil
	}

	placeholders := make([]string, len(txs))
	args := make([]interface{}, len(txs))
	txIndex := make(map[int64]int, len(txs))
	for i, t := range txs {
		placeholders[i] = "?"
		args[i] = t.id
		txIndex[t.id] = i
	}

	var obsQuery string
	if db.isV3() {
		obsQuery = fmt.Sprintf(`
			SELECT o.transmission_id, obs.id, obs.name, o.snr, o.rssi, o.direction, o.path_json
			FROM observations o
			JOIN observers obs ON obs.rowid = o.observer_idx
			WHERE o.transmission_id IN (%s)
			ORDER BY o.transmission_id, o.id`, strings.Join(placeholders, ","))
	} else {
		obsQuery = fmt.Sprintf(`
			SELECT o.transmission_id, obs.id, obs.name, o.snr, o.rssi, o.direction, o.path_json
			FROM observations o
			JOIN observers obs ON obs.id = o.observer_id
			WHERE o.transmission_id IN (%s)
			ORDER BY o.transmission_id, o.id`, strings.Join(placeholders, ","))
	}
	// #1547: each message's observations first heard first, the lowest id
	// (heardFirst), not by the observer's clock. The order is the
	// transmission_id index's own, so SQLite needs no sort for it.
	obsRows, err := db.conn.Query(obsQuery, args...)
	if err != nil {
		return nil, fmt.Errorf("wardriving sender messages observations query: %w", err)
	}

	type msgAgg struct {
		observations []WardrivingMessageObservation
		pathPrefixes []string
	}
	aggs := make([]*msgAgg, len(txs))
	for i := range aggs {
		aggs[i] = &msgAgg{observations: make([]WardrivingMessageObservation, 0), pathPrefixes: make([]string, 0)}
	}

	for obsRows.Next() {
		var txID int64
		var observerPubkey, observerName sql.NullString
		var snr, rssi sql.NullFloat64
		var direction, pathJSON sql.NullString
		if err := obsRows.Scan(&txID, &observerPubkey, &observerName, &snr, &rssi, &direction, &pathJSON); err != nil {
			continue
		}
		idx, ok := txIndex[txID]
		if !ok {
			continue
		}
		agg := aggs[idx]
		agg.observations = append(agg.observations, WardrivingMessageObservation{
			ObserverName: observerName.String,
			// #1371: as measured; the response has no null, so no reading
			// stays 0 as a NULL column always did.
			SNR:            measuredSNR(snr, rssi, direction.String).Float64,
			RSSI:           measuredRSSI(rssi, direction.String).Float64,
			observerPubkey: observerPubkey.String,
		})
		if pathJSON.Valid && pathJSON.String != "" {
			var path []string
			if json.Unmarshal([]byte(pathJSON.String), &path) == nil && len(path) > len(agg.pathPrefixes) {
				agg.pathPrefixes = path
			}
		}
	}
	obsRows.Close()
	if err := obsRows.Err(); err != nil {
		return nil, fmt.Errorf("wardriving sender messages observations iteration: %w", err)
	}

	for i, t := range txs {
		msg := WardrivingMessage{
			TransmissionID: t.id,
			Timestamp:      t.ts,
			PathPrefixes:   aggs[i].pathPrefixes,
			Observations:   aggs[i].observations,
		}
		if t.text.Valid {
			prefix := sender + ": MM:"
			if strings.HasPrefix(t.text.String, prefix) {
				rest := strings.TrimPrefix(t.text.String, prefix)
				if m := wardrivingGPSSharePattern.FindStringSubmatch(rest); m != nil {
					lat, errLat := strconv.ParseFloat(m[1], 64)
					lon, errLon := strconv.ParseFloat(m[2], 64)
					if errLat == nil && errLon == nil && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 {
						msg.Lat = &lat
						msg.Lon = &lon
					}
				}
			}
		}
		resp.Messages = append(resp.Messages, msg)
	}

	return resp, nil
}

// GetMatchedRegionNames returns the set of scope_name values that have ever
// matched at least one transmission still in retention (NULL and empty-string
// "unknown" rows are excluded). Used to diff against the operator's
// configured hashRegions list and surface which configured regions have
// never actually matched anything — region-utilization analytics.
func (db *DB) GetMatchedRegionNames() (map[string]bool, error) {
	matched := make(map[string]bool)
	if !db.hasScopeName() {
		return matched, nil
	}
	support := db.scopeSupportSnapshot(context.Background())
	rows, err := db.conn.Query(`SELECT DISTINCT scope_name FROM transmissions WHERE scope_name IS NOT NULL AND scope_name != ''`)
	if err != nil {
		return nil, fmt.Errorf("matched region names query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if rows.Scan(&name) == nil && support.Has(name) {
			matched[name] = true
		}
	}
	return matched, rows.Err()
}

// NodeForGeoPrune holds the minimal fields needed for geo-filter pruning.
type NodeForGeoPrune struct {
	PubKey string
	Name   string
	Lat    *float64
	Lon    *float64
}

// GetNodesForGeoPrune returns all nodes with their coordinates for geo-filter evaluation.
// Read-only — safe on the server's mode=ro handle.
func (db *DB) GetNodesForGeoPrune() ([]NodeForGeoPrune, error) {
	rows, err := db.conn.Query("SELECT public_key, name, lat, lon FROM nodes ORDER BY name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var nodes []NodeForGeoPrune
	for rows.Next() {
		var pk string
		var name sql.NullString
		var lat, lon sql.NullFloat64
		if err := rows.Scan(&pk, &name, &lat, &lon); err != nil {
			continue
		}
		n := NodeForGeoPrune{PubKey: pk, Name: name.String}
		if lat.Valid {
			v := lat.Float64
			n.Lat = &v
		}
		if lon.Valid {
			v := lon.Float64
			n.Lon = &v
		}
		nodes = append(nodes, n)
	}
	return nodes, rows.Err()
}

// DeleteNodesByPubkeys was removed in PR #738 follow-up: server is read-only
// (opened with mode=ro after #1283/#1289), so DELETE statements would fail at
// runtime. Geo-prune now flows server → marker file → ingestor; see
// internal/prunequeue and cmd/ingestor/prune_geofilter.go.
