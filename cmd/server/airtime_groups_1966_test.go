package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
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

// store holds the packets in first_seen order, as a restart's Load does.
func (b *agBuilder) store(cfg *Config) *PacketStore {
	sort.SliceStable(b.txs, func(i, j int) bool { return b.txs[i].FirstSeen < b.txs[j].FirstSeen })
	return b.storeAsIngested(cfg)
}

// storeAsIngested holds the packets in the order they were added, as live
// ingest appends them (ID order; first_seen is the observer's time).
func (b *agBuilder) storeAsIngested(cfg *Config) *PacketStore {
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

// coverHours adds a zero-airtime ACK at the start of each of n hours from
// at: the store holds packets in those hours, with no airtime.
func coverHours(b *agBuilder, at time.Time, n int) {
	for h := 0; h < n; h++ {
		b.add(at.Add(time.Duration(h)*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 0)
	}
}

// twoDays is a window of exactly two UTC days that holds packets in every
// hour (48 covered hours: averages run over two days).
func twoDays(b *agBuilder) TimeWindow {
	coverHours(b, agDay0, 48)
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
	want := []string{"fetch_often", "fetch", "adverts_beyond", "adverts", "readable", "wardriving", "unknown", "paths", "other"}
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
	if g.State != "ok" || g.CoveredHours != 48 || g.ShortWindow || g.DaysLeftOut != 0 {
		t.Fatalf("state %q coveredHours %d shortWindow %v daysLeftOut %d, want ok 48 false 0", g.State, g.CoveredHours, g.ShortWindow, g.DaysLeftOut)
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
		{"GRP_TXT wardriving", PayloadGRP_TXT, RouteFlood, 0, wardriving, "wardriving"},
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
// and it is in neither node count (plan §3). Pairs are counted whoever
// holds their bytes (PR#1990 review F1): a pair touching a hidden
// identity's first byte counts and can ask often, as without the hiding,
// and the answer equals the one without it but for the node counts.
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
	if got := agTotal(t, g, "fetch_often"); got != req {
		t.Errorf("fetch_often %d, want %d: the pair asks often, hidden byte or not", got, req)
	}
	if got := agTotal(t, g, "fetch"); got != 0 {
		t.Errorf("fetch %d, want 0", got)
	}
	if g.Fetch.Pairs != 1 || g.Fetch.OftenPairs != 1 {
		t.Errorf("fetch %+v, want the pair counted", g.Fetch)
	}
	agSameButNodes(t, g, agGroups(t, b.store(nil), w))
}

// Under 24 covered hours the per-day parts cannot be told: state short,
// the often and beyond parts fold into their groups, no days. A window
// under a day says so (shortWindow).
func TestAirtimeGroups1966_ShortSpan(t *testing.T) {
	b := newAgBuilder()
	coverHours(b, agDay0, 23)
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
	if g.State != "short" || g.CoveredHours != 23 || !g.ShortWindow {
		t.Fatalf("state %q coveredHours %d shortWindow %v, want short 23 true", g.State, g.CoveredHours, g.ShortWindow)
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

// Short is decided on the covered hours: 24 is a day and not short, 23 is
// short; the window itself is a week, so shortWindow is false and the page
// says the server holds less than a day (#1975 F5).
func TestAirtimeGroups1966_ShortAtCoveredHours(t *testing.T) {
	week := TimeWindow{Since: agDay0.Add(-6 * 24 * time.Hour).Format(time.RFC3339), Until: agDay0.Add(24 * time.Hour).Format(time.RFC3339)}
	for _, c := range []struct {
		hours int
		state string
	}{{24, "ok"}, {23, "short"}} {
		b := newAgBuilder()
		coverHours(b, agDay0, c.hours)
		n := agKey(0x41, 1)
		for i := 0; i < 4; i++ {
			b.add(agDay0.Add(time.Duration(i+1)*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n), 2)
		}
		g := agGroups(t, b.store(nil), week)
		if g.CoveredHours != c.hours || g.State != c.state || g.ShortWindow {
			t.Errorf("%d hours: coveredHours %d state %q shortWindow %v, want %s, false", c.hours, g.CoveredHours, g.State, g.ShortWindow, c.state)
		}
		if wantBeyond := map[string]int{"ok": 1, "short": 0}[c.state]; g.Adverts.NodesBeyond != wantBeyond || (len(g.Days) > 0) != (c.state == "ok") {
			t.Errorf("%d hours: nodesBeyond %d days %d", c.hours, g.Adverts.NodesBeyond, len(g.Days))
		}
	}
}

// The days are those that hold packets; partial when the window or the
// packets the server holds start or end within the day.
func TestAirtimeGroups1966_SpanAndPartialDays(t *testing.T) {
	b := newAgBuilder()
	coverHours(b, agDay0.Add(12*time.Hour), 29) // 23 Dec 12:00 to 24 Dec 16:00
	b.add(agDay0.Add(12*time.Hour), PayloadREQ, RouteFlood, agReq(1, 2), 1)
	b.add(agDay0.Add(40*time.Hour), PayloadREQ, RouteFlood, agReq(1, 2), 1)
	s := b.store(nil)
	w := TimeWindow{Since: agDay0.Add(-72 * time.Hour).Format(time.RFC3339), Until: agDay0.Add(60 * time.Hour).Format(time.RFC3339)}
	g := agGroups(t, s, w)
	if g.CoveredHours != 29 || g.State != "ok" {
		t.Fatalf("coveredHours %d state %q, want 29 ok", g.CoveredHours, g.State)
	}
	var dates []string
	var partial []bool
	for _, d := range g.Days {
		dates = append(dates, d.Date)
		partial = append(partial, d.Partial)
	}
	// 25 Dec is in the window but holds no packet: not listed.
	if strings.Join(dates, ",") != "2026-12-23,2026-12-24" || fmt.Sprint(partial) != "[true false]" {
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
// when a clock ahead stamped it later: its day is listed, and it is partial.
func TestAirtimeGroups1966_SpanEndsAtLastPacketAheadOfNow(t *testing.T) {
	now := time.Now().UTC()
	b := newAgBuilder()
	coverHours(b, now.Add(-12*time.Hour), 33)
	ahead := b.add(now.Add(20*time.Hour), PayloadREQ, RouteFlood, agReq(1, 2), 1)
	s := b.store(nil)
	g := agGroups(t, s, TimeWindow{})
	if g.CoveredHours < 32 || g.State != "ok" || len(g.Days) == 0 {
		t.Fatalf("coveredHours %d state %q days %d, want about 33, ok", g.CoveredHours, g.State, len(g.Days))
	}
	if last := g.Days[len(g.Days)-1]; last.Date != ahead.FirstSeen[:10] || !last.Partial {
		t.Errorf("last day %+v, want %s, partial", last, ahead.FirstSeen[:10])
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
	for _, f := range []string{`"state":"ok"`, `"totalScore":`, `"coveredHours":48`, `"shortWindow":false`, `"keys":[`, `"totals":[`, `"days":[{"date":"2026-12-23","partial":false,"total":`, `"daysLeftOut":0`, `"scores":[`, `"fetch":{"pairs":0,"oftenPairs":0,"perDay":48,`, `"adverts":{"nodes":0,"nodesBeyond":0,"perDay":2}`} {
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
		`{"type":"CHAN","decryptionStatus":"decrypted","channel":"","channel":"#wardriving"}`,
		`{"type":"CHAN","decryptionStatus":"decrypted","channel":"#wardriving","channel":"#test"}`,
		`{"type":"CHAN","channel":"#wardriving","decryptionStatus":"decrypted"}`,
		`{"type":"CHAN","channel":"#wardriving","decryptionStatus":"decrypted","channel":"#test"}`,
		`{"type":"CHAN","channel":"","decryptionStatus":"decrypted","channel":"#wardriving"}`,
		`{"type":"CHAN","decryptionStatus":"decrypted","channel":"#test","channel":"#a\"b"}`,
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

// agHiddenStore is a two-day store with a real hidden snapshot, built as
// production builds it (rebuildHiddenIdentities). Besides the case's own
// packets it holds one visible pair that asks often (0x51 → 0x52, 60 a
// day), so each case also shows the visible counts still work.
func agHiddenStore(t *testing.T, cfg *Config, db *DB, build func(b *agBuilder)) *PacketStore {
	t.Helper()
	b := newAgBuilder()
	twoDays(b)
	for i := 0; i < 120; i++ {
		b.add(agDay0.Add(time.Duration(i)*24*time.Minute+3*time.Second), PayloadREQ, RouteFlood, agReq(0x52, 0x51), 1)
	}
	build(b)
	s := b.store(cfg)
	s.db = db
	for _, tx := range s.packets {
		if tx.ID > s.maxTxID {
			s.maxTxID = tx.ID
		}
	}
	s.rebuildHiddenIdentities()
	if s.hiddenSnap.Load() == nil {
		t.Fatal("setup: no hidden snapshot")
	}
	return s
}

// agHiddenPredicateNil fails the test unless the store's transmission
// predicate is nil: the production state of a hidden identity that has no
// ADVERT or ANON_REQ in the store (#1975 review F1).
func agHiddenPredicateNil(t *testing.T, s *PacketStore, want bool) {
	t.Helper()
	s.mu.RLock()
	p := s.hiddenPredicateLocked()
	s.mu.RUnlock()
	if (p == nil) != want {
		t.Fatalf("setup: transmission predicate nil = %v, want %v", p == nil, want)
	}
}

// Hidden identities leave the node counts whether or not they have a
// transmission in the store (#1975 review F1, F2): the hidden keys come
// from the identities' keys (the snapshot's and the config's), not from the
// transmission predicate, which is nil when no hidden identity has an
// ADVERT or ANON_REQ stored. Their pairs count as any other (PR#1990 review
// F1): the answer equals the one with nothing hidden but for the node
// counts.
func TestAirtimeGroups1966_HiddenIdentitiesFromKeys(t *testing.T) {
	// allPairs: both pairs ask often, with all their airtime, and the
	// answer is the plain store's (same packets, nothing hidden) but for
	// the node counts.
	allPairs := func(t *testing.T, g AirtimeGroups, hiddenFetch int64, s *PacketStore, plain AirtimeGroups) {
		t.Helper()
		if g.Fetch.Pairs != 2 || g.Fetch.OftenPairs != 2 {
			t.Errorf("fetch %+v, want both pairs (2 pairs, 2 often)", g.Fetch)
		}
		var visible int64
		for _, tx := range s.packets {
			if *tx.PayloadType == PayloadREQ && strings.HasSuffix(tx.RawHex[:12], "5251") {
				visible += agScore(s, tx)
			}
		}
		if got := agTotal(t, g, "fetch_often"); got != visible+hiddenFetch {
			t.Errorf("fetch_often %d, want both pairs' %d", got, visible+hiddenFetch)
		}
		if got := agTotal(t, g, "fetch"); got != 0 {
			t.Errorf("fetch %d, want 0", got)
		}
		agSameButNodes(t, g, plain)
	}
	agWindow := TimeWindow{Since: agDay0.Format(time.RFC3339), Until: agDay0.Add(48 * time.Hour).Format(time.RFC3339)}
	plainOf := func(t *testing.T, fill func(b *agBuilder)) AirtimeGroups {
		t.Helper()
		return agGroups(t, agHiddenStore(t, &Config{}, nil, fill), agWindow)
	}
	// reqs adds 60 REQs a day for two days from asker to asked.
	reqs := func(b *agBuilder, asked, asker byte) (txs []*StoreTx) {
		for i := 0; i < 120; i++ {
			txs = append(txs, b.add(agDay0.Add(time.Duration(i)*24*time.Minute+time.Second), PayloadREQ, RouteFlood, agReq(asked, asker), 2))
		}
		return txs
	}
	sumScores := func(s *PacketStore, txs []*StoreTx) (n int64) {
		for _, tx := range txs {
			n += agScore(s, tx)
		}
		return n
	}

	t.Run("hidden asker with adverts in the store", func(t *testing.T) {
		key := agKey(0x32, 3)
		keyHex := hex.EncodeToString(key)
		var hiddenTx []*StoreTx
		fill := func(b *agBuilder) {
			hiddenTx = reqs(b, 0x31, 0x32)
			for i := 0; i < 5; i++ {
				b.add(agDay0.Add(time.Duration(i+1)*time.Hour+7*time.Second), PayloadADVERT, RouteFlood, agAdvert(key), 2).DecodedJSON =
					`{"type":"ADVERT","pubKey":"` + keyHex + `","name":"Asker"}`
			}
		}
		plain := plainOf(t, fill)
		s := agHiddenStore(t, &Config{NodeBlacklist: []string{keyHex}}, nil, fill)
		agHiddenPredicateNil(t, s, false)
		g := agGroups(t, s, agWindow)
		allPairs(t, g, sumScores(s, hiddenTx), s, plain)
		if g.Adverts.Nodes != 0 || g.Adverts.NodesBeyond != 0 || agTotal(t, g, "adverts_beyond") != 0 {
			t.Errorf("adverts %+v beyond %d: the hidden node is in a node count", g.Adverts, agTotal(t, g, "adverts_beyond"))
		}
	})

	t.Run("hidden asked node", func(t *testing.T) {
		key := agKey(0x33, 4)
		var hiddenTx []*StoreTx
		fill := func(b *agBuilder) {
			hiddenTx = reqs(b, 0x33, 0x61)
			// Its adverts carry no decoded key, so no transmission of it
			// is hidden: only its key in the frame tells it apart.
			for i := 0; i < 5; i++ {
				b.add(agDay0.Add(time.Duration(i+1)*time.Hour+9*time.Second), PayloadADVERT, RouteFlood, agAdvert(key), 2)
			}
		}
		plain := plainOf(t, fill)
		s := agHiddenStore(t, &Config{NodeBlacklist: []string{hex.EncodeToString(key)}}, nil, fill)
		agHiddenPredicateNil(t, s, true)
		g := agGroups(t, s, agWindow)
		allPairs(t, g, sumScores(s, hiddenTx), s, plain)
		if g.Adverts.Nodes != 0 || g.Adverts.NodesBeyond != 0 || agTotal(t, g, "adverts_beyond") != 0 {
			t.Errorf("adverts %+v beyond %d: the hidden node is in a node count", g.Adverts, agTotal(t, g, "adverts_beyond"))
		}
	})

	t.Run("hidden key with no advert and no login in the store", func(t *testing.T) {
		key := agKey(0x34, 5)
		var hiddenTx []*StoreTx
		fill := func(b *agBuilder) {
			hiddenTx = reqs(b, 0x62, 0x34)
			// Its answers count with the pair.
			hiddenTx = append(hiddenTx, b.add(agDay0.Add(5*time.Hour), PayloadRESPONSE, RouteDirect, agReq(0x34, 0x62), 3))
		}
		plain := plainOf(t, fill)
		s := agHiddenStore(t, &Config{NodeBlacklist: []string{strings.ToUpper(hex.EncodeToString(key))}}, nil, fill)
		agHiddenPredicateNil(t, s, true)
		g := agGroups(t, s, agWindow)
		allPairs(t, g, sumScores(s, hiddenTx), s, plain)
	})

	t.Run("blacklisted after the snapshot was built", func(t *testing.T) {
		key := agKey(0x36, 7)
		cfg := &Config{}
		var hiddenTx []*StoreTx
		s := agHiddenStore(t, cfg, nil, func(b *agBuilder) {
			hiddenTx = reqs(b, 0x64, 0x36)
		})
		plain := agGroups(t, s, agWindow)
		// The config hides the key before the next rebuild: only the
		// config's own keys can say so.
		cfg.SetNodeBlacklist([]string{hex.EncodeToString(key)})
		if _, ok := s.hiddenSnap.Load().pk[hex.EncodeToString(key)]; ok {
			t.Fatal("setup: the snapshot already holds the key")
		}
		g := agGroups(t, s, agWindow)
		allPairs(t, g, sumScores(s, hiddenTx), s, plain)
	})

	t.Run("name-hidden node", func(t *testing.T) {
		key := agKey(0x35, 6)
		keyHex := hex.EncodeToString(key)
		db := setupTestDB(t)
		t.Cleanup(func() { db.Close() })
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, '🚫Quiet', 'companion')`, keyHex); err != nil {
			t.Fatal(err)
		}
		cfg := &Config{}
		cfg.SetHiddenNamePrefixes([]string{"🚫"})
		var hiddenTx []*StoreTx
		fill := func(b *agBuilder) {
			hiddenTx = reqs(b, 0x63, 0x35)
		}
		plain := plainOf(t, fill)
		s := agHiddenStore(t, cfg, db, fill)
		agHiddenPredicateNil(t, s, true)
		if _, ok := s.hiddenSnap.Load().pk[keyHex]; !ok {
			t.Fatal("setup: the name-hidden key is not in the snapshot")
		}
		g := agGroups(t, s, agWindow)
		allPairs(t, g, sumScores(s, hiddenTx), s, plain)
	})
}

// "Beyond two a day" does not depend on the order of the store (#1975
// review F3): live ingest appends in ID order while first_seen is the
// observer's time, so a late packet from the day before can sit between a
// node's adverts. The answer is the same in ingest order and after a
// restart (Load orders by first_seen).
func TestAirtimeGroups1966_AdvertsOrderIndependent(t *testing.T) {
	build := func() (*agBuilder, []*StoreTx) {
		b := newAgBuilder()
		coverHours(b, agDay0.Add(time.Hour), 47)
		n := agKey(0x41, 1)
		day1 := agDay0.Add(24 * time.Hour)
		var beyond []*StoreTx
		b.add(day1.Add(1*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n), 3)
		b.add(day1.Add(2*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n), 3)
		// Late: heard at the start of day 0, ingested now. It is the
		// earliest packet, so day 0 is whole, not partial.
		b.add(agDay0, PayloadREQ, RouteFlood, agReq(1, 2), 2)
		beyond = append(beyond, b.add(day1.Add(3*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n), 4))
		beyond = append(beyond, b.add(day1.Add(4*time.Hour), PayloadADVERT, RouteFlood, agAdvert(n), 5))
		return b, beyond
	}
	w := TimeWindow{Since: agDay0.Add(-24 * time.Hour).Format(time.RFC3339), Until: agDay0.Add(48 * time.Hour).Format(time.RFC3339)}
	b, beyondTx := build()
	live := b.storeAsIngested(nil)
	if late, before := live.packets[len(live.packets)-3], live.packets[len(live.packets)-4]; late.FirstSeen >= before.FirstSeen || late.FirstSeen[:10] == before.FirstSeen[:10] {
		t.Fatal("setup: the late packet is not out of order")
	}
	var want int64
	for _, tx := range beyondTx {
		want += agScore(live, tx)
	}
	gLive := agGroups(t, live, w)
	if len(gLive.Days) != 2 || gLive.Days[0].Partial || gLive.CoveredHours != 48 {
		t.Errorf("ingest order: days %+v coveredHours %d, want two days, the first whole, 48 hours", gLive.Days, gLive.CoveredHours)
	}
	if gLive.Adverts.NodesBeyond != 1 || agTotal(t, gLive, "adverts_beyond") != want {
		t.Errorf("ingest order: nodesBeyond %d adverts_beyond %d, want 1 and %d", gLive.Adverts.NodesBeyond, agTotal(t, gLive, "adverts_beyond"), want)
	}
	b2, _ := build()
	gRestart := agGroups(t, b2.store(nil), w)
	if !reflect.DeepEqual(gLive, gRestart) {
		t.Errorf("answer depends on the store's order:\ningest  %+v\nrestart %+v", gLive, gRestart)
	}
}

// Averages run over the hours that hold data (#1975 review F4, decided):
// a week's window with packets in 30 hours averages over 1.25 days, so 60
// REQs are exactly 48 a day (often) and 59 are not. Only the days that
// hold packets are listed.
func TestAirtimeGroups1966_CoveredHoursWithHoles(t *testing.T) {
	week := TimeWindow{Since: agDay0.Add(-5 * 24 * time.Hour).Format(time.RFC3339), Until: agDay0.Add(2 * 24 * time.Hour).Format(time.RFC3339)}
	b := newAgBuilder()
	coverHours(b, agDay0.Add(6*time.Hour), 18)  // 23 Dec 06:00-23:00
	coverHours(b, agDay0.Add(36*time.Hour), 12) // 24 Dec 12:00-23:00
	for i := 0; i < 60; i++ {
		b.add(agDay0.Add(6*time.Hour+time.Duration(i)*17*time.Minute+time.Second), PayloadREQ, RouteFlood, agReq(0xb2, 0xa1), 2)
	}
	for i := 0; i < 59; i++ {
		b.add(agDay0.Add(6*time.Hour+time.Duration(i)*17*time.Minute+2*time.Second), PayloadREQ, RouteFlood, agReq(0xb2, 0xc3), 2)
	}
	g := agGroups(t, b.store(nil), week)
	if g.CoveredHours != 30 || g.State != "ok" || g.ShortWindow {
		t.Fatalf("coveredHours %d state %q shortWindow %v, want 30 ok false", g.CoveredHours, g.State, g.ShortWindow)
	}
	if g.Fetch.Pairs != 2 || g.Fetch.OftenPairs != 1 {
		t.Errorf("fetch %+v, want 2 pairs, 1 often (60 in 30 hours is 48 a day; 59 is not)", g.Fetch)
	}
	if len(g.Days) != 2 || g.Days[0].Date != "2026-12-23" || g.Days[1].Date != "2026-12-24" || g.DaysLeftOut != 0 {
		t.Errorf("days %+v left out %d, want 23 and 24 Dec only", g.Days, g.DaysLeftOut)
	}

	// The same store with packets in 20 hours only: short, though the
	// window is a week.
	b = newAgBuilder()
	coverHours(b, agDay0.Add(6*time.Hour), 20)
	g = agGroups(t, b.store(nil), week)
	if g.State != "short" || g.CoveredHours != 20 || g.ShortWindow || len(g.Days) != 0 {
		t.Errorf("20 hours of a week: state %q coveredHours %d shortWindow %v days %d, want short 20 false 0", g.State, g.CoveredHours, g.ShortWindow, len(g.Days))
	}
}

// The day list holds at most the newest 31 days with packets, oldest
// first, and says how many older days are left out; empty days between
// them are not listed.
func TestAirtimeGroups1966_DayListNewest31(t *testing.T) {
	b := newAgBuilder()
	for d := 0; d < 40; d++ {
		at := agDay0.Add(time.Duration(-3*d) * 24 * time.Hour) // every third day
		b.add(at.Add(10*time.Hour), PayloadPATH, RouteFlood, agReq(1, 2), 1)
	}
	g := agGroups(t, b.store(nil), TimeWindow{})
	if g.CoveredHours != 40 || g.State != "ok" {
		t.Fatalf("coveredHours %d state %q", g.CoveredHours, g.State)
	}
	if len(g.Days) != 31 || g.DaysLeftOut != 9 {
		t.Fatalf("days %d left out %d, want 31 and 9", len(g.Days), g.DaysLeftOut)
	}
	if g.Days[30].Date != "2026-12-23" || g.Days[0].Date != agDay0.Add(-90*24*time.Hour).Format("2006-01-02") {
		t.Errorf("days from %s to %s", g.Days[0].Date, g.Days[30].Date)
	}
	var listed int64
	for _, d := range g.Days {
		listed += d.Total
	}
	if listed >= g.TotalScore {
		t.Errorf("the left-out days' airtime is still in the totals: listed %d, total %d", listed, g.TotalScore)
	}
}

// Each listed day carries its own pairs' airtime when the days arrive in
// any order and more of them than are listed: the pass keeps per-pair
// airtime only for the newest 31 days with packets (#1975 F12).
func TestAirtimeGroups1966_DayRowsKeepPairsOutOfOrder(t *testing.T) {
	for _, order := range []string{"oldest first", "newest first", "mixed"} {
		b := newAgBuilder()
		var req *StoreTx
		for d := 0; d < 40; d++ {
			day := d
			switch order {
			case "newest first":
				day = 39 - d
			case "mixed":
				day = (d * 17) % 40
			}
			at := agDay0.Add(time.Duration(-day) * 24 * time.Hour).Add(10 * time.Hour)
			req = b.add(at, PayloadREQ, RouteFlood, agReq(1, 2), 1)
			b.add(at.Add(time.Hour), PayloadPATH, RouteFlood, agReq(1, 2), 1)
		}
		s := b.storeAsIngested(nil)
		g := agGroups(t, s, TimeWindow{})
		if len(g.Days) != 31 || g.DaysLeftOut != 9 {
			t.Fatalf("%s: days %d left out %d", order, len(g.Days), g.DaysLeftOut)
		}
		one := int64(relayAirtime(len(req.RawHex)/2, 1, s.resolveLoRaPreset()))
		for _, d := range g.Days {
			if f := d.Scores[agFetch] + d.Scores[agFetchOften]; f != one {
				t.Errorf("%s: %s fetching %d, want %d", order, d.Date, f, one)
			}
		}
		if f := agTotal(t, g, "fetch") + agTotal(t, g, "fetch_often"); f != 40*one {
			t.Errorf("%s: fetching in the totals %d, want %d", order, f, 40*one)
		}
	}
}

// Bytes that are not hex make no pair and no node: hexByteAt's table.
func TestAirtimeGroups1966_HexByteAt(t *testing.T) {
	for _, c := range []struct {
		s  string
		i  int
		b  byte
		ok bool
	}{
		{"00ff", 0, 0x00, true}, {"00ff", 1, 0xff, true}, {"A9", 0, 0xa9, true}, {"fF", 0, 0xff, true},
		{"0g", 0, 0, false}, {"g0", 0, 0, false}, {"/0", 0, 0, false}, {":0", 0, 0, false},
		{"@0", 0, 0, false}, {"0G", 0, 0, false}, {"0 ", 0, 0, false}, {"\xff0", 0, 0, false},
		{"0", 0, 0, false}, {"00", 1, 0, false}, {"00", -1, 0, false},
	} {
		b, ok := hexByteAt(c.s, c.i)
		if ok != c.ok || (ok && b != c.b) {
			t.Errorf("hexByteAt(%q, %d) = %#x, %v; want %#x, %v", c.s, c.i, b, ok, c.b, c.ok)
		}
	}
	b := newAgBuilder()
	twoDays(b)
	req := b.add(agDay0.Add(time.Hour), PayloadREQ, RouteFlood, agReq(0x12, 0x34), 1)
	adv := b.add(agDay0.Add(2*time.Hour), PayloadADVERT, RouteFlood, agAdvert(agKey(0x56, 1)), 1)
	off, ok := framePayloadStart(req.RawHex)
	if !ok {
		t.Fatal("no payload in the REQ's frame")
	}
	req.RawHex = req.RawHex[:2*off] + "1z" + req.RawHex[2*off+2:]
	off, _ = framePayloadStart(adv.RawHex)
	adv.RawHex = adv.RawHex[:2*off+14] + "x6" + adv.RawHex[2*off+16:]
	g := agGroups(t, b.store(nil), TimeWindow{})
	if g.Fetch.Pairs != 0 || g.Adverts.Nodes != 0 {
		t.Errorf("pairs %d nodes %d from frames that are not hex, want none", g.Fetch.Pairs, g.Adverts.Nodes)
	}
	if agTotal(t, g, "fetch") == 0 || agTotal(t, g, "adverts") == 0 {
		t.Errorf("their airtime left the groups: %v", g.Totals)
	}
}

// #wardriving messages have a group of their own (the owner's addition to
// the #1975 fix round): in the totals and the day rows, out of readable and
// other, and the groups still add up to total_score. Rows the fast path
// decides and legacy rows the full decode decides land alike.
func TestAirtimeGroups1966_WardrivingOwnGroup(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	fast := `{"type":"CHAN","channelHash":129,"channelHashHex":"81","decryptionStatus":"decrypted","channel":"#wardriving","text":"MM:abc"}`
	legacy := fmt.Sprintf(`{"type":"CHAN","channelHash":%d,"channel":"#wardriving","text":"MM:def"}`, hashtagChannelHash("#wardriving"))
	readable := `{"type":"CHAN","channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","channel":"#test","text":"hi"}`
	var wd, rd []*StoreTx
	for i, doc := range []string{fast, legacy, fast} {
		tx := b.add(agDay0.Add(time.Duration(i*20+1)*time.Hour), PayloadGRP_TXT, RouteFlood, agReq(0x81, 1), 2+i)
		tx.DecodedJSON = doc
		wd = append(wd, tx)
	}
	tx := b.add(agDay0.Add(2*time.Hour), PayloadGRP_TXT, RouteFlood, agReq(0x11, 1), 3)
	tx.DecodedJSON = readable
	rd = append(rd, tx)
	s := b.store(nil)
	if grpTxtGroupDecoded(legacy) != agWardriving {
		t.Fatalf("setup: the legacy row is not #wardriving to the full decode")
	}
	if _, ok := grpTxtGroupFast(legacy); ok {
		t.Fatalf("setup: the fast path decides the legacy row")
	}
	g := agGroups(t, s, w)
	var want, wantRead, wantDay0, wantDay1 int64
	for _, tx := range wd {
		want += agScore(s, tx)
		if tx.FirstSeen[:10] == "2026-12-23" {
			wantDay0 += agScore(s, tx)
		} else {
			wantDay1 += agScore(s, tx)
		}
	}
	for _, tx := range rd {
		wantRead += agScore(s, tx)
	}
	if got := agTotal(t, g, "wardriving"); got != want || want == 0 {
		t.Errorf("wardriving %d, want %d", got, want)
	}
	if got := agTotal(t, g, "readable"); got != wantRead {
		t.Errorf("readable %d, want %d (no #wardriving in it)", got, wantRead)
	}
	if got := agTotal(t, g, "other"); got != 0 {
		t.Errorf("other %d, want 0 (no #wardriving in it)", got)
	}
	var sum int64
	for _, v := range g.Totals {
		sum += v
	}
	if sum != g.TotalScore {
		t.Errorf("groups add up to %d, total_score %d", sum, g.TotalScore)
	}
	k := -1
	for i, key := range g.Keys {
		if key == "wardriving" {
			k = i
		}
	}
	if len(g.Days) != 2 || g.Days[0].Scores[k] != wantDay0 || g.Days[1].Scores[k] != wantDay1 {
		t.Errorf("wardriving by day %+v, want %d and %d", g.Days, wantDay0, wantDay1)
	}
}

// agAppendAfterSnapshot adds packets past the hidden snapshot's maxTxID, as
// a poll's IngestNewFromDB does before refreshHiddenIdentities runs: the
// snapshot does not cover them, so only the transmission predicate can
// tell that one of them is hidden.
func agAppendAfterSnapshot(t *testing.T, s *PacketStore, txs ...*StoreTx) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, tx := range txs {
		tx.ID = s.maxTxID + 1
		tx.Hash = fmt.Sprintf("late%012d", tx.ID)
		s.maxTxID = tx.ID
		s.packets = append(s.packets, tx)
		s.byTxID[tx.ID] = tx
		s.byHash[tx.Hash] = tx
		s.byPayloadType[*tx.PayloadType] = append(s.byPayloadType[*tx.PayloadType], tx)
		s.addToResolvedPubkeyIndex(tx.ID, []string{"r00", "r01"})
	}
}

// agLateTx is a packet for agAppendAfterSnapshot.
func agLateTx(at time.Time, pt, route int, payload []byte, decoded string) *StoreTx {
	p, rt := pt, route
	return &StoreTx{FirstSeen: at.UTC().Format(time.RFC3339), PayloadType: &p, RouteType: &rt,
		RawHex: agFrame(pt, route, 2, payload), DecodedJSON: decoded}
}

// agGroupsAddUp fails unless the totals and each day's scores add up.
func agGroupsAddUp(t *testing.T, g AirtimeGroups) {
	t.Helper()
	var sum int64
	for _, v := range g.Totals {
		sum += v
	}
	if sum != g.TotalScore {
		t.Errorf("groups add up to %d, total_score %d", sum, g.TotalScore)
	}
	for _, d := range g.Days {
		var n int64
		for _, v := range d.Scores {
			n += v
		}
		if n != d.Total {
			t.Errorf("day %s adds up to %d, total %d", d.Date, n, d.Total)
		}
	}
}

// A node that takes a hidden name in an advert the snapshot does not cover
// yet leaves the node counts at once (#1975 review R1): in any advert type,
// zero-hop too, and also when its earlier adverts in the same pass were
// already counted beyond two a day, whose airtime then moves back to
// adverts. Its pairs still count (PR#1990 review F1), and an ANON_REQ the
// predicate hides leaves the pair counts as they are.
func TestAirtimeGroups1966_HiddenNameAfterSnapshot(t *testing.T) {
	key := agKey(0x41, 9)
	keyHex := hex.EncodeToString(key)
	advertJSON := func(name string) string {
		return `{"type":"ADVERT","pubKey":"` + keyHex + `","name":"` + name + `"}`
	}
	window := TimeWindow{Since: agDay0.Format(time.RFC3339), Until: agDay0.Add(48 * time.Hour).Format(time.RFC3339)}
	// The node asks 0x42 60 times a day and sends five flood adverts on
	// day 0 under a plain name: three of them are beyond two a day.
	build := func(b *agBuilder) {
		for i := 0; i < 120; i++ {
			b.add(agDay0.Add(time.Duration(i)*24*time.Minute+5*time.Second), PayloadREQ, RouteFlood, agReq(0x42, 0x41), 2)
		}
		for i := 0; i < 5; i++ {
			b.add(agDay0.Add(time.Duration(i+1)*time.Hour+11*time.Second), PayloadADVERT, RouteFlood, agAdvert(key), 2).DecodedJSON = advertJSON("Me")
		}
	}
	hiddenAfter := func(t *testing.T, s *PacketStore, g AirtimeGroups) {
		t.Helper()
		if g.Fetch.Pairs != 2 || g.Fetch.OftenPairs != 2 {
			t.Errorf("fetch %+v, want both pairs (2 pairs, 2 often)", g.Fetch)
		}
		if g.Adverts.Nodes != 0 || g.Adverts.NodesBeyond != 0 {
			t.Errorf("adverts %+v: the renamed node is in a node count", g.Adverts)
		}
		if got := agTotal(t, g, "adverts_beyond"); got != 0 {
			t.Errorf("adverts_beyond %d, want 0: a hidden node is never beyond", got)
		}
		var spreading int64
		for _, tx := range s.packets {
			if *tx.PayloadType == PayloadADVERT && *tx.RouteType == RouteFlood {
				spreading += agScore(s, tx)
			}
		}
		if got := agTotal(t, g, "adverts"); got != spreading || spreading == 0 {
			t.Errorf("adverts %d, want all spreading adverts' %d", got, spreading)
		}
		for i, k := range g.Keys {
			if k == "adverts_beyond" {
				for _, d := range g.Days {
					if d.Scores[i] != 0 {
						t.Errorf("day %s adverts_beyond %d, want 0", d.Date, d.Scores[i])
					}
				}
			}
		}
		agGroupsAddUp(t, g)
	}
	newStore := func(t *testing.T) *PacketStore {
		cfg := &Config{}
		cfg.SetHiddenNamePrefixes([]string{"🚫"})
		s := agHiddenStore(t, cfg, nil, build)
		if len(s.hiddenSnap.Load().pk) != 0 {
			t.Fatal("setup: the node is hidden before the rename")
		}
		// Before the rename it counts: two pairs ask often, one node is beyond.
		g := agGroups(t, s, window)
		if g.Fetch.OftenPairs != 2 || g.Adverts.NodesBeyond != 1 || agTotal(t, g, "adverts_beyond") == 0 {
			t.Fatalf("setup: before the rename fetch %+v adverts %+v", g.Fetch, g.Adverts)
		}
		return s
	}

	for _, route := range []struct {
		name  string
		route int
	}{{"zero-hop", RouteDirect}, {"flood", RouteFlood}} {
		t.Run(route.name+" advert with a hidden name", func(t *testing.T) {
			s := newStore(t)
			agAppendAfterSnapshot(t, s, agLateTx(agDay0.Add(30*time.Hour), PayloadADVERT, route.route, agAdvert(key), advertJSON("🚫Me")))
			agHiddenPredicateNil(t, s, false)
			hiddenAfter(t, s, agGroups(t, s, window))
		})
	}

	t.Run("ANON_REQ of a key blacklisted while the pass runs", func(t *testing.T) {
		anonKey := agKey(0x43, 10)
		cfg := &Config{}
		s := agHiddenStore(t, cfg, nil, func(b *agBuilder) {
			for i := 0; i < 4; i++ {
				b.add(agDay0.Add(time.Duration(i+2)*time.Hour), PayloadANON_REQ, RouteFlood, agAnon(0x44, anonKey), 2).DecodedJSON =
					`{"type":"ANON_REQ","srcPubKey":"` + hex.EncodeToString(anonKey) + `"}`
			}
		})
		// The pass reads the config's keys before the lock; the blacklist
		// changes in between, so only the predicate knows.
		pass := s.startAirtimeGroupsPass(s.airtimeGroupsSettings())
		cfg.SetNodeBlacklist([]string{hex.EncodeToString(anonKey)})
		s.mu.RLock()
		walk := s.relayAirtimeWalk(window, pass)
		s.mu.RUnlock()
		if walk.groups.hidden == nil {
			t.Fatal("setup: no transmission predicate")
		}
		g := walk.groups.result(window, walk.oldest, walk.totalScore, true, agDay0.Add(48*time.Hour))
		if g.Fetch.Pairs != 2 || g.Fetch.OftenPairs != 1 {
			t.Errorf("fetch %+v, want both pairs, one asking often: the ANON_REQ's pair counts though its asker is hidden", g.Fetch)
		}
		agGroupsAddUp(t, g)
	})
}

// A node's count of spreading adverts in a day does not wrap (#1975 review
// T1): 70,000 in one day, past 65,535, are the first two within and every
// later one beyond.
func TestAirtimeGroups1966_AdvertCountPast65535(t *testing.T) {
	const n = 70000
	b := newAgBuilder()
	key := agKey(0x45, 11)
	for i := 0; i < n; i++ { // spread over all 24 hours of day 0
		b.add(agDay0.Add(time.Duration(i)*24*time.Hour/n), PayloadADVERT, RouteFlood, agAdvert(key), 1)
	}
	s := b.store(nil)
	g := agGroups(t, s, TimeWindow{Since: agDay0.Format(time.RFC3339), Until: agDay0.Add(24 * time.Hour).Format(time.RFC3339)})
	one := agScore(s, s.packets[0])
	if g.State != "ok" || g.Adverts.Nodes != 1 || g.Adverts.NodesBeyond != 1 {
		t.Fatalf("state %s adverts %+v, want ok and one node beyond", g.State, g.Adverts)
	}
	if got, want := agTotal(t, g, "adverts"), 2*one; got != want {
		t.Errorf("adverts %d, want the first two's %d", got, want)
	}
	if got, want := agTotal(t, g, "adverts_beyond"), int64(n-2)*one; got != want {
		t.Errorf("adverts_beyond %d, want %d (%d adverts)", got, want, n-2)
	}
	agGroupsAddUp(t, g)
}

// A packet with no first_seen (which TimeWindow.Includes lets in) leaves
// the pass's first and last packet alone (#1975 review P6): the first is
// the smallest first_seen, whatever comes after it.
func TestAirtimeGroups1966_EmptyFirstSeenKeepsSpan(t *testing.T) {
	p := newAirtimeGroupsPass(resolveAirtimeGroupsConfig(nil, nil), nil, nil)
	ack := func(fs string) *StoreTx {
		pt, rt := PayloadACK, RouteFlood
		return &StoreTx{FirstSeen: fs, PayloadType: &pt, RouteType: &rt, RawHex: agFrame(PayloadACK, RouteFlood, 0, make([]byte, 4))}
	}
	first, later, last := agDay0.Format(time.RFC3339), agDay0.Add(5*time.Hour).Format(time.RFC3339), agDay0.Add(9*time.Hour).Format(time.RFC3339)
	for _, fs := range []string{later, first, "", last, ""} {
		p.add(ack(fs), 1, 0)
	}
	if p.first != first || p.last != last {
		t.Errorf("first %q last %q, want %q and %q", p.first, p.last, first, last)
	}
}

// shortSpan says whether waiting adds hours (#1975 review P2): in a short
// answer it is true when the time counted (from the window's start, or the
// server's first packet when that is later, to the window's end) is under
// a day, false when that time is longer but its packets fall in fewer
// than 24 hours (sparse traffic). Never set in an answer that is not short.
func TestAirtimeGroups1966_ShortSpanWaits(t *testing.T) {
	week := func(end time.Time) TimeWindow {
		return TimeWindow{Since: end.Add(-7 * 24 * time.Hour).Format(time.RFC3339), Until: end.Format(time.RFC3339)}
	}
	t.Run("the server holds ten hours", func(t *testing.T) {
		b := newAgBuilder()
		coverHours(b, agDay0, 10)
		g := agGroups(t, b.store(nil), week(agDay0.Add(11*time.Hour)))
		if g.State != "short" || g.ShortWindow || !g.ShortSpan {
			t.Errorf("state %q shortWindow %v shortSpan %v, want short false true", g.State, g.ShortWindow, g.ShortSpan)
		}
	})
	t.Run("three days in ten hours", func(t *testing.T) {
		b := newAgBuilder()
		coverHours(b, agDay0, 4)
		coverHours(b, agDay0.Add(30*time.Hour), 3)
		coverHours(b, agDay0.Add(60*time.Hour), 3)
		g := agGroups(t, b.store(nil), week(agDay0.Add(70*time.Hour)))
		if g.State != "short" || g.CoveredHours != 10 || g.ShortWindow || g.ShortSpan {
			t.Errorf("state %q coveredHours %d shortWindow %v shortSpan %v, want short 10 false false", g.State, g.CoveredHours, g.ShortWindow, g.ShortSpan)
		}
	})
	t.Run("not short", func(t *testing.T) {
		b := newAgBuilder()
		coverHours(b, agDay0, 24)
		g := agGroups(t, b.store(nil), week(agDay0.Add(23*time.Hour+30*time.Minute)))
		if g.State != "ok" || g.ShortSpan {
			t.Errorf("state %q shortSpan %v, want ok false", g.State, g.ShortSpan)
		}
	})
}
