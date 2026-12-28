package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"testing"
	"time"
)

// #1548 load. Every one of the 256 × 256 (sender, receiver) pairs in the
// 7-day window, 32 hours of 2048 pairs, and 2000 nodes. logins: "quarter"
// gives 512 of each hour's pairs a login in that hour (the cap per hour);
// "all" gives every pair one, 512 an hour over the 128 hours before the
// requests. rate is listRequestersFromPerDay: at 0 every pair can name.
func req1548Full(b *testing.B, rate float64, logins string) (*Server, http.Handler) {
	s, h := requestServer(b, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 7, rate, 0}})
	requestProof1335(s.store, eh1282Now.Add(-8*24*time.Hour))
	for i := range 2000 {
		requestNode(b, s.db, eh1282SynthID(i), "node", "repeater")
	}
	c := s.store.exitHint
	for pair := range 256 * 256 {
		at := eh1282Now.Add(-time.Duration(pair/exitHintMaxReqPairs) * time.Hour)
		dest := fmt.Sprintf("%02x", pair>>8)
		switch {
		case logins == "all":
			req1548Login(c, eh1282SynthID(pair), dest, eh1282Now.Add(-time.Duration(33+pair/exitHintMaxAnonSenders)*time.Hour))
		case pair%exitHintMaxReqPairs < exitHintMaxAnonSenders:
			req1548Login(c, eh1282SynthID(pair), dest, at)
		}
		tx := eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", pair&0xff), dest), at, eh1282Other)
		tx.RawHex = "1122"
		eh1282Feed(c, tx)
	}
	return s, h
}

var req1548Loads = []struct {
	name   string
	rate   float64
	logins string
}{{"rate100-quarter", 100, "quarter"}, {"rate0-quarter", 0, "quarter"}, {"rate0-all", 0, "all"}}

// Cold builds of the shared request snapshot through the node page, which
// exists before and after #1548, plus the heap it keeps for its 30 s.
func BenchmarkRequestSnapshot1548(b *testing.B) {
	for _, load := range req1548Loads {
		b.Run(load.name, func(b *testing.B) {
			s, h := req1548Full(b, load.rate, load.logins)
			c := s.store.exitHint
			requestGET(b, h, requestTarget, 200)
			var before, after runtime.MemStats
			c.requests.Store(nil)
			runtime.GC()
			runtime.ReadMemStats(&before)
			requestGET(b, h, requestTarget, 200)
			runtime.GC()
			runtime.ReadMemStats(&after)
			retained := float64(int64(after.HeapAlloc) - int64(before.HeapAlloc))
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				c.requests.Store(nil)
				requestGET(b, h, requestTarget, 200)
			}
			b.ReportMetric(retained, "snapshot-B")
		})
	}
}

// The per-request part of GET /api/analytics/requests on a warm snapshot:
// visibility, names and the two capped tables.
func BenchmarkRequestAnalyticsWarm1548(b *testing.B) {
	for _, load := range req1548Loads {
		b.Run(load.name, func(b *testing.B) {
			_, h := req1548Full(b, load.rate, load.logins)
			var size int
			get := func() {
				w := httptest.NewRecorder()
				h.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/requests", nil))
				if w.Code != 200 {
					b.Fatal(w.Code)
				}
				size = w.Body.Len()
			}
			get()
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				get()
			}
			b.ReportMetric(float64(size), "body-B")
		})
	}
}
