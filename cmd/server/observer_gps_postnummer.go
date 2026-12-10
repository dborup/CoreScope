package main

// #1221 M1 — the postnummer of an observer's own GPS position.
//
// An observer whose own node holds a real position (hasPosition, #1182)
// carries the postnummer that position is in as `postnummer` ({code,
// name}), so the Observers page can show "GPS · 8200 Aarhus N" where it
// showed "GPS". No label point is served: lat/lon are the position.
//
// The rule (gpsPostnummer, #1224 F1). A GPS position is precise, so unlike
// a #1122 estimate it is not snapped across a border:
//   - inside a postnummer: that code (a street postcode its group);
//   - outside every postnummer but within observerGPSCoastKm (dhm.SeaBufferM,
//     the 250 m strip of sea the Danish layers already count as Denmark,
//     #1123) of Danish land, the DAGI kommuner: the nearest code, as the
//     #1122 placement gives it. That keeps an observer on a pier or a boat
//     in a harbour placed;
//   - anything else (at sea beyond the strip, Germany, Sweden): nothing,
//     and the cell stays "GPS". Flensburg, Helsingborg and Malmö get none.
// The postnummer layer is clipped to the kommune land (scripts/build-dagi.py),
// so "inside Denmark" without the strip would be the postnummer test itself.
// The one approximation left is at the land border: a position in Germany
// within 250 m of it is placed in the Danish code beside it.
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

	"github.com/meshcore-analyzer/dhm"
)

// observerGPSCoastKm is how far off Danish land (the DAGI kommuner) a GPS
// position may lie and still get the nearest postnummer: the 250 m sea
// strip of #1123, in km.
const observerGPSCoastKm = dhm.SeaBufferM / 1000.0

// gpsPostnummer is the postnummer of a GPS position under the rule in the
// file comment: the code it is in, else (within observerGPSCoastKm of
// Danish land) the nearest; ok false for none. Both tests are the existing
// grid-indexed ones (find, nearest), and the coast test runs only for a
// position outside every postnummer. Land is the kommune layer: the same
// land as the 5 regions, but its 99 features have small bboxes, so the
// search skips nearly all of them (#1224 F2).
func (idx *dagiIndex) gpsPostnummer(lat, lon float64) (DagiArea, bool) {
	x, y, ok := idx.units(lat, lon)
	if !ok {
		return DagiArea{}, false
	}
	if idx.layers[DagiPostnummer].find(x, y) < 0 {
		land := &idx.layers[DagiKommune]
		if land.find(x, y) < 0 && land.nearest(lat, lon, x, y, observerGPSCoastKm, idx.quantum) < 0 {
			return DagiArea{}, false
		}
	}
	// Inside a postnummer the cap is not read. In the strip the nearest
	// code is nearly always within the strip too, and a search that finds
	// one there has the 10 km answer (the nearest of all), so only a miss
	// pays for the 10 km search.
	for _, capKm := range []float64{observerGPSCoastKm, observerPostnummerCapKm} {
		if area, _, _, ok := idx.postnummerPlacement(lat, lon, capKm); ok {
			return area, true
		}
	}
	return DagiArea{}, false
}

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
		area, ok := idx.gpsPostnummer(lat, lon)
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
