package geofilter

import (
	"math"
	"sync"
)

// ForeignRule classifies a stored position for reporting (#1342). Admission
// and the historical foreign_advert flag still use PassesFilter directly.
// Inputs are immutable for the lifetime of a rule.
type ForeignRule struct {
	DAGI         func(lat, lon float64) (foreign, decided bool)
	Home, Filter *Config
}

// Classification distinguishes geographic evidence from an ingest flag.
type Classification struct {
	Foreign bool
	Source  string
}

func usableBoundary(g *Config) bool {
	if g == nil {
		return false
	}
	if len(g.Polygon) >= 3 {
		return true
	}
	return g.LatMin != nil && g.LatMax != nil && g.LonMin != nil && g.LonMax != nil &&
		*g.LatMin <= *g.LatMax && *g.LonMin <= *g.LonMax
}

// Classify takes raw coordinates, before display rounding. As in the
// growth directory, missing, zero and out-of-range coordinates are no fix.
func (r ForeignRule) Classify(lat, lon float64, flag bool) Classification {
	if lat != 0 && lon != 0 && math.Abs(lat) <= 90 && math.Abs(lon) <= 180 {
		if r.DAGI != nil {
			if foreign, ok := r.DAGI(lat, lon); ok {
				return Classification{foreign, "dagi"}
			}
		}
		if usableBoundary(r.Home) {
			return Classification{!PassesFilter(lat, lon, r.Home), "homeArea"}
		}
		if usableBoundary(r.Filter) {
			return Classification{!PassesFilter(lat, lon, r.Filter), "geofilter"}
		}
	}
	return Classification{flag, "flag"}
}

type nodePosition struct {
	lat, lon float64
	result   Classification
}

// ForeignCache keeps one position per identity across pages, requests and
// directory refreshes. Replace the cache when the configured boundary changes.
type ForeignCache struct {
	rule  ForeignRule
	mu    sync.Mutex
	nodes map[string]nodePosition
}

func NewForeignCache(rule ForeignRule) *ForeignCache {
	return &ForeignCache{rule: rule, nodes: make(map[string]nodePosition)}
}

func (c *ForeignCache) Lookup(key string, lat, lon float64, flag bool) Classification {
	c.mu.Lock()
	defer c.mu.Unlock()
	n, known := c.nodes[key]
	if known && n.lat == lat && n.lon == lon {
		if n.result.Source == "flag" {
			return Classification{flag, "flag"}
		}
		return n.result
	}
	result := c.rule.Classify(lat, lon, flag)
	// Same ceiling as a daily directory read. A long-running process can
	// see more distinct identities than are present at any one time.
	// A move does not increase the key count. Only a genuinely new key
	// at the limit needs room. Evict one entry, never the whole roster.
	if !known && len(c.nodes) >= 500000 {
		for old := range c.nodes {
			delete(c.nodes, old)
			break
		}
	}
	c.nodes[key] = nodePosition{lat, lon, result}
	return result
}
