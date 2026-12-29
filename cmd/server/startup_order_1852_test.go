package main

import (
	"testing"
	"time"
)

// #1852 point 3: after a restart the first hash-sizes snapshot (the
// analytics recomputers' synchronous first pass) must already see the
// #807 last-known-advert snapshot. Otherwise, for up to one recompute
// interval, a node whose width is known only from that snapshot (its
// size-declaring advert is older than the store holds; its adverts in the
// store say nothing) is missing from Hash Sizes' default view while its
// node badge already shows the width.
func TestFirstHashSizesSnapshotHasLastKnownAdverts1852(t *testing.T) {
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES ('obs1', 'Obs', 'AAR', ?, '2026-01-01T00:00:00Z')`, now.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen) VALUES (?, 'Remembered', 'repeater', ?, '2026-01-01T00:00:00Z')`,
		ob1788Rep1Byte, now.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	old, recent := now.Add(-72*time.Hour), now.Add(-10*time.Minute)
	// A 1-byte flood advert three days ago (outside the store's 24 h) and a
	// zero-hop direct advert 0x00 ten minutes ago (in the store, no width).
	insertAdvert(t, db, 1, "1101AB00", "st1852old", ob1788Rep1Byte, "Remembered", 1, old.Format(time.RFC3339), old.Unix())
	insertAdvert(t, db, 2, "120000", "st1852new", ob1788Rep1Byte, "Remembered", 2, recent.Format(time.RFC3339), recent.Unix())

	s := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 24})
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	if info := s.GetNodeHashSizeInfo()[ob1788Rep1Byte]; info != nil {
		t.Fatalf("precondition: the store must not know the width, got %+v", info)
	}

	stopLastKnown, stopAnalytics := startLastKnownThenAnalytics(s, &Config{})
	defer stopLastKnown()
	defer stopAnalytics()

	if got := s.LastKnownAdverts()[ob1788Rep1Byte].HashSize; got != 1 {
		t.Fatalf("last-known size = %d, want 1", got)
	}
	// The first snapshot, read before any further pass could run (the
	// default interval is 5 min).
	res := s.GetAnalyticsHashSizes("", "", TimeWindow{})
	if n, ok := oneByteByPK(t, res)[ob1788Rep1Byte]; !ok {
		t.Errorf("first hash-sizes snapshot lacks the node known only from its last-known advert")
	} else if n.Name != "Remembered" {
		t.Errorf("listed as %+v", n)
	}
	if dr, _ := res["distributionByRepeaters"].(map[string]int); dr["1"] != 1 {
		t.Errorf("distributionByRepeaters = %v, want 1:1", dr)
	}
}
