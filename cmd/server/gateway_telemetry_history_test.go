package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// The period GET: range parsing and its 400s, the
// bucket table on UTC edges, end's clamping and alignment, who
// sees what (owner, public, hidden; an opt-out hides nothing), no-store
// on every answer with the handler called directly, the raw cap, the
// aggregates against brute force, restarts, latest and firstAt, ten years
// of daily buckets, 404 while off, the query plans, and the benchmarks
// (rule 0).

// history reads the period GET through the router; every answer must be
// no-store. A 200 is decoded.
func (e *gwTelEnv) history(pk, query string, mod ...func(*http.Request)) (*httptest.ResponseRecorder, GatewayTelemetryHistory) {
	e.t.Helper()
	w := e.req("GET", "/api/gateway/telemetry/"+pk+"/series?"+query, "", mod...)
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		e.t.Fatalf("%s: %d with Cache-Control %q", query, w.Code, cc)
	}
	var got GatewayTelemetryHistory
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
	}
	return w, got
}

// historyDirect calls the handler itself, past the router and its
// middleware, so a header it sends is the handler's own.
func historyDirect(srv *Server, pk, query string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "/api/gateway/telemetry/"+pk+"/series?"+query, nil)
	r = mux.SetURLVars(r, map[string]string{"pubkey": pk})
	w := httptest.NewRecorder()
	srv.handleGatewayTelemetryHistory(w, r)
	return w
}

// seedTelemetryBulk writes count readings of one series, at first, first +
// step, …, as the ingestor would: the series, the readings (the
// first of a second kept) and the series' day rows, made again from its
// readings. Test fixture only: the server never writes.
func seedTelemetryBulk(tb testing.TB, conn *sql.DB, pk, name string, channel int, first, step int64, count int, value func(i int) float64) {
	tb.Helper()
	tx, err := conn.Begin()
	if err != nil {
		tb.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES (?, ?, ?)
		ON CONFLICT (pubkey, name, channel) DO NOTHING`, pk, name, channel); err != nil {
		tb.Fatal(err)
	}
	var id int64
	if err := tx.QueryRow(`SELECT id FROM gateway_telemetry_series WHERE pubkey = ? AND name = ? AND channel = ?`, pk, name, channel).Scan(&id); err != nil {
		tb.Fatal(err)
	}
	add, err := tx.Prepare(`INSERT INTO gateway_telemetry_readings (series, at, value) VALUES (?, ?, ?) ON CONFLICT (series, at) DO NOTHING`)
	if err != nil {
		tb.Fatal(err)
	}
	for i := 0; i < count; i++ {
		if _, err := add.Exec(id, first+int64(i)*step, value(i)); err != nil {
			tb.Fatal(err)
		}
	}
	add.Close()
	if _, err := tx.Exec(`INSERT OR REPLACE INTO gateway_telemetry_daily (series, day, n, sum, min, max)
		SELECT series, at / 86400, COUNT(*), SUM(value), MIN(value), MAX(value) FROM gateway_telemetry_readings
		WHERE series = ? GROUP BY series, at / 86400`, id); err != nil {
		tb.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}
}

func TestGatewayTelemetryHistoryRangesAndErrors(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedReading(e.target, now-100, gateway.SensorVoltage, gateway.SelfChannel, 3.7)
	for rng, bucket := range map[string]int64{"24h": 0, "7d": 0, "30d": 21600, "90d": 86400, "180d": 86400, "365d": 86400, "all": 86400} {
		for _, q := range []string{"range=" + rng, "range=" + rng + "&end=" + fmt.Sprint(now-50), "range=" + rng + "&end=0"} {
			w, got := e.history(e.target, q)
			if w.Code != http.StatusOK || got.Range != rng || got.BucketSecs != bucket || len(got.Series) != 1 {
				t.Fatalf("%s: %d %s", q, w.Code, w.Body)
			}
		}
	}
	for _, q := range []string{"", "range=", "range=1d", "range=24H", "range=ALL", "range=week", "end=1", "range=24h&range=7d&end=x",
		"range=7d&end=", "range=7d&end=abc", "range=7d&end=-1", "range=7d&end=1.5", "range=7d&end=1e9", "range=all&end=soon",
		"range=7d&end=99999999999999999999"} {
		if w, _ := e.history(e.target, q); w.Code != http.StatusBadRequest {
			t.Fatalf("%q: %d %s", q, w.Code, w.Body)
		}
	}
	for _, pk := range []string{"xyz", e.target[:62], e.target + "00"} {
		if w, _ := e.history(pk, "range=7d"); w.Code != http.StatusBadRequest {
			t.Fatalf("key %q: %d", pk, w.Code)
		}
	}
	// The key in any case.
	if w, got := e.history(strings.ToUpper(e.target), "range=24h"); w.Code != http.StatusOK || len(got.Series) != 1 {
		t.Fatalf("upper case: %d %s", w.Code, w.Body)
	}
}

// The window: raw ranges are the span up to and with end; averaged ones
// widen to UTC bucket edges; end is clamped to [firstAt, now]; All
// runs from the first reading's day to the end of today and ignores end.
func TestGatewayTelemetryHistoryWindow(t *testing.T) {
	const day, six = 86400, 21600
	now := int64(1_800_000_000) // 08:00 UTC: 2 h into a six-hour bucket
	midnight := now - 8*3600
	first := now - 400*day - 5*3600
	for _, c := range []struct {
		name     string
		rng      string
		end      *int64
		firstAt  *int64
		from, to int64
	}{
		{"24h now", "24h", nil, &first, now + 1 - day, now + 1},
		{"7d in the past", "7d", i64(now - 1000), &first, now - 999 - 7*day, now - 999},
		{"7d after now", "7d", i64(now + 5000), &first, now + 1 - 7*day, now + 1},
		{"24h before the first reading", "24h", i64(first - 3*day), &first, first + 1 - day, first + 1},
		{"24h with nothing kept", "24h", i64(5), nil, 6 - day, 6},
		{"30d now", "30d", nil, &first, midnight + six - 30*day, midnight + 2*six},
		{"30d to an edge", "30d", i64(midnight + six - 1), &first, midnight + six - 30*day, midnight + six},
		{"30d from an edge", "30d", i64(midnight + six), &first, midnight + six - 30*day, midnight + 2*six},
		{"90d now", "90d", nil, &first, midnight - 90*day, midnight + day},
		{"90d to a midnight", "90d", i64(midnight - 1), &first, midnight - 90*day, midnight},
		{"180d", "180d", i64(midnight - 10*day + 7), &first, midnight - 190*day, midnight - 9*day},
		{"365d before the first reading", "365d", i64(0), &first, midnight - 400*day - 365*day, midnight - 399*day},
		{"all", "all", nil, &first, midnight - 400*day, midnight + day},
		{"all ignores end", "all", i64(now - 100*day), &first, midnight - 400*day, midnight + day},
		{"all with nothing kept", "all", nil, nil, midnight + day, midnight + day},
		{"all at a midnight", "all", nil, i64(midnight), midnight, midnight + day},
	} {
		rg := gwHistoryRanges[c.rng]
		from, to := gwHistoryWindow(rg, c.end, now, c.firstAt)
		if from != c.from || to != c.to {
			t.Fatalf("%s: [%d, %d), want [%d, %d)", c.name, from, to, c.from, c.to)
		}
		if rg.bucket > 0 && (from%rg.bucket != 0 || to%rg.bucket != 0) {
			t.Fatalf("%s: not on UTC %d s edges: [%d, %d)", c.name, rg.bucket, from, to)
		}
	}
	if alignDown(-1, day) != -day || alignUp(-day+1, day) != 0 || alignUp(0, day) != 0 {
		t.Fatal("alignment below the epoch")
	}
}

// The bucket table on readings every two hours: points for
// 24 h and 7 d, six-hour buckets of three readings for 30 d, day buckets of
// twelve from 90 d, each on a UTC edge.
func TestGatewayTelemetryHistoryBuckets(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	start := alignDown(now, gwHistoryDay) - 399*gwHistoryDay
	count := int((now-start)/7200) + 1
	seedTelemetryBulk(t, e.srv.db.conn, e.target, "noise_floor_dbm", 0, start, 7200, count, func(i int) float64 { return float64(-110 + i%7) })
	for _, c := range []struct {
		rng          string
		points, each int
		buckets      int
	}{
		{"24h", 12, 0, 0}, {"7d", 84, 0, 0}, {"30d", 0, 3, 121}, {"90d", 0, 12, 91}, {"180d", 0, 12, 181}, {"365d", 0, 12, 366}, {"all", 0, 12, 400},
	} {
		w, got := e.history(e.target, "range="+c.rng)
		if w.Code != http.StatusOK || len(got.Series) != 1 {
			t.Fatalf("%s: %d %s", c.rng, w.Code, w.Body)
		}
		s := got.Series[0]
		if len(s.Points) != c.points || len(s.Buckets) != c.buckets {
			t.Fatalf("%s: %d points, %d buckets", c.rng, len(s.Points), len(s.Buckets))
		}
		for i, b := range s.Buckets {
			full := c.each
			if c.rng == "all" && i == len(s.Buckets)-1 || c.rng != "all" && (i == 0 || i == len(s.Buckets)-1) {
				full = 0 // the partial bucket at an edge
			}
			if int64(b[0])%got.BucketSecs != 0 || (i > 0 && b[0]-s.Buckets[i-1][0] != float64(got.BucketSecs)) || (full > 0 && b[4] != float64(full)) {
				t.Fatalf("%s: bucket %d %v", c.rng, i, b)
			}
		}
		if c.rng == "all" && (got.From != start || got.To != alignUp(now+1, gwHistoryDay)) {
			t.Fatalf("all: [%d, %d)", got.From, got.To)
		}
	}
}

// gwBruteReading is a reading as the brute force sees it.
type gwBruteReading struct {
	name    string
	channel int
	at      int64
	v       float64
}

// bruteRestarts is the client's restartTimes (public/node-telemetry.js)
// over every uptime reading, each flag decided by the reading before it,
// then the starts in [from, to) that the period's readings show, or the
// first reading after it does. Later readings are not looked at: with a
// clock that drifts less than the slack between two answers only that one
// can show a run that began in the period (the random fixture drifts more,
// to cross the slack both ways).
func bruteRestarts(rs []gwBruteReading, from, to int64) []int64 {
	var up []gwBruteReading
	for _, r := range rs {
		if r.channel == 0 && r.name == gateway.StatUptime {
			up = append(up, r)
		}
	}
	sort.Slice(up, func(i, j int) bool { return up[i].at < up[j].at })
	next := int64(-1)
	for _, p := range up {
		if p.v >= 0 && p.at >= to {
			next = p.at
			break
		}
	}
	out := []int64{}
	var last *float64
	for _, p := range up {
		if p.v < 0 {
			continue
		}
		start := float64(p.at) - p.v
		if (last == nil || start-*last > 120) && start >= float64(from) && start < float64(to) && (p.at < to || p.at == next) {
			out = append(out, int64(math.Floor(start)))
		}
		last = &start
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] }) // the answer's order: oldest first
	return out
}

// bruteHistory is the answer worked out from every reading: no SQL.
func bruteHistory(rs []gwBruteReading, rg gwHistoryRange, end *int64, now int64) GatewayTelemetryHistory {
	out := GatewayTelemetryHistory{Series: []GatewayTelemetryHistorySeries{}, BucketSecs: rg.bucket}
	type key struct {
		name    string
		channel int
	}
	by := map[key][]gwBruteReading{}
	for _, r := range rs {
		if out.FirstAt == nil || r.at < *out.FirstAt {
			out.FirstAt = i64(r.at)
		}
		k := key{r.name, r.channel}
		by[k] = append(by[k], r)
	}
	out.From, out.To = gwHistoryWindow(rg, end, now, out.FirstAt)
	out.Restarts = bruteRestarts(rs, out.From, out.To)
	var keys []key
	for k := range by {
		if k.channel != 0 || k.name != gateway.StatUptime {
			keys = append(keys, k)
		}
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].channel != keys[j].channel {
			return keys[i].channel < keys[j].channel
		}
		return keys[i].name < keys[j].name
	})
	for _, k := range keys {
		rows := by[k]
		sort.Slice(rows, func(i, j int) bool { return rows[i].at < rows[j].at })
		var s GatewayTelemetryHistorySeries
		s.Name, s.Channel = k.name, k.channel
		for _, r := range rows {
			if r.at < out.To && r.at <= now {
				s.Latest = &GatewayTelemetryPoint{float64(r.at), r.v}
			}
		}
		if s.Latest == nil {
			continue
		}
		if k.channel == 0 && k.name == gateway.StatErrFlags {
			out.Series = append(out.Series, s)
			continue
		}
		type agg struct {
			n             int
			sum, lo, hi   float64
			start         int64
			first, filled bool
		}
		var buckets []*agg
		for _, r := range rows {
			if r.at < out.From || r.at >= out.To {
				continue
			}
			if rg.bucket == 0 {
				s.Points = append(s.Points, GatewayTelemetryPoint{float64(r.at), r.v})
				continue
			}
			st := alignDown(r.at, rg.bucket)
			if len(buckets) == 0 || buckets[len(buckets)-1].start != st {
				buckets = append(buckets, &agg{start: st, lo: r.v, hi: r.v})
			}
			b := buckets[len(buckets)-1]
			b.n++
			b.sum += r.v
			b.lo, b.hi = math.Min(b.lo, r.v), math.Max(b.hi, r.v)
		}
		for _, b := range buckets {
			s.Buckets = append(s.Buckets, GatewayTelemetryBucket{float64(b.start), roundSig4(b.sum / float64(b.n)), b.lo, b.hi, float64(b.n)})
		}
		out.Series = append(out.Series, s)
	}
	return out
}

// The aggregates, points, latest values, firstAt and restarts equal a brute
// force over random readings, for every range and ends inside, before and
// after the history. Values are multiples of 1/8, so every sum is exact
// whatever order SQLite adds in, and the means compare exactly.
func TestGatewayTelemetryHistoryMatchesBruteForce(t *testing.T) {
	for seed := int64(1); seed <= 3; seed++ {
		rnd := rand.New(rand.NewSource(seed))
		e := newGwTelEnv(t, nil)
		now := e.clock.Unix()
		var rs []gwBruteReading
		add := func(name string, channel int, at int64, v float64) {
			e.seedReading(e.target, at, name, channel, v)
			rs = append(rs, gwBruteReading{name, channel, at, v})
		}
		for _, s := range []struct {
			name    string
			channel int
			n       int
			back    int64
		}{
			{gateway.SensorVoltage, 1, 300, 420}, {"temperature", 1, 120, 420}, {gateway.StatNoiseFloor, 0, 250, 300},
			{gateway.StatTxAirPct, 0, 200, 40}, {gateway.StatErrFlags, 0, 60, 420}, {"late", 2, 20, 2},
		} {
			used := map[int64]bool{}
			for i := 0; i < s.n; i++ {
				at := now - rnd.Int63n(s.back*gwHistoryDay)
				if used[at] {
					continue
				}
				used[at] = true
				add(s.name, s.channel, at, float64(rnd.Intn(8001)-4000)/8)
			}
		}
		// Uptime: runs with drift around the slack, restarts, and now and
		// then a negative value the client skips.
		at, up := now-410*gwHistoryDay, int64(rnd.Intn(5000))
		for at < now {
			step := int64(3600 + rnd.Intn(30*3600))
			at += step
			switch r := rnd.Intn(100); {
			case r < 5:
				up = int64(rnd.Intn(3000))
			case r < 7:
				add(gateway.StatUptime, 0, at, -5)
				continue
			default:
				up += step + int64(rnd.Intn(301)-150)
			}
			add(gateway.StatUptime, 0, at, float64(up))
		}
		firstAt := now
		for _, r := range rs {
			if r.at < firstAt {
				firstAt = r.at
			}
		}
		for name, rg := range gwHistoryRanges {
			ends := []*int64{nil, i64(now - rnd.Int63n(400*gwHistoryDay)), i64(now - rnd.Int63n(400*gwHistoryDay)), i64(firstAt - 1000),
				i64(now + 5000), i64(alignDown(now-50*gwHistoryDay, gwHistorySixHours) - 1), i64(0)}
			for _, end := range ends {
				got, found, err := e.srv.db.GatewayTelemetryHistory(t.Context(), e.target, rg, end, now)
				if err != nil || !found {
					t.Fatalf("seed %d %s: %v %v", seed, name, found, err)
				}
				want := bruteHistory(rs, rg, end, now)
				if !reflect.DeepEqual(got, want) {
					gj, _ := json.Marshal(got)
					wj, _ := json.Marshal(want)
					t.Fatalf("seed %d %s end %v:\n got %s\nwant %s", seed, name, end, gj, wj)
				}
			}
		}
	}
}

// Restarts: a run start that moved on by more than the slack (120 s, the
// client's and the ingestor's) from the reading before's is a restart; by
// 120 s or less, or backwards, it is not. A restart late in the period whose
// first reading came after the period's end still counts, and the reading
// just before the period decides whether its first reading starts a run.
func TestGatewayTelemetryHistoryRestarts(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	const h = int64(3600)
	base := now - 10*h
	s0 := base - 1000 // the first reading's run
	s4 := base + 4*h - 50
	s5 := s4 + 121
	// One reading an hour from base; each is (at, at - start).
	for i, start := range []int64{s0, s0 + 120, s0 + 220, s0 + 170, s4, s5, s5} {
		at := base + int64(i)*h
		e.seedReading(e.target, at, gateway.StatUptime, 0, float64(at-start))
	}
	read := func(pk string, end int64) string {
		t.Helper()
		w, got := e.history(pk, fmt.Sprintf("range=24h&end=%d", end))
		if w.Code != http.StatusOK {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		return fmt.Sprint(got.Restarts)
	}
	for _, c := range []struct {
		name string
		end  int64
		want []int64
	}{
		{"now", now, []int64{s0, s4, s5}},
		// 10 s after the restart, before the reading at base + 4h that shows it.
		{"the restart after the end", s4 + 10, []int64{s0, s4}},
		{"before the restart", s4 - 10, []int64{s0}},
	} {
		if got := read(e.target, c.end); got != fmt.Sprint(c.want) {
			t.Fatalf("%s: %s, want %v", c.name, got, c.want)
		}
	}
	// A repeater whose first reading lies just before the period: its run
	// began before it; the next reading's start moved on by 100 s, within
	// the slack, so it is no restart, though it is the period's first.
	other := pk789("3")
	end := now - 2*gwHistoryDay
	from := end + 1 - gwHistoryDay
	e.seedReading(other, from-10, gateway.StatUptime, 0, 5)            // start from - 15
	e.seedReading(other, from+h, gateway.StatUptime, 0, float64(h-85)) // start from + 85
	e.seedReading(other, from+2*h, gateway.StatUptime, 0, 30)          // start from + 2h - 30: a restart
	if got := read(other, end); got != fmt.Sprint([]int64{from + 2*h - 30}) {
		t.Fatalf("a reading before the period: %s", got)
	}
	// Without uptime there are no restarts, as [].
	third := pk789("2")
	e.seedReading(third, now-10, gateway.SensorVoltage, 1, 3.9)
	if w, got := e.history(third, "range=all"); w.Code != http.StatusOK || got.Restarts == nil || len(got.Restarts) != 0 ||
		!strings.Contains(w.Body.String(), `"restarts":[]`) {
		t.Fatalf("no uptime: %d %s", w.Code, w.Body)
	}
}

// latest is each series' newest reading before to; radio_error_flags has
// only it; uptime_secs is no series; firstAt is the oldest reading of any
// series; name and retentionDays come with it.
func TestGatewayTelemetryHistoryLatestAndFirstAt(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedReading(e.target, now-50*gwHistoryDay, gateway.StatUptime, 0, 100)
	e.seedReading(e.target, now-10*gwHistoryDay, gateway.SensorVoltage, 1, 3.6)
	e.seedReading(e.target, now-9*gwHistoryDay, gateway.SensorVoltage, 1, 3.7)
	e.seedReading(e.target, now-100, gateway.SensorVoltage, 1, 3.8)
	e.seedReading(e.target, now-20*gwHistoryDay, gateway.StatErrFlags, 0, 4)
	e.seedReading(e.target, now-200, gateway.StatErrFlags, 0, 5)
	e.seedReading(e.target, now-60, "late", 2, 1)
	end := now - 9*gwHistoryDay
	w, got := e.history(e.target, fmt.Sprintf("range=24h&end=%d", end))
	if w.Code != http.StatusOK {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	want := []GatewayTelemetryHistorySeries{
		{Name: gateway.StatErrFlags, Channel: 0, Latest: &GatewayTelemetryPoint{float64(now - 20*gwHistoryDay), 4}},
		{Name: gateway.SensorVoltage, Channel: 1, Latest: &GatewayTelemetryPoint{float64(end), 3.7}, Points: []GatewayTelemetryPoint{{float64(end), 3.7}}},
	}
	if !reflect.DeepEqual(got.Series, want) || got.FirstAt == nil || *got.FirstAt != now-50*gwHistoryDay || got.Name != "Hilltop" ||
		got.RetentionDays != gateway.DefaultTelemetryRetentionDays || got.Truncated || len(got.Restarts) != 0 {
		t.Fatalf("%s", w.Body)
	}
	if strings.Contains(w.Body.String(), gateway.StatUptime) || strings.Count(w.Body.String(), `"points"`) != 1 || strings.Contains(w.Body.String(), `"buckets"`) {
		t.Fatalf("uptime, or flags with points: %s", w.Body)
	}
	// Now, at 365 d: the flags' latest only, never buckets.
	_, got = e.history(e.target, "range=365d")
	for _, s := range got.Series {
		if s.Name == gateway.StatErrFlags && (s.Latest == nil || s.Latest[1] != 5 || s.Buckets != nil || s.Points != nil) {
			t.Fatalf("flags at 365d: %+v", s)
		}
	}
	if len(got.Series) != 3 {
		t.Fatalf("365d: %+v", got.Series)
	}
	for days, want := range map[int]int{30: 30, 4000: gateway.MaxTelemetryRetentionDays, 0: gateway.DefaultTelemetryRetentionDays} {
		e2 := newGwTelEnv(t, func(c *gateway.Config) { c.Telemetry.RetentionDays = days })
		e2.seedReading(e2.target, now-10, gateway.SensorVoltage, 1, 3.9)
		if _, got := e2.history(e2.target, "range=24h"); got.RetentionDays != want {
			t.Fatalf("retentionDays %d: %d", days, got.RetentionDays)
		}
	}
}

// A reading after now (stored while the ingestor's clock ran ahead, then
// set back) is never a series' latest, whatever the range's last bucket
// reaches to: the latest is the newest reading at or before now. A series
// with only such a reading has no latest and is left out.
func TestGatewayTelemetryHistoryLatestIsNeverAfterNow(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	future := now + 3600
	e.seedReading(e.target, now-100, gateway.SensorVoltage, 1, 3.8)
	e.seedReading(e.target, future, gateway.SensorVoltage, 1, 9.9)
	e.seedReading(e.target, future, "ahead", 2, 1)
	want := GatewayTelemetryPoint{float64(now - 100), 3.8}
	for name, rg := range gwHistoryRanges {
		w, got := e.history(e.target, "range="+name)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		if rg.bucket > 0 && future >= got.To {
			t.Fatalf("%s: the reading after now is past the period's end %d: the test proves nothing", name, got.To)
		}
		if len(got.Series) != 1 || got.Series[0].Name != gateway.SensorVoltage || got.Series[0].Latest == nil || *got.Series[0].Latest != want {
			t.Fatalf("%s: %s", name, w.Body)
		}
	}
}

// Who sees the readings is today's GET's rule: everyone while they are
// public, the owner always; a hidden repeater reads as never collected
// (404); an opted-out one keeps its readings in public, and the answer
// has no enabled.
func TestGatewayTelemetryHistoryWhoSees(t *testing.T) {
	for name, hide := range gwTelHides() {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			now := e.clock.Unix()
			e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
			e.seedReading(e.target, now-1000, gateway.SensorVoltage, 1, 3.70)
			otherTok := e.signedInAs(pk789("c"), accOtherAID, "e000000000000009")
			for _, mod := range [][]func(*http.Request){nil, {withCookie(otherTok)}, {withCookie(e.tok)}} {
				if w, got := e.history(e.target, "range=7d", mod...); w.Code != http.StatusOK || len(got.Series) != 1 {
					t.Fatalf("before: %d %s", w.Code, w.Body)
				}
			}
			hide(e)
			for _, mod := range [][]func(*http.Request){nil, {withCookie(otherTok)}, {withCookie("not-a-token")}} {
				if w, _ := e.history(e.target, "range=7d", mod...); w.Code != http.StatusNotFound || w.Body.String() != `{"error":"not found"}`+"\n" {
					t.Fatalf("public after: %d %s", w.Code, w.Body)
				}
			}
			if w, got := e.history(e.target, "range=7d", withCookie(e.tok)); w.Code != http.StatusOK || len(got.Series) != 1 {
				t.Fatalf("owner after: %d %s", w.Code, w.Body)
			}
		})
	}
	t.Run("never collected", func(t *testing.T) {
		e := newGwTelEnv(t, nil)
		for _, pk := range []string{pk789("9"), e.target} {
			for _, mod := range [][]func(*http.Request){nil, {withCookie(e.tok)}} {
				if w, _ := e.history(pk, "range=all", mod...); w.Code != http.StatusNotFound || w.Body.String() != `{"error":"not found"}`+"\n" {
					t.Fatalf("%s: %d %s", pk, w.Code, w.Body)
				}
			}
		}
	})
	t.Run("opted out", func(t *testing.T) {
		e := newGwTelEnv(t, nil)
		now := e.clock.Unix()
		// No opt-in row: the owner turned it off. Readings over a year stay.
		for d := int64(0); d < 300; d += 30 {
			e.seedReading(e.target, now-d*gwHistoryDay, gateway.SensorVoltage, 1, 3.5+float64(d)/1000)
		}
		w, got := e.history(e.target, "range=all")
		if w.Code != http.StatusOK || len(got.Series) != 1 || len(got.Series[0].Buckets) != 10 || *got.FirstAt != now-270*gwHistoryDay {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		for _, field := range []string{`"enabled"`, `"intervalMinutes"`, `"lastOkAt"`, `"observer"`} {
			if strings.Contains(w.Body.String(), field) {
				t.Fatalf("the answer has %s: %s", field, w.Body)
			}
		}
	})
}

// no-store is the handler's own (called directly, past the middleware) on
// 200, 404 and 400; a repeater hidden between two requests is 404 on the
// second, so nothing kept shows it.
func TestGatewayTelemetryHistoryNoStore(t *testing.T) {
	e := newGwTelEnv(t, nil)
	e.seedReading(e.target, e.clock.Unix()-10, gateway.SensorVoltage, 1, 3.7)
	check := func(w *httptest.ResponseRecorder, code int) {
		t.Helper()
		if w.Code != code || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%d (want %d) with Cache-Control %q: %s", w.Code, code, w.Header().Get("Cache-Control"), w.Body)
		}
	}
	check(historyDirect(e.srv, e.target, "range=7d"), http.StatusOK)
	check(historyDirect(e.srv, pk789("9"), "range=7d"), http.StatusNotFound)
	check(historyDirect(e.srv, e.target, "range=1w"), http.StatusBadRequest)
	check(historyDirect(e.srv, "nope", "range=7d"), http.StatusBadRequest)
	e.seedHidden(e.target)
	check(historyDirect(e.srv, e.target, "range=7d"), http.StatusNotFound)
	// While telemetry is off.
	off := newGwEnv(t, nil)
	check(historyDirect(off.srv, off.target, "range=7d"), http.StatusNotFound)
}

// The raw cap: past 20,000 readings the newest of 24 h and 7 d are kept
// (truncated). The averaged ranges have no cap: their buckets bound them.
func TestGatewayTelemetryHistoryRawCap(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	const perSeries = 7 * 24 * 60 // one a minute for 7 days: 2 × 10,080 > 20,000
	first := now - perSeries*60 + 1
	for _, s := range []string{"a", "b"} {
		seedTelemetryBulk(t, e.srv.db.conn, e.target, s, 1, first, 60, perSeries, func(i int) float64 { return float64(i % 13) })
	}
	_, got := e.history(e.target, "range=7d")
	n := 0
	oldest := math.Inf(1)
	for _, s := range got.Series {
		n += len(s.Points)
		if !sort.SliceIsSorted(s.Points, func(i, j int) bool { return s.Points[i][0] < s.Points[j][0] }) {
			t.Fatalf("%s not oldest first", s.Name)
		}
		if s.Points[len(s.Points)-1][0] != float64(first+(perSeries-1)*60) {
			t.Fatalf("%s lost its newest", s.Name)
		}
		oldest = math.Min(oldest, s.Points[0][0])
	}
	// 160 readings over: the 80 oldest of each series' minutes go.
	if !got.Truncated || n != gwHistoryMaxRows || oldest != float64(first+80*60) {
		t.Fatalf("7d: truncated %v, %d points, oldest %v", got.Truncated, n, oldest)
	}
	if _, got := e.history(e.target, "range=24h"); got.Truncated || len(got.Series[0].Points) != 1440 {
		t.Fatalf("24h: %v %d", got.Truncated, len(got.Series[0].Points))
	}
	for _, rng := range []string{"30d", "90d", "all"} {
		_, got := e.history(e.target, "range="+rng)
		rows := 0.0
		for _, s := range got.Series {
			for _, b := range s.Buckets {
				rows += b[4]
			}
		}
		if got.Truncated || rows != 2*perSeries {
			t.Fatalf("%s: truncated %v, %v readings of %d", rng, got.Truncated, rows, 2*perSeries)
		}
	}
}

// 30 d at the 15-minute interval: 16 averaged series hold more than 20,000
// readings in the period, and every six-hour bucket comes back, none cut.
func TestGatewayTelemetryHistory30dNoCap(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	from, to := gwHistoryWindow(gwHistoryRanges["30d"], nil, now, i64(0))
	count := int((now-from)/900) + 1
	for k := 0; k < 16; k++ {
		seedTelemetryBulk(t, e.srv.db.conn, e.target, fmt.Sprintf("rate_%02d", k), 0, from, 900, count, func(i int) float64 { return float64(i%17) / 4 })
	}
	if 16*count <= gwHistoryMaxRows {
		t.Fatalf("setup: %d readings", 16*count)
	}
	w, got := e.history(e.target, "range=30d")
	if w.Code != http.StatusOK || got.Truncated || got.From != from || got.To != to || len(got.Series) != 16 {
		t.Fatalf("%d truncated %v [%d, %d) %d series", w.Code, got.Truncated, got.From, got.To, len(got.Series))
	}
	last := (now-alignDown(now, gwHistorySixHours))/900 + 1 // the partial bucket: 06:00 to 08:00 every 15 min
	for _, s := range got.Series {
		if len(s.Buckets) != 121 {
			t.Fatalf("%s: %d buckets", s.Name, len(s.Buckets))
		}
		for i, b := range s.Buckets {
			n := 24.0
			if i == 120 {
				n = float64(last)
			}
			if b[0] != float64(from+int64(i)*gwHistorySixHours) || b[4] != n {
				t.Fatalf("%s: bucket %d %v", s.Name, i, b)
			}
		}
	}
}

// At most 64 series, by channel then name; the uptime is none of them.
func TestGatewayTelemetryHistorySeriesCap(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedReading(e.target, now-10, gateway.StatUptime, 0, 100)
	e.seedReading(e.target, now-10, gateway.StatErrFlags, 0, 0)
	for ch := 1; ch <= 70; ch++ {
		e.seedReading(e.target, now-10, "temperature", ch, 20)
	}
	_, got := e.history(e.target, "range=24h")
	if len(got.Series) != gwHistoryMaxSeries || got.Series[0].Name != gateway.StatErrFlags || got.Series[63].Channel != 63 {
		t.Fatalf("%d series: %+v ... %+v", len(got.Series), got.Series[0], got.Series[len(got.Series)-1])
	}
}

// All is daily at any length of history: ten years give 3,650 day
// buckets a series, each a UTC midnight; 400 and 401 days the same
// bucket size.
func TestGatewayTelemetryHistoryTenYears(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	today := now / gwHistoryDay
	day0 := (today - 3649) * gwHistoryDay
	// Four readings a day at 01, 07, 13 and 19 UTC; today (now is 08:00)
	// has two so far.
	for _, s := range []string{gateway.StatNoiseFloor, gateway.StatTxAirPct, gateway.StatRecvPerHour} {
		seedTelemetryBulk(t, e.srv.db.conn, e.target, s, 0, day0+3600, 6*3600, 3649*4+2, func(i int) float64 { return float64(i%41) / 4 })
	}
	_, got := e.history(e.target, "range=all")
	if got.BucketSecs != gwHistoryDay || got.From != day0 || got.To != (today+1)*gwHistoryDay || len(got.Series) != 3 {
		t.Fatalf("all: %d [%d, %d) %d series", got.BucketSecs, got.From, got.To, len(got.Series))
	}
	for _, s := range got.Series {
		if len(s.Buckets) != 3650 {
			t.Fatalf("%s: %d buckets", s.Name, len(s.Buckets))
		}
		for i, b := range s.Buckets {
			n := 4.0
			if i == 3649 {
				n = 2
			}
			if b[0] != float64(day0+int64(i)*gwHistoryDay) || int64(b[0])%gwHistoryDay != 0 || b[4] != n {
				t.Fatalf("%s: bucket %d %v", s.Name, i, b)
			}
		}
	}
	for days, pk := range map[int64]string{400: pk789("4"), 401: pk789("5")} {
		seedTelemetryBulk(t, e.srv.db.conn, pk, gateway.StatNoiseFloor, 0, (today-days+1)*gwHistoryDay, gwHistoryDay, int(days), func(i int) float64 { return -100 })
		_, got := e.history(pk, "range=all")
		if got.BucketSecs != gwHistoryDay || len(got.Series) != 1 || int64(len(got.Series[0].Buckets)) != days {
			t.Fatalf("%d days: %d, %+v", days, got.BucketSecs, got.Series)
		}
	}
}

// While telemetry is off the answer is 404; without the tables every
// repeater reads as never collected (404), and the read never touches them.
func TestGatewayTelemetryHistoryOffAndWithoutTables(t *testing.T) {
	for name, mod := range map[string]func(*gateway.Config){
		"telemetry off": func(c *gateway.Config) { c.Telemetry = nil },
		"gateway off":   func(c *gateway.Config) { c.Enabled = nil },
	} {
		e := newGwEnv(t, mod)
		if w := e.req("GET", "/api/gateway/telemetry/"+e.target+"/series?range=7d", ""); w.Code != http.StatusNotFound || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: %d", name, w.Code)
		}
	}
	e := newGwTelEnv(t, nil)
	e.seedReading(e.target, e.clock.Unix()-10, gateway.SensorVoltage, 1, 3.7)
	e.srv.db.hasGatewayTelemetryFlag.v.Store(false)
	for _, table := range []string{"gateway_telemetry_series", "gateway_telemetry_readings", "gateway_telemetry_daily"} {
		if _, err := e.srv.db.conn.Exec(`DROP TABLE ` + table); err != nil {
			t.Fatal(err)
		}
	}
	for _, mod := range [][]func(*http.Request){nil, {withCookie(e.tok)}} {
		if w, _ := e.history(e.target, "range=all", mod...); w.Code != http.StatusNotFound {
			t.Fatalf("no tables: %d %s", w.Code, w.Body)
		}
	}
	got, found, err := e.srv.db.GatewayTelemetryHistory(t.Context(), e.target, gwHistoryRanges["7d"], nil, e.clock.Unix())
	if err != nil || found || got.Series == nil || got.Restarts == nil || len(got.Series) != 0 {
		t.Fatalf("no tables: %+v %v %v", got, found, err)
	}
}

// No range reads the readings or the daily table by a scan: every statement
// the period GET runs searches them by primary key (a deterministic stand-in
// for timing).
func TestGatewayTelemetryHistoryQueryPlans(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	for i := int64(0); i < 50; i++ {
		e.seedReading(e.target, now-i*3600, gateway.StatUptime, 0, float64(1000+i))
		e.seedReading(pk789(fmt.Sprint(i%9)), now-i*3600, gateway.SensorVoltage, 1, 3.7)
	}
	ids := []interface{}{int64(1), int64(2), int64(3), now - 30*gwHistoryDay, now}
	days := []interface{}{int64(1), int64(2), int64(3), now/gwHistoryDay - 30, now / gwHistoryDay}
	for _, c := range []struct {
		name, query string
		args        []interface{}
		want        []string
	}{
		{"firstAt", sqlGwHistoryFirstAt, []interface{}{e.target}, []string{"(pubkey=?)", "PRIMARY KEY (series=?)"}},
		{"latest", sqlGwHistoryLatest, []interface{}{now, e.target}, []string{"(pubkey=?)", "PRIMARY KEY (series=? AND at=?)", "PRIMARY KEY (series=? AND at<?)"}},
		{"raw (24h, 7d)", sqlGwHistoryRaw(3), ids, []string{"PRIMARY KEY (series=? AND at>? AND at<?)"}},
		{"six hours (30d)", sqlGwHistorySixHours(3), ids, []string{"PRIMARY KEY (series=? AND at>? AND at<?)"}},
		{"daily (90d to all)", sqlGwHistoryDaily(3), days, []string{"PRIMARY KEY (series=? AND day>? AND day<?)"}},
		{"restarts", sqlGwHistoryUptime, []interface{}{int64(1), now - 30*gwHistoryDay, now}, []string{"PRIMARY KEY (series=? AND at>? AND at<?)", "PRIMARY KEY (series=? AND at<?)", "PRIMARY KEY (series=? AND at>?)"}},
	} {
		rows, err := e.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+c.query, c.args...)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		rows.Close()
		all := strings.Join(plan, "\n")
		t.Logf("%s:\n%s", c.name, all)
		for _, w := range c.want {
			if !strings.Contains(all, w) {
				t.Fatalf("%s: no %q in\n%s", c.name, w, all)
			}
		}
		for _, line := range plan {
			if strings.HasPrefix(line, "SCAN ") {
				t.Fatalf("%s scans: %q in\n%s", c.name, line, all)
			}
		}
	}
}

func TestRoundSig4(t *testing.T) {
	for in, want := range map[float64]float64{
		0: 0, 3.14159: 3.142, -3.14159: -3.142, 12345.6: 12350, 0.000123456: 0.0001235, 99999: 1e5, 3.7: 3.7, -110: -110,
		1.0005: 1, 2.00051: 2.001, 1e-30 / 3: 3.333e-31, 1234: 1234,
	} {
		if got := roundSig4(in); got != want {
			t.Fatalf("roundSig4(%v) = %v, want %v", in, got, want)
		}
	}
}

// --- benchmarks (AGENTS.md rule 0) --------------------------------------------------

// gwHistoryBenchNow is the fixture's now: 2027-01-15 08:00 UTC.
const gwHistoryBenchNow = int64(1_800_000_000)

// gwHistoryBenchSeries is a status repeater with two sensors: the 19 series
// of BenchmarkGatewayTelemetrySeries7d (17 graphed, the uptime and the
// error flags).
func gwHistoryBenchSeries() []gwTelemetrySeriesKey {
	var out []gwTelemetrySeriesKey
	for _, n := range []string{gateway.StatUptime, gateway.StatNoiseFloor, gateway.StatLastRSSI, gateway.StatLastSNR,
		gateway.StatTxQueue, gateway.StatErrFlags, gateway.StatTxAirPct, gateway.StatRxAirPct, gateway.StatRecvPerHour,
		gateway.StatSentPerHour, gateway.StatRecvFloodPerHour, gateway.StatRecvDirectPerHour, gateway.StatSentFloodPerHour,
		gateway.StatSentDirectPerHour, gateway.StatFloodDupsPerHour, gateway.StatDirectDupsPerHour, gateway.StatRecvErrorsPerHour} {
		out = append(out, gwTelemetrySeriesKey{name: n})
	}
	return append(out, gwTelemetrySeriesKey{gateway.SensorVoltage, 1}, gwTelemetrySeriesKey{"temperature", 1})
}

// gwHistoryBenchFixture writes a ten-year database on disk and opens it as
// the server does (read-only). The measured repeater, in the middle of the
// key order, has every reading hourly for ten years up to now (19 series,
// ~1.66 M rows; its uptime restarts every 30 days) and its day rows made
// from them. Each other repeater has ten years of day rows (19 × 3,650) and
// its last 30 days of hourly readings: all of them hourly for ten years
// would be 300 M rows, more than a benchmark can write. Values have
// three decimals, as rates and voltages do. Rows are made inside SQLite
// (recursive CTEs), so writing the 200-repeater file takes seconds, not
// hours.
func gwHistoryBenchFixture(b *testing.B, repeaters int) (*DB, string) {
	b.Helper()
	prev := log.Writer()
	log.SetOutput(io.Discard) // the database's own lines would cut into the results
	defer log.SetOutput(prev)
	path := filepath.Join(b.TempDir(), "gw.db")
	rw, err := sql.Open("sqlite", path)
	if err != nil {
		b.Fatal(err)
	}
	must := func(_ sql.Result, err error) {
		b.Helper()
		if err != nil {
			b.Fatal(err)
		}
	}
	must(rw.Exec(`CREATE TABLE observers (id TEXT PRIMARY KEY, name TEXT, iata TEXT)`))
	if err := dbschema.EnsureGateway(rw); err != nil {
		b.Fatal(err)
	}
	tx, err := rw.Begin()
	if err != nil {
		b.Fatal(err)
	}
	const hour = 3600
	day0 := gwHistoryBenchNow/gwHistoryDay - 3649
	hours := (gwHistoryBenchNow - day0*gwHistoryDay) / hour // up to now
	measured := repeaters / 2
	value := `((i * 2654435761 + ?3 * 40503) % 100000) / 1000.0 - 50.0`
	raw := `WITH RECURSIVE h(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM h WHERE i + 1 < ?2)
		INSERT INTO gateway_telemetry_readings (series, at, value) SELECT ?3, ?4 + i * 3600, ` + value + ` FROM h`
	uptime := `WITH RECURSIVE h(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM h WHERE i + 1 < ?2)
		INSERT INTO gateway_telemetry_readings (series, at, value) SELECT ?3, ?4 + i * 3600, (i % 720) * 3600 + 17 FROM h`
	daily := `WITH RECURSIVE d(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM d WHERE i + 1 < ?2)
		INSERT INTO gateway_telemetry_daily (series, day, n, sum, min, max)
		SELECT ?3, ?4 + i, 24, 24 * v, v - 7.125, v + 9.375 FROM (SELECT i, ` + value + ` AS v FROM d)`
	for r := 0; r < repeaters; r++ {
		pk := fmt.Sprintf("%064x", r+1)
		for _, s := range gwHistoryBenchSeries() {
			res, err := tx.Exec(`INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES (?, ?, ?)`, pk, s.name, s.channel)
			if err != nil {
				b.Fatal(err)
			}
			id, _ := res.LastInsertId()
			q := raw
			if s.name == gateway.StatUptime {
				q = uptime
			}
			if r == measured {
				must(tx.Exec(q, 0, hours+1, id, day0*gwHistoryDay))
				must(tx.Exec(`INSERT INTO gateway_telemetry_daily (series, day, n, sum, min, max)
					SELECT series, at / 86400, COUNT(*), SUM(value), MIN(value), MAX(value) FROM gateway_telemetry_readings
					WHERE series = ? GROUP BY series, at / 86400`, id))
				continue
			}
			must(tx.Exec(q, hours+1-30*24, hours+1, id, day0*gwHistoryDay))
			must(tx.Exec(daily, nil, 3650, id, day0))
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	rw.Close()
	db, err := OpenDB(path)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { db.Close() })
	if !db.hasGatewayTelemetry() {
		b.Fatal("the telemetry tables are not detected")
	}
	return db, fmt.Sprintf("%064x", measured+1)
}

// benchGatewayTelemetryHistory times one period GET's reads and its JSON on
// the ten-year fixture, for 1 and 200 repeaters stored, and reports the
// answer's bytes. The fixture is written once per repeater count.
func benchGatewayTelemetryHistory(b *testing.B, rng string) {
	for _, repeaters := range []int{1, 200} {
		db, pk := gwHistoryBenchFixture(b, repeaters)
		rg := gwHistoryRanges[rng]
		var buf bytes.Buffer
		h, found, err := db.GatewayTelemetryHistory(b.Context(), pk, rg, nil, gwHistoryBenchNow)
		if err != nil || !found || len(h.Series) != 18 {
			b.Fatalf("%v %v: %d series", found, err, len(h.Series))
		}
		b.Run(fmt.Sprintf("repeaters=%d", repeaters), func(b *testing.B) {
			b.ReportAllocs()
			ctx := b.Context()
			for b.Loop() {
				h, _, err := db.GatewayTelemetryHistory(ctx, pk, rg, nil, gwHistoryBenchNow)
				if err != nil {
					b.Fatal(err)
				}
				buf.Reset()
				if err := json.NewEncoder(&buf).Encode(h); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportMetric(float64(buf.Len()), "json-bytes")
		})
	}
}

func BenchmarkGatewayTelemetryHistory24h(b *testing.B) { benchGatewayTelemetryHistory(b, "24h") }

// BenchmarkGatewayTelemetryHistory30d adds the worst 30 d (no row cap since
// the averaged ranges lost it): one repeater at the 15-minute interval
// with 64 averaged series and its uptime, 30 days and 2 hours of readings
// (~185,000), all aggregated.
func BenchmarkGatewayTelemetryHistory30d(b *testing.B) {
	benchGatewayTelemetryHistory(b, "30d")
	prev := log.Writer()
	log.SetOutput(io.Discard)
	path := filepath.Join(b.TempDir(), "gw.db")
	rw, err := sql.Open("sqlite", path)
	if err != nil {
		b.Fatal(err)
	}
	if _, err := rw.Exec(`CREATE TABLE observers (id TEXT PRIMARY KEY, name TEXT, iata TEXT)`); err != nil {
		b.Fatal(err)
	}
	if err := dbschema.EnsureGateway(rw); err != nil {
		b.Fatal(err)
	}
	from, _ := gwHistoryWindow(gwHistoryRanges["30d"], nil, gwHistoryBenchNow, i64(0))
	count := (gwHistoryBenchNow-from)/900 + 1
	pk := fmt.Sprintf("%064x", 1)
	for k := 0; k <= gwHistoryMaxSeries; k++ {
		name, value := fmt.Sprintf("rate_%02d", k), `((i * 2654435761 + ?3 * 40503) % 100000) / 1000.0 - 50.0`
		if k == gwHistoryMaxSeries {
			name, value = gateway.StatUptime, `i * 900 + 17`
		}
		res, err := rw.Exec(`INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES (?, ?, 0)`, pk, name)
		if err != nil {
			b.Fatal(err)
		}
		id, _ := res.LastInsertId()
		if _, err := rw.Exec(`WITH RECURSIVE h(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM h WHERE i + 1 < ?2)
			INSERT INTO gateway_telemetry_readings (series, at, value) SELECT ?3, ?4 + i * 900, `+value+` FROM h`, nil, count, id, from); err != nil {
			b.Fatal(err)
		}
	}
	rw.Close()
	db, err := OpenDB(path)
	log.SetOutput(prev)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { db.Close() })
	rg := gwHistoryRanges["30d"]
	h, _, err := db.GatewayTelemetryHistory(b.Context(), pk, rg, nil, gwHistoryBenchNow)
	if err != nil || len(h.Series) != gwHistoryMaxSeries || len(h.Series[0].Buckets) != 121 || h.Truncated {
		b.Fatalf("%v: %d series", err, len(h.Series))
	}
	var buf bytes.Buffer
	b.Run("repeaters=1/every=15m/series=64", func(b *testing.B) {
		b.ReportAllocs()
		ctx := b.Context()
		for b.Loop() {
			h, _, err := db.GatewayTelemetryHistory(ctx, pk, rg, nil, gwHistoryBenchNow)
			if err != nil {
				b.Fatal(err)
			}
			buf.Reset()
			if err := json.NewEncoder(&buf).Encode(h); err != nil {
				b.Fatal(err)
			}
		}
		b.ReportMetric(float64(buf.Len()), "json-bytes")
		b.ReportMetric(float64(count*gwHistoryMaxSeries), "readings")
	})
}

func BenchmarkGatewayTelemetryHistory365d(b *testing.B) { benchGatewayTelemetryHistory(b, "365d") }
func BenchmarkGatewayTelemetryHistoryAll(b *testing.B)  { benchGatewayTelemetryHistory(b, "all") }
