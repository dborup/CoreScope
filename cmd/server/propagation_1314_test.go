package main

import (
	"errors"
	"testing"
	"time"
)

// #1314 N1: the fallback's o.ID <= obsMax filter on its own. keep's record
// is full (propHistKeptCap), so the store's side classifies an observation
// above obsMax without noting it, and dropKept cannot remove it from the
// fallback's copy: only the filter keeps the fallback from counting it a
// second time. Red without the filter (a1b2-f0f0 Packets 2).
func TestPropagationHistory_FallbackObsMaxFilterPastKeptCap_1314(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	propHistDays(t, db, now) // tx 1..5 days 25..5 back, tx 6 one hour back
	propHistTx(t, db, 7, 7, RouteFlood, now.Add(-10*time.Minute), `["A1B2","C3D4"]`)
	s := propHistStore(db, 48, 30, now)
	s.prop.hist.chunk = 1
	s.prop.hist.readErr = func(chunk int) error {
		if chunk == 1 { // tx 7 walked, tx 6 left to the fallback
			return errors.New("disk I/O error")
		}
		return nil
	}
	stop := s.StartPropagationHistory()
	t.Cleanup(stop)
	s.prop.mu.Lock()
	if s.prop.hist.kept == nil {
		s.prop.mu.Unlock()
		t.Fatal("the walk did not start")
	}
	for k := uint64(0); len(s.prop.hist.kept) < propHistKeptCap; k++ {
		s.prop.hist.kept[k] = struct{}{} // older transmissions' late receptions
	}
	s.prop.mu.Unlock()
	// Above obsMax, before the store's load: the store's side counts it.
	propHistObs(t, db, 100, 6, 1, `["E5F6","A1B2","F0F0"]`, 2, now.Add(-time.Hour))
	if err := s.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	propHistWait(t, s)
	resp := s.GetPropagation(720)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 1 {
		t.Fatalf("tx 6's observation above obsMax, past the kept cap, once: %+v", e)
	}
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 2 {
		t.Fatalf("want tx 6 (from memory) and tx 7 (walked), once each: %+v", resp.TopEdges)
	}
	if resp.History.Loading {
		t.Fatalf("history after a failed walk: %+v", resp.History)
	}
}

// #1314 N2: removing a byObserver key does not bump byObserverGen, and the
// resolver still knows the removed observer: the index's observer set is a
// union that only grows, so a removal has nothing to merge.
func TestPropagationHistory_DropByObserverKeepsGen_1314(t *testing.T) {
	nodes := propBaseNodes()
	s, _ := propTestStore(nodes, nil)
	s.prop.r = nil
	s.byObserver = map[string][]*StoreObs{}
	s.addByObserver("A", &StoreObs{ID: 1, ObserverID: "A"})
	s.addByObserver("B", &StoreObs{ID: 2, ObserverID: "B"})
	s.propResolverLocked(nodes)
	g := s.byObserverGen
	s.dropByObserver("A") // A's last observation evicted
	if s.byObserverGen != g {
		t.Fatalf("dropByObserver bumped byObserverGen: %d → %d", g, s.byObserverGen)
	}
	if r := s.propResolverLocked(append([]nodeInfo(nil), nodes...)); !propHasObs(r, "A") || !propHasObs(r, "B") {
		t.Fatalf("the resolver lost an observer after a removal: %v", r.obs)
	}
	// A new key bumps, so the next call merges: the merge adds to the
	// index's set and never replaces it, so A survives it (review R1).
	s.addByObserver("C", &StoreObs{ID: 3, ObserverID: "C"})
	if r := s.propResolverLocked(append([]nodeInfo(nil), nodes...)); !propHasObs(r, "A") || !propHasObs(r, "B") || !propHasObs(r, "C") {
		t.Fatalf("a merge after a removal lost an observer or missed the new one: %v", r.obs)
	}
}

// #1314 review R2: the fallback's filter keeps an observation whose id is
// obsMax itself. The walk owns it (the store's side only classifies ids
// above obsMax), so when the walk fails before its transmission, only the
// fallback counts it. Red with o.ID < obsMax (a1b2-f0f0 missing).
func TestPropagationHistory_FallbackKeepsObsMax_1314(t *testing.T) {
	now := propHistNow()
	db := propSeedDB(t)
	propHistDays(t, db, now) // tx 1..5 days 25..5 back, tx 6 one hour back
	propHistTx(t, db, 7, 7, RouteFlood, now.Add(-10*time.Minute), `["A1B2","C3D4"]`)
	// A late reception of tx 6, the largest id when the walk starts: obsMax.
	propHistObs(t, db, 50, 6, 1, `["E5F6","A1B2","F0F0"]`, 2, now.Add(-time.Hour))
	s := propHistStore(db, 48, 30, now)
	s.prop.hist.chunk = 1
	s.prop.hist.readErr = func(chunk int) error {
		if chunk == 1 { // tx 7 walked, tx 6 left to the fallback
			return errors.New("disk I/O error")
		}
		return nil
	}
	stop := s.StartPropagationHistory()
	t.Cleanup(stop)
	s.prop.mu.Lock()
	obsMax := s.prop.hist.obsMax
	s.prop.mu.Unlock()
	if obsMax != 50 {
		t.Fatalf("obsMax %d, want 50", obsMax)
	}
	if err := s.RunStartupLoad(1000); err != nil {
		t.Fatal(err)
	}
	propHistWait(t, s)
	resp := s.GetPropagation(720)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "f0f0"); e == nil || e.Packets != 1 {
		t.Fatalf("tx 6's observation at obsMax, from the fallback, once: %+v", e)
	}
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 2 {
		t.Fatalf("want tx 6 (from memory) and tx 7 (walked), once each: %+v", resp.TopEdges)
	}
}
