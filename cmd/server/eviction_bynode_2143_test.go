package main

import (
	"math/rand"
	"reflect"
	"slices"
	"testing"
	"time"
)

// #2143: eviction removed its transmissions from byNode by reading every
// entry of every node's list (about 18 million on a store of 440,000
// transmissions) under the write lock, every minute, to evict a few dozen.
// It now finds the evicted transmissions' nodes through nodeTxIDs and reads
// each such list from its head until it found them. The tests count the
// entries read (evictNodeReads), not the clock.

// evictStore2143 is the #2130 fixture plus two content-hash merges, one of
// which moves the survivor's first_seen back so its lists are re-sorted.
// With late, it then adds entries that are not in arrival order: late
// receptions of old transmissions through new relays (appended to those
// relays' lists after newer entries) and the oldest transmissions indexed
// again under another node (as an older chunk of the background load is
// appended late). They come after the merges, which re-sort every list.
func evictStore2143(t *testing.T, n int, late bool) *lock2130Builder {
	t.Helper()
	b := lock2130StoreBuilder(t, n, 6)
	s := b.s
	s.mu.Lock()
	defer s.mu.Unlock()
	at := time.Now().Add(-30 * time.Minute)
	for i, back := range []time.Duration{time.Minute, -3 * time.Hour} {
		w := b.addTx(at.Add(time.Duration(i)*time.Minute), 4)
		mergeInto(t, s, w, b.addTx(at.Add(back), 2))
	}
	if !late {
		return b
	}
	for j := 0; j < 10; j++ {
		tx := s.packets[j*7] // old: among the first evicted
		for _, r := range b.pool[5+j*6].relays {
			s.addToByNode(tx, b.keys[(r+j)%len(b.keys)])
		}
	}
	for _, tx := range s.packets[:30] {
		s.addToByNode(tx, b.keys[len(b.keys)-1])
	}
	return b
}

// evictMemberships2143 counts the byNode entries of the n oldest
// transmissions; caller holds s.mu.
func evictMemberships2143(s *PacketStore, n int) int {
	m := 0
	for _, set := range s.nodeTxIDs {
		for _, tx := range s.packets[:n] {
			if set.has(tx) {
				m++
			}
		}
	}
	return m
}

// byNodeWithout2143 is the oracle: every byNode list without the evicted
// transmissions, in its order, and the ID sets that must remain; caller
// holds s.mu.
func byNodeWithout2143(s *PacketStore, evicted map[*StoreTx]bool) (map[string][]int, map[string][]int) {
	lists, sets := map[string][]int{}, map[string][]int{}
	for k, l := range s.byNode {
		for _, tx := range l {
			if !evicted[tx] {
				lists[k] = append(lists[k], tx.ID)
				sets[k] = append(sets[k], tx.ID)
			}
		}
		slices.Sort(sets[k])
	}
	return lists, sets
}

func byNodeState2143(s *PacketStore) (map[string][]int, map[string][]int) {
	lists, sets := map[string][]int{}, map[string][]int{}
	for k, l := range s.byNode {
		for _, tx := range l {
			lists[k] = append(lists[k], tx.ID)
		}
	}
	for k, set := range s.nodeTxIDs {
		set.any(func(id int) bool { sets[k] = append(sets[k], id); return false })
		slices.Sort(sets[k])
	}
	return lists, sets
}

// evictReads2143 evicts the evict oldest transmissions and returns the
// byNode entries read, the evicted memberships, the entries of the lists
// that hold one of them after a newer entry (what reading up to a late
// entry can cost), and all entries.
func evictReads2143(t *testing.T, s *PacketStore, evict int, cow bool) (reads, members, lateLists, entries int) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	members = evictMemberships2143(s, evict)
	evicted := map[*StoreTx]bool{}
	for _, tx := range s.packets[:evict] {
		evicted[tx] = true
	}
	for _, l := range s.byNode {
		entries += len(l)
		kept := false
		for _, tx := range l {
			if !evicted[tx] {
				kept = true
			} else if kept {
				lateLists += len(l)
				break
			}
		}
	}
	if cow {
		s.indexReaders.Add(1)
		defer s.indexReaders.Add(-1)
	}
	if got := s.evictHeadLocked(evict); got != evict {
		t.Fatalf("evicted %d, want %d", got, evict)
	}
	return s.evictNodeReads, members, lateLists, entries
}

// A one-minute pass reads the byNode entries of what it evicts, not the
// store's: exactly its memberships when the lists are in arrival order, at
// 8,000 and at 24,000 transmissions. With late entries it reads on to them,
// at most the lists they are in. Fails when eviction sweeps every list.
func TestEvictionByNodeReadsFollowEvicted2143(t *testing.T) {
	const evict = 40
	for _, cow := range []bool{false, true} {
		for _, n := range []int{8000, 24000} {
			reads, members, late, entries := evictReads2143(t, evictStore2143(t, n, false).s, evict, cow)
			if late != 0 {
				t.Fatalf("n=%d: the in-order store has late entries", n)
			}
			if reads != members {
				t.Fatalf("cow=%v n=%d: read %d byNode entries of %d to evict %d memberships", cow, n, reads, entries, members)
			}
			reads, members, late, entries = evictReads2143(t, evictStore2143(t, n, true).s, evict, cow)
			if late == 0 {
				t.Fatalf("n=%d: the store has no late entries", n)
			}
			if reads > members+late || reads >= entries/4 {
				t.Fatalf("cow=%v n=%d with late entries: read %d byNode entries of %d (%d memberships, %d in lists with a late one)", cow, n, reads, entries, members, late)
			}
		}
	}
}

// byNode and nodeTxIDs after eviction are the lists without the evicted
// transmissions, in their order, for a one-minute pass and for a large
// batch (which keeps the sweep), in place and while a pass reads copied
// lists (copy-on-write: the copied lists stay as they were).
func TestEvictionByNodeSameIndex2143(t *testing.T) {
	for _, evict := range []int{40, 3000} {
		for _, cow := range []bool{false, true} {
			b := evictStore2143(t, 8000, true)
			s := b.s
			s.mu.Lock()
			entries := 0
			for _, l := range s.byNode {
				entries += len(l)
			}
			evicted := map[*StoreTx]bool{}
			for _, tx := range s.packets[:evict] {
				evicted[tx] = true
			}
			wantLists, wantSets := byNodeWithout2143(s, evicted)
			var held heldIndex
			if cow {
				held = holdIndex(s.byNode)
				s.indexReaders.Add(1)
			}
			s.evictHeadLocked(evict)
			if cow {
				held.unchanged(t, "eviction")
				s.indexReaders.Add(-1)
			}
			gotLists, gotSets := byNodeState2143(s)
			reads := s.evictNodeReads
			s.mu.Unlock()
			// Which path ran: the sweep reads every entry.
			if sweep := evict*len(wantLists) >= entries; sweep != (reads == entries) {
				t.Fatalf("evict=%d: read %d of %d entries, want the sweep: %v", evict, reads, entries, sweep)
			}
			if !reflect.DeepEqual(gotLists, wantLists) {
				t.Fatalf("evict=%d cow=%v: byNode is not the lists without the evicted transmissions", evict, cow)
			}
			if !reflect.DeepEqual(gotSets, wantSets) {
				t.Fatalf("evict=%d cow=%v: nodeTxIDs does not match byNode", evict, cow)
			}
		}
	}
}

// deleteFirstNCounted removes what slices.DeleteFunc removes, in order, in
// place and with copy-on-write (which leaves its input untouched), and
// counts the entries it read: wherever the entries are, and when the count
// it is given is too large.
func TestDeleteFirstNCountedCopyOnWrite2143(t *testing.T) {
	rng := rand.New(rand.NewSource(2143))
	for trial := 0; trial < 2000; trial++ {
		n := rng.Intn(30)
		list := make([]*StoreTx, n)
		del := map[*StoreTx]bool{}
		count := 0
		for i := range list {
			list[i] = &StoreTx{ID: i}
			if (trial%3 == 0 && i < n/3) || (trial%3 != 0 && rng.Intn(3) == 0) {
				del[list[i]] = true
				count++
			}
		}
		claimed := count
		if trial%5 == 0 {
			claimed += 1 + rng.Intn(3)
		}
		want := slices.DeleteFunc(slices.Clone(list), func(tx *StoreTx) bool { return del[tx] })
		for _, cow := range []bool{false, true} {
			in := slices.Clone(list)
			reads := 0
			got := deleteFirstNCounted(in, claimed, cow, &reads, func(tx *StoreTx) bool { return del[tx] })
			if !slices.Equal(got, want) {
				t.Fatalf("trial %d cow=%v: wrong result", trial, cow)
			}
			if cow && !slices.Equal(in, list) {
				t.Fatalf("trial %d: copy-on-write changed its input", trial)
			}
			if reads > len(list) || (claimed == count && count > 0 && reads < count) {
				t.Fatalf("trial %d cow=%v: %d reads of %d entries for %d removals", trial, cow, reads, len(list), count)
			}
		}
	}
}
