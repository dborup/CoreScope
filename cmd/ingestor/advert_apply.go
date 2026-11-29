package main

import (
	"log"
	"strings"
	"sync"
	"time"
)

// #1048: only an advert newer than the newest one already applied for a
// pubkey may change the node's name/role/position and log a Node Change.
//
// The advert timestamp is the node's own RTC time (Mesh::createAdvert:
// `_rtc->getCurrentTime()`, uint32 unix seconds) and it is covered by the
// Ed25519 signature together with the pubkey and appdata (docs/payloads.md),
// so copies of one advert can never disagree on it. The firmware itself
// drops an advert whose timestamp is not above the last one it accepted
// from that contact (BaseChatMesh::onAdvertRecv, "replay attacks").
//
// That clock can jump backwards: a board without an RTC chip restarts at a
// fixed time on every reboot (VolatileRTCClock, ArduinoHelpers.h: May 2024),
// and an operator can set any time. The firmware rule would freeze such a
// node on its old name; here an older timestamp is accepted once the last
// applied advert is at least advertClockResetGrace old (logged as a clock
// anomaly). Copies of an advert already stored (isNew == false) never
// apply, so a late copy of a pre-reset advert cannot flip the node back.

// advertClockResetGrace is how long an applied advert's timestamp blocks an
// older one. Late copies arrive within seconds to minutes (relay paths, an
// observer that delivers late); the #1048 flip burst lasted two minutes.
const advertClockResetGrace = 10 * time.Minute

// advertAppliedMaxEntries caps the map. An entry older than the grace
// window decides nothing (a newer advert applies, an older one applies as a
// clock reset), so dropping such entries loses no state; only nodes that
// adverted within the last advertClockResetGrace hold a live entry.
const advertAppliedMaxEntries = 50000

// advertApplied is the newest applied advert of one pubkey: its timestamp
// and the ingest time it was applied at.
type advertApplied struct {
	ts uint32
	at time.Time
}

type advertDecision uint8

const (
	advertApply           advertDecision = iota // newer than anything applied
	advertApplyClockReset                       // older, but the last apply is past the grace window
	advertSkipCopy                              // a copy of an advert already stored
	advertSkipOlder                             // older (or equal) inside the grace window
)

func (d advertDecision) applied() bool { return d == advertApply || d == advertApplyClockReset }

func (d advertDecision) String() string {
	switch d {
	case advertApply:
		return "apply"
	case advertApplyClockReset:
		return "apply-clock-reset"
	case advertSkipCopy:
		return "skip-copy"
	case advertSkipOlder:
		return "skip-older"
	}
	return "unknown"
}

// decideAdvertApply is the #1048 rule. prev/known is the map entry for the
// pubkey, ts the advert's signed timestamp, isNew whether this is the first
// stored copy of the transmission.
func decideAdvertApply(prev advertApplied, known bool, ts uint32, isNew bool, now time.Time) advertDecision {
	if !isNew {
		return advertSkipCopy
	}
	if !known || ts > prev.ts {
		return advertApply
	}
	if now.Sub(prev.at) >= advertClockResetGrace {
		return advertApplyClockReset
	}
	return advertSkipOlder
}

// advertState is the per-pubkey map and its lock. advertMu is held across
// the decision AND the node write, so the order of writes matches the
// order of decisions when several MQTT sources ingest at once; the write is
// one statement on the ingestor's single SQLite connection, which
// serialises it anyway.
type advertState struct {
	advertMu         sync.Mutex
	advertApplied    map[string]advertApplied
	advertAppliedMax int
	advertPrunedAt   time.Time
	advertNow        func() time.Time
}

func (s *Store) initAdvertState(now func() time.Time) {
	if now == nil {
		now = time.Now
	}
	s.advertApplied = make(map[string]advertApplied)
	s.advertAppliedMax = advertAppliedMaxEntries
	s.advertNow = now
}

// UpsertAdvertNode is the advert path's node write. Every copy refreshes
// last_seen exactly as UpsertNode does (and creates the row of an unknown
// node); only an applied advert also writes name/role/position and runs the
// Node Changes diff.
func (s *Store) UpsertAdvertNode(pubKey, name, role string, lat, lon *float64, lastSeen string, advertTs uint32, isNew bool) (advertDecision, error) {
	key := strings.ToLower(pubKey)
	s.advertMu.Lock()
	defer s.advertMu.Unlock()
	now := s.advertNow()
	prev, known := s.advertApplied[key]
	d := decideAdvertApply(prev, known, advertTs, isNew, now)
	if !d.applied() {
		return d, s.upsertNodeRow(pubKey, name, role, lat, lon, lastSeen, false)
	}
	if d == advertApplyClockReset {
		log.Printf("[node-changes] clock went backwards for %s: advert ts %d after %d (applied %s ago)",
			truncPubKey(pubKey), advertTs, prev.ts, now.Sub(prev.at).Round(time.Second))
	}
	if err := s.UpsertNode(pubKey, name, role, lat, lon, lastSeen); err != nil {
		return d, err
	}
	s.rememberAdvertLocked(key, advertApplied{ts: advertTs, at: now})
	return d, nil
}

// rememberAdvertLocked records an applied advert. Caller holds advertMu.
// At the cap it first drops the entries past the grace window (at most
// once a minute); a map still full of live entries refuses the new one.
func (s *Store) rememberAdvertLocked(key string, v advertApplied) {
	if _, ok := s.advertApplied[key]; !ok && len(s.advertApplied) >= s.advertAppliedMax {
		if v.at.Sub(s.advertPrunedAt) >= time.Minute {
			s.advertPrunedAt = v.at
			for k, e := range s.advertApplied {
				if v.at.Sub(e.at) >= advertClockResetGrace {
					delete(s.advertApplied, k)
				}
			}
		}
		if len(s.advertApplied) >= s.advertAppliedMax {
			return
		}
	}
	s.advertApplied[key] = v
}

func (s *Store) advertAppliedLen() int {
	s.advertMu.Lock()
	defer s.advertMu.Unlock()
	return len(s.advertApplied)
}

// warmAdvertApplied rebuilds the map from the adverts stored inside the
// grace window: the newest timestamp per pubkey, at the ingest time of its
// first copy (first_seen is the ingest clock, #1370). Older entries would
// decide nothing, so the query is bounded by the window, not by retention.
// Best effort: an error is logged and the map starts empty.
func (s *Store) warmAdvertApplied() {
	now := s.advertNow()
	cutoff := now.Add(-advertClockResetGrace).UTC().Format(time.RFC3339)
	rows, err := s.db.Query(`
		SELECT from_pubkey, CAST(json_extract(decoded_json, '$.timestamp') AS INTEGER), first_seen
		FROM transmissions
		WHERE payload_type = ? AND first_seen >= ? AND from_pubkey IS NOT NULL AND from_pubkey != ''`,
		PayloadADVERT, cutoff)
	if err != nil {
		log.Printf("[node-changes] advert warm-up (non-fatal): %v", err)
		return
	}
	defer rows.Close()
	s.advertMu.Lock()
	defer s.advertMu.Unlock()
	for rows.Next() {
		var pk, firstSeen string
		var ts int64
		if err := rows.Scan(&pk, &ts, &firstSeen); err != nil || ts <= 0 || ts > int64(^uint32(0)) {
			continue
		}
		at, err := time.Parse(time.RFC3339, firstSeen)
		if err != nil {
			continue
		}
		key := strings.ToLower(pk)
		if e, ok := s.advertApplied[key]; ok && (uint32(ts) < e.ts || (uint32(ts) == e.ts && !at.After(e.at))) {
			continue
		}
		s.rememberAdvertLocked(key, advertApplied{ts: uint32(ts), at: at})
	}
	if err := rows.Err(); err != nil {
		log.Printf("[node-changes] advert warm-up (non-fatal): %v", err)
	}
}

func truncPubKey(pk string) string {
	if len(pk) > 16 {
		return pk[:16]
	}
	return pk
}
