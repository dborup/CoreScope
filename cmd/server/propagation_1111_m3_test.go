package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// #1111 M3: "Lifted conditions now" (GET /api/analytics/propagation/now).
//
// Window arithmetic: propM3Start is 12:00 UTC. warm() makes the first live
// poll at 12:00 and steps the clock to 13:00, so 60 minutes are held. At
// 13:00 the current 10-minute slot is 13:00-13:10 and the window is that
// slot and the five before it: 12:10 to now.

var propM3Start = time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)

type propM3Feed struct {
	t     *testing.T
	s     *PacketStore
	nodes []nodeInfo
	now   time.Time
	id    int
}

func propM3Store(t *testing.T, nodes []nodeInfo) *propM3Feed {
	f := &propM3Feed{t: t, nodes: nodes, now: propM3Start}
	f.s = &PacketStore{prop: newPropagationIndex(), propClock: func() time.Time { return f.now }}
	return f
}

// path is a flood observation of pairs' hops, chained.
func propM3Path(hops ...string) string { return `["` + strings.Join(hops, `","`) + `"]` }

// tx is a new flood transmission first seen at `at` with one observation
// per path.
func (f *propM3Feed) tx(at time.Time, paths ...string) *StoreTx {
	f.id++
	tx := propTx(f.id, RouteFlood, at)
	for _, p := range paths {
		o := propObs("x", p)
		o.ID = f.id*100 + len(tx.Observations)
		tx.Observations = append(tx.Observations, o)
	}
	return tx
}

// live feeds every observation of txs through the live hook, as one poll.
func (f *propM3Feed) live(txs ...*StoreTx) {
	var refs []propObsRef
	for _, tx := range txs {
		for _, o := range tx.Observations {
			refs = append(refs, propObsRef{tx, o})
		}
	}
	f.s.propIngestObsLocked(f.nodes, refs)
}

// edges feeds txPer live transmissions per pair, first seen at `at`.
func (f *propM3Feed) edges(at time.Time, txPer int, pairs ...[2]string) {
	var txs []*StoreTx
	for _, p := range pairs {
		for k := 0; k < txPer; k++ {
			txs = append(txs, f.tx(at, propM3Path(p[0], p[1])))
		}
	}
	f.live(txs...)
}

// tick is a live poll with one observation and no long hop (a direct
// packet): it keeps ingest fresh.
func (f *propM3Feed) tick() {
	f.id++
	tx := propTx(f.id, RouteDirect, f.now, propObs("x", `["A000","B000"]`))
	tx.Observations[0].ID = f.id * 100
	f.live(tx)
}

// advance steps the clock by d, with a live poll every 5 minutes.
func (f *propM3Feed) advance(d time.Duration) {
	end := f.now.Add(d)
	for f.now.Before(end) {
		step := 5 * time.Minute
		if rem := end.Sub(f.now); rem < step {
			step = rem
		}
		f.now = f.now.Add(step)
		f.tick()
	}
}

// warm makes the first live poll now and holds 60 minutes of live ingest.
func (f *propM3Feed) warm() {
	f.tick()
	f.advance(time.Hour)
}

func (f *propM3Feed) eval() PropagationNowResponse {
	return f.s.propNowCompute()
}

// Plan: X >= 10 and Yh >= 5 in the window. 9 packets over 5 edges and 10
// packets over 4 edges are normal; 10 over 5 is lifted. Both >= pinned.
func TestPropagationNow_Thresholds_1111(t *testing.T) {
	cases := []struct {
		name     string
		edges    int
		extra    int // packets added to (or taken off) pair 0's 2
		packets  int
		hubEdges int
		state    string
	}{
		{"9 packets / 5 edges", 5, -1, 9, 5, "normal"},
		{"10 packets / 4 edges", 4, 2, 10, 4, "normal"},
		{"10 packets / 5 edges", 5, 0, 10, 5, "lifted"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := propM3Store(t, propM2aNodes(0, 6))
			f.warm()
			at := f.now.Add(-5 * time.Minute)
			for i := 0; i < c.edges; i++ {
				n := 2
				if i == 0 {
					n += c.extra
				}
				f.edges(at, n, propM2aPair(0, i))
			}
			got := f.eval()
			if got.Packets != c.packets || got.HubEdges != c.hubEdges || got.State != c.state || got.Lifted != (c.state == "lifted") {
				t.Fatalf("got %+v, want packets %d hubEdges %d state %s", got, c.packets, c.hubEdges, c.state)
			}
		})
	}
}

// Plan: the window slides over 10-minute slots: the current slot and the
// five before it. A slot drops out once the clock passes into the seventh.
func TestPropagationNow_SlidingWindowAcrossSlotBoundary_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 10))
	f.warm() // now 13:00, window from 12:10
	f.edges(propM3Start.Add(10*time.Minute-time.Second), 2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	if got := f.eval(); got.Packets != 0 || got.State != "normal" {
		t.Fatalf("12:09:59 is before the window: %+v", got)
	}
	f.edges(propM3Start.Add(10*time.Minute), 2, propM2aPair(0, 5), propM2aPair(0, 6), propM2aPair(0, 7), propM2aPair(0, 8), propM2aPair(0, 9))
	if got := f.eval(); got.Packets != 10 || got.HubEdges != 5 || got.State != "lifted" {
		t.Fatalf("12:10:00 is the window's first slot: %+v", got)
	}
	f.advance(10*time.Minute - time.Second) // 13:09:59, same slot
	if got := f.eval(); got.State != "lifted" {
		t.Fatalf("13:09:59: %+v", got)
	}
	f.advance(time.Second) // 13:10:00, the window starts at 12:20
	if got := f.eval(); got.Packets != 0 || got.HubEdges != 0 || got.State != "normal" {
		t.Fatalf("13:10:00, the 12:10 slot left the window: %+v", got)
	}
}

// Plan: slot reuse after 60 minutes. A slot's ring place is taken by the
// slot 60 minutes later, which starts empty; a late observation of a
// transmission from before the window is dropped (addTx's window check;
// at()'s own guard against an older slot is pinned in PerSlotCap).
func TestPropagationNow_SlotReuseAfter60Minutes_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 6))
	f.warm()
	old := f.tx(propM3Start.Add(15*time.Minute), propM3Path("A000", "B000"))
	f.live(old)
	f.advance(time.Hour)                                           // 14:00
	f.edges(propM3Start.Add(75*time.Minute), 1, propM2aPair(0, 1)) // 13:15: the same ring place as 12:15
	late := f.tx(propM3Start.Add(15*time.Minute), propM3Path("A002", "B002"))
	f.live(late)
	sl := &f.s.prop.now.slots[propNowSlotOf(propM3Start.Add(75*time.Minute).Unix())%propNowSlots]
	if len(sl.pairs) != 1 || len(sl.edges) != 1 || sl.edges[0] != propM3EdgeKey(f, "A001", "B001") {
		t.Fatalf("reused slot holds %d pairs, %d edges: want the 13:15 transmission only", len(sl.pairs), len(sl.edges))
	}
	if got := f.eval(); got.Packets != 1 || got.HubEdges != 1 {
		t.Fatalf("got %+v", got)
	}
}

func propM3EdgeKey(f *propM3Feed, a, b string) propEdgeKey {
	r := f.s.prop.r
	k, _ := r.edgeKey(r.resolve(a), r.resolve(b))
	return k
}

// Plan: hub collapse. A star of 6 edges around one node is Yh 0 however
// many packets cross it; with 5 unrelated edges added it is Yh 5. Two hubs
// are both dropped.
func TestPropagationNow_HubCollapse_1111(t *testing.T) {
	nodes := append(propM2aNodes(0, 5), propNode("c000", "repeater", 50.0), propNode("c100", "repeater", 50.0))
	for i := 0; i < 6; i++ {
		nodes = append(nodes, propNode(fmt.Sprintf("d0%02x", i), "repeater", 52.0))
	}
	f := propM3Store(t, nodes)
	f.warm()
	at := f.now.Add(-time.Minute)
	for i := 0; i < 6; i++ {
		f.edges(at, 3, [2]string{"C000", fmt.Sprintf("D0%02X", i)})
	}
	if got := f.eval(); got.Packets != 18 || got.HubEdges != 0 || got.State != "normal" {
		t.Fatalf("a star lifted: %+v", got)
	}
	// a second star around c100 over the same leaves: both hubs dropped
	for i := 0; i < 3; i++ {
		f.edges(at, 1, [2]string{"C100", fmt.Sprintf("D0%02X", i)})
	}
	if got := f.eval(); got.HubEdges != 0 {
		t.Fatalf("two stars: %+v", got)
	}
	f.edges(at, 1, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	if got := f.eval(); got.HubEdges != 5 || got.State != "lifted" {
		t.Fatalf("stars plus 5 unrelated edges: %+v", got)
	}
}

// Plan: persistent and hidden edges count toward neither X nor Yh, and the
// response names neither. A transmission that crosses one of them and a
// counted edge counts once.
func TestPropagationNow_PersistentAndHiddenExcluded_1111(t *testing.T) {
	nodes := append(propM2aNodes(0, 5),
		propNode("e100", "repeater", 50.0), propNode("e200", "repeater", 53.6), // persistent, 400 km
		propNode("f100", "repeater", 50.0), propNode("f200", "repeater", 55.8)) // hidden, 645 km
	f := propM3Store(t, nodes)
	f.s.config = &Config{NodeBlacklist: []string{propKey("f200")}}
	f.warm()
	r := f.s.prop.r
	for d := 1; d <= 7; d++ { // a bulk load: persistent edge history, no slot
		f.s.prop.addTx(r, propTx(9000+d, RouteFlood, f.now.Add(-time.Duration(d)*24*time.Hour), propObs("x", propM3Path("E100", "E200"))))
	}
	at := f.now.Add(-time.Minute)
	f.edges(at, 2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2))
	f.edges(at, 4, [2]string{"E100", "E200"}, [2]string{"F100", "F200"})
	// the same two edges again in another slot: still not counted
	f.edges(at.Add(-2*propNowSlotMinutes*time.Minute), 4, [2]string{"E100", "E200"}, [2]string{"F100", "F200"})
	// one transmission over pair 3 and the persistent edge: counts once
	f.live(f.tx(at, propM3Path("A003", "B003"), propM3Path("E100", "E200")))
	f.edges(at, 1, propM2aPair(0, 3))
	got := f.eval()
	if got.Packets != 8 || got.HubEdges != 4 || got.State != "normal" {
		t.Fatalf("persistent or hidden edges counted: %+v", got)
	}
	f.edges(at, 2, propM2aPair(0, 4))
	got = f.eval()
	if got.Packets != 10 || got.HubEdges != 5 || got.State != "lifted" {
		t.Fatalf("five visible edges and 10 packets: %+v", got)
	}
	js, _ := json.Marshal(got)
	for _, k := range []string{"e100", "e200", "f100", "f200", "N-"} {
		if strings.Contains(strings.ToLower(string(js)), strings.ToLower(k)) {
			t.Fatalf("response names a node (%s): %s", k, js)
		}
	}
}

// An edge the LRU cap evicted has no hour history left to judge
// persistence on: neither it nor its transmissions count.
func TestPropagationNow_EvictedEdgeNotCounted_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 5))
	f.warm()
	f.edges(f.now.Add(-time.Minute), 2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	if got := f.eval(); got.Packets != 10 || got.HubEdges != 5 || got.State != "lifted" {
		t.Fatalf("before the eviction: %+v", got)
	}
	pair := propM2aPair(0, 4)
	f.s.prop.mu.Lock()
	delete(f.s.prop.edges, propM3EdgeKey(f, pair[0], pair[1]))
	f.s.prop.mu.Unlock()
	if got := f.eval(); got.Packets != 8 || got.HubEdges != 4 || got.State != "normal" {
		t.Fatalf("an evicted edge counted: %+v", got)
	}
}

// While the history walk runs, persistent edges are not known yet: the
// answer is unknown however much live ingest is held.
func TestPropagationNow_UnknownWhileHistoryLoads_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 5))
	f.warm()
	f.edges(f.now.Add(-time.Minute), 2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	f.s.prop.hist.loading.Store(true)
	if got := f.eval(); got.State != "unknown" || got.Lifted || got.Packets != 10 || got.HubEdges != 5 {
		t.Fatalf("while loading: %+v", got)
	}
	f.s.prop.hist.loading.Store(false)
	if got := f.eval(); got.State != "lifted" {
		t.Fatalf("loaded: %+v", got)
	}
}

// A late observation that adds a second long edge to a transmission
// already counted adds the edge, not a packet.
func TestPropagationNow_LateObservationAddsEdgeNotPacket_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 2))
	f.warm()
	tx := f.tx(f.now.Add(-time.Minute), propM3Path("A000", "B000"))
	f.live(tx)
	o := propObs("y", propM3Path("A001", "B001"))
	o.ID = 99999
	tx.Observations = append(tx.Observations, o)
	f.s.propIngestObsLocked(f.nodes, []propObsRef{{tx, o}})
	if got := f.eval(); got.Packets != 1 || got.HubEdges != 2 {
		t.Fatalf("got %+v, want 1 packet over 2 edges", got)
	}
	// A repeat of an edge already recorded for the transmission adds no pair.
	o2 := propObs("z", propM3Path("A000", "B000"))
	o2.ID = 99998
	tx.Observations = append(tx.Observations, o2)
	f.s.propIngestObsLocked(f.nodes, []propObsRef{{tx, o2}})
	sl := &f.s.prop.now.slots[propNowSlotOf(f.now.Add(-time.Minute).Unix())%propNowSlots]
	if len(sl.pairs) != 2 || len(sl.edges) != 2 {
		t.Fatalf("slot holds %d pairs, %d edges: want 2 and 2", len(sl.pairs), len(sl.edges))
	}
}

// A first_seen ahead of the server's clock counts in the current slot; it
// must not take the ring place of a slot still in the window.
func TestPropagationNow_FutureFirstSeenCountsNow_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 6))
	f.warm()                                 // 13:00
	f.edges(propM3Start.Add(15*time.Minute), // 12:15, the window's first slot
		2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	f.edges(f.now.Add(12*time.Minute), 1, propM2aPair(0, 5)) // 13:12: the 13:10 slot shares 12:10's ring place
	if got := f.eval(); got.Packets != 11 || got.HubEdges != 6 || got.State != "lifted" {
		t.Fatalf("got %+v", got)
	}
}

// Plan: the per-slot cap. A slot keeps at most propNowSlotEdgeCap distinct
// edges and propNowSlotPairCap (transmission, edge) pairs; what does not
// fit is dropped, and the slot says so.
func TestPropagationNow_PerSlotCap_1111(t *testing.T) {
	var ring propNowRing
	slot := propNowSlotOf(propM3Start.Unix())
	key := func(i int) propEdgeKey {
		var k propEdgeKey
		k.a[0], k.a[1], k.b[0] = byte(i>>8), byte(i), 0xff
		return k
	}
	for i := 0; i < propNowSlotEdgeCap+5; i++ {
		ring.add(slot, i+1, key(i))
	}
	sl := ring.at(slot)
	if len(sl.edges) != propNowSlotEdgeCap || len(sl.pairs) != propNowSlotEdgeCap || !sl.full {
		t.Fatalf("edges %d pairs %d full %v", len(sl.edges), len(sl.pairs), sl.full)
	}
	for i := 0; i < propNowSlotPairCap+5; i++ {
		ring.add(slot, 100000+i, key(0))
	}
	if len(sl.pairs) != propNowSlotPairCap || len(sl.edges) != propNowSlotEdgeCap {
		t.Fatalf("pairs %d (cap %d), edges %d", len(sl.pairs), propNowSlotPairCap, len(sl.edges))
	}
	// The slot 60 minutes later takes the ring place and starts empty; the
	// older slot can no longer write there.
	ring.add(slot+propNowSlots, 1, key(1))
	ring.add(slot, 2, key(2))
	if sl.slot != slot+propNowSlots || len(sl.edges) != 1 || len(sl.pairs) != 1 || sl.full || sl.edges[0] != key(1) {
		t.Fatalf("reused slot: %d edges, %d pairs, full %v", len(sl.edges), len(sl.pairs), sl.full)
	}
}

// Plan: unknown until 60 minutes of live ingest are held. Neither a bulk
// load nor the history walk feeds the slots, so neither can make the badge
// show, also when the transmissions are from the last minutes.
func TestPropagationNow_UnknownUntilHeld_HistoryNeverLifts_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 6))
	// The real clock: a feed that took any clock reading for a bulk path's
	// slot would land in the window.
	f.now = time.Now().UTC().Truncate(time.Second)
	var bulk, walked, during []*StoreTx
	for i := 0; i < 6; i++ {
		for k := 0; k < 3; k++ {
			bulk = append(bulk, f.tx(f.now.Add(-5*time.Minute), propM3Path(propM2aPair(0, i)[0], propM2aPair(0, i)[1])))
			walked = append(walked, f.tx(f.now.Add(-6*time.Minute), propM3Path(propM2aPair(0, i)[0], propM2aPair(0, i)[1])))
			during = append(during, f.tx(f.now.Add(-4*time.Minute), propM3Path(propM2aPair(0, i)[0], propM2aPair(0, i)[1])))
		}
	}
	f.s.propIngestTxsLocked(f.nodes, bulk)
	// a load while the history walk runs: its observations above obsMax
	// go through the live classifier (addTxAfter), still not a live poll
	f.s.prop.hist.obsMax = 1
	f.s.propIngestTxsLocked(f.nodes, during)
	f.s.prop.hist.obsMax = 0
	f.s.prop.mu.Lock()
	for _, tx := range walked {
		f.s.prop.addTxWalked(f.s.prop.r, tx)
	}
	f.s.prop.mu.Unlock()
	if resp := f.s.GetPropagation(2); resp.Buckets[0].UniquePackets+resp.Buckets[1].UniquePackets != 54 {
		t.Fatalf("the hour index should hold the loaded packets: %+v", resp.Buckets)
	}
	for i := range f.s.prop.now.slots {
		if sl := &f.s.prop.now.slots[i]; len(sl.pairs) != 0 || len(sl.edges) != 0 {
			t.Fatalf("a bulk path fed slot %d: %d pairs", sl.slot, len(sl.pairs))
		}
	}
	if got := f.eval(); got.State != "unknown" || got.Lifted || got.Packets != 0 || got.HubEdges != 0 {
		t.Fatalf("history fed the badge: %+v", got)
	}
	// Live data enough to lift, but only 59:59 of live ingest held.
	f.tick() // the first live poll, 12:00
	f.advance(59 * time.Minute)
	f.now = f.now.Add(59 * time.Second)
	f.edges(f.now.Add(-time.Minute), 2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	if got := f.eval(); got.State != "unknown" || got.Lifted {
		t.Fatalf("59:59 held: %+v", got)
	}
	f.now = f.now.Add(time.Second) // 13:00:00
	if got := f.eval(); got.State != "lifted" || !got.Lifted {
		t.Fatalf("60:00 held: %+v", got)
	}
}

// Plan: unknown when nothing was ingested for 15 minutes. A pause that
// long, or a live poll that could not be classified (no complete node
// snapshot), starts the 60 minutes again: the window would have a hole.
func TestPropagationNow_UnknownOnStaleIngestAndGap_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 6))
	f.warm()
	f.edges(f.now.Add(-time.Minute), 2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	f.now = f.now.Add(15*time.Minute - time.Second)
	if got := f.eval(); got.State != "lifted" {
		t.Fatalf("14:59 without ingest: %+v", got)
	}
	f.now = f.now.Add(time.Second)
	if got := f.eval(); got.State != "unknown" || got.Lifted {
		t.Fatalf("15:00 without ingest: %+v", got)
	}
	f.tick()
	if got := f.eval(); got.State != "unknown" {
		t.Fatalf("ingest resumed after a 15-minute pause: %+v", got)
	}
	f.advance(time.Hour)
	if got := f.eval(); got.State != "normal" {
		t.Fatalf("60 minutes after the pause: %+v", got)
	}
	// a poll skipped for want of a node snapshot
	f.s.db = &DB{conn: new(sql.DB)}
	f.s.propIngestObsLocked(nil, []propObsRef{{obs: &StoreObs{ID: 1 << 30}}})
	f.s.db = nil
	f.tick()
	if got := f.eval(); got.State != "unknown" {
		t.Fatalf("after a skipped poll: %+v", got)
	}
	f.advance(time.Hour)
	if got := f.eval(); got.State != "normal" {
		t.Fatalf("60 minutes after the skipped poll: %+v", got)
	}
}

// The clock stepping back a slot or more (an NTP step) would leave the
// newest slots ahead of the window: unknown until 60 minutes are held
// again. A step back of less than a slot changes nothing.
func TestPropagationNow_ClockStepBack_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 6))
	f.warm()
	f.advance(30 * time.Minute) // 13:30, 90 minutes held
	f.now = f.now.Add(-9 * time.Minute)
	f.tick()
	if got := f.eval(); got.State != "normal" {
		t.Fatalf("9 minutes back: %+v", got)
	}
	f.now = f.now.Add(9 * time.Minute)
	f.tick()
	f.now = f.now.Add(-20 * time.Minute)
	f.tick()
	if got := f.eval(); got.State != "unknown" {
		t.Fatalf("20 minutes back: %+v", got)
	}
	f.advance(time.Hour)
	if got := f.eval(); got.State != "normal" {
		t.Fatalf("an hour after the step: %+v", got)
	}
}

// Plan: 0 allocations in the ingest hook in steady state: a repeat
// observation through the live hook, and the slot ring's add once its
// slots have grown.
func TestPropagationNow_ZeroAllocsIngest_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 6))
	f.warm()
	tx := f.tx(f.now.Add(-time.Minute), propM3Path("A000", "B000"))
	f.live(tx)
	one := []propObsRef{{tx, tx.Observations[0]}}
	if n := testing.AllocsPerRun(1000, func() { f.s.propIngestObsLocked(f.nodes, one) }); n != 0 {
		t.Fatalf("live hook: %v allocs per observation", n)
	}
	// A new transmission's first long edge: the hook records a pair. M1
	// allocates its per-transmission mark here; the ring adds nothing, so
	// a live poll (pair recorded) and a bulk-side batch (none) allocate
	// alike.
	fresh := func(n int) []propObsRef {
		refs := make([]propObsRef, n)
		for i := range refs {
			tx := f.tx(f.now.Add(-time.Minute), propM3Path("A001", "B001"))
			refs[i] = propObsRef{tx, tx.Observations[0]}
		}
		return refs
	}
	r := f.s.prop.r
	nowSlot := propNowSlotOf(f.now.Unix())
	batch := func(refs []propObsRef, slot int32) float64 {
		i := 0
		return testing.AllocsPerRun(200, func() {
			f.s.prop.addObsBatch(r, refs[i:i+1], slot)
			i++
		})
	}
	batch(fresh(300), nowSlot) // grow the slot's slices to steady state
	live, bulk := batch(fresh(300), nowSlot), batch(fresh(300), 0)
	if live != bulk {
		t.Fatalf("new pair: %v allocs live vs %v without the ring", live, bulk)
	}
	if sl := &f.s.prop.now.slots[propNowSlotOf(f.now.Add(-time.Minute).Unix())%propNowSlots]; len(sl.pairs) < 400 {
		t.Fatalf("the live batches recorded %d pairs", len(sl.pairs))
	}
	var ring propNowRing
	base := propNowSlotOf(propM3Start.Unix())
	k := propM3EdgeKey(f, "A000", "B000")
	fill := func(round int) {
		for s := int32(0); s < 2*propNowSlots; s++ {
			for i := 0; i < 50; i++ {
				ring.add(base+int32(round)*2*propNowSlots+s, i, k)
			}
		}
	}
	fill(0)
	round := 1
	if n := testing.AllocsPerRun(100, func() { fill(round); round++ }); n != 0 {
		t.Fatalf("slot ring: %v allocs per round", n)
	}
}

// Plan: the 60 s cache. A second call within the TTL does not recompute;
// one after it does.
func TestPropagationNow_Cache_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 6))
	f.warm()
	first := f.s.GetPropagationNow()
	f.edges(f.now.Add(-time.Minute), 2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	f.now = f.now.Add(propNowCacheTTL - time.Second)
	if got := f.s.GetPropagationNow(); got != first || f.s.prop.nowCache.runs != 1 {
		t.Fatalf("recomputed within the TTL: %+v runs %d", got, f.s.prop.nowCache.runs)
	}
	f.now = f.now.Add(time.Second)
	if got := f.s.GetPropagationNow(); got.State != "lifted" || f.s.prop.nowCache.runs != 2 {
		t.Fatalf("after the TTL: %+v runs %d", got, f.s.prop.nowCache.runs)
	}
}

// The handler: shape, thresholds echoed, unknown without an index.
func TestPropagationNow_Handler_1111(t *testing.T) {
	f := propM3Store(t, propM2aNodes(0, 6))
	f.warm()
	f.edges(f.now.Add(-time.Minute), 2, propM2aPair(0, 0), propM2aPair(0, 1), propM2aPair(0, 2), propM2aPair(0, 3), propM2aPair(0, 4))
	for _, c := range []struct {
		store *PacketStore
		state string
	}{{f.s, "lifted"}, {nil, "unknown"}, {&PacketStore{}, "unknown"}} {
		srv := &Server{store: c.store}
		rec := httptest.NewRecorder()
		srv.handleAnalyticsPropagationNow(rec, httptest.NewRequest(http.MethodGet, "/api/analytics/propagation/now", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d", rec.Code)
		}
		var got map[string]json.RawMessage
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		for _, k := range []string{"lifted", "state", "windowMinutes", "packets", "hubEdges", "thresholds", "evaluatedAt"} {
			if _, ok := got[k]; !ok {
				t.Fatalf("missing %s: %s", k, rec.Body.String())
			}
		}
		var resp PropagationNowResponse
		_ = json.Unmarshal(rec.Body.Bytes(), &resp)
		if resp.State != c.state || resp.WindowMinutes != 60 || resp.Thresholds.MinPackets != 10 || resp.Thresholds.MinHubEdges != 5 ||
			resp.Thresholds.HubDrop != 2 || resp.Thresholds.SlotMinutes != 10 || resp.Thresholds.StaleMinutes != 15 {
			t.Fatalf("got %s, want state %s", rec.Body.String(), c.state)
		}
	}
}

// The route is registered and documented with every emitted field.
func TestPropagationNow_RouteAndOpenAPI_1111(t *testing.T) {
	if _, ok := routeDescriptions()["GET /api/analytics/propagation/now"]; !ok {
		t.Fatal("route not documented")
	}
	schemas := propagationSchemas()
	for name, v := range map[string]interface{}{"PropagationNowResponse": PropagationNowResponse{}, "PropagationNowThresholds": PropagationNowThresholds{}} {
		sc := schemas[name]
		if sc == nil {
			t.Fatalf("%s not documented", name)
		}
		js, _ := json.Marshal(v)
		var fields map[string]json.RawMessage
		_ = json.Unmarshal(js, &fields)
		for k := range fields {
			if _, ok := sc.Properties[k]; !ok {
				t.Errorf("%s.%s is emitted but not documented", name, k)
			}
		}
	}
}
