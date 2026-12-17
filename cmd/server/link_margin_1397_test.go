package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1397 M1: the packet score and the link margin.
//
// The margin is SNR − threshold[SF], the first factor of the firmware's
// packet score without its length penalty. threshold[SF] is the
// snr_threshold table of firmware/src/helpers/radiolib/RadioLibWrappers.cpp
// (packetScoreInt): SF7 −7.5 … SF12 −20 dB, and packetScoreInt returns 0 for
// any SF below 7, so SF6 has no threshold.

func TestSnrThresholdDbMatchesFirmwareTable_1397(t *testing.T) {
	want := map[int]float64{7: -7.5, 8: -10, 9: -12.5, 10: -15, 11: -17.5, 12: -20}
	for sf, w := range want {
		got, ok := snrThresholdDb(sf)
		if !ok || got != w {
			t.Errorf("snrThresholdDb(%d) = %v, %v; want %v, true", sf, got, ok, w)
		}
	}
	for _, sf := range []int{-1, 0, 5, 6, 13, 99} {
		if got, ok := snrThresholdDb(sf); ok {
			t.Errorf("snrThresholdDb(%d) = %v, true; want no threshold", sf, got)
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
	db := setupTestDB(t)
	seedTestData(t, db)
	seedScore1397(t, db)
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
	return router
}

func getJSON1397(t *testing.T, router *mux.Router, method, url, body string) map[string]interface{} {
	t.Helper()
	req := httptest.NewRequest(method, url, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("%s %s: status %d: %s", method, url, w.Code, w.Body.String())
	}
	var out map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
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
