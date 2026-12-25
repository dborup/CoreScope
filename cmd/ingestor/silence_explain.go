package main

// #1389 M2 — explain groups away, for the hidden trial log of likely power
// cuts (silence_trial.go is the detector, silence_trial_store.go the log).
//
// When an entry is logged, the runner works out what else could explain it
// and stores that on the entry (silence_groups.explanation, JSON of
// silencetrial.Explanation). An explained entry stays in the log, open or
// ended like any other, so the owner can score it: the trial then measures
// the explanations too. The reasons, in the plan's order (#1389 §4 M2):
//
//   - observer-quiet: observers that heard members went quiet with them.
//     An observer counts for a member when the member's logged observers
//     (silence_heard_by.go) list it at most observerLookbackHours before
//     the member's last heard; it is quiet when its last packet
//     (observers.last_packet_at) is older than minSilenceMinutes, the same
//     bar the repeaters are held to. A member only quiet observers heard is
//     "quiet-only"; one also heard by an observer the observers table does
//     not know is not (that one may still hear it). This must not explain a real cut away: an observer on
//     mains goes down in the same cut as the repeaters it hears. So
//     observer-quiet explains the entry only when the group no longer meets
//     the rule without its quiet-only members AND every quiet observer of
//     those members is known to be more than observerKm from every member.
//     When the group falls without them but one of those observers is
//     near, or of unknown position, it cannot tell: no reason, cannotTell
//     is set, and the entry stays a candidate. Either way the entry lists
//     the quiet observers and how many members only they heard;
//   - one-packet: every member's last heard is one observation of one
//     transmission. The ingestor stamps every relay of an observed path
//     with the observation's time and notes that observation's observer,
//     so the members share the second of their last heard and an observer
//     noted at that second;
//   - thin-coverage: at most one observer with a known position within
//     observerKm of a member delivered a packet within
//     observerLookbackHours before the group's since (so an observer that
//     went down in the cut still counts). Not when it cannot tell, nor when
//     any quiet observer of members is near the group (or of unknown
//     position): in a town whose own observer went down with its
//     repeaters, thin coverage is the same open question, and the entry
//     stays a candidate;
//   - network-wide: the national guard tripped (every network-wide entry).
//
// Cost: only when an entry is logged (a few a day at most), one read of the
// observers with their positions (an indexed join, a few hundred rows) and
// O(members × (observers per member + observers)) work. Nothing per packet,
// nothing per tick, and nothing at all with the trial off.

import (
	"context"
	"database/sql"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// silenceMaxQuietObservers bounds the quiet observers listed per entry.
const silenceMaxQuietObservers = 50

// silenceObserverState is what the explanation needs of one observer.
type silenceObserverState struct {
	LastPacket int64 // unix ms of its last packet; 0 when unknown
	Lat, Lon   float64
	HasPos     bool
}

// explainSilenceEntry works out the explanation of e at now. obs is keyed
// by lower-case observer id.
func explainSilenceEntry(e *silenceEntry, obs map[string]silenceObserverState, set silencetrial.Settings, now time.Time) silencetrial.Explanation {
	x := silencetrial.Explanation{Reasons: []string{}}
	if e.Kind == silencetrial.KindNetworkWide {
		x.Reasons = append(x.Reasons, silencetrial.ReasonNetworkWide)
		return x
	}
	nowMs := now.UnixMilli()
	lookback := int64(set.ObserverLookbackHours) * time.Hour.Milliseconds()
	quietBar := int64(set.MinSilenceMinutes) * time.Minute.Milliseconds()
	near := func(lat, lon float64) bool {
		for _, m := range e.Members {
			if silenceKm(m.Lat, m.Lon, lat, lon) <= set.ObserverKm {
				return true
			}
		}
		return false
	}

	// Coverage: the observers near the group that delivered before the
	// silence began.
	sinceMs := e.Since.UnixMilli()
	for _, o := range obs {
		if o.HasPos && o.LastPacket > 0 && o.LastPacket >= sinceMs-lookback && near(o.Lat, o.Lon) {
			x.NearbyObservers++
		}
	}

	// Each member's recent observers: live, quiet or unknown.
	quiet := map[string]*silencetrial.QuietObserver{}
	quietOnly := make([]bool, len(e.Members))
	var mine []string
	for i, m := range e.Members {
		from := m.LastHeard.UnixMilli() - lookback
		live, unknown := false, false
		mine = mine[:0]
		for _, h := range m.HeardBy {
			if h.At < from {
				continue
			}
			id := strings.ToLower(h.Observer)
			st, known := obs[id]
			if !known || st.LastPacket == 0 {
				unknown = true // it may still hear the member
				continue
			}
			if nowMs-st.LastPacket <= quietBar {
				live = true
				continue
			}
			q := quiet[id]
			if q == nil {
				q = &silencetrial.QuietObserver{Observer: h.Observer, LastPacketAt: st.LastPacket, Near: !st.HasPos || near(st.Lat, st.Lon)}
				quiet[id] = q
			}
			mine = append(mine, id)
		}
		if live || unknown || len(mine) == 0 {
			continue
		}
		quietOnly[i] = true
		x.QuietOnlyMembers++
		for j, id := range mine {
			if !silenceSeenBefore(mine[:j], id) {
				quiet[id].OnlyMembers++
			}
		}
	}

	if x.QuietOnlyMembers > 0 && !silenceStandsWithout(e.Members, quietOnly, set) {
		cannotTell := false
		for _, q := range quiet {
			if q.OnlyMembers > 0 && q.Near {
				cannotTell = true
				break
			}
		}
		if cannotTell {
			x.CannotTell = true
		} else {
			x.Reasons = append(x.Reasons, silencetrial.ReasonObserverQuiet)
		}
	}
	if silenceOnePacket(e.Members) {
		x.Reasons = append(x.Reasons, silencetrial.ReasonOnePacket)
	}
	// A quiet observer near the group may be down in the same cut (review
	// F1), whether or not the group stands without the members only it
	// heard: then thin coverage explains nothing either.
	nearQuiet := false
	for _, q := range quiet {
		nearQuiet = nearQuiet || q.Near
	}
	if !x.CannotTell && !nearQuiet && x.NearbyObservers <= 1 {
		x.Reasons = append(x.Reasons, silencetrial.ReasonThinCoverage)
	}

	for _, q := range quiet {
		x.QuietObservers = append(x.QuietObservers, *q)
	}
	sort.Slice(x.QuietObservers, func(i, j int) bool {
		a, b := x.QuietObservers[i], x.QuietObservers[j]
		if a.OnlyMembers != b.OnlyMembers {
			return a.OnlyMembers > b.OnlyMembers
		}
		return a.Observer < b.Observer
	})
	if len(x.QuietObservers) > silenceMaxQuietObservers {
		x.QuietObservers = x.QuietObservers[:silenceMaxQuietObservers]
	}
	return x
}

func silenceSeenBefore(ids []string, id string) bool {
	for _, v := range ids {
		if v == id {
			return true
		}
	}
	return false
}

// silenceStandsWithout reports whether the members not dropped still meet
// the rule: minRepeaters from minSites sites.
func silenceStandsWithout(members []silenceEntryNode, drop []bool, set silencetrial.Settings) bool {
	// The detector's own site rule, on scratch sensors (this runs only when
	// an entry is logged).
	rest := make([]*silenceSensor, 0, len(members))
	for i, m := range members {
		if !drop[i] {
			rest = append(rest, &silenceSensor{lat: m.Lat, lon: m.Lon})
		}
	}
	return len(rest) >= set.MinRepeaters && silenceSites(rest, float64(set.SiteMeters)/1000) >= set.MinSites
}

// silenceOnePacket reports whether every member (two or more) was last
// heard in the same second through one observer noted at that second.
func silenceOnePacket(members []silenceEntryNode) bool {
	if len(members) < 2 {
		return false
	}
	sec := members[0].LastHeard.Unix()
	var common []string
	for i, m := range members {
		if m.LastHeard.Unix() != sec {
			return false
		}
		var at []string
		for _, h := range m.HeardBy {
			if h.At/1000 == sec {
				at = append(at, strings.ToLower(h.Observer))
			}
		}
		if i == 0 {
			common = at
		} else {
			kept := common[:0]
			for _, id := range common {
				if silenceSeenBefore(at, id) {
					kept = append(kept, id)
				}
			}
			common = kept
		}
		if len(common) == 0 {
			return false
		}
	}
	return true
}

// silenceObserversQuery reads every observer that ever delivered a packet,
// with its own node's position.
const silenceObserversQuery = `SELECT o.id, o.last_packet_at, n.lat, n.lon FROM observers o
	LEFT JOIN nodes n ON n.public_key = lower(o.id) WHERE o.last_packet_at IS NOT NULL`

// readSilenceObservers is the observers that ever delivered a packet, with
// their own node's position when it has a real one. Observer ids are the
// node's key; nodes keys are stored lower case.
func readSilenceObservers(ctx context.Context, db *sql.DB) (map[string]silenceObserverState, error) {
	rows, err := db.QueryContext(ctx, silenceObserversQuery)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]silenceObserverState{}
	for rows.Next() {
		var id, last string
		var lat, lon sql.NullFloat64
		if err := rows.Scan(&id, &last, &lat, &lon); err != nil {
			return nil, err
		}
		t, ok := parseSilenceSeen(last)
		if !ok {
			continue
		}
		st := silenceObserverState{LastPacket: t.UnixMilli()}
		if lat.Valid && lon.Valid && silenceValidPosition(lat.Float64, lon.Float64) {
			st.Lat, st.Lon, st.HasPos = lat.Float64, lon.Float64, true
		}
		out[strings.ToLower(id)] = st
	}
	return out, rows.Err()
}
