package main

// #1042 M2 — the Network Digest's three regional sections: nodes gone
// quiet, missing observers and the busiest repeaters, nationally or for the
// digest's DAGI scope (M1).
//
//   - Gone quiet: a node whose health crossed into silent inside the
//     window: classifyNodeHealthAt says silent now (observer credit
//     included), and last_seen + its role's silent threshold is not before
//     the window's start. Repeaters and rooms are listed (owner,
//     2026-12-07); companions and sensors only counted, since a phone that
//     is switched off goes silent too. The sources are the node snapshot
//     and one indexed range read of inactive_nodes (the ingestor moves a
//     node there after nodeDays without an advert, default 7, so a
//     repeater that went quiet early in a week may have left nodes). A key
//     in both counts once, from the snapshot. An inactive row is placed by
//     its own position with the rule the membership sets are built by.
//   - Missing observers: a listed observer whose last report crossed into
//     the Observers page's Offline (healthThresholds.observerStaleMinutes
//     plus the page's 30 s tolerance) inside the window, placed by its
//     node's position as in the DAGI pass. The ones missing since before
//     the window are counted and linked to the #1034 gap list.
//   - Busiest repeaters: the DAGI pass's top 5 (GetDagiAreaStats, the
//     source /api/analytics/dagi-area serves), the scope's slot or the
//     national list, covering the pass's last 24 h (owner, 2026-12-07),
//     ranked by packets another repeater passed on (#1782).
//
// origin does not apply to these sections: the busiest list cannot be
// split by it, and the three describe the area's network, not its
// newcomers.
//
// Hidden identities (identityHidden, a superset of nodeListHidden: node
// and observer blacklists, hidden name prefixes, for observers also the
// observer's name) are in no list and no count; the busiest list comes
// from a pass that never ranks a hidden relay and is replaced on a
// blacklist or hidden-prefix change.
//
// Cost per request: one pass over the node snapshot and the observer roster
// (one read), at most digestInactiveReadCap inactive rows per role group,
// and a DAGI lookup only for an inactive row that went quiet in a scoped
// window. One bulk hiding-name lookup (only with hidden-name prefixes)
// covers quiet candidates, observers and the busiest shortlist; for large
// key sets it scans names before testing membership in those keys.
// No store lock: GetDagiAreaStats is an atomic load while the recomputers
// run, as they do in production.
//
// Config for the customizer later (AGENTS.md rule 8): the list size and the
// inactive read cap below, with the #1002 M4 items.

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/url"
	"sort"
	"strings"
	"time"
)

// digestListCap is how many nodes and observers a section lists.
const digestListCap = 20

// Bound the current-name check even on installations with very large node
// snapshots. Above this many candidates the whole quiet section is omitted
// rather than returning an unverified total or inventing a zero.
const digestQuietCandidateCap = 4096

// For broad Digests, the prefix-first variant costs less than looking up
// every candidate's node and archived name by key. Small requests still
// use indexed lookups, without reading unrelated historical names.
const digestPrefixFirstAt = 128

// digestInactiveReadCap bounds each inactive_nodes range read (a var only so
// a test can hit it with a few rows).
var digestInactiveReadCap = 500

// DigestQuietNode is a repeater or room that went silent in the window.
type DigestQuietNode struct {
	PublicKey string `json:"publicKey"`
	Name      string `json:"name,omitempty"`
	Role      string `json:"role"`
	LastSeen  string `json:"lastSeen"`
	// SilentSince is last_seen plus the role's silent threshold: when it
	// crossed into silent.
	SilentSince string `json:"silentSince"`
	// Inactive is true when the node is no longer in the node list (the
	// ingestor moved it to inactive_nodes).
	Inactive bool `json:"inactive,omitempty"`
}

// DigestGoneQuiet is the gone-quiet section.
type DigestGoneQuiet struct {
	// Nodes is the repeaters and rooms, newest silentSince first, at most
	// digestListCap.
	Nodes      []DigestQuietNode `json:"nodes"`
	Repeaters  int               `json:"repeaters"`
	Rooms      int               `json:"rooms"`
	Companions int               `json:"companions"`
	Sensors    int               `json:"sensors"`
	// Capped: more repeaters and rooms went quiet than Nodes lists.
	Capped bool `json:"capped,omitempty"`
	// InactiveCapped: an inactive_nodes read (listed roles, or counted
	// roles) hit its cap, so the counts can be a floor.
	InactiveCapped bool `json:"inactiveCapped,omitempty"`
	// repeaterKeys are the keys behind Repeaters (#1781), for the share
	// card's visibility recheck of a reused digest.
	repeaterKeys []string
}

// DigestMissingObserver is a listed observer that went offline in the
// window.
type DigestMissingObserver struct {
	ID       string `json:"id"` // the normalised (lower-case) key
	Name     string `json:"name,omitempty"`
	LastSeen string `json:"lastSeen"`
	// MissingSince is when it crossed into Offline.
	MissingSince string `json:"missingSince"`
}

// DigestMissingObservers is the missing-observers section.
type DigestMissingObservers struct {
	// Observers is newest missingSince first, at most digestListCap.
	Observers []DigestMissingObserver `json:"observers"`
	Count     int                     `json:"count"`
	// MissingBefore is the listed observers that were already offline when
	// the window started.
	MissingBefore int `json:"missingBefore"`
	// GapList is the #1034 gap list's hash route, on the scope's area;
	// absent with DAGI off.
	GapList string `json:"gapList,omitempty"`
}

// DigestBusiest is the busiest-repeaters section: the DAGI pass's window,
// not the digest's.
type DigestBusiest struct {
	WindowFrom    string             `json:"windowFrom"`
	WindowTo      string             `json:"windowTo"`
	PartialWindow bool               `json:"partialWindow"`
	Repeaters     []DagiAreaRepeater `json:"repeaters"`
	// Pending: no traffic walk yet, so no passed-on count and no list
	// (#1782, as dagi-area's busiestPending).
	Pending bool `json:"pending,omitempty"`
}

// digestPlacer decides which nodes a scoped digest's sections include; nil
// includes all.
type digestPlacer struct {
	members map[string]bool // the scope's member set (M1)
	idx     *dagiIndex
	sel     dagiSelection
}

// node reports whether a node of the snapshot is in the scope.
func (p *digestPlacer) node(pk string) bool { return p == nil || p.members[pk] }

// position reports whether a node the snapshot does not hold, at lat/lon,
// is in the scope.
func (p *digestPlacer) position(lat, lon sql.NullFloat64) bool {
	return p == nil || lat.Valid && lon.Valid && p.idx.positionMatches(lat.Float64, lon.Float64, p.sel)
}

// inactiveNodeRow is one inactive_nodes row the gone-quiet section reads.
type inactiveNodeRow struct {
	PublicKey, Name, Role, LastSeen string
	Lat, Lon                        sql.NullFloat64
}

// digestListedRoles and digestCountedRoles are the roles the gone-quiet
// section lists and only counts, normalised; each gets its own inactive
// read, so moved-away phones cannot crowd a repeater out of the cap.
var (
	digestListedRoles  = []string{"repeater", "room", "room_server"}
	digestCountedRoles = []string{"companion", "sensor"}
)

// inactiveNodesLastSeenBetween is the inactive_nodes rows of the given
// roles (normalised as normalizeRole does) with last_seen in [lo, hi]
// (RFC 3339 strings, as the ingestor writes and compares them), newest
// first, at most limit: one range read on idx_inactive_nodes_last_seen.
// capped: the limit was hit, so rows in the range may be unread. A schema
// without the table has none.
func (db *DB) inactiveNodesLastSeenBetween(lo, hi string, roles []string, limit int) (rows []inactiveNodeRow, capped bool, err error) {
	if ok, err := db.hasInactiveNodes(); !ok {
		return nil, false, err
	}
	rolesJSON, err := json.Marshal(roles)
	if err != nil {
		return nil, false, err
	}
	r, err := db.conn.Query(`SELECT public_key, COALESCE(name, ''), COALESCE(role, ''), lat, lon, last_seen
		FROM inactive_nodes WHERE last_seen >= ? AND last_seen <= ?
		AND lower(trim(COALESCE(role, ''))) IN (SELECT value FROM json_each(?))
		ORDER BY last_seen DESC LIMIT ?`, lo, hi, string(rolesJSON), limit)
	if err != nil {
		return nil, false, err
	}
	defer r.Close()
	for r.Next() {
		var row inactiveNodeRow
		if err := r.Scan(&row.PublicKey, &row.Name, &row.Role, &row.Lat, &row.Lon, &row.LastSeen); err != nil {
			return nil, false, err
		}
		rows = append(rows, row)
	}
	return rows, len(rows) == limit, r.Err()
}

// digestQuietReadRange is the last_seen range an inactive row can have and
// cross into silent inside [since, now], over every role's threshold.
func digestQuietReadRange(now, since time.Time, th HealthThresholds) (lo, hi string) {
	_, infra := th.GetHealthMs("repeater")
	_, node := th.GetHealthMs("companion")
	longest, shortest := infra, node
	if node > infra {
		longest, shortest = node, infra
	}
	lo = since.Add(-time.Duration(longest) * time.Millisecond).UTC().Format(time.RFC3339)
	hi = now.Add(-time.Duration(shortest) * time.Millisecond).UTC().Format(time.RFC3339)
	return lo, hi
}

// The role, scope and time rules select candidates before the current-name
// bulk lookup. Keep the two stages separate so verification precedes both
// tallying and the final presentation cap.
type digestQuietCandidate struct {
	pk, name, role string
	lastSeen, at   time.Time
	inactive       bool
}

type digestQuietBuilder struct {
	since      time.Time
	nowMs      int64
	th         HealthThresholds
	cfg        *Config
	obs        ObserverReports
	candidates []digestQuietCandidate
}

// silentSince is when a node with this role and last_seen crossed into
// silent, and whether that happened inside [since, now] and it is still
// silent (observer credit lifts it to active, as classifyNodeHealthAt does).
func (b *digestQuietBuilder) silentSince(role, pk string, lastSeen time.Time) (time.Time, bool) {
	if lastSeen.IsZero() {
		return time.Time{}, false // no last_seen: no crossing to place
	}
	if classifyNodeHealthAt(role, pk, lastSeen.UnixMilli(), true, b.nowMs, b.th, b.obs) != "silent" {
		return time.Time{}, false
	}
	_, silentMs := b.th.GetHealthMs(role)
	at := lastSeen.Add(time.Duration(silentMs) * time.Millisecond)
	return at, !at.Before(b.since)
}

// add collects one candidate and reports whether the work still fits the
// candidate limit. in is called only for qualifying rows (it can need an
// inactive row's polygon lookup).
func (b *digestQuietBuilder) add(pk, name, rawRole string, lastSeen time.Time, inactive bool, in func() bool) bool {
	role := normalizeRole(rawRole)
	switch role {
	case "repeater", "room", "room_server", "companion", "sensor":
	default:
		return true // no other role is counted
	}
	at, ok := b.silentSince(role, pk, lastSeen)
	if !ok || identityHidden(b.cfg, pk, name) || !in() {
		return true
	}
	if len(b.candidates) == digestQuietCandidateCap {
		return false
	}
	b.candidates = append(b.candidates, digestQuietCandidate{pk, name, role, lastSeen, at, inactive})
	return true
}

// collectDigestQuiet reads the immutable inputs without taking the store
// lock. A nil result means the quiet section could not be verified in full.
func collectDigestQuiet(nodes []nodeInfo, inactive []inactiveNodeRow, now, since time.Time, cfg *Config, obs ObserverReports, place *digestPlacer) *digestQuietBuilder {
	b := &digestQuietBuilder{since: since, nowMs: now.UnixMilli(), th: cfg.GetHealthThresholds(), cfg: cfg, obs: obs}
	inSnapshot := make(map[string]bool, len(nodes))
	for i := range nodes {
		n := &nodes[i]
		inSnapshot[n.PublicKey] = true
		if !b.add(n.PublicKey, n.Name, n.Role, n.LastSeen, false, func() bool { return place.node(n.PublicKey) }) {
			return nil
		}
	}
	for i := range inactive {
		r := &inactive[i]
		if inSnapshot[r.PublicKey] {
			continue // back in the node list: the snapshot's row is current
		}
		if !b.add(r.PublicKey, r.Name, r.Role, parseNodeTimestamp(r.LastSeen), true, func() bool { return place.position(r.Lat, r.Lon) }) {
			return nil
		}
	}
	return b
}

func (b *digestQuietBuilder) finish(inactiveCapped bool, hiddenNames map[string][]string) *DigestGoneQuiet {
	if b == nil {
		return nil
	}
	out := &DigestGoneQuiet{Nodes: []DigestQuietNode{}, InactiveCapped: inactiveCapped}
	for _, r := range b.candidates {
		if identityHidden(b.cfg, r.pk, r.name) || identityHidden(b.cfg, r.pk, hiddenNames[strings.ToLower(r.pk)]...) {
			continue
		}
		switch r.role {
		case "repeater":
			out.Repeaters++
			out.repeaterKeys = append(out.repeaterKeys, r.pk)
		case "room", "room_server":
			out.Rooms++
		case "companion":
			out.Companions++
			continue
		case "sensor":
			out.Sensors++
			continue
		}
		out.Nodes = append(out.Nodes, DigestQuietNode{PublicKey: r.pk, Name: r.name, Role: r.role,
			LastSeen: r.lastSeen.UTC().Format(time.RFC3339), SilentSince: r.at.UTC().Format(time.RFC3339), Inactive: r.inactive})
	}
	sort.Slice(out.Nodes, func(i, j int) bool {
		x, y := out.Nodes[i], out.Nodes[j]
		if x.SilentSince != y.SilentSince {
			return x.SilentSince > y.SilentSince
		}
		if x.Name != y.Name {
			return x.Name < y.Name
		}
		return x.PublicKey < y.PublicKey
	})
	if len(out.Nodes) > digestListCap {
		out.Nodes, out.Capped = out.Nodes[:digestListCap], true
	}
	return out
}

// digestMissingObservers is the missing-observers section over the listed
// observers (GetListedObservers: no soft-deleted rows, no blacklisted ids).
// hiddenNames is hiddenIdentityNames for their keys: it adds the names the
// snapshot does not hold, such as a node moved to inactive_nodes.
func digestMissingObservers(listed []Observer, nodes []nodeInfo, hiddenNames map[string][]string, now, since time.Time, cfg *Config, place *digestPlacer) *DigestMissingObservers {
	th := cfg.GetHealthThresholds()
	offline := time.Duration(th.ObserverStaleMinutes)*time.Minute + observerReportToleranceMs*time.Millisecond
	type candidate struct {
		o   DigestMissingObserver
		key string
		at  time.Time
	}
	var cands []candidate
	keys := map[string]bool{}
	for _, o := range listed {
		k, ok := normalizeObserverKey(o.ID)
		if !ok || o.LastSeen == nil {
			continue // no identity to place, or no report to date
		}
		ms, ok := parseHealthTimestamp(sql.NullString{String: *o.LastSeen, Valid: true})
		if !ok {
			continue
		}
		last := time.UnixMilli(ms).UTC()
		at := last.Add(offline)
		if at.After(now) {
			continue // not offline (yet)
		}
		name := ""
		if o.Name != nil {
			name = *o.Name
		}
		cands = append(cands, candidate{DigestMissingObserver{ID: k, Name: name, LastSeen: last.Format(time.RFC3339), MissingSince: at.Format(time.RFC3339)}, k, at})
		keys[k] = true
	}
	nodeName := make(map[string]string, len(keys))
	for i := range nodes {
		if keys[nodes[i].PublicKey] {
			nodeName[nodes[i].PublicKey] = nodes[i].Name
		}
	}
	out := &DigestMissingObservers{Observers: []DigestMissingObserver{}}
	for _, c := range cands {
		if len(hiddenNames[c.key]) > 0 || identityHidden(cfg, c.key, nodeName[c.key], c.o.Name) || !place.node(c.key) {
			continue
		}
		if c.at.Before(since) {
			out.MissingBefore++
			continue
		}
		out.Count++
		out.Observers = append(out.Observers, c.o)
	}
	sort.Slice(out.Observers, func(i, j int) bool {
		x, y := out.Observers[i], out.Observers[j]
		if x.MissingSince != y.MissingSince {
			return x.MissingSince > y.MissingSince
		}
		if x.Name != y.Name {
			return x.Name < y.Name
		}
		return x.ID < y.ID
	})
	if len(out.Observers) > digestListCap {
		out.Observers = out.Observers[:digestListCap]
	}
	return out
}

// digestGapList is the #1034 gap list's hash route. In a scope it carries
// the scope's DAGI param (#1214 N2), so the Areas (DAGI) tab opens on that
// area's overview with the gap list of the next finer layer (the tab's
// default for a picked area); nationally it is the tab's default layer.
func digestGapList(sc *digestScopeReq) string {
	route := "#/analytics?tab=dagi-areas&gap=observer"
	if sc != nil {
		route += "&" + sc.scope.Param + "=" + url.QueryEscape(sc.scope.Code)
	}
	return route
}

// digestBusiest is the busiest-repeaters section from a published pass:
// the scope's slot, or the national list.
func digestBusiest(st *dagiAreaStats, sc *digestScopeReq) *DigestBusiest {
	list := st.busiest
	if sc != nil {
		si, ok := st.table.slotOf[sc.layer][sc.scope.Code]
		if !ok {
			return nil
		}
		list = st.rows[si].busiest
	}
	return &DigestBusiest{WindowFrom: st.windowFrom.Format(time.RFC3339), WindowTo: st.windowTo.Format(time.RFC3339),
		PartialWindow: st.partial, Repeaters: append([]DagiAreaRepeater{}, list...), Pending: st.passedOn == nil}
}

// addDigestSections fills d's three sections for [since, now] and the
// scope (nil: national). Without a packet store, or without a complete
// node snapshot (a cold start whose first read failed), the sections are
// left out rather than shown as a quiet network.
func (s *Server) addDigestSections(ctx context.Context, d *NetworkDigest, now, since time.Time, sc *digestScopeReq) error {
	if s.store == nil {
		return nil
	}
	nodes, _, ok := s.store.getCachedNodesAndPMOK()
	if !ok {
		return nil
	}
	listed, err := s.db.GetListedObservers(s.cfg.IsObserverBlacklisted)
	if err != nil {
		return err
	}
	idx := s.dagiIndex()
	if idx != nil {
		if st := s.store.GetDagiAreaStats(); st != nil && st.idx == idx {
			d.BusiestRepeaters = digestBusiest(st, sc)
		}
	}
	lo, hi := digestQuietReadRange(now, since, s.cfg.GetHealthThresholds())
	inactive, inactiveCapped, err := s.db.inactiveNodesLastSeenBetween(lo, hi, digestListedRoles, digestInactiveReadCap)
	if err != nil {
		return err
	}
	counted, countedCapped, err := s.db.inactiveNodesLastSeenBetween(lo, hi, digestCountedRoles, digestInactiveReadCap)
	if err != nil {
		return err
	}
	inactive, inactiveCapped = append(inactive, counted...), inactiveCapped || countedCapped
	var place *digestPlacer
	if sc != nil {
		place = &digestPlacer{members: sc.members, idx: sc.snap.idx, sel: sc.sel}
	}
	quiet := collectDigestQuiet(nodes, inactive, now, since, s.cfg, observerReportsOf(listed), place)
	keys := make([]string, 0, len(listed)+digestListCap)
	for _, o := range listed {
		if k, ok := normalizeObserverKey(o.ID); ok {
			keys = append(keys, k)
		}
	}
	if b := d.BusiestRepeaters; b != nil {
		for _, r := range b.Repeaters {
			keys = append(keys, r.PublicKey)
		}
	}
	if quiet != nil && len(s.cfg.EnforcedHiddenNamePrefixes()) != 0 {
		for _, n := range quiet.candidates {
			keys = append(keys, n.pk)
		}
	}
	lookup := hiddenNamesSQL
	if len(keys) >= digestPrefixFirstAt {
		lookup = hiddenNamesPrefixFirstSQL
	}
	var hiddenNames map[string][]string
	if len(keys) > 0 {
		hiddenNames, err = s.lookupHiddenIdentityNamesWith(ctx, keys, lookup)
	}
	if err != nil {
		return err
	}
	// The traffic pass is cached. Reapply the same identity gate to its
	// bounded top list, using both the snapshot and current names. Do not
	// rerank its unpublished rows when a candidate becomes hidden.
	if b := d.BusiestRepeaters; b != nil {
		visible := b.Repeaters[:0] // digestBusiest copied the published list
		for _, r := range b.Repeaters {
			if !identityHidden(s.cfg, r.PublicKey, r.Name) && !identityHidden(s.cfg, r.PublicKey, hiddenNames[strings.ToLower(r.PublicKey)]...) {
				visible = append(visible, r)
			}
		}
		b.Repeaters = visible
	}
	d.GoneQuiet = quiet.finish(inactiveCapped, hiddenNames)
	d.MissingObservers = digestMissingObservers(listed, nodes, hiddenNames, now, since, s.cfg, place)
	if idx != nil {
		d.MissingObservers.GapList = digestGapList(sc)
	}
	return nil
}
