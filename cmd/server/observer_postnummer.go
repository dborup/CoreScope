package main

// #1122 M1 — observers without a position of their own, placed at the
// postnummer their neighbours put them in.
//
// For every listed observer with no real position (no node row with a valid
// lat/lon) and no IATA fix (an IATA code iataCoords knows), the neighbour
// estimate nearestVisiblePositionedNeighbor gives (EstimateMaxEdgeKm, hidden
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
// ignores IATA positions. estimatedPositions.enabled=false turns it off.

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

// observerHasIATAFix reports whether an observer's IATA code has a fixed
// position (the fallback /api/packets/{hash}/path uses before an estimate).
func observerHasIATAFix(iata *string) bool {
	if iata == nil {
		return false
	}
	_, ok := iataCoords[strings.ToUpper(strings.TrimSpace(*iata))]
	return ok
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
	if !s.estimatedPositionsEnabled() || s.db == nil {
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
		if observerHasIATAFix(o.IATA) {
			continue
		}
		candidates = append(candidates, o)
	}
	hiddenObs, err := s.hiddenObserverIDs(context.Background(), candidates)
	if err != nil {
		return nil, err
	}
	for _, o := range candidates {
		id := strings.ToLower(o.ID)
		if hiddenObs[id] {
			continue
		}
		_, lat, lon, n, _, ok := s.db.nearestVisiblePositionedNeighbor(id, EstimateMaxEdgeKm, hiddenNeighbour)
		if !ok {
			continue
		}
		area, plat, plon, ok := idx.postnummerPlacement(lat, lon, observerPostnummerCapKm)
		if !ok {
			continue
		}
		snap.byID[id] = observerPostnummerPlacement{area: area, lat: plat, lon: plon, neighborCount: n}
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
	var out map[string]bool
	for _, o := range obs {
		id := strings.ToLower(o.ID)
		known := names[id]
		if o.Name != nil {
			known = append(known, *o.Name)
		}
		if identityHidden(s.cfg, id, known...) {
			if out == nil {
				out = make(map[string]bool)
			}
			out[id] = true
		}
	}
	return out, nil
}

// observerPostnummerFor returns the placements to serve for obs, by
// lowercase id: only when the feature is on, the snapshot was built under
// the current visibility config and places the observer, and the observer
// has no IATA fix and no real position now (hasReal, asked only for a
// placed observer so a caller can make it a query) and its own identity is
// not hidden now (hiddenObserverIDs, over the placed ones only, so a rename
// into a hidden prefix since the rebuild is caught). A failed visibility
// lookup serves no placement (fail closed).
func (s *Server) observerPostnummerFor(ctx context.Context, obs []*Observer, hasReal func(o *Observer) bool) map[string]observerPostnummerPlacement {
	if !s.estimatedPositionsEnabled() {
		return nil
	}
	snap := s.observerPostnummer.Load()
	if snap == nil || len(snap.byID) == 0 || snap.gen != currentVisibilityGen(s.cfg) {
		return nil
	}
	var placed []*Observer
	for _, o := range obs {
		if _, ok := snap.byID[strings.ToLower(o.ID)]; ok && !observerHasIATAFix(o.IATA) && !hasReal(o) {
			placed = append(placed, o)
		}
	}
	if len(placed) == 0 {
		return nil
	}
	hidden, err := s.hiddenObserverIDs(ctx, placed)
	if err != nil {
		log.Printf("[observer-postnummer] visibility: %v", err)
		return nil
	}
	out := make(map[string]observerPostnummerPlacement, len(placed))
	for _, o := range placed {
		if id := strings.ToLower(o.ID); !hidden[id] {
			out[id] = snap.byID[id]
		}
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
}
