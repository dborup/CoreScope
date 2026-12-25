package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// #1548 keys. Receivers 11..14, senders by their first byte.
var (
	req1548Second   = "12" + strings.Repeat("21", 31) // repeater, prefix 12
	req1548Hidden   = "13" + strings.Repeat("22", 31) // blacklisted repeater, prefix 13
	req1548ShareA   = "14" + strings.Repeat("23", 31) // two repeaters on prefix 14
	req1548ShareB   = "14" + strings.Repeat("24", 31)
	req1548OneSided = "ef" + strings.Repeat("05", 31) // logs in at 11 only
	req1548Secret   = "c1" + strings.Repeat("06", 31) // blacklisted companion
)

// req1548Send feeds n flooded REQs from src to dest, one observer each.
func req1548Send(c *exitHintCounter, src, dest string, n int, at time.Time) {
	for range n {
		tx := eh1282Tx(PayloadREQ, eh1282Req(src, dest), at, eh1282Other)
		tx.RawHex = "1122"
		tx.Observations[0].wireRoute = RouteFlood + 1
		eh1282Feed(c, tx)
	}
}

func req1548Login(c *exitHintCounter, key, dest string, at time.Time) {
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", key, dest), at, eh1282Other))
}

// req1548Scenario: one day, names from 100 a day, the whole day proven.
//   - ab: two clients share the byte. "client" (eh1282Exit) logs in at 11
//     and asks it 100 times, "other client" (eh1282SameByte) logs in at 12
//     and asks it 100 times. Both pairs are named, by different keys.
//   - ef: logs in at 11 only and asks it 120 times; asks 12 30 times.
//   - c1: a blacklisted client asks 12 150 times after a login.
//   - 20..2b: twelve senders ask prefix 14, sender 0x20+i i+1 times; 20 also
//     asks 13 50 times. 20 → 14 falls outside 14's top ten.
func req1548Scenario(t testing.TB) (*Server, *Config, *httptest.ResponseRecorder, func(path string) *httptest.ResponseRecorder) {
	t.Helper()
	cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 100, 0}, HiddenNamePrefixes: []string{"private"}}
	cfg.SetNodeBlacklist([]string{req1548Hidden, req1548Secret})
	s, h := requestServer(t, cfg)
	requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-23*time.Hour))
	for _, n := range [][3]string{
		{eh1282Exit, "client", "companion"},
		{eh1282SameByte, "other client", "companion"},
		{req1548OneSided, "one sided", "companion"},
		{req1548Secret, "secret", "companion"},
		{req1548Second, "second", "repeater"},
		{req1548Hidden, "hidden", "repeater"},
		{req1548ShareA, "share a", "repeater"},
		{req1548ShareB, "share b", "room"},
	} {
		requestNode(t, s.db, n[0], n[1], n[2])
	}
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	req1548Login(c, eh1282Exit, "11", at.Add(-time.Minute))
	req1548Login(c, eh1282SameByte, "12", at.Add(-time.Minute))
	req1548Login(c, req1548OneSided, "11", at.Add(-time.Minute))
	req1548Login(c, req1548Secret, "12", at.Add(-time.Minute))
	req1548Send(c, "ab", "11", 100, at)
	req1548Send(c, "ab", "12", 100, at)
	req1548Send(c, "ef", "11", 120, at)
	req1548Send(c, "ef", "12", 30, at)
	req1548Send(c, "c1", "12", 150, at)
	for i := range 12 {
		req1548Send(c, fmt.Sprintf("%02x", 0x20+i), "14", i+1, at)
	}
	req1548Send(c, "20", "13", 50, at)
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	return s, cfg, nil, get
}

// req1548WithoutReceiver checks that a node page answer ends with the
// #1769 receiver block, exactly, with every request unknown (these
// scenarios have no route evidence), and returns the answer without it:
// everything before the block stays byte for byte.
func req1548WithoutReceiver(t testing.TB, pk, body string) string {
	t.Helper()
	got := strings.TrimSpace(body)
	var v struct {
		Requests uint32 `json:"requests"`
	}
	if err := json.Unmarshal([]byte(got), &v); err != nil {
		t.Fatalf("%s: %v: %s", pk, err, got)
	}
	block := fmt.Sprintf(`,"receiver":{"couldBeThisNode":0,"probablyOtherNode":0,"unknown":%d,"incomplete":false}}`, v.Requests)
	if !strings.HasSuffix(got, block) {
		t.Errorf("%s: the answer does not end with %s: %s", pk, block, got)
		return got
	}
	return strings.TrimSuffix(got, block) + "}"
}

// The node page's answer is fixed byte for byte across the #1548 refactor
// of its naming rule. Captured on master a9c9c3b46.
func TestNodeRequestsUnchanged1548(t *testing.T) {
	_, _, _, get := req1548Scenario(t)
	for _, pk := range []string{requestTarget, req1548Second, req1548ShareA} {
		w := get("/api/nodes/" + pk + "/requests")
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", pk, w.Code, w.Body.String())
		}
		if got := req1548WithoutReceiver(t, pk, w.Body.String()); got != req1548Golden[pk] {
			t.Errorf("%s changed:\n got %s\nwant %s", pk, got, req1548Golden[pk])
		}
	}
}

var req1548Golden = map[string]string{
	requestTarget: `{"prefix":"11","windowDays":1,"coverageHours":24,"requests":220,"logins":2,"responses":0,"loginsPerDay":2,"responsesPerDay":0,"flood":220,"direct":0,"relays":220,"requestsPerDay":220,"floodShare":1,"airtimeMsPerDay":88760.32,"percentile":33.333333333333336,"ambiguous":false,"sharedPrefix":[],"distinctRequesters":2,"requesters":[{"prefix":"ef","requests":120,"requestsPerDay":120,"floodShare":1,"airtimeMsPerDay":48414.72,"pubkey":"ef05050505050505050505050505050505050505050505050505050505050505","name":"one sided","knownExit":false,"matchedBy":"login-prefix"},{"prefix":"ab","requests":100,"requestsPerDay":100,"floodShare":1,"airtimeMsPerDay":40345.6,"pubkey":"ab01010101010101010101010101010101010101010101010101010101010101","name":"client","knownExit":false,"matchedBy":"login-prefix"}],"incomplete":false}`,
	req1548Second: `{"prefix":"12","windowDays":1,"coverageHours":24,"requests":280,"logins":2,"responses":0,"loginsPerDay":2,"responsesPerDay":0,"flood":280,"direct":0,"relays":280,"requestsPerDay":280,"floodShare":1,"airtimeMsPerDay":112967.68,"percentile":66.66666666666667,"ambiguous":false,"sharedPrefix":[],"distinctRequesters":3,"requesters":[{"prefix":"c1","requests":150},{"prefix":"ab","requests":100,"requestsPerDay":100,"floodShare":1,"airtimeMsPerDay":40345.6,"pubkey":"ab03030303030303030303030303030303030303030303030303030303030303","name":"other client","knownExit":false,"matchedBy":"login-prefix"},{"prefix":"ef","requests":30}],"incomplete":false}`,
	req1548ShareA: `{"prefix":"14","windowDays":1,"coverageHours":24,"requests":78,"logins":0,"responses":0,"loginsPerDay":0,"responsesPerDay":0,"flood":78,"direct":0,"relays":78,"requestsPerDay":78,"floodShare":1,"airtimeMsPerDay":31469.568,"percentile":0,"ambiguous":true,"sharedPrefix":[{"pubkey":"1424242424242424242424242424242424242424242424242424242424242424","name":"share b","role":"room"}],"distinctRequesters":12,"requesters":[{"prefix":"2b","requests":12},{"prefix":"2a","requests":11},{"prefix":"29","requests":10},{"prefix":"28","requests":9},{"prefix":"27","requests":8},{"prefix":"26","requests":7},{"prefix":"25","requests":6},{"prefix":"24","requests":5},{"prefix":"23","requests":4},{"prefix":"22","requests":3}],"incomplete":false}`,
}

func req1548GET(t testing.TB, get func(string) *httptest.ResponseRecorder) RequestAnalytics {
	t.Helper()
	w := get("/api/analytics/requests")
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var out RequestAnalytics
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func req1548Sender(t testing.TB, a RequestAnalytics, prefix string) RequestSenderRow {
	t.Helper()
	for _, r := range a.Senders.Rows {
		if r.Prefix == prefix {
			return r
		}
	}
	t.Fatalf("no sender %s in %+v", prefix, a.Senders.Rows)
	return RequestSenderRow{}
}

func req1548Receiver(t testing.TB, a RequestAnalytics, prefix string) RequestReceiverRow {
	t.Helper()
	for _, r := range a.Receivers.Rows {
		if r.Prefix == prefix {
			return r
		}
	}
	t.Fatalf("no receiver %s in %+v", prefix, a.Receivers.Rows)
	return RequestReceiverRow{}
}

func req1548Keys(nodes []RequestPeer) []string {
	var out []string
	for _, n := range nodes {
		out = append(out, n.Name)
	}
	return out
}

func TestRequestAnalyticsSenders1548(t *testing.T) {
	_, _, _, get := req1548Scenario(t)
	a := req1548GET(t, get)
	if a.WindowDays != 1 || a.CoverageHours != 24 || a.Incomplete || a.RowLimit != 50 {
		t.Fatalf("header: %+v", a)
	}
	if a.Senders.Total != 15 || len(a.Senders.Rows) != 15 || a.Receivers.Total != 4 || len(a.Receivers.Rows) != 4 {
		t.Fatalf("totals: senders %d/%d receivers %d/%d", a.Senders.Total, len(a.Senders.Rows), a.Receivers.Total, len(a.Receivers.Rows))
	}
	var order []string
	for _, r := range a.Senders.Rows[:5] {
		order = append(order, fmt.Sprintf("%s=%d", r.Prefix, r.Requests))
	}
	if got := strings.Join(order, " "); got != "ab=200 c1=150 ef=150 20=51 2b=12" {
		t.Fatalf("order: %s", got)
	}

	t.Run("several clients on one prefix", func(t *testing.T) {
		ab := req1548Sender(t, a, "ab")
		if ab.Receivers != 2 || ab.Name != nil || ab.RequestsPerDay != 200 || ab.FloodShare != 1 || ab.AirtimeMsPerDay <= 0 {
			t.Fatalf("ab: %+v", ab)
		}
		if len(ab.TopReceivers) != 2 || ab.TopReceivers[0].Prefix != "11" || ab.TopReceivers[1].Prefix != "12" {
			t.Fatalf("ab receivers: %+v", ab.TopReceivers)
		}
		r11, r12 := ab.TopReceivers[0], ab.TopReceivers[1]
		if r11.Sender == nil || r11.Sender.Name != "client" || r12.Sender == nil || r12.Sender.Name != "other client" {
			t.Fatalf("pair names: %+v %+v", r11.Sender, r12.Sender)
		}
		if r11.Requests != 100 || strings.Join(req1548Keys(r11.Nodes), ",") != "target" || r12.NodeCount != 1 {
			t.Fatalf("pair nodes: %+v %+v", r11, r12)
		}
	})
	t.Run("known at one receiver only", func(t *testing.T) {
		ef := req1548Sender(t, a, "ef")
		if ef.Name == nil || ef.Name.Pubkey != req1548OneSided || ef.Name.Name != "one sided" || ef.Name.Receivers != 1 || ef.Name.Requests != 120 || ef.Name.MatchedBy != "login-prefix" {
			t.Fatalf("ef name: %+v", ef.Name)
		}
		if ef.Requests != 150 || ef.Receivers != 2 || ef.TopReceivers[1].Sender != nil || ef.TopReceivers[1].SenderCandidates != nil {
			t.Fatalf("ef: %+v", ef)
		}
	})
	t.Run("blacklisted sender is never named", func(t *testing.T) {
		c1 := req1548Sender(t, a, "c1")
		if c1.Name != nil || c1.TopReceivers[0].Sender != nil || c1.TopReceivers[0].SenderCandidates != nil {
			t.Fatalf("c1: %+v", c1)
		}
	})
	t.Run("totals from all pairs, not the top ten", func(t *testing.T) {
		s20 := req1548Sender(t, a, "20")
		// 13 is held by a blacklisted repeater only: listed, with nobody behind it.
		if s20.Requests != 51 || s20.Receivers != 2 || len(s20.TopReceivers) != 2 || s20.TopReceivers[0].Prefix != "13" || s20.TopReceivers[1].Prefix != "14" || s20.TopReceivers[1].Requests != 1 {
			t.Fatalf("20: %+v", s20)
		}
		if r13 := s20.TopReceivers[0]; r13.Requests != 50 || r13.NodeCount != 0 || len(r13.Nodes) != 0 || r13.Ambiguous {
			t.Fatalf("20 > 13: %+v", r13)
		}
	})
	t.Run("receivers", func(t *testing.T) {
		r11 := req1548Receiver(t, a, "11")
		if r11.Requests != 220 || r11.Senders != 2 || r11.TopSender == nil || r11.TopSender.Prefix != "ef" || r11.TopSender.Sender == nil || r11.TopSender.Sender.Name != "one sided" || r11.Ambiguous {
			t.Fatalf("11: %+v", r11)
		}
		r12 := req1548Receiver(t, a, "12")
		if r12.Requests != 280 || r12.Senders != 3 || r12.TopSender.Prefix != "c1" || r12.TopSender.Sender != nil {
			t.Fatalf("12: %+v", r12)
		}
		// 13 is held by a blacklisted repeater only: its row stays, and
		// lists nobody.
		r13 := req1548Receiver(t, a, "13")
		if r13.Requests != 50 || r13.Senders != 1 || r13.NodeCount != 0 || len(r13.Nodes) != 0 || r13.Ambiguous {
			t.Fatalf("13: %+v", r13)
		}
		r14 := req1548Receiver(t, a, "14")
		if r14.Senders != 12 || r14.TopSender.Prefix != "2b" || !r14.Ambiguous || strings.Join(req1548Keys(r14.Nodes), ",") != "share a,share b" || r14.NodeCount != 2 {
			t.Fatalf("14: %+v", r14)
		}
		if rows, _ := req1548Rows(a); strings.Join(rows, " ") != "12=280 11=220 14=78 13=50" {
			t.Fatalf("receiver order: %+v", a.Receivers.Rows)
		}
	})
}

// Blacklists and renames take effect on the next request, although the
// counter snapshot is cached. A blacklisted key is withheld; a node
// renamed under hiddenNamePrefixes stays in this table, marked, and only
// here: its node page and the node pages that list it still hide it.
func TestRequestAnalyticsLiveVisibility1548(t *testing.T) {
	s, cfg, _, get := req1548Scenario(t)
	if a := req1548GET(t, get); req1548Sender(t, a, "ef").Name == nil {
		t.Fatal("ef should be named first")
	}
	cfg.SetNodeBlacklist([]string{req1548Hidden, req1548Secret, req1548OneSided})
	if _, err := s.db.conn.Exec("UPDATE nodes SET name='private x' WHERE public_key=?", eh1282Exit); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.conn.Exec("UPDATE nodes SET name='private y' WHERE public_key=?", req1548ShareB); err != nil {
		t.Fatal(err)
	}
	a := req1548GET(t, get)
	ef := req1548Sender(t, a, "ef")
	if ef.Name != nil || ef.TopReceivers[0].Sender != nil || req1548Receiver(t, a, "11").TopSender.Sender != nil {
		t.Fatalf("blacklisted sender still named: %+v", ef)
	}
	// The snapshot still holds the old names; the mark follows the rename.
	if ab := req1548Sender(t, a, "ab"); ab.TopReceivers[0].Sender == nil || ab.TopReceivers[0].Sender.Pubkey != eh1282Exit || !ab.TopReceivers[0].Sender.NameHidden {
		t.Fatalf("renamed sender not shown as hidden: %+v", ab.TopReceivers[0])
	}
	r14 := req1548Receiver(t, a, "14")
	if strings.Join(req1548Keys(r14.Nodes), ",") != "share a,share b" || r14.NodeCount != 2 || !r14.Ambiguous || r14.Nodes[0].NameHidden || !r14.Nodes[1].NameHidden {
		t.Fatalf("renamed receiver: %+v", r14)
	}
	body := get("/api/analytics/requests").Body.String()
	for _, leak := range []string{req1548OneSided, req1548Secret, req1548Hidden} {
		if strings.Contains(body, leak) {
			t.Fatalf("%s leaked: %s", leak, body)
		}
	}
	// The node pages still hide both renamed nodes.
	if w := get("/api/nodes/" + req1548ShareB + "/requests"); w.Code != 404 {
		t.Fatalf("node page of a hidden room: %d", w.Code)
	}
	for _, pk := range []string{requestTarget, req1548ShareA} {
		if body := get("/api/nodes/" + pk + "/requests").Body.String(); strings.Contains(body, eh1282Exit) || strings.Contains(body, req1548ShareB) || strings.Contains(body, "nameHidden") {
			t.Fatalf("node page %s shows a hidden node: %s", pk[:2], body)
		}
	}
}

// Half of the day proven: no names anywhere, and the answer says so.
func TestRequestAnalyticsHalfCovered1548(t *testing.T) {
	s, _, _, get := req1548Scenario(t)
	requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-11*time.Hour))
	s.store.exitHint.requests.Store(nil)
	a := req1548GET(t, get)
	if a.CoverageHours != 12 {
		t.Fatalf("coverage %d", a.CoverageHours)
	}
	for _, r := range a.Senders.Rows {
		if r.Name != nil {
			t.Fatalf("named on half a day: %+v", r)
		}
		for _, p := range r.TopReceivers {
			if p.Sender != nil || p.SenderCandidates != nil {
				t.Fatalf("pair named on half a day: %+v", p)
			}
		}
	}
	if req1548Sender(t, a, "ab").Requests != 200 {
		t.Fatal("counts must stay")
	}
}

// Two clients log in at the same receiver from one prefix: the pair has
// candidates, and the sender row gets no name of its own.
func TestRequestAnalyticsSharedPair1548(t *testing.T) {
	s, _, _, get := req1548Scenario(t)
	c := s.store.exitHint
	req1548Login(c, eh1282SameByte, "11", eh1282Now.Add(-20*time.Minute))
	c.requests.Store(nil)
	a := req1548GET(t, get)
	ab := req1548Sender(t, a, "ab")
	p := ab.TopReceivers[0]
	if ab.Name != nil || p.Sender != nil || len(p.SenderCandidates) != 2 {
		t.Fatalf("shared pair: %+v %+v", ab, p)
	}
}

// One name over several receivers: the row says for how many and how much.
func TestRequestAnalyticsNameOverReceivers1548(t *testing.T) {
	s, _, _, get := req1548Scenario(t)
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	req1548Login(c, req1548OneSided, "12", at.Add(-time.Minute))
	req1548Send(c, "ef", "12", 80, at)
	c.requests.Store(nil)
	ef := req1548Sender(t, req1548GET(t, get), "ef")
	if ef.Name == nil || ef.Name.Receivers != 2 || ef.Name.Requests != 230 || ef.Requests != 230 {
		t.Fatalf("ef: %+v %+v", ef, ef.Name)
	}
}

func TestRequestAnalyticsCaps1548(t *testing.T) {
	s, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 1, 0}})
	c := s.store.exitHint
	for i := range 256 {
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", i), fmt.Sprintf("%02x", 255-i)), eh1282Now, eh1282Other))
	}
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	a := req1548GET(t, get)
	if a.Senders.Total != 256 || len(a.Senders.Rows) != 50 || a.Receivers.Total != 256 || len(a.Receivers.Rows) != 50 || a.Incomplete {
		t.Fatalf("caps: %d/%d %d/%d", a.Senders.Total, len(a.Senders.Rows), a.Receivers.Total, len(a.Receivers.Rows))
	}
	if a.CoverageHours != 0 {
		t.Fatalf("nothing proven: %d", a.CoverageHours)
	}
	// Saturate the hour's pairs: the destination totals go on, and the
	// answer says that the sender totals may be too low.
	for i := range exitHintMaxReqPairs {
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", i%256), fmt.Sprintf("%02x", i/256)), eh1282Now, eh1282Other))
	}
	c.requests.Store(nil)
	if a := req1548GET(t, get); !a.Incomplete {
		t.Fatal("pair overflow must mark the answer incomplete")
	}
}

func TestRequestAnalyticsDisabled1548(t *testing.T) {
	_, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{false, 1, 1, 0}})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/requests", nil))
	if w.Code != 404 {
		t.Fatalf("disabled: %d", w.Code)
	}
}

func req1548Rows(a RequestAnalytics) (receivers []string, pairs []string) {
	for _, r := range a.Receivers.Rows {
		receivers = append(receivers, fmt.Sprintf("%s=%d", r.Prefix, r.Requests))
	}
	for _, r := range a.Senders.Rows {
		for _, p := range r.TopReceivers {
			pairs = append(pairs, r.Prefix+">"+p.Prefix)
		}
	}
	return receivers, pairs
}

// Owner decision on #1548 (replaces F1 of the first review): a receiver
// row keeps its count and rank whoever holds the prefix. A blacklisted key
// is never named or listed, but it still makes a prefix shared.
func TestRequestAnalyticsBlacklistedReceiver1548(t *testing.T) {
	s, cfg, _, get := req1548Scenario(t)
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	req1548Send(c, "ef", "13", 120, at)
	// 15: a blacklisted key without a node row. 11: a blacklisted key next
	// to the visible target.
	shadow := "11" + strings.Repeat("09", 31)
	cfg.SetNodeBlacklist([]string{req1548Hidden, req1548Secret, "15" + strings.Repeat("08", 31), shadow})
	req1548Send(c, "ef", "15", 40, at)
	c.requests.Store(nil)
	if w := get("/api/nodes/" + req1548Hidden + "/requests"); w.Code != 404 {
		t.Fatalf("node page for the blacklisted repeater: %d", w.Code)
	}
	a := req1548GET(t, get)
	receivers, pairs := req1548Rows(a)
	if got := strings.Join(receivers, " "); got != "12=280 11=220 13=170 14=78 15=40" || a.Receivers.Total != 5 {
		t.Fatalf("receivers: %s (total %d)", got, a.Receivers.Total)
	}
	if got := strings.Join(pairs, " "); !strings.Contains(got, "ef>13") || !strings.Contains(got, "ef>15") {
		t.Fatalf("blacklisted receivers left out of a sender's receivers: %s", got)
	}
	for _, p := range []string{"13", "15"} {
		if r := req1548Receiver(t, a, p); r.NodeCount != 0 || len(r.Nodes) != 0 || r.Ambiguous {
			t.Fatalf("%s: %+v", p, r)
		}
	}
	if r11 := req1548Receiver(t, a, "11"); !r11.Ambiguous || strings.Join(req1548Keys(r11.Nodes), ",") != "target" || r11.NodeCount != 1 {
		t.Fatalf("11 with a blacklisted second key: %+v", r11)
	}
	if body := get("/api/analytics/requests").Body.String(); strings.Contains(body, req1548Hidden) || strings.Contains(body, shadow) || strings.Contains(body, `"hidden"`) {
		t.Fatalf("blacklisted key or name listed: %s", body)
	}
}

// A key on observerBlacklist only is withheld like one on nodeBlacklist: never
// named or listed, but its row, its count and the doubt it casts on a shared
// prefix stay. Without the list the same nodes are named.
func TestRequestAnalyticsObserverBlacklisted1548(t *testing.T) {
	key := func(b, fill string) string { return b + strings.Repeat(fill, 31) }
	sender, receiver, shadow := key("d5", "4a"), key("16", "4b"), key("11", "4c")
	for _, listed := range []bool{false, true} {
		t.Run(fmt.Sprintf("listed=%v", listed), func(t *testing.T) {
			s, cfg, _, get := req1548Scenario(t)
			if listed {
				// Upper case, as an operator may paste it.
				cfg.ObserverBlacklist = []string{strings.ToUpper(sender), strings.ToUpper(receiver), shadow}
			}
			requestNode(t, s.db, sender, "obs black s", "companion")
			requestNode(t, s.db, receiver, "obs black r", "repeater")
			requestNode(t, s.db, shadow, "obs black x", "repeater")
			c := s.store.exitHint
			at := eh1282Now.Add(-10 * time.Minute)
			req1548Login(c, sender, "12", at.Add(-time.Minute))
			req1548Send(c, "d5", "12", 140, at)
			req1548Send(c, "ef", "16", 60, at)
			c.requests.Store(nil)

			a := req1548GET(t, get)
			d5, r16, r11 := req1548Sender(t, a, "d5"), req1548Receiver(t, a, "16"), req1548Receiver(t, a, "11")
			if d5.Requests != 140 || r16.Requests != 60 || !r11.Ambiguous {
				t.Fatalf("row, count or doubt lost: d5 %+v, 16 %+v, 11 %+v", d5, r16, r11)
			}
			if !listed {
				if d5.Name == nil || d5.Name.Pubkey != sender || r16.NodeCount != 1 || r16.Nodes[0].Pubkey != receiver || r11.NodeCount != 2 {
					t.Fatalf("control: d5 %+v, 16 %+v, 11 %+v", d5, r16, r11)
				}
				return
			}
			if d5.Name != nil || d5.TopReceivers[0].Sender != nil || d5.TopReceivers[0].SenderCandidates != nil {
				t.Fatalf("d5 named: %+v", d5)
			}
			if r16.NodeCount != 0 || len(r16.Nodes) != 0 || r11.NodeCount != 1 {
				t.Fatalf("listed: 16 %+v, 11 %+v", r16, r11)
			}
			body := strings.ToLower(get("/api/analytics/requests").Body.String())
			for _, leak := range []string{sender, receiver, shadow, "obs black"} {
				if strings.Contains(body, leak) {
					t.Fatalf("%s leaked: %s", leak, body)
				}
			}
		})
	}
}

// The #1548 exception: a node hidden by hiddenNamePrefixes is named and
// listed in this table by the same certainty rule as any other node, and
// marked. A node that is also blacklisted is not. The node page still
// hides all of them.
func TestRequestAnalyticsNameHidden1548(t *testing.T) {
	s, cfg, _, get := req1548Scenario(t)
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	key := func(b, fill string) string { return b + strings.Repeat(fill, 31) }
	var (
		sender   = key("d1", "31") // hidden by its node name
		pairA    = key("d2", "32") // two hidden logins on one pair
		pairB    = key("d2", "33")
		both     = key("d3", "34") // hidden by name and blacklisted
		byObs    = key("d4", "35") // hidden by its observer name only
		receiver = key("17", "36")
		shareA   = key("18", "37")
		shareB   = key("18", "38")
		bothRx   = key("19", "39")
	)
	for _, n := range [][3]string{
		{sender, "private s", "companion"}, {pairA, "private p1", "companion"}, {pairB, "private p2", "companion"},
		{both, "private z", "companion"}, {byObs, "plain o", "companion"},
		{receiver, "private r", "repeater"}, {shareA, "private q1", "repeater"}, {shareB, "private q2", "repeater"},
		{bothRx, "private w", "repeater"},
	} {
		requestNode(t, s.db, n[0], n[1], n[2])
	}
	mustExec(t, s.db, `INSERT INTO observers (id, name, iata) VALUES (?, 'private obs', 'XXX')`, byObs)
	cfg.SetNodeBlacklist([]string{req1548Hidden, req1548Secret, both, bothRx})
	for _, l := range [][2]string{{sender, "11"}, {pairA, "12"}, {pairB, "12"}, {both, "11"}, {byObs, "11"}} {
		req1548Login(c, l[0], l[1], at.Add(-time.Minute))
	}
	req1548Send(c, "d1", "11", 150, at)
	req1548Send(c, "d2", "12", 120, at)
	req1548Send(c, "d3", "11", 130, at)
	req1548Send(c, "d4", "11", 110, at)
	for _, dest := range []string{"17", "18", "19"} {
		req1548Send(c, "ef", dest, 10, at)
	}
	c.requests.Store(nil)
	a := req1548GET(t, get)

	t.Run("hidden sender is named", func(t *testing.T) {
		d1 := req1548Sender(t, a, "d1")
		if d1.Name == nil || d1.Name.Pubkey != sender || d1.Name.Name != "private s" || !d1.Name.NameHidden || d1.Name.Requests != 150 {
			t.Fatalf("d1 name: %+v", d1.Name)
		}
		if p := d1.TopReceivers[0].Sender; p == nil || p.Pubkey != sender || !p.NameHidden {
			t.Fatalf("d1 > 11: %+v", d1.TopReceivers[0])
		}
		if top := req1548Receiver(t, a, "11").TopSender; top.Prefix != "d1" || top.Sender == nil || top.Sender.Pubkey != sender || !top.Sender.NameHidden {
			t.Fatalf("11 top sender: %+v", top)
		}
		d4 := req1548Sender(t, a, "d4")
		if d4.Name == nil || d4.Name.Pubkey != byObs || d4.Name.Name != "plain o" || !d4.Name.NameHidden {
			t.Fatalf("observer-name hidden sender: %+v", d4.Name)
		}
	})
	t.Run("hidden receiver is listed", func(t *testing.T) {
		r17 := req1548Receiver(t, a, "17")
		if r17.NodeCount != 1 || len(r17.Nodes) != 1 || r17.Nodes[0].Pubkey != receiver || !r17.Nodes[0].NameHidden || r17.Ambiguous {
			t.Fatalf("17: %+v", r17)
		}
	})
	t.Run("two hidden on one prefix give no name", func(t *testing.T) {
		d2 := req1548Sender(t, a, "d2")
		cands := d2.TopReceivers[0].SenderCandidates
		if d2.Name != nil || d2.TopReceivers[0].Sender != nil || len(cands) != 2 || !cands[0].NameHidden || !cands[1].NameHidden {
			t.Fatalf("d2: %+v", d2)
		}
		r18 := req1548Receiver(t, a, "18")
		if !r18.Ambiguous || r18.NodeCount != 2 || !r18.Nodes[0].NameHidden || !r18.Nodes[1].NameHidden {
			t.Fatalf("18: %+v", r18)
		}
	})
	t.Run("hidden and blacklisted is withheld", func(t *testing.T) {
		d3 := req1548Sender(t, a, "d3")
		if d3.Requests != 130 || d3.Name != nil || d3.TopReceivers[0].Sender != nil || d3.TopReceivers[0].SenderCandidates != nil {
			t.Fatalf("d3: %+v", d3)
		}
		if r19 := req1548Receiver(t, a, "19"); r19.Requests != 10 || r19.NodeCount != 0 || len(r19.Nodes) != 0 {
			t.Fatalf("19: %+v", r19)
		}
		body := get("/api/analytics/requests").Body.String()
		for _, leak := range []string{both, bothRx, "private z", "private w"} {
			if strings.Contains(body, leak) {
				t.Fatalf("%s leaked: %s", leak, body)
			}
		}
	})
	t.Run("node page still withholds them", func(t *testing.T) {
		for _, pk := range []string{receiver, shareA, bothRx} {
			if w := get("/api/nodes/" + pk + "/requests"); w.Code != 404 {
				t.Fatalf("node page of hidden %s: %d", pk[:2], w.Code)
			}
		}
		body := get("/api/nodes/" + requestTarget + "/requests").Body.String()
		for _, leak := range []string{sender, byObs, both, "private", "nameHidden"} {
			if strings.Contains(body, leak) {
				t.Fatalf("node page names %s: %s", leak, body)
			}
		}
		if body := get("/api/nodes/" + req1548Second + "/requests").Body.String(); strings.Contains(body, pairA) || strings.Contains(body, pairB) {
			t.Fatalf("node page lists hidden candidates: %s", body)
		}
	})
}

// F1: a prefix known only from inactive or observer rows, and one no known
// node has, keep their rows. They list nobody and are not ambiguous.
func TestRequestAnalyticsInactiveReceiver1548(t *testing.T) {
	s, _, _, get := req1548Scenario(t)
	mustExec(t, s.db, `CREATE TABLE IF NOT EXISTS inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT)`)
	mustExec(t, s.db, `INSERT INTO inactive_nodes (public_key, name) VALUES (?, 'gone')`, "16"+strings.Repeat("09", 31))
	mustExec(t, s.db, `INSERT INTO inactive_nodes (public_key, name) VALUES (?, 'gone too')`, "12"+strings.Repeat("0a", 31))
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	req1548Send(c, "20", "16", 5, at)
	req1548Send(c, "20", "17", 4, at)
	c.requests.Store(nil)
	a := req1548GET(t, get)
	for _, want := range []struct {
		prefix   string
		requests uint32
	}{{"16", 5}, {"17", 4}} {
		r := req1548Receiver(t, a, want.prefix)
		if r.Requests != want.requests || r.NodeCount != 0 || len(r.Nodes) != 0 || r.Ambiguous {
			t.Fatalf("%s: %+v", want.prefix, r)
		}
	}
	// Beside a visible node an inactive key still shares the prefix, as on
	// the node page.
	if r12 := req1548Receiver(t, a, "12"); !r12.Ambiguous || r12.NodeCount != 1 {
		t.Fatalf("12: %+v", r12)
	}
	if !strings.Contains(get("/api/nodes/"+req1548Second+"/requests").Body.String(), `"ambiguous":true`) {
		t.Fatal("node page should call 12 ambiguous too")
	}
	if strings.Contains(get("/api/analytics/requests").Body.String(), "gone") {
		t.Fatal("inactive name leaked")
	}
}

// N4: a sender prefix that more than one known key has says so.
func TestRequestAnalyticsSharedSender1548(t *testing.T) {
	_, _, _, get := req1548Scenario(t)
	a := req1548GET(t, get)
	if !req1548Sender(t, a, "ab").Ambiguous {
		t.Fatal("ab is held by two clients")
	}
	if req1548Sender(t, a, "ef").Ambiguous || req1548Sender(t, a, "20").Ambiguous {
		t.Fatal("ef has one known key, 20 none")
	}
}

// N1 (M8): a receiver that dropped counts in the window withholds its
// pairs' names on this page too, as on its node page.
func TestRequestAnalyticsIncompleteReceiver1548(t *testing.T) {
	s, _, _, get := req1548Scenario(t)
	c := s.store.exitHint
	c.mu.Lock()
	c.requestDropped[0x11] = exitHintFloorHour(eh1282Now.Unix())
	c.mu.Unlock()
	c.requests.Store(nil)
	a := req1548GET(t, get)
	ef := req1548Sender(t, a, "ef")
	if !a.Incomplete || ef.Name != nil || ef.TopReceivers[0].Prefix != "11" || ef.TopReceivers[0].Sender != nil || ef.TopReceivers[0].SenderCandidates != nil {
		t.Fatalf("ef at an incomplete 11: %+v", ef)
	}
	if r11 := req1548Receiver(t, a, "11"); r11.TopSender.Sender != nil {
		t.Fatalf("11 top sender named: %+v", r11.TopSender)
	}
	if strings.Contains(get("/api/nodes/"+requestTarget+"/requests").Body.String(), "pubkey") {
		t.Fatal("node page should withhold the names too")
	}
}

// N1 (M4, M5, M6): pairs outside a receiver's top ten. Eleven keys at one
// pair withhold its names; a pair at exactly the naming rate names.
func TestRequestAnalyticsPairKeys1548(t *testing.T) {
	s, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 1, 0}})
	requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-23*time.Hour))
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	for i := range requesterLimit {
		req1548Send(c, fmt.Sprintf("%02x", 0x30+i), "31", 5, at)
	}
	// 40 asks 31 twice, outside 31's top ten; eleven named clients on 40
	// log in there.
	for i := range requesterLimit + 1 {
		key := "40" + strings.Repeat(fmt.Sprintf("%02x", 0x50+i), 31)
		requestNode(t, s.db, key, fmt.Sprintf("forty %d", i), "companion")
		req1548Login(c, key, "31", at.Add(-time.Minute))
	}
	req1548Send(c, "40", "31", 2, at)
	// 41 asks five receivers five times and 3f once, at the naming rate
	// of one a day; its one client logs in at 3f.
	for i := range requestSenderReceivers {
		req1548Send(c, "41", fmt.Sprintf("%02x", 0x60+i), 5, at)
	}
	key41 := "41" + strings.Repeat("0b", 31)
	requestNode(t, s.db, key41, "forty-one", "companion")
	req1548Login(c, key41, "3f", at.Add(-time.Minute))
	req1548Send(c, "41", "3f", 1, at)
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	a := req1548GET(t, get)
	s40 := req1548Sender(t, a, "40")
	if len(s40.TopReceivers) != 1 || s40.TopReceivers[0].Sender != nil || s40.TopReceivers[0].SenderCandidates != nil || s40.Name != nil {
		t.Fatalf("eleven keys at 40 > 31 must withhold names: %+v", s40)
	}
	s41 := req1548Sender(t, a, "41")
	if s41.Name == nil || s41.Name.Pubkey != key41 || s41.Name.Receivers != 1 || s41.Name.Requests != 1 || len(s41.TopReceivers) != requestSenderReceivers {
		t.Fatalf("41 > 3f at the rate must name: %+v %+v", s41, s41.Name)
	}
}

// F2: with listRequestersFromPerDay 0 every pair is at the naming rate.
// Only pairs with a login are kept beyond a sender's busiest receivers,
// at most requestSenderKeyed of them; past that the row name is withheld.
func TestRequestAnalyticsKeptPairsCapped1548(t *testing.T) {
	s, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 0, 0}})
	requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-23*time.Hour))
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	key50, key51 := "50"+strings.Repeat("0c", 31), "51"+strings.Repeat("0d", 31)
	requestNode(t, s.db, key50, "fifty", "companion")
	requestNode(t, s.db, key51, "fifty-one", "companion")
	// 50: 200 receivers, a login at three of them beyond its busiest five.
	// 51: a login at requestSenderKeyed+requestSenderReceivers+1 receivers.
	for i := range 200 {
		dest := fmt.Sprintf("%02x", i)
		if i >= 100 && i < 103 {
			req1548Login(c, key50, dest, at.Add(-time.Minute))
		}
		req1548Send(c, "50", dest, 1, at)
	}
	for i := range requestSenderKeyed + requestSenderReceivers + 1 {
		dest := fmt.Sprintf("%02x", i)
		req1548Login(c, key51, dest, at.Add(-time.Minute))
		req1548Send(c, "51", dest, 1, at)
	}
	p, err := s.requestSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if v := p.senders[0x50]; len(v.keyed) != 3 || v.keyedFull {
		t.Fatalf("50 kept %d pairs (full %v)", len(v.keyed), v.keyedFull)
	}
	if v := p.senders[0x51]; len(v.keyed) != requestSenderKeyed || !v.keyedFull {
		t.Fatalf("51 kept %d pairs (full %v)", len(v.keyed), v.keyedFull)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/requests", nil))
	var a RequestAnalytics
	if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil {
		t.Fatal(err)
	}
	if s50 := req1548Sender(t, a, "50"); s50.Name == nil || s50.Name.Receivers != 3 {
		t.Fatalf("50: %+v", s50.Name)
	}
	// 51's pairs past the cap are unknown: its row gets no name, but each
	// listed pair still does.
	s51 := req1548Sender(t, a, "51")
	if s51.Name != nil || s51.TopReceivers[0].Sender == nil {
		t.Fatalf("51: %+v", s51)
	}
}
