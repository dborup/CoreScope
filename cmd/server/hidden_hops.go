package main

import (
	"encoding/json"
	"math"
	"net/http"
	"slices"
	"strings"
)

// Hidden identities as hops (#1023 M2).
//
// M1 leaves a hidden identity's own ADVERT and ANON_REQ packets out. The
// packets it relayed or sent stay served, but its full key must not appear
// in them: a resolved_path entry that names a hidden identity is served as
// null, exactly like a hop that did not resolve, and the packet-path and
// resolve-hops endpoints neither name, key nor position it. The rule and
// the set are M1's (hiddenPredicate over the hiddenPK snapshot, plus the
// live config's blacklists), so hiding still follows the identity's
// current state: renamed back, its hops are served again. The cost is one
// map lookup per hop of a served packet, nothing when no key is hidden,
// and a copy only of a path that has a hidden hop (resolved paths are
// shared with the LRU and must never be written).

// hidesKey reports whether the full key of a hop, a path point or a
// resolve candidate belongs to a hidden identity: in hiddenPK or hidden by
// the live config (both blacklists). Any case.
func (p *hiddenPredicate) hidesKey(key string) bool {
	if p == nil || key == "" {
		return false
	}
	// Stored keys are lower-case (the ingestor normalises them), so the
	// common lookup needs no strings.ToLower, which was 30 % of the cost.
	if _, ok := p.snap.pk[key]; ok {
		return true
	}
	if hasUpperASCII(key) {
		if _, ok := p.snap.pk[strings.ToLower(key)]; ok {
			return true
		}
	}
	return identityHidden(p.cfg, key)
}

// redactPath returns rp with every hidden hop set to nil. It returns rp
// itself when no hop is hidden, a new slice otherwise: rp may be shared.
func (p *hiddenPredicate) redactPath(rp []*string) []*string {
	if p == nil {
		return rp
	}
	for i, h := range rp {
		if h != nil && p.hidesKey(*h) {
			out := slices.Clone(rp)
			for j := i; j < len(out); j++ {
				if out[j] != nil && p.hidesKey(*out[j]) {
					out[j] = nil
				}
			}
			return out
		}
	}
	return rp
}

// redactRaw is redactPath for a stored resolved_path served as raw JSON
// (the grouped list and its SQL fallback): rm itself unless a hop is
// hidden, else the redacted list.
func (p *hiddenPredicate) redactRaw(rm json.RawMessage) interface{} {
	if p == nil {
		return rm
	}
	rp := unmarshalResolvedPath(string(rm))
	if out := p.redactPath(rp); len(out) > 0 && &out[0] != &rp[0] {
		return out
	}
	return rm
}

// redactBroadcast redacts a WebSocket message's resolved_path, top-level
// and in its nested packet. It reads the store's existing message shape
// (the poller builds each message fresh) through the jsonObject alias and
// adds no new untyped structure.
func (p *hiddenPredicate) redactBroadcast(m jsonObject) {
	if p == nil {
		return
	}
	if rp, ok := m["resolved_path"].([]*string); ok {
		m["resolved_path"] = p.redactPath(rp)
	}
	if pkt, ok := m["packet"].(jsonObject); ok {
		if rp, ok := pkt["resolved_path"].([]*string); ok {
			pkt["resolved_path"] = p.redactPath(rp)
		}
	}
}

// hidesIdentity reports whether a key or a name (a neighbour, an observer,
// a node filter) is a hidden identity: hidesKey, or a hidden-name prefix.
func (p *hiddenPredicate) hidesIdentity(pubkey, name string) bool {
	return p != nil && (p.hidesKey(pubkey) || (p.cfg != nil && p.cfg.IsNameHidden(name)))
}

// hidesNeighbour is the hidden test nearestVisiblePositionedNeighbor
// takes; nil when nothing is hidden.
func (p *hiddenPredicate) hidesNeighbour() func(pubkey, name string) bool {
	if p == nil {
		return nil
	}
	return p.hidesIdentity
}

// hiddenHopPredicate is the store's predicate for hops: M1's row predicate,
// or nil when no key can be hidden (an empty hiddenPK and no blacklist),
// so serving a path then costs one pointer test.
func (s *PacketStore) hiddenHopPredicate() *hiddenPredicate {
	p := s.hiddenRowPredicate()
	if p == nil || len(p.snap.pk) > 0 || (p.cfg != nil && (p.cfg.HasNodeBlacklist() || len(p.cfg.obsBlacklistSet()) > 0)) {
		return p
	}
	return nil
}

// hiddenHops is the hop predicate of a request: the store's, or without a
// store the DB and config rule read now (an error fails the request).
func (s *Server) hiddenHops() (*hiddenPredicate, error) {
	if s.store != nil {
		return s.store.hiddenHopPredicate(), nil
	}
	return dbHiddenPredicate(s.db, s.cfg)
}

// hiddenKeysPredicate is the hop predicate of the SQL fallbacks, built
// from the keys the caller resolved (PacketQuery.HiddenSenders); nil when
// there are none.
func hiddenKeysPredicate(keys []string) *hiddenPredicate {
	if len(keys) == 0 {
		return nil
	}
	pk := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		pk[strings.ToLower(k)] = struct{}{}
	}
	return &hiddenPredicate{snap: &hiddenIdentitySnapshot{pk: pk}, from: math.MinInt}
}

// visibleNodeFilters drops the packet-list node filters (a key or a name,
// as resolveNodePubkey reads them) that name a hidden identity: listing a
// hidden node's packets would re-link the hops M2 serves as null, as M1's
// node detail answers 404 (#1023). Nothing hidden costs nothing; else one
// indexed nodes lookup per filter. ok is false when the error is written.
func (s *Server) visibleNodeFilters(w http.ResponseWriter, filters []string) (visible []string, ok bool) {
	hops, err := s.hiddenHops()
	if err != nil {
		writeError(w, 500, err.Error())
		return nil, false
	}
	if hops == nil {
		return filters, true
	}
	visible = filters[:0:0]
	for _, f := range filters {
		if hops.hidesIdentity(f, f) {
			continue
		}
		if s.db != nil {
			if pk := s.db.resolveNodePubkey(f); pk != f && hops.hidesKey(pk) {
				continue
			}
		}
		visible = append(visible, f)
	}
	return visible, true
}
