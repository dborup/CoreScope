package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

// #2064: the probable receiver of a receiver prefix in Analytics ›
// Requests. The world: four visible repeaters share prefix 88. Each hop
// repeater has a unique 2-byte prefix.
//
//	c3d4 (hop1) is next to alpha only          → one node
//	e5f6 (hop2) is next to alpha, bravo, charlie → a group of three
//	a7b8 (hop3) is next to all four             → nothing
//	9a9a (hop4) is next to none with 88         → nothing
var (
	g2064Alpha   = "88" + strings.Repeat("0a", 31)
	g2064Bravo   = "88" + strings.Repeat("0b", 31)
	g2064Charlie = "88" + strings.Repeat("0c", 31)
	g2064Delta   = "88" + strings.Repeat("0d", 31)
	g2064Echo    = "88" + strings.Repeat("0e", 31) // blocked in some tests
	g2064Ghost   = "88" + strings.Repeat("0f", 31) // in the graph, in no node row
	g2064Hop1    = "c3d4" + strings.Repeat("51", 30)
	g2064Hop2    = "e5f6" + strings.Repeat("52", 30)
	g2064Hop3    = "a7b8" + strings.Repeat("53", 30)
	g2064Hop4    = "9a9a" + strings.Repeat("54", 30)
	g2064Other   = "77" + strings.Repeat("55", 31)
)

type g2064World struct {
	s     *Server
	get   func(path string) *httptest.ResponseRecorder
	graph *NeighborGraph
}

// g2064Setup builds the world; extra adds edges before the graph is
// published (hop, neighbour).
func g2064Setup(t testing.TB, cfg *Config, extra ...[2]string) *g2064World {
	t.Helper()
	if cfg == nil {
		cfg = &Config{}
	}
	s, h := requestServer(t, cfg)
	requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-7*24*time.Hour))
	for _, n := range [][3]string{
		{g2064Alpha, "alpha", "repeater"},
		{g2064Bravo, "bravo", "repeater"},
		{g2064Charlie, "charlie", "room"},
		{g2064Delta, "delta", "companion"},
		{g2064Echo, "echo", "repeater"},
		{g2064Hop1, "hop one", "repeater"},
		{g2064Hop2, "hop two", "repeater"},
		{g2064Hop3, "hop three", "room"},
		{g2064Hop4, "hop four", "repeater"},
		{g2064Other, "other", "repeater"},
	} {
		requestNode(t, s.db, n[0], n[1], n[2])
	}
	g := NewNeighborGraph()
	edge := func(a, b string) { g.upsertEdge(a, b, a[:4], "", nil, eh1282Now.Add(-2*time.Hour)) }
	edge(g2064Hop1, g2064Alpha)
	for _, n := range []string{g2064Alpha, g2064Bravo, g2064Charlie} {
		edge(g2064Hop2, n)
	}
	for _, n := range []string{g2064Alpha, g2064Bravo, g2064Charlie, g2064Delta} {
		edge(g2064Hop3, n)
	}
	edge(g2064Hop4, g2064Other)
	for _, e := range extra {
		edge(e[0], e[1])
	}
	s.neighborGraph.Store(g)
	get := func(path string) *httptest.ResponseRecorder {
		s.store.exitHint.requests.Store(nil) // a fresh snapshot per call
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	return &g2064World{s: s, get: get, graph: g}
}

func (w *g2064World) feed(src, dest string, n int, path string) {
	for range n {
		eh1282Feed(w.s.store.exitHint, req1769Tx(src, dest, RouteDirect, path))
	}
}

// g2064Base: 10 via hop1, 7 via hop2, 5 via hop3, 3 via hop4, 2 with a
// 1-byte hop. 27 requests; times scales every count.
func (w *g2064World) g2064Base(times int) {
	w.feed("aa", "88", 10*times, `["c3d4"]`)
	w.feed("ab", "88", 7*times, `["0102","e5f6"]`)
	w.feed("ac", "88", 5*times, `["a7b8"]`)
	w.feed("ad", "88", 3*times, `["9a9a"]`)
	w.feed("ae", "88", 2*times, `["c3"]`)
}

func (w *g2064World) entries(t *testing.T) []requestGuessEntry {
	t.Helper()
	w.s.store.exitHint.requests.Store(nil)
	p, vis, err := w.s.requestView(true)
	if err != nil {
		t.Fatal(err)
	}
	return p.probableReceivers(0x88, vis)
}

func g2064Entries(got []requestGuessEntry) string {
	parts := make([]string, 0, len(got))
	for _, e := range got {
		names := make([]string, len(e.keys))
		for i, k := range e.keys {
			names[i] = k[:4]
		}
		parts = append(parts, fmt.Sprintf("{%s}:%d", strings.Join(names, ","), e.requests))
	}
	return strings.Join(parts, " ")
}

func (w *g2064World) row(t *testing.T) RequestReceiverRow {
	t.Helper()
	return req1548Receiver(t, req1548GET(t, w.get), "88")
}

// Test 1: the rule. 10 point to alpha, 7 to the group, 10 to nothing.
func TestProbableReceiverRule2064(t *testing.T) {
	w := g2064Setup(t, nil)
	w.g2064Base(1)
	got := w.entries(t)
	if s := g2064Entries(got); s != "{880a}:10 {880a,880b,880c}:7" {
		t.Fatalf("entries %s", s)
	}
	totals, _ := w.s.store.exitHint.requestWindow(eh1282Now, 0)
	if totals[0x88].requests != 27 {
		t.Fatalf("requests %d, want 27", totals[0x88].requests)
	}
	// Two receivers through one hop keep their own sets.
	w.feed("aa", "77", 4, `["9a9a"]`)
	w.s.store.exitHint.requests.Store(nil)
	p, vis, _ := w.s.requestView(true)
	if s := g2064Entries(p.probableReceivers(0x77, vis)); s != "{7755}:4" {
		t.Fatalf("77 entries %s", s)
	}
}

// Test 2: the floor, at its edges, in the function and in the answer.
func TestProbableReceiverFloor2064(t *testing.T) {
	for _, tc := range []struct {
		n, total uint32
		want     bool
	}{{19, 100, false}, {20, 201, false}, {20, 200, true}, {200, 2000, true}, {199, 2000, false}, {0, 0, false}} {
		if got := requestGuessShown(tc.n, tc.total); got != tc.want {
			t.Errorf("%d of %d: shown %v, want %v", tc.n, tc.total, got, tc.want)
		}
	}
	w := g2064Setup(t, nil)
	w.g2064Base(1)
	if r := w.row(t); r.ProbableReceiver != nil {
		t.Fatalf("10 requests shown: %+v", r.ProbableReceiver)
	}
	w.g2064Base(1) // 20 of 54 point to alpha
	r := w.row(t)
	if r.Requests != 54 || r.ProbableReceiver == nil || r.ProbableReceiver.Requests != 20 || len(r.ProbableReceiver.Nodes) != 1 || r.ProbableReceiver.Nodes[0].Name != "alpha" {
		t.Fatalf("row %d requests, entry %+v", r.Requests, r.ProbableReceiver)
	}
	if r.ProbableReceiver.Incomplete {
		t.Fatal("incomplete without a cap")
	}
}

// The group is listed by name and as the row lists nodes.
func TestProbableReceiverGroup2064(t *testing.T) {
	w := g2064Setup(t, nil)
	w.feed("ab", "88", 30, `["e5f6"]`)
	w.feed("aa", "88", 25, `["c3d4"]`)
	r := w.row(t)
	if r.ProbableReceiver == nil || r.ProbableReceiver.Requests != 30 {
		t.Fatalf("entry %+v", r.ProbableReceiver)
	}
	var names []string
	for _, n := range r.ProbableReceiver.Nodes {
		names = append(names, n.Name+"/"+n.Role)
	}
	if got := strings.Join(names, ","); got != "alpha/repeater,bravo/repeater,charlie/room" {
		t.Fatalf("group %s", got)
	}
}

// Test 3: visibility. A set with any key outside the visible roster says
// nothing, a hop naming a hidden node says nothing, a name-hidden node is
// named as the row lists it, and the answer never tells why.
func TestProbableReceiverVisibility2064(t *testing.T) {
	t.Run("blocked node next to the hop: those requests say nothing", func(t *testing.T) {
		cfg := &Config{}
		cfg.SetNodeBlacklist([]string{g2064Echo})
		w := g2064Setup(t, cfg, [2]string{g2064Hop1, g2064Echo})
		w.g2064Base(1)
		if s := g2064Entries(w.entries(t)); s != "{880a,880b,880c}:7" {
			t.Fatalf("entries %s", s)
		}
	})
	t.Run("node in no row next to the hop", func(t *testing.T) {
		w := g2064Setup(t, nil, [2]string{g2064Hop1, g2064Ghost})
		w.g2064Base(1)
		if s := g2064Entries(w.entries(t)); s != "{880a,880b,880c}:7" {
			t.Fatalf("entries %s", s)
		}
	})
	t.Run("hidden by name, not listed here (node page view)", func(t *testing.T) {
		cfg := &Config{HiddenNamePrefixes: []string{"echo"}}
		w := g2064Setup(t, cfg, [2]string{g2064Hop1, g2064Echo})
		w.g2064Base(1)
		w.s.store.exitHint.requests.Store(nil)
		p, vis, _ := w.s.requestView(false)
		if s := g2064Entries(p.probableReceivers(0x88, vis)); s != "{880a,880b,880c}:7" {
			t.Fatalf("entries %s", s)
		}
	})
	t.Run("hop names a blocked node", func(t *testing.T) {
		cfg := &Config{}
		cfg.SetNodeBlacklist([]string{g2064Hop1})
		w := g2064Setup(t, cfg)
		w.g2064Base(1)
		if s := g2064Entries(w.entries(t)); s != "{880a,880b,880c}:7" {
			t.Fatalf("entries %s", s)
		}
	})
	t.Run("name-hidden node is named as the row lists it", func(t *testing.T) {
		cfg := &Config{HiddenNamePrefixes: []string{"alp"}}
		w := g2064Setup(t, cfg)
		w.g2064Base(2)
		r := w.row(t)
		if r.ProbableReceiver == nil || len(r.ProbableReceiver.Nodes) != 1 || r.ProbableReceiver.Nodes[0].Pubkey != g2064Alpha || !r.ProbableReceiver.Nodes[0].NameHidden {
			t.Fatalf("entry %+v", r.ProbableReceiver)
		}
	})
	// The answer with a blocked node next to hop1 is byte for byte the
	// answer in which hop1's requests had no usable hop at all.
	t.Run("nothing tells why", func(t *testing.T) {
		answer := func(path string, extra ...[2]string) string {
			cfg := &Config{}
			cfg.SetNodeBlacklist([]string{g2064Echo})
			w := g2064Setup(t, cfg, extra...)
			w.feed("aa", "88", 40, path)
			w.feed("ab", "88", 30, `["e5f6"]`)
			resp := w.get("/api/analytics/requests")
			if resp.Code != 200 {
				t.Fatalf("status %d", resp.Code)
			}
			return resp.Body.String()
		}
		blocked := answer(`["c3d4"]`, [2]string{g2064Hop1, g2064Echo})
		unknown := answer(`["9999"]`)
		if blocked != unknown {
			t.Fatalf("answers differ:\n%s\n%s", blocked, unknown)
		}
		if strings.Contains(blocked, g2064Echo) || strings.Contains(blocked, `"echo"`) {
			t.Fatalf("blocked node in the answer: %s", blocked)
		}
		var a RequestAnalytics
		if err := json.Unmarshal([]byte(blocked), &a); err != nil {
			t.Fatal(err)
		}
		r := req1548Receiver(t, a, "88")
		if r.ProbableReceiver == nil || r.ProbableReceiver.Requests != 30 || len(r.ProbableReceiver.Nodes) != 3 {
			t.Fatalf("entry %+v", r.ProbableReceiver)
		}
	})
	// Control: without the blocked node hop1 names alpha.
	w := g2064Setup(t, nil)
	w.g2064Base(1)
	if s := g2064Entries(w.entries(t)); s != "{880a}:10 {880a,880b,880c}:7" {
		t.Fatalf("control entries %s", s)
	}
}

// Test 4: a last hop that did not fit the hourly cap points nowhere and
// marks the entry.
func TestProbableReceiverIncomplete2064(t *testing.T) {
	w := g2064Setup(t, nil)
	w.feed("aa", "88", 30, `["c3d4"]`)
	// Fill the hour's hop map with another receiver's hops.
	for i := range requestMaxHops - 1 {
		w.feed("bb", "22", 1, fmt.Sprintf(`["%04x"]`, 0x8000+i))
	}
	w.feed("cc", "88", 5, `["c3d4"]`) // a new (pair, hop): does not fit
	r := w.row(t)
	if r.Requests != 35 || r.ProbableReceiver == nil || r.ProbableReceiver.Requests != 30 || !r.ProbableReceiver.Incomplete {
		t.Fatalf("row %d, entry %+v", r.Requests, r.ProbableReceiver)
	}
}

// Test 5: never on a node page.
func TestProbableReceiverNotOnNodePage2064(t *testing.T) {
	w := g2064Setup(t, nil)
	w.g2064Base(3)
	if r := w.row(t); r.ProbableReceiver == nil {
		t.Fatal("no entry in the analytics answer")
	}
	resp := w.get("/api/nodes/" + g2064Alpha + "/requests")
	if resp.Code != 200 {
		t.Fatalf("status %d", resp.Code)
	}
	if strings.Contains(resp.Body.String(), "probableReceiver") {
		t.Fatalf("node page carries the guess: %s", resp.Body.String())
	}
	for _, typ := range []reflect.Type{reflect.TypeOf(RepeaterRequestStats{}), reflect.TypeOf(RequestReceiverEvidence{})} {
		for i := range typ.NumField() {
			if strings.HasPrefix(typ.Field(i).Tag.Get("json"), "probableReceiver") {
				t.Fatalf("%s has a probableReceiver field", typ.Name())
			}
		}
	}
}

// No neighbour graph or no kept hops: no entry, nothing else changes.
func TestProbableReceiverNoEvidence2064(t *testing.T) {
	w := g2064Setup(t, nil)
	w.s.neighborGraph.Store(nil)
	w.g2064Base(3)
	if r := w.row(t); r.ProbableReceiver != nil {
		t.Fatalf("entry without a graph: %+v", r.ProbableReceiver)
	}
	w = g2064Setup(t, nil)
	w.feed("aa", "88", 50, `[]`)
	if r := w.row(t); r.ProbableReceiver != nil || r.Requests != 50 {
		t.Fatalf("entry without hops: %+v", r.ProbableReceiver)
	}
}

// Test 6: the snapshot step at the hourly cap stays cheap: 512 hops an
// hour over 168 hours (86,016 distinct 3-byte hops) spread over 256
// receivers, each hop repeater with 64 resolved neighbours, two of them on
// the receiver's byte. The benchmark gives the figure; the test's bound
// holds even under -race.
func g2064Worst() (*[256]requestSummary, map[uint32]requestHopFact, *requestSnapshot) {
	var totals [256]requestSummary
	facts := make(map[uint32]requestHopFact)
	nodes := make(map[string]RequestPeer)
	const hops = requestMaxHops * 168
	per := hops / 256
	all := make([]requestHopCount, 0, hops)
	for i := range hops {
		d := i / per
		hop := uint32(3)<<24 | uint32(i)
		all = append(all, requestHopCount{hop: hop, requests: 3})
		nb := make(map[string]struct{}, 64)
		for j := range 64 {
			b := d
			if j >= 2 {
				b = (d + j) % 256
			}
			pk := fmt.Sprintf("%02x%062x", b, j)
			nb[pk] = struct{}{}
			nodes[pk] = RequestPeer{Pubkey: pk, Name: pk[:6], Role: "repeater"}
		}
		facts[hop] = requestHopFact{pk: fmt.Sprintf("ff%062x", i), neighbours: nb}
	}
	for d := range totals {
		totals[d].routes = all[d*per : (d+1)*per]
		totals[d].requests = uint32(per * 3 * 4)
	}
	p := &requestSnapshot{totals: &totals, nodes: nodes}
	return &totals, facts, p
}

func g2064Step(totals *[256]requestSummary, facts map[uint32]requestHopFact, p *requestSnapshot, vis requestVisibility) int {
	p.guesses = requestGuessRoutes(totals, facts)
	n := 0
	for d := range requestAnalyticsRows {
		if p.probableReceiver(byte(d), vis) != nil {
			n++
		}
	}
	return n
}

func TestProbableReceiverWorstCase2064(t *testing.T) {
	totals, facts, p := g2064Worst()
	vis := requestVisibility{p: p, cfg: &Config{}, showNameHidden: true}
	start := time.Now()
	if n := g2064Step(totals, facts, p, vis); n != requestAnalyticsRows {
		t.Fatalf("%d rows with an entry, want %d", n, requestAnalyticsRows)
	}
	// Loose, so -race on a busy runner passes; it catches a blow-up. The
	// allocation bound is the exact guard: about 192k at the cap, against
	// 6.5M with a map per hop node.
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("snapshot step took %v at the cap", d)
	}
	if a := testing.AllocsPerRun(1, func() { g2064Step(totals, facts, p, vis) }); a > 400_000 {
		t.Fatalf("%.0f allocations at the cap", a)
	}
}

func BenchmarkProbableReceiverWorstCase2064(b *testing.B) {
	totals, facts, p := g2064Worst()
	vis := requestVisibility{p: p, cfg: &Config{}, showNameHidden: true}
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		g2064Step(totals, facts, p, vis)
	}
}

// A 2-byte and a 3-byte hop that name the same repeater add up in one set;
// an even split between two sets is decided by the lowest keys, the same
// on every request.
func TestProbableReceiverMergeAndTie2064(t *testing.T) {
	w := g2064Setup(t, nil)
	w.feed("aa", "88", 6, `["c3d4"]`)
	w.feed("ab", "88", 4, `["c3d451"]`)
	if s := g2064Entries(w.entries(t)); s != "{880a}:10" {
		t.Fatalf("merged: %s", s)
	}
	w.feed("ac", "88", 10, `["e5f6"]`)
	for range 3 {
		if s := g2064Entries(w.entries(t)); s != "{880a}:10 {880a,880b,880c}:10" {
			t.Fatalf("tie: %s", s)
		}
	}
}
