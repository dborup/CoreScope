package main

import (
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// #1017 M7 — GET /api/analytics/stations: the hardware breakdown (approved
// station claims and observers kept apart) and the "keeps running in a power
// cut" classes. Counts on a mixed fixture; hidden, blacklisted, stale,
// unpositioned, unknown and not-approved nodes are left out; the answer is
// cached for 30 s and rebuilt when the visibility rules change.

// m7Claim is an approved, in-force details claim at the test position.
func m7Claim(id, pk, hw string, mask int) claimRow898 {
	return claimRow898{id: id, pk: pk, status: antennaclaim.StatusApproved, detailsOp: "set", dIn: true,
		hardware: hw, powerMask: mask, contactPublic: publicContact898, contactAdmin: adminContact898,
		lat: est789Lat, lon: est789Lon}
}

// m7Env is the mixed fixture of the counting tests.
func m7Env(t *testing.T, cc *antennaclaim.Config) *claim789Env {
	t.Helper()
	env := newClaim789Env(t, claimAdminKey, cc, nil)
	env.srv.cfg.ObserverBlacklist = []string{"obs-black"}
	env.srv.cfg.SetHiddenNamePrefixes([]string{"_hide"})
	env.srv.cfg.SetNodeBlacklist([]string{pk789("i")})
	add := func(c, name, role string, lat, lon float64) string {
		pk := pk789(c)
		env.addNode(t, pk, name, role, lat, lon)
		return pk
	}
	a := add("a", "Roof A", "repeater", est789Lat, est789Lon)
	b := add("b", "Hill B", "repeater", est789Lat, est789Lon)
	c := add("c", "Mast C", "repeater", est789Lat, est789Lon)
	d := add("d", "Room D", "room", est789Lat, est789Lon)
	e := add("e", "Comp E", "companion", est789Lat, est789Lon)
	f := add("f", "Box F", "repeater", est789Lat, est789Lon)
	g := add("1", "Mains G", "repeater", est789Lat, est789Lon)
	h := add("2", "_hideH", "repeater", est789Lat, est789Lon)  // hidden by name
	i := add("i", "Black I", "repeater", est789Lat, est789Lon) // node blacklist
	j := add("3", "Pending J", "repeater", est789Lat, est789Lon)
	k := add("4", "Moved K", "repeater", est789Lat, est789Lon) // proven 50 km away: stale
	l := add("5", "NoGPS L", "repeater", 0, 0)                 // unpositioned
	m := pk789("6")                                            // no node row

	ca := m7Claim("a000000000000001", a, "heltec-v3", 6)
	ca.battery, ca.solar = f64p(33.3), f64p(20)
	cb := m7Claim("a000000000000002", b, "rak-4631", 5)
	cb.battery = f64p(50)
	cf := m7Claim("a000000000000006", f, "other", 0)
	cf.hardwareModel = "ZZFREETEXT"
	cj := m7Claim("a000000000000010", j, "heltec-v3", 6)
	cj.status, cj.dIn = antennaclaim.StatusPending, false
	ck := m7Claim("a000000000000011", k, "heltec-v3", 6)
	ck.lat = est789Lat + 0.45
	for _, row := range []claimRow898{
		ca, cb,
		m7Claim("a000000000000003", c, "rak-4631", 1),
		m7Claim("a000000000000004", d, "rpi-pico-w-rp2040", 4),
		m7Claim("a000000000000005", e, "", 2),
		cf,
		m7Claim("a000000000000007", g, "heltec-v3", 7),
		m7Claim("a000000000000008", h, "heltec-v3", 6),
		m7Claim("a000000000000009", i, "heltec-v3", 6),
		cj, ck,
		m7Claim("a000000000000012", l, "heltec-v3", 6),
		m7Claim("a000000000000013", m, "heltec-v3", 6),
	} {
		env.insert898(t, row)
	}
	// The seeded test database has observers of its own; start from none.
	if _, err := env.srv.db.conn.Exec(`DELETE FROM observers`); err != nil {
		t.Fatal(err)
	}
	for _, o := range []struct{ id, name, model string }{
		{a, "Obs A", "Heltec V3"},                      // a repeater's own observer
		{"obs-two", "Obs Two", "Seeed Wio Tracker L1"}, // not a node: role unknown
		{"obs-three", "Obs Three", "Generic ESP32"},    // no catalogue match
		{"obs-hidden", "_hideObs", "Heltec V3"},        // hidden by its own name
		{"obs-black", "Obs Black", "Heltec V3"},        // observer blacklist
		{h, "Fine name", "Heltec V3"},                  // the hidden node's observer
	} {
		if _, err := env.srv.db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, model)
			VALUES (?, ?, 'CPH', '2026-11-28T10:00:00Z', '2026-01-01T00:00:00Z', ?)`, o.id, o.name, o.model); err != nil {
			t.Fatal(err)
		}
	}
	return env
}

func (e *claim789Env) stationAnalytics(t *testing.T) StationAnalyticsResponse {
	t.Helper()
	w := e.do("GET", "/api/analytics/stations", "", "")
	if w.Code != http.StatusOK {
		t.Fatalf("/api/analytics/stations: %d %s", w.Code, w.Body)
	}
	return decode[StationAnalyticsResponse](t, w)
}

func TestStationAnalytics1017_HardwareCountsOnMixedFixture(t *testing.T) {
	got := m7Env(t, detailsOn(nil)).stationAnalytics(t)

	wantClaims := HardwareSourceBreakdown{
		Total: 7,
		ByRole: []HardwareRoleCounts{
			{Role: "repeater", ESP: 2, NRF: 2, Other: 1, Total: 5},
			{Role: "room", Other: 1, Total: 1},
			{Role: "companion", Unknown: 1, Total: 1},
		},
		Devices: []HardwareDeviceCount{
			{Key: "heltec-v3", Name: "Heltec v3", Group: "esp", Count: 2},
			{Key: "rak-4631", Name: "RAK WisBlock / WisMesh (RAK 4631)", Group: "nrf", Count: 2},
			{Key: "other", Name: "Other / not listed", Group: "other", Count: 1},
			{Key: "rpi-pico-w-rp2040", Name: deviceName(t, "rpi-pico-w-rp2040"), Group: "other", Count: 1},
		},
	}
	if !reflect.DeepEqual(got.Hardware.Claims, wantClaims) {
		t.Errorf("claims\n got %+v\nwant %+v", got.Hardware.Claims, wantClaims)
	}
	wantObs := HardwareSourceBreakdown{
		Total: 3,
		ByRole: []HardwareRoleCounts{
			{Role: "repeater", ESP: 1, Total: 1},
			{Role: "unknown", NRF: 1, Unknown: 1, Total: 2},
		},
		Devices: []HardwareDeviceCount{
			{Key: "heltec-v3", Name: "Heltec v3", Group: "esp", Count: 1},
			{Key: "seeed-wio-tracker-l1-pro", Name: deviceName(t, "seeed-wio-tracker-l1-pro"), Group: "nrf", Count: 1},
		},
	}
	if !reflect.DeepEqual(got.Hardware.Observers, wantObs) {
		t.Errorf("observers\n got %+v\nwant %+v", got.Hardware.Observers, wantObs)
	}
}

func deviceName(t *testing.T, key string) string {
	t.Helper()
	e, ok := hardware.Lookup(key)
	if !ok {
		t.Fatalf("no catalogue entry %s", key)
	}
	return e.Name
}

func TestStationAnalytics1017_PowerClassesOnMixedFixture(t *testing.T) {
	got := m7Env(t, detailsOn(nil)).stationAnalytics(t)
	wantTotals := PowerClassCounts{Independent: 2, RidesThrough: 1, BatteryOnly: 1, DaylightOnly: 1, GoesDown: 1, Unknown: 1}
	if got.Power.Totals != wantTotals {
		t.Errorf("totals %+v, want %+v", got.Power.Totals, wantTotals)
	}
	wantRoles := []PowerRoleCounts{
		{Role: "repeater", PowerClassCounts: PowerClassCounts{Independent: 2, RidesThrough: 1, GoesDown: 1, Unknown: 1}},
		{Role: "room", PowerClassCounts: PowerClassCounts{BatteryOnly: 1}},
		{Role: "companion", PowerClassCounts: PowerClassCounts{DaylightOnly: 1}},
	}
	if !reflect.DeepEqual(got.Power.ByRole, wantRoles) {
		t.Errorf("byRole\n got %+v\nwant %+v", got.Power.ByRole, wantRoles)
	}
	if got.Power.Total != 7 || len(got.Power.Stations) != 7 || got.Power.Truncated {
		t.Fatalf("list total %d, %d rows, truncated %v", got.Power.Total, len(got.Power.Stations), got.Power.Truncated)
	}
	// Ordered by class (best first), then name.
	var order []string
	for _, s := range got.Power.Stations {
		order = append(order, s.Class+":"+s.Name)
	}
	want := []string{"independent:Mains G", "independent:Roof A", "rides-through:Hill B", "battery-only:Room D",
		"daylight-only:Comp E", "goes-down:Mast C", "unknown:Box F"}
	if !reflect.DeepEqual(order, want) {
		t.Errorf("order %v, want %v", order, want)
	}
	a := got.Power.Stations[1]
	if a.PubKey != pk789("a") || a.Role != "repeater" || a.BatteryWh == nil || *a.BatteryWh != 33.3 || a.SolarW == nil || *a.SolarW != 20 {
		t.Errorf("Roof A row %+v", a)
	}
	if b := got.Power.Stations[2]; b.BatteryWh == nil || *b.BatteryWh != 50 || b.SolarW != nil {
		t.Errorf("Hill B row %+v", b)
	}
}

func TestStationAnalytics1017_HiddenAndUnservedNodesLeftOut(t *testing.T) {
	env := m7Env(t, detailsOn(nil))
	body := env.do("GET", "/api/analytics/stations", "", "").Body.String()
	for _, s := range []string{
		pk789("2"), "_hideH", pk789("i"), "Black I", pk789("3"), "Pending J", pk789("4"), "Moved K",
		pk789("5"), "NoGPS L", pk789("6"), "_hideObs", "obs-hidden", "obs-black", "Obs Black", "Fine name",
		adminContact898, publicContact898, "ZZFREETEXT",
	} {
		if strings.Contains(body, s) {
			t.Errorf("the answer carries %q: %s", s, body)
		}
	}
}

func TestStationAnalytics1017_DetailsOffServesObserversOnly(t *testing.T) {
	got := m7Env(t, claimsOn(nil)).stationAnalytics(t)
	if got.Hardware.Claims.Total != 0 || len(got.Hardware.Claims.ByRole) != 0 || got.Power.Total != 0 ||
		got.Power.Totals != (PowerClassCounts{}) || got.Power.Stations == nil || got.Hardware.Claims.Devices == nil {
		t.Errorf("details off still counts claims (or serves null lists): %+v %+v", got.Hardware.Claims, got.Power)
	}
	if got.Hardware.Observers.Total != 3 {
		t.Errorf("observers %d, want 3", got.Hardware.Observers.Total)
	}
}

func TestStationAnalytics1017_PowerClassRules(t *testing.T) {
	for power, want := range map[string]string{
		"":                    "unknown",
		"mains":               "goes-down",
		"solar":               "daylight-only",
		"mains,solar":         "daylight-only",
		"battery":             "battery-only",
		"mains,battery":       "rides-through",
		"solar,battery":       "independent",
		"mains,solar,battery": "independent",
	} {
		var list []string
		if power != "" {
			list = strings.Split(power, ",")
		}
		if got := powerCutClass(list); got != want {
			t.Errorf("powerCutClass(%q) = %q, want %q", power, got, want)
		}
	}
}

func TestStationAnalytics1017_ListIsCapped(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
	orig := maxPowerCutListed
	maxPowerCutListed = 2
	t.Cleanup(func() { maxPowerCutListed = orig })
	for _, c := range []string{"a", "b", "c"} {
		env.addNode(t, pk789(c), "N"+c, "repeater", est789Lat, est789Lon)
		env.insert898(t, m7Claim("b00000000000000"+c, pk789(c), "heltec-v3", 6))
	}
	got := env.stationAnalytics(t)
	if got.Power.Total != 3 || len(got.Power.Stations) != 2 || !got.Power.Truncated || got.Power.Totals.Independent != 3 {
		t.Errorf("cap: total %d rows %d truncated %v totals %+v", got.Power.Total, len(got.Power.Stations), got.Power.Truncated, got.Power.Totals)
	}
}

func TestStationAnalytics1017_CachedForTTLAndRebuiltOnVisibilityChange(t *testing.T) {
	env := m7Env(t, detailsOn(nil))
	if got := env.stationAnalytics(t); got.Hardware.Claims.Total != 7 {
		t.Fatalf("first: %d claims", got.Hardware.Claims.Total)
	}
	// A new approval inside the TTL is not seen: the answer is cached.
	env.addNode(t, pk789("7"), "Late N", "repeater", est789Lat, est789Lon)
	env.insert898(t, m7Claim("a000000000000020", pk789("7"), "heltec-v3", 6))
	if got := env.stationAnalytics(t); got.Hardware.Claims.Total != 7 {
		t.Fatalf("inside the TTL: %d claims, want the cached 7", got.Hardware.Claims.Total)
	}
	// A visibility change rebuilds at once: hiding "Roof A" drops it.
	env.srv.cfg.SetHiddenNamePrefixes([]string{"_hide", "Roof"})
	if got := env.stationAnalytics(t); got.Hardware.Claims.Total != 7 { // +Late N, −Roof A
		t.Fatalf("after hiding: %d claims, want 7", got.Hardware.Claims.Total)
	} else if strings.Contains(env.do("GET", "/api/analytics/stations", "", "").Body.String(), "Roof A") {
		t.Fatal("a newly hidden node is still served")
	}
	// After the TTL the next request rebuilds.
	env.srv.stationAnalyticsMu.Lock()
	env.srv.stationAnalyticsAt = env.srv.stationAnalyticsAt.Add(-31 * time.Second)
	env.srv.stationAnalyticsMu.Unlock()
	env.addNode(t, pk789("8"), "Later O", "repeater", est789Lat, est789Lon)
	env.insert898(t, m7Claim("a000000000000021", pk789("8"), "rak-4631", 1))
	if got := env.stationAnalytics(t); got.Hardware.Claims.Total != 8 {
		t.Fatalf("after the TTL: %d claims, want 8", got.Hardware.Claims.Total)
	}
}

func TestStationAnalytics1017_ResponseTypesAreNamed(t *testing.T) {
	// No interface{} or map anywhere in the response shape.
	var walk func(reflect.Type, string)
	walk = func(rt reflect.Type, path string) {
		switch rt.Kind() {
		case reflect.Interface, reflect.Map:
			t.Errorf("%s is %s", path, rt)
		case reflect.Ptr, reflect.Slice:
			walk(rt.Elem(), path+"[]")
		case reflect.Struct:
			for i := 0; i < rt.NumField(); i++ {
				walk(rt.Field(i).Type, path+"."+rt.Field(i).Name)
			}
		}
	}
	walk(reflect.TypeOf(StationAnalyticsResponse{}), "StationAnalyticsResponse")
}
