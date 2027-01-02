package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"math"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Issue #2114 part 1: Node › Reach selects its rows with the packet store's
// help when the window is in memory, instead of a LIKE scan of every
// observation of the window in SQLite (8 s on a week of real data).
//
// Memory only names transmissions; the rows are the database's (the scan's
// LIKE, columns and joins, read by (transmission_id, timestamp)), so every
// value and every duplicate the store drops comes back as the scan has it.
// The named transmissions are those of
//
//   - every held observation whose path matches (at any time: a dropped
//     duplicate can be newer than the kept one) or is empty (the path_json
//     backfill may fill it later), by observation id, so a database merge is
//     followed;
//   - every in-memory hash merge (reachMerged): the loser keeps its rows
//     until the ingestor merges them, and a winner that took the loser's
//     earlier first_seen is evicted while its database row is past the edge;
//     and every database transmission the poller folded into a held one;
//   - every observation in the window of a transmission first seen before
//     the edge (the late set: late receptions, shared by every node, built
//     off the request path);
//   - every row above the polled cursors taken before the scan, or above
//     the late set's highest id: rows the scan did not see (review 3, F1;
//     review 4, F1/F2).
//
// That is every matching row when every transmission first seen at or after
// the edge is held or named by a merge: the startup load proved it
// (retainedHistoryFrom, #509) and evictions move it (evictedFrom). The
// database answers instead without schema v3 or transmissions.last_seen,
// without proven coverage, while the content-hash migration runs (the only
// source of merges, so no scan straddles one after it), for a window
// starting before the edge, without a usable late set (over reachLateMax
// late receptions, or none built yet), above the scan's row cap, or on an
// error. The scan holds s.mu.RLock per reachMemChunkTxs transmissions, so a
// writer never waits for a whole window.

// reachMemChunkTxs is how many transmissions one read-lock hold scans.
const reachMemChunkTxs = 512

// reachMemoryOff lets tests force the database path.
var reachMemoryOff atomic.Bool

// reachMemScanHook, when set (tests only), runs between the chunked scan
// and the re-check, where a concurrent eviction lands.
var reachMemScanHook func()

// reachDBScans and reachMemServes count how Reach rows were selected, for
// the tests that fail when the window scan comes back.
var reachDBScans, reachMemServes atomic.Int64

// reachMergedTx is a transmission of an in-memory hash merge and its
// database first_seen.
type reachMergedTx struct {
	id        int
	firstSeen string
}

// noteReachMergeLocked records a merge of loser into winner before it moves
// anything: loser, and winner when it takes loser's earlier first_seen, each
// with its database first_seen. It grows during the startup migration, by at
// most two entries per merge, and by noteReachFoldLocked. Caller holds s.mu
// for writing.
func (s *PacketStore) noteReachMergeLocked(winner, loser *StoreTx) {
	s.reachMerged = append(s.reachMerged, reachMergedTx{id: loser.ID, firstSeen: loser.FirstSeen})
	if loser.FirstSeen != "" && loser.FirstSeen < winner.FirstSeen {
		s.reachMerged = append(s.reachMerged, reachMergedTx{id: winner.ID, firstSeen: winner.FirstSeen})
	}
}

// noteReachFoldLocked records a database transmission that the poller folded
// into a held one of the same content hash: its later rows are not held
// (they are read by transmission id, which the store does not map), so the
// merge list names it (review 4). That only happens while the database still
// holds the held one under an older hash, until the ingestor rewrites it
// (#215); one entry per transmission. Caller holds s.mu for writing.
func (s *PacketStore) noteReachFoldLocked(id int, firstSeen string) {
	if n := len(s.reachMerged); n > 0 && s.reachMerged[n-1].id == id {
		return // the transmission's next row
	}
	s.reachMerged = append(s.reachMerged, reachMergedTx{id: id, firstSeen: firstSeen})
}

// reachEdgeLocked returns the instant from which every transmission is held:
// what the startup load proved, moved by every eviction since. ok is false
// when nothing is proven, or while the content-hash migration may still
// merge transmissions. Caller holds s.mu.
func (s *PacketStore) reachEdgeLocked() (time.Time, bool) {
	if !s.loaded || !s.backgroundLoadDone.Load() || s.backgroundLoadFailed.Load() || s.retainedHistoryFrom.IsZero() || !s.hashMigrationComplete.Load() {
		return time.Time{}, false
	}
	edge := s.retainedHistoryFrom
	if s.analyticsHistory.evictedFrom.After(edge) {
		edge = s.analyticsHistory.evictedFrom
	}
	return edge, true
}

// reachMemSelection is what the store names for one window.
type reachMemSelection struct {
	obsIDs []int           // held observations whose path matches or is empty
	merged []reachMergedTx // transmissions of in-memory merges
	edge   time.Time       // transmissions first seen before it may not be held
	maxObs int             // every observation up to it was polled before the scan
	maxTx  int             // every transmission up to it was polled before the scan
}

// The late set is built off the request path (review 4, F4). A refresher
// (startReachLateRefresher) keeps it usable while memory is eligible and Reach was
// asked for within reachLateIdle; a request only reads it and, without one
// it can use, answers by the database scan. Its bound is reachLateSlack past
// the edge it was built for; it is rebuilt every reachLateRefresh, and once
// the edge comes within reachLateRefresh of the bound, so retention
// eviction, which moves the edge with the clock, never reaches the bound
// first. A set older than reachLateMaxAge (a stalled refresher) is not used:
// the rows after it are read by id range, which grows with its age.
// reachLateMax caps it (a var for the tests): with more, memory declines.
const (
	reachLateSlack   = 10 * time.Minute
	reachLateRefresh = 5 * time.Minute
	reachLateMaxAge  = 15 * time.Minute
	reachLateTick    = 30 * time.Second
	reachLateIdle    = time.Hour
)

var reachLateMax = 50000

// reachLateCache holds the late set for every node (review 3, F2).
type reachLateCache struct {
	build  sync.Mutex                   // held while building: one build at a time
	v      atomic.Pointer[reachLateSet] // the published set, never changed after
	asked  atomic.Int64                 // when a covered window last wanted it (unix ns)
	builds atomic.Int64                 // builds so far
	once   sync.Once
	kick   chan struct{} // wakes the refresher; made by wake
}

// wake asks the refresher for a pass without waiting for it.
func (c *reachLateCache) wake() {
	c.once.Do(func() { c.kick = make(chan struct{}, 1) })
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

// reachLateSet is the ids of the observations at or after from of the
// transmissions first seen before boundAt, up to observation maxObs. An
// observation keeps its id through a database merge, so it names its current
// transmission; later ones are read by id range, so the set stays exact.
type reachLateSet struct {
	built   time.Time
	from    int64     // its observations start here (the edge it was built for)
	boundAt time.Time // a whole second
	maxObs  int
	obsIDs  []int
	tooMany bool
}

// usable reports whether a window starting at since, with the store's edge
// at edge, may take its late receptions from v: v holds every observation
// from the window's start on (review 4, F3) of every transmission first seen
// before edge. A window starts at the edge or later, except after a load
// without a cutoff, which held every transmission: none is first seen
// before the edge, so nothing before it is needed.
func (v *reachLateSet) usable(edge time.Time, since int64, now time.Time) bool {
	return v != nil && !v.tooMany && v.from <= max(since, edge.Unix()) && !edge.After(v.boundAt) && now.Sub(v.built) < reachLateMaxAge
}

// due reports whether the refresher rebuilds v for edge.
func (v *reachLateSet) due(edge, now time.Time) bool {
	return v == nil || now.Sub(v.built) >= reachLateRefresh || edge.Add(reachLateRefresh).After(v.boundAt)
}

// buildReachLate builds the late set for edge and publishes it. It reads the
// observations since the edge by timestamp, so it costs per window, not per
// history.
func (s *Server) buildReachLate(ctx context.Context, edge, now time.Time) error {
	c := &s.reachLate
	c.build.Lock()
	defer c.build.Unlock()
	v := &reachLateSet{built: now, from: edge.Unix(), boundAt: edge.Add(reachLateSlack).Truncate(time.Second)}
	if err := s.db.conn.QueryRowContext(ctx, `SELECT COALESCE(MAX(id), 0) FROM observations`).Scan(&v.maxObs); err != nil {
		return err
	}
	rs, err := s.db.conn.QueryContext(ctx, reachLateSQL, v.boundAt.UTC().Format("2006-01-02T15:04:05"), v.from, reachLateMax+1)
	if err != nil {
		return err
	}
	defer rs.Close()
	for rs.Next() {
		var id int
		if err := rs.Scan(&id); err != nil {
			return err
		}
		v.obsIDs = append(v.obsIDs, id)
	}
	if err := rs.Err(); err != nil {
		return err
	}
	if v.tooMany = len(v.obsIDs) > reachLateMax; v.tooMany {
		v.obsIDs = nil
		if prev := c.v.Load(); prev == nil || !prev.tooMany {
			log.Printf("[reach] more than %d late receptions since %s: Node › Reach answers by the database scan until they fall out", reachLateMax, edge.UTC().Format(time.RFC3339))
		}
	}
	c.builds.Add(1)
	c.v.Store(v)
	return nil
}

// refreshReachLate is one refresher pass: it rebuilds the late set when
// memory is eligible, a covered window asked for it within reachLateIdle,
// and the set is due. It reports whether it built one.
func (s *Server) refreshReachLate(ctx context.Context, now time.Time) bool {
	if !s.reachMemoryEligible() {
		return false
	}
	if asked := s.reachLate.asked.Load(); asked == 0 || now.Sub(time.Unix(0, asked)) > reachLateIdle {
		return false
	}
	var edge time.Time
	var ok bool
	s.store.withRLock(func() { edge, ok = s.store.reachEdgeLocked() })
	if !ok || !s.reachLate.v.Load().due(edge, now) {
		return false
	}
	if err := s.buildReachLate(ctx, edge, now); err != nil {
		log.Printf("[reach] late set: %v", err)
		return false
	}
	return true
}

// startReachLateRefresher runs the refresher until stop is closed.
func (s *Server) startReachLateRefresher(stop <-chan struct{}) bool {
	if s.store == nil || s.db == nil {
		return false
	}
	s.reachLate.once.Do(func() { s.reachLate.kick = make(chan struct{}, 1) })
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		t := time.NewTicker(reachLateTick)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
			case <-s.reachLate.kick:
			}
			s.refreshReachLate(ctx, time.Now())
		}
	}()
	go func() { <-stop; cancel() }()
	return true
}

// reachLateSQL: first_seen bound (a stamp before it sorts below it, with or
// without a zone, as verifyRetainedHistory compares), since, limit.
const reachLateSQL = `SELECT o.id FROM observations o CROSS JOIN transmissions t
	WHERE t.first_seen < ? AND o.timestamp >= ? AND t.id = o.transmission_id LIMIT ?`

// advanceReachPolled moves a contiguous poll cursor: a poll that read every
// row after since up to next extends it when it started at or below it.
// Caller holds s.mu for writing.
func advanceReachPolled(cursor *int, since, next int) {
	if since <= *cursor && next > *cursor {
		*cursor = next
	}
}

// reachTokenNeedles returns the reliable tokens upper case and sorted: the
// scan's LIKE patterns are '%"TOK"%' for each.
func reachTokenNeedles(tokens map[string]bool) []string {
	out := make([]string, 0, len(tokens))
	for tok := range tokens {
		out = append(out, strings.ToUpper(tok))
	}
	slices.Sort(out)
	return out
}

// pathLikeAny reports whether path_json matches any of the scan's patterns
// the way SQLite's LIKE '%"TOK"%' does: the substring `"TOK"` anywhere,
// ASCII case-insensitive. Every occurrence starts at a quote, so one pass
// over the quotes checks all tokens (upper case hex, no wildcards) there.
func pathLikeAny(path string, toks []string) bool {
	// A plain byte loop: paths are a few dozen bytes, where IndexByte's call
	// costs more than it saves.
	for i := 0; i < len(path); i++ {
		if path[i] != '"' {
			continue
		}
		rest := path[i+1:]
		for _, tok := range toks {
			if n := len(tok); n < len(rest) && rest[n] == '"' && equalFoldUpperASCII(rest[:n], tok) {
				return true
			}
		}
	}
	return false
}

// equalFoldUpperASCII reports whether s folded to upper case (ASCII only,
// as SQLite's LIKE folds) equals upper.
func equalFoldUpperASCII(s, upper string) bool {
	for j := 0; j < len(s); j++ {
		c := s[j]
		if c >= 'a' && c <= 'z' {
			c -= 'a' - 'A'
		}
		if c != upper[j] {
			return false
		}
	}
	return true
}

// reachMemoryCoversLocked returns the edge when the store can name the
// transmissions of a window starting at since. The load without a cutoff
// (no retention, no hot window) held every row the database had, so before
// any eviction it covers every window. Caller holds s.mu (read).
func (s *PacketStore) reachMemoryCoversLocked(since int64) (time.Time, bool) {
	edge, ok := s.reachEdgeLocked()
	if !ok {
		return time.Time{}, false
	}
	from := edge.Unix()
	if edge.Nanosecond() != 0 {
		from++
	}
	if s.retentionHours <= 0 && s.hotStartupHours <= 0 && s.analyticsHistory.evictedFrom.IsZero() {
		from = math.MinInt64
	}
	return edge, from <= since
}

// reachMemorySelect scans the store for the held observations whose path
// matches a needle. covered is false when the window starts before the edge;
// ok is false when the store cannot name every transmission, or when late,
// the late set the request took, does not serve the window: that is checked
// before the scan and again after it, against the edge then.
func (s *PacketStore) reachMemorySelect(ctx context.Context, since int64, needles []string, late *reachLateSet, now time.Time) (sel reachMemSelection, covered, ok bool) {
	s.mu.RLock()
	edge, covers := s.reachMemoryCoversLocked(since)
	// The set is immutable: a few comparisons, before the copy, so a window
	// without a usable set costs the database scan nothing (review 4, F4).
	if !covers || !late.usable(edge, since, now) {
		s.mu.RUnlock()
		return reachMemSelection{}, covers, false
	}
	txs := slices.Clone(s.packets) // pointer copy; the scan reads each under the lock
	// The floors of the unpolled ranges, before the scan: a row the scan
	// does not see (polled into a scanned chunk or after the copy) is above
	// them (review 4, F1/F2).
	sel = reachMemSelection{maxObs: s.reachObsPolled, maxTx: s.reachTxPolled}
	s.mu.RUnlock()

	for start := 0; start < len(txs); start += reachMemChunkTxs {
		if ctx.Err() != nil {
			return reachMemSelection{}, true, false
		}
		end := min(start+reachMemChunkTxs, len(txs))
		s.mu.RLock()
		for _, tx := range txs[start:end] {
			for _, o := range tx.Observations {
				// An empty path may have been backfilled since (review F2).
				if o.PathJSON == "" || pathLikeAny(o.PathJSON, needles) {
					sel.obsIDs = append(sel.obsIDs, o.ID)
				}
			}
		}
		s.mu.RUnlock()
	}

	if reachMemScanHook != nil {
		reachMemScanHook()
	}
	// Re-check after the scan: an eviction can have moved the edge past
	// since, or past the late set's bound.
	s.mu.RLock()
	edge, covers = s.reachMemoryCoversLocked(since)
	if covers {
		sel.merged = slices.Clone(s.reachMerged)
	}
	s.mu.RUnlock()
	if !covers {
		return reachMemSelection{}, false, false
	}
	if !late.usable(edge, since, now) {
		return reachMemSelection{}, true, false
	}
	return sel, true, true
}

// reachMemoryEligible reports whether memory can select Reach rows at all.
// The load selects by transmissions.last_seen; test schemas without it are
// left to the database, as before.
func (s *Server) reachMemoryEligible() bool {
	return !reachMemoryOff.Load() && s.store != nil && s.db != nil && s.db.conn != nil && s.db.isV3() && s.db.hasLastSeen()
}

// reachRowsFromMemory is scanReachRows for a window the store covers. ok is
// false when the database scan must answer instead: no usable late set (the
// refresher is woken; the request never builds one), or more rows than the
// scan's cap, whose newest-first retry the scan does.
func (s *Server) reachRowsFromMemory(ctx context.Context, tokens map[string]bool, since int64) ([]pathRow, reachScanSelection, bool) {
	if !s.reachMemoryEligible() {
		return nil, reachScanSelection{}, false
	}
	now := time.Now()
	late := s.reachLate.v.Load()
	sel, covered, ok := s.store.reachMemorySelect(ctx, since, reachTokenNeedles(tokens), late, now)
	if covered {
		s.reachLate.asked.Store(now.UnixNano())
	}
	if !ok {
		if covered {
			s.reachLate.wake()
		}
		return nil, reachScanSelection{}, false
	}
	rows, err := s.readReachRowsOfTransmissions(ctx, sel, late, tokens, since)
	if err != nil {
		return nil, reachScanSelection{}, false
	}
	reachMemServes.Add(1)
	return sortedPathRows(rows), reachScanSelection{}, true
}

// errReachMemOverCap: more matching rows than the scan keeps; the scan
// answers, with its newest-first retry (review 4, F5).
var errReachMemOverCap = errors.New("reach: more rows than the scan's cap")

// reachIDRow is a pathRow with the observation id it is ordered by.
type reachIDRow struct {
	id int
	pathRow
}

// sortedPathRows returns the rows in observation id order, the order both
// selections hand to attributeDirections, so the SNR sums are added in the
// same order and the answers are equal to the last bit.
func sortedPathRows(rows []reachIDRow) []pathRow {
	slices.SortFunc(rows, func(a, b reachIDRow) int { return a.id - b.id })
	out := make([]pathRow, len(rows))
	for i := range rows {
		out[i] = rows[i].pathRow
	}
	return out
}

// readReachRowsOfTransmissions reads the scan's rows of the window for the
// transmissions sel and late name. The CROSS JOINs keep SQLite's order: the
// transmissions, then their observations by (transmission_id, timestamp).
func (s *Server) readReachRowsOfTransmissions(ctx context.Context, sel reachMemSelection, late *reachLateSet, tokens map[string]bool, since int64) ([]reachIDRow, error) {
	obsIDs, err := json.Marshal(append(slices.Clip(sel.obsIDs), late.obsIDs...))
	if err != nil {
		return nil, err
	}
	bound, mergedIDs := late.boundAt.UTC().Format("2006-01-02T15:04:05"), []int{}
	for _, m := range sel.merged {
		if m.firstSeen >= bound { // below it, late holds the rows
			mergedIDs = append(mergedIDs, m.id)
		}
	}
	merged, err := json.Marshal(mergedIDs)
	if err != nil {
		return nil, err
	}
	like, likeArgs := reachLikeClause(tokens)
	q := reachTxRowsSQL(like)
	args := append([]interface{}{string(obsIDs), string(merged), min(sel.maxObs, late.maxObs), sel.maxTx, since}, likeArgs...)
	rs, err := s.db.conn.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	var out []reachIDRow
	for scanned := 0; rs.Next(); scanned++ {
		if scanned == reachScanRowLimit { // counted as the scan counts its cap
			return nil, errReachMemOverCap
		}
		var r reachIDRow
		var pj sql.NullString
		var snr sql.NullFloat64
		if err := rs.Scan(&r.id, &r.observerPK, &r.fromPubkey, &r.payloadType, &pj, &snr); err != nil {
			return nil, err
		}
		if r.path = parsePathTokens(pj.String); !pj.Valid || len(r.path) == 0 {
			continue
		}
		if snr.Valid {
			r.snr, r.snrValid = snr.Float64, true
		}
		out = append(out, r)
	}
	return out, rs.Err()
}

// reachTxRowsSQL: observation ids (JSON), merged transmission ids (JSON), the
// highest observation and transmission ids named, since, like's arguments.
func reachTxRowsSQL(like string) string {
	return `WITH tx(id) AS (
	        SELECT o.transmission_id FROM json_each(?) j CROSS JOIN observations o WHERE o.id = j.value
	        UNION SELECT value FROM json_each(?)
	        UNION SELECT o.transmission_id FROM observations o WHERE o.id > ?
	        UNION SELECT t.id FROM transmissions t WHERE t.id > ?)
	      SELECT o.id, LOWER(COALESCE(obs.id,'')), LOWER(COALESCE(t.from_pubkey,'')), COALESCE(t.payload_type,0), o.path_json, ` + measuredSNRSQL("o.") + `
	      FROM tx CROSS JOIN observations o
	      JOIN transmissions t ON t.id = o.transmission_id
	      LEFT JOIN observers obs ON obs.rowid = o.observer_idx
	      WHERE o.transmission_id = tx.id AND o.timestamp >= ? AND (` + like + `)`
}
