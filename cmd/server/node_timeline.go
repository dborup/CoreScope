package main

// #1038 M5 — the map time machine's data: GET /api/nodes/timeline.
//
// One entry per node with a position, over nodes ∪ inactive_nodes: its key,
// name, role, position, the UTC day it was first heard and the UTC day it
// was last heard, and whether it is foreign. The client scrubs through time
// on this one response; nothing is requested per step.
//
// Semantics (honest, documented in docs/api-spec.md):
//   - f is first_seen: the day MeshView first heard the node, not the day it
//     was installed. More observers also make nodes "appear".
//   - l is last_seen, the best last-heard field the DB has: the ingestor
//     updates it on adverts and direct upserts, and /api/nodes serves the
//     same value as last_heard. A node that only relays without advertising
//     can look silent earlier than it was.
//   - A key in both tables (a node that went silent and came back; its
//     inactive row is never removed) is one entry: the earlier first heard,
//     the later last heard, and the current row's name, role, position and
//     foreign flag (the inactive row's position when the current row has
//     none).
//   - A missing first heard falls back to the last heard and vice versa; a
//     last heard before the first heard is clamped to it. A row with
//     neither date, or without a position (NULL or 0, as the map treats
//     it), is left out.
//   - Hidden identities (#1023: both blacklists, hidden-name prefixes and
//     hidden adverts, through hiddenIdentities) are left out, by the name
//     the shared rule uses: the current name, or the inactive name while
//     the node has no named current row.
//
// Cost: two full reads of small tables (a few thousand rows), merged in a
// map, sorted once, encoded once. The encoded bytes are cached for
// nodeTimelineTTL and keyed by the visibility generation and the hidden-key
// epoch, so a blacklist or hidden-prefix change is never served from an
// older entry. Concurrent misses share one build. Read-only: the server
// never writes (#1283). The global gzip middleware compresses it.
//
// Customizer later (AGENTS.md rule 8): none; nodeTimelineTTL is internal.

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// nodeTimelineTTL is how long a built response is served (a var for tests).
// Days are the unit of the data, so minutes of staleness change nothing a
// viewer can see except a node first heard in the last few minutes.
var nodeTimelineTTL = 5 * time.Minute

// nodeTimelineBuildHook, when set, runs at the start of every build (tests
// count builds with it).
var nodeTimelineBuildHook func()

// NodeTimelineResponse is GET /api/nodes/timeline.
type NodeTimelineResponse struct {
	// Today is the current UTC day number (days since 1970-01-01).
	Today       int    `json:"today"`
	GeneratedAt string `json:"generatedAt"`
	// Nodes are sorted by first heard, then key.
	Nodes []NodeTimelineEntry `json:"nodes"`
}

// NodeTimelineEntry is one node. The short keys keep ~3K nodes small.
type NodeTimelineEntry struct {
	Key  string  `json:"k"`  // full public key, lower case
	Name string  `json:"n"`  // node name ("" when unknown)
	Role string  `json:"r"`  // normalizeRole's role
	Lat  float64 `json:"la"` // rounded to 5 decimals
	Lon  float64 `json:"lo"`
	// First and Last are UTC day numbers (days since 1970-01-01) of the
	// first and last heard; Last >= First.
	First   int  `json:"f"`
	Last    int  `json:"l"`
	Foreign bool `json:"x,omitempty"` // foreign_advert set
}

// nodeTimelineKey says which visibility a cached response was built under.
type nodeTimelineKey struct {
	vis      visibilityGen
	keyEpoch uint64
}

// nodeTimelineCache is the Server's one cached response.
type nodeTimelineCache struct {
	mu     sync.Mutex
	body   []byte
	at     time.Time
	key    nodeTimelineKey
	flight sync.Mutex // one build at a time; waiters reuse its result
}

func (s *Server) currentNodeTimelineKey() nodeTimelineKey {
	return nodeTimelineKey{vis: currentVisibilityGen(s.cfg), keyEpoch: s.hiddenKeyEpoch()}
}

func (c *nodeTimelineCache) get(key nodeTimelineKey, now time.Time) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.body != nil && c.key == key && now.Sub(c.at) < nodeTimelineTTL {
		return c.body
	}
	return nil
}

// GET /api/nodes/timeline
func (s *Server) handleNodeTimeline(w http.ResponseWriter, r *http.Request) {
	body, err := s.nodeTimelineBody()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "node timeline unavailable")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(body)
}

// nodeTimelineBody returns the cached encoded response, building it on a
// miss. The build runs outside the cache lock; c.flight makes concurrent
// misses wait for one build and then take its result.
func (s *Server) nodeTimelineBody() ([]byte, error) {
	c := &s.nodeTimeline
	key := s.currentNodeTimelineKey()
	if b := c.get(key, time.Now()); b != nil {
		return b, nil
	}
	c.flight.Lock()
	defer c.flight.Unlock()
	if b := c.get(key, time.Now()); b != nil {
		return b, nil
	}
	if nodeTimelineBuildHook != nil {
		nodeTimelineBuildHook()
	}
	now := time.Now().UTC()
	resp, err := s.buildNodeTimeline(now)
	if err != nil {
		return nil, err
	}
	body, err := json.Marshal(resp)
	if err != nil {
		return nil, err
	}
	body = append(body, '\n')
	// A build whose key moved meanwhile is served once, never cached.
	if key == s.currentNodeTimelineKey() {
		c.mu.Lock()
		c.body, c.at, c.key = body, now, key
		c.mu.Unlock()
	}
	return body, nil
}

// nodeTimelineRow is one row of nodes or inactive_nodes.
type nodeTimelineRow struct {
	name, role        string
	lat, lon          float64
	hasPos            bool
	first, last       int
	hasFirst, hasLast bool
	foreign           bool
}

// buildNodeTimeline reads both tables and builds the response.
func (s *Server) buildNodeTimeline(now time.Time) (*NodeTimelineResponse, error) {
	if s.db == nil || s.db.conn == nil {
		return nil, fmt.Errorf("node timeline: no database")
	}
	current, err := readNodeTimelineRows(s.db.conn, "nodes")
	if err != nil {
		return nil, err
	}
	var inactive map[string]nodeTimelineRow
	var n int
	if err := s.db.conn.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'inactive_nodes'`).Scan(&n); err != nil {
		return nil, fmt.Errorf("node timeline: %w", err)
	}
	if n > 0 {
		if inactive, err = readNodeTimelineRows(s.db.conn, "inactive_nodes"); err != nil {
			return nil, err
		}
	}
	hidden := s.hiddenIdentities()
	resp := &NodeTimelineResponse{
		Today:       timelineDay(now),
		GeneratedAt: now.Format(time.RFC3339),
		Nodes:       make([]NodeTimelineEntry, 0, len(current)+len(inactive)),
	}
	add := func(pk string, cur, old *nodeTimelineRow) {
		if e, ok := mergeNodeTimeline(pk, cur, old); ok && !hidden.hidesIdentity(pk, e.Name) {
			resp.Nodes = append(resp.Nodes, e)
		}
	}
	for pk := range current {
		cur := current[pk]
		var old *nodeTimelineRow
		if o, ok := inactive[pk]; ok {
			old = &o
		}
		add(pk, &cur, old)
	}
	for pk := range inactive {
		if _, ok := current[pk]; ok {
			continue
		}
		old := inactive[pk]
		add(pk, nil, &old)
	}
	sort.Slice(resp.Nodes, func(i, j int) bool {
		a, b := &resp.Nodes[i], &resp.Nodes[j]
		if a.First != b.First {
			return a.First < b.First
		}
		return a.Key < b.Key
	})
	return resp, nil
}

// mergeNodeTimeline is one entry from a key's current and inactive rows
// (either may be nil); ok is false when it has no position or no date.
// The name returned is the one the hidden-identity rule reads.
func mergeNodeTimeline(pk string, cur, old *nodeTimelineRow) (NodeTimelineEntry, bool) {
	e := NodeTimelineEntry{Key: strings.ToLower(pk)}
	first, last := math.MaxInt, math.MinInt
	for _, r := range []*nodeTimelineRow{cur, old} {
		if r == nil {
			continue
		}
		if r.hasFirst && r.first < first {
			first = r.first
		}
		if r.hasLast && r.last > last {
			last = r.last
		}
	}
	if first == math.MaxInt && last == math.MinInt {
		return e, false
	}
	if first == math.MaxInt {
		first = last
	}
	if last == math.MinInt || last < first {
		last = first
	}
	e.First, e.Last = first, last

	// The current row decides; the inactive one fills what it lacks.
	main, other := cur, old
	if main == nil {
		main, other = old, nil
	}
	e.Name, e.Role, e.Foreign = main.name, normalizeRole(main.role), main.foreign
	if main.name == "" && other != nil {
		e.Name = other.name
	}
	switch {
	case main.hasPos:
		e.Lat, e.Lon = main.lat, main.lon
	case other != nil && other.hasPos:
		e.Lat, e.Lon = other.lat, other.lon
	default:
		return e, false
	}
	e.Lat, e.Lon = round5(e.Lat), round5(e.Lon)
	return e, true
}

func round5(v float64) float64 { return math.Round(v*1e5) / 1e5 }

// readNodeTimelineRows reads the columns the timeline needs from table
// (nodes or inactive_nodes), keyed by lower-case key.
func readNodeTimelineRows(conn *sql.DB, table string) (map[string]nodeTimelineRow, error) {
	rows, err := conn.Query(`SELECT public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert FROM ` + table)
	if err != nil {
		return nil, fmt.Errorf("node timeline %s: %w", table, err)
	}
	defer rows.Close()
	out := make(map[string]nodeTimelineRow)
	for rows.Next() {
		var pk string
		var name, role, first, last sql.NullString
		var lat, lon sql.NullFloat64
		var foreign sql.NullInt64
		if err := rows.Scan(&pk, &name, &role, &lat, &lon, &first, &last, &foreign); err != nil {
			return nil, fmt.Errorf("node timeline %s: %w", table, err)
		}
		r := nodeTimelineRow{name: name.String, role: role.String, foreign: foreign.Valid && foreign.Int64 != 0}
		// The map leaves out a node whose lat or lon is 0 (!n.lat || !n.lon).
		if lat.Valid && lon.Valid && lat.Float64 != 0 && lon.Float64 != 0 {
			r.lat, r.lon, r.hasPos = lat.Float64, lon.Float64, true
		}
		r.first, r.hasFirst = parseUTCDay(first.String)
		r.last, r.hasLast = parseUTCDay(last.String)
		out[strings.ToLower(pk)] = r
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("node timeline %s: %w", table, err)
	}
	return out, nil
}

// timelineDay is t's UTC day number (days since 1970-01-01), utcDay's.
func timelineDay(t time.Time) int { return int(utcDay(t)) }

// parseUTCDay reads a stored timestamp's UTC day: RFC 3339 (with or without
// fractional seconds or an offset), else the leading YYYY-MM-DD of any other
// stored form ("2026-03-09 23:59:59").
func parseUTCDay(s string) (int, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return timelineDay(t), true
	}
	if len(s) >= 10 {
		if t, err := time.Parse("2006-01-02", s[:10]); err == nil {
			return timelineDay(t), true
		}
	}
	return 0, false
}
