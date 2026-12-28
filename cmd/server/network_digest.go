// Package main: Network Digest -- third and final piece of dborup's
// requested network-changes tooling (2026-07-29), summarizing New Nodes
// (new_nodes.go) and Node Changes (node_changes.go) activity over a
// rolling window into a single "what happened lately" view.
package main

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"time"
)

const (
	digestDefaultWindow = "7d"
	digestDefaultOrigin = "all"
)

// AreaGrowth is one area's share of new-node activity in a digest window.
type AreaGrowth struct {
	Label string `json:"label"`
	Count int    `json:"count"`
	// Nodes is every new node counted toward this area, newest first
	// (same order as /api/analytics/new-nodes) -- lets the frontend show
	// which specific nodes are behind the count on click, without a
	// second request.
	Nodes []AreaNodeRef `json:"nodes,omitempty"`
}

// AreaNodeRef is a minimal per-node reference within an AreaGrowth entry.
type AreaNodeRef struct {
	PublicKey string `json:"publicKey"`
	Name      string `json:"name,omitempty"`
	FirstSeen string `json:"firstSeen"`
}

// NetworkDigest summarizes New Nodes + Node Changes activity since a
// cutoff time.
type NetworkDigest struct {
	Window        string `json:"window"`
	Origin        string `json:"origin"`
	Since         string `json:"since"`
	NewNodes      int    `json:"newNodes"`
	RoleChanges   int    `json:"roleChanges"`
	NameChanges   int    `json:"nameChanges"`
	PositionMoves int    `json:"positionMoves"`
	Resurrections int    `json:"resurrections"`
	// AreaBreakdown ranks every configured area that had at least one new
	// node in the window, most active first (ties alphabetical). Each
	// node counts toward its single most-specific area only (see
	// AreaForPoint in computeNetworkDigest), so a broad umbrella area
	// doesn't dominate just because it also contains everything else.
	// Omitted when no new node in the window has a known area.
	AreaBreakdown []AreaGrowth `json:"areaBreakdown,omitempty"`
	// NewNodesCapped/ChangesCapped are true when newNodesSQLFetchCap /
	// nodeChangesSQLFetchCap was hit AND the oldest fetched row still
	// falls inside the window -- meaning there may be more qualifying
	// rows older than the cap that were never fetched, so the
	// corresponding counts above are a floor, not an exact total.
	NewNodesCapped bool `json:"newNodesCapped,omitempty"`
	ChangesCapped  bool `json:"changesCapped,omitempty"`
	// Scope is the DAGI area the digest is narrowed to (#1042); absent
	// without a DAGI param.
	Scope *DigestScope `json:"scope,omitempty"`
	// Unpositioned is how many visible nodes have no usable position and so
	// appear in no area (as DagiFilterInfo.UnpositionedHidden); present
	// only with a Scope.
	Unpositioned *int `json:"unpositioned,omitempty"`
	// The regional sections (#1042 M2, network_digest_sections.go), for the
	// scope or nationally; absent without a packet store, and
	// BusiestRepeaters also with DAGI off. origin does not narrow them.
	GoneQuiet        *DigestGoneQuiet        `json:"goneQuiet,omitempty"`
	MissingObservers *DigestMissingObservers `json:"missingObservers,omitempty"`
	BusiestRepeaters *DigestBusiest          `json:"busiestRepeaters,omitempty"`
	// newKeys and backKeys are the keys behind NewNodes and Resurrections,
	// one per counted row (#1781): a share card that reuses this digest
	// drops the identities hidden since it was built (digestCardVisible).
	newKeys, backKeys []string
}

// DigestScope names the DAGI area of a scoped digest.
type DigestScope struct {
	// Param is the query param: kommune, landsdel, dkregion or postnr.
	Param string `json:"param"`
	// Code is the area's filter code: a street postcode gives its group's.
	Code string `json:"code"`
	Name string `json:"name"`
}

// matchesOrigin reports whether a domestic/foreign flag satisfies the
// requested origin filter ("all" | "domestic" | "foreign"); unrecognized
// values behave like "all", matching handleNetworkDigest's own
// validation already having rejected anything else.
func matchesOrigin(foreign bool, origin string) bool {
	switch origin {
	case "domestic":
		return !foreign
	case "foreign":
		return foreign
	default:
		return true
	}
}

// inDigestScope reports whether pk is in the digest's scope: every key
// without one (members nil).
func inDigestScope(members map[string]bool, pk string) bool {
	return members == nil || members[pk]
}

// computeNetworkDigest summarizes New Nodes and Node Changes activity
// since the given cutoff, optionally narrowed to "domestic" or "foreign"
// nodes only (origin == "all" for no filtering).
//
// Reuses computeNewNodes/fetchNodeChanges (with their existing
// blacklist filtering -- for node changes the full identityHidden rule,
// #1015 -- and, for new nodes, resurrection exclusion) rather
// than re-querying from scratch. Counts are exact up to
// newNodesSQLFetchCap/nodeChangesSQLFetchCap (500) rows fetched from
// each -- a deliberate tradeoff favoring reuse over a second set of
// dedicated COUNT queries. On networks with enough churn to exceed the
// cap within the requested window (observed on this deployment's 30d
// window), the affected counts become a floor rather than an exact
// total; NewNodesCapped/ChangesCapped flag that case so the frontend can
// render e.g. "500+" instead of a falsely-precise number. The new-nodes
// capped check runs against what SQL returned (fetchNewNodes' scanned
// count and oldest scanned first_seen), before identity filtering and the
// origin filter, since it's asking "did the SQL LIMIT cut off rows we
// didn't see" -- hidden rows dropped from the list don't change that
// (#1009). ChangesCapped is still based on computeNodeChanges' filtered
// list.
//
// members narrows every count, and areaBreakdown, to the nodes whose key is
// in it (#1042: a DAGI area's member set); nil applies no narrowing, and an
// empty set filters everything out. The capped flags are not narrowed:
// the fetch cap is network-wide, so a scoped count can be a floor even when
// the area itself had little activity.
func (s *Server) computeNetworkDigest(since time.Time, origin string, members map[string]bool) (*NetworkDigest, error) {
	digest := &NetworkDigest{Since: since.UTC().Format(time.RFC3339)}

	newNodes, scanned, oldestScanned, err := s.fetchNewNodes(newNodesSQLFetchCap)
	if err != nil {
		return nil, err
	}
	areaNodes := map[string][]AreaNodeRef{}
	for _, n := range newNodes {
		if !matchesOrigin(n.Foreign, origin) || !inDigestScope(members, n.PublicKey) {
			continue
		}
		t, perr := time.Parse(time.RFC3339, n.FirstSeen)
		if perr != nil || t.Before(since) {
			continue
		}
		digest.NewNodes++
		digest.newKeys = append(digest.newKeys, n.PublicKey)
		// Most-specific area only (AreaForPoint), not every overlapping
		// area (AreaKeysForPoint/n.Areas) -- a broad umbrella area like
		// "Europa" contains virtually every node, so tallying all
		// matches makes it "win" Most Growth every time regardless of
		// where the real activity is. AreaForPoint already exists for
		// exactly this per-node "which area does this belong to"
		// question (smallest bounding box wins on overlap).
		if n.Lat != nil && n.Lon != nil && len(s.cfg.Areas) > 0 {
			if label, ok := AreaForPoint(*n.Lat, *n.Lon, s.cfg.Areas); ok {
				// newNodes is already newest-first (computeNewNodes'
				// ORDER BY first_seen DESC), so appending here preserves
				// that order within each area without a separate sort.
				areaNodes[label] = append(areaNodes[label], AreaNodeRef{PublicKey: n.PublicKey, Name: n.Name, FirstSeen: n.FirstSeen})
			}
		}
	}
	if scanned == newNodesSQLFetchCap {
		if t, perr := time.Parse(time.RFC3339, oldestScanned); perr == nil && !t.Before(since) {
			digest.NewNodesCapped = true
		}
	}
	if len(areaNodes) > 0 {
		areas := make([]AreaGrowth, 0, len(areaNodes))
		for label, nodes := range areaNodes {
			areas = append(areas, AreaGrowth{Label: label, Count: len(nodes), Nodes: nodes})
		}
		sort.Slice(areas, func(i, j int) bool {
			if areas[i].Count != areas[j].Count {
				return areas[i].Count > areas[j].Count
			}
			return areas[i].Label < areas[j].Label
		})
		digest.AreaBreakdown = areas
	}

	changes, changesScanned, oldestChangeScanned, err := s.fetchNodeChanges(nodeChangesSQLFetchCap)
	if err != nil {
		return nil, err
	}
	// computeNodeChanges already resolves each entry's current
	// foreign_advert (c.Foreign) via its own bulk lookup, so no separate
	// query is needed here.
	for _, c := range changes {
		if !matchesOrigin(c.Foreign, origin) || !inDigestScope(members, c.PublicKey) {
			continue
		}
		t, perr := time.Parse(time.RFC3339, c.DetectedAt)
		if perr != nil || t.Before(since) {
			continue
		}
		switch c.ChangeType {
		case "role":
			digest.RoleChanges++
		case "name":
			digest.NameChanges++
		case "position":
			digest.PositionMoves++
		case "resurrected":
			digest.Resurrections++
			digest.backKeys = append(digest.backKeys, c.PublicKey)
		}
	}
	// Based on what SQL returned, before identity filtering (#1015): hidden
	// rows dropped from the list don't change whether the LIMIT cut rows off.
	if changesScanned == nodeChangesSQLFetchCap {
		if t, perr := time.Parse(time.RFC3339, oldestChangeScanned); perr == nil && !t.Before(since) {
			digest.ChangesCapped = true
		}
	}
	return digest, nil
}

// handleNetworkDigest serves Tools > Network Digest: a rolling-window
// summary of New Nodes + Node Changes activity. Defaults to a 7-day
// window, same "d" suffix convention as other window query params in
// this codebase (parseWindowDuration), and an "all" origin (same
// All/Domestic/Foreign vocabulary as Tools > New Nodes' toggle).
func (s *Server) handleNetworkDigest(w http.ResponseWriter, r *http.Request) {
	window := r.URL.Query().Get("window")
	if window == "" {
		window = digestDefaultWindow
	}
	dur, err := parseWindowDuration(window)
	if err != nil {
		writeError(w, 400, "invalid window: "+window)
		return
	}
	origin := r.URL.Query().Get("origin")
	if origin == "" {
		origin = digestDefaultOrigin
	}
	if origin != "all" && origin != "domestic" && origin != "foreign" {
		writeError(w, 400, "invalid origin: "+origin)
		return
	}
	sc, err := s.networkDigestScope(r.URL.Query())
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	digest, err := s.buildNetworkDigest(r.Context(), time.Now().UTC(), window, dur, origin, sc)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, digest)
}

// buildNetworkDigest is the one typed calculation for the JSON page and
// its share card. Do not retain the result past a request: newly hidden
// identities must be removed from both readers on the next request.
func (s *Server) buildNetworkDigest(ctx context.Context, now time.Time, window string, dur time.Duration, origin string, sc *digestScopeReq) (*NetworkDigest, error) {
	var members map[string]bool
	if sc != nil {
		members = sc.members
	}
	since := now.Add(-dur)
	digest, err := s.computeNetworkDigest(since, origin, members)
	if err == nil {
		err = s.addDigestSections(ctx, digest, now, since, sc)
	}
	if err != nil {
		return nil, err
	}
	digest.Window = window
	digest.Origin = origin
	if sc != nil {
		digest.Scope, digest.Unpositioned = sc.scope, &sc.unpositioned
	}
	return digest, nil
}

// digestScopeReq is a scoped digest request's area.
type digestScopeReq struct {
	scope        *DigestScope
	layer        DagiLayer
	sel          dagiSelection
	snap         *dagiMembershipSnapshot
	members      map[string]bool
	unpositioned int
}

// networkDigestScope reads a digest request's DAGI param (#1042): at most
// one, a known code, and DAGI on, else it returns an error. Without a DAGI param it returns nil
// and touches neither the index nor the store. With one it returns the
// area, its member set (from the membership
// snapshot the Nodes filter reads, as fresh as the node snapshot: a node
// counts in the area its current position is in) and the visible nodes
// without a usable position, which are in no area. A node that is no
// longer in the nodes table (moved to inactive_nodes) is in no area
// either, so its changes count nationally only: the scopes need not add
// up to the national total. (M2's gone-quiet section places such a node by
// its inactive_nodes position; the counts above stay as they are.)
func (s *Server) networkDigestScope(q url.Values) (*digestScopeReq, error) {
	d := s.dagiRequest(q)
	if !d.asked {
		return nil, nil
	}
	// DAGI off first: its parser then reports every code as unknown.
	if s.dagiIndex() == nil {
		return nil, errors.New("DAGI is off")
	}
	if d.unknown != "" {
		return nil, errors.New("unknown " + d.unknown)
	}
	layer, n := DagiLayer(-1), 0
	for l, key := range d.sel {
		if key != "" {
			layer, n = DagiLayer(l), n+1
		}
	}
	if n != 1 {
		return nil, errors.New("one DAGI area param at most")
	}
	if s.store == nil {
		return nil, errors.New("no packet store, so no area membership")
	}
	snap := s.store.dagiSnapshot()
	if snap == nil || snap.idx == nil {
		return nil, errors.New("DAGI is off")
	}
	key := d.sel[layer]
	scope := &DigestScope{Param: dagiParams[layer], Code: key}
	table := dagiAreaSlotsFor(snap.idx)
	if si, ok := table.slotOf[layer][key]; ok {
		scope.Name = table.slots[si].name
	}
	return &digestScopeReq{scope: scope, layer: layer, sel: d.sel, snap: snap,
		members: snap.matching(d.sel), unpositioned: snap.unpositionedVisible(s.cfg)}, nil
}
