package main

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"
)

// #1228 fix round 3 (re-review finding 1): the suspect rule's verdicts are
// computed once per index generation and hour and shared by every request
// (#1111 owner decision 4, #1225 M2: never per request). These tests pin
// that a second request does no co-moving work, that a change the rule can
// see recomputes once, that concurrent requests compute once, and that the
// shared verdicts equal a fresh judgement after every ingest step.

// propJSON is the response as JSON.
func propJSON(t *testing.T, resp PropagationResponse) string {
	t.Helper()
	js, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	return string(js)
}

// propFresh is the response with the shared verdicts dropped first, so the
// request judges the index itself.
func propFresh(t *testing.T, s *PacketStore, hours int) string {
	t.Helper()
	s.prop.judged.Store(nil)
	return propJSON(t, s.GetPropagation(hours))
}

// A request after the first, for any window of the same hour, reuses the
// verdicts: propJudge runs once.
func TestPropagation_JudgedOncePerGeneration_1228(t *testing.T) {
	s := feedCoMovingCluster1225(t, nil)
	ix := s.prop
	first := propJSON(t, s.GetPropagation(propMaxHours))
	if n := ix.judgeRuns.Load(); n != 1 {
		t.Fatalf("first request: %d judgements, want 1", n)
	}
	now := int32(propTestNow.Unix() / 3600)
	for i := 0; i < 3; i++ {
		if got := propJSON(t, s.GetPropagation(propMaxHours)); got != first {
			t.Fatalf("request %d differs from the first", i+2)
		}
		s.GetPropagation(propDefaultHours)
		s.GetPropagation(24)
		s.GetPropagationRange(now-200, now-100)
	}
	if n := ix.judgeRuns.Load(); n != 1 {
		t.Fatalf("after 13 requests: %d judgements, want 1", n)
	}
	if first != propFresh(t, s, propMaxHours) {
		t.Fatal("the shared verdicts differ from a fresh judgement")
	}
	if !jsonHasSuspect(t, first) {
		t.Fatal("test shape: nothing suspect")
	}
}

func jsonHasSuspect(t *testing.T, js string) bool {
	t.Helper()
	var r PropagationResponse
	if err := json.Unmarshal([]byte(js), &r); err != nil {
		t.Fatal(err)
	}
	return len(r.SuspectEdges) > 0
}

// An ingest the rule cannot see (a repeat in an hour already marked) keeps
// the generation; a new hour on an edge makes the next request judge once
// more, whatever the number of requests after it; so does the hour turning.
func TestPropagation_NewGenerationRejudgesOnce_1228(t *testing.T) {
	nodes := []nodeInfo{n1225("f001", "repeater", 57.0, 10.0), n1225("f002", "repeater", 57.1, 10.0), n1225("f003", "repeater", 59.5, 10.0)}
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	ix := s.prop
	at := propTestNow.Add(-3 * time.Hour)
	f.tx(at, "x", "f002", "f001", "f003")
	s.GetPropagation(propMaxHours)
	gen := ix.gen
	f.tx(at.Add(time.Minute), "x", "f002", "f001", "f003") // same hour, same path
	if ix.gen != gen {
		t.Fatalf("a repeat in a marked hour bumped the generation %d -> %d", gen, ix.gen)
	}
	s.GetPropagation(propMaxHours)
	if n := ix.judgeRuns.Load(); n != 1 {
		t.Fatalf("repeat: %d judgements, want 1", n)
	}
	f.tx(at.Add(time.Hour), "x", "f002", "f001", "f003") // a new hour
	for i := 0; i < 4; i++ {
		s.GetPropagation(propMaxHours)
	}
	if n := ix.judgeRuns.Load(); n != 2 {
		t.Fatalf("new hour: %d judgements, want 2", n)
	}
	later := propTestNow.Add(time.Hour)
	s.propClock = func() time.Time { return later }
	s.GetPropagation(propMaxHours)
	s.GetPropagation(propDefaultHours)
	if n := ix.judgeRuns.Load(); n != 3 {
		t.Fatalf("next hour: %d judgements, want 3", n)
	}
}

// Every change the rule can see bumps the generation; a repeat does not.
func TestPropagation_GenerationBumps_1228(t *testing.T) {
	nodes := []nodeInfo{n1225("f001", "repeater", 57.0, 10.0), n1225("f002", "repeater", 57.1, 10.0), n1225("f003", "repeater", 59.5, 10.0),
		n1225("f004", "repeater", 57.2, 10.0)}
	obs := "F003" + propKey("f003")[4:]
	s, r := propTestStore(nodes, []string{obs})
	f := &feed1225{s: s, r: r}
	ix := s.prop
	at := propTestNow.Add(-3 * time.Hour)
	step := func(name string, bump bool, fn func()) {
		t.Helper()
		g := ix.gen
		fn()
		if got := ix.gen != g; got != bump {
			t.Errorf("%s: generation changed %v, want %v", name, got, bump)
		}
	}
	step("new long edge and neighbour row", true, func() { f.tx(at, "x", "f002", "f001", "f003") })
	step("repeat", false, func() { f.tx(at, "x", "f002", "f001", "f003") })
	step("new hour on the edge and the rows", true, func() { f.tx(at.Add(time.Hour), "x", "f002", "f001", "f003") })
	step("new neighbour", true, func() { f.tx(at, "x", "f004", "f001") })
	// f004 is f001's neighbour in a new hour only: the row's any hour is
	// marked already by the f002 path of that hour
	step("new hour of one neighbour", true, func() { f.tx(at.Add(time.Hour), "x", "f004", "f001") })
	step("new observer end", true, func() { f.tx(at, obs, "f001") })
	step("observer end again", false, func() { f.tx(at, obs, "f001") })
	step("edge eviction", true, func() { ix.mu.Lock(); ix.evictEdges(1); ix.mu.Unlock() })
	step("row eviction", true, func() { ix.mu.Lock(); ix.evictShort(1); ix.mu.Unlock() })
	nodes2 := append([]nodeInfo(nil), nodes...)
	step("new resolver", true, func() { ix.mu.Lock(); s.propResolverLocked(nodes2); ix.mu.Unlock() })
	step("same resolver", false, func() { ix.mu.Lock(); s.propResolverLocked(nodes2); ix.mu.Unlock() })
}

// After every transmission of the #1225 co-moving cluster, the response
// with the shared verdicts equals one judged afresh: no change the rule
// can see is missed by the generation.
func TestPropagation_SharedVerdictsMatchFreshPerStep_1228(t *testing.T) {
	steps, flips := 0, 0
	prevSuspect := false
	feedCoMovingCluster1225(t, func(s *PacketStore) {
		steps++
		got := propJSON(t, s.GetPropagation(propMaxHours))
		if want := propFresh(t, s, propMaxHours); got != want {
			t.Fatalf("step %d: the shared verdicts differ from a fresh judgement", steps)
		}
		if sus := jsonHasSuspect(t, got); sus != prevSuspect {
			flips++
			prevSuspect = sus
		}
	})
	if steps < 100 || flips == 0 {
		t.Fatalf("test shape: %d steps, %d suspect-list changes", steps, flips)
	}
}

// Concurrent requests of one generation judge once and agree; run with
// -race. The circle store makes the judgement long enough (tens of ms)
// for the requests to overlap it.
func TestPropagation_ConcurrentRequestsJudgeOnce_1228(t *testing.T) {
	s := propCoMovingCircleStore(400, 4, 100.0003)
	const n = 16
	out := make([]string, n)
	var start, done sync.WaitGroup
	start.Add(1)
	for i := 0; i < n; i++ {
		done.Add(1)
		go func(i int) {
			defer done.Done()
			start.Wait()
			js, _ := json.Marshal(s.GetPropagation(propMaxHours))
			out[i] = string(js)
		}(i)
	}
	start.Done()
	done.Wait()
	if runs := s.prop.judgeRuns.Load(); runs != 1 {
		t.Fatalf("%d concurrent requests judged %d times, want 1", n, runs)
	}
	for i := 1; i < n; i++ {
		if out[i] != out[0] {
			t.Fatalf("request %d differs from request 0", i)
		}
	}
	if out[0] != propFresh(t, s, propMaxHours) {
		t.Fatal("the shared verdicts differ from a fresh judgement")
	}
}

// Requests racing live ingest (-race): each request uses verdicts of
// exactly its copy's generation (#1228 round 4 finding 3), and once ingest
// stops the next request equals a fresh judgement.
func TestPropagation_RequestsDuringIngest_1228(t *testing.T) {
	var s *PacketStore
	var mu sync.Mutex // feedCoMovingCluster1225 runs on this goroutine; s is set on its first step
	stop := make(chan struct{})
	var wg sync.WaitGroup
	started := false
	feedCoMovingCluster1225(t, func(st *PacketStore) {
		mu.Lock()
		defer mu.Unlock()
		if started {
			return
		}
		started, s = true, st
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
						_, w := propNewResponse(propMaxHours, propMaxHours, st.propNow())
						snap, j, err := st.prop.serve(context.Background(), w)
						if err != nil || snap.gen != j.gen {
							t.Errorf("a copy of generation %d served with verdicts of %d (%v)", snap.gen, j.gen, err)
							return
						}
					}
				}
			}()
		}
	})
	close(stop)
	wg.Wait()
	got := propJSON(t, s.GetPropagation(propMaxHours))
	if want := propFresh(t, s, propMaxHours); got != want {
		t.Fatal("after ingest: the shared verdicts differ from a fresh judgement")
	}
}
