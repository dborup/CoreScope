package main

import (
	"database/sql"
	"log"
	"maps"
	"strings"
	"time"
)

// Include key-only entries for active rows with unreadable metadata.
// The ordinary node cache and non-propagation consumers never see them.
func (pm *prefixMap) propNodes(nodes []nodeInfo) []nodeInfo {
	if pm != nil && pm.propRoster != nil {
		return pm.propRoster
	}
	return nodes
}

// unreadRows is the node snapshot's rows whose metadata failed to scan,
// with what could still be read of them (the prefix API, #1808).
func (pm *prefixMap) unreadRows() []unreadNode {
	if pm == nil {
		return nil
	}
	return pm.unread
}

// In the propagation index an inactive key always vetoes a prefix
// collision. Only a recent relay with an advertised position can supply an
// endpoint (#1226).
const propInactiveMaxAgeDays = 60

// propYieldAge is how long an archived relay keeps its veto in the
// resolver of recent traffic (#1811): a repeater can go on relaying for a
// while after its last advert was heard.
const propYieldAge = 30 * 24 * time.Hour

// propYieldAdvertGap is the longest a relay can be silent and still relay:
// the firmware's longest flood advert interval (flood.advert.interval, at
// most 168 h).
const propYieldAdvertGap = 7 * 24 * time.Hour

// propYieldCutoff is the last-seen time before which an archived relay
// yields its prefix (#1811): propYieldAge ago, or propYieldAdvertGap before
// the oldest packet the caller counts when that is older, so no packet is
// credited to a repeater that shared the prefix with one still relaying at
// the time.
// Whole days, rounded down: the resolver is rebuilt once a day for it.
func propYieldCutoff(now, oldest time.Time) time.Time {
	c := now.Add(-propYieldAge)
	if o := oldest.Add(-propYieldAdvertGap); !oldest.IsZero() && o.Before(c) {
		c = o
	}
	return c.UTC().Truncate(24 * time.Hour)
}

// propYields reports whether the archived node n gives way to another key
// with its prefix: it cannot appear in a path, or it was last seen before
// cutoff. An unknown role or last-seen time does not yield.
func propYields(n *nodeInfo, cutoff time.Time) bool {
	if n.Role != "" && !canAppearInPath(n.Role) {
		return true
	}
	return !n.LastSeen.IsZero() && n.LastSeen.Before(cutoff)
}

type propInactiveSnapshot struct {
	readAt     time.Time
	nodes      []nodeInfo
	activeKeys map[string]struct{} // original collision vetoes plus any newer active keys
	// unread: the archived rows whose metadata failed to scan, with what
	// could still be read of them (readUnreadNode). Only the prefix API
	// reads it (#1808); nodes keeps their key alone, as the propagation
	// code has always seen them.
	unread []unreadNode
	// active, activeUnread: the nodes rows of the same read (readable, and
	// with metadata that failed to scan). Only the prefix API reads them
	// (#1808): a key that moved to the archive after the read moved as its
	// row was then.
	active       []nodeInfo
	activeUnread []unreadNode
}

// unreadNode is a nodes or inactive_nodes row whose metadata failed to
// scan (a coordinate stored as text, for example), with the name, role
// and last-seen time that can still be read as stored. RoleOK false: the
// role cannot be read either (not text or NULL, or the row not at all).
// NameOK false: nor can the name, so whether it is hidden is not known.
type unreadNode struct {
	PublicKey, Name, Role string
	RoleOK, NameOK        bool
	LastSeen              time.Time
}

// readUnreadNode reads rows' current row again after a typed scan failed,
// each of its ncols columns as stored (a scan into any never fails on a
// value), and takes the name, role and last-seen columns (seen < 0: none)
// from it. pk is the key the failed scan read.
func readUnreadNode(rows *sql.Rows, ncols int, pk string, name, role, seen int) unreadNode {
	u := unreadNode{PublicKey: pk}
	vals, ok := scanStored(rows, ncols)
	if !ok {
		return u
	}
	u.Name, u.NameOK = storedText(vals[name])
	u.Role, u.RoleOK = storedText(vals[role])
	if seen >= 0 {
		if t, ok := storedText(vals[seen]); ok {
			u.LastSeen = parseNodeTimestamp(t)
		}
	}
	return u
}

// scanStored is the current row, each column as the driver gives it.
func scanStored(rows *sql.Rows, ncols int) ([]any, bool) {
	vals := make([]any, ncols)
	ptrs := make([]any, ncols)
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	return vals, rows.Scan(ptrs...) == nil
}

// storedText is a stored text value; NULL reads as "". Any other value
// (a number in a column without a type) cannot be read as text.
func storedText(v any) (string, bool) {
	switch x := v.(type) {
	case nil:
		return "", true
	case string:
		return x, true
	case []byte:
		return string(x), true
	}
	return "", false
}

func propInactiveEligible(n *nodeInfo, now time.Time) bool {
	age := now.Sub(n.LastSeen)
	return n.HasGPS && canAppearInPath(n.Role) && age >= 0 && age <= propInactiveMaxAgeDays*24*time.Hour
}

// Only the six ingestion paths call this, before taking either store
// lock or opening a cursor. Requests use the existing resolver, apart from
// tryRefreshPropInactive. The publication is atomic so neither lock has
// to wait on this read.
func (s *PacketStore) refreshPropInactive() {
	ix := s.prop
	if ix == nil || s.db == nil || s.db.conn == nil {
		return
	}
	ix.inactiveMu.Lock()
	defer ix.inactiveMu.Unlock()
	s.refreshPropInactiveLocked()
}

// tryRefreshPropInactive is refreshPropInactive for a request (the prefix
// API while there is no usable snapshot): it never waits for a refresh
// already running, and holds no store lock or cursor.
func (s *PacketStore) tryRefreshPropInactive() {
	ix := s.prop
	if ix == nil || s.db == nil || s.db.conn == nil || !ix.inactiveMu.TryLock() {
		return
	}
	defer ix.inactiveMu.Unlock()
	s.refreshPropInactiveLocked()
}

// refreshPropInactiveLocked runs under ix.inactiveMu.
func (s *PacketStore) refreshPropInactiveLocked() {
	ix := s.prop
	now := time.Now()
	prev := ix.inactive.Load()
	if now.Before(ix.inactiveRetryAt) || (prev != nil && now.Sub(prev.readAt) < nodeCacheTTL) {
		return
	}
	snapshot, err := s.readPropInactive()
	if err == nil {
		ix.inactiveTableSeen = true
	} else if !ix.inactiveTableSeen && strings.Contains(err.Error(), "no such table: inactive_nodes") {
		// Legacy schemas are active-only. A table disappearing after a
		// successful read is a failure, never a new, empty archive.
		snapshot, err = &propInactiveSnapshot{readAt: now}, nil
	}
	if err == nil {
		ix.inactive.Store(snapshot)
		ix.inactiveRetryAt = time.Time{}
		ix.inactiveBackoff = 0
		return
	}
	// Never renew readAt on failure. Keys active in the last complete
	// read still veto collisions after moving to the archive. A new key
	// cannot normally be archived until nodeDays have elapsed.
	// This age bound assumes the server and ingestor share retention.nodeDays
	// (the usual shared config). The active-key veto scan also remembers keys
	// seen during failed retries, but a shorter ingestor retention could move
	// an unseen key straight into the archive between retries.
	if s.propInactiveUsable(prev) && ix.inactiveTableSeen {
		ix.inactive.Store(s.propVetoReactivated(prev))
	} else {
		ix.inactive.Store(nil)
	}
	ix.inactiveBackoff = max(time.Second, 2*ix.inactiveBackoff)
	if ix.inactiveBackoff > nodeCacheTTL {
		ix.inactiveBackoff = nodeCacheTTL
	}
	ix.inactiveRetryAt = time.Now().Add(ix.inactiveBackoff)
	log.Printf("[propagation] inactive refresh failed: %v (retry in %v, using prior snapshot=%t)", err, ix.inactiveBackoff, ix.inactive.Load() != nil)
}

// Check at use too: a retry delay or a long load can cross the cutoff.
func (s *PacketStore) propInactiveUsable(p *propInactiveSnapshot) bool {
	if p == nil {
		return false
	}
	cfg := s.config
	if cfg == nil {
		cfg = &Config{}
	}
	return int(time.Since(p.readAt)/(24*time.Hour)) < cfg.NodeDaysOrDefault()
}

// On a failed refresh only, check for returns newer than both snapshots.
// Only add vetoes. A failed key scan cannot replace a complete snapshot.
func (s *PacketStore) propVetoReactivated(prev *propInactiveSnapshot) *propInactiveSnapshot {
	rows, err := s.db.conn.Query(`SELECT public_key FROM nodes WHERE public_key IS NOT NULL`)
	if err != nil {
		return prev
	}
	defer rows.Close()
	next := prev
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			return prev
		}
		pk = strings.ToLower(pk)
		if _, known := next.activeKeys[pk]; known {
			continue
		}
		if next == prev {
			updated := *prev
			updated.activeKeys = maps.Clone(prev.activeKeys)
			next = &updated
		}
		next.activeKeys[pk] = struct{}{}
	}
	if rows.Err() != nil {
		return prev
	}
	return next
}

func (s *PacketStore) readPropInactive() (*propInactiveSnapshot, error) {
	snapshot := &propInactiveSnapshot{readAt: time.Now(), activeKeys: make(map[string]struct{})}
	// The normal active roster may refresh earlier. Capture its keys
	// alongside the retained rows so moving a key between tables cannot
	// erase a known collision in the gap between the two refreshes. The
	// propagation code reads only the keys (activeKeys); the prefix API
	// also the rows (active, activeUnread).
	rows, err := s.db.conn.Query(`SELECT public_key, 0, name, role, lat, lon, last_seen
		FROM inactive_nodes WHERE public_key IS NOT NULL
		UNION ALL SELECT public_key, 1, name, role, lat, lon, last_seen
		FROM nodes WHERE public_key IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var n nodeInfo
		var active bool
		var name, role, seen sql.NullString
		var lat, lon sql.NullFloat64
		// Even a malformed coordinate must leave the key in the collision set.
		if err := rows.Scan(&n.PublicKey, &active, &name, &role, &lat, &lon, &seen); err == nil {
			n.Name, n.Role, n.LastSeen = name.String, role.String, parseNodeTimestamp(seen.String)
			n.Lat, n.Lon = lat.Float64, lon.Float64
			n.HasGPS = lat.Valid && lon.Valid && isValidNodePosition(n.Lat, n.Lon)
			if active {
				snapshot.activeKeys[strings.ToLower(n.PublicKey)] = struct{}{}
				snapshot.active = append(snapshot.active, n)
				continue
			}
		} else if n.PublicKey != "" {
			// What else can be read of the row, for the prefix API (#1808).
			// An active key still vetoes; an archived one is in nodes with
			// its key alone, as before.
			u := readUnreadNode(rows, 7, n.PublicKey, 2, 3, 6)
			if active {
				snapshot.activeKeys[strings.ToLower(n.PublicKey)] = struct{}{}
				snapshot.activeUnread = append(snapshot.activeUnread, u)
				continue
			}
			snapshot.unread = append(snapshot.unread, u)
		}
		if n.PublicKey != "" {
			snapshot.nodes = append(snapshot.nodes, n)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return snapshot, nil
}

// Append only eligible endpoints. The active rows stay first, so the
// resolver's first-key-wins policy also handles keys in both tables.
// With a cutoff, yield is the archived keys (lower-case) that give way to
// any other key with their prefix (propYields, #1811). A key already in
// extra (hidden or blacklisted) never does, nor one in active: a node that
// came back keeps its archived row, and p can be older than active. A zero
// cutoff: none.
func (p *propInactiveSnapshot) merge(active []nodeInfo, extra map[string]struct{}, now, cutoff time.Time) (_ []nodeInfo, yield map[string]struct{}, nextChange time.Time) {
	var yields func(n *nodeInfo) bool
	if !cutoff.IsZero() {
		yields = func(n *nodeInfo) bool { return propYields(n, cutoff) }
	}
	return p.mergeBy(active, extra, now, yields)
}

// mergeBy is merge where yields says which archived node gives way (nil:
// none); #1817's pass gives way by the last-seen time alone.
func (p *propInactiveSnapshot) mergeBy(active []nodeInfo, extra map[string]struct{}, now time.Time, yields func(n *nodeInfo) bool) (_ []nodeInfo, yield map[string]struct{}, nextChange time.Time) {
	if p == nil {
		return active, nil, nextChange
	}
	for pk := range p.activeKeys {
		extra[pk] = struct{}{}
	}
	if len(p.nodes) == 0 {
		return active, nil, nextChange
	}
	var listed map[string]struct{} // active's keys
	if yields != nil {
		yield = make(map[string]struct{}, len(p.nodes))
		listed = make(map[string]struct{}, len(active))
		for i := range active {
			listed[strings.ToLower(active[i].PublicKey)] = struct{}{}
		}
	}
	nodes := make([]nodeInfo, len(active), len(active)+len(p.nodes))
	copy(nodes, active)
	for i := range p.nodes {
		n := &p.nodes[i]
		// A reactivated key may be absent from the older active cache.
		// Keep its collision veto, but never borrow the archived relay's position.
		lk := strings.ToLower(n.PublicKey)
		if _, current := p.activeKeys[lk]; current {
			continue
		}
		if yield != nil && yields(n) {
			_, withheld := extra[lk]
			_, back := listed[lk]
			if !withheld && !back {
				yield[lk] = struct{}{}
			}
		}
		var change time.Time
		if propInactiveEligible(n, now) {
			nodes = append(nodes, *n)
			// The upper bound is inclusive.
			change = n.LastSeen.Add(propInactiveMaxAgeDays*24*time.Hour + time.Nanosecond)
		} else {
			extra[n.PublicKey] = struct{}{}
			if n.HasGPS && n.LastSeen.After(now) && canAppearInPath(n.Role) {
				change = n.LastSeen
			}
		}
		if !change.IsZero() && (nextChange.IsZero() || change.Before(nextChange)) {
			nextChange = change
		}
	}
	return nodes, yield, nextChange
}
