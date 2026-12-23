package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/packetpath"
)

// #1045: one transmission row for the message hash/scope tests. raw is the
// stored frame's hex (header, transport codes on routes 0/3, path byte, ...).
type mhsRow struct {
	raw         string
	routeType   interface{} // int or nil (route not decoded)
	payloadType int
	age         time.Duration
}

func insertMHSRows(t testing.TB, db *DB, now time.Time, rows []mhsRow) {
	t.Helper()
	for i, r := range rows {
		ts := now.Add(-r.age).UTC().Format(time.RFC3339)
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES (?, ?, ?, ?, ?, '{"type":"CHAN","channel":"#mhs","text":"A: hi"}', '#mhs')`,
			r.raw, fmt.Sprintf("mhs-%d", i), ts, r.routeType, r.payloadType)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		// Three observations of the same transmission: it must still count once.
		for o := 0; o < 3; o++ {
			if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp) VALUES (?, 1, '[]', ?)`,
				id, now.Add(-r.age).Unix()+int64(o)); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func mhsWindow(t *testing.T, resp *MessageHashScopeResponse, name string) MessageHashScopeWindow {
	t.Helper()
	for _, w := range resp.Windows {
		if w.Window == name {
			return w
		}
	}
	t.Fatalf("window %q missing from %+v", name, resp.Windows)
	return MessageHashScopeWindow{}
}

func TestMessageHashScopeClassification(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES ('obs-mhs', 'Observer', 'AAR')`); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	h := time.Hour
	d := 24 * time.Hour
	insertMHSRows(t, db, now, []mhsRow{
		// Last 24 h.
		{"1500AABB", 1, 5, 2 * h},            // channel, FLOOD, zero-hop 0x00 = 1 byte -> both
		{"1541AABBCCDD", 1, 5, 3 * h},        // channel, FLOOD, 2-byte -> no scope only
		{"1411223344" + "02AABB", 0, 5, h},   // channel, TRANSPORT_FLOOD, 1-byte -> 1 byte only
		{"1411223344" + "81AABBCC", 0, 5, h}, // channel, TRANSPORT_FLOOD, 3-byte -> neither
		{"15C0AABB", 1, 5, h},                // channel, FLOOD, reserved 4-byte width -> unknown size, no scope
		{"15", 1, 5, h},                      // channel, FLOOD, no path byte -> unknown size, no scope
		{"1500AABB", nil, 5, h},              // channel, route not decoded -> unknown scope, 1 byte
		{"0900AABB", 1, 2, h},                // direct message, FLOOD, 1 byte -> both
		{"0A00AABB", 2, 2, h},                // direct message, DIRECT routed -> left out
		{"0B11223344" + "00AABB", 3, 2, h},   // direct message, TRANSPORT_DIRECT -> left out
		{"1100AABB", 1, 4, h},                // ADVERT -> not a message
		// 1-7 days.
		{"1500AABB", 1, 5, 3 * d}, // channel, both
		{"0940AABB", 1, 2, 3 * d}, // direct message, no scope only
		// 7-30 days.
		{"1411223344" + "00AABB", 0, 5, 20 * d}, // channel, scoped zero-hop -> 1 byte only
		// Outside 30 days.
		{"1500AABB", 1, 5, 40 * d},
		{"1100AABB", 1, 4, 30*d + 2*h}, // ADVERT: other traffic reaches back too
	})

	resp, err := db.GetMessageHashScopeStats(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.Windows) != 3 {
		t.Fatalf("want 3 windows, got %d", len(resp.Windows))
	}

	w24 := mhsWindow(t, resp, "24h")
	wantCh24 := MessageHashScopeCounts{Total: 7, OneByte: 3, NoScope: 4, Both: 1, UnknownHashSize: 2, UnknownScope: 1,
		TwoByte: 1, ThreeByte: 1, TwoByteNoScope: 1}
	if w24.Channel != wantCh24 {
		t.Errorf("24h channel = %+v, want %+v", w24.Channel, wantCh24)
	}
	wantDM24 := MessageHashScopeCounts{Total: 1, OneByte: 1, NoScope: 1, Both: 1}
	if w24.Direct != wantDM24 {
		t.Errorf("24h direct = %+v, want %+v", w24.Direct, wantDM24)
	}
	wantAll24 := MessageHashScopeCounts{Total: 8, OneByte: 4, NoScope: 5, Both: 2, UnknownHashSize: 2, UnknownScope: 1,
		TwoByte: 1, ThreeByte: 1, TwoByteNoScope: 1}
	if w24.All != wantAll24 {
		t.Errorf("24h all = %+v, want %+v", w24.All, wantAll24)
	}
	if w24.DirectRouted != 2 {
		t.Errorf("24h directRouted = %d, want 2", w24.DirectRouted)
	}

	w7 := mhsWindow(t, resp, "7d")
	wantAll7 := MessageHashScopeCounts{Total: 10, OneByte: 5, NoScope: 7, Both: 3, UnknownHashSize: 2, UnknownScope: 1,
		TwoByte: 2, ThreeByte: 1, TwoByteNoScope: 2}
	if w7.All != wantAll7 {
		t.Errorf("7d all = %+v, want %+v", w7.All, wantAll7)
	}
	w30 := mhsWindow(t, resp, "30d")
	wantAll30 := MessageHashScopeCounts{Total: 11, OneByte: 6, NoScope: 7, Both: 3, UnknownHashSize: 2, UnknownScope: 1,
		TwoByte: 2, ThreeByte: 1, TwoByteNoScope: 2}
	if w30.All != wantAll30 {
		t.Errorf("30d all = %+v, want %+v", w30.All, wantAll30)
	}
	// The DB reaches back 40 days, so every window is fully covered.
	for _, w := range resp.Windows {
		if !w.Complete || math.Abs(w.CoveredDays-w.Days) > 1e-9 {
			t.Errorf("%s: complete=%v coveredDays=%v days=%v, want full coverage", w.Window, w.Complete, w.CoveredDays, w.Days)
		}
	}
}

// The windows must be honest: a database that holds 3 days cannot claim 7 or 30.
func TestMessageHashScopeCoverage(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	insertMHSRows(t, db, now, []mhsRow{
		{"1500AABB", 1, 5, 72 * time.Hour},
		{"1500AABB", 1, 5, time.Hour},
	})
	resp, err := db.GetMessageHashScopeStats(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	if resp.OldestPacket == "" {
		t.Fatal("oldestPacket missing")
	}
	w24 := mhsWindow(t, resp, "24h")
	if !w24.Complete || w24.CoveredDays != 1 {
		t.Errorf("24h: complete=%v covered=%v, want complete, 1 day", w24.Complete, w24.CoveredDays)
	}
	for _, name := range []string{"7d", "30d"} {
		w := mhsWindow(t, resp, name)
		if w.Complete {
			t.Errorf("%s claims complete coverage with 3 days of data", name)
		}
		if math.Abs(w.CoveredDays-3) > 0.01 {
			t.Errorf("%s coveredDays = %v, want 3", name, w.CoveredDays)
		}
	}

	empty := setupTestDB(t)
	defer empty.Close()
	resp, err = empty.GetMessageHashScopeStats(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range resp.Windows {
		if w.Complete || w.CoveredDays != 0 || w.All.Total != 0 {
			t.Errorf("empty DB %s: %+v", w.Window, w)
		}
	}
}

// retention.channelDays keeps channel messages longer than direct ones. The
// windows then follow the direct messages: a pruned week is not "no messages".
func TestMessageHashScopeCoverageWithLongerChannelRetention(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	d := 24 * time.Hour
	var in []mhsRow
	for i := 0; i <= 32; i++ {
		in = append(in, mhsRow{"1500AABB", 1, 5, time.Duration(i)*d + time.Hour})
	}
	for i := 0; i < 7; i++ {
		in = append(in, mhsRow{"0900AABB", 1, 2, time.Duration(i)*d + time.Hour})
	}
	insertMHSRows(t, db, now, in)
	resp, err := db.GetMessageHashScopeStats(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	if w := mhsWindow(t, resp, "24h"); !w.Complete || w.ChannelCoveredDays != 1 {
		t.Errorf("24h: complete=%v channelCovered=%v, want complete, 1", w.Complete, w.ChannelCoveredDays)
	}
	for _, name := range []string{"7d", "30d"} {
		w := mhsWindow(t, resp, name)
		if want := 6 + 1.0/24; w.Complete || math.Abs(w.CoveredDays-want) > 0.01 {
			t.Errorf("%s: complete=%v covered=%v, want the direct messages' %.2f days", name, w.Complete, w.CoveredDays, want)
		}
		if w.ChannelCoveredDays != w.Days {
			t.Errorf("%s: channelCoveredDays=%v, want %v", name, w.ChannelCoveredDays, w.Days)
		}
	}
}

// An old row behind a long gap in the reception covers nothing: neither the
// windows nor the channel messages' own period.
func TestMessageHashScopeCoverageIgnoresRowsBehindALongGap(t *testing.T) {
	now := time.Now().UTC()
	d := 24 * time.Hour
	for name, old := range map[string]mhsRow{
		"old channel message": {"1500AABB", 1, 5, 60 * d},
		"old advert":          {"1100AABB", 1, 4, 60 * d},
		"just outside":        {"1100AABB", 1, 4, messageHashScopeLookback + time.Minute},
	} {
		t.Run(name, func(t *testing.T) {
			db := setupTestDB(t)
			defer db.Close()
			insertMHSRows(t, db, now, []mhsRow{old, {"1100AABB", 1, 4, 2 * d}, {"1500AABB", 1, 5, d}})
			resp, err := db.GetMessageHashScopeStats(context.Background(), now)
			if err != nil {
				t.Fatal(err)
			}
			w := mhsWindow(t, resp, "30d")
			if w.Complete || math.Abs(w.CoveredDays-2) > 0.01 || math.Abs(w.ChannelCoveredDays-2) > 0.01 {
				t.Errorf("30d: complete=%v covered=%v channel=%v, want 2 days for both", w.Complete, w.CoveredDays, w.ChannelCoveredDays)
			}
		})
	}
}

// A panic in the background build is a failed build, not a dead server.
func TestMessageHashScopeCachePanicIsAFailure(t *testing.T) {
	c := &messageHashScopeCache{ttl: time.Minute, wait: 5 * time.Second,
		build: func(context.Context) (*MessageHashScopeResponse, error) { panic("boom") }}
	if s := c.serve(); s.resp != nil || s.refreshing || !strings.Contains(s.lastErr, "boom") {
		t.Errorf("served %+v, want a failed build", s)
	}
}

// The query must be one bounded range read over the first_seen index (the
// ingestor creates idx_transmissions_first_seen), never a table scan or a
// read of every GRP_TXT ever stored through the payload_type index.
func TestMessageHashScopeQueryPlanUsesFirstSeenIndex(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	for _, ddl := range []string{
		`CREATE INDEX IF NOT EXISTS idx_transmissions_first_seen ON transmissions(first_seen)`,
		`CREATE INDEX IF NOT EXISTS idx_transmissions_payload_type ON transmissions(payload_type)`,
	} {
		if _, err := db.conn.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UTC()
	args := messageHashScopeArgs(now)
	rows, err := db.conn.Query("EXPLAIN QUERY PLAN "+messageHashScopeSQL, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	joined := strings.Join(plan, " | ")
	if !strings.Contains(joined, "idx_transmissions_first_seen (first_seen>?)") {
		t.Errorf("plan does not range-search idx_transmissions_first_seen: %s", joined)
	}
	if strings.Contains(joined, "SCAN transmissions") || strings.Contains(joined, "idx_transmissions_payload_type") {
		t.Errorf("plan scans the table or uses the payload_type index: %s", joined)
	}
}

// The counts must agree with the "Sent with: 1-byte" and "no scope" marks the
// Channels page shows for the same messages (senderPathHashSize, and
// renderNoScope on routeType == 1), from both message backends.
func TestMessageHashScopeAgreesWithChannelsPage(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES ('obs-mhs', 'Observer', 'AAR')`); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	insertMHSRows(t, db, now, []mhsRow{
		{"1500AABB", 1, 5, time.Hour},
		{"1503112233AABB", 1, 5, 2 * time.Hour},
		{"1541AABBCCDD", 1, 5, 3 * time.Hour},
		{"1580AABB", 1, 5, 4 * time.Hour},
		{"1411223344" + "00AABB", 0, 5, 5 * time.Hour},
		{"1411223344" + "42AABBCCDD", 0, 5, 6 * time.Hour},
		{"15C0AABB", 1, 5, 7 * time.Hour},
	})
	resp, err := db.GetMessageHashScopeStats(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	got := mhsWindow(t, resp, "24h").Channel

	tally := func(source string, messages []map[string]interface{}) {
		t.Helper()
		var c MessageHashScopeCounts
		for _, m := range messages {
			c.Total++
			oneByte := m["senderPathHashSize"] == 1
			noScope := false
			if rt, ok := m["routeType"].(int); ok {
				noScope = rt == 1
			} else if rt, ok := m["routeType"].(int64); ok {
				noScope = rt == 1
			}
			if m["senderPathHashSize"] == 0 {
				c.UnknownHashSize++
			}
			if oneByte {
				c.OneByte++
			}
			if noScope {
				c.NoScope++
			}
			if oneByte && noScope {
				c.Both++
			}
			switch m["senderPathHashSize"] {
			case 2:
				c.TwoByte++
				if noScope {
					c.TwoByteNoScope++
				}
			case 3:
				c.ThreeByte++
				if noScope {
					c.ThreeByteNoScope++
				}
			}
		}
		if c != got {
			t.Errorf("%s: Channels page marks %+v, analytics %+v", source, c, got)
		}
	}
	messages, _, err := db.GetChannelMessages("#mhs", 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	tally("db", messages)
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	messages, _ = store.GetChannelMessages("#mhs", 100, 0)
	tally("store", messages)
}

func testMHSResponse(total int) *MessageHashScopeResponse {
	return &MessageHashScopeResponse{Windows: []MessageHashScopeWindow{{Window: "24h", All: MessageHashScopeCounts{Total: total}}}}
}

// A fresh result is served without a rebuild; concurrent misses share one build.
func TestMessageHashScopeCacheSingleFlight(t *testing.T) {
	var builds atomic.Int32
	release := make(chan struct{})
	c := &messageHashScopeCache{
		ttl:  time.Minute,
		wait: 5 * time.Second,
		build: func(ctx context.Context) (*MessageHashScopeResponse, error) {
			builds.Add(1)
			<-release
			return testMHSResponse(7), nil
		},
	}
	var wg sync.WaitGroup
	results := make([]messageHashScopeServe, 8)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i] = c.serve()
		}(i)
	}
	time.Sleep(50 * time.Millisecond)
	close(release)
	wg.Wait()
	if n := builds.Load(); n != 1 {
		t.Fatalf("builds = %d, want 1", n)
	}
	for i, r := range results {
		if r.resp == nil || r.resp.Windows[0].All.Total != 7 {
			t.Fatalf("request %d got %+v", i, r)
		}
	}
	_ = c.serve()
	if n := builds.Load(); n != 1 {
		t.Fatalf("fresh result rebuilt: builds = %d", n)
	}
}

// A stale result is served at once with its age while one rebuild runs in the
// background; a failed rebuild keeps the last finished result.
func TestMessageHashScopeCacheServesStale(t *testing.T) {
	var builds atomic.Int32
	block := make(chan struct{})
	c := &messageHashScopeCache{ttl: time.Minute, wait: 5 * time.Second}
	c.build = func(ctx context.Context) (*MessageHashScopeResponse, error) {
		if builds.Add(1) == 1 {
			return testMHSResponse(1), nil
		}
		<-block
		return nil, errors.New("database is locked")
	}
	first := c.serve()
	if first.resp == nil || first.resp.Windows[0].All.Total != 1 {
		t.Fatalf("first serve: %+v", first)
	}
	// Age the result past its TTL.
	c.mu.Lock()
	c.at = time.Now().Add(-10 * time.Minute)
	c.mu.Unlock()

	start := time.Now()
	stale := c.serve()
	if time.Since(start) > time.Second {
		t.Fatalf("stale serve waited for the rebuild (%v)", time.Since(start))
	}
	if stale.resp == nil || stale.resp.Windows[0].All.Total != 1 || !stale.refreshing {
		t.Fatalf("stale serve: %+v", stale)
	}
	if stale.age < 9*time.Minute {
		t.Fatalf("stale age = %v, want about 10 min", stale.age)
	}
	_ = c.serve() // a second stale request must not start a second rebuild
	close(block)
	deadline := time.Now().Add(5 * time.Second)
	for {
		c.mu.Lock()
		failed := c.lastErr != ""
		c.mu.Unlock()
		if failed || time.Now().After(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if n := builds.Load(); n != 2 {
		t.Fatalf("builds = %d, want 2", n)
	}
	after := c.serve()
	if after.resp == nil || after.resp.Windows[0].All.Total != 1 || after.lastErr == "" {
		t.Fatalf("after failed rebuild: %+v", after)
	}
	// The failure backs off for one TTL: more stale requests start no build.
	_ = c.serve()
	time.Sleep(20 * time.Millisecond)
	if n := builds.Load(); n != 2 || after.refreshing {
		t.Fatalf("rebuilt during the back-off: builds = %d, refreshing = %v", n, after.refreshing)
	}
	// After it, the next request tries again.
	c.mu.Lock()
	c.failedAt = time.Now().Add(-2 * time.Minute)
	c.mu.Unlock()
	if r := c.serve(); !r.refreshing {
		t.Fatalf("no rebuild after the back-off: %+v", r)
	}
}

// A failed first build answers the error (503 in the handler) without
// starting another build until the back-off has passed.
func TestMessageHashScopeCacheFirstBuildFails(t *testing.T) {
	var builds atomic.Int32
	c := &messageHashScopeCache{ttl: time.Minute, wait: 5 * time.Second,
		build: func(ctx context.Context) (*MessageHashScopeResponse, error) {
			builds.Add(1)
			return nil, errors.New("disk I/O error")
		}}
	r := c.serve()
	if r.resp != nil || r.refreshing || r.lastErr != "disk I/O error" {
		t.Fatalf("first serve: %+v", r)
	}
	r = c.serve()
	if builds.Load() != 1 || r.lastErr == "" || r.refreshing {
		t.Fatalf("second serve rebuilt during the back-off: builds = %d, %+v", builds.Load(), r)
	}
}

// With no finished result yet, a slow build answers "building" after the wait
// budget instead of an error, and the build keeps running to completion.
func TestMessageHashScopeCacheSlowFirstBuild(t *testing.T) {
	release := make(chan struct{})
	c := &messageHashScopeCache{
		ttl:  time.Minute,
		wait: 50 * time.Millisecond,
		build: func(ctx context.Context) (*MessageHashScopeResponse, error) {
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			return testMHSResponse(3), nil
		},
	}
	r := c.serve()
	if r.resp != nil || !r.refreshing {
		t.Fatalf("slow first serve: %+v", r)
	}
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if r = c.serve(); r.resp != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if r.resp == nil || r.resp.Windows[0].All.Total != 3 {
		t.Fatalf("build did not finish in the background: %+v", r)
	}
}

func TestMessageHashScopeHandler(t *testing.T) {
	_, router := setupTestServer(t)
	req := httptest.NewRequest(http.MethodGet, "/api/analytics/message-hash-scope", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var body MessageHashScopeResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Building {
		t.Skip("first build still running on this machine")
	}
	if len(body.Windows) != 3 || body.Windows[0].Window != "24h" || body.Windows[2].Window != "30d" {
		t.Fatalf("windows: %+v", body.Windows)
	}
	if body.GeneratedAt == "" {
		t.Fatal("generatedAt missing")
	}
}

// The SQL reads only the header and path byte; for any stored frame
// (short, odd-length, upper case, not hex) the counts must equal
// SenderHashSize over the Channels page's substr(raw_hex, 1, 12).
func TestMessageHashScopeHeadMatchesSenderHashSize(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	rng := rand.New(rand.NewSource(1045))
	const hexDigits = "0123456789abcdefABCDEFxz"
	var rows []mhsRow
	var want MessageHashScopeCounts
	for i := 0; i < 3000; i++ {
		n := rng.Intn(16)
		b := make([]byte, n)
		for j := range b {
			b[j] = hexDigits[rng.Intn(len(hexDigits))]
			if rng.Intn(4) > 0 {
				b[j] = hexDigits[rng.Intn(16)]
			}
		}
		raw := string(b)
		rt := rng.Intn(2) // flood routes only: 0 or 1
		rows = append(rows, mhsRow{raw, rt, 5, time.Hour})
		head := raw
		if len(head) > 12 {
			head = head[:12]
		}
		want.Total++
		size := packetpath.SenderHashSize(head)
		if size == 0 {
			want.UnknownHashSize++
		}
		switch size {
		case 1:
			want.OneByte++
		case 2:
			want.TwoByte++
		case 3:
			want.ThreeByte++
		}
		if rt == 1 {
			want.NoScope++
			switch size {
			case 1:
				want.Both++
			case 2:
				want.TwoByteNoScope++
			case 3:
				want.ThreeByteNoScope++
			}
		}
	}
	insertMHSRows(t, db, now, rows)
	resp, err := db.GetMessageHashScopeStats(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	if got := mhsWindow(t, resp, "24h").Channel; got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestMessageHashScopeHandlerStates(t *testing.T) {
	call := func(c *messageHashScopeCache) *httptest.ResponseRecorder {
		s := &Server{messageHashScope: c}
		rec := httptest.NewRecorder()
		s.handleMessageHashScope(rec, httptest.NewRequest(http.MethodGet, "/api/analytics/message-hash-scope", nil))
		return rec
	}
	failing := &messageHashScopeCache{ttl: time.Minute, wait: time.Second,
		build: func(context.Context) (*MessageHashScopeResponse, error) { return nil, errors.New("boom") }}
	if rec := call(failing); rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "boom") {
		t.Fatalf("failed first build: %d %s", rec.Code, rec.Body.String())
	}

	stale := &messageHashScopeCache{ttl: time.Minute, wait: time.Second, resp: testMHSResponse(5),
		at: time.Now().Add(-3 * time.Minute), lastErr: "locked", failedAt: time.Now()}
	rec := call(stale)
	var body MessageHashScopeResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("stale: %d %s", rec.Code, rec.Body.String())
	}
	if body.AgeSeconds < 170 || body.LastError != "locked" || body.Windows[0].All.Total != 5 || body.Building {
		t.Fatalf("stale body: %+v", body)
	}

	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	slow := &messageHashScopeCache{ttl: time.Minute, wait: 10 * time.Millisecond,
		build: func(ctx context.Context) (*MessageHashScopeResponse, error) {
			<-release
			return nil, errors.New("released")
		}}
	rec = call(slow)
	body = MessageHashScopeResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != http.StatusOK || !body.Building || body.Windows == nil {
		t.Fatalf("building: %d %s", rec.Code, rec.Body.String())
	}
}

// #1522: every hash size, on every route kind, in every window, for both
// message kinds. The expected counts come from the table below, not from
// classifyMessageHashScope; 1-byte + 2-byte + 3-byte + unknown = total in
// every window and kind, and each "of these, no scope" count is inside its
// size's count and inside noScope.
func TestMessageHashScopeAllHashSizes(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	d := 24 * time.Hour

	// pathByte per hash size: hop count 2 so the width is not a zero-hop
	// special case; 0xC2 is the reserved 4-byte width (unknown).
	sizes := []struct {
		size     int // 0 = unknown
		pathByte string
	}{{1, "02"}, {2, "42"}, {3, "82"}, {0, "C2"}}
	routes := []struct {
		route interface{}
		hdr   byte // header route bits
	}{{0, 0}, {1, 1}, {2, 2}, {3, 3}, {nil, 1}}
	ages := []time.Duration{2 * time.Hour, 3 * d, 20 * d, 40 * d} // 24h, 7d, 30d, outside

	type key struct{ window, kind string }
	want := map[key]*MessageHashScopeCounts{}
	wantRouted := map[string]int{}
	var rows []mhsRow
	for ai, age := range ages {
		for _, pt := range []int{PayloadGRP_TXT, PayloadTXT_MSG} {
			for _, sz := range sizes {
				for _, r := range routes {
					// More copies of later combinations, so a count landing in
					// the wrong field cannot match by chance.
					copies := 1 + sz.size + ai
					header := fmt.Sprintf("%02X", byte(pt)<<2|r.hdr)
					raw := header
					if r.hdr == 0 || r.hdr == 3 {
						raw += "11223344"
					}
					raw += sz.pathByte + "AABBCCDDEEFF"
					for c := 0; c < copies; c++ {
						rows = append(rows, mhsRow{raw, r.route, pt, age})
					}
					for wi, wname := range []string{"24h", "7d", "30d"} {
						if ai > wi {
							continue
						}
						if r.route == 2 || r.route == 3 {
							wantRouted[wname] += copies
							continue
						}
						kind := "direct"
						if pt == PayloadGRP_TXT {
							kind = "channel"
						}
						for _, k := range []string{kind, "all"} {
							c := want[key{wname, k}]
							if c == nil {
								c = &MessageHashScopeCounts{}
								want[key{wname, k}] = c
							}
							c.Total += copies
							noScope := r.route == 1
							if noScope {
								c.NoScope += copies
							}
							if r.route == nil {
								c.UnknownScope += copies
							}
							switch sz.size {
							case 0:
								c.UnknownHashSize += copies
							case 1:
								c.OneByte += copies
								if noScope {
									c.Both += copies
								}
							case 2:
								c.TwoByte += copies
								if noScope {
									c.TwoByteNoScope += copies
								}
							case 3:
								c.ThreeByte += copies
								if noScope {
									c.ThreeByteNoScope += copies
								}
							}
						}
					}
				}
			}
		}
	}
	insertMHSRows(t, db, now, rows)
	resp, err := db.GetMessageHashScopeStats(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	for _, wname := range []string{"24h", "7d", "30d"} {
		w := mhsWindow(t, resp, wname)
		if w.DirectRouted != wantRouted[wname] {
			t.Errorf("%s directRouted = %d, want %d", wname, w.DirectRouted, wantRouted[wname])
		}
		for kind, got := range map[string]MessageHashScopeCounts{"channel": w.Channel, "direct": w.Direct, "all": w.All} {
			if exp := *want[key{wname, kind}]; got != exp {
				t.Errorf("%s %s = %+v, want %+v", wname, kind, got, exp)
			}
			if sum := got.OneByte + got.TwoByte + got.ThreeByte + got.UnknownHashSize; sum != got.Total {
				t.Errorf("%s %s: 1+2+3-byte+unknown = %d, total %d", wname, kind, sum, got.Total)
			}
			if got.Both > got.OneByte || got.TwoByteNoScope > got.TwoByte || got.ThreeByteNoScope > got.ThreeByte ||
				got.Both+got.TwoByteNoScope+got.ThreeByteNoScope > got.NoScope {
				t.Errorf("%s %s: an \"of these, no scope\" count is outside its size or noScope: %+v", wname, kind, got)
			}
			if got.TwoByte == 0 || got.ThreeByte == 0 || got.TwoByteNoScope == 0 || got.ThreeByteNoScope == 0 {
				t.Errorf("%s %s: the fixture must exercise every size: %+v", wname, kind, got)
			}
		}
	}
}

// #1522: the answer keeps every field it had, in the same order and with the
// same meaning; the new fields come after them. An older client reading the
// new answer, and the new page reading an older answer, both work.
func TestMessageHashScopeCountsJSONKeepsOldFields(t *testing.T) {
	c := MessageHashScopeCounts{Total: 10, OneByte: 4, NoScope: 6, Both: 3, UnknownHashSize: 1, UnknownScope: 2,
		TwoByte: 3, ThreeByte: 2, TwoByteNoScope: 2, ThreeByteNoScope: 1}
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	const old = `{"total":10,"oneByte":4,"noScope":6,"both":3,"unknownHashSize":1,"unknownScope":2,`
	const added = `"twoByte":3,"threeByte":2,"twoByteNoScope":2,"threeByteNoScope":1}`
	if string(b) != old+added {
		t.Fatalf("JSON = %s\nwant %s%s", b, old, added)
	}
	var back MessageHashScopeCounts
	if err := json.Unmarshal([]byte(old[:len(old)-1]+"}"), &back); err != nil {
		t.Fatal(err)
	}
	if back.Total != 10 || back.Both != 3 || back.TwoByte != 0 {
		t.Fatalf("older answer decoded as %+v", back)
	}
	// OpenAPI documents every field.
	props := messageHashScopeSchemas()["MessageHashScopeCounts"].Properties
	for _, k := range []string{"total", "oneByte", "noScope", "both", "unknownHashSize", "unknownScope",
		"twoByte", "threeByte", "twoByteNoScope", "threeByteNoScope"} {
		if props[k] == nil || props[k].Description == "" {
			t.Errorf("OpenAPI MessageHashScopeCounts lacks %q", k)
		}
	}
}
