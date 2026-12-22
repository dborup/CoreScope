package main

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

var requestObserver1458 = "ff" + strings.Repeat("05", 31)

func requestConfig1458() *Config {
	return &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 0}, ExitNodeHint: &ExitNodeHintConfig{}}
}

// requestNamed1458 returns coverageHours and whether the only requester
// row names eh1282Exit. Any other row must be the bare prefix and count.
func requestNamed1458(t *testing.T, h http.Handler) (int, bool) {
	t.Helper()
	coverage, rows := requestReviewWire1335(t, h)
	if len(rows) != 1 {
		t.Fatalf("rows = %s", rows)
	}
	row := string(rows[0])
	named := strings.Contains(row, eh1282Exit) && strings.Contains(row, `"matchedBy":"login-prefix"`)
	if !named && row != `{"prefix":"ab","requests":1}` {
		t.Fatalf("anonymous row leaked detail: %s", row)
	}
	return coverage, named
}

// #1458: in real use several observers hear each REQ and each login. Only
// the first observation gives the transmission's time. A later one must
// not set the request time, which would hide every name, and must not
// count or move a login.
func TestRepeaterRequestsSeveralObservers1458(t *testing.T) {
	start := eh1282Now.Truncate(time.Hour).Add(-23 * time.Hour)
	login := eh1282Now.Add(-time.Minute)
	for _, tc := range []struct {
		name     string
		req      time.Time
		wantName bool
	}{
		{"request after login", login.Add(time.Second), true},
		{"request before login", login.Add(-time.Second), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, h := requestServer(t, requestConfig1458())
			requestNode(t, s.db, eh1282Exit, "client", "companion")
			requestProof1335(s.store, start)
			feed := func(pt int, d string, at time.Time) {
				tx := eh1282Tx(pt, d, at, eh1282Other, eh1282Repeater, requestObserver1458)
				tx.FirstSeen = at.Format(time.RFC3339Nano)
				// Later observers upload later, past the login.
				for i, o := range tx.Observations {
					o.Timestamp = at.Add(time.Duration(i) * 10 * time.Second).Format("2006-01-02T15:04:05.000Z")
				}
				eh1282Feed(s.store.exitHint, tx)
			}
			feed(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), login)
			feed(PayloadREQ, eh1282Req("ab", "11"), tc.req)
			if _, named := requestNamed1458(t, h); named != tc.wantName {
				t.Errorf("named = %v, want %v", named, tc.wantName)
			}
			if got := requestStatsGET(t, h); got.Requests != 1 || got.Logins != 1 {
				t.Errorf("requests=%d logins=%d, want one each", got.Requests, got.Logins)
			}
		})
	}
}

// #1458: each hour keeps a key's earliest login; across hours the window
// must take the minimum, not the first bucket it visits. The ring is
// indexed by unix hour mod its length and read from slot 0, so once it has
// wrapped, a later hour is visited before an earlier one.
func TestRepeaterRequestsEarliestLoginWrappedRing1458(t *testing.T) {
	today := eh1282Now.Truncate(time.Hour)
	start := today.Add(-23 * time.Hour)
	for _, tc := range []struct {
		name             string
		wrapped          bool
		early, late, req time.Time
	}{
		// Yesterday's 14:10 is visited after today's 11:10.
		{"wrapped", true, start.Add(70 * time.Minute), today.Add(-50 * time.Minute), today.Add(-2 * time.Hour)},
		// The same day in slot order: taking the last bucket fails too.
		{"in order", false, today.Add(-11*time.Hour + 10*time.Minute), today.Add(-50 * time.Minute), today.Add(-7 * time.Hour)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, h := requestServer(t, requestConfig1458())
			requestNode(t, s.db, eh1282Exit, "client", "companion")
			requestProof1335(s.store, start)
			c := s.store.exitHint
			slot := func(at time.Time) int64 { return exitHintFloorHour(at.Unix()) % int64(len(c.buckets)) }
			if (slot(tc.early) > slot(tc.late)) != tc.wrapped {
				t.Fatalf("slots %d and %d do not test %s", slot(tc.early), slot(tc.late), tc.name)
			}
			for _, at := range []time.Time{tc.late, tc.early} {
				eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), at, eh1282Other))
			}
			eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), tc.req, eh1282Other))
			if coverage, named := requestNamed1458(t, h); coverage != 24 || !named {
				t.Errorf("coverage=%d named=%v: the request follows the earliest login", coverage, named)
			}
		})
	}
}

// #1458: a fresh install. The startup load of an empty DB proves no
// history, and the transmissions reach the counter only through live
// ingest after the poll cursors. A day later the whole window is covered.
func TestRepeaterRequestsLiveCoverageRealLoad1458(t *testing.T) {
	d := eh1282NewDB(t)
	requestNode(t, d.db, requestTarget, "target", "repeater")
	cfg := requestConfig1458()
	s := NewServer(d.db, cfg, NewHub())
	s.store = NewPacketStore(d.db, nil)
	s.store.exitHint = newTrafficCounter(cfg)
	if err := s.store.RunStartupLoad(10); err != nil {
		t.Fatal(err)
	}
	cursors := s.store.pollStart.Load()
	if cursors == nil {
		t.Fatal("the startup load recorded no poll cursors")
	}
	// Pinned a day and an hour after the cursors were read.
	now := time.Now().UTC().Truncate(time.Hour).Add(25 * time.Hour)
	s.store.exitHint.now = func() time.Time { return now }
	login, req := now.Add(-2*time.Minute), now.Add(-time.Minute)
	d.tx(t, 1, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), login)
	d.observe(t, 1, 101, login)
	d.tx(t, 2, PayloadREQ, eh1282Req("ab", "11"), req)
	d.observe(t, 2, 101, req)
	if _, last := s.store.IngestNewFromDB(cursors.transmissionID, 100); last != 2 {
		t.Fatalf("live ingest reached id %d, want 2", last)
	}
	h := mux.NewRouter()
	s.RegisterRoutes(h)
	if coverage, named := requestNamed1458(t, h); coverage != 24 || !named {
		t.Errorf("coverage=%d named=%v, want 24 and named", coverage, named)
	}
}
