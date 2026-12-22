package lora

import (
	"math"
	"testing"
)

// #1397 M5: the firmware's packet score (RadioLibWrappers.cpp,
// packetScoreInt) and its inversion.

func TestSNRThresholdMatchesFirmware1397(t *testing.T) {
	want := map[int]float64{7: -7.5, 8: -10, 9: -12.5, 10: -15, 11: -17.5, 12: -20}
	for sf := 5; sf <= 13; sf++ {
		got, ok := SNRThreshold(sf)
		w, has := want[sf]
		if ok != has || got != w {
			t.Errorf("SNRThreshold(%d) = %v, %v; want %v, %v", sf, got, ok, w, has)
		}
	}
}

// Cases worked by hand from packetScoreInt: (snr - threshold[sf]) / 10 x
// (1 - len / 256), clamped to [0, 1]; 0 below the threshold and for sf < 7.
func TestPacketScoreMatchesFirmware1397(t *testing.T) {
	cases := []struct {
		snr  float64
		sf   int
		plen int
		want float64
	}{
		{0, 8, 56, 0.78125},       // (0+10)/10 x 200/256
		{-5, 10, 128, 0.5},        // (-5+15)/10 x 0.5
		{-2.5, 8, 64, 0.5625},     // 0.75 x 0.75
		{-7.5, 7, 30, 0},          // at the threshold
		{-12, 8, 40, 0},           // below the threshold
		{5, 8, 0, 1},              // 1.5, clamped
		{3, 6, 40, 0},             // sf < 7
		{-19, 12, 192, 0.025},     // (1/10) x 0.25
		{-11, 9, 255, 0.15 / 256}, // the longest frame
	}
	for _, c := range cases {
		if got := PacketScore(c.snr, c.sf, c.plen); math.Abs(got-c.want) > 1e-12 {
			t.Errorf("PacketScore(%v, %d, %d) = %v, want %v", c.snr, c.sf, c.plen, got, c.want)
		}
	}
}

// Every unclamped firmware score, reported as (int)(score*1000) like the
// firmware's RX log, inverts to the threshold of the SF it was scored at:
// within the truncation's 10 x 0.001 / penalty dB, and never below it.
func TestInferThresholdInvertsPacketScore1397(t *testing.T) {
	n := 0
	for sf := 7; sf <= 12; sf++ {
		thr, _ := SNRThreshold(sf)
		for _, plen := range []int{12, 40, 56, 100, 160, 200, 243} {
			pen := LengthPenalty(plen)
			for snr := -22.0; snr <= 12; snr += 0.25 {
				score := math.Trunc(PacketScore(snr, sf, plen) * 1000)
				got, ok := InferThreshold(snr, score, plen)
				if score <= 0 || score >= 1000 {
					if ok {
						t.Fatalf("sf %d len %d snr %v: clamped score %v inverted", sf, plen, snr, score)
					}
					continue
				}
				if !ok {
					t.Fatalf("sf %d len %d snr %v score %v: not inverted", sf, plen, snr, score)
				}
				if got < thr-1e-9 || got > thr+0.01/pen+1e-9 {
					t.Fatalf("sf %d len %d snr %v score %v: threshold %v, want %v (+%v)", sf, plen, snr, score, got, thr, 0.01/pen)
				}
				n++
			}
		}
	}
	if n < 1000 {
		t.Fatalf("only %d cases inverted", n)
	}
}

// The M0 finding: an LR11x0 radio on an SF8 network scores as if at SF10
// (RadioLibWrapper::packetScore assumes sf=10), so its observations invert
// to -15 dB, not the network's -10.
func TestInferThresholdShowsSF10Bias1397(t *testing.T) {
	for _, snr := range []float64{-11, -8.5, -6, -3} {
		score := math.Trunc(PacketScore(snr, 10, 60) * 1000) // the biased radio
		got, ok := InferThreshold(snr, score, 60)
		if !ok || math.Abs(got+15) > 0.02 {
			t.Errorf("snr %v: inferred %v, %v; want about -15", snr, got, ok)
		}
		fair := math.Trunc(PacketScore(snr, 8, 60) * 1000) // an SX1262 at SF8
		if got, ok := InferThreshold(snr, fair, 60); snr > -10 && (!ok || math.Abs(got+10) > 0.02) {
			t.Errorf("snr %v: inferred %v, %v; want about -10", snr, got, ok)
		}
	}
}

func TestInferThresholdRejects1397(t *testing.T) {
	cases := []struct {
		name  string
		snr   float64
		score float64
		plen  int
	}{
		{"score 0 (clamped)", -3, 0, 50},
		{"score 1000 (clamped)", 8, 1000, 50},
		{"negative score", -3, -5, 50},
		{"penalty 0.0469 (len 244)", -3, 20, 244},
		{"penalty 0 (len 256)", -3, 20, 256},
		{"negative length", -3, 500, -1},
		{"NaN snr", math.NaN(), 500, 50},
		{"Inf score", -3, math.Inf(1), 50},
	}
	for _, c := range cases {
		if got, ok := InferThreshold(c.snr, c.score, c.plen); ok {
			t.Errorf("%s: inverted to %v", c.name, got)
		}
	}
	// len 243 is the longest frame whose penalty (13/256) is above 0.05.
	if _, ok := InferThreshold(-3, 20, 243); !ok {
		t.Error("len 243 rejected")
	}
}
