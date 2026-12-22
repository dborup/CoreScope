package main

import (
	"database/sql"
	"fmt"
	"math/rand"
	"os"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"
)

// #1365 measurement harness. Nothing here runs in the normal suite:
//
//	CORESCOPE_1365_FIXTURE=/path/f.db CORESCOPE_1365_TX=200000 go test -run TestColdLoad1365Fixture
//	    writes a realistic fixture (see build1365Realistic)
//	CORESCOPE_1365_MEASURE=/path/f.db CORESCOPE_1365_MB=256 go test -run TestColdLoad1365Measure
//	    one capped cold load in this process, then prints time, window, memory and max RSS
//	go test -run '^$' -bench MemoryCapWindow1365
//	    the window query alone

// build1365Realistic writes nTx transmissions over seven days ending now in
// the production v3 schema with its indexes: 80 observers, raw frames of
// 40–120 bytes, 0–6 hop paths, and a heavy-tailed observation count per
// transmission (most 1–4, some tens, a few hundreds). About 1% of the ids
// are out of order against first_seen.
func build1365Realistic(tb testing.TB, path string, nTx int) {
	tb.Helper()
	conn, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=synchronous(OFF)")
	if err != nil {
		tb.Fatal(err)
	}
	defer conn.Close()
	for _, q := range []string{
		`CREATE TABLE transmissions (id INTEGER PRIMARY KEY, raw_hex TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, first_seen TEXT NOT NULL,
			route_type INTEGER, payload_type INTEGER, payload_version INTEGER, decoded_json TEXT, last_seen INTEGER NOT NULL DEFAULT 0)`,
		`CREATE TABLE observations (id INTEGER PRIMARY KEY, transmission_id INTEGER NOT NULL, observer_idx INTEGER, direction TEXT,
			snr REAL, rssi REAL, score INTEGER, path_json TEXT, timestamp INTEGER NOT NULL, resolved_path TEXT, raw_hex TEXT)`,
		`CREATE TABLE observers (rowid INTEGER PRIMARY KEY, id TEXT, name TEXT, iata TEXT)`,
		`CREATE TABLE nodes (pubkey TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL, last_seen TEXT, first_seen TEXT, frequency REAL)`,
		`CREATE TABLE schema_version (version INTEGER)`,
		`INSERT INTO schema_version (version) VALUES (3)`,
		`CREATE INDEX idx_transmissions_first_seen ON transmissions(first_seen)`,
		`CREATE INDEX idx_transmissions_last_seen ON transmissions(last_seen)`,
		`CREATE INDEX idx_observations_transmission_id ON observations(transmission_id)`,
		`CREATE INDEX idx_observations_observer_idx ON observations(observer_idx)`,
		`CREATE INDEX idx_observations_timestamp ON observations(timestamp)`,
	} {
		if _, err := conn.Exec(q); err != nil {
			tb.Fatalf("%v\n%s", err, q)
		}
	}
	rng := rand.New(rand.NewSource(1365))
	if _, err := conn.Exec("BEGIN"); err != nil {
		tb.Fatal(err)
	}
	for k := 1; k <= 80; k++ {
		if _, err := conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (?, ?, ?, 'CPH')`,
			k, fmt.Sprintf("%064X", k), fmt.Sprintf("Observer %02d", k)); err != nil {
			tb.Fatal(err)
		}
	}
	txStmt, err := conn.Prepare(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`)
	if err != nil {
		tb.Fatal(err)
	}
	defer txStmt.Close()
	obsStmt, err := conn.Prepare(`INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp) VALUES (?, ?, 'RX', ?, ?, ?, ?, ?)`)
	if err != nil {
		tb.Fatal(err)
	}
	defer obsStmt.Close()
	end := time.Now().UTC().Add(-time.Minute)
	span := 7 * 24 * time.Hour
	hexDigits := "0123456789ABCDEF"
	for id := 1; id <= nTx; id++ {
		at := end.Add(-span + time.Duration(float64(span)*float64(id)/float64(nTx)))
		if rng.Intn(100) == 0 { // out-of-order id: first_seen up to 6 h earlier
			at = at.Add(-time.Duration(rng.Int63n(int64(6 * time.Hour))))
		}
		raw := make([]byte, 80+rng.Intn(161))
		for i := range raw {
			raw[i] = hexDigits[rng.Intn(16)]
		}
		var nObs int
		switch r := rng.Float64(); {
		case r < 0.55:
			nObs = 1 + rng.Intn(4)
		case r < 0.90:
			nObs = 5 + rng.Intn(16)
		case r < 0.995:
			nObs = 20 + rng.Intn(61)
		default:
			nObs = 150 + rng.Intn(350)
		}
		lastSeen := at.Add(time.Duration(rng.Intn(120)) * time.Second)
		pt := []int{2, 4, 5, 1, 3}[rng.Intn(5)]
		decoded := fmt.Sprintf(`{"type":"P%d","pubKey":"%064x","name":"Node %d","text":"message %d with some body text"}`, pt, rng.Int63(), id%2000, id)
		if _, err := txStmt.Exec(id, string(raw), fmt.Sprintf("%016x", rng.Uint64()), at.Format(time.RFC3339), 1+rng.Intn(2), pt, decoded, lastSeen.Unix()); err != nil {
			tb.Fatal(err)
		}
		for j := 0; j < nObs; j++ {
			hops := rng.Intn(7)
			pj := "["
			for h := 0; h < hops; h++ {
				if h > 0 {
					pj += ","
				}
				pj += fmt.Sprintf(`"%02X"`, rng.Intn(256))
			}
			pj += "]"
			ts := at.Add(time.Duration(rng.Intn(120)) * time.Second).Unix()
			if _, err := obsStmt.Exec(id, 1+(id+j*7)%80, -15+rng.Float64()*25, -120+rng.Float64()*50, rng.Intn(10), pj, ts); err != nil {
				tb.Fatal(err)
			}
		}
		if id%50000 == 0 {
			if _, err := conn.Exec("COMMIT; BEGIN"); err != nil {
				tb.Fatal(err)
			}
		}
	}
	if _, err := conn.Exec("COMMIT"); err != nil {
		tb.Fatal(err)
	}
}

func TestColdLoad1365Fixture(t *testing.T) {
	path := os.Getenv("CORESCOPE_1365_FIXTURE")
	if path == "" {
		t.Skip("set CORESCOPE_1365_FIXTURE to write the measurement fixture")
	}
	n, _ := strconv.Atoi(os.Getenv("CORESCOPE_1365_TX"))
	if n <= 0 {
		n = 200000
	}
	build1365Realistic(t, path, n)
}

func TestColdLoad1365Measure(t *testing.T) {
	path := os.Getenv("CORESCOPE_1365_MEASURE")
	if path == "" {
		t.Skip("set CORESCOPE_1365_MEASURE to a fixture to measure one cold load")
	}
	mb, _ := strconv.Atoi(os.Getenv("CORESCOPE_1365_MB"))
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := NewPacketStore(db, &PacketStoreConfig{MaxMemoryMB: mb, RetentionHours: 168})
	t0 := time.Now()
	if err := s.LoadChunked(0); err != nil {
		t.Fatal(err)
	}
	elapsed := time.Since(t0)
	runtime.GC()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	var ru syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	maxRSS := float64(ru.Maxrss) / 1048576 // bytes on darwin
	if runtime.GOOS == "linux" {
		maxRSS = float64(ru.Maxrss) / 1024 // KiB on linux
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var minID, maxID int
	first, last := "", ""
	if len(s.packets) > 0 {
		minID, maxID = s.packets[0].ID, s.packets[0].ID
		first, last = s.packets[0].FirstSeen, s.packets[len(s.packets)-1].FirstSeen
		for _, tx := range s.packets {
			minID, maxID = min(minID, tx.ID), max(maxID, tx.ID)
		}
	}
	var spanH float64
	if a, ok := parseNodeAnalyticsTime(first); ok {
		if b, ok := parseNodeAnalyticsTime(last); ok {
			spanH = b.Sub(a).Hours()
		}
	}
	cov := s.nodeAnalyticsCoverageLocked(7, time.Now())
	fmt.Printf("MEASURE mb=%d load=%v tx=%d obs=%d ids=%d..%d span=%.1fh oldestLoaded=%s coverage=%.1fh reason=%s tracked=%.1fMB heapInuse=%.1fMB maxRSS=%.1fMB\n",
		mb, elapsed.Round(time.Millisecond), len(s.packets), s.totalObs, minID, maxID, spanH, s.oldestLoaded,
		cov.Seconds/3600, cov.Reason, float64(s.accountedBytes())/1048576, float64(ms.HeapInuse)/1048576, maxRSS)
}

// BenchmarkMemoryCapWindow1365 times the window query alone on a 100K
// transmission realistic fixture with a 256 MB budget.
func BenchmarkMemoryCapWindow1365(b *testing.B) {
	path := b.TempDir() + "/window.db"
	build1365Realistic(b, path, 100000)
	db, err := OpenDB(path)
	if err != nil {
		b.Fatal(err)
	}
	defer db.Close()
	s := NewPacketStore(db, &PacketStoreConfig{MaxMemoryMB: 256})
	maxPackets := int64(256*1048576) / estimateStoreTxBytesTypical(10)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w, err := s.memoryCapWindow(nil, maxPackets, 256*1048576)
		if err != nil || !w.bound {
			b.Fatalf("window %+v err %v", w, err)
		}
	}
}
