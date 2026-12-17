package main

// #1038 M1 — GET /api/analytics/growth: how the network grows over time.
//
// Two series, both from SQLite, both read-only (#1283):
//
//   - days: the daily network snapshot the ingestor writes after each UTC
//     day closes (network_daily, cmd/ingestor/network_daily.go). Per day of
//     [from, to] that has a snapshot (network_daily_days), per role, the
//     identities heard that day (active) and heard for the first time
//     (newHeard), domestic and foreign apart, for one scope: every node, a
//     DAGI region or a DAGI kommune ("area"). A day without a snapshot is
//     left out (no data), a role without a row on a snapshot day is zero.
//     backfilled marks a day the ingestor rebuilt later from the retained
//     packets, with the directory of the day it ran.
//   - firstHeardByMonth: the whole history, per UTC month of first_seen
//     ("first heard by MeshView", not when a node was installed), over nodes
//     and inactive_nodes (the earliest first_seen of a key, so a node that
//     returned after being pruned is not new again: netgrowth.Directory),
//     per node role, domestic and foreign apart, in the same scope (a node
//     is placed by its position with the server's DAGI lookup, the one the
//     ingestor uses through internal/dagi). Observers are not in it: they
//     are no node rows. It covers at most growthMaxMonths months back.
//
// Hidden identities (nodeBlacklist, observerBlacklist, hiddenNamePrefixes:
// hiddenIdentityKeys) are in no firstHeardByMonth count; the ingestor leaves
// them out of the snapshot by the same rule as it stood that day.
//
// Cost and caching: a response is cached until the next snapshot. Each
// request probes the snapshot generation (one COUNT/MAX over
// network_daily_days, a few hundred rows a year) and the visibility
// generation; while both are unchanged it is served from the cache. A miss
// reads the scope's rows of the range over idx_network_daily_scope (at most
// growthMaxDays × 5 roles × 2 rows) and aggregates the first-heard table,
// which is built once per generation from the two node tables (O(nodes), one
// DAGI lookup per positioned node) and kept as a slice. The response cache
// holds at most growthCacheMaxEntries entries and is dropped as a whole on a
// new generation. Concurrent cold requests of one generation share one build
// of the first-heard table (singleflight), and an answer computed under a
// generation older than the cached one is served but never replaces it
// (growthGen.olderThan).
//
// firstHeardByMonth's foreign split is geographic, like the snapshot's: a
// position in no Danish kommune and more than dagi.DanishCoastKm (0.5 km)
// from one (dagi.IsForeign, netgrowth.Node.ForeignBy); foreign_advert only
// without a position or without DAGI. The table follows the snapshot
// generation, so a node first heard this month counts once the next
// snapshot is written (at most about an hour after the day closes) or the
// visibility changes.
//
// A missing table (a server running against a database the new ingestor
// has not migrated yet) answers available: false with no days; the probe
// looks again on the next request, and a table once seen is remembered.
//
// Config for the customizer later (AGENTS.md rule 8): the default range
// (growthDefaultDays) and the longest range (growthMaxDays).

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meshcore-analyzer/channelregistry/netgrowth"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"golang.org/x/sync/singleflight"
)

const (
	growthDefaultDays     = 90
	growthMaxDays         = 731
	growthMaxMonths       = 120
	growthCacheMaxEntries = 256
	growthMaxNodeRows     = 500000
)

// growthNow is the clock; tests replace it.
var growthNow = time.Now

// growthBuildHook, when set, runs at the start of each first-heard table
// build (tests count and hold builds with it).
var growthBuildHook func()

// GrowthRoleDay is one role's counts on one day.
type GrowthRoleDay struct {
	Role            string `json:"role"`
	Active          int    `json:"active"`
	ActiveForeign   int    `json:"activeForeign"`
	NewHeard        int    `json:"newHeard"`
	NewHeardForeign int    `json:"newHeardForeign"`
}

// GrowthDay is one snapshotted day.
type GrowthDay struct {
	Day        string          `json:"day"`
	Backfilled bool            `json:"backfilled"`
	Roles      []GrowthRoleDay `json:"roles"`
}

// GrowthRoleMonth is one role's first-heard count in one month.
type GrowthRoleMonth struct {
	Role     string `json:"role"`
	Domestic int    `json:"domestic"`
	Foreign  int    `json:"foreign"`
}

// GrowthMonth is one UTC month (YYYY-MM) of first-heard nodes.
type GrowthMonth struct {
	Month string            `json:"month"`
	Roles []GrowthRoleMonth `json:"roles"`
}

// GrowthResponse is GET /api/analytics/growth.
type GrowthResponse struct {
	Scope string `json:"scope"`
	Role  string `json:"role,omitempty"`
	From  string `json:"from"`
	To    string `json:"to"`
	// Available is false while the ingestor has not created the snapshot
	// tables; days is empty then.
	Available bool `json:"available"`
	// LastSnapshot is the newest snapshotted day of any range, "" for none.
	LastSnapshot      string        `json:"lastSnapshot,omitempty"`
	Days              []GrowthDay   `json:"days"`
	FirstHeardByMonth []GrowthMonth `json:"firstHeardByMonth"`
}

// growthRequest is a parsed request.
type growthRequest struct {
	kind, id string // netgrowth scope kind; DAGI code for region and area
	role     string // "" for every role
	from, to string // day keys, from <= to
}

func (r growthRequest) scope() string {
	if r.kind == netgrowth.ScopeAll {
		return r.kind
	}
	return r.kind + ":" + r.id
}

func (r growthRequest) key() string {
	return r.scope() + "|" + r.role + "|" + r.from + "|" + r.to
}

// errGrowthScopeUnknown is parseGrowthScope's error for a well-formed
// scope whose code DAGI does not know (the share card answers it 404, the
// API 400).
var errGrowthScopeUnknown = errors.New("unknown growth scope")

// parseGrowthScope is the scope rule of the growth endpoint and the growth
// share card (#1038 M4): "" or all is every node; region:<regionskode> and
// area:<kommunekode> must name a feature of the DAGI index (idx nil: DAGI off
// or its asset missing, so no region or area scope). It returns the
// netgrowth scope kind and the code ("" for all).
func parseGrowthScope(sc string, idx *dagiIndex) (kind, id string, err error) {
	if sc == "" || sc == netgrowth.ScopeAll {
		return netgrowth.ScopeAll, "", nil
	}
	kind, id, ok := strings.Cut(sc, ":")
	var layer DagiLayer
	switch kind {
	case netgrowth.ScopeRegion:
		layer = DagiRegion
	case netgrowth.ScopeArea:
		layer = DagiKommune
	default:
		ok = false
	}
	if !ok || !isAreaCode(id) {
		return "", "", fmt.Errorf("scope must be all, region:<regionskode> or area:<kommunekode>")
	}
	if idx == nil {
		return "", "", fmt.Errorf("%w: %s %q", errGrowthScopeUnknown, kind, id)
	}
	if _, known := idx.layers[layer].byCode[id]; !known {
		return "", "", fmt.Errorf("%w: %s %q", errGrowthScopeUnknown, kind, id)
	}
	return kind, id, nil
}

// parseGrowthRequest checks the query against the DAGI index (idx nil: no
// region or area scope: DAGI off or its asset missing) at now.
func parseGrowthRequest(q url.Values, idx *dagiIndex, now time.Time) (growthRequest, error) {
	req := growthRequest{kind: netgrowth.ScopeAll}
	kind, id, err := parseGrowthScope(q.Get("scope"), idx)
	if err != nil {
		return req, err
	}
	req.kind, req.id = kind, id
	if role := q.Get("role"); role != "" {
		known := false
		for _, r := range netgrowth.Roles {
			known = known || r == role
		}
		if !known {
			return req, fmt.Errorf("role must be one of %s", strings.Join(netgrowth.Roles, ", "))
		}
		req.role = role
	}
	today := ownertrend.DayStart(now.UnixMilli())
	toMs := today - ownertrend.DayMs // the newest day that can have a snapshot
	if v := q.Get("to"); v != "" {
		ms, ok := ownertrend.ParseDay(v)
		if !ok {
			return req, fmt.Errorf("to must be a date (YYYY-MM-DD)")
		}
		toMs = ms
	}
	fromMs := toMs - (growthDefaultDays-1)*ownertrend.DayMs
	if v := q.Get("from"); v != "" {
		ms, ok := ownertrend.ParseDay(v)
		if !ok {
			return req, fmt.Errorf("from must be a date (YYYY-MM-DD)")
		}
		fromMs = ms
	}
	if fromMs > toMs {
		return req, fmt.Errorf("from is after to")
	}
	if (toMs-fromMs)/ownertrend.DayMs+1 > growthMaxDays {
		return req, fmt.Errorf("the range is longer than %d days", growthMaxDays)
	}
	req.from, req.to = ownertrend.DayKey(fromMs), ownertrend.DayKey(toMs)
	return req, nil
}

// growthGen identifies what a cached response was computed from.
type growthGen struct {
	available bool
	days      int64 // network_daily_days rows
	takenAt   int64 // their newest taken_at
	vis       visibilityGen
	hidden    uint64 // hiddenKeyEpoch
}

// olderThan reports whether g is an earlier generation than h: different,
// and no part of it ahead of h's. Every part only grows (the ingestor never
// deletes a network_daily_days row; the visibility generations and the
// hidden-key epoch are counters), so a generation that is not older than the
// cached one is the newer one, or one the cache cannot order, which replaces
// it. A database replaced by an older copy (fewer days, an earlier
// taken_at) compares as older: its answers are served but not cached until
// its days pass the cached count. That costs only time, and a mode=ro
// server rarely sees it.
func (g growthGen) olderThan(h growthGen) bool {
	return g != h && (!g.available || h.available) && g.days <= h.days && g.takenAt <= h.takenAt &&
		g.vis.blacklist <= h.vis.blacklist && g.vis.hiddenPrefixes <= h.vis.hiddenPrefixes && g.hidden <= h.hidden
}

// growthFirstHeard is one visible node of the first-heard table.
type growthFirstHeard struct {
	month           string
	role            string
	foreign         bool
	kommune, region string
}

// growthCache is the endpoint's cache, one per server.
type growthCache struct {
	tableSeen atomic.Bool // network_daily_days exists (tables are never dropped)
	mu        sync.Mutex
	gen       growthGen
	valid     bool
	nodes     []growthFirstHeard
	responses map[string]*GrowthResponse
	builds    singleflight.Group // first-heard table builds, by generation
}

// growthTableExists reports whether the ingestor has created the snapshot
// tables; a positive answer is remembered.
func (s *Server) growthTableExists(ctx context.Context) (bool, error) {
	if s.growth.tableSeen.Load() {
		return true, nil
	}
	var n int
	if err := s.db.conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('network_daily', 'network_daily_days')`).Scan(&n); err != nil {
		return false, err
	}
	if n == 2 {
		s.growth.tableSeen.Store(true)
	}
	return n == 2, nil
}

// growthGeneration is the current generation.
func (s *Server) growthGeneration(ctx context.Context) (growthGen, string, error) {
	g := growthGen{vis: currentVisibilityGen(s.cfg), hidden: s.hiddenKeyEpoch()}
	ok, err := s.growthTableExists(ctx)
	if err != nil || !ok {
		return g, "", err
	}
	g.available = true
	var last string
	err = s.db.conn.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(MAX(taken_at), 0), COALESCE(MAX(day), '') FROM network_daily_days`).Scan(&g.days, &g.takenAt, &last)
	return g, last, err
}

// growthFirstHeardTable reads both node tables once and keeps the visible
// nodes with a counted role and a parsable first_seen.
func (s *Server) growthFirstHeardTable(ctx context.Context) ([]growthFirstHeard, error) {
	dir := netgrowth.Directory{}
	hasInactive, err := s.hasInactiveNodesTable(ctx)
	if err != nil {
		return nil, err
	}
	tables := []string{"nodes"}
	if hasInactive {
		tables = []string{"inactive_nodes", "nodes"}
	}
	for _, table := range tables {
		rows, err := s.db.conn.QueryContext(ctx, `SELECT lower(public_key), COALESCE(name, ''), COALESCE(role, ''), lat, lon,
			COALESCE(first_seen, ''), COALESCE(foreign_advert, 0) != 0 FROM `+table+` LIMIT ?`, growthMaxNodeRows)
		if err != nil {
			return nil, fmt.Errorf("growth %s: %w", table, err)
		}
		for rows.Next() {
			r := netgrowth.Row{Current: table == "nodes"}
			var lat, lon sql.NullFloat64
			if err := rows.Scan(&r.Key, &r.Name, &r.Role, &lat, &lon, &r.FirstSeen, &r.Foreign); err != nil {
				rows.Close()
				return nil, err
			}
			r.Lat, r.Lon, r.HasPos = lat.Float64, lon.Float64, lat.Valid && lon.Valid
			dir.Add(r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	hidden, err := hiddenIdentityKeys(s.db, s.cfg)
	if err != nil {
		return nil, err
	}
	idx := s.dagiIndex()
	var isForeign func(lat, lon float64) (bool, bool)
	if idx != nil {
		isForeign = idx.isForeign
	}
	out := make([]growthFirstHeard, 0, len(dir))
	for pk, n := range dir {
		if n.Role == "" || n.FirstDay == netgrowth.NoDay {
			continue
		}
		if _, h := hidden[pk]; h {
			continue
		}
		fh := growthFirstHeard{month: netgrowth.MonthKey(n.FirstDay), role: n.Role, foreign: n.ForeignBy(isForeign)}
		if idx != nil && n.HasPos {
			at := idx.locate(n.Lat, n.Lon)
			fh.kommune, _ = idx.memberKey(at, DagiKommune)
			fh.region, _ = idx.memberKey(at, DagiRegion)
		}
		out = append(out, fh)
	}
	return out, nil
}

// growthRoles is the roles a response lists.
func growthRoles(role string, all []string) []string {
	if role != "" {
		for _, r := range all {
			if r == role {
				return []string{role}
			}
		}
		return nil
	}
	return all
}

// growthMonths aggregates the first-heard table for req at now: every month
// from the earliest (at most growthMaxMonths back) to now's, zeros included.
func growthMonths(nodes []growthFirstHeard, req growthRequest, now time.Time) []GrowthMonth {
	roles := growthRoles(req.role, netgrowth.NodeRoles)
	out := []GrowthMonth{}
	if len(roles) == 0 {
		return out
	}
	cur := now.UTC()
	end := time.Date(cur.Year(), cur.Month(), 1, 0, 0, 0, 0, time.UTC)
	oldest := end.AddDate(0, -(growthMaxMonths - 1), 0)
	type slot struct{ domestic, foreign int }
	counts := map[string]map[string]*slot{} // month → role → counts
	first := ""
	for i := range nodes {
		n := &nodes[i]
		switch req.kind {
		case netgrowth.ScopeRegion:
			if n.region != req.id {
				continue
			}
		case netgrowth.ScopeArea:
			if n.kommune != req.id {
				continue
			}
		}
		if req.role != "" && n.role != req.role {
			continue
		}
		if n.month < oldest.Format("2006-01") || n.month > end.Format("2006-01") {
			continue
		}
		m := counts[n.month]
		if m == nil {
			m = map[string]*slot{}
			counts[n.month] = m
		}
		c := m[n.role]
		if c == nil {
			c = &slot{}
			m[n.role] = c
		}
		if n.foreign {
			c.foreign++
		} else {
			c.domestic++
		}
		if first == "" || n.month < first {
			first = n.month
		}
	}
	if first == "" {
		return out
	}
	start, _ := time.Parse("2006-01", first)
	for t := start; !t.After(end); t = t.AddDate(0, 1, 0) {
		key := t.Format("2006-01")
		gm := GrowthMonth{Month: key, Roles: make([]GrowthRoleMonth, 0, len(roles))}
		for _, r := range roles {
			rm := GrowthRoleMonth{Role: r}
			if c := counts[key][r]; c != nil {
				rm.Domestic, rm.Foreign = c.domestic, c.foreign
			}
			gm.Roles = append(gm.Roles, rm)
		}
		out = append(out, gm)
	}
	return out
}

// growthDays reads the snapshot rows of req.
func (s *Server) growthDays(ctx context.Context, req growthRequest) ([]GrowthDay, error) {
	roles := growthRoles(req.role, netgrowth.Roles)
	days := []GrowthDay{}
	byDay := map[string]int{}
	rows, err := s.db.conn.QueryContext(ctx, `SELECT day, backfilled != 0 FROM network_daily_days WHERE day >= ? AND day <= ? ORDER BY day`, req.from, req.to)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var d GrowthDay
		if err := rows.Scan(&d.Day, &d.Backfilled); err != nil {
			rows.Close()
			return nil, err
		}
		d.Roles = make([]GrowthRoleDay, len(roles))
		for i, r := range roles {
			d.Roles[i].Role = r
		}
		byDay[d.Day] = len(days)
		days = append(days, d)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(days) == 0 {
		return days, nil
	}
	roleAt := make(map[string]int, len(roles))
	for i, r := range roles {
		roleAt[r] = i
	}
	q := `SELECT day, role, is_foreign != 0, active, new_heard FROM network_daily
		WHERE scope_kind = ? AND scope_id = ? AND day >= ? AND day <= ?`
	args := []any{req.kind, req.id, req.from, req.to}
	if req.role != "" {
		q += ` AND role = ?`
		args = append(args, req.role)
	}
	rows, err = s.db.conn.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var day, role string
		var foreign bool
		var active, newHeard int
		if err := rows.Scan(&day, &role, &foreign, &active, &newHeard); err != nil {
			return nil, err
		}
		di, ok := byDay[day]
		ri, known := roleAt[role]
		if !ok || !known {
			continue // a row whose day marker is outside the range or a role no longer listed
		}
		rd := &days[di].Roles[ri]
		if foreign {
			rd.ActiveForeign += active
			rd.NewHeardForeign += newHeard
		} else {
			rd.Active += active
			rd.NewHeard += newHeard
		}
	}
	return days, rows.Err()
}

// computeGrowth answers req at now, from the cache when the generation has
// not moved.
func (s *Server) computeGrowth(ctx context.Context, req growthRequest, now time.Time) (*GrowthResponse, error) {
	gen, last, err := s.growthGeneration(ctx)
	if err != nil {
		return nil, err
	}
	c := &s.growth
	c.mu.Lock()
	if c.valid && c.gen == gen {
		if r := c.responses[req.key()]; r != nil {
			c.mu.Unlock()
			return r, nil
		}
	}
	var nodes []growthFirstHeard
	if c.valid && c.gen == gen {
		nodes = c.nodes
	}
	c.mu.Unlock()

	if nodes == nil {
		// One build per generation however many cold requests arrive; it
		// runs without the first caller's cancellation, since others wait
		// on it.
		v, err, _ := c.builds.Do(fmt.Sprintf("%+v", gen), func() (any, error) {
			if growthBuildHook != nil {
				growthBuildHook()
			}
			return s.growthFirstHeardTable(context.WithoutCancel(ctx))
		})
		if err != nil {
			return nil, err
		}
		nodes = v.([]growthFirstHeard)
	}
	resp := &GrowthResponse{Scope: req.scope(), Role: req.role, From: req.from, To: req.to,
		Available: gen.available, LastSnapshot: last, Days: []GrowthDay{}}
	if gen.available {
		if resp.Days, err = s.growthDays(ctx, req); err != nil {
			return nil, err
		}
	}
	resp.FirstHeardByMonth = growthMonths(nodes, req, now)

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.valid && gen.olderThan(c.gen) {
		return resp, nil // a newer generation is cached: do not reset it
	}
	if !c.valid || c.gen != gen {
		c.gen, c.valid, c.nodes = gen, true, nodes
		c.responses = make(map[string]*GrowthResponse)
	}
	if len(c.responses) < growthCacheMaxEntries {
		c.responses[req.key()] = resp
	}
	return resp, nil
}

// handleAnalyticsGrowth serves GET /api/analytics/growth.
func (s *Server) handleAnalyticsGrowth(w http.ResponseWriter, r *http.Request) {
	now := growthNow()
	req, err := parseGrowthRequest(r.URL.Query(), s.dagiIndex(), now)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	resp, err := s.computeGrowth(r.Context(), req, now)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "growth unavailable")
		return
	}
	writeJSON(w, resp)
}
