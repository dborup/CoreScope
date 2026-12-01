package main

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

// #1017 M3 — the radio, direction and power station fields, the read-only
// server side: the submit rules (refused off the grid, never rounded; no
// EIRP review flag, owner decision 6), the /station snapshot, the admin row,
// and the snapshot's cost at 2K rows.

// withStationFields1017 is a yagi station row with every M3 field set.
func withStationFields1017(c claimRow898) claimRow898 {
	c.antennaType = "yagi"
	c.powerMask = 6 // solar + battery
	c.txPower, c.cableLoss = f64p(27.5), f64p(1.5)
	c.azimuth, c.beamwidth = intp(135), intp(40)
	c.battery, c.solar = f64p(33.3), f64p(20)
	return c
}

func TestStationFields1017_SubmitRules(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(func(c *antennaclaim.Config) { c.SubmissionsPerHour = 1000 }), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	for body, wantErr := range map[string]string{
		`{"details":{"txPowerDbm":37.1}}`:                                       antennaclaim.ErrDetailsTxPower.Error(),
		`{"details":{"txPowerDbm":-9.1}}`:                                       antennaclaim.ErrDetailsTxPower.Error(),
		`{"details":{"txPowerDbm":27.55}}`:                                      antennaclaim.ErrDetailsTxPower.Error(),
		`{"details":{"cableLossDb":20.1}}`:                                      antennaclaim.ErrDetailsCableLoss.Error(),
		`{"details":{"antennaType":"omni","azimuthDeg":90}}`:                    antennaclaim.ErrDetailsDirection.Error(),
		`{"details":{"antennaType":"yagi","azimuthDeg":360}}`:                   antennaclaim.ErrDetailsDirection.Error(),
		`{"details":{"antennaType":"yagi","beamwidthDeg":60}}`:                  antennaclaim.ErrDetailsBeamwidth.Error(),
		`{"details":{"antennaType":"yagi","azimuthDeg":90,"beamwidthDeg":181}}`: antennaclaim.ErrDetailsBeamwidth.Error(),
		`{"details":{"power":["mains"],"batteryWh":33.3}}`:                      antennaclaim.ErrDetailsBattery.Error(),
		`{"details":{"power":["battery"],"solarW":20}}`:                         antennaclaim.ErrDetailsSolar.Error(),
		`{"details":{"power":["battery"],"batteryWh":0}}`:                       antennaclaim.ErrDetailsBattery.Error(),
		`{"details":{"antennaType":"yagi","azimuthDeg":12.5}}`:                  "",
		`{"details":{"batteryMah":3000,"batteryV":3.7,"power":["battery"]}}`:    "",
	} {
		w := env.post(pk, body)
		if w.Code != http.StatusBadRequest || (wantErr != "" && !strings.Contains(w.Body.String(), wantErr[:20])) {
			t.Errorf("body %s: %d %s, want 400 %q", body, w.Code, w.Body, wantErr)
		}
	}
	if n := len(env.queued(t)); n != 0 {
		t.Fatalf("%d bad bodies queued", n)
	}
	// No EIRP flag: the highest EIRP the bounds allow (37 dBm, no cable
	// loss, 15 dBi) is queued unflagged, with every value as sent.
	body := `{"heightM":12,"details":{"antennaType":"panel","gainDbi":15,"power":["mains","solar","battery"],` +
		`"txPowerDbm":37,"cableLossDb":0,"azimuthDeg":0,"beamwidthDeg":180,"batteryWh":5000,"solarW":500}}`
	if w := env.post(pk, body); w.Code != http.StatusAccepted {
		t.Fatalf("high EIRP: %d %s", w.Code, w.Body)
	}
	cmds := env.queued(t)
	c := cmds[len(cmds)-1]
	if c.NeedsReview || c.Details == nil {
		t.Fatalf("high EIRP flagged or lost: needsReview %v details %+v", c.NeedsReview, c.Details)
	}
	d := c.Details
	if *d.TxPowerDbm != 37 || *d.CableLossDb != 0 || *d.AzimuthDeg != 0 || *d.BeamwidthDeg != 180 || *d.BatteryWh != 5000 || *d.SolarW != 500 {
		t.Fatalf("queued values %+v", d.StationDetails)
	}
}

// The largest body an owner can send with every field filled still fits the
// 1 KiB body cap (the form sends every field of a details set at once).
func TestStationFields1017_LargestBodyFits(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(func(c *antennaclaim.Config) { c.SubmissionsPerHour = 1000 }), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	c32 := strings.Repeat("ø", 32) // 64 bytes, the byte cap of a contact and a model
	body := `{"heightM":100.0,"details":{"antennaType":"panel","gainDbi":-4.9,"power":["mains","solar","battery"],` +
		`"installation":"portable","hardware":"other","hardwareModel":"` + c32 + `",` +
		`"txPowerDbm":-8.9,"cableLossDb":19.9,"azimuthDeg":359,"beamwidthDeg":180,"batteryWh":4999.9,"solarW":499.9,` +
		`"contactPublic":"` + c32 + `","contactAdmin":"` + c32 + `"}}`
	if len(body) > maxClaimBodyBytes {
		t.Fatalf("largest body is %d bytes, over the %d cap", len(body), maxClaimBodyBytes)
	}
	if w := env.post(pk, body); w.Code != http.StatusAccepted {
		t.Fatalf("largest body: %d %s", w.Code, w.Body)
	}
}

func TestStationFields1017_StationAndAdminRow(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	row := withStationFields1017(stationRow("a000000000000001", pk))
	env.insert898(t, row)
	got := env.station(t, pk)
	want := antennaclaim.StationDetails{AntennaType: "yagi", GainDBi: row.gain, Power: []string{"solar", "battery"},
		Installation: "mast", ContactPublic: publicContact898,
		TxPowerDbm: f64p(27.5), CableLossDb: f64p(1.5), AzimuthDeg: intp(135), BeamwidthDeg: intp(40),
		BatteryWh: f64p(33.3), SolarW: f64p(20)}
	if got.Details == nil || !reflect.DeepEqual(*got.Details, want) {
		t.Fatalf("station %+v, want %+v", got.Details, want)
	}
	// Zeros are values, not absent: azimuth 0 (north) and no cable loss.
	pk2 := pk789("b")
	env.addNode(t, pk2, "Hill", "repeater", est789Lat, est789Lon)
	zero := withStationFields1017(stationRow("a000000000000002", pk2))
	zero.azimuth, zero.cableLoss, zero.beamwidth = intp(0), f64p(0), nil
	env.insert898(t, zero)
	w := env.do("GET", "/api/nodes/"+pk2+"/station", "", "")
	for _, s := range []string{`"azimuthDeg":0`, `"cableLossDb":0`} {
		if !strings.Contains(w.Body.String(), s) {
			t.Errorf("station JSON %s lacks %s", w.Body, s)
		}
	}
	if strings.Contains(w.Body.String(), "beamwidthDeg") {
		t.Errorf("station JSON %s carries an unset beamwidth", w.Body)
	}
	// An older row (no M3 values) serves none of them.
	pk3 := pk789("c")
	env.addNode(t, pk3, "Old", "repeater", est789Lat, est789Lon)
	env.insert898(t, stationRow("a000000000000003", pk3))
	w = env.do("GET", "/api/nodes/"+pk3+"/station", "", "")
	for _, s := range []string{"txPowerDbm", "cableLossDb", "azimuthDeg", "beamwidthDeg", "batteryWh", "solarW"} {
		if strings.Contains(w.Body.String(), s) {
			t.Errorf("old row's station JSON %s carries %s", w.Body, s)
		}
	}
	// The admin row shows what the administrator approves.
	list := decode[AdminAntennaClaimListResponse](t, env.do("GET", "/api/admin/antenna-claims", "", claimAdminKey))
	seen := 0
	for _, c := range list.Claims {
		switch c.ID {
		case row.id:
			if c.Details == nil || !reflect.DeepEqual(*c.Details, want) {
				t.Errorf("admin row %+v, want %+v", c.Details, want)
			}
			seen++
		case zero.id:
			if c.Details == nil || c.Details.AzimuthDeg == nil || *c.Details.AzimuthDeg != 0 || c.Details.BeamwidthDeg != nil {
				t.Errorf("admin row %+v", c.Details)
			}
			seen++
		}
	}
	if seen != 2 {
		t.Fatalf("admin list showed %d of the 2 rows", seen)
	}
}

// The claim route's OpenAPI text documents the M3 fields, their bounds and
// that no EIRP flag exists.
func TestOpenAPI1017M3_ClaimDescribesStationFields(t *testing.T) {
	routes := routeDescriptions()
	post := routes["POST /api/nodes/{pubkey}/antenna-claims"].Description
	for _, want := range []string{"txPowerDbm", "-9 to 37 dBm", "at the antenna port", "cableLossDb", "0-20 dB",
		"azimuthDeg", "0-359", "beamwidthDeg", "10-180", "only with antennaType yagi or panel",
		"batteryWh", "only with power battery", "solarW", "only with power solar", "all fourteen fields"} {
		if !strings.Contains(post, want) {
			t.Errorf("POST antenna-claims description lacks %q", want)
		}
	}
	station := routes["GET /api/nodes/{pubkey}/station"].Description
	for _, want := range []string{"txPowerDbm", "cableLossDb", "azimuthDeg", "beamwidthDeg", "batteryWh", "solarW"} {
		if !strings.Contains(station, want) {
			t.Errorf("GET station description lacks %q", want)
		}
	}
}

// BenchmarkStationSnapshot1017M3 is the station snapshot's read at 2K
// approved details with every M3 field set (the worst case of the six new
// columns); BenchmarkStationSnapshot898 is the same read of rows without
// them, and on master the before.
func BenchmarkStationSnapshot1017M3(b *testing.B) {
	conn, err := sql.Open("sqlite", filepath.Join(b.TempDir(), "claims.db"))
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { conn.Close() })
	if err := dbschema.EnsureNodeAntennaClaims(conn); err != nil {
		b.Fatal(err)
	}
	svc := newAntennaClaimService(nil, conn, "")
	now := time.UnixMilli(1_800_000_000_000)
	for i := 0; i < 2000; i++ {
		insertClaimRow898(b, conn, now, withStationFields1017(stationRow(fmt.Sprintf("%016x", i+1), fmt.Sprintf("%064x", i+1))))
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		m, err := svc.readOwnerStations(context.Background())
		if err != nil || len(m) != 2000 {
			b.Fatalf("%d rows, %v", len(m), err)
		}
		if m[fmt.Sprintf("%064x", 1)].details.BatteryWh == nil {
			b.Fatal("snapshot lost the M3 fields")
		}
	}
}
