package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// Issue #2113: /api/analytics/hop-depth (Analytics › Scopes, "Flood
// containment") used to read every resolved relay path of the window on the
// request, once per window, and JSON-decode each of them: 40 s for 7 days on
// a busy instance, repeated by the first visitor after every 30 s cache
// expiry.
//
// Now one background pass reads the 7-day window once and answers all three
// windows (1h, 24h, 7d) from it; a request only loads that snapshot. The
// numbers are the ones the per-request query gave:
//
//   - the relay-path read is the same join with the same WHERE, so SQLite
//     walks the rows in the same order and "longest path wins, first one on a
//     tie" picks the same observation per transmission;
//   - a transmission is in a window when its first_seen compares greater than
//     that window's cut-off, the same TEXT comparison the query made;
//   - the time bucket of a transmission is the same strftime expression,
//     evaluated once per transmission instead of once per observation;
//   - a path's entry count comes from a strict byte scan; anything the scan
//     does not accept is decoded with encoding/json as before, so a corrupt
//     or unusual value counts exactly as it did.
//
// The snapshot is recomputed on the analytics interval
// (analytics.defaultIntervalSeconds, default 5 min) and honours
// analytics.pauseWhenIdle, like the other background analytics. The pass
// reads SQLite only: it does not depend on how much of the window the packet
// store holds in memory, and it never writes.

// hopDepthWindows lists the windows the endpoint serves, with the cut-off
// and the time-bucket expression of each (5-minute, 1-hour and 6-hour
// buckets, the bucketing GetScopeStats uses).
var hopDepthWindows = []struct {
	name   string
	span   time.Duration
	bucket string
}{
	{"1h", time.Hour, `strftime('%Y-%m-%dT%H:', first_seen) || printf('%02d', (CAST(strftime('%M', first_seen) AS INTEGER) / 5) * 5) || ':00Z'`},
	{"24h", 24 * time.Hour, `strftime('%Y-%m-%dT%H:00:00Z', first_seen)`},
	{"7d", 7 * 24 * time.Hour, `strftime('%Y-%m-%dT', first_seen) || printf('%02d', (CAST(strftime('%H', first_seen) AS INTEGER) / 6) * 6) || ':00:00Z'`},
}

const hopDepthWindowCount = 3

// hopDepthSnapshot is one background pass: the answer for every window.
type hopDepthSnapshot struct {
	byWindow map[string]*HopDepthAnalyticsResponse
}

// hopDepthTx is what the pass keeps per transmission of the 7-day window.
type hopDepthTx struct {
	firstSeen string
	buckets   [hopDepthWindowCount]sql.NullString
	seen      bool // at least one non-empty relay path was read
	rt, pt    sql.NullInt64
	bestLen   int
	bestRaw   []byte // the longest path, kept only where its hops are needed
}

// needsHops reports whether the relay pubkeys of this transmission feed
// UnscopedByRepeater: plain FLOOD that is not an advert.
func (t *hopDepthTx) needsHops() bool {
	return t.rt.Valid && int(t.rt.Int64) == routeTypeFlood &&
		!(t.pt.Valid && int(t.pt.Int64) == payloadTypeAdvert)
}

// computeHopDepthSnapshot runs one pass at now.
func computeHopDepthSnapshot(ctx context.Context, db *DB, now time.Time) (*hopDepthSnapshot, error) {
	var since [hopDepthWindowCount]string
	for i, w := range hopDepthWindows {
		since[i] = now.Add(-w.span).UTC().Format(time.RFC3339)
	}
	widest := since[hopDepthWindowCount-1]

	txs, err := readHopDepthTxs(ctx, db, widest)
	if err != nil {
		return nil, err
	}

	aggs := make([]*hopDepthAgg, hopDepthWindowCount)
	for i := range aggs {
		aggs[i] = newHopDepthAgg()
	}
	pubkeySet := make(map[string]struct{})
	var hops []*string
	for _, tx := range txs {
		if !tx.seen || !tx.rt.Valid {
			continue
		}
		rt := int(tx.rt.Int64)
		if rt != routeTypeFlood && rt != RouteTransportFlood {
			continue
		}
		scoped := rt == RouteTransportFlood
		hops = hops[:0]
		if tx.needsHops() {
			hops = decodeResolvedPathEntries(tx.bestRaw, hops)
		}
		for w := range hopDepthWindows {
			if !(tx.firstSeen > since[w]) || !tx.buckets[w].Valid {
				continue
			}
			aggs[w].add(tx.buckets[w].String, scoped, tx.bestLen, hops)
		}
		for _, pk := range hops {
			if pk != nil && *pk != "" {
				pubkeySet[*pk] = struct{}{}
			}
		}
	}

	pubkeys := make([]string, 0, len(pubkeySet))
	for pk := range pubkeySet {
		pubkeys = append(pubkeys, pk)
	}
	names, roles := db.namesAndRolesForPubkeys(pubkeys)

	snap := &hopDepthSnapshot{byWindow: make(map[string]*HopDepthAnalyticsResponse, hopDepthWindowCount)}
	for w, win := range hopDepthWindows {
		snap.byWindow[win.name] = aggs[w].response(win.name, names, roles)
	}
	return snap, nil
}

// readHopDepthTxs reads, in one read transaction, the transmissions whose
// first_seen is after since and the longest resolved relay path of each.
func readHopDepthTxs(ctx context.Context, db *DB, since string) (map[int]*hopDepthTx, error) {
	tx, err := db.conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, fmt.Errorf("hop depth: begin: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // read-only

	// Per transmission: first_seen and the three bucket labels, in SQL so a
	// value strftime cannot parse still yields NULL (and is skipped) as
	// before.
	q := `SELECT id, first_seen`
	for _, w := range hopDepthWindows {
		q += `, ` + w.bucket
	}
	// Only FLOOD and TRANSPORT_FLOOD count; a value that is not one of the
	// two integers is skipped below as before, so leaving it out here
	// changes nothing and keeps the map to the transmissions that count.
	q += ` FROM transmissions WHERE first_seen > ? AND route_type IN (0, 1)`
	rows, err := tx.QueryContext(ctx, q, since)
	if err != nil {
		return nil, fmt.Errorf("hop depth transmissions query: %w", err)
	}
	txs := make(map[int]*hopDepthTx)
	for rows.Next() {
		var id int
		t := &hopDepthTx{}
		var fs sql.NullString
		if err := rows.Scan(&id, &fs, &t.buckets[0], &t.buckets[1], &t.buckets[2]); err != nil || !fs.Valid {
			continue
		}
		t.firstSeen = fs.String
		txs[id] = t
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("hop depth transmissions iteration: %w", err)
	}
	rows.Close()

	// The relay paths: the join and WHERE of the per-request query this
	// replaces, so the row order (and with it the tie-break between paths of
	// equal length) stays the same.
	rows, err = tx.QueryContext(ctx, `
		SELECT t.id, t.route_type, t.payload_type, o.resolved_path
		FROM transmissions t
		JOIN observations o ON o.transmission_id = t.id
		WHERE t.first_seen > ? AND o.resolved_path IS NOT NULL AND o.resolved_path != ''`, since)
	if err != nil {
		return nil, fmt.Errorf("hop depth analytics query: %w", err)
	}
	defer rows.Close()
	var scratch []*string
	for rows.Next() {
		var id int
		var rt, pt sql.NullInt64
		var rp sql.RawBytes
		if err := rows.Scan(&id, &rt, &pt, &rp); err != nil {
			continue
		}
		t := txs[id]
		if t == nil {
			continue
		}
		n, strict := resolvedPathEntryCount(rp)
		if !strict {
			scratch = scratch[:0]
			if json.Unmarshal(rp, &scratch) != nil {
				continue
			}
			n = len(scratch)
		}
		if n == 0 {
			continue
		}
		if !t.seen {
			t.seen, t.rt, t.pt = true, rt, pt
		} else if n <= t.bestLen {
			continue
		}
		t.bestLen = n
		if t.needsHops() {
			t.bestRaw = append(t.bestRaw[:0], rp...)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("hop depth analytics iteration: %w", err)
	}
	return txs, nil
}

// resolvedPathEntryCount counts the entries of a resolved_path value in the
// form the ingestor writes: a JSON array of plain strings (printable ASCII,
// no escapes) and nulls, with no whitespace. strict is false for anything
// else; the caller then decodes with encoding/json, the reference.
func resolvedPathEntryCount(b []byte) (n int, strict bool) {
	if len(b) < 2 || b[0] != '[' || b[len(b)-1] != ']' {
		return 0, false
	}
	i, end := 1, len(b)-1
	if i == end {
		return 0, true
	}
	for {
		switch {
		case b[i] == '"':
			i++
			for i < end && b[i] != '"' {
				if c := b[i]; c == '\\' || c < 0x20 || c >= 0x7f {
					return 0, false
				}
				i++
			}
			if i >= end {
				return 0, false
			}
			i++
		case end-i >= 4 && string(b[i:i+4]) == "null":
			i += 4
		default:
			return 0, false
		}
		n++
		if i == end {
			return n, true
		}
		if b[i] != ',' {
			return 0, false
		}
		i++
		if i == end {
			return 0, false
		}
	}
}

// decodeResolvedPathEntries returns the entries of a resolved_path value as
// unmarshalResolvedPath would, appended to dst. A value the strict scan
// accepts is walked with the same grammar (a string may hold a comma); any
// other goes to encoding/json.
func decodeResolvedPathEntries(b []byte, dst []*string) []*string {
	if _, strict := resolvedPathEntryCount(b); !strict {
		return append(dst, unmarshalResolvedPath(string(b))...)
	}
	for i, end := 1, len(b)-1; i < end; i++ { // i ends on the ',' after an entry
		if b[i] == 'n' {
			dst = append(dst, nil)
			i += 4
			continue
		}
		j := i + 1
		for b[j] != '"' {
			j++
		}
		s := string(b[i+1 : j])
		dst = append(dst, &s)
		i = j + 1
	}
	return dst
}

// hopDepthHist counts by hop index.
type hopDepthHist []int

func (h *hopDepthHist) inc(idx int) {
	for len(*h) <= idx {
		*h = append(*h, 0)
	}
	(*h)[idx]++
}

func (h hopDepthHist) total() int {
	n := 0
	for _, c := range h {
		n += c
	}
	return n
}

// at returns the hop index of the rank-th (0-based) entry in ascending
// order, as sorting the individual hop values and indexing would.
func (h hopDepthHist) at(rank int) int {
	cum := 0
	for hop, c := range h {
		cum += c
		if cum > rank {
			return hop
		}
	}
	return len(h) - 1
}

// median is the smallest hop whose cumulative count reaches half the total
// (the frontend's hopDepthBucketStats definition); nil when empty.
func (h hopDepthHist) median() *int {
	total := h.total()
	if total == 0 {
		return nil
	}
	cum := 0
	for hop, c := range h {
		if c == 0 {
			continue
		}
		cum += c
		if cum*2 >= total {
			v := hop
			return &v
		}
	}
	return nil
}

func (h hopDepthHist) buckets() []HopDepthBucket {
	out := make([]HopDepthBucket, 0, len(h))
	for hop, c := range h {
		if c > 0 {
			out = append(out, HopDepthBucket{Hops: hop, Count: c})
		}
	}
	return out
}

// hopDepthAgg accumulates one window.
type hopDepthAgg struct {
	scoped, unscoped       hopDepthHist
	scopedByT, unscopedByT map[string]*hopDepthHist
	repeaters              map[string]*hopDepthHist
}

func newHopDepthAgg() *hopDepthAgg {
	return &hopDepthAgg{
		scopedByT:   map[string]*hopDepthHist{},
		unscopedByT: map[string]*hopDepthHist{},
		repeaters:   map[string]*hopDepthHist{},
	}
}

// add counts one transmission: a path of n entries in time bucket, and, for
// unscoped non-advert flood, the hop index of each relay in hops.
func (a *hopDepthAgg) add(bucket string, scoped bool, n int, hops []*string) {
	total, byT := &a.unscoped, a.unscopedByT
	if scoped {
		total, byT = &a.scoped, a.scopedByT
	}
	tb := byT[bucket]
	if tb == nil {
		tb = &hopDepthHist{}
		byT[bucket] = tb
	}
	for idx := 0; idx < n; idx++ {
		total.inc(idx)
		tb.inc(idx)
	}
	for idx, pk := range hops {
		if pk == nil || *pk == "" {
			continue
		}
		h := a.repeaters[*pk]
		if h == nil {
			h = &hopDepthHist{}
			a.repeaters[*pk] = h
		}
		h.inc(idx)
	}
}

func (a *hopDepthAgg) response(window string, names, roles map[string]string) *HopDepthAnalyticsResponse {
	bucketSet := make(map[string]struct{}, len(a.scopedByT)+len(a.unscopedByT))
	for b := range a.scopedByT {
		bucketSet[b] = struct{}{}
	}
	for b := range a.unscopedByT {
		bucketSet[b] = struct{}{}
	}
	timeBuckets := make([]string, 0, len(bucketSet))
	for b := range bucketSet {
		timeBuckets = append(timeBuckets, b)
	}
	sort.Strings(timeBuckets)
	timeSeries := make([]HopDepthTimePoint, 0, len(timeBuckets))
	for _, b := range timeBuckets {
		pt := HopDepthTimePoint{T: b}
		if h := a.scopedByT[b]; h != nil {
			pt.ScopedMedianHop = h.median()
		}
		if h := a.unscopedByT[b]; h != nil {
			pt.UnscopedMedianHop = h.median()
		}
		timeSeries = append(timeSeries, pt)
	}

	byRepeater := make([]RepeaterUnscopedHopDepth, 0, len(a.repeaters))
	for pk, h := range a.repeaters {
		if roles[pk] != "repeater" && roles[pk] != "room" {
			continue
		}
		n := h.total()
		median := float64(h.at(n / 2))
		if n%2 == 0 {
			median = float64(h.at(n/2-1)+h.at(n/2)) / 2
		}
		name := names[pk]
		if name == "" {
			name = pk
		}
		byRepeater = append(byRepeater, RepeaterUnscopedHopDepth{
			PublicKey:  pk,
			Name:       name,
			Count:      n,
			MinHops:    h.at(0),
			MedianHops: median,
			MaxHops:    h.at(n - 1),
		})
	}
	// Busiest first; equal counts by public key, so the order is stable
	// from one pass to the next.
	sort.Slice(byRepeater, func(i, j int) bool {
		if byRepeater[i].Count != byRepeater[j].Count {
			return byRepeater[i].Count > byRepeater[j].Count
		}
		return byRepeater[i].PublicKey < byRepeater[j].PublicKey
	})

	return &HopDepthAnalyticsResponse{
		Window:             window,
		ScopedHopDepth:     a.scoped.buckets(),
		UnscopedHopDepth:   a.unscoped.buckets(),
		UnscopedByRepeater: byRepeater,
		TimeSeries:         timeSeries,
	}
}

// hopDepthService owns the background recomputer of the endpoint. main
// starts it once the startup load is done; a request that comes first (or a
// test server, which has no main) starts it itself.
type hopDepthService struct {
	ready chan struct{} // closed after the first pass, successful or not
	// ctx is cancelled by stop, so a pass in flight ends before the
	// database closes.
	ctx    context.Context
	cancel context.CancelFunc
	// compute is the pass; a test may replace it before the start.
	compute func(ctx context.Context) (*hopDepthSnapshot, error)

	// latest is the newest successful snapshot, stored before ready
	// closes (the recomputer stores its copy only after the pass returns).
	latest atomic.Pointer[hopDepthSnapshot]

	mu       sync.Mutex
	recomp   *analyticsRecomputer // nil until started
	stopped  bool
	firstErr error // the error of the latest pass, nil when it succeeded
}

// errHopDepthStopped answers a request that arrives during shutdown.
var errHopDepthStopped = errors.New("hop depth analytics stopped")

// hopDepth returns the server's service, creating it on first use.
func (s *Server) hopDepth() *hopDepthService {
	s.hopDepthMu.Lock()
	defer s.hopDepthMu.Unlock()
	if s.hopDepthSvc == nil {
		db := s.db
		ctx, cancel := context.WithCancel(context.Background())
		s.hopDepthSvc = &hopDepthService{
			ready:  make(chan struct{}),
			ctx:    ctx,
			cancel: cancel,
			compute: func(ctx context.Context) (*hopDepthSnapshot, error) {
				return computeHopDepthSnapshot(ctx, db, time.Now())
			},
		}
	}
	return s.hopDepthSvc
}

// startHopDepthRecomputer starts the background pass once; later calls, and
// calls after stopHopDepthRecomputer, do nothing. The first pass runs on the
// recomputer's goroutine, not the caller's.
func (s *Server) startHopDepthRecomputer() *hopDepthService {
	svc := s.hopDepth()
	svc.mu.Lock()
	defer svc.mu.Unlock()
	if svc.recomp != nil || svc.stopped {
		return svc
	}
	var readyOnce sync.Once
	rc := newAnalyticsRecomputer("hop-depth", s.cfg.AnalyticsDefaultRecomputeInterval(), func() interface{} {
		snap, err := svc.compute(svc.ctx)
		if err != nil {
			log.Printf("[analytics-recompute] hop-depth: %v", err)
		}
		if err == nil {
			svc.latest.Store(snap)
		}
		svc.mu.Lock()
		svc.firstErr = err
		svc.mu.Unlock()
		readyOnce.Do(func() { close(svc.ready) })
		if err != nil {
			return nil // keep the previous snapshot
		}
		return snap
	})
	rc.pauseWhenIdle = s.cfg.AnalyticsPauseWhenIdle()
	svc.recomp = rc
	go rc.Start()
	return svc
}

// stopHopDepthRecomputer stops the background pass for good: it cancels a
// pass in flight and waits for the goroutine, if one was started.
func (s *Server) stopHopDepthRecomputer() {
	svc := s.hopDepth()
	svc.mu.Lock()
	svc.stopped = true
	rc := svc.recomp
	svc.mu.Unlock()
	svc.cancel()
	if rc != nil {
		rc.Stop()
	}
}

// recomputer returns the recomputer, nil before the start or after stop
// without one.
func (svc *hopDepthService) recomputer() *analyticsRecomputer {
	svc.mu.Lock()
	defer svc.mu.Unlock()
	return svc.recomp
}

// snapshot returns the latest snapshot, waiting for the first pass (shared
// by every waiting request) when there is none yet.
func (svc *hopDepthService) snapshot(ctx context.Context) (*hopDepthSnapshot, error) {
	svc.mu.Lock()
	rc := svc.recomp
	svc.mu.Unlock()
	if rc == nil {
		return nil, errHopDepthStopped
	}
	rc.Load() // counts the read for pauseWhenIdle
	if snap := svc.latest.Load(); snap != nil {
		return snap, nil
	}
	select {
	case <-svc.ready:
	case <-svc.ctx.Done():
		return nil, errHopDepthStopped
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if snap := svc.latest.Load(); snap != nil {
		return snap, nil
	}
	svc.mu.Lock()
	err := svc.firstErr
	svc.mu.Unlock()
	if err == nil {
		err = errors.New("hop depth analytics not available")
	}
	return nil, err
}
