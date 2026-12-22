package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// #1365: a memory-capped cold load keeps the NEWEST eligible transmissions,
// sized by the observations actually in them, and reports the coverage it
// really has. Fixtures here are generated; no database is copied.

// row1365 is one generated transmission. Its id is its index + 1.
type row1365 struct {
	firstSeen time.Time
	lastSeen  int64 // unix seconds; ignored by the "legacy" schema
	obs       int
}

// build1365DB writes rows into a new SQLite file in one of three schemas:
//   - "legacy":   v2 observations (observer_id), no transmissions.last_seen
//   - "lastseen": v2 observations plus transmissions.last_seen (#1690 axis)
//   - "v3":       observations.observer_idx + integer timestamps + last_seen
//
// Observation j of a transmission is heard by observer j%64 over path j, so
// the store's (observer, path) dedup keeps every one of them.
func build1365DB(t testing.TB, schema string, rows []row1365) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cap1365.db")
	conn, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	lastSeenCol := ""
	if schema != "legacy" {
		lastSeenCol = ", last_seen INTEGER NOT NULL DEFAULT 0"
	}
	obsCols := "observer_id TEXT, observer_name TEXT, timestamp TEXT"
	if schema == "v3" {
		obsCols = "observer_idx INTEGER, timestamp INTEGER"
	}
	ddl := []string{
		`CREATE TABLE transmissions (id INTEGER PRIMARY KEY, raw_hex TEXT, hash TEXT, first_seen TEXT,
			route_type INTEGER, payload_type INTEGER, payload_version INTEGER, decoded_json TEXT` + lastSeenCol + `)`,
		`CREATE TABLE observations (id INTEGER PRIMARY KEY, transmission_id INTEGER, ` + obsCols + `,
			direction TEXT, snr REAL, rssi REAL, score INTEGER, path_json TEXT, raw_hex TEXT)`,
		`CREATE TABLE observers (rowid INTEGER PRIMARY KEY, id TEXT, name TEXT, iata TEXT)`,
		`CREATE TABLE nodes (pubkey TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL, last_seen TEXT, first_seen TEXT, frequency REAL)`,
		`CREATE TABLE schema_version (version INTEGER)`,
		`INSERT INTO schema_version (version) VALUES (1)`,
		`CREATE INDEX idx_transmissions_first_seen ON transmissions(first_seen)`,
		`CREATE INDEX idx_observations_transmission_id ON observations(transmission_id)`,
	}
	if schema != "legacy" {
		ddl = append(ddl, `CREATE INDEX idx_transmissions_last_seen ON transmissions(last_seen)`)
	}
	for _, q := range ddl {
		if _, err := conn.Exec(q); err != nil {
			t.Fatalf("%v\n%s", err, q)
		}
	}
	if _, err := conn.Exec("BEGIN"); err != nil {
		t.Fatal(err)
	}
	for k := 0; k < 64; k++ {
		if _, err := conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (?, ?, ?, 'CPH')`,
			k+1, fmt.Sprintf("OBS%02d", k), fmt.Sprintf("Observer %d", k)); err != nil {
			t.Fatal(err)
		}
	}
	txSQL := `INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json) VALUES (?, 'aabb', ?, ?, 1, 4, 1, ?)`
	if schema != "legacy" {
		txSQL = `INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen) VALUES (?, 'aabb', ?, ?, 1, 4, 1, ?, ?)`
	}
	txStmt, err := conn.Prepare(txSQL)
	if err != nil {
		t.Fatal(err)
	}
	defer txStmt.Close()
	obsSQL := `INSERT INTO observations (id, transmission_id, observer_id, observer_name, direction, snr, rssi, score, path_json, timestamp) VALUES (?, ?, ?, ?, 'RX', -5, -90, 5, ?, ?)`
	if schema == "v3" {
		obsSQL = `INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp) VALUES (?, ?, ?, 'RX', -5, -90, 5, ?, ?)`
	}
	obsStmt, err := conn.Prepare(obsSQL)
	if err != nil {
		t.Fatal(err)
	}
	defer obsStmt.Close()
	obsID := 1
	for i, r := range rows {
		id := i + 1
		fs := r.firstSeen.UTC().Format(time.RFC3339)
		args := []interface{}{id, fmt.Sprintf("h1365-%06d", id), fs, fmt.Sprintf(`{"pubKey":"pk%06d"}`, id)}
		if schema != "legacy" {
			args = append(args, r.lastSeen)
		}
		if _, err := txStmt.Exec(args...); err != nil {
			t.Fatalf("tx %d: %v", id, err)
		}
		for j := 0; j < r.obs; j++ {
			pj := fmt.Sprintf(`["%02x","%02x"]`, j%256, j/256)
			var err error
			if schema == "v3" {
				_, err = obsStmt.Exec(obsID, id, j%64+1, pj, r.firstSeen.Unix())
			} else {
				_, err = obsStmt.Exec(obsID, id, fmt.Sprintf("OBS%02d", j%64), fmt.Sprintf("Observer %d", j%64), pj, fs)
			}
			if err != nil {
				t.Fatalf("obs %d: %v", obsID, err)
			}
			obsID++
		}
	}
	if _, err := conn.Exec("COMMIT"); err != nil {
		t.Fatal(err)
	}
	return path
}

// rows1365 returns n transmissions one minute apart ending a minute ago,
// each with obsFor(id) observations (last_seen = first_seen).
func rows1365(n int, obsFor func(id int) int) []row1365 {
	end := time.Now().UTC().Add(-time.Minute).Truncate(time.Second)
	rows := make([]row1365, n)
	for i := range rows {
		fs := end.Add(-time.Duration(n-1-i) * time.Minute)
		rows[i] = row1365{firstSeen: fs, lastSeen: fs.Unix(), obs: obsFor(i + 1)}
	}
	return rows
}

func open1365(t testing.TB, path string, cfg *PacketStoreConfig) *PacketStore {
	t.Helper()
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return NewPacketStore(db, cfg)
}

// loadedIDRange asserts the loaded transmissions are exactly the ids
// [lo, hi] and returns lo and hi.
func loadedIDRange(t *testing.T, s *PacketStore) (lo, hi int) {
	t.Helper()
	s.mu.RLock()
	defer s.mu.RUnlock()
	if len(s.packets) == 0 {
		t.Fatal("nothing loaded")
	}
	lo, hi = s.packets[0].ID, s.packets[0].ID
	for _, tx := range s.packets {
		lo, hi = min(lo, tx.ID), max(hi, tx.ID)
	}
	if hi-lo+1 != len(s.packets) || len(s.byHash) != len(s.packets) {
		t.Fatalf("loaded ids %d..%d are not one contiguous run: %d packets, %d hashes", lo, hi, len(s.packets), len(s.byHash))
	}
	return lo, hi
}

// wantCapEdge asserts the honest coverage of a capped load: node analytics
// start just after the newest first_seen left out (or at the earliest loaded
// evidence, if later), and packet queries from before the edge go to SQL
// (oldestLoaded is at least the edge's next whole second).
func wantCapEdge(t *testing.T, s *PacketStore, edge time.Time) {
	t.Helper()
	s.mu.RLock()
	h := s.analyticsHistory
	oldest, first := s.oldestLoaded, s.packets[0].FirstSeen
	s.mu.RUnlock()
	if !h.cap || h.reason != "load_capped" || !h.known || !h.capEdge.Equal(edge) {
		t.Fatalf("capped load history = %+v; want cap, load_capped, known, capEdge %v", h, edge)
	}
	want := edge.Add(time.Nanosecond)
	if h.observedFrom.After(want) {
		want = h.observedFrom
	}
	if !h.from.Equal(want) {
		t.Fatalf("coverage from = %v; want %v (after the newest row left out)", h.from, want)
	}
	wantOldest := edge.Truncate(time.Second).Add(time.Second).Format(time.RFC3339)
	if first > wantOldest {
		wantOldest = first
	}
	if oldest != wantOldest {
		t.Fatalf("oldestLoaded = %q; want %q", oldest, wantOldest)
	}
}

// wantWithinBudget asserts the store's own byte accounting fits the budget.
func wantWithinBudget(t *testing.T, s *PacketStore, mb int) {
	t.Helper()
	s.mu.RLock()
	accounted, n := s.accountedBytes(), len(s.packets)
	s.mu.RUnlock()
	if accounted > int64(mb)*1048576 {
		t.Fatalf("accounted %.1f MiB > budget %d MiB (%d tx loaded)", float64(accounted)/1048576, mb, n)
	}
}

// Under a deliberately small cap, the loaded window is the newest contiguous
// id run, the poller resumes right above it, and coverage starts just after
// the newest row left out. Every supported schema.
func TestLoadChunked1365_CapKeepsNewestContiguous(t *testing.T) {
	for _, schema := range []string{"legacy", "lastseen", "v3"} {
		t.Run(schema, func(t *testing.T) {
			rows := rows1365(5000, func(int) int { return 1 })
			s := open1365(t, build1365DB(t, schema, rows), &PacketStoreConfig{MaxMemoryMB: 1})
			if err := s.LoadChunked(700); err != nil {
				t.Fatal(err)
			}
			lo, hi := loadedIDRange(t, s)
			if hi != 5000 || lo == 1 || lo != 5000-minCapPackets+1 {
				t.Fatalf("loaded ids %d..%d; want the newest %d (%d..5000)", lo, hi, minCapPackets, 5000-minCapPackets+1)
			}
			p := &Poller{store: s}
			if tx, obs := p.initialCursors(); tx != 5000 || obs != 5000 {
				t.Fatalf("poller cursors = %d/%d; want 5000/5000", tx, obs)
			}
			wantCapEdge(t, s, rows[lo-2].firstSeen)
			cov := s.nodeAnalyticsCoverageLocked(30, time.Now())
			if !cov.Partial || cov.Reason != "load_capped" || cov.Seconds < float64(minCapPackets-2)*60 {
				t.Fatalf("coverage = %+v; want partial load_capped over the ~%d loaded minutes", cov, minCapPackets)
			}
		})
	}
}

// Ids and first_seen need not agree (out-of-order ingest). The window is
// chosen by id, the order the poller resumes in, so the hand-off has no gap.
// Coverage starts after the NEWEST first_seen among the rows left out, even
// when loaded rows are older than it.
func TestLoadChunked1365_OutOfOrderIDs(t *testing.T) {
	rows := rows1365(3000, func(int) int { return 1 })
	late := rows[2989].firstSeen.Add(30 * time.Second) // left out, but newer than most loaded rows
	rows[9].firstSeen, rows[9].lastSeen = late, late.Unix()
	old := rows[0].firstSeen.Add(-24 * time.Hour) // loaded, but older than everything
	rows[2998].firstSeen, rows[2998].lastSeen = old, old.Unix()
	s := open1365(t, build1365DB(t, "lastseen", rows), &PacketStoreConfig{MaxMemoryMB: 1})
	if err := s.LoadChunked(400); err != nil {
		t.Fatal(err)
	}
	if lo, hi := loadedIDRange(t, s); lo != 2001 || hi != 3000 {
		t.Fatalf("loaded ids %d..%d; want 2001..3000", lo, hi)
	}
	wantCapEdge(t, s, late)
	if want := late.Add(time.Second).Format(time.RFC3339); s.oldestLoaded != want {
		t.Fatalf("oldestLoaded = %q; want %q, the second after the newest row left out", s.oldestLoaded, want)
	}
	if s.packets[0].FirstSeen != old.Format(time.RFC3339) {
		t.Fatalf("packets[0] = %s; the out-of-order loaded row should sort first", s.packets[0].FirstSeen)
	}
}

// The window follows the observations really in it: low and high fan-out,
// and a mixed window, all stay within the byte budget the store accounts,
// and still keep the newest ids. At high fan-out the window query is also
// shown to be one streamed SELECT closed at the first row that does not fit:
// it reads one row past the admitted window, never the whole maxPackets
// limit, and keeps only counters.
func TestLoadChunked1365_ObservationDensity(t *testing.T) {
	const mb, n = 24, 4500
	limit := int(int64(mb) * 1048576 / estimateStoreTxBytesTypical(10))
	cases := []struct {
		name   string
		obsFor func(id int) int
		check  func(t *testing.T, loaded int, read int64)
	}{
		{"low-2", func(int) int { return 2 }, func(t *testing.T, loaded int, _ int64) {
			// 2 obs/tx fits more than the ten-observation upper limit.
			if loaded != limit {
				t.Fatalf("loaded %d; want the upper limit %d", loaded, limit)
			}
		}},
		{"high-40", func(int) int { return 40 }, func(t *testing.T, loaded int, read int64) {
			if loaded < minCapPackets || loaded > 1700 {
				t.Fatalf("loaded %d at 40 obs/tx; want ~1500", loaded)
			}
			// read-1 rows were admitted (ids n down), then one did not fit;
			// the post-load trim may drop some of the oldest admitted rows.
			if read < int64(loaded)+1 || read >= int64(limit) {
				t.Fatalf("window query read %d rows for %d loaded (limit %d); want admitted+1, well under the limit", read, loaded, limit)
			}
		}},
		{"mixed", func(id int) int {
			if id > n-1000 {
				return 2
			}
			return 40
		}, func(t *testing.T, loaded int, _ int64) {
			if loaded <= 1000 || loaded > 2700 {
				t.Fatalf("loaded %d; want the 1000 sparse rows plus some dense ones", loaded)
			}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var read int64
			capWindowRowHook = func(r int64) error { read = r; return nil }
			t.Cleanup(func() { capWindowRowHook = nil })
			s := open1365(t, build1365DB(t, "v3", rows1365(n, c.obsFor)), &PacketStoreConfig{MaxMemoryMB: mb})
			if err := s.LoadChunked(700); err != nil {
				t.Fatal(err)
			}
			lo, hi := loadedIDRange(t, s)
			if hi != n {
				t.Fatalf("newest loaded id %d; want %d", hi, n)
			}
			if windowLo := int64(n) - read + 1; int64(lo) < windowLo {
				t.Fatalf("loaded from id %d, below the admitted window %d..%d", lo, windowLo, n)
			}
			wantWithinBudget(t, s, mb)
			c.check(t, hi-lo+1, read)
			// When the trim evicted admitted rows, coverage moves past them.
			s.mu.RLock()
			h, oldest, first := s.analyticsHistory, s.oldestLoaded, s.packets[0].FirstSeen
			s.mu.RUnlock()
			if !h.cap || h.capEdge.IsZero() || !h.from.After(h.capEdge) || oldest < first {
				t.Fatalf("history %+v oldestLoaded %q first %q; want capped from after the edge", h, oldest, first)
			}
			if trimmed := int64(lo) > int64(n)-read+1 && read <= int64(limit); trimmed && (h.reason != "memory_eviction" || !h.from.After(h.evictedFrom.Add(-time.Nanosecond))) {
				t.Fatalf("trimmed load history %+v; want memory_eviction from the evicted edge", h)
			}
		})
	}
}

// One transmission with an unusually large fan-out stops the window at it:
// the window stays contiguous and in budget rather than skipping over it.
// Inside the newest minCapPackets (the floor) it is admitted anyway.
func TestLoadChunked1365_SingleLargeTransmission(t *testing.T) {
	const mb = 16
	t.Run("beyond-floor", func(t *testing.T) {
		rows := rows1365(4000, func(id int) int {
			if id == 2500 {
				return 60000 // ~21 MB estimated, more than the whole budget
			}
			return 2
		})
		s := open1365(t, build1365DB(t, "lastseen", rows), &PacketStoreConfig{MaxMemoryMB: mb})
		if err := s.LoadChunked(500); err != nil {
			t.Fatal(err)
		}
		lo, hi := loadedIDRange(t, s)
		if lo < 2501 || hi != 4000 || 4000-lo+1 < minCapPackets {
			t.Fatalf("loaded ids %d..%d; want a newest run above the large transmission 2500", lo, hi)
		}
		s.mu.RLock()
		h := s.analyticsHistory
		s.mu.RUnlock()
		if !h.cap || !h.capEdge.Equal(rows[2499].firstSeen) || !h.from.After(h.capEdge) {
			t.Fatalf("history = %+v; want capped after the large transmission at %v", h, rows[2499].firstSeen)
		}
		wantWithinBudget(t, s, mb)
	})
	t.Run("inside-floor", func(t *testing.T) {
		rows := rows1365(4000, func(id int) int {
			if id == 3900 {
				return 60000
			}
			return 1
		})
		s := open1365(t, build1365DB(t, "lastseen", rows), &PacketStoreConfig{MaxMemoryMB: 1})
		if err := s.LoadChunked(500); err != nil {
			t.Fatal(err)
		}
		if lo, hi := loadedIDRange(t, s); lo != 3001 || hi != 4000 {
			t.Fatalf("loaded ids %d..%d; want the %d-row floor 3001..4000", lo, hi, minCapPackets)
		}
	})
}

// Retention: rows outside the retention window are neither loaded nor
// counted toward the cap, and they do not move the coverage edge.
func TestLoadChunked1365_RetentionWindow(t *testing.T) {
	rows := rows1365(5000, func(int) int { return 1 })
	ancient := time.Now().UTC().Add(-30 * 24 * time.Hour).Truncate(time.Second)
	for i := 0; i < 2000; i++ { // ids 1..2000 are outside retention
		rows[i].firstSeen, rows[i].lastSeen = ancient.Add(time.Duration(i)*time.Second), ancient.Unix()+int64(i)
	}
	// One retained-but-left-out row with an ancient first_seen (a re-heard
	// transmission) must not pull the edge back either.
	rows[2500].firstSeen = ancient
	s := open1365(t, build1365DB(t, "lastseen", rows), &PacketStoreConfig{MaxMemoryMB: 1, RetentionHours: 168})
	if err := s.LoadChunked(600); err != nil {
		t.Fatal(err)
	}
	if lo, hi := loadedIDRange(t, s); lo != 4001 || hi != 5000 {
		t.Fatalf("loaded ids %d..%d; want 4001..5000", lo, hi)
	}
	if s.loadWindowTotalInDB != 3000 {
		t.Fatalf("retained total = %d; want 3000", s.loadWindowTotalInDB)
	}
	wantCapEdge(t, s, rows[3999].firstSeen)
}

// Hot start: the cap applies inside the hot window and keeps its newest
// rows; oldestLoaded stays the hot cutoff the background fill continues
// from, which then loads no transmission twice. Coverage never claims the
// part of the hot window the cap left out.
func TestLoadChunked1365_HotStartThenBackgroundFill(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	rows := make([]row1365, 6000)
	for i := range rows {
		var at time.Time
		if i < 2000 { // ids 1..2000: 2..40 h old, below the 1 h hot window
			at = now.Add(-40*time.Hour + time.Duration(i)*time.Minute)
		} else { // ids 2001..6000: inside the hot window, one per 0.5 s
			at = now.Add(-50*time.Minute + time.Duration(i-2000)*500*time.Millisecond)
		}
		rows[i] = row1365{firstSeen: at, lastSeen: at.Unix(), obs: 1}
	}
	s := open1365(t, build1365DB(t, "lastseen", rows), &PacketStoreConfig{MaxMemoryMB: 1, RetentionHours: 168, HotStartupHours: 1})
	if err := s.LoadChunked(700); err != nil {
		t.Fatal(err)
	}
	if lo, hi := loadedIDRange(t, s); lo != 5001 || hi != 6000 {
		t.Fatalf("hot load ids %d..%d; want 5001..6000", lo, hi)
	}
	s.mu.RLock()
	hotOldest, h := s.oldestLoaded, s.analyticsHistory
	s.mu.RUnlock()
	if _, err := time.Parse(time.RFC3339, hotOldest); err != nil || hotOldest >= rows[4000].firstSeen.Format(time.RFC3339) {
		t.Fatalf("hot oldestLoaded = %q; want the hot cutoff the background fill continues from", hotOldest)
	}
	edge := rows[4999].firstSeen.Truncate(time.Second)
	if !h.cap || h.from.Before(edge) {
		t.Fatalf("hot capped history = %+v; want cap from after %v", h, edge)
	}
	s.loadBackgroundChunks()
	s.mu.RLock()
	n, hashes := len(s.packets), len(s.byHash)
	ids := make(map[int]bool, n)
	for _, tx := range s.packets {
		ids[tx.ID] = true
	}
	h = s.analyticsHistory
	s.mu.RUnlock()
	if n != hashes || n != len(ids) {
		t.Fatalf("background fill duplicated transmissions: %d packets, %d hashes, %d ids", n, hashes, len(ids))
	}
	if !ids[1] || !ids[2000] || ids[2001] || ids[5000] {
		t.Fatalf("after fill: id1=%v id2000=%v id2001=%v id5000=%v; want the older rows filled and the cap's gap left out",
			ids[1], ids[2000], ids[2001], ids[5000])
	}
	if !h.cap || h.from.Before(edge) {
		t.Fatalf("history after fill = %+v; must still start after %v", h, edge)
	}
}

// A memory cap that every eligible row fits under is not a capped load:
// history is available from the earliest evidence and packet queries keep
// the first loaded row as their floor.
func TestLoadChunked1365_CapButAllFit(t *testing.T) {
	s := open1365(t, build1365DB(t, "v3", rows1365(800, func(int) int { return 3 })), &PacketStoreConfig{MaxMemoryMB: 1})
	if err := s.LoadChunked(300); err != nil {
		t.Fatal(err)
	}
	if lo, hi := loadedIDRange(t, s); lo != 1 || hi != 800 {
		t.Fatalf("loaded ids %d..%d; want all 1..800", lo, hi)
	}
	s.mu.RLock()
	h, oldest, first := s.analyticsHistory, s.oldestLoaded, s.packets[0].FirstSeen
	s.mu.RUnlock()
	if h.cap || !h.capEdge.IsZero() || h.reason != "available_history" || oldest != first {
		t.Fatalf("history %+v oldestLoaded %q; want uncapped available_history from %q", h, oldest, first)
	}
}

// Transmissions the ingestor writes while the window is being sized are the
// poller's: the walk stops at the window's newest id, so they neither load
// nor hide that the window left rows out (with 1010 eligible rows and 20 new
// ones, an unbounded walk loads 1020 >= the 1010 counted, and a count-based
// "capped" check would report a complete load).
func TestLoadChunked1365_RowsWrittenDuringLoad(t *testing.T) {
	rows := rows1365(1010, func(int) int { return 1 })
	path := build1365DB(t, "legacy", rows)
	writer, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	now := time.Now().UTC().Format(time.RFC3339)
	capWindowRowHook = func(n int64) error {
		if n != 1 {
			return nil
		}
		for id := 1011; id <= 1030; id++ {
			if _, err := writer.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json) VALUES (?, 'aabb', ?, ?, 1, 4, 1, '{}')`,
				id, fmt.Sprintf("h1365-new-%d", id), now); err != nil {
				return err
			}
		}
		return nil
	}
	t.Cleanup(func() { capWindowRowHook = nil })
	s := open1365(t, path, &PacketStoreConfig{MaxMemoryMB: 1})
	if err := s.LoadChunked(0); err != nil {
		t.Fatal(err)
	}
	if lo, hi := loadedIDRange(t, s); lo != 11 || hi != 1010 {
		t.Fatalf("loaded ids %d..%d; want the window 11..1010 only", lo, hi)
	}
	wantCapEdge(t, s, rows[9].firstSeen)
	p := &Poller{store: s}
	if tx, _ := p.initialCursors(); tx != 1010 {
		t.Fatalf("poller resumes after %d; want 1010 so it ingests the 20 new rows", tx)
	}
}

// An aborted window query (an error mid-stream) fails the load before any
// row is merged; RunStartupLoad reaches its terminal failed state and the
// poller keeps the cursors captured before the load.
func TestLoadChunked1365_WindowAbort(t *testing.T) {
	boom := errors.New("window aborted")
	capWindowRowHook = func(n int64) error {
		if n == 5 {
			return boom
		}
		return nil
	}
	t.Cleanup(func() { capWindowRowHook = nil })
	s := open1365(t, build1365DB(t, "legacy", rows1365(3000, func(int) int { return 1 })), &PacketStoreConfig{MaxMemoryMB: 1})
	err := s.RunStartupLoad(500)
	if !errors.Is(err, boom) {
		t.Fatalf("RunStartupLoad err = %v; want the window abort", err)
	}
	s.mu.RLock()
	n := len(s.packets)
	s.mu.RUnlock()
	if n != 0 || s.LoadComplete() || !s.backgroundLoadFailed.Load() || !s.backgroundLoadDone.Load() {
		t.Fatalf("after abort: %d packets, complete=%v failed=%v done=%v", n, s.LoadComplete(), s.backgroundLoadFailed.Load(), s.backgroundLoadDone.Load())
	}
	if !strings.Contains(s.BackgroundLoadError(), "window aborted") {
		t.Fatalf("background error %q does not name the abort", s.BackgroundLoadError())
	}
	if c := s.pollStart.Load(); c == nil || c.transmissionID != 3000 {
		t.Fatalf("poll cursors = %+v; want the pre-load 3000", c)
	}
}

// Start-up hand-off after a capped load: a transmission committed after the
// load is broadcast by the poller, and none of the loaded window is.
func TestLoadChunked1365_CappedHandoffToPoller(t *testing.T) {
	rows := rows1365(3000, func(int) int { return 1 })
	path := build1365DB(t, "legacy", rows)
	s := open1365(t, path, &PacketStoreConfig{MaxMemoryMB: 1})
	if err := s.LoadChunked(400); err != nil {
		t.Fatal(err)
	}
	writer, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	now := time.Now().UTC().Format(time.RFC3339)
	if _, err := writer.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json) VALUES (3001, 'aabb', 'h1365-after', ?, 1, 4, 1, '{}')`, now); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Exec(`INSERT INTO observations (id, transmission_id, observer_id, observer_name, direction, snr, rssi, score, path_json, timestamp) VALUES (3001, 3001, 'OBS00', 'Observer 0', 'RX', -5, -90, 5, '[]', ?)`, now); err != nil {
		t.Fatal(err)
	}
	h := NewHub()
	c := &Client{send: make(chan []byte, 64)}
	h.clients[c] = true
	p := NewPoller(s.db, h, time.Millisecond)
	p.store = s
	done := make(chan struct{})
	go func() { defer close(done); p.Start() }()
	defer func() { p.Stop(); <-done }()
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	for {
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
			if msg.Data.ID != 3001 {
				t.Fatalf("poller re-broadcast loaded transmission %d", msg.Data.ID)
			}
			s.mu.RLock()
			_, ok := s.byTxID[3001]
			s.mu.RUnlock()
			if !ok {
				t.Fatal("broadcast transmission not merged into the store")
			}
			return
		case <-timer.C:
			t.Fatal("transmission committed after the capped load was never broadcast")
		}
	}
}
