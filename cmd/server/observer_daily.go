package main

// #1397 M5 — the daily per-observer summary, read-only (#1283):
//
//   - GET /api/observers/{id}/daily: one observer's days of [from, to]
//     (default the 90 days to yesterday, at most observerDailyMaxDays);
//   - GET /api/observers/daily: every observer's days of [from, to]
//     (default the 30 days to yesterday, at most observerDailyBulkMaxDays),
//     one series per observer in id order.
//
// The rows are the ingestor's (observer_daily, cmd/ingestor/
// observer_daily.go): per UTC day the observer reported in, its observation
// count, those with a score and with an SNR, the median SNR, those scored
// with an SNR below 0 dB and how many of them scored 1000, the median margin
// at the network SF stored with the row, and the median threshold inferred
// from the score with its interquartile range. A day without a row is left
// out; backfilled is the day's observer_daily_days flag.
//
// Blacklisted observers (observerBlacklist) are not served: 404 for one,
// left out of the bulk answer, as on GET /api/observers. Inactive observers
// (observers.inactive) are kept, unlike on GET /api/observers: the rows are
// the history, and the observer did report on those days. A missing table (a
// server running against a database the new ingestor has not migrated yet)
// answers available: false with no days; a table once seen is remembered.
//
// Cost: one observer's read is a range of idx_observer_daily_observer (at
// most observerDailyMaxDays rows), not cached. The bulk read is a range of
// the (day, observer_id) key, at most observerDailyBulkMaxDays rows per
// observer, sorted and encoded: BenchmarkObserverDailyBulk1397 measures it
// at the longest range. Its answer is cached encoded, by range, until the
// ingestor writes or rebuilds a day (a COUNT/MAX over observer_daily_days,
// one row a day, per request); at most observerDailyCacheMax ranges.
//
// Config for the customizer later (AGENTS.md rule 8): the default and
// longest ranges below.

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/mux"
)

const (
	observerDailyDefaultDays     = 90
	observerDailyMaxDays         = 731
	observerDailyBulkDefaultDays = 30
	observerDailyBulkMaxDays     = 92
	observerDailyMaxIDLen        = 128
	// observerDailyCacheMax bounds the cached bulk ranges; an answer is at
	// most about 1.4 MB (60 observers x 92 days).
	observerDailyCacheMax = 8
)

// observerDailyNow is the clock; tests replace it.
var observerDailyNow = time.Now

// ObserverDailyDay is one observer's summary of one UTC day. The medians
// are null without a sample.
type ObserverDailyDay struct {
	Day             string   `json:"day"`
	Backfilled      bool     `json:"backfilled"`
	Observations    int      `json:"observations"`
	Scored          int      `json:"scored"`
	SNRCount        int      `json:"snrCount"`
	SNRMedian       *float64 `json:"snrMedian"`
	LowSNRCount     int      `json:"lowSnrCount"`     // with a score and SNR < 0 dB
	LowSNRScore1000 int      `json:"lowSnrScore1000"` // of them, score 1000
	SF              int      `json:"sf"`
	MarginMedian    *float64 `json:"marginMedian"`
	ThresholdCount  int      `json:"thresholdCount"`
	ThresholdMedian *float64 `json:"thresholdMedian"`
	ThresholdSpread *float64 `json:"thresholdSpread"`
}

// ObserverDailyResponse is GET /api/observers/{id}/daily.
type ObserverDailyResponse struct {
	ObserverID string             `json:"observerId"`
	From       string             `json:"from"`
	To         string             `json:"to"`
	Available  bool               `json:"available"`
	Days       []ObserverDailyDay `json:"days"`
}

// ObserverDailySeries is one observer's days in the bulk answer.
type ObserverDailySeries struct {
	ObserverID string             `json:"observerId"`
	Days       []ObserverDailyDay `json:"days"`
}

// ObserverDailyBulkResponse is GET /api/observers/daily.
type ObserverDailyBulkResponse struct {
	From      string                `json:"from"`
	To        string                `json:"to"`
	Available bool                  `json:"available"`
	Observers []ObserverDailySeries `json:"observers"`
}

// observerDailyCache is the endpoints' state, one per server: whether the
// ingestor has created the tables (they are never dropped), and the bulk
// answers by range, encoded, under the snapshot generation they were read at.
type observerDailyCache struct {
	seen atomic.Bool
	mu   sync.Mutex
	gen  observerDailyGen
	bulk map[string][]byte // "from|to" → the JSON answer
}

// observerDailyGen is what a bulk answer was read from: the ingestor's day
// markers. A new or rebuilt day adds a marker or a newer taken_at; rows are
// written in the same transaction as their marker. The observer blacklist
// is read once per process, so it needs no generation.
type observerDailyGen struct{ days, takenAt int64 }

// exists reports whether observer_daily and observer_daily_days exist.
func (c *observerDailyCache) exists(ctx context.Context, db *sql.DB) (bool, error) {
	if c.seen.Load() {
		return true, nil
	}
	var n int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('observer_daily', 'observer_daily_days')`).Scan(&n); err != nil {
		return false, err
	}
	if n == 2 {
		c.seen.Store(true)
	}
	return n == 2, nil
}

// cached returns the bulk answer for key if it was read at gen.
func (c *observerDailyCache) cached(gen observerDailyGen, key string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.gen != gen {
		return nil, false
	}
	b, ok := c.bulk[key]
	return b, ok
}

// store keeps an answer read at gen; another gen drops every answer read
// at the previous one. A lookup needs the exact gen, so an answer stored by
// a request that raced a newer day is never served once that day is seen.
// At most observerDailyCacheMax ranges are kept: a full cache is emptied
// first.
func (c *observerDailyCache) store(gen observerDailyGen, key string, b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if gen != c.gen {
		c.gen, c.bulk = gen, nil
	}
	if c.bulk == nil || len(c.bulk) >= observerDailyCacheMax {
		c.bulk = map[string][]byte{}
	}
	c.bulk[key] = b
}

const observerDailySelect = `SELECT d.observer_id, d.day, COALESCE(k.backfilled, 0) != 0, d.observations, d.scored, d.snr_count,
	d.snr_median, d.low_snr_count, d.low_snr_score_1000, d.sf, d.margin_median, d.threshold_count, d.threshold_median, d.threshold_spread
	FROM observer_daily d LEFT JOIN observer_daily_days k ON k.day = d.day `

// readObserverDaily runs observerDailySelect with where and calls add for
// each row.
func readObserverDaily(ctx context.Context, db *sql.DB, where string, add func(id string, d ObserverDailyDay), args ...any) error {
	rows, err := db.QueryContext(ctx, observerDailySelect+where, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	nullable := func(v sql.NullFloat64) *float64 {
		if !v.Valid {
			return nil
		}
		return &v.Float64
	}
	for rows.Next() {
		var id string
		var d ObserverDailyDay
		var snr, margin, thr, spread sql.NullFloat64
		if err := rows.Scan(&id, &d.Day, &d.Backfilled, &d.Observations, &d.Scored, &d.SNRCount,
			&snr, &d.LowSNRCount, &d.LowSNRScore1000, &d.SF, &margin, &d.ThresholdCount, &thr, &spread); err != nil {
			return err
		}
		d.SNRMedian, d.MarginMedian, d.ThresholdMedian, d.ThresholdSpread = nullable(snr), nullable(margin), nullable(thr), nullable(spread)
		add(id, d)
	}
	return rows.Err()
}

// handleObserverDaily serves GET /api/observers/{id}/daily.
func (s *Server) handleObserverDaily(w http.ResponseWriter, r *http.Request) {
	id := strings.ToLower(strings.TrimSpace(mux.Vars(r)["id"]))
	if id == "" || len(id) > observerDailyMaxIDLen {
		writeError(w, http.StatusBadRequest, "invalid observer id")
		return
	}
	if s.cfg.IsObserverBlacklisted(id) {
		writeError(w, http.StatusNotFound, "Observer not found")
		return
	}
	from, to, err := parseDayRange(r.URL.Query(), observerDailyNow(), observerDailyDefaultDays, observerDailyMaxDays)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	resp := ObserverDailyResponse{ObserverID: id, From: from, To: to, Days: []ObserverDailyDay{}}
	ok, err := s.observerDaily.exists(r.Context(), s.db.conn)
	if err == nil && ok {
		resp.Available = true
		err = readObserverDaily(r.Context(), s.db.conn, `WHERE d.observer_id = ? AND d.day >= ? AND d.day <= ? ORDER BY d.day`,
			func(_ string, d ObserverDailyDay) { resp.Days = append(resp.Days, d) }, id, from, to)
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "observer daily unavailable")
		return
	}
	writeJSON(w, resp)
}

// handleObserversDaily serves GET /api/observers/daily.
func (s *Server) handleObserversDaily(w http.ResponseWriter, r *http.Request) {
	from, to, err := parseDayRange(r.URL.Query(), observerDailyNow(), observerDailyBulkDefaultDays, observerDailyBulkMaxDays)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	resp := ObserverDailyBulkResponse{From: from, To: to, Observers: []ObserverDailySeries{}}
	ok, err := s.observerDaily.exists(r.Context(), s.db.conn)
	var gen observerDailyGen
	key := from + "|" + to
	if err == nil && ok {
		err = s.db.conn.QueryRowContext(r.Context(), `SELECT COUNT(*), COALESCE(MAX(taken_at), 0) FROM observer_daily_days`).Scan(&gen.days, &gen.takenAt)
		if b, hit := s.observerDaily.cached(gen, key); err == nil && hit {
			writeJSONBytes(w, b)
			return
		}
	}
	if err == nil && ok {
		resp.Available = true
		err = readObserverDaily(r.Context(), s.db.conn, `WHERE d.day >= ? AND d.day <= ? ORDER BY d.observer_id, d.day`,
			func(id string, d ObserverDailyDay) {
				if s.cfg.IsObserverBlacklisted(id) {
					return
				}
				if n := len(resp.Observers); n == 0 || resp.Observers[n-1].ObserverID != id {
					resp.Observers = append(resp.Observers, ObserverDailySeries{ObserverID: id})
				}
				last := &resp.Observers[len(resp.Observers)-1]
				last.Days = append(last.Days, d)
			}, from, to)
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "observer daily unavailable")
		return
	}
	b, err := json.Marshal(resp)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "observer daily unavailable")
		return
	}
	b = append(b, '\n') // as writeJSON's Encoder
	if resp.Available {
		s.observerDaily.store(gen, key, b)
	}
	writeJSONBytes(w, b)
}

// writeJSONBytes writes an encoded JSON answer.
func writeJSONBytes(w http.ResponseWriter, b []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.Write(b)
}
