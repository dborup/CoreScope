package main

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/geofilter"
	"github.com/meshcore-analyzer/prunequeue"
	"golang.org/x/sync/singleflight"
)

// memBreakdownNote is the static accounting caveat attached to the opt-in
// /api/perf?mem=1 store memory breakdown (PerfResponse.MemoryBreakdownNote).
const memBreakdownNote = "Per-component *MB count string content + one Go string header each and are a deliberate upper bound (the header is also in the *EstimatedMB base figures). struct/index/map overhead, the neighbor graph and analytics caches are excluded, so the totals sit below goHeapInuseMB. floodTxSharePct sizes the flood-forward multiplication: each flood hop is stored as its own transmission."

// Server holds shared state for route handlers.
type Server struct {
	wire wireCache

	// accessLog is the HTTP access log (#1283); nil when it is off.
	accessLog *accessLogger

	// growth caches GET /api/analytics/growth (#1038, network_growth.go).
	growth growthCache

	// observerDaily remembers the daily observer summary's tables (#1397,
	// observer_daily.go).
	observerDaily observerDailyCache

	db        *DB
	cfg       *Config
	hub       *Hub
	store     *PacketStore // in-memory packet store (nil = fallback to DB)
	configDir string       // directory containing config.json (for write-back via PUT /api/config/geo-filter)
	startedAt time.Time
	perfStats *PerfStats
	version   string
	commit    string
	buildTime string

	// Cached runtime.MemStats to avoid stop-the-world pauses on every health check
	memStatsMu       sync.Mutex
	memStatsCache    runtime.MemStats
	memStatsCachedAt time.Time

	// Cached /api/stats response — recomputed at most once every 10s
	statsMu       sync.Mutex
	statsCache    *StatsResponse
	statsCachedAt time.Time
	// Concurrent cache misses share one rebuild (upstream #1963); see handleStats.
	statsSF singleflight.Group
	// Test-only hook called with "stats-miss" and "stats-build" as a cache
	// miss moves through handleStats. Nil in production.
	statsHook func(stage string)

	// Admits one /api/perf?mem=1 store scan at a time plus a cooldown (#371).
	perfMem perfMemLimiter

	// Throttles the log of failed GET /api/nodes/{pubkey} 404 lookups (#208).
	missingNodeLog missingNodeLookupLog

	// Shared channel proposals; built lazily from cfg/db (tests may preset).
	proposals     *channelProposalService
	proposalsOnce sync.Once

	// Owner antenna-height claims (#789 M2a); built lazily (tests may preset).
	claims     *antennaClaimService
	claimsOnce sync.Once

	// Owner accounts (#1018 M1); built lazily (tests may preset).
	accounts     *accountService
	accountsOnce sync.Once
	gateway      *gatewayService
	gatewayOnce  sync.Once
	// The admin console's sign-in; built lazily (tests may preset).
	console     *consoleService
	consoleOnce sync.Once
	// Gateway background telemetry; built lazily (tests may preset).
	gatewayTelemetry     *gatewayTelemetryService
	gatewayTelemetryOnce sync.Once
	// Gateway updates through MeshView; built lazily (tests may preset).
	gatewayUpdate     *gatewayUpdateService
	gatewayUpdateOnce sync.Once

	// Guards s.cfg.GeoFilter — read by ingest/handler goroutines, written by PUT handler
	cfgMu        sync.RWMutex
	foreignNodes *geofilter.ForeignCache // guarded by cfgMu

	// #2129: the role pills' counts under the list's identity rule. One
	// entry, keyed by what the rule depends on, so it needs no eviction cap.
	visibleRoleCounts visibleRoleCountsCache

	// Serializes concurrent PUT /api/config/geo-filter disk writes so requests
	// can't race on the .tmp file or interleave disk/memory updates.
	saveMu sync.Mutex

	// #881 moments detector; nil while moments are off (moments.go).
	moments atomic.Pointer[momentsDetector]

	// Neighbor affinity graph: background-built, with one synchronous first build.
	neighborBuildMu sync.Mutex                    // serializes initial and background builds
	neighborGraph   atomic.Pointer[NeighborGraph] // published snapshot; readers never lock
	buildGraphFn    func() *NeighborGraph         // test seam: replaces the store scan in buildNeighborGraph
	// #1036 M1: links between DAGI areas, built from the published graph
	// (dagi_links.go).
	areaLinksSnap atomic.Pointer[areaLinksSnapshot]
	// areaTrafficSnap is the last traffic walk (#1036 M3, dagi_traffic.go).
	areaTrafficSnap atomic.Pointer[areaTrafficSnapshot]
	// #1780: the node badges' encoded answer and the builds it came from
	// (node_badges.go).
	nodeBadgesSnap atomic.Pointer[nodeBadgesCache]
	nodeBadgesMu   sync.Mutex           // one build at a time: it steps hubHolders
	hubHolders     map[string]hubHolder // the hub per kommune code, at most one each
	// #1817: the last Firewall badge pass (firewall_badge.go); nil before it.
	firewallSnap atomic.Pointer[firewallSnapshot]
	// firewallNow is the Firewall pass's and its freshness check's clock
	// (#2093); nil: time.Now. A test hook.
	firewallNow func() time.Time

	// #2073 node-detail advert route breakdown, per pubkey
	// (node_advert_routes_cache.go).
	advertRoutes nodeAdvertRouteCache

	// #122 reference-to-many observer comparison, per (ref, hours, other
	// observer set) -- see observer_comparison.go.
	obsComparison observerComparisonCache

	// Cached /api/scope-stats response — per-window, recomputed at most once every 30s
	scopeStatsMu       sync.Mutex
	scopeStatsCache    map[string]*ScopeStatsResponse
	scopeStatsCachedAt map[string]time.Time

	// /api/scope-audit: per window, built in the background at most once
	// every 30s; the last finished report is served with its age (#1455).
	scopeAudit scopeAuditBuilder[ScopeAuditResponse]
	// #1035 M3: the cached Location list (one key), see scope_check_list.go.
	scopeCheckList scopeAuditCache[scopeCheckListBuild]
	// /api/scope-audit/transport scans, per window and observer region, built
	// in the background like scopeAudit; kept scans and builds at once are
	// bounded (#1469).
	scopeTransport scopeAuditBuilder[scopeTransportScan]

	// #1045: /api/analytics/message-hash-scope, all three windows at once.
	messageHashScope *messageHashScopeCache

	// dhm is the #680 terrain hillshade proxy; nil while map.dhm is
	// disabled or has no token (the endpoint then answers 404).
	dhm *dhmProxy
	// terrain is the #681 terrain profile; nil unless the proxy is active
	// and map.dhm.profile.enabled (the endpoint then answers 404).
	terrain *terrainProfiler
	// coverage is the predicted reach (#941); nil while it is off.
	coverage *terrainCoverage
	// nodeCards is the node share card (#811 M3); nil unless
	// share.nodes.enabled.
	nodeCards *nodeCards
	// packetCards is the packet share card (#812 M2); nil unless
	// share.packets.enabled.
	packetCards *packetCards
	// #1030 M2: the DAGI area share card; nil unless share.areas.enabled.
	areaCards *areaCards
	// #1038 M4: the network-growth share card; nil unless share.growth.enabled.
	growthCards *growthCards
	// #1781: Tools > Network Digest share previews.
	digestCards *digestCards
	// masts is the #724 antenna sites proxy; nil while map.masts is off
	// (the endpoint then answers 404).
	masts *mastsProxy
	// heritage is the #723 M2 click-for-info query; nil unless
	// map.heritage is enabled.
	heritage *heritageQuery
	// prefix is the #1808 Prefix API: its limits, index and answer cache.
	prefix *prefixAPI
	// skraafoto is the #737 oblique photo search and preview; nil unless
	// map.skraafoto is enabled and map.dhm has a token.
	skraafoto *skraafotoProxy

	// Cached /api/analytics/wardriving response — per-window, recomputed at most once every 30s
	wardrivingStatsMu       sync.Mutex
	wardrivingStatsCache    map[string]*WardrivingStatsResponse
	wardrivingStatsCachedAt map[string]time.Time

	// Cached /api/analytics/hop-depth response — per-window, recomputed at
	// most once every 30s (same reasoning as scopeStatsCache: this walks
	// every resolved relay path in the window, expensive enough to be
	// worth a short TTL cache rather than recomputing on every page view).
	hopDepthMu       sync.Mutex
	hopDepthCache    map[string]*HopDepthAnalyticsResponse
	hopDepthCachedAt map[string]time.Time

	// Router reference for OpenAPI spec generation
	router *mux.Router

	// Cached default (no-filter) /api/observers response, served from an
	// atomic-pointer snapshot. Refilled via singleflight on TTL boundary
	// to prevent thundering-herd SQL stampedes. Issue #1481 P0-3 +
	// #1483 follow-up (singleflight + monotonic time).
	observersCacheV2 observersCacheField
	// constantScores: observers whose score is a constant (#1397,
	// observation_score_filter.go).
	constantScores constantScoreCache

	// Cached default-shape /api/analytics/neighbor-graph response,
	// recomputed every 5 min in a background goroutine. Issue #1481 P0-1.
	neighborGraphCache neighborGraphCacheField

	// Counter for rebuild-panic events on the neighbor-graph cache
	// background recomputer. Surfaced via /api/stats. #1483 follow-up.
	neighborGraphCacheRebuildFailures uint64

	// Test injection: when non-nil, replaces the real
	// computeNeighborGraphResponse pipeline so tests can assert the
	// bypass branch was exercised without standing up a full DB/store.
	// Production code MUST leave this nil. #1483 follow-up.
	computeNeighborGraphResponseFn func(minCount int, minScore float64, region, role string) NeighborGraphResponse

	// Per-server state for /api/nodes/{pk}/reach: TTL cache + singleflight
	// + cached neighbor_edges degree snapshot. Lives on *Server (not as
	// package globals) so multiple instances don't share observable
	// state. Initialised lazily on first use; see node_reach.go.
	reach reachState

	// Cache of /api/observers/{id}/relays and /api/nodes/{pubkey}/relays
	// (#951, relay_graph_route.go).
	relays relayState

	// Known-channels catalogue cache (issue #1323). Nil until configured;
	// when nil the /api/known-channels endpoint returns an empty snapshot.
	knownChannels *knownChannelsCache
	// meshguide is the meshguide chat list (#1326 M3); nil when
	// meshguideChatsPath is unset.
	meshguide *meshguideSource

	// Ping-score highscore/leaderboard cache, refreshed by
	// StartPingScoresRecomputer (see ping_scores.go).
	pingScores pingScoresCache

	// Ping-score-history worker lifecycle status (fase 5F), exposed
	// additively via /api/healthz -- see setPingScoreHistoryStatus /
	// pingScoreHistoryStatusView in ping_score_history_recomputer.go.
	// Always holds a pingScoreHistoryStatusSnapshot VALUE (never a
	// pointer, never any other concrete type), written with a single
	// atomic.Value.Store call so State/Code/LastCycleAt are always
	// observed together as one consistent tuple, never torn across
	// separate fields. Nothing outside this package's fase 5
	// worker/lifecycle code (not yet wired into main.go) ever calls the
	// setter today; until it does, the zero-value accessor's
	// "initializing" default is what /api/healthz reports.
	pingScoreHistoryStatus atomic.Value

	// Cached /api/analytics/areas response, recomputed at most once every
	// 30s. Worth a TTL cache: computeAreaPositionGaps calls
	// nearestPositionedNeighbor once per unpositioned node, each a couple
	// of small queries -- cheap individually but adds up when many nodes
	// lack a real fix (the exact situation this endpoint exists to report on).
	// The cache is only served while the blacklist and hidden-prefix
	// generations it was built under are still current (#1005).
	areaAnalyticsMu       sync.Mutex
	areaAnalyticsCache    *AreaAnalyticsResponse
	areaAnalyticsCachedAt time.Time
	areaAnalyticsGen      visibilityGen

	// Cached /api/analytics/gps-sanity response, same 30s-TTL reasoning as
	// areaAnalyticsCache -- see handleGPSSanity.
	gpsSanityMu       sync.Mutex
	gpsSanityCache    *GPSSanityResponse
	gpsSanityCachedAt time.Time
	gpsSanityGen      visibilityGen

	// Cached /api/analytics/stations response (#1017 M7), same 30s TTL and
	// visibility-generation rule as areaAnalyticsCache.
	stationAnalyticsMu    sync.Mutex
	stationAnalyticsCache *StationAnalyticsResponse
	stationAnalyticsAt    time.Time
	stationAnalyticsGen   visibilityGen

	// The per-area power join (#1037, dagi_power.go): dagiPowerTTL, rebuilt
	// on a visibility, claim-epoch or area-pass change.
	dagiPowerMu    sync.Mutex
	dagiPowerCache *dagiPowerSnapshot

	// The cached /api/analytics/owners pass (#1114 M1): ownerAnalyticsTTL,
	// rebuilt on a visibility or claim-snapshot change (ownerAnalyticsKey).
	ownerAnalyticsMu    sync.Mutex
	ownerAnalyticsCache *ownerAnalyticsPass
	ownerAnalyticsAt    time.Time
	ownerAnalyticsKey   ownerAnalyticsKey
	// ownerAnalyticsFlight shares one build between concurrent misses.
	ownerAnalyticsFlight singleflight.Group

	// nodeTimeline caches GET /api/nodes/timeline (#1038 M5).
	nodeTimeline nodeTimelineCache
	// nodeReplacement caches the replaced-hardware hints (#1340 M3).
	nodeReplacement nodeReplacementCache

	// Copied once by NewServer; zero value preserves default-on behavior.
	estimatedPositionsDisabled bool
	// #1122: estimatedPositions.observers (missing: follows enabled),
	// copied once by NewServer like the field above.
	observerPlacementDisabled bool

	// #1122: where observers without a position are placed, rebuilt with
	// the neighbour graph (observer_postnummer.go); nil before the first.
	observerPostnummer atomic.Pointer[observerPostnummerSnapshot]
}

// PerfStats tracks request performance.
type PerfStats struct {
	mu          sync.Mutex
	Requests    int64
	TotalMs     float64
	Endpoints   map[string]*EndpointPerf
	SlowQueries []SlowQuery
	SlowCount   int // full count since reset; SlowQueries retains a bounded sample
	StartedAt   time.Time
}

type EndpointPerf struct {
	Count   int
	TotalMs float64
	MaxMs   float64
	Recent  []float64
}

func NewPerfStats() *PerfStats {
	return &PerfStats{
		Endpoints:   make(map[string]*EndpointPerf),
		SlowQueries: make([]SlowQuery, 0),
		StartedAt:   time.Now(),
	}
}

func NewServer(db *DB, cfg *Config, hub *Hub) *Server {
	if cfg != nil {
		cfg.applyListLimitsDefaults()
	}
	s := &Server{
		db:        db,
		cfg:       cfg,
		hub:       hub,
		startedAt: time.Now(),
		perfStats: NewPerfStats(),
		version:   resolveVersion(),
		commit:    resolveCommit(),
		buildTime: resolveBuildTime(),

		estimatedPositionsDisabled: !cfg.estimatedPositionsEnabled(),
		observerPlacementDisabled:  !cfg.observerPlacementEnabled(),

		// Keys come from request parameters (window × region), so bound them.
		scopeTransport: scopeAuditBuilder[scopeTransportScan]{maxSlots: scopeTransportMaxScans, maxBuilds: scopeTransportMaxBuilds},

		dhm:   newDHMProxyFromConfig(cfg),
		masts: newMastsProxyFromConfig(cfg),
	}
	s.messageHashScope = &messageHashScopeCache{
		ttl:  messageHashScopeTTL,
		wait: messageHashScopeWait,
		build: func(ctx context.Context) (*MessageHashScopeResponse, error) {
			return db.GetMessageHashScopeStats(ctx, time.Now())
		},
	}
	s.terrain = newTerrainProfilerFromConfig(cfg, s.dhm, db)
	s.coverage = newTerrainCoverageFromConfig(cfg, s.dhm, s.terrain, db)
	s.initNodeCards()
	s.initPacketCards()
	s.initAreaCards()
	s.initGrowthCards()
	s.initDigestCards()
	s.heritage = newHeritageQueryFromConfig(cfg)
	s.skraafoto = newSkraafotoProxyFromConfig(cfg)
	s.prefix = newPrefixAPI(cfg)
	return s
}

const memStatsTTL = 5 * time.Second

// getMemStats returns cached runtime.MemStats, refreshing at most every 5 seconds.
// runtime.ReadMemStats() stops the world; caching prevents per-request GC pauses.
func (s *Server) getMemStats() runtime.MemStats {
	s.memStatsMu.Lock()
	defer s.memStatsMu.Unlock()
	if time.Since(s.memStatsCachedAt) > memStatsTTL {
		runtime.ReadMemStats(&s.memStatsCache)
		s.memStatsCachedAt = time.Now()
	}
	return s.memStatsCache
}

// getGeoFilter returns a pointer to the current geo_filter config under read lock.
// Callers MUST NOT mutate the returned struct.
// isPubkeyHidden returns true if the node with the given pubkey has a name
// matching an operator-configured hidden prefix (#1181). Mirrors the
// IsBlacklisted check used at the top of per-pubkey handlers: per-pubkey
// endpoints should 404 on hidden nodes so callers learn nothing about
// whether the row exists. Returns false on DB error / missing row (the
// downstream handler's own 404 covers those).
func (s *Server) isPubkeyHidden(pubkey string) bool {
	if s == nil || s.cfg == nil || len(s.cfg.HiddenNamePrefixes) == 0 {
		return false
	}
	node, err := s.db.GetNodeByPubkey(pubkey)
	if err != nil || node == nil {
		return false
	}
	name, _ := node["name"].(string)
	return s.cfg.IsNameHidden(name)
}

// getGeoFilter returns the effective home-boundary geometry. If
// cfg.HomeArea names an existing entry in cfg.Areas, that area's geometry
// wins — a single boundary shared with the areas system, instead of a
// second copy that can silently drift (see cfg.HomeArea doc comment).
// Falls back to the standalone GeoFilter field when HomeArea is unset or
// doesn't resolve, so existing deployments see no behavior change.
func (s *Server) getGeoFilter() *GeoFilterConfig {
	s.cfgMu.RLock()
	defer s.cfgMu.RUnlock()
	if s.cfg != nil && s.cfg.HomeArea != "" {
		if area, ok := s.cfg.Areas[s.cfg.HomeArea]; ok {
			return &geofilter.Config{
				Polygon: area.Polygon,
				LatMin:  area.LatMin,
				LatMax:  area.LatMax,
				LonMin:  area.LonMin,
				LonMax:  area.LonMax,
			}
		}
	}
	return s.cfg.GeoFilter
}

// setGeoFilter atomically swaps the geo_filter config; used by PUT /api/config/geo-filter.
func (s *Server) setGeoFilter(gf *GeoFilterConfig) {
	s.cfgMu.Lock()
	defer s.cfgMu.Unlock()
	s.cfg.GeoFilter = gf
	s.foreignNodes = nil
}

// RegisterRoutes sets up all HTTP routes on the given router.
func (s *Server) RegisterRoutes(r *mux.Router) {
	s.router = r
	// CORS middleware (must run before route handlers)
	r.Use(s.corsMiddleware)

	// Performance instrumentation middleware
	r.Use(s.perfMiddleware)

	// /api/* responses must not be cached by upstream CDNs (#1551).
	// Cloudflare/nginx/Varnish default zone policies cache
	// application/json for 15min–4h when no Cache-Control is set,
	// causing operators behind a CDN to serve stale observers/packets/
	// stats data. Scope: /api/ prefix only — static assets stay
	// CDN-cacheable (their headers are set by spaHandler).
	r.Use(noStoreAPIMiddleware)

	// Detect CDN-fronted deployments and warn the operator ONCE if
	// any CDN-typical header (CF-Ray, CF-Connecting-IP, etc.) is
	// observed. See #1561: no-store alone isn't sufficient on
	// Cloudflare zones with Cache Rules / Page Rules that ignore
	// origin Cache-Control. Operator must add a Bypass Cache rule
	// for /api/* — see docs/deployment-behind-cdn.md.
	r.Use(cdnDetectionMiddleware)

	// Config endpoints
	r.HandleFunc("/api/config/cache", s.handleConfigCache).Methods("GET")
	r.HandleFunc("/api/config/client", s.handleConfigClient).Methods("GET")
	r.HandleFunc("/api/config/regions", s.handleConfigRegions).Methods("GET")
	r.HandleFunc("/api/config/regions/groups", s.handleConfigRegionGroups).Methods("GET")
	r.HandleFunc("/api/regions/observed", s.handleRegionsObserved).Methods("GET")
	r.HandleFunc("/api/config/theme", s.handleConfigTheme).Methods("GET")
	r.HandleFunc("/api/config/map", s.handleConfigMap).Methods("GET")
	r.HandleFunc("/api/map/dhm/wms", s.handleDHMTile).Methods("GET")
	r.HandleFunc(dhmOrthoRoute, s.handleDHMOrtho).Methods("GET")
	r.HandleFunc("/api/terrain/profile", s.handleTerrainProfile).Methods("GET")
	r.HandleFunc(coverageRoute, s.handleTerrainCoverage).Methods("GET")
	r.HandleFunc(coverageRasterRoute, s.handleTerrainCoverageRaster).Methods("GET")
	r.HandleFunc(cardRoute, s.handleTerrainProfileCard).Methods("GET")
	r.HandleFunc("/api/masts", s.handleMasts).Methods("GET")
	r.HandleFunc("/api/terrain/heritage", s.handleHeritageInfo).Methods("GET")
	r.HandleFunc("/api/skraafoto/search", s.handleSkraafotoSearch).Methods("GET")
	r.HandleFunc("/api/skraafoto/preview/{collection}/{item}", s.handleSkraafotoPreview).Methods("GET")
	r.HandleFunc("/api/config/geo-filter", s.handleConfigGeoFilter).Methods("GET")
	r.HandleFunc("/api/config/areas", s.handleConfigAreas).Methods("GET")
	r.HandleFunc("/api/config/areas/polygons", s.handleConfigAreasPolygons).Methods("GET")
	r.HandleFunc("/api/config/dagi", s.handleConfigDagi).Methods("GET")
	r.HandleFunc("/api/config/dagi/polygons", s.handleConfigDagiPolygons).Methods("GET")
	r.HandleFunc("/api/ping-scores", s.handlePingScores).Methods("GET")
	r.HandleFunc("/api/ping-scores/{hash}/path", s.handlePingScorePath).Methods("GET")
	r.HandleFunc("/api/analytics/areas", s.handleAreaAnalytics).Methods("GET")
	r.HandleFunc("/api/analytics/dagi-area", s.handleAnalyticsDagiArea).Methods("GET")
	r.HandleFunc("/api/analytics/dagi-area/nodes", s.handleAnalyticsDagiAreaNodes).Methods("GET") // #1230
	r.HandleFunc("/api/analytics/dagi-areas", s.handleAnalyticsDagiAreas).Methods("GET")          // #1002 M2
	r.HandleFunc("/api/analytics/dagi-links", s.handleAnalyticsDagiLinks).Methods("GET")          // #1036 M1
	r.HandleFunc("/api/analytics/dagi-links/cuts", s.handleAnalyticsDagiCuts).Methods("GET")      // #1036 M2
	r.HandleFunc("/api/analytics/node-badges", s.handleAnalyticsNodeBadges).Methods("GET")        // #1780 M1
	r.HandleFunc("/api/analytics/gps-sanity", s.handleGPSSanity).Methods("GET")
	r.HandleFunc("/api/analytics/stations", s.handleStationAnalytics).Methods("GET")         // #1017 M7
	r.HandleFunc("/api/analytics/owners", s.handleOwnerAnalytics).Methods("GET")             // #1114 M1
	r.HandleFunc("/api/analytics/owners/trend", s.handleOwnerTrend).Methods("GET")           // #1114 M4
	r.HandleFunc("/api/analytics/growth", s.handleAnalyticsGrowth).Methods("GET")            // #1038 M1
	r.HandleFunc("/api/analytics/growth/areas", s.handleAnalyticsGrowthAreas).Methods("GET") // #1038 M3
	r.Handle("/api/config/geo-filter", s.requireAPIKey(http.HandlerFunc(s.handlePutConfigGeoFilter))).Methods("PUT")

	// Readiness endpoint (gated on background init completion)
	r.HandleFunc("/api/healthz", s.handleHealthz).Methods("GET")

	// System endpoints
	r.HandleFunc("/api/health", s.handleHealth).Methods("GET")
	r.HandleFunc("/api/stats", s.handleStats).Methods("GET")
	r.HandleFunc("/api/scope-stats", s.handleScopeStats).Methods("GET")
	r.HandleFunc("/api/analytics/message-hash-scope", s.handleMessageHashScope).Methods("GET")
	r.HandleFunc("/api/scope-audit", s.handleScopeAudit).Methods("GET")
	r.HandleFunc("/api/scope-audit/transport", s.handleScopeTransport).Methods("GET")
	// #1035 M3: every positioned repeater and room next to meshguide.dk's
	// recommendation (Scope Audit "Location"). See scope_check_list.go.
	r.HandleFunc("/api/scope-check", s.handleScopeCheckList).Methods("GET")
	r.HandleFunc("/api/analytics/hop-depth", s.handleHopDepthAnalytics).Methods("GET")
	r.HandleFunc("/api/analytics/observer-comparison", s.handleObserverComparison).Methods("GET")
	r.HandleFunc("/api/analytics/wardriving", s.handleWardrivingStats).Methods("GET")
	r.HandleFunc("/api/analytics/wardriving/sender-messages", s.handleWardrivingSenderMessages).Methods("GET")
	r.HandleFunc("/api/perf", s.handlePerf).Methods("GET")
	r.HandleFunc("/api/perf/io", s.handlePerfIO).Methods("GET")
	r.HandleFunc("/api/perf/sqlite", s.handlePerfSqlite).Methods("GET")
	r.HandleFunc("/api/perf/write-sources", s.handlePerfWriteSources).Methods("GET")
	r.HandleFunc("/api/perf/ws-clients", s.handlePerfWSClients).Methods("GET")
	r.HandleFunc("/api/mqtt/status", s.handleMqttStatus).Methods("GET")
	r.Handle("/api/perf/reset", s.requireAPIKey(http.HandlerFunc(s.handlePerfReset))).Methods("POST")
	// /api/admin/prune removed in #1283 — pruning is owned by the
	// ingestor process (scheduled tickers + startup pass). Operators
	// who want an ad-hoc prune can restart the ingestor.
	//
	// /api/admin/prune-geo-filter (#669 M4 / PR #738): server enqueues a
	// marker file; the ingestor (which holds the writable DB handle)
	// runs the DELETE. /status reports completion.
	r.Handle("/api/admin/prune-geo-filter", s.requireAPIKey(http.HandlerFunc(s.handlePruneGeoFilter))).Methods("POST")
	r.Handle("/api/admin/prune-geo-filter/status", s.requireAPIKey(http.HandlerFunc(s.handlePruneGeoFilterStatus))).Methods("GET")
	// #1033 E: the customizer asks whether a typed key is the admin key.
	r.Handle("/api/admin/check", s.requireAPIKey(http.HandlerFunc(handleAdminCheck))).Methods("GET")
	// Shared channel proposals: admin review uses the existing apiKey. The
	// server only queues decisions; the ingestor applies them.
	r.Handle("/api/admin/channel-proposals", s.requireAPIKey(http.HandlerFunc(s.handleAdminChannelProposals))).Methods("GET")
	// capability(): {id} is the proposal id, which is the submitter's
	// requestId on /api/channel-proposals/requests/{requestId} (#1297).
	r.Handle("/api/admin/channel-proposals/{id}/approve", capability(s.requireAPIKey(s.handleAdminChannelProposalDecision(channelregistry.OpApprove)))).Methods("POST")
	r.Handle("/api/admin/channel-proposals/{id}/reject", capability(s.requireAPIKey(s.handleAdminChannelProposalDecision(channelregistry.OpReject)))).Methods("POST")
	r.Handle("/api/admin/channel-proposals/{id}/revoke", capability(s.requireAPIKey(http.HandlerFunc(s.handleAdminChannelProposalRevoke)))).Methods("POST")
	r.Handle("/api/admin/antenna-claims", s.requireAPIKey(http.HandlerFunc(s.handleAdminAntennaClaims))).Methods("GET")
	// Station photos (#1017 M5): review, queued for the ingestor.
	r.Handle("/api/admin/antenna-claims/photos", s.requireAPIKey(http.HandlerFunc(s.handleAdminStationPhotos))).Methods("GET")
	// capability(): the path carries a capability id, which the access log
	// redacts (#1297). A route whose path parameter is a request id or a
	// photo id, under any name, needs it: TestCapabilityRoutesAreMarked
	// makes every new route with a path parameter take that decision.
	r.Handle("/api/admin/antenna-claims/photos/{photoId}", capability(s.requireAPIKey(http.HandlerFunc(s.handleAdminStationPhotoImage)))).Methods("GET")
	r.Handle("/api/admin/antenna-claims/photos/{photoId}/approve", capability(s.requireAPIKey(s.handleAdminStationPhotoDecision(antennaclaim.OpPhotoApprove)))).Methods("POST")
	r.Handle("/api/admin/antenna-claims/photos/{photoId}/reject", capability(s.requireAPIKey(s.handleAdminStationPhotoDecision(antennaclaim.OpPhotoReject)))).Methods("POST")
	// #1304 M2: approve every pending photo of one node.
	r.Handle("/api/admin/antenna-claims/nodes/{pubkey}/photos/approve", s.requireAPIKey(http.HandlerFunc(s.handleAdminNodePhotosApprove))).Methods("POST")
	// capability(): {id} is the claim's request id, the capability of
	// /api/antenna-claims/requests/{requestId} and its /photo upload (#1297).
	r.Handle("/api/admin/antenna-claims/{id}/approve", capability(s.requireAPIKey(s.handleAdminAntennaClaimDecision(antennaclaim.OpApprove)))).Methods("POST")
	r.Handle("/api/admin/antenna-claims/{id}/reject", capability(s.requireAPIKey(s.handleAdminAntennaClaimDecision(antennaclaim.OpReject)))).Methods("POST")
	r.Handle("/api/admin/antenna-claims/{id}/revoke", capability(s.requireAPIKey(s.handleAdminAntennaClaimDecision(antennaclaim.OpRevoke)))).Methods("POST")
	r.Handle("/api/admin/account-links", s.requireAPIKey(http.HandlerFunc(s.handleAdminAccountLinks))).Methods("GET")
	r.Handle("/api/admin/owner-analytics", s.requireAPIKey(http.HandlerFunc(s.handleAdminOwnerAnalytics))).Methods("GET") // #1114 M3
	r.Handle("/api/admin/account-links/{linkId}/remove", s.requireAPIKey(http.HandlerFunc(s.handleAdminLinkRemove))).Methods("POST")
	r.Handle("/api/admin/link-objections/{id}/decide", s.requireAPIKey(http.HandlerFunc(s.handleAdminObjectionDecide))).Methods("POST")
	// Admin decisions on OTA-observed region scopes use an ingestor-owned
	// queue; no SQLite write occurs in this process.
	r.Handle("/api/admin/region-scopes", s.requireAPIKey(http.HandlerFunc(s.handleRegionScopeDecisions))).Methods("GET")
	r.Handle("/api/admin/region-scopes/audit", s.requireAPIKey(http.HandlerFunc(s.handleRegionScopeAudit))).Methods("GET")
	r.Handle("/api/admin/region-scopes/approve", s.requireAPIKey(s.handleRegionScopeDecision(channelregistry.OpScopeApprove))).Methods("POST")
	r.Handle("/api/admin/region-scopes/reject", s.requireAPIKey(s.handleRegionScopeDecision(channelregistry.OpScopeReject))).Methods("POST")
	r.Handle("/api/admin/region-scopes/revoke", s.requireAPIKey(s.handleRegionScopeDecision(channelregistry.OpScopeRevoke))).Methods("POST")
	r.Handle("/api/admin/region-scopes/requests/{id}", s.requireAPIKey(http.HandlerFunc(s.handleRegionScopeRequestStatus))).Methods("GET")
	// #1389 M1: the hidden trial log of likely power cuts. Admin only, and
	// to anyone else exactly an unknown path (silence_groups_admin.go).
	s.registerSilenceGroupsAdmin(r)
	r.Handle("/api/debug/affinity", s.requireAPIKey(http.HandlerFunc(s.handleDebugAffinity))).Methods("GET")
	r.Handle("/api/dropped-packets", s.requireAPIKey(http.HandlerFunc(s.handleDroppedPackets))).Methods("GET")
	r.Handle("/api/backup", s.requireAPIKey(http.HandlerFunc(s.handleBackup))).Methods("GET")

	// Packet endpoints
	r.HandleFunc("/api/packets/observations", s.handleBatchObservations).Methods("POST")
	r.HandleFunc("/api/packets/timestamps", s.handlePacketTimestamps).Methods("GET")
	r.HandleFunc("/api/packets/{id}", s.handlePacketDetail).Methods("GET")
	r.HandleFunc("/api/packets", s.handlePackets).Methods("GET")

	// Decode endpoint
	r.HandleFunc("/api/decode", s.handleDecode).Methods("POST")

	// Node endpoints — fixed routes BEFORE parameterized
	r.HandleFunc("/api/nodes/search", s.handleNodeSearch).Methods("GET")
	r.HandleFunc("/api/nodes/bulk-health", s.handleBulkHealth).Methods("GET")
	r.HandleFunc("/api/nodes/network-status", s.handleNetworkStatus).Methods("GET")
	r.HandleFunc("/api/nodes/timeline", s.handleNodeTimeline).Methods("GET") // #1038 M5
	r.HandleFunc("/api/nodes/{pubkey}/health", s.handleNodeHealth).Methods("GET")
	r.HandleFunc("/api/my-mesh/summary", s.handleMyMeshSummary).Methods("POST")
	r.HandleFunc("/api/nodes/{pubkey}/paths", s.handleNodePaths).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/analytics", s.handleNodeAnalytics).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/analytics/summary", s.handleNodeAnalyticsSummary).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/hop_analytics", s.handleNodeHopAnalytics).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/battery", s.handleNodeBattery).Methods("GET")
	r.HandleFunc("/api/nodes/clock-skew", s.handleFleetClockSkew).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/clock-skew", s.handleNodeClockSkew).Methods("GET")
	r.HandleFunc("/api/observers/clock-skew", s.handleObserverClockSkew).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/neighbors", s.handleNodeNeighbors).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/requests", s.handleNodeRequests).Methods("GET")
	r.HandleFunc("/api/analytics/requests", s.handleRequestAnalytics).Methods("GET") // #1548
	// #1645: 404 (as an unknown API path) unless automaticSenders.enabled.
	r.HandleFunc("/api/analytics/automatic-senders", s.handleAutomaticSenders).Methods("GET")
	// #811 M3: the node share card; 404 unless share.nodes.enabled.
	r.HandleFunc("/api/nodes/{pubkey}/card.png", s.handleNodeCard).Methods("GET")
	r.HandleFunc("/api/dagi/{layer}/{code}/card.png", s.handleAreaCard).Methods("GET")          // #1030 M2
	r.HandleFunc("/api/analytics/growth/timelapse.gif", s.handleGrowthTimelapse).Methods("GET") // #1038 M6
	r.HandleFunc("/api/analytics/growth/{month}/card.png", s.handleGrowthCard).Methods("GET")   // #1038 M4
	// Keep specific sub-routes (…/reach, …/rx-coverage) registered BEFORE the
	// catch-all /api/nodes/{pubkey} — mux matches in registration order, so
	// reordering these below the catch-all would shadow them and break the route.
	r.HandleFunc("/api/nodes/{pubkey}/reach", s.handleNodeReach).Methods("GET")
	// #951 M2: where the node's traffic goes (relay_graph_route.go).
	r.HandleFunc("/api/nodes/{pubkey}/relays", s.handleNodeRelays).Methods("GET")
	// Reach leaderboard: every visible node's placement from the same degree
	// snapshot as the /reach Rank card (reach_rank.go).
	r.HandleFunc("/api/reach-rank", s.handleReachRank).Methods("GET")
	// Coverage routes are always registered; each handler 404s when the opt-in
	// clientRxCoverage flag is off (a clean 404 rather than the SPA fallback that
	// an unregistered /api route would hit). See requireClientRxCoverage.
	r.HandleFunc("/api/nodes/{pubkey}/rx-coverage", s.handleNodeRxCoverage).Methods("GET")
	// Declared-region reports (#126): always registered, 404 while the opt-in
	// clientRegions flag is off. See declared_regions.go.
	r.HandleFunc("/api/nodes/{pubkey}/declared-regions", s.handleNodeDeclaredRegions).Methods("GET")
	// #1035 M2: meshguide.dk's recommended scopes for where the node stands,
	// next to its own. 404 while dagi.enabled is off. See node_scope_check.go.
	r.HandleFunc("/api/nodes/{pubkey}/scope-check", s.handleNodeScopeCheck).Methods("GET")
	r.HandleFunc("/api/nodes/resolve", s.handleResolvePrefix).Methods("GET")
	r.HandleFunc("/api/rx-coverage", s.handleRxCoverage).Methods("GET")
	r.HandleFunc("/api/rx-leaderboard", s.handleRxLeaderboard).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}", s.handleNodeDetail).Methods("GET")
	r.HandleFunc("/api/nodes", s.handleNodes).Methods("GET")
	// #1808: which repeater key prefix is free near a place (prefix_routes.go).
	r.HandleFunc("/api/prefix/suggest", s.handlePrefixSuggest).Methods("GET")
	r.HandleFunc("/api/prefix/check", s.handlePrefixCheck).Methods("GET")

	// Analytics endpoints
	r.HandleFunc("/api/analytics/roles", s.handleAnalyticsRoles).Methods("GET")
	r.HandleFunc("/api/analytics/advert-intervals", s.handleAnalyticsAdvertIntervals).Methods("GET")
	r.HandleFunc("/api/analytics/advert-intervals/bucket", s.handleAnalyticsAdvertIntervalBucket).Methods("GET")
	r.HandleFunc("/api/analytics/rf", s.handleAnalyticsRF).Methods("GET")
	r.HandleFunc("/api/analytics/topology", s.handleAnalyticsTopology).Methods("GET")
	r.HandleFunc("/api/analytics/channels", s.handleAnalyticsChannels).Methods("GET")
	r.HandleFunc("/api/analytics/distance", s.handleAnalyticsDistance).Methods("GET")
	r.HandleFunc("/api/analytics/propagation", s.handleAnalyticsPropagation).Methods("GET")        // #1111 M1
	r.HandleFunc("/api/analytics/propagation/now", s.handleAnalyticsPropagationNow).Methods("GET") // #1111 M3
	r.HandleFunc("/api/analytics/hash-sizes", s.handleAnalyticsHashSizes).Methods("GET")
	r.HandleFunc("/api/analytics/hash-collisions", s.handleAnalyticsHashCollisions).Methods("GET")
	r.HandleFunc("/api/analytics/subpaths", s.handleAnalyticsSubpaths).Methods("GET")
	r.HandleFunc("/api/analytics/subpaths-bulk", s.handleAnalyticsSubpathsBulk).Methods("GET")
	r.HandleFunc("/api/analytics/subpath-detail", s.handleAnalyticsSubpathDetail).Methods("GET")
	r.HandleFunc("/api/analytics/neighbor-graph", s.handleNeighborGraph).Methods("GET")
	r.HandleFunc("/api/analytics/relay-airtime-share", s.handleAnalyticsRelayAirtimeShare).Methods("GET")
	r.HandleFunc("/api/analytics/dagi-unpositioned", s.handleAnalyticsDagiUnpositioned).Methods("GET") // #740 M3c

	// Other endpoints
	r.HandleFunc("/api/resolve-hops", s.handleResolveHops).Methods("GET")
	r.HandleFunc("/api/channels/{hash}/messages", s.handleChannelMessages).Methods("GET")
	r.HandleFunc("/api/channels", s.handleChannels).Methods("GET")
	r.HandleFunc("/api/channel-proposals/config", s.handleChannelProposalConfig).Methods("GET")
	r.HandleFunc("/api/channel-proposals", s.handleChannelProposalSubmit).Methods("POST")
	// capability(): see the admin photo routes above (#1297).
	r.Handle("/api/channel-proposals/requests/{requestId}", capability(http.HandlerFunc(s.handleChannelProposalRequest))).Methods("GET")
	r.HandleFunc("/api/antenna-claims/config", s.handleAntennaClaimConfig).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/antenna-claims", s.handleAntennaClaimSubmit).Methods("POST")
	r.HandleFunc("/api/nodes/{pubkey}/antenna", s.handleNodeAntenna).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/station", s.handleNodeStation).Methods("GET")
	r.HandleFunc("/api/hardware", s.handleHardwareCatalogue).Methods("GET")
	r.Handle("/api/antenna-claims/requests/{requestId}", capability(http.HandlerFunc(s.handleAntennaClaimRequest))).Methods("GET")
	// Station photos (#1017 M5): the owner's upload and its status, and the
	// public approved photo.
	r.Handle("/api/antenna-claims/requests/{requestId}/photo", capability(http.HandlerFunc(s.handleStationPhotoUpload))).Methods("POST")
	r.Handle("/api/antenna-claims/photos/{photoId}", capability(http.HandlerFunc(s.handleStationPhotoStatus))).Methods("GET")
	r.HandleFunc("/api/nodes/{pubkey}/photo/{file}", s.handleStationPhotoPublic).Methods("GET")
	// Owner accounts (#1018 M1).
	r.HandleFunc("/api/account/config", s.handleAccountConfig).Methods("GET")
	r.HandleFunc("/api/account/login", s.handleAccountLogin).Methods("POST")
	// Companion signature sign-in (#1170 M2): before /api/account/login/{requestId}.
	r.HandleFunc("/api/account/login/challenge", s.handleAccountChallenge).Methods("POST")
	r.HandleFunc("/api/account/login/signed", s.handleAccountSignedLogin).Methods("POST")
	r.Handle("/api/account/login/{requestId}", capability(http.HandlerFunc(s.handleAccountLoginStatus))).Methods("GET")
	r.HandleFunc("/api/account/session", s.handleAccountSession).Methods("POST")
	r.HandleFunc("/api/account/session", s.handleAccountSignOut).Methods("DELETE")
	r.Handle("/api/account/requests/{requestId}", capability(http.HandlerFunc(s.handleAccountRequestStatus))).Methods("GET")
	r.HandleFunc("/api/account/my-nodes", s.handleAccountMyNodes).Methods("POST")
	r.HandleFunc("/api/account/profile", s.handleAccountProfile).Methods("POST")
	// Favorites on the account (#342 M2).
	r.HandleFunc("/api/account/favorites", s.handleAccountFavorites).Methods("POST")
	r.HandleFunc("/api/account/sync", s.handleAccountSync).Methods("POST")
	r.HandleFunc("/api/account/sign-out-all", s.handleAccountSignOutAll).Methods("POST")
	// Several companions per account (#1129).
	r.HandleFunc("/api/account/identities", s.handleAccountIdentityAdd).Methods("POST")
	r.HandleFunc("/api/account/identities/add/challenge", s.handleAccountIdentityChallenge).Methods("POST")
	r.HandleFunc("/api/account/identities/add/signed", s.handleAccountIdentitySigned).Methods("POST")
	r.Handle("/api/account/identities/requests/{requestId}", capability(http.HandlerFunc(s.handleAccountIdentityStatus))).Methods("GET")
	r.HandleFunc("/api/account/identities/{identityId}", s.handleAccountIdentityRemove).Methods("DELETE")
	r.HandleFunc("/api/account/identities/{identityId}/label", s.handleAccountIdentityLabel).Methods("POST")
	// Passkeys (#1170 M1): 404 while accounts.passkeys.enabled is off.
	r.HandleFunc("/api/account/passkeys/register/options", s.handlePasskeyRegisterOptions).Methods("POST")
	r.HandleFunc("/api/account/passkeys/register", s.handlePasskeyRegister).Methods("POST")
	r.HandleFunc("/api/account/passkeys/login/options", s.handlePasskeyLoginOptions).Methods("POST")
	r.HandleFunc("/api/account/passkeys/login", s.handlePasskeyLogin).Methods("POST")
	r.HandleFunc("/api/account/passkeys/credentials/{credentialId}", s.handlePasskeyRemove).Methods("DELETE")
	r.HandleFunc("/api/account", s.handleAccount).Methods("GET")
	r.HandleFunc("/api/account", s.handleAccountDelete).Methods("DELETE")
	// Node links (#1018 M2a).
	r.HandleFunc("/api/account/links", s.handleAccountLinks).Methods("POST")
	r.HandleFunc("/api/account/admin-login-links", s.handleAccountLinkAdminLogin).Methods("POST")
	r.Handle("/api/account/links/requests/{requestId}", capability(http.HandlerFunc(s.handleAccountLinkStatus))).Methods("GET")
	r.HandleFunc("/api/account/links/{pubkey}", s.handleAccountLinkLeave).Methods("DELETE")
	r.HandleFunc("/api/account/links/{pubkey}/visibility", s.handleAccountLinkVisibility).Methods("POST")
	r.HandleFunc("/api/account/notices/read", s.handleAccountNoticesRead).Methods("POST")
	// "My new node replaces my old one" (#1340, owner part).
	r.HandleFunc("/api/account/successions", s.handleAccountSuccessionAdd).Methods("POST")
	r.HandleFunc("/api/account/successions/{id}", s.handleAccountSuccessionRemove).Methods("DELETE")
	r.HandleFunc("/api/account/objections", s.handleAccountObject).Methods("POST")
	r.HandleFunc("/api/account/objections/{id}/withdraw", s.handleAccountObjectionWithdraw).Methods("POST")
	r.HandleFunc("/api/account/nodes/{pubkey}/station", s.handleAccountStation).Methods("POST")
	r.HandleFunc("/api/account/nodes/{pubkey}/history", s.handleAccountStationHistory).Methods("GET")
	r.HandleFunc("/api/account/nodes/{pubkey}/admin-keys", s.handleAccountAdminKeys).Methods("GET")
	// #1145: a verified owner's station photo, with no upload window.
	r.HandleFunc("/api/account/nodes/{pubkey}/photo", s.handleAccountStationPhoto).Methods("POST")
	// #1304 M2: a verified owner manages the node's photos.
	r.HandleFunc("/api/account/nodes/{pubkey}/photos", s.handleAccountPhotos).Methods("GET")
	r.HandleFunc("/api/account/nodes/{pubkey}/photos/order", s.handleAccountPhotoOrder).Methods("POST")
	r.Handle("/api/account/nodes/{pubkey}/photos/{file}", capability(http.HandlerFunc(s.handleAccountPhotoImage))).Methods("GET")
	r.Handle("/api/account/nodes/{pubkey}/photos/{photoId}/primary-on-approve", capability(http.HandlerFunc(s.handleAccountPhotoPrimaryOnApprove))).Methods("POST")
	r.Handle("/api/account/nodes/{pubkey}/photos/{photoId}", capability(http.HandlerFunc(s.handleAccountPhotoRemove))).Methods("DELETE")
	r.HandleFunc("/api/nodes/{pubkey}/owners", s.handleNodeOwners).Methods("GET")
	// Gateway downlink (docs/specs/gateway-downlink.md): 404 unless on.
	r.HandleFunc("/api/gateway/tx", s.handleGatewayTx).Methods("POST")
	r.HandleFunc("/api/gateway/observers", s.handleGatewayObservers).Methods("GET")
	// The routes to a node, through a repeater in between or not.
	r.HandleFunc("/api/gateway/routes/{pubkey}", s.handleGatewayRoutes).Methods("GET")
	// What the picker of the owner's own route needs.
	r.HandleFunc("/api/gateway/hops/{pubkey}", s.handleGatewayHops).Methods("GET")
	// The admin console's hand-over (contract §10): with no console
	// configured it sends the tab back to the node page with
	// `unavailable`. The console's own API is on its own listener.
	r.HandleFunc("/api/account/console-handover", s.handleConsoleHandover).Methods("POST")
	// Background telemetry: 404 unless gateway.telemetry is on too.
	r.HandleFunc("/api/gateway/telemetry", s.handleGatewayTelemetrySet).Methods("POST")
	// A Scout owner's answers to the owners who asked for telemetry
	// through it: the list, and each decision.
	r.HandleFunc("/api/gateway/scout-grants", s.handleGatewayScoutGrants).Methods("GET")
	r.HandleFunc("/api/gateway/scout-grants", s.handleGatewayScoutGrantDecide).Methods("POST")
	r.HandleFunc("/api/gateway/scout-settings", s.handleGatewayScoutSettings).Methods("GET")
	r.HandleFunc("/api/gateway/scout-settings", s.handleGatewayScoutSettingSet).Methods("POST")
	// The Scout's list: before the {pubkey} routes; a
	// 64-hex key is never "observer", and each route refuses anything else.
	r.HandleFunc("/api/gateway/telemetry/observer/{key}", s.handleGatewayTelemetryObserver).Methods("GET")
	r.HandleFunc("/api/gateway/telemetry/{pubkey}", s.handleGatewayTelemetry).Methods("GET")
	r.HandleFunc("/api/gateway/telemetry/{pubkey}/series", s.handleGatewayTelemetryHistory).Methods("GET")
	r.Handle("/api/admin/gateway/telemetry", s.requireAPIKey(http.HandlerFunc(s.handleAdminGatewayTelemetry))).Methods("GET")
	r.Handle("/api/admin/gateway/telemetry/{pubkey}/visibility", s.requireAPIKey(http.HandlerFunc(s.handleAdminGatewayTelemetryVisibility))).Methods("POST")
	// Updates through MeshView (Scout): the operator's list and door. Each
	// answers with a reason while the gateway or updates are off.
	r.Handle("/api/admin/gateway/update", s.requireAPIKey(http.HandlerFunc(s.handleAdminGatewayUpdates))).Methods("GET")
	r.Handle("/api/admin/gateway/update/{observer}", s.requireAPIKey(http.HandlerFunc(s.handleAdminGatewayUpdate))).Methods("POST")
	// A site admin's read of one Scout and its door, on the main listener
	// only: the admin console's listener denies both (consoleDataDenied).
	r.HandleFunc("/api/gateway/update/{observer}", s.handleGatewayUpdateScout).Methods("GET")
	r.HandleFunc("/api/gateway/update/{observer}", s.handleGatewayUpdate).Methods("POST")
	r.HandleFunc("/api/known-channels", s.handleKnownChannels).Methods("GET")
	r.HandleFunc("/api/observers/metrics/summary", s.handleMetricsSummary).Methods("GET")
	r.HandleFunc("/api/observers/{id}/metrics", s.handleObserverMetrics).Methods("GET")
	r.HandleFunc("/api/observers/{id}/analytics", s.handleObserverAnalytics).Methods("GET")
	// #1397 M5: the daily per-observer summary.
	r.HandleFunc("/api/observers/{id}/daily", s.handleObserverDaily).Methods("GET")
	r.HandleFunc("/api/observers/{id}/neighbors", s.handleObserverNeighbors).Methods("GET")
	r.HandleFunc("/api/observers/{id}/relays", s.handleObserverRelays).Methods("GET")
	// #633 M3: every visible neighbour's SNR history in one request. A
	// static path, registered before {pubkey} so it can never be read as
	// a neighbour key.
	r.HandleFunc("/api/observers/{id}/neighbors/metrics", s.handleObserverNeighborSeries).Methods("GET")
	r.HandleFunc("/api/observers/{id}/neighbors/{pubkey}/metrics", s.handleObserverNeighborMetrics).Methods("GET")
	// Must be registered before /api/observers/{id} below -- both are
	// 3-segment patterns and gorilla/mux matches registration order, so
	// a static /api/observers/neighbors registered after {id} would be
	// swallowed by it (id="neighbors") instead of reaching this handler.
	r.HandleFunc("/api/observers/neighbors", s.handleAllObserverNeighbors).Methods("GET")
	// #1397 M5: static, so also before /api/observers/{id}.
	r.HandleFunc("/api/observers/daily", s.handleObserversDaily).Methods("GET")
	// #1197: static, so also before /api/observers/{id}.
	r.HandleFunc("/api/observers/approx-neighbors", s.handleObserverApproxNeighbors).Methods("GET")
	r.HandleFunc("/api/analytics/new-nodes", s.handleNewNodes).Methods("GET")
	r.HandleFunc("/api/moments", s.handleMoments).Methods("GET")
	r.HandleFunc("/api/analytics/node-changes", s.handleNodeChanges).Methods("GET")
	r.HandleFunc("/api/analytics/network-digest", s.handleNetworkDigest).Methods("GET")
	r.HandleFunc(digestPNGPath, s.handleDigestCard).Methods("GET")
	r.HandleFunc("/api/wire", s.handleWire).Methods("GET")
	r.HandleFunc("/api/observers/{id}", s.handleObserverDetail).Methods("GET")
	r.HandleFunc("/api/observers", s.handleObservers).Methods("GET")
	r.HandleFunc("/api/traces/{hash}", s.handleTraces).Methods("GET")
	r.HandleFunc("/api/packets/{hash}/path", s.handlePacketPath).Methods("GET")
	// #812 M2: the packet share card; 404 unless share.packets.enabled.
	r.HandleFunc("/api/packets/{hash}/card.png", s.handlePacketCard).Methods("GET")
	r.HandleFunc("/api/paths/inspect", s.handlePathInspect).Methods("POST")
	r.HandleFunc("/api/iata-coords", s.handleIATACoords).Methods("GET")
	r.HandleFunc("/api/audio-lab/buckets", s.handleAudioLabBuckets).Methods("GET")

	// OpenAPI spec + Swagger UI
	r.HandleFunc("/api/spec", s.handleOpenAPISpec).Methods("GET")
	r.HandleFunc("/api/docs", s.handleSwaggerUI).Methods("GET")

	// JSON 404/405 fallback for unmatched /api/* requests (#233). Must be
	// the LAST route registered here: every real /api/* route above gets
	// first try at matching, and this only catches what none of them did.
	// See registerAPIFallback's doc comment (api_fallback.go) for why this
	// has to sit here rather than relying on mux's default 404 handling.
	registerAPIFallback(r)
}

// noStoreAPIMiddleware sets Cache-Control: no-store on every response
// whose request path starts with /api/. See #1551 — CDNs cache JSON
// for minutes when no Cache-Control is present, which causes observers/
// packets/stats responses to go stale through Cloudflare/nginx/Varnish.
//
// Why no-store (not private,max-age=0):
//   - no-store is the most conservative directive; forbids ANY cache
//     (CDN, browser, intermediary) from storing the response.
//   - private,max-age=0 still permits short browser caches and some
//     intermediaries; we don't gain anything from it because the data
//     is fresh-on-every-request semantics by contract (WS pushes diff
//     against REST GETs).
//
// Scope: /api/ prefix only. Static assets (HTML/JS/CSS) keep their
// existing headers from spaHandler and remain CDN-cacheable on
// hashed URLs.
func noStoreAPIMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) perfMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		tracked := &perfResponseWriter{ResponseWriter: w}
		next.ServeHTTP(tracked, r)
		ms := float64(time.Since(start).Microseconds()) / 1000.0

		// Normalize key outside lock (no shared state needed)
		key := r.URL.Path
		if route := mux.CurrentRoute(r); route != nil {
			if route.GetName() == silenceGroupsRouteName {
				// Hidden (#1389): a non-admin's 404 counts as the API
				// fallback's unknown path; an admin's request is not
				// counted at all, so no 200 or 202 ever shows here.
				if tracked.Status() != http.StatusNotFound {
					return
				}
				key = "/api/"
			} else if tmpl, err := route.GetPathTemplate(); err == nil {
				key = muxBraceParam.ReplaceAllString(tmpl, ":$1")
			}
		}
		if key == r.URL.Path {
			key = perfHexFallback.ReplaceAllString(key, ":id")
		}

		s.perfStats.mu.Lock()
		s.perfStats.Requests++
		s.perfStats.TotalMs += ms

		if _, ok := s.perfStats.Endpoints[key]; !ok {
			s.perfStats.Endpoints[key] = &EndpointPerf{Recent: make([]float64, 0, 100)}
		}
		ep := s.perfStats.Endpoints[key]
		ep.Count++
		ep.TotalMs += ms
		if ms > ep.MaxMs {
			ep.MaxMs = ms
		}
		ep.Recent = append(ep.Recent, ms)
		if len(ep.Recent) > 100 {
			ep.Recent = ep.Recent[1:]
		}
		if ms > 100 {
			s.perfStats.SlowCount++
			slow := SlowQuery{
				Path:   normalizeSlowPath(key, r.URL.Path),
				Ms:     round(ms, 1),
				Time:   time.Now().UTC().Format(time.RFC3339),
				Status: tracked.Status(),
			}
			s.perfStats.SlowQueries = append(s.perfStats.SlowQueries, slow)
			if len(s.perfStats.SlowQueries) > 50 {
				s.perfStats.SlowQueries = s.perfStats.SlowQueries[1:]
			}
		}
		s.perfStats.mu.Unlock()
	})
}

func (s *Server) requireAPIKey(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.cfg == nil || s.cfg.APIKey == "" {
			writeError(w, http.StatusForbidden, "write endpoints disabled — set apiKey in config.json")
			return
		}
		key := r.Header.Get("X-API-Key")
		if !constantTimeEqual(key, s.cfg.APIKey) {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		if IsWeakAPIKey(key) {
			writeError(w, http.StatusForbidden, "forbidden")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// --- Config Handlers ---

func (s *Server) handleConfigCache(w http.ResponseWriter, r *http.Request) {
	ct := s.cfg.CacheTTL
	if ct == nil {
		ct = map[string]interface{}{}
	}
	writeJSON(w, ct) // CacheTTL is user-provided opaque config — map is appropriate
}

func (s *Server) handleConfigClient(w http.ResponseWriter, r *http.Request) {
	// #1508 — surface the operator-side customizer knobs. The frontend
	// (public/customize-v2.js _renderTabs) reads disabledTabs to hide
	// admin-only tabs from end users. Always return a non-nil slice so
	// the JSON shape is `[]` (not `null`) and the client can call
	// `.includes()` without an undefined guard.
	disabledTabs := []string{}
	if s.cfg.Customizer != nil && s.cfg.Customizer.DisabledTabs != nil {
		disabledTabs = s.cfg.Customizer.DisabledTabs
	}
	// #/privacy page — published only when the operator opted in. The
	// notice itself is a fixed document in public/privacy.js, so this
	// carries the flag and nothing else; there is no operator text to send
	// and therefore nothing that could put unreviewed wording on the page.
	// Nil keeps the field out of the JSON entirely via omitempty, which the
	// frontend reads as "feature off".
	var privacy *PrivacyClientConfig
	if s.cfg.Privacy != nil && s.cfg.Privacy.Enabled {
		privacy = &PrivacyClientConfig{Enabled: true}
	}
	writeJSON(w, ClientConfigResponse{
		Roles:               s.cfg.Roles,
		HealthThresholds:    s.cfg.GetHealthThresholds().ToClientMs(),
		Map:                 s.cfg.Map,
		SnrThresholds:       s.cfg.SnrThresholds,
		DistThresholds:      s.cfg.DistThresholds,
		MaxHopDist:          s.cfg.MaxHopDist,
		Limits:              s.cfg.Limits,
		PerfSlowMs:          s.cfg.PerfSlowMs,
		WsReconnectMs:       s.cfg.WsReconnectMs,
		CacheInvalidateMs:   s.cfg.CacheInvalidMs,
		ExternalUrls:        s.cfg.ExternalUrls,
		PropagationBufferMs: float64(s.cfg.PropagationBufferMs()),
		LiveMapMaxNodes:     s.cfg.LiveMapMaxNodes(),
		Timestamps:          s.cfg.GetTimestampConfig(),
		DebugAffinity:       s.cfg.DebugAffinity,
		MapDarkTileProvider: s.cfg.MapDarkTileProvider,
		Tiles:               s.cfg.Tiles,
		Customizer:          CustomizerClientConfig{DisabledTabs: disabledTabs, OneByteHopsDefault: s.cfg.OneByteHopsDefault()},
		ClientRxCoverage:    s.cfg.ClientRxCoverageEnabled(),
		WireEnabled:         s.cfg.WireEnabled,
		RequestStats:        s.cfg.repeaterRequestStatsConfig().Enabled,
		Moments:             s.cfg.momentsClientConfig(),
		Kiosk:               s.cfg.kioskClientConfig(),
		Seasonal:            s.cfg.seasonalClientConfig(),
		GeoFilter:           s.getGeoFilter(),
		Privacy:             privacy,
		Retention:           s.cfg.retentionClientConfig(),
		EstimatedPositions:  EstimatedPositionsClientConfig{Enabled: s.estimatedPositionsEnabled(), Observers: s.observerPlacementEnabled()},
		DHM:                 s.dhmClientConfig(),
		GeoDanmark:          geoDanmarkSource(),
		Heritage:            s.heritageClientConfig(),
		Masts:               s.mastsClientConfig(),
		Skraafoto:           s.skraafotoClientConfig(),
		Coverage:            s.coverageClientConfig(),
		Share:               s.shareClientConfig(),
		Growth:              s.cfg.growthClientConfig(),
		Nodes:               s.cfg.nodesClientConfig(),
		HiddenNamePrefixes:  hiddenPrefixesForClient(s.cfg),
		ObserverScore:       s.cfg.observerScoreClientConfig(),
		ObserverScoreSet:    s.cfg.observerScoreSet(),
		ExitNodeHint:        s.cfg.exitNodeHintConfig(),
		ExitNodeHintSet:     s.cfg.exitNodeHintSet(),
		Dagi:                s.dagiIndex() != nil,
		NodeBadges:          s.dagiIndex() != nil && s.cfg.NodeBadgesEnabled(),
		ChannelPictures:     s.cfg.ChannelPicturesEnabled(),
		FrameAirtimeMs:      s.cfg.frameAirtimeClientConfig(),
		DagiGapLinks:        s.dagiGapLinks(),
		ChannelSuggestions:  s.meshguide != nil,
		GatewayTelemetry:    s.gatewayTelemetrySvc().enabled,
		GatewayUpdates:      s.gatewayUpdateSvc().on(),
		AutomaticSenders:    s.store != nil && s.store.autoSenders != nil,
		LinkMargin:          s.cfg.linkMarginClientConfig(),
	})
}

func (s *Server) handleConfigAreas(w http.ResponseWriter, r *http.Request) {
	type areaListEntry struct {
		Key          string   `json:"key"`
		Label        string   `json:"label"`
		RegionScopes []string `json:"regionScopes,omitempty"`
	}
	result := make([]areaListEntry, 0, len(s.cfg.Areas))
	for k, v := range s.cfg.Areas {
		if v.Label == "" {
			continue // skip comment/invalid entries (e.g. "_comment" keys in config)
		}
		result = append(result, areaListEntry{Key: k, Label: v.Label, RegionScopes: v.RegionScopes})
	}
	writeJSON(w, result)
}

func (s *Server) handleConfigAreasPolygons(w http.ResponseWriter, r *http.Request) {
	type areaDebugEntry struct {
		Key     string       `json:"key"`
		Label   string       `json:"label"`
		Polygon [][2]float64 `json:"polygon,omitempty"`
		LatMin  *float64     `json:"latMin,omitempty"`
		LatMax  *float64     `json:"latMax,omitempty"`
		LonMin  *float64     `json:"lonMin,omitempty"`
		LonMax  *float64     `json:"lonMax,omitempty"`
	}
	result := make([]areaDebugEntry, 0, len(s.cfg.Areas))
	for k, v := range s.cfg.Areas {
		result = append(result, areaDebugEntry{
			Key:     k,
			Label:   v.Label,
			Polygon: v.Polygon,
			LatMin:  v.LatMin,
			LatMax:  v.LatMax,
			LonMin:  v.LonMin,
			LonMax:  v.LonMax,
		})
	}
	writeJSON(w, result)
}

// handlePingScores returns the cached ping-score highscore/leaderboard
// snapshot (see ping_scores.go). Returns an explicit empty-but-valid
// snapshot (totalPings=0, all records/leaderboards omitted) rather than
// 404/500 when the background recomputer hasn't completed its first pass
// yet (e.g. immediately after server startup) or no ping has ever been
// sent -- both are ordinary states, not errors.
func (s *Server) handlePingScores(w http.ResponseWriter, r *http.Request) {
	snap := s.pingScores.Load()
	if snap == nil {
		snap = &PingScoresSnapshot{GeneratedAt: time.Now().UTC().Format(time.RFC3339)}
	}
	writeJSON(w, visiblePingScores(s.hiddenIdentities(), snap))
}

// handleAreaAnalytics serves the node density/health, cross-area bridge
// node, and position-fix coverage gap breakdowns for every configured
// Area (public/analytics.js's "Areas" tab). Cached for 30s: like
// areaAnalyticsCache's field comment explains, computeAreaPositionGaps
// calls nearestPositionedNeighbor once per unpositioned node, which adds
// up on networks with many nodes lacking a real GPS fix.
func (s *Server) handleAreaAnalytics(w http.ResponseWriter, r *http.Request) {
	const areaAnalyticsTTL = 30 * time.Second

	// Read before computing: a concurrent change at worst tags the result
	// with the older generation and forces one more rebuild.
	gen := currentVisibilityGen(s.cfg)
	s.areaAnalyticsMu.Lock()
	if s.areaAnalyticsCache != nil && s.areaAnalyticsGen == gen && time.Since(s.areaAnalyticsCachedAt) < areaAnalyticsTTL {
		cached := s.areaAnalyticsCache
		s.areaAnalyticsMu.Unlock()
		s.writeAreaAnalytics(w, cached)
		return
	}
	s.areaAnalyticsMu.Unlock()

	if s.cfg == nil || len(s.cfg.Areas) == 0 {
		s.writeAreaAnalytics(w, &AreaAnalyticsResponse{})
		return
	}

	// Hidden nodes are dropped from the node rows, so bridge-node edges and
	// position estimates (which also take hidden) never see them: hidden
	// relays attribute nothing either.
	cfg := s.cfg
	hidden := func(pubkey, name string) bool { return nodeListHidden(cfg, pubkey, name) }
	positioned, unpositioned, err := s.db.GetNodesForAreaAnalytics(hidden)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	var graph *NeighborGraph
	if s.store != nil {
		graph = s.store.graph.Load()
	}

	observers, err := s.db.LoadObserverReports(s.cfg.IsObserverBlacklisted)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	resp := &AreaAnalyticsResponse{
		Density:           computeAreaDensity(positioned, s.cfg.Areas, s.cfg.GetHealthThresholds(), observers),
		BridgeNodes:       computeAreaBridgeNodes(positioned, s.cfg.Areas, graph),
		UnpositionedTotal: len(unpositioned),
	}
	if s.estimatedPositionsEnabled() {
		resp.PositionGaps, resp.UnpositionedNoNeighborFix, resp.EstimatedNodes = computeAreaPositionGaps(s.db, positioned, unpositioned, s.cfg.Areas, EstimateMaxEdgeKm, hidden)
	}

	s.areaAnalyticsMu.Lock()
	s.areaAnalyticsCache = resp
	s.areaAnalyticsCachedAt = time.Now()
	s.areaAnalyticsGen = gen
	s.areaAnalyticsMu.Unlock()

	s.writeAreaAnalytics(w, resp)
}

// visibilityGen identifies the hidden-identity config a cached result was
// built under. The observer blacklist is fixed for the process lifetime
// (obsBlacklistSet is built once), so it needs no generation.
type visibilityGen struct {
	blacklist, hiddenPrefixes uint64
}

func currentVisibilityGen(cfg *Config) visibilityGen {
	return visibilityGen{blacklist: cfg.BlacklistGeneration(), hiddenPrefixes: cfg.HiddenNamePrefixesGeneration()}
}

// nodeListHidden is the identity rule /api/nodes applies to its rows: a node
// is left out when its key is node-blacklisted or its stored name starts with
// a hidden prefix. Aggregates that must not reveal more than the node list
// (the Areas tab, #1005) use the same function so the two cannot drift.
func nodeListHidden(cfg *Config, pubkey, name string) bool {
	return cfg.IsBlacklisted(pubkey) || cfg.IsNameHidden(name)
}

// handleGPSSanity serves computeSuspiciousGPSPositions' cross-check of
// every node's self-reported GPS against its own RF neighbors. Doesn't
// depend on Areas being configured (unlike handleAreaAnalytics) -- it's a
// network-wide check, not an area breakdown. Cached 30s for the same
// reason as areaAnalyticsCache: cheap per node, but adds up across the
// whole positioned population on every request otherwise.
func (s *Server) handleGPSSanity(w http.ResponseWriter, r *http.Request) {
	const gpsSanityTTL = 30 * time.Second
	if !s.estimatedPositionsEnabled() {
		writeJSON(w, EstimatedPositionsDisabledResponse{})
		return
	}

	// Hidden identities (#1023 M3) are left out of the positioned set, so
	// they are neither flagged nor part of a visible node's cluster; the
	// cache is keyed by the hiding config, and what is served is filtered
	// again so a node hidden after the cached pass is not named either.
	hidden := s.hiddenIdentities()
	gen := currentVisibilityGen(s.cfg)
	s.gpsSanityMu.Lock()
	if s.gpsSanityCache != nil && s.gpsSanityGen == gen && time.Since(s.gpsSanityCachedAt) < gpsSanityTTL {
		cached := s.gpsSanityCache
		s.gpsSanityMu.Unlock()
		writeJSON(w, visibleGPSSanity(hidden, cached))
		return
	}
	s.gpsSanityMu.Unlock()

	positioned, _, err := s.db.GetNodesForAreaAnalytics(hidden.hidesNeighbour())
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	resp, err := computeSuspiciousGPSPositions(s.db, positioned)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	s.gpsSanityMu.Lock()
	s.gpsSanityCache = &resp
	s.gpsSanityCachedAt = time.Now()
	s.gpsSanityGen = gen
	s.gpsSanityMu.Unlock()

	writeJSON(w, visibleGPSSanity(hidden, &resp))
}

// effectiveRegions is the region code → label map the frontend filters by:
// the configured `regions` entries plus every observer IATA in the database,
// which stands in for its own label when the operator named none.
func (s *Server) effectiveRegions() map[string]string {
	regions, _ := s.loadEffectiveRegions()
	return regions
}

// loadEffectiveRegions is effectiveRegions with the observer query's error;
// on error the map still holds the configured regions.
func (s *Server) loadEffectiveRegions() (map[string]string, error) {
	regions := make(map[string]string)
	for k, v := range s.cfg.Regions {
		regions[k] = v
	}
	codes, err := s.db.GetDistinctIATAs()
	for _, c := range codes {
		if _, ok := regions[c]; !ok {
			regions[c] = c
		}
	}
	return regions, err
}

func (s *Server) handleConfigRegions(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, s.effectiveRegions())
}

// handleConfigRegionGroups serves the optional named quick-pick groups (#416)
// as a sibling of /api/config/regions rather than a field inside it: that
// endpoint's flat code → label object is a documented contract
// (docs/api-spec.md, proto/config.proto RegionsResponse) and every existing
// consumer reads it as one, so the groups get their own path and the map
// stays untouched. Serves [] when the operator configured none, which is
// what the region filter needs to render exactly as before.
func (s *Server) handleConfigRegionGroups(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, regionGroupsForRegions(s.cfg.RegionGroups, s.effectiveRegions()))
}

// themeLightDefaults and themeDarkDefaults are the shipped theme and
// themeDark colours /api/config/theme starts from, before config.json and
// theme.json. The share card's palette starts from them too
// (cardThemeSections), so card and site agree. Read-only: mergeMap copies.
var themeLightDefaults = map[string]interface{}{
	"accent":       "#4a9eff",
	"accentHover":  "#6db3ff",
	"navBg":        "#0f0f23",
	"navBg2":       "#1a1a2e",
	"navText":      "#ffffff",
	"navTextMuted": "#cbd5e1",
	"background":   "#f4f5f7",
	"text":         "#1a1a2e",
	"textMuted":    "#5b6370",
	"border":       "#e2e5ea",
	"surface1":     "#ffffff",
	"surface2":     "#ffffff",
	"surface3":     "#ffffff",
	"sectionBg":    "#eef2ff",
	"cardBg":       "#ffffff",
	"contentBg":    "#f4f5f7",
	"detailBg":     "#ffffff",
	"inputBg":      "#ffffff",
	"rowStripe":    "#f9fafb",
	"rowHover":     "#eef2ff",
	"selectedBg":   "#dbeafe",
	"statusGreen":  "#22c55e",
	"statusYellow": "#eab308",
	"statusRed":    "#ef4444",
}

var themeDarkDefaults = map[string]interface{}{
	"accent":       "#4a9eff",
	"accentHover":  "#6db3ff",
	"navBg":        "#0f0f23",
	"navBg2":       "#1a1a2e",
	"navText":      "#ffffff",
	"navTextMuted": "#cbd5e1",
	"background":   "#0f0f23",
	"text":         "#e2e8f0",
	"textMuted":    "#a8b8cc",
	"border":       "#334155",
	"surface1":     "#1a1a2e",
	"surface2":     "#232340",
	"cardBg":       "#1a1a2e",
	"contentBg":    "#0f0f23",
	"detailBg":     "#232340",
	"inputBg":      "#1e1e34",
	"rowStripe":    "#1e1e34",
	"rowHover":     "#2d2d50",
	"selectedBg":   "#1e3a5f",
	"statusGreen":  "#22c55e",
	"statusYellow": "#eab308",
	"statusRed":    "#ef4444",
	"surface3":     "#2d2d50",
	"sectionBg":    "#1e1e34",
}

func (s *Server) handleConfigTheme(w http.ResponseWriter, r *http.Request) {
	theme := LoadTheme(".")

	branding := mergeMap(map[string]interface{}{
		"siteName": "CoreScope",
		"tagline":  "Real-time MeshCore LoRa mesh network analyzer",
	}, s.cfg.Branding, theme.Branding)
	// logoUrlDark is served only as a non-blank string, trimmed; a number,
	// an object or blanks would only reach the browser to be refused there.
	// A string logoUrl is trimmed the same way (other values pass as before).
	logos := brandingLogosFrom(func(k string) any { return branding[k] })
	if _, isStr := branding["logoUrl"].(string); isStr {
		branding["logoUrl"] = logos.LogoURL
	}
	if dark := logos.LogoURLDark; dark != "" {
		branding["logoUrlDark"] = dark
	} else {
		delete(branding, "logoUrlDark")
	}

	themeColors := mergeMap(themeLightDefaults, s.cfg.Theme, theme.Theme)
	themeDark := mergeMap(themeDarkDefaults, s.cfg.ThemeDark, theme.ThemeDark)

	nodeColors := mergeMap(map[string]interface{}{
		"repeater":  "#dc2626",
		"companion": "#2563eb",
		"room":      "#16a34a",
		"sensor":    "#d97706",
		"observer":  "#8b5cf6",
	}, s.cfg.NodeColors, theme.NodeColors)

	// #1799 PR #1804 r1 item 6: REQUEST→REQ rename is a BREAKING change to
	// the /api/config/theme shape. Compat policy for >=1 release cycle:
	//   - INCOMING: if an operator's config.json / theme.json carries the
	//     legacy "REQUEST" key, normalise it to "REQ" before mergeMap so
	//     the override wins the canonical slot.
	//   - OUTGOING: dual-emit REQ AND REQUEST in the GET response so any
	//     consumer still reading the legacy key keeps working.
	typeColors := mergeMap(map[string]interface{}{
		"ADVERT":   "#22c55e",
		"GRP_TXT":  "#3b82f6",
		"TXT_MSG":  "#f59e0b",
		"ACK":      "#6b7280",
		"REQ":      "#a855f7",
		"RESPONSE": "#06b6d4",
		"TRACE":    "#ec4899",
		"PATH":     "#14b8a6",
		"ANON_REQ": "#f43f5e",
		"UNKNOWN":  "#6b7280",
	}, normaliseTypeColorsLegacyKeys(s.cfg.TypeColors), normaliseTypeColorsLegacyKeys(theme.TypeColors))
	// Dual-emit REQUEST = REQ for back-compat (drop after >=1 release cycle).
	if v, ok := typeColors["REQ"]; ok {
		typeColors["REQUEST"] = v
	}

	defaultHome := map[string]interface{}{
		"heroTitle":    "CoreScope",
		"heroSubtitle": "Real-time MeshCore LoRa mesh network analyzer",
		"steps": []interface{}{
			// #1648 M5: defaults use 'ph:<name>' Phosphor sprite tokens.
			// The frontend render path (home.js _renderHomeGlyph, customize-v2.js
			// renderConfigGlyph) ALSO accepts legacy emoji strings, so any
			// operator config.json that still stores raw emoji values continues
			// to render as-is — this changes ONLY the built-in default set.
			map[string]interface{}{"emoji": "ph:bluetooth", "title": "Connect via Bluetooth", "description": "Flash **BLE companion** firmware from [MeshCore Flasher](https://flasher.meshcore.io/).\n- Screenless devices: default PIN `123456`\n- Screen devices: random PIN shown on display\n- If pairing fails: forget device, reboot, re-pair"},
			map[string]interface{}{"emoji": "ph:radio", "title": "Set the right frequency preset", "description": "**US Recommended:**\n`910.525 MHz · BW 62.5 kHz · SF 7 · CR 5`\nSelect **\"US Recommended\"** in the app or flasher."},
			map[string]interface{}{"emoji": "ph:broadcast", "title": "Advertise yourself", "description": "Tap the signal icon → **Flood** to broadcast your node to the mesh. Companions only advert when you trigger it manually."},
			map[string]interface{}{"emoji": "ph:repeat", "title": "Check \"Heard N repeats\"", "description": "- **\"Sent\"** = transmitted, no confirmation\n- **\"Heard 0 repeats\"** = no repeater picked it up\n- **\"Heard 1+ repeats\"** = you're on the mesh!"},
		},
		"footerLinks": []interface{}{
			map[string]interface{}{"label": "ph:package Packets", "url": "#/packets"},
			map[string]interface{}{"label": "ph:map-trifold Network Map", "url": "#/map"},
		},
	}
	home := mergeMap(defaultHome, s.cfg.Home, theme.Home)

	// #1488 — marker stroke overlay. Defaults mirror the :root values in
	// public/style.css so a fresh visitor with no config + no override
	// still gets the same painted outline as the static CSS fallback.
	markerStroke := mergeMap(map[string]interface{}{
		"color":   "rgba(255,255,255,0.85)",
		"width":   1,
		"opacity": 1,
	}, s.cfg.MarkerStroke, theme.MarkerStroke)

	writeJSON(w, ThemeResponse{
		Branding:     branding,
		Theme:        themeColors,
		ThemeDark:    themeDark,
		NodeColors:   nodeColors,
		TypeColors:   typeColors,
		Home:         home,
		MarkerStroke: markerStroke,
	})
}

func (s *Server) handleConfigMap(w http.ResponseWriter, r *http.Request) {
	center := s.cfg.MapDefaults.Center
	if len(center) == 0 {
		center = []float64{37.45, -122.0}
	}
	zoom := s.cfg.MapDefaults.Zoom
	if zoom == 0 {
		zoom = 9
	}
	writeJSON(w, MapConfigResponse{Center: center, Zoom: zoom})
}

func (s *Server) handleConfigGeoFilter(w http.ResponseWriter, r *http.Request) {
	gf := s.getGeoFilter()
	// writeEnabled signals to clients (e.g. the customizer UI) whether a
	// strong API key is configured. Low-sensitivity by design.
	writeEnabled := s.cfg != nil && s.cfg.APIKey != "" && !IsWeakAPIKey(s.cfg.APIKey)
	if gf == nil || len(gf.Polygon) == 0 {
		writeJSON(w, map[string]interface{}{"polygon": nil, "bufferKm": 0, "writeEnabled": writeEnabled})
		return
	}
	writeJSON(w, map[string]interface{}{"polygon": gf.Polygon, "bufferKm": gf.BufferKm, "writeEnabled": writeEnabled})
}

// --- System Handlers ---

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	m := s.getMemStats()
	uptime := time.Since(s.startedAt).Seconds()

	wsClients := 0
	var wsDeny, wsRate, wsConnCap, wsGlobalCap int64
	if s.hub != nil {
		wsClients = s.hub.ClientCount()
		wsDeny, wsRate, wsConnCap = s.hub.limits.counts() // #1794; nil-safe
		wsGlobalCap = s.hub.limits.globalCapRejections()  // #369; nil-safe
	}

	// Real packet store stats
	pktCount := 0
	var pktEstMB float64
	var pktTrackedMB float64
	if s.store != nil {
		ps := s.store.GetPerfStoreStatsTyped()
		pktCount = ps.TotalLoaded
		pktEstMB = ps.EstimatedMB
		pktTrackedMB = ps.TrackedMB
	}

	// Real cache stats
	cs := CacheStats{}
	if s.store != nil {
		cs = s.store.GetCacheStatsTyped()
	}

	// Build eventLoop-equivalent from GC pause data (matches Node.js shape)
	var gcPauses []float64
	n := int(m.NumGC)
	if n > 256 {
		n = 256
	}
	for i := 0; i < n; i++ {
		idx := (int(m.NumGC) - n + i) % 256
		gcPauses = append(gcPauses, float64(m.PauseNs[idx])/1e6)
	}
	sortedPauses := sortedCopy(gcPauses)
	var lastPauseMs float64
	if m.NumGC > 0 {
		lastPauseMs = float64(m.PauseNs[(m.NumGC+255)%256]) / 1e6
	}

	// Build slow queries list (copy under lock)
	s.perfStats.mu.Lock()
	recentSlow := make([]SlowQuery, 0)
	sliceEnd := s.perfStats.SlowQueries
	if len(sliceEnd) > 5 {
		sliceEnd = sliceEnd[len(sliceEnd)-5:]
	}
	for _, sq := range sliceEnd {
		recentSlow = append(recentSlow, sq)
	}
	perfRequests := s.perfStats.Requests
	perfTotalMs := s.perfStats.TotalMs
	perfSlowCount := s.perfStats.SlowCount
	s.perfStats.mu.Unlock()

	writeJSON(w, HealthResponse{
		Status:      "ok",
		Engine:      "go",
		Version:     s.version,
		Commit:      s.commit,
		BuildTime:   s.buildTime,
		Uptime:      int(uptime),
		UptimeHuman: fmt.Sprintf("%dh %dm", int(uptime)/3600, (int(uptime)%3600)/60),
		Memory: MemoryStats{
			RSS:       int(m.Sys / 1024 / 1024),
			HeapUsed:  int(m.HeapAlloc / 1024 / 1024),
			HeapTotal: int(m.HeapSys / 1024 / 1024),
			External:  0,
		},
		EventLoop: EventLoopStats{
			CurrentLagMs: round(lastPauseMs, 1),
			MaxLagMs:     round(percentile(sortedPauses, 1.0), 1),
			P50Ms:        round(percentile(sortedPauses, 0.5), 1),
			P95Ms:        round(percentile(sortedPauses, 0.95), 1),
			P99Ms:        round(percentile(sortedPauses, 0.99), 1),
		},
		Cache: cs,
		WebSocket: WebSocketStatsResp{Clients: wsClients,
			RejectedDeny: wsDeny, RejectedRate: wsRate, RejectedConnCap: wsConnCap,
			RejectedGlobalCap: wsGlobalCap},
		PacketStore: HealthPacketStoreStats{
			Packets:     pktCount,
			EstimatedMB: pktEstMB,
			TrackedMB:   pktTrackedMB,
		},
		Perf: HealthPerfStats{
			TotalRequests: int(perfRequests),
			AvgMs:         safeAvg(perfTotalMs, float64(perfRequests)),
			SlowQueries:   perfSlowCount,
			RecentSlow:    recentSlow,
		},
	})
}

// statsTTL is how long a built /api/stats response is served from cache.
const statsTTL = 10 * time.Second

func (s *Server) handleStats(w http.ResponseWriter, r *http.Request) {
	if cached := s.cachedStats(); cached != nil {
		writeJSON(w, cached)
		return
	}

	// Concurrent misses share one rebuild (upstream #1963). The cache is checked
	// again inside the flight, so a request that missed just before an earlier
	// rebuild stored its response uses that instead of rebuilding. A failed
	// rebuild's error reaches every request that shared it and is not cached.
	s.statsHookAt("stats-miss")
	v, err, _ := s.statsSF.Do("stats", func() (interface{}, error) {
		if cached := s.cachedStats(); cached != nil {
			return cached, nil
		}
		s.statsHookAt("stats-build")
		resp, err := s.buildStats()
		if err != nil {
			return nil, err
		}
		s.statsMu.Lock()
		s.statsCache = resp
		s.statsCachedAt = time.Now()
		s.statsMu.Unlock()
		return resp, nil
	})
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, v.(*StatsResponse))
}

// cachedStats returns the cached /api/stats response while it is younger than
// statsTTL.
func (s *Server) cachedStats() *StatsResponse {
	s.statsMu.Lock()
	defer s.statsMu.Unlock()
	if s.statsCache != nil && time.Since(s.statsCachedAt) < statsTTL {
		return s.statsCache
	}
	return nil
}

func (s *Server) statsHookAt(stage string) {
	if s.statsHook != nil {
		s.statsHook(stage)
	}
}

// buildStats computes a fresh /api/stats response.
func (s *Server) buildStats() (*StatsResponse, error) {
	var stats *Stats
	var err error
	if s.store != nil {
		stats, err = s.store.GetStoreStats()
	} else {
		stats, err = s.db.GetStats()
	}
	if err != nil {
		return nil, err
	}
	counts := s.db.GetRoleCounts()

	// Memory accounting (#832). storeDataMB is the in-store packet byte
	// estimate (the old "trackedMB"); processRSSMB / goHeapInuseMB / goSysMB
	// give ops the breakdown needed to reason about real RSS. All values
	// share a single 1s-cached snapshot to amortize ReadMemStats cost.
	var storeDataMB float64
	if s.store != nil {
		s.store.mu.RLock()
		storeDataMB = s.store.trackedMemoryMB()
		s.store.mu.RUnlock()
	}
	mem := s.getMemorySnapshot(storeDataMB)

	resp := &StatsResponse{
		TotalPackets:       stats.TotalPackets,
		TotalTransmissions: &stats.TotalTransmissions,
		TotalObservations:  stats.TotalObservations,
		TotalNodes:         stats.TotalNodes,
		TotalNodesAllTime:  stats.TotalNodesAllTime,
		TotalObservers:     stats.TotalObservers,
		PacketsLastHour:    stats.PacketsLastHour,
		PacketsLast24h:     stats.PacketsLast24h,
		Engine:             "go",
		Version:            s.version,
		Commit:             s.commit,
		BuildTime:          s.buildTime,
		Counts: RoleCounts{
			Repeaters:  counts["repeaters"],
			Rooms:      counts["rooms"],
			Companions: counts["companions"],
			Sensors:    counts["sensors"],
		},
		SignatureDrops:        s.db.GetSignatureDropCount(),
		HashMigrationComplete: s.store != nil && s.store.hashMigrationComplete.Load(),

		TrackedMB:     mem.StoreDataMB, // deprecated alias
		StoreDataMB:   mem.StoreDataMB,
		ProcessRSSMB:  mem.ProcessRSSMB,
		GoHeapInuseMB: mem.GoHeapInuseMB,
		GoSysMB:       mem.GoSysMB,

		NeighborGraphCacheRebuildFailures: atomic.LoadUint64(&s.neighborGraphCacheRebuildFailures),
	}

	return resp, nil
}

func (s *Server) handlePerf(w http.ResponseWriter, r *http.Request) {
	// Admit the opt-in store memory scan before anything below touches the
	// store, so a refused request never takes its lock (#371).
	var releaseMem func()
	if s.store != nil && r.URL.Query().Get("mem") == "1" {
		release, wait, ok := s.perfMem.acquire()
		if !ok {
			writePerfMemBusy429(w, wait)
			return
		}
		releaseMem = release
		defer releaseMem()
	}

	// Copy perfStats under lock to avoid data races
	s.perfStats.mu.Lock()
	type epSnapshot struct {
		path    string
		count   int
		totalMs float64
		maxMs   float64
		recent  []float64
	}
	epSnapshots := make([]epSnapshot, 0, len(s.perfStats.Endpoints))
	for path, ep := range s.perfStats.Endpoints {
		recentCopy := make([]float64, len(ep.Recent))
		copy(recentCopy, ep.Recent)
		epSnapshots = append(epSnapshots, epSnapshot{path, ep.Count, ep.TotalMs, ep.MaxMs, recentCopy})
	}
	uptimeSec := int(time.Since(s.perfStats.StartedAt).Seconds())
	totalRequests := s.perfStats.Requests
	totalMs := s.perfStats.TotalMs
	slowCount := s.perfStats.SlowCount
	slowQueries := make([]SlowQuery, 0)
	sliceEnd := s.perfStats.SlowQueries
	if len(sliceEnd) > 20 {
		sliceEnd = sliceEnd[len(sliceEnd)-20:]
	}
	for _, sq := range sliceEnd {
		slowQueries = append(slowQueries, sq)
	}
	s.perfStats.mu.Unlock()

	// Process snapshots outside lock
	type epEntry struct {
		path string
		data *EndpointStatsResp
	}
	var entries []epEntry
	for _, snap := range epSnapshots {
		sorted := sortedCopy(snap.recent)
		d := &EndpointStatsResp{
			Count: snap.count,
			AvgMs: safeAvg(snap.totalMs, float64(snap.count)),
			P50Ms: round(percentile(sorted, 0.5), 1),
			P95Ms: round(percentile(sorted, 0.95), 1),
			MaxMs: round(snap.maxMs, 1),
		}
		entries = append(entries, epEntry{snap.path, d})
	}
	// Sort by total time spent (count * avg) descending, matching Node.js
	sort.Slice(entries, func(i, j int) bool {
		ti := float64(entries[i].data.Count) * entries[i].data.AvgMs
		tj := float64(entries[j].data.Count) * entries[j].data.AvgMs
		return ti > tj
	})
	summary := make(map[string]*EndpointStatsResp)
	for _, e := range entries {
		summary[e.path] = e.data
	}

	// Cache stats from packet store
	var perfCS PerfCacheStats
	if s.store != nil {
		cs := s.store.GetCacheStatsTyped()
		perfCS = PerfCacheStats{
			Size:       cs.Entries,
			Hits:       cs.Hits,
			Misses:     cs.Misses,
			StaleHits:  cs.StaleHits,
			Recomputes: cs.Recomputes,
			HitRate:    cs.HitRate,
		}
	}

	// Packet store stats
	var pktStoreStats *PerfPacketStoreStats
	if s.store != nil {
		ps := s.store.GetPerfStoreStatsTyped()
		pktStoreStats = &ps
	}

	// Opt-in store memory diagnostic: an O(tx+obs) walk, only when explicitly
	// requested and admitted above so the hot /api/perf path stays cheap.
	// Released as soon as the walk ends: the cooldown runs from scan
	// completion, and a client slow to read the response cannot hold the slot.
	var memBreakdown *StoreMemoryBreakdown
	var breakdownNote string
	if releaseMem != nil {
		memBreakdown = s.store.GetStoreMemoryBreakdown()
		breakdownNote = memBreakdownNote
		releaseMem()
	}

	// SQLite stats
	var sqliteStats *SqliteStats
	if s.db != nil {
		ss := s.db.GetDBSizeStatsTyped()
		sqliteStats = &ss
	}

	writeJSON(w, PerfResponse{
		Uptime:              uptimeSec,
		TotalRequests:       totalRequests,
		AvgMs:               safeAvg(totalMs, float64(totalRequests)),
		Endpoints:           summary,
		SlowQueryCount:      slowCount,
		SlowQueries:         slowQueries,
		Cache:               perfCS,
		PacketStore:         pktStoreStats,
		Sqlite:              sqliteStats,
		MemoryBreakdown:     memBreakdown,
		MemoryBreakdownNote: breakdownNote,
		AccessLog:           s.accessLog.Stats(),
		ExitNodeHint:        s.exitHintPerfStats(),
		GoRuntime: func() *GoRuntimeStats {
			ms := s.getMemStats()
			return &GoRuntimeStats{
				Goroutines:   runtime.NumGoroutine(),
				NumGC:        ms.NumGC,
				PauseTotalMs: float64(ms.PauseTotalNs) / 1e6,
				LastPauseMs:  float64(ms.PauseNs[(ms.NumGC+255)%256]) / 1e6,
				HeapAllocMB:  float64(ms.HeapAlloc) / 1024 / 1024,
				HeapSysMB:    float64(ms.HeapSys) / 1024 / 1024,
				HeapInuseMB:  float64(ms.HeapInuse) / 1024 / 1024,
				HeapIdleMB:   float64(ms.HeapIdle) / 1024 / 1024,
				NumCPU:       runtime.NumCPU(),
			}
		}(),
	})
}

func (s *Server) handlePerfReset(w http.ResponseWriter, r *http.Request) {
	s.perfStats.mu.Lock()
	s.perfStats.Requests = 0
	s.perfStats.TotalMs = 0
	s.perfStats.Endpoints = make(map[string]*EndpointPerf)
	s.perfStats.SlowQueries = make([]SlowQuery, 0)
	s.perfStats.SlowCount = 0
	s.perfStats.StartedAt = time.Now()
	s.perfStats.mu.Unlock()
	writeJSON(w, OkResp{Ok: true})
}

// --- Packet Handlers ---

// parsePacketPageParams reads /api/packets' paging params (#1502):
// maxObservations (a positive integer, clamped to ceiling; 0 when absent) and
// afterId (a non-negative integer keyset cursor; 0 when absent). afterId does
// not apply to the nodes= and groupByHash lists, so it is refused there
// rather than ignored: a client paging by it would loop.
func parsePacketPageParams(q url.Values, ceiling int) (maxObs, afterID int, err error) {
	if v := q.Get("maxObservations"); v != "" {
		n, convErr := strconv.Atoi(v)
		if convErr != nil || n <= 0 {
			return 0, 0, errors.New("maxObservations must be a positive integer")
		}
		maxObs = min(n, ceiling)
	}
	if v := q.Get("afterId"); v != "" {
		n, convErr := strconv.Atoi(v)
		if convErr != nil || n < 0 {
			return 0, 0, errors.New("afterId must be a non-negative integer")
		}
		if n > 0 && (q.Get("nodes") != "" || q.Get("groupByHash") == "true") {
			return 0, 0, errors.New("afterId is not supported with nodes or groupByHash")
		}
		afterID = n
	}
	return maxObs, afterID, nil
}

func (s *Server) handlePackets(w http.ResponseWriter, r *http.Request) {
	excludeTypes, parseErr := parsePacketTypeExclusions(r.URL.Query())
	if parseErr != nil {
		writeError(w, 400, parseErr.Error())
		return
	}
	if excludeTypes != 0 && r.URL.Query().Get("nodes") != "" {
		writeError(w, 400, "excludeTypes is not supported with nodes; use the single node filter")
		return
	}
	// #1502: checked before every branch, so a bad value is 400 on nodes= too.
	maxObs, afterID, pageErr := parsePacketPageParams(r.URL.Query(), s.cfg.ListLimits.ExpandedObservationsMax)
	if pageErr != nil {
		writeError(w, 400, pageErr.Error())
		return
	}
	// Multi-node filter: comma-separated pubkeys or names, bounded before any
	// lookup, query or store lock (#335).
	if nodesParam := r.URL.Query().Get("nodes"); nodesParam != "" {
		cleaned, nodesErr := parsePacketNodeFilters(nodesParam)
		if nodesErr != nil {
			writeError(w, 400, nodesErr.Error())
			return
		}
		// #1023 M2: a hidden identity's key or name does not re-link the
		// packets it relayed or sent; only the visible filters stay.
		visible, ok := s.visibleNodeFilters(w, cleaned)
		if !ok {
			return
		}
		if len(visible) == 0 {
			writeJSON(w, &PacketResult{Packets: []jsonObject{}, Limit: queryLimit(r, 50, s.cfg.ListLimits.PacketsMax), Offset: queryOffset(r)})
			return
		}
		cleaned = visible
		order := "DESC"
		if r.URL.Query().Get("order") == "asc" {
			order = "ASC"
		}
		lim := queryLimit(r, 50, s.cfg.ListLimits.PacketsMax)
		var result *PacketResult
		var err error
		if s.store != nil {
			result = s.store.QueryMultiNodePackets(cleaned,
				lim, queryOffset(r),
				order, utcWindowBound(r.URL.Query().Get("since")), utcWindowBound(r.URL.Query().Get("until")))
		} else {
			var hidden *hiddenPredicate
			if hidden, err = s.hiddenRows(); err == nil {
				result, err = s.db.QueryMultiNodePacketsHidden(cleaned,
					lim, queryOffset(r),
					order, utcWindowBound(r.URL.Query().Get("since")), utcWindowBound(r.URL.Query().Get("until")), hidden.sqlKeys())
			}
		}
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		result.Limit = lim
		result.Offset = queryOffset(r)
		writeJSON(w, result)
		return
	}

	q := PacketQuery{
		ExcludeTypes:       excludeTypes,
		Limit:              queryLimit(r, 50, s.cfg.ListLimits.PacketsMax),
		Offset:             queryOffset(r),
		Observer:           r.URL.Query().Get("observer"),
		Hash:               r.URL.Query().Get("hash"),
		Since:              utcWindowBound(r.URL.Query().Get("since")),
		Until:              utcWindowBound(r.URL.Query().Get("until")),
		Region:             r.URL.Query().Get("region"),
		Node:               r.URL.Query().Get("node"),
		Channel:            r.URL.Query().Get("channel"),
		Area:               r.URL.Query().Get("area"),
		Order:              "DESC",
		ExpandObservations: r.URL.Query().Get("expand") == "observations",
	}
	if r.URL.Query().Get("order") == "asc" {
		q.Order = "ASC"
	}
	q.MaxObservations, q.AfterID = maxObs, afterID
	if q.Node != "" {
		// #1023 M2: as for nodes above; a hidden node lists nothing.
		visible, ok := s.visibleNodeFilters(w, []string{q.Node})
		if !ok {
			return
		}
		if len(visible) == 0 {
			writeJSON(w, &PacketResult{Packets: []jsonObject{}, Limit: q.Limit, Offset: q.Offset})
			return
		}
	}
	if v := r.URL.Query().Get("type"); v != "" {
		t, _ := strconv.Atoi(v)
		q.Type = &t
	}
	if v := r.URL.Query().Get("route"); v != "" {
		t, _ := strconv.Atoi(v)
		q.Route = &t
	}

	if s.store == nil && q.Area != "" {
		// #569: no store to resolve the area — resolve it here so the
		// direct DB query filters exactly as the store would.
		if entry, ok := s.cfg.Areas[q.Area]; ok {
			q.AreaNodes = areaMemberSet(s.db, entry)
		}
	}
	if s.store == nil {
		// #1023: the store leaves hidden identities out itself.
		hidden, err := s.hiddenRows()
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		q.HiddenSenders = hidden.sqlKeys()
	}
	// #740 M2: the DAGI params ride on the area key, filtered from the
	// membership snapshot read here. Unknown codes are dropped, as an
	// unknown area is; without a store there is no membership, and the
	// params are dropped too.
	var dagiInfo *DagiFilterInfo
	if s.store != nil {
		var snap *dagiMembershipSnapshot
		d := s.dagiRequest(r.URL.Query())
		if d.sel.active() {
			snap = s.store.dagiSnapshot()
		}
		if snap != nil {
			q.Area, q.dagiSnap = nodeScopeKey(q.Area, d.sel), snap
			dagiInfo = &DagiFilterInfo{UnpositionedHidden: snap.unpositionedVisible(s.cfg)}
		} else {
			q.Area = nodeScopeKey(q.Area, dagiSelection{})
		}
	}

	if r.URL.Query().Get("groupByHash") == "true" {
		var result *PacketResult
		var err error
		if s.store != nil {
			result, err = s.store.QueryGroupedPacketsContext(r.Context(), q)
		} else {
			result, err = s.db.QueryGroupedPackets(q)
		}
		if errors.Is(err, errPacketsSQLBusy) {
			writePacketsSQLBusy429(w)
			return
		}
		if r.Context().Err() != nil {
			return // the client went away
		}
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		// Every call builds a fresh result (TestQueryGroupedPacketsResultNotShared).
		result.Limit, result.Offset, result.Dagi = q.Limit, q.Offset, dagiInfo
		writeJSON(w, result)
		return
	}

	var result *PacketResult
	var err error
	if s.store != nil {
		result, err = s.store.QueryPacketsContext(r.Context(), q)
	} else {
		result, err = s.db.QueryPackets(q)
	}
	if errors.Is(err, errPacketsSQLBusy) {
		writePacketsSQLBusy429(w)
		return
	}
	if r.Context().Err() != nil {
		return // the client went away
	}
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	result.Limit = q.Limit
	result.Offset = q.Offset
	result.Dagi = dagiInfo
	writeJSON(w, result)
}

// utcWindowBound writes a since/until bound that carries a zone offset in
// UTC. The window is compared as text with first_seen, which is UTC with a
// "Z", in memory and in SQLite alike (#1692), so "12:00+02:00" would else
// count as 12:00 UTC. A bound with "Z", or not in RFC 3339, is unchanged.
func utcWindowBound(v string) string {
	if v == "" || strings.HasSuffix(v, "Z") {
		return v
	}
	t, err := time.Parse(time.RFC3339, v)
	if err != nil {
		return v
	}
	if strings.Contains(v, ".") {
		return t.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return t.UTC().Format(time.RFC3339)
}

func (s *Server) handlePacketTimestamps(w http.ResponseWriter, r *http.Request) {
	since := r.URL.Query().Get("since")
	if since == "" {
		writeError(w, 400, "since required")
		return
	}
	if s.store != nil {
		writeJSON(w, s.store.GetTimestamps(since))
		return
	}
	writeJSON(w, []string{})
}

var hashPattern = regexp.MustCompile(`^[0-9a-f]{16}$`)

// muxBraceParam matches {param} in gorilla/mux route templates for normalization.
var muxBraceParam = regexp.MustCompile(`\{([^}]+)\}`)

// perfHexFallback matches hex IDs for perf path normalization fallback.
var perfHexFallback = regexp.MustCompile(`[0-9a-f]{8,}`)

// slowPathRawCap bounds, in runes, the raw request path stored per slow
// query. A single pathological URL (long query string, repeated segments)
// must not bloat the in-memory slow-query ring or the perf dashboard. #392.
const slowPathRawCap = 128

// normalizeSlowPath pairs the normalized route key (already :id-folded by the
// perf middleware, matching the endpoints table) with a sanitised,
// length-capped copy of the raw request path. The slow-query row then carries
// both the stable route template and a bounded view of the actual URL, so the
// endpoint key and the slow-query path no longer disagree (#392).
//
// It is a pure, read-only string transform. "Sanitise" here means dropping
// ASCII control characters (which would otherwise mangle the row); it does
// NOT make the value HTML-safe — the perf dashboard escapes it at render time
// (public/perf.js, #392). This function only bounds length and strips control
// bytes, rune-safe so a multibyte character is never split at the cap.
//
// #394 F3/F4: BOTH halves are sanitised and capped, so neither the control
// chars nor the length of the key side can escape the bound. The stored value
// is therefore at most 2*slowPathRawCap runes (+ a per-half ellipsis + the
// joining space), regardless of how long or hostile either input is.
func normalizeSlowPath(key, raw string) string {
	capped := sanitizeSlowPathComponent(raw)
	// Unmatched routes fold to key == raw path (see perfMiddleware). There the
	// template IS the raw path, so emit the capped form once instead of
	// "<raw> <raw>". Compare against the original raw, not the capped copy.
	if key == "" || key == raw {
		return capped
	}
	return sanitizeSlowPathComponent(key) + " " + capped
}

// sanitizeSlowPathComponent drops ASCII control characters (incl. CR/LF/TAB)
// and caps the result at slowPathRawCap runes, rune-safe so a multibyte
// character is never split at the cap. An ellipsis marks truncation. #394.
func sanitizeSlowPathComponent(s string) string {
	var b strings.Builder
	n := 0
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue // strip ASCII control characters (incl. CR/LF/TAB)
		}
		if n >= slowPathRawCap {
			b.WriteRune('…') // ellipsis marks truncation
			break
		}
		b.WriteRune(r)
		n++
	}
	return b.String()
}

// handleBatchObservations returns observations for multiple hashes in a single request.
// POST /api/packets/observations with JSON body: {"hashes": ["abc123", "def456", ...]}
// Response: {"results": {"abc123": [...observations...], "def456": [...], ...}}
// Limited to 200 hashes per request to prevent abuse.
func (s *Server) handleBatchObservations(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Hashes []string `json:"hashes"`
	}
	// #334: cap the body in bytes before parsing it. maxHashes below is a
	// cardinality limit that only applies once the JSON is already decoded.
	if !decodeLimitedJSONBody(w, r, maxBatchObservationsBodyBytes, &body) {
		return
	}
	const maxHashes = 200
	if len(body.Hashes) > maxHashes {
		writeError(w, 400, fmt.Sprintf("too many hashes (max %d)", maxHashes))
		return
	}
	if len(body.Hashes) == 0 {
		writeJSON(w, map[string]interface{}{"results": map[string]interface{}{}})
		return
	}

	results := make(map[string][]ObservationResp, len(body.Hashes))
	if s.store != nil {
		// #1397: the filter is read once, and only when there is a score
		// to filter.
		var scores observationScoreFilter
		scoresRead := false
		for _, hash := range body.Hashes {
			obs := s.store.GetObservationsForHash(hash)
			if len(obs) > 0 && !scoresRead {
				scores, scoresRead = s.observationScoreFilter(), true
			}
			results[hash] = mapSliceToObservations(obs, scores)
		}
	}
	writeJSON(w, map[string]interface{}{"results": results})
}

func (s *Server) handlePacketDetail(w http.ResponseWriter, r *http.Request) {
	param := mux.Vars(r)["id"]
	var packet map[string]interface{}
	fromDB := false

	isHash := hashPattern.MatchString(strings.ToLower(param))
	// #1023: a hidden identity's packet the store holds is not looked up in
	// the DB either: it is unknown.
	if s.store != nil && s.store.hidesPacketParam(param, isHash) {
		writeError(w, 404, "Not found")
		return
	}
	if s.store != nil {
		if isHash {
			packet = s.store.GetPacketByHash(param)
		}
		if packet == nil {
			id, parseErr := strconv.Atoi(param)
			if parseErr == nil {
				packet = s.store.GetTransmissionByID(id)
				if packet == nil {
					packet = s.store.GetPacketByID(id)
				}
			}
		}
	}
	// DB fallback: in-memory PacketStore prunes old entries, but the SQLite
	// DB retains them and is the source for /api/nodes recentAdverts. Without
	// this fallback, links from node-detail pages 404 once the packet ages out.
	if packet == nil && s.db != nil {
		if isHash {
			if dbPkt, err := s.db.GetPacketByHash(param); err == nil && dbPkt != nil {
				packet = dbPkt
				fromDB = true
			}
		}
		if packet == nil {
			if id, parseErr := strconv.Atoi(param); parseErr == nil {
				if dbPkt, err := s.db.GetTransmissionByID(id); err == nil && dbPkt != nil {
					packet = dbPkt
					fromDB = true
				}
			}
		}
	}
	if packet != nil && fromDB {
		hidden, err := s.hiddenRows()
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		if hidden.hidesRow(packet["payload_type"], packet["decoded_json"], false) {
			packet = nil
		}
	}
	if packet == nil {
		writeError(w, 404, "Not found")
		return
	}

	hash, _ := packet["hash"].(string)
	var observations []map[string]interface{}
	if s.store != nil {
		observations = s.store.GetObservationsForHash(hash)
	}
	if len(observations) == 0 && fromDB && s.db != nil && hash != "" {
		observations = s.db.GetObservationsForHash(hash)
	}
	// Upstream #1999: give each observation its OWN wire bytes. Neither the
	// store nor the DB observation query carries them — both deliberately drop
	// observations.raw_hex (#881) on the belief that one content hash means one
	// frame. Observations of one transmission legitimately differ in their path
	// bytes, so without this the detail view showed the canonical frame for
	// every observation, which can contradict the path_json shown beside it.
	//
	// One query for the whole request, after the store lock is released. A
	// stored per-observation frame WINS over whatever is already in the map:
	// on the store path enrichObsWithTx has already put the transmission's
	// canonical frame there. Only where no frame is stored does the canonical
	// value stand, which also fills the DB-fallback path, whose observation
	// query selects no raw_hex at all.
	canonicalHex, _ := packet["raw_hex"].(string)
	if s.db != nil && hash != "" && len(observations) > 0 {
		byObsID, err := s.db.ObservationRawHexForHash(hash)
		if err != nil {
			log.Printf("ERROR packet detail observation-frame lookup failed for hash %s: %v", hash, err)
			writeError(w, http.StatusInternalServerError, "Failed to load observation frames")
			return
		}
		for _, obs := range observations {
			if id, ok := obs["id"].(int); ok {
				if hx := byObsID[id]; hx != "" {
					obs["raw_hex"] = hx
					continue
				}
			}
			if existing, ok := obs["raw_hex"].(string); ok && existing != "" {
				continue
			}
			if canonicalHex != "" {
				obs["raw_hex"] = canonicalHex
			}
		}
	}
	observationCount := len(observations)
	if observationCount == 0 {
		observationCount = 1
	}

	var pathHops []interface{}
	if pj, ok := packet["path_json"]; ok && pj != nil {
		if pjStr, ok := pj.(string); ok && pjStr != "" {
			json.Unmarshal([]byte(pjStr), &pathHops)
		}
	}
	if pathHops == nil {
		pathHops = []interface{}{}
	}

	var scores observationScoreFilter // #1397: read only when there are observations
	if len(observations) > 0 {
		scores = s.observationScoreFilter()
	}
	writeJSON(w, PacketDetailResponse{
		Packet:           packet,
		Path:             pathHops,
		ObservationCount: observationCount,
		Observations:     mapSliceToObservations(observations, scores),
	})
}

func (s *Server) handleDecode(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Hex string `json:"hex"`
	}
	// #334: cap the body in bytes before parsing it.
	if !decodeLimitedJSONBody(w, r, maxDecodeBodyBytes, &body) {
		return
	}
	hexStr := strings.TrimSpace(body.Hex)
	if hexStr == "" {
		writeError(w, 400, "hex is required")
		return
	}
	decoded, err := DecodePacket(hexStr, true)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	writeJSON(w, DecodeResponse{
		Decoded: map[string]interface{}{
			"header":  decoded.Header,
			"path":    decoded.Path,
			"payload": decoded.Payload,
		},
	})
}

// --- Node Handlers ---

// nodeListPostFilters bundles the filters handleNodes applies AFTER
// the SQL LIMIT/OFFSET page comes back from the DB: geo_filter (#730),
// node blacklist, hidden-name-prefix (#1181), area membership, and (#1862)
// hasScope/hashRegions relay filters. Kept together so handleNodes'
// pagination-compensation loop (see below) can apply the exact same
// predicate (keep) to every DB row it pulls.
type nodeListPostFilters struct {
	cfg       *Config
	geoFilter *GeoFilterConfig // resolved once via s.getGeoFilter() — cfgMu guards this field, see routes.go:53
	applyGeo  bool
	// scope is the area and #740 DAGI filter (#1217: shared with
	// /api/observers).
	scope nodeScope

	// relayMap backs hasScope/hashRegions below — the bulk pubkey ->
	// RepeaterRelayInfo map (see GetRepeaterRelayInfoMap), keyed by
	// lowercase pubkey. nil when the in-memory store is unavailable (DB-
	// only mode): lookups then degrade to a zero-value RepeaterRelayInfo
	// (no known transported scopes), same as any pubkey missing from the map.
	relayMap map[string]RepeaterRelayInfo
	// hasScope implements ?hasScope=true|false (#1862): nil = not
	// requested, otherwise a node must have (true) or must not have
	// (false) at least one entry in TransportedScopes to match.
	hasScope *bool
	// hashRegions implements ?hashRegion=#eu,#be (#1862): normalized
	// (lowercased, "#" stripped) region names, OR-matched against a
	// node's TransportedScopes. nil/empty = not requested.
	hashRegions map[string]bool
}

// relayInfoFor looks up f.relayMap by lowercase pubkey, returning a
// zero-value RepeaterRelayInfo (empty TransportedScopes) for a pubkey with
// no relay activity or when relayMap itself is nil.
func (f nodeListPostFilters) relayInfoFor(pk string) RepeaterRelayInfo {
	if f.relayMap == nil {
		return RepeaterRelayInfo{}
	}
	return f.relayMap[strings.ToLower(pk)]
}

// keepIdentity is the part of keep that does not depend on the request's
// area or relay filters: geo_filter (#730) and the identity rule. The role
// pills (#2129) count by it, so they cannot drift from the list.
func (f nodeListPostFilters) keepIdentity(pk, name string, lat, lon interface{}, foreign bool) bool {
	// Foreign-flagged nodes (#730) are kept even when their GPS lies
	// outside the geofilter polygon: operators need to SEE bridged or
	// leaked nodes, not have them filtered away.
	if f.geoFilter != nil && f.applyGeo && !foreign && !NodePassesGeoFilter(lat, lon, f.geoFilter) {
		return false
	}
	return !nodeListHidden(f.cfg, pk, name)
}

// identityActive reports whether keepIdentity can drop a row.
func (f nodeListPostFilters) identityActive() bool {
	return (f.geoFilter != nil && f.applyGeo) || len(f.cfg.NodeBlacklist) > 0 || len(f.cfg.HiddenNamePrefixes) > 0
}

// keep reports whether one DB row survives every post-filter. handleNodes
// applies it row by row so it knows the DB row a page ends at (#1057).
func (f nodeListPostFilters) keep(node jsonObject) bool {
	pk, _ := node["public_key"].(string)
	name, _ := node["name"].(string)
	foreign, _ := node["foreign"].(bool)
	if !f.keepIdentity(pk, name, node["lat"], node["lon"], foreign) {
		return false
	}
	if !f.scope.passes(pk) {
		return false
	}
	if f.hasScope != nil || len(f.hashRegions) > 0 {
		info := f.relayInfoFor(pk)
		if f.hasScope != nil && (len(info.TransportedScopes) > 0) != *f.hasScope {
			return false
		}
		if len(f.hashRegions) > 0 {
			matched := false
			for _, rs := range info.TransportedScopes {
				if f.hashRegions[strings.ToLower(strings.TrimPrefix(rs, "#"))] {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
	}
	return true
}

// active reports whether any post-filter could actually drop a row — used
// to skip the compensation loop entirely on the (common) unfiltered path.
func (f nodeListPostFilters) active() bool {
	return (f.geoFilter != nil && f.applyGeo) || len(f.cfg.NodeBlacklist) > 0 ||
		len(f.cfg.HiddenNamePrefixes) > 0 || f.scope.active() ||
		f.hasScope != nil || len(f.hashRegions) > 0
}

func (s *Server) handleNodes(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	requestedLimit := queryLimit(r, 50, s.cfg.ListLimits.NodesMax)
	requestedOffset := queryOffset(r)
	role, search, before := q.Get("role"), q.Get("search"), q.Get("before")
	lastHeard, sortBy, region := q.Get("lastHeard"), q.Get("sortBy"), q.Get("region")

	// geo_filter applies to the node list (and therefore the live map,
	// which lists straight off this endpoint) BY DEFAULT when configured —
	// the long-standing #730 declutter behavior. Every deployment that
	// already had geo_filter set before GeoFilterExemptNodeList existed
	// keeps getting exactly that, unchanged: the field is absent from
	// their config.json, which decodes to false, which preserves the
	// default. A deployment that wants geo_filter purely for
	// foreign_advert classification/analytics — without also hiding
	// out-of-polygon nodes from the map — opts out via
	// GeoFilterExemptNodeList. ?geoFilter=0 / ?geoFilter=1 overrides
	// either default for a single request. geo_filter's own ingestor-side
	// tagging (and the explicit prune-geo-filter admin flow) are
	// unaffected either way — this only gates the passive declutter view.
	applyGeoFilter := !s.cfg.GeoFilterExemptNodeList
	switch q.Get("geoFilter") {
	case "1", "true":
		applyGeoFilter = true
	case "0", "false":
		applyGeoFilter = false
		// Any other value (including absent) falls through to the deployment default.
	}

	filters := nodeListPostFilters{cfg: s.cfg, geoFilter: s.getGeoFilter(), applyGeo: applyGeoFilter}

	// #1862: ?hasScope=true|false and ?hashRegion=#eu,#be filter the node
	// list by relay activity — which repeaters have (or haven't) ever
	// transported a region-scoped packet, and specifically which
	// region(s). Both read the same bulk relay-info map TransportedScopes
	// already backs elsewhere (Scopes tab's "Repeaters Never Relaying Any
	// Scope"), fetched once here (not per-page) since it's independent of
	// pagination.
	if hs := q.Get("hasScope"); hs == "true" || hs == "false" {
		v := hs == "true"
		filters.hasScope = &v
	}
	if hr := q.Get("hashRegion"); hr != "" {
		filters.hashRegions = make(map[string]bool)
		for _, part := range strings.Split(hr, ",") {
			part = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(part), "#")))
			if part != "" {
				filters.hashRegions[part] = true
			}
		}
	}
	if s.store != nil && (filters.hasScope != nil || len(filters.hashRegions) > 0) {
		filters.relayMap = s.store.GetRepeaterRelayInfoMap(s.cfg.GetHealthThresholds().RelayActiveHours)
	}

	// ?area= and the #740 DAGI params (?kommune= / ?landsdel= /
	// ?dkregion= / ?postnr=), resolved by the helper /api/observers shares.
	filters.scope = s.nodeListScope(q)
	dagiInfo := filters.scope.dagiInfo

	var nodes []map[string]interface{}
	var counts map[string]int
	var total int
	nextOffset := requestedOffset // #1057: DB row the next page starts at

	if !filters.active() {
		// Fast path: nothing can drop a row post-LIMIT, so a single DB
		// page is exactly what the client asked for.
		var err error
		nodes, total, counts, err = s.db.GetNodes(requestedLimit, requestedOffset, role, search, before, lastHeard, sortBy, region)
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		nextOffset = requestedOffset + len(nodes)
	} else {
		// Compensation loop (fixes #1861-class truncation): geo_filter,
		// blacklist, hidden-name-prefix, and area all filter the page
		// AFTER the SQL LIMIT already fixed its size, so a page that was
		// genuinely full at the DB layer can come back shorter than
		// `requestedLimit`. The client's pagination loop (fetchAllNodes,
		// public/app.js) treats "shorter page than requested" as "this
		// was the last page" and stops — so a single filtered-out row
		// anywhere in a page used to silently truncate everything after
		// it (e.g. the live map showing ~450 of ~1300 GPS-valid nodes
		// because a hidden-prefix node happened to fall in page 1).
		// Keep pulling more DB pages and re-filtering until we've
		// collected `requestedLimit` rows or the DB itself runs out
		// (a raw page shorter than requested = genuine end of data).
		//
		// #1057: ?offset= and nextOffset count DB rows. The loop stops at
		// the row that fills the page, and nextOffset is the row after it,
		// so the next request resumes exactly there: no row is returned
		// twice and none is skipped. (Advancing by rows *returned* made
		// every later page start inside rows already scanned.)
		const maxIterations = 50 // bounds worst case to 50*requestedLimit DB rows scanned
		curOffset := requestedOffset
		exhaustedIterations := true
		for iter := 0; iter < maxIterations; iter++ {
			page, _, pageCounts, err := s.db.GetNodes(requestedLimit, curOffset, role, search, before, lastHeard, sortBy, region)
			if err != nil {
				writeError(w, 500, err.Error())
				return
			}
			if counts == nil {
				counts = pageCounts
			}
			for i, node := range page {
				nextOffset = curOffset + i + 1
				if filters.keep(node) {
					nodes = append(nodes, node)
					if len(nodes) == requestedLimit {
						break
					}
				}
			}
			curOffset += requestedLimit
			if len(page) < requestedLimit || len(nodes) >= requestedLimit {
				exhaustedIterations = false
				break
			}
		}
		if exhaustedIterations {
			// Only reachable if a post-filter is dropping an extreme,
			// sustained run of consecutive rows (>50*requestedLimit) —
			// astronomically unlikely for blacklist/hidden-prefix in
			// practice, but log it so a truncated response is diagnosable
			// instead of silently under-filling the page.
			log.Printf("WARN handleNodes: pagination compensation loop hit maxIterations=%d (offset=%d, limit=%d) — returning %d rows, possibly short",
				maxIterations, requestedOffset, requestedLimit, len(nodes))
		}
		// total reflects only this returned page-slice under any active
		// post-filter, not a true all-pages count — matches the
		// pre-existing filtered-path semantics (each filter block used to
		// set total = len(filtered) the same way). fetchAllNodes
		// (public/app.js) never reads `total` for its own pagination
		// termination — it relies on page-length — so this is display-only
		// and safe to leave approximate.
		total = len(nodes)
	}

	// #2129: the pills count by the list's identity rule. Only when that
	// rule can drop a row; otherwise the four COUNTs above stand.
	if filters.identityActive() {
		counts = s.visibleRoleCounts.get(filters, s.db)
	}

	if s.store != nil {
		hashInfo := s.store.GetNodeHashSizeInfo()
		lastKnown := s.store.LastKnownAdverts() // #807
		relayWindow := s.cfg.GetHealthThresholds().RelayActiveHours
		// #1257: bulk-compute relay info + usefulness scores ONCE per
		// request (cached 15s) instead of calling the per-node helpers
		// inside the loop. The per-node calls each grabbed their own
		// RLock and walked byPathHop[pk] + byPayloadType, blowing
		// /api/nodes up to 30+s on busy networks.
		var relayMap map[string]RepeaterRelayInfo
		var usefulMap map[string]float64
		needsRelay := false
		for _, node := range nodes {
			if role, _ := node["role"].(string); role == "repeater" || role == "room" {
				needsRelay = true
				break
			}
		}
		if needsRelay {
			relayMap = s.store.GetRepeaterRelayInfoMap(relayWindow)
			usefulMap = s.store.GetRepeaterUsefulnessScoreMap()
		}
		// Bridge axis (#672 axis 2 of 4). Snapshot is an atomic load
		// — safe to call regardless of needsRelay, and we want the
		// score on repeater rows specifically.
		bridgeMap := s.store.GetBridgeScoreMap()
		// Coverage + Redundancy axes (#672 axes 3 & 4). Atomic snapshots,
		// same discipline as the bridge map.
		coverageMap := s.store.GetCoverageScoreMap()
		redundancyMap := s.store.GetRedundancyScoreMap()
		// Whether the structural-axis recomputer has produced a snapshot yet:
		// distinguishes a genuinely isolated repeater (real "F") from cold
		// start (grade withheld) for the all-zero node (#1762 MAJOR-4).
		axesComputed := s.store.UsefulnessAxesComputed()
		// Population max of the raw Traffic axis, used to max-normalize
		// traffic into the composite (the other three axes are already
		// max-normalized; #1762 review).
		maxUseful := maxFloat(usefulMap)
		for _, node := range nodes {
			if pk, ok := node["public_key"].(string); ok {
				EnrichNodeWithHashSize(node, hashInfo[pk])
				EnrichNodeWithLastKnownHashSize(node, lastKnown[pk].HashSize)
				mbEntry, _ := s.store.GetMultibyteCapFor(pk)
				EnrichNodeWithMultiByte(node, mbEntry)
				if role, _ := node["role"].(string); role == "repeater" || role == "room" {
					info, _ := lookupRelayInfo(relayMap, pk)
					info.WindowHours = relayWindow
					if info.LastRelayed != "" {
						node["last_relayed"] = info.LastRelayed
					}
					node["relay_active"] = info.RelayActive
					node["relay_count_1h"] = info.RelayCount1h
					node["relay_count_24h"] = info.RelayCount24h
					node["unscoped_relay_count_24h"] = info.UnscopedRelayCount24h
					node["est_airtime_pct_24h"] = info.EstAirtimePct24h
					node["est_airtime_peak_pct"] = info.EstAirtimePeakPct
					// #1751: region scopes this repeater has transported.
					// Set only when non-empty so the field is absent for
					// nodes without scopes / on older schemas.
					if len(info.TransportedScopes) > 0 {
						node["transported_scopes"] = info.TransportedScopes
					}
					// Map scope-filter parity follow-up: subset of the above
					// relayed within the activity window, i.e. still a live
					// signal rather than "carried this scope at some point
					// while the in-memory index happened to still hold it."
					if len(info.TransportedScopesRecent) > 0 {
						node["transported_scopes_recent"] = info.TransportedScopesRecent
					}
					// #672 4-axis usefulness. traffic_share_score keeps the
					// raw per-axis Traffic value (#1456); the structural axes
					// are surfaced individually; the composite uses the
					// max-normalized traffic so its 0.20 weight is real.
					trafficRaw := lookupUsefulnessScore(usefulMap, pk)
					trafficNorm := 0.0
					if maxUseful > 0 {
						trafficNorm = trafficRaw / maxUseful
					}
					enrichNodeUsefulness(node, trafficRaw, usefulnessAxes{
						Traffic:    trafficNorm,
						Bridge:     lookupUsefulnessScore(bridgeMap, pk),
						Coverage:   lookupUsefulnessScore(coverageMap, pk),
						Redundancy: lookupUsefulnessScore(redundancyMap, pk),
					}, axesComputed)
				}
			}
		}
	}
	cache := s.foreignCache()
	for _, node := range nodes {
		addForeignGeo(cache, node)
	}
	s.enrichNodesWithOwnerBadges(r.Context(), nodes) // #1127: one snapshot, no query per node
	writeJSON(w, NodeListResponse{Nodes: nodes, Total: total, Counts: counts, Limit: requestedLimit, NextOffset: nextOffset, Dagi: dagiInfo})
}

func (s *Server) handleNodeSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	if strings.TrimSpace(q) == "" {
		writeJSON(w, NodeSearchResponse{Nodes: []map[string]interface{}{}})
		return
	}
	// Blacklisted and hidden-prefix nodes are dropped before the 10-row cap
	// (#1181, #1232), so 10 rows means "maybe more", fewer means "all".
	var keep func(pubkey, name string) bool
	if s.cfg.HasNodeBlacklist() || len(s.cfg.EnforcedHiddenNamePrefixes()) > 0 {
		keep = func(pubkey, name string) bool {
			return !s.cfg.IsBlacklisted(pubkey) && !s.cfg.IsNameHidden(name)
		}
	}
	nodes, err := s.db.SearchNodes(strings.TrimSpace(q), 10, keep)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	cache := s.foreignCache()
	for _, node := range nodes {
		addForeignGeo(cache, node)
	}
	writeJSON(w, NodeSearchResponse{Nodes: nodes})
}

func (s *Server) handleNodeDetail(w http.ResponseWriter, r *http.Request) {
	pubkey := mux.Vars(r)["pubkey"]
	if s.cfg.IsBlacklisted(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	node, err := s.db.GetNodeByPubkey(pubkey)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	// Issue #772: short-URL fallback. If exact pubkey lookup misses and the
	// path looks like a hex prefix (>=8 chars, <64), try prefix resolution.
	if node == nil && len(pubkey) >= 8 && len(pubkey) < 64 {
		resolved, ambiguous, perr := s.db.GetNodeByPrefix(pubkey)
		if perr != nil {
			writeError(w, 500, perr.Error())
			return
		}
		if ambiguous {
			writeError(w, http.StatusConflict, "Ambiguous prefix: multiple nodes match. Use a longer prefix.")
			return
		}
		if resolved != nil {
			if pk, _ := resolved["public_key"].(string); pk != "" && s.cfg.IsBlacklisted(pk) {
				writeError(w, 404, "Not found")
				return
			}
			node = resolved
		} else {
			// #1038 M5: no nodes row has the prefix; an inactive-only node's
			// short key (the time machine sends one) opens its inactive page.
			full, ambiguous, ierr := s.inactiveKeyByPrefix(r.Context(), pubkey)
			if ierr != nil {
				writeError(w, 500, ierr.Error())
				return
			}
			if ambiguous {
				writeError(w, http.StatusConflict, "Ambiguous prefix: multiple nodes match. Use a longer prefix.")
				return
			}
			if full != "" {
				pubkey = full
			}
		}
	}
	if node == nil {
		s.writeNodeNotFound(w, r, pubkey)
		return
	}
	// Hide the node when its name matches an operator-configured prefix
	// (#1181). 404 mirrors the blacklist behaviour above — callers learn
	// nothing about whether the row exists.
	if name, _ := node["name"].(string); s.cfg.IsNameHidden(name) {
		writeError(w, 404, "Not found")
		return
	}
	if pk, _ := node["public_key"].(string); pk != "" {
		pubkey = pk
	}

	if s.store != nil {
		hashInfo := s.store.GetNodeHashSizeInfo()
		EnrichNodeWithHashSize(node, hashInfo[pubkey])
		EnrichNodeWithLastKnownHashSize(node, s.store.LastKnownAdverts()[pubkey].HashSize) // #807
		mbEntry, _ := s.store.GetMultibyteCapFor(pubkey)
		EnrichNodeWithMultiByte(node, mbEntry)
		if role, _ := node["role"].(string); role == "repeater" || role == "room" {
			ht := s.cfg.GetHealthThresholds()
			info := s.store.GetRepeaterRelayInfo(pubkey, ht.RelayActiveHours)
			if info.LastRelayed != "" {
				node["last_relayed"] = info.LastRelayed
			}
			node["relay_active"] = info.RelayActive
			node["relay_window_hours"] = info.WindowHours
			node["relay_count_1h"] = info.RelayCount1h
			node["relay_count_24h"] = info.RelayCount24h
			if role == "repeater" {
				name, _ := node["name"].(string)
				if totals, ok := s.nodeAreaRelay(pubkey, name); ok {
					node["area_relay_24h"] = totals
				}
			}
			node["unscoped_relay_count_24h"] = info.UnscopedRelayCount24h
			node["est_airtime_pct_24h"] = info.EstAirtimePct24h
			node["est_airtime_peak_pct"] = info.EstAirtimePeakPct
			// #1751: region scopes this repeater has transported. Set only
			// when non-empty (absent for no-scope nodes / older schemas).
			if len(info.TransportedScopes) > 0 {
				node["transported_scopes"] = info.TransportedScopes
			}
			// Map scope-filter parity follow-up (see handleNodes for the
			// field contract).
			if len(info.TransportedScopesRecent) > 0 {
				node["transported_scopes_recent"] = info.TransportedScopesRecent
			}
			// #1787: another repeater or room server with the same first
			// key byte(s) that hears the same nodes, from the
			// hash-collisions recomputer's index (one map read); hidden
			// nodes and neighbours left out, the hidden rule read only for
			// a node that has partners. Absent when there is none.
			if pp := s.store.PrefixPartnersFor(pubkey, s.hiddenIdentities); len(pp) > 0 {
				node["prefix_partners"] = pp
			}
			// #672 4-axis usefulness (see handleNodes for the field
			// contract). traffic_share_score keeps the raw per-axis
			// Traffic value (#1456); the composite uses the
			// population-max-normalized traffic (#1762 review).
			usefulMap := s.store.GetRepeaterUsefulnessScoreMap()
			trafficRaw := lookupUsefulnessScore(usefulMap, pubkey)
			trafficNorm := 0.0
			if mx := maxFloat(usefulMap); mx > 0 {
				trafficNorm = trafficRaw / mx
			}
			enrichNodeUsefulness(node, trafficRaw, usefulnessAxes{
				Traffic:    trafficNorm,
				Bridge:     s.store.GetBridgeScore(pubkey),
				Coverage:   s.store.GetCoverageScore(pubkey),
				Redundancy: s.store.GetRedundancyScore(pubkey),
			}, s.store.UsefulnessAxesComputed())
		}
	}

	// #2073: adverts per route class and per-class counts, only on request
	// (include=advertRoutes; the node page sends it, other callers of this
	// endpoint do not pay for it). Same visibility rule as the rest of node
	// detail plus identityHidden (#68), which also covers the observer
	// blacklist and observer names, checked before the breakdown's cache; a
	// failed lookup fails closed. A hidden identity gets neither the new
	// fields nor route_class on recentAdverts (it is route_mask data too).
	advertRoutes := wantsNodeAdvertRoutes(r)
	if advertRoutes {
		hidden, err := s.isIdentityHidden(r.Context(), pubkey)
		if err != nil {
			log.Printf("WARN isIdentityHidden(%s): %v", pubkey, err)
		}
		advertRoutes = err == nil && !hidden
	}

	addForeignGeo(s.foreignCache(), node)
	s.enrichNodeDetailWithOwnerBadge(r.Context(), node, pubkey) // #1127

	// #1143: GetRecentTransmissionsForNode no longer accepts a name fallback;
	// attribution is strict exact-match on the indexed from_pubkey column.
	recentAdverts, _ := s.db.GetRecentTransmissionsForNode(pubkey, 20, advertRoutes)

	resp := NodeDetailResponse{
		Node:          node,
		RecentAdverts: recentAdverts,
		Replacement:   s.nodeReplacementFor(pubkey), // #1340 M3
	}
	// The pages' Telemetry button, on the same
	// opt-in and after the same identity check (advertRoutes is false for a
	// hidden identity or a failed lookup), which is the rule's identity half:
	// one more statement while gatewayTelemetry is on, none otherwise. A
	// failed read leaves the button out.
	if advertRoutes {
		shown, err := s.nodeDetailTelemetry(r.Context(), pubkey)
		if err != nil {
			log.Printf("WARN nodeDetailTelemetry(%s): %v", pubkey, err)
		}
		resp.Telemetry = shown
	}
	// Companion Scouts: the node page offers the claim link and the owner
	// count on a companion that is a Scout now (the link rule, account
	// scout.go), after the same identity check. This answer needs no
	// session, so a Scout whose state is off is left out (scoutShown). One
	// read by the observers' primary key, only for a companion while the
	// gateway schema is there; a failed read leaves the mark out.
	if role, _ := node["role"].(string); advertRoutes && strings.EqualFold(role, "companion") {
		if scout, err := s.scoutShown(r.Context(), pubkey); err != nil {
			log.Printf("WARN scoutShown(%s): %v", pubkey, err)
		} else if scout {
			node["scout"] = true
		}
	}
	var floodFromScan *int
	if advertRoutes {
		if res, err := s.nodeAdvertRoutes(pubkey, time.Now()); err == nil {
			resp.RecentAdvertsByRoute = &res.byRoute
			resp.AdvertCounts = &res.counts
			resp.AdvertIntervals = &res.intervals
			floodFromScan = res.floodAdvertCount7d
		} else {
			log.Printf("WARN nodeAdvertRoutes(%s): %v", pubkey, err)
		}
	}

	// Windowed flood-advert count (7d): only the mesh-wide-airtime advert kind,
	// separated from zero-hop adverts so a nearby observer hearing a node's
	// cheap local adverts does not inflate the number. Consumed by the ArcScope
	// repeater advisor to rate advert hygiene. Always fresh, never cached: a
	// breakdown scan this request ran itself yields the identical number
	// (GetNodeAdvertRoutes), otherwise it is counted here.
	if floodFromScan != nil {
		node["flood_advert_count_7d"] = *floodFromScan
	} else if n, err := s.db.CountFloodAdvertsForNode(pubkey, 7*24, floodAdvertRowCap); err == nil {
		node["flood_advert_count_7d"] = n
	} else {
		log.Printf("WARN CountFloodAdvertsForNode(%s): %v", pubkey, err)
	}

	// Every node gets an approximate position cross-check via the same
	// neighbor-centroid estimate (and geo-sanity filter) that backs
	// Position-Fix Coverage Gaps, View Path's approx markers, and
	// Suspicious GPS Positions. For a node with no real fix this FILLS IN
	// a position (see the "real fix" convention note below); for a node
	// that already reports one, this lets the detail page show both side
	// by side, and a distance between them, so a node flagged by
	// Suspicious GPS Positions can be visually cross-checked here instead
	// of just trusting the flag.
	//
	// Same "real fix" convention as
	// GetNodesForAreaAnalytics/GetNodesForScopeAdoption: lat/lon both
	// present AND non-zero -- some nodes advertise (0,0) as a "no GPS lock
	// yet" sentinel rather than omitting lat/lon entirely, and without this
	// check those nodes never got an estimate (nor a good real map either,
	// since (0,0) plots off the coast of Africa).
	nodeLat, hasLat := node["lat"].(float64)
	nodeLon, hasLon := node["lon"].(float64)
	hasRealFix := hasLat && hasLon && !(nodeLat == 0 && nodeLon == 0)
	// #740 M1: the postnummer and kommune of the node's own position, from
	// the DAGI membership cache (one map lookup; absent while it is cold).
	if hasRealFix && s.store != nil {
		if p := s.store.nodePlace(pubkey, nodeLat, nodeLon); p != nil {
			node["place"] = p
		}
	}
	if _, lat, lon, contributorCount, _, ok := s.estimateNodePosition(pubkey); ok {
		node["estimated_lat"] = lat
		node["estimated_lon"] = lon
		node["estimated_contributor_count"] = contributorCount
		if hasRealFix {
			node["estimated_distance_km"] = haversineKm(nodeLat, nodeLon, lat, lon)
		}
	}

	writeJSON(w, resp)
}

// advertTimerRole: the roles whose firmware sends adverts on the
// advert.interval / flood.advert.interval timers (repeaters and room
// servers), the only ones the health advertIntervals opt-in scans for.
func advertTimerRole(role string) bool {
	return strings.EqualFold(role, "repeater") || strings.EqualFold(role, "room")
}

func (s *Server) handleNodeHealth(w http.ResponseWriter, r *http.Request) {
	pubkey := mux.Vars(r)["pubkey"]
	if s.cfg.IsBlacklisted(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	if s.isPubkeyHidden(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	if s.store != nil {
		result, err := s.store.GetNodeHealth(pubkey, time.Now().UTC())
		if err != nil || result == nil {
			writeError(w, 404, "Not found")
			return
		}
		// My Mesh opts into the existing node-detail estimator on the same
		// health request. Keep the expensive route scan/cache out of default
		// health calls and out of roles without advert timers, and apply its
		// privacy gate first. Room servers run the same CommonCLI advert
		// timers as repeaters (MeshCore examples/simple_room_server,
		// updateAdvertTimer / updateFloodAdvertTimer), so the #1076 check
		// needs their intervals too.
		if wantsNodeInclude(r, "advertIntervals") {
			node, _ := result["node"].(map[string]interface{})
			if role, _ := node["role"].(string); advertTimerRole(role) {
				hidden, hideErr := s.isIdentityHidden(r.Context(), pubkey)
				if hideErr != nil {
					log.Printf("WARN isIdentityHidden(%s): %v", pubkey, hideErr)
				}
				if hideErr == nil && !hidden {
					if adverts, advertErr := s.nodeAdvertRoutes(pubkey, time.Now()); advertErr == nil {
						result["advertIntervals"] = adverts.intervals
						result["advertRouteBackfill"] = adverts.counts.RouteMaskBackfill
					} else {
						log.Printf("WARN nodeAdvertRoutes(%s): %v", pubkey, advertErr)
					}
				}
			}
		}
		// Hidden observer identities leave the Heard By lists (#76).
		direct, _ := result["directObservers"].([]HeardDirectObserver)
		relay, _ := result["relayObservers"].([]HeardRelayObserver)
		hidden, hideErr := s.heardByHiddenFilter(r.Context(), heardByIDs(nil, direct, relay))
		if hideErr != nil {
			log.Printf("WARN heard-by visibility(%s): %v", pubkey, hideErr)
			writeError(w, 500, "observer visibility lookup failed")
			return
		}
		applyVisibleHeardBy(result, hidden)
		writeJSON(w, result)
		return
	}
	writeError(w, 404, "Not found")
}

func (s *Server) handleBulkHealth(w http.ResponseWriter, r *http.Request) {
	lim := queryLimit(r, 50, s.cfg.ListLimits.BulkHealthMax)

	if s.store != nil {
		region := r.URL.Query().Get("region")
		area := s.lenientScope(r.URL.Query()) // #740 M2: unknown codes dropped, like an unknown area
		// #2043: served from the per-query cache. The rows are shared with
		// every reader, so everything below builds new rows and lists.
		cached, err := s.store.BulkHealthContext(r.Context(), lim, region, area)
		if err != nil {
			return // the client left while waiting for a walk (#2120)
		}
		// Who is shown follows each node's current nodes row, read now for
		// every cached row in one query, as master read it per request: a
		// node renamed to a hidden marker, blacklisted, or gone from nodes
		// leaves the very next answer, and one that shows itself again is
		// back under its new name (#2049 review F1). The rule is the
		// aggregate views' (#1023 M3, as topology uses): both blacklists,
		// HiddenNamePrefixes and the hidden-identity snapshot. The node's own
		// observer row counts too: a key whose current observer (or
		// inactive-node) name has a hidden prefix is hidden now, read live as
		// the Heard By filter reads observer names, not at the snapshot's next
		// rebuild (#2049 review round 2).
		keys := make([]string, len(cached))
		for i := range cached {
			keys[i] = cached[i].PublicKey
		}
		live, err := s.db.bulkHealthLiveNodes(r.Context(), keys)
		if err != nil {
			log.Printf("WARN bulk-health node visibility: %v", err)
			writeError(w, 500, "node visibility lookup failed")
			return
		}
		// nil when no hidden-name prefix is configured.
		hiddenNames, err := s.hiddenIdentityNames(r.Context(), keys)
		if err != nil {
			log.Printf("WARN bulk-health node visibility: %v", err)
			writeError(w, 500, "node visibility lookup failed")
			return
		}
		hiddenNodes := s.hiddenIdentities()
		results := make([]BulkHealthEntry, 0, len(cached))
		for _, entry := range cached {
			n, ok := live[entry.PublicKey]
			if !ok || hiddenNodes.hidesIdentity(entry.PublicKey, n.name) || len(hiddenNames[strings.ToLower(entry.PublicKey)]) > 0 {
				continue
			}
			entry.Name, entry.Role, entry.Lat, entry.Lon = nilIfEmpty(n.name), nilIfEmpty(n.role), n.lat, n.lon
			results = append(results, entry)
		}
		// Hidden observer identities leave the Heard By lists (#76), with
		// one identity lookup for every row.
		var ids []string
		for _, entry := range results {
			ids = heardByIDs(ids, entry.DirectObservers, entry.RelayObservers)
		}
		hidden, err := s.heardByHiddenFilter(r.Context(), ids)
		if err != nil {
			log.Printf("WARN bulk-health heard-by visibility: %v", err)
			writeError(w, 500, "observer visibility lookup failed")
			return
		}
		for i := range results {
			results[i] = results[i].visibleHeardBy(hidden)
		}
		writeJSON(w, results)
		return
	}

	writeJSON(w, []BulkHealthEntry{})
}

func (s *Server) handleNetworkStatus(w http.ResponseWriter, r *http.Request) {
	ht := s.cfg.GetHealthThresholds()
	result, err := s.db.GetNetworkStatus(ht, s.cfg.IsObserverBlacklisted)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, result)
}

func (s *Server) handleNodePaths(w http.ResponseWriter, r *http.Request) {
	pubkey := mux.Vars(r)["pubkey"]
	if s.cfg.IsBlacklisted(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	if s.isPubkeyHidden(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	node, err := s.db.GetNodeByPubkey(pubkey)
	if err != nil || node == nil {
		writeError(w, 404, "Not found")
		return
	}
	if s.store == nil {
		writeError(w, 503, "Packet store unavailable")
		return
	}
	if !s.store.PathHopIndexReady() {
		writeIndexLoading503(w)
		return
	}

	// Use the precomputed byPathHop index instead of scanning all packets.
	// Look up by full pubkey (resolved hops) and by short prefixes (raw hops).
	lowerPK := strings.ToLower(pubkey)
	prefix2 := lowerPK
	if len(prefix2) > 4 {
		prefix2 = prefix2[:4]
	}
	prefix1 := lowerPK
	if len(prefix1) > 2 {
		prefix1 = prefix1[:2]
	}

	_, pm := s.store.getCachedNodesAndPM()
	s.store.mu.RLock()

	// Collect candidate transmissions from the index, deduplicating by tx ID.
	// confirmedByFullKey tracks TXs found via the full-pubkey index key — these are
	// already resolved_path-confirmed and bypass the hop-level check below.
	confirmedByFullKey := make(map[int]bool)
	seen := make(map[int]bool)
	var candidates []*StoreTx
	addCandidates := func(key string, confirmed bool) {
		for _, tx := range s.store.byPathHop[key] {
			if !seen[tx.ID] {
				seen[tx.ID] = true
				if confirmed {
					confirmedByFullKey[tx.ID] = true
				}
				candidates = append(candidates, tx)
			}
		}
	}
	addCandidates(lowerPK, true)  // full pubkey match (from resolved_path) → confirmed
	addCandidates(prefix1, false) // 2-char raw hop match
	addCandidates(prefix2, false) // 4-char raw hop match
	// Also check any raw hops that start with prefix2 (longer prefixes).
	// Raw hops are typically 2 chars, so iterate only keys with HasPrefix
	// on the small set of index keys rather than all packets.
	for key := range s.store.byPathHop {
		if len(key) > 4 && len(key) < len(lowerPK) && strings.HasPrefix(key, prefix2) {
			addCandidates(key, false)
		}
	}

	// Post-filter: verify target node actually appears in each candidate's resolved_path.
	// The byPathHop index uses short prefixes which can collide (e.g. "c0" matches multiple nodes).
	// We lean on resolved_path (from neighbor affinity graph) to disambiguate.
	//
	// Collect candidate IDs and index membership under the read lock, then release
	// the lock before running SQL queries (confirmResolvedPathContains does disk I/O).
	type candidateCheck struct {
		tx         *StoreTx
		hasReverse bool
		inIndex    bool
	}
	checks := make([]candidateCheck, len(candidates))
	// Membership set for the queried pubkey, built once. The previous
	// per-candidate scan of the index list was O(candidates × list length).
	var indexedForTarget map[int]struct{}
	if s.store.useResolvedPathIndex {
		ids := s.store.resolvedPubkeyIndex[resolvedPubkeyHash(lowerPK)]
		indexedForTarget = make(map[int]struct{}, len(ids))
		for _, id := range ids {
			indexedForTarget[id] = struct{}{}
		}
	}
	// Each candidate's observations as read under the lock, for the
	// canonical resolved_path lookup that runs after it (#470).
	observations := make(map[int][]*StoreObs, len(candidates))
	for i, tx := range candidates {
		observations[tx.ID] = tx.Observations
		cc := candidateCheck{tx: tx}
		if !s.store.useResolvedPathIndex {
			cc.inIndex = true // flag off — keep all
		} else if _, hasRev := s.store.resolvedPubkeyReverse[tx.ID]; !hasRev {
			cc.inIndex = true // no indexed pubkeys — keep (conservative)
		} else if _, ok := indexedForTarget[tx.ID]; ok {
			cc.hasReverse = true // hash-index hit; exact pubkey confirmed below
		}
		// If not in index at all, it's a definite no
		checks[i] = cc
	}
	s.store.mu.RUnlock()

	// Candidates admitted by the hash index (hasReverse) used to be confirmed
	// one by one with confirmResolvedPathContains — a SQL query per candidate
	// that scans every observation row of the tx. For a busy node that is
	// thousands of sequential queries and dominated /paths CPU (~43% of a
	// 60 s profile). The confirmation only guards against hash collisions
	// and a stale index; for every candidate that has a canonical persisted
	// resolved_path, membership is decided again below from that exact path
	// (resolvedPK == lowerPK), which gives the same answer. So defer the SQL
	// check to the few candidates with no canonical path at all, where the
	// legacy fallback still needs confirmedBySQL.
	needsConfirm := make(map[int]bool)
	filtered := candidates[:0]
	for _, cc := range checks {
		if cc.inIndex {
			filtered = append(filtered, cc.tx)
		} else if cc.hasReverse {
			filtered = append(filtered, cc.tx)
			needsConfirm[cc.tx.ID] = true
		}
		// else: not in index → exclude
	}
	candidates = filtered

	// #1278: Read the CANONICAL persisted resolved_path for each surviving
	// candidate OUTSIDE s.mu (fetchResolvedPathForTxBest takes lruMu; the
	// lock-ordering contract forbids acquiring lruMu under s.mu).
	//
	// Option A from the issue: the packets page renders each tx via
	// fetchResolvedPathForTxBest. For /api/nodes/{pk}/paths to stay
	// CONSISTENT with the packets page, BOTH the containsTarget membership
	// decision AND the displayed hop names must come from that same
	// canonical resolved_path — not a re-resolution biased by passing the
	// queried node as hopContext anchor.
	//
	// Falls back to biased re-resolve only when a tx has no persisted
	// resolved_path (older data / async backfill incomplete); in that case
	// there's no canonical answer to be consistent with.
	lruNow := s.store.lruNow()
	canonicalSnapshots := make(map[int][]*StoreObs, len(candidates))
	for _, tx := range candidates {
		canonicalSnapshots[tx.ID] = observations[tx.ID]
	}
	canonicalRP := s.store.loadCanonicalResolvedPathsAt(canonicalSnapshots, lruNow)

	// Deferred exact-pubkey confirmation (see needsConfirm above): only for
	// hash-index candidates that have no canonical resolved_path, because
	// those are the ones decided by the legacy fallback arm, which consumes
	// confirmedBySQL.
	confirmedBySQL := make(map[int]bool)
	if len(needsConfirm) > 0 {
		kept := candidates[:0]
		for _, tx := range candidates {
			if needsConfirm[tx.ID] {
				if _, hasCanonical := canonicalRP[tx.ID]; !hasCanonical {
					if !s.store.confirmResolvedPathContains(tx.ID, lowerPK) {
						continue
					}
					confirmedBySQL[tx.ID] = true
				}
			}
			kept = append(kept, tx)
		}
		candidates = kept
	}

	hiddenHops := s.hiddenIdentities() // #1023 M3: once per request

	// Re-acquire read lock for the aggregation phase that reads store data.
	s.store.mu.RLock()

	type pathAgg struct {
		Hops       []PathHopResp
		Count      int
		LastSeen   string
		SampleHash string
	}
	pathGroups := map[string]*pathAgg{}
	totalTransmissions := 0
	hopCache := make(map[string]*nodeInfo)
	// Anchor the resolver with the node being queried so tier-1/2 hop-context
	// resolution lights up when a hop prefix matches the destination node
	// (handleNodePaths aggregates paths terminating at lowerPK). Passing nil
	// here re-introduced regression #1197 in production. See
	// resolve_context_callsites_test.go.
	//
	// NOTE (#1278): this biased resolver is only consulted for the FALLBACK
	// path — txs with no persisted resolved_path. Txs with a canonical
	// resolved_path use the persisted pubkeys directly (see canonicalRP),
	// which keeps results consistent with the packets page.
	hopContext := []string{lowerPK}
	resolveHop := func(hop string) *nodeInfo {
		if cached, ok := hopCache[hop]; ok {
			return cached
		}
		r, _, _ := pm.resolveWithContext(hop, hopContext, s.store.graph.Load())
		hopCache[hop] = r
		return r
	}
	// nodeByPK caches pubkey → *nodeInfo lookups when rendering canonical
	// resolved_path entries. Cheap O(1) hit against pm.m (the prefix map
	// stores the full pubkey as a key for pubkeys >= maxPrefixLen).
	nodeByPK := make(map[string]*nodeInfo)
	lookupNode := func(pk string) *nodeInfo {
		key := strings.ToLower(pk)
		if cached, ok := nodeByPK[key]; ok {
			return cached
		}
		// Use plain resolve(); we have the full pubkey, no ambiguity.
		n := pm.resolve(key)
		if n == nil || !strings.EqualFold(n.PublicKey, key) {
			// Full pubkey may not be present in pm (role filter, eviction).
			// Fall through with nil; caller renders prefix-only entry.
			nodeByPK[key] = nil
			return nil
		}
		nodeByPK[key] = n
		return n
	}
	for _, tx := range candidates {
		hops := txGetParsedPath(tx)
		resolvedHops := make([]PathHopResp, len(hops))
		sigParts := make([]string, len(hops))
		containsTarget := false

		if rp, ok := canonicalRP[tx.ID]; ok {
			// Option A: render hops + decide membership from the CANONICAL
			// persisted resolved_path. resolved_path is parallel to the
			// best-obs path_json which may be longer than tx.PathJSON used by
			// txGetParsedPath; align by the shorter length.
			rpLen := len(rp)
			for i, hop := range hops {
				entry := PathHopResp{Prefix: hop, Name: hop}
				var resolvedPK string
				if i < rpLen && rp[i] != nil {
					resolvedPK = strings.ToLower(*rp[i])
				}
				if resolvedPK != "" {
					if n := lookupNode(resolvedPK); n != nil {
						entry.Name = n.Name
						entry.Pubkey = n.PublicKey
						if n.HasGPS {
							entry.Lat = n.Lat
							entry.Lon = n.Lon
						}
						sigParts[i] = n.PublicKey
					} else {
						entry.Pubkey = resolvedPK
						sigParts[i] = resolvedPK
					}
					if resolvedPK == lowerPK {
						containsTarget = true
					}
				} else {
					sigParts[i] = hop
				}
				resolvedHops[i] = entry
			}
		} else {
			// Fallback: no canonical resolved_path persisted (older data /
			// async backfill incomplete). Use biased re-resolve and the
			// legacy containsTarget heuristics (preserves #1197 behavior
			// and the #929 prefix-collision exclusion test).
			//
			// #1352: When a hop prefix has MULTIPLE candidates (sibling
			// prefix collisions), the biased resolver — anchored on the
			// queried target via hopContext=[lowerPK] — will preferentially
			// resolve to the target via tier-2 geo / tier-3 GPS. This
			// causes the SAME tx to be attributed to every prefix sibling
			// when each is queried in turn. To prevent wrong-node
			// attribution, we ONLY accept a resolver match as evidence of
			// target membership when:
			//   (a) the tx was already pre-confirmed via
			//       confirmedByFullKey (resolved_path index hit) or
			//       confirmedBySQL (verified pubkey in resolved_path), OR
			//   (b) the hop's prefix candidate set is UNIQUE — no
			//       collision, so the resolver had no choice to bias.
			// Multi-candidate hops with no SQL/index confirmation are
			// treated as ambiguous and excluded from paths-through.
			containsTarget = confirmedByFullKey[tx.ID] || confirmedBySQL[tx.ID]
			// preconfirmed: SNAPSHOT of containsTarget BEFORE the per-hop
			// loop runs. Captures only the SQL/full-key index pre-confirmation
			// signal (independent of biased-resolver output). MUST NOT be
			// reassigned inside the loop — doing so would let a biased-
			// resolver match in hop[i] silently authorize a later ambiguous
			// hop[j], re-opening the #1352 wrong-node attribution path.
			//
			// Note: today the loop only ever transitions containsTarget
			// false → true, so the snapshot is functionally redundant for
			// the preconfirmed==true case (containsTarget is already true).
			// We keep the snapshot + the `preconfirmed ||` clauses below
			// as a structural invariant: future edits that flip
			// containsTarget back to false inside the loop (e.g. an
			// "exclude if last hop doesn't match" tweak) would otherwise
			// silently lose the SQL/index confirmation. The snapshot is
			// the documented contract.
			preconfirmed := containsTarget
			for i, hop := range hops {
				resolved := resolveHop(hop)
				entry := PathHopResp{Prefix: hop, Name: hop}
				lowerHop := strings.ToLower(hop)
				// #1352 guard helper. We treat as "unique/safe" when the
				// hop's prefix candidate set has EXACTLY ONE member: no
				// sibling collision, so the biased resolver had no choice
				// to bias. len(pm.m[lowerHop]) == 0 is also accepted as
				// safe-by-default in the resolvable arm because the
				// resolver returned a non-nil candidate from somewhere
				// (e.g. a full-pubkey hop longer than maxPrefixLen, or a
				// hop indexed under a different prefix length); there's
				// no collision to resolve away. In the unresolvable arm
				// below, len==0 is the ONLY reachable case (resolveHop
				// returns nil iff pm.m[lowerHop] is empty — see
				// resolveWithContext priority chain), so the guard there
				// is intentionally permissive on len==0 and the
				// `preconfirmed ||` clause is the meaningful gate.
				uniquePrefix := len(pm.m[lowerHop]) <= 1
				if resolved != nil {
					entry.Name = resolved.Name
					entry.Pubkey = resolved.PublicKey
					if resolved.HasGPS {
						entry.Lat = resolved.Lat
						entry.Lon = resolved.Lon
					}
					sigParts[i] = resolved.PublicKey
					if strings.ToLower(resolved.PublicKey) == lowerPK {
						// #1352: only attribute when unambiguous OR
						// already pre-confirmed via SQL/full-key index.
						if preconfirmed || uniquePrefix {
							containsTarget = true
						}
					}
				} else {
					sigParts[i] = hop
					// Unresolvable hop: keep conservative if prefix could
					// be the target AND there's no sibling collision.
					// If multiple candidates share this prefix, attribution
					// is ambiguous — don't claim membership without SQL
					// confirmation (#1352). See comment on uniquePrefix
					// above re: why len==0 is treated as safe here.
					if strings.HasPrefix(lowerPK, lowerHop) {
						if preconfirmed || uniquePrefix {
							containsTarget = true
						}
					}
				}
				resolvedHops[i] = entry
			}
		}

		if !containsTarget {
			continue
		}
		totalTransmissions++

		// #1023 M3: a hop through a hidden node is shown, and grouped, as
		// its raw prefix like a hop that resolves to no node. Membership
		// above is decided first: the target itself is never hidden here.
		for i := range resolvedHops {
			if h, ok := hiddenHops.redactPathHop(resolvedHops[i]); ok {
				resolvedHops[i], sigParts[i] = h, h.Prefix
			}
		}

		sig := strings.Join(sigParts, "→")
		agg := pathGroups[sig]
		if agg == nil {
			pathGroups[sig] = &pathAgg{
				Hops:       resolvedHops,
				Count:      1,
				LastSeen:   tx.FirstSeen,
				SampleHash: tx.Hash,
			}
			continue
		}
		agg.Count++
		if tx.FirstSeen > agg.LastSeen {
			agg.LastSeen = tx.FirstSeen
			agg.SampleHash = tx.Hash
		}
	}
	s.store.mu.RUnlock()

	paths := make([]PathEntryResp, 0, len(pathGroups))
	for _, agg := range pathGroups {
		var lastSeen interface{}
		if agg.LastSeen != "" {
			lastSeen = agg.LastSeen
		}
		paths = append(paths, PathEntryResp{
			Hops:       agg.Hops,
			Count:      agg.Count,
			LastSeen:   lastSeen,
			SampleHash: agg.SampleHash,
		})
	}
	sort.Slice(paths, func(i, j int) bool {
		li := ""
		lj := ""
		if paths[i].LastSeen != nil {
			li = fmt.Sprintf("%v", paths[i].LastSeen)
		}
		if paths[j].LastSeen != nil {
			lj = fmt.Sprintf("%v", paths[j].LastSeen)
		}
		if li != lj {
			return li > lj
		}
		return paths[i].Count > paths[j].Count
	})
	if len(paths) > 50 {
		paths = paths[:50]
	}

	writeJSON(w, NodePathsResponse{
		Node: map[string]interface{}{
			"public_key": node["public_key"],
			"name":       node["name"],
			"lat":        node["lat"],
			"lon":        node["lon"],
		},
		Paths:              paths,
		TotalPaths:         len(pathGroups),
		TotalTransmissions: totalTransmissions,
	})
}

func (s *Server) handleNodeAnalytics(w http.ResponseWriter, r *http.Request) {
	pubkey := mux.Vars(r)["pubkey"]
	if s.cfg.IsBlacklisted(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	if s.isPubkeyHidden(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	days := queryInt(r, "days", 7)
	if days < 1 {
		days = 1
	}
	if days > 365 {
		days = 365
	}

	if s.store != nil {
		result, err := s.store.GetNodeAnalytics(pubkey, days)
		if err != nil || result == nil {
			writeError(w, 404, "Not found")
			return
		}
		writeJSON(w, result)
		return
	}

	writeError(w, 404, "Not found")
}

// handleNodeAnalyticsSummary is handleNodeAnalytics' light sibling (Fase
// 5.2a): identical blacklist/hidden/days-clamp guards, but returns only
// timeRange + computedStats — see PacketStore.GetNodeAnalyticsSummary.
func (s *Server) handleNodeAnalyticsSummary(w http.ResponseWriter, r *http.Request) {
	pubkey := mux.Vars(r)["pubkey"]
	if s.cfg.IsBlacklisted(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	if s.isPubkeyHidden(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	days := queryInt(r, "days", 7)
	if days < 1 {
		days = 1
	}
	if days > 365 {
		days = 365
	}

	if s.store != nil {
		result, err := s.store.GetNodeAnalyticsSummary(pubkey, days)
		if err != nil || result == nil {
			writeError(w, 404, "Not found")
			return
		}
		writeJSON(w, result)
		return
	}

	writeError(w, 404, "Not found")
}

// handleNodeHopAnalytics answers upstream issue #1812: hop-count (this
// node's own index within each packet's resolved relay path, not distance
// to whichever observer reported it) for tuning the firmware's
// flood.max / flood.max.advert / flood.max.unscoped knobs. See
// GetNodeHopAnalytics's doc comment for the full derivation.
func (s *Server) handleNodeHopAnalytics(w http.ResponseWriter, r *http.Request) {
	pubkey := mux.Vars(r)["pubkey"]
	if s.cfg.IsBlacklisted(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	if s.isPubkeyHidden(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	days := queryInt(r, "days", 7)
	if days < 1 {
		days = 1
	}
	if days > 365 {
		days = 365
	}

	if s.store == nil {
		writeError(w, 404, "Not found")
		return
	}
	result, err := s.store.GetNodeHopAnalytics(pubkey, days)
	if err != nil || result == nil {
		writeError(w, 404, "Not found")
		return
	}
	writeJSON(w, result)
}

// NodeClockSkewNoData is GET /api/nodes/{pubkey}/clock-skew's answer for a
// node without clock data when the caller asks with optional=1, as the
// node page does (#1745); every other caller keeps the 404.
type NodeClockSkewNoData struct {
	NoData bool `json:"noData"`
}

func (s *Server) handleNodeClockSkew(w http.ResponseWriter, r *http.Request) {
	pubkey := mux.Vars(r)["pubkey"]
	// #1023 M3: a hidden node's section answers like its detail.
	if s.cfg.IsBlacklisted(pubkey) || s.isPubkeyHidden(pubkey) {
		writeError(w, 404, "Not found")
		return
	}
	if s.store == nil {
		writeError(w, 404, "Not found")
		return
	}
	result := s.store.GetNodeClockSkew(pubkey)
	if result == nil {
		// #1745: the node page opts in, so an ordinary node page has no
		// failed request. Hidden nodes answered 404 above, as before.
		if r.URL.Query().Get("optional") == "1" {
			writeJSON(w, NodeClockSkewNoData{NoData: true})
			return
		}
		writeError(w, 404, "No clock skew data for this node")
		return
	}

	// Fase 5.2b: sample_limit projects the already-computed Samples slice
	// down to the caller's requested tail before serialization. result is
	// a freshly built response object owned solely by this request (see
	// GetNodeClockSkew / getNodeClockSkewLocked, which always return a new
	// &NodeClockSkew{...} built from a freshly allocated samples slice) —
	// slicing result.Samples here can never mutate ClockSkewEngine's cache
	// or any other shared state, and never re-triggers or changes
	// Recompute. It also doesn't save the server-side allocation of
	// Samples (already built above); it only saves JSON serialization,
	// network payload, and client-side decoding/memory for callers that
	// don't need the full history.
	//
	// Missing, non-numeric, or negative sample_limit: unchanged (legacy —
	// every sample, exactly today's response). "0": Samples set to nil,
	// which the `samples,omitempty` tag drops from the JSON entirely.
	// Positive N below the sample count: keep the last (most recent) N,
	// same chronological order — a plain sub-slice, no copy. N at or above
	// the sample count: unchanged, no panic. sampleCount and every other
	// field are untouched regardless — SampleCount already reflects the
	// full advert-derived count, not len(Samples).
	if raw := r.URL.Query().Get("sample_limit"); raw != "" {
		if limit, err := strconv.Atoi(raw); err == nil && limit >= 0 {
			switch {
			case limit == 0:
				result.Samples = nil
			case limit < len(result.Samples):
				result.Samples = result.Samples[len(result.Samples)-limit:]
			}
		}
	}

	writeJSON(w, result)
}

func (s *Server) handleObserverClockSkew(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeJSON(w, []ObserverCalibration{})
		return
	}
	setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompObserversClockSkew)) // #492
	writeJSON(w, s.store.GetObserverCalibrations())
}

func (s *Server) handleFleetClockSkew(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeJSON(w, []*NodeClockSkew{})
		return
	}
	area := s.lenientScope(r.URL.Query()) // #740 M2: unknown codes dropped, like an unknown area
	if area == "" {
		setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompNodesClockSkew)) // #492
	}
	// #1023 M3: the snapshot is shared (roles reads it); filter a copy.
	writeJSON(w, visibleOf(s.hiddenIdentities(), s.store.GetFleetClockSkew(area), hidesClockSkew))
}

// --- Analytics Handlers ---

func (s *Server) handleAnalyticsRF(w http.ResponseWriter, r *http.Request) {
	region := r.URL.Query().Get("region")
	// #740 M2: area plus the DAGI params, as one node scope key.
	area, scopeOK := s.analyticsScope(w, r.URL.Query(), region, r.URL.Query().Get("area"))
	if !scopeOK {
		return
	}
	window := ParseTimeWindow(r)
	if s.store != nil {
		// Issue #1659: gate the default-shape request behind first-pass
		// completion of the RF recomputer. Otherwise the post-restart
		// in-RAM slice is served until the next recompute tick, and
		// the client pins it via CLIENT_TTL.analyticsRF.
		if region == "" && area == "" && window.IsZero() {
			s.store.analyticsRecomputerMu.RLock()
			rc := s.store.recompRF
			s.store.analyticsRecomputerMu.RUnlock()
			if rc != nil && rc.IsWarmingUp_1659() {
				writeAnalyticsWarmup503(w)
				return
			}
			setAnalyticsSnapshotHeaders(w, rc) // #492
		}
		writeJSON(w, s.store.GetAnalyticsRFWithWindow(region, area, window))
		return
	}
	writeJSON(w, RFAnalyticsResponse{
		SNR:            SignalStats{},
		RSSI:           SignalStats{},
		SnrValues:      Histogram{Bins: []HistogramBin{}, Min: 0, Max: 0},
		RssiValues:     Histogram{Bins: []HistogramBin{}, Min: 0, Max: 0},
		PacketSizes:    Histogram{Bins: []HistogramBin{}, Min: 0, Max: 0},
		PacketsPerHour: []HourlyCount{},
		PayloadTypes:   []PayloadTypeEntry{},
		SnrByType:      []PayloadTypeSignal{},
		SignalOverTime: []SignalOverTimeEntry{},
		ScatterData:    []ScatterPoint{},
	})
}

func (s *Server) handleAnalyticsRelayAirtimeShare(w http.ResponseWriter, r *http.Request) {
	window := ParseTimeWindow(r)
	if s.store != nil {
		writeJSON(w, s.store.GetRelayAirtimeShareWithWindow(window))
		return
	}
	writeJSON(w, map[string]interface{}{
		"rows":        []map[string]interface{}{},
		"total_count": 0,
		"total_score": 0,
		"window":      "",
		"cached":      false,
	})
}

func (s *Server) handleAnalyticsTopology(w http.ResponseWriter, r *http.Request) {
	region := r.URL.Query().Get("region")
	// #740 M2: area plus the DAGI params, as one node scope key.
	area, scopeOK := s.analyticsScope(w, r.URL.Query(), region, r.URL.Query().Get("area"))
	if !scopeOK {
		return
	}
	window := ParseTimeWindow(r)
	if s.store != nil {
		// #1659 warmup gate (see handleAnalyticsRF for rationale).
		if region == "" && area == "" && window.IsZero() {
			s.store.analyticsRecomputerMu.RLock()
			rc := s.store.recompTopology
			s.store.analyticsRecomputerMu.RUnlock()
			if rc != nil && rc.IsWarmingUp_1659() {
				writeAnalyticsWarmup503(w)
				return
			}
			setAnalyticsSnapshotHeaders(w, rc) // #492
		}
		// The store hands out its shared cached result; the filter never
		// writes to it and returns a filtered copy when anything is hidden.
		data := s.store.GetAnalyticsTopologyWithWindow(region, area, window)
		// #2043: every reach ring gets nodeCount; ?reach=shown (the page's
		// form) cuts its nodes to what the page draws, after the hidden
		// nodes left them. Both return copies.
		data = s.filterBlacklistedFromTopology(data) // nothing hidden: data itself
		writeJSON(w, topologyReachView(data, r.URL.Query().Get("reach") == "shown"))
		return
	}
	writeJSON(w, TopologyResponse{
		HopDistribution:  []TopologyHopDist{},
		TopRepeaters:     []TopRepeater{},
		TopPairs:         []TopPair{},
		HopsVsSnr:        []HopsVsSnr{},
		Observers:        []ObserverRef{},
		PerObserverReach: map[string]*ObserverReach{},
		MultiObsNodes:    []MultiObsNode{},
		BestPathList:     []BestPathEntry{},
	})
}

func (s *Server) handleAnalyticsChannels(w http.ResponseWriter, r *http.Request) {
	if s.store != nil {
		region := r.URL.Query().Get("region")
		// #740 M2: area plus the DAGI params, as one node scope key.
		area, scopeOK := s.analyticsScope(w, r.URL.Query(), region, r.URL.Query().Get("area"))
		if !scopeOK {
			return
		}
		window := ParseTimeWindow(r)
		// #1659 warmup gate (see handleAnalyticsRF for rationale).
		if region == "" && area == "" && window.IsZero() {
			s.store.analyticsRecomputerMu.RLock()
			rc := s.store.recompChannels
			s.store.analyticsRecomputerMu.RUnlock()
			if rc != nil && rc.IsWarmingUp_1659() {
				writeAnalyticsWarmup503(w)
				return
			}
			setAnalyticsSnapshotHeaders(w, rc) // #492
		}
		writeJSON(w, s.store.GetAnalyticsChannelsWithWindow(region, area, window))
		return
	}
	channels, _ := s.db.GetChannels()
	if channels == nil {
		channels = make([]map[string]interface{}, 0)
	}
	writeJSON(w, ChannelAnalyticsResponse{
		ActiveChannels:  len(channels),
		Decryptable:     len(channels),
		Channels:        []ChannelAnalyticsSummary{},
		TopSenders:      []TopSender{},
		ChannelTimeline: []ChannelTimelineEntry{},
		MsgLengths:      []int{},
	})
}

func (s *Server) handleAnalyticsDistance(w http.ResponseWriter, r *http.Request) {
	region := r.URL.Query().Get("region")
	// #740 M2: area plus the DAGI params, as one node scope key.
	area, scopeOK := s.analyticsScope(w, r.URL.Query(), region, r.URL.Query().Get("area"))
	if !scopeOK {
		return
	}
	if s.store != nil {
		// Lazy build (#1011): distance index is not built at startup.
		// First request triggers an async build and gets 202 +
		// Retry-After; concurrent requests during the build window
		// also get 202. Cached results (after the build completes)
		// are served as 200 from the analytics recomputer / TTL cache.
		if !s.store.DistanceIndexBuilt() {
			s.store.TriggerDistanceIndexBuild()
			w.Header().Set("Retry-After", "5")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"status":"building","retry_after_seconds":5,"detail":"distance index is being computed (lazy build, #1011). Retry after Retry-After seconds."}`))
			return
		}
		if region == "" && area == "" {
			setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompDistance)) // #492
		}
		writeJSON(w, visibleDistance(s.hiddenIdentities(), s.store.GetAnalyticsDistance(region, area))) // #1023 M3
		return
	}
	writeJSON(w, DistanceAnalyticsResponse{
		Summary:       DistanceSummary{},
		TopHops:       []DistanceHop{},
		TopPaths:      []DistancePath{},
		CatStats:      map[string]*CategoryDistStats{},
		DistHistogram: nil,
		DistOverTime:  []DistOverTimeEntry{},
	})
}

func (s *Server) handleAnalyticsHashSizes(w http.ResponseWriter, r *http.Request) {
	if s.store != nil {
		region := r.URL.Query().Get("region")
		// #740 M2: area plus the DAGI params, as one node scope key.
		area, scopeOK := s.analyticsScope(w, r.URL.Query(), region, r.URL.Query().Get("area"))
		if !scopeOK {
			return
		}
		window := ParseTimeWindow(r)
		if region == "" && area == "" && window.IsZero() {
			setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompHashSizes)) // #492
		}
		writeJSON(w, visibleHashSizes(s.hiddenIdentities(), s.store.GetAnalyticsHashSizes(region, area, window))) // #1023 M3
		return
	}
	writeJSON(w, map[string]interface{}{
		"total":                   0,
		"distribution":            map[string]int{"1": 0, "2": 0, "3": 0},
		"distributionByRepeaters": map[string]int{"1": 0, "2": 0, "3": 0},
		"hourly":                  []HashSizeHourly{},
		"topHops":                 []HashSizeHop{},
		"multiByteNodes":          []MultiByteNode{},
		"oneByteNodes":            []OneByteNode{},
	})
}

func (s *Server) handleAnalyticsHashCollisions(w http.ResponseWriter, r *http.Request) {
	if s.store != nil {
		region := r.URL.Query().Get("region")
		// #740 M2: area plus the DAGI params, as one node scope key.
		area, scopeOK := s.analyticsScope(w, r.URL.Query(), region, r.URL.Query().Get("area"))
		if !scopeOK {
			return
		}
		if region == "" && area == "" {
			setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompHashCollisions)) // #492
		}
		writeJSON(w, visibleHashCollisions(s.hiddenIdentities(), s.store.GetAnalyticsHashCollisions(region, area))) // #1023 M3
		return
	}
	writeJSON(w, map[string]interface{}{
		"inconsistent_nodes": []interface{}{},
		"by_size":            map[string]interface{}{},
	})
}

func (s *Server) handleAnalyticsSubpaths(w http.ResponseWriter, r *http.Request) {
	if s.store != nil {
		region := r.URL.Query().Get("region")
		if s.rejectAnalyticsFilters(w, region, "") {
			return
		}
		minLen := queryInt(r, "minLen", 2)
		if minLen < 2 {
			minLen = 2
		}
		maxLen := queryInt(r, "maxLen", 8)
		// Clamp maxLen so an unbounded value cannot mint unbounded distinct
		// subpathCache keys (the ceiling still backstops it, #370).
		if maxLen > subpathMaxLenCeiling {
			maxLen = subpathMaxLenCeiling
		}
		limit := queryLimit(r, 100, s.cfg.ListLimits.AnalyticsMax)
		// Issue #1217: honor the Time window filter on Route Patterns.
		window := ParseTimeWindow(r)
		data := s.store.GetAnalyticsSubpathsWithWindow(region, minLen, maxLen, limit, window)
		if s.routePatternsRestricted() {
			filtered, err := s.visibleSubpaths(r.Context(), data)
			if err != nil {
				writeError(w, 500, "identity visibility lookup failed")
				return
			}
			writeJSON(w, filtered[0])
			return
		}
		writeJSON(w, data)
		return
	}
	writeJSON(w, SubpathsResponse{
		Subpaths:   []SubpathResp{},
		TotalPaths: 0,
	})
}

// handleAnalyticsSubpathsBulk returns multiple length-range buckets in a single
// response, avoiding repeated scans of the same packet data. Query format:
//
//	?groups=2-2:50,3-3:30,4-4:20,5-8:15   (minLen-maxLen:limit per group)
func (s *Server) handleAnalyticsSubpathsBulk(w http.ResponseWriter, r *http.Request) {
	region := r.URL.Query().Get("region")
	if s.rejectAnalyticsFilters(w, region, "") {
		return
	}
	groupsParam := r.URL.Query().Get("groups")
	if groupsParam == "" {
		writeJSON(w, ErrorResp{Error: "groups parameter required (e.g. groups=2-2:50,3-3:30)"})
		return
	}

	var groups []subpathGroup
	for _, g := range strings.Split(groupsParam, ",") {
		parts := strings.SplitN(g, ":", 2)
		if len(parts) != 2 {
			writeJSON(w, ErrorResp{Error: "invalid group format: " + g})
			return
		}
		rangeParts := strings.SplitN(parts[0], "-", 2)
		if len(rangeParts) != 2 {
			writeJSON(w, ErrorResp{Error: "invalid range format: " + parts[0]})
			return
		}
		mn, err1 := strconv.Atoi(rangeParts[0])
		mx, err2 := strconv.Atoi(rangeParts[1])
		lim, err3 := strconv.Atoi(parts[1])
		if err1 != nil || err2 != nil || err3 != nil || mn < 2 || mx < mn || lim < 1 {
			writeJSON(w, ErrorResp{Error: "invalid group: " + g})
			return
		}
		// Uniform clamp per audit-input-vulns-20260603 (MEDIUM): match the
		// /api/analytics/subpaths ceiling so a single bulk request can't
		// allocate more than the per-group endpoint allows.
		if lim > 200 {
			lim = 200
		}
		groups = append(groups, subpathGroup{mn, mx, lim})
	}

	if s.store == nil {
		results := make([]map[string]interface{}, len(groups))
		for i := range groups {
			results[i] = map[string]interface{}{"subpaths": []interface{}{}, "totalPaths": 0}
		}
		writeJSON(w, map[string]interface{}{"results": results})
		return
	}

	results := s.store.GetAnalyticsSubpathsBulkWithWindow(region, groups, ParseTimeWindow(r))
	if s.routePatternsRestricted() {
		raw := make([]interface{}, len(results))
		for i := range results {
			raw[i] = results[i]
		}
		filtered, err := s.visibleSubpaths(r.Context(), raw...)
		if err != nil {
			writeError(w, 500, "identity visibility lookup failed")
			return
		}
		writeJSON(w, SubpathsBulkResponse{Results: filtered})
		return
	}
	writeJSON(w, map[string]interface{}{"results": results})
}

// subpathGroup defines a length-range + limit for the bulk subpaths endpoint.
type subpathGroup struct {
	MinLen, MaxLen, Limit int
}

func (s *Server) handleAnalyticsSubpathDetail(w http.ResponseWriter, r *http.Request) {
	hops := r.URL.Query().Get("hops")
	if hops == "" {
		writeJSON(w, ErrorResp{Error: "Need at least 2 hops"})
		return
	}
	rawHops := strings.Split(hops, ",")
	if len(rawHops) < 2 {
		writeJSON(w, ErrorResp{Error: "Need at least 2 hops"})
		return
	}
	// A hop, short prefix or full key, counts only through the node the store
	// resolves it to; a hidden one is answered like a hop that matches no
	// node (#410).
	if s.store != nil {
		parts := s.store.SubpathDetail(rawHops)
		vis, err := s.subpathVisibility(r.Context(), parts.pubkeys())
		if err != nil {
			writeError(w, 500, "identity visibility lookup failed")
			return
		}
		writeJSON(w, parts.response(vis))
		return
	}
	writeJSON(w, SubpathDetailResponse{
		Hops:             rawHops,
		Nodes:            []SubpathNode{},
		TotalMatches:     0,
		FirstSeen:        nil,
		LastSeen:         nil,
		Signal:           SubpathSignal{AvgSnr: nil, AvgRssi: nil, Samples: 0},
		HourDistribution: make([]int, 24),
		ParentPaths:      []ParentPath{},
		Observers:        []SubpathObserver{},
	})
}

// --- Other Handlers ---

func (s *Server) handleResolveHops(w http.ResponseWriter, r *http.Request) {
	hopsParam := r.URL.Query().Get("hops")
	if hopsParam == "" {
		writeJSON(w, ResolveHopsResponse{Resolved: map[string]*HopResolution{}})
		return
	}
	hops := strings.Split(hopsParam, ",")
	resolved := map[string]*HopResolution{}

	// Context for affinity-based disambiguation.
	fromNode := r.URL.Query().Get("from_node")
	observer := r.URL.Query().Get("observer")
	var contextPubkeys []string
	if fromNode != "" {
		contextPubkeys = append(contextPubkeys, fromNode)
	}
	if observer != "" {
		contextPubkeys = append(contextPubkeys, observer)
	}

	// Get the neighbor graph for affinity scoring (may be nil).
	var graph *NeighborGraph
	if len(contextPubkeys) > 0 {
		graph = s.getNeighborGraph()
	}

	// Get the server's prefix map for resolveWithContext.
	var pm *prefixMap
	if s.store != nil {
		_, pm = s.store.getCachedNodesAndPM()
	}
	// #1023 M2: a hidden identity (M1's rule: blacklists, a hidden current
	// name, or a newest advert with one) is neither a candidate nor a pick.
	// Without a store there is no prefix map and nothing to resolve.
	var hiddenHops *hiddenPredicate
	if pm != nil {
		var err error
		if hiddenHops, err = s.hiddenHops(); err != nil {
			writeError(w, 500, "identity visibility lookup failed")
			return
		}
	}
	hidden := func(ni *nodeInfo) bool {
		return hiddenHops.hidesKey(ni.PublicKey) || (s.cfg != nil && s.cfg.IsNameHidden(ni.Name))
	}

	for _, hop := range hops {
		if hop == "" {
			continue
		}
		hopLower := strings.ToLower(hop)

		// Resolve candidates from the in-memory prefix map instead of
		// issuing per-hop DB queries (fixes N+1 pattern, see #369).
		var candidates []HopCandidate
		if pm != nil {
			if matched, ok := pm.m[hopLower]; ok {
				for _, ni := range matched {
					// Skip hidden nodes (#742 blacklist, #1181 hidden-prefix
					// name on ni, #1023 the shared hidden set).
					if hidden(&ni) {
						continue
					}
					c := HopCandidate{Pubkey: ni.PublicKey}
					if ni.Name != "" {
						c.Name = ni.Name
					}
					if ni.HasGPS {
						c.Lat = ni.Lat
						c.Lon = ni.Lon
					}
					candidates = append(candidates, c)
				}
			}
		}

		if len(candidates) == 0 {
			resolved[hop] = &HopResolution{Name: nil, Candidates: []HopCandidate{}, Conflicts: []interface{}{}, Confidence: "no_match"}
		} else if len(candidates) == 1 {
			resolved[hop] = &HopResolution{
				Name: candidates[0].Name, Pubkey: candidates[0].Pubkey,
				Candidates: candidates, Conflicts: []interface{}{},
				Confidence: "unique_prefix",
			}
		} else {
			// Compute affinity scores for each candidate if we have context.
			if graph != nil && len(contextPubkeys) > 0 {
				now := time.Now()
				for i := range candidates {
					candPK := strings.ToLower(candidates[i].Pubkey)
					bestScore := 0.0
					for _, ctxPK := range contextPubkeys {
						edges := graph.Neighbors(strings.ToLower(ctxPK))
						for _, e := range edges {
							if e.Ambiguous {
								continue
							}
							otherPK := e.NodeA
							if strings.EqualFold(otherPK, ctxPK) {
								otherPK = e.NodeB
							}
							if strings.EqualFold(otherPK, candPK) {
								sc := e.Score(now)
								if sc > bestScore {
									bestScore = sc
								}
							}
						}
					}
					if bestScore > 0 {
						s := bestScore
						candidates[i].AffinityScore = &s
					}
				}
			}

			// Use resolveWithContext for 4-tier disambiguation.
			var best *nodeInfo
			var confidence string
			if pm != nil {
				best, confidence, _ = pm.resolveWithContext(hopLower, contextPubkeys, graph)
			}

			ambig := true
			hr := &HopResolution{
				Name: candidates[0].Name, Pubkey: candidates[0].Pubkey,
				Ambiguous: &ambig, Candidates: candidates, Conflicts: hopCandidatesToConflicts(candidates),
				Confidence: "ambiguous",
			}

			// Use the resolved node as the default (best-effort pick).
			// A hidden pick is dropped entirely: not the default, not the
			// bestCandidate (it leaked here before #1023 M2), and its
			// confidence tier is not reported.
			if best != nil && hidden(best) {
				best = nil
			}
			if best != nil {
				hr.Name = best.Name
				hr.Pubkey = best.PublicKey
			}

			// Only promote to bestCandidate when affinity is confident.
			if confidence == "neighbor_affinity" && best != nil {
				pk := best.PublicKey
				hr.BestCandidate = &pk
				hr.Confidence = "neighbor_affinity"
			} else if (confidence == "geo_proximity" || confidence == "gps_preference" || confidence == "observation_count_fallback") && best != nil {
				// Propagate lower-priority tiers so the API reflects the actual
				// resolution strategy used, rather than collapsing everything to "ambiguous".
				hr.Confidence = confidence
			}

			resolved[hop] = hr
		}
	}
	writeJSON(w, ResolveHopsResponse{Resolved: resolved})
}

// resolveEntryPointArea approximates a wardriving session's area from its
// entry-point repeater(s): for each candidate path[0] prefix, only a
// unique_prefix match (exactly one node in the prefix map, same discipline
// as handleResolveHops) with a known position is trusted — an ambiguous
// prefix is skipped rather than guessed. Returns ok=false if no prefix
// resolves this way, or the resolved node has no position, or areas aren't
// configured.
func (s *Server) resolveEntryPointArea(prefixes []string) (label string, ok bool) {
	if s.store == nil {
		return "", false
	}
	return s.store.resolveEntryPointArea(prefixes)
}

// annotateMessageAreas resolves each message's entry-point repeater (its
// path[0], captured as "entryPrefix" by GetChannelMessages) to a
// configured area — same unique_prefix-only discipline as
// resolveEntryPointArea/handleWardrivingStats: only a truly unambiguous
// prefix match with a known position sets "area", so this shows where the
// SENDER actually was, distinct from (and often more specific than) the
// area linked to the channel scope they sent with — dborup's own example:
// sitting in Aarhus but sending with the broad #dk scope should still show
// "Aarhus by" here. The raw entryPrefix never reaches the client, whether
// or not it resolved.
//
// A 0-hop (direct) message has no relay path at all, so there's no
// entryPrefix to resolve -- even though the hearing station's own GPS fix
// (captured as "entryObserverPubkey", direct-reception case only) is a
// reasonable stand-in for "where this happened". That fallback is resolved
// in a second bulk pass below, deliberately not extended to messages whose
// multi-hop path just failed to resolve (an estimate from the wrong end of
// a relay chain isn't worth showing). entryObserverPubkey never reaches the
// client either way.
func (s *Server) annotateMessageAreas(messages []map[string]interface{}) {
	hasAreas := s.cfg != nil && len(s.cfg.Areas) > 0
	needsFallback := make([]map[string]interface{}, 0)
	fallbackPubkeys := make([]string, 0)
	for _, m := range messages {
		prefix, _ := m["entryPrefix"].(string)
		delete(m, "entryPrefix")
		observerPK, _ := m["entryObserverPubkey"].(string)
		delete(m, "entryObserverPubkey")
		if !hasAreas {
			continue
		}
		if prefix != "" {
			if label, ok := s.resolveEntryPointArea([]string{prefix}); ok {
				m["area"] = label
				continue
			}
		}
		if observerPK != "" {
			needsFallback = append(needsFallback, m)
			fallbackPubkeys = append(fallbackPubkeys, observerPK)
		}
	}
	if len(needsFallback) == 0 || s.db == nil {
		return
	}
	gpsByPK := s.db.gpsByPubkeysExact(fallbackPubkeys)
	for i, m := range needsFallback {
		pos, ok := gpsByPK[fallbackPubkeys[i]]
		if !ok {
			continue
		}
		if label, ok := AreaForPoint(pos[0], pos[1], s.cfg.Areas); ok {
			m["area"] = label
		}
	}
}

// annotateBotReplyTouchedAreas extends a ping-bot reply with the distinct
// configured areas any hearing station (with its own GPS fix on file) was
// in -- "how wide" the spread was in named-place terms, alongside the
// numeric "spread up to Nkm" pingBotReply already reports. Capped to keep
// the chat bubble readable, since a broadly-flooded packet can easily touch
// a dozen+ areas. touchedObserverPubkeys never reaches the client either
// way.
const botReplyMaxAreasShown = 3

func (s *Server) annotateBotReplyTouchedAreas(messages []map[string]interface{}) {
	hasAreas := s.cfg != nil && len(s.cfg.Areas) > 0
	type pending struct {
		br      map[string]interface{}
		pubkeys []string
	}
	var work []pending
	pubkeySet := map[string]bool{}
	for _, m := range messages {
		br, ok := m["botReply"].(map[string]interface{})
		if !ok {
			continue
		}
		pks, _ := br["touchedObserverPubkeys"].([]string)
		delete(br, "touchedObserverPubkeys")
		if !hasAreas || len(pks) == 0 {
			continue
		}
		for _, pk := range pks {
			pubkeySet[pk] = true
		}
		work = append(work, pending{br: br, pubkeys: pks})
	}
	if len(work) == 0 || s.db == nil {
		return
	}
	allPubkeys := make([]string, 0, len(pubkeySet))
	for pk := range pubkeySet {
		allPubkeys = append(allPubkeys, pk)
	}
	gpsByPK := s.db.gpsByPubkeysExact(allPubkeys)
	for _, w := range work {
		seen := map[string]bool{}
		var labels []string
		for _, pk := range w.pubkeys {
			pos, ok := gpsByPK[pk]
			if !ok {
				continue
			}
			label, ok := AreaForPoint(pos[0], pos[1], s.cfg.Areas)
			if !ok || seen[label] {
				continue
			}
			seen[label] = true
			labels = append(labels, label)
		}
		if len(labels) == 0 {
			continue
		}
		sort.Strings(labels)
		shown := labels
		suffix := ""
		if len(labels) > botReplyMaxAreasShown {
			shown = labels[:botReplyMaxAreasShown]
			suffix = fmt.Sprintf(" +%d more", len(labels)-botReplyMaxAreasShown)
		}
		text, _ := w.br["text"].(string)
		w.br["text"] = text + " · touched " + strings.Join(shown, ", ") + suffix
	}
}

func (s *Server) handleChannels(w http.ResponseWriter, r *http.Request) {
	region := r.URL.Query().Get("region")
	includeEncrypted := r.URL.Query().Get("includeEncrypted") == "true"
	// Prefer DB for full history (in-memory store has limited retention)
	if s.db != nil {
		channels, err := s.db.GetChannels(region)
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		if includeEncrypted {
			encrypted, err := s.db.GetEncryptedChannels(region)
			if err != nil {
				log.Printf("WARN GetEncryptedChannels: %v", err)
			} else {
				// channels is GetChannels' cached slice: the full slice
				// expression forces append to copy instead of writing into
				// spare capacity of the shared backing array.
				channels = append(channels[:len(channels):len(channels)], encrypted...)
			}
		}
		// #251: a revoked shared channel leaves the list; its messages stay
		// stored and readable. Without a database there are no proposals, so
		// the in-memory branch below has nothing to hide.
		props := s.channelProposals()
		resp := ChannelListResponse{Channels: channels, ApprovedChannels: props.approvedChannels(r.Context())}
		props.hideRevoked(r.Context(), &resp)
		writeJSON(w, resp)
		return
	}
	if s.store != nil {
		channels := s.store.GetChannels(region)
		if includeEncrypted {
			// channels is GetChannels' cached slice: the full slice
			// expression forces append to copy instead of writing into
			// spare capacity of the shared backing array.
			channels = append(channels[:len(channels):len(channels)], s.store.GetEncryptedChannels(region)...)
		}
		writeJSON(w, ChannelListResponse{Channels: channels, ApprovedChannels: s.channelProposals().approvedChannels(r.Context())})
		return
	}
	writeJSON(w, ChannelListResponse{Channels: []map[string]interface{}{}})
}

func (s *Server) handleChannelMessages(w http.ResponseWriter, r *http.Request) {
	hash := mux.Vars(r)["hash"]
	limit := queryLimit(r, 100, s.cfg.ListLimits.ChannelMessagesMax)
	offset := queryOffset(r)
	region := r.URL.Query().Get("region")
	// Prefer DB for full history (in-memory store has limited retention)
	if s.db != nil {
		// #1023 M2: the ping-bot reply does not name a hidden relay.
		hops, err := s.hiddenHops()
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		// #2067: a message's airtime counts a hop hash one observer saw
		// only when it matches a repeater a visitor may see.
		var known relayHashKnown
		if s.store != nil {
			_, pm := s.store.getCachedNodesAndPM()
			known = visibleRelayHashes(pm, hops)
		}
		messages, total, err := s.db.getVisibleChannelMessages(hash, limit, offset, region, hops, known)
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		s.annotateMessageAreas(messages)
		s.annotateBotReplyTouchedAreas(messages)
		writeJSON(w, ChannelMessagesResponse{Messages: messages, Total: total})
		return
	}
	if s.store != nil {
		messages, total := s.store.GetChannelMessages(hash, limit, offset, region)
		s.annotateMessageAreas(messages)
		s.annotateBotReplyTouchedAreas(messages)
		writeJSON(w, ChannelMessagesResponse{Messages: messages, Total: total})
		return
	}
	writeJSON(w, ChannelMessagesResponse{Messages: []map[string]interface{}{}, Total: 0})
}

func (s *Server) handleObservers(w http.ResponseWriter, r *http.Request) {
	// #1481 P0-3 + #1483: serve from 30s atomic-pointer cache for the
	// default (no-filter) query shape. Refill is collapsed via
	// singleflight so concurrent TTL-boundary requests do not stampede
	// the 1.9M-row observations table. #1122: an entry is only served
	// under the visibility generation it was built under, so a blacklist
	// or hidden-prefix change is served on the next request (O(1) check).
	// #633: so is a change of the hidden keys (the snapshot's key epoch),
	// which the neighbour counts depend on.
	//
	// #1217: a query of scope params only (area and the DAGI params, the
	// ones /api/nodes takes) reads the same default entry and is served a
	// filtered copy (filterObservers): no second cache entry, no rebuild,
	// and the entry itself is never changed. Any other param keeps the
	// uncached build.
	q := r.URL.Query()
	cacheable := observersScopeOnly(q)
	scope := s.nodeListScope(q)
	scoped := func(resp ObserverListResponse) ObserverListResponse {
		if !scope.active() {
			return resp
		}
		return filterObservers(resp, scope)
	}
	if cacheable {
		entry, err := s.observersDefaultEntry()
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		if entry != nil {
			w.Header().Set("X-Cache-Age-Seconds", cacheAgeSecondsHeader(time.Since(entry.at)))
			writeJSON(w, scoped(entry.resp))
			return
		}
	}

	// Other params bypass the cache entirely, as does a default one whose
	// flight was built under an older generation. The scope still applies.
	resp, err := s.buildObserversDefaultResponse()
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, scoped(resp))
}

// observersDefaultEntry is the cached default /api/observers entry, fresh
// under the current visibility generation and hidden-key epoch: the stored
// one, or one this call fills (singleflight, so concurrent TTL-boundary
// callers share one build). nil, with no error, when the only flight to
// join was started under an older generation or epoch: the caller must not
// serve it (handleObservers then builds uncached).
func (s *Server) observersDefaultEntry() (*observersCacheEntry, error) {
	gen := currentVisibilityGen(s.cfg)
	epoch := s.hiddenKeyEpoch()
	fresh := func(e *observersCacheEntry) bool {
		return !s.observersCacheExpired(e.at) && e.gen == gen && e.hiddenKeyEpoch == epoch
	}
	if e, ok := s.loadObserversCache(); ok && fresh(e) {
		return e, nil
	}
	v, err, _ := s.observersCacheV2.sf.Do(observersCacheFlightKey, func() (interface{}, error) {
		// Double-check inside the singleflight: another winner
		// may have just stored a fresh entry.
		if e, ok := s.loadObserversCache(); ok && fresh(e) {
			return e, nil
		}
		// Read before the build: a change racing it leaves an
		// entry the next request already rejects.
		buildGen, buildEpoch := currentVisibilityGen(s.cfg), s.hiddenKeyEpoch()
		resp, herr := s.buildObserversDefaultResponse()
		if herr != nil {
			return nil, herr
		}
		s.observersCacheV2.fillCount.Add(1)
		entry := &observersCacheEntry{resp: resp, at: time.Now(), gen: buildGen, hiddenKeyEpoch: buildEpoch}
		s.observersCacheV2.ptr.Store(entry)
		return entry, nil
	})
	if err != nil {
		return nil, err
	}
	// A flight started under an older generation or key epoch is not
	// served to this caller.
	if entry := v.(*observersCacheEntry); entry.gen == gen && entry.hiddenKeyEpoch == epoch {
		return entry, nil
	}
	return nil, nil
}

// buildObserversDefaultResponse runs the underlying SQL pipeline for
// the default-shape /api/observers payload. Extracted so the cache
// refill path can be wrapped in singleflight and counted by tests.
// #1483 follow-up.
func (s *Server) buildObserversDefaultResponse() (ObserverListResponse, error) {
	// Defense in depth: blacklisted observers are dropped from the roster.
	observers, err := s.db.GetListedObservers(s.cfg.IsObserverBlacklisted)
	if err != nil {
		return ObserverListResponse{}, err
	}

	// Batch lookup: packetsLastHour per observer
	oneHourAgo := time.Now().Add(-1 * time.Hour).Unix()
	pktCounts := s.db.GetObserverPacketCounts(oneHourAgo)

	// Batch lookup: node locations only for observer IDs (not all nodes)
	observerIDs := make([]string, len(observers))
	for i, o := range observers {
		observerIDs[i] = o.ID
	}
	nodeLocations := s.db.GetNodeLocationsByKeys(observerIDs)

	// #633: every observer's neighbour count, hidden identities (#1023)
	// left out. A failed lookup fails closed: the list is served without
	// any count, never with one that might include a hidden neighbour.
	hiddenKeys, err := s.hiddenNeighborKeys()
	var tallies map[string]ObserverNeighborTally
	if err == nil {
		tallies, err = s.db.TallyObserverNeighbors(hiddenKeys)
	}
	if err != nil {
		log.Printf("[observers] neighbour counts left out: %v", err)
		tallies = nil
	}

	observerPtrs := make([]*Observer, len(observers))
	for i := range observers {
		observerPtrs[i] = &observers[i]
	}
	// ownPosition is the observer's own node position when it is real.
	ownPosition := func(o *Observer) (float64, float64, bool) {
		loc := nodeLocations[strings.ToLower(o.ID)]
		if loc == nil || !observerHasRealPosition(loc["lat"], loc["lon"]) {
			return 0, 0, false
		}
		return loc["lat"].(float64), loc["lon"].(float64), true
	}
	hasReal := func(o *Observer) bool {
		_, _, ok := ownPosition(o)
		return ok
	}
	placements := s.observerPostnummerFor(context.Background(), observerPtrs, hasReal)
	// #1221: the postnummer of each GPS position, once per fill.
	gpsAreas := s.observerGPSPostnummer(context.Background(), observerPtrs, ownPosition)

	result := make([]ObserverResp, 0, len(observers))
	nowTime := time.Now().UTC()
	hintCfg, hintSnap := s.cfg.exitNodeHintConfig(), s.exitHintSnapshot() // #1282
	for i := range observers {
		o := &observers[i]
		plh := 0
		if c, ok := pktCounts[o.ID]; ok {
			plh = c
		}
		var lat, lon, nodeRole interface{}
		if nodeLoc, ok := nodeLocations[strings.ToLower(o.ID)]; ok {
			lat = nodeLoc["lat"]
			lon = nodeLoc["lon"]
			nodeRole = nodeLoc["role"]
		}

		resp := ObserverResp{
			ID: o.ID, Name: o.Name, IATA: o.IATA,
			LastSeen: o.LastSeen, FirstSeen: o.FirstSeen,
			PacketCount: o.PacketCount,
			Model:       o.Model, Firmware: o.Firmware,
			ClientVersion: o.ClientVersion, Radio: o.Radio,
			BatteryMv: o.BatteryMv, UptimeSecs: o.UptimeSecs,
			NoiseFloor:            o.NoiseFloor,
			LastPacketAt:          o.LastPacketAt,
			LastNeighborsReportAt: o.LastNeighborsReportAt,
			PacketsLastHour:       plh,
			Lat:                   lat, Lon: lon, NodeRole: nodeRole,
			HasPosition: hasReal(o),
			CanRelay:    o.CanRelay,
			Hardware:    observerHardware(o.Model),
		}
		applyObserverRole(&resp, o, s.cfg)
		applyObserverRoleHint(&resp, nodeRole, hintCfg, hintSnap)
		if t, ok := tallies[o.ID]; tallies != nil && (ok || o.LastNeighborsReportAt != nil) {
			n := t.Visible
			resp.NeighborsCount = &n
			resp.NeighborsTotal = servedNeighborsTotal(t.Total, t.Visible, t.Hidden)
		}
		if area, ok := gpsAreas[strings.ToLower(o.ID)]; ok {
			resp.Postnummer = &area
		}
		applyObserverNaiveClock(&resp, o, nowTime)
		applyObserverPostnummer(&resp, o, placements)
		result = append(result, resp)
	}
	return ObserverListResponse{
		Observers:  result,
		ServerTime: time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func (s *Server) handleObserverDetail(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]

	// Defense in depth: reject blacklisted observer
	if s.cfg != nil && s.cfg.IsObserverBlacklisted(id) {
		writeError(w, 404, "Observer not found")
		return
	}

	obs, err := s.db.GetObserverByID(id)
	if err != nil || obs == nil {
		writeError(w, 404, "Observer not found")
		return
	}

	// packetsLastHour: this observer's count only (#1743), not every one's.
	plh := s.db.GetObserverPacketCount(id, time.Now().Add(-1*time.Hour).Unix())

	// One location lookup serves hasPosition (#1182) and the placement
	// check; the detail still returns no lat/lon.
	loc := s.db.GetNodeLocationsByKeys([]string{obs.ID})[strings.ToLower(obs.ID)]
	hasPosition := loc != nil && observerHasRealPosition(loc["lat"], loc["lon"])
	// The observer's own node role, served as nodeRole like the list
	// (null: no node row, the role is unknown) and read by the #1282 hint.
	var nodeRole interface{}
	if loc != nil {
		nodeRole = loc["role"]
	}

	writeJSON(w, func() ObserverResp {
		resp := ObserverResp{
			ID: obs.ID, Name: obs.Name, IATA: obs.IATA,
			LastSeen: obs.LastSeen, FirstSeen: obs.FirstSeen,
			PacketCount: obs.PacketCount,
			Model:       obs.Model, Firmware: obs.Firmware,
			ClientVersion: obs.ClientVersion, Radio: obs.Radio,
			BatteryMv: obs.BatteryMv, UptimeSecs: obs.UptimeSecs,
			NoiseFloor:            obs.NoiseFloor,
			LastPacketAt:          obs.LastPacketAt,
			LastNeighborsReportAt: obs.LastNeighborsReportAt,
			PacketsLastHour:       plh,
			NodeRole:              nodeRole,
			HasPosition:           hasPosition,
			CanRelay:              obs.CanRelay,
			Hardware:              observerHardware(obs.Model),
		}
		applyObserverRole(&resp, obs, s.cfg)
		applyObserverRoleHint(&resp, nodeRole, s.cfg.exitNodeHintConfig(), s.exitHintSnapshot())
		// #1221: the GPS position's postnummer, from the cached list
		// entry (where this observer's own lat/lon are served).
		if hasPosition {
			resp.Postnummer = s.cachedObserverGPSPostnummer(obs.ID)
		}
		applyObserverNaiveClock(&resp, obs, time.Now().UTC())
		applyObserverPostnummer(&resp, obs, s.observerPostnummerWithNeighbours(r.Context(), []*Observer{obs}, func(*Observer) bool {
			return hasPosition
		}))
		return resp
	}())
}

// handleObserverNeighbors serves the #1865 follow-up "Direct Neighbors"
// panel: the observer's own firmware-reported zero-hop neighbor set, ground
// truth from /neighbors distinct from the packet-path-inferred
// neighbor_edges graph. Empty/never-reported is a normal 200 with an empty
// list -- not an error (the feature is opt-in and hardware-gated; absence
// must not read as a fault, per cwichura's request on PR #1867).
func (s *Server) handleObserverNeighbors(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]

	if s.cfg != nil && s.cfg.IsObserverBlacklisted(id) {
		writeError(w, 404, "Observer not found")
		return
	}

	stored, reportedAt, total, err := s.db.GetObserverNeighbors(id)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	// A hidden neighbour (#1023 M3) is left out, like a blacklisted
	// observer, and is not part of the served total (#633).
	neighbors := visibleOf(s.hiddenIdentities(), stored, hidesObserverNeighbor)
	writeJSON(w, ObserverNeighborsResp{
		Neighbors:      neighbors,
		ReportedAt:     reportedAt,
		TotalNeighbors: servedNeighborsTotal(total, len(neighbors), len(stored)-len(neighbors)),
	})
}

// handleAllObserverNeighbors serves the Tools > Observer Neighbors page:
// every observer's reported direct-neighbor set network-wide in one flat
// list (dborup asked for a single place to see this, rather than clicking
// into each observer individually). Same fields/semantics as
// handleObserverNeighbors, just not scoped to one observer -- including
// the empty-list-not-error convention for a network with no /neighbors
// data reported yet. Also surfaces unknownScopes -- region-scope names
// that turned up in a reported neighbor scope list but aren't part of
// this deployment's configured hashRegions, computed from the SAME
// entries (no second query).
func (s *Server) handleAllObserverNeighbors(w http.ResponseWriter, r *http.Request) {
	entries, err := s.db.GetAllObserverNeighbors()
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	if s.cfg != nil && len(s.cfg.ObserverBlacklist) > 0 {
		filtered := entries[:0]
		for _, e := range entries {
			if !s.cfg.IsObserverBlacklisted(e.ObserverID) {
				filtered = append(filtered, e)
			}
		}
		entries = filtered
	}
	// A hidden neighbour (#1023 M3) is left out too, before unknownScopes
	// is computed from the same entries.
	entries = visibleOf(s.hiddenIdentities(), entries, hidesAllObserverNeighborsEntry)
	// EffectiveHashRegions, not cfg.HashRegions: a scope configured only
	// via hashRegionsPath is configured, and must not be reported as one
	// the deployment does not know about (#360).
	decisions, err := s.regionScopeDecisions()
	if err != nil {
		writeError(w, 500, "could not read scope decisions")
		return
	}
	configured := append(append([]string{}, s.cfg.EffectiveHashRegions()...), approvedRegionNames(decisions)...)
	writeJSON(w, ObserverNeighborsResponse{Neighbors: entries, UnknownScopes: computeUnknownScopes(entries, configured)})
}

// handleObserverNeighborMetrics serves the SNR/heard_secs_ago history for
// one observer<->neighbor direct-RF link (#1865 follow-up), for the Direct
// Neighbors panel's per-row sparkline. Defaults to the last 30 days --
// report volume per pair is inherently low, so this rarely needs trimming.
func (s *Server) handleObserverNeighborMetrics(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	pubkey := strings.ToLower(mux.Vars(r)["pubkey"])

	if s.cfg != nil && s.cfg.IsObserverBlacklisted(id) {
		writeError(w, 404, "Observer not found")
		return
	}

	since := r.URL.Query().Get("since")
	until := r.URL.Query().Get("until")
	if since == "" {
		since = time.Now().UTC().AddDate(0, 0, -30).Format(time.RFC3339)
	}

	// A hidden neighbour's link history answers exactly like a link never
	// reported (#1023 M3), so the answer does not tell that it is hidden:
	// its row is left out of the neighbour lists above. The test is the
	// lists' own, name-aware one (#633): by key alone, a node renamed to a
	// hidden prefix was still served here until the hidden snapshot's
	// next rebuild.
	name, err := s.db.nodeNameByPubkey(pubkey)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	metrics := []NeighborMetricPoint{}
	if !s.hiddenIdentities().hidesIdentity(pubkey, name) {
		if metrics, err = s.db.GetObserverNeighborMetrics(id, pubkey, since, until); err != nil {
			writeError(w, 500, err.Error())
			return
		}
	}
	writeJSON(w, map[string]interface{}{"metrics": metrics})
}

func (s *Server) handleObserverAnalytics(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	days := queryInt(r, "days", 7)
	if days < 1 {
		days = 1
	}
	if days > 365 {
		days = 365
	}
	if s.store == nil {
		writeError(w, 503, "Packet store unavailable")
		return
	}

	// #1828 Phase A: aggregate builders extracted into observer_analytics.go.
	// Single snapshot under RLock (#1481 P0-2), then five composable helpers
	// off the snapshot. No behavior change; JSON output is byte-identical.
	since := time.Now().Add(-time.Duration(days) * 24 * time.Hour)
	// #1830, #470: also resolve each observation's transmission under this
	// same RLock. s.store.byTxID is guarded by s.store.mu (writes from
	// ingest/eviction), and the content-hash migration rewrites
	// obs.TransmissionID and the transmission's hash and route type under
	// it; reading them after RUnlock — as the loop below used to via
	// s.store.byTxID[...] and enrichObs() — races with those writers.
	s.store.mu.RLock()
	obsSnapshot := resolveObserverObs(s.store.byObserver[id], s.store.byTxID)
	hidden := s.store.hiddenPredicateLocked()
	s.store.mu.RUnlock()
	filtered := make([]observerObs, 0, len(obsSnapshot))
	for _, obs := range obsSnapshot {
		t, ok := obs.ParsedTime()
		if !ok {
			continue
		}
		if t.Equal(since) || t.After(since) {
			filtered = append(filtered, obs)
		}
	}
	sort.Slice(filtered, func(i, j int) bool { return filtered[i].Timestamp > filtered[j].Timestamp })
	// #1023: the counts keep hidden identities' packets; the packet list
	// does not serve them.
	recent := filtered
	if hidden != nil {
		recent = make([]observerObs, 0, len(filtered))
		for _, obs := range filtered {
			if !hidden.hidesTx(obs.tx) {
				recent = append(recent, obs)
			}
		}
	}

	writeJSON(w, ObserverAnalyticsResponse{
		Timeline:        buildTimeline(filtered, days),
		PacketTypes:     buildPacketTypes(filtered),
		NodesTimeline:   buildNodesTimeline(filtered, days),
		SnrDistribution: buildSnrDistribution(filtered),
		RecentPackets:   buildRecentPackets(s.store, recent, 20),
	})
}

func (s *Server) handleTraces(w http.ResponseWriter, r *http.Request) {
	hash := mux.Vars(r)["hash"]
	// #1023: a hidden identity's packet has no traces, as an unknown one.
	if hidden, err := s.packetHashHidden(hash); err != nil {
		writeError(w, 500, err.Error())
		return
	} else if hidden {
		writeJSON(w, TraceResponse{})
		return
	}
	traces, err := s.db.GetTraces(hash)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, TraceResponse{Traces: traces})
}

func (s *Server) handlePacketPath(w http.ResponseWriter, r *http.Request) {
	hash := mux.Vars(r)["hash"]
	if s.db == nil {
		writeJSON(w, PacketPathResponse{Hash: hash, Branches: []PacketPathBranch{}})
		return
	}
	// #1023: a hidden identity's packet is unknown.
	if hidden, err := s.packetHashHidden(hash); err != nil {
		writeError(w, 500, err.Error())
		return
	} else if hidden {
		writeError(w, 404, "Not found")
		return
	}
	// #1023 M2: nor does a hidden identity appear as one of its hops.
	hops, err := s.hiddenHops()
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	resp, err := s.db.getVisiblePacketPath(hash, EstimateMaxEdgeKm, s.estimatedPositionsEnabled(), hops)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	s.annotatePacketPathTouchedAreas(resp)
	s.annotatePacketPathAirtime(resp)
	writeJSON(w, resp)
}

// annotatePacketPathAirtime resolves resp.EstimatedAirtimeMs/
// AirtimeRelayCount: the LoRa Time-on-Air x distinct-relay-count estimate
// for this packet's whole flood (same formula as the Relay Airtime Share
// analytics metric, issue #1768), looked up from the in-memory
// PacketStore via the transmission ID getPacketPath captured. Left
// unset -- not a guessed zero -- when the store is unavailable (DB-only
// mode) or this transmission has been evicted from memory.
func (s *Server) annotatePacketPathAirtime(resp *PacketPathResponse) {
	if resp == nil || s.store == nil || resp.TxID == 0 {
		return
	}
	total, relays, ok := s.store.AirtimeAndRelayCountForTransmission(resp.TxID)
	if !ok || relays == 0 {
		// relays == 0 means a direct reception with nothing to relay --
		// there's no meaningful airtime estimate to show (and 0 would
		// otherwise survive JSON encoding as a bare "estimatedAirtimeMs":0
		// while the omitempty int AirtimeRelayCount vanishes alongside it,
		// leaving the frontend with a number but no relay count to pair it with).
		return
	}
	ms := float64(total.Microseconds()) / 1000.0
	resp.EstimatedAirtimeMs = &ms
	resp.AirtimeRelayCount = relays
}

// annotatePacketPathTouchedAreas resolves resp.TouchedAreas: every
// configured area any point or observer on the path falls in, deduped and
// alphabetized, uncapped (unlike annotateBotReplyTouchedAreas's capped
// pong-reply list -- the map view has room to show the full set). Unlike
// that function, no DB round-trip is needed: getPacketPath already
// resolved every position (including the neighbor-centroid approximation
// fallback), so this just reads the lat/lon already on the response.
func (s *Server) annotatePacketPathTouchedAreas(resp *PacketPathResponse) {
	if resp == nil || s.cfg == nil || len(s.cfg.Areas) == 0 {
		return
	}
	seen := map[string]bool{}
	var shapes []TouchedAreaShape
	add := func(lat, lon *float64) {
		if lat == nil || lon == nil {
			return
		}
		key, ok := AreaKeyForPoint(*lat, *lon, s.cfg.Areas)
		if !ok || seen[key] {
			return
		}
		seen[key] = true
		entry := s.cfg.Areas[key]
		shape := TouchedAreaShape{Label: entry.Label}
		if len(entry.Polygon) > 0 {
			shape.Polygon = entry.Polygon
		} else {
			shape.LatMin, shape.LatMax, shape.LonMin, shape.LonMax = entry.LatMin, entry.LatMax, entry.LonMin, entry.LonMax
		}
		shapes = append(shapes, shape)
	}
	for _, b := range resp.Branches {
		for _, pt := range b.Points {
			add(pt.Lat, pt.Lon)
		}
		if b.Observer != nil {
			add(b.Observer.Lat, b.Observer.Lon)
		}
	}
	if len(shapes) == 0 {
		return
	}
	sort.Slice(shapes, func(i, j int) bool { return shapes[i].Label < shapes[j].Label })
	resp.TouchedAreas = shapes
}

var iataCoords = map[string]IataCoord{
	"SJC": {Lat: 37.3626, Lon: -121.929},
	"SFO": {Lat: 37.6213, Lon: -122.379},
	"OAK": {Lat: 37.7213, Lon: -122.2208},
	"SEA": {Lat: 47.4502, Lon: -122.3088},
	"PDX": {Lat: 45.5898, Lon: -122.5951},
	"LAX": {Lat: 33.9425, Lon: -118.4081},
	"SAN": {Lat: 32.7338, Lon: -117.1933},
	"SMF": {Lat: 38.6954, Lon: -121.5908},
	"APC": {Lat: 38.2132, Lon: -122.2807}, // Napa County
	"STS": {Lat: 38.509, Lon: -122.8128},  // Charles M. Schulz–Sonoma County
	"MRY": {Lat: 36.587, Lon: -121.843},
	"EUG": {Lat: 44.1246, Lon: -123.2119},
	"RDD": {Lat: 40.509, Lon: -122.2934},
	"MFR": {Lat: 42.3742, Lon: -122.8735},
	"FAT": {Lat: 36.7762, Lon: -119.7181},
	"SBA": {Lat: 34.4262, Lon: -119.8405},
	"RNO": {Lat: 39.4991, Lon: -119.7681},
	"BOI": {Lat: 43.5644, Lon: -116.2228},
	"LAS": {Lat: 36.084, Lon: -115.1537},
	"PHX": {Lat: 33.4373, Lon: -112.0078},
	"SLC": {Lat: 40.7884, Lon: -111.9778},
	"DEN": {Lat: 39.8561, Lon: -104.6737},
	"DFW": {Lat: 32.8998, Lon: -97.0403},
	"IAH": {Lat: 29.9844, Lon: -95.3414},
	"AUS": {Lat: 30.1975, Lon: -97.6664},
	"MSP": {Lat: 44.8848, Lon: -93.2223},
	"ATL": {Lat: 33.6407, Lon: -84.4277},
	"ORD": {Lat: 41.9742, Lon: -87.9073},
	"JFK": {Lat: 40.6413, Lon: -73.7781},
	"EWR": {Lat: 40.6895, Lon: -74.1745},
	"BOS": {Lat: 42.3656, Lon: -71.0096},
	"MIA": {Lat: 25.7959, Lon: -80.287},
	"IAD": {Lat: 38.9531, Lon: -77.4565},
	"CLT": {Lat: 35.2144, Lon: -80.9473},
	"DTW": {Lat: 42.2124, Lon: -83.3534},
	"MCO": {Lat: 28.4312, Lon: -81.3081},
	"BNA": {Lat: 36.1263, Lon: -86.6774},
	"RDU": {Lat: 35.8801, Lon: -78.788},
	"YVR": {Lat: 49.1967, Lon: -123.1815},
	"YYZ": {Lat: 43.6777, Lon: -79.6248},
	"YYC": {Lat: 51.1215, Lon: -114.0076},
	"YEG": {Lat: 53.3097, Lon: -113.58},
	"YOW": {Lat: 45.3225, Lon: -75.6692},
	"LHR": {Lat: 51.47, Lon: -0.4543},
	"CDG": {Lat: 49.0097, Lon: 2.5479},
	"FRA": {Lat: 50.0379, Lon: 8.5622},
	"AMS": {Lat: 52.3105, Lon: 4.7683},
	"MUC": {Lat: 48.3537, Lon: 11.775},
	"SOF": {Lat: 42.6952, Lon: 23.4062},
	"NRT": {Lat: 35.772, Lon: 140.3929},
	"HND": {Lat: 35.5494, Lon: 139.7798},
	"ICN": {Lat: 37.4602, Lon: 126.4407},
	"SYD": {Lat: -33.9461, Lon: 151.1772},
	"MEL": {Lat: -37.669, Lon: 144.841},
	// Denmark / southern Sweden — added for wardriving observer coverage
	// (issue class: same as #1786, iataCoords lacked entries for the
	// airport codes this mesh's observers actually use).
	"CPH": {Lat: 55.618, Lon: 12.656},   // Copenhagen (Kastrup)
	"AAL": {Lat: 57.0928, Lon: 9.8492},  // Aalborg
	"AAR": {Lat: 56.3, Lon: 10.619},     // Aarhus (Tirstrup)
	"BLL": {Lat: 55.7403, Lon: 9.1518},  // Billund
	"ODE": {Lat: 55.4767, Lon: 10.3311}, // Odense
	"RNN": {Lat: 55.0633, Lon: 14.7596}, // Bornholm (Rønne)
	"RKE": {Lat: 55.5857, Lon: 12.1315}, // Roskilde
	"SGD": {Lat: 54.9642, Lon: 9.7924},  // Sønderborg
	"MMX": {Lat: 55.5363, Lon: 13.3762}, // Malmö
	"HAD": {Lat: 56.6911, Lon: 12.8202}, // Halmstad
	"VXO": {Lat: 56.9294, Lon: 14.7422}, // Växjö
}

func (s *Server) handleIATACoords(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, IataCoordsResponse{Coords: iataCoords})
}

func (s *Server) handleAudioLabBuckets(w http.ResponseWriter, r *http.Request) {
	buckets := map[string][]AudioLabPacket{}

	if s.store != nil {
		// Use in-memory store (matches Node.js pktStore.packets approach)
		s.store.mu.RLock()
		hidden := s.store.hiddenPredicateLocked() // #1023
		byType := map[string][]*StoreTx{}
		for _, tx := range s.store.packets {
			if tx.RawHex == "" || (hidden != nil && hidden.hidesTx(tx)) {
				continue
			}
			typeName := "UNKNOWN"
			if tx.DecodedJSON != "" {
				var d map[string]interface{}
				if err := json.Unmarshal([]byte(tx.DecodedJSON), &d); err == nil {
					if t, ok := d["type"].(string); ok && t != "" {
						typeName = t
					}
				}
			}
			if typeName == "UNKNOWN" && tx.PayloadType != nil {
				if name, ok := payloadTypeNames[*tx.PayloadType]; ok {
					typeName = name
				}
			}
			byType[typeName] = append(byType[typeName], tx)
		}

		// Picked under the same lock: ingest rewrites the header fields
		// (pickBestObservation) and the hash migration the hash and
		// first_seen under s.mu.Lock (#470). At most 8 rows per type.
		for typeName, pkts := range byType {
			sort.Slice(pkts, func(i, j int) bool {
				return len(pkts[i].RawHex) < len(pkts[j].RawHex)
			})
			count := min(8, len(pkts))
			picked := make([]AudioLabPacket, 0, count)
			for i := 0; i < count; i++ {
				idx := (i * len(pkts)) / count
				tx := pkts[idx]
				pt := 0
				if tx.PayloadType != nil {
					pt = *tx.PayloadType
				}
				picked = append(picked, AudioLabPacket{
					Hash:             strOrNil(tx.Hash),
					RawHex:           strOrNil(tx.RawHex),
					DecodedJSON:      strOrNil(tx.DecodedJSON),
					ObservationCount: max(tx.ObservationCount, 1),
					PayloadType:      pt,
					PathJSON:         strOrNil(tx.PathJSON),
					ObserverID:       strOrNil(tx.ObserverID),
					Timestamp:        strOrNil(tx.FirstSeen),
				})
			}
			buckets[typeName] = picked
		}
		s.store.mu.RUnlock()
	}

	writeJSON(w, AudioLabBucketsResponse{Buckets: buckets})
}

// --- Helpers ---

// AdminCheckResponse is GET /api/admin/check's answer (#1033 E).
type AdminCheckResponse struct {
	OK bool `json:"ok"`
}

// handleAdminCheck runs behind requireAPIKey, which refuses every key but
// the admin key: reaching it is the answer. It reads and writes nothing.
func handleAdminCheck(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, AdminCheckResponse{OK: true})
}

func writeJSON(w http.ResponseWriter, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("[routes] JSON encode error: %v", err)
	}
}

func writeError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

// queryOffset preserves the existing malformed-value default and clamps
// negative offsets to the first page, consistently for SQL and store paths.
func queryOffset(r *http.Request) int {
	return max(queryInt(r, "offset", 0), 0)
}

func queryInt(r *http.Request, key string, def int) int {
	v := r.URL.Query().Get(key)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}

// normaliseTypeColorsLegacyKeys returns a copy of `m` with the legacy
// "REQUEST" key renamed to the canonical "REQ". If both keys are present
// the canonical wins (caller already chose the new name explicitly).
// #1799 PR #1804 r1 item 6: keeps stale operator config.json working
// after the REQUEST→REQ rename for >=1 release cycle. Returns nil for
// a nil input so mergeMap's nil-skip continues to work.
func normaliseTypeColorsLegacyKeys(m map[string]interface{}) map[string]interface{} {
	if m == nil {
		return nil
	}
	out := make(map[string]interface{}, len(m))
	for k, v := range m {
		out[k] = v
	}
	if legacy, ok := out["REQUEST"]; ok {
		if _, hasCanon := out["REQ"]; !hasCanon {
			out["REQ"] = legacy
		}
		delete(out, "REQUEST")
	}
	return out
}

// brandingLogosFrom reads the logo keys of a branding config through get
// (the raw value of one key, nil when unset); a value that is not a string,
// or only blanks, reads as unset.
func brandingLogosFrom(get func(string) any) BrandingLogos {
	return BrandingLogos{LogoURL: ogString(get("logoUrl")), LogoURLDark: ogString(get("logoUrlDark"))}
}

func mergeMap(base map[string]interface{}, overlays ...map[string]interface{}) map[string]interface{} {
	result := make(map[string]interface{})
	for k, v := range base {
		result[k] = v
	}
	for _, o := range overlays {
		if o == nil {
			continue
		}
		for k, v := range o {
			result[k] = v
		}
	}
	return result
}

func safeAvg(total, count float64) float64 {
	if count == 0 {
		return 0
	}
	return round(total/count, 1)
}

func round(val float64, places int) float64 {
	m := 1.0
	for i := 0; i < places; i++ {
		m *= 10
	}
	return float64(int(val*m+0.5)) / m
}

func percentile(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	idx := int(float64(len(sorted)) * p)
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return sorted[idx]
}

func sortedCopy(arr []float64) []float64 {
	cp := make([]float64, len(arr))
	copy(cp, arr)
	sort.Float64s(cp)
	return cp
}

func lastN(arr []map[string]interface{}, n int) []map[string]interface{} {
	if len(arr) <= n {
		return arr
	}
	return arr[len(arr)-n:]
}

// mapSliceToTransmissions converts []map[string]interface{} to []TransmissionResp
// for type-safe JSON encoding. Used during transition from map-based to struct-based responses.
func mapSliceToTransmissions(maps []map[string]interface{}) []TransmissionResp {
	result := make([]TransmissionResp, 0, len(maps))
	for _, m := range maps {
		tx := TransmissionResp{
			Hash:      strVal(m["hash"]),
			FirstSeen: strVal(m["first_seen"]),
			Timestamp: strVal(m["first_seen"]),
		}
		if v, ok := m["id"].(int); ok {
			tx.ID = v
		}
		tx.RawHex = m["raw_hex"]
		tx.RouteType = m["route_type"]
		tx.PayloadType = m["payload_type"]
		tx.PayloadVersion = m["payload_version"]
		tx.DecodedJSON = m["decoded_json"]
		if v, ok := m["observation_count"].(int); ok {
			tx.ObservationCount = v
		}
		tx.ObserverID = m["observer_id"]
		tx.ObserverName = m["observer_name"]
		tx.ObserverIATA = m["observer_iata"]
		tx.SNR = m["snr"]
		tx.RSSI = m["rssi"]
		tx.PathJSON = m["path_json"]
		tx.Direction = m["direction"]
		tx.Score = m["score"]
		result = append(result, tx)
	}
	return result
}

// mapSliceToObservations converts []map[string]interface{} to []ObservationResp.
// scores decides which observations' scores are served (#1397); the rest
// get a null score.
func mapSliceToObservations(maps []map[string]interface{}, scores observationScoreFilter) []ObservationResp {
	result := make([]ObservationResp, 0, len(maps))
	for _, m := range maps {
		obs := ObservationResp{}
		if v, ok := m["id"].(int); ok {
			obs.ID = v
		}
		obs.TransmissionID = m["transmission_id"]
		obs.Hash = m["hash"]
		obs.ObserverID = m["observer_id"]
		obs.ObserverName = m["observer_name"]
		obs.ObserverIATA = m["observer_iata"]
		obs.SNR = m["snr"]
		obs.RSSI = m["rssi"]
		if v, ok := m["score"].(int); ok && scores.keeps(m["observer_id"]) {
			obs.Score = &v
		}
		obs.PathJSON = m["path_json"]
		obs.ResolvedPath = m["resolved_path"]
		obs.Direction = m["direction"]
		obs.RawHex = m["raw_hex"]
		obs.Timestamp = m["timestamp"]
		result = append(result, obs)
	}
	return result
}

func strVal(v interface{}) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprintf("%v", v)
}

// hopCandidatesToConflicts converts typed candidates to interface slice for JSON.
func hopCandidatesToConflicts(candidates []HopCandidate) []interface{} {
	result := make([]interface{}, len(candidates))
	for i, c := range candidates {
		result[i] = c
	}
	return result
}

// nullFloatVal extracts float64 from sql.NullFloat64, returning 0 if null.
func nullFloatVal(n sql.NullFloat64) float64 {
	if n.Valid {
		return n.Float64
	}
	return 0
}

func (s *Server) handleObserverMetrics(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	since := r.URL.Query().Get("since")
	until := r.URL.Query().Get("until")
	resolution := r.URL.Query().Get("resolution")

	// Default to last 24h if no since provided
	if since == "" {
		since = time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	}

	// Validate resolution
	if resolution == "" {
		resolution = "5m"
	}
	switch resolution {
	case "5m", "1h", "1d":
		// valid
	default:
		writeError(w, 400, "invalid resolution: "+resolution+". Must be 5m, 1h, or 1d")
		return
	}

	// Sample interval (default 300s = 5min)
	sampleInterval := 300

	metrics, reboots, err := s.db.GetObserverMetrics(id, since, until, resolution, sampleInterval)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	if metrics == nil {
		metrics = []MetricsSample{}
	}
	if reboots == nil {
		reboots = []string{}
	}

	// Get observer name
	obs, _ := s.db.GetObserverByID(id)
	var name *string
	if obs != nil {
		name = obs.Name
	}

	writeJSON(w, map[string]interface{}{
		"observer_id":   id,
		"observer_name": name,
		"reboots":       reboots,
		"metrics":       metrics,
	})
}

func (s *Server) handleMetricsSummary(w http.ResponseWriter, r *http.Request) {
	window := r.URL.Query().Get("window")
	if window == "" {
		window = "24h"
	}
	region := r.URL.Query().Get("region")

	// Parse window duration
	dur, err := parseWindowDuration(window)
	if err != nil {
		writeError(w, 400, "invalid window: "+window)
		return
	}

	// Cached for metricsSummaryTTL, concurrent misses share one query (#506).
	summary, err := s.db.metricsSummary.load(metricsSummaryKey(dur), func() ([]MetricsSummaryRow, error) {
		now := time.Now().UTC()
		return s.db.GetMetricsSummary(now.Add(-dur).Format(time.RFC3339), now)
	})
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	// Filter by region if specified
	if region != "" {
		filtered := make([]MetricsSummaryRow, 0)
		for _, row := range summary {
			if strings.EqualFold(row.IATA, region) {
				filtered = append(filtered, row)
			}
		}
		summary = filtered
	}

	writeJSON(w, MetricsSummaryResponse{
		Observers:        summary,
		DutyCycleWarnPct: s.cfg.DutyCycleWarnPctOrDefault(),
	})
}

// parseWindowDuration parses strings like "24h", "3d", "7d", "30d".
func parseWindowDuration(window string) (time.Duration, error) {
	if strings.HasSuffix(window, "d") {
		daysStr := strings.TrimSuffix(window, "d")
		days, err := strconv.Atoi(daysStr)
		if err != nil || days <= 0 {
			return 0, fmt.Errorf("invalid days: %s", daysStr)
		}
		return time.Duration(days) * 24 * time.Hour, nil
	}
	return time.ParseDuration(window)
}

// handleAdminPrune was removed in #1283. Prune now runs in the ingestor
// process (server is read-only). The function and route are gone.

// constantTimeEqual compares two strings in constant time to prevent timing attacks.
func constantTimeEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// handleDroppedPackets returns recently dropped packets for investigation.
func (s *Server) handleDroppedPackets(w http.ResponseWriter, r *http.Request) {
	limit := queryLimit(r, 100, s.cfg.ListLimits.PacketsMax)
	observerID := r.URL.Query().Get("observer")
	nodePubkey := r.URL.Query().Get("pubkey")

	results, err := s.db.GetDroppedPackets(limit, observerID, nodePubkey)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, results)
}

func (s *Server) handleScopeStats(w http.ResponseWriter, r *http.Request) {
	const scopeStatsTTL = 30 * time.Second

	window := r.URL.Query().Get("window")
	if window == "" {
		window = "24h"
	}
	if window != "1h" && window != "24h" && window != "7d" {
		writeError(w, 400, "window must be 1h, 24h, or 7d")
		return
	}

	s.scopeStatsMu.Lock()
	if s.scopeStatsCache != nil {
		if cached, ok := s.scopeStatsCache[window]; ok && time.Since(s.scopeStatsCachedAt[window]) < scopeStatsTTL {
			s.scopeStatsMu.Unlock()
			writeJSON(w, cached)
			return
		}
	}
	s.scopeStatsMu.Unlock()

	resp, err := s.db.GetScopeStats(window)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	// Already normalized and deduplicated, and it includes the names from
	// hashRegionsPath (#360) — a file-only config has no inline entries at
	// all, so gating on len(cfg.HashRegions) would skip region stats
	// entirely.
	if configured := s.cfg.EffectiveHashRegions(); len(configured) > 0 {
		resp.ConfiguredRegions = len(configured)
		if matched, err := s.db.GetMatchedRegionNames(); err == nil {
			unused := make([]string, 0, len(configured))
			used := make([]string, 0, len(configured))
			for _, name := range configured {
				if matched[name] {
					used = append(used, name)
				} else {
					unused = append(unused, name)
				}
			}
			sort.Strings(unused)
			sort.Strings(used)
			resp.UnusedRegions = unused
			resp.UsedRegions = used
		} else {
			log.Printf("WARN GetMatchedRegionNames: %v", err)
		}
	}

	if s.store != nil {
		// windowHours is irrelevant to TransportedScopes (explicitly
		// not time-windowed — see RepeaterRelayInfo doc comment) and the
		// map is served from the 5-min background-recomputed cache
		// regardless of the value passed once warm, so reusing whatever
		// handleNodes uses costs nothing extra here.
		relayWindow := s.cfg.GetHealthThresholds().RelayActiveHours
		relayMap := s.store.GetRepeaterRelayInfoMap(relayWindow)

		byRegion := make(map[string][]string) // region -> pubkeys
		pubkeySet := make(map[string]bool)
		for pk, info := range relayMap {
			for _, region := range info.TransportedScopes {
				byRegion[region] = append(byRegion[region], pk)
				pubkeySet[pk] = true
			}
		}
		if len(pubkeySet) > 0 {
			pubkeys := make([]string, 0, len(pubkeySet))
			for pk := range pubkeySet {
				pubkeys = append(pubkeys, pk)
			}
			// byPathHop mixes full pubkeys with short hex-prefix bucket
			// keys (ambiguous-hop resolution fallback) — the role-filtered
			// lookup only returns entries for keys that are actually a
			// repeater/room node, so it doubles as the existence filter.
			// Any key NOT in `names` is a bucket key, not a real repeater,
			// and must be excluded below rather than falling back to
			// showing the raw key as a fake "repeater".
			names := s.db.GetRepeaterNamesByKeys(pubkeys)
			// #1023 M3: a hidden repeater is left out like a key that is
			// no repeater (the same existence filter below).
			if hidden := s.hiddenIdentities(); hidden != nil {
				for pk, name := range names {
					if hidden.hidesIdentity(pk, name) {
						delete(names, pk)
					}
				}
			}

			repeaters := make([]ScopeRegionRepeaters, 0, len(byRegion))
			for region, pks := range byRegion {
				refs := make([]RepeaterRef, 0, len(pks))
				for _, pk := range pks {
					name, ok := names[pk]
					if !ok {
						continue
					}
					refs = append(refs, RepeaterRef{Name: name, PublicKey: pk})
				}
				if len(refs) == 0 {
					continue
				}
				sort.Slice(refs, func(i, j int) bool { return refs[i].Name < refs[j].Name })
				repeaters = append(repeaters, ScopeRegionRepeaters{Region: region, Count: len(refs), Repeaters: refs})
			}
			sort.Slice(repeaters, func(i, j int) bool { return repeaters[i].Count > repeaters[j].Count })
			resp.RepeatersByRegion = repeaters

			// Bridge repeaters: invert byRegion into pubkey -> regions and
			// keep only repeaters relaying for MORE than one region — the
			// mesh's literal backbone nodes connecting separate regional
			// communities. Same `names` existence-filter as above.
			pubkeyRegions := make(map[string][]string)
			for region, pks := range byRegion {
				for _, pk := range pks {
					if _, ok := names[pk]; !ok {
						continue
					}
					pubkeyRegions[pk] = append(pubkeyRegions[pk], region)
				}
			}
			bridges := make([]BridgeRepeater, 0)
			for pk, regions := range pubkeyRegions {
				if len(regions) < 2 {
					continue
				}
				sort.Strings(regions)
				bridges = append(bridges, BridgeRepeater{Name: names[pk], PublicKey: pk, Regions: regions, Count: len(regions)})
			}
			sort.Slice(bridges, func(i, j int) bool {
				if bridges[i].Count != bridges[j].Count {
					return bridges[i].Count > bridges[j].Count
				}
				return bridges[i].Name < bridges[j].Name
			})
			resp.BridgeRepeaters = bridges
		}
	}

	if byScope, err := s.db.GetNodesByDefaultScope(); err == nil {
		if len(byScope) > 0 {
			originating := make([]ScopeRegionRepeaters, 0, len(byScope))
			hidden := s.hiddenIdentities() // #1023 M3
			for region, refs := range byScope {
				if refs = visibleOf(hidden, refs, hidesRepeaterRef); len(refs) == 0 {
					continue
				}
				sort.Slice(refs, func(i, j int) bool { return refs[i].Name < refs[j].Name })
				originating = append(originating, ScopeRegionRepeaters{Region: region, Count: len(refs), Repeaters: refs})
			}
			sort.Slice(originating, func(i, j int) bool { return originating[i].Count > originating[j].Count })
			resp.OriginatingNodesByRegion = originating
		}
	} else {
		log.Printf("WARN GetNodesByDefaultScope: %v", err)
	}

	if chanStats, err := s.db.GetChannelMessageScopeStats(window); err == nil {
		resp.ChannelMessages = chanStats
	} else {
		log.Printf("WARN GetChannelMessageScopeStats: %v", err)
	}

	if s.cfg != nil && len(s.cfg.Areas) > 0 {
		if nodes, err := s.db.GetNodesForScopeAdoption(); err == nil {
			nodes = visibleOf(s.hiddenIdentities(), nodes, hidesScopeAdoptionNode) // #1023 M3
			// Reuses the same cached relay-info map as RepeatersByRegion
			// above (GetRepeaterRelayInfoMap never rebuilds inline on a
			// populated cache) so a node relaying an area's region counts
			// as using it, not just one with a matching default_scope.
			var relayInfo map[string]RepeaterRelayInfo
			if s.store != nil {
				relayInfo = s.store.GetRepeaterRelayInfoMap(s.cfg.GetHealthThresholds().RelayActiveHours)
			}
			resp.ScopeAdoptionByArea = computeScopeAdoptionByArea(nodes, s.cfg.Areas, relayInfo)
		} else {
			log.Printf("WARN GetNodesForScopeAdoption: %v", err)
		}
	}

	if adoption, err := s.db.GetChannelScopeAdoption(window); err == nil {
		resp.ChannelScopeAdoption = adoption
	} else {
		log.Printf("WARN GetChannelScopeAdoption: %v", err)
	}

	s.scopeStatsMu.Lock()
	if s.scopeStatsCache == nil {
		s.scopeStatsCache = make(map[string]*ScopeStatsResponse)
		s.scopeStatsCachedAt = make(map[string]time.Time)
	}
	s.scopeStatsCache[window] = resp
	s.scopeStatsCachedAt[window] = time.Now()
	s.scopeStatsMu.Unlock()

	writeJSON(w, resp)
}

// handleHopDepthAnalytics serves GetHopDepthAnalytics (see its doc comment)
// for the Scopes tab's scoped-vs-unscoped containment comparison and the
// Foreign Traffic tab's per-repeater unscoped hop-depth enrichment. Same
// per-window 30s-cache shape as handleScopeStats.
func (s *Server) handleHopDepthAnalytics(w http.ResponseWriter, r *http.Request) {
	const hopDepthTTL = 30 * time.Second

	window := r.URL.Query().Get("window")
	if window == "" {
		window = "24h"
	}
	if window != "1h" && window != "24h" && window != "7d" {
		writeError(w, 400, "window must be 1h, 24h, or 7d")
		return
	}

	s.hopDepthMu.Lock()
	if s.hopDepthCache != nil {
		if cached, ok := s.hopDepthCache[window]; ok && time.Since(s.hopDepthCachedAt[window]) < hopDepthTTL {
			s.hopDepthMu.Unlock()
			// #1023 M3: the cache holds every repeater; filter a copy.
			writeJSON(w, visibleHopDepth(s.hiddenIdentities(), cached))
			return
		}
	}
	s.hopDepthMu.Unlock()

	resp, err := s.db.GetHopDepthAnalytics(window)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	s.hopDepthMu.Lock()
	if s.hopDepthCache == nil {
		s.hopDepthCache = make(map[string]*HopDepthAnalyticsResponse)
		s.hopDepthCachedAt = make(map[string]time.Time)
	}
	s.hopDepthCache[window] = resp
	s.hopDepthCachedAt[window] = time.Now()
	s.hopDepthMu.Unlock()

	writeJSON(w, visibleHopDepth(s.hiddenIdentities(), resp))
}

// handleWardrivingStats serves activity/entry-point/coverage analytics for
// the #wardriving channel (see GetWardrivingStats doc). Same per-window
// 30s-cache shape as handleScopeStats.
func (s *Server) handleWardrivingStats(w http.ResponseWriter, r *http.Request) {
	const wardrivingStatsTTL = 30 * time.Second

	window := r.URL.Query().Get("window")
	if window == "" {
		window = "24h"
	}
	if window != "1h" && window != "24h" && window != "7d" {
		writeError(w, 400, "window must be 1h, 24h, or 7d")
		return
	}
	channel := r.URL.Query().Get("channel")
	if channel == "" {
		channel = "#wardriving"
	}
	// Reject an overlong channel before GetWardrivingStats and before it enters
	// the cache key, so a client cannot drive expensive work or unbounded
	// distinct wardrivingStatsCache keys with a free-text filter (#370).
	if len(channel) > analyticsFilterMaxLen {
		writeError(w, 400, "channel filter too long")
		return
	}
	// The visibility generation is part of the key, as for /api/observers:
	// a blacklist or hidden-prefix change must not be served a cached
	// #1122 placement made under the old config.
	gen := currentVisibilityGen(s.cfg)
	cacheKey := fmt.Sprintf("%s|%s|%d|%d", window, channel, gen.blacklist, gen.hiddenPrefixes)

	s.wardrivingStatsMu.Lock()
	if s.wardrivingStatsCache != nil {
		if cached, ok := s.wardrivingStatsCache[cacheKey]; ok && time.Since(s.wardrivingStatsCachedAt[cacheKey]) < wardrivingStatsTTL {
			s.wardrivingStatsMu.Unlock()
			writeJSON(w, s.servedWardrivingStats(cached))
			return
		}
	}
	s.wardrivingStatsMu.Unlock()

	resp, err := s.db.GetWardrivingStats(window, channel)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}

	// Airtime needs the in-memory store's resolved-path index (db.go alone
	// can't resolve full relay paths to distinct repeaters) — omitted
	// entirely in DB-only mode rather than shown as a misleading zero.
	if s.store != nil {
		for i := range resp.Sessions {
			if ms, ok := s.store.AirtimeForTransmissions(resp.Sessions[i].TransmissionIDs); ok {
				v := ms.Milliseconds()
				resp.Sessions[i].AirtimeMs = &v
			}
		}
	}

	// #1648: "Coverage by Observer" lists no observer on the observer
	// blacklist; the totals keep counting its traffic. That blacklist is
	// fixed for the process lifetime (obsBlacklistSet), so the cached
	// response is filtered once, before any placement work.
	resp.Observers = visibleOf(s.hiddenIdentities(), resp.Observers, hidesWardrivingObserver)

	// #1122 M3: an observer with no real position is shown at its
	// postnummer before its IATA centroid.
	s.applyWardrivingPostnummer(r.Context(), resp.Observers)

	if s.cfg != nil && len(s.cfg.Areas) > 0 {
		for i := range resp.GPSShares {
			if label, ok := AreaForPoint(resp.GPSShares[i].Lat, resp.GPSShares[i].Lon, s.cfg.Areas); ok {
				resp.GPSShares[i].Area = &label
			}
		}
		if s.store != nil {
			for i := range resp.Sessions {
				if label, ok := s.resolveEntryPointArea(resp.Sessions[i].EntryPointPrefixes); ok {
					resp.Sessions[i].Area = &label
				}
			}
		}
	}

	s.wardrivingStatsMu.Lock()
	if s.wardrivingStatsCache == nil {
		s.wardrivingStatsCache = make(map[string]*WardrivingStatsResponse)
		s.wardrivingStatsCachedAt = make(map[string]time.Time)
	}
	evictStatsCacheLocked(s.wardrivingStatsCache, s.wardrivingStatsCachedAt, cacheKey, time.Now(), wardrivingStatsTTL, wardrivingStatsMaxEntries)
	s.wardrivingStatsCache[cacheKey] = resp
	s.wardrivingStatsCachedAt[cacheKey] = time.Now()
	s.wardrivingStatsMu.Unlock()

	writeJSON(w, s.servedWardrivingStats(resp))
}

// servedWardrivingStats is a shallow copy of a (possibly cached) wardriving
// response with its discovery section named under the live hidden-node and
// blacklist rules (#1643). The cached response is never written.
func (s *Server) servedWardrivingStats(resp *WardrivingStatsResponse) *WardrivingStatsResponse {
	if resp == nil || resp.Discovery == nil {
		return resp
	}
	out := *resp
	out.Discovery = visibleDiscovery(resp.Discovery, s.hiddenIdentities(), s.cfg)
	return &out
}

// handleWardrivingSenderMessages is the drill-down behind the Wardriving
// tab's Top Senders/Sessions tables: one sender's individual messages, each
// with its entry-point path and per-observer signal. Pass since+until to
// scope to one session's exact time range (e.g. from a Sessions row);
// otherwise window (default 24h, matching /api/analytics/wardriving)
// covers the sender's whole activity in that period. Not cached — this is
// an on-demand detail view, not a polled dashboard endpoint.
func (s *Server) handleWardrivingSenderMessages(w http.ResponseWriter, r *http.Request) {
	sender := strings.TrimSpace(r.URL.Query().Get("sender"))
	if sender == "" {
		writeError(w, 400, "sender is required")
		return
	}
	channel := r.URL.Query().Get("channel")
	if channel == "" {
		channel = "#wardriving"
	}
	since := r.URL.Query().Get("since")
	until := r.URL.Query().Get("until")
	if since == "" || until == "" {
		window := r.URL.Query().Get("window")
		if window == "" {
			window = "24h"
		}
		var dur time.Duration
		switch window {
		case "1h":
			dur = time.Hour
		case "7d":
			dur = 7 * 24 * time.Hour
		case "24h":
			dur = 24 * time.Hour
		default:
			writeError(w, 400, "window must be 1h, 24h, or 7d")
			return
		}
		since = time.Now().Add(-dur).UTC().Format(time.RFC3339)
		until = time.Now().UTC().Format(time.RFC3339)
	}

	resp, err := s.db.GetWardrivingSenderMessages(sender, channel, since, until)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	// #1648: a reception by an observer on the observer blacklist is not
	// listed; the message and its path stay.
	if s.cfg != nil && len(s.cfg.ObserverBlacklist) > 0 {
		hidden := s.hiddenIdentities()
		for i := range resp.Messages {
			resp.Messages[i].Observations = visibleOf(hidden, resp.Messages[i].Observations, hidesWardrivingObservation)
		}
	}
	writeJSON(w, resp)
}

// handlePruneGeoFilter identifies (dry_run=true, default) or enqueues (confirm=true)
// deletion of nodes whose GPS coordinates fall outside the currently configured
// geo_filter. Nodes with no GPS fix are always kept. Requires geo_filter to be
// configured.
//
// Since #1283/#1289 the server opens SQLite read-only, so the actual DELETE is
// performed by the ingestor. The server writes a request marker file (see
// internal/prunequeue); the ingestor's maintenance loop consumes it and writes a
// result marker. The confirm response is 202 Accepted with a request id;
// clients poll GET /api/admin/prune-geo-filter/status?id=<id> for completion.
//
// Confirm requires the pubkeys from the preview in the request body to prevent
// TOCTOU races: only nodes that were shown in preview AND are still outside the
// filter are enqueued.
func (s *Server) handlePruneGeoFilter(w http.ResponseWriter, r *http.Request) {
	gf := s.getGeoFilter()
	if gf == nil || len(gf.Polygon) < 3 {
		writeError(w, http.StatusBadRequest, "no geo_filter configured")
		return
	}

	nodes, err := s.db.GetNodesForGeoPrune()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}

	type nodeResult struct {
		PubKey string   `json:"pubkey"`
		Name   string   `json:"name"`
		Lat    *float64 `json:"lat"`
		Lon    *float64 `json:"lon"`
	}

	var outside []nodeResult
	for _, n := range nodes {
		if n.Lat == nil || n.Lon == nil {
			continue // no GPS — always keep
		}
		if !NodePassesGeoFilter(*n.Lat, *n.Lon, gf) {
			outside = append(outside, nodeResult{PubKey: n.PubKey, Name: n.Name, Lat: n.Lat, Lon: n.Lon})
		}
	}

	if r.URL.Query().Get("confirm") != "true" {
		// Dry run — return preview without enqueueing anything.
		writeJSON(w, map[string]interface{}{
			"dryRun": true,
			"count":  len(outside),
			"nodes":  outside,
		})
		return
	}

	// Confirmed enqueue — require pubkeys from the preview to prevent TOCTOU:
	// only nodes that were shown in preview AND are still outside the filter
	// at this exact moment are scheduled for deletion. (The ingestor honors
	// the list verbatim; it does NOT re-evaluate geo_filter membership.)
	var body struct {
		Pubkeys []string `json:"pubkeys"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.Pubkeys) == 0 {
		writeError(w, http.StatusBadRequest, "confirm requires pubkeys from preview in request body")
		return
	}
	allowed := make(map[string]bool, len(body.Pubkeys))
	for _, pk := range body.Pubkeys {
		allowed[pk] = true
	}

	var toDelete []nodeResult
	for _, n := range outside {
		if allowed[n.PubKey] {
			toDelete = append(toDelete, n)
		}
	}

	pubkeys := make([]string, 0, len(toDelete))
	for _, n := range toDelete {
		pubkeys = append(pubkeys, n.PubKey)
	}

	id := prunequeue.NewID()
	req := prunequeue.Request{
		ID:          id,
		RequestedAt: time.Now().UTC(),
		Reason:      "geo-prune",
		Pubkeys:     pubkeys,
	}
	if err := prunequeue.WriteRequest(s.db.path, req); err != nil {
		log.Printf("[geo-prune] failed to enqueue request %s: %v", id, err)
		writeError(w, http.StatusInternalServerError, "failed to enqueue prune request")
		return
	}
	log.Printf("[geo-prune] enqueued request %s for %d node(s) (queue dir=%s)",
		id, len(pubkeys), prunequeue.QueueDir(s.db.path))

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	_ = json.NewEncoder(w).Encode(map[string]interface{}{
		"dryRun":    false,
		"accepted":  true,
		"requestId": id,
		"count":     len(pubkeys),
		"nodes":     toDelete,
		"statusUrl": "/api/admin/prune-geo-filter/status?id=" + id,
	})
}

// handlePruneGeoFilterStatus reports the state of a previously-enqueued
// geo-prune request. While the request marker is still present the response is
// {"status":"pending"}. Once the ingestor writes a result, the response is
// {"status":"done","deleted":N,"completedAt":...} (or "error" if the ingestor
// failed). Returns 404 when neither marker nor result is found.
func (s *Server) handlePruneGeoFilterStatus(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "missing id")
		return
	}

	res, err := prunequeue.ReadResult(s.db.path, id)
	if err != nil {
		if strings.Contains(err.Error(), "invalid prune request id") {
			writeError(w, http.StatusBadRequest, "invalid id")
			return
		}
		writeError(w, http.StatusInternalServerError, "status read failed")
		return
	}
	if res != nil {
		status := "done"
		if res.Error != "" {
			status = "error"
		}
		writeJSON(w, map[string]interface{}{
			"requestId":   res.ID,
			"status":      status,
			"deleted":     res.Deleted,
			"requestedAt": res.RequestedAt,
			"completedAt": res.CompletedAt,
			"error":       res.Error,
		})
		return
	}

	pending, err := prunequeue.RequestExists(s.db.path, id)
	if err != nil {
		if strings.Contains(err.Error(), "invalid prune request id") {
			writeError(w, http.StatusBadRequest, "invalid id")
			return
		}
		writeError(w, http.StatusInternalServerError, "status read failed")
		return
	}
	if pending {
		writeJSON(w, map[string]interface{}{
			"requestId": id,
			"status":    "pending",
		})
		return
	}
	writeError(w, http.StatusNotFound, "unknown request id")
}

// geoFilterReadOnlyMsg is the 409 answer when config.json cannot be written in
// this deployment (#339). The filter is then neither saved nor applied.
const geoFilterReadOnlyMsg = "geo filter not saved: config.json is read-only for the server " +
	"(read-only mount, or CORESCOPE_RUN_AS_NONROOT is on); edit geo_filter in config.json on the host and restart"

// handlePutConfigGeoFilter writes the geo_filter config to disk and updates the
// in-memory pointer atomically. Empty/missing polygon clears the filter.
//
// Backstop validation: ≤1000 points, every point in [-90,90]/[-180,180], no
// NaN/Inf; bufferKm finite, non-negative, ≤ 20000 km. Concurrent PUTs are
// serialized via s.saveMu so they cannot race on the .tmp file.
func (s *Server) handlePutConfigGeoFilter(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, geoFilterBodyLimit)

	var body struct {
		Polygon  [][2]float64 `json:"polygon"`
		BufferKm float64      `json:"bufferKm"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}

	if len(body.Polygon) > 0 && len(body.Polygon) < 3 {
		writeError(w, http.StatusBadRequest, "polygon must have at least 3 points")
		return
	}
	if len(body.Polygon) > 1000 {
		writeError(w, http.StatusBadRequest, "polygon must have at most 1000 points")
		return
	}
	for _, pt := range body.Polygon {
		if math.IsNaN(pt[0]) || math.IsNaN(pt[1]) || math.IsInf(pt[0], 0) || math.IsInf(pt[1], 0) ||
			pt[0] < -90 || pt[0] > 90 || pt[1] < -180 || pt[1] > 180 {
			writeError(w, http.StatusBadRequest, "polygon point out of range: lat must be in [-90,90], lon in [-180,180]")
			return
		}
	}
	if math.IsNaN(body.BufferKm) || math.IsInf(body.BufferKm, 0) ||
		body.BufferKm < 0 || body.BufferKm > 20000 {
		writeError(w, http.StatusBadRequest, "bufferKm must be a finite number in [0, 20000]")
		return
	}

	var gf *GeoFilterConfig
	if len(body.Polygon) >= 3 {
		gf = &GeoFilterConfig{Polygon: body.Polygon, BufferKm: body.BufferKm}
	}

	s.saveMu.Lock()
	if s.configDir != "" {
		if err := SaveGeoFilter(s.configDir, gf); err != nil {
			s.saveMu.Unlock()
			log.Printf("[geofilter] save failed: %v", err)
			if errors.Is(err, ErrConfigReadOnly) {
				writeError(w, http.StatusConflict, geoFilterReadOnlyMsg)
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to save config")
			return
		}
	}
	s.setGeoFilter(gf)
	s.saveMu.Unlock()

	if gf != nil {
		writeJSON(w, map[string]interface{}{"polygon": gf.Polygon, "bufferKm": gf.BufferKm})
	} else {
		writeJSON(w, map[string]interface{}{"polygon": nil, "bufferKm": 0})
	}
}

// visibleRoleCountsTTL bounds how stale the pills may be: one pass over the
// nodes table costs ~2 ms at 2,000 nodes, and the node list is fetched in
// several pages.
const visibleRoleCountsTTL = 5 * time.Second

// visibleRoleCountsCache holds the last GetVisibleRoleCounts answer (#2129).
type visibleRoleCountsCache struct {
	mu     sync.Mutex
	key    string
	at     time.Time
	counts map[string]int
	now    func() time.Time // nil = time.Now; tests set it instead of sleeping
}

func (c *visibleRoleCountsCache) clock() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

// get returns the counts for f's rule, recomputing (outside the lock) when
// the rule changed or the entry is older than the TTL. The caller gets a copy.
func (c *visibleRoleCountsCache) get(f nodeListPostFilters, db *DB) map[string]int {
	geo, _ := json.Marshal(f.geoFilter)
	key := fmt.Sprintf("%v|%+v|%s", f.applyGeo && f.geoFilter != nil, currentVisibilityGen(f.cfg), geo)
	c.mu.Lock()
	if c.counts != nil && c.key == key && c.clock().Sub(c.at) < visibleRoleCountsTTL {
		out := copyCounts(c.counts)
		c.mu.Unlock()
		return out
	}
	c.mu.Unlock()
	counts, ok := db.GetVisibleRoleCounts(f.keepIdentity)
	if !ok {
		// A failed read answers with the plain counts for this request only;
		// the next request reads again.
		return counts
	}
	c.mu.Lock()
	c.key, c.at, c.counts = key, c.clock(), counts
	out := copyCounts(counts)
	c.mu.Unlock()
	return out
}

func copyCounts(m map[string]int) map[string]int {
	out := make(map[string]int, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}
