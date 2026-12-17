package antennaclaim

import (
	"math"
	"testing"
)

// #1302 M2: the hardware catalogue's kits (hardware/gen) must only carry a
// battery and a panel an owner could save. ValidBatteryWh and ValidSolarW
// are the bounds Validate applies, exported so the generator reuses them
// instead of copying 0.1–5000 Wh and 0.1–500 W.
func TestDetails1302_BatteryAndSolarBounds(t *testing.T) {
	for _, tc := range []struct {
		v           float64
		battery, pv bool
	}{
		{0.1, true, true},
		{48.2, true, true},
		{500, true, true},
		{5000, true, false},
		{0, false, false},
		{0.05, false, false},
		{-1, false, false},
		{48.25, false, false}, // off the 0.1 grid: refused, never rounded
		{500.1, true, false},
		{5000.1, false, false},
		{math.NaN(), false, false},
		{math.Inf(1), false, false},
	} {
		if got := ValidBatteryWh(tc.v); got != tc.battery {
			t.Errorf("ValidBatteryWh(%v) = %v, want %v", tc.v, got, tc.battery)
		}
		if got := ValidSolarW(tc.v); got != tc.pv {
			t.Errorf("ValidSolarW(%v) = %v, want %v", tc.v, got, tc.pv)
		}
	}
	// Validate agrees with them: the same value passes or fails both.
	for _, v := range []float64{0.1, 48.2, 500, 500.1, 5000, 5000.1, 0.05} {
		if got := det(func(d *StationDetails) { d.BatteryWh = f64(v) }).Validate() == nil; got != ValidBatteryWh(v) {
			t.Errorf("battery %v: Validate ok %v, ValidBatteryWh %v", v, got, ValidBatteryWh(v))
		}
		if got := det(func(d *StationDetails) { d.SolarW = f64(v) }).Validate() == nil; got != ValidSolarW(v) {
			t.Errorf("solar %v: Validate ok %v, ValidSolarW %v", v, got, ValidSolarW(v))
		}
	}
}
