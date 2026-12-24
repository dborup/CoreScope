package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Passive wardriving (#1643): DISCOVER_REQ / DISCOVER_RESP control packets
// shown next to the #wardriving messages on the Wardriving tab.

type discoveryFixture struct {
	t      *testing.T
	srv    *Server
	router http.Handler
	n      int
}

func newDiscoveryFixture(t *testing.T) *discoveryFixture {
	t.Helper()
	srv, router := setupTestServer(t)
	for _, q := range []string{`DELETE FROM observations`, `DELETE FROM transmissions`, `DELETE FROM nodes`, `DELETE FROM observers`} {
		if _, err := srv.db.conn.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	return &discoveryFixture{t: t, srv: srv, router: router}
}

func (f *discoveryFixture) observer(id, name string) int64 {
	f.t.Helper()
	res, err := f.srv.db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?,?,'CPH')`, id, name)
	if err != nil {
		f.t.Fatalf("insert observer: %v", err)
	}
	rowid, _ := res.LastInsertId()
	return rowid
}

func (f *discoveryFixture) node(pubkey, name string) {
	f.t.Helper()
	if _, err := f.srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?,?,'repeater')`, pubkey, name); err != nil {
		f.t.Fatalf("insert node: %v", err)
	}
}

func (f *discoveryFixture) tx(at time.Time, decoded string, observerIdx ...int64) {
	f.t.Helper()
	f.n++
	res, err := f.srv.db.conn.Exec(
		`INSERT INTO transmissions (raw_hex,hash,first_seen,route_type,payload_type,decoded_json) VALUES ('aa',?,?,3,11,?)`,
		fmt.Sprintf("disc%06d", f.n), at.UTC().Format(time.RFC3339), decoded)
	if err != nil {
		f.t.Fatalf("insert tx: %v", err)
	}
	id, _ := res.LastInsertId()
	for _, oi := range observerIdx {
		if _, err := f.srv.db.conn.Exec(
			`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, timestamp) VALUES (?,?,5,-90,?)`,
			id, oi, at.Unix()); err != nil {
			f.t.Fatalf("insert observation: %v", err)
		}
	}
}

func (f *discoveryFixture) req(at time.Time, tag uint32, filter int, observerIdx ...int64) {
	f.tx(at, fmt.Sprintf(`{"type":"CONTROL","ctrlSubtype":"DISCOVER_REQ","ctrlFilter":%d,"ctrlTag":%d}`, filter, tag), observerIdx...)
}

func (f *discoveryFixture) resp(at time.Time, tag uint32, pubkey string, observerIdx ...int64) {
	f.tx(at, fmt.Sprintf(`{"type":"CONTROL","ctrlSubtype":"DISCOVER_RESP","ctrlNodeType":2,"ctrlSNR":20,"ctrlTag":%d,"ctrlPubKey":%q}`, tag, pubkey), observerIdx...)
}

func (f *discoveryFixture) get(window string) *WardrivingDiscovery {
	f.t.Helper()
	req := httptest.NewRequest("GET", "/api/analytics/wardriving?window="+window, nil)
	w := httptest.NewRecorder()
	f.router.ServeHTTP(w, req)
	if w.Code != 200 {
		f.t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var body struct {
		Discovery *WardrivingDiscovery `json:"discovery"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		f.t.Fatalf("decode: %v", err)
	}
	if body.Discovery == nil {
		f.t.Fatalf("response has no discovery section: %s", w.Body.String())
	}
	return body.Discovery
}

func key32(b byte) string { return strings.Repeat(fmt.Sprintf("%02x", b), 32) }

// Each request (tag) and each answer (tag + repeater) counts once, however
// many observers or transmissions carried it.
func TestWardrivingDiscoveryDedupeByTag(t *testing.T) {
	f := newDiscoveryFixture(t)
	a := f.observer("obs-a", "Alpha")
	b := f.observer("obs-b", "Bravo")
	f.node(key32(0x11), "Rep One")
	now := time.Now().Add(-10 * time.Minute)

	f.req(now, 0xdeadbeef, 255, a, b)
	f.req(now.Add(time.Second), 0xdeadbeef, 255, b) // same tag again, another row
	f.req(now.Add(2*time.Second), 0x01020304, 255, a)
	f.resp(now.Add(3*time.Second), 0xdeadbeef, key32(0x11), a, b)
	f.resp(now.Add(4*time.Second), 0xdeadbeef, key32(0x11)[:16], a) // same answer, prefix form
	f.resp(now.Add(5*time.Second), 0x01020304, key32(0x11), a)

	d := f.get("24h")
	if d.Requests != 2 {
		t.Errorf("requests = %d, want 2 (distinct tags)", d.Requests)
	}
	if d.Answers != 2 {
		t.Errorf("answers = %d, want 2 (distinct tag+repeater)", d.Answers)
	}
	got := map[string]int{}
	for _, o := range d.Observers {
		got[o.ObserverName] = o.Requests
	}
	if got["Alpha"] != 2 || got["Bravo"] != 1 {
		t.Errorf("observers = %v, want Alpha 2, Bravo 1", got)
	}
	if d.ObserverCount != 2 {
		t.Errorf("observerCount = %d, want 2", d.ObserverCount)
	}
	if len(d.Repeaters) != 1 || d.Repeaters[0].Name != "Rep One" || d.Repeaters[0].Answers != 2 {
		t.Errorf("repeaters = %+v, want Rep One with 2 answers", d.Repeaters)
	}
	var tsReq, tsAns int
	for _, p := range d.TimeSeries {
		tsReq += p.Requests
		tsAns += p.Answers
	}
	if tsReq != 2 || tsAns != 2 {
		t.Errorf("time series sums = %d requests, %d answers; want 2, 2", tsReq, tsAns)
	}
}

// Only the tab's window counts; other control packets are ignored.
func TestWardrivingDiscoveryWindow(t *testing.T) {
	f := newDiscoveryFixture(t)
	a := f.observer("obs-a", "Alpha")
	f.req(time.Now().Add(-30*time.Minute), 1, 255, a)
	f.req(time.Now().Add(-3*time.Hour), 2, 255, a)
	f.req(time.Now().Add(-3*24*time.Hour), 3, 255, a)
	f.req(time.Now().Add(-9*24*time.Hour), 4, 255, a)
	f.tx(time.Now().Add(-time.Minute), `{"type":"CONTROL","ctrlSubtype":"UNKNOWN"}`, a)
	f.tx(time.Now().Add(-time.Minute), `{"type":"CONTROL","ctrlSubtype":"DISCOVER_REQ"}`, a) // too short: no tag

	for window, want := range map[string]int{"1h": 1, "24h": 2, "7d": 3} {
		if got := f.get(window).Requests; got != want {
			t.Errorf("window %s: requests = %d, want %d", window, got, want)
		}
	}
}

// An answering repeater follows the tab's rules for hidden names and the
// node blacklist; an observer follows the observer blacklist. Hidden ones
// still count in the totals, but are never named.
func TestWardrivingDiscoveryHiddenAndBlacklisted(t *testing.T) {
	f := newDiscoveryFixture(t)
	a := f.observer("obs-a", "Alpha")
	black := f.observer("obs-black", "Blocked Observer")
	f.node(key32(0x11), "Rep One")
	f.node(key32(0x22), "🚫 Secret")
	f.node(key32(0x33), "Listed Bad")
	f.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	f.srv.cfg.SetNodeBlacklist([]string{key32(0x33)})
	f.srv.cfg.ObserverBlacklist = []string{"obs-black"}

	now := time.Now().Add(-10 * time.Minute)
	f.req(now, 7, 255, a, black)
	f.req(now.Add(time.Second), 8, 255, black)
	f.resp(now.Add(2*time.Second), 7, key32(0x11), a)
	f.resp(now.Add(3*time.Second), 7, key32(0x22), a)
	f.resp(now.Add(4*time.Second), 7, key32(0x33)[:16], a)

	d := f.get("24h")
	if d.Requests != 2 || d.Answers != 3 {
		t.Errorf("totals = %d requests, %d answers; want 2, 3 (hidden ones still count)", d.Requests, d.Answers)
	}
	for _, o := range d.Observers {
		if o.ObserverName == "Blocked Observer" {
			t.Errorf("blacklisted observer is listed: %+v", o)
		}
	}
	if d.ObserverCount != 1 {
		t.Errorf("observerCount = %d, want 1", d.ObserverCount)
	}
	if len(d.Repeaters) != 1 || d.Repeaters[0].Name != "Rep One" {
		t.Errorf("repeaters = %+v, want only Rep One", d.Repeaters)
	}
	if d.UnnamedAnswers != 2 {
		t.Errorf("unnamedAnswers = %d, want 2", d.UnnamedAnswers)
	}
	raw, _ := json.Marshal(d)
	for _, leak := range []string{key32(0x22)[:16], key32(0x33)[:16], "Secret", "Listed Bad", "obs-black"} {
		if strings.Contains(string(raw), leak) {
			t.Errorf("response leaks %q: %s", leak, raw)
		}
	}
}

// An 8-byte key names a repeater only when exactly one node matches it.
func TestWardrivingDiscoveryShortKeys(t *testing.T) {
	f := newDiscoveryFixture(t)
	a := f.observer("obs-a", "Alpha")
	f.node(key32(0x44), "Unique")
	twinA := strings.Repeat("55", 8) + strings.Repeat("01", 24)
	twinB := strings.Repeat("55", 8) + strings.Repeat("02", 24)
	f.node(twinA, "Twin A")
	f.node(twinB, "Twin B")

	now := time.Now().Add(-10 * time.Minute)
	f.req(now, 9, 255, a)
	f.resp(now.Add(time.Second), 9, key32(0x44)[:16], a)               // one match
	f.resp(now.Add(2*time.Second), 9, strings.Repeat("55", 8), a)      // two matches
	f.resp(now.Add(3*time.Second), 9, strings.Repeat("66", 8), a)      // no match
	f.resp(now.Add(4*time.Second), 9, strings.ToUpper(key32(0x44)), a) // same repeater, full key: same answer

	d := f.get("24h")
	if d.Answers != 3 {
		t.Errorf("answers = %d, want 3", d.Answers)
	}
	if len(d.Repeaters) != 1 || d.Repeaters[0].Name != "Unique" || d.Repeaters[0].Pubkey != key32(0x44) || d.Repeaters[0].Answers != 1 {
		t.Errorf("repeaters = %+v, want Unique (full key) with 1 answer", d.Repeaters)
	}
	if d.UnnamedAnswers != 2 {
		t.Errorf("unnamedAnswers = %d, want 2", d.UnnamedAnswers)
	}
}

// A steady request from one observer for hours is a probable fixed station
// and is not counted as wardriving; a car asking every 30 s for an hour is.
func TestWardrivingDiscoveryFixedStation(t *testing.T) {
	f := newDiscoveryFixture(t)
	a := f.observer("obs-a", "Alpha")
	b := f.observer("obs-b", "Bravo")
	start := time.Now().Add(-5 * time.Hour)
	tag := uint32(1000)
	// Fixed: every 300 s (±4 s) for 4 hours on Alpha, filter 4, one missed.
	for i := 0; i < 48; i++ {
		if i == 20 {
			continue // the observer missed one: a double gap stays steady
		}
		jitter := time.Duration(i%3-1) * 4 * time.Second
		f.req(start.Add(time.Duration(i)*300*time.Second+jitter), tag, 4, a)
		tag++
	}
	f.resp(start.Add(10*time.Second), 1000, key32(0x11), a) // answer to a fixed request
	// The same tag answered 30 min later, with no request near it: another
	// use of the tag, so it counts (N5).
	f.resp(start.Add(30*time.Minute), 1000, key32(0x11), a)
	// Car: every 30 s for one hour on Bravo.
	carStart := time.Now().Add(-2 * time.Hour)
	for i := 0; i < 120; i++ {
		f.req(carStart.Add(time.Duration(i)*30*time.Second), tag, 255, b)
		tag++
	}
	f.resp(carStart.Add(5*time.Second), tag-120, key32(0x11), b)

	d := f.get("24h")
	if !d.FixedStationsChecked {
		t.Fatalf("fixedStationsChecked = false for 24h")
	}
	if len(d.FixedStations) != 1 {
		t.Fatalf("fixedStations = %+v, want one (Alpha)", d.FixedStations)
	}
	fs := d.FixedStations[0]
	if fs.ObserverName != "Alpha" || fs.Filter != 4 || fs.Requests != 47 {
		t.Errorf("fixed station = %+v, want Alpha, filter 4, 47 requests", fs)
	}
	if fs.IntervalSeconds < 290 || fs.IntervalSeconds > 310 {
		t.Errorf("interval = %d s, want about 300", fs.IntervalSeconds)
	}
	if d.FixedStationRequests != 47 {
		t.Errorf("fixedStationRequests = %d, want 47", d.FixedStationRequests)
	}
	if d.Requests != 120 {
		t.Errorf("requests = %d, want 120 (the car only)", d.Requests)
	}
	if d.Answers != 2 {
		t.Errorf("answers = %d, want 2 (answers to fixed requests left out, a later use of the tag kept)", d.Answers)
	}
	if len(d.Observers) != 1 || d.Observers[0].ObserverName != "Bravo" {
		t.Errorf("observers = %+v, want Bravo only", d.Observers)
	}

	// The 1h window is too short to tell: say so, count every request.
	d1 := f.get("1h")
	if d1.FixedStationsChecked || len(d1.FixedStations) != 0 || d1.FixedStationRequests != 0 {
		t.Errorf("1h: fixed stations checked=%v list=%v n=%d, want unchecked and empty",
			d1.FixedStationsChecked, d1.FixedStations, d1.FixedStationRequests)
	}
}

// A blacklisted observer's fixed station is not named, but its requests
// stay out of the wardriving count.
func TestWardrivingDiscoveryFixedStationBlacklistedObserver(t *testing.T) {
	f := newDiscoveryFixture(t)
	black := f.observer("obs-black", "Blocked")
	f.srv.cfg.ObserverBlacklist = []string{"obs-black"}
	start := time.Now().Add(-5 * time.Hour)
	for i := 0; i < 40; i++ {
		f.req(start.Add(time.Duration(i)*300*time.Second), uint32(i+1), 4, black)
	}
	d := f.get("24h")
	if len(d.FixedStations) != 0 {
		t.Errorf("fixedStations = %+v, want none named", d.FixedStations)
	}
	if d.FixedStationRequests != 40 || d.Requests != 0 {
		t.Errorf("fixedStationRequests = %d, requests = %d; want 40, 0", d.FixedStationRequests, d.Requests)
	}
}

func TestFindFixedStationRuns(t *testing.T) {
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	every := func(n int, gap time.Duration) []time.Time {
		out := make([]time.Time, n)
		for i := range out {
			out[i] = base.Add(time.Duration(i) * gap)
		}
		return out
	}
	cases := []struct {
		name   string
		times  []time.Time
		wantIn int
	}{
		{"steady 5 min for 4 h", every(49, 5*time.Minute), 49},
		{"steady 5 min for 2 h is too short", every(25, 5*time.Minute), 0},
		{"car every 30 s for 1 h", every(121, 30*time.Second), 0},
		{"too few requests over 3 h", every(4, time.Hour), 0},
		{"irregular", []time.Time{base, base.Add(time.Minute), base.Add(40 * time.Minute), base.Add(41 * time.Minute),
			base.Add(2 * time.Hour), base.Add(3 * time.Hour), base.Add(3*time.Hour + 7*time.Minute), base.Add(4 * time.Hour)}, 0},
	}
	for _, c := range cases {
		in, _ := steadyRunMembers(c.times)
		n := 0
		for _, v := range in {
			if v {
				n++
			}
		}
		if n != c.wantIn {
			t.Errorf("%s: %d in a steady run, want %d", c.name, n, c.wantIn)
		}
	}
}

// Lists are bounded so the response stays small.
func TestWardrivingDiscoveryBounded(t *testing.T) {
	f := newDiscoveryFixture(t)
	a := f.observer("obs-a", "Alpha")
	now := time.Now().Add(-10 * time.Minute)
	f.req(now, 1, 255, a)
	n := wardrivingDiscoveryListCap + 5
	for i := 0; i < n; i++ {
		k := fmt.Sprintf("%016x", i+1) + strings.Repeat("ab", 24)
		f.node(k, fmt.Sprintf("Rep %d", i))
		f.resp(now.Add(time.Second), 1, k, a)
	}
	d := f.get("24h")
	if len(d.Repeaters) != wardrivingDiscoveryListCap || d.RepeaterCount != n {
		t.Errorf("repeaters listed %d of %d, want %d of %d", len(d.Repeaters), d.RepeaterCount, wardrivingDiscoveryListCap, n)
	}
}

// BenchmarkWardrivingStats7d measures the whole wardriving query for the 7d
// window on 30,000 transmissions over 7 days, of which 2,500 discovery
// requests and 15,000 answers (about the live rate of 600 requests and 4,400
// answers per 40 hours), each heard by 1-3 observers. Compare with
// -bench 'WardrivingStats7d|WardrivingDiscovery7d'.
func BenchmarkWardrivingStats7d(b *testing.B) {
	db := benchDiscoveryDB(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := db.GetWardrivingStats("7d", "#wardriving"); err != nil {
			b.Fatal(err)
		}
	}
}

// BenchmarkWardrivingDiscovery7d is the discovery part alone.
func BenchmarkWardrivingDiscovery7d(b *testing.B) {
	db := benchDiscoveryDB(b)
	since := time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
	bucket := `strftime('%Y-%m-%dT', first_seen) || printf('%02d', (CAST(strftime('%H', first_seen) AS INTEGER) / 6) * 6) || ':00:00Z'`
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := db.getWardrivingDiscovery(since, bucket, 7*24*time.Hour); err != nil {
			b.Fatal(err)
		}
	}
}

func benchDiscoveryDB(b testing.TB) *DB {
	b.Helper()
	db := setupTestDB(b)
	// The ingestor's transmissions indexes (cmd/ingestor/db.go).
	for _, q := range []string{
		`CREATE INDEX IF NOT EXISTS idx_transmissions_first_seen ON transmissions(first_seen)`,
		`CREATE INDEX IF NOT EXISTS idx_transmissions_payload_type ON transmissions(payload_type)`,
		`CREATE INDEX IF NOT EXISTS idx_tx_channel_hash ON transmissions(channel_hash) WHERE payload_type = 5`,
	} {
		if _, err := db.conn.Exec(q); err != nil {
			b.Fatal(err)
		}
	}
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	obsIdx := make([]int64, 40)
	for i := range obsIdx {
		res, err := tx.Exec(`INSERT INTO observers (id, name, iata) VALUES (?,?,'CPH')`, fmt.Sprintf("bench-obs-%02d", i), fmt.Sprintf("Obs %d", i))
		if err != nil {
			b.Fatal(err)
		}
		obsIdx[i], _ = res.LastInsertId()
	}
	for i := 0; i < 400; i++ {
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?,?,'repeater')`, fmt.Sprintf("%016x", i+1)+strings.Repeat("cd", 24), fmt.Sprintf("Rep %d", i)); err != nil {
			b.Fatal(err)
		}
	}
	const total, reqs, answers = 30000, 2500, 15000
	start := time.Now().Add(-7*24*time.Hour + time.Minute)
	step := 7 * 24 * time.Hour / total
	for i := 0; i < total; i++ {
		at := start.Add(time.Duration(i) * step).UTC().Format(time.RFC3339)
		var ptype int
		var decoded, channel interface{}
		switch {
		case i%12 == 0 && i/12 < reqs:
			ptype, decoded = 11, fmt.Sprintf(`{"type":"CONTROL","ctrlSubtype":"DISCOVER_REQ","ctrlFilter":255,"ctrlTag":%d}`, i)
		case i%2 == 1 && i/2 < answers:
			ptype, decoded = 11, fmt.Sprintf(`{"type":"CONTROL","ctrlSubtype":"DISCOVER_RESP","ctrlNodeType":2,"ctrlSNR":12,"ctrlTag":%d,"ctrlPubKey":"%016x"}`, (i/12)*12, i%400+1)
		case i%10 == 0:
			ptype, channel, decoded = 5, "#wardriving", `{"type":"CHAN","channel":"#wardriving","sender":"Car","text":"Car: MM:abc"}`
		default:
			ptype, decoded = 4, `{"type":"ADVERT","name":"x"}`
		}
		res, err := tx.Exec(`INSERT INTO transmissions (raw_hex,hash,first_seen,route_type,payload_type,channel_hash,decoded_json) VALUES ('aa',?,?,1,?,?,?)`,
			fmt.Sprintf("bench%06d", i), at, ptype, channel, decoded)
		if err != nil {
			b.Fatal(err)
		}
		id, _ := res.LastInsertId()
		for k := 0; k <= i%3; k++ {
			if _, err := tx.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?,?,5,-90,'["AB"]',?)`,
				id, obsIdx[(i+k*7)%len(obsIdx)], time.Now().Unix()); err != nil {
				b.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	if _, err := db.conn.Exec(`ANALYZE`); err != nil {
		b.Fatal(err)
	}
	return db
}

// A tag seen again more than discoveryTagReuse after its request is a new
// use of the tag: a new request, and answers to it count again. An answer
// more than that after the request, with no new request heard, is a new
// answer too. Within that time, more rows of the same tag are the same
// request or answer (#1643 review N5).
func TestWardrivingDiscoveryTagReuse(t *testing.T) {
	f := newDiscoveryFixture(t)
	a := f.observer("obs-a", "Alpha")
	b := f.observer("obs-b", "Bravo")
	f.node(key32(0x11), "Rep One")
	now := time.Now()

	// Tag 42: heard by Alpha 5 days ago and by Bravo 1 h ago, each answered.
	f.req(now.Add(-5*24*time.Hour), 42, 255, a)
	f.resp(now.Add(-5*24*time.Hour+3*time.Second), 42, key32(0x11), a)
	f.req(now.Add(-time.Hour), 42, 255, b)
	f.resp(now.Add(-time.Hour+3*time.Second), 42, key32(0x11), b)
	// Tag 43: Alpha, Bravo 5 min later (the same request), Bravo again
	// 15 min after the first (a new use).
	f.req(now.Add(-2*time.Hour), 43, 255, a)
	f.req(now.Add(-2*time.Hour+5*time.Minute), 43, 255, b)
	f.req(now.Add(-2*time.Hour+15*time.Minute), 43, 255, b)
	// Tag 44: one request; Rep One answers after 20 s and again after 15 min.
	f.req(now.Add(-3*time.Hour), 44, 255, a)
	f.resp(now.Add(-3*time.Hour+20*time.Second), 44, key32(0x11), a)
	f.resp(now.Add(-3*time.Hour+15*time.Minute), 44, key32(0x11), a)
	// Tag 45: an answer whose request nobody heard, heard again 2 min later.
	f.resp(now.Add(-4*time.Hour), 45, key32(0x11), a)
	f.resp(now.Add(-4*time.Hour+2*time.Minute), 45, key32(0x11), b)

	d := f.get("24h")
	if d.Requests != 4 || d.Answers != 4 {
		t.Errorf("24h: %d requests, %d answers; want 4, 4", d.Requests, d.Answers)
	}
	got := map[string]int{}
	for _, o := range d.Observers {
		got[o.ObserverName] = o.Requests
	}
	if got["Alpha"] != 2 || got["Bravo"] != 3 {
		t.Errorf("24h observers = %v, want Alpha 2, Bravo 3", got)
	}

	d7 := f.get("7d")
	if d7.Requests != 5 || d7.Answers != 5 {
		t.Errorf("7d: %d requests, %d answers; want 5, 5 (tag 42 counts twice)", d7.Requests, d7.Answers)
	}
	if len(d7.Repeaters) != 1 || d7.Repeaters[0].Answers != 5 {
		t.Errorf("7d repeaters = %+v, want Rep One with 5 answers", d7.Repeaters)
	}
	var tsReq int
	for _, p := range d7.TimeSeries {
		tsReq += p.Requests
	}
	if tsReq != 5 {
		t.Errorf("7d time series holds %d requests, want 5", tsReq)
	}
}

// The edges of the 10 minutes: a request at exactly 10:00 is the same use
// and one at 10:01 a new one; an answer the server got before its request
// belongs to that request.
func TestWardrivingDiscoveryTagReuseEdges(t *testing.T) {
	f := newDiscoveryFixture(t)
	a := f.observer("obs-a", "Alpha")
	f.node(key32(0x11), "Rep One")
	now := time.Now().UTC().Truncate(time.Second)
	f.req(now.Add(-2*time.Hour), 50, 255, a)
	f.req(now.Add(-2*time.Hour+10*time.Minute), 50, 255, a)
	f.req(now.Add(-3*time.Hour), 51, 255, a)
	f.req(now.Add(-3*time.Hour+10*time.Minute+time.Second), 51, 255, a)
	f.resp(now.Add(-4*time.Hour-2*time.Minute), 52, key32(0x11), a)
	f.req(now.Add(-4*time.Hour), 52, 255, a)
	f.resp(now.Add(-4*time.Hour+30*time.Second), 52, key32(0x11), a)
	if d := f.get("24h"); d.Requests != 4 || d.Answers != 1 {
		t.Errorf("%d requests, %d answers; want 4 (tag 50 once, 51 twice, 52 once) and 1", d.Requests, d.Answers)
	}
}

// nearestUse against a plain scan, on uses more than 10 minutes apart, with
// answers on, between, before and after them.
func TestWardrivingNearestUseMatchesScan(t *testing.T) {
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	var uses []*discoveryRequest
	for _, m := range []int{0, 11, 22, 40, 60, 71} {
		uses = append(uses, &discoveryRequest{at: base.Add(time.Duration(m) * time.Minute)})
	}
	for n := 0; n <= len(uses); n++ {
		for sec := -15 * 60; sec <= 90*60; sec += 15 {
			at := base.Add(time.Duration(sec) * time.Second)
			var want *discoveryRequest
			for _, u := range uses[:n] {
				if d := at.Sub(u.at).Abs(); d <= discoveryTagReuse && (want == nil || d < at.Sub(want.at).Abs()) {
					want = u
				}
			}
			if got := nearestUse(uses[:n], at); got != want {
				t.Fatalf("%d uses, answer at %s: got %v, want %v", n, at.Format(time.TimeOnly), got, want)
			}
		}
	}
}

// discoveryPlan is the EXPLAIN QUERY PLAN detail of q, one line per step.
func discoveryPlan(t *testing.T, db *DB, q, since string) string {
	t.Helper()
	rows, err := db.conn.Query(`EXPLAIN QUERY PLAN `+q, since)
	if err != nil {
		t.Fatalf("explain: %v", err)
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		lines = append(lines, detail)
	}
	return strings.Join(lines, "\n")
}

// The requests and answers queries must read the few CONTROL rows through
// idx_transmissions_payload_type, also when ANALYZE has run: with
// sqlite_stat1 the planner otherwise picks idx_transmissions_first_seen and
// reads every transmission in the window (#1643 review N2).
func TestWardrivingDiscoveryQueryPlan(t *testing.T) {
	db := benchDiscoveryDB(t) // ends with ANALYZE
	since := time.Now().Add(-24 * time.Hour).UTC().Format(time.RFC3339)
	bucket := `strftime('%Y-%m-%dT%H:00:00Z', first_seen)`
	check := func(stats string) {
		for name, q := range map[string]string{
			"requests": discoveryRequestsSQL(bucket, true),
			"answers":  discoveryAnswersSQL(bucket),
		} {
			plan := discoveryPlan(t, db, q, since)
			if !strings.Contains(plan, "idx_transmissions_payload_type") || strings.Contains(plan, "idx_transmissions_first_seen") {
				t.Errorf("%s, %s: plan does not read through idx_transmissions_payload_type alone:\n%s", stats, name, plan)
			}
		}
	}
	check("sqlite_stat1 + sqlite_stat4")
	// sqlite_stat1 alone (a build without STAT4, or stats written by one).
	if _, err := db.conn.Exec(`DELETE FROM sqlite_stat4`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn.Exec(`ANALYZE sqlite_schema`); err != nil {
		t.Fatal(err)
	}
	check("sqlite_stat1 only")
}

// Without idx_transmissions_payload_type the queries still run (INDEXED BY
// would fail there).
func TestWardrivingDiscoveryQueryWithoutIndex(t *testing.T) {
	db := setupTestDB(t)
	if _, err := db.conn.Exec(`DROP INDEX IF EXISTS idx_transmissions_payload_type`); err != nil {
		t.Fatal(err)
	}
	since := time.Now().Add(-24 * time.Hour).UTC().Format(time.RFC3339)
	if _, err := db.getWardrivingDiscovery(since, `strftime('%Y-%m-%dT%H:00:00Z', first_seen)`, 24*time.Hour); err != nil {
		t.Fatalf("discovery without the payload_type index: %v", err)
	}
}

// The OpenAPI text gives the fixed-station rule and the tag-reuse rule the
// code uses (#1643 review N1).
func TestWardrivingDiscoveryOpenAPIText(t *testing.T) {
	desc := routeDescriptions()["GET /api/analytics/wardriving"].Description
	for _, want := range []string{
		fmt.Sprintf("within %d%% of a whole number of intervals", fixedStationTolerancePct),
		fmt.Sprintf("at least %d s", int(fixedStationMinTolerance/time.Second)),
		fmt.Sprintf("more than %d intervals ends the run", fixedStationMaxSilence),
		fmt.Sprintf("at least %d requests", fixedStationMinRequests),
		fmt.Sprintf("Up to %d intervals are tried", fixedStationCandidates),
		fmt.Sprintf("more than %d minutes after its request", int(discoveryTagReuse/time.Minute)),
	} {
		if !strings.Contains(desc, want) {
			t.Errorf("OpenAPI description lacks %q", want)
		}
	}
	if strings.Contains(desc, "within 10% of it") {
		t.Errorf("OpenAPI description still gives the old rule (10%%)")
	}
}
