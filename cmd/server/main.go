package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	_ "net/http/pprof"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/pprofbind"
)

// Set via -ldflags at build time
var Version string
var Commit string
var BuildTime string

func resolveCommit() string {
	if Commit != "" {
		return Commit
	}
	// Try .git-commit file (baked by Docker / CI)
	if data, err := os.ReadFile(".git-commit"); err == nil {
		if c := strings.TrimSpace(string(data)); c != "" && c != "unknown" {
			return c
		}
	}
	// Try git rev-parse at runtime
	if out, err := exec.Command("git", "rev-parse", "--short", "HEAD").Output(); err == nil {
		return strings.TrimSpace(string(out))
	}
	return "unknown"
}

func resolveVersion() string {
	if Version != "" {
		return Version
	}
	return "unknown"
}

func resolveBuildTime() string {
	if BuildTime != "" {
		return BuildTime
	}
	return "unknown"
}

// Graceful-shutdown bounds (#577). shutdownDrainTimeout caps the HTTP drain;
// shutdownTimeout caps the whole sequence main waits for after the listener
// closes. It stays below the compose files' 30 s stop_grace_period, so the
// server reports a hung shutdown itself before the runtime's SIGKILL.
// Variables so the process tests can shorten them.
var (
	shutdownDrainTimeout = 15 * time.Second
	shutdownTimeout      = 25 * time.Second
)

// startLastKnownThenAnalytics loads the #807/#848 last-known-advert
// snapshot, then starts the analytics recomputers, in that order (#1852):
// their synchronous first pass builds the first hash-sizes snapshot, which
// takes a node's width from that snapshot when the store has none. Started
// the other way round, Hash Sizes' default view missed those nodes for up
// to one recompute interval after a restart. Both still run at start-up,
// as before; only the order changed.
func startLastKnownThenAnalytics(store *PacketStore, cfg *Config) (stopLastKnown, stopAnalytics func()) {
	stopLastKnown = store.StartLastKnownAdvertRecomputer(lastKnownAdvertRefreshInterval)
	stopAnalytics = store.StartAnalyticsRecomputers(
		cfg.AnalyticsDefaultRecomputeInterval(),
		cfg.AnalyticsRecomputeIntervals(),
	)
	return stopLastKnown, stopAnalytics
}

// listenHTTP opens the HTTP listener. A variable so the server-process tests
// can let the server pick and report its own port (#1254).
var listenHTTP = net.Listen

func main() {
	// pprof profiling — off by default; the bind address, and the port that
	// must stay distinct from the ingestor's, are resolved in one place so
	// an operator can narrow the listener without editing code (#372).
	if pp := pprofbind.Server.Resolve(os.Getenv); pp.Enabled {
		go func() {
			log.Printf("[pprof] profiling UI at %s (listening on %s)", pp.URL, pp.Addr)
			if err := http.ListenAndServe(pp.Addr, nil); err != nil {
				log.Printf("[pprof] failed to start: %v (non-fatal)", err)
			}
		}()
	} else if pp.Reason != "" {
		log.Printf("[pprof] %s", pp.Reason)
	}

	var (
		configDir     string
		port          int
		dbPath        string
		publicDir     string
		consoleDir    string
		pollMs        int
		wsHistoryFile string
		regionDryRun  bool
	)

	flag.StringVar(&configDir, "config-dir", ".", "Directory containing config.json")
	flag.IntVar(&port, "port", 0, "HTTP port (overrides config)")
	flag.StringVar(&dbPath, "db", "", "SQLite database path (overrides config/env)")
	flag.StringVar(&publicDir, "public", "public", "Directory to serve static files from")
	flag.StringVar(&consoleDir, "console", "", "Directory of the admin console's files (gateway.adminConsole; default: admin-console beside -public)")
	flag.IntVar(&pollMs, "poll-ms", 1000, "SQLite poll interval for WebSocket broadcast (ms)")
	flag.StringVar(&wsHistoryFile, "ws-history-file", "", "WebSocket history file (default: beside packet database; off disables persistence)")
	flag.BoolVar(&regionDryRun, "region-placement-dryrun", false, "Print the read-only #488 region placement report for -db and the regionPlacement config, then exit")
	flag.Parse()

	// Load config
	cfg, err := LoadConfig(configDir)
	if err != nil {
		// #1527: a config.json that exists but cannot be used stops the
		// start; only a missing file means the built-in defaults.
		log.Fatalf("[config] fatal: %v", err)
	}

	// CLI flags override config
	if port > 0 {
		cfg.Port = port
	}
	if cfg.Port == 0 {
		cfg.Port = 3000
	}
	if dbPath != "" {
		cfg.DBPath = dbPath
	}
	if cfg.APIKey == "" {
		log.Printf("[security] WARNING: no apiKey configured — write endpoints are BLOCKED (set apiKey in config.json to enable them)")
	} else if IsWeakAPIKey(cfg.APIKey) {
		log.Printf("[security] WARNING: API key is weak or a known default — write endpoints are vulnerable")
	}

	// Apply Go runtime soft memory limit (#836, #1010).
	// Precedence: GOMEMLIMIT env > runtime.maxMemoryMB > derived from packetStore.maxMemoryMB.
	{
		_, envSet := os.LookupEnv("GOMEMLIMIT")
		runtimeMaxMB := 0
		if cfg.Runtime != nil {
			runtimeMaxMB = cfg.Runtime.MaxMemoryMB
		}
		maxMB := 0
		if cfg.PacketStore != nil {
			maxMB = cfg.PacketStore.MaxMemoryMB
		}
		// runtime.maxMemoryMB (explicit) wins over packetStore-derived (implicit).
		effectiveMB := maxMB
		usedRuntimeCfg := false
		if !envSet && runtimeMaxMB > 0 {
			effectiveMB = runtimeMaxMB
			usedRuntimeCfg = true
		}
		limit, source := applyMemoryLimit(effectiveMB, envSet)
		switch source {
		case "env":
			log.Printf("[memlimit] using GOMEMLIMIT from environment (%s)", os.Getenv("GOMEMLIMIT"))
		case "derived":
			if usedRuntimeCfg {
				log.Printf("[memlimit] runtime.maxMemoryMB=%d → %d MiB (1.5x headroom)", runtimeMaxMB, limit/(1024*1024))
			} else {
				log.Printf("[memlimit] derived from packetStore.maxMemoryMB=%d → %d MiB (1.5x headroom)", maxMB, limit/(1024*1024))
			}
		default:
			log.Printf("[memlimit] unset → default (no soft memory limit; recommend setting GOMEMLIMIT or runtime.maxMemoryMB to ≥1.5× working set to avoid OOM-kill)")
		}
		warnIfMemlimitUnderprovisioned(limit)
	}

	// Resolve DB path
	resolvedDB := cfg.ResolveDBPath(configDir)
	if regionDryRun {
		if err := runRegionPlacementDryRun(resolvedDB, cfg.RegionPlacementSettings(), os.Stdout); err != nil {
			log.Fatalf("[region-placement] dry-run: %v", err)
		}
		return
	}
	cfg.logf("[config] port=%d db=%s public=%s", cfg.Port, resolvedDB, publicDir)
	log.Print(cfg.observerPlacementLogLine())
	if len(cfg.NodeBlacklist) > 0 {
		log.Printf("[config] nodeBlacklist: %d node(s) will be hidden from API", len(cfg.NodeBlacklist))
		for _, pk := range cfg.NodeBlacklist {
			if trimmed := strings.ToLower(strings.TrimSpace(pk)); trimmed != "" {
				cfg.logf("[config]   blacklisted: %s", trimmed)
			}
		}
	}

	// Open database
	database, err := OpenDB(resolvedDB)
	if err != nil {
		log.Fatalf("[db] failed to open %s: %v", resolvedDB, err)
	}
	database.regionPlacement = cfg.RegionPlacementSettings()
	if cfg.ChannelPicturesEnabled() {
		database.channelPictures = newChannelPictureIndex() // #1986
	}
	if database.regionPlacement.Mode != regionModeHeard {
		log.Printf("[config] regionPlacement: mode=%s maxHops=%d lifetime=%v persistSpan=%v",
			database.regionPlacement.Mode, database.regionPlacement.Params.MaxHops,
			database.regionPlacement.Params.Lifetime, database.regionPlacement.Params.PersistSpan)
	}
	var dbCloseOnce sync.Once
	dbClose := func() error {
		var err error
		dbCloseOnce.Do(func() { err = database.Close() })
		return err
	}
	defer dbClose()

	// Verify DB has expected tables
	var tableName string
	err = database.conn.QueryRow("SELECT name FROM sqlite_master WHERE type='table' AND name='transmissions'").Scan(&tableName)
	if err == sql.ErrNoRows {
		log.Fatalf("[db] table 'transmissions' not found — is this a CoreScope database?")
	}

	stats, err := database.GetStats()
	if err != nil {
		log.Printf("[db] warning: could not read stats: %v", err)
	} else {
		log.Printf("[db] transmissions=%d observations=%d nodes=%d observers=%d",
			stats.TotalTransmissions, stats.TotalObservations, stats.TotalNodes, stats.TotalObservers)
	}

	// auto_vacuum is checked + migrated by the ingestor (#1283). The
	// server is read-only and must not race the writer for the lock.

	// Assert all schema migrations the ingestor owns have already run
	// (#1287). The server NEVER migrates — it only reads. If a required
	// column/index/table is missing, the operator must restart the
	// ingestor (which owns dbschema.Apply) before this server can start.
	// #89 / PR #93: the ingestor creates this PR's migration while both
	// processes start, so the server waits for it in-process (bounded,
	// see schema_wait.go) instead of exiting until supervisord gives up.
	// SIGINT/SIGTERM cancel the wait; the regular shutdown handler below is
	// registered only after it, so nothing is registered twice.
	schemaCtx, stopSchemaSignals := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	_, err = waitForDBSchema(schemaCtx, database, defaultSchemaWaitPolicy, realClock{}, log.Printf)
	stopSchemaSignals()
	if errors.Is(err, context.Canceled) {
		log.Printf("[db] shutdown requested while waiting for the ingestor's schema; exiting")
		return
	}
	if err != nil {
		log.Fatalf("[db] schema not ready (ingestor must run migrations first): %v", err)
	}
	defer database.startScopeSupport(cfg.Retention)()

	// In-memory packet store
	store := NewPacketStore(database, cfg.PacketStore, cfg.CacheTTL)
	store.config = cfg
	store.exitHint = newTrafficCounter(cfg) // #1282 and #1335 share one ring
	// #1645: nil (no goroutine, no queue) unless automaticSenders.enabled.
	// The worker waits for the whole startup load and the in-memory hash
	// migration that follows it (below), then rebuilds from the store.
	store.autoSenders = newAutomaticSenders(cfg)
	store.startAutomaticSenders()
	// #740 M2: build the DAGI membership once at startup; node snapshot
	// rebuilds keep it current. In the background: it reads the nodes
	// table, not the packets the startup load below is reading.
	go store.warmDagi()

	// Load the persisted neighbor graph BEFORE the packet load so the
	// chunked loader can resolve relay-hop pubkeys from path_json. Since
	// #1287 the ingestor persists relay data only as aggregate
	// neighbor_edges — observations.resolved_path is never written — so
	// without an available graph at load time a relay node's analytics
	// history would rebuild only from post-restart live traffic (the
	// "timeline empty after every restart" bug). neighbor_edges is small,
	// so this adds negligible latency before the HTTP listener binds. The
	// fresh-DB branch (no snapshot) still builds in-memory AFTER the load
	// below, because BuildFromStore needs the loaded packets.
	neighborEdgesPersisted := neighborEdgesTableExists(database.conn)
	if neighborEdgesPersisted {
		store.graph.Store(loadNeighborEdgesFromDB(database.conn))
		log.Printf("[neighbor] loaded persisted neighbor graph")
	}

	// #1258: the propagation index's history walk. It takes the observations
	// in the DB now, so it must start before the load below (which then
	// classifies only newer ones), and walks them once that load is done.
	stopPropHistory := store.StartPropagationHistory()
	defer stopPropHistory()

	// #1009: chunked Load with early HTTP readiness. RunStartupLoad runs
	// asynchronously and signals FirstChunkReady after the first chunk
	// is merged so the HTTP listener can bind without waiting for the
	// full multi-minute scan to finish. loadStatusMiddleware (wired
	// below) advertises loading|ready via X-CoreScope-Load-Status.
	//
	// #1809: the background fill loader (loadBackgroundChunks) used to
	// be spawned here at FirstChunkReady, but at that point LoadChunked
	// has not yet set s.oldestLoaded → bg loader read "" and bailed →
	// coverage gate trips. RunStartupLoad now gates the bg loader on
	// LoadChunked completion, preserving FirstChunkReady's parallelism
	// for the HTTP listener bind.
	chunkSize := cfg.DBLoadChunkSize()
	// loadErrCh is buffered(1) and is the SOLE consumer slot for the
	// RunStartupLoad goroutine's terminal error. We have exactly ONE
	// reader path below: either the select consumes the error (fast
	// empty-DB path) OR we hand it off to a single late-reader goroutine
	// (slow path: bg loader still running after FirstChunkReady fired).
	// The pre-#1811 code spawned a late-reader unconditionally, which
	// leaked a goroutine forever after the select had already drained
	// the channel. See PR #1811 adv #1.
	loadErrCh := make(chan error, 1)
	go func() {
		loadErrCh <- store.RunStartupLoad(chunkSize)
	}()
	firstChunkPath := false
	select {
	case <-store.FirstChunkReady():
		firstChunkPath = true
		log.Printf("[store] first chunk ready (chunkSize=%d) — HTTP listener may bind", chunkSize)
	case err := <-loadErrCh:
		if err != nil {
			log.Fatalf("[store] RunStartupLoad failed before first chunk: %v", err)
		}
		log.Printf("[store] RunStartupLoad completed before first-chunk signal (empty DB?)")
	}
	if store.hotStartupHours > 0 {
		log.Printf("[store] hot-startup window configured: hotStartupHours=%gh, retentionHours=%gh (background fill loader runs after LoadChunked succeeds — see RunStartupLoad)",
			store.hotStartupHours, store.retentionHours)
	} else {
		log.Printf("[store] hot-startup disabled (hotStartupHours=0) — no background fill loader will run")
	}
	if firstChunkPath {
		// Only spawn the late-reader if the select did NOT already drain
		// loadErrCh. Otherwise this goroutine would block forever on an
		// empty channel (goroutine leak — adv #1).
		go func() {
			if err := <-loadErrCh; err != nil {
				log.Printf("[store] RunStartupLoad background error: %v", err)
			}
		}()
	}

	// Neighbor graph: the persisted snapshot (if present) was already
	// loaded above, before the packet load. Per #1287 schema migrations
	// all live in the ingestor; the server only reads the snapshot and
	// then refreshes it via the recompNeighborGraph slot every 60s.
	dbPath = database.path

	// WaitGroup for background init steps that gate /api/healthz readiness.
	var initWg sync.WaitGroup

	if !neighborEdgesPersisted {
		// No persisted snapshot yet (e.g. fresh DB before the ingestor
		// has run its first edge-build cycle). Build an in-memory graph
		// from the packets we already have so reads aren't empty. We
		// do NOT persist — the ingestor owns neighbor_edges writes per
		// #1287; the recompNeighborGraph recomputer will pick up the
		// real snapshot as soon as the ingestor populates it.
		log.Printf("[neighbor] no persisted edges found, will build in-memory in background...")
		store.graph.Store(NewNeighborGraph())
		initWg.Add(1)
		go func() {
			defer initWg.Done()
			installStoreGraph(store) // partial when the load is not done (#1855)
		}()
	}

	// Initial pickBestObservation runs in background — doesn't need to block HTTP.
	// API serves best-effort data until this completes (~10s for 100K txs).
	// Processes in chunks of 5000, releasing the lock between chunks so API
	// handlers remain responsive.
	initWg.Add(1)
	go func() {
		defer initWg.Done()
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[store] pickBestObservation panic recovered: %v", r)
			}
		}()
		const chunkSize = 5000
		store.mu.RLock()
		totalPackets := len(store.packets)
		store.mu.RUnlock()

		for i := 0; i < totalPackets; i += chunkSize {
			end := i + chunkSize
			if end > totalPackets {
				end = totalPackets
			}
			store.mu.Lock()
			for j := i; j < end && j < len(store.packets); j++ {
				pickBestObservation(store.packets[j])
				store.trackedBytes += rechargeTx(store.packets[j])
			}
			store.mu.Unlock()
			if end < totalPackets {
				time.Sleep(10 * time.Millisecond) // yield to API handlers
			}
		}
		log.Printf("[store] initial pickBestObservation complete (%d transmissions)", totalPackets)
	}()

	// Mark server ready once all background init completes.
	go func() {
		initWg.Wait()
		readiness.Store(1)
		log.Printf("[server] readiness: ready=true (background init complete)")
	}()

	// WebSocket hub
	hub := NewHub()
	hub.SetAllowedOrigins(cfg.CORSAllowedOrigins)
	hub.ConfigureLimits(cfg.WSMaxClients(), cfg.WSMaxConnsPerIP(), cfg.WSUpgradesPerMinPerIP(),
		cfg.WSTrustedProxies(), cfg.WSDeny()) // #1794, #369
	hub.upgrader.EnableCompression = cfg.WSCompressionEnabled()
	if err := hub.history.enablePersistence(wsHistoryPersistencePath(wsHistoryFile, database.path), database.path, time.Now().UTC()); err != nil {
		log.Printf("[ws-history] persistence unavailable; RAM-only history: %v", err)
	}
	stopWSHistory := hub.StartHistorySampler(wsHistoryInterval)
	defer stopWSHistory()

	// HTTP server
	srv := NewServer(database, cfg, hub)
	srv.configDir = configDir
	srv.store = store
	router := newHTTPRouter(srv, hub, publicDir)

	// Start SQLite poller for WebSocket broadcast
	poller := NewPoller(database, hub, time.Duration(pollMs)*time.Millisecond)
	poller.store = store
	poller.cfg = cfg
	go poller.Start()

	// Gateway downlink results: only while the gateway is on.
	if srv.gatewaySvc().enabled {
		stopGatewayResults := srv.startGatewayResults(time.Second)
		defer stopGatewayResults()
	}
	// The automatic switch of telemetry routes: only while
	// background telemetry is on.
	if srv.gatewayTelemetrySvc().enabled {
		stopTelemetrySwitch := srv.startTelemetrySwitch(telemetrySwitchEvery, srv.loadSettled)
		defer stopTelemetrySwitch()
	}

	// Start periodic eviction
	stopEviction := store.StartEvictionTicker()
	defer stopEviction()

	// #618: build the per-IATA region index for /api/nodes?region= in the
	// background and keep it refreshed, so no request pays the full history
	// scan. It reads SQLite only, never the PacketStore or its lock.
	stopRegionIndex := database.StartRegionIndexWarmer()
	defer stopRegionIndex()

	// #807/#848: last known advert facts per node (hash size, newest own
	// ADVERT), read from SQLite (one indexed statement) so a node keeps its
	// hash_size and health lastAdvert after its last advert leaves the
	// packet-store window and right after a restart. Synchronous prewarm,
	// then a background refresh.
	//
	// Steady-state analytics recomputers (issue #1240). Replaces the
	// on-request compute-then-cache pattern for the default (region="",
	// zero-window) analytics queries with a background refresh loop so
	// reads always hit cache in <1ms. Started after the last-known
	// snapshot, so their first hash-sizes pass already has it (#1852).
	stopLastKnownAdverts, stopAnalyticsRecomp := startLastKnownThenAnalytics(store, cfg)
	defer stopLastKnownAdverts()
	defer stopAnalyticsRecomp()
	log.Printf("[analytics-recompute] background recompute enabled (default=%s, pauseWhenIdle=%v)", cfg.AnalyticsDefaultRecomputeInterval(), cfg.AnalyticsPauseWhenIdle())

	// #2113: /api/analytics/hop-depth's background pass reads SQLite only.
	// Started once the startup load is done, so its first 7-day read does
	// not compete with the load; a request before that starts it itself.
	go func() {
		<-store.StartupLoadDone()
		srv.startHopDepthRecomputer()
	}()
	defer srv.stopHopDepthRecomputer()

	// #1481 P0-1: background recomputer for the default-shape
	// /api/analytics/neighbor-graph response (5 min cadence). Reads
	// hit an atomic pointer; the rebuild path no longer runs on the
	// request goroutine for the common filter shape.
	stopNeighborGraphCache := make(chan struct{})
	ngInterval := neighborGraphCacheInterval
	if cfg.NeighborGraph != nil && cfg.NeighborGraph.CacheRecomputeIntervalSeconds > 0 {
		ngInterval = time.Duration(cfg.NeighborGraph.CacheRecomputeIntervalSeconds) * time.Second
	}
	srv.startNeighborGraphRecomputer(ngInterval, stopNeighborGraphCache)
	defer close(stopNeighborGraphCache)
	log.Printf("[neighbor-graph-cache] background recompute enabled (interval=%s)", ngInterval)

	// #1036 M3: traffic across DAGI area borders, one walk every 15 min
	// (no loop at all with DAGI off).
	stopAreaTraffic := make(chan struct{})
	if srv.startAreaTrafficRecomputer(areaTrafficInterval, stopAreaTraffic) {
		log.Printf("[dagi-traffic] background walk enabled (interval=%s)", areaTrafficInterval)
	}
	defer close(stopAreaTraffic)

	// #1817: the Firewall badge's pass, once an hour (no loop with DAGI,
	// the badges or nodeBadges.firewall off).
	stopFirewall := make(chan struct{})
	if srv.startFirewallRecomputer(firewallInterval, stopFirewall) {
		log.Printf("[firewall] background pass enabled (interval=%s)", firewallInterval)
	}
	defer close(stopFirewall)

	// Known-channels catalogue cache (issue #1323). OPT-IN: an empty
	// cfg.KnownChannelsURL leaves srv.knownChannels nil and starts no
	// background fetch. The /api/known-channels endpoint then serves an
	// empty snapshot. Operators who want the community catalogue must
	// set knownChannelsUrl explicitly in config.json (see
	// config.example.json for the pinned-SHA recommendation).
	if cfg.KnownChannelsURL != "" {
		kcRefresh := DefaultKnownChannelsRefresh
		if cfg.KnownChannelsRefreshMs > 0 {
			kcRefresh = time.Duration(cfg.KnownChannelsRefreshMs) * time.Millisecond
		}
		srv.knownChannels = newKnownChannelsCache(cfg.KnownChannelsURL, kcRefresh)
		kcCtx, stopKnownChannels := context.WithCancel(context.Background())
		srv.knownChannels.run(kcCtx)
		defer stopKnownChannels()
		cfg.logf("[known-channels] background fetch enabled (url=%s, refresh=%s)", cfg.KnownChannelsURL, kcRefresh)
	} else {
		log.Printf("[known-channels] disabled (knownChannelsUrl unset in config)")
	}

	// Channel suggestions from meshguide.dk's chat list (#1326 M3). OPT-IN:
	// an empty meshguideChatsPath reads no file and starts nothing. The
	// file is the operator's nightly copy; this server fetches nothing.
	mgCtx, stopMeshguide := context.WithCancel(context.Background())
	defer stopMeshguide()
	if srv.meshguide = startMeshguideChats(mgCtx, cfg, store); srv.meshguide != nil {
		log.Printf("[meshguide] channel suggestions on (file %q, checked every %s)", cfg.MeshguideChatsFile(), meshguideCheckInterval)
	}

	// Steady-state repeater-enrichment recomputer (issue #1262).
	// Prewarms the bulk caches feeding handleNodes so the very first
	// /api/nodes?limit=2000 from live.js's SPA bootstrap hits a
	// populated cache instead of paying a 15.7s on-thread rebuild.
	// Uses the configured RelayActiveHours window and the same
	// default recompute interval as the other analytics caches.
	relayWindowHours := cfg.GetHealthThresholds().RelayActiveHours
	stopRepeaterEnrichRecomp := store.StartRepeaterEnrichmentRecomputer(
		relayWindowHours,
		cfg.AnalyticsDefaultRecomputeInterval(),
	)
	defer stopRepeaterEnrichRecomp()
	log.Printf("[repeater-enrich-recompute] background recompute enabled (window=%.1fh, interval=%s)",
		relayWindowHours, cfg.AnalyticsDefaultRecomputeInterval())

	// Steady-state bridge-centrality recomputer (issue #672 axis 2).
	// Computes betweenness centrality over the in-memory neighbor
	// graph and stores the per-pubkey score map atomically. Read by
	// handleNodes via a single atomic load.
	stopBridgeRecomp := store.StartBridgeScoreRecomputer(
		cfg.AnalyticsDefaultRecomputeInterval(),
	)
	defer stopBridgeRecomp()
	log.Printf("[bridge-recompute] background recompute enabled (interval=%s)",
		cfg.AnalyticsDefaultRecomputeInterval())

	// Steady-state coverage + redundancy recomputer (issue #672 axes 3 & 4).
	// Computes harmonic-reach coverage and articulation-point redundancy over
	// the same neighbor graph as the bridge axis, storing both per-pubkey
	// maps atomically. Read by handleNodes via single atomic loads.
	stopUsefulnessAxesRecomp := store.StartUsefulnessAxesRecomputer(
		cfg.AnalyticsDefaultRecomputeInterval(),
	)
	defer stopUsefulnessAxesRecomp()
	log.Printf("[usefulness-axes-recompute] background recompute enabled (interval=%s)",
		cfg.AnalyticsDefaultRecomputeInterval())

	// Steady-state neighbor-graph snapshot recomputer (issue #1287).
	// Per Option 4: the ingestor owns neighbor_edges; the server
	// READS the snapshot every 60s and atomic-swaps it into s.graph.
	// This is the ONLY path that updates s.graph at steady state.
	stopNeighborRecomp := store.StartNeighborGraphRecomputer(NeighborGraphRecomputerDefaultInterval)
	defer stopNeighborRecomp()
	log.Printf("[neighbor-recompute] snapshot reload enabled (interval=%s)",
		NeighborGraphRecomputerDefaultInterval)

	// #881 moments: off unless config moments.enabled. Its first node tick
	// waits for the store to finish loading and seeds silently.
	stopMoments := srv.startMoments(momentsNodeTickInterval)
	defer stopMoments()

	// Ping-score highscore/leaderboard: the persistent-history engine
	// (fase 4A-4E design, fase 5B-5G production wiring) replaces the old
	// synchronous-at-startup StartPingScoresRecomputer, which on a large
	// database could block the HTTP listener from binding for several
	// minutes (confirmed on stg: ~4.5 minutes at 105k+ transmissions /
	// 1.6M+ observations -- see project memory). StartPingScoreHistoryEngine
	// never blocks: it validates synchronously, then starts exactly one
	// background goroutine and returns immediately, well before any
	// QuickSnapshot or first Cycle has run. The old implementation stays
	// in ping_scores.go, untouched, as tested rollback code -- see its
	// own doc comment -- but must never run at the same time as this one.
	retentionDuration, err := pingScoreHistoryRetentionDuration(cfg)
	if err != nil {
		log.Fatalf("[ping-scores-history] invalid retention.packetDays config: %v", err)
	}
	pingScoreHistoryConfig := defaultPingScoreHistoryEngineConfig()
	pingScoreHistoryConfig.RetentionDuration = retentionDuration
	pingScoreHistoryPath := DefaultPingScoreHistoryPath(resolvedDB)
	stopPingScoreHistory, err := StartPingScoreHistoryEngine(
		srv,
		resolvedDB,
		pingScoreHistoryPath,
		pingScoreHistoryConfig,
		pingScoresRecomputeInterval,
		pingScoreHistoryProductionBackoff(),
	)
	if err != nil {
		log.Fatalf("[ping-scores-history] failed to start: %v", err)
	}
	defer stopPingScoreHistory()
	cfg.logf("[ping-scores-history] worker enabled (interval=%s settleDebounce=%s deepSweepBatchSize=%d retentionDuration=%s historyPath=%s)",
		pingScoresRecomputeInterval, pingScoreHistoryConfig.SettleDebounce, pingScoreHistoryConfig.DeepSweepBatchSize,
		pingScoreHistoryConfig.RetentionDuration, pingScoreHistoryPath)

	// Packet / metrics / observer retention moved to the ingestor in
	// #1283 (writes only belong on the writer process). Neighbor-edge
	// pruning moved to the ingestor in #1287 for the same reason. The
	// server no longer schedules any of these; the ingestor's tickers
	// handle them.
	_ = cfg.IncrementalVacuumPages() // kept reachable for config validation; not used here
	_ = cfg.NeighborMaxAgeDays()     // ditto — owned by ingestor now

	// Every route is registered by now. An /api route added after the
	// API fallback would never be reached (#233).
	if shadowed := apiRoutesShadowedByFallback(router); len(shadowed) > 0 {
		log.Fatalf("[server] /api routes registered after the API fallback are unreachable: %v (register them in RegisterRoutes)", shadowed)
	}

	// #1283: the optional access log. Off by default: no file, no goroutine.
	accessLog, err := startAccessLog(cfg, resolvedDB, router)
	if err != nil {
		log.Fatalf("[access-log] %v", err)
	}
	srv.accessLog = accessLog

	// Graceful shutdown
	if cfg.GZipEnabled() {
		log.Printf("[server] HTTP gzip compression enabled")
	}
	// With an admin console, the site refuses the console's host name.
	handler := wrapHTTPHandler(cfg, store, refuseConsoleHost(srv, router), accessLog)
	if cfg.WSCompressionEnabled() {
		log.Printf("[server] WebSocket permessage-deflate compression enabled")
	}
	httpServer := &http.Server{
		Addr:         fmt.Sprintf(":%d", cfg.Port),
		Handler:      handler,
		ReadTimeout:  30 * time.Second,
		WriteTimeout: 60 * time.Second,
		IdleTimeout:  120 * time.Second,
	}

	// The admin console's own listener (contract §10, D2c), when configured.
	// A broken console setting leaves the console off, not the site.
	consoleServer, err := newConsoleServer(srv, consoleDir, publicDir, cfg.Port)
	if err != nil {
		log.Printf("[console] WARNING: the admin console stays off: %v", err)
	}
	consoleListener := listenConsole(srv, consoleServer)
	if consoleListener == nil {
		consoleServer = nil
	}

	// Register before the listener binds (#567): once /api/healthz answers, a
	// SIGTERM must reach this handler. Registered inside the goroutine, it
	// could arrive first and take Go's default action (exit -1, no shutdown).
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	shutdownDone := make(chan struct{}) // closed once the whole sequence below has run (#577)
	go func() {
		sig := <-sigCh
		log.Printf("[server] received %v, shutting down...", sig)

		// 1. Stop accepting new WebSocket/poll data
		poller.Stop()

		// 1b. Auto-prune tickers were all relocated to the ingestor in
		// #1283/#1287 — nothing to stop here.

		// 1c. Stop steady-state analytics recomputers (issue #1240).
		// Must happen before dbClose so any in-flight compute that
		// reaches into SQLite has finished.
		if stopAnalyticsRecomp != nil {
			stopAnalyticsRecomp()
		}
		// The hop-depth pass (#2113) reads SQLite too: cancel it now.
		srv.stopHopDepthRecomputer()
		// 1d. Stop the region index warmer (#618) for the same reason: it
		// cancels a scan in flight and returns once the goroutine has.
		stopRegionIndex()
		// 1e. Stop the propagation history walk (#1258): it cancels a query
		// in flight and returns once the goroutine has, before dbClose.
		stopPropHistory()

		// 2. Gracefully drain HTTP connections (up to shutdownDrainTimeout)
		ctx, cancel := context.WithTimeout(context.Background(), shutdownDrainTimeout)
		defer cancel()
		if err := httpServer.Shutdown(ctx); err != nil {
			log.Printf("[server] HTTP shutdown error: %v", err)
		}
		if consoleServer != nil {
			if err := consoleServer.Shutdown(ctx); err != nil {
				log.Printf("[console] HTTP shutdown error: %v", err)
			}
		}

		// 3. Close WebSocket hub
		stopWSHistory()
		hub.Close()

		// 3a. Write what the access log still holds (#1283). The sockets
		// the hub just closed are torn down by their own pumps, so their
		// close lines usually arrive after this and count as dropped.
		if err := accessLog.Close(); err != nil {
			log.Printf("[access-log] close error: %v", err)
		}

		// 3b. Stop the ping-score-history worker (fase 5G). MUST happen
		// before dbClose: a Cycle in flight reads through s.db (the same
		// connection dbClose closes), matching stopAnalyticsRecomp's own
		// reasoning in step 1c above. stopPingScoreHistory() is
		// sync.Once-safe and blocks until the worker has fully shut down,
		// so this line cannot return before that is true. If cancellation
		// lands during an active steady-state Cycle, that unwind is, in
		// order: (1) the active Cycle returns naturally; (2) the worker
		// loop returns; (3) `defer ticker.Stop()` runs in
		// pingScoreHistoryWorkerCore; (4) `defer closeAndReport(store,
		// ...)` runs in pingScoreHistoryAttempt, closing the history
		// store; (5) any panic is caught by the single outermost recover
		// in runPingScoreHistoryLifecycleRecovered; (6) the lifecycle
		// goroutine returns; (7) `done` closes; (8) stopPingScoreHistory()
		// returns. Only then may this goroutine call dbClose() below. If
		// cancellation instead lands during the very first Cycle, the
		// ticker was never constructed yet, so step (3) simply doesn't
		// exist -- the store is still closed (step 4) before done closes.
		//
		// This explicit call is NOT redundant with the plain
		// `defer stopPingScoreHistory()` declared at Start time: that
		// defer only runs on the MAIN goroutine, once main() unwinds
		// after this goroutine has closed shutdownDone (#577) -- that
		// is, after this goroutine's own dbClose() a few lines down, so
		// it cannot order the worker's shutdown before it. Calling it here,
		// in this goroutine's own program order before its own
		// dbClose(), is what actually guarantees the required
		// cancel → active Cycle finishes → ticker stopped (if created) →
		// history store closes → panic-recovery finishes → done closes →
		// main DB closes ordering on THIS goroutine's shutdown path. The
		// sync.Once inside stopPingScoreHistory makes both this call and
		// the later deferred one safe together: whichever runs first
		// does the real work; the other blocks until that work is done,
		// then returns immediately.
		stopPingScoreHistory()

		// 4. Close database (its read-only connections; #583: no checkpoint)
		if err := dbClose(); err != nil {
			log.Printf("[server] DB close error: %v", err)
		}
		log.Println("[server] shutdown complete")
		close(shutdownDone)
	}()

	log.Printf("[server] CoreScope (Go) listening on http://localhost:%d", cfg.Port)

	// Backfills (resolved_path, from_pubkey) moved to the ingestor in
	// #1287 — they are write operations and belong on the writer
	// process. The server reads the results via the periodic
	// recompNeighborGraph / fetchResolvedPathForObs paths.

	// Rehash content hashes in memory in the background (idempotent). The DB
	// rewrite is the ingestor's (#215); the server never writes.
	// It walks a snapshot of s.packets taken when it starts, so it waits for the
	// whole startup load: LoadChunked and the background fill, not just the
	// first chunk the HTTP listener binds after (#215).
	go func() {
		<-store.StartupLoadDone()
		migrateContentHashesAsync(store, 5000, 100*time.Millisecond)
	}()

	if consoleServer != nil {
		go func() {
			if err := consoleServer.Serve(consoleListener); err != nil && err != http.ErrServerClosed {
				log.Printf("[console] WARNING: the admin console listener stopped: %v", err)
			}
		}()
	}

	ln, err := listenHTTP("tcp", httpServer.Addr)
	if err != nil {
		log.Fatalf("[server] %v", err)
	}
	if err := httpServer.Serve(ln); err != http.ErrServerClosed {
		log.Fatalf("[server] %v", err)
	}
	// #577: Serve returns ErrServerClosed as soon as Shutdown closes
	// the listener, before the drain, the hub close, the history worker stop
	// and dbClose have run. Returning here would exit mid-sequence, so wait
	// for the shutdown goroutine, bounded so a hung step cannot hold the
	// process until the runtime's SIGKILL.
	select {
	case <-shutdownDone:
	case <-time.After(shutdownTimeout):
		log.Printf("[server] shutdown did not complete within %v; exiting", shutdownTimeout)
		os.Exit(1) // skips main's deferred stops: one of them may be what hangs
	}
}

// wrapHTTPHandler is the production middleware chain around the router:
// gzip (when enabled), the load-status header (#1009) and, outermost, the
// access log (#1283), so it sees the status and the bytes on the wire. A nil
// accessLog adds nothing.
func wrapHTTPHandler(cfg *Config, store *PacketStore, router http.Handler, accessLog *accessLogger) http.Handler {
	handler := router
	if cfg.GZipEnabled() {
		handler = gzipMiddlewareWithConfig(cfg.Compression, router)
	}
	// #1009: stamp X-CoreScope-Load-Status on every response so probes
	// and dashboards can see when the chunked Load is still in flight.
	handler = loadStatusMiddleware(store, handler)
	return accessLog.wrap(handler)
}

// newHTTPRouter builds the production router: the API routes (ending in the
// /api fallback, see registerAPIFallback), the WebSocket endpoint and the
// static/SPA catch-all, in that order. Add new /api routes inside
// RegisterRoutes: one added to this router afterwards is shadowed by the
// fallback, which apiRoutesShadowedByFallback reports, at startup in main
// and in TestProductionRouterHasNoShadowedAPIRoutes.
func newHTTPRouter(srv *Server, hub *Hub, publicDir string) *mux.Router {
	router := mux.NewRouter()
	srv.RegisterRoutes(router)

	// WebSocket endpoint
	router.HandleFunc("/ws", hub.ServeWS)

	// Static files + SPA fallback
	absPublic, _ := filepath.Abs(publicDir)
	if _, err := os.Stat(absPublic); err == nil {
		fs := http.FileServer(http.Dir(absPublic))
		doc := newIndexDoc(absPublic, ogMetaFromConfig(srv.cfg, absPublic, "."))
		// /p must be matched before the SPA catch-all (#727).
		srv.registerShareRoutes(router, doc)
		// Signature challenges name the configured public host (#1170);
		// without one they are off (#1172 F1).
		srv.accountsSvc().setPublicHost(doc.og.publicHost())
		router.PathPrefix("/").Handler(wsOrStatic(hub, spaHandlerDoc(absPublic, fs, doc)))
		log.Printf("[static] serving %s", absPublic)
	} else {
		log.Printf("[static] directory %s not found — API-only mode", absPublic)
		srv.accountsSvc().setPublicHost("")
		router.PathPrefix("/").HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			w.Write([]byte(`<!DOCTYPE html><html><body><h1>CoreScope</h1><p>Frontend not found. API available at /api/spec (interactive docs: /api/docs, needs internet).</p></body></html>`))
		})
	}
	return router
}

// vendorVersionedAssetRe matches a locally-vendored browser dependency at
// public/vendor/<name>/<exact version>/<file> (#442, see
// docs/browser-dependencies.md). The version is part of the URL, so this
// shape is immutable and safe to cache far into the future.
var vendorVersionedAssetRe = regexp.MustCompile(`^/vendor/[^/]+/\d+\.\d+\.\d+(?:[-.][0-9A-Za-z]+)*/`)

// vendorLicenseLinks names, per served path, the licences of a vendored
// file whose bytes carry none of their own: esbuild drops the per-file
// headers of MeshMonitor's decoder bundle (#1986). The Link rel="license"
// header on the file itself points a reader of the served file to the
// licence texts next to it, without changing the vendored bytes.
var vendorLicenseLinks = map[string]string{
	"/vendor/mcoimg-meshmonitor-46a0d4b/mcoimg-meshmonitor.global.js": `</vendor/mcoimg-meshmonitor-46a0d4b/LICENSE>; rel="license", ` +
		`</vendor/mcoimg-meshmonitor-46a0d4b/LICENSE-meshcore-open>; rel="license", ` +
		`</vendor/mcoimg-meshmonitor-46a0d4b/README.md>; rel="describedby"`,
}

// spaHandler serves static files, falling back to index.html for SPA routes.
// It reads index.html once at creation time and replaces the __BUST__ placeholder
// with a Unix timestamp so browsers fetch fresh JS/CSS after each server restart.
//
// Open Graph / Twitter / <title> placeholders are filled from og (#646); omit
// it for the defaults.
func spaHandler(root string, fs http.Handler, ogOpt ...*ogMeta) http.Handler {
	var og *ogMeta
	if len(ogOpt) > 0 {
		og = ogOpt[0]
	}
	return spaHandlerDoc(root, fs, newIndexDoc(root, og))
}

// indexDoc is index.html, read once at startup with __BUST__ replaced by a
// cache-bust timestamp: the site document with every Open Graph
// placeholder filled (prepared), and the same document with the
// placeholders still in place (profile), which the /p share route fills
// per request (#727).
type indexDoc struct {
	og       *ogMeta
	prepared []byte
	profile  string
}

// newIndexDoc reads root/index.html; og nil means the default branding.
func newIndexDoc(root string, og *ogMeta) *indexDoc {
	if og == nil {
		og = newOGMeta(nil, root, nil)
	}
	rawHTML, err := os.ReadFile(filepath.Join(root, "index.html"))
	if err != nil {
		log.Printf("[static] warning: could not read index.html for cache-bust: %v", err)
		rawHTML = []byte("<!DOCTYPE html><html><body><h1>CoreScope</h1><p>index.html not found</p></body></html>")
	}
	bustValue := fmt.Sprintf("%d", time.Now().Unix())
	busted := strings.ReplaceAll(string(rawHTML), "__BUST__", bustValue)
	if og.brandLogo {
		busted = stampBrandLogo(busted)
	}
	log.Printf("[static] cache-bust value: %s", bustValue)
	return &indexDoc{og: og, prepared: []byte(og.prepare(busted)), profile: busted}
}

// stampBrandLogo marks the <html> element with data-brand-logo: the
// deployment has a logo of its own. Home reads it synchronously at its first
// paint (public/customize-v2.js BrandLogo.expected) and keeps the hero's logo
// box empty until the branding answer is in, instead of flashing the
// CoreScope SVG; without it the SVG shows at once. Read at startup like the
// Open Graph tags, so a theme.json edit takes effect on restart.
func stampBrandLogo(doc string) string {
	for i := 0; ; {
		j := strings.Index(doc[i:], "<html")
		if j < 0 {
			return doc
		}
		at := i + j + len("<html")
		if at < len(doc) && (doc[at] == ' ' || doc[at] == '>' || doc[at] == '\n' || doc[at] == '\t') {
			return doc[:at] + " data-brand-logo" + doc[at:]
		}
		i = at
	}
}

// serveSite writes the site document with the given status.
func (d *indexDoc) serveSite(w http.ResponseWriter, r *http.Request, status int) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.WriteHeader(status)
	w.Write(d.og.render(d.prepared, r))
}

// spaHandlerDoc is spaHandler over an already-read index.html.
func spaHandlerDoc(root string, fs http.Handler, doc *indexDoc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Defense-in-depth: explicitly reject path-traversal attempts before
		// we touch the filesystem. gorilla/mux + http.FileServer already clean
		// most of these, but we don't want a future SkipClean(true) (or a
		// different router) to silently expose the FS. See
		// audit-input-vulns-20260603 (LOW — SPA static handler depends on
		// default mux path-cleaning).
		if !isSafeStaticPath(r.URL.Path, r.URL.RawPath) {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		// Serve pre-processed index.html for root and /index.html
		if r.URL.Path == "/" || r.URL.Path == "/index.html" {
			doc.serveSite(w, r, http.StatusOK)
			return
		}

		path := filepath.Join(root, r.URL.Path)
		if _, err := os.Stat(path); os.IsNotExist(err) {
			// SPA fallback — serve pre-processed index.html
			doc.serveSite(w, r, http.StatusOK)
			return
		}
		// A vendored browser dependency (public/vendor/<name>/<exact
		// version>/<file>, #442) is immutable: the version is part of the
		// URL, so a bump is served from a new path rather than a mutated
		// file at the old one. Cache it far into the future. Everything
		// else under vendor/ (pre-#442: jsqr.min.js, aes-ecb.js, ...) keeps
		// the no-cache rule below -- its URL does not change when the file
		// does, so its cache-busting relies on no-cache, not on the URL.
		if link, ok := vendorLicenseLinks[r.URL.Path]; ok {
			w.Header().Set("Link", link)
		}
		if vendorVersionedAssetRe.MatchString(r.URL.Path) {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else if filepath.Ext(path) == ".js" || filepath.Ext(path) == ".css" || filepath.Ext(path) == ".html" {
			// Disable caching for JS/CSS/HTML
			w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
		}
		fs.ServeHTTP(w, r)
	})
}

// isSafeStaticPath rejects request paths that contain traversal sequences
// or backslashes — defense-in-depth for the SPA static handler so a future
// router with SkipClean(true) cannot expose the filesystem. Empty input is
// safe (root handled earlier).
//
// urlPath is the decoded path (r.URL.Path); rawPath is the raw, possibly
// percent-encoded path (r.URL.RawPath) used to catch encoded `..` / `\`.
func isSafeStaticPath(urlPath, rawPath string) bool {
	for _, p := range []string{urlPath, rawPath} {
		if p == "" {
			continue
		}
		// Lowercase for case-insensitive percent-encoding checks.
		lp := strings.ToLower(p)
		// Block "..", any URL-encoded "%2e%2e" sequence, and backslashes
		// (which Windows-style traversal exploits convert to "\").
		if strings.Contains(p, "..") ||
			strings.Contains(lp, "%2e%2e") ||
			strings.Contains(p, "\\") ||
			strings.Contains(lp, "%5c") {
			return false
		}
	}
	return true
}
