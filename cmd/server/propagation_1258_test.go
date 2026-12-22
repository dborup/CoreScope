package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1258: the propagation index looks back 30 days, also right after a
// restart. A walk over the DB (the history walk) seeds it through addTx,
// independent of the packet store's retention.

// propHistStore is a store on db with the given in-memory retention and
// retention.packetDays, its propagation clock at now.
func propHistStore(db *DB, retentionHours float64, packetDays int, now time.Time) *PacketStore {
	s := NewPacketStore(db, &PacketStoreConfig{RetentionHours: retentionHours})
	s.config = &Config{Retention: &RetentionConfig{PacketDays: packetDays}}
	s.propClock = func() time.Time { return now }
	return s
}

// propHistStart starts the history walk and the store's startup load, as
// main does, and waits for the walk to end.
func propHistStart(t *testing.T, s *PacketStore) {
	t.Helper()
	stop := s.StartPropagationHistory()
	t.Cleanup(stop)
	if err := s.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	propHistWait(t, s)
}

func propHistWait(t *testing.T, s *PacketStore) {
	t.Helper()
	select {
	case <-s.prop.hist.done:
	case <-time.After(20 * time.Second):
		t.Fatal("the history walk did not end")
	}
}

// propHistTx inserts transmission id at at with one observation per path
// (observer rowid 1, observation ids obsID, obsID+1, ...).
func propHistTx(t *testing.T, db *DB, id, obsID int, route int, at time.Time, paths ...string) {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (?, '1100', ?, ?, ?, 5, '{}')`,
		id, fmt.Sprintf("h1258%06d", id), at.UTC().Format("2006-01-02T15:04:05.000Z"), route); err != nil {
		t.Fatal(err)
	}
	for i, p := range paths {
		propHistObs(t, db, obsID+i, id, 1, p, float64(i-3), at)
	}
}

func propHistObs(t *testing.T, db *DB, id, txID, observer int, path string, snr float64, at time.Time) {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, path_json, snr, timestamp) VALUES (?, ?, ?, ?, ?, ?)`,
		id, txID, observer, path, snr, at.Unix()); err != nil {
		t.Fatal(err)
	}
}

// propHistNow is an hour plus 30 minutes, so that no offset below lands on
// an hour boundary.
func propHistNow() time.Time {
	return time.Now().UTC().Truncate(time.Hour).Add(30 * time.Minute)
}

// propHistJSON is resp as JSON without the walk's own status, which only
// a store with a walk has.
func propHistJSON(t *testing.T, resp PropagationResponse) string {
	t.Helper()
	resp.History = PropagationHistory{}
	b, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// propHistDiff is where got and want first differ, with some context.
func propHistDiff(got, want string) string {
	i := 0
	for i < len(got) && i < len(want) && got[i] == want[i] {
		i++
	}
	lo := max(i-300, 0)
	return fmt.Sprintf("at byte %d:\n got …%s…\nwant …%s…", i, got[lo:min(i+300, len(got))], want[lo:min(i+300, len(want))])
}

// Red on master: a DB with 30 days of edges and a store that keeps 48
// hours. After startup, hours=720 shows the edge of day 29, and an edge
// seen on 7 of the last 14 days, all of them before the store's 48 hours,
// is persistent. Without the walk (master) neither is there.
func TestPropagationHistory_RestartSeesThirtyDays_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	old := now.Add(-29 * 24 * time.Hour)
	propHistTx(t, db, 1, 1, RouteFlood, old, `["E5F6","A1B2","F0F0"]`) // a1b2-f0f0, 334 km
	obsID := 10
	for d := 3; d <= 9; d++ { // a1b2-c3d4 on 7 UTC days of the last 14
		propHistTx(t, db, 10+d, obsID, RouteFlood, now.Add(-time.Duration(d)*24*time.Hour), `["A1B2","C3D4"]`)
		obsID++
	}
	for d := 3; d <= 8; d++ { // a1b2 -> observer (233 km) on 6 days
		propHistTx(t, db, 20+d, obsID, RouteFlood, now.Add(-time.Duration(d)*24*time.Hour-2*time.Hour), `["E5F6","A1B2"]`)
		obsID++
	}

	master := propHistStore(db, 48, 30, now)
	if err := master.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	if resp := master.GetPropagation(720); len(resp.TopEdges)+len(resp.PersistentEdges) != 0 {
		t.Fatalf("without the walk the store's 48 hours hold no edge: %+v", resp.TopEdges)
	}

	s := propHistStore(db, 48, 30, now)
	propHistStart(t, s)
	resp := s.GetPropagation(720)
	if resp.Hours != 720 || len(resp.Buckets) != 720 || resp.Rules.MaxHours != 720 {
		t.Fatalf("window: hours %d, buckets %d, maxHours %d", resp.Hours, len(resp.Buckets), resp.Rules.MaxHours)
	}
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 1 {
		t.Fatalf("the edge of day 29 is not listed: %+v", resp.TopEdges)
	}
	oldHour := int32(old.Unix() / 3600)
	if b := resp.Buckets[oldHour-(int32(now.Unix()/3600)-719)]; b.Edges != 1 || b.UniquePackets != 1 {
		t.Fatalf("the hour of day 29: %+v", b)
	}
	if e := propEdgeOf(resp, resp.PersistentEdges, "a1b2", "c3d4"); e == nil || e.DaysSeen != 7 || e.Packets != 7 {
		t.Fatalf("seen on 7 of the last 14 days, not persistent after a restart: %+v", resp.PersistentEdges)
	}
	if e := propEdgeOf(resp, resp.TopEdges, "0a0b", "a1b2"); e == nil || e.Persistent || e.DaysSeen != 6 || e.SnrSamples != 6 {
		t.Fatalf("seen on 6 days, persistent or missing: %+v", resp.TopEdges)
	}
	if resp.History != (PropagationHistory{Loading: false, DaysLoaded: 30, Days: 30}) {
		t.Fatalf("history: %+v", resp.History)
	}
	if resp.IndexFrom == nil || *resp.IndexFrom != propHourString(oldHour) {
		t.Fatalf("indexFrom %v, want %s", resp.IndexFrom, propHourString(oldHour))
	}
}

// propHistTraffic writes 30 days of varied traffic: two observers, several
// observations per transmission (duplicates of one observer and path too,
// which every load drops; with the same SNR, as bulk and live loads keep a
// different one of them), short neighbours, direct packets, edges heard on
// many days, transmissions out of first_seen order and an hour with many
// packets. recent are the transmissions of the last 40 hours.
func propHistTraffic(t *testing.T, db *DB, now time.Time) (nextTx, nextObs int, recent []int) {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (2, ?, 'Obs2', 'TST')`, strings.ToUpper(propKey("c3d4"))); err != nil {
		t.Fatal(err)
	}
	paths := []string{
		`["A1B2","C3D4"]`, `["E5F6","A1B2","C3D4"]`, `["E5F6","A1B2","F0F0"]`, `["E5F6","A1B2"]`,
		`["C3D4","A1B2"]`, `["F0F0","A1B2","E5F6"]`, `["A1B2"]`, `["C3D4","0A0B"]`,
	}
	tx, obs := 1, 1
	for d := 29; d >= 0; d-- {
		for k := 0; k < 3+d%4; k++ {
			at := now.Add(-time.Duration(d)*24*time.Hour - time.Duration(1+(k*5+d)%20)*time.Hour - time.Duration(k)*time.Minute)
			if d == 5 && k == 1 {
				at = now.Add(-20 * 24 * time.Hour) // inserted late, first seen earlier
			}
			route := RouteFlood
			if (tx+d)%7 == 0 {
				route = RouteDirect
			} else if tx%5 == 0 {
				route = RouteTransportFlood
			}
			propHistTx(t, db, tx, obs, route, at)
			if now.Sub(at) < 40*time.Hour {
				recent = append(recent, tx)
			}
			for j := 0; j < 1+(tx+k)%4; j++ {
				p := paths[(tx*3+j*5+d)%len(paths)]
				snr := float64((tx+j)%20 - 10)
				propHistObs(t, db, obs, tx, 1+(tx+j)%2, p, snr, at.Add(time.Duration(j)*time.Second))
				obs++
				if j == 1 { // the same observer and path again
					propHistObs(t, db, obs, tx, 1+(tx+j)%2, p, snr, at.Add(time.Duration(j)*time.Second))
					obs++
				}
			}
			tx++
		}
	}
	busy := now.Add(-6*24*time.Hour - 4*time.Hour)
	for k := 0; k < 12; k++ {
		propHistTx(t, db, tx, obs, RouteFlood, busy.Add(time.Duration(k)*time.Minute), `["E5F6","A1B2","F0F0"]`, `["A1B2","C3D4"]`)
		tx++
		obs += 2
	}
	return tx, obs, recent
}

// The walk gives the index the store's ingest would have given it for the
// same data: a bulk Load of everything, and live ingest (IngestNewFromDB)
// of everything, answer the same as a store that keeps 48 hours and walks
// the rest in chunks of 1 and 7 transmissions.
func TestPropagationHistory_EqualsStoreIngest_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	live := propHistStore(db, 0, 30, now)
	if err := live.LoadChunked(1000); err != nil { // empty: everything comes live
		t.Fatal(err)
	}
	nTx, _, _ := propHistTraffic(t, db, now)
	live.IngestNewFromDB(0, nTx+10)

	bulk := propHistStore(db, 0, 30, now)
	if err := bulk.Load(); err != nil {
		t.Fatal(err)
	}
	want := propHistJSON(t, bulk.GetPropagation(720))
	if got := propHistJSON(t, live.GetPropagation(720)); got != want {
		t.Fatalf("live ingest and bulk load differ: %s", propHistDiff(got, want))
	}
	var probe PropagationResponse
	_ = json.Unmarshal([]byte(want), &probe)
	// Which edges are persistent depends on where the UTC days fall.
	if len(probe.TopEdges) == 0 || len(probe.PersistentEdges) == 0 || len(probe.TopEdges)+len(probe.PersistentEdges) < 3 {
		t.Fatalf("the traffic should have top and persistent edges: top %d persistent %d", len(probe.TopEdges), len(probe.PersistentEdges))
	}
	for _, chunk := range []int{1, 7} {
		s := propHistStore(db, 48, 30, now)
		s.prop.hist.chunk = chunk
		propHistStart(t, s)
		if got := propHistJSON(t, s.GetPropagation(720)); got != want {
			t.Fatalf("chunk %d: the walk differs from the store's ingest: %s", chunk, propHistDiff(got, want))
		}
		from, to := int32(now.Unix()/3600)-200, int32(now.Unix()/3600)-100
		if got, w := propHistJSON(t, s.GetPropagationRange(from, to)), propHistJSON(t, bulk.GetPropagationRange(from, to)); got != w {
			t.Fatalf("chunk %d: range differs: %s", chunk, propHistDiff(got, w))
		}
	}
}

// propHistLive is live traffic for the double-count test: new
// observations (ids above every walked one) of transmissions the walk
// also reads, a duplicate of a walked observation, an edge the
// transmission did not have and a new transmission.
func propHistLive(t *testing.T, db *DB, now time.Time, obs int) {
	t.Helper()
	at := now.Add(-3 * time.Hour)
	propHistObs(t, db, obs, 1, 2, `["E5F6","A1B2","C3D4"]`, 4, at)   // tx 1: a1b2-c3d4 again, other observer
	propHistObs(t, db, obs+1, 1, 1, `["E5F6","A1B2","F0F0"]`, 2, at) // tx 1: a new long edge
	propHistObs(t, db, obs+2, 2, 1, `["E5F6","A1B2","F0F0"]`, 5, at) // tx 2: the same path and observer again
	propHistObs(t, db, obs+3, 3, 2, `["E5F6","A1B2"]`, 7, at)        // tx 3: a1b2 -> observer c3d4
	propHistTx(t, db, 100, obs+4, RouteFlood, now.Add(-time.Hour), `["A1B2","C3D4"]`)
}

// propHistLater is live traffic after the walk: tx 1's new edge (counted
// by live ingest above) heard again by the other observer, and tx 4's
// edge (walked) heard again.
func propHistLater(t *testing.T, db *DB, now time.Time, obs int) {
	t.Helper()
	at := now.Add(-3 * time.Hour)
	propHistObs(t, db, obs, 1, 2, `["E5F6","A1B2","F0F0"]`, 3, at)
	propHistObs(t, db, obs+1, 4, 2, `["A1B2","C3D4"]`, 3, at)
}

// Live ingest that overlaps the walk counts nothing twice: for every point
// at which it can run (before the walk, between reading a chunk and
// applying it, after the walk) the answer equals a bulk load of the final
// data.
func TestPropagationHistory_NoDoubleCountWithLiveIngest_1258(t *testing.T) {
	now := propHistNow()
	setup := func() *DB {
		db := propSeedDB(t)
		if _, err := db.conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (2, ?, 'Obs2', 'TST')`, strings.ToUpper(propKey("c3d4"))); err != nil {
			t.Fatal(err)
		}
		at := now.Add(-3 * time.Hour) // in the store's 48 hours: live ingest reaches it
		propHistTx(t, db, 1, 1, RouteFlood, at, `["A1B2","C3D4"]`)
		propHistTx(t, db, 2, 2, RouteFlood, at, `["E5F6","A1B2","F0F0"]`)
		propHistTx(t, db, 3, 3, RouteFlood, at.Add(time.Minute), `["C3D4","A1B2"]`)
		propHistTx(t, db, 4, 4, RouteFlood, now.Add(-10*24*time.Hour), `["A1B2","C3D4"]`)
		return db
	}
	ref := setup()
	propHistLive(t, ref, now, 10)
	propHistLater(t, ref, now, 20)
	bulk := propHistStore(ref, 0, 30, now)
	if err := bulk.Load(); err != nil {
		t.Fatal(err)
	}
	ref0 := bulk.GetPropagation(720)
	want := propHistJSON(t, ref0)
	if e := propEdgeOf(ref0, ref0.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 4 {
		t.Fatalf("reference: a1b2-c3d4 should count tx 1, 3, 4 and 100: %+v", ref0.TopEdges)
	}
	if e := propEdgeOf(ref0, ref0.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 2 {
		t.Fatalf("reference: a1b2-f0f0 should count tx 1 and 2: %+v", ref0.TopEdges)
	}

	for at := 0; at <= 4; at++ { // the walk has 4 chunks of 1 transmission
		db := setup()
		s := propHistStore(db, 48, 30, now)
		s.prop.hist.chunk = 1
		ran := false
		ingest := func() {
			ran = true
			propHistLive(t, db, now, 10)
			s.IngestNewFromDB(4, 100)
			s.IngestNewObservations(4, 100)
		}
		s.prop.hist.hook = func(_ context.Context, chunk int) {
			if chunk == at {
				ingest()
			}
		}
		propHistStart(t, s)
		if !ran {
			ingest()
		}
		propHistLater(t, db, now, 20)
		s.IngestNewObservations(14, 100)
		if got := propHistJSON(t, s.GetPropagation(720)); got != want {
			t.Fatalf("live ingest at chunk %d: counted differently: %s", at, propHistDiff(got, want))
		}
	}
}

// A live poll never classifies an observation the walk owns (an id up to
// obsMax), whatever brings it.
func TestPropagationHistory_LivePollSkipsWalkedObservations_1258(t *testing.T) {
	s, _ := propTestStore(propBaseNodes(), nil)
	tx := propTx(7, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["A1B2","C3D4"]`), propObs("y", `["C3D4","A1B2"]`))
	tx.Observations[0].ID, tx.Observations[1].ID = 5, 6
	s.prop.hist.obsMax = 5
	refs := []propObsRef{{tx, tx.Observations[0]}, {tx, tx.Observations[1]}}
	if got := propObsAfter(refs, 5); len(got) != 1 || got[0].obs.ID != 6 || len(refs) != 2 {
		t.Fatalf("propObsAfter: %+v", got)
	}
	if got := propObsAfter(refs[1:], 5); &got[0] != &refs[1] {
		t.Fatal("propObsAfter copied a slice with nothing to drop")
	}
	s.propIngestObsLocked(s.prop.r.nodes, refs[:1])
	if len(s.prop.edges) != 0 {
		t.Fatal("the walk's observation was classified by a live poll")
	}
	s.propIngestObsLocked(s.prop.r.nodes, refs)
	if e := propEdgeOf(s.GetPropagation(24), s.GetPropagation(24).TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 1 {
		t.Fatalf("the live observation: %+v", s.GetPropagation(24).TopEdges)
	}
}

// The same with live ingest running concurrently with the walk (-race):
// new transmissions and new observations of the store's transmissions.
// (Live ingest drops an observation of a transmission the store does not
// hold, older than its retention, as before #1258.)
func TestPropagationHistory_ConcurrentLiveIngest_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	nTx, nObs, recent := propHistTraffic(t, db, now)
	if len(recent) < 4 {
		t.Fatalf("recent: %v", recent)
	}
	s := propHistStore(db, 48, 30, now)
	s.prop.hist.chunk = 3
	stop := s.StartPropagationHistory()
	defer stop()
	if err := s.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			at := now.Add(-time.Duration(1+i%40) * time.Hour)
			propHistTx(t, db, nTx+i, nObs+3*i, RouteFlood, at, `["E5F6","A1B2","F0F0"]`)
			old := recent[i%len(recent)]
			propHistObs(t, db, nObs+3*i+1, old, 2, `["E5F6","A1B2","C3D4"]`, 1, at)
			propHistObs(t, db, nObs+3*i+2, old, 1, `["C3D4","A1B2"]`, 2, at)
			s.IngestNewFromDB(nTx+i-1, 100)
			s.IngestNewObservations(nObs+3*i, 100)
		}
	}()
	wg.Wait()
	propHistWait(t, s)
	bulk := propHistStore(db, 0, 30, now)
	if err := bulk.Load(); err != nil {
		t.Fatal(err)
	}
	if got, want := propHistJSON(t, s.GetPropagation(720)), propHistJSON(t, bulk.GetPropagation(720)); got != want {
		t.Fatalf("walk with concurrent live ingest differs from a bulk load: %s", propHistDiff(got, want))
	}
}

// The walk never takes s.mu: it runs to the end while s.mu is held.
func TestPropagationHistory_WalkDoesNotTakeStoreLock_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	propHistTraffic(t, db, now)
	s := propHistStore(db, 48, 30, now)
	s.prop.hist.chunk = 5
	s.prop.hist.hook = func(_ context.Context, chunk int) {
		if chunk == 0 {
			s.mu.Lock() // released once the walk is done
		}
	}
	propHistStart(t, s)
	s.mu.Unlock()
	if s.GetPropagation(720).History.Loading {
		t.Fatal("still loading")
	}
}

// propHistDays writes one transmission on each of 25, 20, 15, 10, 5 and 0
// days back (an hour before now): the walk's status moves with each.
func propHistDays(t *testing.T, db *DB, now time.Time) {
	for d := 0; d < 6; d++ {
		at := now.Add(-time.Duration(25-5*d) * 24 * time.Hour)
		if d == 5 {
			at = now.Add(-time.Hour)
		}
		propHistTx(t, db, 1+d, 1+d, RouteFlood, at, `["A1B2","C3D4"]`)
	}
}

// Shutdown during the walk is clean: stop cancels it between chunks (and
// a query in flight), waits for it and returns; the chunk being read when
// it came is not classified, and the status stays loading. stop before the
// store's load is done returns as well.
func TestPropagationHistory_StopDuringWalk_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	propHistDays(t, db, now)
	s := propHistStore(db, 48, 30, now)
	s.prop.hist.chunk = 1
	var applied []int // the walk's goroutine only, read after it ended
	reached := make(chan struct{})
	s.prop.hist.hook = func(ctx context.Context, chunk int) {
		applied = append(applied, chunk)
		if chunk == 3 {
			close(reached)
			<-ctx.Done() // shutdown arrives while chunk 3 is read
		}
	}
	stop := s.StartPropagationHistory()
	if err := s.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	select {
	case <-reached:
	case <-time.After(10 * time.Second):
		t.Fatal("the walk did not reach chunk 3")
	}
	returned := make(chan struct{})
	go func() { stop(); stop(); close(returned) }()
	select {
	case <-returned:
	case <-time.After(10 * time.Second):
		t.Fatal("stop did not return")
	}
	select {
	case <-s.prop.hist.done:
	default:
		t.Fatal("stop returned before the walk ended")
	}
	if len(applied) != 4 {
		t.Fatalf("chunks after the cancel: %v", applied)
	}
	// Newest first: chunks 0..2 (1 hour, 5 and 10 days back) were
	// classified, chunk 3 (15 days back) was not.
	if h := s.GetPropagation(720).History; !h.Loading || h.DaysLoaded != 10 {
		t.Fatalf("a cancelled walk: %+v, want loading with 10 days", h)
	}
	if e := propEdgeOf(s.GetPropagation(720), s.GetPropagation(720).TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 3 {
		t.Fatalf("the chunk read when stop came was classified: %+v", s.GetPropagation(720).TopEdges)
	}

	idle := propHistStore(db, 48, 30, now)
	stop = idle.StartPropagationHistory() // the store's load never runs
	returned = make(chan struct{})
	go func() { stop(); close(returned) }()
	select {
	case <-returned:
	case <-time.After(10 * time.Second):
		t.Fatal("stop before the load did not return")
	}
}

// While the walk runs, history.loading is true and daysLoaded counts the
// whole days walked, never going back; at the end it is days.
func TestPropagationHistory_StatusWhileLoading_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	propHistDays(t, db, now)
	propHistTx(t, db, 7, 7, RouteFlood, now.Add(-10*time.Minute), `["A1B2","C3D4"]`)
	s := propHistStore(db, 48, 30, now)
	s.prop.hist.chunk = 1
	var seen []PropagationHistory
	s.prop.hist.hook = func(_ context.Context, chunk int) {
		seen = append(seen, s.GetPropagation(24).History)
	}
	propHistStart(t, s)
	// Newest first, from the window's end (the end of now's hour, 30
	// minutes on): 10 minutes and 1 hour back are no whole day yet, day 5
	// back is 5 whole days, and so on; 30 only once the walk is done.
	want := []int{0, 0, 0, 5, 10, 15, 20}
	if len(seen) != len(want) {
		t.Fatalf("status per chunk: %+v", seen)
	}
	for i, h := range seen {
		if !h.Loading || h.Days != 30 || h.DaysLoaded != want[i] {
			t.Fatalf("before chunk %d: %+v, want loading with %d of 30 days", i, h, want[i])
		}
	}
	if h := s.GetPropagation(24).History; h != (PropagationHistory{Loading: false, DaysLoaded: 30, Days: 30}) {
		t.Fatalf("after the walk: %+v", h)
	}
}

// The window follows retention.packetDays: at least the 14 judged days, at
// most 31; 0 (keep forever) or no config is 31.
func TestPropagationHistory_WindowDays_1258(t *testing.T) {
	for _, c := range []struct {
		cfg  *Config
		want int
	}{
		{nil, 31}, {&Config{}, 31}, {&Config{Retention: &RetentionConfig{}}, 31},
		{&Config{Retention: &RetentionConfig{PacketDays: 7}}, 14},
		{&Config{Retention: &RetentionConfig{PacketDays: 14}}, 14},
		{&Config{Retention: &RetentionConfig{PacketDays: 30}}, 30},
		{&Config{Retention: &RetentionConfig{PacketDays: 31}}, 31},
		{&Config{Retention: &RetentionConfig{PacketDays: 90}}, 31},
		{&Config{Retention: &RetentionConfig{PacketDays: -1}}, 31},
	} {
		if got := propWindowDays(c.cfg); got != c.want {
			t.Errorf("propWindowDays(%+v) = %d, want %d", c.cfg, got, c.want)
		}
	}
	if propMaxWindowDays*24+24 > propRingHours {
		t.Fatalf("the ring (%d h) must hold the longest window plus the current day", propRingHours)
	}
}

// The hours / from..to clamp follows the window; old clients asking for
// 336 hours still get them.
func TestPropagationHistory_HoursClamp_1258(t *testing.T) {
	now := propHistNow()
	nowHour := int32(now.Unix() / 3600)
	at := func(h int32) string { return propHourString(nowHour + h) }
	for _, c := range []struct {
		packetDays int
		max        int
	}{{30, 720}, {14, 336}, {0, 744}} {
		db := propSeedDB(t)
		srv := NewServer(db, &Config{Port: 3000}, NewHub())
		srv.store = propHistStore(db, 0, c.packetDays, now)
		router := mux.NewRouter()
		srv.RegisterRoutes(router)
		get := func(q string) (int, PropagationResponse, string) {
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/analytics/propagation?"+q, nil))
			var resp PropagationResponse
			_ = json.Unmarshal(rec.Body.Bytes(), &resp)
			return rec.Code, resp, rec.Body.String()
		}
		for q, want := range map[string]int{"hours=336": 336, "hours=720": min(720, c.max), "hours=100000": c.max, "hours=0": 1} {
			if code, resp, body := get(q); code != 200 || resp.Hours != want || len(resp.Buckets) != want || resp.Rules.MaxHours != c.max {
				t.Fatalf("packetDays %d, %s: %d hours %d maxHours %d: %s", c.packetDays, q, code, resp.Hours, resp.Rules.MaxHours, body)
			}
		}
		oldest := -int32(c.max) + 1
		if code, resp, _ := get("from=" + at(oldest) + "&to=" + at(0)); code != 200 || resp.Hours != c.max {
			t.Fatalf("packetDays %d: the whole window as a range: %d %d", c.packetDays, code, resp.Hours)
		}
		code, _, body := get("from=" + at(oldest-1) + "&to=" + at(0))
		if code != 400 || !strings.Contains(body, fmt.Sprintf("within the last %d hours", c.max)) {
			t.Fatalf("packetDays %d: one hour too old: %d %s", c.packetDays, code, body)
		}
	}
}

// The edge ring holds 32 days and the neighbour rows only the 14 judged
// days plus the current one: a 30-day-old edge hour is kept, a neighbour
// row does not grow with the window.
func TestPropagationHistory_RingSizes_1258(t *testing.T) {
	var e propHourBits
	now := int32(propTestNow.Unix() / 3600)
	e.set(now - 30*24)
	e.set(now)
	if !e.anyIn(now-30*24, now-30*24) {
		t.Fatal("the edge ring lost a 30-day-old hour")
	}
	var n propNbrHours
	n.set(now - 17*24)
	n.set(now)
	if n.anyIn(now-17*24, now-17*24) || !n.anyIn(now, now) {
		t.Fatal("the neighbour ring is not 16 days")
	}
	if len(e.w)*64 != propRingHours || len(n.w)*64 != propNbrRingHours {
		t.Fatalf("ring words: %d, %d", len(e.w), len(n.w))
	}
}

// each walks the set hours of [from, to] oldest first, a word at a time:
// the same hours as asking every hour of the range on its own, for both
// ring sizes, across the wrap and the ring's ends.
func TestPropagationHistory_RingEach_1258(t *testing.T) {
	rng := rand.New(rand.NewSource(1258))
	check := func(name string, ringH int32, each func(int32, int32, func(int32)), has func(int32) bool, last int32) {
		for k := 0; k < 300; k++ {
			from := last - ringH - 70 + int32(rng.Intn(int(ringH)+140))
			to := from + int32(rng.Intn(400)) - 20
			var got, want []int32
			each(from, to, func(h int32) { got = append(got, h) })
			for h := from; h <= to; h++ {
				if h > last-ringH && h <= last && has(h) {
					want = append(want, h)
				}
			}
			if fmt.Sprint(got) != fmt.Sprint(want) {
				t.Fatalf("%s each(%d, %d): %v, want %v", name, from, to, got, want)
			}
		}
	}
	base := int32(propTestNow.Unix() / 3600)
	var e propHourBits
	var n propNbrHours
	seenE, seenN := map[int32]bool{}, map[int32]bool{}
	for i := 0; i < 400; i++ {
		h := base - int32(rng.Intn(900))
		if e.set(h) {
			seenE[h] = true
		}
		if n.set(h) {
			seenN[h] = true
		}
	}
	e.set(base)
	n.set(base)
	seenE[base], seenN[base] = true, true
	check("edge", propRingHours, e.each, func(h int32) bool { return seenE[h] }, e.last)
	check("nbr", propNbrRingHours, n.each, func(h int32) bool { return seenN[h] }, n.last)
}

// The walk classifies a chunk under prop.mu in slices of at most
// propHistLockObs observations; a transmission is never split, so one with
// more is a slice of its own.
func TestPropagationHistory_LockSlices_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	paths := func(n int) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = fmt.Sprintf(`["A1B2","C3D4","%04X"]`, i) // distinct: none is a duplicate
		}
		return out
	}
	propHistTx(t, db, 1, 1, RouteFlood, now.Add(-2*time.Hour), paths(propHistLockObs+100)...)
	propHistTx(t, db, 2, 1000, RouteFlood, now.Add(-2*time.Hour), paths(300)...)
	propHistTx(t, db, 3, 2000, RouteFlood, now.Add(-2*time.Hour), paths(300)...)
	propHistTx(t, db, 4, 3000, RouteFlood, now.Add(-2*time.Hour), paths(100)...)
	s := propHistStore(db, 48, 30, now)
	rows, err := db.conn.Query(propHistQuery(db, propHistChunk), 1<<40, 0, "2000-01-01T00:00:00", 1<<40)
	if err != nil {
		t.Fatal(err)
	}
	b := &propHistBatch{observers: map[string]struct{}{}}
	n, last, err := b.read(rows)
	rows.Close()
	if err != nil || n != 4 || last != 1 { // newest first: 4, 3, 2, 1
		t.Fatalf("read: %d %d %v", n, last, err)
	}
	obs, slices, err := s.propApplyHistory(b)
	if err != nil {
		t.Fatal(err)
	}
	if obs != propHistLockObs+800 || slices != 3 { // [100 300] [300] [612]
		t.Fatalf("classified %d observations in %d slices, want %d in 3", obs, slices, propHistLockObs+800)
	}
	if s.prop.hist.maxHold.Load() <= 0 {
		t.Fatal("the longest hold is not recorded")
	}
	if e := propEdgeOf(s.GetPropagation(24), s.GetPropagation(24).TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 4 {
		t.Fatalf("a1b2-c3d4: %+v", s.GetPropagation(24).TopEdges)
	}
}

// Review D2: a mark the walk finds evicted is not rewritten with only the
// walk's edges. Live ingest counted k2 for the transmission (its mark held
// the walk's k1 too); the mark was evicted; the walk counts k1; a later
// live observation over k2 must not count it again.
func TestPropagationHistory_WalkAfterMarkEviction_1258(t *testing.T) {
	s, r := propTestStore(propBaseNodes(), nil)
	ix := s.prop
	ix.hist.obsMax = 10
	at := propTestNow.Add(-time.Hour)
	o1, o2 := propObs("x", `["A1B2","C3D4"]`), propObs("y", `["E5F6","C3D4"]`) // k1 a1b2-c3d4, k2 e5f6-c3d4 (189 km)
	o1.ID, o2.ID = 5, 11
	tx := propTx(1, RouteFlood, at, o1, o2)
	ix.addTxAfter(r, tx, 10) // the store's load: o2 only
	if len(ix.marks[1]) == 0 {
		t.Fatal("no mark after the store's load")
	}
	for i := 0; i < propTxMarkCap; i++ { // live traffic evicts tx 1's mark
		ix.addTx(r, propTx(100+i, RouteFlood, at, propObs("x", `["A1B2","C3D4"]`)))
	}
	if _, ok := ix.marks[1]; ok {
		t.Fatal("tx 1's mark was not evicted")
	}
	ix.addTxWalked(r, propTx(1, RouteFlood, at, o1)) // the walk: o1 only
	o3 := propObs("z", `["E5F6","C3D4"]`)
	o3.ID = 12
	tx.Observations = append(tx.Observations, o3)
	ix.addObs(r, tx, o3, nil) // live
	resp := s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "c3d4", "e5f6"); e == nil || e.Packets != 1 {
		t.Fatalf("c3d4-f7f8 counted twice for one transmission: %+v", e)
	}
}

// Review D1: a duplicate (same observer and path) of a walked observation
// that the store's load kept instead (it keeps the newest) is classified
// once, by the store.
func TestPropagationHistory_DuplicateKeptByTheLoad_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	at := now.Add(-3 * time.Hour)
	propHistTx(t, db, 1, 1, RouteFlood, at, `["E5F6","A1B2","F0F0"]`)
	s := propHistStore(db, 48, 30, now)
	stop := s.StartPropagationHistory()
	defer stop()
	propHistObs(t, db, 2, 1, 1, `["E5F6","A1B2","F0F0"]`, 5, at.Add(time.Second)) // after obsMax, newer
	if err := s.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	propHistWait(t, s)
	bulk := propHistStore(db, 0, 30, now)
	if err := bulk.Load(); err != nil {
		t.Fatal(err)
	}
	got, want := s.GetPropagation(24), bulk.GetPropagation(24)
	if g, w := propHistJSON(t, got), propHistJSON(t, want); g != w {
		t.Fatalf("a duplicate kept by the load: %s", propHistDiff(g, w))
	}
	if e := propEdgeOf(got, got.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 1 || e.SnrSamples != 0 {
		t.Fatalf("a1b2-f0f0: %+v", e)
	}
}
