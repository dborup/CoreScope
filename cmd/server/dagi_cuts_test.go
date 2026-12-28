package main

// #1036 M2 — single points of failure per DAGI area: the repeaters whose
// removal cuts 3 or more of an area's repeaters off the largest network,
// and the separate networks (Bornholm), over M1's filtered edge set.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"testing"
	"time"
)

// More real places: Lolland-Falster, Bornholm, Fyn and Sjælland (checked in
// TestAreaCutsTestPlaces before anything relies on them).
var areaCutPlaces = map[string][2]float64{
	"odense":        {55.3959, 10.3883},
	"nyborg":        {55.3127, 10.7896},
	"svendborg":     {55.0598, 10.6068},
	"assens":        {55.2700, 9.9000},
	"korsoer":       {55.3300, 11.1400},
	"slagelse":      {55.4028, 11.3546},
	"naestved":      {55.2299, 11.7609},
	"soroe":         {55.4319, 11.5555},
	"holbaek":       {55.7156, 11.7137},
	"kalundborg":    {55.6795, 11.0886},
	"vordingborg":   {55.0080, 11.9105},
	"stubbekoebing": {54.8886, 12.0414},
	"nykoebing":     {54.7691, 11.8746},
	"sakskoebing":   {54.7997, 11.6454},
	"gedser":        {54.5800, 11.9270},
	"roenne":        {55.1009, 14.7066},
	"aakirkeby":     {55.0700, 14.9200},
	"nexoe":         {55.0600, 15.1300},
	"svaneke":       {55.1350, 15.1400},
	"gudhjem":       {55.2121, 14.9714},
	"allinge":       {55.2706, 14.8017},
	// The longest name has the highest key (alPK pads to the left), so a
	// lookup past every other key shows (TestAreaCutsSelfLoop).
	"allinge-with-a-long-name": {55.2706, 14.8017},
}

func acNode(name string) nodeInfo {
	p := areaCutPlaces[name]
	return nodeInfo{PublicKey: alPK(name), Name: "R " + name, Role: "repeater", Lat: p[0], Lon: p[1], HasGPS: true}
}

func acNodes(names ...string) []nodeInfo {
	out := make([]nodeInfo, len(names))
	for i, n := range names {
		out[i] = acNode(n)
	}
	return out
}

func acPlace(t *testing.T, name string) DagiPlace {
	t.Helper()
	p := areaCutPlaces[name]
	return dagiTestIndex(t).Lookup(p[0], p[1])
}

func TestAreaCutsTestPlaces(t *testing.T) {
	for _, n := range []string{"stubbekoebing", "nykoebing", "sakskoebing", "gedser"} {
		if k := acPlace(t, n).Kommune; k == nil || k.Name != "Guldborgsund" {
			t.Fatalf("%s is not in Guldborgsund: %+v", n, k)
		}
	}
	if k := acPlace(t, "vordingborg").Kommune; k == nil || k.Name != "Vordingborg" {
		t.Fatalf("Vordingborg: %+v", k)
	}
	for _, n := range []string{"odense", "nyborg", "svendborg", "assens"} {
		if l := acPlace(t, n).Landsdel; l == nil || l.Code != dagiLandsdelFyn {
			t.Fatalf("%s is not on Fyn", n)
		}
	}
	for _, n := range []string{"korsoer", "slagelse", "naestved", "soroe", "holbaek", "kalundborg"} {
		if l := acPlace(t, n).Landsdel; l == nil || l.Code == dagiLandsdelFyn || acPlace(t, n).Region.Code == acPlace(t, "odense").Region.Code {
			t.Fatalf("%s is not on Sjælland", n)
		}
	}
	for _, n := range []string{"roenne", "aakirkeby", "nexoe", "svaneke", "gudhjem", "allinge"} {
		if l := acPlace(t, n).Landsdel; l == nil || l.Code != dagiLandsdelBornholm {
			t.Fatalf("%s is not on Bornholm", n)
		}
	}
}

// lollandFalster: a Fyn ring, a link over Storebælt to Korsør, Korsør to
// Vordingborg, Vordingborg to Stubbekøbing, and three Guldborgsund
// repeaters that only Stubbekøbing hears. Every link heard 40 times.
func lollandFalster() ([]nodeInfo, []*NeighborEdge) {
	nodes := acNodes("odense", "nyborg", "korsoer", "vordingborg", "stubbekoebing", "nykoebing", "sakskoebing", "gedser")
	edges := []*NeighborEdge{
		alEdge("odense", "nyborg", 40), alEdge("nyborg", "korsoer", 40), alEdge("odense", "korsoer", 40),
		alEdge("korsoer", "vordingborg", 40), alEdge("vordingborg", "stubbekoebing", 40),
		alEdge("stubbekoebing", "nykoebing", 40), alEdge("stubbekoebing", "sakskoebing", 40), alEdge("stubbekoebing", "gedser", 40),
	}
	return nodes, edges
}

func acBuild(t testing.TB, nodes []nodeInfo, edges []*NeighborEdge) *areaLinksSnapshot {
	t.Helper()
	return buildAreaLinks(alInput(t, nodes, edges), defaultAreaLinkOpts())
}

func acArea(resp AreaCutsResponse, code string) *AreaCuts {
	for i := range resp.Areas {
		if resp.Areas[i].Area.Code == code {
			return &resp.Areas[i]
		}
	}
	return nil
}

func TestAreaCutsHangsOnOneRepeater(t *testing.T) {
	nodes, edges := lollandFalster()
	snap := acBuild(t, nodes, edges)
	guld := acPlace(t, "stubbekoebing")
	k := snap.layers[DagiKommune].cuts
	if len(k.Areas) != 1 {
		t.Fatalf("kommune areas with cuts = %+v, want Guldborgsund only", k.Areas)
	}
	a := acArea(k, guld.Kommune.Code)
	if a == nil || a.Repeaters != 4 || a.Separate != 0 || len(a.Cuts) != 1 {
		t.Fatalf("Guldborgsund = %+v", a)
	}
	c := a.Cuts[0]
	if c.Repeater.Pubkey != alPK("stubbekoebing") || c.Repeater.Name != "R stubbekoebing" || c.Repeater.Area.Code != guld.Kommune.Code {
		t.Errorf("cut repeater = %+v", c.Repeater)
	}
	if c.CutOff != 3 || c.CutOffHere != 3 || len(c.Areas) != 1 || c.Areas[0].Area.Code != guld.Kommune.Code || c.Areas[0].Count != 3 {
		t.Errorf("cut = %+v", c)
	}
	if k.Repeaters != 8 || k.MainRepeaters != 8 || len(k.Networks) != 0 {
		t.Errorf("repeaters %d main %d networks %+v", k.Repeaters, k.MainRepeaters, k.Networks)
	}
	// The same cut at landsdel and region, in Guldborgsund's landsdel.
	if a := acArea(snap.layers[DagiLandsdel].cuts, guld.Landsdel.Code); a == nil || len(a.Cuts) != 1 || a.Cuts[0].CutOffHere != 3 {
		t.Errorf("landsdel = %+v", snap.layers[DagiLandsdel].cuts.Areas)
	}
	if r := snap.layers[DagiRegion].cuts; len(r.Areas) != 1 || r.Areas[0].Area.Code != guld.Region.Code {
		t.Errorf("region = %+v", r.Areas)
	}
	// #1037: the snapshot says which repeaters a cut separates.
	got := snap.cutOffRepeaters(alPK("stubbekoebing"))
	want := []string{alPK("gedser"), alPK("nykoebing"), alPK("sakskoebing")}
	sort.Strings(want)
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("cutOffRepeaters = %v, want %v", got, want)
	}
	if snap.cutOffRepeaters(alPK("nykoebing")) != nil || snap.cutOffRepeaters("unknown") != nil {
		t.Error("a repeater that is no cut separates nothing")
	}
}

// Cuts of fewer than 3 repeaters are listed nowhere.
func TestAreaCutsBelowMinCutOff(t *testing.T) {
	nodes, edges := lollandFalster()
	snap := acBuild(t, nodes[:6], edges[:6]) // no Sakskøbing, no Gedser: Stubbekøbing cuts off 1, Vordingborg 2
	for _, l := range areaLinkLayers {
		if c := snap.layers[l].cuts; len(c.Areas) != 0 {
			t.Errorf("%s: %+v", l, c.Areas)
		}
	}
}

// A bridge between two areas: both its ends are cuts of the smaller side,
// and the cut repeater may be in the other area.
func TestAreaCutsBridgeBetweenAreas(t *testing.T) {
	nodes := acNodes("odense", "svendborg", "assens", "nyborg", "korsoer", "slagelse", "naestved", "soroe", "holbaek", "kalundborg")
	edges := []*NeighborEdge{
		alEdge("odense", "svendborg", 40), alEdge("svendborg", "assens", 40), alEdge("assens", "odense", 40),
		alEdge("nyborg", "odense", 40), alEdge("nyborg", "svendborg", 40),
		alEdge("nyborg", "korsoer", 40), // Storebælt, the only link
		alEdge("korsoer", "slagelse", 40), alEdge("slagelse", "naestved", 40), alEdge("naestved", "soroe", 40),
		alEdge("soroe", "holbaek", 40), alEdge("holbaek", "kalundborg", 40), alEdge("kalundborg", "korsoer", 40),
	}
	snap := acBuild(t, nodes, edges)
	land := snap.layers[DagiLandsdel].cuts
	fyn := acArea(land, dagiLandsdelFyn)
	if fyn == nil || len(fyn.Cuts) != 2 || fyn.Repeaters != 4 {
		t.Fatalf("Fyn = %+v", fyn)
	}
	// Korsør cuts all 4 off, Nyborg the other 3; sorted by cutOffHere.
	if fyn.Cuts[0].Repeater.Pubkey != alPK("korsoer") || fyn.Cuts[0].CutOffHere != 4 || fyn.Cuts[0].Repeater.Area.Code == dagiLandsdelFyn {
		t.Errorf("first cut = %+v", fyn.Cuts[0])
	}
	if fyn.Cuts[1].Repeater.Pubkey != alPK("nyborg") || fyn.Cuts[1].CutOffHere != 3 {
		t.Errorf("second cut = %+v", fyn.Cuts[1])
	}
	for _, a := range land.Areas {
		if a.Area.Code != dagiLandsdelFyn {
			t.Errorf("a ring on Sjælland has a cut: %+v", a)
		}
	}
}

// A two-path ring has no cut.
func TestAreaCutsRingHasNoCut(t *testing.T) {
	nodes := acNodes("odense", "svendborg", "assens", "nyborg", "korsoer", "slagelse")
	edges := []*NeighborEdge{
		alEdge("odense", "assens", 40), alEdge("assens", "svendborg", 40), alEdge("svendborg", "korsoer", 40),
		alEdge("korsoer", "slagelse", 40), alEdge("slagelse", "nyborg", 40), alEdge("nyborg", "odense", 40),
	}
	snap := acBuild(t, nodes, edges)
	for _, l := range areaLinkLayers {
		if c := snap.layers[l].cuts; len(c.Areas) != 0 || len(c.Networks) != 0 || c.MainRepeaters != 6 {
			t.Errorf("%s: %+v", l, c)
		}
	}
}

// Bornholm is a separate network, never a cut, even when a chain inside
// it would cut 3 off.
func TestAreaCutsSeparateNetwork(t *testing.T) {
	nodes, edges := lollandFalster()
	nodes = append(nodes, acNodes("roenne", "aakirkeby", "nexoe", "svaneke", "gudhjem", "allinge")...)
	edges = append(edges, alEdge("roenne", "aakirkeby", 40), alEdge("aakirkeby", "nexoe", 40), alEdge("nexoe", "svaneke", 40),
		alEdge("svaneke", "gudhjem", 40), alEdge("gudhjem", "allinge", 40))
	snap := acBuild(t, nodes, edges)
	land := snap.layers[DagiLandsdel].cuts
	if acArea(land, dagiLandsdelBornholm) != nil {
		t.Errorf("Bornholm is listed as a cut: %+v", land.Areas)
	}
	if len(land.Networks) != 1 || land.Networks[0].Repeaters != 6 || len(land.Networks[0].Areas) != 1 ||
		land.Networks[0].Areas[0].Area.Code != dagiLandsdelBornholm || land.Networks[0].Areas[0].Count != 6 {
		t.Fatalf("networks = %+v", land.Networks)
	}
	if land.Repeaters != 14 || land.MainRepeaters != 8 {
		t.Errorf("repeaters %d main %d", land.Repeaters, land.MainRepeaters)
	}
	bh := snap.forAreaCuts(DagiLandsdel, DagiArea{Code: dagiLandsdelBornholm, Name: "Bornholm"})
	if len(bh.Areas) != 1 || bh.Areas[0].Repeaters != 6 || bh.Areas[0].Separate != 6 || len(bh.Areas[0].Cuts) != 0 || len(bh.Networks) != 1 {
		t.Errorf("Bornholm with area= = %+v", bh)
	}
	fyn := snap.forAreaCuts(DagiLandsdel, DagiArea{Code: dagiLandsdelFyn, Name: "Fyn"})
	if len(fyn.Areas) != 1 || fyn.Areas[0].Repeaters != 2 || fyn.Areas[0].Separate != 0 || len(fyn.Networks) != 0 {
		t.Errorf("Fyn with area= = %+v", fyn)
	}
}

// The area= answer keeps a separate network that has only one of its
// repeaters in the area: the page counts the networks from this list.
func TestAreaCutsNetworkAcrossAreas(t *testing.T) {
	nodes, edges := lollandFalster()
	nodes = append(nodes, acNodes("holbaek", "kalundborg", "soroe", "assens")...)
	edges = append(edges, alEdge("holbaek", "kalundborg", 40), alEdge("kalundborg", "soroe", 40), alEdge("kalundborg", "assens", 40))
	fyn := acBuild(t, nodes, edges).forAreaCuts(DagiLandsdel, DagiArea{Code: dagiLandsdelFyn, Name: "Fyn"})
	if len(fyn.Areas) != 1 || fyn.Areas[0].Repeaters != 3 || fyn.Areas[0].Separate != 1 || len(fyn.Networks) != 1 || fyn.Networks[0].Repeaters != 4 {
		t.Fatalf("Fyn with area= = %+v", fyn)
	}
}

// A second path heard exactly MinHeard times counts and removes the cut;
// heard once fewer, it does not.
func TestAreaCutsThresholdEdge(t *testing.T) {
	guld := acPlace(t, "stubbekoebing").Kommune.Code
	for _, tc := range []struct {
		heard int
		cut   bool
	}{{areaLinkMinHeard, false}, {areaLinkMinHeard - 1, true}} {
		nodes, edges := lollandFalster()
		edges = append(edges, alEdge("nykoebing", "vordingborg", tc.heard))
		snap := acBuild(t, nodes, edges)
		a := acArea(snap.layers[DagiKommune].cuts, guld)
		if got := a != nil && len(a.Cuts) == 1; got != tc.cut {
			t.Errorf("heard %d: cut %v, want %v (%+v)", tc.heard, got, tc.cut, a)
		}
	}
}

// A hidden repeater leaves no name and no trace; the totals say links were
// withheld.
func TestAreaCutsHiddenRepeater(t *testing.T) {
	nodes, edges := lollandFalster()
	in := alInput(t, nodes, edges)
	in.hidden = func(pk, _ string) bool { return pk == alPK("stubbekoebing") }
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	for _, l := range areaLinkLayers {
		raw := string(snap.layers[l].cutsJSON)
		if strings.Contains(raw, alPK("stubbekoebing")) || strings.Contains(raw, "stubbekoebing") {
			t.Errorf("%s names the hidden repeater: %s", l, raw)
		}
		c := snap.layers[l].cuts
		if c.Totals.Withheld != 4 || len(c.Areas) != 0 {
			t.Errorf("%s: withheld %d, areas %+v", l, c.Totals.Withheld, c.Areas)
		}
	}
	if snap.cutOffRepeaters(alPK("stubbekoebing")) != nil {
		t.Error("the hidden repeater separates something")
	}
}

func TestAreaCutsDeterministic(t *testing.T) {
	nodes, edges := lollandFalster()
	nodes = append(nodes, acNodes("roenne", "aakirkeby", "nexoe")...)
	edges = append(edges, alEdge("roenne", "aakirkeby", 40), alEdge("aakirkeby", "nexoe", 40))
	first := acBuild(t, nodes, edges)
	r := rand.New(rand.NewSource(7))
	for i := 0; i < 10; i++ {
		e := append([]*NeighborEdge(nil), edges...)
		r.Shuffle(len(e), func(a, b int) { e[a], e[b] = e[b], e[a] })
		n := append([]nodeInfo(nil), nodes...)
		r.Shuffle(len(n), func(a, b int) { n[a], n[b] = n[b], n[a] })
		again := acBuild(t, n, e)
		for _, l := range areaLinkLayers {
			if !bytes.Equal(first.layers[l].cutsJSON, again.layers[l].cutsJSON) {
				t.Fatalf("%s differs after a shuffle:\n%s\n%s", l, first.layers[l].cutsJSON, again.layers[l].cutsJSON)
			}
		}
	}
}

func TestAreaCutsEmpty(t *testing.T) {
	snap := buildAreaLinks(alInput(t, nil, nil), defaultAreaLinkOpts())
	raw := string(snap.layers[DagiKommune].cutsJSON)
	for _, k := range []string{`"layer":"kommune"`, `"areas":[]`, `"networks":[]`, `"repeaters":0`, `"mainRepeaters":0`, `"minCutOff":3`, `"minHeard":5`, `"maxKm":120`, `"hours":168`, `"totals":{`} {
		if !strings.Contains(raw, k) {
			t.Errorf("%s missing in %s", k, raw)
		}
	}
}

// --- the endpoint -------------------------------------------------------

func TestAreaCutsEndpoint(t *testing.T) {
	srv, router := newAreaLinksServer(t, dagiSeedConfig())
	readyCuts(t, srv)
	var resp AreaCutsResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links/cuts", &resp)
	// The seed: Aarhus N – Aarhus C – Odense, a chain of 3 (no cut of 3).
	if resp.Layer != "landsdel" || resp.Repeaters != 3 || resp.MainRepeaters != 3 || len(resp.Areas) != 0 || len(resp.Networks) != 0 {
		t.Errorf("default = %+v", resp)
	}
	if resp.Rules.MinCutOff != 3 || resp.Rules.MinHeard != 5 || resp.BuiltAt != "2026-12-24T12:00:00Z" || resp.Totals.Doubtful != 2 {
		t.Errorf("rules %+v builtAt %q totals %+v", resp.Rules, resp.BuiltAt, resp.Totals)
	}
	var fyn AreaCutsResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links/cuts?layer=landsdel&area="+dagiLandsdelFyn, &fyn)
	if fyn.Area == nil || fyn.Area.Code != dagiLandsdelFyn || len(fyn.Areas) != 1 || fyn.Areas[0].Repeaters != 1 {
		t.Errorf("Fyn = %+v", fyn)
	}
	var k AreaCutsResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links/cuts?layer=kommune&area=0751", &k)
	if k.Layer != "kommune" || len(k.Areas) != 1 || k.Areas[0].Repeaters != 2 || k.Areas[0].Area.Code != "0751" {
		t.Errorf("Aarhus = %+v", k)
	}
	for _, bad := range []string{"?layer=postnummer", "?layer=x", "?layer=kommune&area=9999", "?layer=region&area=0751"} {
		if w := dagiGet(t, router, "/api/analytics/dagi-links/cuts"+bad); w.Code != 400 {
			t.Errorf("%s = %d, want 400", bad, w.Code)
		}
	}
}

func TestAreaCutsEndpointDagiOff(t *testing.T) {
	_, router := newAreaLinksServer(t, dagiOff())
	if w := dagiGet(t, router, "/api/analytics/dagi-links/cuts"); w.Code != 404 {
		t.Errorf("DAGI off = %d, want 404", w.Code)
	}
}

// A blacklist change is never served from the older build.
func TestAreaCutsEndpointFollowsBlacklist(t *testing.T) {
	cfg := dagiSeedConfig()
	srv, router := newAreaLinksServer(t, cfg)
	readyCuts(t, srv)
	var before AreaCutsResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links/cuts", &before)
	cfg.SetNodeBlacklist(append(append([]string(nil), cfg.NodeBlacklist...), pkDagi("5")))
	w := dagiGet(t, router, "/api/analytics/dagi-links/cuts")
	var after AreaCutsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &after); err != nil {
		t.Fatal(err)
	}
	if before.Repeaters != 3 || after.Repeaters != 2 || after.Totals.Withheld != 2 || strings.Contains(w.Body.String(), pkDagi("5")) {
		t.Errorf("before %d, after %d (withheld %d): %s", before.Repeaters, after.Repeaters, after.Totals.Withheld, w.Body.String())
	}
}

// The graph tick builds the cuts with the links.
func TestAreaCutsBuiltOnGraphTick(t *testing.T) {
	srv, _ := newAreaLinksServer(t, dagiSeedConfig())
	readyCuts(t, srv)
	g := srv.neighborGraph.Load()
	srv.buildGraphFn = func() *NeighborGraph { return g }
	srv.recomputeNeighborGraphCacheTick(true)
	snap := srv.areaLinksSnap.Load()
	if snap == nil || len(snap.layers[DagiLandsdel].cutsJSON) == 0 || snap.layers[DagiLandsdel].cuts.Repeaters != 3 {
		t.Fatal("the graph tick did not build the cuts")
	}
}

// --- perf -----------------------------------------------------------------

// acSynthetic is n repeaters spread over Denmark's bounding box (some at sea
// or abroad, as real ones are) and e links between repeaters at most about
// 40 km apart, so nearly every link on land is placed: a graph shaped like
// the live one (plan §5: 1,684 nodes, 4,875 resolved edges).
func acSynthetic(t testing.TB, n, e int) areaLinkInput {
	r := rand.New(rand.NewSource(1036))
	nodes := make([]nodeInfo, n)
	const cell = 0.35 // degrees, about 39 km north-south and 22 km east-west
	grid := map[[2]int][]int{}
	cellOf := func(lat, lon float64) [2]int { return [2]int{int(lat / cell), int(lon / cell)} }
	for i := range nodes {
		lat, lon := 54.6+r.Float64()*3.1, 8.1+r.Float64()*4.5
		nodes[i] = nodeInfo{PublicKey: fmt.Sprintf("%064x", i), Name: fmt.Sprintf("N%d", i), Role: "repeater", Lat: lat, Lon: lon, HasGPS: true}
		c := cellOf(lat, lon)
		grid[c] = append(grid[c], i)
	}
	edges := make([]*NeighborEdge, 0, e)
	for len(edges) < e {
		a := r.Intn(n)
		c := cellOf(nodes[a].Lat, nodes[a].Lon)
		near := grid[[2]int{c[0] + r.Intn(3) - 1, c[1] + r.Intn(3) - 1}]
		if len(near) == 0 {
			continue
		}
		b := near[r.Intn(len(near))]
		if a == b {
			continue
		}
		edges = append(edges, &NeighborEdge{NodeA: nodes[a].PublicKey, NodeB: nodes[b].PublicKey, Count: 5 + r.Intn(400)})
	}
	return alInput(t, nodes, edges)
}

// acChain is n repeaters on Fyn in one chain: every inner repeater is a cut,
// and the middle ones cut off half. The worst case for counting what each
// cut cuts off (O(n²/4) visits), far from any mesh.
func acChain(t testing.TB, n int) areaLinkInput {
	nodes := make([]nodeInfo, n)
	for i := range nodes {
		nodes[i] = nodeInfo{PublicKey: fmt.Sprintf("%064x", i), Name: fmt.Sprintf("C%d", i), Role: "repeater",
			Lat: 55.10 + 0.35*float64(i)/float64(n), Lon: 10.10 + 0.50*float64(i%97)/97, HasGPS: true}
	}
	edges := make([]*NeighborEdge, n-1)
	for i := range edges {
		edges[i] = &NeighborEdge{NodeA: nodes[i].PublicKey, NodeB: nodes[i+1].PublicKey, Count: 40}
	}
	return alInput(t, nodes, edges)
}

func benchAreaCuts(b *testing.B, in areaLinkInput) {
	placed, _, _, _, names := filterAreaLinks(in, defaultAreaLinkOpts())
	b.ReportMetric(float64(len(placed)), "placed")
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildAreaCuts(in.dagi.idx, placed, names)
	}
}

func BenchmarkAreaCuts1x(b *testing.B)       { benchAreaCuts(b, acSynthetic(b, 1684, 4875)) }
func BenchmarkAreaCuts10x(b *testing.B)      { benchAreaCuts(b, acSynthetic(b, 16840, 48750)) }
func BenchmarkAreaCutsSparse1x(b *testing.B) { benchAreaCuts(b, acSynthetic(b, 1684, 1684)) }
func BenchmarkAreaCutsSparse10x(b *testing.B) {
	benchAreaCuts(b, acSynthetic(b, 16840, 16840))
}
func BenchmarkAreaCutsChain1x(b *testing.B)  { benchAreaCuts(b, acChain(b, 1684)) }
func BenchmarkAreaCutsChain10x(b *testing.B) { benchAreaCuts(b, acChain(b, 16840)) }

// The whole build (M1's links and the cuts) on the local synthetic graph.
func BenchmarkAreaLinksAndCutsBuild10x(b *testing.B) {
	in := acSynthetic(b, 16840, 48750)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildAreaLinks(in, defaultAreaLinkOpts())
	}
}

// The cuts at 10× the live graph, dense and sparse, stay far under the
// 5-minute tick: 100 ms (best of 5), 1 s with -race.
func TestAreaCutsBuildBudget(t *testing.T) {
	budget := 100 * time.Millisecond
	if raceBuild {
		budget = time.Second
	}
	for _, e := range []int{48750, 16840} {
		in := acSynthetic(t, 16840, e)
		placed, _, _, _, names := filterAreaLinks(in, defaultAreaLinkOpts())
		best := time.Hour
		var c [dagiLayerCount]AreaCutsResponse
		for i := 0; i < 5; i++ {
			start := time.Now()
			c, _ = buildAreaCuts(in.dagi.idx, placed, names)
			if d := time.Since(start); d < best {
				best = d
			}
		}
		t.Logf("area cuts at 10x, %d edges (%d placed): %v; kommune areas with cuts %d, networks %d, main %d of %d", e, len(placed), best,
			len(c[DagiKommune].Areas), len(c[DagiKommune].Networks), c[DagiKommune].MainRepeaters, c[DagiKommune].Repeaters)
		if best > budget {
			t.Errorf("%d edges: cuts took %v, budget %v", e, best, budget)
		}
	}
}

// A neighbour edge whose ends differ only in case is a self-loop once
// lowercased (review): it adds no repeater and no link to the cuts, and
// never shifts another repeater's area (nor panics).
func TestAreaCutsSelfLoop(t *testing.T) {
	nodes, edges := lollandFalster()
	nodes = append(nodes, acNode("allinge-with-a-long-name"))
	edges = append(edges, &NeighborEdge{NodeA: strings.ToUpper(alPK("allinge-with-a-long-name")), NodeB: alPK("allinge-with-a-long-name"), Count: 40},
		&NeighborEdge{NodeA: strings.ToUpper(alPK("gedser")), NodeB: alPK("gedser"), Count: 40})
	snap := acBuild(t, nodes, edges)
	k := snap.layers[DagiKommune].cuts
	if k.Repeaters != 8 || len(k.Networks) != 0 {
		t.Errorf("repeaters %d networks %+v", k.Repeaters, k.Networks)
	}
	guld := acPlace(t, "stubbekoebing").Kommune.Code
	if a := acArea(k, guld); a == nil || a.Repeaters != 4 || len(a.Cuts) != 1 || a.Cuts[0].CutOffHere != 3 {
		t.Errorf("Guldborgsund = %+v", a)
	}
}

// M1 counts no self-loop either: not a link, not placed, not in the edge
// set and not within an area (review F1).
func TestAreaLinksSelfLoopIsNoLink(t *testing.T) {
	nodes, edges := lollandFalster()
	want := acBuild(t, nodes, edges)
	edges = append(edges, &NeighborEdge{NodeA: strings.ToUpper(alPK("gedser")), NodeB: alPK("gedser"), Count: 40})
	got := acBuild(t, nodes, edges)
	w, g := want.layers[DagiKommune], got.layers[DagiKommune]
	if g.resp.Totals != w.resp.Totals || len(got.edges) != len(want.edges) {
		t.Errorf("totals %+v edges %d, want %+v and %d", g.resp.Totals, len(got.edges), w.resp.Totals, len(want.edges))
	}
	guld := acPlace(t, "gedser").Kommune.Code
	if g.within[guld] != w.within[guld] {
		t.Errorf("within Guldborgsund = %d, want %d", g.within[guld], w.within[guld])
	}
}

// A chain lists at most areaCutMaxPerArea cuts per area, the largest first,
// and says how many there are; area= keeps both.
func TestAreaCutsListIsCapped(t *testing.T) {
	snap := buildAreaLinks(acChain(t, 400), defaultAreaLinkOpts())
	capped := 0
	for _, l := range areaLinkLayers {
		for _, a := range snap.layers[l].cuts.Areas {
			if len(a.Cuts) > areaCutMaxPerArea || a.CutsTotal < len(a.Cuts) || (a.CutsTotal > areaCutMaxPerArea) != (len(a.Cuts) < a.CutsTotal) {
				t.Fatalf("%s %s: %d listed of %d", l, a.Area.Code, len(a.Cuts), a.CutsTotal)
			}
			if a.CutsTotal > areaCutMaxPerArea {
				capped++
			}
			for i := 1; i < len(a.Cuts); i++ {
				if a.Cuts[i].CutOffHere > a.Cuts[i-1].CutOffHere {
					t.Fatalf("%s %s: not the largest first", l, a.Area.Code)
				}
			}
			// The listed ones are the largest: in a chain that splits in the
			// middle, the first cuts off half of the area's own repeaters.
			if a.CutsTotal > areaCutMaxPerArea && a.Cuts[0].CutOffHere < a.Repeaters/3 {
				t.Fatalf("%s %s: the first listed cut cuts off %d of %d", l, a.Area.Code, a.Cuts[0].CutOffHere, a.Repeaters)
			}
			one := snap.forAreaCuts(l, a.Area).Areas[0]
			if len(one.Cuts) != len(a.Cuts) || one.CutsTotal != a.CutsTotal {
				t.Fatalf("%s %s with area=: %d of %d, want %d of %d", l, a.Area.Code, len(one.Cuts), one.CutsTotal, len(a.Cuts), a.CutsTotal)
			}
		}
	}
	if capped == 0 {
		t.Fatal("the chain has no area over the cap")
	}
}
