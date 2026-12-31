package main

import (
	"math/rand"
	"slices"
	"testing"
	"time"
)

// #2033: a per-minute eviction pass at 700,000 packets held the write lock
// for 0.2-0.3 s to evict a few dozen packets. Most of it was the byObserver
// and byPayloadType filters, which read every entry of every list a pass
// touches: every observation of the observers that heard an evicted packet,
// every packet of its payload types. They now stop once they found the
// pass's own entries. The tests count the entries read (evictListReads), not
// the clock.

// ev2033Store is makeTestStore(n) (two observations per packet, observers
// obs0 and obs1, one payload type) with packet i heard i minutes after the
// first, the first evict packets older than a 48h retention.
func ev2033Store(n, evict int) *PacketStore {
	start := time.Now().UTC().Add(-100 * time.Hour)
	s := makeTestStore(n, start, 1)
	for i, tx := range s.packets {
		at := start.Add(time.Duration(i) * time.Minute)
		if i >= evict {
			at = time.Now().UTC().Add(-time.Hour).Add(time.Duration(i) * time.Millisecond)
		}
		tx.FirstSeen = at.Format(time.RFC3339Nano)
	}
	s.retentionHours = 48
	return s
}

// A pass's filter reads follow what it evicts, not the store's size.
func TestEvictionPass2033_ListReadsFollowEvicted(t *testing.T) {
	const evict = 40
	reads := func(n int) int {
		s := ev2033Store(n, evict)
		s.mu.Lock()
		defer s.mu.Unlock()
		if got := s.EvictStale(); got != evict {
			t.Fatalf("n=%d: evicted %d, want %d", n, got, evict)
		}
		return s.evictListReads
	}
	small, large := reads(1000), reads(20000)
	// 40 packets: 80 observations over two observers, 40 packets of one type.
	if large != small || large > 3*evict {
		t.Fatalf("filter reads: %d at 1,000 packets, %d at 20,000; want the same, at most %d (what the pass evicts)", small, large, 3*evict)
	}
}

// deleteFirstN removes exactly what slices.DeleteFunc removes, in the same
// order, and clears the vacated tail, wherever the entries are: at the head,
// spread out, at the tail, or fewer than n of them.
func TestEvictionPass2033_DeleteFirstNMatchesDeleteFunc(t *testing.T) {
	rng := rand.New(rand.NewSource(2033))
	s := &PacketStore{}
	for trial := 0; trial < 2000; trial++ {
		n := rng.Intn(40)
		list := make([]*int, n)
		del := map[*int]bool{}
		for i := range list {
			v := i
			list[i] = &v
			switch trial % 4 {
			case 0: // a prefix, as a pass in arrival order
				del[list[i]] = i < n/3
			case 1: // anywhere
				del[list[i]] = rng.Intn(3) == 0
			case 2: // at the tail (an older chunk appended late)
				del[list[i]] = i >= n-n/4
			case 3:
				del[list[i]] = rng.Intn(2) == 0
			}
		}
		count := 0
		for _, p := range list {
			if del[p] {
				count++
			}
		}
		want := slices.DeleteFunc(slices.Clone(list), func(p *int) bool { return del[p] })
		claimed := count
		if trial%5 == 0 {
			claimed += 1 + rng.Intn(3) // the pass counted more than the list holds
		}
		in := slices.Clone(list)
		got := deleteFirstN(s, in, claimed, func(p *int) bool { return del[p] })
		if !slices.Equal(got, want) {
			t.Fatalf("trial %d: got %v, want %v", trial, ptrVals(got), ptrVals(want))
		}
		for i := len(got); i < len(in); i++ {
			if in[i] != nil {
				t.Fatalf("trial %d: vacated slot %d still holds %d", trial, i, *in[i])
			}
		}
	}
}

func ptrVals(l []*int) []int {
	out := make([]int, len(l))
	for i, p := range l {
		out[i] = *p
	}
	return out
}

// A late observation of an evicted packet, listed after newer entries (as a
// re-heard packet or an older chunk the background load appended is), is
// still removed; every other entry stays, in order.
func TestEvictionPass2033_LateEntryStillRemoved(t *testing.T) {
	const n, evict = 200, 40
	s := ev2033Store(n, evict)
	old := s.packets[3]
	late := &StoreObs{ID: 999999, TransmissionID: old.ID, ObserverID: "obs0", Timestamp: old.FirstSeen}
	old.Observations = append(old.Observations, late)
	old.ObservationCount++
	s.byObsID[late.ID] = late
	s.byObserver["obs0"] = append(s.byObserver["obs0"], late)
	s.totalObs++

	evicted := map[*StoreTx]bool{}
	for _, tx := range s.packets[:evict] {
		evicted[tx] = true
	}
	want := map[string][]*StoreObs{}
	for id, l := range s.byObserver {
		want[id] = slices.DeleteFunc(slices.Clone(l), func(o *StoreObs) bool { return evicted[s.byTxID[o.TransmissionID]] })
	}
	wantPT := slices.DeleteFunc(slices.Clone(s.byPayloadType[4]), func(tx *StoreTx) bool { return evicted[tx] })

	s.mu.Lock()
	got := s.EvictStale()
	s.mu.Unlock()
	if got != evict {
		t.Fatalf("evicted %d, want %d", got, evict)
	}
	for id, l := range want {
		if !slices.Equal(s.byObserver[id], l) {
			t.Errorf("byObserver[%s]: %d entries, want %d (late entry left: %v)", id, len(s.byObserver[id]), len(l),
				slices.Contains(s.byObserver[id], late))
		}
	}
	if !slices.Equal(s.byPayloadType[4], wantPT) {
		t.Errorf("byPayloadType[4]: %d entries, want %d", len(s.byPayloadType[4]), len(wantPT))
	}
	if s.byObsID[late.ID] != nil {
		t.Error("the late observation is still in byObsID")
	}
}
