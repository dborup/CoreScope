package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

// #1966 M1: "Where the airtime goes", the groups inside Relay Airtime
// Share's walk (airtime_groups.go). Every packet lands in exactly one
// group, so the groups add up to total_score; fetching is split by the
// pair that asks, adverts that spread by a node's count in a UTC day.

var agDay0 = time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)

// agFrame is a stored frame: header (payload type, route), the path byte
// with hops one-byte hashes, the transport codes on transport routes, and
// the payload.
func agFrame(pt, route, hops int, payload []byte) string {
	route &= 3 // a test's out-of-range route type keeps a valid header
	frame := []byte{byte(pt<<2 | route)}
	if route == RouteTransportFlood || route == RouteTransportDirect {
		frame = append(frame, 0x12, 0x34, 0x56, 0x78)
	}
	frame = append(frame, byte(hops))
	for h := 0; h < hops; h++ {
		frame = append(frame, byte(0xe0+h))
	}
	return hex.EncodeToString(append(frame, payload...))
}

func agKey(first byte, n int) []byte {
	k := make([]byte, 32)
	k[0] = first
	for i := 1; i < 32; i++ {
		k[i] = byte(n + i)
	}
	return k
}

func agReq(dest, src byte) []byte { return append([]byte{dest, src}, make([]byte, 18)...) }
func agAnon(dest byte, key []byte) []byte {
	return append(append([]byte{dest}, key...), make([]byte, 18)...)
}
func agAdvert(key []byte) []byte { return append(append([]byte{}, key...), make([]byte, 70)...) }

type agBuilder struct {
	txs    []*StoreTx
	relays map[int]int
}

func newAgBuilder() *agBuilder { return &agBuilder{relays: map[int]int{}} }

// add stores one packet heard at, passed on by relays resolved repeaters.
func (b *agBuilder) add(at time.Time, pt, route int, payload []byte, relays int) *StoreTx {
	id := len(b.txs) + 1
	p, rt := pt, route
	tx := &StoreTx{
		ID:          id,
		Hash:        fmt.Sprintf("ag%014d", id),
		FirstSeen:   at.UTC().Format(time.RFC3339),
		PayloadType: &p,
		RouteType:   &rt,
		RawHex:      agFrame(pt, route, 2, payload),
	}
	b.txs = append(b.txs, tx)
	b.relays[id] = relays
	return tx
}

func (b *agBuilder) store(cfg *Config) *PacketStore {
	sort.SliceStable(b.txs, func(i, j int) bool { return b.txs[i].FirstSeen < b.txs[j].FirstSeen })
	s := newRelayAirtimeShareTestStore(b.txs)
	s.config = cfg
	for _, tx := range b.txs {
		pks := make([]string, b.relays[tx.ID])
		for k := range pks {
			pks[k] = fmt.Sprintf("r%02d", k)
		}
		s.addToResolvedPubkeyIndex(tx.ID, pks)
	}
	return s
}

func agScore(s *PacketStore, tx *StoreTx) int64 {
	return int64(relayAirtime(len(tx.RawHex)/2, s.distinctRelayCount(tx), s.resolveLoRaPreset()))
}

func agGroups(t *testing.T, s *PacketStore, w TimeWindow) AirtimeGroups {
	t.Helper()
	res := s.computeRelayAirtimeShare(w)
	g, ok := res["groups"].(AirtimeGroups)
	if !ok {
		t.Fatalf("groups missing or wrong type: %T", res["groups"])
	}
	if total, _ := res["total_score"].(int64); g.TotalScore != total {
		t.Fatalf("groups.totalScore %d != total_score %d", g.TotalScore, total)
	}
	return g
}

func agTotal(t *testing.T, g AirtimeGroups, key string) int64 {
	t.Helper()
	for i, k := range g.Keys {
		if k == key {
			return g.Totals[i]
		}
	}
	t.Fatalf("no key %q in %v", key, g.Keys)
	return 0
}

// twoDays is a window of exactly two UTC days; a zero-airtime ACK at its
// start tells the walk the store holds the whole window.
func twoDays(b *agBuilder) TimeWindow {
	b.add(agDay0, PayloadACK, RouteFlood, make([]byte, 4), 0)
	return TimeWindow{Since: agDay0.Format(time.RFC3339), Until: agDay0.Add(48 * time.Hour).Format(time.RFC3339)}
}

func TestAirtimeGroups1966_KeysAndSumEqualTotal(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	at := agDay0.Add(time.Hour)
	for i, pt := range []int{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15} {
		b.add(at.Add(time.Duration(i)*time.Minute), pt, RouteFlood, agReq(byte(i), byte(i+1)), 1+i%4)
	}
	s := b.store(nil)
	g := agGroups(t, s, w)
	want := []string{"fetch_often", "fetch", "adverts_beyond", "adverts", "readable", "unknown", "paths", "other"}
	if strings.Join(g.Keys, ",") != strings.Join(want, ",") {
		t.Fatalf("keys %v, want %v", g.Keys, want)
	}
	if len(g.Totals) != len(want) {
		t.Fatalf("totals %v", g.Totals)
	}
	var sum int64
	for _, v := range g.Totals {
		sum += v
	}
	if sum != g.TotalScore || sum == 0 {
		t.Fatalf("sum of groups %d != totalScore %d", sum, g.TotalScore)
	}
	if g.State != "ok" || g.SpanDays != 2 {
		t.Fatalf("state %q span %v, want ok 2", g.State, g.SpanDays)
	}
	// The days add up to the totals, group by group.
	if len(g.Days) != 2 {
		t.Fatalf("days %+v", g.Days)
	}
	for k := range want {
		var d int64
		for _, day := range g.Days {
			d += day.Scores[k]
		}
		if d != g.Totals[k] {
			t.Errorf("%s: days sum %d != total %d", want[k], d, g.Totals[k])
		}
	}
	if g.Days[0].Date != "2026-12-23" || g.Days[1].Date != "2026-12-24" || g.Days[0].Partial || g.Days[1].Partial {
		t.Errorf("days %+v", g.Days)
	}
}

// Every payload type lands in exactly one group, by the plan's first rule
// that matches.
func TestAirtimeGroups1966_EveryPayloadTypeOneGroup(t *testing.T) {
	readable := `{"type":"CHAN","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","channel":"#test","text":"hi","sender":"a"}`
	wardriving := `{"type":"CHAN","channelHash":129,"channelHashHex":"81","decryptionStatus":"decrypted","channel":"#wardriving","text":"x","sender":"b"}`
	failed := `{"type":"GRP_TXT","channelHash":110,"channelHashHex":"6E","decryptionStatus":"decryption_failed"}`
	noChannel := `{"type":"CHAN","channelHashHex":"11","decryptionStatus":"decrypted","text":"hi"}`
	cases := []struct {
		name    string
		pt      int
		route   int
		mask    uint8
		decoded string
		want    string
	}{
		{"REQ", PayloadREQ, RouteFlood, 0, "", "fetch"},
		{"RESPONSE", PayloadRESPONSE, RouteDirect, 0, "", "fetch"},
		{"ANON_REQ", PayloadANON_REQ, RouteFlood, 0, "", "fetch"},
		{"ADVERT flood", PayloadADVERT, RouteFlood, 0, "", "adverts"},
		{"ADVERT transport flood", PayloadADVERT, RouteTransportFlood, 0, "", "adverts"},
		{"ADVERT mixed", PayloadADVERT, RouteFlood, 0b0110, "", "adverts"},
		{"ADVERT zero-hop", PayloadADVERT, RouteDirect, 0, "", "other"},
		{"ADVERT legacy", PayloadADVERT, 7, 0, "", "other"},
		{"GRP_TXT readable", PayloadGRP_TXT, RouteFlood, 0, readable, "readable"},
		{"GRP_TXT wardriving", PayloadGRP_TXT, RouteFlood, 0, wardriving, "other"},
		{"GRP_TXT not decrypted", PayloadGRP_TXT, RouteFlood, 0, failed, "unknown"},
		{"GRP_TXT decrypted without a channel", PayloadGRP_TXT, RouteFlood, 0, noChannel, "unknown"},
		{"GRP_TXT no decode", PayloadGRP_TXT, RouteFlood, 0, "", "unknown"},
		{"TXT_MSG", PayloadTXT_MSG, RouteFlood, 0, "", "unknown"},
		{"GRP_DATA", PayloadGRP_DATA, RouteFlood, 0, "", "unknown"},
		{"PATH", PayloadPATH, RouteFlood, 0, "", "paths"},
		{"ACK", PayloadACK, RouteFlood, 0, "", "other"},
		{"TRACE", PayloadTRACE, RouteDirect, 0, "", "other"},
		{"MULTIPART", PayloadMULTIPART, RouteFlood, 0, "", "other"},
		{"CONTROL", PayloadCONTROL, RouteFlood, 0, "", "other"},
		{"RAW_CUSTOM", PayloadRAW_CUSTOM, RouteFlood, 0, "", "other"},
		{"unnamed type 12", 12, RouteFlood, 0, "", "other"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			b := newAgBuilder()
			w := twoDays(b)
			payload := agReq(0x10, 0x20)
			if c.pt == PayloadADVERT {
				payload = agAdvert(agKey(0x30, 1))
			}
			if c.pt == PayloadANON_REQ {
				payload = agAnon(0x10, agKey(0x20, 2))
			}
			tx := b.add(agDay0.Add(time.Hour), c.pt, c.route, payload, 3)
			tx.DecodedJSON = c.decoded
			if c.mask != 0 {
				tx.routeMask, tx.routeMaskKnown = c.mask, true
			}
			s := b.store(nil)
			g := agGroups(t, s, w)
			for i, k := range g.Keys {
				want := int64(0)
				if k == c.want {
					want = agScore(s, tx)
				}
				if g.Totals[i] != want {
					t.Errorf("%s: %s = %d, want %d", c.name, k, g.Totals[i], want)
				}
			}
		})
	}
}

// A pair is (asker byte, asked byte): REQ (src, dest), RESPONSE reversed
// (dest, src), ANON_REQ (pubkey[0], dest). It asks often at 48 REQs a day
// or more; 47 a day does not.
func TestAirtimeGroups1966_PairsAskOften(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	const asker, asked, other, slow = 0xa1, 0xb2, 0xc3, 0xd4
	var often, rest int64
	var oftenTx, restTx []*StoreTx
	for i := 0; i < 96; i++ { // 48 a day over two days: often
		oftenTx = append(oftenTx, b.add(agDay0.Add(time.Duration(i)*30*time.Minute+time.Second), PayloadREQ, RouteFlood, agReq(asked, asker), 2))
	}
	for i := 0; i < 94; i++ { // 47 a day: not often
		restTx = append(restTx, b.add(agDay0.Add(time.Duration(i)*30*time.Minute+2*time.Second), PayloadREQ, RouteFlood, agReq(asked, slow), 2))
	}
	// The often pair's answer (dest = asker, src = asked) and login count with it.
	oftenTx = append(oftenTx, b.add(agDay0.Add(3*time.Hour), PayloadRESPONSE, RouteDirect, agReq(asker, asked), 3))
	oftenTx = append(oftenTx, b.add(agDay0.Add(4*time.Hour), PayloadANON_REQ, RouteFlood, agAnon(asked, agKey(asker, 9)), 4))
	// A RESPONSE the other way round is the pair (asked, asker): not often.
	restTx = append(restTx, b.add(agDay0.Add(5*time.Hour), PayloadRESPONSE, RouteDirect, agReq(asked, asker), 6))
	// A REQ over a transport route: the codes come before the path.
	oftenTx = append(oftenTx, b.add(agDay0.Add(6*time.Hour), PayloadREQ, RouteTransportFlood, agReq(asked, asker), 1))
	restTx = append(restTx, b.add(agDay0.Add(7*time.Hour), PayloadREQ, RouteFlood, agReq(asker, other), 1))
	s := b.store(nil)
	for _, tx := range oftenTx {
		often += agScore(s, tx)
	}
	for _, tx := range restTx {
		rest += agScore(s, tx)
	}
	g := agGroups(t, s, w)
	if got := agTotal(t, g, "fetch_often"); got != often {
		t.Errorf("fetch_often %d, want %d", got, often)
	}
	if got := agTotal(t, g, "fetch"); got != rest {
		t.Errorf("fetch %d, want %d", got, rest)
	}
	// Pairs: (asker,asked) often; (slow,asked), (asked,asker), (other,asker).
	if g.Fetch.Pairs != 4 || g.Fetch.OftenPairs != 1 || g.Fetch.PerDay != 48 {
		t.Errorf("fetch pairs %+v, want 4 pairs, 1 often, 48 a day", g.Fetch)
	}

	// The threshold is the config's.
	s.config = &Config{Analytics: &AnalyticsConfig{AirtimeGroups: &AirtimeGroupsConfig{AskOftenPerDay: 47}}}
	g = agGroups(t, s, w)
	if g.Fetch.OftenPairs != 2 || g.Fetch.PerDay != 47 {
		t.Errorf("at 47 a day: %+v, want 2 often pairs", g.Fetch)
	}
}

// A node's third and later spreading advert in a UTC day is beyond two a
// day; the count starts again at midnight UTC.
func TestAirtimeGroups1966_AdvertsBeyondTwoADay(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	n1, n2 := agKey(0x41, 1), agKey(0x42, 2)
	var beyond, within int64
	var beyondTx, withinTx []*StoreTx
	// n1: three on day 0 (the last one beyond), two just after midnight.
	withinTx = append(withinTx, b.add(agDay0.Add(1*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n1), 3))
	withinTx = append(withinTx, b.add(agDay0.Add(10*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n1), 2))
	beyondTx = append(beyondTx, b.add(agDay0.Add(23*time.Hour+59*time.Minute), PayloadADVERT, RouteFlood, agAdvert(n1), 5))
	withinTx = append(withinTx, b.add(agDay0.Add(24*time.Hour+5*time.Second), PayloadADVERT, RouteFlood, agAdvert(n1), 4))
	withinTx = append(withinTx, b.add(agDay0.Add(25*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n1), 4))
	// n2: two a day; a zero-hop advert does not count toward the two.
	b.add(agDay0.Add(2*time.Hour), PayloadADVERT, RouteDirect, agAdvert(n2), 1)
	withinTx = append(withinTx, b.add(agDay0.Add(3*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n2), 1))
	withinTx = append(withinTx, b.add(agDay0.Add(4*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n2), 1))
	s := b.store(nil)
	for _, tx := range beyondTx {
		beyond += agScore(s, tx)
	}
	for _, tx := range withinTx {
		within += agScore(s, tx)
	}
	g := agGroups(t, s, w)
	if got := agTotal(t, g, "adverts_beyond"); got != beyond {
		t.Errorf("adverts_beyond %d, want %d", got, beyond)
	}
	if got := agTotal(t, g, "adverts"); got != within {
		t.Errorf("adverts %d, want %d", got, within)
	}
	if g.Adverts.Nodes != 2 || g.Adverts.NodesBeyond != 1 || g.Adverts.PerDay != 2 {
		t.Errorf("adverts %+v, want 2 nodes, 1 beyond, 2 a day", g.Adverts)
	}
	if g.Days[0].Scores[2] != beyond || g.Days[1].Scores[2] != 0 {
		t.Errorf("beyond by day: %d, %d", g.Days[0].Scores[2], g.Days[1].Scores[2])
	}
}

// A hidden identity's spreading adverts always count as within two a day,
// and it is in neither node count (plan §3). Pairs that touch a hidden
// identity's first byte are in no pair count; their airtime stays in
// fetching, never in the often part (D2).
func TestAirtimeGroups1966_HiddenIdentities(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	hidden := agKey(0x77, 7)
	hiddenHex := hex.EncodeToString(hidden)
	var hiddenAdverts int64
	var advTx []*StoreTx
	for i := 0; i < 5; i++ {
		tx := b.add(agDay0.Add(time.Duration(i+1)*time.Hour), PayloadADVERT, RouteFlood, agAdvert(hidden), 2)
		tx.DecodedJSON = `{"type":"ADVERT","pubKey":"` + hiddenHex + `","name":"Hidden"}`
		advTx = append(advTx, tx)
	}
	visible := agKey(0x78, 8)
	b.add(agDay0.Add(30*time.Minute), PayloadADVERT, RouteFlood, agAdvert(visible), 2).DecodedJSON =
		`{"type":"ADVERT","pubKey":"` + hex.EncodeToString(visible) + `","name":"Seen"}`
	var reqTx []*StoreTx
	for i := 0; i < 100; i++ { // 50 a day, but the asked node's byte is a hidden key's
		reqTx = append(reqTx, b.add(agDay0.Add(time.Duration(i)*25*time.Minute+time.Second), PayloadREQ, RouteFlood, agReq(0x77, 0x11), 2))
	}
	s := b.store(&Config{NodeBlacklist: []string{hiddenHex}})
	for _, tx := range advTx {
		hiddenAdverts += agScore(s, tx)
	}
	var req int64
	for _, tx := range reqTx {
		req += agScore(s, tx)
	}
	g := agGroups(t, s, w)
	if got := agTotal(t, g, "adverts_beyond"); got != 0 {
		t.Errorf("adverts_beyond %d, want 0: a hidden node is never beyond", got)
	}
	if got := agTotal(t, g, "adverts"); got < hiddenAdverts {
		t.Errorf("adverts %d lacks the hidden node's %d", got, hiddenAdverts)
	}
	if g.Adverts.Nodes != 1 || g.Adverts.NodesBeyond != 0 {
		t.Errorf("adverts %+v, want 1 node, 0 beyond", g.Adverts)
	}
	if got := agTotal(t, g, "fetch_often"); got != 0 {
		t.Errorf("fetch_often %d, want 0 for a pair touching a hidden byte", got)
	}
	if got := agTotal(t, g, "fetch"); got != req {
		t.Errorf("fetch %d, want %d", got, req)
	}
	if g.Fetch.Pairs != 0 || g.Fetch.OftenPairs != 0 {
		t.Errorf("fetch %+v, want no pair counted", g.Fetch)
	}
}

// Under 24 hours of packets the per-day parts cannot be told: state short,
// the often and beyond parts fold into their groups, no days.
func TestAirtimeGroups1966_ShortSpan(t *testing.T) {
	b := newAgBuilder()
	b.add(agDay0, PayloadACK, RouteFlood, make([]byte, 4), 0)
	n := agKey(0x41, 1)
	for i := 0; i < 4; i++ {
		b.add(agDay0.Add(time.Duration(i+1)*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n), 2)
	}
	for i := 0; i < 60; i++ {
		b.add(agDay0.Add(time.Duration(i)*10*time.Minute+time.Second), PayloadREQ, RouteFlood, agReq(1, 2), 2)
	}
	s := b.store(nil)
	w := TimeWindow{Since: agDay0.Format(time.RFC3339), Until: agDay0.Add(23 * time.Hour).Format(time.RFC3339)}
	g := agGroups(t, s, w)
	if g.State != "short" || g.SpanDays >= 1 {
		t.Fatalf("state %q span %v, want short", g.State, g.SpanDays)
	}
	if agTotal(t, g, "fetch_often") != 0 || agTotal(t, g, "adverts_beyond") != 0 || len(g.Days) != 0 {
		t.Errorf("short span: %+v", g)
	}
	if g.Fetch.OftenPairs != 0 || g.Adverts.NodesBeyond != 0 {
		t.Errorf("short span counts: %+v %+v", g.Fetch, g.Adverts)
	}
	if agTotal(t, g, "fetch") == 0 || agTotal(t, g, "adverts") == 0 {
		t.Errorf("short span lost airtime: %v", g.Totals)
	}
}

// short follows the span as the answer gives it (three decimals), so a
// client reading spanDays decides as the server did: 20 seconds short of a
// day is sent as 1 and is not short.
func TestAirtimeGroups1966_ShortFollowsSentSpan(t *testing.T) {
	b := newAgBuilder()
	b.add(agDay0, PayloadACK, RouteFlood, make([]byte, 4), 0)
	n := agKey(0x41, 1)
	for i := 0; i < 4; i++ {
		b.add(agDay0.Add(time.Duration(i+1)*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n), 2)
	}
	s := b.store(nil)
	w := TimeWindow{Since: agDay0.Format(time.RFC3339), Until: agDay0.Add(24*time.Hour - 20*time.Second).Format(time.RFC3339)}
	g := agGroups(t, s, w)
	if g.SpanDays != 1 || g.State != "ok" || len(g.Days) == 0 || g.Adverts.NodesBeyond != 1 {
		t.Fatalf("span %v state %q days %d nodesBeyond %d: want 1, ok, days, 1", g.SpanDays, g.State, len(g.Days), g.Adverts.NodesBeyond)
	}
}

// The span starts at the first packet when the store does not hold the
// window's start, and the last day of a window that ends mid-day is partial.
func TestAirtimeGroups1966_SpanAndPartialDays(t *testing.T) {
	b := newAgBuilder()
	b.add(agDay0.Add(12*time.Hour), PayloadREQ, RouteFlood, agReq(1, 2), 1)
	b.add(agDay0.Add(40*time.Hour), PayloadREQ, RouteFlood, agReq(1, 2), 1)
	s := b.store(nil)
	w := TimeWindow{Since: agDay0.Add(-72 * time.Hour).Format(time.RFC3339), Until: agDay0.Add(60 * time.Hour).Format(time.RFC3339)}
	g := agGroups(t, s, w)
	if g.SpanDays != 2 {
		t.Fatalf("span %v, want 2 (first packet to the window's end)", g.SpanDays)
	}
	var dates []string
	var partial []bool
	for _, d := range g.Days {
		dates = append(dates, d.Date)
		partial = append(partial, d.Partial)
	}
	if strings.Join(dates, ",") != "2026-12-23,2026-12-24,2026-12-25" || fmt.Sprint(partial) != "[true false true]" {
		t.Errorf("days %v partial %v", dates, partial)
	}
	var total int64
	for _, d := range g.Days {
		total += d.Total
	}
	if total != g.TotalScore {
		t.Errorf("days total %d != %d", total, g.TotalScore)
	}
}

// Without an end to the window the span ends now, or at the last packet
// when a clock ahead stamped it later.
func TestAirtimeGroups1966_SpanEndsAtLastPacketAheadOfNow(t *testing.T) {
	now := time.Now().UTC()
	b := newAgBuilder()
	b.add(now.Add(-12*time.Hour), PayloadREQ, RouteFlood, agReq(1, 2), 1)
	b.add(now.Add(20*time.Hour), PayloadREQ, RouteFlood, agReq(1, 2), 1)
	s := b.store(nil)
	g := agGroups(t, s, TimeWindow{})
	if g.SpanDays < 1.3 || g.State != "ok" {
		t.Fatalf("span %v state %q, want about 32 hours, ok", g.SpanDays, g.State)
	}
}

// While the startup load still runs, the oldest days are not all read.
func TestAirtimeGroups1966_Counting(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	b.add(agDay0.Add(time.Hour), PayloadREQ, RouteFlood, agReq(1, 2), 1)
	s := b.store(nil)
	s.startupLoadStarted.Store(true)
	if g := agGroups(t, s, w); g.State != "counting" {
		t.Fatalf("state %q, want counting", g.State)
	}
	s.signalStartupLoadDone()
	if g := agGroups(t, s, w); g.State != "ok" {
		t.Fatalf("state %q after the load, want ok", g.State)
	}
}

// analytics.airtimeGroups: enabled false leaves the field out; invalid
// thresholds fall back to the defaults with one warning each.
func TestAirtimeGroups1966_Config(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	s := b.store(nil)
	off := false
	s.config = &Config{Analytics: &AnalyticsConfig{AirtimeGroups: &AirtimeGroupsConfig{Enabled: &off}}}
	if _, ok := s.computeRelayAirtimeShare(w)["groups"]; ok {
		t.Fatal("groups present while airtimeGroups.enabled is false")
	}
	var warned []string
	warn := func(f string, a ...interface{}) { warned = append(warned, fmt.Sprintf(f, a...)) }
	got := resolveAirtimeGroupsConfig(&Config{Analytics: &AnalyticsConfig{AirtimeGroups: &AirtimeGroupsConfig{AskOftenPerDay: -3, AdvertsPerDay: 5000}}}, warn)
	if !got.enabled || got.askOftenPerDay != 48 || got.advertsPerDay != 2 || len(warned) != 2 {
		t.Fatalf("resolved %+v, warnings %q", got, warned)
	}
	warned = nil
	got = resolveAirtimeGroupsConfig(nil, warn)
	if !got.enabled || got.askOftenPerDay != 48 || got.advertsPerDay != 2 || len(warned) != 0 {
		t.Fatalf("defaults %+v, warnings %q", got, warned)
	}
	got = resolveAirtimeGroupsConfig(&Config{Analytics: &AnalyticsConfig{AirtimeGroups: &AirtimeGroupsConfig{AskOftenPerDay: 24, AdvertsPerDay: 3}}}, warn)
	if got.askOftenPerDay != 24 || got.advertsPerDay != 3 || len(warned) != 0 {
		t.Fatalf("set %+v, warnings %q", got, warned)
	}
	// The JSON names of the config.
	var cfg Config
	if err := json.Unmarshal([]byte(`{"analytics":{"airtimeGroups":{"enabled":false,"askOftenPerDay":30,"advertsPerDay":4}}}`), &cfg); err != nil {
		t.Fatal(err)
	}
	got = resolveAirtimeGroupsConfig(&cfg, warn)
	if got.enabled || got.askOftenPerDay != 30 || got.advertsPerDay != 4 {
		t.Fatalf("from JSON %+v", got)
	}
}

// The groups depend on who is hidden, so the cached answer is kept apart
// per hidden set.
func TestAirtimeGroups1966_CacheKeyFollowsHiddenSet(t *testing.T) {
	s := newAgBuilder().store(nil)
	before := s.relayAirtimeShareCacheKey(TimeWindow{})
	s.hiddenSnap.Store(&hiddenIdentitySnapshot{keyEpoch: 41})
	if after := s.relayAirtimeShareCacheKey(TimeWindow{}); after == before {
		t.Fatalf("cache key %q did not change with the hidden set", after)
	}
}

// At most one pass a minute per window: the groups ride Relay Airtime
// Share's cached answer (rfCacheTTL, 60 s by default), so a second request
// within the TTL is served from the cache, groups and all, with no walk.
func TestAirtimeGroups1966_CachedWithinTTL(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	b.add(agDay0.Add(time.Hour), PayloadPATH, RouteFlood, agReq(1, 2), 1)
	s := b.store(nil)
	s.rfCacheTTL = time.Minute
	first := s.GetRelayAirtimeShareWithWindow(w)
	if _, ok := first["groups"].(AirtimeGroups); !ok || first["cached"] == true {
		t.Fatalf("first answer: groups %T, cached %v", first["groups"], first["cached"])
	}
	misses := s.cacheMisses
	second := s.GetRelayAirtimeShareWithWindow(w)
	if second["cached"] != true || s.cacheMisses != misses {
		t.Fatalf("second answer within the TTL was computed again (cached %v, misses %d -> %d)", second["cached"], misses, s.cacheMisses)
	}
	if g, ok := second["groups"].(AirtimeGroups); !ok || g.TotalScore != first["groups"].(AirtimeGroups).TotalScore {
		t.Fatalf("cached answer lost its groups: %#v", second["groups"])
	}
}

// The answer's JSON field names (plan §5).
func TestAirtimeGroups1966_JSONShape(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	b.add(agDay0.Add(time.Hour), PayloadPATH, RouteFlood, agReq(1, 2), 1)
	s := b.store(nil)
	raw, err := json.Marshal(agGroups(t, s, w))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{`"state":"ok"`, `"totalScore":`, `"spanDays":2`, `"keys":[`, `"totals":[`, `"days":[{"date":"2026-12-23","partial":false,"total":`, `"scores":[`, `"fetch":{"pairs":0,"oftenPairs":0,"perDay":48}`, `"adverts":{"nodes":0,"nodesBeyond":0,"perDay":2}`} {
		if !strings.Contains(string(raw), f) {
			t.Errorf("JSON lacks %s: %s", f, raw)
		}
	}
}

// The fast path decides exactly as the full decode, or leaves the row to
// it: hand-made rows with escapes, duplicates, legacy and odd spellings,
// and every GRP_TXT row of the E2E fixture.
func TestAirtimeGroups1966_GrpTxtFastPathAgrees(t *testing.T) {
	rows := []string{
		`{"type":"CHAN","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","channel":"#test","text":"hi","sender":"a"}`,
		`{"type":"CHAN","channelHashHex":"81","decryptionStatus":"decrypted","channel":"#wardriving","text":"x"}`,
		`{"type":"CHAN","channelHashHex":"81","decryptionStatus":"decrypted","channel":"#WARDRIVING","text":"x"}`,
		`{"type":"GRP_TXT","channelHashHex":"6E","decryptionStatus":"decryption_failed"}`,
		`{"type":"GRP_TXT","channelHashHex":"6E","decryptionStatus":"no_key"}`,
		`{"type":"CHAN","channelHashHex":"11","decryptionStatus":"decrypted","text":"no channel"}`,
		`{"type":"CHAN","channelHashHex":"11","decryptionStatus":"decrypted","channel":"","text":"empty channel"}`,
		`{"type":"CHAN","channelHashHex":"11","decryptionStatus":"decrypted","channel":null}`,
		`{"type":"CHAN","channelHashHex":"11","decryptionStatus":"decrypted","channel":"#a\"b"}`,
		`{"type":"CHAN","channelHashHex":"11","decryptionStatus":"decrypted","channel":"#test"}`,
		`{"type":"CHAN","channelHashHex":"11","decryptionStatus":"","channel":"#test","text":"legacy, empty status"}`,
		`{"type":"CHAN","channelHash":217,"channel":"#test","text":"legacy without a status"}`,
		`{"type":"CHAN","channelHash":5,"channel":"#test","text":"legacy, hash does not match"}`,
		`{"type":"CHAN","channelHash":5,"channel":"ch5","text":"placeholder"}`,
		`{"type":"CHAN","decryptionStatus": "decrypted","channel": "#test"}`,
		`{"type":"CHAN","decryptionStatus":"decrypted","channel":"#test","decryptionStatus":"no_key"}`,
		`{"type":"CHAN","decryptionStatus":"decrypted","channel":"#test","channel":""}`,
		`{"type":"CHAN","text":"\"decryptionStatus\":\"decrypted\",\"channel\":\"#x\"","decryptionStatus":"no_key"}`,
		`{"type":"CHAN","decryptionStatus":"decrypted","channel":"#test","text":"ends with a backslash \\"}`,
		`{"type":"CHAN","decryptionStatus":"decrypted\\","channel":"#test"}`,
		`{"type":"CHAN","channelHashHex":"81","decryptionStatus":"decrypted","channel":"\u0023wardriving"}`,
		`{"type":"CHAN","channelHashHex":"11","decryptionStatus":"decr\u0079pted","channel":"#test"}`,
		`not json`,
		`{}`,
	}
	if src := fixturePathForTest(t); src != "" {
		db, err := OpenDB(src)
		if err != nil {
			t.Fatal(err)
		}
		defer db.conn.Close()
		q, err := db.conn.Query(`SELECT decoded_json FROM transmissions WHERE payload_type = 5 AND decoded_json IS NOT NULL`)
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		for q.Next() {
			var s string
			if err := q.Scan(&s); err != nil {
				t.Fatal(err)
			}
			rows = append(rows, s)
			n++
		}
		q.Close()
		if n < 100 {
			t.Fatalf("only %d GRP_TXT rows in the fixture", n)
		}
	}
	decided := 0
	for _, r := range rows {
		want := grpTxtGroupDecoded(r)
		if got := grpTxtAirtimeGroup(r); got != want {
			t.Errorf("%s: %s, decoded says %s", r, airtimeGroupKeys[got], airtimeGroupKeys[want])
		}
		if g, ok := grpTxtGroupFast(r); ok {
			decided++
			if g != want {
				t.Errorf("fast path %s: %s, decoded says %s", r, airtimeGroupKeys[g], airtimeGroupKeys[want])
			}
		}
	}
	if decided < len(rows)/2 {
		t.Errorf("fast path decided only %d of %d rows", decided, len(rows))
	}
}

// fixturePathForTest copies the E2E fixture into the test's temp dir.
func fixturePathForTest(t *testing.T) string {
	t.Helper()
	src := filepath.Join("..", "..", "test-fixtures", "e2e-fixture.db")
	raw, err := os.ReadFile(src)
	if err != nil {
		t.Fatalf("fixture: %v", err)
	}
	dst := filepath.Join(t.TempDir(), "fixture.db")
	if err := os.WriteFile(dst, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return dst
}
