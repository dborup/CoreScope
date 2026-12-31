package main

import (
	"testing"
	"time"
)

// #2016: RefreshRouteMaskChanges runs on every poller tick and took
// PacketStore.mu for writing even when the change log had no new row and
// nothing was parked. A writer waiting on the RWMutex blocks every new
// reader, so on a quiet tick each page request queued behind whatever long
// read-locked pass was running (the analytics recompute after the start-up
// load): seconds for every visitor, for a lock that changed nothing.

// A pass with nothing to merge takes no write lock; a pass with a change row
// takes it once and still applies the mask. Counts lock passes, not time.
func TestRouteMaskChanges_QuietPassTakesNoWriteLock2016(t *testing.T) {
	db := rmChangesDB(t, 0, 0b0001, "100000000000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if n := s.RefreshRouteMaskChanges(); n != 0 {
			t.Fatalf("quiet pass %d changed %d masks", i, n)
		}
	}
	if got := s.routeMaskMergeLocks.Load(); got != 0 {
		t.Fatalf("3 passes with no change row and nothing parked took the store's write lock %d times, want 0", got)
	}

	rmIngestNewBit(t, db, 1, 0b1000, 1, `[]`, "130000000000")
	if n := s.RefreshRouteMaskChanges(); n != 1 {
		t.Fatalf("pass with a change row changed %d masks, want 1", n)
	}
	if got := s.routeMaskMergeLocks.Load(); got != 1 {
		t.Fatalf("pass with a change row took the write lock %d times, want 1", got)
	}
	if n := s.RefreshRouteMaskChanges(); n != 0 || s.routeMaskMergeLocks.Load() != 1 {
		t.Fatalf("quiet pass after the change: changed %d, write locks %d, want 0 and still 1", n, s.routeMaskMergeLocks.Load())
	}
}

// A parked change (its transmission not in the store) still gets its pass
// on a tick without new rows: it must be applied or dropped there.
func TestRouteMaskChanges_ParkedChangeStillMerged2016(t *testing.T) {
	db := rmChangesDB(t, 0, 0b0001, "100000000000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	rmExec(t, db, `INSERT INTO route_mask_changes (transmission_id, route_mask, created_at) VALUES (99, 9, 0)`)
	s.RefreshRouteMaskChanges()
	locks := s.routeMaskMergeLocks.Load()
	s.RefreshRouteMaskChanges()
	if got := s.routeMaskMergeLocks.Load() - locks; got != 1 {
		t.Fatalf("pass with a parked change and no new row took the write lock %d times, want 1", got)
	}
	s.mu.RLock()
	parked := s.routeMaskParked[99]
	s.mu.RUnlock()
	if parked != 9 {
		t.Fatalf("parked mask for tx 99 = %d, want 9 (kept until the transmission is published)", parked)
	}
}

// The visitor's view: a quiet poller tick completes while a long read-locked
// pass holds PacketStore.mu, so it never becomes the waiting writer that
// queues the readers behind that pass. The deadline only detects the block.
func TestRouteMaskChanges_QuietPollerTickRunsBesideReader2016(t *testing.T) {
	db := rmChangesDB(t, 0, 0b0001, "100000000000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	// Load installs the path-hop index in the background, under s.mu.Lock. Still
	// waiting when the reader below holds the lock, it would block the tick's own
	// read locks: that is not the tick's write lock this test is about.
	if !s.WaitIndexesReady(10 * time.Second) {
		t.Fatal("the background index build did not finish")
	}
	poll := newRMPoller(db, s)
	poll.tick() // first tick records the baselines

	s.mu.RLock() // the long analytics pass
	done := make(chan struct{})
	go func() { defer close(done); poll.tick() }()
	select {
	case <-done:
		s.mu.RUnlock()
	case <-time.After(10 * time.Second):
		s.mu.RUnlock()
		<-done
		t.Fatal("a poller tick with nothing new waited for PacketStore.mu while a reader held it: it takes the write lock")
	}
}
