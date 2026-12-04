package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1111 M1 through the real store: every ingest path feeds the detector,
// the route serves it from memory, the regular distance stats keep their
// 300 km cut.

var propObsKey = strings.ToUpper(propKey("0a0b")) // observer id as uploaded

// propSeedDB writes the nodes and the observer of the store tests:
// a1b2 (55.0) and c3d4 (57.0) are 222 km apart, f0f0 (58.0) is 334 km
// from a1b2 and 100 km from the observer's node 0a0b (57.1), which is 11 km
// from c3d4; e5f6 (55.3) is a1b2's short neighbour.
func propSeedDB(t *testing.T) *DB {
	t.Helper()
	db := setupTestDB(t)
	for _, n := range []nodeInfo{
		propNode("a1b2", "repeater", 55.0), propNode("c3d4", "repeater", 57.0),
		propNode("f0f0", "repeater", 58.0), propNode("e5f6", "repeater", 55.3),
		propNode("0a0b", "repeater", 57.1),
	} {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, ?, ?, ?, ?)`,
			n.PublicKey, n.Name, n.Role, n.Lat, n.Lon, time.Now().UTC().Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.conn.Exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (1, ?, 'Obs', 'TST')`, propObsKey); err != nil {
		t.Fatal(err)
	}
	return db
}

func propInsertTx(t *testing.T, db *DB, id int, route int, at time.Time) {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (?, '1100', ?, ?, ?, 5, '{}')`,
		id, "hash"+strings.Repeat("0", 3)+string(rune('a'+id)), at.UTC().Format("2006-01-02T15:04:05.000Z"), route); err != nil {
		t.Fatal(err)
	}
}

func propInsertObs(t *testing.T, db *DB, id, txID int, path string, snr float64, at time.Time) {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, path_json, snr, timestamp) VALUES (?, ?, 1, ?, ?, ?)`,
		id, txID, path, snr, at.Unix()); err != nil {
		t.Fatal(err)
	}
}

// propSeedTraffic: tx 1 a1b2 -> c3d4 -> observer (two observations), tx 2
// a1b2 -> f0f0 (334 km), tx 3 direct over the same long pair (ignored).
func propSeedTraffic(t *testing.T, db *DB, at time.Time) {
	propInsertTx(t, db, 1, RouteFlood, at)
	propInsertObs(t, db, 1, 1, `["A1B2","C3D4"]`, -6, at)
	propInsertObs(t, db, 2, 1, `["E5F6","A1B2","C3D4"]`, -4, at)
	propInsertTx(t, db, 2, RouteFlood, at)
	propInsertObs(t, db, 3, 2, `["E5F6","A1B2","F0F0"]`, 1, at)
	propInsertTx(t, db, 3, RouteDirect, at)
	propInsertObs(t, db, 4, 3, `["A1B2","C3D4"]`, 1, at)
}

type propEdgeSummary struct {
	packets int
	snrN    int
}

func propSummary(t *testing.T, s *PacketStore, now time.Time) map[string]propEdgeSummary {
	t.Helper()
	s.propClock = func() time.Time { return now }
	resp := s.GetPropagation(24)
	out := map[string]propEdgeSummary{}
	for _, e := range append(resp.TopEdges, resp.PersistentEdges...) {
		out[e.From.PublicKey[:4]+"-"+e.To.PublicKey[:4]] = propEdgeSummary{e.Packets, e.SnrSamples}
	}
	return out
}

// Every load path (Load, LoadChunked, a background loadChunk) and both live
// paths (IngestNewFromDB, IngestNewObservations) classify into the index.
func TestPropagation_EveryIngestPathFeedsTheIndex_1111(t *testing.T) {
	now := time.Now().UTC()
	at := now.Add(-time.Hour)
	db := propSeedDB(t)
	propSeedTraffic(t, db, at)
	want := map[string]propEdgeSummary{
		"a1b2-c3d4": {1, 0},
		"a1b2-f0f0": {1, 0},
	}
	load := NewPacketStore(db, nil)
	if err := load.Load(); err != nil {
		t.Fatal(err)
	}
	chunked := NewPacketStore(db, nil)
	if err := chunked.LoadChunked(1); err != nil {
		t.Fatal(err)
	}
	window := NewPacketStore(db, nil)
	window.getCachedNodesAndPM()
	if err := window.loadChunk(now.Add(-48*time.Hour), now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	for name, s := range map[string]*PacketStore{"Load": load, "LoadChunked": chunked, "loadChunk": window} {
		if got := propSummary(t, s, now); len(got) != len(want) || got["a1b2-c3d4"] != want["a1b2-c3d4"] || got["a1b2-f0f0"] != want["a1b2-f0f0"] {
			t.Errorf("%s: %+v, want %+v", name, got, want)
		}
	}

	// Live: a new transmission, then more observations of it and of tx 1.
	propInsertTx(t, db, 4, RouteFlood, at)
	propInsertObs(t, db, 5, 4, `["A1B2","C3D4"]`, -2, at)
	load.IngestNewFromDB(3, 100)
	if got := propSummary(t, load, now)["a1b2-c3d4"]; got.packets != 2 {
		t.Fatalf("IngestNewFromDB: %+v", got)
	}
	propInsertObs(t, db, 6, 4, `["E5F6","A1B2","C3D4"]`, 0, at) // same edge, same tx
	propInsertObs(t, db, 7, 1, `["A1B2","F0F0"]`, 0, at)        // tx 1 gains a second long edge
	propInsertObs(t, db, 8, 2, `["F0F0"]`, 3, at)               // not a long edge
	load.IngestNewObservations(5, 100)
	got := propSummary(t, load, now)
	if got["a1b2-c3d4"].packets != 2 || got["a1b2-f0f0"].packets != 2 {
		t.Fatalf("IngestNewObservations: %+v", got)
	}
	load.propClock = func() time.Time { return now }
	if b := load.GetPropagation(24).Buckets; b[len(b)-2].UniquePackets != 3 {
		t.Fatalf("uniquePackets %d, want 3 (tx 1, 2, 4)", b[len(b)-2].UniquePackets)
	}
}

// GET /api/analytics/propagation through the router; served from memory:
// with the database closed it still answers.
func TestPropagation_RouteServesFromMemory_1111(t *testing.T) {
	now := time.Now().UTC()
	db := propSeedDB(t)
	propSeedTraffic(t, db, now.Add(-time.Hour))
	srv := NewServer(db, &Config{Port: 3000}, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	store.WaitIndexesReady(5 * time.Second)
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	db.conn.Close() // any query on the request path would now fail
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/analytics/propagation?hours=6", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var resp PropagationResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Hours != 6 || len(resp.Buckets) != 6 || len(resp.TopEdges) != 2 || resp.Rules.LongHopKm != 150 || resp.Rules.MaxKm != 700 {
		t.Fatalf("response: %+v", resp)
	}
	var raw map[string]json.RawMessage
	_ = json.Unmarshal(rec.Body.Bytes(), &raw)
	var edges []map[string]json.RawMessage
	_ = json.Unmarshal(raw["topEdges"], &edges)
	for _, e := range edges {
		if _, ok := e["medianSnr"]; !ok {
			t.Fatalf("medianSnr must be present (null when empty): %s", rec.Body.String())
		}
	}
}

// The regular distance stats keep their > 300 km exclusion: the analytics
// are byte-identical with and without the detector, and the 334 km hop the
// detector lists is absent from them.
func TestPropagation_DistanceStatsUnchanged_1111(t *testing.T) {
	now := time.Now().UTC()
	db := propSeedDB(t)
	propSeedTraffic(t, db, now.Add(-time.Hour))
	distance := func(withDetector bool) ([]byte, *PacketStore) {
		s := NewPacketStore(db, nil)
		if !withDetector {
			s.prop = nil
		}
		if err := s.Load(); err != nil {
			t.Fatal(err)
		}
		meta := s.snapshotPathNodes()
		s.mu.Lock()
		s.buildDistanceIndex(meta)
		s.mu.Unlock()
		res := s.computeAnalyticsDistance("", "")
		b, err := json.Marshal(res)
		if err != nil {
			t.Fatal(err)
		}
		return b, s
	}
	with, s := distance(true)
	without, _ := distance(false)
	if string(with) != string(without) {
		t.Fatalf("distance analytics changed by the detector:\n%s\n%s", with, without)
	}
	var d DistanceAnalyticsResponse
	if err := json.Unmarshal(with, &d); err != nil {
		t.Fatal(err)
	}
	if len(d.TopHops) == 0 {
		t.Fatalf("no distance hops at all: %s", with)
	}
	for _, h := range d.TopHops {
		if h.Dist > 300 {
			t.Fatalf("distance stats now include a %v km hop", h.Dist)
		}
	}
	if d.Summary.MaxDist > 300 {
		t.Fatalf("distance summary max %v", d.Summary.MaxDist)
	}
	s.propClock = func() time.Time { return now }
	resp := s.GetPropagation(24)
	if propEdgeOf(resp, resp.TopEdges, "a1b2", "f0f0") == nil {
		t.Fatalf("detector lost the 334 km hop: %+v", resp.TopEdges)
	}
}

// The request path's allocations depend on the edges listed, not on the
// traffic ingested: 100 or 10,000 transmissions over the same 10 edges
// cost the same.
func TestPropagation_RequestAllocsIndependentOfTraffic_1111(t *testing.T) {
	nodes := make([]nodeInfo, 0, 20)
	for i := 0; i < 10; i++ {
		nodes = append(nodes, propNode(propHex4(0xa000+i), "repeater", 50.0+float64(i)*0.01), propNode(propHex4(0xb000+i), "repeater", 52.5))
	}
	allocs := func(txs int) float64 {
		s, r := propTestStore(nodes, nil)
		for i := 0; i < txs; i++ {
			e := i % 10
			at := propTestNow.Add(-time.Duration(i%100) * time.Minute)
			s.prop.addTx(r, propTx(i+1, RouteFlood, at, propObs("x", `["`+strings.ToUpper(propHex4(0xa000+e))+`","`+strings.ToUpper(propHex4(0xb000+e))+`"]`)))
		}
		return testing.AllocsPerRun(20, func() { _ = s.GetPropagation(24) })
	}
	small, large := allocs(100), allocs(10000)
	if small != large {
		t.Fatalf("request allocs grow with traffic: %v (100 tx) vs %v (10,000 tx)", small, large)
	}
	if large > 200 {
		t.Fatalf("request allocs %v for 10 edges and 24 buckets", large)
	}
}

func propHex4(v int) string {
	const hex = "0123456789abcdef"
	return string([]byte{hex[v>>12&15], hex[v>>8&15], hex[v>>4&15], hex[v&15]})
}
