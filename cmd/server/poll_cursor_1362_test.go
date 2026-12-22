package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

// The writer commits after the load's WAL snapshot has read its first row.
// Poller.Start must use a pre-load watermark, not a newer database MAX.
func TestPollCursor1362_StartupHandoff(t *testing.T) {
	for _, chunkSize := range []int{0, 1, 10} {
		t.Run(fmt.Sprintf("chunk-%d", chunkSize), func(t *testing.T) {
			server, writer := rmFileDBs(t, rmChangesDB(t, 1, 2, "110000"))
			rmInsertTx(t, writer, 2, "second-chunk", 1, 2, time.Now().UTC().Format(time.RFC3339))
			rmInsertObs(t, writer, 2, 2, 1, `[]`, "110000", time.Now().Unix())
			s := NewPacketStore(server, nil)
			s.loadScannedRowHook = func() {
				rmInsertObs(t, writer, 3, 1, 2, `["AA"]`, "110000", time.Now().Unix())
				// With chunk size 1 the next chunk loads obs 4, while obs 3
				// belongs to a transmission already read. Loaded MAX is unsafe.
				rmInsertObs(t, writer, 4, 2, 2, `["BB"]`, "110000", time.Now().Unix())
			}
			var err error
			if chunkSize == 0 {
				err = s.Load()
			} else {
				err = s.LoadChunked(chunkSize)
			}
			if err != nil {
				t.Fatal(err)
			}
			// Also cover the gap between completed loading and Start.
			rmInsertTx(t, writer, 3, "after-load", 1, 2, time.Now().UTC().Format(time.RFC3339))
			rmInsertObs(t, writer, 5, 3, 1, `[]`, "110000", time.Now().Unix())
			h := NewHub()
			c := &Client{send: make(chan []byte, 20)}
			h.clients[c] = true
			p := NewPoller(server, h, time.Millisecond)
			p.store = s
			done := make(chan struct{})
			go func() { defer close(done); p.Start() }()
			defer func() { p.Stop(); <-done }()
			seen := make(map[int]bool)
			timer := time.NewTimer(2 * time.Second)
			defer timer.Stop()
			for !seen[1] || !seen[3] {
				select {
				case b := <-c.send:
					var msg struct {
						Data struct {
							ID int `json:"id"`
						} `json:"data"`
					}
					if err := json.Unmarshal(b, &msg); err != nil {
						t.Fatal(err)
					}
					seen[msg.Data.ID] = true
				case <-timer.C:
					t.Fatalf("startup handoff broadcasts = %v; want both transmissions", seen)
				}
			}
			s.mu.RLock()
			_, ok := s.byObsID[3]
			s.mu.RUnlock()
			if !ok {
				t.Fatal("observation committed after the startup snapshot was skipped")
			}
		})
	}
}

func TestPollCursor1362_ObservationScanFailureRetriesWholeBatch(t *testing.T) {
	db := rmChangesDB(t, 1, 2, "110000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	rmInsertObs(t, db, 2, 1, 2, `["AA"]`, "110000", time.Now().Unix())
	rmInsertObs(t, db, 3, 1, 1, `["BB"]`, "110000", time.Now().Unix())
	rmExec(t, db, `UPDATE observations SET snr = 'not-a-number' WHERE id = 2`)
	h := NewHub()
	c := &Client{send: make(chan []byte, 20)}
	h.clients[c] = true
	p := NewPoller(db, h, time.Hour)
	p.store = s
	_, cursor := p.pollStore(1, 1)
	if cursor != 1 {
		t.Fatalf("cursor advanced past failed scan: %d", cursor)
	}
	if s.MaxObservationID() != 1 {
		t.Fatal("failed observation batch partially merged")
	}
	if len(c.send) != 0 {
		t.Fatal("failed observation batch broadcast partial data")
	}
	rmExec(t, db, `UPDATE observations SET snr = 3 WHERE id = 2`)
	_, cursor = p.pollStore(1, cursor)
	if cursor != 3 || s.MaxObservationID() != 3 {
		t.Fatalf("retry lost rows: cursor=%d max=%d", cursor, s.MaxObservationID())
	}
	if len(c.send) != 2 {
		t.Fatalf("retry broadcasts = %d, want 2", len(c.send))
	}
	before := s.totalObs
	p.pollStore(1, 1) // replay is harmless
	if s.totalObs != before || len(c.send) != 2 {
		t.Fatal("replay duplicated observations")
	}
}

func TestPollCursor1362_ObservationIteratorFailureRetriesWholeBatch(t *testing.T) {
	db := rmChangesDB(t, 1, 2, "110000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	rmInsertObs(t, db, 2, 1, 2, `["AA"]`, "110000", time.Now().Unix())
	rmInsertObs(t, db, 3, 1, 1, `["BB"]`, "110000", time.Now().Unix())
	rmExec(t, db, `ALTER TABLE observations RENAME TO real_observations`)
	// This expression errors while SQLite steps to row 3, after row 2 was
	// successfully scanned. Unlike malformed text it exercises rows.Err().
	rmExec(t, db, `CREATE VIEW observations AS SELECT id, transmission_id,
		observer_idx, direction, CASE WHEN id = 3 THEN abs(-9223372036854775808) ELSE snr END AS snr,
		rssi, score, path_json, timestamp, resolved_path, raw_hex FROM real_observations`)
	probe, err := db.conn.Query(`SELECT id, snr FROM observations WHERE id > 1 ORDER BY id`)
	if err != nil {
		t.Fatalf("setup failed before iteration: %v", err)
	}
	if !probe.Next() {
		probe.Close()
		t.Fatal("setup did not yield the first valid row")
	}
	if probe.Next() || probe.Err() == nil {
		probe.Close()
		t.Fatal("setup did not fail during iteration")
	}
	probe.Close()
	maps, next := s.IngestNewObservations(1, 500)
	if next != 1 || len(maps) != 0 || s.MaxObservationID() != 1 {
		t.Fatalf("failed iterator partially consumed: cursor=%d rows=%d max=%d", next, len(maps), s.MaxObservationID())
	}
	rmExec(t, db, `DROP VIEW observations`)
	// Query failure is also retryable and does not advance.
	maps, next = s.IngestNewObservations(1, 500)
	if next != 1 || len(maps) != 0 {
		t.Fatalf("failed query advanced cursor to %d", next)
	}
	rmExec(t, db, `ALTER TABLE real_observations RENAME TO observations`)
	maps, next = s.IngestNewObservations(1, 500)
	if next != 3 || len(maps) != 2 {
		t.Fatalf("retry lost rows: %d / %d", next, len(maps))
	}
}

func TestPollCursor1362_EmptyLoadAndFailedCapture(t *testing.T) {
	for _, chunked := range []bool{false, true} {
		t.Run(fmt.Sprint(chunked), func(t *testing.T) {
			db := routeMaskServerDB(t)
			s := NewPacketStore(db, nil)
			load := func() error {
				if chunked {
					return s.LoadChunked(1)
				}
				return s.Load()
			}
			if err := load(); err != nil {
				t.Fatal(err)
			}
			rmInsertTx(t, db, 1, "after-empty-load", 1, 2, time.Now().UTC().Format(time.RFC3339))
			p := NewPoller(db, NewHub(), time.Hour)
			p.store = s
			if tx, obs := p.initialCursors(); tx != 0 || obs != 0 {
				t.Fatalf("empty-load cursors = %d/%d, want 0/0", tx, obs)
			}
			rmExec(t, db, `ALTER TABLE observations RENAME TO missing_observations`)
			failed := NewPacketStore(db, nil)
			var err error
			if chunked {
				err = failed.LoadChunked(1)
			} else {
				err = failed.Load()
			}
			if err == nil || failed.pollStart.Load() != nil {
				t.Fatal("failed watermark query published guessed cursors")
			}
			if chunked {
				select {
				case <-failed.FirstChunkReady():
				default:
					t.Fatal("failed load left readiness waiters blocked")
				}
			}
		})
	}
}

func TestPollCursor1362_OverlappingTransmissionRereadBroadcastsOnlyNewObservations(t *testing.T) {
	db := rmChangesDB(t, 1, 2, "110000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	// Simulate a later startup chunk having already loaded transmission 2.
	rmInsertTx(t, db, 2, "later-chunk", 1, 2, time.Now().UTC().Format(time.RFC3339))
	rmInsertObs(t, db, 2, 2, 1, `[]`, "110000", time.Now().Unix())
	s.IngestNewFromDB(1, 100)
	rmInsertObs(t, db, 3, 2, 2, `["AA"]`, "110000", time.Now().Unix())
	rmInsertObs(t, db, 4, 2, 1, `["BB"]`, "110000", time.Now().Unix())
	h := NewHub()
	c := &Client{send: make(chan []byte, 20)}
	h.clients[c] = true
	p := NewPoller(db, h, time.Hour)
	p.store = s
	tx, obs := p.pollStore(1, 1) // replay from the pre-load cursors
	if tx != 2 || obs != 4 || len(c.send) != 2 {
		t.Fatalf("overlap cursors=%d/%d broadcasts=%d, want 2/4 and two fresh observations", tx, obs, len(c.send))
	}
	paths := make(map[string]bool)
	for len(c.send) > 0 {
		var msg struct {
			Data struct {
				Path string `json:"path_json"`
			} `json:"data"`
		}
		if err := json.Unmarshal(<-c.send, &msg); err != nil {
			t.Fatal(err)
		}
		paths[msg.Data.Path] = true
	}
	if !paths[`["AA"]`] || !paths[`["BB"]`] {
		t.Fatalf("broadcast paths = %v", paths)
	}
	p.pollStore(tx, obs)
	p.pollStore(1, 1)
	if len(c.send) != 0 {
		t.Fatal("replay broadcast old observations again")
	}
}

func TestPollCursor1362_TransmissionScanFailureRetriesWholeBatch(t *testing.T) {
	db := rmChangesDB(t, 1, 2, "110000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	for id := 2; id <= 3; id++ {
		rmInsertTx(t, db, id, string(rune('a'+id)), 1, 2, time.Now().UTC().Format(time.RFC3339))
		rmInsertObs(t, db, id, id, 1, `[]`, "110000", time.Now().Unix())
	}
	rmExec(t, db, `UPDATE transmissions SET payload_type = 'bad' WHERE id = 2`)
	maps, next := s.IngestNewFromDB(1, 100)
	if next != 1 || len(maps) != 0 || s.MaxTransmissionID() != 1 {
		t.Fatalf("failed batch partially consumed: cursor=%d rows=%d max=%d", next, len(maps), s.MaxTransmissionID())
	}
	rmExec(t, db, `UPDATE transmissions SET payload_type = 4 WHERE id = 2`)
	maps, next = s.IngestNewFromDB(1, 100)
	if next != 3 || len(maps) != 2 {
		t.Fatalf("retry = %d, %d rows", next, len(maps))
	}
}

func TestPollCursor1362_TransmissionIteratorFailureRetriesWholeBatch(t *testing.T) {
	db := rmChangesDB(t, 1, 2, "110000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	for id := 2; id <= 3; id++ {
		rmInsertTx(t, db, id, fmt.Sprintf("iterator-%d", id), 1, 2, time.Now().UTC().Format(time.RFC3339))
		rmInsertObs(t, db, id, id, 1, fmt.Sprintf(`["%02X"]`, id), "110000", time.Now().Unix())
	}
	// Satisfy the production join's ORDER BY without a sorter evaluating
	// every projection up front. The probe below proves this really yields
	// transmission 2 before failing while stepping transmission 3.
	rmExec(t, db, `CREATE INDEX iterator_obs_order_1362 ON observations(transmission_id, timestamp DESC)`)
	rmExec(t, db, `ALTER TABLE transmissions RENAME TO real_transmissions`)
	rmExec(t, db, `CREATE VIEW transmissions AS SELECT id, raw_hex, hash, first_seen, route_type,
		CASE WHEN id = 3 THEN abs(-9223372036854775808) ELSE payload_type END AS payload_type,
		payload_version, decoded_json, route_mask FROM real_transmissions`)
	cols := db.ingestCols()
	if !db.isV3() || !cols.obsRawHex || !cols.resolvedPath || cols.scopeName || !cols.routeMask {
		t.Fatal("fixture no longer matches the ordered production query probed below")
	}
	// Keep the full projection and both joins: a simpler SELECT can choose
	// a different query plan and would not prove the poller's precondition.
	probe, err := db.conn.Query(`SELECT t.id, t.raw_hex, t.hash, t.first_seen, t.route_type,
		t.payload_type, t.payload_version, t.decoded_json,
		o.id, obs.id, obs.name, COALESCE(obs.iata, ''), o.direction,
		o.snr, o.rssi, o.score, o.path_json, strftime('%Y-%m-%dT%H:%M:%fZ', o.timestamp, 'unixepoch'),
		o.raw_hex, o.resolved_path, t.route_mask
		FROM transmissions t
		LEFT JOIN observations o ON o.transmission_id = t.id
		LEFT JOIN observers obs ON obs.rowid = o.observer_idx
		WHERE t.id > ? ORDER BY t.id ASC, o.timestamp DESC`, 1)
	if err != nil {
		t.Fatalf("setup failed before iteration: %v", err)
	}
	defer probe.Close()
	if !probe.Next() {
		t.Fatalf("setup did not yield the first valid transmission: %v", probe.Err())
	}
	names, err := probe.Columns()
	if err != nil {
		t.Fatal(err)
	}
	values := make([]interface{}, len(names))
	for i := range values {
		values[i] = new(interface{})
	}
	var id, payloadType int
	values[0], values[5] = &id, &payloadType
	if err := probe.Scan(values...); err != nil || id != 2 || payloadType != 4 {
		t.Fatalf("setup first transmission = %d/type %d, scan error=%v", id, payloadType, err)
	}
	if probe.Next() || probe.Err() == nil || !strings.Contains(probe.Err().Error(), "integer overflow") {
		t.Fatalf("setup did not fail while stepping the next transmission: %v", probe.Err())
	}
	probe.Close()
	maps, next := s.IngestNewFromDB(1, 100)
	if next != 1 || len(maps) != 0 {
		t.Fatalf("failed iterator partially consumed: cursor=%d rows=%d", next, len(maps))
	}
	s.mu.RLock()
	unchanged := s.maxTxID == 1 && s.maxObsID == 1 && len(s.packets) == 1 && s.totalObs == 1 &&
		len(s.byHash) == 1 && len(s.byTxID) == 1 && len(s.byObsID) == 1 &&
		len(s.byObserver["obs-a"]) == 1 && len(s.byPayloadType[4]) == 1 &&
		len(s.byPathHop["02"]) == 0 && len(s.byPathHop["03"]) == 0
	s.mu.RUnlock()
	if !unchanged {
		t.Fatal("failed transmission iterator partially merged into store or indexes")
	}
	rmExec(t, db, `DROP VIEW transmissions`)
	rmExec(t, db, `ALTER TABLE real_transmissions RENAME TO transmissions`)
	maps, next = s.IngestNewFromDB(1, 100)
	if next != 3 || len(maps) != 2 || s.MaxTransmissionID() != 3 || s.MaxObservationID() != 3 {
		t.Fatalf("repaired retry lost transmissions: cursor=%d rows=%d maxTx=%d maxObs=%d", next, len(maps), s.MaxTransmissionID(), s.MaxObservationID())
	}
	maps, next = s.IngestNewFromDB(1, 100) // replay the same old cursor
	s.mu.RLock()
	idempotent := len(s.packets) == 3 && s.totalObs == 3 && len(s.byHash) == 3 && len(s.byTxID) == 3 &&
		len(s.byObsID) == 3 && len(s.byObserver["obs-a"]) == 3 && len(s.byPayloadType[4]) == 3
	s.mu.RUnlock()
	if next != 3 || len(maps) != 0 || !idempotent {
		t.Fatalf("reread duplicated transmissions/observations: cursor=%d rows=%d indexes unchanged=%v", next, len(maps), idempotent)
	}
}
