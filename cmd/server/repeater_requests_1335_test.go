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

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/lora"
)

var requestTarget = "11" + strings.Repeat("20", 31)

func requestNode(t testing.TB, db *DB, key, name, role string) {
	t.Helper()
	if _, err := db.conn.Exec("INSERT INTO nodes (public_key,name,role,first_seen,last_seen,advert_count) VALUES (?,?,?,'2026-01-01','2026-01-02',1)", key, name, role); err != nil {
		t.Fatal(err)
	}
}

func requestGET(t testing.TB, h http.Handler, pk string, status int) string {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes/"+pk+"/requests", nil))
	if w.Code != status {
		t.Fatalf("status %d, want %d: %s", w.Code, status, w.Body.String())
	}
	return w.Body.String()
}

func TestRepeaterRequestsRoute1335(t *testing.T) {
	db := setupTestDB(t)
	requestNode(t, db, requestTarget, "target", "repeater")
	s := NewServer(db, &Config{}, NewHub())
	s.store = NewPacketStore(db, nil)
	r := mux.NewRouter()
	s.RegisterRoutes(r)
	tx := eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), time.Now(), eh1282Other, eh1282Exit)
	eh1282Feed(s.store.exitHint, tx)
	body := requestGET(t, r, strings.ToUpper(requestTarget), 200)
	var got struct {
		Requests       int
		RequestsPerDay float64
		WindowDays     int
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil || got.Requests != 1 || got.WindowDays != 7 || got.RequestsPerDay != 1./7 {
		t.Fatalf("want a single REQ over seven days: %s (%v)", body, err)
	}
}

func requestWeek1335() []*StoreTx {
	const n = 35000
	txs := make([]*StoreTx, n)
	for i := range txs {
		k := i / 10
		src := eh1282SynthID(k % 100)
		dest := fmt.Sprintf("%02x", 17+k%43)
		pt, decoded := PayloadADVERT, ""
		switch i % 10 {
		case 0:
			pt, decoded = PayloadANON_REQ, eh1282Anon("srcPubKey", src, dest)
		case 1, 2, 3, 4:
			pt, decoded = PayloadREQ, eh1282Req(src[:2], dest)
		case 5, 6:
			pt, decoded = PayloadRESPONSE, eh1282Req(dest, src[:2])
		}
		tx := eh1282Tx(pt, decoded, eh1282Now.Add(-time.Duration(i%168)*time.Hour), src, eh1282Other)
		route := i % 4
		tx.RouteType = &route
		tx.RawHex = strings.Repeat("01", 38)
		tx.ParsedDecoded()
		txs[i] = tx
	}
	return txs
}

// Use the store's default hook on both master and this branch. Include
// allocation of each fresh ring and report amortized cost per transmission.
func BenchmarkRepeaterRequestsIngest1335(b *testing.B) {
	txs := requestWeek1335()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c := newTrafficCounter(nil)
		c.now = func() time.Time { return eh1282Now }
		for _, tx := range txs {
			eh1282Feed(c, tx)
		}
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N*len(txs)), "ns/packet")
}

// Retained heap of the ring alone, averaged over runs of several copies.
func BenchmarkRepeaterRequestsMemory1335(b *testing.B) {
	txs := requestWeek1335()
	const copies = 4
	rings := make([]*exitHintCounter, copies)
	var before, after runtime.MemStats
	var bytes float64
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		clear(rings)
		runtime.GC()
		runtime.ReadMemStats(&before)
		for k := range rings {
			c := newTrafficCounter(nil)
			c.now = func() time.Time { return eh1282Now }
			for _, tx := range txs {
				eh1282Feed(c, tx)
			}
			rings[k] = c
		}
		runtime.GC()
		runtime.ReadMemStats(&after)
		runtime.KeepAlive(rings)
		runtime.KeepAlive(txs)
		bytes += float64(int64(after.HeapAlloc)-int64(before.HeapAlloc)) / copies
	}
	b.ReportMetric(bytes/float64(b.N), "retained-B/ring")
}

func requestServer(t testing.TB, cfg *Config) (*Server, http.Handler) {
	t.Helper()
	db := setupTestDB(t)
	requestNode(t, db, requestTarget, "target", "repeater")
	s := NewServer(db, cfg, NewHub())
	s.store = NewPacketStore(db, nil)
	s.store.exitHint = newTrafficCounter(cfg)
	if c := s.store.exitHint; c != nil {
		c.now = func() time.Time { return eh1282Now }
	}
	r := mux.NewRouter()
	s.RegisterRoutes(r)
	return s, r
}

func requestStatsGET(t testing.TB, h http.Handler) RepeaterRequestStats {
	t.Helper()
	var result RepeaterRequestStats
	if err := json.Unmarshal([]byte(requestGET(t, h, requestTarget, 200)), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestRepeaterRequestsConfig1335(t *testing.T) {
	for _, tc := range []struct {
		section string
		want    RepeaterRequestStatsConfig
	}{
		{`{}`, RepeaterRequestStatsConfig{true, 7, 100, 50}},
		{`{"repeaterRequestStats":{"enabled":false,"windowDays":14,"listRequestersFromPerDay":0.5}}`, RepeaterRequestStatsConfig{false, 14, 0.5, 50}},
		{`{"repeaterRequestStats":{"enabled":null,"windowDays":1.5,"listRequestersFromPerDay":-1}}`, RepeaterRequestStatsConfig{true, 7, 100, 50}},
		{`{"repeaterRequestStats":{"windowDays":15,"listRequestersFromPerDay":null}}`, RepeaterRequestStatsConfig{true, 7, 100, 50}},
		{`{"repeaterRequestStats":{"WindowDays":2,"listRequestersFromPerDay":0}}`, RepeaterRequestStatsConfig{true, 7, 0, 50}},
	} {
		cfg, _ := loadConfigLogged(t, tc.section)
		if got := cfg.repeaterRequestStatsConfig(); got != tc.want {
			t.Errorf("%s: %+v", tc.section, got)
		}
	}
}

func TestRepeaterRequestsWindow1335(t *testing.T) {
	cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 1, 0}, Analytics: &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 10}}}
	s, h := requestServer(t, cfg)
	c := s.store.exitHint
	for _, hour := range []int{-24, 1, -23, 0} {
		route := RouteTransportDirect
		tx := eh1282Tx(PayloadREQ, eh1282Req("Ab00", "11ff"), eh1282Now.Add(time.Duration(hour)*time.Hour), eh1282Exit, eh1282Other)
		tx.RawHex = strings.Repeat("01", 28)
		tx.RouteType = &route
		tx.Observations[0].PathJSON = `["aa","bb"]`
		tx.Observations[1].PathJSON = `["bb"]`
		eh1282Feed(c, tx)
	}
	// Same transmission, direct first and flood later, only the longer
	// observed flood path changes its relay estimate. Duplicates cost nothing.
	tx := eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Exit, eh1282Other, eh1282Other, eh1282Other)
	tx.RawHex = strings.Repeat("01", 28)
	tx.Observations[0].wireRoute = RouteDirect + 1
	for i, path := range []string{`["01"]`, `["02","03","04"]`, `["02","03","04"]`} {
		tx.Observations[i+1].wireRoute = RouteTransportFlood + 1
		tx.Observations[i+1].PathJSON = path
	}
	eh1282Feed(c, tx)
	for _, tc := range []struct {
		pt int
		d  string
	}{
		{PayloadANON_REQ, eh1282Anon("ephemeralPubKey", eh1282Exit, "11")},
		{PayloadRESPONSE, eh1282Req("11", "ab")}, {PayloadRESPONSE, eh1282Req("ab", "11")},
		{PayloadREQ, `null`}, {PayloadREQ, `{"destHash":"11","srcHash":"zz"}`}, {PayloadANON_REQ, `{"destHash":"11","srcPubKey":"ab"}`},
	} {
		eh1282Feed(c, eh1282Tx(tc.pt, tc.d, eh1282Now, eh1282Exit, eh1282Other))
	}
	got := requestStatsGET(t, h)
	wantMS := float64(8*lora.TimeOnAir(28, resolveLoRaPresetConfig(cfg, nil))) / float64(time.Millisecond)
	if got.Requests != 3 || got.RequestsPerDay != 3 || got.LoginsPerDay != 1 || got.ResponsesPerDay != 1 || got.Flood != 1 || got.Direct != 2 || got.FloodShare != 1./3 || got.Relays != 5 || got.AirtimeMsPerDay != wantMS {
		t.Fatalf("got %+v, want 3 requests, 1 login and response, 5 relays, %f ms", got, wantMS)
	}
	if len(got.Requesters) != 1 || got.Requesters[0].Prefix != "ab" || got.Requesters[0].Requests != 3 {
		t.Fatalf("requesters %+v", got.Requesters)
	}
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Other))
	if requestStatsGET(t, h).Requests != 3 {
		t.Fatal("did not reuse the cached snapshot")
	}
	c.now = func() time.Time { return eh1282Now.Add(30 * time.Second) }
	if requestStatsGET(t, h).Requests != 4 {
		t.Fatal("snapshot did not expire")
	}
	c.now = func() time.Time { return eh1282Now.Add(time.Hour) }
	if requestStatsGET(t, h).Requests != 3 {
		t.Fatal("oldest bucket did not expire")
	}
	c.now = func() time.Time { return eh1282Now.Add(24 * time.Hour) }
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ee", "11"), c.now(), eh1282Other))
	got = requestStatsGET(t, h)
	if got.Requests != 1 || got.Logins != 0 || got.Responses != 0 || got.Requesters[0].Prefix != "ee" {
		t.Fatalf("slot reuse: %+v", got)
	}
}

func TestRepeaterRequestsIndependent1335(t *testing.T) {
	for _, on := range []bool{false, true} {
		for _, stats := range []bool{false, true} {
			cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{stats, 2, 1, 0}, ExitNodeHint: &ExitNodeHintConfig{Enabled: on, WindowDays: 1}}
			s, h := requestServer(t, cfg)
			c := s.store.exitHint
			if (c == nil) != (!on && !stats) || (c.stats() != nil) != on || (c.snapshot() != nil) != on {
				t.Fatal("features coupled")
			}
			eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now.Add(-30*time.Hour), eh1282Other))
			if on && (c.stats().WindowHours != 24 || c.stats().ReqPairs != 0 || c.stats().Buckets != 0) {
				t.Fatalf("wrong hint window %+v", c.stats())
			}
			if !stats {
				requestGET(t, h, requestTarget, 404)
			} else if requestStatsGET(t, h).Requests != 1 {
				t.Fatal("lost 30-hour-old request")
			}
		}
	}
}

func TestRepeaterRequestsRolesVisibility1335(t *testing.T) {
	keys := func(i int) string { return fmt.Sprintf("11%062x", i) }
	cfg := &Config{ObserverBlacklist: []string{keys(3)}, HiddenNamePrefixes: []string{"hidden"}}
	s, h := requestServer(t, cfg)
	for i, role := range []string{"room", "sensor", "companion", "repeater", "room_server"} {
		requestNode(t, s.db, keys(i), fmt.Sprint("n", i), role)
	}
	requestNode(t, s.db, keys(5), "hidden node", "room")
	requestNode(t, s.db, eh1282Repeater, "quiet", "repeater")
	eh1282Feed(s.store.exitHint, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Other))
	got := requestStatsGET(t, h)
	if !got.Ambiguous || len(got.SharedPrefix) != 4 || got.Percentile != 50 {
		t.Fatalf("shared byte and percentile: %+v", got)
	}
	for _, k := range []string{keys(0), keys(1), keys(4)} {
		requestGET(t, h, k, 200)
	}
	for _, k := range []string{keys(2), keys(3), keys(5), keys(6), "11", "xx" + requestTarget[2:]} {
		requestGET(t, h, k, 404)
	}
	cfg.SetNodeBlacklist([]string{keys(0), keys(1), keys(2), keys(4)})
	got = requestStatsGET(t, h)
	if !got.Ambiguous || got.SharedPrefix == nil || len(got.SharedPrefix) != 0 {
		t.Fatalf("hidden collisions: %+v", got)
	}
	cfg.SetNodeBlacklist([]string{requestTarget})
	requestGET(t, h, requestTarget, 404)
}

func TestRepeaterRequestsNames1335(t *testing.T) {
	for _, mode := range []string{"threshold", "below", "no login", "different destination", "unknown", "blacklisted", "observer blacklist", "hint", "collision", "hidden collision", "live rename"} {
		t.Run(mode, func(t *testing.T) {
			cfg := &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 100, 0}, HiddenNamePrefixes: []string{"private"}}
			if mode == "observer blacklist" {
				cfg.ObserverBlacklist = []string{eh1282Exit}
			}
			if mode == "blacklisted" {
				cfg.SetNodeBlacklist([]string{eh1282Exit})
			}
			if mode == "hint" {
				cfg.ExitNodeHint = &ExitNodeHintConfig{Enabled: true, WindowDays: 1, Roles: []string{"companion"}}
			}
			s, h := requestServer(t, cfg)
			requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-23*time.Hour))
			if mode != "unknown" {
				requestNode(t, s.db, eh1282Exit, "client", "companion")
			}
			firmware := "meshmaster-agent 1"
			if mode == "hint" {
				firmware = "other"
			}
			_, err := s.db.conn.Exec("INSERT INTO observers (id,name,firmware) VALUES (?, 'radio',?)", strings.ToUpper(eh1282Exit), firmware)
			if err != nil {
				t.Fatal(err)
			}
			c := s.store.exitHint
			dest := "11"
			if mode == "different destination" {
				dest = "12"
			}
			if mode != "no login" {
				eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, dest), eh1282Now, eh1282Other))
			}
			if strings.Contains(mode, "collision") {
				requestNode(t, s.db, eh1282SameByte, "second", "companion")
				eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282SameByte, "11"), eh1282Now, eh1282Other))
				if mode == "hidden collision" {
					cfg.SetNodeBlacklist([]string{eh1282SameByte})
				}
			}
			n := 100
			if mode == "below" {
				n--
			}
			for range n {
				tx := eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Exit)
				tx.RawHex = "1122"
				tx.Observations[0].wireRoute = RouteFlood + 1
				eh1282Feed(c, tx)
			}
			if mode == "live rename" {
				if !strings.Contains(requestGET(t, h, requestTarget, 200), "client") {
					t.Fatal("missing initial name")
				}
				if _, err = s.db.conn.Exec("UPDATE observers SET name='private radio'"); err != nil {
					t.Fatal(err)
				}
			}
			body := requestGET(t, h, requestTarget, 200)
			var r struct{ Requesters []json.RawMessage }
			if err := json.Unmarshal([]byte(body), &r); err != nil || len(r.Requesters) != 1 {
				t.Fatalf("bad rows: %s", body)
			}
			row := string(r.Requesters[0])
			switch mode {
			case "threshold", "hint":
				for _, want := range []string{eh1282Exit, "client", `"knownExit":true`, `"requestsPerDay":100`, `"floodShare":1`, `"airtimeMsPerDay":`} {
					if !strings.Contains(row, want) {
						t.Errorf("missing %s: %s", want, row)
					}
				}
			case "collision", "hidden collision":
				if !strings.Contains(row, `"sharedPrefix":true`) || !strings.Contains(row, `"candidates":[`) || !strings.Contains(row, eh1282Exit) || strings.Contains(row, eh1282SameByte) != (mode == "collision") {
					t.Fatalf("collision: %s", row)
				}
			default:
				if row != fmt.Sprintf(`{"prefix":"ab","requests":%d}`, n) {
					t.Fatalf("anonymous row leaked detail: %s", row)
				}
			}
		})
	}
}

func TestRepeaterRequestsCaps1335(t *testing.T) {
	s, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 1, 0}})
	c := s.store.exitHint
	// Every source byte, the last one twice. Ties sort by source byte.
	for i := range 257 {
		src := fmt.Sprintf("%02x", min(i, 255))
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req(src, "11"), eh1282Now, eh1282Other))
	}
	got := requestStatsGET(t, h)
	if got.DistinctRequesters != 256 || len(got.Requesters) != 10 || got.Requesters[0].Prefix != "ff" || got.Requesters[9].Prefix != "08" || got.Requests != 257 || got.Incomplete {
		t.Fatalf("top 10: %+v", got)
	}
	// Saturate all 2048 pairs. New pairs in other destinations cannot
	// grow this bucket. Exact destination totals and existing rows survive.
	for i := range 8 * 256 {
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", i%256), fmt.Sprintf("%02x", i/256)), eh1282Now, eh1282Other))
	}
	requestNode(t, s.db, eh1282Exit, "client", "companion")
	for i := range exitHintMaxAnonSenders + 1 {
		key := eh1282SynthID(i)
		if i == 0 {
			key = eh1282Exit
		}
		eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", key, "11"), eh1282Now, eh1282Other))
	}
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Other))
	b := &c.buckets[exitHintFloorHour(eh1282Now.Unix())%int64(len(c.buckets))]
	if len(b.req) != exitHintMaxReqPairs || len(b.logins) != exitHintMaxAnonSenders {
		t.Fatalf("pairs=%d logins=%d", len(b.req), len(b.logins))
	}
	totals, _ := c.requestWindow(eh1282Now, 0)
	if totals[7].requests != 256 || !totals[7].incomplete || len(totals[7].top) != 0 {
		t.Fatalf("pair overflow: %+v", totals[7])
	}
	c.now = func() time.Time { return eh1282Now.Add(time.Minute) }
	s.store.InvalidateNodeCache()
	got = requestStatsGET(t, h)
	if !got.Incomplete || got.Requests != 258 || got.Logins != exitHintMaxAnonSenders+1 || len(got.Requesters) != 10 {
		t.Fatalf("login overflow: %+v", got)
	}
	if row, err := json.Marshal(got.Requesters[0]); err != nil || string(row) != `{"prefix":"ab","requests":2}` {
		t.Fatalf("login overflow: %+v", got)
	}
}

func TestRepeaterRequestsStoreHooks1335(t *testing.T) {
	for _, chunked := range []bool{false, true} {
		d := eh1282NewDB(t)
		at := time.Now().UTC().Add(-30 * time.Minute)
		d.tx(t, 1, PayloadREQ, eh1282Req("ab", "11"), at)
		d.observe(t, 1, 101, at)
		store := NewPacketStore(d.db, nil)
		var err error
		if chunked {
			err = store.LoadChunked(1)
		} else {
			err = store.Load()
		}
		if err != nil {
			t.Fatal(err)
		}
		check := func(want uint32, hops uint32) {
			t.Helper()
			totals, _ := store.exitHint.requestWindow(time.Now(), 0)
			got := totals[0x11]
			if got.requests != want || got.relays != hops {
				t.Fatalf("chunked=%v requests=%d, relays=%d: %+v", chunked, want, hops, got)
			}
		}
		check(1, 1)
		d.observe(t, 1, 100, at)
		if _, err := d.db.conn.Exec(`UPDATE observations SET path_json='["01","02","03"]' WHERE observer_idx=100`); err != nil {
			t.Fatal(err)
		}
		store.IngestNewObservations(0, 1000)
		check(1, 3)
		d.tx(t, 2, PayloadREQ, eh1282Req("ab", "11"), at)
		d.observe(t, 2, 101, at)
		store.IngestNewFromDB(0, 1000)
		check(2, 4)
		d.tx(t, 3, PayloadREQ, eh1282Req("ab", "11"), at.Add(-time.Hour))
		d.observe(t, 3, 101, at.Add(-time.Hour))
		if err := store.loadChunk(at.Add(-2*time.Hour), time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		check(3, 5)
	}
}

func BenchmarkRepeaterRequestsEndpoint1335(b *testing.B) {
	s, h := requestServer(b, &Config{})
	for i := range 2000 {
		requestNode(b, s.db, eh1282SynthID(i), "node", "repeater")
	}
	s.store.packets = requestWeek1335()
	c := s.store.exitHint
	for _, tx := range s.store.packets {
		eh1282Feed(c, tx)
	}
	for _, name := range []string{"cold", "warm"} {
		b.Run(name, func(b *testing.B) {
			requestGET(b, h, requestTarget, 200)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if name == "cold" {
					s.store.InvalidateNodeCache()
					c.requests.Store(nil)
					c.snap.Store(nil)
				}
				requestGET(b, h, requestTarget, 200)
			}
		})
	}
}

// A newer hidden advert is authoritative before the nodes row catches up.
// Neither a warm response nor the list of collision partners can bypass it.
func TestRepeaterRequestsPendingAdvert1335(t *testing.T) {
	cfg := &Config{HiddenNamePrefixes: []string{"private"}, RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 1, 0}}
	s, h := requestServer(t, cfg)
	s.store.config = cfg
	requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-23*time.Hour))
	requestNode(t, s.db, eh1282Exit, "client", "companion")
	eh1282Feed(s.store.exitHint, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Other))
	eh1282Feed(s.store.exitHint, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now, eh1282Other))
	if !strings.Contains(requestGET(t, h, requestTarget, 200), eh1282Exit) {
		t.Fatal("missing initial name")
	}
	tx := eh1282Tx(PayloadADVERT, fmt.Sprintf(`{"pubKey":%q,"name":"private client"}`, eh1282Exit), eh1282Now, eh1282Other)
	s.store.byPayloadType[PayloadADVERT] = []*StoreTx{tx}
	s.store.rebuildHiddenIdentities()
	if strings.Contains(requestGET(t, h, requestTarget, 200), eh1282Exit) {
		t.Fatal("cached requester leaked after a hidden advert")
	}
	if _, err := s.db.conn.Exec("UPDATE nodes SET name='private target' WHERE public_key=?", requestTarget); err != nil {
		t.Fatal(err)
	}
	requestGET(t, h, requestTarget, 404)
}

func TestRepeaterRequestsUnlistedCollision1335(t *testing.T) {
	for _, source := range []string{"inactive", "observer", "same key"} {
		t.Run(source, func(t *testing.T) {
			s, h := requestServer(t, &Config{})
			if _, err := s.db.conn.Exec("CREATE TABLE inactive_nodes(public_key TEXT PRIMARY KEY, name TEXT)"); err != nil {
				t.Fatal(err)
			}
			pk := "11" + strings.Repeat("03", 31)
			q := "INSERT INTO inactive_nodes(public_key) VALUES (?)"
			if source == "observer" {
				q = "INSERT INTO observers(id) VALUES (?)"
			}
			if source == "same key" {
				pk = requestTarget
			}
			if _, err := s.db.conn.Exec(q, pk); err != nil {
				t.Fatal(err)
			}
			got := requestStatsGET(t, h)
			if got.Ambiguous != (source != "same key") || len(got.SharedPrefix) != 0 {
				t.Fatalf("unlisted collision: %+v", got)
			}
		})
	}
}

// A receiver may be known only to a visibility filter or by a key whose
// unrelated node metadata cannot be parsed. Its name must never be shown.
func TestRepeaterRequestsHiddenReceiver1335(t *testing.T) {
	const privateName = "hidden receiver"
	other := "11" + strings.Repeat("cd", 31)
	malformed := "11" + strings.Repeat("z", 62)
	for _, source := range []string{"node blacklist", "observer blacklist", "pending advert", "malformed latitude", "invalid keys"} {
		t.Run(source, func(t *testing.T) {
			cfg := &Config{HiddenNamePrefixes: []string{"hidden"}}
			if source == "observer blacklist" {
				cfg.ObserverBlacklist = []string{strings.ToUpper(other)}
			}
			s, h := requestServer(t, cfg)
			s.store.config = cfg
			if source == "node blacklist" || source == "pending advert" {
				if requestStatsGET(t, h).Ambiguous {
					t.Fatal("unique before the hidden key arrives")
				}
			}
			switch source {
			case "node blacklist":
				cfg.SetNodeBlacklist([]string{strings.ToUpper(other)})
			case "pending advert":
				tx := eh1282Tx(PayloadADVERT, fmt.Sprintf(`{"pubKey":%q,"name":%q}`, other, privateName), eh1282Now, eh1282Other)
				s.store.byPayloadType[PayloadADVERT] = []*StoreTx{tx}
				s.store.rebuildHiddenIdentities()
			case "malformed latitude":
				requestNode(t, s.db, other, "bad location", "repeater")
				if _, err := s.db.conn.Exec("UPDATE nodes SET lat='invalid' WHERE public_key=?", other); err != nil {
					t.Fatal(err)
				}
			case "invalid keys":
				cfg.SetNodeBlacklist([]string{malformed, "11", "22" + other[2:]})
				requestNode(t, s.db, malformed, "bad key", "room")
			}
			// The live set changes while the response snapshot is warm. Check
			// the same inputs again on a cache miss and a subsequent hit.
			for i := range 3 {
				if i == 1 {
					s.store.exitHint.requests.Store(nil)
				}
				body := requestGET(t, h, requestTarget, 200)
				var got RepeaterRequestStats
				if err := json.Unmarshal([]byte(body), &got); err != nil {
					t.Fatal(err)
				}
				if got.Ambiguous != (source != "invalid keys") || got.SharedPrefix == nil || len(got.SharedPrefix) != 0 || strings.Contains(body, other) || strings.Contains(body, privateName) {
					t.Errorf("read %d: %s", i, body)
				}
			}
		})
	}
}

// A skipped future REQ cannot acquire route evidence, even when a
// different, admitted transmission has already created its byte pair.
func TestRepeaterRequestsLateBoundary1335(t *testing.T) {
	for _, admitted := range []bool{false, true} {
		t.Run(fmt.Sprintf("other-admitted=%v", admitted), func(t *testing.T) {
			s, h := requestServer(t, &Config{})
			c := s.store.exitHint
			hour := eh1282Now.Truncate(time.Hour)
			// Stamped beyond the clock tolerance (#1481), so not admitted.
			c.now = func() time.Time { return hour.Add(-skewBeyond1481) }
			tx := eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), hour, eh1282Exit, eh1282Other, eh1282Repeater)
			tx.RawHex = "0011"
			tx.Observations[1].wireRoute = RouteFlood + 1
			tx.Observations[2].wireRoute = RouteDirect + 1
			c.observe(tx, 0)
			c.now = func() time.Time { return hour }
			var want uint32
			if admitted {
				// No route evidence yet. A counted REQ with an unknown route
				// must still accept a later observation.
				admittedTx := eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), hour, eh1282Exit, eh1282Other)
				admittedTx.Observations[1].wireRoute = RouteDirect + 1
				eh1282Feed(c, admittedTx)
				want = 1
			}
			c.observe(tx, 1)
			c.observe(tx, 2)
			got := requestStatsGET(t, h)
			if got.Requests != want || got.Direct != want || got.Flood != 0 || got.Relays != 0 || got.AirtimeMsPerDay != 0 || got.DistinctRequesters != int(want) || len(got.Requesters) != int(want) {
				t.Fatalf("unadmitted transmission affected totals: %+v", got)
			}
		})
	}
}

// Candidate keys and sender rows are capped separately. Check the
// complete wire row so neither candidates nor other fields can leak.
func TestRepeaterRequestsCandidateLimit1335(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		candidates, otherLogins int
	}{
		{"at limit", 10, 0},
		{"one too many", 11, 0},
		{"unrelated overflow", 1, 512},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, h := requestServer(t, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 1, 1, 0}})
			c := s.store.exitHint
			requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-23*time.Hour))
			// All candidate logins fit the request's timing; this test is
			// specifically about the cap, not the conservative naming gate.
			eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Other))
			for i := range tc.candidates {
				key := fmt.Sprintf("ab%062x", i+1)
				requestNode(t, s.db, key, fmt.Sprintf("candidate %d", i), "companion")
				eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", key, "11"), eh1282Now, eh1282Other))
			}
			for i := range tc.otherLogins {
				key := fmt.Sprintf("cd%062x", i+1)
				eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", key, "11"), eh1282Now, eh1282Other))
			}
			body := requestGET(t, h, requestTarget, 200)
			var got struct {
				Incomplete bool
				Requesters []json.RawMessage
			}
			if err := json.Unmarshal([]byte(body), &got); err != nil || len(got.Requesters) != 1 {
				t.Fatalf("bad response: %s", body)
			}
			if tc.candidates == 10 {
				var row Requester
				if err := json.Unmarshal(got.Requesters[0], &row); err != nil || got.Incomplete || !row.SharedPrefix || len(row.Candidates) != 10 || row.RequesterIdentity != nil {
					t.Fatalf("ten candidates should be listed together: %s", body)
				}
			} else if !got.Incomplete || string(got.Requesters[0]) != `{"prefix":"ab","requests":1}` {
				t.Fatalf("incomplete: %s", body)
			}
		})
	}
}
