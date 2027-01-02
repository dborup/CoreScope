package configkey

import (
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// serverKeys and ingestorKeys are the top-level config.json keys each
// program reads, spelled exactly as it reads them (#1747). The page reads
// only what the server serves it, so its keys are server keys. Each
// program's tests check its own list against the keys it decodes and asks
// for, so a key added there and not here fails a test instead of being
// named at start as doing nothing.
var serverKeys = []string{
	"accessLog",
	"accounts",
	"analytics",
	"antennaClaims",
	"apiKey",
	"areas",
	"automaticSenders",
	"batteryThresholds",
	"branding",
	"cacheInvalidateMs",
	"cacheTTL",
	"channelPictures",
	"channelProposals",
	"clientRegions",
	"clientRxCoverage",
	"compression",
	"corsAllowedOrigins",
	"customizer",
	"dagi",
	"db",
	"dbPath",
	"debugAffinity",
	"distThresholds",
	"dutyCycleWarnPct",
	"estimatedPositions",
	"exitNodeHint",
	"externalUrls",
	"gateway",
	"geoFilterExemptNodeList",
	"geo_filter",
	"growth",
	"hashRegions",
	"hashRegionsPath",
	"healthThresholds",
	"hiddenNamePrefixes",
	"home",
	"homeArea",
	"kiosk",
	"knownChannelsRefreshMs",
	"knownChannelsUrl",
	"limits",
	"listLimits",
	"live",
	"liveMap",
	"map",
	"mapDarkTileProvider",
	"mapDefaults",
	"markerStroke",
	"maxHopDist",
	"meshguideChatsPath",
	"moments",
	"neighborGraph",
	"nodeBadges",
	"nodeBlacklist",
	"nodeColors",
	"nodes",
	"observerBlacklist",
	"observerRoleRules",
	"observerScore",
	"observersCache",
	"packetStore",
	"packetsSqlFallback",
	"perfSlowMs",
	"port",
	"prefixApi",
	"privacy",
	"radio",
	"regionGroups",
	"regionPlacement",
	"regions",
	"repeaterRequestStats",
	"resolvedPath",
	"retention",
	"roles",
	"runtime",
	"scopeCheck",
	"share",
	"silenceGroups",
	"snrThresholds",
	"theme",
	"themeDark",
	"tiles",
	"timestamps",
	"typeColors",
	"webSocket",
	"wire",
	"wsReconnectMs",
}

var ingestorKeys = []string{
	"accounts",
	"analytics",
	"antennaClaims",
	"areas",
	"channelKeys",
	"channelKeysPath",
	"channelProposals",
	"clientRegions",
	"clientRxCoverage",
	"dagi",
	"db",
	"dbPath",
	"decodeBackfill",
	"foreignAdverts",
	"gateway",
	"geo_filter",
	"hashChannels",
	"hashRegions",
	"hashRegionsPath",
	"healthThresholds",
	"hiddenNamePrefixes",
	"homeArea",
	"iataWarnIntervalSec",
	"ingestBufferSize",
	"metrics",
	"mqtt",
	"mqttSources",
	"neighborEdgeCountHalfLifeDays",
	"neighborEdgesMaxAgeDays",
	"nodeBlacklist",
	"observerBlacklist",
	"observerIATAWhitelist",
	"propagation",
	"resolvedPathBackfill",
	"retention",
	"runtime",
	"silenceGroups",
	"validateSignatures",
}

// ServerKeys returns a copy of the top-level keys the server reads.
func ServerKeys() []string { return append([]string(nil), serverKeys...) }

// IngestorKeys returns a copy of the top-level keys the ingestor reads.
func IngestorKeys() []string { return append([]string(nil), ingestorKeys...) }

// Unread returns, sorted, the top-level keys of the JSON object raw that
// neither the server nor the ingestor reads. Keys that start with
// "_comment" are notes and are left out, and so is a key that differs from
// a read key only in case: encoding/json decodes it, or Doc already reports
// it as ignored. Anything that is not a JSON object gives none.
func Unread(raw []byte) []string {
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil || len(top) == 0 {
		return nil
	}
	known := make(map[string]bool, len(serverKeys)+len(ingestorKeys))
	for _, list := range [][]string{serverKeys, ingestorKeys} {
		for _, k := range list {
			known[strings.ToLower(k)] = true
		}
	}
	var unread []string
	for k := range top {
		if !strings.HasPrefix(k, "_comment") && !known[strings.ToLower(k)] {
			unread = append(unread, k)
		}
	}
	sort.Strings(unread)
	return unread
}

// maxUnreadNames and maxUnreadNameRunes keep the start-up line short: a key
// name is the operator's text and can be of any length or number.
const (
	maxUnreadNames     = 20
	maxUnreadNameRunes = 64
)

// LogUnread writes one line to logf naming the keys Unread returns, and
// nothing when there are none. It names keys, never their values: a value
// may be a token. Each name is quoted, so a line break or an escape
// character in it cannot start a second line or reach the terminal, and cut
// to maxUnreadNameRunes characters; after maxUnreadNames names the line
// gives only the count of the rest. logf may be nil.
func LogUnread(raw []byte, logf func(format string, args ...interface{})) {
	unread := Unread(raw)
	if len(unread) == 0 || logf == nil {
		return
	}
	logf("[config] top-level keys that neither the server nor the ingestor reads, so they do nothing: %s", formatUnread(unread))
}

func formatUnread(names []string) string {
	shown := names
	if len(shown) > maxUnreadNames {
		shown = shown[:maxUnreadNames]
	}
	quoted := make([]string, len(shown))
	for i, n := range shown {
		if utf8.RuneCountInString(n) > maxUnreadNameRunes {
			n = string([]rune(n)[:maxUnreadNameRunes-1]) + "…"
		}
		quoted[i] = strconv.Quote(n)
	}
	line := strings.Join(quoted, ", ")
	if rest := len(names) - len(shown); rest > 0 {
		line += " and " + strconv.Itoa(rest) + " more"
	}
	return line
}
