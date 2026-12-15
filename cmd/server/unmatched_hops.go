package main

import "time"

// Issue #1340 M1: hop prefixes that match no known node.
//
// A corrupted frame (bad SNR, a damaged header that skips the CRC check)
// often carries a hop that matches no node. With 2- and 3-byte path hashes
// such a hop almost never collides with a real node, so before M1 every one
// became its own "(unknown)" neighbour edge. A real node that is not in the
// DB yet keeps recurring, or is heard by several observers; a corrupted hop
// does neither. So a zero-candidate prefix becomes an edge only once it has
// been seen unmatchedHopMinSightings times, or by unmatchedHopMinObservers
// distinct observers, within one build.
//
// A sighting is one reception: one observation of one packet. A 1-hop
// ADVERT feeds the same prefix twice from one reception (originator ↔
// path[0] and observer ↔ path[last]); both upserts are held for the edges,
// but they count as a single sighting.
//
// These thresholds are constants for now; they belong in the customizer
// later (#1340 "Config / customizer").
const (
	unmatchedHopMinSightings = 3
	unmatchedHopMinObservers = 2
	// unmatchedHopPendingCap bounds the prefixes held per build. Production
	// had 347 unknown neighbours across 104 observers, so 4096 leaves wide
	// headroom; past it the oldest held prefix is evicted (first in, first
	// out) and its sightings are dropped.
	unmatchedHopPendingCap = 4096
)

// heldSighting is one sighting of an unmatched prefix, kept so that the
// edge built on promotion carries every sighting, not only the last.
type heldSighting struct {
	knownPK  string
	observer string
	snr      float64
	hasSNR   bool
	ts       time.Time
}

// unmatchedHopMaxHeld is how many upserts one prefix can hold: a reception
// adds at most two (edge 1 and edge 2 of a 1-hop ADVERT), and a prefix
// promotes on its unmatchedHopMinSightings-th sighting at the latest.
const unmatchedHopMaxHeld = 2 * (unmatchedHopMinSightings - 1)

// pendingHop holds the upserts of one unmatched prefix until it promotes.
type pendingHop struct {
	held [unmatchedHopMaxHeld]heldSighting
	n    int // held upserts
	// sightings counts distinct receptions; lastRx is the reception of the
	// latest held upsert, so a second upsert from it is not a new sighting.
	sightings int
	lastRx    uint64
}

// unmatchedHops is the per-build state for zero-candidate prefixes. It is
// used only by the single goroutine that builds a graph, under g.mu.
type unmatchedHops struct {
	pending map[string]*pendingHop
	// ring gives every pending prefix its own slot; head is the next slot
	// to write. A new prefix overwrites the slot at head, evicting that
	// prefix if it is still pending. A promoted prefix leaves its slot
	// holding a key that is no longer pending, so reusing it evicts nothing.
	ring []string
	head int
	// promoted prefixes add their later sightings straight to their edge.
	// It holds only prefixes that met the rule, so it grows no faster than
	// the edges themselves.
	promoted map[string]struct{}
	evicted  int
}

func newUnmatchedHops() *unmatchedHops {
	return &unmatchedHops{
		pending:  make(map[string]*pendingHop),
		ring:     make([]string, unmatchedHopPendingCap),
		promoted: make(map[string]struct{}),
	}
}

func (u *unmatchedHops) len() int {
	if u == nil {
		return 0
	}
	return len(u.pending)
}

func (u *unmatchedHops) has(prefix string) bool {
	if u == nil {
		return false
	}
	_, ok := u.pending[prefix]
	return ok
}

// observers returns how many distinct observers the held sightings and a
// new sighting by observer add up to. An empty observer never counts.
func (p *pendingHop) observers(observer string) int {
	seen := 0
	for i := 0; i < p.n; i++ {
		o := p.held[i].observer
		if o == "" {
			continue
		}
		dup := false
		for j := 0; j < i; j++ {
			if p.held[j].observer == o {
				dup = true
				break
			}
		}
		if !dup {
			seen++
		}
	}
	if observer != "" {
		fresh := true
		for i := 0; i < p.n; i++ {
			if p.held[i].observer == observer {
				fresh = false
				break
			}
		}
		if fresh {
			seen++
		}
	}
	return seen
}
