package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// #1481: the ingestor writes first_seen with its own clock and the server
// buckets by its own. Around an hour boundary an ingestor that is a few
// seconds ahead stamps a packet in the next hour while the server is still
// in the current one.
const (
	skewWithin1481 = 2 * time.Second // the review's skew, within the tolerance
	skewBeyond1481 = 2 * time.Minute // beyond the tolerance
)

// boundary1481 is the hour boundary the scenario straddles.
var boundary1481 = eh1282Now.Truncate(time.Hour).Add(time.Hour)

// skewed1481 feeds one transmission at server time at, stamped by an
// ingestor whose clock is skew ahead of the server's.
func skewed1481(c *exitHintCounter, pt int, decoded string, at time.Time, skew time.Duration) *StoreTx {
	c.now = func() time.Time { return at }
	tx := eh1282Tx(pt, decoded, at.Add(skew), eh1282Other)
	tx.FirstSeen = at.Add(skew).Format(time.RFC3339Nano)
	eh1282Feed(c, tx)
	return tx
}

// scenario1481 is the review's sequence in server time: a REQ one second
// before the boundary, then a login, then a second REQ.
func scenario1481(c *exitHintCounter, skew time.Duration) {
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(-time.Second), skew)
	skewed1481(c, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), boundary1481.Add(2*time.Second), skew)
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(4*time.Second), skew)
}

// The two rows of the issue's table, plus skew beyond the tolerance. The
// first REQ precedes the login, so the row must stay unnamed.
func TestRepeaterRequestsClockSkew1481(t *testing.T) {
	for _, tc := range []struct {
		name       string
		skew       time.Duration
		requests   uint32
		incomplete bool
	}{
		{"equal clocks", 0, 2, false},
		{"ingestor 2 s ahead", skewWithin1481, 2, false},
		// The first REQ is dropped and counted. Its hour is not covered
		// for this destination, so no name is shown.
		{"beyond tolerance", skewBeyond1481, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, h := requestServer(t, requestConfig1458())
			requestNode(t, s.db, eh1282Exit, "client", "companion")
			requestProof1335(s.store, boundary1481.Add(-24*time.Hour))
			c := s.store.exitHint
			scenario1481(c, tc.skew)
			c.now = func() time.Time { return boundary1481.Add(10 * time.Second) }
			got := requestStatsGET(t, h)
			if got.Requests != tc.requests || got.Logins != 1 || got.Incomplete != tc.incomplete {
				t.Errorf("requests=%d logins=%d incomplete=%v, want %d, 1 and %v", got.Requests, got.Logins, got.Incomplete, tc.requests, tc.incomplete)
			}
			if got.CoverageHours != 24 {
				t.Fatalf("coverageHours = %d, want 24", got.CoverageHours)
			}
			if len(got.Requesters) != 1 || got.Requesters[0].RequesterIdentity != nil || len(got.Requesters[0].Candidates) != 0 {
				t.Errorf("a REQ before the login was lost: %+v", got.Requesters)
			}
			var dropped int64
			if tc.skew > skewWithin1481 {
				dropped = 1
			}
			if c.outOfWindow != dropped {
				t.Errorf("outOfWindow = %d, want %d: every dropped transmission is counted", c.outOfWindow, dropped)
			}
		})
	}
}

// A dropped transmission withholds names only while its hour is in the
// window. Afterwards the destination is complete again.
func TestRepeaterRequestsDroppedHourExpires1481(t *testing.T) {
	s, h := requestServer(t, requestConfig1458())
	requestProof1335(s.store, boundary1481.Add(-48*time.Hour))
	c := s.store.exitHint
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(-time.Second), skewBeyond1481)
	for _, tc := range []struct {
		at         time.Time
		incomplete bool
	}{
		{boundary1481.Add(-time.Second), true}, // not yet in the window
		{boundary1481.Add(23 * time.Hour), true},
		{boundary1481.Add(24 * time.Hour), false},
	} {
		c.now = func() time.Time { return tc.at }
		c.requests.Store(nil)
		if got := requestStatsGET(t, h); got.Incomplete != tc.incomplete {
			t.Errorf("at %s: incomplete=%v, want %v", tc.at.Format(time.TimeOnly), got.Incomplete, tc.incomplete)
		}
	}
}

// With the ingestor 2 s ahead the result matches equal clocks while the
// request's hour is the window's last (current) hour, while it is the
// first, and after it has left. A transmission counts in the server's hour
// it arrived in, and leaves the window with that hour.
func TestRepeaterRequestsSkewWindowEdges1481(t *testing.T) {
	type result struct {
		requests uint32
		named    bool
	}
	read := func(skew time.Duration, at time.Time) result {
		s, h := requestServer(t, requestConfig1458())
		requestNode(t, s.db, eh1282Exit, "client", "companion")
		requestProof1335(s.store, boundary1481.Add(-48*time.Hour))
		c := s.store.exitHint
		scenario1481(c, skew)
		c.now = func() time.Time { return at }
		got := requestStatsGET(t, h)
		named := len(got.Requesters) == 1 && got.Requesters[0].RequesterIdentity != nil
		return result{got.Requests, named}
	}
	for _, tc := range []struct {
		name string
		at   time.Time
		want result
	}{
		{"last hour, before the boundary", boundary1481.Add(-time.Second), result{1, false}},
		{"last hour, after the boundary", boundary1481.Add(10 * time.Second), result{2, false}},
		{"first hour", boundary1481.Add(22*time.Hour + 59*time.Minute), result{2, false}},
		// The first REQ left with the hour before the boundary. As with
		// equal clocks, the window's first REQ now follows the login.
		{"after the first hour", boundary1481.Add(23 * time.Hour), result{1, true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			equal, skewed := read(0, tc.at), read(skewWithin1481, tc.at)
			if equal != tc.want {
				t.Fatalf("equal clocks: %+v, want %+v", equal, tc.want)
			}
			if skewed != equal {
				t.Errorf("ingestor 2 s ahead: %+v, equal clocks: %+v", skewed, equal)
			}
		})
	}
}

// Observations that arrive late but carry a correct stamp count in their
// stamped hour, which is still in the window.
func TestRepeaterRequestsLateArrival1481(t *testing.T) {
	s, h := requestServer(t, requestConfig1458())
	requestProof1335(s.store, boundary1481.Add(-24*time.Hour))
	c := s.store.exitHint
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(30*time.Second), -40*time.Second)
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(time.Hour), -59*time.Minute)
	if got := requestStatsGET(t, h); got.Requests != 2 || got.Incomplete || c.outOfWindow != 0 {
		t.Errorf("requests=%d incomplete=%v outOfWindow=%d, want 2, false, 0", got.Requests, got.Incomplete, c.outOfWindow)
	}
}

// A transmission counted before its stamp's hour keeps every later
// observation in the same hour, also after the server passes the boundary.
// Otherwise a late flood observation would decrement direct in another
// bucket, which wraps to 2^32-1 once the first bucket leaves the window.
func TestRepeaterRequestsSkewLateObservation1481(t *testing.T) {
	s, h := requestServer(t, requestConfig1458())
	requestProof1335(s.store, boundary1481.Add(-48*time.Hour))
	c := s.store.exitHint
	stamp := boundary1481.Add(time.Second)
	tx := eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), stamp, eh1282Exit, eh1282Other, eh1282Repeater)
	tx.FirstSeen = stamp.Format(time.RFC3339Nano)
	tx.RawHex = "0011"
	tx.Observations[0].wireRoute = RouteDirect + 1
	tx.Observations[1].wireRoute = RouteFlood + 1
	tx.Observations[2].wireRoute = RouteDirect + 1
	c.now = func() time.Time { return boundary1481.Add(-time.Second) }
	c.observe(tx, 0)
	c.now = func() time.Time { return boundary1481.Add(5 * time.Second) }
	c.observe(tx, 1)
	c.observe(tx, 2)
	for _, tc := range []struct {
		at             time.Time
		requests, rows uint32
	}{
		{boundary1481.Add(10 * time.Second), 1, 1},
		{boundary1481.Add(23 * time.Hour), 0, 0}, // its hour left the window
	} {
		c.now = func() time.Time { return tc.at }
		got := requestStatsGET(t, h)
		if got.Requests != tc.requests || got.Flood != tc.requests || got.Direct != 0 || uint32(len(got.Requesters)) != tc.rows {
			t.Errorf("at %s: %+v", tc.at.Format(time.TimeOnly), got)
		}
	}
}

// The exit hint shares the counter but keeps its own rule: it refuses a
// session REQ stamped after the server's hour and counts that once.
func TestRepeaterRequestsSkewHintUnchanged1481(t *testing.T) {
	cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 0, 0}}
	s, h := requestServer(t, cfg)
	requestProof1335(s.store, boundary1481.Add(-24*time.Hour))
	c := s.store.exitHint
	c.now = func() time.Time { return boundary1481.Add(-time.Minute) }
	eh1282Feed(c, eh1282Tx(4, `{"type":"ADVERT"}`, boundary1481.Add(-time.Minute), eh1282Exit))
	login := eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), boundary1481.Add(-time.Minute), eh1282Other)
	login.FirstSeen = boundary1481.Add(-time.Minute).Format(time.RFC3339Nano)
	eh1282Feed(c, login)
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(-time.Second), skewWithin1481)
	c.now = func() time.Time { return boundary1481.Add(10 * time.Second) }
	if m := c.evaluate().byObserver[eh1282Exit]; m.sessionReq != 0 || m.logins != 1 {
		t.Errorf("hint: sessionReq=%d logins=%d, want 0 and 1", m.sessionReq, m.logins)
	}
	// One for the REQ, one for its observation's presence in the next hour.
	if st := c.stats(); st.OutOfWindow != 2 || st.ReqPairs != 0 {
		t.Errorf("hint perf: outOfWindow=%d reqPairs=%d, want 2 and 0", st.OutOfWindow, st.ReqPairs)
	}
	if got := requestStatsGET(t, h); got.Requests != 1 || got.Logins != 1 || got.Incomplete {
		t.Errorf("request stats: requests=%d logins=%d incomplete=%v, want 1, 1, false", got.Requests, got.Logins, got.Incomplete)
	}
}

// Logins and responses stamped just ahead count too, and later
// observations neither recount them nor move them.
func TestRepeaterRequestsSkewLoginResponse1481(t *testing.T) {
	s, h := requestServer(t, requestConfig1458())
	requestProof1335(s.store, boundary1481.Add(-24*time.Hour))
	c := s.store.exitHint
	at := boundary1481.Add(-time.Second)
	skewed1481(c, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), at, skewWithin1481)
	resp := skewed1481(c, PayloadRESPONSE, eh1282Req("11", "ab"), at, skewWithin1481)
	c.now = func() time.Time { return boundary1481.Add(time.Second) }
	resp.Observations = append(resp.Observations, &StoreObs{ObserverID: eh1282Repeater, Timestamp: resp.Observations[0].Timestamp})
	c.observe(resp, 1)
	if got := requestStatsGET(t, h); got.Logins != 1 || got.Responses != 1 || got.Incomplete {
		t.Errorf("logins=%d responses=%d incomplete=%v, want 1, 1, false", got.Logins, got.Responses, got.Incomplete)
	}
}

// Startup that proves no history: the poller feeds every transmission
// after its cursors, but one written just before them can carry a stamp up
// to the tolerance later. An hour that starts within that margin after the
// cursors is not proven.
func TestRepeaterRequestsSkewLiveEdge1481(t *testing.T) {
	for _, tc := range []struct {
		name string
		at   time.Time
		want int
	}{
		{"cursors 1 s before the hour", boundary1481.Add(-time.Second), 23},
		{"cursors beyond the margin", boundary1481.Add(-skewBeyond1481), 24},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, h := requestServer(t, requestConfig1458())
			s.store.pollStart.Store(&pollCursors{at: tc.at})
			s.store.exitHint.now = func() time.Time { return boundary1481.Add(23*time.Hour + 30*time.Minute) }
			if got := requestStatsGET(t, h); got.CoverageHours != tc.want {
				t.Errorf("coverageHours = %d, want %d", got.CoverageHours, tc.want)
			}
		})
	}
}

// #1509 review F1: the server's clock steps back across an hour boundary.
// The first REQ sits in a bucket after the server's hour, which the window
// skips, so a later login would look earlier than the first REQ seen. With
// one clock the stamps themselves are inverted, also after the server
// passes the boundary again. A transmission counted while the server's
// clock is behind the latest time it has seen therefore makes its
// destination incomplete while its hour is in the window. Master names the
// row with one shared clock too.
func TestRepeaterRequestsServerClockBack1509(t *testing.T) {
	for _, tc := range []struct {
		name string
		skew time.Duration // how far the ingestor's stamps run ahead after the step
		// another destination is the first one seen after the step
		otherFirst bool
	}{
		{"one clock", 0, false},
		{"two clocks", 35 * time.Second, false}, // the ingestor's clock does not step back
		{"one clock, another destination first", 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, h := requestServer(t, requestConfig1458())
			requestNode(t, s.db, eh1282Exit, "client", "companion")
			requestProof1335(s.store, boundary1481.Add(-48*time.Hour))
			c := s.store.exitHint
			skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(25*time.Second), -5*time.Second)
			// The server's clock steps back 35 s.
			if tc.otherFirst {
				skewed1481(c, PayloadREQ, eh1282Req("cd", "22"), boundary1481.Add(-14*time.Second), tc.skew)
			}
			skewed1481(c, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), boundary1481.Add(-10*time.Second), tc.skew)
			skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(-5*time.Second), tc.skew)
			for _, tc := range []struct {
				at         time.Time
				incomplete bool
			}{
				{boundary1481.Add(-2 * time.Second), true}, // still behind
				// With one clock the stamps stay inverted after the server
				// passes the boundary again.
				{boundary1481.Add(10 * time.Minute), true},
				// The hour of the transmissions counted while behind left the
				// window; the login left with it.
				{boundary1481.Add(23 * time.Hour), false},
			} {
				c.now = func() time.Time { return tc.at }
				c.requests.Store(nil)
				got := requestStatsGET(t, h)
				for _, row := range got.Requesters {
					if row.RequesterIdentity != nil || len(row.Candidates) != 0 {
						t.Errorf("at %s: named %+v, but the first REQ preceded the login", tc.at.Format(time.TimeOnly), row)
					}
				}
				if got.Incomplete != tc.incomplete {
					t.Errorf("at %s: incomplete=%v, want %v", tc.at.Format(time.TimeOnly), got.Incomplete, tc.incomplete)
				}
			}
		})
	}
}

// #1509 review F2 (M13): a dropped login withholds names too. Two keys
// share the prefix ab. Only the second key's login is stamped beyond the
// tolerance; its REQ arrives later in the hour. Naming the first key alone
// would be wrong.
func TestRepeaterRequestsDroppedLogin1509(t *testing.T) {
	second := "ab" + strings.Repeat("03", 31)
	s, h := requestServer(t, requestConfig1458())
	requestNode(t, s.db, eh1282Exit, "client", "companion")
	requestNode(t, s.db, second, "other", "companion")
	requestProof1335(s.store, boundary1481.Add(-48*time.Hour))
	c := s.store.exitHint
	skewed1481(c, PayloadANON_REQ, eh1282Anon("srcPubKey", second, "11"), boundary1481.Add(-time.Second), skewBeyond1481)
	skewed1481(c, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), boundary1481.Add(time.Minute), 0)
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(3*time.Minute), 0)
	c.now = func() time.Time { return boundary1481.Add(10 * time.Minute) }
	got := requestStatsGET(t, h)
	if !got.Incomplete || got.Logins != 1 || got.Requests != 1 {
		t.Errorf("incomplete=%v logins=%d requests=%d, want true, 1, 1", got.Incomplete, got.Logins, got.Requests)
	}
	for _, row := range got.Requesters {
		if row.RequesterIdentity != nil || len(row.Candidates) != 0 {
			t.Errorf("named %+v, but the other key's login was dropped", row)
		}
	}
}

// #1509 review F2 (M11): the carried map holds at most
// requestMaxCarriedPairs. A refused pair marks its destination incomplete
// and still counts in the totals.
func TestRepeaterRequestsCarriedFull1509(t *testing.T) {
	s, h := requestServer(t, requestConfig1458())
	requestNode(t, s.db, eh1282Exit, "client", "companion")
	requestProof1335(s.store, boundary1481.Add(-24*time.Hour))
	c := s.store.exitHint
	for i := 0; i < requestMaxCarriedPairs; i++ {
		skewed1481(c, PayloadREQ, eh1282Req(fmt.Sprintf("%02x", i), "22"), boundary1481.Add(-time.Second), skewWithin1481)
	}
	scenario1481(c, skewWithin1481)
	c.now = func() time.Time { return boundary1481.Add(10 * time.Second) }
	got := requestStatsGET(t, h)
	if !got.Incomplete || got.Requests != 2 {
		t.Errorf("incomplete=%v requests=%d, want true and 2", got.Incomplete, got.Requests)
	}
	for _, row := range got.Requesters {
		if row.RequesterIdentity != nil || len(row.Candidates) != 0 {
			t.Errorf("named %+v, but the first REQ was refused at the cap", row)
		}
	}
}

// #1509 review F2 (M8): a REQ in the stats window whose ring slot already
// holds a later hour is dropped, and its destination is incomplete. The
// slot can hold a later hour only after the server's clock stepped back a
// whole ring, so the step-back marker covers it.
func TestRepeaterRequestsSlotTaken1509(t *testing.T) {
	s, h := requestServer(t, requestConfig1458())
	requestProof1335(s.store, boundary1481.Add(-48*time.Hour))
	c := s.store.exitHint
	ring := time.Duration(len(c.buckets)) * time.Hour
	at := boundary1481.Add(10 * time.Minute)
	skewed1481(c, PayloadREQ, eh1282Req("ab", "22"), at.Add(ring), 0)
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), at, 0)
	got := requestStatsGET(t, h)
	if !got.Incomplete || got.Requests != 0 {
		t.Errorf("incomplete=%v requests=%d, want true and 0", got.Incomplete, got.Requests)
	}
}

// #1509 review F2 (M6): with the hint on, a REQ stamped beyond the
// tolerance is counted in outOfWindow by the hint only, not again by the
// request stats.
func TestRepeaterRequestsBeyondCountedOnce1509(t *testing.T) {
	cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 0, 0}}
	s, _ := requestServer(t, cfg)
	c := s.store.exitHint
	skewed1481(c, PayloadREQ, eh1282Req("ab", "11"), boundary1481.Add(-time.Second), skewBeyond1481)
	// One for the REQ, one for its observation's presence in the next hour.
	if st := c.stats(); st.OutOfWindow != 2 {
		t.Errorf("outOfWindow = %d, want 2", st.OutOfWindow)
	}
}

// Per observation with both consumers on: a REQ in the server's hour, one
// stamped just ahead, and one beyond the tolerance.
func BenchmarkRepeaterRequestsObserve1481(b *testing.B) {
	for _, tc := range []struct {
		name string
		skew time.Duration
	}{
		{"in-hour", -time.Minute},
		{"ahead", skewWithin1481},
		{"beyond", skewBeyond1481},
	} {
		b.Run(tc.name, func(b *testing.B) {
			c := newTrafficCounter(nil)
			now := boundary1481.Add(-time.Second)
			c.now = func() time.Time { return now }
			txs := make([]*StoreTx, 1024)
			for i := range txs {
				tx := eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", i%256), "11"), now.Add(tc.skew), eh1282Other, eh1282Repeater)
				tx.RawHex = strings.Repeat("01", 38)
				tx.ParsedDecoded()
				txs[i] = tx
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				c.observe(txs[i%len(txs)], i&1)
			}
		})
	}
}
