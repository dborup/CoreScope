package main

// #1340 M3 — the replaced-hardware hint: "Probably replaced by …" on the old
// key's node page and "Probably replaced … on <date>" on the new key's.
//
// A hint, never a fact: the server cannot know that two keys are the same
// station, so the rule only names a pair when the evidence is strong and
// unambiguous, and the UI words it as a likelihood. A wrong hint is worse
// than none, so every doubt drops the pair.
//
// The rule (findNodeReplacements), over nodes ∪ inactive_nodes merged per
// key as the map time machine merges them (mergeNodeTimeline: the current
// row's name, role and position, the inactive row's position when the
// current one has none; the earliest first_seen, the latest last_seen):
//   - same name (exact, after trimming spaces), same role (normalizeRole;
//     an unknown role never matches), both with a position;
//   - positions within replacementMaxDistM (100 m) of each other;
//   - the new key was first heard after the old key was last heard, and
//     within replacementWindow (24 h) of it. Overlap means both keys sent at
//     the same time: two stations, no hint;
//   - the old key has been silent for at least replacementOldQuietMin
//     (72 h). Repeaters and rooms send a flood advert every 47 h by default
//     (MeshCore examples/simple_repeater and simple_room_server MyMesh.cpp,
//     flood_advert_interval = 47), so a key silent for a shorter time may
//     still be alive, and a node that is only off for a day is not
//     "replaced";
//   - the old key sends on a timer (replacementPeriodic): a repeater or room
//     server, or a key that uploads as an observer, whose last upload then
//     counts as last heard too. A companion adverts only when its user asks,
//     so a quiet companion may be in daily use: never an old key;
//   - no timestamp of either key is later than now + replacementClockSlack:
//     a key with a time in the future (an observer or advert with a wrong
//     clock) is not evidence;
//   - unique both ways: the old key has exactly one possible new key and the
//     new key exactly one possible old key. Two candidates (a common name at
//     one site, or a key that lived less than a day between two others) give
//     no hint for that key. Every same-name key of the role counts here, also
//     one without a position, a readable time, or with a time in the future,
//     unless what is known about it rules it out (more than 100 m away, or
//     known times outside the window);
//   - a name with more than replacementMaxGroup keys of one role says
//     nothing and is skipped.
// Three keys in a row (a → b → c) give two direct links, a → b and b → c.
//
// Hidden identities (both blacklists, hidden-name prefixes, hidden adverts:
// hiddenRows, the rule every aggregate view uses) take part in the
// uniqueness test, so hiding one of two candidates never turns the other
// into a hint, but a pair with a hidden key on either side is dropped. The
// index is keyed by the visibility generation and the hidden-key epoch,
// like the time machine, and the handler checks the linked key against the
// live blacklist and hidden prefixes again. A failed hidden-set read fails
// closed: no hints.
//
// Where and what it costs: computed read-only in the server
// (buildNodeReplacementIndex), in bulk, from the same two table reads as
// GET /api/nodes/timeline, and cached for nodeReplacementTTL. A node view
// only looks its key up in the cached map (O(1)); concurrent misses share
// one build, which holds no store lock. The build is O(n) for the reads
// and the grouping plus O(g²) per same-name group, g ≤ replacementMaxGroup.
// BenchmarkNodeReplacementBuild5K (5,000 nodes + 5,000 inactive rows):
// see the PR. The index holds two entries per pair at most, so it is
// bounded by the node count and replaced whole on every build.
//
// Customizer later (AGENTS.md rule 8): the 24 h window, the 100 m distance
// and the 72 h quiet time are constants now and belong in the customizer.

import (
	"context"
	"database/sql"
	"log"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// replacementWindow: the longest time from the old key's last heard to
	// the new key's first heard.
	replacementWindow = 24 * time.Hour
	// replacementMaxDistM: the farthest the two positions may be apart.
	replacementMaxDistM = 100.0
	// replacementOldQuietMin: how long the old key must have been silent.
	replacementOldQuietMin = 72 * time.Hour
	// replacementClockSlack: a timestamp later than now plus this is from a
	// wrong clock.
	replacementClockSlack = 10 * time.Minute
	// replacementMaxGroup: a name shared by more keys of one role than this
	// is too common to say anything.
	replacementMaxGroup = 32
)

// nodeReplacementTTL is how long a built index is served (a var for tests).
// The rule needs 72 h of silence, so minutes of staleness change nothing.
var nodeReplacementTTL = 15 * time.Minute

// nodeReplacementBuildTimeout bounds one build's reads, so a stalled read
// does not hold every node view on the flight lock (a var for tests).
var nodeReplacementBuildTimeout = 3 * time.Second

// nodeReplacementBuildHook, when set, runs at the start of every build.
var nodeReplacementBuildHook func()

// NodeReplacementLink is the other key of a replaced-hardware hint.
type NodeReplacementLink struct {
	PublicKey string `json:"publicKey"`
	Name      string `json:"name"`
	// OldLastSeen: the old key's last heard; NewFirstSeen: the new key's
	// first heard (the date of the swap). RFC 3339, UTC.
	OldLastSeen  string `json:"oldLastSeen"`
	NewFirstSeen string `json:"newFirstSeen"`
}

// NodeReplacementHint is the optional replacement field of node detail:
// ReplacedBy on the old key, Replaces on the new key; a key in the middle
// of three in a row has both.
type NodeReplacementHint struct {
	ReplacedBy *NodeReplacementLink `json:"replacedBy,omitempty"`
	Replaces   *NodeReplacementLink `json:"replaces,omitempty"`
}

// replacementCand is one key the rule considers.
type replacementCand struct {
	Key, Name, Role   string
	Lat, Lon          float64
	HasPos            bool
	First, Last       time.Time
	HasFirst, HasLast bool
	// Observer: the key also uploads as an observer; Last then includes
	// its last upload.
	Observer bool
}

// replacementPeriodic: the key sends on a timer, so its silence means
// something. Repeaters and room servers send adverts on the firmware's
// timers; an observer uploads all the time. A companion adverts only when
// its user asks, so a quiet companion that is not an observer may well be
// in daily use: it is never an old key of a hint.
func replacementPeriodic(c *replacementCand) bool {
	switch normalizeRole(c.Role) {
	case "repeater", "room":
		return true
	}
	return c.Observer
}

// nodeReplacementPair is one hint: Old was probably replaced by New.
type nodeReplacementPair struct {
	Old, New              string
	OldName, NewName      string
	OldLastSeen, NewFirst time.Time
}

// findNodeReplacements applies the rule of the file comment to cands. Pure;
// the result is sorted by old key.
//
// Every key with a name and a known role takes part in the uniqueness test,
// also one without a position, without a readable time or with a time in
// the future: such a key blocks a pair whenever what is known about it does
// not rule it out (possibleLink). Only a pair of two fully known keys, whose
// old key sends on a timer, can become a hint (strictLink).
func findNodeReplacements(cands []replacementCand, now time.Time) []nodeReplacementPair {
	future := now.Add(replacementClockSlack)
	inFuture := func(c *replacementCand) bool {
		return (c.HasFirst && c.First.After(future)) || (c.HasLast && c.Last.After(future))
	}
	far := func(o, n *replacementCand) bool {
		return o.HasPos && n.HasPos && haversineKm(o.Lat, o.Lon, n.Lat, n.Lon)*1000 > replacementMaxDistM
	}
	inWindow := func(o, n *replacementCand) bool {
		gap := n.First.Sub(o.Last)
		return gap > 0 && gap <= replacementWindow
	}
	// possibleLink: n could be o's new key, as far as the data says.
	possibleLink := func(o, n *replacementCand) bool {
		if far(o, n) {
			return false
		}
		if o.HasLast && n.HasFirst && !inFuture(o) && !inFuture(n) {
			return inWindow(o, n)
		}
		return true // a time unknown or from a wrong clock: cannot rule it out
	}
	// strictLink: the evidence a hint needs.
	strictLink := func(o, n *replacementCand) bool {
		return o.HasPos && n.HasPos && o.HasLast && n.HasFirst && !inFuture(o) && !inFuture(n) &&
			replacementPeriodic(o) && now.Sub(o.Last) >= replacementOldQuietMin &&
			inWindow(o, n) && !far(o, n)
	}
	groups := make(map[string][]int)
	for i := range cands {
		c := &cands[i]
		name, role := strings.TrimSpace(c.Name), normalizeRole(c.Role)
		if name == "" || role == "unknown" {
			continue
		}
		k := name + "\x00" + role
		groups[k] = append(groups[k], i)
	}
	newOf := make(map[int][]int) // old index -> possible new indexes
	oldOf := make(map[int][]int) // new index -> possible old indexes
	for _, g := range groups {
		if len(g) < 2 || len(g) > replacementMaxGroup {
			continue
		}
		for _, oi := range g {
			for _, ni := range g {
				if ni == oi || !possibleLink(&cands[oi], &cands[ni]) {
					continue
				}
				newOf[oi] = append(newOf[oi], ni)
				oldOf[ni] = append(oldOf[ni], oi)
			}
		}
	}
	var out []nodeReplacementPair
	for oi, ns := range newOf {
		if len(ns) != 1 || len(oldOf[ns[0]]) != 1 {
			continue
		}
		o, n := &cands[oi], &cands[ns[0]]
		if !strictLink(o, n) {
			continue
		}
		out = append(out, nodeReplacementPair{
			Old: o.Key, New: n.Key, OldName: strings.TrimSpace(o.Name), NewName: strings.TrimSpace(n.Name),
			OldLastSeen: o.Last, NewFirst: n.First,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Old < out[j].Old })
	return out
}

// nodeReplacementCache is the Server's one cached index.
type nodeReplacementCache struct {
	mu     sync.Mutex
	index  map[string]*NodeReplacementHint
	at     time.Time
	key    nodeTimelineKey
	built  bool
	err    error // the last failed build, served until errAt + nodeReplacementErrTTL
	errAt  time.Time
	flight sync.Mutex // one build at a time; waiters reuse its result
}

// nodeReplacementErrTTL: a failed build (a busy database) is not retried by
// every node view; for this long they get no hint.
var nodeReplacementErrTTL = 30 * time.Second

func (c *nodeReplacementCache) get(key nodeTimelineKey, now time.Time) (map[string]*NodeReplacementHint, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil && now.Sub(c.errAt) < nodeReplacementErrTTL {
		return nil, true, c.err
	}
	if c.built && c.key == key && now.Sub(c.at) < nodeReplacementTTL {
		return c.index, true, nil
	}
	return nil, false, nil
}

// nodeReplacementIndex returns the cached index, building it on a miss.
func (s *Server) nodeReplacementIndex() (map[string]*NodeReplacementHint, error) {
	c := &s.nodeReplacement
	key := s.currentNodeTimelineKey()
	if idx, ok, err := c.get(key, time.Now()); ok {
		return idx, err
	}
	c.flight.Lock()
	defer c.flight.Unlock()
	// Read the key again: a build that ran while this request waited may
	// have been cached under a newer key than the one read above.
	key = s.currentNodeTimelineKey()
	if idx, ok, err := c.get(key, time.Now()); ok {
		return idx, err
	}
	now := time.Now().UTC()
	ctx, cancel := context.WithTimeout(context.Background(), nodeReplacementBuildTimeout)
	defer cancel()
	idx, err := s.buildNodeReplacementIndex(ctx, now)
	if err != nil {
		c.mu.Lock()
		c.err, c.errAt = err, time.Now()
		c.mu.Unlock()
		return nil, err
	}
	// A build whose key moved meanwhile is served once, never cached.
	c.mu.Lock()
	c.err = nil
	if key == s.currentNodeTimelineKey() {
		c.index, c.at, c.key, c.built = idx, now, key, true
	}
	c.mu.Unlock()
	return idx, nil
}

// buildNodeReplacementIndex reads both node tables, applies the rule and
// drops every pair with a hidden key; the result maps each key of a pair to
// its hint.
// ctx bounds the reads (nodeReplacementBuildTimeout); a build that runs
// out of time fails, and the node view is served without a hint.
func (s *Server) buildNodeReplacementIndex(ctx context.Context, now time.Time) (map[string]*NodeReplacementHint, error) {
	if nodeReplacementBuildHook != nil {
		nodeReplacementBuildHook()
	}
	current, inactive, err := s.readNodeTimelineTables(ctx)
	if err != nil {
		return nil, err
	}
	observers, err := s.readReplacementObservers(ctx)
	if err != nil {
		return nil, err
	}
	cands := make([]replacementCand, 0, len(current)+len(inactive))
	// Every key, also one without a position or a date: it still counts in
	// the uniqueness test. Name, role and position as mergeNodeTimeline
	// takes them: the current row decides, the inactive one fills in.
	add := func(pk string, cur, old *nodeTimelineRow) {
		main, other := cur, old
		if main == nil {
			main, other = old, nil
		}
		c := replacementCand{Key: strings.ToLower(pk), Name: main.name, Role: main.role}
		if c.Name == "" && other != nil {
			c.Name = other.name
		}
		switch {
		case main.hasPos:
			c.Lat, c.Lon, c.HasPos = main.lat, main.lon, true
		case other != nil && other.hasPos:
			c.Lat, c.Lon, c.HasPos = other.lat, other.lon, true
		}
		if obsLast, ok := observers[c.Key]; ok {
			c.Observer = true
			if !obsLast.IsZero() {
				c.Last, c.HasLast = obsLast, true
			}
		}
		for _, r := range []*nodeTimelineRow{cur, old} {
			if r == nil {
				continue
			}
			if !r.firstAt.IsZero() && (!c.HasFirst || r.firstAt.Before(c.First)) {
				c.First, c.HasFirst = r.firstAt, true
			}
			if !r.lastAt.IsZero() && (!c.HasLast || r.lastAt.After(c.Last)) {
				c.Last, c.HasLast = r.lastAt, true
			}
		}
		cands = append(cands, c)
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

	idx := make(map[string]*NodeReplacementHint)
	at := func(pk string) *NodeReplacementHint {
		h := idx[pk]
		if h == nil {
			h = &NodeReplacementHint{}
			idx[pk] = h
		}
		return h
	}
	pairs := findNodeReplacements(cands, now)
	if len(pairs) == 0 {
		return idx, nil
	}
	// The hidden set is read only when there is a pair to filter: most
	// builds find none, and then pay nothing for it. A failed read fails
	// the build (no hints).
	hidden, err := s.hiddenRows()
	if err != nil {
		return nil, err
	}
	for _, p := range pairs {
		if hidden.hidesIdentity(p.Old, p.OldName) || hidden.hidesIdentity(p.New, p.NewName) {
			continue
		}
		oldLast, newFirst := p.OldLastSeen.UTC().Format(time.RFC3339), p.NewFirst.UTC().Format(time.RFC3339)
		at(p.Old).ReplacedBy = &NodeReplacementLink{PublicKey: p.New, Name: p.NewName, OldLastSeen: oldLast, NewFirstSeen: newFirst}
		at(p.New).Replaces = &NodeReplacementLink{PublicKey: p.Old, Name: p.OldName, OldLastSeen: oldLast, NewFirstSeen: newFirst}
	}
	return idx, nil
}

// readReplacementObservers maps each observer key (lower case; ids arrive in
// any case, so aliases fold) to its latest upload (zero when unreadable).
func (s *Server) readReplacementObservers(ctx context.Context) (map[string]time.Time, error) {
	rows, err := s.db.conn.QueryContext(ctx, `SELECT LOWER(id), last_seen FROM observers`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]time.Time)
	for rows.Next() {
		var id string
		var last sql.NullString
		if err := rows.Scan(&id, &last); err != nil {
			return nil, err
		}
		t, _ := parseStoredTime(last.String)
		if prev, ok := out[id]; !ok || t.After(prev) {
			out[id] = t
		}
	}
	return out, rows.Err()
}

// nodeReplacementFor is the hint for pubkey to serve now, or nil: the
// cached index, with a linked key that the live blacklist or hidden
// prefixes hide dropped (the index is also keyed by them; this check costs
// two map lookups). An index error is logged and serves no hint.
// The name checked here is the one cached in the index: after a rename into
// a hidden prefix, the link stays until the store's hidden snapshot moves
// the key epoch (hiddenIdentityTTL, 30 s), or until nodeReplacementTTL
// without a store.
func (s *Server) nodeReplacementFor(pubkey string) *NodeReplacementHint {
	idx, err := s.nodeReplacementIndex()
	if err != nil {
		log.Printf("WARN nodeReplacementIndex: %v", err)
		return nil
	}
	h := idx[strings.ToLower(pubkey)]
	if h == nil {
		return nil
	}
	visible := func(l *NodeReplacementLink) *NodeReplacementLink {
		if l == nil || s.cfg.IsBlacklisted(l.PublicKey) || s.cfg.IsNameHidden(l.Name) {
			return nil
		}
		return l
	}
	out := &NodeReplacementHint{ReplacedBy: visible(h.ReplacedBy), Replaces: visible(h.Replaces)}
	if out.ReplacedBy == nil && out.Replaces == nil {
		return nil
	}
	return out
}
