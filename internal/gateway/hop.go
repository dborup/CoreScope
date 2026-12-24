package gateway

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// The repeaters in between, one hop from the start and now a chain
// of them: packets go DIRECT along their 2-byte
// hops, the first 2 bytes of each one's key, in order from the observer.
// The ingestor checks a route when an opt-in is applied and before each
// send, the server when it offers routes and takes an opt-in. Both use
// HopClear (HopsClear for a chain) and HopKnown, so the rule is one rule.

// HopHexLen is a hop's length in hex: 2 bytes (routeHashSize).
const HopHexLen = 2 * routeHashSize

// ValidHop reports whether h is a hop as the queue files and the API carry
// it: 4 lowercase hex.
func ValidHop(h string) bool {
	return isHex(h, HopHexLen) && h == strings.ToLower(h)
}

// SplitHops reads a route as the queue files, the database and the API
// carry it: its hops, each a ValidHop, run together in order
// from the observer, one to MaxRouteHops of them. A route of one hop is the
// hop itself. ok is false for anything else, "" included.
func SplitHops(s string) (hops []string, ok bool) {
	n := len(s) / HopHexLen
	if n < 1 || n > MaxRouteHops || len(s) != n*HopHexLen {
		return nil, false
	}
	hops = make([]string, n)
	for i := range hops {
		if hops[i] = s[i*HopHexLen : (i+1)*HopHexLen]; !ValidHop(hops[i]) {
			return nil, false
		}
	}
	return hops, true
}

// ReverseHops is the way back along a route (SplitHops): its hops in
// reverse order, as the target's own DIRECT answer carries them, through
// the repeater nearest to it first. "" for none, or for a route SplitHops
// cannot read.
func ReverseHops(route string) string {
	hops, ok := SplitHops(route)
	if !ok {
		return ""
	}
	var b strings.Builder
	for i := len(hops) - 1; i >= 0; i-- {
		b.WriteString(hops[i])
	}
	return b.String()
}

// HopsClear is HopClear for each hop of a route (SplitHops), and no hop
// twice: a repeater that has sent a packet on drops it when it comes again
// (Dispatcher: hasSeen), so a chain through it twice never arrives.
func HopsClear(route, target, observer string) bool {
	hops, ok := SplitHops(route)
	if !ok {
		return false
	}
	for i, h := range hops {
		if !HopClear(h, target, observer) {
			return false
		}
		for _, before := range hops[:i] {
			if h == before {
				return false
			}
		}
	}
	return true
}

// RowQuerier is what HopKnown reads with: *sql.DB, *sql.Tx or *sql.Conn.
type RowQuerier interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// HopClear reports whether hop may stand between observer and target (keys
// as hex, any case): it is neither one's prefix. A hop equal to the
// target's would make the target take the packet as its own hop; one equal
// to the observer's names the observer's own node.
func HopClear(hop, target, observer string) bool {
	if !ValidHop(hop) || len(target) < HopHexLen || len(observer) < HopHexLen {
		return false
	}
	return !strings.EqualFold(hop, target[:HopHexLen]) && !strings.EqualFold(hop, observer[:HopHexLen])
}

// sqlHopKnown counts the repeaters and rooms MeshView knows whose key starts
// with the hop, and whether one is a repeater with 2-byte paths confirmed
// (multibyte_sup 2) whose clock answer did not say its forwarding is off.
// One range read on the nodes' primary key; keys are lowercase hex (the
// ingestor writes them so).
const sqlHopKnown = `SELECT COUNT(*),
		COALESCE(MAX(CASE WHEN n.role = 'repeater' AND n.multibyte_sup = 2 AND COALESCE(t.forwarding_off, 0) = 0 THEN 1 ELSE 0 END), 0)
	FROM nodes n LEFT JOIN gateway_telemetry_nodes t ON t.pubkey = n.public_key
	WHERE n.public_key >= ? AND n.public_key < ? AND n.role IN ('repeater', 'room')`

// HopKnown reports whether exactly one repeater or room MeshView knows
// starts with hop, and that one is a repeater with 2-byte paths confirmed
// whose forwarding is not known to be off. Two alike would both send a
// packet on; one that cannot read 2-byte paths would drop it.
func HopKnown(ctx context.Context, q RowQuerier, hop string) (bool, error) {
	if !ValidHop(hop) {
		return false, nil
	}
	var n, usable int
	err := q.QueryRowContext(ctx, sqlHopKnown, hop, hop+"g").Scan(&n, &usable)
	return n == 1 && usable == 1, err
}

// SQLInactiveName is a node's name in inactive_nodes while its name in
// nodes (n) is empty, "" otherwise: the identity rule hides a node that
// came back without a name by the name it had before (the server's
// hiddenNamesSQL). Only for a database that has inactive_nodes
// (HasInactiveNodes).
const SQLInactiveName = `CASE WHEN COALESCE(n.name, '') = '' THEN
		COALESCE((SELECT i.name FROM inactive_nodes i WHERE i.public_key = n.public_key), '') ELSE '' END`

// SQLObserverNames is the names of the observers whose id is the key of
// the node n in any case, as a JSON array (IdentityNames reads it): the
// ingestor stores an id as its observer's topic spells it, and the
// identity rule reads every observer name of a key, as it does everywhere
// else (the server's hiddenNamesSQL). The NOCASE comparison is the
// collation of the ingestor's index on observers(id COLLATE NOCASE)
// (dbschema.ObserverIDNocaseIndex), so each read is one search of that
// index; lower(o.id) would match no index and scan observers once per node.
const SQLObserverNames = `(SELECT json_group_array(COALESCE(o.name, '')) FROM observers o
		WHERE o.id = n.public_key COLLATE NOCASE)`

// IdentityNames is the names the identity rule asks about a node by: its
// node name, its inactive name (SQLInactiveName) and its observer names
// (observers, SQLObserverNames' array). An empty name is left in: no
// hidden-name prefix matches it.
func IdentityNames(name, inactiveName, observers string) ([]string, error) {
	names := []string{name, inactiveName}
	if observers == "[]" {
		return names, nil
	}
	var more []string
	if err := json.Unmarshal([]byte(observers), &more); err != nil {
		return nil, fmt.Errorf("observer names: %w", err)
	}
	return append(names, more...), nil
}

// sqlHopIdentity reads the repeater HopKnown found alone under a prefix:
// its key, its node name, its observer names (SQLObserverNames) and its
// inactive name (SQLInactiveName; sqlHopIdentityNoInactive without
// inactive_nodes).
const (
	sqlHopIdentityHead = `SELECT n.public_key, COALESCE(n.name, ''), ` + SQLObserverNames + `, `
	sqlHopIdentityTail = `
	FROM nodes n WHERE n.public_key >= ? AND n.public_key < ? AND n.role IN ('repeater', 'room')`
	sqlHopIdentity           = sqlHopIdentityHead + SQLInactiveName + sqlHopIdentityTail
	sqlHopIdentityNoInactive = sqlHopIdentityHead + `''` + sqlHopIdentityTail
)

// IdentityHidden reports whether hidden (the identity rule; nil hides none)
// hides the node key, asked as RouteUsable asks for a hop: by its key and
// IdentityNames. A key with no node row is asked by its key alone.
// Background telemetry asks it for its target, at the opt-in and before
// each send.
func IdentityHidden(ctx context.Context, q RowQuerier, key string, hidden func(pubkey string, names ...string) bool) (bool, error) {
	if hidden == nil {
		return false, nil
	}
	inactive, err := HasInactiveNodes(ctx, q)
	if err != nil {
		return false, err
	}
	query := sqlHopIdentityHead + `''` + sqlNodeIdentityTail
	if inactive {
		query = sqlHopIdentityHead + SQLInactiveName + sqlNodeIdentityTail
	}
	var k, name, observers, inactiveName string
	switch err := q.QueryRowContext(ctx, query, key).Scan(&k, &name, &observers, &inactiveName); {
	case errors.Is(err, sql.ErrNoRows):
		return hidden(key), nil
	case err != nil:
		return false, err
	}
	names, err := IdentityNames(name, inactiveName, observers)
	if err != nil {
		return false, err
	}
	return hidden(k, names...), nil
}

// sqlNodeIdentityTail is sqlHopIdentityTail for one node by its key, any
// role.
const sqlNodeIdentityTail = `
	FROM nodes n WHERE n.public_key = ?`

// HasInactiveNodes reports whether the database has inactive_nodes. The
// ingestor makes it; a test schema may not have it.
func HasInactiveNodes(ctx context.Context, q RowQuerier) (bool, error) {
	var n int
	err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'inactive_nodes'`).Scan(&n)
	return n > 0, err
}

// RouteUsable reports whether route (SplitHops) may carry packets between
// observer and target on this instance: no more hops than maxHops; each
// passing the checks of M and none twice (HopsClear, HopKnown); and none
// that hidden (the identity rule; nil hides none) hides, asked for the one
// repeater HopKnown found under its prefix, by its key and IdentityNames.
// A hidden repeater is refused as an unknown one is, so the answer tells
// nothing of it. keys are the hops' repeaters in order, when
// ok. The ingestor checks a route with it before each send,
// the server the owner's own route when it is set: one rule.
func RouteUsable(ctx context.Context, q RowQuerier, route, target, observer string, maxHops int,
	hidden func(pubkey string, names ...string) bool) (keys []string, ok bool, err error) {
	hops, ok := SplitHops(route)
	if !ok || len(hops) > maxHops || !HopsClear(route, target, observer) {
		return nil, false, nil
	}
	keys = make([]string, len(hops))
	identity := sqlHopIdentity
	if len(hops) > 0 {
		inactive, err := HasInactiveNodes(ctx, q)
		if err != nil {
			return nil, false, err
		}
		if !inactive {
			identity = sqlHopIdentityNoInactive
		}
	}
	for i, h := range hops {
		if known, err := HopKnown(ctx, q, h); err != nil || !known {
			return nil, false, err
		}
		var name, observers, inactiveName string
		if err := q.QueryRowContext(ctx, identity, h, h+"g").Scan(&keys[i], &name, &observers, &inactiveName); err != nil {
			return nil, false, err
		}
		if hidden == nil {
			continue
		}
		names, err := IdentityNames(name, inactiveName, observers)
		if err != nil {
			return nil, false, err
		}
		if hidden(keys[i], names...) {
			return nil, false, nil
		}
	}
	return keys, true, nil
}
