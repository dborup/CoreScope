package main

// #1221 M1 — the postnummer of an observer's own GPS position.
//
// An observer whose own node holds a real position (hasPosition, #1182)
// carries the postnummer that position is in as `postnummer` ({code,
// name}), so the Observers page can show "GPS · 8200 Aarhus N" where it
// showed "GPS". The lookup is the #1122 one, dagiIndex.placePostnummer
// (through postnummerPlacement) under observerPostnummerCapKm: a position
// inside a code gets that code (a street postcode its group), one outside
// every code the nearest within the cap, and one beyond the cap (outside
// Denmark) nothing. No label point is served: lat/lon are the position.
//
// It is computed while the default /api/observers response is built
// (buildObserversDefaultResponse), so once per cache fill (30 s); the
// scoped lists (#1217) filter that entry, and the detail reads it
// (cachedObserverGPSPostnummer). Nothing runs per row on a request.
//
// The field goes only where the observer's own coordinates are served, and
// never to an observer whose identity is hidden (hiddenObserverIDs, the
// #1122/#1181 rule: a blacklisted key, or an observer or node name with a
// hidden-name prefix). A failed visibility lookup serves no field (fail
// closed). With DAGI off (dagi.enabled=false, or the asset does not load)
// there is none either. It is not an estimate, so the #1122
// estimatedPositions switches do not apply.

import (
	"context"
	"log"
	"strings"
)

// observerGPSPostnummer is, by lowercase observer id, the postnummer of
// each observer in obs whose own position (ownPosition: its node row's
// real lat/lon, ok false for none) is placed; nil for none.
func (s *Server) observerGPSPostnummer(ctx context.Context, obs []*Observer, ownPosition func(o *Observer) (lat, lon float64, ok bool)) map[string]DagiArea {
	idx := s.dagiIndex()
	if idx == nil {
		return nil
	}
	var out map[string]DagiArea
	var placed []*Observer
	for _, o := range obs {
		lat, lon, ok := ownPosition(o)
		if !ok {
			continue
		}
		area, _, _, ok := idx.postnummerPlacement(lat, lon, observerPostnummerCapKm)
		if !ok {
			continue
		}
		if out == nil {
			out = make(map[string]DagiArea)
		}
		out[strings.ToLower(o.ID)] = area
		placed = append(placed, o)
	}
	if len(placed) == 0 {
		return nil
	}
	hidden, err := s.hiddenObserverIDs(ctx, placed)
	if err != nil {
		log.Printf("[observer-gps-postnummer] visibility: %v", err)
		return nil
	}
	for id := range hidden {
		delete(out, id)
	}
	return out
}

// cachedObserverGPSPostnummer is the postnummer the cached default
// /api/observers entry holds for the observer id (filling the entry if it
// is stale, as a list request would); nil when it holds none or no entry
// under the current visibility config can be had.
func (s *Server) cachedObserverGPSPostnummer(id string) *DagiArea {
	e, err := s.observersDefaultEntry()
	if err != nil || e == nil {
		return nil
	}
	for i := range e.resp.Observers {
		if o := &e.resp.Observers[i]; strings.EqualFold(o.ID, id) && o.Postnummer != nil {
			area := *o.Postnummer
			return &area
		}
	}
	return nil
}
