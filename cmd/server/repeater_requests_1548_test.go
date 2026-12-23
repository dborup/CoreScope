package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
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
	cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 100}, HiddenNamePrefixes: []string{"private"}}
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

// The node page's answer is fixed byte for byte across the #1548 refactor
// of its naming rule. Captured on master a9c9c3b46.
func TestNodeRequestsUnchanged1548(t *testing.T) {
	_, _, _, get := req1548Scenario(t)
	for _, pk := range []string{requestTarget, req1548Second, req1548ShareA} {
		w := get("/api/nodes/" + pk + "/requests")
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", pk, w.Code, w.Body.String())
		}
		if got := strings.TrimSpace(w.Body.String()); got != req1548Golden[pk] {
			t.Errorf("%s changed:\n got %s\nwant %s", pk, got, req1548Golden[pk])
		}
	}
}

var req1548Golden = map[string]string{
	requestTarget: `{"prefix":"11","windowDays":1,"coverageHours":24,"requests":220,"logins":2,"responses":0,"loginsPerDay":2,"responsesPerDay":0,"flood":220,"direct":0,"relays":220,"requestsPerDay":220,"floodShare":1,"airtimeMsPerDay":88760.32,"percentile":33.333333333333336,"ambiguous":false,"sharedPrefix":[],"distinctRequesters":2,"requesters":[{"prefix":"ef","requests":120,"requestsPerDay":120,"floodShare":1,"airtimeMsPerDay":48414.72,"pubkey":"ef05050505050505050505050505050505050505050505050505050505050505","name":"one sided","knownExit":false,"matchedBy":"login-prefix"},{"prefix":"ab","requests":100,"requestsPerDay":100,"floodShare":1,"airtimeMsPerDay":40345.6,"pubkey":"ab01010101010101010101010101010101010101010101010101010101010101","name":"client","knownExit":false,"matchedBy":"login-prefix"}],"incomplete":false}`,
	req1548Second: `{"prefix":"12","windowDays":1,"coverageHours":24,"requests":280,"logins":2,"responses":0,"loginsPerDay":2,"responsesPerDay":0,"flood":280,"direct":0,"relays":280,"requestsPerDay":280,"floodShare":1,"airtimeMsPerDay":112967.68,"percentile":66.66666666666667,"ambiguous":false,"sharedPrefix":[],"distinctRequesters":3,"requesters":[{"prefix":"c1","requests":150},{"prefix":"ab","requests":100,"requestsPerDay":100,"floodShare":1,"airtimeMsPerDay":40345.6,"pubkey":"ab03030303030303030303030303030303030303030303030303030303030303","name":"other client","knownExit":false,"matchedBy":"login-prefix"},{"prefix":"ef","requests":30}],"incomplete":false}`,
	req1548ShareA: `{"prefix":"14","windowDays":1,"coverageHours":24,"requests":78,"logins":0,"responses":0,"loginsPerDay":0,"responsesPerDay":0,"flood":78,"direct":0,"relays":78,"requestsPerDay":78,"floodShare":1,"airtimeMsPerDay":31469.568,"percentile":0,"ambiguous":true,"sharedPrefix":[{"pubkey":"1424242424242424242424242424242424242424242424242424242424242424","name":"share b","role":"room"}],"distinctRequesters":12,"requesters":[{"prefix":"2b","requests":12},{"prefix":"2a","requests":11},{"prefix":"29","requests":10},{"prefix":"28","requests":9},{"prefix":"27","requests":8},{"prefix":"26","requests":7},{"prefix":"25","requests":6},{"prefix":"24","requests":5},{"prefix":"23","requests":4},{"prefix":"22","requests":3}],"incomplete":false}`,
}

// Every one of the 256 × 256 (sender, receiver) pairs in the window, 32
// hours of 2048 pairs, with 512 logins in each hour. Cold builds of the
// shared request snapshot through the node page, which exists before and
// after #1548, plus the heap it keeps for its 30 s.
func req1548Full(b *testing.B) (*Server, http.Handler) {
	s, h := requestServer(b, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 7, 100}})
	requestProof1335(s.store, eh1282Now.Add(-8*24*time.Hour))
	for i := range 2000 {
		requestNode(b, s.db, eh1282SynthID(i), "node", "repeater")
	}
	c := s.store.exitHint
	for pair := range 256 * 256 {
		at := eh1282Now.Add(-time.Duration(pair/exitHintMaxReqPairs) * time.Hour)
		if pair%exitHintMaxReqPairs < exitHintMaxAnonSenders {
			req1548Login(c, eh1282SynthID(pair), fmt.Sprintf("%02x", pair>>8), at)
		}
		tx := eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", pair&0xff), fmt.Sprintf("%02x", pair>>8)), at, eh1282Other)
		tx.RawHex = "1122"
		eh1282Feed(c, tx)
	}
	return s, h
}

func BenchmarkRequestSnapshot1548(b *testing.B) {
	s, h := req1548Full(b)
	c := s.store.exitHint
	requestGET(b, h, requestTarget, 200)
	var before, after runtime.MemStats
	c.requests.Store(nil)
	runtime.GC()
	runtime.ReadMemStats(&before)
	requestGET(b, h, requestTarget, 200)
	runtime.GC()
	runtime.ReadMemStats(&after)
	retained := float64(int64(after.HeapAlloc) - int64(before.HeapAlloc))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c.requests.Store(nil)
		requestGET(b, h, requestTarget, 200)
	}
	b.ReportMetric(retained, "snapshot-B")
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
		if s20.Requests != 51 || s20.Receivers != 2 || len(s20.TopReceivers) != 2 || s20.TopReceivers[0].Prefix != "13" || s20.TopReceivers[1].Requests != 1 {
			t.Fatalf("20: %+v", s20)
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
		// A blacklisted receiver is never listed; its prefix row stays.
		r13 := req1548Receiver(t, a, "13")
		if r13.Requests != 50 || len(r13.Nodes) != 0 || r13.NodeCount != 0 {
			t.Fatalf("13: %+v", r13)
		}
		r14 := req1548Receiver(t, a, "14")
		if r14.Senders != 12 || r14.TopSender.Prefix != "2b" || !r14.Ambiguous || strings.Join(req1548Keys(r14.Nodes), ",") != "share a,share b" || r14.NodeCount != 2 {
			t.Fatalf("14: %+v", r14)
		}
		if a.Receivers.Rows[0].Prefix != "12" || a.Receivers.Rows[3].Prefix != "13" {
			t.Fatalf("receiver order: %+v", a.Receivers.Rows)
		}
	})
}

// Hidden, blacklisted and renamed keys take effect on the next request,
// although the counter snapshot is cached.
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
	if r14 := req1548Receiver(t, a, "14"); strings.Join(req1548Keys(r14.Nodes), ",") != "share a" || !r14.Ambiguous {
		t.Fatalf("hidden-name receiver still listed: %+v", r14)
	}
	body := get("/api/analytics/requests").Body.String()
	for _, leak := range []string{req1548OneSided, req1548Secret, req1548Hidden, "private"} {
		if strings.Contains(body, leak) {
			t.Fatalf("%s leaked: %s", leak, body)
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
	s, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 1}})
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
	_, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{false, 1, 1}})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/requests", nil))
	if w.Code != 404 {
		t.Fatalf("disabled: %d", w.Code)
	}
}

// The per-request part of GET /api/analytics/requests on a warm snapshot:
// visibility, names and the two capped tables.
func BenchmarkRequestAnalyticsWarm1548(b *testing.B) {
	_, h := req1548Full(b)
	get := func() {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/requests", nil))
		if w.Code != 200 {
			b.Fatal(w.Code)
		}
	}
	get()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		get()
	}
}
