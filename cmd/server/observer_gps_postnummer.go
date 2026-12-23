package main

// #1221 M1 — the postnummer of an observer's own GPS position.
//
// An observer whose own node holds a real position (hasPosition, #1182)
// carries the postnummer that position is in as `postnummer` ({code,
// name}), so the Observers page can show "8200 Aarhus N" where it
// showed "GPS". No label point is served: lat/lon are the position.
//
// The rule (gpsPostnummer, #1224 F1). A GPS position is precise, so unlike
// a #1122 estimate it is not snapped across a border:
//   - inside a postnummer: that code (a street postcode its group);
//   - inside a kommune polygon, in a gap of the postnummer layer: the
//     nearest code (gapPostnummer);
//   - placed in a kommune by locate's coast rule (#1504: outside every
//     kommune but within dagiCoastKm, the 250 m strip of sea the Danish
//     layers already count as Denmark, #1123, and not on foreign land):
//     locate's postnummer, the nearest within the strip that has land in
//     that kommune, or none (coastPostnummer). That keeps an observer on a
//     pier or a boat in a harbour placed, in the same postnummer the node
//     filters give a node there;
//   - anything else (at sea beyond the strip, Germany, Sweden): nothing,
//     and the cell stays "GPS". Flensburg, Helsingborg, Malmö and the
//     German side of the land border get none.
// The postnummer layer is clipped to the kommune land (scripts/build-dagi.py),
// so "inside Denmark" without the strip would be the postnummer test itself.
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

// gpsPostnummer is the postnummer of a GPS position under the rule in the
// file comment, as the filter keys it (a street postcode's group key and
// name); ok false for none. It is locate's answer (the coast rule
// included, #1504), and a position inside a kommune polygon but in a gap
// of the postnummer layer gets the nearest code (gapPostnummer). A coast
// position locate gives no postnummer keeps none: the nearest code there
// can be on the far shore of a fjord (coastPostnummer).
func (idx *dagiIndex) gpsPostnummer(lat, lon float64) (DagiArea, bool) {
	at := idx.locate(lat, lon)
	i := at[DagiPostnummer]
	if i < 0 {
		if at[DagiKommune] < 0 {
			return DagiArea{}, false
		}
		x, y, _ := idx.units(lat, lon)
		if idx.layers[DagiKommune].find(x, y) < 0 {
			return DagiArea{}, false
		}
		if i = idx.gapPostnummer(lat, lon, x, y); i < 0 {
			return DagiArea{}, false
		}
	}
	// A group's members all carry the group's name (dagi.go).
	f := &idx.layers[DagiPostnummer].features[i]
	return DagiArea{Code: f.key, Name: f.area.Name}, true
}

// gapPostnummer is the postnummer feature whose border is nearest a
// position in a gap of the postnummer layer, within dagiCoastKm, else
// within observerPostnummerCapKm; -1 for none. A search that finds one in
// the strip has the answer the wider one would give, so only a miss pays
// for the 10 km search.
func (idx *dagiIndex) gapPostnummer(lat, lon, x, y float64) int32 {
	li := &idx.layers[DagiPostnummer]
	for _, capKm := range []float64{dagiCoastKm, observerPostnummerCapKm} {
		if i := li.nearest(lat, lon, x, y, capKm, idx.quantum); i >= 0 {
			return i
		}
	}
	return -1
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
