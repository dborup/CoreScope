package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"runtime/debug"
	"sort"
	"sync"
	"time"
)

// Issue #2113: /api/analytics/hop-depth (Analytics › Scopes, "Flood
// containment") read and JSON-decoded every resolved relay path of the window
// on each request: 40 s for 7 days on a busy instance.
//
// 1h still runs on the request (it reads one hour) behind a 30 s cache. 24h
// and 7d each come from a pass of their own, run only on demand: a request
// gets the window's latest pass at once and, when that pass is
// hopDepthMaxAge old, starts the next one in the background. Nothing runs
// while nobody asks; only a window that has no pass yet makes its first
// askers wait.
//
// The numbers are master's: the relay-path read is the same join and WHERE
// (so the same row order and "longest path wins, first on a tie"), window
// membership is the same TEXT comparison of first_seen, buckets are the same
// strftime expressions (once per transmission), and a path's length comes
// from a strict byte scan with encoding/json as the fallback.

// hopDepthWindows lists the windows with the cut-off and time bucket of each
// (5-minute, 1-hour and 6-hour buckets, as GetScopeStats).
var hopDepthWindows = []struct {
	name   string
	span   time.Duration
	bucket string
}{
	{"1h", time.Hour, `strftime('%Y-%m-%dT%H:', first_seen) || printf('%02d', (CAST(strftime('%M', first_seen) AS INTEGER) / 5) * 5) || ':00Z'`},
	{"24h", 24 * time.Hour, `strftime('%Y-%m-%dT%H:00:00Z', first_seen)`},
	{"7d", 7 * 24 * time.Hour, `strftime('%Y-%m-%dT', first_seen) || printf('%02d', (CAST(strftime('%H', first_seen) AS INTEGER) / 6) * 6) || ':00:00Z'`},
}

// Indexes into hopDepthWindows.
const (
	hopDepth1h = iota
	hopDepth24h
	hopDepth7d
	hopDepthWindowCount
)

// hopDepthTx is what a pass keeps per transmission of the window.
type hopDepthTx struct {
	bucket  sql.NullString
	seen    bool // at least one non-empty relay path was read
	rt, pt  sql.NullInt64
	bestLen int
	bestRaw []byte // the longest path, kept only where its hops are needed
}

// needsHops reports whether the relay pubkeys of this transmission feed
// UnscopedByRepeater: plain FLOOD that is not an advert.
func (t *hopDepthTx) needsHops() bool {
	return t.rt.Valid && int(t.rt.Int64) == routeTypeFlood &&
		!(t.pt.Valid && int(t.pt.Int64) == payloadTypeAdvert)
}

// computeHopDepth answers window w at now.
func computeHopDepth(ctx context.Context, db *DB, now time.Time, w int) (*HopDepthAnalyticsResponse, error) {
	win := hopDepthWindows[w]
	txs, err := readHopDepthTxs(ctx, db, now.Add(-win.span).UTC().Format(time.RFC3339), win.bucket)
	if err != nil {
		return nil, err
	}
	agg := newHopDepthAgg()
	var hops []*string
	for _, tx := range txs {
		if !tx.seen || !tx.bucket.Valid || !tx.rt.Valid {
			continue
		}
		rt := int(tx.rt.Int64)
		if rt != routeTypeFlood && rt != RouteTransportFlood {
			continue
		}
		hops = hops[:0]
		if tx.needsHops() {
			hops = decodeResolvedPathEntries(tx.bestRaw, hops)
		}
		agg.add(tx.bucket.String, rt == RouteTransportFlood, tx.bestLen, hops)
	}
	pubkeys := make([]string, 0, len(agg.repeaters))
	for pk := range agg.repeaters {
		pubkeys = append(pubkeys, pk)
	}
	names, roles := db.namesAndRolesForPubkeys(pubkeys)
	return agg.response(win.name, names, roles), nil
}

// readHopDepthTxs reads, in one read transaction, the transmissions whose
// first_seen is after since, each with its time bucket and longest resolved
// relay path.
func readHopDepthTxs(ctx context.Context, db *DB, since, bucketExpr string) (map[int]*hopDepthTx, error) {
	tx, err := db.conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, fmt.Errorf("hop depth: begin: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // read-only

	// The bucket in SQL, so a first_seen strftime cannot parse is NULL (and
	// skipped) as before. Only FLOOD and TRANSPORT_FLOOD count; any other
	// route_type is skipped later anyway.
	rows, err := tx.QueryContext(ctx, `SELECT id, `+bucketExpr+`
		FROM transmissions WHERE first_seen > ? AND route_type IN (0, 1)`, since)
	if err != nil {
		return nil, fmt.Errorf("hop depth transmissions query: %w", err)
	}
	txs := make(map[int]*hopDepthTx)
	for rows.Next() {
		var id int
		t := &hopDepthTx{}
		if rows.Scan(&id, &t.bucket) == nil {
			txs[id] = t
		}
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
	// Scan targets are reused across rows: declared in the loop they would
	// escape and cost one allocation each per row.
	var (
		scratch []*string
		id      int
		rt, pt  sql.NullInt64
		rp      sql.RawBytes
	)
	dest := []interface{}{&id, &rt, &pt, &rp}
	for rows.Next() {
		if err := rows.Scan(dest...); err != nil {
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

// hopDepthMaxAge: a 24h/7d request older than this starts the next pass.
// A candidate for the customizer later (AGENTS.md rule 8).
const hopDepthMaxAge = 30 * time.Minute

// hopDepth1hTTL is master's cache of the on-request 1h answer.
const hopDepth1hTTL = 30 * time.Second

var errHopDepthStopped = errors.New("hop depth analytics stopped")

// hopDepthWindowState is the latest answer of one window.
type hopDepthWindowState struct {
	resp    *HopDepthAnalyticsResponse // nil before the first pass
	at      time.Time                  // when that pass started
	running chan struct{}              // closed when the pass in flight ends; nil if none
	lastErr error                      // error of the latest pass
}

// hopDepthService holds the latest answer per window. 1h is computed on the
// request and kept hopDepth1hTTL; 24h and 7d are kept until a request finds
// them hopDepthMaxAge old, which starts a background pass for that window.
type hopDepthService struct {
	// compute answers one window; tests replace it, and now.
	compute func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error)
	now     func() time.Time
	ctx     context.Context // cancelled by stop
	cancel  context.CancelFunc

	mu      sync.Mutex
	win     [hopDepthWindowCount]hopDepthWindowState
	stopped bool
}

// hopDepth returns the server's service, creating it on first use.
func (s *Server) hopDepth() *hopDepthService {
	s.hopDepthMu.Lock()
	defer s.hopDepthMu.Unlock()
	if s.hopDepthSvc == nil {
		db := s.db
		ctx, cancel := context.WithCancel(context.Background())
		s.hopDepthSvc = &hopDepthService{
			compute: func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error) {
				return computeHopDepth(ctx, db, time.Now(), w)
			},
			now:    time.Now,
			ctx:    ctx,
			cancel: cancel,
		}
	}
	return s.hopDepthSvc
}

// stopHopDepth cancels the passes in flight, waits for them, and refuses new
// ones. The answers already made are still served (see answer).
func (s *Server) stopHopDepth() {
	svc := s.hopDepth()
	svc.mu.Lock()
	svc.stopped = true
	var running []chan struct{}
	for i := range svc.win {
		if c := svc.win[i].running; c != nil {
			running = append(running, c)
		}
	}
	svc.mu.Unlock()
	svc.cancel()
	for _, c := range running {
		<-c
	}
}

// startPassLocked starts a pass of window w unless one is running. Caller
// holds mu.
func (svc *hopDepthService) startPassLocked(w int) chan struct{} {
	st := &svc.win[w]
	if st.running != nil {
		return st.running
	}
	done := make(chan struct{})
	st.running = done
	started := svc.now()
	go func() {
		resp, err := svc.computePass(w)
		if err != nil {
			log.Printf("[hop-depth] %s pass failed: %v", hopDepthWindows[w].name, err)
		} else {
			resp.GeneratedAt = started.UTC().Format(time.RFC3339)
		}
		svc.mu.Lock()
		st.lastErr = err
		if err == nil {
			st.resp, st.at = resp, started
		}
		st.running = nil
		svc.mu.Unlock()
		close(done)
	}()
	return done
}

// computePass runs one background pass of window w. A panic in it becomes
// the pass's error, as a failed pass: the earlier answer stays and the
// waiters are released. Unrecovered, it would end the whole server, where on
// master the same panic ended one request.
func (svc *hopDepthService) computePass(w int) (resp *HopDepthAnalyticsResponse, err error) {
	defer func() {
		if p := recover(); p != nil {
			log.Printf("[hop-depth] %s pass panicked: %v\n%s", hopDepthWindows[w].name, p, debug.Stack())
			resp, err = nil, fmt.Errorf("hop depth %s pass panicked", hopDepthWindows[w].name)
		}
	}()
	return svc.compute(svc.ctx, w)
}

// answer returns window w's latest answer and when its pass started.
//   - 1h: computed on the request unless the cached one is under 30 s old.
//   - 24h/7d: the latest pass at once; one hopDepthMaxAge old also starts
//     the next pass in the background. Only with no pass yet does the
//     request wait (for a pass shared by every request that waits).
//
// After stop (shutdown), the latest answer is still served while the HTTP
// server drains, at any age; only new passes are refused.
func (svc *hopDepthService) answer(ctx context.Context, w int) (*HopDepthAnalyticsResponse, time.Time, error) {
	svc.mu.Lock()
	st := &svc.win[w]
	if w == hopDepth1h {
		if st.resp != nil && svc.now().Sub(st.at) < hopDepth1hTTL {
			resp, at := st.resp, st.at
			svc.mu.Unlock()
			return resp, at, nil
		}
		svc.mu.Unlock()
		at := svc.now()
		resp, err := svc.compute(ctx, w)
		if err != nil {
			return nil, time.Time{}, err
		}
		svc.mu.Lock()
		st.resp, st.at = resp, at
		svc.mu.Unlock()
		return resp, at, nil
	}
	if st.resp != nil {
		resp, at := st.resp, st.at
		if !svc.stopped && svc.now().Sub(at) >= hopDepthMaxAge {
			svc.startPassLocked(w)
		}
		svc.mu.Unlock()
		return resp, at, nil
	}
	if svc.stopped {
		svc.mu.Unlock()
		return nil, time.Time{}, errHopDepthStopped
	}
	done := svc.startPassLocked(w)
	svc.mu.Unlock()
	select {
	case <-done:
	case <-ctx.Done():
		return nil, time.Time{}, ctx.Err()
	}
	svc.mu.Lock()
	defer svc.mu.Unlock()
	if st.resp == nil {
		if st.lastErr != nil {
			return nil, time.Time{}, st.lastErr
		}
		return nil, time.Time{}, errHopDepthStopped
	}
	return st.resp, st.at, nil
}
