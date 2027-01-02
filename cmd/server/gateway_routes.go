package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/gateway"
)

// Routes to a repeater: the ways MeshView can reach it now,
// for its owner to pick one on the node page, for background
// telemetry and later the console. A route is a Scout that offers
// downlink now and either heard the repeater's own transmission (Heard By,
// direct), or heard that of a repeater M which has evidence of hearing the
// target and passes the checks of M (gateway.HopKnown, gateway.HopClear:
// any repeater, its owner is not asked).
//
// Evidence that M and the target hear each other; one piece is enough:
//   - a telemetry neighbour list: the target's own naming M, or M's naming
//     the target (measured by a repeater, with its SNR and when);
//   - the neighbour graph: an edge between the two that is not ambiguous.
//
// Cost, for one signed-in owner's request (the page makes one call, not one
// per repeater): the usable observers (one read), the target's Heard By and
// graph edges, three indexed reads for the neighbour lists (the target's
// row, its list, the lists naming it), then for at most gwRouteMaxHops
// candidates one read of their nodes rows by key, one indexed range read
// each (HopKnown) and each one's Heard By: O(its transmissions) under the
// store's read lock, as a node's health is. The node cache is not used: a
// node added or changed a moment ago counts at once.

const (
	gwReasonHopInvalid = "hop_invalid"
	gwEvidenceList     = "neighbour_list"
	gwEvidenceGraph    = "neighbour_graph"
	gwRouteMaxHops     = 24 // candidates for M checked per call
	gwRouteMax         = 40 // routes answered
	// gwRoutesForTelemetry is the routes call's for= of the node page's
	// background telemetry picker: the account's own routes and other
	// owners' Scouts, each with its access. Without it the call is as Ping,
	// Guest status and the console read it.
	gwRoutesForTelemetry = "telemetry"
)

// GatewayRoutesResponse is GET /api/gateway/routes/{pubkey}.
type GatewayRoutesResponse struct {
	Target string         `json:"target"`
	Routes []GatewayRoute `json:"routes"`
}

// GatewayRoute is one way to the target: direct routes first, strongest
// first; then routes through a hop, the measured evidence first. Hops is
// the repeaters in between in order from the observer, an empty list for a
// direct route (never null), so the API has one shape for any number of
// hops. The call offers one hop at most.
type GatewayRoute struct {
	Observer     string `json:"observer"` // its id as the observer list spells it
	ObserverName string `json:"observerName"`
	IATA         string `json:"iata,omitempty"`
	// LeftMs and CLI are the observer's airtime left and whether it takes
	// CLI commands, as GET /api/gateway/observers gives them: on the
	// account's own observers and the site admin's list. Left out on a
	// route through another owner's Scout (access granted or ask), whose
	// state is its owners' own.
	LeftMs *int64 `json:"leftMs,omitempty"`
	CLI    *bool  `json:"cli,omitempty"`
	// SiteAdmin: through an observer offered only as a site admin (as
	// GatewayObserver's); left out otherwise.
	SiteAdmin bool `json:"siteAdmin,omitempty"`
	// Access is what background telemetry may do through the observer for
	// the account, by ownership and approval only, never a site admin's
	// list: own (its own Scout), granted (the Scout's owners approved the
	// repeater) or ask (a pick asks them). Set on every route of the
	// telemetry mode (?for=telemetry), and on no other answer.
	Access string `json:"access,omitempty"`
	// Snr is the observer's mean SNR of the target's own transmissions on a
	// direct route, of M's on a route through M; nil when none was measured.
	Snr  *float64          `json:"snr"`
	Hops []GatewayRouteHop `json:"hops"`
}

// chain is the route's hops as the opt-in and the queue spell them: their
// prefixes run together, "" for a direct route.
func (r GatewayRoute) chain() string {
	var b strings.Builder
	for _, h := range r.Hops {
		b.WriteString(h.Prefix)
	}
	return b.String()
}

// GatewayRouteHop is the repeater in between and its evidence.
type GatewayRouteHop struct {
	Prefix   string `json:"prefix"` // 4 lowercase hex: what the packets carry
	Pubkey   string `json:"pubkey"`
	Name     string `json:"name"`
	Evidence string `json:"evidence"` // gwEvidenceList or gwEvidenceGraph
	// Snr is between M and the target as the evidence has it: the list's
	// entry, or the graph edge's mean. EvidenceAt (Unix seconds) is when the
	// evidence last saw them; either is nil when not known.
	Snr        *float64 `json:"snr"`
	EvidenceAt *int64   `json:"evidenceAt"`
}

// handleGatewayRoutes serves GET /api/gateway/routes/{pubkey} to a verified
// owner of the node. Like the observer list it names Scouts, so it is closed
// to an account gateway.allowCompanions leaves out (404, contract §9). Every
// /api/ answer is sent no-store (noStoreAPIMiddleware).
func (s *Server) handleGatewayRoutes(w http.ResponseWriter, r *http.Request) {
	g := s.gatewaySvc()
	if !g.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	s.gatewayRoutesFor(w, r, g, sess, mux.Vars(r)["pubkey"], "")
}

// consoleRoutesPrefix is the routes call's path on the console listener,
// the node's key after it.
const consoleRoutesPrefix = "/api/gateway/routes/"

// handleConsoleGatewayRoutes serves the same routes on the admin console's
// listener, to a signed-in console, so its check and commands can go
// through a repeater in between. Its public-data proxy would
// pass the request on without a session. consoleAPI sends it no-store.
func (s *Server) handleConsoleGatewayRoutes(w http.ResponseWriter, r *http.Request) {
	g := s.gatewaySvc()
	if !g.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	sess, ok := s.requireConsoleSession(w, r)
	if !ok {
		return
	}
	s.gatewayRoutesFor(w, r, g, sess, strings.TrimPrefix(r.URL.Path, consoleRoutesPrefix), gateway.ViaConsole)
}

// gatewayRoutesFor answers the routes call for key on either listener.
// With ?for=telemetry (the main site's only) it is the telemetry picker's:
// for the repeater's own verified owner alone, through its own Scouts and
// the other owners' Scouts it is granted or may ask, with no site admin's
// list at all.
func (s *Server) gatewayRoutesFor(w http.ResponseWriter, r *http.Request, g *gatewayService, sess accountSession, key, via string) {
	aid := sess.claims.AccountID
	if s.gatewayClosed(w, r, g, aid) {
		return
	}
	target := strings.ToLower(gateway.NormalizeKey(key))
	if target == "" {
		writeError(w, http.StatusBadRequest, "the node must be a 64-character public key")
		return
	}
	mode := r.URL.Query().Get("for")
	telemetry := mode == gwRoutesForTelemetry && via == ""
	if mode != "" && !telemetry {
		writeError(w, http.StatusBadRequest, "for must be telemetry, on the main site")
		return
	}
	ctx := r.Context()
	owns, err := s.accountsSvc().ownsNode(ctx, aid, target, true)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not check the node link")
		return
	}
	if !owns && (telemetry || !g.siteAdmin(aid, via)) {
		writeGatewayRefusal(w, http.StatusForbidden, gwReasonNotOwner, "only a verified owner of the node sees its routes")
		return
	}
	scouts, err := s.gatewayScoutsFor(ctx, g, aid, via)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read your links")
		return
	}
	now := g.now()
	if telemetry {
		// By ownership and approval only: the account's own Scouts and the
		// access to other owners' (§9), never a site admin's list.
		scouts.all = false
		scouts.shared = s.scoutTelemetryAccess(ctx, aid, target, now)
	}
	routes, err := s.gatewayRoutes(ctx, g, target, scouts, now)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not work out the routes")
		return
	}
	writeJSON(w, GatewayRoutesResponse{Target: target, Routes: routes})
}

// gatewayRoutes is the routes to target (64 lowercase hex), never nil,
// through the observers scouts has (keys in lower case: the account's own
// Scouts, ownedNodes, or every one for a site admin) and, with
// scouts.shared (the telemetry mode), the other owners' Scouts it gives an
// access, every route then marked with its access. Routes through any
// other observer are left out before the cap, so they never crowd out one
// the account may use; in the cap a route through another owner's Scout
// only fills what the own routes leave (capRoutes), so it never pushes an
// own one out either. The access is read once per observer with a route.
func (s *Server) gatewayRoutes(ctx context.Context, g *gatewayService, target string, scouts gatewayScouts, now time.Time) ([]GatewayRoute, error) {
	out := []GatewayRoute{}
	list, err := s.db.GatewayObservers(ctx, now.Add(-g.limits.ObserverFresh).Unix())
	if err != nil {
		return nil, err
	}
	usable := map[string]GatewayObserver{}
	for _, o := range list {
		if (scouts.has(o.ID) || scouts.shared != nil) && g.usable(o, now) {
			usable[strings.ToUpper(o.ID)] = o
		}
	}
	if len(usable) == 0 || s.store == nil {
		return out, nil
	}
	access := map[string]string{}
	accessOf := func(o GatewayObserver) (string, error) {
		key := strings.ToUpper(o.ID)
		if a, ok := access[key]; ok || scouts.shared == nil {
			return a, nil
		}
		a := ""
		if scouts.own[strings.ToLower(o.ID)] {
			a = gwAccessOwn
		} else if k := gateway.NormalizeKey(o.ID); k != "" {
			var err error
			if a, err = scouts.shared(k); err != nil {
				return "", err
			}
		}
		access[key] = a
		return a, nil
	}
	add := func(o GatewayObserver, snr *float64, hop *GatewayRouteHop) error {
		a, err := accessOf(o)
		if err != nil || (a == "" && !scouts.has(o.ID)) {
			return err
		}
		hops := []GatewayRouteHop{}
		if hop != nil {
			hops = append(hops, *hop)
		}
		r := GatewayRoute{Observer: o.ID, ObserverName: o.Name, IATA: o.IATA,
			SiteAdmin: scouts.onlyAsAdmin(o.ID), Access: a, Snr: snr, Hops: hops}
		if !foreignAccess(a) {
			left, cli := o.LeftMs, o.CLI
			r.LeftMs, r.CLI = &left, &cli
		}
		out = append(out, r)
		return nil
	}
	for _, d := range s.store.DirectObservers(target) {
		if o, ok := usable[strings.ToUpper(d.ObserverID)]; ok {
			if err := add(o, d.AvgSnr, nil); err != nil {
				return nil, err
			}
		}
	}
	// The checks of M read nodes.multibyte_sup and the telemetry rows. At
	// gateway.maxHops 0 the instance sends direct only.
	if g.limits.MaxHops >= 1 && s.db.hasMultibyteSupCols() && s.db.hasGatewayTelemetry() {
		hops, err := s.routeHops(ctx, target)
		if err != nil {
			return nil, err
		}
		for i := range hops {
			h := &hops[i]
			for _, d := range s.store.DirectObservers(h.Pubkey) {
				o, ok := usable[strings.ToUpper(d.ObserverID)]
				if ok && gateway.HopClear(h.Prefix, target, o.ID) {
					if err := add(o, d.AvgSnr, h); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	sortRoutes(out)
	return capRoutes(out), nil
}

// foreignAccess reports whether a route's access is through another owner's
// Scout: granted or ask.
func foreignAccess(a string) bool { return a == gwAccessGranted || a == gwAccessAsk }

// capRoutes keeps at most gwRouteMax of the sorted routes, in their order.
// A route through another owner's Scout (access granted or ask) gets only
// the places the account's own routes leave: the own ones count first.
// Without such routes it is the first gwRouteMax.
func capRoutes(out []GatewayRoute) []GatewayRoute {
	if len(out) <= gwRouteMax {
		return out
	}
	own := 0
	for _, r := range out {
		if !foreignAccess(r.Access) {
			own++
		}
	}
	room := max(gwRouteMax-own, 0) // the places left for other owners' Scouts
	ownLeft := gwRouteMax
	kept := out[:0] // filtered in place: kept never passes the one read
	for _, r := range out {
		if foreignAccess(r.Access) {
			if room == 0 {
				continue
			}
			room--
		} else {
			if ownLeft == 0 {
				continue
			}
			ownLeft--
		}
		kept = append(kept, r)
	}
	return kept
}

// targetEvidence is the nodes other than target with evidence of hearing
// it, the strongest evidence for each (hopStronger): the neighbour lists
// (gatewayRouteLists) and the graph's edges that are not ambiguous.
func (s *Server) targetEvidence(ctx context.Context, target string) (map[string]GatewayRouteHop, error) {
	cand := map[string]GatewayRouteHop{}
	keep := func(h GatewayRouteHop) {
		if h.Pubkey == target || len(h.Pubkey) != 64 {
			return
		}
		if old, ok := cand[h.Pubkey]; !ok || hopStronger(h, old) {
			cand[h.Pubkey] = h
		}
	}
	lists, err := s.db.gatewayRouteLists(ctx, target)
	if err != nil {
		return nil, err
	}
	for _, h := range lists {
		keep(h)
	}
	if graph := s.getNeighborGraph(); graph != nil {
		for _, h := range graph.routeEvidence(target) {
			keep(h)
		}
	}
	return cand, nil
}

// routeHops is the repeaters with evidence of hearing target that pass
// the checks of M, without the observer's part (HopClear, per route).
func (s *Server) routeHops(ctx context.Context, target string) ([]GatewayRouteHop, error) {
	cand, err := s.targetEvidence(ctx, target)
	if err != nil {
		return nil, err
	}
	hops := make([]GatewayRouteHop, 0, len(cand))
	for _, h := range cand {
		hops = append(hops, h)
	}
	sort.Slice(hops, func(i, j int) bool { return hopStronger(hops[i], hops[j]) })
	if len(hops) > gwRouteMaxHops {
		hops = hops[:gwRouteMaxHops]
	}
	keys := make([]string, len(hops))
	for i, h := range hops {
		keys[i] = h.Pubkey
	}
	names, err := s.db.routeNodeNames(ctx, keys)
	if err != nil {
		return nil, err
	}
	hidden := s.hiddenIdentities()
	usable := hops[:0]
	for _, h := range hops {
		// M must be a repeater MeshView knows by its whole key and shows;
		// HopKnown then finds it alone under its prefix, or refuses. The
		// role is read with the name: HopKnown judges the prefix, not the
		// key, so a companion sharing one repeater's prefix would pass it,
		// and the packets would go through that repeater instead.
		name, ok := names[h.Pubkey]
		if !ok || hidden.hidesIdentity(h.Pubkey, name) {
			continue
		}
		h.Name, h.Prefix = name, h.Pubkey[:gateway.HopHexLen]
		known, err := gateway.HopKnown(ctx, s.db.conn, h.Prefix)
		if err != nil {
			return nil, err
		}
		if known {
			usable = append(usable, h)
		}
	}
	return usable, nil
}

// routeEvidence is the graph's evidence for target: an edge to another
// node that is not ambiguous, its mean SNR and when it was last seen. The
// edges are read under the graph's lock, as a rebuild changes them.
func (g *NeighborGraph) routeEvidence(target string) []GatewayRouteHop {
	g.mu.RLock()
	defer g.mu.RUnlock()
	var out []GatewayRouteHop
	for _, e := range g.byNode[target] {
		if e.Ambiguous || e.NodeA == "" || e.NodeB == "" {
			continue
		}
		other := e.NodeA
		if other == target {
			other = e.NodeB
		}
		h := GatewayRouteHop{Pubkey: strings.ToLower(other), Evidence: gwEvidenceGraph}
		if e.SNRCount > 0 {
			v := e.AvgSNR()
			h.Snr = &v
		}
		if !e.LastSeen.IsZero() {
			at := e.LastSeen.Unix()
			h.EvidenceAt = &at
		}
		out = append(out, h)
	}
	return out
}

// sqlRouteNodeNames reads the names of the keys (a JSON array, ?1) that are
// repeaters in nodes: one primary-key read per key.
const sqlRouteNodeNames = `SELECT n.public_key, COALESCE(n.name, '') FROM json_each(?1) j
	JOIN nodes n ON n.public_key = j.value WHERE n.role = 'repeater'`

// routeNodeNames is the name of each of keys (lowercase) that MeshView
// knows as a repeater, read from the database, not the node cache, so a
// node added or renamed a moment ago counts.
func (db *DB) routeNodeNames(ctx context.Context, keys []string) (map[string]string, error) {
	out := make(map[string]string, len(keys))
	if len(keys) == 0 {
		return out, nil
	}
	arg, err := json.Marshal(keys)
	if err != nil {
		return nil, err
	}
	rows, err := db.conn.QueryContext(ctx, sqlRouteNodeNames, string(arg))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pk, name string
		if err := rows.Scan(&pk, &name); err != nil {
			return nil, err
		}
		out[pk] = name
	}
	return out, rows.Err()
}

// hopStronger orders evidence: a neighbour list before the graph, then the
// higher SNR (a known one before none), then the key, for a stable order.
func hopStronger(a, b GatewayRouteHop) bool {
	if (a.Evidence == gwEvidenceList) != (b.Evidence == gwEvidenceList) {
		return a.Evidence == gwEvidenceList
	}
	if c := cmpSnr(a.Snr, b.Snr); c != 0 {
		return c > 0
	}
	return a.Pubkey < b.Pubkey
}

// cmpSnr is 1 when a is the higher SNR, -1 when b is, 0 when equal; a
// measured SNR is higher than none.
func cmpSnr(a, b *float64) int {
	switch {
	case a == nil && b == nil:
		return 0
	case b == nil:
		return 1
	case a == nil:
		return -1
	case *a > *b:
		return 1
	case *a < *b:
		return -1
	}
	return 0
}

// sortRoutes puts direct routes first, by the observer's SNR, then routes
// through a hop, by the hop's evidence and then the observer's SNR. Ties
// keep the airtime left, then the observer id, so the order is stable.
func sortRoutes(rs []GatewayRoute) {
	sort.SliceStable(rs, func(i, j int) bool {
		a, b := rs[i], rs[j]
		if (len(a.Hops) == 0) != (len(b.Hops) == 0) {
			return len(a.Hops) == 0
		}
		if len(a.Hops) > 0 && a.Hops[0].Pubkey != b.Hops[0].Pubkey {
			return hopStronger(a.Hops[0], b.Hops[0])
		}
		if c := cmpSnr(a.Snr, b.Snr); c != 0 {
			return c > 0
		}
		if la, lb := routeLeftMs(a), routeLeftMs(b); la != lb {
			return la > lb
		}
		return a.Observer < b.Observer
	})
}

// routeLeftMs is a route's airtime left for the order, -1 where it is left
// out (another owner's Scout).
func routeLeftMs(r GatewayRoute) int64 {
	if r.LeftMs == nil {
		return -1
	}
	return *r.LeftMs
}

// routeOffered reports whether observer through hop (a chain as the queue
// spells it) is one of the routes with hops that gatewayRoutes offers for
// target now: the server's check of an opt-in with a hop. Its callers have
// checked that the account owns observer, so the routes through that one
// observer are read, and no other route can push it past the cap.
func (s *Server) routeOffered(ctx context.Context, g *gatewayService, target, observer, hop string, now time.Time) (bool, error) {
	routes, err := s.gatewayRoutes(ctx, g, target, gatewayScouts{own: map[string]bool{strings.ToLower(observer): true}}, now)
	if err != nil {
		return false, err
	}
	for _, r := range routes {
		if len(r.Hops) > 0 && r.chain() == hop && strings.EqualFold(r.Observer, observer) {
			return true, nil
		}
	}
	return false, nil
}

// gwOwnRouteRefused is the one answer to an own route that is not taken,
// whatever the cause, so it tells nothing of a hidden repeater.
const gwOwnRouteRefused = "MeshView cannot send along that route to this node now"

// validChain reports whether hop is a route's repeaters in between as the
// POST bodies carry them (gateway.SplitHops).
func validChain(hop string) bool {
	_, ok := gateway.SplitHops(hop)
	return ok
}

// ownRouteUsable is the server's check of the owner's own route when it is set:
// route (gateway.SplitHops; "" for direct) between observer and target passes
// gateway.RouteUsable, as the ingestor checks it before each send:
// gateway.maxHops, the checks of M for each hop, none twice, and the identity
// rule, a hidden repeater refused as an unknown one is. Unlike an offered route
// it needs no evidence, unless gateway.ownRouteNeedsEvidence
// (ownRouteEvidence). Cost: two indexed reads per hop, at most four hops; with
// ownRouteNeedsEvidence also ownRouteEvidence's (about 0.3 ms at a site's
// size).
func (s *Server) ownRouteUsable(ctx context.Context, g *gatewayService, target, observer, route string) (bool, error) {
	var keys []string
	if route != "" {
		// The checks of M read nodes.multibyte_sup and the telemetry rows.
		if !s.db.hasMultibyteSupCols() || !s.db.hasGatewayTelemetry() {
			return false, nil
		}
		hidden := func(pk string, names ...string) bool { return identityHidden(s.cfg, pk, names...) }
		var ok bool
		var err error
		if keys, ok, err = gateway.RouteUsable(ctx, s.db.conn, route, target, observer, g.limits.MaxHops, hidden); err != nil || !ok {
			return false, err
		}
	}
	if !g.cfg.OwnRouteEvidence() {
		return true, nil
	}
	return s.ownRouteEvidence(ctx, target, observer, keys)
}

// ownRouteEvidence reports whether each link of an own route has evidence
// (gateway.ownRouteNeedsEvidence): the observer heard the first repeater
// in between directly, or the target when there is none (Heard By); each
// repeater and the next, and the last and the target, hear each other
// (heardEachOther). keys are the repeaters in between, in order. Cost: the
// first link reads the observer's own receptions once, under the store's
// read lock (DirectlyHeard for one observer and key: about 0.3 ms over
// 150K observations, TestGatewayHops_CostAtSiteSize), or for a direct
// route the target's Heard By (its index); then the graph's edges and a
// neighbour-list read per link after it. Read each time, not from the hops
// call's kept base: that is built again after gwHopsCacheTTL, about 11 ms
// with its SQL reads, and POSTs come seconds apart.
func (s *Server) ownRouteEvidence(ctx context.Context, target, observer string, keys []string) (bool, error) {
	chain := append(append(make([]string, 0, len(keys)+1), keys...), target)
	if !s.observerHeard(observer, chain[0], len(keys) == 0) {
		return false, nil
	}
	for i := 1; i < len(chain); i++ {
		if ok, err := s.heardEachOther(ctx, chain[i-1], chain[i]); err != nil || !ok {
			return false, err
		}
	}
	return true, nil
}

// observerHeard reports whether observer heard pk directly, read as the
// hops call reads the first link: a repeater in between by
// the observer's own receptions (DirectlyHeard, the answer's hears), the
// target by Heard By (DirectObservers, the answer's heardTarget).
func (s *Server) observerHeard(observer, pk string, target bool) bool {
	if s.store == nil {
		return false
	}
	if !target {
		// pk is a key from nodes, as the hops call's are.
		_, ok := s.store.DirectlyHeard([]string{observer}, map[string]bool{pk: true})[observer][pk]
		return ok
	}
	for _, d := range s.store.DirectObservers(pk) {
		if strings.EqualFold(d.ObserverID, observer) {
			return true
		}
	}
	return false
}

// heardEachOther reports evidence that repeater a and node b hear each
// other, as the routes call takes it for a hop and the target: an edge of
// the neighbour graph that is not ambiguous (routeEvidence), or a neighbour
// list (gatewayRouteLists).
func (s *Server) heardEachOther(ctx context.Context, a, b string) (bool, error) {
	if graph := s.getNeighborGraph(); graph != nil {
		for _, h := range graph.routeEvidence(b) {
			if h.Pubkey == a {
				return true, nil
			}
		}
	}
	if !s.db.hasGatewayTelemetry() {
		return false, nil
	}
	lists, err := s.db.gatewayRouteLists(ctx, b)
	if err != nil {
		return false, err
	}
	for _, h := range lists {
		if h.Pubkey == a {
			return true, nil
		}
	}
	return false, nil
}

// sqlRouteListsNaming reads the neighbour lists of repeaters that name the
// target: by the prefix index (idx_gateway_telemetry_neighbours_prefix), with
// when each list came.
const sqlRouteListsNaming = `SELECT g.pubkey, g.heard_secs, g.snr, t.neighbours_answer_at
	FROM gateway_telemetry_neighbours g LEFT JOIN gateway_telemetry_nodes t ON t.pubkey = g.pubkey
	WHERE g.prefix = ?`

// gatewayRouteLists is the neighbour-list evidence for target: the target's
// own list, each entry whose prefix one known node has, and the lists of
// repeaters that name the target. EvidenceAt is the list's answer time less
// how long ago the entry was heard.
func (db *DB) gatewayRouteLists(ctx context.Context, target string) ([]GatewayRouteHop, error) {
	var out []GatewayRouteHop
	add := func(pk string, snr float64, heardSecs int64, answerAt *int64) {
		h := GatewayRouteHop{Pubkey: strings.ToLower(pk), Evidence: gwEvidenceList, Snr: &snr}
		if answerAt != nil {
			at := *answerAt - heardSecs
			h.EvidenceAt = &at
		}
		out = append(out, h)
	}
	st, found, err := db.GatewayTelemetryNode(ctx, target)
	if err != nil {
		return nil, err
	}
	own, err := db.GatewayTelemetryNeighbours(ctx, target)
	if err != nil {
		return nil, err
	}
	var answerAt *int64
	if found {
		answerAt = st.NeighboursAt
	}
	for _, r := range own {
		if len(r.known) == 1 {
			add(r.known[0].pubkey, r.snr, r.heardSecs, answerAt)
		}
	}
	rows, err := db.conn.QueryContext(ctx, sqlRouteListsNaming, target[:2*gateway.NeighbourPrefixLen])
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		var heardSecs int64
		var snr float64
		var at sql.NullInt64
		if err := rows.Scan(&pk, &heardSecs, &snr, &at); err != nil {
			return nil, err
		}
		add(pk, snr, heardSecs, nullInt64Ptr(at))
	}
	return out, rows.Err()
}
