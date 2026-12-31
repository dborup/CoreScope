package main

import (
	"sync"
	"time"
)

// Issue #2043: the per-query answer cache of /api/nodes/bulk-health.
//
// One answer walks every observation of every transmission of its nodes,
// and the most recently seen nodes are the busy repeaters: on a mesh with
// ~20 observations per transmission, limit=50 walks more observations than
// the store holds. So an answer is kept per (limit, region, area) for the
// analytics TTL (rfCacheTTL, cacheTTL.analyticsRF), as the other analytics
// answers are. Once stale it is still served at once while one background
// refresh runs (stale-while-revalidate, as the channel list does, #516);
// only a query with no answer yet waits for its walk, and concurrent
// readers of that query share it.

// bulkHealthCacheMax bounds the cached queries (AGENTS.md: no unbounded
// structures). The page asks one query per region/area filter.
const bulkHealthCacheMax = 32

type bulkHealthKey struct {
	limit        int
	region, area string
}

type bulkHealthSlot struct {
	rows       []BulkHealthEntry // shared read-only by every reader
	at         time.Time         // when rows were computed
	ok         bool              // rows holds an answer
	refreshing bool              // a background refresh runs
	ready      chan struct{}     // closed when the first compute ends
}

type bulkHealthCache struct {
	mu    sync.Mutex
	slots map[bulkHealthKey]*bulkHealthSlot
	now   func() time.Time
}

func newBulkHealthCache(now func() time.Time) *bulkHealthCache {
	if now == nil {
		now = time.Now
	}
	return &bulkHealthCache{slots: make(map[bulkHealthKey]*bulkHealthSlot), now: now}
}

// get returns the answer of key: the cached one while younger than ttl; a
// stale one at once, starting one background refresh; otherwise compute's,
// computed once for all concurrent readers. compute reports false for an
// answer that must not be cached (a failed read); that answer is returned
// to its reader only. The returned rows are shared: callers must not modify
// them or what they point to.
func (c *bulkHealthCache) get(key bulkHealthKey, ttl time.Duration, compute func() ([]BulkHealthEntry, bool)) []BulkHealthEntry {
	c.mu.Lock()
	sl := c.slots[key]
	if sl == nil {
		sl = &bulkHealthSlot{ready: make(chan struct{})}
		c.evictLocked()
		c.slots[key] = sl
		c.mu.Unlock()
		rows, ok := compute()
		c.mu.Lock()
		if ok {
			sl.rows, sl.at, sl.ok = rows, c.now(), true
		} else if c.slots[key] == sl {
			delete(c.slots, key) // the next reader tries again
		}
		close(sl.ready)
		c.mu.Unlock()
		return rows
	}
	if !sl.ok {
		ready := sl.ready
		c.mu.Unlock()
		<-ready
		c.mu.Lock()
		rows, ok := sl.rows, sl.ok
		c.mu.Unlock()
		if ok {
			return rows
		}
		rows, _ = compute() // the shared compute failed: this reader's own
		return rows
	}
	if c.now().Sub(sl.at) >= ttl && !sl.refreshing {
		sl.refreshing = true
		go c.refresh(sl, compute)
	}
	rows := sl.rows
	c.mu.Unlock()
	return rows
}

func (c *bulkHealthCache) refresh(sl *bulkHealthSlot, compute func() ([]BulkHealthEntry, bool)) {
	rows, ok := compute()
	c.mu.Lock()
	if ok {
		sl.rows, sl.at = rows, c.now()
	}
	sl.refreshing = false
	c.mu.Unlock()
}

// evictLocked makes room for one more query: it drops the answered query
// computed longest ago. Queries still computing their first answer stay.
func (c *bulkHealthCache) evictLocked() {
	for len(c.slots) >= bulkHealthCacheMax {
		var oldest bulkHealthKey
		found := false
		for k, sl := range c.slots {
			if sl.ok && (!found || sl.at.Before(c.slots[oldest].at)) {
				oldest, found = k, true
			}
		}
		if !found {
			return
		}
		delete(c.slots, oldest)
	}
}

// BulkHealth is GetBulkHealth served from the per-query cache (#2043).
// A store not built by NewPacketStore has no cache and walks every time.
func (s *PacketStore) BulkHealth(limit int, region, area string) []BulkHealthEntry {
	if s.bulkHealth == nil {
		return s.GetBulkHealth(limit, region, area)
	}
	return s.bulkHealth.get(bulkHealthKey{limit: limit, region: region, area: area}, s.rfCacheTTL,
		func() ([]BulkHealthEntry, bool) { return s.computeBulkHealth(limit, region, area) })
}
