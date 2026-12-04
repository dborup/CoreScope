package antennaclaim

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// #1017 M1 — the hardware station detail: a catalogue key, and under
// `other` a short free-text model name that always goes to an administrator
// (owner decision 4, 2026-11-29).

func TestDetails1017_HardwareValidate(t *testing.T) {
	hw := func(key, model string) DetailsInput {
		return DetailsInput{StationDetails: StationDetails{Hardware: key, HardwareModel: model}}
	}
	for name, tc := range map[string]struct {
		in   DetailsInput
		want error
	}{
		"hardware only (a hardware-only set is valid)": {hw("heltec-v3", ""), nil},
		"nRF key":                      {hw("rak-4631", ""), nil},
		"other without a model":        {hw("other", ""), nil},
		"other with a model":           {hw("other", "Heltec CT62 (SX1262)"), nil},
		"model with unicode letters":   {hw("other", "Søren's"), ErrDetailsHardwareModel},
		"model plain unicode":          {hw("other", "Ærø board v2"), nil},
		"unknown key":                  {hw("heltec-v9", ""), ErrDetailsHardware},
		"key with upper case":          {hw("Heltec-v3", ""), ErrDetailsHardware},
		"key with a space":             {hw("heltec-v3 ", ""), ErrDetailsHardware},
		"model without hardware":       {hw("", "Heltec CT62"), ErrDetailsHardwareModel},
		"model under a catalogue key":  {hw("heltec-v3", "my own"), ErrDetailsHardwareModel},
		"model with a colon (no URLs)": {hw("other", "http://x"), ErrDetailsHardwareModel},
		"model with markup":            {hw("other", "<b>x</b>"), ErrDetailsHardwareModel},
		// The contact allow-list without @ and # (review PR#1047 F4).
		"model with an at sign":         {hw("other", "CT62@home"), ErrDetailsHardwareModel},
		"model with a hash":             {hw("other", "CT62 #2"), ErrDetailsHardwareModel},
		"model with every allowed mark": {hw("other", "CT62 v2.1_a-b+c/d (x)"), nil},
		"model leading space":           {hw("other", " CT62"), ErrDetailsHardwareModel},
		"model trailing space":          {hw("other", "CT62 "), ErrDetailsHardwareModel},
		"model double space":            {hw("other", "CT62  v2"), ErrDetailsHardwareModel},
		"model newline":                 {hw("other", "CT62\nv2"), ErrDetailsHardwareModel},
		"model bidi override":           {hw("other", "CT62‮v2"), ErrDetailsHardwareModel},
		"model 32 runes":                {hw("other", strings.Repeat("ø", 32)), nil},
		"model 33 runes":                {hw("other", strings.Repeat("a", 33)), ErrDetailsHardwareModel},
		"model invalid UTF-8":           {hw("other", "a\xffb"), ErrDetailsHardwareModel},
		"hardware with the other parts": {DetailsInput{StationDetails: StationDetails{AntennaType: "omni", Hardware: "heltec-v3"}}, nil},
	} {
		if got := tc.in.Validate(); got != tc.want {
			t.Errorf("%s: Validate() = %v, want %v", name, got, tc.want)
		}
	}
	if !strings.Contains(ErrDetailsEmpty.Error(), "hardware") {
		t.Errorf("ErrDetailsEmpty %q must name hardware", ErrDetailsEmpty)
	}
}

// A retired key stays valid: an approved claim must not turn invalid when
// the flasher drops its device. Every catalogue key is accepted.
func TestDetails1017_RetiredAndEveryKeyAccepted(t *testing.T) {
	for _, e := range hardware.All() {
		d := DetailsInput{StationDetails: StationDetails{Hardware: e.Key}}
		if err := d.Validate(); err != nil {
			t.Fatalf("%s: %v", e.Key, err)
		}
	}
	orig := validHardware
	defer func() { validHardware = orig }()
	validHardware = func(k string) bool { return k == "gone-board" || orig(k) }
	if err := (DetailsInput{StationDetails: StationDetails{Hardware: "gone-board"}}).Validate(); err != nil {
		t.Fatalf("a retired key: %v", err)
	}
}

// Only an unusual gain flags details. Free text under `other` no longer
// does (#1018 owner decision of 2026-12-03, "only photos are reviewed").
func TestDetails1017_NeedsReview(t *testing.T) {
	g := 5.8
	high := 16.0
	for name, tc := range map[string]struct {
		d    DetailsInput
		want bool
	}{
		"hardware key":        {DetailsInput{StationDetails: StationDetails{Hardware: "heltec-v3", GainDBi: &g}}, false},
		"other, no model":     {DetailsInput{StationDetails: StationDetails{Hardware: "other"}}, false},
		"other with a model":  {DetailsInput{StationDetails: StationDetails{Hardware: "other", HardwareModel: "CT62"}}, false},
		"model, unusual gain": {DetailsInput{StationDetails: StationDetails{Hardware: "other", HardwareModel: "CT62", GainDBi: &high}}, true},
		"unusual gain":        {DetailsInput{StationDetails: StationDetails{GainDBi: &high}}, true},
		"nothing flagged":     {DetailsInput{StationDetails: StationDetails{AntennaType: "omni"}}, false},
	} {
		if got := DetailsNeedReview(tc.d); got != tc.want {
			t.Errorf("%s: DetailsNeedReview = %v, want %v", name, got, tc.want)
		}
	}
}

// The JSON names are part of the API.
func TestDetails1017_JSONNames(t *testing.T) {
	raw, _ := json.Marshal(StationDetails{Hardware: "other", HardwareModel: "CT62"})
	if string(raw) != `{"hardware":"other","hardwareModel":"CT62"}` {
		t.Fatalf("%s", raw)
	}
	raw, _ = json.Marshal(StationDetails{AntennaType: "omni"})
	if strings.Contains(string(raw), "hardware") {
		t.Fatalf("empty hardware fields must be omitted: %s", raw)
	}
}
