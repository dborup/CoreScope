package main

import (
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// #2050: the poller's IngestNewFromDB (id > maxTxID) can take a new row whose
// window the background fill has not read yet. The fill then reads the row
// again; before the fix it merged it as a second transmission, counted in
// s.packets, byPayloadType, byNode, byObserver and totalObs.

const (
	bg2050RelayPK = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899"
	bg2050NewID   = 100
	bg2050NewHash = "hash2050new"
)

// bg2050Fixture writes a DB with one hot transmission (10 min old), three cold
// ones (30 h old, in the first background window) and a repeater whose
// prefix "aa" the cold loader resolves uniquely. It returns the DB path and a
// read-write connection for the test to write as the ingestor does.
func bg2050Fixture(t testing.TB) (string, *sql.DB) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "test.db")
	rw, err := sql.Open("sqlite", dbPath+"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { rw.Close() })
	exec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := rw.Exec(q, args...); err != nil {
			t.Fatalf("setup: %v\nSQL: %s", err, q)
		}
	}
	// PREFLIGHT: async=true reason="test fixture, t.TempDir SQLite created empty"
	exec(`CREATE TABLE transmissions (id INTEGER PRIMARY KEY, raw_hex TEXT, hash TEXT, first_seen TEXT,
		route_type INTEGER, payload_type INTEGER, payload_version INTEGER, decoded_json TEXT)`)
	// PREFLIGHT: async=true reason="test fixture, t.TempDir SQLite created empty"
	exec(`CREATE TABLE observations (id INTEGER PRIMARY KEY, transmission_id INTEGER, observer_id TEXT,
		observer_name TEXT, direction TEXT, snr REAL, rssi REAL, score INTEGER, path_json TEXT,
		timestamp TEXT, raw_hex TEXT, resolved_path TEXT)`)
	// PREFLIGHT: async=true reason="test fixture, t.TempDir SQLite created empty"
	exec(`CREATE TABLE observers (rowid INTEGER PRIMARY KEY, id TEXT, name TEXT, iata TEXT)`)
	// PREFLIGHT: async=true reason="test fixture, t.TempDir SQLite created empty"
	exec(`CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL,
		last_seen TEXT, first_seen TEXT, advert_count INTEGER DEFAULT 0)`)
	// PREFLIGHT: async=true reason="test fixture, t.TempDir SQLite created empty"
	exec(`CREATE TABLE schema_version (version INTEGER)`)
	exec(`INSERT INTO schema_version (version) VALUES (1)`)
	// PREFLIGHT: async=true reason="test fixture, t.TempDir SQLite created empty"
	exec(`CREATE INDEX idx_tx_first_seen ON transmissions(first_seen)`)
	exec(`INSERT INTO nodes (public_key, name, role, advert_count) VALUES (?,?,?,?)`, bg2050RelayPK, "Relay", "repeater", 10)

	now := time.Now().UTC()
	hot := now.Add(-10 * time.Minute).Format(time.RFC3339)
	exec(`INSERT INTO transmissions VALUES (1,'aa','hash2050hot',?,0,4,1,'{}')`, hot)
	bg2050Obs(t, rw, 1, 1, "obs1", hot)
	for i := 0; i < 3; i++ {
		id := 2 + i
		ts := now.Add(-30*time.Hour + time.Duration(i)*time.Minute).Format(time.RFC3339)
		exec(`INSERT INTO transmissions VALUES (?,'aa',?,?,0,4,1,'{}')`, id, fmt.Sprintf("hash2050cold%d", i), ts)
		bg2050Obs(t, rw, id, id, "obs1", ts)
	}
	return dbPath, rw
}

// bg2050Obs writes one observation as the ingestor does: resolved_path NULL,
// the relay hop in path_json.
func bg2050Obs(t testing.TB, rw *sql.DB, obsID, txID int, observer, ts string) {
	t.Helper()
	if _, err := rw.Exec(`INSERT INTO observations (id, transmission_id, observer_id, observer_name, direction,
		snr, rssi, score, path_json, timestamp, raw_hex, resolved_path) VALUES (?,?,?,?,'RX',-10,-80,5,'["aa"]',?,'',NULL)`,
		obsID, txID, observer, observer, ts); err != nil {
		t.Fatalf("insert observation %d: %v", obsID, err)
	}
}

func bg2050CountHash(txs []*StoreTx, hash string) int {
	n := 0
	for _, tx := range txs {
		if tx.Hash == hash {
			n++
		}
	}
	return n
}

// TestBackgroundFill_RowIngestedDuringLoadIsMergedOnce_2050: a row with an old
// first_seen is written and taken by the poller while the background fill is
// held; one more observation of it is written after the poll. When the fill
// then reads the row, the store keeps one copy, holding all three
// observations, and no total counts it twice.
func TestBackgroundFill_RowIngestedDuringLoadIsMergedOnce_2050(t *testing.T) {
	dbPath, rw := bg2050Fixture(t)
	db, err := OpenDB(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.conn.Close()
	store := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 96, HotStartupHours: 24})
	store.graph.Store(NewNeighborGraph())
	if err := store.LoadChunked(0); err != nil {
		t.Fatalf("LoadChunked: %v", err)
	}
	if got := len(store.packets); got != 1 {
		t.Fatalf("setup: %d transmissions after the hot load, want 1", got)
	}

	var polled int
	store.bgLoaderEntryHook = func() {
		old := time.Now().UTC().Add(-29 * time.Hour).Format(time.RFC3339)
		if _, err := rw.Exec(`INSERT INTO transmissions VALUES (?,'aa',?,?,0,4,1,'{}')`, bg2050NewID, bg2050NewHash, old); err != nil {
			t.Errorf("insert new transmission: %v", err)
			return
		}
		bg2050Obs(t, rw, 10, bg2050NewID, "obs1", old)
		bg2050Obs(t, rw, 11, bg2050NewID, "obs2", old)
		// The poller resumes from the cursor the load captured (#1458).
		_, newMax := store.IngestNewFromDB(store.pollStart.Load().transmissionID, 100)
		polled = newMax
		// Written after the poll: only the background fill can bring it in.
		bg2050Obs(t, rw, 12, bg2050NewID, "obs3", old)
	}
	store.loadBackgroundChunks()
	if polled != bg2050NewID {
		t.Fatalf("setup: the poll during the held load reached id %d, want %d", polled, bg2050NewID)
	}

	store.mu.RLock()
	defer store.mu.RUnlock()
	if got := bg2050CountHash(store.packets, bg2050NewHash); got != 1 {
		t.Errorf("s.packets holds %d copies of the transmission ingested during the load, want 1", got)
	}
	if got := len(store.packets); got != 5 {
		t.Errorf("len(s.packets) = %d, want 5 (1 hot + 3 cold + 1 new)", got)
	}
	if got := bg2050CountHash(store.byPayloadType[4], bg2050NewHash); got != 1 {
		t.Errorf("byPayloadType[4] holds %d copies, want 1", got)
	}
	if got := len(store.byPayloadType[4]); got != 5 {
		t.Errorf("len(byPayloadType[4]) = %d, want 5", got)
	}
	if got := len(store.byNode[bg2050RelayPK]); got != 5 {
		t.Errorf("byNode[relay] = %d transmissions, want 5 (one per transmission)", got)
	}
	if got := bg2050CountHash(store.byNode[bg2050RelayPK], bg2050NewHash); got != 1 {
		t.Errorf("byNode[relay] holds %d copies of the new transmission, want 1", got)
	}
	if got := store.totalObs; got != 7 {
		t.Errorf("totalObs = %d, want 7 (4 rows before + 3 of the new transmission)", got)
	}

	tx := store.byTxID[bg2050NewID]
	if tx == nil {
		t.Fatal("byTxID lost the transmission")
	}
	if store.byHash[bg2050NewHash] != tx {
		t.Error("byHash and byTxID point at different copies")
	}
	if tx.ObservationCount != 3 || len(tx.Observations) != 3 {
		t.Errorf("the transmission holds %d observations (count %d), want 3: the one written after the poll must not be lost",
			len(tx.Observations), tx.ObservationCount)
	}
	if tx.UniqueObserverCount != 3 {
		t.Errorf("UniqueObserverCount = %d, want 3", tx.UniqueObserverCount)
	}
	for _, oid := range []int{10, 11, 12} {
		o := store.byObsID[oid]
		if o == nil {
			t.Errorf("byObsID[%d] missing", oid)
			continue
		}
		found := false
		for _, x := range tx.Observations {
			if x == o {
				found = true
			}
		}
		if !found {
			t.Errorf("byObsID[%d] points at an observation the stored transmission does not hold", oid)
		}
	}
	wantByObserver := map[string]int{"obs1": 5, "obs2": 1, "obs3": 1}
	for id, want := range wantByObserver {
		if got := len(store.byObserver[id]); got != want {
			t.Errorf("byObserver[%s] = %d observations, want %d", id, got, want)
		}
	}
	sum, stale := acct113Sum(store)
	if stale > 0 || store.trackedBytes != sum {
		t.Errorf("trackedBytes = %d, the live store's charges sum to %d (%d stale)", store.trackedBytes, sum, stale)
	}
}
