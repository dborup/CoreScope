package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1769: the last hop of a direct REQ names the repeater next to its
// receiver. These tests check what is kept per hour and how the node page
// splits a shared prefix's requests by that evidence.

// req1769Tx is one REQ from src to dest, an hour before eh1282Now, heard
// once per path on the given route (one observer each).
func req1769Tx(src, dest string, route int, paths ...string) *StoreTx {
	observers := make([]string, len(paths))
	for i := range paths {
		observers[i] = fmt.Sprintf("%064x", i+1)
	}
	tx := eh1282Tx(PayloadREQ, eh1282Req(src, dest), eh1282Now.Add(-time.Hour), observers...)
	tx.RouteType = &route
	for i, p := range paths {
		tx.Observations[i].PathJSON = p
	}
	return tx
}

func req1769Counter(t testing.TB) *exitHintCounter {
	t.Helper()
	c := newTrafficCounter(nil)
	c.now = func() time.Time { return eh1282Now }
	return c
}

// req1769Hops is dest's evidence as the hour buckets keep it, summed over
// every bucket: "src/hop" → requests.
func req1769Hops(c *exitHintCounter, dest byte) map[string]uint32 {
	out := map[string]uint32{}
	for i := range c.buckets {
		for k, n := range c.buckets[i].hops {
			if byte(k>>32) == dest {
				out[fmt.Sprintf("%02x/%s", byte(k>>40), requestHopHex(uint32(k)))] += n
			}
		}
	}
	return out
}

// req1769Routes is dest's evidence in the window, as the snapshot reads
// it: hop → requests, over every sender.
func req1769Routes(t *testing.T, c *exitHintCounter, dest byte) map[string]uint32 {
	t.Helper()
	totals, _ := c.requestWindow(c.now(), 0)
	out := map[string]uint32{}
	for _, h := range totals[dest].routes {
		if _, dup := out[requestHopHex(h.hop)]; dup {
			t.Fatalf("hop %s listed twice for one receiver: %+v", requestHopHex(h.hop), totals[dest].routes)
		}
		out[requestHopHex(h.hop)] = h.requests
	}
	return out
}

func req1769Want(t *testing.T, c *exitHintCounter, dest byte, want map[string]uint32) {
	t.Helper()
	got := req1769Hops(c, dest)
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("kept hops %v, want %v", got, want)
	}
}

func TestRequestLastHopKept1769(t *testing.T) {
	cases := []struct {
		name  string
		route int
		paths []string
		want  map[string]uint32
	}{
		{"direct, last of the remaining hops", RouteDirect, []string{`["a1b2","c3d4"]`}, map[string]uint32{"aa/c3d4": 1}},
		{"transport direct", RouteTransportDirect, []string{`["C3D4E5"]`}, map[string]uint32{"aa/c3d4e5": 1}},
		{"flood never counts", RouteFlood, []string{`["a1b2","c3d4"]`}, map[string]uint32{}},
		{"transport flood never counts", RouteTransportFlood, []string{`["a1b2","c3d4"]`}, map[string]uint32{}},
		{"empty direct path: the last leg", RouteDirect, []string{`[]`}, map[string]uint32{}},
		{"1-byte hop", RouteDirect, []string{`["a1","c3"]`}, map[string]uint32{}},
		{"4-byte hop", RouteDirect, []string{`["a1b2c3d4"]`}, map[string]uint32{}},
		{"not hex", RouteDirect, []string{`["a1b2","zzzz"]`}, map[string]uint32{}},
		{"broken JSON", RouteDirect, []string{`["a1b2","c3d4"`}, map[string]uint32{}},
		{"heard with different remaining paths: once", RouteDirect, []string{`["a1b2","c3d4"]`, `["c3d4"]`, `[]`}, map[string]uint32{"aa/c3d4": 1}},
		{"a later observation brings the first hop", RouteDirect, []string{`[]`, `["a1"]`, `["c3d4"]`, `["e5f6"]`}, map[string]uint32{"aa/c3d4": 1}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := req1769Counter(t)
			eh1282Feed(c, req1769Tx("aa", "11", tc.route, tc.paths...))
			req1769Want(t, c, 0x11, tc.want)
			totals, _ := c.requestWindow(eh1282Now, 0)
			if totals[0x11].requests != 1 {
				t.Fatalf("requests %d, want 1", totals[0x11].requests)
			}
		})
	}
}

// One transmission heard on both routes keeps its direct observation's
// hop and its flood classification; a flood observation adds nothing.
func TestRequestLastHopMixedRoutes1769(t *testing.T) {
	c := req1769Counter(t)
	tx := req1769Tx("aa", "11", RouteFlood, `["a1b2","c3d4"]`, `["e5f6"]`, `["0102","0304"]`)
	tx.Observations[0].wireRoute = RouteFlood + 1
	tx.Observations[1].wireRoute = RouteDirect + 1
	tx.Observations[2].wireRoute = RouteFlood + 1
	eh1282Feed(c, tx)
	req1769Want(t, c, 0x11, map[string]uint32{"aa/e5f6": 1})
	totals, _ := c.requestWindow(eh1282Now, 0)
	if v := totals[0x11]; v.requests != 1 || v.flood != 1 || v.direct != 0 {
		t.Fatalf("requests %d flood %d direct %d, want one flood request", v.requests, v.flood, v.direct)
	}
}

func TestRequestLastHopCountsPerPairAndHop1769(t *testing.T) {
	c := req1769Counter(t)
	for range 3 {
		eh1282Feed(c, req1769Tx("aa", "11", RouteDirect, `["c3d4"]`))
	}
	eh1282Feed(c, req1769Tx("aa", "11", RouteDirect, `["e5f6"]`))
	eh1282Feed(c, req1769Tx("bb", "11", RouteDirect, `["c3d4"]`))
	eh1282Feed(c, req1769Tx("bb", "11", RouteDirect, `[]`))
	eh1282Feed(c, req1769Tx("aa", "22", RouteDirect, `["c3d4"]`))
	req1769Want(t, c, 0x11, map[string]uint32{"aa/c3d4": 3, "aa/e5f6": 1, "bb/c3d4": 1})
	// The window adds every sender's requests per hop.
	if got := fmt.Sprint(req1769Routes(t, c, 0x11)); got != "map[c3d4:4 e5f6:1]" {
		t.Fatalf("window hops %s, want c3d4:4 e5f6:1", got)
	}
}

// A request whose pair did not fit the hour's pair cap is counted, but
// keeps no hop: it stays unknown.
func TestRequestLastHopPairCap1769(t *testing.T) {
	c := req1769Counter(t)
	for i := range exitHintMaxReqPairs {
		eh1282Feed(c, req1769Tx(fmt.Sprintf("%02x", i&0xff), fmt.Sprintf("%02x", i>>8), RouteDirect, `[]`))
	}
	eh1282Feed(c, req1769Tx("aa", "20", RouteDirect, `["c3d4"]`))
	totals, _ := c.requestWindow(eh1282Now, 0)
	if v := totals[0x20]; v.requests != 1 || !v.incomplete {
		t.Fatalf("requests %d incomplete %v, want one counted request over the pair cap", v.requests, v.incomplete)
	}
	req1769Want(t, c, 0x20, map[string]uint32{})
	if len(totals[0x20].routes) != 0 {
		t.Fatalf("a request over the pair cap kept a hop: %+v", totals[0x20].routes)
	}
}

// The cap holds per hour, and the destination whose evidence did not fit
// is marked; an hour that leaves the window takes its evidence along.
func TestRequestLastHopCapAndWindow1769(t *testing.T) {
	c := req1769Counter(t)
	for i := range requestMaxHops + 5 {
		eh1282Feed(c, req1769Tx("aa", "11", RouteDirect, fmt.Sprintf(`["%04x"]`, i)))
	}
	b := &c.buckets[exitHintFloorHour(eh1282Now.Add(-time.Hour).Unix())%int64(len(c.buckets))]
	if len(b.hops) != requestMaxHops {
		t.Fatalf("kept %d hops in one hour, cap %d", len(b.hops), requestMaxHops)
	}
	totals, _ := c.requestWindow(eh1282Now, 0)
	if !totals[0x11].hopsIncomplete || totals[0x22].hopsIncomplete {
		t.Fatal("only the destination that lost evidence is marked incomplete")
	}
	// Seven days later the hour has left the window.
	c.now = func() time.Time { return eh1282Now.Add(7 * 24 * time.Hour) }
	totals, _ = c.requestWindow(c.now(), 0)
	if len(totals[0x11].routes) != 0 || totals[0x11].hopsIncomplete {
		t.Fatal("evidence of an hour outside the window is still counted")
	}
	// Its slot is reused by a new hour, which starts empty.
	at := eh1282Now.Add(7*24*time.Hour - time.Hour)
	tx := eh1282Tx(PayloadREQ, eh1282Req("aa", "22"), at, eh1282Other)
	eh1282Feed(c, tx)
	if len(b.hops) != 0 {
		t.Fatalf("a reused bucket kept %d hops of its old hour", len(b.hops))
	}
}

func TestRequestLastHopStatsOff1769(t *testing.T) {
	c := newExitHintCounter(ExitNodeHintConfig{Enabled: true, WindowDays: 7})
	c.now = func() time.Time { return eh1282Now }
	eh1282Feed(c, req1769Tx("aa", "11", RouteDirect, `["c3d4"]`))
	for i := range c.buckets {
		if c.buckets[i].hops != nil {
			t.Fatal("request stats are off, yet a hop map was allocated")
		}
	}
	if newTrafficCounter(&Config{ExitNodeHint: &ExitNodeHintConfig{}, RepeaterRequestStats: &RepeaterRequestStatsConfig{}}) != nil {
		t.Fatal("both off must keep no counter at all")
	}
}

// The hop bit shares requestPath's byte: StoreObs must not grow and the
// route kind must read the same with it set.
func TestRequestHopSeenFlag1769(t *testing.T) {
	p := requestPath{route: requestDirect | requestCarried | requestHopSeen}
	if p.kind() != requestDirect || !p.carried() || !p.hopSeen() {
		t.Fatalf("flags mix with the kind: %+v", p)
	}
	p.setKind(requestFlood)
	if p.kind() != requestFlood || !p.carried() || !p.hopSeen() {
		t.Fatalf("setKind dropped a flag: %+v", p)
	}
}

// ── The node page ───────────────────────────────────────────────────

var (
	req1769Other  = "11" + strings.Repeat("30", 31) // shares the target's prefix
	req1769Hop1   = "c3d4" + strings.Repeat("41", 30)
	req1769Hop2   = "e5f6" + strings.Repeat("42", 30)
	req1769Twin1  = "dd00" + strings.Repeat("43", 30) // two repeaters share dd00
	req1769Twin2  = "dd00" + strings.Repeat("44", 30)
	req1769Lone   = "b0b0" + strings.Repeat("46", 30) // a repeater nobody neighbours
	req1769Friend = func(i int) string { return fmt.Sprintf("f%d", i) + strings.Repeat("45", 31) }
)

type req1769Receiver struct {
	Requests int
	Receiver *struct {
		CouldBeThisNode   int  `json:"couldBeThisNode"`
		ProbablyOtherNode int  `json:"probablyOtherNode"`
		Unknown           int  `json:"unknown"`
		Incomplete        bool `json:"incomplete"`
	}
	SharedPrefix []RequestPeer
}

// req1769World: target and other share prefix 11. hop1 (c3d4) is a
// neighbour of the target, hop2 (e5f6) of the other node only. The target
// has three more neighbours, enough sightings and an old first_seen, so it
// is well known. The other node neighbours both twins (dd00) as well, but
// with 14 sightings in all it is not well known.
type req1769World struct {
	s     *Server
	h     http.Handler
	graph *NeighborGraph
}

func req1769Setup(t *testing.T, cfg *Config, targetFirstSeen string) *req1769World {
	t.Helper()
	if cfg == nil {
		cfg = &Config{}
	}
	db := setupTestDB(t)
	exec := func(key, name, role, firstSeen string) {
		if _, err := db.conn.Exec("INSERT INTO nodes (public_key,name,role,first_seen,last_seen,advert_count) VALUES (?,?,?,?,'2026-12-15',1)", key, name, role, firstSeen); err != nil {
			t.Fatal(err)
		}
	}
	exec(requestTarget, "target", "repeater", targetFirstSeen)
	exec(req1769Other, "other", "repeater", "2026-01-01T00:00:00Z")
	exec(req1769Hop1, "hop one", "repeater", "2026-01-01T00:00:00Z")
	exec(req1769Hop2, "hop two", "room", "2026-01-01T00:00:00Z")
	exec(req1769Twin1, "twin one", "repeater", "2026-01-01T00:00:00Z")
	exec(req1769Twin2, "twin two", "repeater", "2026-01-01T00:00:00Z")
	exec(req1769Lone, "lone", "repeater", "2026-01-01T00:00:00Z")
	for i := range 3 {
		exec(req1769Friend(i), fmt.Sprintf("friend %d", i), "repeater", "2026-01-01T00:00:00Z")
	}
	s := NewServer(db, cfg, NewHub())
	s.store = NewPacketStore(db, nil)
	s.store.exitHint = newTrafficCounter(cfg)
	s.store.exitHint.now = func() time.Time { return eh1282Now }
	g := NewNeighborGraph()
	edge := func(a, b string, n int) {
		for range n {
			g.upsertEdge(a, b, a[:4], "", nil, eh1282Now.Add(-2*time.Hour))
		}
	}
	edge(requestTarget, req1769Hop1, 10)
	edge(req1769Other, req1769Hop2, 10)
	for i := range 3 {
		edge(requestTarget, req1769Friend(i), 5)
	}
	// The twins neighbour the other node, which stays below the sightings
	// a ruling out needs: dd00 must say nothing, whichever twin it is.
	edge(req1769Other, req1769Twin1, 2)
	edge(req1769Other, req1769Twin2, 2)
	s.neighborGraph.Store(g)
	r := mux.NewRouter()
	s.RegisterRoutes(r)
	return &req1769World{s: s, h: r, graph: g}
}

func (w *req1769World) feed(src, dest string, n int, paths ...string) {
	for range n {
		eh1282Feed(w.s.store.exitHint, req1769Tx(src, dest, RouteDirect, paths...))
	}
}

func (w *req1769World) get(t *testing.T, pk string) req1769Receiver {
	t.Helper()
	w.s.store.exitHint.requests.Store(nil)
	body := requestGET(t, w.h, pk, 200)
	var got req1769Receiver
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	if got.Receiver == nil {
		t.Fatalf("no receiver block: %s", body)
	}
	if r := got.Receiver; r.CouldBeThisNode+r.ProbablyOtherNode+r.Unknown != got.Requests || r.CouldBeThisNode < 0 || r.ProbablyOtherNode < 0 || r.Unknown < 0 {
		t.Fatalf("the three numbers do not add up to %d requests: %s", got.Requests, body)
	}
	return got
}

func req1769Expect(t *testing.T, got req1769Receiver, could, other, unknown int) {
	t.Helper()
	r := got.Receiver
	if r.CouldBeThisNode != could || r.ProbablyOtherNode != other || r.Unknown != unknown {
		t.Fatalf("could %d other %d unknown %d, want %d/%d/%d", r.CouldBeThisNode, r.ProbablyOtherNode, r.Unknown, could, other, unknown)
	}
}

func TestNodeRequestsReceiverEvidence1769(t *testing.T) {
	w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
	w.feed("aa", "11", 4, `["c3d4"]`)                                             // next to the target: could be it
	w.feed("bb", "11", 3, `["0102","e5f6"]`)                                      // next to the other node only
	w.feed("cc", "11", 2, `["dd00"]`)                                             // names two repeaters
	w.feed("dd", "11", 1, `["9999"]`)                                             // names none
	w.feed("ee", "11", 1, `["c3"]`)                                               // 1 byte
	w.feed("ff", "11", 1, `[]`)                                                   // the last leg
	w.feed("aa", "22", 5, `["e5f6"]`)                                             // another receiver byte
	eh1282Feed(w.s.store.exitHint, req1769Tx("ab", "11", RouteFlood, `["c3d4"]`)) // flood: nothing
	// The same senders without a usable hop of their own: unknown.
	w.feed("aa", "11", 2, `[]`)
	w.feed("bb", "11", 1, `["c3"]`)

	got := w.get(t, requestTarget)
	if got.Requests != 16 {
		t.Fatalf("requests %d, want 16", got.Requests)
	}
	req1769Expect(t, got, 4, 3, 9)

	// For the other node the same routes read the other way round. The
	// other node has a single neighbour, so it is never ruled out.
	got = w.get(t, req1769Other)
	req1769Expect(t, got, 3, 0, 13)
}

// Only a request with a usable last hop of its own is "could be this
// node" or "probably another node". One routed request never decides for
// the other requests from its sender byte: a sender byte is shared by
// many companions, and one owner may look after two nodes with one byte.
func TestNodeRequestsReceiverOnlyOwnHop1769(t *testing.T) {
	t.Run("1 routed + 99 by flood", func(t *testing.T) {
		w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
		w.feed("bb", "11", 1, `["e5f6"]`)
		for range 99 {
			eh1282Feed(w.s.store.exitHint, req1769Tx("bb", "11", RouteFlood, `["e5f6"]`))
		}
		req1769Expect(t, w.get(t, requestTarget), 0, 1, 99)
	})
	t.Run("1 routed + 50 by a hop two repeaters share", func(t *testing.T) {
		w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
		w.feed("bb", "11", 1, `["e5f6"]`)
		w.feed("bb", "11", 50, `["dd00"]`)
		req1769Expect(t, w.get(t, requestTarget), 0, 1, 50)
	})
	t.Run("the last leg, a 1-byte hop and a hop next to nobody", func(t *testing.T) {
		w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
		w.feed("aa", "11", 2, `["c3d4"]`)
		w.feed("aa", "11", 3, `[]`)
		w.feed("aa", "11", 4, `["c3"]`)
		w.feed("aa", "11", 5, `["b0b0"]`) // a neighbour of no node with the prefix
		req1769Expect(t, w.get(t, requestTarget), 2, 0, 12)
	})
}

// The thresholds of "well known" at their boundaries: 20 sightings over 3
// visible neighbours, first seen 7 days ago.
func TestNodeRequestsReceiverWellKnownBoundary1769(t *testing.T) {
	// three neighbours heard `each` times, and a fourth when friendSightings > 0
	graph := func(each, friendSightings int) *NeighborGraph {
		g := NewNeighborGraph()
		for range each {
			g.upsertEdge(requestTarget, req1769Hop1, "c3d4", "", nil, eh1282Now)
			g.upsertEdge(requestTarget, req1769Friend(0), "f045", "", nil, eh1282Now)
			g.upsertEdge(requestTarget, req1769Friend(1), "f145", "", nil, eh1282Now)
		}
		for range friendSightings {
			g.upsertEdge(requestTarget, req1769Friend(2), "f245", "", nil, eh1282Now)
		}
		g.upsertEdge(req1769Other, req1769Hop2, "e5f6", "", nil, eh1282Now)
		return g
	}
	// a literal, not requestRuleOutAge: the guide promises "at least a week"
	week := eh1282Now.Add(-7 * 24 * time.Hour)
	for _, tc := range []struct {
		name      string
		each      int
		sightings int
		firstSeen time.Time
		other     int
	}{
		{"20 sightings, 7 days", 5, 5, week, 3},
		{"exactly 3 neighbours", 7, 0, week, 3},
		{"19 sightings", 5, 4, week, 0},
		{"a second short of 7 days", 5, 5, week.Add(time.Second), 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := req1769Setup(t, nil, tc.firstSeen.Format(time.RFC3339))
			w.s.neighborGraph.Store(graph(tc.each, tc.sightings))
			w.feed("bb", "11", 3, `["e5f6"]`)
			req1769Expect(t, w.get(t, requestTarget), 0, tc.other, 3-tc.other)
		})
	}
}

// A node that is new, rarely heard or without neighbour data is never
// ruled out: evidence that would say "another node" says nothing.
func TestNodeRequestsReceiverNotRuledOut1769(t *testing.T) {
	t.Run("new", func(t *testing.T) {
		w := req1769Setup(t, nil, eh1282Now.Add(-3*24*time.Hour).Format(time.RFC3339))
		w.feed("bb", "11", 3, `["e5f6"]`)
		req1769Expect(t, w.get(t, requestTarget), 0, 0, 3)
	})
	t.Run("first seen unknown", func(t *testing.T) {
		w := req1769Setup(t, nil, "")
		w.feed("bb", "11", 3, `["e5f6"]`)
		req1769Expect(t, w.get(t, requestTarget), 0, 0, 3)
	})
	t.Run("few neighbours", func(t *testing.T) {
		w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
		w.s.neighborGraph.Store(func() *NeighborGraph {
			g := NewNeighborGraph()
			for range 50 {
				g.upsertEdge(requestTarget, req1769Hop1, "c3d4", "", nil, eh1282Now)
				g.upsertEdge(requestTarget, req1769Friend(0), "f045", "", nil, eh1282Now)
				g.upsertEdge(req1769Other, req1769Hop2, "e5f6", "", nil, eh1282Now)
			}
			return g
		}())
		w.feed("bb", "11", 3, `["e5f6"]`)
		req1769Expect(t, w.get(t, requestTarget), 0, 0, 3)
	})
	t.Run("rarely heard", func(t *testing.T) {
		w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
		w.s.neighborGraph.Store(func() *NeighborGraph {
			g := NewNeighborGraph()
			for _, n := range []string{req1769Hop1, req1769Friend(0), req1769Friend(1), req1769Friend(2)} {
				g.upsertEdge(requestTarget, n, n[:4], "", nil, eh1282Now)
			}
			g.upsertEdge(req1769Other, req1769Hop2, "e5f6", "", nil, eh1282Now)
			return g
		}())
		w.feed("bb", "11", 3, `["e5f6"]`)
		req1769Expect(t, w.get(t, requestTarget), 0, 0, 3)
	})
	t.Run("no neighbour graph", func(t *testing.T) {
		w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
		w.s.neighborGraph.Store(nil)
		w.feed("aa", "11", 2, `["c3d4"]`)
		w.feed("bb", "11", 3, `["e5f6"]`)
		req1769Expect(t, w.get(t, requestTarget), 0, 0, 5)
	})
	t.Run("ambiguous edges are not neighbours", func(t *testing.T) {
		w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
		w.graph.MarkAmbiguous(requestTarget, req1769Hop1, true)
		w.graph.MarkAmbiguous(req1769Other, req1769Hop2, true)
		w.feed("aa", "11", 2, `["c3d4"]`)
		w.feed("bb", "11", 3, `["e5f6"]`)
		req1769Expect(t, w.get(t, requestTarget), 0, 0, 5)
	})
}

// Hidden and blacklisted nodes: no evidence that only they could supply
// may show. A hidden other node is never "another node", a hidden hop
// says nothing, and a hidden neighbour does not make the target well known.
func TestNodeRequestsReceiverHidden1769(t *testing.T) {
	hidings := []struct {
		name string
		hide func(cfg *Config, names []string, keys []string)
	}{
		{"name hidden", func(cfg *Config, names, _ []string) { cfg.HiddenNamePrefixes = names }},
		{"blacklisted", func(cfg *Config, _, keys []string) { cfg.SetNodeBlacklist(keys) }},
	}
	cases := []struct {
		name                  string
		names, keys           []string
		could, other, unknown int
	}{
		// hop2 is visible and next to the hidden other node only.
		{"another node only if visible", []string{"other"}, []string{req1769Other}, 2, 0, 3},
		// A hidden hop says nothing, whichever node it is next to.
		{"hidden hop", []string{"hop"}, []string{req1769Hop1, req1769Hop2}, 0, 0, 5},
		// Two of the target's four neighbours hidden: with two visible ones
		// it is not well known enough to be ruled out.
		{"hidden neighbours", []string{"friend 1", "friend 2"}, []string{req1769Friend(1), req1769Friend(2)}, 2, 0, 3},
	}
	for _, how := range hidings {
		for _, tc := range cases {
			t.Run(how.name+"/"+tc.name, func(t *testing.T) {
				cfg := &Config{}
				how.hide(cfg, tc.names, tc.keys)
				w := req1769Setup(t, cfg, "2026-01-01T00:00:00Z")
				w.feed("aa", "11", 2, `["c3d4"]`)
				w.feed("bb", "11", 3, `["e5f6"]`)
				got := w.get(t, requestTarget)
				req1769Expect(t, got, tc.could, tc.other, tc.unknown)
				for _, p := range got.SharedPrefix {
					if p.Pubkey == req1769Other && tc.name == "another node only if visible" {
						t.Fatalf("hidden node listed: %+v", got.SharedPrefix)
					}
				}
			})
		}
	}
	// Control: nothing hidden, the same routes rule the target out.
	w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
	w.feed("aa", "11", 2, `["c3d4"]`)
	w.feed("bb", "11", 3, `["e5f6"]`)
	req1769Expect(t, w.get(t, requestTarget), 2, 3, 0)
}

// The cap's mark reaches the API; a request whose hop did not fit stays
// unknown.
func TestNodeRequestsReceiverIncomplete1769(t *testing.T) {
	w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
	w.feed("aa", "11", 2, `["c3d4"]`)
	w.feed("aa", "11", 1, `[]`)
	for i := range requestMaxHops {
		w.feed("bb", "11", 1, fmt.Sprintf(`["%04x"]`, 0x8000+i))
	}
	got := w.get(t, requestTarget)
	if !got.Receiver.Incomplete {
		t.Fatal("capped evidence is not marked incomplete")
	}
	req1769Expect(t, got, 2, 0, got.Requests-2)
}

// Nothing kept at all: everything unknown, nothing else changes.
func TestNodeRequestsReceiverNoEvidence1769(t *testing.T) {
	w := req1769Setup(t, nil, "2026-01-01T00:00:00Z")
	w.feed("aa", "11", 3, `[]`)
	got := w.get(t, requestTarget)
	req1769Expect(t, got, 0, 0, 3)
	if got.Receiver.Incomplete {
		t.Fatal("incomplete without a cap")
	}
}

func TestRequestHopHex1769(t *testing.T) {
	for _, tc := range []struct {
		path string
		hex  string
		ok   bool
	}{
		{`["a1b2"]`, "a1b2", true},
		{` [ "a1" , "A1B2C3" ] `, "a1b2c3", true},
		{`["a1b2",]`, "", false},
		{`["a1b2""]`, "", false},
		{`["a1b"]`, "", false},
		{`"a1b2"]`, "", false},
		{`[]`, "", false},
		{``, "", false},
	} {
		hop, ok := lastPathHop(tc.path)
		if ok != tc.ok || (ok && requestHopHex(hop) != tc.hex) {
			t.Errorf("%q: %q %v, want %q %v", tc.path, requestHopHex(hop), ok, tc.hex, tc.ok)
		}
	}
}

// No allocation per packet in the common case: a REQ whose pair and last
// hop the hour already holds.
func TestRequestLastHopNoAllocation1769(t *testing.T) {
	c := req1769Counter(t)
	tx := req1769Tx("aa", "11", RouteDirect, `["a1b2","c3d4"]`, `["c3d4"]`)
	eh1282Feed(c, tx)
	if n := testing.AllocsPerRun(100, func() { eh1282Feed(c, tx) }); n != 0 {
		t.Fatalf("%v allocations per REQ with a known pair and hop", n)
	}
	req1769Want(t, c, 0x11, map[string]uint32{"aa/c3d4": 102})
}

// The same pair and hop in several hours of the window add up.
func TestRequestLastHopAcrossHours1769(t *testing.T) {
	c := req1769Counter(t)
	for h := 1; h <= 3; h++ {
		tx := req1769Tx("aa", "11", RouteDirect, `["c3d4"]`)
		tx.FirstSeen = eh1282Now.Add(-time.Duration(h) * time.Hour).Format(time.RFC3339)
		eh1282Feed(c, tx)
	}
	req1769Want(t, c, 0x11, map[string]uint32{"aa/c3d4": 3})
	if got := fmt.Sprint(req1769Routes(t, c, 0x11)); got != "map[c3d4:3]" {
		t.Fatalf("window hops %s, want c3d4:3", got)
	}
}

// uniqueRelay names a hop only when exactly one relaying node has it:
// companions never, and a listener-only twin (#1290) does not count.
func TestPrefixMapUniqueRelay1769(t *testing.T) {
	pm := buildPrefixMap([]nodeInfo{
		{PublicKey: req1769Twin1, Role: "repeater"}, {PublicKey: req1769Twin2, Role: "repeater"},
		{PublicKey: req1769Hop1, Role: "repeater"}, {PublicKey: "c3d4" + strings.Repeat("99", 30), Role: "companion"},
		{PublicKey: req1769Hop2, Role: "room"},
	})
	for hop, want := range map[string]string{"c3d4": req1769Hop1, "E5F6": req1769Hop2, "dd00": "", "9999": ""} {
		got := ""
		if n := pm.uniqueRelay(hop); n != nil {
			got = n.PublicKey
		}
		if got != want {
			t.Errorf("%s names %q, want %q", hop, got, want)
		}
	}
	pm.markNonRelay([]string{req1769Twin2})
	if n := pm.uniqueRelay("dd00"); n == nil || n.PublicKey != req1769Twin1 {
		t.Fatalf("a listener-only twin still makes dd00 ambiguous: %+v", n)
	}
}
