package main

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"net/http"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/gateway"
	"golang.org/x/sync/singleflight"
)

// GET /api/gateway/hops/{pubkey} is what the picker of the
// owner's own route to a node needs, in one call (AGENTS.md: no call per
// step): the observers a route may start at and the repeaters each heard
// directly, the repeaters a route may go through, the evidence that two of
// them hear each other, and which of them hear the node. The page builds
// each step from it. The part that does not depend on the node is kept for
// gwHopsCacheTTL.

// gwHopsCacheTTL is how long the hops call keeps the part of its answer
// that is the same for every node.
const gwHopsCacheTTL = 10 * time.Second

// gwHopsBuildTimeout bounds one build of the base. The build runs on a
// context of its own, not on the request of the caller that started it.
const gwHopsBuildTimeout = 30 * time.Second

// GatewayHopsResponse is GET /api/gateway/hops/{pubkey}.
type GatewayHopsResponse struct {
	Target string `json:"target"`
	// MaxHops is gateway.maxHops: the most repeaters a route may go
	// through. At 0 the lists of repeaters and links are empty.
	MaxHops int `json:"maxHops"`
	// NeedsEvidence is gateway.ownRouteNeedsEvidence: an own route is then
	// taken only when each of its links has evidence here.
	NeedsEvidence bool                 `json:"needsEvidence"`
	Observers     []GatewayHopObserver `json:"observers"`
	Repeaters     []GatewayHopRepeater `json:"repeaters"`
	Links         []GatewayHopLink     `json:"links"`
}

// GatewayHopObserver is an observer that offers downlink now, as the
// routes call has them, and the first link of a route through it.
type GatewayHopObserver struct {
	Observer     string `json:"observer"` // its id as the observer list spells it
	ObserverName string `json:"observerName"`
	IATA         string `json:"iata,omitempty"`
	LeftMs       int64  `json:"leftMs"`
	CLI          bool   `json:"cli"`
	// SiteAdmin: offered only as a site admin (as GatewayObserver's); left
	// out otherwise.
	SiteAdmin bool `json:"siteAdmin,omitempty"`
	// HeardTarget: it heard the target directly (Heard By), Snr the mean
	// SNR of those receptions (nil when none was measured).
	HeardTarget bool     `json:"heardTarget"`
	Snr         *float64 `json:"snr"`
	// Hears is the repeaters of Repeaters it heard directly, the strongest
	// first.
	Hears []GatewayHopHeard `json:"hears"`
}

// GatewayHopHeard is a repeater an observer heard directly, with the mean
// SNR of those receptions (nil when none was measured).
type GatewayHopHeard struct {
	Prefix string   `json:"prefix"`
	Snr    *float64 `json:"snr"`
}

// GatewayHopRepeater is a repeater an own route may go through: the one
// repeater or room MeshView knows under its prefix, a repeater with 2-byte
// paths confirmed and forwarding not known to be off (gateway.HopKnown),
// that the identity rule does not hide, and not under the target's prefix.
// It is never the observer's own prefix either: the page leaves that one out
// for the observer chosen (gateway.HopClear).
type GatewayHopRepeater struct {
	Prefix string   `json:"prefix"`
	Pubkey string   `json:"pubkey"`
	Name   string   `json:"name"`
	Lat    *float64 `json:"lat"`
	Lon    *float64 `json:"lon"`
	// HearsTarget is its evidence of hearing the target, as the routes call
	// takes it (targetEvidence); nil when there is none.
	HearsTarget *GatewayHopEvidence `json:"hearsTarget"`
}

// GatewayHopEvidence is evidence that two nodes hear each other.
type GatewayHopEvidence struct {
	Evidence   string   `json:"evidence"` // gwEvidenceList or gwEvidenceGraph
	Snr        *float64 `json:"snr"`
	EvidenceAt *int64   `json:"evidenceAt"` // Unix seconds; nil when not known
}

// GatewayHopLink is evidence that the repeaters with prefixes A and B (A
// before B) hear each other: the strongest of an edge of the neighbour
// graph that is not ambiguous and a neighbour list (hopStronger).
type GatewayHopLink struct {
	A string `json:"a"`
	B string `json:"b"`
	GatewayHopEvidence
}

// gwHopsBase is the part of the hops call's answer that is the same for
// every node, as it was at at.
type gwHopsBase struct {
	at        time.Time
	maxHops   int
	observers []GatewayHopObserver // without HeardTarget and Snr
	repeaters []GatewayHopRepeater // without HearsTarget, by prefix
	links     []GatewayHopLink     // by A, then B
}

// gwHopsCache keeps one gwHopsBase. mu guards base and is never held
// while a base is built. build runs one build at a time: requests that
// come during it wait for that build, each only as long as its own
// context lets it.
type gwHopsCache struct {
	mu    sync.Mutex
	base  *gwHopsBase
	build singleflight.Group
	// buildFn builds the base; nil is Server.buildGatewayHopsBase. Tests
	// put a slow one in.
	buildFn func(ctx context.Context, now time.Time) (*gwHopsBase, error)
}

// fresh is the kept base when it is younger than gwHopsCacheTTL and was
// built for maxHops, else nil.
func (c *gwHopsCache) fresh(maxHops int, now time.Time) *gwHopsBase {
	c.mu.Lock()
	defer c.mu.Unlock()
	if b := c.base; b != nil && b.maxHops == maxHops && now.Sub(b.at) < gwHopsCacheTTL {
		return b
	}
	return nil
}

// handleGatewayHops serves GET /api/gateway/hops/{pubkey} to a verified
// owner of the node. It names observers, as the routes call does, so it is
// closed to an account gateway.allowCompanions leaves out (404, contract
// §9). Every /api/ answer is sent no-store (noStoreAPIMiddleware).
func (s *Server) handleGatewayHops(w http.ResponseWriter, r *http.Request) {
	g := s.gatewaySvc()
	if !g.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	s.gatewayHopsFor(w, r, g, sess, mux.Vars(r)["pubkey"], "")
}

// consoleHopsPrefix is the hops call's path on the console listener, the
// node's key after it.
const consoleHopsPrefix = "/api/gateway/hops/"

// handleConsoleGatewayHops serves the same call on the admin console's
// listener, to a signed-in console, for its own picker.
// consoleAPI sends it no-store.
func (s *Server) handleConsoleGatewayHops(w http.ResponseWriter, r *http.Request) {
	g := s.gatewaySvc()
	if !g.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	sess, ok := s.requireConsoleSession(w, r)
	if !ok {
		return
	}
	s.gatewayHopsFor(w, r, g, sess, strings.TrimPrefix(r.URL.Path, consoleHopsPrefix), gateway.ViaConsole)
}

// gatewayHopsFor answers the hops call for key on either listener.
func (s *Server) gatewayHopsFor(w http.ResponseWriter, r *http.Request, g *gatewayService, sess accountSession, key, via string) {
	aid := sess.claims.AccountID
	if s.gatewayClosed(w, r, g, aid) {
		return
	}
	target := strings.ToLower(gateway.NormalizeKey(key))
	if target == "" {
		writeError(w, http.StatusBadRequest, "the node must be a 64-character public key")
		return
	}
	ctx := r.Context()
	owns, err := s.accountsSvc().ownsNode(ctx, aid, target, true)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not check the node link")
		return
	}
	if !owns && !g.siteAdmin(aid, via) {
		writeGatewayRefusal(w, http.StatusForbidden, gwReasonNotOwner, "only a verified owner of the node sees its hops")
		return
	}
	scouts, err := s.gatewayScoutsFor(ctx, g, aid, via)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read your links")
		return
	}
	resp, err := s.gatewayHops(ctx, g, target, scouts, g.now())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not work out the hops")
		return
	}
	writeJSON(w, resp)
}

// gatewayHops is the hops call's answer for target (64 lowercase hex): the
// kept base, copied, with the target's part added. Cost on top of the
// base: the target's evidence (targetEvidence, as the routes call reads
// it) and its Heard By, one pass over the base's lists. The base is shared
// by every account; the observers are filtered after it, to the account's
// scouts (its own, or every one for a site admin).
func (s *Server) gatewayHops(ctx context.Context, g *gatewayService, target string, scouts gatewayScouts, now time.Time) (GatewayHopsResponse, error) {
	resp := GatewayHopsResponse{Target: target, MaxHops: g.limits.MaxHops, NeedsEvidence: g.cfg.OwnRouteEvidence(),
		Observers: []GatewayHopObserver{}, Repeaters: []GatewayHopRepeater{}, Links: []GatewayHopLink{}}
	base, err := s.gatewayHopsBase(ctx, g, now)
	if err != nil {
		return resp, err
	}
	heard := map[string]*float64{}
	if s.store != nil {
		for _, d := range s.store.DirectObservers(target) {
			heard[strings.ToUpper(d.ObserverID)] = d.AvgSnr
		}
	}
	own := target[:gateway.HopHexLen]
	for _, o := range base.observers {
		if !scouts.has(o.Observer) {
			continue
		}
		o.Snr, o.HeardTarget = heard[strings.ToUpper(o.Observer)]
		o.SiteAdmin = scouts.onlyAsAdmin(o.Observer)
		hears := make([]GatewayHopHeard, 0, len(o.Hears))
		for _, h := range o.Hears {
			if h.Prefix != own {
				hears = append(hears, h)
			}
		}
		o.Hears = hears
		resp.Observers = append(resp.Observers, o)
	}
	if len(base.repeaters) == 0 {
		return resp, nil
	}
	ev, err := s.targetEvidence(ctx, target)
	if err != nil {
		return resp, err
	}
	for _, h := range base.repeaters {
		if h.Prefix == own {
			continue
		}
		if e, ok := ev[h.Pubkey]; ok {
			h.HearsTarget = &GatewayHopEvidence{Evidence: e.Evidence, Snr: e.Snr, EvidenceAt: e.EvidenceAt}
		}
		resp.Repeaters = append(resp.Repeaters, h)
	}
	for _, l := range base.links {
		if l.A != own && l.B != own {
			resp.Links = append(resp.Links, l)
		}
	}
	return resp, nil
}

// gatewayHopsBase is the kept base, built again when it is older than
// gwHopsCacheTTL or gateway.maxHops changed. One build runs at a time;
// a caller that comes during it waits for it until its own context ends.
// The build is shared by every caller waiting on it, so it runs on a
// context no request can cancel, bounded by gwHopsBuildTimeout: a client
// that leaves fails neither the build nor the callers after it.
func (s *Server) gatewayHopsBase(ctx context.Context, g *gatewayService, now time.Time) (*gwHopsBase, error) {
	maxHops := g.limits.MaxHops
	if b := g.hops.fresh(maxHops, now); b != nil {
		return b, nil
	}
	build := g.hops.buildFn
	if build == nil {
		build = func(ctx context.Context, now time.Time) (*gwHopsBase, error) {
			return s.buildGatewayHopsBase(ctx, g, now)
		}
	}
	shared := context.WithoutCancel(ctx)
	ch := g.hops.build.DoChan(strconv.Itoa(maxHops), func() (_ interface{}, err error) {
		// singleflight re-panics a panicking build on its own goroutine,
		// out of net/http's reach: recover it into an error (a 500).
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[gateway] the hops build panicked: %v\n%s", r, debug.Stack())
				err = fmt.Errorf("the hops build panicked: %v", r)
			}
		}()
		if b := g.hops.fresh(maxHops, now); b != nil {
			return b, nil // a build that ended after the check above kept it
		}
		bctx, cancel := context.WithTimeout(shared, gwHopsBuildTimeout)
		defer cancel()
		b, err := build(bctx, now)
		if err != nil {
			return nil, err
		}
		g.hops.mu.Lock()
		g.hops.base = b
		g.hops.mu.Unlock()
		return b, nil
	})
	select {
	case r := <-ch:
		if r.Err != nil {
			return nil, r.Err
		}
		return r.Val.(*gwHopsBase), nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// buildGatewayHopsBase reads the base. Cost: one read of the repeaters a
// route may go through (sqlHopRepeaters, a range read per repeater on the
// nodes' primary key), the graph's edges of each of them (memory), the
// neighbour lists (one read of a table bounded by the repeaters collected,
// at most 11 rows each), and each usable observer's own observations once
// (DirectlyHeard).
func (s *Server) buildGatewayHopsBase(ctx context.Context, g *gatewayService, now time.Time) (*gwHopsBase, error) {
	b := &gwHopsBase{at: now, maxHops: g.limits.MaxHops, observers: []GatewayHopObserver{},
		repeaters: []GatewayHopRepeater{}, links: []GatewayHopLink{}}
	list, err := s.db.GatewayObservers(ctx, now.Add(-g.limits.ObserverFresh).Unix())
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, o := range list {
		if g.usable(o, now) {
			b.observers = append(b.observers, GatewayHopObserver{Observer: o.ID, ObserverName: o.Name, IATA: o.IATA,
				LeftMs: o.LeftMs, CLI: o.CLI, Hears: []GatewayHopHeard{}})
			ids = append(ids, o.ID)
		}
	}
	// The checks of M read nodes.multibyte_sup and the telemetry rows. At
	// gateway.maxHops 0 the instance sends direct only.
	if b.maxHops < 1 || !s.db.hasMultibyteSupCols() || !s.db.hasGatewayTelemetry() {
		return b, nil
	}
	if b.repeaters, err = s.db.hopRepeaters(ctx, s.cfg); err != nil {
		return nil, err
	}
	keys := make(map[string]bool, len(b.repeaters))
	prefixOf := make(map[string]string, len(b.repeaters))
	for _, h := range b.repeaters {
		keys[h.Pubkey], prefixOf[h.Pubkey] = true, h.Prefix
	}
	if b.links, err = s.hopLinks(ctx, keys, prefixOf); err != nil {
		return nil, err
	}
	if s.store != nil && len(ids) > 0 {
		heard := s.store.DirectlyHeard(ids, keys)
		for i := range b.observers {
			o := &b.observers[i]
			for pk, snr := range heard[o.Observer] {
				// Never the observer's own prefix (gateway.HopClear).
				if !strings.HasPrefix(strings.ToLower(o.Observer), prefixOf[pk]) {
					o.Hears = append(o.Hears, GatewayHopHeard{Prefix: prefixOf[pk], Snr: snr})
				}
			}
			sort.Slice(o.Hears, func(i, j int) bool {
				if c := cmpSnr(o.Hears[i].Snr, o.Hears[j].Snr); c != 0 {
					return c > 0
				}
				return o.Hears[i].Prefix < o.Hears[j].Prefix
			})
		}
	}
	return b, nil
}

// sqlHopRepeaters reads the repeaters gateway.HopKnown passes, all at once:
// each repeater with 2-byte paths confirmed whose forwarding is not known
// to be off, alone among the repeaters and rooms under its prefix (?1, its
// length in hex), with its name, position and, for the identity rule, its
// observer names (gateway.SQLObserverNames: one index search each) and its
// inactive name (gateway.SQLInactiveName; sqlHopRepeatersNoInactive without
// inactive_nodes).
const (
	sqlHopRepeatersHead       = `SELECT n.public_key, COALESCE(n.name, ''), n.lat, n.lon, ` + gateway.SQLObserverNames + `, `
	sqlHopRepeaters           = sqlHopRepeatersHead + gateway.SQLInactiveName + sqlHopRepeatersTail
	sqlHopRepeatersNoInactive = sqlHopRepeatersHead + `''` + sqlHopRepeatersTail
	sqlHopRepeatersTail       = `
	FROM nodes n LEFT JOIN gateway_telemetry_nodes t ON t.pubkey = n.public_key
	WHERE n.role = 'repeater' AND n.multibyte_sup = 2 AND COALESCE(t.forwarding_off, 0) = 0
		AND (SELECT COUNT(*) FROM nodes p WHERE p.public_key >= substr(n.public_key, 1, ?1)
			AND p.public_key < substr(n.public_key, 1, ?1) || 'g' AND p.role IN ('repeater', 'room')) = 1
	ORDER BY n.public_key`
)

// hopRepeaters is sqlHopRepeaters' repeaters that the identity rule does
// not hide, by prefix.
func (db *DB) hopRepeaters(ctx context.Context, cfg *Config) ([]GatewayHopRepeater, error) {
	query := sqlHopRepeaters
	if inactive, err := gateway.HasInactiveNodes(ctx, db.conn); err != nil {
		return nil, err
	} else if !inactive {
		query = sqlHopRepeatersNoInactive
	}
	rows, err := db.conn.QueryContext(ctx, query, gateway.HopHexLen)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []GatewayHopRepeater{}
	for rows.Next() {
		var pk, name, observers, inactiveName string
		var lat, lon sql.NullFloat64
		if err := rows.Scan(&pk, &name, &lat, &lon, &observers, &inactiveName); err != nil {
			return nil, err
		}
		names, err := gateway.IdentityNames(name, inactiveName, observers)
		if err != nil {
			return nil, err
		}
		pk = strings.ToLower(pk)
		if len(pk) != 64 || identityHidden(cfg, pk, names...) {
			continue
		}
		h := GatewayHopRepeater{Prefix: pk[:gateway.HopHexLen], Pubkey: pk, Name: name}
		if lat.Valid && lon.Valid {
			la, lo := lat.Float64, lon.Float64
			h.Lat, h.Lon = &la, &lo
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// sqlHopLists reads every neighbour list entry with when its list came.
// The table holds at most 11 entries per repeater collected.
const sqlHopLists = `SELECT g.pubkey, g.prefix, g.heard_secs, g.snr, t.neighbours_answer_at
	FROM gateway_telemetry_neighbours g LEFT JOIN gateway_telemetry_nodes t ON t.pubkey = g.pubkey`

// hopLinks is the evidence between two repeaters of keys, as heardEachOther
// takes it: an edge of the neighbour graph that is not ambiguous, or a
// neighbour list entry, the strongest for each pair (hopStronger).
func (s *Server) hopLinks(ctx context.Context, keys map[string]bool, prefixOf map[string]string) ([]GatewayHopLink, error) {
	best := map[[2]string]GatewayRouteHop{}
	add := func(a, b string, h GatewayRouteHop) {
		if a == b || !keys[a] || !keys[b] {
			return
		}
		if b < a {
			a, b = b, a
		}
		pair := [2]string{a, b}
		if old, ok := best[pair]; !ok || hopStronger(h, old) {
			best[pair] = h
		}
	}
	if graph := s.getNeighborGraph(); graph != nil {
		graph.mu.RLock()
		for pk := range keys {
			for _, e := range graph.byNode[pk] {
				if e.Ambiguous || e.NodeA == "" || e.NodeB == "" {
					continue
				}
				h := GatewayRouteHop{Evidence: gwEvidenceGraph}
				if e.SNRCount > 0 {
					v := e.AvgSNR()
					h.Snr = &v
				}
				if !e.LastSeen.IsZero() {
					at := e.LastSeen.Unix()
					h.EvidenceAt = &at
				}
				add(strings.ToLower(e.NodeA), strings.ToLower(e.NodeB), h)
			}
		}
		graph.mu.RUnlock()
	}
	// A list names its entries by their first NeighbourPrefixLen bytes; a
	// repeater here is the only one under its 2-byte prefix, so under its
	// longer one too.
	byListPrefix := make(map[string]string, len(keys))
	for pk := range keys {
		byListPrefix[pk[:2*gateway.NeighbourPrefixLen]] = pk
	}
	rows, err := s.db.conn.QueryContext(ctx, sqlHopLists)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pk, prefix string
		var heardSecs int64
		var snr float64
		var at sql.NullInt64
		if err := rows.Scan(&pk, &prefix, &heardSecs, &snr, &at); err != nil {
			return nil, err
		}
		h := GatewayRouteHop{Evidence: gwEvidenceList, Snr: &snr}
		if at.Valid {
			v := at.Int64 - heardSecs
			h.EvidenceAt = &v
		}
		add(strings.ToLower(pk), byListPrefix[strings.ToLower(prefix)], h)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]GatewayHopLink, 0, len(best))
	for pair, h := range best {
		out = append(out, GatewayHopLink{A: prefixOf[pair[0]], B: prefixOf[pair[1]],
			GatewayHopEvidence: GatewayHopEvidence{Evidence: h.Evidence, Snr: h.Snr, EvidenceAt: h.EvidenceAt}})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].A != out[j].A {
			return out[i].A < out[j].A
		}
		return out[i].B < out[j].B
	})
	return out, nil
}
