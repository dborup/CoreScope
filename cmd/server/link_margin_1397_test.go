package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/lora"
)

// #1397 M1: the packet score and the link margin.
//
// The margin is SNR − threshold[SF], the first factor of the firmware's
// packet score without its length penalty. threshold[SF] is the
// snr_threshold table of firmware/src/helpers/radiolib/RadioLibWrappers.cpp
// (packetScoreInt): SF7 −7.5 … SF12 −20 dB, and packetScoreInt returns 0 for
// any SF below 7, so SF6 has no threshold.

func TestSNRThresholdMatchesFirmwareTable_1397(t *testing.T) {
	want := map[int]float64{7: -7.5, 8: -10, 9: -12.5, 10: -15, 11: -17.5, 12: -20}
	for sf, w := range want {
		got, ok := lora.SNRThreshold(sf)
		if !ok || got != w {
			t.Errorf("SNRThreshold(%d) = %v, %v; want %v, true", sf, got, ok, w)
		}
	}
	for _, sf := range []int{-1, 0, 5, 6, 13, 99} {
		if got, ok := lora.SNRThreshold(sf); ok {
			t.Errorf("SNRThreshold(%d) = %v, true; want no threshold", sf, got)
		}
	}
}

func TestLinkMarginClientConfigFollowsLoRaPreset_1397(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	cases := []struct {
		name string
		cfg  *Config
		sf   int
		thr  *float64
	}{
		{"nil config: the preset default SF8", nil, 8, f(-10)},
		{"no analytics block: SF8", &Config{}, 8, f(-10)},
		{"no loraPreset: SF8", &Config{Analytics: &AnalyticsConfig{}}, 8, f(-10)},
		{"sf 0 is unset: SF8", &Config{Analytics: &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 0}}}, 8, f(-10)},
		{"sf 10", &Config{Analytics: &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 10}}}, 10, f(-15)},
		{"sf 12", &Config{Analytics: &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 12}}}, 12, f(-20)},
		// SF6 is a valid preset (airtime) but the firmware scores it 0:
		// there is no threshold, so no margin.
		{"sf 6: no threshold", &Config{Analytics: &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 6}}}, 6, nil},
		{"sf out of range: the default, as the airtime metric does", &Config{Analytics: &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 13}}}, 8, f(-10)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := c.cfg.linkMarginClientConfig()
			if got.SF != c.sf {
				t.Errorf("sf = %d, want %d", got.SF, c.sf)
			}
			switch {
			case c.thr == nil && got.SnrThresholdDb != nil:
				t.Errorf("snrThresholdDb = %v, want null", *got.SnrThresholdDb)
			case c.thr != nil && (got.SnrThresholdDb == nil || *got.SnrThresholdDb != *c.thr):
				t.Errorf("snrThresholdDb = %v, want %v", got.SnrThresholdDb, *c.thr)
			}
		})
	}
}

// The store's airtime preset and the margin read the same SF: one config
// key, one resolver.
func TestLinkMarginAndAirtimeShareTheSF_1397(t *testing.T) {
	cfg := &Config{Analytics: &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 11}}}
	s := &PacketStore{config: cfg}
	if got, want := s.resolveLoRaPreset().SF, cfg.linkMarginClientConfig().SF; got != want || got != 11 {
		t.Fatalf("airtime SF %d, margin SF %d; want both 11", got, want)
	}
}

func TestConfigClientCarriesLinkMargin_1397(t *testing.T) {
	read := func(t *testing.T, router *mux.Router) map[string]interface{} {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
		if w.Code != 200 {
			t.Fatalf("status %d", w.Code)
		}
		var body map[string]interface{}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		lm, ok := body["linkMargin"].(map[string]interface{})
		if !ok {
			t.Fatalf("linkMargin = %T(%v), want an object", body["linkMargin"], body["linkMargin"])
		}
		return lm
	}
	srv, router := setupTestServer(t)
	lm := read(t, router)
	if lm["sf"] != float64(8) || lm["snrThresholdDb"] != float64(-10) {
		t.Fatalf("default linkMargin = %v, want {sf:8, snrThresholdDb:-10}", lm)
	}
	srv.cfg.Analytics = &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 6}}
	lm = read(t, router)
	v, present := lm["snrThresholdDb"]
	if lm["sf"] != float64(6) || !present || v != nil {
		t.Fatalf("SF6 linkMargin = %v, want {sf:6, snrThresholdDb:null}", lm)
	}
}

// seedScore1397 gives observation 1 (tx 1, observer obs1) a score and leaves
// observation 2 (tx 1, observer obs2) without one, as an observer on older
// software sends it.
func seedScore1397(t *testing.T, db *DB) {
	t.Helper()
	if _, err := db.conn.Exec(`UPDATE observations SET score = 571 WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
}

func scoresByObserver1397(t *testing.T, obs []interface{}) map[string]interface{} {
	t.Helper()
	out := map[string]interface{}{}
	for _, o := range obs {
		m := o.(map[string]interface{})
		v, present := m["score"]
		if !present {
			t.Fatalf("observation %v has no score key (want a number or null)", m)
		}
		out[m["observer_id"].(string)] = v
	}
	return out
}

func checkScores1397(t *testing.T, got map[string]interface{}) {
	t.Helper()
	if got["obs1"] != float64(571) {
		t.Errorf("obs1 score = %v, want 571", got["obs1"])
	}
	if v, ok := got["obs2"]; !ok || v != nil {
		t.Errorf("obs2 score = %v (present %v), want null", v, ok)
	}
}

func storeServer1397(t *testing.T) *mux.Router {
	t.Helper()
	_, router := storeServerSeeded1397(t, seedScore1397)
	return router
}

// storeServerSeeded1397 is a server with a loaded store over the test data
// plus seed, which runs before the store loads.
func storeServerSeeded1397(t *testing.T, seed func(*testing.T, *DB)) (*Server, *mux.Router) {
	t.Helper()
	db := setupTestDB(t)
	seedTestData(t, db)
	seed(t, db)
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never ready")
	}
	store.config = cfg
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

func getJSON1397(t *testing.T, router *mux.Router, method, url, body string) map[string]interface{} {
	t.Helper()
	out, err := fetchJSON1397(router, method, url, body)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// fetchJSON1397 is getJSON1397 without the test: safe in a goroutine.
func fetchJSON1397(router *mux.Router, method, url, body string) (map[string]interface{}, error) {
	req := httptest.NewRequest(method, url, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != 200 {
		return nil, fmt.Errorf("%s %s: status %d: %s", method, url, w.Code, w.Body.String())
	}
	var out map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Packet detail from the in-memory store: every observation carries its
// score, null when the observer sent none.
func TestPacketDetailObservationsCarryScore_1397(t *testing.T) {
	router := storeServer1397(t)
	d := getJSON1397(t, router, "GET", "/api/packets/1", "")
	obs, _ := d["observations"].([]interface{})
	if len(obs) != 2 {
		t.Fatalf("observations = %v, want 2", d["observations"])
	}
	checkScores1397(t, scoresByObserver1397(t, obs))
}

// The expanded group's children come from the batch endpoint.
func TestBatchObservationsCarryScore_1397(t *testing.T) {
	router := storeServer1397(t)
	d := getJSON1397(t, router, "GET", "/api/packets/1", "")
	hash := d["packet"].(map[string]interface{})["hash"].(string)
	b := getJSON1397(t, router, "POST", "/api/packets/observations", `{"hashes":["`+hash+`"]}`)
	obs, _ := b["results"].(map[string]interface{})[hash].([]interface{})
	if len(obs) != 2 {
		t.Fatalf("batch observations for %s = %v, want 2", hash, b)
	}
	checkScores1397(t, scoresByObserver1397(t, obs))
}

// The DB fallback (the store has pruned the packet) says the same.
func TestPacketDetailDBFallbackCarriesScore_1397(t *testing.T) {
	db := setupTestDB(t)
	seedTestData(t, db)
	seedScore1397(t, db)
	srv := NewServer(db, &Config{Port: 3000}, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	d := getJSON1397(t, router, "GET", "/api/packets/abc123def4567890", "")
	obs, _ := d["observations"].([]interface{})
	if len(obs) != 2 {
		t.Fatalf("observations = %v, want 2", d["observations"])
	}
	checkScores1397(t, scoresByObserver1397(t, obs))
}

// --- PR #1398 review F1: meshcore-ha's constant score is served as missing.

func TestConstantScoreObserverIDs_1397(t *testing.T) {
	db := setupTestDB(t)
	for id, cv := range map[string]interface{}{
		"HA1":       "meshcore-dev/meshcore-ha:2.4.0",
		"ha2":       "  MeshCore-Dev/MeshCore-HA:2.5.1",
		"ha3":       "meshcore/meshcore-dev/meshcore-ha:2.4.0",
		"ha4":       "meshcore-dev/meshcore-ha",
		"mqtt":      "meshcoretomqtt/1.1.0.0-31aad7d",
		"pymc":      "pyMC_repeater/1.0.8.dev49",
		"other-dev": "meshcore-dev/meshcore-cli:1.0",
		"ha-mid":    "x meshcore-dev/meshcore-ha:2.4.0",
		"none":      nil,
		"empty":     "",
	} {
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, client_version) VALUES (?, ?, ?)`, id, id, cv); err != nil {
			t.Fatal(err)
		}
	}
	got, err := db.ConstantScoreObserverIDs()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]struct{}{"ha1": {}, "ha2": {}, "ha3": {}, "ha4": {}}
	if len(got) != len(want) {
		t.Fatalf("constant-score observers = %v, want %v", got, want)
	}
	for id := range want {
		if _, ok := got[id]; !ok {
			t.Errorf("%s missing from %v", id, got)
		}
	}
}

func TestObservationScoreFilterKeeps_1397(t *testing.T) {
	var zero observationScoreFilter
	if !zero.keeps("anything") || !zero.keeps(nil) {
		t.Error("the zero filter must keep every score")
	}
	f := observationScoreFilter{constant: map[string]struct{}{"ha1": {}}}
	if f.keeps("HA1") || f.keeps("ha1") {
		t.Error("a constant-score observer's score must be dropped, whatever the ID's case")
	}
	if !f.keeps("obs1") || !f.keeps(nil) {
		t.Error("other observers keep their score")
	}
	all := observationScoreFilter{dropAll: true}
	if all.keeps("obs1") {
		t.Error("dropAll must drop every score")
	}
}

// seedConstantScore1397: obs2 runs meshcore-ha and its observation of tx 1
// carries the constant 1000; obs1 (meshcoretomqtt) carries a real 1000, which
// stays: the filter goes by the observer's software, not by the value.
func seedConstantScore1397(t *testing.T, db *DB) {
	t.Helper()
	for _, q := range []string{
		`UPDATE observers SET client_version = 'meshcore-dev/meshcore-ha:2.4.0' WHERE id = 'obs2'`,
		`UPDATE observers SET client_version = 'meshcoretomqtt/1.1.0.0-31aad7d' WHERE id = 'obs1'`,
		`UPDATE observations SET score = 1000 WHERE id IN (1, 2)`,
	} {
		if _, err := db.conn.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
}

// checkConstantScore1397: obs1's score stays, obs2's is null; both keep
// their SNR and RSSI, so the margin (computed from the SNR) still shows.
// It reports with Errorf only, so goroutines may call it.
func checkConstantScore1397(t *testing.T, obs []interface{}) {
	t.Helper()
	if len(obs) != 2 {
		t.Errorf("observations = %v, want 2", obs)
		return
	}
	got := map[string]interface{}{}
	for _, o := range obs {
		m, _ := o.(map[string]interface{})
		v, present := m["score"]
		if !present {
			t.Errorf("observation %v has no score key (want a number or null)", m)
			return
		}
		id, _ := m["observer_id"].(string)
		got[id] = v
	}
	if got["obs1"] != float64(1000) {
		t.Errorf("obs1 (meshcoretomqtt) score = %v, want 1000", got["obs1"])
	}
	if v, ok := got["obs2"]; !ok || v != nil {
		t.Errorf("obs2 (meshcore-ha) score = %v (present %v), want null", v, ok)
	}
	for _, o := range obs {
		m := o.(map[string]interface{})
		if m["observer_id"] == "obs2" && (m["snr"] != float64(8) || m["rssi"] != float64(-95)) {
			t.Errorf("obs2 snr/rssi = %v/%v, want 8/-95 (kept)", m["snr"], m["rssi"])
		}
	}
}

// Packet detail and the batch endpoint from the store: one read for both
// requests, no query per observation, and no /api/observers roster build
// (it counts packets and neighbours; PR #1398 review N3).
func TestConstantScoreObserverNullInDetailAndBatch_1397(t *testing.T) {
	srv, router := storeServerSeeded1397(t, seedConstantScore1397)
	d := getJSON1397(t, router, "GET", "/api/packets/1", "")
	obs, _ := d["observations"].([]interface{})
	checkConstantScore1397(t, obs)

	hash := d["packet"].(map[string]interface{})["hash"].(string)
	b := getJSON1397(t, router, "POST", "/api/packets/observations", `{"hashes":["`+hash+`"]}`)
	bobs, _ := b["results"].(map[string]interface{})[hash].([]interface{})
	checkConstantScore1397(t, bobs)

	if n := srv.constantScores.fillCount.Load(); n != 1 {
		t.Errorf("observer software read %d times for two requests, want 1 (the cached entry)", n)
	}
	if n := srv.observersCacheV2.fillCount.Load(); n != 0 {
		t.Errorf("packet detail and batch built the /api/observers roster %d times, want 0", n)
	}
}

// Inactive and blacklisted observers are not in the /api/observers roster,
// but their stored observations are still served (PR #1398 review N2).
func TestConstantScoreObserverNullWhenNotListed_1397(t *testing.T) {
	check := func(t *testing.T, router *mux.Router) {
		t.Helper()
		d := getJSON1397(t, router, "GET", "/api/packets/1", "")
		obs, _ := d["observations"].([]interface{})
		checkConstantScore1397(t, obs)
	}
	t.Run("inactive", func(t *testing.T) {
		_, router := storeServerSeeded1397(t, func(t *testing.T, db *DB) {
			seedConstantScore1397(t, db)
			if _, err := db.conn.Exec(`UPDATE observers SET inactive = 1 WHERE id = 'obs2'`); err != nil {
				t.Fatal(err)
			}
		})
		check(t, router)
	})
	t.Run("blacklisted", func(t *testing.T) {
		srv, router := storeServerSeeded1397(t, seedConstantScore1397)
		srv.cfg.ObserverBlacklist = []string{"obs2"}
		check(t, router)
	})
}

// A failed read serves the previous entry; without one no score is served.
func TestConstantScoreReadError_1397(t *testing.T) {
	srv, _ := storeServerSeeded1397(t, seedConstantScore1397)
	if f := srv.observationScoreFilter(); f.dropAll || f.keeps("obs2") || !f.keeps("obs1") {
		t.Fatalf("filter before the error = %+v", f)
	}
	expireConstantScores1397(srv)
	srv.db.conn.Close()
	if f := srv.observationScoreFilter(); f.dropAll || f.keeps("obs2") || !f.keeps("obs1") {
		t.Errorf("filter after a failed refresh = %+v, want the previous entry", f)
	}
	srv.constantScores.ptr.Store(nil)
	if f := srv.observationScoreFilter(); !f.dropAll {
		t.Errorf("filter without any entry = %+v, want dropAll", f)
	}
}

// expireConstantScores1397 makes the next request read the observers again.
func expireConstantScores1397(srv *Server) {
	if e := srv.constantScores.ptr.Load(); e != nil {
		srv.constantScores.ptr.Store(&constantScoreEntry{ids: e.ids, at: time.Now().Add(-time.Hour)})
	}
}

// The DB fallback (the store has pruned the packet) agrees.
func TestConstantScoreObserverNullInDBFallback_1397(t *testing.T) {
	db := setupTestDB(t)
	seedTestData(t, db)
	seedConstantScore1397(t, db)
	srv := NewServer(db, &Config{Port: 3000}, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	d := getJSON1397(t, router, "GET", "/api/packets/abc123def4567890", "")
	obs, _ := d["observations"].([]interface{})
	checkConstantScore1397(t, obs)
}

// An observer that switches to meshcore-ha is picked up at the next read
// (the cache TTL); the stored entry is never changed.
func TestConstantScoreFollowsRefill_1397(t *testing.T) {
	srv, router := storeServerSeeded1397(t, seedScore1397)
	d := getJSON1397(t, router, "GET", "/api/packets/1", "")
	checkScores1397(t, scoresByObserver1397(t, d["observations"].([]interface{})))
	if _, err := srv.db.conn.Exec(`UPDATE observers SET client_version = 'meshcore-dev/meshcore-ha:2.4.0' WHERE id = 'obs1'`); err != nil {
		t.Fatal(err)
	}
	expireConstantScores1397(srv)
	d = getJSON1397(t, router, "GET", "/api/packets/1", "")
	got := scoresByObserver1397(t, d["observations"].([]interface{}))
	if v, ok := got["obs1"]; !ok || v != nil {
		t.Errorf("obs1 now on meshcore-ha: score = %v, want null", v)
	}
}

// Concurrent detail, batch and /api/observers requests across refills share
// the immutable entry (run with -race).
func TestConstantScoreConcurrentRequests_1397(t *testing.T) {
	srv, router := storeServerSeeded1397(t, seedConstantScore1397)
	d := getJSON1397(t, router, "GET", "/api/packets/1", "")
	hash := d["packet"].(map[string]interface{})["hash"].(string)
	done := make(chan struct{})
	for g := 0; g < 8; g++ {
		go func(g int) {
			defer func() { done <- struct{}{} }()
			for i := 0; i < 20; i++ {
				switch (g + i) % 4 {
				case 0:
					d, err := fetchJSON1397(router, "GET", "/api/packets/1", "")
					if err != nil {
						t.Error(err)
						return
					}
					obs, _ := d["observations"].([]interface{})
					checkConstantScore1397(t, obs)
				case 1:
					b, err := fetchJSON1397(router, "POST", "/api/packets/observations", `{"hashes":["`+hash+`"]}`)
					if err != nil {
						t.Error(err)
						return
					}
					res, _ := b["results"].(map[string]interface{})
					obs, _ := res[hash].([]interface{})
					checkConstantScore1397(t, obs)
				case 2:
					if _, err := fetchJSON1397(router, "GET", "/api/observers", ""); err != nil {
						t.Error(err)
						return
					}
				case 3:
					expireConstantScores1397(srv)
				}
			}
		}(g)
	}
	for g := 0; g < 8; g++ {
		<-done
	}
}

// A batch for hashes with no observations reads no observer software.
func TestBatchWithoutObservationsReadsNoObservers_1397(t *testing.T) {
	srv, router := storeServerSeeded1397(t, seedConstantScore1397)
	b := getJSON1397(t, router, "POST", "/api/packets/observations", `{"hashes":["0000000000000000"]}`)
	res, _ := b["results"].(map[string]interface{})
	if obs, _ := res["0000000000000000"].([]interface{}); len(obs) != 0 {
		t.Fatalf("observations for an unknown hash = %v, want none", obs)
	}
	if n := srv.constantScores.fillCount.Load(); n != 0 {
		t.Errorf("observer software read %d times for a batch without observations, want 0", n)
	}
}
