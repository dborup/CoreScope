package main

import (
	"database/sql"
	"fmt"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1017 M1 — the hardware station detail on the ingestor side: the write,
// and auto-approval under #1007. A catalogue key is a fixed-list field and
// rides autoApproveDetails like the others; free text under `other` is never
// auto-approved, whatever the switches and the command's flag say (owner
// decision 4, 2026-11-29).

func hardwareDetails(key, model string) func(*antennaclaim.Command) {
	return func(c *antennaclaim.Command) {
		c.Details = &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{Hardware: key, HardwareModel: model}}
	}
}

func (r *claimRig) hardware1017(id string) (key, model sql.NullString) {
	r.t.Helper()
	if err := r.store.db.QueryRow(`SELECT hardware, hardware_model FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&key, &model); err != nil {
		r.t.Fatal(err)
	}
	return key, model
}

func TestAntennaClaim1017_WritesHardware(t *testing.T) {
	r := newClaimRig(t, nil)
	if res := r.claim898(claimA, claimCode, func(c *antennaclaim.Command) {
		setDetails(c)
		c.Details.Hardware = "heltec-v3"
	}); res.Status != antennaclaim.StatusPending {
		t.Fatalf("claim: %+v", res)
	}
	if k, m := r.hardware1017(claimA); k.String != "heltec-v3" || m.Valid {
		t.Fatalf("stored hardware %v model %v", k, m)
	}
	if res := r.claim898(claimB, "4HQ2WN", hardwareDetails("other", "Heltec CT62")); res.Status != antennaclaim.StatusPending {
		t.Fatalf("claim other: %+v", res)
	}
	if k, m := r.hardware1017(claimB); k.String != "other" || m.String != "Heltec CT62" {
		t.Fatalf("stored hardware %v model %v", k, m)
	}
	// The ingestor re-validates: an unknown key or a model outside `other`
	// is refused with the shared error and stores nothing.
	for i, mod := range []func(*antennaclaim.Command){hardwareDetails("heltec-v9", ""), hardwareDetails("heltec-v3", "x")} {
		id := fmt.Sprintf("c%015d", i)
		res := r.claim898(id, "4HQ2W"+fmt.Sprint(i), mod)
		if res.Status != antennaclaim.RequestError || res.Error == "" {
			t.Fatalf("bad hardware %d accepted: %+v", i, res)
		}
		var n int
		r.store.db.QueryRow(`SELECT COUNT(*) FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&n)
		if n != 0 {
			t.Fatalf("bad hardware %d stored", i)
		}
	}
}

// The decision table for the hardware shapes, over every switch: a key
// alone follows #1007; free text under `other` always waits for an
// administrator, also when the command arrives without needsReview (a
// server that forgot the flag), and an administrator can approve it.
func TestAntennaClaim1017_AutoApproval(t *testing.T) {
	bools := []bool{false, true}
	for _, proven := range bools {
		for _, details := range bools {
			for _, detailsEnabled := range bools {
				for _, tc := range []struct {
					name     string
					mod      func(*antennaclaim.Command)
					freeText bool
				}{
					{"key", hardwareDetails("rak-4631", ""), false},
					{"other", hardwareDetails("other", ""), false},
					{"other+model", hardwareDetails("other", "Heltec CT62"), true},
					{"key+height", func(c *antennaclaim.Command) { setHeight(12)(c); hardwareDetails("heltec-v4", "")(c) }, false},
					{"other+model+height", func(c *antennaclaim.Command) { setHeight(12)(c); hardwareDetails("other", "CT62")(c) }, true},
				} {
					name := fmt.Sprintf("proven=%v/details=%v/detailsEnabled=%v/%s", proven, details, detailsEnabled, tc.name)
					t.Run(name, func(t *testing.T) {
						cfg := &antennaclaim.Config{AutoApproveProven: proven, AutoApproveDetails: details, DetailsEnabled: detailsEnabled}
						r := newClaimRig(t, cfg)
						if res := r.claim898(claimA, claimCode, tc.mod); res.Status != antennaclaim.StatusPending {
							t.Fatalf("claim: %+v", res)
						}
						r.prove898(claimCode, true)
						p := r.parts898(claimA)
						wantStatus, wantBy := antennaclaim.StatusProven, ""
						if !tc.freeText && details && detailsEnabled {
							wantStatus, wantBy = antennaclaim.StatusApproved, antennaclaim.ApprovedByAuto
						}
						if p.status != wantStatus || p.approvedBy != wantBy {
							t.Fatalf("status %q approved_by %q, want %q %q", p.status, p.approvedBy, wantStatus, wantBy)
						}
						if wantStatus == antennaclaim.StatusApproved {
							return
						}
						if res := r.decide898(antennaclaim.OpApprove, claimA); res.Status != antennaclaim.StatusApproved {
							t.Fatalf("admin approve: %+v", res)
						}
						if p := r.parts898(claimA); !p.dIn || p.approvedBy != antennaclaim.ApprovedByAdmin {
							t.Fatalf("after admin approval: %+v", p)
						}
						if _, m := r.hardware1017(claimA); m.Valid != tc.freeText {
							t.Fatalf("model after approval: %v", m)
						}
					})
				}
			}
		}
	}
}
