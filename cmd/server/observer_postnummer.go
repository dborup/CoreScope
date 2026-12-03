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
// The placements are computed on the neighbour-graph rebuild
// (recomputeNeighborGraphCacheTick) and swapped in whole; a request does
// one map lookup per observer. The point is served as approxLat/approxLon,
// never as lat/lon, so everything that reads an observer's lat/lon
// (distances, coverage, the map's real markers) keeps ignoring it, as it
// ignores IATA positions. estimatedPositions.enabled=false turns it off.

import (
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
	for i := range observers {
		o := &observers[i]
		id := strings.ToLower(o.ID)
		if loc, ok := locs[id]; ok && observerHasRealPosition(loc["lat"], loc["lon"]) {
			continue
		}
		if observerHasIATAFix(o.IATA) {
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

// applyObserverPostnummer adds o's placement to resp: only when the feature
// is on, the snapshot was built under the current visibility config and
// places o, and o has no IATA fix and no real position now (hasReal, asked
// last so a caller can make it a query only for a placed observer).
func (s *Server) applyObserverPostnummer(resp *ObserverResp, o *Observer, hasReal func() bool) {
	if !s.estimatedPositionsEnabled() {
		return
	}
	snap := s.observerPostnummer.Load()
	if snap == nil || snap.gen != currentVisibilityGen(s.cfg) {
		return
	}
	p, ok := snap.byID[strings.ToLower(o.ID)]
	if !ok || observerHasIATAFix(o.IATA) || hasReal() {
		return
	}
	area, lat, lon := p.area, p.lat, p.lon
	resp.PositionSource = PositionSourcePostnummer
	resp.ApproxPostnummer = &area
	resp.ApproxNeighborCount = p.neighborCount
	resp.ApproxLat, resp.ApproxLon = &lat, &lon
}
