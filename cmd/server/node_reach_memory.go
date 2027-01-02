package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"slices"
	"strings"
	"sync/atomic"
	"time"
)

// Issue #2114 part 1: Node › Reach selects its rows with the packet store's
// help when the window is in memory, instead of a LIKE scan of every
// observation of the window in SQLite (8 s on a week of real data).
//
// Memory only names the transmissions that can hold a matching row. The rows
// themselves are the database's: every observation of those transmissions in
// the window whose path_json matches the scan's LIKE patterns, read through
// the (transmission_id, timestamp) index with the scan's columns and joins.
// So every value is the database's own, and rows the store holds once but
// the database twice (a NULL observer_idx, a hash-merge duplicate) come back
// as the scan returns them. The transmissions are
//
//   - those of every held observation whose path matches (at any time: a
//     duplicate the store dropped can be newer than the one it kept), or is
//     empty (the ingestor's path_json backfill rewrites only NULL and ''
//     paths, possibly after the store read them). They are named by
//     observation id, so the database's current transmission is read, also
//     after the ingestor merged one transmission into another;
//   - the transmissions of every in-memory hash merge (reachMerged): the
//     loser's rows keep its id until the ingestor merges them, and a winner
//     that took the loser's earlier first_seen is evicted by it while its
//     database row, first seen later, can be past the edge;
//   - every transmission first seen before the edge with an observation in
//     the window, one indexed query: late receptions of transmissions that
//     are evicted or older than the load.
//
// That is every matching row when every transmission first seen at or after
// the edge (by its database first_seen) is held or named by a merge: the
// startup load proved it (retainedHistoryFrom, #509)
// and evictions move it (analyticsHistory.evictedFrom). The database answers
// instead when: no schema v3 or transmissions.last_seen, no proven coverage, a window starting before the edge (memory would not save
// the scan), a hash merge during the scan, or a failed read.
//
// Lock: the scan holds s.mu.RLock for at most reachMemChunkTxs transmissions
// at a time (a snapshot of the transmission list is taken first, a pointer
// copy), so a writer never waits for a whole window.

// reachMemChunkTxs is how many transmissions one read-lock hold scans.
const reachMemChunkTxs = 512

// reachMemoryOff lets tests force the database path. Production never sets
// it.
var reachMemoryOff atomic.Bool

// reachMemScanHook, when set (tests only), runs between the chunked scan
// and the re-check, where a concurrent eviction or merge lands.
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
// anything: loser, and winner when it is about to take loser's earlier
// first_seen. Entries first seen before the edge are dropped: the query for
// transmissions older than the edge finds their rows. A transmission merged
// twice keeps its first entry, with its database first_seen. Caller holds
// s.mu for writing.
func (s *PacketStore) noteReachMergeLocked(winner, loser *StoreTx) {
	if edge, ok := s.reachEdgeLocked(); ok {
		bound := reachFirstSeenBound(edge)
		s.reachMerged = slices.DeleteFunc(s.reachMerged, func(m reachMergedTx) bool { return m.firstSeen < bound })
	}
	s.reachMerged = append(s.reachMerged, reachMergedTx{id: loser.ID, firstSeen: loser.FirstSeen})
	if loser.FirstSeen != "" && loser.FirstSeen < winner.FirstSeen {
		s.reachMerged = append(s.reachMerged, reachMergedTx{id: winner.ID, firstSeen: winner.FirstSeen})
	}
}

// reachEdgeLocked returns the instant from which every transmission is held:
// what the startup load proved, moved by every eviction since. ok is false
// when nothing is proven. Caller holds s.mu.
func (s *PacketStore) reachEdgeLocked() (time.Time, bool) {
	if !s.loaded || !s.backgroundLoadDone.Load() || s.backgroundLoadFailed.Load() || s.retainedHistoryFrom.IsZero() {
		return time.Time{}, false
	}
	edge := s.retainedHistoryFrom
	if s.analyticsHistory.evictedFrom.After(edge) {
		edge = s.analyticsHistory.evictedFrom
	}
	return edge, true
}

// reachFirstSeenBound is the first_seen string below which a transmission
// may not be held: the edge rounded up to its second, without a zone, so it
// sorts above every stamp before the edge (as verifyRetainedHistory
// compares).
func reachFirstSeenBound(edge time.Time) string {
	edge = edge.UTC()
	if whole := edge.Truncate(time.Second); whole.Before(edge) {
		edge = whole.Add(time.Second)
	}
	return edge.Format("2006-01-02T15:04:05")
}

// reachMemSelection is what the store names for one window.
type reachMemSelection struct {
	obsIDs    []int  // held observations whose path matches or is empty
	mergedTx  []int  // transmissions of in-memory merges
	tailBound string // transmissions first seen below it may not be held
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
// matches a needle. ok is false when the store cannot name every
// transmission; the caller then uses the database.
func (s *PacketStore) reachMemorySelect(ctx context.Context, since int64, needles []string) (reachMemSelection, bool) {
	s.mu.RLock()
	if _, ok := s.reachMemoryCoversLocked(since); !ok {
		s.mu.RUnlock()
		return reachMemSelection{}, false
	}
	txs := slices.Clone(s.packets) // pointer copy; the scan reads each under the lock
	gen := s.reachMergeGen.Load()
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
				// An empty path is one the ingestor's path_json backfill
				// may have filled in the database since the store read it
				// (#2114 review F2): its transmission is read too.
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
	// since, and a hash merge moves observations between transmissions the
	// scan may have read on either side of it.
	s.mu.RLock()
	defer s.mu.RUnlock()
	edge, covers := s.reachMemoryCoversLocked(since)
	if !covers || s.reachMergeGen.Load() != gen {
		return reachMemSelection{}, false
	}
	for _, m := range s.reachMerged {
		sel.mergedTx = append(sel.mergedTx, m.id)
	}
	sel.tailBound = reachFirstSeenBound(edge)
	return sel, true
}

// reachRowsFromMemory is scanReachRows for a window the store covers: the
// same rows, read from the database for the transmissions the store names.
// ok is false when the database scan must answer instead.
func (s *Server) reachRowsFromMemory(ctx context.Context, tokens map[string]bool, since int64) ([]pathRow, reachScanSelection, bool) {
	// transmissions.last_seen: the load selects by it, which is what puts a
	// transmission first seen before the edge but heard in the window in
	// memory. Without it (test schemas only) the load uses first_seen.
	if reachMemoryOff.Load() || s.store == nil || s.db == nil || s.db.conn == nil || !s.db.isV3() || !s.db.hasLastSeen() {
		return nil, reachScanSelection{}, false
	}
	sel, ok := s.store.reachMemorySelect(ctx, since, reachTokenNeedles(tokens))
	if !ok {
		return nil, reachScanSelection{}, false
	}
	rows, err := s.readReachRowsOfTransmissions(ctx, sel, tokens, since)
	if err != nil {
		return nil, reachScanSelection{}, false
	}
	out := reachScanSelection{}
	if len(rows) > reachScanRowLimit {
		// The scan's capped retry keeps the newest reachScanRowLimit rows by
		// (timestamp, id).
		slices.SortFunc(rows, func(a, b reachIDRow) int {
			if a.ts != b.ts {
				if a.ts > b.ts {
					return -1
				}
				return 1
			}
			return b.id - a.id
		})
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

// readReachRowsOfTransmissions reads the scan's rows (its columns, joins and
// LIKE patterns) of the window for the transmissions sel names: those of its
// observations, those merged away in memory, and those first seen below its
// bound with an observation in the window. The CROSS JOINs keep SQLite's
// order: the transmissions first, then their observations by
// (transmission_id, timestamp).
func (s *Server) readReachRowsOfTransmissions(ctx context.Context, sel reachMemSelection, tokens map[string]bool, since int64) ([]reachIDRow, error) {
	obsIDs, err := json.Marshal(sel.obsIDs)
	if err != nil {
		return nil, err
	}
	merged, err := json.Marshal(sel.mergedTx)
	if err != nil {
		return nil, err
	}
	like, likeArgs := reachLikeClause(tokens)
	q := reachTxRowsSQL(like)
	args := append([]interface{}{string(obsIDs), string(merged), sel.tailBound, since, since}, likeArgs...)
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
		if !pj.Valid {
			continue
		}
		if r.path = parsePathTokens(pj.String); len(r.path) == 0 {
			continue
		}
		if snr.Valid {
			r.snr, r.snrValid = snr.Float64, true
		}
		out = append(out, r)
	}
	return out, rs.Err()
}

// reachTxRowsSQL is readReachRowsOfTransmissions' query for the LIKE clause
// like. Arguments: the observation ids (JSON), the merged-away transmission
// ids (JSON), the first_seen bound, since, since, then like's arguments.
func reachTxRowsSQL(like string) string {
	return `WITH tx(id) AS (
	        SELECT o.transmission_id FROM json_each(?) j CROSS JOIN observations o WHERE o.id = j.value
	        UNION SELECT value FROM json_each(?)
	        UNION SELECT t.id FROM transmissions t WHERE t.first_seen < ?
	          AND EXISTS (SELECT 1 FROM observations o WHERE o.transmission_id = t.id AND o.timestamp >= ?))
	      SELECT o.id, o.timestamp, LOWER(COALESCE(obs.id,'')), LOWER(COALESCE(t.from_pubkey,'')), COALESCE(t.payload_type,0), o.path_json, ` + measuredSNRSQL("o.") + `
	      FROM tx CROSS JOIN observations o
	      JOIN transmissions t ON t.id = o.transmission_id
	      LEFT JOIN observers obs ON obs.rowid = o.observer_idx
	      WHERE o.transmission_id = tx.id AND o.timestamp >= ? AND (` + like + `)`
}
