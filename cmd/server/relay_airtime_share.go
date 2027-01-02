package main

import (
	"log"
	"sort"
	"strconv"
	"time"

	"github.com/meshcore-analyzer/lora"
	"github.com/meshcore-analyzer/packetpath"
)

// relay_airtime_share.go — issues #1359 + #1768
//
// Implements the "Relay Airtime Share" analytics metric:
//   score(packet) = TimeOnAir(payload_bytes, preset)
//                   × COUNT(DISTINCT repeater_pubkey across observations)
//
// #1768 swapped the original byte-only proxy (`bytes × relays`) for
// closed-form LoRa Time-on-Air. The byte proxy underweighted small
// frames by ~3-4× because the additive preamble + fixed-symbol
// intercept does NOT cancel under per-type normalization. ToA fixes
// the headline divergence the dumbbell chart is supposed to show.
//
// The PHY preset is config-driven (analytics.loraPreset in
// config.example.json); defaults match the actual deployment
// preset 869.6 MHz / BW 62.5 kHz / SF 8 / CR 4/5, with the
// SF-dependent preamble pulled from internal/lora.PreambleForSF.
//
// Aggregated by payload_type, except ADVERT packets which are split into
// route classes (flood, zero-hop, mixed, legacy). Originator TX is
// deliberately excluded — a never-relayed direct message scores 0, which is
// the correct framing for a "relay amplification" metric. In-memory only; no
// SQL, no new index.

// defaultLoRaPreset is the canonical fallback when config is absent.
// Matches the reporter's `get radio` output `869.6179809, 62.5, 8, 5`.
func defaultLoRaPreset() lora.Preset {
	return lora.Preset{
		FreqHz:   869.6e6,
		BWkHz:    62.5,
		SF:       lora.DefaultSF,
		CR:       5,
		Preamble: lora.PreambleForSF(lora.DefaultSF),
	}
}

// resolveLoRaPreset returns the effective preset, falling back to
// defaults for any unset / zero / out-of-range field.
//
// Out-of-range SF / CR are NOT silently clamped on a per-field basis
// (the prior behaviour produced a confusing hybrid preset, partially
// operator-supplied and partially defaulted). Instead we keep the
// default for the offending field AND log a single WARN at resolve time
// naming the field plus the actual vs. effective value. There is no
// startup-time analytics-config validation gate today, so refusal-to-
// start is not an option — the WARN is the gate. Zero / unset fields
// fall back silently as before (the operator opted out of overriding
// that param).
func (s *PacketStore) resolveLoRaPreset() lora.Preset {
	if s == nil {
		return defaultLoRaPreset()
	}
	return resolveLoRaPresetConfig(s.config, log.Printf)
}

// resolveLoRaPresetConfig is resolveLoRaPreset for a config. warn, when not
// nil, logs an out-of-range field; the link margin's client config (#1397)
// passes nil so a bad value is not logged on every page load.
func resolveLoRaPresetConfig(c *Config, warn func(string, ...interface{})) lora.Preset {
	p := defaultLoRaPreset()
	if c == nil || c.Analytics == nil || c.Analytics.LoRaPreset == nil {
		return p
	}
	if warn == nil {
		warn = func(string, ...interface{}) {}
	}
	cfg := c.Analytics.LoRaPreset
	if cfg.FreqHz > 0 {
		p.FreqHz = cfg.FreqHz
	}
	if cfg.BWkHz > 0 {
		p.BWkHz = cfg.BWkHz
	}
	if cfg.SF != 0 {
		if cfg.SF >= 6 && cfg.SF <= 12 {
			p.SF = cfg.SF
			p.Preamble = lora.PreambleForSF(cfg.SF)
		} else {
			warn("[analytics.loraPreset] WARN: sf=%d out of range [6,12], using default sf=%d", cfg.SF, p.SF)
		}
	}
	if cfg.CR != 0 {
		if cfg.CR >= 5 && cfg.CR <= 8 {
			p.CR = cfg.CR
		} else {
			warn("[analytics.loraPreset] WARN: cr=%d out of range [5,8], using default cr=%d", cfg.CR, p.CR)
		}
	}
	return p
}

// presetResponse shapes the preset for the API response and the
// analytics caption (issue #1768 — operators can't interpret an
// "Airtime %" headline without knowing what PHY assumptions it bakes
// in). All four free params plus the derived preamble are surfaced.
type presetResponse struct {
	FreqHz   float64 `json:"freq_hz"`
	BWkHz    float64 `json:"bw_khz"`
	SF       int     `json:"sf"`
	CR       int     `json:"cr"`
	Preamble int     `json:"preamble"`
}

func presetJSON(p lora.Preset) presetResponse {
	return presetResponse{
		FreqHz:   p.FreqHz,
		BWkHz:    p.BWkHz,
		SF:       p.SF,
		CR:       p.CR,
		Preamble: p.Preamble,
	}
}

// distinctRelayCount returns the number of distinct repeater pubkeys that
// forwarded `tx`, unioned across its observations: len(relayHashes(tx)),
// without building the slice.
//
// Source: the resolved-pubkey reverse index — populated by
// indexResolvedPathHops / addToResolvedPubkeyIndex from every observation's
// resolved_path. Each entry is one distinct pubkey hash for THIS tx (the
// indexer dedups (hash, txID) pairs before appending). When the message was
// also heard by flood, the hashes only its non-flood copies named are left
// out (#2106, relay_count_route.go): a direct path names hops still to go.
//
// Caller MUST hold s.mu at least RLock.
func (s *PacketStore) distinctRelayCount(tx *StoreTx) int {
	n, _ := s.relayFigure(tx)
	return n
}

// AirtimeForTransmissions sums LoRa Time-on-Air × distinct-resolved-repeater
// count (the same score formula as computeRelayAirtimeShare / issue #1768)
// for an arbitrary, caller-supplied set of transmission IDs — e.g. one
// wardriving session's messages, rather than every packet in a time window.
//
// Returns ok=false when the resolved-path index is unavailable, OR when
// NONE of the requested IDs are currently held in memory — the store is
// memory-bounded (maxMemoryMB/maxPackets, see store.go), so a transmission
// well within the SQL window can still have been evicted from RAM. In that
// case a silent 0 would look like "genuinely never relayed" when it's
// really "don't know" — callers should omit the field, not show a zero.
// A PARTIAL match (some found, some evicted) still returns ok=true with
// the known subset's total; the alternative (only ok when ALL match) would
// make the feature return nothing at all once retention exceeds the
// in-memory window, which every other airtime metric already tolerates.
func (s *PacketStore) AirtimeForTransmissions(txIDs []int64) (total time.Duration, ok bool) {
	if s == nil || !s.useResolvedPathIndex || len(txIDs) == 0 {
		return 0, false
	}
	want := make(map[int]bool, len(txIDs))
	for _, id := range txIDs {
		want[int(id)] = true
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	preset := s.resolveLoRaPreset()
	matched := 0
	for id := range want {
		tx := s.byTxID[id]
		if tx == nil {
			continue
		}
		matched++
		d, _ := s.airtimeForTx(tx, preset)
		total += d
	}
	if matched == 0 {
		return 0, false
	}
	return total, true
}

// airtimeForTx computes one transmission's LoRa Time-on-Air ×
// distinct-resolved-repeater-count contribution -- the shared per-tx
// formula behind both AirtimeForTransmissions (aggregate) and
// AirtimeAndRelayCountForTransmission (single tx, relay count exposed).
// Caller MUST hold s.mu at least RLock.
func (s *PacketStore) airtimeForTx(tx *StoreTx, preset lora.Preset) (time.Duration, int) {
	relays := s.distinctRelayCount(tx)
	return relayAirtime(len(tx.RawHex)/2, relays, preset), relays
}

// relayAirtime is the score of one transmission: LoRa Time-on-Air of its
// frame (frameBytes, the whole stored frame) × its distinct repeaters
// (distinctRelayCount). The originator's own transmission is not in it.
// Relay Airtime Share, AirtimeForTransmissions and the automatic-senders
// worker (#1804 M3) all use it, so their totals agree.
func relayAirtime(frameBytes, relays int, preset lora.Preset) time.Duration {
	return lora.TimeOnAir(frameBytes, preset) * time.Duration(relays)
}

// AirtimeAndRelayCountForTransmission is AirtimeForTransmissions narrowed
// to a single transmission, additionally returning the distinct-relay
// count that fed the estimate -- View Path's "N relays" caveat needs it;
// AirtimeForTransmissions's aggregate-only callers don't. Same
// availability caveat: ok=false when the resolved-path index is off or
// this transmission isn't currently held in memory (evicted) -- callers
// should omit the field, not show a zero.
func (s *PacketStore) AirtimeAndRelayCountForTransmission(txID int64) (total time.Duration, relays int, ok bool) {
	if s == nil || !s.useResolvedPathIndex {
		return 0, 0, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	tx := s.byTxID[int(txID)]
	if tx == nil {
		return 0, 0, false
	}
	preset := s.resolveLoRaPreset()
	total, relays = s.airtimeForTx(tx, preset)
	return total, relays, true
}

type relayAirtimeAdvertRoute uint8

const (
	relayAirtimeAdvertUnknown relayAirtimeAdvertRoute = iota
	relayAirtimeAdvertFlood
	relayAirtimeAdvertZeroHop
	relayAirtimeAdvertMixed // #89: the same content hash was seen on flood and zero-hop routes
)

// relayAirtimeFastTypes and relayAirtimeFastRoutes bound relayAirtimeWalk's
// fixed array: payload types 0-15 (4 bits of the header) and the four
// advert route classes.
const (
	relayAirtimeFastTypes                          = 16
	relayAirtimeFastRoutes relayAirtimeAdvertRoute = relayAirtimeAdvertMixed + 1
)

type relayAirtimeBucketKey struct {
	payloadType int
	advertRoute relayAirtimeAdvertRoute
}

// classifyAdvertRoute is the single place that classifies an ADVERT's route;
// Relay Airtime Share (advertRouteClass) and the node-detail advert lists
// (node_advert_routes.go, whose SQL CASE mirrors it) both use it. With a
// known route_mask (#89) it uses every raw route observed for the hash, so
// the result does not depend on ingest order: only routes 0/1 is flood, only
// routes 2/3 is zero-hop, both groups is mixed. Without usable mask bits
// (column absent, row not backfilled yet, or no valid route ever recorded)
// it falls back to the legacy first-inserted route_type, and NULL/out-of-
// range values stay unknown (the historical ADVERT bucket).
func classifyAdvertRoute(mask int64, maskKnown bool, routeType *int) relayAirtimeAdvertRoute {
	if maskKnown && mask&packetpath.RouteMaskAll != 0 {
		flood := mask&packetpath.RouteMaskFlood != 0
		direct := mask&packetpath.RouteMaskDirect != 0
		switch {
		case flood && direct:
			return relayAirtimeAdvertMixed
		case flood:
			return relayAirtimeAdvertFlood
		default:
			return relayAirtimeAdvertZeroHop
		}
	}
	if routeType == nil {
		return relayAirtimeAdvertUnknown
	}
	switch *routeType {
	case RouteTransportFlood, RouteFlood:
		return relayAirtimeAdvertFlood
	case RouteDirect, RouteTransportDirect:
		return relayAirtimeAdvertZeroHop
	}
	return relayAirtimeAdvertUnknown
}

// advertRouteClass classifies an in-memory ADVERT (see classifyAdvertRoute).
func advertRouteClass(tx *StoreTx) relayAirtimeAdvertRoute {
	return classifyAdvertRoute(int64(tx.routeMask), tx.routeMaskKnown, tx.RouteType)
}

// relayAirtimeKey keeps non-ADVERT aggregation unchanged while separating the
// ADVERT route classes (see advertRouteClass). tx.PayloadType must be non-nil.
func relayAirtimeKey(tx *StoreTx) relayAirtimeBucketKey {
	key := relayAirtimeBucketKey{payloadType: *tx.PayloadType}
	if key.payloadType == PayloadADVERT {
		key.advertRoute = advertRouteClass(tx)
	}
	return key
}

func relayAirtimeBucketName(key relayAirtimeBucketKey) string {
	name := payloadTypeNames[key.payloadType]
	if name == "" {
		name = "UNK"
	}
	if key.payloadType != PayloadADVERT {
		return name
	}
	switch key.advertRoute {
	case relayAirtimeAdvertFlood:
		return name + " (flood)"
	case relayAirtimeAdvertZeroHop:
		return name + " (zero-hop)"
	case relayAirtimeAdvertMixed:
		return name + " (mixed)"
	default:
		return name
	}
}

// Machine-readable ADVERT route classes, returned as route_class. They are
// part of the API contract and deliberately independent of the display
// labels built by relayAirtimeBucketName.
const (
	relayAirtimeRouteClassFlood   = advertClassFlood
	relayAirtimeRouteClassZeroHop = advertClassZeroHop
	relayAirtimeRouteClassMixed   = advertClassMixed
	// Relay Airtime Share names the no-usable-route bucket "legacy" (its
	// historical plain ADVERT row, kept for API compatibility); node detail
	// (include=advertRoutes) calls the same bucket advertClassUnknown. Both
	// come from classifyAdvertRoute's relayAirtimeAdvertUnknown.
	relayAirtimeRouteClassLegacy = "legacy"
)

// relayAirtimeRouteClass returns the route_class value for a row: one of the
// constants above for ADVERT rows and nil (JSON null) for every other payload
// type, so (type, route_class) identifies each row.
func relayAirtimeRouteClass(key relayAirtimeBucketKey) *string {
	if key.payloadType != PayloadADVERT {
		return nil
	}
	var class string
	switch key.advertRoute {
	case relayAirtimeAdvertFlood:
		class = relayAirtimeRouteClassFlood
	case relayAirtimeAdvertZeroHop:
		class = relayAirtimeRouteClassZeroHop
	case relayAirtimeAdvertMixed:
		class = relayAirtimeRouteClassMixed
	default:
		class = relayAirtimeRouteClassLegacy
	}
	return &class
}

// computeRelayAirtimeShare aggregates relay-airtime-share per payload_type,
// separating ADVERT rows by their route class (see advertRouteClass).
//
// The content hash ignores route bits, so a contact re-shared as a zero-hop
// advert has the same hash as the original flood advert. The route class
// comes from transmissions.route_mask, every raw route observed for the hash
// (#89): only route bits 0/1 is flood, only route bits 2/3 is zero-hop
// (direct), both groups is mixed; each hash is counted once. Only while the
// mask is not known (not backfilled yet) or has no usable route bits does it
// fall back to the legacy first-inserted route_type ("legacy" when that is
// not a valid route either).
//
// Returns:
//
//	{
//	  "rows":        [{payload_type, type, route_class, count, count_pct, score, airtime_pct}, ...]
//	                 sorted by airtime_pct desc, where type is the numeric payload type,
//	                 payload_type the display label and route_class "flood" / "zero_hop" /
//	                 "mixed" / "legacy" on ADVERT rows and null otherwise; up to four
//	                 ADVERT rows share type 4, and (type, route_class) identifies each row,
//	  "total_count": int,
//	  "total_score": int64 (nanoseconds of LoRa Time-on-Air × repeater-count, summed across packets),
//	  "window":      window label,
//	  "cached":      false (overwritten by cached wrapper),
//	  "groups":      AirtimeGroups, "Where the airtime goes" (#1966,
//	                 airtime_groups.go); absent when analytics.airtimeGroups
//	                 is switched off,
//	}
func (s *PacketStore) computeRelayAirtimeShare(window TimeWindow) map[string]interface{} {
	agCfg := s.airtimeGroupsSettings()
	// Read before the walk, so a load that ends during it errs toward
	// "counting".
	loaded := s.startupLoaded()
	// The groups' pass, its 256 KiB pair array and its hidden keys are
	// built before the lock.
	groups := s.startAirtimeGroupsPass(agCfg)
	s.mu.RLock()
	walk := s.relayAirtimeWalk(window, groups)
	s.mu.RUnlock()

	preset, buckets, totalCount, totalScore := walk.preset, walk.buckets, walk.totalCount, walk.totalScore
	rows := make([]map[string]interface{}, 0, len(buckets))
	for key, b := range buckets {
		name := relayAirtimeBucketName(key)
		var countPct, airtimePct float64
		if totalCount > 0 {
			countPct = float64(b.count) / float64(totalCount) * 100.0
		}
		if totalScore > 0 {
			airtimePct = float64(b.score) / float64(totalScore) * 100.0
		}
		rows = append(rows, map[string]interface{}{
			"payload_type": name,
			"type":         key.payloadType,
			"route_class":  relayAirtimeRouteClass(key),
			"count":        b.count,
			"count_pct":    countPct,
			"score":        b.score,
			"airtime_pct":  airtimePct,
		})
	}

	// Sort descending by airtime_pct; tiebreak count desc, then name asc,
	// then numeric type asc for deterministic ordering.
	sort.SliceStable(rows, func(i, j int) bool {
		ai, _ := rows[i]["airtime_pct"].(float64)
		aj, _ := rows[j]["airtime_pct"].(float64)
		if ai != aj {
			return ai > aj
		}
		ci, _ := rows[i]["count"].(int)
		cj, _ := rows[j]["count"].(int)
		if ci != cj {
			return ci > cj
		}
		ni, _ := rows[i]["payload_type"].(string)
		nj, _ := rows[j]["payload_type"].(string)
		if ni != nj {
			return ni < nj
		}
		// Unnamed payload types all share the "UNK" label.
		ti, _ := rows[i]["type"].(int)
		tj, _ := rows[j]["type"].(int)
		return ti < tj
	})

	label := ""
	if !window.IsZero() {
		label = window.Label
	}
	result := map[string]interface{}{
		"rows":        rows,
		"total_count": totalCount,
		"total_score": totalScore,
		"preset":      presetJSON(preset),
		"window":      label,
		"cached":      false,
	}
	// #1966: "Where the airtime goes", left out when switched off.
	if walk.groups != nil {
		result["groups"] = walk.groups.result(window, walk.oldest, totalScore, loaded, time.Now())
	}
	return result
}

type relayAirtimeBucket struct {
	count int
	score int64 // sum of ToA(payload) × relays, in nanoseconds
}

// relayAirtimeWalkResult is what relayAirtimeWalk collects under the lock.
type relayAirtimeWalkResult struct {
	preset     lora.Preset
	buckets    map[relayAirtimeBucketKey]*relayAirtimeBucket
	totalCount int
	totalScore int64
	groups     *airtimeGroupsPass // nil when airtimeGroups is off
	oldest     string             // first_seen of the store's oldest packet
}

// relayAirtimeWalk is the part of computeRelayAirtimeShare that reads the
// store: one pass over the packets in window, each distinct hash once.
// groups is the pass startAirtimeGroupsPass built (nil when off).
// Caller MUST hold s.mu at least RLock.
func (s *PacketStore) relayAirtimeWalk(window TimeWindow, groups *airtimeGroupsPass) relayAirtimeWalkResult {
	w := relayAirtimeWalkResult{
		preset:  s.resolveLoRaPreset(),
		buckets: make(map[relayAirtimeBucketKey]*relayAirtimeBucket),
		groups:  groups,
	}
	if groups != nil {
		groups.hidden = s.hiddenPredicateLocked()
		groups.preset = w.preset
	}
	if len(s.packets) > 0 && s.packets[0] != nil {
		w.oldest = s.packets[0].FirstSeen
	}
	seenHash := make(map[string]bool, len(s.packets))
	// The rows' sums: a fixed array for the header's payload types and the
	// advert route classes, so the loop does no map lookup per packet
	// (#1992 review F1); any other type in the map. Folded into the map
	// after the loop, so the answer is the same.
	var fast [relayAirtimeFastTypes][relayAirtimeFastRoutes]relayAirtimeBucket
	// All data holds every packet: no first_seen to parse (#1975 F12).
	allData := window.IsZero()

	for i, tx := range s.packets {
		if w.groups != nil && i%agTouchAhead == 0 {
			// Start reading the bytes add will read of this packet and the
			// next ones, all at once: the reads overlap one another and
			// the lookups below instead of stalling add one by one (#1975
			// F12; #1992 review F1).
			w.groups.touchAhead(s.packets[i:min(i+agTouchAhead, len(s.packets))])
		}
		if tx == nil || tx.PayloadType == nil {
			continue
		}
		if !allData && !window.Includes(tx.FirstSeen) {
			continue
		}
		// Dedup per-hash: each distinct packet counted once. ACKs in the
		// test fixture have unique hashes so this only collapses true
		// re-observations of the same packet.
		if tx.Hash != "" {
			if seenHash[tx.Hash] {
				continue
			}
			seenHash[tx.Hash] = true
		}
		key := relayAirtimeKey(tx)
		var b *relayAirtimeBucket
		if uint(key.payloadType) < relayAirtimeFastTypes && key.advertRoute < relayAirtimeFastRoutes {
			b = &fast[key.payloadType][key.advertRoute]
		} else {
			b = w.buckets[key]
			if b == nil {
				b = &relayAirtimeBucket{}
				w.buckets[key] = b
			}
		}
		b.count++
		w.totalCount++

		// payload bytes from RawHex (2 hex chars per byte). Score is
		// LoRa Time-on-Air (nanoseconds) × distinct relays — see
		// resolveLoRaPreset for the assumed PHY block (issue #1768).
		relays := s.distinctRelayCount(tx)
		score := int64(relayAirtime(len(tx.RawHex)/2, relays, w.preset))
		b.score += score
		w.totalScore += score
		if w.groups != nil {
			w.groups.add(tx, score, relays)
		}
	}
	for pt := range fast {
		for r := range fast[pt] {
			if fast[pt][r].count > 0 {
				sum := fast[pt][r]
				w.buckets[relayAirtimeBucketKey{payloadType: pt, advertRoute: relayAirtimeAdvertRoute(r)}] = &sum
			}
		}
	}
	return w
}

// relayAirtimeShareCacheKey is the rfCache key of one window. The groups
// (#1966) leave hidden identities out of their counts, so the key carries
// the hidden keys' epoch and the config generations that change them.
func (s *PacketStore) relayAirtimeShareCacheKey(window TimeWindow) string {
	key := "relay-airtime-share|"
	if !window.IsZero() {
		key += window.CacheKey()
	}
	var epoch uint64
	if snap := s.hiddenSnap.Load(); snap != nil {
		epoch = snap.keyEpoch
	}
	vis := currentVisibilityGen(s.config)
	return key + "|k" + strconv.FormatUint(epoch, 10) + "." + strconv.FormatUint(vis.blacklist, 10) + "." + strconv.FormatUint(vis.hiddenPrefixes, 10)
}

// GetRelayAirtimeShareWithWindow is the cached wrapper around
// computeRelayAirtimeShare. Reuses the existing rfCache + rfCacheTTL pool
// (shared with RF / topology / distance analytics — no new cache layer per
// #1359 spec).
func (s *PacketStore) GetRelayAirtimeShareWithWindow(window TimeWindow) map[string]interface{} {
	cacheKey := s.relayAirtimeShareCacheKey(window)
	s.cacheMu.Lock()
	if cached, ok := s.rfCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
		s.cacheHits++
		s.cacheMu.Unlock()
		// Shallow copy with cached=true so the JSON client can tell.
		m := cached.data
		out := make(map[string]interface{}, len(m)+1)
		for k, v := range m {
			out[k] = v
		}
		out["cached"] = true
		return out
	}
	s.cacheMisses++
	s.cacheMu.Unlock()

	// #2120: readers who miss on one key share one computation.
	v, _, _ := s.relayAirtimeSF.Do(cacheKey, func() (interface{}, error) {
		s.cacheMu.Lock()
		cached, ok := s.rfCache[cacheKey]
		s.cacheMu.Unlock()
		if ok && time.Now().Before(cached.expiresAt) {
			return cached, nil // a computation that ended after our miss stored it
		}
		// #89: outside s.mu, and read before the rows so a refresh that
		// lands in between errs toward "backfilling". While the route_mask
		// backfill is not complete, some ADVERT rows are still classified by
		// their legacy first-inserted route.
		var backfill *RouteMaskBackfillStatus
		if s.db != nil {
			st := s.routeMaskBackfillStatus()
			backfill = &st
		}
		result := s.computeRelayAirtimeShare(window)
		if backfill != nil {
			result["route_mask_backfill"] = *backfill
		}
		entry := &cachedResult{data: result, expiresAt: time.Now().Add(s.rfCacheTTL)}
		s.cacheMu.Lock()
		putCachedResultLocked(s.rfCache, cacheKey, entry)
		s.cacheMu.Unlock()
		return entry, nil
	})
	return v.(*cachedResult).data
}
