package main

// The period GET: a repeater's readings over one of
// seven ranges, for the Telemetry view.
//
//	GET /api/gateway/telemetry/{pubkey}/series?range=<24h|7d|30d|90d|180d|365d|all>[&end=<unix s>]
//
// Today's GET (/api/gateway/telemetry/{pubkey}) is unchanged; this is a
// separate path. Who sees what is today's rule: a verified owner
// always, everyone else only while telemetryShownPublicly, so a repeater
// the admin hid, or the node list hides, reads as one never collected
// (404 here). An opted-out repeater is not hidden: its readings stay public
// for the retention. Every answer, 404 included, is sent no-store, so
// a hide shows on the next request. No rate limit and no cache: the
// daily rollup and the caps below bound what one answer costs.
//
// What a range reads:
//   - 24 h and 7 d: every reading (raw), at most gwHistoryMaxRows, the
//     newest when there are more (truncated);
//   - 30 d: six-hour buckets, a GROUP BY on the raw readings, with no row
//     cap: the answer is bounded by its buckets (121 × at most 64 series),
//     and a cap would only cut the period short, not save the read (the
//   - 90 d, 180 d, 365 d and All: daily buckets from gateway_telemetry_daily.
//     All is daily at any length of history.
//
// Bucket edges are UTC. A bucket is [start, mean, min, max, count];
// the mean is rounded to 4 significant digits, min and max are readings as
// stored. Two readings are not averaged: uptime_secs becomes restarts (run
// starts, with the client's slack), and radio_error_flags gives only its
// latest value, since a mean of a bit field means nothing.
//
// Everything is read in one read transaction (one snapshot), by primary key
// ranges only: no statement scans the readings or the daily table
// (TestGatewayTelemetryHistoryQueryPlans).

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/gateway"
)

const (
	// gwHistoryMaxRows bounds the points of 24 h and 7 d: seven days
	// at the 15-minute interval are about 12,600. It does not apply to 30 d,
	// whose buckets bound its answer.
	gwHistoryMaxRows = 20000
	// gwHistoryMaxSeries bounds the series an answer has: sensors can add
	// series.
	gwHistoryMaxSeries = 64
	gwHistorySixHours  = 6 * 3600
	gwHistoryDay       = 86400
)

// gwHistoryRange is one of the period GET's ranges: how far back from its
// end it reaches (0 for All, which starts at the first reading) and its
// bucket in seconds: 0 for every reading, gwHistorySixHours from the raw
// readings, gwHistoryDay from the daily rollup.
type gwHistoryRange struct {
	span   int64
	bucket int64
}

// gwHistoryRanges is the range table. Ranges are an enum only, so
// every answer is bounded.
var gwHistoryRanges = map[string]gwHistoryRange{
	"24h":  {span: gwHistoryDay},
	"7d":   {span: 7 * gwHistoryDay},
	"30d":  {span: 30 * gwHistoryDay, bucket: gwHistorySixHours},
	"90d":  {span: 90 * gwHistoryDay, bucket: gwHistoryDay},
	"180d": {span: 180 * gwHistoryDay, bucket: gwHistoryDay},
	"365d": {span: 365 * gwHistoryDay, bucket: gwHistoryDay},
	"all":  {bucket: gwHistoryDay},
}

// GatewayTelemetryHistory is GET /api/gateway/telemetry/{pubkey}/series.
// The opt-in's state (enabled, the interval, the last answer) is today's
// GET's, which the view also asks once.
type GatewayTelemetryHistory struct {
	Name          string                          `json:"name"`          // the node's name, for the view's header
	Range         string                          `json:"range"`         // as asked
	From          int64                           `json:"from"`          // Unix s, inclusive; a bucket edge when BucketSecs > 0
	To            int64                           `json:"to"`            // Unix s, exclusive
	BucketSecs    int64                           `json:"bucketSecs"`    // 0: every reading; else 21600 or 86400 (no weekly buckets)
	FirstAt       *int64                          `json:"firstAt"`       // the oldest reading kept; null when none
	RetentionDays int                             `json:"retentionDays"` // gateway.telemetry.retentionDays as it applies
	Truncated     bool                            `json:"truncated"`     // 24 h or 7 d: the row cap cut the oldest readings
	Restarts      []int64                         `json:"restarts"`      // run starts in [from, to), from uptime_secs
	Series        []GatewayTelemetryHistorySeries `json:"series"`
}

// GatewayTelemetryHistorySeries is one reading in the period, oldest first.
// radio_error_flags has its latest value only.
type GatewayTelemetryHistorySeries struct {
	Name    string                   `json:"name"`
	Channel int                      `json:"channel"`
	Latest  *GatewayTelemetryPoint   `json:"latest"`            // the newest reading before To and not after now
	Points  []GatewayTelemetryPoint  `json:"points,omitempty"`  // BucketSecs == 0
	Buckets []GatewayTelemetryBucket `json:"buckets,omitempty"` // BucketSecs > 0
}

// GatewayTelemetryBucket is one aggregate: [start, mean, min, max, count].
type GatewayTelemetryBucket [5]float64

// handleGatewayTelemetryHistory serves GET
// /api/gateway/telemetry/{pubkey}/series.
func (s *Server) handleGatewayTelemetryHistory(w http.ResponseWriter, r *http.Request) {
	noStore(w) // on every answer, 404 included
	t := s.gatewayTelemetrySvc()
	if !t.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	pk := strings.ToLower(gateway.NormalizeKey(mux.Vars(r)["pubkey"]))
	if pk == "" {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return
	}
	name, rg, end, err := parseGwHistoryQuery(r.URL.Query())
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx := r.Context()
	shown, err := s.telemetryVisible(w, r, pk)
	if err != nil {
		log.Printf("[gateway] checking who sees telemetry failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the telemetry")
		return
	}
	var h GatewayTelemetryHistory
	found := false
	if shown {
		h, found, err = s.db.GatewayTelemetryHistory(ctx, pk, rg, end, t.gw.now().Unix())
	}
	if err == nil && found {
		h.Name, err = s.db.nodeNameByPubkey(pk)
	}
	if err != nil {
		log.Printf("[gateway] reading telemetry history failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the telemetry")
		return
	}
	if !found {
		// Hidden and never collected read alike.
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	h.Range = name
	h.RetentionDays = int(t.gw.cfg.TelemetryRetention() / (24 * time.Hour))
	writeJSON(w, h)
}

// parseGwHistoryQuery reads range (required, one of gwHistoryRanges) and
// end (optional, Unix seconds, not negative). end is the last second the
// period covers; nil means now.
func parseGwHistoryQuery(q url.Values) (string, gwHistoryRange, *int64, error) {
	name := q.Get("range")
	rg, ok := gwHistoryRanges[name]
	if !ok {
		return "", rg, nil, errors.New("range must be one of 24h, 7d, 30d, 90d, 180d, 365d, all")
	}
	v, has := q["end"]
	if !has {
		return name, rg, nil, nil
	}
	end, err := strconv.ParseInt(v[0], 10, 64)
	if err != nil || end < 0 {
		return "", rg, nil, errors.New("end must be Unix seconds")
	}
	return name, rg, &end, nil
}

// gwHistoryWindow is the period [from, to) a range covers. end is the last
// second it covers: now when nil, and never after now nor before the first
// reading (firstAt, nil when there is none). A raw range is the span up to
// and with end; an averaged one widens to whole buckets on UTC edges,
// from aligned down and to up. All runs from the first reading's day to the
// end of today's, whatever end says.
func gwHistoryWindow(rg gwHistoryRange, end *int64, now int64, firstAt *int64) (from, to int64) {
	if rg.span == 0 {
		to = alignUp(now+1, rg.bucket)
		from = to
		if firstAt != nil && alignDown(*firstAt, rg.bucket) < to {
			from = alignDown(*firstAt, rg.bucket)
		}
		return from, to
	}
	e := now
	if end != nil {
		e = *end
	}
	if firstAt != nil && e < *firstAt {
		e = *firstAt
	}
	if e > now {
		e = now
	}
	stop := e + 1
	if rg.bucket == 0 {
		return stop - rg.span, stop
	}
	return alignDown(stop-rg.span, rg.bucket), alignUp(stop, rg.bucket)
}

// alignDown is the edge at or before x of buckets of b seconds counted from
// the Unix epoch (UTC midnights for a day); alignUp the edge at or after.
func alignDown(x, b int64) int64 { return x - ((x%b)+b)%b }
func alignUp(x, b int64) int64   { return alignDown(x+b-1, b) }

// roundSig4 rounds v to 4 significant digits: a bucket's mean.
func roundSig4(v float64) float64 {
	r, err := strconv.ParseFloat(strconv.FormatFloat(v, 'g', 4, 64), 64)
	if err != nil {
		return v
	}
	return r
}

func finite(vs ...float64) bool {
	for _, v := range vs {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return false
		}
	}
	return true
}

// telemetryOwner reports whether the request is signed in and, if it is,
// whether its account has a verified link to the repeater.
func (s *Server) telemetryOwner(w http.ResponseWriter, r *http.Request, pk string) (owns, signedIn bool, err error) {
	sess, serr := s.session(w, r)
	if serr != nil {
		return false, false, nil
	}
	owns, err = s.accountsSvc().ownsNode(r.Context(), sess.claims.AccountID, pk, true)
	return owns, true, err
}

// telemetryVisible is today's GET's rule for who sees a repeater's
// readings: a verified owner always, everyone else while
// telemetryShownPublicly (not hidden by the admin or the node list; an
// opt-out hides nothing).
func (s *Server) telemetryVisible(w http.ResponseWriter, r *http.Request, pk string) (bool, error) {
	owns, _, err := s.telemetryOwner(w, r, pk)
	if err != nil || owns {
		return owns, err
	}
	return s.telemetryShownPublicly(r.Context(), pk)
}

// --- database reads ---------------------------------------------------------

// The period GET's statements. Each reads by a primary key: the series by
// their unique key (sqlGatewayTelemetrySeriesKeys, today's GET's), the
// readings and the day rows by (series, at) and (series, day), one range
// per series, never a scan of either table.
const (
	// sqlGwHistoryFirstAt is the repeater's oldest reading: one key seek
	// per series.
	sqlGwHistoryFirstAt = `SELECT MIN((SELECT MIN(r.at) FROM gateway_telemetry_readings r WHERE r.series = s.id))
	FROM gateway_telemetry_series s WHERE s.pubkey = ?`
	// sqlGwHistoryLatest is each series' newest reading before to: two key
	// seeks per series.
	sqlGwHistoryLatest = `SELECT s.id, r.at, r.value FROM gateway_telemetry_series s
	JOIN gateway_telemetry_readings r ON r.series = s.id
		AND r.at = (SELECT MAX(x.at) FROM gateway_telemetry_readings x WHERE x.series = s.id AND x.at < ?)
	WHERE s.pubkey = ?`
	// sqlGwHistoryUptime reads the uptime series ?1 for the restarts in
	// [?2, ?3): its readings in the period, the one just before it (which
	// decides whether the period's first reading starts a run) and the first
	// one at or after its end (which shows a restart late in the period
	// whose first reading came after it). Negative uptimes are skipped, as
	// the client skips them. Three primary-key ranges; the restarts are
	// found in Go, about five times faster than a LAG() window here
	// (modernc, ten years of hourly uptime: 18 against 87 ms).
	sqlGwHistoryUptime = `SELECT at, value FROM gateway_telemetry_readings
	WHERE series = ?1 AND value >= 0
		AND at >= COALESCE((SELECT MAX(at) FROM gateway_telemetry_readings WHERE series = ?1 AND at < ?2 AND value >= 0), ?2)
		AND at <= COALESCE((SELECT MIN(at) FROM gateway_telemetry_readings WHERE series = ?1 AND at >= ?3 AND value >= 0), ?3)`
)

// sqlGwHistoryRaw reads n series' readings in [from, to), series by series,
// each oldest first, in key order (no sort).
func sqlGwHistoryRaw(n int) string {
	return `SELECT series, at, value FROM gateway_telemetry_readings
	WHERE series IN (` + sqlPlaceholders(n) + `) AND at >= ? AND at < ?`
}

// sqlGwHistorySixHours aggregates n series' readings in [from, to) by UTC
// six-hour bucket.
func sqlGwHistorySixHours(n int) string {
	return `SELECT series, at / ` + strconv.Itoa(gwHistorySixHours) + `, COUNT(*), SUM(value), MIN(value), MAX(value)
	FROM gateway_telemetry_readings
	WHERE series IN (` + sqlPlaceholders(n) + `) AND at >= ? AND at < ?
	GROUP BY series, at / ` + strconv.Itoa(gwHistorySixHours)
}

// sqlGwHistoryDaily reads n series' day rows in [from day, to day).
func sqlGwHistoryDaily(n int) string {
	return `SELECT series, day, n, sum, min, max FROM gateway_telemetry_daily
	WHERE series IN (` + sqlPlaceholders(n) + `) AND day >= ? AND day < ?`
}

// gwHistorySeries is a series the answer has: its id and key.
type gwHistorySeries struct {
	id int64
	gwTelemetrySeriesKey
}

// gwHistoryShown is the series an answer has, by channel then name, at
// most gwHistoryMaxSeries, without the uptime (which gives the restarts);
// and the uptime's id, 0 when it has none.
func gwHistoryShown(keys map[int64]gwTelemetrySeriesKey) ([]gwHistorySeries, int64) {
	var shown []gwHistorySeries
	var uptime int64
	for id, k := range keys {
		if k.channel == 0 && k.name == gateway.StatUptime {
			uptime = id
			continue
		}
		shown = append(shown, gwHistorySeries{id, k})
	}
	sort.Slice(shown, func(i, j int) bool {
		if shown[i].channel != shown[j].channel {
			return shown[i].channel < shown[j].channel
		}
		if shown[i].name != shown[j].name {
			return shown[i].name < shown[j].name
		}
		return shown[i].id < shown[j].id
	})
	if len(shown) > gwHistoryMaxSeries {
		shown = shown[:gwHistoryMaxSeries]
	}
	return shown, uptime
}

// GatewayTelemetryHistory reads a repeater's readings for the period GET
// in one read transaction: its series, its first reading, each series'
// latest before the period's end and not after now, the period's
// points or buckets, and the restarts. found is false when the repeater has
// no series (never collected, or every reading pruned), and without the
// telemetry tables. Name, Range and RetentionDays are the handler's.
func (db *DB) GatewayTelemetryHistory(ctx context.Context, pk string, rg gwHistoryRange, end *int64, now int64) (GatewayTelemetryHistory, bool, error) {
	out := GatewayTelemetryHistory{Restarts: []int64{}, Series: []GatewayTelemetryHistorySeries{}}
	if !db.hasGatewayTelemetry() {
		return out, false, nil
	}
	tx, err := db.conn.BeginTx(ctx, nil)
	if err != nil {
		return out, false, err
	}
	defer tx.Rollback() // read-only: nothing to commit
	keys, err := gatewayTelemetrySeriesKeys(ctx, tx, pk)
	if err != nil || len(keys) == 0 {
		return out, false, err
	}
	var first sql.NullInt64
	if err := tx.QueryRowContext(ctx, sqlGwHistoryFirstAt, pk).Scan(&first); err != nil {
		return out, false, err
	}
	out.FirstAt = nullInt64Ptr(first)
	out.From, out.To = gwHistoryWindow(rg, end, now, out.FirstAt)
	out.BucketSecs = rg.bucket
	shown, uptime := gwHistoryShown(keys)
	// Never after now, though an averaged range's last bucket reaches past
	// it: a reading stored while the ingestor's clock ran ahead would stay
	// the latest until the clock caught up, and newer readings would show
	// as older.
	latestTo := out.To
	if latestTo > now+1 {
		latestTo = now + 1
	}
	latest, err := gwHistoryLatest(ctx, tx, pk, latestTo)
	if err != nil {
		return out, false, err
	}
	// The series read for the period: all shown but the error flags.
	var ids []int64
	for _, s := range shown {
		if s.channel != 0 || s.name != gateway.StatErrFlags {
			ids = append(ids, s.id)
		}
	}
	var points map[int64][]GatewayTelemetryPoint
	var buckets map[int64][]GatewayTelemetryBucket
	switch {
	case len(ids) == 0 || out.From >= out.To:
	case rg.bucket == 0:
		points, out.Truncated, err = gwHistoryPoints(ctx, tx, ids, out.From, out.To)
	case rg.bucket == gwHistorySixHours:
		buckets, err = gwHistorySixHourBuckets(ctx, tx, ids, out.From, out.To)
	default:
		buckets, err = gwHistoryDailyBuckets(ctx, tx, ids, out.From, out.To)
	}
	if err != nil {
		return out, false, err
	}
	if uptime != 0 && out.From < out.To {
		if out.Restarts, err = gwHistoryRestarts(ctx, tx, uptime, out.From, out.To); err != nil {
			return out, false, err
		}
	}
	for _, s := range shown {
		l, ok := latest[s.id]
		if !ok {
			continue // nothing before the period's end
		}
		out.Series = append(out.Series, GatewayTelemetryHistorySeries{Name: s.name, Channel: s.channel, Latest: &l,
			Points: points[s.id], Buckets: buckets[s.id]})
	}
	return out, true, nil
}

// gwHistoryLatest reads each of the repeater's series' newest reading
// before to (at most now + 1); a value JSON cannot carry is left out.
func gwHistoryLatest(ctx context.Context, tx *sql.Tx, pk string, to int64) (map[int64]GatewayTelemetryPoint, error) {
	rows, err := tx.QueryContext(ctx, sqlGwHistoryLatest, to, pk)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]GatewayTelemetryPoint{}
	for rows.Next() {
		var id, at int64
		var v float64
		if err := rows.Scan(&id, &at, &v); err != nil {
			return nil, err
		}
		if finite(v) {
			out[id] = GatewayTelemetryPoint{float64(at), v}
		}
	}
	return out, rows.Err()
}

// gwHistoryPoints reads the series' readings in [from, to), at most
// gwHistoryMaxRows, the newest when there are more (truncated). Each
// series' points are oldest first.
func gwHistoryPoints(ctx context.Context, tx *sql.Tx, ids []int64, from, to int64) (map[int64][]GatewayTelemetryPoint, bool, error) {
	rows, err := tx.QueryContext(ctx, sqlGwHistoryRaw(len(ids)), gwHistoryArgs(ids, from, to)...)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	kept, over, err := keepNewestReadings(rows, gwHistoryMaxRows)
	if err != nil {
		return nil, false, err
	}
	out := map[int64][]GatewayTelemetryPoint{}
	for _, r := range kept {
		if finite(r.value) {
			out[r.series] = append(out[r.series], GatewayTelemetryPoint{float64(r.at), r.value})
		}
	}
	return out, over, nil
}

// gwHistorySixHourBuckets aggregates the series' readings in [from, to) by
// UTC six-hour bucket, every reading of the period: no row cap.
func gwHistorySixHourBuckets(ctx context.Context, tx *sql.Tx, ids []int64, from, to int64) (map[int64][]GatewayTelemetryBucket, error) {
	return gwHistoryBuckets(ctx, tx, sqlGwHistorySixHours(len(ids)), gwHistoryArgs(ids, from, to), gwHistorySixHours)
}

// gwHistoryDailyBuckets reads the series' day rows of [from, to), both
// UTC midnights.
func gwHistoryDailyBuckets(ctx context.Context, tx *sql.Tx, ids []int64, from, to int64) (map[int64][]GatewayTelemetryBucket, error) {
	return gwHistoryBuckets(ctx, tx, sqlGwHistoryDaily(len(ids)), gwHistoryArgs(ids, from/gwHistoryDay, to/gwHistoryDay), gwHistoryDay)
}

// gwHistoryBuckets reads rows of (series, bucket number, n, sum, min, max)
// into buckets of size seconds, each series' oldest first. A bucket JSON
// cannot carry (a value that is not finite) is left out.
func gwHistoryBuckets(ctx context.Context, tx *sql.Tx, query string, args []interface{}, size int64) (map[int64][]GatewayTelemetryBucket, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64][]GatewayTelemetryBucket{}
	for rows.Next() {
		var id, num, n int64
		var sum, lo, hi float64
		if err := rows.Scan(&id, &num, &n, &sum, &lo, &hi); err != nil {
			return nil, err
		}
		if n < 1 {
			continue
		}
		mean := sum / float64(n)
		if !finite(mean, lo, hi) {
			continue
		}
		out[id] = append(out[id], GatewayTelemetryBucket{float64(num * size), roundSig4(mean), lo, hi, float64(n)})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, bs := range out {
		sort.Slice(bs, func(i, j int) bool { return bs[i][0] < bs[j][0] })
	}
	return out, nil
}

// gwHistoryRestarts finds the run starts in [from, to) from the uptime
// series as the client's restartTimes does: a reading's start is its time
// less its uptime, and it is a restart when it is the first reading's, or
// moved on from the reading before's by more than the slack the client and
// the ingestor's rates use (gateway.StatusSlackSecs). Oldest first.
func gwHistoryRestarts(ctx context.Context, tx *sql.Tx, uptime, from, to int64) ([]int64, error) {
	rows, err := tx.QueryContext(ctx, sqlGwHistoryUptime, uptime, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []int64{}
	var last float64
	first := true
	for rows.Next() {
		var at int64
		var up float64
		if err := rows.Scan(&at, &up); err != nil {
			return nil, err
		}
		start := float64(at) - up
		if !finite(start) {
			continue
		}
		if (first || start-last > gateway.StatusSlackSecs) && start >= float64(from) && start < float64(to) {
			out = append(out, int64(math.Floor(start)))
		}
		first, last = false, start
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out, rows.Err()
}

func gwHistoryArgs(ids []int64, lo, hi int64) []interface{} {
	args := make([]interface{}, 0, len(ids)+2)
	for _, id := range ids {
		args = append(args, id)
	}
	return append(args, lo, hi)
}
