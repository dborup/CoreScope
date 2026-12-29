package main

import (
	"database/sql"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// #1804 M3: after a restart the worker's rebuild reads each message's
// repeater count (distinctRelayCount) once. It must be the count live ingest
// of the same packets reaches, also when the store was loaded in chunks with
// a background fill: the rebuild waits for the hash migration, which main.go
// starts only after RunStartupLoad (hot window and fill) has returned.

// rlRelays are six repeaters with distinct first bytes.
var rlRelays = func() []string {
	var r []string
	for _, b := range []string{"a1", "b2", "c3", "d4", "e5", "f6"} {
		r = append(r, b+strings.Repeat(b[1:]+b[:1], 31))
	}
	return r
}()

// rlHearings: seconds after a message's first hearing at which the other
// observers store it (as loHearings), the first k of them for a message.
var rlHearings = []int{0, 7, 21, 48}

type rlObs struct {
	id, tx   int
	at       time.Time
	observer int
	pathJSON string
	resolved sql.NullString // NULL: the ingestor stored no resolved path
}

type rlTx struct {
	id         int
	hash, raw  string
	decoded    string
	firstHeard time.Time
}

type rlData struct {
	txs    []rlTx
	obs    []rlObs // in the order they came in (ascending ID)
	relays map[string]int
	start  time.Time
}

// rlResolved is observation j of message i: a resolved path of 1-4
// repeaters, some hops left null (an ambiguous prefix the ingestor could not
// name), an empty path, or no resolved path at all (path_json only). It
// returns the column value, path_json and the repeaters it names.
func rlResolved(i, j int) (sql.NullString, string, []string) {
	n := (i*3+j)%4 + 1
	var hops, raw, named []string
	for k := 0; k < n; k++ {
		pk := rlRelays[(i+2*j+k)%len(rlRelays)]
		raw = append(raw, `"`+strings.ToUpper(pk[:2])+`"`)
		if k == 1 && (i+j)%3 == 0 {
			hops = append(hops, "null")
			continue
		}
		hops = append(hops, `"`+pk+`"`)
		named = append(named, pk)
	}
	pathJSON := "[" + strings.Join(raw, ",") + "]"
	switch {
	case (i+j)%5 == 4:
		return sql.NullString{}, pathJSON, nil
	case (i+j)%7 == 3:
		return sql.NullString{String: "[]", Valid: true}, pathJSON, nil
	}
	return sql.NullString{String: "[" + strings.Join(hops, ",") + "]", Valid: true}, pathJSON, named
}

// rlBuild makes n commands from five askers, one every 30 minutes ending
// now, each answered by "Echo-A" after 9 s; message i is heard by
// 1 + i%4 observers. relays is each message's distinct named repeaters,
// counted here from the rows written, not by the store.
func rlBuild(n int, now time.Time) rlData {
	d := rlData{relays: map[string]int{}, start: now.Add(-time.Duration(n) * 30 * time.Minute).Truncate(time.Minute)}
	type hearing struct {
		at       time.Time
		tx, j, i int
	}
	var heard []hearing
	msg := func(at time.Time, sender, body string) {
		i := len(d.txs)
		tx := asTx(fmt.Sprintf("rl%05d", i+1), 0x7f, 40+len(body), rbDecoded("#test", sender, body))
		d.txs = append(d.txs, rlTx{id: i + 1, hash: tx.Hash, raw: tx.RawHex, decoded: tx.DecodedJSON, firstHeard: at})
		seen := map[string]bool{}
		for j := 0; j < 1+i%len(rlHearings); j++ {
			heard = append(heard, hearing{at.Add(time.Duration(rlHearings[j]) * time.Second), i + 1, j, i})
			_, _, named := rlResolved(i, j)
			for _, pk := range named {
				seen[pk] = true
			}
		}
		d.relays[tx.Hash] = len(seen)
	}
	for i := 0; i < n; i++ {
		at := d.start.Add(time.Duration(i) * 30 * time.Minute)
		msg(at, fmt.Sprintf("asker%d", i%5), "/ping")
		msg(at.Add(9*time.Second), "Echo-A", "pong")
	}
	slices.SortStableFunc(heard, func(a, b hearing) int { return a.at.Compare(b.at) })
	for k, h := range heard {
		res, pathJSON, _ := rlResolved(h.i, h.j)
		d.obs = append(d.obs, rlObs{id: k + 1, tx: h.tx, at: h.at, observer: h.j, pathJSON: pathJSON, resolved: res})
	}
	return d
}

// rlDB makes an empty database with a resolved_path column, as the
// ingestor's schema has, and returns it open for writing.
func rlDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	createTestDBWithObs(t, path, 0)
	conn, err := sql.Open("sqlite", path+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	if _, err := conn.Exec(`ALTER TABLE observations ADD COLUMN resolved_path TEXT`); err != nil {
		t.Fatal(err)
	}
	return conn
}

func rlInsertTx(t *testing.T, conn *sql.DB, tx rlTx) {
	t.Helper()
	if _, err := conn.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json) VALUES (?,?,?,?,1,?,0,?)`,
		tx.id, tx.raw, tx.hash, tx.firstHeard.UTC().Format(time.RFC3339), PayloadGRP_TXT, tx.decoded); err != nil {
		t.Fatal(err)
	}
}

func rlInsertObs(t *testing.T, conn *sql.DB, o rlObs) {
	t.Helper()
	if _, err := conn.Exec(`INSERT INTO observations (id, transmission_id, observer_id, observer_name, direction, path_json, timestamp, resolved_path) VALUES (?,?,?,?,'rx',?,?,?)`,
		o.id, o.tx, fmt.Sprintf("rlobs%d", o.observer), fmt.Sprintf("RL Obs %d", o.observer), o.pathJSON, o.at.UTC().Format(time.RFC3339), o.resolved); err != nil {
		t.Fatal(err)
	}
}

// rlCounts is each transmission's repeater count from records: the highest
// one, which is what the worker keeps (feed raises fx.relays).
func rlCounts(recs []asRecord) map[string]int {
	m := map[string]int{}
	for _, r := range recs {
		m[r.fx.hash] = max(m[r.fx.hash], int(r.relays))
	}
	return m
}

func rlCompare(t *testing.T, what string, got, want map[string]int) {
	t.Helper()
	if len(got) != len(want) {
		t.Errorf("%s: %d transmissions, want %d", what, len(got), len(want))
	}
	bad := 0
	for h, w := range want {
		if g, ok := got[h]; !ok || g != w {
			if bad++; bad <= 5 {
				t.Errorf("%s: %s has %d repeaters (present %v), want %d", what, h, g, ok, w)
			}
		}
	}
	if bad > 5 {
		t.Errorf("%s: %d transmissions differ in all", what, bad)
	}
}

// rlAnswer feeds records to a fresh worker and returns Echo-A's repeat
// airtime and the readable messages' total, in nanoseconds.
func rlAnswer(t *testing.T, recs []asRecord, newest time.Time) (echo, readable int64) {
	t.Helper()
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled, cfg.WindowDays, cfg.Replies.MinMessages = true, 10, 5
	w, err := newASWorker(cfg, func() time.Time { return newest.Add(time.Hour) })
	if err != nil {
		t.Fatal(err)
	}
	w.feedAll(slices.Clone(recs))
	w.advance(newest.UnixNano())
	w.warm = false
	w.advance(newest.Add(5 * time.Minute).UnixNano())
	row, ok := rbRows(t, w.snapshot(0))["Echo-A"]
	if !ok || row.Answers == nil {
		t.Fatalf("Echo-A not listed")
	}
	return rbSumNs(row.dayRelayNs), rbSumNs(w.snapshot(0).replies.readRelayNs)
}

func TestBotsRelayCountAfterLoadEqualsLiveIngest1804(t *testing.T) {
	const n = 60 // 120 messages over 30 hours
	now := time.Now().UTC()
	d := rlBuild(n, now)
	newest := d.obs[len(d.obs)-1].at
	if counted := len(d.relays); counted != 2*n {
		t.Fatalf("%d messages", counted)
	}
	for _, c := range d.relays {
		if c > 1 {
			goto spread
		}
	}
	t.Fatal("no message has more than one repeater: the data proves nothing")
spread:

	// Live: an empty store and the poller's two calls (websocket.go
	// pollStore) every 10 s of data time. A transmission's row is written
	// with its first observation, so IngestNewFromDB takes the copies of
	// that poll, newest first, and IngestNewObservations the later ones.
	livePath := filepath.Join(t.TempDir(), "live.db")
	liveConn := rlDB(t, livePath)
	liveDB, err := OpenDB(livePath)
	if err != nil {
		t.Fatal(err)
	}
	defer liveDB.conn.Close()
	live := NewPacketStore(liveDB, nil)
	if err := live.Load(); err != nil {
		t.Fatal(err)
	}
	live.autoSenders = asBenchOn(1 << 16)
	var liveRecs []asRecord
	written := map[int]bool{}
	lastTx, lastObs, k := 0, 0, 0
	for slot := d.start.Truncate(10 * time.Second); k < len(d.obs); slot = slot.Add(10 * time.Second) {
		for ; k < len(d.obs) && d.obs[k].at.Before(slot.Add(10*time.Second)); k++ {
			o := d.obs[k]
			if !written[o.tx] {
				rlInsertTx(t, liveConn, d.txs[o.tx-1])
				written[o.tx] = true
			}
			rlInsertObs(t, liveConn, o)
		}
		if _, m := live.IngestNewFromDB(lastTx, 100); m > lastTx {
			lastTx = m
		}
		_, lastObs = live.IngestNewObservations(lastObs, 500)
		liveRecs = append(liveRecs, live.autoSenders.swap(nil)...)
	}
	if len(liveRecs) != len(d.obs) {
		t.Fatalf("live: %d records for %d observations", len(liveRecs), len(d.obs))
	}
	rlCompare(t, "live ingest", rlCounts(liveRecs), d.relays)

	// The same rows in one database, loaded three ways.
	path := filepath.Join(t.TempDir(), "load.db")
	conn := rlDB(t, path)
	for _, tx := range d.txs {
		rlInsertTx(t, conn, tx)
	}
	for _, o := range d.obs {
		rlInsertObs(t, conn, o)
	}
	cfg := &PacketStoreConfig{RetentionHours: 72, HotStartupHours: 6}
	for _, c := range []struct {
		name string
		cfg  *PacketStoreConfig
		load func(*PacketStore) error
		// partial: the store holds only the hot window (no fill)
		partial bool
	}{
		{"Load", nil, func(s *PacketStore) error { return s.Load() }, false},
		{"LoadChunked without the fill", cfg, func(s *PacketStore) error { return s.LoadChunked(7) }, true},
		{"RunStartupLoad", cfg, func(s *PacketStore) error { return s.RunStartupLoad(7) }, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			db, err := OpenDB(path)
			if err != nil {
				t.Fatal(err)
			}
			defer db.conn.Close()
			s := NewPacketStore(db, c.cfg)
			if err := c.load(s); err != nil {
				t.Fatal(err)
			}
			recs := s.asRebuildRecords()
			got := rlCounts(recs)
			if c.partial {
				// The hot window alone holds part of the messages: the
				// fill is what brings the rest, so RunStartupLoad below
				// proves the fill's messages are counted.
				if len(got) == 0 || len(got) >= len(d.relays) {
					t.Fatalf("hot window holds %d of %d messages; the test needs a fill", len(got), len(d.relays))
				}
				return
			}
			if c.cfg != nil && !s.backgroundLoadDone.Load() {
				t.Fatalf("background fill not done: %s", s.BackgroundLoadError())
			}
			if len(recs) != len(d.obs) {
				t.Fatalf("%d records for %d observations", len(recs), len(d.obs))
			}
			rlCompare(t, c.name, got, d.relays)
			for _, r := range recs {
				if int(r.fx.relays) != d.relays[r.fx.hash] {
					t.Fatalf("%s: facts carry %d repeaters, want %d", r.fx.hash, r.fx.relays, d.relays[r.fx.hash])
				}
			}
			le, lr := rlAnswer(t, liveRecs, newest)
			ge, gr := rlAnswer(t, recs, newest)
			if le == 0 || lr <= le {
				t.Fatalf("live answer: Echo-A %d ns of %d ns readable", le, lr)
			}
			if ge != le || gr != lr {
				t.Fatalf("after %s: Echo-A %d ns, readable %d ns; live ingest: %d ns, %d ns", c.name, ge, gr, le, lr)
			}
		})
	}
}
