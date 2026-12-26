package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1787: the node page of a repeater says when another one in the
// Collision Risk list (#1807) shares its first key byte (or first two
// bytes) and has a first-hop
// neighbour in common with it or is its neighbour. The partners come from
// the #1786 pair computation (rankCollisionPairs) in the hash-collisions
// recomputer pass, indexed by key, and are served with the node detail.

type env1787 struct {
	srv                          *Server
	router                       *mux.Router
	a, room, b, d, comp, far, n1 string
	n2, n3, unk, e1              string
}

// newEnv1787 (hash size: the one hashSizeInfo gives, as the Collision
// Risk list reads it):
//
//	A    repeater 4911aa…  2 bytes (Copenhagen)
//	R    room     4955…    1 byte; 1 km from A; shares N1, N2, N3 with A
//	                       (a room server: not in Collision Risk, #1807)
//	U    repeater 4966…    size unknown; shares N1, N2, N3 with A (not in
//	                       Collision Risk either, #1807)
//	E    repeater 4911cc…  1 byte; shares N1, N2 with A: a 1-byte partner,
//	                       not a 2-byte one (on a 2-byte path it answers
//	                       to no 2-byte hop)
//	D    repeater 4911bb…  2 bytes; shares N1 with A (and the first two bytes)
//	B    repeater 4932…    1 byte; A's neighbour, nothing in common
//	C    companion 4977…   shares N1..N3 with A (a companion: not counted)
//	F    repeater 4999…    1 byte; no edges (no data)
func newEnv1787(t *testing.T, cfg *Config) *env1787 {
	t.Helper()
	db := setupTestDB(t)
	now := time.Now()
	nowStr := now.Format("2006-01-02 15:04:05")
	e := &env1787{
		a: pk1786("4911aa", "1"), room: pk1786("4955", "1"), d: pk1786("4911bb", "1"), b: pk1786("4932", "1"),
		comp: pk1786("4977", "1"), far: pk1786("4999", "1"),
		unk: pk1786("4966", "1"), e1: pk1786("4911cc", "1"),
		n1: pk1786("01", "n1"), n2: pk1786("02", "n2"), n3: pk1786("03", "n3"),
	}
	type row struct {
		pk, name, role string
		lat, lon       float64
	}
	rows := []row{
		{e.a, "Alpha", "repeater", 55.6761, 12.5683}, {e.room, "Room Romeo", "room", 55.6851, 12.5683},
		{e.d, "Delta", "repeater", 55.70, 12.60}, {e.b, "Bravo", "repeater", 55.60, 12.50},
		{e.comp, "Phone", "companion", 55.68, 12.57}, {e.far, "Foxtrot", "repeater", 52.52, 13.40},
		{e.unk, "Uniform", "repeater", 55.69, 12.58}, {e.e1, "Echo", "repeater", 55.71, 12.61},
		{e.n1, "🚫 Nbr one", "companion", 0, 0}, {e.n2, "Nbr two", "companion", 0, 0}, {e.n3, "Nbr three", "companion", 0, 0},
	}
	for _, r := range rows {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, ?, ?, ?, ?)`,
			r.pk, r.name, r.role, r.lat, r.lon, nowStr); err != nil {
			t.Fatal(err)
		}
	}
	g := NewNeighborGraph()
	edge := func(x, y string) {
		for c := 0; c < 12; c++ {
			g.upsertEdge(x, y, y[:2], "obs", nil, now)
		}
	}
	for _, n := range []string{e.n1, e.n2, e.n3} {
		edge(e.a, n)
		edge(e.room, n)
		edge(e.comp, n)
		edge(e.unk, n)
	}
	edge(e.e1, e.n1)
	edge(e.e1, e.n2)
	edge(e.d, e.n1)
	edge(e.a, e.b)
	if cfg == nil {
		cfg = &Config{Port: 3000}
	}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	store.config = cfg
	store.graph.Store(g)
	info := map[string]*hashSizeNodeInfo{}
	for pk, hs := range map[string]int{e.a: 2, e.d: 2, e.room: 1, e.e1: 1, e.b: 1, e.far: 1, e.comp: 1} {
		info[pk] = &hashSizeNodeInfo{HashSize: hs, AllSizes: map[int]bool{hs: true}}
	}
	store.hashSizeInfoMu.Lock()
	store.hashSizeInfoCache = info
	store.hashSizeInfoAt = time.Now().Add(time.Hour)
	store.hashSizeInfoMu.Unlock()
	srv.store = store
	_, idx := store.computeHashCollisions("", "")
	store.prefixPartners.Store(&idx)
	e.srv = srv
	e.router = mux.NewRouter()
	srv.RegisterRoutes(e.router)
	return e
}

func (e *env1787) partners(t *testing.T, pk string) ([]NodePrefixPartner, bool) {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/nodes/"+pk, nil)
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("GET %s: %d %s", pk[:8], w.Code, w.Body.String())
	}
	var out struct {
		Node map[string]json.RawMessage `json:"node"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	raw, ok := out.Node["prefix_partners"]
	if !ok {
		return nil, false
	}
	var pp []NodePrefixPartner
	if err := json.Unmarshal(raw, &pp); err != nil {
		t.Fatal(err)
	}
	return pp, true
}

func byBytes1787(pp []NodePrefixPartner, b int) *NodePrefixPartner {
	for i := range pp {
		if pp[i].Bytes == b {
			return &pp[i]
		}
	}
	return nil
}

func TestPrefixPartnersNodeDetail1787(t *testing.T) {
	e := newEnv1787(t, nil)
	pp, ok := e.partners(t, e.a)
	if !ok {
		t.Fatal("A: no prefix_partners")
	}
	one := byBytes1787(pp, 1)
	if one == nil {
		t.Fatalf("A: no 1-byte line in %+v", pp)
	}
	// Rule: the most first-hop neighbours in common, then the nearest. E
	// (2 in common) beats D (1) and B (a neighbour, 0 in common); the
	// companion, the room server (3) and the repeater of unknown size (3)
	// are not in the Collision Risk list, so not partners (#1807).
	if one.PublicKey != e.e1 || one.Name != "Echo" || one.Prefix != "49" {
		t.Errorf("A 1-byte: %+v, want E", one)
	}
	if one.CommonNeighbors == nil || *one.CommonNeighbors != 2 || one.AreNeighbors == nil || *one.AreNeighbors {
		t.Errorf("A 1-byte: common %s neighbours %v, want 2 and false", intStr1786(one.CommonNeighbors), one.AreNeighbors)
	}
	if one.DistKm == nil || *one.DistKm < 3 || *one.DistKm > 5 {
		t.Errorf("A 1-byte: dist %v, want ~4", one.DistKm)
	}
	if one.Others != 2 {
		t.Errorf("A 1-byte: others %d, want 2 (D and B)", one.Others)
	}
	// E is on 4911 too, but at 1 byte: the 2-byte list holds only D.
	two := byBytes1787(pp, 2)
	if two == nil || two.PublicKey != e.d || two.Prefix != "4911" || two.Others != 0 {
		t.Errorf("A 2-byte: %+v, want D on 4911 and no others", two)
	}
	// Both nodes of a pair show it, each naming the other.
	ep, _ := e.partners(t, e.e1)
	if e1 := byBytes1787(ep, 1); e1 == nil || e1.PublicKey != e.a {
		t.Errorf("E: %+v, want A", ep)
	}
	// The room server and the repeater of unknown size get no line and
	// are named on no line (#1807: the Collision Risk list's members).
	for _, k := range []string{e.room, e.unk} {
		if pp, ok := e.partners(t, k); ok {
			t.Errorf("%s: %+v, want no field", k[:4], pp)
		}
	}
	bp, _ := e.partners(t, e.b)
	if b1 := byBytes1787(bp, 1); b1 == nil || b1.PublicKey != e.a || b1.AreNeighbors == nil || !*b1.AreNeighbors {
		t.Errorf("B: %+v, want A as its neighbour", bp)
	}
	// Nothing at all for a node without such a partner, and nothing for a
	// companion.
	if pp, ok := e.partners(t, e.far); ok {
		t.Errorf("F: %+v, want no field", pp)
	}
	if pp, ok := e.partners(t, e.comp); ok {
		t.Errorf("companion: %+v, want no field", pp)
	}
}

func TestPrefixPartnersHidden1787(t *testing.T) {
	cfg := &Config{Port: 3000, HiddenNamePrefixes: []string{"🚫"}}
	e := newEnv1787(t, cfg)
	cfg.SetNodeBlacklist([]string{e.e1})
	pp, _ := e.partners(t, e.a)
	body, _ := json.Marshal(pp)
	if strings.Contains(string(body), e.e1) || strings.Contains(string(body), "Echo") {
		t.Fatal("the blacklisted repeater is named")
	}
	// Without E, and with N1 hidden (by name), D shares nothing with
	// A any more and is no partner; B, A's neighbour, is the only one.
	one := byBytes1787(pp, 1)
	if one == nil || one.PublicKey != e.b || one.Others != 0 {
		t.Errorf("A 1-byte: %+v, want B and no others", one)
	}
	if two := byBytes1787(pp, 2); two != nil {
		t.Errorf("A 2-byte: %+v, want none (D's only common neighbour is hidden)", two)
	}
}

func TestPrefixPartnersIndexIsTheRecomputerPass1787(t *testing.T) {
	e := newEnv1787(t, nil)
	e.srv.store.prefixPartners.Store(nil)
	if pp, ok := e.partners(t, e.a); ok {
		t.Errorf("no index yet: %+v, want no field (never computed per request)", pp)
	}
}

// PR #1800 review: with analytics.pauseWhenIdle on, a node page reading
// prefix_partners is a read of the hash-collisions recomputer's output, so
// an idle recomputer is woken and the index does not go stale for a node
// page nobody else refreshes. Companions never read it.
func TestPrefixPartnersCountAsRead1787(t *testing.T) {
	e := newEnv1787(t, nil)
	rc := newAnalyticsRecomputer("hash-collisions", time.Hour, func() interface{} { return nil })
	rc.pauseWhenIdle = true
	e.srv.store.analyticsRecomputerMu.Lock()
	e.srv.store.recompHashCollisions = rc
	e.srv.store.analyticsRecomputerMu.Unlock()

	e.partners(t, e.comp)
	if rc.readSinceCompute.Load() {
		t.Fatal("a companion's node page counted as a read")
	}
	e.partners(t, e.far) // a repeater without partners: the answer still comes from the index
	if !rc.readSinceCompute.Load() {
		t.Fatal("a repeater's node page did not count as a read of the hash-collisions recomputer")
	}
}
