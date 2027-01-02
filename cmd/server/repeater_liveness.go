package main

import (
	"context"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/lora"
	"github.com/meshcore-analyzer/regions"
)

// RepeaterRelayInfo describes whether a repeater has been observed
// relaying traffic (appearing as a path hop in non-advert packets) and
// when. This is distinct from advert-based liveness (last_seen / last_heard),
// which only proves the repeater can transmit its own adverts.
//
// See issue #662.
type RepeaterRelayInfo struct {
	// LastRelayed is the ISO-8601 timestamp of the most recent non-advert
	// packet where this pubkey appeared as a relay hop. Empty if never.
	LastRelayed string `json:"lastRelayed,omitempty"`
	// RelayActive is true if LastRelayed falls within the configured
	// activity window (default 24h).
	RelayActive bool `json:"relayActive"`
	// WindowHours is the active-window threshold actually used.
	WindowHours float64 `json:"windowHours"`
	// RelayCount1h is the count of distinct non-advert packets where this
	// pubkey appeared as a relay hop in the last 1 hour.
	RelayCount1h int `json:"relayCount1h"`
	// RelayCount24h is the count of distinct non-advert packets where this
	// pubkey appeared as a relay hop in the last 24 hours.
	RelayCount24h int `json:"relayCount24h"`
	// UnscopedRelayCount24h is the subset of RelayCount24h that were UNSCOPED
	// floods (route_type == ROUTE_TYPE_FLOOD). A well-configured repeater runs
	// `flood.max.unscoped 0` and should not forward these, so a non-trivial
	// count flags a base-config problem (consumed by the ArcScope advisor).
	UnscopedRelayCount24h int `json:"unscopedRelayCount24h"`
	// EstAirtimePct24h and EstAirtimePeakPct estimate the repeater's relay
	// duty cycle (#697): LoRa time-on-air of every packet it relayed in the
	// last 24 h, adverts included, as a percentage of 24 h and of its busiest
	// rolling hour. A lower bound: only flood packets an observer heard with
	// the repeater in the raw path count, the repeater's report of its own
	// relayed transmission included (#1895); its own adverts and
	// direct-routed traffic do not.
	EstAirtimePct24h  float64 `json:"estAirtimePct24h"`
	EstAirtimePeakPct float64 `json:"estAirtimePeakPct"`
	// TransportedScopes is the deduplicated, sorted set of region scope
	// names (transmissions.scope_name) across ALL non-advert packets in
	// which this pubkey appears as a path hop. Unlike RelayCount1h/24h this
	// is NOT time-windowed — it answers "which region scopes has this
	// repeater carried traffic for, ever (within the in-memory window)".
	// Empty/absent on schemas without scope_name (#1751).
	TransportedScopes []string `json:"transportedScopes,omitempty"`
	// TransportedScopesRecent is the subset of TransportedScopes whose
	// most recent relay falls within WindowHours — the same recency
	// window RelayActive uses. Unlike TransportedScopes (which answers
	// "ever, while still resident in memory" and can hold scopes a
	// repeater carried weeks ago), this answers "recently, and therefore
	// still trustworthy as a live signal" (map scope-filter parity
	// follow-up). Nil when WindowHours <= 0 (recency undetermined, same
	// convention as RelayActive staying false in that case).
	TransportedScopesRecent []string `json:"transportedScopesRecent,omitempty"`

	// Regions keeps its window selection independent of the configured
	// liveness window. These immutable values never enter existing node JSON.
	regionScopes          []regionScopeRelay
	regionScopesTruncated bool

	// relayCountRecent is RelayCount24h narrowed to the #881 moments busy
	// window (computeRelayInfoFromEntriesWindowed); 0 when no window is set.
	// Unexported, so it never enters node JSON.
	relayCountRecent int
}

// maxTransportedScopes bounds the per-node TransportedScopes list so a
// misbehaving sender flooding distinct scope_name values through a single
// repeater cannot inflate the node JSON unboundedly (#1751 review follow-up).
// Real region-scope counts are small; this is a defensive ceiling. When the
// set exceeds the cap the lexicographically-first names are kept, so the
// result stays deterministic.
const maxTransportedScopes = 32

// sortedCappedScopes converts a scope set into a sorted, length-capped slice,
// or nil when the set is empty/nil — so routes.go omits the JSON field via
// `omitempty`. Shared by the bulk (computeRepeaterRelayInfoMap) and per-node
// (computeRelayInfoFromEntries) paths to keep them in exact parity.
func sortedCappedScopes(set map[string]struct{}) []string {
	if len(set) == 0 {
		return nil
	}
	scopes := make([]string, 0, len(set))
	for s := range set {
		scopes = append(scopes, s)
	}
	sort.Strings(scopes)
	if len(scopes) > maxTransportedScopes {
		scopes = scopes[:maxTransportedScopes]
	}
	return scopes
}

// payloadTypeAdvert is the MeshCore payload type for ADVERT packets.
// See firmware/src/Mesh.h. Adverts are NOT considered relay activity:
// a repeater that only sends adverts proves it is alive, not that it
// is forwarding traffic for other nodes.
const payloadTypeAdvert = 4

// routeTypeFlood is ROUTE_TYPE_FLOOD from the MeshCore packet header (the low 2
// bits of the header byte). Equal to packetpath.RouteFlood; kept as a local
// literal to avoid importing packetpath here. An "unscoped flood" is a
// route-type-FLOOD packet — the traffic `flood.max.unscoped` governs.
const routeTypeFlood = 1

// parseRelayTS attempts to parse a packet first-seen timestamp using the
// formats CoreScope writes in practice. Returns zero time and false on
// failure. Accepted (in order):
//   - RFC3339Nano  — Go's default UTC marshal output
//   - RFC3339      — second-precision ISO-8601 with offset
//   - "2006-01-02T15:04:05.000Z" — millisecond-precision Z form used by ingest
func parseRelayTS(ts string) (time.Time, bool) {
	if ts == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
		return t, true
	}
	if t, err := time.Parse(time.RFC3339, ts); err == nil {
		return t, true
	}
	if t, err := time.Parse("2006-01-02T15:04:05.000Z", ts); err == nil {
		return t, true
	}
	return time.Time{}, false
}

// relayEntry is a minimal snapshot of a StoreTx taken while the store
// read-lock is held. Copying only the fields we need lets us release the
// lock before doing timestamp parsing and comparison work.
type relayEntry struct {
	ts string
	pt int
	// rt is the tx route type (transmissions.route_type), or -1 when absent.
	// rt == routeTypeFlood marks an unscoped flood (UnscopedRelayCount24h).
	rt int
	// scope is the tx's region scope name (transmissions.scope_name).
	// Empty when absent / on older schemas. Used for TransportedScopes (#1751).
	scope string
	// fromPrefix preserves the existing scope-field contract: only exact
	// full-key path-hop entries contribute transported scopes. Raw-prefix and
	// byNode candidates can advance relay activity, but never broaden scope
	// claims.
	fromPrefix bool
	parsed     bool
	valid      bool
	// self marks an entry whose key sent the advert (see origin), which is
	// not relay airtime. It is set per key, where the entry is collected.
	self bool
	t    time.Time
	// airtime is the packet's LoRa time-on-air for the configured preset.
	airtime time.Duration
	// origin is an ADVERT's lower-case sender key ("" for other packets).
	origin string
}

// relayToA is LoRa time-on-air by packet length for one preset, filled on
// first use: a packet is at most 255 bytes, so a relay snapshot computes
// each length once instead of once per packet.
type relayToA struct {
	preset lora.Preset
	byLen  [256]time.Duration
}

func (r *relayToA) of(bytes int) time.Duration {
	if bytes < 0 || bytes >= len(r.byLen) {
		return lora.TimeOnAir(bytes, r.preset)
	}
	if r.byLen[bytes] == 0 {
		r.byLen[bytes] = lora.TimeOnAir(bytes, r.preset)
	}
	return r.byLen[bytes]
}

// isSelfAdvert reports whether key (a full key or a raw hop prefix) sent
// the advert whose sender is origin.
func isSelfAdvert(origin, key string) bool {
	return origin != "" && key != "" && strings.HasPrefix(origin, key)
}

func newRelayEntry(tx *StoreTx, fromPrefix bool, toa *relayToA) relayEntry {
	v := copyRelayTx(tx)
	return v.relayEntry(fromPrefix, toa)
}

// relayEntry is newRelayEntry on a copied transmission: no lock needed.
func (v *relayTx) relayEntry(fromPrefix bool, toa *relayToA) relayEntry {
	rt := -1
	if v.route.hasRouteType {
		rt = v.route.routeType
	}
	e := relayEntry{ts: v.first, pt: int(v.pt), rt: rt, scope: v.scope, fromPrefix: fromPrefix,
		airtime: toa.of(int(v.rawLen) / 2)}
	if v.pt == payloadTypeAdvert {
		e.origin = strings.ToLower(advertSenderKey(v.tx.ParsedDecoded()))
	}
	return e
}

// collectRelayEntriesLocked returns one relayEntry per transmission that is a
// relay candidate for key (see forEachRelayCandidate) and whose raw observed
// flood paths confirm key, and per transmission key's own report credits to
// it (forEachOwnRelayReport, #1895). computeRepeaterRelaySnapshot credits
// the same transmissions. Caller MUST hold s.mu at least for reading.
//
// Candidate membership is never proof: persisted/live resolution can include
// heuristic guesses. Every candidate is verified against its raw observation
// paths, without target-biased resolve. Each transmission is checked once.
func (s *PacketStore) collectRelayEntriesLocked(key string, snapshots ...pathNodeSnapshot) []relayEntry {
	m := newRelayKeyMatcher(key, s.pathNodeSnapshotLocked(snapshots).pm)
	var entries []relayEntry
	if !m.possible() {
		return entries
	}
	seen := make(map[int]struct{})
	toa := &relayToA{preset: s.resolveLoRaPreset()}
	visit := func(tx *StoreTx, fromPrefix bool) {
		if _, done := seen[tx.ID]; done {
			return
		}
		seen[tx.ID] = struct{}{}
		if txConfirmsRelay(tx, m) {
			e := newRelayEntry(tx, fromPrefix, toa)
			e.self = isSelfAdvert(e.origin, m.key)
			entries = append(entries, e)
		}
	}
	forEachRelayCandidate(s.byPathHop, s.byNode, m, visit)
	// An own report is itself a flood path naming m.key, so it confirms the
	// relay without txConfirmsRelay's walk over the other observations.
	forEachOwnRelayReport(s.byObserver, s.byTxID, m, func(tx *StoreTx) {
		if _, done := seen[tx.ID]; done {
			return
		}
		seen[tx.ID] = struct{}{}
		e := newRelayEntry(tx, true, toa)
		e.self = isSelfAdvert(e.origin, m.key)
		entries = append(entries, e)
	})
	return entries
}

// ownRelayReportKey returns the relay key obs credits as its observer's
// report of its own transmission, or "" (#1895). A repeater that is also an
// observer reports what it sends: its bridge gets the packet from
// Dispatcher::logTx as it went on air (firmware src/Dispatcher.cpp,
// examples/simple_repeater/MyMesh.cpp), and Mesh::routeRecvPacket appended
// the repeater's own hash to a flood packet's path before it was queued
// (src/Mesh.cpp). So a flood report with direction "tx" whose last hop names
// the observer itself is that observer relaying. The ingestor leaves that
// hop null in resolved_path (an observer is never the last hop of a
// reception), and the report is rarely the display path, so neither
// byPathHop nor byNode holds it.
//
// What the observer sent but did not relay credits nobody: a packet it
// originates goes out with no hops (Mesh::sendFlood), a forwarded direct
// packet has the sender's hash removed (Mesh::removeSelfFromPath) and is not
// flood, and its own adverts stay out of the relay counts and airtime
// downstream (relayEntry.self). keyOf maps a raw hop to its identity-safe
// relay key ("" for none), so a prefix the observer shares with another
// relay credits nobody. Both relay passes use this rule: the per-node pass
// through forEachOwnRelayReport, the bulk pass while it walks each
// candidate's observations. route is the transmission's route state
// (snapshotTxRoute, copied under s.mu).
func ownRelayReportKey(route txRoute, obs *StoreObs, keyOf func(token string) string) string {
	if obs == nil || !isTxDirection(obs.Direction) || obs.ObserverID == "" {
		return ""
	}
	last, hops, ok := pathLastHop(obs.PathJSON)
	if !ok || hops == 0 {
		return ""
	}
	key := keyOf(last)
	// The route check last: it is the dearest.
	if key == "" || !strings.EqualFold(obs.ObserverID, key) || !route.isFloodObservation(obs) {
		return ""
	}
	return key
}

// isTxDirection reports whether an observation's direction is "tx" in any
// case: the observer sent the packet. It is cheap enough to filter every
// observation of a relay pass with.
func isTxDirection(dir string) bool {
	return len(dir) == 2 && dir[0]|0x20 == 't' && dir[1]|0x20 == 'x'
}

// forEachOwnRelayReport visits the transmissions m.key's own reports credit
// to m.key (ownRelayReportKey), possibly more than once. byObserver keys
// are observer IDs as stored, whose case varies, so every observer ID is
// compared once; then only that observer's observations are read. Such a
// transmission is also in byPathHop (its display path is at least as long
// as the report), which is where the bulk pass finds it. Caller holds s.mu.
func forEachOwnRelayReport(byObserver map[string][]*StoreObs, byTxID map[int]*StoreTx, m relayKeyMatcher, visit func(tx *StoreTx)) {
	if !m.possible() || len(m.key) != 64 {
		return
	}
	keyOf := func(token string) string {
		if m.matches(token) {
			return m.key
		}
		return ""
	}
	for id, list := range byObserver {
		if len(id) != len(m.key) || !strings.EqualFold(id, m.key) {
			continue
		}
		for i := len(list) - 1; i >= 0; i-- {
			o := list[i]
			if o == nil || !isTxDirection(o.Direction) {
				continue
			}
			if tx := byTxID[o.TransmissionID]; tx != nil && ownRelayReportKey(snapshotTxRoute(tx), o, keyOf) != "" {
				visit(tx)
			}
		}
	}
}

// forEachRelayCandidate visits key's candidate transmissions, possibly more
// than once across buckets (callers deduplicate by ID). Within a bucket it
// walks from the most recently indexed entry backwards; index order is not
// chronological, so callers must not stop early based on timestamps. Bucket
// order matters for scope provenance: the full-key path-hop bucket comes
// first and is the only one with fromPrefix=false. Reads live index slices:
// caller holds s.mu.
//   - byPathHop[key]: raw full-key hops and live resolved-path indexing.
//   - byNode[key]: decoded and resolved-path membership from every
//     observation. Needed after a restart, where buildPathHopIndex re-indexes
//     display paths only and drops non-display resolved hops.
//   - byPathHop[unique 1/2/3-byte prefix]: raw wire hops.
func forEachRelayCandidate(pathHop, byNode map[string][]*StoreTx, m relayKeyMatcher, visit func(tx *StoreTx, fromPrefix bool)) {
	each := func(list []*StoreTx, fromPrefix bool) {
		for i := len(list) - 1; i >= 0; i-- {
			if list[i] != nil {
				visit(list[i], fromPrefix)
			}
		}
	}
	each(pathHop[m.key], false)
	each(byNode[m.key], true)
	for _, l := range relayPrefixHexLens {
		if m.uniquePrefix(l) && m.key[:l] != m.key {
			each(pathHop[m.key[:l]], true)
		}
	}
}

// computeRelayInfoFromEntries derives RepeaterRelayInfo from pre-snapshotted
// relayEntry values. Safe to call without any lock held.
func computeRelayInfoFromEntries(entries []relayEntry, windowHours float64) RepeaterRelayInfo {
	return computeRelayInfoFromEntriesAt(entries, windowHours, time.Now().UTC())
}

func computeRelayInfoFromEntriesAt(entries []relayEntry, windowHours float64, now time.Time) RepeaterRelayInfo {
	return computeRelayInfoFromEntriesWindowed(entries, windowHours, now, 0)
}

// computeRelayInfoFromEntriesWindowed is computeRelayInfoFromEntriesAt that
// also counts relayCountRecent over the last recent (≤ 24 h; 0: not
// counted): one more comparison per entry the 24 h count already visits.
func computeRelayInfoFromEntriesWindowed(entries []relayEntry, windowHours float64, now time.Time, recent time.Duration) RepeaterRelayInfo {
	info := RepeaterRelayInfo{WindowHours: windowHours}

	cutoff1h := now.Add(-time.Hour)
	cutoff24h := now.Add(-24 * time.Hour)
	cutoffRecent := now.Add(-recent)

	var latest time.Time
	var latestRaw string
	var scopeSet map[string]struct{}
	var scopeLatest map[string]time.Time
	var regionLatest map[string]time.Time
	var airtime relayAirtimeHours
	for _, e := range entries {
		t, ok := e.t, e.valid
		if !e.parsed {
			t, ok = parseRelayTS(e.ts)
		}
		// A relayed advert costs the same airtime as any other packet, so it
		// counts here, before adverts leave the relay counts below. The
		// repeater's own adverts are not relaying.
		if ok && !e.self {
			airtime.add(now, t, e.airtime)
		}
		// Self-originated adverts are not relay activity.
		if e.pt == payloadTypeAdvert {
			continue
		}
		// #1751: accumulate transported scopes BEFORE the timestamp gate —
		// a non-advert path-hop tx proves scope transport even if its
		// first_seen is unparseable. Mirrors the bulk path. Skipped for
		// fromPrefix entries — see relayEntry.fromPrefix doc.
		if !e.fromPrefix && e.scope != "" {
			if scopeSet == nil {
				scopeSet = map[string]struct{}{}
			}
			scopeSet[e.scope] = struct{}{}
		}
		if !ok {
			continue
		}
		// Keep the latest non-future evidence separately: a future-dated
		// row must neither activate Regions nor hide an older valid relay.
		if !e.fromPrefix && e.scope != "" && !t.After(now) {
			if regionLatest == nil {
				regionLatest = make(map[string]time.Time)
			}
			if t.After(regionLatest[e.scope]) {
				regionLatest[e.scope] = t
			}
		}
		// Map scope-filter parity follow-up: track the latest parseable
		// timestamp per scope so recency can be judged per-scope, not
		// just per-node. Same fromPrefix exclusion as scopeSet above.
		if !e.fromPrefix && e.scope != "" {
			if scopeLatest == nil {
				scopeLatest = map[string]time.Time{}
			}
			if t.After(scopeLatest[e.scope]) {
				scopeLatest[e.scope] = t
			}
		}
		if t.After(latest) {
			latest = t
			latestRaw = e.ts
		}
		if t.After(cutoff24h) {
			info.RelayCount24h++
			if e.rt == routeTypeFlood {
				info.UnscopedRelayCount24h++
			}
			if t.After(cutoff1h) {
				info.RelayCount1h++
			}
			if recent > 0 && t.After(cutoffRecent) {
				info.relayCountRecent++
			}
		}
	}
	info.EstAirtimePct24h, info.EstAirtimePeakPct = airtime.percents()
	// #1751: emit transported scopes regardless of whether any timestamp
	// parsed, and before the latestRaw early-return below.
	info.TransportedScopes = sortedCappedScopes(scopeSet)
	info.regionScopes, info.regionScopesTruncated = newestRegionScopeRelays(regionLatest)
	if latestRaw == "" {
		return info
	}
	info.LastRelayed = latestRaw

	if windowHours > 0 {
		cutoff := now.Add(-time.Duration(windowHours * float64(time.Hour)))
		if latest.After(cutoff) {
			info.RelayActive = true
		}
		if scopeLatest != nil {
			recentSet := make(map[string]struct{}, len(scopeLatest))
			for scope, t := range scopeLatest {
				if t.After(cutoff) {
					recentSet[scope] = struct{}{}
				}
			}
			info.TransportedScopesRecent = sortedCappedScopes(recentSet)
		}
	}
	return info
}

// relayAirtimeHours sums relay time-on-air into the 24 rolling hours before
// now: index 0 is the last hour. Packets older than 24 h or dated in the
// future are left out.
type relayAirtimeHours [24]time.Duration

func (h *relayAirtimeHours) add(now, t time.Time, airtime time.Duration) {
	if !inRelayAirtimeWindow(now, t) {
		return
	}
	h[int(now.Sub(t)/time.Hour)] += airtime
}

// inRelayAirtimeWindow reports whether a packet first seen at t is in the
// 24 h the seen relay airtime covers at now: the relay pass's observers
// (#1829) use the same window.
func inRelayAirtimeWindow(now, t time.Time) bool {
	age := now.Sub(t)
	return age >= 0 && age < 24*time.Hour
}

// percents returns the airtime as a share of 24 h and of the busiest hour,
// in percent.
func (h *relayAirtimeHours) percents() (avg24h, peakHour float64) {
	var total, peak time.Duration
	for _, d := range h {
		total += d
		if d > peak {
			peak = d
		}
	}
	return airtimePct(total, 24*time.Hour), airtimePct(peak, time.Hour)
}

// airtimePct is d as a percentage of of, rounded to four decimals: fine
// enough that a repeater relaying one packet a day does not read as 0.
func airtimePct(d, of time.Duration) float64 {
	return math.Round(float64(d)/float64(of)*100*1e4) / 1e4
}

// GetRepeaterRelayInfo returns relay-activity information for a node by
// scanning byPathHop for non-advert flood packets with identity-safe observed
// hop evidence, and the node's own transmit reports when it is also an
// observer (ownRelayReportKey, #1895). Direct routes describe planned hops
// and are not relay evidence. It computes the most recent appearance timestamp,
// 1h/24h hop counts, and whether the latest appearance falls within
// windowHours.
//
// Cost: O(N) over the indexed entries for `pubkey`. The byPathHop index
// is bounded by store eviction; on real data this is small per-node.
//
// Note on self-as-source: byPathHop is keyed by every hop in a packet's
// resolved path, including the originator. For ADVERT packets that's the
// node itself, which is filtered above by the payloadTypeAdvert check.
// For non-advert packets a node "originates" rather than "relays" only
// when it is the source; we don't currently have a clean signal for that
// distinction, so the count here is *path-hop appearances in non-advert
// packets*. In practice for a repeater nearly all such appearances are
// relay hops (the firmware doesn't originate user traffic), so this is
// the right approximation for issue #662.
func (s *PacketStore) GetRepeaterRelayInfo(pubkey string, windowHours float64) RepeaterRelayInfo {
	if pubkey == "" {
		return RepeaterRelayInfo{WindowHours: windowHours}
	}
	key := strings.ToLower(pubkey)
	support := s.db.scopeSupportSnapshot(context.Background())
	metadata := s.snapshotPathNodes()

	s.mu.RLock()
	entries := s.collectRelayEntriesLocked(key, metadata)
	s.mu.RUnlock()
	for i := range entries {
		entries[i].scope = support.Label(entries[i].scope)
	}

	return computeRelayInfoFromEntries(entries, windowHours)
}

// visibleRelayScopes filters a previous bulk result if support has since
// changed. Slices returned by the recomputer are never edited in place.
func visibleRelayScopes(scopes []string, support *regions.ScopeSupport) []string {
	for i, scope := range scopes {
		if !support.Has(scope) {
			out := append([]string(nil), scopes[:i]...)
			for _, next := range scopes[i+1:] {
				if support.Has(next) {
					out = append(out, next)
				}
			}
			return out
		}
	}
	return scopes
}
