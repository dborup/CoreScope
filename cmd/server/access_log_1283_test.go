package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// testAccessLogSettings is a logger config writing to a temp dir.
func testAccessLogSettings(t *testing.T) accessLogSettings {
	t.Helper()
	return accessLogSettings{
		path:   filepath.Join(t.TempDir(), "access.log"),
		v4Bits: 24, v6Bits: 48,
		maxBytes: 50 << 20, keepDays: 14,
		queueSize: accessLogQueueSize, flushEvery: 20 * time.Millisecond,
		maintainEvery: time.Hour,
	}
}

func newTestAccessLogger(t *testing.T, set accessLogSettings) *accessLogger {
	t.Helper()
	l, err := newAccessLogger(set, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

// readAccessLogLines reads every JSON line of the current file.
func readAccessLogLines(t *testing.T, path string) (raw string, lines []accessLogLine) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b), decodeAccessLogLines(t, b)
}

func decodeAccessLogLines(t *testing.T, b []byte) []accessLogLine {
	t.Helper()
	var out []accessLogLine
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		var ln accessLogLine
		if err := json.Unmarshal(sc.Bytes(), &ln); err != nil {
			t.Fatalf("not a JSON line: %q: %v", sc.Text(), err)
		}
		out = append(out, ln)
	}
	return out
}

func TestAccessLogMaskClientIP(t *testing.T) {
	cases := []struct {
		in     string
		v4, v6 int
		want   string
	}{
		{"203.0.113.77", 24, 48, "203.0.113.0/24"},
		{"203.0.113.77", 16, 48, "203.0.0.0/16"},
		{"203.0.113.77", 0, 48, "0.0.0.0/0"},
		{"2001:db8:abcd:1234:5678::1", 24, 48, "2001:db8:abcd::/48"},
		{"2001:db8:abcd:1234:5678::1", 24, 64, "2001:db8:abcd:1234::/64"},
		// v4-mapped v6 is an IPv4 client and gets the IPv4 mask.
		{"::ffff:203.0.113.77", 24, 48, "203.0.113.0/24"},
		// 6to4 embeds the IPv4 address in bits 16-47: masked like it (/16+24).
		{"2002:cb00:714d:1::1", 24, 48, "2002:cb00:7100::/40"},
		{"2002:cb00:714d:1::1", 16, 64, "2002:cb00::/32"},
	}
	for _, c := range cases {
		if got := maskClientIP(net.ParseIP(c.in), c.v4, c.v6); got != c.want {
			t.Errorf("maskClientIP(%s, /%d, /%d) = %q, want %q", c.in, c.v4, c.v6, got, c.want)
		}
	}
	if got := maskClientIP(nil, 24, 48); got != "" {
		t.Errorf("nil ip: %q", got)
	}
}

func TestAccessLogClientIPHeaderOnlyFromTrustedProxy(t *testing.T) {
	trusted := parseCIDRListQuiet([]string{"10.0.0.0/8"})
	cases := []struct {
		name   string
		remote string
		xff    []string
		hdr    string
		want   string
	}{
		{"trusted peer, header believed", "10.1.1.1:5000", nil, "198.51.100.9", "198.51.100.9"},
		{"trusted peer, header wins over XFF", "10.1.1.1:5000", []string{"192.0.2.1"}, "198.51.100.9", "198.51.100.9"},
		{"untrusted peer, header ignored", "198.51.100.200:5000", nil, "203.0.113.5", "198.51.100.200"},
		{"untrusted peer, XFF ignored too", "198.51.100.200:5000", []string{"203.0.113.5"}, "", "198.51.100.200"},
		{"trusted peer, malformed header falls back to XFF", "10.1.1.1:5000", []string{"192.0.2.1"}, "not-an-ip", "192.0.2.1"},
		{"trusted peer, list in header falls back to XFF", "10.1.1.1:5000", []string{"192.0.2.1"}, "203.0.113.5, 10.0.0.2", "192.0.2.1"},
		{"trusted peer, no header: XFF walked from the right", "10.1.1.1:5000", []string{"203.0.113.9, 192.0.2.1"}, "", "192.0.2.1"},
	}
	for _, c := range cases {
		got := accessLogClientIP(c.remote, c.xff, c.hdr, trusted)
		if got.String() != c.want {
			t.Errorf("%s: got %v, want %s", c.name, got, c.want)
		}
	}
	// With no trusted proxies at all the header is never believed.
	if got := accessLogClientIP("10.1.1.1:5000", nil, "198.51.100.9", nil); got.String() != "10.1.1.1" {
		t.Errorf("no trusted proxies: got %v", got)
	}
}

func TestAccessLogRedactsSecretQueryKeys(t *testing.T) {
	cases := map[string]string{
		"/api/nodes":                        "/api/nodes",
		"/api/nodes?limit=50":               "/api/nodes?limit=50",
		"/x?token=abc&limit=5":              "/x?token=REDACTED&limit=5",
		"/x?a=1&KEY=abc":                    "/x?a=1&KEY=REDACTED",
		"/x?apikey=1&api_key=2&x-api-key=3": "/x?apikey=REDACTED&api_key=REDACTED&x-api-key=REDACTED",
		"/x?secret=s&client_secret=c":       "/x?secret=REDACTED&client_secret=REDACTED",
		"/x?password=p&sig=s&code=c":        "/x?password=REDACTED&sig=REDACTED&code=REDACTED",
		"/x?access_token=t":                 "/x?access_token=REDACTED",
		"/x?%74oken=t":                      "/x?%74oken=REDACTED", // escaped key
		"/x?token":                          "/x?token",            // no value, nothing to hide
		"/x?" + strings.Repeat("a", 100) + "_token=t&b=1": "/x?" + strings.Repeat("a", 100) + "_token=REDACTED&b=1",
		"/x?" + strings.Repeat("a", 100) + "key=t":        "/x?" + strings.Repeat("a", 100) + "key=t",
		"/x?monkey=1&zipcode=2&keyword=3":                 "/x?monkey=1&zipcode=2&keyword=3",
		"https://site.example/p?code=c#f":                 "https://site.example/p?code=REDACTED#f",
	}
	for in, want := range cases {
		if got := redactQuery(in); got != want {
			t.Errorf("redactQuery(%q) = %q, want %q", in, got, want)
		}
	}
}

// The full client address, the cookie, the authorization, the WebSocket key
// and secret query values never reach the file (#1283).
func TestAccessLogNeverWritesSecretsOrFullIP(t *testing.T) {
	set := testAccessLogSettings(t)
	l := newTestAccessLogger(t, set)
	h := l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "s", Value: "SETCOOKIESECRET"})
		w.WriteHeader(http.StatusTeapot)
		io.WriteString(w, "BODYSECRET")
	}))
	req := httptest.NewRequest("POST", "/api/x?token=QUERYSECRET&limit=5", strings.NewReader("REQBODYSECRET"))
	req.RemoteAddr = "203.0.113.77:41234"
	req.Header.Set("Cookie", "session=COOKIESECRET")
	req.Header.Set("Authorization", "Bearer AUTHSECRET")
	req.Header.Set("Sec-WebSocket-Key", "WSKEYSECRET")
	req.Header.Set("X-API-Key", "APIKEYSECRET")
	req.Header.Set("User-Agent", "test-agent/1.0")
	req.Header.Set("Referer", "https://ref.example/page?sig=REFSECRET")
	h.ServeHTTP(httptest.NewRecorder(), req)
	l.Close()

	raw, lines := readAccessLogLines(t, set.path)
	for _, secret := range []string{"203.0.113.77", "COOKIESECRET", "AUTHSECRET", "WSKEYSECRET",
		"APIKEYSECRET", "QUERYSECRET", "REFSECRET", "SETCOOKIESECRET", "BODYSECRET", "REQBODYSECRET"} {
		if strings.Contains(raw, secret) {
			t.Errorf("access log contains %q:\n%s", secret, raw)
		}
	}
	if len(lines) != 1 {
		t.Fatalf("want 1 line, got %d:\n%s", len(lines), raw)
	}
	ln := lines[0]
	if ln.IP != "203.0.113.0/24" || ln.Method != "POST" || ln.Status != http.StatusTeapot ||
		ln.Bytes != int64(len("BODYSECRET")) || ln.UA != "test-agent/1.0" ||
		ln.URI != "/api/x?token=REDACTED&limit=5" || ln.Referer != "https://ref.example/page?sig=REDACTED" ||
		ln.Proto != "HTTP/1.1" || ln.Host != "example.com" || ln.WS || ln.TS == "" {
		t.Errorf("unexpected line: %+v", ln)
	}
}

// Status and byte capture: implicit 200, informational 1xx ignored,
// ReadFrom (sendfile) counted.
func TestAccessLogStatusAndBytes(t *testing.T) {
	set := testAccessLogSettings(t)
	l := newTestAccessLogger(t, set)
	mux := http.NewServeMux()
	mux.HandleFunc("/implicit", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "hello") })
	mux.HandleFunc("/early", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusEarlyHints)
		w.WriteHeader(http.StatusAccepted)
	})
	mux.HandleFunc("/readfrom", func(w http.ResponseWriter, r *http.Request) {
		w.(io.ReaderFrom).ReadFrom(strings.NewReader("0123456789"))
	})
	mux.HandleFunc("/empty", func(w http.ResponseWriter, r *http.Request) {})
	srv := httptest.NewServer(l.wrap(mux))
	defer srv.Close()
	for _, p := range []string{"/implicit", "/early", "/readfrom", "/empty", "/missing"} {
		resp, err := http.Get(srv.URL + p)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}
	l.Close()
	_, lines := readAccessLogLines(t, set.path)
	got := map[string][2]int64{}
	for _, ln := range lines {
		got[ln.URI] = [2]int64{int64(ln.Status), ln.Bytes}
	}
	want := map[string][2]int64{
		"/implicit": {200, 5}, "/early": {202, 0}, "/readfrom": {200, 10}, "/empty": {200, 0},
		"/missing": {404, int64(len("404 page not found\n"))},
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s: got status/bytes %v, want %v", k, got[k], v)
		}
	}
}

func TestAccessLogRotatesAtSizeAndGzips(t *testing.T) {
	set := testAccessLogSettings(t)
	set.maxBytes = 2000
	l := newTestAccessLogger(t, set)
	h := l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	const n = 60
	for i := 0; i < n; i++ {
		req := httptest.NewRequest("GET", fmt.Sprintf("/api/nodes?page=%d", i), nil)
		h.ServeHTTP(httptest.NewRecorder(), req)
		if i%10 == 9 {
			// Let the writer catch up so no line is dropped on a slow runner.
			waitAccessLog(t, func() bool { return l.Stats().Written == uint64(i+1) })
		}
	}
	// Every line on disk (the last roll's maintenance was kicked before
	// the last line was counted), and the gzip of that roll done: Close
	// would cancel it (#1284 F6).
	waitAccessLog(t, func() bool { return l.Stats().Written == n })
	waitAccessLogMaintenance(t, l)
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	if l.Stats().Rotations == 0 {
		t.Fatal("no rotation at a 2000-byte limit")
	}
	dir := filepath.Dir(set.path)
	ents, _ := os.ReadDir(dir)
	var gz []string
	for _, e := range ents {
		switch name := e.Name(); {
		case name == "access.log":
		case strings.HasSuffix(name, ".gz") && rolledAccessLogRe("access.log").MatchString(name):
			gz = append(gz, name)
		default:
			t.Errorf("unexpected file %s (rolled files must be gzipped)", name)
		}
	}
	if uint64(len(gz)) != l.Stats().Rotations {
		t.Errorf("%d gz files for %d rotations", len(gz), l.Stats().Rotations)
	}
	total := 0
	pages := map[string]bool{}
	for _, name := range append(gz, "access.log") {
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		var r io.Reader = f
		if strings.HasSuffix(name, ".gz") {
			zr, err := gzip.NewReader(f)
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			r = zr
		}
		b, _ := io.ReadAll(r)
		f.Close()
		if int64(len(b)) > set.maxBytes {
			t.Errorf("%s holds %d bytes, over the %d limit", name, len(b), set.maxBytes)
		}
		for _, ln := range decodeAccessLogLines(t, b) {
			pages[ln.URI] = true
			total++
		}
	}
	if total != n || len(pages) != n {
		t.Errorf("%d lines (%d distinct) across the files, want %d", total, len(pages), n)
	}
}

func TestAccessLogDeletesAfterKeepDays(t *testing.T) {
	set := testAccessLogSettings(t)
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	set.now = func() time.Time { return now }
	set.keepDays = 14
	dir := filepath.Dir(set.path)
	write := func(name string, age time.Duration) {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(`{"ts":"x"}`+"\n"), 0o640); err != nil {
			t.Fatal(err)
		}
		mt := now.Add(-age)
		if err := os.Chtimes(p, mt, mt); err != nil {
			t.Fatal(err)
		}
	}
	day := 24 * time.Hour
	write("access.log.20261120T000000.000Z.gz", 20*day)  // expired, gzipped
	write("access.log.20261125T000000.000Z", 15*day)     // expired, never gzipped
	write("access.log.20261205T000000.000Z.gz", 6*day)   // kept
	write("access.log.20261210T000000.000Z-1", 1*day)    // kept, gzipped now
	write("access.log.20261201T000000.000Z.gz.tmp", day) // interrupted gzip: removed
	write("access.log.bak", 100*day)                     // not ours: untouched
	write("other.log.20261120T000000.000Z.gz", 100*day)  // not ours: untouched

	l := newTestAccessLogger(t, set) // starts a maintenance run
	waitAccessLogMaintenance(t, l)   // Close would cancel it (#1284 F6)
	l.Close()

	var names []string
	ents, _ := os.ReadDir(dir)
	for _, e := range ents {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	want := []string{
		"access.log",
		"access.log.20261205T000000.000Z.gz",
		"access.log.20261210T000000.000Z-1.gz",
		"access.log.bak",
		"other.log.20261120T000000.000Z.gz",
	}
	if strings.Join(names, " ") != strings.Join(want, " ") {
		t.Errorf("files after maintenance:\n got %v\nwant %v", names, want)
	}
	// The gzip keeps the roll time, so retention counts from the roll.
	st, err := os.Stat(filepath.Join(dir, "access.log.20261210T000000.000Z-1.gz"))
	if err != nil {
		t.Fatal(err)
	}
	if !st.ModTime().Equal(now.Add(-day)) {
		t.Errorf("gzipped file mtime %v, want %v", st.ModTime(), now.Add(-day))
	}
}

// waitAccessLogMaintenance waits until no maintenance run is in flight.
func waitAccessLogMaintenance(t *testing.T, l *accessLogger) {
	t.Helper()
	waitAccessLog(t, func() bool {
		l.maintMu.Lock()
		defer l.maintMu.Unlock()
		return !l.maintRunning
	})
}

// A full queue drops the line and counts it; the handler never waits.
func TestAccessLogDropsAndCountsWhenQueueFull(t *testing.T) {
	// A logger with no writer goroutine: nothing ever drains the queue.
	l := &accessLogger{ch: make(chan accessLogEntry, 2), out: &accessLogFile{}}
	h := l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	done := make(chan struct{})
	go func() {
		for i := 0; i < 5; i++ {
			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("handler blocked on a full access-log queue")
	}
	st := l.Stats()
	if st.Dropped != 3 || st.Queued != 2 || st.QueueCap != 2 {
		t.Errorf("stats %+v, want dropped 3, queued 2 of 2", st)
	}
	// After Close every line is dropped (and counted), never sent.
	l2 := newTestAccessLogger(t, testAccessLogSettings(t))
	l2.Close()
	l2.wrap(http.NotFoundHandler()).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
	if st := l2.Stats(); st.Dropped != 1 || st.Written != 0 {
		t.Errorf("after Close: %+v", st)
	}
}

type identityHandler struct{}

func (identityHandler) ServeHTTP(http.ResponseWriter, *http.Request) {}

// Off by default: no accessLog block, or a gate not spelled exactly, means
// no logger, no file, no goroutine and the handler chain unchanged.
func TestAccessLogOffByDefault(t *testing.T) {
	// #1527: a string gate used to drop the whole file (log off by
	// default); now it stops the start.
	assertConfigStopFor(t, `{"accessLog": {"enabled": "true"}}`, "accessLog.enabled")
	for name, body := range map[string]string{
		"absent":       `{"port": 3000}`,
		"disabled":     `{"accessLog": {"enabled": false}}`,
		"variant gate": `{"accessLog": {"Enabled": true}}`,
		"no enabled":   `{"accessLog": {"path": "@DIR@/x.log"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			body = strings.ReplaceAll(body, "@DIR@", filepath.ToSlash(dir))
			if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
			cfg, err := LoadConfig(dir)
			if err != nil {
				t.Fatal(err)
			}
			before := runtime.NumGoroutine()
			l, err := startAccessLog(cfg, filepath.Join(dir, "meshcore.db"), nil)
			if err != nil || l != nil {
				t.Fatalf("startAccessLog = %v, %v; want nil, nil", l, err)
			}
			if after := runtime.NumGoroutine(); after > before {
				t.Errorf("goroutines %d -> %d with the log off", before, after)
			}
			for _, p := range []string{filepath.Join(dir, "access.log"), filepath.Join(dir, "x.log")} {
				if _, err := os.Stat(p); !os.IsNotExist(err) {
					t.Errorf("%s exists with the log off", p)
				}
			}
			if h := l.wrap(identityHandler{}); h != (identityHandler{}) {
				t.Errorf("off logger changed the handler: %T", h)
			}
			if l.Stats() != nil || l.Close() != nil {
				t.Error("off logger: Stats/Close not nil")
			}
		})
	}
	// And the exact gate turns it on, next to the database by default.
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"accessLog": {"enabled": true}}`), 0o644)
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	l, err := startAccessLog(cfg, filepath.Join(dir, "meshcore.db"), nil)
	if err != nil || l == nil {
		t.Fatalf("enabled: %v, %v", l, err)
	}
	defer l.Close()
	if _, err := os.Stat(filepath.Join(dir, "access.log")); err != nil {
		t.Errorf("enabled log did not create access.log next to the DB: %v", err)
	}
}

func TestAccessLogSettingsRanges(t *testing.T) {
	var warned []string
	logf := func(f string, a ...interface{}) { warned = append(warned, fmt.Sprintf(f, a...)) }
	cfg := &Config{AccessLog: &AccessLogConfig{Enabled: true,
		MaskIPv4Bits: intp(32), MaskIPv6Bits: intp(128), MaxSizeMB: 5000, KeepDays: -1,
		ClientIPHeader: "cf-connecting-ip"}}
	set, ok := cfg.accessLogSettings("/data/meshcore.db", logf)
	if !ok {
		t.Fatal("enabled config reported off")
	}
	if set.v4Bits != 24 || set.v6Bits != 48 || set.maxBytes != 50<<20 || set.keepDays != 14 {
		t.Errorf("out-of-range values not defaulted: %+v", set)
	}
	if set.path != filepath.Join("/data", "access.log") || set.clientIPHeader != "Cf-Connecting-Ip" {
		t.Errorf("path %q header %q", set.path, set.clientIPHeader)
	}
	// 4 range warnings + the header without trusted proxies.
	if len(warned) != 5 {
		t.Errorf("want 5 warnings, got %d: %q", len(warned), warned)
	}
	// In range, including a fully anonymous 0.
	cfg.AccessLog = &AccessLogConfig{Enabled: true, MaskIPv4Bits: intp(0), MaskIPv6Bits: intp(64), MaxSizeMB: 1, KeepDays: 366, Path: "/logs/a.log"}
	set, _ = cfg.accessLogSettings("/data/meshcore.db", logf)
	if set.v4Bits != 0 || set.v6Bits != 64 || set.maxBytes != 1<<20 || set.keepDays != 366 || set.path != "/logs/a.log" {
		t.Errorf("in-range values changed: %+v", set)
	}
}

// Integration: the production chain (wrapHTTPHandler around newHTTPRouter)
// with the log on, a REST call and a WebSocket upgrade, behind a trusted
// proxy that names the client.
func TestAccessLogIntegrationRESTAndWebSocket(t *testing.T) {
	srv, _ := setupTestServer(t)
	srv.cfg.WebSocket = &WebSocketConfig{TrustedProxies: []string{"127.0.0.0/8", "::1/128"}}
	set := testAccessLogSettings(t)
	set.trusted = parseCIDRListQuiet(srv.cfg.WSTrustedProxies())
	l := newTestAccessLogger(t, set)
	srv.accessLog = l
	publicDir := t.TempDir()
	os.WriteFile(filepath.Join(publicDir, "index.html"), []byte("<html>SPA</html>"), 0o644)
	hub := NewHub()
	defer hub.Close()
	ts := httptest.NewServer(wrapHTTPHandler(srv.cfg, srv.store, newHTTPRouter(srv, hub, publicDir), l))
	defer ts.Close()

	req, _ := http.NewRequest("GET", ts.URL+"/api/stats?token=QUERYSECRET", nil)
	req.Header.Set("X-Forwarded-For", "203.0.113.77")
	req.Header.Set("Cookie", "s=COOKIESECRET")
	req.Header.Set("Authorization", "Bearer AUTHSECRET")
	req.Header.Set("User-Agent", "integration/1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	wsHeader := http.Header{"X-Forwarded-For": {"2001:db8:abcd:1234::99"}, "User-Agent": {"ws-client/1"}}
	conn, wsResp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ts.URL, "http")+"/ws", wsHeader)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	if wsResp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("ws status %d", wsResp.StatusCode)
	}
	time.Sleep(30 * time.Millisecond)
	conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))
	conn.Close()
	waitAccessLog(t, func() bool { return l.Stats().Written >= 3 })

	// /api/perf reports the counters while the log is on.
	pr, err := http.Get(ts.URL + "/api/perf")
	if err != nil {
		t.Fatal(err)
	}
	var perf struct {
		AccessLog *AccessLogStats `json:"accessLog"`
	}
	json.NewDecoder(pr.Body).Decode(&perf)
	pr.Body.Close()
	if perf.AccessLog == nil || perf.AccessLog.Written < 3 || perf.AccessLog.QueueCap != accessLogQueueSize {
		t.Errorf("/api/perf accessLog = %+v", perf.AccessLog)
	}
	l.Close()

	raw, lines := readAccessLogLines(t, set.path)
	for _, s := range []string{"203.0.113.77", "2001:db8:abcd:1234", "QUERYSECRET", "COOKIESECRET", "AUTHSECRET", "Sec-WebSocket-Key"} {
		if strings.Contains(raw, s) {
			t.Errorf("log contains %q:\n%s", s, raw)
		}
	}
	var rest, wsOpen, wsClose *accessLogLine
	for i := range lines {
		ln := &lines[i]
		switch {
		case strings.HasPrefix(ln.URI, "/api/stats"):
			rest = ln
		case ln.WS && ln.WSEvent == "":
			wsOpen = ln
		case ln.WS && ln.WSEvent == "close":
			wsClose = ln
		}
	}
	if rest == nil || rest.Status != 200 || rest.IP != "203.0.113.0/24" || rest.URI != "/api/stats?token=REDACTED" ||
		rest.UA != "integration/1" || rest.Bytes == 0 || rest.WS {
		t.Errorf("REST line: %+v", rest)
	}
	if wsOpen == nil || wsOpen.Status != 101 || wsOpen.IP != "2001:db8:abcd::/48" || wsOpen.URI != "/ws" || wsOpen.UA != "ws-client/1" {
		t.Errorf("WebSocket upgrade line: %+v", wsOpen)
	}
	if wsClose == nil || wsClose.Status != 101 || wsClose.IP != "2001:db8:abcd::/48" || wsClose.DurMS < 20 || wsClose.Bytes == 0 {
		t.Errorf("WebSocket close line: %+v", wsClose)
	}
}

// A refused WebSocket upgrade is one ws line with the refusal status.
func TestAccessLogRefusedWebSocketUpgrade(t *testing.T) {
	set := testAccessLogSettings(t)
	l := newTestAccessLogger(t, set)
	h := l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "websocket upgrade refused", http.StatusTooManyRequests)
	}))
	req := httptest.NewRequest("GET", "/ws", nil)
	req.Header.Set("Upgrade", "websocket")
	h.ServeHTTP(httptest.NewRecorder(), req)
	l.Close()
	_, lines := readAccessLogLines(t, set.path)
	if len(lines) != 1 || !lines[0].WS || lines[0].WSEvent != "" || lines[0].Status != 429 {
		t.Errorf("lines %+v", lines)
	}
}

func waitAccessLog(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met within 10 s")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A failed write or flush must not stop the log for good: bufio.Writer
// keeps its first error, so the file is dropped and reopened (#1283 review).
func TestAccessLogRecoversAfterWriteError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "access.log")
	a, err := openAccessLogFile(path, 1<<20, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	defer a.close()
	a.write([]byte("{\"ts\":\"a\"}\n"))
	a.f.Close() // the disk goes away under the writer
	if err := a.flush(); err == nil {
		t.Fatal("flush to a closed file succeeded")
	}
	if _, err := a.write([]byte("{\"ts\":\"b\"}\n")); err != nil {
		t.Fatalf("write after a failed flush: %v", err)
	}
	if err := a.flush(); err != nil {
		t.Fatalf("flush after recovery: %v", err)
	}
	b, _ := os.ReadFile(path)
	if !strings.Contains(string(b), `"ts":"b"`) {
		t.Errorf("line after the error not written: %q", b)
	}
}

// A directory that refuses the rename keeps every line in the live file,
// reports the error, and retries only every tenth of maxBytes.
func TestAccessLogFailedRenameKeepsLines(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "access.log")
	a, err := openAccessLogFile(path, 2000, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	defer a.close()
	line := []byte(`{"ts":"2026-12-11T00:00:00.000Z","n":"0123456789"}` + "\n") // 51 bytes
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o755)
	failures := 0
	for i := 0; i < 60; i++ {
		if _, err := a.write(line); err != nil {
			t.Fatalf("line %d lost: %v", i, err)
		}
		if a.takeRollErr() != nil {
			failures++
		}
	}
	a.flush()
	b, _ := os.ReadFile(path)
	if got := strings.Count(string(b), "\n"); got != 60 {
		t.Errorf("%d of 60 lines in the file", got)
	}
	// 60 lines x 51 bytes = 3060 bytes: 21 lines go past the 2000-byte
	// limit, but with one try per 200 bytes only about 6 of them try.
	if failures == 0 || failures > 8 || a.rotations.Load() != 0 {
		t.Errorf("roll failures %d, rotations %d", failures, a.rotations.Load())
	}
	os.Chmod(dir, 0o755)
	a.rollAt = 0
	if rotated, err := a.write(line); err != nil || !rotated {
		t.Errorf("roll after the directory is writable again: rotated %v, err %v", rotated, err)
	}
}

// The live file rolls once a day, on a line or on the hourly tick when idle,
// so keepDays bounds every line; its age survives a restart.
func TestAccessLogRollsDaily(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "access.log")
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	a, err := openAccessLogFile(path, 50<<20, clock)
	if err != nil {
		t.Fatal(err)
	}
	if a.rollIfOld() {
		t.Error("empty file rolled")
	}
	a.write([]byte(`{"ts":"2026-12-11T12:00:00.000Z"}` + "\n"))
	now = now.Add(23 * time.Hour)
	if a.rollIfOld() {
		t.Error("rolled before a day")
	}
	now = now.Add(time.Hour)
	if !a.rollIfOld() || a.rotations.Load() != 1 {
		t.Fatalf("idle file not rolled after a day (rotations %d)", a.rotations.Load())
	}
	a.write([]byte(`{"ts":"2026-12-12T12:00:00.000Z"}` + "\n"))
	now = now.Add(25 * time.Hour)
	if rotated, _ := a.write([]byte(`{"ts":"x"}` + "\n")); !rotated {
		t.Error("a line a day later did not roll the file")
	}
	a.close()

	// A restart reads the age of the oldest line from the file itself.
	os.WriteFile(path, []byte(`{"ts":"2026-12-01T00:00:00.000Z"}`+"\n"), 0o640)
	b, err := openAccessLogFile(path, 50<<20, clock)
	if err != nil {
		t.Fatal(err)
	}
	defer b.close()
	if !b.since.Equal(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)) || !b.rollIfOld() {
		t.Errorf("restart: since %v, not rolled", b.since)
	}
}
