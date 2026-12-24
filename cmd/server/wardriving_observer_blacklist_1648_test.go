package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1648: the wardriving lists follow observerBlacklist. A blacklisted
// observer is never named or keyed in a list; the totals keep counting
// the traffic it heard.

type wardrivingBlacklistFixture struct {
	*discoveryFixture
	alpha, black int64
}

// newWardrivingBlacklistFixture seeds one #wardriving message from Alice,
// heard by "Alpha" and by the blacklisted "Blocked Observer". The
// blacklisted observer's reception carries the longer path.
func newWardrivingBlacklistFixture(t *testing.T) *wardrivingBlacklistFixture {
	t.Helper()
	f := &wardrivingBlacklistFixture{discoveryFixture: newDiscoveryFixture(t)}
	f.alpha = f.observer("obs-alpha", "Alpha")
	f.black = f.observer("obs-black", "Blocked Observer")
	f.srv.cfg.ObserverBlacklist = []string{"OBS-BLACK"} // case and spaces as configured
	at := time.Now().Add(-10 * time.Minute).UTC().Format(time.RFC3339)
	res, err := f.srv.db.conn.Exec(
		`INSERT INTO transmissions (raw_hex,hash,first_seen,route_type,payload_type,channel_hash,decoded_json) VALUES ('aa','wd1648',?,1,5,'#wardriving',?)`,
		at, `{"sender":"Alice","text":"Alice: MM:c3e_zJ1rUA:55.59743,13.00128"}`)
	if err != nil {
		t.Fatalf("insert tx: %v", err)
	}
	txID, _ := res.LastInsertId()
	for _, o := range []struct {
		idx  int64
		path string
	}{{f.alpha, `["AAAA"]`}, {f.black, `["AAAA","BBBB"]`}} {
		if _, err := f.srv.db.conn.Exec(
			`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?,?,5,-90,?,?)`,
			txID, o.idx, o.path, time.Now().Unix()); err != nil {
			t.Fatalf("insert observation: %v", err)
		}
	}
	return f
}

func (f *wardrivingBlacklistFixture) getJSON(url string, into interface{}) string {
	f.t.Helper()
	w := httptest.NewRecorder()
	f.router.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
	if w.Code != 200 {
		f.t.Fatalf("GET %s: status %d: %s", url, w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), into); err != nil {
		f.t.Fatalf("decode %s: %v", url, err)
	}
	return w.Body.String()
}

// "Coverage by Observer" (observers) lists no blacklisted observer, also
// when the response comes from the 30 s cache; the totals still count
// both receptions.
func TestWardrivingCoverageByObserverSkipsBlacklisted(t *testing.T) {
	f := newWardrivingBlacklistFixture(t)
	for _, pass := range []string{"computed", "cached"} {
		var resp WardrivingStatsResponse
		f.getJSON("/api/analytics/wardriving?window=24h", &resp)
		if len(resp.Observers) != 1 || resp.Observers[0].ObserverName != "Alpha" {
			t.Errorf("%s: observers = %+v, want only Alpha", pass, resp.Observers)
		}
		if resp.TotalMessages != 1 {
			t.Errorf("%s: totalMessages = %d, want 1", pass, resp.TotalMessages)
		}
		var sigObs int
		for _, p := range resp.SignalTimeSeries {
			sigObs += p.ObservationCount
		}
		if sigObs != 2 {
			t.Errorf("%s: signal observations = %d, want 2 (the blacklisted reception still counts)", pass, sigObs)
		}
		if len(resp.EntryPoints) == 0 || resp.EntryPoints[0].ObservationCount != 2 {
			t.Errorf("%s: entryPoints = %+v, want AAAA with 2 observations", pass, resp.EntryPoints)
		}
	}
}

// Sessions and gpsShares carry no observer name or key: a session's
// observerCount is a total and keeps counting the blacklisted observer.
func TestWardrivingSessionsAndGPSSharesKeepCountingBlacklisted(t *testing.T) {
	f := newWardrivingBlacklistFixture(t)
	var resp WardrivingStatsResponse
	f.getJSON("/api/analytics/wardriving?window=24h", &resp)
	if len(resp.Sessions) != 1 || resp.Sessions[0].ObserverCount != 2 || resp.Sessions[0].MessageCount != 1 {
		t.Errorf("sessions = %+v, want one session, 1 message, observerCount 2", resp.Sessions)
	}
	if len(resp.GPSShares) != 1 || resp.GPSShares[0].Sender != "Alice" {
		t.Errorf("gpsShares = %+v, want Alice's share", resp.GPSShares)
	}
	for name, v := range map[string]interface{}{"sessions": resp.Sessions, "gpsShares": resp.GPSShares} {
		b, _ := json.Marshal(v)
		if s := strings.ToLower(string(b)); strings.Contains(s, "obs-black") || strings.Contains(s, "blocked observer") {
			t.Errorf("%s names the blacklisted observer: %s", name, b)
		}
	}
}

// The per-sender messages list no reception by a blacklisted observer; the
// message itself and its path (heard by that observer) stay.
func TestWardrivingSenderMessagesSkipBlacklistedObserver(t *testing.T) {
	f := newWardrivingBlacklistFixture(t)
	var resp WardrivingSenderMessagesResponse
	body := f.getJSON("/api/analytics/wardriving/sender-messages?sender=Alice&window=24h", &resp)
	if len(resp.Messages) != 1 {
		t.Fatalf("messages = %+v, want 1", resp.Messages)
	}
	m := resp.Messages[0]
	if len(m.Observations) != 1 || m.Observations[0].ObserverName != "Alpha" {
		t.Errorf("observations = %+v, want only Alpha", m.Observations)
	}
	if len(m.PathPrefixes) != 2 {
		t.Errorf("pathPrefixes = %v, want [AAAA BBBB] (the traffic still counts)", m.PathPrefixes)
	}
	if strings.Contains(body, "Blocked Observer") || strings.Contains(body, "obs-black") {
		t.Errorf("response names the blacklisted observer: %s", body)
	}
}

// Without the in-memory store (DB-only mode) the same rule holds.
func TestWardrivingObserverBlacklistDBOnlyMode(t *testing.T) {
	f := newWardrivingBlacklistFixture(t)
	f.srv.store = nil
	var stats WardrivingStatsResponse
	f.getJSON("/api/analytics/wardriving?window=24h", &stats)
	if len(stats.Observers) != 1 || stats.Observers[0].ObserverName != "Alpha" {
		t.Errorf("observers = %+v, want only Alpha", stats.Observers)
	}
	var msgs WardrivingSenderMessagesResponse
	f.getJSON("/api/analytics/wardriving/sender-messages?sender=Alice&window=24h", &msgs)
	if len(msgs.Messages) != 1 || len(msgs.Messages[0].Observations) != 1 || msgs.Messages[0].Observations[0].ObserverName != "Alpha" {
		t.Errorf("messages = %+v, want one message heard by Alpha only", msgs.Messages)
	}
}

// The legacy schema (observations.observer_id) follows the same rule.
func TestWardrivingObserverBlacklistV2Schema(t *testing.T) {
	db := setupTestDBv2(t)
	defer db.conn.Close()
	at := time.Now().Add(-10 * time.Minute).UTC()
	for _, q := range []struct {
		sql  string
		args []interface{}
	}{
		{`INSERT INTO observers (id, name) VALUES ('obs-alpha','Alpha'), ('OBS-BLACK','Blocked Observer')`, nil},
		{`INSERT INTO transmissions (id,raw_hex,hash,first_seen,route_type,payload_type,channel_hash,decoded_json) VALUES (1,'aa','wd1648v2',?,1,5,'#wardriving','{"sender":"Alice","text":"Alice: MM:x"}')`, []interface{}{at.Format(time.RFC3339)}},
		{`INSERT INTO observations (transmission_id, observer_id, snr, rssi, path_json, timestamp) VALUES (1,'obs-alpha',5,-90,'["AAAA"]',?), (1,'OBS-BLACK',5,-90,'["AAAA","BBBB"]',?)`, []interface{}{at.Unix(), at.Unix()}},
	} {
		if _, err := db.conn.Exec(q.sql, q.args...); err != nil {
			t.Fatalf("%s: %v", q.sql, err)
		}
	}
	srv := NewServer(db, &Config{Port: 3000, ObserverBlacklist: []string{" obs-black "}}, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	f := &wardrivingBlacklistFixture{discoveryFixture: &discoveryFixture{t: t, srv: srv, router: router}}

	var stats WardrivingStatsResponse
	f.getJSON("/api/analytics/wardriving?window=24h", &stats)
	if len(stats.Observers) != 1 || stats.Observers[0].ObserverName != "Alpha" {
		t.Errorf("observers = %+v, want only Alpha", stats.Observers)
	}
	var msgs WardrivingSenderMessagesResponse
	f.getJSON("/api/analytics/wardriving/sender-messages?sender=Alice&window=24h", &msgs)
	if len(msgs.Messages) != 1 || len(msgs.Messages[0].Observations) != 1 || msgs.Messages[0].Observations[0].ObserverName != "Alpha" {
		t.Errorf("messages = %+v, want one message heard by Alpha only", msgs.Messages)
	}
}
