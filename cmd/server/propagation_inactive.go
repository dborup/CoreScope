package main

import (
	"database/sql"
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

// An inactive key always vetoes a prefix collision. Only a recent relay
// with an advertised position can supply an endpoint (#1226).
const propInactiveMaxAgeDays = 60

type propInactiveSnapshot struct {
	readAt     time.Time
	nodes      []nodeInfo
	activeKeys map[string]struct{} // collision vetoes from the same SQLite snapshot
}

func propInactiveEligible(n *nodeInfo, now time.Time) bool {
	age := now.Sub(n.LastSeen)
	return n.HasGPS && canAppearInPath(n.Role) && age >= 0 && age <= propInactiveMaxAgeDays*24*time.Hour
}

// Only the six ingestion paths call this, before taking either store
// lock or opening a cursor. Requests use the existing resolver. The
// publication is atomic so neither lock has to wait on this read.
func (s *PacketStore) refreshPropInactive() {
	ix := s.prop
	if ix == nil || s.db == nil || s.db.conn == nil {
		return
	}
	ix.inactiveMu.Lock()
	defer ix.inactiveMu.Unlock()
	if prev := ix.inactive.Load(); prev != nil && time.Since(prev.readAt) < nodeCacheTTL {
		return
	}
	snapshot := &propInactiveSnapshot{readAt: time.Now(), activeKeys: make(map[string]struct{})}
	// The normal active roster may refresh earlier. Capture just its keys
	// alongside the retained rows so moving a key between tables cannot
	// erase a known collision in the gap between the two refreshes.
	rows, err := s.db.conn.Query(`SELECT public_key, 0, name, role, lat, lon, last_seen
		FROM inactive_nodes WHERE public_key IS NOT NULL
		UNION ALL SELECT public_key, 1, NULL, NULL, NULL, NULL, NULL
		FROM nodes WHERE public_key IS NOT NULL`)
	if err != nil {
		if strings.Contains(err.Error(), "no such table: inactive_nodes") {
			ix.inactive.Store(snapshot)
		} else {
			// An older snapshot can no longer establish uniqueness for
			// newly refreshed active rows. Skip attribution until retry.
			ix.inactive.Store(nil)
			s.logSchemaDegradationOnce("propagation: inactive node read failed: " + err.Error())
		}
		return
	}
	defer rows.Close()
	for rows.Next() {
		var n nodeInfo
		var active bool
		var name, role, seen sql.NullString
		var lat, lon sql.NullFloat64
		// Even a malformed coordinate must leave the key in the collision set.
		if err := rows.Scan(&n.PublicKey, &active, &name, &role, &lat, &lon, &seen); err == nil {
			if active {
				snapshot.activeKeys[strings.ToLower(n.PublicKey)] = struct{}{}
				continue
			}
			n.Name, n.Role, n.LastSeen = name.String, role.String, parseNodeTimestamp(seen.String)
			n.Lat, n.Lon = lat.Float64, lon.Float64
			n.HasGPS = lat.Valid && lon.Valid && isValidNodePosition(n.Lat, n.Lon)
		}
		if n.PublicKey != "" {
			snapshot.nodes = append(snapshot.nodes, n)
		}
	}
	if err := rows.Err(); err != nil {
		ix.inactive.Store(nil)
		s.logSchemaDegradationOnce("propagation: inactive node scan interrupted: " + err.Error())
		return
	}
	ix.inactive.Store(snapshot)
}

// Append only eligible endpoints. The active rows stay first, so the
// resolver's first-key-wins policy also handles keys in both tables.
func (p *propInactiveSnapshot) merge(active []nodeInfo, extra map[string]struct{}, now time.Time) ([]nodeInfo, time.Time) {
	var nextChange time.Time
	if p == nil {
		return active, nextChange
	}
	for pk := range p.activeKeys {
		extra[pk] = struct{}{}
	}
	if len(p.nodes) == 0 {
		return active, nextChange
	}
	nodes := make([]nodeInfo, len(active), len(active)+len(p.nodes))
	copy(nodes, active)
	for i := range p.nodes {
		n := &p.nodes[i]
		// A reactivated key may be absent from the older active cache.
		// Keep its collision veto, but never borrow the archived relay's position.
		if _, current := p.activeKeys[strings.ToLower(n.PublicKey)]; current {
			continue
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
	return nodes, nextChange
}
