package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1303 M1, review round 1 of PR #1331: behaviour tests for the response
// fields M2 and M5 build on (the reviewer's mutants R01-R09), the fixes of
// findings 4-6 and nit 8, and the per-node result cache (finding 2).

var (
	mmPacketsOnly = mmKey(11) // transmissions, no nodes row
	mmSnrDays     = mmKey(12) // one observer, a different SNR each day
)

// mmObsRow is the rowid of observer id (the observations' observer_idx).
func mmObsRow(t testing.TB, db *DB, id string) int64 {
	t.Helper()
	var row int64
	if err := db.conn.QueryRow(`SELECT rowid FROM observers WHERE id = ?`, id).Scan(&row); err != nil {
		t.Fatal(err)
	}
	return row
}

// mmAdvert inserts an ADVERT of pk at at, heard directly (flood, 0 hops) by
// observer row obs with snr; returns the transmission id.
func mmAdvert(t testing.TB, db *DB, pk string, at time.Time, obs int64, snr float64, withFrom bool) int64 {
	t.Helper()
	decoded := fmt.Sprintf(`{"pubKey":%q,"name":"X","type":"ADVERT","timestamp":%d}`, pk, at.Unix())
	var from interface{}
	if withFrom {
		from = pk
	}
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, from_pubkey) VALUES ('11', ?, ?, 1, 4, ?, ?)`,
		fmt.Sprintf("%s%d", pk[:10], at.UnixNano()), at.Format(time.RFC3339), decoded, from)
	if err != nil {
		t.Fatal(err)
	}
	id, _ := res.LastInsertId()
	if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, ?, -90, '[]', ?)`, id, obs, snr, at.Unix()); err != nil {
		t.Fatal(err)
	}
	return id
}

func mmEntry(t *testing.T, resp MyMeshSummaryResponse, pk string) MyMeshNodeSummary {
	t.Helper()
	for _, e := range resp.Nodes {
		if e.Key == pk {
			return e
		}
	}
	t.Fatalf("%s not in the response", pk)
	return MyMeshNodeSummary{}
}

// R04: heard.top[].lastHeard is the newest direct reception, not the oldest.
func TestMyMeshSummaryHeardTopLastHeardIsNewest(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	var newest string
	if err := srv.db.conn.QueryRow(`SELECT MAX(first_seen) FROM transmissions WHERE from_pubkey = ?`, mmCompanion).Scan(&newest); err != nil {
		t.Fatal(err)
	}
	resp, _ := mmSummary(t, router, mmCompanion)
	top := resp.Nodes[0].Heard.Top
	if len(top) != 3 {
		t.Fatalf("top = %+v", top)
	}
	for _, o := range top {
		// Every observer heard all four adverts (1 h to 3 days old).
		if o.LastHeard == nil || *o.LastHeard != newest {
			t.Errorf("%s lastHeard = %v, want the newest reception %s", o.ID, o.LastHeard, newest)
		}
	}
}

// R08: a direct SNR is booked on the day of its transmission.
func TestMyMeshSummaryDailySnrOnItsDay(t *testing.T) {
	srv, router := setupMyMeshServerWith(t, func(db *DB, now time.Time) {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES (?, 'SNR days', 'companion', ?, '2026-01-01T00:00:00Z', 3)`, mmSnrDays, now.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
		obs := mmObsRow(t, db, "MMOBS1")
		// days7 day i covers [now-7d+i*24h, +24h): 1 h ago is day 6,
		// 30 h ago day 5, 75 h ago day 3 (none on a day boundary).
		mmAdvert(t, db, mmSnrDays, now.Add(-time.Hour), obs, 8, true)
		mmAdvert(t, db, mmSnrDays, now.Add(-30*time.Hour), obs, 2, true)
		mmAdvert(t, db, mmSnrDays, now.Add(-75*time.Hour), obs, -4, true)
	})
	_ = srv
	resp, _ := mmSummary(t, router, mmSnrDays)
	days := resp.Nodes[0].Days7.Days
	want := map[int]float64{6: 8, 5: 2, 3: -4}
	for i, d := range days {
		w, ok := want[i]
		switch {
		case ok && (d.SnrMean == nil || *d.SnrMean != w || d.SnrN != 1 || d.Count != 1):
			t.Errorf("day %d: snrMean %v n=%d count=%d, want %v n=1 count=1", i, d.SnrMean, d.SnrN, d.Count, w)
		case !ok && (d.SnrMean != nil || d.SnrN != 0 || d.Count != 0):
			t.Errorf("day %d: snrMean %v n=%d count=%d, want an empty day", i, d.SnrMean, d.SnrN, d.Count)
		}
	}
}

// R07: a node seen only in packets (no nodes row) is found, with health's
// "Unknown" stub, not answered as unknown.
func TestMyMeshSummaryPacketsOnlyNode(t *testing.T) {
	srv, router := setupMyMeshServerWith(t, func(db *DB, now time.Time) {
		mmAdvert(t, db, mmPacketsOnly, now.Add(-time.Hour), mmObsRow(t, db, "MMOBS1"), 5, true)
	})
	srv.store.mu.RLock()
	indexed := len(srv.store.byNode[mmPacketsOnly])
	srv.store.mu.RUnlock()
	if indexed == 0 {
		t.Fatal("fixture: the packets-only node is not in byNode")
	}
	resp, raw := mmSummary(t, router, mmPacketsOnly)
	e := resp.Nodes[0]
	if !e.Found || e.Name == nil || *e.Name != "Unknown" || e.Role == nil || *e.Role != "unknown" {
		t.Fatalf("packets-only node: %s", raw[0])
	}
	h := mmHealthOf(t, router, mmPacketsOnly)
	if mmJSON(*e.Stats) != mmJSON(h.Stats) || e.Heard.DirectCount != len(h.DirectObservers) {
		t.Errorf("packets-only node differs from health:\n %s\n %s", mmJSON(e.Stats), mmJSON(h.Stats))
	}
}

// R05, R09 and finding 6: the battery is the newest observer_metrics sample
// inside /battery's 7-day window, whatever the id's case, judged by the
// critical threshold too; an older sample or the sticky observers.battery_mv
// alone is no battery.
func TestMyMeshSummaryBatteryNewestSampleInWindow(t *testing.T) {
	var newAt string
	srv, router := setupMyMeshServerWith(t, func(db *DB, now time.Time) {
		exec := func(q string, args ...interface{}) {
			if _, err := db.conn.Exec(q, args...); err != nil {
				t.Fatal(err)
			}
		}
		newAt = now.Add(-30 * time.Minute).Format(time.RFC3339)
		// The repeater (mmSeed: 3100 mV an hour ago, upper-case id) also
		// reports under its lower-case id: an older 3500 and a newer 2900.
		exec(`INSERT INTO observer_metrics (observer_id, timestamp, battery_mv) VALUES (?, ?, 3500)`, mmRepeater, now.Add(-3*time.Hour).Format(time.RFC3339))
		exec(`INSERT INTO observer_metrics (observer_id, timestamp, battery_mv) VALUES (?, ?, 2900)`, mmRepeater, newAt)
		// The room's only sample is 8 days old; the companion has only the
		// sticky observers column.
		exec(`INSERT INTO observer_metrics (observer_id, timestamp, battery_mv) VALUES (?, ?, 3000)`, strings.ToUpper(mmRoom), now.Add(-8*24*time.Hour).Format(time.RFC3339))
		exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count, battery_mv) VALUES (?, 'Comp', 'CPH', ?, '2026-01-01T00:00:00Z', 1, 2500)`, strings.ToUpper(mmCompanion), now.Format(time.RFC3339))
	})
	_ = srv
	resp, raw := mmSummary(t, router, mmRepeater, mmRoom, mmCompanion)
	rep := resp.Nodes[0]
	if rep.Battery == nil || rep.Battery.Mv != 2900 || rep.Battery.Status != "critical" || rep.Battery.At != newAt {
		t.Errorf("repeater battery = %+v, want the newest sample 2900 mV critical at %s", rep.Battery, newAt)
	}
	if resp.Nodes[1].Battery != nil {
		t.Errorf("room battery from an 8-day-old sample: %+v (/battery says unknown)", resp.Nodes[1].Battery)
	}
	if resp.Nodes[2].Battery != nil {
		t.Errorf("companion battery from the sticky observers column: %+v", resp.Nodes[2].Battery)
	}
	if !strings.Contains(string(raw[0]), `"at":"`+newAt+`"`) {
		t.Errorf("battery.at missing from the JSON: %s", raw[0])
	}
}

// Nit 7: /battery and the summary judge a voltage by the one batteryStatus.
func TestBatteryStatusThresholds(t *testing.T) {
	cfg := &Config{BatteryThresholds: &BatteryThresholdsConfig{LowMv: 3400, CriticalMv: 3100}}
	for mv, want := range map[int]string{3099: "critical", 3100: "low", 3399: "low", 3400: "ok"} {
		if got := batteryStatus(cfg, mv); got != want {
			t.Errorf("batteryStatus(%d) = %s, want %s", mv, got, want)
		}
	}
}

// R03: clockSkew is the node's entry of the fleet snapshot (any id case).
func TestMyMeshSummaryClockSkewFromSnapshot(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	rc := newAnalyticsRecomputer("nodes-clock-skew", time.Hour, func() interface{} {
		return []*NodeClockSkew{{Pubkey: strings.ToUpper(mmRepeater), Severity: SkewWarning, RecentMedianSkewSec: 900, SampleCount: 7}}
	})
	rc.runOnce()
	srv.store.analyticsRecomputerMu.Lock()
	srv.store.recompNodesClockSkew = rc
	srv.store.analyticsRecomputerMu.Unlock()
	resp, _ := mmSummary(t, router, mmRepeater, mmCompanion)
	got := resp.Nodes[0].ClockSkew
	if got == nil || got.Severity != SkewWarning || got.SkewSec != 900 || got.SampleCount != 7 {
		t.Errorf("repeater clockSkew = %+v, want warning 900 s from 7 samples", got)
	}
	if resp.Nodes[1].ClockSkew != nil {
		t.Errorf("companion has no snapshot entry, got %+v", resp.Nodes[1].ClockSkew)
	}
}

// R01, R02: station presence flags as /station shows them: a photo only
// once one is approved, and a node moved away from its proven position is
// stale with every flag false.
func TestMyMeshSummaryStationFlags(t *testing.T) {
	env := photosEnv(t, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.approvedStation(t, photoClaim, pk)
	ctx := context.Background()
	station := func() *MyMeshStation {
		t.Helper()
		resp, err := env.srv.myMeshSummary(ctx, []string{pk}, time.Now().UTC())
		if err != nil || !resp.Nodes[0].Found {
			t.Fatalf("summary: %v %+v", err, resp.Nodes)
		}
		return resp.Nodes[0].Station
	}
	st := station()
	if st == nil || st.Stale || st.Photo || !st.Power || !st.PublicContact {
		t.Fatalf("approved station without a photo: %+v", st)
	}
	env.storePhoto(t, photoIDOther, photoClaim, pk, antennaclaim.PhotoApproved)
	if st = station(); st == nil || !st.Photo {
		t.Fatalf("after an approved photo: %+v", st)
	}
	env.move(t, pk, est789Lat+0.01, est789Lon) // ~1.1 km, over the stale distance
	if st = station(); st == nil || *st != (MyMeshStation{Stale: true}) {
		t.Fatalf("moved node: %+v, want only stale", st)
	}
}

// R06: the lean intervals cache drops an entry once the node has a newer
// transmission (after the debounce), and keeps it inside the debounce.
func TestNodeAdvertIntervalCacheNewerTransmission(t *testing.T) {
	var c nodeAdvertRouteCache
	t0 := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	c.putIntervals("pk", nodeAdvertIntervalEntry{latestID: 5, at: t0}, t0)
	if _, ok := c.getIntervals("pk", 5, t0.Add(time.Minute)); !ok {
		t.Fatal("same newest id: miss")
	}
	if _, ok := c.getIntervals("pk", 6, t0.Add(nodeAdvertRouteDebounce/2)); !ok {
		t.Fatal("newer id inside the debounce: miss")
	}
	if _, ok := c.getIntervals("pk", 6, t0.Add(nodeAdvertRouteDebounce)); ok {
		t.Fatal("newer id after the debounce: still served")
	}
	if c.leanLen() != 0 {
		t.Fatal("the stale entry was not dropped")
	}
}

// Info 10: a row-cache hit refills a lean entry that is missing, keeping
// the scan's time.
func TestNodeAdvertRowHitRefillsLean(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	resp, _ := mmSummary(t, router, mmRepeater)
	if resp.Nodes[0].AdvertIntervals == nil {
		t.Fatal("fixture: no intervals")
	}
	srv.advertRoutes.mu.Lock()
	at := srv.advertRoutes.lean[mmRepeater].at
	srv.advertRoutes.lean = nil
	srv.advertRoutes.mu.Unlock()
	_, scans := narCountRouteWork(srv)
	resp, _ = mmSummary(t, router, mmRepeater)
	if scans.Load() != 0 || resp.Nodes[0].AdvertIntervals == nil {
		t.Fatalf("row hit: scans %d, intervals %v", scans.Load(), resp.Nodes[0].AdvertIntervals != nil)
	}
	srv.advertRoutes.mu.Lock()
	e, ok := srv.advertRoutes.lean[mmRepeater]
	srv.advertRoutes.mu.Unlock()
	if !ok || !e.at.Equal(at) {
		t.Fatalf("lean entry after the row hit: %v at %v, want the scan's %v", ok, e.at, at)
	}
}

// Nit 8: a failed advert scan answers pending, not "no intervals".
func TestMyMeshSummaryScanErrorIsPending(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	_, scans := narCountRouteWork(srv)
	srv.advertRoutes.onScan = func() {
		scans.Add(1)
		// The bulk newest-id read has run; the scan's own read fails.
		if _, err := srv.db.conn.Exec(`ALTER TABLE transmissions RENAME TO transmissions_gone`); err != nil {
			t.Error(err)
		}
	}
	resp, _ := mmSummary(t, router, mmRepeater)
	e := resp.Nodes[0]
	if scans.Load() != 1 || !e.Found || !e.Pending || e.AdvertIntervals != nil {
		t.Fatalf("failed scan: scans %d, found %v, pending %v, intervals %v", scans.Load(), e.Found, e.Pending, e.AdvertIntervals != nil)
	}
}

// Finding 5: a body over maxMyNodesBodyBytes is 413, like too many keys.
func TestMyMeshSummaryOversizedBodyIs413(t *testing.T) {
	_, router := setupMyMeshServer(t)
	keys := make([]string, 5000)
	for i := range keys {
		keys[i] = mmKey(i)
	}
	body := mmKeysBody(keys...)
	if len(body) <= maxMyNodesBodyBytes {
		t.Fatalf("fixture: body %d bytes is under the limit", len(body))
	}
	if w := mmPost(t, router, body, true); w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body: %d %s, want 413", w.Code, w.Body.String())
	}
}

// Finding 4: days7's newest day is activity24h's window, so their
// completeness and coverage agree, also where health reports no coverage
// (unlimited retention, a hot window under 24 h) though history is proven.
func TestMyMeshSummaryNewestDayMatchesActivity(t *testing.T) {
	now := time.Date(2026, 12, 15, 13, 17, 0, 0, time.UTC)
	pk := mmKey(9)
	tx := &StoreTx{ID: 1, FirstSeen: now.Add(-time.Hour).Format(time.RFC3339)}
	s := &PacketStore{loaded: true, retentionHours: 0, hotStartupHours: 6, byNode: map[string][]*StoreTx{pk: {tx}}, byPathHop: map[string][]*StoreTx{},
		retainedHistoryFrom: now.Add(-48 * time.Hour), packets: []*StoreTx{tx}}
	s.backgroundLoadDone.Store(true)
	c := s.myMeshSummaryPass([]string{pk}, now, nil, nil)[0]
	days := c.days7.result(nil)
	if c.activity.Complete || c.activity.CoverageStart != nil {
		t.Fatalf("fixture: activity24h complete=%v coverage=%v, want none", c.activity.Complete, c.activity.CoverageStart)
	}
	if days.Days[6].Complete != c.activity.Complete || days.CoverageStart != nil {
		t.Errorf("days7[6].complete=%v coverageStart=%v, activity24h complete=%v coverageStart=nil", days.Days[6].Complete, days.CoverageStart, c.activity.Complete)
	}
	// With coverage both say complete.
	s.hotStartupHours = 0
	c = s.myMeshSummaryPass([]string{pk}, now, nil, nil)[0]
	if days = c.days7.result(nil); !c.activity.Complete || !days.Days[6].Complete || *days.CoverageStart != *c.activity.CoverageStart {
		t.Errorf("covered: activity complete=%v, days7[6] complete=%v", c.activity.Complete, days.Days[6].Complete)
	}
}

// ── the per-node result cache (finding 2) ─────────────────────────────────

func mmSummaryJSON(t *testing.T, srv *Server, keys []string, now time.Time) string {
	t.Helper()
	resp, err := srv.myMeshSummary(context.Background(), keys, now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// A hit answers byte for byte what an uncached pass answers at the same
// instant, also hours later: the windows are rebuilt, never cached.
// mmPacketsOnly has one transmission 6 d 22 h before the first instant, in
// days7's oldest day: the timeline must keep it (8-day reach; mutant M3,
// 156 h, drops it).
func TestMyMeshCoreCacheHitEqualsUncached(t *testing.T) {
	var edgeAt time.Time
	srv, _ := setupMyMeshServerWith(t, func(db *DB, now time.Time) {
		obs := mmObsRow(t, db, "MMOBS2")
		mmAdvert(t, db, mmSnrDays, now.Add(-5*time.Hour), obs, 3, true)
		midnight := now.UTC().Truncate(24 * time.Hour)
		edgeAt = midnight.Add(-time.Hour) // the edge row is 6 d 22 h old here
		mmAdvert(t, db, mmPacketsOnly, midnight.Add(-7*24*time.Hour+time.Hour), mmObsRow(t, db, "MMOBS1"), 5, true)
	})
	keys := []string{mmRepeater, mmCompanion, mmRoom, mmSnrDays, mmPacketsOnly, mmUnknown}
	now := time.Now().UTC()
	cache := &srv.store.myMeshCores
	// edgeAt first: an entry serves later instants, never earlier ones.
	for i, at := range []time.Time{edgeAt, now, now.Add(time.Minute), now.Add(90 * time.Minute), now.Add(26 * time.Hour), now.Add(5 * 24 * time.Hour)} {
		_, _, hits0, _ := cache.stats()
		warm := mmSummaryJSON(t, srv, keys, at)
		_, _, hits1, _ := cache.stats()
		cache.reset()
		cold := mmSummaryJSON(t, srv, keys, at)
		if warm != cold {
			t.Fatalf("%s: cached and uncached differ:\n warm %s\n cold %s", at, warm, cold)
		}
		if i > 0 && hits1-hits0 < 5 {
			t.Fatalf("%s: %d hits, the cache was not used", at, hits1-hits0)
		}
	}
	cache.reset()
	if d := mmEntryJSON(t, srv, mmPacketsOnly, edgeAt).Days7.Days[0]; d.Count != 1 {
		t.Fatalf("days7.days[0] (%s..%s) count = %d, want 1: the 6 d 22 h old transmission", d.Start, d.End, d.Count)
	}
	// The windows do move: the 1-hour-old advert leaves activity24h a day on.
	a := mmEntryJSON(t, srv, mmCompanion, now)
	b := mmEntryJSON(t, srv, mmCompanion, now.Add(24*time.Hour))
	if a.Activity24h.WindowEnd == b.Activity24h.WindowEnd || mmActivitySum(a) == mmActivitySum(b) {
		t.Fatalf("activity24h did not move with the clock: %d vs %d", mmActivitySum(a), mmActivitySum(b))
	}
}

func mmEntryJSON(t *testing.T, srv *Server, pk string, now time.Time) MyMeshNodeSummary {
	t.Helper()
	var resp MyMeshSummaryResponse
	if err := json.Unmarshal([]byte(mmSummaryJSON(t, srv, []string{pk}, now)), &resp); err != nil {
		t.Fatal(err)
	}
	return resp.Nodes[0]
}

func mmActivitySum(e MyMeshNodeSummary) int {
	n := 0
	for _, b := range e.Activity24h.Buckets {
		n += b.Count
	}
	return n
}

// mmIngest pulls what the test wrote to the DB into the store, as the
// server's poller does.
func mmIngest(srv *Server) {
	srv.store.mu.RLock()
	tx, obs := srv.store.maxTxID, srv.store.maxObsID
	srv.store.mu.RUnlock()
	srv.store.IngestNewFromDB(tx, 1000)
	srv.store.IngestNewObservations(obs, 1000)
}

// mmParity checks the summary of pk against /health after a change.
func mmParity(t *testing.T, router http.Handler, pk string) MyMeshNodeSummary {
	t.Helper()
	resp, _ := mmSummary(t, router, pk)
	e := resp.Nodes[0]
	h := mmHealthOf(t, router, pk)
	if mmJSON(*e.Stats) != mmJSON(h.Stats) {
		t.Errorf("%s stats after the change:\n summary %s\n health  %s", pk, mmJSON(e.Stats), mmJSON(h.Stats))
	}
	if e.Heard.DirectCount != len(h.DirectObservers) || e.Heard.RelayCount != len(h.RelayObservers) {
		t.Errorf("%s heard %d/%d, health %d/%d", pk, e.Heard.DirectCount, e.Heard.RelayCount, len(h.DirectObservers), len(h.RelayObservers))
	}
	for b := range h.Activity24h.Buckets {
		if e.Activity24h.Buckets[b].Count != h.Activity24h.Buckets[b].Count {
			t.Errorf("%s bucket %d: %d vs %d", pk, b, e.Activity24h.Buckets[b].Count, h.Activity24h.Buckets[b].Count)
		}
	}
	return e
}

// Invalidation is per node and follows every input of the walk: a new own
// transmission, a new observation of an old one, and relay evidence in
// another node's packet (the reason the plan's key was unsound). The other
// nodes stay cached.
func TestMyMeshCoreCacheInvalidation(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	keys := []string{mmRepeater, mmCompanion, mmRoom}
	mmSummary(t, router, keys...) // fill
	cache := &srv.store.myMeshCores
	now := time.Now().UTC()
	db := srv.db

	// 1. A new advert of the companion.
	mmAdvert(t, db, mmCompanion, now.Add(-time.Minute), mmObsRow(t, db, "MMOBS1"), 9, true)
	mmIngest(srv)
	_, _, h0, m0 := cache.stats()
	mmSummary(t, router, keys...)
	_, _, h1, m1 := cache.stats()
	if m1-m0 != 1 || h1-h0 != 2 {
		t.Errorf("new advert: %d misses, %d hits; want 1 and 2 (only the companion rebuilt)", m1-m0, h1-h0)
	}
	if e := mmParity(t, router, mmCompanion); e.Stats.TotalTransmissions != 5 {
		t.Errorf("companion transmissions = %d, want 5", e.Stats.TotalTransmissions)
	}

	// 2. A new observer of an old room advert: Heard By grows.
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count) VALUES ('MMOBS4', 'Watch Four', 'CPH', ?, '2026-01-01T00:00:00Z', 1)`, now.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	var roomTx int64
	if err := db.conn.QueryRow(`SELECT MIN(id) FROM transmissions WHERE from_pubkey = ?`, mmRoom).Scan(&roomTx); err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, 1, -95, '[]', ?)`, roomTx, mmObsRow(t, db, "MMOBS4"), now.Unix()); err != nil {
		t.Fatal(err)
	}
	mmIngest(srv)
	if e := mmParity(t, router, mmRoom); e.Heard.DirectCount != 4 {
		t.Errorf("room direct observers = %d, want 4 after the new observation", e.Heard.DirectCount)
	}

	// 3. Relay evidence: a channel message relayed by the repeater (its
	// unique 2-byte prefix in the path) a minute ago moves lastHeard,
	// though the repeater's own transmissions did not change.
	before := mmParity(t, router, mmRepeater).Stats.LastHeard
	at := now.Add(-30 * time.Second)
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES ('15', 'relaytest0000001', ?, 1, 5, '{"type":"CHAN","channel":"#t","text":"x"}')`, at.Format(time.RFC3339))
	if err != nil {
		t.Fatal(err)
	}
	relayTx, _ := res.LastInsertId()
	if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, 2, -90, ?, ?)`, relayTx, mmObsRow(t, db, "MMOBS2"), `["`+mmRepeater[:4]+`"]`, at.Unix()); err != nil {
		t.Fatal(err)
	}
	mmIngest(srv)
	after := mmParity(t, router, mmRepeater).Stats.LastHeard
	if after == nil || (before != nil && *after == *before) || *after != at.Format(time.RFC3339) {
		t.Errorf("repeater lastHeard %v -> %v, want the relayed packet's %s", before, after, at.Format(time.RFC3339))
	}

	// 4. An in-place rewrite (the content-hash merge) bumps txRewriteGen.
	mmSummary(t, router, keys...)
	srv.store.mu.Lock()
	srv.store.txRewriteGen++
	srv.store.mu.Unlock()
	_, _, h0, m0 = cache.stats()
	mmSummary(t, router, keys...)
	if _, _, h1, m1 = cache.stats(); m1-m0 != 3 || h1 != h0 {
		t.Errorf("after a rewrite: %d misses, %d hits; want 3 and 0", m1-m0, h1-h0)
	}
}

// The relay badge is the request's: a cached entry never keeps an old one.
func TestMyMeshCoreCacheCanRelayPerRequest(t *testing.T) {
	srv, _ := setupMyMeshServer(t)
	_, pm := srv.store.getCachedNodesAndPM()
	yes, no := true, false
	now := time.Now().UTC()
	first := srv.store.myMeshSummaryPass([]string{mmCompanion}, now, pm, func(string) *bool { return &yes })[0]
	second := srv.store.myMeshSummaryPass([]string{mmCompanion}, now, pm, func(string) *bool { return &no })[0]
	if _, _, hits, _ := srv.store.myMeshCores.stats(); hits == 0 {
		t.Fatal("second pass did not hit the cache")
	}
	for i := range second.direct {
		if first.direct[i].CanRelay == nil || !*first.direct[i].CanRelay || second.direct[i].CanRelay == nil || *second.direct[i].CanRelay {
			t.Fatalf("canRelay row %d: first %v second %v", i, first.direct[i].CanRelay, second.direct[i].CanRelay)
		}
	}
}

// The bound: at most myMeshCoreCacheMax entries and myMeshCoreCacheRecords
// records, least recently used out first.
func TestMyMeshCoreCacheBound(t *testing.T) {
	var c myMeshCoreCache
	entry := func(i, records int) *myMeshCoreEntry {
		return &myMeshCoreEntry{key: fmt.Sprintf("k%d", i), txs: make([]myMeshTxTime, records)}
	}
	for i := 0; i < myMeshCoreCacheMax; i++ {
		c.put(entry(i, 1))
	}
	if c.get("k0", myMeshFingerprint{}) == nil { // k0 is now the most recent
		t.Fatal("k0 missing")
	}
	c.put(entry(myMeshCoreCacheMax, 1))
	n, records, _, _ := c.stats()
	if n != myMeshCoreCacheMax || records != myMeshCoreCacheMax {
		t.Fatalf("entries %d records %d, want %d", n, records, myMeshCoreCacheMax)
	}
	if c.get("k1", myMeshFingerprint{}) != nil || c.get("k0", myMeshFingerprint{}) == nil {
		t.Fatal("LRU: k1 (least recent) must go, k0 (just read) must stay")
	}
	// Records: a big entry pushes out the least recent until under budget.
	c.put(entry(-1, myMeshCoreCacheRecords-10))
	if n, records, _, _ = c.stats(); records > myMeshCoreCacheRecords || n != 11 {
		t.Fatalf("after a big entry: %d entries, %d records", n, records)
	}
	// An entry over the whole budget is not cached.
	c.put(entry(-2, myMeshCoreCacheRecords+1))
	if c.get("k-2", myMeshFingerprint{}) != nil {
		t.Fatal("an entry over the record budget was cached")
	}
	// A changed fingerprint is a miss and drops the entry.
	c.put(&myMeshCoreEntry{key: "fp", fp: myMeshFingerprint{own: 1}})
	if c.get("fp", myMeshFingerprint{own: 2}) != nil || c.get("fp", myMeshFingerprint{own: 1}) != nil {
		t.Fatal("a stale fingerprint was served or kept")
	}
}

// The fingerprint folds each input on its own (C01/C04): the node's own
// transmissions also for a listener, whose relay candidates are never read,
// and a relay candidate that only sits under the node's unique raw prefix
// in byPathHop. A packet under another key changes nothing (surgical).
func TestMyMeshFingerprintInputs(t *testing.T) {
	k := mmKey(21)
	tx := func(id int) *StoreTx { return &StoreTx{ID: id, FirstSeen: "2026-12-15T12:00:00Z"} }
	s := &PacketStore{byNode: map[string][]*StoreTx{k: {tx(1)}}, byPathHop: map[string][]*StoreTx{k[:4]: {tx(2)}, "ffff": {tx(3)}}}
	unique := &prefixMap{m: map[string][]nodeInfo{k[:4]: {{PublicKey: k}}}}
	listener := &prefixMap{m: unique.m, nonRelay: map[string]struct{}{k: {}}}
	for _, pm := range []*prefixMap{unique, listener} {
		before := s.myMeshFingerprintLocked(k, pm, nil)
		s.byNode[k] = append(s.byNode[k], tx(10))
		if s.myMeshFingerprintLocked(k, pm, nil) == before {
			t.Errorf("listener=%v: a new own transmission kept the fingerprint", pm == listener)
		}
	}
	before := s.myMeshFingerprintLocked(k, unique, nil)
	s.byPathHop[k[:4]] = append(s.byPathHop[k[:4]], tx(11))
	if s.myMeshFingerprintLocked(k, unique, nil) == before {
		t.Error("a new relay candidate under the unique prefix kept the fingerprint")
	}
	before = s.myMeshFingerprintLocked(k, unique, nil)
	s.byPathHop["ffff"] = append(s.byPathHop["ffff"], tx(12))
	if s.myMeshFingerprintLocked(k, unique, nil) != before {
		t.Error("another key's packet changed the fingerprint")
	}
	if s.myMeshFingerprintLocked(k, listener, nil) == s.myMeshFingerprintLocked(k, unique, nil) {
		t.Error("a new prefix map kept the fingerprint")
	}
	if s.myMeshFingerprintLocked(k, unique, map[string]LastKnownAdvert{k: {LastAdvert: "x"}}) == s.myMeshFingerprintLocked(k, unique, nil) {
		t.Error("a new last-known advert kept the fingerprint")
	}
}
