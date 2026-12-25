package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// Set the startup verifier's result for synthetic counter feeds. They do
// not pass through the DB loader; production obtains this edge from #509.
func requestProof1335(s *PacketStore, from time.Time) {
	s.mu.Lock()
	s.loaded = true
	s.retainedHistoryFrom = from
	s.mu.Unlock()
	s.backgroundLoadDone.Store(true)
}

func requestReviewWire1335(t *testing.T, h http.Handler) (int, []json.RawMessage) {
	t.Helper()
	var got struct {
		CoverageHours *int
		Requesters    []json.RawMessage
	}
	body := requestGET(t, h, requestTarget, 200)
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	if got.CoverageHours == nil {
		t.Errorf("coverageHours missing: %s", body)
		return -1, got.Requesters
	}
	return *got.CoverageHours, got.Requesters
}

func TestRepeaterRequestsLoginTiming1335(t *testing.T) {
	now := eh1282Now
	start := now.Truncate(time.Hour).Add(-23 * time.Hour)
	login := now.Add(-time.Minute)
	for _, tc := range []struct {
		name                         string
		proof                        time.Time
		req                          time.Time
		second                       time.Time
		wantName, wantSecond, shared bool
		coverage                     int
	}{
		{"before login same second", start, login.Add(-time.Nanosecond), time.Time{}, false, false, false, 24},
		{"after login same second", start, login.Add(time.Nanosecond), time.Time{}, true, false, false, 24},
		{"equal timestamp", start, login, time.Time{}, true, false, false, 24},
		{"both candidates fit", start, login.Add(time.Second), login.Add(-time.Second), true, true, true, 24},
		{"later candidate not identified", start, login.Add(time.Second), login.Add(2 * time.Second), true, false, true, 24},
		{"request predates both", start, login.Add(-2 * time.Second), login.Add(-time.Second), false, false, false, 24},
		{"partial oldest hour", start.Add(time.Minute), login.Add(time.Second), time.Time{}, false, false, false, 23},
		{"unverified", time.Time{}, login.Add(time.Second), time.Time{}, false, false, false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Run with the exit hint disabled: it cannot supply coverage or
			// change the result of the independent request stats feature.
			cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 0, 0}, ExitNodeHint: &ExitNodeHintConfig{}}
			s, h := requestServer(t, cfg)
			requestNode(t, s.db, eh1282Exit, "first", "companion")
			requestNode(t, s.db, eh1282SameByte, "second", "companion")
			requestProof1335(s.store, tc.proof)
			feed := func(pt int, d string, at time.Time) {
				tx := eh1282Tx(pt, d, at, eh1282Other)
				tx.FirstSeen = at.Format(time.RFC3339Nano)
				eh1282Feed(s.store.exitHint, tx)
			}
			// Deliberately receive a later login before the earlier request,
			// then the earliest login; ordering follows FirstSeen, not feeds.
			feed(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), login.Add(10*time.Second))
			feed(PayloadREQ, eh1282Req("ab", "11"), tc.req)
			if !tc.second.IsZero() {
				feed(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282SameByte, "11"), tc.second)
			}
			feed(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), login)
			coverage, rows := requestReviewWire1335(t, h)
			if coverage != tc.coverage {
				t.Errorf("coverageHours = %d, want %d", coverage, tc.coverage)
			}
			if len(rows) != 1 {
				t.Fatalf("rows = %s", rows)
			}
			row := string(rows[0])
			if !tc.wantName && row != `{"prefix":"ab","requests":1}` {
				t.Errorf("unproven name leaked: %s", row)
			}
			if tc.wantName && (!strings.Contains(row, eh1282Exit) || !strings.Contains(row, `"matchedBy":"login-prefix"`)) {
				t.Errorf("probable name missing: %s", row)
			}
			markers := 0
			if tc.wantName {
				markers++
			}
			if tc.wantSecond {
				markers++
			}
			if strings.Count(row, `"matchedBy":"login-prefix"`) != markers {
				t.Errorf("every returned identity needs its own probable-match marker: %s", row)
			}
			if strings.Contains(row, eh1282SameByte) != tc.wantSecond || strings.Contains(row, `"sharedPrefix":true`) != tc.shared {
				t.Errorf("collision shape: %s", row)
			}
		})
	}
}

func TestRepeaterRequestsTimingRollover1335(t *testing.T) {
	start := eh1282Now.Truncate(time.Hour).Add(-23 * time.Hour)
	s, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 0, 0}, ExitNodeHint: &ExitNodeHintConfig{}})
	requestProof1335(s.store, start)
	requestNode(t, s.db, eh1282Exit, "client", "companion")
	c := s.store.exitHint
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Other))
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now.Add(-time.Hour), eh1282Other))
	// An out-of-order earlier request in a different bucket makes the
	// association unproven until that bucket expires. Its later feed order
	// must not overwrite/minimize the wrong timestamp.
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), start, eh1282Other))
	_, rows := requestReviewWire1335(t, h)
	if len(rows) != 1 || string(rows[0]) != `{"prefix":"ab","requests":2}` {
		t.Fatalf("older request not accounted for: %s", rows)
	}
	c.now = func() time.Time { return eh1282Now.Add(time.Hour) }
	coverage, rows := requestReviewWire1335(t, h)
	if coverage != 24 || len(rows) != 1 || !strings.Contains(string(rows[0]), `"matchedBy":"login-prefix"`) || !strings.Contains(string(rows[0]), eh1282Exit) {
		t.Fatalf("old request should expire independently of later REQ/login: coverage=%d rows=%s", coverage, rows)
	}
}

func TestRepeaterRequestsPartialRestart1335(t *testing.T) {
	d := eh1282NewDB(t)
	requestNode(t, d.db, requestTarget, "target", "repeater")
	now := time.Now().UTC()
	login := now.Truncate(time.Hour).Add(-2 * time.Hour)
	req := login.Add(time.Hour)
	d.tx(t, 1, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), login)
	d.observe(t, 1, 101, login)
	d.tx(t, 2, PayloadREQ, eh1282Req("ab", "11"), req)
	d.observe(t, 2, 101, req)
	cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 0, 0}, ExitNodeHint: &ExitNodeHintConfig{}}
	s := NewServer(d.db, cfg, NewHub())
	s.store = NewPacketStore(d.db, &PacketStoreConfig{RetentionHours: 12})
	s.store.exitHint = newTrafficCounter(cfg)
	// This fresh ring really loads only the retained DB history.
	if err := s.store.RunStartupLoad(10); err != nil {
		t.Fatal(err)
	}
	h := mux.NewRouter()
	s.RegisterRoutes(h)
	coverage, rows := requestReviewWire1335(t, h)
	if coverage <= 0 || coverage >= 24 {
		t.Errorf("partial restart coverage = %d, want positive and below 24", coverage)
	}
	if len(rows) != 1 || string(rows[0]) != `{"prefix":"ab","requests":1}` {
		t.Errorf("incomplete start must be anonymous: %s", rows)
	}
	got := requestStatsGET(t, h)
	if got.Requests != 1 || got.Logins != 1 || got.RequestsPerDay != 1 {
		t.Errorf("partial coverage must not change the rate divisor: %+v", got)
	}
}

func TestRepeaterRequestsStartCoverageRealLoad1335(t *testing.T) {
	for _, complete := range []bool{false, true} {
		name := "partial oldest hour"
		if complete {
			name = "complete start"
		}
		t.Run(name, func(t *testing.T) {
			d := eh1282NewDB(t)
			requestNode(t, d.db, requestTarget, "target", "repeater")
			now := time.Now().UTC()
			start := now.Truncate(time.Hour).Add(-23 * time.Hour)
			first := start.Add(time.Minute)
			wantCoverage := 23
			if complete {
				first = start.Add(-time.Minute)
				wantCoverage = 24
			}
			// With the hint off an unrelated packet does not populate
			// the hint's observation map, yet the load verifier still
			// proves a quiet hour. A REQ in the first boundary hour
			// ensures the oldest counter bucket exists in both cases.
			d.tx(t, 1, PayloadADVERT, "{}", first)
			d.observe(t, 1, 101, first)
			login := start.Add(2 * time.Minute)
			req := start.Add(3 * time.Minute)
			d.tx(t, 2, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), login)
			d.observe(t, 2, 101, login)
			d.tx(t, 3, PayloadREQ, eh1282Req("ab", "11"), req)
			d.observe(t, 3, 101, req)
			cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 0, 0}, ExitNodeHint: &ExitNodeHintConfig{}}
			s := NewServer(d.db, cfg, NewHub())
			s.store = NewPacketStore(d.db, &PacketStoreConfig{RetentionHours: 48})
			s.store.exitHint = newTrafficCounter(cfg)
			s.store.exitHint.now = func() time.Time { return now }
			if err := s.store.RunStartupLoad(10); err != nil {
				t.Fatal(err)
			}
			h := mux.NewRouter()
			s.RegisterRoutes(h)
			coverage, rows := requestReviewWire1335(t, h)
			if coverage != wantCoverage || len(rows) != 1 {
				t.Fatalf("coverage=%d want %d; rows=%s", coverage, wantCoverage, rows)
			}
			row := string(rows[0])
			if complete {
				if !strings.Contains(row, eh1282Exit) || !strings.Contains(row, `"matchedBy":"login-prefix"`) {
					t.Errorf("proven start missing probable identity: %s", row)
				}
			} else if row != `{"prefix":"ab","requests":1}` {
				t.Errorf("oldest bucket presence did not prove hour coverage: %s", row)
			}
		})
	}
}

func TestRepeaterRequestsResponseSource1335(t *testing.T) {
	s, h := requestServer(t, &Config{})
	// Two transmissions from 11, one to 11. Counting destinations instead
	// would result in exactly one; repeated observations are not new REQs.
	for _, bytes := range [][2]string{{"11", "ab"}, {"11", "cd"}, {"ab", "11"}} {
		eh1282Feed(s.store.exitHint, eh1282Tx(PayloadRESPONSE, eh1282Req(bytes[0], bytes[1]), eh1282Now, eh1282Other, eh1282Exit))
	}
	got := requestStatsGET(t, h)
	if got.Responses != 2 || got.ResponsesPerDay != 2./7 || got.Requests != 0 {
		t.Fatalf("responses belong to srcHash: %+v", got)
	}
}
