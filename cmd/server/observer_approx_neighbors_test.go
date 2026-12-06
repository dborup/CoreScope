package main

// #1197 M1 — what an approximate observer placement rests on: the shared
// estimator's contributors, kept in the placement snapshot at the rebuild,
// served on GET /api/observers/{id} (approxNeighbors, approxSpreadKm) and,
// strongest first and limited, on GET /api/observers/approx-neighbors.
// Hidden rules are checked again at serve time; one neighbour turned hidden
// withholds the observer's whole list. The raw estimate is never served.

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// e1197Key is a full key whose first 8 characters are unique, so a leak of
// the 8-character prefix is detectable on its own.
func e1197Key(prefix8 string) string { return prefix8 + strings.Repeat("0", 56) }

var (
	ob1197Main     = e1197Key("1197c001")
	ob1197Second   = e1197Key("1197c002")
	ob1197Unplaced = e1197Key("1197c003")
	ob1197HideObs  = e1197Key("1197c004")
	ob1197Many     = e1197Key("1197c005")
	nb1197A        = e1197Key("1197b0a1")
	nb1197B        = e1197Key("1197b0b2")
	nb1197C        = e1197Key("1197b0c3")
	nb1197D        = e1197Key("1197b0d4")
	nb1197Far      = e1197Key("1197b0e5")
	nb1197Hid      = e1197Key("1197b0f6")
	nb1197NoPos    = e1197Key("1197b0a7")
	nb1197Black    = e1197Key("1197b0b8")
)

const (
	e1197HiddenName = "🚫 Hemmelig nabo"
	e1197BlackName  = "Blacklisted nabo"
	e1197FarName    = "Odense far nabo"
)

// e1197Config is the default config of these tests: a hidden-name prefix and
// one blacklisted neighbour, both set before the rebuild.
func e1197Config() *Config {
	c := &Config{Port: 3000}
	c.SetHiddenNamePrefixes([]string{"🚫"})
	c.SetNodeBlacklist([]string{nb1197Black})
	return c
}

// e1197Server is a store-less server: Main rests on four Aarhus neighbours
// (40, 30, 20, 7 packets) once the hidden, the blacklisted, the unpositioned
// and the 30 km outlier are left out; Second on three equal ones; Many on
// 25 positioned ones (only the top 20 edges count).
func e1197Server(t testing.TB, cfg *Config) (*Server, *mux.Router) {
	t.Helper()
	db := setupTestDB(t)
	now := time.Now().UTC().Format(time.RFC3339)
	obs := func(id, name string) {
		op1122Exec(t, db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", id, name, now, now)
	}
	node := func(pk, name string, lat, lon interface{}) {
		op1122Exec(t, db, "INSERT INTO nodes (public_key, name, role, last_seen, lat, lon) VALUES (?, ?, 'repeater', ?, ?, ?)", pk, name, now, lat, lon)
	}
	edge := func(a, b string, count int) {
		op1122Exec(t, db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, ?, ?)", a, b, count, now)
	}
	node(nb1197A, "Aarhus A", 56.1572, 10.2107)
	node(nb1197B, "Aarhus B", 56.1550, 10.2050)
	node(nb1197C, "Aarhus C3", 56.1600, 10.1900)
	node(nb1197D, "Aarhus D", 56.1450, 10.2000)
	node(nb1197Far, e1197FarName, 55.3959, 10.3883)
	node(nb1197Hid, e1197HiddenName, 56.1520, 10.2150)
	node(nb1197NoPos, "No position", nil, nil)
	node(nb1197Black, e1197BlackName, 56.1580, 10.2150)

	obs(ob1197Main, "Main")
	edge(ob1197Main, nb1197A, 40)
	edge(nb1197B, ob1197Main, 30)
	edge(ob1197Main, nb1197C, 20)
	edge(ob1197Main, nb1197D, 7)
	edge(ob1197Main, nb1197Far, 5)
	edge(ob1197Main, nb1197Hid, 25)
	edge(ob1197Main, nb1197NoPos, 50)
	edge(ob1197Main, nb1197Black, 15)

	obs(ob1197Second, "Second")
	edge(ob1197Second, nb1197A, 3)
	edge(ob1197Second, nb1197B, 3)
	edge(ob1197Second, nb1197C, 3)

	obs(ob1197Unplaced, "Unplaced")

	obs(ob1197HideObs, "Will hide")
	edge(ob1197HideObs, nb1197A, 9)

	obs(ob1197Many, "Many")
	for i := 0; i < 25; i++ {
		pk := e1197Key(fmt.Sprintf("1197d%03d", i))
		node(pk, fmt.Sprintf("Many %d", i), 56.15+0.001*float64(i), 10.20+0.001*float64(i))
		edge(ob1197Many, pk, 100-i)
	}

	srv := NewServer(db, cfg, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

func e1197Get(t *testing.T, router *mux.Router, path string) (int, string) {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	return w.Code, w.Body.String()
}

func e1197Sets(t *testing.T, router *mux.Router, query string) (map[string]ObserverApproxNeighborSet, string) {
	t.Helper()
	code, body := e1197Get(t, router, "/api/observers/approx-neighbors?"+query)
	if code != 200 {
		t.Fatalf("approx-neighbors?%s: %d %s", query, code, body)
	}
	var resp ObserverApproxNeighborsResponse
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatalf("approx-neighbors?%s: %v: %s", query, err, body)
	}
	if resp.Observers == nil {
		t.Fatalf("approx-neighbors?%s: observers is null, want []: %s", query, body)
	}
	out := map[string]ObserverApproxNeighborSet{}
	for _, s := range resp.Observers {
		out[s.ID] = s
	}
	return out, body
}

func e1197Pubkeys(ns []ObserverApproxNeighbor) []string {
	out := make([]string, len(ns))
	for i, n := range ns {
		out[i] = n.Pubkey
	}
	return out
}

// --- the shared estimator ---------------------------------------------------

// Contributors come back strongest first; one beyond maxEdgeKm of the
// strongest is dropped; the mean is weighted by count (0 counts as 1) and
// the spread is the widest pair.
func TestEstimateFromCandidates(t *testing.T) {
	cands := []estimateContributor{
		{Pubkey: "a", Name: "A", Lat: 56.0, Lon: 10.0, Count: 30},
		{Pubkey: "b", Name: "B", Lat: 56.1, Lon: 10.0, Count: 10},
		{Pubkey: "far", Name: "Far", Lat: 55.0, Lon: 10.0, Count: 20},
		{Pubkey: "z", Name: "Z", Lat: 56.0, Lon: 10.1, Count: 0},
	}
	est, ok := estimateFromCandidates(cands, EstimateMaxEdgeKm)
	if !ok {
		t.Fatal("no estimate")
	}
	got := []string{}
	for _, c := range est.Contributors {
		got = append(got, c.Pubkey)
	}
	if strings.Join(got, ",") != "a,b,z" {
		t.Fatalf("contributors = %v, want a,b,z (strongest first, far dropped)", got)
	}
	wantLat := (56.0*30 + 56.1*10 + 56.0*1) / 41
	wantLon := (10.0*30 + 10.0*10 + 10.1*1) / 41
	if math.Abs(est.Lat-wantLat) > 1e-9 || math.Abs(est.Lon-wantLon) > 1e-9 {
		t.Errorf("mean = %v,%v, want %v,%v", est.Lat, est.Lon, wantLat, wantLon)
	}
	wantSpread := math.Max(haversineKm(56.0, 10.0, 56.1, 10.0), math.Max(haversineKm(56.0, 10.0, 56.0, 10.1), haversineKm(56.1, 10.0, 56.0, 10.1)))
	if math.Abs(est.SpreadKm-wantSpread) > 1e-9 {
		t.Errorf("spread = %v, want %v", est.SpreadKm, wantSpread)
	}
	if _, ok := estimateFromCandidates(nil, EstimateMaxEdgeKm); ok {
		t.Error("no candidates gave an estimate")
	}
	// maxEdgeKm <= 0 disables the filter.
	if est, _ := estimateFromCandidates(cands, 0); len(est.Contributors) != 4 {
		t.Errorf("filter off: %d contributors, want 4", len(est.Contributors))
	}
}

// A hidden neighbour is dropped before the anchor is chosen, and the tuple
// wrapper the other callers use agrees with the estimate.
func TestPositionEstimateForDropsHidden(t *testing.T) {
	srv, _ := e1197Server(t, e1197Config())
	hidden, err := srv.hiddenHops()
	if err != nil {
		t.Fatal(err)
	}
	est, ok := srv.db.positionEstimateFor(ob1197Main, EstimateMaxEdgeKm, hidden.hidesNeighbour())
	if !ok {
		t.Fatal("no estimate")
	}
	if got := strings.Join(e1197ContribKeys(est), ","); got != strings.Join([]string{nb1197A, nb1197B, nb1197C, nb1197D}, ",") {
		t.Fatalf("contributors = %s, want A,B,C,D", got)
	}
	if est.Contributors[0].Name != "Aarhus A" || est.Contributors[0].Count != 40 || est.Contributors[0].Lat != 56.1572 {
		t.Errorf("first contributor = %+v", est.Contributors[0])
	}
	name, lat, lon, n, spread, ok := srv.db.nearestVisiblePositionedNeighbor(ob1197Main, EstimateMaxEdgeKm, hidden.hidesNeighbour())
	if !ok || name != "Aarhus A" || lat != est.Lat || lon != est.Lon || n != 4 || spread != est.SpreadKm {
		t.Errorf("wrapper = %q %v %v %d %v, estimate = %+v", name, lat, lon, n, spread, est)
	}
}

func e1197ContribKeys(est positionEstimate) []string {
	out := make([]string, len(est.Contributors))
	for i, c := range est.Contributors {
		out[i] = c.Pubkey
	}
	return out
}

// The single and the bulk query feed the same estimator and give the same
// estimate, contributors included, on a golden table with ties across the
// 20th place.
func TestPositionEstimateSingleBulkGolden(t *testing.T) {
	srv, _ := e1197Server(t, &Config{Port: 3000})
	db := srv.db
	tie := e1197Key("1197e000")
	for i := 0; i < 24; i++ {
		pk := e1197Key(fmt.Sprintf("1197f%03d", 23-i)) // inserted in reverse key order
		op1122Exec(t, db, "INSERT INTO nodes (public_key, name, lat, lon) VALUES (?, ?, ?, ?)", pk, pk[:8], 56.0+0.001*float64(i), 10.0)
		op1122Exec(t, db, "INSERT INTO neighbor_edges (node_a, node_b, count) VALUES (?, ?, ?)", tie, pk, 5) // all tied
	}
	targets := []string{ob1197Main, ob1197Second, ob1197Many, ob1197HideObs, tie, ob1197Unplaced}
	bulk, err := db.nearestPositionedEstimatesBulk(targets, EstimateMaxEdgeKm)
	if err != nil {
		t.Fatal(err)
	}
	for _, pk := range targets {
		single, ok := db.positionEstimateFor(pk, EstimateMaxEdgeKm, nil)
		b, bok := bulk[pk]
		if ok != bok {
			t.Fatalf("%s: single ok=%v, bulk ok=%v", pk[:8], ok, bok)
		}
		if !ok {
			continue
		}
		if single.Lat != b.Lat || single.Lon != b.Lon || single.SpreadKm != b.SpreadKm {
			t.Errorf("%s: single %+v != bulk %+v", pk[:8], single, b)
		}
		if fmt.Sprint(single.Contributors) != fmt.Sprint(b.Contributors) {
			t.Errorf("%s: contributors differ:\n single %v\n bulk   %v", pk[:8], single.Contributors, b.Contributors)
		}
	}
	if n := len(bulk[tie].Contributors); n != 20 {
		t.Errorf("tie: %d contributors, want 20", n)
	}
	// The tuple bulk API the path view reads is the same estimate.
	old, err := db.nearestPositionedNeighborsBulk(targets, EstimateMaxEdgeKm)
	if err != nil {
		t.Fatal(err)
	}
	if e := old[ob1197Main]; e.Lat != bulk[ob1197Main].Lat || e.ContributorCount != len(bulk[ob1197Main].Contributors) || e.Name != bulk[ob1197Main].firstName() {
		t.Errorf("neighborEstimate %+v disagrees with %+v", e, bulk[ob1197Main])
	}
}

// --- the snapshot -----------------------------------------------------------

// The snapshot keeps at most 20 neighbours, exactly the set (and order) the
// mean used, with the same count as approxNeighborCount, and no raw estimate.
func TestObserverPlacementSnapshotNeighbours(t *testing.T) {
	cfg := e1197Config()
	srv, _ := e1197Server(t, cfg)
	srv.recomputeObserverPostnummer()
	snap := srv.observerPostnummer.Load()
	hidden, _ := srv.hiddenHops()
	for _, id := range []string{ob1197Main, ob1197Second, ob1197Many} {
		p, ok := snap.byID[id]
		if !ok {
			t.Fatalf("%s not placed", id[:8])
		}
		est, _ := srv.db.positionEstimateFor(id, EstimateMaxEdgeKm, hidden.hidesNeighbour())
		if len(p.neighbors) != p.neighborCount || len(p.neighbors) != len(est.Contributors) || len(p.neighbors) > 20 {
			t.Fatalf("%s: %d neighbours, count %d, estimate %d", id[:8], len(p.neighbors), p.neighborCount, len(est.Contributors))
		}
		var sLat, sLon, sW float64
		for i, n := range p.neighbors {
			c := est.Contributors[i]
			if n.pubkey != c.Pubkey || n.name != c.Name || n.lat != c.Lat || n.lon != c.Lon || n.count != c.Count {
				t.Errorf("%s neighbour %d = %+v, estimate %+v", id[:8], i, n, c)
			}
			w := math.Max(float64(n.count), 1)
			sLat += n.lat * w
			sLon += n.lon * w
			sW += w
		}
		if math.Abs(sLat/sW-est.Lat) > 1e-12 || math.Abs(sLon/sW-est.Lon) > 1e-12 {
			t.Errorf("%s: stored neighbours give %v,%v, estimate %v,%v", id[:8], sLat/sW, sLon/sW, est.Lat, est.Lon)
		}
		if math.Abs(p.spreadKm-est.SpreadKm) > 1e-12 {
			t.Errorf("%s: spread %v, estimate %v", id[:8], p.spreadKm, est.SpreadKm)
		}
	}
	if n := len(snap.byID[ob1197Many].neighbors); n != 20 {
		t.Errorf("Many: %d neighbours stored, want 20", n)
	}
	// Pubkeys and names are interned per rebuild: Second shares A, B, C with Main.
	a1, a2 := snap.byID[ob1197Main].neighbors[0].pubkey, snap.byID[ob1197Second].neighbors[0].pubkey
	if a1 != a2 || stringDataPtr(a1) != stringDataPtr(a2) {
		t.Errorf("shared neighbour key not interned")
	}
}

// --- the detail ---------------------------------------------------------------

func e1197Detail(t *testing.T, router *mux.Router, id string) (ObserverResp, map[string]json.RawMessage, string) {
	t.Helper()
	code, body := e1197Get(t, router, "/api/observers/"+id)
	if code != 200 {
		t.Fatalf("detail %s: %d %s", id[:8], code, body)
	}
	var o ObserverResp
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &o); err != nil {
		t.Fatal(err)
	}
	json.Unmarshal([]byte(body), &raw)
	return o, raw, body
}

func TestObserverDetailApproxNeighbours(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()
	o, _, _ := e1197Detail(t, router, ob1197Main)
	op1122AssertPlaced(t, o, "8000", "Aarhus C", 4)
	if got := e1197Pubkeys(o.ApproxNeighbors); strings.Join(got, ",") != strings.Join([]string{nb1197A, nb1197B, nb1197C, nb1197D}, ",") {
		t.Fatalf("approxNeighbors = %v, want A,B,C,D", got)
	}
	// 40/97, 30/97, 20/97, 7/97 = 41.2, 30.9, 20.6, 7.2: floors 41,30,20,7,
	// the two largest remainders (B, C) get the missing 2.
	wantPct := []int{41, 31, 21, 7}
	wantCount := []int{40, 30, 20, 7}
	sum := 0
	for i, n := range o.ApproxNeighbors {
		sum += n.WeightPct
		if n.WeightPct != wantPct[i] || n.Count != wantCount[i] {
			t.Errorf("neighbour %d: weightPct %d count %d, want %d %d", i, n.WeightPct, n.Count, wantPct[i], wantCount[i])
		}
		// Distance from the marker shown (the label point), to 0.1 km.
		want := math.Round(haversineKm(*o.ApproxLat, *o.ApproxLon, n.Lat, n.Lon)*10) / 10
		if n.DistanceKm != want {
			t.Errorf("neighbour %d: distanceKm %v, want %v from the label point", i, n.DistanceKm, want)
		}
	}
	if sum != 100 {
		t.Errorf("weights sum to %d", sum)
	}
	if o.ApproxNeighbors[0].Name != "Aarhus A" || o.ApproxNeighbors[0].Lat != 56.1572 || o.ApproxNeighbors[0].Lon != 10.2107 {
		t.Errorf("first neighbour = %+v", o.ApproxNeighbors[0])
	}
	if o.ApproxSpreadKm == nil {
		t.Fatal("no approxSpreadKm")
	}
	hidden, _ := srv.hiddenHops()
	est, _ := srv.db.positionEstimateFor(ob1197Main, EstimateMaxEdgeKm, hidden.hidesNeighbour())
	if *o.ApproxSpreadKm != math.Round(est.SpreadKm*10)/10 {
		t.Errorf("approxSpreadKm = %v, want %v", *o.ApproxSpreadKm, est.SpreadKm)
	}
	// The label point is not the raw estimate, so the two distances differ:
	// measuring from the raw estimate would fail the check above.
	if d := haversineKm(*o.ApproxLat, *o.ApproxLon, est.Lat, est.Lon); d < 0.3 {
		t.Fatalf("fixture: label point only %.2f km from the raw estimate, the distance check cannot tell them apart", d)
	}

	// An observer that is not placed carries neither field.
	_, raw, _ := e1197Detail(t, router, ob1197Unplaced)
	for _, k := range []string{"approxNeighbors", "approxSpreadKm"} {
		if _, ok := raw[k]; ok {
			t.Errorf("unplaced detail has %s", k)
		}
	}
}

func TestApproxWeightPercents(t *testing.T) {
	for _, tc := range []struct {
		counts []int
		want   []int
	}{
		{[]int{40, 30, 20, 7}, []int{41, 31, 21, 7}},
		{[]int{3, 3, 3}, []int{34, 33, 33}},
		{[]int{5}, []int{100}},
		{[]int{0, 0}, []int{50, 50}},
		{[]int{1, 1, 1, 1, 1, 1, 1}, []int{15, 15, 14, 14, 14, 14, 14}},
	} {
		got := approxWeightPercents(tc.counts)
		if fmt.Sprint(got) != fmt.Sprint(tc.want) {
			t.Errorf("approxWeightPercents(%v) = %v, want %v", tc.counts, got, tc.want)
		}
	}
	if got := approxWeightPercents(nil); len(got) != 0 {
		t.Errorf("nil = %v", got)
	}
	// 20 random-ish counts always sum to 100.
	counts := make([]int, 20)
	for i := range counts {
		counts[i] = (i*37)%23 + 1
	}
	sum := 0
	for _, p := range approxWeightPercents(counts) {
		sum += p
	}
	if sum != 100 {
		t.Errorf("sum = %d", sum)
	}
}

// --- the list -------------------------------------------------------------------

// GET /api/observers gains nothing: no new key, no neighbour key or name.
func TestObserverListCarriesNoApproxNeighbours(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()
	_, body := e1197Get(t, router, "/api/observers?bypass=1")
	rows := op1122List(t, router, "/api/observers?bypass=1")
	op1122AssertPlaced(t, rows[ob1197Main], "8000", "Aarhus C", 4)
	for _, s := range []string{"approxNeighbors", "approxSpreadKm", "weightPct", "distanceKm", nb1197A, nb1197B, "Aarhus A"} {
		if strings.Contains(body, s) {
			t.Errorf("list contains %q", s)
		}
	}
	// The cached default list too.
	_, cached := e1197Get(t, router, "/api/observers")
	if strings.Contains(cached, "approxNeighbors") || strings.Contains(cached, nb1197A) {
		t.Error("cached list carries neighbours")
	}
}

// --- the endpoint -----------------------------------------------------------------

func TestObserverApproxNeighborsEndpoint(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()

	sets, _ := e1197Sets(t, router, "ids="+ob1197Main+","+ob1197Second+"&limit=3")
	m := sets[ob1197Main]
	if m.NeighborCount != 4 || len(m.Neighbors) != 3 {
		t.Fatalf("Main: count %d, %d neighbours, want 4 and 3", m.NeighborCount, len(m.Neighbors))
	}
	if got := strings.Join(e1197Pubkeys(m.Neighbors), ","); got != strings.Join([]string{nb1197A, nb1197B, nb1197C}, ",") {
		t.Errorf("Main top 3 = %s", got)
	}
	if m.Neighbors[0].WeightPct != 41 || m.Neighbors[1].WeightPct != 31 || m.Neighbors[2].WeightPct != 21 {
		t.Errorf("top-3 weights are not the full list's: %+v", m.Neighbors)
	}
	detail, _, _ := e1197Detail(t, router, ob1197Main)
	if m.SpreadKm != *detail.ApproxSpreadKm || m.Neighbors[0] != detail.ApproxNeighbors[0] {
		t.Errorf("endpoint %+v disagrees with the detail %+v", m, detail.ApproxNeighbors[0])
	}
	if s := sets[ob1197Second]; len(s.Neighbors) != 3 || s.Neighbors[0].WeightPct != 34 {
		t.Errorf("Second = %+v", s)
	}
	// Order follows the request.
	_, body := e1197Sets(t, router, "ids="+ob1197Second+","+ob1197Main+"&limit=1")
	if strings.Index(body, ob1197Second) > strings.Index(body, ob1197Main) {
		t.Errorf("order not the request's: %s", body)
	}
	// Any case, duplicates once.
	sets, body = e1197Sets(t, router, "ids="+strings.ToUpper(ob1197Main)+","+ob1197Main+",,%20")
	if len(sets) != 1 || len(sets[ob1197Main].Neighbors) != 4 {
		t.Errorf("case/dup: %s", body)
	}
	if _, body := e1197Sets(t, router, ""); body != "{\"observers\":[]}\n" {
		t.Errorf("no ids: %q", body)
	}
}

// limit is clamped to 1..20 (default 20); ids are capped at 50.
func TestObserverApproxNeighborsClamps(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()
	for _, tc := range []struct {
		limit string
		id    string
		want  int
	}{
		{"", ob1197Many, 20},
		{"abc", ob1197Many, 20},
		{"0", ob1197Main, 1},
		{"-5", ob1197Main, 1},
		{"2", ob1197Main, 2},
		{"20", ob1197Many, 20},
		{"999", ob1197Many, 20},
		{"99999999999999999999", ob1197Main, 4},
	} {
		sets, body := e1197Sets(t, router, "ids="+tc.id+"&limit="+tc.limit)
		if got := len(sets[tc.id].Neighbors); got != tc.want {
			t.Errorf("limit=%q: %d neighbours, want %d: %s", tc.limit, got, tc.want, body)
		}
	}
	junk := make([]string, 0, 50)
	for i := 0; i < 50; i++ {
		junk = append(junk, e1197Key(fmt.Sprintf("1197a%03d", i)))
	}
	if sets, _ := e1197Sets(t, router, "ids="+strings.Join(junk[:49], ",")+","+ob1197Main); len(sets) != 1 {
		t.Errorf("50th id not served")
	}
	if sets, _ := e1197Sets(t, router, "ids="+strings.Join(junk, ",")+","+ob1197Main); len(sets) != 0 {
		t.Errorf("51st id served: ids not capped at 50")
	}
	if got := parseApproxNeighborIDs(strings.Repeat("a,", 500)); len(got) != 1 {
		t.Errorf("dedupe: %v", got)
	}
}

// An unknown, a hidden and an unplaced observer give the same body.
func TestObserverApproxNeighborsAbsentIsIdentical(t *testing.T) {
	cfg := e1197Config()
	srv, router := e1197Server(t, cfg)
	srv.recomputeObserverPostnummer()
	if sets, _ := e1197Sets(t, router, "ids="+ob1197HideObs); len(sets) != 1 {
		t.Fatal("fixture: HideObs not served before the rename")
	}
	op1122Exec(t, srv.db, "UPDATE observers SET name = '🚫 now hidden' WHERE id = ?", ob1197HideObs)
	var bodies []string
	for _, id := range []string{ob1197HideObs, ob1197Unplaced, e1197Key("1197ffff"), "not-a-key"} {
		_, body := e1197Sets(t, router, "ids="+id+"&limit=3")
		bodies = append(bodies, body)
	}
	for i := 1; i < len(bodies); i++ {
		if bodies[i] != bodies[0] {
			t.Errorf("body %d = %q, want %q", i, bodies[i], bodies[0])
		}
	}
	cfg2 := e1197Config()
	cfg2.ObserverBlacklist = []string{ob1197Second}
	srv2, router2 := e1197Server(t, cfg2)
	srv2.recomputeObserverPostnummer()
	if _, body := e1197Sets(t, router2, "ids="+ob1197Second+"&limit=3"); body != bodies[0] {
		t.Errorf("blacklisted observer: %q", body)
	}
}

// A neighbour renamed into a hidden prefix after the rebuild withholds the
// observer's whole list, on the detail and the endpoint, until the next
// rebuild; the placement and its count stay. Other observers are unaffected.
func TestObserverApproxNeighboursWithheldWhenNeighbourTurnsHidden(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()
	op1122Exec(t, srv.db, "UPDATE nodes SET name = '🚫 D now hidden' WHERE public_key = ?", nb1197D)

	o, raw, body := e1197Detail(t, router, ob1197Main)
	op1122AssertPlaced(t, o, "8000", "Aarhus C", 4)
	for _, k := range []string{"approxNeighbors", "approxSpreadKm"} {
		if _, ok := raw[k]; ok {
			t.Errorf("detail still has %s", k)
		}
	}
	if strings.Contains(body, nb1197A) {
		t.Error("detail serves a partial list")
	}
	sets, _ := e1197Sets(t, router, "ids="+ob1197Main+","+ob1197Second)
	if _, ok := sets[ob1197Main]; ok {
		t.Errorf("endpoint still serves Main: %+v", sets[ob1197Main])
	}
	if len(sets[ob1197Second].Neighbors) != 3 {
		t.Errorf("Second withheld too: %+v", sets)
	}
	// The next rebuild drops D and serves the list again, without it.
	srv.recomputeObserverPostnummer()
	o, _, _ = e1197Detail(t, router, ob1197Main)
	if got := e1197Pubkeys(o.ApproxNeighbors); len(got) != 3 || strings.Contains(strings.Join(got, ","), nb1197D) {
		t.Errorf("after rebuild: %v", got)
	}
}

// A neighbour blacklisted after the rebuild rejects the whole snapshot.
func TestObserverApproxNeighboursBlacklistRejectsSnapshot(t *testing.T) {
	cfg := e1197Config()
	srv, router := e1197Server(t, cfg)
	srv.recomputeObserverPostnummer()
	cfg.SetNodeBlacklist([]string{nb1197Black, nb1197B})
	o, raw, _ := e1197Detail(t, router, ob1197Main)
	op1122AssertNotPlaced(t, o)
	if _, ok := raw["approxNeighbors"]; ok {
		t.Error("detail still has approxNeighbors")
	}
	if sets, _ := e1197Sets(t, router, "ids="+ob1197Main+","+ob1197Second); len(sets) != 0 {
		t.Errorf("endpoint serves %d sets", len(sets))
	}
}

// estimatedPositions.observers=false serves nothing.
func TestObserverApproxNeighboursPlacementOff(t *testing.T) {
	cfg := op1122PolicyConfig(nil, op1122Bool(false))
	srv, router := e1197Server(t, cfg)
	srv.recomputeObserverPostnummer()
	_, raw, _ := e1197Detail(t, router, ob1197Main)
	if _, ok := raw["approxNeighbors"]; ok {
		t.Error("detail has approxNeighbors")
	}
	if sets, _ := e1197Sets(t, router, "ids="+ob1197Main); len(sets) != 0 {
		t.Errorf("endpoint serves %d sets", len(sets))
	}
}

// No hidden or blacklisted neighbour's key, 8-character prefix or name, no
// dropped outlier and no raw estimate appears in any JSON served.
func TestObserverApproxNeighboursPrivacy(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()
	hidden, _ := srv.hiddenHops()
	est, _ := srv.db.positionEstimateFor(ob1197Main, EstimateMaxEdgeKm, hidden.hidesNeighbour())
	forbidden := []string{
		nb1197Hid, nb1197Hid[:8], "Hemmelig",
		nb1197Black, nb1197Black[:8], e1197BlackName,
		nb1197Far, nb1197Far[:8], e1197FarName,
		nb1197NoPos[:8],
		fmt.Sprintf("%.4f", est.Lat), fmt.Sprintf("%.4f", est.Lon),
		fmt.Sprintf("%.3f", est.Lat), fmt.Sprintf("%.3f", est.Lon),
	}
	var bodies []string
	for _, path := range []string{
		"/api/observers/" + ob1197Main,
		"/api/observers/approx-neighbors?ids=" + ob1197Main,
		"/api/observers/approx-neighbors?ids=" + ob1197Main + "&limit=3",
		"/api/observers?bypass=1",
		"/api/observers",
	} {
		code, body := e1197Get(t, router, path)
		if code != 200 {
			t.Fatalf("%s: %d", path, code)
		}
		bodies = append(bodies, body)
		for _, f := range forbidden {
			if strings.Contains(body, f) {
				t.Errorf("%s contains %q", path, f)
			}
		}
	}
	if !strings.Contains(bodies[0], nb1197A) || !strings.Contains(bodies[1], nb1197D) {
		t.Fatal("fixture: the visible neighbours are not served, the check above proves nothing")
	}
}

func TestObserverApproxNeighboursOpenAPI(t *testing.T) {
	route, ok := routeDescriptions()["GET /api/observers/approx-neighbors"]
	if !ok {
		t.Fatal("no OpenAPI route")
	}
	if got, _ := route.Response["$ref"].(string); got != "#/components/schemas/ObserverApproxNeighborsResponse" {
		t.Errorf("response = %q", got)
	}
	params := map[string]bool{}
	for _, p := range route.QueryParams {
		params[p.Name] = true
	}
	if !params["ids"] || !params["limit"] {
		t.Errorf("query params = %+v", route.QueryParams)
	}
	schemas := componentSchemas()
	for _, name := range []string{"ObserverApproxNeighborsResponse", "ObserverApproxNeighborSet", "ObserverApproxNeighbor"} {
		if _, ok := schemas[name].(*openAPISchema); !ok {
			t.Errorf("no %s schema", name)
		}
	}
	nb := schemas["ObserverApproxNeighbor"].(*openAPISchema)
	for _, k := range []string{"pubkey", "name", "count", "weightPct", "distanceKm", "lat", "lon"} {
		if nb.Properties[k] == nil {
			t.Errorf("ObserverApproxNeighbor lacks %s", k)
		}
	}
	set := schemas["ObserverApproxNeighborSet"].(*openAPISchema)
	for _, k := range []string{"id", "spreadKm", "neighborCount", "neighbors"} {
		if set.Properties[k] == nil {
			t.Errorf("ObserverApproxNeighborSet lacks %s", k)
		}
	}
	detail := schemas["ObserverDetail"].(*openAPISchema)
	list := schemas["Observer"].(*openAPISchema)
	for _, k := range []string{"approxNeighbors", "approxSpreadKm"} {
		if detail.Properties[k] == nil {
			t.Errorf("ObserverDetail lacks %s", k)
		}
		if list.Properties[k] != nil {
			t.Errorf("Observer (list) documents %s", k)
		}
	}
	// The static route must win over /api/observers/{id}.
	_, router := e1197Server(t, e1197Config())
	if code, body := e1197Get(t, router, "/api/observers/approx-neighbors"); code != 200 || !strings.HasPrefix(body, "{\"observers\":") {
		t.Errorf("route shadowed: %d %s", code, body)
	}
}

// --- perf -------------------------------------------------------------------

// e1197SyntheticEstimates is 2,000 estimates of 20 contributors each over
// 400 shared neighbours, with a fresh string per row as an SQL scan gives.
func e1197SyntheticEstimates() []positionEstimate {
	out := make([]positionEstimate, 2000)
	for i := range out {
		cs := make([]estimateContributor, 20)
		for j := range cs {
			k := (i*7 + j*13) % 400
			cs[j] = estimateContributor{
				Pubkey: string([]byte(fmt.Sprintf("%064x", k))),
				Name:   string([]byte(fmt.Sprintf("Repeater number %d", k))),
				Lat:    56 + float64(k)/1000, Lon: 10 + float64(k)/1000, Count: 100 - j,
			}
		}
		out[i] = positionEstimate{Lat: 56, Lon: 10, SpreadKm: 5, Contributors: cs}
	}
	return out
}

// The snapshot at 2,000 observers × 20 neighbours stays under 4 MB of heap
// (about 2.75 MB with pubkeys and names interned per rebuild, about 6 MB without).
func TestObserverPlacementSnapshotHeap2000x20(t *testing.T) {
	area := DagiArea{Code: "8000", Name: "Aarhus C"}
	measure := func() uint64 {
		runtime.GC()
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		return ms.HeapAlloc
	}
	// The fresh scan strings are garbage once the snapshot is built: copy
	// them into the estimates first, then drop the estimates.
	before := measure()
	snap := func() map[string]observerPostnummerPlacement {
		e := e1197SyntheticEstimates()
		intern := map[string]string{}
		m := make(map[string]observerPostnummerPlacement, len(e))
		for i, est := range e {
			m[fmt.Sprintf("%064d", i)] = newObserverPlacement(area, 56.15, 10.2, est, intern)
		}
		return m
	}()
	after := measure()
	runtime.KeepAlive(snap)
	mb := float64(after-before) / (1 << 20)
	t.Logf("snapshot 2000×20: %.2f MB heap", mb)
	if mb > 4.0 {
		t.Errorf("snapshot heap %.2f MB, want < 4 MB", mb)
	}
	if len(snap) != 2000 || len(snap[fmt.Sprintf("%064d", 0)].neighbors) != 20 {
		t.Fatal("snapshot shape")
	}
}

// BenchmarkObserverPostnummerRecompute2000x20 is the rebuild at the plan's
// worst case: 2,000 unpositioned observers with 20 positioned neighbours
// each (over 400 shared neighbours), all placed in Aarhus.
func BenchmarkObserverPostnummerRecompute2000x20(b *testing.B) {
	srv := e1197BigServer(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		srv.recomputeObserverPostnummer()
	}
	b.StopTimer()
	if n := len(srv.observerPostnummer.Load().byID); n != 2000 {
		b.Fatalf("placed %d, want 2000", n)
	}
}

func e1197BigServer(b testing.TB) *Server {
	db := setupTestDB(b)
	now := time.Now().UTC().Format(time.RFC3339)
	tx, _ := db.conn.Begin()
	for k := 0; k < 400; k++ {
		tx.Exec("INSERT INTO nodes (public_key, name, lat, lon) VALUES (?, ?, ?, ?)", fmt.Sprintf("1197%060x", k), fmt.Sprintf("Repeater %d", k), 56.14+float64(k%20)*0.001, 10.19+float64(k/20)*0.001)
	}
	for i := 0; i < 2000; i++ {
		id := fmt.Sprintf("1198%060x", i)
		tx.Exec("INSERT INTO observers (id, name, last_seen) VALUES (?, ?, ?)", id, id[:12], now)
		for j := 0; j < 20; j++ {
			tx.Exec("INSERT INTO neighbor_edges (node_a, node_b, count) VALUES (?, ?, ?)", id, fmt.Sprintf("1197%060x", (i*7+j*13)%400), 100-j)
		}
	}
	tx.Commit()
	return NewServer(db, &Config{Port: 3000}, NewHub())
}

// BenchmarkNearestPositionedNeighborsBulk2000x20 is the path view's bulk
// estimate over the same 2,000 × 20 graph: the queries are unchanged, the
// tail now runs the shared estimateFromCandidates.
func BenchmarkNearestPositionedNeighborsBulk2000x20(b *testing.B) {
	srv := e1197BigServer(b)
	ids := make([]string, 2000)
	for i := range ids {
		ids[i] = fmt.Sprintf("1198%060x", i)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		got, err := srv.db.nearestPositionedNeighborsBulk(ids, EstimateMaxEdgeKm)
		if err != nil || len(got) != 2000 {
			b.Fatalf("%d estimates, %v", len(got), err)
		}
	}
}

// --- review fixes (#1201) ----------------------------------------------------

// N1: the tuple wrappers name the first contributor that has a name, as
// before #1197, also when the strongest one has none. Node estimates read
// them; single and bulk agree.
func TestNeighborEstimateNameSkipsUnnamedAnchor(t *testing.T) {
	srv, _ := e1197Server(t, &Config{Port: 3000})
	db := srv.db
	target := e1197Key("1197e100")
	unnamed, named := e1197Key("1197e101"), e1197Key("1197e102")
	op1122Exec(t, db, "INSERT INTO nodes (public_key, name, lat, lon) VALUES (?, NULL, ?, ?)", unnamed, 56.1572, 10.2107)
	op1122Exec(t, db, "INSERT INTO nodes (public_key, name, lat, lon) VALUES (?, ?, ?, ?)", named, "Named B", 56.1550, 10.2050)
	op1122Exec(t, db, "INSERT INTO neighbor_edges (node_a, node_b, count) VALUES (?, ?, ?)", target, unnamed, 50)
	op1122Exec(t, db, "INSERT INTO neighbor_edges (node_a, node_b, count) VALUES (?, ?, ?)", target, named, 10)

	est, ok := db.positionEstimateFor(target, EstimateMaxEdgeKm, nil)
	if !ok || len(est.Contributors) != 2 || est.Contributors[0].Name != "" {
		t.Fatalf("fixture: strongest contributor should be unnamed: %+v", est)
	}
	name, _, _, n, _, ok := db.nearestVisiblePositionedNeighbor(target, EstimateMaxEdgeKm, nil)
	if !ok || n != 2 || name != "Named B" {
		t.Errorf("single wrapper name = %q (n=%d ok=%v), want \"Named B\"", name, n, ok)
	}
	bulk, err := db.nearestPositionedNeighborsBulk([]string{target}, EstimateMaxEdgeKm)
	if err != nil {
		t.Fatal(err)
	}
	if e := bulk[target]; e.Name != "Named B" || e.ContributorCount != 2 {
		t.Errorf("bulk wrapper = %+v, want name \"Named B\"", e)
	}
}

// N7: a neighbour exactly maxEdgeKm from the anchor is kept; one just
// beyond it is dropped.
func TestEstimateFromCandidatesAnchorBoundary(t *testing.T) {
	cands := []estimateContributor{
		{Pubkey: "a", Lat: 56.0, Lon: 10.0, Count: 30},
		{Pubkey: "b", Lat: 56.2, Lon: 10.0, Count: 10},
	}
	d := haversineKm(56.0, 10.0, 56.2, 10.0)
	if est, _ := estimateFromCandidates(cands, d); len(est.Contributors) != 2 {
		t.Errorf("at exactly maxEdgeKm: %d contributors, want 2", len(est.Contributors))
	}
	if est, _ := estimateFromCandidates(cands, math.Nextafter(d, 0)); len(est.Contributors) != 1 {
		t.Errorf("just beyond maxEdgeKm: %d contributors, want 1", len(est.Contributors))
	}
}

// N4: the endpoint answers in the request's order, for many placed
// observers and several orders, so a map-ordered answer cannot pass by
// chance.
func TestObserverApproxNeighborsRequestOrder(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	now := time.Now().UTC().Format(time.RFC3339)
	ids := []string{ob1197Main, ob1197Second, ob1197Many, ob1197HideObs}
	for i := 0; i < 16; i++ {
		id := e1197Key(fmt.Sprintf("1197c1%02d", i))
		op1122Exec(t, srv.db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", id, fmt.Sprintf("Order %d", i), now, now)
		op1122Exec(t, srv.db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, ?, ?)", id, nb1197B, 5+i, now)
		ids = append(ids, id)
	}
	srv.recomputeObserverPostnummer()

	reversed := make([]string, len(ids))
	for i, id := range ids {
		reversed[len(ids)-1-i] = id
	}
	interleaved := []string{}
	for i := 0; i < len(ids); i += 2 {
		interleaved = append(interleaved, ids[i])
	}
	for i := len(ids) - 1; i > 0; i -= 2 {
		interleaved = append(interleaved, ids[i])
	}
	for _, order := range [][]string{ids, reversed, interleaved} {
		code, body := e1197Get(t, router, "/api/observers/approx-neighbors?limit=1&ids="+strings.Join(order, ","))
		if code != 200 {
			t.Fatalf("%d %s", code, body)
		}
		var resp ObserverApproxNeighborsResponse
		if err := json.Unmarshal([]byte(body), &resp); err != nil {
			t.Fatal(err)
		}
		got := make([]string, len(resp.Observers))
		for i, s := range resp.Observers {
			got[i] = s.ID
		}
		if strings.Join(got, ",") != strings.Join(order, ",") {
			t.Errorf("order:\n got  %v\n want %v", got, order)
		}
	}
}

// N6: an observer removed from the observers table after the rebuild is not
// served, as the detail 404s it; one whose row only differs in case is.
func TestObserverApproxNeighborsDropsRemovedObserver(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()
	op1122Exec(t, srv.db, "UPDATE observers SET id = UPPER(id) WHERE id = ?", ob1197Second)
	sets, body := e1197Sets(t, router, "ids="+ob1197Main+","+ob1197Second)
	if len(sets) != 2 {
		t.Fatalf("before removal: %s", body)
	}
	op1122Exec(t, srv.db, "DELETE FROM observers WHERE id = ?", ob1197Main)
	if code, _ := e1197Get(t, router, "/api/observers/"+ob1197Main); code != 404 {
		t.Fatalf("fixture: detail of a removed observer = %d, want 404", code)
	}
	sets, body = e1197Sets(t, router, "ids="+ob1197Main+","+ob1197Second)
	if _, ok := sets[ob1197Main]; ok || len(sets) != 1 {
		t.Errorf("removed observer still served: %s", body)
	}
}

// R1 (#1201 review r2): the ingestor stores observer ids verbatim (operator
// labels may be mixed case) but keys neighbour edges by the lowercase id, so
// such an observer is placed by the rebuild. The endpoint must serve it, as
// the detail does.
func TestObserverApproxNeighborsServesMixedCaseStoredID(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	now := time.Now().UTC().Format(time.RFC3339)
	op1122Exec(t, srv.db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", "Aarhus-Obs", "Label", now, now)
	op1122Exec(t, srv.db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, ?, ?)", "aarhus-obs", nb1197A, 40, now)
	op1122Exec(t, srv.db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, ?, ?)", "aarhus-obs", nb1197B, 20, now)
	srv.recomputeObserverPostnummer()
	if code, body := e1197Get(t, router, "/api/observers/Aarhus-Obs"); code != 200 || !strings.Contains(body, "approxNeighbors") {
		t.Fatalf("fixture: detail = %d %s", code, body)
	}
	for _, q := range []string{"Aarhus-Obs", "aarhus-obs", "AARHUS-OBS"} {
		sets, body := e1197Sets(t, router, "ids="+q)
		if s, ok := sets["aarhus-obs"]; !ok || len(s.Neighbors) != 2 {
			t.Errorf("ids=%s: mixed-case stored observer not served: %s", q, body)
		}
	}
}

// R2: a failing roster query is a 500, not an empty 200.
func TestObserverApproxNeighborsRosterErrorIs500(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()
	if err := srv.db.conn.Close(); err != nil {
		t.Fatal(err)
	}
	if code, body := e1197Get(t, router, "/api/observers/approx-neighbors?ids="+ob1197Main); code != 500 {
		t.Errorf("roster query error = %d %s, want 500", code, body)
	}
}

// R3 (pins today's behaviour, #1201 review r2): an observer made inactive
// after the rebuild is dropped by the endpoint (active roster) but still
// served by the detail (GetObserverByID does not filter inactive). They
// converge at the next rebuild.
func TestObserverApproxNeighborsInactiveAfterRebuild(t *testing.T) {
	srv, router := e1197Server(t, e1197Config())
	srv.recomputeObserverPostnummer()
	op1122Exec(t, srv.db, "UPDATE observers SET inactive = 1 WHERE id = ?", ob1197Main)
	sets, body := e1197Sets(t, router, "ids="+ob1197Main)
	if len(sets) != 0 {
		t.Errorf("inactive observer served by the endpoint: %s", body)
	}
	if code, body := e1197Get(t, router, "/api/observers/"+ob1197Main); code != 200 || !strings.Contains(body, "approxNeighbors") {
		t.Errorf("inactive observer detail = %d, want 200 with approxNeighbors (until the next rebuild): %s", code, body)
	}
	srv.recomputeObserverPostnummer()
	if code, body := e1197Get(t, router, "/api/observers/"+ob1197Main); code != 200 || strings.Contains(body, "approxNeighbors") {
		t.Errorf("after the rebuild the detail still serves the inactive observer's neighbours: %d %s", code, body)
	}
}
