package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// agNodesOut is g without what depends on which nodes are counted: the two
// node counts, and the split of the spreading adverts' airtime between
// within and beyond two a day (a hidden node is never beyond). Everything
// else in the answer must not depend on whether a node is hidden or
// blacklisted (#1977, PR#1990 review F1).
func agNodesOut(g AirtimeGroups) AirtimeGroups {
	g.Adverts.Nodes, g.Adverts.NodesBeyond = 0, 0
	within, beyond := -1, -1
	for i, k := range g.Keys {
		switch k {
		case "adverts":
			within = i
		case "adverts_beyond":
			beyond = i
		}
	}
	merge := func(v []int64) []int64 {
		v = append([]int64(nil), v...)
		if within >= 0 && beyond >= 0 && beyond < len(v) {
			v[within] += v[beyond]
			v[beyond] = 0
		}
		return v
	}
	g.Totals = merge(g.Totals)
	days := make([]AirtimeGroupDay, len(g.Days))
	for i, d := range g.Days {
		d.Scores = merge(d.Scores)
		days[i] = d
	}
	g.Days = days
	return g
}

// agSameButNodes fails unless the two answers' groups are byte-identical in
// JSON but for the node counts (agNodesOut).
func agSameButNodes(t *testing.T, with, without AirtimeGroups) {
	t.Helper()
	a, err := json.Marshal(agNodesOut(with))
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(agNodesOut(without))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(a, b) {
		t.Errorf("the answer depends on the hiding beyond the node counts:\nwith    %s\nwithout %s", a, b)
	}
}

// agAnswerJSON is the whole relay-airtime-share answer as JSON.
func agAnswerJSON(t *testing.T, s *PacketStore, w TimeWindow) []byte {
	t.Helper()
	raw, err := json.Marshal(s.computeRelayAirtimeShare(w))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// The review's case: 0x19 asks 0xd2 and 0x44 asks 0x66, 30 times each.
// With d2's key blacklisted (or hidden by its name) the whole answer is
// byte-identical to the one without: no window around one pair can tell
// whether one of its bytes belongs to a hidden node. A blacklisted node
// that only logs in changes nothing either.
func TestAirtimePrivacy1990_HiddenByteOracle(t *testing.T) {
	hidden := strings.Repeat("d2", 32)
	anon := agKey(0xab, 3)
	fill := func() (*agBuilder, TimeWindow) {
		b := newAgBuilder()
		w := twoDays(b)
		for i := 0; i < 30; i++ {
			at := agDay0.Add(time.Duration(i)*time.Hour + time.Minute)
			b.add(at, PayloadREQ, RouteFlood, agReq(0xd2, 0x19), 3)
			b.add(at.Add(time.Minute), PayloadREQ, RouteFlood, agReq(0x66, 0x44), 3)
			b.add(at.Add(2*time.Minute), PayloadANON_REQ, RouteFlood, agAnon(0x55, anon), 2)
		}
		return b, w
	}
	b, w := fill()
	plain := agAnswerJSON(t, b.store(nil), w)
	for name, cfg := range map[string]*Config{
		"d2 blacklisted":        {NodeBlacklist: []string{hidden}},
		"ab blacklisted":        {NodeBlacklist: []string{strings.ToUpper(hex.EncodeToString(anon))}},
		"both, and an observer": {NodeBlacklist: []string{hidden, hex.EncodeToString(anon)}, ObserverBlacklist: []string{strings.Repeat("66", 32)}},
		"a key no packet holds": {NodeBlacklist: []string{strings.Repeat("19", 32)}},
	} {
		b, w := fill()
		if got := agAnswerJSON(t, b.store(cfg), w); !bytes.Equal(got, plain) {
			t.Errorf("%s: the answer differs from the one without hiding:\nwith    %s\nwithout %s", name, got, plain)
		}
	}
	b, w = fill()
	g := agGroups(t, b.store(&Config{NodeBlacklist: []string{hidden}}), w)
	if g.Fetch.Pairs != 3 || len(g.Fetch.Senders) != 2 || len(g.Fetch.Receivers) != 2 {
		t.Errorf("pairs %d, senders %+v, receivers %+v: three pairs, two with requests on each side", g.Fetch.Pairs, g.Fetch.Senders, g.Fetch.Receivers)
	}
}

// A hidden node with adverts beyond two a day: the answer equals the one
// without hiding but for the node counts and the beyond part's airtime,
// which belong to the node counted.
func TestAirtimePrivacy1990_OnlyNodeCountsDiffer(t *testing.T) {
	key := agKey(0x77, 7)
	fill := func() (*agBuilder, TimeWindow) {
		b := newAgBuilder()
		w := twoDays(b)
		for i := 0; i < 5; i++ {
			b.add(agDay0.Add(time.Duration(i+1)*time.Hour), PayloadADVERT, RouteFlood, agAdvert(key), 2).DecodedJSON =
				`{"type":"ADVERT","pubKey":"` + hex.EncodeToString(key) + `","name":"Seen"}`
		}
		for i := 0; i < 120; i++ {
			b.add(agDay0.Add(time.Duration(i)*24*time.Minute+time.Second), PayloadREQ, RouteFlood, agReq(0x11, 0x77), 2)
		}
		return b, w
	}
	b, w := fill()
	ps := b.store(nil)
	plain := agGroups(t, ps, w)
	b, w = fill()
	hs := b.store(&Config{NodeBlacklist: []string{hex.EncodeToString(key)}})
	g := agGroups(t, hs, w)
	// Outside the groups (rows, totals) the answers are byte-identical.
	rest := func(s *PacketStore) []byte {
		res := s.computeRelayAirtimeShare(w)
		delete(res, "groups")
		raw, err := json.Marshal(res)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	if a, c := rest(ps), rest(hs); !bytes.Equal(a, c) {
		t.Errorf("rows differ:\nwithout %s\nwith    %s", a, c)
	}
	if plain.Adverts.Nodes != 1 || plain.Adverts.NodesBeyond != 1 || g.Adverts.Nodes != 0 || g.Adverts.NodesBeyond != 0 {
		t.Fatalf("setup: adverts %+v without, %+v with the blacklist", plain.Adverts, g.Adverts)
	}
	if g.Fetch.Pairs != 1 || g.Fetch.OftenPairs != 1 {
		t.Errorf("fetch %+v: the hidden node's pair counts", g.Fetch)
	}
	agSameButNodes(t, g, plain)
}

// Who lists only bytes the Requests tab lists, bytes with requests (PR#1990
// review F2): one that only logs in (ANON_REQ) or only answers (RESPONSE
// without a REQ of its own pair) is in no row; its airtime stays in fetch
// and its pair in the pair count.
func TestAirtimePrivacy1990_OnlyBytesWithRequests(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	for i := 0; i < 30; i++ {
		at := agDay0.Add(time.Duration(i)*time.Hour + time.Minute)
		b.add(at, PayloadANON_REQ, RouteFlood, agAnon(0x55, agKey(0xab, 3)), 9) // logs in only
		b.add(at.Add(time.Minute), PayloadRESPONSE, RouteFlood, agReq(0xc1, 0xc2), 9)
		b.add(at.Add(2*time.Minute), PayloadREQ, RouteFlood, agReq(0x66, 0x19), 1)
	}
	g := agGroups(t, b.store(nil), w)
	prefixes := func(rows []AirtimeAsker) (out []string) {
		for _, r := range rows {
			out = append(out, r.Prefix)
			if r.Requests <= 0 {
				t.Errorf("row %+v without requests", r)
			}
		}
		return out
	}
	if s, r := strings.Join(prefixes(g.Fetch.Senders), ","), strings.Join(prefixes(g.Fetch.Receivers), ","); s != "19" || r != "66" {
		t.Errorf("senders %q receivers %q, want 19 and 66 only", s, r)
	}
	if g.Fetch.Pairs != 3 {
		t.Errorf("pairs %d, want 3", g.Fetch.Pairs)
	}
	if agTotal(t, g, "fetch")+agTotal(t, g, "fetch_often") != g.Fetch.Flood.Score {
		t.Errorf("fetch airtime %d + %d, want every fetching packet's %d", agTotal(t, g, "fetch"), agTotal(t, g, "fetch_often"), g.Fetch.Flood.Score)
	}
}

// With the request statistics switched off the answer lists no first
// byte, as the Requests tab lists none (PR#1990 review F4); the counts stay.
func TestAirtimePrivacy1990_NoAskersWhenStatsOff(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	for i := 0; i < 30; i++ {
		b.add(agDay0.Add(time.Duration(i)*time.Hour+time.Minute), PayloadREQ, RouteFlood, agReq(0x66, 0x19), 2)
	}
	on := agGroups(t, b.store(nil), w)
	off := agGroups(t, b.store(&Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{Enabled: false, WindowDays: 7}}), w)
	if len(on.Fetch.Senders) != 1 || len(on.Fetch.Receivers) != 1 {
		t.Fatalf("setup: senders %+v receivers %+v with the statistics on", on.Fetch.Senders, on.Fetch.Receivers)
	}
	raw, err := json.Marshal(off.Fetch)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"senders":[],"receivers":[]`) {
		t.Errorf("fetch %s: want empty lists, not null", raw)
	}
	off.Fetch.Senders, off.Fetch.Receivers = on.Fetch.Senders, on.Fetch.Receivers
	a, _ := json.Marshal(on)
	c, _ := json.Marshal(off)
	if !bytes.Equal(a, c) {
		t.Errorf("only the lists may change:\non  %s\noff %s", a, c)
	}
}

// The askers' order: airtime, then requests, then the prefix (PR#1990
// review F5). 0x9a and 0x1b have the same airtime; 0x9a has two requests,
// 0x1b one request and one answer, so 0x9a comes first though its prefix
// is higher.
func TestAirtimePrivacy1990_AskersTieOnRequests(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	at := agDay0.Add(time.Hour)
	b.add(at, PayloadREQ, RouteFlood, agReq(0x01, 0x9a), 4)
	b.add(at.Add(time.Minute), PayloadREQ, RouteFlood, agReq(0x01, 0x9a), 4)
	b.add(at.Add(2*time.Minute), PayloadREQ, RouteFlood, agReq(0x02, 0x1b), 4)
	b.add(at.Add(3*time.Minute), PayloadRESPONSE, RouteFlood, agReq(0x1b, 0x02), 4)
	g := agGroups(t, b.store(nil), w)
	s := g.Fetch.Senders
	if len(s) != 2 || s[0].Score != s[1].Score {
		t.Fatalf("setup: senders %+v, want two with the same airtime", s)
	}
	if s[0].Prefix != "9a" || s[0].Requests != 2 || s[1].Prefix != "1b" || s[1].Requests != 1 {
		t.Errorf("senders %+v, want 9a (2 requests) before 1b (1)", s)
	}
}
