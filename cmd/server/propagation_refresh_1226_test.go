package main

import (
	"bytes"
	"context"
	"log"
	"strings"
	"sync"
	"testing"
	"time"
)

func propAgeSnapshot1226(s *PacketStore, age time.Duration) {
	snap := *s.prop.inactive.Load()
	snap.readAt = time.Now().Add(-age)
	s.prop.inactive.Store(&snap)
}

const propFailRead1226 = "ALTER TABLE inactive_nodes RENAME COLUMN last_seen TO other_seen"
const propRestoreRead1226 = "ALTER TABLE inactive_nodes RENAME COLUMN other_seen TO last_seen"

// Observe the first failed history application without depending on the
// timing of a database read or racing the standard logger's writer.
type propHistoryLog1226 struct {
	mu      sync.Mutex
	buf     bytes.Buffer
	waiting chan struct{}
	once    sync.Once
}

func (l *propHistoryLog1226) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if strings.Contains(string(p), "[propagation] history: skipped") || strings.Contains(string(p), "[propagation] history: waiting") {
		l.once.Do(func() { close(l.waiting) })
	}
	return l.buf.Write(p)
}

func (l *propHistoryLog1226) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func propHistoryWaiting1226(t *testing.T, s *PacketStore) (stop func(), logs *propHistoryLog1226) {
	t.Helper()
	logs = &propHistoryLog1226{waiting: make(chan struct{})}
	previous := log.Writer()
	log.SetOutput(logs)
	t.Cleanup(func() { log.SetOutput(previous) })
	stop = s.StartPropagationHistory()
	t.Cleanup(stop)
	if err := s.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	select {
	case <-s.StartupLoadDone():
	default:
		t.Fatal("history outage blocked startup readiness")
	}
	select {
	case <-logs.waiting:
	case <-time.After(5 * time.Second):
		t.Fatal("did not see failed history application")
	}
	return stop, logs
}

func TestPropagationInactiveHistoryRecovers1226(t *testing.T) {
	now := propHistNow()
	db := propInactiveDB(t)
	s := propHistStore(db, 24, 30, now)
	s.prop.hist.chunk = 1
	var readChunks []int
	s.prop.hist.hook = func(_ context.Context, chunk int) { readChunks = append(readChunks, chunk) }
	for i := 1; i <= 2; i++ {
		propHistTx(t, db, i, i, RouteFlood, now.Add(-time.Duration(3-i)*72*time.Hour), `["A1B2","C3D4"]`)
	}
	mustExecDB(t, db, propFailRead1226)
	_, logs := propHistoryWaiting1226(t, s)
	// This fresh observation belongs to live ingest, not the history walk.
	// It is skipped permanently during the outage. A retry of the history
	// chunk must not multiply that count or silently replay the live row.
	propHistTx(t, db, 3, 3, RouteFlood, now, `["A1B2","C3D4"]`)
	s.IngestNewFromDB(2, 100)
	// Keep the table broken through a second failed refresh to exercise the
	// retry loop and verify the deferred-batch log is emitted just once.
	deadline := time.Now().Add(5 * time.Second)
	for {
		s.prop.inactiveMu.Lock()
		backoff := s.prop.inactiveBackoff
		s.prop.inactiveMu.Unlock()
		if backoff >= 2*time.Second {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("history did not drive a second failed refresh")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Restore the actual table. No live poll is required to drive the retry.
	mustExecDB(t, db, propRestoreRead1226)
	propHistWait(t, s)
	if len(readChunks) != 2 || readChunks[0] != 0 || readChunks[1] != 1 {
		t.Fatalf("failed chunk must be retried without rereading: %v", readChunks)
	}
	if strings.Count(logs.String(), "history: waiting") != 1 || strings.Count(logs.String(), "history: recovered") != 1 ||
		strings.Count(logs.String(), "skipped") != 2 || !strings.Contains(logs.String(), "live: skipped 1 observation") || !strings.Contains(logs.String(), "gap recovered: skipped 1 observation over") {
		t.Fatalf("deferred history was miscounted as lost or logged repeatedly: %s", logs.String())
	}
	got := s.GetPropagation(720)
	if got.History.Loading || got.History.DaysLoaded != 30 || s.prop.hist.below != 1 {
		t.Fatalf("history didn't resume: %+v below=%d", got.History, s.prop.hist.below)
	}
	propHistTx(t, db, 4, 4, RouteFlood, now, `["A1B2","C3D4"]`)
	s.IngestNewFromDB(3, 100)
	got = s.GetPropagation(720)
	if e := propEdgeOf(got, got.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 3 {
		t.Fatalf("expected two recovered history packets plus one live, got %+v", got.TopEdges)
	}
}

func TestPropagationInactiveGapLogs1226(t *testing.T) {
	db := propInactiveDB(t)
	s := propHistStore(db, 24, 30, propHistNow())
	mustExecDB(t, db, propFailRead1226)
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(previous)
	s.prop.hist.obsMax = 1
	// Observation 1 belongs to the history walk. Only the live observation
	// counts as skipped, even when both arrive together in the same poll.
	added := []propObsRef{{obs: &StoreObs{ID: 1}}, {obs: &StoreObs{ID: 2}}}
	for i := 0; i < 60; i++ {
		s.propIngestObsLocked(nil, added)
	}
	if strings.Count(logs.String(), "skipped") != 1 || !strings.Contains(logs.String(), "skipped 1 observation") {
		t.Fatalf("expected one initial log of live-owned observations, got %s", logs.String())
	}
	// A usable resolver, not merely a successful archive query, ends the gap.
	mustExecDB(t, db, propRestoreRead1226)
	s.refreshPropInactive()
	nodes, pm := s.getCachedNodesAndPM()
	s.propIngestObsLocked(pm.propNodes(nodes), []propObsRef{{tx: &StoreTx{ID: 1}, obs: &StoreObs{ID: 1}}})
	if !strings.Contains(logs.String(), "60 observations") || !strings.Contains(logs.String(), "recovered") {
		t.Fatalf("missing cumulative recovery summary: %s", logs.String())
	}
}

func TestPropagationInactiveLegacyFailure1226(t *testing.T) {
	db := propInactiveDB(t)
	s := propHistStore(db, 24, 30, propHistNow())
	mustExecDB(t, db, "ALTER TABLE inactive_nodes RENAME TO saved")
	s.refreshPropInactive()
	if s.prop.inactive.Load() == nil || s.prop.inactiveTableSeen {
		t.Fatal("legacy fixture didn't create empty snapshot")
	}
	propAgeSnapshot1226(s, nodeCacheTTL)
	mustExecDB(t, db, "ALTER TABLE saved RENAME TO inactive_nodes")
	mustExecDB(t, db, propFailRead1226)
	s.refreshPropInactive()
	if s.prop.inactive.Load() != nil {
		t.Fatal("legacy empty snapshot must not be used after a different read error")
	}
}

func TestPropagationInactiveExpiredFailure1226(t *testing.T) {
	db := propInactiveDB(t)
	s := propHistStore(db, 24, 30, propHistNow())
	s.config.Retention.NodeDays = 1
	s.refreshPropInactive()
	if !s.prop.inactiveTableSeen || s.prop.inactive.Load() == nil {
		t.Fatal("fixture did not read an archive")
	}
	propAgeSnapshot1226(s, 24*time.Hour)
	mustExecDB(t, db, propFailRead1226)
	s.refreshPropInactive()
	if s.prop.inactive.Load() != nil {
		t.Fatal("expired snapshot must be cleared on actual refresh failure")
	}
}

func TestPropagationInactiveGapMinute1226(t *testing.T) {
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(previous)
	g := propObservationGap{}
	now := time.Now()
	g.skip("load", 2, now)
	for i := 1; i < 60; i++ {
		g.skip("live", 1, now.Add(time.Duration(i)*time.Second))
	}
	if strings.Count(logs.String(), "skipped") != 1 {
		t.Fatalf("early summary: %s", logs.String())
	}
	g.skip("live", 1, now.Add(time.Minute))
	g.skip("live", 1, now.Add(61*time.Second))
	g.skip("live", 1, now.Add(119*time.Second))
	if strings.Count(logs.String(), "skipped") != 2 || !strings.Contains(logs.String(), "gap ongoing: skipped 62 observations") {
		t.Fatalf("wrong minute summary: %s", logs.String())
	}
	g.recover(now.Add(119 * time.Second))
	g.recover(now.Add(119 * time.Second))
	if strings.Count(logs.String(), "skipped") != 3 || !strings.Contains(logs.String(), "gap recovered: skipped 64 observations") || g.skipped != 0 {
		t.Fatalf("wrong final summary: %s", logs.String())
	}
	g.skip("load", 1, now.Add(120*time.Second))
	if strings.Count(logs.String(), "skipped") != 4 {
		t.Fatalf("new gap not logged: %s", logs.String())
	}
}

func TestPropagationInactiveHistoryRetryDelay1226(t *testing.T) {
	ix := newPropagationIndex()
	now := time.Now()
	clock := func() time.Time { return now }
	for _, delta := range []time.Duration{-time.Second, 0, 15 * time.Second} {
		ix.inactiveRetryAt = now.Add(delta)
		want := delta
		if want <= 0 {
			want = time.Second
		}
		if got := ix.historyRetryDelay(clock); got != want {
			t.Fatalf("deadline delta %s yielded %s; want %s", delta, got, want)
		}
	}
	ix.inactiveRetryAt = time.Time{}
	if got := ix.historyRetryDelay(clock); got != time.Second {
		t.Fatalf("no deadline must not spin: %v", got)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := ix.waitHistoryRetry(ctx); err != context.Canceled {
		t.Fatalf("wait ignores cancellation: %v", err)
	}
}

func TestPropagationInactiveFailedRefresh1226(t *testing.T) {
	for _, mode := range []string{"query", "interruptedScan", "disappeared"} {
		t.Run(mode, func(t *testing.T) {
			db := propInactiveDB(t)
			now := time.Now().UTC().Truncate(time.Second)
			propSeedInactive1226(t, db, "bbcc", now)
			s := propHistStore(db, 48, 30, now)
			add := func(id int) {
				propHistTx(t, db, id, id, RouteFlood, now, `["A1B2","BBCC"]`)
				s.IngestNewFromDB(id-1, 100)
			}
			add(1)
			propAgeSnapshot1226(s, nodeCacheTTL)
			before := s.prop.inactive.Load()
			if mode == "query" {
				mustExecDB(t, db, propFailRead1226)
			} else {
				mustExecDB(t, db, "ALTER TABLE inactive_nodes RENAME TO saved")
				if mode == "interruptedScan" {
					mustExecDB(t, db, `CREATE VIEW inactive_nodes AS SELECT * FROM saved UNION ALL
                        SELECT 'bad',name,role,lat,lon,json_extract('malformed','$.time'),first_seen,foreign_advert FROM saved`)
				}
			}
			add(2)
			if s.prop.inactiveBackoff != time.Second {
				t.Fatal("missing backoff after first failure")
			}
			s.prop.inactiveRetryAt = time.Now().Add(nodeCacheTTL)
			if mode == "query" {
				mustExecDB(t, db, propRestoreRead1226)
			} else {
				if mode != "disappeared" {
					mustExecDB(t, db, "DROP VIEW inactive_nodes")
				}
				mustExecDB(t, db, "ALTER TABLE saved RENAME TO inactive_nodes")
			}
			add(3)
			if got := s.prop.inactive.Load(); got == nil || !got.readAt.Equal(before.readAt) {
				t.Error("lost the snapshot, renewed its age or retried during backoff")
			}
			resp := s.GetPropagation(24)
			if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "bbcc"); e == nil || e.Packets != 3 {
				t.Fatalf("warm failure lost packets: %+v", resp.TopEdges)
			}
		})
	}
}

// One key moves each way while the archive read is failing. A stale
// active cache must not resurrect the former relay. A refreshed one must
// not forget the newly archived collision. A known good link still counts.
func TestPropagationInactiveFailedMoves1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	s := propHistStore(db, 48, 30, now)
	key := propKey("c3d4ff")
	mustExecDB(t, db, "INSERT INTO nodes (public_key,name,role) VALUES ('"+key+"','Other','companion')")
	propSeedInactive1226(t, db, "bbcc", now)
	propSeedInactive1226(t, db, "aabb", now)
	s.getCachedNodesAndPM()
	s.refreshPropInactive()
	propAgeSnapshot1226(s, nodeCacheTTL)
	mustExecDB(t, db, "INSERT INTO inactive_nodes (public_key,name,role) SELECT public_key,name,role FROM nodes WHERE public_key='"+key+"'")
	mustExecDB(t, db, "DELETE FROM nodes WHERE public_key='"+key+"'")
	mustExecDB(t, db, "INSERT INTO nodes (public_key,role) VALUES ('"+strings.ToUpper(propKey("bbcc"))+"','companion')")
	mustExecDB(t, db, propFailRead1226)
	for i := 0; i < 2; i++ {
		if i == 1 {
			s.InvalidateNodeCache()
		}
		id := 3*i + 1
		propHistTx(t, db, id, id, RouteFlood, now, `["A1B2","BBCC"]`)
		propHistTx(t, db, id+1, id+1, RouteFlood, now, `["A1B2","C3D4"]`)
		propHistTx(t, db, id+2, id+2, RouteFlood, now, `["A1B2","AABB"]`)
		s.IngestNewFromDB(id-1, 100)
		resp := s.GetPropagation(24)
		if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "aabb"); e == nil || e.Packets != i+1 || len(resp.TopEdges) != 1 || resp.WithheldEdges != 0 {
			t.Errorf("round %d: want only the valid retained relay, got %+v withheld=%d", i, resp.TopEdges, resp.WithheldEdges)
		}
	}
}

func TestPropagationInactiveFailedHistory1226(t *testing.T) {
	for _, state := range []string{"warm", "cold", "expired", "empty"} {
		t.Run(state, func(t *testing.T) {
			now := propHistNow()
			db := propInactiveDB(t)
			s := propHistStore(db, 24, 30, now)
			s.config.Retention.NodeDays = 1
			s.prop.hist.chunk = 1
			for i := 1; i <= 2; i++ {
				propHistTx(t, db, i, i, RouteFlood, now.Add(-time.Duration(3-i)*72*time.Hour), `["A1B2","C3D4"]`)
			}
			switch state {
			case "warm", "expired":
				s.refreshPropInactive()
				age := 24 * time.Hour
				if state == "warm" {
					age -= time.Minute
				}
				propAgeSnapshot1226(s, age)
				mustExecDB(t, db, propFailRead1226)
			case "cold":
				mustExecDB(t, db, propFailRead1226)
			case "empty":
				mustExecDB(t, db, "DELETE FROM nodes")
			}
			if state == "cold" || state == "expired" {
				stop, _ := propHistoryWaiting1226(t, s)
				resp := s.GetPropagation(720)
				s.prop.mu.RLock()
				below := s.prop.hist.below
				s.prop.mu.RUnlock()
				if !resp.History.Loading || resp.History.DaysLoaded != 0 || below != 3 || resp.LongestLink != nil {
					t.Fatalf("unprocessed waiting chunk counted: history=%+v below=%d", resp.History, below)
				}
				// The walk is still waiting on the broken table. Shutdown must
				// terminate it rather than block until a retry succeeds.
				stopped := make(chan struct{})
				go func() { stop(); close(stopped) }()
				select {
				case <-stopped:
				case <-time.After(5 * time.Second):
					t.Fatal("history stop blocked on a failed retry")
				}
				select {
				case <-s.prop.hist.done:
				default:
					t.Fatal("stop returned before the cancelled walk ended")
				}
				// Preserve #1258's provisional-on-shutdown status. A
				// cancelled walk is not complete and made no progress.
				if got := s.GetPropagation(720).History; !got.Loading || got.DaysLoaded != 0 || s.prop.hist.below != 3 {
					t.Fatalf("cancelled walk has wrong provisional status: %+v below=%d", got, s.prop.hist.below)
				}
				return
			}
			propHistStart(t, s)
			resp := s.GetPropagation(720)
			if resp.History.DaysLoaded != 30 {
				t.Fatalf("complete roster: %+v", resp.History)
			}
			if state == "warm" {
				if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 2 {
					t.Fatalf("history lost packets on a failed refresh: %+v", resp.TopEdges)
				}
			}
		})
	}
}

func TestPropagationInactiveSkipped1226(t *testing.T) {
	db := propInactiveDB(t)
	now := propHistNow()
	s := propHistStore(db, 24, 30, now)
	mustExecDB(t, db, propFailRead1226)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","C3D4"]`, `["A1B2","F0F0"]`)
	var buf bytes.Buffer
	defer log.SetOutput(log.Writer())
	log.SetOutput(&buf)
	s.IngestNewFromDB(0, 100)
	if !strings.Contains(buf.String(), "skipped 2 observations") {
		t.Errorf("missing skipped live count in %s", buf.String())
	}
	buf.Reset()
	s.prop.hist.obsMax = 1
	s.prop.gap = propObservationGap{} // exercise the first skipped load line separately
	s.propIngestTxsLocked(nil, s.packets)
	if !strings.Contains(buf.String(), "load: skipped 1 observation") {
		t.Errorf("wrong skipped count for load with one observation owned by history: %s", buf.String())
	}
}

// Advance the retry deadline explicitly. The tests never need to sleep.
func TestPropagationInactiveRetry1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	s := propHistStore(db, 48, 30, now)
	s.config.Retention.NodeDays = 2
	propSeedInactive1226(t, db, "bbcc", now)
	mustExecDB(t, db, propFailRead1226)
	for _, seconds := range []int{1, 2, 4, 8, 16, 30, 30} {
		s.prop.inactiveRetryAt = time.Time{}
		start := time.Now()
		s.refreshPropInactive()
		wait := time.Duration(seconds) * time.Second
		if s.prop.inactive.Load() != nil || s.prop.inactiveBackoff != wait || s.prop.inactiveRetryAt.Before(start.Add(wait)) {
			t.Fatalf("want no snapshot and %s backoff, got %v / %s", wait, s.prop.inactive.Load(), s.prop.inactiveBackoff)
		}
	}
	mustExecDB(t, db, propRestoreRead1226)
	s.refreshPropInactive()
	if s.prop.inactive.Load() != nil {
		t.Fatal("retried cold read before its deadline")
	}
	s.prop.inactiveRetryAt = time.Time{}
	s.refreshPropInactive()
	if s.prop.inactive.Load() == nil || !s.prop.inactiveRetryAt.IsZero() || s.prop.inactiveBackoff != 0 {
		t.Fatal("did not recover and reset retries")
	}

	propAgeSnapshot1226(s, 47*time.Hour)
	mustExecDB(t, db, propFailRead1226)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(0, 100)
	if s.prop.inactiveBackoff != time.Second || s.GetPropagation(24).LongestLink == nil {
		t.Fatal("missing fallback on next failure")
	}
	// Even an already-built resolver cannot be used after the cutoff.
	propAgeSnapshot1226(s, 48*time.Hour)
	s.prop.inactiveRetryAt = time.Now().Add(nodeCacheTTL)
	propHistTx(t, db, 2, 2, RouteFlood, now, `["A1B2","BBCC"]`)
	s.IngestNewFromDB(1, 100)
	resp := s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "bbcc"); e == nil || e.Packets != 1 {
		t.Fatalf("expired snapshot attributed new evidence: %+v", resp.TopEdges)
	}
}

func TestPropagationInactiveFailedMidHistory1226(t *testing.T) {
	db := propInactiveDB(t)
	now := propHistNow()
	s := propHistStore(db, 24, 30, now)
	s.prop.hist.chunk = 1
	propHistTx(t, db, 1, 1, RouteFlood, now.Add(-10*24*time.Hour), `["A1B2","C3D4"]`)
	propHistTx(t, db, 2, 2, RouteFlood, now.Add(-3*24*time.Hour), `["A1B2","C3D4"]`)
	s.refreshPropInactive()
	mustExecDB(t, db, propFailRead1226)
	s.prop.hist.hook = func(_ context.Context, chunk int) {
		if chunk == 1 {
			propAgeSnapshot1226(s, 7*24*time.Hour)
		}
	}
	_, logs := propHistoryWaiting1226(t, s)
	got := s.GetPropagation(720)
	s.prop.mu.RLock()
	below := s.prop.hist.below
	s.prop.mu.RUnlock()
	if !got.History.Loading || got.History.DaysLoaded != 3 || below != 2 {
		t.Fatalf("walk moved past the failed chunk: history %+v, below %d", got.History, below)
	}
	if e := propEdgeOf(got, got.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 1 {
		t.Fatalf("earlier work lost or duplicated: %+v", got.TopEdges)
	}
	mustExecDB(t, db, propRestoreRead1226)
	propHistWait(t, s)
	got = s.GetPropagation(720)
	if got.History.Loading || got.History.DaysLoaded != 30 || s.prop.hist.below != 1 {
		t.Fatalf("walk didn't resume: %+v below=%d", got.History, s.prop.hist.below)
	}
	if e := propEdgeOf(got, got.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 2 {
		t.Fatalf("resuming lost or duplicated earlier work: %+v", got.TopEdges)
	}
	if strings.Count(logs.String(), "history: waiting") != 1 || strings.Count(logs.String(), "history: recovered") != 1 {
		t.Fatalf("unexpected deferral logs: %s", logs.String())
	}
}
