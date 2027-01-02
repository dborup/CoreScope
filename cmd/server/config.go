package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/configkey"
	"github.com/meshcore-analyzer/dbconfig"
	"github.com/meshcore-analyzer/gateway"
	"github.com/meshcore-analyzer/geofilter"
	regionutil "github.com/meshcore-analyzer/regions"
)

// AreaEntry defines a geographic area by polygon or bounding box.
type AreaEntry struct {
	Label   string       `json:"label"`
	Polygon [][2]float64 `json:"polygon,omitempty"`
	LatMin  *float64     `json:"latMin,omitempty"`
	LatMax  *float64     `json:"latMax,omitempty"`
	LonMin  *float64     `json:"lonMin,omitempty"`
	LonMax  *float64     `json:"lonMax,omitempty"`

	// RegionScopes links this area to one or more hashRegions channel
	// scopes (e.g. "dk-aarhus"; a broad umbrella area can have several,
	// e.g. Europa linking both "eu" and "europe"), stored without the
	// leading "#" — callers should run each through regions.Normalize
	// before comparing against a scope_name. Left empty when no confident
	// area<->scope mapping exists.
	RegionScopes []string `json:"regionScopes,omitempty"`
}

// AreaForPoint returns the label of the most specific configured area that
// contains (lat, lon), preferring the smallest matching area when several
// nested areas overlap (e.g. a point inside both "Odense by" and "Fyn").
// When two or more matching areas have the EXACT same bounding-box span
// (areaSpan), the tie is broken by the lowest area config key in ordinal
// string order -- see areaMatchForPoint's doc comment for why this is
// necessary at all (Go map iteration order is not just unstable across
// runs, it's re-randomized on every `range`, so an unbroken tie could flip
// between two consecutive requests in the same process).
// Returns ok=false for (0,0)/no-fix points or when no area matches.
func AreaForPoint(lat, lon float64, areas map[string]AreaEntry) (label string, ok bool) {
	_, label, ok = areaMatchForPoint(lat, lon, areas)
	return label, ok
}

// AreaKeyForPoint is AreaForPoint but returns the area's config key (e.g.
// "ODE") instead of its display label — for callers that need to look up
// other fields on the matched AreaEntry (e.g. RegionScopes), not just show
// the name.
func AreaKeyForPoint(lat, lon float64, areas map[string]AreaEntry) (key string, ok bool) {
	key, _, ok = areaMatchForPoint(lat, lon, areas)
	return key, ok
}

// AreaKeysForPoint returns every configured area's key whose geometry
// contains (lat, lon) — unlike AreaForPoint/AreaKeyForPoint (single
// most-specific match, for per-node badges), this returns ALL of them, so
// a point inside both "Aarhus by" and the broader "Jylland"/"Danmark
// (alle)" counts toward all three. For aggregate reporting
// (computeScopeAdoptionByArea) where a country-level area should roll up
// its sub-areas' totals rather than only catching leftovers no smaller
// area claimed. Returns nil for (0,0)/no-fix points.
func AreaKeysForPoint(lat, lon float64, areas map[string]AreaEntry) []string {
	if lat == 0 && lon == 0 {
		return nil
	}
	var keys []string
	for k, a := range areas {
		gf := &geofilter.Config{Polygon: a.Polygon, LatMin: a.LatMin, LatMax: a.LatMax, LonMin: a.LonMin, LonMax: a.LonMax}
		if geofilter.PassesFilter(lat, lon, gf) {
			keys = append(keys, k)
		}
	}
	return keys
}

// areaMatchForPoint picks the smallest-bounding-box-span configured area
// containing (lat, lon), out of a Go map -- whose range order is randomized
// on every iteration (not just across process restarts). Without an
// explicit tie-breaker, two areas sharing the exact same span could win
// unpredictably from one call to the next: `span < bestSpan` alone never
// replaces an already-chosen equal-span winner, so whichever one happened
// to be visited first took it, and "first" isn't a stable property of a Go
// map. Ties are broken deterministically by the lowest area config key
// (ordinal string comparison, e.g. "AAA" beats "ZZZ") -- documented here
// once since AreaForPoint's and AreaKeyForPoint's callers all funnel
// through this one function.
func areaMatchForPoint(lat, lon float64, areas map[string]AreaEntry) (key, label string, ok bool) {
	if lat == 0 && lon == 0 {
		return "", "", false
	}
	bestSpan := math.MaxFloat64
	for k, a := range areas {
		gf := &geofilter.Config{Polygon: a.Polygon, LatMin: a.LatMin, LatMax: a.LatMax, LonMin: a.LonMin, LonMax: a.LonMax}
		if !geofilter.PassesFilter(lat, lon, gf) {
			continue
		}
		span := areaSpan(a)
		if span < bestSpan || (span == bestSpan && k < key) {
			bestSpan = span
			key = k
			label = a.Label
			ok = true
		}
	}
	return key, label, ok
}

// areaSpan approximates an area's size as its bounding-box extent in
// degrees², used only to rank overlapping areas from most to least specific.
func areaSpan(a AreaEntry) float64 {
	var latMin, latMax, lonMin, lonMax float64
	switch {
	case len(a.Polygon) > 0:
		latMin, latMax = a.Polygon[0][0], a.Polygon[0][0]
		lonMin, lonMax = a.Polygon[0][1], a.Polygon[0][1]
		for _, p := range a.Polygon {
			latMin, latMax = math.Min(latMin, p[0]), math.Max(latMax, p[0])
			lonMin, lonMax = math.Min(lonMin, p[1]), math.Max(lonMax, p[1])
		}
	case a.LatMin != nil && a.LatMax != nil && a.LonMin != nil && a.LonMax != nil:
		latMin, latMax, lonMin, lonMax = *a.LatMin, *a.LatMax, *a.LonMin, *a.LonMax
	default:
		return math.MaxFloat64
	}
	return (latMax - latMin) * (lonMax - lonMin)
}

// ListLimitsConfig defines maximum row limits for list endpoints to prevent DoS.
type ListLimitsConfig struct {
	PacketsMax         int `json:"packetsMax"`
	NodesMax           int `json:"nodesMax"`
	AnalyticsMax       int `json:"analyticsMax"`
	ChannelMessagesMax int `json:"channelMessagesMax"`
	BulkHealthMax      int `json:"bulkHealthMax"`
	// ExpandedObservationsMax is the ceiling for maxObservations on an
	// expanded /api/packets answer (#1502).
	ExpandedObservationsMax int `json:"expandedObservationsMax"`
}

// Config mirrors the Node.js config.json structure (read-only fields).
type Config struct {
	WireEnabled bool `json:"-"` // exact-case wire.enabled, default off

	Port       int               `json:"port"`
	APIKey     string            `json:"apiKey"`
	DBPath     string            `json:"dbPath"`
	ListLimits *ListLimitsConfig `json:"listLimits"`

	// EstimatedPositions is an operator-side startup policy. Missing means
	// enabled for compatibility; changes require a server restart.
	EstimatedPositions *EstimatedPositionsConfig `json:"estimatedPositions,omitempty"`

	// Dagi switches the #740 DAGI filters (kommune, landsdel, region,
	// postnummer) and their endpoints. Missing means on: the asset is
	// embedded. Read from the canonical key dagi.enabled only.
	Dagi *DagiConfig `json:"dagi,omitempty"`

	// NodeBadges switches the #1780 repeater badges (GET
	// /api/analytics/node-badges). Missing means on; they also need DAGI.
	NodeBadges *NodeBadgesConfig `json:"nodeBadges,omitempty"`

	// ChannelPictures switches the #1986 channel pictures: GRP_DATA pictures
	// listed in Channels, drawn on the reader's press. Missing means on.
	ChannelPictures *ChannelPicturesConfig `json:"channelPictures,omitempty"`

	// ScopeCheck configures the #1035 scope check; publicList switches the
	// Scope Audit Location list (GET /api/scope-check) to API-key only.
	ScopeCheck *ScopeCheckConfig `json:"scopeCheck,omitempty"`

	// ChannelProposals configures publicly suggested hashtag channels
	// (internal/channelregistry). Submissions open only when enabled AND a
	// strong apiKey is set; the same block is read by the ingestor.
	ChannelProposals *channelregistry.Config `json:"channelProposals,omitempty"`

	// AntennaClaims configures owner antenna-height claims (#789 M2a,
	// internal/channelregistry/antennaclaim). Public claims open only when
	// enabled AND a strong apiKey is set; the ingestor reads the same block.
	AntennaClaims *antennaclaim.Config `json:"antennaClaims,omitempty"`

	// Accounts configures owner accounts signed in with a companion (#1018
	// M1, internal/channelregistry/account). Sign-in opens only when
	// enabled AND a strong apiKey is set; the ingestor reads the same block
	// and creates the session key file.
	Accounts *account.Config `json:"accounts,omitempty"`

	// Gateway configures the downlink that sends a signed-in account's
	// packet through an opted-in observer (docs/specs/gateway-downlink.md).
	// Off unless gateway.enabled and sign-in is open; the ingestor reads the
	// same block.
	Gateway *gateway.Config `json:"gateway,omitempty"`

	// HashRegions mirrors the ingestor's region-scope config (same
	// config.json key). The server never derives HMAC keys from it — it
	// only needs the configured *names* to report which regions have
	// never matched any observed transmission (region-utilization
	// analytics, /api/scope-stats "unusedRegions").
	//
	// This is the INLINE half of the configured set. Read
	// EffectiveHashRegions() instead, which adds HashRegionsPath.
	HashRegions []string `json:"hashRegions,omitempty"`

	// HashRegionsPath optionally points at a JSON array of region-scope
	// names merged with the inline HashRegions list (#360). Same key, same
	// env override (HASH_REGIONS_PATH) and same relative-path rule as the
	// ingestor, which reads it through the same loader
	// (internal/regions.Load) — the two processes must never disagree
	// about which scopes are configured, or the server would report a
	// file-configured scope as "unknown" while the ingestor matches it.
	// This is a file READ; the server stays read-only.
	HashRegionsPath string `json:"hashRegionsPath,omitempty"`

	// hashRegionsFile caches the raw entries read from HashRegionsPath at
	// config load. The server never reloads its config, so one read at
	// startup is the whole story here (the ingestor's SIGHUP path is what
	// re-reads the file). Kept raw rather than merged so
	// EffectiveHashRegions stays correct for tests that assign
	// HashRegions directly after load.
	hashRegionsFile []string

	// NodeBlacklist is a list of public keys to exclude from all API responses.
	// Blacklisted nodes are hidden from node lists, search, detail, map, and stats.
	// Use this to filter out trolls, nodes with offensive names, or nodes
	// reporting deliberately false data (e.g. wrong GPS position) that the
	// operator refuses to fix.
	NodeBlacklist []string `json:"nodeBlacklist"`

	// HiddenNamePrefixes is a list of name prefixes that mark a node as
	// hidden from API responses (issue #1181). The default `["🚫"]` mirrors
	// a convention used by other MeshCore map dashboards: operators who
	// rename their node with the prefix get hidden from the map without
	// waiting for normal retention to clear stale data. DB rows are
	// preserved — the filter is applied at the API layer only, so the
	// underlying observation history remains intact.
	HiddenNamePrefixes []string `json:"hiddenNamePrefixes"`

	// hiddenPrefixesPtr holds the active prefix slice as an atomic pointer.
	// Read path (IsNameHidden) is a single atomic load — no mutex, no
	// sync.Once. Writers always replace the whole slice; readers see either
	// the old or the new slice as a single value, never a partial state.
	// Mirrors blacklistSetPtr.
	hiddenPrefixesPtr atomic.Pointer[[]string]

	// hiddenPrefixesGen is a monotonic counter bumped every time the
	// hidden-prefix list mutates via SetHiddenNamePrefixes. Cache wiring
	// is left for follow-up; the counter is the prerequisite primitive
	// callers will key on (mirrors blacklistGen / #1629).
	hiddenPrefixesGen atomic.Uint64

	// blacklistSetPtr holds the active lookup set as an atomic pointer.
	// Read path is a single atomic load — no mutex, no sync.Once. Writers
	// always replace the whole map; readers see either the old or the new
	// map as a single value, never a partially-built one.
	blacklistSetPtr atomic.Pointer[map[string]bool]

	// blacklistGen is a monotonic generation counter bumped every time the
	// blacklist mutates via SetNodeBlacklist. Callers that cache responses
	// keyed by pubkey (e.g. /api/nodes/{pubkey}/reach, #1629) include this
	// generation in their cache key so any blacklist change naturally
	// invalidates prior entries on the next request.
	blacklistGen atomic.Uint64

	Branding   map[string]interface{} `json:"branding"`
	Theme      map[string]interface{} `json:"theme"`
	ThemeDark  map[string]interface{} `json:"themeDark"`
	NodeColors map[string]interface{} `json:"nodeColors"`
	TypeColors map[string]interface{} `json:"typeColors"`
	Home       map[string]interface{} `json:"home"`

	// #1488 — marker stroke (outline) settings. Operators dial color, width
	// and opacity to soften the default white outline when hundreds of
	// nodes feel overwhelming. Frontend reads these as CSS vars; see
	// public/customize-v2.js applyCSS markerStroke block.
	MarkerStroke map[string]interface{} `json:"markerStroke,omitempty"`

	MapDefaults struct {
		Center []float64 `json:"center"`
		Zoom   int       `json:"zoom"`
	} `json:"mapDefaults"`

	Regions map[string]string `json:"regions"`

	// RegionGroups are operator-named quick picks over the observer-region
	// codes the region filter offers (#416). Optional: an absent or empty
	// list means the filter behaves exactly as it did before the feature
	// existed. Normalized once at load by normalizeRegionGroups (see the
	// caps and the drop/normalize rule there) and filtered per request
	// against the served region map by regionGroupsForRegions, so a group
	// never offers a code no observer reports.
	//
	// These are convenience labels over region codes, not verified
	// geographic boundaries: "Bay Area" means "the codes the operator
	// listed", nothing more.
	RegionGroups []RegionGroup `json:"regionGroups,omitempty"`

	// RegionPlacement selects the rule behind /api/nodes?region= (#488 M2).
	// Optional: absent keeps today's rule ("heard"). Read once at startup;
	// see RegionPlacementSettings for the defaults and bounds.
	RegionPlacement *RegionPlacementConfig `json:"regionPlacement,omitempty"`

	Roles            map[string]interface{} `json:"roles"`
	HealthThresholds *HealthThresholds      `json:"healthThresholds"`
	Map              map[string]interface{} `json:"map"`
	Tiles            map[string]interface{} `json:"tiles"` // deprecated
	SnrThresholds    map[string]interface{} `json:"snrThresholds"`
	DistThresholds   map[string]interface{} `json:"distThresholds"`
	MaxHopDist       *float64               `json:"maxHopDist"`
	Limits           map[string]interface{} `json:"limits"`
	PerfSlowMs       *int                   `json:"perfSlowMs"`
	WsReconnectMs    *int                   `json:"wsReconnectMs"`
	CacheInvalidMs   *int                   `json:"cacheInvalidateMs"`
	ExternalUrls     map[string]interface{} `json:"externalUrls"`

	// Share is the top-level share block (#811): link previews that need
	// no upstream call. Server-only, like map.dhm.
	Share ShareConfig `json:"share"`

	// Growth is decoded entry by entry so an invalid event cannot discard the site config.
	Growth GrowthConfig `json:"-"`

	// DHM is map.dhm, lifted out of Map by extractDHMConfig so the token
	// never rides along when Map is shipped to the browser (#680).
	DHM DHMConfig `json:"-"`

	// Datafordeler is map.datafordeler (#1065), lifted out of Map the
	// same way: the server-only Datafordeleren API key. Its key is copied
	// into DHM.DatafordelerAPIKey.
	Datafordeler DatafordelerConfig `json:"-"`

	// Heritage is map.heritage (#723), lifted out of Map the same way so
	// the browser receives only the fixed `heritage` client block.
	Heritage HeritageConfig `json:"-"`

	// Masts is map.masts (#724), lifted out of Map the same way; the
	// browser receives only the fixed `masts` client block.
	Masts MastsConfig `json:"-"`

	// Skraafoto is map.skraafoto (#737), lifted out of Map the same way;
	// the browser receives only the fixed `skraafoto` client block.
	Skraafoto SkraafotoConfig `json:"-"`

	// Coverage is map.coverage (#941), the predicted reach, lifted out of
	// Map the same way; the browser receives only the `coverage` block.
	Coverage CoverageConfig `json:"-"`

	// SilenceGroupsEnabled is silenceGroups.enabled (#1389 M1), the hidden
	// trial log of likely power cuts, read by its canonical key only. The
	// ingestor runs the trial; the server only serves the log to an admin.
	// Never part of any client or public answer.
	SilenceGroupsEnabled bool `json:"-"`

	// keys reads the loaded file by exact-case keys (#884); nil for a
	// Config that did not come from LoadConfig.
	keys *configkey.Doc

	// logSecrets are the server's secrets as the load finds them, for
	// logf (#1065); nil for a Config that did not come from LoadConfig.
	logSecrets []serverSecret

	// Radio holds the link-physics defaults of the terrain profile (#681).
	Radio *RadioConfig `json:"radio,omitempty"`

	LiveMap struct {
		PropagationBufferMs int `json:"propagationBufferMs"`
		MaxNodes            int `json:"maxNodes"`
	} `json:"liveMap"`

	CacheTTL map[string]interface{} `json:"cacheTTL"`

	Retention *RetentionConfig `json:"retention,omitempty"`

	DB *DBConfig `json:"db,omitempty"`

	PacketStore *PacketStoreConfig `json:"packetStore,omitempty"`

	// Runtime holds Go runtime tuning knobs (#1010).
	// Currently exposes runtime.maxMemoryMB which sets a soft memory limit
	// (GOMEMLIMIT) via runtime/debug.SetMemoryLimit at startup. The
	// GOMEMLIMIT environment variable, when set, takes precedence.
	Runtime   *RuntimeConfig   `json:"runtime,omitempty"`
	GeoFilter *GeoFilterConfig `json:"geo_filter,omitempty"`
	// GeoFilterExemptNodeList opts a deployment OUT of the long-standing
	// #730 behavior where configuring geo_filter also makes GET /api/nodes
	// (and therefore the live map) exclude out-of-polygon nodes by
	// default. Off by default — an existing config.json with geo_filter
	// already set (i.e. every deployment predating this field) keeps
	// getting exactly the filtering it always had; a deployment that wants
	// geo_filter purely for foreign_advert classification/analytics,
	// without also decluttering the node list/map, sets this to true.
	// Per-request ?geoFilter=0 / ?geoFilter=1 overrides either default for
	// that one call.
	GeoFilterExemptNodeList bool `json:"geoFilterExemptNodeList,omitempty"`

	Areas map[string]AreaEntry `json:"areas,omitempty"`

	// HomeArea names an entry in Areas whose geometry defines "home" for
	// the foreign/domestic classification (geo_filter above), instead of
	// maintaining a second, separately-drawn boundary that can drift out
	// of sync with the area map (see AreaForPoint/AreaKeysForPoint).
	// When set and the named area exists, it takes priority over any
	// standalone GeoFilter value — see (*Server).getGeoFilter. Leave
	// unset to keep using GeoFilter exactly as before.
	HomeArea string `json:"homeArea,omitempty"`

	Timestamps *TimestampConfig `json:"timestamps,omitempty"`

	// CORSAllowedOrigins is the list of origins permitted to make cross-origin
	// requests. When empty (default), no Access-Control-* headers are sent,
	// so browsers enforce same-origin policy. Set to ["*"] to allow all origins.
	CORSAllowedOrigins []string `json:"corsAllowedOrigins,omitempty"`

	// WebSocket carries the /ws transport limits from #1794. Omitted entirely
	// means: rate limit at its default, connection cap off, no deny list.
	WebSocket *WebSocketConfig `json:"webSocket,omitempty"`

	// AccessLog is the optional, privacy-preserving HTTP access log
	// (#1283, access_log.go). Off unless accessLog.enabled is exactly true.
	AccessLog *AccessLogConfig `json:"accessLog,omitempty"`

	DebugAffinity bool `json:"debugAffinity,omitempty"`

	// MapDarkTileProvider selects the default dark-mode basemap provider for
	// new visitors. Deprecated: use Map.Tiles.DarkDefault instead.
	MapDarkTileProvider string `json:"mapDarkTileProvider,omitempty"`

	// ObserverBlacklist is a list of observer public keys to exclude from API
	// responses (defense in depth — ingestor drops at ingest, server filters
	// any that slipped through from a prior unblocked window).
	ObserverBlacklist []string `json:"observerBlacklist,omitempty"`

	// obsBlacklistSetCached is the lazily-built set version of ObserverBlacklist.
	obsBlacklistSetCached map[string]bool
	obsBlacklistOnce      sync.Once

	// ObserverRoleRules label observers by their firmware or client_version
	// string (#1247, #1293),
	// e.g. [{"firmwarePrefix": "meshmaster-agent", "role": "exitnode"}].
	// They apply only to an observer that never reported a role itself.
	// Absent: the default rule (defaultObserverRoleRules); []: none.
	ObserverRoleRules []ObserverRoleRule `json:"observerRoleRules,omitempty"`

	observerRoleOnce       sync.Once
	observerRoleMatcherVal *observerRoleMatcher

	Compression *CompressionConfig `json:"compression,omitempty"`

	// ClientRxCoverage gates the opt-in mobile client-RX coverage feature
	// (corescope-rx companions publishing GPS-tagged receptions). Absent/nil
	// ⇒ off; see ClientRxCoverageEnabled.
	ClientRxCoverage *ClientRxCoverageConfig `json:"clientRxCoverage,omitempty"`

	// Moments configures the #881 live moments detector (moments.go).
	// Absent/nil ⇒ off; see MomentsConfig.
	Moments *MomentsConfig `json:"moments,omitempty"`

	// Kiosk is the #968 operator kiosk preset (kiosk_config.go), read by
	// canonical keys only in applyCanonicalKeys. nil ⇒ no preset.
	Kiosk *KioskConfig `json:"-"`

	// Seasonal is live.seasonal (seasonal_config.go); nil means the default.
	Seasonal *SeasonalClientConfig `json:"-"`

	// RecommendedAdverts is the #1076 nodes.recommendedAdverts block
	// (recommended_adverts_config.go), read by canonical keys at load. nil
	// when absent or off.
	RecommendedAdverts *RecommendedAdvertsConfig `json:"-"`

	// ObserverScore is the #1183 observerScore section
	// (observer_score_config.go), read by canonical keys at load. nil when
	// absent: the defaults apply.
	ObserverScore *ObserverScoreConfig `json:"-"`

	// ExitNodeHint is the #1282 exitNodeHint section (exit_node_hint.go),
	// read by canonical keys at startup only. nil when absent or not an
	// object: the defaults apply.
	ExitNodeHint *ExitNodeHintConfig `json:"-"`

	// #1335: resolved independently of exitNodeHint even though both
	// features read the same hourly ring.
	RepeaterRequestStats *RepeaterRequestStatsConfig `json:"-"`
	// PrefixAPI is prefixApi (#1808), read by readPrefixAPIConfig; nil:
	// the defaults (prefixAPIConfig).
	PrefixAPI *PrefixAPIConfig `json:"-"`
	// PacketsSQLFallback limits /api/packets' SQLite fallbacks (#1697).
	PacketsSQLFallback *PacketsSQLFallbackConfig `json:"-"`

	// #1645: the automaticSenders section (automatic_senders_config.go),
	// read by canonical keys at startup only. nil when absent or not an
	// object: the defaults apply (off).
	AutomaticSenders *AutomaticSendersConfig `json:"-"`

	// ClientRegions gates GET /api/nodes/{pubkey}/declared-regions (#126). The
	// same config.json entry gates the ingestor's write path; absent ⇒ off.
	ClientRegions *ClientRegionsConfig `json:"clientRegions,omitempty"`

	ResolvedPath  *ResolvedPathConfig  `json:"resolvedPath,omitempty"`
	NeighborGraph *NeighborGraphConfig `json:"neighborGraph,omitempty"`

	// Observers cache settings (#1481 P0-3 / #1483).
	ObserversCache *ObserversCacheConfig `json:"observersCache,omitempty"`

	// Analytics steady-state background recompute (issue #1240).
	Analytics *AnalyticsConfig `json:"analytics,omitempty"`

	// BatteryThresholds: voltage cutoffs for low/critical alerts (#663).
	BatteryThresholds *BatteryThresholdsConfig `json:"batteryThresholds,omitempty"`

	// DutyCycleWarnPct: rolling 1 h TX airtime share (percent) at which the
	// RF Health view and observer list warn. 0/missing => 10 (EU g3, #479).
	DutyCycleWarnPct float64 `json:"dutyCycleWarnPct,omitempty"`

	// Customizer controls operator-side knobs for the in-app customizer modal
	// (theme/branding/etc.). See CustomizerConfig and issue #1508.
	Customizer *CustomizerConfig `json:"customizer,omitempty"`

	// Privacy holds the operator-configured content for the opt-in
	// privacy-notice page (#/privacy). Nil or enabled=false keeps the
	// feature fully off: no nav link, and /api/config/client omits the
	// privacy field entirely. See PrivacyConfig.
	Privacy *PrivacyConfig `json:"privacy,omitempty"`

	// Known-channels catalogue integration (issue #1323).
	// URL of a JSON catalogue file (channels-by-country shape) fetched
	// periodically and exposed via /api/known-channels. Empty disables.
	KnownChannelsURL string `json:"knownChannelsUrl,omitempty"`
	// Refresh interval in milliseconds. 0/missing => default 24h.
	KnownChannelsRefreshMs int64 `json:"knownChannelsRefreshMs,omitempty"`

	// MeshguideChatsPath (#1326 M3) points at the operator's nightly copy
	// of meshguide.dk's /api/chats.json; its hand-made rows join
	// /api/known-channels. Empty (the default) is off. A relative path
	// resolves against the config file's directory (MeshguideChatsFile).
	MeshguideChatsPath string `json:"meshguideChatsPath,omitempty"`
	// meshguideChatsFile is MeshguideChatsPath resolved at load.
	meshguideChatsFile string
}

// CustomizerConfig holds operator-side knobs for the in-app customizer modal.
// DisabledTabs is a list of tab ids the operator wants to hide from end users
// (e.g. ["branding","geofilter","export"]). The frontend
// (public/customize-v2.js _renderTabs) reads this from /api/config/client and
// filters those tabs out before rendering. Issue #1508.
type CustomizerConfig struct {
	DisabledTabs []string `json:"disabledTabs"`
	// OneByteHopsDefault (#912 M2) is the 1-byte hop mode (show, mark or
	// hide) of a visitor who has not picked one; "" means the operator set
	// none, and the browser keeps its built-in (Show on Live, Mark
	// elsewhere). Only applyOneByteHopsDefault sets it, from the canonical
	// key: the struct decode skips it, so a value of the wrong type warns
	// instead of rejecting the whole file.
	OneByteHopsDefault string `json:"-"`
}

// PrivacyConfig is the entire privacy feature's configuration: one opt-in
// switch. The notice itself is a FIXED document in public/privacy.js, not
// operator text, so the published wording cannot drift from the notice that
// was signed off. Nothing configured here reaches the page as content --
// there is deliberately nothing to configure but whether to publish it.
type PrivacyConfig struct {
	// Enabled publishes the #/privacy page and the nav links pointing at
	// it. Default false: a deployment opts in explicitly.
	Enabled bool `json:"enabled"`
}

// weakAPIKeys is the blocklist of known default/example API keys that must be rejected.
var weakAPIKeys = map[string]bool{
	"your-secret-api-key-here": true,
	"change-me":                true,
	"example":                  true,
	"test":                     true,
	"password":                 true,
	"admin":                    true,
	"apikey":                   true,
	"api-key":                  true,
	"secret":                   true,
	"default":                  true,
}

// IsWeakAPIKey returns true if the key is in the blocklist or shorter than 16 characters.
func IsWeakAPIKey(key string) bool {
	if key == "" {
		return false // empty is handled separately (endpoints disabled)
	}
	if weakAPIKeys[strings.ToLower(key)] {
		return true
	}
	if len(key) < 16 {
		return true
	}
	return false
}

// CompressionConfig controls HTTP gzip and WebSocket permessage-deflate compression.
// Both are disabled by default — enable only when the upstream proxy does not already compress.
type CompressionConfig struct {
	GZip      bool `json:"gzip"`
	Websocket bool `json:"websocket"`

	// Level is the gzip compression level (1=BestSpeed … 9=BestCompression).
	// 0 / out-of-range means "use compress/gzip.DefaultCompression".
	Level int `json:"level,omitempty"`

	// ContentTypes overrides the default compressible-MIME allow-list. When
	// empty, a conservative default (application/json, text/html, text/css,
	// application/javascript, text/plain, image/svg+xml, application/xml)
	// is used. Already-compressed types (image/*, video/*, application/zip,
	// application/x-gzip, …) are always skipped.
	ContentTypes []string `json:"contentTypes,omitempty"`
}

// GZipEnabled returns true when HTTP gzip compression is explicitly enabled.
func (c *Config) GZipEnabled() bool {
	return c.Compression != nil && c.Compression.GZip
}

// ClientRxCoverageConfig gates the opt-in mobile client-RX coverage feature.
type ClientRxCoverageConfig struct {
	Enabled bool `json:"enabled"`
}

// ClientRxCoverageEnabled reports whether the opt-in mobile client-RX coverage
// feature is on. Nil config or absent/nil section ⇒ off (the safe default).
func (c *Config) ClientRxCoverageEnabled() bool {
	return c != nil && c.ClientRxCoverage != nil && c.ClientRxCoverage.Enabled
}

// RegionGroup is one named quick pick over observer-region codes (#416).
type RegionGroup struct {
	Name  string   `json:"name"`
	Codes []string `json:"codes"`
}

// Bounds on the `regionGroups` config (#416). The quick picks render as one
// wrapped row of buttons next to the region control, so the group count is
// what keeps that row readable on a 390 px screen rather than a scroll trap;
// 12 is roughly two rows there and well past what an operator curates by
// hand. regionGroupCodesMax covers a large metro cluster (a dozen observers
// per city) while keeping one pick's `region=` parameter short. The name cap
// is what fits a button without wrapping mid-word at that width.
const (
	regionGroupsMax     = 12
	regionGroupCodesMax = 24
	regionGroupNameMax  = 40
)

// normalizeRegionGroups returns the usable groups from the raw `regionGroups`
// config, in configured order, and reports every entry it drops through warn.
//
// A structural violation drops the whole entry: no name, a name longer than
// regionGroupNameMax runes, no codes, more than regionGroupCodesMax distinct
// codes, a name already used by an earlier kept group, or more than
// regionGroupsMax groups. Silently filtering by a subset of a too-long code
// list, or labelling a group with a truncated name, would mislabel the filter
// the operator asked for, so it is refused instead.
//
// Trimming and case-insensitive de-duplication are normalization, not
// violations: they are applied and never warned about. Codes are kept in
// their first configured spelling — the served spelling is decided per
// request by regionGroupsForRegions, because the region map includes observer
// codes that only exist in the database.
//
// An absent or empty list returns nothing and warns about nothing, so a
// deployment without the option is silent at startup as before.
func normalizeRegionGroups(in []RegionGroup, warn func(string, ...interface{})) []RegionGroup {
	if len(in) == 0 {
		return nil
	}
	out := make([]RegionGroup, 0, len(in))
	seenName := make(map[string]bool, len(in))
	overflow := 0
	for _, g := range in {
		name := strings.TrimSpace(g.Name)
		if name == "" {
			warn("[region-groups] dropping a group with no name")
			continue
		}
		if len([]rune(name)) > regionGroupNameMax {
			warn("[region-groups] dropping group %q: name is %d characters, the maximum is %d",
				name, len([]rune(name)), regionGroupNameMax)
			continue
		}
		codes := make([]string, 0, len(g.Codes))
		seenCode := make(map[string]bool, len(g.Codes))
		for _, c := range g.Codes {
			c = strings.TrimSpace(c)
			if c == "" {
				continue
			}
			key := strings.ToUpper(c)
			if seenCode[key] {
				continue
			}
			seenCode[key] = true
			codes = append(codes, c)
		}
		if len(codes) == 0 {
			warn("[region-groups] dropping group %q: it lists no region code", name)
			continue
		}
		if len(codes) > regionGroupCodesMax {
			warn("[region-groups] dropping group %q: %d region codes, the maximum is %d",
				name, len(codes), regionGroupCodesMax)
			continue
		}
		if seenName[strings.ToUpper(name)] {
			warn("[region-groups] dropping a repeated group name %q: the first one stands", name)
			continue
		}
		if len(out) >= regionGroupsMax {
			overflow++
			continue
		}
		seenName[strings.ToUpper(name)] = true
		out = append(out, RegionGroup{Name: name, Codes: codes})
	}
	if overflow > 0 {
		warn("[region-groups] dropping %d group(s) past the maximum of %d", overflow, regionGroupsMax)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// regionGroupsForRegions filters normalized groups down to what a client can
// actually select: the codes present in `regions` (the same effective map
// GET /api/config/regions serves, config entries plus every observer IATA in
// the database), matched case-insensitively and returned in that map's
// spelling so a quick pick's codes compare equal to the region control's own.
//
// Codes no observer reports are dropped, because the region list is partly
// dynamic — an operator may configure a group for an observer that is not up
// yet, and a code that matches nothing would be an unselectable pill. A group
// left with no code at all is omitted rather than rendered as a no-op.
//
// Always returns a non-nil slice, so the endpoint serves [] and not null.
func regionGroupsForRegions(groups []RegionGroup, regions map[string]string) []RegionGroup {
	out := make([]RegionGroup, 0, len(groups))
	if len(groups) == 0 || len(regions) == 0 {
		return out
	}
	byUpper := make(map[string]string, len(regions))
	for code := range regions {
		byUpper[strings.ToUpper(code)] = code
	}
	for _, g := range groups {
		codes := make([]string, 0, len(g.Codes))
		seen := make(map[string]bool, len(g.Codes))
		for _, c := range g.Codes {
			served, ok := byUpper[strings.ToUpper(strings.TrimSpace(c))]
			if !ok || seen[served] {
				continue
			}
			seen[served] = true
			codes = append(codes, served)
		}
		if len(codes) == 0 {
			continue
		}
		out = append(out, RegionGroup{Name: g.Name, Codes: codes})
	}
	return out
}

// ClientRegionsConfig gates the opt-in declared-region reports (#126).
type ClientRegionsConfig struct {
	Enabled bool `json:"enabled"`
}

// ClientRegionsEnabled reports whether the declared-regions endpoint is on.
// Nil config or absent section ⇒ off.
func (c *Config) ClientRegionsEnabled() bool {
	return c != nil && c.ClientRegions != nil && c.ClientRegions.Enabled
}

// WSCompressionEnabled returns true when WebSocket permessage-deflate is explicitly enabled.
func (c *Config) WSCompressionEnabled() bool {
	return c.Compression != nil && c.Compression.Websocket
}

// ResolvedPathConfig controls async backfill behavior.
type ResolvedPathConfig struct {
	BackfillHours int `json:"backfillHours"` // how far back (hours) to scan for NULL resolved_path (default 24)
}

// NeighborGraphConfig controls neighbor edge pruning.
type NeighborGraphConfig struct {
	MaxAgeDays int     `json:"maxAgeDays"` // edges older than this are pruned (default 5)
	MaxEdgeKm  float64 `json:"maxEdgeKm"`  // geo-implausibility threshold (km); 0 = default 500; negative disables (#1228)

	// CacheRecomputeIntervalSeconds: cadence for the background
	// recomputer that refreshes the cached default-shape neighbor-graph
	// responses (#1481 P0-1). The graph itself is rebuilt at most once per
	// neighborGraphTTL (5 min), so a shorter interval refreshes the cached
	// responses more often without adding graph-build CPU, while a longer one
	// makes the graph older: at most roughly one TTL plus one interval, since
	// a non-divisor interval rebuilds every ceil(TTL/interval) ticks (90 s
	// gives a 360 s rebuild period). Requests keep the published graph until
	// the next build finishes. 0/missing = default 300 (5 min).
	// #1483, #545.
	CacheRecomputeIntervalSeconds int `json:"cacheRecomputeIntervalSeconds,omitempty"`
}

// ObserversCacheConfig controls the /api/observers default-shape cache.
// #1481 P0-3 / #1483.
type ObserversCacheConfig struct {
	// TTLSeconds: how long the cached default-shape /api/observers
	// response is served before a singleflight-collapsed refill.
	// 0/missing = default 30. Lower = fresher data, more SQL pressure.
	TTLSeconds int `json:"ttlSeconds,omitempty"`
}

// PacketStoreConfig controls in-memory packet store limits.
type PacketStoreConfig struct {
	RetentionHours                float64 `json:"retentionHours"`                // max age of packets in hours (0 = unlimited)
	MaxMemoryMB                   int     `json:"maxMemoryMB"`                   // hard memory ceiling in MB (0 = unlimited)
	MaxResolvedPubkeyIndexEntries int     `json:"maxResolvedPubkeyIndexEntries"` // warning threshold for index size (0 = 5M default)
	HotStartupHours               float64 `json:"hotStartupHours"`               // load only this many hours synchronously; 0 = disabled
}

// GeoFilterConfig is an alias for the shared geofilter.Config type.
type GeoFilterConfig = geofilter.Config

// RuntimeConfig holds Go runtime tuning knobs (#1010).
type RuntimeConfig struct {
	// MaxMemoryMB sets the Go soft memory limit (GOMEMLIMIT) in MiB via
	// runtime/debug.SetMemoryLimit at startup. Takes precedence over the
	// implicit limit derived from packetStore.maxMemoryMB. The GOMEMLIMIT
	// environment variable, when set, takes precedence over this value.
	// 0/unset preserves default behavior.
	MaxMemoryMB int `json:"maxMemoryMB"`
}

type RetentionConfig struct {
	NodeDays     int `json:"nodeDays"`
	ObserverDays int `json:"observerDays"`
	PacketDays   int `json:"packetDays"`
	ChannelDays  int `json:"channelDays"`
	MetricsDays  int `json:"metricsDays"`
}

// DBConfig is the shared SQLite vacuum/maintenance config (#919, #921).
type DBConfig = dbconfig.DBConfig

// IncrementalVacuumPages returns the configured pages per vacuum or 1024 default.
func (c *Config) IncrementalVacuumPages() int {
	if c.DB != nil && c.DB.IncrementalVacuumPages > 0 {
		return c.DB.IncrementalVacuumPages
	}
	return 1024
}

// MetricsRetentionDays returns configured metrics retention or 30 days default.
func (c *Config) MetricsRetentionDays() int {
	if c.Retention != nil && c.Retention.MetricsDays > 0 {
		return c.Retention.MetricsDays
	}
	return 30
}

// BackfillHours returns configured backfill window or 24h default.
func (c *Config) BackfillHours() int {
	if c.ResolvedPath != nil && c.ResolvedPath.BackfillHours > 0 {
		return c.ResolvedPath.BackfillHours
	}
	return 24
}

// NeighborMaxAgeDays returns configured max edge age or 30 days default.
func (c *Config) NeighborMaxAgeDays() int {
	if c.NeighborGraph != nil && c.NeighborGraph.MaxAgeDays > 0 {
		return c.NeighborGraph.MaxAgeDays
	}
	return 5
}

// NeighborMaxEdgeKm returns the geo-implausibility threshold in km.
// 0 (unset) → DefaultMaxEdgeKm (500). Negative → 0 (filter disabled).
// See issue #1228.
func (c *Config) NeighborMaxEdgeKm() float64 {
	if c == nil || c.NeighborGraph == nil || c.NeighborGraph.MaxEdgeKm == 0 {
		return DefaultMaxEdgeKm
	}
	if c.NeighborGraph.MaxEdgeKm < 0 {
		return 0
	}
	return c.NeighborGraph.MaxEdgeKm
}

type TimestampConfig struct {
	DefaultMode       string `json:"defaultMode"`       // "ago" | "absolute"
	Timezone          string `json:"timezone"`          // "local" | "utc"
	FormatPreset      string `json:"formatPreset"`      // "iso" | "iso-seconds" | "locale"
	CustomFormat      string `json:"customFormat"`      // freeform, only used when AllowCustomFormat=true
	AllowCustomFormat bool   `json:"allowCustomFormat"` // admin gate
}

func defaultTimestampConfig() TimestampConfig {
	return TimestampConfig{
		DefaultMode:       "ago",
		Timezone:          "local",
		FormatPreset:      "iso",
		CustomFormat:      "",
		AllowCustomFormat: false,
	}
}

// NodeDaysOrDefault returns the configured retention.nodeDays or 7 if not set.
func (c *Config) NodeDaysOrDefault() int {
	if c.Retention != nil && c.Retention.NodeDays > 0 {
		return c.Retention.NodeDays
	}
	return 7
}

// ObserverDaysOrDefault returns the configured retention.observerDays or 14 if not set.
// A value of -1 means observers are never removed.
func (c *Config) ObserverDaysOrDefault() int {
	if c.Retention != nil && c.Retention.ObserverDays != 0 {
		return c.Retention.ObserverDays
	}
	return 14
}

type HealthThresholds struct {
	InfraDegradedHours float64 `json:"infraDegradedHours"`
	InfraSilentHours   float64 `json:"infraSilentHours"`
	NodeDegradedHours  float64 `json:"nodeDegradedHours"`
	NodeSilentHours    float64 `json:"nodeSilentHours"`
	// RelayActiveHours: how recent a path-hop appearance must be for a
	// repeater to be considered "actively relaying" vs only "alive
	// (advert-only)". See issue #662. Defaults to 24h.
	RelayActiveHours float64 `json:"relayActiveHours"`
	// Issue #1552 — observer health classification thresholds (minutes).
	// Defaults match prior hardcoded behavior in public/observers.js (10/60).
	ObserverOnlineMinutes int `json:"observerOnlineMinutes"`
	ObserverStaleMinutes  int `json:"observerStaleMinutes"`
}

// ThemeFile mirrors theme.json overlay.
// ShareConfig is config.json `share` (#811).
type ShareConfig struct {
	// Nodes is the node share card: /p?node=<pubkey> and
	// GET /api/nodes/{pubkey}/card.png.
	Nodes ShareNodesConfig `json:"nodes"`
	// Packets is the packet share card (#812): /p?packet=<hash> and
	// GET /api/packets/{hash}/card.png.
	Packets SharePacketsConfig `json:"packets"`
	// Areas is the DAGI area share link (#1030): /p?kommune=,
	// /p?landsdel=, /p?dkregion=.
	Areas ShareAreasConfig `json:"areas"`
	// Growth is the network-growth share card (#1038 M4):
	// /p?growth=<YYYY-MM> and GET /api/analytics/growth/{month}/card.png.
	Growth ShareGrowthConfig `json:"growth"`
	// Digest is the Network Digest share card (#1781):
	// /p?digest=<scope> and GET /api/analytics/network-digest/card.png.
	Digest ShareDigestConfig `json:"digest"`
}

// ShareDigestConfig is config.json `share.digest` (#1781). Off unless
// Enabled, as the other share cards. The card's theme and names setting
// are map.dhm.profile.card's.
type ShareDigestConfig struct {
	Enabled bool `json:"enabled"`
}

// ShareGrowthConfig is config.json `share.growth` (#1038 M4). Off unless
// Enabled. The card's theme is map.dhm.profile.card's.
type ShareGrowthConfig struct {
	Enabled bool `json:"enabled"`
}

// ShareAreasConfig is config.json `share.areas` (#1030 M1). Off unless
// Enabled; it also needs dagi.enabled.
type ShareAreasConfig struct {
	Enabled bool `json:"enabled"`
}

// SharePacketsConfig is config.json `share.packets` (#812 M2). Off unless
// Enabled (owner decision Q1). The card's theme and names setting are
// map.dhm.profile.card's, shared with the terrain and node cards.
type SharePacketsConfig struct {
	Enabled bool `json:"enabled"`
}

// ShareNodesConfig is config.json `share.nodes` (#811 M3). Off unless
// Enabled (owner decision Q2). The card's theme and names setting are
// map.dhm.profile.card's, shared with the terrain card.
type ShareNodesConfig struct {
	Enabled bool `json:"enabled"`
}

type ThemeFile struct {
	Branding   map[string]interface{} `json:"branding"`
	Theme      map[string]interface{} `json:"theme"`
	ThemeDark  map[string]interface{} `json:"themeDark"`
	NodeColors map[string]interface{} `json:"nodeColors"`
	TypeColors map[string]interface{} `json:"typeColors"`
	Home       map[string]interface{} `json:"home"`
	// #1488 — marker stroke overlay from theme.json.
	MarkerStroke map[string]interface{} `json:"markerStroke,omitempty"`
}

// newDefaultConfig is the starting point of every config candidate: the
// shipped defaults, before any file is decoded on top of them. Port is the
// only field that cannot be defaulted after the decode, because an operator
// setting it to 3000 explicitly is indistinguishable from leaving it out.
func newDefaultConfig() *Config { return &Config{Port: 3000} }

// describeConfigDecodeError summarizes why a candidate file failed to
// decode. It reports the error *category* and where in the file it sits --
// the line and column (#1736: a byte offset alone cannot be found by hand in
// a config.json of about 1,000 lines) and the byte offset -- never the
// file's content: the rejected file is exactly the one that may carry
// map.dhm's token (#694). Field names are part of the schema, not of the
// data, so naming the offending key is safe and is what makes the line
// actionable. data is the decoded file; nil when err comes from decoding a
// piece of it, whose offset is no place in the file (byte offset only).
func describeConfigDecodeError(err error, data []byte) string {
	at := func(offset int64) string {
		if data == nil {
			return fmt.Sprintf("byte offset %d", offset)
		}
		line, col := configkey.Position(data, offset)
		return fmt.Sprintf("line %d, column %d (byte offset %d)", line, col, offset)
	}
	var syntaxErr *json.SyntaxError
	if errors.As(err, &syntaxErr) {
		return "invalid JSON at " + at(syntaxErr.Offset)
	}
	var typeErr *json.UnmarshalTypeError
	if errors.As(err, &typeErr) {
		field := typeErr.Field
		if field == "" {
			field = "(document root)"
		}
		return fmt.Sprintf("wrong JSON type for field %s at %s", field, at(typeErr.Offset))
	}
	return "it could not be decoded as JSON"
}

// configFileError is the error for a config.json that exists but cannot be
// used (#1527). The reason names the file, and the field or the place
// (line, column, byte offset), never a value.
func configFileError(path, format string, args ...interface{}) error {
	return fmt.Errorf("config %s: %s; the server does not start on a config.json it cannot use; fix the file and start again",
		path, fmt.Sprintf(format, args...))
}

// LoadConfig reads the first of <dir>/config.json and <dir>/data/config.json
// that exists. With neither, it returns the built-in defaults. One that
// exists but cannot be read or decoded is an error and no Config (#1527).
func LoadConfig(baseDirs ...string) (*Config, error) {
	if len(baseDirs) == 0 {
		baseDirs = []string{"."}
	}
	paths := make([]string, 0)
	for _, d := range baseDirs {
		paths = append(paths, filepath.Join(d, "config.json"))
		paths = append(paths, filepath.Join(d, "data", "config.json"))
	}

	for _, p := range paths {
		data, err := os.ReadFile(p)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		// #1527: the first candidate that exists is the config, and one
		// that cannot be read or decoded stops the start. It used to be
		// skipped, so the server fell through to the next file or to the
		// built-in defaults -- which have no nodeBlacklist,
		// observerBlacklist or hiddenNamePrefixes, so a typo anywhere
		// published the nodes the owner had hidden. Not falling through
		// also keeps the server on the file SaveGeoFilter writes and the
		// Docker ingestor reads. No Config is returned with the error, so
		// nothing a failed decode filled in can be served (#694).
		if err != nil {
			// The PathError's own text repeats the path; keep only why.
			reason := err
			if inner := errors.Unwrap(err); inner != nil {
				reason = inner
			}
			return nil, configFileError(p, "it could not be read (%v)", reason)
		}
		if len(bytes.TrimSpace(data)) == 0 {
			return nil, configFileError(p, "the file is empty (write {} for the built-in defaults)")
		}
		if err := validateEstimatedPositionsConfig(data); err != nil {
			return nil, fmt.Errorf("config %s: %w", p, err)
		}
		cfg := newDefaultConfig()
		if err := json.Unmarshal(data, cfg); err != nil {
			return nil, configFileError(p, "%s", describeConfigDecodeError(err, data))
		}
		if err := cfg.applyCanonicalKeys(configkey.New(data, log.Printf)); err != nil {
			// The error is from decoding the map or tiles member alone.
			return nil, configFileError(p, "%s", describeConfigDecodeError(err, nil))
		}
		// #1747: name the top-level keys nothing reads. Never fatal.
		configkey.LogUnread(data, cfg.logf)
		cfg.NormalizeTimestampConfig()
		cfg.migrateDeprecatedConfig()
		cfg.extractTypedMapBlocks()
		cfg.warnGatedTileDefaults(cfg.logf)
		cfg.applyListLimitsDefaults()
		cfg.normalizeMoments()
		cfg.RegionGroups = normalizeRegionGroups(cfg.RegionGroups, cfg.logf)
		applyCORSEnv(cfg)
		cfg.loadHashRegionsFile(p)
		cfg.meshguideChatsFile = regionutil.ResolvePath(strings.TrimSpace(cfg.MeshguideChatsPath), p)
		return cfg, nil
	}
	cfg := newDefaultConfig()
	cfg.NormalizeTimestampConfig()
	cfg.migrateDeprecatedConfig()
	// No config file exists, so Map is whatever newDefaultConfig left it:
	// nil. extractTypedMapBlocks stays on this path as a no-op guard --
	// the contract is that no path out of LoadConfig may hand back a Config
	// whose client-visible Map still holds map.dhm (#680, #694) or
	// map.heritage (#723) or map.masts (#724).
	cfg.extractTypedMapBlocks()
	cfg.applyListLimitsDefaults()
	applyCORSEnv(cfg)
	// No config.json anywhere: HASH_REGIONS_PATH alone can still name a
	// file, and with no config file a relative path has nothing to anchor
	// at but the working directory.
	cfg.loadHashRegionsFile("")
	return cfg, nil // defaults
}

// loadHashRegionsFile reads the optional hashRegionsPath file once, during
// config load, and caches its raw entries. A missing or malformed file is
// logged by the shared loader and leaves the cache empty, so
// EffectiveHashRegions falls back to the inline list rather than reporting
// every configured region as unconfigured.
func (c *Config) loadHashRegionsFile(configPath string) {
	res, err := regionutil.Load(c.HashRegions, c.HashRegionsPath, configPath, c.logf)
	if err != nil {
		c.hashRegionsFile = nil
		return
	}
	c.hashRegionsFile = res.FileNames
}

// EffectiveHashRegions returns the configured region-scope names: the
// normalized, deduplicated union of the inline hashRegions list and the
// hashRegionsPath file, computed by the same rule the ingestor derives its
// HMAC keys with (regionutil.Merge).
//
// EVERY reader of the configured set must go through this. Reading
// cfg.HashRegions directly misses the file, which is how the server ends
// up calling a working scope "unknown" in Observer Neighbors, or dropping
// it from /api/scope-stats' configured/unused counts.
//
// The union is recomputed per call rather than cached, so a caller that
// assigns HashRegions after load still gets a correct answer. It is a
// normalize over ~1100 short strings on two low-traffic analytics
// endpoints, one of which is already response-cached.
func (c *Config) EffectiveHashRegions() []string {
	if c == nil {
		return nil
	}
	return regionutil.Merge(c.HashRegions, c.hashRegionsFile)
}

// WebSocketConfig holds the /ws transport limits (#1794). These sit behind
// the CheckOrigin allowlist (#1793) and catch non-browser clients, which can
// omit or forge Origin.
type WebSocketConfig struct {
	// MaxClients is the GLOBAL ceiling on concurrent /ws clients (#369).
	// DEFAULT 512, on. A pointer distinguishes "not configured" from an
	// explicit 0, which turns the ceiling off.
	//
	// Why a global ceiling exists at all: every limit below is conditional on
	// telling clients apart, and in the shipped Docker topology (bundled
	// Caddy → localhost:3000, trustedProxies empty) they are all skipped.
	// This one counts connections, so it holds regardless.
	//
	// Why 512, measured rather than guessed:
	//   - the frontend opens exactly ONE socket per tab (public/app.js), and
	//     a reconnect replaces it, so concurrent clients ≈ open tabs. A
	//     regional mesh instance peaks in the tens; 512 is far above that.
	//   - each accepted client costs ~12 KB of server heap (measured: 200
	//     real handshakes cost ~25 KB per in-process dialer/server pair), two
	//     goroutines and one file descriptor. At 512 that is ~6 MB and ~1024
	//     goroutines — a rounding error next to the packet store.
	//   - the ceiling's real job is the 256-message send queue each client
	//     owns: at ~1 KB per broadcast frame, a backed-up client can hold a
	//     quarter of a megabyte. 512 bounds that worst case at ~130 MB
	//     instead of "as much as the attacker opens".
	//   - 512 descriptors is half of the 1024 soft RLIMIT_NOFILE that is
	//     still the common default, leaving the other half for SQLite, MQTT
	//     and HTTP.
	// Operators serving more than a few hundred simultaneous tabs should
	// raise it; /api/stats reports websocket.clients and
	// websocket.rejectedGlobalCap, which is the signal to do so.
	MaxClients *int `json:"maxClients,omitempty"`

	// MaxConnsPerIP caps concurrent /ws connections from one client address.
	// DEFAULT 0, meaning OFF, and that is a deliberate departure from the
	// value floated on #1794.
	//
	// A cap of 5 is safe only when one address means one household. It does
	// not on mobile: carrier-grade NAT puts thousands of unrelated subscribers
	// behind a single public IPv4, so a low cap would refuse real visitors on
	// phones while barely inconveniencing a scraper that can rent more
	// addresses. Operators who know their audience can set it; we must not
	// pick it for them.
	MaxConnsPerIP int `json:"maxConnsPerIP,omitempty"`

	// UpgradesPerMinPerIP caps handshakes per minute from one client address.
	// DEFAULT 30, on. Unlike the connection cap this is safe under CGNAT: a
	// real client upgrades a handful of times per minute even while
	// reconnecting, so 30 leaves ordinary traffic untouched while flattening
	// the reconnect loop that makes scrapers expensive.
	UpgradesPerMinPerIP *int `json:"upgradesPerMinPerIP,omitempty"`

	// TrustedProxies lists the addresses or CIDRs of reverse proxies whose
	// X-Forwarded-For may be believed. REQUIRED for the limits to do anything
	// behind nginx/Caddy/Traefik/ingress: without it every visitor shares the
	// proxy's address, so the limits are skipped and a warning is logged.
	// X-Forwarded-For is walked from the right, skipping these addresses;
	// the first untrusted entry is the client (#691), so a proxy may append
	// to the header or replace it. Never list an address you do not control;
	// anyone reaching the server from a trusted address can name any client
	// IP they like.
	TrustedProxies []string `json:"trustedProxies,omitempty"`

	// Deny blocks addresses outright at the upgrade, before the handshake.
	// Accepts both bare addresses ("1.2.3.4") and CIDRs ("1.2.3.0/24").
	// Applies even when clients cannot be told apart, because it is an
	// explicit instruction rather than an inference.
	Deny []string `json:"deny,omitempty"`
}

// WSMaxClients returns the global concurrent-client ceiling (#369),
// defaulting to wsDefaultMaxClients when unset. An explicit 0 turns it off; a
// negative value is a typo rather than an intention, so it keeps the default
// instead of silently removing the ceiling.
func (c *Config) WSMaxClients() int {
	if c == nil || c.WebSocket == nil || c.WebSocket.MaxClients == nil {
		return wsDefaultMaxClients
	}
	if v := *c.WebSocket.MaxClients; v >= 0 {
		return v
	}
	return wsDefaultMaxClients
}

// WSMaxConnsPerIP returns the configured concurrent-connection cap, 0 = off.
func (c *Config) WSMaxConnsPerIP() int {
	if c.WebSocket == nil || c.WebSocket.MaxConnsPerIP < 0 {
		return 0
	}
	return c.WebSocket.MaxConnsPerIP
}

// WSUpgradesPerMinPerIP returns the upgrade-rate cap, defaulting to 30 when
// unset. A pointer distinguishes "not configured" (use the default) from an
// explicit 0, which an operator uses to turn the limit off.
func (c *Config) WSUpgradesPerMinPerIP() int {
	if c.WebSocket == nil || c.WebSocket.UpgradesPerMinPerIP == nil {
		return 30
	}
	if v := *c.WebSocket.UpgradesPerMinPerIP; v > 0 {
		return v
	}
	return 0
}

// WSTrustedProxies returns the configured reverse-proxy addresses, if any.
func (c *Config) WSTrustedProxies() []string {
	if c.WebSocket == nil {
		return nil
	}
	return c.WebSocket.TrustedProxies
}

// WSDeny returns the configured deny entries, if any.
func (c *Config) WSDeny() []string {
	if c.WebSocket == nil {
		return nil
	}
	return c.WebSocket.Deny
}

func (c *Config) applyListLimitsDefaults() {
	if c.ListLimits == nil {
		c.ListLimits = &ListLimitsConfig{}
	}
	if c.ListLimits.PacketsMax <= 0 {
		c.ListLimits.PacketsMax = 10000
	}
	if c.ListLimits.NodesMax <= 0 {
		c.ListLimits.NodesMax = 2000
	}
	if c.ListLimits.AnalyticsMax <= 0 {
		c.ListLimits.AnalyticsMax = 200
	}
	if c.ListLimits.ChannelMessagesMax <= 0 {
		c.ListLimits.ChannelMessagesMax = 500
	}
	if c.ListLimits.BulkHealthMax <= 0 {
		c.ListLimits.BulkHealthMax = 200
	}
	if c.ListLimits.ExpandedObservationsMax <= 0 {
		c.ListLimits.ExpandedObservationsMax = 20000
	}
}

func (c *Config) migrateDeprecatedConfig() {
	migrated := false
	if c.Map == nil {
		c.Map = make(map[string]interface{})
	}
	if c.Map["tiles"] == nil {
		c.Map["tiles"] = make(map[string]interface{})
	}
	tilesMap, ok := c.Map["tiles"].(map[string]interface{})
	if !ok {
		return
	}

	if c.MapDarkTileProvider != "" {
		if tilesMap["darkDefault"] == nil {
			tilesMap["darkDefault"] = c.MapDarkTileProvider
		}
		migrated = true
	}
	if len(c.Tiles) > 0 {
		// A copy, not the legacy block itself: the two are shipped side by
		// side, and dropUngatedTileTokens drops the gated tokens from the
		// legacy one only.
		for k, v := range c.Tiles {
			if tilesMap[k] == nil {
				tilesMap[k] = cloneJSON(v)
			}
		}
		migrated = true
	}
	if migrated {
		fmt.Fprintf(os.Stderr, "[deprecated] Top-level 'mapDarkTileProvider' and 'tiles' keys in config.json are deprecated and will be ignored in v3.5.0 (see #1165). Please move them into 'map': { 'tiles': { ... } }.\n")
	}
}

// applyCanonicalKeys re-reads what encoding/json matched case-insensitively
// but must only take its canonical, exact-case key (#884): the free-form
// top-level map and legacy tiles blocks, which /api/config/client ships
// (a top-level `Map` could publish the base-map token past a canonical
// gate that is off), and the share and antennaClaims gates. The gates of
// the lifted map blocks are read the same way by liftMapBlock, through
// c.keys. Every ignored spelling logs one warning. Runs once, at load,
// right after the decode.
func (c *Config) applyCanonicalKeys(keys *configkey.Doc) error {
	c.keys = keys
	c.WireEnabled = keys.On("wire", "enabled")
	// The whole document already decoded, so an exact member decodes too.
	c.Map, c.Tiles = nil, nil
	for _, b := range []struct {
		key string
		dst *jsonObject
	}{{"map", &c.Map}, {"tiles", &c.Tiles}} {
		if raw := keys.Get(b.key); raw != nil {
			if err := json.Unmarshal(raw, b.dst); err != nil {
				return err
			}
		}
	}
	// Known before any warning below can echo an operator value.
	c.logSecrets = peekServerSecrets(c.Map)
	c.applyMaxHopDist(keys, c.logf)
	c.applyOneByteHopsDefault(keys, c.logf)
	warnGrowthShape(keys.Get("growth"), c.logf)
	c.Growth = readGrowthConfig(keys.Get("growth", "events"), c.logf)
	c.Share.Nodes.Enabled = keys.On("share", "nodes", "enabled")
	c.Share.Packets.Enabled = keys.On("share", "packets", "enabled")
	c.Share.Areas.Enabled = keys.On("share", "areas", "enabled")
	c.Share.Growth.Enabled = keys.On("share", "growth", "enabled")
	c.Share.Digest.Enabled = keys.On("share", "digest", "enabled")
	c.AntennaClaims.ApplyGates(keys.On)
	c.AntennaClaims.ApplyPhotoGate(keys.Bool)
	c.Accounts.ApplyGates(keys.On)
	c.Gateway.ApplyGates(keys.On)
	c.ChannelProposals.ApplyGates(keys.On)
	c.SilenceGroupsEnabled = keys.On("silenceGroups", "enabled")
	if c.Privacy != nil {
		c.Privacy.Enabled = keys.On("privacy", "enabled")
	}
	if c.ClientRegions != nil {
		c.ClientRegions.Enabled = keys.On("clientRegions", "enabled")
	}
	if c.ClientRxCoverage != nil {
		c.ClientRxCoverage.Enabled = keys.On("clientRxCoverage", "enabled")
	}
	if c.AccessLog != nil {
		c.AccessLog.Enabled = keys.On("accessLog", "enabled")
	}
	if c.Moments != nil {
		c.Moments.Enabled = keys.On("moments", "enabled")
		c.Moments.Display = readMomentsDisplay(keys, c.logf)
	}
	if c.Dagi != nil {
		// On by default: only a canonical boolean switches DAGI off (#740).
		c.Dagi.Enabled = keys.Bool("dagi", "enabled")
		c.Dagi.GapLinks = readDagiGapLinks(keys, c.logf) // #1034
	}
	if c.ScopeCheck != nil {
		// Public by default: only a canonical boolean restricts it (#1035).
		c.ScopeCheck.PublicList = keys.Bool("scopeCheck", "publicList")
		c.ScopeCheck.MeshguideURL = ""
		if raw := keys.Get("scopeCheck", "meshguideUrl"); raw != nil {
			var v string
			if json.Unmarshal(raw, &v) == nil {
				c.ScopeCheck.MeshguideURL = v
			}
		}
		if v := c.ScopeCheck.MeshguideURL; v != "" && validScopeCheckURL(v) != strings.TrimSpace(v) {
			c.logf("[config] scopeCheck.meshguideUrl %q is not an absolute https URL; using %s", v, meshguideScopesURL)
		}
	}
	c.applyTimestampKeys(keys)
	c.Kiosk = readKioskConfig(keys, c.logf)
	c.Seasonal = readSeasonalConfig(keys, c.logf)
	c.RecommendedAdverts = readRecommendedAdverts(keys, c.logf)
	c.ObserverScore = readObserverScoreConfig(keys, c.logf)
	c.ExitNodeHint = readExitNodeHintConfig(keys, c.logf)
	c.RepeaterRequestStats = readRepeaterRequestStatsConfig(keys, c.logf)
	c.PrefixAPI = readPrefixAPIConfig(keys, c.logf)
	c.PacketsSQLFallback = readPacketsSQLFallbackConfig(keys, c.logf)
	c.AutomaticSenders = readAutomaticSendersConfig(keys, c.logf)
	if c.Compression != nil {
		c.Compression.GZip = keys.On("compression", "gzip")
		c.Compression.Websocket = keys.On("compression", "websocket")
	}
	// On by default: only a canonical boolean decides, a missing key keeps
	// the default.
	if c.EstimatedPositions != nil {
		before := keys.Ignored()
		c.EstimatedPositions.Enabled = keys.Bool("estimatedPositions", "enabled")
		c.EstimatedPositions.Observers = keys.Bool("estimatedPositions", "observers")
		if c.EstimatedPositions.Enabled == nil && keys.Ignored() > before {
			// A variant used to switch this default-on feature off; now it
			// is ignored, so say that the feature stays on.
			log.Printf("[config] estimatedPositions: no canonical boolean \"estimatedPositions.enabled\" found, the ignored key above has no effect and estimated positions stay ON; set \"estimatedPositions\": {\"enabled\": false} to turn them off")
		}
	}
	return nil
}

// maxHopDistLimit is the largest maxHopDist (degrees) accepted; ~10 deg is
// over 1000 km, far beyond any LoRa hop.
const maxHopDistLimit = 10.0

// applyMaxHopDist (#912 M3) takes maxHopDist from the exact-case key only
// (#884) and keeps it only when it is a number the client can use: above 0 and
// at most maxHopDistLimit degrees. Otherwise it logs one warning and leaves it
// unset, so the client keeps its default of 1.8 (~200 km).
func (c *Config) applyMaxHopDist(keys *configkey.Doc, logf func(string, ...interface{})) {
	c.MaxHopDist = nil
	raw := keys.Get("maxHopDist")
	if raw == nil {
		return
	}
	// A non-number never gets here: the struct decode rejects the whole file.
	var v float64
	if json.Unmarshal(raw, &v) != nil {
		return
	}
	if !(v > 0 && v <= maxHopDistLimit) { // NaN fails too
		logf("[config] maxHopDist is out of range (want >0 and <=%v degrees); using the default", maxHopDistLimit)
		return
	}
	c.MaxHopDist = &v
}

// oneByteHopsModes are the 1-byte hop modes of public/hop-filter.js (#674).
var oneByteHopsModes = map[string]bool{"show": true, "mark": true, "hide": true}

// applyOneByteHopsDefault (#912 M2) takes customizer.oneByteHopsDefault from
// the exact-case key only (#884). An absent key leaves it unset; any other
// value than show, mark or hide logs one warning and gives mark.
func (c *Config) applyOneByteHopsDefault(keys *configkey.Doc, logf func(string, ...interface{})) {
	raw := keys.Get("customizer", "oneByteHopsDefault")
	if raw == nil {
		return
	}
	if c.Customizer == nil {
		c.Customizer = &CustomizerConfig{}
	}
	var v string
	if json.Unmarshal(raw, &v) != nil || !oneByteHopsModes[v] {
		logf("[config] customizer.oneByteHopsDefault is not \"show\", \"mark\" or \"hide\"; using \"mark\"")
		v = "mark"
	}
	c.Customizer.OneByteHopsDefault = v
}

// OneByteHopsDefault is the operator default for the 1-byte hop mode, as
// /api/config/client serves it: "" unless configured. The plan of #912 M2
// keeps an unconfigured instance as before (CS-VM1 review R2), so the server
// sends no effective default of its own.
func (c *Config) OneByteHopsDefault() string {
	if c.Customizer == nil {
		return ""
	}
	return c.Customizer.OneByteHopsDefault
}

// jsonObject is a JSON object as encoding/json decodes it into
// interface{}. It is an alias, not a defined type: a decoded object's
// dynamic type is the unnamed map type, and a type assertion to a defined
// type would never match it.
type jsonObject = map[string]interface{}

// jsonObjectAt follows path through nested JSON objects as encoding/json
// decodes them into interface{}, by exact-case key, and returns the object
// at its end. Anything that is not an object on the way, or at the end,
// gives a nil map, which reads as empty.
func jsonObjectAt(v interface{}, path ...string) (m jsonObject) {
	for i := 0; ; i++ {
		m, _ = v.(jsonObject)
		if i == len(path) {
			return m
		}
		v = m[path[i]]
	}
}

// cloneJSON deep-copies a value decoded by encoding/json into interface{}.
func cloneJSON(v interface{}) interface{} {
	switch t := v.(type) {
	case jsonObject:
		m := make(jsonObject, len(t))
		for k, e := range t {
			m[k] = cloneJSON(e)
		}
		return m
	case []interface{}:
		a := make([]interface{}, len(t))
		for i, e := range t {
			a[i] = cloneJSON(e)
		}
		return a
	}
	return v
}

// gatedTileProvider is an opt-in tile provider as map-tile-providers.js
// gates it: its styles share an id prefix, and the provider block must
// have enabled === true, and with a tokenKey a non-blank string under that
// key (the browser-visible key the provider's tiles are fetched with).
type gatedTileProvider struct {
	key, prefix, warning, tokenKey string
	// leakHint is where the browser key belongs, for a server secret found
	// in this provider's block (dropServerSecrets).
	leakHint string
}

var gatedTileProviders = []gatedTileProvider{
	{key: "esri", prefix: "esri-",
		warning: "Esri styles are opt-in since #728 and map.tiles.providers.esri.enabled is not true: browsers will skip it and show the fallback base map. Set map.tiles.providers.esri.enabled to true to keep it."},
	{key: "dataforsyningen", prefix: "dataforsyningen-natur-", tokenKey: "token",
		leakHint: "the Natur- og Friluftskort base map needs a token of its own in map.tiles.providers.dataforsyningen.token",
		warning:  "the Dataforsyningen styles are opt-in (#741) and need map.tiles.providers.dataforsyningen.enabled set to true and a non-empty map.tiles.providers.dataforsyningen.token: browsers will skip it and show the fallback base map."},
	// #1065 M6: Skærmkort moved to Datafordeleren; its style ids kept their
	// dataforsyningen- prefix so saved choices survive.
	{key: "datafordeler", prefix: "dataforsyningen-skaermkort", tokenKey: "apiKey",
		leakHint: "the Skærmkort base maps need a key of their own in map.tiles.providers.datafordeler.apiKey, from a separate IT-system",
		warning:  "the Skærmkort styles come from Datafordeleren since #1065 and need map.tiles.providers.datafordeler.enabled set to true and a non-empty map.tiles.providers.datafordeler.apiKey (a browser key from its own IT-system, never map.datafordeler.apiKey): browsers will skip it and show the fallback base map."},
}

// on reports whether block switches g on, read as map-tile-providers.js
// reads it: exact-case keys, enabled the JSON boolean true, and with a
// tokenKey a string under it that is not blank.
func (g gatedTileProvider) on(block jsonObject) bool {
	enabled, _ := block["enabled"].(bool)
	token, _ := block[g.tokenKey].(string)
	return enabled && (g.tokenKey == "" || strings.TrimSpace(token) != "")
}

// dropUngatedTileTokens keeps a gated provider's token out of
// /api/config/client unless the browser would use it. The Dataforsyningen
// base-map token (#741) and the Datafordeleren Skærmkort key (#1065 M6)
// are client-visible on purpose, but only while their provider block is
// switched on: an operator who answers misuse with enabled false must stop
// publishing it. The browser reads one exact-case path per provider and
// nothing else, so in every block named like map.tiles, its providers or
// the provider, in any spelling, and in the legacy top-level tiles, which
// the browser never reads (what it needs was copied into map.tiles by
// migrateDeprecatedConfig), every key named like the provider's tokenKey,
// in any spelling, is deleted; the one exception is the exact-case key at
// the exact-case path while that block is on. A block on the way that is
// not an object holds no gate the browser can read, so it is deleted
// whole. A non-blank value dropped is logged by key, never by value. Runs
// once, at load, after migrateDeprecatedConfig.
func (c *Config) dropUngatedTileTokens() {
	var dropped []string
	for k, v := range c.Map {
		if !strings.EqualFold(k, "tiles") {
			continue
		}
		tiles := jsonObjectAt(v)
		if tiles == nil {
			delete(c.Map, k)
			dropped = append(dropped, "map."+k)
			continue
		}
		dropUngatedTokensIn(tiles, "map."+k, k == "tiles", &dropped)
	}
	dropUngatedTokensIn(c.Tiles, "tiles", false, &dropped)
	for _, p := range dropped {
		log.Printf("[config] %s was removed from the client config: a base-map key is shipped to browsers only as map.tiles.providers.dataforsyningen.token or map.tiles.providers.datafordeler.apiKey, and only while that block's enabled is true and its key is non-empty", p)
	}
}

// dropUngatedTokensIn drops the gated tokens from tiles, a map.tiles-like
// block at path; readable says whether the browser reads that block.
func dropUngatedTokensIn(tiles jsonObject, path string, readable bool, dropped *[]string) {
	for pk, p := range tiles {
		if !strings.EqualFold(pk, "providers") {
			continue
		}
		providers := jsonObjectAt(p)
		if providers == nil {
			delete(tiles, pk)
			*dropped = append(*dropped, path+"."+pk)
			continue
		}
		for k, v := range providers {
			for _, g := range gatedTileProviders {
				if g.tokenKey == "" || !strings.EqualFold(k, g.key) {
					continue
				}
				block := jsonObjectAt(v)
				if block == nil {
					delete(providers, k)
					*dropped = append(*dropped, path+"."+pk+"."+k)
					continue
				}
				keep := readable && pk == "providers" && k == g.key && g.on(block)
				for bk, bv := range block {
					if !strings.EqualFold(bk, g.tokenKey) || (keep && bk == g.tokenKey) {
						continue
					}
					delete(block, bk)
					if str, isStr := bv.(string); !isStr || strings.TrimSpace(str) != "" {
						*dropped = append(*dropped, path+"."+pk+"."+k+"."+bk)
					}
				}
			}
		}
	}
}

// warnGatedTileDefaults logs when map.tiles.darkDefault or lightDefault
// names a style of a gated provider that is not switched on: an Esri style
// while map.tiles.providers.esri.enabled is not true (#728), a
// Dataforsyningen style without enabled true and a token (#741), or a
// Skærmkort style without enabled true and a Datafordeleren key (#1065). The
// browser then skips that default and shows the fallback base map; an
// operator who upgraded with Esri Dark Gray as the dark default should find
// out from the server log, not from a changed map. It runs after
// migrateDeprecatedConfig, so a legacy top-level mapDarkTileProvider is
// checked too, and after extractTypedMapBlocks, so it judges the gate the
// browser gets: a server key pasted as the browser key is gone by then
// (dropServerSecrets, #1065 M6 review F3). It only looks, and reads the
// keys exactly as map-tile-providers.js does: exact-case keys (encoding/json
// would match them case-insensitively), only the JSON boolean true enables
// a provider, and a default that is not a string is ignored without hiding
// the other one.
func (c *Config) warnGatedTileDefaults(logf func(string, ...interface{})) {
	if c == nil {
		return
	}
	tiles := jsonObjectAt(c.Map, "tiles")
	for _, g := range gatedTileProviders {
		if g.on(jsonObjectAt(tiles, "providers", g.key)) {
			continue
		}
		for _, key := range []string{"darkDefault", "lightDefault"} {
			if id, _ := tiles[key].(string); strings.HasPrefix(id, g.prefix) {
				logf("[config] map.tiles.%s is %q, but "+g.warning, key, id)
			}
		}
	}
}

func LoadTheme(baseDirs ...string) *ThemeFile {
	if len(baseDirs) == 0 {
		baseDirs = []string{"."}
	}
	for _, d := range baseDirs {
		for _, name := range []string{"theme.json"} {
			p := filepath.Join(d, name)
			data, err := os.ReadFile(p)
			if err != nil {
				p = filepath.Join(d, "data", name)
				data, err = os.ReadFile(p)
				if err != nil {
					continue
				}
			}
			var t ThemeFile
			if json.Unmarshal(data, &t) == nil {
				return &t
			}
		}
	}
	return &ThemeFile{}
}

func (c *Config) GetHealthThresholds() HealthThresholds {
	h := HealthThresholds{
		InfraDegradedHours: 24,
		InfraSilentHours:   72,
		NodeDegradedHours:  1,
		NodeSilentHours:    24,
		RelayActiveHours:   24,
	}
	if c.HealthThresholds != nil {
		if c.HealthThresholds.InfraDegradedHours > 0 {
			h.InfraDegradedHours = c.HealthThresholds.InfraDegradedHours
		}
		if c.HealthThresholds.InfraSilentHours > 0 {
			h.InfraSilentHours = c.HealthThresholds.InfraSilentHours
		}
		if c.HealthThresholds.NodeDegradedHours > 0 {
			h.NodeDegradedHours = c.HealthThresholds.NodeDegradedHours
		}
		if c.HealthThresholds.NodeSilentHours > 0 {
			h.NodeSilentHours = c.HealthThresholds.NodeSilentHours
		}
		if c.HealthThresholds.RelayActiveHours > 0 {
			h.RelayActiveHours = c.HealthThresholds.RelayActiveHours
		}
		if c.HealthThresholds.ObserverOnlineMinutes > 0 {
			h.ObserverOnlineMinutes = c.HealthThresholds.ObserverOnlineMinutes
		}
		if c.HealthThresholds.ObserverStaleMinutes > 0 {
			h.ObserverStaleMinutes = c.HealthThresholds.ObserverStaleMinutes
		}
	}
	if h.ObserverOnlineMinutes <= 0 {
		h.ObserverOnlineMinutes = 60
	}
	if h.ObserverStaleMinutes <= 0 {
		h.ObserverStaleMinutes = 1440
	}
	return h
}

// GetHealthMs returns degraded/silent thresholds in ms for a given role.
func (h HealthThresholds) GetHealthMs(role string) (degradedMs, silentMs int) {
	const hourMs = 3600000
	if role == "repeater" || role == "room" {
		return int(h.InfraDegradedHours * hourMs), int(h.InfraSilentHours * hourMs)
	}
	return int(h.NodeDegradedHours * hourMs), int(h.NodeSilentHours * hourMs)
}

// ToClientMs returns the thresholds as ms for the frontend.
func (h HealthThresholds) ToClientMs() map[string]int {
	const hourMs = 3600000
	const minMs = 60000
	return map[string]int{
		"infraDegradedMs":  int(h.InfraDegradedHours * hourMs),
		"infraSilentMs":    int(h.InfraSilentHours * hourMs),
		"nodeDegradedMs":   int(h.NodeDegradedHours * hourMs),
		"nodeSilentMs":     int(h.NodeSilentHours * hourMs),
		"observerOnlineMs": h.ObserverOnlineMinutes * minMs,
		"observerStaleMs":  h.ObserverStaleMinutes * minMs,
	}
}

func (c *Config) ResolveDBPath(baseDir string) string {
	if c.DBPath != "" {
		return c.DBPath
	}
	if v := os.Getenv("DB_PATH"); v != "" {
		return v
	}
	return filepath.Join(baseDir, "data", "meshcore.db")
}

func (c *Config) NormalizeTimestampConfig() {
	defaults := defaultTimestampConfig()
	if c.Timestamps == nil {
		log.Printf("[config] timestamps not configured - using defaults (ago/local/iso)")
		c.Timestamps = &defaults
		return
	}

	origMode := c.Timestamps.DefaultMode
	mode := strings.ToLower(strings.TrimSpace(origMode))
	switch mode {
	case "ago", "absolute":
		c.Timestamps.DefaultMode = mode
	default:
		c.logf("[config] warning: timestamps.defaultMode=%q is invalid, using %q", origMode, defaults.DefaultMode)
		c.Timestamps.DefaultMode = defaults.DefaultMode
	}

	origTimezone := c.Timestamps.Timezone
	timezone := strings.ToLower(strings.TrimSpace(origTimezone))
	switch timezone {
	case "local", "utc":
		c.Timestamps.Timezone = timezone
	default:
		c.logf("[config] warning: timestamps.timezone=%q is invalid, using %q", origTimezone, defaults.Timezone)
		c.Timestamps.Timezone = defaults.Timezone
	}

	origPreset := c.Timestamps.FormatPreset
	formatPreset := strings.ToLower(strings.TrimSpace(origPreset))
	switch formatPreset {
	case "iso", "iso-seconds", "locale":
		c.Timestamps.FormatPreset = formatPreset
	default:
		c.logf("[config] warning: timestamps.formatPreset=%q is invalid, using %q", origPreset, defaults.FormatPreset)
		c.Timestamps.FormatPreset = defaults.FormatPreset
	}
}

// applyTimestampKeys (#969) re-reads the timestamps block by its exact keys
// (#884): since #969 the browser uses it, and allowCustomFormat is the
// operator's gate for a free-form format string, so a case variant must
// neither open it nor override a canonical value. A variant logs one
// warning; a block found only under a variant key is no block.
func (c *Config) applyTimestampKeys(keys *configkey.Doc) {
	if raw := keys.Get("timestamps"); raw == nil || string(raw) == "null" {
		c.Timestamps = nil
		return
	}
	ts := TimestampConfig{AllowCustomFormat: keys.On("timestamps", "allowCustomFormat")}
	for _, f := range []struct {
		key string
		dst *string
	}{{"defaultMode", &ts.DefaultMode}, {"timezone", &ts.Timezone}, {"formatPreset", &ts.FormatPreset}, {"customFormat", &ts.CustomFormat}} {
		// The struct decode already rejected a non-string value.
		_ = json.Unmarshal(keys.Get("timestamps", f.key), f.dst)
	}
	c.Timestamps = &ts
}

func (c *Config) GetTimestampConfig() TimestampConfig {
	if c == nil || c.Timestamps == nil {
		return defaultTimestampConfig()
	}
	return *c.Timestamps
}
func (c *Config) PropagationBufferMs() int {
	if c.LiveMap.PropagationBufferMs > 0 {
		return c.LiveMap.PropagationBufferMs
	}
	return 5000
}

// LiveMapMaxNodes returns the operator-configured cap on how many nodes
// the live map fetches (and thus renders) in a single page. Default is
// 2000; values are clamped to [100, 20000] to defang misconfig.
// Negative/zero falls back to default. See #1574.
func (c *Config) LiveMapMaxNodes() int {
	const def = 2000
	const min = 100
	const max = 20000
	if c == nil || c.LiveMap.MaxNodes <= 0 {
		return def
	}
	v := c.LiveMap.MaxNodes
	if v < min {
		return min
	}
	if v > max {
		return max
	}
	return v
}

// buildBlacklistSet recomputes the lookup set from pks and returns it.
// Empty/whitespace-only entries are skipped. Keys are lowercased + trimmed.
// Returns nil for an empty effective set so callers can `len(m) == 0` short-circuit.
func buildBlacklistSet(pks []string) map[string]bool {
	if len(pks) == 0 {
		return nil
	}
	m := make(map[string]bool, len(pks))
	for _, pk := range pks {
		trimmed := strings.ToLower(strings.TrimSpace(pk))
		if trimmed != "" {
			m[trimmed] = true
		}
	}
	if len(m) == 0 {
		return nil
	}
	return m
}

// SetNodeBlacklist atomically replaces NodeBlacklist with pks, rebuilds the
// lookup set, and bumps the generation counter so any cache keyed on the
// generation invalidates on the next request (#1629). Safe for concurrent
// use with IsBlacklisted / BlacklistGeneration.
func (c *Config) SetNodeBlacklist(pks []string) {
	if c == nil {
		return
	}
	// Copy so callers can mutate their slice without affecting us.
	cp := make([]string, len(pks))
	copy(cp, pks)
	c.NodeBlacklist = cp
	m := buildBlacklistSet(cp)
	c.blacklistSetPtr.Store(&m)
	c.blacklistGen.Add(1)
}

// BlacklistGeneration returns a monotonic counter that increments on every
// SetNodeBlacklist call. Response caches keyed per-pubkey embed this value
// in their cache key so any blacklist mutation invalidates prior entries on
// the next request (#1629).
func (c *Config) BlacklistGeneration() uint64 {
	if c == nil {
		return 0
	}
	return c.blacklistGen.Load()
}

// IsBlacklisted returns true if the given public key is in the nodeBlacklist.
// Hot read path: a single atomic pointer load + map lookup. No locks, no
// sync.Once. The in-memory set is populated either via SetNodeBlacklist or
// lazily on first read from c.NodeBlacklist (covering the JSON-load path
// where the setter was never called).
func (c *Config) IsBlacklisted(pubkey string) bool {
	set := c.blacklistSet()
	if len(set) == 0 {
		return false
	}
	return set[strings.ToLower(strings.TrimSpace(pubkey))]
}

// HasNodeBlacklist reports whether at least one (non-blank) pubkey is
// blacklisted. It reads the same atomic set as IsBlacklisted, so unlike
// len(c.NodeBlacklist) it is safe against a concurrent SetNodeBlacklist.
func (c *Config) HasNodeBlacklist() bool {
	return len(c.blacklistSet()) > 0
}

// blacklistSet returns the active normalised blacklist set (shared,
// read-only), materialising it lazily from the JSON-loaded slice on first
// read. CAS-style: if another goroutine wins the race, ours is dropped.
func (c *Config) blacklistSet() map[string]bool {
	if c == nil {
		return nil
	}
	mp := c.blacklistSetPtr.Load()
	if mp == nil {
		built := buildBlacklistSet(c.NodeBlacklist)
		if c.blacklistSetPtr.CompareAndSwap(nil, &built) {
			mp = &built
		} else {
			mp = c.blacklistSetPtr.Load()
		}
	}
	if mp == nil {
		return nil
	}
	return *mp
}

// IsNameHidden returns true if the given node name starts with any of the
// operator-configured HiddenNamePrefixes (issue #1181). Empty/whitespace
// prefixes are ignored. Used to drop nodes from /api/nodes, /api/nodes/search
// and /api/nodes/{pubkey} without deleting the underlying DB row, so observer
// history stays intact even after the operator hides the node.
//
// Hot read path: a single atomic pointer load. No locks, no sync.Once.
// Writers always replace the whole slice; readers see either the old or
// the new slice as a single value, never a partially-built one. Mirrors
// IsBlacklisted's CAS-style lazy first-read materialisation for the
// JSON-load path where SetHiddenNamePrefixes was never called.
func (c *Config) IsNameHidden(name string) bool {
	for _, p := range c.hiddenPrefixes() {
		if p == "" {
			continue
		}
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// hiddenPrefixes returns the active hide-prefix slice (shared, read-only),
// materialising it lazily from the JSON-loaded HiddenNamePrefixes on first
// read. CAS-style: if another goroutine wins the race, ours is dropped.
func (c *Config) hiddenPrefixes() []string {
	if c == nil {
		return nil
	}
	pp := c.hiddenPrefixesPtr.Load()
	if pp == nil {
		built := make([]string, len(c.HiddenNamePrefixes))
		copy(built, c.HiddenNamePrefixes)
		if c.hiddenPrefixesPtr.CompareAndSwap(nil, &built) {
			pp = &built
		} else {
			pp = c.hiddenPrefixesPtr.Load()
		}
	}
	if pp == nil {
		return nil
	}
	return *pp
}

// EnforcedHiddenNamePrefixes returns (a copy of) exactly the prefixes
// IsNameHidden enforces — every non-empty entry, a whitespace-only one
// included — or nil when none is active, so callers can skip name lookups
// safely and match the same prefixes elsewhere (e.g. in SQL).
func (c *Config) EnforcedHiddenNamePrefixes() []string {
	var out []string
	for _, p := range c.hiddenPrefixes() {
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

// ActiveHiddenNamePrefixes returns a copy of the hide prefixes IsNameHidden
// is actually enforcing right now, with empty/whitespace entries dropped —
// the same entries IsNameHidden skips. Reads through the same atomic pointer
// (including its lazy first-read materialisation) so a SIGHUP-updated list
// is reflected, and returns a copy so callers cannot mutate live config.
//
// Used by the privacy notice to name the real self-service hide prefix
// instead of hardcoding one. An empty result means the deployment offers no
// prefix-based hiding, and the page must not claim it does.
func (c *Config) ActiveHiddenNamePrefixes() []string {
	prefixes := c.hiddenPrefixes()
	if prefixes == nil {
		return nil
	}
	out := make([]string, 0, len(prefixes))
	for _, p := range prefixes {
		if strings.TrimSpace(p) == "" {
			continue
		}
		out = append(out, p)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// SetHiddenNamePrefixes atomically replaces HiddenNamePrefixes with the
// given slice and bumps the generation counter. Safe for concurrent use
// with IsNameHidden / HiddenNamePrefixesGeneration. Mirrors
// SetNodeBlacklist (#1629).
func (c *Config) SetHiddenNamePrefixes(prefixes []string) {
	if c == nil {
		return
	}
	cp := make([]string, len(prefixes))
	copy(cp, prefixes)
	c.HiddenNamePrefixes = cp
	c.hiddenPrefixesPtr.Store(&cp)
	c.hiddenPrefixesGen.Add(1)
}

// HiddenNamePrefixesGeneration returns a monotonic counter that increments
// on every SetHiddenNamePrefixes call. Response caches keyed per-pubkey can
// embed this value in their cache key so any prefix mutation invalidates
// prior entries on the next request — same pattern as BlacklistGeneration.
func (c *Config) HiddenNamePrefixesGeneration() uint64 {
	if c == nil {
		return 0
	}
	return c.hiddenPrefixesGen.Load()
}

// Test seams for the atomic config replacement in SaveGeoFilter (#340).
// Production always uses the os functions; tests swap them to provoke
// metadata, write and rename failures, which no portable filesystem setup can
// trigger reliably.
var (
	configCreateTemp = os.CreateTemp
	configRename     = os.Rename
	configStatFile   = func(f *os.File) (os.FileInfo, error) { return f.Stat() }
)

// ErrConfigReadOnly marks a SaveGeoFilter failure caused by the deployment
// arrangement rather than by the data: config.json or its directory cannot be
// written by this process — a read-only mount, or the server running as a
// non-root user without write access (#339). Callers report it as such
// instead of as a generic save failure.
var ErrConfigReadOnly = errors.New("config.json is read-only for the server")

// configWritesDisabled reports whether the deployment forbids the server to
// write config.json at all: the container's opt-in non-root mode (#339),
// which the entrypoint passes on to the services. There config.json belongs
// to the host or root, and the refusal must not depend on which directory a
// save would happen to resolve to (#339 review, finding 2; #422).
func configWritesDisabled() bool {
	switch os.Getenv("CORESCOPE_RUN_AS_NONROOT") {
	case "1", "true":
		return true
	}
	return false
}

// configReadOnlyErr wraps a create/rename failure in ErrConfigReadOnly when
// its cause is a permission or read-only-filesystem error.
func configReadOnlyErr(op string, err error) error {
	if errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.EROFS) {
		return fmt.Errorf("%w: %s: %w", ErrConfigReadOnly, op, err)
	}
	return fmt.Errorf("%s: %w", op, err)
}

// SaveGeoFilter writes the geo_filter section back to config.json on disk.
// Pass gf=nil to remove the filter. The rest of config.json is preserved as-is.
//
// The replacement is atomic and permission-preserving (#340). config.json can
// hold broker credentials, so a file deliberately restricted to 0600 must not
// come back 0644 just because the geo filter was edited in the UI — and a
// deliberately group-readable 0644 must not silently tighten either. Three
// properties carry that:
//
//   - The mode is read from the same descriptor the contents are read from, so
//     the bits written back belong to the bytes that were parsed. If that
//     metadata is unavailable the save fails instead of guessing a default.
//   - The replacement file is created under a unique name in the destination
//     directory via os.CreateTemp (O_EXCL), so a pre-existing config.json.tmp
//     — stale file, planted symlink or hard link to somewhere else — is never
//     opened, never written through and never removed by this function.
//   - The preserved mode is applied with an explicit chmod on our own
//     descriptor, which makes the result independent of the process umask.
//     Copying upstream's WriteFile mode argument would not do either: the mode
//     argument is ignored for a file that already exists, and it is masked by
//     the umask for one that does not.
func SaveGeoFilter(configDir string, gf *GeoFilterConfig) error {
	if configWritesDisabled() {
		return fmt.Errorf("%w: CORESCOPE_RUN_AS_NONROOT is on", ErrConfigReadOnly)
	}
	var configPath string
	for _, p := range []string{
		filepath.Join(configDir, "config.json"),
		filepath.Join(configDir, "data", "config.json"),
	} {
		if _, err := os.Stat(p); err == nil {
			configPath = p
			break
		}
	}
	if configPath == "" {
		return fmt.Errorf("config.json not found in %s", configDir)
	}
	// Resolve the selected file before creating its replacement. Containers
	// can link config.json into a persistent data directory: renaming over
	// that link would save only in the container layer and leave the mounted
	// config unchanged. Using the effective path also keeps temp + rename
	// together on the target filesystem, including relative/chained links.
	resolvedPath, err := filepath.EvalSymlinks(configPath)
	if err != nil {
		return fmt.Errorf("resolve config: %w", err)
	}
	configPath = resolvedPath

	src, err := os.Open(configPath)
	if err != nil {
		return fmt.Errorf("read config: %w", err)
	}
	info, err := configStatFile(src)
	if err != nil {
		src.Close()
		return fmt.Errorf("stat config: %w", err)
	}
	mode := info.Mode().Perm()
	data, err := io.ReadAll(src)
	if cerr := src.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("read config: %w", err)
	}

	// Parse as a raw map so non-struct fields (_comment, etc.) are preserved.
	var raw map[string]interface{}
	if err := json.Unmarshal(data, &raw); err != nil {
		return fmt.Errorf("parse config: %w", err)
	}

	if gf == nil || len(gf.Polygon) == 0 {
		delete(raw, "geo_filter")
	} else {
		// Round-trip through JSON to get a plain interface{} value.
		b, _ := json.Marshal(gf)
		var v interface{}
		_ = json.Unmarshal(b, &v)
		raw["geo_filter"] = v
	}

	out, err := json.MarshalIndent(raw, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal config: %w", err)
	}
	out = append(out, '\n')

	// Atomic write: unique temp file in the destination directory + rename.
	tmpFile, err := configCreateTemp(filepath.Dir(configPath), filepath.Base(configPath)+".*.tmp")
	if err != nil {
		return configReadOnlyErr("create temp config", err)
	}
	tmpName := tmpFile.Name()
	renamed := false
	defer func() {
		if renamed {
			return
		}
		// Only ever our own uniquely named file; a pre-existing
		// config.json.tmp is left alone.
		tmpFile.Close()
		os.Remove(tmpName)
	}()

	if err := tmpFile.Chmod(mode); err != nil {
		return fmt.Errorf("chmod temp config: %w", err)
	}
	preserveConfigOwner(tmpFile, info)
	if _, err := tmpFile.Write(out); err != nil {
		return fmt.Errorf("write config: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		return fmt.Errorf("sync config: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close temp config: %w", err)
	}
	if err := configRename(tmpName, configPath); err != nil {
		return configReadOnlyErr("rename config", err)
	}
	renamed = true
	return nil
}

// preserveConfigOwner best-effort carries the replaced file's uid/gid over to
// its replacement. It is a no-op in the normal case, where the saving process
// already owns the file it is rewriting — the only arrangement in which it can
// write at all once the server runs as a non-root container user (#339).
//
// It matters only for a privileged process rewriting a bind-mounted config
// owned by a host user: without the chown the file would silently become
// root-owned and the host user could no longer edit it. An unprivileged
// process cannot chown to a foreign uid, so the failure is ignored rather than
// aborting a save whose security-relevant part — the permission bits — already
// succeeded.
func preserveConfigOwner(f *os.File, want os.FileInfo) {
	wantUID, wantGID, ok := configFileOwnerIDs(want)
	if !ok {
		return
	}
	cur, err := configStatFile(f)
	if err != nil {
		return
	}
	if curUID, curGID, ok := configFileOwnerIDs(cur); ok && curUID == wantUID && curGID == wantGID {
		return
	}
	_ = f.Chown(wantUID, wantGID)
}

// obsBlacklistSet lazily builds and caches the observerBlacklist as a set for O(1) lookups.
func (c *Config) obsBlacklistSet() map[string]bool {
	c.obsBlacklistOnce.Do(func() {
		if len(c.ObserverBlacklist) == 0 {
			return
		}
		m := make(map[string]bool, len(c.ObserverBlacklist))
		for _, pk := range c.ObserverBlacklist {
			trimmed := strings.ToLower(strings.TrimSpace(pk))
			if trimmed != "" {
				m[trimmed] = true
			}
		}
		c.obsBlacklistSetCached = m
	})
	return c.obsBlacklistSetCached
}

// IsObserverBlacklisted returns true if the given observer ID is in the observerBlacklist.
func (c *Config) IsObserverBlacklisted(id string) bool {
	if c == nil || len(c.ObserverBlacklist) == 0 {
		return false
	}
	return c.obsBlacklistSet()[strings.ToLower(strings.TrimSpace(id))]
}

// AnalyticsConfig controls steady-state background recompute of
// analytics endpoints (issue #1240).
//
// DefaultIntervalSeconds applies to every endpoint that does not have
// an explicit per-endpoint override in RecomputeIntervalSeconds. The
// project default is 300 (5 minutes): the operator's guiding principle
// is "serving slightly stale data quickly is better than real-time
// data slowly." Lower values give fresher data at higher CPU cost.
//
// RecomputeIntervalSeconds keys (all optional):
//
//	topology, rf, distance, channels, hashCollisions, hashSizes, roles, observersClockSkew, nodesClockSkew,
//	advertIntervals (#245 M2)
type AnalyticsConfig struct {
	DefaultIntervalSeconds   int            `json:"defaultIntervalSeconds,omitempty"`
	RecomputeIntervalSeconds map[string]int `json:"recomputeIntervalSeconds,omitempty"`
	// PauseWhenIdle (#492) skips a scheduled recompute when nothing read
	// that endpoint's default snapshot since the previous recompute. The
	// first read after a pause is served the existing snapshot at once
	// (it can be older than the interval and is marked stale in the
	// X-Analytics-Snapshot header) and wakes one refresh. Off by default:
	// every endpoint recomputes on its interval whether read or not.
	PauseWhenIdle bool `json:"pauseWhenIdle,omitempty"`
	// LoRaPreset is the assumed PHY preset used by the relay-airtime-share
	// metric to compute true Time-on-Air (issue #1768). Defaults to the
	// EU MeshCore deployment: 869.6 MHz / BW 62.5 kHz / SF 8 / CR 4/5.
	// freq is informational only and surfaces in the analytics caption.
	LoRaPreset *LoRaPresetConfig `json:"loraPreset,omitempty"`
	// AirtimeGroups is Analytics › Airtime's "Where the airtime goes"
	// (#1966, airtime_groups.go): on by default, with the thresholds for
	// pairs that ask often and adverts beyond a number a day.
	AirtimeGroups *AirtimeGroupsConfig `json:"airtimeGroups,omitempty"`
}

// LoRaPresetConfig is the user-facing PHY preset for ToA scoring.
// Only the four free params live here; CRC/IH/DE are firmware-fixed
// in internal/lora and intentionally not surfaced as config.
type LoRaPresetConfig struct {
	FreqHz float64 `json:"freq,omitempty"` // e.g. 869.6e6
	BWkHz  float64 `json:"bw,omitempty"`   // e.g. 62.5
	SF     int     `json:"sf,omitempty"`   // e.g. 8
	CR     int     `json:"cr,omitempty"`   // 5..8 (denominator suffix of 4/5..4/8)
}

// AnalyticsDefaultRecomputeInterval returns the configured default
// recompute interval, or 5 minutes if unset/invalid.
func (c *Config) AnalyticsDefaultRecomputeInterval() time.Duration {
	if c != nil && c.Analytics != nil && c.Analytics.DefaultIntervalSeconds > 0 {
		return time.Duration(c.Analytics.DefaultIntervalSeconds) * time.Second
	}
	return 5 * time.Minute
}

// AnalyticsPauseWhenIdle reports whether idle analytics recomputes are
// skipped (#492). False for a nil config or an absent analytics block.
func (c *Config) AnalyticsPauseWhenIdle() bool {
	return c != nil && c.Analytics != nil && c.Analytics.PauseWhenIdle
}

// AnalyticsRecomputeIntervals returns the per-endpoint override map.
// Returns the zero value (all defaults) if the analytics block is
// absent or empty.
func (c *Config) AnalyticsRecomputeIntervals() AnalyticsRecomputeIntervals {
	out := AnalyticsRecomputeIntervals{PauseWhenIdle: c.AnalyticsPauseWhenIdle()}
	if c == nil || c.Analytics == nil || c.Analytics.RecomputeIntervalSeconds == nil {
		return out
	}
	get := func(key string) time.Duration {
		v, ok := c.Analytics.RecomputeIntervalSeconds[key]
		if !ok || v <= 0 {
			return 0
		}
		return time.Duration(v) * time.Second
	}
	out.Topology = get("topology")
	out.RF = get("rf")
	out.Distance = get("distance")
	out.Channels = get("channels")
	out.HashCollisions = get("hashCollisions")
	out.HashSizes = get("hashSizes")
	out.Roles = get("roles")
	out.ObserversClockSkew = get("observersClockSkew")
	out.NodesClockSkew = get("nodesClockSkew")
	out.AdvertIntervals = get("advertIntervals")
	out.DagiAreas = get("dagiAreas")
	return out
}

// RegionPlacementConfig is the optional regionPlacement block (#488 M2).
// Every field defaults to today's behaviour; the values are meant for the
// customizer in a later milestone (AGENTS.md rule 8).
type RegionPlacementConfig struct {
	// Mode is "heard" (default: a node is in every region whose observers
	// heard any of its adverts) or "placed" (direct evidence first, then
	// the capped fewest-hops fallback, else no region).
	Mode string `json:"mode,omitempty"`
	// MaxHops caps the fewest-hops fallback. Default 3, bounded to
	// 0..regionPlacementHopSlots-1.
	MaxHops *int `json:"maxHops,omitempty"`
	// LifetimeDays is the evidence window, anchored at the node's own
	// newest hearing. Default 30; 0 = no window (all retained history).
	LifetimeDays *int `json:"lifetimeDays,omitempty"`
	// PersistSpanHours turns on the transient-region rule: direct regions
	// whose evidence spans less than this are dropped when another direct
	// region's evidence spans at least this. Default 0 = off (deferred).
	PersistSpanHours *int `json:"persistSpanHours,omitempty"`
}

// Upper bounds that keep time.Duration from overflowing (it holds about
// 106,751 days): 100 years of lifetime, and the same span in hours.
const (
	regionPlacementMaxLifetimeDays     = 36500
	regionPlacementMaxPersistSpanHours = regionPlacementMaxLifetimeDays * 24
)

// RegionPlacementSettings resolves the regionPlacement block, logging and
// replacing values it cannot use.
func (c *Config) RegionPlacementSettings() regionPlacementSettings {
	out := regionPlacementSettings{Mode: regionModeHeard, Params: defaultRegionPlacementParams}
	rp := c.RegionPlacement
	if rp == nil {
		return out
	}
	switch mode := strings.ToLower(strings.TrimSpace(rp.Mode)); mode {
	case "", regionModeHeard:
	case regionModePlaced:
		out.Mode = regionModePlaced
	default:
		c.logf("[config] regionPlacement.mode %q is not heard or placed; using heard", rp.Mode)
	}
	if rp.MaxHops != nil {
		out.Params.MaxHops = min(max(*rp.MaxHops, 0), regionPlacementHopSlots-1)
		if out.Params.MaxHops != *rp.MaxHops {
			c.logf("[config] regionPlacement.maxHops %d is outside 0..%d; using %d",
				*rp.MaxHops, regionPlacementHopSlots-1, out.Params.MaxHops)
		}
	}
	if rp.LifetimeDays != nil {
		if *rp.LifetimeDays >= 0 {
			days := min(*rp.LifetimeDays, regionPlacementMaxLifetimeDays)
			if days != *rp.LifetimeDays {
				c.logf("[config] regionPlacement.lifetimeDays %d is above %d; using %d",
					*rp.LifetimeDays, regionPlacementMaxLifetimeDays, days)
			}
			out.Params.Lifetime = time.Duration(days) * 24 * time.Hour
		} else {
			c.logf("[config] regionPlacement.lifetimeDays %d is negative; using the default", *rp.LifetimeDays)
		}
	}
	if rp.PersistSpanHours != nil {
		if *rp.PersistSpanHours >= 0 {
			hours := min(*rp.PersistSpanHours, regionPlacementMaxPersistSpanHours)
			if hours != *rp.PersistSpanHours {
				c.logf("[config] regionPlacement.persistSpanHours %d is above %d; using %d",
					*rp.PersistSpanHours, regionPlacementMaxPersistSpanHours, hours)
			}
			out.Params.PersistSpan = time.Duration(hours) * time.Hour
		} else {
			c.logf("[config] regionPlacement.persistSpanHours %d is negative; using the default", *rp.PersistSpanHours)
		}
	}
	return out
}

// liftMapBlock moves c.Map[key] into *dst and deletes it from c.Map, which
// /api/config/client ships verbatim. The raw block is deleted even when it
// is malformed; *dst is then left zero (feature off) with a warning.
//
// Key lookup in c.Map is case-sensitive. A case variant (`DHM`, `Dhm`, …)
// is removed too, with a warning, but it does not fill *dst: only the
// documented spelling does, so the result never depends on which of several
// spellings map iteration meets first.
//
// gate, when not nil, returns *dst's enabled switch: once the block is
// decoded, it is set from map.<key>.enabled read by its exact-case key
// (#884), so `Enabled` cannot switch the feature on. A Config that did not
// come from LoadConfig has no c.keys and keeps the decoded value.
func liftMapBlock[T any](c *Config, key, feature string, dst *T, gate func(*T) *bool) bool {
	m := c.Map
	if m == nil {
		return false
	}
	for k := range m {
		if k != key && strings.EqualFold(k, key) {
			delete(m, k)
			log.Printf("[%s] config map.%s ignored and removed from the client config; the key must be spelled map.%s", key, k, key)
			// One line per ignored key: the exact-key reader must not
			// report the same spelling again (#888).
			if c.keys != nil {
				c.keys.Reported("map", k)
			}
		}
	}
	raw, ok := m[key]
	if !ok {
		return false
	}
	delete(m, key)
	if err := decodeMapBlock(raw, dst); err != nil {
		log.Printf("[%s] config map.%s is malformed; %s disabled", key, key, feature)
		return false
	}
	if gate != nil && c.keys != nil {
		*gate(dst) = c.keys.On("map", key, "enabled")
	}
	return true
}

// decodeMapBlock decodes a block of the free-form Map into *dst, which is
// left zero when the block is malformed.
func decodeMapBlock[T any](raw interface{}, dst *T) error {
	var zero T
	*dst = zero
	b, err := json.Marshal(raw)
	if err == nil {
		err = json.Unmarshal(b, dst)
	}
	if err != nil {
		*dst = zero
	}
	return err
}
