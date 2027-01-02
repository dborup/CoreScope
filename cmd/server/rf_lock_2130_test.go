package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"
)

// rfGolden2130 is the sha256 of the JSON of computeAnalyticsRF("", "", {})
// on lock2130RFStore, as master computed it before #2130 moved its walk
// outside the store lock.
const rfGolden2130 = "6c9398092dde74a4b79ca67d0bcaf46cda98c083caf176f645fc4ec7b61cd3fd"

// lock2130RFStore is the #2130 fixture at fixed times, so the RF answer
// (which reads no clock) is the same in every run: 2,000 transmissions, 10
// observations each, one every 5 minutes from 2026-12-01.
func lock2130RFStore(tb testing.TB) *PacketStore {
	tb.Helper()
	b := newLock2130Builder(tb)
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < 2000; i++ {
		b.addTx(base.Add(time.Duration(i)*5*time.Minute), 10)
	}
	b.s.loaded = true
	b.s.backgroundLoadDone.Store(true)
	return b.s
}

// #2130: the RF analytics answer is unchanged, value for value, by copying
// the transmissions under the lock and walking them outside it.
func TestAnalyticsRFUnchanged2130(t *testing.T) {
	s := lock2130RFStore(t)
	out, err := json.Marshal(s.computeAnalyticsRF("", "", TimeWindow{}))
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(out)
	if got := hex.EncodeToString(sum[:]); got != rfGolden2130 {
		t.Fatalf("RF analytics changed: sha256 %s, want %s", got, rfGolden2130)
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
