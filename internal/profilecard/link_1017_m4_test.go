package profilecard

import (
	"bytes"
	"testing"
)

// #1017 M4 — the profile response gained Link and each endpoint's Radio.
// The share card does not render them: a card, and its alt text, of a
// response with them is byte for byte the card of the same response
// without them, in both themes.
func TestCard1017M4_LinkAndRadioDoNotChangeTheCard(t *testing.T) {
	az, bw, pat := 90, 60, -20.0
	for _, base := range []TerrainProfileResponse{fxClear(), fxBlocked(), fxMixed(), fxTown("full")} {
		with := base
		with.Link = &TerrainLink{LossDb: 142.3, Model: "delta-bullington-p526-v1", SensitivityDbm: -130, EnvironmentLossDb: 25,
			MarginABDb: -12.5, MarginBADb: 4.5}
		with.A.Radio = &EndpointRadio{TxPowerDbm: 30, GainDBi: 8, CableLossDb: 1.5, AzimuthDeg: &az, BeamwidthDeg: &bw,
			BeamwidthAssumed: true, PatternDb: &pat, Source: "owner"}
		with.B.Radio = &EndpointRadio{TxPowerDbm: 22, GainDBi: 3, Source: "operator"}
		names := [2]string{"Hill Repeater", "Harbour Mast"}
		for _, dark := range []bool{false, true} {
			want, err := Render(base, names, DefaultPalette(dark), Options{})
			if err != nil {
				t.Fatal(err)
			}
			got, err := Render(with, names, DefaultPalette(dark), Options{})
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("dark=%v: the card changed with Link/Radio set (%d vs %d bytes)", dark, len(got), len(want))
			}
		}
		if a, b := AltText(base, names, Options{}, 400), AltText(with, names, Options{}, 400); a != b {
			t.Fatalf("alt text changed:\n%s\n%s", a, b)
		}
	}
}
