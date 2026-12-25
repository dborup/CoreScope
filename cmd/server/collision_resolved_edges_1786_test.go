package main

import (
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// PR #1800 review: the in-memory fallback graph (BuildFromStore) gives an
// ambiguous hop to a candidate by context (the geographically nearest one,
// for example) and marks the edge Resolved. For two repeaters with the same
// prefix close together, that guess hands the hop to one of exactly the
// pair being compared, and so invents a neighbour they have "in common".
// Pairs must count only edges the graph did not have to guess.
//
//	A 49aa…, B 49bb… 0.6 km apart (the pair compared)
//	X 77cc… nearer to B; a far decoy 77dd…
//	Z, an observer near A
//	X's advert heard by Z through hop 49 (X↔49 and Z↔49, both ambiguous)
//	a flood heard by A whose last hop is 77 (A↔77, ambiguous)
type resolved1786 struct {
	a, b, x, decoy, z string
	nodes             []nodeInfo
	graph             *NeighborGraph
}

func newResolved1786(t *testing.T) *resolved1786 {
	t.Helper()
	r := &resolved1786{
		a: pk1786("49aa", "1"), b: pk1786("49bb", "1"),
		x: pk1786("77cc", "1"), decoy: pk1786("77dd", "1"), z: pk1786("5e", "0b5e")}
	r.nodes = []nodeInfo{
		{Role: "repeater", PublicKey: r.a, Name: "Alpha", Lat: 55.6761, Lon: 12.5683, HasGPS: true},
		{Role: "repeater", PublicKey: r.b, Name: "Bravo", Lat: 55.6815, Lon: 12.5683, HasGPS: true},
		{Role: "repeater", PublicKey: r.x, Name: "Xray", Lat: 55.6895, Lon: 12.5700, HasGPS: true},
		{Role: "repeater", PublicKey: r.decoy, Name: "Decoy", Lat: 57.0500, Lon: 9.9200, HasGPS: true},
		{Role: "companion", PublicKey: r.z, Name: "Zulu obs", Lat: 55.6720, Lon: 12.5650, HasGPS: true},
	}
	var txs []*StoreTx
	for i := 0; i < 12; i++ { // enough sightings for the neighbour graph's default thresholds
		txs = append(txs,
			ngMakeTx(1+2*i, PayloadADVERT, ngFromNodeJSON(r.x), []*StoreObs{ngMakeObs(r.z, `["49"]`, nowStr, nil)}),
			ngMakeTx(2+2*i, 5, `{}`, []*StoreObs{ngMakeObs(r.a, `["77"]`, nowStr, nil)}))
	}
	r.graph = BuildFromStore(ngTestStore(r.nodes, txs))
	return r
}

// newServer puts the same nodes in a DB-backed store with r.graph as its
// neighbour graph, runs the recompute pass and serves node detail.
func (r *resolved1786) newServer(t *testing.T) (*PacketStore, *mux.Router) {
	t.Helper()
	db := setupTestDB(t)
	nowDB := time.Now().Format("2006-01-02 15:04:05")
	info := map[string]*hashSizeNodeInfo{}
	for _, n := range r.nodes {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, ?, ?, ?, ?)`,
			n.PublicKey, n.Name, n.Role, n.Lat, n.Lon, nowDB); err != nil {
			t.Fatal(err)
		}
		info[n.PublicKey] = &hashSizeNodeInfo{HashSize: 1, AllSizes: map[int]bool{1: true}}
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
	store.graph.Store(r.graph)
	store.hashSizeInfoMu.Lock()
	store.hashSizeInfoCache = info
	store.hashSizeInfoAt = time.Now().Add(time.Hour)
	store.hashSizeInfoMu.Unlock()
	_, idx := store.computeHashCollisions("", "")
	store.prefixPartners.Store(&idx)
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return store, router
}

func TestCollisionPairsSkipResolvedEdges1786(t *testing.T) {
	r := newResolved1786(t)
	// The precondition: the fallback graph guessed the hops, and the guesses
	// make X a neighbour of both A and B.
	resolved := 0
	for _, e := range r.graph.AllEdges() {
		if e.Resolved && !e.Ambiguous {
			resolved++
		}
	}
	if resolved == 0 {
		t.Fatalf("precondition: BuildFromStore resolved no edge; edges: %s", edgesOf1786(r.graph))
	}
	store, router := r.newServer(t)

	c := entry1786(t, oneByte1786(t, store.hashCollisionsOnly("", "")), "49")
	for _, p := range c.Pairs {
		if p.CommonNeighbors != nil && *p.CommonNeighbors > 0 {
			t.Errorf("pair %s-%s: %d neighbours in common from guessed edges (%s)", p.A[:4], p.B[:4], *p.CommonNeighbors, edgesOf1786(r.graph))
		}
		if p.AreNeighbors != nil && *p.AreNeighbors {
			t.Errorf("pair %s-%s: neighbours of each other from guessed edges", p.A[:4], p.B[:4])
		}
	}
	if c.MaxCommonNeighbors != nil && *c.MaxCommonNeighbors > 0 {
		t.Errorf("49: max_common_neighbors %d from guessed edges", *c.MaxCommonNeighbors)
	}

	// Nor on the node page.
	e := &env1787{router: router}
	for _, pk := range []string{r.a, r.b} {
		if pp, ok := e.partners(t, pk); ok {
			t.Errorf("node %s: prefix_partners %+v from guessed edges", pk[:4], pp)
		}
	}
}

func edgesOf1786(g *NeighborGraph) string {
	var out []string
	for _, e := range g.AllEdges() {
		s := e.NodeA[:4] + "-"
		if e.NodeB != "" {
			s += e.NodeB[:4]
		} else {
			s += "?" + e.Prefix
		}
		if e.Ambiguous {
			s += "(ambiguous)"
		}
		if e.Resolved {
			s += "(resolved)"
		}
		out = append(out, s)
	}
	return strings.Join(out, " ")
}
