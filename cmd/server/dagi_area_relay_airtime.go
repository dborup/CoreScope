package main

// #1829 M2 — Analytics › Areas (DAGI): "Seen relay airtime, at least" on
// a kommune's card. A list, not a badge: no rank and no winner (the
// measurement on the issue, 28 December 2026: what the observers see is
// too small and too uneven a part of the real airtime to name one
// repeater the busiest).
//
// Every figure comes from passes that already run; the area pass adds no
// packet scan:
//
//   - seenAirtimePct is the repeater relay pass's EstAirtimePct24h (#697,
//     repeater_liveness.go): LoRa time on air of each transmission the
//     repeater was seen relaying in a flood path an observer heard, its
//     own adverts left out, over the 24 h before that pass ran. The same
//     relayAirtime / lora.TimeOnAir formula as the Airtime tab and Relay
//     Airtime Share (relay_airtime_share.go), per repeater instead of per
//     packet type. A hop that names more than one node is credited to
//     nobody (confirmedRelayKey).
//   - observers is how many visible observers saw it relay: the relay
//     pass's relayObservers (relay_observers.go), the observers whose own
//     flood path named it in the same 24 h, less hidden identities. #2115:
//     one rule with the node answers, which give the same figure: every
//     visible repeater with at least the limit is listed, and a repeater no
//     visible observer saw relay carries no count (absent, never 0), so a
//     row says no more about observers than the node answers do.
//   - reportedTxAirtimePct is, for a repeater that is itself a listed
//     observer, the transmit share its own airtime counter reports
//     (observer_metrics.tx_air_secs, airtimeShare): everything it sends,
//     its own adverts and direct-routed packets too. One read query per
//     pass, for the listed repeater-observers only.
//
// The pass reads the relay pass the repeater recomputer published (every
// 5 minutes by default), so its 24 h may end up to that much before or
// after windowTo; relayAirtime.windowTo says when. Hidden and blacklisted
// repeaters are in no list and no count (the busiest list's visibility,
// relayBy), observers with a hidden identity in no observer count, and a
// hidden observer identity reports nothing.
//
// Config for the customizer later (AGENTS.md rule 8): the 0.5 % limit.

import (
	"encoding/json"
	"math"
	"sort"
	"strings"
	"time"
)

// dagiRelayAirtimeMinPct is the least seen relay airtime, in percent of
// 24 h, a repeater needs to be listed.
const dagiRelayAirtimeMinPct = 0.5

// dagiRelayAirtimeWindowHours is the span seen relay airtime covers
// (relayAirtimeHours).
const dagiRelayAirtimeWindowHours = 24

// DagiAreaRelayAirtime is a kommune's "Seen relay airtime, at least" list.
type DagiAreaRelayAirtime struct {
	MinPct      float64 `json:"minPct"`
	WindowHours int     `json:"windowHours"`
	// WindowTo is when the relay pass the figures come from ran: its 24 h
	// end there. Absent before the first relay pass.
	WindowTo string `json:"windowTo,omitempty"`
	// Repeaters is every visible repeater in the kommune with at least
	// MinPct, most seen airtime first, then name and key. Never null.
	Repeaters []DagiAreaRelayAirtimeRepeater `json:"repeaters"`
}

// DagiAreaRelayAirtimeRepeater is one repeater of the list.
type DagiAreaRelayAirtimeRepeater struct {
	PublicKey string `json:"publicKey"`
	Name      string `json:"name"`
	// SeenAirtimePct is the repeater's est_airtime_pct_24h: a lower bound.
	SeenAirtimePct float64 `json:"seenAirtimePct"`
	// Observers is how many visible observers saw it relay; absent when
	// none did (#2115).
	Observers int `json:"observers,omitempty"`
	// ReportedTxAirtimePct is the transmit share the repeater reports as an
	// observer, over ReportedHours (the last 24 h, or since its last
	// restart; at least 30 minutes); both absent when it is no listed
	// observer or reports no recent counter.
	ReportedTxAirtimePct *float64 `json:"reportedTxAirtimePct,omitempty"`
	ReportedHours        *float64 `json:"reportedHours,omitempty"`
}

// reportedAirtime is a repeater-observer's own transmit share.
type reportedAirtime struct {
	pct, hours float64
}

// publishedRelaySnapshot is the relay pass the repeater recomputer
// published, built once inline when there is none yet, as
// GetRepeaterRelayInfoMap does. Must not be called with s.mu held.
func (s *PacketStore) publishedRelaySnapshot() *repeaterRelaySnapshot {
	s.GetRepeaterRelayInfoMap(s.config.GetHealthThresholds().RelayActiveHours)
	s.repeaterEnrichMu.Lock()
	defer s.repeaterEnrichMu.Unlock()
	return s.repeaterRelaySnapshot
}

// dagiRelayListed is the visible repeater an (in a kommune) when it has
// enough seen relay airtime to be listed; ok false otherwise. The
// visibility is the busiest list's: relayBy leaves hidden identities out.
func (b *dagiAreaBuilder) dagiRelayListed(an *dagiAreaNode, relay *repeaterRelaySnapshot) (RepeaterRelayInfo, bool) {
	if relay == nil || an.slots[DagiKommune] < 0 || !dagiIsRepeater(&an.m) || b.relayBy[resolvedPubkeyHash(an.n.PublicKey)] != an {
		return RepeaterRelayInfo{}, false
	}
	info, ok := lookupRelayInfo(relay.info, an.n.PublicKey)
	return info, ok && info.EstAirtimePct24h >= dagiRelayAirtimeMinPct
}

// relayAirtimeReporters is the listed observers among the repeaters the
// lists will show, by lower-case key: whose own airtime to read.
func (b *dagiAreaBuilder) relayAirtimeReporters(relay *repeaterRelaySnapshot) []string {
	var keys []string
	for an := range b.listed {
		if _, ok := b.dagiRelayListed(an, relay); ok {
			keys = append(keys, strings.ToLower(an.n.PublicKey))
		}
	}
	return keys
}

// fillRelayAirtime puts each kommune's list into its row. Run after the
// transmissions (it reads no store data).
func (b *dagiAreaBuilder) fillRelayAirtime(relay *repeaterRelaySnapshot, reported map[string]reportedAirtime) {
	if relay == nil {
		return
	}
	visible := map[string]bool{}
	observerVisible := func(id string) bool {
		v, ok := visible[id]
		if !ok {
			v = !identityHidden(b.cfg, id, b.names[id], b.roster[id])
			visible[id] = v
		}
		return v
	}
	for _, an := range b.nodes {
		info, ok := b.dagiRelayListed(an, relay)
		if !ok {
			continue
		}
		pk := strings.ToLower(an.n.PublicKey)
		r := DagiAreaRelayAirtimeRepeater{PublicKey: an.n.PublicKey, Name: an.n.Name, SeenAirtimePct: info.EstAirtimePct24h}
		for _, id := range relay.relayObservers[pk] {
			if observerVisible(id) {
				r.Observers++
			}
		}
		if rep, ok := reported[pk]; ok && b.listed[an] {
			pct, hours := rep.pct, rep.hours
			r.ReportedTxAirtimePct, r.ReportedHours = &pct, &hours
		}
		c := &b.rows[an.slots[DagiKommune]]
		c.relayAirtime = append(c.relayAirtime, r)
	}
	for si := range b.rows {
		if l := b.rows[si].relayAirtime; len(l) > 1 {
			sort.Slice(l, func(i, j int) bool { return dagiRelayAirtimeLess(l[i], l[j]) })
		}
	}
}

// dagiRelayAirtimeLess orders the list: most seen airtime first, then name,
// then key, so equal figures keep a stable order. An order, not a rank.
func dagiRelayAirtimeLess(a, b DagiAreaRelayAirtimeRepeater) bool {
	if a.SeenAirtimePct != b.SeenAirtimePct {
		return a.SeenAirtimePct > b.SeenAirtimePct
	}
	if a.Name != b.Name {
		return a.Name < b.Name
	}
	return a.PublicKey < b.PublicKey
}

// relayAirtime is kommune slot si's list for the overview; nil for any
// other layer.
func (st *dagiAreaStats) relayAirtime(l DagiLayer, si int32) *DagiAreaRelayAirtime {
	if l != DagiKommune {
		return nil
	}
	out := &DagiAreaRelayAirtime{MinPct: dagiRelayAirtimeMinPct, WindowHours: dagiRelayAirtimeWindowHours,
		Repeaters: append([]DagiAreaRelayAirtimeRepeater{}, st.rows[si].relayAirtime...)}
	if !st.relayAirtimeAt.IsZero() {
		out.WindowTo = st.relayAirtimeAt.UTC().Format(time.RFC3339)
	}
	return out
}

// listedObserverIDs is the observer IDs, as stored, of the listed
// observers whose normalised key is in keys.
func listedObserverIDs(listed []Observer, keys []string) []string {
	if len(keys) == 0 {
		return nil
	}
	want := make(map[string]bool, len(keys))
	for _, k := range keys {
		want[k] = true
	}
	var ids []string
	for _, o := range listed {
		if k, ok := normalizeObserverKey(o.ID); ok && want[k] {
			ids = append(ids, o.ID)
		}
	}
	return ids
}

// reportedTxAirtime is the transmit share each of the observers ids
// reports over the 24 h before now (airtimeShare of its tx_air_secs
// samples), by normalised key; an observer without a usable stretch is
// left out. One query over the observer_metrics primary key.
func (db *DB) reportedTxAirtime(ids []string, now time.Time) (map[string]reportedAirtime, error) {
	if db == nil || db.conn == nil || len(ids) == 0 || !db.hasObserverMetrics() {
		return nil, nil
	}
	arg, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	since := now.Add(-dagiRelayAirtimeWindowHours * time.Hour).Format(time.RFC3339)
	rows, err := db.conn.Query(`SELECT observer_id, timestamp, tx_air_secs FROM observer_metrics
		WHERE observer_id IN (SELECT value FROM json_each(?)) AND timestamp >= ? ORDER BY observer_id, timestamp`, string(arg), since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	pts := map[string][]airtimePoint{}
	for rows.Next() {
		var oid, ts string
		var secs *int
		if err := rows.Scan(&oid, &ts, &secs); err != nil {
			return nil, err
		}
		at, err := time.Parse(time.RFC3339, ts)
		if err != nil {
			continue
		}
		pts[oid] = append(pts[oid], airtimePoint{At: at, Secs: secs})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := map[string]reportedAirtime{}
	for oid, p := range pts {
		k, ok := normalizeObserverKey(oid)
		if !ok {
			continue
		}
		if pct, stretch := airtimeShare(p, now); pct != nil {
			out[k] = reportedAirtime{pct: *pct, hours: math.Round(stretch.Span().Hours()*100) / 100}
		}
	}
	return out, nil
}
