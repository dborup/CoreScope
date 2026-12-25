package main

import (
	"fmt"
	"sort"
	"testing"
	"time"
)

// #1692: since/until select a packet by its first time heard (Rule B), from
// memory and from SQLite alike. A packet first heard before the window and
// heard again inside it is in neither answer, so the list does not change
// when a window moves from one source to the other.

// window1692Packet is one transmission of the fixture: its first time heard
// and the times it was heard (the first of them is firstSeen).
type window1692Packet struct {
	hash      string
	firstSeen time.Time
	heardMore []time.Time
}

// setupWindowRule1692 writes packets on each border of the window
// [since, until] = [base, base+20m] into SQLite and loads a store from it.
func setupWindowRule1692(t *testing.T) (*PacketStore, time.Time) {
	t.Helper()
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	base := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	until := base.Add(20 * time.Minute)
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES ('obs1', 'Observer 1', 'CPH', ?, ?)`,
		base.Format(time.RFC3339), base.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	packets := []window1692Packet{
		// Keeps every window below inside memory (oldestLoaded).
		{"anchor0000000000", base.Add(-30 * time.Minute), nil},
		{"beforesincereh00", base.Add(-time.Second), []time.Time{base.Add(2 * time.Minute)}},
		{"atsince000000000", base, nil},
		{"aftersince000000", base.Add(time.Second), nil},
		{"middle0000000000", base.Add(10 * time.Minute), nil},
		{"beforeuntilreh00", until.Add(-time.Second), []time.Time{until.Add(2 * time.Minute)}},
		{"atuntil000000000", until, nil},
		{"afteruntil000000", until.Add(time.Second), nil},
	}
	for i, p := range packets {
		if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES ('AABB', ?, ?, 1, 4, '{}')`, p.hash, p.firstSeen.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
		for _, at := range append([]time.Time{p.firstSeen}, p.heardMore...) {
			if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
				VALUES (?, 1, 5.0, -90, ?, ?)`, i+1, fmt.Sprintf(`["%02x"]`, at.Unix()%256), at.Unix()); err != nil {
				t.Fatal(err)
			}
		}
	}
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatalf("store.Load: %v", err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never became ready")
	}
	return store, base
}

func window1692Hashes(r *PacketResult) []string {
	out := make([]string, 0, len(r.Packets))
	for _, p := range r.Packets {
		h, _ := p["hash"].(string)
		out = append(out, h)
	}
	sort.Strings(out)
	return out
}

// The same window gives the same packets from memory and from SQLite, flat
// and grouped, for packets on each border, and those are the packets first
// heard inside the window.
func TestWindowRuleMemoryMatchesSQLite1692(t *testing.T) {
	store, base := setupWindowRule1692(t)
	until := base.Add(20 * time.Minute)
	sec := func(t time.Time) string { return t.Format(time.RFC3339) }
	// The browser sends toISOString(): milliseconds, "Z".
	ms := func(t time.Time) string { return t.Format("2006-01-02T15:04:05.000Z") }
	nano := func(t time.Time) string { return t.Format(time.RFC3339Nano) }
	for _, tc := range []struct {
		name string
		q    PacketQuery
		want string // sorted hashes; "" = only check memory against SQLite
	}{
		{"since", PacketQuery{Since: sec(base)},
			"[aftersince000000 afteruntil000000 atuntil000000000 beforeuntilreh00 middle0000000000]"},
		{"until", PacketQuery{Until: sec(until)},
			"[aftersince000000 anchor0000000000 atsince000000000 beforesincereh00 beforeuntilreh00 middle0000000000]"},
		{"since and until", PacketQuery{Since: sec(base), Until: sec(until)},
			"[aftersince000000 beforeuntilreh00 middle0000000000]"},
		{"since in milliseconds", PacketQuery{Since: ms(base)}, ""},
		{"until in milliseconds", PacketQuery{Until: ms(until)}, ""},
		{"sub-second since", PacketQuery{Since: nano(base.Add(500 * time.Millisecond))}, ""},
		{"sub-second until", PacketQuery{Until: nano(until.Add(500 * time.Millisecond))}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := tc.q
			q.Limit, q.Order = 50, "DESC"
			if store.windowNeedsSQL(q) {
				t.Fatal("window routed to SQLite: the fixture must keep it in memory")
			}
			memFlat := store.queryPacketsInMemory(q, false)
			memGrouped := store.queryGroupedInMemory(q, false)
			if memFlat == nil || memGrouped == nil {
				t.Fatal("memory declined the window")
			}
			sqlFlat, err := store.db.QueryPackets(store.sqlPacketQuery(q))
			if err != nil {
				t.Fatal(err)
			}
			sqlGrouped, err := store.db.QueryGroupedPackets(store.sqlPacketQuery(q))
			if err != nil {
				t.Fatal(err)
			}
			mf, mg := window1692Hashes(memFlat), window1692Hashes(memGrouped)
			sf, sg := window1692Hashes(sqlFlat), window1692Hashes(sqlGrouped)
			if fmt.Sprint(mf) != fmt.Sprint(sf) || memFlat.Total != sqlFlat.Total {
				t.Errorf("flat: memory %v (total %d), SQLite %v (total %d)", mf, memFlat.Total, sf, sqlFlat.Total)
			}
			if fmt.Sprint(mg) != fmt.Sprint(sg) || memGrouped.Total != sqlGrouped.Total {
				t.Errorf("grouped: memory %v (total %d), SQLite %v (total %d)", mg, memGrouped.Total, sg, sqlGrouped.Total)
			}
			if tc.want != "" && fmt.Sprint(sf) != tc.want {
				t.Errorf("SQLite selects %v, want the packets first heard in the window %s", sf, tc.want)
			}
		})
	}
}

// The routing to SQLite still never misses evicted packets: a packet that
// eviction removed is heard again after eviction, inside a window that does
// not reach the eviction edge. The window stays in memory, and SQLite gives
// the same packets, because both select by the first time heard and that
// is before the edge. The poll drops the observation (its transmission is
// not in memory), as before.
func TestEvictedReheardPacketWindowMatchesSQLite1692(t *testing.T) {
	_, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7) // ids 1..7, the newest first heard at base+5m
	store.mu.RLock()
	sinceObs := store.maxObsID
	store.mu.RUnlock()
	// Evicted transmission 3 (first heard at base+1m) is heard again at base+8m.
	if _, err := store.db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
		VALUES (3, 5, 5.0, -90, '["bb"]', ?)`, base.Add(8*time.Minute).Unix()); err != nil {
		t.Fatal(err)
	}
	store.IngestNewObservations(sinceObs, 100)

	for _, since := range []time.Time{base.Add(5*time.Minute + 30*time.Second), base.Add(7 * time.Minute)} {
		q := PacketQuery{Since: since.Format(time.RFC3339), Limit: 50, Order: "DESC"}
		if store.windowNeedsSQL(q) {
			t.Fatalf("since=%s routed to SQLite: it is after the eviction edge", q.Since)
		}
		sqlFlat, err := store.db.QueryPackets(q)
		if err != nil {
			t.Fatal(err)
		}
		sqlGrouped, err := store.db.QueryGroupedPackets(q)
		if err != nil {
			t.Fatal(err)
		}
		flat, grouped := store.QueryPackets(q), store.QueryGroupedPackets(q)
		if a, b := window1692Hashes(flat), window1692Hashes(sqlFlat); fmt.Sprint(a) != fmt.Sprint(b) {
			t.Errorf("since=%s flat: store %v, SQLite %v", q.Since, a, b)
		}
		if a, b := window1692Hashes(grouped), window1692Hashes(sqlGrouped); fmt.Sprint(a) != fmt.Sprint(b) {
			t.Errorf("since=%s grouped: store %v, SQLite %v", q.Since, a, b)
		}
	}
}
