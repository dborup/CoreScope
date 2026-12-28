package main

// #1036 M1 — links between DAGI areas: the filter rules, the per-layer
// pairs, the island list, ordering, the endpoint and its build budget.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/rand"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// Real places, so the DAGI asset decides the areas (checked in
// TestAreaLinksTestPlaces before anything relies on them).
var areaLinkPlaces = map[string][2]float64{
	"odense":    {55.3959, 10.3883}, // Odense, Fyn, Syddanmark
	"nyborg":    {55.3127, 10.7896}, // Nyborg, Fyn
	"slagelse":  {55.4028, 11.3546}, // Slagelse, Vest- og Sydsjælland, Sjælland
	"korsoer":   {55.3300, 11.1400}, // Slagelse, Vest- og Sydsjælland
	"roenne":    {55.1009, 14.7066}, // Bornholm (landsdel and kommune), Hovedstaden
	"nexoe":     {55.0600, 15.1300}, // Bornholm
	"skagen":    {57.7209, 10.5839}, // Frederikshavn, Nordjylland (over 120 km from Sjælland)
	"flensburg": {54.7833, 9.4333},  // abroad
	"kbh":       {55.6804, 12.5857}, // København, Byen København, Hovedstaden
}

func alPK(name string) string { return strings.ToLower(fmt.Sprintf("%064x", []byte(name))[:64]) }

func alNode(name, role string) nodeInfo {
	p, ok := areaLinkPlaces[name]
	n := nodeInfo{PublicKey: alPK(name), Name: "R " + name, Role: role}
	if ok {
		n.Lat, n.Lon, n.HasGPS = p[0], p[1], true
	}
	return n
}

func alEdge(a, b string, heard int) *NeighborEdge {
	return &NeighborEdge{NodeA: alPK(a), NodeB: alPK(b), Count: heard, Observers: map[string]bool{"obs": true}}
}

// alInput builds an input over nodes and edges with the real DAGI asset.
func alInput(t testing.TB, nodes []nodeInfo, edges []*NeighborEdge) areaLinkInput {
	t.Helper()
	m := newDagiMembership(dagiTestIndex(t))
	m.Refresh(nodes)
	return areaLinkInput{edges: edges, nodes: nodes, dagi: m.Snapshot(), hours: 168, builtAt: time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)}
}

func alPlace(t *testing.T, name string) DagiPlace {
	t.Helper()
	p := areaLinkPlaces[name]
	return dagiTestIndex(t).Lookup(p[0], p[1])
}

// The test places are where the tests below assume.
func TestAreaLinksTestPlaces(t *testing.T) {
	odense, nyborg, slagelse, korsoer := alPlace(t, "odense"), alPlace(t, "nyborg"), alPlace(t, "slagelse"), alPlace(t, "korsoer")
	if odense.Landsdel == nil || odense.Landsdel.Code != dagiLandsdelFyn || nyborg.Landsdel.Code != dagiLandsdelFyn {
		t.Fatal("Odense and Nyborg are not on Fyn")
	}
	if odense.Kommune.Code == nyborg.Kommune.Code {
		t.Fatal("Odense and Nyborg are one kommune")
	}
	if slagelse.Kommune.Code != korsoer.Kommune.Code || slagelse.Landsdel.Code == dagiLandsdelFyn || slagelse.Region.Code == odense.Region.Code {
		t.Fatal("Slagelse/Korsør are not one kommune in another landsdel and region than Fyn")
	}
	roenne, nexoe, kbh := alPlace(t, "roenne"), alPlace(t, "nexoe"), alPlace(t, "kbh")
	if roenne.Landsdel.Code != dagiLandsdelBornholm || nexoe.Landsdel.Code != dagiLandsdelBornholm || roenne.Region.Code != kbh.Region.Code {
		t.Fatal("Rønne/Nexø are not Bornholm in København's region")
	}
	if alPlace(t, "flensburg").Kommune != nil {
		t.Fatal("Flensburg is in a kommune")
	}
	p, q := areaLinkPlaces["skagen"], areaLinkPlaces["slagelse"]
	if km := haversineKm(p[0], p[1], q[0], q[1]); km <= areaLinkMaxKm {
		t.Fatalf("Skagen–Slagelse is %.0f km, not over the cap", km)
	}
}

func alFind(resp AreaLinksResponse, a, b string) *AreaLinkPair {
	for i := range resp.Pairs {
		p := &resp.Pairs[i]
		if (p.A.Code == a && p.B.Code == b) || (p.A.Code == b && p.B.Code == a) {
			return p
		}
	}
	return nil
}

// A link across a border is one pair per layer it crosses, counted once;
// a link inside an area is no pair at that layer.
func TestAreaLinksCrossAreaCountedOncePerLayer(t *testing.T) {
	nodes := []nodeInfo{alNode("odense", "repeater"), alNode("nyborg", "repeater"), alNode("slagelse", "repeater")}
	in := alInput(t, nodes, []*NeighborEdge{alEdge("nyborg", "slagelse", 30), alEdge("odense", "nyborg", 40)})
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	ny, sl, od := alPlace(t, "nyborg"), alPlace(t, "slagelse"), alPlace(t, "odense")

	land := snap.layers[DagiLandsdel].resp
	if len(land.Pairs) != 1 {
		t.Fatalf("landsdel pairs = %+v, want one", land.Pairs)
	}
	p := alFind(land, ny.Landsdel.Code, sl.Landsdel.Code)
	if p == nil || p.Links != 1 || p.Heard != 30 || p.Repeaters != 2 {
		t.Fatalf("Fyn–Vest- og Sydsjælland = %+v", p)
	}
	if land.Crossing != 1 || land.Within != 1 {
		t.Errorf("landsdel crossing/within = %d/%d, want 1/1", land.Crossing, land.Within)
	}
	reg := snap.layers[DagiRegion].resp
	if len(reg.Pairs) != 1 || alFind(reg, ny.Region.Code, sl.Region.Code).Links != 1 {
		t.Errorf("region pairs = %+v", reg.Pairs)
	}
	kom := snap.layers[DagiKommune].resp
	if len(kom.Pairs) != 2 || alFind(kom, od.Kommune.Code, ny.Kommune.Code) == nil || alFind(kom, ny.Kommune.Code, sl.Kommune.Code) == nil {
		t.Errorf("kommune pairs = %+v", kom.Pairs)
	}
	if kom.Crossing != 2 || kom.Within != 0 {
		t.Errorf("kommune crossing/within = %d/%d, want 2/0", kom.Crossing, kom.Within)
	}
	// A pair's ends are ordered by code and its top links run from A to B.
	if p.A.Code >= p.B.Code {
		t.Errorf("pair not ordered by code: %s, %s", p.A.Code, p.B.Code)
	}
	if len(p.Top) != 1 || p.Top[0].From.Area != p.A || p.Top[0].To.Area != p.B || p.Top[0].Km <= 0 {
		t.Errorf("top = %+v", p.Top)
	}
	if p.Top[0].From.Name == "" || p.Top[0].From.Pubkey == "" {
		t.Errorf("top link names no repeater: %+v", p.Top[0])
	}
}

// Every edge lands in exactly one bucket: the rules and their order.
func TestAreaLinksTotalsBuckets(t *testing.T) {
	nodes := []nodeInfo{
		alNode("nyborg", "repeater"), alNode("slagelse", "repeater"), alNode("korsoer", "repeater"),
		alNode("odense", "companion"), alNode("kbh", "room"), alNode("skagen", "repeater"),
		alNode("flensburg", "repeater"), {PublicKey: alPK("nogps"), Name: "R nogps", Role: "repeater"},
		alNode("roenne", "repeater"),
	}
	hidden := alPK("roenne")
	edges := []*NeighborEdge{
		alEdge("nyborg", "slagelse", 30),                                  // placed, crossing
		alEdge("slagelse", "korsoer", 9),                                  // placed, within kommune
		{NodeA: alPK("nyborg"), Prefix: "ab", Count: 99, Ambiguous: true}, // ambiguous
		alEdge("nyborg", "odense", 50),                                    // companion
		alEdge("slagelse", "kbh", 50),                                     // room
		alEdge("nyborg", "unknownnode", 50),                               // not in the node list
		alEdge("nyborg", "korsoer", 4),                                    // below minHeard
		alEdge("nyborg", "nogps", 50),                                     // unpositioned
		alEdge("nyborg", "flensburg", 50),                                 // abroad
		alEdge("slagelse", "skagen", 77),                                  // over maxKm
		alEdge("roenne", "slagelse", 60),                                  // hidden end
	}
	in := alInput(t, nodes, edges)
	in.hidden = func(pk, name string) bool { return pk == hidden }
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	got := snap.layers[DagiLandsdel].resp.Totals
	want := AreaLinkTotals{Links: 11, Placed: 2, Ambiguous: 1, Withheld: 1, NonRepeater: 3, BelowMinHeard: 1, Unpositioned: 1, Abroad: 1, Doubtful: 1}
	if got != want {
		t.Fatalf("totals = %+v\nwant     %+v", got, want)
	}
	if len(snap.edges) != 2 {
		t.Fatalf("filtered edge set = %d edges, want 2", len(snap.edges))
	}
	// The doubtful link is listed at every layer it crosses, never counted.
	for _, l := range areaLinkLayers {
		r := snap.layers[l].resp
		if len(r.Doubtful) != 1 || r.Doubtful[0].Heard != 77 || r.Doubtful[0].Km <= areaLinkMaxKm || r.DoubtfulCrossing != 1 {
			t.Errorf("%s doubtful = %+v (%d)", l, r.Doubtful, r.DoubtfulCrossing)
		}
		for _, p := range r.Pairs {
			for _, e := range p.Top {
				if e.Heard == 77 || e.From.Pubkey == hidden || e.To.Pubkey == hidden {
					t.Errorf("%s pair %s–%s counts a doubtful or hidden link", l, p.A.Name, p.B.Name)
				}
			}
		}
	}
	// A hidden node is named nowhere in the answer.
	raw := snap.layers[DagiKommune].json
	if bytes.Contains(raw, []byte(hidden)) || bytes.Contains(raw, []byte("R roenne")) {
		t.Error("the hidden node is in the answer")
	}
}

// minHeard and maxKm are inclusive bounds.
func TestAreaLinksBoundsInclusive(t *testing.T) {
	nodes := []nodeInfo{alNode("nyborg", "repeater"), alNode("slagelse", "repeater")}
	p, q := areaLinkPlaces["nyborg"], areaLinkPlaces["slagelse"]
	km := haversineKm(p[0], p[1], q[0], q[1])
	opt := defaultAreaLinkOpts()
	opt.MaxKm = km
	snap := buildAreaLinks(alInput(t, nodes, []*NeighborEdge{alEdge("nyborg", "slagelse", opt.MinHeard)}), opt)
	if tot := snap.layers[DagiRegion].resp.Totals; tot.Placed != 1 {
		t.Errorf("a link at exactly minHeard and maxKm is not counted: %+v", tot)
	}
	opt.MaxKm = km - 0.001
	snap = buildAreaLinks(alInput(t, nodes, []*NeighborEdge{alEdge("nyborg", "slagelse", opt.MinHeard)}), opt)
	if tot := snap.layers[DagiRegion].resp.Totals; tot.Placed != 0 || tot.Doubtful != 1 {
		t.Errorf("a link just over maxKm is counted: %+v", tot)
	}
}

// An area whose repeaters have links, none of them out, is an island.
func TestAreaLinksIsolated(t *testing.T) {
	nodes := []nodeInfo{alNode("roenne", "repeater"), alNode("nexoe", "repeater"), alNode("nyborg", "repeater"), alNode("slagelse", "repeater"), alNode("odense", "repeater")}
	snap := buildAreaLinks(alInput(t, nodes, []*NeighborEdge{alEdge("roenne", "nexoe", 100), alEdge("nyborg", "slagelse", 30)}), defaultAreaLinkOpts())
	land := snap.layers[DagiLandsdel].resp
	if len(land.Isolated) != 1 || land.Isolated[0].Area.Code != dagiLandsdelBornholm || land.Isolated[0].Repeaters != 2 {
		t.Errorf("landsdel isolated = %+v, want Bornholm with 2 repeaters", land.Isolated)
	}
	// Bornholm shares its region with nothing linked: Hovedstaden is the island.
	reg := snap.layers[DagiRegion].resp
	if len(reg.Isolated) != 1 || reg.Isolated[0].Area.Code != alPlace(t, "roenne").Region.Code {
		t.Errorf("region isolated = %+v", reg.Isolated)
	}
	// Odense has no counted link at all, so it is no island: it is not seen.
	for _, a := range snap.layers[DagiKommune].resp.Isolated {
		if a.Area.Code == alPlace(t, "odense").Kommune.Code {
			t.Error("a kommune without a counted link is listed as an island")
		}
	}
}

// The busiest repeater and its share of the pair's heard, and the top cap.
func TestAreaLinksBusiestAndTopCap(t *testing.T) {
	nodes := []nodeInfo{alNode("nyborg", "repeater"), alNode("odense", "repeater"), alNode("slagelse", "repeater"), alNode("korsoer", "repeater")}
	edges := []*NeighborEdge{alEdge("nyborg", "slagelse", 60), alEdge("nyborg", "korsoer", 20), alEdge("odense", "korsoer", 20)}
	opt := defaultAreaLinkOpts()
	opt.TopN = 2
	snap := buildAreaLinks(alInput(t, nodes, edges), opt)
	p := alFind(snap.layers[DagiLandsdel].resp, dagiLandsdelFyn, alPlace(t, "slagelse").Landsdel.Code)
	if p == nil || p.Links != 3 || p.Heard != 100 || p.Repeaters != 4 {
		t.Fatalf("pair = %+v", p)
	}
	if p.Busiest == nil || p.Busiest.Pubkey != alPK("nyborg") || p.TopShare != 0.8 {
		t.Errorf("busiest = %+v share %v, want Nyborg 0.8", p.Busiest, p.TopShare)
	}
	if len(p.Top) != 2 || p.Top[0].Heard != 60 {
		t.Errorf("top = %+v, want 2 links, busiest first", p.Top)
	}
}

// The answer is the same bytes whatever order the graph hands the edges in.
func TestAreaLinksDeterministic(t *testing.T) {
	nodes := []nodeInfo{alNode("nyborg", "repeater"), alNode("odense", "repeater"), alNode("slagelse", "repeater"), alNode("korsoer", "repeater"),
		alNode("skagen", "repeater"), alNode("kbh", "repeater")}
	edges := []*NeighborEdge{alEdge("nyborg", "slagelse", 20), alEdge("odense", "korsoer", 20), alEdge("nyborg", "korsoer", 20),
		alEdge("slagelse", "kbh", 20), alEdge("odense", "nyborg", 20), alEdge("skagen", "kbh", 20), alEdge("skagen", "slagelse", 20)}
	first := buildAreaLinks(alInput(t, nodes, edges), defaultAreaLinkOpts())
	r := rand.New(rand.NewSource(1))
	for i := 0; i < 20; i++ {
		shuffled := append([]*NeighborEdge(nil), edges...)
		r.Shuffle(len(shuffled), func(a, b int) { shuffled[a], shuffled[b] = shuffled[b], shuffled[a] })
		again := buildAreaLinks(alInput(t, nodes, shuffled), defaultAreaLinkOpts())
		for _, l := range areaLinkLayers {
			if !bytes.Equal(first.layers[l].json, again.layers[l].json) {
				t.Fatalf("%s differs after a shuffle:\n%s\n%s", l, first.layers[l].json, again.layers[l].json)
			}
		}
	}
}

// The filtered edge set (M2's and #1037's input) is every counted link,
// sorted, with both ends' feature indices.
func TestAreaLinksFilteredEdgeSet(t *testing.T) {
	nodes := []nodeInfo{alNode("nyborg", "repeater"), alNode("odense", "repeater"), alNode("slagelse", "repeater"), alNode("odense", "repeater")}
	snap := buildAreaLinks(alInput(t, nodes, []*NeighborEdge{alEdge("slagelse", "nyborg", 30), alEdge("odense", "nyborg", 40)}), defaultAreaLinkOpts())
	if len(snap.edges) != 2 {
		t.Fatalf("edges = %+v", snap.edges)
	}
	for i, e := range snap.edges {
		if e.A >= e.B || e.Heard < 5 || e.Km <= 0 {
			t.Errorf("edge %d = %+v", i, e)
		}
		for end := 0; end < 2; end++ {
			for _, l := range areaLinkLayers {
				if e.At[end][l] < 0 {
					t.Errorf("edge %d end %d has no %s", i, end, l)
				}
			}
		}
	}
	if !(snap.edges[0].A < snap.edges[1].A || (snap.edges[0].A == snap.edges[1].A && snap.edges[0].B < snap.edges[1].B)) {
		t.Error("edge set not sorted")
	}
}

// An empty graph answers empty lists, never null.
func TestAreaLinksEmpty(t *testing.T) {
	snap := buildAreaLinks(alInput(t, nil, nil), defaultAreaLinkOpts())
	raw := string(snap.layers[DagiLandsdel].json)
	for _, k := range []string{`"pairs":[]`, `"isolated":[]`, `"doubtful":[]`, `"layer":"landsdel"`, `"hours":168`, `"minHeard":5`, `"maxKm":120`, `"roles":["repeater","room"]`} {
		if !strings.Contains(raw, k) {
			t.Errorf("%s missing in %s", k, raw)
		}
	}
}

// --- the endpoint -------------------------------------------------------

// The seed's nodes are repeaters: Aarhus C/N (0751, Østjylland), Kbh K,
// Odense (Fyn), Hvide Sande, Flensburg (abroad), and a blacklisted one.
func alSeedGraph(edges ...*NeighborEdge) *NeighborGraph {
	g := NewNeighborGraph()
	for _, e := range edges {
		g.edges[makeEdgeKey(e.NodeA, e.NodeB)] = e
	}
	g.builtAt = time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	return g
}

func newAreaLinksServer(t *testing.T, cfg *Config) (*Server, *mux.Router) {
	t.Helper()
	srv, router := newDagiServer(t, cfg, "memory")
	srv.store.signalStartupLoadDone() // the traffic walk waits for it (#1782 review F1)
	srv.neighborGraph.Store(alSeedGraph(
		&NeighborEdge{NodeA: pkDagi("1"), NodeB: pkDagi("5"), Count: 40}, // Aarhus C – Odense: Østjylland–Fyn, ~85 km
		&NeighborEdge{NodeA: pkDagi("1"), NodeB: pkDagi("2"), Count: 40}, // Aarhus C – Aarhus N: one kommune
		&NeighborEdge{NodeA: pkDagi("3"), NodeB: pkDagi("5"), Count: 40}, // Kbh K – Odense: over 120 km
		&NeighborEdge{NodeA: pkDagi("2"), NodeB: pkDagi("7"), Count: 40}, // Aarhus N – Hvide Sande: 130 km, doubtful
	))
	return srv, router
}

func TestAreaLinksEndpoint(t *testing.T) {
	_, router := newAreaLinksServer(t, dagiSeedConfig())
	var resp AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links", &resp)
	if resp.Layer != "landsdel" {
		t.Errorf("default layer = %q, want landsdel", resp.Layer)
	}
	if len(resp.Pairs) != 1 || alFind(resp, dagiLandsdelOestjylland, dagiLandsdelFyn) == nil {
		t.Errorf("pairs = %+v", resp.Pairs)
	}
	if len(resp.Doubtful) != 2 || resp.Totals.Doubtful != 2 || resp.Doubtful[0].Km != 129.9 || resp.BuiltAt != "2026-12-24T12:00:00Z" {
		t.Errorf("doubtful = %+v, totals %+v, builtAt %q", resp.Doubtful, resp.Totals, resp.BuiltAt)
	}
	// area= keeps only what touches the area.
	var fyn AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links?layer=landsdel&area="+dagiLandsdelFyn, &fyn)
	if fyn.Area == nil || fyn.Area.Code != dagiLandsdelFyn || len(fyn.Pairs) != 1 || fyn.Pairs[0].Links != 1 || fyn.Crossing != 1 || len(fyn.Doubtful) != 1 {
		t.Errorf("Fyn = %+v", fyn)
	}
	var aarhus AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links?layer=kommune&area=0751", &aarhus)
	if len(aarhus.Pairs) != 1 || aarhus.Within != 1 || aarhus.Crossing != 1 || len(aarhus.Doubtful) != 1 || aarhus.DoubtfulCrossing != 1 {
		t.Errorf("Aarhus = pairs %+v within %d crossing %d doubtful %+v", aarhus.Pairs, aarhus.Within, aarhus.Crossing, aarhus.Doubtful)
	}
	for _, bad := range []string{"?layer=postnummer", "?layer=x", "?layer=kommune&area=9999", "?layer=region&area=0751"} {
		if w := dagiGet(t, router, "/api/analytics/dagi-links"+bad); w.Code != 400 {
			t.Errorf("%s = %d, want 400", bad, w.Code)
		}
	}
}

func TestAreaLinksEndpointDagiOff(t *testing.T) {
	_, router := newAreaLinksServer(t, dagiOff())
	if w := dagiGet(t, router, "/api/analytics/dagi-links"); w.Code != 404 {
		t.Errorf("DAGI off = %d, want 404", w.Code)
	}
}

// A blacklist change is never served from the older build.
func TestAreaLinksEndpointFollowsBlacklist(t *testing.T) {
	cfg := dagiSeedConfig()
	_, router := newAreaLinksServer(t, cfg)
	var before AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links", &before)
	if alFind(before, dagiLandsdelOestjylland, dagiLandsdelFyn) == nil {
		t.Fatal("no Østjylland–Fyn pair to hide")
	}
	cfg.SetNodeBlacklist(append(append([]string(nil), cfg.NodeBlacklist...), pkDagi("5")))
	var after AreaLinksResponse
	w := dagiGet(t, router, "/api/analytics/dagi-links")
	if err := json.Unmarshal(w.Body.Bytes(), &after); err != nil {
		t.Fatal(err)
	}
	if alFind(after, dagiLandsdelOestjylland, dagiLandsdelFyn) != nil || strings.Contains(w.Body.String(), pkDagi("5")) {
		t.Errorf("the blacklisted Odense repeater is still served: %s", w.Body.String())
	}
	if after.Totals.Withheld != 2 {
		t.Errorf("withheld = %d, want 2", after.Totals.Withheld)
	}
}

// The tick that rebuilds the graph also builds the links, so a request
// reads a finished build.
func TestAreaLinksBuiltOnGraphTick(t *testing.T) {
	srv, _ := newAreaLinksServer(t, dagiSeedConfig())
	g := srv.neighborGraph.Load()
	srv.buildGraphFn = func() *NeighborGraph { return g }
	srv.recomputeNeighborGraphCacheTick(true)
	snap := srv.areaLinksSnap.Load()
	if snap == nil || snap.graph != srv.neighborGraph.Load() {
		t.Fatal("the graph tick did not build the area links")
	}
}

// --- perf -----------------------------------------------------------------

// alSynthetic is n repeaters spread over Denmark's bounding box (some land
// at sea or abroad, as real ones do) and e random links between nearby ones.
func alSynthetic(t testing.TB, n, e int) areaLinkInput {
	r := rand.New(rand.NewSource(42))
	nodes := make([]nodeInfo, n)
	for i := range nodes {
		role := "repeater"
		if i%7 == 0 {
			role = "companion"
		}
		nodes[i] = nodeInfo{PublicKey: fmt.Sprintf("%064x", i), Name: fmt.Sprintf("N%d", i), Role: role,
			Lat: 54.6 + r.Float64()*3.1, Lon: 8.1 + r.Float64()*4.5, HasGPS: i%10 != 0}
	}
	edges := make([]*NeighborEdge, 0, e)
	for len(edges) < e {
		a := r.Intn(n)
		b := (a + 1 + r.Intn(40)) % n
		edges = append(edges, &NeighborEdge{NodeA: nodes[a].PublicKey, NodeB: nodes[b].PublicKey, Count: 1 + r.Intn(400)})
	}
	return alInput(t, nodes, edges)
}

func BenchmarkAreaLinksBuild1x(b *testing.B) {
	in := alSynthetic(b, 1684, 4875)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildAreaLinks(in, defaultAreaLinkOpts())
	}
}

func BenchmarkAreaLinksBuild10x(b *testing.B) {
	in := alSynthetic(b, 16840, 48750)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildAreaLinks(in, defaultAreaLinkOpts())
	}
}

// The build at 10× the live graph (16,840 nodes, 48,750 edges) stays far
// under the 5-minute tick: the bound is 150 ms (best of 5). With -race, as in
// CI, the same build takes several times longer (311 ms on a CI runner), so the
// bound is 1.5 s there: it still catches a build that grows with n².
func TestAreaLinksBuildBudget(t *testing.T) {
	in := alSynthetic(t, 16840, 48750)
	best := time.Hour
	for i := 0; i < 5; i++ {
		start := time.Now()
		buildAreaLinks(in, defaultAreaLinkOpts())
		if d := time.Since(start); d < best {
			best = d
		}
	}
	t.Logf("area links build at 10x: %v", best)
	budget := 150 * time.Millisecond
	if raceBuild {
		budget = 1500 * time.Millisecond
	}
	if best > budget {
		t.Errorf("build took %v, budget %v", best, budget)
	}
}

// --- review fixes (F3, F7, F8) ----------------------------------------------

// An un-blacklist is served: the build kept under the blacklist is not
// served once the node is visible again (the visibilityGen guard alone).
func TestAreaLinksEndpointServesUnblacklist(t *testing.T) {
	cfg := dagiSeedConfig()
	_, router := newAreaLinksServer(t, cfg)
	orig := append([]string(nil), cfg.NodeBlacklist...)
	cfg.SetNodeBlacklist(append(append([]string(nil), orig...), pkDagi("5")))
	var hidden AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links", &hidden)
	if alFind(hidden, dagiLandsdelOestjylland, dagiLandsdelFyn) != nil {
		t.Fatal("the blacklisted Odense repeater is served")
	}
	cfg.SetNodeBlacklist(orig)
	var back AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links", &back)
	if alFind(back, dagiLandsdelOestjylland, dagiLandsdelFyn) == nil || back.Totals.Withheld != 0 {
		t.Errorf("the un-blacklisted Odense repeater is not served: pairs %+v, withheld %d", back.Pairs, back.Totals.Withheld)
	}
}

// The hidden-key snapshot moving on its own (an advert under a hidden name,
// no config change, the node list unchanged) is never served from the
// older build: the build records the snapshot's keyEpoch.
func TestAreaLinksEndpointFollowsHiddenKeys(t *testing.T) {
	srv, router := newAreaLinksServer(t, dagiSeedConfig())
	var before AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links", &before)
	if alFind(before, dagiLandsdelOestjylland, dagiLandsdelFyn) == nil {
		t.Fatal("no Østjylland–Fyn pair to hide")
	}
	gen, dagi := currentVisibilityGen(srv.cfg), srv.store.dagiSnapshot()
	st := srv.store
	st.hiddenBuildMu.Lock()
	next := hiddenIdentitySnapshot{vis: gen, pk: map[string]struct{}{pkDagi("5"): {}}, builtAt: time.Now()}
	if prev := st.hiddenSnap.Load(); prev != nil {
		next.maxTxID, next.coverGen = prev.maxTxID, prev.coverGen
	}
	st.publishHiddenLocked(&next, true)
	st.hiddenBuildMu.Unlock()
	if currentVisibilityGen(srv.cfg) != gen || srv.store.dagiSnapshot() != dagi {
		t.Fatal("the test moved more than the hidden keys")
	}
	w := dagiGet(t, router, "/api/analytics/dagi-links")
	var after AreaLinksResponse
	if err := json.Unmarshal(w.Body.Bytes(), &after); err != nil {
		t.Fatal(err)
	}
	if alFind(after, dagiLandsdelOestjylland, dagiLandsdelFyn) != nil || strings.Contains(w.Body.String(), pkDagi("5")) {
		t.Errorf("a key the hidden snapshot added is still served: %s", w.Body.String())
	}
	var fyn AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links?layer=landsdel&area="+dagiLandsdelFyn, &fyn)
	if len(fyn.Pairs) != 0 {
		t.Errorf("area= still serves the hidden key: %+v", fyn.Pairs)
	}
}

// The build hides by name prefix too, not only by key: the real predicate
// with a hiddenNamePrefixes config withholds the node and names it nowhere.
func TestAreaLinksHiddenByNamePrefix(t *testing.T) {
	nodes := []nodeInfo{alNode("nyborg", "repeater"), alNode("slagelse", "repeater"), alNode("odense", "repeater")}
	nodes[1].Name = "zzHidden Slagelse"
	in := alInput(t, nodes, []*NeighborEdge{alEdge("nyborg", "slagelse", 30), alEdge("odense", "nyborg", 40)})
	cfg := &Config{HiddenNamePrefixes: []string{"zzHidden"}}
	p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: cfg}
	in.hidden = p.hidesIdentity
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	if tot := snap.layers[DagiLandsdel].resp.Totals; tot.Withheld != 1 || tot.Placed != 1 {
		t.Errorf("totals = %+v, want the hidden-name link withheld", tot)
	}
	for _, l := range areaLinkLayers {
		raw := snap.layers[l].json
		if bytes.Contains(raw, []byte(alPK("slagelse"))) || bytes.Contains(raw, []byte("zzHidden")) {
			t.Errorf("%s names the hidden node: %s", l, raw)
		}
	}
}

// area= keeps only the picked area's island entry.
func TestAreaLinksForAreaIsland(t *testing.T) {
	nodes := []nodeInfo{alNode("roenne", "repeater"), alNode("nexoe", "repeater"), alNode("odense", "repeater"), alNode("nyborg", "repeater")}
	snap := buildAreaLinks(alInput(t, nodes, []*NeighborEdge{alEdge("roenne", "nexoe", 100), alEdge("odense", "nyborg", 30)}), defaultAreaLinkOpts())
	if n := len(snap.layers[DagiLandsdel].resp.Isolated); n != 2 {
		t.Fatalf("landsdel islands = %d, want Bornholm and Fyn", n)
	}
	idx := snap.dagi.idx
	fyn := idx.layers[DagiLandsdel].features[idx.layers[DagiLandsdel].byCode[dagiLandsdelFyn]].area
	r := snap.forArea(DagiLandsdel, fyn, defaultAreaLinkOpts())
	if len(r.Isolated) != 1 || r.Isolated[0].Area.Code != dagiLandsdelFyn {
		t.Errorf("Fyn's islands = %+v, want Fyn only", r.Isolated)
	}
}

// busiest is the repeater with the largest sum of heard over the pair's
// links, not an end of the most heard link; the API text says so.
func TestAreaLinksBusiestIsTheLargestSum(t *testing.T) {
	// A1–B1 50, A2–B2 30, A2–B3 30: Odense (A2) carries 60 of 110.
	nodes := []nodeInfo{alNode("nyborg", "repeater"), alNode("odense", "repeater"), alNode("slagelse", "repeater"), alNode("korsoer", "repeater"), alNode("kbh", "repeater")}
	nodes[4].Lat, nodes[4].Lon = 55.45, 11.45 // a third repeater in Vest- og Sydsjælland
	edges := []*NeighborEdge{alEdge("nyborg", "slagelse", 50), alEdge("odense", "korsoer", 30), alEdge("odense", "kbh", 30)}
	snap := buildAreaLinks(alInput(t, nodes, edges), defaultAreaLinkOpts())
	p := alFind(snap.layers[DagiLandsdel].resp, dagiLandsdelFyn, alPlace(t, "slagelse").Landsdel.Code)
	if p == nil || p.Links != 3 {
		t.Fatalf("pair = %+v", p)
	}
	if p.Busiest == nil || p.Busiest.Pubkey != alPK("odense") || p.TopShare != 0.545 {
		t.Errorf("busiest = %+v share %v, want Odense 0.545", p.Busiest, p.TopShare)
	}
	desc := routeDescriptions()["GET /api/analytics/dagi-links"].Description
	if strings.Contains(desc, "the repeater on the most heard of the pair's links") || !strings.Contains(desc, "largest sum of heard") {
		t.Errorf("the OpenAPI text does not say busiest is the largest sum of heard: %s", desc)
	}
}

// The serve-time staleness check is O(1): a cache hit compares pointers,
// the visibility generation and the hidden key epoch, with hiding
// configured (the seed has a blacklist and a hidden-name prefix). The
// timing is logged (go test -v -run TestAreaLinksCacheHitCost).
func TestAreaLinksCacheHitCost(t *testing.T) {
	srv, _ := newDagiServer(t, dagiSeedConfig(), "memory")
	srv.neighborGraph.Store(alSeedGraph(&NeighborEdge{NodeA: pkDagi("1"), NodeB: pkDagi("5"), Count: 40}))
	first := srv.areaLinks()
	rebuilt := false
	res := testing.Benchmark(func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if srv.areaLinks() != first {
				rebuilt = true
			}
		}
	})
	if rebuilt {
		t.Fatal("a cache hit rebuilt the area links")
	}
	t.Logf("area links cache hit: %d ns/op, %d allocs/op", res.NsPerOp(), res.AllocsPerOp())
}

// A rename to a hidden name reaches the node snapshot before the hidden
// snapshot is rebuilt: the DAGI snapshot in the serve check must catch it.
func TestAreaLinksEndpointFollowsRenameToHiddenPrefix(t *testing.T) {
	srv, router := newAreaLinksServer(t, dagiSeedConfig())
	var before AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links", &before)
	if alFind(before, dagiLandsdelOestjylland, dagiLandsdelFyn) == nil {
		t.Fatal("no pair to hide")
	}
	epoch := srv.hiddenKeyEpoch()
	if _, err := srv.db.conn.Exec(`UPDATE nodes SET name = 'zzHidden Odense' WHERE public_key = ?`, pkDagi("5")); err != nil {
		t.Fatal(err)
	}
	srv.store.InvalidateNodeCache()
	srv.store.getCachedNodesAndPM() // the node snapshot publishes, DAGI refreshes
	if srv.hiddenKeyEpoch() != epoch {
		t.Fatal("the hidden snapshot moved: this test isolates the node snapshot")
	}
	for _, u := range []string{"/api/analytics/dagi-links", "/api/analytics/dagi-links?layer=landsdel&area=" + dagiLandsdelFyn, "/api/analytics/dagi-links?layer=kommune"} {
		w := dagiGet(t, router, u)
		if b := w.Body.String(); strings.Contains(b, pkDagi("5")) || strings.Contains(b, "zzHidden") {
			t.Errorf("%s still names the renamed hidden node: %s", u, b)
		}
	}
}
