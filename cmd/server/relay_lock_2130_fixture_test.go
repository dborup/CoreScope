package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// #2130 fixture: a store shaped like a busy network after a load, at any
// size. 2,000 repeaters (lock2130Opts.nodes) with unique 2-byte prefixes, 100 observers that are
// no node and 20 repeaters that also observe and report their own
// transmissions, transmissions spread over the last seven days (so a 24 h
// window holds a seventh), obsPerTx observations each with 0..5 raw hops.
// byPathHop holds the display paths, byNode the resolved hops of every
// observation, as after a load. Observation paths come from a pool, so
// memory goes to the observations rather than to copies of the same text.
//
// Every transmission is first seen between 10 and 50 minutes past a whole
// hour of age, so no relay window (1 h, 24 h, the hours of the airtime)
// changes its answer when two passes read the clock minutes apart: the
// passes' results can be compared exactly.
const (
	lock2130Nodes     = 2000 // default of lock2130Opts.nodes
	lock2130Observers = 100
	lock2130Reporters = 20
	lock2130PathPool  = 1 << 14
	lock2130Span      = 7 * 24 * time.Hour
)

type lock2130Path struct {
	json   string
	relays []int
}

// lock2130Opts shapes the fixture beyond its size (#2143). The zero value
// is the #2130 fixture.
type lock2130Opts struct {
	nodes int // repeaters (and distinct origins); 0: lock2130Nodes
	// pathsPerTx > 0 gives each transmission that many distinct observation
	// paths, reused by its other observations: real observations of one
	// transmission share most of their paths, so byNode holds ~8 keys per
	// transmission at 3 instead of ~40 at 16 distinct paths.
	pathsPerTx int
	// advertClock gives every advert a timestamp (the node's clock, 0..59 s
	// behind), so the clock-skew passes have samples to work on.
	advertClock bool
}

// lock2130EnvOpts reads the options from LOCK2130_NODES,
// LOCK2130_PATHS_PER_TX and LOCK2130_ADVERT_CLOCK=1 (benchmarks only).
func lock2130EnvOpts() lock2130Opts {
	num := func(name string) int {
		v, err := strconv.Atoi(os.Getenv(name))
		if err != nil || v < 0 {
			return 0
		}
		return v
	}
	return lock2130Opts{nodes: num("LOCK2130_NODES"), pathsPerTx: num("LOCK2130_PATHS_PER_TX"),
		advertClock: os.Getenv("LOCK2130_ADVERT_CLOCK") == "1"}
}

// lock2130Builder adds transmissions to its store; the caller holds s.mu
// for writing once the store is shared.
type lock2130Builder struct {
	opts      lock2130Opts
	s         *PacketStore
	keys      []string
	pool      []lock2130Path
	ownPath   []string
	observers []string
	snrs      []float64
	rssis     []float64
	raw       []string
	nextTx    int
	nextObs   int
}

// lock2130Age is the age of the i-th of n transmissions: spread over
// lock2130Span oldest first, each squeezed into minutes 10..50 of its hour.
func lock2130Age(i, n int) time.Duration {
	a := time.Duration(n-1-i) * (lock2130Span / time.Duration(n))
	return a.Truncate(time.Hour) + 10*time.Minute + (a%time.Hour)*2/3
}

func newLock2130Builder(tb testing.TB) *lock2130Builder {
	tb.Helper()
	return newLock2130BuilderWith(tb, lock2130Opts{})
}

func newLock2130BuilderWith(tb testing.TB, opts lock2130Opts) *lock2130Builder {
	tb.Helper()
	if opts.nodes <= 0 {
		opts.nodes = lock2130Nodes
	}
	db := setupTestDB(tb)
	b := &lock2130Builder{opts: opts, s: NewPacketStore(db, nil), keys: make([]string, opts.nodes)}
	seen := time.Now().UTC().Format(time.RFC3339)
	if _, err := db.conn.Exec("BEGIN"); err != nil {
		tb.Fatal(err)
	}
	for i := range b.keys {
		b.keys[i] = fmt.Sprintf("%04x", i*32+1) + strings.Repeat("ab", 30)
		if _, err := db.conn.Exec("INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, 'repeater', ?)", b.keys[i], fmt.Sprintf("Node %d", i), seen); err != nil {
			tb.Fatal(err)
		}
	}
	if _, err := db.conn.Exec("COMMIT"); err != nil {
		tb.Fatal(err)
	}
	hop := func(k string) string { return `"` + strings.ToUpper(k[:4]) + `"` }
	b.pool = make([]lock2130Path, lock2130PathPool)
	for p := range b.pool {
		n := p % 6
		hops := make([]string, n)
		relays := make([]int, n)
		for h := range hops {
			relays[h] = (p*7 + h*13 + 1) % opts.nodes
			hops[h] = hop(b.keys[relays[h]])
		}
		b.pool[p] = lock2130Path{json: "[" + strings.Join(hops, ",") + "]", relays: relays}
	}
	// Own reports: the reporter's own hop ends the path (null in
	// resolved_path, so it is not in byNode).
	b.ownPath = make([]string, lock2130Reporters)
	for r := range b.ownPath {
		b.ownPath[r] = "[" + hop(b.keys[(r*11+5)%opts.nodes]) + "," + hop(b.keys[r]) + "]"
	}
	b.observers = make([]string, lock2130Observers+lock2130Reporters)
	for i := range b.observers {
		if i < lock2130Observers {
			b.observers[i] = fmt.Sprintf("obs%03d", i)
		} else {
			b.observers[i] = strings.ToUpper(b.keys[i-lock2130Observers])
		}
	}
	b.snrs, b.rssis = make([]float64, 40), make([]float64, 40)
	for i := range b.snrs {
		b.snrs[i], b.rssis[i] = float64(i)/2-10, float64(-120+i)
	}
	b.raw = []string{strings.Repeat("AB", 40), strings.Repeat("CD", 90), strings.Repeat("EF", 120)}
	return b
}

// addObs appends the k-th observation of transmission t to tx and indexes
// its resolved hops and observer (not the display path: see addTx).
func (b *lock2130Builder) addObs(tx *StoreTx, t, k int) *StoreObs {
	s := b.s
	pk := k
	if n := b.opts.pathsPerTx; n > 0 {
		pk = k % n
	}
	p := b.pool[(t*31+pk*17)%lock2130PathPool]
	path := p.json
	for _, r := range p.relays {
		s.addToByNode(tx, b.keys[r]) // the resolved hops
	}
	observer, dir := b.observers[(t+k)%lock2130Observers], "rx"
	if k == 0 && t%3 == 0 { // a repeater's report of its own transmission
		r := t % lock2130Reporters
		observer, dir, path = b.observers[lock2130Observers+r], "tx", b.ownPath[r]
	} else if (t+k)%9 == 0 {
		observer = b.observers[lock2130Observers+(t+k)%lock2130Reporters]
	}
	b.nextObs++
	o := &StoreObs{ID: b.nextObs, TransmissionID: tx.ID, ObserverID: observer, ObserverName: observer, Direction: dir,
		SNR: &b.snrs[(t+k)%len(b.snrs)], RSSI: &b.rssis[(t*3+k)%len(b.rssis)], PathJSON: path, Timestamp: tx.FirstSeen}
	tx.Observations = append(tx.Observations, o)
	s.byObserver[observer] = append(s.byObserver[observer], o)
	s.totalObs++
	return o
}

// addTx stores one transmission first seen at ts with obsPerTx
// observations, as a load indexes it.
func (b *lock2130Builder) addTx(ts time.Time, obsPerTx int) *StoreTx {
	s := b.s
	t := b.nextTx
	b.nextTx++
	origin := b.keys[t%len(b.keys)]
	pt, rt := []int{PayloadADVERT, PayloadGRP_TXT, PayloadTXT_MSG, PayloadGRP_TXT, PayloadREQ}[t%5], RouteFlood
	if t%7 == 0 {
		rt = RouteDirect
	}
	field := "srcPubKey"
	if pt == PayloadADVERT {
		field = "pubKey"
	}
	first := ts.UTC().Format(time.RFC3339)
	decoded := `{"` + field + `":"` + origin + `"}`
	if pt == PayloadADVERT && b.opts.advertClock {
		decoded = fmt.Sprintf(`{"pubKey":"%s","timestamp":%d}`, origin, ts.Unix()-int64(t%len(b.keys)%60))
	}
	tx := &StoreTx{ID: t + 1, Hash: fmt.Sprintf("l2130%07d", t), FirstSeen: first, LatestSeen: first, RawHex: b.raw[t%3],
		PayloadType: &pt, RouteType: &rt, DecodedJSON: decoded}
	s.addToByNode(tx, origin)
	tx.Observations = make([]*StoreObs, 0, obsPerTx)
	for k := 0; k < obsPerTx; k++ {
		b.addObs(tx, t, k)
	}
	pickBestObservation(tx)
	tx.ObservationCount = len(tx.Observations)
	addTxToPathHopIndex(s.byPathHop, tx)
	s.packets = append(s.packets, tx)
	s.byHash[tx.Hash], s.byTxID[tx.ID] = tx, tx
	s.byPayloadType[pt] = append(s.byPayloadType[pt], tx)
	return tx
}

// lock2130Store builds the fixture with nTx transmissions and obsPerTx
// observations each. It returns the store and the repeater keys.
func lock2130Store(tb testing.TB, nTx, obsPerTx int) (*PacketStore, []string) {
	tb.Helper()
	b := lock2130StoreBuilder(tb, nTx, obsPerTx)
	return b.s, b.keys
}

func lock2130StoreBuilder(tb testing.TB, nTx, obsPerTx int) *lock2130Builder {
	tb.Helper()
	return lock2130StoreBuilderWith(tb, nTx, obsPerTx, lock2130Opts{})
}

func lock2130StoreBuilderWith(tb testing.TB, nTx, obsPerTx int, opts lock2130Opts) *lock2130Builder {
	tb.Helper()
	b := newLock2130BuilderWith(tb, opts)
	now := time.Now()
	b.s.packets = make([]*StoreTx, 0, nTx)
	for i := 0; i < nTx; i++ {
		b.addTx(now.Add(-lock2130Age(i, nTx)), obsPerTx)
	}
	b.s.loaded = true
	b.s.backgroundLoadDone.Store(true)
	return b
}

// writerWait is what a writer saw while run held (or shared) s.mu: the
// longest it waited for the write lock after it found the lock taken, and
// how long run took.
type writerWait struct {
	maxWait, total time.Duration
	waits          int // write-lock acquisitions that had to wait
}

// probeLockHold runs run while a writer keeps asking for s.mu the way the
// poller does: whenever it finds the lock held it blocks on Lock, so Go's
// RWMutex admits no new reader until it got it. Its longest wait is the
// longest stretch in which the store admitted no request because of run.
func probeLockHold(s *PacketStore, run func()) writerWait {
	var out writerWait
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-done:
				return
			default:
			}
			if s.mu.TryLock() {
				s.mu.Unlock()
				time.Sleep(20 * time.Microsecond)
				continue
			}
			t0 := time.Now()
			s.mu.Lock()
			w := time.Since(t0)
			s.mu.Unlock()
			out.waits++
			if w > out.maxWait {
				out.maxWait = w
			}
		}
	}()
	t0 := time.Now()
	run()
	out.total = time.Since(t0)
	close(done)
	wg.Wait()
	return out
}
