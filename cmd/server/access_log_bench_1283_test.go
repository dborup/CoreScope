package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// benchRW is a reusable ResponseWriter, so the benchmark measures the
// middleware and not httptest.ResponseRecorder.
type benchRW struct{ h http.Header }

func (w *benchRW) Header() http.Header         { return w.h }
func (w *benchRW) Write(b []byte) (int, error) { return len(b), nil }
func (w *benchRW) WriteHeader(int)             {}

var benchAccessLogBody = []byte(`{"ok":true}`)

func benchAccessLogRequest() *http.Request {
	req := httptest.NewRequest("GET", "/api/nodes?limit=50&offset=100&token=abc", nil)
	req.RemoteAddr = "203.0.113.77:41234"
	req.Header.Set("User-Agent", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")
	req.Header.Set("Referer", "https://site.example/#/nodes")
	req.Header.Set("Accept-Encoding", "gzip")
	return req
}

func benchAccessLogInner() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header()
		w.Write(benchAccessLogBody)
	})
}

// BenchmarkAccessLogMiddleware (#1283, AGENTS.md rule 0) is the cost one
// request pays for the access log:
//
//	off          — the shipped default: wrap returns the handler itself.
//	on-handler   — the log on, with the queue drained by a goroutine that
//	               discards the entries: exactly the request's share (the
//	               wrapper, the clock reads, the channel send).
//	on-full      — the log on, writing to a real file. allocs/op here are
//	               process-wide, so they include the writer goroutine's
//	               masking and JSON encoding, which no request waits for.
//	               When the loop outruns the writer the overflow is dropped
//	               (reported as dropped/op), which is the back-pressure
//	               working, not a cost the handler pays.
func BenchmarkAccessLogMiddleware(b *testing.B) {
	run := func(b *testing.B, h http.Handler) {
		req := benchAccessLogRequest()
		w := &benchRW{h: http.Header{}}
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			h.ServeHTTP(w, req)
		}
	}
	b.Run("off", func(b *testing.B) {
		var l *accessLogger
		run(b, l.wrap(benchAccessLogInner()))
	})
	b.Run("on-handler", func(b *testing.B) {
		l := &accessLogger{ch: make(chan accessLogEntry, accessLogQueueSize), out: &accessLogFile{}}
		stop := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-l.ch:
				case <-stop:
					return
				}
			}
		}()
		run(b, l.wrap(benchAccessLogInner()))
		b.StopTimer()
		close(stop)
		wg.Wait()
		b.ReportMetric(float64(l.dropped.Load())/float64(b.N), "dropped/op")
	})
	b.Run("on-full", func(b *testing.B) {
		set := accessLogSettings{
			path: b.TempDir() + "/access.log", v4Bits: 24, v6Bits: 48,
			maxBytes: 50 << 20, keepDays: 14,
		}
		l, err := newAccessLogger(set, b.Logf)
		if err != nil {
			b.Fatal(err)
		}
		run(b, l.wrap(benchAccessLogInner()))
		b.StopTimer()
		l.Close()
		b.ReportMetric(float64(l.dropped.Load())/float64(b.N), "dropped/op")
	})
}

// BenchmarkAccessLogWriteLine is the writer goroutine's cost per line:
// resolve and mask the address, redact the query, encode, append.
func BenchmarkAccessLogWriteLine(b *testing.B) {
	set := accessLogSettings{
		path: b.TempDir() + "/access.log", v4Bits: 24, v6Bits: 48,
		maxBytes: 1 << 30, keepDays: 14, now: time.Now,
	}
	out, err := openAccessLogFile(set.path, set.maxBytes, time.Now)
	if err != nil {
		b.Fatal(err)
	}
	defer out.close()
	l := &accessLogger{set: set, out: out, logf: b.Logf}
	req := benchAccessLogRequest()
	e := accessLogEntry{start: time.Now(), dur: 1234 * time.Microsecond, remoteAddr: req.RemoteAddr,
		method: req.Method, host: req.Host, uri: req.RequestURI, ua: req.UserAgent(),
		referer: req.Referer(), proto: req.Proto, status: 200, bytes: 5120}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		l.write(&buf, enc, &e)
	}
}

// TestAccessLogLoad2000RPS (#1283): 2,000 requests a second through a real
// HTTP server with the log writing to a real file loses no line, and the
// test fails if the client did not actually reach that rate, so a slow
// machine cannot pass it without the proof. The default run is 2 s so it
// fits the test shards; set CORESCOPE_ACCESSLOG_LOAD_SECONDS for a longer
// proof run.
//
// Under -race (the CI shards) the target is 500 req/s (#1284 review F5):
// the race instrumentation of net/http, not the access log, caps the
// client and server at about 720 req/s on a slow 4-vCPU machine, so 2,000
// cannot be reached there. 500 still checks that the log keeps up with a
// sustained load and that its counters add up; the 2,000 req/s claim is
// proved by the run without -race.
func TestAccessLogLoad2000RPS(t *testing.T) {
	seconds := 2
	if v, err := strconv.Atoi(os.Getenv("CORESCOPE_ACCESSLOG_LOAD_SECONDS")); err == nil && v > 0 {
		seconds = v
	}
	rps := 2000
	if raceBuild {
		rps = 500
	}
	const tick = 10 * time.Millisecond
	total := rps * seconds

	set := testAccessLogSettings(t)
	set.flushEvery = time.Second
	l := newTestAccessLogger(t, set)
	body := make([]byte, 1024)
	ts := httptest.NewServer(l.wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write(body)
	})))
	defer ts.Close()
	client := &http.Client{Transport: &http.Transport{MaxIdleConns: 128, MaxIdleConnsPerHost: 128}}

	jobs := make(chan int, total)
	var failed atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < 64; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				resp, err := client.Get(ts.URL + "/api/nodes?limit=50&offset=" + strconv.Itoa(i))
				if err != nil {
					failed.Add(1)
					continue
				}
				io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
			}
		}()
	}
	// Paced by the wall clock, not by counting ticks: a Ticker drops ticks
	// when this goroutine is late, which would slow the sender, not the
	// server, and fail the rate check below for the wrong reason.
	start := time.Now()
	ticker := time.NewTicker(tick)
	for sent := 0; sent < total; {
		<-ticker.C
		due := int(float64(rps) * time.Since(start).Seconds())
		for ; sent < due && sent < total; sent++ {
			jobs <- sent
		}
	}
	ticker.Stop()
	close(jobs)
	wg.Wait()
	elapsed := time.Since(start)
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	st := l.Stats()
	reached := float64(total) / elapsed.Seconds()
	t.Logf("access log load (target %d req/s, race %v): %d requests in %v (%.0f req/s), written %d, dropped %d, lost %d, write errors %d, failed requests %d",
		rps, raceBuild, total, elapsed.Round(time.Millisecond), reached, st.Written, st.Dropped, st.Lost, st.WriteErrors, failed.Load())
	if failed.Load() != 0 {
		t.Fatalf("%d requests failed", failed.Load())
	}
	// The ticker paces the sends, so a run that keeps up takes the planned
	// time; 10% slack covers the first tick and the drain at the end.
	if reached < 0.9*float64(rps) {
		t.Errorf("reached only %.0f req/s of the %d req/s target: the run proves nothing about that rate", reached, rps)
	}
	if st.Dropped != 0 || st.Lost != 0 || st.WriteErrors != 0 || st.Written != uint64(total) {
		t.Errorf("at %d req/s: written %d of %d, dropped %d, lost %d, write errors %d", rps, st.Written, total, st.Dropped, st.Lost, st.WriteErrors)
	}
	if fi, err := os.Stat(set.path); err != nil || fi.Size() == 0 {
		t.Errorf("log file: %v", err)
	}
}
