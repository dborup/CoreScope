package main

import (
	"fmt"
	"testing"
	"time"
)

// #1520: among observations with equally long paths the first heard gives a
// transmission its header (observer, path, SNR, RSSI): the earliest
// timestamp, then the lowest observation id. Live ingest appends in arrival
// order and the loads read newest first, so the header must not depend on
// the order of tx.Observations.

type obs1520 struct {
	observer int // observers.rowid: 1=A, 2=B, 3=C
	path     string
	dt       int64 // seconds after t0
	snr      float64
	late     bool // inserted after the transmission was first ingested
	noRP     bool // no stored resolved_path
}

type tx1520 struct {
	hash   string
	obs    []obs1520
	want   int // index into obs of the header observation
	wantRP int // index into obs of the resolved_path served for the tx
}

var txs1520 = []tx1520{
	// Equal paths, the newer one arrives later: the first heard keeps it.
	{"1520000000000a01", []obs1520{
		{1, `["AA","BB"]`, 0, 1, false, false},
		{2, `["CC","DD"]`, 10, 2, true, false},
		{3, `["EE"]`, 20, 3, true, false},
	}, 0, 0},
	// Equal paths in the same second: the lower observation id.
	{"1520000000000b01", []obs1520{
		{1, `["AA","BB"]`, 0, 4, false, false},
		{2, `["CC","DD"]`, 0, 5, true, false},
	}, 0, 0},
	// The earlier timestamp arrives later: the earliest heard takes it.
	{"1520000000000c01", []obs1520{
		{2, `["CC","DD"]`, 10, 6, false, false},
		{1, `["AA","BB"]`, 0, 7, true, false},
	}, 1, 1},
	// Both arrive in one poll (IngestNewFromDB reads them newest first).
	{"1520000000000d01", []obs1520{
		{1, `["AA","BB"]`, 0, 8, false, false},
		{2, `["CC","DD"]`, 3, 9, false, false},
	}, 0, 0},
	// A longer path still wins, whenever it is heard.
	{"1520000000000e01", []obs1520{
		{1, `["AA"]`, 0, 10, false, false},
		{2, `["CC","DD"]`, 5, 11, true, false},
	}, 1, 1},
	// Three tied paths heard out of order, ids 1..3 by arrival.
	{"1520000000000f01", []obs1520{
		{3, `["EE","FF"]`, 7, 12, false, false},
		{2, `["CC","DD"]`, 2, 13, true, false},
		{1, `["AA","BB"]`, 9, 14, true, false},
	}, 1, 1},
	// The header observation has no stored resolved_path: the best of the
	// others that have one, by the same rule.
	{"1520000000000g01", []obs1520{
		{1, `["AA","BB"]`, 0, 15, false, true},
		{2, `["CC","DD"]`, 5, 16, true, false},
		{3, `["EE","FF"]`, 2, 17, true, false},
	}, 0, 2},
}

// rp1520 is the first hop of the resolved_path stored for the observation
// with this SNR.
func rp1520(snr float64) string { return fmt.Sprintf("%064x", int(snr)) }

// short1520 keeps the end of an rp1520 key, where it differs.
func short1520(rp string) string {
	if len(rp) > 4 {
		return "…" + rp[len(rp)-4:]
	}
	return rp
}

type header1520 struct {
	observerID, observerName, path string
	snr                            string
	obsID                          int
	rp                             string // first hop of the tx's resolved_path
}

func (h header1520) String() string {
	return fmt.Sprintf("%s/%s %s snr=%s obs=%d rp=%s", h.observerID, h.observerName, h.path, h.snr, h.obsID, short1520(h.rp))
}

// seed1520 writes the observers, the transmissions and their first
// observations (late=false), or the observations heard later (late=true).
func seed1520(t *testing.T, db *DB, t0 time.Time, late bool) {
	t.Helper()
	if !late {
		for _, o := range []string{"A", "B", "C"} {
			if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, ?, 'AAR')`, "obs"+o, "Observer "+o); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, tx := range txs1520 {
		if !late {
			if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
				VALUES ('1500', ?, ?, 1, 5, '{}')`, tx.hash, t0.Format(time.RFC3339)); err != nil {
				t.Fatal(err)
			}
		}
		for _, o := range tx.obs {
			if o.late != late {
				continue
			}
			var rp interface{}
			if !o.noRP {
				rp = fmt.Sprintf(`["%s","%s"]`, rp1520(o.snr), rp1520(o.snr+100))
			}
			if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, resolved_path, timestamp)
				SELECT id, ?, ?, -90, ?, ?, ? FROM transmissions WHERE hash = ?`,
				o.observer, o.snr, o.path, rp, t0.Unix()+o.dt, tx.hash); err != nil {
				t.Fatal(err)
			}
		}
	}
}

// want1520 reads the expected header of each transmission from the database.
func want1520(t *testing.T, db *DB) map[string]header1520 {
	t.Helper()
	out := map[string]header1520{}
	for _, tx := range txs1520 {
		o := tx.obs[tx.want]
		var id int
		if err := db.conn.QueryRow(`SELECT o.id FROM observations o JOIN transmissions t ON t.id = o.transmission_id
			WHERE t.hash = ? AND o.snr = ?`, tx.hash, o.snr).Scan(&id); err != nil {
			t.Fatal(err)
		}
		name := string(rune('A' + o.observer - 1))
		out[tx.hash] = header1520{"obs" + name, "Observer " + name, o.path, sigStr1371(o.snr), id, rp1520(tx.obs[tx.wantRP].snr)}
	}
	return out
}

// headers1520 reads each transmission's header and the resolved_path a
// grouped row serves for it (txToMapDeferredRP). The two other
// resolved_path lookups, fetchResolvedPathForTxBest (hop analytics) and
// loadCanonicalResolvedPathsAt (/api/nodes/{pk}/paths), must agree.
func headers1520(t *testing.T, s *PacketStore) map[string]header1520 {
	t.Helper()
	out := map[string]header1520{}
	var jobs []resolvedPathJob
	rows := map[string]map[string]interface{}{}
	snapshots := map[int][]*StoreObs{}
	byID := map[string]int{}
	s.mu.RLock()
	for _, tx := range txs1520 {
		st := s.byHash[tx.hash]
		if st == nil || len(st.Observations) != len(tx.obs) {
			s.mu.RUnlock()
			t.Fatalf("%s not loaded with %d observations", tx.hash, len(tx.obs))
		}
		out[tx.hash] = header1520{st.ObserverID, st.ObserverName, st.PathJSON, sigStr1371(st.SNR), headerObservationID(st), ""}
		rows[tx.hash] = s.txToMapDeferredRP(st, &jobs)
		snapshots[st.ID] = append([]*StoreObs(nil), st.Observations...)
		byID[tx.hash] = st.ID
	}
	s.mu.RUnlock()
	s.applyResolvedPathJobs(jobs)
	canonical := s.loadCanonicalResolvedPathsAt(snapshots, s.lruNow())
	first := func(rp []*string) string {
		if len(rp) == 0 || rp[0] == nil {
			return "<none>"
		}
		return *rp[0]
	}
	for _, tx := range txs1520 {
		rp, _ := rows[tx.hash]["resolved_path"].([]*string)
		h := out[tx.hash]
		h.rp = first(rp)
		out[tx.hash] = h
		id := byID[tx.hash]
		if got := first(s.fetchResolvedPathForTxBestAt(id, snapshots[id], s.lruNow())); got != h.rp {
			t.Errorf("%s: fetchResolvedPathForTxBestAt %s, row %s", tx.hash, short1520(got), short1520(h.rp))
		}
		if got := first(canonical[id]); got != h.rp {
			t.Errorf("%s: loadCanonicalResolvedPathsAt %s, row %s", tx.hash, short1520(got), short1520(h.rp))
		}
	}
	return out
}

func compare1520(t *testing.T, label string, got, want map[string]header1520) {
	t.Helper()
	for _, tx := range txs1520 {
		if got[tx.hash] != want[tx.hash] {
			t.Errorf("%s %s: header %v, want %v", label, tx.hash, got[tx.hash], want[tx.hash])
		}
	}
}

// TestObservationTiesSurviveRestart1520 ingests live, then starts fresh
// stores on the same database through every load path and compares headers.
func TestObservationTiesSurviveRestart1520(t *testing.T) {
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

	want := want1520(t, db)
	liveHeaders := headers1520(t, live)
	compare1520(t, "live", liveHeaders, want)

	loads := []struct {
		name string
		run  func(s *PacketStore) error
	}{
		{"RunStartupLoad", func(s *PacketStore) error { return s.RunStartupLoad(0) }},
		{"LoadChunked/1", func(s *PacketStore) error { return s.LoadChunked(1) }},
		{"loadChunk (background)", func(s *PacketStore) error { return s.loadChunk(t0.Add(-time.Minute), t0.Add(time.Minute)) }},
		{"loadChunkWhere (re-heard)", func(s *PacketStore) error {
			return s.loadChunkWhere("t.hash LIKE ?", []interface{}{"1520%"}, "(re-heard)")
		}},
		{"Load", func(s *PacketStore) error { return s.Load() }},
		{"IngestNewFromDB", func(s *PacketStore) error { s.IngestNewFromDB(0, 100); return nil }},
	}
	for _, l := range loads {
		s := NewPacketStore(db, nil)
		if err := l.run(s); err != nil {
			t.Fatalf("%s: %v", l.name, err)
		}
		compare1520(t, l.name+" vs live", headers1520(t, s), liveHeaders)
	}
}

// TestPickBestObservationOrderIndependent1520 gives pickBestObservation
// every order of the same observations and expects one header.
func TestPickBestObservationOrderIndependent1520(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	cases := []struct {
		name string
		obs  []*StoreObs
		want int // ID
	}{
		{"earliest timestamp", []*StoreObs{
			{ID: 30, ObserverID: "a", PathJSON: `["AA","BB"]`, Timestamp: "2026-12-01T10:00:05.000Z", SNR: f(1)},
			{ID: 10, ObserverID: "b", PathJSON: `["CC","DD"]`, Timestamp: "2026-12-01T10:00:09.000Z", SNR: f(2)},
			{ID: 20, ObserverID: "c", PathJSON: `["EE"]`, Timestamp: "2026-12-01T10:00:00.000Z", SNR: f(3)},
		}, 30},
		{"same timestamp: lowest id", []*StoreObs{
			{ID: 7, ObserverID: "a", PathJSON: `["AA","BB"]`, Timestamp: "2026-12-01T10:00:00.000Z"},
			{ID: 3, ObserverID: "b", PathJSON: `["CC","DD"]`, Timestamp: "2026-12-01T10:00:00.000Z"},
			{ID: 5, ObserverID: "c", PathJSON: `["EE","FF"]`, Timestamp: "2026-12-01T10:00:00.000Z"},
		}, 3},
		{"same instant, other layout: lowest id", []*StoreObs{
			{ID: 9, ObserverID: "a", PathJSON: `["AA"]`, Timestamp: "2026-12-01T10:00:00Z"},
			{ID: 4, ObserverID: "b", PathJSON: `["CC"]`, Timestamp: "2026-12-01 10:00:00"},
		}, 4},
		{"fractions of a second", []*StoreObs{
			{ID: 1, ObserverID: "a", PathJSON: `["AA"]`, Timestamp: "2026-12-01T10:00:00.2Z"},
			{ID: 2, ObserverID: "b", PathJSON: `["CC"]`, Timestamp: "2026-12-01T10:00:00.15Z"},
		}, 2},
		{"a known time before an unparseable one", []*StoreObs{
			{ID: 1, ObserverID: "a", PathJSON: `["AA"]`, Timestamp: "garbage"},
			{ID: 2, ObserverID: "b", PathJSON: `["CC"]`, Timestamp: ""},
			{ID: 3, ObserverID: "c", PathJSON: `["DD"]`, Timestamp: "2026-12-01T10:00:00.000Z"},
		}, 3},
		{"no times: lowest id", []*StoreObs{
			{ID: 6, ObserverID: "a", PathJSON: `["AA"]`, Timestamp: "garbage"},
			{ID: 2, ObserverID: "b", PathJSON: `["CC"]`, Timestamp: ""},
		}, 2},
		{"longest path first", []*StoreObs{
			{ID: 1, ObserverID: "a", PathJSON: `["AA"]`, Timestamp: "2026-12-01T10:00:00.000Z"},
			{ID: 2, ObserverID: "b", PathJSON: `["CC","DD","EE"]`, Timestamp: "2026-12-01T11:00:00.000Z"},
		}, 2},
	}
	for _, c := range cases {
		forEachPermutation1520(c.obs, func(order []*StoreObs) {
			tx := &StoreTx{Observations: order}
			pickBestObservation(tx)
			var want *StoreObs
			for _, o := range c.obs {
				if o.ID == c.want {
					want = o
				}
			}
			if tx.ObserverID != want.ObserverID || tx.PathJSON != want.PathJSON || tx.SNR != want.SNR {
				t.Errorf("%s: order %v picked %s %s, want obs %d", c.name, ids1520(order), tx.ObserverID, tx.PathJSON, c.want)
			}
			if got := headerObservationID(tx); got != c.want {
				t.Errorf("%s: order %v headerObservationID %d, want %d", c.name, ids1520(order), got, c.want)
			}
		})
	}
}

// TestLongestStoredResolvedPathOrderIndependent1520: when the header
// observation has no stored resolved_path, the fallback takes the best of
// those that do, whatever their order.
func TestLongestStoredResolvedPathOrderIndependent1520(t *testing.T) {
	p := func(s string) []*string { return []*string{&s} }
	obs := []*StoreObs{
		{ID: 1, PathJSON: `["AA","BB","CC"]`, Timestamp: "2026-12-01T10:00:00.000Z"},
		{ID: 2, PathJSON: `["AA","BB"]`, Timestamp: "2026-12-01T10:00:09.000Z"},
		{ID: 3, PathJSON: `["CC","DD"]`, Timestamp: "2026-12-01T10:00:04.000Z"},
		{ID: 4, PathJSON: `["EE","FF"]`, Timestamp: "2026-12-01T10:00:04.000Z"},
		{ID: 5, PathJSON: `["EE"]`, Timestamp: "2026-12-01T09:00:00.000Z"},
	}
	stored := map[int][]*string{2: p("two"), 3: p("three"), 4: p("four"), 5: p("five")}
	forEachPermutation1520(obs, func(order []*StoreObs) {
		rp, id := longestStoredResolvedPath(order, stored)
		if id != 3 || len(rp) != 1 || *rp[0] != "three" {
			t.Errorf("order %v: got obs %d, want 3", ids1520(order), id)
		}
	})
	if rp, id := longestStoredResolvedPath(obs, nil); rp != nil || id != 0 {
		t.Errorf("nothing stored: got %v %d", rp, id)
	}
}

// TestHeaderObservationIDSameObserverAndPath1520: one observer hearing the
// same path twice still names the observation pickBestObservation chose.
func TestHeaderObservationIDSameObserverAndPath1520(t *testing.T) {
	obs := []*StoreObs{
		{ID: 8, ObserverID: "a", PathJSON: `["AA"]`, Timestamp: "2026-12-01T10:00:04.000Z"},
		{ID: 5, ObserverID: "a", PathJSON: `["AA"]`, Timestamp: "2026-12-01T10:00:01.000Z"},
	}
	forEachPermutation1520(obs, func(order []*StoreObs) {
		tx := &StoreTx{Observations: order}
		pickBestObservation(tx)
		if got := headerObservationID(tx); got != 5 {
			t.Errorf("order %v: headerObservationID %d, want 5", ids1520(order), got)
		}
	})
}

func ids1520(obs []*StoreObs) []int {
	out := make([]int, len(obs))
	for i, o := range obs {
		out[i] = o.ID
	}
	return out
}

func forEachPermutation1520(in []*StoreObs, fn func([]*StoreObs)) {
	a := append([]*StoreObs(nil), in...)
	var rec func(k int)
	rec = func(k int) {
		if k == len(a) {
			fn(append([]*StoreObs(nil), a...))
			return
		}
		for i := k; i < len(a); i++ {
			a[k], a[i] = a[i], a[k]
			rec(k + 1)
			a[k], a[i] = a[i], a[k]
		}
	}
	rec(0)
}
