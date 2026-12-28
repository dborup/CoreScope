package main

import (
	"fmt"
	"testing"
	"time"
)

// #1725: a second observer's copy of a packet arrives after the store has
// read the packet, carrying an earlier time (since #1370 the ingestor stamps
// copies with its own clock, so this needs that clock to step back; rows
// from before #1370 carry observer times). The ingestor no longer lowers
// transmissions.first_seen for it (cmd/ingestor InsertTransmission, pinned
// by TestInsertTransmissionLateEarlierCopyKeepsFirstSeen1725): it writes the
// copy's observation row only. This test writes that row shape into the
// fixture's SQLite, runs the poll, and compares memory with SQLite for a
// window that starts between the two times, without a restart and after one.
func TestLateEarlierCopyWindowMatchesSQLite1725(t *testing.T) {
	store, base := setupWindowRule1692(t)
	const hash = "middle0000000000" // first heard at base+10m
	firstHeard := base.Add(10 * time.Minute)
	lateCopy := base.Add(8 * time.Minute)
	since := base.Add(9 * time.Minute)

	var txID int
	if err := store.db.conn.QueryRow(`SELECT id FROM transmissions WHERE hash = ?`, hash).Scan(&txID); err != nil {
		t.Fatal(err)
	}
	store.mu.RLock()
	sinceObs := store.maxObsID
	store.mu.RUnlock()
	if _, err := store.db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES ('obs2', 'Observer 2', 'CPH', ?, ?)`,
		lateCopy.Format(time.RFC3339), lateCopy.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	// The second observer's copy, as the ingestor writes it: an observation
	// row with the copy's own time; first_seen is untouched.
	if _, err := store.db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
		VALUES (?, (SELECT rowid FROM observers WHERE id = 'obs2'), 4.0, -95, '["cc"]', ?)`, txID, lateCopy.Unix()); err != nil {
		t.Fatal(err)
	}
	if _, n := store.IngestNewObservations(sinceObs, 100); n <= sinceObs {
		t.Fatal("the poll read no new observation")
	}

	var sqlFirstSeen string
	if err := store.db.conn.QueryRow(`SELECT first_seen FROM transmissions WHERE id = ?`, txID).Scan(&sqlFirstSeen); err != nil {
		t.Fatal(err)
	}
	store.mu.RLock()
	tx := store.byTxID[txID]
	memFirstSeen, memObs := "", 0
	if tx != nil {
		memFirstSeen, memObs = tx.FirstSeen, len(tx.Observations)
	}
	store.mu.RUnlock()
	if memObs != 2 {
		t.Fatalf("store holds %d observations of %s, want both copies", memObs, hash)
	}
	if memFirstSeen != sqlFirstSeen || sqlFirstSeen != firstHeard.Format(time.RFC3339) {
		t.Fatalf("first heard: memory %q, SQLite %q, want both %s", memFirstSeen, sqlFirstSeen, firstHeard.Format(time.RFC3339))
	}

	q := PacketQuery{Since: since.Format(time.RFC3339), Limit: 50, Order: "DESC"}
	if store.windowNeedsSQL(q) {
		t.Fatal("window routed to SQLite: the fixture must keep it in memory")
	}
	sqlFlat, err := store.db.QueryPackets(store.sqlPacketQuery(q))
	if err != nil {
		t.Fatal(err)
	}
	sqlGrouped, err := store.db.QueryGroupedPackets(store.sqlPacketQuery(q))
	if err != nil {
		t.Fatal(err)
	}
	sf, sg := window1692Hashes(sqlFlat), window1692Hashes(sqlGrouped)
	want := "[afteruntil000000 atuntil000000000 beforeuntilreh00 middle0000000000]"
	if fmt.Sprint(sf) != want || fmt.Sprint(sg) != want {
		t.Fatalf("SQLite selects flat %v, grouped %v; want %s (first heard after %s)", sf, sg, want, q.Since)
	}

	check := func(label string, s *PacketStore) {
		t.Helper()
		memFlat, memGrouped := s.queryPacketsInMemory(q, false), s.queryGroupedInMemory(q, false)
		if memFlat == nil || memGrouped == nil {
			t.Fatalf("%s: memory declined the window", label)
		}
		if mf := window1692Hashes(memFlat); fmt.Sprint(mf) != fmt.Sprint(sf) || memFlat.Total != sqlFlat.Total {
			t.Errorf("%s flat: memory %v (total %d), SQLite %v (total %d)", label, mf, memFlat.Total, sf, sqlFlat.Total)
		}
		if mg := window1692Hashes(memGrouped); fmt.Sprint(mg) != fmt.Sprint(sg) || memGrouped.Total != sqlGrouped.Total {
			t.Errorf("%s grouped: memory %v (total %d), SQLite %v (total %d)", label, mg, memGrouped.Total, sg, sqlGrouped.Total)
		}
	}
	check("without a restart", store)

	restarted := NewPacketStore(store.db, nil)
	if err := restarted.Load(); err != nil {
		t.Fatalf("restart Load: %v", err)
	}
	if !restarted.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never became ready after the restart")
	}
	check("after a restart", restarted)
}
