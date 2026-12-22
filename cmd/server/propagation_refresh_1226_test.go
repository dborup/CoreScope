package main

import (
	"bytes"
	"context"
	"log"
	"strings"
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
			propHistStart(t, s)
			resp := s.GetPropagation(720)
			if state == "cold" || state == "expired" {
				if resp.History.Loading || resp.History.DaysLoaded != 0 || s.prop.hist.below != 3 || resp.LongestLink != nil {
					t.Fatalf("unprocessed chunk counted: history=%+v below=%d", resp.History, s.prop.hist.below)
				}
				return
			}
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
	s.propIngestTxsLocked(nil, s.packets)
	if !strings.Contains(buf.String(), "load: skipped 1 observation") {
		t.Errorf("wrong skipped count for load with one observation owned by history: %s", buf.String())
	}
	buf.Reset()
	txs, obs, below, err := s.propWalkHistory(context.Background(), now.Add(-24*time.Hour).Unix(), 2, 1, 1)
	if err == nil || txs != 0 || obs != 0 || below != 2 || !strings.Contains(buf.String(), "skipped 2 observations") {
		t.Errorf("history txs=%d obs=%d below=%d err=%v logs=%s", txs, obs, below, err, buf.String())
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
	propHistStart(t, s)
	got := s.GetPropagation(720)
	if got.History.Loading || got.History.DaysLoaded != 3 || s.prop.hist.below != 2 {
		t.Fatalf("walk moved past the failed chunk: history %+v, below %d", got.History, s.prop.hist.below)
	}
	if e := propEdgeOf(got, got.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 1 {
		t.Fatalf("earlier work lost or duplicated: %+v", got.TopEdges)
	}
}
