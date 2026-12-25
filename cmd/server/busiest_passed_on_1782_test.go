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
	"testing"
	"time"
)

// poCount is the walk's passed-on count for the key that starts with prefix.
func poCount(s *areaTrafficSnapshot, prefix string) int32 {
	for pk, n := range s.passedOn.byPK {
		if strings.HasPrefix(pk, prefix) {
			return n
		}
	}
	return 0
}

// poCounts is every non-zero count by the key's first four characters.
func poCounts(s *areaTrafficSnapshot) map[string]int32 {
	out := map[string]int32{}
	for pk, n := range s.passedOn.byPK {
		out[pk[:4]] = n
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
	if len(s.passedOn.byPK) != 0 {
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
	txs, recent := store.copyAreaTrafficTxs(from)
	if len(txs) != 6 || recent != 3 {
		t.Fatalf("copy %d, recent %d; want 6 and 3", len(txs), recent)
	}
	if _, r := store.copyAreaTrafficTxs(from.Add(48 * time.Hour)); r != 6 {
		t.Errorf("recent after the last = %d, want 6", r)
	}
	if _, r := store.copyAreaTrafficTxs(from.Add(-48 * time.Hour)); r != 0 {
		t.Errorf("recent before the first = %d, want 0", r)
	}
}

// The issue's example, Aalborg in December 2026: by every packet repeated
// the end station Epoch Storvorde A is second; by packets another repeater
// passed on it is last.
func TestPassedOnAalborgExample(t *testing.T) {
	rows := []struct {
		prefix, name     string
		repeated, passed int
	}{
		{"e101", "Epoch iBF Nørresundby", 1531, 1222},
		{"e102", "DK Aalborg Parkbyen", 1349, 1215},
		{"e103", "DK_9270 Hal9k Zepsus SS", 1276, 1135},
		{"e104", "Hal9k - Nørholm", 1095, 848},
		{"e105", "Epoch Storvorde A", 1496, 14},
	}
	var nodes []nodeInfo
	var txs []trafficTx
	for _, r := range rows {
		n := trNode("", r.prefix)
		n.Name = r.name
		nodes = append(nodes, n)
		// Passed on: another hop after it. Not passed on: it is the last
		// hop. The other hop is unknown, so it is counted for nobody.
		for i := 0; i < r.passed; i++ {
			txs = append(txs, trTx(RouteFlood, trPath(r.prefix, "9999")))
		}
		for i := r.passed; i < r.repeated; i++ {
			txs = append(txs, trTx(RouteFlood, trPath("9999", r.prefix)))
		}
	}
	s := buildAreaTraffic(trInput(t, nodes, txs))
	var list []DagiAreaRepeater
	for _, r := range rows {
		if got := int(poCount(s, r.prefix)); got != r.passed {
			t.Errorf("%s passed on %d, want %d", r.name, got, r.passed)
		}
		list = append(list, DagiAreaRepeater{PublicKey: r.prefix, Name: r.name, Relayed: r.repeated, PassedOn: int(poCount(s, r.prefix))})
	}
	sort.Slice(list, func(i, j int) bool { return dagiRepeaterLess(list[i], list[j]) })
	var got []string
	for _, r := range list {
		got = append(got, r.Name)
	}
	want := []string{"Epoch iBF Nørresundby", "DK Aalborg Parkbyen", "DK_9270 Hal9k Zepsus SS", "Hal9k - Nørholm", "Epoch Storvorde A"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("order = %v, want %v", got, want)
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
	byPK := map[string]int32{}
	w.store.mu.RLock()
	for _, tx := range w.store.packets {
		if ts, err := parseAnyRFC3339(tx.FirstSeen); err != nil || ts.Before(from) {
			continue
		}
		for _, h := range w.store.resolvedPubkeyReverse[tx.ID] {
			if pk, ok := byHash[h]; ok {
				byPK[pk]++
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
	byPK := map[string]int32{}
	for n, c := range counts {
		byPK[pk1002(n)] = c
	}
	w.store.passedOn.Store(&passedOnCounts{byPK: byPK, from: w.now.Add(-dagiAreaWindow), builtAt: w.now})
}

// Order: passed on, then relayed, then name and key. relayed keeps its
// meaning (the pass's resolved relay hops), and a repeater with 0 passed
// on, or a companion, is not listed.
func TestPassedOnPassRanks(t *testing.T) {
	w := poWorld(t, cfg1002())
	for i := 0; i < 3; i++ {
		w.addTx(time.Minute, 2, nil, n1002AarN)
	}
	w.addTx(time.Minute, 2, nil, n1002AarC)
	for i := 0; i < 10; i++ {
		w.addTx(time.Minute, 2, nil, n1002AarDead) // relays a lot, nobody passed it on
	}
	w.publishPassedOn(map[int]int32{n1002AarC: 5, n1002AarN: 5, n1002AarStale: 7, n1002AarDead: 0, n1002AarComp: 9})
	ov := w.overview("kommune=0751")
	got := []string{}
	for _, r := range ov.BusiestRepeaters {
		got = append(got, fmt.Sprintf("%s %d/%d", r.Name, r.PassedOn, r.Relayed))
	}
	if want := []string{"Aarhus stale 7/0", "Aarhus N 5/3", "Aarhus C 5/1"}; !reflect.DeepEqual(got, want) {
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
	byPK := make(map[string]int32, len(nodes))
	for i := range nodes {
		byPK[strings.ToLower(nodes[i].PublicKey)] = int32(i%500 + 1)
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
