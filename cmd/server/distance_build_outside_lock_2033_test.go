package main

import (
	"fmt"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// #2033: the full distance-index build computed every packet's records while
// it held the store's write lock, so every request waited for it (about 5 s
// at 700,000 packets). The build now copies its inputs under the read lock,
// computes without s.mu and swaps the result in under a short write lock.
// The tests count the work done under the write lock (a per-transmission
// probe that tries s.mu.TryRLock), not the clock.

const d2033Relays = 12

// d2033Store opens a store over n transmissions, each an advert from a GPS
// sender over three GPS relays, so every one of them yields distance
// records. Transmission i (1-based) has first_seen ages[i-1] ago when ages
// is given, one hour ago otherwise.
func d2033Store(t *testing.T, n int, ages ...time.Duration) (*PacketStore, *hm215DB) {
	t.Helper()
	d := hm215Create(t)
	for i := 1; i <= n; i++ {
		age := time.Hour
		if len(ages) >= i {
			age = ages[i-1]
		}
		d2033AddTx(t, d, i, age, d2033Path(i, 3))
	}
	s := hm215OpenIdx(t, d, true)
	d2033SeedGPSNodes(s)
	return s, d
}

// d2033AddTx writes transmission id, heard once over path, age ago.
func d2033AddTx(t *testing.T, d *hm215DB, id int, age time.Duration, path string) {
	t.Helper()
	at := time.Now().UTC().Add(-age).Format(time.RFC3339)
	raw := fmt.Sprintf("0A00D69FD7A5A7475DB07337749AE61FA53A4788E9%06X", id)
	d.tx(t, id, raw, ComputeContentHash(raw), at, 4, hm215Advert(acct113PK(200)))
	d.observation(t, id, id, path, "", at)
}

// d2033Path is a path of hops relays starting at relay 1 + i%d2033Relays.
func d2033Path(i, hops int) string {
	parts := make([]string, hops)
	for h := range parts {
		parts[h] = fmt.Sprintf("%q", fmt.Sprintf("%02x", 1+(i+h)%d2033Relays))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// d2033SeedGPSNodes gives the sender and every relay a position a few km
// apart. The cache does not expire during a test.
func d2033SeedGPSNodes(s *PacketStore) {
	nodes := []nodeInfo{{PublicKey: acct113PK(200), Name: "sender", Role: "companion", Lat: 55.00, Lon: 12.00, HasGPS: true}}
	for k := 1; k <= d2033Relays; k++ {
		nodes = append(nodes, nodeInfo{PublicKey: acct113PK(k), Name: fmt.Sprintf("relay%d", k), Role: "repeater",
			Lat: 55.0 + 0.02*float64(k), Lon: 12.0 + 0.01*float64(k%3), HasGPS: true})
	}
	s.cacheMu.Lock()
	s.nodeCache = nodes
	s.nodePM = buildPrefixMap(nodes)
	s.nodeCacheTime = time.Now().Add(time.Hour)
	s.cacheMu.Unlock()
}

// d2033Build triggers a build and waits until the index is current.
func d2033Build(t *testing.T, s *PacketStore) {
	t.Helper()
	s.TriggerDistanceIndexBuild()
	distBuildWait(t, "the distance index to be built", s.DistanceIndexBuilt)
}

// d2033LockProbe counts the transmissions the full build computes, and those
// it computes while s.mu is held for writing (TryRLock fails).
type d2033LockProbe struct{ computed, locked atomic.Int64 }

func (p *d2033LockProbe) install(s *PacketStore) {
	s.distanceTxHook = func() {
		p.computed.Add(1)
		if !s.mu.TryRLock() {
			p.locked.Add(1)
			return
		}
		s.mu.RUnlock()
	}
}

// The build computes no transmission under the write lock.
func TestDistanceBuild2033_ComputesOutsideWriteLock(t *testing.T) {
	const n = 64
	s, _ := d2033Store(t, n)
	var probe d2033LockProbe
	probe.install(s)

	d2033Build(t, s)

	if got := probe.computed.Load(); got != n {
		t.Fatalf("the build computed %d transmissions, want %d", got, n)
	}
	if got := probe.locked.Load(); got != 0 {
		t.Fatalf("the build computed %d of %d transmissions under the store's write lock, want 0", got, n)
	}
	if hops, paths := distIndexLen(s); hops == 0 || paths != n {
		t.Fatalf("index holds %d hop and %d path records, want some and %d", hops, paths, n)
	}
}

// d2033Keys renders the index as sorted record keys: everything a record
// serves, plus its transmission's ID.
func d2033Keys(hops []distHopRecord, paths []distPathRecord) []string {
	out := make([]string, 0, len(hops)+len(paths))
	for _, r := range hops {
		snr := "nil"
		if r.SNR != nil {
			snr = fmt.Sprint(*r.SNR)
		}
		out = append(out, fmt.Sprintf("hop|%d|%s|%s|%s|%s|%v|%s|%s|%s|%s|%s",
			r.tx.ID, r.FromName, r.FromPk, r.ToName, r.ToPk, r.Dist, r.Type, snr, r.Hash, r.Timestamp, r.HourBucket))
	}
	for _, r := range paths {
		out = append(out, fmt.Sprintf("path|%d|%s|%v|%d|%s|%v", r.tx.ID, r.Hash, r.TotalDist, r.HopCount, r.Timestamp, r.Hops))
	}
	sort.Strings(out)
	return out
}

// d2033AssertMatchesFreshBuild compares the index with a full build of the
// store as it is now, done under the write lock as before #2033: the same
// records, none lost and none twice.
func d2033AssertMatchesFreshBuild(t *testing.T, s *PacketStore) {
	t.Helper()
	meta := s.snapshotPathNodes()
	s.mu.Lock()
	got := d2033Keys(s.distHops, s.distPaths)
	saveHops, savePaths := s.distHops, s.distPaths
	s.buildDistanceIndex(meta)
	want := d2033Keys(s.distHops, s.distPaths)
	s.distHops, s.distPaths = saveHops, savePaths
	s.mu.Unlock()
	if strings.Join(got, "\n") == strings.Join(want, "\n") {
		return
	}
	gotSet, wantSet := map[string]int{}, map[string]int{}
	for _, k := range got {
		gotSet[k]++
	}
	for _, k := range want {
		wantSet[k]++
	}
	var diff []string
	for k, c := range gotSet {
		if wantSet[k] != c {
			diff = append(diff, fmt.Sprintf("index has %d, fresh build %d: %s", c, wantSet[k], k))
		}
	}
	for k, c := range wantSet {
		if _, ok := gotSet[k]; !ok {
			diff = append(diff, fmt.Sprintf("index has 0, fresh build %d: %s", c, k))
		}
	}
	sort.Strings(diff)
	if len(diff) > 12 {
		diff = append(diff[:12], fmt.Sprintf("... %d more", len(diff)-12))
	}
	t.Fatalf("index (%d records) differs from a fresh build (%d records):\n%s", len(got), len(want), strings.Join(diff, "\n"))
}

// d2033OnceAtSwap runs fn the first time a build reaches its swap, after it
// computed its records without s.mu and before it publishes them.
func d2033OnceAtSwap(s *PacketStore, fn func()) *atomic.Bool {
	var ran atomic.Bool
	s.distanceSwapHook = func() {
		if ran.CompareAndSwap(false, true) {
			fn()
		}
	}
	return &ran
}

// d2033TxRecords counts the hop and path records of transmission id.
func d2033TxRecords(s *PacketStore, id int) (hops, paths int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, r := range s.distHops {
		if r.tx.ID == id {
			hops++
		}
	}
	for _, r := range s.distPaths {
		if r.tx.ID == id {
			paths++
		}
	}
	return hops, paths
}

// Packets that arrive, change path or are evicted while the build computes
// end up in the index as a build under the write lock would have them: none
// lost, none twice. Both for the first build (the live index holds only what
// ingest appended) and for a rebuild over a full live index.
func TestDistanceBuild2033_ChangesDuringBuildAreKept(t *testing.T) {
	for _, rebuild := range []bool{false, true} {
		t.Run(fmt.Sprintf("rebuild=%v", rebuild), func(t *testing.T) {
			const n = 40
			ages := make([]time.Duration, n)
			for i := range ages {
				ages[i] = time.Hour
				if i < 5 {
					ages[i] = 100 * time.Hour // txs 1..5: evicted at retention 48h
				}
			}
			s, d := d2033Store(t, n, ages...)
			if rebuild {
				d2033Build(t, s)
				s.distDataGen.Add(1) // stale, as after the load completes
			}
			var probe d2033LockProbe
			probe.install(s)
			ran := d2033OnceAtSwap(s, func() {
				// New transmissions 41..43.
				for id := n + 1; id <= n+3; id++ {
					d2033AddTx(t, d, id, 30*time.Minute, d2033Path(id, 2))
				}
				s.IngestNewFromDB(n, 100)
				// A longer path for tx 10 (in the build) and tx 41 (new).
				since := d.obs
				at := time.Now().UTC().Add(-20 * time.Minute).Format(time.RFC3339)
				d.observation(t, 10, 3, d2033Path(10, 5), "", at)
				d.observation(t, n+1, 3, d2033Path(n+1, 4), "", at)
				s.IngestNewObservations(since, 100)
				// Retention evicts txs 1..5.
				s.mu.Lock()
				s.retentionHours = 48
				s.mu.Unlock()
				if ev := s.RunEviction(); ev != 5 {
					t.Errorf("eviction during the build removed %d transmissions, want 5", ev)
				}
			})

			d2033Build(t, s)

			if !ran.Load() {
				t.Fatal("the build never reached its swap")
			}
			if got := probe.locked.Load(); got != 0 {
				t.Fatalf("the build computed %d transmissions under the write lock, want 0", got)
			}
			if got := probe.computed.Load(); got != n {
				t.Fatalf("the build computed %d transmissions, want the %d it copied", got, n)
			}
			for id := 1; id <= 5; id++ {
				if h, p := d2033TxRecords(s, id); h != 0 || p != 0 {
					t.Errorf("evicted tx %d has %d hop and %d path records", id, h, p)
				}
			}
			for id, wantHops := range map[int]int{10: 5, n + 1: 4, n + 2: 2, n + 3: 2} {
				if h, p := d2033TxRecords(s, id); h != wantHops || p != 1 {
					t.Errorf("tx %d has %d hop and %d path records, want %d and 1", id, h, p, wantHops)
				}
			}
			d2033AssertMatchesFreshBuild(t, s)
		})
	}
}

// A packet changes path before every round of the swap, so the bounded loop
// runs out of rounds and drops the last change's stale records under the
// lock: each packet has the records of its new path only.
func TestDistanceBuild2033_LastRoundDropsWhatChanged(t *testing.T) {
	s, d := d2033Store(t, 40)
	longer := func(id int) {
		since := d.obs
		d.observation(t, id, 3, d2033Path(id, 5), "", time.Now().UTC().Add(-20*time.Minute).Format(time.RFC3339))
		s.IngestNewObservations(since, 100)
	}
	ran := d2033OnceAtSwap(s, func() { longer(10) })
	var rounds []int
	s.distanceSwapRoundHook = func(round int) {
		rounds = append(rounds, round)
		longer(10 + round)
	}
	d2033Build(t, s)
	if !ran.Load() || len(rounds) != distSwapMaxRounds-1 {
		t.Fatalf("rounds with the lock released: %v, want 1 to %d", rounds, distSwapMaxRounds-1)
	}
	for id := 10; id < 10+distSwapMaxRounds; id++ {
		if h, p := d2033TxRecords(s, id); h != 5 || p != 1 {
			t.Errorf("tx %d has %d hop and %d path records, want 5 and 1", id, h, p)
		}
	}
	d2033AssertMatchesFreshBuild(t, s)
}

// A content-hash migration that rehashes and merges while the build
// computes: the merged-away duplicate has no records, and every record
// carries the transmission's new hash.
func TestDistanceBuild2033_MigrationDuringBuild(t *testing.T) {
	d := hm215Create(t)
	for i := 1; i <= 20; i++ {
		d2033AddTx(t, d, i, time.Hour, d2033Path(i, 3))
	}
	early := time.Now().UTC().Add(-3 * time.Hour).Format(time.RFC3339)
	late := time.Now().UTC().Add(-2 * time.Hour).Format(time.RFC3339)
	dup := hm215Raw(9)
	sender := hm215Advert(acct113PK(200))
	d.tx(t, 60, dup, "stale-2033-60", early, 4, sender)
	d.tx(t, 61, dup, "stale-2033-61", late, 4, sender)
	d.tx(t, 62, hm215Raw(10), "stale-2033-62", early, 4, sender) // rehashed, no collision
	d.observation(t, 60, 1, d2033Path(60, 2), "", early)
	d.observation(t, 61, 2, d2033Path(61, 3), "", late)
	d.observation(t, 62, 1, d2033Path(62, 2), "", early)
	s := hm215OpenIdx(t, d, true)
	d2033SeedGPSNodes(s)
	ran := d2033OnceAtSwap(s, func() {
		// Tx 63 arrives during the build with a stale hash, so its journal
		// record carries the hash the migration then rewrites.
		d.tx(t, 63, hm215Raw(11), "stale-2033-63", late, 4, sender)
		d.observation(t, 63, 3, d2033Path(63, 3), "", late)
		s.IngestNewFromDB(62, 100)
		hm215Migrate(s, 100)
	})

	d2033Build(t, s)

	if !ran.Load() {
		t.Fatal("the build never reached its swap")
	}
	s.mu.RLock()
	gone, w := s.byTxID[61] == nil, s.byTxID[60]
	s.mu.RUnlock()
	if !gone || w == nil || w.Hash != ComputeContentHash(dup) {
		t.Fatalf("the migration did not merge 61 into 60 (61 gone=%v, 60=%v)", gone, w)
	}
	if h, p := d2033TxRecords(s, 61); h != 0 || p != 0 {
		t.Errorf("merged-away tx 61 has %d hop and %d path records", h, p)
	}
	for _, id := range []int{60, 62, 63} {
		if _, p := d2033TxRecords(s, id); p != 1 {
			t.Errorf("tx %d has %d path records, want 1", id, p)
		}
	}
	s.mu.RLock()
	for _, r := range s.distPaths {
		if r.Hash != r.tx.Hash || strings.HasPrefix(r.Hash, "stale-") {
			t.Errorf("tx %d path record carries hash %s, the transmission has %s", r.tx.ID, r.Hash, r.tx.Hash)
		}
	}
	s.mu.RUnlock()
	d2033AssertMatchesFreshBuild(t, s)
}

// Visits while a build computes outside the lock start no build of their
// own: concurrent triggers during the compute window leave one build.
func TestDistanceBuild2033_TriggersWhileComputingStartNoBuild(t *testing.T) {
	s, _ := d2033Store(t, 16)
	var builds atomic.Int32
	s.distanceBuildHook = func() { builds.Add(1) }
	d2033OnceAtSwap(s, func() {
		done := make(chan struct{})
		for i := 0; i < 8; i++ {
			go func() {
				s.TriggerDistanceIndexBuild()
				done <- struct{}{}
			}()
		}
		for i := 0; i < 8; i++ {
			<-done
		}
		if !s.DistanceIndexBuilding() || s.DistanceIndexBuilt() {
			t.Error("during the compute the gate does not report a build in flight")
		}
	})

	d2033Build(t, s)

	if n := builds.Load(); n != 1 {
		t.Fatalf("builds = %d, want 1", n)
	}
}
