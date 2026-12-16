package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1303 M1: POST /api/my-mesh/summary, one request for every My nodes card.

// mmKey is a valid 64-hex public key, distinct per i.
func mmKey(i int) string { return fmt.Sprintf("%04x", i) + strings.Repeat("ab", 30) }

var (
	mmRepeater  = mmKey(1)
	mmCompanion = mmKey(2)
	mmRoom      = mmKey(3)
	mmHiddenPfx = mmKey(4) // node name starts with the hidden prefix
	mmBlackNode = mmKey(5) // node blacklist
	mmBlackObs  = mmKey(6) // observer blacklist (an identity rule)
	mmUnknown   = mmKey(7) // no row, no packets
)

// mmSeed adds My Mesh nodes, three observers (one hidden by name) and ADVERTs
// heard directly (flood, zero hops) by all three, at 1 h, 2 h, 30 h and 3 days
// ago, on top of seedTestData.
func mmSeed(t testing.TB, db *DB, now time.Time) {
	t.Helper()
	exec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := db.conn.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	recent := now.Add(-time.Hour).Format(time.RFC3339)
	obsIdx := map[string]int64{}
	for _, o := range []struct{ id, name string }{{"MMOBS1", "Watch One"}, {"MMOBS2", "Watch Two"}, {"MMOBS3", "zz-Hidden Obs"}} {
		res, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count) VALUES (?, ?, 'CPH', ?, '2026-01-01T00:00:00Z', 1)`, o.id, o.name, recent)
		if err != nil {
			t.Fatal(err)
		}
		obsIdx[o.id], _ = res.LastInsertId()
	}
	// The repeater is also an observer that reports a low battery (#1303 Q8),
	// sampled in observer_metrics like /battery reads it.
	exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count, battery_mv) VALUES (?, 'Rep as observer', 'CPH', ?, '2026-01-01T00:00:00Z', 1, 3100)`, strings.ToUpper(mmRepeater), recent)
	exec(`INSERT INTO observer_metrics (observer_id, timestamp, battery_mv) VALUES (?, ?, 3100)`, strings.ToUpper(mmRepeater), recent)
	nodes := []struct {
		key, name, role string
		lat, lon        interface{}
	}{
		{mmRepeater, "MM Repeater", "repeater", 55.6, 12.5},
		{mmCompanion, "MM Companion", "companion", nil, nil},
		{mmRoom, "MM Room", "room", 55.7, 12.6},
		{mmHiddenPfx, "zz-secret", "repeater", 55.8, 12.7},
		{mmBlackNode, "MM Black", "repeater", 55.9, 12.8},
		{mmBlackObs, "MM ObsBlack", "companion", 56.0, 12.9},
	}
	for _, n := range nodes {
		exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00Z', 4)`, n.key, n.name, n.role, n.lat, n.lon, recent)
		for j, ago := range []time.Duration{time.Hour, 2 * time.Hour, 30 * time.Hour, 72 * time.Hour} {
			at := now.Add(-ago)
			decoded := fmt.Sprintf(`{"pubKey":%q,"name":%q,"type":"ADVERT","timestamp":%d}`, n.key, n.name, at.Unix())
			res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, from_pubkey) VALUES ('11', ?, ?, 1, 4, ?, ?)`,
				fmt.Sprintf("%s%02d", n.key[:14], j), at.Format(time.RFC3339), decoded, n.key)
			if err != nil {
				t.Fatal(err)
			}
			txID, _ := res.LastInsertId()
			for _, o := range []struct {
				id  string
				snr float64
			}{{"MMOBS1", 10}, {"MMOBS2", 4}, {"MMOBS3", -6}} {
				exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, ?, -90, '[]', ?)`, txID, obsIdx[o.id], o.snr, at.Unix())
			}
		}
	}
}

func setupMyMeshServer(t testing.TB) (*Server, *mux.Router) {
	t.Helper()
	return setupMyMeshServerWith(t, nil)
}

// setupMyMeshServerWith is setupMyMeshServer with extra rows (seed, may be
// nil) written before the store loads.
func setupMyMeshServerWith(t testing.TB, seed func(db *DB, now time.Time)) (*Server, *mux.Router) {
	t.Helper()
	db := setupTestDB(t)
	if tt, ok := t.(*testing.T); ok {
		seedTestData(tt, db)
	}
	now := time.Now().UTC()
	mmSeed(t, db, now)
	if seed != nil {
		seed(db, now)
	}
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatalf("store.Load: %v", err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never became ready")
	}
	store.config = cfg
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

func mmPost(t testing.TB, router http.Handler, body string, sameOrigin bool) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("POST", "/api/my-mesh/summary", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if sameOrigin {
		req.Header.Set("Origin", "http://"+req.Host)
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	return w
}

func mmKeysBody(keys ...string) string {
	if keys == nil {
		keys = []string{}
	}
	b, _ := json.Marshal(MyMeshSummaryRequest{Keys: keys})
	return string(b)
}

func mmSummary(t testing.TB, router http.Handler, keys ...string) (MyMeshSummaryResponse, []json.RawMessage) {
	t.Helper()
	w := mmPost(t, router, mmKeysBody(keys...), true)
	if w.Code != 200 {
		t.Fatalf("summary: %d %s", w.Code, w.Body.String())
	}
	var resp MyMeshSummaryResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v: %s", err, w.Body.String())
	}
	var raw struct {
		Nodes []json.RawMessage `json:"nodes"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	return resp, raw.Nodes
}

// healthOf is GET /api/nodes/{pk}/health?include=advertIntervals, decoded
// into the typed parts the summary must agree with.
type mmHealth struct {
	Stats           NodeHealthStats       `json:"stats"`
	DirectObservers []HeardDirectObserver `json:"directObservers"`
	RelayObservers  []HeardRelayObserver  `json:"relayObservers"`
	Activity24h     NodeActivity24h       `json:"activity24h"`
	AdvertIntervals *NodeAdvertIntervals  `json:"advertIntervals"`
}

func mmHealthOf(t *testing.T, router http.Handler, pk string) mmHealth {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes/"+pk+"/health?include=advertIntervals", nil))
	if w.Code != 200 {
		t.Fatalf("health %s: %d %s", pk, w.Code, w.Body.String())
	}
	var h mmHealth
	if err := json.Unmarshal(w.Body.Bytes(), &h); err != nil {
		t.Fatal(err)
	}
	return h
}

func mmJSON(v interface{}) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// Parity: the summary's status inputs, activity24h and Heard By are what
// GET /api/nodes/{pk}/health returns for the same node.
func TestMyMeshSummaryParityWithHealth(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	srv.cfg.SetHiddenNamePrefixes([]string{"zz-"})
	keys := []string{mmRepeater, mmCompanion, mmRoom}
	resp, _ := mmSummary(t, router, keys...)
	if len(resp.Nodes) != len(keys) {
		t.Fatalf("want %d entries, got %d", len(keys), len(resp.Nodes))
	}
	if resp.GeneratedAt == "" {
		t.Fatal("generatedAt missing")
	}
	for i, pk := range keys {
		got := resp.Nodes[i]
		h := mmHealthOf(t, router, pk)
		if got.Key != pk || !got.Found {
			t.Fatalf("%s: key/found = %q/%v", pk, got.Key, got.Found)
		}
		if got.Stats == nil || mmJSON(*got.Stats) != mmJSON(h.Stats) {
			t.Errorf("%s stats:\n summary %s\n health  %s", pk, mmJSON(got.Stats), mmJSON(h.Stats))
		}
		if got.Activity24h == nil {
			t.Fatalf("%s: no activity24h", pk)
		}
		for b := range h.Activity24h.Buckets {
			if got.Activity24h.Buckets[b].Count != h.Activity24h.Buckets[b].Count {
				t.Errorf("%s bucket %d: %d vs %d", pk, b, got.Activity24h.Buckets[b].Count, h.Activity24h.Buckets[b].Count)
			}
		}
		if got.Activity24h.Complete != h.Activity24h.Complete || got.Activity24h.Previous.Count != h.Activity24h.Previous.Count ||
			got.Activity24h.Previous.Complete != h.Activity24h.Previous.Complete {
			t.Errorf("%s activity window: %+v vs %+v", pk, got.Activity24h.Previous, h.Activity24h.Previous)
		}
		if got.Heard == nil || got.Heard.DirectCount != len(h.DirectObservers) || got.Heard.RelayCount != len(h.RelayObservers) {
			t.Fatalf("%s heard counts: %+v vs %d/%d", pk, got.Heard, len(h.DirectObservers), len(h.RelayObservers))
		}
		if len(h.DirectObservers) == 0 {
			t.Fatalf("%s: fixture has no direct observers", pk)
		}
		receptions := 0
		for _, o := range h.DirectObservers {
			receptions += o.PacketCount
		}
		if got.Heard.DirectReceptions != receptions {
			t.Errorf("%s directReceptions = %d, health sums %d", pk, got.Heard.DirectReceptions, receptions)
		}
		for j, o := range got.Heard.Top {
			want := h.DirectObservers[j]
			if o.ID != want.ObserverID || o.Name != want.ObserverName || o.Count != want.PacketCount || mmJSON(o.SNR) != mmJSON(want.AvgSnr) {
				t.Errorf("%s top[%d] = %+v, health %+v", pk, j, o, want)
			}
			if o.LastHeard == nil {
				t.Errorf("%s top[%d] has no lastHeard", pk, j)
			}
		}
		if got.Role == nil || got.Name == nil {
			t.Errorf("%s: name/role missing", pk)
		}
		// advertIntervals only for repeaters and rooms, like the health opt-in.
		timer := pk == mmRepeater || pk == mmRoom
		if timer != (got.AdvertIntervals != nil) || timer != (h.AdvertIntervals != nil) {
			t.Errorf("%s advertIntervals: summary %v health %v", pk, got.AdvertIntervals != nil, h.AdvertIntervals != nil)
		}
		if timer && mmJSON(got.AdvertIntervals) != mmJSON(h.AdvertIntervals) {
			t.Errorf("%s advertIntervals differ:\n %s\n %s", pk, mmJSON(got.AdvertIntervals), mmJSON(h.AdvertIntervals))
		}
	}
	rep, comp := resp.Nodes[0], resp.Nodes[1]
	if !rep.HasPosition || comp.HasPosition {
		t.Errorf("hasPosition: repeater %v companion %v", rep.HasPosition, comp.HasPosition)
	}
	if rep.Battery == nil || rep.Battery.Mv != 3100 || rep.Battery.Status != "low" {
		t.Errorf("repeater battery = %+v, want 3100 mV low", rep.Battery)
	}
	if comp.Battery != nil {
		t.Errorf("a node that is no observer has no battery: %+v", comp.Battery)
	}
	if rep.Days7 == nil || len(rep.Days7.Days) != 7 {
		t.Fatalf("days7 = %+v", rep.Days7)
	}
	// The newest day is the same rolling window as activity24h.
	sum := 0
	for _, b := range rep.Activity24h.Buckets {
		sum += b.Count
	}
	if rep.Days7.Days[6].Count != sum || rep.Days7.Days[5].Count != 1 || rep.Days7.Days[3].Count != 1 {
		t.Errorf("days7 counts %+v, activity sum %d", rep.Days7.Days, sum)
	}
}

// Hidden, blacklisted and hidden-prefix keys are byte-identical to unknown ones.
func TestMyMeshSummaryHiddenKeysIndistinguishable(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	srv.cfg.SetHiddenNamePrefixes([]string{"zz-"})
	srv.cfg.SetNodeBlacklist([]string{mmBlackNode})
	srv.cfg.ObserverBlacklist = []string{mmBlackObs}
	keys := []string{mmHiddenPfx, mmBlackNode, mmBlackObs, mmUnknown}
	_, raw := mmSummary(t, router, keys...)
	if len(raw) != len(keys) {
		t.Fatalf("want %d entries, got %d", len(keys), len(raw))
	}
	for i, pk := range keys {
		want := `{"key":"` + pk + `","found":false}`
		if string(raw[i]) != want {
			t.Errorf("%s:\n got  %s\n want %s", pk, raw[i], want)
		}
	}
	// Upper case is the same key, answered in lower case.
	_, raw = mmSummary(t, router, strings.ToUpper(mmHiddenPfx))
	if string(raw[0]) != `{"key":"`+mmHiddenPfx+`","found":false}` {
		t.Errorf("upper-case hidden key: %s", raw[0])
	}
}

// A hidden observer leaves heard, its SNR leaves stats.avgSnr and days7.
func TestMyMeshSummaryHiddenObserverRemovedFromHeard(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	resp, _ := mmSummary(t, router, mmCompanion)
	before := resp.Nodes[0]
	if before.Heard == nil || before.Heard.DirectCount != 3 {
		t.Fatalf("fixture: want 3 direct observers before hiding, got %+v", before.Heard)
	}
	srv.cfg.SetHiddenNamePrefixes([]string{"zz-"})
	resp, raw := mmSummary(t, router, mmCompanion)
	got := resp.Nodes[0]
	if strings.Contains(string(raw[0]), "MMOBS3") || strings.Contains(string(raw[0]), "zz-Hidden") {
		t.Fatalf("hidden observer leaked: %s", raw[0])
	}
	if got.Heard.DirectCount != 2 || len(got.Heard.Top) != 2 {
		t.Fatalf("heard after hiding: %+v", got.Heard)
	}
	// Visible SNRs are 10 and 4 dB: mean 7, never pulled down by the -6.
	if got.Stats.AvgSnr == nil || *got.Stats.AvgSnr != 7 {
		t.Errorf("avgSnr = %v, want 7", got.Stats.AvgSnr)
	}
	for _, d := range got.Days7.Days {
		if d.SnrN > 0 && (d.SnrMean == nil || *d.SnrMean != 7) {
			t.Errorf("day %s snrMean %v (n=%d), want 7", d.Start, d.SnrMean, d.SnrN)
		}
	}
}

func TestMyMeshSummaryCapsAndValidation(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	max := srv.accountsSvc().limits.MaxMyNodes
	if max != 200 {
		t.Fatalf("default maxMyNodes = %d, want 200", max)
	}
	many := make([]string, max+1)
	for i := range many {
		many[i] = mmKey(1000 + i)
	}
	if w := mmPost(t, router, mmKeysBody(many...), true); w.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("201 keys: %d, want 413", w.Code)
	}
	// Exactly the cap, plus a duplicate (in another case): accepted, collapsed.
	atCap := append(append([]string{}, many[:max]...), strings.ToUpper(many[0]))
	w := mmPost(t, router, mmKeysBody(atCap...), true)
	if w.Code != 200 {
		t.Fatalf("200 keys + duplicate: %d %s", w.Code, w.Body.String())
	}
	var resp MyMeshSummaryResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || len(resp.Nodes) != max {
		t.Fatalf("duplicates not collapsed: %d entries, err %v", len(resp.Nodes), err)
	}
	for _, bad := range []string{"xyz", mmKey(1)[:63], mmKey(1) + "0", strings.Repeat("g", 64), ""} {
		if w := mmPost(t, router, mmKeysBody(mmRepeater, bad), true); w.Code != 400 {
			t.Errorf("bad key %q: %d, want 400", bad, w.Code)
		}
	}
	for _, body := range []string{`{}`, `{"keys":"x"}`, `{"keys":[],"x":1}`, `not json`, `{"keys":[]}{}`} {
		if w := mmPost(t, router, body, true); w.Code != 400 {
			t.Errorf("body %s: %d, want 400", body, w.Code)
		}
	}
	if w := mmPost(t, router, mmKeysBody(mmRepeater), false); w.Code != 403 {
		t.Errorf("no Origin: %d, want 403", w.Code)
	}
	req := httptest.NewRequest("POST", "/api/my-mesh/summary", strings.NewReader(mmKeysBody(mmRepeater)))
	req.Header.Set("Content-Type", "text/plain")
	req.Header.Set("Origin", "http://"+req.Host)
	w = httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != 403 {
		t.Errorf("text/plain: %d, want 403", w.Code)
	}
	w = httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/my-mesh/summary", nil))
	if w.Code != 405 {
		t.Errorf("GET: %d, want 405", w.Code)
	}
	// An empty list is a valid, empty answer.
	resp, _ = mmSummary(t, router)
	if resp.Nodes == nil || len(resp.Nodes) != 0 {
		t.Errorf("empty list: %+v", resp.Nodes)
	}
}

// days7 marks every day the in-memory window does not cover as incomplete.
func TestMyMeshSummaryDays7Coverage(t *testing.T) {
	now := time.Date(2026, 12, 15, 13, 17, 0, 0, time.UTC)
	pk := mmKey(9)
	var packets []*StoreTx
	for d := 0; d < 7; d++ {
		packets = append(packets, &StoreTx{ID: d + 1, FirstSeen: now.Add(-time.Duration(d)*24*time.Hour - time.Hour).Format(time.RFC3339)})
	}
	s := &PacketStore{loaded: true, retentionHours: 72, byNode: map[string][]*StoreTx{pk: packets}, byPathHop: map[string][]*StoreTx{},
		retainedHistoryFrom: now.Add(-30 * 24 * time.Hour), packets: []*StoreTx{packets[6]}}
	s.backgroundLoadDone.Store(true)
	cores := s.myMeshSummaryPass([]string{pk}, now, nil, nil)
	days := cores[0].days7.result(nil).Days
	if cores[0].days7.result(nil).CoverageStart == nil {
		t.Fatal("coverageStart missing")
	}
	for i, d := range days {
		if d.Count != 1 {
			t.Errorf("day %d count %d, want 1", i, d.Count)
		}
		// 72 h of retention covers the last three rolling days only.
		if want := i >= 4; d.Complete != want {
			t.Errorf("day %d (%s) complete=%v, want %v", i, d.Start, d.Complete, want)
		}
	}
	if days[6].End != now.Format(time.RFC3339Nano) || days[0].Start != now.Add(-7*24*time.Hour).Format(time.RFC3339Nano) {
		t.Errorf("window %s..%s", days[0].Start, days[6].End)
	}
	// Without proven history nothing is complete.
	s.retainedHistoryFrom = time.Time{}
	cores = s.myMeshSummaryPass([]string{pk}, now, nil, nil)
	res := cores[0].days7.result(nil)
	if res.CoverageStart != nil {
		t.Error("coverageStart without proven history")
	}
	for i, d := range res.Days {
		if d.Complete {
			t.Errorf("day %d complete without proven history", i)
		}
	}
}

// The station part carries presence flags only, never a contact.
func TestMyMeshSummaryStationHasNoContact(t *testing.T) {
	var walk func(rt reflect.Type, path string, seen map[reflect.Type]bool)
	walk = func(rt reflect.Type, path string, seen map[reflect.Type]bool) {
		for rt.Kind() == reflect.Ptr || rt.Kind() == reflect.Slice || rt.Kind() == reflect.Array {
			rt = rt.Elem()
		}
		if rt.Kind() != reflect.Struct || seen[rt] {
			return
		}
		seen[rt] = true
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			tag := strings.ToLower(f.Tag.Get("json") + f.Name)
			if strings.Contains(tag, "contactadmin") || strings.Contains(tag, "admincontact") {
				t.Errorf("%s.%s exposes an admin contact", path, f.Name)
			}
			walk(f.Type, path+"."+f.Name, seen)
		}
	}
	walk(reflect.TypeOf(MyMeshSummaryResponse{}), "MyMeshSummaryResponse", map[reflect.Type]bool{})
	st := reflect.TypeOf(MyMeshStation{})
	for i := 0; i < st.NumField(); i++ {
		if st.Field(i).Type.Kind() != reflect.Bool {
			t.Errorf("MyMeshStation.%s is %s: presence flags only, never values", st.Field(i).Name, st.Field(i).Type)
		}
	}
}

// Q7: at most myMeshColdAdvertScans cold advert-route scans per request; the
// rest answer pending and fill on the next request.
func TestMyMeshSummaryColdAdvertScanCap(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	n := myMeshColdAdvertScans + 6
	keys := make([]string, n)
	for i := range keys {
		keys[i] = mmKey(500 + i)
		if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES (?, ?, 'repeater', 55, 12, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 1)`, keys[i], fmt.Sprintf("Rep %d", i)); err != nil {
			t.Fatal(err)
		}
	}
	_, scans := narCountRouteWork(srv)
	resp, _ := mmSummary(t, router, keys...)
	if got := scans.Load(); got != int32(myMeshColdAdvertScans) {
		t.Fatalf("cold scans = %d, want %d", got, myMeshColdAdvertScans)
	}
	pending := 0
	for _, e := range resp.Nodes {
		if e.Pending {
			pending++
			if e.AdvertIntervals != nil {
				t.Errorf("%s pending but has intervals", e.Key)
			}
		} else if e.AdvertIntervals == nil {
			t.Errorf("%s neither pending nor intervals", e.Key)
		}
	}
	if pending != 6 {
		t.Fatalf("pending = %d, want 6", pending)
	}
	resp, _ = mmSummary(t, router, keys...)
	if got := scans.Load(); got != int32(n) {
		t.Fatalf("second request: total scans %d, want %d (cached ones reused)", got, n)
	}
	for _, e := range resp.Nodes {
		if e.Pending || e.AdvertIntervals == nil {
			t.Errorf("%s still pending after the second request", e.Key)
		}
	}
}

// Perf (AGENTS.md rule 0): 200 keys cost one identity lookup and a bounded
// pass, never a per-node request path.
func TestMyMeshSummaryBoundedWork(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	srv.cfg.SetHiddenNamePrefixes([]string{"zz-"})
	keys := make([]string, 200)
	keys[0], keys[1], keys[2] = mmRepeater, mmCompanion, mmRoom
	for i := 3; i < len(keys); i++ {
		keys[i] = mmKey(2000 + i)
	}
	identityLookups := 0
	srv.db.identityNamesQueryHook = func([]string) { identityLookups++ }
	_, scans := narCountRouteWork(srv)
	mmSummary(t, router, keys[:3]...)
	small := identityLookups
	identityLookups = 0
	start := time.Now()
	resp, _ := mmSummary(t, router, keys...)
	elapsed := time.Since(start)
	if len(resp.Nodes) != 200 {
		t.Fatalf("entries = %d", len(resp.Nodes))
	}
	// One for the keys and one for their Heard By observers, whatever N is.
	if identityLookups != 2 || small != 2 {
		t.Errorf("identity name lookups = %d at 200 keys, %d at 3 keys; want 2 for both", identityLookups, small)
	}
	if scans.Load() > int32(myMeshColdAdvertScans) {
		t.Errorf("cold scans %d over the cap", scans.Load())
	}
	// Generous for -race on a shared CI runner; the benchmark has the real numbers.
	if elapsed > 2*time.Second {
		t.Errorf("200-key summary took %v", elapsed)
	}
}

func TestMyMeshSummaryOpenAPIDocumented(t *testing.T) {
	meta, ok := routeDescriptions()["POST /api/my-mesh/summary"]
	if !ok {
		t.Fatal("POST /api/my-mesh/summary is not in routeDescriptions")
	}
	if mmJSON(meta.Response) != mmJSON(schemaRef("MyMeshSummaryResponse")) {
		t.Errorf("response schema = %s", mmJSON(meta.Response))
	}
	codes := map[string]bool{}
	for _, e := range meta.Errors {
		codes[e.Status] = true
	}
	if !codes["413"] || !codes["403"] {
		t.Errorf("413/403 undocumented: %+v", meta.Errors)
	}
	_, router := setupMyMeshServer(t)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/spec", nil))
	if w.Code != 200 {
		t.Fatalf("openapi: %d", w.Code)
	}
	for _, s := range []string{`"/api/my-mesh/summary"`, `"MyMeshSummaryResponse"`, `"MyMeshNodeSummary"`} {
		if !bytes.Contains(w.Body.Bytes(), []byte(s)) {
			t.Errorf("/api/spec lacks %s", s)
		}
	}
}

// heard.top keeps Heard By's order and stops at myMeshTopObservers; the
// counts cover every row.
func TestMyMeshHeardTopLimit(t *testing.T) {
	var direct []HeardDirectObserver
	for i := 0; i < 7; i++ {
		snr := float64(i)
		direct = append(direct, HeardDirectObserver{ObserverID: fmt.Sprintf("o%d", i), ObserverName: fmt.Sprintf("Obs %d", i), PacketCount: 10 - i, AvgSnr: &snr, lastHeard: "2026-12-15T10:00:00Z"})
	}
	h := myMeshHeardOf(direct, []HeardRelayObserver{{ObserverID: "r"}})
	// 10+9+...+4 = 49 receptions over all 7 rows, not the top 5's 40.
	if h.DirectCount != 7 || h.RelayCount != 1 || h.DirectReceptions != 49 || len(h.Top) != myMeshTopObservers || myMeshTopObservers != 5 {
		t.Fatalf("heard = %+v", h)
	}
	for i, o := range h.Top {
		if o.ID != direct[i].ObserverID || o.Count != direct[i].PacketCount || *o.SNR != float64(i) || o.LastHeard == nil || *o.LastHeard != "2026-12-15T10:00:00Z" {
			t.Errorf("top[%d] = %+v", i, o)
		}
	}
	if h := myMeshHeardOf(nil, nil); h.Top == nil || len(h.Top) != 0 {
		t.Errorf("no observers: top must be [], got %#v", h.Top)
	}
}
