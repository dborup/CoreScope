package main

import (
	"database/sql"
	"os"
	"path/filepath"
	"runtime"
	"runtime/pprof"
	"sort"
	"testing"
	"time"
)

// TestEvictionPass2033_Measure loads a synthetic store (bn534Data over six
// days) with the production LoadChunked and runs the per-minute eviction pass
// the ticker runs: each pass moves the retention cutoff one minute on, so it
// evicts the about one minute of packets a running server evicts. It prints
// each pass's write-lock time and evicted count, and with
// CORESCOPE_2033_PROFILE=file a CPU profile of the passes.
//
//	CORESCOPE_2033_EVICT=350000,2000,941000 CORESCOPE_2033_DB=/path/m2033.db go test -run EvictionPass2033_Measure -v -timeout 60m
func TestEvictionPass2033_Measure(t *testing.T) {
	if os.Getenv("CORESCOPE_2033_EVICT") == "" {
		t.Skip("set CORESCOPE_2033_EVICT=tx,nodes,obs to run")
	}
	numTx, numNodes, numObs := bn534Scale(t, "CORESCOPE_2033_EVICT")
	dbPath := os.Getenv("CORESCOPE_2033_DB")
	if dbPath == "" {
		dbPath = filepath.Join(t.TempDir(), "m2033.db")
	}
	if _, err := os.Stat(dbPath); err != nil {
		bn534WriteDB(t, dbPath, bn534Data(numTx, numNodes, numObs, 2033), numNodes)
		conn, err := sql.Open("sqlite", dbPath)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Exec(`UPDATE nodes SET lat = 55.0 + (rowid % 50) * 0.02, lon = 12.0 + (rowid / 50) * 0.025`); err != nil {
			t.Fatal(err)
		}
		conn.Close()
	}
	db, err := OpenDB(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.conn.Close()
	store := NewPacketStore(db, &PacketStoreConfig{})
	if err := store.LoadChunked(0); err != nil {
		t.Fatal(err)
	}
	store.mu.RLock()
	oldest, err := time.Parse(time.RFC3339, store.packets[0].FirstSeen)
	nTx, nObs := len(store.packets), store.totalObs
	store.mu.RUnlock()
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("loaded %d tx, %d obs; GOMAXPROCS=%d NumCPU=%d %s", nTx, nObs, runtime.GOMAXPROCS(0), runtime.NumCPU(), runtime.Version())

	if p := os.Getenv("CORESCOPE_2033_PROFILE"); p != "" {
		f, err := os.Create(p)
		if err != nil {
			t.Fatal(err)
		}
		pprof.StartCPUProfile(f)
		defer func() { pprof.StopCPUProfile(); f.Close() }()
	}
	const passes = 40
	var held []time.Duration
	evicted := 0
	for k := 1; k <= passes; k++ {
		cutoff := oldest.Add(time.Duration(k) * time.Minute)
		store.mu.Lock()
		store.retentionHours = time.Since(cutoff).Hours()
		t0 := time.Now()
		n := store.EvictStale()
		d := time.Since(t0)
		store.mu.Unlock()
		held = append(held, d)
		evicted += n
	}
	sort.Slice(held, func(i, j int) bool { return held[i] < held[j] })
	var sum time.Duration
	for _, d := range held {
		sum += d
	}
	t.Logf("%d passes evicted %d packets (%.1f a pass); write lock per pass: median %s, p90 %s, max %s, mean %s",
		passes, evicted, float64(evicted)/passes, held[passes/2].Round(time.Microsecond),
		held[passes*9/10].Round(time.Microsecond), held[passes-1].Round(time.Microsecond), (sum / passes).Round(time.Microsecond))
}
