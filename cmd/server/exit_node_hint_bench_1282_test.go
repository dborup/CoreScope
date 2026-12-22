package main

import (
	"fmt"
	"net/http/httptest"
	"testing"
	"time"
)

// #1282 M1a perf proof: the ingest hook, the evaluation of a synthetic
// production-sized week, and GET /api/observers with the hint applied.

// eh1282SynthID is observer i's id; first bytes are spread over 0..199.
func eh1282SynthID(i int) string { return fmt.Sprintf("%02x%062x", i%256, i+1) }

// eh1282SynthTx builds a transmission with its decoded payload already
// parsed, so the setup does not spend its time in json.Unmarshal.
func eh1282SynthTx(pt int, decoded map[string]interface{}, at time.Time, observers ...string) *StoreTx {
	tx := eh1282Tx(pt, "", at, observers...)
	tx.parsedDecoded = decoded
	tx.decodedOnce.Do(func() {})
	return tx
}

// eh1282SynthWeek feeds a week shaped like the #1282 measurement: obsN
// observers present every hour, 20 of them exits logging in to 43
// destinations, 25K ANON_REQ and 70K REQ, each heard by another observer.
func eh1282SynthWeek(c *exitHintCounter, obsN int) {
	const hours, exits, dests, anonN, reqN = 168, 20, 43, 25000, 70000
	ids := make([]string, obsN)
	for i := range ids {
		ids[i] = eh1282SynthID(i)
	}
	at := func(k, n int) time.Time {
		return eh1282Now.Add(-time.Duration(k*hours*3600/n) * time.Second)
	}
	for h := 0; h < hours; h++ {
		t := eh1282Now.Add(-time.Duration(h) * time.Hour)
		for _, id := range ids {
			c.observe(eh1282SynthTx(4, nil, t, id), 0)
		}
	}
	for k := 0; k < anonN; k++ {
		e := k % exits
		d := map[string]interface{}{"srcPubKey": ids[e], "destHash": fmt.Sprintf("%02x", 0x10+(k%dests))}
		eh1282Feed(c, eh1282SynthTx(PayloadANON_REQ, d, at(k, anonN), ids[e], ids[(e+1)%obsN]))
	}
	for k := 0; k < reqN; k++ {
		src := ids[k%obsN][:2]
		d := map[string]interface{}{"srcHash": src, "destHash": fmt.Sprintf("%02x", 0x10+(k%dests))}
		eh1282Feed(c, eh1282SynthTx(PayloadREQ, d, at(k, reqN), ids[(k+1)%obsN]))
	}
}

// The assertion: a production-sized week evaluates in < 50 ms (scaled
// under -race) and stays under every per-bucket cap.
func TestExitNodeHintEvaluatePerf1282(t *testing.T) {
	c := eh1282Counter(t)
	eh1282SynthWeek(c, 200)
	st := c.stats()
	if st.Dropped != 0 {
		t.Fatalf("a cap was hit on a normal week: %+v", st)
	}
	if st.Buckets != 168 || st.Present != 200*168 {
		t.Fatalf("stats %+v", st)
	}
	budget := 50 * time.Millisecond
	if raceBuild {
		budget *= 10
	}
	best := time.Hour
	var snap *exitHintSnapshot
	for i := 0; i < 3; i++ {
		start := time.Now()
		snap = c.evaluate()
		if d := time.Since(start); d < best {
			best = d
		}
	}
	t.Logf("evaluate: best of 3 = %v (budget %v); entries %d", best, budget, st.Entries)
	if best > budget {
		t.Fatalf("evaluate took %v, budget %v", best, budget)
	}
	m := snap.byObserver[eh1282SynthID(0)]
	if len(snap.byObserver) != 200 || m.logins == 0 || m.sessionDests != 43 || m.sessionReq == 0 || m.activeHours != 24 {
		t.Fatalf("observers %d, exit 0: %+v", len(snap.byObserver), m)
	}
}

// BenchmarkExitHintObserve is the ingest hook per observation: a plain
// packet (presence only), and a REQ / ANON_REQ heard by another observer.
func BenchmarkExitHintObserve(b *testing.B) {
	cases := []struct {
		name string
		pt   int
		d    map[string]interface{}
	}{
		{"advert", 4, nil},
		{"req", PayloadREQ, map[string]interface{}{"srcHash": "ab", "destHash": "11"}},
		{"anon_req", PayloadANON_REQ, map[string]interface{}{"srcPubKey": eh1282Exit, "destHash": "11"}},
	}
	for _, tc := range cases {
		b.Run(tc.name, func(b *testing.B) {
			c := eh1282Counter(b)
			txs := make([]*StoreTx, 1024)
			for i := range txs {
				txs[i] = eh1282SynthTx(tc.pt, tc.d, eh1282Now.Add(-time.Duration(i)*time.Minute), eh1282Other, eh1282SynthID(i))
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				c.observe(txs[i%len(txs)], i&1)
			}
		})
	}
}

func BenchmarkExitHintEvaluate(b *testing.B) {
	c := eh1282Counter(b)
	eh1282SynthWeek(c, 200)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c.evaluate()
	}
}

// BenchmarkObserversHandlerExitHint is GET /api/observers rebuilt on every
// request with 200 companion observers and a filled counter (hint=on),
// against the same list with the hint off.
func BenchmarkObserversHandlerExitHint(b *testing.B) {
	for _, on := range []bool{false, true} {
		b.Run(fmt.Sprintf("hint=%v", on), func(b *testing.B) {
			db := setupTestDB(b)
			seedObservers1017(b, db, 200)
			for i := 0; i < 200; i++ {
				if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES (?, ?, 'companion', '2026-11-28T10:00:00Z', '2026-01-01T00:00:00Z', 1)`,
					fmt.Sprintf("%064x", i+1), fmt.Sprintf("n%d", i)); err != nil {
					b.Fatal(err)
				}
			}
			cfg := &Config{Port: 3000}
			srv := NewServer(db, cfg, NewHub())
			srv.store = NewPacketStore(db, nil)
			srv.store.exitHint = nil
			if on {
				c := eh1282Counter(b)
				eh1282SynthWeek(c, 200)
				c.ttl = time.Hour // the snapshot is cached, as in production
				srv.store.exitHint = c
			} else {
				cfg.ExitNodeHint = &ExitNodeHintConfig{}
			}
			req := httptest.NewRequest("GET", "/api/observers?bench=1", nil)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				w := httptest.NewRecorder()
				srv.handleObservers(w, req)
				if w.Code != 200 {
					b.Fatalf("status %d", w.Code)
				}
			}
		})
	}
}
