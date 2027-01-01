package main

// #1230 — Areas (DAGI): the nodes behind a card count.
// GET /api/analytics/dagi-area/nodes?layer=<layer>&key=<code>&kind=<kind>.
//
// One predicate per kind (dagiAreaKinds). The area-stats pass counts with
// it (dagiAreaCounts.addMember, from finish) and this endpoint lists with
// it, over the members the same published pass kept (dagiAreaStats.members
// and bySlot), so len(list) == count by construction: the same nodes, the
// same health and the same window as the card. A hidden node (#1023,
// nodeListHidden) is in no member set, and a hidden observer identity never
// sets observed, so a list shows no more than its count implies.
//
// #2115: a member renamed to a hidden name since the pass, or blacklisted
// since, is left out when the list is served (areaMembersHiddenNow), and
// Total with it: the list follows the node list at once, the card's count
// at the next pass.
//
// Perf: computed per request, only on a click, from the published pass
// (GetDagiAreaStats: one atomic load while it is current). The pass keeps
// the members sorted by name, so a list is one walk over the area's
// members, O(members of the area), with dagiAreaListCap rows at most.
// Nothing runs on render or ingest. The members cost one small record per
// visible node with a position in Denmark and one int32 per (node, layer).
//
// Customizer later (AGENTS.md rule 8): dagiAreaListCap.

import (
	"context"
	"net/http"
	"strings"
	"time"
)

// dagiAreaListCap is the most rows a list returns (a var for the tests).
var dagiAreaListCap = 500

// dagiAreaMember is one visible node of a pass with what the card kinds
// read. lastObs, obsID and obsName are its latest observation in the window
// (as an observer); observed: it has one.
type dagiAreaMember struct {
	pk, name, role, health string
	lastSeen               time.Time
	new7d, observed        bool
	lastObs                time.Time
	obsID, obsName         string
	slots                  [dagiLayerCount]int32
}

func dagiMemberLess(a, b *dagiAreaMember) bool {
	if a.name != b.name {
		return a.name < b.name
	}
	return a.pk < b.pk
}

// The kinds' predicates. role is normalizeRole's; health is
// classifyNodeHealthAt's.
func dagiIsRepeater(m *dagiAreaMember) bool  { return m.role == "repeater" }
func dagiIsRoom(m *dagiAreaMember) bool      { return m.role == "room" || m.role == "room_server" }
func dagiIsCompanion(m *dagiAreaMember) bool { return m.role == "companion" }
func dagiIsSensor(m *dagiAreaMember) bool    { return m.role == "sensor" }
func dagiIsOtherRole(m *dagiAreaMember) bool {
	return !dagiIsRepeater(m) && !dagiIsRoom(m) && !dagiIsCompanion(m) && !dagiIsSensor(m)
}
func dagiIsActive(m *dagiAreaMember) bool { return m.health == "active" }

// dagiQuietState is "" for an active node, else "degraded" or "silent"
// (every other health), as the card splits Quiet.
func dagiQuietState(m *dagiAreaMember) string {
	switch m.health {
	case "active":
		return ""
	case "degraded":
		return "degraded"
	}
	return "silent"
}

// dagiFirstSeenNew is the New (7 days) window: a known first seen at or
// after since. A returning key (inactive_nodes) is not new; the pass checks
// that after.
func dagiFirstSeenNew(firstSeen, since time.Time) bool {
	return !firstSeen.IsZero() && !firstSeen.Before(since)
}

// dagiAreaKind is one listable card count.
type dagiAreaKind struct {
	name string
	has  func(m *dagiAreaMember) bool
}

// The kinds, by id: dagiAreaKinds' index.
const (
	dagiKindNodes = iota
	dagiKindRepeaters
	dagiKindInactiveRepeaters
	dagiKindRooms
	dagiKindCompanions
	dagiKindSensors
	dagiKindOther
	dagiKindActive
	dagiKindQuiet
	dagiKindNew
	dagiKindObservers
	dagiKindCount
)

// dagiAreaKinds is every kind: its ?kind= name and its predicate.
var dagiAreaKinds = [dagiKindCount]dagiAreaKind{
	dagiKindNodes:             {"nodes", func(*dagiAreaMember) bool { return true }},
	dagiKindRepeaters:         {"repeaters", dagiIsRepeater},
	dagiKindInactiveRepeaters: {"inactive-repeaters", func(m *dagiAreaMember) bool { return dagiIsRepeater(m) && !dagiIsActive(m) }},
	dagiKindRooms:             {"rooms", dagiIsRoom},
	dagiKindCompanions:        {"companions", dagiIsCompanion},
	dagiKindSensors:           {"sensors", dagiIsSensor},
	dagiKindOther:             {"other", dagiIsOtherRole},
	dagiKindActive:            {"active", dagiIsActive},
	dagiKindQuiet:             {"quiet", func(m *dagiAreaMember) bool { return dagiQuietState(m) != "" }},
	dagiKindNew:               {"new", func(m *dagiAreaMember) bool { return m.new7d }},
	dagiKindObservers:         {"observers", func(m *dagiAreaMember) bool { return m.observed }},
}

func dagiAreaKindByName(name string) (int, bool) {
	for k := range dagiAreaKinds {
		if dagiAreaKinds[k].name == name {
			return k, true
		}
	}
	return -1, false
}

// addMember counts m in the area: every card number goes through the
// kinds' predicates.
func (c *dagiAreaCounts) addMember(m *dagiAreaMember) {
	has := func(k int) bool { return dagiAreaKinds[k].has(m) }
	up := 0
	if has(dagiKindActive) {
		up = 1
		c.active++
	}
	if has(dagiKindNodes) {
		c.nodes++
	}
	switch {
	case has(dagiKindRepeaters):
		c.repeaters++
		c.activeRepeaters += up
	case has(dagiKindRooms):
		c.rooms++
		c.activeRooms += up
	case has(dagiKindCompanions):
		c.companions++
		c.activeCompanions += up
	case has(dagiKindSensors):
		c.sensors++
		c.activeSensors += up
	case has(dagiKindOther):
		c.otherRoles++
	}
	if has(dagiKindQuiet) {
		if dagiQuietState(m) == "degraded" {
			c.degraded++
		} else {
			c.silent++
		}
	}
	if has(dagiKindNew) {
		c.new7d++
	}
	if has(dagiKindObservers) {
		c.observers++
		c.observersTotal++
	}
}

// DagiAreaNodeRow is one node of a card's list.
type DagiAreaNodeRow struct {
	PublicKey string `json:"publicKey"`
	Name      string `json:"name"`
	Role      string `json:"role"`
	// LastSeen is nodes.last_seen as the pass read it (RFC 3339; the time
	// its health is from, and what /api/nodes reports as last_heard and
	// last_seen); absent when unknown. #1231 review F6: the pass has no
	// other heard time, so it is named and shown as last seen.
	LastSeen string `json:"lastSeen,omitempty"`
	// State is "degraded" or "silent" on the quiet list only.
	State string `json:"state,omitempty"`
	// The observers list: the observer ID of the node's latest observation
	// in the window, its observer name, and that transmission's time.
	ObserverID      string `json:"observerId,omitempty"`
	ObserverName    string `json:"observerName,omitempty"`
	LastObservation string `json:"lastObservation,omitempty"`
}

// DagiAreaNodesResponse is GET /api/analytics/dagi-area/nodes.
type DagiAreaNodesResponse struct {
	Layer       string `json:"layer"`
	Param       string `json:"param"`
	Code        string `json:"code"` // the area's filter key
	Name        string `json:"name"`
	Kind        string `json:"kind"`
	GeneratedAt string `json:"generatedAt"` // the pass the card's count is from
	WindowFrom  string `json:"windowFrom"`
	WindowTo    string `json:"windowTo"`
	// Total is the card's count; Rows the first Limit of them by name.
	Total     int               `json:"total"`
	Truncated bool              `json:"truncated"`
	Limit     int               `json:"limit"`
	Rows      []DagiAreaNodeRow `json:"rows"`
	// #1231 review F3: Stale is true when the request's generatedAt (the
	// pass of the card the client shows) is not this list's pass; Card is
	// then the area's card from this list's pass, so the client redraws
	// the counts with the list. Both absent otherwise.
	Stale bool              `json:"stale,omitempty"`
	Card  *DagiAreaListCard `json:"card,omitempty"`
}

// DagiAreaListCard is what the client draws the area's count cards from:
// /api/analytics/dagi-area's row and coveredHours, from the list's pass.
type DagiAreaListCard struct {
	Row          DagiAreaRow `json:"row"`
	CoveredHours float64     `json:"coveredHours"`
}

// areaNodes is kind k's list for the area key of layer l; ok false when the
// key is no slot. cardAt is the generatedAt of the client's card ("": not
// sent): another pass than this one makes the list stale, with this pass's
// card. A member hidden reports true for is in neither the rows nor Total
// (nil: none).
func (st *dagiAreaStats) areaNodes(l DagiLayer, key string, k int, cardAt string, hidden func(*dagiAreaMember) bool) (DagiAreaNodesResponse, bool) {
	si, ok := st.table.slotOf[l][key]
	if !ok {
		return DagiAreaNodesResponse{}, false
	}
	kind := &dagiAreaKinds[k]
	limit := dagiAreaListCap
	resp := DagiAreaNodesResponse{Layer: l.String(), Param: dagiParams[l], Code: key, Name: st.table.slots[si].name, Kind: kind.name,
		GeneratedAt: st.generatedAt.Format(time.RFC3339), WindowFrom: st.windowFrom.Format(time.RFC3339), WindowTo: st.windowTo.Format(time.RFC3339),
		Limit: limit, Rows: []DagiAreaNodeRow{}}
	for _, i := range st.bySlot[si] {
		m := &st.members[i]
		if !kind.has(m) || (hidden != nil && hidden(m)) {
			continue
		}
		resp.Total++
		if len(resp.Rows) >= limit {
			resp.Truncated = true
			continue
		}
		r := DagiAreaNodeRow{PublicKey: m.pk, Name: m.name, Role: m.role}
		if !m.lastSeen.IsZero() {
			r.LastSeen = m.lastSeen.UTC().Format(time.RFC3339)
		}
		if k == dagiKindQuiet {
			r.State = dagiQuietState(m)
		}
		if k == dagiKindObservers {
			r.ObserverID, r.ObserverName, r.LastObservation = m.obsID, m.obsName, m.lastObs.UTC().Format(time.RFC3339)
		}
		resp.Rows = append(resp.Rows, r)
	}
	if cardAt != "" && cardAt != resp.GeneratedAt {
		resp.Stale = true
		resp.Card = &DagiAreaListCard{Row: st.row(si), CoveredHours: st.windowTo.Sub(st.windowFrom).Hours()}
	}
	return resp, true
}

// handleAnalyticsDagiAreaNodes serves GET /api/analytics/dagi-area/nodes?
// layer=<kommune|landsdel|region|postnummer>&key=<code>&kind=<kind>
// [&generatedAt=<the card's pass>]. The key
// is any code of the layer (a street postcode is its group's area), checked
// against the index as /api/analytics/dagi-area checks its params. An
// unknown layer, key or kind is 400 and never echoed.
func (s *Server) handleAnalyticsDagiAreaNodes(w http.ResponseWriter, r *http.Request) {
	idx := s.dagiIndex()
	if idx == nil || s.store == nil {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	q := r.URL.Query()
	l, ok := parseDagiLayerName(q.Get("layer"))
	if !ok {
		writeError(w, http.StatusBadRequest, dagiLayerNameError)
		return
	}
	key, ok := idx.layers[l].filterKey(q.Get("key"))
	if !ok || q.Get("key") == "" {
		writeError(w, http.StatusBadRequest, "unknown key")
		return
	}
	k, ok := dagiAreaKindByName(q.Get("kind"))
	if !ok {
		writeError(w, http.StatusBadRequest, "unknown kind")
		return
	}
	setAnalyticsSnapshotHeaders(w, s.store.recomputer(&s.store.recompDagiAreas)) // #492
	st := s.store.GetDagiAreaStats()
	if st == nil || st.idx != idx {
		writeError(w, http.StatusNotFound, "DAGI is off")
		return
	}
	hidden, err := s.areaMembersHiddenNow(r.Context(), st, l, key, k)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "identity names unavailable")
		return
	}
	resp, ok := st.areaNodes(l, key, k, q.Get("generatedAt"), hidden)
	if !ok {
		writeError(w, http.StatusBadRequest, "unknown key")
		return
	}
	writeJSON(w, resp)
}

// areaMembersHiddenNow is which members of kind k's list in the area are
// hidden now (#2115), by the rule the pass picked them with, over the names
// it read and their current names: the node list's (nodeListHidden, the
// stored node name) for every kind but the observers, the observer
// identity's (identityHidden with its node and observer names, as
// observerNode) for those. An observation name the pass saw was checked
// then, and a prefix change makes a new pass, so it needs no new check. One bulk lookup over the list's keys, none
// without a hidden-name prefix; the blacklists need none.
func (s *Server) areaMembersHiddenNow(ctx context.Context, st *dagiAreaStats, l DagiLayer, key string, k int) (func(*dagiAreaMember) bool, error) {
	cfg := s.cfg
	var current map[string][]string
	if si, ok := st.table.slotOf[l][key]; ok && len(cfg.EnforcedHiddenNamePrefixes()) > 0 {
		kind := &dagiAreaKinds[k]
		var keys []string
		for _, i := range st.bySlot[si] {
			if m := &st.members[i]; kind.has(m) {
				keys = append(keys, m.pk)
			}
		}
		if len(keys) > 0 {
			lookup := currentNodeNamesSQL
			if k == dagiKindObservers {
				lookup = hiddenNamesSQL
			}
			var err error
			if current, err = s.lookupHiddenIdentityNamesWith(ctx, keys, lookup); err != nil {
				return nil, err
			}
		}
	}
	if k == dagiKindObservers {
		return func(m *dagiAreaMember) bool { return identityHiddenNow(cfg, current, m.pk, m.name) }, nil
	}
	return func(m *dagiAreaMember) bool {
		if nodeListHidden(cfg, m.pk, m.name) {
			return true
		}
		for _, name := range current[strings.ToLower(m.pk)] {
			if cfg.IsNameHidden(name) {
				return true
			}
		}
		return false
	}, nil
}
