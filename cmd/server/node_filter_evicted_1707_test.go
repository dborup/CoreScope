package main

import (
	"slices"
	"sync/atomic"
	"testing"
	"time"
)

// #1707: since #1672 SQLite's node filter selects the packets memory's
// byNode lists (sender, ANON_REQ srcPubKey, resolved relay), so a node=
// query whose window reaches the evicted range is read from SQLite like
// every other query, flat and grouped, instead of answering from memory
// with the evicted packets missing.

// nf1707Since is a window that starts between the first and the second
// fixture packet: after the oldest loaded packet (so only eviction can send
// it to SQLite) and before the evicted ones.
func nf1707Since(t *testing.T, s *PacketStore) string {
	t.Helper()
	s.mu.RLock()
	oldest := s.oldestLoaded
	s.mu.RUnlock()
	at, err := time.Parse(time.RFC3339, oldest)
	if err != nil {
		t.Fatalf("oldestLoaded %q: %v", oldest, err)
	}
	return at.Add(30 * time.Second).UTC().Format(time.RFC3339)
}

// With the four oldest packets evicted, node= gives the same packets as a
// store that never evicted, for a sender, an ANON_REQ sender and two
// relays, flat and grouped, and the answer is complete (not partial).
func TestNodeFilterEvictedMatchesNeverEvicted1707(t *testing.T) {
	full, _ := setupNodeFilter1672(t)
	evicted, _ := setupNodeFilter1672(t)
	since := nf1707Since(t, evicted)
	evict1533(t, evicted, 4)

	for _, pk := range []string{nf1672Sender, nf1672Anon, nf1672Relay, nf1672Late} {
		q := PacketQuery{Node: pk, Since: since, Limit: 100}
		if !evicted.windowNeedsSQL(q) {
			t.Fatalf("N%s: windowNeedsSQL = false, want true: the window reaches the evicted range", pk[:4])
		}
		for _, mode := range []struct {
			name string
			run  func(*PacketStore, PacketQuery) *PacketResult
		}{
			{"flat", (*PacketStore).QueryPackets},
			{"grouped", (*PacketStore).QueryGroupedPackets},
		} {
			label := "N" + pk[:4] + " " + mode.name
			want := nf1672Hashes(t, label+" never evicted", mode.run(full, q))
			before := atomic.LoadInt64(&evicted.queryCount) // counts in-memory answers only
			r := mode.run(evicted, q)
			got := nf1672Hashes(t, label+" evicted", r)
			if atomic.LoadInt64(&evicted.queryCount) != before {
				t.Errorf("%s: answered from memory, want SQLite", label)
			}
			if !slices.Equal(got, want) {
				t.Errorf("%s: evicted store %v, never-evicted store %v", label, got, want)
			}
			if r.Partial {
				t.Errorf("%s: partial = true, want a complete SQLite answer", label)
			}
		}
	}
	// The fixture must make the comparison mean something: an evicted
	// packet is among the answers (sender's advert, id 1, is before since;
	// the relays' packets 3 and 4 are evicted).
	if got := nf1672Hashes(t, "relay", evicted.QueryPackets(PacketQuery{Node: nf1672Late, Since: since, Limit: 100})); !slices.Equal(got, []string{"1672000000000003", "1672000000000004"}) {
		t.Fatalf("N%s: %v, want the two evicted packets it relayed", nf1672Late[:4], got)
	}
}

// When SQLite cannot be read, a node= query reaching the evicted range is
// answered from memory and still says it is partial, flat and grouped.
func TestNodeFilterEvictedSQLFailureIsPartial1707(t *testing.T) {
	s, db := setupNodeFilter1672(t)
	since := nf1707Since(t, s)
	evict1533(t, s, 3) // packets 1..3; packet 4 (relayed by nf1672Late) stays
	if _, err := db.conn.Exec(`ALTER TABLE transmissions RENAME TO transmissions_gone_1707`); err != nil {
		t.Fatal(err)
	}
	q := PacketQuery{Node: nf1672Late, Since: since, Limit: 100}
	for name, r := range map[string]*PacketResult{
		"flat":    s.QueryPackets(q),
		"grouped": s.QueryGroupedPackets(q),
	} {
		if got := nf1672Hashes(t, name, r); !slices.Equal(got, []string{"1672000000000004"}) {
			t.Errorf("%s: %v, want the packet memory still holds", name, got)
		}
		if !r.Partial {
			t.Errorf("%s: partial = false, want true (packet 3 is evicted and SQLite failed)", name)
		}
	}
}

// The in-memory reads' re-check under s.mu now refuses a node= query whose
// window reaches the evicted range, as it refuses any other, so the caller
// reads SQLite; a known gap (SQLite failed) is still answered, partial.
func TestNodeFilterInMemoryReadRefusedAfterEviction1707(t *testing.T) {
	s, _ := setupNodeFilter1672(t)
	q := PacketQuery{Node: nf1672Late, Since: nf1707Since(t, s), Limit: 100}
	evict1533(t, s, 3)
	if r := s.queryPacketsInMemory(q, false); r != nil {
		t.Errorf("flat: %+v, want nil (read SQLite)", r)
	}
	if r := s.queryGroupedInMemory(q, false); r != nil {
		t.Errorf("grouped: %+v, want nil (read SQLite)", r)
	}
	if r := s.queryPacketsInMemory(q, true); r == nil || r.Total != 1 || !r.Partial {
		t.Errorf("flat known gap: %+v, want 1 packet, partial", r)
	}
	if r := s.queryGroupedInMemory(q, true); r == nil || r.Total != 1 || !r.Partial {
		t.Errorf("grouped known gap: %+v, want 1 packet, partial", r)
	}
}
