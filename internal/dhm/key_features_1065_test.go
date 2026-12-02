package dhm

import (
	"strings"
	"testing"
)

// #1065 (#1080 review N1, N2): KeyFeatures is the startup line's list of
// what is off without map.datafordeler.apiKey. The test in cmd/server loops
// over the list, so it cannot see the list itself shrink: this pins every
// entry. Profile sharing (/p and its card) is off too, because the terrain
// profiler it is served from is nil without the key.
func TestKeyFeatures1065_PinsEveryEntry(t *testing.T) {
	want := []string{
		"the DHM overlays",
		"the terrain profile",
		"profile sharing",
		"the predicted reach from DHM",
		"colour by elevation",
		"the orthophoto",
		"the building classification",
	}
	if got := strings.Join(KeyFeatures, "|"); got != strings.Join(want, "|") {
		t.Fatalf("KeyFeatures = %q, want %q", KeyFeatures, want)
	}
}
