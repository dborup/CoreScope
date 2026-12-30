package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/lora"
	"github.com/meshcore-analyzer/packetpath"
)

// #1977 part 1: fetching (REQ, RESPONSE, ANON_REQ) split by how it was sent,
// to the whole mesh (flood) or along a known route (direct), and the prefixes
// that ask and are asked, by airtime, in the same walk and by the same rule
// as the groups (airtime_groups.go).

func TestAirtimeRoute1977_FetchSplitByRoute(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	at := agDay0.Add(3 * time.Hour)
	var flood, direct []*StoreTx
	flood = append(flood,
		b.add(at, PayloadREQ, RouteFlood, agReq(0x66, 0x19), 5),
		b.add(at.Add(time.Minute), PayloadREQ, RouteTransportFlood, agReq(0x66, 0x19), 4),
		b.add(at.Add(2*time.Minute), PayloadANON_REQ, RouteFlood, agAnon(0x66, agKey(0x31, 1)), 3),
	)
	direct = append(direct,
		b.add(at.Add(3*time.Minute), PayloadREQ, RouteDirect, agReq(0x66, 0x19), 2),
		b.add(at.Add(4*time.Minute), PayloadRESPONSE, RouteTransportDirect, agReq(0x19, 0x66), 1),
		b.add(at.Add(5*time.Minute), PayloadREQ, RouteDirect, agReq(0x44, 0x19), 0), // no repeater seen
	)
	// Seen both ways (route_mask, #89): counted once, sent to the whole
	// mesh, as the request statistics count a mixed request.
	mixed := b.add(at.Add(6*time.Minute), PayloadREQ, RouteDirect, agReq(0x66, 0x19), 2)
	mixed.routeMask = uint8(packetpath.RouteMaskFlood | packetpath.RouteMaskDirect)
	mixed.routeMaskKnown = true
	flood = append(flood, mixed)
	// Only direct bits in the mask beat a flood header.
	maskDirect := b.add(at.Add(7*time.Minute), PayloadREQ, RouteFlood, agReq(0x66, 0x19), 1)
	maskDirect.routeMask = uint8(packetpath.RouteMaskDirect)
	maskDirect.routeMaskKnown = true
	direct = append(direct, maskDirect)
	// A frame whose pair cannot be read still counts by its route.
	short := b.add(at.Add(8*time.Minute), PayloadREQ, RouteDirect, nil, 1)
	short.RawHex = short.RawHex[:4] // header and path byte only
	direct = append(direct, short)
	// Not fetching: in neither part.
	b.add(at.Add(9*time.Minute), PayloadTXT_MSG, RouteDirect, make([]byte, 30), 3)

	s := b.store(nil)
	g := agGroups(t, s, w)
	part := func(txs []*StoreTx) (n int, score, bytes int64) {
		for _, tx := range txs {
			n++
			score += agScore(s, tx)
			bytes += int64(len(tx.RawHex) / 2)
		}
		return
	}
	preset := s.resolveLoRaPreset()
	for _, c := range []struct {
		name string
		got  AirtimeRoutePart
		txs  []*StoreTx
	}{{"flood", g.Fetch.Flood, flood}, {"direct", g.Fetch.Direct, direct}} {
		n, score, bytes := part(c.txs)
		wantToA := int64(lora.TimeOnAir(int((bytes+int64(n)/2)/int64(n)), preset))
		if c.got.Packets != n || c.got.Score != score || c.got.ToANs != wantToA {
			t.Errorf("%s: %+v, want packets %d score %d toaNs %d", c.name, c.got, n, score, wantToA)
		}
	}
	if sum := g.Fetch.Flood.Score + g.Fetch.Direct.Score; sum != agTotal(t, g, "fetch_often")+agTotal(t, g, "fetch") {
		t.Errorf("flood + direct %d != fetch groups %d", sum, agTotal(t, g, "fetch_often")+agTotal(t, g, "fetch"))
	}
}

// No fetching: both parts zero, toaNs 0, no rows.
func TestAirtimeRoute1977_NoFetching(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	g := agGroups(t, b.store(nil), w)
	if g.Fetch.Flood != (AirtimeRoutePart{}) || g.Fetch.Direct != (AirtimeRoutePart{}) {
		t.Errorf("parts %+v %+v, want zero", g.Fetch.Flood, g.Fetch.Direct)
	}
	if g.Fetch.Senders == nil || g.Fetch.Receivers == nil || len(g.Fetch.Senders) != 0 || len(g.Fetch.Receivers) != 0 {
		t.Errorf("senders %v receivers %v, want empty lists", g.Fetch.Senders, g.Fetch.Receivers)
	}
}

// Senders and receivers: per first byte, the airtime of its pairs (requests,
// the answers to them and logins, as the groups count a pair) and its REQs;
// sorted by airtime, then requests, then prefix; at most ten.
func TestAirtimeRoute1977_AskersByAirtime(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	at := agDay0.Add(2 * time.Hour)
	minute := func(i int) time.Time { return at.Add(time.Duration(i) * time.Minute) }
	i := 0
	// 0x19 asks often along a known route: many requests, little airtime.
	for k := 0; k < 30; k++ {
		b.add(minute(i), PayloadREQ, RouteDirect, agReq(0x66, 0x19), 1)
		i++
	}
	// 0x2a asks twice by flood, each passed on by 40 repeaters, plus one
	// answer to it and one login: the most airtime.
	b.add(minute(i), PayloadREQ, RouteFlood, agReq(0x77, 0x2a), 40)
	b.add(minute(i+1), PayloadREQ, RouteFlood, agReq(0x78, 0x2a), 40)
	b.add(minute(i+2), PayloadRESPONSE, RouteFlood, agReq(0x2a, 0x77), 30)
	b.add(minute(i+3), PayloadANON_REQ, RouteFlood, agAnon(0x77, agKey(0x2a, 9)), 20)
	i += 4
	// Twelve more askers, one request each, 3..14 repeaters: only ten rows.
	for k := 0; k < 12; k++ {
		b.add(minute(i), PayloadREQ, RouteFlood, agReq(0x90, byte(0xa0+k)), 3+k)
		i++
	}
	// Two askers with the same airtime and requests: the prefix decides.
	b.add(minute(i), PayloadREQ, RouteFlood, agReq(0x91, 0x0c), 2)
	b.add(minute(i+1), PayloadREQ, RouteFlood, agReq(0x91, 0x0b), 2)
	s := b.store(nil)
	g := agGroups(t, s, w)

	type agg struct {
		reqs  int
		score int64
	}
	senders, receivers := map[byte]*agg{}, map[byte]*agg{}
	for _, tx := range s.packets {
		if tx.PayloadType == nil {
			continue
		}
		pt := *tx.PayloadType
		if pt != PayloadREQ && pt != PayloadRESPONSE && pt != PayloadANON_REQ {
			continue
		}
		pair, ok := fetchPair(tx)
		if !ok {
			t.Fatalf("pair of %s", tx.Hash)
		}
		for _, side := range []struct {
			m map[byte]*agg
			b byte
		}{{senders, byte(pair >> 8)}, {receivers, byte(pair)}} {
			a := side.m[side.b]
			if a == nil {
				a = &agg{}
				side.m[side.b] = a
			}
			a.score += agScore(s, tx)
			if pt == PayloadREQ {
				a.reqs++
			}
		}
	}
	check := func(name string, rows []AirtimeAsker, want map[byte]*agg) {
		t.Helper()
		if len(rows) != min(10, len(want)) {
			t.Fatalf("%s: %d rows, want %d", name, len(rows), min(10, len(want)))
		}
		for k, r := range rows {
			v, ok := hexByteAt(r.Prefix, 0)
			if !ok || len(r.Prefix) != 2 || strings.ToLower(r.Prefix) != r.Prefix {
				t.Fatalf("%s row %d prefix %q", name, k, r.Prefix)
			}
			a := want[v]
			if a == nil || r.Requests != a.reqs || r.Score != a.score {
				t.Errorf("%s row %d %+v, want %+v", name, k, r, a)
			}
			if k > 0 {
				p := rows[k-1]
				if p.Score < r.Score || p.Score == r.Score && (p.Requests < r.Requests || p.Requests == r.Requests && p.Prefix > r.Prefix) {
					t.Errorf("%s: row %d %+v before %+v", name, k, p, r)
				}
			}
		}
		// Every left-out prefix has no more airtime than the last row.
		last := rows[len(rows)-1]
		shown := map[string]bool{}
		for _, r := range rows {
			shown[r.Prefix] = true
		}
		for bt, a := range want {
			if !shown[hexPrefixByte(bt)] && a.score > last.Score {
				t.Errorf("%s: %02x with %d left out, last row %+v", name, bt, a.score, last)
			}
		}
	}
	check("senders", g.Fetch.Senders, senders)
	check("receivers", g.Fetch.Receivers, receivers)
	if g.Fetch.Senders[0].Prefix != "2a" {
		t.Errorf("top sender %+v, want 2a (the most airtime, not the most requests)", g.Fetch.Senders[0])
	}
	if r := g.Fetch.Senders; r[len(r)-1].Prefix == "0c" {
		t.Errorf("tie: 0c listed before 0b")
	}
}

// Bytes are listed as the request statistics list them: a prefix shared
// with a hidden node is still a row, with no name in it. Leaving it out
// would mark the byte as hidden; so would leaving its pairs out of the
// pair count (PR#1990 review F1).
func TestAirtimeRoute1977_AskersKeepHiddenBytes(t *testing.T) {
	hidden := strings.Repeat("d2", 32)
	cfg := &Config{NodeBlacklist: []string{hidden}}
	b := newAgBuilder()
	w := twoDays(b)
	b.add(agDay0.Add(time.Hour), PayloadREQ, RouteFlood, agReq(0x66, 0xd2), 9)
	b.add(agDay0.Add(2*time.Hour), PayloadREQ, RouteFlood, agReq(0xd2, 0x19), 4)
	g := agGroups(t, b.store(cfg), w)
	if len(g.Fetch.Senders) != 2 || g.Fetch.Senders[0].Prefix != "d2" || g.Fetch.Receivers[1].Prefix != "d2" {
		t.Errorf("senders %+v receivers %+v", g.Fetch.Senders, g.Fetch.Receivers)
	}
	if g.Fetch.Pairs != 2 {
		t.Errorf("pairs %d: a pair touching a hidden byte counts as any other", g.Fetch.Pairs)
	}
}

// The answer's new fields, by name; an old client reads the old ones as
// before (the keys and totals are unchanged).
func TestAirtimeRoute1977_JSONShape(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	b.add(agDay0.Add(time.Hour), PayloadREQ, RouteFlood, agReq(0x66, 0x19), 3)
	b.add(agDay0.Add(2*time.Hour), PayloadREQ, RouteDirect, agReq(0x66, 0x19), 1)
	g := agGroups(t, b.store(nil), w)
	raw, err := json.Marshal(g)
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Keys  []string `json:"keys"`
		Fetch map[string]json.RawMessage
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"pairs", "oftenPairs", "perDay", "flood", "direct", "senders", "receivers"} {
		if _, ok := m.Fetch[k]; !ok {
			t.Errorf("fetch.%s missing in %s", k, raw)
		}
	}
	if !strings.Contains(string(m.Fetch["flood"]), `"packets":1`) || !strings.Contains(string(m.Fetch["flood"]), `"toaNs":`) {
		t.Errorf("fetch.flood %s", m.Fetch["flood"])
	}
	if !strings.Contains(string(m.Fetch["senders"]), `{"prefix":"19","requests":2,"score":`) {
		t.Errorf("fetch.senders %s", m.Fetch["senders"])
	}
	if strings.Join(m.Keys, ",") != strings.Join(airtimeGroupKeys[:], ",") {
		t.Errorf("keys changed: %v", m.Keys)
	}
}
