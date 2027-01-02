package main

// #1808 M1: the place rule of the Prefix Tool (public/prefix-place.js,
// #1789, #1807, #1959) on the server. Every rule case of
// test-issue-1789-prefix-place.js is ported here as a Go test against the
// pure core of prefix_place.go; the address helpers (parseState,
// serializeState, withParams, distanceText) stay in the browser and are
// not ported.

import (
	"math"
	"reflect"
	"sort"
	"strings"
	"testing"
)

func key1808(prefixHex, fill string) string {
	if fill == "" {
		fill = "0"
	}
	return strings.ToLower((prefixHex + strings.Repeat(fill, 64))[:64])
}

// rep1808 is a public, listed repeater; lat/lon NaN means no position.
func rep1808(prefixHex string, lat, lon float64, name, fill string) prefixSource {
	return prefixSource{Key: key1808(prefixHex, fill), Name: name, Lat: lat, Lon: lon,
		HasPos: !math.IsNaN(lat) && isValidNodePosition(lat, lon), Listed: true}
}

var nan1808 = math.NaN()

// The place in the middle of Denmark the JS tests use.
var here1808 = [2]float64{56.0, 10.0}

var (
	near1_1808 = rep1808("AA", 56.1, 10.0, "near-11km", "")
	near2_1808 = rep1808("AA11", 56.3, 10.0, "near-33km", "2")
	far1_1808  = rep1808("AA22", 58.0, 10.0, "far-222km", "3")
	far2_1808  = rep1808("BB", 59.0, 10.0, "far-333km", "")
	nopos1808  = rep1808("AA33", 0, 0, "no-pos", "4")
	list1808   = []prefixSource{far2_1808, nopos1808, far1_1808, near2_1808, near1_1808}
)

func at1808(reach float64) prefixQuery {
	p := here1808
	return prefixQuery{pos: &p, reachKm: reach, self: -1}
}

func holderNames1808(hs []PrefixHolder) []string {
	out := []string{}
	for _, h := range hs {
		out = append(out, h.Name)
	}
	return out
}

func TestPrefixDefaultReach1808(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	cases := []struct {
		deg        *float64
		def, limit int
	}{
		{nil, 50, 200}, {f(1.0), 50, 111}, {f(0.4), 45, 45}, {f(0.2), 22, 22}, {f(0.9), 50, 100}, {f(10), 50, 1113},
	}
	for _, c := range cases {
		if got := prefixSiteReachKm(c.deg); got != c.limit {
			t.Errorf("siteReach(%v) = %d, want %d", c.deg, got, c.limit)
		}
		if got := prefixDefaultReach(50, c.deg); got != c.def {
			t.Errorf("defaultReach(%v) = %d, want %d", c.deg, got, c.def)
		}
	}
}

func TestPrefixPositionValidity1808(t *testing.T) {
	// JS hasPosition: 0,0, out of range and NaN are no position (finding 4).
	for _, p := range [][2]float64{{0, 0}, {95, 10}, {50, 181}, {math.NaN(), 10}} {
		if isValidNodePosition(p[0], p[1]) {
			t.Errorf("%v counted as a position", p)
		}
	}
	// A stored repeater with an out-of-range position is not judged.
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: []prefixSource{{Key: key1808("C1", "1"), Name: "bad", Lat: 95, Lon: 10, HasPos: true, Listed: true}}})
	cls := ix.classify(at1808(50))
	if cls.counts.NotJudged != 1 || cls.counts.InReach != 0 {
		t.Fatalf("out-of-range position: %+v", cls.counts)
	}
}

func TestPrefixTwoHops1808(t *testing.T) {
	A, B, C, D, E := key1808("A1", "1"), key1808("B1", "1"), key1808("C1", "1"), key1808("D1", "1"), key1808("E1", "1")
	edges := []GraphEdge{
		{Source: A, Target: B},
		{Source: strings.ToUpper(B), Target: C},
		{Source: C, Target: D},
		{Source: A, Target: "prefix:e1", Ambiguous: true},
		{Source: A, Target: E, Ambiguous: true},
	}
	adj := prefixAdjacency(edges, nil)
	h := prefixTwoHops(adj, A)
	if h[B] != 1 || h[C] != 2 {
		t.Fatalf("hops: %v", h)
	}
	for _, k := range []string{D, E, "prefix:e1", A} {
		if _, ok := h[k]; ok {
			t.Errorf("%s must not be within two hops", k[:6])
		}
	}
	if len(prefixTwoHops(nil, A)) != 0 || len(prefixTwoHops(adj, key1808("99", ""))) != 0 {
		t.Fatal("no graph or unknown key must give no hops")
	}
	// A hidden node never joins two repeaters.
	hiddenB := func(k string) bool { return k == B }
	if h := prefixTwoHops(prefixAdjacency(edges, hiddenB), A); len(h) != 0 {
		t.Fatalf("hops through a hidden node: %v", h)
	}
}

func TestPrefixClassify1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: list1808})
	q := at1808(50)
	cls := ix.classify(q)
	if cls.counts != (PrefixCounts{InReach: 2, Outside: 2, NotJudged: 1}) {
		t.Fatalf("counts %+v", cls.counts)
	}
	r := ix.check(q, "AA", 1, "")
	if got := holderNames1808(r.InReach); !reflect.DeepEqual(got, []string{"near-11km", "near-33km"}) {
		t.Fatalf("in reach %v", got)
	}
	if got := holderNames1808(r.Outside); !reflect.DeepEqual(got, []string{"far-222km"}) {
		t.Fatalf("outside %v", got)
	}
	if got := holderNames1808(r.NotJudged); !reflect.DeepEqual(got, []string{"no-pos"}) {
		t.Fatalf("not judged %v", got)
	}
	if r.InReach[0].Why != "distance" || r.InReach[0].Km == nil || math.Abs(*r.InReach[0].Km-11.1) > 0.2 {
		t.Fatalf("first row %+v", r.InReach[0])
	}
	if r.NotJudged[0].Km != nil || r.NotJudged[0].Why != "no_position" {
		t.Fatalf("no-pos row %+v", r.NotJudged[0])
	}
	if r.Outside[0].Why != "outside" {
		t.Fatalf("outside row %+v", r.Outside[0])
	}
	// A repeater without a position is never far.
	one := buildPrefixIndex(prefixIndexInput{Repeaters: []prefixSource{nopos1808}}).classify(q)
	if one.counts != (PrefixCounts{NotJudged: 1}) {
		t.Fatalf("no-pos alone %+v", one.counts)
	}
}

func TestPrefixNeighbours1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: list1808})
	// A heard neighbour counts beyond the distance, and says so.
	q := at1808(50)
	q.hops = map[string]int{far1_1808.Key: 2}
	r := ix.check(q, "AA22", 2, "")
	if len(r.InReach) != 1 || r.InReach[0].Why != "neighbours" || r.InReach[0].Hops == nil || *r.InReach[0].Hops != 2 {
		t.Fatalf("heard neighbour %+v", r.InReach)
	}
	// Distance and neighbours both.
	q.hops = map[string]int{near1_1808.Key: 1}
	if r := ix.check(q, "AA00", 2, ""); len(r.InReach) != 1 || r.InReach[0].Why != "distance+neighbours" {
		t.Fatalf("both %+v", r.InReach)
	}
	// A heard neighbour without a position is in reach, with no distance.
	q.hops = map[string]int{nopos1808.Key: 1}
	cls := ix.classify(q)
	if cls.counts.NotJudged != 0 || cls.counts.InReach != 3 {
		t.Fatalf("heard no-pos %+v", cls.counts)
	}
	if r := ix.check(q, "AA33", 2, ""); len(r.InReach) != 1 || r.InReach[0].Km != nil {
		t.Fatalf("heard no-pos row %+v", r.InReach)
	}
	// A place with no position: only neighbours count; others are not judged.
	q2 := prefixQuery{reachKm: 50, self: -1, hops: map[string]int{near1_1808.Key: 1}}
	cls = ix.classify(q2)
	if cls.counts != (PrefixCounts{InReach: 1, NotJudged: 4}) {
		t.Fatalf("no place position %+v", cls.counts)
	}
	// The groups add up to the list.
	q.hops = map[string]int{far1_1808.Key: 1}
	c := ix.classify(q).counts
	if c.InReach+c.Outside+c.NotJudged != len(list1808) {
		t.Fatalf("groups do not add up: %+v", c)
	}
}

func TestPrefixCheckVerdict1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: list1808})
	q := at1808(50)
	cases := []struct {
		prefix string
		bytes  int
		status string
	}{
		{"AA", 1, "taken"}, {"BB", 1, "free"}, {"AA33", 2, "not_judged"}, {"77", 1, "free"}, {"AA22", 2, "free"},
	}
	for _, c := range cases {
		if r := ix.check(q, c.prefix, c.bytes, ""); r.Status != c.status {
			t.Errorf("%s: %s, want %s", c.prefix, r.Status, c.status)
		}
	}
	// held only outside reach: listed, nearest first, with the nearest distance
	r := ix.check(q, "AA22", 2, "")
	if r.OutsideTotal != 1 || r.NearestSameKm == nil || math.Abs(*r.NearestSameKm-222.4) > 0.5 {
		t.Fatalf("AA22 %+v", r)
	}
	// A picked node with no position: a repeater not heard is not judged.
	q2 := prefixQuery{reachKm: 50, self: -1, hops: map[string]int{near1_1808.Key: 1}}
	if s := ix.check(q2, "BB", 1, "").Status; s != "not_judged" {
		t.Fatalf("BB without place position: %s", s)
	}
	if s := ix.check(q2, "AA00", 2, "").Status; s != "taken" {
		t.Fatalf("AA00 heard: %s", s)
	}
	// A pasted key is not its own collision.
	r = ix.check(q, "AA", 1, near1_1808.Key)
	if got := holderNames1808(r.InReach); !reflect.DeepEqual(got, []string{"near-33km"}) {
		t.Fatalf("except key %v", got)
	}
	// A reserved first byte is never free, and says so.
	r = ix.check(q, "00AB", 2, "")
	if !r.Reserved || r.Status == "free" {
		t.Fatalf("reserved %+v", r)
	}
	if r := ix.check(q, "BB", 1, ""); r.Reserved {
		t.Fatal("BB is not reserved")
	}
}

func TestPrefixReachLimit1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: []prefixSource{near1_1808}})
	km := haversineKm(here1808[0], here1808[1], near1_1808.Lat, near1_1808.Lon)
	if c := ix.classify(at1808(km)).counts; c.InReach != 1 {
		t.Fatalf("a repeater exactly at the reach must be in reach: %+v", c)
	}
	if c := ix.classify(at1808(11)).counts; c.Outside != 1 {
		t.Fatalf("11.1 km with reach 11 is outside: %+v", c)
	}
}

func TestPrefixPickedNode1808(t *testing.T) {
	self := rep1808("AA44", nan1808, nan1808, "picked-nopos", "5")
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: []prefixSource{self, far2_1808}})
	q := prefixQuery{reachKm: 50, self: ix.byKey[self.Key], hops: map[string]int{}}
	if c := ix.classify(q).counts; c != (PrefixCounts{InReach: 1, NotJudged: 1}) {
		t.Fatalf("picked without position %+v", c)
	}
	if r := ix.check(q, "AA44", 2, ""); len(r.InReach) != 1 || r.InReach[0].Why != "picked" {
		t.Fatalf("picked row %+v", r.InReach)
	}
	// With a position, the picked node is in reach as itself at any reach.
	ix = buildPrefixIndex(prefixIndexInput{Repeaters: list1808})
	q = at1808(5)
	q.self = ix.byKey[near1_1808.Key]
	if r := ix.check(q, "AA00", 2, ""); len(r.InReach) != 1 || r.InReach[0].Why != "picked" {
		t.Fatalf("picked with position %+v", r.InReach)
	}
}

func TestPrefixBlockedAndFree1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: list1808})
	cls := ix.classify(at1808(50))
	b2 := append([]uint32(nil), cls.blocked[2]...)
	sort.Slice(b2, func(i, j int) bool { return b2[i] < b2[j] })
	if !reflect.DeepEqual(b2, []uint32{0xAA00, 0xAA11, 0xAA33}) {
		t.Fatalf("blocked 2 bytes %X", b2)
	}
	if cls.free(1) != 253 || cls.free(2) != 65024-3 {
		t.Fatalf("free %d / %d", cls.free(1), cls.free(2))
	}
	// availableCount: reserved prefixes never count twice.
	h := buildPrefixIndex(prefixIndexInput{Repeaters: []prefixSource{rep1808("00AA", 56.0, 10.0, "r", ""), rep1808("AA", 56.0, 10.0, "a", "")}})
	if f := h.classify(at1808(50)).free(1); f != 253 {
		t.Fatalf("free with a reserved holder %d", f)
	}
}

// ACCEPTANCE (#1789): a prefix held only outside reach is offered as free.
func TestPrefixSuggestHeldOnlyOutside1808(t *testing.T) {
	nodes := []prefixSource{far2_1808}
	for i := 1; i < 255; i++ {
		p := strings.ToUpper(hexByte1808(i))
		if p != "BB" {
			nodes = append(nodes, rep1808(p, 56.01, 10.0, "n"+p, ""))
		}
	}
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: nodes})
	q := at1808(50)
	cls := ix.classify(q)
	sug, free := ix.suggest(q, cls, 1, 5, "", fixedRng1808(0))
	if free.Free != 1 || free.Usable != 254 || len(sug) != 1 || sug[0].Prefix != "BB" {
		t.Fatalf("suggest %+v %+v", sug, free)
	}
	if sug[0].NearestSameKm == nil || len(sug[0].Outside) != 1 || sug[0].Outside[0].Name != "far-333km" {
		t.Fatalf("far holder of BB %+v", sug[0])
	}
}

func hexByte1808(i int) string {
	const h = "0123456789ABCDEF"
	return string([]byte{h[i>>4], h[i&15]})
}

// fixedRng1808 returns v % n every time.
func fixedRng1808(v int) func(int) int { return func(n int) int { return v % n } }

func seqRng1808(vals ...int) func(int) int {
	i := 0
	return func(n int) int {
		v := 0
		if i < len(vals) {
			v = vals[i]
			i++
		}
		return v % n
	}
}

func TestPrefixSuggestNeverReserved1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{})
	q := at1808(50)
	cls := ix.classify(q)
	for _, v := range []int{0, 255, 65535, 1 << 20} {
		for _, b := range []int{1, 2, 3} {
			sug, free := ix.suggest(q, cls, b, 10, "", fixedRng1808(v))
			if len(sug) != 10 {
				t.Fatalf("%d bytes: %d suggestions", b, len(sug))
			}
			seen := map[string]bool{}
			for _, s := range sug {
				if strings.HasPrefix(s.Prefix, "00") || strings.HasPrefix(s.Prefix, "FF") || len(s.Prefix) != 2*b || seen[s.Prefix] {
					t.Fatalf("bad suggestion %q (%d bytes)", s.Prefix, b)
				}
				seen[s.Prefix] = true
			}
			if want := []int{0, 254, 65024, 16646144}[b]; free.Usable != want || free.Free != want {
				t.Fatalf("%d bytes free %+v", b, free)
			}
		}
	}
}

// 2 and 3 bytes skip blocked prefixes, with a fallback to enumeration.
func TestPrefixSuggestFallback1808(t *testing.T) {
	q := at1808(50)
	// Every usable first byte held once, 01 twice: level 1 is drawn first.
	many := []prefixSource{rep1808("0101", 56.0, 10.0, "a", ""), rep1808("0100", 56.0, 10.0, "b", "")}
	for i := 2; i < 255; i++ {
		many = append(many, rep1808(hexByte1808(i)+"FF", 56.0, 10.0, "x", ""))
	}
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: many})
	cls := ix.classify(q)
	sug, _ := ix.suggest(q, cls, 2, 1, "", fixedRng1808(0))
	if len(sug) != 1 || sug[0].Prefix != "0200" || sug[0].FirstByteFree {
		t.Fatalf("least shared level %+v", sug)
	}
	// The rng always lands on 0101, which is blocked: enumeration finds 0102.
	ix = buildPrefixIndex(prefixIndexInput{Repeaters: many[:2]})
	cls = ix.classify(q)
	if g := ix.generateIn(cls, 2, []int{0x01}, map[uint32]bool{}, func(n int) int { return 1 % n }); g != 0x0102 {
		t.Fatalf("enumeration fallback %X", g)
	}
	// 3 bytes: blocked ABCDEF is skipped.
	ix = buildPrefixIndex(prefixIndexInput{Repeaters: []prefixSource{rep1808("ABCDEF", 56.0, 10.0, "a", "")}})
	cls = ix.classify(q)
	if g := ix.generateIn(cls, 3, []int{0xAB}, map[uint32]bool{}, seqRng1808(0, 0xCDEF, 0, 0x3456)); g != 0xAB3456 {
		t.Fatalf("3 bytes %X", g)
	}
}

// #1959: 2 and 3 bytes get a first byte no repeater in reach holds when
// one exists (first_byte_free true), else one among the least shared.
func TestPrefixSuggestFirstByte1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: list1808})
	q := at1808(50)
	cls := ix.classify(q)
	for v := 0; v < 300; v += 7 {
		sug, _ := ix.suggest(q, cls, 2, 5, "", fixedRng1808(v))
		for _, s := range sug {
			if !s.FirstByteFree || s.Prefix[:2] == "AA" {
				t.Fatalf("suggestion %+v: first byte not free", s)
			}
		}
	}
	// Every first byte held in reach: first_byte_free false, least shared.
	var all []prefixSource
	for i := 1; i < 255; i++ {
		all = append(all, rep1808(hexByte1808(i)+"11", 56.0, 10.0, "x", ""))
	}
	all = append(all, rep1808("7722", 56.0, 10.0, "y", ""))
	ix = buildPrefixIndex(prefixIndexInput{Repeaters: all})
	cls = ix.classify(q)
	sug, _ := ix.suggest(q, cls, 2, 10, "", fixedRng1808(0x77))
	for _, s := range sug {
		if s.FirstByteFree || s.Prefix[:2] == "77" {
			t.Fatalf("suggestion %+v: 77 is shared by two", s)
		}
	}
	if cls.firstBytes.FreeHere != 0 {
		t.Fatalf("free here %d", cls.firstBytes.FreeHere)
	}
}

func TestPrefixSuggestKeep1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: list1808})
	q := at1808(50)
	cls := ix.classify(q)
	sug, _ := ix.suggest(q, cls, 2, 3, "C47F", fixedRng1808(5))
	if len(sug) != 3 || sug[0].Prefix != "C47F" {
		t.Fatalf("keep %+v", sug)
	}
	for _, bad := range []string{"AA11", "00AB", "AA99", "C4", "ZZZZ"} {
		// AA11 blocked, 00AB reserved, AA99: first byte AA is held while
		// free first bytes exist (#1863), C4 the wrong length.
		sug, _ = ix.suggest(q, cls, 2, 1, bad, fixedRng1808(5))
		if len(sug) != 1 || sug[0].Prefix == strings.ToUpper(bad) {
			t.Fatalf("keep %s must not stay: %+v", bad, sug)
		}
	}
	if sug, _ := ix.suggest(q, cls, 2, 0, "C47F", fixedRng1808(5)); len(sug) != 0 {
		t.Fatalf("count 0 gave %+v", sug)
	}
}

func TestPrefixSuggestNoneFree1808(t *testing.T) {
	var all []prefixSource
	for i := 1; i < 255; i++ {
		all = append(all, rep1808(hexByte1808(i), 56.3, 10.0, "n", ""))
	}
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: all})
	q := at1808(50)
	cls := ix.classify(q)
	sug, free := ix.suggest(q, cls, 1, 5, "", fixedRng1808(0))
	if len(sug) != 0 || free.Free != 0 {
		t.Fatalf("nothing free: %+v %+v", sug, free)
	}
}

func TestPrefixFirstBytesSummary1808(t *testing.T) {
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: list1808})
	cls := ix.classify(at1808(50))
	want := PrefixFirstBytes{FreeHere: 253, HeldOnlyNotJudged: 0, FreeNetwork: 252, Usable: 254}
	if cls.firstBytes != want {
		t.Fatalf("summary %+v, want %+v", cls.firstBytes, want)
	}
	// #1807 heldOnlyUnknown: CC only by a no-pos repeater; FF reserved.
	l := append(append([]prefixSource{}, list1808...), rep1808("CC", 0, 0, "cc-no-pos", "5"), rep1808("FF", 0, 0, "ff-no-pos", "6"))
	ix = buildPrefixIndex(prefixIndexInput{Repeaters: l})
	cls = ix.classify(at1808(50))
	if cls.firstBytes.HeldOnlyNotJudged != 1 || cls.firstBytes.FreeHere != 252 {
		t.Fatalf("held only not judged %+v", cls.firstBytes)
	}
	// A picked node without a position: everyone not heard is not judged.
	self := rep1808("5C", 0, 0, "picked", "")
	heard := rep1808("DD", 57.0, 10.0, "heard", "")
	ix = buildPrefixIndex(prefixIndexInput{Repeaters: []prefixSource{self, heard, near1_1808, far2_1808}})
	q := prefixQuery{reachKm: 50, self: ix.byKey[self.Key], hops: map[string]int{heard.Key: 1}}
	cls = ix.classify(q)
	if cls.firstBytes.HeldOnlyNotJudged != 2 || cls.firstBytes.FreeHere != 250 {
		t.Fatalf("picked no position %+v", cls.firstBytes)
	}
}

// Option B (owner, 2027-01-01): a hidden or blacklisted repeater blocks its
// prefixes at every place alike, is never counted, listed or placed.
func TestPrefixHiddenBlocksEverywhere1808(t *testing.T) {
	hidden := prefixSource{Key: key1808("5A2E", "7"), Name: "secret", Lat: 56.05, Lon: 10.0, HasPos: true, Hidden: true}
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: append(append([]prefixSource{}, list1808...), hidden)})
	for _, q := range []prefixQuery{at1808(50), at1808(1), {reachKm: 50, self: -1}} {
		cls := ix.classify(q)
		if cls.counts.InReach+cls.counts.Outside+cls.counts.NotJudged != len(list1808) {
			t.Fatalf("hidden counted: %+v", cls.counts)
		}
		r := ix.check(q, "5A2E", 2, "")
		if r.Status != "not_judged" || len(r.InReach)+len(r.Outside)+len(r.NotJudged) != 0 || r.NearestSameKm != nil || r.OutsideTotal != 0 {
			t.Fatalf("hidden holder: %+v", r)
		}
		if r := ix.check(q, "5A", 1, ""); r.Status != "not_judged" {
			t.Fatalf("hidden first byte: %+v", r)
		}
		if cls.free(2) != 65024-len(cls.blocked[2]) || !containsU32(cls.blocked[2], 0x5A2E) {
			t.Fatal("hidden prefix must be blocked")
		}
		for v := 0; v < 64; v++ {
			sug, _ := ix.suggest(q, cls, 2, 10, "5A2E", fixedRng1808(v*1021))
			for _, s := range sug {
				if s.Prefix == "5A2E" || strings.HasPrefix(s.Prefix, "5A") && s.FirstByteFree {
					t.Fatalf("suggested the hidden prefix: %+v", s)
				}
			}
		}
	}
}

func containsU32(l []uint32, v uint32) bool {
	for _, x := range l {
		if x == v {
			return true
		}
	}
	return false
}

// A repeater /api/nodes does not show (outside geo_filter) blocks by
// distance like any other but is never named or placed.
func TestPrefixUnlistedNeverNamed1808(t *testing.T) {
	out := prefixSource{Key: key1808("6B11", "8"), Name: "abroad", Lat: 56.1, Lon: 10.0, HasPos: true, Listed: false}
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: []prefixSource{out}})
	q := at1808(50)
	r := ix.check(q, "6B11", 2, "")
	if r.Status != "taken" || len(r.InReach) != 0 || r.NearestSameKm != nil {
		t.Fatalf("unlisted in reach: %+v", r)
	}
	q = at1808(5)
	r = ix.check(q, "6B11", 2, "")
	if r.Status != "free" || r.OutsideTotal != 0 || len(r.Outside) != 0 || r.NearestSameKm != nil {
		t.Fatalf("unlisted outside: %+v", r)
	}
	if _, ok := ix.byKey[out.Key]; ok {
		t.Fatal("an unlisted repeater must not be a place (near=)")
	}
}

func TestPrefixHolderListCaps1808(t *testing.T) {
	var all []prefixSource
	for i := 0; i < 30; i++ {
		all = append(all, rep1808("4242", 57.0+float64(i)*0.1, 10.0, "far", hexByte1808(i)[1:]))
	}
	ix := buildPrefixIndex(prefixIndexInput{Repeaters: all})
	q := at1808(50)
	r := ix.check(q, "4242", 2, "")
	if len(r.Outside) != prefixOutsideMax || r.OutsideTotal != 30 {
		t.Fatalf("outside %d of %d", len(r.Outside), r.OutsideTotal)
	}
	for i := 1; i < len(r.Outside); i++ {
		if *r.Outside[i].Km < *r.Outside[i-1].Km {
			t.Fatal("outside not nearest first")
		}
	}
	cls := ix.classify(q)
	sug, _ := ix.suggest(q, cls, 2, 1, "4242", fixedRng1808(0))
	if len(sug) != 1 || sug[0].Prefix != "4242" || len(sug[0].Outside) != prefixSuggestOutsideMax {
		t.Fatalf("suggestion outside %+v", sug)
	}
}
