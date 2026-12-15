package main

import (
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

// The #2073 advert route breakdown (asked for with include=advertRoutes)
// scans all of a node's ADVERT rows: a table lookup per row, ~110 ms for a
// node with 50,000 adverts on a 1,000,000-transmission database on an Apple
// M5 and about three times that on a 4-vCPU server
// (node_advert_routes_bench_test.go). The result is cached per pubkey so
// repeated views do not rescan:
//   - nodeAdvertRouteTTL bounds staleness from changes that do not add a
//     row - a route_mask promoted to mixed, the backfill, the windows
//     sliding;
//   - a newer transmission from the node invalidates its entry alone (read
//     from the covering from_pubkey index), debounced so a node that adverts
//     every few seconds is rescanned at most once per nodeAdvertRouteDebounce;
//   - at most nodeAdvertRouteCacheMax entries, expired ones dropped on every
//     put and the oldest evicted first. An entry holds up to 4 x 20 lean
//     rows (no observation arrays, but raw_hex and decoded_json), measured
//     at ~2.5 KB of heap per row: ~125 KB for a typical entry (~52 rows),
//     ~200 KB at the 80-row maximum, so ~16 MB for 128 typical entries and
//     at most ~25 MB;
//   - concurrent misses for one pubkey share a single scan (singleflight).
//
// These are hardcoded for now; like the other cache TTLs they are candidates
// for config.
const (
	nodeAdvertRouteTTL      = 30 * time.Second
	nodeAdvertRouteDebounce = 5 * time.Second
	nodeAdvertRouteCacheMax = 128
)

// The My Mesh summary (#1303 M1) needs only the intervals (~200 bytes), not
// the ~125 KB of rows, for up to accounts.maxMyNodes (200) nodes per
// request: more than nodeAdvertRouteCacheMax, so the row cache alone would
// rescan on every request. Every scan therefore also stores its intervals
// here, for longer and for more nodes:
//   - the same invalidation by the node's newest transmission id, with the
//     same debounce, so a new advert is picked up within seconds;
//   - nodeAdvertIntervalTTL bounds what that misses (a route_mask
//     promotion, the backfill, the window sliding), which moves an interval
//     estimate over days, not minutes;
//   - at most nodeAdvertIntervalCacheMax entries (4 x the default
//     maxMyNodes, ~200 KB), expired ones dropped on every put and the
//     oldest evicted first.
const (
	nodeAdvertIntervalTTL      = 10 * time.Minute
	nodeAdvertIntervalCacheMax = 800
)

type nodeAdvertIntervalEntry struct {
	intervals NodeAdvertIntervals
	latestID  int64
	at        time.Time
}

type nodeAdvertRouteEntry struct {
	byRoute   NodeAdvertsByRoute
	counts    NodeAdvertCounts
	intervals NodeAdvertIntervals // #245, derived from byRoute
	latestID  int64               // the node's newest transmission id when computed
	at        time.Time
}

// nodeAdvertRouteCache is usable as a zero value. Cached rows are shared
// between responses and never mutated after put.
type nodeAdvertRouteCache struct {
	mu       sync.Mutex
	entries  map[string]nodeAdvertRouteEntry
	lean     map[string]nodeAdvertIntervalEntry // intervals only, see nodeAdvertIntervalTTL
	flight   singleflight.Group
	onLookup func() // test hook: called once per nodeAdvertRoutes call
	onScan   func() // test hook: called once per scan
}

func (c *nodeAdvertRouteCache) get(pubkey string, latestID int64, now time.Time) (nodeAdvertRouteEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[pubkey]
	if !ok {
		return e, false
	}
	age := now.Sub(e.at)
	if age >= nodeAdvertRouteTTL || (e.latestID != latestID && age >= nodeAdvertRouteDebounce) {
		delete(c.entries, pubkey)
		return e, false
	}
	return e, true
}

// put stores e, dropping expired entries first and then, if still full, the
// oldest one. O(nodeAdvertRouteCacheMax) under the lock, no I/O.
func (c *nodeAdvertRouteCache) put(pubkey string, e nodeAdvertRouteEntry, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]nodeAdvertRouteEntry)
	}
	for k, v := range c.entries {
		if now.Sub(v.at) >= nodeAdvertRouteTTL {
			delete(c.entries, k)
		}
	}
	if _, ok := c.entries[pubkey]; !ok && len(c.entries) >= nodeAdvertRouteCacheMax {
		oldest := ""
		for k, v := range c.entries {
			if oldest == "" || v.at.Before(c.entries[oldest].at) {
				oldest = k
			}
		}
		delete(c.entries, oldest)
	}
	c.entries[pubkey] = e
}

// getIntervals is get for the lean intervals cache.
func (c *nodeAdvertRouteCache) getIntervals(pubkey string, latestID int64, now time.Time) (NodeAdvertIntervals, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.lean[pubkey]
	if !ok {
		return NodeAdvertIntervals{}, false
	}
	age := now.Sub(e.at)
	if age >= nodeAdvertIntervalTTL || (e.latestID != latestID && age >= nodeAdvertRouteDebounce) {
		delete(c.lean, pubkey)
		return NodeAdvertIntervals{}, false
	}
	return e.intervals, true
}

// putIntervals is put for the lean intervals cache:
// O(nodeAdvertIntervalCacheMax) under the lock, only when a scan ran.
func (c *nodeAdvertRouteCache) putIntervals(pubkey string, e nodeAdvertIntervalEntry, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.lean == nil {
		c.lean = make(map[string]nodeAdvertIntervalEntry)
	}
	if _, ok := c.lean[pubkey]; !ok && len(c.lean) >= nodeAdvertIntervalCacheMax {
		oldest := ""
		for k, v := range c.lean {
			if now.Sub(v.at) >= nodeAdvertIntervalTTL {
				delete(c.lean, k)
			} else if oldest == "" || v.at.Before(c.lean[oldest].at) {
				oldest = k
			}
		}
		if len(c.lean) >= nodeAdvertIntervalCacheMax {
			delete(c.lean, oldest)
		}
	}
	c.lean[pubkey] = e
}

// refillIntervals puts a row-cache hit's intervals into the lean cache when
// it lacks them (evicted or expired there first), keeping the row's own
// time and newest id, so the lean TTL still counts from the scan (#1331 I10).
func (c *nodeAdvertRouteCache) refillIntervals(pubkey string, e nodeAdvertRouteEntry, now time.Time) {
	c.mu.Lock()
	_, ok := c.lean[pubkey]
	c.mu.Unlock()
	if !ok {
		c.putIntervals(pubkey, nodeAdvertIntervalEntry{intervals: e.intervals, latestID: e.latestID, at: e.at}, now)
	}
}

func (c *nodeAdvertRouteCache) leanLen() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.lean)
}

func (c *nodeAdvertRouteCache) len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}

// latestTransmissionIDForNode is the node's newest transmission id (0 when
// none), an index-only read of idx_transmissions_from_pubkey.
func (db *DB) latestTransmissionIDForNode(pubkey string) (int64, error) {
	var id int64
	err := db.conn.QueryRow(`SELECT COALESCE(MAX(id), 0) FROM transmissions WHERE from_pubkey = ?`, pubkey).Scan(&id)
	return id, err
}

// nodeAdvertRouteResult is the breakdown for one request. floodAdvertCount7d
// is set only when this request ran the scan itself (not a cache hit, not a
// scan shared with a concurrent request): then it is the node's fresh
// flood_advert_count_7d and CountFloodAdvertsForNode can be skipped. It is
// never cached.
type nodeAdvertRouteResult struct {
	byRoute            NodeAdvertsByRoute
	counts             NodeAdvertCounts
	intervals          NodeAdvertIntervals
	floodAdvertCount7d *int
}

// nodeAdvertRouteScan is what one scan hands to singleflight.
type nodeAdvertRouteScan struct {
	entry   nodeAdvertRouteEntry
	flood7d int
}

// nodeAdvertRoutes is GetNodeAdvertRoutes through the per-pubkey cache; the
// route_mask backfill status is read fresh (it has its own short cache).
// Callers apply the privacy gates first: this is only reached for a visible
// identity that asked for the breakdown.
func (s *Server) nodeAdvertRoutes(pubkey string, now time.Time) (nodeAdvertRouteResult, error) {
	c := &s.advertRoutes
	if c.onLookup != nil {
		c.onLookup()
	}
	latestID, err := s.db.latestTransmissionIDForNode(pubkey)
	if err != nil {
		return nodeAdvertRouteResult{}, err
	}
	res, _, _, err := s.nodeAdvertRoutesAt(pubkey, latestID, now, true)
	return res, err
}

// nodeAdvertRoutesAt is nodeAdvertRoutes with the node's newest transmission
// id already read (the My Mesh summary reads them in bulk, #1303 M1). With
// allowScan false a cache miss does no I/O and returns ok false: the caller
// is out of scan budget. scanned reports whether this call ran (or waited
// for) a scan.
func (s *Server) nodeAdvertRoutesAt(pubkey string, latestID int64, now time.Time, allowScan bool) (res nodeAdvertRouteResult, ok, scanned bool, err error) {
	c := &s.advertRoutes
	e, hit := c.get(pubkey, latestID, now)
	if !hit {
		if !allowScan {
			return nodeAdvertRouteResult{}, false, false, nil
		}
		scanned = true
		// singleflight runs fn in the calling goroutine of the one request
		// that scans; the others wait and see ran == false.
		ran := false
		v, err, _ := c.flight.Do(pubkey, func() (interface{}, error) {
			ran = true
			if c.onScan != nil {
				c.onScan()
			}
			byRoute, counts, flood7d, err := s.db.GetNodeAdvertRoutes(pubkey, nodeAdvertRouteLimit, now, floodAdvertRowCap)
			if err != nil {
				return nil, err
			}
			fresh := nodeAdvertRouteEntry{byRoute: byRoute, counts: counts, intervals: nodeAdvertIntervals(byRoute), latestID: latestID, at: now}
			c.put(pubkey, fresh, now)
			c.putIntervals(pubkey, nodeAdvertIntervalEntry{intervals: fresh.intervals, latestID: latestID, at: now}, now)
			return nodeAdvertRouteScan{entry: fresh, flood7d: flood7d}, nil
		})
		if err != nil {
			return nodeAdvertRouteResult{}, false, scanned, err
		}
		scan := v.(nodeAdvertRouteScan)
		e = scan.entry
		if ran {
			res.floodAdvertCount7d = &scan.flood7d
		}
	} else {
		c.refillIntervals(pubkey, e, now)
	}
	res.byRoute, res.counts, res.intervals = e.byRoute, e.counts, e.intervals
	res.counts.RouteMaskBackfill = s.db.routeMaskBackfillStatus()
	return res, true, scanned, nil
}
