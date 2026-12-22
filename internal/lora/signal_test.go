package lora

import (
	"math"
	"testing"
)

// #1371: the one rule for an observer's reported SNR and RSSI.

func fp(v float64) *float64 { return &v }

func eqPtr(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func TestMeasuredRSSI1371(t *testing.T) {
	cases := []struct {
		in   float64
		want float64
		ok   bool
	}{
		{-60, -60, true},   // ordinary negative
		{-128, -128, true}, // the lowest a signed byte holds unwrapped
		{-137, -137, true}, // a radio reporting below -128 directly (repeater log, %d)
		{119, -137, true},  // companion byte: (int8_t)(-137) = 119
		{127, -129, true},  // (int8_t)(-129) = 127
		{1, -255, true},    // the int8 range is the whole rule; no floor
		{0, 0, false},      // no reading
		{128, 128, true},   // cannot come from a signed byte: left as reported
		{200, 200, true},
		{119.5, 119.5, true}, // a byte is a whole number: left as reported
		{-0.5, -0.5, true},
	}
	for _, c := range cases {
		got, ok := MeasuredRSSI(c.in)
		if ok != c.ok || (ok && got != c.want) {
			t.Errorf("MeasuredRSSI(%v) = %v, %v; want %v, %v", c.in, got, ok, c.want, c.ok)
		}
	}
	if _, ok := MeasuredRSSI(math.NaN()); ok {
		t.Error("MeasuredRSSI(NaN) is a reading")
	}
}

func TestNormalizeSignal1371(t *testing.T) {
	cases := []struct {
		name              string
		snr, rssi         *float64
		wantSNR, wantRSSI *float64
	}{
		{"plain", fp(7.25), fp(-92), fp(7.25), fp(-92)},
		{"wrapped", fp(-12.5), fp(119), fp(-12.5), fp(-137)},
		{"zero SNR with a real RSSI is a measurement", fp(0), fp(-101), fp(0), fp(-101)},
		{"zero SNR with a wrapped RSSI is a measurement", fp(0), fp(125), fp(0), fp(-131)},
		{"0/0 is no reading", fp(0), fp(0), nil, nil},
		{"RSSI 0 with a real SNR", fp(-4.5), fp(0), fp(-4.5), nil},
		{"zero SNR without RSSI is kept", fp(0), nil, fp(0), nil},
		{"SNR without RSSI", fp(3), nil, fp(3), nil},
		{"RSSI without SNR", nil, fp(-80), nil, fp(-80)},
		{"RSSI 0 without SNR", nil, fp(0), nil, nil},
		{"nothing", nil, nil, nil, nil},
		{"NaN SNR", fp(math.NaN()), fp(-80), nil, fp(-80)},
	}
	for _, c := range cases {
		var inSNR, inRSSI float64
		if c.snr != nil {
			inSNR = *c.snr
		}
		if c.rssi != nil {
			inRSSI = *c.rssi
		}
		s, r := NormalizeSignal(c.snr, c.rssi)
		if !eqPtr(s, c.wantSNR) || !eqPtr(r, c.wantRSSI) {
			t.Errorf("%s: NormalizeSignal = %v, %v; want %v, %v", c.name, deref(s), deref(r), deref(c.wantSNR), deref(c.wantRSSI))
		}
		// The inputs are not written through.
		if c.snr != nil && !(*c.snr == inSNR || (math.IsNaN(*c.snr) && math.IsNaN(inSNR))) {
			t.Errorf("%s: snr argument changed to %v", c.name, *c.snr)
		}
		if c.rssi != nil && *c.rssi != inRSSI {
			t.Errorf("%s: rssi argument changed to %v", c.name, *c.rssi)
		}
		// A changed value is a new pointer, never the caller's.
		if r != nil && c.rssi != nil && r == c.rssi && *r != inRSSI {
			t.Errorf("%s: returned the caller's rssi pointer with a new value", c.name)
		}
	}
}

func TestIsTXReport1371(t *testing.T) {
	for _, d := range []string{"tx", "TX", "Tx"} {
		if !IsTXReport(d) {
			t.Errorf("IsTXReport(%q) = false", d)
		}
	}
	for _, d := range []string{"", "rx", "RX", "txx", " tx"} {
		if IsTXReport(d) {
			t.Errorf("IsTXReport(%q) = true", d)
		}
	}
}

func TestReceptionSignal1371(t *testing.T) {
	s, r := ReceptionSignal("tx", fp(5), fp(-70))
	if s != nil || r != nil {
		t.Errorf("a TX report kept %v, %v", deref(s), deref(r))
	}
	s, r = ReceptionSignal("rx", fp(0), fp(119))
	if !eqPtr(s, fp(0)) || !eqPtr(r, fp(-137)) {
		t.Errorf("rx = %v, %v", deref(s), deref(r))
	}
	s, r = ReceptionSignal("", fp(0), fp(0))
	if s != nil || r != nil {
		t.Errorf("0/0 without direction = %v, %v", deref(s), deref(r))
	}
}

func deref(p *float64) interface{} {
	if p == nil {
		return nil
	}
	return *p
}

// The per-observation cost at ingest: one call per InsertTransmission.
func BenchmarkReceptionSignal1371(b *testing.B) {
	pairs := [][2]*float64{{fp(-7.5), fp(-92)}, {fp(-14), fp(119)}, {fp(0), fp(0)}, {fp(3), nil}}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		p := pairs[i&3]
		ReceptionSignal("rx", p[0], p[1])
	}
}
