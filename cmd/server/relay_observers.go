package main

import (
	"strings"
	"sync"
)

// relay_observers.go — #1829 M2: which observers saw a repeater relay.
//
// The Areas (DAGI) card lists each repeater's seen relay airtime with the
// number of observers that saw it relay: an observer whose own flood path
// named the repeater, in the 24 h the airtime covers. The relay pass
// (computeRepeaterRelaySnapshot) already walks every observation path of
// every candidate transmission to find its relay keys; for a transmission
// in that window it walks them through relayObserverIndex.addTx instead,
// which also records (key, observer) pairs. Older transmissions take the
// unchanged walk, so the extra work is bounded by the window's
// observations.

// relayObsPair is one observer that had one relay key of a transmission in
// its own flood path: key indexes that transmission's keys, obs the index's
// observers.
type relayObsPair struct{ key, obs int32 }

// relayObserverIndex holds one relay pass's pairs. Not safe for concurrent
// use; the pass fills it from its copy of the store (relayTx).
type relayObserverIndex struct {
	byID  map[string]int32 // observer ID as stored → index
	ids   []string         // index → lower-case observer ID
	pairs []relayObsPair
	disp  []int32 // scratch: the display path's key indexes
}

// relayPairsPool keeps the pairs buffer between relay passes: it holds
// only integers, and a pass fills tens of thousands of pairs (one per
// window observation and key), which would otherwise grow from empty
// every 5 minutes.
var relayPairsPool = sync.Pool{New: func() interface{} { b := make([]relayObsPair, 0, 1<<14); return &b }}

func newRelayObserverIndex() *relayObserverIndex {
	return &relayObserverIndex{byID: make(map[string]int32, 256), pairs: (*relayPairsPool.Get().(*[]relayObsPair))[:0]}
}

// release returns the pairs buffer to the pool; r is not used after.
func (r *relayObserverIndex) release() {
	p := r.pairs[:0]
	r.pairs = nil
	relayPairsPool.Put(&p)
}

// relayKeyCollector builds one transmission's relay keys from its hop
// tokens for the relay pass: keys points at that transmission's list, and
// every key found is added to confirmed. Not safe for concurrent use.
type relayKeyCollector struct {
	resolve   *relayTokenResolver
	confirmed map[string]struct{}
	keys      *[]string
}

// index is token's index in the keys (added when new), -1 when the token
// names no identity-safe relay key.
func (c *relayKeyCollector) index(token string) int32 {
	key := c.resolve.key(token)
	if key == "" {
		return -1
	}
	keys := *c.keys
	for i, have := range keys {
		if have == key {
			return int32(i)
		}
	}
	*c.keys = append(keys, key)
	c.confirmed[key] = struct{}{}
	return int32(len(keys))
}

// visit is index as a forEachObservedRelayHop visitor.
func (c *relayKeyCollector) visit(token string) bool {
	c.index(token)
	return true
}

func (r *relayObserverIndex) observer(id string) int32 {
	if i, ok := r.byID[id]; ok {
		return i
	}
	i := int32(len(r.ids))
	r.byID[id] = i
	r.ids = append(r.ids, strings.ToLower(id))
	return i
}

// addTx visits the hops of tx's flood observations as forEachObservedRelayHop
// does (the same tokens, so keyIndex builds the same keys) and records each
// observer once per key it named: a display-path observation each, though
// the display path is resolved once. keys builds the transmission's keys
// (the same ones forEachObservedRelayHop would). Returns the transmission's
// range of pairs. tx must have observations; it is a copy (relayTx), so
// no lock is needed.
func (r *relayObserverIndex) addTx(tx *relayTx, keys *relayKeyCollector) (start, end int32) {
	start = int32(len(r.pairs))
	displayDone := false
	for _, obs := range tx.obs {
		if obs == nil || !tx.route.isFloodObservation(obs) {
			continue
		}
		oi := int32(-1)
		if obs.ObserverID != "" {
			oi = r.observer(obs.ObserverID)
		}
		from := len(r.pairs)
		if obs.PathJSON == tx.path {
			if !displayDone {
				displayDone = true
				r.disp = r.disp[:0]
				for _, token := range tx.parsedPath() {
					if ki := keys.index(token); ki >= 0 {
						r.disp = append(r.disp, ki)
					}
				}
			}
			for _, ki := range r.disp {
				r.add(from, ki, oi)
			}
			continue
		}
		visitPathJSONHops(obs.PathJSON, func(token string) bool {
			r.add(from, keys.index(token), oi)
			return true
		})
	}
	return start, int32(len(r.pairs))
}

// add records (ki, oi) unless one is -1 or this observation (pairs from
// from on) already has ki: a path that names a key twice counts once. The
// same observer in another observation of the transmission is deduplicated
// when the pass counts (relayObserverCounter).
func (r *relayObserverIndex) add(from int, ki, oi int32) {
	if ki < 0 || oi < 0 {
		return
	}
	for _, p := range r.pairs[from:] {
		if p.key == ki {
			return
		}
	}
	r.pairs = append(r.pairs, relayObsPair{key: ki, obs: oi})
}

// relayObserverCounter collects one key's distinct observers over its
// transmissions; reset between keys. Not safe for concurrent use.
type relayObserverCounter struct {
	idx   *relayObserverIndex
	stamp []int32
	gen   int32
	list  []string
}

func newRelayObserverCounter(idx *relayObserverIndex) *relayObserverCounter {
	return &relayObserverCounter{idx: idx, stamp: make([]int32, len(idx.ids))}
}

// reset starts a new key.
func (c *relayObserverCounter) reset() {
	c.gen++
	c.list = nil
}

// add counts the observers of pairs[start:end] that named key index ki.
func (c *relayObserverCounter) add(start, end, ki int32) {
	for _, p := range c.idx.pairs[start:end] {
		if p.key == ki && c.stamp[p.obs] != c.gen {
			c.stamp[p.obs] = c.gen
			c.list = append(c.list, c.idx.ids[p.obs])
		}
	}
}
