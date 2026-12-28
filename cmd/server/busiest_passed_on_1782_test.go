package main

// #1782 — "Busiest repeaters" counts a packet for a repeater only when
// another repeater passed it on afterwards: the traffic walk's per-repeater
// count (dagi_traffic.go, passedOn) and the DAGI pass that ranks it
// (dagi_area_stats.go), read by the Areas card, Home, the digest and the
// kiosk.

import (
	"fmt"
	"reflect"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// poCount is the walk's passed-on count for the key that starts with prefix.
func poCount(s *areaTrafficSnapshot, prefix string) int32 {
	for pk, n := range s.passedOn.byPK {
		if strings.HasPrefix(pk, prefix) {
			return n.PassedOn
		}
	}
	return 0
}

// poCounts is every non-zero count by the key's first four characters.
func poCounts(s *areaTrafficSnapshot) map[string]int32 {
	out := map[string]int32{}
	for pk, n := range s.passedOn.byPK {
		if n.PassedOn != 0 {
			out[pk[:4]] = n.PassedOn
		}
	}
	return out
}

func poWalk(t *testing.T, txs ...trafficTx) *areaTrafficSnapshot {
	t.Helper()
	return buildAreaTraffic(trInput(t, trNodes(), txs))
}

// --- the walk's rule --------------------------------------------------------

// The last hop before the observer was not passed on by anybody we saw:
// it does not count. Every repeater with another hop after it does.
func TestPassedOnLastHopOnly(t *testing.T) {
	s := poWalk(t, trTx(RouteFlood, trPath("aa01", "bb02")))
	if got := poCounts(s); !reflect.DeepEqual(got, map[string]int32{"aa01": 1}) {
		t.Errorf("counts = %v, want aa01 only", got)
	}
}

func TestPassedOnMiddle(t *testing.T) {
	s := poWalk(t, trTx(RouteFlood, trPath("aa01", "bb02", "cc03")))
	if got := poCounts(s); !reflect.DeepEqual(got, map[string]int32{"aa01": 1, "bb02": 1}) {
		t.Errorf("counts = %v, want aa01 and bb02", got)
	}
}

// Two copies of one packet, with the repeater in the middle of one and
// last in the other: the packet counts once.
func TestPassedOnOncePerPacket(t *testing.T) {
	s := poWalk(t,
		trTx(RouteFlood, trPath("aa01", "bb02", "cc03"), trPath("aa01", "bb02"), trPath("bb02", "cc03")),
		trTx(RouteFlood, trPath("bb02", "dd04")),
	)
	if got := poCounts(s); !reflect.DeepEqual(got, map[string]int32{"aa01": 1, "bb02": 2}) {
		t.Errorf("counts = %v, want aa01 1, bb02 2 (once per packet)", got)
	}
}

// Direct copies, bridge TX copies and 1-byte paths count nothing.
func TestPassedOnFloodOnlyNamedOnly(t *testing.T) {
	bridge := trTx(RouteFlood, trPath("aa01", "bb02", "cc03"))
	bridge.observations[0].Direction = "tx"
	s := poWalk(t,
		trTx(RouteDirect, trPath("aa01", "bb02", "cc03")),
		trTx(RouteTransportDirect, trPath("aa01", "bb02")),
		bridge,
		trTx(RouteFlood, `["aa","bb","cc"]`),
		trTx(RouteFlood, trPath("aa01")),
		trTx(RouteFlood, `not json`),
	)
	if len(poCounts(s)) != 0 {
		t.Errorf("counts = %v, want none", poCounts(s))
	}
}

// A hop after the repeater counts when it is a hop, also when it cannot be
// named (unknown, a shared prefix) or placed: somebody passed the packet
// on. An unnamed repeater itself is never counted, and nothing before it
// is guessed.
func TestPassedOnUnnamedHopAfter(t *testing.T) {
	s := poWalk(t,
		trTx(RouteFlood, trPath("aa01", "9999")), // unknown
		trTx(RouteFlood, trPath("bb02", "2208")), // shared prefix
		trTx(RouteFlood, trPath("cc03", "1107")), // named, no position
		trTx(RouteFlood, trPath("1107", "dd04")), // the unplaced one is named: it counts
		trTx(RouteFlood, trPath("9999", "ff06")), // unknown first: nothing, ff06 is last
		trTx(RouteFlood, trPath("2208", "9999")), // nothing named
	)
	want := map[string]int32{"aa01": 1, "bb02": 1, "cc03": 1, "1107": 1}
	if got := poCounts(s); !reflect.DeepEqual(got, want) {
		t.Errorf("counts = %v, want %v", got, want)
	}
}

// A loop (the repeater twice in one path) counts once; an echo of one
// repeater is no hop after it.
func TestPassedOnLoopAndEcho(t *testing.T) {
	s := poWalk(t,
		trTx(RouteFlood, trPath("aa01", "bb02", "aa01", "cc03")),
		trTx(RouteFlood, trPath("dd04", "dd04")),
		trTx(RouteFlood, trPath("ff06", "ff06", "cc03")),
		trTx(RouteFlood, trPath("cc03", "aa01", "aa01")),
	)
	want := map[string]int32{"aa01": 1, "bb02": 1, "ff06": 1, "cc03": 1}
	if got := poCounts(s); !reflect.DeepEqual(got, want) {
		t.Errorf("counts = %v, want %v", got, want)
	}
}

// Only the transmissions from in.recent on (the last 24 h of the copy)
// count; the area traffic still walks all of them.
func TestPassedOnWindow(t *testing.T) {
	in := trInput(t, trNodes(), []trafficTx{
		trTx(RouteFlood, trPath("aa01", "bb02")),
		trTx(RouteFlood, trPath("cc03", "dd04")),
	})
	in.recent = 1
	s := buildAreaTraffic(in)
	if got := poCounts(s); !reflect.DeepEqual(got, map[string]int32{"cc03": 1}) {
		t.Errorf("counts = %v, want cc03 only", got)
	}
	if s.totals.Packets != 2 {
		t.Errorf("area traffic packets = %d, want 2 (the whole copy)", s.totals.Packets)
	}
	if !s.passedOn.from.Equal(in.passedFrom) {
		t.Errorf("from = %v", s.passedOn.from)
	}
}

// The walk counts a blacklisted repeater too (the DAGI pass filters with
// the config of its own time, so an unblacklisted repeater is not missing
// until the next walk), and a blacklisted hop after another repeater is a
// hop.
func TestPassedOnWalkKeepsBlacklistForThePass(t *testing.T) {
	in := trInput(t, trNodes(), []trafficTx{trTx(RouteFlood, trPath("aa01", "bb02", "cc03"))})
	in.blacklisted = func(pk string) bool { return strings.HasPrefix(pk, "bb02") }
	s := buildAreaTraffic(in)
	if got := poCounts(s); !reflect.DeepEqual(got, map[string]int32{"aa01": 1, "bb02": 1}) {
		t.Errorf("counts = %v", got)
	}
	if strings.Contains(fmt.Sprintf("%+v", s.layers), "bb02") {
		t.Error("the blacklisted key is in the area traffic")
	}
}

// The store copy marks where the last 24 h start, to the second (a
// fractional FirstSeen sorts before the whole second).
func TestPassedOnStoreCopyWindow(t *testing.T) {
	store := NewPacketStore(nil, nil)
	rt := RouteFlood
	from := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	for i, fs := range []string{"2026-12-24T11:00:00Z", "2026-12-24T11:59:59.900Z", "2026-12-24T11:59:59Z", "2026-12-24T12:00:00.000Z", "2026-12-24T12:00:00.5Z", "2026-12-25T11:00:00Z"} {
		tx := &StoreTx{ID: i + 1, RouteType: &rt, FirstSeen: fs}
		tx.Observations = []*StoreObs{{PathJSON: trPath("bb02", "cc03")}}
		store.packets = append(store.packets, tx)
	}
	// Sorted as the store keeps them: by the FirstSeen string.
	sort.SliceStable(store.packets, func(i, j int) bool { return store.packets[i].FirstSeen < store.packets[j].FirstSeen })
	store.packets = append(store.packets[:1], append([]*StoreTx{{ID: 99, FirstSeen: "2026-12-24T11:30:00Z"}}, store.packets[1:]...)...) // no observations: skipped
	txs, recent, _ := store.copyAreaTrafficTxs(from)
	if len(txs) != 6 || recent != 3 {
		t.Fatalf("copy %d, recent %d; want 6 and 3", len(txs), recent)
	}
	if _, r, _ := store.copyAreaTrafficTxs(from.Add(48 * time.Hour)); r != 6 {
		t.Errorf("recent after the last = %d, want 6", r)
	}
	if _, r, _ := store.copyAreaTrafficTxs(from.Add(-48 * time.Hour)); r != 0 {
		t.Errorf("recent before the first = %d, want 0", r)
	}
}

// The issue's example as a real mesh (review F6): the chain Nørresundby –
// Parkbyen – Zepsus, with Nørholm on the far side of Zepsus, and the end
// station Storvorde A beside an observer, hanging off Parkbyen. Storvorde
// repeats every packet Parkbyen sends its way, and its observer hears each
// such copy with Storvorde last; only its own neighbour's few packets are
// carried on past it. By packets repeated it is third; by packets passed on
// it is last, and the middle repeaters stay on top.
func TestPassedOnAalborgExample(t *testing.T) {
	const (
		N = "e101" // Epoch iBF Nørresundby
		P = "e102" // DK Aalborg Parkbyen
		H = "e103" // DK_9270 Hal9k Zepsus SS
		R = "e104" // Hal9k - Nørholm
		S = "e105" // Epoch Storvorde A, the end station
	)
	names := map[string]string{N: "Epoch iBF Nørresundby", P: "DK Aalborg Parkbyen", H: "DK_9270 Hal9k Zepsus SS", R: "Hal9k - Nørholm", S: "Epoch Storvorde A"}
	var nodes []nodeInfo
	for _, k := range []string{N, P, H, R, S} {
		n := trNode("", k)
		n.Name = names[k]
		nodes = append(nodes, n)
	}
	var txs []trafficTx
	for i := 0; i < 100; i++ { // Nørresundby → Parkbyen → Zepsus, and the copy Storvorde repeats to its observer
		txs = append(txs, trTx(RouteFlood, trPath(N, P, H), trPath(N, P, S)))
	}
	for i := 0; i < 60; i++ { // Nørholm → Zepsus → Parkbyen
		txs = append(txs, trTx(RouteFlood, trPath(R, H, P)))
	}
	for i := 0; i < 3; i++ { // Storvorde's own neighbour: carried on by Parkbyen
		txs = append(txs, trTx(RouteFlood, trPath(S, P, N)))
	}
	s := buildAreaTraffic(trInput(t, nodes, txs))
	// Repeated: the packets with the repeater anywhere in a path.
	repeated := map[string]int{N: 103, P: 163, H: 160, R: 60, S: 103}
	passed := map[string]int{N: 100, P: 103, H: 60, R: 60, S: 3}
	var byRepeated, byPassed []DagiAreaRepeater
	for k, name := range names {
		if got := int(poCount(s, k)); got != passed[k] {
			t.Errorf("%s passed on %d, want %d", name, got, passed[k])
		}
		byRepeated = append(byRepeated, DagiAreaRepeater{PublicKey: k, Name: name, Relayed: repeated[k]})
		byPassed = append(byPassed, DagiAreaRepeater{PublicKey: k, Name: name, Relayed: repeated[k], PassedOn: int(poCount(s, k))})
	}
	order := func(list []DagiAreaRepeater) []string {
		sort.Slice(list, func(i, j int) bool { return dagiRepeaterLess(list[i], list[j]) })
		out := []string{}
		for _, r := range list {
			out = append(out, r.Name)
		}
		return out
	}
	if got, want := order(byRepeated), []string{"DK Aalborg Parkbyen", "DK_9270 Hal9k Zepsus SS", "Epoch Storvorde A", "Epoch iBF Nørresundby", "Hal9k - Nørholm"}; !reflect.DeepEqual(got, want) {
		t.Errorf("by repeated = %v, want %v (the old measure puts the end station third)", got, want)
	}
	if got, want := order(byPassed), []string{"DK Aalborg Parkbyen", "Epoch iBF Nørresundby", "DK_9270 Hal9k Zepsus SS", "Hal9k - Nørholm", "Epoch Storvorde A"}; !reflect.DeepEqual(got, want) {
		t.Errorf("by passed on = %v, want %v", got, want)
	}
}

// --- the DAGI pass owns the list --------------------------------------------

// passRelays publishes, as a walk would, every relay hop of the window as
// passed on: the fixture of the tests written before #1782, whose relay
// counts then rank as they did.
func (w *world1002) passRelays() {
	byHash := map[uint64]string{}
	for n := 1; n <= 200; n++ {
		byHash[resolvedPubkeyHash(pk1002(n))] = pk1002(n)
	}
	from := w.now.Add(-dagiAreaWindow)
	byPK := map[string]nodeAreaRelay{}
	w.store.mu.RLock()
	for _, tx := range w.store.packets {
		if ts, err := parseAnyRFC3339(tx.FirstSeen); err != nil || ts.Before(from) {
			continue
		}
		for _, h := range w.store.resolvedPubkeyReverse[tx.ID] {
			if pk, ok := byHash[h]; ok {
				c := byPK[pk]
				c.Relayed++
				c.PassedOn++
				byPK[pk] = c
			}
		}
	}
	w.store.mu.RUnlock()
	w.store.passedOn.Store(&passedOnCounts{byPK: byPK, from: from, builtAt: w.now})
}

// poWorld is the DAGI world with the digest's tables.
func poWorld(t *testing.T, cfg *Config) *world1002 {
	return newWorld1002(t, cfg, seedM2)
}

// publishPassedOn puts counts by seed node into the store, as a walk does.
func (w *world1002) publishPassedOn(counts map[int]int32) {
	byPK := map[string]nodeAreaRelay{}
	for n, c := range counts {
		byPK[pk1002(n)] = nodeAreaRelay{Relayed: int(c), PassedOn: c}
	}
	w.store.passedOn.Store(&passedOnCounts{byPK: byPK, from: w.now.Add(-dagiAreaWindow), builtAt: w.now})
}

// Order: passed on, then relayed, then name and key. A repeater with
// zero passed on and a companion are not listed.
func TestPassedOnPassRanks(t *testing.T) {
	w := poWorld(t, cfg1002())
	w.store.passedOn.Store(&passedOnCounts{byPK: map[string]nodeAreaRelay{
		pk1002(n1002AarC):     {Relayed: 6, PassedOn: 5},
		pk1002(n1002AarN):     {Relayed: 8, PassedOn: 5},
		pk1002(n1002AarStale): {Relayed: 7, PassedOn: 7},
		pk1002(n1002AarDead):  {Relayed: 10},
		pk1002(n1002AarComp):  {Relayed: 9, PassedOn: 9},
	}})
	ov := w.overview("kommune=0751")
	got := []string{}
	for _, r := range ov.BusiestRepeaters {
		got = append(got, fmt.Sprintf("%s %d/%d", r.Name, r.PassedOn, r.Relayed))
	}
	if want := []string{"Aarhus stale 7/7", "Aarhus N 5/8", "Aarhus C 5/6"}; !reflect.DeepEqual(got, want) {
		t.Errorf("busiest = %v, want %v", got, want)
	}
	if ov.BusiestPending {
		t.Error("pending with counts published")
	}
	if a, b := (DagiAreaRepeater{Name: "A", PassedOn: 1, Relayed: 9}), (DagiAreaRepeater{Name: "B", PassedOn: 2}); !dagiRepeaterLess(b, a) {
		t.Error("passed on ranks before relayed")
	}
}

// Before the first walk the list is empty and says so; it never falls
// back to the relayed order.
func TestPassedOnPendingBeforeFirstWalk(t *testing.T) {
	w := poWorld(t, cfg1002())
	w.addTx(time.Minute, 2, nil, n1002AarN)
	ov := w.overview("kommune=0751")
	if !ov.BusiestPending || len(ov.BusiestRepeaters) != 0 {
		t.Errorf("pending %v, busiest %+v", ov.BusiestPending, ov.BusiestRepeaters)
	}
	if body := w.get("/api/analytics/dagi-area?kommune=0751").Body.String(); !strings.Contains(body, `"busiestRepeaters":[]`) || !strings.Contains(body, `"busiestPending":true`) {
		t.Errorf("body = %s", body)
	}
	if d := w.digest("?kommune=0751").BusiestRepeaters; d == nil || !d.Pending || len(d.Repeaters) != 0 {
		t.Errorf("digest = %+v", d)
	}
}

// With the recomputers running, the first walk's counts replace a pending
// pass at once (one pass), not one analytics cycle later.
func TestPassedOnFirstWalkReplacesPendingPass(t *testing.T) {
	w := poWorld(t, cfg1002())
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	if !w.overview("kommune=0751").BusiestPending {
		t.Fatal("not pending before the walk")
	}
	runs := w.store.recompDagiAreas.ComputeRuns()
	w.publishPassedOn(map[int]int32{n1002AarN: 4})
	ov := w.overview("kommune=0751")
	if ov.BusiestPending || len(ov.BusiestRepeaters) != 1 || ov.BusiestRepeaters[0].PassedOn != 4 {
		t.Errorf("after the walk: pending %v, busiest %+v", ov.BusiestPending, ov.BusiestRepeaters)
	}
	w.overview("kommune=0751")
	if got := w.store.recompDagiAreas.ComputeRuns() - runs; got != 1 {
		t.Errorf("passes after the walk = %d, want 1", got)
	}
}

// Hidden and blacklisted repeaters (node blacklist, hidden name prefix,
// observer blacklist) are never ranked, and a change of the blacklist is
// answered by a new pass with the walk's counts, both ways.
func TestPassedOnHiddenAndBlacklistChange(t *testing.T) {
	cfg := cfg1002()
	w := poWorld(t, cfg)
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	w.publishPassedOn(map[int]int32{n1002Black: 9, n1002Prefix: 8, n1002ObsBlack: 7, n1002AarN: 3, n1002AarC: 2})
	names := func() []string {
		out := []string{}
		for _, r := range w.overview("kommune=0751").BusiestRepeaters {
			out = append(out, r.Name)
		}
		return out
	}
	if got := names(); !reflect.DeepEqual(got, []string{"Aarhus N", "Aarhus C"}) {
		t.Errorf("busiest = %v", got)
	}
	cfg.SetNodeBlacklist([]string{pk1002(n1002AarN)})
	if got := names(); !reflect.DeepEqual(got, []string{"Black", "Aarhus C"}) {
		t.Errorf("after the blacklist change = %v, want Black back and Aarhus N gone", got)
	}
	national := []string{}
	for _, r := range w.digest("").BusiestRepeaters.Repeaters {
		national = append(national, r.Name)
	}
	if !reflect.DeepEqual(national, []string{"Black", "Aarhus C"}) {
		t.Errorf("national = %v", national)
	}
}

// The national list has the repeaters in no area too; an area's list only
// its own. The card, the digest and the badge read one pass: the same
// order and numbers.
func TestPassedOnNationalAndScopeAgree(t *testing.T) {
	w := poWorld(t, cfg1002())
	w.publishPassedOn(map[int]int32{n1002NoGPS: 6, n1002Abroad: 5, n1002AarC: 2, n1002KbhK: 1})
	national := repeaterNames(w.digest("").BusiestRepeaters.Repeaters)
	if want := []string{"No GPS 6", "Flensburg 5", "Aarhus C 2", "Kbh K 1"}; !reflect.DeepEqual(national, want) {
		t.Errorf("national = %v, want %v", national, want)
	}
	ov := w.overview("kommune=0751")
	if d := w.digest("?kommune=0751").BusiestRepeaters; !reflect.DeepEqual(d.Repeaters, ov.BusiestRepeaters) || d.Pending != ov.BusiestPending {
		t.Errorf("digest %+v, card %+v", d, ov.BusiestRepeaters)
	}
}

// The background walk publishes its counts to the store, where the pass
// reads them.
func TestPassedOnRecomputePublishes(t *testing.T) {
	srv, _ := newAreaLinksServer(t, dagiSeedConfig())
	if srv.store.passedOn.Load() != nil {
		t.Fatal("counts before the walk")
	}
	srv.recomputeAreaTraffic()
	p := srv.store.passedOn.Load()
	if p == nil || p != srv.areaTrafficSnap.Load().passedOn {
		t.Fatalf("counts after the walk = %+v", p)
	}
	if !p.from.Equal(p.builtAt.Add(-dagiAreaWindow)) {
		t.Errorf("window %v .. %v, want 24 h", p.from, p.builtAt)
	}
}

// --- perf --------------------------------------------------------------------

// The DAGI pass of BenchmarkDagiAreaStats2K5_140K with a walk's counts for
// every node (the worst case for the ranking: every repeater is a
// candidate in every list it belongs to). Before #1782 the same benchmark
// ranked by the relay counts; compare with it.
func BenchmarkDagiAreaStats2K5_140KPassedOn(b *testing.B) {
	store := perfWorld1002(b, 2500, 140000)
	nodes, _ := store.getCachedNodesAndPM()
	byPK := make(map[string]nodeAreaRelay, len(nodes))
	for i := range nodes {
		byPK[strings.ToLower(nodes[i].PublicKey)] = nodeAreaRelay{Relayed: i%500 + 1, PassedOn: int32(i%500 + 1)}
	}
	store.passedOn.Store(&passedOnCounts{byPK: byPK})
	b.ReportAllocs()
	b.ResetTimer()
	var st *dagiAreaStats
	for i := 0; i < b.N; i++ {
		st = store.computeDagiAreaStats(store.dagiAreaClock())
	}
	b.ReportMetric(float64(st.lockHeld.Microseconds())/1000, "lock-ms")
	if len(st.busiest) != dagiAreaTopRepeaters {
		b.Fatalf("national list %d", len(st.busiest))
	}
}

// --- review round 1 ----------------------------------------------------------

// F1: the walk waits for the whole startup load (LoadChunked and the hot
// background fill). Before it, nothing is published and the pages stay
// pending; a walk over part of the store would read as the whole 24 h.
func TestPassedOnWalkWaitsForStartupLoad(t *testing.T) {
	srv, _ := newDagiServer(t, dagiSeedConfig(), "memory")
	if got := srv.recomputeAreaTraffic(); got != areaTrafficNotReady {
		t.Fatalf("walk during the startup load = %v, want not ready", got)
	}
	if srv.store.passedOn.Load() != nil || srv.areaTrafficSnap.Load() != nil {
		t.Fatal("a walk was published during the startup load")
	}
	srv.store.signalStartupLoadDone()
	if got := srv.recomputeAreaTraffic(); got != areaTrafficBuilt || srv.store.passedOn.Load() == nil {
		t.Errorf("walk after the startup load = %v, counts %v", got, srv.store.passedOn.Load())
	}
}

// F1: the loop builds the first walk as soon as the startup load ends, not
// a retry or an interval later.
func TestAreaTrafficLoopBuildsWhenLoaded(t *testing.T) {
	var ready atomic.Bool
	var builds atomic.Int32
	built := make(chan struct{}, 4)
	build := func() areaTrafficTry {
		builds.Add(1)
		if !ready.Load() {
			return areaTrafficNotReady
		}
		built <- struct{}{}
		return areaTrafficBuilt
	}
	loaded, stop := make(chan struct{}), make(chan struct{})
	defer close(stop)
	go runAreaTrafficLoop(build, time.Hour, time.Hour, loaded, stop)
	for builds.Load() < 1 {
		time.Sleep(time.Millisecond)
	}
	ready.Store(true)
	close(loaded)
	select {
	case <-built:
	case <-time.After(5 * time.Second):
		t.Fatal("no walk after the startup load ended")
	}
	time.Sleep(20 * time.Millisecond)
	if n := builds.Load(); n != 2 {
		t.Errorf("builds = %d, want 2 (the first try, then one at the load's end)", n)
	}
}

// F2: a pass that fails after a walk is published is forced once for that
// walk, not on every request; the next walk may force one more.
func TestPassedOnFailedPassForcedOncePerWalk(t *testing.T) {
	var panicking atomic.Bool
	var tries atomic.Int32
	w := poWorld(t, cfg1002())
	now := w.now
	w.store.dagiAreaNow = func() time.Time {
		if panicking.Load() {
			tries.Add(1)
			panic("review F2: the pass fails")
		}
		return now
	}
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	if !w.overview("kommune=0751").BusiestPending {
		t.Fatal("not pending before the walk")
	}
	panicking.Store(true)
	w.publishPassedOn(map[int]int32{n1002AarN: 4})
	for i := 0; i < 5; i++ {
		if !w.overview("kommune=0751").BusiestPending {
			t.Fatal("a failed pass replaced the pending one")
		}
	}
	if n := tries.Load(); n != 1 {
		t.Errorf("passes for one walk = %d, want 1", n)
	}
	w.publishPassedOn(map[int]int32{n1002AarN: 5})
	w.overview("kommune=0751")
	w.overview("kommune=0751")
	if n := tries.Load(); n != 2 {
		t.Errorf("passes after a second walk = %d, want 2", n)
	}
	panicking.Store(false)
	w.publishPassedOn(map[int]int32{n1002AarN: 6})
	if ov := w.overview("kommune=0751"); ov.BusiestPending || len(ov.BusiestRepeaters) != 1 || ov.BusiestRepeaters[0].PassedOn != 6 {
		t.Errorf("after a good pass: pending %v, busiest %+v", ov.BusiestPending, ov.BusiestRepeaters)
	}
}

// The load ends before the resolver and node snapshot are ready: the loop
// keeps retrying (#1785 review: a missing timer Reset would never fire
// again, and the lists would say "Still counting" for good).
func TestAreaTrafficLoopRetriesWhenNotReadyAtLoad(t *testing.T) {
	var ready atomic.Bool
	var builds atomic.Int32
	built := make(chan struct{}, 4)
	build := func() areaTrafficTry {
		builds.Add(1)
		if !ready.Load() {
			return areaTrafficNotReady
		}
		built <- struct{}{}
		return areaTrafficBuilt
	}
	loaded, stop := make(chan struct{}), make(chan struct{})
	defer close(stop)
	go runAreaTrafficLoop(build, time.Hour, 50*time.Millisecond, loaded, stop)
	close(loaded)
	for deadline := time.Now().Add(5 * time.Second); builds.Load() < 2; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("no try at the load's end")
		}
	}
	ready.Store(true)
	select {
	case <-built:
	case <-time.After(5 * time.Second):
		t.Fatal("no retry after a load that ended before the walk was ready")
	}
}
