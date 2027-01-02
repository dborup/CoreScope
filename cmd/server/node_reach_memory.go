package main

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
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
//   - every observation in the window of a transmission first seen before
//     the edge (reachLateObs: late receptions, shared by every node);
//   - every row newer than the store's and that set's highest ids: rows
//     written after the last poll (review 3, F1).
//
// That is every matching row when every transmission first seen at or after
// the edge is held or named by a merge: the startup load proved it
// (retainedHistoryFrom, #509) and evictions move it (evictedFrom). The
// database answers instead without schema v3 or transmissions.last_seen,
// without proven coverage, while the content-hash migration runs (the only
// source of merges, so no scan straddles one after it), for a window
// starting before the edge, over reachLateMax late receptions, or on an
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
// with its database first_seen. It grows only during the startup migration,
// by at most two entries per merge. Caller holds s.mu for writing.
func (s *PacketStore) noteReachMergeLocked(winner, loser *StoreTx) {
	s.reachMerged = append(s.reachMerged, reachMergedTx{id: loser.ID, firstSeen: loser.FirstSeen})
	if loser.FirstSeen != "" && loser.FirstSeen < winner.FirstSeen {
		s.reachMerged = append(s.reachMerged, reachMergedTx{id: winner.ID, firstSeen: winner.FirstSeen})
	}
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
	maxObs int             // the store's highest observation id
	maxTx  int             // the store's highest transmission id
}

// reachLateTTL is how long one late set serves; its bound is that far past
// the edge, so retention eviction does not outrun it. reachLateMax caps it
// (a var for the tests): with more, memory declines.
const reachLateTTL = 5 * time.Minute

var reachLateMax = 50000

// reachLateCache holds the late set for every node (review 3, F2).
type reachLateCache struct {
	mu sync.Mutex // held while building: one build at a time (single flight)
	v  reachLateSet
}

// reachLateSet is the ids of the observations at or after the edge of the
// transmissions first seen before boundAt, up to observation maxObs. An
// observation keeps its id through a database merge, so it names its current
// transmission; later ones are read by id range, so the set stays exact.
type reachLateSet struct {
	built   time.Time
	boundAt time.Time // a whole second
	maxObs  int
	obsIDs  []int
	tooMany bool
}

// reachLateObs returns the late set for the edge, built when missing, expired
// or below it. Windows start at the edge or later (or there is no cutoff). A
// build reads the observations since the edge by timestamp, so it costs per
// window, not per history, once per reachLateTTL for every node. ok is false
// on an error or over reachLateMax.
func (s *Server) reachLateObs(ctx context.Context, edge time.Time) (reachLateSet, bool) {
	c := &s.reachLate
	c.mu.Lock()
	defer c.mu.Unlock()
	if v := c.v; !v.built.IsZero() && time.Since(v.built) < reachLateTTL && !edge.After(v.boundAt) {
		return v, !v.tooMany
	}
	v := reachLateSet{built: time.Now(), boundAt: edge.Add(reachLateTTL).Truncate(time.Second)}
	if err := s.db.conn.QueryRowContext(ctx, `SELECT COALESCE(MAX(id), 0) FROM observations`).Scan(&v.maxObs); err != nil {
		return v, false
	}
	rs, err := s.db.conn.QueryContext(ctx, reachLateSQL, v.boundAt.UTC().Format("2006-01-02T15:04:05"), edge.Unix(), reachLateMax+1)
	if err != nil {
		return v, false
	}
	defer rs.Close()
	for rs.Next() {
		var id int
		if err := rs.Scan(&id); err != nil {
			return v, false
		}
		v.obsIDs = append(v.obsIDs, id)
	}
	if rs.Err() != nil {
		return v, false
	}
	v.tooMany = len(v.obsIDs) > reachLateMax
	c.v = v
	return v, !v.tooMany
}

// reachLateSQL: first_seen bound (a stamp before it sorts below it, with or
// without a zone, as verifyRetainedHistory compares), since, limit.
const reachLateSQL = `SELECT o.id FROM observations o CROSS JOIN transmissions t
	WHERE t.first_seen < ? AND o.timestamp >= ? AND t.id = o.transmission_id LIMIT ?`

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
// matches a needle. ok is false when it cannot name every transmission.
func (s *PacketStore) reachMemorySelect(ctx context.Context, since int64, needles []string) (reachMemSelection, bool) {
	s.mu.RLock()
	if _, ok := s.reachMemoryCoversLocked(since); !ok {
		s.mu.RUnlock()
		return reachMemSelection{}, false
	}
	txs := slices.Clone(s.packets) // pointer copy; the scan reads each under the lock
	s.mu.RUnlock()

	var sel reachMemSelection
	for start := 0; start < len(txs); start += reachMemChunkTxs {
		if ctx.Err() != nil {
			return reachMemSelection{}, false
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
	// since. The highest ids are taken here, after the scan, so every row
	// the scan did not see is above them.
	s.mu.RLock()
	defer s.mu.RUnlock()
	edge, covers := s.reachMemoryCoversLocked(since)
	if !covers {
		return reachMemSelection{}, false
	}
	sel.merged, sel.edge, sel.maxObs, sel.maxTx = slices.Clone(s.reachMerged), edge, s.maxObsID, s.maxTxID
	return sel, true
}

// reachRowsFromMemory is scanReachRows for a window the store covers. ok is
// false when the database scan must answer instead.
func (s *Server) reachRowsFromMemory(ctx context.Context, tokens map[string]bool, since int64) ([]pathRow, reachScanSelection, bool) {
	// The load selects by transmissions.last_seen; test schemas without it
	// are left to the database, as before.
	if reachMemoryOff.Load() || s.store == nil || s.db == nil || s.db.conn == nil || !s.db.isV3() || !s.db.hasLastSeen() {
		return nil, reachScanSelection{}, false
	}
	sel, ok := s.store.reachMemorySelect(ctx, since, reachTokenNeedles(tokens))
	if !ok {
		return nil, reachScanSelection{}, false
	}
	late, ok := s.reachLateObs(ctx, sel.edge)
	if !ok {
		return nil, reachScanSelection{}, false
	}
	rows, err := s.readReachRowsOfTransmissions(ctx, sel, late, tokens, since)
	if err != nil {
		return nil, reachScanSelection{}, false
	}
	out := reachScanSelection{}
	if len(rows) > reachScanRowLimit {
		// The scan's capped retry keeps the newest rows by (timestamp, id).
		slices.SortFunc(rows, func(a, b reachIDRow) int { return cmp.Or(cmp.Compare(b.ts, a.ts), b.id-a.id) })
		rows = rows[:reachScanRowLimit]
		out = reachScanSelection{truncated: true, newestFirst: true}
	}
	reachMemServes.Add(1)
	return sortedPathRows(rows), out, true
}

// reachIDRow is a pathRow with the id and time it is ordered by.
type reachIDRow struct {
	id int
	ts int64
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
func (s *Server) readReachRowsOfTransmissions(ctx context.Context, sel reachMemSelection, late reachLateSet, tokens map[string]bool, since int64) ([]reachIDRow, error) {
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
	for rs.Next() {
		var r reachIDRow
		var pj sql.NullString
		var snr sql.NullFloat64
		if err := rs.Scan(&r.id, &r.ts, &r.observerPK, &r.fromPubkey, &r.payloadType, &pj, &snr); err != nil {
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
	      SELECT o.id, o.timestamp, LOWER(COALESCE(obs.id,'')), LOWER(COALESCE(t.from_pubkey,'')), COALESCE(t.payload_type,0), o.path_json, ` + measuredSNRSQL("o.") + `
	      FROM tx CROSS JOIN observations o
	      JOIN transmissions t ON t.id = o.transmission_id
	      LEFT JOIN observers obs ON obs.rowid = o.observer_idx
	      WHERE o.transmission_id = tx.id AND o.timestamp >= ? AND (` + like + `)`
}
