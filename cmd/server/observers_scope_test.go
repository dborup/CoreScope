package main

// #1217 M1: GET /api/observers takes the node list's scope params (area,
// kommune, landsdel, dkregion, postnr) and keeps an observer iff its own
// node is in the scope, by the same member sets /api/nodes filters with.
// A filtered request reads the cached default entry and filters a copy: no
// new cache entry, no rebuild, the cached entry is never changed.

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http/httptest"
	"net/url"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/geofilter"
)

// k1217 is a full lowercase key from an 8-character prefix.
func k1217(prefix8 string) string { return prefix8 + strings.Repeat("0", 56) }

var (
	ob1217Holstebro = k1217("1217a001")                  // Vestjylland, inside T1217
	ob1217Viborg    = k1217("1217a002")                  // Vestjylland, near its east edge
	ob1217Randers   = k1217("1217a003")                  // Østjylland
	ob1217Aarhus    = k1217("1217a004")                  // Østjylland, 8000
	ob1217NoRow     = k1217("1217a005")                  // no node row at all
	ob1217Approx    = k1217("1217a006")                  // #1122 approximate (8000), no node position
	ob1217Upper     = strings.ToUpper(k1217("1217a007")) // stored upper-case; node row lower-case, Struer
	nb1217Aarhus1   = k1217("1217b001")
	nb1217Aarhus2   = k1217("1217b002")
	nb1217Holst     = k1217("1217b003") // the Holstebro observer's one neighbour
)

const (
	ld1217Vest = "218544" // Vestjylland
	ld1217Oest = "218546" // Østjylland
)

// t1217Area is a small box around Holstebro (not Struer, not Viborg).
var t1217Area = AreaEntry{Label: "T1217 Holstebro", Polygon: [][2]float64{{56.30, 8.50}, {56.42, 8.50}, {56.42, 8.75}, {56.30, 8.75}}}

type seed1217Node struct {
	pk, name string
	lat, lon interface{}
}

// The observers' own nodes and the neighbours. Positions are checked by
// TestObserversScopeSeedPlaces.
var seed1217Nodes = []seed1217Node{
	{ob1217Holstebro, "Holstebro obs", 56.36, 8.62},
	{ob1217Viborg, "Viborg east obs", 56.45, 9.40},
	{ob1217Randers, "Randers obs", 56.46, 10.04},
	{ob1217Aarhus, "Aarhus obs", 56.1567, 10.2108},
	{strings.ToLower(ob1217Upper), "Struer obs", 56.49, 8.59},
	{nb1217Aarhus1, "Aarhus nb 1", 56.1572, 10.2107},
	{nb1217Aarhus2, "Aarhus nb 2", 56.1550, 10.2050},
	{nb1217Holst, "Holstebro nb", 56.35, 8.60},
}

var seed1217Observers = []struct{ id, name string }{
	{ob1217Holstebro, "Holstebro"},
	{ob1217Viborg, "Viborg"},
	{ob1217Randers, "Randers"},
	{ob1217Aarhus, "Aarhus"},
	{ob1217NoRow, "No row"},
	{ob1217Approx, "Approx"},
	{ob1217Upper, "Upper"},
}

func seed1217(t testing.TB, db *DB) {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339)
	for _, n := range seed1217Nodes {
		op1122Exec(t, db, "INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, ?, ?)", n.pk, n.name, n.lat, n.lon, now, now)
	}
	for _, o := range seed1217Observers {
		op1122Exec(t, db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", o.id, o.name, now, now)
	}
	edge := func(a, b string, count int) {
		op1122Exec(t, db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, ?, ?)", a, b, count, now)
	}
	edge(ob1217Approx, nb1217Aarhus1, 10)
	edge(nb1217Aarhus2, ob1217Approx, 5)
	// The Holstebro observer reports one neighbour (#633 count).
	op1122Exec(t, db, "INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES (?, ?, '', 'active', ?)", ob1217Holstebro, nb1217Holst, now)
}

func t1217Config() *Config {
	return &Config{Port: 3000, Areas: map[string]AreaEntry{"T1217": t1217Area}}
}

// server1217 is a store-backed server over seed1217 with the #1122
// placements computed.
func server1217(t testing.TB, cfg *Config) (*Server, *mux.Router) {
	t.Helper()
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	seed1217(t, db)
	srv := NewServer(db, cfg, NewHub())
	srv.store = NewPacketStore(db, nil)
	srv.store.config = cfg
	srv.store.graph.Store(NewNeighborGraph()) // Load's #1643 invariant: graph first
	if err := srv.store.Load(); err != nil {
		t.Fatal(err)
	}
	if !srv.store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	srv.recomputeObserverPostnummer()
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

func get1217(t testing.TB, router *mux.Router, path string) ObserverListResponse {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if w.Code != 200 {
		t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
	}
	var resp ObserverListResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

func ids1217(resp ObserverListResponse) []string {
	out := []string{}
	for _, o := range resp.Observers {
		out = append(out, o.ID)
	}
	sort.Strings(out)
	return out
}

func sorted1217(ids ...string) []string {
	out := append([]string{}, ids...)
	sort.Strings(out)
	return out
}

func all1217() []string {
	out := []string{}
	for _, o := range seed1217Observers {
		out = append(out, o.id)
	}
	sort.Strings(out)
	return out
}

// The seed's positions are where the tests below assume they are.
func TestObserversScopeSeedPlaces(t *testing.T) {
	idx := dagiTestIndex(t)
	want := map[string]string{
		ob1217Holstebro:              ld1217Vest,
		ob1217Viborg:                 ld1217Vest,
		strings.ToLower(ob1217Upper): ld1217Vest,
		ob1217Randers:                ld1217Oest,
		ob1217Aarhus:                 ld1217Oest,
	}
	for _, n := range seed1217Nodes {
		w, ok := want[n.pk]
		if !ok {
			continue
		}
		if got := dagiCodesOf(idx.Lookup(n.lat.(float64), n.lon.(float64))).landsdel; got != w {
			t.Errorf("%s: landsdel %q, want %q", n.name, got, w)
		}
		inArea := geofilter.PointInPolygon(n.lat.(float64), n.lon.(float64), t1217Area.Polygon)
		if inArea != (n.pk == ob1217Holstebro) {
			t.Errorf("%s: in T1217 = %v", n.name, inArea)
		}
	}
	// The approximate one is placed (8000) and has no position of its own.
	_, router := server1217(t, t1217Config())
	for _, o := range get1217(t, router, "/api/observers").Observers {
		if o.ID == ob1217Approx && (o.ApproxLat == nil || o.Lat != nil) {
			t.Errorf("approx observer not placed as #1122: %+v", o)
		}
	}
}

func TestObserversScopeFilter(t *testing.T) {
	_, router := server1217(t, t1217Config())
	cases := []struct {
		q    string
		want []string
	}{
		{"", all1217()},
		{"landsdel=" + ld1217Vest, sorted1217(ob1217Holstebro, ob1217Viborg, ob1217Upper)},
		{"landsdel=" + ld1217Oest, sorted1217(ob1217Randers, ob1217Aarhus)},
		{"postnr=8000", sorted1217(ob1217Aarhus)}, // not the approximate one placed in 8000
		{"area=T1217", sorted1217(ob1217Holstebro)},
		{"area=T1217&landsdel=" + ld1217Vest, sorted1217(ob1217Holstebro)},
		{"area=T1217&landsdel=" + ld1217Oest, nil}, // intersection, not union
		{"area=NOPE", nil},
		{"kommune=9999", nil},
		{"area=T1217&kommune=9999", nil},
		{"landsdel=&kommune=", all1217()}, // empty params are no filter
	}
	for _, c := range cases {
		path := "/api/observers"
		if c.q != "" {
			path += "?" + c.q
		}
		want := c.want
		if want == nil {
			want = []string{}
		}
		if got := ids1217(get1217(t, router, path)); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v, want %v", c.q, got, want)
		}
	}
}

// A scope param plus any other param takes the uncached build at the end of
// handleObservers (no X-Cache-Age-Seconds): the scope still applies there,
// with the same answer as the cached path.
func TestObserversScopeUncachedPath(t *testing.T) {
	_, router := server1217(t, t1217Config())
	cases := []struct {
		q    string
		want []string
	}{
		{"x=1", all1217()},
		{"landsdel=" + ld1217Vest + "&x=1", sorted1217(ob1217Holstebro, ob1217Viborg, ob1217Upper)},
		{"area=T1217&x=1", sorted1217(ob1217Holstebro)},
		{"area=T1217&landsdel=" + ld1217Oest + "&x=1", []string{}},
		{"kommune=9999&x=1", []string{}},
	}
	for _, c := range cases {
		path := "/api/observers?" + c.q
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		if h := w.Header().Get("X-Cache-Age-Seconds"); h != "" {
			t.Fatalf("%s: served from the cache (X-Cache-Age-Seconds %q), not the uncached build", path, h)
		}
		var resp ObserverListResponse
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if got := ids1217(resp); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, want %v", c.q, got, c.want)
		}
	}
}

// An observer id served upper-case is matched against the lower-case
// member sets.
func TestObserversScopeUpperCaseID(t *testing.T) {
	_, router := server1217(t, t1217Config())
	found := false
	for _, o := range get1217(t, router, "/api/observers?landsdel="+ld1217Vest).Observers {
		if o.ID == ob1217Upper {
			found = true
		}
	}
	if !found {
		t.Errorf("upper-case observer %s missing from its landsdel", ob1217Upper)
	}
	for _, o := range get1217(t, router, "/api/observers?landsdel="+ld1217Oest).Observers {
		if o.ID == ob1217Upper {
			t.Errorf("upper-case observer %s served in another landsdel", ob1217Upper)
		}
	}
}

// Parity: an observer is in /api/observers?<scope> iff its key is in
// /api/nodes?<scope>, for every scope, the unknown ones included.
func TestObserversScopeParityWithNodes(t *testing.T) {
	_, router := server1217(t, t1217Config())
	scopes := []string{
		"landsdel=" + ld1217Vest, "landsdel=" + ld1217Oest, "dkregion=1082", "postnr=8000",
		"area=T1217", "area=T1217&landsdel=" + ld1217Vest, "area=T1217&landsdel=" + ld1217Oest,
		"kommune=9999", "area=NOPE", "area=NOPE&landsdel=" + ld1217Vest, "postnr=8000&kommune=9999",
	}
	for _, sc := range scopes {
		var page dagiNodesPage
		dagiGetJSON(t, router, "/api/nodes?limit=1000&"+sc, &page)
		nodeSet := map[string]bool{}
		for _, k := range page.keys() {
			nodeSet[k] = true
		}
		want := []string{}
		for _, o := range seed1217Observers {
			if nodeSet[strings.ToLower(o.id)] {
				want = append(want, o.id)
			}
		}
		sort.Strings(want)
		if got := ids1217(get1217(t, router, "/api/observers?"+sc)); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: observers %v, nodes say %v", sc, got, want)
		}
	}
}

// A filtered request reads the cached default entry: one fill for the
// default plus three filtered requests, and the cached entry is not
// changed by the filtering.
func TestObserversScopeUsesDefaultCache(t *testing.T) {
	srv, router := server1217(t, t1217Config())
	if got := ids1217(get1217(t, router, "/api/observers")); !reflect.DeepEqual(got, all1217()) {
		t.Fatalf("default: %v", got)
	}
	// A row added after the fill is not in the cached entry: a filtered
	// request served from that entry does not list it, and says its age.
	late := k1217("1217a0ff")
	op1122Exec(t, srv.db, "INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, 'Late', 'repeater', 56.36, 8.62, ?, ?)", late, time.Now().UTC().Format(time.RFC3339), time.Now().UTC().Format(time.RFC3339))
	op1122Exec(t, srv.db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, 'Late', ?, ?)", late, time.Now().UTC().Format(time.RFC3339), time.Now().UTC().Format(time.RFC3339))
	for _, q := range []string{"landsdel=" + ld1217Vest, "area=T1217", "landsdel=" + ld1217Oest} {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers?"+q, nil))
		if w.Header().Get("X-Cache-Age-Seconds") == "" {
			t.Errorf("%s: no X-Cache-Age-Seconds, not served from the cached entry", q)
		}
		if strings.Contains(w.Body.String(), late) {
			t.Errorf("%s: lists a row added after the fill, not served from the cached entry", q)
		}
	}
	if got := ids1217(get1217(t, router, "/api/observers")); !reflect.DeepEqual(got, all1217()) {
		t.Errorf("default after filtered requests: %v, want every observer", got)
	}
	if fills := srv.observersCacheV2.fillCount.Load(); fills != 1 {
		t.Errorf("cache fills = %d, want 1", fills)
	}
}

// A cold filtered request fills the default entry (once) and does not
// store a filtered one.
func TestObserversScopeColdFillsDefault(t *testing.T) {
	srv, router := server1217(t, t1217Config())
	if got := ids1217(get1217(t, router, "/api/observers?area=T1217")); !reflect.DeepEqual(got, sorted1217(ob1217Holstebro)) {
		t.Fatalf("cold filtered: %v", got)
	}
	if fills := srv.observersCacheV2.fillCount.Load(); fills != 1 {
		t.Errorf("cache fills after a cold filtered request = %d, want 1 (it fills the default entry)", fills)
	}
	if got := ids1217(get1217(t, router, "/api/observers")); !reflect.DeepEqual(got, all1217()) {
		t.Errorf("default after a cold filtered request: %v", got)
	}
	if fills := srv.observersCacheV2.fillCount.Load(); fills != 1 {
		t.Errorf("cache fills = %d, want 1", fills)
	}
}

// A visibility change (node blacklist) is served on the filtered path too:
// the Holstebro observer's one neighbour turned hidden drops its count.
func TestObserversScopeVisibilityGeneration(t *testing.T) {
	cfg := t1217Config()
	_, router := server1217(t, cfg)
	count := func() int {
		for _, o := range get1217(t, router, "/api/observers?area=T1217").Observers {
			if o.ID == ob1217Holstebro {
				if o.NeighborsCount == nil {
					return -1
				}
				return *o.NeighborsCount
			}
		}
		t.Fatal("Holstebro observer missing")
		return 0
	}
	if n := count(); n != 1 {
		t.Fatalf("neighbours before = %d, want 1", n)
	}
	cfg.SetNodeBlacklist([]string{nb1217Holst})
	if n := count(); n != 0 {
		t.Errorf("neighbours after blacklisting the neighbour = %d, want 0", n)
	}
}

// An observer's served position is its own node row's position; the scope
// filter rests on that.
func TestObserversPositionIsNodeRow(t *testing.T) {
	srv, router := server1217(t, t1217Config())
	n := 0
	for _, o := range get1217(t, router, "/api/observers").Observers {
		if o.Lat == nil && o.Lon == nil {
			continue
		}
		var lat, lon sql.NullFloat64
		if err := srv.db.conn.QueryRow("SELECT lat, lon FROM nodes WHERE public_key = ?", strings.ToLower(o.ID)).Scan(&lat, &lon); err != nil {
			t.Fatalf("%s: served a position without a node row: %v", o.ID, err)
		}
		if fmt.Sprint(o.Lat) != fmt.Sprint(lat.Float64) || fmt.Sprint(o.Lon) != fmt.Sprint(lon.Float64) {
			t.Errorf("%s: served (%v, %v), node row (%v, %v)", o.ID, o.Lat, o.Lon, lat.Float64, lon.Float64)
		}
		n++
	}
	if n != 5 {
		t.Errorf("positioned observers = %d, want 5", n)
	}
}

// The scope params are documented on GET /api/observers.
func TestObserversScopeOpenAPI(t *testing.T) {
	_, router := server1217(t, t1217Config())
	b, err := json.Marshal(buildOpenAPISpec(router, "test"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]struct {
			Parameters []struct {
				Name string `json:"name"`
			} `json:"parameters"`
		} `json:"paths"`
	}
	if err = json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	have := map[string]bool{}
	for _, p := range doc.Paths["/api/observers"]["get"].Parameters {
		have[p.Name] = true
	}
	for _, p := range []string{"area", "kommune", "landsdel", "dkregion", "postnr"} {
		if !have[p] {
			t.Errorf("GET /api/observers does not document %q", p)
		}
	}
}

// BenchmarkObserversScoped: 2,000 nodes, 500 of them observers, a filtered
// request on a warm cache, beside the cached default.
func BenchmarkObserversScoped(b *testing.B) {
	cfg := t1217Config()
	db := setupTestDB(b)
	b.Cleanup(func() { db.Close() })
	rng := rand.New(rand.NewSource(1217))
	now := time.Now().UTC().Format(time.RFC3339)
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 2000; i++ {
		pk := k1217(fmt.Sprintf("b%07d", i))
		lat, lon := 54.9+rng.Float64()*2.6, 8.2+rng.Float64()*4.3
		if _, err := tx.Exec("INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, ?, ?)", pk, fmt.Sprintf("n%d", i), lat, lon, now, now); err != nil {
			b.Fatal(err)
		}
		if i < 500 {
			if _, err := tx.Exec("INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", pk, fmt.Sprintf("o%d", i), now, now); err != nil {
				b.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	srv := NewServer(db, cfg, NewHub())
	srv.store = NewPacketStore(db, nil)
	srv.store.config = cfg
	if err := srv.store.Load(); err != nil {
		b.Fatal(err)
	}
	srv.store.WaitIndexesReady(5 * time.Second)
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	for _, q := range []string{"", "landsdel=" + ld1217Oest, "area=T1217&landsdel=" + ld1217Vest} {
		path := "/api/observers"
		if q != "" {
			path += "?" + q
		}
		name := q
		if name == "" {
			name = "default"
		}
		b.Run(url.QueryEscape(name), func(b *testing.B) {
			get1217(b, router, path) // warm
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				w := httptest.NewRecorder()
				router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
				if w.Code != 200 {
					b.Fatal(w.Code)
				}
			}
		})
	}
}
