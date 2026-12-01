package main

import (
	"database/sql"
	"fmt"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1017 M3 — the radio, direction and power station fields on the ingestor
// side: the write, the re-validation of a queued command, and auto-approval
// under #1007 with NO EIRP flag (owner decision 6 of 2026-11-29): a high
// stated EIRP is a fixed-bound field like the others.

func f64p(v float64) *float64 { return &v }
func intp(v int) *int         { return &v }

// radioDetails is a yagi with every M3 field, at the top of the bounds: the
// stated EIRP is 37 − 0 + 15 = 52 dBm.
func radioDetails(c *antennaclaim.Command) {
	g := 15.0
	c.Details = &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{
		AntennaType: "yagi", GainDBi: &g, Power: []string{"solar", "battery"},
		TxPowerDbm: f64p(37), CableLossDb: f64p(0), AzimuthDeg: intp(0), BeamwidthDeg: intp(180),
		BatteryWh: f64p(5000), SolarW: f64p(500),
	}}
}

type stationFields1017 struct {
	tx, cable, battery, solar sql.NullFloat64
	azimuth, beamwidth        sql.NullInt64
}

func (r *claimRig) stationFields1017(id string) stationFields1017 {
	r.t.Helper()
	var f stationFields1017
	if err := r.store.db.QueryRow(`SELECT tx_power_dbm, cable_loss_db, azimuth_deg, beamwidth_deg, battery_wh, solar_w
		FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&f.tx, &f.cable, &f.azimuth, &f.beamwidth, &f.battery, &f.solar); err != nil {
		r.t.Fatal(err)
	}
	return f
}

func TestAntennaClaim1017M3_WritesStationFields(t *testing.T) {
	r := newClaimRig(t, nil)
	if res := r.claim898(claimA, claimCode, radioDetails); res.Status != antennaclaim.StatusPending {
		t.Fatalf("claim: %+v", res)
	}
	got := r.stationFields1017(claimA)
	want := stationFields1017{
		tx: sql.NullFloat64{Float64: 37, Valid: true}, cable: sql.NullFloat64{Float64: 0, Valid: true},
		battery: sql.NullFloat64{Float64: 5000, Valid: true}, solar: sql.NullFloat64{Float64: 500, Valid: true},
		azimuth: sql.NullInt64{Int64: 0, Valid: true}, beamwidth: sql.NullInt64{Int64: 180, Valid: true},
	}
	if got != want {
		t.Fatalf("stored %+v, want %+v", got, want)
	}
	// A details set without them stores NULL in each (not 0).
	if res := r.claim898(claimB, "4HQ2WN", setDetails); res.Status != antennaclaim.StatusPending {
		t.Fatalf("claim: %+v", res)
	}
	if got := r.stationFields1017(claimB); got != (stationFields1017{}) {
		t.Fatalf("details set without M3 fields stored %+v, want all NULL", got)
	}
	// The ingestor re-validates a queued command: an out-of-range value or a
	// broken cross-field rule is refused and stores nothing.
	for n, mod := range []func(*antennaclaim.Command){
		func(c *antennaclaim.Command) { radioDetails(c); c.Details.TxPowerDbm = f64p(37.1) },
		func(c *antennaclaim.Command) { radioDetails(c); c.Details.AntennaType = "omni" },
		func(c *antennaclaim.Command) { radioDetails(c); c.Details.Power = []string{"solar"} },
		func(c *antennaclaim.Command) { radioDetails(c); c.Details.Power = []string{"battery"} },
	} {
		id := fmt.Sprintf("c%015d", n)
		res := r.claim898(id, "4HQ2W"+fmt.Sprint(n), mod)
		if res.Status != antennaclaim.RequestError || res.Error == "" {
			t.Fatalf("bad command %d accepted: %+v", n, res)
		}
		var cnt int
		r.store.db.QueryRow(`SELECT COUNT(*) FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&cnt)
		if cnt != 0 {
			t.Fatalf("bad command %d stored", n)
		}
	}
}

// No EIRP flag: the decision table over every switch. A claim with the
// highest EIRP the bounds allow follows #1007 exactly like a plain details
// set: approved by `auto` with autoApproveDetails and detailsEnabled, and
// otherwise proven, waiting for an administrator.
func TestAntennaClaim1017M3_HighEIRPAutoApproves(t *testing.T) {
	bools := []bool{false, true}
	for _, proven := range bools {
		for _, details := range bools {
			for _, detailsEnabled := range bools {
				for _, withHeight := range bools {
					name := fmt.Sprintf("proven=%v/details=%v/detailsEnabled=%v/height=%v", proven, details, detailsEnabled, withHeight)
					t.Run(name, func(t *testing.T) {
						cfg := &antennaclaim.Config{AutoApproveProven: proven, AutoApproveDetails: details, DetailsEnabled: detailsEnabled}
						r := newClaimRig(t, cfg)
						mod := radioDetails
						if withHeight {
							mod = func(c *antennaclaim.Command) { setHeight(12)(c); radioDetails(c) }
						}
						if res := r.claim898(claimA, claimCode, mod); res.Status != antennaclaim.StatusPending {
							t.Fatalf("claim: %+v", res)
						}
						r.prove898(claimCode, true)
						p := r.parts898(claimA)
						wantStatus, wantBy := antennaclaim.StatusProven, ""
						if details && detailsEnabled {
							wantStatus, wantBy = antennaclaim.StatusApproved, antennaclaim.ApprovedByAuto
						}
						if p.status != wantStatus || p.approvedBy != wantBy {
							t.Fatalf("status %q approved_by %q, want %q %q", p.status, p.approvedBy, wantStatus, wantBy)
						}
						if wantStatus == antennaclaim.StatusApproved && !p.dIn {
							t.Fatal("auto-approved details not in force")
						}
					})
				}
			}
		}
	}
}
