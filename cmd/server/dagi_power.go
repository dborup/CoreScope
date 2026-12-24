package main

// #1037 M1 and M3 — resilience per kommune: the power sources of an area's
// repeaters, and of the repeaters it depends on (#1036 M2).
//
//   - M1: GET /api/analytics/dagi-area carries power: how many of the
//     area's repeaters have an approved station with power sources, their
//     classes (powerCutClass, the Power cut tab's), and the named stations.
//     Enough says whether shares may be shown at all (owner, 2026-12-24:
//     no percentages or colours before an area has at least
//     dagiPowerMinStations stations with power data and half its repeaters).
//   - M3: GET /api/analytics/dagi-links/cuts?area= carries each listed
//     cut's power class (unknown when its station is not shown), and the
//     owner of a cut whose power is unknown sees a hint on their account
//     page (GET /api/account: links[].powerHint), never anyone else. The
//     hint asks only when the node's own approved station gives no power
//     source, also when that station is withheld (#1705): the owner is not
//     asked for what they already gave.
//
// Which stations count is the station card's rule (visibleStations): a
// hidden, blacklisted, moved or unpositioned station is neither counted
// nor named. Which repeaters an area has is the area pass's (its members
// and their slots), so power.repeaters is the card's own Repeaters.
//
// Cost: one pass over the visible stations (dozens) with one map lookup
// each, against a pk → member index of the area pass (O(members), the
// visible nodes in an area), when the 30 s cache misses or the visibility
// generation, the claim epoch or the area pass changes. A request is one
// map lookup. Read-only: nothing is written.
//
// Config for later (AGENTS.md rule 8): dagiPowerMinStations,
// dagiPowerMinShare and the list cap as server config dagi.resilience;
// they are honesty rules, not display taste, so no customizer entry.

import (
	"context"
	"log"
	"time"
)

const dagiPowerTTL = 30 * time.Second

// dagiPowerMinStations and the share (half) are the owner's bar for shares.
const dagiPowerMinStations = 5

// dagiPowerMaxListed caps an area's station list (the counts cover every
// station). A variable so a test can lower it.
var dagiPowerMaxListed = 20

// DagiAreaPower is an area's power block.
type DagiAreaPower struct {
	Repeaters int               `json:"repeaters"` // = row.repeaters
	WithPower int               `json:"withPower"` // of them, with an approved station that gives power sources
	Classes   PowerClassCounts  `json:"classes"`   // every shown station of the area's repeaters, unknown included
	Stations  []PowerCutStation `json:"stations"`  // those with power sources, best class first; at most dagiPowerMaxListed
	Truncated bool              `json:"truncated"`
	// Enough: at least dagiPowerMinStations with power and half the
	// repeaters; only then may a page show shares.
	Enough bool `json:"enough"`
}

// AccountPowerHint is on an owner's own link when the node is a repeater
// every counted link of CutOff others went through (#1036 M2) and its
// power source is not known (#1037 M3).
type AccountPowerHint struct {
	CutOff int `json:"cutOff"`
	Hours  int `json:"hours"` // the window; 0 = unlimited
}

func dagiPowerEnough(withPower, repeaters int) bool {
	return withPower >= dagiPowerMinStations && withPower*2 >= repeaters
}

// dagiPowerSnapshot is one join of the visible stations with an area pass.
type dagiPowerSnapshot struct {
	gen   visibilityGen
	epoch uint64
	stats *dagiAreaStats
	at    time.Time
	class map[string]string        // every visible station's class, by lower-case key
	slots map[int32]*DagiAreaPower // areas with at least one station of a repeater
	// powered: every station in force that gives power sources, withheld
	// ones included (#1705). For the owner hint only; never served.
	powered map[string]bool
}

// buildDagiPower joins the stations with the pass. Only repeaters count
// (the denominator is the card's Repeaters).
func buildDagiPower(stations []visibleStation, st *dagiAreaStats) *dagiPowerSnapshot {
	p := &dagiPowerSnapshot{stats: st, class: make(map[string]string, len(stations)), slots: map[int32]*DagiAreaPower{}}
	var member map[string]int
	if st != nil && len(stations) > 0 {
		member = make(map[string]int, len(st.members))
		for i := range st.members {
			member[st.members[i].pk] = i
		}
	}
	for i := range stations {
		v := &stations[i]
		p.class[v.pk] = v.class
		mi, ok := member[v.node.PublicKey]
		if !ok || !dagiIsRepeater(&st.members[mi]) {
			continue
		}
		for _, si := range st.members[mi].slots {
			if si < 0 {
				continue
			}
			a := p.slots[si]
			if a == nil {
				a = &DagiAreaPower{Stations: []PowerCutStation{}}
				p.slots[si] = a
			}
			a.Classes.add(v.class)
			if v.class != PowerUnknown {
				a.WithPower++
				a.Stations = append(a.Stations, v.powerCutStation())
			}
		}
	}
	for _, a := range p.slots {
		sortPowerCutStations(a.Stations)
		if len(a.Stations) > dagiPowerMaxListed {
			a.Stations, a.Truncated = append([]PowerCutStation(nil), a.Stations[:dagiPowerMaxListed]...), true
		}
	}
	return p
}

// forSlot is the block of an area with repeaters Row.Repeaters; a fresh
// value, so the caller may keep it.
func (p *dagiPowerSnapshot) forSlot(si int32, repeaters int) *DagiAreaPower {
	out := DagiAreaPower{Stations: []PowerCutStation{}}
	if a := p.slots[si]; a != nil {
		out = *a
	}
	out.Repeaters = repeaters
	out.Enough = dagiPowerEnough(out.WithPower, repeaters)
	return &out
}

// classOf is a station's class, unknown when none is shown.
func (p *dagiPowerSnapshot) classOf(pk string) string {
	if c, ok := p.class[pk]; ok {
		return c
	}
	return PowerUnknown
}

// dagiPower is the cached join; nil with station details off or when the
// stations cannot be read (closed: nothing is shown then). st may be nil
// (the cuts and the account need only the classes).
func (s *Server) dagiPower(ctx context.Context, st *dagiAreaStats) *dagiPowerSnapshot {
	c := s.antennaClaims()
	if !c.detailsEnabled {
		return nil
	}
	gen, epoch := currentVisibilityGen(s.cfg), c.epoch.Load()
	s.dagiPowerMu.Lock()
	p := s.dagiPowerCache
	s.dagiPowerMu.Unlock()
	if p != nil && p.gen == gen && p.epoch == epoch && (st == nil || p.stats == st) && time.Since(p.at) < dagiPowerTTL {
		return p
	}
	stations, err := s.visibleStations(ctx)
	if err != nil {
		log.Printf("[dagi] power: stations unavailable: %v", err)
		return nil
	}
	if st == nil && p != nil {
		st = p.stats // keep the pass the cache was joined with
	}
	p = buildDagiPower(stations, st)
	p.powered = poweredStations(c.ownerStations(ctx))
	p.gen, p.epoch, p.at = gen, epoch, time.Now()
	s.dagiPowerMu.Lock()
	s.dagiPowerCache = p
	s.dagiPowerMu.Unlock()
	return p
}

// poweredStations is the keys of the stations whose power sources give a
// class: shown or withheld, so for the owner's own hint only.
func poweredStations(stations map[string]ownerStation) map[string]bool {
	out := make(map[string]bool)
	for pk, st := range stations {
		if powerCutClass(st.details.Power) != PowerUnknown {
			out[pk] = true
		}
	}
	return out
}

// withCutPower is an area= cuts answer with each listed cut's class. The
// cuts are copied: the snapshot's slices are shared.
func withCutPower(resp AreaCutsResponse, p *dagiPowerSnapshot) AreaCutsResponse {
	if p == nil {
		return resp
	}
	areas := make([]AreaCuts, len(resp.Areas))
	for i, a := range resp.Areas {
		cuts := make([]AreaCut, len(a.Cuts))
		for j, c := range a.Cuts {
			c.Power = p.classOf(c.Repeater.Pubkey)
			cuts[j] = c
		}
		a.Cuts = cuts
		areas[i] = a
	}
	resp.Areas = areas
	return resp
}

// powerHint is the owner hint for node pk, or nil: a cut of at least
// areaCutMinCutOff repeaters in the largest network whose power source is
// not known, neither from a shown station nor from the owner's withheld one.
func powerHint(links *areaLinksSnapshot, p *dagiPowerSnapshot, pk string) *AccountPowerHint {
	if links == nil || p == nil {
		return nil
	}
	n := links.cutOffCount(pk)
	if n < areaCutMinCutOff || p.classOf(pk) != PowerUnknown || p.powered[pk] {
		return nil
	}
	return &AccountPowerHint{CutOff: n, Hours: links.layers[DagiKommune].cuts.Hours}
}
