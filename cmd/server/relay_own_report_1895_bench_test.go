package main

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// #1895 perf proof: the relay passes over 100K transmissions with 20
// observations each (2M observations), 2,000 repeaters with unique 2-byte
// prefixes, 50 observers that are no node and 20 repeaters that also observe
// and report their own transmissions (one own report per transmission, its
// own hop not indexed, as the ingestor stores it). byPathHop holds the
// display paths and byNode the resolved hops, as after a load. Each
// reporter also has about 27K receptions among its observations, which the
// node page's own-report lookup walks past.
const (
	own95BenchNodes     = 2000
	own95BenchTx        = 100000
	own95BenchObs       = 20
	own95BenchReporters = 20
)

var (
	own95BenchOnce  sync.Once
	own95BenchStore *PacketStore
	own95BenchKeys  []string
)

func own95BenchFixture(b *testing.B) (*PacketStore, []string) {
	b.Helper()
	own95BenchOnce.Do(func() {
		db := setupTestDB(b)
		s := NewPacketStore(db, nil)
		keys := make([]string, own95BenchNodes)
		seen := time.Now().UTC().Format(time.RFC3339)
		if _, err := db.conn.Exec("BEGIN"); err != nil {
			b.Fatal(err)
		}
		for i := range keys {
			keys[i] = fmt.Sprintf("%04x", i*32+1) + strings.Repeat("ab", 30)
			if _, err := db.conn.Exec("INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, 'repeater', ?)", keys[i], fmt.Sprintf("Node %d", i), seen); err != nil {
				b.Fatal(err)
			}
		}
		if _, err := db.conn.Exec("COMMIT"); err != nil {
			b.Fatal(err)
		}
		hop := func(k string) string { return `"` + strings.ToUpper(k[:4]) + `"` }
		base := time.Now().UTC().Add(-20 * time.Hour)
		obsID := 0
		for t := 0; t < own95BenchTx; t++ {
			origin := keys[t%own95BenchNodes]
			pt, rt := []int{PayloadADVERT, PayloadGRP_TXT, PayloadTXT_MSG}[t%3], RouteFlood
			if t%7 == 0 {
				rt = RouteDirect
			}
			field := "srcPubKey"
			if pt == PayloadADVERT {
				field = "pubKey"
			}
			ts := base.Add(time.Duration(t) * 600 * time.Millisecond).Format(time.RFC3339)
			tx := &StoreTx{ID: t + 1, Hash: fmt.Sprintf("own95b%06d", t), FirstSeen: ts, LatestSeen: ts, RawHex: strings.Repeat("AB", 40),
				PayloadType: &pt, RouteType: &rt, DecodedJSON: `{"` + field + `":"` + origin + `"}`}
			s.addToByNode(tx, origin)
			for k := 0; k < own95BenchObs; k++ {
				n := k % 5
				hops := make([]string, n)
				for h := range hops {
					relay := keys[(t+k*7+h*13+1)%own95BenchNodes]
					hops[h] = hop(relay)
					s.addToByNode(tx, relay) // the resolved hops
				}
				// 70 receiving observers: 50 that are no node and the 20
				// reporters, which also report what they hear.
				observer, dir := fmt.Sprintf("obs%02d", (t+k)%70), "rx"
				if (t+k)%70 >= 50 {
					observer = strings.ToUpper(keys[(t+k)%70-50])
				}
				if k == 0 { // a repeater's report of its own transmission
					self := keys[t%own95BenchReporters]
					observer, dir = strings.ToUpper(self), "tx"
					hops = append(hops, hop(self)) // own hop: null in resolved_path
				}
				snr, rssi := float64(k)-5, float64(-100+k)
				obsID++
				o := &StoreObs{ID: obsID, TransmissionID: tx.ID, ObserverID: observer, ObserverName: observer, Direction: dir,
					SNR: &snr, RSSI: &rssi, PathJSON: "[" + strings.Join(hops, ",") + "]", Timestamp: ts}
				tx.Observations = append(tx.Observations, o)
				s.byObserver[observer] = append(s.byObserver[observer], o)
				s.byObsID[o.ID] = o
			}
			pickBestObservation(tx)
			tx.ObservationCount = len(tx.Observations)
			addTxToPathHopIndex(s.byPathHop, tx)
			s.packets = append(s.packets, tx)
			s.byHash[tx.Hash], s.byTxID[tx.ID] = tx, tx
			s.byPayloadType[pt] = append(s.byPayloadType[pt], tx)
		}
		s.loaded = true
		s.backgroundLoadDone.Store(true)
		own95BenchStore, own95BenchKeys = s, keys
	})
	return own95BenchStore, own95BenchKeys
}

// own95WriterWait measures how long a writer (ingest) waits for s.mu while
// run holds the read lock: it asks for the write lock once run has started
// and returns the longest wait seen over the calls.
func own95WriterWait(s *PacketStore, run func()) time.Duration {
	started := make(chan struct{})
	waited := make(chan time.Duration)
	go func() {
		<-started
		time.Sleep(200 * time.Microsecond)
		t0 := time.Now()
		s.mu.Lock()
		w := time.Since(t0)
		s.mu.Unlock()
		waited <- w
	}()
	close(started)
	run()
	return <-waited
}

// BenchmarkRelaySnapshot100K_1895 is the bulk pass (node list, Areas,
// Airtime, Moments): the recomputer runs it every 5 minutes.
func BenchmarkRelaySnapshot100K_1895(b *testing.B) {
	s, keys := own95BenchFixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	var worst time.Duration
	for i := 0; i < b.N; i++ {
		var snap *repeaterRelaySnapshot
		if w := own95WriterWait(s, func() { snap = s.computeRepeaterRelaySnapshot(24) }); w > worst {
			worst = w
		}
		if snap.info[keys[1]].RelayCount24h == 0 {
			b.Fatal("no relay evidence")
		}
	}
	b.ReportMetric(float64(worst.Microseconds())/1000, "max-writer-wait-ms")
	b.ReportMetric(float64(s.computeRepeaterRelayInfoMap(24)[keys[0]].RelayCount24h), "reporter-relays-24h")
}

// BenchmarkRelayNodeSelfReporter100K_1895 is one node page for a repeater
// that reports itself: 100K/20 own reports among its observations.
func BenchmarkRelayNodeSelfReporter100K_1895(b *testing.B) {
	s, keys := own95BenchFixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	var info RepeaterRelayInfo
	for i := 0; i < b.N; i++ {
		info = s.GetRepeaterRelayInfo(keys[0], 24)
	}
	b.ReportMetric(float64(info.RelayCount24h), "relays-24h")
}

// BenchmarkRelayNodeOther100K_1895 is one node page for a repeater that
// does not observe: the own-report lookup only compares observer IDs.
func BenchmarkRelayNodeOther100K_1895(b *testing.B) {
	s, keys := own95BenchFixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	var info RepeaterRelayInfo
	for i := 0; i < b.N; i++ {
		info = s.GetRepeaterRelayInfo(keys[500], 24)
	}
	b.ReportMetric(float64(info.RelayCount24h), "relays-24h")
}
