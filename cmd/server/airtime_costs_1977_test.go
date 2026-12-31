package main

import (
	"encoding/json"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/lora"
)

// #1977 part 2: what one message costs (airtime_costs.go), in the groups'
// pass. Each figure is checked against a count made here from the packets
// the test stored: a sort, not the histograms.

const agReadableJSON = `{"type":"CHAN","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","channel":"#test","text":"hi","sender":"a"}`

// costTx stores a readable channel message: route, scope name, transport
// code zero or not, and relays repeaters; payload bytes vary the frame.
func costTx(b *agBuilder, at time.Time, route int, scope string, zeroCode bool, relays, payload int) *StoreTx {
	tx := b.add(at, PayloadGRP_TXT, route, make([]byte, payload), relays)
	tx.DecodedJSON = agReadableJSON
	tx.ScopeName = scope
	if zeroCode {
		tx.RawHex = tx.RawHex[:2] + "0000" + tx.RawHex[6:]
	}
	return tx
}

// wantCost is the cost by a plain sort: the median and quartiles of the
// repeaters and of the airtime, the airtime as the server reports its
// bucket (costBucketValue: zero, the middle, or the top bucket's edge).
func wantCost(t *testing.T, s *PacketStore, txs []*StoreTx) AirtimeCost {
	t.Helper()
	n := len(txs)
	reps := make([]int, n)
	airs := make([]int64, n)
	for i, tx := range txs {
		reps[i] = s.distinctRelayCount(tx)
		airs[i] = agScore(s, tx)
	}
	sort.Ints(reps)
	sort.Slice(airs, func(i, j int) bool { return airs[i] < airs[j] })
	at := func(p int) int { return (n - 1) * p / 4 }
	out := AirtimeCost{Messages: n}
	out.Repeaters = AirtimeQuartiles{Low: int64(reps[at(1)]), Median: int64(reps[at(2)]), High: int64(reps[at(3)])}
	mid := func(v int64) int64 { return costBucketValue(costAirtimeBucket(v)) }
	out.AirtimeNs = AirtimeQuartiles{Low: mid(airs[at(1)]), Median: mid(airs[at(2)]), High: mid(airs[at(3)])}
	return out
}

func scopeByKey(g AirtimeGroups, kind, name string) *AirtimeScopeCost {
	for i := range g.Costs.Scopes {
		if c := &g.Costs.Scopes[i]; c.Kind == kind && c.Name == name {
			return c
		}
	}
	return nil
}

func TestAirtimeCosts1977_ScopesByServerList(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	at := agDay0.Add(time.Hour)
	var none, wide, local, other []*StoreTx
	for i := 0; i < 60; i++ {
		ts := at.Add(time.Duration(i) * time.Minute)
		// No scope: route 1, and route 0 with transport code 0.
		none = append(none, costTx(b, ts, RouteFlood, "", false, 10+i%30, 20+i%40))
		if i < 10 {
			none = append(none, costTx(b, ts.Add(time.Second), RouteTransportFlood, "", true, 3, 20))
		}
		wide = append(wide, costTx(b, ts.Add(2*time.Second), RouteTransportFlood, "#wide", false, 40+i, 60))
		local = append(local, costTx(b, ts.Add(3*time.Second), RouteTransportFlood, "#wide-town", false, 2+i%5, 30+i))
		// Not in the server's list, and scoped with no name resolved:
		// one line, other.
		other = append(other, costTx(b, ts.Add(4*time.Second), RouteTransportFlood, map[bool]string{true: "#approved", false: ""}[i%2 == 0], false, 7, 30))
	}
	// Under 50 messages: left out, counted in scopesUnder.
	for i := 0; i < 49; i++ {
		costTx(b, at.Add(time.Duration(i)*time.Minute+5*time.Second), RouteTransportFlood, "#wide-north", false, 20, 30)
	}
	// Not counted: a channel message along a known route, one the server
	// could not read, #wardriving, a GRP_DATA.
	costTx(b, at, RouteDirect, "", false, 50, 30)
	unread := b.add(at, PayloadGRP_TXT, RouteFlood, make([]byte, 30), 50)
	unread.DecodedJSON = `{"type":"GRP_TXT","channelHash":110,"channelHashHex":"6E","decryptionStatus":"decryption_failed"}`
	ward := b.add(at, PayloadGRP_TXT, RouteFlood, make([]byte, 30), 50)
	ward.DecodedJSON = `{"type":"CHAN","channelHash":129,"channelHashHex":"81","decryptionStatus":"decrypted","channel":"#wardriving","text":"x","sender":"b"}`
	b.add(at, PayloadGRP_DATA, RouteFlood, make([]byte, 30), 50)

	cfg := &Config{HashRegions: []string{"wide", "#wide-town", "#wide-north", "#idle"}}
	s := b.store(cfg)
	g := agGroups(t, s, w)
	c := g.Costs
	if c == nil {
		t.Fatal("no costs")
	}
	if c.MinMessages != 50 {
		t.Errorf("minMessages %d", c.MinMessages)
	}
	for _, x := range []struct {
		kind, name string
		txs        []*StoreTx
	}{{"none", "", none}, {"named", "#wide", wide}, {"named", "#wide-town", local}, {"other", "", other}} {
		got := scopeByKey(g, x.kind, x.name)
		if got == nil {
			t.Errorf("%s %s missing: %+v", x.kind, x.name, c.Scopes)
			continue
		}
		if want := wantCost(t, s, x.txs); got.AirtimeCost != want {
			t.Errorf("%s %s: %+v, want %+v", x.kind, x.name, got.AirtimeCost, want)
		}
	}
	if len(c.Scopes) != 4 || scopeByKey(g, "named", "#wide-north") != nil || scopeByKey(g, "named", "#idle") != nil {
		t.Errorf("scopes: %+v", c.Scopes)
	}
	if c.ScopesUnder != 1 {
		t.Errorf("scopesUnder %d, want 1 (#wide-north)", c.ScopesUnder)
	}
	for i := 1; i < len(c.Scopes); i++ {
		if c.Scopes[i-1].AirtimeNs.Median < c.Scopes[i].AirtimeNs.Median {
			t.Errorf("not by airtime: %+v", c.Scopes)
		}
	}
}

func TestAirtimeCosts1977_OtherKinds(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	at := agDay0.Add(2 * time.Hour)
	var adverts, private, fetch []*StoreTx
	for i := 0; i < 55; i++ {
		ts := at.Add(time.Duration(i) * time.Minute)
		adverts = append(adverts, b.add(ts, PayloadADVERT, RouteFlood, agAdvert(agKey(byte(0x40+i%8), i)), 30+i%20))
		private = append(private, b.add(ts.Add(time.Second), PayloadTXT_MSG, []int{RouteFlood, RouteTransportFlood}[i%2], make([]byte, 40), 12+i%9))
		fetch = append(fetch, b.add(ts.Add(2*time.Second), PayloadREQ, RouteFlood, agReq(0x66, 0x19), 20+i%7))
		// Not counted: a zero-hop advert, a private message and a request
		// along a known route.
		b.add(ts.Add(3*time.Second), PayloadADVERT, RouteDirect, agAdvert(agKey(0x50, i)), 0)
		b.add(ts.Add(4*time.Second), PayloadTXT_MSG, RouteDirect, make([]byte, 40), 3)
		b.add(ts.Add(5*time.Second), PayloadREQ, RouteDirect, agReq(0x66, 0x19), 2)
	}
	s := b.store(nil)
	g := agGroups(t, s, w)
	c := g.Costs
	for _, x := range []struct {
		name string
		got  *AirtimeCost
		txs  []*StoreTx
	}{{"advert", c.Advert, adverts}, {"private", c.Private, private}, {"fetchFlood", c.FetchFlood, fetch}} {
		if x.got == nil {
			t.Errorf("%s missing", x.name)
			continue
		}
		if want := wantCost(t, s, x.txs); *x.got != want {
			t.Errorf("%s: %+v, want %+v", x.name, *x.got, want)
		}
	}
	if c.FetchDirect != g.Fetch.Direct || c.FetchDirect.Packets != 55 {
		t.Errorf("fetchDirect %+v, want the route part %+v", c.FetchDirect, g.Fetch.Direct)
	}
	preset := s.resolveLoRaPreset()
	want := AirtimePicture{MinBytes: 144, MaxBytes: 161, MinNs: int64(lora.TimeOnAir(144, preset)), MaxNs: int64(lora.TimeOnAir(161, preset))}
	if c.ChannelData != want {
		t.Errorf("channelData %+v, want %+v", c.ChannelData, want)
	}
	if len(c.Scopes) != 0 || c.ScopesUnder != 0 {
		t.Errorf("no channel messages, scopes %+v under %d", c.Scopes, c.ScopesUnder)
	}
}

// Under 50 of a kind: null, so the page says it has too few.
func TestAirtimeCosts1977_TooFew(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	for i := 0; i < 49; i++ {
		ts := agDay0.Add(time.Duration(i) * time.Minute)
		b.add(ts, PayloadADVERT, RouteFlood, agAdvert(agKey(0x40, i)), 3)
		costTx(b, ts, RouteFlood, "", false, 3, 20)
	}
	g := agGroups(t, b.store(nil), w)
	if g.Costs.Advert != nil || g.Costs.Private != nil || g.Costs.FetchFlood != nil || len(g.Costs.Scopes) != 0 || g.Costs.ScopesUnder != 1 {
		t.Errorf("too few: %+v", g.Costs)
	}
	raw, _ := json.Marshal(g.Costs)
	for _, k := range []string{`"advert":null`, `"private":null`, `"fetchFlood":null`, `"scopes":[]`, `"scopesUnder":1`} {
		if !strings.Contains(string(raw), k) {
			t.Errorf("JSON lacks %s: %s", k, raw)
		}
	}
}

// The histogram's buckets (PR#1991 review F1, F5): zero on its own, then
// 31.25 ms up to 2 s, 0.25 s up to 32 s, 1 s up to 358 s; the top buckets
// hold everything above them, and a median there is the top bucket's lower
// edge, the cap the answer names, never past it.
func TestAirtimeCosts1977_Buckets(t *testing.T) {
	for _, c := range []struct {
		ns   int64
		want int
	}{{-1, 0}, {0, 0}, {1, 1}, {31_249_999, 1}, {31_250_000, 2}, {1_999_999_999, 64}, {2e9, 65}, {2_249_999_999, 65}, {2_250_000_000, 66},
		{31_999_999_999, 184}, {32e9, 185}, {32_999_999_999, 185}, {357e9, 510}, {358e9, 511}, {900e9, 511}} {
		if got := costAirtimeBucket(c.ns); got != c.want {
			t.Errorf("bucket(%d) = %d, want %d", c.ns, got, c.want)
		}
	}
	for _, c := range []struct {
		b    int
		want int64
	}{{0, 0}, {1, 15_625_000}, {10, 296_875_000}, {65, 2_125_000_000}, {185, 32_500_000_000}, {510, 357_500_000_000}, {511, 358e9}} {
		if got := costBucketValue(c.b); got != c.want {
			t.Errorf("value(%d) = %d, want %d", c.b, got, c.want)
		}
	}
	// Every bucket's value lies in it (the top one at its edge).
	for b := 0; b < costBuckets; b++ {
		if got := costAirtimeBucket(costBucketValue(b)); got != b {
			t.Errorf("bucket %d reports %d, which is in bucket %d", b, costBucketValue(b), got)
		}
	}
	if costAirtimeCap != 358e9 {
		t.Errorf("cap %d", costAirtimeCap)
	}
	var h costHist
	for i := 0; i < 4; i++ {
		h.add(400, 900e9)
	}
	got := h.cost()
	if got.Repeaters.Median != costRelayBuckets-1 || got.AirtimeNs.Median != costAirtimeCap {
		t.Errorf("top: %+v", got)
	}
}

// PR#1991 review F1: messages that pass no repeater we identified cost 0 s;
// a median of zero is reported as zero, never as a bucket's middle. One
// repeater at about 0.3 s is within 16 ms, not 25 %.
func TestAirtimeCosts1977_ZeroAndSmall(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	at := agDay0.Add(time.Hour)
	var zero, one []*StoreTx
	for i := 0; i < 60; i++ {
		zero = append(zero, costTx(b, at.Add(time.Duration(i)*time.Minute), RouteTransportFlood, "#here", false, 0, 20))
		one = append(one, costTx(b, at.Add(time.Duration(i)*time.Minute+30*time.Second), RouteTransportFlood, "#near", false, 1, 20+i%5))
	}
	s := b.store(&Config{HashRegions: []string{"#here", "#near"}})
	g := agGroups(t, s, w)
	here, near := scopeByKey(g, "named", "#here"), scopeByKey(g, "named", "#near")
	if here == nil || near == nil {
		t.Fatalf("scopes %+v", g.Costs.Scopes)
	}
	if here.AirtimeNs != (AirtimeQuartiles{}) || here.Repeaters != (AirtimeQuartiles{}) {
		t.Errorf("#here %+v: no repeater, so zero airtime", here.AirtimeCost)
	}
	want := wantCost(t, s, one)
	if near.AirtimeCost != want {
		t.Errorf("#near %+v, want %+v", near.AirtimeCost, want)
	}
	exact := agScore(s, one[30])
	if d := near.AirtimeNs.Median - exact; d < -costTinyStep || d > costTinyStep {
		t.Errorf("#near median %d, a packet's %d: off by %d", near.AirtimeNs.Median, exact, d)
	}
	if g.Costs.RepeatersCap != 255 || g.Costs.AirtimeCapNs != 358e9 {
		t.Errorf("caps %d %d", g.Costs.RepeatersCap, g.Costs.AirtimeCapNs)
	}
}

// Switched off: no groups, so no costs; an old pass without a list works.
func TestAirtimeCosts1977_Off(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	costTx(b, agDay0, RouteFlood, "", false, 3, 20)
	off := false
	s := b.store(&Config{Analytics: &AnalyticsConfig{AirtimeGroups: &AirtimeGroupsConfig{Enabled: &off}}})
	if _, ok := s.computeRelayAirtimeShare(w)["groups"]; ok {
		t.Error("groups switched off but present")
	}
}
