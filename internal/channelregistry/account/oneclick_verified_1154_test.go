package account

import (
	"strings"
	"testing"
)

// #1154 M3 — accounts.oneClickVerified: the switch (off by default, read
// from its exact key only) and waitSeconds (default 180; a value outside
// 60–900 is the default, the accounts section's rule).

func TestOneClickVerifiedConfig1154(t *testing.T) {
	var nilCfg *Config
	if nilCfg.OneClickVerifiedOn() || (&Config{}).OneClickVerifiedOn() {
		t.Fatal("one-click verified must be off by default")
	}
	if got := nilCfg.OneClickVerifiedWaitSeconds(); got != 180 || DefaultOneClickWaitSeconds != 180 {
		t.Fatalf("nil config wait %d, want 180", got)
	}
	c := &Config{OneClickVerified: &OneClickVerifiedConfig{Enabled: true, WaitSeconds: 300}}
	c.ApplyGates(func(path ...string) bool { return strings.Join(path, ".") == "accounts.oneClickVerified.enabled" })
	if !c.OneClickVerifiedOn() || c.Requested() || c.CompanionSignInOn() {
		t.Fatalf("gates: oneClickVerified %v, accounts %v, companionSignIn %v", c.OneClickVerifiedOn(), c.Requested(), c.CompanionSignInOn())
	}
	if got := c.OneClickVerifiedWaitSeconds(); got != 300 {
		t.Fatalf("ApplyGates lost waitSeconds: %d", got)
	}
	// A variant spelling or a missing key never switches it on: the gate,
	// not the decoded field, decides (#884).
	c.ApplyGates(func(path ...string) bool { return false })
	if c.OneClickVerifiedOn() {
		t.Fatal("the gate did not switch it off")
	}
	if got := c.OneClickVerifiedWaitSeconds(); got != 300 {
		t.Fatalf("switching it off lost waitSeconds: %d", got)
	}
}

func TestOneClickVerifiedWaitBounds1154(t *testing.T) {
	for in, want := range map[int]int{
		0: 180, -1: 180, 1: 180, 59: 180, 60: 60, 61: 61, 180: 180, 899: 899, 900: 900, 901: 180, 100000: 180,
	} {
		c := &Config{OneClickVerified: &OneClickVerifiedConfig{WaitSeconds: in}}
		if got := c.OneClickVerifiedWaitSeconds(); got != want {
			t.Errorf("waitSeconds %d → %d, want %d", in, got, want)
		}
	}
	if got := (&Config{}).OneClickVerifiedWaitSeconds(); got != 180 {
		t.Errorf("unset section → %d, want 180", got)
	}
}
