package main

// #2033: random arrivals, path changes, first_seen changes (hash merge of an
// earlier duplicate), evictions, re-arrivals of evicted packets, merges and
// rehashes, injected between copy, compute and swap (per-transmission hook
// during the compute, at the swap hook, and from a concurrent goroutine
// while the swap loops), over several builds per seed. After every build the
// index must equal a full build under the write lock, record for record
// (multiset). Reaches the swap's last-resort round. From the independent
// review of #2040. DIST2033_SEEDS=100 runs more seeds than the default.

import (
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type rnd2033 struct {
	t        *testing.T
	s        *PacketStore
	d        *hm215DB
	r        *rand.Rand
	mu       sync.Mutex // serialises every op (DB writer, counters)
	maxID    int
	maxObs   int
	hopLen   map[int]int // tx id -> longest path hops written so far
	raws     map[int]string
	evictRaw []string // raws of txs that may have been evicted
	retH     int
	ops      map[string]int
	keyN     int
}

func (v *rnd2033) rawFor() string {
	v.keyN++
	return fmt.Sprintf("0A00D69FD7A5A7475DB07337749AE61FA53A4788E9%04X", v.keyN)
}

func (v *rnd2033) path(hops int) string {
	if hops == 0 {
		return "[]"
	}
	out := "["
	for h := 0; h < hops; h++ {
		if h > 0 {
			out += ","
		}
		// mostly resolvable relays 01..0c, sometimes an unknown hop
		k := 1 + v.r.Intn(d2033Relays)
		if v.r.Intn(10) == 0 {
			out += `"ee"`
			continue
		}
		out += fmt.Sprintf(`"%02x"`, k)
	}
	return out + "]"
}

// addTx writes one transmission (correct or stale hash) heard once.
func (v *rnd2033) addTx(age time.Duration, raw, hash string) int {
	v.maxID++
	id := v.maxID
	at := time.Now().UTC().Add(-age).Format(time.RFC3339)
	if hash == "" {
		hash = ComputeContentHash(raw)
	}
	v.d.tx(v.t, id, raw, hash, at, 4, hm215Advert(acct113PK(200)))
	hops := v.r.Intn(5)
	if v.r.Intn(8) == 0 {
		hops = 0
	}
	v.d.observation(v.t, id, v.r.Intn(4), v.path(hops), "", at)
	v.hopLen[id] = hops
	v.raws[id] = raw
	return id
}

// op runs one random mutation through the real ingest / eviction /
// migration paths.
func (v *rnd2033) op() {
	v.mu.Lock()
	defer v.mu.Unlock()
	switch k := v.r.Intn(100); {
	case k < 25: // new packets
		since := v.maxID
		for i := 0; i < 1+v.r.Intn(3); i++ {
			v.addTx(time.Duration(v.r.Intn(120))*time.Minute, v.rawFor(), "")
		}
		v.s.IngestNewFromDB(since, 1000)
		v.ops["arrive"]++
	case k < 50: // path change: an observation with a strictly longer path
		v.s.mu.RLock()
		var ids []int
		for _, tx := range v.s.packets {
			ids = append(ids, tx.ID)
		}
		v.s.mu.RUnlock()
		if len(ids) == 0 {
			return
		}
		since := v.d.obs
		for i := 0; i < 1+v.r.Intn(3); i++ {
			id := ids[v.r.Intn(len(ids))]
			hl := v.hopLen[id] + 1 + v.r.Intn(2)
			if hl > 9 {
				continue
			}
			v.hopLen[id] = hl
			at := time.Now().UTC().Add(-time.Duration(v.r.Intn(60)) * time.Minute).Format(time.RFC3339)
			v.d.observation(v.t, id, v.r.Intn(4), v.path(hl), "", at)
		}
		v.s.IngestNewObservations(since, 1000)
		v.ops["pathchange"]++
	case k < 65: // eviction of the oldest
		v.s.mu.RLock()
		n := len(v.s.packets)
		var oldest string
		if n > 0 {
			oldest = v.s.packets[0].FirstSeen
		}
		v.s.mu.RUnlock()
		if n < 5 || oldest == "" {
			return
		}
		ts, err := time.Parse(time.RFC3339, oldest)
		if err != nil {
			return
		}
		ageH := int(time.Since(ts).Hours())
		nh := ageH - 1 - v.r.Intn(6)
		if nh < 3 {
			return
		}
		v.retH = nh
		v.s.mu.Lock()
		v.s.retentionHours = float64(nh)
		v.s.mu.Unlock()
		if ev := v.s.RunEviction(); ev > 0 {
			v.ops["evict"]++
			v.ops["evicted"] += ev
		}
	case k < 75: // an evicted (or live) packet arrives again as a new row
		if len(v.evictRaw) == 0 {
			return
		}
		since := v.maxID
		v.addTx(time.Duration(v.r.Intn(30))*time.Minute, v.evictRaw[v.r.Intn(len(v.evictRaw))], "")
		v.s.IngestNewFromDB(since, 1000)
		v.ops["rearrive"]++
	case k < 88: // duplicate with a stale hash (+ earlier first_seen sometimes), then migrate: merge
		v.s.mu.RLock()
		var cand []*StoreTx
		for _, tx := range v.s.packets {
			if tx.RawHex != "" {
				cand = append(cand, tx)
			}
		}
		v.s.mu.RUnlock()
		if len(cand) == 0 {
			return
		}
		tgt := cand[v.r.Intn(len(cand))]
		v.s.mu.RLock()
		raw, fs := tgt.RawHex, tgt.FirstSeen
		v.s.mu.RUnlock()
		ts, err := time.Parse(time.RFC3339, fs)
		if err != nil {
			return
		}
		shift := time.Duration(v.r.Intn(120)-60) * time.Minute // earlier or later duplicate
		age := time.Since(ts.Add(shift))
		if age < time.Minute {
			age = time.Minute
		}
		if v.retH > 0 && age > time.Duration(v.retH-1)*time.Hour {
			age = time.Duration(v.retH-1) * time.Hour
		}
		since := v.maxID
		v.addTx(age, raw, fmt.Sprintf("stale-rv-%d", v.maxID+1))
		v.s.IngestNewFromDB(since, 1000)
		hm215Migrate(v.s, 1+v.r.Intn(50))
		v.ops["merge"]++
	default: // stale-hashed new packet, then migrate: rehash without collision
		since := v.maxID
		v.addTx(time.Duration(v.r.Intn(60))*time.Minute, v.rawFor(), fmt.Sprintf("stale-rv-%d", v.maxID+1))
		v.s.IngestNewFromDB(since, 1000)
		if v.r.Intn(2) == 0 {
			hm215Migrate(v.s, 1+v.r.Intn(50))
		}
		v.ops["rehash"]++
	}
}

func rnd2033Seeds() int {
	if n, err := strconv.Atoi(os.Getenv("DIST2033_SEEDS")); err == nil && n > 0 {
		return n
	}
	return 12
}

func TestDistanceBuild2033_RandomChangesDuringBuild(t *testing.T) {
	for seed := 1; seed <= rnd2033Seeds(); seed++ {
		for _, mode := range []string{"during", "control", "hammer"} {
			seed, mode := seed, mode
			t.Run(fmt.Sprintf("seed=%d/%s", seed, mode), func(t *testing.T) {
				rnd2033Run(t, int64(seed), mode)
			})
		}
	}
}

func rnd2033Run(t *testing.T, seed int64, mode string) {
	r := rand.New(rand.NewSource(seed))
	d := hm215Create(t)
	v := &rnd2033{t: t, d: d, r: r, hopLen: map[int]int{}, raws: map[int]string{}, ops: map[string]int{}}
	n := 60 + r.Intn(200)
	if mode == "hammer" {
		n = 1500 + r.Intn(1500)
	}
	// Spread ages over 3..200 hours so evictions bite gradually.
	for i := 0; i < n; i++ {
		raw := v.rawFor()
		age := time.Duration(3+r.Intn(197)) * time.Hour
		h := ""
		if r.Intn(10) == 0 {
			h = fmt.Sprintf("stale-rv-%d", v.maxID+1)
		}
		id := v.addTx(age, raw, h)
		if age > 100*time.Hour {
			v.evictRaw = append(v.evictRaw, v.raws[id])
		}
		// a few duplicate groups present at load
		if r.Intn(15) == 0 {
			v.addTx(age-time.Duration(r.Intn(60))*time.Minute, raw, fmt.Sprintf("stale-rv-%d", v.maxID+1))
		}
	}
	s := hm215OpenIdx(t, d, true)
	d2033SeedGPSNodes(s)
	v.s = s

	builds := 3 + r.Intn(3)
	rounds := map[int]int{}
	for b := 0; b < builds; b++ {
		if b > 0 {
			s.distDataGen.Add(1) // stale: a rebuild over a full live index
		}
		var computed atomic.Int64
		var stop atomic.Bool
		var wg sync.WaitGroup
		if mode == "hammer" {
			// one goroutine mutates without pause from the copy until the build is done
			s.distanceTxHook = func() {
				if computed.Add(1) == 1 {
					wg.Add(1)
					go func() {
						defer wg.Done()
						for !stop.Load() {
							v.op()
						}
					}()
				}
			}
			s.distanceSwapHook = nil
		} else if mode == "during" {
			// ops during the compute, at random transmissions (index 0 = right after the copy)
			at := map[int64]int{}
			for i := 0; i < 1+r.Intn(4); i++ {
				at[int64(r.Intn(n+1))] += 1 + r.Intn(3)
			}
			s.distanceTxHook = func() {
				c := computed.Add(1) - 1
				for i := 0; i < at[c]; i++ {
					v.op()
				}
			}
			swapOps := r.Intn(4)
			s.distanceSwapHook = func() {
				for i := 0; i < swapOps; i++ {
					v.op()
				}
				// keep mutating while the swap loops, from another goroutine
				if r2 := r.Intn(3); r2 > 0 {
					wg.Add(1)
					go func() {
						defer wg.Done()
						for !stop.Load() {
							v.op()
						}
					}()
				}
			}
		} else {
			s.distanceTxHook, s.distanceSwapHook = nil, nil
		}
		s.TriggerDistanceIndexBuild()
		distBuildWait(t, "the distance index to be built", func() bool {
			return !s.DistanceIndexBuilding() && s.DistanceIndexBuilt()
		})
		stop.Store(true)
		wg.Wait()
		s.distanceTxHook, s.distanceSwapHook = nil, nil
		if mode == "control" {
			// same kind of ops, but only after the build: plain incremental maintenance
			for i := 0; i < 2+r.Intn(8); i++ {
				v.op()
			}
		}
		s.mu.RLock()
		jn := s.distJournal
		s.mu.RUnlock()
		if jn != nil {
			t.Fatalf("build %d: journal left on after the build", b)
		}
		d2033AssertMatchesFreshBuild(t, s)
		_ = rounds
	}
	t.Logf("seed %d %s: %d builds, ops %v", seed, mode, builds, v.ops)
}
