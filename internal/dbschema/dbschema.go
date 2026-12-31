// Package dbschema centralizes schema migrations and read-side schema
// assertions for the CoreScope SQLite DB. Per issue #1287 the writer
// (cmd/ingestor) owns ALL CREATE/ALTER/INSERT/UPDATE/DELETE on schema
// objects; the server (cmd/server) only ASSERTS that the schema is in
// the expected shape. It waits (bounded) while the ingestor's in-progress
// start-up migration is still missing (NotReadyError.Transient) and refuses
// to start otherwise.
//
// Apply(rw, log) runs from the ingestor at startup BEFORE subscribing to
// MQTT. AssertReady(ro) runs from the server at startup and returns an
// error listing every missing column/index/table.
//
// INVARIANT (#1321): Any optional column the SERVER detects via PRAGMA
// (e.g. cmd/server/db.go detectSchema → hasScopeName, hasDefaultScope,
// hasObsRawHex, hasResolvedPath) MUST be added here, in Apply, AND
// asserted in AssertReady. Adding it only to cmd/ingestor/db.go
// applySchema reintroduces the startup-race bug from #1321: the
// server's PRAGMA can run before the ingestor finishes applySchema,
// the boolean caches `false`, and feature endpoints permanently 500
// until the server restarts. Source of truth lives here — full stop.
package dbschema

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// Logger is the minimal logging surface used by Apply. Both cmd/server
// and cmd/ingestor satisfy this with the stdlib `log` package's Printf
// (passed as a closure to avoid an indirect log dependency here).
type Logger func(format string, args ...interface{})

// Apply runs every server-side ensure_* migration against the given
// read-write SQLite connection. Each operation is idempotent
// (IF NOT EXISTS / column-probe-before-ALTER). Safe to call repeatedly.
//
// Called by the ingestor at startup. The server MUST NOT call this —
// it only calls AssertReady.
func Apply(rw *sql.DB, logf Logger) error {
	if logf == nil {
		logf = func(string, ...interface{}) {}
	}
	if err := ensureServerIndexes(rw); err != nil {
		return fmt.Errorf("ensure server indexes: %w", err)
	}
	if err := ensureNeighborEdgesTable(rw); err != nil {
		return fmt.Errorf("ensure neighbor_edges: %w", err)
	}
	if err := ensureInactiveNodesTable(rw); err != nil {
		return fmt.Errorf("ensure inactive_nodes: %w", err)
	}
	if err := ensureResolvedPathColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure resolved_path: %w", err)
	}
	if err := ensureObserverInactiveColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure observers.inactive: %w", err)
	}
	if err := ensureLastPacketAtColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure observers.last_packet_at: %w", err)
	}
	if err := ensureObserverIATAColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure observers.iata: %w", err)
	}
	if err := ensureForeignAdvertColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure foreign_advert: %w", err)
	}
	if err := ensureFromPubkeyColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure from_pubkey: %w", err)
	}
	if err := ensureScopeNameColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure scope_name: %w", err)
	}
	if err := ensureDefaultScopeColumns(rw, logf); err != nil {
		return fmt.Errorf("ensure default_scope: %w", err)
	}
	if err := ensureConfiguredScopeColumns(rw, logf); err != nil {
		return fmt.Errorf("ensure configured_scope: %w", err)
	}
	if err := ensureDefaultScopeConfirmedAtColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure default_scope_confirmed_at: %w", err)
	}
	if err := ensureObservationsRawHexColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure observations.raw_hex: %w", err)
	}
	if err := ensureMultibyteCapColumns(rw, logf); err != nil {
		return fmt.Errorf("ensure multibyte_cap columns: %w", err)
	}
	if err := ensureObserverNaiveClockColumns(rw, logf); err != nil {
		return fmt.Errorf("ensure observers naive-clock columns: %w", err)
	}
	if err := ensureObserverCanRelayColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure observers.can_relay: %w", err)
	}
	if err := ensureObserverCanRelaySeenColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure observers.can_relay_seen: %w", err)
	}
	if err := ensureObserverRoleColumns(rw, logf); err != nil {
		return fmt.Errorf("ensure observers.role: %w", err)
	}
	if err := ensurePingTriggersTable(rw, logf); err != nil {
		return fmt.Errorf("ensure ping_triggers: %w", err)
	}
	if err := ensureNodeChangesTable(rw, logf); err != nil {
		return fmt.Errorf("ensure node_changes: %w", err)
	}
	if err := ensureLastNeighborsReportAtColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure observers.last_neighbors_report_at: %w", err)
	}
	if err := ensureLastNeighborsTotalColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure observers.last_neighbors_total: %w", err)
	}
	if err := ensureObserverNeighborsTable(rw, logf); err != nil {
		return fmt.Errorf("ensure observer_neighbors: %w", err)
	}
	if err := ensureObserverNeighborsPubkeyIndex(rw, logf); err != nil {
		return fmt.Errorf("ensure %s: %w", ObserverNeighborsPubkeyIndex, err)
	}
	if err := ensureObserverNeighborMetricsTable(rw, logf); err != nil {
		return fmt.Errorf("ensure observer_neighbor_metrics: %w", err)
	}
	// #1690: denormalized last_seen on transmissions so cold-load filters
	// on effective recency rather than first-ever first_seen. The column
	// add + index creation are cheap (single ALTER, indexed INTEGER
	// column); the *backfill* from observations is potentially expensive
	// and runs via RunAsyncMigration from the ingestor (see
	// cmd/ingestor/db.go OpenStore).
	if err := ensureTransmissionsLastSeenColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure transmissions.last_seen: %w", err)
	}
	if err := ensureChannelProposalsTable(rw, logf); err != nil {
		return fmt.Errorf("ensure channel_proposals: %w", err)
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS approved_region_scopes (
		name TEXT COLLATE BINARY PRIMARY KEY,
		status TEXT NOT NULL CHECK(status IN ('approved','rejected','revoked')),
		created_at INTEGER NOT NULL,
		reviewed_at INTEGER NOT NULL
	)`); err != nil {
		return fmt.Errorf("ensure approved_region_scopes: %w", err)
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS region_scope_audit (
		request_id TEXT PRIMARY KEY,
		name TEXT COLLATE BINARY NOT NULL,
		operation TEXT NOT NULL,
		previous_status TEXT,
		new_status TEXT NOT NULL,
		decided_at INTEGER NOT NULL
	)`); err != nil {
		return fmt.Errorf("ensure region_scope_audit: %w", err)
	}
	if err := ensureNodeAntennaClaimsTable(rw); err != nil {
		return fmt.Errorf("ensure node_antenna_claims: %w", err)
	}
	if err := ensureAntennaClaimParts(rw, logf); err != nil {
		return fmt.Errorf("ensure node_antenna_claims parts: %w", err)
	}
	if err := ensureAntennaClaimHardware(rw, logf); err != nil {
		return fmt.Errorf("ensure node_antenna_claims hardware: %w", err)
	}
	if err := ensureAntennaClaimStationFields(rw, logf); err != nil {
		return fmt.Errorf("ensure node_antenna_claims station fields: %w", err)
	}
	if err := ensureAntennaClaimPhotos(rw, logf); err != nil {
		return fmt.Errorf("ensure node_claim_photos: %w", err)
	}
	if err := ensureAntennaClaimPhotosV2(rw, logf); err != nil {
		return fmt.Errorf("ensure node_claim_photos v2: %w", err)
	}
	if err := ensureAntennaClaimPhotoChanges(rw); err != nil {
		return fmt.Errorf("ensure node_claim_photo_changes: %w", err)
	}
	if err := ensureAntennaClaimPhotoAutoApprovals(rw); err != nil {
		return fmt.Errorf("ensure node_claim_photo_auto_approvals: %w", err)
	}
	if err := ensureAntennaClaimLinkColumns(rw, logf); err != nil {
		return fmt.Errorf("ensure node_antenna_claims link columns: %w", err)
	}
	if err := ensureAntennaClaimInstallations(rw, logf); err != nil {
		return fmt.Errorf("ensure node_antenna_claims installations: %w", err)
	}
	if err := EnsureAccounts(rw); err != nil {
		return fmt.Errorf("ensure accounts: %w", err)
	}
	if err := EnsureOwnerSnapshots(rw); err != nil {
		return fmt.Errorf("ensure owner_daily_snapshots: %w", err)
	}
	if err := EnsureNetworkDaily(rw); err != nil {
		return fmt.Errorf("ensure network_daily: %w", err)
	}
	if err := EnsureObserverDaily(rw); err != nil {
		return fmt.Errorf("ensure observer_daily: %w", err)
	}
	if err := ensureTransmissionsRouteMaskColumn(rw, logf); err != nil {
		return fmt.Errorf("ensure transmissions.route_mask: %w", err)
	}
	if err := ensureRouteMaskChangesTable(rw, logf); err != nil {
		return fmt.Errorf("ensure route_mask_changes: %w", err)
	}
	if err := ensurePeerNodesTable(rw, logf); err != nil {
		return fmt.Errorf("ensure peer_nodes: %w", err)
	}
	if err := ensureGatewaySchema(rw, logf); err != nil {
		return fmt.Errorf("ensure gateway: %w", err)
	}
	return nil
}

// NotReadyError is AssertReady's error: the required schema items that are
// missing or malformed, and the items whose probe failed (each with its
// error, so no failure can be recorded without the error that classifies it).
type NotReadyError struct {
	Missing []string // human-readable item names; never row data
	Probes  []ProbeFailure
}

// ProbeFailure is a schema item AssertReady could not verify.
type ProbeFailure struct {
	Item string
	Err  error
}

// Items lists every item that is missing, malformed or unverified.
func (e *NotReadyError) Items() []string {
	items := append([]string(nil), e.Missing...)
	for _, p := range e.Probes {
		items = append(items, fmt.Sprintf("%s (probe error: %v)", p.Item, p.Err))
	}
	return items
}

func (e *NotReadyError) Error() string {
	return fmt.Sprintf("schema not migrated by ingestor; restart ingestor first. missing: %s",
		strings.Join(e.Items(), ", "))
}

// Transient reports whether the ingestor resolves the problem by itself
// while it starts: the only missing items are this PR's start-up migration
// still in progress (route_mask_changes not created yet, and possibly the
// transmissions.route_mask column added just before it in the same Apply),
// and every probe failure is SQLite BUSY or LOCKED. Anything else (another
// missing item, a malformed change log, a change log whose migration is
// recorded but whose table is gone, the column missing while the table
// exists, any other SQLite error) is permanent. Classification uses SQLite
// result codes, never error text.
func (e *NotReadyError) Transient() bool {
	if len(e.Missing) == 0 && len(e.Probes) == 0 {
		return false
	}
	tableUnknown := false // not created yet, or its probe was BUSY/LOCKED
	for _, p := range e.Probes {
		if !isBusyOrLocked(p.Err) {
			return false
		}
		if p.Item == "table:route_mask_changes" {
			tableUnknown = true
		}
	}
	for _, m := range e.Missing {
		if m == "table:route_mask_changes" {
			tableUnknown = true
		}
	}
	for _, m := range e.Missing {
		switch {
		case m == AntennaClaimPartsItem, m == AntennaClaimHardwareItem, m == AntennaClaimStationFieldsItem,
			m == AntennaClaimPhotosItem, m == AntennaClaimPhotosV2Item, m == AntennaClaimPhotoChangesItem, m == AntennaClaimLinkItem,
			m == AntennaClaimInstallationsItem:
			// The ingestor runs them at start-up, each in one transaction.
		case m == "table:route_mask_changes":
		case m == "transmissions.route_mask" && tableUnknown:
			// Added by the same Apply, right before the table.
		default:
			return false
		}
	}
	return true
}

// isBusyOrLocked reports whether err carries SQLite primary result code
// SQLITE_BUSY (5) or SQLITE_LOCKED (6), including extended codes such as
// SQLITE_BUSY_SNAPSHOT. The driver's errors expose Code().
func isBusyOrLocked(err error) bool {
	var coded interface{ Code() int }
	if !errors.As(err, &coded) {
		return false
	}
	primary := coded.Code() & 0xff
	return primary == 5 || primary == 6
}

// AssertReady verifies the schema is in the expected shape. The server
// calls this at startup against a read-only connection. A non-nil result is
// a *NotReadyError: the server waits (bounded) while it is Transient() and
// fails otherwise, so the operator restarts the ingestor (which owns
// migrations).
func AssertReady(ro *sql.DB) error { return assertReady(ro, nil) }

// assertReady is AssertReady; tests pass probed to run code right after the
// probe of an item ("table:<name>" or "<table>.<column>").
func assertReady(ro *sql.DB, probed func(item string)) error {
	if probed == nil {
		probed = func(string) {}
	}
	// Every probe reads one snapshot: the ingestor may commit a migration
	// while this runs, and a check that saw half of it would call the
	// in-progress migration permanent.
	tx, err := ro.Begin()
	if err != nil {
		return &NotReadyError{Probes: []ProbeFailure{{Item: "read transaction", Err: err}}}
	}
	defer tx.Rollback()

	var missing []string
	var probes []ProbeFailure
	probeFailed := func(item string, err error) {
		probes = append(probes, ProbeFailure{Item: item, Err: err})
	}

	mustCol := func(table, col string) {
		has, err := tableHasColumn(tx, table, col)
		probed(table + "." + col)
		if err != nil {
			probeFailed(table+"."+col, err)
			return
		}
		if !has {
			missing = append(missing, fmt.Sprintf("%s.%s", table, col))
		}
	}
	tableExists := func(name string) (bool, error) {
		var n int
		err := tx.QueryRow(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`, name).Scan(&n)
		probed("table:" + name)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return err == nil, err
	}
	mustTable := func(name string) {
		ok, err := tableExists(name)
		if err != nil {
			probeFailed("table:"+name, err)
		} else if !ok {
			missing = append(missing, "table:"+name)
		}
	}
	// #89: once the change log exists it must match the approved definition
	// (the ingestor creates table, index and marker in one transaction). A
	// missing table is the migration still to come, unless its marker is
	// already recorded: the ingestor never recreates such a table.
	mustRouteMaskChanges := func() {
		const item = "table:route_mask_changes"
		ok, err := tableExists("route_mask_changes")
		if err != nil {
			probeFailed(item, err)
			return
		}
		if !ok {
			recorded, err := migrationRecorded(tx, RouteMaskChangesMigration)
			switch {
			case err != nil:
				probeFailed(item, err)
			case recorded:
				missing = append(missing, item+" (recorded in _migrations)")
			default:
				missing = append(missing, item)
			}
			return
		}
		for _, col := range []string{"id", "transmission_id", "route_mask", "created_at"} {
			mustCol("route_mask_changes", col)
		}
		var ddl string
		if err := tx.QueryRow(`SELECT sql FROM sqlite_master WHERE type='table' AND name='route_mask_changes'`).Scan(&ddl); err != nil {
			probeFailed("route_mask_changes definition", err)
		} else if !strings.Contains(strings.ToUpper(ddl), "AUTOINCREMENT") {
			missing = append(missing, "route_mask_changes.id AUTOINCREMENT")
		}
		// The index covers exactly transmission_id (columns in index order).
		var cols string
		err = tx.QueryRow(`SELECT COALESCE(group_concat(name, ','), '') FROM (
			SELECT ii.name AS name FROM sqlite_master m, pragma_index_info(m.name) ii
			WHERE m.type='index' AND m.name=? AND m.tbl_name='route_mask_changes' ORDER BY ii.seqno)`, RouteMaskChangesTxIndex).Scan(&cols)
		switch {
		case err != nil:
			probeFailed("index:"+RouteMaskChangesTxIndex, err)
		case cols != "transmission_id":
			missing = append(missing, "index:"+RouteMaskChangesTxIndex)
		}
	}

	mustTable("neighbor_edges")
	mustCol("observations", "resolved_path")
	mustCol("observers", "inactive")
	mustCol("observers", "last_packet_at")
	mustCol("observers", "iata")
	mustCol("nodes", "foreign_advert")
	mustCol("inactive_nodes", "foreign_advert")
	mustCol("transmissions", "from_pubkey")
	// #1690: denormalized recency axis for cold-load. Owned by ingestor
	// (cmd/ingestor/db.go OpenStore: ALTER + index + async backfill);
	// server reads it to filter the hot-window query.
	mustCol("transmissions", "last_seen")
	mustCol("transmissions", "route_mask")
	mustRouteMaskChanges()
	// #1321: server's detectSchema PRAGMA-detects these and caches a
	// boolean. To kill the startup race they're owned + asserted here.
	mustCol("transmissions", "scope_name")
	mustCol("nodes", "default_scope")
	mustCol("inactive_nodes", "default_scope")
	// #1865: confirmed region scopes from the observer /neighbors report.
	mustCol("nodes", "configured_scope")
	mustCol("inactive_nodes", "configured_scope")
	// #1865 follow-up: non-NULL means default_scope was last set from the
	// firmware's self-reported `self.default_scope`, not inferred from a
	// packet observation -- guards against inference downgrading it.
	mustCol("nodes", "default_scope_confirmed_at")
	mustCol("inactive_nodes", "default_scope_confirmed_at")
	mustCol("observations", "raw_hex")
	// Multi-byte capability cache (#1324 follow-up; PR #903 surface).
	// Owned by ingestor — server reads these for O(1) /api/nodes
	// enrichment, ingestor's RunMultibyteCapPersist is the only writer.
	mustCol("nodes", "multibyte_sup")
	mustCol("nodes", "multibyte_evidence")
	mustCol("inactive_nodes", "multibyte_sup")
	mustCol("inactive_nodes", "multibyte_evidence")
	// Issue #1478: per-observer naive-clock skew tracking. Server reads
	// all three to populate ObserverResp.ClockNaive / ClockSkew* fields.
	mustCol("observers", "clock_skew_seconds")
	mustCol("observers", "clock_skew_count_24h")
	mustCol("observers", "clock_last_naive_at")
	// Issue #1290: firmware 1.16 publishes a `repeat: on|off` flag in
	// the MQTT /status JSON. Ingestor persists it as can_relay; server
	// reads it to filter listener-only observers out of the path-hop
	// disambiguator candidate set. Default 1 preserves prior behavior
	// for legacy observers that never sent the field.
	mustCol("observers", "can_relay")
	// Issue #1290 follow-up (PR #1624 MAJOR-2): tri-state badge. The
	// can_relay column defaults to 1 at INSERT, so we cannot distinguish
	// "firmware confirmed repeater" from "legacy observer that never
	// sent a repeat field". can_relay_seen=1 means the ingestor wrote
	// an explicit value; can_relay_seen=0 means leave the UI badge
	// unset (unknown state).
	mustCol("observers", "can_relay_seen")
	mustTable("ping_triggers")
	mustTable("node_changes")
	// #1865 follow-up: which observers send /neighbors reports (opt-in
	// firmware feature). Owned by ingestor — TouchObserverNeighborsReport
	// is the only writer.
	mustCol("observers", "last_neighbors_report_at")
	// #633 M0: observers.last_neighbors_total is NOT asserted. The server
	// detects it through a self-healing schema flag and leaves the
	// neighbour total out until the ingestor has added it, so a server
	// that starts first does not exit (#1208 review N1).
	mustTable("observer_neighbors")
	mustTable("observer_neighbor_metrics")
	// #898: the claims table itself stays optional (a server treats a
	// missing one as no claims), but once it exists the server reads the
	// claim parts, so they must be migrated, and every row must carry a part.
	func() {
		ok, err := tableExists("node_antenna_claims")
		if err != nil {
			probeFailed("table:node_antenna_claims", err)
			return
		}
		if !ok {
			return
		}
		recorded, err := migrationRecorded(tx, AntennaClaimPartsMigration)
		if err != nil {
			probeFailed(AntennaClaimPartsItem, err)
			return
		}
		if !recorded {
			missing = append(missing, AntennaClaimPartsItem)
			return
		}
		for _, c := range antennaClaimPartColumns {
			mustCol("node_antenna_claims", c.name)
		}
		mustTable("node_claim_admin_contacts")
		// #1017: the hardware columns, once the ingestor has added them.
		hw, err := migrationRecorded(tx, AntennaClaimHardwareMigration)
		if err != nil {
			probeFailed(AntennaClaimHardwareItem, err)
		} else if !hw {
			missing = append(missing, AntennaClaimHardwareItem)
		} else {
			for _, c := range antennaClaimHardwareColumns {
				mustCol("node_antenna_claims", c.name)
			}
			// #1017 M3: the station-field columns, added after the
			// hardware ones.
			sf, err := migrationRecorded(tx, AntennaClaimStationFieldsMigration)
			if err != nil {
				probeFailed(AntennaClaimStationFieldsItem, err)
			} else if !sf {
				missing = append(missing, AntennaClaimStationFieldsItem)
			} else {
				for _, c := range antennaClaimStationFieldColumns {
					mustCol("node_antenna_claims", c.name)
				}
				// #1017 M5: the photo table and keep_photos, added
				// after the station fields.
				ph, err := migrationRecorded(tx, AntennaClaimPhotosMigration)
				if err != nil {
					probeFailed(AntennaClaimPhotosItem, err)
				} else if !ph {
					missing = append(missing, AntennaClaimPhotosItem)
				} else {
					for _, c := range antennaClaimPhotoColumns {
						mustCol("node_antenna_claims", c.name)
					}
					mustTable("node_claim_photos")
					// #1304 M1: the photo order, added after the
					// photo table.
					p2, err := migrationRecorded(tx, AntennaClaimPhotosV2Migration)
					if err != nil {
						probeFailed(AntennaClaimPhotosV2Item, err)
					} else if !p2 {
						missing = append(missing, AntennaClaimPhotosV2Item)
					} else {
						for _, c := range antennaClaimPhotoV2Columns {
							mustCol("node_claim_photos", c.name)
						}
						// #1304 M2: the owner's photo change log,
						// added after the photo order.
						pc, err := migrationRecorded(tx, AntennaClaimPhotoChangesMigration)
						if err != nil {
							probeFailed(AntennaClaimPhotoChangesItem, err)
						} else if !pc {
							missing = append(missing, AntennaClaimPhotoChangesItem)
						} else {
							mustTable("node_claim_photo_changes")
						}
					}
				}
				// #1018 M2d: who edited through an account link.
				lc, err := migrationRecorded(tx, AntennaClaimLinkMigration)
				if err != nil {
					probeFailed(AntennaClaimLinkItem, err)
				} else if !lc {
					missing = append(missing, AntennaClaimLinkItem)
				} else {
					for _, c := range antennaClaimLinkColumns {
						mustCol("node_antenna_claims", c.name)
					}
					// #1150: the wider installation CHECK and the
					// note, added after the link columns.
					in, err := migrationRecorded(tx, AntennaClaimInstallationsMigration)
					if err != nil {
						probeFailed(AntennaClaimInstallationsItem, err)
					} else if !in {
						missing = append(missing, AntennaClaimInstallationsItem)
					} else {
						for _, c := range antennaClaimInstallationColumns {
							mustCol("node_antenna_claims", c.name)
						}
					}
				}
			}
		}
		var partless bool
		if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM node_antenna_claims WHERE height_op IS NULL AND details_op IS NULL)`).Scan(&partless); err != nil {
			probeFailed("node_antenna_claims parts", err)
		} else if partless {
			missing = append(missing, "node_antenna_claims rows without a part")
		}
	}()

	if len(missing) > 0 || len(probes) > 0 {
		return &NotReadyError{Missing: missing, Probes: probes}
	}
	return nil
}

// migrationRecorded reports whether the _migrations marker name exists. A
// database without _migrations has recorded nothing yet.
func migrationRecorded(db querier, name string) (bool, error) {
	var n int
	err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='_migrations'`).Scan(&n)
	if err != nil || n == 0 {
		return false, err
	}
	err = db.QueryRow(`SELECT 1 FROM _migrations WHERE name = ?`, name).Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// querier is what *sql.DB and *sql.Tx share for schema probes.
type querier interface {
	Query(query string, args ...interface{}) (*sql.Rows, error)
	QueryRow(query string, args ...interface{}) *sql.Row
}

// TableHasColumn reports whether the given table has the given column.
// Exported because tests and the read-side need it without re-implementing.
func TableHasColumn(db *sql.DB, table, column string) (bool, error) {
	return tableHasColumn(db, table, column)
}

func tableHasColumn(db querier, table, column string) (bool, error) {
	rows, err := db.Query(fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name string
		var ctype sql.NullString
		var notnull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			return false, err
		}
		if name == column {
			return true, nil
		}
	}
	return false, rows.Err()
}

// ─── ensure_* helpers (writer side) ────────────────────────────────────────

func ensureServerIndexes(rw *sql.DB) error {
	stmts := []string{
		`CREATE INDEX IF NOT EXISTS idx_transmissions_first_seen ON transmissions(first_seen)`,
		`CREATE INDEX IF NOT EXISTS idx_transmissions_hash ON transmissions(hash)`,
		`CREATE INDEX IF NOT EXISTS idx_transmissions_payload_type ON transmissions(payload_type)`,
		`CREATE INDEX IF NOT EXISTS idx_observations_timestamp ON observations(timestamp)`,
		`CREATE INDEX IF NOT EXISTS idx_observations_transmission_id ON observations(transmission_id)`,
		// Composite covers GetChannelMessages' grouped MAX(timestamp) per
		// transmission_id (issue #1366 / PR #1368). With this index sqlite can
		// satisfy the aggregate index-only without touching the heap.
		`CREATE INDEX IF NOT EXISTS idx_observations_tx_ts ON observations(transmission_id, timestamp)`,
	}
	for _, s := range stmts {
		if _, err := rw.Exec(s); err != nil {
			return fmt.Errorf("ensure index %q: %w", s, err)
		}
	}
	// observer_idx (v3) vs observer_id (v2) — probe + index the matching one.
	hasIdx, err := TableHasColumn(rw, "observations", "observer_idx")
	if err != nil {
		return err
	}
	if hasIdx {
		if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_observations_observer_idx ON observations(observer_idx)`); err != nil {
			return err
		}
	}
	hasID, err := TableHasColumn(rw, "observations", "observer_id")
	if err != nil {
		return err
	}
	if hasID {
		if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_observations_observer_id ON observations(observer_id)`); err != nil {
			return err
		}
	}
	return nil
}

func ensureNeighborEdgesTable(rw *sql.DB) error {
	_, err := rw.Exec(`CREATE TABLE IF NOT EXISTS neighbor_edges (
		node_a TEXT NOT NULL,
		node_b TEXT NOT NULL,
		count INTEGER DEFAULT 1,
		last_seen TEXT,
		PRIMARY KEY (node_a, node_b)
	)`)
	return err
}

// ensureInactiveNodesTable creates the inactive_nodes table if missing.
// The ingestor's applySchema also creates this table — duplicating it
// here makes dbschema.Apply self-sufficient when called against a
// fixture DB that pre-dates the soft-delete feature (e.g. CI's
// test-fixtures/e2e-fixture.db, which never had any inactive rows).
// Schema kept in sync with cmd/ingestor/db.go:applySchema.
func ensureInactiveNodesTable(rw *sql.DB) error {
	_, err := rw.Exec(`CREATE TABLE IF NOT EXISTS inactive_nodes (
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
	)`)
	if err != nil {
		return err
	}
	_, err = rw.Exec(`CREATE INDEX IF NOT EXISTS idx_inactive_nodes_last_seen ON inactive_nodes(last_seen)`)
	return err
}

func ensureResolvedPathColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "observations", "resolved_path")
	if err != nil {
		return err
	}
	if has {
		return nil
	}
	if _, err := rw.Exec("ALTER TABLE observations ADD COLUMN resolved_path TEXT"); err != nil {
		return err
	}
	logf("[dbschema] added resolved_path column to observations")
	return nil
}

func ensureObserverInactiveColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "observers", "inactive")
	if err != nil {
		return err
	}
	if has {
		return nil
	}
	if _, err := rw.Exec("ALTER TABLE observers ADD COLUMN inactive INTEGER DEFAULT 0"); err != nil {
		return err
	}
	logf("[dbschema] added inactive column to observers")
	return nil
}

func ensureLastPacketAtColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "observers", "last_packet_at")
	if err != nil {
		return err
	}
	if has {
		return nil
	}
	if _, err := rw.Exec("ALTER TABLE observers ADD COLUMN last_packet_at TEXT"); err != nil {
		return err
	}
	logf("[dbschema] added last_packet_at column to observers")
	return nil
}

// ensureLastNeighborsReportAtColumn adds the timestamp of an observer's most
// recent /neighbors MQTT report (#1865 follow-up: cwichura asked for a way
// to identify which observers have the feature enabled, since it's opt-in
// and unavailable on non-PSRAM devices). Written by the ingestor's
// TouchObserverNeighborsReport whenever handleNeighborsReport fires,
// regardless of whether any individual neighbor carried scope evidence.
func ensureLastNeighborsReportAtColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "observers", "last_neighbors_report_at")
	if err != nil {
		return err
	}
	if has {
		return nil
	}
	if _, err := rw.Exec("ALTER TABLE observers ADD COLUMN last_neighbors_report_at TEXT"); err != nil {
		return err
	}
	logf("[dbschema] added last_neighbors_report_at column to observers")
	return nil
}

// ensureLastNeighborsTotalColumn adds observers.last_neighbors_total (#633
// M0). Nullable with no default: NULL means the observer never sent a
// believable total, which the UI must not render as 0. Optional for the
// server, which detects it through a self-healing schema flag.
func ensureLastNeighborsTotalColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "observers", "last_neighbors_total")
	if err != nil {
		return err
	}
	if has {
		return nil
	}
	if _, err := rw.Exec("ALTER TABLE observers ADD COLUMN last_neighbors_total INTEGER"); err != nil {
		return err
	}
	logf("[dbschema] added last_neighbors_total column to observers")
	return nil
}

func ensureObserverIATAColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "observers", "iata")
	if err != nil {
		return err
	}
	if has {
		return nil
	}
	if _, err := rw.Exec("ALTER TABLE observers ADD COLUMN iata TEXT"); err != nil {
		return err
	}
	logf("[dbschema] added iata column to observers")
	return nil
}

func ensureForeignAdvertColumn(rw *sql.DB, logf Logger) error {
	for _, table := range []string{"nodes", "inactive_nodes"} {
		has, err := TableHasColumn(rw, table, "foreign_advert")
		if err != nil {
			return fmt.Errorf("inspect %s: %w", table, err)
		}
		if has {
			continue
		}
		if _, err := rw.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN foreign_advert INTEGER DEFAULT 0", table)); err != nil {
			return err
		}
		logf("[dbschema] added foreign_advert column to %s", table)
	}
	return nil
}

func ensureFromPubkeyColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "transmissions", "from_pubkey")
	if err != nil {
		return err
	}
	if !has {
		if _, err := rw.Exec("ALTER TABLE transmissions ADD COLUMN from_pubkey TEXT"); err != nil {
			return err
		}
		logf("[dbschema] added from_pubkey column to transmissions (#1143)")
	}
	if _, err := rw.Exec("CREATE INDEX IF NOT EXISTS idx_transmissions_from_pubkey ON transmissions(from_pubkey)"); err != nil {
		return err
	}
	return nil
}

// ensureScopeNameColumn adds transmissions.scope_name (+ partial index) and
// records the legacy `_migrations` marker so the ingestor's old gated path
// stays idempotent on existing DBs. Moved here from cmd/ingestor/db.go in
// #1321 to be the canonical source of truth for the optional column the
// server PRAGMA-detects as hasScopeName.
func ensureScopeNameColumn(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	has, err := TableHasColumn(rw, "transmissions", "scope_name")
	if err != nil {
		return err
	}
	if !has {
		if _, err := rw.Exec(`ALTER TABLE transmissions ADD COLUMN scope_name TEXT DEFAULT NULL`); err != nil {
			return fmt.Errorf("alter transmissions add scope_name: %w", err)
		}
		logf("[dbschema] added scope_name column to transmissions (#899)")
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_tx_scope_name ON transmissions(scope_name) WHERE scope_name IS NOT NULL`); err != nil {
		return fmt.Errorf("create idx_tx_scope_name: %w", err)
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('scope_name_v1')`); err != nil {
		return fmt.Errorf("record scope_name_v1: %w", err)
	}
	return nil
}

// ensureDefaultScopeColumns adds default_scope to nodes + inactive_nodes
// and records the `_migrations` marker. Source of truth lives here per
// #1321 (was previously cmd/ingestor/db.go only).
func ensureDefaultScopeColumns(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	for _, table := range []string{"nodes", "inactive_nodes"} {
		has, err := TableHasColumn(rw, table, "default_scope")
		if err != nil {
			return fmt.Errorf("inspect %s.default_scope: %w", table, err)
		}
		if has {
			continue
		}
		if _, err := rw.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN default_scope TEXT DEFAULT NULL`, table)); err != nil {
			return fmt.Errorf("alter %s add default_scope: %w", table, err)
		}
		logf("[dbschema] added default_scope column to %s (#899)", table)
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('nodes_default_scope_v1')`); err != nil {
		return fmt.Errorf("record nodes_default_scope_v1: %w", err)
	}
	return nil
}

// ensureConfiguredScopeColumns adds nodes.configured_scope +
// nodes.configured_scope_at (and mirrors on inactive_nodes) for #1865.
// Unlike default_scope (inferred from observed advert transport scope, and
// overwritten on every observation), configured_scope holds the region scopes
// a node has CONFIGURED, taken as concrete evidence from the observer
// /neighbors report — written only for the observer's own `self` scopes and
// for neighbors whose OTA scope query returned status="responded". The
// server PRAGMA-detects configured_scope as hasConfiguredScope.
func ensureConfiguredScopeColumns(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	for _, table := range []string{"nodes", "inactive_nodes"} {
		for _, col := range []string{"configured_scope", "configured_scope_at"} {
			has, err := TableHasColumn(rw, table, col)
			if err != nil {
				return fmt.Errorf("inspect %s.%s: %w", table, col, err)
			}
			if has {
				continue
			}
			if _, err := rw.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s TEXT DEFAULT NULL`, table, col)); err != nil {
				return fmt.Errorf("alter %s add %s: %w", table, col, err)
			}
			logf("[dbschema] added %s column to %s (#1865)", col, table)
		}
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('nodes_configured_scope_v1')`); err != nil {
		return fmt.Errorf("record nodes_configured_scope_v1: %w", err)
	}
	return nil
}

// ensureDefaultScopeConfirmedAtColumn adds nodes.default_scope_confirmed_at
// (and mirrors on inactive_nodes) for #1865 follow-up: firmware's /neighbors
// report now sends `self.default_scope` (region a node floods to by
// default), a direct self-report distinct from the packet-inferred
// default_scope value. Non-NULL means default_scope was last set from that
// self-report rather than an inferred advert observation -- once confirmed,
// UpdateNodeDefaultScope's inference path must never silently downgrade it
// (same "confirmed evidence outranks inference" precedent as
// configured_scope vs. default_scope itself). The server PRAGMA-detects
// this as hasDefaultScopeConfirmedAt.
func ensureDefaultScopeConfirmedAtColumn(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	for _, table := range []string{"nodes", "inactive_nodes"} {
		has, err := TableHasColumn(rw, table, "default_scope_confirmed_at")
		if err != nil {
			return fmt.Errorf("inspect %s.default_scope_confirmed_at: %w", table, err)
		}
		if has {
			continue
		}
		if _, err := rw.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN default_scope_confirmed_at TEXT DEFAULT NULL`, table)); err != nil {
			return fmt.Errorf("alter %s add default_scope_confirmed_at: %w", table, err)
		}
		logf("[dbschema] added default_scope_confirmed_at column to %s (#1865)", table)
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('nodes_default_scope_confirmed_at_v1')`); err != nil {
		return fmt.Errorf("record nodes_default_scope_confirmed_at_v1: %w", err)
	}
	return nil
}

// ensureObservationsRawHexColumn adds observations.raw_hex (#881).
// Source of truth lives here per #1321 (was previously cmd/ingestor/db.go only):
// the server PRAGMA-detects this column as hasObsRawHex.
func ensureObservationsRawHexColumn(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	has, err := TableHasColumn(rw, "observations", "raw_hex")
	if err != nil {
		return err
	}
	if !has {
		if _, err := rw.Exec(`ALTER TABLE observations ADD COLUMN raw_hex TEXT`); err != nil {
			return fmt.Errorf("alter observations add raw_hex: %w", err)
		}
		logf("[dbschema] added raw_hex column to observations (#881)")
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('observations_raw_hex_v1')`); err != nil {
		return fmt.Errorf("record observations_raw_hex_v1: %w", err)
	}
	return nil
}

// Issue #89: transmissions.route_mask records every raw route type observed
// for a content hash. Bit r (0..3) is set when a frame with route type r was
// seen; bits are only ever OR-ed in, never cleared, so the result does not
// depend on ingest order. NULL means "not backfilled yet": the column is
// added without a default, so existing rows stay NULL until the ingestor's
// async backfill fills them from route_type and observations.raw_hex (a
// lower bound; it never invents bits).
//
// RouteMaskPendingIndex tracks the rows the backfill still has to process. It
// is deliberately NOT created here: building it on a staging-sized DB takes
// 18-19.5 s cold, and Apply runs before the MQTT subscription exists. The
// ingestor builds it inside the async backfill, where IngestBuffer covers the
// write stall. The server reports the backfill as pending until it exists.
const (
	RouteMaskColumnMigration       = "transmissions_route_mask_v1"
	RouteMaskBackfillMigration     = "tx_route_mask_backfill_v1"
	RouteMaskPendingIndex          = "idx_tx_route_mask_null"
	CreateRouteMaskPendingIndexSQL = `CREATE INDEX IF NOT EXISTS idx_tx_route_mask_null ON transmissions(id) WHERE route_mask IS NULL`
)

func ensureTransmissionsRouteMaskColumn(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	has, err := TableHasColumn(rw, "transmissions", "route_mask")
	if err != nil {
		return err
	}
	if !has {
		// PREFLIGHT: async=false reason="nullable ADD COLUMN without a default is a metadata-only schema change in SQLite (no row scan); measured 8-15 ms on a 4.95 GB staging copy"
		if _, err := rw.Exec(`ALTER TABLE transmissions ADD COLUMN route_mask INTEGER`); err != nil {
			return fmt.Errorf("alter transmissions add route_mask: %w", err)
		}
		logf("[dbschema] added route_mask column to transmissions (#89)")
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES (?)`, RouteMaskColumnMigration); err != nil {
		return fmt.Errorf("record %s: %w", RouteMaskColumnMigration, err)
	}
	return nil
}

const (
	RouteMaskChangesMigration = "route_mask_changes_v1"
	RouteMaskChangesTxIndex   = "idx_route_mask_changes_tx"
	// CreateRouteMaskChangesTableSQL and CreateRouteMaskChangesIndexSQL are
	// exported so tests build the table exactly as Apply does.
	CreateRouteMaskChangesTableSQL = `CREATE TABLE IF NOT EXISTS route_mask_changes (
		id              INTEGER PRIMARY KEY AUTOINCREMENT,
		transmission_id INTEGER NOT NULL,
		route_mask      INTEGER NOT NULL,
		created_at      INTEGER NOT NULL
	)`
	CreateRouteMaskChangesIndexSQL = `CREATE INDEX IF NOT EXISTS ` + RouteMaskChangesTxIndex + ` ON route_mask_changes(transmission_id)`
)

// ensureRouteMaskChangesTable creates route_mask_changes, the durable change
// log from the ingestor to running servers (#89, PR #93 review). The
// ingestor appends one row, in the same transaction, whenever an observation
// adds a route bit to an existing transmission's route_mask; route_mask is
// the resulting full mask and created_at the ingest time (Unix seconds).
// Servers poll it by id, so AUTOINCREMENT keeps ids from being reused after
// retention deletes the newest rows. The full route_mask in transmissions
// stays authoritative on a cold load; this table only notifies servers that
// already hold the transmission. A new, empty table: no scan of existing data.
func ensureRouteMaskChangesTable(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	var one int
	if err := rw.QueryRow(`SELECT 1 FROM _migrations WHERE name = ?`, RouteMaskChangesMigration).Scan(&one); err == nil {
		return nil // already applied
	}
	// Table, index and marker in one transaction: a server that sees the
	// table also sees its index, and a failure leaves nothing behind.
	tx, err := rw.Begin()
	if err != nil {
		return fmt.Errorf("begin route_mask_changes: %w", err)
	}
	defer tx.Rollback() // no-op after a successful Commit
	if _, err := tx.Exec(CreateRouteMaskChangesTableSQL); err != nil {
		return fmt.Errorf("create route_mask_changes: %w", err)
	}
	// PREFLIGHT: async=false reason="index on a new, empty table; no scan of existing data"
	if _, err := tx.Exec(CreateRouteMaskChangesIndexSQL); err != nil {
		return fmt.Errorf("create %s: %w", RouteMaskChangesTxIndex, err)
	}
	if _, err := tx.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES (?)`, RouteMaskChangesMigration); err != nil {
		return fmt.Errorf("record %s: %w", RouteMaskChangesMigration, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit route_mask_changes: %w", err)
	}
	logf("[dbschema] created route_mask_changes table (#89)")
	return nil
}

// PeerNodesMigration records that peer_nodes and peer_node_fetches exist
// (#1226 M3a).
const PeerNodesMigration = "peer_nodes_v1"

// CreatePeerNodesTableSQL is peer_nodes: the node lists the ingestor
// fetches from peer CoreScope instances (propagation.peerNodeSources), one
// set of rows per configured source, replaced whole in one transaction on
// every good fetch. fetched_at (RFC 3339, UTC) is when that set was
// fetched; the ingestor reads it back to keep a minimum interval across
// restarts. The primary key serves the per-source delete and replace.
//
// The table is optional for the server: AssertReady does not require it,
// so a server that starts before the ingestor has created it does not
// exit. A reader detects it like the other optional tables.
const CreatePeerNodesTableSQL = `CREATE TABLE IF NOT EXISTS peer_nodes (
	source TEXT NOT NULL,
	public_key TEXT NOT NULL,
	name TEXT,
	role TEXT NOT NULL,
	lat REAL,
	lon REAL,
	last_seen TEXT,
	fetched_at TEXT NOT NULL,
	PRIMARY KEY (source, public_key)
)`

// CreatePeerNodeFetchesTableSQL is peer_node_fetches: per source, when a
// sweep was started and has not yet succeeded. The ingestor writes it
// before every sweep and deletes it in the transaction that stores a good
// set, so a failed or interrupted sweep still counts against the minimum
// interval when the ingestor restarts. At most one row per source.
const CreatePeerNodeFetchesTableSQL = `CREATE TABLE IF NOT EXISTS peer_node_fetches (
	source TEXT PRIMARY KEY,
	attempted_at TEXT NOT NULL
)`

// ensurePeerNodesTable creates peer_nodes and peer_node_fetches (#1226 M3a). A new, empty table:
// no scan of existing data.
func ensurePeerNodesTable(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	var one int
	if err := rw.QueryRow(`SELECT 1 FROM _migrations WHERE name = ?`, PeerNodesMigration).Scan(&one); err == nil {
		return nil // already applied
	}
	tx, err := rw.Begin()
	if err != nil {
		return fmt.Errorf("begin peer_nodes: %w", err)
	}
	defer tx.Rollback() // no-op after a successful Commit
	if _, err := tx.Exec(CreatePeerNodesTableSQL); err != nil {
		return fmt.Errorf("create peer_nodes: %w", err)
	}
	if _, err := tx.Exec(CreatePeerNodeFetchesTableSQL); err != nil {
		return fmt.Errorf("create peer_node_fetches: %w", err)
	}
	if _, err := tx.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES (?)`, PeerNodesMigration); err != nil {
		return fmt.Errorf("record %s: %w", PeerNodesMigration, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit peer_nodes: %w", err)
	}
	logf("[dbschema] created peer_nodes and peer_node_fetches tables (#1226)")
	return nil
}

// ensureMigrationsTable is idempotent — the ingestor's applySchema also
// creates this table on legacy paths. Keeping it here lets the gated
// `INSERT OR IGNORE` markers above stay self-sufficient even when Apply
// runs against a brand-new fixture DB (e.g. dbschema_test.go).
func ensureMigrationsTable(rw *sql.DB) error {
	_, err := rw.Exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`)
	return err
}

// SoftDeleteBlacklistedObservers marks the given observer IDs as
// inactive=1 (case-insensitive match). Returns count affected.
// Writer-side helper; ingestor calls it at startup with the operator
// blacklist (read from config).
func SoftDeleteBlacklistedObservers(rw *sql.DB, blacklist []string) (int64, error) {
	placeholders := make([]string, 0, len(blacklist))
	args := make([]interface{}, 0, len(blacklist))
	for _, pk := range blacklist {
		t := strings.TrimSpace(pk)
		if t == "" {
			continue
		}
		placeholders = append(placeholders, "LOWER(?)")
		args = append(args, t)
	}
	if len(placeholders) == 0 {
		return 0, nil
	}
	q := "UPDATE observers SET inactive = 1 WHERE LOWER(id) IN (" +
		strings.Join(placeholders, ",") + ") AND (inactive IS NULL OR inactive = 0)"
	res, err := rw.Exec(q, args...)
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// ensureMultibyteCapColumns adds the multi-byte capability cache columns
// to nodes / inactive_nodes (PR #903, canonical owner per #1324
// follow-up). These columns are populated by the ingestor's
// RunMultibyteCapPersist from snapshot files written by the server's
// analytics cycle; the server is read-only since #1289 and MUST NOT
// write here. The schema itself lives here in dbschema (the writer
// owns migrations, the read-only server merely AssertReady's them).
func ensureMultibyteCapColumns(rw *sql.DB, logf Logger) error {
	for _, table := range []string{"nodes", "inactive_nodes"} {
		hasSup, err := TableHasColumn(rw, table, "multibyte_sup")
		if err != nil {
			return fmt.Errorf("inspect %s.multibyte_sup: %w", table, err)
		}
		if !hasSup {
			if _, err := rw.Exec(fmt.Sprintf(
				"ALTER TABLE %s ADD COLUMN multibyte_sup INTEGER NOT NULL DEFAULT 0", table)); err != nil {
				return fmt.Errorf("add %s.multibyte_sup: %w", table, err)
			}
			logf("[dbschema] added multibyte_sup column to %s", table)
		}
		hasEvid, err := TableHasColumn(rw, table, "multibyte_evidence")
		if err != nil {
			return fmt.Errorf("inspect %s.multibyte_evidence: %w", table, err)
		}
		if !hasEvid {
			if _, err := rw.Exec(fmt.Sprintf(
				"ALTER TABLE %s ADD COLUMN multibyte_evidence TEXT", table)); err != nil {
				return fmt.Errorf("add %s.multibyte_evidence: %w", table, err)
			}
			logf("[dbschema] added multibyte_evidence column to %s", table)
		}
	}
	return nil
}

// ensureObserverNaiveClockColumns adds the three per-observer naive-clock
// skew tracking columns (#1478). Server reads them to populate the
// clock_naive / clock_skew_seconds / clock_skew_count_24h /
// clock_last_naive_at fields in /api/observers responses; ingestor writes
// them from resolveRxTime via Store.RecordNaiveSkew on each clamp event.
// Owned here per the #1321 source-of-truth invariant — the cmd/ingestor
// copy migrates real prod DBs, dbschema migrates fixture/staging DBs via
// cmd/migrate.
func ensureObserverNaiveClockColumns(rw *sql.DB, logf Logger) error {
	type col struct{ name, ddl string }
	cols := []col{
		{"clock_skew_seconds", "ALTER TABLE observers ADD COLUMN clock_skew_seconds INTEGER DEFAULT NULL"},
		{"clock_skew_count_24h", "ALTER TABLE observers ADD COLUMN clock_skew_count_24h INTEGER DEFAULT 0"},
		{"clock_last_naive_at", "ALTER TABLE observers ADD COLUMN clock_last_naive_at TEXT DEFAULT NULL"},
	}
	for _, c := range cols {
		has, err := TableHasColumn(rw, "observers", c.name)
		if err != nil {
			return fmt.Errorf("inspect observers.%s: %w", c.name, err)
		}
		if has {
			continue
		}
		if _, err := rw.Exec(c.ddl); err != nil {
			return fmt.Errorf("add observers.%s: %w", c.name, err)
		}
		logf("[dbschema] added %s column to observers", c.name)
	}
	return nil
}

// ensureObserverCanRelayColumn adds the can_relay column to observers.
// Firmware 1.16 publishes a `repeat: on|off` flag in the MQTT /status
// JSON (#1290); the ingestor parses it and writes 0/1 here. The server's
// path-hop disambiguator (cmd/server/store.go pm.resolveWithContext)
// excludes observers with can_relay=0 from the candidate set. Default 1
// preserves prior behavior for legacy observers (no repeat field).
func ensureObserverCanRelayColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "observers", "can_relay")
	if err != nil {
		return err
	}
	if has {
		return nil
	}
	// PREFLIGHT: async=true reason="single-column ALTER on observers (low-cardinality, ~1k rows in prod); DEFAULT 1 is a constant so SQLite does the rewrite as a metadata-only schema update, no row scan"
	if _, err := rw.Exec("ALTER TABLE observers ADD COLUMN can_relay INTEGER DEFAULT 1"); err != nil {
		return err
	}
	logf("[dbschema] added can_relay column to observers")
	return nil
}

// ensureObserverRoleColumns adds the two #1247 columns for an observer's
// self-reported `role` (its /status JSON). role is the value as the device
// sent it (NULL: none, or cleared by `"role": ""`); role_seen_at is when
// the ingestor last saw the key at all, NULL when the device never sent it.
// The server lets a device that has spoken (role_seen_at non-NULL) win
// over its firmware rule, even when it cleared the value. Both are
// optional for the server (not in AssertReady): it probes role_seen_at,
// which is added second, through a self-healing schema flag.
func ensureObserverRoleColumns(rw *sql.DB, logf Logger) error {
	for _, col := range []string{"role", "role_seen_at"} {
		has, err := TableHasColumn(rw, "observers", col)
		if err != nil {
			return err
		}
		if has {
			continue
		}
		// PREFLIGHT: async=false reason="nullable ADD COLUMN without a default on observers (~1k rows) is a metadata-only schema change, no row scan"
		if _, err := rw.Exec("ALTER TABLE observers ADD COLUMN " + col + " TEXT"); err != nil {
			return err
		}
		logf("[dbschema] added %s column to observers", col)
	}
	return nil
}

// ensureObserverCanRelaySeenColumn adds the can_relay_seen tracking column.
// Issue #1290 follow-up (PR #1624 MAJOR-2): can_relay defaults to 1 at
// INSERT, which conflates "confirmed repeater" with "legacy observer
// that never sent the repeat field". can_relay_seen=1 is written by
// the ingestor whenever the firmware actually provided the field; the
// server's read layer returns CanRelay=nil whenever seen=0 so the UI
// can render the tri-state badge (no badge for unknown).
func ensureObserverCanRelaySeenColumn(rw *sql.DB, logf Logger) error {
	has, err := TableHasColumn(rw, "observers", "can_relay_seen")
	if err != nil {
		return err
	}
	if has {
		return nil
	}
	// PREFLIGHT: async=true reason="single-column ALTER on observers (low-cardinality, ~1k rows in prod); DEFAULT 0 is a constant so SQLite does the rewrite as a metadata-only schema update, no row scan"
	if _, err := rw.Exec("ALTER TABLE observers ADD COLUMN can_relay_seen INTEGER DEFAULT 0"); err != nil {
		return err
	}
	logf("[dbschema] added can_relay_seen column to observers")
	return nil
}

// ensureTransmissionsLastSeenColumn adds transmissions.last_seen (#1690),
// the denormalized "most recent observation timestamp" column the cold-load
// path filters on. Without it, hot-window queries that match
// `first_seen >= cutoff` exclude long-lived hashes whose hashes were first
// inserted weeks ago but are still active — see the issue for the full
// 0.3%-of-DB-loaded post-mortem.
//
// The backfill from `MAX(observations.timestamp) GROUP BY transmission_id`
// is potentially expensive (1.9M+ obs rows in prod) and runs as a separate
// async migration scheduled by cmd/ingestor/db.go::OpenStore via
// Store.RunAsyncMigration.
func ensureTransmissionsLastSeenColumn(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	has, err := TableHasColumn(rw, "transmissions", "last_seen")
	if err != nil {
		return err
	}
	if !has {
		// PREFLIGHT: async=true reason="single-column ALTER TABLE on transmissions; DEFAULT 0 is a constant so SQLite does a metadata-only schema rewrite (no row scan) — cheap at any scale"
		if _, err := rw.Exec(`ALTER TABLE transmissions ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0`); err != nil {
			return fmt.Errorf("alter transmissions add last_seen: %w", err)
		}
		logf("[dbschema] added last_seen column to transmissions (#1690)")
	}
	// #1740 step (a): create the PARTIAL index first. Scans only rows with
	// last_seen=0 — i.e. the un-backfilled hot subset the chunked backfill
	// MAX(id) lookup walks. Degenerates to near-empty once the backfill
	// converges, so it stops competing for page cache.
	//
	// PREFLIGHT: async=false reason="partial index on `WHERE last_seen=0`; subset is bounded by un-backfilled rows (≤0 in steady state, ≤ingest-rate during ops) — cheap at any scale even on a 1.9M-row prod table"
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_tx_last_seen_zero ON transmissions(id) WHERE last_seen=0`); err != nil {
		return fmt.Errorf("create idx_tx_last_seen_zero: %w", err)
	}
	// #1740 step (b): gated DROP of the legacy full index. Only runs AFTER
	// step (a) succeeded (sequential — we're past the CREATE above). The
	// DROP is a metadata-only schema rewrite in SQLite; no row scan.
	//
	// PREFLIGHT: async=false reason="DROP INDEX is metadata-only in SQLite (no row scan, no rewrite); safe inline at any DB size"
	if _, err := rw.Exec(`DROP INDEX IF EXISTS idx_tx_last_seen`); err != nil {
		return fmt.Errorf("drop legacy idx_tx_last_seen: %w", err)
	}
	return nil
}

// ensurePingTriggersTable creates ping_triggers for the ping-score
// highscore/leaderboard feature. One row per CHAN transmission whose text
// matched the ping-bot trigger (see isPingTrigger, mirrored in three
// places by hand: public/channels.js, cmd/server/db.go, and
// cmd/ingestor/db.go -- keep all three in sync).
//
// Deliberately just a detection index, not the computed stats themselves:
// tx_id/hash/channel_hash/sender/first_seen are cheap to write once at
// ingest time, while farthest/deepest/spread/airtime are derived from the
// SAME getPacketPath + airtime-annotation logic View Path already uses,
// recomputed periodically by the server's ping-scores recomputer
// (cmd/server/ping_scores.go) rather than persisted here -- so a later
// observation of an old ping (e.g. a station that only just relayed it
// upstream) can still improve a standing record without a migration.
// Unlike transmissions and observations, these index rows survive packet
// retention (see PruneOldPackets and PruneTransmissions in cmd/ingestor).
// The server joins them with computed scores in its separate
// ping_scores_history.db, and treats this table as the authority on which
// entries should exist: planPingScoreHistoryReconcile puts every tx_id
// absent from a fresh ping_triggers read into its ToDelete list
// (cmd/server/ping_score_history_index.go), and the next recompute cycle
// erases those rows from the history file. Deleting an old trigger therefore
// destroys that ping's all-time contribution permanently -- it does not
// merely hide a score that stays on disk.
func ensurePingTriggersTable(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	row := rw.QueryRow(`SELECT 1 FROM _migrations WHERE name = 'ping_triggers_v1'`)
	var one int
	if err := row.Scan(&one); err == nil {
		return nil // already applied
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS ping_triggers (
		tx_id INTEGER PRIMARY KEY,
		hash TEXT NOT NULL,
		channel_hash TEXT,
		sender TEXT,
		first_seen TEXT NOT NULL
	)`); err != nil {
		return fmt.Errorf("create ping_triggers: %w", err)
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('ping_triggers_v1')`); err != nil {
		return fmt.Errorf("record ping_triggers_v1: %w", err)
	}
	logf("[dbschema] created ping_triggers table")
	return nil
}

// ensureNodeChangesTable creates node_changes for the node-change audit
// tool (dborup, 2026-07-29, follow-up to the New Nodes feed): a durable
// log of role/name/position changes and "returned after being pruned"
// events, written by cmd/ingestor's UpsertNode as they happen -- a
// dedicated table rather than diffing periodic snapshots, so nothing
// slips through between polls. change_type is one of "role", "name",
// "position", "resurrected". old_value/new_value are free-form text,
// interpretation depends on change_type (role/name: the raw values;
// position: "lat,lon"; resurrected: old_value is the last_seen timestamp
// from inactive_nodes before it returned, new_value is empty).
func ensureNodeChangesTable(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	row := rw.QueryRow(`SELECT 1 FROM _migrations WHERE name = 'node_changes_v1'`)
	var one int
	if err := row.Scan(&one); err == nil {
		return nil // already applied
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS node_changes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		public_key TEXT NOT NULL,
		change_type TEXT NOT NULL,
		old_value TEXT,
		new_value TEXT,
		detected_at TEXT NOT NULL
	)`); err != nil {
		return fmt.Errorf("create node_changes: %w", err)
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_node_changes_detected_at ON node_changes(detected_at)`); err != nil {
		return fmt.Errorf("create idx_node_changes_detected_at: %w", err)
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_node_changes_public_key ON node_changes(public_key)`); err != nil {
		return fmt.Errorf("create idx_node_changes_public_key: %w", err)
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('node_changes_v1')`); err != nil {
		return fmt.Errorf("record node_changes_v1: %w", err)
	}
	logf("[dbschema] created node_changes table")
	return nil
}

// ensureObserverNeighborsTable creates observer_neighbors for the #1865
// follow-up "Direct Neighbors" panel: the observer's own firmware-reported
// zero-hop neighbor table (ground truth from /neighbors, distinct from the
// packet-path-inferred neighbor_edges graph). Deliberately a CURRENT-ONLY
// snapshot, not history -- the ingestor's ReplaceObserverNeighbors deletes
// and re-inserts the full set on every report, so a neighbor that drops off
// naturally disappears rather than accumulating stale rows forever.
func ensureObserverNeighborsTable(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	row := rw.QueryRow(`SELECT 1 FROM _migrations WHERE name = 'observer_neighbors_v1'`)
	var one int
	if err := row.Scan(&one); err == nil {
		return nil // already applied
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS observer_neighbors (
		observer_id TEXT NOT NULL,
		neighbor_pubkey TEXT NOT NULL,
		scopes TEXT,
		status TEXT NOT NULL,
		reported_at TEXT,
		PRIMARY KEY (observer_id, neighbor_pubkey)
	)`); err != nil {
		return fmt.Errorf("create observer_neighbors: %w", err)
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_observer_neighbors_observer ON observer_neighbors(observer_id)`); err != nil {
		return fmt.Errorf("create idx_observer_neighbors_observer: %w", err)
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('observer_neighbors_v1')`); err != nil {
		return fmt.Errorf("record observer_neighbors_v1: %w", err)
	}
	logf("[dbschema] created observer_neighbors table")
	return nil
}

// ObserverNeighborsPubkeyIndex lets the server count the snapshot rows of
// hidden neighbour keys (#633) without scanning observer_neighbors: its
// primary key starts with observer_id.
const ObserverNeighborsPubkeyIndex = "idx_observer_neighbors_neighbor"

// ensureObserverNeighborsPubkeyIndex adds ObserverNeighborsPubkeyIndex on
// every Apply, outside observer_neighbors_v1, so databases that already
// recorded that migration get it too. The table is a current-only snapshot
// (at most 256 rows per observer), so the build is cheap.
func ensureObserverNeighborsPubkeyIndex(rw *sql.DB, logf Logger) error {
	var n int
	if err := rw.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, ObserverNeighborsPubkeyIndex).Scan(&n); err != nil {
		return err
	}
	if n > 0 {
		return nil
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS ` + ObserverNeighborsPubkeyIndex + ` ON observer_neighbors(neighbor_pubkey)`); err != nil {
		return err
	}
	logf("[dbschema] created %s on observer_neighbors(neighbor_pubkey)", ObserverNeighborsPubkeyIndex)
	return nil
}

// ensureObserverNeighborMetricsTable creates observer_neighbor_metrics: an
// APPEND-ONLY SNR/heard_secs_ago history per observer<->neighbor pair,
// unlike observer_neighbors' current-only snapshot. Every report is valid
// historical data at its own timestamp regardless of arrival order, so
// there is no ordering guard on the write side (contrast
// ReplaceObserverNeighbors). Retention mirrors observer_metrics'
// MetricsRetentionDays (30-day default) -- pruned by the ingestor's
// PruneOldNeighborMetrics, not owned here.
func ensureObserverNeighborMetricsTable(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	row := rw.QueryRow(`SELECT 1 FROM _migrations WHERE name = 'observer_neighbor_metrics_v1'`)
	var one int
	if err := row.Scan(&one); err == nil {
		return nil // already applied
	}
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS observer_neighbor_metrics (
		observer_id TEXT NOT NULL,
		neighbor_pubkey TEXT NOT NULL,
		timestamp TEXT NOT NULL,
		snr REAL,
		heard_secs_ago INTEGER,
		PRIMARY KEY (observer_id, neighbor_pubkey, timestamp)
	)`); err != nil {
		return fmt.Errorf("create observer_neighbor_metrics: %w", err)
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_observer_neighbor_metrics_ts ON observer_neighbor_metrics(timestamp)`); err != nil {
		return fmt.Errorf("create idx_observer_neighbor_metrics_ts: %w", err)
	}
	if _, err := rw.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES ('observer_neighbor_metrics_v1')`); err != nil {
		return fmt.Errorf("record observer_neighbor_metrics_v1: %w", err)
	}
	logf("[dbschema] created observer_neighbor_metrics table")
	return nil
}

// ensureChannelProposalsTable creates the table behind publicly suggested
// hashtag channels (internal/channelregistry), and upgrades one created
// before 'revoked' existed (see upgradeChannelProposalsStatusCheck). The
// ingestor is its only writer. It is deliberately NOT part of AssertReady: a
// new server must keep working against a database an older ingestor has not
// migrated yet, and its readers (channelregistry.ListApprovedNames /
// ListProposals) treat the missing table as empty on every query instead of
// caching its absence.
//
// name is COLLATE BINARY because the firmware derives the channel key from
// the exact bytes of the name: "#Test" and "#test" are different channels.
func ensureChannelProposalsTable(rw *sql.DB, logf Logger) error {
	if _, err := rw.Exec(channelProposalsDDL("channel_proposals")); err != nil {
		return fmt.Errorf("create channel_proposals: %w", err)
	}
	if err := upgradeChannelProposalsStatusCheck(rw, logf); err != nil {
		return err
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_channel_proposals_status ON channel_proposals(status, created_at)`); err != nil {
		return fmt.Errorf("create idx_channel_proposals_status: %w", err)
	}
	return ensureChannelProposalsApprovedBy(rw, logf)
}

// autoApprovalWindowMs is how soon after its submission an approval counts as
// the auto-approve policy when approved_by is inferred: auto-approval stamps
// reviewed_at in the same command that inserts the row (reviewed_at -
// created_at is the queue latency, well under a second), an administrator
// needs at least the round trip through the review dialog.
const autoApprovalWindowMs = 60000

// approvedByColumnDDL is the approved_by column (#616): 'auto' or 'admin'
// while approved, NULL otherwise. Written only by the ingestor
// (cmd/ingestor/channel_proposals.go).
const approvedByColumnDDL = `approved_by TEXT NULL CHECK(approved_by IN ('auto','admin'))`

// ensureChannelProposalsApprovedBy adds channel_proposals.approved_by when it
// is missing and classifies every approved row that has no value: those
// approved before the column existed, and those an older ingestor approved
// after a rollback (it does not know the column). The value is INFERRED from
// the timestamps — under autoApprovalWindowMs between submission and approval
// is 'auto', anything slower 'admin' — while the ingestor writes it exactly
// from then on. Column and classification commit in one transaction, and a
// second run finds nothing to do (no NULL approved rows) and logs nothing.
//
// Deliberately NOT part of AssertReady: like the table itself it is optional
// for the server, which detects it through a self-healing schema flag
// (cmd/server/db.go detectSchema), so a new server keeps working against a
// database an older ingestor migrated, and an older server ignores it.
func ensureChannelProposalsApprovedBy(rw *sql.DB, logf Logger) error {
	tx, err := rw.Begin()
	if err != nil {
		return fmt.Errorf("begin channel_proposals.approved_by: %w", err)
	}
	defer tx.Rollback()
	has, err := tableHasColumn(tx, "channel_proposals", "approved_by")
	if err != nil {
		return fmt.Errorf("probe channel_proposals.approved_by: %w", err)
	}
	if !has {
		if _, err := tx.Exec(`ALTER TABLE channel_proposals ADD COLUMN ` + approvedByColumnDDL); err != nil {
			return fmt.Errorf("add channel_proposals.approved_by: %w", err)
		}
	}
	res, err := tx.Exec(`UPDATE channel_proposals
		SET approved_by = CASE WHEN reviewed_at - created_at < ? THEN 'auto' ELSE 'admin' END
		WHERE status = 'approved' AND approved_by IS NULL`, autoApprovalWindowMs)
	if err != nil {
		return fmt.Errorf("classify channel_proposals.approved_by: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("classify channel_proposals.approved_by: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit channel_proposals.approved_by: %w", err)
	}
	if !has || n > 0 {
		logf("[dbschema] channel_proposals.approved_by: column added=%v, %d approved row(s) classified from timestamps (inferred)", !has, n)
	}
	return nil
}

// channelProposalsDDL is the current channel_proposals definition under the
// given table name. status includes 'revoked' (an approval an admin undid).
// approved_by (#616) is not part of it: ensureChannelProposalsApprovedBy adds
// it to every table, new, old or rebuilt, so there is one path to test.
func channelProposalsDDL(table string) string {
	return `CREATE TABLE IF NOT EXISTS ` + table + ` (
		id TEXT PRIMARY KEY,
		name TEXT COLLATE BINARY NOT NULL UNIQUE,
		status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','revoked')),
		created_at INTEGER NOT NULL,
		reviewed_at INTEGER NULL
	)`
}

// upgradeChannelProposalsStatusCheck rebuilds a channel_proposals table
// created by commit 4868622e, the first shared-channel-proposals commit,
// which was pushed and can have run against test databases. Its status CHECK
// lacks 'revoked', CREATE TABLE IF NOT EXISTS does not change an existing
// table, and SQLite cannot alter a CHECK in place, so every revoke would fail
// with "CHECK constraint failed". The rebuild keeps every row and runs in one
// transaction: a crash leaves either the old table or the new one, never
// neither. A table whose DDL already allows 'revoked' is left alone.
func upgradeChannelProposalsStatusCheck(rw *sql.DB, logf Logger) error {
	var ddl string
	err := rw.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_proposals'`).Scan(&ddl)
	if err != nil {
		return fmt.Errorf("read channel_proposals DDL: %w", err)
	}
	if strings.Contains(ddl, "'revoked'") {
		return nil
	}
	tx, err := rw.Begin()
	if err != nil {
		return fmt.Errorf("begin channel_proposals rebuild: %w", err)
	}
	defer tx.Rollback()
	steps := []string{
		`DROP TABLE IF EXISTS channel_proposals_rebuild`,
		channelProposalsDDL("channel_proposals_rebuild"),
		`INSERT INTO channel_proposals_rebuild (id, name, status, created_at, reviewed_at)
		 SELECT id, name, status, created_at, reviewed_at FROM channel_proposals`,
		`DROP TABLE channel_proposals`,
		`ALTER TABLE channel_proposals_rebuild RENAME TO channel_proposals`,
	}
	for _, q := range steps {
		if _, err := tx.Exec(q); err != nil {
			return fmt.Errorf("rebuild channel_proposals: %w", err)
		}
	}
	var n int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM channel_proposals`).Scan(&n); err != nil {
		return fmt.Errorf("count rebuilt channel_proposals: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit channel_proposals rebuild: %w", err)
	}
	logf("[dbschema] rebuilt channel_proposals so status CHECK allows 'revoked' (%d row(s) kept)", n)
	return nil
}

// ensureNodeAntennaClaimsTable creates the owner antenna-height claims (#789
// M2a). The ingestor is the only writer: it inserts claims from the server's
// queue, proves them at advert ingest and applies admin decisions; the server
// reads approved rows. #898 adds the claim parts, the station details and
// the contacts (ensureAntennaClaimParts). No IP or user agent is stored; the
// only free text is the owner's two optional contacts.
func ensureNodeAntennaClaimsTable(rw *sql.DB) error {
	if _, err := rw.Exec(`CREATE TABLE IF NOT EXISTS node_antenna_claims (
		request_id TEXT PRIMARY KEY,
		pubkey TEXT NOT NULL,
		height_m REAL NULL CHECK(height_m IS NULL OR (height_m >= 0 AND height_m <= 100)),
		code TEXT NOT NULL,
		status TEXT NOT NULL CHECK(status IN ('pending','proven','approved','rejected','revoked','expired','superseded')),
		needs_review INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		proven_at INTEGER NULL,
		proof_hash TEXT NULL,
		proof_lat REAL NULL,
		proof_lon REAL NULL,
		reviewed_at INTEGER NULL,
		approved_by TEXT NULL CHECK(approved_by IS NULL OR approved_by IN ('auto','admin','owner'))
	)`); err != nil {
		return err
	}
	if _, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_node_antenna_claims_pubkey_status ON node_antenna_claims(pubkey, status)`); err != nil {
		return err
	}
	_, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_node_antenna_claims_status ON node_antenna_claims(status, created_at)`)
	return err
}

// EnsureNodeAntennaClaims creates the claims tables exactly as Apply does,
// for tests that need them without the rest of the schema (the server's
// tests build them on a scratch database; the server never writes them).
func EnsureNodeAntennaClaims(rw *sql.DB) error {
	if err := ensureNodeAntennaClaimsTable(rw); err != nil {
		return err
	}
	if err := ensureAntennaClaimParts(rw, func(string, ...interface{}) {}); err != nil {
		return err
	}
	if err := ensureAntennaClaimHardware(rw, func(string, ...interface{}) {}); err != nil {
		return err
	}
	if err := ensureAntennaClaimStationFields(rw, func(string, ...interface{}) {}); err != nil {
		return err
	}
	if err := ensureAntennaClaimPhotos(rw, func(string, ...interface{}) {}); err != nil {
		return err
	}
	if err := ensureAntennaClaimPhotosV2(rw, func(string, ...interface{}) {}); err != nil {
		return err
	}
	if err := ensureAntennaClaimPhotoChanges(rw); err != nil {
		return err
	}
	if err := ensureAntennaClaimLinkColumns(rw, func(string, ...interface{}) {}); err != nil {
		return err
	}
	return ensureAntennaClaimInstallations(rw, func(string, ...interface{}) {})
}

// AccountTables are the owner-account tables (#1018 M1), in creation order.
// The ingestor is their only writer; the server reads them and treats a
// missing table as "accounts unavailable". An account's companions
// (account_identities, #1129) are never served publicly. No IP address or
// user agent is stored.
// #1018 M2a adds the node links, the notices to co-owners and the
// objections to the administrator.
// #1170 M1 adds the account's passkeys.
// Gateway phase 2 adds the admin keys and access lists the admin
// console reported.
// #342 M2 adds the account's favorites.
// #1340 adds the account's successions ("my new node replaces my old one").
var AccountTables = []string{"accounts", "account_identities", "account_proofs", "account_my_nodes", "account_node_links", "account_notices", "link_objections", "account_passkeys",
	"account_admin_keys", "account_access_lists", "account_favorites", "account_node_successions"}

// accountsTableDDL is the accounts table as of #1129, %s its name: the
// account's companions live in account_identities, so it has no key of its
// own (the #1018 identity_pubkey column is retired, migrateAccountIdentities).
// #1186 adds show_name_public (AccountNamePublicColumnDDL), #342 M2
// sync_favorites (AccountSyncFavoritesColumnDDL).
const accountsTableDDL = `CREATE TABLE IF NOT EXISTS %s (
		account_id TEXT PRIMARY KEY CHECK(length(account_id) = 32),
		display_name TEXT NULL CHECK(display_name IS NULL OR length(display_name) BETWEEN 1 AND 32),
		session_gen INTEGER NOT NULL DEFAULT 1 CHECK(session_gen >= 1),
		created_at INTEGER NOT NULL,
		last_login_at INTEGER NOT NULL,
		` + AccountNamePublicColumnDDL + `,
		` + AccountSyncFavoritesColumnDDL + `
	)`

// accountProofsTableDDL is account_proofs as of #1129, %s its name. One row
// per code: kind 'login' (a sign-in), 'link' (#1018 M2a node links) or
// 'identity' (#1129, adding a companion to a signed-in account). refusal is
// a proof that came but could not apply: 'cap' and 'rate' for a link,
// 'cap', 'taken' (another account's companion) and 'mine' for a companion.
const accountProofsTableDDL = `CREATE TABLE IF NOT EXISTS %s (
		request_id TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK(kind IN ('login','link','identity')),
		account_id TEXT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL,
		code TEXT NOT NULL,
		redeem_hash TEXT NULL CHECK((kind = 'login') = (redeem_hash IS NOT NULL)),
		status TEXT NOT NULL CHECK(status IN ('pending','proven','expired')),
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		proven_at INTEGER NULL,
		proof_hash TEXT NULL,
		proven_gen INTEGER NULL,
		redeemed_at INTEGER NULL,
		batch_id TEXT NULL,
		refusal TEXT NULL CHECK(refusal IS NULL OR refusal IN ('cap','rate','taken','mine')),
		CHECK((status = 'proven') = (proven_at IS NOT NULL)),
		CHECK(kind != 'login' OR status != 'proven' OR account_id IS NOT NULL),
		CHECK(kind = 'login' OR account_id IS NOT NULL)
	)`

// accountProofsColumns are account_proofs' columns, in order, for the
// #1129 rebuild.
const accountProofsColumns = `request_id, kind, account_id, pubkey, code, redeem_hash, status, created_at, expires_at,
	proven_at, proof_hash, proven_gen, redeemed_at, batch_id, refusal`

// accountProofsIndexes are account_proofs' indexes, recreated by the
// #1129 rebuild.
var accountProofsIndexes = []string{
	`CREATE INDEX IF NOT EXISTS idx_account_proofs_pubkey_status ON account_proofs(pubkey, status)`,
	`CREATE INDEX IF NOT EXISTS idx_account_proofs_status_expires ON account_proofs(status, expires_at)`,
	`CREATE INDEX IF NOT EXISTS idx_account_proofs_batch ON account_proofs(batch_id) WHERE batch_id IS NOT NULL`,
}

// accountDDL creates the account tables. account_proofs holds one row per
// code (accountProofsTableDDL): proven_gen is the account's session_gen when
// a sign-in was proven, so a sign-out-everywhere makes an unredeemed proof
// useless, and redeemed_at marks the one redeem a proof allows.
// account_identities (#1129) is an account's companions: 1 to
// accounts.maxIdentities each, a key on one account at most (pubkey is
// UNIQUE), identity_id the random id a session and the account page name
// it by (never the key). account_my_nodes is the synced watch list, which
// proves nothing, as My Mesh never did.
var accountDDL = []string{
	fmt.Sprintf(accountsTableDDL, "accounts"),
	`CREATE INDEX IF NOT EXISTS idx_accounts_last_login ON accounts(last_login_at)`,
	`CREATE TABLE IF NOT EXISTS account_identities (
		identity_id TEXT PRIMARY KEY CHECK(length(identity_id) = 32),
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL UNIQUE CHECK(length(pubkey) = 64),
		label TEXT NULL CHECK(label IS NULL OR length(label) BETWEEN 1 AND 32),
		added_at INTEGER NOT NULL,
		last_login_at INTEGER NULL
	)`,
	`CREATE INDEX IF NOT EXISTS idx_account_identities_account ON account_identities(account_id, added_at)`,
	fmt.Sprintf(accountProofsTableDDL, "account_proofs"),
	accountProofsIndexes[0],
	accountProofsIndexes[1],
	`CREATE TABLE IF NOT EXISTS account_my_nodes (
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		name_hint TEXT NULL CHECK(name_hint IS NULL OR length(name_hint) <= 64),
		added_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, pubkey)
	) WITHOUT ROWID`,
	// #1018 M2a. A node has several owners (owner decision 2026-11-29):
	// one active link per account and node, the cap counted by the
	// ingestor in the proof's transaction (a CHECK cannot count rows).
	// tier 'verified' is a signed advert with the account's code
	// (proof_hash); 'self_reported' is the admin-login tier (M2c), which
	// has none.
	`CREATE TABLE IF NOT EXISTS account_node_links (
		link_id TEXT PRIMARY KEY,
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		tier TEXT NOT NULL CHECK(tier IN ('verified','self_reported')),
		method TEXT NOT NULL CHECK(method IN ('manual','browser','admin_login')),
		status TEXT NOT NULL CHECK(status IN ('active','left','removed','evicted','upgraded')),
		proof_id TEXT NULL,
		proof_hash TEXT NULL,
		reported_perms INTEGER NULL,
		reported_fw INTEGER NULL,
		created_at INTEGER NOT NULL,
		ended_at INTEGER NULL,
		ended_by TEXT NULL CHECK(ended_by IS NULL OR ended_by IN ('owner','admin','verified_at_cap','upgrade')),
		show_public INTEGER NOT NULL DEFAULT 0 CHECK(show_public IN (0,1)),
		` + LinkConsentColumnDDL + `,
		CHECK((tier = 'verified') = (proof_hash IS NOT NULL)),
		CHECK((status = 'active') = (ended_at IS NULL))
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_links_one_active ON account_node_links(account_id, pubkey) WHERE status = 'active'`,
	`CREATE INDEX IF NOT EXISTS idx_links_node_active ON account_node_links(pubkey) WHERE status = 'active'`,
	`CREATE INDEX IF NOT EXISTS idx_links_account ON account_node_links(account_id, status)`,
	`CREATE INDEX IF NOT EXISTS idx_links_created ON account_node_links(created_at)`,
	// Notices name the other owner's link, never their account.
	`CREATE TABLE IF NOT EXISTS account_notices (
		notice_id TEXT PRIMARY KEY,
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		kind TEXT NOT NULL CHECK(kind IN ('co_owner_added','co_owner_left','link_removed_by_admin',
			'evicted_at_cap','objection_opened','objection_decided')),
		pubkey TEXT NOT NULL,
		link_id TEXT NULL,
		tier TEXT NULL,
		outcome TEXT NULL CHECK(outcome IS NULL OR outcome IN ('upheld','dismissed')),
		created_at INTEGER NOT NULL,
		read_at INTEGER NULL
	)`,
	`CREATE INDEX IF NOT EXISTS idx_notices_account ON account_notices(account_id, created_at)`,
	// The note is shown to the administrator only.
	`CREATE TABLE IF NOT EXISTS link_objections (
		objection_id TEXT PRIMARY KEY,
		link_id TEXT NOT NULL REFERENCES account_node_links(link_id) ON DELETE CASCADE,
		by_account TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		reason TEXT NOT NULL CHECK(reason IN ('not_an_owner','default_password','other')),
		note TEXT NULL CHECK(note IS NULL OR length(note) <= 200),
		status TEXT NOT NULL CHECK(status IN ('open','upheld','dismissed','withdrawn')),
		created_at INTEGER NOT NULL,
		decided_at INTEGER NULL
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_objection ON link_objections(link_id, by_account) WHERE status = 'open'`,
	`CREATE INDEX IF NOT EXISTS idx_objections_by ON link_objections(by_account, status)`,
	// #1170 M1: an account's passkeys, at most account.MaxPasskeys each
	// (the ingestor counts them in the add's transaction). credential_id and
	// public_key are unpadded base64url; user_handle is the account's random
	// WebAuthn user id (never the account id or a key); flags are
	// go-webauthn's credential flags (it checks backup eligibility at each
	// sign-in). sign_count and last_used_at are written at most once a day
	// per passkey (account.PasskeyUseInterval).
	`CREATE TABLE IF NOT EXISTS account_passkeys (
		credential_id TEXT PRIMARY KEY CHECK(length(credential_id) BETWEEN 22 AND 1364),
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		user_handle TEXT NOT NULL CHECK(length(user_handle) = 32),
		public_key TEXT NOT NULL CHECK(length(public_key) BETWEEN 2 AND 2731),
		sign_count INTEGER NOT NULL DEFAULT 0 CHECK(sign_count >= 0),
		flags INTEGER NOT NULL DEFAULT 0 CHECK(flags BETWEEN 0 AND 255),
		name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 32),
		created_at INTEGER NOT NULL,
		last_used_at INTEGER NULL
	)`,
	`CREATE INDEX IF NOT EXISTS idx_account_passkeys_account ON account_passkeys(account_id, created_at)`,
	// Gateway phase 2 (contract §11 step 5): what the admin console
	// reported about the account's phase 2 keys on a node (the ingestor keeps
	// at most gateway.adminKeysMax per account and node, counted in the
	// report's transaction), and the last access list an admin session of
	// the account read from the node, its entries in wire form (a 6-byte key
	// prefix and the permissions byte each, as hex). The account's own word,
	// for display. first_at is when the key was first reported; reported_at
	// and request_id are the command that set the status, the last write
	// winning by both, as read_at and request_id are for the list.
	`CREATE TABLE IF NOT EXISTS account_admin_keys (
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		admin_key TEXT NOT NULL CHECK(length(admin_key) = 64),
		status TEXT NOT NULL CHECK(status IN ('pending', 'enrolled', 'removal_requested', 'removed')),
		first_at INTEGER NOT NULL,
		reported_at INTEGER NOT NULL,
		request_id TEXT NOT NULL,
		PRIMARY KEY (account_id, pubkey, admin_key)
	) WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS account_access_lists (
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		entries TEXT NOT NULL CHECK(length(entries) BETWEEN 14 AND 322 AND length(entries) % 14 = 0),
		read_at INTEGER NOT NULL,
		request_id TEXT NOT NULL,
		PRIMARY KEY (account_id, pubkey)
	) WITHOUT ROWID`,
	// #342 M2: the account's favorites, kept only while the account's
	// switch (accounts.sync_favorites) is on; turning it off deletes them.
	// At most accounts.maxFavorites each, counted by the ingestor in the
	// write's transaction. The cascade also removes them when a version
	// from before #342 deletes the account (a rollback keeps this file).
	`CREATE TABLE IF NOT EXISTS account_favorites (
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		added_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, pubkey)
	) WITHOUT ROWID`,
	// #1340 (owner part, M1): "old_pubkey was replaced by new_pubkey", one
	// account's own record, never shown publicly. At most one successor and
	// one predecessor per key and account (the two unique indexes); the
	// ingestor refuses a loop and counts accounts.maxSuccessions in the
	// add's transaction. old_link_id and new_link_id are the verified links
	// that proved the add: plain values, not foreign keys, as leaving a node
	// keeps the record (owner decision 5) and ended links are pruned. The
	// administrator removing the account's link to either node, and deleting
	// the account, delete it (the ingestor; the cascade for an older version).
	`CREATE TABLE IF NOT EXISTS account_node_successions (
		succession_id TEXT PRIMARY KEY CHECK(length(succession_id) = 32),
		account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
		old_pubkey TEXT NOT NULL CHECK(length(old_pubkey) = 64),
		new_pubkey TEXT NOT NULL CHECK(length(new_pubkey) = 64),
		old_link_id TEXT NOT NULL,
		new_link_id TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		CHECK(old_pubkey != new_pubkey)
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_successions_old ON account_node_successions(account_id, old_pubkey)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_successions_new ON account_node_successions(account_id, new_pubkey)`,
}

// EnsureAccounts creates the account tables exactly as Apply does, also for
// tests that need them without the rest of the schema.
func EnsureAccounts(rw *sql.DB) error {
	for _, q := range accountDDL {
		if _, err := rw.Exec(q); err != nil {
			return err
		}
	}
	// Tables created before the proof columns existed (the #1018 M1 branch
	// on a test instance) get them added.
	// The #1018 M2a link columns are added to an M1 table the same way.
	for _, col := range []struct{ name, def string }{
		{"proven_gen", "INTEGER NULL"},
		{"redeemed_at", "INTEGER NULL"},
		{"batch_id", "TEXT NULL"},
		{"refusal", "TEXT NULL CHECK(refusal IS NULL OR refusal IN ('cap','rate'))"},
	} {
		has, err := TableHasColumn(rw, "account_proofs", col.name)
		if err != nil {
			return err
		}
		if !has {
			if _, err := rw.Exec("ALTER TABLE account_proofs ADD COLUMN " + col.name + " " + col.def); err != nil {
				return err
			}
		}
	}
	// #1114: the label an opt-in was given under (account.ConsentNodeCount,
	// ConsentOwnerList). Rows opted in before it existed keep 0, the old
	// "N verified owners" label: they are not in the public owner list.
	has, err := TableHasColumn(rw, "account_node_links", "show_public_consent")
	if err != nil {
		return err
	}
	if !has {
		if _, err := rw.Exec(`ALTER TABLE account_node_links ADD COLUMN ` + LinkConsentColumnDDL); err != nil {
			return err
		}
	}
	if _, err = rw.Exec(accountProofsIndexes[2]); err != nil {
		return err
	}
	if err := migrateAccountIdentities(rw); err != nil {
		return err
	}
	// #1186: the display-name opt-in, after the #1129 rebuild (which makes
	// the table with it). Every existing account starts opted out.
	if has, err = TableHasColumn(rw, "accounts", "show_name_public"); err != nil {
		return err
	}
	if !has {
		if _, err := rw.Exec(`ALTER TABLE accounts ADD COLUMN ` + AccountNamePublicColumnDDL); err != nil {
			return err
		}
	}
	// #342 M2: the favorites switch, off on every existing account.
	if has, err = TableHasColumn(rw, "accounts", "sync_favorites"); err != nil {
		return err
	}
	if !has {
		if _, err := rw.Exec(`ALTER TABLE accounts ADD COLUMN ` + AccountSyncFavoritesColumnDDL); err != nil {
			return err
		}
	}
	return nil
}

// migrateAccountIdentities is the #1129 migration of a #1018 database: every
// accounts.identity_pubkey becomes the account's first companion in
// account_identities (added when the account was created, last signed in
// when the account was), accounts is rebuilt without the column, and
// account_proofs is rebuilt to accept kind 'identity' and its refusals.
// SQLite can neither drop a UNIQUE column nor change a CHECK, so both use
// the documented rebuild (https://sqlite.org/lang_altertable.html, "Making
// Other Kinds Of Table Schema Changes"): on one connection with
// foreign_keys off, in one transaction, checked by foreign_key_check before
// the commit. Every row of every table is kept, with its account id and
// session_gen, so every account and session keeps working. Detected from
// the schema itself, so it runs once.
func migrateAccountIdentities(rw *sql.DB) error {
	oldAccounts, err := TableHasColumn(rw, "accounts", "identity_pubkey")
	if err != nil {
		return err
	}
	var proofsSQL string
	if err := rw.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'account_proofs'`).Scan(&proofsSQL); err != nil {
		return err
	}
	oldProofs := !strings.Contains(proofsSQL, "'identity'")
	if !oldAccounts && !oldProofs {
		return nil
	}
	ctx := context.Background()
	conn, err := rw.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	var fk int
	if err := conn.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil {
		return err
	}
	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys = OFF`); err != nil {
		return err
	}
	defer conn.ExecContext(ctx, fmt.Sprintf(`PRAGMA foreign_keys = %d`, fk))
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var steps []string
	if oldAccounts {
		steps = append(steps,
			`INSERT OR IGNORE INTO account_identities (identity_id, account_id, pubkey, added_at, last_login_at)
				SELECT lower(hex(randomblob(16))), account_id, identity_pubkey, created_at, last_login_at FROM accounts`,
			fmt.Sprintf(accountsTableDDL, "accounts_1129"),
			`INSERT INTO accounts_1129 (account_id, display_name, session_gen, created_at, last_login_at)
				SELECT account_id, display_name, session_gen, created_at, last_login_at FROM accounts`,
			`DROP TABLE accounts`,
			`ALTER TABLE accounts_1129 RENAME TO accounts`,
			accountDDL[1])
	}
	if oldProofs {
		steps = append(steps,
			fmt.Sprintf(accountProofsTableDDL, "account_proofs_1129"),
			`INSERT INTO account_proofs_1129 (`+accountProofsColumns+`) SELECT `+accountProofsColumns+` FROM account_proofs`,
			`DROP TABLE account_proofs`,
			`ALTER TABLE account_proofs_1129 RENAME TO account_proofs`)
		steps = append(steps, accountProofsIndexes...)
	}
	for _, q := range steps {
		if _, err := tx.ExecContext(ctx, q); err != nil {
			return fmt.Errorf("account identities migration: %w", err)
		}
	}
	rows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	bad := rows.Next()
	rows.Close()
	if bad {
		return errors.New("account identities migration: foreign_key_check failed")
	}
	return tx.Commit()
}

// OwnerSnapshotColumns are the counts of owner_daily_snapshots (#1114 M4b),
// in table order after day and taken_at. The ingestor writes them and the
// server reads them by this list, so the two never disagree on a name.
//   - links .. linked_nodes: the active links on visible nodes at the end of
//     the day (ownertrend.At), by tier and method, their distinct owners and
//     nodes.
//   - public_owners, public_links: the links opted in to the public owner
//     list (consent account.ConsentOwnerList) and their owners, when the row
//     was taken.
//   - link_edits, advert_edits: the approved station edits made during the
//     day, through a link or by a code in the name.
//   - active_repeaters .. owned_not_active: the overall coverage when the
//     row was taken, as the #1114 M1 pass counts it.
//   - accounts, open_objections, pending_photos: admin only, never served
//     publicly.
var OwnerSnapshotColumns = []string{
	"links", "links_verified", "links_self_reported", "links_manual", "links_admin_login", "owners", "linked_nodes",
	"public_owners", "public_links", "link_edits", "advert_edits",
	"active_repeaters", "owned_active_repeaters", "active_rooms", "owned_active_rooms", "verified_active", "owned_not_active",
	"accounts", "open_objections", "pending_photos",
}

// EnsureOwnerSnapshots creates owner_daily_snapshots (#1114 M4b): one row a
// UTC day (day = YYYY-MM-DD, the primary key), written once by the
// ingestor and kept for its own retention (retention.ownerSnapshotDays).
// taken_at is when the row was taken (unix ms). The table is new and small
// (one row a day), so it needs no index beyond its key.
func EnsureOwnerSnapshots(rw *sql.DB) error {
	cols := make([]string, len(OwnerSnapshotColumns))
	for i, c := range OwnerSnapshotColumns {
		cols[i] = c + " INTEGER NOT NULL DEFAULT 0 CHECK(" + c + " >= 0)"
	}
	_, err := rw.Exec(`CREATE TABLE IF NOT EXISTS owner_daily_snapshots (
		day TEXT PRIMARY KEY CHECK(length(day) = 10),
		taken_at INTEGER NOT NULL,
		` + strings.Join(cols, ",\n\t\t") + `
	) WITHOUT ROWID`)
	return err
}

// EnsureNetworkDaily creates the daily network snapshot (#1038 M1), written
// by the ingestor only and kept for good (no retention: it is the archive
// of the network's size).
//
// The roles and scope kinds are internal/channelregistry/netgrowth's
// (Roles, Scope*); the CHECKs below list the same values.
//
//   - network_daily: one row per UTC day (YYYY-MM-DD), scope, role and
//     is_foreign (the nodes' foreign_advert flag; FOREIGN is an SQLite
//     keyword, so the plan's "foreign" column is is_foreign), with active
//     (identities heard that day) and new_heard (identities first heard that
//     day, over nodes and inactive_nodes). A row exists only where a count is
//     above zero; the server reads a missing role as zero for a day that
//     network_daily_days lists. The key starts with day, so the ingestor's
//     per-day rewrite is a range delete; idx_network_daily_scope serves the
//     server's reads by scope and day range.
//   - network_daily_days: one row per day that was snapshotted, with when
//     (taken_at, unix ms) and whether the day was rebuilt later from the
//     retained packets (backfilled) rather than taken right after it closed.
//
// Both are WITHOUT ROWID and small: a few hundred network_daily rows a day
// (at most about 1,100: 5 roles x 2 x (1 + 5 regions + 99 kommuner)).
func EnsureNetworkDaily(rw *sql.DB) error {
	_, err := rw.Exec(`CREATE TABLE IF NOT EXISTS network_daily (
		day TEXT NOT NULL CHECK(length(day) = 10),
		scope_kind TEXT NOT NULL CHECK(scope_kind IN ('all', 'region', 'area')),
		scope_id TEXT NOT NULL,
		role TEXT NOT NULL CHECK(role IN ('repeater', 'companion', 'room', 'sensor', 'observer')),
		is_foreign INTEGER NOT NULL CHECK(is_foreign IN (0, 1)),
		active INTEGER NOT NULL DEFAULT 0 CHECK(active >= 0),
		new_heard INTEGER NOT NULL DEFAULT 0 CHECK(new_heard >= 0),
		PRIMARY KEY (day, scope_kind, scope_id, role, is_foreign)
	) WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS idx_network_daily_scope ON network_daily(scope_kind, scope_id, day);
	CREATE TABLE IF NOT EXISTS network_daily_days (
		day TEXT PRIMARY KEY CHECK(length(day) = 10),
		taken_at INTEGER NOT NULL,
		backfilled INTEGER NOT NULL DEFAULT 0 CHECK(backfilled IN (0, 1))
	) WITHOUT ROWID`)
	return err
}

// EnsureObserverDaily creates the daily per-observer summary (#1397 M5),
// written by the ingestor only and kept for good (no retention: it is the
// score history that outlives the packets).
//
//   - observer_daily: one row per UTC day (YYYY-MM-DD) and observer
//     (observers.id, lower case) that reported an observation that day.
//     observations is that day's count; scored those with a score; snr_count
//     those with an SNR, whose median is snr_median. low_snr_count is those
//     with a score and an SNR below 0 dB, low_snr_score_1000 those of them
//     whose score is 1000: about all of them for an observer whose software
//     fills in a constant score, about none for a radio's own. sf is the
//     network SF the row was computed with (the config's
//     analytics.loraPreset.sf), and margin_median is snr_median -
//     threshold[sf] (NULL for an sf without a firmware threshold).
//     threshold_count is the observations the score formula could be inverted
//     for (0 < score < 1000, length penalty above 0.05; lora.InferThreshold),
//     threshold_median their median inferred threshold and threshold_spread
//     its interquartile range, in dB. The medians are NULL without a sample.
//     The key starts with day, so the ingestor's per-day rewrite is a range
//     delete; idx_observer_daily_observer serves the server's reads of one
//     observer's history.
//   - observer_daily_days: one row per day that was summarised, with when
//     (taken_at, unix ms) and whether the day was rebuilt later from the
//     retained packets (backfilled) rather than taken right after it closed.
//
// Both are WITHOUT ROWID and small: one row a day per reporting observer.
func EnsureObserverDaily(rw *sql.DB) error {
	_, err := rw.Exec(`CREATE TABLE IF NOT EXISTS observer_daily (
		day TEXT NOT NULL CHECK(length(day) = 10),
		observer_id TEXT NOT NULL CHECK(length(observer_id) > 0),
		observations INTEGER NOT NULL CHECK(observations > 0),
		scored INTEGER NOT NULL DEFAULT 0 CHECK(scored >= 0 AND scored <= observations),
		snr_count INTEGER NOT NULL DEFAULT 0 CHECK(snr_count >= 0 AND snr_count <= observations),
		snr_median REAL,
		low_snr_count INTEGER NOT NULL DEFAULT 0 CHECK(low_snr_count >= 0 AND low_snr_count <= snr_count),
		low_snr_score_1000 INTEGER NOT NULL DEFAULT 0 CHECK(low_snr_score_1000 >= 0 AND low_snr_score_1000 <= low_snr_count),
		sf INTEGER NOT NULL CHECK(sf BETWEEN 6 AND 12),
		margin_median REAL,
		threshold_count INTEGER NOT NULL DEFAULT 0 CHECK(threshold_count >= 0 AND threshold_count <= scored),
		threshold_median REAL,
		threshold_spread REAL CHECK(threshold_spread IS NULL OR threshold_spread >= 0),
		PRIMARY KEY (day, observer_id)
	) WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS idx_observer_daily_observer ON observer_daily(observer_id, day);
	CREATE TABLE IF NOT EXISTS observer_daily_days (
		day TEXT PRIMARY KEY CHECK(length(day) = 10),
		taken_at INTEGER NOT NULL,
		backfilled INTEGER NOT NULL DEFAULT 0 CHECK(backfilled IN (0, 1))
	) WITHOUT ROWID`)
	return err
}

// LinkConsentColumnDDL is account_node_links.show_public_consent as
// EnsureAccounts adds it to an older table (#1114).
const LinkConsentColumnDDL = `show_public_consent INTEGER NOT NULL DEFAULT 0 CHECK(show_public_consent >= 0)`

// AccountNamePublicColumnDDL is accounts.show_name_public (#1186): the
// account-wide opt-in to show the display name on the public owner list.
const AccountNamePublicColumnDDL = `show_name_public INTEGER NOT NULL DEFAULT 0 CHECK(show_name_public IN (0, 1))`

// AccountSyncFavoritesColumnDDL is accounts.sync_favorites (#342 M2), the
// account's "Keep my favorites on my account" switch: 0 (off) on every
// account until its owner turns it on.
const AccountSyncFavoritesColumnDDL = `sync_favorites INTEGER NOT NULL DEFAULT 0 CHECK(sync_favorites IN (0, 1))`

// AntennaClaimPartsMigration records the #898 combined-claim migration:
// the per-part ops, in-force flags, station details and contacts, and the
// one-time backfill of the pre-#898 rows.
const AntennaClaimPartsMigration = "antenna_claim_parts_v1"

// AntennaClaimPartsItem is AssertReady's item for a claims table the
// ingestor has not migrated yet: transient, like the route-mask change log.
const AntennaClaimPartsItem = "migration:" + AntennaClaimPartsMigration

// antennaClaimPartColumns are the #898 columns of node_antenna_claims, in
// the order they are added: a CHECK may only name columns that exist
// before it.
//
// The ops are explicit: height_op = 'clear' is the only way to say "remove
// the height", details_op = 'clear' the only way to say "remove the
// details", and a NULL op means the claim does not carry that part,
// whatever the value columns hold. The in-force flags mean something only
// while status = 'approved': a newer approved claim that carries a part sets
// the older claim's flag for that part to 0 (#898 M0 revision §5).
var antennaClaimPartColumns = []struct{ name, ddl string }{
	{"height_op", `height_op TEXT NULL CHECK(height_op IS NULL OR (height_op IN ('set','clear') AND (height_op = 'set') = (height_m IS NOT NULL)))`},
	{"details_op", `details_op TEXT NULL CHECK(details_op IS NULL OR details_op IN ('set','clear'))`},
	{"height_in_force", `height_in_force INTEGER NOT NULL DEFAULT 0 CHECK(height_in_force IN (0,1) AND (height_in_force = 0 OR height_op IS NOT NULL))`},
	{"details_in_force", `details_in_force INTEGER NOT NULL DEFAULT 0 CHECK(details_in_force IN (0,1) AND (details_in_force = 0 OR details_op IS NOT NULL))`},
	{"antenna_type", `antenna_type TEXT NULL CHECK(antenna_type IS NULL OR (details_op IS 'set' AND antenna_type IN ('omni','yagi','panel','other')))`},
	{"gain_dbi", `gain_dbi REAL NULL CHECK(gain_dbi IS NULL OR (details_op IS 'set' AND gain_dbi >= -5 AND gain_dbi <= 20))`},
	{"power_mask", `power_mask INTEGER NULL CHECK(power_mask IS NULL OR (details_op IS 'set' AND power_mask BETWEEN 1 AND 7))`},
	{"installation", `installation TEXT NULL CHECK(installation IS NULL OR (details_op IS 'set' AND installation IN (` + installationCheckIn() + `)))`},
	{"contact_public", `contact_public TEXT NULL CHECK(contact_public IS NULL OR (details_op IS 'set' AND length(contact_public) BETWEEN 1 AND 32))`},
}

// CreateNodeClaimAdminContactsSQL is the admin-only contact (#898): its own
// table, read only by the admin list and never by a public query. A row
// exists only while its claim is pending, proven, or approved with its
// details in force; the ingestor deletes it on every other transition, the
// cascade on retention, and an orphan sweep at every prune.
const CreateNodeClaimAdminContactsSQL = `CREATE TABLE IF NOT EXISTS node_claim_admin_contacts (
		request_id TEXT PRIMARY KEY REFERENCES node_antenna_claims(request_id) ON DELETE CASCADE,
		contact TEXT NOT NULL CHECK(length(contact) BETWEEN 1 AND 32)
	)`

// ensureAntennaClaimParts adds the #898 columns and the admin contact table
// and backfills the pre-#898 rows, in one transaction: a server never sees
// the columns without the backfill.
//
// The backfill is the only place a NULL height_m is read as a clear. That is
// safe there: before #898 every row was a height claim, and a NULL height
// meant a clear by construction (Command.Validate allowed exactly one of
// heightM or clear). It runs once, guarded by AntennaClaimPartsMigration.
func ensureAntennaClaimParts(rw *sql.DB, logf Logger) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	if done, err := migrationRecorded(rw, AntennaClaimPartsMigration); err != nil || done {
		return err
	}
	tx, err := rw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() // no-op after a successful Commit
	added := 0
	for _, c := range antennaClaimPartColumns {
		has, err := tableHasColumn(tx, "node_antenna_claims", c.name)
		if err != nil {
			return err
		}
		if has {
			continue
		}
		// PREFLIGHT: async=false reason="ADD COLUMN on node_antenna_claims only; a CHECKed ADD COLUMN reads that table once, which the claim caps keep to a few thousand rows; never transmissions"
		if _, err := tx.Exec(`ALTER TABLE node_antenna_claims ADD COLUMN ` + c.ddl); err != nil {
			return fmt.Errorf("add %s: %w", c.name, err)
		}
		added++
	}
	if _, err := tx.Exec(CreateNodeClaimAdminContactsSQL); err != nil {
		return fmt.Errorf("create node_claim_admin_contacts: %w", err)
	}
	res, err := tx.Exec(`UPDATE node_antenna_claims
		SET height_op = CASE WHEN height_m IS NULL THEN 'clear' ELSE 'set' END,
		    height_in_force = (status = 'approved')
		WHERE height_op IS NULL AND details_op IS NULL`)
	if err != nil {
		return fmt.Errorf("backfill claim parts: %w", err)
	}
	backfilled, _ := res.RowsAffected()
	if _, err := tx.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES (?)`, AntennaClaimPartsMigration); err != nil {
		return fmt.Errorf("record %s: %w", AntennaClaimPartsMigration, err)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	logf("[dbschema] node_antenna_claims: added %d #898 column(s), backfilled %d claim(s)", added, backfilled)
	return nil
}

// AntennaClaimHardwareMigration records the #1017 M1 hardware columns.
const AntennaClaimHardwareMigration = "antenna_claim_hardware_v1"

// AntennaClaimHardwareItem is AssertReady's item for a claims table the
// ingestor has not given the hardware columns yet: transient.
const AntennaClaimHardwareItem = "migration:" + AntennaClaimHardwareMigration

// antennaClaimHardwareColumns are the #1017 M1 columns, in the order they are
// added (hardware_model's CHECK names hardware). hardware is a catalogue key
// and is checked for its shape only: membership is antennaclaim.Validate's
// job, so a catalogue update never needs a table rebuild. hardware_model is
// the free-text model name, only under 'other'. Both exist only on a details
// set; an older row reads NULL in both.
var antennaClaimHardwareColumns = []struct{ name, ddl string }{
	{"hardware", `hardware TEXT NULL CHECK(hardware IS NULL OR (details_op IS 'set' AND length(hardware) BETWEEN 1 AND 40 AND hardware NOT GLOB '*[^a-z0-9-]*'))`},
	{"hardware_model", `hardware_model TEXT NULL CHECK(hardware_model IS NULL OR (details_op IS 'set' AND hardware IS 'other' AND length(hardware_model) BETWEEN 1 AND 32))`},
}

// ensureAntennaClaimHardware adds the #1017 columns in one transaction and
// records AntennaClaimHardwareMigration.
func ensureAntennaClaimHardware(rw *sql.DB, logf Logger) error {
	return addAntennaClaimColumns(rw, logf, AntennaClaimHardwareMigration, antennaClaimHardwareColumns, "#1017 hardware")
}

// AntennaClaimStationFieldsMigration records the #1017 M3 radio, direction
// and power columns.
const AntennaClaimStationFieldsMigration = "antenna_claim_station_fields_v1"

// AntennaClaimStationFieldsItem is AssertReady's item for a claims table the
// ingestor has not given the M3 columns yet: transient.
const AntennaClaimStationFieldsItem = "migration:" + AntennaClaimStationFieldsMigration

// antennaClaimStationFieldColumns are the #1017 M3 columns, in the order they
// are added (beamwidth_deg's CHECK names azimuth_deg). Each exists only on a
// details set, and the bounds and cross-field rules mirror
// antennaclaim.DetailsInput.Validate, so an insert that bypasses Go fails
// too. A CHECK passes when its expression is NULL, so the rules that read
// another column use COALESCE (a NULL antenna type or power mask fails). The
// angles must be stored as integers; a text or blob in a REAL column already
// fails its range, because SQLite sorts both above every number. The 0.1 grids are Go's, as for the
// gain. An older row reads NULL in every column.
var antennaClaimStationFieldColumns = []struct{ name, ddl string }{
	{"tx_power_dbm", `tx_power_dbm REAL NULL CHECK(tx_power_dbm IS NULL OR (details_op IS 'set' AND tx_power_dbm BETWEEN -9 AND 37))`},
	{"cable_loss_db", `cable_loss_db REAL NULL CHECK(cable_loss_db IS NULL OR (details_op IS 'set' AND cable_loss_db BETWEEN 0 AND 20))`},
	{"azimuth_deg", `azimuth_deg INTEGER NULL CHECK(azimuth_deg IS NULL OR (details_op IS 'set' AND typeof(azimuth_deg) = 'integer' AND azimuth_deg BETWEEN 0 AND 359 AND COALESCE(antenna_type, '') IN ('yagi','panel')))`},
	{"beamwidth_deg", `beamwidth_deg INTEGER NULL CHECK(beamwidth_deg IS NULL OR (details_op IS 'set' AND typeof(beamwidth_deg) = 'integer' AND beamwidth_deg BETWEEN 10 AND 180 AND azimuth_deg IS NOT NULL))`},
	{"battery_wh", `battery_wh REAL NULL CHECK(battery_wh IS NULL OR (details_op IS 'set' AND battery_wh > 0 AND battery_wh <= 5000 AND (COALESCE(power_mask, 0) & 4) = 4))`},
	{"solar_w", `solar_w REAL NULL CHECK(solar_w IS NULL OR (details_op IS 'set' AND solar_w > 0 AND solar_w <= 500 AND (COALESCE(power_mask, 0) & 2) = 2))`},
}

// ensureAntennaClaimStationFields adds the #1017 M3 columns in one
// transaction and records AntennaClaimStationFieldsMigration.
func ensureAntennaClaimStationFields(rw *sql.DB, logf Logger) error {
	return addAntennaClaimColumns(rw, logf, AntennaClaimStationFieldsMigration, antennaClaimStationFieldColumns, "#1017 M3 station-field")
}

// AntennaClaimLinkMigration records the #1018 M2d columns: an owner's edit
// through an account link names the account and the link, and every row
// says how it came (via).
const AntennaClaimLinkMigration = "antenna_claim_link_columns_v1"

// AntennaClaimLinkItem is AssertReady's item for a claims table the ingestor
// has not given the M2d columns yet: transient.
const AntennaClaimLinkItem = "migration:" + AntennaClaimLinkMigration

// antennaClaimLinkColumns are the #1018 M2d columns. via is NULL on older
// rows (an advert claim); a link edit names its account and link, an advert
// claim names neither. The account and link ids are not foreign keys: the
// change log keeps an edit after its account or link is gone, as "a former
// owner".
var antennaClaimLinkColumns = []struct{ name, ddl string }{
	{"via", `via TEXT NULL CHECK(via IS NULL OR via IN ('advert','link'))`},
	{"account_id", `account_id TEXT NULL CHECK(account_id IS NULL OR (via IS 'link' AND length(account_id) = 32))`},
	{"link_id", `link_id TEXT NULL CHECK(link_id IS NULL OR (via IS 'link' AND length(link_id) = 32))`},
}

// ensureAntennaClaimLinkColumns adds the #1018 M2d columns and their index
// (the change log reads one node's rows; the per-node edit limit counts
// them), and records AntennaClaimLinkMigration.
func ensureAntennaClaimLinkColumns(rw *sql.DB, logf Logger) error {
	if err := addAntennaClaimColumns(rw, logf, AntennaClaimLinkMigration, antennaClaimLinkColumns, "#1018 M2d link"); err != nil {
		return err
	}
	_, err := rw.Exec(`CREATE INDEX IF NOT EXISTS idx_node_antenna_claims_pubkey_created ON node_antenna_claims(pubkey, created_at)`)
	return err
}

// AntennaClaimPhotosMigration records the #1017 M5 station photos: the
// node_claim_photos table and node_antenna_claims.keep_photos.
const AntennaClaimPhotosMigration = "antenna_claim_photos_v1"

// AntennaClaimPhotosItem is AssertReady's item for a claims table the
// ingestor has not given the photo table yet: transient.
const AntennaClaimPhotosItem = "migration:" + AntennaClaimPhotosMigration

// antennaClaimPhotoColumns: keep_photos is the claim's "photo: keep"
// (antennaclaim.Command.KeepPhotos), only on a details set.
var antennaClaimPhotoColumns = []struct{ name, ddl string }{
	{"keep_photos", `keep_photos INTEGER NOT NULL DEFAULT 0 CHECK(keep_photos IN (0,1) AND (keep_photos = 0 OR details_op IS 'set'))`},
}

// CreateNodeClaimPhotosSQL is the station photo table (#1017 M5). The
// ingestor is its only writer; the files live in antennaclaim.PhotoDir under
// the photo id. A photo is pending or approved: a rejected one is deleted,
// row and files. The CHECKs mirror antennaclaim.PhotoFiles.Valid: the id is
// exactly 16 lowercase hex characters (it names a directory), bytes counts
// both files, and the dimensions are the full image's. The cascade drops
// the rows of a pruned claim; the ingestor's sweep then removes the files.
const CreateNodeClaimPhotosSQL = `CREATE TABLE IF NOT EXISTS node_claim_photos (
		photo_id TEXT PRIMARY KEY CHECK(length(photo_id) = 16 AND photo_id NOT GLOB '*[^0-9a-f]*'),
		request_id TEXT NOT NULL REFERENCES node_antenna_claims(request_id) ON DELETE CASCADE,
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		status TEXT NOT NULL CHECK(status IN ('pending','approved')),
		sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
		thumb_sha256 TEXT NOT NULL CHECK(length(thumb_sha256) = 64),
		bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 1048576),
		width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 1600),
		height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 1600),
		created_at INTEGER NOT NULL,
		reviewed_at INTEGER NULL,
		CHECK((status = 'approved') = (reviewed_at IS NOT NULL))
	)`

// ensureAntennaClaimPhotos adds keep_photos and the photo table in one
// transaction and records AntennaClaimPhotosMigration.
func ensureAntennaClaimPhotos(rw *sql.DB, logf Logger) error {
	return addAntennaClaimColumns(rw, logf, AntennaClaimPhotosMigration, antennaClaimPhotoColumns, "#1017 M5 photo",
		CreateNodeClaimPhotosSQL,
		// PREFLIGHT: async=false reason="index on node_claim_photos, a new table bounded by the photo caps; no scan of existing data"
		`CREATE INDEX IF NOT EXISTS idx_node_claim_photos_pubkey ON node_claim_photos(pubkey, status)`,
		// PREFLIGHT: async=false reason="index on node_claim_photos, a new table bounded by the photo caps; no scan of existing data"
		`CREATE INDEX IF NOT EXISTS idx_node_claim_photos_request ON node_claim_photos(request_id)`)
}

// addAntennaClaimColumns adds cols to node_antenna_claims in one transaction,
// runs the idempotent statements extra (CREATE … IF NOT EXISTS) in the same
// transaction, and records migration (addClaimTableColumns).
func addAntennaClaimColumns(rw *sql.DB, logf Logger, migration string, cols []struct{ name, ddl string }, what string, extra ...string) error {
	return addClaimTableColumns(rw, logf, "node_antenna_claims", migration, cols, what, nil, extra...)
}

// claimTables are the tables addClaimTableColumns may alter: both are
// bounded by the claim and photo caps, never a packet table.
var claimTables = map[string]bool{"node_antenna_claims": true, "node_claim_photos": true}

// addClaimTableColumns adds cols to table (one of claimTables) in one
// transaction, runs the idempotent statements extra (CREATE … IF NOT
// EXISTS), then backfill (when not nil) with the names of the columns it
// added, and records migration, all in that transaction. Each column is
// guarded by tableHasColumn, so it is idempotent and also repairs a table
// that was rebuilt under a recorded migration. It logs only when it added
// a column.
func addClaimTableColumns(rw *sql.DB, logf Logger, table, migration string, cols []struct{ name, ddl string }, what string,
	backfill func(tx *sql.Tx, added map[string]bool) error, extra ...string) error {
	if !claimTables[table] {
		return fmt.Errorf("addClaimTableColumns: %s is not a claim table", table)
	}
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	tx, err := rw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() // no-op after a successful Commit
	added := map[string]bool{}
	for _, c := range cols {
		has, err := tableHasColumn(tx, table, c.name)
		if err != nil {
			return err
		}
		if has {
			continue
		}
		// PREFLIGHT: async=false reason="ADD COLUMN on node_antenna_claims or node_claim_photos only (claimTables); a CHECKed ADD COLUMN reads that table once, which the claim and photo caps keep to a few thousand rows; never transmissions"
		if _, err := tx.Exec(`ALTER TABLE ` + table + ` ADD COLUMN ` + c.ddl); err != nil {
			return fmt.Errorf("add %s: %w", c.name, err)
		}
		added[c.name] = true
	}
	for _, q := range extra {
		if _, err := tx.Exec(q); err != nil {
			return fmt.Errorf("%s: %w", what, err)
		}
	}
	if backfill != nil {
		if err := backfill(tx, added); err != nil {
			return fmt.Errorf("%s backfill: %w", what, err)
		}
	}
	if _, err := tx.Exec(`INSERT OR IGNORE INTO _migrations (name) VALUES (?)`, migration); err != nil {
		return fmt.Errorf("record %s: %w", migration, err)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if len(added) > 0 {
		logf("[dbschema] %s: added %d %s column(s)", table, len(added), what)
	}
	return nil
}

// AntennaClaimPhotosV2Migration records #1304 M1: several photos per node
// with an owner's order. node_claim_photos gains position (the order of a
// node's approved photos; the first is the primary photo),
// primary_on_approve ("make primary when approved" on a pending photo)
// and auto_approved (#1304 M4, an approval nobody reviewed).
const AntennaClaimPhotosV2Migration = "antenna_claim_photos_v2"

// AntennaClaimPhotosV2Item is AssertReady's item for a photo table the
// ingestor has not migrated for #1304 yet: transient.
const AntennaClaimPhotosV2Item = "migration:" + AntennaClaimPhotosV2Migration

// antennaClaimPhotoV2Columns: every CHECK holds for the default on every
// existing row (SQLite ≥ 3.37 tests an added CHECK against them).
// auto_approved is a flag, not an approved_by text, so legacy rows need no
// backfill. position has no CHECK: it only orders, gaps and negatives are
// fine (a photo made primary on approval goes below the lowest).
var antennaClaimPhotoV2Columns = []struct{ name, ddl string }{
	{"position", `position INTEGER NOT NULL DEFAULT 0`},
	{"primary_on_approve", `primary_on_approve INTEGER NOT NULL DEFAULT 0 CHECK(primary_on_approve IN (0,1))`},
	{"auto_approved", `auto_approved INTEGER NOT NULL DEFAULT 0 CHECK(auto_approved IN (0,1) AND (auto_approved = 0 OR status = 'approved'))`},
}

// photoPositionBackfillSQL (#1304 Q5) orders each node's approved photos
// so that the newest approved one, the cover before #1304 (newest by
// reviewed_at, ties by the later photo id), is position 0 and the others
// follow in approval order, 1…n-1. Pending rows keep 0 until approved.
// One pass over the photo table, which the photo caps bound.
// UPDATE … FROM joins the window pass once on the primary key (SQLite
// ≥ 3.33), so it stays linear rather than a correlated subquery per row.
const photoPositionBackfillSQL = `UPDATE node_claim_photos SET position = CASE WHEN r.rn = r.n THEN 0 ELSE r.rn END
	FROM (SELECT photo_id,
			ROW_NUMBER() OVER (PARTITION BY pubkey ORDER BY reviewed_at, photo_id) AS rn,
			COUNT(*) OVER (PARTITION BY pubkey) AS n
		FROM node_claim_photos WHERE status = 'approved') AS r
	WHERE r.photo_id = node_claim_photos.photo_id`

// ensureAntennaClaimPhotosV2 adds the #1304 M1 columns to node_claim_photos
// and, when it added position (a first migration, or a table that lost
// the column), backfills the positions in the same transaction; then it
// records AntennaClaimPhotosV2Migration. An owner's order is never
// rewritten: the backfill runs only together with the ADD COLUMN.
func ensureAntennaClaimPhotosV2(rw *sql.DB, logf Logger) error {
	return addClaimTableColumns(rw, logf, "node_claim_photos", AntennaClaimPhotosV2Migration, antennaClaimPhotoV2Columns, "#1304 M1 photo order",
		func(tx *sql.Tx, added map[string]bool) error {
			if !added["position"] {
				return nil
			}
			_, err := tx.Exec(photoPositionBackfillSQL)
			return err
		})
}

// AntennaClaimPhotoChangesMigration records #1304 M2: the table
// node_claim_photo_changes, the change log of a verified owner's photo
// order changes and removals (owner Q6), which the node's station history
// shows to its owners.
const AntennaClaimPhotoChangesMigration = "antenna_claim_photo_changes_v1"

// AntennaClaimPhotoChangesItem is AssertReady's item for a photo table the
// ingestor has not given the change log yet: transient.
const AntennaClaimPhotoChangesItem = "migration:" + AntennaClaimPhotoChangesMigration

// CreateNodeClaimPhotoChangesSQL is the photo change log (#1304 M2). The
// ingestor is its only writer: one row per applied order change or
// removal, keyed by the command's request id, naming who made it (the
// account and the link it used, as node_antenna_claims does for a link
// edit) but not the photo, whose files are gone after a removal. The
// ingestor keeps the newest account.MaxHistoryEntries rows per node and
// none older than the link history retention.
const CreateNodeClaimPhotoChangesSQL = `CREATE TABLE IF NOT EXISTS node_claim_photo_changes (
		change_id TEXT PRIMARY KEY CHECK(length(change_id) BETWEEN 16 AND 64 AND change_id NOT GLOB '*[^0-9a-f]*'),
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		op TEXT NOT NULL CHECK(op IN ('order','remove')),
		account_id TEXT NOT NULL,
		link_id TEXT NOT NULL,
		created_at INTEGER NOT NULL
	)`

// ensureAntennaClaimPhotoChanges creates the photo change log and its
// index in one transaction and records AntennaClaimPhotoChangesMigration.
// Idempotent: CREATE … IF NOT EXISTS, and the record is INSERT OR IGNORE.
func ensureAntennaClaimPhotoChanges(rw *sql.DB) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	tx, err := rw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() // no-op after a successful Commit
	for _, q := range []string{
		CreateNodeClaimPhotoChangesSQL,
		// PREFLIGHT: async=false reason="index on node_claim_photo_changes, a new table bounded per node by the history cap; no scan of existing data"
		`CREATE INDEX IF NOT EXISTS idx_node_claim_photo_changes_pubkey ON node_claim_photo_changes(pubkey, created_at)`,
		`INSERT OR IGNORE INTO _migrations (name) VALUES ('` + AntennaClaimPhotoChangesMigration + `')`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// AntennaClaimPhotoAutoApprovalsMigration records #1304 M4: the table
// node_claim_photo_auto_approvals, the ingestor's own record of the photos
// it auto-approved, for the per-node 24 h auto-approve cap (owner Q9).
const AntennaClaimPhotoAutoApprovalsMigration = "antenna_claim_photo_auto_approvals_v1"

// CreateNodeClaimPhotoAutoApprovalsSQL is that record (#1304 M4). The
// ingestor is its only reader and writer: one row per auto-approval,
// written in the approval's transaction and kept when the photo is later
// removed, rejected or evicted, so the cap counts approvals, not the
// photos still there. Rows older than the cap's window are pruned, so the
// table holds at most maxApprovedPerNode rows per node. The server never
// reads it, so AssertReady does not wait for it.
const CreateNodeClaimPhotoAutoApprovalsSQL = `CREATE TABLE IF NOT EXISTS node_claim_photo_auto_approvals (
		photo_id TEXT PRIMARY KEY CHECK(length(photo_id) = 16 AND photo_id NOT GLOB '*[^0-9a-f]*'),
		pubkey TEXT NOT NULL CHECK(length(pubkey) = 64),
		approved_at INTEGER NOT NULL
	)`

// ensureAntennaClaimPhotoAutoApprovals creates the auto-approval record and
// its index in one transaction and records
// AntennaClaimPhotoAutoApprovalsMigration. Idempotent.
func ensureAntennaClaimPhotoAutoApprovals(rw *sql.DB) error {
	if err := ensureMigrationsTable(rw); err != nil {
		return err
	}
	tx, err := rw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() // no-op after a successful Commit
	for _, q := range []string{
		CreateNodeClaimPhotoAutoApprovalsSQL,
		// PREFLIGHT: async=false reason="index on node_claim_photo_auto_approvals, a new table bounded per node by the auto-approve cap; no scan of existing data"
		`CREATE INDEX IF NOT EXISTS idx_node_claim_photo_auto_approvals_pubkey ON node_claim_photo_auto_approvals(pubkey, approved_at)`,
		`INSERT OR IGNORE INTO _migrations (name) VALUES ('` + AntennaClaimPhotoAutoApprovalsMigration + `')`,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// InstallationValues are the installation values the claims table's CHECK
// allows (#1150), in the canonical order. It is a copy of
// antennaclaim.Installations, because dbschema depends on nothing of
// ours; cmd/server/installations_sync_1150_test.go keeps the two equal.
// Values are only ever added: rebuildAntennaClaimInstallations refuses a
// stored list that is not a subset of this one.
var InstallationValues = []string{
	"roof", "chimney", "wall", "balcony",
	"attic", "window", "indoor",
	"mast", "tower", "tree",
	"vehicle", "portable",
	"other",
}

// installationCheckIn is the SQL IN list of InstallationValues.
func installationCheckIn() string {
	return "'" + strings.Join(InstallationValues, "','") + "'"
}

// AntennaClaimInstallationsMigration records #1150: node_antenna_claims
// rebuilt with the InstallationValues CHECK, and installation_note added.
const AntennaClaimInstallationsMigration = "antenna_claim_installations_v1"

// AntennaClaimInstallationsItem is AssertReady's item for a claims table
// the ingestor has not migrated for #1150 yet: transient.
const AntennaClaimInstallationsItem = "migration:" + AntennaClaimInstallationsMigration

// antennaClaimInstallationColumns: installation_note is the free-text note
// under installation 'other' (#1150), with antennaclaim's rune bound (the
// allow-list is Go's, as for hardware_model).
var antennaClaimInstallationColumns = []struct{ name, ddl string }{
	{"installation_note", `installation_note TEXT NULL CHECK(installation_note IS NULL OR (details_op IS 'set' AND installation IS 'other' AND length(installation_note) BETWEEN 1 AND 32))`},
}

// installationInRe finds the installation CHECK's IN list in the stored DDL.
var installationInRe = regexp.MustCompile(`installation IN \(([^)]*)\)`)

// claimsTableHeadRe is the head of the stored claims DDL: the name is
// quoted once the table has been renamed (our own rebuild does that).
var claimsTableHeadRe = regexp.MustCompile(`^CREATE TABLE\s+(?:"node_antenna_claims"|node_antenna_claims)\s*\(`)

// rebuildHook runs inside the rebuild's transaction, right before its
// checks; tests use it to break the rebuild. nil in production.
var rebuildHook func(tx *sql.Tx)

// restoreForeignKeys is the deferred PRAGMA foreign_keys restore of the
// rebuild; a variable so a test can make it fail.
var restoreForeignKeys = defaultRestoreForeignKeys

func defaultRestoreForeignKeys(ctx context.Context, conn *sql.Conn, fk int) error {
	_, err := conn.ExecContext(ctx, fmt.Sprintf(`PRAGMA foreign_keys = %d`, fk))
	return err
}

// ensureAntennaClaimInstallations widens the installation CHECK when the
// stored one is older (a table rebuild), then adds installation_note and
// records AntennaClaimInstallationsMigration. The two steps are separate
// transactions; after a crash between them the next start finds the CHECK
// current, skips the rebuild and adds the column.
func ensureAntennaClaimInstallations(rw *sql.DB, logf Logger) error {
	rebuilt, err := rebuildAntennaClaimInstallations(rw)
	if err != nil {
		return err
	}
	if rebuilt {
		logf("[dbschema] node_antenna_claims: rebuilt for the #1150 installation values")
	}
	return addAntennaClaimColumns(rw, logf, AntennaClaimInstallationsMigration, antennaClaimInstallationColumns, "#1150 installation")
}

// storedInstallations is the stored claims DDL and its installation IN
// list as values; an error unless there is exactly one list.
func storedInstallations(q querier) (ddl string, values []string, err error) {
	if err := q.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'node_antenna_claims'`).Scan(&ddl); err != nil {
		return "", nil, err
	}
	m := installationInRe.FindAllStringSubmatch(ddl, -1)
	if len(m) != 1 {
		return "", nil, fmt.Errorf("node_antenna_claims: %d installation IN lists in the stored DDL, want 1", len(m))
	}
	for _, v := range strings.Split(m[0][1], ",") {
		v = strings.TrimSpace(v)
		if len(v) < 3 || v[0] != '\'' || v[len(v)-1] != '\'' {
			return "", nil, fmt.Errorf("node_antenna_claims: unexpected installation value %s", v)
		}
		values = append(values, v[1:len(v)-1])
	}
	return ddl, values, nil
}

// rebuildAntennaClaimInstallations rebuilds node_antenna_claims with the
// InstallationValues CHECK when the stored list differs, and reports
// whether it did. SQLite cannot change a CHECK, so this is the documented
// rebuild (https://sqlite.org/lang_altertable.html, "Making Other Kinds Of
// Table Schema Changes"), as migrateAccountIdentities does it:
//
//  1. On one pinned connection, foreign_keys is turned OFF outside the
//     transaction. The ingestor's connections run with it ON, and then
//     DROP TABLE would cascade-delete every admin contact and photo row
//     (and the photo sweep would delete the files).
//  2. In one transaction: the stored DDL with the new list and a scratch
//     name, a copy of every row by an explicit column list, DROP, RENAME,
//     and the table's indexes and triggers re-created from their stored DDL.
//  3. Before the commit: the claim count and the row count of every table
//     that references the claims are unchanged, and foreign_key_check finds
//     no violation that was not there before. Otherwise nothing is kept.
//
// Detection reads the stored DDL, so it is idempotent and a fresh database
// (whose CHECK is already current) needs no rebuild.
func rebuildAntennaClaimInstallations(rw *sql.DB) (rebuilt bool, err error) {
	_, stored, err := storedInstallations(rw)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := checkInstallationSubset(stored); err != nil {
		return false, err
	}
	if strings.Join(stored, ",") == strings.Join(InstallationValues, ",") {
		return false, nil
	}
	ctx := context.Background()
	conn, err := rw.Conn(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Close()
	var fk int
	if err := conn.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil {
		return false, err
	}
	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys = OFF`); err != nil {
		return false, err
	}
	// Put foreign_keys back. If that fails, the connection must not go back
	// to the pool with it OFF: discard it and report the error.
	defer func() {
		if rerr := restoreForeignKeys(ctx, conn, fk); rerr != nil {
			_ = conn.Raw(func(interface{}) error { return driver.ErrBadConn })
			err = errors.Join(err, fmt.Errorf("#1150 rebuild: restoring foreign_keys = %d: %w", fk, rerr))
		}
	}()
	var off int
	if err := conn.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&off); err != nil || off != 0 {
		return false, fmt.Errorf("#1150 rebuild: foreign_keys still %d (%v)", off, err)
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback() // no-op after a successful Commit
	ddl, stored, err := storedInstallations(tx)
	if err != nil {
		return false, err
	}
	if err := checkInstallationSubset(stored); err != nil {
		return false, err
	}
	if !claimsTableHeadRe.MatchString(ddl) {
		return false, fmt.Errorf("#1150 rebuild: unexpected node_antenna_claims DDL head: %.60s", ddl)
	}
	newDDL := claimsTableHeadRe.ReplaceAllLiteralString(ddl, "CREATE TABLE node_antenna_claims_1150 (")
	newDDL = installationInRe.ReplaceAllLiteralString(newDDL, "installation IN ("+installationCheckIn()+")")
	// The table's indexes and triggers (autoindexes have no DDL and come
	// back with the table).
	var aux []string
	rows, err := tx.QueryContext(ctx, `SELECT sql FROM sqlite_master WHERE tbl_name = 'node_antenna_claims' AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name`)
	if err != nil {
		return false, err
	}
	for rows.Next() {
		var q string
		if err := rows.Scan(&q); err != nil {
			rows.Close()
			return false, err
		}
		aux = append(aux, q)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return false, err
	}
	cols, err := tableColumns(tx, "node_antenna_claims")
	if err != nil {
		return false, err
	}
	colList := strings.Join(cols, ", ")
	before, err := claimFamilyCounts(tx)
	if err != nil {
		return false, err
	}
	steps := []string{
		newDDL,
		`INSERT INTO node_antenna_claims_1150 (` + colList + `) SELECT ` + colList + ` FROM node_antenna_claims`,
		`DROP TABLE node_antenna_claims`,
		`ALTER TABLE node_antenna_claims_1150 RENAME TO node_antenna_claims`,
	}
	for _, q := range append(steps, aux...) {
		// PREFLIGHT: async=false reason="rebuild of node_antenna_claims only (#1150); the claim caps keep it to a few thousand rows; never transmissions"
		if _, err := tx.ExecContext(ctx, q); err != nil {
			return false, fmt.Errorf("#1150 rebuild: %w", err)
		}
	}
	if rebuildHook != nil {
		rebuildHook(tx)
	}
	after, err := claimFamilyCounts(tx)
	if err != nil {
		return false, err
	}
	if fmt.Sprint(after) != fmt.Sprint(before) {
		return false, fmt.Errorf("#1150 rebuild: row counts changed %v → %v; nothing kept", before, after)
	}
	if _, now, err := storedInstallations(tx); err != nil || strings.Join(now, ",") != strings.Join(InstallationValues, ",") {
		return false, fmt.Errorf("#1150 rebuild: installation list after rebuild %v (%v)", now, err)
	}
	return true, tx.Commit()
}

// checkInstallationSubset refuses a stored list with a value the new list
// does not have: values are never removed.
func checkInstallationSubset(stored []string) error {
	known := map[string]bool{}
	for _, v := range InstallationValues {
		known[v] = true
	}
	for _, v := range stored {
		if !known[v] {
			return fmt.Errorf("node_antenna_claims: stored installation %q is not in the new list; values are never removed", v)
		}
	}
	return nil
}

// tableColumns is a table's column names, in order.
func tableColumns(q querier, table string) ([]string, error) {
	rows, err := q.Query(fmt.Sprintf("SELECT name FROM pragma_table_info('%s') ORDER BY cid", table))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// claimFamilyCounts is the row count of node_antenna_claims and of every
// table that references it, and each child's foreign_key_check violations,
// keyed by table: what the rebuild must leave unchanged.
func claimFamilyCounts(tx *sql.Tx) (map[string]int, error) {
	tables := []string{"node_antenna_claims"}
	rows, err := tx.Query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'node_antenna_claims' AND sql LIKE '%REFERENCES node_antenna_claims%' ORDER BY name`)
	if err != nil {
		return nil, err
	}
	var children []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			rows.Close()
			return nil, err
		}
		children = append(children, n)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := map[string]int{}
	for _, t := range append(tables, children...) {
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM "` + t + `"`).Scan(&n); err != nil {
			return nil, err
		}
		out[t] = n
	}
	for _, t := range children {
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM pragma_foreign_key_check('` + t + `')`).Scan(&n); err != nil {
			return nil, err
		}
		out["fk:"+t] = n
	}
	return out, nil
}
