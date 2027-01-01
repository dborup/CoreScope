package main

import (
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

// Issue #2114 part 1: Node › Reach selects its rows from the packet store
// when the window is provably in memory, instead of a LIKE scan of every
// observation of the window in SQLite (8 s on a week of real data).
//
// The store only decides WHICH observations match: the ones whose path_json
// holds a reliable token (LIKE '%"TOK"%', case-insensitive like SQLite's
// LIKE) and whose time is in the window. The rows themselves are then read
// from SQLite by primary key, with the same columns as the scan, so every
// value (the SNR an upsert refreshed, the from_pubkey a backfill set) is the
// database's own. A candidate the database no longer has (pruned, or merged
// away by the ingestor) drops out there. What the store must guarantee is the
// other direction: every matching row of the window in the database is a
// candidate. That holds when
//
//   - the window starts at or after what the startup load proved
//     (retainedHistoryFrom, #509: every transmission with a later first_seen
//     is in memory; the load selects by last_seen, the newest observation
//     time, so one first seen earlier but heard since is in memory too). A
//     load without a cutoff (no retention, no hot window) took every row the
//     database had, so it proves every window;
//   - the window starts at or after the floor of every eviction so far
//     (reachEvictFloor): an eviction records, in reachDropped, each evicted
//     observation at or after its floor, so below the floor it proves
//     nothing. The floor is the retention edge at the time of the eviction
//     (or the new head after a memory-cap eviction), so a 7-day window on
//     a store keeping 7 days stays in memory until the next eviction;
//   - every other observation the store dropped while the database may still
//     hold it is in reachDropped: one of a transmission that is not in memory
//     (evicted, or older than the load), and one the store's observer+path
//     dedup dropped although it is a different row (a NULL observer_idx, or
//     a hash merge in memory). reachDropped is bounded; a row it cannot keep
//     closes every window that contains its time.
//
// The database is kept when any of this fails: no schema v3 (its integer
// timestamps give the window edge and the newest-first order) or no
// transmissions.last_seen (what the load selects by), no proven
// coverage, a window longer than memory, a dropped row that was not kept, a
// hash merge during the scan, or a failed read.
//
// Lock: the scan holds s.mu.RLock for at most reachMemChunkTxs transmissions
// at a time (a snapshot of the transmission list is taken first, a pointer
// copy), so a writer never waits for a whole window.

// reachMemChunkTxs is how many transmissions one read-lock hold scans.
const reachMemChunkTxs = 512

// reachMemFetchBatch is how many candidate ids one primary-key query reads.
const reachMemFetchBatch = 4000

// reachDroppedCap bounds reachDropped. Its entries age out once they are
// older than any window the store could still answer (see noteReachDropped).
const reachDroppedCap = 8192

// reachMaxWindow is the longest Reach window (clampDays).
const reachMaxWindow = 30 * 24 * time.Hour

// reachMemoryOff lets tests force the database path. Production never sets
// it.
var reachMemoryOff atomic.Bool

// reachMemScanHook, when set (tests only), runs between the chunked scan
// and the re-check, where a concurrent eviction or merge lands.
var reachMemScanHook func()

// reachDBScans and reachMemServes count how Reach rows were selected, for
// the tests that fail when the window scan comes back.
var reachDBScans, reachMemServes atomic.Int64

// reachDroppedRow is one observation the store dropped that the database
// may still hold.
type reachDroppedRow struct {
	id   int
	ts   int64 // unix seconds, the database's observation time
	path string
}

// reachDroppedSet holds the observations the store dropped while the
// database may still hold them (see above). Its own mutex: callers may or
// may not hold s.mu, and it takes no other lock.
type reachDroppedSet struct {
	mu   sync.Mutex
	rows []reachDroppedRow
	// lost is the newest time of a dropped row that was not kept (the set
	// was full, or its time did not parse); 0 when none. A window that
	// starts at or before it is answered by the database.
	lost int64
}

// noteReachDropped records an observation the store dropped although the
// database may hold it. ts is the observation's stored time. floor is the
// oldest instant any later window could still be answered from memory
// (rows older than it are not kept); zero means reachDroppedFloor(now).
// Safe with or without s.mu.
func (s *PacketStore) noteReachDropped(id int, ts, path string, floor int64) {
	t, ok := parseObsTimestamp(ts)
	if !ok {
		s.reachDropped.lose(math.MaxInt64)
		return
	}
	s.noteReachDroppedAt(id, t.Unix(), path, floor)
}

// noteReachDroppedAt is noteReachDropped with a parsed time.
func (s *PacketStore) noteReachDroppedAt(id int, ts int64, path string, floor int64) {
	if floor == 0 {
		floor = s.reachDroppedFloor(time.Now())
	}
	if ts < floor {
		return // no window the store can answer reaches back to it
	}
	d := &s.reachDropped
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.rows) >= reachDroppedCap {
		d.rows = slices.DeleteFunc(d.rows, func(r reachDroppedRow) bool { return r.ts < floor })
	}
	if len(d.rows) >= reachDroppedCap {
		d.lost = max(d.lost, ts)
		return
	}
	d.rows = append(d.rows, reachDroppedRow{id: id, ts: ts, path: path})
}

func (d *reachDroppedSet) lose(ts int64) {
	d.mu.Lock()
	d.lost = max(d.lost, ts)
	d.mu.Unlock()
}

// reachDroppedFloor is a lower bound for the start of any window the store
// may answer from now on: not older than the longest window, nor than the
// floor of the last eviction (the gate refuses a window below it).
func (s *PacketStore) reachDroppedFloor(now time.Time) int64 {
	return max(now.Add(-reachMaxWindow).Unix(), s.reachEvictFloor.Load())
}

// reachEvictionFloor is the floor an eviction at now records dropped
// observations from: the retention edge, or the new head (newHead, the
// first_seen of the oldest transmission left) after a memory-cap eviction,
// whichever is later. Caller holds s.mu for writing.
func (s *PacketStore) reachEvictionFloor(now time.Time, newHead string) int64 {
	floor := now.Add(-reachMaxWindow).Unix()
	if s.retentionHours > 0 {
		floor = max(floor, now.Add(-time.Duration(s.retentionHours*float64(time.Hour))).Unix())
	}
	if s.maxMemoryMB > 0 && newHead != "" {
		if t, ok := parseObsTimestamp(newHead); ok {
			floor = max(floor, t.Unix())
		}
	}
	return floor
}

// reachDroppedMatches returns the ids of the kept dropped rows that match
// the window and tokens, and whether no dropped row was lost at or after
// since. O(kept rows).
func (d *reachDroppedSet) matches(since int64, needles []string) ([]reachMemCand, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.lost >= since {
		return nil, false
	}
	var out []reachMemCand
	for _, r := range d.rows {
		if r.ts >= since && pathLikeAny(r.path, needles) {
			out = append(out, reachMemCand{id: r.id, ts: r.ts})
		}
	}
	return out, true
}

// reachMemCand is one candidate observation: its id and time.
type reachMemCand struct {
	id int
	ts int64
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

// reachMemoryCoversLocked reports whether the store can name every matching
// observation of a window starting at since (see the top of the file).
// Caller holds s.mu (read).
func (s *PacketStore) reachMemoryCoversLocked(since int64) bool {
	if !s.loaded || !s.backgroundLoadDone.Load() || s.backgroundLoadFailed.Load() || s.retainedHistoryFrom.IsZero() {
		return false
	}
	from := s.retainedHistoryFrom.Unix()
	if s.retentionHours <= 0 && s.hotStartupHours <= 0 {
		from = math.MinInt64 // the load had no cutoff
	}
	return max(from, s.reachEvictFloor.Load()) <= since
}

// reachMemoryCandidates scans the store for the observations of the window
// whose path matches a needle. ok is false when the store cannot prove the
// list complete; the caller then uses the database.
func (s *PacketStore) reachMemoryCandidates(ctx context.Context, since int64, needles []string) (cands []reachMemCand, ok bool) {
	s.mu.RLock()
	if !s.reachMemoryCoversLocked(since) {
		s.mu.RUnlock()
		return nil, false
	}
	txs := slices.Clone(s.packets) // pointer copy; the scan reads each under the lock
	s.mu.RUnlock()
	gen := s.reachMergeGen.Load()

	// A transmission whose newest observation (LatestSeen, one string form:
	// latestSeenForm) is older than the window has none in it.
	sinceForm := time.Unix(since, 0).UTC().Format("2006-01-02T15:04:05.000Z")
	for start := 0; start < len(txs); start += reachMemChunkTxs {
		if ctx.Err() != nil {
			return nil, false
		}
		end := min(start+reachMemChunkTxs, len(txs))
		s.mu.RLock()
		for _, tx := range txs[start:end] {
			if len(tx.LatestSeen) == len(sinceForm) && tx.LatestSeen < sinceForm {
				continue
			}
			for _, o := range tx.Observations {
				t, tok := o.ParsedTime()
				if !tok {
					// No time: the database's own compare decides. Keep it
					// as a candidate; the fetch re-checks the window.
					if pathLikeAny(o.PathJSON, needles) {
						cands = append(cands, reachMemCand{id: o.ID, ts: math.MaxInt64})
					}
					continue
				}
				if t.Unix() >= since && pathLikeAny(o.PathJSON, needles) {
					cands = append(cands, reachMemCand{id: o.ID, ts: t.Unix()})
				}
			}
		}
		s.mu.RUnlock()
	}

	if reachMemScanHook != nil {
		reachMemScanHook()
	}
	dropped, dok := s.reachDropped.matches(since, needles)
	if !dok {
		return nil, false
	}
	cands = append(cands, dropped...)

	// Re-check after the scan: an eviction can have moved its floor past
	// since, and a hash merge moves observations between transmissions the
	// scan may have read on either side of it.
	s.mu.RLock()
	covers := s.reachMemoryCoversLocked(since)
	s.mu.RUnlock()
	if !covers || s.reachMergeGen.Load() != gen {
		return nil, false
	}
	return cands, true
}

// reachRowsFromMemory is scanReachRows for a window the store covers: the
// same rows, selected from memory and read from the database by primary
// key. ok is false when the database scan must answer instead.
func (s *Server) reachRowsFromMemory(ctx context.Context, tokens map[string]bool, since int64) ([]pathRow, reachScanSelection, bool) {
	// transmissions.last_seen: the load selects by it, which is what puts a
	// transmission first seen before the coverage but heard in the window
	// in memory. Without it (test schemas only) the load uses first_seen.
	if reachMemoryOff.Load() || s.store == nil || s.db == nil || s.db.conn == nil || !s.db.isV3() || !s.db.hasLastSeen() {
		return nil, reachScanSelection{}, false
	}
	needles := reachTokenNeedles(tokens)
	cands, ok := s.store.reachMemoryCandidates(ctx, since, needles)
	if !ok {
		return nil, reachScanSelection{}, false
	}
	// The scan's newest-first retry order: timestamp, then id, descending.
	// Duplicates (a row both kept in reachDropped and back in memory) go.
	slices.SortFunc(cands, func(a, b reachMemCand) int {
		if a.ts != b.ts {
			if a.ts > b.ts {
				return -1
			}
			return 1
		}
		return b.id - a.id
	})
	cands = slices.CompactFunc(cands, func(a, b reachMemCand) bool { return a.id == b.id })

	// Read newest first, as the capped retry does, until one row more than
	// the cap proves the truncation. Candidate order is memory's time; the
	// database's time decides, so the rows found are ordered again below.
	var rows []reachIDRow
	for start := 0; start < len(cands) && len(rows) <= reachScanRowLimit; start += reachMemFetchBatch {
		end := min(start+reachMemFetchBatch, len(cands))
		got, err := s.fetchReachRowsByID(ctx, cands[start:end], since, needles)
		if err != nil {
			return nil, reachScanSelection{}, false
		}
		rows = append(rows, got...)
	}
	sel := reachScanSelection{}
	if len(rows) > reachScanRowLimit {
		// A truncated window: the scan's retry keeps the newest
		// reachScanRowLimit rows by (timestamp, id). Every candidate newer
		// than the last one read has been read, so this is that set.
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
		sel = reachScanSelection{truncated: true, newestFirst: true}
	}
	reachMemServes.Add(1)
	return sortedPathRows(rows), sel, true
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

// fetchReachRowsByID reads the candidate rows the scan would return: the
// scan's columns and joins, by primary key, kept only when the database's
// own values match the window and a token.
func (s *Server) fetchReachRowsByID(ctx context.Context, cands []reachMemCand, since int64, needles []string) ([]reachIDRow, error) {
	ids := make([]int, len(cands))
	for i, c := range cands {
		ids[i] = c.id
	}
	arg, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	q := `SELECT o.id, o.timestamp, LOWER(COALESCE(obs.id,'')), LOWER(COALESCE(t.from_pubkey,'')), COALESCE(t.payload_type,0), o.path_json, ` + measuredSNRSQL("o.") + `
	      FROM observations o
	      JOIN transmissions t ON t.id = o.transmission_id
	      LEFT JOIN observers obs ON obs.rowid = o.observer_idx
	      WHERE o.id IN (SELECT value FROM json_each(?))`
	rs, err := s.db.conn.QueryContext(ctx, q, string(arg))
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	out := make([]reachIDRow, 0, len(cands))
	for rs.Next() {
		var r reachIDRow
		var pj sql.NullString
		var snr sql.NullFloat64
		if err := rs.Scan(&r.id, &r.ts, &r.observerPK, &r.fromPubkey, &r.payloadType, &pj, &snr); err != nil {
			return nil, err
		}
		if r.ts < since || !pj.Valid || !pathLikeAny(pj.String, needles) {
			continue
		}
		r.path = parsePathTokens(pj.String)
		if len(r.path) == 0 {
			continue
		}
		if snr.Valid {
			r.snr, r.snrValid = snr.Float64, true
		}
		out = append(out, r)
	}
	return out, rs.Err()
}
