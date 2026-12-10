package main

// #1197 M1 — what an observer's approximate placement (#1122) rests on.
//
// The rebuild (computeObserverPostnummer) keeps the contributors the shared
// estimator (estimateFromCandidates) used: at most 20, strongest first, the
// hidden ones and the 30 km outliers already left out, pubkeys and names
// interned per rebuild. Nothing new is queried for it.
//
// Served:
//   - GET /api/observers/{id}: approxNeighbors (the full list) and
//     approxSpreadKm, on the detail only, only for a placed observer;
//   - GET /api/observers/approx-neighbors?ids=…&limit=N: the strongest N
//     (1–20, default 20) of up to 50 observers, for the map, the ≈ help and
//     My Mesh. An id that is unknown, removed since the rebuild, hidden or
//     not placed is absent, so those cases give the same body.
//
// GET /api/observers (the list) is unchanged.
//
// Each neighbour carries its own public position and edge count (both
// already public through /api/nodes/{pk}/neighbors), its weight in whole
// per cent (largest remainder, so a list sums to 100) and its distance from
// the marker shown, the postnummer label point (owner decision on #1197).
// The raw estimate is never stored in the snapshot and never served.
//
// Hidden rules are checked again at serve time over the neighbours' stored
// and live names (one bulk name query with the observers', and only with
// hidden-name prefixes configured). A neighbour hidden since the rebuild
// withholds the observer's whole list until the next rebuild: the
// placement and its count stay, as before. A blacklist or prefix change
// rejects the whole snapshot (visibility generation), as before.
//
// Cost: the snapshot grows by 20 neighbours per placed observer at most
// (about 2.5 MB at 2,000 × 20, TestObserverPlacementSnapshotHeap2000x20); a
// request adds at most 20 haversines per observer served.

import (
	"context"
	"net/http"
	"strconv"
	"strings"
)

const (
	// approxNeighborMaxIDs caps ids on the endpoint.
	approxNeighborMaxIDs = 50
	// approxNeighborMaxLimit is the largest limit and the default: the
	// estimator never keeps more than 20 neighbours.
	approxNeighborMaxLimit = 20
)

// ObserverApproxNeighbor is one neighbour an approximate placement rests on.
type ObserverApproxNeighbor struct {
	Pubkey     string  `json:"pubkey"`
	Name       string  `json:"name"`
	Count      int     `json:"count"`      // packets heard (edge count)
	WeightPct  int     `json:"weightPct"`  // whole %, largest remainder so the list sums to 100
	DistanceKm float64 `json:"distanceKm"` // from the shown marker (label point), 0.1 km
	Lat        float64 `json:"lat"`        // the neighbour's own public position
	Lon        float64 `json:"lon"`
}

// ObserverApproxNeighborSet is one observer's entry on the endpoint.
type ObserverApproxNeighborSet struct {
	ID            string                   `json:"id"`
	SpreadKm      float64                  `json:"spreadKm"`
	NeighborCount int                      `json:"neighborCount"`
	Neighbors     []ObserverApproxNeighbor `json:"neighbors"`
}

// ObserverApproxNeighborsResponse is GET /api/observers/approx-neighbors.
type ObserverApproxNeighborsResponse struct {
	Observers []ObserverApproxNeighborSet `json:"observers"`
}

// placementNeighbor is one stored contributor of a placement: the same
// fields as estimateContributor, kept small (no weight or distance, which
// are computed at serve time).
type placementNeighbor struct {
	pubkey, name string
	lat, lon     float64
	count        int
}

// internString returns the copy of s already in intern, or adds s.
func internString(intern map[string]string, s string) string {
	if v, ok := intern[s]; ok {
		return v
	}
	intern[s] = s
	return s
}

// newObserverPlacement is the placement at area's label point (lat, lon)
// for est: its contributors as neighbours, pubkeys and names interned
// through intern (one map per rebuild), and its spread. est's raw
// Lat/Lon are not kept.
func newObserverPlacement(area DagiArea, lat, lon float64, est positionEstimate, intern map[string]string) observerPostnummerPlacement {
	nbs := make([]placementNeighbor, len(est.Contributors))
	for i, c := range est.Contributors {
		nbs[i] = placementNeighbor{
			pubkey: internString(intern, c.Pubkey), name: internString(intern, c.Name),
			lat: c.Lat, lon: c.Lon, count: c.Count,
		}
	}
	return observerPostnummerPlacement{
		area: area, lat: lat, lon: lon,
		neighborCount: len(nbs), spreadKm: est.SpreadKm, neighbors: nbs,
	}
}

// approxWeightPercents is each count's share of the estimate's weight
// (estimateWeight, so 0 counts as 1) in whole per cent, by the largest
// remainder method: the floors, plus one for the largest remainders (the
// earlier on a tie) until the total is 100. Exact integer arithmetic.
func approxWeightPercents(counts []int) []int {
	out := make([]int, len(counts))
	if len(counts) == 0 {
		return out
	}
	var total int64
	for _, c := range counts {
		total += int64(estimateWeight(c))
	}
	rem := make([]int64, len(counts))
	sum := 0
	for i, c := range counts {
		x := 100 * int64(estimateWeight(c))
		out[i] = int(x / total)
		rem[i] = x % total
		sum += out[i]
	}
	for ; sum < 100; sum++ {
		best := -1
		for i := range rem {
			if rem[i] >= 0 && (best < 0 || rem[i] > rem[best]) {
				best = i
			}
		}
		out[best]++
		rem[best] = -1
	}
	return out
}

// approxNeighborsOf is p's strongest limit neighbours as served: weights
// over the whole list, distances from p's label point.
func approxNeighborsOf(p observerPostnummerPlacement, limit int) []ObserverApproxNeighbor {
	counts := make([]int, len(p.neighbors))
	for i, n := range p.neighbors {
		counts[i] = n.count
	}
	pcts := approxWeightPercents(counts)
	n := min(limit, len(p.neighbors))
	out := make([]ObserverApproxNeighbor, n)
	for i := 0; i < n; i++ {
		nb := p.neighbors[i]
		out[i] = ObserverApproxNeighbor{
			Pubkey: nb.pubkey, Name: nb.name, Count: nb.count, WeightPct: pcts[i],
			DistanceKm: round(haversineKm(p.lat, p.lon, nb.lat, nb.lon), 1),
			Lat:        nb.lat, Lon: nb.lon,
		}
	}
	return out
}

// approxNeighboursVisible reports whether none of nbs is hidden now: the
// #1181 rule over its key, its stored name and its live names (names, from
// hiddenIdentityNames, keyed by lowercase pubkey).
func approxNeighboursVisible(cfg *Config, nbs []placementNeighbor, names map[string][]string) bool {
	for _, n := range nbs {
		if identityHidden(cfg, n.pubkey, append(names[strings.ToLower(n.pubkey)], n.name)...) {
			return false
		}
	}
	return true
}

// parseApproxNeighborIDs is the endpoint's ids: comma separated, trimmed,
// lowercase, without empties and duplicates, the first 50.
func parseApproxNeighborIDs(raw string) []string {
	var out []string
	seen := map[string]bool{}
	for _, id := range strings.Split(raw, ",") {
		id = strings.ToLower(strings.TrimSpace(id))
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
		if len(out) == approxNeighborMaxIDs {
			break
		}
	}
	return out
}

// clampApproxNeighborLimit is the endpoint's limit: 1–20, 20 when missing
// or not a number.
func clampApproxNeighborLimit(raw string) int {
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	switch {
	case err != nil:
		return approxNeighborMaxLimit
	case n < 1:
		return 1
	case n > approxNeighborMaxLimit:
		return approxNeighborMaxLimit
	}
	return n
}

// observerPostnummerWithNeighbours is observerPostnummerFor with each
// placement's neighbour list, nil (withheld) when a neighbour is hidden now.
func (s *Server) observerPostnummerWithNeighbours(ctx context.Context, obs []*Observer, hasReal func(o *Observer) bool) map[string]observerPostnummerPlacement {
	return s.observerPlacementsFor(ctx, obs, hasReal, true)
}

// existingObserverIDs is the subset of ids (lowercase) that still has an
// active observers row (#1201 review N6, R1), so an observer removed since
// the last rebuild is not served from the snapshot while its detail 404s.
// The ingestor stores observer ids verbatim (observerIDRejectReason) and keys
// neighbour edges by their lowercase form, and the snapshot is keyed
// lowercase, so the stored id is compared by strings.ToLower in Go, as the
// rebuild does. SQLite LOWER()/NOCASE fold only ASCII and would miss a label
// such as "Århus". One query over the active roster, the same rows the
// rebuild places from.
func (s *Server) existingObserverIDs(ids []string) (map[string]bool, error) {
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	rows, err := s.db.conn.Query(`SELECT id FROM observers WHERE inactive IS NULL OR inactive = 0`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]bool, len(ids))
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		if id = strings.ToLower(id); want[id] {
			out[id] = true
		}
	}
	return out, rows.Err()
}

// handleObserverApproxNeighbors serves GET /api/observers/approx-neighbors.
func (s *Server) handleObserverApproxNeighbors(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	ids := parseApproxNeighborIDs(q.Get("ids"))
	limit := clampApproxNeighborLimit(q.Get("limit"))
	resp := ObserverApproxNeighborsResponse{Observers: []ObserverApproxNeighborSet{}}
	// Timing (#1201 review N3, a deliberate decision): an id placed at the
	// last rebuild costs more than an unknown or unplaced one (the location
	// and live-name queries run only for placed ids), but every absent case
	// returns the same 200 body. The extra cost tells only that the id was
	// in the snapshot at the last rebuild (at most 5 minutes ago), and the
	// detail already serves a hidden-name observer with 200 and its name,
	// so it reveals nothing new. Not equalised, and no artificial delay.
	if len(ids) > 0 && s.db != nil {
		existing, err := s.existingObserverIDs(ids)
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		obs := make([]*Observer, 0, len(ids))
		for _, id := range ids {
			if existing[id] {
				// Name is left nil: the observer's names are read live.
				obs = append(obs, &Observer{ID: id})
			}
		}
		var realPos map[string]bool
		placements := s.observerPostnummerWithNeighbours(r.Context(), obs, func(o *Observer) bool {
			if realPos == nil { // one query, on the first placed id
				realPos = map[string]bool{}
				for k, loc := range s.db.GetNodeLocationsByKeys(ids) {
					realPos[k] = observerHasRealPosition(loc["lat"], loc["lon"])
				}
			}
			return realPos[o.ID]
		})
		for _, id := range ids {
			p, ok := placements[id]
			if !ok || p.neighbors == nil {
				continue
			}
			resp.Observers = append(resp.Observers, ObserverApproxNeighborSet{
				ID: id, SpreadKm: round(p.spreadKm, 1), NeighborCount: p.neighborCount,
				Neighbors: approxNeighborsOf(p, limit),
			})
		}
	}
	writeJSON(w, resp)
}
