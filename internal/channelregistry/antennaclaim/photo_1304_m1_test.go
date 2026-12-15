package antennaclaim

import (
	"strings"
	"testing"
)

// #1304 M1 — several photos per node: the per-node pending cap is operator
// config (default 5, at most 10), the approved default goes from 3 to 8
// (owner Q1), "make primary when approved" rides only on a submit, and
// the server and the ingestor share one photo order (primary = first).

func TestPhoto1304M1_LimitsDefaultsAndBounds(t *testing.T) {
	def := (&Config{}).PhotoLimits()
	if def.MaxPendingPerNode != 5 || def.MaxApprovedPerNode != 8 {
		t.Fatalf("defaults: pending per node %d, approved per node %d; want 5 and 8", def.MaxPendingPerNode, def.MaxApprovedPerNode)
	}
	if DefaultPhotoMaxPendingPerNode != 5 || MaxPhotoMaxPendingPerNode != 10 || MaxPhotoMaxApprovedPerNode != 10 {
		t.Fatalf("bounds: %d/%d/%d", DefaultPhotoMaxPendingPerNode, MaxPhotoMaxPendingPerNode, MaxPhotoMaxApprovedPerNode)
	}
	for v, want := range map[int]int{-1: 5, 0: 5, 1: 1, 7: 7, 10: 10, 11: 5, 1000: 5} {
		c := &Config{Photos: &PhotoConfig{MaxPendingPerNode: v}}
		if got := c.PhotoLimits().MaxPendingPerNode; got != want {
			t.Errorf("maxPendingPerNode %d → %d, want %d", v, got, want)
		}
	}
	for v, want := range map[int]int{0: 8, 1: 1, 3: 3, 10: 10, 11: 8} {
		c := &Config{Photos: &PhotoConfig{MaxApprovedPerNode: v}}
		if got := c.PhotoLimits().MaxApprovedPerNode; got != want {
			t.Errorf("maxApprovedPerNode %d → %d, want %d", v, got, want)
		}
	}
	var nilCfg *Config
	if got := nilCfg.PhotoLimits(); got != def {
		t.Errorf("nil config: %+v, want %+v", got, def)
	}
}

func TestPhoto1304M1_PrimaryOnApproveOnlyOnSubmit(t *testing.T) {
	const photo = "0123456789abcdef"
	submit := Command{RequestID: photo, Op: OpPhotoSubmit, PhotoID: photo, ClaimID: "aaaaaaaaaaaaaaaa", Photo: validPhotoFiles(), PrimaryOnApprove: true}
	if err := submit.Validate(); err != nil {
		t.Fatalf("submit with primaryOnApprove refused: %v", err)
	}
	for name, c := range map[string]Command{
		"approve": {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoApprove, PhotoID: photo, PrimaryOnApprove: true},
		"reject":  {RequestID: "bbbbbbbbbbbbbbbb", Op: OpPhotoReject, PhotoID: photo, PrimaryOnApprove: true},
		"claim": {RequestID: "aaaaaaaaaaaaaaaa", Op: OpClaim, PubKey: strings.Repeat("a", 64), Code: "7KX9QM",
			Details: &DetailsInput{StationDetails: StationDetails{Installation: "mast"}}, PrimaryOnApprove: true},
	} {
		if c.Validate() == nil {
			t.Errorf("%s: primaryOnApprove accepted", name)
		}
	}
}

func TestPhoto1304M1_PhotoOrderSQL(t *testing.T) {
	if got := PhotoOrderSQL(""); got != "position, reviewed_at, photo_id" {
		t.Errorf("PhotoOrderSQL(\"\") = %q", got)
	}
	if got := PhotoOrderSQL("p"); got != "p.position, p.reviewed_at, p.photo_id" {
		t.Errorf("PhotoOrderSQL(\"p\") = %q", got)
	}
}
