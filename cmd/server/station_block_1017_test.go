package main

import (
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1017 (public Station block): the node page shows whatever /station
// serves, so the read side is the privacy gate. A claim carrying every
// public station field reaches /station only once approved; in any other
// status it serves nothing at all, and the owner-only administrator
// contact is never in the answer.
func TestStationBlock1017_OnlyApprovedServesEveryField(t *testing.T) {
	full := func(id, pk, status string) claimRow898 {
		c := withStationFields1017(stationRow(id, pk))
		c.status = status
		c.hardware = "heltec-v3"
		return c
	}
	fields := []string{`"hardware":"heltec-v3"`, `"antennaType":"yagi"`, `"gainDbi":5.8`, `"azimuthDeg":135`,
		`"beamwidthDeg":40`, `"txPowerDbm":27.5`, `"cableLossDb":1.5`, `"power":["solar","battery"]`,
		`"batteryWh":33.3`, `"solarW":20`, `"installation":"mast"`, `"contactPublic":"` + publicContact898 + `"`}

	t.Run(antennaclaim.StatusApproved, func(t *testing.T) {
		env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
		pk := pk789("a")
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.insert898(t, full("a000000000000001", pk, antennaclaim.StatusApproved))
		body := env.do("GET", "/api/nodes/"+pk+"/station", "", "").Body.String()
		for _, f := range fields {
			if !strings.Contains(body, f) {
				t.Errorf("approved /station %s lacks %s", body, f)
			}
		}
		if strings.Contains(body, adminContact898) {
			t.Errorf("approved /station %s carries the administrator contact", body)
		}
	})
	for _, status := range []string{antennaclaim.StatusPending, antennaclaim.StatusProven, antennaclaim.StatusRejected,
		antennaclaim.StatusRevoked, antennaclaim.StatusExpired, antennaclaim.StatusSuperseded} {
		t.Run(status, func(t *testing.T) {
			env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
			pk := pk789("a")
			env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
			env.insert898(t, full("a000000000000001", pk, status))
			if got := env.station(t, pk); got.Details != nil || got.ApprovedAt != nil {
				t.Fatalf("a %s claim was served: %+v", status, got.Details)
			}
			body := env.do("GET", "/api/nodes/"+pk+"/station", "", "").Body.String()
			for _, s := range []string{"heltec", "yagi", "txPowerDbm", "azimuthDeg", "batteryWh", publicContact898, adminContact898} {
				if strings.Contains(body, s) {
					t.Errorf("a %s claim's /station %s carries %s", status, body, s)
				}
			}
		})
	}
}
