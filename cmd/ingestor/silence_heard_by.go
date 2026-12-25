package main

// #1389 M1, review F4 — which observers last heard each repeater, for the
// hidden trial log of likely power cuts.
//
// An observer that goes down takes the repeaters only it hears with it, and
// in M1 that looks like a power cut. M2 will explain such entries away; so
// that it can do that also for the entries logged before it exists, each
// silent member of an entry is logged with the observers that last heard it
// (silence_group_node_observers). This file only remembers them.
//
// What counts as heard is what moves nodes.last_seen, the detector's own
// signal: the debounced relay touch (touchRelayNodesLocked, at most one
// write per node per 5 min) and the advert upsert. So the cost is one
// mutex and a scan of at most silenceHeardByMax entries per such write,
// never more than the write itself; and none at all with the trial off,
// when the list does not exist (Store.silenceHeardBy is nil).

import (
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// silenceHeardByMax is how many observers are kept per node; the most
	// recent are kept.
	silenceHeardByMax = 8
	// silenceHeardByNodes bounds the nodes remembered.
	silenceHeardByNodes = 50000
	// silenceHeardByStale: at the node cap, nodes not heard for this long
	// are dropped first. It is longer than the longest silence a member
	// can have when its entry is logged (maxSilenceHours, at most 72 h,
	// is checked by the detector; most members are minutes silent).
	silenceHeardByStale = 24 * time.Hour
)

// silenceObserverSeen is one observer that heard a node, and when (unix ms).
type silenceObserverSeen struct {
	Observer string
	At       int64
}

type silenceHeardByNode struct {
	seen [silenceHeardByMax]silenceObserverSeen
	n    uint8
}

// silenceHeardBy is the per-node list. Safe for concurrent use: the ingest
// path notes, the trial's runner looks up.
type silenceHeardBy struct {
	mu        sync.Mutex
	nodes     map[string]*silenceHeardByNode
	maxNodes  int
	compacted int64 // unix ms of the last compaction at the cap
}

func newSilenceHeardBy() *silenceHeardBy {
	return &silenceHeardBy{nodes: make(map[string]*silenceHeardByNode), maxNodes: silenceHeardByNodes}
}

// note records that observer heard pubkey at at. An observer already
// listed gets the newer time; a new one takes the oldest slot when full.
func (h *silenceHeardBy) note(pubkey, observer string, at time.Time) {
	if pubkey == "" || observer == "" {
		return
	}
	key := strings.ToLower(pubkey)
	ms := at.UnixMilli()
	h.mu.Lock()
	defer h.mu.Unlock()
	nd := h.nodes[key]
	if nd == nil {
		if len(h.nodes) >= h.maxNodes && !h.compactLocked(ms) {
			return
		}
		nd = &silenceHeardByNode{}
		h.nodes[key] = nd
	}
	oldest := 0
	for i := 0; i < int(nd.n); i++ {
		e := &nd.seen[i]
		if e.Observer == observer {
			if ms > e.At {
				e.At = ms
			}
			return
		}
		if e.At < nd.seen[oldest].At {
			oldest = i
		}
	}
	if int(nd.n) < silenceHeardByMax {
		nd.seen[nd.n] = silenceObserverSeen{Observer: observer, At: ms}
		nd.n++
		return
	}
	if ms > nd.seen[oldest].At {
		nd.seen[oldest] = silenceObserverSeen{Observer: observer, At: ms}
	}
}

// compactLocked drops the nodes not heard for silenceHeardByStale, at most
// once a minute, and reports whether there is room now.
func (h *silenceHeardBy) compactLocked(nowMs int64) bool {
	if nowMs-h.compacted >= time.Minute.Milliseconds() {
		h.compacted = nowMs
		cutoff := nowMs - silenceHeardByStale.Milliseconds()
		for k, nd := range h.nodes {
			newest := int64(0)
			for i := 0; i < int(nd.n); i++ {
				if nd.seen[i].At > newest {
					newest = nd.seen[i].At
				}
			}
			if newest < cutoff {
				delete(h.nodes, k)
			}
		}
	}
	return len(h.nodes) < h.maxNodes
}

// lookup is pubkey's observers, the most recent first; nil when none.
func (h *silenceHeardBy) lookup(pubkey string) []silenceObserverSeen {
	h.mu.Lock()
	nd := h.nodes[strings.ToLower(pubkey)]
	var out []silenceObserverSeen
	if nd != nil && nd.n > 0 {
		out = append(out, nd.seen[:nd.n]...)
	}
	h.mu.Unlock()
	for i := 1; i < len(out); i++ { // insertion sort of at most 8, newest first
		for j := i; j > 0 && (out[j].At > out[j-1].At || out[j].At == out[j-1].At && out[j].Observer < out[j-1].Observer); j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	return out
}

// silenceHeardByRef is the Store's handle on the list: nil until the trial
// turns it on.
type silenceHeardByRef struct {
	p atomic.Pointer[silenceHeardBy]
}

// silenceHeardBy is the list, or nil when the trial is off.
func (s *Store) silenceHeardBy() *silenceHeardBy { return s.heardBy.p.Load() }

// enableSilenceHeardBy turns the list on (once) and returns it.
func (s *Store) enableSilenceHeardBy() *silenceHeardBy {
	if h := s.heardBy.p.Load(); h != nil {
		return h
	}
	s.heardBy.p.CompareAndSwap(nil, newSilenceHeardBy())
	return s.heardBy.p.Load()
}

// noteSilenceHeardBy records an advert's observer when the list is on.
// rxTime is the observation's RFC3339 time, parsed only then.
func (s *Store) noteSilenceHeardBy(pubkey, observer, rxTime string) {
	h := s.heardBy.p.Load()
	if h == nil {
		return
	}
	if t, err := time.Parse(time.RFC3339, rxTime); err == nil {
		h.note(pubkey, observer, t)
	}
}
