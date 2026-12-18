package lora

// The MeshCore packet score (#1397). Firmware src/helpers/radiolib/
// RadioLibWrappers.cpp, packetScoreInt:
//
//	score = clamp((snr - snr_threshold[sf - 7]) / 10 x (1 - len / 256), 0, 1)
//
// with 0 below the threshold and for sf < 7. len is the whole received frame
// (Dispatcher::checkRecv passes recvRaw's length). The firmware logs and
// observers report it as (int)(score * 1000), truncated.
//
// The radios whose wrapper does not override packetScore (LR1110, LR1121,
// LR2021: RadioLibWrapper::packetScore) score as if at SF10, whatever SF the
// radio runs (fixed upstream by meshcore-dev/MeshCore#4125).

import "math"

// snrThreshold is the firmware's snr_threshold[] for SF7..SF12, in dB.
var snrThreshold = [...]float64{-7.5, -10, -12.5, -15, -17.5, -20}

// DefaultSF is the spreading factor of the EU MeshCore preset (869.6 MHz,
// BW 62.5 kHz, SF 8, CR 4/5).
const DefaultSF = 8

// MinInferPenalty is the smallest length penalty InferThreshold accepts:
// below it a score step of 0.001 moves the inferred threshold by more than
// 0.2 dB.
const MinInferPenalty = 0.05

// SNRThreshold returns the minimum SNR the firmware assumes for sf, and
// false for an sf outside 7..12.
func SNRThreshold(sf int) (float64, bool) {
	if sf < 7 || sf > 12 {
		return 0, false
	}
	return snrThreshold[sf-7], true
}

// LengthPenalty is packetScoreInt's collision penalty, 1 - len / 256.
func LengthPenalty(packetLen int) float64 {
	return 1 - float64(packetLen)/256
}

// PacketScore is packetScoreInt: the score (0..1) of a frame of packetLen
// bytes received at snr dB by a radio scoring at sf.
func PacketScore(snr float64, sf, packetLen int) float64 {
	thr, ok := SNRThreshold(sf)
	if !ok || snr < thr {
		return 0
	}
	return max(0, min(1, (snr-thr)/10*LengthPenalty(packetLen)))
}

// InferThreshold solves the score formula for the threshold the reporting
// radio used: snr - 10 x (score1000 / 1000) / penalty. It reports false when
// the score was clamped (0 or 1000 and beyond), the penalty is at most
// MinInferPenalty, or an input is not finite. With the firmware's truncated
// score the result is at most 0.01 / penalty dB above the true threshold; an
// SNR the observer reports rounded (the firmware's RX log prints it as a
// whole number) moves it by as much as that rounding. A median over many
// observations still tells SF8 (-10 dB) from SF10 (-15 dB) apart.
func InferThreshold(snr, score1000 float64, packetLen int) (float64, bool) {
	pen := LengthPenalty(packetLen)
	if packetLen < 0 || pen <= MinInferPenalty || !(score1000 > 0 && score1000 < 1000) ||
		math.IsNaN(snr) || math.IsInf(snr, 0) {
		return 0, false
	}
	return snr - 10*(score1000/1000)/pen, true
}
