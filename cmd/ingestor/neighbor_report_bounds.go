package main

import (
	"math"
	"time"
)

// Bounds and validators for observer /neighbors report evidence (#337).
//
// # Trust model — read this before relying on anything below
//
// Everything these helpers accept is still UNAUTHENTICATED. A well-formed
// public key proves only that the string is a syntactically valid 32-byte
// MeshCore key; a timestamp inside the tolerance window proves only that the
// publisher's clock is plausible. NEITHER authenticates the publisher, and
// neither proves that the publisher owns the `origin_id` it claims or that it
// ever heard the neighbors it lists. Any party that can publish to
// meshcore/<region>/<observer_id>/neighbors can assert any origin_id and any
// neighbor set; the only binding between a topic and a publisher is whatever
// ACL the broker enforces, which is an operator deployment property, not
// something the ingestor can verify. The observer blacklist and the IATA
// whitelist in handleMessage are the policy knobs for that, not these bounds.
//
// What these bounds DO buy is damage containment: malformed keys cannot
// accumulate unjoinable rows in observer_neighbors / observer_neighbor_metrics,
// an oversized string cannot be stored or normalized, an unbounded neighbor
// array cannot multiply per-report write work, and a publisher-chosen
// far-future timestamp cannot win the lexicographic last-write-wins comparison
// against every genuine report for years to come. They bound the blast radius
// of a hostile or broken publisher. They do not make the data trustworthy.
//
// # Configurability
//
// All of these values are deliberately hardcoded here. Per AGENTS rule 8 they are
// candidates for the customizer/config surface in a later milestone —
// maxReportFutureSkew especially, since it is the one an operator running
// deliberately-skewed test hardware might want to widen. Nothing in this file
// reads config today.
const (
	// nodePubkeyHexLen is the hex length of a full MeshCore node public key
	// (32 bytes). nodes.public_key, inactive_nodes.public_key and
	// observer_neighbors.neighbor_pubkey all hold the FULL key, never a
	// prefix: the hash-prefix disambiguation work (#215, docs/HASH-PREFIX-
	// DISAMBIGUATION.md) exists precisely because short prefixes collide, so
	// validation here must reject anything that is not a full key rather than
	// shorten one to fit. Every one of the 200 nodes in the CI fixture
	// (test-fixtures/e2e-fixture.db) carries a 64-char lowercase-hex key.
	nodePubkeyHexLen = 64

	// maxReportScopeBytes bounds a report's scope string, measured on the RAW
	// field BEFORE normalization.
	//
	// Derivation: a neighbor's scope list reaches the observer as the response
	// to an over-the-air scope query, and a MeshCore frame cannot carry more
	// than MAX_PACKET_PAYLOAD = 184 bytes (pinned as maxPacketPayload in
	// decoder.go, from firmware MeshCore.h:19). 256 bytes is ~39% headroom
	// over that physical ceiling, so no scope list the radio can actually
	// deliver is ever rejected. self.scopes comes from the observer's own
	// local config rather than the air, but it is the same field shape and is
	// held to the same bound.
	//
	// Why raw and not normalized (which is how upstream frames the same
	// limit): normalizeConfiguredScopeList ADDS a "#" per comma-separated
	// part, so the normalized string is always at least as long as what the
	// radio delivered. Measuring after normalization would reject input the
	// firmware can legitimately produce — a 184-byte list of 92 one-character
	// scopes normalizes to 276 bytes, past a 256-byte normalized limit.
	// Measuring the raw field avoids that false rejection while still
	// bounding what gets stored (at most 256+128 = 384 bytes in the
	// pathological one-character-scope case, at most 257 for any list whose
	// parts are two characters or more) and bounding the work normalization
	// itself does on a hostile string.
	maxReportScopeBytes = 256

	// maxStoredScopeBytes is the ceiling on a NORMALIZED scope string, which
	// is what reaches the row-creating boundary (ReplaceObserverNeighbors).
	// It is not a second policy, only maxReportScopeBytes carried through
	// normalization: a raw list of at most maxReportScopeBytes bytes has at
	// most maxReportScopeBytes/2 parts ("aa" + 127 x ",a"), and
	// normalization adds at most one "#" per part, so every string the
	// handler accepts normalizes to at most this many bytes.
	maxStoredScopeBytes = maxReportScopeBytes + maxReportScopeBytes/2

	// maxReportStatusBytes bounds a neighbor entry's status string, the one
	// publisher-controlled string on an entry that was otherwise stored
	// verbatim. The documented values are "responded" and "timeout" (9 and
	// 7 bytes; see the /api/observers/{id}/neighbors schema), and status is
	// only ever compared against "responded", so 32 bytes leaves room for a
	// future status word while capping what one entry can store and render.
	// An oversized status is dropped (stored as "") and the neighbor kept --
	// the same keep-the-neighbor, drop-the-field policy as an oversized
	// scope string.
	maxReportStatusBytes = 32

	// maxReportNeighbors bounds how many neighbor entries one report may
	// contribute. The firmware's own report is 10 KB-capped and truncates by
	// ordering (see handleNeighborsReport); a minimal entry
	// {"pubkey":"<64 hex>","status":"timeout"}, is ~95 bytes, so a legitimate
	// 10 KB report carries at most ~110 entries. 256 is over twice that, and
	// caps per-report write work at 256 conditional-UPDATE transactions for
	// configured_scope plus 256 observer_neighbors and 256
	// observer_neighbor_metrics inserts. Entries past the cap are dropped from
	// the tail, matching how the firmware already shortens an oversized
	// report.
	maxReportNeighbors = 256

	// maxReportFutureSkew is how far ahead of ingest time a report timestamp
	// may be and still count as evidence.
	//
	// Upstream proposes 5 minutes. We use 15 because that is already this
	// repo's threshold for "this observer's clock is wrong": resolveRxTime's
	// naiveTolerance (#1463) is 15 minutes, and the clock-skew chip/banner
	// RecordNaiveSkew feeds (#1478) is calibrated to the same number. One
	// number for operators to reason about beats importing a second one.
	//
	// Why not resolveRxTime's 14-hour hard reject: that bound exists only
	// because naive (zone-less) timestamps are parsed as UTC, which makes a
	// UTC+14 observer look 14 hours ahead. normalizeReportTS accepts ONLY
	// zone-aware RFC3339, so that entire class is already rejected before
	// this check — nothing legitimate reaches this path more than clock jitter
	// ahead of now.
	//
	// The cost of 15 over 5 scales with the window and has two effects. A
	// report stamped at the edge of the window dominates the scope
	// last-write-wins for up to 15 minutes. More sharply, it also FREEZES
	// that observer's Direct Neighbors snapshot for up to 15 minutes:
	// TouchObserverNeighborsReport stores MAX(stored, incoming) as
	// last_neighbors_report_at, and ReplaceObserverNeighbors skips every
	// report whose timestamp is not the stored one, so each genuine report
	// in that window is ignored. A publisher that keeps re-sending now+15m
	// can renew the freeze indefinitely -- but only on a topic it can
	// already publish to, where an empty report would stall the snapshot
	// just as well. Without any bound the freeze lasts until the claimed
	// timestamp arrives, which for a year-9999 report is forever.
	maxReportFutureSkew = 15 * time.Minute

	// maxReportNeighborsTotal bounds a report's total_neighbors (#633 M0),
	// the firmware's own count of its zero-hop neighbour table. The list in
	// the same report is capped at 20 entries / 10 KB, so the total can
	// legitimately exceed the list; it cannot exceed the table, which is
	// MAX_NEIGHBOURS entries. Every variant in the observer firmware
	// (release/observer-1.19.0, variants/*/platformio.ini) builds with
	// MAX_NEIGHBOURS=50 or 8. 1000 is 20x the largest, so a custom build
	// with a bigger table still fits, while a value no radio can hold is
	// stored as NULL rather than shown as "12 of 100000 listed". Upstream
	// (#2300) uses 100000; ours is tighter for that display reason only.
	maxReportNeighborsTotal = 1000
)

// normalizeNodePubkey validates a report-supplied node public key and returns
// it in the lowercase-hex form nodes.public_key uses. Report keys are
// uppercase on the wire; the FULL 64 characters are preserved — the key is
// lowercased, never truncated to a prefix, so node identity is unchanged by
// validation.
//
// Anything that is not exactly nodePubkeyHexLen hex characters is rejected
// (ok=false): the empty string, a short legacy prefix, a 65-character key, and
// any value carrying a non-hex byte. Such a key can only ever name a node that
// cannot exist, so rejecting it costs nothing and keeps junk out of
// observer_neighbors / observer_neighbor_metrics, whose rows are inserted
// verbatim with no foreign key back to nodes.
//
// Note the asymmetry with observer ids, which are deliberately NOT validated
// this way: an observer id is an operator-chosen MQTT topic segment, and the
// CI fixture contains a real one ("kpabap") that is not a public key at all.
func normalizeNodePubkey(raw string) (string, bool) {
	if len(raw) != nodePubkeyHexLen {
		return "", false
	}
	out := []byte(raw)
	for i, c := range out {
		switch {
		case c >= '0' && c <= '9', c >= 'a' && c <= 'f':
			// already canonical
		case c >= 'A' && c <= 'F':
			out[i] = c + ('a' - 'A')
		default:
			return "", false
		}
	}
	return string(out), true
}

// reportScopeTooLong reports whether a raw scope string exceeds
// maxReportScopeBytes. Length is measured in bytes, not runes: the bound
// exists to cap storage and normalization work, and region names are ASCII in
// every deployment we have (the "#" prefix regions.Normalize adds is itself
// one byte).
func reportScopeTooLong(raw string) bool {
	return len(raw) > maxReportScopeBytes
}

// storedScopeTooLong is reportScopeTooLong for an already-normalized scope
// string, applied at the row-creating boundary (see maxStoredScopeBytes).
func storedScopeTooLong(normalized string) bool {
	return len(normalized) > maxStoredScopeBytes
}

// reportStatusTooLong reports whether a neighbor entry's status string
// exceeds maxReportStatusBytes.
func reportStatusTooLong(status string) bool {
	return len(status) > maxReportStatusBytes
}

// reportNeighborsTotal reads a report's total_neighbors (#633 M0) and returns
// it only when it is believable against the number of list entries that
// arrived; otherwise nil, which is stored as NULL. The firmware omits the
// field when it does not know the total (MQTTPayloadBuilder: only written
// when total_neighbors >= 0), so absent is the common "unknown" case.
//
// JSON numbers decode as float64. A non-number, a fraction or a value outside
// the int32 range is rejected here, before the conversion, so the
// believability check below only ever sees an exact integer.
func reportNeighborsTotal(raw interface{}, arrived int) *int {
	f, ok := raw.(float64)
	if !ok || f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
		return nil
	}
	n := int(f)
	if !neighborsTotalBelievable(n, arrived) {
		return nil
	}
	return &n
}

// neighborsTotalBelievable is the one rule for trusting a reported total
// (upstream #2300's rule plus a bound): it is at least the number of entries
// that arrived, since the firmware's list is a subset of its table, and at
// most maxReportNeighborsTotal. Shared by the handler (against the report's
// own list length) and by ReplaceObserverNeighbors' row-creating boundary
// (against the entries it was handed).
func neighborsTotalBelievable(total, arrived int) bool {
	return total >= arrived && total <= maxReportNeighborsTotal
}
