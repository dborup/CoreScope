package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #951 M2: node mode of the relay view. The anchor is a node: the hops that
// count on each copy are the ones after the node (firmware Mesh.cpp
// routeRecvPacket appends each forwarder, so what follows the node's own
// hash is where its traffic went). Keys and nodes are relayTestResolver's.

// e5f6 is the anchor node in these tests: a repeater the resolver names.
var relayNodeAnchor = propKey("e5f6")

func relayNodeOpts() relayGraphOpts {
	opt := relayOpts()
	opt.anchorID = relayNodeAnchor
	opt.anchorKey = relayNodeAnchor
	opt.fromAnchor = true
	return opt
}

// relaySent is a flood copy of a packet the anchor sent (its own advert).
func relaySent(tx int, ts int64, path string) relayObs {
	return relayObs{txID: tx, ts: ts, path: path, flood: true, origin: true}
}

// The node's own advert: every hop is after it. The first hop is layer 1,
// the edge starts at the node and none ends at it.
func TestRelayGraphNode_OriginWholePath_951(t *testing.T) {
	g := buildRelayGraph([]relayObs{relaySent(1, 100, `["A1B2","C3D4"]`)}, relayTestResolver(), relayNodeOpts())
	if g.Totals.Packets != 1 || g.Totals.Hops != 2 {
		t.Fatalf("totals: %+v", g.Totals)
	}
	if relayEdgeOf(g, relayNodeAnchor, propKey("a1b2")) == nil || relayEdgeOf(g, propKey("a1b2"), propKey("c3d4")) == nil {
		t.Fatalf("edges: %+v", g.Edges)
	}
	if relayEdgeOf(g, propKey("c3d4"), relayNodeAnchor) != nil {
		t.Fatalf("an edge ends at the node in node mode: %+v", g.Edges)
	}
	if l := relayNodeOf(g, "a1b2").Layer; l != 1 {
		t.Fatalf("first hop after the node: layer %d, want 1", l)
	}
	if l := relayNodeOf(g, "c3d4").Layer; l != 2 {
		t.Fatalf("second hop after the node: layer %d, want 2", l)
	}
}

// A packet the node relayed from a middle position: only the subpath after
// the node counts. The hop before it is neither a row nor a counted hop.
func TestRelayGraphNode_MiddlePositionSubpath_951(t *testing.T) {
	g := buildRelayGraph([]relayObs{relayFlood(1, 100, `["D0D0","E5F6","A1B2"]`)}, relayTestResolver(), relayNodeOpts())
	if relayNodeOf(g, "d0d0") != nil {
		t.Fatalf("the hop before the node is a row: %+v", g.Nodes)
	}
	if g.Totals.Hops != 1 || g.Totals.Packets != 1 {
		t.Fatalf("totals: %+v", g.Totals)
	}
	n := relayNodeOf(g, "a1b2")
	if n == nil || n.Layer != 1 || n.SoleShare != 1 {
		t.Fatalf("a1b2: %+v", n)
	}
	if relayEdgeOf(g, relayNodeAnchor, propKey("a1b2")) == nil || relayEdgeOf(g, propKey("d0d0"), relayNodeAnchor) != nil {
		t.Fatalf("edges: %+v", g.Edges)
	}
}

// The node at the first position, and at the last: there an observer heard
// the node itself pass the packet on, a zero-hop copy.
func TestRelayGraphNode_FirstAndLastPosition_951(t *testing.T) {
	g := buildRelayGraph([]relayObs{relayFlood(1, 100, `["E5F6","A1B2"]`)}, relayTestResolver(), relayNodeOpts())
	if n := relayNodeOf(g, "a1b2"); n == nil || n.Layer != 1 || n.Packets != 1 {
		t.Fatalf("first position: %+v", g.Nodes)
	}
	g = buildRelayGraph([]relayObs{relayFlood(1, 100, `["A1B2","E5F6"]`)}, relayTestResolver(), relayNodeOpts())
	if len(g.Nodes) != 0 || g.Totals.ZeroHopPackets != 1 || g.Totals.Packets != 1 || g.Totals.Hops != 0 {
		t.Fatalf("last position: nodes %+v totals %+v", g.Nodes, g.Totals)
	}
}

// A copy that did not pass the node (by a name we can confirm) is not the
// node's traffic: it is not counted and does not take a1b2's sole share.
func TestRelayGraphNode_CopyWithoutNodeSkipped_951(t *testing.T) {
	in := []relayObs{
		relayFlood(1, 100, `["E5F6","A1B2"]`),
		relayFlood(1, 101, `["C3D4"]`),      // another route, not through the node
		relayFlood(1, 102, `["E5","D0D0"]`), // a 1-byte hash cannot name the node
		relayFlood(2, 103, `["C3D4"]`),      // a packet with no copy through the node
	}
	g := buildRelayGraph(in, relayTestResolver(), relayNodeOpts())
	if g.Totals.Packets != 1 || g.Totals.Observations != 1 || g.Totals.FloodObservations != 1 {
		t.Fatalf("totals: %+v", g.Totals)
	}
	if n := relayNodeOf(g, "a1b2"); n == nil || n.SolePackets != 1 {
		t.Fatalf("a1b2: %+v", n)
	}
	if relayNodeOf(g, "c3d4") != nil || relayNodeOf(g, "d0d0") != nil {
		t.Fatalf("hops of copies that skipped the node: %+v", g.Nodes)
	}
}

// The copies skipped because the node cannot be named on them are counted,
// so the page can say how many were left out (#1719, PR 1688 review).
// Observer mode skips none.
func TestRelayGraphNode_SkippedCopiesCounted_1719(t *testing.T) {
	in := []relayObs{
		relayFlood(1, 100, `["E5F6","A1B2"]`),
		relayFlood(1, 101, `["C3D4"]`),      // another route
		relayFlood(1, 102, `["E5","D0D0"]`), // a 1-byte hash
		relayFlood(2, 103, `["C3D4"]`),      // no copy through the node
		relaySent(3, 104, `["A1B2"]`),       // the node's own advert: not skipped
		{txID: 4, ts: 105, path: `[]`, flood: false},
	}
	g := buildRelayGraph(in, relayTestResolver(), relayNodeOpts())
	if g.Totals.SkippedCopies != 3 {
		t.Fatalf("skipped copies = %d, want 3 (totals %+v)", g.Totals.SkippedCopies, g.Totals)
	}
	opt := relayOpts()
	opt.anchorID, opt.anchorKey = relayTestAnchor, relayNodeAnchor
	if obs := buildRelayGraph(in, relayTestResolver(), opt); obs.Totals.SkippedCopies != 0 {
		t.Fatalf("observer mode skipped %d copies", obs.Totals.SkippedCopies)
	}
	b, _ := json.Marshal(buildRelayGraph(in[:1], relayTestResolver(), relayNodeOpts()).Totals)
	if strings.Contains(string(b), "skipped_copies") {
		t.Errorf("zero is left out of the answer: %s", b)
	}
}

// Observer mode is unchanged by node mode: a copy without the anchor counts.
func TestRelayGraphNode_ObserverModeKeepsEveryCopy_951(t *testing.T) {
	in := []relayObs{relayFlood(1, 100, `["E5F6","A1B2"]`), relayFlood(1, 101, `["C3D4"]`)}
	opt := relayOpts()
	opt.anchorID, opt.anchorKey = relayTestAnchor, relayNodeAnchor
	g := buildRelayGraph(in, relayTestResolver(), opt)
	if g.Totals.FloodObservations != 2 || relayNodeOf(g, "c3d4") == nil || relayNodeOf(g, "a1b2").SolePackets != 0 {
		t.Fatalf("observer mode: totals %+v nodes %+v", g.Totals, g.Nodes)
	}
}

// Share vs sole share after the node: two copies left through a1b2 and then
// split, so a1b2 is the only way out and c3d4/d0d0 only carried.
func TestRelayGraphNode_ShareVsSoleShare_951(t *testing.T) {
	in := []relayObs{
		relaySent(1, 100, `["A1B2","C3D4"]`),
		relaySent(1, 101, `["A1B2","D0D0"]`),
	}
	g := buildRelayGraph(in, relayTestResolver(), relayNodeOpts())
	if n := relayNodeOf(g, "a1b2"); n.Share != 1 || n.SoleShare != 1 {
		t.Fatalf("a1b2: %+v", n)
	}
	for _, p := range []string{"c3d4", "d0d0"} {
		if n := relayNodeOf(g, p); n.Share != 1 || n.SoleShare != 0 {
			t.Fatalf("%s: %+v", p, n)
		}
	}
}

// The sender area of a relayed packet is its own first relay (the hop
// before the node, or the node itself at the first position); the node's
// own adverts count their first hop, as in observer mode.
func TestRelayGraphNode_SenderAreas_951(t *testing.T) {
	var in []relayObs
	for i := 0; i < 60; i++ {
		first := []string{`"D0D0",`, `"D1D1",`, ``}[i%3]
		in = append(in, relayFlood(i, int64(i), `[`+first+`"E5F6","A1B2"]`))
	}
	if n := relayNodeOf(buildRelayGraph(in, relayTestResolver(), relayNodeOpts()), "a1b2"); n.SenderAreas != 3 || !n.Dependency {
		t.Fatalf("relayed from three first relays: %+v", n)
	}
	in = in[:0]
	for i := 0; i < 60; i++ {
		in = append(in, relaySent(i, int64(i), `["A1B2","C3D4"]`))
	}
	g := buildRelayGraph(in, relayTestResolver(), relayNodeOpts())
	if n := relayNodeOf(g, "a1b2"); n.SenderAreas != 1 || n.Dependency {
		t.Fatalf("own adverts through one first hop: %+v", n)
	}
	if n := relayNodeOf(g, "c3d4"); n.SenderAreas != 1 || n.Dependency {
		t.Fatalf("own adverts, second hop: %+v", n)
	}
}

// A path that passes the node twice counts from its last pass.
func TestRelayGraphNode_LoopCountsFromLastPass_951(t *testing.T) {
	g := buildRelayGraph([]relayObs{relayFlood(1, 100, `["E5F6","D0D0","E5F6","A1B2"]`)}, relayTestResolver(), relayNodeOpts())
	if relayNodeOf(g, "d0d0") != nil || relayNodeOf(g, "a1b2") == nil || g.Totals.Hops != 1 {
		t.Fatalf("nodes %+v totals %+v", g.Nodes, g.Totals)
	}
}

// Direct copies of the node's packets are counted and left out.
func TestRelayGraphNode_DirectCounted_951(t *testing.T) {
	in := []relayObs{relaySent(1, 100, `["A1B2"]`), {txID: 2, ts: 101, path: `["C3D4"]`, origin: true}}
	g := buildRelayGraph(in, relayTestResolver(), relayNodeOpts())
	if g.Totals.Packets != 1 || g.Totals.DirectObservations != 1 || g.Totals.DirectPackets != 1 || relayNodeOf(g, "c3d4") != nil {
		t.Fatalf("totals %+v nodes %+v", g.Totals, g.Nodes)
	}
}

// ---- the copy under the store's read lock ----

func relayNodeTx(id int, latest string, decoded string, obs ...*StoreObs) *StoreTx {
	flood, advert := RouteFlood, PayloadADVERT
	tx := &StoreTx{ID: id, RouteType: &flood, LatestSeen: latest, FirstSeen: latest, DecodedJSON: decoded}
	if decoded != "" {
		tx.PayloadType = &advert
	}
	for _, o := range obs {
		o.TransmissionID = id
	}
	tx.Observations = obs
	tx.ObservationCount = len(obs)
	return tx
}

func TestRelayCopyNodeObs_951(t *testing.T) {
	now := time.Now().UTC()
	ts := func(ago time.Duration) string { return now.Add(-ago).Format(time.RFC3339) }
	pk := relayNodeAnchor
	own := `{"pubKey":"` + pk + `","name":"me"}`
	other := `{"pubKey":"` + propKey("a1b2") + `"}`
	forged := `{"pubKey":"` + pk + `","signatureValid":false}`
	o := func(path string, ago time.Duration) *StoreObs {
		return &StoreObs{ObserverID: "o", PathJSON: path, Timestamp: ts(ago)}
	}
	txs := []*StoreTx{
		relayNodeTx(1, ts(time.Hour), own, o(`["A1B2"]`, time.Hour), &StoreObs{ObserverID: "o", PathJSON: `["C3D4"]`, Timestamp: ts(time.Hour), Direction: "tx"}),
		relayNodeTx(2, ts(2*time.Hour), other, o(`["E5F6","A1B2"]`, 2*time.Hour)),
		relayNodeTx(3, ts(3*time.Hour), "", o(`["E5F6"]`, 3*time.Hour), &StoreObs{ObserverID: "o", PathJSON: `["D0D0"]`, Timestamp: ts(3 * time.Hour), wireRoute: uint8(RouteDirect + 1)}),
		relayNodeTx(4, ts(30*time.Hour), own, o(`["A1B2"]`, 30*time.Hour)), // outside the window
		relayNodeTx(5, ts(4*time.Hour), forged, o(`["A1B2"]`, 4*time.Hour)),
		relayNodeTx(6, ts(time.Hour), "", o(`["D1D1"]`, 30*time.Hour), o(`["E5F6","D0D0"]`, time.Hour)), // heard before and in the window
	}
	s := &PacketStore{byNode: map[string][]*StoreTx{pk: txs}}
	since := now.Add(-24 * time.Hour)
	got, truncated := s.copyNodeRelayObs(pk, since, 100, 1000)
	if truncated {
		t.Fatal("truncated without a cap reached")
	}
	type want struct {
		tx     int
		flood  bool
		origin bool
	}
	wants := map[string]want{
		`["A1B2"]`:        {1, true, true},
		`["E5F6","A1B2"]`: {2, true, false},
		`["E5F6"]`:        {3, true, false},
		`["D0D0"]`:        {3, false, false},
		`["E5F6","D0D0"]`: {6, true, false},
	}
	seen := map[int]bool{}
	for _, r := range got {
		seen[r.txID] = true
		w, ok := wants[r.path]
		if r.txID == 5 {
			if r.origin {
				t.Fatal("an advert with an invalid signature counts as sent by the node")
			}
			continue
		}
		if !ok || w.tx != r.txID || w.flood != r.flood || w.origin != r.origin {
			t.Fatalf("copied %+v", r)
		}
	}
	if seen[4] || !seen[1] || !seen[2] || !seen[3] || !seen[5] || !seen[6] {
		t.Fatalf("transmissions copied: %v", seen)
	}
	if len(got) != 6 { // tx 6's copy before the window is not one
		t.Fatalf("copied %d observations: %+v", len(got), got)
	}

	// The transmission cap keeps the newest; the observation cap stops at
	// a whole transmission. Both set truncated.
	got, truncated = s.copyNodeRelayObs(pk, since, 2, 1000)
	if !truncated {
		t.Fatal("transmission cap: not truncated")
	}
	ids := map[int]bool{}
	for _, r := range got {
		ids[r.txID] = true
	}
	if len(ids) != 2 || !ids[1] || !ids[6] {
		t.Fatalf("transmission cap kept %v, want the newest two (1, 6)", ids)
	}
	got, truncated = s.copyNodeRelayObs(pk, since, 100, 3)
	if !truncated {
		t.Fatal("observation cap: not truncated")
	}
	ids = map[int]bool{}
	for _, r := range got {
		ids[r.txID] = true
	}
	if len(ids) != 3 || !ids[6] || !ids[1] || !ids[2] {
		t.Fatalf("observation cap kept %v, want the newest whole transmissions 6, 1, 2", ids)
	}
	// Five transmissions were heard in the window: an older one takes no
	// slot of the cap.
	if _, truncated := s.copyNodeRelayObs(pk, since, 5, 1000); truncated {
		t.Fatal("a transmission before the window counted against the cap")
	}
	if got, _ := s.copyNodeRelayObs("nobody", since, 100, 1000); len(got) != 0 {
		t.Fatalf("unknown node copied %d", len(got))
	}
}

// ---- the handler ----

// relayNodeServer is setupTestServer with one 64-hex repeater (the anchor,
// "Anchor Node") that sent two adverts, heard through a 2-byte hop of
// another repeater ("Next Hop") and then an unknown 2-byte hash (C3C3).
func relayNodeServer(t *testing.T) (*Server, http.Handler, string, string) {
	t.Helper()
	db := setupTestDB(t)
	seedTestData(t, db)
	anchor := "e5f6" + strings.Repeat("1", 60)
	next := "a1b2" + strings.Repeat("2", 60)
	now := time.Now().UTC()
	recent := now.Add(-time.Hour).Format(time.RFC3339)
	for _, n := range [][2]string{{anchor, "Anchor Node"}, {next, "Next Hop"}} {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
			VALUES (?, ?, 'repeater', 56.0, 10.0, ?, '2026-01-01T00:00:00Z', 5)`, n[0], n[1], recent); err != nil {
			t.Fatal(err)
		}
	}
	for i, hash := range []string{"aaaa000000000951", "bbbb000000000951"} {
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, from_pubkey)
			VALUES ('11', ?, ?, 1, 4, ?, ?)`, hash, recent, `{"pubKey":"`+anchor+`","name":"Anchor Node","type":"ADVERT"}`, anchor)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
			VALUES (?, 1, 5, -100, '["A1B2","C3C3"]', ?)`, id, now.Add(-time.Duration(30+i)*time.Minute).Unix()); err != nil {
			t.Fatal(err)
		}
	}
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	store.config = cfg
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router, anchor, next
}

func TestHandleNodeRelays_951(t *testing.T) {
	srv, router, anchor, next := relayNodeServer(t)
	get := func(url string) (*httptest.ResponseRecorder, RelayGraphResponse) {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
		var resp RelayGraphResponse
		if w.Code == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("%s: %v", url, err)
			}
		}
		return w, resp
	}
	w, resp := get("/api/nodes/" + anchor + "/relays")
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var shape map[string]json.RawMessage
	json.Unmarshal(w.Body.Bytes(), &shape)
	for _, k := range []string{"anchor", "window", "totals", "rules", "nodes", "edges"} {
		if _, ok := shape[k]; !ok {
			t.Fatalf("missing %q: %s", k, w.Body.String())
		}
	}
	if resp.Anchor.Kind != "node" || resp.Anchor.ID != anchor || resp.Anchor.Name != "Anchor Node" {
		t.Fatalf("anchor: %+v", resp.Anchor)
	}
	if resp.Window.Hours != relayDefaultHours || resp.Window.MaxPackets != relayNodeMaxPackets {
		t.Fatalf("window: %+v", resp.Window)
	}
	// Layers count from the node: Next Hop is the first hop after it (it
	// would be 2 from the observer).
	var nh *RelayGraphNode
	for i := range resp.Nodes {
		if resp.Nodes[i].Key == next {
			nh = &resp.Nodes[i]
		}
	}
	if resp.Totals.Packets != 2 || len(resp.Nodes) != 2 || nh == nil || nh.Name != "Next Hop" || nh.SoleShare != 1 || nh.Layer != 1 {
		t.Fatalf("totals %+v nodes %+v", resp.Totals, resp.Nodes)
	}
	if len(resp.Edges) != 0 { // two observations: below the minimum edge count
		t.Fatalf("edges %+v", resp.Edges)
	}
	if _, resp := get("/api/nodes/" + strings.ToUpper(anchor) + "/relays?hours=168"); resp.Window.Hours != 168 || resp.Anchor.ID != anchor {
		t.Fatalf("upper-case key, 7 d: %+v %+v", resp.Anchor, resp.Window)
	}
	// The node and observer caches never share a key, even for an id that
	// is both.
	for k := range srv.relays.cache {
		if strings.HasPrefix(k, anchor) {
			t.Fatalf("node answer cached under an observer-style key %q", k)
		}
	}
	// An observer id that spells the node's key never reads it (review
	// finding 1): it is an unknown observer, and caches nothing.
	before := len(srv.relays.cache)
	if w, _ := get("/api/observers/node:" + anchor + "/relays"); w.Code != 404 {
		t.Fatalf("observer id node:<pk>: %d %s", w.Code, w.Body.String())
	}
	if len(srv.relays.cache) != before {
		t.Fatal("observer id node:<pk> was cached")
	}
	if w, _ := get("/api/nodes/aabbccdd11223344/relays"); w.Code != 400 {
		t.Fatalf("short key: %d", w.Code)
	}
	cached := len(srv.relays.cache)
	if w, _ := get("/api/nodes/" + strings.Repeat("9", 64) + "/relays"); w.Code != 404 {
		t.Fatalf("unknown node: %d", w.Code)
	}
	if len(srv.relays.cache) != cached {
		t.Fatal("an unknown node was cached")
	}
	srv.cfg.SetNodeBlacklist([]string{anchor})
	if w, _ := get("/api/nodes/" + anchor + "/relays"); w.Code != 404 {
		t.Fatalf("blacklisted node: %d", w.Code)
	}
	// A hidden name hides the node also from a cached answer.
	srv.cfg = &Config{Port: 3000, HiddenNamePrefixes: []string{"Anchor"}}
	if w, _ := get("/api/nodes/" + anchor + "/relays"); w.Code != 404 {
		t.Fatalf("hidden name: %d", w.Code)
	}
}

// A hidden repeater after the node is withheld at serve time, as in
// observer mode.
func TestHandleNodeRelays_HiddenRelayWithheld_951(t *testing.T) {
	srv, router, anchor, next := relayNodeServer(t)
	get := func() RelayGraphResponse {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes/"+anchor+"/relays", nil))
		if w.Code != 200 {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		var resp RelayGraphResponse
		json.Unmarshal(w.Body.Bytes(), &resp)
		return resp
	}
	if resp := get(); !relayRespHas(resp, next) {
		t.Fatalf("setup: %+v", resp.Nodes)
	}
	srv.cfg.SetNodeBlacklist([]string{next})
	resp := get()
	raw, _ := json.Marshal(resp)
	if strings.Contains(string(raw), next) || strings.Contains(string(raw), "Next Hop") || resp.Totals.WithheldHops != 1 {
		t.Fatalf("hidden next hop served: %s", raw)
	}
}

// Observer mode: a second path that names the anchor again reads the
// interned anchor token (it panicked with index -2 before M2).
func TestRelayGraph_AnchorTokenSeenTwice_951(t *testing.T) {
	opt := relayOpts()
	opt.anchorKey = propKey("d0d0")
	opt.anchorID = "D0D0" + strings.Repeat("0", 60)
	in := []relayObs{relayFlood(1, 1, `["A1B2","D0D0"]`), relayFlood(2, 2, `["D0D0","C3D4"]`)}
	g := buildRelayGraph(in, relayTestResolver(), opt)
	if relayNodeOf(g, "d0d0") != nil || g.Totals.Packets != 2 || g.Totals.UnresolvedHops != 0 {
		t.Fatalf("nodes %+v totals %+v", g.Nodes, g.Totals)
	}
}

// ---- measurements (#951 M2 perf) ----

// relayNodeSynth is relaySynth's n observations with one node (the anchor,
// the resolver's node 0) on every copy: at the start of 10 % of the
// packets (its own adverts), else at a position fixed per packet. It is
// the busiest node there can be: in every observation read.
func relayNodeSynth(n int) ([]relayObs, *propResolver, string) {
	in, r := relaySynth(n)
	anchor := r.pks[0]
	for i := range in {
		toks := strings.Split(strings.Trim(in[i].path, "[]"), ",")
		hl := len(toks[0]) - 2
		tok := `"` + strings.ToUpper(anchor[:hl]) + `"`
		pos := 0
		if in[i].txID%10 == 0 {
			in[i].origin = true
		} else {
			pos = in[i].txID % len(toks)
		}
		if !in[i].origin {
			toks = append(toks[:pos], append([]string{tok}, toks[pos:]...)...)
		}
		in[i].path = "[" + strings.Join(toks, ",") + "]"
	}
	return in, r, anchor
}

func benchmarkNodeRelayGraph(b *testing.B, n int) {
	in, r, anchor := relayNodeSynth(n)
	opt := relayOpts()
	opt.minEdgeCount = relayMinEdgeCount
	opt.maxObs = 0
	opt.anchorID, opt.anchorKey, opt.fromAnchor = anchor, anchor, true
	work := make([]relayObs, len(in))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		copy(work, in)
		buildRelayGraph(work, r, opt)
	}
}

func BenchmarkNodeRelayGraph_100k_951(b *testing.B) { benchmarkNodeRelayGraph(b, 100_000) }
func BenchmarkNodeRelayGraph_250k_951(b *testing.B) { benchmarkNodeRelayGraph(b, 250_000) }

// The part under the store's read lock: txs transmissions of the node in
// the window, obsPer observations each; the copy reads the newest 2,000.
func benchmarkNodeRelayCopy(b *testing.B, txs, obsPer int) {
	now := time.Now().UTC()
	pk := propKey("e5f6")
	flood := RouteFlood
	list := make([]*StoreTx, txs)
	for i := range list {
		at := now.Add(-time.Duration(i) * 20 * time.Second).Format(time.RFC3339)
		tx := &StoreTx{ID: i, RouteType: &flood, FirstSeen: at, LatestSeen: at}
		for k := 0; k < obsPer; k++ {
			o := &StoreObs{TransmissionID: i, ObserverID: "o" + strconv.Itoa(k), PathJSON: `["A1B2","E5F6","C3D4"]`, Timestamp: at}
			o.ParsedTime()
			tx.Observations = append(tx.Observations, o)
		}
		tx.ObservationCount = obsPer
		list[i] = tx
	}
	s := &PacketStore{byNode: map[string][]*StoreTx{pk: list}}
	since := now.Add(-7 * 24 * time.Hour)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.copyNodeRelayObs(pk, since, relayNodeMaxPackets, relayMaxObs)
	}
}

// 2,000 packets of 50 copies: 100k observations read.
func BenchmarkNodeRelayCopy_2kTx_100k_951(b *testing.B) { benchmarkNodeRelayCopy(b, 2_000, 50) }

// 30,000 packets in the window (a central repeater over 7 days), the
// newest 2,000 of 50 copies read.
func BenchmarkNodeRelayCopy_30kTx_951(b *testing.B) { benchmarkNodeRelayCopy(b, 30_000, 50) }

// The node answer for the busiest node at 100k observations: size logged
// for the PR, asserted against the same bound as the observer view.
func TestRelayGraphNode_ResponseSize100k_951(t *testing.T) {
	in, r, anchor := relayNodeSynth(100_000)
	opt := relayOpts()
	opt.minEdgeCount = relayMinEdgeCount
	opt.maxObs = 0
	opt.anchorID, opt.anchorKey, opt.fromAnchor = anchor, anchor, true
	start := time.Now()
	g := buildRelayGraph(in, r, opt)
	took := time.Since(start)
	resp := relayGraphResponse(g)
	resp.Anchor = RelayAnchor{Kind: "node", ID: anchor, Name: "Some node name"}
	resp.Window.MaxPackets = relayNodeMaxPackets
	raw, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("100k obs: packets %d nodes %d edges %d truncated %v: %d bytes JSON, built in %v", g.Totals.Packets, len(resp.Nodes), len(resp.Edges), resp.Totals.Truncated, len(raw), took)
	if g.Totals.FloodObservations == 0 || len(resp.Nodes) == 0 {
		t.Fatalf("the synthetic node is on no copy: %+v", g.Totals)
	}
	if len(resp.Nodes) > relayMaxNodes || len(resp.Edges) > relayMaxEdges || len(raw) > 200_000 {
		t.Fatalf("caps: %d nodes %d edges %d bytes", len(resp.Nodes), len(resp.Edges), len(raw))
	}
}
