package main

import (
	"reflect"
	"testing"
	"time"
)

// #2130: a writer (the DB poller) that asks for the store's lock while the
// repeater relay pass runs gets it long before the pass is done. The pass
// used to walk every observation under the read lock, so the writer waited
// for nearly the whole pass, and Go's RWMutex let no request in meanwhile.
// This asserts on the share of the pass the writer spent waiting (best of
// three passes), not on a time limit: master waits about 90 % of the pass.
func TestRelayPassLetsWriterIn2130(t *testing.T) {
	s, keys := lock2130Store(t, 4000, 20)
	best := 1.0
	var seen writerWait
	for i := 0; i < 3; i++ {
		var snap *repeaterRelaySnapshot
		h := probeLockHold(s, func() { snap = s.computeRepeaterRelaySnapshot(24) })
		if snap.info[keys[1]].RelayCount24h == 0 {
			t.Fatal("fixture gives no relay evidence")
		}
		if share := float64(h.maxWait) / float64(h.total); share < best {
			best, seen = share, h
		}
	}
	t.Logf("longest writer wait %v of a %v pass (%.1f %%)", seen.maxWait, seen.total, 100*best)
	if best > 1.0/3 {
		t.Fatalf("a writer waited %.0f %% of the relay pass for the store lock (%v of %v): the pass holds the lock while it walks the observations",
			100*best, seen.maxWait, seen.total)
	}
}

// #2130: the bulk relay pass gives every key exactly what the per-node pass
// gives (collectRelayEntriesLocked, the reference since #1257), field by
// field, on a store with many transmissions and observations per
// transmission, own reports, adverts and direct routes. The fixture's
// times keep every window's answer independent of when each pass reads the
// clock.
func TestRelaySnapshotMatchesPerNodePass2130(t *testing.T) {
	s, keys := lock2130Store(t, 3000, 12)
	snap := s.computeRepeaterRelaySnapshot(24)
	metadata := s.snapshotPathNodes()
	now := time.Now().UTC()
	s.mu.RLock()
	defer s.mu.RUnlock()
	checked, relaying := 0, 0
	for key, got := range snap.info {
		want := computeRelayInfoFromEntriesAt(s.collectRelayEntriesLocked(key, metadata), 24, now)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("key %s:\n bulk     %+v\n per-node %+v", key, got, want)
		}
		checked++
		if got.RelayCount24h > 0 {
			relaying++
		}
	}
	for _, k := range keys[:50] {
		if _, ok := snap.info[k]; !ok {
			t.Fatalf("no relay info for repeater %s", k[:8])
		}
	}
	if relaying < 1000 {
		t.Fatalf("only %d of %d keys relay in 24 h: the fixture does not exercise the pass", relaying, checked)
	}
	if len(snap.relayObservers) == 0 || len(snap.relayObservers[keys[0]]) == 0 {
		t.Fatal("no observers saw the reporters relay")
	}
}
