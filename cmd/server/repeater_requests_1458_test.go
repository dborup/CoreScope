package main

import (
	"net/http"
	"strings"
	"testing"
	"time"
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
