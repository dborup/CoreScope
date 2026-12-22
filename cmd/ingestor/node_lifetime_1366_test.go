package main

import (
	"database/sql"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func lifetimeStore1366(t testing.TB) *Store {
	s := newTestStore(t)
	s.WaitForAsyncMigrations()
	return s
}

func seedLifetime1366(t testing.TB, s *Store, pk string, first, count interface{}) {
	t.Helper()
	if _, err := s.db.Exec(`INSERT INTO inactive_nodes(public_key,name,role,last_seen,first_seen,advert_count,foreign_advert)
		VALUES (?, 'Archived', 'companion', '2019-01-01T00:00:00Z', ?, ?, 1)`, pk, first, count); err != nil {
		t.Fatal(err)
	}
}

func assertLifetime1366(t testing.TB, s *Store, pk, wantFirst string, wantCount int64) {
	t.Helper()
	var first string
	var count int64
	if err := s.db.QueryRow(`SELECT first_seen,advert_count FROM nodes WHERE public_key=?`, pk).Scan(&first, &count); err != nil {
		t.Fatal(err)
	}
	if first != wantFirst || count != wantCount {
		t.Errorf("lifetime = (%q,%d), want (%q,%d)", first, count, wantFirst, wantCount)
	}
}

func TestNodeLifetimeArchiveReturn1366(t *testing.T) {
	for _, kind := range []string{"node", "advert", "copy"} {
		t.Run(kind, func(t *testing.T) {
			s := lifetimeStore1366(t)
			seedLifetime1366(t, s, "lifetime", "2018-01-01T00:00:00Z", 41)
			lat, lon := 55.0, 10.0
			var err error
			if kind == "node" {
				err = s.UpsertNode("lifetime", "Returning", "repeater", &lat, &lon, "2026-01-01T00:00:00Z")
			} else {
				_, err = s.UpsertAdvertNode("lifetime", "Returning", "repeater", &lat, &lon, "2026-01-01T00:00:00Z", 1, kind != "copy")
			}
			if err != nil {
				t.Fatal(err)
			}
			assertLifetime1366(t, s, "lifetime", "2018-01-01T00:00:00Z", 41)
			var name, role string
			var gotLat, gotLon float64
			var foreign, archiveCount int
			if err := s.db.QueryRow(`SELECT name,role,lat,lon,foreign_advert FROM nodes WHERE public_key='lifetime'`).Scan(&name, &role, &gotLat, &gotLon, &foreign); err != nil {
				t.Fatal(err)
			}
			if name != "Returning" || role != "repeater" || gotLat != lat || gotLon != lon || foreign != 0 {
				t.Fatalf("resurrection changed existing identity/position/foreign semantics")
			}
			if err := s.db.QueryRow(`SELECT advert_count FROM inactive_nodes WHERE public_key='lifetime'`).Scan(&archiveCount); err != nil || archiveCount != 41 {
				t.Fatalf("archive changed: count=%d err=%v", archiveCount, err)
			}
		})
	}
}

func TestNodeLifetimeChronologyAndLegacy1366(t *testing.T) {
	for _, tc := range []struct {
		name            string
		archive, count  interface{}
		incoming, first string
		wantCount       int64
	}{
		{"offset earlier archive", "2026-01-01T00:15:00+02:00", 5, "2025-12-31T23:00:00Z", "2026-01-01T00:15:00+02:00", 5},
		{"earlier incoming", "2026-01-01T00:00:00Z", 5, "2025-12-31T23:59:59Z", "2025-12-31T23:59:59Z", 5},
		{"nanosecond earlier archive", "2026-01-01T00:00:00.000000001Z", 5, "2026-01-01T00:00:00.000000002Z", "2026-01-01T00:00:00.000000001Z", 5},
		{"equal instants", "2026-01-01T01:00:00+01:00", 5, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", 5},
		{"null", nil, nil, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", 0},
		{"empty", "", 0, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", 0},
		{"invalid calendar", "2026-02-31T00:00:00Z", 5, "2026-03-04T00:00:00Z", "2026-03-04T00:00:00Z", 5},
		{"invalid archive", "not-a-date", 5, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", 5},
		{"invalid incoming", "2020-01-01T00:00:00Z", 5, "not-a-date", "2020-01-01T00:00:00Z", 5},
		{"negative count", "2020-01-01T00:00:00Z", -3, "2026-01-01T00:00:00Z", "2020-01-01T00:00:00Z", 0},
		{"fractional count", "2020-01-01T00:00:00Z", 1.5, "2026-01-01T00:00:00Z", "2020-01-01T00:00:00Z", 0},
		{"malformed count", "2020-01-01T00:00:00Z", "12x", "2026-01-01T00:00:00Z", "2020-01-01T00:00:00Z", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := lifetimeStore1366(t)
			seedLifetime1366(t, s, "legacy", tc.archive, tc.count)
			if err := s.UpsertNode("legacy", "Return", "repeater", nil, nil, tc.incoming); err != nil {
				t.Fatal(err)
			}
			assertLifetime1366(t, s, "legacy", tc.first, tc.wantCount)
		})
	}
	t.Run("both timestamps invalid use ingest time", func(t *testing.T) {
		s := lifetimeStore1366(t)
		seedLifetime1366(t, s, "invalid", "2026-02-31T00:00:00Z", nil)
		before := time.Now().UTC().Truncate(time.Second)
		if err := s.UpsertNode("invalid", "Return", "repeater", nil, nil, "bad"); err != nil {
			t.Fatal(err)
		}
		var first string
		if err := s.db.QueryRow(`SELECT first_seen FROM nodes WHERE public_key='invalid'`).Scan(&first); err != nil {
			t.Fatal(err)
		}
		got, err := time.Parse(time.RFC3339Nano, first)
		if err != nil || got.Before(before) || got.After(time.Now()) || !strings.HasSuffix(first, "Z") {
			t.Fatalf("invalid fallback first_seen=%q err=%v", first, err)
		}
	})
}

func TestNodeLifetimeThreeCyclesAndDuplicate1366(t *testing.T) {
	s := lifetimeStore1366(t)
	const first = "2018-01-01T00:00:00Z"
	seedLifetime1366(t, s, "cycles", first, 7)
	for cycle := 0; cycle < 3; cycle++ {
		for copyNo := 0; copyNo < 2; copyNo++ {
			isNew, err := s.InsertTransmission(&PacketData{Hash: fmt.Sprintf("cycle-%d", cycle), RawHex: "1100", PayloadType: PayloadADVERT, RouteType: RouteFlood, ObserverID: "obs1366", Timestamp: "2020-01-01T00:00:00Z", PathJSON: "[]", DecodedJSON: `{"type":"ADVERT"}`})
			if err != nil || isNew != (copyNo == 0) {
				t.Fatalf("cycle %d copy %d: isNew=%v err=%v", cycle, copyNo, isNew, err)
			}
			if _, err := s.UpsertAdvertNode("cycles", "Return", "repeater", nil, nil, "2020-01-01T00:00:00Z", uint32(cycle+1), isNew); err != nil {
				t.Fatal(err)
			}
			if isNew {
				if err := s.IncrementAdvertCount("cycles"); err != nil {
					t.Fatal(err)
				}
			}
			assertLifetime1366(t, s, "cycles", first, int64(8+cycle))
		}
		if moved, err := s.MoveStaleNodes(7); err != nil || moved != 1 {
			t.Fatalf("archive cycle %d: moved=%d err=%v", cycle, moved, err)
		}
	}
}

func TestNodeLifetimeActiveOverlapAndFailure1366(t *testing.T) {
	s := lifetimeStore1366(t)
	const first = "2020-01-01T00:00:00Z"
	if err := s.UpsertNode("active", "Active", "repeater", nil, nil, first); err != nil {
		t.Fatal(err)
	}
	if err := s.IncrementAdvertCount("active"); err != nil {
		t.Fatal(err)
	}
	seedLifetime1366(t, s, "active", "invalid", "garbage")
	for i := 0; i < 3; i++ {
		if err := s.UpsertNode("active", "Active", "repeater", nil, nil, first); err != nil {
			t.Fatal(err)
		}
		assertLifetime1366(t, s, "active", first, 1)
	}
	seedLifetime1366(t, s, "fail", first, 31)
	if _, err := s.db.Exec(`CREATE TRIGGER fail_return1366 BEFORE INSERT ON nodes WHEN NEW.public_key='fail' BEGIN SELECT RAISE(ABORT,'test failure'); END`); err != nil {
		t.Fatal(err)
	}
	errors, upserts := s.Stats.WriteErrors.Load(), s.Stats.NodeUpserts.Load()
	if err := s.UpsertNode("fail", "Return", "repeater", nil, nil, "2026-01-01T00:00:00Z"); err == nil {
		t.Fatal("injected INSERT failure succeeded")
	}
	if s.Stats.WriteErrors.Load() != errors+1 || s.Stats.NodeUpserts.Load() != upserts {
		t.Fatal("failed return must record one error and no successful upsert")
	}
	var active int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM nodes WHERE public_key='fail'`).Scan(&active); err != nil || active != 0 {
		t.Fatalf("partial active lifetime: %d %v", active, err)
	}
	var count sql.NullInt64
	if err := s.db.QueryRow(`SELECT advert_count FROM inactive_nodes WHERE public_key='fail'`).Scan(&count); err != nil || !count.Valid || count.Int64 != 31 {
		t.Fatalf("archive mutated on failure: %v %v", count, err)
	}
	if _, err := s.db.Exec(`DROP TRIGGER fail_return1366`); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertNode("fail", "Return", "repeater", nil, nil, "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("failed insert left connection unusable: %v", err)
	}
	assertLifetime1366(t, s, "fail", first, 31)
}

func TestNodeLifetimeUnchangedActiveAndRacedInsert1366(t *testing.T) {
	s := lifetimeStore1366(t)
	const first = "2020-01-01T00:00:00Z"
	if err := s.UpsertNode("active", "Active", "repeater", nil, nil, first); err != nil {
		t.Fatal(err)
	}
	if err := s.IncrementAdvertCount("active"); err != nil {
		t.Fatal(err)
	}
	seedLifetime1366(t, s, "active", "2018-01-01T00:00:00Z", 100)
	// This is the real slow-path statement when another creator wins after
	// the zero-row UPDATE but before BEGIN. Its conflict must not inherit.
	if err := s.insertNodeWithLifetime("active", "Active", "repeater", nil, nil, first, first, "Active", "repeater", nil, nil); err != nil {
		t.Fatal(err)
	}
	assertLifetime1366(t, s, "active", first, 1)
	// Removing the archive table proves SQLite's unchanged-row UPDATE
	// reports a match: an accidental zero would enter the failing read path.
	if _, err := s.db.Exec(`DROP TABLE inactive_nodes`); err != nil {
		t.Fatal(err)
	}
	before := s.Stats.NodeUpserts.Load()
	for i := 0; i < 3; i++ {
		if err := s.UpsertNode("active", "Active", "repeater", nil, nil, first); err != nil {
			t.Fatalf("unchanged active row read archive: %v", err)
		}
	}
	if s.Stats.NodeUpserts.Load() != before+3 {
		t.Fatal("active updates were not counted exactly once")
	}
	assertLifetime1366(t, s, "active", first, 1)
}

func TestNodeLifetimeRetainedCopyReturnsFirst1366(t *testing.T) {
	s := lifetimeStore1366(t)
	const first = "2018-01-01T00:00:00Z"
	pkt := &PacketData{Hash: "retained-advert", RawHex: "1100", PayloadType: PayloadADVERT, RouteType: RouteFlood, ObserverID: "obs1366", Timestamp: "2020-01-01T00:00:00Z", PathJSON: "[]", DecodedJSON: `{"type":"ADVERT"}`}
	if fresh, err := s.InsertTransmission(pkt); err != nil || !fresh {
		t.Fatalf("seed transmission: new=%v err=%v", fresh, err)
	}
	seedLifetime1366(t, s, "returned-copy", first, 12)
	if err := s.UpdateNodeDefaultScopeConfirmed("returned-copy", "dk", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
	for _, hash := range []string{"retained-advert", "new-advert", "new-advert"} {
		pkt.Hash = hash
		fresh, err := s.InsertTransmission(pkt)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.UpsertAdvertNode("returned-copy", "Return", "repeater", nil, nil, "2020-01-01T00:00:00Z", 2, fresh); err != nil {
			t.Fatal(err)
		}
		if fresh {
			if err := s.IncrementAdvertCount("returned-copy"); err != nil {
				t.Fatal(err)
			}
		}
		want := int64(13)
		if hash == "retained-advert" {
			want = 12
		}
		assertLifetime1366(t, s, "returned-copy", first, want)
	}
	// Lifetime inheritance must not copy scope confirmation into the new
	// active row, or erase the archived confirmation's inference barrier.
	if err := s.UpdateNodeDefaultScope("returned-copy", "#eu"); err != nil {
		t.Fatal(err)
	}
	if scope, at := defaultScopeConfirmed(t, s, "returned-copy"); scope.Valid || at.Valid {
		t.Fatalf("archived scope was inherited or inference bypassed barrier: %v %v", scope, at)
	}
	if scope, at := defaultScopeConfirmedInactive(t, s, "returned-copy"); scope.String != "#dk" || !at.Valid {
		t.Fatal("archived confirmation changed")
	}
}

func TestNodeLifetimeConcurrentReturn1366(t *testing.T) {
	s := lifetimeStore1366(t)
	seedLifetime1366(t, s, "parallel", "2018-01-01T00:00:00Z", 41)
	const workers = 12
	start := make(chan struct{})
	errs := make(chan error, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			errs <- s.UpsertNode("parallel", "Return", "repeater", nil, nil, "2026-01-01T00:00:00Z")
		}()
	}
	close(start)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Error(err)
		}
	}
	assertLifetime1366(t, s, "parallel", "2018-01-01T00:00:00Z", 41)
	if s.Stats.WriteErrors.Load() != 0 || s.Stats.NodeUpserts.Load() != workers {
		t.Fatalf("concurrent return stats: errors=%d upserts=%d", s.Stats.WriteErrors.Load(), s.Stats.NodeUpserts.Load())
	}
}

func TestNodeLifetimeReadAndUpdateErrors1366(t *testing.T) {
	t.Run("archive read", func(t *testing.T) {
		s := lifetimeStore1366(t)
		seedLifetime1366(t, s, "read-fail", "2018-01-01T00:00:00Z", 41)
		if _, err := s.db.Exec(`ALTER TABLE inactive_nodes RENAME TO archive_unavailable`); err != nil {
			t.Fatal(err)
		}
		if err := s.UpsertNode("read-fail", "Return", "repeater", nil, nil, "2026-01-01T00:00:00Z"); err == nil {
			t.Fatal("archive read failure was swallowed")
		}
		var count int
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM nodes WHERE public_key='read-fail'`).Scan(&count); err != nil || count != 0 {
			t.Fatalf("partial insert after read failure: %d %v", count, err)
		}
		if s.Stats.WriteErrors.Load() != 1 || s.Stats.NodeUpserts.Load() != 0 {
			t.Fatal("read failure stats")
		}
		if _, err := s.db.Exec(`ALTER TABLE archive_unavailable RENAME TO inactive_nodes`); err != nil {
			t.Fatal(err)
		}
		if err := s.UpsertNode("read-fail", "Return", "repeater", nil, nil, "2026-01-01T00:00:00Z"); err != nil {
			t.Fatal(err)
		}
		assertLifetime1366(t, s, "read-fail", "2018-01-01T00:00:00Z", 41)
	})
	t.Run("active update", func(t *testing.T) {
		s := lifetimeStore1366(t)
		if err := s.UpsertNode("update-fail", "Active", "repeater", nil, nil, "2020-01-01T00:00:00Z"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.db.Exec(`CREATE TRIGGER fail_update1366 BEFORE UPDATE ON nodes BEGIN SELECT RAISE(ABORT,'update blocked'); END`); err != nil {
			t.Fatal(err)
		}
		if err := s.UpsertNode("update-fail", "Active", "repeater", nil, nil, "2026-01-01T00:00:00Z"); err == nil || !strings.Contains(err.Error(), "update blocked") {
			t.Fatalf("UPDATE failure was swallowed or fell through: %v", err)
		}
		assertLifetime1366(t, s, "update-fail", "2020-01-01T00:00:00Z", 0)
		if s.Stats.WriteErrors.Load() != 1 || s.Stats.NodeUpserts.Load() != 1 {
			t.Fatal("update failure stats")
		}
	})
}
