package main

// #1122 M1 — observers without a position of their own, placed at the
// postnummer their neighbours put them in.
//
// For every listed observer with no real position (no node row with a valid
// lat/lon), the neighbour estimate nearestVisiblePositionedNeighbor gives (EstimateMaxEdgeKm, hidden
// neighbours left out) is looked up in DAGI postnummer; outside every code
// the nearest within observerPostnummerCapKm is used, else nothing. The
// observer is drawn at that code's label point, a coarse place on purpose:
// it is as precise as the estimate is (median 2.1 km on staging, issue
// #1122) and pins no house.
//
// An observer whose own identity is hidden (identityHidden, #1181: a
// blacklisted key, or an observer, node or inactive-node name with a
// hidden-name prefix) is never placed: it is left out at the rebuild and
// checked again, with its names read live, on every serve.
//
// The placements are computed on the neighbour-graph rebuild
// (recomputeNeighborGraphCacheTick) and swapped in whole; a request does
// one map lookup per observer, plus, only for the observers it places and
// only with hidden-name prefixes configured, one bulk name query. The point is served as approxLat/approxLon,
// never as lat/lon, so everything that reads an observer's lat/lon
// (distances, coverage, the map's real markers) keeps ignoring it, as it
// ignores IATA positions. Its switch is estimatedPositions.observers
// (observerPlacementEnabled); missing, it follows estimatedPositions.enabled.
// It is independent of the other estimates: {"enabled": false,
// "observers": true} places observers and estimates nothing else, and
// {"enabled": true, "observers": false} turns only this placement off. The
// rebuild below runs on every neighbour-graph rebuild, which nothing gates
// on enabled, and the hidden-identity and hidden-neighbour rules apply
// under every combination.
//
// #1122 M3 (owner decision 2026-12-05): an IATA code, even one iataCoords
// knows, does not keep an observer off the placement. An IATA area is far
// too large to be a useful position, so the centroid is only the very last
// resort, where one was served before: the wardriving observer coverage
// (applyWardrivingPostnummer) goes real, postnummer, IATA, none.
// /api/observers never served an IATA centroid and still does not. The
// owner's chain has town and kommune between postnummer and IATA; with our
// DAGI data a town is a postnummer name and kommune covers the same land as
// postnummer, so under the 10 km cap neither places an observer postnummer
// does not (measured on the asset, #1122 M3 plan).

import (
	"context"
	"log"
	"runtime/debug"
	"strings"
)

// observerPostnummerPlacement is one observer's placement.
type observerPostnummerPlacement struct {
	area          DagiArea
	lat, lon      float64 // the code's label point
	neighborCount int
	spreadKm      float64
	neighbors     []placementNeighbor
}

// observerPostnummerSnapshot is every placement of one rebuild, by
// lowercase observer id, and the visibility config it was built under.
type observerPostnummerSnapshot struct {
	byID map[string]observerPostnummerPlacement
	gen  visibilityGen
}

// observerHasRealPosition reports whether a node row's lat/lon (as
// GetNodeLocationsByKeys returns them) is a real position.
func observerHasRealPosition(lat, lon interface{}) bool {
	la, ok1 := lat.(float64)
	lo, ok2 := lon.(float64)
	return ok1 && ok2 && isValidNodePosition(la, lo)
}

// recomputeObserverPostnummer rebuilds the placements and publishes them.
// A failure keeps the previous snapshot (its visibility check still holds).
func (s *Server) recomputeObserverPostnummer() {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("[observer-postnummer] rebuild panic: %v\n%s", r, debug.Stack())
		}
	}()
	snap, err := s.computeObserverPostnummer()
	if err != nil {
		log.Printf("[observer-postnummer] rebuild: %v", err)
		return
	}
	s.observerPostnummer.Store(snap)
}

func (s *Server) computeObserverPostnummer() (*observerPostnummerSnapshot, error) {
	// The generation is read before the hidden rule, so a change racing
	// this build leaves a snapshot that the next request already rejects.
	snap := &observerPostnummerSnapshot{byID: map[string]observerPostnummerPlacement{}, gen: currentVisibilityGen(s.cfg)}
	if !s.observerPlacementEnabled() || s.db == nil {
		return snap, nil
	}
	idx, err := dagiDefault()
	if err != nil {
		return nil, err
	}
	hidden, err := s.hiddenHops()
	if err != nil {
		return nil, err
	}
	hiddenNeighbour := hidden.hidesNeighbour()
	observers, err := s.db.GetListedObservers(s.cfg.IsObserverBlacklisted)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(observers))
	for i, o := range observers {
		ids[i] = o.ID
	}
	locs := s.db.GetNodeLocationsByKeys(ids)
	candidates := make([]*Observer, 0, len(observers))
	for i := range observers {
		o := &observers[i]
		if loc, ok := locs[strings.ToLower(o.ID)]; ok && observerHasRealPosition(loc["lat"], loc["lon"]) {
			continue
		}
		candidates = append(candidates, o)
	}
	hiddenObs, err := s.hiddenObserverIDs(context.Background(), candidates)
	if err != nil {
		return nil, err
	}
	intern := map[string]string{} // #1197: many observers share neighbours
	for _, o := range candidates {
		id := strings.ToLower(o.ID)
		if hiddenObs[id] {
			continue
		}
		est, ok := s.db.positionEstimateFor(id, EstimateMaxEdgeKm, hiddenNeighbour)
		if !ok {
			continue
		}
		area, plat, plon, ok := idx.postnummerPlacement(est.Lat, est.Lon, observerPostnummerCapKm)
		if !ok {
			continue
		}
		snap.byID[id] = newObserverPlacement(area, plat, plon, est, intern)
	}
	return snap, nil
}

// hiddenObserverIDs is the set (by lowercase id) of obs whose own identity
// is hidden: the shared #1181 rule identityHidden over the observer key, its
// observer name and its current node, inactive-node and observer names read
// live (one bulk query, none without hidden-name prefixes). An observer that
// asked not to be identified must never gain a position (#1122 review).
func (s *Server) hiddenObserverIDs(ctx context.Context, obs []*Observer) (map[string]bool, error) {
	if len(obs) == 0 {
		return nil, nil
	}
	ids := make([]string, len(obs))
	for i, o := range obs {
		ids[i] = o.ID
	}
	names, err := s.hiddenIdentityNames(ctx, ids)
	if err != nil {
		return nil, err
	}
	return observersHiddenBy(s.cfg, obs, names), nil
}

// observersHiddenBy is hiddenObserverIDs over names already read
// (hiddenIdentityNames over at least obs' ids).
func observersHiddenBy(cfg *Config, obs []*Observer, names map[string][]string) map[string]bool {
	var out map[string]bool
	for _, o := range obs {
		id := strings.ToLower(o.ID)
		known := names[id]
		if o.Name != nil {
			known = append(known, *o.Name)
		}
		if identityHidden(cfg, id, known...) {
			if out == nil {
				out = make(map[string]bool)
			}
			out[id] = true
		}
	}
	return out
}

// observerPostnummerFor returns the placements to serve for obs, by
// lowercase id: only when the placement is on (estimatedPositions.observers), the snapshot was built under
// the current visibility config and places the observer, and the observer
// has no real position now (hasReal, asked only for a placed observer so a caller can make it a query) and its own identity is
// not hidden now (hiddenObserverIDs, over the placed ones only, so a rename
// into a hidden prefix since the rebuild is caught). A failed visibility
// lookup serves no placement (fail closed). The placements carry no
// neighbour list (#1197): only observerPostnummerWithNeighbours serves one.
func (s *Server) observerPostnummerFor(ctx context.Context, obs []*Observer, hasReal func(o *Observer) bool) map[string]observerPostnummerPlacement {
	return s.observerPlacementsFor(ctx, obs, hasReal, false)
}

// observerPlacementsFor is observerPostnummerFor; withNeighbours keeps each
// placement's neighbour list when none of the neighbours is hidden now,
// checked with the observers in the same bulk name query, and withholds
// the whole list (nil) otherwise (#1197). Without it every list is nil.
func (s *Server) observerPlacementsFor(ctx context.Context, obs []*Observer, hasReal func(o *Observer) bool, withNeighbours bool) map[string]observerPostnummerPlacement {
	if !s.observerPlacementEnabled() {
		return nil
	}
	snap := s.observerPostnummer.Load()
	if snap == nil || len(snap.byID) == 0 || snap.gen != currentVisibilityGen(s.cfg) {
		return nil
	}
	var placed []*Observer
	for _, o := range obs {
		if _, ok := snap.byID[strings.ToLower(o.ID)]; ok && !hasReal(o) {
			placed = append(placed, o)
		}
	}
	if len(placed) == 0 {
		return nil
	}
	keys := make([]string, 0, len(placed))
	for _, o := range placed {
		keys = append(keys, o.ID)
		if withNeighbours {
			for _, n := range snap.byID[strings.ToLower(o.ID)].neighbors {
				keys = append(keys, n.pubkey)
			}
		}
	}
	names, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		log.Printf("[observer-postnummer] visibility: %v", err)
		return nil
	}
	hidden := observersHiddenBy(s.cfg, placed, names)
	out := make(map[string]observerPostnummerPlacement, len(placed))
	for _, o := range placed {
		id := strings.ToLower(o.ID)
		if hidden[id] {
			continue
		}
		p := snap.byID[id]
		if !withNeighbours || !approxNeighboursVisible(s.cfg, p.neighbors, names) {
			p.neighbors = nil
		}
		out[id] = p
	}
	return out
}

// applyObserverPostnummer adds o's placement, if placements holds one, to resp.
func applyObserverPostnummer(resp *ObserverResp, o *Observer, placements map[string]observerPostnummerPlacement) {
	p, ok := placements[strings.ToLower(o.ID)]
	if !ok {
		return
	}
	area, lat, lon := p.area, p.lat, p.lon
	resp.PositionSource = PositionSourcePostnummer
	resp.ApproxPostnummer = &area
	resp.ApproxNeighborCount = p.neighborCount
	resp.ApproxLat, resp.ApproxLon = &lat, &lon
	// #1197: only observerPostnummerWithNeighbours (the detail) keeps the
	// list; a withheld one leaves the count only, as before.
	if p.neighbors != nil {
		spread := round(p.spreadKm, 1)
		resp.ApproxNeighbors = approxNeighborsOf(p, approxNeighborMaxLimit)
		resp.ApproxSpreadKm = &spread
	}
}

// applyWardrivingPostnummer places the wardriving observer rows that have no
// real position (#1122 M3): a placed row gets positionSource "postnummer",
// the code and the neighbour count, and loses any IATA centroid; Lat/Lon
// stay nil, as no coordinates are shown for an estimate. Unplaced rows keep
// the IATA centroid or none. The same snapshot and checks as /api/observers
// apply (placement on, visibility generation, identity read live).
func (s *Server) applyWardrivingPostnummer(ctx context.Context, rows []WardrivingObserverCoverage) {
	var obs []*Observer
	var at []int
	for i := range rows {
		if rows[i].PositionSource == PositionSourceReal || rows[i].observerPubkey == "" {
			continue
		}
		// Name is left nil: hiddenObserverIDs reads the observer's names live.
		obs = append(obs, &Observer{ID: rows[i].observerPubkey})
		at = append(at, i)
	}
	if len(obs) == 0 {
		return
	}
	placements := s.observerPostnummerFor(ctx, obs, func(*Observer) bool { return false })
	for k, o := range obs {
		p, ok := placements[strings.ToLower(o.ID)]
		if !ok {
			continue
		}
		area := p.area
		r := &rows[at[k]]
		r.Lat, r.Lon = nil, nil
		r.PositionSource = PositionSourcePostnummer
		r.ApproxPostnummer = &area
		r.ApproxNeighborCount = p.neighborCount
	}
}
