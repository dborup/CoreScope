package main

// #1037 M1 and M3 — resilience per kommune: the power block on an area's
// card (GET /api/analytics/dagi-area: power), the power class of each
// repeater an area depends on (GET /api/analytics/dagi-links/cuts?area=:
// cuts[].power) and the hint only the owner of such a repeater sees
// (GET /api/account: links[].powerHint).
//
// The fixture is #1036 M2's Lolland-Falster chain (lollandFalster in
// dagi_cuts_test.go) as node rows, with station claims:
//
//	stubbekoebing  rides-through (mains + battery)   the cut vertex
//	nykoebing      independent   (solar + battery)
//	sakskoebing    goes-down     (mains only)
//	gedser         details, no power sources given (unknown)
//	vordingborg    proven 50 km away: stale, not shown
//	odense         independent (another kommune)
//	zzHidden G     independent, hidden by name, at Gedser

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

const power1037Hidden = "zzHidden G"

func power1037HiddenPK() string { return alPK("zzhidden-gedser") }

// seedPower1037 writes the Lolland-Falster repeaters and a hidden one.
func seedPower1037(t *testing.T, db *DB) {
	t.Helper()
	nodes, _ := lollandFalster()
	g := areaCutPlaces["gedser"]
	nodes = append(nodes, nodeInfo{PublicKey: power1037HiddenPK(), Name: power1037Hidden, Role: "repeater", Lat: g[0], Lon: g[1]})
	for _, n := range nodes {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, datetime('now'), '2026-01-01T00:00:00Z')`,
			n.PublicKey, n.Name, n.Lat, n.Lon); err != nil {
			t.Fatal(err)
		}
	}
}

type power1037Env struct {
	srv    *Server
	router *mux.Router
	svc    *antennaClaimService
	now    time.Time
}

func power1037Claim(id, name string, mask int) claimRow898 {
	p := areaCutPlaces[name]
	pk := alPK(name)
	if name == "zzhidden-gedser" {
		p = areaCutPlaces["gedser"]
	}
	return claimRow898{id: id, pk: pk, status: antennaclaim.StatusApproved, detailsOp: "set", dIn: true,
		powerMask: mask, lat: p[0], lon: p[1]}
}

func newPower1037Env(t *testing.T, cc *antennaclaim.Config) *power1037Env {
	t.Helper()
	return newPower1037EnvSeeded(t, cc, seedPower1037)
}

func newPower1037EnvSeeded(t *testing.T, cc *antennaclaim.Config, seed func(*testing.T, *DB)) *power1037Env {
	t.Helper()
	cfg := &Config{HiddenNamePrefixes: []string{"zzHidden"}, AntennaClaims: cc, APIKey: claimAdminKey}
	srv, router := newDagiServerSeeded(t, cfg, "memory", seed)
	// Test fixture only: the ingestor creates and writes these tables.
	if err := dbschema.EnsureNodeAntennaClaims(srv.db.conn); err != nil {
		t.Fatal(err)
	}
	e := &power1037Env{srv: srv, router: router, now: time.UnixMilli(1_800_000_000_000)}
	e.svc = newAntennaClaimService(srv.cfg, srv.db.conn, filepath.Join(t.TempDir(), antennaclaim.QueueDirName))
	e.svc.now = func() time.Time { return e.now }
	srv.claims = e.svc
	srv.store.retentionHours = 168 // the cut answers' window
	_, edges := lollandFalster()
	srv.neighborGraph.Store(alSeedGraph(edges...))
	readyCuts(t, srv)
	stale := power1037Claim("b000000000000005", "vordingborg", 6)
	stale.lat += 0.45
	for _, c := range []claimRow898{
		power1037Claim("b000000000000001", "stubbekoebing", 5),
		power1037Claim("b000000000000002", "nykoebing", 6),
		power1037Claim("b000000000000003", "sakskoebing", 1),
		power1037Claim("b000000000000004", "gedser", 0),
		stale,
		power1037Claim("b000000000000006", "odense", 6),
		power1037Claim("b000000000000007", "zzhidden-gedser", 6),
	} {
		e.insert(t, c)
	}
	return e
}

func (e *power1037Env) insert(t *testing.T, c claimRow898) {
	t.Helper()
	insertClaimRow898(t, e.srv.db.conn, e.now, c)
	e.svc.invalidateOwners()
}

func (e *power1037Env) overview(t *testing.T, q string) (DagiAreaOverviewResponse, string) {
	t.Helper()
	w := dagiGet(t, e.router, "/api/analytics/dagi-area?"+q)
	if w.Code != http.StatusOK {
		t.Fatalf("%s: %d %s", q, w.Code, w.Body)
	}
	var resp DagiAreaOverviewResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	return resp, w.Body.String()
}

func power1037Kommune(t *testing.T, name string) string {
	t.Helper()
	return acPlace(t, name).Kommune.Code
}

// --- M1: the power block ----------------------------------------------------

func TestDagiPower1037_KommuneBlock(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	resp, body := e.overview(t, "kommune="+power1037Kommune(t, "stubbekoebing"))
	p := resp.Power
	if p == nil {
		t.Fatalf("no power block: %s", body)
	}
	// The denominator is the card's own repeater count: the hidden one is
	// in neither.
	if resp.Row.Repeaters != 4 || p.Repeaters != resp.Row.Repeaters {
		t.Fatalf("repeaters row %d power %d, want 4", resp.Row.Repeaters, p.Repeaters)
	}
	if p.WithPower != 3 || p.Enough {
		t.Errorf("withPower %d enough %v, want 3 and false", p.WithPower, p.Enough)
	}
	want := PowerClassCounts{Independent: 1, RidesThrough: 1, GoesDown: 1, Unknown: 1}
	if p.Classes != want {
		t.Errorf("classes %+v, want %+v", p.Classes, want)
	}
	var names []string
	for _, s := range p.Stations {
		names = append(names, s.Name+"="+s.Class)
	}
	if strings.Join(names, ",") != "R nykoebing=independent,R stubbekoebing=rides-through,R sakskoebing=goes-down" || p.Truncated {
		t.Errorf("stations %v truncated %v", names, p.Truncated)
	}
	for _, leak := range []string{power1037HiddenPK(), power1037Hidden} {
		if strings.Contains(body, leak) {
			t.Errorf("the hidden station leaks: %s", leak)
		}
	}
}

// A stale station (moved from where it was proven) is not counted: its
// details are not shown on the station card either.
func TestDagiPower1037_StaleNotCounted(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	resp, body := e.overview(t, "kommune="+power1037Kommune(t, "vordingborg"))
	if resp.Power == nil || resp.Power.Repeaters != 1 || resp.Power.WithPower != 0 || resp.Power.Classes != (PowerClassCounts{}) || len(resp.Power.Stations) != 0 {
		t.Fatalf("Vordingborg power = %+v (%s)", resp.Power, body)
	}
	if !strings.Contains(body, `"stations":[]`) {
		t.Errorf("stations must be an empty list: %s", body)
	}
}

// #1705: a companion and a room server with approved stations that give
// power sources, in Guldborgsund, are no repeaters: neither the count nor
// the classes nor the list take them.
func TestDagiPower1705_OnlyRepeatersCount(t *testing.T) {
	n := areaCutPlaces["nykoebing"]
	e := newPower1037EnvSeeded(t, detailsOn(nil), func(t *testing.T, db *DB) {
		seedPower1037(t, db)
		for _, r := range [][2]string{{"companion-nykoebing", "companion"}, {"room-nykoebing", "room"}} {
			if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, ?, ?, datetime('now'), '2026-01-01T00:00:00Z')`,
				alPK(r[0]), "X "+r[0], r[1], n[0], n[1]); err != nil {
				t.Fatal(err)
			}
		}
	})
	for i, name := range []string{"companion-nykoebing", "room-nykoebing"} {
		e.insert(t, claimRow898{id: "c00000000000000" + string(rune('1'+i)), pk: alPK(name), status: antennaclaim.StatusApproved,
			detailsOp: "set", dIn: true, powerMask: 6, lat: n[0], lon: n[1]})
	}
	resp, body := e.overview(t, "kommune="+power1037Kommune(t, "stubbekoebing"))
	p := resp.Power
	if p == nil {
		t.Fatalf("no power block: %s", body)
	}
	if resp.Row.Companions+resp.Row.Rooms < 2 {
		t.Fatalf("the companion and the room server are not in the kommune: %+v", resp.Row)
	}
	want := PowerClassCounts{Independent: 1, RidesThrough: 1, GoesDown: 1, Unknown: 1}
	if p.Repeaters != 4 || p.WithPower != 3 || p.Classes != want || len(p.Stations) != 3 {
		t.Errorf("power %+v, want the four repeaters' stations only", p)
	}
	for _, leak := range []string{"companion-nykoebing", "room-nykoebing"} {
		if strings.Contains(body, "X "+leak) {
			t.Errorf("%s is listed as a repeater's station", leak)
		}
	}
}

// Every layer counts a station once, in the area of that layer.
func TestDagiPower1037_EveryLayer(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	pl := acPlace(t, "stubbekoebing")
	reg, _ := e.overview(t, "dkregion="+pl.Region.Code)
	// Region Sjælland: korsoer, vordingborg and the four in Guldborgsund.
	if reg.Power == nil || reg.Power.Repeaters != reg.Row.Repeaters || reg.Row.Repeaters != 6 || reg.Power.WithPower != 3 {
		t.Errorf("region power %+v row %d", reg.Power, reg.Row.Repeaters)
	}
	land, _ := e.overview(t, "landsdel="+pl.Landsdel.Code)
	if land.Power == nil || land.Power.WithPower != 3 || land.Power.Classes.Unknown != 1 {
		t.Errorf("landsdel power %+v", land.Power)
	}
	fyn, _ := e.overview(t, "kommune="+power1037Kommune(t, "odense"))
	if fyn.Power == nil || fyn.Power.WithPower != 1 || fyn.Power.Classes.Independent != 1 {
		t.Errorf("Odense power %+v", fyn.Power)
	}
}

// The station list on the Power cut tab and the per-area counts count the
// same stations (one filter, visibleStations).
func TestDagiPower1037_ParityWithStationAnalytics(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	sa, err := e.srv.buildStationAnalytics(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	// stubbekoebing, nykoebing, sakskoebing, gedser, odense.
	if sa.Power.Total != 5 {
		t.Fatalf("station analytics total %d, want 5", sa.Power.Total)
	}
	sum := 0
	for _, code := range []string{power1037Kommune(t, "stubbekoebing"), power1037Kommune(t, "odense"), power1037Kommune(t, "vordingborg"), power1037Kommune(t, "korsoer")} {
		resp, _ := e.overview(t, "kommune="+code)
		c := resp.Power.Classes
		sum += c.Independent + c.RidesThrough + c.BatteryOnly + c.DaylightOnly + c.GoesDown + c.Unknown
	}
	if sum != sa.Power.Total {
		t.Errorf("kommuner count %d stations, the Power cut tab %d", sum, sa.Power.Total)
	}
}

// Shares may be shown only from 5 stations with power data and half the
// area's repeaters (owner, 2026-12-24).
func TestDagiPower1037_EnoughBounds(t *testing.T) {
	for _, c := range []struct {
		with, repeaters int
		want            bool
	}{
		{4, 4, false}, {4, 8, false}, {5, 5, true}, {5, 10, true}, {5, 11, false}, {6, 11, true}, {0, 0, false}, {10, 21, false}, {10, 20, true},
	} {
		if got := dagiPowerEnough(c.with, c.repeaters); got != c.want {
			t.Errorf("dagiPowerEnough(%d, %d) = %v, want %v", c.with, c.repeaters, got, c.want)
		}
	}
}

// Station details off: no block, not even an empty one.
func TestDagiPower1037_DetailsOff(t *testing.T) {
	e := newPower1037Env(t, claimsOn(nil))
	resp, body := e.overview(t, "kommune="+power1037Kommune(t, "stubbekoebing"))
	if resp.Power != nil || strings.Contains(body, `"power"`) {
		t.Fatalf("power with details off: %s", body)
	}
}

// The block follows a blacklist change and a new claim at once (the cache
// is keyed by the visibility generation and the claim epoch).
func TestDagiPower1037_CacheFollowsVisibilityAndClaims(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	q := "kommune=" + power1037Kommune(t, "stubbekoebing")
	before, _ := e.overview(t, q)
	if before.Power.WithPower != 3 {
		t.Fatalf("before %+v", before.Power)
	}
	e.insert(t, power1037Claim("b000000000000008", "gedser", 6)) // gedser now independent
	after, _ := e.overview(t, q)
	if after.Power.WithPower != 4 || after.Power.Classes.Independent != 2 {
		t.Errorf("after a claim %+v", after.Power)
	}
	e.srv.cfg.SetNodeBlacklist([]string{alPK("nykoebing")})
	e.srv.store.InvalidateNodeCache()
	black, body := e.overview(t, q)
	if strings.Contains(body, alPK("nykoebing")) || strings.Contains(body, "R nykoebing") {
		t.Errorf("a blacklisted station is listed: %s", body)
	}
	for _, s := range black.Power.Stations {
		if s.PubKey == alPK("nykoebing") {
			t.Errorf("listed: %+v", s)
		}
	}
	if black.Power.Classes.Independent != 1 {
		t.Errorf("a blacklisted station is counted: %+v", black.Power)
	}
}

// The list is capped; the counts cover every station.
func TestDagiPower1037_ListCapped(t *testing.T) {
	old := dagiPowerMaxListed
	dagiPowerMaxListed = 2
	t.Cleanup(func() { dagiPowerMaxListed = old })
	e := newPower1037Env(t, detailsOn(nil))
	resp, _ := e.overview(t, "kommune="+power1037Kommune(t, "stubbekoebing"))
	if len(resp.Power.Stations) != 2 || !resp.Power.Truncated || resp.Power.WithPower != 3 {
		t.Errorf("capped list %+v", resp.Power)
	}
}

// --- M3: the power of the repeaters an area depends on ------------------------

func (e *power1037Env) cuts(t *testing.T, code string) (AreaCutsResponse, string) {
	t.Helper()
	w := dagiGet(t, e.router, "/api/analytics/dagi-links/cuts?layer=kommune&area="+code)
	if w.Code != http.StatusOK {
		t.Fatalf("cuts: %d %s", w.Code, w.Body)
	}
	var resp AreaCutsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	return resp, w.Body.String()
}

func TestDagiPower1037_CutCarriesPowerClass(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	resp, body := e.cuts(t, power1037Kommune(t, "stubbekoebing"))
	if len(resp.Areas) != 1 || len(resp.Areas[0].Cuts) != 1 {
		t.Fatalf("cuts %s", body)
	}
	if c := resp.Areas[0].Cuts[0]; c.Repeater.Pubkey != alPK("stubbekoebing") || c.Power != PowerRidesThrough {
		t.Errorf("cut %+v, want stubbekoebing rides-through", c)
	}
	// The snapshot the country answer is encoded from is not changed.
	snap := e.srv.areaLinks()
	for _, a := range snap.layers[DagiKommune].cuts.Areas {
		for _, c := range a.Cuts {
			if c.Power != "" {
				t.Errorf("the shared snapshot was written: %+v", c)
			}
		}
	}
}

func TestDagiPower1037_CutWithoutShownStationIsUnknown(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	stale := power1037Claim("b000000000000009", "stubbekoebing", 6)
	stale.lat += 0.45 // a newer claim proven far away: the station card withholds it
	e.insert(t, stale)
	resp, _ := e.cuts(t, power1037Kommune(t, "stubbekoebing"))
	if c := resp.Areas[0].Cuts[0]; c.Power != PowerUnknown {
		t.Errorf("cut power %q, want unknown", c.Power)
	}
}

func TestDagiPower1037_CutPowerOffWithDetailsOff(t *testing.T) {
	e := newPower1037Env(t, claimsOn(nil))
	_, body := e.cuts(t, power1037Kommune(t, "stubbekoebing"))
	if strings.Contains(body, `"power"`) {
		t.Errorf("power with station details off: %s", body)
	}
}

// A hidden cut vertex is neither named nor its class served.
func TestDagiPower1037_HiddenCutVertex(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	e.srv.cfg.SetNodeBlacklist([]string{alPK("stubbekoebing")})
	e.srv.store.InvalidateNodeCache()
	_, body := e.cuts(t, power1037Kommune(t, "stubbekoebing"))
	if strings.Contains(body, alPK("stubbekoebing")) || strings.Contains(body, PowerRidesThrough) {
		t.Errorf("hidden cut vertex served: %s", body)
	}
}

// --- M3: the owner's hint -----------------------------------------------------

// power1037Account adds accounts to the env and signs in a companion.
func power1037Account(t *testing.T, e *power1037Env) (*acc1018Env, string) {
	t.Helper()
	e.srv.cfg.Accounts = accountsOn(nil)
	e.srv.cfg.APIKey = accountAdminKey
	if err := dbschema.EnsureAccounts(e.srv.db.conn); err != nil {
		t.Fatal(err)
	}
	a := &acc1018Env{t: t, srv: e.srv, router: e.router, now: e.now}
	a.svc = newAccountService(e.srv.cfg, e.srv.db.conn, filepath.Join(t.TempDir(), "meshcore.db"))
	a.svc.now = func() time.Time { return a.now }
	a.svc.readKey = func() ([]byte, error) { return accKey, nil }
	a.svc.publicHost = "scope.example"
	e.srv.accounts = a.svc
	e.srv.areaLinks() // what the graph tick publishes
	return a, a.signedIn(pk789("a"))
}

func power1037Links(t *testing.T, a *acc1018Env, tok string) ([]AccountLink, string) {
	t.Helper()
	w := a.req("GET", "/api/account", "", withCookie(tok))
	var acc AccountResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &acc) != nil {
		t.Fatalf("account: %d %s", w.Code, w.Body)
	}
	return acc.Links, w.Body.String()
}

func power1037Link(links []AccountLink, pk string) *AccountLink {
	for i := range links {
		if links[i].PubKey == pk {
			return &links[i]
		}
	}
	return nil
}

func TestDagiPower1037_OwnerHint(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	// stubbekoebing's newer station gives no power source and is withheld
	// (stale): its power is not known.
	power1037Withhold(t, e, "b000000000000009", "stubbekoebing", 0)
	a, tok := power1037Account(t, e)
	t0 := a.now.Add(-time.Hour)
	a.linkFixture(lnkID(1), accAID, alPK("stubbekoebing"), account.TierVerified, t0)
	a.linkFixture(lnkID(2), accAID, alPK("nykoebing"), account.TierVerified, t0) // no cut
	links, body := power1037Links(t, a, tok)
	stub := power1037Link(links, alPK("stubbekoebing"))
	if stub == nil || stub.PowerHint == nil || stub.PowerHint.CutOff != 3 || stub.PowerHint.Hours != 168 {
		t.Fatalf("stubbekoebing hint %+v (%s)", stub, body)
	}
	if l := power1037Link(links, alPK("nykoebing")); l == nil || l.PowerHint != nil {
		t.Errorf("a repeater that is no cut gets a hint: %+v", l)
	}
}

// power1037Withhold adds a newer approved station for name with power
// sources mask, proven 50 km from the node: the station card withholds it.
func power1037Withhold(t *testing.T, e *power1037Env, id, name string, mask int) {
	t.Helper()
	stale := power1037Claim(id, name, mask)
	stale.lat += 0.45
	e.insert(t, stale)
}

// #1705: the owner already gave the power source of a withheld station, so
// the hint does not ask again; without a power source it does.
func TestDagiPower1705_WithheldStation(t *testing.T) {
	for _, c := range []struct {
		mask int
		hint bool
	}{{6, false}, {1, false}, {0, true}} {
		e := newPower1037Env(t, detailsOn(nil))
		power1037Withhold(t, e, "b000000000000009", "stubbekoebing", c.mask)
		a, tok := power1037Account(t, e)
		t0 := a.now.Add(-time.Hour)
		a.linkFixture(lnkID(1), accAID, alPK("stubbekoebing"), account.TierVerified, t0)
		// vordingborg's only station (solar + battery) is withheld too.
		a.linkFixture(lnkID(2), accAID, alPK("vordingborg"), account.TierVerified, t0)
		links, body := power1037Links(t, a, tok)
		if l := power1037Link(links, alPK("stubbekoebing")); l == nil || (l.PowerHint != nil) != c.hint {
			t.Errorf("mask %d: stubbekoebing %+v, want hint %v (%s)", c.mask, l, c.hint, body)
		}
		if l := power1037Link(links, alPK("vordingborg")); l == nil || l.PowerHint != nil {
			t.Errorf("mask %d: vordingborg (withheld, with power) gets a hint: %+v", c.mask, l)
		}
		// Nothing of the withheld station is served: the cut stays unknown.
		if resp, _ := e.cuts(t, power1037Kommune(t, "stubbekoebing")); resp.Areas[0].Cuts[0].Power != PowerUnknown {
			t.Errorf("mask %d: cut power %q, want unknown", c.mask, resp.Areas[0].Cuts[0].Power)
		}
	}
}

// #1705: only a repeater in the main network that cuts off at least 3 gets
// the hint. korsoer cuts off 2 (Odense and Nyborg); Bornholm's star is a
// separate network whose centre cuts off 3 there.
func TestDagiPower1705_HintOnlyForMainNetworkCuts(t *testing.T) {
	nodes, edges := lollandFalster()
	nodes = append(nodes, acNodes("aakirkeby", "roenne", "nexoe", "svaneke", "gudhjem")...)
	for _, leaf := range []string{"roenne", "nexoe", "svaneke", "gudhjem"} {
		edges = append(edges, alEdge("aakirkeby", leaf, 40))
	}
	snap := acBuild(t, nodes, edges)
	p := buildDagiPower(nil, nil) // no station shown: every power unknown
	if h := powerHint(snap, p, alPK("stubbekoebing")); h == nil || h.CutOff != 3 {
		t.Fatalf("stubbekoebing hint %+v, want cutOff 3", h)
	}
	if n := snap.cutOffCount(alPK("korsoer")); n != 2 {
		t.Fatalf("korsoer cuts off %d, want 2", n)
	}
	for _, name := range []string{"korsoer", "aakirkeby", "roenne", "nyborg"} {
		if h := powerHint(snap, p, alPK(name)); h != nil {
			t.Errorf("%s gets a hint: %+v", name, h)
		}
	}
}

// A cut vertex whose owner has told us its power gets no hint.
func TestDagiPower1037_OwnerHintNotWhenPowerKnown(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	a, tok := power1037Account(t, e)
	a.linkFixture(lnkID(1), accAID, alPK("stubbekoebing"), account.TierVerified, a.now.Add(-time.Hour))
	links, _ := power1037Links(t, a, tok)
	if l := power1037Link(links, alPK("stubbekoebing")); l == nil || l.PowerHint != nil {
		t.Errorf("hint for a known power source: %+v", l)
	}
}

// The hint is only in the owner's own account answer: never on a public
// answer, and not for another account's node.
func TestDagiPower1037_OwnerHintOnlyForTheOwner(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	power1037Withhold(t, e, "b000000000000009", "stubbekoebing", 0)
	a, tok := power1037Account(t, e)
	other := strings.Repeat("7c", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("9"), nil, 1)
	a.linkFixture(lnkID(1), other, alPK("stubbekoebing"), account.TierVerified, a.now.Add(-time.Hour))
	links, body := power1037Links(t, a, tok)
	if len(links) != 0 || strings.Contains(body, "powerHint") {
		t.Errorf("another account's node in my answer: %s", body)
	}
	for _, path := range []string{"/api/nodes/" + alPK("stubbekoebing"), "/api/analytics/dagi-links/cuts?layer=kommune&area=" + power1037Kommune(t, "stubbekoebing")} {
		if w := dagiGet(t, e.router, path); strings.Contains(w.Body.String(), "powerHint") {
			t.Errorf("%s carries the hint", path)
		}
	}
	if w := a.req("GET", "/api/account", ""); w.Code != http.StatusUnauthorized {
		t.Errorf("signed out: %d", w.Code)
	}
}

// Details off: no hint (the owner could not add a power source).
func TestDagiPower1037_OwnerHintOffWithDetailsOff(t *testing.T) {
	e := newPower1037Env(t, claimsOn(nil))
	a, tok := power1037Account(t, e)
	a.linkFixture(lnkID(1), accAID, alPK("stubbekoebing"), account.TierVerified, a.now.Add(-time.Hour))
	if _, body := power1037Links(t, a, tok); strings.Contains(body, "powerHint") {
		t.Errorf("hint with details off: %s", body)
	}
}

// Before the graph tick has published the cuts, the account page shows no
// hint and never builds the neighbour graph itself.
func TestDagiPower1037_OwnerHintNotOnColdGraph(t *testing.T) {
	e := newPower1037Env(t, detailsOn(nil))
	power1037Withhold(t, e, "b000000000000009", "stubbekoebing", 0)
	a, tok := power1037Account(t, e)
	e.srv.areaLinksSnap.Store(nil)
	e.srv.neighborGraph.Store(nil)
	a.linkFixture(lnkID(1), accAID, alPK("stubbekoebing"), account.TierVerified, a.now.Add(-time.Hour))
	if _, body := power1037Links(t, a, tok); strings.Contains(body, "powerHint") {
		t.Errorf("hint on a cold graph: %s", body)
	}
	if e.srv.neighborGraph.Load() != nil || e.srv.areaLinksSnap.Load() != nil {
		t.Error("the account request built the neighbour graph")
	}
}
