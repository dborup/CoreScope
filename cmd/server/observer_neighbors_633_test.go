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

// #633 M1: the neighbour count on /api/observers, the latest SNR and heard
// time on /api/observers/{id}/neighbors, the reported total (M0) and the
// hidden-identity rules (#1023) on all three observer-neighbour endpoints.

const (
	nb633VisA = "a633000000000000000000000000000000000000000000000000000000000001" // no nodes row
	nb633VisB = "a633000000000000000000000000000000000000000000000000000000000002" // no nodes row
)

// nb633Report stores a /neighbors report for observer as the ingestor does:
// the snapshot rows, the report time and the believed total on the
// observers row. total < 0 stores NULL.
func nb633Report(t testing.TB, db *DB, observer, reportedAt string, total int, keys ...string) {
	t.Helper()
	exec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := db.conn.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	exec(`DELETE FROM observer_neighbors WHERE observer_id = ?`, observer)
	for _, k := range keys {
		exec(`INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES (?, ?, '', 'responded', ?)`, observer, k, reportedAt)
	}
	var tot interface{}
	if total >= 0 {
		tot = total
	}
	exec(`UPDATE observers SET last_neighbors_report_at = ?, last_neighbors_total = ? WHERE id = ?`, reportedAt, tot, observer)
}

func nb633Metric(t testing.TB, db *DB, observer, key, at string, snr interface{}, heard interface{}) {
	t.Helper()
	if _, err := db.conn.Exec(`INSERT INTO observer_neighbor_metrics (observer_id, neighbor_pubkey, timestamp, snr, heard_secs_ago) VALUES (?, ?, ?, ?, ?)`,
		observer, key, at, snr, heard); err != nil {
		t.Fatal(err)
	}
}

// nb633Get serves path and decodes the JSON body into out.
func nb633Get(t *testing.T, h http.Handler, path string, out interface{}) string {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("%s: status %d: %s", path, w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), out); err != nil {
		t.Fatalf("%s: %v: %s", path, err, w.Body.String())
	}
	return w.Body.String()
}

// nb633Observer returns the raw /api/observers row of id.
func nb633Observer(t *testing.T, h http.Handler, id string) map[string]interface{} {
	t.Helper()
	var list struct {
		Observers []map[string]interface{} `json:"observers"`
	}
	nb633Get(t, h, "/api/observers", &list)
	for _, o := range list.Observers {
		if o["id"] == id {
			return o
		}
	}
	t.Fatalf("observer %s not listed", id)
	return nil
}

type nb633Neighbors struct {
	Neighbors []struct {
		Pubkey       string   `json:"pubkey"`
		SNR          *float64 `json:"snr"`
		HeardSecsAgo *int     `json:"heardSecsAgo"`
	} `json:"neighbors"`
	ReportedAt     string `json:"reportedAt"`
	TotalNeighbors *int   `json:"totalNeighbors"`
}

func nb633Count(o map[string]interface{}, key string) (int, bool) {
	v, ok := o[key]
	if !ok {
		return 0, false
	}
	f, _ := v.(float64)
	return int(f), true
}

// The list count is the visible snapshot rows; the total is served only
// above it; a never-reported observer carries neither field.
func TestObserverNeighbors633_ListCountAndTotal(t *testing.T) {
	_, router := setupTestServer(t)
	ts := time.Now().UTC().Add(-3 * time.Hour).Format(time.RFC3339)

	cases := []struct {
		name      string
		total     int
		keys      []string
		wantCount int
		wantTotal int // 0: absent
	}{
		{"total above count", 34, []string{visPK, nb633VisA, nb633VisB}, 3, 34},
		{"total equal to count", 3, []string{visPK, nb633VisA, nb633VisB}, 3, 0},
		{"total unknown", -1, []string{visPK, nb633VisA}, 2, 0},
		{"empty report", -1, nil, 0, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, r := setupTestServer(t)
			nb633Report(t, s.db, "obs1", ts, c.total, c.keys...)
			o := nb633Observer(t, r, "obs1")
			if n, ok := nb633Count(o, "neighbors_count"); !ok || n != c.wantCount {
				t.Errorf("neighbors_count = %v (present %v), want %d", n, ok, c.wantCount)
			}
			n, ok := nb633Count(o, "neighbors_total")
			if c.wantTotal == 0 && ok {
				t.Errorf("neighbors_total = %d, want absent", n)
			}
			if c.wantTotal != 0 && (!ok || n != c.wantTotal) {
				t.Errorf("neighbors_total = %d (present %v), want %d", n, ok, c.wantTotal)
			}
			var nb nb633Neighbors
			nb633Get(t, r, "/api/observers/obs1/neighbors", &nb)
			if len(nb.Neighbors) != c.wantCount {
				t.Errorf("/neighbors lists %d, want %d", len(nb.Neighbors), c.wantCount)
			}
			if c.wantTotal == 0 && nb.TotalNeighbors != nil {
				t.Errorf("totalNeighbors = %d, want absent", *nb.TotalNeighbors)
			}
			if c.wantTotal != 0 && (nb.TotalNeighbors == nil || *nb.TotalNeighbors != c.wantTotal) {
				t.Errorf("totalNeighbors = %v, want %d", nb.TotalNeighbors, c.wantTotal)
			}
		})
	}

	// obs2 never reported: no count, no total, on the list or /neighbors.
	o := nb633Observer(t, router, "obs2")
	for _, k := range []string{"neighbors_count", "neighbors_total"} {
		if v, ok := o[k]; ok {
			t.Errorf("never-reported observer has %s = %v", k, v)
		}
	}
	var nb nb633Neighbors
	body := nb633Get(t, router, "/api/observers/obs2/neighbors", &nb)
	if strings.Contains(body, "totalNeighbors") || len(nb.Neighbors) != 0 || nb.ReportedAt != "" {
		t.Errorf("never-reported /neighbors = %s", body)
	}
}

// SNR and heard time come from the metrics row stored with the snapshot's
// own report (timestamp = reported_at), never from a newer row an
// out-of-order report added; a null heard time stays null; a neighbour
// with no metrics row has null for both.
func TestObserverNeighbors633_SNRFromSnapshotReport(t *testing.T) {
	s, r := setupTestServer(t)
	at := "2026-12-06T09:00:00Z"
	newer := "2026-12-06T11:00:00Z" // a metrics row of a newer report whose snapshot lost
	nb633Report(t, s.db, "obs1", at, -1, visPK, nb633VisA, nb633VisB)
	nb633Metric(t, s.db, "obs1", visPK, at, 7.5, 42)
	nb633Metric(t, s.db, "obs1", visPK, newer, -3.25, 5)
	nb633Metric(t, s.db, "obs1", nb633VisA, at, 1.5, nil)

	var nb nb633Neighbors
	body := nb633Get(t, r, "/api/observers/obs1/neighbors", &nb)
	got := map[string]int{}
	for i, n := range nb.Neighbors {
		got[n.Pubkey] = i
	}
	vis := nb.Neighbors[got[visPK]]
	if vis.SNR == nil || *vis.SNR != 7.5 || vis.HeardSecsAgo == nil || *vis.HeardSecsAgo != 42 {
		t.Errorf("visPK snr/heard = %v/%v, want 7.5/42 (the row at reportedAt)", vis.SNR, vis.HeardSecsAgo)
	}
	a := nb.Neighbors[got[nb633VisA]]
	if a.SNR == nil || *a.SNR != 1.5 || a.HeardSecsAgo != nil {
		t.Errorf("visA snr/heard = %v/%v, want 1.5/null", a.SNR, a.HeardSecsAgo)
	}
	b := nb.Neighbors[got[nb633VisB]]
	if b.SNR != nil || b.HeardSecsAgo != nil {
		t.Errorf("visB snr/heard = %v/%v, want null/null", b.SNR, b.HeardSecsAgo)
	}
	// The keys are present as null, not omitted and not 0.
	if c := strings.Count(body, `"heardSecsAgo":null`); c != 2 {
		t.Errorf(`"heardSecsAgo":null appears %d times, want 2: %s`, c, body)
	}
}

// nb633HiddenFixture is #1023's fixture for mode with obs1 reporting the
// hidden node, TestRepeater and an unknown key, total 10, each with a
// link history. "advert" hides the node by its newest advert only: its
// nodes row keeps a plain name.
func nb633HiddenFixture(t *testing.T, mode string) *hidFixture {
	t.Helper()
	name, cfgMode := "🚫HideMe", mode
	switch mode {
	case "blacklist", "obs-blacklist":
		name = "HideMe"
	case "advert":
		name, cfgMode = "HideMe", "prefix"
	}
	at := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)
	return hidSetupWith(t, cfgMode, name, func(db *DB) {
		if mode == "advert" {
			insertHidTx(t, db, "a633000000000001", PayloadADVERT, hidAdvertJSON("🚫HideMe"), time.Now().Add(-10*time.Minute))
		}
		nb633Report(t, db, "obs1", at, 10, hidPK, visPK, nb633VisA)
		for _, k := range []string{hidPK, visPK, nb633VisA} {
			nb633Metric(t, db, "obs1", k, at, 6.25, 60)
		}
	})
}

// A hidden neighbour of each kind is not listed, not counted, not in the
// total, and its link history answers like a link never reported.
func TestObserverNeighbors633_HiddenKinds(t *testing.T) {
	for _, mode := range []string{"none", "prefix", "blacklist", "obs-blacklist", "advert"} {
		t.Run(mode, func(t *testing.T) {
			f := nb633HiddenFixture(t, mode)
			wantCount, wantTotal := 2, 9
			if mode == "none" {
				wantCount, wantTotal = 3, 10
			}
			o := nb633Observer(t, f.router, "obs1")
			if n, _ := nb633Count(o, "neighbors_count"); n != wantCount {
				t.Errorf("neighbors_count = %d, want %d", n, wantCount)
			}
			if n, _ := nb633Count(o, "neighbors_total"); n != wantTotal {
				t.Errorf("neighbors_total = %d, want %d", n, wantTotal)
			}
			var nb nb633Neighbors
			body := nb633Get(t, f.router, "/api/observers/obs1/neighbors", &nb)
			if len(nb.Neighbors) != wantCount || nb.TotalNeighbors == nil || *nb.TotalNeighbors != wantTotal {
				t.Errorf("/neighbors: %d listed, total %v; want %d, %d", len(nb.Neighbors), nb.TotalNeighbors, wantCount, wantTotal)
			}
			if mode != "none" && strings.Contains(strings.ToLower(body), hidPK) {
				t.Errorf("/neighbors names the hidden node: %s", body)
			}
			var m struct {
				Metrics []NeighborMetricPoint `json:"metrics"`
			}
			nb633Get(t, f.router, "/api/observers/obs1/neighbors/"+hidPK+"/metrics", &m)
			if wantHidden := mode != "none"; (len(m.Metrics) == 0) != wantHidden {
				t.Errorf("hidden link metrics = %d points, hidden=%v", len(m.Metrics), wantHidden)
			}
		})
	}
}

// A neighbour hidden after the list cache was filled drops out of the
// count on the very next request: the entry records the hidden set's
// epoch and an entry of an older epoch is not served.
func TestObserverNeighbors633_HiddenAfterCacheFill(t *testing.T) {
	g := nb633HiddenFixtureNoAdvert(t)
	if n, _ := nb633Count(nb633Observer(t, g.router, "obs1"), "neighbors_count"); n != 3 {
		t.Fatalf("before: neighbors_count = %d, want 3", n)
	}
	// Rename to a hidden name; the snapshot rebuild (TTL or poll) moves the
	// epoch. The list cache is still within its 30 s TTL.
	if _, err := g.srv.db.conn.Exec(`UPDATE nodes SET name = '🚫HideMe' WHERE public_key = ?`, hidPK); err != nil {
		t.Fatal(err)
	}
	g.store.rebuildHiddenIdentities()
	if n, _ := nb633Count(nb633Observer(t, g.router, "obs1"), "neighbors_count"); n != 2 {
		t.Errorf("after: neighbors_count = %d, want 2 (a cache entry of an older hidden epoch was served)", n)
	}
	if fills := g.srv.observersCacheV2.fillCount.Load(); fills != 2 {
		t.Errorf("cache fills = %d, want 2", fills)
	}
}

// nb633HiddenFixtureNoAdvert is the prefix fixture with the node visible
// (a plain name, no hidden advert).
func nb633HiddenFixtureNoAdvert(t *testing.T) *hidFixture {
	t.Helper()
	at := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)
	return hidSetupWith(t, "prefix", "HideMe", func(db *DB) {
		nb633Report(t, db, "obs1", at, 10, hidPK, visPK, nb633VisA)
		for _, k := range []string{hidPK, visPK, nb633VisA} {
			nb633Metric(t, db, "obs1", k, at, 6.25, 60)
		}
	})
}

// #633 endpoint fix 4: the per-link metrics endpoint applied hidesKey only,
// which knows a hidden-prefix name through the snapshot alone. Renamed to
// a hidden name and not yet rebuilt, the neighbour was already left out of
// /neighbors (name-aware) while its SNR history was still served here.
func TestObserverNeighbors633_LinkMetricsNameAware(t *testing.T) {
	f := nb633HiddenFixtureNoAdvert(t)
	if _, err := f.srv.db.conn.Exec(`UPDATE nodes SET name = '🚫HideMe' WHERE public_key = ?`, hidPK); err != nil {
		t.Fatal(err)
	}
	// No rebuild: the snapshot still holds the plain name.
	var nb nb633Neighbors
	body := nb633Get(t, f.router, "/api/observers/obs1/neighbors", &nb)
	if strings.Contains(body, hidPK) {
		t.Fatalf("precondition: /neighbors lists the renamed node: %s", body)
	}
	var m struct {
		Metrics []NeighborMetricPoint `json:"metrics"`
	}
	nb633Get(t, f.router, "/api/observers/obs1/neighbors/"+hidPK+"/metrics", &m)
	if len(m.Metrics) != 0 {
		t.Errorf("hidden-by-name link serves %d metrics points, want 0", len(m.Metrics))
	}
	nb633Get(t, f.router, "/api/observers/obs1/neighbors/"+visPK+"/metrics", &m)
	if len(m.Metrics) != 1 {
		t.Errorf("visible link serves %d metrics points, want 1", len(m.Metrics))
	}
}

// The openapi spec documents the new fields and the named response.
func TestObserverNeighbors633_OpenAPI(t *testing.T) {
	spec := fetchSpec(t)
	schemas := asMap(t, asMap(t, spec["components"], "components")["schemas"], "schemas")
	obs := asMap(t, asMap(t, schemas["Observer"], "Observer")["properties"], "Observer.properties")
	for _, k := range []string{"neighbors_count", "neighbors_total"} {
		if _, ok := obs[k]; !ok {
			t.Errorf("Observer.properties.%s missing", k)
		}
	}
	resp, ok := schemas["ObserverNeighborsResp"]
	if !ok {
		t.Fatal("components.schemas.ObserverNeighborsResp missing")
	}
	props := asMap(t, asMap(t, resp, "ObserverNeighborsResp")["properties"], "ObserverNeighborsResp.properties")
	for _, k := range []string{"neighbors", "reportedAt", "totalNeighbors"} {
		if _, ok := props[k]; !ok {
			t.Errorf("ObserverNeighborsResp.properties.%s missing", k)
		}
	}
	nbr := asMap(t, asMap(t, schemas["ObserverNeighbor"], "ObserverNeighbor")["properties"], "ObserverNeighbor.properties")
	for _, k := range []string{"pubkey", "snr", "heardSecsAgo", "status"} {
		if _, ok := nbr[k]; !ok {
			t.Errorf("ObserverNeighbor.properties.%s missing", k)
		}
	}
	paths := asMap(t, spec["paths"], "paths")
	get := asMap(t, asMap(t, paths["/api/observers/{id}/neighbors"], "path")["get"], "get")
	if b, _ := json.Marshal(get); !strings.Contains(string(b), "#/components/schemas/ObserverNeighborsResp") {
		t.Errorf("/api/observers/{id}/neighbors does not reference ObserverNeighborsResp: %s", b)
	}
}

// A failed neighbour lookup fails closed: the list is served (other
// fields intact) with no count rather than one that may include a hidden
// neighbour, and no 500.
func TestObserverNeighbors633_CountFailsClosed(t *testing.T) {
	cfg := &Config{Port: 3000}
	cfg.SetHiddenNamePrefixes([]string{"🚫"})
	db := setupTestDB(t)
	seedTestData(t, db)
	nb633Report(t, db, "obs1", time.Now().UTC().Format(time.RFC3339), 30, visPK, nb633VisA)
	srv := NewServer(db, cfg, NewHub())
	if _, err := db.conn.Exec(`ALTER TABLE nodes RENAME TO nodes_gone_633`); err != nil {
		t.Fatal(err)
	}
	resp, err := srv.buildObserversDefaultResponse()
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	for _, o := range resp.Observers {
		if o.NeighborsCount != nil || o.NeighborsTotal != nil {
			t.Errorf("%s: count %v total %v served after a failed lookup", o.ID, o.NeighborsCount, o.NeighborsTotal)
		}
	}
	if len(resp.Observers) == 0 {
		t.Error("no observers listed")
	}
}

// #1209 review F3: the count's key set reads hidden names live, so it is a
// superset of the snapshot's during the snapshot's rebuild lag. Renamed to
// a hidden name with no rebuild and a cold list cache, the neighbour is
// already out of the count, as it is out of /neighbors (name-aware).
func TestObserverNeighbors633_CountLiveNameBeforeRebuild(t *testing.T) {
	g := nb633HiddenFixtureNoAdvert(t)
	if _, err := g.srv.db.conn.Exec(`UPDATE nodes SET name = '🚫HideMe' WHERE public_key = ?`, hidPK); err != nil {
		t.Fatal(err)
	}
	var nb nb633Neighbors // no rebuild, cold cache
	nb633Get(t, g.router, "/api/observers/obs1/neighbors", &nb)
	n, _ := nb633Count(nb633Observer(t, g.router, "obs1"), "neighbors_count")
	if n != len(nb.Neighbors) || n != 2 {
		t.Errorf("neighbors_count = %d, /neighbors lists %d; want 2 and 2", n, len(nb.Neighbors))
	}
}

// #1209 review F4: the SNR join is scoped to the snapshot's own observer.
// Two observers reporting the same neighbour in the same second each get
// their own reading, once.
func TestObserverNeighbors633_SNRScopedToObserver(t *testing.T) {
	s, r := setupTestServer(t)
	at := "2026-12-06T09:00:00Z"
	nb633Report(t, s.db, "obs1", at, -1, visPK)
	nb633Report(t, s.db, "obs2", at, -1, visPK)
	nb633Metric(t, s.db, "obs1", visPK, at, 7.5, 42)
	nb633Metric(t, s.db, "obs2", visPK, at, -2.5, 10)
	for obs, want := range map[string]float64{"obs1": 7.5, "obs2": -2.5} {
		var nb nb633Neighbors
		nb633Get(t, r, "/api/observers/"+obs+"/neighbors", &nb)
		if len(nb.Neighbors) != 1 || nb.Neighbors[0].SNR == nil || *nb.Neighbors[0].SNR != want {
			t.Errorf("%s /neighbors = %+v, want one row with snr %v", obs, nb.Neighbors, want)
		}
	}
}

// #1209 review F2: the list cache keys on the hidden keys' epoch, not the
// snapshot's. A hidden identity sending another ADVERT grows the
// snapshot's transmission set (its epoch moves) but not its keys, and the
// neighbour counts depend on the keys only: no refill.
func TestObserverNeighbors633_HiddenAdvertKeepsListCache(t *testing.T) {
	f := nb633HiddenFixture(t, "blacklist")
	if n, _ := nb633Count(nb633Observer(t, f.router, "obs1"), "neighbors_count"); n != 2 {
		t.Fatalf("before: neighbors_count = %d, want 2", n)
	}
	before := f.store.hiddenSnap.Load()

	last := f.store.MaxTransmissionID()
	insertHidTx(t, f.srv.db, "a633000000000f02", PayloadADVERT, hidAdvertJSON("HideMe"), time.Now())
	f.store.IngestNewFromDB(last, 100)
	f.store.refreshHiddenIdentities() // the poll's refresh, before its broadcast
	after := f.store.hiddenSnap.Load()
	if after.epoch == before.epoch || after.tx.n != before.tx.n+1 {
		t.Fatalf("setup: the new advert did not grow the snapshot (epoch %d → %d, tx %d → %d)", before.epoch, after.epoch, before.tx.n, after.tx.n)
	}
	if after.keyEpoch != before.keyEpoch {
		t.Fatalf("key epoch moved %d → %d without a key change", before.keyEpoch, after.keyEpoch)
	}

	if n, _ := nb633Count(nb633Observer(t, f.router, "obs1"), "neighbors_count"); n != 2 {
		t.Errorf("after: neighbors_count = %d, want 2", n)
	}
	if fills := f.srv.observersCacheV2.fillCount.Load(); fills != 1 {
		t.Errorf("cache fills = %d, want 1: a hidden identity's advert forced a refill", fills)
	}
}

// #1208 review N1, on the server's reads: observers.last_neighbors_total is
// a self-healing optional column. Without it the list and /neighbors serve
// counts and rows but no total (no 500). Once the ingestor adds it, nothing
// is read before the healer latches the flag; after that, /neighbors serves
// the total at once and the list on its next fill.
func TestObserverNeighbors633_TotalOptionalColumn(t *testing.T) {
	base := setupTestDB(t)
	seedTestData(t, base)
	mustExecDB(t, base, `ALTER TABLE observers DROP COLUMN last_neighbors_total`)
	at := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)
	for _, k := range []string{visPK, nb633VisA} {
		mustExecDB(t, base, `INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES ('obs1', '`+k+`', '', 'responded', '`+at+`')`)
	}
	mustExecDB(t, base, `UPDATE observers SET last_neighbors_report_at = '`+at+`' WHERE id = 'obs1'`)

	// A server that probed before the column existed.
	db := &DB{conn: base.conn}
	db.isV3Flag.forceTrue()
	db.hasResolvedPathFlag.forceTrue()
	db.detectSchema()
	if db.hasNeighborsTotal() {
		t.Fatal("setup: flag latched without the column")
	}
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	store.config = cfg
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	srv.store = store
	r := mux.NewRouter()
	srv.RegisterRoutes(r)

	check := func(stage string, wantTotal int) {
		t.Helper()
		o := nb633Observer(t, r, "obs1")
		if n, ok := nb633Count(o, "neighbors_count"); !ok || n != 2 {
			t.Errorf("%s: neighbors_count = %d (present %v), want 2", stage, n, ok)
		}
		n, ok := nb633Count(o, "neighbors_total")
		if (wantTotal == 0) == ok || (ok && n != wantTotal) {
			t.Errorf("%s: list neighbors_total = %d (present %v), want %d (0 = absent)", stage, n, ok, wantTotal)
		}
		var nb nb633Neighbors
		nb633Get(t, r, "/api/observers/obs1/neighbors", &nb)
		if len(nb.Neighbors) != 2 {
			t.Errorf("%s: /neighbors lists %d, want 2", stage, len(nb.Neighbors))
		}
		if (wantTotal == 0) != (nb.TotalNeighbors == nil) || (nb.TotalNeighbors != nil && *nb.TotalNeighbors != wantTotal) {
			t.Errorf("%s: totalNeighbors = %v, want %d (0 = absent)", stage, nb.TotalNeighbors, wantTotal)
		}
	}
	expireListCache := func() {
		e, ok := srv.loadObserversCache()
		if !ok {
			t.Fatal("no list cache entry")
		}
		old := *e
		old.at = old.at.Add(-time.Hour)
		srv.observersCacheV2.ptr.Store(&old)
	}

	check("no column", 0)

	// The ingestor's Apply adds the column and a report stores a total.
	mustExecDB(t, base, `ALTER TABLE observers ADD COLUMN last_neighbors_total INTEGER`)
	mustExecDB(t, base, `UPDATE observers SET last_neighbors_total = 34 WHERE id = 'obs1'`)
	expireListCache()
	check("column added, flag not latched yet", 0)

	db.detectSchema() // one healer tick
	if !db.hasNeighborsTotal() {
		t.Fatal("detectSchema did not latch the column")
	}
	var nb nb633Neighbors
	nb633Get(t, r, "/api/observers/obs1/neighbors", &nb)
	if nb.TotalNeighbors == nil || *nb.TotalNeighbors != 34 {
		t.Errorf("/neighbors right after the latch: totalNeighbors = %v, want 34", nb.TotalNeighbors)
	}
	expireListCache() // the list's next fill (30 s TTL)
	check("flag latched", 34)
}
