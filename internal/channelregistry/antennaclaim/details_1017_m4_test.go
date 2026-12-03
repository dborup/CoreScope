package antennaclaim

import "testing"

// #1017 M4 (M3 review nit 1, owner decision 2026-12-01): Go's bounds are the
// SQL CHECKs' bounds, exactly. A value a hair outside a bound — 37.0000000005
// dBm — used to pass Validate on a 1e-9 slack, answer 202, and then fail the
// ingestor's INSERT. Every bound parses to an exact float64, so the range
// test needs no slack; the 0.1 grid keeps its float tolerance.
func TestDetails1017M4_BoundsAreExact(t *testing.T) {
	const eps = 5e-10
	for name, tc := range map[string]struct {
		mod  func(*StationDetails)
		want error
	}{
		"tx above 37":         {func(d *StationDetails) { d.TxPowerDbm = f64(MaxTxPowerDbm + eps) }, ErrDetailsTxPower},
		"tx below -9":         {func(d *StationDetails) { d.TxPowerDbm = f64(MinTxPowerDbm - eps) }, ErrDetailsTxPower},
		"cable above 20":      {func(d *StationDetails) { d.CableLossDb = f64(MaxCableLossDb + eps) }, ErrDetailsCableLoss},
		"cable below 0":       {func(d *StationDetails) { d.CableLossDb = f64(-eps) }, ErrDetailsCableLoss},
		"battery above 5000":  {func(d *StationDetails) { d.BatteryWh = f64(MaxBatteryWh + eps*1000) }, ErrDetailsBattery},
		"solar above 500":     {func(d *StationDetails) { d.SolarW = f64(MaxSolarW + eps*100) }, ErrDetailsSolar},
		"gain above 20":       {func(d *StationDetails) { d.GainDBi = f64(MaxGainDBi + eps) }, ErrDetailsGain},
		"gain below -5":       {func(d *StationDetails) { d.GainDBi = f64(MinGainDBi - eps) }, ErrDetailsGain},
		"tx 37 exactly":       {func(d *StationDetails) { d.TxPowerDbm = f64(37) }, nil},
		"tx -9 exactly":       {func(d *StationDetails) { d.TxPowerDbm = f64(-9) }, nil},
		"cable 0 exactly":     {func(d *StationDetails) { d.CableLossDb = f64(0) }, nil},
		"cable 20 exactly":    {func(d *StationDetails) { d.CableLossDb = f64(20) }, nil},
		"battery 0.1":         {func(d *StationDetails) { d.BatteryWh = f64(0.1) }, nil},
		"battery 5000":        {func(d *StationDetails) { d.BatteryWh = f64(5000) }, nil},
		"solar 500":           {func(d *StationDetails) { d.SolarW = f64(500) }, nil},
		"gain -5 and 20 ends": {func(d *StationDetails) { d.GainDBi = f64(-5) }, nil},
		"gain 20":             {func(d *StationDetails) { d.GainDBi = f64(20) }, nil},
		"tx 0.7 (float grid)": {func(d *StationDetails) { d.TxPowerDbm = f64(0.7) }, nil},
	} {
		if got := det(tc.mod).Validate(); got != tc.want {
			t.Errorf("%s: Validate() = %v, want %v", name, got, tc.want)
		}
	}
}
