package main

import (
	"cmp"
	"container/heap"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/meshcore-analyzer/lora"
	"github.com/meshcore-analyzer/mbcapqueue"
	"github.com/meshcore-analyzer/packetpath"
	"github.com/meshcore-analyzer/regions"
	"golang.org/x/sync/singleflight"
)

// payloadTypeNames maps payload_type int → human-readable name (firmware-standard).
// Must stay in sync with the canonical map in cmd/ingestor/decoder.go and
// cmd/server/decoder.go. Source of truth: firmware/src/Packet.h:19-32.
var payloadTypeNames = map[int]string{
	0: "REQ", 1: "RESPONSE", 2: "TXT_MSG", 3: "ACK", 4: "ADVERT",
	5: "GRP_TXT", 6: "GRP_DATA", 7: "ANON_REQ", 8: "PATH", 9: "TRACE",
	10: "MULTIPART", 11: "CONTROL", 15: "RAW_CUSTOM",
}

// StoreTx is an in-memory transmission with embedded observations.
type StoreTx struct {
	ID          int
	RawHex      string
	Hash        string
	FirstSeen   string
	RouteType   *int
	PayloadType *int
	DecodedJSON string
	// ScopeName is the transmission's region scope name (transmissions.scope_name,
	// #899). Empty on schemas without the column (db.hasScopeName()=false). Used to
	// surface the set of region scopes a repeater has transported (#1751).
	ScopeName        string
	Observations     []*StoreObs
	ObservationCount int
	// Display fields from longest-path observation
	ObserverID          string
	ObserverName        string
	ObserverIATA        string
	SNR                 *float64
	RSSI                *float64
	PathJSON            string
	Direction           string
	LatestSeen          string // max observation timestamp (or FirstSeen if no observations)
	UniqueObserverCount int32  // cached count of distinct observer IDs
	// chargedBytes is what trackedBytes was last charged for this tx
	// (observations and resolved relay hops excluded). It takes the 4 bytes
	// UniqueObserverCount gave up, so StoreTx stays 320 bytes.
	chargedBytes uint32
	// Cached parsed fields (set once, read many)
	parsedPath []string // cached parsePathJSON result
	pathParsed bool     // whether parsedPath has been set
	// routeMask mirrors transmissions.route_mask (#89): bit r is set when a
	// frame with raw route type r was observed for this hash. routeMaskKnown
	// is false while the row is NULL (not backfilled yet) or the column is
	// absent. Both fit in the padding before decodedOnce (StoreTx stays 320
	// bytes on 64-bit, see TestStoreTxLayoutFitsRouteMaskInPadding).
	routeMask      uint8
	routeMaskKnown bool
	// pathHashSizeMask aggregates observation.path_json evidence without
	// relying on transmissions.raw_hex, whose first-ingested frame is not a
	// stable description when one content hash is heard on multiple routes.
	// Bits 0..2 mean an observed 1-, 2-, or 3-byte hop width respectively.
	// It consumes existing alignment padding so StoreTx remains 320 bytes.
	pathHashSizeMask uint8
	decodedOnce      sync.Once              // guards parsedDecoded
	parsedDecoded    map[string]interface{} // cached json.Unmarshal of DecodedJSON
	// Observation dedup (#411, obs_dedup.go): nil until the tx holds
	// obsIndexThreshold observations, scanned below that.
	obsKeys     map[obsDedupKey]struct{}
	observerSet map[string]struct{} // unique observer IDs (for UniqueObserverCount)
}

// StoreObs is a lean in-memory observation (no duplication of transmission fields).
type StoreObs struct {
	ID             int
	TransmissionID int
	ObserverID     string
	ObserverName   string
	ObserverIATA   string
	Direction      string
	SNR            *float64
	RSSI           *float64
	Score          *int
	PathJSON       string
	RawHex         string
	Timestamp      string

	// #1481 P0-2: cached parsed timestamp. The legacy handlers parse
	// Timestamp as RFC3339Nano/RFC3339/"2006-01-02 15:04:05" with a
	// fallback chain on every read; for /api/observers/{id}/analytics
	// that fires 60k+ times per request under RLock. ParsedTime parses
	// once and keeps the result here in one word (#490, see
	// tsCacheEncode): a sync.Once, time.Time and bool took 40 bytes.
	tsCache atomic.Uint64
	// wireRoute is the route type in this observation's own frame header
	// (observations.raw_hex, #77), plus one; 0 when no frame was stored.
	// One content hash can be heard on flood and direct routes (#308), so
	// per-observation routing evidence (Heard By, #76) reads this, not
	// tx.RouteType. The frame itself is not kept (#881). It fills padding
	// after tsCache, so StoreObs does not grow.
	wireRoute uint8
	// sharedStrs marks which of ObserverID, ObserverName, ObserverIATA and
	// Direction are canonical copies the store's bounded sharing pool holds
	// (#489, obs_strings_pool.go), so estimateStoreObsBytes charges only
	// the bytes this observation owns. It uses the same padding block as
	// wireRoute, so StoreObs stays 168 bytes (#490).
	sharedStrs uint8
	// advertEv is what this observation's own frame says about an ADVERT's
	// originator (packetpath.ClassifyAdvertFrame, #488), see
	// advertEvidence. It takes two more padding bytes, so StoreObs stays
	// 168 bytes.
	advertEv advertEvidence
	// #1335: cumulative route evidence after this observation. Uses
	// the four remaining padding bytes (StoreObs stays 168 bytes).
	requestPath requestPath
}

// tsCache holds tsCacheNotParsed until the first ParsedTime call, then one
// of the other two sentinels or tsCacheEncode of the parsed time.
const (
	tsCacheNotParsed uint64 = iota // the zero value: ParsedTime not called yet
	tsCacheInvalid                 // Timestamp is empty or not a time
	tsCacheReparse                 // parsed, but not held exactly as UTC nanoseconds
)

// tsCacheEncode maps UnixNano n to the cache word by flipping its sign bit,
// so the epoch and negative times are held like any other. The sentinels
// are the encodings of the first three instants UnixNano can hold, from
// 1677-09-21T00:12:43.145224192Z; ParsedTime reparses those.
func tsCacheEncode(n int64) uint64 { return uint64(n) ^ (1 << 63) }

// ParsedTime returns the parsed Timestamp, caching the result.
// Tries RFC3339Nano → RFC3339 → "2006-01-02 15:04:05" in order.
// Returns (zero, false) if Timestamp is empty or unparseable.
// Safe for concurrent use: callers racing on the first call each parse and
// store the same word. A time not in UTC, or outside what UnixNano holds,
// is parsed again on each call so its location and value are kept.
func (o *StoreObs) ParsedTime() (time.Time, bool) {
	switch c := o.tsCache.Load(); c {
	case tsCacheNotParsed:
	case tsCacheInvalid:
		return time.Time{}, false
	case tsCacheReparse:
		return parseObsTimestamp(o.Timestamp)
	default:
		return time.Unix(0, int64(c^(1<<63))).UTC(), true
	}
	t, ok := parseObsTimestamp(o.Timestamp)
	c := tsCacheInvalid
	if ok {
		c = tsCacheReparse
		// Held only when the word gives t back exactly: in UTC, and the
		// instant itself (UnixNano wraps outside its range).
		if n := t.UnixNano(); t.Location() == time.UTC && time.Unix(0, n).Equal(t) && tsCacheEncode(n) > tsCacheReparse {
			c = tsCacheEncode(n)
		}
	}
	o.tsCache.Store(c)
	return t, ok
}

// parseObsTimestamp is ParsedTime's parser, without the cache.
func parseObsTimestamp(s string) (time.Time, bool) {
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range [...]string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// ParsedDecoded returns the parsed DecodedJSON map, caching the result.
// Thread-safe via sync.Once — the first call parses, subsequent calls return cached.
func (tx *StoreTx) ParsedDecoded() map[string]interface{} {
	tx.decodedOnce.Do(func() {
		if tx.DecodedJSON != "" {
			json.Unmarshal([]byte(tx.DecodedJSON), &tx.parsedDecoded)
		}
	})
	return tx.parsedDecoded
}

// PacketStore holds all transmissions in memory with indexes for fast queries.
//
// Lock ordering
// =============
// PacketStore uses several mutexes. To prevent deadlocks, locks MUST be
// acquired in the order listed below. Never acquire a higher-numbered lock
// while holding a lower-numbered one.
//
//  1. mu            (sync.RWMutex) — guards the core packet data: packets,
//     indexes (byHash, byTxID, byObsID, byObserver, byNode,
//     byPathHop, byPayloadType), counters, and loaded flag.
//
//  2. cacheMu       (sync.Mutex)  — guards analytics response caches:
//     rfCache, topoCache, hashCache, collisionCache, chanCache,
//     distCache, subpathCache, and their TTLs/hit counters.
//     Also guards rate-limited invalidation state
//     (lastInvalidated, pendingInv).
//
//  3. channelsCacheMu (sync.Mutex) — guards the short-lived GetChannels
//     cache (channelsCacheKey/Exp/Res).
//
//  4. groupedCacheMu (sync.Mutex)  — guards the short-lived
//     QueryGroupedPackets cache.
//
//  5. regionObsMu   (sync.Mutex)  — guards the region→observer mapping
//     cache (regionObsCache, regionObsCacheTime). Never held across the
//     query that fills it (#583).
//
//  6. hashSizeInfoMu (sync.Mutex)  — guards the cached hash-size-info
//     result (hashSizeInfoCache). Acquired independently or
//     under mu (in EvictStale).
//
//  7. estMemMu      (sync.Mutex)  — guards the ReadMemStats result cache
//     (estMemVal/estMemAt). Strict leaf: no other lock is
//     acquired while holding it.
//
// Nesting that occurs today:
//   - IngestNew:               mu → cacheMu → channelsCacheMu  (1 → 2 → 3, OK)
//   - IngestObservations:      mu → cacheMu                    (1 → 2, OK)
//   - RunEviction/EvictStale:  mu → cacheMu → channelsCacheMu  (1 → 2 → 3, OK)
//   - RunEviction/EvictStale:  mu → hashSizeInfoMu             (1 → 6, OK)
//   - invalidateCachesFor:     cacheMu → channelsCacheMu       (2 → 3, OK)
//   - Load (startup log lines): mu → estMemMu                  (1 → 7, OK)
//
// hiddenBuildMu (#1023) is taken before mu (a rebuild copies index slices
// under mu.RLock), never while mu is held.
//
// All other locks are acquired independently (no nesting).
// When adding new lock acquisitions, respect this ordering.
type PacketStore struct {
	mu      sync.RWMutex
	db      *DB
	packets []*StoreTx          // sorted by first_seen ASC (oldest first; newest at tail)
	byHash  map[string]*StoreTx // hash → *StoreTx
	byTxID  map[int]*StoreTx    // transmission_id → *StoreTx
	byObsID map[int]*StoreObs   // observation_id → *StoreObs
	// hopTallies (#2067, message_airtime.go): the hop hashes of the
	// channel messages heard live, for their airtime; bounded.
	hopTallies       liveHopTallies
	maxTxID          int                    // highest transmission_id in store
	maxObsID         int                    // highest observation_id in store
	byObserver       map[string][]*StoreObs // observer_id → observations; keys added and removed only by addByObserver/dropByObserver
	byObserverGen    uint64                 // bumped when a byObserver key is added (propagation's observer set, #1258)
	obsStrPool       *obsStringPool         // shared observer metadata strings (#489); nil = disabled
	byNode           map[string][]*StoreTx  // pubkey → transmissions
	nodeTxIDs        map[string]*nodeTxSet  // pubkey → IDs of the transmissions byNode[pubkey] lists (#534)
	byPathHop        map[string][]*StoreTx  // lowercase hop/pubkey → transmissions with that hop in path
	byPayloadType    map[int][]*StoreTx     // payload_type → transmissions
	loaded           bool
	analyticsHistory nodeAnalyticsHistory // guarded by mu; retained analytics coverage (#485)
	totalObs         int
	insertCount      int64
	queryCount       int64

	// retainedHistoryFrom is the start of the retained history that startup
	// proved complete (verifyRetainedHistory, #509); zero = unknown. Guarded by mu.
	retainedHistoryFrom time.Time

	// Response caches (separate mutex to avoid contention with store RWMutex)
	cacheMu           sync.RWMutex
	rfCache           map[string]*cachedResult // region → cached RF result
	topoCache         map[string]*cachedResult // region → cached topology result
	hashCache         map[string]*cachedResult // region, area and window → cached hash-sizes result
	collisionCache    map[string]*cachedResult // cached hash-collisions result keyed by region ("" = global)
	chanCache         map[string]*cachedResult // region → cached channels result
	distCache         map[string]*cachedResult // region → cached distance result
	subpathCache      map[string]*cachedResult // params → cached subpaths result
	rfCacheTTL        time.Duration
	collisionCacheTTL time.Duration
	// Steady-state analytics recomputers (issue #1240). Each holds the
	// latest snapshot for the default region="" / zero-window query of
	// an analytics endpoint in an atomic.Value, refreshed by a
	// background goroutine on a fixed interval. When set, the matching
	// GetAnalytics* function serves from Load() instead of running the
	// on-request compute path. Region/window variants still go through
	// the legacy TTL cache (compute-on-miss).
	analyticsRecomputerMu    sync.RWMutex
	recompTopology           *analyticsRecomputer
	recompRF                 *analyticsRecomputer
	recompDistance           *analyticsRecomputer
	recompChannels           *analyticsRecomputer
	recompHashCollisions     *analyticsRecomputer
	recompHashSizes          *analyticsRecomputer
	recompRoles              *analyticsRecomputer
	recompObserversClockSkew *analyticsRecomputer
	recompNodesClockSkew     *analyticsRecomputer
	recompAdvertIntervals    *analyticsRecomputer // #245 M2
	recompDagiAreas          *analyticsRecomputer // #1002: nil while DAGI is off
	dagiAreaFreshMu          sync.Mutex           // #1002: one recompute after a blacklist/prefix change
	dagiAreaNow              func() time.Time     // #1002 test hook for the pass's clock; nil: time.Now
	// passedOn is the last traffic walk's per-repeater "passed on" count
	// (#1782, dagi_traffic.go), which the DAGI pass ranks by; nil before
	// the first walk.
	passedOn atomic.Pointer[passedOnCounts]
	// dagiAreaForcedWalk is the walk a pending DAGI pass was last forced
	// for (#1782 review F2): one forced pass per published walk.
	dagiAreaForcedWalk atomic.Pointer[passedOnCounts]
	cacheHits          int64
	cacheMisses        int64
	// Rate-limited invalidation (fixes #533: caches cleared faster than hit)
	lastInvalidated time.Time
	pendingInv      *cacheInvalidation // accumulated dirty flags during cooldown
	invCooldown     time.Duration      // minimum time between invalidations
	// #89: ids of transmissions loaded while their route_mask was still NULL
	// (not backfilled yet). Load and ingest paths append to the unsorted
	// inbox; RefreshBackfilledRouteMasks (serialised by its own mutex) moves
	// the inbox into the sorted queue and re-reads it as the backfill fills
	// the rows. The count covers both.
	routeMaskInboxMu     sync.Mutex // guards routeMaskInbox
	routeMaskInbox       []int
	routeMaskRefreshMu   sync.Mutex // serialises refreshes; guards routeMaskQueue
	routeMaskQueue       []int      // sorted ascending
	routeMaskQueuedCount atomic.Int64
	// #89: live route_mask changes from the ingestor's route_mask_changes
	// log (see RefreshRouteMaskChanges). The cursor is the highest log id
	// applied or parked; routeMaskChangesMu serialises refreshes and guards
	// the cursor. routeMaskParked (guarded by s.mu) holds changes for
	// transmissions not in the store yet, e.g. still in an unpublished
	// start-up chunk; they are applied when the transmission is published.
	routeMaskChangesMu      sync.Mutex
	routeMaskChangesCursor  int64
	routeMaskChangesState   int // 0 not initialised, 1 polling, -1 no change log
	routeMaskParked         map[int]uint8
	routeMaskLoadSettled    atomic.Bool // Load() or RunStartupLoad returned: start-up loading is over
	routeMaskChangeRowsRead atomic.Int64
	// routeMaskParkedLen is len(routeMaskParked), stored under s.mu after
	// each change and read without it (#2016). routeMaskMergeLocks counts
	// RefreshRouteMaskChanges passes that took s.mu for writing; tests
	// bound it.
	routeMaskParkedLen  atomic.Int64
	routeMaskMergeLocks atomic.Int64
	// #380: the ingestor's decode-backfill revision this server has seen.
	// decodeBackfillState is 0 before the first poll (which only records the
	// baseline), 1 while polling, -1 when the state table does not exist.
	// See decode_backfill.go; guarded by decodeBackfillMu, never s.mu.
	decodeBackfillMu          sync.Mutex
	decodeBackfillRev         int64
	decodeBackfillState       int
	decodeBackfillAbsentTicks int
	// Short-lived cache for QueryGroupedPackets (avoids repeated full sort)
	groupedCacheMu    sync.Mutex
	groupedCacheKey   string
	groupedCacheExp   time.Time
	groupedCacheTxs   []*StoreTx // sorted by LatestSeen DESC
	groupedCacheTotal int
	// groupedCachePartial is the cached result's PacketResult.Partial (#1653).
	groupedCachePartial bool
	// #1697: the limiter of the SQLite fallbacks of QueryPackets and
	// QueryGroupedPackets (runPacketSQL), sized on first use; packetSQL
	// replaces db.queryPacketsSQL in tests.
	sqlFallbackOnce sync.Once
	sqlFallbackLim  reachColdLimiter
	packetSQL       func(ctx context.Context, q PacketQuery, grouped bool) (*PacketResult, error)
	// Short-lived cache for GetChannels (avoids repeated full scan + JSON unmarshal)
	channelsCacheMu  sync.Mutex
	channelsCacheKey string
	channelsCacheExp time.Time
	channelsCacheRes []map[string]interface{}
	// Cached region → observer ID mapping (30s TTL, avoids repeated DB queries)
	regionObsMu        sync.Mutex
	regionObsCache     map[string]map[string]bool
	regionObsCacheTime time.Time
	regionObsLoad      singleflight.Group // one query per cold region (#583)
	// Cached area key → node pubkey set (30s per-key TTL)
	areaNodeMu         sync.RWMutex
	areaNodeCache      map[string]map[string]bool
	areaNodeCacheTimes map[string]time.Time
	// #740 M2: the DAGI membership cache, created on first use unless
	// dagi.enabled is false (dagiMembership), then refreshed by every node
	// snapshot the store publishes.
	dagiOnce sync.Once
	dagiPtr  atomic.Pointer[dagiMembership]

	// Full server config — needed for Areas map in resolveAreaNodes.
	config *Config
	// exitHint counts #1282 observer and #1335 destination traffic at ingest (its own
	// lock; nil when both are off). main.go replaces the default one
	// with the config's before Load.
	exitHint *exitHintCounter
	// autoSenders runs the #1645 automatic-senders rule; nil when
	// automaticSenders.enabled is false (the default). main.go sets it
	// before Load.
	autoSenders *automaticSenders
	// Cached node list + prefix map (rebuilt on demand, shared across analytics)
	nodeCache     []nodeInfo
	nodePM        *prefixMap
	nodeCacheTime time.Time
	nodeCacheGen  uint64 // cacheMu; invalidation must win over an in-flight SQL read
	nodeCacheLoad singleflight.Group
	// #2043: per-query bulk-health answers (BulkHealth). bulkHealthNodeHook
	// is a test hook, nil in production: it runs after every node walk of a
	// bulk-health answer, with s.mu released.
	bulkHealth         *bulkHealthCache
	bulkHealthNodeHook func()
	// Per-store dedupe set for one-shot schema-degradation warnings. Field
	// (not package-level) so each test gets a fresh state — see #1199 item 5.
	schemaDegradationLogged sync.Map
	// Route Patterns (subpaths) keep no index: they are counted on demand
	// from s.packets (#413).
	//
	// Background-build ready gate for byPathHop (#1008). Flipped from
	// false→true exactly once by the goroutine kicked off in Load() (or
	// synchronously by the background chunk loader). Readers check it via
	// PathHopIndexReady().
	pathHopReady atomic.Bool
	// indexReadyChan is closed exactly once when pathHopReady is true
	// (#1008 review m6). Replaces the previous 2ms poll in
	// WaitIndexesReady. Lazily allocated by indexReadyCh /
	// maybeCloseIndexReadyCh in index_ready_1008.go.
	indexReadyChMu sync.Mutex
	indexReadyChan chan struct{}
	// pathHopBuildGate, nil in production, runs at the start of the
	// background path-hop index build that Load() starts. A test sets it
	// before Load() to hold the not-ready window open (#227).
	pathHopBuildGate func()
	// Precomputed distance analytics: hop distances and path totals.
	// Built LAZILY on first /api/analytics/distance request (#1011) —
	// previously eager in Load() at startup, which was O(n²) work for
	// operators who never visit the distance analytics page. After the
	// initial lazy build, the in-memory index is maintained
	// incrementally by updateDistanceIndexForTxs on ingest.
	distHops  []distHopRecord
	distPaths []distPathRecord
	// distSnapReaders counts computeAnalyticsDistance calls that are
	// reading a distHops/distPaths snapshot outside s.mu. While it is
	// non-zero, compactDistIndex writes into a fresh backing array
	// instead of compacting in place, so a pinned snapshot is never
	// overwritten. Incremented only under s.mu.RLock, read under s.mu.Lock.
	distSnapReaders atomic.Int64

	// #1111 M1: long-hop / propagation detector, fed at ingest
	// (propagation.go). nil in stores built without NewPacketStore.
	prop *propagationIndex
	// propClock overrides time.Now for GET /api/analytics/propagation (tests).
	propClock func() time.Time

	// Lazy-build gate for the distance index (#1011), guarded by
	// distLazyMu. distLazyBuilding is true from the trigger that starts a
	// build until that build has read the current dataset — concurrent
	// requests in this window receive 202 + Retry-After rather than racing
	// N parallel O(n²) computations. distLazyBuilt is true once a build has
	// completed; distLazyBuiltGen is the distDataGen that build read, so the
	// index is current only while the two match (#149).
	//
	// Lock order (#149): s.mu is never acquired (Lock or RLock) while
	// distLazyMu is held. The other nesting, distLazyMu taken while s.mu is
	// held, is allowed; a path that does it, as the background-load
	// completion used to, deadlocks against any distLazyMu → s.mu path.
	distLazyMu        sync.Mutex
	distLazyBuilt     bool
	distLazyBuilding  bool
	distLazyBuiltGen  uint64
	distLazyLastBuilt time.Time
	distLazyLastObs   int // totalObs at last build, for Δobs debounce
	// distDataGen counts dataset changes that the incremental distance
	// maintenance does not cover — today only the background chunk load's
	// completion. Written under s.mu.Lock, so a build reads a value that
	// matches its snapshot; atomic, so the gate can compare it under
	// distLazyMu without taking s.mu.
	distDataGen atomic.Uint64
	// distanceBuildHook, if non-nil, runs at the start of each build pass
	// (after distLazyBuilding is set, before any lock is held). Tests use it
	// to hold the build open so concurrent requests deterministically
	// observe the "building" window, and to count builds; nil (and zero
	// overhead) in production.
	distanceBuildHook func()
	// distanceTxHook, if non-nil, runs once per transmission the full
	// distance build computes, on the goroutine that computes it. Tests use
	// it to count the work done under s.mu (#2033); nil in production.
	distanceTxHook func()
	// distanceSwapHook, if non-nil, runs after a build pass computed its
	// records and before it swaps them in, with no lock held. Tests change
	// the store there (#2033); nil in production.
	distanceSwapHook func()
	// distanceSwapRoundHook, if non-nil, runs after each round of the swap
	// that worked with the lock released, before the next one takes it, with
	// the round's number (#2033); nil in production.
	distanceSwapRoundHook func(round int)
	// distJournal is non-nil while a lazy build computes outside s.mu: what
	// the incremental maintenance did to the live index meanwhile, applied
	// to the build's result when it is swapped in (#2033). Written under
	// s.mu.Lock, and set by the one build in flight under s.mu.RLock.
	distJournal *distBuildJournal
	// evictListReads counts the entries eviction's byObserver and
	// byPayloadType filters read (#2033, deleteFirstN): what a pass costs
	// there. Written under s.mu.Lock; read by tests.
	evictListReads int

	// Cached GetNodeHashSizeInfo result — recomputed at most once every 15s
	hashSizeInfoMu    sync.Mutex
	hashSizeInfoCache map[string]*hashSizeNodeInfo
	hashSizeInfoAt    time.Time

	// #807/#848: pubkey → the node's last known advert facts in SQLite
	// (hash_size_last_known.go): hash size and newest own ADVERT. Used only
	// when the window has none. Replaced wholesale on refresh; bounded by
	// len(nodes).
	lastKnownAdverts atomic.Pointer[map[string]LastKnownAdvert]

	// myMeshCores is the My Mesh summary's per-node result cache (#1303 M1,
	// my_mesh_summary_cache.go). txRewriteGen, guarded by mu, is part of its
	// key: bumped by every write that rewrites a transmission in place
	// without changing what the fingerprint folds (the content-hash merge).
	myMeshCores  myMeshCoreCache
	txRewriteGen uint64

	// Cached relay stats batch result — recomputed at most once every 300s
	// or when byPathHop changes (see invalidateRelayStatsCache).
	relayStatsCacheMu     sync.Mutex
	relayStatsCache       map[string]RepeaterNodeStats
	relayStatsCacheAt     time.Time
	relayStatsCacheWindow float64
	relayStatsCacheSig    string

	// Snapshot from the last analytics cycle + O(1) index, both under cacheMu.
	// Populated by analytics + pre-populated from DB on Load (read-only path).
	// Persistence to the DB is owned by the ingestor (#1289/#1324): the
	// analytics cycle publishes a snapshot file via internal/mbcapqueue
	// and the ingestor's RunMultibyteCapPersist applies it.
	mbCapSnapshot []MultiByteCapEntry
	mbCapIndex    map[string]MultiByteCapEntry

	// Cached per-pubkey relay info + usefulness score maps (#1257). These
	// fold the previously per-node GetRepeaterRelayInfo /
	// GetRepeaterUsefulnessScore loop in handleNodes into one O(N) pass
	// per 15s TTL window — eliminating N RLock acquisitions and N×
	// timestamp parses of the same byPathHop entries per request.
	repeaterEnrichMu      sync.Mutex
	repeaterRelayCache    map[string]RepeaterRelayInfo
	repeaterRelayCacheWin float64
	repeaterRelayAt       time.Time
	// Metadata and Regions evidence are published with repeaterRelayCache
	// under repeaterEnrichMu, and remain immutable until replacement.
	repeaterRelaySnapshot *repeaterRelaySnapshot
	repeaterUsefulCache   map[string]float64
	repeaterUsefulAt      time.Time

	// Steady-state recomputer for the two caches above (#1262). When
	// started, an initial sync compute prewarms the caches so the very
	// first /api/nodes?limit=2000 from live.js's SPA bootstrap hits a
	// populated cache instead of paying the 15.7s on-thread rebuild.
	repeaterEnrichRecompMu      sync.Mutex
	repeaterEnrichRecompStarted bool
	repeaterEnrichRecompStop    chan struct{}
	repeaterEnrichRecompDone    chan struct{}

	// Bridge axis (issue #672 axis 2 of 4): atomic snapshot of pubkey
	// → 0..1 betweenness-centrality score over the current neighbor
	// graph. Populated by the bridge recomputer (bridge_recomputer.go);
	// nil until the first compute lands. Read path is a single atomic
	// pointer load — no lock contention with the per-request enrichment
	// path in handleNodes (same discipline as #1248).
	bridgeScoreMap atomic.Pointer[map[string]float64]

	// Coverage + Redundancy axes (issue #672 axes 3 & 4 of 4): atomic
	// snapshots of pubkey → 0..1 score over the current neighbor graph.
	// Coverage = normalized harmonic reach centrality; Redundancy =
	// articulation-point fragmentation criticality. Populated by the
	// usefulness-axes recomputer (usefulness_axes_recomputer.go); nil until
	// the first compute lands. Read path is a single atomic pointer load,
	// matching the bridge axis.
	coverageScoreMap   atomic.Pointer[map[string]float64]
	redundancyScoreMap atomic.Pointer[map[string]float64]

	// Start-once latch for the usefulness-axes recomputer
	// (usefulness_axes_recomputer.go). Per-store rather than package-global so
	// independent PacketStores each run their own recomputer; guards the
	// idempotent StartUsefulnessAxesRecomputer (a second call no-ops).
	usefulnessAxesRecompMu      sync.Mutex
	usefulnessAxesRecompStarted bool

	// pathHopResolved records, per transmission, the hashes of the resolved
	// pubkey keys addResolvedPubkeysToPathHopIndex has put it under in
	// byPathHop, so further observations through the same relays do not
	// append it again (#158). At most one hash per relay key per live
	// transmission: EvictStale deletes evicted entries and
	// retainResolvedPathHops drops anything no longer in s.packets.
	pathHopResolved map[*StoreTx][]uint64

	// fallbackByNode records, per transmission, the relay pubkeys the
	// path_json fallback (indexObservationRelayHops) put it under in byNode
	// and nodeTxIDs, and nothing else. Without a persisted resolved_path
	// there is no other record of them, so eviction reads them here to credit
	// what addFallbackRelay charged (#202), and the content-hash merge to find
	// the entries (nodeKeyFinder). At most one entry per (relay, live
	// transmission): EvictStale deletes evicted transmissions' records.
	fallbackByNode map[*StoreTx][]string

	// Precomputed distinct advert pubkey count (refcounted for eviction correctness).
	// Updated incrementally during Load/Ingest/Evict — avoids JSON parsing in GetPerfStoreStats.
	advertPubkeys map[string]int // pubkey → number of advert packets referencing it

	// Resolved path membership index: xxhash → []txID (forward) and txID → []hashes (reverse).
	// Replaces per-StoreTx/StoreObs ResolvedPath []*string field (#800).
	resolvedPubkeyIndex           map[uint64][]int             // hash(pubkey) → []txID
	resolvedPubkeyReverse         map[int][]uint64             // txID → []hashes indexed under
	useResolvedPathIndex          bool                         // feature flag (default true, off path = conservative)
	maxResolvedPubkeyIndexEntries int                          // hard cap for size warning (0 = use default 5M)
	apiResolvedPathLRU            map[int]resolvedPathLRUEntry // obsID → resolved path (LRU cache for API, entries expire after resolvedPathLRUTTL)
	lruOrder                      []int                        // FIFO order for LRU eviction
	lruMu                         sync.RWMutex                 // guards apiResolvedPathLRU + lruOrder
	lruClock                      func() time.Time             // test hook standing in for time.Now in lruNow; nil = time.Since(lruEpoch), monotonic

	// confirmResolvedPathQueries counts SQL round-trips made by
	// confirmResolvedPathContains. Each one scans the tx's observation rows,
	// so tests use it to pin that /paths and /hop_analytics no longer issue
	// one per candidate transmission.
	confirmResolvedPathQueries atomic.Uint64

	// resolvedIndexListReads counts the forward-index entries the index's
	// writers read (#2002): tests pin that adding a transmission reads none
	// and evicting a batch reads each affected list once. Guarded by s.mu.
	resolvedIndexListReads int

	// Persisted neighbor graph for hop resolution at ingest time.
	// Accessed via atomic.Pointer because async rebuilds (path_inspect.go
	// ensureNeighborGraph) and ingest-time readers race on the pointer
	// (issue #1203 sub-fix).
	graph atomic.Pointer[NeighborGraph]

	// #1787: the node page's prefix partners, published by the
	// hash-collisions recomputer with its pass (nil before the first).
	prefixPartners atomic.Pointer[prefixPartnerIndex]

	// #881 moments: the detector's hooks, called after a neighbor-graph
	// snapshot swap and after a repeater-relay recompute (nil: moments
	// off), and its busy window for RepeaterRelayInfo.relayCountRecent
	// (nanoseconds; 0: not counted).
	momentsGraphHook  atomic.Pointer[func(*NeighborGraph)]
	momentsRelayHook  atomic.Pointer[func(*repeaterRelaySnapshot)]
	relayRecentWindow atomic.Int64
	// indexReaders counts relay passes that read copied byPathHop/byNode
	// slice headers after releasing s.mu (#2130, captureRelayStore); while
	// it is not 0, writers replace those slices instead of compacting or
	// sorting them in place (sharedIndexSlices).
	indexReaders atomic.Int32

	// Singleflight state for ensureNeighborGraph. These were package-globals
	// in #1203 r0 — moved to per-store fields (PR #1208 review) so parallel
	// tests with independent *PacketStore values don't share rebuild state
	// (cross-store deadlock/skip risk under -race).
	rebuildMu    sync.Mutex
	rebuildInFlt chan struct{} // nil when no rebuild is in flight

	// Path inspector score cache (issue #944).
	inspectMu    sync.RWMutex
	inspectCache map[string]*inspectCachedResult

	// Clock skew detection engine.
	clockSkew *ClockSkewEngine

	// Bounded cold load: oldest packet timestamp loaded into memory.
	// Empty string means all data is in memory (no limit applied).
	// Eviction does not move it: it is also the background loader's cursor.
	oldestLoaded string
	// evictedMaxID is the highest transmission id evicted from memory; with
	// analyticsHistory.evictedFrom it bounds what eviction removed, so a
	// query that may select an evicted packet is read from SQLite (#1533).
	evictedMaxID int

	// Hot startup atomic gates — see contract below.
	//
	// Contract / ordering invariant (PR #1187):
	//   * hashMigrationComplete (set by migrateContentHashesAsync) gates
	//     content-hash–dependent code paths (e.g. dedup correctness on the
	//     write side). Set true ONLY after the migration loop finishes.
	//   * backgroundLoadDone is set true exactly once, after
	//     loadBackgroundChunks finishes its loop AND its post-load index
	//     rebuild. It gates "hot startup has finished filling
	//     retentionHours of data into memory" (used by /api/perf and the
	//     UI's hot-load banner). It says nothing about success — see
	//     backgroundLoadFailed for the success/failure signal.
	//   * backgroundLoadFailed is set true ONLY if at least one chunk
	//     errored during background load. /api/perf surfaces it so
	//     operators can distinguish "done & full" from "done & partial".
	//     Read order MUST be: load backgroundLoadDone first; only if true
	//     is backgroundLoadFailed meaningful.
	// 0 = disabled (current behavior). Background loader fills the rest.
	//
	// IMMUTABILITY: hotStartupHours is set ONCE in NewPacketStore (with
	// optional clamp against retentionHours) and is NEVER mutated
	// afterward. Readers (LoadChunked, RunStartupLoad,
	// loadBackgroundChunks, GetPerfStoreStats) intentionally read it
	// without s.mu. Do not add a write path without also adding the
	// lock to every reader — see #1809 / #1811.
	//
	// ENFORCEMENT (dij #5): immutability is enforced indirectly. A
	// mutation that left oldestLoaded inconsistent with the new
	// hotStartupHours would trip the loadBackgroundChunks invariant
	// (see store.go ~line 1442 — the invariantViolation() guard).
	// That guard is the runtime backstop; this comment is the
	// compile-time discipline. If you genuinely need to mutate
	// hotStartupHours at runtime, audit every reader above first.
	hotStartupHours        float64
	backgroundLoadDone     atomic.Bool
	backgroundLoadFailed   atomic.Bool
	backgroundLoadProgress atomic.Int64 // 0–100 percent complete

	// #1690: backgroundLoadError captures the human-readable reason when
	// backgroundLoadFailed flips true (e.g. "loaded 12.3% of 1000 rows").
	// Guarded by bgErrMu (RWMutex) so the perf endpoint can read it
	// without synchronising on s.mu (held by chunk-merge writers).
	// CONCURRENCY (dij #4): EVERY read and write of backgroundLoadErr
	// MUST hold bgErrMu (RLock for reads, Lock for writes). Do not
	// promote to atomic.Pointer without also auditing the two call
	// sites in chunked_load.go's RunStartupLoad and store.go's
	// loadBackgroundChunks + GetPerfStoreStats + BackgroundLoadError.
	bgErrMu           sync.RWMutex
	backgroundLoadErr string
	// loadCoverageRatio: totalLoaded / totalInDB (0.0–1.0). Updated by
	// loadBackgroundChunks after the chunk walk; surfaced via the typed
	// perf payload for prod observability.
	loadCoverageRatio float64

	// loadWindowTotalInDB: row count LoadChunked actually targeted — i.e.
	// COUNT(*) honouring the SAME retention/hot-start filter the chunk loop
	// applied, not the whole table. #351 F1: RunStartupLoad's
	// hotStartupHours==0 branch divides loadedCount by THIS (not the
	// unfiltered table count) so loadCoverageRatio means "fraction of the
	// RETAINED rows that are in memory", matching docs/api-spec.md and the
	// bg-loader path. -1 when the count could not be taken.
	// CONCURRENCY: written once by LoadChunked and read once by
	// RunStartupLoad on the SAME goroutine (RunStartupLoad calls LoadChunked
	// synchronously, then reads this after it returns), so no lock is
	// needed; no other goroutine touches it.
	loadWindowTotalInDB int64
	// loadStartObsID: the highest observation id when LoadChunked began;
	// -1 when it could not be read or LoadChunked has not run (NewPacketStore
	// sets -1, so a direct background fill skips the step). The background
	// fill loads the transmissions observed after it that no window picked
	// up (#509, loadReheardTransmissions). Same goroutine contract as
	// loadWindowTotalInDB.
	loadStartObsID int64
	// Immutable pre-load poll watermarks; published before FirstChunkReady.
	pollStart atomic.Pointer[pollCursors]

	// Async hash migration state: set after migrateContentHashesAsync completes.
	hashMigrationComplete atomic.Bool
	// hashMigrationDone is closed with it, once (HashMigrationDone, #1645).
	hashMigrationDone     chan struct{}
	hashMigrationSignaled atomic.Bool

	// Chunked startup load state (#1009). LoadChunked closes
	// firstChunkReady after the first chunk is merged so the HTTP
	// listener can bind. loadComplete flips true after all chunks have
	// been processed; loadProgressRows is updated per-chunk so
	// loadStatusMiddleware can emit progress.
	chunkInitOnce      sync.Once
	firstChunkReady    chan struct{}
	firstChunkSignaled atomic.Bool
	// startupLoadDone is closed once RunStartupLoad returns, on every
	// path: hot window AND background fill have terminated, successfully
	// or not (#116). Separate from backgroundLoadDone, which also means
	// "coverage reached" for health reporting. See StartupLoadDone.
	startupLoadDone     chan struct{}
	startupLoadSignaled atomic.Bool
	loadComplete        atomic.Bool
	loadProgressRows    atomic.Int64
	chunkCBMu           sync.Mutex
	chunkCallbacks      []func(rowsThisChunk, totalRows int)

	// Eviction config and stats
	retentionHours  float64        // 0 = unlimited
	maxMemoryMB     int            // 0 = unlimited (packet store memory budget)
	evicted         int64          // total packets evicted
	trackedBytes    int64          // running total of estimated packet store memory
	memoryEstimator func() float64 // injectable for tests; nil = use runtime.ReadMemStats (stats only)

	// Per-store ReadMemStats cache (5s TTL). Fields (not package-level vars) so
	// that test helpers constructing &PacketStore{...} directly get independent
	// cache state, avoiding order-dependent test failures.
	estMemMu  sync.Mutex
	estMemVal float64
	estMemAt  time.Time

	// Short-lived cache for the observations aggregate in GetStoreStats (30s TTL).
	// Avoids a per-/api/stats full-table scan; values accurate to ~30s which is
	// sufficient for dashboard display.
	statsCacheMu   sync.Mutex
	statsCacheTime time.Time
	statsLastHour  int
	statsLast24h   int
	// Concurrent cache misses share one observations scan (upstream #1963);
	// see loadObsCounts.
	statsSF singleflight.Group
	// Test-only hook called with "obs-miss", "obs-scan" and "obs-write" as a
	// cache miss moves through loadObsCounts. Nil in production.
	statsHook func(stage string)
	// Concurrent subpathCache misses for one key share one count (#413);
	// see shareSubpathCount.
	subpathSF singleflight.Group
	// Test-only hook called with "miss" and "count" as a subpathCache miss
	// moves through shareSubpathCount. Nil in production.
	subpathHook func(stage string)
	// relayAirtimeSF shares one Relay Airtime Share computation among the
	// readers who miss on its cache key (#2120).
	relayAirtimeSF singleflight.Group

	// Test-only hook fired at the very start of loadBackgroundChunks
	// (after the #1809 invariant check). Nil in production. Used by
	// ordering tests to capture the bg-loader entry timestamp/signal
	// without polling. See runstartup_load_test.go.
	bgLoaderEntryHook func()
	// loadChunkScannedHook, if non-nil, runs in loadChunk after the chunk is
	// scanned into local maps and before it is merged into the store.
	// Test-only (#89 route_mask refresh race).
	loadChunkScannedHook func()
	// retainedHistoryCountedHook, if non-nil, runs in verifyRetainedHistory
	// between the SQL count and the in-memory count, without s.mu.
	// Test-only (#509 edge-moved retry).
	retainedHistoryCountedHook func()
	// loadScannedRowHook, if non-nil, runs once in Load / LoadChunked right
	// after the first transmission row is read, then is cleared. It runs
	// while s.mu is held, so it must not call anything that takes s.mu
	// (e.g. RefreshRouteMaskChanges). Test-only (#89 route_mask_changes
	// watermark placement).
	loadScannedRowHook func()

	// #1023 hidden identities' packets (hidden_identity_packets.go). The
	// snapshot is swapped atomically. hiddenCoverGen, guarded by mu, counts
	// the transmissions bulk loads published, so a snapshot knows what it
	// was not built over. hiddenBuildMu serialises rebuilds and refreshes
	// and guards hiddenEpoch and hiddenKeyEpoch; it is taken before mu,
	// never under it.
	hiddenSnap     atomic.Pointer[hiddenIdentitySnapshot]
	hiddenCoverGen uint64
	hiddenBuildMu  sync.Mutex
	hiddenEpoch    uint64
	hiddenKeyEpoch uint64
	hiddenNow      func() time.Time // test seam; nil = time.Now
	hiddenRebuilds atomic.Int64
	// ingestAfterQueryHook, if non-nil, runs in IngestNewFromDB and
	// IngestNewObservations right after the SQL query succeeded and before
	// its rows are scanned. Test-only: flips an optional-column schema flag
	// between query construction and Scan (#158 follow-up).
	ingestAfterQueryHook func()
	// ingestAfterColsHook, if non-nil, runs in the same two functions right
	// after the ingestCols snapshot and before the query is built. Test-only:
	// flips a flag so a query built from a fresh flag read instead of the
	// snapshot is caught too.
	ingestAfterColsHook func()

	// #1780: each kommune's busiest holder after the last DAGI pass, by
	// kommune code (at most one each), so the next pass keeps it until
	// another repeater is clearly ahead (node_badges.go). Seeded by the
	// first pass that started after the startup load; stepped by the
	// scheduled passes after it, never by a forced one.
	dagiHoldMu     sync.Mutex
	dagiHolders    map[string]kommuneHold
	dagiHoldSeeded bool
	// dagiPassReadHook, when set, runs in computeDagiAreaStatsPass after
	// the pass read the store and before it steps the holders. Test-only
	// (#1855): it ends the startup load in the middle of a pass.
	dagiPassReadHook func()
	// storeGraphReadHook, when set, runs in buildStoreGraph after the graph
	// was built from the store. Test-only (#1863): it ends the startup load
	// in the middle of a build.
	storeGraphReadHook func()
	// #1780: whether RunStartupLoad began (startupLoaded), and the last
	// bridge score map whose pass started after the startup load, over a
	// graph that is not partial (#1855: built from all of the load). The
	// Main hub badge reads only that one.
	startupLoadStarted atomic.Bool
	bridgeScoreFull    atomic.Pointer[map[string]float64]
	// #1966: an invalid analytics.airtimeGroups value is logged once.
	airtimeGroupsWarnOnce sync.Once
}

// Precomputed distance records for fast analytics aggregation.
type distHopRecord struct {
	FromName   string
	FromPk     string
	ToName     string
	ToPk       string
	Dist       float64
	Type       string // "R↔R", "C↔R", "C↔C"
	SNR        *float64
	Hash       string
	Timestamp  string
	HourBucket string
	tx         *StoreTx
}

// dedupeHopsByPair groups hops by unordered node-pair, keeps the max-distance
// record per pair, and computes obsCount / bestSnr / medianSnr.  limit caps the
// number of returned entries (sorted by distance descending).
func dedupeHopsByPair(hops []distHopRecord, limit int) []map[string]interface{} {
	type pairAgg struct {
		best     *distHopRecord
		obsCount int
		maxSNR   *float64
		snrs     []float64
	}
	pairMap := make(map[string]*pairAgg)
	for i := range hops {
		h := &hops[i]
		pk1, pk2 := h.FromPk, h.ToPk
		if pk1 > pk2 {
			pk1, pk2 = pk2, pk1
		}
		key := pk1 + "|" + pk2
		agg, ok := pairMap[key]
		if !ok {
			agg = &pairAgg{}
			pairMap[key] = agg
		}
		agg.obsCount++
		if h.SNR != nil {
			agg.snrs = append(agg.snrs, *h.SNR)
			if agg.maxSNR == nil || *h.SNR > *agg.maxSNR {
				v := *h.SNR
				agg.maxSNR = &v
			}
		}
		if agg.best == nil || h.Dist > agg.best.Dist {
			agg.best = h
		}
	}
	type pairEntry struct {
		key string
		agg *pairAgg
	}
	pairs := make([]pairEntry, 0, len(pairMap))
	for k, v := range pairMap {
		pairs = append(pairs, pairEntry{k, v})
	}
	// #256: pairMap iteration order is random; break distance ties on the
	// pair key so the order (and which tied pairs make the limit) is stable.
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].agg.best.Dist != pairs[j].agg.best.Dist {
			return pairs[i].agg.best.Dist > pairs[j].agg.best.Dist
		}
		return pairs[i].key < pairs[j].key
	})
	result := make([]map[string]interface{}, 0, min(limit, len(pairs)))
	for i, pe := range pairs {
		if i >= limit {
			break
		}
		h := pe.agg.best
		var medianSNR *float64
		if len(pe.agg.snrs) > 0 {
			sorted := make([]float64, len(pe.agg.snrs))
			copy(sorted, pe.agg.snrs)
			sort.Float64s(sorted)
			mid := len(sorted) / 2
			if len(sorted)%2 == 0 {
				v := (sorted[mid-1] + sorted[mid]) / 2
				medianSNR = &v
			} else {
				v := sorted[mid]
				medianSNR = &v
			}
		}
		result = append(result, map[string]interface{}{
			"fromName": h.FromName, "fromPk": h.FromPk,
			"toName": h.ToName, "toPk": h.ToPk,
			"dist": h.Dist, "type": h.Type,
			"bestSnr": floatPtrOrNil(pe.agg.maxSNR), "medianSnr": floatPtrOrNil(medianSNR),
			"obsCount": pe.agg.obsCount,
			"hash":     h.Hash, "timestamp": h.Timestamp,
		})
	}
	return result
}

type distPathRecord struct {
	Hash      string
	TotalDist float64
	HopCount  int
	Timestamp string
	Hops      []distHopDetail
	tx        *StoreTx
}

type distHopDetail struct {
	FromName string
	FromPk   string
	ToName   string
	ToPk     string
	Dist     float64
}

type cachedResult struct {
	data      map[string]interface{}
	expiresAt time.Time
}

// cacheTTLSec extracts a duration from the cacheTTL config map.
// Values may be float64 (from JSON) or int. Returns false if key is missing or non-positive.
func cacheTTLSec(m map[string]interface{}, key string) (time.Duration, bool) {
	v, ok := m[key]
	if !ok {
		return 0, false
	}
	var sec float64
	switch n := v.(type) {
	case float64:
		sec = n
	case int:
		sec = float64(n)
	case int64:
		sec = float64(n)
	default:
		return 0, false
	}
	if sec <= 0 {
		return 0, false
	}
	return time.Duration(sec * float64(time.Second)), true
}

// NewPacketStore creates a new empty packet store backed by db.
// cacheTTLs is the optional cacheTTL map from config.json; keys are strings, values are seconds.
func NewPacketStore(db *DB, cfg *PacketStoreConfig, cacheTTLs ...map[string]interface{}) *PacketStore {
	ps := &PacketStore{
		db:            db,
		prop:          newPropagationIndex(),
		packets:       make([]*StoreTx, 0, 65536),
		byHash:        make(map[string]*StoreTx, 65536),
		byTxID:        make(map[int]*StoreTx, 65536),
		byObsID:       make(map[int]*StoreObs, 65536),
		byObserver:    make(map[string][]*StoreObs),
		obsStrPool:    newObsStringPool(),
		exitHint:      newTrafficCounter(nil),
		byNode:        make(map[string][]*StoreTx),
		byPathHop:     make(map[string][]*StoreTx),
		nodeTxIDs:     newNodeTxIndex(),
		byPayloadType: make(map[int][]*StoreTx),
		rfCache:       make(map[string]*cachedResult),
		topoCache:     make(map[string]*cachedResult),
		bulkHealth:    newBulkHealthCache(nil),
		hashCache:     make(map[string]*cachedResult),

		collisionCache: make(map[string]*cachedResult),
		chanCache:      make(map[string]*cachedResult),
		distCache:      make(map[string]*cachedResult),
		subpathCache:   make(map[string]*cachedResult),
		// #1239: 60 seconds by default. rfCacheTTL is the shared TTL for
		// the RF, topology, distance, hash-sizes, subpath, and channel
		// analytics caches. Distance analytics IS viewed live during
		// active analysis sessions (operators won't tolerate a 5-min
		// lag), so the bump from 15s → 60s smooths the most-frequent
		// cold-miss churn during heavy ingest without freezing data.
		// Override via cacheTTL.analyticsRF in config.json (also
		// propagates to distance / topology / hash-sizes / etc.).
		rfCacheTTL:           60 * time.Second,
		collisionCacheTTL:    3600 * time.Second,
		invCooldown:          300 * time.Second,
		advertPubkeys:        make(map[string]int),
		pathHopResolved:      make(map[*StoreTx][]uint64),
		fallbackByNode:       make(map[*StoreTx][]string),
		clockSkew:            NewClockSkewEngine(),
		loadStartObsID:       -1,
		useResolvedPathIndex: true,
		areaNodeCache:        make(map[string]map[string]bool),
		areaNodeCacheTimes:   make(map[string]time.Time),
	}
	ps.initResolvedPathIndex()
	if cfg != nil {
		ps.retentionHours = cfg.RetentionHours
		ps.maxMemoryMB = cfg.MaxMemoryMB
		ps.maxResolvedPubkeyIndexEntries = cfg.MaxResolvedPubkeyIndexEntries
		if cfg.HotStartupHours > 0 {
			h := cfg.HotStartupHours
			if ps.retentionHours > 0 && h > ps.retentionHours {
				log.Printf("[store] warning: hotStartupHours (%g) > retentionHours (%g) — clamping", h, ps.retentionHours)
				h = ps.retentionHours
			}
			ps.hotStartupHours = h
		}
	}
	// Wire cacheTTL config values to server-side cache durations.
	if len(cacheTTLs) > 0 && cacheTTLs[0] != nil {
		ct := cacheTTLs[0]
		if v, ok := cacheTTLSec(ct, "analyticsHashSizes"); ok {
			ps.collisionCacheTTL = v
		}
		if v, ok := cacheTTLSec(ct, "analyticsRF"); ok {
			ps.rfCacheTTL = v
		}
		if v, ok := cacheTTLSec(ct, "invalidationDebounce"); ok {
			ps.invCooldown = v
		}
	}
	return ps
}

// Load reads transmissions + observations from SQLite into memory.
// When maxMemoryMB > 0, loads only the newest N transmissions that fit
// within the memory budget, avoiding OOM on large databases.
func (s *PacketStore) Load() error {
	if err := s.capturePollCursors(); err != nil {
		return err
	}
	// #89: the change-log watermark is read before any row is loaded, and
	// before s.mu (a refresh takes routeMaskChangesMu, then s.mu).
	s.initRouteMaskChangeCursor()
	defer s.routeMaskLoadSettled.Store(true)
	// #1023: the hidden-identity set over what was loaded, once the load
	// has released s.mu (Load publishes nothing before that).
	defer s.rebuildHiddenIdentities()
	s.refreshPropInactive()
	s.mu.Lock()
	defer s.mu.Unlock()

	// Startup-ordering invariant (PR #1643 R1 munger #2). Graph-load-
	// before-packet-load is the entire premise of the relay-history
	// cold-load fix: without an in-memory neighbor graph, the path_json
	// fallback below cannot disambiguate relay hops, so relay-node
	// analytics history silently collapses on every restart. main.go
	// loads neighbor_edges → s.graph BEFORE invoking Load/LoadChunked;
	// fast-fail here so a future refactor that swaps that ordering trips
	// the panic at startup instead of regressing the bug silently.
	if neighborEdgesTableExists(s.db.conn) && s.graph.Load() == nil {
		panic("packet store Load(): neighbor_edges table has rows but s.graph is nil — graph must be loaded before packet load (see main.go #1643 invariant)")
	}

	t0 := time.Now()

	// Count the eligible window below, before applying the memory cap.
	// A configured budget is not proof that any retained rows were omitted.
	totalInDB := -1

	// Calculate max packets to load based on memory budget.
	var maxPackets int64
	if s.maxMemoryMB > 0 {
		// Use a typical packet with ~10 observations as the estimate.
		avgBytes := int64(1000) // conservative floor
		if sample := estimateStoreTxBytesTypical(10); sample > avgBytes {
			avgBytes = sample
		}
		maxPackets = (int64(s.maxMemoryMB) * 1048576) / avgBytes
		if maxPackets < 1000 {
			maxPackets = 1000 // minimum 1000 packets
		}
	}
	// maxPackets == 0 means unlimited

	var loadSQL string
	rpCol := ""
	if s.db.hasResolvedPath() {
		rpCol = ",\n\t\t\t\to.resolved_path"
	}
	obsRawHexCol := ""
	if s.db.hasObsRawHex() {
		obsRawHexCol = ", o.raw_hex"
	}
	// #1751: scope_name is on the transmission row; append as the last
	// selected column so the observation fan-out doesn't affect its position.
	scopeNameCol := ""
	if s.db.hasScopeName() {
		scopeNameCol = ", t.scope_name"
	}
	// #89: route_mask follows scope_name as the last optional column.
	routeMaskCol := ""
	if s.db.hasRouteMask() {
		routeMaskCol = ", t.route_mask"
	}

	// Build WHERE conditions: retention cutoff (mirrors Evict logic) + optional memory-cap limit.
	// When hotStartupHours > 0, use it as the initial cutoff (smaller window = fast startup).
	//
	// PR #1187 r2 #7: compute the hot cutoff ONCE here and reuse the same
	// string for both the SQL filter below AND for s.oldestLoaded later.
	// Two separate time.Now().UTC() calls produced microsecond skew at chunk
	// borders, so the SQL window and oldestLoaded could disagree.
	var loadConditions []string
	hotCutoffHours := s.retentionHours
	if s.hotStartupHours > 0 {
		hotCutoffHours = s.hotStartupHours
	}
	var hotCutoffStr string
	if hotCutoffHours > 0 {
		hotCutoffT := time.Now().UTC().Add(-time.Duration(hotCutoffHours * float64(time.Hour)))
		hotCutoffStr = hotCutoffT.Format(time.RFC3339)
		// #1690: window on the denormalized last_seen so long-lived hashes
		// with recent traffic load on cold start. See chunked_load.go for
		// the full rationale + test-fixture fallback.
		if s.db.hasLastSeen() {
			loadConditions = append(loadConditions, fmt.Sprintf("t.last_seen >= %d", hotCutoffT.Unix()))
		} else {
			loadConditions = append(loadConditions, fmt.Sprintf("t.first_seen >= '%s'", hotCutoffStr))
		}
	}
	countSQL := "SELECT COUNT(*) FROM transmissions t"
	if len(loadConditions) > 0 {
		countSQL += " WHERE " + strings.Join(loadConditions, " AND ")
	}
	if err := s.db.conn.QueryRow(countSQL).Scan(&totalInDB); err != nil {
		totalInDB = -1
	}
	if maxPackets > 0 {
		if s.db.hasLastSeen() {
			loadConditions = append(loadConditions, fmt.Sprintf(
				"t.id IN (SELECT id FROM transmissions ORDER BY last_seen DESC LIMIT %d)", maxPackets))
		} else {
			loadConditions = append(loadConditions, fmt.Sprintf(
				"t.id IN (SELECT id FROM transmissions ORDER BY first_seen DESC LIMIT %d)", maxPackets))
		}
	}
	filterClause := ""
	if len(loadConditions) > 0 {
		filterClause = "\n\t\t\tWHERE " + strings.Join(loadConditions, "\n\t\t\t  AND ")
	}
	s.beginNodeAnalyticsLoadLocked(hotCutoffStr)

	if s.db.isV3() {
		loadSQL = `SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type,
				t.payload_type, t.payload_version, t.decoded_json,
				o.id, obs.id, obs.name, COALESCE(obs.iata, ''), o.direction,
				o.snr, o.rssi, o.score, o.path_json, strftime('%Y-%m-%dT%H:%M:%fZ', o.timestamp, 'unixepoch')` + obsRawHexCol + rpCol + scopeNameCol + routeMaskCol + `
			FROM transmissions t
			LEFT JOIN observations o ON o.transmission_id = t.id
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx` + filterClause + `
			ORDER BY t.first_seen ASC, o.timestamp DESC`
	} else {
		loadSQL = `SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type,
				t.payload_type, t.payload_version, t.decoded_json,
				o.id, o.observer_id, o.observer_name, COALESCE(obs.iata, ''), o.direction,
				o.snr, o.rssi, o.score, o.path_json, o.timestamp` + obsRawHexCol + rpCol + scopeNameCol + routeMaskCol + `
			FROM transmissions t
			LEFT JOIN observations o ON o.transmission_id = t.id
			LEFT JOIN observers obs ON obs.id = o.observer_id` + filterClause + `
			ORDER BY t.first_seen ASC, o.timestamp DESC`
	}

	// Relay-hop inputs. The ingestor persists observations.resolved_path
	// (#1547) with its conservative resolver (#1560), so a persisted value
	// feeds indexResolvedPathHops. It is NULL when the ingestor could not
	// resolve the path (a large share of observations, see #184); then we
	// re-resolve relay hops from path_json using the prefix map, into
	// byNode only (indexObservationRelayHops). PR #1643 R1 munger #1: cold
	// load resolves ONLY when the prefix is unique (no affinity tiebreak
	// against ≤168h-old observations,
	// which would silently mis-attribute hops). Fetched BEFORE opening
	// the rows cursor below: getCachedNodesAndPM issues its own DB query,
	// which would deadlock against the still-open cursor on a single-
	// connection SQLite pool. Load holds s.mu.Lock(), so calling
	// getCachedNodesAndPM directly is safe.
	_, relayPM := s.getCachedNodesAndPM()
	var coldLoadAmbiguousHopsSkipped int

	rows, err := s.db.conn.Query(loadSQL)
	if err != nil {
		return err
	}
	defer rows.Close()

	hopsSeen := make(map[string]bool) // reused across observations; cleared per use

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
			log.Printf("[store] scan error: %v", err)
			s.analyticsHistory.failed = true
			continue
		}
		if s.loadScannedRowHook != nil {
			hook := s.loadScannedRowHook
			s.loadScannedRowHook = nil
			hook()
		}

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
			s.hiddenCoverGen++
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
			// and direction, so the observations share them instead of
			// holding the row scan's own copy each. Interned before the
			// dedup check so byObserver and the index keys below are the
			// canonical copies too.
			om := s.obsStrPool.internObs(nullStrVal(observerID), nullStrVal(observerName),
				nullStrVal(observerIATA), nullStrVal(direction))
			obsIDStr := om.observerID
			obsPJ := nullStrVal(pathJSON)

			// Dedup: skip if same observer + same path already loaded
			dup, knownObserver := tx.lookupObservation(obsIDStr, obsPJ)
			if dup {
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
				Timestamp:      normalizeTimestamp(nullStrVal(obsTimestamp)),
				wireRoute:      wireRouteFromRawHex(obsRawHex.String),
				advertEv:       advertEvidenceFromRawHex(obsRawHex.String),
			}

			// Decode-window: feed the relay-hop indexes, don't store on struct.
			s.indexObservationRelayHops(tx, decodePersistedRelayPath(nullStrVal(resolvedPathStr)), obsPJ, obsIDStr, relayPM, hopsSeen, &coldLoadAmbiguousHopsSkipped)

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

	if rows.Err() != nil {
		s.analyticsHistory.failed = true
	}
	// Post-load: pick best observation (longest path) for each transmission,
	// then re-index so relay hops from resolved_path land in byNode.
	// indexByNode was called earlier (on StoreTx creation) before observations
	// were appended, so tx.ResolvedPath was nil at that point — call it again
	// now that pickBestObservation has propagated the best path.
	for _, tx := range s.packets {
		pickBestObservation(tx)
		s.trackedBytes += rechargeTx(tx)
		s.indexByNode(tx)
	}
	// #1111 M1: classify every loaded transmission, oldest first.
	if nodes, pm := s.cachedNodesAndPM(); s.prop != nil {
		s.propIngestTxsLocked(pm.propNodes(nodes), s.packets)
	}

	// Build path-hop index for O(1) node path lookups
	// — DEFERRED to a background goroutine (#1008).
	// s.buildPathHopIndex()

	// Precompute distance analytics (hop distances, path totals)
	// — DEFERRED to first /api/analytics/distance request (#1011).
	// At scale (2K+ nodes) this is O(n²) per-pair work that most
	// operators never trigger. See lazy build via
	// TriggerDistanceIndexBuild + handleAnalyticsDistance 202 path.
	// s.buildDistanceIndex()

	// Track oldest loaded timestamp for future SQL fallback queries.
	// When hotStartupHours > 0 use the SAME cutoff string that was used in
	// the load SQL (PR #1187 r2 #7) — recomputing time.Now().UTC() here
	// produced microsecond skew vs. the SQL filter at chunk boundaries.
	if s.hotStartupHours > 0 {
		s.oldestLoaded = hotCutoffStr
	} else if len(s.packets) > 0 {
		s.oldestLoaded = s.packets[0].FirstSeen
	}

	s.analyticsHistory.failed = s.analyticsHistory.failed || totalInDB < 0
	s.finishNodeAnalyticsLoadLocked(s.analyticsHistory.loadCutoff, maxPackets > 0 && totalInDB > len(s.packets), s.hotStartupHours > 0)
	s.loaded = true
	elapsed := time.Since(t0)
	if maxPackets > 0 && totalInDB > len(s.packets) {
		log.Printf("[store] Loaded %d/%d transmissions (%d observations) in %v — bounded by %dMB budget (tracked ~%.0fMB, heap ~%.0fMB)",
			len(s.packets), totalInDB, s.totalObs, elapsed, s.maxMemoryMB, s.trackedMemoryMB(), s.estimatedMemoryMB())
	} else {
		log.Printf("[store] Loaded %d transmissions (%d observations) in %v (tracked ~%.0fMB, heap ~%.0fMB)",
			len(s.packets), s.totalObs, elapsed, s.trackedMemoryMB(), s.estimatedMemoryMB())
	}
	s.loadMultibyteCapFromDB()
	if coldLoadAmbiguousHopsSkipped > 0 {
		log.Printf("[store] cold load: skipped %d ambiguous-prefix relay hops (unique_prefix gate, PR #1643 R1)",
			coldLoadAmbiguousHopsSkipped)
	}
	// Kick off the background path-hop index build (#1008). The
	// goroutine acquires s.mu.Lock() and so will block until Load's
	// deferred Unlock fires when this function returns. Readers check
	// PathHopIndexReady() until the build finishes.
	s.startBackgroundIndexBuilds()
	return nil
}

// loadChunk queries a [from, to) time window from SQLite without holding the
// write lock, builds local data structures, then merges them into the store
// under s.mu.Lock(). It is the building block for the background loader.
//
// Chunks are windowed on last_seen, so a chunk is older than the store by
// last_seen but can overlap it by first_seen. localPackets are merged into
// s.packets by first_seen (mergeByFirstSeen, #114).
//
// byPayloadType is updated here incrementally. byPathHop and distHops are
// NOT updated here — the caller (loadBackgroundChunks) rebuilds
// those once after all chunks are merged.

// accumulateDedup appends pks to byTx[txID], deduplicating per-tx via the
// parallel seenByTx set. Used by loadChunk to build the per-tx relay-hop
// pubkey unions outside the merge critical section.
func accumulateDedup(byTx map[int][]string, seenByTx map[int]map[string]bool, txID int, pks []string) {
	if len(pks) == 0 {
		return
	}
	seen := seenByTx[txID]
	if seen == nil {
		seen = make(map[string]bool, len(pks))
		seenByTx[txID] = seen
	}
	for _, pk := range pks {
		if seen[pk] {
			continue
		}
		seen[pk] = true
		byTx[txID] = append(byTx[txID], pk)
	}
}

func (s *PacketStore) loadChunk(from, to time.Time) error {
	fromStr := from.UTC().Format(time.RFC3339)
	toStr := to.UTC().Format(time.RFC3339)

	// #1690: window on the denormalized last_seen (effective recency)
	// rather than first_seen. See chunked_load.go for the full rationale.
	// Test/legacy DBs without the column fall back to first_seen.
	if s.db.hasLastSeen() {
		return s.loadChunkWhere("t.last_seen >= ? AND t.last_seen < ?",
			[]interface{}{from.UTC().Unix(), to.UTC().Unix()}, "["+fromStr+", "+toStr+")")
	}
	return s.loadChunkWhere("t.first_seen >= ? AND t.first_seen < ?",
		[]interface{}{fromStr, toStr}, "["+fromStr+", "+toStr+")")
}

// loadChunkWhere is loadChunk for any transmissions filter: it loads the
// transmissions matching where (with qArgs) and merges them as loadChunk
// does. label names the chunk in the log. A transmission the store already
// holds (the poller can take a row the fill has yet to read, #2050) is not
// merged again: the chunk's copy only adds the observations the store lacks.
func (s *PacketStore) loadChunkWhere(where string, qArgs []interface{}, label string) error {
	filterClause := "\n\t\t\tWHERE " + where

	// Build the same SQL as Load() but with the caller's filter.
	rpCol := ""
	if s.db.hasResolvedPath() {
		rpCol = ",\n\t\t\t\to.resolved_path"
	}
	obsRawHexCol := ""
	if s.db.hasObsRawHex() {
		obsRawHexCol = ", o.raw_hex"
	}
	// #1751: scope_name is on the transmission row; append as the last column.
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
			FROM transmissions t
			LEFT JOIN observations o ON o.transmission_id = t.id
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx` + filterClause + `
			ORDER BY t.first_seen ASC, o.timestamp DESC`
	} else {
		chunkSQL = `SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type,
				t.payload_type, t.payload_version, t.decoded_json,
				o.id, o.observer_id, o.observer_name, COALESCE(obs.iata, ''), o.direction,
				o.snr, o.rssi, o.score, o.path_json, o.timestamp` + obsRawHexCol + rpCol + scopeNameCol + routeMaskCol + `
			FROM transmissions t
			LEFT JOIN observations o ON o.transmission_id = t.id
			LEFT JOIN observers obs ON obs.id = o.observer_id` + filterClause + `
			ORDER BY t.first_seen ASC, o.timestamp DESC`
	}

	// Relay-hop inputs. A persisted observations.resolved_path (#1547,
	// conservative resolver #1560) feeds indexResolvedPathHops; where it is
	// NULL (the ingestor could not resolve the path, a large share of
	// observations, see #184) this background-loaded older window
	// re-resolves relay hops from the persisted path_json using the prefix
	// map, into byNode only (indexObservationRelayHops). PR #1643 R1
	// munger #1: cold load resolves ONLY when the prefix is unique
	// (affinity-tier resolution against ≤168h-old observations would
	// silently mis-attribute hops). Fetched BEFORE opening the rows
	// cursor below: getCachedNodesAndPM issues its own DB query, which
	// would deadlock against the open cursor on a single-connection SQLite
	// pool.
	_, relayPM := s.getCachedNodesAndPM()
	var coldLoadAmbiguousHopsSkipped int

	s.refreshPropInactive()
	rows, err := s.db.conn.Query(chunkSQL, qArgs...)
	if err != nil {
		return err
	}
	defer rows.Close()

	// Local data structures — built without holding the lock.
	localByHash := make(map[string]*StoreTx)
	localPackets := make([]*StoreTx, 0)
	localByTxID := make(map[int]*StoreTx)
	localByObsID := make(map[int]*StoreObs)
	localByObserver := make(map[string][]*StoreObs)
	// Issue #1558: accumulate the union of resolved_path relay-hop
	// pubkeys per tx outside the lock. We unmarshal + dedupe here so the
	// merge critical section below only does map-append work, mirroring
	// the rest of loadChunk's "build local, merge under lock" shape.
	localResolvedPKsByTx := make(map[int][]string)
	localResolvedSeenByTx := make(map[int]map[string]bool)
	// Path_json fallback pubkeys (resolved_path NULL): indexed into byNode
	// ONLY at merge, kept separate from localResolvedPKsByTx because they must
	// NOT enter the resolved_path/path-hop indexes (see the per-row comment).
	localByNodePKsByTx := make(map[int][]string)
	localByNodeSeenByTx := make(map[int]map[string]bool)
	var localTotalObs int
	var localTrackedBytes int64
	var localMaxTxID int
	var localMaxObsID int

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
			log.Printf("[store] loadChunk scan error: %v", err)
			return fmt.Errorf("analytics history chunk scan: %w", err)
		}

		hashStr := nullStrVal(hash)
		tx := localByHash[hashStr]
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
			localByHash[hashStr] = tx
			// Queued only once it is in s.byTxID (merge section below);
			// a refresh in between would otherwise drop the id.
			tx.mergeRouteMask(routeMask)
			localPackets = append(localPackets, tx)
			localByTxID[txID] = tx
			if txID > localMaxTxID {
				localMaxTxID = txID
			}
			localTrackedBytes += rechargeTx(tx)
		}

		if obsID.Valid {
			oid := int(obsID.Int64)
			// #489: shared observer metadata, as in Load. The background
			// fill scans and builds its batch outside s.mu, so this never
			// waits for the pool under the store lock.
			om := s.obsStrPool.internObs(nullStrVal(observerID), nullStrVal(observerName),
				nullStrVal(observerIATA), nullStrVal(direction))
			obsIDStr := om.observerID
			obsPJ := nullStrVal(pathJSON)

			dup, knownObserver := tx.lookupObservation(obsIDStr, obsPJ)
			if dup {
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
				Timestamp:      normalizeTimestamp(nullStrVal(obsTimestamp)),
				wireRoute:      wireRouteFromRawHex(obsRawHex.String),
				advertEv:       advertEvidenceFromRawHex(obsRawHex.String),
			}

			tx.mergeObservedPathHashSize(obsPJ)
			localTrackedBytes += tx.addObservation(obs, knownObserver)
			tx.raiseLatestSeen(obs.Timestamp)

			localByObsID[oid] = obs
			if oid > localMaxObsID {
				localMaxObsID = oid
			}
			if obsIDStr != "" {
				localByObserver[obsIDStr] = append(localByObserver[obsIDStr], obs)
			}
			localTotalObs++
			localTrackedBytes += estimateStoreObsBytes(obs)

			// Issue #1558: collect resolved_path relay-hop pubkeys for
			// this observation. We unmarshal + dedupe OUTSIDE the merge
			// critical section so the lock-held work in the per-batch
			// merge below stays bounded. Without this, background-loaded
			// transmissions silently miss byNode entries for every relay
			// they were heard via — Load() does the equivalent inline.
			rpStr := nullStrVal(resolvedPathStr)
			if rpStr != "" {
				rp := unmarshalResolvedPath(rpStr)
				pks := extractResolvedPubkeys(rp)
				accumulateDedup(localResolvedPKsByTx, localResolvedSeenByTx, txID, pks)
			} else if relayPM != nil && obsPJ != "" && obsPJ != "[]" {
				// resolved_path not persisted — reconstruct relay hops from
				// path_json so the older retention window keeps relay-node
				// history across a restart (mirrors the hot-window fix in
				// scanAndMergeChunk and the live ingest path). These go into a
				// SEPARATE accumulator indexed into byNode ONLY at merge — they
				// must not enter the resolved_path/path-hop indexes, which
				// handleNodePaths cross-checks against the NULL resolved_path
				// column (#1352).
				// PR #1643 R1 munger #1: unique_prefix-only gate.
				rp := resolvePathForObsColdLoad(obsPJ, obsIDStr, tx, relayPM, &coldLoadAmbiguousHopsSkipped)
				pks := extractResolvedPubkeys(rp)
				accumulateDedup(localByNodePKsByTx, localByNodeSeenByTx, txID, pks)
			}
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}

	// Evidence is reduced outside s.mu; publish only the scalar with the
	// final atomic chunk merge, not an extra full-store scan under a lock.
	var localObservedFrom time.Time
	// Pick best observation for each local packet before merging.
	for _, tx := range localPackets {
		for _, obs := range tx.Observations {
			localObservedFrom = earlierNodeAnalyticsEvidence(localObservedFrom, obs.Timestamp)
		}
		pickBestObservation(tx)
		localTrackedBytes += rechargeTx(tx)
	}

	if len(localPackets) == 0 {
		return nil
	}
	// The query orders by first_seen already; sorting the (one-window)
	// chunk here, outside the lock, makes the merge below rely on nothing
	// but this function.
	if !sort.SliceIsSorted(localPackets, func(i, j int) bool { return localPackets[i].FirstSeen < localPackets[j].FirstSeen }) {
		sort.SliceStable(localPackets, func(i, j int) bool { return localPackets[i].FirstSeen < localPackets[j].FirstSeen })
	}

	// PR #1187 r3 MUST-FIX 1: index↔slice consistency.
	//
	// The previous (r2 #6, commit 2ec762aa) merge order was:
	//   1) prepend s.packets in one critical section
	//   2) populate s.byHash/byTxID/byObsID/byObserver/byNode/byPayloadType
	//      in separate per-batch critical sections
	//   3) bump counters in a third section
	//
	// Any RLock-holding reader between steps observed packets present in
	// s.packets but missing from s.byHash → silent partial data loss in
	// GetPacketByHash and the QueryPackets hash/node fast-paths.
	//
	// We invert the order: build the indexes FIRST in bounded per-batch
	// critical sections, then under a SINGLE final critical section
	// prepend s.packets AND bump counters AND advance maxIDs. The
	// invariant "every tx in s.packets is in s.byHash/s.byTxID" holds at
	// every RLock instant — readers either see the old state, or an
	// intermediate state where indexes contain a superset of s.packets
	// (which is harmless: nothing in s.packets dangles), or the fully
	// merged new state.
	if s.loadChunkScannedHook != nil {
		s.loadChunkScannedHook()
	}
	const mergeBatchSize = 500
	// #2050: chunk transmissions the store already held when their batch
	// was merged, with what the scan counted for them. Nil while none.
	var dupTx map[*StoreTx]bool
	var dupObs int
	var dupBytes int64

	for batchStart := 0; batchStart < len(localPackets); batchStart += mergeBatchSize {
		batchEnd := batchStart + mergeBatchSize
		if batchEnd > len(localPackets) {
			batchEnd = len(localPackets)
		}
		batch := localPackets[batchStart:batchEnd]

		// Build the per-batch index views outside the lock so the
		// critical section below is O(batch), not O(total local).
		batchHashes := make(map[string]*StoreTx, len(batch))
		batchTxIDs := make(map[int]*StoreTx, len(batch))
		batchObsIDs := make(map[int]*StoreObs)
		batchByObserver := make(map[string][]*StoreObs)
		for _, tx := range batch {
			batchHashes[tx.Hash] = tx
			batchTxIDs[tx.ID] = tx
			for _, o := range tx.Observations {
				batchObsIDs[o.ID] = o
				if o.ObserverID != "" {
					batchByObserver[o.ObserverID] = append(batchByObserver[o.ObserverID], o)
				}
			}
		}

		s.mu.Lock()
		// Issue #1558: hopsSeen scratch map for indexResolvedPathHops →
		// addResolvedPubkeysToPathHopIndex. Allocated once per batch and
		// reused across txs (clear()d on each call inside the helper).
		hopsSeen := make(map[string]bool)
		// #2050: a transmission of this batch the store already holds is
		// left out of every index below; its observations go to the stored
		// copy at the end of the batch.
		var batchDup map[*StoreTx]*StoreTx // chunk copy → stored copy
		for _, tx := range batch {
			if live := s.byTxID[tx.ID]; live != nil && live != tx {
				if batchDup == nil {
					batchDup = make(map[*StoreTx]*StoreTx)
				}
				batchDup[tx] = live
			}
		}
		newObsIDs := make(map[int]bool, len(batchObsIDs))
		for k, o := range batchObsIDs {
			if s.byObsID[k] == nil && (batchDup == nil || batchDup[batchTxIDs[o.TransmissionID]] == nil) {
				newObsIDs[k] = true
			}
		}
		for k, v := range batchHashes {
			if s.byHash[k] == nil && batchDup[v] == nil {
				s.byHash[k] = v
			}
		}
		var propNew []*StoreTx // #1111 M1
		for k, v := range batchTxIDs {
			if s.byTxID[k] == nil && batchDup[v] == nil {
				s.byTxID[k] = v
				s.hiddenCoverGen++ // #1023: an older transmission the hidden set does not cover
				s.applyParkedRouteMask(v)
				s.queueUnknownRouteMask(v)
				propNew = append(propNew, v)
				// #1282: only a transmission new to the store is merged,
				// so its observations are fed here, never at the scan.
				for i := range v.Observations {
					s.exitHint.observe(v, i)
				}
			}
		}
		for k, v := range batchObsIDs {
			if newObsIDs[k] {
				s.byObsID[k] = v
			}
		}
		for observerID, obsList := range batchByObserver {
			for _, o := range obsList {
				if newObsIDs[o.ID] {
					s.addByObserver(observerID, o)
				}
			}
		}
		// #1111 M1: after byObserver, so the batch's observers are known keys.
		if len(propNew) > 0 {
			nodes, pm := s.cachedNodesAndPM()
			s.propIngestTxsLocked(pm.propNodes(nodes), propNew)
		}
		for _, tx := range batch {
			if batchDup[tx] != nil {
				continue
			}
			s.indexByNode(tx)
			if tx.PayloadType != nil {
				pt := *tx.PayloadType
				s.byPayloadType[pt] = append(s.byPayloadType[pt], tx)
			}
			s.trackAdvertPubkey(tx)
			// Issue #1558: mirror Load()'s 783-799 resolved-path branch.
			// Without this, background-loaded transmissions never enter
			// byNode under their relay-hop pubkeys → Home-page per-node
			// stats collapse after restart for relay-heavy nodes. The
			// pubkey union was pre-built outside the lock above.
			if pks := localResolvedPKsByTx[tx.ID]; len(pks) > 0 {
				s.indexResolvedPathHops(tx, pks, hopsSeen)
			}
			// path_json fallback (resolved_path NULL): byNode ONLY, so relay
			// nodes keep their analytics history across a restart without
			// polluting the resolved_path/path-hop indexes (#1352).
			for _, pk := range localByNodePKsByTx[tx.ID] {
				s.addFallbackRelay(tx, pk)
			}
		}
		if batchDup != nil {
			if dupTx == nil {
				dupTx = make(map[*StoreTx]bool)
			}
			var propMoved []propObsRef // #1111 M1
			for dup, live := range batchDup {
				dupTx[dup] = true
				dupObs += len(dup.Observations)
				dupBytes += loadedCopyCharge(dup)
				for _, o := range s.attachLoadedCopyLocked(live, dup, localResolvedPKsByTx[dup.ID], localByNodePKsByTx[dup.ID], hopsSeen) {
					propMoved = append(propMoved, propObsRef{live, o})
				}
			}
			if len(propMoved) > 0 && s.prop != nil {
				nodes, pm := s.cachedNodesAndPM()
				s.propIngestObsLocked(pm.propNodes(nodes), propMoved)
			}
		}
		s.mu.Unlock()
		runtime.Gosched()
	}
	if dupTx != nil {
		kept := make([]*StoreTx, 0, len(localPackets)-len(dupTx))
		for _, tx := range localPackets {
			if !dupTx[tx] {
				kept = append(kept, tx)
			}
		}
		log.Printf("[store] background chunk %s: %d transmissions already in memory (ingested during the load), merged once (#2050)", label, len(dupTx))
		localPackets = kept
		localTotalObs -= dupObs
		localTrackedBytes -= dupBytes
	}

	// Final atomic step: now that every tx in localPackets is fully
	// indexed, publish it into s.packets and bump counters in one short
	// critical section. After this point the new state is fully visible;
	// before it readers see the old slice (which is still fully indexed).
	s.mu.Lock()
	// Merge, not prepend: eviction walks s.packets from the head and stops
	// at the first in-window transmission, so it must stay ordered by
	// first_seen (#114). O(len(s.packets) + len(localPackets)), like the
	// copy the prepend made; no comparison sort under the lock.
	s.packets = mergeByFirstSeen(s.packets, localPackets)
	if !localObservedFrom.IsZero() && (s.analyticsHistory.observedFrom.IsZero() || localObservedFrom.Before(s.analyticsHistory.observedFrom)) {
		s.analyticsHistory.observedFrom = localObservedFrom
	}
	s.totalObs += localTotalObs
	s.trackedBytes += localTrackedBytes
	if localMaxTxID > s.maxTxID {
		s.maxTxID = localMaxTxID
	}
	if localMaxObsID > s.maxObsID {
		s.maxObsID = localMaxObsID
	}
	s.mu.Unlock()

	log.Printf("[store] background chunk %s merged: %d tx, %d obs", label, len(localPackets), localTotalObs)
	if coldLoadAmbiguousHopsSkipped > 0 {
		log.Printf("[store] background chunk: skipped %d ambiguous-prefix relay hops (unique_prefix gate, PR #1643 R1)",
			coldLoadAmbiguousHopsSkipped)
	}
	return nil
}

// mergeByFirstSeen merges two runs that are each ordered by FirstSeen ASC
// into a new slice ordered by FirstSeen ASC (#114). Existing entries older
// than the first incoming one are copied as a block (found by binary
// search), the overlap is merged linearly, and the rest is copied, so the
// work is O(len(existing) + len(incoming)) with O(log n + overlap)
// comparisons. On equal timestamps the incoming entry goes first, as the
// old prepend did. Neither input is modified.
func mergeByFirstSeen(existing, incoming []*StoreTx) []*StoreTx {
	return mergeSortedRuns(existing, incoming, func(a, b *StoreTx) bool { return a.FirstSeen < b.FirstSeen })
}

// insertByFirstSeen adds tx to list, ordered by FirstSeen ASC, and returns
// the list. The poller's rows are almost always newest: one comparison with
// the last entry, then an append. An older row (an ingestor clock behind)
// goes after every entry with a FirstSeen not after its own, found by
// binary search, and the tail moves up one slot: O(log n) comparisons and
// one memmove of the entries newer than tx. FirstSeen is compared as a
// string, as the load's sort and mergeByFirstSeen compare it, so an equal
// timestamp keeps arrival order and an empty one goes first.
func insertByFirstSeen(list []*StoreTx, tx *StoreTx) []*StoreTx {
	n := len(list)
	if n == 0 || list[n-1].FirstSeen <= tx.FirstSeen {
		return append(list, tx)
	}
	i := sort.Search(n, func(k int) bool { return list[k].FirstSeen > tx.FirstSeen })
	list = append(list, nil)
	copy(list[i+1:], list[i:n])
	list[i] = tx
	return list
}

// mergeSortedRuns is mergeByFirstSeen with the order as a parameter (tests
// count comparisons through it).
func mergeSortedRuns(existing, incoming []*StoreTx, less func(a, b *StoreTx) bool) []*StoreTx {
	out := make([]*StoreTx, 0, len(existing)+len(incoming))
	if len(incoming) == 0 {
		return append(out, existing...)
	}
	// existing[:i] is strictly older than every incoming entry.
	i := sort.Search(len(existing), func(k int) bool { return !less(existing[k], incoming[0]) })
	out = append(out, existing[:i]...)
	j := 0
	for i < len(existing) && j < len(incoming) {
		if less(existing[i], incoming[j]) {
			out = append(out, existing[i])
			i++
		} else {
			out = append(out, incoming[j])
			j++
		}
	}
	out = append(out, incoming[j:]...)
	return append(out, existing[i:]...)
}

// loadBackgroundChunks fills the remaining retentionHours window by loading
// daily chunks from oldestLoaded back to the retention cutoff. After all
// chunks are merged it rebuilds analytics indexes once. Chunk errors are
// handled by advancing past the failed window so the loop always terminates.
func (s *PacketStore) loadBackgroundChunks() {
	// #1809 invariant: oldestLoaded MUST be set before the bg loader
	// runs whenever the in-memory store has packets. The original bug
	// was a parallel spawn that read oldestLoaded="" and silently
	// bailed → coverage gate trips → backgroundLoadFailed=true. Encode
	// the precondition here so a future refactor that re-introduces
	// the race fails loudly instead of silently shipping the same
	// regression. Empty store + empty oldestLoaded is the legitimate
	// "empty DB" path and is allowed.
	s.mu.RLock()
	oldestAtEntry := s.oldestLoaded
	packetCountAtEntry := len(s.packets)
	s.mu.RUnlock()
	if oldestAtEntry == "" && packetCountAtEntry > 0 {
		// adv #6 (PR #1811): in prod, a panic dumps every goroutine
		// stack and exits non-zero with `goroutine X [running]:` noise.
		// log.Fatalf is the cleaner shutdown: single-line "FATAL"
		// log, os.Exit(1), no stack spew, supervisor-friendly. Tests
		// override invariantViolation to panic so they can recover()
		// and assert the invariant message without crashing the test
		// runner. The invariant itself (refuse to silently bail on
		// the #1809 race) is preserved regardless of the handler.
		invariantViolation(fmt.Sprintf("loadBackgroundChunks: oldestLoaded=\"\" with %d packets in store — LoadChunked must run to completion first (#1809)", packetCountAtEntry))
		return
	}

	// Test-only entry hook. Production stores leave bgLoaderEntryHook
	// nil and pay the nil-check cost only.
	if s.bgLoaderEntryHook != nil {
		s.bgLoaderEntryHook()
	}

	if s.retentionHours <= 0 {
		s.mu.Lock()
		s.analyticsHistory.loading = false
		s.mu.Unlock()
		s.publishRetainedHistory()
		s.backgroundLoadDone.Store(true)
		return
	}

	target := time.Now().UTC().Add(-time.Duration(s.retentionHours * float64(time.Hour)))
	// #1690: drop the `retentionHours - hotStartupHours <= 0` short-circuit.
	// Prod runs with both at 12h, which flipped backgroundLoadDone=true
	// immediately without ever walking the DB. We now always evaluate
	// coverage against actual rows in the retention window (see end of
	// function).
	retentionFloor := target.Unix()
	retentionFloorStr := target.Format(time.RFC3339)
	var totalInDB int64
	var countQuery string
	var countArg interface{}
	if s.db.hasLastSeen() {
		countQuery = `SELECT COUNT(*) FROM transmissions WHERE last_seen >= ?`
		countArg = retentionFloor
	} else {
		countQuery = `SELECT COUNT(*) FROM transmissions WHERE first_seen >= ?`
		countArg = retentionFloorStr
	}
	if err := s.db.conn.QueryRow(countQuery, countArg).Scan(&totalInDB); err != nil {
		totalInDB = -1
	}

	var chunksLoaded float64
	var chunkErrors int
	totalHoursGap := s.retentionHours - s.hotStartupHours
	if totalHoursGap < 0 {
		totalHoursGap = 0
	}
	totalChunks := math.Ceil(totalHoursGap / 24)
	if totalChunks < 1 {
		totalChunks = 1
	}

	for {
		s.mu.RLock()
		oldest := s.oldestLoaded
		s.mu.RUnlock()

		if oldest == "" {
			break
		}
		chunkEnd, err := time.Parse(time.RFC3339, oldest)
		if err != nil {
			log.Printf("[store] background loader: bad oldestLoaded %q: %v", oldest, err)
			break
		}
		if !chunkEnd.After(target) {
			break
		}

		chunkStart := chunkEnd.Add(-24 * time.Hour)
		if chunkStart.Before(target) {
			chunkStart = target
		}

		chunkStartStr := chunkStart.Format(time.RFC3339)
		if err := s.loadChunk(chunkStart, chunkEnd); err != nil {
			chunkErrors++
			log.Printf("[store] background chunk [%s, %s) error: %v — advancing past it",
				chunkStartStr, chunkEnd.Format(time.RFC3339), err)
		}
		// Always advance oldestLoaded to chunkStart so the loop terminates,
		// even when the chunk was empty (loadChunk skips the update when 0 packets).
		s.mu.Lock()
		if s.oldestLoaded > chunkStartStr || s.oldestLoaded == "" {
			s.oldestLoaded = chunkStartStr
		}
		s.mu.Unlock()

		chunksLoaded++
		if totalChunks > 0 {
			pct := int64(chunksLoaded / totalChunks * 100)
			if pct > 100 {
				pct = 100
			}
			s.backgroundLoadProgress.Store(pct)
		}

		// Yield between chunks so ingest goroutines can acquire s.mu.Lock()
		// without being starved. The chosen tradeoff is brief lock-holds per
		// chunk rather than a configurable sleep; background fill is
		// best-effort and queries fall back to SQL while it runs.
		runtime.Gosched()
	}
	s.loadReheardTransmissions(s.loadStartObsID)

	// Rebuild analytics indexes once after all chunks are merged.
	s.mu.Lock()
	s.buildPathHopIndex()
	// Distance index is now lazy (#1011) — built on first
	// /api/analytics/distance request, not at background-load
	// completion. Bumping the generation makes an index built from the
	// smaller dataset stale, so the next request rebuilds it, and a build
	// in flight that already read it builds once more (#149). Taking
	// distLazyMu here would be allowed (s.mu → distLazyMu; only the reverse
	// is forbidden, see the gate fields); the atomic generation just makes
	// it unnecessary.
	s.distDataGen.Add(1)
	s.mu.Unlock()
	// #1008 review m3: flip the ready flag after the synchronous
	// rebuild for symmetry with startBackgroundIndexBuilds. Safe
	// today because the chunk loader runs after Load() has already
	// kicked the goroutine that sets it to true; this is a
	// belt-and-suspenders against a future reorder where the chunk
	// loader could be the first writer.
	s.markIndexesReadySync()

	// #1690: compute actual coverage ratio and gate backgroundLoadDone
	// on it. The legacy code flipped done=true after walking the
	// chunk loop regardless of whether the in-memory store actually
	// reflected the on-disk DB; prod woke up at 0.3% loaded with
	// "complete". Threshold 0.90 mirrors the issue's acceptance
	// criterion.
	s.mu.RLock()
	loadedCount := int64(len(s.packets))
	s.mu.RUnlock()
	// #509: whether the retained history is complete is proven by
	// verifyRetainedHistory, not by this ratio. Rows that retention or
	// eviction removed while loading lower the ratio without being missing.
	verified := chunkErrors == 0 && totalInDB >= 0 && s.publishRetainedHistory()

	var ratio float64
	if totalInDB > 0 {
		ratio = float64(loadedCount) / float64(totalInDB)
	} else if totalInDB == 0 {
		// Empty DB: nothing to load, treat as complete.
		ratio = 1.0
	}
	s.bgErrMu.Lock()
	s.loadCoverageRatio = ratio
	if totalInDB > 0 && ratio < 0.90 {
		s.backgroundLoadFailed.Store(true)
		s.backgroundLoadErr = fmt.Sprintf("loaded %.1f%% of %d rows (%d in memory)",
			ratio*100, totalInDB, loadedCount)
	} else if chunkErrors > 0 {
		s.backgroundLoadFailed.Store(true)
		s.backgroundLoadErr = fmt.Sprintf("%d chunk error(s) during background load", chunkErrors)
	} else {
		s.backgroundLoadErr = ""
	}
	bgErr := s.backgroundLoadErr
	s.bgErrMu.Unlock()
	s.mu.Lock()
	s.analyticsHistory.failed = s.analyticsHistory.failed || chunkErrors > 0 || totalInDB < 0 || (totalInDB > 0 && !verified)
	s.finishNodeAnalyticsLoadLocked(target, false, false)
	s.mu.Unlock()

	// Only flip done=true when the store truly reflects the DB. Operators
	// (and the analytics warm-up gate, #1659) read this as "no more rows
	// to load" — making it lie was the cascading failure.
	if !s.backgroundLoadFailed.Load() {
		s.backgroundLoadDone.Store(true)
	}
	s.backgroundLoadProgress.Store(100)

	s.mu.RLock()
	totalPkts := len(s.packets)
	oldest := s.oldestLoaded
	s.mu.RUnlock()
	if bgErr != "" {
		log.Printf("[store] background load FAILED (%s): %d packets in memory, oldestLoaded=%s", bgErr, totalPkts, oldest)
	} else {
		log.Printf("[store] background load complete: %d/%d packets in memory (coverage=%.1f%%), oldestLoaded=%s",
			totalPkts, totalInDB, ratio*100, oldest)
	}
}

// pickBestObservation selects the observation with the longest path
// and sets it as the transmission's display observation. Among equally
// long paths the first received wins (outranksHeader), so the choice does not
// depend on the order of tx.Observations: live ingest appends in arrival
// order and the loads read newest first, and both must give one header
// (#1520).
func pickBestObservation(tx *StoreTx) {
	if len(tx.Observations) == 0 {
		setTxPath(tx, tx.PathJSON)
		return
	}
	best := bestObservation(tx.Observations)
	tx.ObserverID = best.ObserverID
	tx.ObserverName = best.ObserverName
	tx.ObserverIATA = best.ObserverIATA
	tx.SNR = best.SNR
	tx.RSSI = best.RSSI
	tx.Direction = best.Direction
	setTxPath(tx, best.PathJSON)
}

// bestObservation returns the observation that gives a transmission its
// header (outranksHeader), or nil when there is none. pickBestObservation
// and the resolved_path lookups (resolved_index.go) both choose with it, so a
// row's resolved_path belongs to the observation whose path it shows.
func bestObservation(observations []*StoreObs) *StoreObs {
	if len(observations) == 0 {
		return nil
	}
	best := observations[0]
	bestLen := pathLen(best.PathJSON)
	for _, obs := range observations[1:] {
		if l := pathLen(obs.PathJSON); outranksHeader(obs, l, best, bestLen) {
			best, bestLen = obs, l
		}
	}
	return best
}

// outranksHeader reports whether observation a, whose path has aLen hops,
// makes a better header than b with bLen: the longer path, and among equally
// long paths the first received, the lower observation id. Every
// observation in the store carries its database id, which the ingestor
// assigns as observations arrive, so live ingest, every load path and the
// browser's live row (#1516) agree. The observer's own timestamp is not used:
// a slow observer clock must not take the header. It is a total order, so
// the result does not depend on the order of the observations (#1520).
func outranksHeader(a *StoreObs, aLen int, b *StoreObs, bLen int) bool {
	return aLen > bLen || (aLen == bLen && heardFirst(a.ID, b.ID))
}

// heardFirst reports whether the observation with id a heard its packet
// before the one with id b: the lower observation id, which the ingestor
// assigns as observations arrive (#1520). It breaks a header tie
// (outranksHeader) and orders a packet's observations in an answer
// (heardOrder), so both follow one rule.
func heardFirst(aID, bID int) bool {
	return aID < bID
}

// heardOrder returns one packet's observations first heard first
// (heardFirst), whatever order the store holds them in: live ingest appends
// them as they arrive, a load reads them newest first (#1547). It never
// changes its argument, which the store shares between readers: a list
// already in order is returned as it is, any other is sorted in a copy of
// the pointers. The store holds one of the two runs pdqsort detects
// (ascending or descending), so it costs O(n) comparisons in practice and
// O(n log n) at worst.
func heardOrder(observations []*StoreObs) []*StoreObs {
	byHeard := func(a, b *StoreObs) int {
		switch {
		case heardFirst(a.ID, b.ID):
			return -1
		case heardFirst(b.ID, a.ID):
			return 1
		}
		return 0
	}
	if slices.IsSortedFunc(observations, byHeard) {
		return observations
	}
	sorted := slices.Clone(observations)
	slices.SortFunc(sorted, byHeard)
	return sorted
}

// setTxPath sets tx's path and its parsed hops. It runs where tx is written
// (s.mu held for writing, or tx not yet in the store), so readers, which call
// txGetParsedPath under s.mu.RLock, never see the path without its parse
// (#470; see txGetParsedPath for how a tx's first parse gets there).
func setTxPath(tx *StoreTx, pathJSON string) {
	if tx.pathParsed && tx.PathJSON == pathJSON {
		return
	}
	tx.PathJSON = pathJSON
	tx.parsedPath = parsePathJSON(pathJSON)
	tx.pathParsed = true
}

// rechargeTx re-estimates tx and returns the change since it was last
// charged, for the caller to add to trackedBytes (#113). A tx is first
// charged when it is created, before its observations are merged, so its
// path costs (byPathHop) are unknown then: call it again once
// pickBestObservation has set the path. Eviction subtracts what was charged
// (chargedBytes, see txChargedBytes) and never re-estimates, so the total
// stays exact however often the path changed in between.
//
// It reads and writes only tx, so it is safe on a tx that is not yet shared
// (loadChunk charges its local batch outside s.mu); otherwise call it with
// s.mu held.
func rechargeTx(tx *StoreTx) int64 {
	est := estimateStoreTxBytes(tx)
	if est > math.MaxUint32 { // far beyond any real tx; keeps the uint32 field honest
		est = math.MaxUint32
	}
	d := est - int64(tx.chargedBytes)
	tx.chargedBytes = uint32(est)
	return d
}

// resolvedRelayBytes is the memory a tx holds for n distinct resolved relay
// keys (#164): per key a byPathHop slot, a hash in pathHopResolved and the
// other per-key index entries indexResolvedPathHops adds, plus the
// pathHopResolved map entry once. It is a function of n alone, so the charge
// can be re-derived from len(s.pathHopResolved[tx]) at eviction.
func resolvedRelayBytes(n int) int64 {
	if n <= 0 {
		return 0
	}
	return perResolvedRecordBytes + int64(n)*perResolvedRelayBytes
}

// fallbackRelayBytes is the memory a tx holds for n relays the path_json
// fallback indexed it under (#202): per relay a byNode slot, a nodeTxIDs
// entry and the pubkey in the record, plus the fallbackByNode map entry once.
// Like resolvedRelayBytes it is a function of n alone, so eviction re-derives
// the charge from len(s.fallbackByNode[tx]).
func fallbackRelayBytes(n int) int64 {
	if n <= 0 {
		return 0
	}
	return perFallbackRecordBytes + int64(n)*perFallbackRelayBytes
}

// txChargedBytes is everything trackedBytes currently holds for tx, observations
// excluded (their dedup maps included, see obsIndexBytes). Must be called with
// s.mu held.
func (s *PacketStore) txChargedBytes(tx *StoreTx) int64 {
	return int64(tx.chargedBytes) + resolvedRelayBytes(len(s.pathHopResolved[tx])) + fallbackRelayBytes(len(s.fallbackByNode[tx])) + obsIndexBytes(tx)
}

// pathLen returns the number of hops in a JSON-encoded path array (0 for an
// empty or invalid input).
//
// It runs once per observation of every candidate transmission in
// /api/nodes/{pk}/paths and /hop_analytics (via fetchResolvedPathForTxBest),
// i.e. hundreds of thousands of times per request, so it must not allocate.
// The common shape — an array of plain ASCII strings such as ["aa","bb"] — is
// counted with a single byte scan. Anything outside that restricted grammar
// (escapes, non-ASCII or control bytes, nested values, numbers, null,
// trailing data, malformed input) falls back to pathLenSlow, which keeps the
// original json.Unmarshal semantics exactly.
func pathLen(pathJSON string) int {
	if n, ok := pathLenFast(pathJSON); ok {
		return n
	}
	return pathLenSlow(pathJSON)
}

// pathLenSlow is the reference implementation: parse the whole array and
// count it. Kept as the fallback for inputs pathLenFast does not recognise.
func pathLenSlow(pathJSON string) int {
	if pathJSON == "" {
		return 0
	}
	var hops []interface{}
	if json.Unmarshal([]byte(pathJSON), &hops) != nil {
		return 0
	}
	return len(hops)
}

func isJSONSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r'
}

// pathLenFast counts the elements of a JSON array of simple strings without
// allocating. ok is false when s is anything other than
//
//	ws* "[" ws* ( "]" | str ( ws* "," ws* str )* ws* "]" ) ws*
//
// where str is a double-quoted run of printable ASCII (0x20-0x7e) with no
// backslash. For every input it accepts, the count equals what
// json.Unmarshal into []interface{} would give.
func pathLenFast(s string) (n int, ok bool) {
	l := len(s)
	i := 0
	for i < l && isJSONSpace(s[i]) {
		i++
	}
	if i == l || s[i] != '[' {
		return 0, false
	}
	i++
	for i < l && isJSONSpace(s[i]) {
		i++
	}
	if i < l && s[i] == ']' {
		i++
		for i < l && isJSONSpace(s[i]) {
			i++
		}
		return 0, i == l
	}
	count := 0
	for {
		if i >= l || s[i] != '"' {
			return 0, false
		}
		i++
		for i < l && s[i] != '"' {
			if c := s[i]; c < 0x20 || c >= 0x7f || c == '\\' {
				return 0, false
			}
			i++
		}
		if i >= l {
			return 0, false
		}
		i++ // closing quote
		count++
		for i < l && isJSONSpace(s[i]) {
			i++
		}
		if i >= l {
			return 0, false
		}
		switch s[i] {
		case ',':
			i++
			for i < l && isJSONSpace(s[i]) {
				i++
			}
		case ']':
			i++
			for i < l && isJSONSpace(s[i]) {
				i++
			}
			return count, i == l
		default:
			return 0, false
		}
	}
}

// pathFirstHop returns path[0] (the entry-point repeater's hex prefix), or
// "" when pathJSON is empty/invalid/has no hops.
func pathFirstHop(pathJSON string) string {
	if pathJSON == "" {
		return ""
	}
	var hops []string
	if json.Unmarshal([]byte(pathJSON), &hops) != nil || len(hops) == 0 {
		return ""
	}
	return hops[0]
}

// indexResolvedPathHops indexes a transmission under every relay-hop pubkey
// extracted from an observation's resolved_path, and refreshes the dependent
// resolved-pubkey + path-hop indexes. This is the single point of truth for
// the "feed decode-window consumers for resolved-path pubkeys" contract that
// must hold across every code path that materializes a transmission into the
// in-memory store: initial Load (cmd/server/store.go ~783-799), background
// chunk loads (loadChunk, see issue #1558), MQTT ingest (~2293-2306), and
// late-arriving-observation ingest (~2630-2643). Duplicating these three
// calls inline let loadChunk silently drop the branch and collapse per-node
// Home-page stats after restart for relay-heavy nodes — see #1558.
//
// Caller contract:
//   - Must hold s.mu write lock (addToByNode / addToResolvedPubkeyIndex /
//     addResolvedPubkeysToPathHopIndex all mutate store state).
//   - pks should be the output of extractResolvedPubkeys, or the pubkeys
//     of decodePersistedRelayPath (both drop nils and empties); the helper
//     is a no-op when pks is empty.
//   - hopsSeen is a reusable scratch map; addResolvedPubkeysToPathHopIndex
//     clear()s it on entry.
//   - Safe to call once per observation: every index it feeds is
//     idempotent per (transmission, pubkey) — byNode via nodeTxIDs,
//     the resolved index via the tx's own reverse record, byPathHop via
//     pathHopResolved (#158).
func (s *PacketStore) indexResolvedPathHops(tx *StoreTx, pks []string, hopsSeen map[string]bool) {
	if len(pks) == 0 {
		return
	}
	for _, pk := range pks {
		s.addToByNode(tx, pk)
	}
	s.addResolvedPubkeysToPathHopIndex(tx, pks, hopsSeen)
	s.addToResolvedPubkeyIndex(tx.ID, pks)
}

// persistedRelayPath is a decoded observations.resolved_path column value.
// present distinguishes a persisted (possibly all-null) path from a NULL
// column, which takes the path_json fallback in indexObservationRelayHops.
type persistedRelayPath struct {
	pubkeys []string
	present bool
}

// decodePersistedRelayPath decodes a resolved_path column value. It is pure
// and takes no lock: the live ingest paths call it while scanning rows,
// before s.mu is taken, so the JSON work does not extend the critical
// section (#158 follow-up).
//
// The result equals extractResolvedPubkeys(unmarshalResolvedPath(s)). The
// compact form the ingestor writes is scanned in place (#533,
// scanResolvedPathPubkeys) and each pubkey copied out of the column value,
// since the store keeps them as index keys. Anything else is decoded
// straight into []string (a JSON null becomes "", which is what
// extractResolvedPubkeys drops) and compacted in place, saving the *string
// allocated per hop and the second slice.
func decodePersistedRelayPath(resolvedPath string) persistedRelayPath {
	if resolvedPath == "" {
		return persistedRelayPath{}
	}
	var buf [8]string
	if scanned, ok := scanResolvedPathPubkeys(buf[:0], resolvedPath); ok {
		if len(scanned) == 0 {
			return persistedRelayPath{present: true}
		}
		pks := make([]string, len(scanned))
		for i, pk := range scanned {
			pks[i] = strings.Clone(pk)
		}
		return persistedRelayPath{pubkeys: pks, present: true}
	}
	var hops []string
	if json.Unmarshal([]byte(resolvedPath), &hops) != nil {
		return persistedRelayPath{present: true} // as unmarshalResolvedPath: corrupt means no hops
	}
	n := 0
	for _, h := range hops {
		if h != "" {
			hops[n] = h
			n++
		}
	}
	if n == 0 {
		return persistedRelayPath{present: true}
	}
	return persistedRelayPath{pubkeys: hops[:n], present: true}
}

// indexObservationRelayHops feeds the relay-hop indexes from one stored
// observation. Every path that materializes an observation (Load,
// scanAndMergeChunk, IngestNewFromDB, IngestNewObservations) goes through
// it, so a transmission is indexed under the same relays whether it was
// loaded at startup or ingested live. The ingestor persists resolved_path
// in the same row it inserts (#1547) and leaves a hop null when the prefix
// is ambiguous (#1560); those pubkeys go to indexResolvedPathHops. Without
// a persisted resolved_path, path_json is re-resolved on unique prefixes
// only and fed to byNode only (#1352, PR #1643).
//
// Live ingest used to index the server's own resolution instead, which
// always picks a candidate and can pick a different one per observer, so
// traffic share counted live transmissions for more relays than loaded
// ones and its sum rose with uptime (#158 follow-up).
//
// persisted is the decoded resolved_path (decodePersistedRelayPath), taken
// outside the lock by the live paths. skipped counts ambiguous cold-load
// hops (may be nil). Must hold s.mu.
func (s *PacketStore) indexObservationRelayHops(tx *StoreTx, persisted persistedRelayPath, pathJSON, observerID string, relayPM *prefixMap, hopsSeen map[string]bool, skipped *int) {
	if persisted.present {
		s.indexResolvedPathHops(tx, persisted.pubkeys, hopsSeen)
		return
	}
	if relayPM == nil || pathJSON == "" || pathJSON == "[]" {
		return
	}
	for _, pk := range extractResolvedPubkeys(resolvePathForObsColdLoad(pathJSON, observerID, tx, relayPM, skipped)) {
		s.addFallbackRelay(tx, pk)
	}
}

// indexByNode extracts pubkeys from decoded_json and indexes the transmission.
// indexByNode indexes a transmission under all pubkeys found in its decoded
// JSON. Resolved path pubkeys are handled separately via the decode-window.
// Returns true if any genuinely new node was discovered.
func (s *PacketStore) indexByNode(tx *StoreTx) bool {
	// Track which pubkeys have been indexed for this packet to avoid duplicates.
	indexed := make(map[string]bool)
	foundNew := false

	// Index by decoded JSON fields (pubKey, destPubKey, srcPubKey).
	if tx.DecodedJSON != "" && strings.Contains(tx.DecodedJSON, "ubKey") {
		if decoded := tx.ParsedDecoded(); decoded != nil {
			for _, field := range []string{"pubKey", "destPubKey", "srcPubKey"} {
				if v, ok := decoded[field].(string); ok && v != "" {
					if s.addToByNode(tx, v) {
						foundNew = true
					}
					indexed[v] = true
				}
			}
		}
	}

	return foundNew
}

// nodeTxSet is the de-dup set of one byNode list: the IDs of the
// transmissions byNode[pubkey] holds (#534). A transmission keeps its ID when
// the content-hash migration (#215) rehashes it, so the set never needs
// renaming, and the store holds one live transmission per ID (byTxID).
//
// IDs are kept as uint32: a map slot of 8 bytes, against 24 for the hash
// string and bool that keyed the set before and 16 for an int key (the map
// pads a slot whose value is struct{}). Transmission IDs are SQLite rowids,
// int64; one that does not fit goes to wide, which stays nil until one does.
type nodeTxSet struct {
	ids  map[uint32]struct{}
	wide map[int]struct{}
}

func newNodeTxSet() *nodeTxSet { return &nodeTxSet{ids: make(map[uint32]struct{})} }

// newNodeTxIndex returns an empty pubkey → nodeTxSet index.
func newNodeTxIndex() map[string]*nodeTxSet { return make(map[string]*nodeTxSet) }

// narrowTxID returns id as a uint32 key, and whether it fits in one.
func narrowTxID(id int) (uint32, bool) { return uint32(id), uint64(id) <= math.MaxUint32 }

func (set *nodeTxSet) has(tx *StoreTx) bool {
	if set == nil {
		return false
	}
	if k, ok := narrowTxID(tx.ID); ok {
		_, in := set.ids[k]
		return in
	}
	_, in := set.wide[tx.ID]
	return in
}

func (set *nodeTxSet) add(tx *StoreTx) {
	if k, ok := narrowTxID(tx.ID); ok {
		set.ids[k] = struct{}{}
		return
	}
	if set.wide == nil {
		set.wide = make(map[int]struct{})
	}
	set.wide[tx.ID] = struct{}{}
}

func (set *nodeTxSet) remove(tx *StoreTx) {
	if k, ok := narrowTxID(tx.ID); ok {
		delete(set.ids, k)
		return
	}
	delete(set.wide, tx.ID)
}

func (set *nodeTxSet) len() int { return len(set.ids) + len(set.wide) }

// any reports whether match holds for an ID of the set, stopping at the first.
func (set *nodeTxSet) any(match func(id int) bool) bool {
	for k := range set.ids {
		if match(int(k)) {
			return true
		}
	}
	for id := range set.wide {
		if match(id) {
			return true
		}
	}
	return false
}

// unlistNodeTx removes tx from the de-dup set of pubkey, and the set once it
// is empty. The caller removes tx from byNode[pubkey]. Must hold s.mu.
func (s *PacketStore) unlistNodeTx(pubkey string, tx *StoreTx) {
	set, ok := s.nodeTxIDs[pubkey]
	if !ok {
		return
	}
	set.remove(tx)
	if set.len() == 0 {
		delete(s.nodeTxIDs, pubkey)
	}
}

// addToByNode adds tx to byNode[pubkey] with dedup via nodeTxIDs.
// Returns true if this is a genuinely new node (pubkey not seen before).
func (s *PacketStore) addToByNode(tx *StoreTx, pubkey string) bool {
	isNew, _ := s.indexByNodeKey(tx, pubkey)
	return isNew
}

// indexByNodeKey is addToByNode that also reports whether it added an entry
// (false: tx was already indexed under pubkey).
func (s *PacketStore) indexByNodeKey(tx *StoreTx, pubkey string) (isNew, added bool) {
	set := s.nodeTxIDs[pubkey]
	isNew = set == nil
	if isNew {
		set = newNodeTxSet()
		s.nodeTxIDs[pubkey] = set
	}
	if set.has(tx) {
		return false, false
	}
	set.add(tx)
	s.byNode[pubkey] = append(s.byNode[pubkey], tx)
	return isNew, true
}

// addFallbackRelay indexes tx under a relay the path_json fallback resolved,
// in byNode only (#1352), and charges and records what that added (#202). A
// relay tx is already indexed under (a decoded pubkey, or a resolved relay,
// which has its own allowance) adds nothing and costs nothing. Must hold s.mu.
func (s *PacketStore) addFallbackRelay(tx *StoreTx, pubkey string) {
	if _, added := s.indexByNodeKey(tx, pubkey); !added {
		return
	}
	if s.fallbackByNode == nil {
		s.fallbackByNode = make(map[*StoreTx][]string)
	}
	before := len(s.fallbackByNode[tx])
	s.fallbackByNode[tx] = append(s.fallbackByNode[tx], pubkey)
	s.trackedBytes += fallbackRelayBytes(before+1) - fallbackRelayBytes(before)
}

// trackAdvertPubkey increments the advertPubkeys refcount for ADVERT packets.
// Must be called under s.mu write lock.
func (s *PacketStore) trackAdvertPubkey(tx *StoreTx) {
	if tx.PayloadType == nil || *tx.PayloadType != PayloadADVERT || tx.DecodedJSON == "" {
		return
	}
	if pk := advertSenderKey(tx.ParsedDecoded()); pk != "" {
		s.advertPubkeys[pk]++
	}
}

// advertSenderKey is the sender public key of a decoded ADVERT, or "".
func advertSenderKey(d map[string]interface{}) string {
	if v, ok := d["pubKey"].(string); ok {
		return v
	}
	if v, ok := d["public_key"].(string); ok {
		return v
	}
	return ""
}

// untrackAdvertPubkey decrements the advertPubkeys refcount for ADVERT packets.
// Must be called under s.mu write lock.
func (s *PacketStore) untrackAdvertPubkey(tx *StoreTx) {
	if tx.PayloadType == nil || *tx.PayloadType != PayloadADVERT || tx.DecodedJSON == "" {
		return
	}
	var d map[string]interface{}
	if json.Unmarshal([]byte(tx.DecodedJSON), &d) != nil {
		return
	}
	if pk := advertSenderKey(d); pk != "" {
		if s.advertPubkeys[pk] <= 1 {
			delete(s.advertPubkeys, pk)
		} else {
			s.advertPubkeys[pk]--
		}
	}
}

const defaultPacketQueryLimit = 50

// evictedMayMatchLocked says whether q may select a packet that eviction
// removed from memory (#1533). Every evicted packet has an id at most
// evictedMaxID and a FirstSeen before analyticsHistory.evictedQueryFrom
// (for one whose FirstSeen does not parse: its observations, #1653), so a
// query whose cursor is past that id, or whose since/until is at or after
// that instant (rounded up to the second, the form FirstSeen is compared
// in), misses none. since/until select by the first time heard in memory
// and in SQLite alike (#1692), so an evicted packet heard again later still
// falls before the edge. A replay page cursor ahead of the playhead is the
// case this catches: its since stays at the replay's start. Caller holds s.mu.
func (s *PacketStore) evictedMayMatchLocked(q PacketQuery) bool {
	edge := s.analyticsHistory.evictedQueryFrom
	if edge.IsZero() || q.AfterID >= s.evictedMaxID {
		return false
	}
	if whole := edge.Truncate(time.Second); whole.Before(edge) {
		edge = whole.Add(time.Second)
	}
	bound := edge.UTC().Format(time.RFC3339)
	return (q.Since != "" && q.Since < bound) || (q.Until != "" && q.Until < bound)
}

// windowNeedsSQL says whether q's window may select packets that are not in
// memory: before the oldest loaded packet, or in the range eviction removed
// (#1533). QueryPackets and QueryGroupedPackets both decide with it
// (#1653), node= included: SQLite's node filter selects what byNode lists
// (nodePacketClause, #1672, #1707).
func (s *PacketStore) windowNeedsSQL(q PacketQuery) bool {
	s.mu.RLock()
	oldest := s.oldestLoaded
	evicted := s.evictedMayMatchLocked(q)
	s.mu.RUnlock()
	return evicted || (oldest != "" && ((q.Since != "" && q.Since < oldest) ||
		(q.Until != "" && q.Until < oldest)))
}

// sqlPacketQuery is q as the SQLite path needs it: with the cached area
// membership the in-memory filter uses, so SQL applies it before
// COUNT/LIMIT (#569), and the hidden senders (#1023).
func (s *PacketStore) sqlPacketQuery(q PacketQuery) PacketQuery {
	if q.Area != "" {
		q.AreaNodes = s.packetAreaNodes(q)
	}
	q.HiddenSenders = s.hiddenRowPredicate().sqlKeys()
	return q
}

// QueryPackets is QueryPacketsContext for a caller with no request: a
// refused fallback is answered from memory, marked partial.
func (s *PacketStore) QueryPackets(q PacketQuery) *PacketResult {
	result, err := s.QueryPacketsContext(context.Background(), q)
	if err != nil {
		return s.queryPacketsInMemory(q, true)
	}
	return result
}

// QueryPacketsContext returns filtered, paginated packets from memory, or
// from SQLite when the window reaches packets that are not in memory. The
// SQLite read runs under the #1697 limits (runPacketSQL): when it fails or
// passes its deadline, the answer comes from memory, marked partial; when
// the limit stays reached, the error is errPacketsSQLBusy; when ctx itself
// ends (the client went away), ctx's error.
func (s *PacketStore) QueryPacketsContext(ctx context.Context, q PacketQuery) (*PacketResult, error) {
	q.Offset = max(q.Offset, 0)
	if !s.windowNeedsSQL(q) {
		if result := s.queryPacketsInMemory(q, false); result != nil {
			return result, nil
		}
		// Evicted between the check above and the read: SQLite has them.
	}
	result, err := s.runPacketSQL(ctx, q, false)
	if err == nil {
		return result, nil
	}
	if errors.Is(err, errPacketsSQLBusy) || ctx.Err() != nil {
		return nil, err // refused, or the client went away: no answer to build
	}
	log.Printf("[store] QueryPackets SQL fallback failed: %v — using in-memory", err)
	return s.queryPacketsInMemory(q, true), nil
}

// queryPacketsInMemory answers q from the packets in memory. partial says
// the window is known not to be all in memory and SQLite failed, so the
// answer may leave packets out, and is marked so (#1533). Without it, nil
// says an eviction has just removed packets q may select: read SQLite.
func (s *PacketStore) queryPacketsInMemory(q PacketQuery, partial bool) *PacketResult {
	atomic.AddInt64(&s.queryCount, 1)
	filters := s.preparePacketFilters(q)
	s.mu.RLock()
	var jobs []resolvedPathJob
	defer func() { s.mu.RUnlock(); s.applyResolvedPathJobs(jobs, false) }()
	if s.evictedMayMatchLocked(q) {
		if !partial {
			return nil
		}
		partial = true
	}

	if q.Limit <= 0 {
		q.Limit = defaultPacketQueryLimit
	}
	if q.Order == "" {
		q.Order = "DESC"
	}

	results := s.filterPacketsPrepared(q, filters)
	total := len(results)

	// #1345: order by ingest id, not insertion-into-s.packets order. After
	// Load() (which orders by first_seen ASC) the slice is mostly id-ordered
	// EXCEPT where rxTime ≠ ingest time — exactly the buffered-observer-upload
	// case that hides fresh activity. Sort by ID DESC so "page 0" is always
	// the most-recently-ingested transmissions, matching the DB-path fix.
	// Cost: O(n log n) on the filtered set per query; acceptable for the
	// typical filter-then-paginate flow (filterPackets already O(n)).
	sortedByID := make([]*StoreTx, len(results))
	copy(sortedByID, results)
	sort.Slice(sortedByID, func(i, j int) bool {
		return sortedByID[i].ID < sortedByID[j].ID
	})
	results = sortedByID
	if q.AfterID > 0 {
		// #1502: keyset cursor, a binary search on the id order above.
		results = results[sort.Search(len(results), func(i int) bool { return results[i].ID > q.AfterID }):]
		total = len(results)
	}

	// results is oldest-first (ASC). For DESC (default) read backwards from the tail;
	// for ASC read forwards. Both are O(page_size) — no sort copy needed.
	start := q.Offset
	if start >= total {
		return &PacketResult{Packets: []map[string]interface{}{}, Total: total, Partial: partial}
	}
	pageSize := q.Limit
	if pageSize > total-start {
		pageSize = total - start
	}

	page := make([]*StoreTx, 0, pageSize)
	if q.Order == "ASC" {
		page = append(page, results[start:start+pageSize]...)
	} else {
		// DESC: newest items are at the tail; page 0 = last pageSize items reversed
		endIdx := total - start
		startIdx := endIdx - pageSize
		if startIdx < 0 {
			startIdx = 0
		}
		for i := endIdx - 1; i >= startIdx; i-- {
			page = append(page, results[i])
		}
	}
	result := &PacketResult{Total: total, Partial: partial}
	if q.ExpandObservations && q.MaxObservations > 0 {
		if n := observationCapLen(page, q.MaxObservations); n < len(page) {
			page = page[:n]
			result.Truncated, result.NextOffset = true, start+n
		}
	}
	packets := make([]map[string]interface{}, 0, len(page))
	for _, tx := range page {
		packets = append(packets, s.txToMapDeferredRP(tx, &jobs, q.ExpandObservations))
	}
	result.Packets = packets
	return result
}

// observationCapLen is how many of page's packets, in answer order, fit in
// maxObs observations: the page ends before the packet that would pass it,
// and always keeps the first, so a client paging through moves on (#1502).
// Must be called under s.mu (reads tx.Observations).
func observationCapLen(page []*StoreTx, maxObs int) int {
	sum := 0
	for i, tx := range page {
		sum += len(tx.Observations)
		if sum > maxObs && i > 0 {
			return i
		}
	}
	return len(page)
}

// QueryGroupedPackets returns transmissions grouped by hash (already 1:1),
// from memory, or from SQLite when the window reaches packets that are not
// in memory (windowNeedsSQL, #1653).
// It is QueryGroupedPacketsContext for a caller with no request.
func (s *PacketStore) QueryGroupedPackets(q PacketQuery) *PacketResult {
	result, err := s.QueryGroupedPacketsContext(context.Background(), q)
	if err != nil {
		return s.queryGroupedInMemory(q, true)
	}
	return result
}

// QueryGroupedPacketsContext is QueryGroupedPackets with the SQLite read
// under the #1697 limits, as QueryPacketsContext.
func (s *PacketStore) QueryGroupedPacketsContext(ctx context.Context, q PacketQuery) (*PacketResult, error) {
	q.Offset = max(q.Offset, 0)
	if !s.windowNeedsSQL(q) {
		if result := s.queryGroupedInMemory(q, false); result != nil {
			return result, nil
		}
		// Evicted between the check above and the read: SQLite has them.
	}
	result, err := s.runPacketSQL(ctx, q, true)
	if err == nil {
		return result, nil
	}
	if errors.Is(err, errPacketsSQLBusy) || ctx.Err() != nil {
		return nil, err // refused, or the client went away: no answer to build
	}
	log.Printf("[store] QueryGroupedPackets SQL fallback failed: %v — using in-memory", err)
	return s.queryGroupedInMemory(q, true), nil
}

// queryGroupedInMemory answers a grouped q from the packets in memory.
// known says the window is known not to be all in memory and SQLite failed,
// so the store's packets are the best answer there is; it is marked partial,
// as QueryPackets marks its own (#1533). Without it, nil says an eviction
// has just removed packets q may select: read SQLite (#1653).
// A cached result needs no such check: eviction drops the cache, and a
// result snapshotted before an eviction is never cached (cacheGroupedPackets),
// so the partial flag cached with it still holds.
func (s *PacketStore) queryGroupedInMemory(q PacketQuery, known bool) *PacketResult {
	atomic.AddInt64(&s.queryCount, 1)

	if q.Limit <= 0 {
		q.Limit = defaultPacketQueryLimit
	}

	// Cache key covers all filter dimensions. Empty key = no filters.
	cacheKey := q.Since + "|" + q.Until + "|" + q.Region + "|" + q.Area + "|" + q.Node + "|" + q.Hash + "|" + q.Observer + "|" + q.Channel
	if q.ExcludeTypes != 0 {
		cacheKey += fmt.Sprintf("|x%d", q.ExcludeTypes)
	}
	if q.Type != nil {
		cacheKey += fmt.Sprintf("|t%d", *q.Type)
	}
	if q.Route != nil {
		cacheKey += fmt.Sprintf("|r%d", *q.Route)
	}
	cacheKey += s.hiddenCacheKey() // #1023

	// Return cached sorted list if still fresh (3s TTL)
	s.groupedCacheMu.Lock()
	if s.groupedCacheTxs != nil && s.groupedCacheKey == cacheKey && time.Now().Before(s.groupedCacheExp) {
		cachedTxs := s.groupedCacheTxs
		cachedTotal := s.groupedCacheTotal
		partial := known || s.groupedCachePartial
		s.groupedCacheMu.Unlock()
		res := s.groupedPageWithRP(cachedTxs, cachedTotal, q.Offset, q.Limit)
		res.Partial = partial
		return res
	}
	s.groupedCacheMu.Unlock()

	// Collect StoreTx pointers and their sort keys under read lock; sort
	// outside it. Ingest rewrites LatestSeen under s.mu, so the key is
	// snapshotted rather than read during the sort (#470).
	type latestTx struct {
		tx     *StoreTx
		latest string
		id     int
	}
	filters := s.preparePacketFilters(q)
	s.mu.RLock()
	partial := known
	if s.evictedMayMatchLocked(q) {
		if !known {
			s.mu.RUnlock()
			return nil
		}
		partial = true
	}
	results := s.filterPacketsPrepared(q, filters)
	sorted := make([]latestTx, len(results))
	for i, tx := range results {
		sorted[i] = latestTx{tx: tx, latest: tx.LatestSeen, id: tx.ID}
	}
	evictedGen := atomic.LoadInt64(&s.evicted)
	s.mu.RUnlock()

	total := len(sorted)

	// Full sort by LatestSeen DESC so the cached slice supports all page
	// offsets. Rows heard in the same second tie; they go by transmission
	// id DESC (the newest transmission first), as in the SQL fallback
	// (db.QueryGroupedPackets) and on the Packets page (compareGroupedRows
	// in public/packets.js), so a reload keeps their order (#1578). Two
	// passes: sorting by latest alone keeps pdqsort's fast path for runs of
	// equal keys, then each run, a few rows long, is sorted by id.
	slices.SortFunc(sorted, func(a, b latestTx) int {
		return strings.Compare(b.latest, a.latest)
	})
	for i := 0; i < len(sorted); {
		j := i + 1
		for j < len(sorted) && sorted[j].latest == sorted[i].latest {
			j++
		}
		if j-i > 1 {
			slices.SortFunc(sorted[i:j], func(a, b latestTx) int { return cmp.Compare(b.id, a.id) })
		}
		i = j
	}
	txs := make([]*StoreTx, len(sorted))
	for i := range sorted {
		txs[i] = sorted[i].tx
	}

	s.cacheGroupedPackets(txs, cacheKey, evictedGen, partial)
	res := s.groupedPageWithRP(txs, total, q.Offset, q.Limit)
	res.Partial = partial
	return res
}

// cacheGroupedPackets caches a sorted grouped result (the StoreTx slice, not
// maps — lightweight and reusable for any page), unless an eviction ran since
// it was snapshotted (evictedGen, s.evicted read under s.mu): that eviction
// already dropped the cache, and publishing would keep the transmissions it
// removed alive (#621, upstream PR 2327).
func (s *PacketStore) cacheGroupedPackets(txs []*StoreTx, cacheKey string, evictedGen int64, partial bool) {
	s.groupedCacheMu.Lock()
	defer s.groupedCacheMu.Unlock()
	if atomic.LoadInt64(&s.evicted) != evictedGen {
		return
	}
	s.groupedCacheTxs = txs
	s.groupedCacheTotal = len(txs)
	s.groupedCacheKey = cacheKey
	s.groupedCachePartial = partial
	s.groupedCacheExp = time.Now().Add(3 * time.Second)
}

// groupedPageWithRP is groupedTxsToPage plus each row's resolved_path (#165).
// The packets page resolves hop names from the grouped row, keyed by hop and
// row observer; without the server's answer it guessed every hop and flagged
// hops the server had resolved. The path is the one of the observation the
// row displays (headerObservationID), not the tx's longest-resolved one, so
// it matches the row's observer_id and path_json. The rows and their
// observation ids are read under s.mu: txs is shared (the grouped cache) and
// ingest appends to tx.Observations and rewrites the header fields under it
// (#470). The SQL runs after it is released, as one batched read per page
// (fetchResolvedPathsForObsIDs) rather than one per row.
func (s *PacketStore) groupedPageWithRP(txs []*StoreTx, total, offset, limit int) *PacketResult {
	support := currentScopeSupport(s.db)
	var res *PacketResult
	var ids []int
	s.withRLock(func() {
		var start int
		res, start = groupedTxsToPage(txs, total, offset, limit, support)
		ids = make([]int, len(res.Packets))
		for i := range ids {
			ids[i] = headerObservationID(txs[start+i])
		}
	})
	if len(ids) == 0 {
		return res
	}
	rps := s.fetchResolvedPathsForObsIDs(ids)
	hops := s.hiddenHopPredicate() // #1023 M2
	for i, id := range ids {
		if rp := rps[id]; rp != nil {
			res.Packets[i]["resolved_path"] = hops.redactRaw(rp)
		}
	}
	return res
}

// headerObservationID returns the id of the observation pickBestObservation
// copied onto tx (same observer and path), or 0 when none matches. When one
// observer heard the same path more than once, pickBestObservation took the
// lowest id of them, and so does this (#1520).
// Caller holds s.mu.
func headerObservationID(tx *StoreTx) int {
	var header *StoreObs
	for _, o := range tx.Observations {
		if o != nil && o.ObserverID == tx.ObserverID && o.PathJSON == tx.PathJSON &&
			(header == nil || o.ID < header.ID) {
			header = o
		}
	}
	if header == nil {
		return 0
	}
	return header.ID
}

// pagePacketResult returns a window of a PacketResult without re-allocating the slice.
func pagePacketResult(r *PacketResult, offset, limit int) *PacketResult {
	total := r.Total
	offset, end := packetPageBounds(len(r.Packets), offset, limit)
	return &PacketResult{Packets: r.Packets[offset:end], Total: total}
}

// packetPageBounds clamps untrusted pagination before slicing. Subtract before
// adding so even MaxInt limits cannot overflow. Nonpositive limits use the
// same default as the public packet store queries.
func packetPageBounds(total, offset, limit int) (int, int) {
	offset = min(max(offset, 0), total)
	if limit <= 0 {
		limit = defaultPacketQueryLimit
	}
	return offset, offset + min(limit, total-offset)
}

// groupedTxsToPage builds map representations only for the requested page of sorted StoreTx pointers.
// This avoids allocating maps for all 30K+ transmissions when only 50 are needed.
// It returns the clamped start so observation IDs use the very same page bounds.
// Caller holds s.mu (it reads the transmissions' observations and header fields, #470).
func groupedTxsToPage(txs []*StoreTx, total, offset, limit int, snapshots ...*regions.ScopeSupport) (*PacketResult, int) {
	var support *regions.ScopeSupport
	if len(snapshots) > 0 {
		support = snapshots[0]
	}
	offset, end := packetPageBounds(len(txs), offset, limit)
	page := txs[offset:end]

	packets := make([]map[string]interface{}, len(page))
	for i, tx := range page {
		// #1189 R2: compute distinct IATA set across all observations.
		// Frontend uses this in the default collapsed view to show CROSS-region
		// reception at a glance — see groupedObserverIataBadgesHtml in
		// public/packets.js.
		distinctIatas := storeTxDistinctIatas(tx)
		m := map[string]interface{}{
			"id":                tx.ID,
			"hash":              strOrNil(tx.Hash),
			"first_seen":        strOrNil(tx.FirstSeen),
			"count":             tx.ObservationCount,
			"observer_count":    tx.UniqueObserverCount,
			"observation_count": tx.ObservationCount,
			"latest":            strOrNil(tx.LatestSeen),
			"observer_id":       strOrNil(tx.ObserverID),
			"observer_name":     strOrNil(tx.ObserverName),
			"observer_iata":     strOrNil(tx.ObserverIATA),
			"distinct_iatas":    distinctIatas,
			"path_json":         strOrNil(tx.PathJSON),
			"payload_type":      intPtrOrNil(tx.PayloadType),
			"route_type":        intPtrOrNil(tx.RouteType),
			"raw_hex":           strOrNil(tx.RawHex),
			"decoded_json":      strOrNil(tx.DecodedJSON),
			"snr":               floatPtrOrNil(tx.SNR),
			"rssi":              floatPtrOrNil(tx.RSSI),
			"scope_name":        storeScopeNameValue(support, tx.ScopeName),
		}
		// resolved_path is added by groupedPageWithRP (#165).
		packets[i] = m
	}

	return &PacketResult{Packets: packets, Total: total}, offset
}

// storeTxDistinctIatas (#1189 R2) returns a sorted, deduped list of observer
// IATA codes for a StoreTx, excluding empty values. Returns an empty
// (non-nil) []string when the tx has no IATA'd observations so JSON
// serialization stays consistent across the in-memory store and SQL
// fallback paths (db.go's parseDistinctIatasCSV does the same).
// Caller holds s.mu when tx is in the store (#470).
func storeTxDistinctIatas(tx *StoreTx) []string {
	if tx == nil {
		return []string{}
	}
	seen := make(map[string]bool)
	// Include the header observer's IATA (some hot-path StoreTx records the
	// chosen observer fields directly without re-populating Observations).
	if tx.ObserverIATA != "" {
		seen[tx.ObserverIATA] = true
	}
	for _, o := range tx.Observations {
		if o != nil && o.ObserverIATA != "" {
			seen[o.ObserverIATA] = true
		}
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// GetStoreStats returns aggregate counts (packet data from memory, node/observer from DB).
func (s *PacketStore) GetStoreStats() (*Stats, error) {
	s.mu.RLock()
	txCount := len(s.packets)
	obsCount := s.totalObs
	s.mu.RUnlock()

	st := &Stats{
		TotalTransmissions: txCount,
		TotalPackets:       txCount,
		TotalObservations:  obsCount,
	}

	sevenDaysAgo := time.Now().Add(-7 * 24 * time.Hour).Format(time.RFC3339)
	oneHourAgo := time.Now().Add(-1 * time.Hour).Unix()
	oneDayAgo := time.Now().Add(-24 * time.Hour).Unix()

	// Serve observation counts from cache if fresh (avoids per-request full-table scan).
	var obsFromCache bool
	if lastHour, last24h, ok := s.cachedObsCounts(); ok {
		st.PacketsLastHour = lastHour
		st.PacketsLast24h = last24h
		obsFromCache = true
	}

	// Run node/observer counts and (if cache miss) observation counts concurrently.
	var wg sync.WaitGroup
	var nodeErr, obsErr error

	wg.Add(1)
	if !obsFromCache {
		wg.Add(1)
	}
	go func() {
		defer wg.Done()
		nodeErr = s.db.conn.QueryRow(
			`SELECT
				(SELECT COUNT(*) FROM nodes WHERE last_seen > ?) AS active_nodes,
				(SELECT COUNT(*) FROM nodes) AS all_nodes,
				(SELECT COUNT(*) FROM observers WHERE inactive IS NULL OR inactive = 0) AS observers`,
			sevenDaysAgo,
		).Scan(&st.TotalNodes, &st.TotalNodesAllTime, &st.TotalObservers)
	}()
	if !obsFromCache {
		go func() {
			defer wg.Done()
			lastHour, last24h, err := s.loadObsCounts(oneHourAgo, oneDayAgo)
			if err != nil {
				obsErr = err
				return
			}
			st.PacketsLastHour = lastHour
			st.PacketsLast24h = last24h
		}()
	}
	wg.Wait()

	if nodeErr != nil {
		return st, nodeErr
	}
	if obsErr != nil {
		return st, obsErr
	}

	return st, nil
}

// cachedObsCounts returns the cached observation counts while they are younger
// than the 30s TTL.
func (s *PacketStore) cachedObsCounts() (lastHour, last24h int, ok bool) {
	s.statsCacheMu.Lock()
	defer s.statsCacheMu.Unlock()
	if s.statsCacheTime.IsZero() || time.Since(s.statsCacheTime) >= 30*time.Second {
		return 0, 0, false
	}
	return s.statsLastHour, s.statsLast24h, true
}

// loadObsCounts runs the observations scan behind a cache miss and stores its
// result. Concurrent misses share one scan through statsSF (upstream #1963), so
// scans never overlap and an older result cannot overwrite a newer one. The
// cache is checked again inside the flight, so a caller that missed just before
// an earlier scan stored its counts uses those instead of scanning. A failed
// scan's error reaches every caller that shared it and is not cached.
func (s *PacketStore) loadObsCounts(oneHourAgo, oneDayAgo int64) (int, int, error) {
	s.statsHookAt("obs-miss")
	v, err, _ := s.statsSF.Do("obs-counts", func() (interface{}, error) {
		if lastHour, last24h, ok := s.cachedObsCounts(); ok {
			return [2]int{lastHour, last24h}, nil
		}
		s.statsHookAt("obs-scan")
		var counts [2]int
		if err := s.db.conn.QueryRow(
			`SELECT
				COALESCE(SUM(CASE WHEN timestamp > ? THEN 1 ELSE 0 END), 0),
				COALESCE(SUM(CASE WHEN timestamp > ? THEN 1 ELSE 0 END), 0)
			FROM observations WHERE timestamp > ?`,
			oneHourAgo, oneDayAgo, oneDayAgo,
		).Scan(&counts[0], &counts[1]); err != nil {
			return nil, err
		}
		s.statsHookAt("obs-write")
		s.statsCacheMu.Lock()
		s.statsLastHour = counts[0]
		s.statsLast24h = counts[1]
		s.statsCacheTime = time.Now()
		s.statsCacheMu.Unlock()
		return counts, nil
	})
	if err != nil {
		return 0, 0, err
	}
	counts := v.([2]int)
	return counts[0], counts[1], nil
}

func (s *PacketStore) statsHookAt(stage string) {
	if s.statsHook != nil {
		s.statsHook(stage)
	}
}

// GetPerfStoreStats returns packet store statistics for /api/perf.
func (s *PacketStore) GetPerfStoreStats() map[string]interface{} {
	s.mu.RLock()
	totalLoaded := len(s.packets)
	totalObs := s.totalObs
	hashIdx := len(s.byHash)
	txIdx := len(s.byTxID)
	obsIdx := len(s.byObsID)
	observerIdx := len(s.byObserver)
	nodeIdx := len(s.byNode)
	pathHopIdx := len(s.byPathHop)
	ptIdx := len(s.byPayloadType)
	oldestLoaded := s.oldestLoaded
	retentionHours := s.retentionHours
	maxMemoryMB := s.maxMemoryMB
	hotStartupHours := s.hotStartupHours

	// Distinct advert pubkey count — precomputed incrementally (see trackAdvertPubkey).
	advertByObsCount := len(s.advertPubkeys)
	trackedMB := math.Round(s.trackedMemoryMB()*10) / 10
	s.mu.RUnlock()

	estimatedMB := math.Round(s.estimatedMemoryMB()*10) / 10

	evicted := atomic.LoadInt64(&s.evicted)

	return map[string]interface{}{
		"totalLoaded":            totalLoaded,
		"totalObservations":      totalObs,
		"evicted":                evicted,
		"inserts":                atomic.LoadInt64(&s.insertCount),
		"queries":                atomic.LoadInt64(&s.queryCount),
		"inMemory":               totalLoaded,
		"sqliteOnly":             false,
		"retentionHours":         retentionHours,
		"maxMemoryMB":            maxMemoryMB,
		"oldestLoaded":           oldestLoaded,
		"estimatedMB":            estimatedMB,
		"trackedMB":              trackedMB,
		"hotStartupHours":        hotStartupHours,
		"backgroundLoadComplete": s.backgroundLoadDone.Load(),
		"backgroundLoadFailed":   s.backgroundLoadFailed.Load(),
		"backgroundLoadProgress": s.backgroundLoadProgress.Load(),
		"indexes": map[string]interface{}{
			"byHash":           hashIdx,
			"byTxID":           txIdx,
			"byObsID":          obsIdx,
			"byObserver":       observerIdx,
			"byNode":           nodeIdx,
			"byPathHop":        pathHopIdx,
			"byPayloadType":    ptIdx,
			"advertByObserver": advertByObsCount,
		},
	}
}

// GetCacheStats returns RF cache hit/miss statistics.
func (s *PacketStore) GetCacheStats() map[string]interface{} {
	s.cacheMu.Lock()
	size := len(s.rfCache) + len(s.topoCache) + len(s.hashCache) + len(s.chanCache) + len(s.distCache) + len(s.subpathCache)
	hits := s.cacheHits
	misses := s.cacheMisses
	s.cacheMu.Unlock()

	var hitRate float64
	if hits+misses > 0 {
		hitRate = math.Round(float64(hits)/float64(hits+misses)*1000) / 10
	}

	return map[string]interface{}{
		"size":       size,
		"hits":       hits,
		"misses":     misses,
		"staleHits":  0,
		"recomputes": misses,
		"hitRate":    hitRate,
	}
}

// GetCacheStatsTyped returns cache stats as a typed struct.
func (s *PacketStore) GetCacheStatsTyped() CacheStats {
	s.cacheMu.Lock()
	size := len(s.rfCache) + len(s.topoCache) + len(s.hashCache) + len(s.chanCache) + len(s.distCache) + len(s.subpathCache)
	hits := s.cacheHits
	misses := s.cacheMisses
	s.cacheMu.Unlock()

	var hitRate float64
	if hits+misses > 0 {
		hitRate = math.Round(float64(hits)/float64(hits+misses)*1000) / 10
	}

	return CacheStats{
		Entries:    size,
		Hits:       hits,
		Misses:     misses,
		StaleHits:  0,
		Recomputes: misses,
		HitRate:    hitRate,
	}
}

// cacheInvalidation flags indicate what kind of data changed during ingestion.
// Used by invalidateCachesFor to selectively clear only affected caches.
type cacheInvalidation struct {
	hasNewObservations  bool // new SNR/RSSI data → rfCache
	hasNewPaths         bool // new/changed path data → topoCache, distCache, subpathCache
	hasNewTransmissions bool // new transmissions → hashCache
	hasNewNodes         bool // genuinely new node pubkey discovered → collisionCache
	hasChannelData      bool // new GRP_TXT (payload_type 5) → chanCache
	eviction            bool // data removed → all caches
}

// invalidateCachesFor selectively clears only the analytics caches affected
// by the kind of data that changed. To prevent continuous ingestion from
// defeating caching entirely (issue #533), invalidation is rate-limited:
// if called within invCooldown of the last invalidation, the flags are
// accumulated in pendingInv and applied on the next call after cooldown.
func (s *PacketStore) invalidateCachesFor(inv cacheInvalidation) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	// Eviction bypasses rate-limiting — data was removed, caches must clear.
	if inv.eviction {
		s.rfCache = make(map[string]*cachedResult)
		s.topoCache = make(map[string]*cachedResult)
		s.hashCache = make(map[string]*cachedResult)
		s.collisionCache = make(map[string]*cachedResult)
		s.chanCache = make(map[string]*cachedResult)
		s.distCache = make(map[string]*cachedResult)
		s.subpathCache = make(map[string]*cachedResult)
		s.channelsCacheMu.Lock()
		s.channelsCacheRes = nil
		s.channelsCacheMu.Unlock()
		// The grouped cache holds the transmissions of its result (#621).
		s.groupedCacheMu.Lock()
		s.groupedCacheTxs = nil
		s.groupedCacheTotal = 0
		s.groupedCacheMu.Unlock()
		s.lastInvalidated = time.Now()
		s.pendingInv = nil
		return
	}

	now := time.Now()
	if now.Sub(s.lastInvalidated) < s.invCooldown {
		// Within cooldown — accumulate dirty flags
		if s.pendingInv == nil {
			s.pendingInv = &cacheInvalidation{}
		}
		s.pendingInv.hasNewObservations = s.pendingInv.hasNewObservations || inv.hasNewObservations
		s.pendingInv.hasNewPaths = s.pendingInv.hasNewPaths || inv.hasNewPaths
		s.pendingInv.hasNewTransmissions = s.pendingInv.hasNewTransmissions || inv.hasNewTransmissions
		s.pendingInv.hasNewNodes = s.pendingInv.hasNewNodes || inv.hasNewNodes
		s.pendingInv.hasChannelData = s.pendingInv.hasChannelData || inv.hasChannelData
		return
	}

	// Cooldown expired — merge any pending flags and apply
	if s.pendingInv != nil {
		inv.hasNewObservations = inv.hasNewObservations || s.pendingInv.hasNewObservations
		inv.hasNewPaths = inv.hasNewPaths || s.pendingInv.hasNewPaths
		inv.hasNewTransmissions = inv.hasNewTransmissions || s.pendingInv.hasNewTransmissions
		inv.hasNewNodes = inv.hasNewNodes || s.pendingInv.hasNewNodes
		inv.hasChannelData = inv.hasChannelData || s.pendingInv.hasChannelData
		s.pendingInv = nil
	}

	s.applyCacheInvalidation(inv)
	s.lastInvalidated = now
}

// applyCacheInvalidation performs the actual cache clearing. Must be called
// with cacheMu held.
func (s *PacketStore) applyCacheInvalidation(inv cacheInvalidation) {
	if inv.hasNewObservations {
		s.rfCache = make(map[string]*cachedResult)
	}
	if inv.hasNewPaths {
		s.topoCache = make(map[string]*cachedResult)
		s.distCache = make(map[string]*cachedResult)
		s.subpathCache = make(map[string]*cachedResult)
	}
	if inv.hasNewTransmissions {
		s.hashCache = make(map[string]*cachedResult)
	}
	if inv.hasNewNodes {
		s.collisionCache = make(map[string]*cachedResult)
	}
	if inv.hasChannelData {
		s.chanCache = make(map[string]*cachedResult)
		s.channelsCacheMu.Lock()
		s.channelsCacheRes = nil
		s.channelsCacheMu.Unlock()
	}
}

// GetPerfStoreStatsTyped returns packet store stats as a typed struct.
func (s *PacketStore) GetPerfStoreStatsTyped() PerfPacketStoreStats {
	s.mu.RLock()
	totalLoaded := len(s.packets)
	totalObs := s.totalObs
	hashIdx := len(s.byHash)
	observerIdx := len(s.byObserver)
	nodeIdx := len(s.byNode)
	oldestLoaded := s.oldestLoaded
	retentionHours := s.retentionHours

	advertByObsCount := len(s.advertPubkeys)
	trackedBytes := s.trackedBytes
	trackedMB := math.Round(s.trackedMemoryMB()*10) / 10
	s.mu.RUnlock()

	s.bgErrMu.RLock()
	loadCov := s.loadCoverageRatio
	bgErr := s.backgroundLoadErr
	s.bgErrMu.RUnlock()

	estimatedMB := math.Round(s.estimatedMemoryMB()*10) / 10

	var avgBytesPerPacket int64
	if totalLoaded > 0 {
		avgBytesPerPacket = trackedBytes / int64(totalLoaded)
	}

	return PerfPacketStoreStats{
		TotalLoaded:       totalLoaded,
		TotalObservations: totalObs,
		Evicted:           int(atomic.LoadInt64(&s.evicted)),
		Inserts:           atomic.LoadInt64(&s.insertCount),
		Queries:           atomic.LoadInt64(&s.queryCount),
		InMemory:          totalLoaded,
		SqliteOnly:        false,
		MaxPackets:        2386092,
		EstimatedMB:       estimatedMB,
		TrackedMB:         trackedMB,
		AvgBytesPerPacket: avgBytesPerPacket,
		MaxMB:             s.maxMemoryMB,
		Indexes: PacketStoreIndexes{
			ByHash:           hashIdx,
			ByObserver:       observerIdx,
			ByNode:           nodeIdx,
			AdvertByObserver: advertByObsCount,
		},
		HotStartupHours:        s.hotStartupHours,
		BackgroundLoadComplete: s.backgroundLoadDone.Load(),
		BackgroundLoadFailed:   s.backgroundLoadFailed.Load(),
		BackgroundLoadProgress: s.backgroundLoadProgress.Load(),
		BackgroundLoadError:    bgErr,
		RetentionHours:         retentionHours,
		OldestLoaded:           oldestLoaded,
		LoadCoverageRatio:      loadCov,
	}
}

// GetStoreMemoryBreakdown walks the whole store ONCE (under RLock) and returns
// the flood-forward (route_type 0/1) share of stored transmissions plus a
// per-component breakdown of the string bytes held in memory. O(tx + obs) — it
// touches every observation, so it is opt-in (/api/perf?mem=1) and must not be
// on the hot path.
//
// LOCK CONTENTION: this holds s.mu.RLock for the entire scan of the store. On a
// large store (millions of observations) the walk takes long enough to stall
// concurrent writers (ingest/eviction take the write lock) for the duration.
// Operators should poll this infrequently (e.g. on demand, not on a tight
// dashboard refresh) — do not wire it into a high-frequency scrape.
//
// The per-component *MB figures count string CONTENT plus one Go string header
// per field. For fields that are inline struct members (RawHex, DecodedJSON,
// PathJSON, observer strings) that header is ALSO part of storeTxBaseBytes /
// storeObsBaseBytes, so the per-component totals are a deliberate UPPER BOUND,
// not additive with TotalTxEstimatedMB. ObsStringsMB is the loosest of them
// since #489: the observer ID, name, IATA code and direction of every
// observation are canonical copies the store's bounded pool holds, so the
// bytes it counts per observation are the same few hundred values over and
// over. TrackedMB (PerfPacketStoreStats) is the figure that reflects the
// actual retention, pool included (accountedBytes). struct/index/map overhead, the neighbor
// graph and analytics caches are excluded entirely — which is why the total
// here sits below goHeapInuseMB.
func (s *PacketStore) GetStoreMemoryBreakdown() *StoreMemoryBreakdown {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := &StoreMemoryBreakdown{}
	var txRawHex, txDecodedJSON, txPathJSON int64
	var obsPathJSON, obsStrings int64
	var floodTxBytes, totalTxBytes int64

	for _, tx := range s.packets {
		if tx == nil {
			continue
		}
		out.TotalTx++
		isFlood := tx.RouteType != nil && (*tx.RouteType == 0 || *tx.RouteType == 1)
		if isFlood {
			out.FloodTx++
		}
		txRawHex += int64(len(tx.RawHex) + strHdr)
		txDecodedJSON += int64(len(tx.DecodedJSON) + strHdr)
		txPathJSON += int64(len(tx.PathJSON) + strHdr)
		b := estimateStoreTxBytes(tx)
		totalTxBytes += b
		if isFlood {
			floodTxBytes += b
		}
		for _, o := range tx.Observations {
			if o == nil {
				continue
			}
			out.Observations++
			obsPathJSON += int64(len(o.PathJSON) + strHdr)
			obsStrings += int64(len(o.ObserverID)+len(o.ObserverName)+len(o.ObserverIATA)+len(o.Direction)+len(o.Timestamp)) + 5*strHdr
		}
	}

	// 2 decimal places so sub-0.1MB components don't round away to 0.
	mb := func(b int64) float64 { return math.Round(float64(b)/1048576*100) / 100 }
	out.TxRawHexMB = mb(txRawHex)
	out.TxDecodedJsonMB = mb(txDecodedJSON)
	out.TxPathJsonMB = mb(txPathJSON)
	out.ObsPathJsonMB = mb(obsPathJSON)
	out.ObsStringsMB = mb(obsStrings)
	out.FloodTxEstimatedMB = mb(floodTxBytes)
	out.TotalTxEstimatedMB = mb(totalTxBytes)
	if out.TotalTx > 0 {
		out.FloodTxSharePct = math.Round(float64(out.FloodTx)/float64(out.TotalTx)*1000) / 10
		out.ObsPerTx = math.Round(float64(out.Observations)/float64(out.TotalTx)*10) / 10
	}
	return out
}

// GetTransmissionByID returns a transmission by its DB ID, formatted as a map.
func (s *PacketStore) GetTransmissionByID(id int) map[string]interface{} {
	s.mu.RLock()
	var jobs []resolvedPathJob
	defer func() { s.mu.RUnlock(); s.applyResolvedPathJobs(jobs, true) }()

	tx := s.byTxID[id]
	if tx == nil || s.hiddenPredicateLocked().hidesTx(tx) {
		return nil
	}
	return s.txToMapDeferredRP(tx, &jobs, true)
}

// GetPacketByHash returns a transmission by content hash.
func (s *PacketStore) GetPacketByHash(hash string) map[string]interface{} {
	s.mu.RLock()
	var jobs []resolvedPathJob
	defer func() { s.mu.RUnlock(); s.applyResolvedPathJobs(jobs, true) }()

	tx := s.byHash[strings.ToLower(hash)]
	if tx == nil || s.hiddenPredicateLocked().hidesTx(tx) {
		return nil
	}
	return s.txToMapDeferredRP(tx, &jobs, true)
}

// GetPacketByID returns an observation (enriched with transmission fields) by observation ID.
func (s *PacketStore) GetPacketByID(id int) map[string]interface{} {
	s.mu.RLock()
	var jobs []resolvedPathJob
	defer func() { s.mu.RUnlock(); s.applyResolvedPathJobs(jobs, false) }()

	obs := s.byObsID[id]
	if obs == nil || s.hiddenPredicateLocked().hidesTx(s.byTxID[obs.TransmissionID]) {
		return nil
	}
	m := enrichObsFields(obs, snapObsTx(s.byTxID[obs.TransmissionID]))
	jobs = append(jobs, resolvedPathJob{obsID: obs.ID, set: func(rp []*string) { m["resolved_path"] = rp }})
	return m
}

// GetObservationsForHash returns all observations for a hash, enriched with transmission fields.
func (s *PacketStore) GetObservationsForHash(hash string) []map[string]interface{} {
	s.mu.RLock()
	var jobs []resolvedPathJob
	defer func() { s.mu.RUnlock(); s.applyResolvedPathJobs(jobs, true) }()

	tx := s.byHash[strings.ToLower(hash)]
	if tx == nil || s.hiddenPredicateLocked().hidesTx(tx) {
		return []map[string]interface{}{}
	}

	result := make([]map[string]interface{}, 0, len(tx.Observations))
	for _, obs := range heardOrder(tx.Observations) {
		m := enrichObsFields(obs, snapObsTx(s.byTxID[obs.TransmissionID]))
		jobs = append(jobs, resolvedPathJob{obsID: obs.ID, set: func(rp []*string) { m["resolved_path"] = rp }})
		result = append(result, m)
	}
	return result
}

// GetTimestamps returns transmission first_seen timestamps after since, in ASC order.
func (s *PacketStore) GetTimestamps(since string) []string {
	s.mu.RLock()
	defer s.mu.RUnlock()

	// packets sorted oldest-first — scan from tail until we reach items older than since
	var result []string
	for i := len(s.packets) - 1; i >= 0; i-- {
		tx := s.packets[i]
		if tx.FirstSeen <= since {
			break
		}
		result = append(result, tx.FirstSeen)
	}
	// result is currently newest-first; reverse to return ASC order
	for i, j := 0, len(result)-1; i < j; i, j = i+1, j-1 {
		result[i], result[j] = result[j], result[i]
	}
	return result
}

// QueryMultiNodePackets filters packets matching any of the given pubkeys.
func (s *PacketStore) QueryMultiNodePackets(pubkeys []string, limit, offset int, order, since, until string) *PacketResult {
	offset = max(offset, 0)
	if len(pubkeys) == 0 {
		return &PacketResult{Packets: []map[string]interface{}{}, Total: 0}
	}
	if limit <= 0 {
		limit = defaultPacketQueryLimit
	}

	resolved := make([]string, len(pubkeys))
	for i, pk := range pubkeys {
		resolved[i] = s.db.resolveNodePubkey(pk)
	}
	s.mu.RLock()
	var jobs []resolvedPathJob
	defer func() { s.mu.RUnlock(); s.applyResolvedPathJobs(jobs, false) }()

	// Use byNode index instead of scanning all packets (O(indexed) vs O(all×pubkeys×json)).
	hidden := s.hiddenPredicateLocked()
	hashSet := make(map[string]bool)
	var filtered []*StoreTx
	for _, pk := range resolved {
		for _, tx := range s.byNode[pk] {
			if hashSet[tx.Hash] || (hidden != nil && hidden.hidesTx(tx)) {
				continue
			}
			if since != "" && tx.FirstSeen < since {
				continue
			}
			if until != "" && tx.FirstSeen > until {
				continue
			}
			hashSet[tx.Hash] = true
			filtered = append(filtered, tx)
		}
	}
	// #1345: sort by ingest id, not first_seen (=rxTime).
	sort.Slice(filtered, func(i, j int) bool {
		return filtered[i].ID < filtered[j].ID
	})

	total := len(filtered)

	// filtered is oldest-first (built by iterating s.packets forward).
	// Apply same DESC/ASC pagination logic as QueryPackets.
	if offset >= total {
		return &PacketResult{Packets: []map[string]interface{}{}, Total: total}
	}
	pageSize := limit
	if pageSize > total-offset {
		pageSize = total - offset
	}

	packets := make([]map[string]interface{}, 0, pageSize)
	if order == "ASC" {
		for _, tx := range filtered[offset : offset+pageSize] {
			packets = append(packets, s.txToMapDeferredRP(tx, &jobs))
		}
	} else {
		endIdx := total - offset
		startIdx := endIdx - pageSize
		if startIdx < 0 {
			startIdx = 0
		}
		for i := endIdx - 1; i >= startIdx; i-- {
			packets = append(packets, s.txToMapDeferredRP(filtered[i], &jobs))
		}
	}
	return &PacketResult{Packets: packets, Total: total}
}

// IngestNewFromDB loads new transmissions from SQLite into memory and returns
// broadcast-ready maps plus the new max transmission ID.
func (s *PacketStore) IngestNewFromDB(sinceID, limit int) ([]map[string]interface{}, int) {
	support := currentScopeSupport(s.db)
	if limit <= 0 {
		limit = 100
	}

	// resolved_path is selected so the relay-hop indexes are fed from the
	// ingestor's persisted resolution, exactly as Load feeds them
	// (indexObservationRelayHops, #158 follow-up). The server still resolves
	// each path itself for the live broadcast.
	// One snapshot of the optional-column flags for query AND Scan (ingestCols).
	cols := s.db.ingestCols()
	if s.ingestAfterColsHook != nil {
		s.ingestAfterColsHook()
	}
	var querySQL string
	obsRHCol := ""
	if cols.obsRawHex {
		obsRHCol = ", o.raw_hex"
	}
	rpCol := ""
	if cols.resolvedPath {
		rpCol = ", o.resolved_path"
	}
	// #1751: scope_name is on the transmission row; append as the last column.
	scopeNameCol := ""
	if cols.scopeName {
		scopeNameCol = ", t.scope_name"
	}
	// #89: route_mask follows scope_name as the last optional column.
	routeMaskCol := ""
	if cols.routeMask {
		routeMaskCol = ", t.route_mask"
	}
	if s.db.isV3() {
		querySQL = `SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type,
				t.payload_type, t.payload_version, t.decoded_json,
				o.id, obs.id, obs.name, COALESCE(obs.iata, ''), o.direction,
				o.snr, o.rssi, o.score, o.path_json, strftime('%Y-%m-%dT%H:%M:%fZ', o.timestamp, 'unixepoch')` + obsRHCol + rpCol + scopeNameCol + routeMaskCol + `
			FROM transmissions t
			LEFT JOIN observations o ON o.transmission_id = t.id
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx
			WHERE t.id > ?
			ORDER BY t.id ASC, o.timestamp DESC`
	} else {
		querySQL = `SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type,
				t.payload_type, t.payload_version, t.decoded_json,
				o.id, o.observer_id, o.observer_name, COALESCE(obs.iata, ''), o.direction,
				o.snr, o.rssi, o.score, o.path_json, o.timestamp` + obsRHCol + rpCol + scopeNameCol + routeMaskCol + `
			FROM transmissions t
			LEFT JOIN observations o ON o.transmission_id = t.id
			LEFT JOIN observers obs ON obs.id = o.observer_id
			WHERE t.id > ?
			ORDER BY t.id ASC, o.timestamp DESC`
	}

	rows, err := s.db.conn.Query(querySQL, sinceID)
	if err != nil {
		log.Printf("[store] ingest query error: %v", err)
		return nil, sinceID
	}
	defer rows.Close()
	if s.ingestAfterQueryHook != nil {
		s.ingestAfterQueryHook()
	}

	// Scan into temp structures
	type tempRow struct {
		txID                                 int
		rawHex, hash, firstSeen, decodedJSON string
		routeType, payloadType               *int
		obsID                                *int
		strs                                 obsStrings // interned observer metadata (#489)
		pathJSON, obsTS                      string
		obsRawHex                            string
		resolvedPath                         persistedRelayPath
		scopeName                            string
		routeMask                            sql.NullInt64
		snr, rssi                            *float64
		score                                *int
	}

	var tempRows []tempRow
	txCount := 0
	lastTxID := sinceID

	for rows.Next() {
		var txID int
		var rawHex, hash, firstSeen, decodedJSON sql.NullString
		var routeType, payloadType, payloadVersion sql.NullInt64
		var obsIDVal sql.NullInt64
		var observerID, observerName, observerIATA, direction, pathJSON, obsTimestamp sql.NullString
		var snrVal, rssiVal sql.NullFloat64
		var scoreVal lora.StoredScore // #1742
		var obsRawHex sql.NullString
		var resolvedPath sql.NullString
		var scopeName sql.NullString
		var routeMask sql.NullInt64

		scanArgs2 := []interface{}{&txID, &rawHex, &hash, &firstSeen, &routeType, &payloadType,
			&payloadVersion, &decodedJSON,
			&obsIDVal, &observerID, &observerName, &observerIATA, &direction,
			&snrVal, &rssiVal, &scoreVal, &pathJSON, &obsTimestamp}
		if cols.obsRawHex {
			scanArgs2 = append(scanArgs2, &obsRawHex)
		}
		if cols.resolvedPath {
			scanArgs2 = append(scanArgs2, &resolvedPath)
		}
		if cols.scopeName {
			scanArgs2 = append(scanArgs2, &scopeName)
		}
		if cols.routeMask {
			scanArgs2 = append(scanArgs2, &routeMask)
		}
		if err := rows.Scan(scanArgs2...); err != nil {
			log.Printf("[store] ingest scan error: %v", err)
			return nil, sinceID
		}

		if txID != lastTxID {
			txCount++
			if txCount > limit {
				break
			}
			lastTxID = txID
		}

		tr := tempRow{
			txID:        txID,
			rawHex:      nullStrVal(rawHex),
			hash:        nullStrVal(hash),
			firstSeen:   nullStrVal(firstSeen),
			decodedJSON: nullStrVal(decodedJSON),
			routeType:   nullIntPtr(routeType),
			payloadType: nullIntPtr(payloadType),
			// #489: interned here, while the rows are scanned, so the merge
			// section below never waits for the sharing pool under s.mu.
			strs:         s.obsStrPool.internObs(nullStrVal(observerID), nullStrVal(observerName), nullStrVal(observerIATA), nullStrVal(direction)),
			pathJSON:     nullStrVal(pathJSON),
			obsTS:        nullStrVal(obsTimestamp),
			obsRawHex:    nullStrVal(obsRawHex),
			resolvedPath: decodePersistedRelayPath(nullStrVal(resolvedPath)), // outside s.mu
			scopeName:    nullStrVal(scopeName),
			routeMask:    routeMask,
			snr:          obsSNR(snrVal, rssiVal, direction.String),
			rssi:         obsRSSI(rssiVal, direction.String),
			score:        scoreVal.Ptr(),
		}
		if obsIDVal.Valid {
			oid := int(obsIDVal.Int64)
			tr.obsID = &oid
		}
		tempRows = append(tempRows, tr)
	}

	if err := rows.Err(); err != nil {
		log.Printf("[store] ingest rows error: %v", err)
		return nil, sinceID
	}
	if len(tempRows) == 0 {
		return nil, sinceID
	}
	rows.Close() // a limit break can leave the sole DB connection checked out
	allNodes, cachedPM := s.getCachedNodesAndPM()
	s.refreshPropInactive()
	var observerGPS map[string][2]float64
	if s.config != nil && len(s.config.Areas) > 0 {
		ids := make([]string, 0, len(tempRows))
		for _, row := range tempRows {
			ids = append(ids, strings.ToLower(strings.TrimSpace(row.strs.observerID)))
		}
		observerGPS = s.db.gpsByPubkeysExact(ids)
	}

	// Now lock and merge into store
	s.mu.Lock()
	defer s.mu.Unlock()

	newMaxID := sinceID
	broadcastTxs := make(map[int]*StoreTx) // new or genuinely updated transmissions
	createdTxs := make(map[*StoreTx]bool)
	freshObsIDs := make(map[int]bool)
	updatedOldPaths := make(map[*StoreTx]string)
	hasNewNodes := false // track genuinely new node pubkeys
	var broadcastOrder []int

	// Hoist getCachedNodesAndPM() once before the observation loop to avoid
	// per-observation function calls (review item #1).
	// Hoist atomic graph.Load() out of the per-row loop too (PR #1208
	// carmack #1) — one Load per ingest call, not one per row.
	cachedGraph := s.graph.Load()

	// Decode-window tracking: resolved paths per-obs for broadcast/persist.
	var broadcastRP map[int][]*string // obsID → resolved path (for broadcast/persist)

	hopsSeen := make(map[string]bool) // reused across observations; cleared per use
	var propAdded []propObsRef        // #1111 M1: classified after the loop

	for _, r := range tempRows {
		if r.txID > newMaxID {
			newMaxID = r.txID
		}

		tx := s.byHash[r.hash]
		if tx != nil {
			tx.mergeRouteMask(r.routeMask)
		}
		if tx == nil {
			tx = &StoreTx{
				ID:          r.txID,
				RawHex:      r.rawHex,
				Hash:        r.hash,
				FirstSeen:   r.firstSeen,
				LatestSeen:  latestSeenForm(r.firstSeen),
				RouteType:   r.routeType,
				PayloadType: r.payloadType,
				DecodedJSON: r.decodedJSON,
				ScopeName:   r.scopeName,
			}
			s.byHash[r.hash] = tx
			createdTxs[tx] = true
			s.mergeRouteMaskOrQueue(tx, r.routeMask)
			// Oldest-first by first_seen: the tail, unless an ingestor
			// clock behind the others wrote an older first_seen (#2050).
			s.packets = insertByFirstSeen(s.packets, tx)
			s.byTxID[r.txID] = tx
			if r.txID > s.maxTxID {
				s.maxTxID = r.txID
			}
			if s.indexByNode(tx) {
				hasNewNodes = true
			}
			if tx.PayloadType != nil {
				pt := *tx.PayloadType
				// Append to maintain oldest-first order (matches Load ordering)
				// so GetChannelMessages reverse iteration stays correct
				s.byPayloadType[pt] = append(s.byPayloadType[pt], tx)
			}
			s.trackAdvertPubkey(tx)
			s.trackedBytes += rechargeTx(tx)

			if _, exists := broadcastTxs[r.txID]; !exists {
				broadcastTxs[r.txID] = tx
				broadcastOrder = append(broadcastOrder, r.txID)
			}
		}

		if r.obsID != nil {
			oid := *r.obsID
			dup, knownObserver := tx.lookupObservation(r.strs.observerID, r.pathJSON)
			if dup {
				continue
			}
			// A chunk may already have loaded this transmission while the
			// poller replays from the pre-load cursor. Only new observations
			// make it eligible for another broadcast, never the replay alone.
			if !createdTxs[tx] {
				if _, ok := updatedOldPaths[tx]; !ok {
					updatedOldPaths[tx] = tx.PathJSON
				}
				if _, ok := broadcastTxs[r.txID]; !ok {
					broadcastTxs[r.txID] = tx
					broadcastOrder = append(broadcastOrder, r.txID)
				}
			}
			freshObsIDs[oid] = true

			obs := &StoreObs{
				ID:             oid,
				TransmissionID: r.txID,
				SNR:            r.snr,
				RSSI:           r.rssi,
				Score:          r.score,
				PathJSON:       r.pathJSON,
				Timestamp:      normalizeTimestamp(r.obsTS),
				wireRoute:      wireRouteFromRawHex(r.obsRawHex),
				advertEv:       advertEvidenceFromRawHex(r.obsRawHex),
			}
			r.strs.apply(obs)

			// Relay-hop indexes: same input as Load (#158 follow-up).
			// Decode-window discipline: decode once, feed consumers, never
			// store on struct.
			s.indexObservationRelayHops(tx, r.resolvedPath, r.pathJSON, r.strs.observerID, cachedPM, hopsSeen, nil)
			// The live broadcast still shows the server's own resolution.
			var rpForBroadcast []*string
			if r.pathJSON != "" && r.pathJSON != "[]" && cachedPM != nil {
				rpForBroadcast = resolvePathForObs(r.pathJSON, r.strs.observerID, tx, cachedPM, cachedGraph)
			}
			// Stash rpForBroadcast for later broadcast/persist (keyed by obs ID)
			if rpForBroadcast != nil {
				if broadcastRP == nil {
					broadcastRP = make(map[int][]*string)
				}
				broadcastRP[*r.obsID] = rpForBroadcast
			}

			s.trackedBytes += tx.addObservation(obs, knownObserver)
			s.exitHint.observe(tx, len(tx.Observations)-1) // #1282
			s.autoSenders.observe(tx, obs, s.asRelays(tx)) // #1645, #1804
			tx.mergeObservedPathHashSize(r.pathJSON)
			propAdded = append(propAdded, propObsRef{tx, obs}) // #1111 M1
			s.observeNodeAnalyticsLiveLocked(obs.Timestamp)
			tx.raiseLatestSeen(obs.Timestamp)
			s.byObsID[oid] = obs
			if oid > s.maxObsID {
				s.maxObsID = oid
			}
			if r.strs.observerID != "" {
				s.addByObserver(r.strs.observerID, obs)
			}
			s.totalObs++
			s.trackedBytes += estimateStoreObsBytes(obs)
		}
	}

	s.propIngestObsLocked(cachedPM.propNodes(allNodes), propAdded)

	// Pick best observation for new transmissions
	for _, tx := range broadcastTxs {
		pickBestObservation(tx)
		s.trackedBytes += rechargeTx(tx)
	}

	// Incrementally update the path-hop index with new transmissions
	for _, tx := range broadcastTxs {
		if createdTxs[tx] {
			addTxToPathHopIndex(s.byPathHop, tx)
		} else if old := updatedOldPaths[tx]; old != tx.PathJSON {
			s.reindexTxPath(tx, old)
		}
	}
	if len(broadcastTxs) > 0 {
		s.invalidateRelayStatsCache()
	}

	// Incrementally update precomputed distance index with new transmissions
	if len(broadcastTxs) > 0 {
		pm := cachedPM
		nodeByPk, repeaterSet := distNodeMaps(allNodes)
		// Per-tx hop resolver: cache reused across txs, context rebound per
		// tx via setContext (#1197 perf fix).
		resolveHop, setContext := s.hopResolverPerTx(pm)
		for _, tx := range broadcastTxs {
			if !createdTxs[tx] {
				continue // existing records are replaced below, not appended
			}
			// Per-tx context (sender + observer + unambiguous-prefix anchors)
			// so resolveWithContext tiers 1 and 2 light up. See #1197.
			setContext(buildHopContextPubkeys(tx, pm))
			s.appendDistRecordsLocked(computeDistancesForTx(distInputOf(tx), nodeByPk, repeaterSet, resolveHop))
		}
	}
	var changedExisting []*StoreTx
	for tx, old := range updatedOldPaths {
		if tx.PathJSON != old {
			changedExisting = append(changedExisting, tx)
		}
	}
	if len(changedExisting) > 0 {
		s.updateDistanceIndexForTxs(changedExisting, pathNodeSnapshot{allNodes, cachedPM})
	}

	// Build broadcast maps (same shape as Node.js WS broadcast), one per observation.
	result := make([]map[string]interface{}, 0, len(broadcastOrder))
	for _, txID := range broadcastOrder {
		tx := broadcastTxs[txID]
		// Build decoded object with header.payloadTypeName for live.js
		decoded := map[string]interface{}{
			"header": map[string]interface{}{
				"payloadTypeName": resolvePayloadTypeName(tx.PayloadType),
			},
		}
		if tx.DecodedJSON != "" {
			// Raw pass-through, not the validated REST ChannelMessage
			// contract: decoded_json is unmarshalled and broadcast
			// verbatim, including any stored channelHashHex value, without
			// running it through normalizeChannelHashHex/setChannelHashHex
			// (cmd/server/channel_hash_hex.go). A malformed or lowercase
			// stored value that REST would suppress is emitted here as-is.
			// Consumers must not treat a WebSocket channelHashHex as
			// pre-validated REST evidence.
			var payload map[string]interface{}
			if json.Unmarshal([]byte(tx.DecodedJSON), &payload) == nil {
				decoded["payload"] = payload
			}
		}
		// For TRACE packets, decode the full packet to include path.hopsCompleted
		// so the frontend can distinguish completed vs remaining hops (#683).
		if tx.PayloadType != nil && *tx.PayloadType == PayloadTRACE && tx.RawHex != "" {
			if dp, err := DecodePacket(tx.RawHex, false); err == nil {
				decoded["path"] = dp.Path
			}
		}
		for _, obs := range tx.Observations {
			if !freshObsIDs[obs.ID] {
				continue
			}
			// Build the nested packet object (packets.js checks m.data.packet)
			pkt := map[string]interface{}{
				"id":                tx.ID,
				"raw_hex":           strOrNil(tx.RawHex),
				"hash":              strOrNil(tx.Hash),
				"first_seen":        strOrNil(tx.FirstSeen),
				"timestamp":         strOrNil(tx.FirstSeen),
				"route_type":        intPtrOrNil(tx.RouteType),
				"payload_type":      intPtrOrNil(tx.PayloadType),
				"decoded_json":      strOrNil(tx.DecodedJSON),
				"observer_id":       strOrNil(obs.ObserverID),
				"observer_name":     strOrNil(obs.ObserverName),
				"snr":               floatPtrOrNil(obs.SNR),
				"rssi":              floatPtrOrNil(obs.RSSI),
				"path_json":         strOrNil(obs.PathJSON),
				"direction":         strOrNil(obs.Direction),
				"observation_count": tx.ObservationCount,
				"scope_name":        storeScopeNameValue(support, tx.ScopeName),
			}
			if tx.PayloadType != nil && *tx.PayloadType == PayloadGRP_TXT {
				pkt["observed_path_hash_sizes"] = tx.observedPathHashSizes()
			}
			if f, ok := s.liveRelayFields(tx, obs, cachedPM); ok { // #2067
				f.putInto(pkt)
			}
			// Same entry-point area resolution as the REST channel message
			// list (annotateMessageAreas), applied live so a message
			// appended via WebSocket shows "Area:" immediately instead of
			// only after the next full reload. Only a unique_prefix match
			// with a known position sets it — never a guess.
			if entryPrefix := pathFirstHop(obs.PathJSON); entryPrefix != "" {
				if label, ok := s.resolveEntryPointAreaWithPM([]string{entryPrefix}, cachedPM); ok {
					pkt["area"] = label
				}
			} else if obs.ObserverID != "" && s.db != nil && s.config != nil && len(s.config.Areas) > 0 {
				// 0-hop (direct) reception: no relay path to resolve, but
				// the hearing station's own position is a reasonable
				// stand-in for "where this happened" -- same fallback as
				// annotateMessageAreas (routes.go), not extended to a
				// multi-hop path that just failed to resolve.
				pk := strings.ToLower(strings.TrimSpace(obs.ObserverID))
				if gps, ok := observerGPS[pk]; ok {
					if label, ok := AreaForPoint(gps[0], gps[1], s.config.Areas); ok {
						pkt["area"] = label
					}
				}
			}
			// Use decode-window resolved path for broadcast (never from struct)
			if broadcastRP != nil {
				if rp, ok := broadcastRP[obs.ID]; ok && rp != nil {
					pkt["resolved_path"] = rp
				}
			}
			// Broadcast map: top-level fields for live.js + nested packet for packets.js
			broadcastMap := make(map[string]interface{}, len(pkt)+2)
			for k, v := range pkt {
				broadcastMap[k] = v
			}
			broadcastMap["decoded"] = decoded
			broadcastMap["packet"] = pkt
			// #1552: the reception this frame reports, its observation's id
			// and own time. `id`, `timestamp` and `first_seen` stay the
			// transmission's id and first reception for the readers that
			// use them. Set after the top-level copy above, so they ride
			// only in data.packet (the object the Packets page reads): a
			// frame grows by one copy of them, not two.
			pkt["observation_id"] = obs.ID
			pkt["observation_timestamp"] = strOrNil(obs.Timestamp)
			result = append(result, broadcastMap)
		}
	}

	// Targeted cache invalidation: only clear caches affected by the ingested
	// data instead of wiping everything on every cycle (fixes #375).
	if len(result) > 0 {
		inv := cacheInvalidation{
			hasNewTransmissions: len(createdTxs) > 0,
			hasNewNodes:         hasNewNodes,
		}
		for _, tx := range broadcastTxs {
			if len(tx.Observations) > 0 {
				inv.hasNewObservations = true
			}
			if tx.PayloadType != nil && *tx.PayloadType == 5 {
				inv.hasChannelData = true
			}
			if tx.PathJSON != "" {
				inv.hasNewPaths = true
			}
			if inv.hasNewObservations && inv.hasChannelData && inv.hasNewPaths {
				break // all flags set, no need to continue
			}
		}
		s.invalidateCachesFor(inv)
	}

	// Per #1287 (Option 4): the server NEVER writes to the DB and
	// NEVER mutates the in-memory neighbor graph incrementally. The
	// ingestor owns neighbor_edges; recompNeighborGraph re-reads the
	// snapshot every 60s and atomic-swaps it into s.graph. We also no
	// longer persist resolved_path here — the ingestor (which already
	// sees every observation) owns that write too.
	_ = broadcastRP // resolved path is still computed in-memory (above) for live broadcast; no SQL write.
	// Count only transmissions newly admitted by this live ingest, not
	// startup loads, overlapping polls or observation-only updates (#1374).
	atomic.AddInt64(&s.insertCount, int64(len(createdTxs)))

	return result, newMaxID
}

// IngestNewObservations loads new observations for transmissions already in the
// store. This catches observations that arrive after IngestNewFromDB has already
// advanced past the transmission's ID (fixes #174).
// The returned cursor belongs to this exact read batch (not the loaded maximum).
// Any query, Scan or iteration failure leaves it at sinceObsID and merges nothing.
func (s *PacketStore) IngestNewObservations(sinceObsID, limit int) ([]map[string]interface{}, int) {
	support := currentScopeSupport(s.db)
	if limit <= 0 {
		limit = 500
	}

	// One snapshot of the optional-column flags for query AND Scan (ingestCols).
	cols := s.db.ingestCols()
	if s.ingestAfterColsHook != nil {
		s.ingestAfterColsHook()
	}
	var querySQL string
	obsRHCol2 := ""
	if cols.obsRawHex {
		obsRHCol2 = ", o.raw_hex"
	}
	// resolved_path feeds the relay-hop indexes as in Load (#158 follow-up).
	rpCol2 := ""
	if cols.resolvedPath {
		rpCol2 = ", o.resolved_path"
	}
	// #89: the transmission's current route_mask rides along with each new
	// observation so the live view converges with a cold load.
	routeMaskCol2, routeMaskJoin2 := "", ""
	if cols.routeMask {
		routeMaskCol2 = ", t.route_mask"
		routeMaskJoin2 = "\n\t\t\tLEFT JOIN transmissions t ON t.id = o.transmission_id"
	}
	if s.db.isV3() {
		querySQL = `SELECT o.id, o.transmission_id, obs.id, obs.name, COALESCE(obs.iata, ''), o.direction,
				o.snr, o.rssi, o.score, o.path_json, strftime('%Y-%m-%dT%H:%M:%fZ', o.timestamp, 'unixepoch')` + obsRHCol2 + rpCol2 + routeMaskCol2 + `
			FROM observations o
			LEFT JOIN observers obs ON obs.rowid = o.observer_idx` + routeMaskJoin2 + `
			WHERE o.id > ?
			ORDER BY o.id ASC
			LIMIT ?`
	} else {
		querySQL = `SELECT o.id, o.transmission_id, o.observer_id, o.observer_name, COALESCE(obs.iata, ''), o.direction,
				o.snr, o.rssi, o.score, o.path_json, o.timestamp` + obsRHCol2 + rpCol2 + routeMaskCol2 + `
			FROM observations o
			LEFT JOIN observers obs ON obs.id = o.observer_id` + routeMaskJoin2 + `
			WHERE o.id > ?
			ORDER BY o.id ASC
			LIMIT ?`
	}

	rows, err := s.db.conn.Query(querySQL, sinceObsID, limit)
	if err != nil {
		log.Printf("[store] ingest observations query error: %v", err)
		return nil, sinceObsID
	}
	defer rows.Close()
	if s.ingestAfterQueryHook != nil {
		s.ingestAfterQueryHook()
	}

	type obsRow struct {
		obsID        int
		txID         int
		strs         obsStrings // interned observer metadata (#489)
		snr, rssi    *float64
		score        *int
		pathJSON     string
		rawHex       string
		resolvedPath persistedRelayPath
		timestamp    string
		routeMask    sql.NullInt64
	}

	var obsRows []obsRow
	for rows.Next() {
		var oid, txID int
		var observerID, observerName, observerIATA, direction, pathJSON, ts sql.NullString
		var snr, rssi sql.NullFloat64
		var score lora.StoredScore // #1742: a bad score is no score, never a lost row
		var obsRawHex sql.NullString
		var resolvedPath sql.NullString
		var routeMask sql.NullInt64

		scanArgs3 := []interface{}{&oid, &txID, &observerID, &observerName, &observerIATA, &direction,
			&snr, &rssi, &score, &pathJSON, &ts}
		if cols.obsRawHex {
			scanArgs3 = append(scanArgs3, &obsRawHex)
		}
		if cols.resolvedPath {
			scanArgs3 = append(scanArgs3, &resolvedPath)
		}
		if cols.routeMask {
			scanArgs3 = append(scanArgs3, &routeMask)
		}
		if err := rows.Scan(scanArgs3...); err != nil {
			log.Printf("[store] ingest observations scan error: %v", err)
			return nil, sinceObsID
		}

		obsRows = append(obsRows, obsRow{
			obsID: oid,
			txID:  txID,
			// #489: interned while the rows are scanned, before s.mu is
			// taken below, so the merge never waits for the sharing pool
			// under the store lock.
			strs: s.obsStrPool.internObs(nullStrVal(observerID), nullStrVal(observerName),
				nullStrVal(observerIATA), nullStrVal(direction)),
			snr:          obsSNR(snr, rssi, direction.String),
			rssi:         obsRSSI(rssi, direction.String),
			score:        score.Ptr(),
			pathJSON:     nullStrVal(pathJSON),
			rawHex:       nullStrVal(obsRawHex),
			resolvedPath: decodePersistedRelayPath(nullStrVal(resolvedPath)), // outside s.mu
			timestamp:    nullStrVal(ts),
			routeMask:    routeMask,
		})
	}

	if err := rows.Err(); err != nil {
		log.Printf("[store] ingest observations rows error: %v", err)
		return nil, sinceObsID
	}
	if len(obsRows) == 0 {
		return nil, sinceObsID
	}
	// Advance over all successfully read rows, including already loaded or
	// intentionally non-resident transmissions, not only rows newly merged.
	newMaxObsID := obsRows[len(obsRows)-1].obsID
	rows.Close()
	metadata := s.snapshotPathNodes()
	s.refreshPropInactive()
	pm := metadata.pm

	s.mu.Lock()
	defer s.mu.Unlock()

	updatedTxs := make(map[int]*StoreTx)
	broadcastMaps := make([]map[string]interface{}, 0, len(obsRows))
	// Track newly created observations for persistence — only these should be
	// persisted, not all observations of each updated tx (fixes edge count inflation).
	var newObs []*StoreObs
	var obsRPMap map[int][]*string // obsID → resolved path (decode-window)

	// Hoist getCachedNodesAndPM() before the loop — same pattern as IngestNewFromDB (review fix #1).
	graphRef := s.graph.Load()

	hopsSeen := make(map[string]bool) // reused across observations; cleared per use

	for _, r := range obsRows {
		// Already ingested (e.g. by IngestNewFromDB in same cycle)
		if _, exists := s.byObsID[r.obsID]; exists {
			continue
		}

		tx := s.byTxID[r.txID]
		if tx == nil {
			continue // transmission not yet in store
		}
		tx.mergeRouteMask(r.routeMask)

		// Dedup by observer + path
		dup, knownObserver := tx.lookupObservation(r.strs.observerID, r.pathJSON)
		if dup {
			continue
		}

		obs := &StoreObs{
			ID:             r.obsID,
			TransmissionID: r.txID,
			SNR:            r.snr,
			RSSI:           r.rssi,
			Score:          r.score,
			PathJSON:       r.pathJSON,
			// obs.RawHex deliberately NOT stored: it duplicates the parent
			// tx.RawHex and enrichObs falls back to tx.RawHex when obs.RawHex
			// == "". Live-polled observations must not re-introduce the dup.
			Timestamp: normalizeTimestamp(r.timestamp),
			wireRoute: wireRouteFromRawHex(r.rawHex),
			advertEv:  advertEvidenceFromRawHex(r.rawHex),
		}
		r.strs.apply(obs)

		// Relay-hop indexes: same input as Load (#158 follow-up).
		// Decode-window discipline: decode, feed consumers, don't store on struct.
		s.indexObservationRelayHops(tx, r.resolvedPath, r.pathJSON, r.strs.observerID, pm, hopsSeen, nil)
		// The live broadcast still shows the server's own resolution (review item #2).
		var obsResolvedPath []*string
		if r.pathJSON != "" && r.pathJSON != "[]" && pm != nil {
			obsResolvedPath = resolvePathForObs(r.pathJSON, r.strs.observerID, tx, pm, graphRef)
		}
		// Stash for broadcast/persist
		if obsResolvedPath != nil {
			if obsRPMap == nil {
				obsRPMap = make(map[int][]*string)
			}
			obsRPMap[r.obsID] = obsResolvedPath
		}

		s.trackedBytes += tx.addObservation(obs, knownObserver)
		s.exitHint.observe(tx, len(tx.Observations)-1) // #1282
		s.autoSenders.observe(tx, obs, s.asRelays(tx)) // #1645, #1804
		tx.mergeObservedPathHashSize(r.pathJSON)
		s.observeNodeAnalyticsLiveLocked(obs.Timestamp)
		newObs = append(newObs, obs)
		tx.raiseLatestSeen(obs.Timestamp)
		s.byObsID[r.obsID] = obs
		if r.obsID > s.maxObsID {
			s.maxObsID = r.obsID
		}
		if r.strs.observerID != "" {
			s.addByObserver(r.strs.observerID, obs)
		}
		s.totalObs++
		s.trackedBytes += estimateStoreObsBytes(obs)
		updatedTxs[r.txID] = tx

		decoded := map[string]interface{}{
			"header": map[string]interface{}{
				"payloadTypeName": resolvePayloadTypeName(tx.PayloadType),
			},
		}
		if tx.DecodedJSON != "" {
			var payload map[string]interface{}
			if json.Unmarshal([]byte(tx.DecodedJSON), &payload) == nil {
				decoded["payload"] = payload
			}
		}
		// For TRACE packets, decode the full packet to include path.hopsCompleted
		// so the frontend can distinguish completed vs remaining hops (#683).
		if tx.PayloadType != nil && *tx.PayloadType == PayloadTRACE && tx.RawHex != "" {
			if dp, err := DecodePacket(tx.RawHex, false); err == nil {
				decoded["path"] = dp.Path
			}
		}

		pkt := map[string]interface{}{
			"id":                tx.ID,
			"raw_hex":           strOrNil(tx.RawHex),
			"hash":              strOrNil(tx.Hash),
			"first_seen":        strOrNil(tx.FirstSeen),
			"timestamp":         strOrNil(tx.FirstSeen),
			"route_type":        intPtrOrNil(tx.RouteType),
			"payload_type":      intPtrOrNil(tx.PayloadType),
			"decoded_json":      strOrNil(tx.DecodedJSON),
			"observer_id":       strOrNil(obs.ObserverID),
			"observer_name":     strOrNil(obs.ObserverName),
			"snr":               floatPtrOrNil(obs.SNR),
			"rssi":              floatPtrOrNil(obs.RSSI),
			"path_json":         strOrNil(obs.PathJSON),
			"direction":         strOrNil(obs.Direction),
			"observation_count": tx.ObservationCount,
			"scope_name":        storeScopeNameValue(support, tx.ScopeName),
		}
		if tx.PayloadType != nil && *tx.PayloadType == PayloadGRP_TXT {
			pkt["observed_path_hash_sizes"] = tx.observedPathHashSizes()
		}
		if f, ok := s.liveRelayFields(tx, obs, pm); ok { // #2067
			f.putInto(pkt)
		}
		// Same live entry-point area resolution as IngestNewFromDB above --
		// see the comment there.
		if entryPrefix := pathFirstHop(obs.PathJSON); entryPrefix != "" {
			if label, ok := s.resolveEntryPointAreaWithPM([]string{entryPrefix}, pm); ok {
				pkt["area"] = label
			}
		}
		// Use decode-window resolved path for broadcast
		if obsRPMap != nil {
			if rp, ok := obsRPMap[obs.ID]; ok && rp != nil {
				pkt["resolved_path"] = rp
			}
		}
		broadcastMap := make(map[string]interface{}, len(pkt)+2)
		for k, v := range pkt {
			broadcastMap[k] = v
		}
		broadcastMap["decoded"] = decoded
		broadcastMap["packet"] = pkt
		// #1552: the reception, only in data.packet (see IngestNewFromDB).
		pkt["observation_id"] = obs.ID
		pkt["observation_timestamp"] = strOrNil(obs.Timestamp)
		broadcastMaps = append(broadcastMaps, broadcastMap)
	}

	if len(newObs) > 0 && s.prop != nil { // #1111 M1
		added := make([]propObsRef, 0, len(newObs))
		for _, o := range newObs {
			if tx := s.byTxID[o.TransmissionID]; tx != nil {
				added = append(added, propObsRef{tx, o})
			}
		}
		s.propIngestObsLocked(pm.propNodes(metadata.nodes), added)
	}

	// Re-pick best observation for updated transmissions and update the
	// path-hop index if the path changed.
	oldPaths := make(map[int]string, len(updatedTxs))
	for txID, tx := range updatedTxs {
		oldPaths[txID] = tx.PathJSON
	}
	for _, tx := range updatedTxs {
		pickBestObservation(tx)
		s.trackedBytes += rechargeTx(tx)
	}
	pathHopMutated := false
	for txID, tx := range updatedTxs {
		if tx.PathJSON != oldPaths[txID] {
			s.reindexTxPath(tx, oldPaths[txID])
			// #1164: coalesce — one invalidate after the loop, not per-tx.
			pathHopMutated = true
		}
	}
	if pathHopMutated {
		s.invalidateRelayStatsCache()
	}

	// Check if any paths changed (used for distance update and cache invalidation).
	hasPathChanges := false
	var changedTxs []*StoreTx
	for txID, tx := range updatedTxs {
		if tx.PathJSON != oldPaths[txID] {
			hasPathChanges = true
			changedTxs = append(changedTxs, tx)
		}
	}
	if len(changedTxs) > 0 {
		s.updateDistanceIndexForTxs(changedTxs, metadata)
	}

	if len(updatedTxs) > 0 {
		// Targeted cache invalidation: new observations always affect RF
		// analytics; topology/distance/subpath caches only if paths changed.
		// Channel and hash caches are unaffected by observation-only ingestion.
		s.invalidateCachesFor(cacheInvalidation{
			hasNewObservations: true,
			hasNewPaths:        hasPathChanges,
		})
	}

	// Per #1287 (Option 4): server never writes to the DB and never
	// mutates the in-memory neighbor graph incrementally — the
	// ingestor owns both. recompNeighborGraph re-reads the snapshot
	// every 60s and atomic-swaps into s.graph.
	_ = obsRPMap // resolved path stays in-memory for broadcast; no SQL write.
	_ = newObs
	_ = pm
	_ = graphRef

	return broadcastMaps, newMaxObsID
}

// reindexTxPath moves tx in the path-hop index after its best
// path changed from oldPath to tx.PathJSON (pickBestObservation, which also
// parsed it into tx.parsedPath). The caller invalidates the relay-stats cache once for
// a batch. Must hold s.mu for writing.
func (s *PacketStore) reindexTxPath(tx *StoreTx, oldPath string) {
	oldHops := parsePathJSON(oldPath)
	// Remove old path-hop index entries using old hops.
	// Resolved pubkey entries are managed via resolvedPubkeyIndex, not byPathHop.
	if len(oldHops) > 0 {
		saved, savedFlag := tx.parsedPath, tx.pathParsed
		tx.parsedPath, tx.pathParsed = oldHops, true
		removeTxFromPathHopIndex(s.byPathHop, tx, s.sharedIndexSlices())
		tx.parsedPath, tx.pathParsed = saved, savedFlag
	}
	// pickBestObservation already parsed the new path into tx.parsedPath.
	addTxToPathHopIndex(s.byPathHop, tx)
}

// MaxTransmissionID returns the highest transmission ID in the store.
func (s *PacketStore) MaxTransmissionID() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.maxTxID
}

// MaxObservationID returns the highest observation ID in the store.
func (s *PacketStore) MaxObservationID() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.maxObsID
}

// --- Internal filter/query helpers ---

// filterPackets applies PacketQuery filters to the in-memory packet list.
// packetFilters holds only immutable DB-derived filter state. Prepare it before
// taking s.mu: even a cold region/area cache or a node-name lookup can wait
// for SQLite's connection pool.
type packetFilters struct {
	regionObservers map[string]bool
	areaNodes       map[string]bool
	nodePK          string
}

func (s *PacketStore) preparePacketFilters(q PacketQuery) packetFilters {
	var f packetFilters
	if q.Region != "" {
		f.regionObservers = s.resolveRegionObservers(q.Region)
	}
	if q.Area != "" {
		f.areaNodes = s.packetAreaNodes(q)
	}
	if q.Node != "" {
		f.nodePK = s.db.resolveNodePubkey(q.Node)
	}
	return f
}

// filterPackets is retained for package-local callers. No caller may hold
// s.mu while preparing DB-derived filters; production entry points use the
// prepared variant below and take their lock around that variant only.
func (s *PacketStore) filterPackets(q PacketQuery) []*StoreTx {
	return s.filterPacketsPrepared(q, s.preparePacketFilters(q))
}

func (s *PacketStore) filterPacketsPrepared(q PacketQuery, f packetFilters) []*StoreTx {
	// #1023: hidden identities' adverts and ANON_REQs are left out of every
	// path below; nil (one pointer test per packet) when nothing is hidden.
	// The scan below tests hidden.hidesTx inline over these copies.
	hidden := s.hiddenPredicateLocked()
	var hiddenTx txIDSet
	hiddenFrom := 0
	if hidden != nil {
		hiddenTx, hiddenFrom = hidden.snap.tx, hidden.from
	}
	// Fast path: single-key index lookups
	if q.Hash != "" && q.Type == nil && q.ExcludeTypes == 0 && q.Route == nil && q.Observer == "" &&
		q.Region == "" && q.Area == "" && q.Node == "" && q.Channel == "" && q.Since == "" && q.Until == "" {
		h := strings.ToLower(q.Hash)
		tx := s.byHash[h]
		if tx == nil || hidden.hidesTx(tx) {
			return nil
		}
		return []*StoreTx{tx}
	}
	if q.Observer != "" && q.Type == nil && q.ExcludeTypes == 0 && q.Route == nil &&
		q.Region == "" && q.Area == "" && q.Node == "" && q.Channel == "" && q.Hash == "" && q.Since == "" && q.Until == "" {
		return hidden.filter(s.transmissionsForObserver(q.Observer, nil))
	}

	// Pre-compute filter parameters outside the hot loop.
	var (
		filterType  int
		hasType     bool
		filterRoute int
		hasRoute    bool
		filterHash  string
		hasSince    = q.Since != ""
		hasUntil    = q.Until != ""
	)
	if q.Type != nil {
		hasType = true
		filterType = *q.Type
	}
	if q.Route != nil {
		hasRoute = true
		filterRoute = *q.Route
	}
	if q.Hash != "" {
		filterHash = strings.ToLower(q.Hash)
	}
	filterChannel := q.Channel

	// Pre-compute observer set for observer filter.
	var observerSet map[string]bool
	if q.Observer != "" {
		ids := strings.Split(q.Observer, ",")
		observerSet = make(map[string]bool, len(ids))
		for _, id := range ids {
			observerSet[strings.TrimSpace(id)] = true
		}
	}

	// Pre-compute region observer set.
	regionObservers := f.regionObservers
	if regionObservers != nil && len(regionObservers) == 0 {
		return nil
	}

	// Pre-compute area node set.
	areaNodes := f.areaNodes

	// Pre-compute node filter parameters.
	nodePK := f.nodePK
	var nodeHashSet map[string]bool
	hasNode := q.Node != ""
	if hasNode {
		indexed := s.byNode[nodePK]
		nodeHashSet = make(map[string]bool, len(indexed))
		for _, tx := range indexed {
			nodeHashSet[tx.Hash] = true
		}
	}

	// Determine the source slice. Use index-based source when only node
	// filter is active and an index exists.
	source := s.packets
	if hasNode && !hasType && q.ExcludeTypes == 0 && !hasRoute && q.Observer == "" &&
		filterHash == "" && !hasSince && !hasUntil && q.Region == "" && q.Area == "" && filterChannel == "" {
		if indexed, ok := s.byNode[nodePK]; ok {
			return hidden.filter(indexed)
		}
	}
	// Single-pass filter: apply all predicates in one scan.
	results := filterTxSlice(source, func(tx *StoreTx) bool {
		// Data integrity: exclude legacy rows missing hash or timestamp (#871)
		if tx.Hash == "" || tx.FirstSeen == "" {
			return false
		}
		if hidden != nil && (hiddenTx.has(tx.ID) || (tx.ID > hiddenFrom && hidden.hidesUncovered(tx))) {
			return false
		}
		if hasType && (tx.PayloadType == nil || *tx.PayloadType != filterType) {
			return false
		}
		if q.ExcludeTypes.excludes(tx.PayloadType) {
			return false
		}
		if hasRoute && (tx.RouteType == nil || *tx.RouteType != filterRoute) {
			return false
		}
		if filterHash != "" && tx.Hash != filterHash {
			return false
		}
		// #1692: the first time heard, compared as SQLite compares
		// first_seen (buildTransmissionWhere).
		if hasSince && tx.FirstSeen <= q.Since {
			return false
		}
		if hasUntil && tx.FirstSeen >= q.Until {
			return false
		}
		if observerSet != nil {
			found := false
			for _, obs := range tx.Observations {
				if observerSet[obs.ObserverID] {
					found = true
					break
				}
			}
			if !found {
				return false
			}
		}
		if regionObservers != nil {
			found := false
			for _, obs := range tx.Observations {
				if regionObservers[obs.ObserverID] {
					found = true
					break
				}
			}
			if !found {
				return false
			}
		}
		if areaNodes != nil {
			// Only ADVERT packets carry the originator pubkey (public_key/pubKey).
			// All other packet types (GRP_TXT, TXT_MSG, REQ, …) have encrypted
			// senders so pk == "" and are excluded when an area filter is active.
			d := tx.ParsedDecoded()
			pk, _ := d["public_key"].(string)
			if pk == "" {
				pk, _ = d["pubKey"].(string)
			}
			if pk == "" || !areaNodes[pk] {
				return false
			}
		}
		if hasNode {
			if !nodeHashSet[tx.Hash] {
				return false
			}
		}
		if filterChannel != "" {
			if !packetMatchesChannel(tx, filterChannel) {
				return false
			}
		}
		return true
	})

	return results
}

// packetMatchesChannel returns true if the transmission's decoded payload
// matches the requested channel filter (#812). The filter accepts either a
// plaintext channel name (e.g. "public", "#test") matching decoded.channel,
// or "enc_<HEX>" matching the channelHashHex of an undecryptable GRP_TXT.
func packetMatchesChannel(tx *StoreTx, filterChannel string) bool {
	if tx.PayloadType == nil || *tx.PayloadType != 5 {
		return false
	}
	if tx.DecodedJSON == "" {
		return false
	}
	d := tx.ParsedDecoded()
	if d == nil {
		return false
	}
	if ch, ok := d["channel"].(string); ok && ch != "" {
		if ch == filterChannel {
			return true
		}
	}
	if strings.HasPrefix(filterChannel, "enc_") {
		if hex, ok := d["channelHashHex"].(string); ok && hex != "" {
			if "enc_"+hex == filterChannel {
				return true
			}
		}
	}
	return false
}

// transmissionsForObserver returns unique transmissions for an observer.
func (s *PacketStore) transmissionsForObserver(observerIDs string, from []*StoreTx) []*StoreTx {
	ids := strings.Split(observerIDs, ",")
	idSet := make(map[string]bool, len(ids))
	for i, id := range ids {
		ids[i] = strings.TrimSpace(id)
		idSet[ids[i]] = true
	}
	if from != nil {
		return filterTxSlice(from, func(tx *StoreTx) bool {
			for _, obs := range tx.Observations {
				if idSet[obs.ObserverID] {
					return true
				}
			}
			return false
		})
	}
	// Use byObserver index: union transmissions for all IDs
	seen := make(map[int]bool)
	var result []*StoreTx
	for _, id := range ids {
		for _, obs := range s.byObserver[id] {
			if seen[obs.TransmissionID] {
				continue
			}
			seen[obs.TransmissionID] = true
			tx := s.byTxID[obs.TransmissionID]
			if tx != nil {
				result = append(result, tx)
			}
		}
	}
	return result
}

// resolveRegionObservers returns a set of observer IDs for a given IATA region.
// Results are cached for 30 seconds to avoid repeated DB queries. The query
// runs outside regionObsMu (#583): a cold region does not hold up requests
// for other regions, and concurrent misses for one region share one query
// (singleflight). Nil means deliberately unfiltered; an empty non-nil set
// means no matching observers. Failed lookups fail closed and are not cached
// in this mapping cache (derived analytics retain their existing TTL).
// Uses its own mutex (regionObsMu) so callers holding s.mu won't deadlock.
func (s *PacketStore) resolveRegionObservers(region string) map[string]bool {
	m, _ := s.resolveRegionObserversResult(region)
	return m
}

// The error-bearing form distinguishes a failed lookup from a successful empty
// selection. Legacy best-effort callers intentionally return empty on failure,
// never global data; this mapping retries failed lookups on its next call.
func (s *PacketStore) resolveRegionObserversResult(region string) (map[string]bool, error) {
	codes := normalizeRegionCodes(region)
	if len(codes) == 0 {
		return nil, nil
	}
	region = strings.Join(codes, ",")
	if m, ok := s.cachedRegionObs(region); ok {
		return m, nil
	}
	v, err, _ := s.regionObsLoad.Do(region, func() (interface{}, error) {
		if m, ok := s.cachedRegionObs(region); ok {
			return m, nil // a flight that ended after our miss stored it
		}
		ids, err := s.db.GetObserverIdsForRegion(region)
		if err != nil {
			return nil, err
		}
		m := make(map[string]bool, len(ids))
		for _, id := range ids {
			m[id] = true
		}
		s.regionObsMu.Lock()
		s.regionObsWindowLocked()
		s.evictRegionObsLocked(region) // bound the map before a new key (#370)
		s.regionObsCache[region] = m
		s.regionObsMu.Unlock()
		return m, nil
	})
	if err != nil {
		return map[string]bool{}, err
	}
	return v.(map[string]bool), nil
}

// cachedRegionObs returns the cached observer set for region, if any.
func (s *PacketStore) cachedRegionObs(region string) (map[string]bool, bool) {
	s.regionObsMu.Lock()
	defer s.regionObsMu.Unlock()
	s.regionObsWindowLocked()
	m, ok := s.regionObsCache[region]
	return m, ok
}

// regionObsWindowLocked starts a new 30 s cache window when the current one
// expired: every region is queried again. Caller holds regionObsMu.
func (s *PacketStore) regionObsWindowLocked() {
	if s.regionObsCache == nil || time.Since(s.regionObsCacheTime) >= 30*time.Second {
		s.regionObsCache = make(map[string]map[string]bool)
		s.regionObsCacheTime = time.Now()
	}
}

// resolveEntryPointArea approximates a sender's area from their entry-point
// repeater(s): for each candidate path[0] prefix, only a unique_prefix
// match (exactly one node in the prefix map, same discipline as
// handleResolveHops) with a known position is trusted — an ambiguous
// prefix is skipped rather than guessed. Returns ok=false if no prefix
// resolves this way, the resolved node has no position, or areas aren't
// configured. Lives on PacketStore (not Server) so both the REST message
// list (via (*Server).resolveEntryPointArea, which just delegates here)
// and the live WebSocket broadcast path can reuse the exact same
// resolution — a store method has everything it needs (config, prefix
// map) without reaching back out to *Server.
func (s *PacketStore) resolveEntryPointArea(prefixes []string) (label string, ok bool) {
	if s == nil || s.config == nil || len(s.config.Areas) == 0 || len(prefixes) == 0 {
		return "", false
	}
	_, pm := s.getCachedNodesAndPM()
	return s.resolveEntryPointAreaWithPM(prefixes, pm)
}

// Store-locked ingest callers pass the node snapshot prepared before locking.
func (s *PacketStore) resolveEntryPointAreaWithPM(prefixes []string, pm *prefixMap) (label string, ok bool) {
	if s == nil || s.config == nil || len(s.config.Areas) == 0 {
		return "", false
	}
	if pm == nil {
		return "", false
	}
	for _, prefix := range prefixes {
		candidates, found := pm.m[strings.ToLower(prefix)]
		if !found || len(candidates) != 1 {
			continue
		}
		ni := candidates[0]
		if !ni.HasGPS {
			continue
		}
		if label, ok := AreaForPoint(ni.Lat, ni.Lon, s.config.Areas); ok {
			return label, true
		}
	}
	return "", false
}

// resolveAreaNodes returns a set of node pubkeys whose GPS coordinates fall
// inside the named area polygon. Returns nil if the area key is not in config.
// Results are cached per-key for 30 seconds. Uses its own RWMutex so callers
// holding s.mu won't deadlock.
func (s *PacketStore) resolveAreaNodes(areaKey string) map[string]bool {
	// #740 M2: a key with a DAGI selection (nodeScopeKey) is the area's
	// set ANDed with the selection's.
	if area, sel, ok := splitNodeScopeKey(areaKey); ok {
		return s.scopeNodes(area, sel, s.dagiSnapshot())
	}
	if s.config == nil || s.config.Areas == nil {
		return nil
	}
	entry, ok := s.config.Areas[areaKey]
	if !ok {
		return nil
	}

	// Fast path: serve from cache if the per-key TTL is still valid.
	s.areaNodeMu.RLock()
	if t, ok := s.areaNodeCacheTimes[areaKey]; ok && time.Since(t) < 30*time.Second {
		m := s.areaNodeCache[areaKey]
		s.areaNodeMu.RUnlock()
		return m
	}
	s.areaNodeMu.RUnlock()

	// Slow path: query the DB outside any lock, then write back under Lock.
	m := areaMemberSet(s.db, entry)

	s.areaNodeMu.Lock()
	// Re-check in case another goroutine already refreshed while we queried.
	if t, ok := s.areaNodeCacheTimes[areaKey]; !ok || time.Since(t) >= 30*time.Second {
		s.areaNodeCache[areaKey] = m
		s.areaNodeCacheTimes[areaKey] = time.Now()
	} else {
		m = s.areaNodeCache[areaKey]
	}
	s.areaNodeMu.Unlock()
	return m
}

// areaMemberSet returns the pubkeys of positioned nodes inside entry, or nil
// when there are none (or the lookup fails) — nil means "no area filter".
// Shared by the store's cached resolveAreaNodes and the store-less handler
// path so both SQL and in-memory queries see one membership contract.
func areaMemberSet(db *DB, entry AreaEntry) map[string]bool {
	pks, err := db.GetNodePubkeysInArea(entry)
	if err != nil || len(pks) == 0 {
		return nil
	}
	m := make(map[string]bool, len(pks))
	for _, pk := range pks {
		m[pk] = true
	}
	return m
}

// iataMatchesRegion returns true if iata matches any of the comma-separated
// region codes in regionParam. Comparison is case-insensitive and trim-tolerant.
// Empty iata never matches; empty regionParam never matches.
//
// #804: shared helper used by analytics to attribute transmissions to a node's
// HOME region (derived from observers that hear its zero-hop direct adverts)
// rather than to the observer that happened to relay a packet.
func iataMatchesRegion(iata, regionParam string) bool {
	if iata == "" || regionParam == "" {
		return false
	}
	codes := normalizeRegionCodes(regionParam)
	if len(codes) == 0 {
		return false
	}
	got := strings.TrimSpace(strings.ToUpper(iata))
	if got == "" {
		return false
	}
	for _, c := range codes {
		if c == got {
			return true
		}
	}
	return false
}

// observerIATAs returns observer id → normalised IATA. The observers table
// is small (≪ packets), so a single DB read is acceptable; resolveRegionObservers
// does similar. Callers read it before taking s.mu (no SQL under the lock).
func (s *PacketStore) observerIATAs() map[string]string {
	obsIATA := make(map[string]string, 64)
	if s.db != nil {
		if observers, err := s.db.GetObservers(); err == nil {
			for _, o := range observers {
				if o.IATA != nil && *o.IATA != "" {
					obsIATA[o.ID] = strings.TrimSpace(strings.ToUpper(*o.IATA))
				}
			}
		}
	}
	return obsIATA
}

// advertPubKey is the originator key in an ADVERT's decoded JSON.
type advertPubKey struct {
	PubKey    string `json:"pubKey"`
	PublicKey string `json:"public_key"`
}

// homeRegionTally counts one node's direct hearings per region: verified
// ones (the observation's own frame) and legacy fallback ones (no frame,
// path_json '[]').
type homeRegionTally struct {
	verified, fallback map[string]int
}

// computeNodeHomeRegions returns a pubkey → IATA map deriving each node's
// HOME region from ADVERT observations heard directly from the originator's
// own transmission (#804). Each observation is classified by its own frame
// (packetpath.ClassifyAdvert, #488): hash count 0 on FLOOD, TRANSPORT_FLOOD
// or DIRECT is direct; a TRANSPORT_DIRECT {0,0} contact re-share locates the
// sharing companion, not the advertised node, and never counts. The
// transmission's first-copy frame does not decide for its other
// observations, since every copy shares the content hash.
//
// An observation without a frame of its own (a legacy row) counts an
// explicit '[]' path only as fallback: it places a node that has no verified
// direct hearing anywhere and never outranks one. A missing path is unknown.
// Among the chosen tier the most-observed region wins, ties go to the
// lexically smallest code.
//
// It reads only the locked store and an immutable observer snapshot prepared
// before taking s.mu; caller holds s.mu (read or write). Returns an empty
// map (not nil) if no observers are loaded or no node has direct evidence.
func (s *PacketStore) computeNodeHomeRegions(obsIATA map[string]string) map[string]string {
	if len(obsIATA) == 0 {
		return map[string]string{}
	}
	per := make(map[string]*homeRegionTally, 256)

	for _, tx := range s.packets {
		if tx.PayloadType == nil || *tx.PayloadType != PayloadADVERT || tx.DecodedJSON == "" {
			continue
		}
		var t *homeRegionTally
		for _, obs := range tx.Observations {
			iata := obsIATA[obs.ObserverID]
			if iata == "" {
				continue
			}
			h := obs.advertHearing()
			if h.Kind != packetpath.AdvertDirect {
				continue
			}
			if t == nil {
				// Decode the key only for adverts with direct evidence.
				var d advertPubKey
				if json.Unmarshal([]byte(tx.DecodedJSON), &d) != nil {
					break
				}
				pk := d.PubKey
				if pk == "" {
					pk = d.PublicKey
				}
				if pk == "" {
					break
				}
				if t = per[pk]; t == nil {
					t = &homeRegionTally{}
					per[pk] = t
				}
			}
			counts := &t.fallback
			if h.Verified {
				counts = &t.verified
			}
			if *counts == nil {
				*counts = map[string]int{}
			}
			(*counts)[iata]++
		}
	}

	out := make(map[string]string, len(per))
	for pk, t := range per {
		counts := t.verified
		if len(counts) == 0 {
			counts = t.fallback
		}
		var bestIATA string
		bestCount := 0
		for iata, n := range counts {
			if n > bestCount || (n == bestCount && iata < bestIATA) {
				bestCount = n
				bestIATA = iata
			}
		}
		if bestIATA != "" {
			out[pk] = bestIATA
		}
	}
	return out
}

// obsTx is an observation's transmission with the fields of it that the
// content-hash migration (#215) rewrites under s.mu.Lock while HTTP is
// served, copied when it was resolved (#470). The fields enrichObsWithTx
// reads off tx itself (raw hex, payload type, decoded JSON) do not change
// once the transmission is in the store. tx is nil once it was evicted.
type obsTx struct {
	tx        *StoreTx
	hash      string
	routeType *int
}

// snapObsTx copies tx's migrated fields. Caller holds s.mu.
func snapObsTx(tx *StoreTx) obsTx {
	if tx == nil {
		return obsTx{}
	}
	return obsTx{tx: tx, hash: tx.Hash, routeType: tx.RouteType}
}

// enrichObsWithTx is enrichObs with the transmission already resolved by
// the caller, instead of looking it up in s.byTxID here. #1830: s.byTxID is
// guarded by s.mu (writes from ingest/eviction); reading it without holding
// at least RLock races with those writers — Go maps can panic with
// "concurrent map read and map write" during a rehash, not just fail under
// -race. Callers that need to read byTxID after releasing their RLock (to
// keep JSON decode / enrichment off the hot lock, per #1481) should resolve
// each observation's transmission (snapObsTx) during their RLock-held
// snapshot and pass it in here.
//
// hops is the request's hidden-hop predicate (#1023 M2), taken once by the
// caller (hiddenHopPredicate allocates when hiding is configured), not
// once per observation.
func (s *PacketStore) enrichObsWithTx(obs *StoreObs, t obsTx, hops *hiddenPredicate) map[string]interface{} {
	m := enrichObsFields(obs, t)
	if rp := s.fetchResolvedPathForObs(obs.ID); rp != nil {
		m["resolved_path"] = hops.redactPath(rp)
	}
	return m
}

// enrichObsFields is SQL-free. The caller must snapshot the transmission's
// migrated hash/route and obs.TransmissionID under s.mu (#475).
func enrichObsFields(obs *StoreObs, t obsTx) map[string]interface{} {
	m := map[string]interface{}{
		"id":            obs.ID,
		"timestamp":     strOrNil(obs.Timestamp),
		"observer_id":   strOrNil(obs.ObserverID),
		"observer_name": strOrNil(obs.ObserverName),
		"observer_iata": strOrNil(obs.ObserverIATA),
		"direction":     strOrNil(obs.Direction),
		"snr":           floatPtrOrNil(obs.SNR),
		"rssi":          floatPtrOrNil(obs.RSSI),
		"score":         intPtrOrNil(obs.Score),
		"path_json":     strOrNil(obs.PathJSON),
	}
	if tx := t.tx; tx != nil {
		m["hash"] = strOrNil(t.hash)
		// raw_hex comes from the transmission (#881). obs.RawHex is no longer
		// retained when loading/ingesting the store — it duplicated this exact
		// value (same content hash ⇒ same frame) and at ~10.6 observations/tx
		// wasted ~98MB on a live ~1.7M-observation store. The obs.RawHex branch
		// stays for callers that build a StoreObs from a response map.
		if obs.RawHex != "" {
			m["raw_hex"] = obs.RawHex
		} else {
			m["raw_hex"] = strOrNil(tx.RawHex)
		}
		m["payload_type"] = intPtrOrNil(tx.PayloadType)
		m["route_type"] = intPtrOrNil(t.routeType)
		m["decoded_json"] = strOrNil(tx.DecodedJSON)
	}

	return m
}

// --- Conversion helpers ---

// txToMap converts a StoreTx to the map shape matching scanTransmissionRow output.
func txToMap(tx *StoreTx, includeObservations ...bool) map[string]interface{} {
	m := map[string]interface{}{
		"id":                tx.ID,
		"raw_hex":           strOrNil(tx.RawHex),
		"hash":              strOrNil(tx.Hash),
		"first_seen":        strOrNil(tx.FirstSeen),
		"timestamp":         strOrNil(tx.FirstSeen),
		"route_type":        intPtrOrNil(tx.RouteType),
		"payload_type":      intPtrOrNil(tx.PayloadType),
		"decoded_json":      strOrNil(tx.DecodedJSON),
		"observation_count": tx.ObservationCount,
		"observer_id":       strOrNil(tx.ObserverID),
		"observer_name":     strOrNil(tx.ObserverName),
		"observer_iata":     strOrNil(tx.ObserverIATA),
		"snr":               floatPtrOrNil(tx.SNR),
		"rssi":              floatPtrOrNil(tx.RSSI),
		"path_json":         strOrNil(tx.PathJSON),
		"direction":         strOrNil(tx.Direction),
		"scope_name":        strOrNil(tx.ScopeName),
	}
	// Locally decrypted channel messages are loaded through /api/packets,
	// not /api/channels/{hash}/messages. Carry the same aggregate evidence on
	// that packet shape so both flows render the same observed-path label.
	if tx.PayloadType != nil && *tx.PayloadType == PayloadGRP_TXT {
		m["observed_path_hash_sizes"] = tx.observedPathHashSizes()
	}
	// Include parsed path array to match Node.js output shape
	if hops := txGetParsedPath(tx); len(hops) > 0 {
		m["_parsedPath"] = hops
	} else {
		m["_parsedPath"] = nil
	}
	// Only build observation sub-maps when caller requests them (avoids allocations that get stripped)
	if len(includeObservations) > 0 && includeObservations[0] {
		obs := make([]map[string]interface{}, 0, len(tx.Observations))
		for _, o := range heardOrder(tx.Observations) {
			om := map[string]interface{}{
				"id":            o.ID,
				"observer_id":   strOrNil(o.ObserverID),
				"observer_name": strOrNil(o.ObserverName),
				"observer_iata": strOrNil(o.ObserverIATA),
				"snr":           floatPtrOrNil(o.SNR),
				"rssi":          floatPtrOrNil(o.RSSI),
				"path_json":     strOrNil(o.PathJSON),
				"timestamp":     strOrNil(o.Timestamp),
				"direction":     strOrNil(o.Direction),
			}
			obs = append(obs, om)
		}
		m["observations"] = obs
	}
	return m
}

// txToMapDeferredRP builds response fields and lookup inputs while s.mu is
// held. The jobs run only after unlocking. No mutable StoreTx is read by them.
func (s *PacketStore) txToMapDeferredRP(tx *StoreTx, jobs *[]resolvedPathJob, includeObservations ...bool) map[string]interface{} {
	m := txToMap(tx, includeObservations...)
	m["scope_name"] = storeScopeNameValue(currentScopeSupport(s.db), tx.ScopeName)
	*jobs = append(*jobs, resolvedPathJob{forTx: true, txID: tx.ID, observations: slices.Clone(tx.Observations), set: func(rp []*string) { m["resolved_path"] = rp }})
	// Also add resolved_path to observation sub-maps if present
	if len(includeObservations) > 0 && includeObservations[0] {
		if obsList, ok := m["observations"].([]map[string]interface{}); ok {
			for _, om := range obsList { // in heardOrder, not tx.Observations' order
				id, _ := om["id"].(int)
				*jobs = append(*jobs, resolvedPathJob{obsID: id, set: func(rp []*string) { om["resolved_path"] = rp }})
			}
		}
	}
	return m
}

func strOrNil(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

// raiseLatestSeen moves LatestSeen up to ts, a reception time, in
// latestSeenForm (#1578). An equal ts is taken too: the reception's string
// then backs LatestSeen, and the copy latestSeenForm made of first_seen is
// not kept. Caller holds s.mu for writing.
func (tx *StoreTx) raiseLatestSeen(ts string) {
	if ts = latestSeenForm(ts); ts >= tx.LatestSeen {
		tx.LatestSeen = ts
	}
}

// latestSeenForm returns a transmission time in the form the store's
// observation times have ("2006-01-02T15:04:05.000Z", what
// strftime('%Y-%m-%dT%H:%M:%fZ') renders), so LatestSeen holds one form.
// first_seen is written in whole seconds ("…:05Z"); without this a
// transmission heard only in the second of its first_seen kept "…:05Z",
// which as a string is newer than "…:05.000Z" of the same second, so the
// grouped sort's tie-break by id never ran (#1578). The two common forms
// cost a length check (and one concatenation); anything else is parsed,
// and left as it is when it does not parse.
func latestSeenForm(s string) string {
	switch {
	case len(s) == 24 && s[10] == 'T' && s[19] == '.' && s[23] == 'Z':
		return s
	case len(s) == 20 && s[10] == 'T' && s[19] == 'Z':
		return s[:19] + ".000Z"
	case s == "":
		return s
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC().Format("2006-01-02T15:04:05.000Z")
		}
	}
	return s
}

// normalizeTimestamp converts SQLite datetime format ("YYYY-MM-DD HH:MM:SS")
// to ISO 8601 ("YYYY-MM-DDTHH:MM:SSZ"). Already-ISO strings pass through.
func normalizeTimestamp(s string) string {
	if s == "" {
		return s
	}
	if t, err := time.Parse("2006-01-02 15:04:05", s); err == nil {
		return t.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return s
}

func intPtrOrNil(p *int) interface{} {
	if p == nil {
		return nil
	}
	return *p
}

func floatPtrOrNil(p *float64) interface{} {
	if p == nil {
		return nil
	}
	return *p
}

func nullIntPtr(ni sql.NullInt64) *int {
	if ni.Valid {
		v := int(ni.Int64)
		return &v
	}
	return nil
}

func nullFloatPtr(nf sql.NullFloat64) *float64 {
	if nf.Valid {
		return &nf.Float64
	}
	return nil
}

// resolvePayloadTypeName returns the firmware-standard name for a payload_type.
func resolvePayloadTypeName(pt *int) string {
	if pt == nil {
		return "UNKNOWN"
	}
	if name, ok := payloadTypeNames[*pt]; ok {
		return name
	}
	return fmt.Sprintf("UNK(%d)", *pt)
}

// txGetParsedPath returns cached parsed path hops, parsing on first call.
// Readers call it under s.mu.RLock, so the cache must be full before they
// can see the tx; a lazy parse there is concurrent readers writing
// tx.parsedPath (#470). Every path that adds a tx to the store charges it
// under s.mu.Lock first (rechargeTx → estimateStoreTxBytes calls this), and
// every later path change goes through setTxPath under s.mu.Lock. For
// LoadChunked that charge is what fills the cache: it publishes each chunk
// before pickBestObservation runs after the whole load, so until then the
// cache holds the parse of the tx's still-empty path.
// TestLoadChunkedPublishesParsedPath470 pins this; keep it in mind when
// changing estimateStoreTxBytes.
func txGetParsedPath(tx *StoreTx) []string {
	if tx.pathParsed {
		return tx.parsedPath
	}
	tx.parsedPath = parsePathJSON(tx.PathJSON)
	tx.pathParsed = true
	return tx.parsedPath
}

// buildPathHopIndex rebuilds byPathHop: raw wire hops from every packet's
// path_json, plus the resolved full-pubkey hops carried over from the
// previous index (see retainResolvedPathHops).
// Must be called with s.mu held.
func (s *PacketStore) buildPathHopIndex() {
	prev := s.byPathHop
	s.byPathHop = make(map[string][]*StoreTx, max(4096, len(prev)))
	for _, tx := range s.packets {
		addTxToPathHopIndex(s.byPathHop, tx)
	}
	retained := s.retainResolvedPathHops(prev)
	// addResolvedPubkeysToPathHopIndex states the contract: mutating
	// byPathHop must be paired with invalidateRelayStatsCache. A rebuild
	// replaces the whole map, and now also restores relay attribution, so
	// without this the 300s batch cache can pin the pre-rebuild empty relay
	// stats for minutes AFTER the index was fixed — hiding exactly the data
	// this retention restores. GetRepeaterNodeStatsBatchCached is not gated
	// on PathHopIndexReady, and HTTP binds before the load completes, so a
	// request landing just before the rebuild is enough to trigger it.
	s.invalidateRelayStatsCache()
	log.Printf("[store] Built path-hop index: %d unique keys (%d entries carried over from the previous index)",
		len(s.byPathHop), retained)
}

// retainResolvedPathHops re-merges the entries of a pre-rebuild byPathHop
// that the raw-hop pass above cannot reproduce: the resolved full-pubkey
// keys fed by indexResolvedPathHops. Their pubkey strings are retained
// nowhere — #800 dropped the per-StoreTx ResolvedPath field in favour of a
// hash-only membership index — so a plain rebuild silently discarded every
// resolved relay attribution, leaving relay counts and transported scopes
// empty after each cold load until live ingestion refilled them (#1904).
//
// Only transmissions still in s.packets are carried over. Eviction removes
// raw and resolved keys itself (evictFromPathHopIndex, #115); this check is
// the defence that keeps a rebuild from reintroducing anything a previous
// index still held for a transmission that is gone.
//
// Cost is O(entries in prev) with one reused scratch map, and it runs only
// where buildPathHopIndex already runs — cold load and background-fill
// completion — never on an ingest or request path.
//
// Returns the number of entries carried over. Must be called with s.mu held,
// after s.byPathHop has been rebuilt from raw hops.
func (s *PacketStore) retainResolvedPathHops(prev map[string][]*StoreTx) int {
	if len(prev) == 0 {
		// No resolved entries anywhere, so nothing is recorded as indexed.
		for _, indexed := range s.pathHopResolved {
			s.trackedBytes -= resolvedRelayBytes(len(indexed))
		}
		clear(s.pathHopResolved)
		return 0
	}
	live := make(map[*StoreTx]struct{}, len(s.packets))
	for _, tx := range s.packets {
		live[tx] = struct{}{}
	}
	// Keep the per-transmission record in step with what is carried over
	// below: entries of transmissions that are gone are not (#158).
	for tx, indexed := range s.pathHopResolved {
		if _, ok := live[tx]; !ok {
			s.trackedBytes -= resolvedRelayBytes(len(indexed))
			delete(s.pathHopResolved, tx)
		}
	}

	// Reused across keys (cleared per key) so a large index does not churn
	// one map allocation per key. Guards against both a key that the raw
	// pass already produced and repeated appends of the same tx in prev
	// (an index built before #158 made the resolved append idempotent).
	seen := make(map[*StoreTx]struct{}, 16)
	retained := 0
	for key, list := range prev {
		if len(list) == 0 {
			continue
		}
		clear(seen)
		for _, tx := range s.byPathHop[key] {
			seen[tx] = struct{}{}
		}
		for _, tx := range list {
			if tx == nil {
				continue
			}
			if _, ok := live[tx]; !ok {
				continue
			}
			if _, dup := seen[tx]; dup {
				continue
			}
			seen[tx] = struct{}{}
			s.byPathHop[key] = append(s.byPathHop[key], tx)
			retained++
		}
	}
	return retained
}

// addTxToPathHopIndex indexes a transmission under each unique raw hop key.
// Resolved pubkey keys are handled by the decode-window via feedDecodeWindowConsumers.
func addTxToPathHopIndex(idx map[string][]*StoreTx, tx *StoreTx) {
	hops := txGetParsedPath(tx)
	if len(hops) == 0 {
		return
	}
	seen := make(map[string]bool, len(hops))
	for _, hop := range hops {
		key := strings.ToLower(hop)
		if !seen[key] {
			seen[key] = true
			idx[key] = append(idx[key], tx)
		}
	}
}

// addTxToRelayTimeIndex records the relay timestamp for each resolved pubkey.
// pubkeys is the pre-extracted list (use extractResolvedPubkeys on the decoded path).
// Maintains sorted ascending order for O(log n) window queries.
// Must be called with s.mu held (or during build before store is live).
func addTxToRelayTimeIndex(idx map[string][]int64, firstSeen string, pubkeys []string) {
	if len(pubkeys) == 0 {
		return
	}
	ms, err := time.Parse(time.RFC3339, firstSeen)
	if err != nil {
		return
	}
	millis := ms.UnixMilli()
	seen := make(map[string]bool, len(pubkeys))
	for _, pk := range pubkeys {
		pk = strings.ToLower(pk)
		if pk == "" || seen[pk] {
			continue
		}
		seen[pk] = true
		slice := idx[pk]
		i := sort.Search(len(slice), func(j int) bool { return slice[j] >= millis })
		if i < len(slice) && slice[i] == millis {
			continue // idempotent
		}
		slice = append(slice, 0)
		copy(slice[i+1:], slice[i:])
		slice[i] = millis
		idx[pk] = slice
	}
}

// removeFromRelayTimeIndex removes the relay timestamp for each resolved pubkey.
// Inverse of addTxToRelayTimeIndex.
func removeFromRelayTimeIndex(idx map[string][]int64, firstSeen string, pubkeys []string) {
	if len(pubkeys) == 0 {
		return
	}
	ms, err := time.Parse(time.RFC3339, firstSeen)
	if err != nil {
		return
	}
	millis := ms.UnixMilli()
	seen := make(map[string]bool, len(pubkeys))
	for _, pk := range pubkeys {
		pk = strings.ToLower(pk)
		if pk == "" || seen[pk] {
			continue
		}
		seen[pk] = true
		slice := idx[pk]
		i := sort.Search(len(slice), func(j int) bool { return slice[j] >= millis })
		if i < len(slice) && slice[i] == millis {
			newSlice := make([]int64, 0, len(slice)-1)
			newSlice = append(newSlice, slice[:i]...)
			newSlice = append(newSlice, slice[i+1:]...)
			idx[pk] = newSlice
			if len(newSlice) == 0 {
				delete(idx, pk)
			}
		}
	}
}

// relayMetrics computes relay_count_1h, relay_count_24h, and last_relayed from a
// sorted unix-millis slice. now is time.Now().UnixMilli(). O(log n).
func relayMetrics(times []int64, now int64) (count1h, count24h int, lastRelayed string) {
	if len(times) == 0 {
		return 0, 0, ""
	}
	i1h := sort.Search(len(times), func(i int) bool { return times[i] >= now-3600000 })
	i24h := sort.Search(len(times), func(i int) bool { return times[i] >= now-86400000 })
	count1h = len(times) - i1h
	count24h = len(times) - i24h
	lastRelayed = time.UnixMilli(times[len(times)-1]).UTC().Format(time.RFC3339)
	return
}

// removeTxFromPathHopIndex removes a transmission from the keys of its raw
// path hops. Used when a transmission's best raw path changes; its resolved
// keys stay. Eviction removes both in one batch (evictFromPathHopIndex).
// cow: write new slices, leave the old ones as they are (sharedIndexSlices).
func removeTxFromPathHopIndex(idx map[string][]*StoreTx, tx *StoreTx, cow bool) {
	hops := txGetParsedPath(tx)
	if len(hops) == 0 {
		return
	}
	seen := make(map[string]bool, len(hops))
	for _, hop := range hops {
		key := strings.ToLower(hop)
		if !seen[key] {
			seen[key] = true
			removeTxFromSlice(idx, key, tx, cow)
		}
	}
}

// addResolvedPubkeysToPathHopIndex appends tx into byPathHop under each
// resolved pubkey key that isn't already present as a raw hop and that tx
// has not been appended under before. It is called once per observation,
// and the observations of one transmission usually resolve to the same
// relays: the per-transmission record in s.pathHopResolved keeps the index
// at one entry per (key, transmission), so per-key counts are distinct
// transmissions (#158). Mutating byPathHop here MUST be paired with
// invalidateRelayStatsCache so the cached batch relay stats don't go stale
// for up to relayStatsCacheTTL. hopsSeen is a scratch map the caller can
// reuse across calls (it will be cleared on entry).
//
// Cost per call: one hash per pubkey and a scan of the transmission's own
// record (one hash per distinct relay key, a handful); a repeat observation
// through known relays allocates nothing and leaves byPathHop, and so the
// relay-stats cache, untouched.
//
// Must be called with s.mu held.
func (s *PacketStore) addResolvedPubkeysToPathHopIndex(tx *StoreTx, pubkeys []string, hopsSeen map[string]bool) bool {
	if len(pubkeys) == 0 {
		return false
	}
	clear(hopsSeen)
	for _, hop := range txGetParsedPath(tx) {
		hopsSeen[strings.ToLower(hop)] = true
	}
	if s.pathHopResolved == nil {
		s.pathHopResolved = make(map[*StoreTx][]uint64)
	}
	indexed := s.pathHopResolved[tx]
	before := len(indexed)
	for _, pk := range pubkeys {
		if hopsSeen[pk] {
			continue
		}
		hopsSeen[pk] = true
		h := pathHopKeyHash(pk)
		if slices.Contains(indexed, h) {
			continue
		}
		indexed = append(indexed, h)
		s.byPathHop[pk] = append(s.byPathHop[pk], tx)
	}
	if len(indexed) == before {
		return false
	}
	s.pathHopResolved[tx] = indexed
	// Charge the new keys (#164): one byPathHop slot and one hash each, plus
	// the map entry the first time. Eviction derives the same total back from
	// len(indexed), see txChargedBytes.
	s.trackedBytes += resolvedRelayBytes(len(indexed)) - resolvedRelayBytes(before)
	// Mutating byPathHop invalidates the batch relay-stats cache (#1164).
	s.invalidateRelayStatsCache()
	return true
}

// pathHopKeyHash is 64-bit FNV-1a over a byPathHop key, without the
// allocations of hash/fnv. It identifies a key within one transmission's
// pathHopResolved record only: a collision would need two distinct relay
// pubkeys of the same transmission to hash alike, and would at worst leave
// that transmission out of one bucket — it can never inflate a count.
func pathHopKeyHash(key string) uint64 {
	h := uint64(14695981039346656037)
	for i := 0; i < len(key); i++ {
		h ^= uint64(key[i])
		h *= 1099511628211
	}
	return h
}

// invalidateRelayStatsCache drops the cached batch relay-stats result so
// the next call to GetRepeaterNodeStatsBatchCached recomputes from scratch.
// Call this whenever byPathHop changes (add or remove). Safe to call while
// holding s.mu — relayStatsCacheMu is never acquired while holding relayStatsCacheMu,
// so there is no lock-ordering cycle.
func (s *PacketStore) invalidateRelayStatsCache() {
	s.relayStatsCacheMu.Lock()
	s.relayStatsCache = nil
	s.relayStatsCacheMu.Unlock()
}

// removeTxFromSlice removes every occurrence of tx (by ID) from idx[key],
// deleting the key if empty. slices.DeleteFunc zeroes the discarded tail, so
// the backing array does not keep the removed transmission alive. With cow
// the old slice is left as it is and a new one holds the rest
// (deleteTxsFunc).
func removeTxFromSlice(idx map[string][]*StoreTx, key string, tx *StoreTx, cow bool) {
	list := deleteTxsFunc(idx[key], cow, func(t *StoreTx) bool { return t.ID == tx.ID })
	if len(list) == 0 {
		delete(idx, key)
		return
	}
	idx[key] = list
}

// evictFromPathHopIndex removes the evicted transmissions from every
// byPathHop bucket they can be in (#115). A transmission is in its raw hop
// keys and, via indexResolvedPathHops, in resolved full-pubkey keys, once
// each (#158). The resolved pubkey strings are kept nowhere per
// transmission (#800 keeps only a hash-only membership index, and
// pathHopResolved only hashes), but each one resolves a hop of one of the
// transmission's observed paths, so it starts with that hop's prefix. Only
// buckets whose key starts (case-insensitively) with a hop of an evicted
// transmission are swept; any duplicate there (an index built before #158)
// is removed too. Empty buckets are deleted and the
// discarded tail of each compacted bucket is zeroed, so no backing array
// keeps an evicted transmission alive.
//
// Cost, under the write lock eviction already holds: one short-prefix
// lookup per key, plus a sweep of the candidate buckets only. A minute's
// eviction batch touches few prefixes; a batch spanning every 1-byte
// prefix sweeps everything, the same shape as compactDistIndex.
// BenchmarkEvictPathHops_115 measures both. With cow a compacted bucket is
// a new slice and the old one is left as it is (sharedIndexSlices).
func evictFromPathHopIndex(idx map[string][]*StoreTx, evicted map[*StoreTx]bool, cow bool) {
	if len(evicted) == 0 {
		return
	}
	prefixes := make(map[string]bool)
	var lens []int
	addHops := func(hops []string) {
		for _, h := range hops {
			h = strings.ToLower(h)
			if h == "" || prefixes[h] {
				continue
			}
			prefixes[h] = true
			if !slices.Contains(lens, len(h)) {
				lens = append(lens, len(h))
			}
		}
	}
	for tx := range evicted {
		addHops(txGetParsedPath(tx))
		for _, obs := range tx.Observations {
			if obs != nil && obs.PathJSON != "" && obs.PathJSON != tx.PathJSON {
				addHops(parsePathJSON(obs.PathJSON))
			}
		}
	}
	for key, list := range idx {
		if !hasEvictedHopPrefix(key, prefixes, lens) {
			continue
		}
		kept := deleteTxsFunc(list, cow, func(tx *StoreTx) bool { return evicted[tx] })
		if len(kept) == len(list) {
			continue
		}
		if len(kept) == 0 {
			delete(idx, key)
		} else {
			idx[key] = kept
		}
	}
}

// hasEvictedHopPrefix reports whether key starts, case-insensitively, with
// one of prefixes (all lowercase, of the lengths in lens).
func hasEvictedHopPrefix(key string, prefixes map[string]bool, lens []int) bool {
	for _, n := range lens {
		if len(key) >= n && prefixes[strings.ToLower(key[:n])] {
			return true
		}
	}
	return false
}

// updateDistanceIndexForTxs removes old distance records for the given
// transmissions and recomputes them. Builds lookup maps once, amortising the
// cost across all changed txs in a single ingest cycle. Must be called with
// s.mu held.
func (s *PacketStore) updateDistanceIndexForTxs(txs []*StoreTx, snapshots ...pathNodeSnapshot) {
	// Remove old records for all changed txs first.
	removeSet := make(map[*StoreTx]bool, len(txs))
	for _, tx := range txs {
		removeSet[tx] = true
	}
	s.compactDistIndex(removeSet)

	// Build lookup maps once.
	meta := s.pathNodeSnapshotLocked(snapshots)
	pm := meta.pm
	nodeByPk, repeaterSet := distNodeMaps(meta.nodes)
	// Per-tx hop resolver shared across the recompute loop (#1197 perf).
	resolveHop, setContext := s.hopResolverPerTx(pm)
	// Recompute distance records for each changed tx.
	for _, tx := range txs {
		// Per-tx context for hop disambiguation (#1197).
		setContext(buildHopContextPubkeys(tx, pm))
		s.appendDistRecordsLocked(computeDistancesForTx(distInputOf(tx), nodeByPk, repeaterSet, resolveHop))
	}
}

// appendDistRecordsLocked adds one transmission's distance records to the
// index, and to the journal of a build in flight (#2033). Caller holds s.mu
// for writing.
func (s *PacketStore) appendDistRecordsLocked(hops []distHopRecord, path *distPathRecord) {
	if len(hops) > 0 {
		s.distHops = append(s.distHops, hops...)
	}
	if path != nil {
		s.distPaths = append(s.distPaths, *path)
	}
	if j := s.distJournal; j != nil {
		j.hops = append(j.hops, hops...)
		if path != nil {
			j.paths = append(j.paths, *path)
		}
	}
}

// compactDistIndex drops every distHops/distPaths record whose tx is in
// remove. Compacts in place when no computeAnalyticsDistance holds a
// snapshot (the common case: no allocation) and zeroes the vacated tail,
// so it does not keep removed or evicted *StoreTx reachable until a later
// append overwrites it. While a snapshot is pinned it copies into fresh
// slices instead and leaves the pinned backing array untouched.
// Must be called with s.mu held (Lock).
func (s *PacketStore) compactDistIndex(remove map[*StoreTx]bool) {
	if j := s.distJournal; j != nil {
		j.remove(remove)
	}
	inPlace := s.distSnapReaders.Load() == 0
	hops, paths := s.distHops, s.distPaths
	if !inPlace {
		hops = make([]distHopRecord, len(s.distHops))
		paths = make([]distPathRecord, len(s.distPaths))
	}
	n := 0
	for _, r := range s.distHops {
		if !remove[r.tx] {
			hops[n] = r
			n++
		}
	}
	if inPlace {
		clear(hops[n:len(s.distHops)])
	}
	s.distHops = hops[:n]
	n = 0
	for _, r := range s.distPaths {
		if !remove[r.tx] {
			paths[n] = r
			n++
		}
	}
	if inPlace {
		clear(paths[n:len(s.distPaths)])
	}
	s.distPaths = paths[:n]
}

// refreshDistIndexHashes brings the Hash of every distance record back in line
// with its transmission's current content hash, and returns how many records
// it changed. Must be called with s.mu held (Lock).
//
// The records carry a copy of the hash rather than reading tx.Hash, because
// computeAnalyticsDistance walks a snapshot of them without s.mu while ingest
// mutates the transmissions. So the in-memory content-hash migration (#215),
// the one thing that rewrites tx.Hash, leaves the old hash behind in every
// record of a transmission it rehashed without the merge recomputing it: with
// no collision at all, or with a collision whose survivor was already the
// earliest row and kept its path, neither of the conditions in finishHashMerge
// fires (#303). /api/analytics/distance serves that hash in topPaths[].hash
// and in the hop pairs, where it links to the packet.
//
// One pass, no rebuild: the migration calls this once when it is done, not per
// batch. Nothing is written when nothing is stale, which is the case for a
// store the ingestor has already converged and for an index the lazy build has
// not produced yet.
func (s *PacketStore) refreshDistIndexHashes() int {
	stale := 0
	for i := range s.distHops {
		if tx := s.distHops[i].tx; tx != nil && s.distHops[i].Hash != tx.Hash {
			stale++
		}
	}
	for i := range s.distPaths {
		if tx := s.distPaths[i].tx; tx != nil && s.distPaths[i].Hash != tx.Hash {
			stale++
		}
	}
	if stale == 0 {
		return 0
	}
	// A pinned computeAnalyticsDistance snapshot shares this backing array, so
	// write into fresh slices instead of through it (as compactDistIndex does).
	hops, paths := s.distHops, s.distPaths
	if s.distSnapReaders.Load() != 0 {
		hops, paths = slices.Clone(hops), slices.Clone(paths)
	}
	for i := range hops {
		if tx := hops[i].tx; tx != nil {
			hops[i].Hash = tx.Hash
		}
	}
	for i := range paths {
		if tx := paths[i].tx; tx != nil {
			paths[i].Hash = tx.Hash
		}
	}
	s.distHops, s.distPaths = hops, paths
	return stale
}

// DistanceIndexBuilt reports whether the distance analytics index has
// been built from the current dataset: false before the first build, and
// after the background load completed until a build has read the fuller
// dataset. Used by the /api/analytics/distance handler and by tests to
// verify the lazy build invariant from issue #1011 (eager Load() build
// removed).
func (s *PacketStore) DistanceIndexBuilt() bool {
	s.distLazyMu.Lock()
	defer s.distLazyMu.Unlock()
	return s.distIndexCurrentLocked()
}

// distIndexCurrentLocked reports whether a completed build read the
// current dataset. Caller holds distLazyMu.
func (s *PacketStore) distIndexCurrentLocked() bool {
	return s.distLazyBuilt && s.distLazyBuiltGen == s.distDataGen.Load()
}

// DistanceIndexBuilding reports whether a lazy distance-index build
// is currently in flight. Used by the /api/analytics/distance handler
// to serve 202 + Retry-After to concurrent first-window requests
// (#1011).
func (s *PacketStore) DistanceIndexBuilding() bool {
	s.distLazyMu.Lock()
	defer s.distLazyMu.Unlock()
	return s.distLazyBuilding
}

// TriggerDistanceIndexBuild kicks off a lazy build of the distance
// index in a background goroutine if one is not already running and
// the debounce policy permits. Returns immediately. Concurrent callers
// start at most one build: distLazyBuilding is set under distLazyMu
// before the goroutine starts.
//
// A missing or stale index (see distDataGen) always builds. Debounce
// policy for a current index (#1011 triage Fix path): rebuild only if
// Δobs ≥ 5% since the last build or 5 minutes have passed.
//
// totalObs lives under s.mu, which must not be taken while distLazyMu is
// held (#149), so the debounce path reads it between two distLazyMu
// sections and re-checks the gate before it starts a build.
func (s *PacketStore) TriggerDistanceIndexBuild() {
	s.distLazyMu.Lock()
	if s.distLazyBuilding {
		s.distLazyMu.Unlock()
		return
	}
	if !s.distIndexCurrentLocked() {
		s.startDistanceBuildLocked()
		s.distLazyMu.Unlock()
		return
	}
	lastBuilt, lastObs := s.distLazyLastBuilt, s.distLazyLastObs
	s.distLazyMu.Unlock()

	s.mu.RLock()
	curObs := s.totalObs
	s.mu.RUnlock()
	if !distanceRebuildDue(time.Since(lastBuilt), lastObs, curObs) {
		return
	}

	s.distLazyMu.Lock()
	// While distLazyMu was released another trigger may have started a
	// build, or a build may have finished; either makes this one redundant.
	if !s.distLazyBuilding && s.distLazyLastBuilt.Equal(lastBuilt) {
		s.startDistanceBuildLocked()
	}
	s.distLazyMu.Unlock()
}

// distanceRebuildDue applies the debounce policy to a current index that
// was built elapsed ago from lastObs observations, now that there are
// curObs.
func distanceRebuildDue(elapsed time.Duration, lastObs, curObs int) bool {
	if elapsed >= 5*time.Minute {
		return true
	}
	return lastObs > 0 && float64(curObs-lastObs)/float64(lastObs) >= 0.05
}

// startDistanceBuildLocked marks a build in flight and starts it. Caller
// holds distLazyMu. Clearing distLazyBuilt keeps the handler answering
// 202 for the whole build, a debounced rebuild included (#1011).
func (s *PacketStore) startDistanceBuildLocked() {
	s.distLazyBuilding = true
	s.distLazyBuilt = false
	go s.runDistanceIndexBuild()
}

// runDistanceIndexBuild builds the distance index and records the
// dataset generation it read. If the background load completed after
// that read, the new index is already stale and it builds once more;
// distLazyBuilding stays true until a pass has read the current dataset.
// s.mu and distLazyMu are never held together.
//
// #2033: a pass holds s.mu for writing only to swap its result in. It
// copies what it reads of the transmissions under the read lock
// (appendDistInputsLocked), computes every record without s.mu, and meanwhile
// distJournal records what ingest, eviction and merges did to the live
// index; swapDistanceIndex applies that to the result.
func (s *PacketStore) runDistanceIndexBuild() {
	for {
		if s.distanceBuildHook != nil {
			s.distanceBuildHook() // test seam: hold the build window open
		}

		metadata := s.snapshotPathNodes()
		// The copy's backing array is allocated before the read lock: zeroing
		// it is a third of the copy's cost (#2033).
		s.mu.RLock()
		n := len(s.packets)
		s.mu.RUnlock()
		inputs := make([]distTxInput, 0, n+n/64+64)
		s.mu.RLock()
		inputs = s.appendDistInputsLocked(inputs)
		// Keep this read inside the s.mu section that copies the inputs:
		// the load completion bumps the generation under s.mu, so here it
		// matches the data just read. Read after the RUnlock, a load
		// completing in between would count as seen by an index built
		// without it (a lost invalidation); read before the RLock, a load
		// the build did see would force a redundant rebuild.
		gen := s.distDataGen.Load()
		// Only this build writes distJournal (distLazyBuilding admits one)
		// and only s.mu writers read it, all of them excluded here.
		s.distJournal = &distBuildJournal{dirty: make(map[*StoreTx]struct{})}
		s.mu.RUnlock()

		hops, paths := s.computeDistanceRecords(inputs, metadata)
		inputs = nil
		if s.distanceSwapHook != nil {
			s.distanceSwapHook() // test seam: change the store before the swap
		}
		obs := s.swapDistanceIndex(hops, paths)

		// #116: the distance snapshot (and any region/area result) was
		// computed from the index as it was before this build. Refresh
		// before reporting the index built, so the handler never goes
		// from 202 to serving that older snapshot for up to an interval.
		s.cacheMu.Lock()
		s.distCache = make(map[string]*cachedResult)
		s.cacheMu.Unlock()
		s.analyticsRecomputerMu.RLock()
		rc := s.recompDistance
		s.analyticsRecomputerMu.RUnlock()
		if rc != nil {
			rc.RecomputeNow()
		}

		s.distLazyMu.Lock()
		s.distLazyBuilt = true
		s.distLazyBuiltGen = gen
		s.distLazyLastBuilt = time.Now()
		s.distLazyLastObs = obs
		stale := gen != s.distDataGen.Load()
		s.distLazyBuilding = stale
		s.distLazyMu.Unlock()
		if !stale {
			return
		}
	}
}

// distTxInput is what computeDistancesForTx reads of a transmission field
// that ingest or a merge can rewrite under s.mu.Lock, copied under s.mu so
// the full build can compute without it (#2033). DecodedJSON is read from
// the transmission itself: it is set before the transmission is published
// and never written after, so tx.ParsedDecoded() is safe without s.mu.
type distTxInput struct {
	tx         *StoreTx
	hops       []string // the parsed path; setTxPath replaces it, never writes into it
	hash       string
	firstSeen  string
	observerID string
	snr        *float64
}

// distInputOf copies tx's inputs. Caller holds s.mu (either mode).
func distInputOf(tx *StoreTx) distTxInput {
	return distTxInput{tx: tx, hops: txGetParsedPath(tx), hash: tx.Hash,
		firstSeen: tx.FirstSeen, observerID: tx.ObserverID, snr: tx.SNR}
}

// appendDistInputsLocked appends the inputs of every transmission with a
// path to inputs, in store order; a transmission without one has no distance
// records. One pass over the store: the build's whole read-lock cost.
// Caller holds s.mu (either mode).
func (s *PacketStore) appendDistInputsLocked(inputs []distTxInput) []distTxInput {
	for _, tx := range s.packets {
		if len(txGetParsedPath(tx)) > 0 {
			inputs = append(inputs, distInputOf(tx))
		}
	}
	return inputs
}

// computeDistanceRecords computes the distance records of inputs. It reads
// no store field that s.mu guards, so it runs without s.mu.
func (s *PacketStore) computeDistanceRecords(inputs []distTxInput, meta pathNodeSnapshot) ([]distHopRecord, []distPathRecord) {
	pm := meta.pm
	nodeByPk, repeaterSet := distNodeMaps(meta.nodes)
	hops := make([]distHopRecord, 0, len(inputs))
	paths := make([]distPathRecord, 0, len(inputs)/2)

	// Per-tx hop resolver shared across the per-tx loop (#1197 perf).
	resolveHop, setContext := s.hopResolverPerTx(pm)
	for _, in := range inputs {
		if s.distanceTxHook != nil {
			s.distanceTxHook()
		}
		// Per-tx context for hop disambiguation (#1197).
		setContext(hopContextPubkeys(txSenderPubkey(in.tx), in.observerID, in.hops, pm))
		txHops, txPath := computeDistancesForTx(in, nodeByPk, repeaterSet, resolveHop)
		if len(txHops) > 0 {
			hops = append(hops, txHops...)
		}
		if txPath != nil {
			paths = append(paths, *txPath)
		}
	}
	return hops, paths
}

// distBuildJournal records, from the moment a build copies its inputs until
// it swaps its result in, what the incremental maintenance did to the live
// index (#2033). Every field is written under s.mu.Lock.
type distBuildJournal struct {
	// dirty holds the transmissions whose records were removed since the
	// swap last took it: evicted, merged away or about to be recomputed.
	// The build's records for them are stale.
	dirty map[*StoreTx]struct{}
	// hops and paths are the records appended to the live index since the
	// inputs were copied, less those removed again: new transmissions and
	// recomputed ones, in the order the live index has them.
	hops  []distHopRecord
	paths []distPathRecord
	// rehashed is set when a content-hash migration rewrote tx.Hash since
	// the swap last took it, rehashedAny when it did since the copy.
	rehashed, rehashedAny bool
}

// remove marks the transmissions of remove dirty and drops their records
// from the journal, as compactDistIndex does from the live index.
func (j *distBuildJournal) remove(remove map[*StoreTx]bool) {
	for tx := range remove {
		j.dirty[tx] = struct{}{}
	}
	j.hops = slices.DeleteFunc(j.hops, func(r distHopRecord) bool { return remove[r.tx] })
	j.paths = slices.DeleteFunc(j.paths, func(r distPathRecord) bool { return remove[r.tx] })
}

// distSwapMaxRounds bounds how often swapDistanceIndex releases the write
// lock to drop records of transmissions that changed meanwhile, before it
// drops the last ones under the lock.
const distSwapMaxRounds = 4

// swapDistanceIndex publishes a build's records, computed from inputs copied
// when distJournal was started, as the index, and returns totalObs. The
// result is the build's records less those of the transmissions the journal
// marked dirty, followed by the journal's records: what the live index would
// hold had the build run under the write lock when the inputs were copied.
//
// The write lock is held for work that follows what changed during the
// build, not the size of the store. Dropping stale records is a pass over
// the build's records, so it runs with s.mu released, and repeats while
// more changed meanwhile (bounded by distSwapMaxRounds); so does growing
// the build's slices to take the journal, and rereading the content hash
// after a migration rewrote it (under the read lock).
func (s *PacketStore) swapDistanceIndex(hops []distHopRecord, paths []distPathRecord) int {
	for round := 1; ; round++ {
		s.mu.Lock()
		j := s.distJournal
		dirty, rehashed := j.dirty, j.rehashed
		roomy := cap(hops)-len(hops) >= len(j.hops) && cap(paths)-len(paths) >= len(j.paths)
		if (len(dirty) == 0 && !rehashed && roomy) || round == distSwapMaxRounds {
			hops, paths = dropDistTxs(hops, paths, dirty)
			if rehashed {
				refreshDistRecordHashes(hops, paths)
			}
			hops = append(hops, j.hops...)
			paths = append(paths, j.paths...)
			if j.rehashedAny {
				// Journal records may predate the rewrite; a few, as the
				// journal holds only what changed during the build.
				refreshDistRecordHashes(hops[len(hops)-len(j.hops):], paths[len(paths)-len(j.paths):])
			}
			s.distHops, s.distPaths = hops, paths
			s.distJournal = nil
			obs := s.totalObs
			s.mu.Unlock()
			log.Printf("[store] Built distance index: %d hop records, %d path records", len(hops), len(paths))
			return obs
		}
		needHops, needPaths := len(j.hops), len(j.paths)
		j.dirty, j.rehashed = make(map[*StoreTx]struct{}), false
		s.mu.Unlock()

		hops, paths = dropDistTxs(hops, paths, dirty)
		if rehashed {
			s.mu.RLock()
			refreshDistRecordHashes(hops, paths)
			s.mu.RUnlock()
		}
		// Room for the journal as it was plus as much again, so the swap
		// does not reallocate under the lock.
		hops = slices.Grow(hops, 2*needHops+64)
		paths = slices.Grow(paths, 2*needPaths+16)
		if s.distanceSwapRoundHook != nil {
			s.distanceSwapRoundHook(round)
		}
	}
}

// dropDistTxs removes, in place, the records of the transmissions in dirty.
func dropDistTxs(hops []distHopRecord, paths []distPathRecord, dirty map[*StoreTx]struct{}) ([]distHopRecord, []distPathRecord) {
	if len(dirty) == 0 {
		return hops, paths
	}
	hops = slices.DeleteFunc(hops, func(r distHopRecord) bool { _, d := dirty[r.tx]; return d })
	paths = slices.DeleteFunc(paths, func(r distPathRecord) bool { _, d := dirty[r.tx]; return d })
	return hops, paths
}

// refreshDistRecordHashes sets every record's Hash to its transmission's
// current one, in place. Caller holds s.mu (either mode); the records must
// not be shared with a reader.
func refreshDistRecordHashes(hops []distHopRecord, paths []distPathRecord) {
	for i := range hops {
		if tx := hops[i].tx; tx != nil {
			hops[i].Hash = tx.Hash
		}
	}
	for i := range paths {
		if tx := paths[i].tx; tx != nil {
			paths[i].Hash = tx.Hash
		}
	}
}

// buildDistanceIndex precomputes haversine distances for all packets in one
// step. Must be called with s.mu held (Lock). The lazy build splits the same
// work so that it computes without s.mu (runDistanceIndexBuild).
func (s *PacketStore) buildDistanceIndex(snapshots ...pathNodeSnapshot) {
	meta := s.pathNodeSnapshotLocked(snapshots)
	inputs := s.appendDistInputsLocked(make([]distTxInput, 0, len(s.packets)))
	s.distHops, s.distPaths = s.computeDistanceRecords(inputs, meta)
	log.Printf("[store] Built distance index: %d hop records, %d path records",
		len(s.distHops), len(s.distPaths))
}

// distNodeMaps indexes nodes by public key and collects the repeaters, as
// computeDistancesForTx needs them.
func distNodeMaps(nodes []nodeInfo) (map[string]*nodeInfo, map[string]bool) {
	nodeByPk := make(map[string]*nodeInfo, len(nodes))
	repeaterSet := make(map[string]bool)
	for i := range nodes {
		n := &nodes[i]
		nodeByPk[n.PublicKey] = n
		if strings.Contains(strings.ToLower(n.Role), "repeater") {
			repeaterSet[n.PublicKey] = true
		}
	}
	return nodeByPk, repeaterSet
}

// Self-accounting memory estimation constants.
// These estimate the in-memory cost of StoreTx and StoreObs structs including
// map/index overhead. They don't need to be exact — just proportional to actual
// usage and independent of GC state.
//
// Issue #743: Previous estimates missed major per-packet allocations:
// - spTxIndex: O(path²) entries per tx (50-150MB at scale; removed by #413)
// - Per-tx maps: obsKeys, observerSet (~11MB at scale; only busy tx since #411)
// - byPathHop index entries (20-40MB at scale)
// Note: ResolvedPath per-obs overhead eliminated by #800 refactor.
const (
	storeTxBaseBytes  = 384 // StoreTx struct fields + map pointers + sync.Once + string headers
	storeObsBaseBytes = 176 // StoreObs struct fields + string headers: the heap size class of its 168 bytes (#490)
	strHdr            = 16  // Go string header (ptr + len) on a 64-bit build; used by GetStoreMemoryBreakdown
	indexEntryBytes   = 48  // average cost of one index map entry (key + pointer + bucket overhead)
	numIndexesPerTx   = 5   // byHash, byTxID, byNode, byPayloadType, nodeTxIDs entries
	numIndexesPerObs  = 2   // byObsID, byObserver entries

	// Per path hop: byPathHop index entry (pointer + map bucket)
	perPathHopBytes = 50

	// ParsedDecoded caches json.Unmarshal of DecodedJSON as a
	// map[string]interface{}, about 4x the JSON length. Analytics touch
	// every tx, so it is charged up front rather than when the cache fills
	// (charging in ParsedDecoded() would write trackedBytes from read paths
	// that do not hold s.mu).
	decodedCacheFactor = 4

	// Resolved relay hops (#164), charged per distinct key a tx is indexed
	// under after insertion (see resolvedRelayBytes). Calibrated on this
	// branch with TestTrackedBytesVsHeap_Measure_113: the marginal heap of a
	// store with 1, 1.9 and 4 resolved keys per tx is 195, 264 and 449 B per
	// tx at 100k transmissions and 275, 355 and 592 B at 500k (map growth
	// steps), i.e. 110-170 B per pathHopResolved record plus 85-105 B per
	// key. These are the midpoints. #534 keyed the byNode de-dup sets by
	// transmission ID (a 4-byte key in place of a hash string header and a
	// bool): the same measurement then gives 53-77 B per key at 100k and 500k
	// and an unchanged record, so the key allowance dropped by the 31 B the set
	// entry saves (TestResolvedRelayChargeTracksHeap_534 keeps it in line).
	perResolvedRelayBytes  = 65  // byPathHop slot + pathHopResolved hash (both with append growth) + byNode slot, nodeTxIDs entry and resolved-pubkey index entry
	perResolvedRecordBytes = 140 // pathHopResolved map entry: key, slice header, bucket share, first backing array

	// path_json fallback relays (#202), charged per distinct relay a tx is
	// indexed under by addFallbackRelay. Not measured on its own: derived from
	// the resolved allowance above by dropping what the fallback does not
	// create (the byPathHop slot, the pathHopResolved hash and the
	// resolved-pubkey index entry) and keeping the byNode slot, the nodeTxIDs
	// entry and, in place of the hash, the 16-byte pubkey string header in the
	// record; the record is that of pathHopResolved. 80 before #534, less the
	// 31 B the set entry saves.
	perFallbackRelayBytes  = 49  // byNode slot + nodeTxIDs entry + pubkey header in fallbackByNode (append growth)
	perFallbackRecordBytes = 140 // fallbackByNode map entry: key, slice header, bucket share, first backing array

	// A typical tx is resolved to this many distinct relays. Used by
	// estimateStoreTxBytesTypical only.
	typicalResolvedRelays = 3
)

// estimateStoreTxBytes returns the estimated memory cost of a StoreTx (excluding observations).
// Includes byPathHop entries; the dedup maps of a busy tx are charged
// separately (obsIndexBytes).
func estimateStoreTxBytes(tx *StoreTx) int64 {
	base := int64(storeTxBaseBytes)
	base += int64(len(tx.RawHex) + len(tx.Hash) + len(tx.DecodedJSON) + len(tx.PathJSON))
	base += int64(numIndexesPerTx * indexEntryBytes)
	base += int64(decodedCacheFactor * len(tx.DecodedJSON))

	// Path-dependent costs
	hops := int64(len(txGetParsedPath(tx)))
	base += hops * perPathHopBytes

	return base
}

// estimateStoreTxBytesTypical returns the estimated memory cost of a typical
// transmission with the given number of observations. Used for budget
// calculation during bounded cold load (no actual StoreTx needed).
func estimateStoreTxBytesTypical(numObs int) int64 {
	// Typical tx: ~64 byte hash, ~200 byte decoded JSON, ~40 byte path, 3 hops
	base := int64(storeTxBaseBytes) + 64 + 200 + 40
	base += int64(numIndexesPerTx * indexEntryBytes)
	base += decodedCacheFactor * 200
	hops := int64(3)
	base += hops * perPathHopBytes
	base += resolvedRelayBytes(typicalResolvedRelays)
	// Add observation costs
	// path + timestamp only: a typical observation's observer ID, name, IATA
	// and direction are shared through the pool (#489), so they cost it
	// nothing beyond the string headers storeObsBaseBytes already holds.
	obsBase := int64(storeObsBaseBytes) + 60 + 25
	obsBase += int64(numIndexesPerObs * indexEntryBytes)
	// No per-obs ResolvedPath overhead (#800)
	base += int64(numObs) * obsBase
	return base
}

// estimateStoreObsBytes returns the estimated memory cost of a StoreObs.
// ResolvedPath membership index overhead is tracked separately.
func estimateStoreObsBytes(obs *StoreObs) int64 {
	base := int64(storeObsBaseBytes)
	base += int64(len(obs.PathJSON) + len(obs.RawHex) + len(obs.Timestamp))
	// #489: the four observer metadata fields are charged only when this
	// observation owns their bytes. A value the sharing pool holds is charged
	// once, by the pool itself (accountedBytes).
	base += ownedObsStringBytes(obs)
	base += int64(numIndexesPerObs * indexEntryBytes)
	// ResolvedPath field removed (#800) — no per-obs RP overhead
	return base
}

// estimatedMemoryMB returns current Go heap allocation in MB.
// Kept for stats/debug endpoints only — NOT used in eviction decisions.
// In tests, memoryEstimator can be set to inject a deterministic value.
// Caches the result for 5 seconds because runtime.ReadMemStats() stops the
// world and this is called from stats/debug endpoints that may be polled.
// The cache is per-store (not package-level) so that test helpers constructing
// &PacketStore{...} directly get independent cache state, avoiding
// order-dependent test failures from a shared global cache.
func (s *PacketStore) estimatedMemoryMB() float64 {
	if s.memoryEstimator != nil {
		return s.memoryEstimator()
	}
	s.estMemMu.Lock()
	defer s.estMemMu.Unlock()
	if time.Since(s.estMemAt) > 5*time.Second {
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		s.estMemVal = float64(ms.HeapAlloc) / 1048576.0
		s.estMemAt = time.Now()
	}
	return s.estMemVal
}

// accountedBytes is everything the store's self-accounting holds: the
// per-transmission and per-observation charges (trackedBytes) plus the
// observer-string sharing pool's own retention (#489). The pool term is never
// credited by eviction -- the canonical copies outlive the observations that
// share them -- so it is a floor the memory budget must respect rather than
// part of what an eviction pass can free.
// Caller holds s.mu: ingest and eviction update trackedBytes under s.mu.Lock.
func (s *PacketStore) accountedBytes() int64 {
	return s.trackedBytes + s.obsStrPool.retainedBytes()
}

// trackedMemoryMB returns the self-accounted packet store memory in MB.
// Caller holds s.mu: ingest and eviction update trackedBytes under s.mu.Lock.
func (s *PacketStore) trackedMemoryMB() float64 {
	return float64(s.accountedBytes()) / 1048576.0
}

// addByObserver appends obs to observer id's list in byObserver. A new key
// bumps byObserverGen, which tells the propagation index its observer set
// may have changed (#1258). Caller holds s.mu for writing.
func (s *PacketStore) addByObserver(id string, obs *StoreObs) {
	l, ok := s.byObserver[id]
	if !ok {
		s.byObserverGen++
	}
	s.byObserver[id] = append(l, obs)
}

// dropByObserver removes observer id from byObserver. It does not bump
// byObserverGen: the propagation index's observer set is a union that only
// grows (propResolverLocked adds, never removes), so a removal cannot
// change it (#1314). Caller holds s.mu for writing.
func (s *PacketStore) dropByObserver(id string) {
	delete(s.byObserver, id)
}

// EvictStale removes packets older than the retention window and/or exceeding
// the memory cap, with every in-memory membership they have. It runs no SQL.
// Must be called with s.mu held (Lock). Returns the number of packets evicted.
func (s *PacketStore) EvictStale() int {
	if s.retentionHours <= 0 && s.maxMemoryMB <= 0 {
		return 0
	}

	cutoffIdx := 0

	// Time-based eviction: find how many packets from the head are too old
	if s.retentionHours > 0 {
		cutoff := time.Now().UTC().Add(-time.Duration(s.retentionHours * float64(time.Hour))).Format(time.RFC3339)
		for cutoffIdx < len(s.packets) && s.packets[cutoffIdx].FirstSeen < cutoff {
			cutoffIdx++
		}
	}

	// Memory-based eviction: use self-accounted trackedBytes with watermark hysteresis.
	// High watermark = maxMemoryMB (trigger), low watermark = 85% (stop).
	// Safety cap: never evict more than 25% of packets in a single pass.
	if s.maxMemoryMB > 0 {
		highWatermark := int64(s.maxMemoryMB) * 1048576
		lowWatermark := int64(float64(highWatermark) * 0.85)
		accounted := s.accountedBytes()
		if accounted > highWatermark && len(s.packets) > 0 {
			// Evict from head until trackedBytes would drop below low watermark
			var bytesToEvict int64
			memCutoff := cutoffIdx
			for memCutoff < len(s.packets) && (accounted-bytesToEvict) > lowWatermark {
				bytesToEvict += s.evictionBytesLocked(s.packets[memCutoff])
				memCutoff++
			}
			// Safety cap: never evict more than 25% in a single pass
			maxEvict := len(s.packets) / 4
			if maxEvict < 1 {
				maxEvict = 1
			}
			if memCutoff > maxEvict {
				memCutoff = maxEvict
			}
			if memCutoff > cutoffIdx {
				cutoffIdx = memCutoff
			}
		}
	}

	return s.evictHeadLocked(cutoffIdx)
}

// evictionBytesLocked is what evicting tx releases from the tracked bytes:
// its charged bytes and each observation's. Caller holds s.mu.
func (s *PacketStore) evictionBytesLocked(tx *StoreTx) int64 {
	b := s.txChargedBytes(tx)
	for _, obs := range tx.Observations {
		b += estimateStoreObsBytes(obs)
	}
	return b
}

// evictHeadLocked removes the cutoffIdx oldest packets (the head of
// s.packets) with every in-memory membership they have, as EvictStale does.
// Caller holds s.mu (Lock). Returns the number evicted.
func (s *PacketStore) evictHeadLocked(cutoffIdx int) int {
	if cutoffIdx <= 0 {
		return 0
	}
	if cutoffIdx > len(s.packets) {
		cutoffIdx = len(s.packets)
	}

	evicting := s.packets[:cutoffIdx]
	s.invalidateNodeAnalyticsEvictionLocked(evicting)
	evictedObs := 0
	var evictedBytes int64

	// Build sets of evicted IDs for batch removal from secondary indexes
	evictedTxIDs := make(map[int]struct{}, cutoffIdx)
	evictedTxSet := make(map[*StoreTx]bool, cutoffIdx)
	for _, tx := range evicting {
		evictedTxSet[tx] = true
	}
	evictedObsIDs := make(map[int]struct{}, cutoffIdx*2)
	// Which observer IDs and payload types need filtering, and how many of
	// their entries this pass evicts: the filters stop when they found them
	// all (#2033).
	affectedObservers := make(map[string]int)
	affectedPayloadTypes := make(map[int]int)

	// First pass: remove from primary indexes (byHash, byTxID, byObsID),
	// collect IDs for batch secondary index cleanup, and handle non-index work
	for _, tx := range evicting {
		delete(s.byHash, tx.Hash)
		delete(s.byTxID, tx.ID)
		evictedTxIDs[tx.ID] = struct{}{}
		s.evictedMaxID = max(s.evictedMaxID, tx.ID)
		evictedBytes += s.txChargedBytes(tx)

		for _, obs := range tx.Observations {
			delete(s.byObsID, obs.ID)
			evictedObsIDs[obs.ID] = struct{}{}
			evictedBytes += estimateStoreObsBytes(obs)
			if obs.ObserverID != "" {
				affectedObservers[obs.ObserverID]++
			}
			evictedObs++
		}

		s.untrackAdvertPubkey(tx)
		if tx.PayloadType != nil {
			affectedPayloadTypes[*tx.PayloadType]++
		}

		// Its byNode memberships go in the sweep below; the record of the
		// path_json fallback relays goes here, after txChargedBytes read it.
		delete(s.fallbackByNode, tx)
	}
	// Remove from the resolved pubkey index: each affected list once per
	// batch (#2002).
	s.removeTxsFromResolvedPubkeyIndex(evictedTxIDs)
	// Remove from the path-hop index: raw AND resolved keys, all duplicates,
	// in one pass per batch (#115). See evictFromPathHopIndex.
	evictFromPathHopIndex(s.byPathHop, evictedTxSet, s.sharedIndexSlices())
	// ...and their record of indexed resolved keys (#158), so it stays
	// bounded by the live transmissions.
	for tx := range evictedTxSet {
		delete(s.pathHopResolved, tx)
	}
	s.invalidateRelayStatsCache()

	// Batch-remove from byObserver: one pass per affected observer slice,
	// up to its last evicted entry. The vacated tail is cleared, which would
	// otherwise keep evicted pointers alive until an append overwrote them
	// (#621).
	for obsID, n := range affectedObservers {
		filtered := deleteFirstN(s, s.byObserver[obsID], n, func(o *StoreObs) bool {
			_, evicted := evictedObsIDs[o.ID]
			return evicted
		})
		if len(filtered) == 0 {
			s.dropByObserver(obsID)
		} else {
			s.byObserver[obsID] = filtered
		}
	}

	// Batch-remove from byPayloadType: one pass per affected type slice, up
	// to its last evicted entry.
	for pt, n := range affectedPayloadTypes {
		filtered := deleteFirstN(s, s.byPayloadType[pt], n, func(t *StoreTx) bool {
			_, evicted := evictedTxIDs[t.ID]
			return evicted
		})
		if len(filtered) == 0 {
			delete(s.byPayloadType, pt)
		} else {
			s.byPayloadType[pt] = filtered
		}
	}

	// Remove from byNode and nodeTxIDs: one sweep of the actual memberships
	// per batch, as for byPathHop (#621, upstream PR 2327). Rebuilding the
	// keys missed resolved relays: they were taken from a SQL prefetch of
	// resolved_path, which the ingestor prunes on its own schedule and its
	// upsert can rewrite after the server indexed the old value. A list
	// without an evicted transmission is only read. While a relay pass reads
	// copied lists, a compacted list is a new slice (#2130).
	cow := s.sharedIndexSlices()
	for nodeKey, list := range s.byNode {
		filtered := deleteTxsFunc(list, cow, func(t *StoreTx) bool {
			if !evictedTxSet[t] {
				return false
			}
			s.unlistNodeTx(nodeKey, t)
			return true
		})
		if len(filtered) == len(list) {
			continue
		}
		if len(filtered) == 0 {
			delete(s.byNode, nodeKey)
		} else {
			s.byNode[nodeKey] = filtered
		}
	}

	// Remove from distance indexes — filter out records referencing evicted txs
	s.compactDistIndex(evictedTxSet)

	// Trim packets slice, clearing the vacated tail (#621).
	n := copy(s.packets, s.packets[cutoffIdx:])
	clear(s.packets[n:])
	s.packets = s.packets[:n]
	s.totalObs -= evictedObs

	evictCount := cutoffIdx
	atomic.AddInt64(&s.evicted, int64(evictCount))
	s.trackedBytes -= evictedBytes
	if s.trackedBytes < 0 {
		s.trackedBytes = 0
	}
	log.Printf("[store] Evicted %d packets (%d obs, freed ~%.1fMB, tracked ~%.1fMB)",
		evictCount, evictedObs, float64(evictedBytes)/1048576.0, s.trackedMemoryMB())

	// Eviction removes data — all caches may be affected
	s.invalidateCachesFor(cacheInvalidation{eviction: true})

	// Invalidate hash size cache
	s.hashSizeInfoMu.Lock()
	s.hashSizeInfoCache = nil
	s.hashSizeInfoMu.Unlock()

	// Compact resolved pubkey index after eviction sweep
	s.CompactResolvedPubkeyIndex()
	s.CheckResolvedPubkeyIndexSize()

	return evictCount
}

// deleteFirstN removes from list, in place and keeping the order, the
// entries del reports, reading entries only until it found n of them (#2033).
// The lists eviction filters are in arrival order, so a pass's entries are
// mostly at the head and the read stops there; an entry further on (a late
// observation, an older chunk the background load appended) is found by
// reading on, and a list holding fewer than n is read to its end. The
// vacated tail is cleared (#621). Caller holds s.mu for writing.
func deleteFirstN[T any](s *PacketStore, list []T, n int, del func(T) bool) []T {
	w, i, found := 0, 0, 0
	for ; i < len(list) && found < n; i++ {
		s.evictListReads++
		if del(list[i]) {
			found++
			continue
		}
		list[w] = list[i]
		w++
	}
	if w == i {
		return list
	}
	kept := w + copy(list[w:], list[i:])
	clear(list[kept:])
	return list[:kept]
}

// RunEviction acquires the write lock and runs eviction. Safe to call from
// a goroutine. Returns evicted count.
func (s *PacketStore) RunEviction() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.EvictStale()
}

// StartEvictionTicker starts a background goroutine that runs eviction every
// minute. Returns a stop function.
func (s *PacketStore) StartEvictionTicker() func() {
	if s.retentionHours <= 0 && s.maxMemoryMB <= 0 {
		return func() {} // no-op
	}
	ticker := time.NewTicker(1 * time.Minute)
	done := make(chan struct{})
	go func() {
		for {
			select {
			case <-ticker.C:
				s.RunEviction()
			case <-done:
				ticker.Stop()
				return
			}
		}
	}()
	return func() { close(done) }
}

// computeDistancesForTx computes distance records for a single transmission.
// buildHopContextPubkeys collects context pubkeys for hop disambiguation:
// the originator/sender pubkey plus any unambiguous-prefix anchors in the
// path (single-candidate prefixes — strong context). Used by callers of
// pm.resolveWithContext to light up tiers 1 and 2 of the resolver. See #1197.
//
// Returned pubkeys are de-duplicated and lowercased.
func buildHopContextPubkeys(tx *StoreTx, pm *prefixMap) []string {
	if tx == nil || pm == nil {
		return nil
	}
	return hopContextPubkeys(txSenderPubkey(tx), tx.ObserverID, txGetParsedPath(tx), pm)
}

// txSenderPubkey is the pubkey in the transmission's decoded payload, or "".
// It uses the cached ParsedDecoded() (sync.Once-gated) instead of
// re-unmarshaling: the callers are hot (3 distance sites + analytics
// topology, all 30k+ tx loops). See #1197 (carmack/adversarial r1).
func txSenderPubkey(tx *StoreTx) string {
	pk, _ := tx.ParsedDecoded()["pubKey"].(string)
	return pk
}

// hopContextPubkeys is buildHopContextPubkeys over values: the sender's
// pubkey, the observer ID and the parsed path of a transmission.
// The full distance build passes the copies it took under s.mu (#2033).
func hopContextPubkeys(senderPK, observerID string, path []string, pm *prefixMap) []string {
	if pm == nil {
		return nil
	}
	seen := make(map[string]struct{}, 16)
	out := make([]string, 0, 16)
	add := func(pk string) {
		if pk == "" {
			return
		}
		l := strings.ToLower(pk)
		if _, ok := seen[l]; ok {
			return
		}
		seen[l] = struct{}{}
		out = append(out, l)
	}

	// Sender / originator pubkey (txSenderPubkey), "" when there is none.
	add(senderPK)

	// Observer pubkey, where available. ObserverID is the observers.id PRIMARY
	// KEY from the MQTT topic — it is NOT guaranteed to be a node pubkey hex
	// (some observers register with arbitrary string ids like "myobserver").
	// Guard against polluting the context with non-pubkey strings: include
	// only when it parses as hex AND is long enough to plausibly be a pubkey
	// prefix. The full prefix-map lookup would also be acceptable, but the
	// hex+length check is O(len) and avoids one map probe per tx on a hot
	// path. See #1197 (adversarial r1 #4).
	if obs := observerID; obs != "" && len(obs) >= 4 && isHexLower(strings.ToLower(obs)) {
		add(obs)
	}

	// Unambiguous-prefix anchors: any hop in the path whose prefix has exactly
	// one candidate is a strong context signal.
	for _, hop := range path {
		h := strings.ToLower(hop)
		if cands, ok := pm.m[h]; ok && len(cands) == 1 {
			add(cands[0].PublicKey)
		}
	}

	return out
}

// isHexLower reports whether s consists only of [0-9a-f] (assumes already
// lowercased by caller). Used to guard ObserverID before adding it to the
// hop-disambiguation context, since ObserverID is a free-form observers.id
// and may not be a node pubkey hex.
func isHexLower(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// hasUpperASCII reports whether s contains any uppercase ASCII letter.
// Used by resolveWithContext tier-1 to skip the strings.ToLower allocation
// when the context pubkeys are already lowercased (the common case — see
// buildHopContextPubkeys / buildAggregateHopContextPubkeys, which lowercase
// on the way in). #1247.
func hasUpperASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			return true
		}
	}
	return false
}

// buildAggregateHopContextPubkeys gathers context across many txs for hot
// loops that resolve hops outside any per-tx scope (subpath/topology
// aggregations). Caller passes the slice of txs to consider; we union the
// per-tx contexts with de-dup. Used by call sites that read from precomputed
// indices or that resolve user-supplied hops.
//
// Result is order-independent in semantics; iteration order is deterministic
// only modulo Go's map iteration (acceptable — the resolver's tier-2 averages
// GPS positions and tier-3 picks the lex-smallest pubkey on ties, so context
// order does not affect the chosen candidate).
func buildAggregateHopContextPubkeys(txs []*StoreTx, pm *prefixMap) []string {
	if len(txs) == 0 || pm == nil {
		return nil
	}
	seen := make(map[string]struct{}, 32)
	var out []string
	for _, tx := range txs {
		for _, pk := range buildHopContextPubkeys(tx, pm) {
			if _, ok := seen[pk]; ok {
				continue
			}
			seen[pk] = struct{}{}
			out = append(out, pk)
		}
	}
	return out
}

// hopResolverPerTx returns (resolveHop, setContext). The cache is allocated
// once and cleared between txs; setContext rebinds the per-tx context. Used
// by all per-tx distance/topology loops to avoid 4× duplicate closure
// definitions and per-tx map allocation. See #1197 (adversarial r1 #7,
// carmack r1 #3).
//
// CONCURRENCY: NOT safe for concurrent use. The returned closures share
// mutable captured state — `contextPubkeys` is reassigned by setContext and
// read by resolveHop, and `hopCache` is mutated by both (resolveHop writes
// on miss, setContext clears wholesale). Callers MUST invoke both functions
// from a single goroutine for the lifetime of the (resolveHop, setContext)
// pair. If a future caller fans out per-tx work across goroutines, allocate
// a fresh resolver pair per goroutine. See #1199 item 4.
func (s *PacketStore) hopResolverPerTx(pm *prefixMap) (resolveHop func(string) *nodeInfo, setContext func([]string)) {
	hopCache := make(map[string]*nodeInfo, 16)
	var contextPubkeys []string
	// Hoist the atomic graph.Load() out of the per-hop closure body so we do
	// one Load per resolver instance, not one per resolveHop call (PR #1208
	// carmack #1). Pair (resolveHop, setContext) is documented single-
	// goroutine, single-request scope — pinning the graph here matches that
	// lifetime.
	graph := s.graph.Load()
	resolveHop = func(hop string) *nodeInfo {
		if cached, ok := hopCache[hop]; ok {
			return cached
		}
		r, _, _ := pm.resolveWithContext(hop, contextPubkeys, graph)
		hopCache[hop] = r
		return r
	}
	setContext = func(ctx []string) {
		contextPubkeys = ctx
		clear(hopCache)
	}
	return resolveHop, setContext
}

func computeDistancesForTx(in distTxInput, nodeByPk map[string]*nodeInfo, repeaterSet map[string]bool, resolveHop func(string) *nodeInfo) ([]distHopRecord, *distPathRecord) {
	tx := in.tx
	pathHops := in.hops
	if len(pathHops) == 0 {
		return nil, nil
	}

	resolved := make([]*nodeInfo, len(pathHops))
	for i, h := range pathHops {
		resolved[i] = resolveHop(h)
	}

	var senderNode *nodeInfo
	if tx.DecodedJSON != "" {
		var dec map[string]interface{}
		if json.Unmarshal([]byte(tx.DecodedJSON), &dec) == nil {
			if pk, ok := dec["pubKey"].(string); ok && pk != "" {
				senderNode = nodeByPk[pk]
			}
		}
	}

	chain := make([]*nodeInfo, 0, len(pathHops)+1)
	if senderNode != nil && senderNode.HasGPS {
		chain = append(chain, senderNode)
	}
	for _, r := range resolved {
		if r != nil && r.HasGPS {
			chain = append(chain, r)
		}
	}
	if len(chain) < 2 {
		return nil, nil
	}

	hourBucket := ""
	if len(in.firstSeen) >= 13 {
		hourBucket = in.firstSeen[:13]
	}

	var hopRecords []distHopRecord
	var hopDetails []distHopDetail
	pathDist := 0.0

	for i := 0; i < len(chain)-1; i++ {
		a, b := chain[i], chain[i+1]
		dist := haversineKm(a.Lat, a.Lon, b.Lat, b.Lon)
		if dist > 300 {
			continue
		}

		aRep := repeaterSet[a.PublicKey]
		bRep := repeaterSet[b.PublicKey]
		var hopType string
		if aRep && bRep {
			hopType = "R↔R"
		} else if !aRep && !bRep {
			hopType = "C↔C"
		} else {
			hopType = "C↔R"
		}

		roundedDist := math.Round(dist*100) / 100
		hopRecords = append(hopRecords, distHopRecord{
			FromName: a.Name, FromPk: a.PublicKey,
			ToName: b.Name, ToPk: b.PublicKey,
			Dist: roundedDist, Type: hopType,
			SNR: in.snr, Hash: in.hash, Timestamp: in.firstSeen,
			HourBucket: hourBucket, tx: tx,
		})
		hopDetails = append(hopDetails, distHopDetail{
			FromName: a.Name, FromPk: a.PublicKey,
			ToName: b.Name, ToPk: b.PublicKey,
			Dist: roundedDist,
		})
		pathDist += dist
	}

	if len(hopRecords) == 0 {
		return nil, nil
	}

	pathRec := &distPathRecord{
		Hash: in.hash, TotalDist: math.Round(pathDist*100) / 100,
		HopCount: len(hopDetails), Timestamp: in.firstSeen,
		Hops: hopDetails, tx: tx,
	}
	return hopRecords, pathRec
}

func filterTxSlice(s []*StoreTx, fn func(*StoreTx) bool) []*StoreTx {
	var result []*StoreTx
	for _, tx := range s {
		if fn(tx) {
			result = append(result, tx)
		}
	}
	return result
}

// countNonPrintable counts characters that are non-printable (< 0x20 except \n, \t)
// or invalid UTF-8 replacement characters. Mirrors the heuristic from #197.
func countNonPrintable(s string) int {
	count := 0
	for _, r := range s {
		if r < 0x20 && r != '\n' && r != '\t' {
			count++
		} else if r == utf8.RuneError {
			count++
		}
	}
	return count
}

// hasGarbageChars returns true if the string contains garbage (non-printable) data.
func hasGarbageChars(s string) bool {
	return s != "" && (!utf8.ValidString(s) || countNonPrintable(s) > 2)
}

// GetChannels returns channel list from in-memory packets (payload_type 5, decoded type CHAN).
func (s *PacketStore) GetChannels(region string) []map[string]interface{} {
	cacheKey := region

	s.channelsCacheMu.Lock()
	if s.channelsCacheRes != nil && s.channelsCacheKey == cacheKey && time.Now().Before(s.channelsCacheExp) {
		res := s.channelsCacheRes
		s.channelsCacheMu.Unlock()
		return res
	}
	s.channelsCacheMu.Unlock()

	type txSnapshot struct {
		firstSeen   string
		decodedJSON string
		hasRegion   bool
	}

	// Prepare the SQL-backed filter before taking the store snapshot.
	var regionObs map[string]bool
	if region != "" {
		regionObs = s.resolveRegionObservers(region)
	}
	s.mu.RLock()
	grpTxts := s.byPayloadType[5]
	snapshots := make([]txSnapshot, 0, len(grpTxts))
	for _, tx := range grpTxts {
		inRegion := true
		if regionObs != nil {
			inRegion = false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					inRegion = true
					break
				}
			}
		}
		snapshots = append(snapshots, txSnapshot{
			firstSeen:   tx.FirstSeen,
			decodedJSON: tx.DecodedJSON,
			hasRegion:   inRegion,
		})
	}
	s.mu.RUnlock()

	// JSON unmarshal outside the lock.
	type chanInfo struct {
		Hash         string
		Name         string
		LastMessage  interface{}
		LastSender   interface{}
		MessageCount int
		LastActivity string
		// OldestMessage is the earliest first_seen counted in MessageCount
		// (#1044), tracked in the same pass.
		OldestMessage string
	}
	type decodedGrp struct {
		Type    string `json:"type"`
		Channel string `json:"channel"`
		Text    string `json:"text"`
		Sender  string `json:"sender"`
	}
	channelMap := map[string]*chanInfo{}
	for _, snap := range snapshots {
		if !snap.hasRegion {
			continue
		}
		var decoded decodedGrp
		if json.Unmarshal([]byte(snap.decodedJSON), &decoded) != nil {
			continue
		}
		if decoded.Type != "CHAN" {
			continue
		}
		if hasGarbageChars(decoded.Channel) || hasGarbageChars(decoded.Text) {
			continue
		}
		channelName := decoded.Channel
		if channelName == "" {
			// Issue #1373: encrypted-no-key packets decode with channel="".
			// Previously we bucketed them under a literal "unknown" channel
			// which then leaked into /api/channels as a ghost entry next to
			// real channels (especially visible after the operator added a
			// PSK client-side). Skip them — they belong in encrypted-channels
			// analytics, not the user-facing channel list.
			continue
		}
		ch := channelMap[channelName]
		if ch == nil {
			ch = &chanInfo{Hash: channelName, Name: channelName, LastActivity: snap.firstSeen, OldestMessage: snap.firstSeen}
			channelMap[channelName] = ch
		}
		ch.MessageCount++
		if snap.firstSeen < ch.OldestMessage {
			ch.OldestMessage = snap.firstSeen
		}
		if snap.firstSeen >= ch.LastActivity {
			ch.LastActivity = snap.firstSeen
			if decoded.Text != "" {
				idx := strings.Index(decoded.Text, ": ")
				if idx > 0 {
					ch.LastMessage = decoded.Text[idx+2:]
				} else {
					ch.LastMessage = decoded.Text
				}
				if decoded.Sender != "" {
					ch.LastSender = decoded.Sender
				}
			}
		}
	}

	channels := make([]map[string]interface{}, 0, len(channelMap))
	for _, ch := range channelMap {
		channels = append(channels, map[string]interface{}{
			"hash": ch.Hash, "name": ch.Name,
			"lastMessage": ch.LastMessage, "lastSender": ch.LastSender,
			"messageCount": ch.MessageCount, "lastActivity": ch.LastActivity,
			"oldestMessage": ch.OldestMessage,
		})
	}

	// #688: scan decoded message text for #hashtag mentions and surface any
	// previously-unseen channel names as discovered channels. We dedup against
	// channelMap (matched by name) so a channel that already has traffic does
	// NOT also appear as discovered.
	discovered := map[string]string{} // name -> lastActivity
	for _, snap := range snapshots {
		if !snap.hasRegion {
			continue
		}
		var decoded decodedGrp
		if json.Unmarshal([]byte(snap.decodedJSON), &decoded) != nil {
			continue
		}
		if decoded.Type != "CHAN" || decoded.Text == "" {
			continue
		}
		if hasGarbageChars(decoded.Text) {
			continue
		}
		for _, tag := range extractHashtagsFromText(decoded.Text) {
			// Skip if already a known/decoded channel (by name with or without '#').
			bare := tag[1:]
			if _, ok := channelMap[tag]; ok {
				continue
			}
			if _, ok := channelMap[bare]; ok {
				continue
			}
			if existing, ok := discovered[tag]; !ok || snap.firstSeen > existing {
				discovered[tag] = snap.firstSeen
			}
		}
	}
	for name, lastActivity := range discovered {
		channels = append(channels, map[string]interface{}{
			"hash":         name,
			"name":         name,
			"lastMessage":  nil,
			"lastSender":   nil,
			"messageCount": 0,
			"lastActivity": lastActivity,
			"discovered":   true,
		})
	}

	s.channelsCacheMu.Lock()
	s.channelsCacheRes = channels
	s.channelsCacheKey = cacheKey
	s.channelsCacheExp = time.Now().Add(15 * time.Second)
	s.channelsCacheMu.Unlock()

	return channels
}

// GetEncryptedChannels returns undecryptable GRP_TXT channels from in-memory packets.
func (s *PacketStore) GetEncryptedChannels(region string) []map[string]interface{} {
	var regionObs map[string]bool
	if region != "" {
		regionObs = s.resolveRegionObservers(region)
	}
	s.mu.RLock()
	grpTxts := s.byPayloadType[5]

	type encInfo struct {
		hash         string
		messageCount int
		lastActivity string
	}
	type grpDec struct {
		Type             string      `json:"type"`
		ChannelHash      interface{} `json:"channelHash"`
		ChannelHashHex   string      `json:"channelHashHex"`
		DecryptionStatus string      `json:"decryptionStatus"`
	}
	channelMap := map[string]*encInfo{}

	for _, tx := range grpTxts {
		if regionObs != nil {
			match := false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					match = true
					break
				}
			}
			if !match {
				continue
			}
		}
		var decoded grpDec
		if json.Unmarshal([]byte(tx.DecodedJSON), &decoded) != nil {
			continue
		}
		if decoded.Type != "GRP_TXT" || decoded.DecryptionStatus != "no_key" {
			continue
		}
		chHash := decoded.ChannelHashHex
		if chHash == "" {
			if num, ok := decoded.ChannelHash.(float64); ok {
				chHash = fmt.Sprintf("%02X", int(num))
			}
		}
		if chHash == "" {
			chHash = "?"
		}
		ch := channelMap[chHash]
		if ch == nil {
			ch = &encInfo{hash: chHash, lastActivity: tx.FirstSeen}
			channelMap[chHash] = ch
		}
		ch.messageCount++
		if tx.FirstSeen >= ch.lastActivity {
			ch.lastActivity = tx.FirstSeen
		}
	}
	s.mu.RUnlock()

	channels := make([]map[string]interface{}, 0, len(channelMap))
	for _, ch := range channelMap {
		channels = append(channels, map[string]interface{}{
			"hash":         "enc_" + ch.hash,
			"name":         "Encrypted (0x" + ch.hash + ")",
			"lastMessage":  nil,
			"lastSender":   nil,
			"messageCount": ch.messageCount,
			"lastActivity": ch.lastActivity,
			"encrypted":    true,
		})
	}
	return channels
}

// GetChannelMessages returns deduplicated messages for a channel from in-memory packets.
func (s *PacketStore) GetChannelMessages(channelHash string, limit, offset int, region ...string) ([]map[string]interface{}, int) {
	support := currentScopeSupport(s.db)
	if limit <= 0 {
		limit = 100
	}

	type msgEntry struct {
		Data      map[string]interface{}
		Repeats   int
		Observers []string
	}
	msgMap := map[string]*msgEntry{}
	var msgOrder []string
	regionParam := ""
	if len(region) > 0 {
		regionParam = region[0]
	}
	regionObs := s.resolveRegionObservers(regionParam)
	s.mu.RLock()
	defer s.mu.RUnlock()

	// Iterate type-5 packets oldest-first (byPayloadType is ASC = oldest first)
	type decodedMsg struct {
		Type            string      `json:"type"`
		Channel         string      `json:"channel"`
		Text            string      `json:"text"`
		Sender          string      `json:"sender"`
		SenderTimestamp interface{} `json:"sender_timestamp"`
		PathLen         int         `json:"path_len"`
		// ChannelHashHex is the on-wire one-byte channel hash the decoder
		// took from the packet (see normalizeChannelHashHex). Emitted as
		// evidence only; legacy rows without it stay absent. Typed as
		// interface{}, not string: decoded_json is untrusted stored data,
		// and a struct-typed string field would fail the whole Unmarshal
		// (dropping the entire message) on a non-string stored value. The
		// raw value is instead handed to setChannelHashHex below, which
		// already validates it — mirroring the SQLite path in db.go, which
		// decodes into map[string]interface{} for the same reason.
		ChannelHashHex interface{} `json:"channelHashHex"`
	}

	grpTxts := s.byPayloadType[5]
	for _, tx := range grpTxts {
		if regionObs != nil {
			match := false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					match = true
					break
				}
			}
			if !match {
				continue
			}
		}

		if tx.DecodedJSON == "" {
			continue
		}

		var decoded decodedMsg
		if json.Unmarshal([]byte(tx.DecodedJSON), &decoded) != nil {
			continue
		}
		if decoded.Type != "CHAN" {
			continue
		}
		ch := decoded.Channel
		if ch == "" {
			ch = "unknown"
		}
		if ch != channelHash {
			continue
		}

		text := decoded.Text
		sender := decoded.Sender
		if sender == "" && text != "" {
			idx := strings.Index(text, ": ")
			if idx > 0 && idx < 50 {
				sender = text[:idx]
			}
		}

		dedupeKey := sender + ":" + tx.Hash

		if existing, ok := msgMap[dedupeKey]; ok {
			existing.Repeats++
			existing.Data["repeats"] = existing.Repeats
			// Add observer if new
			obsName := tx.ObserverName
			if obsName == "" {
				obsName = tx.ObserverID
			}
			if obsName != "" {
				found := false
				for _, o := range existing.Observers {
					if o == obsName {
						found = true
						break
					}
				}
				if !found {
					existing.Observers = append(existing.Observers, obsName)
					existing.Data["observers"] = existing.Observers
				}
			}
		} else {
			displaySender := sender
			displayText := text
			if text != "" {
				idx := strings.Index(text, ": ")
				if idx > 0 && idx < 50 {
					displaySender = text[:idx]
					displayText = text[idx+2:]
				}
			}

			hops := pathLen(tx.PathJSON)

			var snrVal interface{}
			if tx.SNR != nil {
				snrVal = *tx.SNR
			}

			senderTs := decoded.SenderTimestamp

			// Issue #1366: emit tx.LatestSeen (max observation timestamp,
			// server UTC) as the rendered timestamp — NOT tx.FirstSeen,
			// which stays pinned at the first-ever observation of a hash
			// and lags reality for heartbeat-style retransmissions. Fall
			// back to FirstSeen only when LatestSeen is empty (no obs).
			// sender_timestamp from the decoded payload is NOT used as the
			// rendered field: client RTCs are unreliable. It remains in
			// the response for debug surfaces.
			displayTs := tx.LatestSeen
			if displayTs == "" {
				displayTs = tx.FirstSeen
			}

			observers := []string{}
			obsName := tx.ObserverName
			if obsName == "" {
				obsName = tx.ObserverID
			}
			if obsName != "" {
				observers = []string{obsName}
			}

			entry := &msgEntry{
				Data: map[string]interface{}{
					"sender":                displaySender,
					"text":                  displayText,
					"timestamp":             strOrNil(displayTs),
					"first_seen":            strOrNil(tx.FirstSeen),
					"sender_timestamp":      senderTs,
					"packetId":              tx.ID,
					"packetHash":            strOrNil(tx.Hash),
					"repeats":               1,
					"observers":             observers,
					"hops":                  hops,
					"snr":                   snrVal,
					"scope":                 storeScopeNameValue(support, tx.ScopeName),
					"routeType":             intPtrOrNil(tx.RouteType),
					"entryPrefix":           pathFirstHop(tx.PathJSON),
					"observedPathHashSizes": tx.observedPathHashSizes(),
					"senderPathHashSize":    packetpath.SenderHashSize(tx.RawHex),
				},
				Repeats:   1,
				Observers: observers,
			}
			setChannelHashHex(entry.Data, decoded.ChannelHashHex)
			msgMap[dedupeKey] = entry
			msgOrder = append(msgOrder, dedupeKey)
		}
	}

	// Issue #1366 follow-up: msgOrder is in tx insertion order
	// (≈ FirstSeen ascending). Re-sort by the rendered timestamp field
	// (= LatestSeen, set above) ascending, so the page tail = newest
	// LatestSeen. Without this, a long-running heartbeat with old
	// FirstSeen but fresh LatestSeen ends up at the head of msgOrder
	// and gets sliced off by the tail selection below.
	sort.SliceStable(msgOrder, func(i, j int) bool {
		ti, _ := msgMap[msgOrder[i]].Data["timestamp"].(string)
		tj, _ := msgMap[msgOrder[j]].Data["timestamp"].(string)
		return ti < tj
	})

	total := len(msgOrder)
	// Return latest messages (tail)
	start := total - limit - offset
	if start < 0 {
		start = 0
	}
	end := total - offset
	if end < 0 {
		end = 0
	}
	if end > total {
		end = total
	}

	messages := make([]map[string]interface{}, 0, end-start)
	for i := start; i < end; i++ {
		messages = append(messages, msgMap[msgOrder[i]].Data)
	}
	return messages, total
}

// GetAnalyticsChannels returns full channel analytics computed from in-memory packets.
func (s *PacketStore) GetAnalyticsChannels(region, area string) map[string]interface{} {
	return s.GetAnalyticsChannelsWithWindow(region, area, TimeWindow{})
}

// GetAnalyticsChannelsWithWindow returns channel analytics for the given region,
// optionally bounded to a time window (issue #842). Zero TimeWindow = all data.
func (s *PacketStore) GetAnalyticsChannelsWithWindow(region, area string, window TimeWindow) map[string]interface{} {
	if region == "" && area == "" && window.IsZero() {
		s.analyticsRecomputerMu.RLock()
		rc := s.recompChannels
		s.analyticsRecomputerMu.RUnlock()
		if rc != nil {
			if v := rc.Load(); v != nil {
				if m, ok := v.(map[string]interface{}); ok {
					s.cacheMu.Lock()
					s.cacheHits++
					s.cacheMu.Unlock()
					return m
				}
			}
		}
	}
	cacheKey := region + "|" + area
	if !window.IsZero() {
		cacheKey += "|" + window.CacheKey()
	}
	s.cacheMu.Lock()
	if cached, ok := s.chanCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
		s.cacheHits++
		s.cacheMu.Unlock()
		return cached.data
	}
	s.cacheMisses++
	s.cacheMu.Unlock()

	result := s.computeAnalyticsChannels(region, area, window)

	s.cacheMu.Lock()
	putCachedResultLocked(s.chanCache, cacheKey, &cachedResult{data: result, expiresAt: time.Now().Add(s.rfCacheTTL)})
	s.cacheMu.Unlock()

	return result
}

// channelNameMatchesHash validates that a decrypted channel name hashes to the
// observed single-byte channel hash. This rejects rainbow-table mismatches where
// an observer's lookup table incorrectly maps a hash byte to the wrong name.
// Firmware invariant: channelHash = SHA256(SHA256("#name")[:16])[0]
func channelNameMatchesHash(name string, hashStr string) bool {
	expected, err := strconv.Atoi(hashStr)
	if err != nil {
		return false
	}
	chanName := name
	if !strings.HasPrefix(chanName, "#") {
		chanName = "#" + chanName
	}
	h1 := sha256.Sum256([]byte(chanName))
	h2 := sha256.Sum256(h1[:16])
	return int(h2[0]) == expected
}

// isPlaceholderName returns true if the name is a "chN" placeholder (not a real decrypted name).
func isPlaceholderName(name string) bool {
	if !strings.HasPrefix(name, "ch") {
		return false
	}
	_, err := strconv.Atoi(name[2:])
	return err == nil
}

func (s *PacketStore) computeAnalyticsChannels(region, area string, window TimeWindow) map[string]interface{} {
	var areaNodes map[string]bool
	if area != "" {
		areaNodes = s.resolveAreaNodes(area)
	}

	var regionObs map[string]bool
	if region != "" {
		regionObs = s.resolveRegionObservers(region)
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	// The hash keys below are canonical decimal byte strings or "?".
	// Compare valid bytes numerically and keep the unavailable hash last.
	hashLess := func(a, b string) bool {
		if a == "?" || b == "?" {
			return a != "?"
		}
		if len(a) != len(b) {
			return len(a) < len(b)
		}
		return a < b
	}

	// A byte is a hash bucket, not proof of channel identity. Keep both the
	// observed hash and the decoded name, and distinguish unknown traffic
	// even from a successfully decoded channel named "chNN".
	type channelIdentity struct {
		hash, name string
		encrypted  bool
	}
	type timelineIdentity struct {
		hour string
		channelIdentity
	}
	type chanInfo struct {
		channelIdentity
		Messages     int
		Senders      map[string]bool
		LastActivity string
	}

	channelMap := map[channelIdentity]*chanInfo{}
	senderCounts := map[string]int{}
	msgLengths := make([]int, 0)
	timeline := map[timelineIdentity]int{}

	grpTxts := s.byPayloadType[5]
	for _, tx := range grpTxts {
		if !window.Includes(tx.FirstSeen) {
			continue
		}
		if regionObs != nil {
			match := false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					match = true
					break
				}
			}
			if !match {
				continue
			}
		}
		if areaNodes != nil {
			d := tx.ParsedDecoded()
			pk, _ := d["public_key"].(string)
			if pk == "" {
				pk, _ = d["pubKey"].(string)
			}
			if pk == "" || !areaNodes[pk] {
				continue
			}
		}

		var decoded grpTxtDecoded
		if json.Unmarshal([]byte(tx.DecodedJSON), &decoded) != nil {
			continue
		}
		hash := decoded.channelHash()
		encrypted := !decoded.readable(hash)
		// The companion bridge constructs plaintext CHAN records with a local
		// channel index, no raw frame/hash/status, and the synthetic companion
		// observer. Keep their genuine sender/length statistics without
		// interpreting that local index as a wire byte or a named identity.
		bridgePlaintext := false
		if encrypted && tx.RawHex == "" && decoded.Type == "CHAN" && decoded.DecryptionStatus == "" &&
			decoded.ChannelHash == nil && decoded.ChannelHash2 == nil && decoded.ChannelHashHex == nil &&
			isPlaceholderName(decoded.Channel) && decoded.Text != "" {
			for _, obs := range tx.Observations {
				if obs.ObserverID == "companion" {
					bridgePlaintext = true
					break
				}
			}
			// The ingestor's bridge path does not create its synthetic
			// observer row. In V3 the observation may therefore have NULL
			// observer_idx. Recognise its exact synthetic transmission hash
			// (cmd/ingestor/main.go's "ch:" format), without inferring an
			// on-wire identity from the channel index or payload.
			if !bridgePlaintext && len(tx.Hash) == 16 {
				sum := sha256.Sum256([]byte("ch:" + decoded.Channel[2:] + ":" + decoded.Text + ":" + tx.FirstSeen))
				bridgePlaintext = tx.Hash == fmt.Sprintf("%x", sum[:8])
			}
		}
		name := decoded.Channel
		if encrypted {
			name = "ch" + hash
		}
		chKey := channelIdentity{hash: hash, name: name, encrypted: encrypted}

		ch := channelMap[chKey]
		if ch == nil {
			ch = &chanInfo{channelIdentity: chKey, Senders: map[string]bool{}, LastActivity: tx.FirstSeen}
			channelMap[chKey] = ch
		}
		ch.Messages++
		if tx.FirstSeen > ch.LastActivity {
			ch.LastActivity = tx.FirstSeen
		}

		if (!encrypted || bridgePlaintext) && decoded.Sender != "" {
			ch.Senders[decoded.Sender] = true
			senderCounts[decoded.Sender]++
		}
		if (!encrypted || bridgePlaintext) && decoded.Text != "" {
			msgLengths = append(msgLengths, len(decoded.Text))
		}

		// Timeline
		if len(tx.FirstSeen) >= 13 {
			hr := tx.FirstSeen[:13]
			key := timelineIdentity{hour: hr, channelIdentity: chKey}
			timeline[key]++
		}
	}

	channelList := make([]map[string]interface{}, 0, len(channelMap))
	decryptable := 0
	for _, c := range channelMap {
		if !c.encrypted {
			decryptable++
		}
		channelList = append(channelList, map[string]interface{}{
			"hash": c.hash, "name": c.name,
			"messages": c.Messages, "senders": len(c.Senders),
			"lastActivity": c.LastActivity, "encrypted": c.encrypted,
		})
	}
	// #256: channelMap iteration order is random; ties break on the full
	// identity so colliding hashes retain a stable order across recomputes.
	sort.Slice(channelList, func(i, j int) bool {
		mi, mj := channelList[i]["messages"].(int), channelList[j]["messages"].(int)
		if mi != mj {
			return mi > mj
		}
		hi, hj := channelList[i]["hash"].(string), channelList[j]["hash"].(string)
		if hi != hj {
			return hashLess(hi, hj)
		}
		ni, nj := channelList[i]["name"].(string), channelList[j]["name"].(string)
		if ni != nj {
			return ni < nj
		}
		return !channelList[i]["encrypted"].(bool) && channelList[j]["encrypted"].(bool)
	})

	// Top senders
	type senderEntry struct {
		name  string
		count int
	}
	senderList := make([]senderEntry, 0, len(senderCounts))
	for n, c := range senderCounts {
		senderList = append(senderList, senderEntry{n, c})
	}
	sort.Slice(senderList, func(i, j int) bool {
		if senderList[i].count != senderList[j].count {
			return senderList[i].count > senderList[j].count
		}
		return senderList[i].name < senderList[j].name
	})
	topSenders := make([]map[string]interface{}, 0)
	for i, e := range senderList {
		if i >= 15 {
			break
		}
		topSenders = append(topSenders, map[string]interface{}{"name": e.name, "count": e.count})
	}

	// Channel timeline
	type tlEntry struct {
		timelineIdentity
		count int
	}
	var tlList []tlEntry
	for key, count := range timeline {
		tlList = append(tlList, tlEntry{key, count})
	}
	sort.Slice(tlList, func(i, j int) bool {
		if tlList[i].hour != tlList[j].hour {
			return tlList[i].hour < tlList[j].hour
		}
		if tlList[i].name != tlList[j].name {
			return tlList[i].name < tlList[j].name
		}
		if tlList[i].hash != tlList[j].hash {
			return hashLess(tlList[i].hash, tlList[j].hash)
		}
		return !tlList[i].encrypted && tlList[j].encrypted
	})
	channelTimeline := make([]map[string]interface{}, 0, len(tlList))
	for _, e := range tlList {
		channelTimeline = append(channelTimeline, map[string]interface{}{
			"hour": e.hour, "channel": e.name, "count": e.count,
			"hash": e.hash, "encrypted": e.encrypted,
		})
	}

	return map[string]interface{}{
		"activeChannels":  len(channelList),
		"decryptable":     decryptable,
		"channels":        channelList,
		"topSenders":      topSenders,
		"channelTimeline": channelTimeline,
		"msgLengths":      msgLengths,
	}
}

// GetAnalyticsRF returns full RF analytics computed from in-memory observations.
func (s *PacketStore) GetAnalyticsRF(region, area string) map[string]interface{} {
	return s.GetAnalyticsRFWithWindow(region, area, TimeWindow{})
}

// GetAnalyticsRFWithWindow returns RF analytics bounded by an optional
// time window (issue #842). Zero TimeWindow = all data (backwards compatible).
func (s *PacketStore) GetAnalyticsRFWithWindow(region, area string, window TimeWindow) map[string]interface{} {
	if region == "" && area == "" && window.IsZero() {
		s.analyticsRecomputerMu.RLock()
		rc := s.recompRF
		s.analyticsRecomputerMu.RUnlock()
		if rc != nil {
			if v := rc.Load(); v != nil {
				if m, ok := v.(map[string]interface{}); ok {
					s.cacheMu.Lock()
					s.cacheHits++
					s.cacheMu.Unlock()
					return m
				}
			}
		}
	}
	cacheKey := region + "|" + area
	if !window.IsZero() {
		cacheKey += "|" + window.CacheKey()
	}
	s.cacheMu.Lock()
	if cached, ok := s.rfCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
		s.cacheHits++
		s.cacheMu.Unlock()
		return cached.data
	}
	s.cacheMisses++
	s.cacheMu.Unlock()

	result := s.computeAnalyticsRF(region, area, window)

	s.cacheMu.Lock()
	putCachedResultLocked(s.rfCache, cacheKey, &cachedResult{data: result, expiresAt: time.Now().Add(s.rfCacheTTL)})
	s.cacheMu.Unlock()

	return result
}

// rfTx is what computeAnalyticsRF reads of one transmission, copied under
// s.mu (#2130): the hash migration rewrites Hash, FirstSeen and the payload
// type, and pickBestObservation the display observation's SNR and RSSI.
// Observations are only appended past the copied length, and the fields
// the walk reads of one (Timestamp, SNR, RSSI) are set before it is
// published. tx is kept for ParsedDecoded (DecodedJSON never changes).
type rfTx struct {
	tx           *StoreTx
	Observations []*StoreObs
	Hash         string
	FirstSeen    string
	SNR, RSSI    *float64 // the display observation's (legacy transmissions)
	pt           int
	hasPT        bool
	rawLen       int
}

// copyRFTxs copies every transmission's RF inputs: O(transmissions) under
// the read lock (a writer waits about 20 ms at 300,000 transmissions,
// BenchmarkStoreLockHold2130/rf), the slice sized outside it as
// copyFirewallTxs does. totalObs is the store's observation count.
func (s *PacketStore) copyRFTxs() (out []rfTx, totalObs int) {
	s.mu.RLock()
	n := len(s.packets)
	s.mu.RUnlock()
	out = make([]rfTx, 0, n+n/16)
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, tx := range s.packets {
		c := rfTx{tx: tx, Observations: tx.Observations, Hash: tx.Hash, FirstSeen: tx.FirstSeen,
			SNR: tx.SNR, RSSI: tx.RSSI, rawLen: len(tx.RawHex)}
		if tx.PayloadType != nil {
			c.pt, c.hasPT = *tx.PayloadType, true
		}
		out = append(out, c)
	}
	return out, s.totalObs
}

func (s *PacketStore) computeAnalyticsRF(region, area string, window TimeWindow) map[string]interface{} {
	var areaNodes map[string]bool
	if area != "" {
		areaNodes = s.resolveAreaNodes(area)
	}

	ptNames := payloadTypeNames

	var regionObs map[string]bool
	if region != "" {
		regionObs = s.resolveRegionObservers(region)
	}
	// #2130: without a region (the recurring pass) the transmissions are
	// copied under the read lock and walked outside it; with one, the walk
	// over the region's observers holds the lock. Nothing after the walk
	// reads the store.
	var txs []rfTx
	var nPackets, estCap int
	if regionObs == nil {
		txs, estCap = s.copyRFTxs()
		nPackets = len(txs)
	} else {
		s.mu.RLock()
		nPackets, estCap = len(s.packets), s.totalObs
	}
	regionLocked := regionObs != nil
	defer func() {
		if regionLocked {
			s.mu.RUnlock()
		}
	}()

	// Collect all observations matching the region
	if estCap > 2000000 {
		estCap = 2000000
	}
	snrVals := make([]float64, 0, estCap/2)
	rssiVals := make([]float64, 0, estCap/2)
	packetSizes := make([]int, 0, nPackets)
	seenSizeHashes := make(map[string]bool, nPackets)
	seenTypeHashes := make(map[string]bool, nPackets)
	typeBuckets := map[int]int{}
	hourBuckets := map[string]int{}
	seenHourHash := make(map[string]bool, nPackets) // dedup packets-per-hour by hash+hour
	snrByType := map[string]*struct{ vals []float64 }{}
	sigTime := map[string]*struct {
		snrs  []float64
		count int
	}{}
	scatterAll := make([]struct{ snr, rssi float64 }, 0, estCap/4)
	totalObs := 0
	regionalHashes := make(map[string]bool, nPackets)
	var minTimestamp, maxTimestamp string

	if regionObs != nil {
		// Regional: iterate observations from matching observers
		for obsID := range regionObs {
			obsList := s.byObserver[obsID]
			for _, obs := range obsList {
				if !window.Includes(obs.Timestamp) {
					continue
				}
				totalObs++
				tx := s.byTxID[obs.TransmissionID]
				if areaNodes != nil && tx != nil {
					d := tx.ParsedDecoded()
					pk, _ := d["public_key"].(string)
					if pk == "" {
						pk, _ = d["pubKey"].(string)
					}
					if pk == "" || !areaNodes[pk] {
						continue
					}
				}
				hash := ""
				if tx != nil {
					hash = tx.Hash
				}
				if hash != "" {
					regionalHashes[hash] = true
				}

				ts := obs.Timestamp
				if ts != "" {
					if minTimestamp == "" || ts < minTimestamp {
						minTimestamp = ts
					}
					if ts > maxTimestamp {
						maxTimestamp = ts
					}
				}

				// SNR/RSSI
				if obs.SNR != nil {
					snrVals = append(snrVals, *obs.SNR)
					typeName := "UNK"
					if tx != nil && tx.PayloadType != nil {
						if n, ok := ptNames[*tx.PayloadType]; ok {
							typeName = n
						} else {
							typeName = fmt.Sprintf("UNK(%d)", *tx.PayloadType)
						}
					}
					if snrByType[typeName] == nil {
						snrByType[typeName] = &struct{ vals []float64 }{}
					}
					snrByType[typeName].vals = append(snrByType[typeName].vals, *obs.SNR)

					if obs.RSSI != nil {
						scatterAll = append(scatterAll, struct{ snr, rssi float64 }{*obs.SNR, *obs.RSSI})
					}

					// Signal over time
					if len(ts) >= 13 {
						hr := ts[:13]
						if sigTime[hr] == nil {
							sigTime[hr] = &struct {
								snrs  []float64
								count int
							}{}
						}
						sigTime[hr].snrs = append(sigTime[hr].snrs, *obs.SNR)
						sigTime[hr].count++
					}
				}
				if obs.RSSI != nil {
					rssiVals = append(rssiVals, *obs.RSSI)
				}

				// Packets per hour (unique by hash per hour)
				if len(ts) >= 13 {
					hr := ts[:13]
					hk := hash + "|" + hr
					if hash == "" || !seenHourHash[hk] {
						if hash != "" {
							seenHourHash[hk] = true
						}
						hourBuckets[hr]++
					}
				}

				// Packet sizes (unique by hash)
				if hash != "" && !seenSizeHashes[hash] && tx != nil && tx.RawHex != "" {
					seenSizeHashes[hash] = true
					packetSizes = append(packetSizes, len(tx.RawHex)/2)
				}

				// Payload type distribution (unique by hash)
				if hash != "" && !seenTypeHashes[hash] && tx != nil && tx.PayloadType != nil {
					seenTypeHashes[hash] = true
					typeBuckets[*tx.PayloadType]++
				}
			}
		}
		regionLocked = false
		s.mu.RUnlock()
	} else {
		// No region: iterate all transmissions and their observations
		for i := range txs {
			tx := &txs[i]
			// Window filter: skip transmissions outside the requested window.
			// We use tx.FirstSeen as the bounding timestamp; per-obs window
			// filter below handles cases where individual obs timestamps differ.
			if !window.Includes(tx.FirstSeen) {
				continue
			}
			if areaNodes != nil {
				d := tx.tx.ParsedDecoded()
				pk, _ := d["public_key"].(string)
				if pk == "" {
					pk, _ = d["pubKey"].(string)
				}
				if pk == "" || !areaNodes[pk] {
					continue
				}
			}
			hash := tx.Hash
			if hash != "" {
				regionalHashes[hash] = true
				if !seenSizeHashes[hash] && tx.rawLen != 0 {
					seenSizeHashes[hash] = true
					packetSizes = append(packetSizes, tx.rawLen/2)
				}
				if !seenTypeHashes[hash] && tx.hasPT {
					seenTypeHashes[hash] = true
					typeBuckets[tx.pt]++
				}
			}

			// Pre-resolve type name once per transmission
			typeName := "UNK"
			if tx.hasPT {
				if n, ok := ptNames[tx.pt]; ok {
					typeName = n
				} else {
					typeName = fmt.Sprintf("UNK(%d)", tx.pt)
				}
			}

			if len(tx.Observations) > 0 {
				for _, obs := range tx.Observations {
					totalObs++
					ts := obs.Timestamp
					if ts != "" {
						if minTimestamp == "" || ts < minTimestamp {
							minTimestamp = ts
						}
						if ts > maxTimestamp {
							maxTimestamp = ts
						}
					}

					if obs.SNR != nil {
						snr := *obs.SNR
						snrVals = append(snrVals, snr)
						entry := snrByType[typeName]
						if entry == nil {
							entry = &struct{ vals []float64 }{}
							snrByType[typeName] = entry
						}
						entry.vals = append(entry.vals, snr)

						if obs.RSSI != nil {
							scatterAll = append(scatterAll, struct{ snr, rssi float64 }{snr, *obs.RSSI})
						}

						if len(ts) >= 13 {
							hr := ts[:13]
							st := sigTime[hr]
							if st == nil {
								st = &struct {
									snrs  []float64
									count int
								}{}
								sigTime[hr] = st
							}
							st.snrs = append(st.snrs, snr)
							st.count++
						}
					}
					if obs.RSSI != nil {
						rssiVals = append(rssiVals, *obs.RSSI)
					}

					if len(ts) >= 13 {
						hr := ts[:13]
						hk := hash + "|" + hr
						if hash == "" || !seenHourHash[hk] {
							if hash != "" {
								seenHourHash[hk] = true
							}
							hourBuckets[hr]++
						}
					}
				}
			} else {
				// Legacy: transmission without observations
				totalObs++
				if tx.SNR != nil {
					snrVals = append(snrVals, *tx.SNR)
				}
				if tx.RSSI != nil {
					rssiVals = append(rssiVals, *tx.RSSI)
				}
				ts := tx.FirstSeen
				if ts != "" {
					if minTimestamp == "" || ts < minTimestamp {
						minTimestamp = ts
					}
					if ts > maxTimestamp {
						maxTimestamp = ts
					}
				}
				if len(ts) >= 13 {
					hourBuckets[ts[:13]]++
				}
			}
		}
	}

	// Stats helpers
	stddevF64 := func(arr []float64, avg float64) float64 {
		if len(arr) == 0 {
			return 0
		}
		sum := 0.0
		for _, v := range arr {
			d := v - avg
			sum += d * d
		}
		return math.Sqrt(sum / float64(len(arr)))
	}
	minF64 := func(arr []float64) float64 {
		if len(arr) == 0 {
			return 0
		}
		m := arr[0]
		for _, v := range arr[1:] {
			if v < m {
				m = v
			}
		}
		return m
	}
	maxF64 := func(arr []float64) float64 {
		if len(arr) == 0 {
			return 0
		}
		m := arr[0]
		for _, v := range arr[1:] {
			if v > m {
				m = v
			}
		}
		return m
	}
	minInt := func(arr []int) int {
		if len(arr) == 0 {
			return 0
		}
		m := arr[0]
		for _, v := range arr[1:] {
			if v < m {
				m = v
			}
		}
		return m
	}
	maxInt := func(arr []int) int {
		if len(arr) == 0 {
			return 0
		}
		m := arr[0]
		for _, v := range arr[1:] {
			if v > m {
				m = v
			}
		}
		return m
	}

	// Sort snrVals and rssiVals once; reuse sorted order for min/max/median
	// instead of copying+sorting per stat call (#366).
	sort.Float64s(snrVals)
	sort.Float64s(rssiVals)

	snrAvg := 0.0
	if len(snrVals) > 0 {
		sum := 0.0
		for _, v := range snrVals {
			sum += v
		}
		snrAvg = sum / float64(len(snrVals))
	}
	rssiAvg := 0.0
	if len(rssiVals) > 0 {
		sum := 0.0
		for _, v := range rssiVals {
			sum += v
		}
		rssiAvg = sum / float64(len(rssiVals))
	}

	// Packets per hour
	type hourCount struct {
		Hour  string `json:"hour"`
		Count int    `json:"count"`
	}
	hourKeys := make([]string, 0, len(hourBuckets))
	for k := range hourBuckets {
		hourKeys = append(hourKeys, k)
	}
	sort.Strings(hourKeys)
	packetsPerHour := make([]hourCount, len(hourKeys))
	for i, k := range hourKeys {
		packetsPerHour[i] = hourCount{Hour: k, Count: hourBuckets[k]}
	}

	// Payload types
	type ptEntry struct {
		Type  int    `json:"type"`
		Name  string `json:"name"`
		Count int    `json:"count"`
	}
	payloadTypes := make([]ptEntry, 0, len(typeBuckets))
	for t, c := range typeBuckets {
		name := ptNames[t]
		if name == "" {
			name = fmt.Sprintf("UNK(%d)", t)
		}
		payloadTypes = append(payloadTypes, ptEntry{Type: t, Name: name, Count: c})
	}
	// #256: built from maps; ties break on the map key for a stable order.
	sort.Slice(payloadTypes, func(i, j int) bool {
		if payloadTypes[i].Count != payloadTypes[j].Count {
			return payloadTypes[i].Count > payloadTypes[j].Count
		}
		return payloadTypes[i].Type < payloadTypes[j].Type
	})

	// SNR by type
	type snrTypeEntry struct {
		Name  string  `json:"name"`
		Count int     `json:"count"`
		Avg   float64 `json:"avg"`
		Min   float64 `json:"min"`
		Max   float64 `json:"max"`
	}
	snrByTypeArr := make([]snrTypeEntry, 0, len(snrByType))
	for name, d := range snrByType {
		sum := 0.0
		for _, v := range d.vals {
			sum += v
		}
		snrByTypeArr = append(snrByTypeArr, snrTypeEntry{
			Name: name, Count: len(d.vals),
			Avg: sum / float64(len(d.vals)),
			Min: minF64(d.vals), Max: maxF64(d.vals),
		})
	}
	sort.Slice(snrByTypeArr, func(i, j int) bool {
		if snrByTypeArr[i].Count != snrByTypeArr[j].Count {
			return snrByTypeArr[i].Count > snrByTypeArr[j].Count
		}
		return snrByTypeArr[i].Name < snrByTypeArr[j].Name
	})

	// Signal over time
	type sigTimeEntry struct {
		Hour   string  `json:"hour"`
		Count  int     `json:"count"`
		AvgSnr float64 `json:"avgSnr"`
	}
	sigKeys := make([]string, 0, len(sigTime))
	for k := range sigTime {
		sigKeys = append(sigKeys, k)
	}
	sort.Strings(sigKeys)
	signalOverTime := make([]sigTimeEntry, len(sigKeys))
	for i, k := range sigKeys {
		d := sigTime[k]
		sum := 0.0
		for _, v := range d.snrs {
			sum += v
		}
		signalOverTime[i] = sigTimeEntry{Hour: k, Count: d.count, AvgSnr: sum / float64(d.count)}
	}

	// Scatter (downsample to 500)
	type scatterPoint struct {
		SNR  float64 `json:"snr"`
		RSSI float64 `json:"rssi"`
	}
	scatterStep := 1
	if len(scatterAll) > 500 {
		scatterStep = len(scatterAll) / 500
	}
	scatterData := make([]scatterPoint, 0, 500)
	for i, p := range scatterAll {
		if i%scatterStep == 0 {
			scatterData = append(scatterData, scatterPoint{SNR: p.snr, RSSI: p.rssi})
		}
	}

	// Histograms
	buildHistogramF64 := func(values []float64, bins int) map[string]interface{} {
		if len(values) == 0 {
			return map[string]interface{}{"bins": []interface{}{}, "min": 0, "max": 0}
		}
		mn, mx := minF64(values), maxF64(values)
		rng := mx - mn
		if rng == 0 {
			rng = 1
		}
		binWidth := rng / float64(bins)
		counts := make([]int, bins)
		for _, v := range values {
			idx := int((v - mn) / binWidth)
			if idx >= bins {
				idx = bins - 1
			}
			counts[idx]++
		}
		binArr := make([]map[string]interface{}, bins)
		for i, c := range counts {
			binArr[i] = map[string]interface{}{"x": mn + float64(i)*binWidth, "w": binWidth, "count": c}
		}
		return map[string]interface{}{"bins": binArr, "min": mn, "max": mx}
	}
	buildHistogramInt := func(values []int, bins int) map[string]interface{} {
		if len(values) == 0 {
			return map[string]interface{}{"bins": []interface{}{}, "min": 0, "max": 0}
		}
		mn, mx := float64(minInt(values)), float64(maxInt(values))
		rng := mx - mn
		if rng == 0 {
			rng = 1
		}
		binWidth := rng / float64(bins)
		counts := make([]int, bins)
		for _, v := range values {
			idx := int((float64(v) - mn) / binWidth)
			if idx >= bins {
				idx = bins - 1
			}
			counts[idx]++
		}
		binArr := make([]map[string]interface{}, bins)
		for i, c := range counts {
			binArr[i] = map[string]interface{}{"x": mn + float64(i)*binWidth, "w": binWidth, "count": c}
		}
		return map[string]interface{}{"bins": binArr, "min": mn, "max": mx}
	}

	snrHistogram := buildHistogramF64(snrVals, 20)
	rssiHistogram := buildHistogramF64(rssiVals, 20)
	sizeHistogram := buildHistogramInt(packetSizes, 25)

	// Time span from min/max timestamps tracked during first pass
	timeSpanHours := 0.0
	if minTimestamp != "" && maxTimestamp != "" && minTimestamp != maxTimestamp {
		// Parse only 2 timestamps instead of 1.2M
		parseTS := func(ts string) (time.Time, bool) {
			t, err := time.Parse("2006-01-02 15:04:05", ts)
			if err != nil {
				t, err = time.Parse(time.RFC3339, ts)
			}
			if err != nil {
				return time.Time{}, false
			}
			return t, true
		}
		if tMin, ok := parseTS(minTimestamp); ok {
			if tMax, ok := parseTS(maxTimestamp); ok {
				timeSpanHours = float64(tMax.UnixMilli()-tMin.UnixMilli()) / 3600000.0
			}
		}
	}

	// Avg packet size
	avgPktSize := 0
	if len(packetSizes) > 0 {
		sum := 0
		for _, v := range packetSizes {
			sum += v
		}
		avgPktSize = sum / len(packetSizes)
	}

	// snrVals and rssiVals are already sorted — read min/max/median directly.
	snrStats := map[string]interface{}{"min": 0.0, "max": 0.0, "avg": 0.0, "median": 0.0, "stddev": 0.0}
	if len(snrVals) > 0 {
		snrStats = map[string]interface{}{
			"min": snrVals[0], "max": snrVals[len(snrVals)-1],
			"avg": snrAvg, "median": snrVals[len(snrVals)/2],
			"stddev": stddevF64(snrVals, snrAvg),
		}
	}
	rssiStats := map[string]interface{}{"min": 0.0, "max": 0.0, "avg": 0.0, "median": 0.0, "stddev": 0.0}
	if len(rssiVals) > 0 {
		rssiStats = map[string]interface{}{
			"min": rssiVals[0], "max": rssiVals[len(rssiVals)-1],
			"avg": rssiAvg, "median": rssiVals[len(rssiVals)/2],
			"stddev": stddevF64(rssiVals, rssiAvg),
		}
	}

	return map[string]interface{}{
		"totalPackets":       len(snrVals),
		"totalAllPackets":    totalObs,
		"totalTransmissions": len(regionalHashes),
		"snr":                snrStats,
		"rssi":               rssiStats,
		"snrValues":          snrHistogram,
		"rssiValues":         rssiHistogram,
		"packetSizes":        sizeHistogram,
		"minPacketSize":      minInt(packetSizes),
		"maxPacketSize":      maxInt(packetSizes),
		"avgPacketSize":      avgPktSize,
		"packetsPerHour":     packetsPerHour,
		"payloadTypes":       payloadTypes,
		"snrByType":          snrByTypeArr,
		"signalOverTime":     signalOverTime,
		"scatterData":        scatterData,
		"timeSpanHours":      timeSpanHours,
	}
}

// --- Topology Analytics ---

const nodeCacheTTL = 30 * time.Second

type nodeInfo struct {
	PublicKey        string
	Name             string
	Role             string
	Lat              float64
	Lon              float64
	HasGPS           bool
	LastSeen         time.Time
	FirstSeen        string // RFC3339; populated by buildNodeInfoMap for callers that need it (e.g. /api/nodes/{pk}/reach)
	ObservationCount int    // count of advertisements/observations; used for tier-3 tiebreak in resolveWithContext
}

// parseNodeTimestamp reads a nodes.last_seen / first_seen value: RFC3339,
// or SQLite's "2006-01-02 15:04:05" (UTC). Zero when empty or unreadable.
func parseNodeTimestamp(s string) time.Time {
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t
	}
	if t, err := time.Parse("2006-01-02 15:04:05", s); err == nil {
		return t
	}
	return time.Time{}
}

// schemaDegradationLogged is now a PacketStore field (see type definition) so
// each store/test instance has a fresh dedupe set. Issue #1199 item 5: the
// prior package-level sync.Map silently suppressed re-emission across tests.

func (s *PacketStore) logSchemaDegradationOnce(msg string) {
	if _, loaded := s.schemaDegradationLogged.LoadOrStore(msg, true); !loaded {
		log.Printf("[store] schema-degradation: %s", msg)
	}
}

// getAllNodes returns every row of the nodes table, or ok=false if the read
// was interrupted — never a silently truncated slice. A genuine mid-scan DB
// error (lock contention, I/O) must not be mistaken for "no more rows":
// rows.Next() ends the loop the same way either way, so only rows.Err()
// after the loop tells them apart (#593, port of upstream #2277).
//
// ok=false means the read failed: the deepest schema rung's Query errored,
// or rows.Err() reported an interruption. A row that fails to Scan is a
// different thing — a malformed row (nodes.public_key is a bare TEXT
// PRIMARY KEY, so SQLite admits one NULL, and a non-numeric lat/lon fails
// the same way). Those are skipped, logged and counted the way scanReachRows
// already discards malformed rows, so one bad row cannot permanently disable
// the shared node cache for every caller (round-2 review F1).
func (s *PacketStore) getAllNodes() ([]nodeInfo, bool) {
	return s.readNodes(nil)
}

// The propagation index also needs keys whose metadata failed to scan.
// Keep them out of the directory, but retain them as collision vetoes.
func (s *PacketStore) readNodes(skippedKeys *[]nodeInfo) ([]nodeInfo, bool) {
	// Schema probe: try richest → leanest. Logs a one-shot warning at each
	// rung when we fall back to a thinner schema so operators see that a
	// column is missing and the new tiebreak features are degraded. See
	// #1197 (adversarial r1 #10). first_seen was added (#1627 r3) so callers
	// like /api/nodes/{pk}/reach can avoid a per-request single-row SELECT;
	// we fold it into the cached load (see getCachedNodesAndPM, 30s TTL) so
	// the 4 buildNodeInfoMap call sites don't each pay for a fresh scan.
	rows, err := s.db.conn.Query("SELECT public_key, name, role, lat, lon, last_seen, COALESCE(advert_count, 0), COALESCE(first_seen, '') FROM nodes")
	hasLastSeen := true
	hasAdvertCount := true
	hasFirstSeen := true
	if err != nil {
		s.logSchemaDegradationOnce("nodes.first_seen missing — buildNodeInfoMap will not populate FirstSeen for /api/nodes/{pk}/reach and friends")
		hasFirstSeen = false
		rows, err = s.db.conn.Query("SELECT public_key, name, role, lat, lon, last_seen, COALESCE(advert_count, 0) FROM nodes")
		if err != nil {
			s.logSchemaDegradationOnce("nodes.advert_count missing — tier-3/4 ObservationCount tiebreak degraded; resolveWithContext will fall back to lex-pubkey order")
			rows, err = s.db.conn.Query("SELECT public_key, name, role, lat, lon, last_seen FROM nodes")
			hasAdvertCount = false
			if err != nil {
				s.logSchemaDegradationOnce("nodes.last_seen missing — node freshness signal unavailable")
				rows, err = s.db.conn.Query("SELECT public_key, name, role, lat, lon FROM nodes")
				hasLastSeen = false
				if err != nil {
					return nil, false
				}
			}
		}
	}
	defer rows.Close()
	// An empty roster is complete. A nil slice indicates a failed cold read.
	nodes := make([]nodeInfo, 0)
	var skipped int // malformed rows discarded — surfaced below so schema/ingest bugs aren't silent
	for rows.Next() {
		var pk string
		var name, role sql.NullString
		var lat, lon sql.NullFloat64
		var lastSeen sql.NullString
		var advertCount sql.NullInt64
		var firstSeen sql.NullString
		var scanErr error
		if hasFirstSeen {
			scanErr = rows.Scan(&pk, &name, &role, &lat, &lon, &lastSeen, &advertCount, &firstSeen)
		} else if hasAdvertCount {
			scanErr = rows.Scan(&pk, &name, &role, &lat, &lon, &lastSeen, &advertCount)
		} else if hasLastSeen {
			scanErr = rows.Scan(&pk, &name, &role, &lat, &lon, &lastSeen)
		} else {
			scanErr = rows.Scan(&pk, &name, &role, &lat, &lon)
		}
		if scanErr != nil {
			if skippedKeys != nil && pk != "" {
				*skippedKeys = append(*skippedKeys, nodeInfo{PublicKey: pk})
			}
			skipped++
			continue
		}
		n := nodeInfo{PublicKey: pk, Name: nullStrVal(name), Role: nullStrVal(role)}
		if hasFirstSeen && firstSeen.Valid {
			n.FirstSeen = firstSeen.String
		}
		if lat.Valid && lon.Valid {
			n.Lat = lat.Float64
			n.Lon = lon.Float64
			n.HasGPS = !(n.Lat == 0 && n.Lon == 0)
		}
		if hasLastSeen && lastSeen.Valid {
			n.LastSeen = parseNodeTimestamp(lastSeen.String)
		}
		if hasAdvertCount && advertCount.Valid {
			n.ObservationCount = int(advertCount.Int64)
		}
		nodes = append(nodes, n)
	}
	if skipped > 0 {
		log.Printf("[store] getAllNodes discarded %d malformed nodes rows (kept %d)", skipped, len(nodes))
	}
	if err := rows.Err(); err != nil {
		log.Printf("[store] getAllNodes iteration failed: %v", err)
		return nil, false
	}
	return nodes, true
}

type prefixMap struct {
	m map[string][]nodeInfo
	// Only populated when the scan discarded malformed metadata.
	propRoster []nodeInfo
	// nonRelay holds lowercase pubkeys of observer-known nodes that have
	// advertised `repeat:off` in their MQTT /status message (issue #1290).
	// Such nodes are pure listeners and must never be selected as a
	// path-hop candidate by resolveWithContext, since by firmware
	// contract they do not forward packets. nil/empty preserves the
	// pre-#1290 behavior (every prefix-matching node is a candidate).
	nonRelay map[string]struct{}
}

// without returns a view of pm that never picks the given lower-case
// pubkeys, as if those nodes did not exist (#410). It shares pm's candidate
// lists and leaves pm unchanged.
func (pm *prefixMap) without(pubkeys map[string]bool) *prefixMap {
	excluded := make(map[string]struct{}, len(pm.nonRelay)+len(pubkeys))
	for pk := range pm.nonRelay {
		excluded[pk] = struct{}{}
	}
	for pk := range pubkeys {
		excluded[pk] = struct{}{}
	}
	return &prefixMap{m: pm.m, nonRelay: excluded}
}

// markNonRelay registers a set of lowercase pubkeys as listener-only.
// Called by the server when wiring the prefix map after reading the
// observers table's can_relay column. Issue #1290.
func (pm *prefixMap) markNonRelay(pubkeys []string) {
	if pm == nil {
		return
	}
	if pm.nonRelay == nil {
		pm.nonRelay = make(map[string]struct{}, len(pubkeys))
	}
	for _, pk := range pubkeys {
		pm.nonRelay[strings.ToLower(pk)] = struct{}{}
	}
}

// maxPrefixLen caps prefix map entries. MeshCore path hops use 2–6 char
// prefixes; 8 gives comfortable headroom while cutting map size from ~31×N
// entries to ~7×N (+ 1 full-key entry per node for exact-match lookups).
const maxPrefixLen = 8

// canAppearInPath returns true if the node's role allows it to appear as a
// path hop.  Only repeaters, room servers, and rooms can forward packets;
// companions and sensors originate but never relay.
func canAppearInPath(role string) bool {
	r := strings.ToLower(role)
	return strings.Contains(r, "repeater") || strings.Contains(r, "room_server") || r == "room"
}

func buildPrefixMap(nodes []nodeInfo) *prefixMap {
	pm := &prefixMap{m: make(map[string][]nodeInfo, len(nodes)*(maxPrefixLen+1))}
	for _, n := range nodes {
		if !canAppearInPath(n.Role) {
			continue
		}
		pk := strings.ToLower(n.PublicKey)
		maxLen := maxPrefixLen
		if maxLen > len(pk) {
			maxLen = len(pk)
		}
		for l := 2; l <= maxLen; l++ {
			pfx := pk[:l]
			pm.m[pfx] = append(pm.m[pfx], n)
		}
		// Always add full pubkey so exact-match lookups work.
		if len(pk) > maxPrefixLen {
			pm.m[pk] = append(pm.m[pk], n)
		}
	}
	return pm
}

// getCachedNodesAndPM returns an immutable node snapshot, rebuilding if stale.
// Call WITHOUT s.mu: cold/expired reads wait for SQL. A request keeps its
// snapshot even if invalidated concurrently, but never republishes it then.
func (s *PacketStore) getCachedNodesAndPM() ([]nodeInfo, *prefixMap) {
	nodes, pm, _ := s.getCachedNodesAndPMOK()
	return nodes, pm
}

// getCachedNodesAndPMOK is getCachedNodesAndPM with the completeness of the
// returned snapshot reported. ok=false means the refresh failed and there was
// no complete snapshot to fall back on (a cold start), so what comes back is
// the empty-but-valid fallback rather than the whole nodes table. Callers
// that cache what they derive from it — Reach, whose response cache has a
// 5-minute TTL — must treat that as a backend failure instead of publishing
// a report with no links in it (round-2 review F2). The many callers that
// cannot act on a failure keep using getCachedNodesAndPM.
func (s *PacketStore) getCachedNodesAndPMOK() ([]nodeInfo, *prefixMap, bool) {
	s.cacheMu.Lock()
	if s.nodeCache != nil && time.Since(s.nodeCacheTime) < nodeCacheTTL {
		nodes, pm := s.nodeCache, s.nodePM
		s.cacheMu.Unlock()
		return nodes, pm, true
	}
	s.cacheMu.Unlock()

	type nodeSnapshot struct {
		nodes []nodeInfo
		pm    *prefixMap
		ok    bool
	}
	v, _, _ := s.nodeCacheLoad.Do("nodes", func() (interface{}, error) {
		s.cacheMu.Lock()
		if s.nodeCache != nil && time.Since(s.nodeCacheTime) < nodeCacheTTL {
			out := nodeSnapshot{s.nodeCache, s.nodePM, true}
			s.cacheMu.Unlock()
			return out, nil
		}
		gen := s.nodeCacheGen
		staleNodes, stalePM := s.nodeCache, s.nodePM
		s.cacheMu.Unlock()
		var skippedKeys []nodeInfo
		nodes, ok := s.readNodes(&skippedKeys)
		if !ok {
			// A mid-scan failure (lock contention, I/O, interrupted read)
			// must not replace a complete cached snapshot with a partial or
			// empty one — every consumer (buildNodeInfoMap, Reach's path-hash
			// resolver) would then silently lose nodes until the next
			// successful refresh. Keep serving whatever was cached, stale or
			// not, and let the next call retry (#593, port of upstream #2277).
			// On a cold start (nothing cached yet) stalePM is nil: every
			// caller of getCachedNodesAndPM relies on a non-nil *prefixMap,
			// so fall back to buildPrefixMap's empty-but-valid map, same as
			// the pre-fix behaviour for a genuinely empty nodes table — and
			// report ok=false, since that map is a placeholder, not the node
			// table (round-2 review F2/F4). Nothing is published either way,
			// so the next call retries.
			if staleNodes == nil && stalePM == nil {
				return nodeSnapshot{nil, buildPrefixMap(nil), false}, nil
			}
			return nodeSnapshot{staleNodes, stalePM, true}, nil
		}
		pm := buildPrefixMap(nodes)
		if len(skippedKeys) != 0 {
			pm.propRoster = append(nodes[:len(nodes):len(nodes)], skippedKeys...)
		}
		// Issue #1290: exclude observers that advertised `repeat:off` from
		// the path-hop candidate set. Failure is non-fatal — we log via the
		// schema-degradation channel and proceed with an empty filter (i.e.
		// pre-#1290 behavior).
		if s.db != nil && s.db.conn != nil {
			if pks, err := s.db.GetNonRelayObserverPubkeys(); err == nil {
				pm.markNonRelay(pks)
			} else {
				s.logSchemaDegradationOnce("observers.can_relay read failed; path-hop disambiguator will not filter listener-only observers: " + err.Error())
			}
		}

		s.cacheMu.Lock()
		published := s.nodeCacheGen == gen
		if published {
			s.nodeCache = nodes
			s.nodePM = pm
			s.nodeCacheTime = time.Now()
		}
		s.cacheMu.Unlock()
		if published {
			// #740 M2: outside cacheMu; a no-op unless a node moved.
			s.refreshDagiOnPublish(nodes)
		}
		return nodeSnapshot{nodes, pm, true}, nil
	})
	out := v.(nodeSnapshot)
	return out.nodes, out.pm, out.ok
}

// InvalidateNodeCache forces the next getCachedNodesAndPM call to rebuild.
func (s *PacketStore) InvalidateNodeCache() {
	s.cacheMu.Lock()
	s.nodeCache = nil
	s.nodePM = nil
	s.nodeCacheTime = time.Time{}
	s.nodeCacheGen++
	s.cacheMu.Unlock()
}

// cachedNodesAndPM only reads published metadata and never performs SQL.
// Internal store-locked index helpers use it after their entry point warmed
// getCachedNodesAndPM outside s.mu. An invalidated cache fails closed.
func (s *PacketStore) cachedNodesAndPM() ([]nodeInfo, *prefixMap) {
	s.cacheMu.RLock()
	nodes, pm := s.nodeCache, s.nodePM
	s.cacheMu.RUnlock()
	return nodes, pm
}

type pathNodeSnapshot struct {
	nodes []nodeInfo
	pm    *prefixMap
}

// snapshotPathNodes runs before the caller takes s.mu. Retaining this value
// across invalidation prevents a store-locked index build from seeing a nil
// cache after it was warmed and erasing otherwise valid distance/relay facts.
func (s *PacketStore) snapshotPathNodes() pathNodeSnapshot {
	if s.db == nil || s.db.conn == nil {
		nodes, pm := s.cachedNodesAndPM()
		return pathNodeSnapshot{nodes, pm}
	}
	nodes, pm := s.getCachedNodesAndPM()
	return pathNodeSnapshot{nodes, pm}
}

// Production callers supply their captured snapshot. The default is only for
// package-local, store-locked test helpers which seed metadata directly.
func (s *PacketStore) pathNodeSnapshotLocked(snapshots []pathNodeSnapshot) pathNodeSnapshot {
	if len(snapshots) != 0 {
		return snapshots[0]
	}
	nodes, pm := s.cachedNodesAndPM()
	return pathNodeSnapshot{nodes, pm}
}

func (pm *prefixMap) resolve(hop string) *nodeInfo {
	h := strings.ToLower(hop)
	candidates := pm.m[h]
	if len(candidates) == 0 {
		return nil
	}
	if len(candidates) == 1 {
		return &candidates[0]
	}
	// Multiple candidates: prefer one with GPS
	for i := range candidates {
		if candidates[i].HasGPS {
			return &candidates[i]
		}
	}
	return &candidates[0]
}

// relayCandidates is the nodes a path hop can name: every repeater or room
// with the prefix, less the listener-only nodes.
//
// Issue #1290: drop observer-known listener-only nodes from the
// candidate set. By firmware contract a node that advertises
// `repeat:off` in its MQTT /status will never relay a packet, so it
// cannot legitimately be a hop in someone else's path. Filtering
// here shrinks ambiguous candidate sets without affecting any
// upstream caller (the returned shape and confidence labels are
// preserved; only no_match becomes more likely when the only
// matching prefix belonged to a listener). Empty pm.nonRelay
// preserves the pre-#1290 behavior exactly (back-compat).
func (pm *prefixMap) relayCandidates(hop string) []nodeInfo {
	candidates := pm.m[strings.ToLower(hop)]
	if len(pm.nonRelay) > 0 && len(candidates) > 0 {
		filtered := candidates[:0:0]
		for i := range candidates {
			if _, isListener := pm.nonRelay[strings.ToLower(candidates[i].PublicKey)]; isListener {
				continue
			}
			filtered = append(filtered, candidates[i])
		}
		candidates = filtered
	}
	return candidates
}

// uniqueRelay is the one node a hop names, or nil when it names none or
// several: resolveWithContext's "unique_prefix" case, without its guesses.
func (pm *prefixMap) uniqueRelay(hop string) *nodeInfo {
	if c := pm.relayCandidates(hop); len(c) == 1 {
		return &c[0]
	}
	return nil
}

// resolveWithContext resolves a hop prefix using the neighbor affinity graph
// for disambiguation when multiple candidates match. It applies a 4-tier
// priority:
//
//	(1) "neighbor_affinity"           — graph score vs context nodes,
//	                                    requires affinity ≥3× runner-up and
//	                                    affinityMinObservations
//	(2) "geo_proximity"               — geographic proximity to GPS context
//	                                    centroid (only fires when at least
//	                                    one context node has GPS)
//	(3) "gps_preference"              — among GPS-having candidates, pick
//	                                    highest ObservationCount; lex-pubkey
//	                                    tiebreak for determinism
//	(4) "observation_count_fallback"  — no GPS available; pick highest
//	                                    ObservationCount; lex-pubkey tiebreak
//
// (Pre-PR #1197/#1198 the tier-3 step was first-GPS-wins and tier-4 was
// first-slice-element. Both now use observation count + lex tiebreak; the
// returned method label was renamed accordingly.)
//
// contextPubkeys are pubkeys of nodes that provide context for disambiguation
// (e.g., the originator, observer, or adjacent hops in the path).
// graph may be nil, in which case tier-1 is skipped.
func (pm *prefixMap) resolveWithContext(hop string, contextPubkeys []string, graph *NeighborGraph) (*nodeInfo, string, float64) {
	candidates := pm.relayCandidates(hop)
	if len(candidates) == 0 {
		return nil, "no_match", 0
	}
	if len(candidates) == 1 {
		return &candidates[0], "unique_prefix", 1.0
	}

	// Priority 1: Affinity graph score
	//
	// NOTE: We use raw Score() (count × time-decay) here rather than Jaccard
	// similarity. Jaccard is used at the graph builder level (disambiguate() in
	// neighbor_graph.go) to resolve ambiguous edges by comparing neighbor-set
	// overlap. Here, edges are already resolved — we just need to pick the
	// highest-affinity candidate among them. Raw score is appropriate because
	// it reflects both observation frequency and recency, which are the right
	// signals for "which candidate is this hop most likely referring to."
	//
	// Issue #1229 (Option C): the raw score is further multiplied by
	// e.Confidence() — a source-diversity factor in (0,1] derived from the
	// number of distinct observers that contributed to the edge. Edges seen
	// by a single observer are discounted to 1/3 weight; edges seen by ≥3
	// observers saturate at full weight. This stacks with the geo-rejection
	// filter merged for #1228 to give two independent lines of defense
	// against cross-region prefix-collision pollution. Backward-compatible
	// with the persistence format: legacy edges with empty Observers sets
	// fall back to single-observer weight.
	if graph != nil && len(contextPubkeys) > 0 {
		type scored struct {
			idx   int
			score float64
			count int // observation count of the best-scoring edge
		}
		now := time.Now()
		// PERF (#1247): hoist per-context work out of the candidate loop.
		// The previous shape ran graph.Neighbors(ToLower(ctxPK)) and
		// re-lowercased candPK on every (cand, ctxPK) pair, then used
		// strings.EqualFold to compare two already-lowercased pubkeys.
		// At analytics scale (5k+ contextPubkeys, ~30k resolveHop calls)
		// this dominated computeAnalyticsTopology / computeAnalyticsRF
		// CPU time (37% / 55% of those endpoints respectively per
		// pprof). The new shape:
		//   1. Lowercases ctx pubkeys at most once per call (skipped
		//      entirely when the input is already lowercased — the
		//      common case for analytics callers that go through
		//      buildHopContextPubkeys).
		//   2. Lowercases candidate pubkeys at most once per call and
		//      uses raw == comparisons against NeighborEdge.NodeA/NodeB
		//      (which makeEdgeKey already lowercases).
		//   3. Takes the graph RLock once per call (#2016: see below).
		lowerCtx := contextPubkeys
		needLower := false
		for _, p := range contextPubkeys {
			if hasUpperASCII(p) {
				needLower = true
				break
			}
		}
		if needLower {
			lowerCtx = make([]string, len(contextPubkeys))
			for i, p := range contextPubkeys {
				lowerCtx[i] = strings.ToLower(p)
			}
		}
		candPKs := make([]string, len(candidates))
		bestScores := make([]float64, len(candidates))
		bestCounts := make([]int, len(candidates))
		needLowerCand := false
		for i, c := range candidates {
			if hasUpperASCII(c.PublicKey) {
				needLowerCand = true
				break
			}
			candPKs[i] = c.PublicKey
		}
		if needLowerCand {
			for i, c := range candidates {
				candPKs[i] = strings.ToLower(c.PublicKey)
			}
		}
		// A pubkey listed twice among the candidates is scored at its
		// last index only.
		candByPK := make(map[string]int, len(candidates))
		for i, pk := range candPKs {
			candByPK[pk] = i
		}
		// #2016: per context node, look up its edge to each candidate, or
		// read its edges when they are few: the cost is bounded by context
		// nodes × candidates, whatever the context nodes' degrees. Every
		// unambiguous edge is stored under makeEdgeKey of its two ends, the
		// key both ends' lists hold it for, so each candidate sees the same
		// edges in the same context order either way (same scores, same
		// counts on a tie).
		graph.eachEdgeBetween(lowerCtx, candByPK,
			func(ci int, e *NeighborEdge) {
				s := e.Score(now) * e.Confidence()
				if s > bestScores[ci] {
					bestScores[ci] = s
					bestCounts[ci] = e.Count
				}
			})
		var scores []scored
		for i, s := range bestScores {
			if s > 0 {
				scores = append(scores, scored{i, s, bestCounts[i]})
			}
		}

		if len(scores) >= 1 {
			// Sort descending
			for i := 0; i < len(scores)-1; i++ {
				for j := i + 1; j < len(scores); j++ {
					if scores[j].score > scores[i].score {
						scores[i], scores[j] = scores[j], scores[i]
					}
				}
			}
			best := scores[0]
			// Require both score ratio ≥ 3× AND minimum observations (mirrors
			// disambiguate() in neighbor_graph.go which checks affinityMinObservations).
			if best.count >= affinityMinObservations &&
				(len(scores) == 1 || best.score >= affinityConfidenceRatio*scores[1].score) {
				return &candidates[best.idx], "neighbor_affinity", best.score
			}
			// Scores too close — fall through to lower-priority strategies
		}
	}

	// Priority 2: Geographic proximity (if context pubkeys have GPS and candidates have GPS)
	if len(contextPubkeys) > 0 {
		// Find GPS positions of context nodes from the prefix map or candidates
		// We need nodeInfo for context pubkeys — look them up
		var contextLat, contextLon float64
		var contextGPSCount int
		for _, ctxPK := range contextPubkeys {
			ctxLower := strings.ToLower(ctxPK)
			if infos, ok := pm.m[ctxLower]; ok && len(infos) == 1 && infos[0].HasGPS {
				contextLat += infos[0].Lat
				contextLon += infos[0].Lon
				contextGPSCount++
			}
		}
		if contextGPSCount > 0 {
			contextLat /= float64(contextGPSCount)
			contextLon /= float64(contextGPSCount)

			bestIdx := -1
			bestDist := math.MaxFloat64
			for i, cand := range candidates {
				if !cand.HasGPS {
					continue
				}
				d := geoDistApprox(contextLat, contextLon, cand.Lat, cand.Lon)
				if d < bestDist {
					bestDist = d
					bestIdx = i
				}
			}
			if bestIdx >= 0 {
				return &candidates[bestIdx], "geo_proximity", 0
			}
		}
	}

	// Priority 3: GPS preference. Among GPS-having candidates, prefer the one
	// with the highest observation count (recent/active evidence) rather than
	// slice/DB-insertion order. Ties on count are broken by lexicographically
	// smallest PublicKey for full determinism. See #1197.
	bestGPSIdx := -1
	for i := range candidates {
		if !candidates[i].HasGPS {
			continue
		}
		if bestGPSIdx < 0 || betterByObsCount(&candidates[i], &candidates[bestGPSIdx]) {
			bestGPSIdx = i
		}
	}
	if bestGPSIdx >= 0 {
		return &candidates[bestGPSIdx], "gps_preference", 0
	}

	// Priority 4: Fallback — pick the candidate with the highest observation
	// count (no GPS available on any candidate). Avoids slice-order
	// arbitrariness. Ties on count are broken by lexicographically smallest
	// PublicKey. Method label "observation_count_fallback" — the previous
	// "first_match" was misleading after the tier-4 algorithm changed in
	// PR #1198 (adversarial r1 #2).
	bestIdx := 0
	for i := 1; i < len(candidates); i++ {
		if betterByObsCount(&candidates[i], &candidates[bestIdx]) {
			bestIdx = i
		}
	}
	return &candidates[bestIdx], "observation_count_fallback", 0
}

// betterByObsCount reports whether candidate a should beat b under the
// tier-3/4 selection rule: higher ObservationCount wins; ties go to the
// lexicographically smaller PublicKey for determinism. Pointer receivers
// avoid value-copying nodeInfo (string + 2 floats + time.Time + int) on
// the hot resolve path. See #1197 (adversarial r1 #6, carmack r1 #4).
func betterByObsCount(a, b *nodeInfo) bool {
	if a.ObservationCount != b.ObservationCount {
		return a.ObservationCount > b.ObservationCount
	}
	return a.PublicKey < b.PublicKey
}

// geoDistApprox returns an approximate distance between two lat/lon points
// (equirectangular approximation, sufficient for relative comparison).
func geoDistApprox(lat1, lon1, lat2, lon2 float64) float64 {
	dLat := (lat2 - lat1) * math.Pi / 180
	dLon := (lon2 - lon1) * math.Pi / 180 * math.Cos((lat1+lat2)/2*math.Pi/180)
	return math.Sqrt(dLat*dLat + dLon*dLon)
}

func parsePathJSON(pathJSON string) []string {
	if pathJSON == "" || pathJSON == "[]" {
		return nil
	}
	var hops []string
	if json.Unmarshal([]byte(pathJSON), &hops) != nil {
		return nil
	}
	return hops
}

func (s *PacketStore) GetAnalyticsTopology(region, area string) map[string]interface{} {
	return s.GetAnalyticsTopologyWithWindow(region, area, TimeWindow{})
}

// GetAnalyticsTopologyWithWindow — see issue #842.
// For default (region="", area="", zero window), prefer the steady-state
// recomputer snapshot if registered (issue #1240).
func (s *PacketStore) GetAnalyticsTopologyWithWindow(region, area string, window TimeWindow) map[string]interface{} {
	if region == "" && area == "" && window.IsZero() {
		s.analyticsRecomputerMu.RLock()
		rc := s.recompTopology
		s.analyticsRecomputerMu.RUnlock()
		if rc != nil {
			if v := rc.Load(); v != nil {
				if m, ok := v.(map[string]interface{}); ok {
					s.cacheMu.Lock()
					s.cacheHits++
					s.cacheMu.Unlock()
					return m
				}
			}
		}
	}
	cacheKey := region + "|" + area
	if !window.IsZero() {
		cacheKey += "|" + window.CacheKey()
	}
	s.cacheMu.Lock()
	if cached, ok := s.topoCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
		s.cacheHits++
		s.cacheMu.Unlock()
		return cached.data
	}
	s.cacheMisses++
	s.cacheMu.Unlock()

	result := s.computeAnalyticsTopology(region, area, window)

	s.cacheMu.Lock()
	putCachedResultLocked(s.topoCache, cacheKey, &cachedResult{data: result, expiresAt: time.Now().Add(s.rfCacheTTL)})
	s.cacheMu.Unlock()

	return result
}

func (s *PacketStore) computeAnalyticsTopology(region, area string, window TimeWindow) map[string]interface{} {
	var areaNodes map[string]bool
	if area != "" {
		areaNodes = s.resolveAreaNodes(area)
	}

	var regionObs map[string]bool
	if region != "" {
		regionObs = s.resolveRegionObservers(region)
	}

	allNodes, pm := s.getCachedNodesAndPM()
	_ = allNodes // only pm is needed for topology
	uniqueNodes := 0
	if s.db != nil {
		if stats, err := s.db.GetStats(); err == nil {
			uniqueNodes = stats.TotalNodes
		}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	// Materialize the filtered tx slice ONCE — both the context-build pass
	// and the main aggregation pass need the same window+region predicate.
	// Two scans of s.packets re-running identical predicates is wasteful at
	// the 30k+ packet hot-path scale (#1199 item 2). One filter, two passes
	// over the result.
	filteredTxs := make([]*StoreTx, 0, len(s.packets))
	for _, tx := range s.packets {
		if !window.Includes(tx.FirstSeen) {
			continue
		}
		if regionObs != nil {
			match := false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					match = true
					break
				}
			}
			if !match {
				continue
			}
		}
		filteredTxs = append(filteredTxs, tx)
	}

	// Pre-pass: build the full hop-disambiguation context from all in-window
	// txs BEFORE any resolveHop call. The earlier shape — populating
	// contextPubkeys lazily during the main scan and reading it from a
	// closure — was correct only because the current code never calls
	// resolveHop inside the scan loop. A future maintainer who adds such a
	// call inside the loop would silently get partial context AND a
	// stale-cached result for any hop seen before the context grew. Two
	// explicit passes remove the hazard. See #1197 (carmack/adversarial r1).
	var contextPubkeys []string
	{
		seen := make(map[string]struct{}, 64)
		for _, tx := range filteredTxs {
			for _, pk := range buildHopContextPubkeys(tx, pm) {
				if _, ok := seen[pk]; ok {
					continue
				}
				seen[pk] = struct{}{}
				contextPubkeys = append(contextPubkeys, pk)
			}
		}
	}

	hopCache := make(map[string]*nodeInfo)
	graph := s.graph.Load() // hoist out of resolver closure (PR #1208 carmack #1)
	resolveHop := func(hop string) *nodeInfo {
		if cached, ok := hopCache[hop]; ok {
			return cached
		}
		r, _, _ := pm.resolveWithContext(hop, contextPubkeys, graph)
		hopCache[hop] = r
		return r
	}

	hopCounts := map[int]int{}
	var allHopsList []int
	hopSnr := map[int][]float64{}
	hopFreq := map[string]int{}
	pairFreq := map[string]int{}
	observerMap := map[string]string{} // observer_id → observer_name
	perObserver := map[string]map[string]*struct{ minDist, maxDist, count int }{}

	for _, tx := range filteredTxs {
		// Firmware path limits and TRACE completed hops (#1033).
		hops := hopStatsPath(tx)
		if len(hops) == 0 {
			continue
		}

		// Area filter: skip this tx entirely from hop-count stats if none of its
		// hops belong to an area node — keeps hopCounts histogram consistent with
		// hopFreq, which already filters per-hop.
		if areaNodes != nil {
			hasAreaHop := false
			for _, h := range hops {
				r := resolveHop(h)
				if r != nil && areaNodes[r.PublicKey] {
					hasAreaHop = true
					break
				}
			}
			if !hasAreaHop {
				continue
			}
		}

		n := len(hops)
		hopCounts[n]++
		allHopsList = append(allHopsList, n)
		if tx.SNR != nil {
			hopSnr[n] = append(hopSnr[n], *tx.SNR)
		}
		for _, h := range hops {
			// Area filter: only count hops belonging to nodes in the area.
			if areaNodes != nil {
				r := resolveHop(h)
				if r == nil || !areaNodes[r.PublicKey] {
					continue
				}
			}
			hopFreq[h]++
		}
		for i := 0; i < len(hops)-1; i++ {
			a, b := hops[i], hops[i+1]
			// Area filter: only count pairs where both nodes are in the area.
			if areaNodes != nil {
				rA := resolveHop(a)
				rB := resolveHop(b)
				if rA == nil || !areaNodes[rA.PublicKey] || rB == nil || !areaNodes[rB.PublicKey] {
					continue
				}
			}
			if a > b {
				a, b = b, a
			}
			pairFreq[a+"|"+b]++
		}

		obsID := tx.ObserverID
		if obsID != "" {
			observerMap[obsID] = tx.ObserverName
		}
		if _, ok := perObserver[obsID]; !ok {
			perObserver[obsID] = map[string]*struct{ minDist, maxDist, count int }{}
		}
		for i, h := range hops {
			if areaNodes != nil {
				r := resolveHop(h)
				if r == nil || !areaNodes[r.PublicKey] {
					continue
				}
			}
			dist := n - i
			entry := perObserver[obsID][h]
			if entry == nil {
				entry = &struct{ minDist, maxDist, count int }{dist, dist, 0}
				perObserver[obsID][h] = entry
			}
			if dist < entry.minDist {
				entry.minDist = dist
			}
			if dist > entry.maxDist {
				entry.maxDist = dist
			}
			entry.count++
		}
	}

	// Hop distribution
	hopDist := make([]map[string]interface{}, 0)
	for h, c := range hopCounts {
		if h <= 25 {
			hopDist = append(hopDist, map[string]interface{}{"hops": h, "count": c})
		}
	}
	sort.Slice(hopDist, func(i, j int) bool {
		return hopDist[i]["hops"].(int) < hopDist[j]["hops"].(int)
	})

	avgHops := 0.0
	if len(allHopsList) > 0 {
		sum := 0
		for _, v := range allHopsList {
			sum += v
		}
		avgHops = float64(sum) / float64(len(allHopsList))
	}
	medianHops := 0
	if len(allHopsList) > 0 {
		sorted := make([]int, len(allHopsList))
		copy(sorted, allHopsList)
		sort.Ints(sorted)
		medianHops = sorted[len(sorted)/2]
	}
	maxHops := 0
	for _, v := range allHopsList {
		if v > maxHops {
			maxHops = v
		}
	}

	// pmLookup resolves a hop hex string to its prefix-map candidates,
	// applying the same truncation used during map construction.
	pmLookup := func(hop string) []nodeInfo {
		key := strings.ToLower(hop)
		if len(key) > maxPrefixLen {
			key = key[:maxPrefixLen]
		}
		return pm.m[key]
	}

	// --- Dedup pass: merge hop prefixes that resolve unambiguously to the same node ---
	// Only merge when pm.m[hop] has exactly 1 candidate (unique_prefix).
	// Ambiguous short prefixes (efiten's concern: 1-byte collisions) stay separate.
	{
		type dedupInfo struct {
			totalCount int
			longestHop string
		}
		byPubkey := map[string]*dedupInfo{} // pubkey → merged info
		ambiguous := map[string]int{}       // hop → count (kept as-is)
		for h, c := range hopFreq {
			candidates := pmLookup(h)
			if len(candidates) == 1 {
				pk := strings.ToLower(candidates[0].PublicKey)
				if info, ok := byPubkey[pk]; ok {
					info.totalCount += c
					if len(h) > len(info.longestHop) {
						info.longestHop = h
					}
				} else {
					byPubkey[pk] = &dedupInfo{totalCount: c, longestHop: h}
				}
			} else {
				ambiguous[h] = c
			}
		}
		// Rebuild hopFreq
		hopFreq = make(map[string]int, len(byPubkey)+len(ambiguous))
		for _, info := range byPubkey {
			hopFreq[info.longestHop] = info.totalCount
		}
		for h, c := range ambiguous {
			hopFreq[h] = c
		}
	}

	// --- Dedup pass for pairs: merge by resolved pubkey pair ---
	{
		type pairDedupInfo struct {
			totalCount int
			longestA   string
			longestB   string
		}
		byPubkeyPair := map[string]*pairDedupInfo{} // "pkA|pkB" (sorted) → merged info
		ambiguousPairs := map[string]int{}
		for p, c := range pairFreq {
			parts := strings.SplitN(p, "|", 2)
			candA := pmLookup(parts[0])
			candB := pmLookup(parts[1])
			if len(candA) == 1 && len(candB) == 1 {
				pkA := strings.ToLower(candA[0].PublicKey)
				pkB := strings.ToLower(candB[0].PublicKey)
				// Canonicalize by sorted pubkey
				if pkA > pkB {
					pkA, pkB = pkB, pkA
					parts[0], parts[1] = parts[1], parts[0]
				}
				key := pkA + "|" + pkB
				if info, ok := byPubkeyPair[key]; ok {
					info.totalCount += c
					if len(parts[0]) > len(info.longestA) {
						info.longestA = parts[0]
					}
					if len(parts[1]) > len(info.longestB) {
						info.longestB = parts[1]
					}
				} else {
					byPubkeyPair[key] = &pairDedupInfo{totalCount: c, longestA: parts[0], longestB: parts[1]}
				}
			} else {
				ambiguousPairs[p] = c
			}
		}
		// Rebuild pairFreq
		pairFreq = make(map[string]int, len(byPubkeyPair)+len(ambiguousPairs))
		for _, info := range byPubkeyPair {
			a, b := info.longestA, info.longestB
			if a > b {
				a, b = b, a
			}
			pairFreq[a+"|"+b] = info.totalCount
		}
		for p, c := range ambiguousPairs {
			pairFreq[p] = c
		}
	}

	// Top repeaters
	type freqEntry struct {
		hop   string
		count int
	}
	freqList := make([]freqEntry, 0, len(hopFreq))
	for h, c := range hopFreq {
		freqList = append(freqList, freqEntry{h, c})
	}
	// #256: hopFreq/pairFreq iteration order is random; ties break on the
	// hop (pair) key so the order and the top-N cut are stable.
	byCountThenHop := func(list []freqEntry) func(i, j int) bool {
		return func(i, j int) bool {
			if list[i].count != list[j].count {
				return list[i].count > list[j].count
			}
			return list[i].hop < list[j].hop
		}
	}
	sort.Slice(freqList, byCountThenHop(freqList))
	topRepeaters := make([]map[string]interface{}, 0)
	for i, e := range freqList {
		if i >= 20 {
			break
		}
		r := resolveHop(e.hop)
		entry := map[string]interface{}{"hop": e.hop, "count": e.count, "name": nil, "pubkey": nil}
		if r != nil {
			entry["name"] = r.Name
			entry["pubkey"] = r.PublicKey
		}
		topRepeaters = append(topRepeaters, entry)
	}

	// Top pairs
	pairList := make([]freqEntry, 0, len(pairFreq))
	for p, c := range pairFreq {
		pairList = append(pairList, freqEntry{p, c})
	}
	sort.Slice(pairList, byCountThenHop(pairList))
	topPairs := make([]map[string]interface{}, 0)
	for i, e := range pairList {
		if i >= 15 {
			break
		}
		parts := strings.SplitN(e.hop, "|", 2)
		rA := resolveHop(parts[0])
		rB := resolveHop(parts[1])
		entry := map[string]interface{}{
			"hopA": parts[0], "hopB": parts[1], "count": e.count,
			"nameA": nil, "nameB": nil, "pubkeyA": nil, "pubkeyB": nil,
		}
		if rA != nil {
			entry["nameA"] = rA.Name
			entry["pubkeyA"] = rA.PublicKey
		}
		if rB != nil {
			entry["nameB"] = rB.Name
			entry["pubkeyB"] = rB.PublicKey
		}
		topPairs = append(topPairs, entry)
	}

	// Hops vs SNR
	hopsVsSnr := make([]map[string]interface{}, 0)
	for h, snrs := range hopSnr {
		if h > 20 {
			continue
		}
		sum := 0.0
		for _, v := range snrs {
			sum += v
		}
		hopsVsSnr = append(hopsVsSnr, map[string]interface{}{
			"hops": h, "count": len(snrs), "avgSnr": sum / float64(len(snrs)),
		})
	}
	sort.Slice(hopsVsSnr, func(i, j int) bool {
		return hopsVsSnr[i]["hops"].(int) < hopsVsSnr[j]["hops"].(int)
	})

	// Observers list
	observers := make([]map[string]interface{}, 0)
	for id, name := range observerMap {
		n := name
		if n == "" {
			n = id
		}
		observers = append(observers, map[string]interface{}{"id": id, "name": n})
	}
	// #256: built from a map with no sort; the first entry is the frontend's
	// default observer tab, so give it a stable order.
	sort.Slice(observers, func(i, j int) bool {
		return observers[i]["id"].(string) < observers[j]["id"].(string)
	})

	// Per-observer reachability
	perObserverReach := map[string]interface{}{}
	for obsID, nodes := range perObserver {
		obsName := observerMap[obsID]
		if obsName == "" {
			obsName = obsID
		}
		byDist := map[int][]map[string]interface{}{}
		for hop, data := range nodes {
			d := data.minDist
			if d > 15 {
				continue
			}
			r := resolveHop(hop)
			entry := map[string]interface{}{
				"hop": hop, "name": nil, "pubkey": nil,
				"count": data.count, "distRange": nil,
			}
			if r != nil {
				entry["name"] = r.Name
				entry["pubkey"] = r.PublicKey
			}
			if data.minDist != data.maxDist {
				entry["distRange"] = fmt.Sprintf("%d-%d", data.minDist, data.maxDist)
			}
			byDist[d] = append(byDist[d], entry)
		}
		rings := make([]map[string]interface{}, 0)
		for dist, nodeList := range byDist {
			sort.Slice(nodeList, func(i, j int) bool {
				ci, cj := nodeList[i]["count"].(int), nodeList[j]["count"].(int)
				if ci != cj {
					return ci > cj
				}
				return nodeList[i]["hop"].(string) < nodeList[j]["hop"].(string)
			})
			rings = append(rings, map[string]interface{}{"hops": dist, "nodes": nodeList})
		}
		sort.Slice(rings, func(i, j int) bool {
			return rings[i]["hops"].(int) < rings[j]["hops"].(int)
		})
		perObserverReach[obsID] = map[string]interface{}{
			"observer_name": obsName,
			"rings":         rings,
		}
	}

	// Cross-observer: build from perObserver
	crossObserver := map[string][]map[string]interface{}{}
	bestPath := map[string]map[string]interface{}{}
	for obsID, nodes := range perObserver {
		obsName := observerMap[obsID]
		if obsName == "" {
			obsName = obsID
		}
		for hop, data := range nodes {
			crossObserver[hop] = append(crossObserver[hop], map[string]interface{}{
				"observer_id": obsID, "observer_name": obsName,
				"minDist": data.minDist, "count": data.count,
			})
			// #256: perObserver iteration order is random; among observers
			// tied on minDist report the lowest observer id.
			if bp, ok := bestPath[hop]; !ok || data.minDist < bp["minDist"].(int) ||
				(data.minDist == bp["minDist"].(int) && obsID < bp["observer_id"].(string)) {
				bestPath[hop] = map[string]interface{}{
					"minDist": data.minDist, "observer_id": obsID, "observer_name": obsName,
				}
			}
		}
	}

	// Multi-observer nodes
	multiObsNodes := make([]map[string]interface{}, 0)
	for hop, obs := range crossObserver {
		if len(obs) <= 1 {
			continue
		}
		sort.Slice(obs, func(i, j int) bool {
			di, dj := obs[i]["minDist"].(int), obs[j]["minDist"].(int)
			if di != dj {
				return di < dj
			}
			return obs[i]["observer_id"].(string) < obs[j]["observer_id"].(string)
		})
		r := resolveHop(hop)
		entry := map[string]interface{}{
			"hop": hop, "name": nil, "pubkey": nil, "observers": obs,
		}
		if r != nil {
			entry["name"] = r.Name
			entry["pubkey"] = r.PublicKey
		}
		multiObsNodes = append(multiObsNodes, entry)
	}
	sort.Slice(multiObsNodes, func(i, j int) bool {
		ni := len(multiObsNodes[i]["observers"].([]map[string]interface{}))
		nj := len(multiObsNodes[j]["observers"].([]map[string]interface{}))
		if ni != nj {
			return ni > nj
		}
		return multiObsNodes[i]["hop"].(string) < multiObsNodes[j]["hop"].(string)
	})
	if len(multiObsNodes) > 50 {
		multiObsNodes = multiObsNodes[:50]
	}

	// Best path list
	bestPathList := make([]map[string]interface{}, 0, len(bestPath))
	for hop, data := range bestPath {
		r := resolveHop(hop)
		entry := map[string]interface{}{
			"hop": hop, "name": nil, "pubkey": nil,
			"minDist": data["minDist"], "observer_id": data["observer_id"],
			"observer_name": data["observer_name"],
		}
		if r != nil {
			entry["name"] = r.Name
			entry["pubkey"] = r.PublicKey
		}
		bestPathList = append(bestPathList, entry)
	}
	sort.Slice(bestPathList, func(i, j int) bool {
		di, dj := bestPathList[i]["minDist"].(int), bestPathList[j]["minDist"].(int)
		if di != dj {
			return di < dj
		}
		return bestPathList[i]["hop"].(string) < bestPathList[j]["hop"].(string)
	})
	if len(bestPathList) > 50 {
		bestPathList = bestPathList[:50]
	}

	return map[string]interface{}{
		"uniqueNodes":      uniqueNodes,
		"avgHops":          avgHops,
		"medianHops":       medianHops,
		"maxHops":          maxHops,
		"hopDistribution":  hopDist,
		"topRepeaters":     topRepeaters,
		"topPairs":         topPairs,
		"hopsVsSnr":        hopsVsSnr,
		"observers":        observers,
		"perObserverReach": perObserverReach,
		"multiObsNodes":    multiObsNodes,
		"bestPathList":     bestPathList,
	}
}

// --- Distance Analytics ---

func haversineKm(lat1, lon1, lat2, lon2 float64) float64 {
	const R = 6371.0
	dLat := (lat2 - lat1) * math.Pi / 180
	dLon := (lon2 - lon1) * math.Pi / 180
	a := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(lat1*math.Pi/180)*math.Cos(lat2*math.Pi/180)*
			math.Sin(dLon/2)*math.Sin(dLon/2)
	return R * 2 * math.Atan2(math.Sqrt(a), math.Sqrt(1-a))
}

// GetAnalyticsDistance returns the distance analytics map. For the
// default (region="", area="") query, prefer the steady-state recomputer
// snapshot if one is registered (issue #1240). Region/area-keyed variants
// continue to use the legacy TTL cache + on-request compute.
func (s *PacketStore) GetAnalyticsDistance(region, area string) map[string]interface{} {
	if region == "" && area == "" {
		s.analyticsRecomputerMu.RLock()
		rc := s.recompDistance
		s.analyticsRecomputerMu.RUnlock()
		if rc != nil {
			if v := rc.Load(); v != nil {
				if m, ok := v.(map[string]interface{}); ok {
					s.cacheMu.Lock()
					s.cacheHits++
					s.cacheMu.Unlock()
					return m
				}
			}
		}
	}
	cacheKey := region + "|" + area
	s.cacheMu.Lock()
	if cached, ok := s.distCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
		s.cacheHits++
		s.cacheMu.Unlock()
		return cached.data
	}
	s.cacheMisses++
	s.cacheMu.Unlock()

	result := s.computeAnalyticsDistance(region, area)

	s.cacheMu.Lock()
	putCachedResultLocked(s.distCache, cacheKey, &cachedResult{data: result, expiresAt: time.Now().Add(s.rfCacheTTL)})
	s.cacheMu.Unlock()

	return result
}

func (s *PacketStore) computeAnalyticsDistance(region, area string) map[string]interface{} {
	// #1239: hold s.mu.RLock() only long enough to (a) snapshot the
	// distHops/distPaths slice headers and (b) build the region match
	// set (which reads tx.Observations, a field mutated by ingest under
	// s.mu.Lock). All filtering, sorting, deduping, histogram building
	// and category stats run on locally-captured slices OUTSIDE the
	// lock so concurrent ingest writers are not blocked by readers.
	//
	// Safety: snapshot slice headers are O(1). Ingest only appends past
	// the snapshot's length, and buildDistanceIndex swaps in fresh
	// slices. updateDistanceIndexForTxs and eviction compact in place,
	// which would rewrite the snapshot's elements, so the snapshot is
	// pinned (distSnapReaders) until the filter loops below have copied
	// it; compactDistIndex copies instead of compacting while pinned.
	var regionObs map[string]bool
	if region != "" {
		// resolveRegionObservers uses its own mutex (regionObsMu)
		// and is safe to call without s.mu held.
		regionObs = s.resolveRegionObservers(region)
	}
	var areaNodes map[string]bool
	if area != "" {
		areaNodes = s.resolveAreaNodes(area)
	}

	s.mu.RLock()
	hopsSnap := s.distHops
	pathsSnap := s.distPaths
	s.distSnapReaders.Add(1)
	pinned := true
	defer func() {
		if pinned {
			s.distSnapReaders.Add(-1)
		}
	}()

	// Build region match set INSIDE the lock — touches tx.Observations
	// (slice header mutated by ingest). For non-region calls (the common
	// cold path) we skip this entirely and the RLock hold is microseconds.
	var matchSet map[*StoreTx]bool
	if regionObs != nil {
		matchSet = make(map[*StoreTx]bool)
		seen := make(map[*StoreTx]bool)
		for i := range hopsSnap {
			tx := hopsSnap[i].tx
			if tx == nil || seen[tx] {
				continue
			}
			seen[tx] = true
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					matchSet[tx] = true
					break
				}
			}
		}
		for i := range pathsSnap {
			tx := pathsSnap[i].tx
			if tx == nil || seen[tx] {
				continue
			}
			seen[tx] = true
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					matchSet[tx] = true
					break
				}
			}
		}
	}
	s.mu.RUnlock()

	// Everything below operates on hopsSnap / pathsSnap / matchSet —
	// no s.mu, no s.distHops / s.distPaths access.

	// Additionally filter matchSet by area nodes
	if areaNodes != nil && matchSet != nil {
		for tx := range matchSet {
			d := tx.ParsedDecoded()
			pk, _ := d["public_key"].(string)
			if pk == "" {
				pk, _ = d["pubKey"].(string)
			}
			if pk == "" || !areaNodes[pk] {
				delete(matchSet, tx)
			}
		}
	} else if areaNodes != nil {
		// No region filter but area filter: build matchSet from area nodes
		matchSet = make(map[*StoreTx]bool)
		for i := range hopsSnap {
			tx := hopsSnap[i].tx
			if matchSet[tx] {
				continue
			}
			d := tx.ParsedDecoded()
			pk, _ := d["public_key"].(string)
			if pk == "" {
				pk, _ = d["pubKey"].(string)
			}
			if pk != "" && areaNodes[pk] {
				matchSet[tx] = true
			}
		}
		for i := range pathsSnap {
			tx := pathsSnap[i].tx
			if matchSet[tx] {
				continue
			}
			d := tx.ParsedDecoded()
			pk, _ := d["public_key"].(string)
			if pk == "" {
				pk, _ = d["pubKey"].(string)
			}
			if pk != "" && areaNodes[pk] {
				matchSet[tx] = true
			}
		}
	}

	// Filter precomputed hop records (copy to avoid mutating precomputed data during sort)
	filteredHops := make([]distHopRecord, 0, len(hopsSnap))
	for i := range hopsSnap {
		if matchSet == nil || matchSet[hopsSnap[i].tx] {
			filteredHops = append(filteredHops, hopsSnap[i])
		}
	}

	// Filter precomputed path records
	filteredPaths := make([]distPathRecord, 0, len(pathsSnap))
	for i := range pathsSnap {
		if matchSet == nil || matchSet[pathsSnap[i].tx] {
			filteredPaths = append(filteredPaths, pathsSnap[i])
		}
	}
	// Snapshot fully copied; let compaction go back to in-place.
	s.distSnapReaders.Add(-1)
	pinned = false

	// Build category stats and time series from precomputed data
	catDists := map[string][]float64{"R↔R": {}, "C↔R": {}, "C↔C": {}}
	distByHour := map[string][]float64{}
	for i := range filteredHops {
		h := &filteredHops[i]
		catDists[h.Type] = append(catDists[h.Type], h.Dist)
		if h.HourBucket != "" {
			distByHour[h.HourBucket] = append(distByHour[h.HourBucket], h.Dist)
		}
	}

	topHops := dedupeHopsByPair(filteredHops, 20)

	// Sort and pick top paths
	sort.Slice(filteredPaths, func(i, j int) bool { return filteredPaths[i].TotalDist > filteredPaths[j].TotalDist })
	topPaths := make([]map[string]interface{}, 0)
	for i := range filteredPaths {
		if i >= 20 {
			break
		}
		p := &filteredPaths[i]
		hops := make([]map[string]interface{}, len(p.Hops))
		for j, hd := range p.Hops {
			hops[j] = map[string]interface{}{
				"fromName": hd.FromName, "fromPk": hd.FromPk,
				"toName": hd.ToName, "toPk": hd.ToPk,
				"dist": hd.Dist,
			}
		}
		topPaths = append(topPaths, map[string]interface{}{
			"hash": p.Hash, "totalDist": p.TotalDist,
			"hopCount": p.HopCount, "timestamp": p.Timestamp, "hops": hops,
		})
	}

	// Category stats
	medianF := func(arr []float64) float64 {
		if len(arr) == 0 {
			return 0
		}
		c := make([]float64, len(arr))
		copy(c, arr)
		sort.Float64s(c)
		return c[len(c)/2]
	}
	minF := func(arr []float64) float64 {
		if len(arr) == 0 {
			return 0
		}
		m := arr[0]
		for _, v := range arr[1:] {
			if v < m {
				m = v
			}
		}
		return m
	}
	maxF := func(arr []float64) float64 {
		if len(arr) == 0 {
			return 0
		}
		m := arr[0]
		for _, v := range arr[1:] {
			if v > m {
				m = v
			}
		}
		return m
	}

	catStats := map[string]interface{}{}
	for cat, dists := range catDists {
		if len(dists) == 0 {
			catStats[cat] = map[string]interface{}{"count": 0, "avg": 0, "median": 0, "min": 0, "max": 0}
			continue
		}
		sum := 0.0
		for _, v := range dists {
			sum += v
		}
		avg := sum / float64(len(dists))
		catStats[cat] = map[string]interface{}{
			"count":  len(dists),
			"avg":    math.Round(avg*100) / 100,
			"median": math.Round(medianF(dists)*100) / 100,
			"min":    math.Round(minF(dists)*100) / 100,
			"max":    math.Round(maxF(dists)*100) / 100,
		}
	}

	// Distance histogram
	var distHistogram interface{} = []interface{}{}
	allDists := make([]float64, len(filteredHops))
	for i := range filteredHops {
		allDists[i] = filteredHops[i].Dist
	}
	if len(allDists) > 0 {
		hMin, hMax := minF(allDists), maxF(allDists)
		binCount := 25
		binW := (hMax - hMin) / float64(binCount)
		if binW == 0 {
			binW = 1
		}
		bins := make([]int, binCount)
		for _, d := range allDists {
			idx := int(math.Floor((d - hMin) / binW))
			if idx >= binCount {
				idx = binCount - 1
			}
			if idx < 0 {
				idx = 0
			}
			bins[idx]++
		}
		binArr := make([]map[string]interface{}, binCount)
		for i, c := range bins {
			binArr[i] = map[string]interface{}{
				"x":     math.Round((hMin+float64(i)*binW)*10) / 10,
				"w":     math.Round(binW*10) / 10,
				"count": c,
			}
		}
		distHistogram = map[string]interface{}{"bins": binArr, "min": hMin, "max": hMax}
	}

	// Distance over time
	timeKeys := make([]string, 0, len(distByHour))
	for k := range distByHour {
		timeKeys = append(timeKeys, k)
	}
	sort.Strings(timeKeys)
	distOverTime := make([]map[string]interface{}, 0, len(timeKeys))
	for _, hour := range timeKeys {
		dists := distByHour[hour]
		sum := 0.0
		for _, v := range dists {
			sum += v
		}
		distOverTime = append(distOverTime, map[string]interface{}{
			"hour":  hour,
			"avg":   math.Round(sum/float64(len(dists))*100) / 100,
			"count": len(dists),
		})
	}

	// Summary
	summary := map[string]interface{}{
		"totalHops":  len(filteredHops),
		"totalPaths": len(filteredPaths),
		"avgDist":    0.0,
		"maxDist":    0.0,
	}
	if len(allDists) > 0 {
		sum := 0.0
		for _, v := range allDists {
			sum += v
		}
		summary["avgDist"] = math.Round(sum/float64(len(allDists))*100) / 100
		summary["maxDist"] = math.Round(maxF(allDists)*100) / 100
	}

	return map[string]interface{}{
		"summary":       summary,
		"topHops":       topHops,
		"topPaths":      topPaths,
		"catStats":      catStats,
		"distHistogram": distHistogram,
		"distOverTime":  distOverTime,
	}
}

// --- Hash Sizes Analytics ---

// GetAnalyticsHashSizes bounds packet counts, hourly buckets and top hops by
// window. Repeater and adopter statistics span the retained history.
func (s *PacketStore) GetAnalyticsHashSizes(region, area string, window TimeWindow) map[string]interface{} {
	// Canonicalize before choosing the global snapshot and home-attribution
	// path: the All sentinel is deliberately unfiltered, not a home region.
	region = strings.Join(normalizeRegionCodes(region), ",")
	if region == "" && area == "" && window.IsZero() {
		s.analyticsRecomputerMu.RLock()
		rc := s.recompHashSizes
		s.analyticsRecomputerMu.RUnlock()
		if rc != nil {
			if v := rc.Load(); v != nil {
				if m, ok := v.(map[string]interface{}); ok {
					s.cacheMu.Lock()
					s.cacheHits++
					s.cacheMu.Unlock()
					return m
				}
			}
		}
	}
	cacheKey := strconv.Quote(region) + "|" + strconv.Quote(area) + "|" + window.CacheKey()
	s.cacheMu.Lock()
	if cached, ok := s.hashCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
		s.cacheHits++
		s.cacheMu.Unlock()
		return cached.data
	}
	s.cacheMisses++
	s.cacheMu.Unlock()

	result := s.computeAnalyticsHashSizesWithCapability(region, area, window)

	s.cacheMu.Lock()
	putCachedResultLocked(s.hashCache, cacheKey, &cachedResult{data: result, expiresAt: time.Now().Add(s.rfCacheTTL)})
	s.cacheMu.Unlock()

	return result
}

// computeAnalyticsHashSizesWithCapability runs the packet and node aggregation
// then layers in the multiByteCapability augmentation. Extracted so the
// steady-state recomputer (issue #1240) produces the same shape as the
// cached GetAnalyticsHashSizes call.
//
// #2097: multi-byte capability is a property of the node, so every request
// carries the whole network's. Only the unscoped result (no region, no
// area/DAGI scope, no window) computes it and publishes it to the shared
// index (node detail, node list) and the ingestor's snapshot file. A scoped
// request borrows it from the global result that is already there
// (globalMultiByteCapability), confirms its own adopters in it on a copy
// (confirmAdopters) and publishes nothing; its own lists stay scoped.
func (s *PacketStore) computeAnalyticsHashSizesWithCapability(region, area string, window TimeWindow) map[string]interface{} {
	result := s.computeAnalyticsHashSizes(region, area, window)
	adopters := multiByteAdopters(result)
	if region != "" || area != "" || !window.IsZero() {
		result["multiByteCapability"] = confirmAdopters(s.globalMultiByteCapability(), adopters)
		return result
	}
	globalAdopterHS := make(map[string]int, len(adopters))
	for pk, a := range adopters {
		globalAdopterHS[pk] = a.hashSize
	}
	mbEntries := s.computeMultiByteCapability(globalAdopterHS)
	result["multiByteCapability"] = mbEntries

	// Build the O(1) lookup index OUTSIDE the cache lock — at Cascadia
	// scale this is a ~2400-entry allocation + hash + insert per cycle.
	// Holding cacheMu while doing it blocks every API reader for the
	// duration. Swap the pointers in under a short write-lock.
	mbIdx := make(map[string]MultiByteCapEntry, len(mbEntries))
	for _, e := range mbEntries {
		mbIdx[e.PublicKey] = e
	}
	s.cacheMu.Lock()
	s.mbCapSnapshot = mbEntries
	s.mbCapIndex = mbIdx
	s.cacheMu.Unlock()
	// Publish snapshot to the on-disk handoff so the ingestor can
	// persist it (#1289/#1324: server is read-only; persistence is the
	// ingestor's job). Best-effort — a write failure here does not
	// affect serving (the in-memory index above is the read path).
	s.publishMultibyteCapSnapshot(mbEntries)

	return result
}

// globalMultiByteCapability is the whole network's multiByteCapability for
// a scoped Hash Sizes request (#2097, #1049): the unscoped result that
// GetAnalyticsHashSizes serves. Normally that is the recomputer's snapshot,
// so a scoped request adds no pass of its own. Before the recomputer has a
// snapshot (or without one), it is the unscoped result GetAnalyticsHashSizes
// computes and caches, which a scoped miss then shares for the cache TTL;
// computing it publishes exactly what an unscoped request would at that
// moment. The caller holds no lock: GetAnalyticsHashSizes takes cacheMu only
// around its cache lookups, never across the compute. The list is shared
// with the snapshot: callers must not modify it (confirmAdopters and the
// hidden filter, visibleHashSizes, copy).
func (s *PacketStore) globalMultiByteCapability() []MultiByteCapEntry {
	caps, _ := s.GetAnalyticsHashSizes("", "", TimeWindow{})["multiByteCapability"].([]MultiByteCapEntry)
	return caps
}

// mbAdopter is a multiByteNodes row of a Hash Sizes result.
type mbAdopter struct {
	hashSize             int
	name, role, lastSeen string
}

// multiByteAdopters is the multiByteNodes rows of a Hash Sizes result whose
// hash size is advert evidence of multi-byte capability (advertConfirms),
// by pubkey.
func multiByteAdopters(result map[string]interface{}) map[string]mbAdopter {
	rows, _ := result["multiByteNodes"].([]map[string]interface{})
	out := make(map[string]mbAdopter, len(rows))
	for _, n := range rows {
		pk, _ := n["pubkey"].(string)
		hs, _ := n["hashSize"].(int)
		if pk == "" || !advertConfirms(hs) {
			continue
		}
		a := mbAdopter{hashSize: hs}
		a.name, _ = n["name"].(string)
		a.role, _ = n["role"].(string)
		a.lastSeen, _ = n["lastSeen"].(string)
		out[pk] = a
	}
	return out
}

// confirmAdopters is caps with a scoped answer's own adopters confirmed by
// the advert rule of computeMultiByteCapability (review F1 of #2097): a node
// the answer lists in multiByteNodes is confirmed in its multiByteCapability
// too, also when its advert is newer than the global pass caps comes from.
// A node caps does not hold yet (its node row is newer than that pass) is
// added, with its name, role and newest advert from the row. caps is shared
// and never modified: it is copied once, on the first change, and only the
// copy is re-sorted. O(len(caps) + adopters), no scan.
func confirmAdopters(caps []MultiByteCapEntry, adopters map[string]mbAdopter) []MultiByteCapEntry {
	if len(adopters) == 0 {
		return caps
	}
	out := caps
	copied := false
	cow := func() {
		if !copied {
			out = append(make([]MultiByteCapEntry, 0, len(caps)+len(adopters)), caps...)
			copied = true
		}
	}
	held := make(map[string]bool, len(adopters))
	for i := range caps {
		a, ok := adopters[caps[i].PublicKey]
		if !ok {
			continue
		}
		held[caps[i].PublicKey] = true
		if caps[i].Status != "confirmed" {
			cow()
			out[i].confirmByAdvert(a.hashSize)
		}
	}
	for pk, a := range adopters {
		if held[pk] {
			continue
		}
		cow()
		e := MultiByteCapEntry{PublicKey: pk, Name: a.name, Role: a.role, LastSeen: a.lastSeen}
		e.confirmByAdvert(a.hashSize)
		out = append(out, e)
	}
	if copied {
		sortMultiByteCapability(out)
	}
	return out
}

func (s *PacketStore) computeAnalyticsHashSizes(region, area string, window TimeWindow) map[string]interface{} {
	var regionObs map[string]bool
	if region != "" {
		regionObs = s.resolveRegionObservers(region)
	}
	var areaNodes map[string]bool
	if area != "" {
		areaNodes = s.resolveAreaNodes(area)
	}

	obsIATA := s.observerIATAs()
	allNodes, pm := s.getCachedNodesAndPM()
	// #1788: each node's hash size is its badge's (badgeHashSize). Read
	// before s.mu: GetNodeHashSizeInfo takes s.mu itself (15 s cache).
	hashInfo, lastKnown := s.GetNodeHashSizeInfo(), s.LastKnownAdverts()
	s.mu.RLock()
	defer s.mu.RUnlock()
	// #804: derive each node's HOME region from ADVERT observations heard
	// directly from the originator's own transmission, classified by each
	// observation's own frame (#488): zero-hop FLOOD, TRANSPORT_FLOOD and
	// DIRECT adverts count; TRANSPORT_DIRECT {0,0} contact re-shares never
	// do; a legacy '[]' row without a frame is fallback only. When
	// non-empty, multi-byte node attribution prefers this over
	// observer-region. Falls back to observer-region when unknown.
	nodeHomeRegion := s.computeNodeHomeRegions(obsIATA)
	attributionMethod := "observer"
	if region != "" && len(nodeHomeRegion) > 0 {
		attributionMethod = "repeater"
	}

	// Build pubkey→role map for filtering by node type.
	nodeRoleByPK := make(map[string]string, len(allNodes))
	for _, n := range allNodes {
		nodeRoleByPK[n.PublicKey] = n.Role
	}

	distribution := map[string]int{"1": 0, "2": 0, "3": 0}
	byHour := map[string]map[string]int{}
	// The originators of the adverts that pass the region and area filters.
	type advertNode struct {
		name, role, lastSeen string
		packets              int // adverts over the retained history
		oneBytePackets       int // 1-byte declaring adverts in the window (#1788)
		// The advert name holds (#2098): its time and store ID.
		nameAt string
		nameID int
	}
	byNode := map[string]*advertNode{}
	uniqueHops := map[string]map[string]interface{}{}
	total := 0
	hasWindow := !window.IsZero()

	for _, tx := range s.packets {
		if tx.RawHex == "" {
			continue
		}

		routeType, actualPathByte, ok := packetpath.PathByte(tx.RawHex)
		if !ok {
			continue
		}

		hashSize := int((actualPathByte>>6)&0x3) + 1
		if hashSize > 3 {
			continue
		}

		// #804: pre-extract originator pubkey for ADVERT packets so we can
		// (a) relax observer-region filter when the originator's HOME region
		//     matches the requested region (a flood relay heard outside the
		//     home region must still attribute to the home), and
		// (b) reuse the parsed values below without re-parsing.
		var advertPK, advertName string
		var advertParsed bool
		if tx.PayloadType != nil && *tx.PayloadType == PayloadADVERT && tx.DecodedJSON != "" {
			var d map[string]interface{}
			if json.Unmarshal([]byte(tx.DecodedJSON), &d) == nil {
				if v, ok := d["pubKey"].(string); ok {
					advertPK = v
				} else if v, ok := d["public_key"].(string); ok {
					advertPK = v
				}
				if n, ok := d["name"].(string); ok {
					advertName = n
				}
				advertParsed = advertPK != ""
			}
		}

		if regionObs != nil {
			match := false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					match = true
					break
				}
			}
			// #804: allow ADVERTs from a node whose HOME region matches the
			// requested region even if no observer in that region heard this
			// particular packet (e.g. flood relay heard only by an out-of-
			// region observer). Conservative: only ADVERTs (the source is
			// known by pubkey) and only when home is established.
			if !match && advertParsed && len(regionObs) > 0 {
				if home, ok := nodeHomeRegion[advertPK]; ok && iataMatchesRegion(home, region) {
					match = true
				}
			}
			if !match {
				continue
			}
		}

		// Area filter: skip ADVERT packets whose originator is not in the area.
		if areaNodes != nil && advertParsed && !areaNodes[advertPK] {
			continue
		}

		// Track originator from advert packets (including zero-hop adverts,
		// keyed by pubKey so same-name nodes don't merge).
		if advertParsed {
			pk := advertPK
			n := byNode[pk]
			if n == nil {
				n = &advertNode{role: nodeRoleByPK[pk]} // role empty if unknown
				byNode[pk] = n
			}
			n.packets++
			// #2098: the newest non-empty name by the advert's time, not
			// the first the loop meets (ingest can be out of order, #1807).
			// Equal times: the higher store ID, the order the hidden-identity
			// snapshot takes as newest. Without any, the key's first 8.
			if advertName != "" && (n.name == "" || tx.FirstSeen > n.nameAt ||
				(tx.FirstSeen == n.nameAt && tx.ID > n.nameID)) {
				n.name, n.nameAt, n.nameID = advertName, tx.FirstSeen, tx.ID
			}
			// The newest advert by time (#1807): ingest can be out of
			// order, so the last one in the store need not be the newest.
			if tx.FirstSeen > n.lastSeen {
				n.lastSeen = tx.FirstSeen
			}
			// #1788: a zero-hop direct advert whose path byte is entirely
			// zero declares no size (the sender's path_len = 0 wiped the
			// size bits, MeshCore src/Mesh.cpp sendZeroHop); every other
			// advert path byte does, a zero-hop flood one included
			// (sendFlood's setPathHashSizeAndCount). Same rule as
			// advertDeclaredHashSize.
			isUndeclaredZeroHop := (routeType == RouteDirect || routeType == RouteTransportDirect) && actualPathByte == 0x00
			if hashSize == 1 && !isUndeclaredZeroHop && (!hasWindow || window.Includes(tx.FirstSeen)) {
				n.oneBytePackets++
			}
		}

		// Node evidence above spans the retained history. Only count
		// packets with relay hops inside the selected window below.
		hops := txGetParsedPath(tx)
		if len(hops) == 0 || (hasWindow && !window.Includes(tx.FirstSeen)) {
			continue
		}
		total++

		sizeKey := strconv.Itoa(hashSize)
		distribution[sizeKey]++

		// Hourly buckets
		if len(tx.FirstSeen) >= 13 {
			hour := tx.FirstSeen[:13]
			if byHour[hour] == nil {
				byHour[hour] = map[string]int{"1": 0, "2": 0, "3": 0}
			}
			byHour[hour][sizeKey]++
		}

		// Track unique hops with their sizes
		for _, hop := range hops {
			if uniqueHops[hop] == nil {
				hopLower := strings.ToLower(hop)
				candidates := pm.m[hopLower]
				var matchName, matchPk interface{}
				if len(candidates) > 0 {
					matchName = candidates[0].Name
					matchPk = candidates[0].PublicKey
				}
				uniqueHops[hop] = map[string]interface{}{
					"size": (len(hop) + 1) / 2, "count": 0,
					"name": matchName, "pubkey": matchPk,
				}
			}
			uniqueHops[hop]["count"] = uniqueHops[hop]["count"].(int) + 1
		}
	}

	// Sort hourly data
	hourKeys := make([]string, 0, len(byHour))
	for k := range byHour {
		hourKeys = append(hourKeys, k)
	}
	sort.Strings(hourKeys)
	hourly := make([]map[string]interface{}, 0, len(hourKeys))
	for _, hour := range hourKeys {
		sizes := byHour[hour]
		hourly = append(hourly, map[string]interface{}{
			"hour": hour, "1": sizes["1"], "2": sizes["2"], "3": sizes["3"],
		})
	}

	// Top hops by frequency
	type hopEntry struct {
		hex  string
		data map[string]interface{}
	}
	hopList := make([]hopEntry, 0, len(uniqueHops))
	for hex, data := range uniqueHops {
		hopList = append(hopList, hopEntry{hex, data})
	}
	// #256: uniqueHops iteration order is random; ties break on the hop hex
	// so the order and the top-50 cut are stable.
	sort.Slice(hopList, func(i, j int) bool {
		ci, cj := hopList[i].data["count"].(int), hopList[j].data["count"].(int)
		if ci != cj {
			return ci > cj
		}
		return hopList[i].hex < hopList[j].hex
	})
	topHops := make([]map[string]interface{}, 0)
	for i, e := range hopList {
		if i >= 50 {
			break
		}
		topHops = append(topHops, map[string]interface{}{
			"hex": e.hex, "size": e.data["size"], "count": e.data["count"],
			"name": e.data["name"], "pubkey": e.data["pubkey"],
		})
	}

	// Per node: its badge's hash size (#1788), so a node is in the adopters
	// list, the 1-byte list and the repeater figure by the same rule as the
	// badge on its node page. 0 (unknown) is in none of the lists.
	multiByteNodes := make([]map[string]interface{}, 0)
	oneByteNodes := make([]OneByteNode, 0)
	distributionByRepeaters := map[string]int{"1": 0, "2": 0, "3": 0}
	for pk, n := range byNode {
		if n.name == "" { // no advert with a name
			n.name = pk
			if len(pk) >= 8 {
				n.name = pk[:8]
			}
		}
		// #804: when a region filter is active, prefer the repeater's HOME
		// region over the observer that happened to relay it. Falls back to
		// the (already-applied) observer-region filter when the node's home
		// region is unknown.
		if region != "" {
			if home, ok := nodeHomeRegion[pk]; ok && !iataMatchesRegion(home, region) {
				continue
			}
		}
		hs := badgeHashSize(hashInfo[pk], lastKnown[pk].HashSize)
		// Distribution by repeaters: count unique REPEATER nodes per hash size
		if strings.Contains(strings.ToLower(n.role), "repeater") {
			distributionByRepeaters[strconv.Itoa(hs)]++
		}
		switch {
		case hs > 1:
			multiByteNodes = append(multiByteNodes, map[string]interface{}{
				"name": n.name, "hashSize": hs,
				"packets": n.packets, "lastSeen": n.lastSeen,
				"pubkey": pk, "role": n.role,
			})
		case hs == 1:
			oneByteNodes = append(oneByteNodes, OneByteNode{
				Pubkey: pk, Name: n.name, Role: n.role,
				OneBytePackets: n.oneBytePackets, LastAdvert: n.lastSeen,
			})
		}
	}
	// #256: byNode iteration order is random; ties break on pubkey so the
	// adopters table's default ("server order") is the same on every recompute.
	sort.Slice(multiByteNodes, func(i, j int) bool {
		pi, pj := multiByteNodes[i]["packets"].(int), multiByteNodes[j]["packets"].(int)
		if pi != pj {
			return pi > pj
		}
		return multiByteNodes[i]["pubkey"].(string) < multiByteNodes[j]["pubkey"].(string)
	})
	// Most own 1-byte adverts in the window first, ties on pubkey (#256).
	sort.Slice(oneByteNodes, func(i, j int) bool {
		if oneByteNodes[i].OneBytePackets != oneByteNodes[j].OneBytePackets {
			return oneByteNodes[i].OneBytePackets > oneByteNodes[j].OneBytePackets
		}
		return oneByteNodes[i].Pubkey < oneByteNodes[j].Pubkey
	})

	return map[string]interface{}{
		"total":                   total,
		"distribution":            distribution,
		"distributionByRepeaters": distributionByRepeaters,
		"hourly":                  hourly,
		"topHops":                 topHops,
		"multiByteNodes":          multiByteNodes,
		"oneByteNodes":            oneByteNodes,
		"attributionMethod":       attributionMethod,
	}
}

// hashSizeNodeInfo holds per-node hash size tracking data.
type hashSizeNodeInfo struct {
	HashSize     int
	AllSizes     map[int]bool
	Seq          []int
	Inconsistent bool
}

// --- Hash Collision Analytics ---

// GetAnalyticsHashCollisions returns pre-computed hash collision analysis.
// This moves the O(n²) distance computation from the frontend to the server.
func (s *PacketStore) GetAnalyticsHashCollisions(region, area string) map[string]interface{} {
	if region == "" && area == "" {
		s.analyticsRecomputerMu.RLock()
		rc := s.recompHashCollisions
		s.analyticsRecomputerMu.RUnlock()
		if rc != nil {
			if v := rc.Load(); v != nil {
				if m, ok := v.(map[string]interface{}); ok {
					s.cacheMu.Lock()
					s.cacheHits++
					s.cacheMu.Unlock()
					return m
				}
			}
		}
	}
	cacheKey := region + "|" + area
	s.cacheMu.Lock()
	if cached, ok := s.collisionCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
		s.cacheHits++
		s.cacheMu.Unlock()
		return cached.data
	}
	s.cacheMisses++
	s.cacheMu.Unlock()

	result, _ := s.computeHashCollisions(region, area) // the index is the recomputer's (#1787)

	s.cacheMu.Lock()
	putCachedResultLocked(s.collisionCache, cacheKey, &cachedResult{data: result, expiresAt: time.Now().Add(s.collisionCacheTTL)})
	s.cacheMu.Unlock()

	return result
}

// collisionNode is a lightweight node representation for collision analysis.
type collisionNode struct {
	PublicKey            string  `json:"public_key"`
	Name                 string  `json:"name"`
	Role                 string  `json:"role"`
	Lat                  float64 `json:"lat"`
	Lon                  float64 `json:"lon"`
	HashSize             int     `json:"hash_size"`
	HashSizeInconsistent bool    `json:"hash_size_inconsistent"`
	HashSizesSeen        []int   `json:"hash_sizes_seen,omitempty"`
}

// collisionEntry represents a prefix collision with pre-computed distances.
type collisionEntry struct {
	Prefix         string          `json:"prefix"`
	ByteSize       int             `json:"byte_size"`
	Appearances    int             `json:"appearances"`
	Nodes          []collisionNode `json:"nodes"`
	MaxDistKm      float64         `json:"max_dist_km"`
	Classification string          `json:"classification"`
	WithCoords     int             `json:"with_coords"`
	// #1786: the closest pair with a known distance (null without one),
	// the most first-hop neighbours a pair shares (null when no pair has
	// neighbour data), the best pairs (collisionPairCap) and the number of
	// all pairs. See collision_pairs.go.
	MinDistKm          *float64        `json:"min_dist_km"`
	ClosestPair        []string        `json:"closest_pair"`
	MaxCommonNeighbors *int            `json:"max_common_neighbors"`
	Pairs              []collisionPair `json:"pairs"`
	PairCount          int             `json:"pair_count"`
	// nbrs[i] are the first-hop neighbours of Nodes[i], for the hidden
	// filter (visibleCollisionEntry); not served.
	nbrs [][]collisionNbr
}

// collisionSizeStats is the "stats" of one hash size in
// /api/analytics/hash-collisions.
type collisionSizeStats struct {
	TotalNodes     int     `json:"total_nodes"`
	NodesForByte   int     `json:"nodes_for_byte"`
	UsingThisSize  int     `json:"using_this_size"`
	UniquePrefixes int     `json:"unique_prefixes"`
	CollisionCount int     `json:"collision_count"`
	SpaceSize      int     `json:"space_size"`
	PctUsed        float64 `json:"pct_used"`
	// bytes is the hash size; uncelled holds its repeaters when it has no
	// matrix cells (3-byte), so the hidden filter can recount
	// UniquePrefixes over the visible ones (#1587). The 1- and 2-byte cells
	// already hold every repeater of their size.
	bytes    int
	uncelled []collisionNode
	// nbrs holds the distinct first-hop neighbours of this size's colliding
	// repeaters, so the hidden filter tests each once (#1786).
	nbrs []collisionNbr
}

// prefixCellInfo holds per-prefix-cell data for the matrix view.
type prefixCellInfo struct {
	Nodes []collisionNode `json:"nodes"`
}

// twoByteCellInfo holds per-first-byte-group data for 2-byte matrix.
type twoByteCellInfo struct {
	GroupNodes     []collisionNode            `json:"group_nodes"`
	TwoByteMap     map[string][]collisionNode `json:"two_byte_map"`
	MaxCollision   int                        `json:"max_collision"`
	CollisionCount int                        `json:"collision_count"`
}

// computeHashCollisions returns the collision analytics and, for the
// unscoped pass, the #1787 prefix-partner index from the same neighbour
// sets (nil for a region or area).
func (s *PacketStore) computeHashCollisions(region, area string) (map[string]interface{}, prefixPartnerIndex) {
	// Get all nodes from DB. A mid-scan failure degrades to an empty list
	// here (best-effort analytics, not cached), same as the old deepest
	// schema-failure case.
	nodes, _ := s.getAllNodes()
	hashInfo := s.GetNodeHashSizeInfo()
	// #1786: every node's first-hop neighbours, once, before any scope
	// filter: a neighbour outside the region or area is still a neighbour.
	nbrNames := make(map[string]string, len(nodes))
	for _, n := range nodes {
		nbrNames[strings.ToLower(n.PublicKey)] = n.Name
	}
	nbrSets := collisionNeighbourSets(s.graph.Load(), nbrNames, time.Now())

	// If region is specified, filter to only nodes seen by regional observers
	if region != "" {
		regionObs := s.resolveRegionObservers(region)
		if regionObs != nil {
			s.mu.RLock()
			regionNodePKs := make(map[string]bool)
			for _, tx := range s.packets {
				match := false
				for _, obs := range tx.Observations {
					if regionObs[obs.ObserverID] {
						match = true
						break
					}
				}
				if !match {
					continue
				}
				// Collect node public keys from advert packets
				if tx.DecodedJSON != "" {
					var d map[string]interface{}
					if json.Unmarshal([]byte(tx.DecodedJSON), &d) == nil {
						if pk, ok := d["pubKey"].(string); ok && pk != "" {
							regionNodePKs[pk] = true
						}
						if pk, ok := d["public_key"].(string); ok && pk != "" {
							regionNodePKs[pk] = true
						}
					}
				}
				// Include observers themselves as nodes in the region
				for _, obs := range tx.Observations {
					if obs.ObserverID != "" {
						regionNodePKs[obs.ObserverID] = true
					}
				}
			}
			s.mu.RUnlock()

			// Filter nodes to only those seen in the region
			filtered := make([]nodeInfo, 0, len(regionNodePKs))
			for _, n := range nodes {
				if regionNodePKs[n.PublicKey] {
					filtered = append(filtered, n)
				}
			}
			nodes = filtered
		}
	}

	// If area is specified, filter to only nodes in the area
	if area != "" {
		areaNodes := s.resolveAreaNodes(area)
		if areaNodes != nil {
			filtered := make([]nodeInfo, 0, len(nodes))
			for _, n := range nodes {
				if areaNodes[n.PublicKey] {
					filtered = append(filtered, n)
				}
			}
			nodes = filtered
		}
	}

	// Build collision nodes with hash info
	var allCNodes []collisionNode
	for _, n := range nodes {
		cn := collisionNode{
			PublicKey: n.PublicKey,
			Name:      n.Name,
			Role:      n.Role,
			Lat:       n.Lat,
			Lon:       n.Lon,
		}
		if info, ok := hashInfo[n.PublicKey]; ok && info != nil {
			cn.HashSize = info.HashSize
			cn.HashSizeInconsistent = info.Inconsistent
			if len(info.AllSizes) > 1 {
				sizes := make([]int, 0, len(info.AllSizes))
				for sz := range info.AllSizes {
					sizes = append(sizes, sz)
				}
				sort.Ints(sizes)
				cn.HashSizesSeen = sizes
			}
		}
		allCNodes = append(allCNodes, cn)
	}

	// Inconsistent nodes
	var inconsistentNodes []collisionNode
	for _, cn := range allCNodes {
		if cn.HashSizeInconsistent && (cn.Role == "repeater" || cn.Role == "room_server") {
			inconsistentNodes = append(inconsistentNodes, cn)
		}
	}
	if inconsistentNodes == nil {
		inconsistentNodes = make([]collisionNode, 0)
	}

	// Compute collisions for each byte size (1, 2, 3)
	collisionsBySize := make(map[string]interface{})
	for _, bytes := range []int{1, 2, 3} {
		// Filter nodes relevant to this byte size.
		// - Exclude hash_size==0 nodes: no adverts seen, so actual hash
		//   size is unknown. Including them in every bucket inflates
		//   collision counts.
		// - Exclude companions: they are mobile/temporary and don't form
		//   the mesh backbone, so collisions with them aren't meaningful.
		// (Fixes #441)
		// - Each size also takes repeaters set to a larger size (#1218,
		//   #1564, #1580): firmware matches a hop with the packet's own path
		//   hash size (Mesh.cpp: isHashMatch(pkt->path,
		//   pkt->getPathHashSize())), so a repeater set to 2 or 3 bytes
		//   still answers to its first byte on a 1-byte path, and one set to
		//   3 bytes to its first 2 bytes on a 2-byte path. The matrix cells,
		//   the collision list and the stats share this set.
		var nodesForByte []collisionNode
		for i := range allCNodes {
			if inCollisionRisk(&allCNodes[i], bytes) {
				nodesForByte = append(nodesForByte, allCNodes[i])
			}
		}

		// Build prefix map
		prefixMap := make(map[string][]collisionNode)
		for _, cn := range nodesForByte {
			if len(cn.PublicKey) < bytes*2 {
				continue
			}
			prefix := strings.ToUpper(cn.PublicKey[:bytes*2])
			prefixMap[prefix] = append(prefixMap[prefix], cn)
		}

		// Compute collisions with their pairs (#1786)
		var collisions []collisionEntry
		for prefix, pnodes := range prefixMap {
			if len(pnodes) <= 1 {
				continue
			}
			nb := make([][]collisionNbr, len(pnodes))
			for i := range pnodes {
				nb[i] = nbrSets[strings.ToLower(pnodes[i].PublicKey)]
			}
			c := collisionEntry{Prefix: prefix, ByteSize: bytes}
			c.setMembers(pnodes, nb)
			collisions = append(collisions, c)
		}
		if collisions == nil {
			collisions = make([]collisionEntry, 0)
		}
		sortCollisions(collisions)

		// Stats
		nodeCount := len(nodesForByte)
		usingThisSize := 0
		for _, cn := range allCNodes {
			if cn.HashSize == bytes {
				usingThisSize++
			}
		}
		uniquePrefixes := len(prefixMap)
		collisionCount := len(collisions)
		var spaceSize int
		switch bytes {
		case 1:
			spaceSize = 256
		case 2:
			spaceSize = 65536
		case 3:
			spaceSize = 16777216
		}
		stats := collisionSizeStats{
			TotalNodes:     len(allCNodes),
			NodesForByte:   nodeCount,
			UsingThisSize:  usingThisSize,
			CollisionCount: collisionCount,
			SpaceSize:      spaceSize,
			bytes:          bytes,
		}
		stats.setUniquePrefixes(uniquePrefixes)
		stats.nbrs = distinctCollisionNbrs(collisions)
		if bytes == 3 {
			stats.uncelled = nodesForByte
		}

		// For 1-byte and 2-byte, include the full prefix cell data for matrix rendering
		var oneByteCells map[string][]collisionNode
		var twoByteCells map[string]*twoByteCellInfo
		if bytes == 1 {
			oneByteCells = make(map[string][]collisionNode)
			for i := 0; i < 256; i++ {
				hex := strings.ToUpper(fmt.Sprintf("%02x", i))
				oneByteCells[hex] = prefixMap[hex]
				if oneByteCells[hex] == nil {
					oneByteCells[hex] = make([]collisionNode, 0)
				}
			}
		} else if bytes == 2 {
			twoByteCells = make(map[string]*twoByteCellInfo)
			for i := 0; i < 256; i++ {
				hex := strings.ToUpper(fmt.Sprintf("%02x", i))
				cell := &twoByteCellInfo{
					GroupNodes: make([]collisionNode, 0),
					TwoByteMap: make(map[string][]collisionNode),
				}
				twoByteCells[hex] = cell
			}
			for _, cn := range nodesForByte {
				if len(cn.PublicKey) < 4 {
					continue
				}
				firstHex := strings.ToUpper(cn.PublicKey[:2])
				twoHex := strings.ToUpper(cn.PublicKey[:4])
				cell := twoByteCells[firstHex]
				if cell == nil {
					continue
				}
				cell.GroupNodes = append(cell.GroupNodes, cn)
				cell.TwoByteMap[twoHex] = append(cell.TwoByteMap[twoHex], cn)
			}
			for _, cell := range twoByteCells {
				for _, ns := range cell.TwoByteMap {
					if len(ns) > 1 {
						cell.CollisionCount++
						if len(ns) > cell.MaxCollision {
							cell.MaxCollision = len(ns)
						}
					}
				}
			}
		}

		sizeData := map[string]interface{}{
			"stats":      stats,
			"collisions": collisions,
		}
		if oneByteCells != nil {
			sizeData["one_byte_cells"] = oneByteCells
		}
		if twoByteCells != nil {
			sizeData["two_byte_cells"] = twoByteCells
		}
		collisionsBySize[strconv.Itoa(bytes)] = sizeData
	}

	var partners prefixPartnerIndex
	if region == "" && area == "" {
		partners = buildPrefixPartnerIndex(allCNodes, nbrSets)
	}
	return map[string]interface{}{
		"inconsistent_nodes": inconsistentNodes,
		"by_size":            collisionsBySize,
	}, partners
}

// setUniquePrefixes sets the number of prefixes in use and its share of the
// prefix space.
func (st *collisionSizeStats) setUniquePrefixes(n int) {
	st.UniquePrefixes = n
	st.PctUsed = 0
	if st.SpaceSize > 0 {
		st.PctUsed = float64(n) / float64(st.SpaceSize) * 100
	}
}

// GetNodeHashSizeInfo returns cached per-node hash size data, recomputing at most every 15s.
func (s *PacketStore) GetNodeHashSizeInfo() map[string]*hashSizeNodeInfo {
	const ttl = 15 * time.Second
	s.hashSizeInfoMu.Lock()
	if s.hashSizeInfoCache != nil && time.Since(s.hashSizeInfoAt) < ttl {
		cached := s.hashSizeInfoCache
		s.hashSizeInfoMu.Unlock()
		return cached
	}
	s.hashSizeInfoMu.Unlock()
	result := s.computeNodeHashSizeInfo()
	s.hashSizeInfoMu.Lock()
	s.hashSizeInfoCache = result
	s.hashSizeInfoAt = time.Now()
	s.hashSizeInfoMu.Unlock()
	return result
}

// computeNodeHashSizeInfo scans advert packets to compute per-node hash size data.
// Only adverts from the last 7 days are considered so that legitimate config
// changes during testing don't create permanent false positives.
func (s *PacketStore) computeNodeHashSizeInfo() map[string]*hashSizeNodeInfo {
	s.mu.RLock()
	defer s.mu.RUnlock()

	// Collect (timestamp, hashSize) per pubkey so we can order adverts
	// chronologically below. byPayloadType iteration is insertion order, which
	// is not guaranteed to be chronological (out-of-order MQTT ingest, chunked
	// cold-load), so we must sort by timestamp before reasoning about "latest"
	// or "most recent" adverts. We parse FirstSeen rather than string-compare it
	// so ordering is robust to timestamp-format differences (RFC3339 with or
	// without fractional seconds); an unparseable/empty FirstSeen sorts oldest
	// so it can never masquerade as the latest advert.
	type hsEntry struct {
		ts   time.Time
		size int
	}
	entries := make(map[string][]hsEntry)

	cutoff := time.Now().UTC().Add(-7 * 24 * time.Hour).Format("2006-01-02T15:04:05.000Z")

	adverts := s.byPayloadType[4]
	for _, tx := range adverts {
		// Skip adverts older than 7 days to avoid false positives from
		// historical config changes during testing.
		if tx.FirstSeen != "" && tx.FirstSeen < cutoff {
			continue
		}
		if tx.RawHex == "" || tx.DecodedJSON == "" {
			continue
		}
		// Path-byte rules (transport offset, sizeless zero-hop direct, reserved
		// size 4) live in advertDeclaredHashSize, shared with the #807
		// last-known snapshot.
		hs, ok := advertDeclaredHashSize(tx.RawHex)
		if !ok {
			continue
		}

		var d map[string]interface{}
		if json.Unmarshal([]byte(tx.DecodedJSON), &d) != nil {
			continue
		}
		pk := ""
		if v, ok := d["pubKey"].(string); ok {
			pk = v
		} else if v, ok := d["public_key"].(string); ok {
			pk = v
		}
		if pk == "" {
			continue
		}

		// time.Parse(time.RFC3339, ...) accepts both the ingestor's no-fraction
		// form ("...05Z") and a fractional form ("...05.000Z"). Zero time on
		// parse failure → sorts oldest.
		ts, _ := time.Parse(time.RFC3339, tx.FirstSeen)
		entries[pk] = append(entries[pk], hsEntry{ts: ts, size: hs})
	}

	info := make(map[string]*hashSizeNodeInfo)
	for pk, es := range entries {
		// Order adverts chronologically. Stable sort so that adverts with equal
		// (or unparseable) timestamps keep insertion order.
		sort.SliceStable(es, func(i, j int) bool { return es[i].ts.Before(es[j].ts) })

		ni := &hashSizeNodeInfo{AllSizes: make(map[int]bool), Seq: make([]int, len(es))}
		for i, e := range es {
			ni.Seq[i] = e.size
			ni.AllSizes[e.size] = true
		}
		info[pk] = ni

		// Use the most recent advert's hash size (last in chronological order).
		// The upstream firmware bug causing stale path bytes in flood adverts
		// was fixed (meshcore-dev/MeshCore#2154).
		ni.HashSize = ni.Seq[len(ni.Seq)-1]

		// Flip-flop (inconsistent) flag: need a minimum number of observations,
		// >= 2 unique sizes, and >= 2 transitions in the sequence.
		if len(ni.Seq) < hashSizeMinObservations || len(ni.AllSizes) < 2 {
			continue
		}
		transitions := 0
		for i := 1; i < len(ni.Seq); i++ {
			if ni.Seq[i] != ni.Seq[i-1] {
				transitions++
			}
		}
		if transitions < 2 {
			continue
		}
		// Recency decay (issue #1726): if the most recent adverts all agree on
		// a single size, the node has settled on its current hash mode (e.g. an
		// operator flipped path.hash.mode mid-flight, or a lone stale 1-byte
		// advert sits earlier in the 7-day window). Don't keep reporting "varies"
		// over older history once the node is consistent again. A node whose
		// recent adverts still disagree remains flagged.
		//
		// Known limitation: a node that flaps slowly (long stable stretches
		// between toggles) is not flagged during a stable stretch. This is
		// intentional — "varies" describes the node's *current* state — and the
		// full history stays visible via hash_sizes_seen / AllSizes.
		if recentAdvertsAgree(ni.Seq, hashSizeRecentAgreeCount) {
			continue
		}
		ni.Inconsistent = true
	}

	return info
}

// hashSizeMinObservations is the minimum number of size-declaring adverts in
// the window before a node is eligible to be flagged as flip-flopping at all.
// Since #1913 that includes zero-hop direct adverts whose path byte declares a
// size (0x40 / 0x80); only an all-zero path byte is treated as "says nothing".
const hashSizeMinObservations = 3

// hashSizeRecentAgreeCount is how many of the most recent size-declaring
// adverts must share a single hash size for a node to be considered "settled",
// clearing its flip-flop ("varies") flag. Zero-hop directs that declare a size
// now count here too (#1913), and they are frequent, so a settled node clears
// the "varies" flag sooner than it did before.
const hashSizeRecentAgreeCount = 3

// recentAdvertsAgree reports whether the last n entries of a chronologically
// ordered hash-size sequence are all equal.
func recentAdvertsAgree(seq []int, n int) bool {
	if len(seq) < n {
		return false
	}
	last := seq[len(seq)-1]
	for i := len(seq) - n; i < len(seq)-1; i++ {
		if seq[i] != last {
			return false
		}
	}
	return true
}

// EnrichNodeWithHashSize populates hash_size, hash_size_inconsistent, and
// hash_sizes_seen on a node map using precomputed hash size info.
func EnrichNodeWithHashSize(node map[string]interface{}, info *hashSizeNodeInfo) {
	if info == nil {
		return
	}
	node["hash_size"] = info.HashSize
	node["hash_size_inconsistent"] = info.Inconsistent
	if len(info.AllSizes) > 1 {
		sizes := make([]int, 0, len(info.AllSizes))
		for s := range info.AllSizes {
			sizes = append(sizes, s)
		}
		sort.Ints(sizes)
		node["hash_sizes_seen"] = sizes
	}
}

// EnrichNodeWithMultiByte adds multi-byte capability fields to a node map.
func EnrichNodeWithMultiByte(node map[string]interface{}, entry *MultiByteCapEntry) {
	if entry == nil {
		return
	}
	node["multi_byte_status"] = entry.Status
	node["multi_byte_evidence"] = entry.Evidence
	node["multi_byte_max_hash_size"] = entry.MaxHashSize
}

// GetMultibyteCapFor returns the capability entry for a single pubkey via an O(1) map
// lookup into the snapshot rebuilt by each analytics cycle (and pre-populated from
// the DB on cold start). Returns false when the pubkey has no known capability.
func (s *PacketStore) GetMultibyteCapFor(pk string) (*MultiByteCapEntry, bool) {
	s.cacheMu.RLock()
	e, ok := s.mbCapIndex[pk]
	s.cacheMu.RUnlock()
	if !ok {
		return nil, false
	}
	return &e, true
}

// loadMultibyteCapFromDB pre-populates mbCapSnapshot and mbCapIndex from the nodes
// table so cold starts serve the last-known capability without waiting for the first
// analytics cycle (~15s).
func (s *PacketStore) loadMultibyteCapFromDB() {
	if !s.db.hasMultibyteSupCols() {
		return
	}
	rows, err := s.db.conn.Query(
		`SELECT public_key, COALESCE(name,''), COALESCE(role,''), COALESCE(last_seen,''), multibyte_sup, COALESCE(multibyte_evidence,'')
		 FROM nodes WHERE multibyte_sup > 0`)
	if err != nil {
		log.Printf("[multibyte] loadFromDB: %v", err)
		return
	}
	defer rows.Close()

	var entries []MultiByteCapEntry
	for rows.Next() {
		var pk, name, role, lastSeen, evidence string
		var sup int
		if err := rows.Scan(&pk, &name, &role, &lastSeen, &sup, &evidence); err != nil {
			continue
		}
		status := "unknown"
		switch sup {
		case 2:
			status = "confirmed"
		case 1:
			status = "suspected"
		}
		entries = append(entries, MultiByteCapEntry{
			PublicKey: pk,
			Name:      name,
			Role:      role,
			Status:    status,
			Evidence:  evidence,
			LastSeen:  lastSeen,
		})
	}
	if len(entries) == 0 {
		return
	}
	idx := make(map[string]MultiByteCapEntry, len(entries))
	for _, e := range entries {
		idx[e.PublicKey] = e
	}
	s.cacheMu.Lock()
	s.mbCapSnapshot = entries
	s.mbCapIndex = idx
	s.cacheMu.Unlock()
	log.Printf("[multibyte] loaded %d capability entries from DB", len(entries))
}

// publishMultibyteCapSnapshot writes the analytics-cycle output to the
// on-disk handoff (internal/mbcapqueue). The ingestor's
// RunMultibyteCapPersist consumes the file and writes confirmed /
// suspected entries to the DB.
//
// INVARIANT (#1289/#1324): the server is the read path and opens
// SQLite mode=ro. It MUST NOT execute any UPDATE on
// nodes.multibyte_* — see readonly_invariant_test.go. This helper is
// the only side-effect path for capability data leaving the server.
func (s *PacketStore) publishMultibyteCapSnapshot(entries []MultiByteCapEntry) {
	if s.db == nil || s.db.path == "" {
		return
	}
	out := make([]mbcapqueue.Entry, 0, len(entries))
	for _, e := range entries {
		out = append(out, mbcapqueue.Entry{
			PublicKey: e.PublicKey,
			Status:    e.Status,
			Evidence:  e.Evidence,
		})
	}
	if err := mbcapqueue.WriteSnapshot(s.db.path, mbcapqueue.Snapshot{Entries: out}); err != nil {
		log.Printf("[multibyte] publish snapshot: %v", err)
	}
}

// --- Multi-Byte Capability Inference ---

// MultiByteCapEntry represents a node's inferred multi-byte capability.
type MultiByteCapEntry struct {
	PublicKey   string `json:"pubkey"`
	Name        string `json:"name"`
	Role        string `json:"role"`
	Status      string `json:"status"`   // "confirmed", "suspected", "unknown"
	Evidence    string `json:"evidence"` // "advert", "path", ""
	MaxHashSize int    `json:"maxHashSize"`
	LastSeen    string `json:"lastSeen"`
}

// advertConfirms reports whether a node's own advert with hash size hs
// confirms multi-byte capability: hs >= 2. An advert carries the full public
// key, so no prefix collision can blur it.
func advertConfirms(hs int) bool { return hs >= 2 }

// confirmByAdvert marks e confirmed by its own adverts, whose largest hash
// size is hs (see advertConfirms).
func (e *MultiByteCapEntry) confirmByAdvert(hs int) {
	e.Status = "confirmed"
	e.Evidence = "advert"
	e.MaxHashSize = hs
}

// sortMultiByteCapability orders entries confirmed first, then suspected,
// then unknown; within each group by name.
func sortMultiByteCapability(entries []MultiByteCapEntry) {
	statusOrder := map[string]int{"confirmed": 0, "suspected": 1, "unknown": 2}
	sort.Slice(entries, func(i, j int) bool {
		oi, oj := statusOrder[entries[i].Status], statusOrder[entries[j].Status]
		if oi != oj {
			return oi < oj
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
}

// computeMultiByteCapability determines multi-byte capability for each
// node (repeaters, companions, rooms, sensors) using two methods:
//
//  1. Confirmed: the node has advertised with hash_size >= 2 (from advert
//     path byte). This is 100% reliable because the full public key is
//     received in adverts — no prefix collision ambiguity.
//
//  2. Suspected: the node's prefix appears as a hop in a packet whose path
//     header indicates hash_size >= 2. This is <100% reliable because
//     2-byte prefixes can collide — two different nodes may share the same
//     prefix. If one is confirmed multi-byte and the other is not, the
//     non-confirmed one could be a false positive.
//
//  3. Unknown: node has only been seen with 1-byte adverts and no
//     multi-byte path appearances. Could be pre-1.14 firmware or 1.14+
//     with default (1-byte) settings.
//
// Caller must hold NO locks — this method acquires mu.RLock internally.
func (s *PacketStore) computeMultiByteCapability(adopterHashSizes map[string]int) []MultiByteCapEntry {
	// Get hash size info from adverts (has its own locking)
	hashInfo := s.GetNodeHashSizeInfo()

	// Get all nodes for name/role lookup. A mid-scan failure degrades to an
	// empty list here (best-effort analytics, not cached).
	allNodes, _ := s.getAllNodes()
	nodeByPK := make(map[string]nodeInfo, len(allNodes))
	for _, n := range allNodes {
		nodeByPK[n.PublicKey] = n
	}

	// Build set of confirmed multi-byte pubkeys (advert hash_size >= 2)
	confirmed := make(map[string]int) // pubkey → max hash size from adverts
	for pk, info := range hashInfo {
		maxHS := 1
		for sz := range info.AllSizes {
			if sz > maxHS {
				maxHS = sz
			}
		}
		if advertConfirms(maxHS) {
			confirmed[pk] = maxHS
		}
	}

	// Scan path-hop index for suspected multi-byte nodes.
	// For each repeater, check if any packet in byPathHop has that
	// node as a hop with hash_size >= 2 in the path header.
	s.mu.RLock()

	// Build prefix→pubkey mapping for repeaters
	type prefixEntry struct {
		pubkey string
		prefix string
	}
	nodePrefixes := make(map[string][]prefixEntry) // prefix → entries
	for pk := range nodeByPK {
		// Generate 1-byte, 2-byte, 3-byte prefixes
		pkLower := strings.ToLower(pk)
		for byteLen := 1; byteLen <= 3; byteLen++ {
			hexLen := byteLen * 2
			if len(pkLower) >= hexLen {
				pfx := pkLower[:hexLen]
				nodePrefixes[pfx] = append(nodePrefixes[pfx], prefixEntry{pk, pfx})
			}
		}
	}

	// The largest hash size a valid header path byte can encode: bits 11
	// (size 4) are reserved and rejected by isValidPathLen.
	const maxPathHashSize = 3
	suspected := make(map[string]int) // pubkey → max hash size from path appearances
	for pfx, entries := range nodePrefixes {
		// byPathHop is keyed by the hop string of tx.PathJSON (best
		// observation), while the size below comes from tx.RawHex, so one
		// key's list can mix header sizes. Take the maximum, not the first
		// match, so the result does not depend on list order (#1290).
		prefixMax := 0
		for _, tx := range s.byPathHop[pfx] {
			if tx.RawHex == "" || len(tx.RawHex) < 4 {
				continue
			}
			// Skip TRACE packets (PayloadTRACE, firmware src/Packet.h
			// PAYLOAD_TYPE_TRACE 0x09) — they carry hash size in TRACE
			// flags, not the repeater's compile-time PATH_HASH_SIZE.
			// Pre-1.14 repeaters can forward multi-byte TRACEs, creating
			// false positives for "suspected" capability. See #714.
			// PATH (0x08) is not skipped (#1250).
			if tx.PayloadType != nil && *tx.PayloadType == PayloadTRACE {
				continue
			}
			_, actualPathByte, ok := packetpath.PathByte(tx.RawHex)
			if !ok || !isValidPathLen(actualPathByte) {
				continue
			}
			if hs := int(actualPathByte>>6) + 1; hs > prefixMax {
				prefixMax = hs
				if hs == maxPathHashSize {
					break // nothing larger is possible
				}
			}
		}
		if prefixMax < 2 {
			continue
		}
		// Packets with multi-byte hashes contain this prefix as a hop
		for _, e := range entries {
			if prefixMax > suspected[e.pubkey] {
				suspected[e.pubkey] = prefixMax
			}
		}
	}
	s.mu.RUnlock()

	// Build result for all nodes — fetch last_seen from DB
	dbLastSeen := make(map[string]string)
	rows, err := s.db.conn.Query("SELECT public_key, last_seen FROM nodes")
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var pk string
			var ls sql.NullString
			rows.Scan(&pk, &ls)
			if ls.Valid {
				dbLastSeen[pk] = ls.String
			}
		}
	}

	var result []MultiByteCapEntry
	for pk, n := range nodeByPK {
		entry := MultiByteCapEntry{
			PublicKey:   pk,
			Name:        n.Name,
			Role:        n.Role,
			MaxHashSize: 1,
			LastSeen:    dbLastSeen[pk],
		}

		if maxHS, ok := confirmed[pk]; ok {
			entry.confirmByAdvert(maxHS)
		} else if maxHS, ok := adopterHashSizes[pk]; ok && advertConfirms(maxHS) {
			// Adopter data (from computeAnalyticsHashSizes) shows hash_size >= 2
			// from advert analysis — this is advert-based evidence, so confirmed.
			entry.confirmByAdvert(maxHS)
		} else if maxHS, ok := suspected[pk]; ok {
			entry.Status = "suspected"
			entry.Evidence = "path"
			entry.MaxHashSize = maxHS
		} else {
			entry.Status = "unknown"
		}

		// Check advert hash info for max even if not confirmed multi-byte
		if info, ok := hashInfo[pk]; ok && entry.MaxHashSize == 1 {
			for sz := range info.AllSizes {
				if sz > entry.MaxHashSize {
					entry.MaxHashSize = sz
				}
			}
		}

		result = append(result, entry)
	}

	sortMultiByteCapability(result)
	return result
}

// --- Bulk Health (in-memory) ---

// bulkHealthNode is one nodes row a bulk-health answer covers.
type bulkHealthNode struct {
	pk, name, role string
	lat, lon       interface{}
}

// GetBulkHealth walks the health rows of up to limit nodes, uncached. The
// endpoint serves BulkHealth, its per-query cache (#2043).
func (s *PacketStore) GetBulkHealth(limit int, region, area string) []BulkHealthEntry {
	rows, _ := s.computeBulkHealth(limit, region, area)
	return rows
}

// computeBulkHealth is GetBulkHealth that also reports whether the node rows
// were read (false: the answer is empty because the read failed, and must
// not be cached). Each node is walked under its own s.mu read section, so a
// writer waits for one node at most, never for the whole answer (#2043).
func (s *PacketStore) computeBulkHealth(limit int, region, area string) ([]BulkHealthEntry, bool) {
	var areaNodes map[string]bool
	if area != "" {
		areaNodes = s.resolveAreaNodes(area)
	}

	var regionObs map[string]bool
	if region != "" {
		regionObs = s.resolveRegionObservers(region)
	}
	_, pm := s.getCachedNodesAndPM()
	s.mu.RLock()
	// Region filtering
	var regionNodeKeys map[string]bool
	if region != "" {
		if regionObs != nil {
			regionalTxIDs := make(map[int]struct{})
			for obsID := range regionObs {
				obsList := s.byObserver[obsID]
				for _, o := range obsList {
					if s.byTxID[o.TransmissionID] != nil {
						regionalTxIDs[o.TransmissionID] = struct{}{}
					}
				}
			}
			regionNodeKeys = make(map[string]bool)
			regional := func(id int) bool {
				_, ok := regionalTxIDs[id]
				return ok
			}
			for pk, set := range s.nodeTxIDs {
				if set.any(regional) {
					regionNodeKeys[pk] = true
				}
			}
		}
	}
	s.mu.RUnlock()

	// Get nodes from DB — fetch more when filtering so we don't under-fill after exclusions
	queryLimit := limit
	if regionNodeKeys != nil || areaNodes != nil {
		queryLimit = 10000
	}
	rows, err := s.db.conn.Query("SELECT public_key, name, role, lat, lon FROM nodes ORDER BY last_seen DESC LIMIT ?", queryLimit)
	if err != nil {
		return []BulkHealthEntry{}, false
	}
	defer rows.Close()

	var nodes []bulkHealthNode
	for rows.Next() {
		var pk string
		var name, role sql.NullString
		var lat, lon sql.NullFloat64
		rows.Scan(&pk, &name, &role, &lat, &lon)
		if regionNodeKeys != nil && !regionNodeKeys[pk] {
			continue
		}
		if areaNodes != nil && !areaNodes[pk] {
			continue
		}
		nodes = append(nodes, bulkHealthNode{
			pk: pk, name: nullStrVal(name), role: nullStrVal(role),
			lat: nullFloat(lat), lon: nullFloat(lon),
		})
		if regionNodeKeys == nil && areaNodes == nil && len(nodes) >= limit {
			break
		}
	}
	// Release the connection before the store-only aggregation, including
	// when the early break above left rows open.
	rows.Close()
	readOK := rows.Err() == nil
	// Only cap to limit in the global (no-filter) case; area/region returns full filtered set
	if regionNodeKeys != nil && areaNodes == nil && len(nodes) > limit {
		nodes = nodes[:limit]
	}

	todayStart := time.Now().UTC().Truncate(24 * time.Hour).Format(time.RFC3339)
	lastKnown := s.LastKnownAdverts() // #848: one atomic load for every row
	results := make([]BulkHealthEntry, 0, len(nodes))
	relaySeen := make(map[int]struct{})    // request-local relay-evidence dedupe scratch
	heard := newHeardByAccumulator("", pm) // reset per node, storage reused

	for _, n := range nodes {
		s.mu.RLock()
		results = append(results, s.bulkHealthRowLocked(n, todayStart, pm, lastKnown, heard, relaySeen))
		s.mu.RUnlock()
		if s.bulkHealthNodeHook != nil {
			s.bulkHealthNodeHook()
		}
	}
	return results, readOK
}

// bulkHealthRowLocked is one node's bulk-health row: the walk of its byNode
// transmissions (activity, stats and Heard By) and its indexed relay
// activity. heard and relaySeen are the caller's reusable scratch. The
// caller holds s.mu (read).
func (s *PacketStore) bulkHealthRowLocked(n bulkHealthNode, todayStart string, pm *prefixMap,
	lastKnown map[string]LastKnownAdvert, heard *heardByAccumulator, relaySeen map[int]struct{}) BulkHealthEntry {
	packets := s.byNode[n.pk]
	activityKey := strings.ToLower(n.pk)
	var packetsToday int
	var lastHeard, lastAdvert string
	heard.reset(n.pk)
	totalObservations := 0

	for _, pkt := range packets {
		totalObservations += pkt.ObservationCount
		if totalObservations == 0 {
			totalObservations = 1
		}
		if pkt.FirstSeen > todayStart {
			packetsToday++
		}
		updateOwnAdvertActivity(pkt, activityKey, &lastHeard, &lastAdvert)
		heard.add(pkt)
	}
	s.updateIndexedRelayActivityLocked(activityKey, pm, &lastHeard, relaySeen)
	advertSource := applyLastKnownAdvert(&lastHeard, &lastAdvert, lastKnown[n.pk].LastAdvert) // #848
	direct, relay := heard.lists(nil)

	return BulkHealthEntry{
		PublicKey: n.pk,
		Name:      nilIfEmpty(n.name),
		Role:      nilIfEmpty(n.role),
		Lat:       n.lat,
		Lon:       n.lon,
		Stats: NodeHealthStats{
			TotalTransmissions: len(packets), TotalObservations: totalObservations,
			TotalPackets: len(packets), PacketsToday: packetsToday, AvgSnr: heard.avgSnr(),
			LastHeard: timestampPointer(lastHeard), LastAdvert: timestampPointer(lastAdvert),
			LastAdvertSource: advertSource,
		},
		DirectObservers: direct,
		RelayObservers:  relay,
	}
}

// --- Subpaths Analytics ---

// GetNodeHealth returns health info for a single node using in-memory data.
// #351 F5: now is injected so tests can pin the rolling 24h activity window
// without a second untyped-map-returning helper (AGENTS.md: the untyped-payload
// count must not grow). Production callers pass time.Now().UTC(); see routes.go.
func (s *PacketStore) GetNodeHealth(pubkey string, now time.Time) (map[string]interface{}, error) {
	// Fetch node info from DB (fast single-row lookup)
	node, err := s.db.GetNodeByPubkey(pubkey)
	if err != nil {
		return nil, err
	}
	// If the node isn't in the DB (e.g. companion that never advertised),
	// check if we have any packet data for it. If so, build a partial response.
	if node == nil {
		s.mu.RLock()
		hasPackets := len(s.byNode[pubkey]) > 0
		s.mu.RUnlock()
		if !hasPackets {
			return nil, nil
		}
		// Build a synthetic node stub so the rest of the function works
		node = map[string]interface{}{
			"public_key": pubkey,
			"name":       "Unknown",
			"role":       "unknown",
		}
	}

	_, pm := s.getCachedNodesAndPM()
	canRelay := s.observerCanRelay()

	s.mu.RLock()
	var jobs []resolvedPathJob
	defer func() { s.mu.RUnlock(); s.applyResolvedPathJobs(jobs, false) }()

	packets := s.byNode[pubkey]
	// #848: an advert older than the window comes from SQLite. The snapshot is
	// keyed by nodes.public_key, which the DB row carries.
	knownKey := pubkey
	if pk, _ := node["public_key"].(string); pk != "" {
		knownKey = pk
	}
	core := s.nodeHealthCoreLocked(pubkey, knownKey, now, pm, newHeardByAccumulator(pubkey, pm),
		s.LastKnownAdverts(), make(map[int]struct{}), canRelay, nil)

	// Recent packets (up to 20, newest first — read from tail of oldest-first slice)
	recentLimit := 20
	if len(packets) < recentLimit {
		recentLimit = len(packets)
	}
	recentPackets := make([]map[string]interface{}, 0, recentLimit)
	hidden := s.hiddenPredicateLocked() // #1023
	for i := len(packets) - 1; i >= 0 && len(recentPackets) < recentLimit; i-- {
		if hidden != nil && hidden.hidesTx(packets[i]) {
			continue
		}
		p := s.txToMapDeferredRP(packets[i], &jobs)
		delete(p, "observations")
		recentPackets = append(recentPackets, p)
	}

	return map[string]interface{}{
		"node":            node,
		"directObservers": core.direct,
		"relayObservers":  core.relay,
		"stats":           core.stats,
		"recentPackets":   recentPackets,
		"activity24h":     core.activity,
	}, nil
}

// nodeHealthCore is the per-node part of GetNodeHealth that the My Mesh
// summary (#1303 M1) shares, so the two cannot drift apart.
type nodeHealthCore struct {
	stats    NodeHealthStats
	activity NodeActivity24h
	direct   []HeardDirectObserver
	relay    []HeardRelayObserver
}

// nodeHealthCoreLocked walks pubkey's byNode slice once: the 24 h activity,
// the stats and the Heard By lists. heard is reset here, so a bulk caller can
// reuse one accumulator; relaySeen is request-local scratch (cleared by
// updateIndexedRelayActivityLocked). visit, when set, sees every transmission
// just before heard does. knownKey keys the #848 last-known-advert snapshot.
// The caller holds s.mu (read).
func (s *PacketStore) nodeHealthCoreLocked(pubkey, knownKey string, now time.Time, pm *prefixMap, heard *heardByAccumulator,
	lastKnown map[string]LastKnownAdvert, relaySeen map[int]struct{}, canRelay func(id string) *bool, visit func(*StoreTx)) nodeHealthCore {
	packets := s.byNode[pubkey]
	activityKey := strings.ToLower(pubkey)
	todayStart := now.UTC().Truncate(24 * time.Hour).Format(time.RFC3339)
	activity := newNodeActivity24h(now, s.nodeActivityCoverageStartLocked(now))

	var packetsToday int
	var lastHeard, lastAdvert string
	heard.reset(pubkey)
	totalObservations := 0

	for _, pkt := range packets {
		activity.add(pkt)
		totalObservations += pkt.ObservationCount
		if pkt.FirstSeen > todayStart {
			packetsToday++
		}
		updateOwnAdvertActivity(pkt, activityKey, &lastHeard, &lastAdvert)
		if visit != nil {
			visit(pkt)
		}
		heard.add(pkt)
	}
	s.updateIndexedRelayActivityLocked(activityKey, pm, &lastHeard, relaySeen)
	advertSource := applyLastKnownAdvert(&lastHeard, &lastAdvert, lastKnown[knownKey].LastAdvert)
	direct, relay := heard.lists(canRelay)
	avgHops, _ := avgHopsOf(packets)
	return nodeHealthCore{
		stats: NodeHealthStats{
			TotalTransmissions: len(packets), TotalObservations: totalObservations,
			TotalPackets: len(packets), PacketsToday: packetsToday, AvgSnr: heard.avgSnr(),
			AvgHops: &avgHops, LastHeard: timestampPointer(lastHeard), LastAdvert: timestampPointer(lastAdvert),
			LastAdvertSource: advertSource,
		},
		activity: activity,
		direct:   direct,
		relay:    relay,
	}
}

// observerCanRelay reads the two observer-wide relay sets once and returns
// the tri-state Heard By badge lookup (#1290, PR #1624 MAJOR-2): nil for an
// observer with no repeat-field record, otherwise whether it can relay.
// Both sets are lowercase, matching pm.nonRelay and GetNonRelayObserverPubkeys
// (which already returns LOWER(id)). A failed read degrades to "unknown".
func (s *PacketStore) observerCanRelay() func(id string) *bool {
	nonRelaySet := map[string]struct{}{}
	seenSet := map[string]struct{}{}
	if s.db != nil && s.db.conn != nil {
		if pks, err := s.db.GetNonRelayObserverPubkeys(); err == nil {
			for _, pk := range pks {
				nonRelaySet[strings.ToLower(pk)] = struct{}{}
			}
		}
		if pks, err := s.db.GetCanRelaySeenObserverPubkeys(); err == nil {
			for _, pk := range pks {
				seenSet[strings.ToLower(pk)] = struct{}{}
			}
		}
	}
	return func(id string) *bool {
		idLower := strings.ToLower(id)
		if _, seen := seenSet[idLower]; !seen {
			return nil // unknown: no repeat field ever
		}
		_, isListener := nonRelaySet[idLower]
		canRelay := !isListener
		return &canRelay
	}
}

// avgHopsOf is the health stats' avgHops: the rounded mean path length of
// the transmissions that have a path, counted by hopStatsPath (#1033, firmware
// path limits and TRACE completed hops). ok is false when none has one (the
// window holds no hop data); avgHops is then 0, as health reports it.
func avgHopsOf(packets []*StoreTx) (avgHops int, ok bool) {
	var totalHops, hopCount int
	for _, pkt := range packets {
		if hops := hopStatsPath(pkt); len(hops) > 0 {
			totalHops += len(hops)
			hopCount++
		}
	}
	if hopCount == 0 {
		return 0, false
	}
	return int(math.Round(float64(totalHops) / float64(hopCount))), true
}

// NodeAvgHops is GetNodeHealth's stats.avgHops for pubkey, read from the
// in-memory window alone: O(the node's transmissions) under the read lock,
// no DB read. ok is false when the window holds no hop data for it.
func (s *PacketStore) NodeAvgHops(pubkey string) (int, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return avgHopsOf(s.byNode[pubkey])
}

// GetNodeAnalytics computes analytics for a single node using in-memory byNode index.
func (s *PacketStore) GetNodeAnalytics(pubkey string, days int) (*NodeAnalyticsResponse, error) {
	return s.getNodeAnalyticsAt(pubkey, days, time.Now())
}

// getNodeAnalyticsAt does the real work for GetNodeAnalytics, taking `now`
// explicitly instead of calling time.Now() itself — see
// getNodeAnalyticsSummaryAt in node_analytics_summary.go for why: this is
// what lets a test drive both endpoints off the identical instant without
// any package-level mutable clock. The public method above is the only
// production caller, and it always passes a real time.Now(), read exactly
// once.
func (s *PacketStore) getNodeAnalyticsAt(pubkey string, days int, now time.Time) (*NodeAnalyticsResponse, error) {
	node, err := s.db.GetNodeByPubkey(pubkey)
	if err != nil || node == nil {
		return nil, err
	}

	now = now.UTC()
	fromISO := now.Add(-time.Duration(days) * 24 * time.Hour).Format(time.RFC3339)
	toISO := now.Format(time.RFC3339)

	s.mu.RLock()
	defer s.mu.RUnlock()

	coverage := s.nodeAnalyticsCoverageLocked(days, now)
	from, _ := time.Parse(time.RFC3339Nano, coverage.From)
	packets := s.filterNodePacketsLocked(pubkey, from, now)

	// Fase 5.2a: full analytics and the light /analytics/summary endpoint
	// share this single per-packet pass (see node_analytics_summary.go) so
	// txGetParsedPath/decoded_json parsing never runs twice and the two
	// endpoints' ComputedStats can never drift apart.
	acc := newNodeAnalyticsAccumulator(pubkey, true)
	for _, p := range packets {
		acc.accumulate(p)
	}
	activityTimeline, snrTrend, packetTypeBreakdown, observerCoverage, hopDistribution, peerInteractions, uptimeHeatmap := acc.finalizeDisplayArrays(coverage)
	computedStats := acc.finalizeComputedStats(days, coverage)

	// Compute clock skew (already under RLock).
	clockSkew := s.getNodeClockSkewLocked(pubkey)

	return &NodeAnalyticsResponse{
		Node:                node,
		TimeRange:           TimeRangeResp{From: fromISO, To: toISO, Days: days},
		Coverage:            coverage,
		ActivityTimeline:    activityTimeline,
		SnrTrend:            snrTrend,
		PacketTypeBreakdown: packetTypeBreakdown,
		ObserverCoverage:    observerCoverage,
		HopDistribution:     hopDistribution,
		PeerInteractions:    peerInteractions,
		UptimeHeatmap:       uptimeHeatmap,
		ComputedStats:       computedStats,
		ClockSkew:           clockSkew,
	}, nil
}

// classifyHopAnalyticsTransport maps a transmission's RouteType/PayloadType
// to the firmware knob it's capped by (issue #1812): ADVERT payloads sent
// via a flood route are capped by flood.max.advert (checked before the
// plain flood/unscoped split, since an advert is still "a flood" but has
// its own separate cap); TRANSPORT_FLOOD (scoped) and FLOOD (unscoped) are
// the other two flood.max* knobs; DIRECT/TRANSPORT_DIRECT never flood so
// have no hop-count cap to tune, reported as "direct" for comparison only.
func classifyHopAnalyticsTransport(tx *StoreTx) string {
	isFloodRoute := tx.RouteType != nil && (*tx.RouteType == RouteFlood || *tx.RouteType == RouteTransportFlood)
	if isFloodRoute && tx.PayloadType != nil && *tx.PayloadType == PayloadADVERT {
		return "flood_advert"
	}
	if tx.RouteType == nil {
		return "unknown"
	}
	switch *tx.RouteType {
	case RouteFlood:
		return "flood_unscoped"
	case RouteTransportFlood:
		return "flood"
	case RouteDirect, RouteTransportDirect:
		return "direct"
	default:
		return "unknown"
	}
}

// GetNodeHopAnalytics answers upstream issue #1812: for a specific node
// acting as a RELAY, what hop-count (this node's own position within each
// packet's resolved path, 0-based) does it actually see across recent
// traffic — the number MeshCore firmware compares against flood_max /
// flood_max_advert / flood_max_unscoped in allowPacketForward. This is
// deliberately NOT path length to whichever observer reported the packet
// (that's the existing, unrelated HopDistribution field on
// NodeAnalyticsResponse) — a repeater three hops from the origin can still
// be heard directly by a nearby observer, and vice versa.
//
// Candidate-finding mirrors handleNodePaths' byPathHop-index lookup +
// resolved_path confirmation (routes.go) rather than calling it directly:
// that function also does per-hop NAME resolution for rendering, which this
// endpoint doesn't need, and duplicating just the candidate-finding logic
// here avoids risking a regression in that older, correctness-critical
// code path. A candidate only contributes a data point when its CANONICAL
// resolved_path (fetchResolvedPathForTxBest) is available and actually
// contains the target pubkey — no resolved_path means no reliable hop
// index, so it's skipped rather than guessed (matches the "don't guess"
// discipline used throughout this codebase's path-resolution code).
func (s *PacketStore) GetNodeHopAnalytics(pubkey string, days int) (*NodeHopAnalyticsResponse, error) {
	node, err := s.db.GetNodeByPubkey(pubkey)
	if err != nil || node == nil {
		return nil, err
	}

	lowerPK := strings.ToLower(pubkey)
	prefix2 := lowerPK
	if len(prefix2) > 4 {
		prefix2 = prefix2[:4]
	}
	prefix1 := lowerPK
	if len(prefix1) > 2 {
		prefix1 = prefix1[:2]
	}
	fromISO := time.Now().Add(-time.Duration(days) * 24 * time.Hour).Format(time.RFC3339)

	s.mu.RLock()
	seen := make(map[int]bool)
	var candidates []*StoreTx
	addCandidates := func(key string) {
		for _, tx := range s.byPathHop[key] {
			if !seen[tx.ID] {
				seen[tx.ID] = true
				candidates = append(candidates, tx)
			}
		}
	}
	addCandidates(lowerPK)
	addCandidates(prefix1)
	addCandidates(prefix2)
	for key := range s.byPathHop {
		if len(key) > 4 && len(key) < len(lowerPK) && strings.HasPrefix(key, prefix2) {
			addCandidates(key)
		}
	}

	// Time-window filter early, before the more expensive index/SQL
	// confirmation pass below.
	timeFiltered := candidates[:0]
	for _, tx := range candidates {
		if tx.FirstSeen > fromISO {
			timeFiltered = append(timeFiltered, tx)
		}
	}
	candidates = timeFiltered

	// The tx fields the output phase needs are read here, under s.mu: it
	// runs after the lock is released (resolved_path is SQL), while ingest
	// and the hash migration rewrite them under the lock (#470).
	type candidateCheck struct {
		hasReverse   bool
		inIndex      bool
		id           int
		observations []*StoreObs
		firstSeen    string
		hash         string
		transport    string
		scoped       bool
	}
	checks := make([]candidateCheck, len(candidates))
	// Built once instead of scanning the index list for every candidate.
	var indexedForTarget map[int]struct{}
	if s.useResolvedPathIndex {
		ids := s.resolvedPubkeyIndex[resolvedPubkeyHash(lowerPK)]
		indexedForTarget = make(map[int]struct{}, len(ids))
		for _, id := range ids {
			indexedForTarget[id] = struct{}{}
		}
	}
	for i, tx := range candidates {
		cc := candidateCheck{
			id: tx.ID, observations: tx.Observations, firstSeen: tx.FirstSeen, hash: tx.Hash,
			transport: classifyHopAnalyticsTransport(tx), scoped: tx.ScopeName != "",
		}
		if !s.useResolvedPathIndex {
			cc.inIndex = true
		} else if _, hasRev := s.resolvedPubkeyReverse[tx.ID]; !hasRev {
			cc.inIndex = true
		} else if _, ok := indexedForTarget[tx.ID]; ok {
			cc.hasReverse = true
		}
		checks[i] = cc
	}
	s.mu.RUnlock()

	// No per-candidate confirmResolvedPathContains SQL query here: the loop
	// below already decides membership from the canonical resolved_path
	// (rp == nil / idx < 0 → skip), which also rejects hash collisions and
	// stale index entries. The query only scanned every observation row of
	// each candidate tx to reach the same conclusion.
	confirmed := checks[:0]
	for _, cc := range checks {
		if cc.inIndex || cc.hasReverse {
			confirmed = append(confirmed, cc)
		}
	}

	packets := make([]HopAnalyticsPacket, 0, len(confirmed))
	lruNow := s.lruNow()
	for _, cc := range confirmed {
		rp := s.fetchResolvedPathForTxBestAt(cc.id, cc.observations, lruNow)
		if rp == nil {
			continue
		}
		idx := -1
		for i, p := range rp {
			if p != nil && strings.EqualFold(*p, lowerPK) {
				idx = i
				break
			}
		}
		if idx < 0 {
			continue // conservative "inIndex" keep that didn't actually resolve to this pubkey
		}
		tsMs := int64(0)
		if t, err := time.Parse(time.RFC3339, cc.firstSeen); err == nil {
			tsMs = t.UnixMilli()
		} else if t, err := time.Parse(time.RFC3339Nano, cc.firstSeen); err == nil {
			tsMs = t.UnixMilli()
		}
		packets = append(packets, HopAnalyticsPacket{
			Hash:      cc.hash,
			TsMs:      tsMs,
			Hops:      idx,
			Transport: cc.transport,
			Scoped:    cc.scoped,
		})
	}

	return &NodeHopAnalyticsResponse{Packets: packets}, nil
}

// GetAnalyticsSubpathsWithWindow is the window-aware variant of
// GetAnalyticsSubpaths. Issue #1217: the Route Patterns chart on /analytics
// ignored the Time window filter because callers always reached the unbounded
// path. With a zero TimeWindow this is byte-equivalent to GetAnalyticsSubpaths.
//
// For non-zero windows the transmissions whose `tx.FirstSeen` falls inside
// the window are counted one by one, like a region-filtered query, so the
// windowed path is O(N_tx · path²). Results are cached by
// (region|area|window) so repeated renders of the same window don't re-scan.
func (s *PacketStore) GetAnalyticsSubpathsWithWindow(region string, minLen, maxLen, limit int, window TimeWindow) map[string]interface{} {
	if window.IsZero() {
		return s.GetAnalyticsSubpaths(region, minLen, maxLen, limit)
	}

	cacheKey := fmt.Sprintf("%s|%d|%d|%d|w=%s", region, minLen, maxLen, limit, window.CacheKey())
	return s.loadSubpaths(cacheKey, func() *cachedResult {
		return &cachedResult{data: s.computeAnalyticsSubpathsWindowed(region, minLen, maxLen, limit, window)}
	}).data
}

// computeAnalyticsSubpathsWindowed counts the subpaths of the transmissions
// whose FirstSeen falls inside `window` (a zero window holds them all),
// optionally region-filtered: per transmission, by resolved hop name, every
// length from minLen to maxLen, rawHops as the path stores them.
func (s *PacketStore) computeAnalyticsSubpathsWindowed(region string, minLen, maxLen, limit int, window TimeWindow) map[string]interface{} {
	_, pm := s.getCachedNodesAndPM()
	var regionObs map[string]bool
	if region != "" {
		regionObs = s.resolveRegionObservers(region)
	}
	paths, contextPubkeys := s.snapshotSubpathPaths(regionObs, pm)
	resolveHop := subpathHopResolver(pm, contextPubkeys, s.graph.Load())

	subpathCounts := make(map[string]*subpathAccum)
	totalPaths := 0

	for _, p := range paths {
		if !window.IsZero() && !window.Includes(p.firstSeen) {
			continue
		}
		hops := p.hops
		totalPaths++

		named := make([]string, len(hops))
		for i, h := range hops {
			named[i] = resolveHop(h)
		}

		for l := minLen; l <= maxLen && l <= len(named); l++ {
			for start := 0; start <= len(named)-l; start++ {
				sub := strings.Join(named[start:start+l], " → ")
				raw := strings.Join(hops[start:start+l], ",")
				entry := subpathCounts[sub]
				if entry == nil {
					entry = &subpathAccum{}
					subpathCounts[sub] = entry
				}
				entry.add(raw, 1)
			}
		}
	}

	return s.rankSubpaths(subpathCounts, totalPaths, limit)
}

func (s *PacketStore) GetAnalyticsSubpaths(region string, minLen, maxLen, limit int) map[string]interface{} {
	cacheKey := fmt.Sprintf("%s|%d|%d|%d", region, minLen, maxLen, limit)
	return s.loadSubpaths(cacheKey, func() *cachedResult {
		return &cachedResult{data: s.computeAnalyticsSubpaths(region, minLen, maxLen, limit)}
	}).data
}

// loadSubpaths returns the subpathCache entry for cacheKey or, on a miss,
// the entry of one count shared by every concurrent caller of cacheKey,
// which is stored with the TTL set.
func (s *PacketStore) loadSubpaths(cacheKey string, count func() *cachedResult) *cachedResult {
	s.cacheMu.Lock()
	if cached, ok := s.subpathCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
		s.cacheHits++
		s.cacheMu.Unlock()
		return cached
	}
	s.cacheMisses++
	s.cacheMu.Unlock()

	return shareSubpathCount(s, "1:"+cacheKey, func() (*cachedResult, bool) {
		s.cacheMu.Lock()
		defer s.cacheMu.Unlock()
		return s.subpathCachedLocked(cacheKey)
	}, func() *cachedResult {
		entry := count()
		s.cacheMu.Lock()
		entry.expiresAt = time.Now().Add(s.rfCacheTTL)
		putCachedResultLocked(s.subpathCache, cacheKey, entry)
		s.cacheMu.Unlock()
		return entry
	})
}

// subpathCachedLocked returns the unexpired subpathCache entry for key.
// Caller holds s.cacheMu.
func (s *PacketStore) subpathCachedLocked(key string) (*cachedResult, bool) {
	cached, ok := s.subpathCache[key]
	if !ok || !time.Now().Before(cached.expiresAt) {
		return nil, false
	}
	return cached, true
}

// shareSubpathCount runs count for a subpathCache miss, once for every
// concurrent caller of flightKey (#413). A count scans the whole store and
// allocates about as much as the removed index held, so N overlapping misses
// must not run N counts (PR #529 review F1). cached checks the cache again
// inside the flight, so a caller that missed just before an earlier count
// stored its result uses that result instead of counting again.
func shareSubpathCount[T any](s *PacketStore, flightKey string, cached func() (T, bool), count func() T) T {
	s.subpathHookAt("miss")
	v, _, _ := s.subpathSF.Do(flightKey, func() (interface{}, error) {
		if v, ok := cached(); ok {
			return v, nil
		}
		s.subpathHookAt("count")
		return count(), nil
	})
	return v.(T)
}

func (s *PacketStore) subpathHookAt(stage string) {
	if s.subpathHook != nil {
		s.subpathHook(stage)
	}
}

// GetAnalyticsSubpathsBulkWithWindow is the window-aware variant. For a zero
// TimeWindow it is byte-equivalent to GetAnalyticsSubpathsBulk; for a non-
// zero window it delegates to GetAnalyticsSubpathsWithWindow per group so
// the `tx.FirstSeen` filter is honored (issue #1217).
func (s *PacketStore) GetAnalyticsSubpathsBulkWithWindow(region string, groups []subpathGroup, window TimeWindow) []map[string]interface{} {
	if window.IsZero() {
		return s.GetAnalyticsSubpathsBulk(region, groups)
	}
	results := make([]map[string]interface{}, len(groups))
	for i, g := range groups {
		results[i] = s.GetAnalyticsSubpathsWithWindow(region, g.MinLen, g.MaxLen, g.Limit, window)
	}
	return results
}

// GetAnalyticsSubpathsBulk returns multiple length-range buckets from a single
// count of the subpaths, avoiding repeated scans.
func (s *PacketStore) GetAnalyticsSubpathsBulk(region string, groups []subpathGroup) []map[string]interface{} {
	// For region queries or when there are few groups, fall back to individual calls
	// which benefit from per-key caching.
	if region != "" {
		results := make([]map[string]interface{}, len(groups))
		for i, g := range groups {
			results[i] = s.GetAnalyticsSubpaths(region, g.MinLen, g.MaxLen, g.Limit)
		}
		return results
	}

	cacheKeys := make([]string, len(groups))
	for i, g := range groups {
		cacheKeys[i] = fmt.Sprintf("|%d|%d|%d", g.MinLen, g.MaxLen, g.Limit)
	}
	// allCached returns the entries when every group is cached.
	allCached := func() ([]*cachedResult, bool) {
		s.cacheMu.Lock()
		defer s.cacheMu.Unlock()
		entries := make([]*cachedResult, len(groups))
		for i, key := range cacheKeys {
			cached, ok := s.subpathCachedLocked(key)
			if !ok {
				return nil, false
			}
			entries[i] = cached
		}
		return entries, true
	}
	entries, ok := allCached()
	if ok {
		s.cacheMu.Lock()
		s.cacheHits += int64(len(groups))
		s.cacheMu.Unlock()
	} else {
		entries = shareSubpathCount(s, "n:"+strings.Join(cacheKeys, ";"), allCached, func() []*cachedResult {
			perGroup, totalPaths := s.countSubpathGroups(groups)
			entries := make([]*cachedResult, len(groups))
			for i, g := range groups {
				entries[i] = &cachedResult{data: s.rankSubpaths(perGroup[i], totalPaths, g.Limit)}
			}

			// Cache individual results for future single-key lookups too.
			s.cacheMu.Lock()
			for i, e := range entries {
				e.expiresAt = time.Now().Add(s.rfCacheTTL)
				putCachedResultLocked(s.subpathCache, cacheKeys[i], e)
			}
			s.cacheMu.Unlock()
			return entries
		})
	}
	results := make([]map[string]interface{}, len(groups))
	for i, e := range entries {
		results[i] = e.data
	}
	return results
}

// subpathMaxHops is the longest subpath the unfiltered Route Patterns count,
// the cap the former precomputed index had (#413). Window and region
// queries count every length up to maxLen.
const subpathMaxHops = 8

// countSubpathGroups counts the subpaths of every transmission once for all
// groups: by raw hops, lower-cased and comma-joined, 2 to subpathMaxHops
// long, each occurrence counted. Those keys are then resolved to node names
// per group, raw keys with the same names merged. totalPaths is the number
// of transmissions with a path of 2+ hops.
func (s *PacketStore) countSubpathGroups(groups []subpathGroup) (perGroup []map[string]*subpathAccum, totalPaths int) {
	_, pm := s.getCachedNodesAndPM()
	paths, contextPubkeys := s.snapshotSubpathPaths(nil, pm)
	maxLen := 0
	for _, g := range groups {
		maxLen = max(maxLen, g.MaxLen)
	}
	counts := countRawSubpaths(paths, min(maxLen, subpathMaxHops))
	resolveHop := subpathHopResolver(pm, contextPubkeys, s.graph.Load())

	perGroup = make([]map[string]*subpathAccum, len(groups))
	for i := range groups {
		perGroup[i] = make(map[string]*subpathAccum)
	}
	for _, c := range counts {
		hops := strings.Split(c.key, ",")
		hopLen := len(hops)

		// Resolve hop names once, reuse across groups.
		var named []string
		var namedKey string
		resolved := false

		for gi, g := range groups {
			if hopLen < g.MinLen || hopLen > g.MaxLen {
				continue
			}
			if !resolved {
				named = make([]string, hopLen)
				for i, h := range hops {
					named[i] = resolveHop(h)
				}
				namedKey = strings.Join(named, " → ")
				resolved = true
			}
			entry := perGroup[gi][namedKey]
			if entry == nil {
				entry = &subpathAccum{}
				perGroup[gi][namedKey] = entry
			}
			entry.add(c.key, c.count)
		}
	}
	return perGroup, len(paths)
}

// subpathPath is a transmission's parsed hop list and FirstSeen, copied by
// snapshotSubpathPaths. hops is shared with the transmission, not copied: a
// path change installs a new slice and never edits one in place.
type subpathPath struct {
	hops      []string
	firstSeen string
}

// snapshotSubpathPaths copies, under s.mu, what Route Patterns count: every
// transmission with a path of 2+ hops (with an observer in regionObs when
// regionObs is non-nil), and the hop-disambiguation context aggregated over
// all packets (#1197). Enumerating, resolving and ranking run on the copy
// after the lock is released (#413).
func (s *PacketStore) snapshotSubpathPaths(regionObs map[string]bool, pm *prefixMap) ([]subpathPath, []string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	paths := make([]subpathPath, 0, len(s.packets))
	for _, tx := range s.packets {
		hops := txGetParsedPath(tx)
		if len(hops) < 2 {
			continue
		}
		if regionObs != nil {
			match := false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					match = true
					break
				}
			}
			if !match {
				continue
			}
		}
		paths = append(paths, subpathPath{hops: hops, firstSeen: tx.FirstSeen})
	}
	return paths, buildAggregateHopContextPubkeys(s.packets, pm)
}

// rawSubpathCount is one distinct raw subpath key and its occurrences.
type rawSubpathCount struct {
	key   string
	count int
}

// countRawSubpaths counts every subpath of 2 to maxHops hops of paths, each
// occurrence once, by its lower-cased, comma-joined hops. The key is built in
// a reused buffer and allocated only for a subpath not seen before.
func countRawSubpaths(paths []subpathPath, maxHops int) []rawSubpathCount {
	var counts []rawSubpathCount
	idx := make(map[string]int)
	var buf []byte
	for _, p := range paths {
		hops := p.hops
		for start := 0; start+2 <= len(hops); start++ {
			buf = appendLowerHop(buf[:0], hops[start])
			for l := 2; l <= maxHops && start+l <= len(hops); l++ {
				buf = appendLowerHop(append(buf, ','), hops[start+l-1])
				if i, ok := idx[string(buf)]; ok {
					counts[i].count++
					continue
				}
				idx[string(buf)] = len(counts)
				counts = append(counts, rawSubpathCount{key: string(buf), count: 1})
			}
		}
	}
	return counts
}

// subpathOccurrences is how often key, a lower-cased comma-joined subpath,
// occurs in hops as a run of 2 to subpathMaxHops hops (each run compared
// lower-cased): the count countRawSubpaths gives key for this path.
func subpathOccurrences(hops []string, key string) int {
	n := 0
	for start := 0; start+2 <= len(hops); start++ {
		pos, ok := matchLowerHop(key, 0, hops[start])
		for l := 2; ok && l <= subpathMaxHops && start+l <= len(hops); l++ {
			if pos >= len(key) || key[pos] != ',' {
				break
			}
			if pos, ok = matchLowerHop(key, pos+1, hops[start+l-1]); ok && pos == len(key) {
				n++
				break
			}
		}
	}
	return n
}

// matchLowerHop reports whether key continues at pos with
// strings.ToLower(hop), and where that ends. It compares in place for an
// ASCII hop (the hex prefixes every path holds).
func matchLowerHop(key string, pos int, hop string) (int, bool) {
	for i := 0; i < len(hop); i++ {
		c := hop[i]
		if c >= utf8.RuneSelf {
			lower := strings.ToLower(hop)
			return pos + len(lower), strings.HasPrefix(key[pos:], lower)
		}
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if pos+i >= len(key) || key[pos+i] != c {
			return pos, false
		}
	}
	return pos + len(hop), true
}

// appendLowerHop appends strings.ToLower(hop) to buf, without allocating for
// an ASCII hop (the hex prefixes every path holds).
func appendLowerHop(buf []byte, hop string) []byte {
	for i := 0; i < len(hop); i++ {
		if hop[i] >= utf8.RuneSelf {
			return append(buf, strings.ToLower(hop)...)
		}
	}
	for i := 0; i < len(hop); i++ {
		c := hop[i]
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		buf = append(buf, c)
	}
	return buf
}

// subpathHopResolver resolves a hop to the name of the node it stands for, or
// to the hop itself when it matches no node, once per hop per request.
func subpathHopResolver(pm *prefixMap, contextPubkeys []string, graph *NeighborGraph) func(string) string {
	hopCache := make(map[string]*nodeInfo)
	return func(hop string) string {
		if cached, ok := hopCache[hop]; ok {
			if cached != nil {
				return cached.Name
			}
			return hop
		}
		r, _, _ := pm.resolveWithContext(hop, contextPubkeys, graph)
		hopCache[hop] = r
		if r != nil {
			return r.Name
		}
		return hop
	}
}

// subpathAccum holds a running count for a single named subpath.
type subpathAccum struct {
	count int
	raw   string // smallest raw-hop key merged into this named subpath (rawHops in the API response)
}

// add merges n occurrences of raw into the accumulator. Several raw keys can
// resolve to the same display name (two nodes sharing a name), so the one
// reported as rawHops is the lexicographically smallest: deterministic across
// map iteration orders, which the visibility filter (#410) relies on.
func (a *subpathAccum) add(raw string, n int) {
	if a.count == 0 || raw < a.raw {
		a.raw = raw
	}
	a.count += n
}

func (s *PacketStore) computeAnalyticsSubpaths(region string, minLen, maxLen, limit int) map[string]interface{} {
	// Region filtering needs each transmission's observers, so a region
	// query is counted per transmission like a windowed one.
	if region != "" {
		return s.computeAnalyticsSubpathsWindowed(region, minLen, maxLen, limit, TimeWindow{})
	}
	perGroup, totalPaths := s.countSubpathGroups([]subpathGroup{{minLen, maxLen, limit}})
	return s.rankSubpaths(perGroup[0], totalPaths, limit)
}

// subpathEntry is one named subpath of a ranking.
type subpathEntry struct {
	path  string
	count int
	raw   string
}

// subpathRanksBefore is the Route Patterns order: the most frequent first and
// #256 ties broken on the path, so the order and the limit cut are stable.
func subpathRanksBefore(a, b subpathEntry) bool {
	if a.count != b.count {
		return a.count > b.count
	}
	return a.path < b.path
}

// subpathTopN is a heap of the best entries seen so far, the worst on top.
type subpathTopN []subpathEntry

func (h subpathTopN) Len() int           { return len(h) }
func (h subpathTopN) Less(i, j int) bool { return subpathRanksBefore(h[j], h[i]) }
func (h subpathTopN) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *subpathTopN) Push(x any)        { *h = append(*h, x.(subpathEntry)) }
func (h *subpathTopN) Pop() any {
	old := *h
	e := old[len(old)-1]
	*h = old[:len(old)-1]
	return e
}

// rankSubpaths keeps the `limit` highest-ranked accumulated subpaths and
// builds the API response map. Paths are distinct map keys, so the order is
// total and the bounded heap keeps exactly the entries a full sort cut at
// limit would, without sorting every distinct subpath (#413).
func (s *PacketStore) rankSubpaths(counts map[string]*subpathAccum, totalPaths, limit int) map[string]interface{} {
	limit = max(limit, 0)
	top := make(subpathTopN, 0, min(limit, len(counts)))
	for path, data := range counts {
		e := subpathEntry{path, data.count, data.raw}
		if len(top) < limit {
			heap.Push(&top, e)
		} else if limit > 0 && subpathRanksBefore(e, top[0]) {
			top[0] = e
			heap.Fix(&top, 0)
		}
	}
	ranked := []subpathEntry(top)
	sort.Slice(ranked, func(i, j int) bool { return subpathRanksBefore(ranked[i], ranked[j]) })

	subpaths := make([]map[string]interface{}, 0, len(ranked))
	for _, e := range ranked {
		subpaths = append(subpaths, map[string]interface{}{
			"path":    e.path,
			"rawHops": strings.Split(e.raw, ","),
			"count":   e.count,
			"hops":    len(strings.Split(e.path, " → ")),
			"pct":     subpathPct(e.count, totalPaths),
		})
	}

	return map[string]interface{}{
		"subpaths":   subpaths,
		"totalPaths": totalPaths,
	}
}

// subpathPct is a subpath's share of all paths in percent, to one decimal.
func subpathPct(count, totalPaths int) float64 {
	if totalPaths <= 0 {
		return 0
	}
	return math.Round(float64(count)/float64(totalPaths)*1000) / 10
}

// --- Subpath Detail ---

// GetSubpathDetail reports a subpath's resolved hops, its traffic, the parent
// paths it was seen in and its observers, with nothing hidden.
func (s *PacketStore) GetSubpathDetail(rawHops []string) SubpathDetailResponse {
	return s.SubpathDetail(rawHops).response(nil)
}

// subpathDetailParts is what a subpath detail is built from, gathered in one
// pass under the store lock. Identities stay raw (resolved nodes, observer
// ids) so a visibility policy (#410) can be applied after the lock is
// released, with one lookup for exactly the identities the detail can show.
// pm, graph and hopContext are what the requested hops were resolved with,
// kept so a requested hop can be resolved again over its visible candidates
// only. Both pm and graph are immutable snapshots once published, so they
// may be used after the lock is released.
type subpathDetailParts struct {
	rawHops             []string
	nodes               []*nodeInfo // resolved node per requested hop, nil when unresolved
	pm                  *prefixMap
	graph               *NeighborGraph
	hopContext          []string
	matchCount          int
	firstSeen, lastSeen string
	hourBuckets         []int
	snrSum, rssiSum     float64
	snrCount, rssiCount int
	parents             []subpathDetailParent
	observers           []subpathDetailObserver
}

// subpathDetailParent is one parent path: each hop as seen on the air and
// the node it resolved to.
type subpathDetailParent struct {
	hops  []subpathDetailHop
	count int
}

// subpathDetailHop is a parent-path hop; pubkey and name are empty when the
// hop resolved to no node.
type subpathDetailHop struct{ raw, pubkey, name string }

type subpathDetailObserver struct {
	id, name string
	count    int
}

// subpathMatch is what a subpath detail reads of one matched transmission,
// copied under s.mu so the detail is built after the lock is released.
type subpathMatch struct {
	firstSeen                string
	snr, rssi                float64
	hasSNR, hasRSSI          bool
	observerID, observerName string
	hops                     []string // shared with the transmission, see subpathPath
	hopContext               []string
}

// subpathTxHops is a transmission and its hop list, copied under s.mu for
// SubpathDetail to match outside it: tx is only read under s.mu, hops is
// shared with tx (see subpathPath).
type subpathTxHops struct {
	tx   *StoreTx
	hops []string
}

// SubpathDetail gathers the parts of a subpath detail.
func (s *PacketStore) SubpathDetail(rawHops []string) *subpathDetailParts {
	_, pm := s.getCachedNodesAndPM()

	// The subpath key as Route Patterns counts it (lowercase, comma-joined)
	spKey := strings.ToLower(strings.Join(rawHops, ","))

	// Under the lock only the hop lists are copied. Finding the
	// transmissions that hold the subpath, once per occurrence as Route
	// Patterns counts them, runs after it is released, so a writer waits for
	// a pointer copy per packet rather than a comparison of every path (#413,
	// PR #529 review F2).
	s.mu.RLock()
	n := len(s.packets)
	s.mu.RUnlock()
	all := make([]subpathTxHops, 0, n) // allocated outside the lock
	s.mu.RLock()
	for _, tx := range s.packets {
		if hops := txGetParsedPath(tx); len(hops) >= 2 {
			all = append(all, subpathTxHops{tx: tx, hops: hops})
		}
	}
	s.mu.RUnlock()

	s.subpathHookAt("match")
	var hits []subpathTxHops
	for _, c := range all {
		for n := subpathOccurrences(c.hops, spKey); n > 0; n-- {
			hits = append(hits, c)
		}
	}
	all = nil

	// Under the lock again, O(matches): copy what the detail reads of the
	// matched transmissions. Which transmissions matched, and on which path,
	// is as of the first copy.
	s.mu.RLock()
	matchedTxs := make([]*StoreTx, len(hits))
	for i, c := range hits {
		matchedTxs[i] = c.tx
	}
	// Hop-disambiguation context: union over the matched txs that produced
	// this subpath. This is the right scope — those are the packets that
	// witnessed the requested hop sequence. See #1197.
	contextPubkeys := buildAggregateHopContextPubkeys(matchedTxs, pm)
	matched := make([]subpathMatch, len(hits))
	for i, c := range hits {
		tx, m := c.tx, &matched[i]
		m.firstSeen, m.observerID, m.observerName = tx.FirstSeen, tx.ObserverID, tx.ObserverName
		if tx.SNR != nil {
			m.snr, m.hasSNR = *tx.SNR, true
		}
		if tx.RSSI != nil {
			m.rssi, m.hasRSSI = *tx.RSSI, true
		}
		m.hops = c.hops
		// Per-tx context so the resolver picks the right candidate when
		// prefixes are ambiguous (#1197); a tx's occurrences are adjacent
		// and share it.
		if i > 0 && hits[i-1].tx == tx {
			m.hopContext = matched[i-1].hopContext
		} else {
			m.hopContext = buildHopContextPubkeys(tx, pm)
		}
	}
	s.mu.RUnlock()

	// Hoist atomic graph.Load() once for the whole request (PR #1208
	// carmack #1) — used by the rawHops loop AND the matched-tx loop below.
	graph := s.graph.Load()

	p := &subpathDetailParts{
		rawHops:     rawHops,
		nodes:       make([]*nodeInfo, len(rawHops)),
		pm:          pm,
		graph:       graph,
		hopContext:  contextPubkeys,
		matchCount:  len(matched),
		hourBuckets: make([]int, 24),
	}
	// Resolve the requested hops (copies: the parts outlive the request)
	for i, hop := range rawHops {
		if r, _, _ := pm.resolveWithContext(hop, contextPubkeys, graph); r != nil {
			n := *r
			p.nodes[i] = &n
		}
	}

	parents := map[string]*subpathDetailParent{}
	observers := map[[2]string]int{} // keyed by observer id and name
	for _, m := range matched {
		ts := m.firstSeen
		if ts != "" {
			if p.firstSeen == "" || ts < p.firstSeen {
				p.firstSeen = ts
			}
			if p.lastSeen == "" || ts > p.lastSeen {
				p.lastSeen = ts
			}
			t, err := time.Parse(time.RFC3339, ts)
			if err != nil {
				t, err = time.Parse("2006-01-02 15:04:05", ts)
			}
			if err == nil {
				p.hourBuckets[t.Hour()]++
			}
		}
		if m.hasSNR {
			p.snrSum += m.snr
			p.snrCount++
		}
		if m.hasRSSI {
			p.rssiSum += m.rssi
			p.rssiCount++
		}
		if m.observerName != "" {
			observers[[2]string{m.observerID, m.observerName}]++
		}

		// Full parent path (resolved), with the tx's own hop context.
		pathHops := make([]subpathDetailHop, len(m.hops))
		key := make([]string, 0, 2*len(m.hops))
		for i, h := range m.hops {
			pathHops[i].raw = h
			if r, _, _ := pm.resolveWithContext(h, m.hopContext, graph); r != nil {
				pathHops[i].pubkey, pathHops[i].name = r.PublicKey, r.Name
			}
			key = append(key, h, pathHops[i].pubkey)
		}
		k := strings.Join(key, "\x00")
		if pp := parents[k]; pp != nil {
			pp.count++
		} else {
			parents[k] = &subpathDetailParent{hops: pathHops, count: 1}
		}
	}
	p.parents = make([]subpathDetailParent, 0, len(parents))
	for _, pp := range parents {
		p.parents = append(p.parents, *pp)
	}
	p.observers = make([]subpathDetailObserver, 0, len(observers))
	for o, count := range observers {
		p.observers = append(p.observers, subpathDetailObserver{id: o[0], name: o[1], count: count})
	}
	return p
}

// pubkeys lists every identity the detail can show: every candidate of a
// requested hop (so a hidden one can be left out of the choice), the parent
// paths' nodes and the observers (lower-case, unique).
func (p *subpathDetailParts) pubkeys() []string {
	seen := map[string]bool{}
	var out []string
	add := func(pk string) {
		if pk = strings.ToLower(pk); pk != "" && !seen[pk] {
			seen[pk] = true
			out = append(out, pk)
		}
	}
	for i, n := range p.nodes {
		if n != nil {
			add(n.PublicKey)
		}
		if p.pm != nil {
			for _, c := range p.pm.m[strings.ToLower(p.rawHops[i])] {
				add(c.PublicKey)
			}
		}
	}
	for _, pp := range p.parents {
		for _, h := range pp.hops {
			add(h.pubkey)
		}
	}
	for _, o := range p.observers {
		add(o.id)
	}
	return out
}

// requestedNode is the node requested hop i stands for under vis: the
// store's pick when no candidate of the hop is hidden, otherwise the
// resolver's pick among the visible candidates only, as if the hidden ones
// did not exist (nil when none is left).
func (p *subpathDetailParts) requestedNode(i int, vis *subpathVisibility) *nodeInfo {
	if vis == nil || p.pm == nil {
		return p.nodes[i]
	}
	var hidden map[string]bool
	for _, c := range p.pm.m[strings.ToLower(p.rawHops[i])] {
		if vis.hides(c.PublicKey, c.Name) {
			if hidden == nil {
				hidden = map[string]bool{}
			}
			hidden[strings.ToLower(c.PublicKey)] = true
		}
	}
	if hidden == nil {
		return p.nodes[i]
	}
	r, _, _ := p.pm.without(hidden).resolveWithContext(p.rawHops[i], p.hopContext, p.graph)
	return r
}

// response builds the detail. Under a visibility policy (#410) a hop that
// stands for a hidden identity is shown exactly like a hop that matches no
// node: a requested hop is resolved over its visible candidates (raw hop as
// its name, no key, no position when none is left), and a parent-path hop
// through a hidden node is shown as its raw hop. Hidden observers are left
// out. totalMatches, signal and the hour distribution keep describing every
// matched transmission. A nil policy hides nothing.
func (p *subpathDetailParts) response(vis *subpathVisibility) SubpathDetailResponse {
	nodes := make([]SubpathNode, len(p.rawHops))
	for i, hop := range p.rawHops {
		nodes[i] = SubpathNode{Hop: hop, Name: hop}
		if r := p.requestedNode(i, vis); r != nil {
			nodes[i].Name = r.Name
			nodes[i].Pubkey = r.PublicKey
			if r.HasGPS {
				nodes[i].Lat = r.Lat
				nodes[i].Lon = r.Lon
			}
		}
	}

	parentPaths := map[string]int{}
	for _, pp := range p.parents {
		names := make([]string, len(pp.hops))
		for i, h := range pp.hops {
			names[i] = h.raw
			if h.pubkey != "" && !vis.hides(h.pubkey, h.name) {
				names[i] = h.name
			}
		}
		parentPaths[strings.Join(names, " → ")] += pp.count
	}
	observers := map[string]int{}
	for _, o := range p.observers {
		if !vis.hides(o.id, o.name) {
			observers[o.name] += o.count
		}
	}

	var avgSnr, avgRssi interface{}
	if p.snrCount > 0 {
		avgSnr = p.snrSum / float64(p.snrCount)
	}
	if p.rssiCount > 0 {
		avgRssi = p.rssiSum / float64(p.rssiCount)
	}

	topParents := make([]ParentPath, 0, len(parentPaths))
	for path, count := range parentPaths {
		topParents = append(topParents, ParentPath{Path: path, Count: count})
	}
	// #273: parentPaths iteration order is random; ties break on the path so
	// the order and the top-15 cut are stable (sibling of rankSubpaths/#256).
	sort.Slice(topParents, func(i, j int) bool {
		if topParents[i].Count != topParents[j].Count {
			return topParents[i].Count > topParents[j].Count
		}
		return topParents[i].Path < topParents[j].Path
	})
	if len(topParents) > 15 {
		topParents = topParents[:15]
	}

	topObs := make([]SubpathObserver, 0, len(observers))
	for name, count := range observers {
		topObs = append(topObs, SubpathObserver{Name: name, Count: count})
	}
	// #273: observers iteration order is random; ties break on the name so
	// the order and the top-10 cut are stable.
	sort.Slice(topObs, func(i, j int) bool {
		if topObs[i].Count != topObs[j].Count {
			return topObs[i].Count > topObs[j].Count
		}
		return topObs[i].Name < topObs[j].Name
	})
	if len(topObs) > 10 {
		topObs = topObs[:10]
	}

	return SubpathDetailResponse{
		Hops:             p.rawHops,
		Nodes:            nodes,
		TotalMatches:     p.matchCount,
		FirstSeen:        p.firstSeen,
		LastSeen:         p.lastSeen,
		Signal:           SubpathSignal{AvgSnr: avgSnr, AvgRssi: avgRssi, Samples: p.snrCount},
		HourDistribution: p.hourBuckets,
		ParentPaths:      topParents,
		Observers:        topObs,
	}
}

// BackgroundLoadError returns the human-readable reason captured the last
// time backgroundLoadFailed flipped true. Empty string when no error has
// been recorded (either load is still running, succeeded, or has not run).
// See #1690 for the failure modes this surfaces.
func (s *PacketStore) BackgroundLoadError() string {
	s.bgErrMu.RLock()
	defer s.bgErrMu.RUnlock()
	return s.backgroundLoadErr
}

// LoadCoverageRatio returns the most recent totalLoaded / totalInDB ratio
// computed by loadBackgroundChunks. 0.0 until the background loader has
// run at least once. See #1690.
func (s *PacketStore) LoadCoverageRatio() float64 {
	s.bgErrMu.RLock()
	defer s.bgErrMu.RUnlock()
	return s.loadCoverageRatio
}

// HopCandidates returns, per lower-cased hop prefix, the nodes that prefix can
// stand for (the resolver's candidate set). Values are copies.
func (s *PacketStore) HopCandidates(prefixes []string) map[string][]nodeInfo {
	_, pm := s.getCachedNodesAndPM()
	out := make(map[string][]nodeInfo, len(prefixes))
	for _, p := range prefixes {
		if cs := pm.m[strings.ToLower(p)]; len(cs) > 0 {
			out[strings.ToLower(p)] = append([]nodeInfo(nil), cs...)
		}
	}
	return out
}
