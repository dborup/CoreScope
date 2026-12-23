package main

// #1038 M5 — the map time machine's data: GET /api/nodes/timeline.
//
// One entry per node with a position, over nodes ∪ inactive_nodes: its key,
// name, role, position, the UTC day it was first heard and the UTC day it
// was last heard, and whether it is foreign. The client scrubs through time
// on this one response; nothing is requested per step.
//
// Shape: columnar, one array per field (k, n, r, la, lo, f, l, x), index i
// of every array is node i. With row objects every node repeated its field
// names; the arrays are about a fifth smaller gzipped.
//
// Semantics (honest, documented in docs/api-spec.md):
//   - k is the shortest prefix of at least 8 hex characters that is unique
//     among ALL rows of nodes and inactive_nodes (hidden and unpositioned
//     ones too), so the node page's short-URL lookup (GET /api/nodes/{prefix},
//     #772) resolves it to this node and never answers 409: a nodes row
//     directly, an inactive-only node through that lookup's inactive_nodes
//     fallback, to its inactive page (#199). The full 64-character key made
//     up about 60% of the gzipped payload (it does not compress).
//   - f is first_seen: the day MeshView first heard the node, not the day it
//     was installed. More observers also make nodes "appear".
//   - l is last_seen, the best last-heard field the DB has: the ingestor
//     updates it on adverts and direct upserts, and /api/nodes serves the
//     same value as last_heard. A node that only relays without advertising
//     can look silent earlier than it was.
//   - x is 1 for a foreign node: dagi.IsForeign, the one foreign rule the
//     growth series and the ingestor's daily snapshot also split with (#1038):
//     its position is in no Danish kommune of the embedded DAGI index (#740)
//     and more than dagi.DanishCoastKm (0.5 km) from one. The tolerance keeps
//     a Danish node on a pier, a small islet or with a position a little off
//     the 60 m simplified coast Danish; the nearest Swedish shore
//     (Helsingborg) is about 4 km from Denmark. Within it, a German node up
//     to 0.5 km south of the land border counts as Danish.
//     Only when DAGI is off (dagi.enabled false, or the asset does not load)
//     is foreign_advert used: the ingest flag set when an advert fell outside
//     the geofilter, which older and in-filter foreign nodes never carry.
//   - A key in both tables (a node that went silent and came back; its
//     inactive row is never removed) is one entry: the earlier first heard,
//     the later last heard, and the current row's name, role, position and
//     foreign flag (the inactive row's position when the current row has
//     none).
//   - A missing first heard falls back to the last heard and vice versa; a
//     last heard before the first heard is clamped to it. A row with
//     neither date, or without a position (netgrowth.HasPosition: NULL or
//     0, as the map treats it, or out of range, |lat| > 90 or |lon| > 180),
//     is left out; the growth series fold the rows by the same rule.
//     Positions are sent rounded to 4 decimals (about 11 m); x is decided
//     on the stored position, before that rounding, so it matches every
//     other DAGI lookup of the same node.
//   - Hidden identities (#1023: both blacklists, hidden-name prefixes and
//     hidden adverts, through hiddenIdentities) are left out, by the name
//     the shared rule uses: the current name, or the inactive name while
//     the node has no named current row. A hidden node still counts when
//     the key prefixes are made unique; that tells at most that some node
//     shares 8 or more leading hex digits with a visible one.
//
// Cost: two full reads of small tables (a few thousand rows), merged in a
// map, sorted once (twice with the key prefixes), one DAGI point lookup
// per node, encoded once. At 5,100 nodes a build plus encode took about
// 14 ms on a fast laptop (file DB, read-only, warm page cache; DAGI 0.5 ms)
// and 263 ms on a slower VM, almost all of it the two table reads
// (TestNodeTimelineSize5K logs it). The encoded bytes are cached for
// nodeTimelineTTL and keyed by the visibility generation and the
// hidden-key epoch, so a blacklist, hidden-prefix or hidden-advert change
// is never served from an older entry. Concurrent misses share one build,
// which holds no store lock. Read-only: the server never writes (#1283).
// The gzip middleware compresses it when compression is enabled.
//
// Customizer later (AGENTS.md rule 8): none; nodeTimelineTTL is internal
// and dagi.DanishCoastKm is the shared rule's.

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/meshcore-analyzer/channelregistry/netgrowth"
)

// nodeTimelineTTL is how long a built response is served (a var for tests).
// Days are the unit of the data, so minutes of staleness change nothing a
// viewer can see except a node first heard in the last few minutes.
var nodeTimelineTTL = 5 * time.Minute

// nodeTimelineBuildHook, when set, runs at the start of every build (tests
// count builds with it).
var nodeTimelineBuildHook func()

// nodeTimelineForeignHook, when set, gets the time a build spent on its
// DAGI lookups (the size test reports it).
var nodeTimelineForeignHook func(time.Duration)

// timelineMinKey is the shortest key prefix sent: the short-URL lookup
// (GetNodeByPrefix) ignores anything shorter.
const timelineMinKey = 8

// NodeTimelineResponse is GET /api/nodes/timeline: parallel arrays, entry i
// of each is node i, sorted by first heard, then full key. Never null: an
// empty network is empty arrays.
type NodeTimelineResponse struct {
	// Today is the current UTC day number (days since 1970-01-01).
	Today       int    `json:"today"`
	GeneratedAt string `json:"generatedAt"`
	// Keys: the shortest prefix (>= 8 hex) unique across nodes and
	// inactive_nodes; lower case.
	Keys  []string  `json:"k"`
	Names []string  `json:"n"`  // "" when unknown
	Roles []string  `json:"r"`  // normalizeRole's role
	Lats  []float64 `json:"la"` // rounded to 4 decimals
	Lons  []float64 `json:"lo"`
	// First and Last are UTC day numbers (days since 1970-01-01) of the
	// first and last heard; Last >= First.
	First   []int  `json:"f"`
	Last    []int  `json:"l"`
	Foreign []int8 `json:"x"` // 1: outside Denmark (see the file comment)
}

// nodeTimelineEntry is one node while the response is built.
type nodeTimelineEntry struct {
	Key, Name, Role string  // Key is the full key, lower case
	Lat, Lon        float64 // as stored; rounded only in the response
	First, Last     int
	Foreign         bool // the foreign_advert flag until the build decides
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
	// firstAt, lastAt: the same timestamps to the second (zero when not
	// parsed), for the replaced-hardware hint (#1340 M3).
	firstAt, lastAt time.Time
}

// buildNodeTimeline reads both tables and builds the response.
func (s *Server) buildNodeTimeline(now time.Time) (*NodeTimelineResponse, error) {
	current, inactive, err := s.readNodeTimelineTables(context.Background())
	if err != nil {
		return nil, err
	}
	entries := s.nodeTimelineEntries(current, inactive)

	// Unique across both tables: the short-URL lookup falls back to
	// inactive_nodes (inactiveKeyByPrefix), so an inactive-only node sends a
	// short key too. About 70% of a real network is inactive-only.
	all := make([]string, 0, len(current)+len(inactive))
	for pk := range current {
		all = append(all, pk)
	}
	for pk := range inactive {
		if _, ok := current[pk]; !ok {
			all = append(all, pk)
		}
	}
	short := timelineKeyPrefixes(all)

	size := len(entries)
	resp := &NodeTimelineResponse{
		Today:       timelineDay(now),
		GeneratedAt: now.Format(time.RFC3339),
		Keys:        make([]string, size),
		Names:       make([]string, size),
		Roles:       make([]string, size),
		Lats:        make([]float64, size),
		Lons:        make([]float64, size),
		First:       make([]int, size),
		Last:        make([]int, size),
		Foreign:     make([]int8, size),
	}
	for i, e := range entries {
		resp.Keys[i] = e.Key
		if k, ok := short[e.Key]; ok {
			resp.Keys[i] = k
		}
		resp.Names[i], resp.Roles[i] = e.Name, e.Role
		// Rounded only for the payload: the foreign rule
		// (nodeTimelineEntries) read the stored position, as every other
		// DAGI lookup does.
		resp.Lats[i], resp.Lons[i] = timelineRound(e.Lat), timelineRound(e.Lon)
		resp.First[i], resp.Last[i] = e.First, e.Last
		if e.Foreign {
			resp.Foreign[i] = 1
		}
	}
	return resp, nil
}

// readNodeTimelineTables reads nodes and inactive_nodes (when the table
// exists), each keyed by lower-case key; ctx ends the reads (the timelapse
// GIF's render timeout).
func (s *Server) readNodeTimelineTables(ctx context.Context) (current, inactive map[string]nodeTimelineRow, err error) {
	if s.db == nil || s.db.conn == nil {
		return nil, nil, fmt.Errorf("node timeline: no database")
	}
	if current, err = readNodeTimelineRows(ctx, s.db.conn, "nodes"); err != nil {
		return nil, nil, err
	}
	var n int
	if err := s.db.conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'inactive_nodes'`).Scan(&n); err != nil {
		return nil, nil, fmt.Errorf("node timeline: %w", err)
	}
	if n > 0 {
		if inactive, err = readNodeTimelineRows(ctx, s.db.conn, "inactive_nodes"); err != nil {
			return nil, nil, err
		}
	}
	return current, inactive, nil
}

// nodeTimelineEntries is one entry per key of the two tables that has a
// position and a date and is not a hidden identity, sorted by first heard,
// then key, with its foreign flag decided (the file comment's rules). The
// timelapse GIF (#1038 M6, growth_timelapse.go) draws the same entries.
func (s *Server) nodeTimelineEntries(current, inactive map[string]nodeTimelineRow) []nodeTimelineEntry {
	hidden := s.hiddenIdentities()
	entries := make([]nodeTimelineEntry, 0, len(current)+len(inactive))
	add := func(pk string, cur, old *nodeTimelineRow) {
		if e, ok := mergeNodeTimeline(pk, cur, old); ok && !hidden.hidesIdentity(pk, e.Name) {
			entries = append(entries, e)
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
	sort.Slice(entries, func(i, j int) bool {
		a, b := &entries[i], &entries[j]
		if a.First != b.First {
			return a.First < b.First
		}
		return a.Key < b.Key
	})

	// Foreign by position; the ingest flag only without DAGI.
	if idx := s.dagiIndex(); idx != nil {
		start := time.Now()
		timelineForeign(idx, entries)
		if nodeTimelineForeignHook != nil {
			nodeTimelineForeignHook(time.Since(start))
		}
	}
	return entries
}

// timelineForeign decides each entry's foreign flag by the shared rule
// (dagi.IsForeign through idx.isForeign) on the stored position, before
// timelineRound: rounding first moves a point near the 0.5 km line across
// it. Every entry has a netgrowth.HasPosition position, which the rule
// always decides; an undecided one would keep its ingest flag, as
// netgrowth.Node.ForeignBy does.
func timelineForeign(idx *dagiIndex, entries []nodeTimelineEntry) {
	for i := range entries {
		if foreign, decided := idx.isForeign(entries[i].Lat, entries[i].Lon); decided {
			entries[i].Foreign = foreign
		}
	}
}

// timelineKeyPrefixes maps each key of keys (lower case, every key of nodes
// and inactive_nodes, each once) to
// its shortest prefix of at least timelineMinKey characters that no other
// key shares: one past the longest common prefix with its neighbours in
// sorted order. A key that is not lower-case hex keeps its full form (the
// short-URL lookup takes hex only). O(n log n).
func timelineKeyPrefixes(keys []string) map[string]string {
	sorted := append([]string(nil), keys...)
	sort.Strings(sorted)
	out := make(map[string]string, len(sorted))
	for i, k := range sorted {
		need := 0
		if i > 0 {
			need = max(need, commonPrefixLen(k, sorted[i-1]))
		}
		if i+1 < len(sorted) {
			need = max(need, commonPrefixLen(k, sorted[i+1]))
		}
		n := max(timelineMinKey, need+1)
		if n >= len(k) || !isHexLower(k) {
			out[k] = k
			continue
		}
		out[k] = k[:n]
	}
	return out
}

func commonPrefixLen(a, b string) int {
	n := min(len(a), len(b))
	for i := 0; i < n; i++ {
		if a[i] != b[i] {
			return i
		}
	}
	return n
}

// mergeNodeTimeline is one entry from a key's current and inactive rows
// (either may be nil); ok is false when it has no position or no date.
// The name returned is the one the hidden-identity rule reads.
func mergeNodeTimeline(pk string, cur, old *nodeTimelineRow) (nodeTimelineEntry, bool) {
	e := nodeTimelineEntry{Key: strings.ToLower(pk)}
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
	return e, true
}

// timelineRound rounds a coordinate to 4 decimals (about 11 m).
func timelineRound(v float64) float64 { return math.Round(v*1e4) / 1e4 }

// readNodeTimelineRows reads the columns the timeline needs from table
// (nodes or inactive_nodes), keyed by lower-case key.
func readNodeTimelineRows(ctx context.Context, conn *sql.DB, table string) (map[string]nodeTimelineRow, error) {
	rows, err := conn.QueryContext(ctx, `SELECT public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert FROM `+table)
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
		// The map leaves out a node whose lat or lon is 0 (!n.lat || !n.lon);
		// an out-of-range one is no position either (netgrowth.HasPosition).
		if lat.Valid && lon.Valid && netgrowth.HasPosition(lat.Float64, lon.Float64) {
			r.lat, r.lon, r.hasPos = lat.Float64, lon.Float64, true
		}
		r.first, r.hasFirst = parseUTCDay(first.String)
		r.last, r.hasLast = parseUTCDay(last.String)
		r.firstAt, _ = parseStoredTime(first.String)
		r.lastAt, _ = parseStoredTime(last.String)
		out[strings.ToLower(pk)] = r
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("node timeline %s: %w", table, err)
	}
	return out, nil
}

// timelineDay is t's UTC day number (days since 1970-01-01), utcDay's.
func timelineDay(t time.Time) int { return int(utcDay(t)) }

// parseStoredTime reads a stored timestamp to the second: RFC 3339 (with or
// without fractional seconds or an offset) or SQLite's "YYYY-MM-DD HH:MM:SS"
// (UTC). A bare date or anything else is not a time (ok false).
func parseStoredTime(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), true
	}
	if t, err := time.Parse("2006-01-02 15:04:05", s); err == nil {
		return t, true
	}
	return time.Time{}, false
}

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
