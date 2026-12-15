package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// #1258 review round 1 (PR #1298): F1, F3, F4 and N4.

// F1: an observer that replaces an evicted one, so that byObserver keeps
// its length, still reaches the resolver. Red with the length check
// (len(s.byObserver) != storeObsN) in propResolverLocked.
func TestPropagationHistory_ObserverReplacedReachesResolver_1258(t *testing.T) {
	nodes := propBaseNodes()
	s, _ := propTestStore(nodes, nil)
	s.prop.r = nil
	s.byObserver = map[string][]*StoreObs{}
	s.addByObserver("A", &StoreObs{ID: 1, ObserverID: "A"})
	s.addByObserver("B", &StoreObs{ID: 2, ObserverID: "B"})
	if r := s.propResolverLocked(nodes); r == nil || len(r.obs) != 2 {
		t.Fatalf("baseline resolver: %+v", r)
	}
	s.dropByObserver("A") // A's last observation evicted
	s.addByObserver("C", &StoreObs{ID: 3, ObserverID: "C"})
	if len(s.byObserver) != 2 {
		t.Fatalf("the swap should keep byObserver's length: %d", len(s.byObserver))
	}
	nodes2 := append([]nodeInfo(nil), nodes...) // the node cache refreshed
	r := s.propResolverLocked(nodes2)
	if !propHasObs(r, "C") {
		t.Fatalf("observer C is unknown to the resolver after a node refresh: %v", r.obs)
	}
	// The eviction and the new observer between two hooks each: the new
	// key alone must be seen too.
	s.dropByObserver("B")
	s.propResolverLocked(append([]nodeInfo(nil), nodes...))
	s.addByObserver("D", &StoreObs{ID: 5, ObserverID: "D"})
	if r := s.propResolverLocked(append([]nodeInfo(nil), nodes...)); !propHasObs(r, "D") {
		t.Fatalf("observer D is unknown to the resolver: %v", r.obs)
	}
	// A key that already exists does not bump the generation.
	g := s.byObserverGen
	s.addByObserver("C", &StoreObs{ID: 4, ObserverID: "C"})
	if s.byObserverGen != g {
		t.Fatal("another observation of a known observer bumped byObserverGen")
	}
}

func propHasObs(r *propResolver, id string) bool { _, ok := r.obs[id]; return ok }

// F1: byObserver's keys are added and removed only through addByObserver
// and dropByObserver; addByObserver bumps byObserverGen, so a direct
// append elsewhere would let the propagation resolver miss an observer.
func TestPropagationHistory_ByObserverKeysOnlyViaHelpers_1258(t *testing.T) {
	direct := regexp.MustCompile(`s\.byObserver\[[^\]]+\]\s*=\s*append\(|delete\(s\.byObserver,`)
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		b, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		for i, line := range strings.Split(string(b), "\n") {
			if !direct.MatchString(line) {
				continue
			}
			if name == "store.go" && (strings.Contains(line, "s.byObserver[id] = append(l, obs)") || strings.Contains(line, "delete(s.byObserver, id)")) {
				continue // the helpers themselves
			}
			t.Errorf("%s:%d changes byObserver's keys directly; use addByObserver/dropByObserver: %s", name, i+1, strings.TrimSpace(line))
		}
	}
}

// F3: the walk goes newest first, so the recent days are in the index
// after the first chunk, before the older days. Red oldest first: chunk 0
// is then day 25.
func TestPropagationHistory_RecentDaysFirst_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	propHistTx(t, db, 1, 1, RouteFlood, now.Add(-25*24*time.Hour), `["E5F6","A1B2","F0F0"]`)
	propHistTx(t, db, 2, 2, RouteFlood, now.Add(-12*24*time.Hour), `["E5F6","A1B2","F0F0"]`)
	propHistTx(t, db, 3, 3, RouteFlood, now.Add(-2*time.Hour), `["A1B2","C3D4"]`)
	s := propHistStore(db, 48, 30, now)
	s.prop.hist.chunk = 1
	var atChunk1 PropagationResponse
	s.prop.hist.hook = func(_ context.Context, chunk int) {
		if chunk == 1 { // chunk 0 classified, chunk 1 read
			atChunk1 = s.GetPropagation(24)
		}
	}
	propHistStart(t, s)
	if e := propEdgeOf(atChunk1, atChunk1.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 1 {
		t.Fatalf("after the first chunk the last day lacks its edge: %+v", atChunk1.TopEdges)
	}
	if !atChunk1.History.Loading {
		t.Fatalf("the walk was not loading at chunk 1: %+v", atChunk1.History)
	}
	resp := s.GetPropagation(720)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 2 {
		t.Fatalf("the older days after the walk: %+v", resp.TopEdges)
	}
}

// F3: a neighbour heard before every one a full row keeps was last heard
// does not replace one, so the row keeps the propNbrCap most recently heard
// whatever order they come in (the walk goes newest first).
func TestPropagationHistory_NbrRowKeepsMostRecent_1258(t *testing.T) {
	key := func(b byte) propNodeKey {
		var k propNodeKey
		k[0], k[31] = 0xAA, b
		return k
	}
	pk := key(0)
	const base = int32(500000)
	ix := newPropagationIndex()
	for i := 0; i < propNbrCap; i++ { // the most recent first, as the walk
		ix.markShort(pk, key(byte(1+i)), base+100-int32(i))
	}
	gen := ix.gen
	ix.markShort(pk, key(200), base) // older than every kept one
	row := ix.short[pk]
	if len(row.nbrs) != propNbrCap {
		t.Fatalf("row: %d neighbours", len(row.nbrs))
	}
	for _, n := range row.nbrs {
		if n.k == key(200) {
			t.Fatal("a neighbour older than every kept one replaced one")
		}
	}
	if ix.gen != gen {
		t.Fatal("an ignored neighbour bumped the generation")
	}
	if !row.any.anyIn(base, base) {
		t.Fatal("the row's any ring lost the hour of the ignored neighbour")
	}
	// A neighbour heard after the least recently heard one replaces it.
	least := key(byte(propNbrCap)) // last heard at base+100-(propNbrCap-1)
	ix.markShort(pk, key(201), base+200)
	found, kept := false, false
	for _, n := range row.nbrs {
		found = found || n.k == key(201)
		kept = kept || n.k == least
	}
	if !found || kept {
		t.Fatalf("a newer neighbour should replace the least recently heard: found %v, least kept %v", found, kept)
	}
}

// F4: a walk that fails on a read leaves the store's window classified,
// from memory: a read error before any chunk answers as a store without
// the walk, and one after a chunk counts the store's other transmissions
// once each, the walked one not again.
func TestPropagationHistory_ReadErrorFallsBackToStore_1258(t *testing.T) {
	now := propHistNow()
	t.Run("before any chunk", func(t *testing.T) {
		db := propSeedDB(t)
		propHistTraffic(t, db, now)
		master := propHistStore(db, 48, 30, now) // no walk: the store's 48 hours
		if err := master.RunStartupLoad(1000); err != nil {
			t.Fatal(err)
		}
		want := propHistJSON(t, master.GetPropagation(720))
		if !strings.Contains(want, `"packets"`) {
			t.Fatalf("the store's 48 hours should hold edges: %s", want)
		}
		s := propHistStore(db, 48, 30, now)
		s.prop.hist.chunk = 7
		s.prop.hist.readErr = func(int) error { return errors.New("disk I/O error") }
		propHistStart(t, s)
		resp := s.GetPropagation(720)
		if got := propHistJSON(t, resp); got != want {
			t.Fatalf("a failed walk differs from a store without one: %s", propHistDiff(got, want))
		}
		if resp.History.Loading || resp.History.DaysLoaded != 0 {
			t.Fatalf("history after a failed walk: %+v", resp.History)
		}
	})
	t.Run("after a chunk", func(t *testing.T) {
		db := propSeedDB(t)
		propHistDays(t, db, now) // tx 1..5 days 25..5 back, tx 6 one hour back
		propHistTx(t, db, 7, 7, RouteFlood, now.Add(-10*time.Minute), `["A1B2","C3D4"]`)
		s := propHistStore(db, 48, 30, now)
		s.prop.hist.chunk = 1
		s.prop.hist.readErr = func(chunk int) error {
			if chunk == 1 { // tx 7 walked, tx 6 not
				return errors.New("disk I/O error")
			}
			return nil
		}
		stop := s.StartPropagationHistory()
		t.Cleanup(stop)
		// Above obsMax, before the store's load: the store's side counts
		// it (a1b2-f0f0), the fallback must not count it again.
		propHistObs(t, db, 100, 6, 1, `["E5F6","A1B2","F0F0"]`, 2, now.Add(-time.Hour))
		if err := s.RunStartupLoad(1000); err != nil {
			t.Fatal(err)
		}
		propHistWait(t, s)
		resp := s.GetPropagation(720)
		if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 2 {
			t.Fatalf("want tx 6 (from memory) and tx 7 (walked), once each: %+v", resp.TopEdges)
		}
		if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 1 {
			t.Fatalf("tx 6's observation above obsMax, once: %+v", resp.TopEdges)
		}
		if resp.History.Loading {
			t.Fatalf("history after a failed walk: %+v", resp.History)
		}
	})
}

// N4: the store's side of the obsMax boundary. The observation with id
// obsMax belongs to a transmission in the store's window, and one above it
// of the same transmission and edge arrives before the store's load: the
// walk owns the first, the store the second, and the edge counts once, as
// a bulk load of the same data does.
func TestPropagationHistory_StoreSideObsMaxBoundary_1258(t *testing.T) {
	now := propHistNow()
	setup := func() *DB {
		db := propSeedDB(t)
		if _, err := db.conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (2, ?, 'Obs2', 'TST')`, strings.ToUpper(propKey("c3d4"))); err != nil {
			t.Fatal(err)
		}
		at := now.Add(-3 * time.Hour)
		propHistTx(t, db, 1, 1, RouteFlood, at, `["A1B2","C3D4"]`)
		propHistTx(t, db, 2, 2, RouteFlood, at, `["E5F6","A1B2","F0F0"]`) // obs 2 = obsMax
		return db
	}
	late := func(db *DB) { // above obsMax: the same long edge, the other observer
		propHistObs(t, db, 3, 2, 2, `["E5F6","A1B2","F0F0"]`, 1, now.Add(-3*time.Hour))
	}
	ref := setup()
	late(ref)
	bulk := propHistStore(ref, 0, 30, now)
	if err := bulk.Load(); err != nil {
		t.Fatal(err)
	}
	ref0 := bulk.GetPropagation(720)
	if e := propEdgeOf(ref0, ref0.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 1 {
		t.Fatalf("reference: a1b2-f0f0 once: %+v", ref0.TopEdges)
	}
	want := propHistJSON(t, ref0)

	db := setup()
	s := propHistStore(db, 48, 30, now)
	stop := s.StartPropagationHistory() // obsMax = 2
	t.Cleanup(stop)
	if s.prop.hist.obsMax != 2 {
		t.Fatalf("obsMax %d, want 2", s.prop.hist.obsMax)
	}
	late(db)
	if err := s.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	propHistWait(t, s)
	if got := propHistJSON(t, s.GetPropagation(720)); got != want {
		t.Fatalf("the obsMax boundary on the store's side: %s", propHistDiff(got, want))
	}
}

// Review round 1: an edge the walk counted for a transmission, then dropped
// by the LRU, gets its packet back from a later live observation of that
// transmission, as before the walk; only the observations the walk has not
// reached yet are not revived.
func TestPropagationHistory_LiveRevivesWalkedEdge_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	if _, err := db.conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (2, ?, 'Obs2', 'TST')`, strings.ToUpper(propKey("c3d4"))); err != nil {
		t.Fatal(err)
	}
	propHistTx(t, db, 1, 1, RouteFlood, now.Add(-10*24*time.Hour), `["A1B2","C3D4"]`)
	propHistTx(t, db, 2, 2, RouteFlood, now.Add(-3*time.Hour), `["E5F6","A1B2","F0F0"]`)
	s := propHistStore(db, 48, 30, now)
	s.prop.hist.chunk = 1
	s.prop.hist.hook = func(_ context.Context, chunk int) {
		if chunk != 1 { // tx 2 walked, tx 1 read
			return
		}
		s.prop.mu.Lock()
		s.prop.evictEdges(len(s.prop.edges)) // the LRU drops tx 2's edge
		s.prop.mu.Unlock()
		propHistObs(t, db, 10, 2, 2, `["E5F6","A1B2","F0F0"]`, 1, now.Add(-3*time.Hour))
		s.IngestNewObservations(2, 100)
	}
	propHistStart(t, s)
	resp := s.GetPropagation(720)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 1 {
		t.Fatalf("the walked edge the LRU dropped is not revived: %+v", resp.TopEdges)
	}
}

// N3: the walk reads no transmission above txMax (they arrived after
// obsMax was read and have no observation the walk owns).
func TestPropagationHistory_WalkStopsAtTxMax_1258(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	propHistTx(t, db, 1, 1, RouteFlood, now.Add(-3*time.Hour), `["A1B2","C3D4"]`)
	propHistTx(t, db, 2, 2, RouteFlood, now.Add(-2*time.Hour), `["A1B2","C3D4"]`) // after obsMax/txMax were read
	s := propHistStore(db, 48, 30, now)
	fromUnix := (now.Unix()/3600 - 30*24 + 1) * 3600
	nTx, nObs, below, err := s.propWalkHistory(context.Background(), fromUnix, 1, 1, 30)
	if err != nil || nTx != 1 || nObs != 1 || below != 1 {
		t.Fatalf("walked %d transmissions, %d observations, below %d, err %v; want 1, 1, 1", nTx, nObs, below, err)
	}
}

// Review round 1, second live observation: two live observations of a
// transmission the walk has not reached hear an edge only it has so far.
// The first one marks the transmission; the second must not revive the
// edge from that mark either, or the walk counts it a second time.
func TestPropagationHistory_TwoLiveObsBeforeWalk_1258(t *testing.T) {
	now := propHistNow()
	setup := func() *DB {
		db := propSeedDB(t)
		if _, err := db.conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (2, ?, 'Obs2', 'TST')`, strings.ToUpper(propKey("c3d4"))); err != nil {
			t.Fatal(err)
		}
		at := now.Add(-3 * time.Hour)
		propHistTx(t, db, 1, 1, RouteFlood, at, `["A1B2","C3D4"]`)
		propHistTx(t, db, 2, 2, RouteFlood, at, `["E5F6","A1B2","F0F0"]`) // obs 2 = obsMax
		return db
	}
	late := func(db *DB) { // above obsMax: the same long edge, two more receptions
		propHistObs(t, db, 3, 2, 2, `["E5F6","A1B2","F0F0"]`, 1, now.Add(-3*time.Hour))
		propHistObs(t, db, 4, 2, 1, `["A1B2","F0F0"]`, 2, now.Add(-3*time.Hour))
	}
	ref := setup()
	late(ref)
	bulk := propHistStore(ref, 0, 30, now)
	if err := bulk.Load(); err != nil {
		t.Fatal(err)
	}
	ref0 := bulk.GetPropagation(720)
	if e := propEdgeOf(ref0, ref0.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 1 {
		t.Fatalf("reference: a1b2-f0f0 once: %+v", ref0.TopEdges)
	}
	want := propHistJSON(t, ref0)
	for _, poll := range []bool{false, true} { // in the store's load, or two live polls
		db := setup()
		s := propHistStore(db, 48, 30, now)
		stop := s.StartPropagationHistory() // obsMax = 2
		t.Cleanup(stop)
		if poll {
			s.prop.hist.chunk = 1
			s.prop.hist.hook = func(_ context.Context, chunk int) {
				if chunk == 0 { // tx 2 read, not classified yet
					propHistObs(t, db, 3, 2, 2, `["E5F6","A1B2","F0F0"]`, 1, now.Add(-3*time.Hour))
					s.IngestNewObservations(2, 100)
					propHistObs(t, db, 4, 2, 1, `["A1B2","F0F0"]`, 2, now.Add(-3*time.Hour))
					s.IngestNewObservations(3, 100)
				}
			}
		} else {
			late(db)
		}
		if err := s.RunStartupLoad(1000); err != nil {
			t.Fatal(err)
		}
		propHistWait(t, s)
		if got := propHistJSON(t, s.GetPropagation(720)); got != want {
			t.Fatalf("poll %v: %s", poll, propHistDiff(got, want))
		}
	}
}
