package main

import (
	"slices"
	"testing"
	"time"
)

// #2050 review: what placing the poller's row by first_seen costs.
//
//	go test -run '^$' -bench '_2050$' -benchtime 2s .

const bench2050Packets = 200000

// bench2050List builds n transmissions one second apart, oldest first,
// ending now.
func bench2050List(n int) []*StoreTx {
	end := time.Now().UTC()
	list := make([]*StoreTx, n, n+1)
	for i := range list {
		list[i] = &StoreTx{ID: i + 1, FirstSeen: end.Add(-time.Duration(n-i) * time.Second).Format(time.RFC3339)}
	}
	return list
}

// BenchmarkPacketsTailAdd_2050: the normal case, a row newer than the tail,
// on a 200k store. "append" is the code before the fix.
func BenchmarkPacketsTailAdd_2050(b *testing.B) {
	list := bench2050List(bench2050Packets)
	tx := &StoreTx{ID: bench2050Packets + 1, FirstSeen: time.Now().UTC().Add(time.Second).Format(time.RFC3339)}
	b.Run("append(before)", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			list = append(list[:bench2050Packets], tx)
		}
	})
	b.Run("insertByFirstSeen(after)", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			list = insertByFirstSeen(list[:bench2050Packets], tx)
		}
	})
}

// BenchmarkOutOfOrderInsertUnderLock_2050: one row older than the tail into
// a 200k store, timed with s.mu held as the poller holds it. "head" is the
// worst case (older than every row: all 200k move), "middle" a row half the
// window back, "5minBack" a small skew. The undo runs outside the timer.
func BenchmarkOutOfOrderInsertUnderLock_2050(b *testing.B) {
	store := &PacketStore{packets: bench2050List(bench2050Packets)}
	store.packets = slices.Grow(store.packets, 1)
	at := func(back time.Duration) string { return time.Now().UTC().Add(-back).Format(time.RFC3339) }
	for _, c := range []struct {
		name string
		fs   string
	}{
		{"head", "2000-01-01T00:00:00Z"},
		{"middle", at(bench2050Packets / 2 * time.Second)},
		{"5minBack", at(5 * time.Minute)},
	} {
		tx := &StoreTx{ID: -1, FirstSeen: c.fs}
		b.Run(c.name, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				store.mu.Lock()
				store.packets = insertByFirstSeen(store.packets, tx)
				store.mu.Unlock()
				b.StopTimer()
				store.packets = slices.DeleteFunc(store.packets, func(t *StoreTx) bool { return t == tx })
				b.StartTimer()
			}
		})
	}
}

// BenchmarkHopTallyDrop_2050: the background fill's drop on a full ring,
// for a transmission without a tally (the usual case) and with one.
func BenchmarkHopTallyDrop_2050(b *testing.B) {
	var l liveHopTallies
	for id := 1; id <= liveHopTalliesMax; id++ {
		l.put(id, newHopTally(1))
	}
	b.Run("absent", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			l.drop(-7)
		}
	})
	t := newHopTally(1)
	b.Run("present", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			l.drop(liveHopTalliesMax / 2)
			b.StopTimer()
			l.put(liveHopTalliesMax/2, t)
			b.StartTimer()
		}
	})
}
