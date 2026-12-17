package main

import (
	"context"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1303 M5: the completeness meter (public/station-completeness.js, shared
// with #1306 M3) counts six items: height, hardware, antenna, battery,
// solar and photo. Battery and solar apply only when the station's power
// includes them (#1306 decision 5), so the summary says which power sources
// the station names, as presence flags. A claim that is not approved (held
// for review, or still pending) is not shown by /station, so it counts as
// missing.
func TestMyMeshSummaryStationM5Flags(t *testing.T) {
	cases := map[string]struct {
		row  func(pk string) claimRow898
		want MyMeshStation
	}{
		"solar and battery named, no values": {
			row:  func(pk string) claimRow898 { return stationRow(photoClaim, pk) }, // omni, power solar+battery
			want: MyMeshStation{Antenna: true, Power: true, PowerSolar: true, PowerBattery: true, PublicContact: true},
		},
		"mains only, no antenna type": {
			row: func(pk string) claimRow898 {
				r := stationRow(photoClaim, pk)
				r.antennaType, r.gain, r.powerMask = "", nil, 1
				return r
			},
			want: MyMeshStation{Power: true, PublicContact: true},
		},
		"every value given": {
			row: func(pk string) claimRow898 {
				r := stationRow(photoClaim, pk)
				h, b, s := 12.0, 40.0, 10.0
				r.heightM, r.heightOp, r.hIn = &h, "set", true
				r.hardware, r.battery, r.solar = "heltec-v3", &b, &s
				return r
			},
			want: MyMeshStation{Height: true, Hardware: true, Antenna: true, Power: true, PowerSolar: true, PowerBattery: true,
				BatteryWh: true, SolarW: true, PublicContact: true},
		},
		"held for review": {
			row: func(pk string) claimRow898 {
				r := stationRow(photoClaim, pk)
				r.status = antennaclaim.StatusProven
				return r
			},
			want: MyMeshStation{},
		},
		"pending claim": {
			row: func(pk string) claimRow898 {
				r := stationRow(photoClaim, pk)
				r.status = antennaclaim.StatusPending
				return r
			},
			want: MyMeshStation{},
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			env := photosEnv(t, nil)
			pk := pk789("a")
			env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
			env.insert898(t, tc.row(pk))
			resp, err := env.srv.myMeshSummary(context.Background(), []string{pk}, time.Now().UTC())
			if err != nil || !resp.Nodes[0].Found {
				t.Fatalf("summary: %v %+v", err, resp.Nodes)
			}
			got := resp.Nodes[0].Station
			if got == nil || *got != tc.want {
				t.Fatalf("station = %+v, want %+v", got, tc.want)
			}
		})
	}
}
