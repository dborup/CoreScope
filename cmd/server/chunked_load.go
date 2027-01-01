package main

// Chunked startup load + early HTTP readiness for issue #1009.
//
// Design:
//   * LoadChunked paginates transmissions in id-ordered chunks of
//     `chunkSize` (default 10000 via Config.DBLoadChunkSize). After the
//     first chunk is merged into the store, FirstChunkReady is closed.
//     main.go binds the HTTP listener on that signal and serves
//     partial data while remaining chunks stream in the background.
//   * RunStartupLoad is the orchestrator: it runs LoadChunked
//     synchronously, then on success runs loadBackgroundChunks
//     synchronously so s.oldestLoaded is guaranteed set before the
//     background loader reads it (#1809). main.go typically invokes
//     RunStartupLoad inside its own goroutine and waits on
//     FirstChunkReady() in parallel to bind the HTTP listener.
//   * loadStatusMiddleware stamps X-CoreScope-Load-Status on every
//     response: "loading; progress=<rows>" until LoadComplete()
//     reports true, then "ready". Dashboards and probes can read the
//     header without parsing JSON.
//   * OnChunkLoaded registers a per-chunk callback for progress
//     logging / tests.
//
// Concurrency: each chunk acquires s.mu.Lock() ONLY while merging the
// chunk's rows into store-shared maps. SQLite reads run lock-free so
// HTTP handlers (which take s.mu.RLock) stay responsive.

import (
	"database/sql"
	"fmt"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meshcore-analyzer/dbconfig"
	"github.com/meshcore-analyzer/lora"
)

// dbLoadConfig is the server-package alias for dbconfig.LoadConfig (#1009).
type dbLoadConfig = dbconfig.LoadConfig

// invariantViolation is the production-time handler for #1809-class
// invariant failures (see loadBackgroundChunks). In prod it logs a
// FATAL line and calls os.Exit(1) via log.Fatalf — a clean shutdown
// with no goroutine-stack noise. Tests override it to panic so they
// can recover() and assert the invariant message without crashing the
// test runner. adv #6 (PR #1811).
var invariantViolation = func(msg string) {
	log.Fatalf("invariant violation: %s", msg)
}

// DBLoadChunkSize returns the configured chunk size for chunked
// startup load (config: db.load.chunkSize), or 10000 default (#1009).
func (c *Config) DBLoadChunkSize() int {
	return c.DB.GetLoadChunkSize()
}

// chunkedLoadState holds the runtime gates for LoadChunked. It lives
// on PacketStore via embedded fields — see store.go additions in the
// same commit.

// FirstChunkReady returns a channel closed once the first chunk has
// been merged into the store, signalling the HTTP listener can bind.
func (s *PacketStore) FirstChunkReady() <-chan struct{} {
	s.chunkedLoadInit()
	return s.firstChunkReady
}

// LoadComplete reports whether LoadChunked has finished all chunks.
func (s *PacketStore) LoadComplete() bool {
	return s.loadComplete.Load()
}

// LoadProgress reports the number of transmission rows processed by
// the in-flight (or completed) LoadChunked call.
func (s *PacketStore) LoadProgress() int64 {
	return s.loadProgressRows.Load()
}

// OnChunkLoaded registers a callback fired once per chunk after that
// chunk has been merged into the store. The callback receives the
// number of transmission rows in that chunk and the running total.
// Multiple registrations chain.
func (s *PacketStore) OnChunkLoaded(fn func(rowsThisChunk, totalRows int)) {
	s.chunkedLoadInit()
	s.chunkCBMu.Lock()
	defer s.chunkCBMu.Unlock()
	s.chunkCallbacks = append(s.chunkCallbacks, fn)
}

// chunkedLoadInit lazily initialises the readiness channel + callback
// list under a mutex so concurrent first callers don't race.
func (s *PacketStore) chunkedLoadInit() {
	s.chunkInitOnce.Do(func() {
		s.firstChunkReady = make(chan struct{})
		s.startupLoadDone = make(chan struct{})
		s.hashMigrationDone = make(chan struct{})
	})
}

// HashMigrationDone returns a channel closed once migrateContentHashesAsync
// has finished (or recovered a panic), when hashMigrationComplete is set.
// main.go starts the migration after StartupLoadDone, so it is closed after
// the whole startup load and its in-memory rehash (#1645: the
// automatic-senders rebuild waits for it).
func (s *PacketStore) HashMigrationDone() <-chan struct{} {
	s.chunkedLoadInit()
	return s.hashMigrationDone
}

func (s *PacketStore) signalHashMigrationDone() {
	s.chunkedLoadInit()
	if s.hashMigrationSignaled.CompareAndSwap(false, true) {
		close(s.hashMigrationDone)
	}
}

// StartupLoadDone returns a channel closed once RunStartupLoad has
// returned (#116): LoadChunked AND the background fill loader have
// terminated, whether they succeeded or not, so nothing more is loaded
// from SQLite at start-up. LoadComplete() is not a substitute: it flips at
// the end of the hot window, before the background fill starts. Nor is
// backgroundLoadDone, which stays false on a failed fill (health
// semantics, #1690) -- a failure must still wake the recomputers.
func (s *PacketStore) StartupLoadDone() <-chan struct{} {
	s.chunkedLoadInit()
	return s.startupLoadDone
}

// startupLoaded reports whether the store holds all it will load at
// start-up: the startup load terminated, or none ran (a store loaded with
// Load, as in tests). #1780: state kept across passes is seeded only from
// a pass that started with this true.
func (s *PacketStore) startupLoaded() bool {
	if !s.startupLoadStarted.Load() {
		return true
	}
	select {
	case <-s.StartupLoadDone():
		return true
	default:
		return false
	}
}

// signalStartupLoadDone closes StartupLoadDone exactly once. Before
// closing it drops what was computed from the partial store and is read
// by the post-load recomputes or later requests: the hash-size info cache
// (15 s TTL), the clock-skew recompute throttle (30 s) and the
// region/window analytics TTL caches.
func (s *PacketStore) signalStartupLoadDone() {
	s.chunkedLoadInit()
	if !s.startupLoadSignaled.CompareAndSwap(false, true) {
		return
	}
	s.hashSizeInfoMu.Lock()
	s.hashSizeInfoCache = nil
	s.hashSizeInfoMu.Unlock()
	if s.clockSkew != nil {
		s.clockSkew.Invalidate()
	}
	s.invalidateCachesFor(cacheInvalidation{eviction: true})
	close(s.startupLoadDone)
}

func (s *PacketStore) signalFirstChunk() {
	if s.firstChunkSignaled.CompareAndSwap(false, true) {
		close(s.firstChunkReady)
	}
}

func (s *PacketStore) fireChunkCallbacks(rowsThisChunk, totalRows int) {
	s.chunkCBMu.Lock()
	cbs := append([]func(int, int){}, s.chunkCallbacks...)
	s.chunkCBMu.Unlock()
	for _, cb := range cbs {
		func() {
			defer func() {
				if r := recover(); r != nil {
					log.Printf("[store] OnChunkLoaded callback panic: %v", r)
				}
			}()
			cb(rowsThisChunk, totalRows)
		}()
	}
}

// RunStartupLoad orchestrates the startup load sequence:
//  1. run LoadChunked synchronously (FirstChunkReady is signaled
//     internally so callers waiting on it in parallel can bind HTTP)
//  2. on success, run loadBackgroundChunks synchronously so
//     s.oldestLoaded is guaranteed set before the bg loader reads
//     it (#1809).
//
// chunkSize=0 uses the LoadChunked default. The function blocks until
// LoadChunked AND any background loader have finished. Callers that
// want to bind the HTTP listener at FirstChunkReady should run this
// in a goroutine and wait on FirstChunkReady() themselves.
//
// SYNCHRONOUS-CALL DEADLOCK WARNING (adv #10): callers that block on
// FirstChunkReady() from the SAME goroutine that calls RunStartupLoad
// will deadlock — LoadChunked only closes firstChunkReady from within
// this call, and RunStartupLoad does not return until ALL chunks
// (including the background loader) have finished. main.go's pattern
// is correct: spawn RunStartupLoad in a goroutine and wait on
// FirstChunkReady() on the parent stack. Do not call RunStartupLoad
// inline.
//
// SINGLE-CALL INVARIANT (adv #7): RunStartupLoad is invoked exactly
// once per process from main.go boot. Tests open a fresh store per
// test. Re-entry would observe a stale backgroundLoadErr from a
// previous failed call until the new LoadChunked or
// loadBackgroundChunks rewrote it. We clear backgroundLoadErr on
// entry to make repeat invocations in tests safe; a panic on
// reentrant concurrent calls is not added because the production
// invariant (one call per boot) is already documented above
// LoadChunked.
//
// Steady-state contracts post-return:
//   - LoadChunked error: backgroundLoadFailed=true, backgroundLoadDone
//     is also set true (terminal observable state — see dij #1).
//     backgroundLoadErr non-empty. Returns the error.
//   - hotStartupHours == 0: backgroundLoadDone=true, failed=false
//     (no background work was needed). Coverage is computed against
//     row count so /api/perf does not report ratio=0.0 (dij #2).
//   - hotStartupHours > 0 success: terminal state is whatever
//     loadBackgroundChunks set (done=true on full coverage,
//     failed=true on partial / chunk errors — see #1690).
//   - on every path: StartupLoadDone() is closed (#116).
//
// Issue #1809 root cause: previously main.go spawned loadBackgroundChunks
// at FirstChunkReady while LoadChunked was still merging the remainder
// of the hot window. s.oldestLoaded is only assigned at the end of
// LoadChunked, so the bg loader read "" and bailed → coverage gate
// trips → backgroundLoadFailed=true. Running the bg loader after
// LoadChunked returns preserves the FirstChunkReady HTTP-bind
// parallelism while ensuring oldestLoaded has a valid floor when the
// bg loader starts.
func (s *PacketStore) RunStartupLoad(chunkSize int) error {
	// #1780: from here until StartupLoadDone, the store holds part of the
	// data (startupLoaded).
	s.startupLoadStarted.Store(true)
	// #116: runs last (deferred first), on every return path.
	defer s.signalStartupLoadDone()
	// #89: once this returns, on every path (including a failed or partial
	// background fill), nothing more is loaded at start-up; parked
	// route_mask changes for transmissions still missing can be dropped.
	defer s.routeMaskLoadSettled.Store(true)
	// Clear any stale error from a previous invocation (single-call
	// invariant — see godoc above). Production never re-enters but
	// test fixtures may construct fresh stores that share no state;
	// keeping this explicit avoids surprising "ghost error" reads
	// across test runs that share a store.
	s.bgErrMu.Lock()
	s.backgroundLoadErr = ""
	s.bgErrMu.Unlock()

	if err := s.LoadChunked(chunkSize); err != nil {
		s.mu.Lock()
		s.analyticsHistory.failed = true
		s.analyticsHistory.loading = false
		s.mu.Unlock()
		// Pick a terminal state on the error path so /api/healthz +
		// backgroundLoadComplete don't stay undefined forever. Both
		// done AND failed are set true: the LoadChunked read-protocol
		// contract documented in store.go says `done` is the primary
		// observable terminal signal and `failed` qualifies it (read
		// done first, then check failed). See dij #1.
		s.bgErrMu.Lock()
		s.backgroundLoadErr = fmt.Sprintf("LoadChunked failed: %v", err)
		s.bgErrMu.Unlock()
		s.backgroundLoadFailed.Store(true)
		s.backgroundLoadDone.Store(true)
		return err
	}
	if s.hotStartupHours <= 0 {
		// No bg work required → terminal steady state is done=true,
		// failed=false. Without this the healthz probe would see
		// backgroundLoadComplete=false indefinitely. dij #2: compute
		// coverage so /api/perf doesn't report ratio=0 on the
		// "no-work" path — empty DB is 1.0, otherwise everything in
		// the DB is what we already loaded into memory.
		s.mu.RLock()
		loadedCount := int64(len(s.packets))
		s.mu.RUnlock()
		// #351 F1: measure coverage against the rows LoadChunked actually
		// targeted (retention/hot-start-filtered), NOT a raw COUNT(*) over
		// the whole table. With the shipped default (retentionHours=168,
		// hotStartupHours=0) and a DB holding more than 168h of history, a
		// whole-table count makes this ratio structurally < 1 forever, so
		// the 24h activity coverage gate never proves completeness even
		// though every retained row is in memory. docs/api-spec.md defines
		// coverage against the RETAINED transmissions, and the bg-loader
		// path already measures it that way.
		totalInDB := s.loadWindowTotalInDB
		var ratio float64
		switch {
		case totalInDB <= 0:
			// Empty DB (0) or count failed (-1) → treat as fully covered.
			ratio = 1.0
		case loadedCount >= totalInDB:
			ratio = 1.0
		default:
			ratio = float64(loadedCount) / float64(totalInDB)
		}
		s.bgErrMu.Lock()
		s.loadCoverageRatio = ratio
		s.bgErrMu.Unlock()
		log.Printf("[store] RunStartupLoad: hotStartupHours=0 — background fill loader SKIPPED (coverage=%.1f%%, loaded=%d, totalInDB=%d)",
			ratio*100, loadedCount, totalInDB)
		s.publishRetainedHistory()
		s.backgroundLoadDone.Store(true)
		s.backgroundLoadProgress.Store(100)
		return nil
	}
	// INFO signal between LoadChunked completion and the bg loader
	// kick-off. The post-mortem of #1809 needed exactly this line to
	// confirm the bg loader actually started after oldestLoaded was set.
	log.Printf("[store] LoadChunked complete (oldestLoaded=%q) — starting background fill loader (retentionHours=%gh, hotStartupHours=%gh)",
		s.oldestLoaded, s.retentionHours, s.hotStartupHours)
	s.loadBackgroundChunks()
	return nil
}

// LoadChunked streams transmissions + observations from SQLite into
// the in-memory store in id-ordered chunks of `chunkSize` rows. Pass
// 0 to use the default (10000).
//
// After the first chunk is merged, FirstChunkReady is closed and the
// HTTP listener may bind. Remaining chunks stream while handlers run
// against partially-populated data; loadStatusMiddleware advertises
// loading status until LoadComplete() returns true.
//
// Re-entrancy: LoadChunked is NOT safe to call concurrently with
// itself on the same PacketStore — it resets loadComplete /
// loadProgressRows and mutates store-shared maps under s.mu. In
// production it is invoked exactly once from main.go boot. Tests that
// open a fresh store per test are also safe. If a future caller needs
// repeat or concurrent loads, add a top-level mutex first.
func (s *PacketStore) LoadChunked(chunkSize int) error {
	if chunkSize <= 0 {
		chunkSize = 10000
	}
	// Startup-ordering invariant (PR #1643 R1 munger #2). Mirror the
	// guard in Load() so the production async path also fast-fails when
	// neighbor_edges has rows but the graph is missing. See Load() for
	// the full rationale.
	if neighborEdgesTableExists(s.db.conn) && s.graph.Load() == nil {
		panic("packet store LoadChunked(): neighbor_edges table has rows but s.graph is nil — graph must be loaded before packet load (see main.go #1643 invariant)")
	}
	// #89: the change-log watermark is read before any row is loaded.
	s.initRouteMaskChangeCursor()
	s.chunkedLoadInit()
	// Reset state for repeat calls in tests.
	s.loadComplete.Store(false)
	s.loadProgressRows.Store(0)

	// #1023: the hidden keys before the first chunk is served, and the
	// full set once the load is done (deferred: runs after the final
	// unlock). Between the two, chunk transmissions are checked one by one.
	s.rebuildHiddenIdentities()
	defer s.rebuildHiddenIdentities()

	// On any return — error OR success — unblock listeners that gate on
	// the readiness signal so an empty/failed DB does not deadlock the
	// caller. Note: loadComplete is set on the success path only (see
	// the end of this function) so probes do NOT see ready=true after a
	// failed load.
	defer s.signalFirstChunk()
	if err := s.capturePollCursors(); err != nil {
		return err
	}

	t0 := time.Now()

	// Build the retention/memory filter the legacy Load() uses so
	// behavior is preserved when callers migrate from Load → LoadChunked.
	// Built against the `t2` alias used inside the chunk subquery so we
	// don't need brittle post-hoc string rewrites.
	var loadConditions []string
	hotCutoffHours := s.retentionHours
	if s.hotStartupHours > 0 {
		hotCutoffHours = s.hotStartupHours
	}
	var hotCutoffStr string
	var hotCutoffUnix int64
	if hotCutoffHours > 0 {
		hotCutoffT := time.Now().UTC().Add(-time.Duration(hotCutoffHours * float64(time.Hour)))
		hotCutoffStr = hotCutoffT.Format(time.RFC3339)
		hotCutoffUnix = hotCutoffT.Unix()
		_ = hotCutoffUnix
		// #1690: filter on the denormalized last_seen (effective recency)
		// rather than first_seen, so long-lived hashes with recent traffic
		// load on cold-start. first_seen is set once and never updated, so
		// the prior `t2.first_seen >= cutoff` query loaded only hashes
		// first-inserted within the window (0.3% of DB on prod).
		//
		// Test/legacy DBs without the column (PRAGMA-detected as
		// hasLastSeen=false) fall back to the legacy first_seen axis to
		// keep existing fixtures green. Production goes through
		// dbschema.AssertReady which fail-fasts when the column is
		// missing — so the fallback is only ever hit in tests.
		if s.db.hasLastSeen() {
			loadConditions = append(loadConditions, fmt.Sprintf("t2.last_seen >= %d", hotCutoffUnix))
		} else {
			loadConditions = append(loadConditions, fmt.Sprintf("t2.first_seen >= '%s'", hotCutoffStr))
		}
	}
	s.mu.Lock()
	s.beginNodeAnalyticsLoadLocked(hotCutoffStr)
	s.mu.Unlock()

	// #509: observations after this id re-hear transmissions while the
	// load runs; the background fill loads those that no window picked up.
	s.loadStartObsID = -1
	if err := s.db.conn.QueryRow(`SELECT COALESCE(MAX(id), 0) FROM observations`).Scan(&s.loadStartObsID); err != nil {
		s.loadStartObsID = -1
	}

	// COUNT honours the same retention/hot-startup filter the chunk
	// loop applies, so the logged "DB total" matches the rows the
	// loop will actually walk. Use a `t2` alias to share the WHERE
	// builder above. If the count fails (e.g. empty DB, locked WAL),
	// fall through with -1 — it's only used for the post-load log line.
	totalInDB := -1
	countSQL := "SELECT COUNT(*) FROM transmissions t2"
	if len(loadConditions) > 0 {
		countSQL += " WHERE " + strings.Join(loadConditions, " AND ")
	}
	if err := s.db.conn.QueryRow(countSQL).Scan(&totalInDB); err != nil {
		totalInDB = -1
	}
	// #351 F1: publish the retention/hot-start-filtered total so
	// RunStartupLoad's hotStartupHours==0 branch can compute a coverage
	// ratio against the rows it actually targeted instead of the whole
	// table. Same goroutine, read-after-return — see field godoc.
	s.loadWindowTotalInDB = int64(totalInDB)

	// Memory cap honoured by clamping the maximum cursor walk. The
	// ten-observation estimate is only the window's upper limit (#1365).
	var maxPackets int64
	if s.maxMemoryMB > 0 {
		avgBytes := int64(1000)
		if sample := estimateStoreTxBytesTypical(10); sample > avgBytes {
			avgBytes = sample
		}
		maxPackets = (int64(s.maxMemoryMB) * 1048576) / avgBytes
		if maxPackets < minCapPackets {
			maxPackets = minCapPackets
		}
	}

	// #1365: with a memory cap, keep the NEWEST eligible transmissions that
	// fit, not the oldest: the walk below is id-ASC and stops at the cap, so
	// without a lower bound it would end far below the id the poller resumes
	// from. The window is chosen by id (the order the poller resumes in, so
	// the hand-off has no gap) and sized by each transmission's real
	// observation count. The walk then starts at its oldest id.
	// The walk is bounded above by the window's newest id too, so it loads
	// exactly the window: rows written since are the poller's (its cursor was
	// captured first), and cannot hide that the window left rows out.
	var capEdge time.Time // newest first_seen left out by the window
	capped := false       // the window left eligible rows out
	if maxPackets > 0 {
		tw := time.Now()
		w, err := s.memoryCapWindow(loadConditions, maxPackets, int64(s.maxMemoryMB)*1048576)
		if err != nil {
			return fmt.Errorf("memory cap window: %w", err)
		}
		baseConditions := loadConditions
		if w.txs > 0 {
			loadConditions = append(append([]string{}, loadConditions...), fmt.Sprintf("t2.id <= %d", w.maxID))
		}
		if w.bound {
			loadConditions = append(loadConditions, fmt.Sprintf("t2.id >= %d", w.startID))
			capEdge, capped = s.capWindowEdge(baseConditions, w.startID)
		}
		if capped {
			log.Printf("[store] LoadChunked: memory cap admits the newest %d transmissions, ids %d..%d (%d observations, ~%d of %d MB; window sized in %v), complete after %s",
				w.txs, w.startID, w.maxID, w.obs, w.estBytes/1048576, s.maxMemoryMB, time.Since(tw).Round(time.Millisecond), capEdge.Format(time.RFC3339))
		}
		// The bounds alone end the walk.
		maxPackets = 0
	}

	chunkIdx := 0
	totalLoaded := 0
	// Start the id cursor BELOW the minimum possible row id so the
	// first chunk's `t2.id > cursorID` predicate includes id=0. The
	// e2e fixture seed for issue #1486 inserts the grouped-packet row
	// with id=0 (so it sorts LAST in the default packets view via
	// `ORDER BY id DESC` / oldest first_seen). Seeding the cursor at
	// 0 silently excluded that row, leaving the page with no
	// tr[data-hash] and timing out the playwright wait. Legacy Load()
	// had no id cursor and loaded id=0 unconditionally — we restore
	// that semantic by starting one below SQLite's minimum rowid (-1).
	var cursorID int64 = -1

	// Relay-hop fallback inputs, fetched ONCE before the chunk-query loop.
	// getCachedNodesAndPM issues its own DB query, so calling it while a
	// chunk cursor is open would deadlock on a single-connection SQLite
	// pool. resolved_path is never persisted post-#1287, so scanAndMergeChunk
	// re-resolves relay hops from path_json using these snapshots.
	// PR #1643 R1 munger #1: cold load uses unique_prefix-only gate, so
	// the neighbor graph is no longer consulted here (affinity-tier
	// resolution against ≤168h-old observations would silently mis-attribute).
	relayPM := s.snapshotPathNodes().pm
	s.refreshPropInactive()
	var coldLoadAmbiguousHopsSkipped int

	for {
		conds := append([]string{}, loadConditions...)
		conds = append(conds, fmt.Sprintf("t2.id > %d", cursorID))
		whereClause := "WHERE " + strings.Join(conds, " AND ")

		rpCol := ""
		if s.db.hasResolvedPath() {
			rpCol = ", o.resolved_path"
		}
		obsRawHexCol := ""
		if s.db.hasObsRawHex() {
			obsRawHexCol = ", o.raw_hex"
		}
		// #1751: scope_name is on the transmission row, so appending it as the
		// last selected column is safe regardless of the observation fan-out.
		scopeNameCol := ""
		if s.db.hasScopeName() {
			scopeNameCol = ", t.scope_name"
		}
		// #89: route_mask follows scope_name as the last optional column.
		routeMaskCol := ""
		if s.db.hasRouteMask() {
			routeMaskCol = ", t.route_mask"
		}

		var chunkSQL string
		if s.db.isV3() {
			chunkSQL = `SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type,
					t.payload_type, t.payload_version, t.decoded_json,
					o.id, obs.id, obs.name, COALESCE(obs.iata, ''), o.direction,
					o.snr, o.rssi, o.score, o.path_json, strftime('%Y-%m-%dT%H:%M:%fZ', o.timestamp, 'unixepoch')` + obsRawHexCol + rpCol + scopeNameCol + routeMaskCol + `
				FROM (SELECT * FROM transmissions t2 ` + whereClause + ` ORDER BY t2.id ASC LIMIT ` + fmt.Sprintf("%d", chunkSize) + `) AS t
				LEFT JOIN observations o ON o.transmission_id = t.id
				LEFT JOIN observers obs ON obs.rowid = o.observer_idx
				ORDER BY t.id ASC, o.timestamp DESC`
		} else {
			chunkSQL = `SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type,
					t.payload_type, t.payload_version, t.decoded_json,
					o.id, o.observer_id, o.observer_name, COALESCE(obs.iata, ''), o.direction,
					o.snr, o.rssi, o.score, o.path_json, o.timestamp` + obsRawHexCol + rpCol + scopeNameCol + routeMaskCol + `
				FROM (SELECT * FROM transmissions t2 ` + whereClause + ` ORDER BY t2.id ASC LIMIT ` + fmt.Sprintf("%d", chunkSize) + `) AS t
				LEFT JOIN observations o ON o.transmission_id = t.id
				LEFT JOIN observers obs ON obs.id = o.observer_id
				ORDER BY t.id ASC, o.timestamp DESC`
		}

		rows, err := s.db.conn.Query(chunkSQL)
		if err != nil {
			return fmt.Errorf("chunk %d: query: %w", chunkIdx, err)
		}

		chunkTxCount, lastID, err := s.scanAndMergeChunk(rows, relayPM, &coldLoadAmbiguousHopsSkipped)
		rows.Close()
		if err != nil {
			return fmt.Errorf("chunk %d: scan: %w", chunkIdx, err)
		}

		if chunkTxCount == 0 {
			break
		}

		cursorID = lastID
		totalLoaded += chunkTxCount
		chunkIdx++
		s.loadProgressRows.Store(int64(totalLoaded))
		s.signalFirstChunk()
		s.fireChunkCallbacks(chunkTxCount, totalLoaded)

		if chunkTxCount < chunkSize {
			break
		}
	}

	// Post-load: pick best observation, build indexes — same shape as
	// legacy Load().
	s.mu.Lock()
	for _, tx := range s.packets {
		pickBestObservation(tx)
		s.trackedBytes += rechargeTx(tx)
		s.indexByNode(tx)
	}
	// Restore the "s.packets sorted oldest-first by FirstSeen" invariant
	// that legacy Load() got for free from "ORDER BY t.first_seen ASC".
	// LoadChunked walks chunks in id-ASC order so the slice ends up
	// id-ordered, which only equals first_seen-ordered when ids and
	// timestamps are correlated. After tools/freshen-fixture.sh (or any
	// real-world out-of-order ingest) they're not, leaving
	// s.packets[0].FirstSeen pointing at the newest row — which then
	// poisons oldestLoaded below and routes legitimate in-memory queries
	// to the SQL fallback. GetTimestamps (store.go) and QueryPackets
	// both rely on this invariant. See PR #1596 / mobile e2e regression.
	sort.SliceStable(s.packets, func(i, j int) bool {
		return s.packets[i].FirstSeen < s.packets[j].FirstSeen
	})
	s.buildPathHopIndex()
	// #1365: the window was sized by an estimate; hold the result to the
	// byte budget the eviction ticker enforces, keeping the floor.
	if trimmed := s.trimLoadToBudgetLocked(); trimmed > 0 {
		log.Printf("[store] LoadChunked: trimmed the %d oldest transmissions to stay within %d MB (tracked ~%.1f MB)",
			trimmed, s.maxMemoryMB, s.trackedMemoryMB())
	}
	// The distance index is built lazily on the first
	// /api/analytics/distance request, as in legacy Load() (#1011). Built
	// here it held s.mu for the whole build and did not mark the index
	// built for the lazy gate, so that first request built it again (#558).
	if s.hotStartupHours > 0 {
		// The background fill continues below the hot cutoff and must not
		// select rows already loaded; the cap's gap is reported through
		// analyticsHistory.capEdge instead (#1365).
		s.oldestLoaded = hotCutoffStr
	} else if len(s.packets) > 0 {
		s.oldestLoaded = s.packets[0].FirstSeen
		// #1365: a capped window holds every eligible row from just after
		// capEdge. A loaded row older than that (out-of-order ids) is no
		// proof of the rows between, so older queries go to SQL.
		if capped && !capEdge.IsZero() {
			if after := capEdge.Truncate(time.Second).Add(time.Second).Format(time.RFC3339); after > s.oldestLoaded {
				s.oldestLoaded = after
			}
		}
	}
	if capped {
		s.analyticsHistory.capEdge = capEdge
	}
	s.analyticsHistory.failed = s.analyticsHistory.failed || totalInDB < 0 || (s.maxMemoryMB <= 0 && totalLoaded < totalInDB)
	s.finishNodeAnalyticsLoadLocked(s.analyticsHistory.loadCutoff, capped, s.hotStartupHours > 0)
	s.loaded = true
	s.mu.Unlock()

	// #1009 / PR #1596: flip the subpath + pathHop ready flags now that
	// the chunk loader has built both indexes synchronously above.
	// Without this, WaitIndexesReady (used by
	// StartRepeaterEnrichmentRecomputer at boot) blocks for up to
	// repeaterEnrichmentPrewarmWait (60s), delaying HTTP listener bind
	// past CI's 30s /api/healthz deadline.
	s.markIndexesReadySync()

	elapsed := time.Since(t0)
	log.Printf("[store] LoadChunked: %d transmissions (%d observations) across %d chunk(s) in %v (chunkSize=%d, DB total=%d)",
		totalLoaded, s.totalObs, chunkIdx, elapsed, chunkSize, totalInDB)
	if coldLoadAmbiguousHopsSkipped > 0 {
		log.Printf("[store] LoadChunked: skipped %d ambiguous-prefix relay hops (unique_prefix gate, PR #1643 R1)",
			coldLoadAmbiguousHopsSkipped)
	}
	s.loadMultibyteCapFromDB()
	// Mark complete on the success path only — see the function-level
	// defer above for why this is NOT in a deferred call. Probes that
	// read LoadComplete()==true after a failed load would otherwise
	// see ready=true for a half-loaded store.
	s.loadComplete.Store(true)
	return nil
}

// scanAndMergeChunk consumes one chunk's rows under s.mu.Lock and
// returns the number of distinct transmissions seen + the max
// transmission id (cursor for the next chunk).
func (s *PacketStore) scanAndMergeChunk(rows *sql.Rows, relayPM *prefixMap, coldLoadAmbiguousHopsSkipped *int) (int, int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	hopsSeen := make(map[string]bool)
	seenTxIDs := make(map[int]bool)
	var maxID int64
	var propNew []*StoreTx // #1111 M1: classified once the chunk is read

	// Reuse scan storage for this cursor only. Scan overwrites every target,
	// including NULLs; retained values are copied by the null* helpers below.
	var txID int
	var rawHex, hash, firstSeen, decodedJSON sql.NullString
	var routeType, payloadType, payloadVersion sql.NullInt64
	var obsID sql.NullInt64
	var observerID, observerName, observerIATA, direction, pathJSON, obsTimestamp sql.NullString
	var snr, rssi sql.NullFloat64
	var score lora.StoredScore // #1742: a bad score is no score, never a lost row
	var obsRawHex sql.NullString
	var resolvedPathStr sql.NullString
	var scopeName sql.NullString
	var routeMask sql.NullInt64

	scanArgs := []interface{}{&txID, &rawHex, &hash, &firstSeen, &routeType, &payloadType,
		&payloadVersion, &decodedJSON,
		&obsID, &observerID, &observerName, &observerIATA, &direction,
		&snr, &rssi, &score, &pathJSON, &obsTimestamp}
	if s.db.hasObsRawHex() {
		scanArgs = append(scanArgs, &obsRawHex)
	}
	if s.db.hasResolvedPath() {
		scanArgs = append(scanArgs, &resolvedPathStr)
	}
	if s.db.hasScopeName() {
		scanArgs = append(scanArgs, &scopeName)
	}
	if s.db.hasRouteMask() {
		scanArgs = append(scanArgs, &routeMask)
	}

	for rows.Next() {
		if err := rows.Scan(scanArgs...); err != nil {
			log.Printf("[store] LoadChunked scan error: %v", err)
			s.analyticsHistory.failed = true
			continue
		}
		if s.loadScannedRowHook != nil {
			hook := s.loadScannedRowHook
			s.loadScannedRowHook = nil
			hook()
		}

		if int64(txID) > maxID {
			maxID = int64(txID)
		}
		seenTxIDs[txID] = true

		hashStr := nullStrVal(hash)
		tx := s.byHash[hashStr]
		if tx == nil {
			tx = &StoreTx{
				ID:          txID,
				RawHex:      nullStrVal(rawHex),
				Hash:        hashStr,
				FirstSeen:   nullStrVal(firstSeen),
				LatestSeen:  latestSeenForm(nullStrVal(firstSeen)),
				RouteType:   nullIntPtr(routeType),
				PayloadType: nullIntPtr(payloadType),
				DecodedJSON: nullStrVal(decodedJSON),
				ScopeName:   nullStrVal(scopeName),
			}
			s.byHash[hashStr] = tx
			s.mergeRouteMaskOrQueue(tx, routeMask)
			s.packets = append(s.packets, tx)
			s.byTxID[txID] = tx
			s.hiddenCoverGen++            // #1023
			propNew = append(propNew, tx) // #1111 M1
			if txID > s.maxTxID {
				s.maxTxID = txID
			}
			s.indexByNode(tx)
			if tx.PayloadType != nil {
				pt := *tx.PayloadType
				s.byPayloadType[pt] = append(s.byPayloadType[pt], tx)
			}
			s.trackAdvertPubkey(tx)
			s.trackedBytes += rechargeTx(tx)
		}

		if obsID.Valid {
			oid := int(obsID.Int64)
			// #489: one canonical copy of each observer ID, name, IATA code
			// and direction, as in Load. The chunk merge holds s.mu, but the
			// pool is uncontended here: a chunk brings at most a handful of
			// values the pool does not already hold.
			om := s.obsStrPool.internObs(nullStrVal(observerID), nullStrVal(observerName),
				nullStrVal(observerIATA), nullStrVal(direction))
			obsIDStr := om.observerID
			obsPJ := nullStrVal(pathJSON)

			dup, knownObserver := tx.lookupObservation(obsIDStr, obsPJ)
			if dup {
				// The poller may have loaded this row first (byObsID);
				// any other is a row the database keeps (#2114).
				if _, loaded := s.byObsID[oid]; !loaded {
					s.noteReachDropped(oid, nullStrVal(obsTimestamp), obsPJ, 0)
				}
				continue
			}

			obs := &StoreObs{
				ID:             oid,
				TransmissionID: txID,
				ObserverID:     om.observerID,
				ObserverName:   om.observerName,
				ObserverIATA:   om.observerIATA,
				Direction:      om.direction,
				sharedStrs:     om.shared,
				SNR:            obsSNR(snr, rssi, direction.String),
				RSSI:           obsRSSI(rssi, direction.String),
				Score:          score.Ptr(),
				PathJSON:       obsPJ,
				// obs.RawHex deliberately NOT stored: it duplicates the parent
				// tx.RawHex (same content hash ⇒ same frame) and enrichObs falls
				// back to tx.RawHex when obs.RawHex == "". obsRawHex is still
				// scanned to keep scanArgs aligned with the o.raw_hex column,
				// and its header route feeds wireRoute (#76).
				Timestamp: normalizeTimestamp(nullStrVal(obsTimestamp)),
				wireRoute: wireRouteFromRawHex(obsRawHex.String),
				advertEv:  advertEvidenceFromRawHex(obsRawHex.String),
			}

			// Same relay-hop indexing as Load and live ingest (see
			// indexObservationRelayHops). relayPM is passed in from
			// LoadChunked (fetched before any chunk cursor opened).
			s.indexObservationRelayHops(tx, decodePersistedRelayPath(nullStrVal(resolvedPathStr)), obsPJ, obsIDStr, relayPM, hopsSeen, coldLoadAmbiguousHopsSkipped)

			tx.mergeObservedPathHashSize(obsPJ)
			s.trackedBytes += tx.addObservation(obs, knownObserver)
			s.exitHint.observe(tx, len(tx.Observations)-1) // #1282
			s.analyticsHistory.observedFrom = earlierNodeAnalyticsEvidence(s.analyticsHistory.observedFrom, obs.Timestamp)
			tx.raiseLatestSeen(obs.Timestamp)

			s.byObsID[oid] = obs
			if oid > s.maxObsID {
				s.maxObsID = oid
			}
			if obsIDStr != "" {
				s.addByObserver(obsIDStr, obs)
			}
			s.totalObs++
			s.trackedBytes += estimateStoreObsBytes(obs)
		}
	}
	if len(propNew) > 0 {
		nodes, pm := s.cachedNodesAndPM()
		s.propIngestTxsLocked(pm.propNodes(nodes), propNew)
	}
	if err := rows.Err(); err != nil {
		return len(seenTxIDs), maxID, err
	}
	return len(seenTxIDs), maxID, nil
}

// loadStatusMiddleware sets X-CoreScope-Load-Status on every response.
// While LoadChunked is in flight the header reports
// "loading; progress=<rows>"; after completion it reports "ready".
// The header is set BEFORE calling the next handler so probes can
// observe it on any response (including streaming bodies).
func loadStatusMiddleware(s *PacketStore, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s != nil && s.LoadComplete() {
			w.Header().Set("X-CoreScope-Load-Status", "ready")
		} else if s != nil {
			w.Header().Set("X-CoreScope-Load-Status",
				fmt.Sprintf("loading; progress=%d", s.LoadProgress()))
		} else {
			w.Header().Set("X-CoreScope-Load-Status", "loading")
		}
		next.ServeHTTP(w, r)
	})
}

// --- runtime state stitched into PacketStore via store_chunked.go ---

// Forward declarations of the new PacketStore fields used above. The
// actual struct fields live in store.go; placing them here as a
// reminder keeps the chunked-load surface easy to audit.
var _ = sync.Once{}
var _ atomic.Bool

// minCapPackets is the fewest transmissions a memory-capped cold load admits,
// however small packetStore.maxMemoryMB is or however many observations the
// newest of them carry.
const minCapPackets = 1000

// capWindowRowHook, when set by a test, sees each row the cap window query
// reads (1-based count); a non-nil error aborts the window as a failed query.
var capWindowRowHook func(rowsRead int64) error

// capWindow is the newest-first run of transmissions a memory-capped cold
// load admits (#1365).
type capWindow struct {
	startID  int64 // oldest admitted id
	maxID    int64 // newest admitted id
	txs      int64 // transmissions admitted
	obs      int64 // their observation rows
	estBytes int64 // their estimated store bytes
	// bound is false when every eligible row was admitted: the walk then
	// needs no lower id bound.
	bound bool
}

// memoryCapWindow walks the transmissions matching conds newest-first (by
// id) with each one's observation-row count, and admits them while their
// estimated store bytes fit budgetBytes. It admits at most maxPackets rows,
// and at least minCapPackets when that many match. A row that does not fit
// ends the window, so the window is contiguous: a single transmission with an
// unusually large fan-out is not skipped over.
//
// Observation rows are counted before the store's (observer, path) dedup, so
// the count is an upper bound and the estimate errs on the low-admission side.
//
// One streamed query, closed at the first row that does not fit, holding only
// counters. It reads transmission ids off the primary key and observation
// counts off idx_observations_transmission_id, never an observation row. The
// LEFT JOIN rather than a correlated COUNT lets SQLite build a transient index
// where that index is missing (some test fixtures).
func (s *PacketStore) memoryCapWindow(conds []string, maxPackets, budgetBytes int64) (capWindow, error) {
	txBytes := estimateStoreTxBytesTypical(0)
	obsBytes := estimateStoreTxBytesTypical(1) - txBytes

	q := "SELECT t.id, COUNT(o.transmission_id) FROM (SELECT t2.id FROM transmissions t2"
	if len(conds) > 0 {
		q += " WHERE " + strings.Join(conds, " AND ")
	}
	q += fmt.Sprintf(` ORDER BY t2.id DESC LIMIT %d) AS t
		LEFT JOIN observations o ON o.transmission_id = t.id
		GROUP BY t.id ORDER BY t.id DESC`, maxPackets)
	rows, err := s.db.conn.Query(q)
	if err != nil {
		return capWindow{}, err
	}
	defer rows.Close()

	var w capWindow
	var read int64
	for rows.Next() {
		var id, nObs int64
		if err := rows.Scan(&id, &nObs); err != nil {
			return capWindow{}, err
		}
		read++
		if capWindowRowHook != nil {
			if err := capWindowRowHook(read); err != nil {
				return capWindow{}, err
			}
		}
		cost := txBytes + nObs*obsBytes
		if w.txs >= minCapPackets && w.estBytes+cost > budgetBytes {
			w.bound = true
			return w, nil
		}
		if w.txs == 0 {
			w.maxID = id
		}
		w.startID = id
		w.txs++
		w.obs += nObs
		w.estBytes += cost
	}
	if err := rows.Err(); err != nil {
		return capWindow{}, err
	}
	// maxPackets rows fit: bound the walk there. Fewer means the eligible
	// rows ran out first and every one of them is admitted.
	w.bound = w.txs >= maxPackets
	return w, nil
}

// trimLoadToBudgetLocked evicts the oldest loaded transmissions (by
// FirstSeen, as the eviction ticker does) until the tracked bytes fit
// packetStore.maxMemoryMB, but never below minCapPackets. The cap window is
// sized by estimate, so this enforces the store's own byte accounting on what
// was actually loaded; coverage moves past the evicted rows through the
// shared eviction path. Unlike the ticker it stops at the budget, not at its
// 85% low watermark. Caller holds s.mu (Lock). Returns the number evicted.
func (s *PacketStore) trimLoadToBudgetLocked() int {
	if s.maxMemoryMB <= 0 {
		return 0
	}
	budget := int64(s.maxMemoryMB) * 1048576
	over := s.accountedBytes() - budget
	n := 0
	for over > 0 && n < len(s.packets)-minCapPackets {
		over -= s.evictionBytesLocked(s.packets[n])
		n++
	}
	return s.evictHeadLocked(n)
}

// capWindowEdge returns the newest first_seen among the eligible rows the
// window left out (conds without the id bounds, id < startID), and whether
// any row was left out. Every eligible row with a later first_seen has id >=
// startID and is loaded, so the window is complete after this instant. It is
// the MAX, not the first_seen of the row just below startID: ids are not
// monotonic with first_seen (out-of-order ingest). MAX compares the stored
// strings, which order correctly for the canonical RFC3339 UTC form the
// ingestor writes. When the query fails or the value does not parse, rows
// count as left out with a zero edge, which keeps the capped coverage at
// "from now" (conservative). Called without s.mu.
func (s *PacketStore) capWindowEdge(conds []string, startID int64) (time.Time, bool) {
	all := append(append([]string{}, conds...), fmt.Sprintf("t2.id < %d", startID))
	var fs sql.NullString
	if err := s.db.conn.QueryRow("SELECT MAX(t2.first_seen) FROM transmissions t2 WHERE " + strings.Join(all, " AND ")).Scan(&fs); err != nil {
		log.Printf("[store] LoadChunked: memory cap edge unknown: %v", err)
		return time.Time{}, true
	}
	if !fs.Valid {
		return time.Time{}, false
	}
	at, ok := parseNodeAnalyticsTime(fs.String)
	if !ok {
		return time.Time{}, true
	}
	return at, true
}
