package main

import (
	"fmt"
	"math"
	"testing"
)

// #1742: the firmware reports its packet score as a whole number 0..1000
// ((int)(score * 1000)). Ingest stores only such a value; anything else is
// stored as no score. Rows an older ingestor wrote with decimals or text
// still load.

func TestInsertObservationScore1742(t *testing.T) {
	for _, c := range []struct {
		name string
		in   *float64
		want interface{} // int64, or nil for NULL
	}{
		{"whole", ptrFloat(28), int64(28)},
		{"whole as real", ptrFloat(500.0), int64(500)},
		{"zero", ptrFloat(0), int64(0)},
		{"max", ptrFloat(1000), int64(1000)},
		{"fraction 3.5", ptrFloat(3.5), nil},
		{"fraction 0.028", ptrFloat(0.028), nil},
		{"negative", ptrFloat(-1), nil},
		{"above 1000", ptrFloat(1001), nil},
		{"very large", ptrFloat(1e30), nil},
		{"NaN", ptrFloat(math.NaN()), nil},
		{"none", nil, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := newTestStore(t)
			if _, err := s.InsertTransmission(&PacketData{
				RawHex: "AABB", Timestamp: "2025-01-01T00:00:00Z", Hash: "score1742",
				PathJSON: "[]", Score: c.in,
			}); err != nil {
				t.Fatal(err)
			}
			var got interface{}
			var typ string
			if err := s.db.QueryRow("SELECT score, typeof(score) FROM observations").Scan(&got, &typ); err != nil {
				t.Fatal(err)
			}
			if got != c.want {
				t.Errorf("stored score %#v (%s), want %#v", got, typ, c.want)
			}
		})
	}
}

// The daily observer summary reads observations.score with the same rule as
// the server: a row with a text score no longer fails the pass, and a
// fraction or an out-of-range value is not a score.
func TestObserverDailyStoredScore1742(t *testing.T) {
	const day = "2026-12-14"
	f := newODFixture(t)
	a := f.observer(odKeyA)
	for i, score := range []any{3.5, 0.028, "abc", 1e30, int64(math.MaxInt64), -5.0, nil, 500.0} {
		f.obs(fmt.Sprintf("%sT10:%02d:00Z", day, i), a, -5.0, score, 40)
	}
	var n int
	if err := f.s.db.QueryRow(`SELECT COUNT(*) FROM observations WHERE typeof(score) IN ('real', 'text')`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 4 {
		t.Fatalf("setup: %d rows with a REAL or TEXT score, want 4", n)
	}
	res, err := f.s.RunObserverDaily(t.Context(), ndNow, odSF8)
	if err != nil {
		t.Fatalf("RunObserverDaily: %v", err)
	}
	if res.Rows != 1 {
		t.Fatalf("result %+v, want 1 row", res)
	}
	r := f.rows()[day+" "+odKeyA]
	// Only 500 is a score: one scored, at -5 dB (low SNR), and invertible.
	if r.observations != 8 || r.scored != 1 || r.snrCount != 8 || r.lowSNR != 1 || r.lowSNR1000 != 0 || r.thrCount != 1 {
		t.Errorf("row %+v, want 8 observations, 1 scored, 8 SNRs, 1 low SNR, 0 of them 1000, 1 threshold", r)
	}
}
