package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"math"
	"net/http"
	_ "net/http/pprof"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/gateway"
	"github.com/meshcore-analyzer/pprofbind"
	"github.com/meshcore-analyzer/regions"
)

func main() {
	// Admin subcommands (e.g. `admin delete-client-rx`) run a one-shot CLI and
	// exit — they never start MQTT ingest. Dispatched before flag.Parse so the
	// subcommand owns its own FlagSet; normal `-config` boot is unaffected.
	if argsHaveAdmin(os.Args[1:]) {
		os.Exit(runAdmin(os.Args[1:]))
	}

	// pprof profiling — off by default; see internal/pprofbind for the bind
	// address and the per-role port that keeps this listener off the
	// server's (#372).
	if pp := pprofbind.Ingestor.Resolve(os.Getenv); pp.Enabled {
		go func() {
			log.Printf("[pprof] ingestor profiling at %s (listening on %s)", pp.URL, pp.Addr)
			if err := http.ListenAndServe(pp.Addr, nil); err != nil {
				log.Printf("[pprof] failed to start: %v (non-fatal)", err)
			}
		}()
	} else if pp.Reason != "" {
		log.Printf("[pprof] %s", pp.Reason)
	}

	configPath := flag.String("config", "config.json", "path to config file")
	flag.Parse()

	log.SetFlags(log.LstdFlags | log.Lmsgprefix)
	log.SetPrefix("[ingestor] ")

	cfg, err := LoadConfig(*configPath)
	if err != nil {
		log.Fatalf("config: %v", err)
	}

	// Report the broker arrangement before any connection attempt, so an
	// external-broker deploy that would ingest nothing says so up front
	// instead of looking healthy with an empty database (#372). Errors are
	// only fatal under MQTT_SOURCE_STRICT.
	if fatal, msg := ReportBrokerSetup(os.Getenv, cfg.MQTTSources, cfg.sourcesDefaulted, log.Printf); fatal {
		log.Fatal(msg)
	}

	// Apply Go runtime soft memory limit (GOMEMLIMIT). See #1010.
	// Precedence: GOMEMLIMIT env > runtime.maxMemoryMB > unset (default).
	{
		_, envSet := os.LookupEnv("GOMEMLIMIT")
		runtimeMaxMB := 0
		if cfg.Runtime != nil {
			runtimeMaxMB = cfg.Runtime.MaxMemoryMB
		}
		limit, source := applyMemoryLimit(runtimeMaxMB, envSet)
		switch source {
		case "env":
			log.Printf("[memlimit] using GOMEMLIMIT from environment (%s)", os.Getenv("GOMEMLIMIT"))
		case "config":
			log.Printf("[memlimit] runtime.maxMemoryMB=%d → SetMemoryLimit(%d MiB)", runtimeMaxMB, limit/(1024*1024))
		default:
			log.Printf("[memlimit] unset → default (no soft memory limit; recommend setting GOMEMLIMIT or runtime.maxMemoryMB to ≥1.5× working set to avoid OOM-kill)")
		}
	}

	sources := cfg.ResolvedSources()

	// #265: surface a clientRxCoverage.sources entry that matches no configured
	// source once, at boot, instead of silently dropping all coverage.
	checkClientRxSources(cfg, sources)

	store, err := OpenStoreWithInterval(cfg.DBPath, cfg.MetricsSampleInterval())
	if err != nil {
		log.Fatalf("db: %v", err)
	}
	defer store.Close()
	log.Printf("SQLite opened: %s", cfg.DBPath)

	// Async backfill: path_json from raw_hex (#888) — must not block MQTT startup
	store.BackfillPathJSONAsync()

	// Soft-delete blacklisted observers (#1287 — moved from cmd/server).
	if len(cfg.ObserverBlacklist) > 0 {
		store.SoftDeleteBlacklistedObservers(cfg.ObserverBlacklist)
	}

	// Async backfill: from_pubkey for legacy ADVERT rows (#1143).
	// Moved from cmd/server in #1287. Best-effort; must not block MQTT.
	go store.BackfillFromPubkey(5000, 100*time.Millisecond, nil)

	// Check auto_vacuum mode and optionally migrate (#919)
	store.CheckAutoVacuum(cfg)

	channelKeys := loadChannelKeys(cfg, *configPath)
	if len(channelKeys) > 0 {
		log.Printf("Loaded %d channel keys for GRP_TXT decryption", len(channelKeys))
	} else {
		log.Printf("No channel keys loaded — GRP_TXT packets will not be decrypted")
	}

	regionKeys, regionErr := loadRegionKeys(cfg, *configPath)
	if regionErr != nil {
		// regions.Load already logged which file failed and why; the keys
		// are the inline hashRegions list, so the ingestor still starts.
		log.Printf("[regions] startup fell back to the inline hashRegions list")
	}
	store.BackfillDefaultScopeAsync(regionKeys)

	// hashChannels/hashRegions additions in config.json otherwise require a
	// full restart to take effect — SIGHUP reloads just these two derived
	// key sets in place. See hot_reload.go.
	// #380: a key leaving the effective set is forgotten by the decode
	// backfill on the event itself, whether or not the pass is enabled.
	keys := newIngestorHotKeys(store, channelKeys, regionKeys)
	stopSIGHUPReload := startSIGHUPReload(keys, *configPath)
	defer stopSIGHUPReload()

	// Shared channel proposals: approved hashtag channels join the live keys
	// before any MQTT traffic is handled, and the ingestor applies the
	// server's queued suggestions/decisions (the server is read-only).
	proposals := newChannelProposalRunner(store, keys, cfg.ChannelProposals)
	if n, err := proposals.LoadApproved(context.Background()); err != nil {
		log.Printf("[channel-proposals] loading approved channels failed: %v", err)
	} else if n > 0 {
		log.Printf("[channel-proposals] %d approved shared channel(s) added to channel keys", n)
	}
	stopProposals := proposals.Start(2*time.Second, time.Hour)
	defer stopProposals()

	// Owner antenna-height claims (#789 M2a): the server queues claims and
	// admin decisions; this process stores them and proves claims at advert
	// ingest. Runs whether or not public claims are enabled, so decisions on
	// existing claims still apply.
	// #1304 M4: photo auto-approval skips blacklisted nodes and companions
	// and links on probation, as the accounts runner and station edits do.
	antennaClaims := newIngestorAntennaClaimRunner(store, cfg)
	antennaClaims.RunOnce(context.Background())
	store.antennaClaims = antennaClaims
	stopAntennaClaims := antennaClaims.Start(2*time.Second, time.Hour)
	defer stopAntennaClaims()

	// Owner accounts (#1018 M1): the server queues sign-ins and account
	// writes; this process stores them, proves sign-ins at advert ingest
	// and owns the session key file. Runs whether or not sign-in is
	// enabled, so a delete or sign-out-everywhere still applies.
	if cfg.Accounts.Requested() {
		if err := accountLoadOrCreateKey(store.path); err != nil {
			log.Printf("[accounts] the session key file could not be created: %v", err)
		}
	}
	accounts := newAccountRunner(store, cfg.Accounts)
	accounts.blacklisted = cfg.IsNodeBlacklisted
	accounts.observerBlacklisted = cfg.IsObserverBlacklisted
	accounts.limits.AdminKeysMax = cfg.Gateway.Limits().AdminKeysMax
	if cfg.Accounts.Requested() {
		oc := newOwnerSnapshotConfig(cfg)
		accounts.snapshot = &oc
	}
	accounts.RunOnce(context.Background())
	store.accounts = accounts
	stopAccounts := accounts.Start(2*time.Second, time.Hour)
	defer stopAccounts()

	// The telemetry readings keep their retention whether or not the
	// gateway is on; a value cut to the most is said once.
	warnTelemetryRetention(cfg.Gateway, log.Printf)

	// Gateway downlink and background telemetry, or the retention of what
	// they stored while they are off.
	defer startGatewayOrRetention(cfg, store, sources)()

	// Admin-approved region scopes are a persistent overlay on the inline and
	// external hashRegions lists. The server only queues decisions; this
	// process remains the sole database writer.
	scopeApprovals := newScopeApprovalRunner(store, keys)
	scopeApprovals.blacklisted = cfg.IsObserverBlacklisted
	if err := scopeApprovals.LoadApproved(context.Background()); err != nil {
		log.Printf("[scope-approval] loading approved scopes failed: %v", err)
	}
	stopScopeApprovals := scopeApprovals.Start()
	defer stopScopeApprovals()

	// The hidden trial log of likely power cuts (#1389 M1): off unless
	// silenceGroups.enabled; a minute ticker, never work per packet.
	defer startSilenceTrial(cfg, store)()

	// Subscribe-early + buffer (#1608): the MQTT subscription is brought up
	// before startup maintenance so no packets are missed while the single
	// SQLite writer is blocked (e.g. a large CREATE INDEX migration). Received
	// messages are buffered here and drained once Ready() is called below.
	ingestBuffer := NewIngestBuffer(cfg.IngestBufferSizeOrDefault())
	ingestBuffer.Start()

	// Connect to each MQTT source
	var clients []mqtt.Client
	var sourceSetups []*mqttSourceSetup
	connectedCount := 0
	tags := mqttSourceTags(sources)
	for i, source := range sources {
		tag := tags[i]
		setup := prepareMQTTSource(source, tag)
		sourceSetups = append(sourceSetups, setup)
		opts, status, liveness := setup.opts, setup.status, setup.liveness
		connectTimeout := source.ConnectTimeoutOrDefault()
		log.Printf("MQTT [%s] connect timeout: %ds", tag, connectTimeout)

		// Capture source for closure
		src := source
		opts.SetDefaultPublishHandler(func(c mqtt.Client, m mqtt.Message) {
			// PR #1609 M1: stamp the RECEIPT clock here (broker liveness)
			// independently of the post-write clock that handleMessage
			// stamps. Without separation the watchdog/healthz could
			// report "fresh" while the writer was stalled and the
			// buffer was filling.
			markReceiptForTag(tag, time.Now())
			status.MarkPacket(time.Now())
			ingestBuffer.Submit(func() {
				handleMessage(store, tag, src, m, keys.Channels(), keys.Regions(), cfg)
			})
		})

		client := mqtt.NewClient(opts)
		// Wire IsConnectedFn now that the client exists, then register.
		// Registration BEFORE Connect so the attempt counter is available
		// to OnConnectAttempt on the very first dial.
		// #1335: attachClient also wires force-reconnect so the watchdog
		// can drop a half-open TCP socket and re-dial when
		// paho.IsConnected==true but no messages have flowed past the
		// stall threshold. Throttled per source by the watchdog itself
		// (forceReconnectThrottle). Captured-by-value `client` is the same
		// pointer used everywhere else for this source. See
		// buildForceReconnectFn for why this is NOT simply
		// "Disconnect(250) then Connect()".
		setup.attachClient(client)
		// PR #1216 r2 item 3: tag collisions used to log.Fatalf, which
		// killed the entire ingestor over one config typo and recreated
		// the #1212 total-ingest-stop class this PR exists to prevent.
		// registerLivenessOrSkip logs ERROR + skips liveness registration
		// for the duplicate; the MQTT source still attempts to connect,
		// it just isn't tracked by the watchdog. First registration
		// remains authoritative.
		registerLivenessOrSkip(liveness)
		token := client.Connect()
		// With ConnectRetry=true, token.Wait() blocks forever for unreachable brokers.
		// WaitTimeout lets startup proceed; the client keeps retrying in the background
		// and OnConnect fires (subscribing) when it eventually connects (#910).
		if !token.WaitTimeout(time.Duration(connectTimeout) * time.Second) {
			log.Printf("MQTT [%s] initial connection timed out — retrying in background", tag)
			clients = append(clients, client)
			continue
		}
		if token.Error() != nil {
			log.Printf("MQTT [%s] connection failed (non-fatal): %s", tag, errForLog(token.Error(), setup.secrets...))
			// BL1 fix: Disconnect to stop Paho's internal retry goroutines.
			// With ConnectRetry=true, Connect() spawns background goroutines
			// that leak if the client is simply discarded.
			client.Disconnect(0)
			continue
		}
		connectedCount++
		clients = append(clients, client)
	}

	// BL2 fix: require at least one immediately-connected source. Timed-out
	// clients are retrying in background (tracked in clients) but don't count
	// as "connected" — a single unreachable broker must not silently run with
	// zero active connections.
	if connectedCount == 0 {
		// Clean up any timed-out clients still retrying
		for _, setup := range sourceSetups {
			setup.stopSubscriptions()
		}
		for _, c := range clients {
			c.Disconnect(0)
		}
		log.Fatal("no MQTT sources connected — all timed out or failed. Check broker is running (default: mqtt://localhost:1883). Set MQTT_BROKER env var or configure mqttSources in config.json")
	}

	if connectedCount < len(clients) {
		log.Printf("Running — %d MQTT source(s) connected, %d retrying in background", connectedCount, len(clients)-connectedCount)
	} else {
		log.Printf("Running — %d MQTT source(s) connected", connectedCount)
	}

	// Node retention: move stale nodes to inactive_nodes on startup
	nodeDays := cfg.NodeDaysOrDefault()
	store.MoveStaleNodes(nodeDays)

	// Observer retention: remove stale observers on startup
	observerDays := cfg.ObserverDaysOrDefault()
	store.RemoveStaleObservers(observerDays)

	// Metrics retention: prune old metrics on startup
	metricsDays := cfg.MetricsRetentionDays()
	store.PruneOldMetrics(metricsDays)
	store.PruneOldNeighborMetrics(metricsDays)
	store.PruneDroppedPackets(metricsDays)

	// Packet (transmissions) retention: previously lived in cmd/server,
	// moved to ingestor in #1283 to eliminate cross-process write
	// contention (SQLITE_BUSY). 0 = disabled.
	packetDays, channelDays := cfg.PacketDaysOrZero(), cfg.ChannelDaysOrZero()
	defer store.startScopeSupport(packetDays, channelDays)()
	if msg := channelDaysNoEffect(packetDays, channelDays); msg != "" {
		log.Print(msg)
	}

	// Client-RX coverage retention: bound the opt-in coverage tables (#1727).
	// Independent of the feature flag, so data persists are reaped even after
	// the feature is turned off. 0 = disabled.
	clientRxDays := cfg.ClientRxDaysOrZero()
	if clientRxDays > 0 {
		if n, err := store.PruneOldClientReceptions(clientRxDays); err != nil {
			log.Printf("[prune] error: %v", err)
		} else if n > 0 {
			log.Printf("[prune] startup pruned %d client_receptions older than %d days", n, clientRxDays)
		}
	}

	// Declared-region reports are always bounded (#126): the window follows
	// retention.clientRegionsDays, then clientRxDays, then 30 days.
	clientRegionsDays := cfg.ClientRegionsDays()
	if n := runClientRegionsRetention(store, clientRegionsDays); n > 0 {
		log.Printf("[prune] startup pruned %d client_declared_regions older than %d days", n, clientRegionsDays)
	}

	// Opt-in retention for the tables nothing else prunes (#329). Its startup
	// pass runs in the background after the transmission prune (openIngest,
	// #1253), after the observer soft-delete and the metrics prunes above, so
	// the observer purge's reference guards see what they left. Every window
	// unset (the default) = nothing deleted.
	tableRetention := cfg.TableRetention()
	if r := tableRetention; r.Enabled() {
		log.Printf("[prune] table retention enabled (0 = off): inactiveNodeDays=%d nodeChangeDays=%d observerPurgeDays=%d",
			r.InactiveNodeDays, r.NodeChangeDays, r.ObserverPurgeDays)
	}

	// The incremental vacuum runs at the end of the startup retention pass,
	// once the prunes have freed pages (#1253).
	vacuumPages := cfg.IncrementalVacuumPages()

	startupRetentionCtx, stopStartupRetention := context.WithCancel(context.Background())
	defer stopStartupRetention()
	// #89: route_mask backfill and #215: content-hash migration (rehash rows
	// older than the current formula and merge the duplicates that creates,
	// once; recorded as done). Both run next to live ingest, so their
	// one-time index builds are absorbed by IngestBuffer instead of delaying
	// start-up, and both start only after the startup retention pass (#1253):
	// a #215 merge lowers first_seen to MIN(winner, loser), so merging into an
	// aged row the pass is about to delete would take recent observations
	// with it. Cancelled on shutdown so store.Close() does not wait for them;
	// they resume on the next start.
	routeMaskCtx, stopRouteMaskBackfill := context.WithCancel(context.Background())
	defer stopRouteMaskBackfill()
	contentHashCtx, stopContentHashMigration := context.WithCancel(context.Background())
	defer stopContentHashMigration()
	startupRetentionDone := openIngest(startupRetentionCtx, store, cfg, tableRetention, vacuumPages, ingestBuffer, func() {
		store.StartRouteMaskBackfill(routeMaskCtx)
		store.StartContentHashMigration(contentHashCtx)
	})

	// Daily ticker for node retention
	retentionTicker := time.NewTicker(1 * time.Hour)
	go func() {
		for range retentionTicker.C {
			store.MoveStaleNodes(nodeDays)
			store.RunIncrementalVacuum(vacuumPages)
		}
	}()

	// Daily ticker for observer retention (every 24h, staggered 90s after
	// startup), followed by the opt-in table retention (#329), whose observer
	// purge must follow the soft-delete.
	observerRetentionTicker := time.NewTicker(24 * time.Hour)
	go func() {
		time.Sleep(90 * time.Second) // stagger after metrics prune
		store.RemoveStaleObservers(observerDays)
		runTableRetention(context.Background(), store, tableRetention, "daily")
		store.RunIncrementalVacuum(vacuumPages)
		for range observerRetentionTicker.C {
			store.RemoveStaleObservers(observerDays)
			runTableRetention(context.Background(), store, tableRetention, "daily")
			store.RunIncrementalVacuum(vacuumPages)
		}
	}()

	// Daily ticker for metrics retention (every 24h)
	metricsRetentionTicker := time.NewTicker(24 * time.Hour)
	go func() {
		for range metricsRetentionTicker.C {
			store.PruneOldMetrics(metricsDays)
			store.PruneOldNeighborMetrics(metricsDays)
			store.PruneDroppedPackets(metricsDays)
			store.RunIncrementalVacuum(vacuumPages)
		}
	}()

	// Daily ticker for transmission retention (#1283).
	var packetRetentionTicker *time.Ticker
	if packetDays > 0 {
		packetRetentionTicker = time.NewTicker(24 * time.Hour)
		go func() {
			for range packetRetentionTicker.C {
				if r := runTransmissionRetention(context.Background(), store, cfg, "daily"); r.Packets+r.ChannelMessages > 0 {
					store.RunIncrementalVacuum(vacuumPages)
				}
				if _, err := store.PruneOrphanRouteMaskChanges(); err != nil {
					log.Printf("[prune] route_mask_changes error: %v", err)
				}
			}
		}()
		log.Printf("[prune] auto-prune enabled: packets older than %d days will be removed daily", packetDays)
		if channelDays > packetDays {
			log.Printf("[prune] channel messages are kept until they are %d days old", channelDays)
		}
	}

	// Daily ticker for client-RX retention: coverage (#1727, opt-in window)
	// and declared-region reports (#126, always bounded).
	clientRxRetentionTicker := time.NewTicker(24 * time.Hour)
	go func() {
		for range clientRxRetentionTicker.C {
			pruned := runClientRegionsRetention(store, clientRegionsDays)
			if clientRxDays > 0 {
				if n, err := store.PruneOldClientReceptions(clientRxDays); err != nil {
					log.Printf("[prune] error: %v", err)
				} else {
					pruned += n
				}
			}
			if pruned > 0 {
				store.RunIncrementalVacuum(vacuumPages)
			}
		}
	}()
	if clientRxDays > 0 {
		log.Printf("[prune] auto-prune enabled: client_receptions older than %d days will be removed daily", clientRxDays)
	}
	log.Printf("[prune] auto-prune enabled: client_declared_regions older than %d days will be removed daily", clientRegionsDays)

	// Hourly WAL checkpoint to prevent unbounded WAL growth.
	// TRUNCATE resets the WAL file to zero bytes when all frames are flushed;
	// if the server's read connection holds frames, remaining pages stay in the
	// WAL until the next tick. Staggered 30s after startup to avoid competing
	// with the initial burst of ingest writes.
	walCheckpointTicker := time.NewTicker(1 * time.Hour)
	go func() {
		time.Sleep(30 * time.Second)
		store.Checkpoint()
		for range walCheckpointTicker.C {
			store.Checkpoint()
		}
	}()
	log.Printf("[db] WAL checkpoint scheduled every 1h")

	// Daily neighbor_edges retention (#1287 — moved from cmd/server).
	{
		nDays := cfg.NeighborEdgesDaysOrDefault()
		neighborPruneTicker := time.NewTicker(24 * time.Hour)
		go func() {
			time.Sleep(4 * time.Minute) // stagger
			if n, err := store.PruneNeighborEdges(nDays); err != nil {
				log.Printf("[neighbor-prune] error: %v", err)
			} else if n > 0 {
				log.Printf("[neighbor-prune] startup pruned %d edges older than %d days", n, nDays)
			}
			for range neighborPruneTicker.C {
				if n, err := store.PruneNeighborEdges(nDays); err != nil {
					log.Printf("[neighbor-prune] error: %v", err)
				} else if n > 0 {
					log.Printf("[neighbor-prune] pruned %d edges older than %d days", n, nDays)
				}
			}
		}()
		log.Printf("[neighbor-prune] auto-prune enabled: edges older than %d days", nDays)
	}

	// #1226 M3a: peer CoreScope node lists into peer_nodes. Removes the
	// rows of unconfigured sources; starts nothing when none is configured.
	stopPeerNodes, _ := startPeerNodeFetcher(cfg, store)

	// Periodic stats logging (every 5 minutes)
	statsTicker := time.NewTicker(5 * time.Minute)
	go func() {
		for range statsTicker.C {
			store.LogStats()
			if d := ingestBuffer.Dropped(); d > 0 || ingestBuffer.Pending() > 0 {
				log.Printf("[ingest-buffer] pending=%d dropped_total=%d", ingestBuffer.Pending(), d)
			}
		}
	}()

	// Prune-request queue (#669 M4 / #738): the read-only server enqueues
	// geo-prune requests as marker files; the ingestor (which holds the
	// write handle) executes the DELETEs. Process on startup, then every
	// 15 seconds — short enough for a one-click UX, long enough to avoid
	// useless wake-ups.
	// The same tick also drains the admin delete-client-rx queue (#330): the
	// one-shot CLI enqueues a marker next to the DB and the ingestor, as the
	// single writer, runs the DELETEs here — no second read-write process, no
	// SQLITE_BUSY.
	store.RunPendingPruneRequests()
	store.RunPendingClientRxDeletes()
	pruneQueueTicker := time.NewTicker(15 * time.Second)
	go func() {
		for range pruneQueueTicker.C {
			store.RunPendingPruneRequests()
			store.RunPendingClientRxDeletes()
		}
	}()

	// Per-second stats file writer for the server's /api/perf/write-sources
	// endpoint (#1120). Best-effort; never fatal.
	StartStatsFileWriter(store, time.Second)

	// Multi-byte capability persister (#1324 follow-up): the server's
	// analytics cycle publishes a snapshot file via internal/mbcapqueue
	// (it cannot UPDATE itself, mode=ro since #1289). The ingestor
	// applies the snapshot here every 5 minutes — derived/cached
	// columns, ingestor owns the write.
	multibytePersistTicker := time.NewTicker(5 * time.Minute)
	go func() {
		time.Sleep(2 * time.Minute) // stagger after analytics warmup
		if _, err := store.RunMultibyteCapPersist(); err != nil {
			log.Printf("[multibyte-persist] error: %v", err)
		}
		for range multibytePersistTicker.C {
			if _, err := store.RunMultibyteCapPersist(); err != nil {
				log.Printf("[multibyte-persist] error: %v", err)
			}
		}
	}()
	log.Printf("[multibyte-persist] enabled (interval=5m)")

	// Neighbor-edges builder (#1287 — Option 4): ingestor owns
	// neighbor_edges writes. Runs every 60s. Server reads the snapshot
	// via cmd/server/neighbor_recomputer.go on the same cadence.
	stopNeighborBuilder := store.StartNeighborEdgesBuilder(NeighborEdgesBuilderInterval)
	defer stopNeighborBuilder()

	// Daily neighbor_edges.count decay (#544), checked hourly. Ingestor-owned
	// like the builder and retention above; the server only reads counts.
	stopNeighborDecay, _ := startNeighborEdgeDecayFromConfig(store, cfg, NeighborEdgeDecayCheckInterval)
	defer stopNeighborDecay()
	log.Printf("[neighbor-build] enabled (interval=%s)", NeighborEdgesBuilderInterval)

	// #1038 M1: the daily network snapshot (network_daily). Starts after the
	// startup retention pass, so it never computes a day that pass is about
	// to cut; then hourly, which writes each UTC day once after it closes.
	stopNetworkDaily := store.StartNetworkDaily(newNetworkDailyConfig(cfg), time.Hour, startupRetentionDone)
	defer stopNetworkDaily()

	// #1397 M5: the daily per-observer summary (observer_daily), on the same
	// schedule, so score history outlives packet retention.
	stopObserverDaily := store.StartObserverDaily(newObserverDailyConfig(cfg), time.Hour, startupRetentionDone)
	defer stopObserverDaily()

	// #188: re-resolve NULL resolved_path rows now that the prefix index
	// and neighbour graph are primed (StartNeighborEdgesBuilder above).
	if enabled, batch, pause := cfg.ResolvedPathBackfillSettings(); enabled {
		stopResolvedPathBackfill := store.StartResolvedPathBackfill(batch, pause)
		defer stopResolvedPathBackfill()
	}

	// #380: re-decode historical enc_<HEX> GRP_TXT rows and unknown-scoped
	// transport rows whenever the effective key set grows (config/SIGHUP,
	// approved shared channels, approved region scopes). Same placement as
	// the backfills above: next to live ingest, after the buffer is draining,
	// cancelled on shutdown and resumed from its watermark on the next start.
	set := cfg.DecodeBackfillSettings()
	decodeBackfillValidateSignatures = cfg.ShouldValidateSignatures()
	stopDecodeBackfill := store.StartDecodeBackfill(keys, set)
	defer stopDecodeBackfill()
	if set.Enabled {
		log.Printf("[decode-backfill] enabled (batch=%d window=%d pause=%s poll=%s)", set.BatchSize, set.IDWindow, set.Pause, set.Poll)
	} else {
		log.Printf("[decode-backfill] disabled by config (no pass runs; removed keys are still forgotten)")
	}

	// #1212: per-source stall watchdog. Detects "silently dead" sources
	// where the client reports connected but no messages have flowed. Logs
	// a WARN line every minute for any source silent for >5m. Scan every
	// 60s so detection latency is bounded.
	stopWatchdog := runLivenessWatchdog(60*time.Second, 5*time.Minute)

	// Wait for shutdown signal
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig

	log.Println("Shutting down...")
	stopStartupRetention()
	<-startupRetentionDone
	stopRouteMaskBackfill()
	stopContentHashMigration()
	retentionTicker.Stop()
	metricsRetentionTicker.Stop()
	if packetRetentionTicker != nil {
		packetRetentionTicker.Stop()
	}
	statsTicker.Stop()
	pruneQueueTicker.Stop()
	walCheckpointTicker.Stop()
	stopWatchdog()
	stopPeerNodes()
	store.LogStats() // final stats on shutdown
	for _, setup := range sourceSetups {
		setup.stopSubscriptions()
	}
	for _, c := range clients {
		c.Disconnect(5000) // 5s to allow in-flight messages to drain
	}
	log.Println("Done.")
}

// startGatewayOrRetention starts the gateway downlink
// (docs/specs/gateway-downlink.md) when gateway.enabled and
// accounts.enabled, and background telemetry when gateway.telemetry.enabled
// too. While the gateway is off, the audit log and the telemetry readings
// keep their retention; while only telemetry is off, its readings do. stop
// stops what it started, the last started first.
func startGatewayOrRetention(cfg *Config, store *Store, sources []MQTTSource) (stop func()) {
	var stops []func()
	stop = func() {
		for i := len(stops) - 1; i >= 0; i-- {
			stops[i]()
		}
	}
	if !cfg.GatewayEnabled() {
		stops = append(stops, startGatewayLogRetention(store, cfg.Gateway.Limits().LogRetention, time.Hour),
			startTelemetryRetention(store, cfg.Gateway.TelemetryRetention(), time.Hour))
		return stop
	}
	// Polled every 250 ms rather than every 2 s, so a command does not
	// wait on the queue.
	gw := newGatewayRunner(store, cfg.Gateway, newGatewayPublishers(cfg.Gateway, sources))
	gw.secrets = gatewaySecrets(sources)
	gw.blacklisted = cfg.IsObserverBlacklisted
	gw.hidden = ownertrend.NewVisibility(cfg.NodeBlacklist, cfg.ObserverBlacklist, cfg.HiddenNamePrefixes).Hidden
	stops = append(stops, gw.Start(250*time.Millisecond, time.Hour))
	log.Printf("[gateway] downlink on, sources %v, CLI allowed: %v", cfg.Gateway.Sources, cfg.Gateway.AllowCli)
	// Updates through MeshView: the runner answers its queue whenever the
	// gateway is on, and refuses everything while gateway.updates.enabled
	// is off.
	stops = append(stops, newUpdateRunner(gw).Start(time.Second, time.Hour))
	if cfg.Gateway.UpdatesRequested() {
		log.Printf("[gateway] updates through MeshView on, at most one started update per Scout every %s", cfg.Gateway.UpdatePerScout())
	}
	if cfg.Gateway.TelemetryRequested() {
		if stopTelemetry := startTelemetry(gw); stopTelemetry != nil {
			stops = append(stops, stopTelemetry)
			return stop
		}
	}
	stops = append(stops, startTelemetryRetention(store, cfg.Gateway.TelemetryRetention(), time.Hour))
	return stop
}

// openIngest opens the ingest buffer, then starts the startup retention
// pass in the background (#1253), and returns a channel that is closed when
// that pass has finished or stopped. afterPass (may be nil) runs on the
// pass's goroutine once every step of a completed pass is done; a pass
// stopped by ctx never calls it.
//
// The pass used to run before the buffer opened, so a large backlog (an
// instance stopped for days, or a lowered packetDays) kept ingest closed
// until every aged row was deleted: ~35 min for ~185k transmissions on a test
// instance. It now shares the writer with ingest through the bounded prune
// batches (pruneBatches), and yields it between batches while ingest has
// work (Store.yieldToIngest, buf.Busy), so ingest has the writer
// for about 5/6 of the pass instead of one writer call per batch.
// Cancelling ctx (shutdown) stops the transmission and route_mask_changes
// prunes at the next batch boundary, and the table retention before its next
// table; the committed batches stay deleted and the rest goes on the next
// pass. The incremental vacuum is one PRAGMA bounded by vacuumPages and is
// not interrupted.
func openIngest(ctx context.Context, store *Store, cfg *Config, tableRetention TableRetention, vacuumPages int, buf *IngestBuffer, afterPass func()) <-chan struct{} {
	// Gate open: the synchronous startup writes before this cannot return
	// until the single SQLite writer is free, which means any blocking async
	// migration (e.g. the CREATE INDEX) has finished. WaitForAsyncMigrations()
	// makes that explicit. Now drain everything the subscription buffered
	// during startup.
	store.WaitForAsyncMigrations()
	// Set before the pass starts (the go statement orders it before every
	// prune), never changed after.
	store.ingestBusy = buf.Busy
	buf.Ready()
	if d := buf.Dropped(); d > 0 {
		log.Printf("[ingest-buffer] write path ready; draining backlog (dropped %d during startup — consider raising ingestBufferSize)", d)
	} else {
		log.Printf("[ingest-buffer] write path ready; draining backlog (0 dropped)")
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		if runStartupRetention(ctx, store, cfg, tableRetention, vacuumPages) && afterPass != nil {
			afterPass()
		}
	}()
	return done
}

// startupRetentionStepHook, when set (tests only), is called with each
// step's name just before runStartupRetention runs it.
var startupRetentionStepHook func(step string)

// runStartupRetention is the startup transmission retention pass and the
// steps that depend on its deletions, in order: the route_mask_changes
// orphan prune (#89), the opt-in table retention (#329), whose observer
// purge must see what the transmission prune left, and the incremental
// vacuum, which returns the pages they freed. It reports whether every step
// ran: a cancelled pass skips the steps it has not started, and the daily
// passes run them again.
func runStartupRetention(ctx context.Context, store *Store, cfg *Config, tableRetention TableRetention, vacuumPages int) bool {
	for _, step := range []struct {
		name string
		run  func()
	}{
		{"transmissions", func() {
			if days := cfg.PacketDaysOrZero(); days > 0 {
				if n, err := store.TransmissionRetentionBacklog(days); err != nil {
					log.Printf("[prune] startup backlog estimate error: %v", err)
				} else if n > 0 {
					log.Printf("[prune] startup pass started in the background: up to %d transmissions older than %d days to delete", n, days)
				}
			}
			r := runTransmissionRetention(ctx, store, cfg, "startup")
			if ctx.Err() != nil {
				log.Printf("[prune] startup pass stopped by shutdown after deleting %d transmissions; the rest is deleted by the next pass", r.Packets+r.ChannelMessages)
			}
		}},
		{"route_mask_orphans", func() {
			if _, err := store.PruneOrphanRouteMaskChangesCtx(ctx); err != nil && !errors.Is(err, context.Canceled) {
				log.Printf("[prune] route_mask_changes error: %v", err)
			}
		}},
		{"table_retention", func() { runTableRetention(ctx, store, tableRetention, "startup") }},
		{"vacuum", func() { store.RunIncrementalVacuumContext(ctx, vacuumPages) }},
	} {
		if ctx.Err() != nil {
			return false
		}
		if startupRetentionStepHook != nil {
			startupRetentionStepHook(step.name)
		}
		step.run()
	}
	return ctx.Err() == nil
}

// channelDaysNoEffect returns the startup warning for a retention.channelDays
// that is set but changes nothing (#296), or "" when it applies or is unset.
func channelDaysNoEffect(packetDays, channelDays int) string {
	switch {
	case channelDays <= 0:
		return ""
	case packetDays <= 0:
		return fmt.Sprintf("[prune] retention.channelDays=%d has no effect: packetDays is 0, so no transmissions are pruned", channelDays)
	case channelDays <= packetDays:
		return fmt.Sprintf("[prune] retention.channelDays=%d has no effect: it is not longer than packetDays=%d", channelDays, packetDays)
	}
	return ""
}

// runTransmissionRetention runs one transmission retention pass
// (retention.packetDays, #1283; retention.channelDays, #296) and logs what it
// removed. when names the pass in the log ("startup", "daily").
func runTransmissionRetention(ctx context.Context, store *Store, cfg *Config, when string) PruneResult {
	packetDays, channelDays := cfg.PacketDaysOrZero(), cfg.ChannelDaysOrZero()
	r, err := store.PruneTransmissionsCtx(ctx, packetDays, channelDays)
	if err != nil && !errors.Is(err, context.Canceled) {
		log.Printf("[prune] error: %v", err)
	}
	if r.Packets > 0 {
		log.Printf("[prune] %s pruned %d transmissions older than %d days", when, r.Packets, packetDays)
	}
	if r.ChannelMessages > 0 {
		log.Printf("[prune] %s pruned %d channel messages older than %d days", when, r.ChannelMessages, channelDays)
	}
	return r
}

// buildMQTTOpts creates MQTT client options for a source with bounded reconnect
// backoff, connect timeout, and TLS/auth configuration.
//
// Logs every TCP/TLS dial via OnConnectAttempt. Unlike SetReconnectingHandler
// (which only fires inside paho's reconnect goroutine and can be silent if
// that loop never iterates), OnConnectAttempt fires on every attempt — the
// initial Connect() and every reconnect. This is the observability fix for
// #1212 (prod outage on 2026-05-15 where the disconnect was logged but no
// reconnect activity was ever visible).
func buildMQTTOpts(source MQTTSource) *mqtt.ClientOptions {
	tag := mqttSourceTag(source)
	opts := mqtt.NewClientOptions().
		AddBroker(source.Broker).
		SetAutoReconnect(true).
		SetConnectRetry(true).
		SetOrderMatters(true).
		SetMaxReconnectInterval(30 * time.Second).
		SetConnectTimeout(10 * time.Second).
		SetWriteTimeout(10 * time.Second).
		// #1335: TCP-level keepalive surfaces a half-open socket within
		// ~30-60s instead of waiting for the application-level watchdog
		// (5m) to notice no messages. paho's MQTT PINGREQ uses this
		// interval too — if the broker's PINGRESP doesn't arrive,
		// ConnectionLost fires and auto-reconnect kicks in. Was unset
		// (paho default 30s actually — making this explicit so it can't
		// drift, and so operators reading the code know it's intentional
		// per the #1335 RCA).
		SetKeepAlive(30 * time.Second).
		// #118: explicit ID, generated once per client when not configured;
		// paho reuses it on every reconnect. See mqtt_client_id.go.
		SetClientID(mqttClientID(source))

	opts.SetConnectionAttemptHandler(func(broker *url.URL, tlsCfg *tls.Config) *tls.Config {
		// Look up the per-source liveness state (registered in main) so we
		// can attach an attempt counter. If not yet registered (first dial
		// from Connect()), fall through with attempt=1.
		var attempt int64 = 1
		livenessRegistryMu.RLock()
		s := livenessRegistry[tag]
		livenessRegistryMu.RUnlock()
		if s != nil {
			attempt = atomic.AddInt64(&s.AttemptCount, 1)
		}
		log.Printf("MQTT [%s] connection attempt #%d to %s", tag, attempt, brokerForLog(broker.String()))
		return tlsCfg
	})

	if source.Username != "" {
		opts.SetUsername(source.Username)
	}
	if source.Password != "" {
		opts.SetPassword(source.Password)
	}
	if source.RejectUnauthorized != nil && !*source.RejectUnauthorized {
		opts.SetTLSConfig(&tls.Config{InsecureSkipVerify: true})
	} else if strings.HasPrefix(source.Broker, "ssl://") || strings.HasPrefix(source.Broker, "wss://") {
		// TLS with system CA pool — valid for ssl:// MQTT brokers and
		// wss:// WebSocket brokers behind a publicly-trusted certificate.
		opts.SetTLSConfig(&tls.Config{})
	}
	return opts
}

// buildForceReconnectFn builds the watchdog's forced-reconnect action for a
// source (#1335, hardened against a race found while investigating a 100+
// minute reconnect failure).
//
// paho's own client.IsConnected() — used as liveness.IsConnectedFn — reports
// true not only when genuinely connected but for the ENTIRE time paho's
// background AutoReconnect/ConnectRetry loop is retrying (status
// reconnecting/connecting). So the watchdog's LivenessStalled classification
// (IsConnected==true, no messages) fires just as often for "paho is actively,
// correctly retrying a still-down broker" as it does for the true #1335
// half-open-TCP case. Naively doing Disconnect(250) then Connect() in the
// first case is actively harmful: paho's Disconnecting() must block until the
// CURRENT in-flight connection attempt plus its backoff sleep unwind (up to
// ConnectTimeout+MaxReconnectInterval, tens of seconds) before status
// actually reaches `disconnected`. Disconnect(250) returns to the caller
// after the 250ms quiesce regardless, so the following Connect() usually runs
// while status is still the transitional `disconnecting` state — paho then
// returns an error token (silently discarded by the old code) AND, because
// Disconnect() was called at all, tears down paho's own retry loop for good
// ("user requested no auto reconnection"). The client is left with nothing
// retrying until the watchdog's next trigger fires, which can repeat the same
// race — compounding into very long outages.
//
// client.IsConnectionOpen() (unlike IsConnected()) is strictly status ==
// connected — never true while paho is reconnecting/connecting — so it
// reliably distinguishes "genuinely connected, maybe half-open" (safe to
// Disconnect then Connect; Disconnecting() does not need to wait on any
// in-flight retry loop from status connected, so it completes well within
// the 250ms quiesce) from "paho is already retrying on its own" (must NOT
// call Disconnect).
//
// What Connect() then does depends on paho's status (paho.mqtt.golang
// v1.5.0, client.go Connect and status.go Connecting):
//   - reconnecting (AutoReconnect loop): a no-op that returns a success token;
//   - connecting (the initial ConnectRetry loop) or disconnecting: an error
//     token, errStatusMustBeDisconnected;
//   - disconnected (paho gave up): starts a fresh attempt.
//
// For that status error, IsConnected() tells whether paho reports a retry
// pending. In connecting it does (ConnectRetry keeps retrying), so the line
// is info, not a failure (#102). In disconnecting it reflects paho's
// willReconnect flag, which is sticky after any earlier auto-reconnect and is
// left set by a Disconnect(), so there it is a strong hint, not a guarantee.
// The info line therefore keeps paho's error and claims no more than paho
// reports. With IsConnected() false the error is logged as a failure.
//
// Either line logs the error with secrets (mqttSourceSecrets) masked
// (errForLog): paho's errors may quote the broker URL. The classification
// reads the raw error, whose text it compares.
func buildForceReconnectFn(client mqtt.Client, tag string, secrets ...string) func() {
	return func() {
		if client.IsConnectionOpen() {
			client.Disconnect(250)
		}
		// Connect() resolves synchronously (Error() readable immediately,
		// no Wait() needed) for both error returns and the "already
		// retrying, treated as a safe no-op" success case — only a genuine
		// fresh connection attempt leaves the token pending in the
		// background, and we must not block this call on that.
		err := client.Connect().Error()
		switch {
		case err == nil:
		case connectRetryInProgress(client, err):
			log.Printf("MQTT [%s] WATCHDOG force-reconnect: Connect() returned %s; paho reports a retry pending (IsConnected=true), not starting a new attempt", tag, errForLog(err, secrets...))
		default:
			log.Printf("MQTT [%s] WATCHDOG force-reconnect Connect() failed: %s", tag, errForLog(err, secrets...))
		}
	}
}

// pahoErrStatusMustBeDisconnected is the text of paho's unexported
// errStatusMustBeDisconnected (paho.mqtt.golang v1.5.0 status.go), which
// Connect() returns when status is connecting or disconnecting. The paho
// test TestForceReconnect_RealPaho_InitialRetryLoopIsNotAConnectFailure_102
// fails if an upgrade changes it.
const pahoErrStatusMustBeDisconnected = "status can only transition to connecting from disconnected"

// connectRetryInProgress reports whether a Connect() error is paho's status
// error while paho reports a retry pending (#102). buildMQTTOpts sets
// ConnectRetry and AutoReconnect, so IsConnected() is true in status
// connecting (the initial retry loop keeps going) and in disconnecting when
// paho's willReconnect flag is set. That flag is sticky: an earlier
// auto-reconnect sets it, a successful reconnect never clears it, and a
// Disconnect() from connected or reconnecting leaves it alone. In
// disconnecting a true result is therefore a strong hint that a retry
// follows, not a guarantee.
func connectRetryInProgress(client mqtt.Client, err error) bool {
	return err.Error() == pahoErrStatusMustBeDisconnected && client.IsConnected()
}

func handleMessage(store *Store, tag string, source MQTTSource, m mqtt.Message, channelKeys map[string]string, regionKeys map[string][]byte, cfg *Config) {
	// Liveness watchdog (#1212): record receipt before any processing so a
	// slow handler still counts as "source is alive". Cheap atomic store.
	markLivenessForTag(tag, time.Now())
	defer func() {
		if r := recover(); r != nil {
			log.Printf("MQTT [%s] panic in handler: %v", tag, r)
		}
	}()

	topic := m.Topic()
	parts := strings.Split(topic, "/")

	// Gateway commands (meshcore/downlink/<KEY>) are never ingested, even if
	// a broker delivers one: they are CoreScope's own outgoing commands, and
	// one could carry a raw-looking field (docs/specs/gateway-downlink.md §9).
	if len(parts) >= 2 && parts[1] == "downlink" {
		return
	}

	var msg map[string]interface{}
	if err := json.Unmarshal(m.Payload(), &msg); err != nil {
		return
	}

	// Mobile client topics: meshcore/client/{PUBLIC_KEY}/packets (RX coverage) and
	// meshcore/client/{PUBLIC_KEY}/regions (declared-region reports). A roaming
	// companion reports where it directly heard a node, or a repeater's answer to a
	// region query; both are handled in isolation from the observer/observations
	// path. EMQX ACL binds parts[2] to the client's own key.
	//
	// The client namespace always returns from this branch, whatever the config
	// says: the gate and the sub-topic only decide handle-vs-drop. Falling through
	// would reach the observer path below, where parts[1] ("client") is read as a
	// region and the companion pubkey as an observer id.
	if len(parts) >= 2 && parts[1] == "client" {
		// The observer blacklist (checked below) only runs on the observer path,
		// so a blacklisted operator could otherwise skirt it via the client topic
		// (#1). Enforce it here before any coverage write.
		if len(parts) >= 3 && cfg.IsObserverBlacklisted(parts[2]) {
			log.Printf("MQTT [%s] client %.8s blacklisted, dropping", tag, parts[2])
			return
		}
		// Declared-region reports (#126, docs/client-regions.md): their own
		// gate, the same source allowlist, and exactly four topic segments.
		if cfg.ClientRegionsEnabled() && len(parts) == 4 && parts[3] == "regions" {
			if !cfg.ClientRxSourceAllowed(source.Name) {
				cfg.warnClientRxSourceDrop(tag, source.Name, time.Now())
				return
			}
			handleClientRegions(store, cfg, tag, source.Name, parts[2], m.Payload(), time.Now())
			return
		}
		if cfg.ClientRxCoverageEnabled() && len(parts) >= 4 && parts[3] == "packets" {
			// Optional per-source allowlist (#265). Trust in this topic is the
			// broker's binding of the topic pubkey to the publisher, which not
			// every configured source necessarily provides; when the operator
			// names the sources that do, coverage from any other source is
			// dropped here — before any client_receptions / client_observers
			// write — with a throttled, bounded warning. No allowlist ⇒ every
			// source is accepted, as before.
			if !cfg.ClientRxSourceAllowed(source.Name) {
				cfg.warnClientRxSourceDrop(tag, source.Name, time.Now())
				return
			}
			handleClientPacket(store, tag, parts[2], msg, channelKeys)
		}
		return
	}

	// Skip status/connection topics
	if topic == "meshcore/status" || topic == "meshcore/events/connection" {
		return
	}

	// Observer blacklist: drop ALL messages from blacklisted observers before any
	// DB writes (status, metrics, packets). Trumps IATA filter.
	if len(parts) > 2 && cfg.IsObserverBlacklisted(parts[2]) {
		log.Printf("MQTT [%s] observer %.8s blacklisted, dropping", tag, parts[2])
		return
	}

	// Global observer IATA whitelist: if configured, drop messages from observers
	// in non-whitelisted IATA regions. Applies to ALL message types (status + packets).
	if len(parts) > 1 && !cfg.IsObserverIATAAllowed(parts[1]) {
		// Not silently (#110): a throttled, bounded warning per region.
		cfg.warnIATADrop(tag, parts[1], time.Now())
		return
	}

	// #338: the observer id (parts[2]) is the identity key every observer-bearing
	// topic below writes rows under — the neighbors, status and raw-packet paths
	// all read it, and RecordNaiveSkew / UpsertObserverAt /
	// TouchObserverNeighborsReport insert observer rows keyed on it. An
	// over-limit, non-UTF-8, control-bearing or bidi-bearing id is rejected here
	// (the whole message is dropped) rather than truncated: shortening two
	// distinct ids to a shared cap would MERGE separate observers into one row,
	// the upstream behaviour #338 forbids. The gate deliberately sits ABOVE the
	// neighbors/status/packet dispatch so one check covers all three; moving it
	// below any of them reopens that path (pinned in
	// observer_metadata_bounds_review_test.go). The guard is `> 2` and not
	// `>= 4`, because meshcore/<region>/<observer_id> — three segments, no
	// sub-topic — is itself a raw-packet ingestion topic; narrowing it to `> 3`
	// ungates that form, which is pinned separately in
	// observer_bounds_followups_395_test.go. Non-observer message topics
	// (meshcore/message/{channel,direct}/...) carry a short literal in parts[2]
	// and always pass. Diagnostics are rate-limited and never log the full id —
	// see observer_metadata_bounds.go.
	if len(parts) > 2 {
		if reason := observerIDRejectReason(parts[2]); reason != "" {
			observerIDDrops.record(tag, parts[2], reason, time.Now())
			return
		}
	}

	// Neighbors report topic: meshcore/<region>/<observer_id>/neighbors (#1865).
	// The ESP32 observer firmware emits a periodic neighbor report carrying its
	// own configured region scopes (`self`) plus, for each zero-hop neighbor,
	// the scopes fetched via an OTA scope query. Like /status this is observer
	// metadata (region-independent), so the per-source packet IATA filter below
	// does not apply.
	if len(parts) >= 4 && parts[3] == "neighbors" {
		handleNeighborsReport(store, tag, parts[2], msg)
		return
	}

	// Status topic: meshcore/<region>/<observer_id>/status
	// Per-source IATA filter does NOT apply here — observer metadata (noise_floor, battery, etc.)
	// is region-independent and should be accepted from all observers regardless of
	// which IATA regions are configured for packet ingestion.
	if len(parts) >= 4 && parts[3] == "status" {
		observerID := parts[2]
		name, _ := msg["origin"].(string)
		iata := parts[1]
		meta := roleFromItsSource(extractObserverMeta(msg), cfg, source.Name)
		// A replayed status message is the broker handing us the observer's
		// last published snapshot — it is not evidence the observer is alive
		// now. Stamping last_seen from it resurrects dead observers, so the
		// replay path only refreshes metadata.
		//
		// Two ways to recognise one: the retain flag (our own subscribe), and
		// the payload itself (a replay that reached us through the mosquitto
		// bridge, where the flag does not survive the hop — see
		// statusIsLiveness).
		if m.Retained() || !statusIsLiveness(msg, time.Now().UTC()) {
			if err := store.UpsertObserverRetained(observerID, name, iata, meta); err != nil {
				log.Printf("MQTT [%s] retained observer status error: %v", tag, err)
			}
			log.Print(formatStatusLog(tag, firstNonEmpty(name, observerID), iata))
			return
		}
		// observer.last_seen is "when did the analyzer last hear from this
		// observer" — fundamentally an ingest-time question. Passing "" makes
		// UpsertObserverAt use time.Now(), independent of the envelope timestamp
		// (which can be stale/skewed even when well-formed). See #1465.
		if err := store.UpsertObserverAt(observerID, name, iata, meta, ""); err != nil {
			log.Printf("MQTT [%s] observer status error: %v", tag, err)
		} else if cfg.GatewayEnabled() {
			// Only a live status refreshes the downlink state: its time
			// decides whether the observer is offered (§9). It also
			// shows what became of a Scout's update (§6).
			originID, _ := msg["origin_id"].(string)
			now := time.Now().UTC()
			if err := storeDownlinkStatus(store, cfg.Gateway, source.Name, observerID, originID, m.Payload(), now); err != nil {
				log.Printf("MQTT [%s] observer downlink state error: %v", tag, err)
			}
			if err := storeUpdateOutcome(store, cfg.Gateway, source.Name, observerID, originID, meta, now); err != nil {
				log.Printf("MQTT [%s] update outcome error: %v", tag, err)
			}
		}
		// Insert metrics sample from status message
		if meta != nil {
			metricsData := &MetricsData{
				ObserverID:  observerID,
				NoiseFloor:  meta.NoiseFloor,
				TxAirSecs:   meta.TxAirSecs,
				RxAirSecs:   meta.RxAirSecs,
				RecvErrors:  meta.RecvErrors,
				BatteryMv:   meta.BatteryMv,
				PacketsSent: meta.PacketsSent,
				PacketsRecv: meta.PacketsRecv,
			}
			if err := store.InsertMetrics(metricsData); err != nil {
				log.Printf("MQTT [%s] metrics insert error: %v", tag, err)
			}
		}
		log.Print(formatStatusLog(tag, firstNonEmpty(name, observerID), iata))
		return
	}

	// Gateway results: meshcore/<region>/<observer_id>/txresult. Always
	// handled here and never as a packet, whatever the payload holds; only
	// stored while the gateway is on (§9).
	if len(parts) >= 4 && parts[3] == gateway.ResultSuffix {
		if cfg.GatewayEnabled() {
			handleTxResult(store, cfg.Gateway, tag, source.Name, parts[2], m.Payload(), time.Now().UTC())
		}
		return
	}

	// IATA filter applies to packet messages only — not status messages above.
	if len(source.IATAFilter) > 0 && len(parts) > 1 {
		region := parts[1]
		matched := false
		for _, f := range source.IATAFilter {
			if f == region {
				matched = true
				break
			}
		}
		if !matched {
			return
		}
	}

	// Format 1: Raw packet (meshcoretomqtt / Cisien format)
	rawHex, _ := msg["raw"].(string)
	if rawHex != "" {
		// Background telemetry answers are ordinary packets to our key.
		if tr := telemetryHook.Load(); tr != nil {
			tr.Observe(rawHex)
		}
		validateSigs := cfg.ShouldValidateSignatures()
		decoded, err := DecodePacket(rawHex, channelKeys, validateSigs)
		if err != nil {
			// Per #1211: include enough context to repro malformed-packet drops,
			// but NEVER log the full observer ID (PII / fingerprinting risk).
			// We log:
			//   - topic prefix (with observer segment elided)
			//   - 8-char observer prefix
			//   - payload length, claimed length (rawHex len)
			obs := ""
			if len(parts) > 2 {
				obs = parts[2]
			}
			// Build a redacted topic that replaces parts[2] (the observer id)
			// with the 8-char prefix, so the rest of the topic is preserved
			// for debugging without leaking the full identifier.
			redactedTopic := topic
			if len(parts) > 2 {
				redactedParts := make([]string, len(parts))
				copy(redactedParts, parts)
				if len(parts[2]) > 8 {
					redactedParts[2] = parts[2][:8]
				}
				redactedTopic = strings.Join(redactedParts, "/")
			}
			log.Printf("MQTT [%s] decode error: %v (topic=%s observer=%.8s rawHexLen=%d)", tag, err, redactedTopic, obs, len(rawHex))
			return
		}

		observerID := ""
		region := ""
		if len(parts) > 2 {
			observerID = parts[2]
		}
		if len(parts) > 1 {
			region = parts[1]
		}
		// Fallback to source-level region config when topic has no region (#788)
		if region == "" && source.Region != "" {
			region = source.Region
		}

		mqttMsg := &MQTTPacketMessage{Raw: rawHex}
		var naiveSkewSec int64
		mqttMsg.Timestamp, naiveSkewSec = resolveRxTime(msg, tag)
		if naiveSkewSec != 0 && observerID != "" {
			// Issue #1478: record so /api/observers can surface ⚠️ chip.
			if err := store.RecordNaiveSkew(observerID, naiveSkewSec, time.Now()); err != nil {
				log.Printf("MQTT [%s] RecordNaiveSkew(%s): %v", tag, observerID, err)
			}
		}
		// Parse optional region from JSON payload (#788)
		if v, ok := msg["region"].(string); ok && v != "" {
			mqttMsg.Region = v
		}
		if v, ok := msg["SNR"]; ok {
			if f, ok := toFloat64(v); ok {
				mqttMsg.SNR = &f
			}
		} else if v, ok := msg["snr"]; ok {
			if f, ok := toFloat64(v); ok {
				mqttMsg.SNR = &f
			}
		}
		if v, ok := msg["RSSI"]; ok {
			if f, ok := toFloat64(v); ok {
				mqttMsg.RSSI = &f
			}
		} else if v, ok := msg["rssi"]; ok {
			if f, ok := toFloat64(v); ok {
				mqttMsg.RSSI = &f
			}
		}
		if v, ok := msg["score"]; ok {
			if f, ok := toFloat64(v); ok {
				mqttMsg.Score = &f
			}
		} else if v, ok := msg["Score"]; ok {
			if f, ok := toFloat64(v); ok {
				mqttMsg.Score = &f
			}
		}
		if v, ok := msg["direction"].(string); ok {
			mqttMsg.Direction = &v
		} else if v, ok := msg["Direction"].(string); ok {
			mqttMsg.Direction = &v
		}
		if v, ok := msg["origin"].(string); ok {
			mqttMsg.Origin = v
		}

		// For ADVERT packets with known coordinates, enforce geo_filter before
		// storing anything — drop the entire message if outside the area.
		if decoded.Header.PayloadTypeName == "ADVERT" && decoded.Payload.PubKey != "" {
			ok, reason := ValidateAdvert(&decoded.Payload)
			if !ok {
				log.Printf("MQTT [%s] skipping corrupted ADVERT: %s", tag, reason)
				return
			}
			// Signature validation: drop adverts with invalid ed25519 signatures
			if validateSigs && decoded.Payload.SignatureValid != nil && !*decoded.Payload.SignatureValid {
				hash := ComputeContentHash(rawHex)
				truncPK := decoded.Payload.PubKey
				if len(truncPK) > 16 {
					truncPK = truncPK[:16]
				}
				log.Printf("MQTT [%s] DROPPED invalid signature: hash=%s name=%s observer=%s pubkey=%s",
					tag, hash, sanitizeLogString(decoded.Payload.Name), sanitizeLogString(firstNonEmpty(mqttMsg.Origin, observerID)), truncPK)
				store.InsertDroppedPacket(&DroppedPacket{
					Hash:         hash,
					RawHex:       rawHex,
					Reason:       "invalid signature",
					ObserverID:   observerID,
					ObserverName: mqttMsg.Origin,
					NodePubKey:   decoded.Payload.PubKey,
					NodeName:     decoded.Payload.Name,
				})
				return
			}
			foreign := false
			if !NodePassesGeoFilter(decoded.Payload.Lat, decoded.Payload.Lon, cfg.GeoFilter) {
				if cfg.ForeignAdverts.IsDropMode() {
					return
				}
				foreign = true
				lat, lon := 0.0, 0.0
				if decoded.Payload.Lat != nil {
					lat = *decoded.Payload.Lat
				}
				if decoded.Payload.Lon != nil {
					lon = *decoded.Payload.Lon
				}
				truncPK := decoded.Payload.PubKey
				if len(truncPK) > 16 {
					truncPK = truncPK[:16]
				}
				log.Printf("MQTT [%s] foreign advert: node=%s name=%s lat=%.4f lon=%.4f observer=%s",
					tag, truncPK, sanitizeLogString(decoded.Payload.Name), lat, lon, sanitizeLogString(firstNonEmpty(mqttMsg.Origin, observerID)))
			}
			pktData := BuildPacketData(mqttMsg, decoded, observerID, region, regionKeys, &store.scopeSupport)
			pktData.Foreign = foreign
			isNew, err := store.InsertTransmission(pktData)
			if err != nil {
				log.Printf("MQTT [%s] db insert error: %v", tag, err)
			}
			role := advertRole(decoded.Payload.Flags)
			// #1048: every copy refreshes last_seen; only an advert newer
			// than the newest applied one changes name/role/position. A
			// failed insert leaves isNew unknown, so the timestamp alone
			// decides then.
			decision, uerr := store.UpsertAdvertNode(decoded.Payload.PubKey, decoded.Payload.Name, role, decoded.Payload.Lat, decoded.Payload.Lon, pktData.Timestamp, decoded.Payload.Timestamp, isNew || err != nil)
			if uerr != nil {
				log.Printf("MQTT [%s] node upsert error: %v", tag, uerr)
			} else {
				// #1389: the hidden trial log notes who heard it (a no-op
				// unless the trial is on).
				store.noteSilenceHeardBy(decoded.Payload.PubKey, pktData.ObserverID, pktData.Timestamp)
			}
			if foreign {
				if err := store.MarkNodeForeign(decoded.Payload.PubKey); err != nil {
					log.Printf("MQTT [%s] mark foreign error: %v", tag, err)
				}
			}
			// #789 M2a: a new advert with a verified signature may prove
			// an owner antenna-height claim.
			store.antennaClaims.observeAdvert(&decoded.Payload, pktData.Hash, isNew && err == nil)
			// #1018 M1: a new, verified companion advert may prove a
			// sign-in.
			store.accounts.observeAdvert(&decoded.Payload, pktData.Hash, isNew && err == nil)
			// #1018 M2a: a stored repeater or room advert that the node
			// write applied (#1050: new, and newer than the last applied
			// one) may prove a node link.
			store.accounts.observeLinkAdvert(&decoded.Payload, pktData.Hash, isNew && err == nil && uerr == nil && decision.applied())
			if isNew {
				if err := store.IncrementAdvertCount(decoded.Payload.PubKey); err != nil {
					log.Printf("MQTT [%s] advert count error: %v", tag, err)
				}
			}
			// Update telemetry if present in advert
			if decoded.Payload.BatteryMv != nil || decoded.Payload.TemperatureC != nil {
				if err := store.UpdateNodeTelemetry(decoded.Payload.PubKey, decoded.Payload.BatteryMv, decoded.Payload.TemperatureC); err != nil {
					log.Printf("MQTT [%s] node telemetry update error: %v", tag, err)
				}
			}
			// Update default_scope when advert carries a matched transport scope (#899, #1534)
			if shouldUpdateDefaultScope(pktData) {
				if err := store.UpdateNodeDefaultScope(decoded.Payload.PubKey, pktData.ScopeName); err != nil {
					log.Printf("MQTT [%s] node default_scope update error: %v", tag, err)
				}
			}
		} else {
			// Non-ADVERT packets: store normally (routing/channel messages from
			// in-area observers are relevant regardless of relay hop origin).
			pktData := BuildPacketData(mqttMsg, decoded, observerID, region, regionKeys, &store.scopeSupport)
			if _, err := store.InsertTransmission(pktData); err != nil {
				log.Printf("MQTT [%s] db insert error: %v", tag, err)
			}
		}

		// Upsert observer
		if observerID != "" {
			origin, _ := msg["origin"].(string)
			// Use effective region: payload > topic > source config (#788)
			effectiveRegion := region
			if mqttMsg.Region != "" {
				effectiveRegion = mqttMsg.Region
			}
			// Same as the status-path call above: observer.last_seen is ingest
			// time, not envelope time. Per-packet rxTime (stored in observations
			// via InsertTransmission) still uses envelope time. See #1465.
			if err := store.UpsertObserverAt(observerID, origin, effectiveRegion, nil, ""); err != nil {
				log.Printf("MQTT [%s] observer upsert error: %v", tag, err)
			}
		}

		return
	}

	// Format 2: Companion bridge channel message (meshcore/message/channel/<n>)
	if strings.HasPrefix(topic, "meshcore/message/channel/") {
		text, _ := msg["text"].(string)
		if text == "" {
			return
		}

		channelIdx := ""
		if len(parts) >= 4 {
			channelIdx = parts[3]
		}
		if ci, ok := msg["channel_idx"]; ok {
			channelIdx = fmt.Sprintf("%v", ci)
		}

		// Extract sender from "Name: message" format
		sender := ""
		if idx := strings.Index(text, ": "); idx > 0 && idx < 50 {
			sender = text[:idx]
		}

		channelName := fmt.Sprintf("ch%s", channelIdx)

		// Build decoded JSON matching Node.js CHAN format
		channelMsg := map[string]interface{}{
			"type":    "CHAN",
			"channel": channelName,
			"text":    text,
			"sender":  sender,
		}
		if st, ok := msg["sender_timestamp"]; ok {
			channelMsg["sender_timestamp"] = st
		}

		decodedJSON, _ := json.Marshal(channelMsg)

		ingestNow := time.Now().UTC().Format(time.RFC3339)
		hashInput := fmt.Sprintf("ch:%s:%s:%s", channelIdx, text, ingestNow)
		h := sha256.Sum256([]byte(hashInput))
		hash := hex.EncodeToString(h[:])[:16]

		var snr, rssi, score *float64
		var direction *string
		if v, ok := msg["SNR"]; ok {
			if f, ok := toFloat64(v); ok {
				snr = &f
			}
		} else if v, ok := msg["snr"]; ok {
			if f, ok := toFloat64(v); ok {
				snr = &f
			}
		}
		if v, ok := msg["RSSI"]; ok {
			if f, ok := toFloat64(v); ok {
				rssi = &f
			}
		} else if v, ok := msg["rssi"]; ok {
			if f, ok := toFloat64(v); ok {
				rssi = &f
			}
		}
		if v, ok := msg["score"]; ok {
			if f, ok := toFloat64(v); ok {
				score = &f
			}
		} else if v, ok := msg["Score"]; ok {
			if f, ok := toFloat64(v); ok {
				score = &f
			}
		}
		if v, ok := msg["direction"].(string); ok {
			direction = &v
		} else if v, ok := msg["Direction"].(string); ok {
			direction = &v
		}

		pktData := &PacketData{
			Timestamp:    ingestNow, // #1370 (counters #1233): server ingest time, not envelope rxTime
			ObserverID:   "companion",
			ObserverName: "L1 Pro (BLE)",
			SNR:          snr,
			RSSI:         rssi,
			Score:        score,
			Direction:    direction,
			Hash:         hash,
			RouteType:    1, // FLOOD
			PayloadType:  5, // GRP_TXT
			PathJSON:     "[]",
			DecodedJSON:  string(decodedJSON),
			ChannelHash:  channelName, // fast channel queries (#762)
		}

		if _, err := store.InsertTransmission(pktData); err != nil {
			log.Printf("MQTT [%s] channel insert error: %v", tag, err)
		}

		// Note: we intentionally do NOT create a node entry for channel message senders.
		// Channel messages don't carry the sender's real pubkey, so any entry we create
		// would use a synthetic key ("sender-<name>") that doesn't match the real pubkey
		// used for claiming/health lookups. The node will get a proper entry when it
		// sends an advert. See issue #665.

		log.Print(formatChannelMessageLog(tag, channelIdx, firstNonEmpty(sender, "unknown")))
		return
	}

	// Format 2b: Companion bridge direct message (meshcore/message/direct/<id>)
	if strings.HasPrefix(topic, "meshcore/message/direct/") {
		text, _ := msg["text"].(string)
		if text == "" {
			return
		}

		sender := ""
		if idx := strings.Index(text, ": "); idx > 0 && idx < 50 {
			sender = text[:idx]
		}

		dm := map[string]interface{}{
			"type":   "DM",
			"text":   text,
			"sender": sender,
		}
		if st, ok := msg["sender_timestamp"]; ok {
			dm["sender_timestamp"] = st
		}

		decodedJSON, _ := json.Marshal(dm)

		ingestNow := time.Now().UTC().Format(time.RFC3339)
		hashInput := fmt.Sprintf("dm:%s:%s", text, ingestNow)
		h := sha256.Sum256([]byte(hashInput))
		hash := hex.EncodeToString(h[:])[:16]

		var snr, rssi, score *float64
		var direction *string
		if v, ok := msg["SNR"]; ok {
			if f, ok := toFloat64(v); ok {
				snr = &f
			}
		} else if v, ok := msg["snr"]; ok {
			if f, ok := toFloat64(v); ok {
				snr = &f
			}
		}
		if v, ok := msg["RSSI"]; ok {
			if f, ok := toFloat64(v); ok {
				rssi = &f
			}
		} else if v, ok := msg["rssi"]; ok {
			if f, ok := toFloat64(v); ok {
				rssi = &f
			}
		}
		if v, ok := msg["score"]; ok {
			if f, ok := toFloat64(v); ok {
				score = &f
			}
		} else if v, ok := msg["Score"]; ok {
			if f, ok := toFloat64(v); ok {
				score = &f
			}
		}
		if v, ok := msg["direction"].(string); ok {
			direction = &v
		} else if v, ok := msg["Direction"].(string); ok {
			direction = &v
		}

		pktData := &PacketData{
			Timestamp:    ingestNow, // #1370 (counters #1233): server ingest time, not envelope rxTime
			ObserverID:   "companion",
			ObserverName: "L1 Pro (BLE)",
			SNR:          snr,
			RSSI:         rssi,
			Score:        score,
			Direction:    direction,
			Hash:         hash,
			RouteType:    1, // FLOOD
			PayloadType:  2, // TXT_MSG
			PathJSON:     "[]",
			DecodedJSON:  string(decodedJSON),
		}

		if _, err := store.InsertTransmission(pktData); err != nil {
			log.Printf("MQTT [%s] DM insert error: %v", tag, err)
		}

		log.Print(formatDirectMessageLog(tag, firstNonEmpty(sender, "unknown")))
		return
	}
}

func toFloat64(v interface{}) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	case string:
		s := strings.TrimSpace(n)
		s = stripUnitSuffix(s)
		f, err := strconv.ParseFloat(s, 64)
		return f, err == nil
	case uint:
		return float64(n), true
	case uint64:
		return float64(n), true
	default:
		return 0, false
	}
}

// unitSuffixes lists common RF/signal unit suffixes to strip before parsing.
var unitSuffixes = []string{"dBm", "dB", "mW", "km", "mi", "m"}

// stripUnitSuffix removes a trailing unit suffix (case-insensitive) from a
// numeric string so that values like "-110dBm" can be parsed as float64.
func stripUnitSuffix(s string) string {
	lower := strings.ToLower(s)
	for _, suffix := range unitSuffixes {
		if strings.HasSuffix(lower, strings.ToLower(suffix)) {
			return strings.TrimSpace(s[:len(s)-len(suffix)])
		}
	}
	return s
}

// extractObserverMeta extracts hardware metadata from an MQTT status message.
// Casts battery_mv and uptime_secs to integers (they're always whole numbers).
func extractObserverMeta(msg map[string]interface{}) *ObserverMeta {
	meta := &ObserverMeta{}
	hasData := false

	if v, ok := msg["model"].(string); ok && v != "" {
		meta.Model = &v
		hasData = true
	}
	if v, ok := msg["firmware"].(string); ok && v != "" {
		meta.Firmware = &v
		hasData = true
	}
	if v, ok := msg["firmware_version"].(string); ok && v != "" {
		meta.Firmware = &v
		hasData = true
	}
	if v, ok := msg["client_version"].(string); ok && v != "" {
		meta.ClientVersion = &v
		hasData = true
	}
	if v, ok := msg["clientVersion"].(string); ok && v != "" {
		meta.ClientVersion = &v
		hasData = true
	}
	if v, ok := msg["radio"].(string); ok && v != "" {
		meta.Radio = &v
		hasData = true
	}

	// Stats fields may be nested under a "stats" object or at top level.
	// Try nested first, fall back to top-level for backward compatibility.
	stats, _ := msg["stats"].(map[string]interface{})

	if v := nestedOrTopLevel(stats, msg, "battery_mv"); v != nil {
		if f, ok := toFloat64(v); ok {
			iv := int(math.Round(f))
			meta.BatteryMv = &iv
			hasData = true
		}
	}
	if v := nestedOrTopLevel(stats, msg, "uptime_secs"); v != nil {
		if f, ok := toFloat64(v); ok {
			iv := int64(math.Round(f))
			meta.UptimeSecs = &iv
			hasData = true
		}
	}
	if v := nestedOrTopLevel(stats, msg, "noise_floor"); v != nil {
		if f, ok := toFloat64(v); ok {
			meta.NoiseFloor = &f
			hasData = true
		}
	}
	if v := nestedOrTopLevel(stats, msg, "tx_air_secs"); v != nil {
		if f, ok := toFloat64(v); ok {
			iv := int(math.Round(f))
			meta.TxAirSecs = &iv
			hasData = true
		}
	}
	if v := nestedOrTopLevel(stats, msg, "rx_air_secs"); v != nil {
		if f, ok := toFloat64(v); ok {
			iv := int(math.Round(f))
			meta.RxAirSecs = &iv
			hasData = true
		}
	}
	if v := nestedOrTopLevel(stats, msg, "recv_errors"); v != nil {
		if f, ok := toFloat64(v); ok {
			iv := int(math.Round(f))
			meta.RecvErrors = &iv
			hasData = true
		}
	}
	if v := nestedOrTopLevel(stats, msg, "packets_sent"); v != nil {
		if f, ok := toFloat64(v); ok {
			iv := int(math.Round(f))
			meta.PacketsSent = &iv
			hasData = true
		}
	}
	// Observer firmware emits packets_received. Keep the legacy packets_recv
	// spelling authoritative when present, including an explicit zero or null.
	if v := nestedOrTopLevel(stats, msg, "packets_recv", "packets_received"); v != nil {
		if f, ok := toFloat64(v); ok {
			iv := int(math.Round(f))
			meta.PacketsRecv = &iv
			hasData = true
		}
	}

	// Issue #1290: firmware 1.16 publishes a `repeat` flag at the top
	// level of the /status JSON (MQTTMessageBuilder.cpp:58 — see
	// agessaman/MeshCore mqtt-bridge-implementation-flex). Accept
	// either a boolean or a case-insensitive `on|off|true|false|1|0`
	// string. Missing field → leave CanRelay nil; the writer preserves
	// the prior column value (default 1, back-compat).
	if v, ok := msg["repeat"]; ok && v != nil {
		switch t := v.(type) {
		case bool:
			b := t
			meta.CanRelay = &b
			hasData = true
		case string:
			s := strings.ToLower(strings.TrimSpace(t))
			switch s {
			case "on", "true", "1", "yes":
				b := true
				meta.CanRelay = &b
				hasData = true
			case "off", "false", "0", "no":
				b := false
				meta.CanRelay = &b
				hasData = true
			}
		case float64:
			b := t != 0
			meta.CanRelay = &b
			hasData = true
		}
	}

	// Issue #1247: the device's own role ("exitnode"). Unlike the strings
	// above, present-but-empty is not missing: `"role": ""` withdraws the
	// role, while a message without the key keeps the stored one. A value
	// that is not a string (null, a number) counts as missing.
	if v, ok := msg["role"].(string); ok {
		r := strings.TrimSpace(v)
		meta.Role = &r
		hasData = true
	}

	if !hasData {
		return nil
	}
	return meta
}

// roleFromItsSource drops a status's role when it may not decide the
// stored one. A Scout says "exitnode" only on MeshView's own connection; on
// a connection to another service the firmware reports what it is built
// into ("repeater", "room_server", "companion"), and a second slot that
// points at MeshView sends no role. So, with the gateway on and
// gateway.sources listing MeshView's sources, a status through any other
// source keeps the stored role unless it says "exitnode" (any case) or "",
// and a device can always withdraw the mark itself. Without the gateway, or
// with no sources listed, every source counts as before.
func roleFromItsSource(meta *ObserverMeta, cfg *Config, source string) *ObserverMeta {
	if meta == nil || meta.Role == nil || !cfg.GatewayEnabled() || len(cfg.Gateway.Sources) == 0 || cfg.Gateway.HasSource(source) {
		return meta
	}
	if r := *meta.Role; r == "" || strings.EqualFold(r, "exitnode") {
		return meta
	}
	meta.Role = nil
	return meta
}

// nestedOrTopLevel looks up each key in priority order, preferring the nested
// map over the top-level map for that key. A present null counts as a match.
func nestedOrTopLevel(nested, toplevel map[string]interface{}, keys ...string) interface{} {
	for _, key := range keys {
		if v, ok := nested[key]; ok {
			return v
		}
		if v, ok := toplevel[key]; ok {
			return v
		}
	}
	return nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// resolveRxTime returns the observer receive-time for a packet, taken from
// the MQTT envelope's "timestamp" field. Falls back to ingest time only when
// the field is missing, unparseable, or implausibly in the future (a
// clock-skewed observer). Result is always RFC3339 UTC.
//
// The envelope timestamp is stamped by the uploader when the radio receives
// the frame, not when the MQTT message is published — so a buffered packet
// uploaded hours late still carries its true receive time. Using ingest time
// (time.Now()) here mis-dated such packets by the upload delay.
//
// The returned naiveSkewSec is 0 unless a naive (zone-less) timestamp had to
// be clamped because it was off from server-now by >15min — in which case it
// is the signed offset in seconds (negative = observer behind UTC, positive =
// ahead). Caller records this via Store.RecordNaiveSkew so the UI can flag
// the observer (#1478).
func resolveRxTime(msg map[string]interface{}, tag string) (string, int64) {
	now := time.Now().UTC()
	raw, _ := msg["timestamp"].(string)
	if raw == "" {
		return now.Format(time.RFC3339), 0
	}
	t, naive, err := parseEnvelopeTime(raw)
	if err != nil {
		log.Printf("MQTT [%s] unparseable timestamp %q, using ingest time", tag, raw)
		return now.Format(time.RFC3339), 0
	}
	// Hard reject: > 14h ahead is a genuine clock error (UTC+14 is the maximum
	// standard offset, so nothing valid should be further ahead than that).
	if t.After(now.Add(14 * time.Hour)) {
		log.Printf("MQTT [%s] future timestamp %q, using ingest time", tag, raw)
		return now.Format(time.RFC3339), 0
	}
	// Hard reject: > 30 days in the past is an RTC-reset node reporting a
	// factory date (e.g. 2020-01-01). No legitimate buffered upload is that
	// stale.
	if t.Before(now.Add(-30 * 24 * time.Hour)) {
		log.Printf("MQTT [%s] stale timestamp %q (>30d old), using ingest time", tag, raw)
		return now.Format(time.RFC3339), 0
	}
	// Symmetric naive-timestamp clamp (issue #1463). Naive (zone-less) ISO
	// values from observers in non-UTC zones are parsed as-if UTC, leaving a
	// residual offset equal to the observer's UTC offset:
	//   - UTC+N observer → value appears N hours in the future
	//   - UTC-N observer → value appears N hours in the past
	// The past case was silently stored verbatim, poisoning last_seen and
	// rendering UTC-N observers perpetually "Stale" in the UI. Collapse any
	// naive value more than 15 min off server-now to now() — well-behaved
	// observers (Z-suffixed or explicit offset) are untouched regardless of
	// skew so legitimate buffered uploads remain accurate.
	const naiveTolerance = 15 * time.Minute
	if naive {
		signed := t.Sub(now) // signed: positive = ahead, negative = behind
		abs := signed
		if abs < 0 {
			abs = -abs
		}
		if abs > naiveTolerance {
			// Issue #1478: surface to UI via RecordNaiveSkew (called by handler).
			// Per-message log was silenced in #1479 — chip + banner in the UI
			// replace it.
			deltaSec := int64(signed / time.Second)
			return now.Format(time.RFC3339), deltaSec
		}
	}
	// Legacy soft clamp for zone-aware near-future values: any value ahead of
	// now is from a slightly skewed observer clock — collapse to now so we
	// don't render ⚠️ in the UI for live packets from those nodes.
	if t.After(now) {
		return now.Format(time.RFC3339), 0
	}
	return t.UTC().Format(time.RFC3339), 0
}

// parseEnvelopeTime parses the MQTT envelope timestamp. Two on-wire forms
// occur: zone-aware ISO8601 (RFC3339), and a naive local-clock ISO string
// with no zone (python datetime.isoformat()). Zone-aware layouts are tried
// first; naive layouts are assumed UTC but the caller is informed via the
// returned `naive` flag so it can apply a symmetric clamp (see issue #1463).
func parseEnvelopeTime(s string) (time.Time, bool, error) {
	// Zone-aware first — RFC3339 demands Z or ±HH:MM.
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, false, nil
	}
	for _, layout := range []string{
		"2006-01-02T15:04:05.999999", // python isoformat w/ microseconds
		"2006-01-02T15:04:05",        // naive ISO
	} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true, nil
		}
	}
	return time.Time{}, false, fmt.Errorf("unrecognized timestamp layout: %q", s)
}

// deriveHashtagChannelKey derives an AES-128 key from a channel name.
// Same algorithm as Node.js: SHA-256(channelName) → first 32 hex chars (16 bytes).
func deriveHashtagChannelKey(channelName string) string {
	h := sha256.Sum256([]byte(channelName))
	return hex.EncodeToString(h[:16])
}

// builtinChannelKeys returns channel keys that are part of the MeshCore firmware
// defaults and should always be available, regardless of the rainbow file or config.
// Adding new entries here is the right move when a key is part of the protocol spec
// (not a community-named hashtag channel).
func builtinChannelKeys() map[string]string {
	return map[string]string{
		// Default Public channel — well-known PSK from the MeshCore companion
		// protocol spec. Channel-hash byte = 0x11.
		"Public": "8b3387e9c5cdea6ac9e5edbaa115cd72",
	}
}

// loadChannelKeys loads channel decryption keys from config and/or a JSON file.
// Merge priority: builtin (lowest) → rainbow → derived from hashChannels → explicit config (highest).
func loadChannelKeys(cfg *Config, configPath string) map[string]string {
	keys := make(map[string]string)

	// 0. Built-in firmware-default keys (lowest priority — overridable by everything else)
	for k, v := range builtinChannelKeys() {
		keys[k] = v
	}

	// 1. Rainbow table keys
	keysPath := os.Getenv("CHANNEL_KEYS_PATH")
	if keysPath == "" {
		keysPath = cfg.ChannelKeysPath
	}
	if keysPath == "" {
		keysPath = filepath.Join(filepath.Dir(configPath), "channel-rainbow.json")
	}

	rainbowCount := 0
	if data, err := os.ReadFile(keysPath); err == nil {
		var fileKeys map[string]string
		if err := json.Unmarshal(data, &fileKeys); err == nil {
			for k, v := range fileKeys {
				keys[k] = v
			}
			rainbowCount = len(fileKeys)
			log.Printf("Loaded %d channel keys from %s", rainbowCount, keysPath)
		} else {
			log.Printf("Warning: failed to parse channel keys file %s: %v", keysPath, err)
		}
	}

	// 2. Derived keys from hashChannels (middle priority)
	derivedCount := 0
	for _, raw := range cfg.HashChannels {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		channelName := trimmed
		if !strings.HasPrefix(channelName, "#") {
			channelName = "#" + channelName
		}
		// Skip if explicit config already has this key
		if _, exists := cfg.ChannelKeys[channelName]; exists {
			continue
		}
		keys[channelName] = deriveHashtagChannelKey(channelName)
		derivedCount++
	}
	if derivedCount > 0 {
		log.Printf("[channels] %d derived from hashChannels", derivedCount)
	}

	// 3. Explicit config keys (highest priority — overrides rainbow + derived)
	for k, v := range cfg.ChannelKeys {
		normalized := normalizeChannelName(k)
		if normalized != k {
			log.Printf("[channels] Normalizing known channel key %q → %q for display", k, normalized)
		}
		// Detect config collision: if both "public" and "Public" are present,
		// the normalized key collides. Resolve deterministically: prefer the
		// canonical (already-normalized) form over the lowercase variant.
		if _, dupe := keys[normalized]; dupe {
			// If the incoming key IS the canonical form, it wins (overwrite).
			// If the incoming key is a non-canonical form (e.g., "public"), keep existing.
			if k == normalized {
				log.Printf("[channels] Resolving duplicate %q: canonical form wins over non-canonical", normalized)
				keys[normalized] = v
			} else {
				log.Printf("[channels] WARNING: duplicate channel key %q — config has %q normalizing to %q, keeping canonical value", normalized, k, normalized)
			}
		} else {
			keys[normalized] = v
		}
	}

	return keys
}

// loadRegionKeys derives one HMAC key per configured region scope. The
// names come from regions.Load, so the inline hashRegions list and the
// optional hashRegionsPath file are merged, normalized and deduplicated by
// the same code the server reads its configured set with — the two
// processes cannot disagree about which scopes are configured.
//
// An unusable hashRegionsPath returns the error together with keys derived
// from the inline list alone: startup logs it and carries on, while
// hotKeys.reload propagates it so a live reload keeps the previous keys.
func loadRegionKeys(cfg *Config, configPath string) (map[string][]byte, error) {
	res, err := regions.Load(cfg.HashRegions, cfg.HashRegionsPath, configPath, log.Printf)
	keys := make(map[string][]byte, len(res.Names))
	for _, name := range res.Names {
		keys[name] = regions.Key(name)
	}
	if len(keys) > 0 {
		log.Printf("[regions] %d region key(s) loaded", len(keys))
	}
	return keys, err
}

// matchScope performs one HMAC-SHA256 per effective region, including any
// admin-approved overlay names. Deployments using hashRegionsPath may have
// ~1100 names, and approval adds at most regions.MaxApprovedScopes more. Cost
// is linear in the region count: BenchmarkMatchScopeApprovalCap measured
// ~0.62 ms and ~8,650 allocations per scoped packet at 1,100 regions, and
// ~0.71 ms at 1,228 (i7-1260P). Approval adds no database I/O here.
//
// code1 is only 16 bits (65534 usable values after the 0x0000/0xFFFF
// remap), so with enough configured regions a *different*, unrelated
// region's HMAC can coincidentally also produce the packet's real code1
// (birthday-paradox collision — expected rate ≈ len(regionKeys)/65534
// per packet). Silently returning the first map-iteration match would
// make the guess a coin flip between the true region and the collider,
// and Go's randomized map order means the same ambiguous packet could
// even resolve differently across ingestor restarts. Instead we scan
// every region and only return a name when exactly one matches; two or
// more matches means the code1 doesn't uniquely identify a region for
// this payload, so we report unknown-scoped ("") rather than guess.
func matchScope(regionKeys map[string][]byte, payloadType byte, payloadRaw []byte, code1 string) string {
	return labelObservedScope(regionKeys, payloadType, payloadRaw, code1, nil, nil)
}

// labelObservedScope changes only the stored analytics label. Candidate
// matching remains identical, including the compatibility path for backfills.
// Non-nil matchedLabels supplies preselected synthetic metadata in tests;
// production always takes the direct candidate-matching call.
func labelObservedScope(regionKeys map[string][]byte, payloadType byte, payloadRaw []byte, code1 string, support *regions.ScopeSupport, matchedLabels []string) string {
	var choice regions.SupportChoice
	var collect func(string)
	if support != nil {
		collect = func(name string) { choice.Add(support, name) }
	}
	var match string
	var matchCount int
	if matchedLabels == nil {
		match, matchCount = matchScopeCandidates(regionKeys, payloadType, payloadRaw, code1, collect)
	} else {
		matchCount = len(matchedLabels)
		for _, name := range matchedLabels {
			match = name
			if collect != nil && matchCount > 1 {
				collect(name)
			}
		}
	}
	if matchCount > 1 {
		if name := choice.Name(); name != "" {
			return name
		}
		log.Printf("[regions] ambiguous scope match for code1=%s: %d regions collide (including %q) — reporting unknown-scoped instead of guessing", code1, matchCount, match)
		return ""
	}
	return match
}

// matchScopeDetail is matchScope without the decision: it returns the last
// region whose HMAC produced code1 and how many regions did. Callers that
// only want the name use matchScope; the #380 decode backfill needs the count
// so it can report an abstention separately from "no region matched", without
// changing what ingest stores.
func matchScopeDetail(regionKeys map[string][]byte, payloadType byte, payloadRaw []byte, code1 string) (string, int) {
	return matchScopeCandidates(regionKeys, payloadType, payloadRaw, code1, nil)
}

func matchScopeCandidates(regionKeys map[string][]byte, payloadType byte, payloadRaw []byte, code1 string, candidate func(string)) (string, int) {
	if code1 == "0000" || len(regionKeys) == 0 || len(payloadRaw) == 0 {
		return "", 0
	}
	var match string
	matchCount := 0
	for name, key := range regionKeys {
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte{payloadType})
		mac.Write(payloadRaw)
		hmacBytes := mac.Sum(nil)
		code := uint16(hmacBytes[0]) | uint16(hmacBytes[1])<<8
		if code == 0 {
			code = 1
		} else if code == 0xFFFF {
			code = 0xFFFE
		}
		codeBytes := [2]byte{byte(code & 0xFF), byte(code >> 8)}
		if strings.ToUpper(hex.EncodeToString(codeBytes[:])) == code1 {
			// Most frames have at most one candidate and need no support
			// membership lookup. On the second match, include the first.
			if candidate != nil && matchCount > 0 {
				if matchCount == 1 {
					candidate(match)
				}
				candidate(name)
			}
			match = name
			matchCount++
		}
	}
	return match, matchCount
}

// Version info (set via ldflags)
var version = "dev"

func init() {
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println("corescope-ingestor", version)
		os.Exit(0)
	}
}

// handleNeighborsReport ingests an observer /neighbors report (#1865) and
// records CONFIRMED region scopes into nodes.configured_scope:
//   - the observer's own scopes from `self`, keyed by origin_id (the observer
//     node pubkey), which need no OTA query and are always trusted; and
//   - each neighbor whose OTA scope query returned status=="responded".
//
// Per the report contract: neighbors with any other status (e.g. "timeout")
// are skipped — a failed query is NOT evidence the scopes were cleared — and a
// missing neighbor is never a signal (the report is 10 KB-capped and truncates
// by ordering, so absent != gone). Report pubkeys are uppercase; nodes.public_key
// is lowercase hex, so keys are lowercased before the UPDATE. Unknown neighbors
// are a no-op (the UPDATE matches no row) until a later advert creates the node.
//
// #337 bounds the report as untrusted input before any of that: node public
// keys must be full 64-char hex (normalizeNodePubkey — lowercased, never
// truncated, so identity is preserved), scope strings over
// maxReportScopeBytes are dropped as evidence, status strings over
// maxReportStatusBytes are dropped, the neighbor array is capped at
// maxReportNeighbors, and normalizeReportTS rejects any timestamp more than
// maxReportFutureSkew ahead of now. None of that authenticates the publisher:
// anyone able to publish on this topic can claim any origin_id and any
// neighbor set, and a well-formed key or an in-window timestamp proves nothing
// about ownership. See the trust model in neighbor_report_bounds.go.
func handleNeighborsReport(store *Store, tag string, observerID string, msg map[string]interface{}) {
	reportedAt, _ := msg["timestamp"].(string)
	// #7 / default_scope follow-up: both UpdateNodeConfiguredScope and
	// UpdateNodeDefaultScopeConfirmed reject any report whose timestamp is
	// missing or unparseable outright, so an out-of-order/undated report can
	// never overwrite newer confirmed evidence of either kind. Log that
	// exactly once per report here (not once per self/neighbor write below,
	// which would spam the log on a report with many entries, and not inside
	// either store method, which would double the line for a single bad
	// report) regardless of whether this particular report actually carried
	// self.scopes, self.default_scope, or any neighbor entry at all -- an
	// invalid envelope timestamp is itself a signal worth surfacing (the
	// observer's firmware/clock is misbehaving), independent of payload
	// content, and unconditionally checking it here is far cheaper than
	// inspecting the report body first to decide whether to log. This does
	// not mean the rest of the report's data is discarded -- TouchObserver-
	// NeighborsReport, ReplaceObserverNeighbors, and RecordObserverNeighbor-
	// Metrics already have their own pre-existing guards against a blank
	// timestamp -- and it says nothing about the rest of the report either;
	// it only means these two specific evidence types were ignored.
	//
	// #337 adds a second rejection reason to the same once-per-report line:
	// a timestamp that parses but sits more than maxReportFutureSkew ahead of
	// now. The two are different observer faults (a broken serializer vs. a
	// wrong clock), so the line names which one it saw, but the
	// once-per-report discipline and the trailing "configured-scope and
	// default-scope evidence ignored" wording are unchanged.
	if normalizeReportTS(reportedAt) == "" {
		reason := "invalid/missing"
		if t, ok := parseReportTS(reportedAt); ok && reportTSTooFarAhead(t) {
			reason = "far-future"
		}
		log.Printf("MQTT [%s] neighbors report from observer %.8s: %s timestamp %q; configured-scope and default-scope evidence ignored", tag, observerID, reason, reportedAt)
	}

	// #1865 follow-up: record that this observer sends /neighbors reports
	// at all, regardless of whether self/neighbors below carry usable scope
	// evidence. Lets the UI identify which observers have the opt-in
	// firmware feature enabled.
	if err := store.TouchObserverNeighborsReport(observerID, reportedAt); err != nil {
		log.Printf("MQTT [%s] neighbors report touch error for observer %.8s: %v", tag, observerID, err)
	}

	// self: the observer's own configured scopes, keyed by origin_id.
	//
	// #337: origin_id is validated as a full node public key before either
	// self write. It was previously only lowercased and checked non-empty, so
	// a malformed value reached two conditional-UPDATE transactions that
	// could never match a row. Observers whose MQTT topic id is not a public
	// key at all are real (the CI fixture carries one named "kpabap"), and
	// origin_id falls back to that id when the payload omits it — so an
	// invalid fallback is an expected, silent no-op, exactly as before. Only
	// an origin_id the publisher actually SENT and got wrong is worth a log
	// line, and it shares the report's single line below rather than adding
	// one per report from every non-pubkey observer.
	rawOriginID, originSent := msg["origin_id"].(string)
	if !originSent || rawOriginID == "" {
		rawOriginID = observerID
		originSent = false
	}
	originID, originValid := normalizeNodePubkey(rawOriginID)
	droppedBadKey, droppedLongScope, droppedLongStatus := 0, 0, 0
	if self, ok := msg["self"].(map[string]interface{}); ok && originValid {
		if sc, ok := self["scopes"].(string); ok {
			// #337: UpdateNodeConfiguredScope refuses an oversized list on
			// its own; counted here so the refusal reaches the summary line.
			// self.scopes comes from the observer's local config, not the
			// air, so the MAX_PACKET_PAYLOAD derivation does not cover it and
			// an operator over the bound needs to be told.
			if reportScopeTooLong(sc) {
				droppedLongScope++
			}
			if err := store.UpdateNodeConfiguredScope(originID, sc, reportedAt); err != nil {
				log.Printf("MQTT [%s] neighbors self scope error: %v", tag, err)
			}
		}
		// #1865 follow-up: self.default_scope (added to the firmware's
		// /neighbors report 2026-07-29) is a direct self-report of the
		// region this node floods to by default -- concrete evidence, same
		// trust level as self.scopes above, distinct from the packet-
		// inferred default_scope UpdateNodeDefaultScope sets elsewhere.
		if ds, ok := self["default_scope"].(string); ok {
			if err := store.UpdateNodeDefaultScopeConfirmed(originID, ds, reportedAt); err != nil {
				log.Printf("MQTT [%s] neighbors self default_scope error: %v", tag, err)
			}
		}
	}

	// neighbors[]: only status=="responded" carries usable scope evidence,
	// but ALL entries (including timeout) are direct (zero-hop) neighbors
	// per the observer's own firmware neighbor table -- collected below for
	// the #1865 follow-up "Direct Neighbors" panel regardless of status.
	neighbors, _ := msg["neighbors"].([]interface{})
	// #633 M0: the firmware's own neighbour count, judged against the list
	// length that ARRIVED, before the #337 cap below shortens it.
	total := reportNeighborsTotal(msg["total_neighbors"], len(neighbors))
	// #337: cap the array before allocating or iterating. The firmware's own
	// report is 10 KB-capped and already truncates by ordering, so dropping
	// the tail is the same shortening a legitimately oversized report
	// receives; a hostile publisher is bound by nothing but the broker, and
	// every surviving entry costs a conditional-UPDATE transaction plus two
	// inserts. See maxReportNeighbors for the derivation.
	droppedOverCap := 0
	if len(neighbors) > maxReportNeighbors {
		droppedOverCap = len(neighbors) - maxReportNeighbors
		neighbors = neighbors[:maxReportNeighbors]
	}
	entries := make([]ObserverNeighborEntry, 0, len(neighbors))
	for _, raw := range neighbors {
		n, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		rawPubkey, _ := n["pubkey"].(string)
		// #337: a neighbor key must be a full 64-char node public key.
		// observer_neighbors and observer_neighbor_metrics insert it verbatim
		// with no foreign key back to nodes, so a malformed key is a
		// permanent row that joins to nothing; the metrics table is
		// append-only, so it would gain one such row per report. The full key
		// is kept (lowercased, never shortened to a prefix) for every key
		// that passes.
		pubkey, ok := normalizeNodePubkey(rawPubkey)
		if !ok {
			droppedBadKey++
			continue
		}
		status, _ := n["status"].(string)
		// #337: status is publisher-controlled too. An oversized one cannot
		// be "responded", so it never reaches the evidence write below; it is
		// dropped and the neighbor kept, as for an oversized scope string.
		if reportStatusTooLong(status) {
			droppedLongStatus++
			status = ""
		}
		scopes, _ := n["scopes"].(string)
		// #337: an oversized scope string is malformed input, not evidence.
		// The neighbor itself stays — it is still a real zero-hop entry in
		// the observer's firmware neighbor table, and losing the scope query
		// must not lose the neighbor, the same rule a timeout already gets.
		// Its reported status is passed through unchanged (inventing a status
		// value here would put a string no firmware sends onto a wire-visible
		// contract) and only its scopes are dropped, which the server already
		// renders as "no scope data" (scopes == "" reads back as a nil Scopes
		// in GetObserverNeighbors).
		//
		// Critically this must NOT fall through to the status=="responded"
		// write below with an emptied scopes string: that would store a
		// "responded, zero scopes configured" row — the valid-empty state
		// #8 deliberately made distinguishable from no-evidence — on the
		// strength of a string we just rejected as unusable.
		scopeUsable := !reportScopeTooLong(scopes)
		if !scopeUsable {
			droppedLongScope++
			scopes = ""
		}
		// snr/heard_secs_ago are present regardless of scope-query status --
		// they come from the firmware's own RF neighbor table, not the OTA
		// scope query (#1865 follow-up, spotted by dborup in a live payload).
		var snr *float64
		if v, ok := n["snr"].(float64); ok {
			snr = &v
		}
		var heardSecsAgo *int
		if v, ok := n["heard_secs_ago"].(float64); ok {
			hs := int(v)
			heardSecsAgo = &hs
		}
		if status == "responded" && scopeUsable {
			if err := store.UpdateNodeConfiguredScope(pubkey, scopes, reportedAt); err != nil {
				log.Printf("MQTT [%s] neighbors scope error for %.8s: %v", tag, pubkey, err)
			}
			entries = append(entries, ObserverNeighborEntry{Pubkey: pubkey, Scopes: normalizeConfiguredScopeList(scopes), Status: status, SNR: snr, HeardSecsAgo: heardSecsAgo})
		} else {
			entries = append(entries, ObserverNeighborEntry{Pubkey: pubkey, Status: status, SNR: snr, HeardSecsAgo: heardSecsAgo})
		}
	}
	if err := store.ReplaceObserverNeighbors(observerID, entries, reportedAt, total); err != nil {
		log.Printf("MQTT [%s] neighbors replace error for observer %.8s: %v", tag, observerID, err)
	}
	if err := store.RecordObserverNeighborMetrics(observerID, entries, reportedAt); err != nil {
		log.Printf("MQTT [%s] neighbor metrics record error for observer %.8s: %v", tag, observerID, err)
	}

	// #337: one bounded line per report summarising what the bounds dropped,
	// never one line per entry -- a hostile report is exactly the case where
	// per-entry logging would turn a rejected payload into a log-volume
	// amplifier. Names only what was actually dropped, and is silent when
	// nothing was, which is every legitimate report.
	var dropped []string
	if droppedOverCap > 0 {
		dropped = append(dropped, fmt.Sprintf("%d entr(ies) over the %d cap", droppedOverCap, maxReportNeighbors))
	}
	if droppedBadKey > 0 {
		dropped = append(dropped, fmt.Sprintf("%d malformed pubkey(s)", droppedBadKey))
	}
	if droppedLongScope > 0 {
		dropped = append(dropped, fmt.Sprintf("%d oversized scope string(s)", droppedLongScope))
	}
	if droppedLongStatus > 0 {
		dropped = append(dropped, fmt.Sprintf("%d oversized status string(s)", droppedLongStatus))
	}
	if originSent && !originValid {
		dropped = append(dropped, "malformed origin_id (self block skipped)")
	}
	if len(dropped) > 0 {
		log.Printf("MQTT [%s] neighbors report from observer %.8s: bounds dropped %s", tag, observerID, strings.Join(dropped, "; "))
	}
}

// shouldUpdateDefaultScope returns true when the packet carries a transport
// scope whose region key matched (#1534). Without the ScopeName non-empty
// guard, transport-scoped adverts from non-matching regions would overwrite
// previously-correct default_scope values with the empty string.
func shouldUpdateDefaultScope(pktData *PacketData) bool {
	return pktData.IsTransportScoped && pktData.ScopeName != ""
}
