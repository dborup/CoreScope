package main

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"
)

// lock2130RFStore is the #2130 fixture at fixed times: 2,000
// transmissions, 10 observations each, two every 5 minutes from 2026-12-01
// (two first seen in the same second, so only the hash tells them apart).
// Every observer has an IATA code, so a region naming them all selects every
// observation. SNR and RSSI are multiples of 0.5, so every sum of them is
// exact and does not depend on the order it is taken in.
func lock2130RFStore(tb testing.TB) *lock2130Builder {
	tb.Helper()
	b := newLock2130Builder(tb)
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < 2000; i++ {
		b.addTx(base.Add(time.Duration(i/2)*5*time.Minute), 10)
	}
	for _, id := range b.observers {
		if _, err := b.s.db.conn.Exec("INSERT INTO observers (id, name, iata) VALUES (?, ?, 'RFA')", id, id); err != nil {
			tb.Fatal(err)
		}
	}
	b.s.loaded = true
	b.s.backgroundLoadDone.Store(true)
	return b
}

// rfJSON is computeAnalyticsRF's answer as JSON values, without
// scatterData: that is a sample taken in walk order, which differs between
// the two walks compared here.
func rfJSON(tb testing.TB, s *PacketStore, region string) map[string]interface{} {
	tb.Helper()
	raw, err := json.Marshal(s.computeAnalyticsRF(region, "", TimeWindow{}))
	if err != nil {
		tb.Fatal(err)
	}
	var out map[string]interface{}
	if err := json.Unmarshal(raw, &out); err != nil {
		tb.Fatal(err)
	}
	delete(out, "scatterData")
	return out
}

// #2130: the RF answer is unchanged by copying the transmissions under the
// lock and walking the copy outside it. The reference is the same store's
// answer from the regional walk with a region that names every observer: it
// reads the store under the lock (byObserver, byTxID) and never the copy,
// and on this fixture it counts the same observations. Both are computed on
// this machine, so floats are compared exactly too, on any CPU.
func TestAnalyticsRFUnchanged2130(t *testing.T) {
	s := lock2130RFStore(t).s
	got, want := rfJSON(t, s, ""), rfJSON(t, s, "RFA")
	if want["totalAllPackets"] != float64(20000) || want["totalTransmissions"] != float64(2000) {
		t.Fatalf("the regional reference did not select every observation: %v / %v", want["totalAllPackets"], want["totalTransmissions"])
	}
	for k, w := range want {
		if !reflect.DeepEqual(got[k], w) {
			t.Errorf("RF %s: copied walk %v, locked walk %v", k, got[k], w)
		}
	}
	if len(got) != len(want) {
		t.Errorf("RF has %d fields, the reference %d", len(got), len(want))
	}
}

// #2130: transmissions without observations (legacy rows) are counted from
// the transmission's own SNR, RSSI and first_seen, which only the copied walk
// reads. Four of them, one hour apart, with distinct values.
func TestAnalyticsRFLegacyTxs2130(t *testing.T) {
	b := newLock2130Builder(t)
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	snr := []float64{-7.5, 2, 6.5, -1}
	rssi := []float64{-101, -92.5, -118, -87}
	for i := range snr {
		tx := b.addTx(base.Add(time.Duration(i)*time.Hour), 0)
		tx.SNR, tx.RSSI = &snr[i], &rssi[i]
	}
	got := rfJSON(t, b.s, "")
	stats := func(k string) map[string]interface{} { m, _ := got[k].(map[string]interface{}); return m }
	for _, c := range []struct {
		field string
		got   interface{}
		want  float64
	}{
		{"snr.min", stats("snr")["min"], -7.5}, {"snr.max", stats("snr")["max"], 6.5},
		{"snr.median", stats("snr")["median"], 2}, {"snr.avg", stats("snr")["avg"], 0},
		{"rssi.min", stats("rssi")["min"], -118}, {"rssi.max", stats("rssi")["max"], -87},
		{"rssi.median", stats("rssi")["median"], -92.5},
		{"totalPackets", got["totalPackets"], 4}, {"totalAllPackets", got["totalAllPackets"], 4},
		{"totalTransmissions", got["totalTransmissions"], 4}, {"timeSpanHours", got["timeSpanHours"], 3},
	} {
		if c.got != c.want {
			t.Errorf("RF %s = %v, want %v", c.field, c.got, c.want)
		}
	}
	if hours, _ := got["packetsPerHour"].([]interface{}); len(hours) != 4 {
		t.Errorf("packetsPerHour %v, want one entry per hour", got["packetsPerHour"])
	}
}

// #2130: a writer that asks for the store's lock during the RF analytics
// pass (recomputed every 5 minutes) gets it long before the pass is done.
// Asserts on the share of the pass the writer waited (best of three), not
// on a time limit: master held the lock for the whole pass, sort included.
func TestAnalyticsRFLetsWriterIn2130(t *testing.T) {
	s, _ := lock2130Store(t, 4000, 20)
	best := 1.0
	var seen writerWait
	for i := 0; i < 3; i++ {
		h := probeLockHold(s, func() { s.computeAnalyticsRF("", "", TimeWindow{}) })
		if share := float64(h.maxWait) / float64(h.total); share < best {
			best, seen = share, h
		}
	}
	t.Logf("longest writer wait %v of a %v pass (%.1f %%)", seen.maxWait, seen.total, 100*best)
	if best > 1.0/3 {
		t.Fatalf("a writer waited %.0f %% of the RF pass for the store lock (%v of %v)", 100*best, seen.maxWait, seen.total)
	}
}
