package main

// #1284 review round: lost-line accounting (F1), userinfo (F3), several
// clientIPHeader lines (F4) and a shutdown that does not wait for a gzip
// (F6).

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// failingWriter stands in for a full disk: while fail is set every write
// fails without writing a byte.
type failingWriter struct {
	w    io.Writer
	fail *atomic.Bool
}

func (f failingWriter) Write(p []byte) (int, error) {
	if f.fail.Load() {
		return 0, syscall.ENOSPC
	}
	return f.w.Write(p)
}

func failingSink(fail *atomic.Bool) func(*os.File) io.Writer {
	return func(f *os.File) io.Writer { return failingWriter{w: f, fail: fail} }
}

func countLines(t *testing.T, path string) uint64 {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return uint64(bytes.Count(b, []byte("\n")))
}

// F1: a line counts as written only once it reached the file. Lines that a
// failed flush discarded from the buffer are lost, not written, and every
// recorded line is in exactly one of written, dropped or lost.
func TestAccessLogFailingWriterCountsLost(t *testing.T) {
	var fail atomic.Bool
	fail.Store(true)
	set := testAccessLogSettings(t)
	set.sink = failingSink(&fail)
	l := newTestAccessLogger(t, set)
	h := l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	send := func(n int) {
		for i := 0; i < n; i++ {
			req := httptest.NewRequest("GET", "/api/nodes?limit=50", nil)
			req.RemoteAddr = "203.0.113.7:4000"
			h.ServeHTTP(httptest.NewRecorder(), req)
		}
	}

	// The disk is full: 2,000 lines, more than the 64 KB buffer holds, so
	// both the buffer's own flush and the flush tick fail.
	send(2000)
	waitAccessLog(t, func() bool { st := l.Stats(); return st.Lost+st.Dropped == 2000 })
	st := l.Stats()
	if st.Written != 0 || st.Lost == 0 || st.WriteErrors == 0 {
		t.Fatalf("full disk: written %d, lost %d, dropped %d, writeErrors %d; want written 0 and the lines lost",
			st.Written, st.Lost, st.Dropped, st.WriteErrors)
	}
	if n := countLines(t, set.path); n != 0 {
		t.Fatalf("full disk: %d lines in the file", n)
	}

	// The disk recovers: the log reopens and the new lines are written.
	fail.Store(false)
	send(300)
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	st = l.Stats()
	if st.Written+st.Lost+st.Dropped != 2300 {
		t.Errorf("written %d + lost %d + dropped %d != 2300 recorded", st.Written, st.Lost, st.Dropped)
	}
	if st.Written != 300 {
		t.Errorf("after recovery: written %d, want 300", st.Written)
	}
	if n := countLines(t, set.path); n != st.Written {
		t.Errorf("file has %d lines, written says %d", n, st.Written)
	}
}

// F1 at the file level: written follows the flushes exactly, also when the
// buffer fills up mid-stream and for a line longer than the buffer, and a
// failed flush moves what was pending to lost.
func TestAccessLogFileCountsWrittenAtFlush(t *testing.T) {
	var fail atomic.Bool
	path := filepath.Join(t.TempDir(), "access.log")
	a, err := openAccessLogFileWith(path, 1<<30, time.Now, failingSink(&fail))
	if err != nil {
		t.Fatal(err)
	}
	defer a.close()
	line := []byte(`{"ts":"x","pad":"` + strings.Repeat("p", 980) + `"}` + "\n") // 1,000 bytes
	for i := 0; i < 200; i++ {                                                   // 200 KB: three buffer flushes on the way
		if _, err := a.write(line); err != nil {
			t.Fatal(err)
		}
		if got := a.written.Load() + a.pending; got != uint64(i+1) {
			t.Fatalf("after line %d: written %d + pending %d", i+1, a.written.Load(), a.pending)
		}
	}
	if a.written.Load() == 0 || a.written.Load() == 200 {
		t.Errorf("written %d: the full buffer should have flushed some, not all", a.written.Load())
	}
	if err := a.flush(); err != nil || a.written.Load() != 200 || countLines(t, path) != 200 {
		t.Fatalf("flush: err %v, written %d, %d lines in the file", err, a.written.Load(), countLines(t, path))
	}

	// A line longer than the buffer goes straight to the file.
	long := []byte(`{"pad":"` + strings.Repeat("l", accessLogBufSize+100) + `"}` + "\n")
	if _, err := a.write(long); err != nil || a.written.Load() != 201 || a.pending != 0 {
		t.Fatalf("long line: err %v, written %d, pending %d", err, a.written.Load(), a.pending)
	}

	// Ten buffered lines, then the flush fails: ten lost, none written.
	for i := 0; i < 10; i++ {
		a.write(line)
	}
	fail.Store(true)
	if err := a.flush(); err == nil {
		t.Fatal("flush to a full disk succeeded")
	}
	if a.written.Load() != 201 || a.lost.Load() != 10 || a.pending != 0 {
		t.Errorf("failed flush: written %d, lost %d, pending %d; want 201, 10, 0", a.written.Load(), a.lost.Load(), a.pending)
	}
	// A long line that fails is lost too.
	if _, err := a.write(long); err == nil || a.lost.Load() != 11 {
		t.Errorf("long line to a full disk: err %v, lost %d", err, a.lost.Load())
	}
	if n := countLines(t, path); n != a.written.Load() {
		t.Errorf("file has %d lines, written says %d", n, a.written.Load())
	}
}

// F1 against a real full disk, where there is one (/dev/full is Linux).
func TestAccessLogDevFull(t *testing.T) {
	if _, err := os.Stat("/dev/full"); err != nil {
		t.Skip("no /dev/full here")
	}
	a, err := openAccessLogFile("/dev/full", 1<<30, time.Now)
	if err != nil {
		t.Skipf("cannot open /dev/full: %v", err)
	}
	defer a.close()
	for i := 0; i < 1000; i++ {
		a.write([]byte(`{"ts":"2026-12-11T00:00:00.000Z","uri":"/api/nodes?limit=50&offset=100"}` + "\n"))
	}
	a.flush()
	if a.written.Load() != 0 || a.lost.Load() != 1000 {
		t.Errorf("/dev/full: written %d, lost %d; want 0, 1000", a.written.Load(), a.lost.Load())
	}
}

// F3: the userinfo of an absolute URL never reaches the log.
func TestAccessLogStripsUserinfo(t *testing.T) {
	cases := []struct{ in, want string }{
		{"/api/nodes?limit=5", "/api/nodes?limit=5"},
		{"http://user:pass@host.example/x", "http://host.example/x"},
		{"https://user@host.example", "https://host.example"},
		{"HTTP://a:b@c@host.example:8080/p?q=1", "HTTP://host.example:8080/p?q=1"},
		{"http://u:p@[2001:db8::1]:80/", "http://[2001:db8::1]:80/"},
		{"http://host.example/p@x", "http://host.example/p@x"},
		{"http://host.example?x=a@b", "http://host.example?x=a@b"},
		{"http://host.example#a@b", "http://host.example#a@b"},
		{"/go?to=http://u:p@evil.example/", "/go?to=http://u:p@evil.example/"}, // a query value, not the target
		{"1http://u:p@host/", "1http://u:p@host/"},                             // not a scheme
		{"", ""},
	}
	for _, c := range cases {
		if got := stripUserinfo(c.in); got != c.want {
			t.Errorf("stripUserinfo(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if n := testing.AllocsPerRun(100, func() { stripUserinfo("/api/nodes?limit=5&offset=10") }); n != 0 {
		t.Errorf("stripUserinfo allocates %v times on a plain path", n)
	}

	// Through the middleware: an absolute-form request target and a Referer.
	set := testAccessLogSettings(t)
	l := newTestAccessLogger(t, set)
	req := httptest.NewRequest("GET", "http://user:s3cr3tpw@host.example/api/nodes?token=abc&limit=5", nil)
	req.RequestURI = "http://user:s3cr3tpw@host.example/api/nodes?token=abc&limit=5"
	req.Header.Set("Referer", "https://ref:r3fpw@site.example/#/nodes")
	l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {})).ServeHTTP(httptest.NewRecorder(), req)
	l.Close()
	raw, lines := readAccessLogLines(t, set.path)
	if len(lines) != 1 {
		t.Fatalf("%d lines", len(lines))
	}
	if strings.Contains(raw, "s3cr3tpw") || strings.Contains(raw, "r3fpw") || strings.Contains(raw, "user:") {
		t.Errorf("userinfo in the log: %s", raw)
	}
	if lines[0].URI != "http://host.example/api/nodes?token=REDACTED&limit=5" || lines[0].Referer != "https://site.example/#/nodes" {
		t.Errorf("uri %q, referer %q", lines[0].URI, lines[0].Referer)
	}
}

// F4: clientIPHeader sent as several lines. A trusted proxy that appends
// its line keeps the client's own lines before it, so only the last line
// is believed; from an untrusted peer none is.
func TestAccessLogClientIPHeaderLastLine(t *testing.T) {
	set := testAccessLogSettings(t)
	set.clientIPHeader = "Cf-Connecting-Ip"
	set.trusted = parseCIDRListQuiet([]string{"10.0.0.0/8"})
	l := newTestAccessLogger(t, set)
	h := l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	for _, remote := range []string{"10.1.1.1:5000", "192.0.2.50:5000"} {
		req := httptest.NewRequest("GET", "/api/stats", nil)
		req.RemoteAddr = remote
		req.Header.Add("CF-Connecting-IP", "198.51.100.66") // the client's spoof
		req.Header.Add("CF-Connecting-IP", "203.0.113.5")   // what the proxy appended
		h.ServeHTTP(httptest.NewRecorder(), req)
	}
	l.Close()
	_, lines := readAccessLogLines(t, set.path)
	if len(lines) != 2 {
		t.Fatalf("%d lines", len(lines))
	}
	if lines[0].IP != "203.0.113.0/24" {
		t.Errorf("trusted proxy, two header lines: ip %q, want the last line's 203.0.113.0/24", lines[0].IP)
	}
	if lines[1].IP != "192.0.2.0/24" {
		t.Errorf("untrusted peer, two header lines: ip %q, want the peer's 192.0.2.0/24", lines[1].IP)
	}
	if got := lastHeader([]string{"a", "b"}); got != "b" || lastHeader(nil) != "" {
		t.Errorf("lastHeader: %q", got)
	}
}

// F6: Close does not wait for a gzip in progress. It cancels it, the
// cancel is not counted as an error, and the rolled file is kept for the
// next start.
func TestAccessLogCloseCancelsGzip(t *testing.T) {
	set := testAccessLogSettings(t)
	rolled := set.path + ".20261210T000000.000Z"
	if err := os.WriteFile(rolled, []byte("{}\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	var once sync.Once
	set.gzip = func(src string, mtime time.Time, stop <-chan struct{}) error {
		once.Do(func() { close(started) })
		select {
		case <-stop:
			return errAccessLogClosing
		case <-time.After(time.Minute): // a 1 GB file on a slow disk
			return gzipAccessLogFile(src, mtime, stop)
		}
	}
	l, err := newAccessLogger(set, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	<-started
	t0 := time.Now()
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d > 5*time.Second {
		t.Errorf("Close waited %v for the gzip", d)
	}
	if st := l.Stats(); st.WriteErrors != 0 {
		t.Errorf("a cancelled gzip counted as %d write errors", st.WriteErrors)
	}
	if _, err := os.Stat(rolled); err != nil {
		t.Errorf("rolled file gone after a cancelled gzip: %v", err)
	}
}

// F6, the real gzip: once stop is closed it gives up within one read and
// leaves the source as it was, with no .gz or .gz.tmp behind.
func TestAccessLogGzipStopsWhenClosing(t *testing.T) {
	src := filepath.Join(t.TempDir(), "access.log.20261210T000000.000Z")
	body := bytes.Repeat([]byte(`{"ts":"2026-12-10T00:00:00.000Z","uri":"/api/nodes"}`+"\n"), 20000) // ~1 MB
	if err := os.WriteFile(src, body, 0o640); err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	close(stop)
	if err := gzipAccessLogFile(src, time.Now(), stop); !errors.Is(err, errAccessLogClosing) {
		t.Fatalf("gzip after stop: err %v, want errAccessLogClosing", err)
	}
	if b, err := os.ReadFile(src); err != nil || !bytes.Equal(b, body) {
		t.Errorf("source changed or gone: %v", err)
	}
	for _, suffix := range []string{".gz", ".gz.tmp"} {
		if _, err := os.Stat(src + suffix); !os.IsNotExist(err) {
			t.Errorf("%s left behind: %v", suffix, err)
		}
	}
	// With stop open it still compresses.
	if err := gzipAccessLogFile(src, time.Now(), make(chan struct{})); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(src + ".gz"); err != nil {
		t.Error(err)
	}
}

// N1 (#1284 review): the two write paths that lose a line because the file
// cannot be (re)opened. Removing the log's directory makes every open fail,
// for root too, while a file that is still open keeps taking writes.

// write after the file was dropped, when reopening it fails: the line is lost.
func TestAccessLogFileReopenFailureCountsLost(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	path := filepath.Join(dir, "access.log")
	a, err := openAccessLogFile(path, 1<<30, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.close(); err != nil || a.f != nil {
		t.Fatalf("close: err %v, f %v", err, a.f)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := a.write([]byte(`{"ts":"x"}` + "\n")); err == nil {
		t.Fatal("write with no directory to reopen the file in succeeded")
	}
	if a.lost.Load() != 1 || a.written.Load() != 0 || a.pending != 0 {
		t.Errorf("failed reopen: lost %d, written %d, pending %d; want 1, 0, 0", a.lost.Load(), a.written.Load(), a.pending)
	}
}

// A roll whose rename fails and whose reopen of the old file fails too: the
// buffered line still reached the file, the line that triggered the roll is
// lost.
func TestAccessLogFileRollReopenFailureCountsLost(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	path := filepath.Join(dir, "access.log")
	a, err := openAccessLogFile(path, 100, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	defer a.close()
	line := []byte(`{"ts":"x","pad":"` + strings.Repeat("p", 40) + `"}` + "\n") // 60 bytes
	if _, err := a.write(line); err != nil || a.pending != 1 {
		t.Fatalf("first line: err %v, pending %d", err, a.pending)
	}
	// The open file still takes the flush; the rename and the reopen fail.
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	rotated, err := a.write(line) // 120 bytes > 100: rolls first
	if err == nil || rotated {
		t.Fatalf("roll without a directory: rotated %v, err %v; want a failed roll", rotated, err)
	}
	if a.f != nil {
		t.Fatal("the file is still open after a failed reopen")
	}
	if a.written.Load() != 1 || a.lost.Load() != 1 || a.pending != 0 || a.rotations.Load() != 0 {
		t.Errorf("failed roll: written %d, lost %d, pending %d, rotations %d; want 1, 1, 0, 0",
			a.written.Load(), a.lost.Load(), a.pending, a.rotations.Load())
	}
}
