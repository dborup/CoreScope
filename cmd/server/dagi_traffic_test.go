package main

// #1036 M3 — real traffic across DAGI area boundaries: the walk's rules
// (once per packet, never a 1-byte or shared prefix, flood only, the
// blacklist), the busiest repeater and its sole share, the merge into M1's
// pairs (links without traffic and the reverse, hidden repeaters counted
// but never named), the background build, the endpoint and the budget.

import (
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// trNode is a repeater at one of areaLinkPlaces with a key that starts with
// prefix (unique 2- and 3-byte prefixes unless a test shares them).
func trNode(place, prefix string) nodeInfo {
	n := nodeInfo{PublicKey: prefix + strings.Repeat("0", 64-len(prefix)), Name: "T " + place + " " + prefix, Role: "repeater"}
	if p, ok := areaLinkPlaces[place]; ok {
		n.Lat, n.Lon, n.HasGPS = p[0], p[1], true
	} else if p, ok := trPlaces[place]; ok {
		n.Lat, n.Lon, n.HasGPS = p[0], p[1], true
	}
	return n
}

// trPlaces are places of the traffic tests only, beside areaLinkPlaces.
var trPlaces = map[string][2]float64{
	"stevns": {55.40, 12.28}, // Stevns, Vest- og Sydsjælland: 119.45 km from Odense
}

// trCode is p's area code at layer l (a links layer).
func trCode(p DagiPlace, l DagiLayer) string {
	switch l {
	case DagiRegion:
		return p.Region.Code
	case DagiLandsdel:
		return p.Landsdel.Code
	}
	return p.Kommune.Code
}

// trBuckets is the sum of every bucket of tot: it equals HopPairs.
func trBuckets(tot AreaTrafficTotals) int {
	return tot.Placed + tot.OneByte + tot.Withheld + tot.Unresolved + tot.Unplaced + tot.TooFar
}

// trTx is one transmission with one observation per path, all on route
// (RouteFlood, RouteDirect, ...).
func trTx(route int, paths ...string) trafficTx {
	tx := trafficTx{}
	for _, p := range paths {
		tx.observations = append(tx.observations, &StoreObs{PathJSON: p, wireRoute: uint8(route + 1)})
	}
	return tx
}

func trPath(hops ...string) string {
	if len(hops) == 0 {
		return "[]"
	}
	return `["` + strings.Join(hops, `","`) + `"]`
}

// The test network: Odense and Nyborg on Fyn (two kommuner), Slagelse and
// Korsør in one kommune of Vest- og Sydsjælland, one repeater in Flensburg
// (abroad), one without a position, and two that share the 2-byte prefix
// 2208 (unique only at 3 bytes).
func trNodes() []nodeInfo {
	return []nodeInfo{
		trNode("odense", "aa01"), trNode("nyborg", "bb02"), trNode("slagelse", "cc03"), trNode("korsoer", "dd04"),
		trNode("flensburg", "ff06"), trNode("", "1107"), trNode("kbh", "220801"), trNode("roenne", "220802"),
	}
}

func trInput(t testing.TB, nodes []nodeInfo, txs []trafficTx) areaTrafficInput {
	t.Helper()
	m := newDagiMembership(dagiTestIndex(t))
	m.Refresh(nodes)
	return areaTrafficInput{txs: txs, r: newPropResolver(nodes, nil, nil), dagi: m.Snapshot(), hours: 168,
		builtAt: time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)}
}

// trFind is the snapshot's pair between the areas with codes a and b.
func trFind(s *areaTrafficSnapshot, l DagiLayer, a, b string) *areaTrafficPair {
	feats := s.idx.layers[l].features
	for i := range s.layers[l] {
		p := &s.layers[l][i]
		ca, cb := feats[p.a].area.Code, feats[p.b].area.Code
		if (ca == a && cb == b) || (ca == b && cb == a) {
			return p
		}
	}
	return nil
}

// One packet heard by three observers, two of them over the same
// crossing, counts once per pair; its direction is the path's order.
func TestAreaTrafficOncePerPacket(t *testing.T) {
	in := trInput(t, trNodes(), []trafficTx{
		trTx(RouteFlood, trPath("aa01", "bb02", "cc03"), trPath("bb02", "cc03"), trPath("aa01", "bb02", "dd04")),
	})
	s := buildAreaTraffic(in)
	ny, sl := alPlace(t, "nyborg"), alPlace(t, "slagelse")
	p := trFind(s, DagiLandsdel, ny.Landsdel.Code, sl.Landsdel.Code)
	if p == nil || p.packets != 1 {
		t.Fatalf("Fyn–Vest- og Sydsjælland = %+v, want 1 packet", p)
	}
	fynIsA := s.idx.layers[DagiLandsdel].features[p.a].area.Code == ny.Landsdel.Code
	if (fynIsA && (p.ab != 1 || p.ba != 0)) || (!fynIsA && (p.ab != 0 || p.ba != 1)) {
		t.Errorf("direction ab/ba = %d/%d, want Fyn → Sjælland only", p.ab, p.ba)
	}
	// Odense → Nyborg is a kommune crossing inside Fyn: counted once too.
	if k := trFind(s, DagiKommune, alPlace(t, "odense").Kommune.Code, ny.Kommune.Code); k == nil || k.packets != 1 {
		t.Errorf("Odense–Nyborg kommune pair = %+v", k)
	}
	if trFind(s, DagiLandsdel, alPlace(t, "odense").Landsdel.Code, ny.Landsdel.Code) != nil {
		t.Error("a crossing inside one landsdel made a landsdel pair")
	}
	if s.totals.Packets != 1 || s.crossing[DagiLandsdel] != 1 || s.crossing[DagiKommune] != 1 {
		t.Errorf("packets %d, crossing landsdel %d kommune %d", s.totals.Packets, s.crossing[DagiLandsdel], s.crossing[DagiKommune])
	}
	// Hop pairs: 2 + 1 + 2, all placed.
	if s.totals.HopPairs != 5 || s.totals.Placed != 5 {
		t.Errorf("hop pairs %d placed %d, want 5/5", s.totals.HopPairs, s.totals.Placed)
	}
}

// Nyborg carried the packet on every copy that crossed (sole); Slagelse
// on two of three.
func TestAreaTrafficBusiestAndSole(t *testing.T) {
	in := trInput(t, trNodes(), []trafficTx{
		trTx(RouteFlood, trPath("bb02", "cc03"), trPath("bb02", "dd04"), trPath("bb02", "cc03")),
		trTx(RouteFlood, trPath("aa01", "dd04")),
	})
	s := buildAreaTraffic(in)
	p := trFind(s, DagiLandsdel, alPlace(t, "nyborg").Landsdel.Code, alPlace(t, "slagelse").Landsdel.Code)
	if p == nil || p.packets != 2 || p.repeaters != 4 {
		t.Fatalf("pair = %+v, want 2 packets over 4 repeaters", p)
	}
	if len(p.top) != 4 {
		t.Fatalf("top = %+v", p.top)
	}
	byKey := map[string]areaTrafficRep{}
	for _, r := range p.top {
		byKey[r.pk[:4]] = r
	}
	if r := byKey["dd04"]; r.packets != 2 || r.sole != 1 {
		t.Errorf("Korsør = %+v, want 2 packets, 1 sole", r)
	}
	if r := byKey["bb02"]; r.packets != 1 || r.sole != 1 {
		t.Errorf("Nyborg = %+v, want 1 packet, 1 sole", r)
	}
	if r := byKey["cc03"]; r.packets != 1 || r.sole != 0 {
		t.Errorf("Slagelse = %+v, want 1 packet, not sole", r)
	}
	// Ties by packets go to the lower key: Korsør (2) first, then
	// Nyborg/Odense/Slagelse (1) by key.
	if p.top[0].pk[:4] != "dd04" || p.top[1].pk[:4] != "aa01" {
		t.Errorf("top order = %s, %s", p.top[0].pk[:4], p.top[1].pk[:4])
	}
}

// A 1-byte hop, a shared 2-byte prefix, an unpositioned or foreign
// repeater break the pair: nothing is guessed across them, and each is
// counted in its bucket. A 3-byte hop that is unique is placed.
func TestAreaTrafficNeverGuesses(t *testing.T) {
	in := trInput(t, trNodes(), []trafficTx{
		trTx(RouteFlood, `["aa","bb"]`),                  // 1-byte
		trTx(RouteFlood, trPath("bb02", "2208")),         // shared prefix
		trTx(RouteFlood, trPath("bb02", "1107")),         // no position
		trTx(RouteFlood, trPath("bb02", "ff06")),         // abroad
		trTx(RouteFlood, trPath("bb02", "9999")),         // unknown
		trTx(RouteFlood, trPath("cc0300", "220801")),     // 3-byte, unique: Slagelse → København
		trTx(RouteFlood, trPath("bb02", "1107", "cc03")), // a gap is not bridged
	})
	s := buildAreaTraffic(in)
	tot := s.totals
	if tot.OneByte != 1 || tot.Unresolved != 2 || tot.Unplaced != 4 || tot.Placed != 1 || tot.TooFar != 0 || tot.HopPairs != 8 || trBuckets(tot) != tot.HopPairs {
		t.Errorf("totals = %+v", tot)
	}
	if tot.Packets != 7 {
		t.Errorf("packets = %d, want 7", tot.Packets)
	}
	ny, sl, kbh := alPlace(t, "nyborg"), alPlace(t, "slagelse"), alPlace(t, "kbh")
	if p := trFind(s, DagiKommune, ny.Kommune.Code, sl.Kommune.Code); p != nil {
		t.Errorf("Nyborg–Slagelse bridged over an unplaced hop: %+v", p)
	}
	if p := trFind(s, DagiKommune, sl.Kommune.Code, kbh.Kommune.Code); p == nil || p.packets != 1 {
		t.Errorf("the 3-byte crossing = %+v", p)
	}
	if s.crossing[DagiKommune] != 1 {
		t.Errorf("kommune crossing packets = %d, want 1", s.crossing[DagiKommune])
	}
}

// M1's rule that a link over areaLinkMaxKm (120 km) is never counted holds
// for a hop pair too: two placed repeaters further apart make no crossing
// (on live data such a hop is mostly a hash collision or a wrong
// position) and are counted as tooFar, so the buckets still add up. The
// distance is M1's haversineKm between the two advertised positions.
// A repeater without a position cannot be judged: its hop pairs stay
// unplaced (the area needs the position before the distance can), as in
// M1, where unpositioned comes before doubtful. The packet's other hop
// pairs still count.
func TestAreaTrafficTooFar(t *testing.T) {
	km := func(a, b [2]float64) float64 { return haversineKm(a[0], a[1], b[0], b[1]) }
	ap, tp := areaLinkPlaces, trPlaces
	// The distances this test rests on.
	if d := km(ap["skagen"], ap["slagelse"]); d <= areaLinkMaxKm {
		t.Fatalf("Skagen–Slagelse is %.1f km", d)
	}
	if d := km(ap["kbh"], ap["roenne"]); d <= areaLinkMaxKm {
		t.Fatalf("København–Rønne is %.1f km", d)
	}
	if d := km(ap["nyborg"], ap["kbh"]); d <= areaLinkMaxKm || d > areaLinkMaxKm+1 {
		t.Fatalf("Nyborg–København is %.1f km, want just over %v", d, areaLinkMaxKm)
	}
	if d := km(ap["odense"], tp["stevns"]); d >= areaLinkMaxKm || d < areaLinkMaxKm-1 {
		t.Fatalf("Odense–Stevns is %.1f km, want just under %v", d, areaLinkMaxKm)
	}
	nodes := append(trNodes(), trNode("skagen", "5a09"), trNode("stevns", "5b0a"))
	in := trInput(t, nodes, []trafficTx{
		trTx(RouteFlood, trPath("5a09", "cc03")),         // Skagen → Slagelse, 262 km
		trTx(RouteFlood, trPath("220801", "220802")),     // København → Rønne, 149 km (3-byte hops)
		trTx(RouteFlood, trPath("bb02", "220801")),       // Nyborg → København, 120.3 km: just over
		trTx(RouteFlood, trPath("aa01", "5b0a")),         // Odense → Stevns, 119.4 km: just under
		trTx(RouteFlood, trPath("5a09", "1107")),         // Skagen → no position: unplaced, not too far
		trTx(RouteFlood, trPath("5a09", "cc03", "bb02")), // the far hop drops, Slagelse → Nyborg counts
	})
	s := buildAreaTraffic(in)
	tot := s.totals
	if tot.HopPairs != 7 || tot.TooFar != 4 || tot.Placed != 2 || tot.Unplaced != 1 || trBuckets(tot) != tot.HopPairs {
		t.Errorf("totals = %+v", tot)
	}
	if tot.PlacedShare != 0.286 {
		t.Errorf("placed share = %v, want 0.286 (2 of 7)", tot.PlacedShare)
	}
	if tot.Packets != 6 {
		t.Errorf("packets = %d, want 6", tot.Packets)
	}
	sk, sl, ny, od, kbh, ro := alPlace(t, "skagen"), alPlace(t, "slagelse"), alPlace(t, "nyborg"), alPlace(t, "odense"), alPlace(t, "kbh"), alPlace(t, "roenne")
	st := dagiTestIndex(t).Lookup(tp["stevns"][0], tp["stevns"][1])
	for _, l := range areaLinkLayers {
		code := func(p DagiPlace) string { return trCode(p, l) }
		if p := trFind(s, l, code(sk), code(sl)); p != nil {
			t.Errorf("%v: Skagen–Slagelse counted: %+v", l, p)
		}
		if l != DagiRegion { // both in Hovedstaden
			if p := trFind(s, l, code(kbh), code(ro)); p != nil {
				t.Errorf("%v: København–Rønne counted: %+v", l, p)
			}
		}
		if p := trFind(s, l, code(ny), code(kbh)); p != nil {
			t.Errorf("%v: Nyborg–København (just over) counted: %+v", l, p)
		}
	}
	// Fyn ↔ Vest- og Sydsjælland: Odense → Stevns (just under) and the
	// third packet's Slagelse → Nyborg, one each way.
	if code := od.Landsdel.Code; code != ny.Landsdel.Code || st.Landsdel.Code != sl.Landsdel.Code {
		t.Fatalf("landsdele: Odense %s, Nyborg %s, Stevns %s, Slagelse %s", code, ny.Landsdel.Code, st.Landsdel.Code, sl.Landsdel.Code)
	}
	p := trFind(s, DagiLandsdel, od.Landsdel.Code, st.Landsdel.Code)
	if p == nil || p.packets != 2 || p.ab+p.ba != 2 || p.ab != 1 {
		t.Errorf("Fyn–Vest- og Sydsjælland = %+v, want 2 packets, one each way", p)
	}
	if s.crossing[DagiLandsdel] != 2 {
		t.Errorf("landsdel crossing packets = %d, want 2", s.crossing[DagiLandsdel])
	}
}

// hopTooFar's bounds only skip work: it answers as haversineKm > maxKm
// does, for random pairs over Denmark and beyond, and for pairs bisected to
// within a millimetre of 120 km in every direction (where the bounds must
// leave the call to haversineKm).
func TestHopTooFarMatchesHaversine(t *testing.T) {
	r := rand.New(rand.NewSource(120))
	check := func(a, b trafficPos) {
		t.Helper()
		want := haversineKm(a.lat, a.lon, b.lat, b.lon) > areaLinkMaxKm
		if got := hopTooFar(a, b); got != want {
			t.Fatalf("hopTooFar(%+v, %+v) = %v, haversineKm %.9f km", a, b, got, haversineKm(a.lat, a.lon, b.lat, b.lon))
		}
	}
	for i := 0; i < 200000; i++ {
		a := newTrafficPos(53+r.Float64()*6, 6+r.Float64()*10)
		b := newTrafficPos(a.lat+(r.Float64()-0.5)*4, a.lon+(r.Float64()-0.5)*6)
		check(a, b)
	}
	for i := 0; i < 2000; i++ {
		a := newTrafficPos(54.5+r.Float64()*3.3, 8+r.Float64()*7)
		dir := r.Float64() * 2 * math.Pi
		if i < 8 { // due north, east, south, west and between
			dir = float64(i) * math.Pi / 4
		}
		at := func(f float64) trafficPos { // f degrees of latitude along dir
			return newTrafficPos(a.lat+f*math.Cos(dir), a.lon+f*math.Sin(dir)/a.cosLat)
		}
		lo, hi := 0.0, 4.0
		for k := 0; k < 80; k++ {
			mid := (lo + hi) / 2
			if b := at(mid); haversineKm(a.lat, a.lon, b.lat, b.lon) > areaLinkMaxKm {
				hi = mid
			} else {
				lo = mid
			}
		}
		check(a, at(lo))
		check(a, at(hi))
		check(a, at(lo*0.99999))
		check(a, at(hi*1.00001))
	}
}

// Direct copies, bridge TX copies and zero- or one-hop paths count no hop
// pair; a packet with only those is not in Packets.
func TestAreaTrafficFloodOnly(t *testing.T) {
	tx := trTx(RouteFlood, trPath("bb02", "cc03"))
	tx.observations[0].Direction = "tx"
	in := trInput(t, trNodes(), []trafficTx{
		trTx(RouteDirect, trPath("bb02", "cc03")),
		tx,
		trTx(RouteFlood, trPath("bb02")),
		trTx(RouteFlood, trPath()),
		trTx(RouteFlood, `not json`),
	})
	s := buildAreaTraffic(in)
	if s.totals.Packets != 0 || s.totals.HopPairs != 0 || len(s.layers[DagiKommune]) != 0 {
		t.Errorf("totals %+v, kommune pairs %d", s.totals, len(s.layers[DagiKommune]))
	}
	// The same packet heard flood by one observer and direct by another
	// counts its flood copy only.
	mixed := trTx(RouteFlood, trPath("bb02", "cc03"))
	mixed.observations = append(mixed.observations, &StoreObs{PathJSON: trPath("aa01", "cc03"), wireRoute: RouteDirect + 1})
	s = buildAreaTraffic(trInput(t, trNodes(), []trafficTx{mixed}))
	if s.totals.HopPairs != 1 || trFind(s, DagiKommune, alPlace(t, "odense").Kommune.Code, alPlace(t, "slagelse").Kommune.Code) != nil {
		t.Errorf("direct copy counted: %+v", s.totals)
	}
}

// A blacklisted repeater breaks the pair, as M1 withholds its links: the
// hop pairs on either side are counted as withheld and no crossing
// through it is counted.
func TestAreaTrafficBlacklistWithheld(t *testing.T) {
	nodes := trNodes()
	in := trInput(t, nodes, []trafficTx{trTx(RouteFlood, trPath("aa01", "bb02", "cc03"))})
	in.blacklisted = func(pk string) bool { return strings.HasPrefix(pk, "bb02") }
	s := buildAreaTraffic(in)
	if s.totals.Withheld != 2 || s.totals.Placed != 0 {
		t.Errorf("totals = %+v, want 2 withheld", s.totals)
	}
	if len(s.layers[DagiKommune]) != 0 || len(s.layers[DagiLandsdel]) != 0 {
		t.Errorf("a crossing through a blacklisted repeater was counted")
	}
	if strings.Contains(fmt.Sprintf("%+v", s.layers), "bb02") {
		t.Error("the blacklisted key is in the snapshot")
	}
}

// An echo of the same repeater twice in a row is no hop pair.
func TestAreaTrafficEcho(t *testing.T) {
	s := buildAreaTraffic(trInput(t, trNodes(), []trafficTx{trTx(RouteFlood, trPath("bb02", "bb02", "cc03"))}))
	if s.totals.HopPairs != 1 || s.totals.Placed != 1 {
		t.Errorf("totals = %+v", s.totals)
	}
}

// Memory is bounded by area pairs: at most areaTrafficTopN repeaters are
// kept per pair, and pairs are at most the layer's area pairs.
func TestAreaTrafficBounded(t *testing.T) {
	in := trSynthetic(t, 400, 4000, 3)
	s := buildAreaTraffic(in)
	for _, l := range areaLinkLayers {
		n := len(s.idx.layers[l].features)
		if len(s.layers[l]) > n*(n-1)/2 {
			t.Errorf("%s: %d pairs for %d areas", l, len(s.layers[l]), n)
		}
		for _, p := range s.layers[l] {
			if len(p.top) > areaTrafficTopN || p.repeaters < len(p.top) {
				t.Fatalf("%s: top %d of %d repeaters", l, len(p.top), p.repeaters)
			}
		}
	}
	if len(s.layers[DagiKommune]) == 0 {
		t.Fatal("the synthetic network crossed no kommune border")
	}
}

// The walk runs on the copy without the store's lock: its input holds no
// store, and it runs while ingest appends observations to the copied
// transmissions under s.mu (as ingest does), with no data race (-race).
func TestAreaTrafficWalkHoldsNoStoreLock(t *testing.T) {
	ty := reflect.TypeOf(areaTrafficInput{})
	for i := 0; i < ty.NumField(); i++ {
		if f := ty.Field(i).Type; f == reflect.TypeOf(&PacketStore{}) || f == reflect.TypeOf(&sync.RWMutex{}) {
			t.Fatalf("areaTrafficInput.%s reaches the store", ty.Field(i).Name)
		}
	}
	store := NewPacketStore(nil, nil)
	rt := RouteFlood
	for i := 0; i < 2000; i++ {
		store.packets = append(store.packets, &StoreTx{ID: i + 1, RouteType: &rt,
			Observations: []*StoreObs{{PathJSON: trPath("bb02", "cc03")}}})
	}
	txs, _, _ := store.copyAreaTrafficTxs(time.Time{})
	in := trInput(t, trNodes(), txs)
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() { // ingest: appends under the write lock while the walk runs
		defer close(done)
		for n := 0; ; n++ {
			select {
			case <-stop:
				return
			default:
			}
			store.mu.Lock()
			tx := store.packets[n%len(store.packets)]
			tx.Observations = append(tx.Observations, &StoreObs{PathJSON: trPath("aa01", "dd04")})
			store.mu.Unlock()
		}
	}()
	for i := 0; i < 5; i++ {
		if s := buildAreaTraffic(in); s.totals.Packets != 2000 || s.totals.Placed != 2000 {
			t.Fatalf("the walk saw observations past the copy: %+v", s.totals)
		}
	}
	close(stop)
	<-done
}

// --- the merge into M1's pairs -------------------------------------------

// A pair with links and no traffic keeps traffic.packets 0; a pair with
// traffic and no counted link is listed with links 0 after the linked
// ones; the totals say how many of each and what share was placed.
func TestAreaLinksMergeTraffic(t *testing.T) {
	nodes := trNodes()
	// Links: Odense–Slagelse (Fyn–Vest- og Sydsjælland). Traffic: Korsør →
	// København (Vest- og Sydsjælland–Byen København), no link.
	edges := []*NeighborEdge{{NodeA: nodes[0].PublicKey, NodeB: nodes[2].PublicKey, Count: 30}}
	tin := trInput(t, nodes, []trafficTx{trTx(RouteFlood, trPath("dd0400", "220801")), trTx(RouteFlood, `["aa","bb"]`)})
	traffic := buildAreaTraffic(tin)
	in := areaLinkInput{edges: edges, nodes: nodes, dagi: tin.dagi, hours: 168, builtAt: tin.builtAt, traffic: traffic}
	land := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiLandsdel].resp
	fyn, vs, kbh := alPlace(t, "odense").Landsdel.Code, alPlace(t, "slagelse").Landsdel.Code, alPlace(t, "kbh").Landsdel.Code
	if len(land.Pairs) != 2 {
		t.Fatalf("pairs = %+v", land.Pairs)
	}
	linked, onlyTraffic := alFind(land, fyn, vs), alFind(land, vs, kbh)
	if linked == nil || linked.Links != 1 || linked.Traffic == nil || linked.Traffic.Packets != 0 {
		t.Errorf("linked pair = %+v", linked)
	}
	if onlyTraffic == nil || onlyTraffic.Links != 0 || onlyTraffic.Traffic == nil || onlyTraffic.Traffic.Packets != 1 || onlyTraffic.Busiest != nil || len(onlyTraffic.Top) != 0 {
		t.Fatalf("traffic-only pair = %+v", onlyTraffic)
	}
	if land.Pairs[0].Links != 1 {
		t.Error("the traffic-only pair is listed before the linked one")
	}
	tr := onlyTraffic.Traffic
	// Korsør and the København repeater carried one packet each: the tie
	// goes to the lower key (220801…), named with its own landsdel.
	if tr.Busiest == nil || tr.Busiest.Pubkey != nodes[6].PublicKey || tr.BusiestPackets != 1 || tr.BusiestShare != 1 || tr.BusiestSoleShare != 1 || tr.Repeaters != 2 {
		t.Fatalf("traffic = %+v", tr)
	}
	if tr.Busiest.Area.Code != kbh || len(tr.Top) != 2 || tr.Top[1].Node == nil || tr.Top[1].Node.Area.Code != vs {
		t.Errorf("busiest area = %+v, top %+v", tr.Busiest.Area, tr.Top)
	}
	if (tr.AToB == 1) != (onlyTraffic.A.Code == vs) || tr.AToB+tr.BToA != 1 {
		t.Errorf("direction a→b %d b→a %d (a = %s)", tr.AToB, tr.BToA, onlyTraffic.A.Code)
	}
	tt := land.Traffic
	if tt == nil || tt.Packets != 2 || tt.HopPairs != 2 || tt.Placed != 1 || tt.OneByte != 1 || tt.PlacedShare != 0.5 ||
		tt.CrossingPackets != 1 || tt.PairsLinksOnly != 1 || tt.PairsTrafficOnly != 1 || tt.BuiltAt != "2026-12-25T12:00:00Z" {
		t.Errorf("traffic totals = %+v", tt)
	}
}

// Linked pairs with equal links and heard sort by packets, also when no
// traffic-only pair is added.
func TestAreaLinksMergeSortsByPackets(t *testing.T) {
	nodes := trNodes()
	// Odense–Slagelse (Fyn–VS) and Korsør–København (VS–Byen København,
	// about 100 km): one link each, heard 30 each; packets only on
	// Fyn–VS, which the codes alone put after Byen København–VS.
	edges := []*NeighborEdge{{NodeA: nodes[0].PublicKey, NodeB: nodes[2].PublicKey, Count: 30}, {NodeA: nodes[3].PublicKey, NodeB: nodes[6].PublicKey, Count: 30}}
	tin := trInput(t, nodes, []trafficTx{trTx(RouteFlood, trPath("aa01", "cc03"))})
	in := areaLinkInput{edges: edges, nodes: nodes, dagi: tin.dagi, hours: 168, builtAt: tin.builtAt, traffic: buildAreaTraffic(tin)}
	land := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiLandsdel].resp
	if len(land.Pairs) != 2 || land.Traffic.PairsTrafficOnly != 0 || land.Pairs[1].Links != 1 {
		t.Fatalf("pairs = %+v", land.Pairs)
	}
	first := land.Pairs[0]
	if first.Traffic.Packets != 1 || first.A.Code != alPlace(t, "korsoer").Landsdel.Code || first.B.Code != alPlace(t, "odense").Landsdel.Code {
		t.Errorf("first pair = %s–%s with %d packets, want Vest- og Sydsjælland–Fyn", first.A.Code, first.B.Code, first.Traffic.Packets)
	}
}

// Before the first traffic build the links are served as M1 serves them,
// with traffic null on the response and its pairs.
func TestAreaLinksMergeNoTrafficYet(t *testing.T) {
	nodes := trNodes()
	edges := []*NeighborEdge{{NodeA: nodes[0].PublicKey, NodeB: nodes[2].PublicKey, Count: 30}}
	in := alInput(t, nodes, edges)
	land := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiLandsdel]
	if land.resp.Traffic != nil || len(land.resp.Pairs) != 1 || land.resp.Pairs[0].Traffic != nil {
		t.Errorf("resp = %+v", land.resp)
	}
	if !strings.Contains(string(land.json), `"traffic":null`) {
		t.Errorf("json has no traffic null: %s", land.json)
	}
}

// A hidden repeater is counted (its packets stay in the pair, it is one of
// the repeaters) but never named: when it is the busiest, busiest is null
// and busiestWithheld is set; in the top list it has no node.
func TestAreaLinksMergeTrafficHidden(t *testing.T) {
	nodes := trNodes()
	tin := trInput(t, nodes, []trafficTx{
		trTx(RouteFlood, trPath("bb02", "cc03")), trTx(RouteFlood, trPath("bb02", "dd04")), trTx(RouteFlood, trPath("aa01", "cc03")),
	})
	traffic := buildAreaTraffic(tin)
	in := areaLinkInput{nodes: nodes, dagi: tin.dagi, hours: 168, builtAt: tin.builtAt, traffic: traffic,
		hidden: func(pk, name string) bool { return strings.HasPrefix(pk, "bb02") }}
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	land := snap.layers[DagiLandsdel]
	p := alFind(land.resp, alPlace(t, "nyborg").Landsdel.Code, alPlace(t, "slagelse").Landsdel.Code)
	if p == nil || p.Traffic == nil || p.Traffic.Packets != 3 || p.Traffic.Repeaters != 4 {
		t.Fatalf("pair = %+v", p)
	}
	tr := p.Traffic
	if tr.Busiest != nil || !tr.BusiestWithheld || tr.BusiestPackets != 2 {
		t.Errorf("busiest = %+v withheld %v packets %d", tr.Busiest, tr.BusiestWithheld, tr.BusiestPackets)
	}
	if len(tr.Top) == 0 || tr.Top[0].Node != nil || !tr.Top[0].Hidden || tr.Top[0].Packets != 2 {
		t.Errorf("top = %+v", tr.Top)
	}
	if strings.Contains(string(land.json), "bb02") || strings.Contains(string(land.json), nodes[1].Name) {
		t.Errorf("the hidden repeater is named: %s", land.json)
	}
}

// area= keeps the traffic-only pairs that touch the area.
func TestAreaLinksForAreaKeepsTrafficOnly(t *testing.T) {
	nodes := trNodes()
	tin := trInput(t, nodes, []trafficTx{trTx(RouteFlood, trPath("dd0400", "220801"))})
	in := areaLinkInput{nodes: nodes, dagi: tin.dagi, hours: 168, builtAt: tin.builtAt, traffic: buildAreaTraffic(tin)}
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	vs := alPlace(t, "korsoer").Landsdel
	resp := snap.forArea(DagiLandsdel, *vs, defaultAreaLinkOpts())
	if len(resp.Pairs) != 1 || resp.Pairs[0].Traffic == nil || resp.Pairs[0].Traffic.Packets != 1 || resp.Crossing != 0 {
		t.Errorf("Vest- og Sydsjælland = %+v", resp)
	}
}

// --- the background build and the endpoint --------------------------------

// The seed server's store holds no packets: the build publishes an empty
// snapshot, the links pick it up (traffic not null) without a request
// building anything new, and DAGI off still answers 404.
func TestAreaTrafficRecomputeAndEndpoint(t *testing.T) {
	srv, router := newAreaLinksServer(t, dagiSeedConfig())
	srv.recomputeAreaTraffic()
	ts := srv.areaTrafficSnap.Load()
	if ts == nil {
		t.Fatal("no traffic snapshot after the build")
	}
	links := srv.areaLinksSnap.Load()
	if links == nil || links.traffic != ts {
		t.Fatal("the traffic build did not rebuild the links on it")
	}
	var resp AreaLinksResponse
	w := dagiGet(t, router, "/api/analytics/dagi-links")
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Traffic == nil || resp.Traffic.Packets != 0 || resp.Traffic.PairsLinksOnly != 1 {
		t.Errorf("traffic = %+v", resp.Traffic)
	}
	if srv.areaLinksSnap.Load() != links {
		t.Error("the request rebuilt the links")
	}
	off, _ := newAreaLinksServer(t, dagiOff())
	off.recomputeAreaTraffic()
	if off.areaTrafficSnap.Load() != nil {
		t.Error("a traffic build ran with DAGI off")
	}
}

// A links build made before the first walk is not served once a walk is
// published: areaLinks keys its cache on the traffic snapshot too (review
// F2). Here the walk is published without the links rebuild that
// recomputeAreaTraffic does, as when a request built the links between
// the walk's Store and its own areaLinks call.
func TestAreaLinksRebuildWhenTrafficMoves(t *testing.T) {
	srv, router := newAreaLinksServer(t, dagiSeedConfig())
	before := srv.areaLinks()
	if before == nil || before.traffic != nil {
		t.Fatalf("links before the walk = %+v", before)
	}
	walk := buildAreaTraffic(areaTrafficInput{r: srv.store.relayResolver(), dagi: srv.store.dagiSnapshot()})
	srv.areaTrafficSnap.Store(walk)
	var resp AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links", &resp)
	if resp.Traffic == nil {
		t.Fatal("the links built before the walk were served: traffic is null")
	}
	if got := srv.areaLinksSnap.Load(); got == before || got.traffic != walk {
		t.Error("the links were not rebuilt on the walk")
	}
}

// Until the first walk ran, the loop tries again every retry; after it,
// every interval.
func TestAreaTrafficLoopRetriesUntilFirstBuild(t *testing.T) {
	var mu sync.Mutex
	var calls []time.Time
	ready := 3
	build := func() areaTrafficTry {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, time.Now())
		if len(calls) >= ready {
			return areaTrafficBuilt
		}
		return areaTrafficNotReady
	}
	stop := make(chan struct{})
	go runAreaTrafficLoop(build, time.Hour, 5*time.Millisecond, nil, stop)
	deadline := time.Now().Add(10 * time.Second)
	for {
		mu.Lock()
		n := len(calls)
		mu.Unlock()
		if n >= ready || time.Now().After(deadline) {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond) // ten more retries' worth: none may come
	close(stop)
	mu.Lock()
	defer mu.Unlock()
	if len(calls) != ready {
		t.Errorf("builds = %d, want %d (retries until the first, then the hour)", len(calls), ready)
	}
}

// #1855 (review of PR 1758, N1): a "not ready" try after the first build
// still waits the full interval, not the retry. Mutant M11 (done =
// last == areaTrafficBuilt, so the loop forgets the earlier build) retries
// after the second try and fails here.
func TestAreaTrafficLoopNotReadyAfterBuildWaitsInterval(t *testing.T) {
	const interval = 40 * time.Millisecond
	var mu sync.Mutex
	var calls []time.Time
	build := func() areaTrafficTry {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, time.Now())
		if len(calls) == 1 {
			return areaTrafficBuilt
		}
		return areaTrafficNotReady // the snapshot or the resolver dropped out
	}
	stop := make(chan struct{})
	go runAreaTrafficLoop(build, interval, time.Millisecond, nil, stop)
	deadline := time.Now().Add(10 * time.Second)
	for {
		mu.Lock()
		n := len(calls)
		mu.Unlock()
		if n >= 4 || time.Now().After(deadline) {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	close(stop)
	mu.Lock()
	defer mu.Unlock()
	if len(calls) < 4 {
		t.Fatalf("builds = %d in 10 s, want at least 4", len(calls))
	}
	for i := 1; i < 4; i++ {
		if gap := calls[i].Sub(calls[i-1]); gap < interval {
			t.Errorf("try %d came %v after the one before, want the interval %v (no retry after the first build)", i+1, gap, interval)
		}
	}
}

// A walk that panicked is not tried again every retry (it would log the
// same stack every 10 s for as long as the process runs, review F8): the
// loop waits the interval, also before the first walk ran.
func TestAreaTrafficLoopWaitsAfterPanic(t *testing.T) {
	var mu sync.Mutex
	calls := 0
	build := func() areaTrafficTry {
		mu.Lock()
		defer mu.Unlock()
		calls++
		return areaTrafficFailed
	}
	stop := make(chan struct{})
	go runAreaTrafficLoop(build, time.Hour, 5*time.Millisecond, nil, stop)
	time.Sleep(60 * time.Millisecond) // a dozen retries' worth: none may come
	close(stop)
	mu.Lock()
	defer mu.Unlock()
	if calls != 1 {
		t.Errorf("builds = %d, want 1 (a panic waits the hour)", calls)
	}
}

// A walk that panics is recovered, logged once and reported as failed,
// not as not ready yet.
func TestAreaTrafficRecomputeRecoversPanic(t *testing.T) {
	srv, _ := newAreaLinksServer(t, dagiSeedConfig())
	if got := srv.recomputeAreaTraffic(); got != areaTrafficBuilt {
		t.Fatalf("first walk = %v, want built", got)
	}
	srv.store.mu.Lock()
	srv.store.packets = append(srv.store.packets, nil) // the copy dereferences it
	srv.store.mu.Unlock()
	if got := srv.recomputeAreaTraffic(); got != areaTrafficFailed {
		t.Errorf("a panicking walk = %v, want failed", got)
	}
	srv.store.mu.Lock()
	srv.store.packets = srv.store.packets[:len(srv.store.packets)-1]
	srv.store.mu.Unlock()
}

// With DAGI off no loop is started at all (review F8): it would wake every
// 10 s for as long as the process runs.
func TestAreaTrafficNoLoopWithDagiOff(t *testing.T) {
	stop := make(chan struct{})
	defer close(stop)
	off, _ := newAreaLinksServer(t, dagiOff())
	if off.startAreaTrafficRecomputer(time.Hour, stop) {
		t.Error("the traffic loop started with DAGI off")
	}
	if got := off.recomputeAreaTraffic(); got != areaTrafficNotReady {
		t.Errorf("a walk with DAGI off = %v, want not ready", got)
	}
	on, _ := newAreaLinksServer(t, dagiSeedConfig())
	if !on.startAreaTrafficRecomputer(time.Hour, stop) {
		t.Error("the traffic loop did not start with DAGI on")
	}
}

// The store copy is headers only (observation slices and route state), so
// it costs O(transmissions) under the read lock, and it skips nothing the
// walk needs.
func TestAreaTrafficStoreCopy(t *testing.T) {
	store := NewPacketStore(nil, nil)
	rt := RouteFlood
	for i := 0; i < 3; i++ {
		tx := &StoreTx{ID: i + 1, RouteType: &rt}
		tx.Observations = []*StoreObs{{PathJSON: trPath("bb02", "cc03")}}
		store.packets = append(store.packets, tx)
	}
	txs, _, _ := store.copyAreaTrafficTxs(time.Time{})
	if len(txs) != 3 || len(txs[0].observations) != 1 || !txs[0].route.hasRouteType || txs[0].route.routeType != RouteFlood {
		t.Fatalf("copy = %+v", txs)
	}
	// The flood rule falls back to the transmission's route type.
	s := buildAreaTraffic(trInput(t, trNodes(), txs))
	if s.totals.Packets != 3 || s.totals.Placed != 3 {
		t.Errorf("totals = %+v", s.totals)
	}
}

// Two builds of the same data give the same snapshot.
func TestAreaTrafficDeterministic(t *testing.T) {
	in := trSynthetic(t, 300, 3000, 3)
	a, b := buildAreaTraffic(in), buildAreaTraffic(in)
	if fmt.Sprintf("%+v %+v", a.totals, a.layers) != fmt.Sprintf("%+v %+v", b.totals, b.layers) {
		t.Error("two builds differ")
	}
}

// --- perf -----------------------------------------------------------------

// trSynthetic is n repeaters spread over Denmark's bounding box with
// unique 2-byte prefixes (one in ten without a position), and txs flood
// transmissions with obs observations each of 2 to 7 hops: neighbouring
// keys, so a path stays local, with one in eight hops a 1-byte hash.
func trSynthetic(t testing.TB, n, txs, obs int) areaTrafficInput {
	return trSyntheticBox(t, n, txs, obs, 54.6, 3.1)
}

// trSyntheticBox is trSynthetic with the repeaters' latitudes in
// [lat0, lat0+latSpan]. With a span of 1° every hop is under M1's 120 km
// (at most 111 km north-south, a few km east-west), so no hop is too far
// and every placed hop pair does the crossing work.
func trSyntheticBox(t testing.TB, n, txs, obs int, lat0, latSpan float64) areaTrafficInput {
	r := rand.New(rand.NewSource(1036))
	nodes := make([]nodeInfo, n)
	for i := range nodes {
		nodes[i] = nodeInfo{PublicKey: fmt.Sprintf("%04x%060x", i+1, i), Name: fmt.Sprintf("N%d", i), Role: "repeater",
			Lat: lat0 + r.Float64()*latSpan, Lon: 8.1 + r.Float64()*4.5, HasGPS: i%10 != 0}
	}
	sortNodesByLon(nodes)
	list := make([]trafficTx, txs)
	var sb strings.Builder
	for i := range list {
		start := r.Intn(n)
		for k := 0; k < obs; k++ {
			sb.Reset()
			sb.WriteByte('[')
			hops := 2 + r.Intn(6)
			at := start
			for h := 0; h < hops; h++ {
				if h > 0 {
					sb.WriteByte(',')
				}
				at = (at + 1 + r.Intn(5)) % n
				if r.Intn(8) == 0 {
					fmt.Fprintf(&sb, `"%s"`, nodes[at].PublicKey[:2])
				} else {
					fmt.Fprintf(&sb, `"%s"`, nodes[at].PublicKey[:4])
				}
			}
			sb.WriteByte(']')
			list[i].observations = append(list[i].observations, &StoreObs{PathJSON: sb.String(), wireRoute: RouteFlood + 1})
		}
	}
	return trInput(t, nodes, list)
}

// sortNodesByLon orders nodes west to east, so neighbouring indices are
// near each other and a synthetic path crosses a few borders, not many.
func sortNodesByLon(nodes []nodeInfo) {
	for i := 1; i < len(nodes); i++ {
		for j := i; j > 0 && nodes[j].Lon < nodes[j-1].Lon; j-- {
			nodes[j], nodes[j-1] = nodes[j-1], nodes[j]
		}
	}
}

var trBenchOnce sync.Once
var trBenchIn areaTrafficInput

// 1M observations (333,334 transmissions × 3) over 1,700 repeaters: about
// a fifth of the live store's 4.69 M.
func BenchmarkAreaTrafficBuild1M(b *testing.B) {
	trBenchOnce.Do(func() { trBenchIn = trSynthetic(b, 1700, 333334, 3) })
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildAreaTraffic(trBenchIn)
	}
}

var trBenchLocalOnce sync.Once
var trBenchLocalIn areaTrafficInput

// The same 1M observations with every hop under 120 km (trSyntheticBox,
// a 1° band of latitude): the distance check runs on every placed hop pair
// and none is skipped as too far, so this is the walk's worst case for it.
func BenchmarkAreaTrafficBuild1MLocal(b *testing.B) {
	trBenchLocalOnce.Do(func() { trBenchLocalIn = trSyntheticBox(b, 1700, 333334, 3, 55.0, 1.0) })
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildAreaTraffic(trBenchLocalIn)
	}
}

// The walk over 1M observations stays far under the 15-minute cadence: the
// bound is 3 s (best of 3). It catches a walk that grows with pairs × packets
// or allocates per hop. CI runs with -race and atomic coverage, which together
// make the full walk about 30 times slower (over 30 s on a runner), so with
// -race it walks a tenth of the observations with a 15 s bound.
func TestAreaTrafficBuildBudget(t *testing.T) {
	if testing.Short() {
		t.Skip("budget test")
	}
	txs, budget := 333334, 3*time.Second
	if raceBuild {
		txs, budget = 33334, 15*time.Second
	}
	in := trSynthetic(t, 1700, txs, 3)
	best := time.Hour
	for i := 0; i < 3; i++ {
		start := time.Now()
		buildAreaTraffic(in)
		if d := time.Since(start); d < best {
			best = d
		}
	}
	t.Logf("area traffic walk over %d observations: %v", txs*3, best)
	if best > budget {
		t.Errorf("walk took %v, budget %v", best, budget)
	}
}

// M1's build with a traffic walk merged (the live-size graph, the 1M walk's
// pairs): the merge is O(pairs) per layer.
func BenchmarkAreaLinksBuildWithTraffic1x(b *testing.B) {
	trBenchOnce.Do(func() { trBenchIn = trSynthetic(b, 1700, 333334, 3) })
	in := alSynthetic(b, 1684, 4875)
	in.traffic = buildAreaTraffic(trBenchIn)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildAreaLinks(in, defaultAreaLinkOpts())
	}
}

// The part under the store's read lock: one header per transmission, for
// 333,334 transmissions (the 1M-observation benchmark's store).
func BenchmarkAreaTrafficStoreCopy(b *testing.B) {
	store := NewPacketStore(nil, nil)
	rt := RouteFlood
	obs := []*StoreObs{{PathJSON: trPath("bb02", "cc03")}, {PathJSON: trPath("bb02", "cc03")}, {PathJSON: trPath("bb02", "cc03")}}
	for i := 0; i < 333334; i++ {
		store.packets = append(store.packets, &StoreTx{ID: i + 1, RouteType: &rt, Observations: obs})
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		store.copyAreaTrafficTxs(time.Time{})
	}
}
