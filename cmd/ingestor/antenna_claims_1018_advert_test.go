package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1018 owner decision of 2026-12-03, "only photos are reviewed, on both
// claim paths": on the code-in-name (advert) path a free-text hardware model
// under `other` no longer holds a proven claim for review on its own. It
// follows autoApproveDetails like any other details claim. The switches stay
// off by default, a plausibility flag (needs_review) still holds a claim,
// clear-only is unchanged, the policy is applied at proof time only, and
// photos always wait.

// modelClaim sets details with a free-text hardware model under `other`,
// next to the usual details (public contact included).
func modelClaim(c *antennaclaim.Command) {
	setDetails(c)
	c.Details.Hardware = "other"
	c.Details.HardwareModel = "Heltec CT62"
}

func bothOn() *antennaclaim.Config {
	return &antennaclaim.Config{AutoApproveProven: true, AutoApproveDetails: true, DetailsEnabled: true}
}

// With autoApproveDetails on, a hardware model is approved at its advert.
func TestAntennaClaim1018Advert_HardwareModelAutoApproved(t *testing.T) {
	for name, mod := range map[string]func(*antennaclaim.Command){
		"model":        func(c *antennaclaim.Command) { hardwareDetails("other", "Heltec CT62")(c) },
		"model+fields": modelClaim,
		"model+height": func(c *antennaclaim.Command) { setHeight(12)(c); modelClaim(c) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newClaimRig(t, bothOn())
			if res := r.claim898(claimA, claimCode, mod); res.Status != antennaclaim.StatusPending {
				t.Fatalf("claim: %+v", res)
			}
			r.prove898(claimCode, true)
			p := r.parts898(claimA)
			if p.status != antennaclaim.StatusApproved || p.approvedBy != antennaclaim.ApprovedByAuto || !p.dIn {
				t.Fatalf("got %+v, want approved by auto with details in force", p)
			}
			if _, m := r.hardware1017(claimA); m.String != "Heltec CT62" {
				t.Fatalf("model %v", m)
			}
		})
	}
}

// A plausibility flag from the server (an unusual height or gain) still
// holds the claim, hardware model or not.
func TestAntennaClaim1018Advert_FlagStillHolds(t *testing.T) {
	for name, mod := range map[string]func(*antennaclaim.Command){
		"model":    modelClaim,
		"no model": setDetails,
	} {
		t.Run(name, func(t *testing.T) {
			r := newClaimRig(t, bothOn())
			r.claim898(claimA, claimCode, func(c *antennaclaim.Command) { mod(c); c.NeedsReview = true })
			r.prove898(claimCode, true)
			if p := r.parts898(claimA); p.status != antennaclaim.StatusProven || p.approvedBy != "" || p.dIn {
				t.Fatalf("flagged claim: %+v, want proven", p)
			}
		})
	}
}

// The defaults are off: with neither switch in the config file, a claim
// with a hardware model, or details without one, waits as proven exactly
// as before.
func TestAntennaClaim1018Advert_DefaultsStillWait(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(`{"antennaClaims":{"enabled":true,"detailsEnabled":true}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	for name, mod := range map[string]func(*antennaclaim.Command){
		"model":        modelClaim,
		"details":      setDetails,
		"height":       setHeight(12),
		"model+height": func(c *antennaclaim.Command) { setHeight(12)(c); modelClaim(c) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newClaimRig(t, cfg.AntennaClaims)
			r.claim898(claimA, claimCode, mod)
			r.prove898(claimCode, true)
			if p := r.parts898(claimA); p.status != antennaclaim.StatusProven || p.approvedBy != "" || p.hIn || p.dIn {
				t.Fatalf("default config: %+v, want proven", p)
			}
		})
	}
}

// A clear-only claim takes effect at once whatever the switches say.
func TestAntennaClaim1018Advert_ClearOnlyUnchanged(t *testing.T) {
	for name, cfg := range map[string]*antennaclaim.Config{"defaults": {DetailsEnabled: true}, "both on": bothOn()} {
		t.Run(name, func(t *testing.T) {
			r := newClaimRig(t, cfg)
			r.claim898(claimA, claimCode, func(c *antennaclaim.Command) { c.Clear, c.ClearDetails = true, true })
			r.prove898(claimCode, false)
			if p := r.parts898(claimA); p.status != antennaclaim.StatusApproved || p.approvedBy != antennaclaim.ApprovedByOwner {
				t.Fatalf("clear-only: %+v", p)
			}
		})
	}
}

// A hardware-model claim proven under the old policy (switches off) stays
// proven when the switches are turned on: the policy applies at proof time.
func TestAntennaClaim1018Advert_ProvenBeforeStaysProven(t *testing.T) {
	r := newClaimRig(t, &antennaclaim.Config{DetailsEnabled: true})
	r.claim898(claimA, claimCode, modelClaim)
	r.prove898(claimCode, true)
	if p := r.parts898(claimA); p.status != antennaclaim.StatusProven {
		t.Fatalf("with the switches off: %+v", p)
	}
	r.runner = newAntennaClaimRunner(r.store, bothOn())
	r.runner.now = func() time.Time { return r.clock }
	r.store.antennaClaims = r.runner
	r.runner.RunOnce(context.Background())
	r.prove898(claimCode, true)
	r.runner.RunOnce(context.Background())
	if p := r.parts898(claimA); p.status != antennaclaim.StatusProven || p.approvedBy != "" || p.dIn {
		t.Fatalf("switches on after the proof approved the claim: %+v", p)
	}
}

// Photos still wait, also on a hardware-model claim approved by auto.
func TestAntennaClaim1018Advert_PhotosStillWait(t *testing.T) {
	r := newClaimRig(t, photosOn(func(c *antennaclaim.Config) { c.AutoApproveProven, c.AutoApproveDetails = true, true }))
	r.provenDetails(claimA, claimCode, func(c *antennaclaim.Command) { c.Details.Hardware, c.Details.HardwareModel = "other", "Heltec CT62" })
	if p := r.parts898(claimA); p.status != antennaclaim.StatusApproved || p.approvedBy != antennaclaim.ApprovedByAuto {
		t.Fatalf("claim: %+v, want approved by auto", p)
	}
	if res := r.uploadPhoto(photo1, claimA); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("submit: %+v", res)
	}
	r.runner.RunOnce(context.Background())
	if p := r.photo(photo1); p.status != antennaclaim.PhotoPending {
		t.Fatalf("photo is %q, want pending", p.status)
	}
}
