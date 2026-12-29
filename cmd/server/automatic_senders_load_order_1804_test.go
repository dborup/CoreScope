package main

import (
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

// #1804: a load from the database lists a transmission's observations newest
// first. The rebuild after a restart must still time a message by its first
// stored observation, or answers no longer follow their commands.

// loHearings: seconds after the first hearing at which the other observers
// store the same message.
var loHearings = []int{0, 7, 21, 48}

// loWriteDB stores n commands from five askers, one a minute, each answered
// by "Echo-A" after 9 s, every message heard by four observers.
func loWriteDB(t *testing.T, path string, n int) (start time.Time) {
	t.Helper()
	createTestDBWithObs(t, path, 0)
	conn, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	exec := func(q string, args ...any) {
		if _, err := conn.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	start = asAt(time.Hour)
	txID := 0
	type hearing struct {
		at   time.Time
		tx   int
		obsv int
	}
	var heard []hearing
	msg := func(at time.Time, sender, body string) {
		txID++
		tx := asTx(fmt.Sprintf("lo%06d", txID), 0x7f, 40+len(body), rbDecoded("#test", sender, body))
		exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json) VALUES (?,?,?,?,1,?,0,?)`,
			txID, tx.RawHex, tx.Hash, at.UTC().Format(time.RFC3339), PayloadGRP_TXT, tx.DecodedJSON)
		for i, d := range loHearings {
			heard = append(heard, hearing{at.Add(time.Duration(d) * time.Second), txID, i})
		}
	}
	for i := 0; i < n; i++ {
		at := start.Add(time.Duration(i) * time.Minute)
		msg(at, fmt.Sprintf("asker%d", i%5), "/ping")
		msg(at.Add(9*time.Second), "Echo-A", "pong")
	}
	// IDs in the order the observations came in.
	id := 0
	for s := start; id < len(heard); s = s.Add(time.Second) {
		for _, h := range heard {
			if h.at.Equal(s) {
				id++
				exec(`INSERT INTO observations (id, transmission_id, observer_id, observer_name, direction, path_json, timestamp) VALUES (?,?,?,?,'rx','[]',?)`,
					id, h.tx, fmt.Sprintf("obs%d", h.obsv), fmt.Sprintf("Obs %d", h.obsv), h.at.UTC().Format(time.RFC3339))
			}
		}
	}
	return start
}

func TestReplyBotsAfterLoadFromDatabase1804(t *testing.T) {
	const n = 20
	path := filepath.Join(t.TempDir(), "lo.db")
	start := loWriteDB(t, path, n)
	for name, load := range map[string]func(*PacketStore) error{
		"Load":           func(s *PacketStore) error { return s.Load() },
		"RunStartupLoad": func(s *PacketStore) error { return s.RunStartupLoad(7) },
	} {
		t.Run(name, func(t *testing.T) {
			db, err := OpenDB(path)
			if err != nil {
				t.Fatal(err)
			}
			defer db.conn.Close()
			s := NewPacketStore(db, nil)
			if err := load(s); err != nil {
				t.Fatal(err)
			}
			recs := s.asRebuildRecords()
			if len(recs) != 2*n*len(loHearings) {
				t.Fatalf("%d records", len(recs))
			}
			newestFirst := false
			for _, tx := range s.byPayloadType[PayloadGRP_TXT] {
				newestFirst = newestFirst || tx.Observations[0].ID > tx.Observations[len(tx.Observations)-1].ID
			}
			if !newestFirst {
				t.Fatal("the load no longer lists observations newest first: this test proves nothing")
			}
			for _, r := range recs {
				tx := s.byHash[r.fx.hash]
				if want := tx.FirstSeen; time.Unix(0, r.fx.first).UTC().Format(time.RFC3339) != want || r.firstTs != r.fx.first {
					t.Fatalf("%s: first %v, record %v, want %s", r.fx.hash, time.Unix(0, r.fx.first).UTC(), time.Unix(0, r.firstTs).UTC(), want)
				}
			}
			h := newASHarness(t, func(c *AutomaticSendersConfig) { c.Replies.MinMessages = 5 })
			h.w.feedAll(recs)
			h.advance(start.Add((n + 60) * time.Minute))
			row, ok := rbRows(t, h.snap())["Echo-A"]
			if !ok || row.Answers == nil {
				t.Fatalf("Echo-A not listed: %+v", h.snap().replies)
			}
			// 9 s: the middle of the 5-10 s step at the most.
			if a := row.Answers; a.CommandShare != 1 || a.MedianSec < 5 || a.MedianSec > 10 || a.Askers != 5 {
				t.Fatalf("answers %+v, want every message, about 9 s after the command", a)
			}
		})
	}
}

// A copy heard after the load is a re-hearing of the first one, not of the
// newest loaded one.
func TestAutomaticSendersFirstTimeOfLoadedTransmission1804(t *testing.T) {
	tx := asTx("lo", 0x7f, 60, rbDecoded("#test", "Echo-A", "pong"))
	at := func(s int) string { return asAt(time.Duration(s) * time.Second).Format(time.RFC3339) }
	tx.Observations = []*StoreObs{{ID: 12, Timestamp: at(48)}, {ID: 9, Timestamp: at(7)}, {ID: 4, Timestamp: at(0)}}
	late := &StoreObs{ID: 15, Timestamp: at(60)}
	tx.Observations = append(tx.Observations, late)
	r, ok := asRecordOf(tx, late, nil)
	if !ok || r.firstTs != asAt(0).UnixNano() || r.fx.first != r.firstTs || r.ts != asAt(time.Minute).UnixNano() {
		t.Fatalf("ok %v record %+v", ok, r)
	}
}

// The first hearing is the lowest observation ID (heardFirst), not the
// earliest stored time: an observer whose clock runs behind stamps a later
// copy before the first one. Both orders of the list give the same answer.
func TestAutomaticSendersFirstHearingIsTheLowestID1804(t *testing.T) {
	at := func(s int) string { return asAt(time.Duration(s) * time.Second).Format(time.RFC3339) }
	// ID 4 came in first, at 30 s; ID 9 came in later from an observer
	// whose clock is 25 s behind, so it reads 5 s.
	first, slowClock, last := &StoreObs{ID: 4, Timestamp: at(30)}, &StoreObs{ID: 9, Timestamp: at(5)}, &StoreObs{ID: 12, Timestamp: at(41)}
	for name, list := range map[string][]*StoreObs{
		"stored order": {first, slowClock, last},
		"newest first": {last, slowClock, first},
	} {
		t.Run(name, func(t *testing.T) {
			tx := asTx("lo", 0x7f, 60, rbDecoded("#test", "Echo-A", "pong"))
			tx.Observations = list
			if got, want := asFirstObsTime(tx), asAt(30*time.Second).UnixNano(); got != want {
				t.Fatalf("first hearing %v, want %v (ID 4), not the earliest time %v (ID 9)",
					time.Unix(0, got).UTC(), time.Unix(0, want).UTC(), asAt(5*time.Second).UTC())
			}
			r, ok := asRecordOf(tx, slowClock, nil)
			if !ok || r.firstTs != asAt(30*time.Second).UnixNano() || r.fx.first != r.firstTs {
				t.Fatalf("ok %v record %+v", ok, r)
			}
		})
	}
}
