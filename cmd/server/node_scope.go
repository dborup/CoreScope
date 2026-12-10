package main

import (
	"net/url"
	"strings"
)

// nodeScope is the Area and DAGI part of a node-list request (#1217): the
// member sets of ?area= and of ?kommune= / ?landsdel= / ?dkregion= /
// ?postnr=, resolved once. /api/nodes and /api/observers both filter by it,
// so an observer is listed under a scope exactly when its own node is.
type nodeScope struct {
	areaRequested bool            // ?area= was given
	areaNodes     map[string]bool // nil: the area did not resolve, matches nothing
	// dagiRequested is set when a DAGI param was given; nil dagiNodes (an
	// unknown code, or no membership) match nothing, like an unknown area.
	dagiRequested bool
	dagiNodes     map[string]bool
	// dagiInfo is the dagi block a DAGI-filtered node list carries; nil
	// without a DAGI param.
	dagiInfo *DagiFilterInfo
}

// nodeListScope resolves the scope params of q. The area set comes from the
// store's 30 s per-area cache (or the DB without a store); the DAGI set from
// one membership snapshot, whose unpositioned count goes into dagiInfo.
func (s *Server) nodeListScope(q url.Values) nodeScope {
	var sc nodeScope
	if area := q.Get("area"); area != "" {
		sc.areaRequested = true
		if s.store != nil {
			sc.areaNodes = s.store.resolveAreaNodes(nodeScopeKey(area, dagiSelection{}))
		} else if s.cfg != nil && s.cfg.Areas != nil {
			if entry, ok := s.cfg.Areas[area]; ok {
				if pks, err := s.db.GetNodePubkeysInArea(entry); err == nil {
					sc.areaNodes = make(map[string]bool, len(pks))
					for _, pk := range pks {
						sc.areaNodes[pk] = true
					}
				}
			}
		}
	}

	// #740 M2: from one membership snapshot. Without a store there is no
	// membership: the filter matches nothing, as an unresolvable area does.
	if d := s.dagiRequest(q); d.asked {
		sc.dagiRequested = true
		sc.dagiInfo = &DagiFilterInfo{}
		var snap *dagiMembershipSnapshot
		if s.store != nil {
			snap = s.store.dagiSnapshot()
		}
		if snap != nil {
			if d.unknown == "" {
				sc.dagiNodes = snap.matching(d.sel)
			}
			sc.dagiInfo.UnpositionedHidden = snap.unpositionedVisible(s.cfg)
		}
	}
	return sc
}

// active reports whether the scope can drop a node.
func (sc nodeScope) active() bool { return sc.areaRequested || sc.dagiRequested }

// passes reports whether the node with this (lowercase) pubkey is in the
// scope: in the area's set when an area was asked for AND in the DAGI set
// when a DAGI param was.
func (sc nodeScope) passes(pubkey string) bool {
	if sc.areaRequested && !sc.areaNodes[pubkey] { // nil (unresolved) matches nothing
		return false
	}
	if sc.dagiRequested && !sc.dagiNodes[pubkey] { // nil (unknown code) matches nothing
		return false
	}
	return true
}

// filterObservers is the observers of resp whose own node is in sc, as a new
// response: the Observers slice is freshly allocated, so resp (the cached
// default entry) is never changed. Observer ids may be stored upper-case;
// the member sets are keyed lowercase. An observer with no node position
// (no node row, or a #1122 approximate placement) is in no member set.
func filterObservers(resp ObserverListResponse, sc nodeScope) ObserverListResponse {
	keep := make([]bool, len(resp.Observers))
	n := 0
	for i := range resp.Observers {
		if sc.passes(strings.ToLower(resp.Observers[i].ID)) {
			keep[i] = true
			n++
		}
	}
	out := resp
	out.Observers = make([]ObserverResp, 0, n) // sized: ObserverResp is large
	for i := range resp.Observers {
		if keep[i] {
			out.Observers = append(out.Observers, resp.Observers[i])
		}
	}
	return out
}

// isObserverScopeParam reports whether a query param of /api/observers is a
// scope param, which is served from the cached default entry.
func isObserverScopeParam(name string) bool {
	if name == "area" {
		return true
	}
	for _, p := range dagiParams {
		if name == p {
			return true
		}
	}
	return false
}

// observersScopeOnly reports whether q holds scope params and nothing else:
// such a request is served from the cached default entry, filtered.
func observersScopeOnly(q url.Values) bool {
	for name := range q {
		if !isObserverScopeParam(name) {
			return false
		}
	}
	return true
}
