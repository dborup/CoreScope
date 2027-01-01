package main

import (
	"context"
	"database/sql"
	"log"
	"slices"
	"strings"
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
// answers are. Between one and two TTLs old it is still served at once
// while one background walk refreshes it (stale-while-revalidate, as the
// channel list does, #516). An answer two TTLs old or older counts as a
// miss: the reader waits for a walk, so no answer is ever served more than
// two TTLs plus one walk after it was computed. Concurrent readers of one
// query share one walk.
//
// The cached rows carry the walk's figures only. Who may be shown (the
// node's current name, the blacklists, hidden observers) is decided per
// request by the handler, so hiding never waits for a refresh.

const (
	// bulkHealthCacheMax bounds the cached queries. The page asks one query
	// per region/area filter.
	bulkHealthCacheMax = 32
	// bulkHealthCacheMaxBytes bounds the memory of all cached answers
	// together, as bulkHealthRowsBytes estimates it. A row's size depends on
	// how many observers heard its node (one direct and one relay entry per
	// observer), and one area answer can hold up to computeBulkHealth's
	// 10,000 rows, so a row count alone does not bound the bytes. An answer
	// larger than this is served but not kept.
	bulkHealthCacheMaxBytes = 16 << 20
	// What one row holds, for bulkHealthRowsBytes: the BulkHealthEntry
	// (208 B) with its boxed name/role/position and stats timestamps; a
	// direct Heard By entry (96 B) with its two averages; a relay one (48 B).
	// Observer IDs, names and timestamps share the store's strings.
	bulkHealthRowBytes    = 320
	bulkHealthDirectBytes = 128
	bulkHealthRelayBytes  = 48
	// bulkHealthMaxWalks caps walks running at once, first walks and
	// background refreshes together (as channelListMaxRefreshes caps the
	// channel list's). A first walk waits for a free turn; a refresh that
	// finds none is not started, and the next stale reader tries again.
	bulkHealthMaxWalks = 2
)

type bulkHealthKey struct {
	limit        int
	region, area string
}

type bulkHealthSlot struct {
	rows   []BulkHealthEntry // shared read-only by every reader
	bytes  int               // bulkHealthRowsBytes(rows)
	at     time.Time         // when rows were computed
	ok     bool              // rows holds an answer
	flight chan struct{}     // non-nil while a walk of this key runs; closed when it ends
}

type bulkHealthCache struct {
	mu    sync.Mutex
	slots map[bulkHealthKey]*bulkHealthSlot
	bytes int // bulkHealthRowsBytes of every answered slot together
	now   func() time.Time
	turns chan struct{} // one token per running walk, bulkHealthMaxWalks in all
}

func newBulkHealthCache(now func() time.Time) *bulkHealthCache {
	if now == nil {
		now = time.Now
	}
	return &bulkHealthCache{
		slots: make(map[bulkHealthKey]*bulkHealthSlot),
		now:   now,
		turns: make(chan struct{}, bulkHealthMaxWalks),
	}
}

// get returns the answer of key: the cached one while younger than ttl; a
// stale one younger than 2×ttl at once, starting one background refresh;
// otherwise a fresh walk's, shared with every concurrent reader of key.
// compute reports false for an answer that must not be cached (a failed
// read); that answer is returned to its reader only. A panic in compute
// reaches the reader that ran it (net/http recovers it, as before the
// cache) and leaves the cache as if the walk had failed. The returned rows
// are shared: callers must not modify them or what they point to.
func (c *bulkHealthCache) get(key bulkHealthKey, ttl time.Duration, compute func() ([]BulkHealthEntry, bool)) []BulkHealthEntry {
	rows, _ := c.getContext(context.Background(), key, ttl, compute)
	return rows
}

// getContext is get for one request: a reader whose ctx ends while it waits
// for another reader's walk or for a free walk turn stops waiting and gets
// ctx's error (#2120). A walk that already runs is not cancelled.
func (c *bulkHealthCache) getContext(ctx context.Context, key bulkHealthKey, ttl time.Duration, compute func() ([]BulkHealthEntry, bool)) ([]BulkHealthEntry, error) {
	for {
		c.mu.Lock()
		sl := c.slots[key]
		if sl != nil && sl.ok {
			age := c.now().Sub(sl.at)
			if age < 2*ttl {
				if age >= ttl {
					c.startRefreshLocked(key, sl, compute)
				}
				rows := sl.rows
				c.mu.Unlock()
				return rows, nil
			}
		}
		// A miss: no answer yet, or one too old to serve.
		if sl != nil && sl.flight != nil {
			flight := sl.flight
			c.mu.Unlock()
			select {
			case <-flight:
				continue // use its answer, or walk if it failed
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		if sl == nil {
			if !c.makeRoomLocked() {
				c.mu.Unlock()
				return c.walkUncached(ctx, compute) // every slot is computing
			}
			sl = &bulkHealthSlot{}
			c.slots[key] = sl
		}
		sl.flight = make(chan struct{})
		c.mu.Unlock()
		return c.walkInto(ctx, key, sl, compute)
	}
}

// walkInto runs compute for key's slot once a walk turn is free and stores
// its answer. The deferred finish also runs when compute panics. A reader
// whose ctx ends before a turn is free ends the walk as a failed one, so
// the readers waiting on it walk themselves.
func (c *bulkHealthCache) walkInto(ctx context.Context, key bulkHealthKey, sl *bulkHealthSlot, compute func() ([]BulkHealthEntry, bool)) (rows []BulkHealthEntry, err error) {
	select {
	case c.turns <- struct{}{}:
	case <-ctx.Done():
		c.finish(key, sl, nil, false)
		return nil, ctx.Err()
	}
	ok := false
	defer func() {
		<-c.turns
		c.finish(key, sl, rows, ok)
	}()
	rows, ok = compute()
	return rows, nil
}

// walkUncached runs compute in a walk turn without caching its answer.
func (c *bulkHealthCache) walkUncached(ctx context.Context, compute func() ([]BulkHealthEntry, bool)) ([]BulkHealthEntry, error) {
	select {
	case c.turns <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	defer func() { <-c.turns }()
	rows, _ := compute()
	return rows, nil
}

// startRefreshLocked starts one background walk of key's stale answer
// unless one runs or no walk turn is free. A panic in it is logged and
// counts as a failed refresh: the old answer stays. The caller holds c.mu.
func (c *bulkHealthCache) startRefreshLocked(key bulkHealthKey, sl *bulkHealthSlot, compute func() ([]BulkHealthEntry, bool)) {
	if sl.flight != nil {
		return
	}
	select {
	case c.turns <- struct{}{}:
	default:
		return
	}
	sl.flight = make(chan struct{})
	go func() {
		var rows []BulkHealthEntry
		ok := false
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[bulk-health] background refresh panicked: %v", r)
				rows, ok = nil, false
			}
			<-c.turns
			c.finish(key, sl, rows, ok)
		}()
		rows, ok = compute()
	}()
}

// finish ends sl's walk: a good answer replaces the slot's (unless the slot
// was evicted meanwhile or the answer is over the row budget); a failed
// first walk drops the slot so the next reader walks again; a failed
// refresh keeps the old answer. Readers waiting on the walk are released.
func (c *bulkHealthCache) finish(key bulkHealthKey, sl *bulkHealthSlot, rows []BulkHealthEntry, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	close(sl.flight)
	sl.flight = nil
	if c.slots[key] != sl {
		return
	}
	if !ok {
		if !sl.ok {
			c.dropLocked(key)
		}
		return
	}
	size := bulkHealthRowsBytes(rows)
	if size > bulkHealthCacheMaxBytes {
		c.dropLocked(key) // served to its reader, never kept
		return
	}
	if sl.ok {
		c.bytes -= sl.bytes
	}
	sl.rows, sl.bytes, sl.at, sl.ok = rows, size, c.now(), true
	c.bytes += size
	for c.bytes > bulkHealthCacheMaxBytes && c.evictOldestLocked(sl) {
	}
}

func (c *bulkHealthCache) dropLocked(key bulkHealthKey) {
	if sl := c.slots[key]; sl != nil && sl.ok {
		c.bytes -= sl.bytes
	}
	delete(c.slots, key)
}

// bulkHealthRowsBytes estimates the memory rows hold (see
// bulkHealthRowBytes). O(rows).
func bulkHealthRowsBytes(rows []BulkHealthEntry) int {
	n := len(rows) * bulkHealthRowBytes
	for i := range rows {
		n += len(rows[i].DirectObservers)*bulkHealthDirectBytes + len(rows[i].RelayObservers)*bulkHealthRelayBytes
	}
	return n
}

// makeRoomLocked makes room for one more query, dropping the answers
// computed longest ago; false when every slot is still computing its first
// answer.
func (c *bulkHealthCache) makeRoomLocked() bool {
	for len(c.slots) >= bulkHealthCacheMax {
		if !c.evictOldestLocked(nil) {
			return false
		}
	}
	return true
}

// evictOldestLocked drops the answered slot computed longest ago, other
// than keep. A slot whose walk runs keeps its readers: they wait on its
// flight, and finish sees that it left the map. False when none is left.
func (c *bulkHealthCache) evictOldestLocked(keep *bulkHealthSlot) bool {
	var oldest bulkHealthKey
	var oldestAt time.Time
	found := false
	for k, sl := range c.slots {
		if sl.ok && sl != keep && (!found || sl.at.Before(oldestAt)) {
			oldest, oldestAt, found = k, sl.at, true
		}
	}
	if found {
		c.dropLocked(oldest)
	}
	return found
}

// bulkHealthKeyFor is the cache key of a query. An area answer holds the
// area's whole filtered set and ignores limit, so its key has none; an area
// that resolves to no node set is answered as the unfiltered query and
// shares its key (#2049 review F3). The region is the code list the walk
// filters by, so spellings that select the same codes ("", ",", " all ",
// "sjc" and "SJC") share one key; the limit is the walk's
// (bulkHealthWalkLimit), so a handful of keys covers every limit (#2120).
func (s *PacketStore) bulkHealthKeyFor(limit, maxLimit int, region, area string) bulkHealthKey {
	codes := normalizeRegionCodes(region) // a fresh slice; the filter is a set, so order and repeats do not matter
	slices.Sort(codes)
	region = strings.Join(slices.Compact(codes), ",")
	if area != "" && s.resolveAreaNodes(area) != nil {
		return bulkHealthKey{region: region, area: area}
	}
	return bulkHealthKey{limit: bulkHealthWalkLimit(limit, maxLimit), region: region}
}

// bulkHealthWalkLimit is the limit a walk for limit uses: the next of 50,
// 100 and 200, then the next multiple of 200, at most maxLimit (when set)
// and never under limit. A region or unfiltered answer is the first rows
// of the most recently seen nodes, so the first limit rows of the walk's
// answer are limit's answer.
func bulkHealthWalkLimit(limit, maxLimit int) int {
	step := 50
	for step < limit && step < 200 {
		step *= 2
	}
	if step < limit {
		step = (limit + 199) / 200 * 200
	}
	if maxLimit > 0 && step > maxLimit {
		step = maxLimit
	}
	return max(step, limit)
}

// BulkHealth is GetBulkHealth served from the per-query cache (#2043).
// A store not built by NewPacketStore has no cache and walks every time.
func (s *PacketStore) BulkHealth(limit int, region, area string) []BulkHealthEntry {
	rows, _ := s.BulkHealthContext(context.Background(), limit, region, area)
	return rows
}

// BulkHealthContext is BulkHealth for one request: it stops waiting for a
// walk turn, or for another reader's walk, once ctx ends (#2120).
func (s *PacketStore) BulkHealthContext(ctx context.Context, limit int, region, area string) ([]BulkHealthEntry, error) {
	if s.bulkHealth == nil {
		return s.GetBulkHealth(limit, region, area), nil
	}
	maxLimit := 0
	if s.config != nil && s.config.ListLimits != nil {
		maxLimit = s.config.ListLimits.BulkHealthMax
	}
	key := s.bulkHealthKeyFor(limit, maxLimit, region, area)
	rows, err := s.bulkHealth.getContext(ctx, key, s.rfCacheTTL,
		func() ([]BulkHealthEntry, bool) { return s.computeBulkHealth(key.limit, key.region, key.area) })
	if key.area == "" && len(rows) > limit {
		rows = rows[:limit]
	}
	return rows, err
}

// bulkHealthLiveNodes reads the current nodes row (name, role, position)
// of every key, one query per 499 keys. A key with no nodes row is absent.
// The bulk-health handler shows a cached row only under its node's current
// row, as master read it on every request (#2049 review F1).
func (db *DB) bulkHealthLiveNodes(ctx context.Context, keys []string) (map[string]bulkHealthNode, error) {
	out := make(map[string]bulkHealthNode, len(keys))
	const chunk = 499
	for start := 0; start < len(keys); start += chunk {
		part := keys[start:min(start+chunk, len(keys))]
		args := make([]interface{}, len(part))
		for i, k := range part {
			args[i] = k
		}
		q := "SELECT public_key, name, role, lat, lon FROM nodes WHERE public_key IN (?" + strings.Repeat(",?", len(part)-1) + ")"
		rows, err := db.conn.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var pk string
			var name, role sql.NullString
			var lat, lon sql.NullFloat64
			if err := rows.Scan(&pk, &name, &role, &lat, &lon); err != nil {
				rows.Close()
				return nil, err
			}
			out[pk] = bulkHealthNode{pk: pk, name: nullStrVal(name), role: nullStrVal(role), lat: nullFloat(lat), lon: nullFloat(lon)}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}
