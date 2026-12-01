package antennaclaim

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

// #1017 M3 — the radio, direction and power station fields: TX power at the
// antenna port and cable loss (§5), direction and beamwidth for yagi and
// panel antennas (§6), battery capacity in Wh and solar panel watts (§7).
// Values off the grid or out of range are refused, never rounded. No EIRP
// review flag (owner decision 6 of 2026-11-29).

func f64(v float64) *float64 { return &v }
func ip(v int) *int          { return &v }

// det is a details set with the given radio/direction/power fields on top of
// a yagi antenna with every power source, so the cross-field rules hold
// unless a case changes them.
func det(mod func(*StationDetails)) DetailsInput {
	d := StationDetails{AntennaType: "yagi", Power: []string{"mains", "solar", "battery"}}
	mod(&d)
	return DetailsInput{StationDetails: d}
}

// Every bound on both sides of the edge, and the 0.1 grid.
func TestDetails1017M3_Bounds(t *testing.T) {
	for name, tc := range map[string]struct {
		mod  func(*StationDetails)
		want error
	}{
		"tx -9.0":          {func(d *StationDetails) { d.TxPowerDbm = f64(-9) }, nil},
		"tx -9.1":          {func(d *StationDetails) { d.TxPowerDbm = f64(-9.1) }, ErrDetailsTxPower},
		"tx 37.0":          {func(d *StationDetails) { d.TxPowerDbm = f64(37) }, nil},
		"tx 37.1":          {func(d *StationDetails) { d.TxPowerDbm = f64(37.1) }, ErrDetailsTxPower},
		"tx 0":             {func(d *StationDetails) { d.TxPowerDbm = f64(0) }, nil},
		"tx 27.5":          {func(d *StationDetails) { d.TxPowerDbm = f64(27.5) }, nil},
		"tx off grid":      {func(d *StationDetails) { d.TxPowerDbm = f64(27.55) }, ErrDetailsTxPower},
		"tx NaN":           {func(d *StationDetails) { d.TxPowerDbm = f64(math.NaN()) }, ErrDetailsTxPower},
		"tx +Inf":          {func(d *StationDetails) { d.TxPowerDbm = f64(math.Inf(1)) }, ErrDetailsTxPower},
		"cable 0.0":        {func(d *StationDetails) { d.CableLossDb = f64(0) }, nil},
		"cable -0.1":       {func(d *StationDetails) { d.CableLossDb = f64(-0.1) }, ErrDetailsCableLoss},
		"cable 20.0":       {func(d *StationDetails) { d.CableLossDb = f64(20) }, nil},
		"cable 20.1":       {func(d *StationDetails) { d.CableLossDb = f64(20.1) }, ErrDetailsCableLoss},
		"cable off grid":   {func(d *StationDetails) { d.CableLossDb = f64(1.25) }, ErrDetailsCableLoss},
		"cable NaN":        {func(d *StationDetails) { d.CableLossDb = f64(math.NaN()) }, ErrDetailsCableLoss},
		"azimuth 0":        {func(d *StationDetails) { d.AzimuthDeg = ip(0) }, nil},
		"azimuth -1":       {func(d *StationDetails) { d.AzimuthDeg = ip(-1) }, ErrDetailsDirection},
		"azimuth 359":      {func(d *StationDetails) { d.AzimuthDeg = ip(359) }, nil},
		"azimuth 360":      {func(d *StationDetails) { d.AzimuthDeg = ip(360) }, ErrDetailsDirection},
		"beamwidth 10":     {func(d *StationDetails) { d.AzimuthDeg, d.BeamwidthDeg = ip(90), ip(10) }, nil},
		"beamwidth 9":      {func(d *StationDetails) { d.AzimuthDeg, d.BeamwidthDeg = ip(90), ip(9) }, ErrDetailsBeamwidth},
		"beamwidth 180":    {func(d *StationDetails) { d.AzimuthDeg, d.BeamwidthDeg = ip(90), ip(180) }, nil},
		"beamwidth 181":    {func(d *StationDetails) { d.AzimuthDeg, d.BeamwidthDeg = ip(90), ip(181) }, ErrDetailsBeamwidth},
		"battery 0.1":      {func(d *StationDetails) { d.BatteryWh = f64(0.1) }, nil},
		"battery 0":        {func(d *StationDetails) { d.BatteryWh = f64(0) }, ErrDetailsBattery},
		"battery -0.1":     {func(d *StationDetails) { d.BatteryWh = f64(-0.1) }, ErrDetailsBattery},
		"battery 5000.0":   {func(d *StationDetails) { d.BatteryWh = f64(5000) }, nil},
		"battery 5000.1":   {func(d *StationDetails) { d.BatteryWh = f64(5000.1) }, ErrDetailsBattery},
		"battery 33.3":     {func(d *StationDetails) { d.BatteryWh = f64(33.3) }, nil},
		"battery off grid": {func(d *StationDetails) { d.BatteryWh = f64(33.33) }, ErrDetailsBattery},
		"battery NaN":      {func(d *StationDetails) { d.BatteryWh = f64(math.NaN()) }, ErrDetailsBattery},
		"solar 0.1":        {func(d *StationDetails) { d.SolarW = f64(0.1) }, nil},
		"solar 0":          {func(d *StationDetails) { d.SolarW = f64(0) }, ErrDetailsSolar},
		"solar 500.0":      {func(d *StationDetails) { d.SolarW = f64(500) }, nil},
		"solar 500.1":      {func(d *StationDetails) { d.SolarW = f64(500.1) }, ErrDetailsSolar},
		"solar off grid":   {func(d *StationDetails) { d.SolarW = f64(20.05) }, ErrDetailsSolar},
		"solar -Inf":       {func(d *StationDetails) { d.SolarW = f64(math.Inf(-1)) }, ErrDetailsSolar},
	} {
		if got := det(tc.mod).Validate(); got != tc.want {
			t.Errorf("%s: Validate() = %v, want %v", name, got, tc.want)
		}
	}
}

// The cross-field rules: direction and beamwidth only for yagi and panel
// (and the beamwidth needs a direction), battery only with the battery
// source, panel watts only with solar.
func TestDetails1017M3_CrossField(t *testing.T) {
	d := func(s StationDetails) DetailsInput { return DetailsInput{StationDetails: s} }
	for name, tc := range map[string]struct {
		in   DetailsInput
		want error
	}{
		"azimuth on yagi":                  {d(StationDetails{AntennaType: "yagi", AzimuthDeg: ip(135)}), nil},
		"azimuth on panel":                 {d(StationDetails{AntennaType: "panel", AzimuthDeg: ip(135)}), nil},
		"azimuth on omni":                  {d(StationDetails{AntennaType: "omni", AzimuthDeg: ip(135)}), ErrDetailsDirection},
		"azimuth on other":                 {d(StationDetails{AntennaType: "other", AzimuthDeg: ip(135)}), ErrDetailsDirection},
		"azimuth without antenna type":     {d(StationDetails{AzimuthDeg: ip(135)}), ErrDetailsDirection},
		"beamwidth with azimuth on panel":  {d(StationDetails{AntennaType: "panel", AzimuthDeg: ip(0), BeamwidthDeg: ip(90)}), nil},
		"beamwidth without azimuth":        {d(StationDetails{AntennaType: "yagi", BeamwidthDeg: ip(60)}), ErrDetailsBeamwidth},
		"beamwidth on omni with azimuth":   {d(StationDetails{AntennaType: "omni", AzimuthDeg: ip(0), BeamwidthDeg: ip(60)}), ErrDetailsDirection},
		"beamwidth alone":                  {d(StationDetails{BeamwidthDeg: ip(60)}), ErrDetailsBeamwidth},
		"battery with battery":             {d(StationDetails{Power: []string{"battery"}, BatteryWh: f64(33.3)}), nil},
		"battery with mains+battery":       {d(StationDetails{Power: []string{"mains", "battery"}, BatteryWh: f64(33.3)}), nil},
		"battery with mains only":          {d(StationDetails{Power: []string{"mains"}, BatteryWh: f64(33.3)}), ErrDetailsBattery},
		"battery with solar only":          {d(StationDetails{Power: []string{"solar"}, BatteryWh: f64(33.3)}), ErrDetailsBattery},
		"battery without power":            {d(StationDetails{BatteryWh: f64(33.3)}), ErrDetailsBattery},
		"solar with solar":                 {d(StationDetails{Power: []string{"solar"}, SolarW: f64(20)}), nil},
		"solar with battery only":          {d(StationDetails{Power: []string{"battery"}, SolarW: f64(20)}), ErrDetailsSolar},
		"solar without power":              {d(StationDetails{SolarW: f64(20)}), ErrDetailsSolar},
		"tx and cable need no other field": {d(StationDetails{TxPowerDbm: f64(27), CableLossDb: f64(1.5)}), nil},
		"cable alone":                      {d(StationDetails{CableLossDb: f64(1.5)}), nil},
	} {
		if got := tc.in.Validate(); got != tc.want {
			t.Errorf("%s: Validate() = %v, want %v", name, got, tc.want)
		}
	}
}

// Each new field alone makes a non-empty set (where its cross-field rule
// lets it stand alone), and ErrDetailsEmpty names them.
func TestDetails1017M3_EmptyCheck(t *testing.T) {
	for name, in := range map[string]DetailsInput{
		"tx":    {StationDetails: StationDetails{TxPowerDbm: f64(0)}},
		"cable": {StationDetails: StationDetails{CableLossDb: f64(0)}},
	} {
		if err := in.Validate(); err != nil {
			t.Errorf("%s alone: %v", name, err)
		}
	}
	// A lone azimuth, beamwidth, battery or solar is not "empty": it fails
	// its own cross-field rule, which says what is missing.
	for name, tc := range map[string]struct {
		in   DetailsInput
		want error
	}{
		"azimuth":   {DetailsInput{StationDetails: StationDetails{AzimuthDeg: ip(0)}}, ErrDetailsDirection},
		"beamwidth": {DetailsInput{StationDetails: StationDetails{BeamwidthDeg: ip(60)}}, ErrDetailsBeamwidth},
		"battery":   {DetailsInput{StationDetails: StationDetails{BatteryWh: f64(1)}}, ErrDetailsBattery},
		"solar":     {DetailsInput{StationDetails: StationDetails{SolarW: f64(1)}}, ErrDetailsSolar},
	} {
		if got := tc.in.Validate(); got != tc.want {
			t.Errorf("%s alone: %v, want %v", name, got, tc.want)
		}
	}
	for _, w := range []string{"txPowerDbm", "cableLossDb", "azimuthDeg", "beamwidthDeg", "batteryWh", "solarW"} {
		if !strings.Contains(ErrDetailsEmpty.Error(), w) {
			t.Errorf("ErrDetailsEmpty %q must name %s", ErrDetailsEmpty, w)
		}
	}
}

// No EIRP flag (owner decision 6): the highest stated EIRP the bounds allow
// (37 dBm at the port, no cable loss, a 15 dBi antenna inside the usual gain
// range = 52 dBm) does not flag the claim for review.
func TestDetails1017M3_NoEIRPReview(t *testing.T) {
	g := ReviewGainAbove
	in := det(func(d *StationDetails) {
		d.TxPowerDbm, d.CableLossDb, d.GainDBi = f64(MaxTxPowerDbm), f64(0), &g
		d.AzimuthDeg, d.BeamwidthDeg, d.BatteryWh, d.SolarW = ip(0), ip(10), f64(MaxBatteryWh), f64(MaxSolarW)
	})
	if err := in.Validate(); err != nil {
		t.Fatal(err)
	}
	if DetailsNeedReview(in) {
		t.Fatal("a high EIRP must not flag the claim (owner decision 6: no EIRP flag)")
	}
}

// Integers are integers: a fractional direction or beamwidth is a decode
// error (refused, never rounded); a JSON round trip keeps every value.
func TestDetails1017M3_JSON(t *testing.T) {
	for _, body := range []string{`{"azimuthDeg":12.5}`, `{"beamwidthDeg":60.5}`, `{"azimuthDeg":"12"}`} {
		var d DetailsInput
		if err := json.Unmarshal([]byte(body), &d); err == nil {
			t.Errorf("%s decoded to %+v, want an error", body, d)
		}
	}
	in := det(func(d *StationDetails) {
		d.TxPowerDbm, d.CableLossDb = f64(-9), f64(0)
		d.AzimuthDeg, d.BeamwidthDeg, d.BatteryWh, d.SolarW = ip(0), ip(180), f64(0.1), f64(500)
	})
	b, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"txPowerDbm":-9`, `"cableLossDb":0`, `"azimuthDeg":0`, `"beamwidthDeg":180`, `"batteryWh":0.1`, `"solarW":500`} {
		if !strings.Contains(string(b), want) {
			t.Errorf("JSON %s lacks %s (a zero must not be omitted)", b, want)
		}
	}
	var back DetailsInput
	if err := json.Unmarshal(b, &back); err != nil || back.Validate() != nil || *back.AzimuthDeg != 0 || *back.CableLossDb != 0 {
		t.Fatalf("round trip %+v: %v", back, err)
	}
}
