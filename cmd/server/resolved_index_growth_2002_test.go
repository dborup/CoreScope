package main

import (
	"fmt"
	"slices"
	"testing"
	"time"
)

// #2002: the resolved-pubkey index's writers cost what the transmission
// brings, not what its relays already hold. A relay that passed on k
// transmissions has a forward list of k IDs; adding one more, or evicting a
// batch, must not read that list per transmission (k² over a load). The
// tests count the forward-list entries the writers read
// (resolvedIndexListReads), not the clock.

const growth2002N = 4096

var growth2002Day = time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)

// growth2002Store holds n transmissions, each indexed through the product's
// add path (indexResolvedPathHops) under the one busy relay hot and a relay
// of its own, and indexed a second time as a repeat observation does.
func growth2002Store(t *testing.T, n int, hot string) *PacketStore {
	t.Helper()
	txs := make([]*StoreTx, n)
	for i := range txs {
		pt, rt := PayloadADVERT, RouteFlood
		txs[i] = &StoreTx{
			ID:          i + 1,
			Hash:        fmt.Sprintf("g2002%011d", i+1),
			FirstSeen:   growth2002Day.Add(time.Duration(i) * time.Second).Format(time.RFC3339),
			PayloadType: &pt,
			RouteType:   &rt,
		}
	}
	s := newRelayAirtimeShareTestStore(txs)
	hops := map[string]bool{}
	for pass := 0; pass < 2; pass++ {
		for i, tx := range txs {
			s.indexResolvedPathHops(tx, []string{hot, fmt.Sprintf("bb%06d", i), hot}, hops)
		}
	}
	return s
}

func TestResolvedIndex2002_AddReadsNoForwardList(t *testing.T) {
	const hot = "aa0000"
	s := growth2002Store(t, growth2002N, hot)
	if got := s.resolvedIndexListReads; got != 0 {
		t.Errorf("adding %d transmissions under one relay (twice) read %d forward-list entries, want 0: the dedup reads the relay's whole list (%d² growth)",
			growth2002N, got, growth2002N)
	}
	// Same index as before: one entry per (relay, transmission), in order.
	hotList := s.resolvedPubkeyIndex[resolvedPubkeyHash(hot)]
	if len(hotList) != growth2002N {
		t.Fatalf("hot relay lists %d transmissions, want %d", len(hotList), growth2002N)
	}
	for i, id := range hotList {
		if id != i+1 {
			t.Fatalf("hot list[%d] = %d, want %d", i, id, i+1)
		}
	}
	for id := 1; id <= growth2002N; id++ {
		rev := s.resolvedPubkeyReverse[id]
		own := resolvedPubkeyHash(fmt.Sprintf("bb%06d", id-1))
		if len(rev) != 2 || rev[0] != resolvedPubkeyHash(hot) || rev[1] != own {
			t.Fatalf("tx %d reverse %x, want [hot own]", id, rev)
		}
		if l := s.resolvedPubkeyIndex[own]; len(l) != 1 || l[0] != id {
			t.Fatalf("tx %d own relay list %v", id, l)
		}
		if got := s.distinctRelayCount(s.byTxID[id]); got != 2 {
			t.Fatalf("tx %d distinctRelayCount %d, want 2", id, got)
		}
	}
}

// The dedup is the transmission's own record: an index entry (h, tx) that the
// reverse record does not hold is not consulted. Any dedup that reads the
// forward list skips this add.
func TestResolvedIndex2002_AddDedupsOnOwnRecord(t *testing.T) {
	s := newRelayAirtimeShareTestStore(nil)
	h := resolvedPubkeyHash("cc01")
	s.resolvedPubkeyIndex[h] = []int{7}
	s.addToResolvedPubkeyIndex(7, []string{"cc01", "CC01", "cc01"})
	if rev := s.resolvedPubkeyReverse[7]; !slices.Equal(rev, []uint64{h}) {
		t.Errorf("reverse %x, want [%x]: the dedup must read the tx's own record", rev, h)
	}
	if l := s.resolvedPubkeyIndex[h]; !slices.Equal(l, []int{7, 7}) {
		t.Errorf("forward %v, want [7 7]", l)
	}
	if s.resolvedIndexListReads != 0 {
		t.Errorf("read %d forward entries", s.resolvedIndexListReads)
	}
}

// Evicting a batch reads each affected forward list once, whatever the
// batch's size, and leaves the index the survivors had.
func TestResolvedIndex2002_EvictReadsEachListOnce(t *testing.T) {
	const hot = "aa0000"
	s := growth2002Store(t, growth2002N, hot)
	hotHash := resolvedPubkeyHash(hot)
	for _, batch := range []int{growth2002N / 2, growth2002N / 8, growth2002N / 8} {
		first := s.packets[0].ID
		before := 0
		for _, tx := range s.packets[:batch] {
			for _, h := range s.resolvedPubkeyReverse[tx.ID] {
				if h != hotHash {
					before += len(s.resolvedPubkeyIndex[h])
				}
			}
		}
		before += len(s.resolvedPubkeyIndex[hotHash])
		s.resolvedIndexListReads = 0
		s.mu.Lock()
		if got := s.evictHeadLocked(batch); got != batch {
			t.Fatalf("evicted %d, want %d", got, batch)
		}
		s.mu.Unlock()
		if got := s.resolvedIndexListReads; got > before {
			t.Errorf("evicting %d read %d forward entries, want at most %d (each affected list once)", batch, got, before)
		}
		next := first + batch
		hotList := s.resolvedPubkeyIndex[hotHash]
		if len(hotList) != growth2002N-next+1 || hotList[0] != next {
			t.Fatalf("after evicting to %d: hot list len %d first %v", next, len(hotList), hotList[:1])
		}
		for id := first; id < next; id++ {
			if _, ok := s.resolvedPubkeyReverse[id]; ok {
				t.Fatalf("evicted tx %d keeps its reverse record", id)
			}
			if _, ok := s.resolvedPubkeyIndex[resolvedPubkeyHash(fmt.Sprintf("bb%06d", id-1))]; ok {
				t.Fatalf("evicted tx %d keeps its own relay's list", id)
			}
		}
		if rev := s.resolvedPubkeyReverse[next]; len(rev) != 2 {
			t.Fatalf("survivor %d reverse %x", next, rev)
		}
	}
}

// The batch removal the hash merge uses reads each list once. That
// finishHashMerge calls it with the whole batch is not tested here.
func TestResolvedIndex2002_RemoveBatchReadsEachListOnce(t *testing.T) {
	const hot = "aa0000"
	s := growth2002Store(t, growth2002N, hot)
	gone := map[int]struct{}{}
	for id := 2; id <= growth2002N; id += 2 {
		gone[id] = struct{}{}
	}
	s.resolvedIndexListReads = 0
	s.removeTxsFromResolvedPubkeyIndex(gone)
	// The hot list once, and each removed tx's own one-entry list.
	if want := growth2002N + len(gone); s.resolvedIndexListReads > want {
		t.Errorf("removing %d read %d forward entries, want at most %d", len(gone), s.resolvedIndexListReads, want)
	}
	hotList := s.resolvedPubkeyIndex[resolvedPubkeyHash(hot)]
	if len(hotList) != growth2002N/2 {
		t.Fatalf("hot list len %d", len(hotList))
	}
	for i, id := range hotList {
		if id != 2*i+1 {
			t.Fatalf("hot list[%d] = %d, want %d", i, id, 2*i+1)
		}
	}
	for id := 1; id <= growth2002N; id++ {
		_, removed := gone[id]
		if _, has := s.resolvedPubkeyReverse[id]; has == removed {
			t.Fatalf("tx %d reverse present %v, removed %v", id, has, removed)
		}
	}
}
