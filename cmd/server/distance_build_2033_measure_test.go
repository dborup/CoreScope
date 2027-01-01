package main

import (
	"database/sql"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestDistanceBuild2033_Measure loads a synthetic store (bn534Data: Zipf relay
// load, log-normal observations per packet, nodes spread over about 1° so hops
// have a distance) with the production LoadChunked, then runs the lazy
// distance build the first visit triggers and prints:
//
//   - the build's wall time,
//   - the longest a reader waited for s.mu.RLock during it (how long the
//     build held the write lock at a stretch), and the longest a writer
//     waited for s.mu.Lock (what ingest and eviction wait for),
//   - the bytes allocated during the build, and the packets with a path.
//
// It uses only what the code before #2033 has too, so the same file gives
// the "before" numbers on the same database:
//
//	CORESCOPE_2033_MEASURE=350000,2000,941000 CORESCOPE_2033_DB=/path/m2033.db go test -run DistanceBuild2033_Measure -v -timeout 60m
func TestDistanceBuild2033_Measure(t *testing.T) {
	if os.Getenv("CORESCOPE_2033_MEASURE") == "" {
		t.Skip("set CORESCOPE_2033_MEASURE=tx,nodes,obs to run")
	}
	store := m2033LoadStore(t)

	var inputs int
	store.mu.RLock()
	for _, tx := range store.packets {
		if len(txGetParsedPath(tx)) > 0 {
			inputs++
		}
	}
	store.mu.RUnlock()

	for pass := 1; pass <= 3; pass++ {
		probe := m2033StartLockProbe(store)
		var before runtime.MemStats
		runtime.ReadMemStats(&before)
		t0 := time.Now()
		if pass > 1 {
			store.distDataGen.Add(1) // stale: the next trigger rebuilds
		}
		store.TriggerDistanceIndexBuild()
		for !store.DistanceIndexBuilt() {
			time.Sleep(2 * time.Millisecond)
		}
		wall := time.Since(t0)
		readWait, writeWait := probe.stop()
		var after runtime.MemStats
		runtime.ReadMemStats(&after)
		hops, paths := distIndexLen(store)
		t.Logf("pass %d: build %s; longest reader wait %s, longest writer wait %s; allocated %.1f MB; index %d hops, %d paths",
			pass, wall.Round(time.Millisecond), readWait.Round(time.Microsecond), writeWait.Round(time.Microsecond),
			float64(after.TotalAlloc-before.TotalAlloc)/1048576, hops, paths)
	}
	t.Logf("packets with a path (inputs the build copies): %d", inputs)
}

// m2033LoadStore opens (writing it first if missing) the measurement
// database and loads it with LoadChunked.
func m2033LoadStore(t *testing.T) *PacketStore {
	t.Helper()
	numTx, numNodes, numObs := bn534Scale(t, "CORESCOPE_2033_MEASURE")
	dbPath := os.Getenv("CORESCOPE_2033_DB")
	if dbPath == "" {
		dbPath = filepath.Join(t.TempDir(), "m2033.db")
	}
	if _, err := os.Stat(dbPath); err != nil {
		t0 := time.Now()
		bn534WriteDB(t, dbPath, bn534Data(numTx, numNodes, numObs, 2033), numNodes)
		conn, err := sql.Open("sqlite", dbPath)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Exec(`UPDATE nodes SET lat = 55.0 + (rowid % 50) * 0.02, lon = 12.0 + (rowid / 50) * 0.025`); err != nil {
			t.Fatal(err)
		}
		conn.Close()
		t.Logf("wrote %s in %s", dbPath, time.Since(t0).Round(time.Millisecond))
	}
	db, err := OpenDB(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.conn.Close() })
	store := NewPacketStore(db, &PacketStoreConfig{})
	t0 := time.Now()
	if err := store.LoadChunked(0); err != nil {
		t.Fatal(err)
	}
	store.mu.RLock()
	nTx, nObs := len(store.packets), store.totalObs
	store.mu.RUnlock()
	t.Logf("loaded %d tx, %d obs, %d nodes in %s; GOMAXPROCS=%d NumCPU=%d %s",
		nTx, nObs, numNodes, time.Since(t0).Round(time.Millisecond), runtime.GOMAXPROCS(0), runtime.NumCPU(), runtime.Version())
	return store
}

// m2033LockProbe is a reader and a writer that take s.mu in a loop, as
// requests and ingest do, and keep the longest wait each saw.
type m2033LockProbe struct {
	done                chan struct{}
	wg                  sync.WaitGroup
	readWait, writeWait atomic.Int64
}

func m2033StartLockProbe(s *PacketStore) *m2033LockProbe {
	p := &m2033LockProbe{done: make(chan struct{})}
	loop := func(lock, unlock func(), max *atomic.Int64, pause time.Duration) {
		defer p.wg.Done()
		for {
			select {
			case <-p.done:
				return
			default:
			}
			t0 := time.Now()
			lock()
			d := int64(time.Since(t0))
			unlock()
			if d > max.Load() {
				max.Store(d)
			}
			time.Sleep(pause)
		}
	}
	p.wg.Add(2)
	go loop(s.mu.RLock, s.mu.RUnlock, &p.readWait, 200*time.Microsecond)
	go loop(s.mu.Lock, s.mu.Unlock, &p.writeWait, time.Millisecond)
	return p
}

func (p *m2033LockProbe) stop() (readWait, writeWait time.Duration) {
	close(p.done)
	p.wg.Wait()
	return time.Duration(p.readWait.Load()), time.Duration(p.writeWait.Load())
}
