package main

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// #1645 M1, PR#1667 review F3, F4, F6 and F8: the rebuild/live seam, the two
// ingest hook sites, the windowDays expiry and the worker's tick. All
// bytes, names and times are made up.

// asRunning starts a real worker on st with a 10 ms tick and a wall clock
// 30 days after asT0, and waits until it has rebuilt.
func asRunning(t *testing.T, st *fakeASStore, bind func(*automaticSenders)) *automaticSenders {
	t.Helper()
	cfg := &Config{AutomaticSenders: &AutomaticSendersConfig{}}
	*cfg.AutomaticSenders = defaultAutomaticSendersConfig()
	cfg.AutomaticSenders.Enabled = true
	a := newAutomaticSenders(cfg)
	now := asAt(30 * 24 * time.Hour)
	a.now = func() time.Time { return now }
	a.tick = 10 * time.Millisecond
	if bind != nil {
		bind(a)
	}
	ready := make(chan struct{})
	a.start(st, ready)
	t.Cleanup(a.close)
	close(ready)
	asWaitFor(t, "the rebuild", func() bool { return !a.snap.Load().warmingUp })
	return a
}

// asBotRecords stores n pulses of a 10-min bot, each heard by three
// observers, and returns the harness that holds them.
func asBotRecords(t *testing.T, n int) *asHarness {
	h := newASHarness(t, nil)
	for i := 0; i < n; i++ {
		tx := asTx(fmt.Sprintf("w%04d", i), 0x7f, 99, "")
		for k := 1; k <= 3; k++ {
			h.hear(tx, asBotAt(i).Add(time.Duration(k)*time.Second), `["68CE"]`)
		}
	}
	return h
}

func asBotAt(i int) time.Time { return asAt(time.Hour).Add(time.Duration(i) * 10 * time.Minute) }

// F3 (mutant M01): the hook is armed before the store is copied, so an
// observation ingested while the copy runs is queued, not lost. The copy
// holds pulses 0-8; pulse 9 arrives through the hook during the copy.
func TestAutomaticSendersArmedBeforeTheCopy1645(t *testing.T) {
	h := asBotRecords(t, 10)
	stored := h.all[:27] // pulses 0-8
	live := asTx("w0009", 0x7f, 99, "")
	st := newFakeASStore(stored, asBotAt(8).Add(3*time.Second))
	a := asRunning(t, st, func(a *automaticSenders) {
		st.during = func() {
			for k := 1; k <= 3; k++ {
				o := &StoreObs{ID: 100 + k, Timestamp: asBotAt(9).Add(time.Duration(k) * time.Second).Format(time.RFC3339), PathJSON: `["68CE"]`}
				live.Observations = append(live.Observations, o)
				a.observe(live, o, asRelayFig{})
			}
		}
	})
	if a.enqueued.Load() != 3 {
		t.Fatalf("%d of 3 observations queued during the copy", a.enqueued.Load())
	}
	st.newest.Store(asBotAt(9).Add(2 * time.Minute).UnixNano())
	asWaitFor(t, "pulse 9 counted", func() bool {
		s := a.snap.Load()
		return len(s.entries) == 1 && s.entries[0].Messages == 10
	})
}

// F4 (mutant M16): without new GRP_TXT traffic, the tick advances to the
// store's newest time, so a bot that went quiet stops.
func TestAutomaticSendersTickStopsAQuietBot1645(t *testing.T) {
	h := asBotRecords(t, 10)
	st := newFakeASStore(h.all, asBotAt(9).Add(10*time.Second))
	a := asRunning(t, st, nil)
	if s := a.snap.Load(); len(s.entries) != 1 || !s.entries[0].Running {
		t.Fatalf("after the rebuild: %+v", s.entries)
	}
	// other traffic moves the store's newest time on; no GRP_TXT arrives
	st.newest.Store(asBotAt(9).Add(2 * time.Hour).UnixNano())
	asWaitFor(t, "the tick to stop the entry", func() bool {
		s := a.snap.Load()
		return len(s.entries) == 1 && !s.entries[0].Running
	})
}

// F8: a queue drop reaches coverageReduced at the next publish even when
// nothing else changed (every record after the drop excluded or none).
func TestAutomaticSendersQueueDropAlonePublishes1645(t *testing.T) {
	h := asBotRecords(t, 10)
	st := newFakeASStore(h.all, asBotAt(9).Add(10*time.Second))
	a := asRunning(t, st, nil)
	if a.snap.Load().coverageReduced {
		t.Fatal("coverageReduced before any drop")
	}
	a.dropped.Add(1) // the hook found the queue full
	asWaitFor(t, "coverageReduced after a queue drop", func() bool { return a.snap.Load().coverageReduced })
}

// F4 (mutant M14): a stopped entry leaves windowDays after its last pulse,
// and not before.
func TestAutomaticSendersStoppedEntryLeavesAfterWindowDays1645(t *testing.T) {
	h := newASHarness(t, nil)
	h.bot("w", 0x7f, asBotAt(0), 10, 10*time.Minute, "68CE", "")
	h.advance(asBotAt(9).Add(2 * time.Hour))
	e := asOnly(t, h.snap())
	if e.Running {
		t.Fatalf("the bot should have stopped: %+v", e)
	}
	window := time.Duration(h.cfg.WindowDays) * 24 * time.Hour
	last := time.Unix(0, e.LastSeen).UTC()
	h.advance(last.Add(window - time.Hour))
	if len(h.snap().entries) != 1 {
		t.Fatal("the entry left before windowDays")
	}
	h.advance(last.Add(window + time.Minute))
	if n := len(h.snap().entries); n != 0 {
		t.Fatalf("%d entries windowDays after the last pulse", n)
	}
}

// F3 (mutants M02, M03): both live per-observation sites in store.go call
// the hook: IngestNewFromDB for a new transmission and
// IngestNewObservations for a new observation of a stored one. Only
// GRP_TXT observations are queued, with their stored time.
func TestAutomaticSendersHookSitesInIngest1645(t *testing.T) {
	db := setupTestDB(t)
	defer db.conn.Close()
	for i := 1; i <= 4; i++ {
		exec158(t, db, `INSERT INTO observers (rowid, id, name, iata) VALUES (?, ?, ?, 'TST')`, i, fmt.Sprintf("obs-%02d", i), fmt.Sprintf("Observer %d", i))
	}
	base := time.Now().UTC().Add(-30 * time.Minute).Truncate(time.Second)
	grp := asTx("", 0x7f, 80, "").RawHex
	exec158(t, db, `INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES (1, ?, 'as-hook-0001', ?, 1, 5, '{"type":"GRP_TXT"}')`, grp, base.Format(time.RFC3339))
	exec158(t, db, `INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (1, 1, 5, -90, '["68CE"]', ?)`, base.Unix())
	store := loadedStore158(t, db)
	store.autoSenders = asBenchOn(1024)

	// IngestNewFromDB: a new GRP_TXT heard twice, and an ADVERT
	sinceTx := store.MaxTransmissionID()
	t1 := base.Add(time.Minute)
	exec158(t, db, `INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES (2, ?, 'as-hook-0002', ?, 1, 5, '{"type":"GRP_TXT"}')`, grp, t1.Format(time.RFC3339))
	exec158(t, db, `INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES (3, 'EEFF', 'as-hook-0003', ?, 1, 4, '{"type":"ADVERT"}')`, t1.Format(time.RFC3339))
	for i, o := range []int{2, 3} {
		exec158(t, db, `INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (2, ?, 5, -90, '["68CE"]', ?)`, o, t1.Add(time.Duration(i)*time.Second).Unix())
	}
	exec158(t, db, `INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (3, 1, 5, -90, '[]', ?)`, t1.Unix())
	store.IngestNewFromDB(sinceTx, 100)
	if got := store.autoSenders.enqueued.Load(); got != 2 {
		t.Fatalf("IngestNewFromDB queued %d records, want the 2 GRP_TXT observations", got)
	}

	// IngestNewObservations: two more observers hear transmission 1
	sinceObs := maxObsID158(t, db)
	t2 := base.Add(2 * time.Second)
	for _, o := range []int{2, 4} {
		exec158(t, db, `INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (1, ?, 5, -90, '["68CE","0102"]', ?)`, o, t2.Unix())
	}
	store.IngestNewObservations(sinceObs, 100)
	if got := store.autoSenders.enqueued.Load(); got != 4 {
		t.Fatalf("IngestNewObservations: %d records queued in all, want 4", got)
	}
	q := store.autoSenders.swap(nil)
	if len(q) != 4 {
		t.Fatalf("queue holds %d records", len(q))
	}
	// the worker feeds in row-ID order whatever order the hook queued
	slices.SortFunc(q, func(a, b asRecord) int { return a.obsID - b.obsID })
	for i, want := range []time.Time{t1, t1.Add(time.Second), t2, t2} {
		if q[i].ts != want.UnixNano() || q[i].fx.channel != 0x7f {
			t.Fatalf("record %d: time %v channel %02X, want %v 7F", i, time.Unix(0, q[i].ts).UTC(), q[i].fx.channel, want)
		}
	}
}

// F6: the rebuild waits for the startup hash migration, which itself
// starts after the whole startup load, so the copied hashes and
// transmissions are the migrated ones.
func TestAutomaticSendersRebuildWaitsForHashMigration1645(t *testing.T) {
	db := setupTestDB(t)
	defer db.conn.Close()
	exec158(t, db, `INSERT INTO observers (rowid, id, name, iata) VALUES (1, 'obs-01', 'Observer 1', 'TST')`)
	base := time.Now().UTC().Add(-3 * time.Hour).Truncate(time.Second)
	grp := asTx("", 0x7f, 80, "").RawHex
	for i := 0; i < 10; i++ {
		at := base.Add(time.Duration(i) * 10 * time.Minute)
		exec158(t, db, `INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES (?, ?, ?, ?, 1, 5, '{"type":"GRP_TXT"}')`, i+1, grp, fmt.Sprintf("as-mig-%04d", i), at.Format(time.RFC3339))
		exec158(t, db, `INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, 1, 5, -90, '["68CE"]', ?)`, i+1, at.Unix())
	}
	store := loadedStore158(t, db)
	cfg := &Config{AutomaticSenders: &AutomaticSendersConfig{}}
	*cfg.AutomaticSenders = defaultAutomaticSendersConfig()
	cfg.AutomaticSenders.Enabled = true
	store.autoSenders = newAutomaticSenders(cfg)
	t.Cleanup(store.autoSenders.close)
	store.startAutomaticSenders()

	store.signalStartupLoadDone()
	time.Sleep(50 * time.Millisecond)
	select {
	case <-store.HashMigrationDone():
		t.Fatal("the hash migration is not done yet")
	default:
	}
	if store.autoSenders.armed.Load() || !store.autoSenders.snap.Load().warmingUp {
		t.Fatal("the worker started before the startup hash migration")
	}
	migrateContentHashesAsync(store, 5000, 0)
	select {
	case <-store.HashMigrationDone():
	case <-time.After(30 * time.Second):
		t.Fatal("the hash migration never signalled that it is done")
	}
	asWaitFor(t, "the rebuild after the migration", func() bool { return !store.autoSenders.snap.Load().warmingUp })
	migrateContentHashesAsync(store, 5000, 0) // a second run must not close the channel twice
}

// F6: main.go starts the worker through startAutomaticSenders (it waits
// for HashMigrationDone), not on StartupLoadDone directly.
func TestMain_StartsAutomaticSendersAfterHashMigration1645(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	m := string(src)
	if !strings.Contains(m, "store.startAutomaticSenders()") {
		t.Error("main.go must start the automatic-senders worker with store.startAutomaticSenders()")
	}
	if strings.Contains(m, "autoSenders.start(") {
		t.Error("main.go starts the worker directly, without waiting for the hash migration")
	}
}
