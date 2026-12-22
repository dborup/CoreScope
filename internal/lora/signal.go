package lora

// The SNR and RSSI an observer reported, read as what its radio measured
// (#1371). Ingest stores the pair through NormalizeSignal; the read-only
// server applies the same functions to rows written before that, which keep
// their raw values in SQLite.
//
// Wrapped RSSI. A companion radio sends RSSI as a signed byte: firmware
// examples/companion_radio/MyMesh.cpp, logRxRaw (PUSH_CODE_LOG_RX_DATA),
// onControlDataRecv and onRawDataRecv, all `(int8_t)(rssi)`. A reception
// below -128 dBm arrives as a whole number from 1 to 127: -137 dBm becomes
// 119. A LoRa reception is never above 0 dBm, so such a value is that byte,
// and subtracting 256 gives the dBm back. A value above 127, or one with a
// fraction, cannot come from that byte and is left as reported. A repeater
// logs RSSI with "%d" of an int (examples/simple_repeater/MyMesh.cpp, RX log
// line) and reports -137 directly; its values never fall in 1..127.
//
// SNR does not wrap: the companion sends `(int8_t)(snr * 4)`, which holds
// -32..+31.75 dB, wider than any LoRa SNR.
//
// No reading. RSSI 0 is no reading: a radio driver without RSSI returns 0
// (src/Dispatcher.h, getLastRSSI), and a received LoRa frame is never at
// 0 dBm. An SNR of 0 next to an RSSI of 0 is the same empty pair (getLastSNR
// returns 0 too). An SNR of 0 next to a real RSSI is a measured 0 dB, and an
// SNR of 0 with no RSSI at all is kept: nothing tells it apart.
//
// TX reports. An observation with direction "tx" is the observer's own
// transmission; the firmware logs no SNR or RSSI for it
// (examples/simple_repeater/MyMesh.cpp, logTx), so whatever came with it is
// not a reception measurement.

import (
	"math"
	"strings"
)

// MeasuredRSSI returns the dBm a reported RSSI stands for; ok is false when
// it is no reading.
func MeasuredRSSI(v float64) (dbm float64, ok bool) {
	switch {
	case v == 0 || math.IsNaN(v):
		return 0, false
	case v >= 1 && v <= 127 && v == math.Trunc(v):
		return v - 256, true
	}
	return v, true
}

// SNRMeasured reports whether a reported SNR is a measurement, given the RSSI
// reported with it (rssiPresent false when there was none).
func SNRMeasured(snr, rssi float64, rssiPresent bool) bool {
	if math.IsNaN(snr) {
		return false
	}
	return !(snr == 0 && rssiPresent && rssi == 0)
}

// NormalizeSignal applies both rules to a pair of optional values. It never
// writes through its arguments; a changed value comes back as a new pointer.
func NormalizeSignal(snr, rssi *float64) (*float64, *float64) {
	if snr != nil {
		var r float64
		if rssi != nil {
			r = *rssi
		}
		if !SNRMeasured(*snr, r, rssi != nil) {
			snr = nil
		}
	}
	if rssi == nil {
		return snr, nil
	}
	v, ok := MeasuredRSSI(*rssi)
	if !ok {
		return snr, nil
	}
	if v == *rssi {
		return snr, rssi
	}
	return snr, &v
}

// IsTXReport reports whether an observation's direction marks the observer's
// own transmission, in any case (the server's SQL compares lower(direction)).
func IsTXReport(direction string) bool {
	return strings.EqualFold(direction, "tx")
}

// ReceptionSignal is NormalizeSignal for an observation with its direction:
// a TX report has no reception signal.
func ReceptionSignal(direction string, snr, rssi *float64) (*float64, *float64) {
	if IsTXReport(direction) {
		return nil, nil
	}
	return NormalizeSignal(snr, rssi)
}
