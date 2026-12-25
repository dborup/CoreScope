package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"sync"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
	"github.com/meshcore-analyzer/configkey"
	"github.com/meshcore-analyzer/dbconfig"
	"github.com/meshcore-analyzer/gateway"
	"github.com/meshcore-analyzer/geofilter"
	"github.com/meshcore-analyzer/lora"
)

// MQTTSource represents a single MQTT broker connection.
type MQTTSource struct {
	Name               string   `json:"name"`
	Broker             string   `json:"broker"`
	Username           string   `json:"username,omitempty"`
	Password           string   `json:"password,omitempty"`
	RejectUnauthorized *bool    `json:"rejectUnauthorized,omitempty"`
	Topics             []string `json:"topics"`
	IATAFilter         []string `json:"iataFilter,omitempty"`
	ConnectTimeoutSec  int      `json:"connectTimeoutSec,omitempty"`
	Region             string   `json:"region,omitempty"`
	// ClientID is the MQTT client ID, used verbatim; it must be unique among
	// the broker's concurrent clients. Empty: generated per client (#118,
	// see mqtt_client_id.go).
	ClientID string `json:"clientId,omitempty"`
}

// ConnectTimeoutOrDefault returns the per-source connect timeout in seconds,
// or 30 if not set (matching the WaitTimeout default from #926).
func (s MQTTSource) ConnectTimeoutOrDefault() int {
	if s.ConnectTimeoutSec > 0 {
		return s.ConnectTimeoutSec
	}
	return 30
}

// MQTTLegacy is the old single-broker config format.
type MQTTLegacy struct {
	Broker string `json:"broker"`
	Topic  string `json:"topic"`
}

// DagiConfig mirrors the server's geographic classification switch.
type DagiConfig struct {
	Enabled *bool `json:"enabled,omitempty"`
}

// Config holds the ingestor configuration, compatible with the Node.js config.json format.
type Config struct {
	HomeArea    string                      `json:"homeArea,omitempty"`
	Areas       map[string]geofilter.Config `json:"areas,omitempty"`
	Dagi        *DagiConfig                 `json:"dagi,omitempty"`
	DBPath      string                      `json:"dbPath"`
	MQTT        *MQTTLegacy                 `json:"mqtt,omitempty"`
	MQTTSources []MQTTSource                `json:"mqttSources,omitempty"`
	// sourcesDefaulted records that MQTTSources came from LoadConfig's
	// built-in mqtt://localhost:1883 fallback rather than from config.json,
	// the legacy mqtt block or MQTT_BROKER. CheckBrokerSources needs the
	// distinction: in external-broker mode "the operator configured
	// localhost" and "nothing was configured at all" call for different
	// advice. Unexported so it stays out of any JSON round-trip.
	sourcesDefaulted   bool
	ChannelKeysPath    string                  `json:"channelKeysPath,omitempty"`
	ChannelKeys        map[string]string       `json:"channelKeys,omitempty"`
	HashChannels       []string                `json:"hashChannels,omitempty"`
	HashRegions        []string                `json:"hashRegions,omitempty"`
	Retention          *RetentionConfig        `json:"retention,omitempty"`
	Analytics          *IngestAnalyticsConfig  `json:"analytics,omitempty"`
	Metrics            *MetricsConfig          `json:"metrics,omitempty"`
	Runtime            *RuntimeConfig          `json:"runtime,omitempty"`
	ClientRxCoverage   *ClientRxCoverageConfig `json:"clientRxCoverage,omitempty"`
	ClientRegions      *ClientRegionsConfig    `json:"clientRegions,omitempty"`
	GeoFilter          *GeoFilterConfig        `json:"geo_filter,omitempty"`
	ForeignAdverts     *ForeignAdvertConfig    `json:"foreignAdverts,omitempty"`
	ValidateSignatures *bool                   `json:"validateSignatures,omitempty"`
	DB                 *DBConfig               `json:"db,omitempty"`

	// Propagation holds the ingestor side of the Propagation detector's
	// inputs: peerNodeSources, the peer CoreScope instances whose node
	// lists are fetched into peer_nodes (#1226 M3a). Off and empty by
	// default, so no network traffic happens unless it is configured.
	// See peer_nodes.go.
	Propagation *PropagationConfig `json:"propagation,omitempty"`

	// HashRegionsPath optionally points at a JSON array of region-scope
	// names merged with the inline HashRegions list above (#360). A real
	// deployment configures ~1100 regions: a large, machine-maintained
	// block sitting in the middle of hand-edited settings, which this
	// moves out without changing the inline format for anyone else.
	// Env override: HASH_REGIONS_PATH. A relative path resolves against
	// the directory holding this config file, so the server resolves the
	// same path to the same file. Only read when set — there is no
	// auto-discovered default. See internal/regions.Load.
	HashRegionsPath string `json:"hashRegionsPath,omitempty"`

	// ObserverIATAWhitelist restricts which observer IATA regions are processed.
	// When non-empty, only observers whose IATA code (from the MQTT topic) matches
	// one of these entries are accepted. Case-insensitive. An empty list means all
	// IATA codes are allowed. This applies globally, unlike the per-source iataFilter.
	ObserverIATAWhitelist []string `json:"observerIATAWhitelist,omitempty"`

	// obsIATAWhitelistCached is the lazily-built uppercase set for O(1) lookups.
	obsIATAWhitelistCached map[string]bool
	obsIATAWhitelistOnce   sync.Once

	// IATAWarnIntervalSec is how often a region dropped by
	// ObserverIATAWhitelist is re-logged while it keeps arriving (#110).
	// 0 or less means the default, 6 hours; larger than 86400 (24 hours)
	// is capped at 86400. See iata_drop_warn.go.
	IATAWarnIntervalSec int `json:"iataWarnIntervalSec,omitempty"`

	// iataDropWarn is the bounded per-region throttle for that warning.
	iataDropWarn iataDropThrottle

	// clientRxSrcDrop is the per-source throttle for the client-RX source
	// allowlist drop warning (#265). See client_rx_sources.go.
	clientRxSrcDrop clientRxSourceDropThrottle

	// ObserverBlacklist is a list of observer public keys to drop at ingest.
	// Messages from blacklisted observers are silently discarded — no DB writes,
	// no UpsertObserver, no observations, no metrics.
	ObserverBlacklist []string `json:"observerBlacklist,omitempty"`

	// HiddenNamePrefixes and HealthThresholds are the server's config.json
	// keys, read here only for the daily owner snapshot (#1114 M4b), so its
	// coverage hides and counts nodes by the server's rules (it also reads
	// NodeBlacklist below).
	HiddenNamePrefixes []string                    `json:"hiddenNamePrefixes,omitempty"`
	HealthThresholds   *ownertrend.ThresholdConfig `json:"healthThresholds,omitempty"`

	// obsBlacklistSetCached is the lazily-built lowercase set for O(1) lookups.
	obsBlacklistSetCached map[string]bool
	obsBlacklistOnce      sync.Once

	// NodeBlacklist is the server's nodeBlacklist, read from the same
	// config. The ingestor uses it only to refuse adding a blacklisted
	// companion to an owner account at the moment the add is proven
	// (#1129), so a key blacklisted after its add code was issued is
	// never added. The daily owner snapshot (#1114 M4b) hides these
	// nodes too.
	NodeBlacklist []string `json:"nodeBlacklist,omitempty"`

	nodeBlacklistSetCached map[string]bool
	nodeBlacklistOnce      sync.Once

	// NeighborEdgesMaxAgeDays controls neighbor_edges row retention
	// (#1287 — moved from cmd/server). 0 = default 5.
	NeighborEdgesMaxAgeDays int `json:"neighborEdgesMaxAgeDays,omitempty"`

	// NeighborEdgeCountHalfLifeDays is the half-life of neighbor_edges.count
	// (#544, neighbor_edge_decay.go). Opt-in: 0 / unset / negative = decay
	// disabled (counts only ever grow, the pre-#544 behaviour). Decay is
	// irreversible: disabling it again does not restore decayed counts.
	NeighborEdgeCountHalfLifeDays int `json:"neighborEdgeCountHalfLifeDays,omitempty"`

	// IngestBufferSize caps the in-memory queue (number of MQTT messages) held
	// while the single SQLite writer is blocked by startup migrations/prunes
	// (#1608). Received messages are drained once the write path is ready.
	// 0 / unset => default. Bounded memory.
	IngestBufferSize int `json:"ingestBufferSize,omitempty"`

	// ChannelProposals: limits for publicly suggested hashtag channels
	// (internal/channelregistry). Approved channels are always loaded into
	// the channel keys, whether or not new submissions are enabled.
	ChannelProposals *channelregistry.Config `json:"channelProposals,omitempty"`

	// AntennaClaims: limits and the auto-approval switch for owner
	// antenna-height claims (#789 M2a). The same block is read by the server.
	AntennaClaims *antennaclaim.Config `json:"antennaClaims,omitempty"`

	// Accounts: owner accounts signed in with a companion (#1018 M1). The
	// same block is read by the server; this process creates the session
	// key file when accounts.enabled is set.
	Accounts *account.Config `json:"accounts,omitempty"`

	// Gateway: the downlink that sends a signed-in account's packet through
	// an opted-in observer (docs/specs/gateway-downlink.md). The same block
	// is read by the server. Off unless gateway.enabled and accounts.enabled.
	Gateway *gateway.Config `json:"gateway,omitempty"`

	// ResolvedPathBackfill tunes the start-up re-resolution of NULL
	// observations.resolved_path rows (#188, resolved_path_backfill.go).
	ResolvedPathBackfill *ResolvedPathBackfillConfig `json:"resolvedPathBackfill,omitempty"`

	// DecodeBackfill tunes the re-decoding of historical rows after the
	// effective channel/region key set grows (#380, decode_backfill.go).
	DecodeBackfill *DecodeBackfillConfig `json:"decodeBackfill,omitempty"`

	// SilenceGroups is the hidden trial log of likely power cuts (#1389 M1,
	// silence_trial.go). Off unless silenceGroups.enabled is a canonical
	// true; read it through SilenceTrialSettings.
	SilenceGroups *silencetrial.Settings `json:"silenceGroups,omitempty"`
}

// NeighborEdgesDaysOrDefault returns the configured pruning window or 5.
func (c *Config) NeighborEdgesDaysOrDefault() int {
	if c == nil || c.NeighborEdgesMaxAgeDays <= 0 {
		return 5
	}
	return c.NeighborEdgesMaxAgeDays
}

// NeighborEdgeCountHalfLifeDaysOrDefault returns the count half-life in days,
// or 0 when decay is disabled, which is the default. Decay stays opt-in until
// its effect on hop disambiguation has been measured on real data (PR #574
// review; scripts/neighbor-edge-decay-replay.sh).
func (c *Config) NeighborEdgeCountHalfLifeDaysOrDefault() int {
	if c == nil || c.NeighborEdgeCountHalfLifeDays < 0 {
		return 0
	}
	return c.NeighborEdgeCountHalfLifeDays
}

// IngestBufferSizeOrDefault returns the ingest buffer capacity. Default 50000:
// at typical mesh rates (~1-2 msg/s) that is many minutes of headroom while a
// startup migration holds the writer; each queued item is a small closure, so
// worst-case memory stays in the tens of MB.
func (c *Config) IngestBufferSizeOrDefault() int {
	if c.IngestBufferSize > 0 {
		return c.IngestBufferSize
	}
	return 50000
}

// GeoFilterConfig is an alias for the shared geofilter.Config type.
type GeoFilterConfig = geofilter.Config

// ForeignAdvertConfig controls how the ingestor handles ADVERTs whose GPS lies
// outside the configured geofilter polygon (#730). Modes:
//   - "flag" (default): store the advert/node and tag it foreign for visibility.
//   - "drop":           silently discard the advert (legacy behavior).
type ForeignAdvertConfig struct {
	Mode string `json:"mode,omitempty"`
}

// IsDropMode reports whether the foreign-advert config is set to "drop".
// Defaults to false ("flag" mode) when nil or unset.
func (f *ForeignAdvertConfig) IsDropMode() bool {
	if f == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(f.Mode), "drop")
}

// ClientRxCoverageConfig controls the opt-in mobile client-RX coverage feature.
type ClientRxCoverageConfig struct {
	Enabled bool `json:"enabled"`

	// Sources optionally restricts which MQTT sources may contribute client RX
	// coverage, by mqttSources[].name (#265). Trust in meshcore/client/... rests
	// entirely on the broker binding the topic pubkey to the publisher, so on an
	// instance that also reads a broker without that binding the namespace must
	// be accepted from the trusted source only.
	//
	// Absent or empty (or only blank entries) means every source is accepted,
	// which keeps the upstream-compatible default. See ClientRxSourceAllowed.
	Sources []string `json:"sources,omitempty"`
}

// ClientRxCoverageEnabled reports whether the opt-in mobile client-RX coverage
// feature is on. Absent/nil ⇒ off (the safe default).
func (c *Config) ClientRxCoverageEnabled() bool {
	return c.ClientRxCoverage != nil && c.ClientRxCoverage.Enabled
}

// ClientRxCoverageSources returns the configured client-RX source allowlist
// with blank entries dropped. An empty result means "no restriction".
func (c *Config) ClientRxCoverageSources() []string {
	if c == nil || c.ClientRxCoverage == nil || len(c.ClientRxCoverage.Sources) == 0 {
		return nil
	}
	out := make([]string, 0, len(c.ClientRxCoverage.Sources))
	for _, name := range c.ClientRxCoverage.Sources {
		if name = strings.TrimSpace(name); name != "" {
			out = append(out, name)
		}
	}
	return out
}

// ClientRxSourceAllowed reports whether client RX coverage arriving on the MQTT
// source called name may be handled (#265). Matching is against
// mqttSources[].name, trimmed and case-insensitive (as elsewhere in this config).
//
// With no allowlist configured every source is allowed — unchanged behaviour.
// With one configured a source that is not on it is rejected, including a source
// with no name (which cannot be listed, so it cannot be trusted).
//
// The list is scanned linearly: it is bounded by the number of configured MQTT
// sources (a handful), so a set would cost more than it saves.
func (c *Config) ClientRxSourceAllowed(name string) bool {
	allow := c.ClientRxCoverageSources()
	if len(allow) == 0 {
		return true
	}
	name = strings.TrimSpace(name)
	for _, a := range allow {
		if strings.EqualFold(a, name) {
			return true
		}
	}
	return false
}

// ClientRegionsConfig gates the opt-in declared-region reports on
// meshcore/client/{pubkey}/regions (#126, docs/client-regions.md). It is a
// gate of its own, independent of clientRxCoverage; the coverage source
// allowlist (clientRxCoverage.sources) still governs the whole client
// namespace.
type ClientRegionsConfig struct {
	Enabled bool `json:"enabled"`
}

// ClientRegionsEnabled reports whether declared-region reports are stored.
// Nil config or absent section ⇒ off.
func (c *Config) ClientRegionsEnabled() bool {
	return c != nil && c.ClientRegions != nil && c.ClientRegions.Enabled
}

// RetentionConfig controls how long stale nodes are kept before being moved to inactive_nodes.
type RetentionConfig struct {
	NodeDays     int `json:"nodeDays"`
	ObserverDays int `json:"observerDays"`
	MetricsDays  int `json:"metricsDays"`
	// PacketDays is the retention window for transmissions (#1283).
	// Ownership moved from cmd/server to cmd/ingestor; 0 disables.
	PacketDays int `json:"packetDays"`
	// ChannelDays keeps channel messages (GRP_TXT) and their observations
	// until they are this many days old, when longer than PacketDays (#296).
	// 0, or a value not longer than PacketDays, leaves them on PacketDays.
	ChannelDays int `json:"channelDays"`
	// ClientRxDays is the retention window (by rx_at) for mobile client-RX
	// coverage rows in client_receptions / client_observers; 0 disables. Bounds
	// the table the opt-in coverage feature would otherwise grow without limit.
	ClientRxDays int `json:"clientRxDays"`
	// ClientRegionsDays is the window (by reported_at) for
	// client_declared_regions; unset or 0 follows ClientRxDays, then
	// defaultClientRegionsDays. See ClientRegionsDays.
	ClientRegionsDays int `json:"clientRegionsDays"`
	// The opt-in windows below cover the tables nothing else prunes (#329);
	// 0 disables each. See TableRetention.
	InactiveNodeDays  int `json:"inactiveNodeDays"`
	NodeChangeDays    int `json:"nodeChangeDays"`
	ObserverPurgeDays int `json:"observerPurgeDays"`
	// OwnerSnapshotDays keeps the daily owner snapshots (#1114 M4b) for
	// this many days; 0 or unset keeps defaultOwnerSnapshotDays (730).
	OwnerSnapshotDays int `json:"ownerSnapshotDays"`
}

// TableRetention holds the opt-in retention windows, in days, of the tables
// nothing else prunes (#329). 0 disables a window, so an instance that sets
// none of them keeps every row, as before. ping_triggers has no window and is
// kept forever: the all-time Ping Scores records join it with the history
// sidecar (#349, #241).
type TableRetention struct {
	// InactiveNodeDays deletes inactive_nodes rows whose last advert is
	// older, once the node has not come back.
	InactiveNodeDays int
	// NodeChangeDays deletes node_changes rows detected longer ago.
	NodeChangeDays int
	// ObserverPurgeDays hard-deletes observers that observerDays already
	// soft-deleted, once nothing still references them (upstream#1886).
	ObserverPurgeDays int
}

// Enabled reports whether any window is set.
func (r TableRetention) Enabled() bool {
	return r.InactiveNodeDays > 0 || r.NodeChangeDays > 0 || r.ObserverPurgeDays > 0
}

// TableRetention returns the configured opt-in table retention windows,
// with unset and negative values as 0 (disabled).
func (c *Config) TableRetention() TableRetention {
	if c.Retention == nil {
		return TableRetention{}
	}
	return TableRetention{
		InactiveNodeDays:  max(c.Retention.InactiveNodeDays, 0),
		NodeChangeDays:    max(c.Retention.NodeChangeDays, 0),
		ObserverPurgeDays: max(c.Retention.ObserverPurgeDays, 0),
	}
}

// IngestAnalyticsConfig is the part of the server's analytics block the
// ingestor reads: the LoRa preset's SF, the network SF of observer_daily's
// margin (#1397 M5).
type IngestAnalyticsConfig struct {
	LoRaPreset *IngestLoRaPreset `json:"loraPreset,omitempty"`
}

// IngestLoRaPreset is analytics.loraPreset's spreading factor; the server
// reads the whole preset (cmd/server LoRaPresetConfig).
type IngestLoRaPreset struct {
	SF int `json:"sf,omitempty"`
}

// NetworkSF returns analytics.loraPreset.sf, or lora.DefaultSF when it is
// unset, and when it is outside 6..12 with a warning, as the server's
// resolveLoRaPreset does.
func (c *Config) NetworkSF() int {
	if c == nil || c.Analytics == nil || c.Analytics.LoRaPreset == nil || c.Analytics.LoRaPreset.SF == 0 {
		return lora.DefaultSF
	}
	sf := c.Analytics.LoRaPreset.SF
	if sf < 6 || sf > 12 {
		log.Printf("[analytics.loraPreset] WARN: sf=%d out of range [6,12], using default sf=%d", sf, lora.DefaultSF)
		return lora.DefaultSF
	}
	return sf
}

// PacketDaysOrZero returns the configured retention.packetDays or 0
// (disabled) if not set.
func (c *Config) PacketDaysOrZero() int {
	if c.Retention != nil && c.Retention.PacketDays > 0 {
		return c.Retention.PacketDays
	}
	return 0
}

// ChannelDaysOrZero returns the configured retention.channelDays or 0
// (channel messages follow packetDays) if not set.
func (c *Config) ChannelDaysOrZero() int {
	if c.Retention != nil && c.Retention.ChannelDays > 0 {
		return c.Retention.ChannelDays
	}
	return 0
}

// ClientRxDaysOrZero returns the configured retention.clientRxDays or 0
// (disabled) if not set.
func (c *Config) ClientRxDaysOrZero() int {
	if c.Retention != nil && c.Retention.ClientRxDays > 0 {
		return c.Retention.ClientRxDays
	}
	return 0
}

// defaultClientRegionsDays bounds client_declared_regions when neither
// retention.clientRegionsDays nor retention.clientRxDays is set.
const defaultClientRegionsDays = 30

// ClientRegionsDays returns the retention window of client_declared_regions:
// retention.clientRegionsDays, else retention.clientRxDays (the window of the
// other client-RX data), else defaultClientRegionsDays. Never 0: the table is
// always bounded, and the same window rejects expired reports at ingest.
func (c *Config) ClientRegionsDays() int {
	if c != nil && c.Retention != nil {
		if c.Retention.ClientRegionsDays > 0 {
			return c.Retention.ClientRegionsDays
		}
		if c.Retention.ClientRxDays > 0 {
			return c.Retention.ClientRxDays
		}
	}
	return defaultClientRegionsDays
}

// MetricsConfig controls observer metrics collection.
type MetricsConfig struct {
	SampleIntervalSec int `json:"sampleIntervalSec"`
}

// RuntimeConfig holds Go runtime tuning knobs (#1010).
type RuntimeConfig struct {
	// MaxMemoryMB is the soft memory limit (GOMEMLIMIT) in MiB applied via
	// runtime/debug.SetMemoryLimit at startup. The GOMEMLIMIT environment
	// variable, when set, takes precedence over this value. 0/unset means
	// no limit is applied and default Go runtime behavior is preserved.
	MaxMemoryMB int `json:"maxMemoryMB"`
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

// ShouldValidateSignatures returns true (default) unless explicitly disabled.
func (c *Config) ShouldValidateSignatures() bool {
	if c.ValidateSignatures != nil {
		return *c.ValidateSignatures
	}
	return true
}

// MetricsSampleInterval returns the configured sample interval or 300s default.
func (c *Config) MetricsSampleInterval() int {
	if c.Metrics != nil && c.Metrics.SampleIntervalSec > 0 {
		return c.Metrics.SampleIntervalSec
	}
	return 300
}

// MetricsRetentionDays returns configured metrics retention or 30 days default.
func (c *Config) MetricsRetentionDays() int {
	if c.Retention != nil && c.Retention.MetricsDays > 0 {
		return c.Retention.MetricsDays
	}
	return 30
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

// IsObserverBlacklisted returns true if the given observer ID is in the observerBlacklist.
func (c *Config) IsObserverBlacklisted(id string) bool {
	if c == nil || len(c.ObserverBlacklist) == 0 {
		return false
	}
	c.obsBlacklistOnce.Do(func() { c.obsBlacklistSetCached = keySet(c.ObserverBlacklist) })
	return c.obsBlacklistSetCached[normalizeKey(id)]
}

// IsNodeBlacklisted returns true if the given public key is in the
// nodeBlacklist (#1129: a blacklisted companion is never added to an account).
func (c *Config) IsNodeBlacklisted(pubkey string) bool {
	if c == nil || len(c.NodeBlacklist) == 0 {
		return false
	}
	c.nodeBlacklistOnce.Do(func() { c.nodeBlacklistSetCached = keySet(c.NodeBlacklist) })
	return c.nodeBlacklistSetCached[normalizeKey(pubkey)]
}

func normalizeKey(k string) string { return strings.ToLower(strings.TrimSpace(k)) }

// keySet is the lowercase, trimmed set of keys, blanks dropped.
func keySet(keys []string) map[string]bool {
	m := make(map[string]bool, len(keys))
	for _, k := range keys {
		if k = normalizeKey(k); k != "" {
			m[k] = true
		}
	}
	return m
}

// IsObserverIATAAllowed returns true if the given IATA code is permitted.
// When ObserverIATAWhitelist is empty, all codes are allowed.
func (c *Config) IsObserverIATAAllowed(iata string) bool {
	if c == nil || len(c.ObserverIATAWhitelist) == 0 {
		return true
	}
	c.obsIATAWhitelistOnce.Do(func() {
		m := make(map[string]bool, len(c.ObserverIATAWhitelist))
		for _, code := range c.ObserverIATAWhitelist {
			trimmed := strings.ToUpper(strings.TrimSpace(code))
			if trimmed != "" {
				m[trimmed] = true
			}
		}
		c.obsIATAWhitelistCached = m
	})
	return c.obsIATAWhitelistCached[strings.ToUpper(strings.TrimSpace(iata))]
}

// dailyGeoSection lets the daily-directory reporting options fail independently
// of the ingestor's startup-critical settings. Decode repeated keys just as
// encoding/json did for the typed field (including merging area maps), but do
// not publish a partially decoded section if any of its values had a bad type.
type dailyGeoSection[T any] struct {
	value   T
	invalid bool
}

func (s *dailyGeoSection[T]) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &s.value); err != nil {
		s.invalid = true
	}
	return nil
}

func (s dailyGeoSection[T]) valueOrAbsent(name string) T {
	if s.invalid {
		log.Printf("[config] %s is ignored: invalid section type or member type", name)
		var absent T
		return absent
	}
	return s.value
}

// readDailyDagi reads only canonical keys, as the server does. In particular a
// malformed case variant must not override a valid exact-case enabled gate.
func readDailyDagi(keys *configkey.Doc) *DagiConfig {
	raw := keys.Get("dagi")
	if raw == nil {
		return nil
	}
	var section map[string]json.RawMessage
	if err := json.Unmarshal(raw, &section); err != nil {
		log.Printf("[config] dagi is ignored: expected an object")
		return nil
	}
	if section == nil { // null is an absent section
		return nil
	}
	enabled := keys.Bool("dagi", "enabled")
	if enabled == nil && keys.Get("dagi", "enabled") != nil {
		log.Printf("[config] dagi is ignored: enabled has an invalid type")
		return nil
	}
	return &DagiConfig{Enabled: enabled}
}

// applyGates reads the opt-in gates by their canonical, exact-case keys
// only, the same way as the server reads them (#884, #888).
func (cfg *Config) applyGates(keys *configkey.Doc) {
	cfg.AntennaClaims.ApplyGates(keys.On)
	cfg.AntennaClaims.ApplyPhotoGate(keys.Bool)
	cfg.Accounts.ApplyGates(keys.On)
	cfg.Gateway.ApplyGates(keys.On)
	cfg.ChannelProposals.ApplyGates(keys.On)
	if cfg.ClientRxCoverage != nil {
		cfg.ClientRxCoverage.Enabled = keys.On("clientRxCoverage", "enabled")
	}
	if cfg.ClientRegions != nil {
		cfg.ClientRegions.Enabled = keys.On("clientRegions", "enabled")
	}
	// Always asked, so a variant spelling is warned about even
	// without a canonical section.
	on := keys.On("silenceGroups", "enabled")
	if cfg.SilenceGroups != nil || on {
		if cfg.SilenceGroups == nil {
			cfg.SilenceGroups = &silencetrial.Settings{}
		}
		cfg.SilenceGroups.Enabled = on
		cfg.SilenceGroups.Normalize(log.Printf)
	}
}

// LoadConfig reads configuration from a JSON file, with env var overrides.
// If the config file does not exist, sensible defaults are used (zero-config startup).
func LoadConfig(path string) (*Config, error) {
	var cfg Config

	data, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("reading config %s: %w", path, err)
		}
		// Config file doesn't exist — use defaults (zero-config mode)
		log.Printf("config file %s not found, using sensible defaults", path)
	} else {
		// Shadow only the three reporting sections. Syntax errors and type
		// errors in ordinary ingest settings are still fatal as before.
		decoded := struct {
			*Config
			Dagi     json.RawMessage                              `json:"dagi"`
			Areas    dailyGeoSection[map[string]geofilter.Config] `json:"areas"`
			HomeArea dailyGeoSection[string]                      `json:"homeArea"`
		}{Config: &cfg}
		if err := json.Unmarshal(data, &decoded); err != nil {
			return nil, fmt.Errorf("parsing config %s: %s%w", path, configErrorPlace(err, data), err)
		}
		// The opt-in gates take their canonical, exact-case keys only,
		// read the same way as the server reads them (#884, #888).
		keys := configkey.New(data, log.Printf)
		cfg.Dagi = readDailyDagi(keys)
		cfg.Areas = decoded.Areas.valueOrAbsent("areas")
		cfg.HomeArea = decoded.HomeArea.valueOrAbsent("homeArea")
		cfg.applyGates(keys)
		// #1747: name the top-level keys nothing reads. Never fatal.
		configkey.LogUnread(data, log.Printf)
	}

	// Env var overrides
	if v := os.Getenv("DB_PATH"); v != "" {
		cfg.DBPath = v
	}
	if v := os.Getenv("MQTT_BROKER"); v != "" {
		// Single broker from env — create a source
		topic := os.Getenv("MQTT_TOPIC")
		if topic == "" {
			topic = "meshcore/#"
		}
		cfg.MQTTSources = []MQTTSource{{
			Name:   "env",
			Broker: v,
			Topics: []string{topic},
		}}
	}

	// Default DB path
	if cfg.DBPath == "" {
		cfg.DBPath = "data/meshcore.db"
	}

	// Normalize: convert legacy single mqtt config to mqttSources
	if len(cfg.MQTTSources) == 0 && cfg.MQTT != nil && cfg.MQTT.Broker != "" {
		cfg.MQTTSources = []MQTTSource{{
			Name:   "default",
			Broker: cfg.MQTT.Broker,
			Topics: []string{cfg.MQTT.Topic, "meshcore/#"},
		}}
	}

	// Default MQTT source: connect to localhost broker when no sources configured
	if len(cfg.MQTTSources) == 0 {
		cfg.MQTTSources = []MQTTSource{{
			Name:   "local",
			Broker: "mqtt://localhost:1883",
			Topics: []string{"meshcore/#"},
		}}
		cfg.sourcesDefaulted = true
		log.Printf("no MQTT sources configured, defaulting to mqtt://localhost:1883")
	}

	return &cfg, nil
}

// ResolvedSources returns the final list of MQTT sources to connect to.
//
// Scheme mapping:
//
//	mqtt://  → tcp://   (paho plain TCP)
//	mqtts:// → ssl://   (paho TLS over TCP)
//	ws://               (paho WebSocket — passed through, no mapping needed)
//	wss://              (paho WebSocket TLS — passed through, no mapping needed)
func (c *Config) ResolvedSources() []MQTTSource {
	for i := range c.MQTTSources {
		// paho uses tcp:// and ssl:// for plain MQTT; ws:// and wss:// are accepted natively.
		b := c.MQTTSources[i].Broker
		if strings.HasPrefix(b, "mqtt://") {
			c.MQTTSources[i].Broker = "tcp://" + b[7:]
		} else if strings.HasPrefix(b, "mqtts://") {
			c.MQTTSources[i].Broker = "ssl://" + b[8:]
		}
		// ws:// and wss:// pass through unchanged — paho handles WebSocket
		// connections natively via gorilla/websocket.
	}
	return c.MQTTSources
}

// SilenceTrialSettings is the trial log's settings (#1389 M1): off with the
// defaults when config.json has no silenceGroups section.
func (c *Config) SilenceTrialSettings() silencetrial.Settings {
	if c == nil || c.SilenceGroups == nil {
		return silencetrial.Defaults()
	}
	return *c.SilenceGroups
}

// configErrorPlace is "line L, column C: " for a decode error that carries
// an offset, else "" (#1736). encoding/json's own text names no place for a
// syntax error, and a config.json runs to about 1,000 lines.
func configErrorPlace(err error, data []byte) string {
	var offset int64
	var syntaxErr *json.SyntaxError
	var typeErr *json.UnmarshalTypeError
	switch {
	case errors.As(err, &syntaxErr):
		offset = syntaxErr.Offset
	case errors.As(err, &typeErr):
		offset = typeErr.Offset
	default:
		return ""
	}
	line, col := configkey.Position(data, offset)
	return fmt.Sprintf("line %d, column %d: ", line, col)
}
