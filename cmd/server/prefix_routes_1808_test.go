package main

// #1808 M1: GET /api/prefix/suggest and GET /api/prefix/check.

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

type env1808 struct {
	srv    *Server
	router *mux.Router
	cfg    *Config
}

type row1808 struct {
	pk, name, role string
	lat, lon       interface{}
	seen           time.Time
	inactive       bool
}

func pubRow1808(s prefixSource) row1808 {
	r := row1808{pk: s.Key, name: s.Name, role: "repeater", seen: time.Now()}
	if s.HasPos {
		r.lat, r.lon = s.Lat, s.Lon
	}
	return r
}

// newEnv1808 is a server over these nodes rows (inactive: inactive_nodes)
// with, when edges is not nil, a published default neighbour graph.
func newEnv1808(t testing.TB, cfg *Config, rows []row1808, edges []GraphEdge) *env1808 {
	t.Helper()
	return newEnvPrep1808(t, cfg, rows, edges, nil)
}

// newEnvPrep1808 is newEnv1808 with prep, when not nil, run on the
// database after the rows are in and before the store first reads it.
func newEnvPrep1808(t testing.TB, cfg *Config, rows []row1808, edges []GraphEdge, prep func(*DB)) *env1808 {
	t.Helper()
	db := setupTestDB(t)
	if _, err := db.conn.Exec(`CREATE TABLE IF NOT EXISTS inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT,
		lat REAL, lon REAL, last_seen TEXT, first_seen TEXT, advert_count INTEGER DEFAULT 0, foreign_advert INTEGER DEFAULT 0)`); err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		table := "nodes"
		if r.inactive {
			table = "inactive_nodes"
		}
		if _, err := db.conn.Exec(`INSERT INTO `+table+` (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, ?, ?, ?, ?)`,
			r.pk, r.name, r.role, r.lat, r.lon, r.seen.UTC().Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	if prep != nil {
		prep(db)
	}
	if cfg == nil {
		cfg = &Config{Port: 3000}
	}
	if cfg.PrefixAPI == nil {
		// The limits have their own test; the others ask many times.
		c := cfg.prefixAPIConfig()
		c.PerMinute, c.GlobalPerMinute = 0, 0
		cfg.PrefixAPI = &c
	}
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
	if edges != nil {
		srv.neighborGraphCache.ptr.Store(&neighborGraphCacheEntry{resp: NeighborGraphResponse{Edges: edges}, at: time.Now()})
	}
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return &env1808{srv: srv, router: router, cfg: cfg}
}

func (e *env1808) get(t testing.TB, url string) *httptest.ResponseRecorder {
	t.Helper()
	return e.getFrom(t, url, "203.0.113.7:4000")
}

func (e *env1808) getFrom(t testing.TB, url, remote string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("GET", url, nil)
	req.RemoteAddr = remote
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	return w
}

// decodeStrict decodes a body into v and fails on a field v does not have.
func decodeStrict1808(t testing.TB, body []byte, v interface{}) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		t.Fatalf("decode %T: %v\n%s", v, err, body)
	}
}

func baseRows1808() []row1808 {
	var rows []row1808
	for _, s := range list1808 {
		rows = append(rows, pubRow1808(s))
	}
	return rows
}

func TestPrefixSuggestShape1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	w := e.get(t, "/api/prefix/suggest?at=56.0004,10.0004&count=3")
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	var r PrefixSuggestResponse
	decodeStrict1808(t, w.Body.Bytes(), &r)
	if r.V != 1 || r.Place.Kind != "point" || *r.Place.Lat != 56.0 || *r.Place.Lon != 10.0 {
		t.Fatalf("place %+v", r.Place)
	}
	if r.Rule != (PrefixRule{ReachKm: 50, ReachMaxKm: 200, Neighbours: false, InactiveDays: 30}) {
		t.Fatalf("rule %+v", r.Rule)
	}
	if r.Counts != (PrefixCounts{InReach: 2, Outside: 2, NotJudged: 1}) {
		t.Fatalf("counts %+v", r.Counts)
	}
	if r.FirstBytes != (PrefixFirstBytes{FreeHere: 253, FreeNetwork: 252, Usable: 254}) {
		t.Fatalf("first bytes %+v", r.FirstBytes)
	}
	if r.Free != (PrefixFree{Bytes: 2, Free: 65024 - 3, Usable: 65024}) {
		t.Fatalf("free %+v", r.Free)
	}
	if len(r.Suggestions) != 3 {
		t.Fatalf("suggestions %+v", r.Suggestions)
	}
	for _, s := range r.Suggestions {
		if len(s.Prefix) != 4 || !s.FirstByteFree {
			t.Fatalf("suggestion %+v", s)
		}
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("suggest Cache-Control %q", cc)
	}
	// count=0 gives the summary only, and an empty list (never null).
	w = e.get(t, "/api/prefix/suggest?at=56,10&count=0&bytes=3")
	if !strings.Contains(w.Body.String(), `"suggestions":[]`) || !strings.Contains(w.Body.String(), `"usable":16646144`) {
		t.Fatalf("count=0: %s", w.Body.String())
	}
}

func TestPrefixCheckShape1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	w := e.get(t, "/api/prefix/check?prefix=aa&at=56,10&reach=50")
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	// private: a shared cache must not serve an answer that names a
	// repeater after it was hidden (PR#2079 review F8).
	if cc := w.Header().Get("Cache-Control"); cc != "private, max-age=60" {
		t.Fatalf("check Cache-Control %q", cc)
	}
	var r PrefixCheckResponse
	decodeStrict1808(t, w.Body.Bytes(), &r)
	if len(r.Results) != 1 || r.Results[0].Prefix != "AA" || r.Results[0].Status != "taken" || len(r.Results[0].InReach) != 2 {
		t.Fatalf("results %+v", r.Results)
	}
	if h := r.Results[0].InReach[0]; h.PublicKey != near1_1808.Key || h.Name != "near-11km" || *h.Km != 11.1 {
		t.Fatalf("holder %+v", h)
	}
	// Empty lists are [] (never null), for another site's parser.
	w = e.get(t, "/api/prefix/check?prefix=1234&at=56,10")
	for _, f := range []string{`"in_reach":[]`, `"outside":[]`, `"not_judged":[]`, `"nearest_same_km":null`} {
		if !strings.Contains(w.Body.String(), f) {
			t.Fatalf("missing %s in %s", f, w.Body.String())
		}
	}
	// key= answers 1, 2 and 3 bytes and leaves the key itself out.
	w = e.get(t, "/api/prefix/check?key="+strings.ToUpper(near1_1808.Key)+"&at=56,10")
	decodeStrict1808(t, w.Body.Bytes(), &r)
	if len(r.Results) != 3 || r.Results[0].Bytes != 1 || r.Results[2].Prefix != "AA0000" {
		t.Fatalf("key results %+v", r.Results)
	}
	if got := holderNames1808(r.Results[0].InReach); len(got) != 1 || got[0] != "near-33km" {
		t.Fatalf("key left in its own holders: %v", got)
	}
	if r.Results[1].Status != "free" || r.Results[1].FirstByteFree {
		t.Fatalf("AA00 without itself %+v", r.Results[1])
	}
}

func TestPrefixPlaces1808(t *testing.T) {
	a := key1808("A1", "1")
	b := key1808("B1", "1")
	c := key1808("C1", "1")
	rows := append(baseRows1808(),
		row1808{pk: a, name: "picked", role: "repeater", lat: 56.0, lon: 10.0, seen: time.Now()},
		row1808{pk: b, name: "heard", role: "repeater", lat: 59.5, lon: 10.0, seen: time.Now()},
		row1808{pk: c, name: "picked-nopos", role: "repeater", seen: time.Now()},
	)
	e := newEnv1808(t, nil, rows, []GraphEdge{{Source: a, Target: b}, {Source: c, Target: b}})
	var r PrefixCheckResponse
	w := e.get(t, "/api/prefix/check?prefix=B1&near="+strings.ToUpper(a))
	decodeStrict1808(t, w.Body.Bytes(), &r)
	if r.Place.Kind != "node" || r.Place.Name != "picked" || *r.Place.Lat != 56.0 || !r.Rule.Neighbours {
		t.Fatalf("node place %+v %+v", r.Place, r.Rule)
	}
	if len(r.Results[0].InReach) != 1 || r.Results[0].InReach[0].Why != "neighbours" {
		t.Fatalf("heard neighbour %+v", r.Results[0])
	}
	// A picked node without a position: null point, reach ignored.
	w = e.get(t, "/api/prefix/check?prefix=AA&near="+c)
	decodeStrict1808(t, w.Body.Bytes(), &r)
	if r.Place.Lat != nil || r.Place.Lon != nil || r.Results[0].Status != "not_judged" {
		t.Fatalf("no-position node %+v %+v", r.Place, r.Results[0])
	}
	// postnr and kommune from DAGI label points.
	w = e.get(t, "/api/prefix/suggest?postnr=8000&count=0")
	var s PrefixSuggestResponse
	decodeStrict1808(t, w.Body.Bytes(), &s)
	if s.Place.Kind != "postnr" || s.Place.Code != "8000" || s.Place.Name == "" || *s.Place.Lat < 56.0 || *s.Place.Lat > 56.3 {
		t.Fatalf("postnr place %+v", s.Place)
	}
	w = e.get(t, "/api/prefix/suggest?kommune=0751&count=0")
	decodeStrict1808(t, w.Body.Bytes(), &s)
	if s.Place.Kind != "kommune" || s.Place.Code != "0751" || s.Place.Name == "" || *s.Place.Lat < 55.9 || *s.Place.Lat > 56.4 {
		t.Fatalf("kommune place %+v", s.Place)
	}
	// 3 decimals in and out.
	if lat := *s.Place.Lat * 1000; lat != float64(int64(lat)) {
		t.Fatalf("not rounded to 3 decimals: %v", *s.Place.Lat)
	}
}

func TestPrefixErrors1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	long := strings.Repeat("ab", 64) // 128 hex: the length of a private key
	cases := []struct {
		url    string
		status int
		code   string
	}{
		{"/api/prefix/suggest", 400, "place_missing"},
		{"/api/prefix/suggest?at=56,10&postnr=8000", 400, "place_ambiguous"},
		{"/api/prefix/suggest?at=0,0", 400, "bad_point"},
		{"/api/prefix/suggest?at=91,10", 400, "bad_point"},
		{"/api/prefix/suggest?at=abc", 400, "bad_point"},
		{"/api/prefix/suggest?at=1e3,2", 400, "bad_point"},
		{"/api/prefix/suggest?at=56,10&reach=0", 400, "bad_reach"},
		{"/api/prefix/suggest?at=56,10&reach=201", 400, "bad_reach"},
		{"/api/prefix/suggest?at=56,10&reach=x", 400, "bad_reach"},
		{"/api/prefix/suggest?at=56,10&bytes=4", 400, "bad_bytes"},
		{"/api/prefix/suggest?at=56,10&count=11", 400, "bad_count"},
		{"/api/prefix/suggest?at=56,10&count=-1", 400, "bad_count"},
		{"/api/prefix/suggest?at=56,10&keep=zz", 400, "bad_prefix"},
		{"/api/prefix/check?at=56,10", 400, "bad_prefix"},
		{"/api/prefix/check?at=56,10&prefix=ABC", 400, "bad_prefix"},
		{"/api/prefix/check?at=56,10&prefix=ABCDEF01", 400, "bad_prefix"},
		{"/api/prefix/check?at=56,10&prefix=AB&key=" + key1808("AB", ""), 400, "bad_prefix"},
		{"/api/prefix/check?at=56,10&key=abcd", 400, "bad_prefix"},
		{"/api/prefix/check?at=56,10&key=" + long, 400, "private_key_refused"},
		{"/api/prefix/check?at=56,10&prefix=" + long, 400, "private_key_refused"},
		{"/api/prefix/check?at=56,10&prefix=" + strings.Repeat("a", 65), 400, "private_key_refused"},
		{"/api/prefix/suggest?near=" + long, 400, "private_key_refused"},
		{"/api/prefix/suggest?at=56,10&keep=" + long, 400, "private_key_refused"},
		// A repeated parameter is refused when any of its values is too
		// long, not only the first (PR#2079 review F5).
		{"/api/prefix/check?at=56,10&key=" + key1808("AB", "") + "&key=" + long, 400, "private_key_refused"},
		{"/api/prefix/check?at=56,10&prefix=AB&prefix=" + long, 400, "private_key_refused"},
		{"/api/prefix/suggest?near=" + key1808("AB", "") + "&near=" + long, 400, "private_key_refused"},
		{"/api/prefix/suggest?at=56,10&keep=AB&keep=" + long, 400, "private_key_refused"},
		{"/api/prefix/suggest?near=abcd", 400, "bad_node"},
		{"/api/prefix/suggest?postnr=80001", 400, "bad_place"},
		{"/api/prefix/suggest?postnr=0001", 404, "place_unknown"},
		{"/api/prefix/suggest?kommune=9999", 404, "place_unknown"},
		{"/api/prefix/suggest?near=" + key1808("77", "7"), 404, "node_unknown"},
	}
	for _, c := range cases {
		w := e.get(t, c.url)
		var body PrefixAPIError
		decodeStrict1808(t, w.Body.Bytes(), &body)
		if w.Code != c.status || body.Code != c.code || body.Error == "" {
			t.Errorf("%s: %d %+v, want %d %s", c.url, w.Code, body, c.status, c.code)
		}
		// The message never echoes what was sent.
		if strings.Contains(w.Body.String(), long[:20]) {
			t.Errorf("%s: the answer echoes the input", c.url)
		}
	}
	// The private-key refusal tells the caller what to send instead.
	w := e.get(t, "/api/prefix/check?at=56,10&key="+long)
	if !strings.Contains(w.Body.String(), "public key") {
		t.Fatalf("refusal text: %s", w.Body.String())
	}

	// DAGI off: postnr and kommune are not supported.
	off := false
	e2 := newEnv1808(t, &Config{Port: 3000, Dagi: &DagiConfig{Enabled: &off}}, baseRows1808(), nil)
	for _, u := range []string{"/api/prefix/suggest?postnr=8000", "/api/prefix/check?prefix=AA&kommune=0751"} {
		w := e2.get(t, u)
		if w.Code != 400 || !strings.Contains(w.Body.String(), `"place_kind_unsupported"`) {
			t.Errorf("%s with DAGI off: %d %s", u, w.Code, w.Body.String())
		}
	}

	// No node snapshot: 503 not_ready.
	e.srv.store = nil
	w = e.get(t, "/api/prefix/suggest?at=56,10")
	if w.Code != 503 || !strings.Contains(w.Body.String(), `"not_ready"`) {
		t.Fatalf("no store: %d %s", w.Code, w.Body.String())
	}

	// Disabled: 404.
	e3 := newEnv1808(t, &Config{Port: 3000, PrefixAPI: &PrefixAPIConfig{Enabled: false, PerMinute: 60, GlobalPerMinute: 1200, DefaultReachKm: 50, InactiveDays: 30, MaxCount: 10}}, nil, nil)
	if w := e3.get(t, "/api/prefix/suggest?at=56,10"); w.Code != 404 || !strings.Contains(w.Body.String(), `"disabled"`) {
		t.Fatalf("disabled: %d %s", w.Code, w.Body.String())
	}
}

// Option B: the answer for a hidden repeater's prefix is the same at every
// place, and moving it (or removing its position) changes no answer.
func TestPrefixHiddenCannotBeLocated1808(t *testing.T) {
	hiddenKey := key1808("5A2E", "7")
	for _, how := range []string{"blacklist", "name"} {
		t.Run(how, func(t *testing.T) {
			mk := func(lat, lon interface{}) *env1808 {
				cfg := &Config{Port: 3000}
				name := "secret"
				if how == "blacklist" {
					cfg.NodeBlacklist = []string{hiddenKey}
				} else {
					cfg.HiddenNamePrefixes = []string{"🚫"}
					name = "🚫 secret"
				}
				rows := append(baseRows1808(), row1808{pk: hiddenKey, name: name, role: "repeater", lat: lat, lon: lon, seen: time.Now()})
				// A neighbour edge to the hidden repeater must give nothing away either.
				return newEnv1808(t, cfg, rows, []GraphEdge{{Source: near1_1808.Key, Target: hiddenKey}, {Source: hiddenKey, Target: far2_1808.Key}})
			}
			e1 := mk(56.2, 10.2)
			e2 := mk(55.0, 12.5)
			e3 := mk(nil, nil)
			var first []byte
			n := 0
			for i := 0; i < 20; i++ {
				for j := 0; j < 20; j++ {
					at := fmt.Sprintf("%.3f,%.3f", 55.7+float64(i)*0.05, 9.7+float64(j)*0.05)
					w := e1.get(t, "/api/prefix/check?prefix=5A2E&at="+at)
					if w.Code != 200 {
						t.Fatalf("%s: %d %s", at, w.Code, w.Body.String())
					}
					var r PrefixCheckResponse
					decodeStrict1808(t, w.Body.Bytes(), &r)
					res, _ := json.Marshal(r.Results[0])
					if first == nil {
						first = res
					} else if !bytes.Equal(first, res) {
						t.Fatalf("answer for the hidden prefix differs at %s:\n%s\n%s", at, first, res)
					}
					if r.Results[0].Status != "not_judged" {
						t.Fatalf("hidden prefix at %s: %s", at, r.Results[0].Status)
					}
					for _, u := range []string{
						"/api/prefix/check?prefix=5A2E&at=" + at,
						"/api/prefix/check?prefix=5A&at=" + at,
						"/api/prefix/check?key=" + key1808("5A2E11", "3") + "&at=" + at,
						"/api/prefix/suggest?count=0&bytes=1&at=" + at,
						"/api/prefix/suggest?count=0&bytes=2&at=" + at + "&reach=10",
						"/api/prefix/suggest?count=0&bytes=3&at=" + at,
					} {
						b1, b2, b3 := e1.get(t, u).Body.String(), e2.get(t, u).Body.String(), e3.get(t, u).Body.String()
						if b1 != b2 || b1 != b3 {
							t.Fatalf("%s depends on where the hidden repeater is:\n%s\n%s\n%s", u, b1, b2, b3)
						}
						if strings.Contains(b1, hiddenKey) || strings.Contains(b1, "secret") {
							t.Fatalf("%s names the hidden repeater: %s", u, b1)
						}
						n++
					}
				}
			}
			if n != 2400 {
				t.Fatalf("%d comparisons", n)
			}
			// near=<hidden key> answers exactly like an unknown key.
			for _, path := range []string{"/api/prefix/suggest?near=", "/api/prefix/check?prefix=AA&near="} {
				wh, wu := e1.get(t, path+hiddenKey), e1.get(t, path+key1808("5A2E", "9"))
				if wh.Code != wu.Code || wh.Body.String() != wu.Body.String() || wh.Code != 404 {
					t.Fatalf("near=hidden %d %s vs unknown %d %s", wh.Code, wh.Body.String(), wu.Code, wu.Body.String())
				}
			}
			// key=<hidden key> answers like any key with the same prefixes.
			a := e1.get(t, "/api/prefix/check?at=56,10&key="+hiddenKey).Body.String()
			b := e1.get(t, "/api/prefix/check?at=56,10&key="+key1808("5A2E77", "1")).Body.String()
			if a != b {
				t.Fatalf("key=hidden differs:\n%s\n%s", a, b)
			}
			// near a public node: two hops never pass through the hidden one.
			w := e1.get(t, "/api/prefix/check?prefix=BB&near="+near1_1808.Key)
			var r PrefixCheckResponse
			decodeStrict1808(t, w.Body.Bytes(), &r)
			if r.Results[0].Status != "free" {
				t.Fatalf("two hops through the hidden repeater: %+v", r.Results[0])
			}
		})
	}
}

// When a node is hidden or shown, the next answer follows (the index and
// the cache are keyed by the visibility generations).
func TestPrefixFollowsVisibility1808(t *testing.T) {
	cfg := &Config{Port: 3000}
	e := newEnv1808(t, cfg, baseRows1808(), nil)
	u := "/api/prefix/check?prefix=AA00&at=56,10"
	if s := checkStatus1808(t, e, u); s != "taken" {
		t.Fatalf("before: %s", s)
	}
	cfg.SetNodeBlacklist([]string{near1_1808.Key})
	if s := checkStatus1808(t, e, u); s != "not_judged" {
		t.Fatalf("after hiding: %s", s)
	}
	cfg.SetNodeBlacklist(nil)
	if s := checkStatus1808(t, e, u); s != "taken" {
		t.Fatalf("after showing again: %s", s)
	}
}

func checkStatus1808(t *testing.T, e *env1808, u string) string {
	t.Helper()
	var r PrefixCheckResponse
	decodeStrict1808(t, e.get(t, u).Body.Bytes(), &r)
	return r.Results[0].Status
}

// The index follows the hidden KEY set, not every new hidden snapshot:
// each poll tick republishes the snapshot (a higher maxTxID) and must not
// rebuild the index or empty the answer cache.
func TestPrefixIndexKeepsAcrossHiddenRepublish1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	u := "/api/prefix/suggest?count=0&at=56,10"
	e.get(t, u)
	_, gen1, _ := e.srv.prefixIndexNow()
	if snap := e.srv.store.hiddenSnap.Load(); snap != nil {
		next := *snap
		next.maxTxID++
		e.srv.store.hiddenSnap.Store(&next)
	} else {
		e.srv.store.hiddenSnap.Store(&hiddenIdentitySnapshot{maxTxID: 1})
	}
	e.get(t, u)
	_, gen2, _ := e.srv.prefixIndexNow()
	if gen1 != gen2 || e.srv.prefix.cache.len() != 1 {
		t.Fatalf("republished snapshot rebuilt the index: gen %d -> %d, cache %d", gen1, gen2, e.srv.prefix.cache.len())
	}
	// A new hidden key set does rebuild.
	snap := *e.srv.store.hiddenSnap.Load()
	snap.keyEpoch++
	e.srv.store.hiddenSnap.Store(&snap)
	if _, gen3, _ := e.srv.prefixIndexNow(); gen3 == gen2 {
		t.Fatal("a new hidden key set kept the old index")
	}
}

// An archived repeater row never stands in for a key that is active now
// with another role.
func TestPrefixArchivedRowOfActiveKey1808(t *testing.T) {
	k := key1808("3E01", "1")
	rows := []row1808{
		{pk: k, name: "now-a-companion", role: "companion", lat: 56.05, lon: 10.0, seen: time.Now()},
		{pk: k, name: "old-repeater", role: "repeater", lat: 56.05, lon: 10.0, seen: time.Now().Add(-2 * 24 * time.Hour), inactive: true},
	}
	e := newEnv1808(t, nil, rows, nil)
	if got := checkStatus1808(t, e, "/api/prefix/check?prefix=3E01&at=56,10"); got != "free" {
		t.Fatalf("archived row of an active companion counted: %s", got)
	}
	if w := e.get(t, "/api/prefix/suggest?near="+k); w.Code != 404 {
		t.Fatalf("near= the archived row: %d", w.Code)
	}
}

// Question 2: archived repeaters seen within prefixApi.inactiveDays block.
func TestPrefixInactiveRepeaters1808(t *testing.T) {
	day := 24 * time.Hour
	rows := []row1808{
		{pk: key1808("3A01", "1"), name: "archived-5d", role: "repeater", lat: 56.05, lon: 10.0, seen: time.Now().Add(-5 * day), inactive: true},
		{pk: key1808("3B01", "1"), name: "archived-6m", role: "repeater", lat: 56.05, lon: 10.0, seen: time.Now().Add(-180 * day), inactive: true},
		{pk: key1808("3C01", "1"), name: "archived-companion", role: "companion", lat: 56.05, lon: 10.0, seen: time.Now().Add(-day), inactive: true},
		{pk: key1808("3D01", "1"), name: "archived-nopos", role: "repeater", seen: time.Now().Add(-2 * day), inactive: true},
	}
	e := newEnv1808(t, nil, rows, nil)
	want := map[string]string{"3A01": "taken", "3B01": "free", "3C01": "free", "3D01": "not_judged"}
	for p, s := range want {
		if got := checkStatus1808(t, e, "/api/prefix/check?prefix="+p+"&at=56,10"); got != s {
			t.Errorf("%s: %s, want %s", p, got, s)
		}
	}
	cfg := &Config{Port: 3000, PrefixAPI: &PrefixAPIConfig{Enabled: true, PerMinute: 60, GlobalPerMinute: 1200, DefaultReachKm: 50, InactiveDays: 3, MaxCount: 10}}
	e = newEnv1808(t, cfg, rows, nil)
	if got := checkStatus1808(t, e, "/api/prefix/check?prefix=3A01&at=56,10"); got != "free" {
		t.Fatalf("inactiveDays 3: %s", got)
	}
}

// Both limits: per address, and one global budget that holds when a local
// proxy hides who the callers are.
func TestPrefixRateLimits1808(t *testing.T) {
	cfg := &Config{Port: 3000, PrefixAPI: &PrefixAPIConfig{Enabled: true, PerMinute: 3, GlobalPerMinute: 5, DefaultReachKm: 50, InactiveDays: 30, MaxCount: 10}}
	e := newEnv1808(t, cfg, baseRows1808(), nil)
	u := "/api/prefix/check?prefix=AA&at=56,10"
	for i := 0; i < 3; i++ {
		if w := e.getFrom(t, u, "203.0.113.1:1"); w.Code != 200 {
			t.Fatalf("request %d: %d", i, w.Code)
		}
	}
	w := e.getFrom(t, u, "203.0.113.1:1")
	if w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatalf("4th from one address: %d %v", w.Code, w.Header())
	}
	// Another address has its own budget, until the global one runs out.
	if w := e.getFrom(t, u, "203.0.113.2:1"); w.Code != 200 {
		t.Fatalf("other address: %d", w.Code)
	}
	if w := e.getFrom(t, u, "203.0.113.3:1"); w.Code != 200 {
		t.Fatalf("third address: %d", w.Code)
	}
	w = e.getFrom(t, u, "203.0.113.4:1")
	if w.Code != 429 || w.Header().Get("Retry-After") == "" || !strings.Contains(w.Body.String(), `"rate_limited"`) {
		t.Fatalf("global budget: %d %s", w.Code, w.Body.String())
	}
	// Behind an untrusted local proxy the per-address limit is off; the
	// global budget still holds.
	cfg2 := &Config{Port: 3000, PrefixAPI: &PrefixAPIConfig{Enabled: true, PerMinute: 1, GlobalPerMinute: 4, DefaultReachKm: 50, InactiveDays: 30, MaxCount: 10}}
	e2 := newEnv1808(t, cfg2, baseRows1808(), nil)
	for i := 0; i < 4; i++ {
		if w := e2.getFrom(t, u, "127.0.0.1:1"); w.Code != 200 {
			t.Fatalf("local %d: %d", i, w.Code)
		}
	}
	if w := e2.getFrom(t, u, "127.0.0.1:1"); w.Code != 429 {
		t.Fatalf("local past the global budget: %d", w.Code)
	}
	// A refusal by the global budget gives the address its charge back
	// (PR#2079 review F6): once the global budget has room again, the
	// refused address still has all 3 of its own.
	if e.srv.prefix.perIP.rejected.Load() != 1 {
		t.Fatalf("per-address refusals %d", e.srv.prefix.perIP.rejected.Load())
	}
	e.srv.prefix.global = newKeyedRateLimiter(100, time.Minute)
	for i := 0; i < 3; i++ {
		if w := e.getFrom(t, u, "203.0.113.4:1"); w.Code != 200 {
			t.Fatalf("refused address, request %d after the global refusal: %d (charge not refunded)", i, w.Code)
		}
	}
	if w := e.getFrom(t, u, "203.0.113.4:1"); w.Code != 429 {
		t.Fatalf("refused address past its own budget: %d", w.Code)
	}
}

func TestPrefixCORS1808(t *testing.T) {
	cfg := &Config{Port: 3000, CORSAllowedOrigins: []string{"https://guide.example"}}
	e := newEnv1808(t, cfg, baseRows1808(), nil)
	do := func(method, origin string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/api/prefix/suggest?at=56,10", nil)
		req.RemoteAddr = "203.0.113.9:1"
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if method == http.MethodOptions {
			req.Header.Set("Access-Control-Request-Method", "GET")
		}
		w := httptest.NewRecorder()
		e.router.ServeHTTP(w, req)
		return w
	}
	if w := do("GET", "https://guide.example"); w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != "https://guide.example" {
		t.Fatalf("listed origin: %d %v", w.Code, w.Header())
	}
	if w := do("GET", "https://other.example"); w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("unlisted origin got CORS headers: %v", w.Header())
	}
	w := do(http.MethodOptions, "https://guide.example")
	if w.Code >= 300 || strings.Contains(w.Header().Get("Access-Control-Allow-Methods"), "POST") || !strings.Contains(w.Header().Get("Access-Control-Allow-Methods"), "GET") {
		t.Fatalf("preflight: %d %v", w.Code, w.Header())
	}
	if w := do("POST", "https://guide.example"); w.Code != 405 {
		t.Fatalf("POST: %d", w.Code)
	}
	// Empty list: no CORS headers at all.
	e2 := newEnv1808(t, nil, baseRows1808(), nil)
	e = e2
	if w := do("GET", "https://guide.example"); w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("empty list sent CORS headers: %v", w.Header())
	}
}

func TestPrefixAPIConfig1808(t *testing.T) {
	def := (*Config)(nil).prefixAPIConfig()
	if def != (PrefixAPIConfig{Enabled: true, PerMinute: 60, GlobalPerMinute: 1200, DefaultReachKm: 50, InactiveDays: 30, MaxCount: 10}) {
		t.Fatalf("defaults %+v", def)
	}
	cfg, err := loadConfigFromBytes1808(t, `{"prefixApi": {"enabled": false, "perMinute": 5, "globalPerMinute": 50, "defaultReachKm": 30, "inactiveDays": 7, "maxCount": 3}}`)
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.prefixAPIConfig(); got != (PrefixAPIConfig{Enabled: false, PerMinute: 5, GlobalPerMinute: 50, DefaultReachKm: 30, InactiveDays: 7, MaxCount: 3}) {
		t.Fatalf("read %+v", got)
	}
	// Bad values keep their defaults.
	cfg, err = loadConfigFromBytes1808(t, `{"prefixApi": {"perMinute": -1, "defaultReachKm": 0, "inactiveDays": 1.5, "maxCount": 11, "enabled": "yes"}}`)
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.prefixAPIConfig(); got != def {
		t.Fatalf("bad values %+v", got)
	}
	// The default reach never exceeds the site limit.
	deg := 0.2
	cfg = &Config{MaxHopDist: &deg}
	if r := prefixDefaultReach(cfg.prefixAPIConfig().DefaultReachKm, cfg.MaxHopDist); r != 22 {
		t.Fatalf("default reach under a 22 km site limit: %d", r)
	}
	// config.example.json documents every key.
	doc := loadExampleConfig1738(t)
	var keys []string
	structKeys1738(doc, reflect.TypeOf(PrefixAPIConfig{}), "prefixApi", &keys)
	if len(keys) != 6 {
		t.Fatalf("keys %v", keys)
	}
	for _, k := range keys {
		if _, ok := exampleAt(doc, k); !ok {
			t.Errorf("config.example.json lacks %s", k)
		}
	}
	if _, ok := exampleAt(doc, "prefixApi._comment"); !ok {
		t.Error("config.example.json: prefixApi has no _comment")
	}
}

func TestPrefixOpenAPI1808(t *testing.T) {
	routes := routeDescriptions()
	for _, r := range []string{"GET /api/prefix/suggest", "GET /api/prefix/check"} {
		m, ok := routes[r]
		if !ok {
			t.Fatalf("%s not documented", r)
		}
		if m.Response == nil || len(m.QueryParams) < 6 || !strings.Contains(m.Description, "private key") {
			t.Errorf("%s: incomplete meta", r)
		}
	}
	schemas := componentSchemas()
	for _, n := range []string{"PrefixSuggestResponse", "PrefixCheckResponse", "PrefixHolder", "PrefixApiError"} {
		if schemas[n] == nil {
			t.Errorf("schema %s missing", n)
		}
	}
}

// The answer cache is bounded.
func TestPrefixCacheBounded1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	for i := 0; i < prefixCacheMax+200; i++ {
		u := fmt.Sprintf("/api/prefix/suggest?count=0&at=%.3f,10", 50+float64(i)*0.001)
		if w := e.get(t, u); w.Code != 200 {
			t.Fatalf("%d", w.Code)
		}
	}
	if n := e.srv.prefix.cache.len(); n != prefixCacheMax {
		t.Fatalf("cache holds %d, limit %d", n, prefixCacheMax)
	}
}

func loadConfigFromBytes1808(t *testing.T, body string) (*Config, error) {
	t.Helper()
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", body)
	return LoadConfig(dir)
}

// The openapi schemas list exactly the JSON fields of the v1 structs.
func TestPrefixOpenAPISchemasMatchStructs1808(t *testing.T) {
	types := map[string]reflect.Type{
		"PrefixApiError": reflect.TypeOf(PrefixAPIError{}), "PrefixPlace": reflect.TypeOf(PrefixPlace{}),
		"PrefixRule": reflect.TypeOf(PrefixRule{}), "PrefixCounts": reflect.TypeOf(PrefixCounts{}),
		"PrefixFirstBytes": reflect.TypeOf(PrefixFirstBytes{}), "PrefixFree": reflect.TypeOf(PrefixFree{}),
		"PrefixHolder": reflect.TypeOf(PrefixHolder{}), "PrefixSuggestion": reflect.TypeOf(PrefixSuggestion{}),
		"PrefixSuggestResponse": reflect.TypeOf(PrefixSuggestResponse{}), "PrefixCheckResult": reflect.TypeOf(PrefixCheckResult{}),
		"PrefixCheckResponse": reflect.TypeOf(PrefixCheckResponse{}),
	}
	schemas := prefixAPISchemas()
	if len(schemas) != len(types) {
		t.Fatalf("%d schemas for %d structs", len(schemas), len(types))
	}
	for name, typ := range types {
		sc := schemas[name]
		if sc == nil {
			t.Fatalf("no schema %s", name)
		}
		var fields []string
		for i := 0; i < typ.NumField(); i++ {
			fields = append(fields, strings.Split(typ.Field(i).Tag.Get("json"), ",")[0])
		}
		if len(fields) != len(sc.Properties) {
			t.Errorf("%s: fields %v, schema has %d properties", name, fields, len(sc.Properties))
		}
		for _, f := range fields {
			if sc.Properties[f] == nil {
				t.Errorf("%s: schema lacks %s", name, f)
			}
		}
	}
}

// near= measures from the picked repeater's position as the node list has
// it, as the Prefix Tool does (analytics.js activePlace, Number(n.lat));
// only the echoed place.lat/lon is rounded to 3 decimals (PR#2079 review
// F1). The rounded point 55.676,12.568 lies ~45 m south-west of the node,
// enough to move these two repeaters across a 10 km reach.
func TestPrefixNearMeasuresFromRawPosition1808(t *testing.T) {
	picked := key1808("C0", "1")
	in := key1808("D1", "1")  // 9.958 km from the node, 10.002 km from the rounded point
	out := key1808("E1", "1") // 10.002 km from the node, 9.958 km from the rounded point
	rows := []row1808{
		{pk: picked, name: "picked", role: "repeater", lat: 55.6764, lon: 12.5684, seen: time.Now()},
		{pk: in, name: "north", role: "repeater", lat: 55.76595, lon: 12.5690, seen: time.Now()},
		{pk: out, name: "south", role: "repeater", lat: 55.58645, lon: 12.5678, seen: time.Now()},
	}
	e := newEnv1808(t, nil, rows, nil)
	var r PrefixCheckResponse
	decodeStrict1808(t, e.get(t, "/api/prefix/check?prefix=D1&reach=10&near="+picked).Body.Bytes(), &r)
	if *r.Place.Lat != 55.676 || *r.Place.Lon != 12.568 {
		t.Fatalf("echoed place not rounded to 3 decimals: %v,%v", *r.Place.Lat, *r.Place.Lon)
	}
	if res := r.Results[0]; res.Status != "taken" || len(res.InReach) != 1 || res.InReach[0].PublicKey != in || *res.InReach[0].Km != 10.0 {
		t.Fatalf("D1 at 9.958 km from the node, reach 10: %+v", res)
	}
	decodeStrict1808(t, e.get(t, "/api/prefix/check?prefix=E1&reach=10&near="+picked).Body.Bytes(), &r)
	if res := r.Results[0]; res.Status != "free" || res.OutsideTotal != 1 || res.Outside[0].PublicKey != out {
		t.Fatalf("E1 at 10.002 km from the node, reach 10: %+v", res)
	}
	if r.Counts != (PrefixCounts{InReach: 2, Outside: 1}) {
		t.Fatalf("counts %+v", r.Counts)
	}
	// keep= follows the same rule: the colliding D1 is never kept, E1 is.
	var s PrefixSuggestResponse
	decodeStrict1808(t, e.get(t, "/api/prefix/suggest?bytes=1&count=1&reach=10&keep=D1&near="+picked).Body.Bytes(), &s)
	if len(s.Suggestions) != 1 || s.Suggestions[0].Prefix == "D1" {
		t.Fatalf("a taken D1 kept: %+v", s.Suggestions)
	}
	decodeStrict1808(t, e.get(t, "/api/prefix/suggest?bytes=1&count=1&reach=10&keep=E1&near="+picked).Body.Bytes(), &s)
	if len(s.Suggestions) != 1 || s.Suggestions[0].Prefix != "E1" {
		t.Fatalf("a free E1 not kept: %+v", s.Suggestions)
	}
}

// An unclean /api/prefix/ path is refused, not redirected (PR#2079 review
// F3): mux answers //api/prefix/check?key=… with a 301 whose Location
// carries the query, private key and all, before the handler can refuse
// it. Other routes keep mux's redirect.
func TestPrefixUncleanPathRefused1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	h := wrapHTTPHandler(e.cfg, e.srv.store, e.router, nil)
	long := strings.Repeat("ab", 64)
	for _, u := range []string{
		"//api/prefix/check?key=" + long,
		"/api/./prefix/check?at=56,10&key=" + long,
		"/api/prefix/../prefix/check?at=56,10&key=" + long,
		"/api//prefix/suggest?at=56.0004,10.0004",
		"/api/Prefix/./check?key=" + long,
		"/x/../api/prefix/suggest?at=56,10",
	} {
		req := httptest.NewRequest("GET", u, nil)
		req.RemoteAddr = "203.0.113.7:4000"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		var body PrefixAPIError
		decodeStrict1808(t, w.Body.Bytes(), &body)
		if w.Code != 400 || body.Code != "bad_path" || w.Header().Get("Location") != "" {
			t.Errorf("%s: %d %+v Location %q", u, w.Code, body, w.Header().Get("Location"))
		}
		if strings.Contains(w.Body.String(), long[:16]) || strings.Contains(w.Body.String(), "56") {
			t.Errorf("%s: the answer echoes the input: %s", u, w.Body.String())
		}
	}
	// Clean paths are served; other unclean paths keep mux's redirect.
	if w := e.get(t, "/api/prefix/check?at=56,10&prefix=AA"); w.Code != 200 {
		t.Fatalf("clean path: %d", w.Code)
	}
	req := httptest.NewRequest("GET", "//api/nodes?search=x", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusMovedPermanently || w.Header().Get("Location") != "/api/nodes?search=x" {
		t.Fatalf("other routes: %d %q", w.Code, w.Header().Get("Location"))
	}
}

// geo_filter reaches the index through the route (PR#2079 review F4): a
// repeater the node list leaves out by geo_filter blocks its prefix by
// distance but is never named, placed or a near= place; with
// geoFilterExemptNodeList the node list shows it, and so does the answer.
func TestPrefixGeoFilterWiring1808(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	home := key1808("AB", "1")
	abroad := key1808("6B11", "8")
	rows := []row1808{
		{pk: home, name: "home", role: "repeater", lat: 56.5, lon: 10.0, seen: time.Now()},
		{pk: abroad, name: "abroad", role: "repeater", lat: 57.2, lon: 10.0, seen: time.Now()},
	}
	gf := &GeoFilterConfig{LatMin: f(55), LatMax: f(57), LonMin: f(9), LonMax: f(11)}
	e := newEnv1808(t, &Config{Port: 3000, GeoFilter: gf}, rows, nil)
	var r PrefixCheckResponse
	decodeStrict1808(t, e.get(t, "/api/prefix/check?prefix=6B11&at=57.0,10.0&reach=60").Body.Bytes(), &r)
	if res := r.Results[0]; res.Status != "taken" || len(res.InReach) != 0 || res.NearestSameKm != nil {
		t.Fatalf("outside geo_filter, in reach: %+v", res)
	}
	if r.Counts.InReach != 2 {
		t.Fatalf("counts %+v", r.Counts)
	}
	decodeStrict1808(t, e.get(t, "/api/prefix/check?prefix=6B11&at=56.0,10.0&reach=10").Body.Bytes(), &r)
	if res := r.Results[0]; res.Status != "free" || res.OutsideTotal != 0 || len(res.Outside) != 0 || res.NearestSameKm != nil {
		t.Fatalf("outside geo_filter, beyond reach: %+v", res)
	}
	if w := e.get(t, "/api/prefix/suggest?near="+abroad); w.Code != 404 || !strings.Contains(w.Body.String(), `"node_unknown"`) {
		t.Fatalf("near= outside geo_filter: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(e.get(t, "/api/prefix/check?key="+abroad+"&at=57.0,10.0").Body.String(), "abroad") {
		t.Fatal("a repeater outside geo_filter is named")
	}

	// geoFilterExemptNodeList: the node list shows it, so the answer does.
	e2 := newEnv1808(t, &Config{Port: 3000, GeoFilter: gf, GeoFilterExemptNodeList: true}, rows, nil)
	decodeStrict1808(t, e2.get(t, "/api/prefix/check?prefix=6B11&at=57.0,10.0&reach=60").Body.Bytes(), &r)
	if res := r.Results[0]; res.Status != "taken" || len(res.InReach) != 1 || res.InReach[0].Name != "abroad" {
		t.Fatalf("exempt node list: %+v", res)
	}
	if w := e2.get(t, "/api/prefix/suggest?near="+abroad); w.Code != 200 {
		t.Fatalf("near= with an exempt node list: %d", w.Code)
	}
}
