package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1547: an answer that lists one packet's observations lists them first
// heard first (heardFirst, the tie-break of #1520), however the store holds
// them: live ingest appends as they arrive, a load reads newest first, and
// the database is asked for them in that order. So the same packet shows the
// same first observation, and the same list, before and after a restart.

func router1547(db *DB, store *PacketStore) *mux.Router {
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	if store != nil {
		store.config = cfg
		srv.store = store
	}
	r := mux.NewRouter()
	srv.RegisterRoutes(r)
	return r
}

func get1547(t *testing.T, r *mux.Router, method, url, body string) []byte {
	t.Helper()
	req := httptest.NewRequest(method, url, bytes.NewBufferString(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("%s %s: %d %s", method, url, w.Code, w.Body.String())
	}
	return w.Body.Bytes()
}

type obsIDs1547 []struct {
	ID int `json:"id"`
}

func (o obsIDs1547) ids() []int {
	out := make([]int, len(o))
	for i, x := range o {
		out[i] = x.ID
	}
	return out
}

// orders1547 reads the observation ids of every txs1520 packet from each
// answer that lists them, keyed "answer hash".
func orders1547(t *testing.T, r *mux.Router) map[string][]int {
	t.Helper()
	out := map[string][]int{}
	hashes := make([]string, 0, len(txs1520))
	for _, tx := range txs1520 {
		hashes = append(hashes, tx.hash)
		if !hashPattern.MatchString(tx.hash) {
			continue // not a hash to the detail route (1520000000000g01)
		}
		var d struct {
			Packet struct {
				Observations obsIDs1547 `json:"observations"`
			} `json:"packet"`
			Observations obsIDs1547 `json:"observations"`
		}
		if err := json.Unmarshal(get1547(t, r, "GET", "/api/packets/"+tx.hash, ""), &d); err != nil {
			t.Fatal(err)
		}
		out["detail "+tx.hash] = d.Observations.ids()
		if d.Packet.Observations != nil {
			out["detail packet.observations "+tx.hash] = d.Packet.Observations.ids()
		}
	}
	body, _ := json.Marshal(map[string][]string{"hashes": hashes})
	var batch struct {
		Results map[string]obsIDs1547 `json:"results"`
	}
	if err := json.Unmarshal(get1547(t, r, "POST", "/api/packets/observations", string(body)), &batch); err != nil {
		t.Fatal(err)
	}
	for h, o := range batch.Results {
		out["batch "+h] = o.ids()
	}
	var list struct {
		Packets []struct {
			Hash         string     `json:"hash"`
			Observations obsIDs1547 `json:"observations"`
		} `json:"packets"`
	}
	if err := json.Unmarshal(get1547(t, r, "GET", "/api/packets?expand=observations&limit=100", ""), &list); err != nil {
		t.Fatal(err)
	}
	for _, p := range list.Packets {
		out["expand "+p.Hash] = p.Observations.ids()
	}
	return out
}

// check1547 wants every packet in every answer, with all its observations,
// lowest id (first heard) first.
func check1547(t *testing.T, label string, got map[string][]int) {
	t.Helper()
	for _, answer := range []string{"detail", "batch", "expand"} {
		for _, tx := range txs1520 {
			if answer == "detail" && !hashPattern.MatchString(tx.hash) {
				continue
			}
			ids, ok := got[answer+" "+tx.hash]
			if !ok || len(ids) != len(tx.obs) {
				t.Errorf("%s %s %s: observations %v, want %d", label, answer, tx.hash, ids, len(tx.obs))
				continue
			}
			if !slices.IsSorted(ids) {
				t.Errorf("%s %s %s: observations %v, want first heard first", label, answer, tx.hash, ids)
			}
		}
	}
	for k, ids := range got {
		if !slices.IsSorted(ids) {
			t.Errorf("%s %s: observations %v, want first heard first", label, k, ids)
		}
	}
}

// TestObservationOrderSurvivesRestart1547 ingests live, then serves the same
// database from a fresh store through every load path: each answer lists the
// observations in one order, first heard first.
func TestObservationOrderSurvivesRestart1547(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	t0 := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)

	live := NewPacketStore(db, nil)
	if err := live.Load(); err != nil {
		t.Fatal(err)
	}
	seed1520(t, db, t0, false)
	live.IngestNewFromDB(0, 100)
	obsMax := db.GetMaxObservationID()
	seed1520(t, db, t0, true)
	live.IngestNewObservations(obsMax, 100)

	liveOrders := orders1547(t, router1547(db, live))
	check1547(t, "live", liveOrders)

	loads := []struct {
		name string
		run  func(s *PacketStore) error
	}{
		{"RunStartupLoad", func(s *PacketStore) error { return s.RunStartupLoad(0) }},
		{"LoadChunked/1", func(s *PacketStore) error { return s.LoadChunked(1) }},
		{"loadChunk (background)", func(s *PacketStore) error { return s.loadChunk(t0.Add(-time.Minute), t0.Add(time.Minute)) }},
		{"Load", func(s *PacketStore) error { return s.Load() }},
		{"IngestNewFromDB", func(s *PacketStore) error { s.IngestNewFromDB(0, 100); return nil }},
	}
	for _, l := range loads {
		s := NewPacketStore(db, nil)
		if err := l.run(s); err != nil {
			t.Fatalf("%s: %v", l.name, err)
		}
		got := orders1547(t, router1547(db, s))
		check1547(t, l.name, got)
		for k, ids := range liveOrders {
			if !slices.Equal(got[k], ids) {
				t.Errorf("%s %s: observations %v, live %v", l.name, k, got[k], ids)
			}
		}
	}
}

// TestObservationOrderFromDatabase1547: a packet the store does not hold is
// read from the database, and the answer still lists it first heard first
// (the observer clocks of txs1520 disagree with arrival).
func TestObservationOrderFromDatabase1547(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	t0 := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	seed1520(t, db, t0, false)
	seed1520(t, db, t0, true)

	// A store that loaded before the rows were written: the detail falls
	// back to the database.
	empty := NewPacketStore(db, nil)
	r := router1547(db, empty)
	for _, tx := range txs1520 {
		if !hashPattern.MatchString(tx.hash) {
			continue
		}
		var d struct {
			Observations obsIDs1547 `json:"observations"`
		}
		if err := json.Unmarshal(get1547(t, r, "GET", "/api/packets/"+tx.hash, ""), &d); err != nil {
			t.Fatal(err)
		}
		if ids := d.Observations.ids(); len(ids) != len(tx.obs) || !slices.IsSorted(ids) {
			t.Errorf("detail from DB %s: observations %v, want %d first heard first", tx.hash, ids, len(tx.obs))
		}
	}

	// No store: the list with expand=observations reads the database.
	var list struct {
		Packets []struct {
			Hash         string     `json:"hash"`
			Observations obsIDs1547 `json:"observations"`
		} `json:"packets"`
	}
	if err := json.Unmarshal(get1547(t, router1547(db, nil), "GET", "/api/packets?expand=observations&limit=100", ""), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Packets) != len(txs1520) {
		t.Fatalf("expand from DB: %d packets, want %d", len(list.Packets), len(txs1520))
	}
	for _, p := range list.Packets {
		if ids := p.Observations.ids(); !slices.IsSorted(ids) {
			t.Errorf("expand from DB %s: observations %v, want first heard first", p.Hash, ids)
		}
	}
}

// TestWardrivingMessageObservationOrder1547: the observers listed under a
// wardriving message are its observations first heard first, not by the
// observer's clock.
func TestWardrivingMessageObservationOrder1547(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, channel_hash, decoded_json)
		VALUES ('aa', '1547000000000w01', ?, 1, 5, '#wardriving', '{"sender":"Alice","text":"Alice: hi"}')`, now.Format(time.RFC3339))
	if err != nil {
		t.Fatal(err)
	}
	txID, _ := res.LastInsertId()
	// Heard by C, then B, then A; the observer clocks say the opposite.
	for i, name := range []string{"C", "B", "A"} {
		r, err := db.conn.Exec(`INSERT INTO observers (id, name) VALUES (?, ?)`, "w"+name, "Observer "+name)
		if err != nil {
			t.Fatal(err)
		}
		idx, _ := r.LastInsertId()
		if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, 5, -90, '["AA"]', ?)`,
			txID, idx, now.Unix()-int64(i*10)); err != nil {
			t.Fatal(err)
		}
	}
	got, err := db.GetWardrivingSenderMessages("Alice", "#wardriving", "2000-01-01T00:00:00Z", "2100-01-01T00:00:00Z")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Messages) != 1 {
		t.Fatalf("messages %+v, want 1", got.Messages)
	}
	var names []string
	for _, o := range got.Messages[0].Observations {
		names = append(names, o.ObserverName)
	}
	if want := []string{"Observer C", "Observer B", "Observer A"}; !slices.Equal(names, want) {
		t.Errorf("observers %v, want %v (first heard first)", names, want)
	}
}

// TestHeardFirstIsTheHeaderTieBreak1547: one rule orders the list and
// breaks a header tie, so the header of equally long paths is the first
// observation listed.
func TestHeardFirstIsTheHeaderTieBreak1547(t *testing.T) {
	for _, c := range [][2]int{{1, 2}, {2, 1}, {7, 7}, {100, 3}} {
		a, b := &StoreObs{ID: c[0]}, &StoreObs{ID: c[1]}
		if got, want := outranksHeader(a, 2, b, 2), heardFirst(c[0], c[1]); got != want {
			t.Errorf("ids %v: outranksHeader %v, heardFirst %v", c, got, want)
		}
	}
	if !heardFirst(1, 2) || heardFirst(2, 1) || heardFirst(3, 3) {
		t.Error("heardFirst: the lower observation id is heard first")
	}
}

func storeObs1547(ids []int) []*StoreObs {
	out := make([]*StoreObs, len(ids))
	for i, id := range ids {
		out[i] = &StoreObs{ID: id}
	}
	return out
}

func storeObsIDs1547(obs []*StoreObs) []int {
	out := make([]int, len(obs))
	for i, o := range obs {
		out[i] = o.ID
	}
	return out
}

// TestHeardOrder1547 orders the shapes the store holds: arrival order,
// newest first, and shuffled. The argument is the store's own slice, which
// other readers share, so it must stay as it was.
func TestHeardOrder1547(t *testing.T) {
	if got := heardOrder(nil); len(got) != 0 {
		t.Errorf("nil: %v", got)
	}
	rng := rand.New(rand.NewSource(1547))
	for _, n := range []int{1, 2, 3, 20, 100} {
		asc := make([]int, n)
		for i := range asc {
			asc[i] = 1000 + 3*i
		}
		desc := slices.Clone(asc)
		slices.Reverse(desc)
		shuffled := slices.Clone(asc)
		rng.Shuffle(n, func(i, j int) { shuffled[i], shuffled[j] = shuffled[j], shuffled[i] })
		for name, in := range map[string][]int{"arrival": asc, "newest first": desc, "shuffled": shuffled} {
			obs := storeObs1547(in)
			if got := storeObsIDs1547(heardOrder(obs)); !slices.Equal(got, asc) {
				t.Errorf("n=%d %s: %v, want %v", n, name, got, asc)
			}
			if got := storeObsIDs1547(obs); !slices.Equal(got, in) {
				t.Errorf("n=%d %s: the store's slice changed to %v, was %v", n, name, got, in)
			}
		}
	}
}

// TestResolvedPathFollowsItsObservation1547: the resolved path is filled in
// after the store lock is released, one job per observation. Each job must
// carry the id of the observation map it writes to, also when the store
// holds them newest first.
func TestResolvedPathFollowsItsObservation1547(t *testing.T) {
	tx := &StoreTx{ID: 1, Hash: "1547000000000b01", Observations: storeObs1547([]int{9, 5, 2})}
	var jobs []resolvedPathJob
	m := (&PacketStore{}).txToMapDeferredRP(tx, &jobs, true)
	var perObs []resolvedPathJob
	for _, j := range jobs {
		if !j.forTx {
			perObs = append(perObs, j)
		}
	}
	for _, j := range perObs {
		mark := fmt.Sprint(j.obsID)
		j.set([]*string{&mark})
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Observations []struct {
			ID           int      `json:"id"`
			ResolvedPath []string `json:"resolved_path"`
		} `json:"observations"`
	}
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if len(perObs) != 3 || len(got.Observations) != 3 {
		t.Fatalf("%d jobs, %d observations, want 3 and 3", len(perObs), len(got.Observations))
	}
	for i, want := range []int{2, 5, 9} {
		o := got.Observations[i]
		if o.ID != want || len(o.ResolvedPath) != 1 || o.ResolvedPath[0] != fmt.Sprint(want) {
			t.Errorf("observation %d: id %d with resolved path %v, want %d", i, o.ID, o.ResolvedPath, want)
		}
	}
}

// TestTraceOrder1547: the Trace tool lists the observations first heard
// first too, not by the observers' clocks.
func TestTraceOrder1547(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	now := time.Now().UTC()
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES ('aa', '1547000000000a01', ?, 1, 5, '{}')`, now.Format(time.RFC3339))
	if err != nil {
		t.Fatal(err)
	}
	txID, _ := res.LastInsertId()
	want := []string{"tC", "tB", "tA"} // the clocks say A, B, C
	for i, id := range want {
		r, err := db.conn.Exec(`INSERT INTO observers (id, name) VALUES (?, ?)`, id, "Observer "+id)
		if err != nil {
			t.Fatal(err)
		}
		idx, _ := r.LastInsertId()
		if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp) VALUES (?, ?, '[]', ?)`,
			txID, idx, now.Unix()-int64(i*10)); err != nil {
			t.Fatal(err)
		}
	}
	var got struct {
		Traces []struct {
			Observer string `json:"observer"`
		} `json:"traces"`
	}
	if err := json.Unmarshal(get1547(t, router1547(db, nil), "GET", "/api/traces/1547000000000a01", ""), &got); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, tr := range got.Traces {
		ids = append(ids, tr.Observer)
	}
	if !slices.Equal(ids, want) {
		t.Errorf("observers %v, want %v (first heard first)", ids, want)
	}
}

// BenchmarkHeardOrder1547 is the cost the answers pay: one packet with 100
// observations, and a page of 50 expanded packets with 20 each, in the order
// the store holds them after a restart (newest first) and while it runs
// (arrival order).
func BenchmarkHeardOrder1547(b *testing.B) {
	for _, c := range []struct {
		packets, per int
	}{{1, 100}, {50, 20}} {
		for _, newestFirst := range []bool{true, false} {
			order := "arrival"
			if newestFirst {
				order = "newest-first"
			}
			src := make([][]*StoreObs, c.packets)
			for p := range src {
				ids := make([]int, c.per)
				for i := range ids {
					ids[i] = p*c.per + i + 1
				}
				if newestFirst {
					slices.Reverse(ids)
				}
				src[p] = storeObs1547(ids)
			}
			b.Run(fmt.Sprintf("%dx%d/%s", c.packets, c.per, order), func(b *testing.B) {
				b.ReportAllocs()
				for i := 0; i < b.N; i++ {
					for _, obs := range src {
						heardOrder(obs)
					}
				}
			})
		}
	}
}
