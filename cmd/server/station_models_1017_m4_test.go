package main

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/dhm"
)

// #1017 M4 — the owner's station values in the predicted reach and the
// terrain profile (station_radio.go): the pattern, the bearing, the
// coverage `station` block, the directional counts of the nodes in reach,
// and the profile's Link and endpoint Radio.

// ── The pattern ───────────────────────────────────────────────────────────

func TestStationPattern1017M4_Shape(t *testing.T) {
	for _, bw := range []float64{10, 40, 60, 90, 180} {
		if got := stationPatternDb(0, bw); got != 0 {
			t.Fatalf("boresight at %v°: %v dB, want 0", bw, got)
		}
		for _, off := range []float64{bw / 2, -bw / 2, 360 + bw/2, -360 - bw/2} {
			if got := stationPatternDb(off, bw); math.Abs(got+3) > 1e-12 {
				t.Fatalf("%v° off a %v° beam: %v dB, want −3", off, bw, got)
			}
		}
	}
	// The floor: Am = 20 dB behind the antenna, and never deeper.
	for _, off := range []float64{180, -180, 179, 120, 540} {
		if got := stationPatternDb(off, 60); got != -stationPatternFloorDb {
			t.Fatalf("%v° off a 60° beam: %v dB, want the −%v dB floor", off, got, stationPatternFloorDb)
		}
	}
	if stationPatternFloorDb != 20 {
		t.Fatalf("Am is %v dB, want 20 (M0 §6)", stationPatternFloorDb)
	}
	// Just above the floor it is the parabola: 12·(φ/θ)².
	if got, want := stationPatternDb(70, 60), -12*(70.0/60)*(70.0/60); math.Abs(got-want) > 1e-12 {
		t.Fatalf("70° off a 60° beam: %v, want %v", got, want)
	}
	// Wrapping: 350° off is 10° the other way.
	if a, b := stationPatternDb(350, 60), stationPatternDb(-10, 60); a != b {
		t.Fatalf("350° → %v, −10° → %v", a, b)
	}
	// Monotone away from boresight up to the floor.
	prev := 1.0
	for off := 0.0; off <= 180; off += 0.5 {
		v := stationPatternDb(off, 60)
		if v > prev {
			t.Fatalf("not monotone at %v°: %v after %v", off, v, prev)
		}
		prev = v
	}
}

// TestStationPattern1017M4_MatchesTheClient: public/coverage.js colours the
// raster and recounts the list with its own copy of the constants; they are
// the server's (operator constants, customizer later: rule 8).
func TestStationPattern1017M4_MatchesTheClient(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "..", "public", "coverage.js"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`var PATTERN = \{\s*floorDb: ([0-9.]+),\s*beamwidthDeg: \{ yagi: ([0-9]+), panel: ([0-9]+) \}`).FindSubmatch(src)
	if m == nil {
		t.Fatal("no PATTERN block in coverage.js")
	}
	floor, _ := strconv.ParseFloat(string(m[1]), 64)
	yagi, _ := strconv.Atoi(string(m[2]))
	panel, _ := strconv.Atoi(string(m[3]))
	if floor != stationPatternFloorDb || yagi != stationDefaultBeamwidthDeg["yagi"] || panel != stationDefaultBeamwidthDeg["panel"] ||
		len(stationDefaultBeamwidthDeg) != 2 {
		t.Fatalf("client PATTERN %v/%d/%d, server %v/%v", floor, yagi, panel, stationPatternFloorDb, stationDefaultBeamwidthDeg)
	}
}

func TestStationBearing1017M4(t *testing.T) {
	c := dhm.LatLon{Lat: reachLat, Lon: reachLon}
	near := func(a, b float64) bool { d := math.Abs(math.Mod(a-b+540, 360) - 180); return d < 2 }
	for _, tc := range []struct {
		dE, dN, want float64
	}{{0, 5000, 0}, {5000, 0, 90}, {0, -5000, 180}, {-5000, 0, 270}, {3000, 3000, 45}} {
		lat, lon := reachPos(tc.dE, tc.dN)
		if got := initialBearingDeg(c, dhm.LatLon{Lat: lat, Lon: lon}); !near(got, tc.want) || got < 0 || got >= 360 {
			t.Fatalf("bearing to %+v: %v, want ≈%v", tc, got, tc.want)
		}
	}
	// True north, not UTM grid north: due north along a meridian is 0.
	if got := initialBearingDeg(c, dhm.LatLon{Lat: reachLat + 0.1, Lon: reachLon}); math.Abs(got) > 1e-9 {
		t.Fatalf("along the meridian: %v", got)
	}
}

func TestOwnerRadio1017M4_Of(t *testing.T) {
	if o := ownerRadioOf(antennaclaim.StationDetails{AntennaType: "omni", Power: []string{"mains"}}); o != nil {
		t.Fatalf("details without radio values: %+v", o)
	}
	o := ownerRadioOf(antennaclaim.StationDetails{AntennaType: "yagi", AzimuthDeg: intp(90)})
	if o == nil || !o.directional() || o.beamwidthDeg != 60 || !o.beamwidthAssumed {
		t.Fatalf("yagi without beamwidth: %+v", o)
	}
	o = ownerRadioOf(antennaclaim.StationDetails{AntennaType: "panel", AzimuthDeg: intp(0)})
	if o == nil || o.beamwidthDeg != 90 || !o.beamwidthAssumed || o.patternToward(45) != -3 {
		t.Fatalf("panel without beamwidth: %+v", o)
	}
	o = ownerRadioOf(antennaclaim.StationDetails{AntennaType: "yagi", AzimuthDeg: intp(0), BeamwidthDeg: intp(40)})
	if o.beamwidthDeg != 40 || o.beamwidthAssumed || o.patternToward(20) != -3 || o.patternToward(340) != -3 {
		t.Fatalf("stated beamwidth: %+v", o)
	}
	o = ownerRadioOf(antennaclaim.StationDetails{TxPowerDbm: f64p(30)})
	if o == nil || o.directional() || o.patternToward(180) != 0 {
		t.Fatalf("power only: %+v", o)
	}
	var none *ownerRadio
	if none.directional() || none.patternToward(10) != 0 || none.stationBlock() != nil {
		t.Fatal("a nil radio is omni and has no block")
	}
	// Precedence on the server: the owner's stated values over the
	// operator's, one field at a time; receiver gain and sensitivity stay.
	op := CoverageRadio{TxPowerDbm: 22, AntennaGainDbi: 3, RxGainDbi: 2, LossDb: 1, SensitivityDbm: -130}
	got := op.over(&ownerRadio{gainDbi: f64p(8), cableLossDb: f64p(0)})
	if got != (CoverageRadio{TxPowerDbm: 22, AntennaGainDbi: 8, RxGainDbi: 2, LossDb: 0, SensitivityDbm: -130}) {
		t.Fatalf("over: %+v", got)
	}
	if op.over(nil) != op {
		t.Fatal("over(nil) changed the operator's radio")
	}
}

// ── Predicted reach ───────────────────────────────────────────────────────

// reachClaimEnv is a reach on flat ground with station details enabled and
// a node at the centre.
func reachClaimEnv(t *testing.T) (*coverageEnv, *antennaClaimService, string) {
	t.Helper()
	env := newCoverageEnv(t, newFakeElevation(t, flatElev(3)), CoverageConfig{ResolutionM: intp(60)}, nil, nil)
	if err := dbschema.EnsureNodeAntennaClaims(env.srv.db.conn); err != nil {
		t.Fatal(err)
	}
	env.srv.cfg.APIKey = claimAdminKey
	env.srv.cfg.AntennaClaims = detailsOn(nil)
	svc := newAntennaClaimService(env.srv.cfg, env.srv.db.conn, filepath.Join(t.TempDir(), antennaclaim.QueueDirName))
	env.srv.claims = svc
	centre := reachPK('c')
	addReachNode(t, env, centre, "Yagi mast", "repeater", 0, 0)
	env.srv.store.InvalidateNodeCache()
	return env, svc, centre
}

// reachStation inserts an approved station-details claim for pk, proven at
// the reach centre.
func reachStation(t *testing.T, env *coverageEnv, svc *antennaClaimService, id, pk string, mod func(*claimRow898)) {
	t.Helper()
	lat, lon := reachPos(0, 0)
	row := claimRow898{id: id, pk: pk, status: antennaclaim.StatusApproved, detailsOp: "set", dIn: true,
		antennaType: "yagi", lat: lat, lon: lon}
	if mod != nil {
		mod(&row)
	}
	insertClaimRow898(t, env.srv.db.conn, time.Now(), row)
	svc.invalidateOwners()
}

func TestCoverage1017M4_StationBlock(t *testing.T) {
	env, svc, centre := reachClaimEnv(t)
	q := reachQuery(centre, "r=5")
	if r := decodeCoverage(t, env.get(q)); r.Station != nil {
		t.Fatalf("no claim, a station block: %+v", r.Station)
	}
	if w := env.get(q); strings.Contains(w.Body.String(), `"station"`) {
		t.Fatalf("no claim: %s", w.Body.String())
	}
	reachStation(t, env, svc, "a000000000000001", centre, func(r *claimRow898) {
		r.txPower, r.gain, r.cableLoss, r.azimuth = f64p(30), f64p(8), f64p(1.5), intp(90)
	})
	// A cache hit still carries it: the block is served from the snapshot,
	// never cached with the result.
	w := env.get(q)
	if w.Header().Get("X-CoreScope-Cache") != "hit" {
		t.Fatalf("expected a cache hit, got %q", w.Header().Get("X-CoreScope-Cache"))
	}
	st := decodeCoverage(t, w).Station
	if st == nil || *st.TxPowerDbm != 30 || *st.AntennaGainDbi != 8 || *st.LossDb != 1.5 || *st.AzimuthDeg != 90 ||
		*st.BeamwidthDeg != 60 || !st.BeamwidthAssumed {
		t.Fatalf("station %+v", st)
	}
	// A point centre at the same place has no owner.
	if r := decodeCoverage(t, env.get(reachQuery("56.1629,10.2039", "r=5"))); r.Station != nil {
		t.Fatalf("point centre: %+v", r.Station)
	}
	// An older row without radio values: no block.
	pk2 := reachPK('d')
	addReachNode(t, env, pk2, "Old", "repeater", 0, 0)
	env.srv.store.InvalidateNodeCache()
	reachStation(t, env, svc, "a000000000000002", pk2, func(r *claimRow898) { r.antennaType, r.gain = "omni", nil })
	if w := env.get(reachQuery(pk2, "r=5")); strings.Contains(w.Body.String(), `"station"`) {
		t.Fatalf("details without radio values: %s", w.Body.String())
	}
	// Details off: no block.
	svc.detailsEnabled = false
	if r := decodeCoverage(t, env.get(q)); r.Station != nil {
		t.Fatalf("details off: %+v", r.Station)
	}
	svc.detailsEnabled = true
	// Stale: the node moved more than the claim's stale distance.
	lat, lon := reachPos(0, 5000)
	if _, err := env.srv.db.conn.Exec(`UPDATE nodes SET lat = ?, lon = ? WHERE public_key = ?`, lat, lon, centre); err != nil {
		t.Fatal(err)
	}
	env.srv.store.InvalidateNodeCache()
	if r := decodeCoverage(t, env.get(q)); r.Station != nil {
		t.Fatalf("stale: %+v", r.Station)
	}
}

// TestCoverage1017M4_DirectionalCounts: the server applies the owner's
// values and the yagi's pattern to the reach list's counts (owner decision
// 8). Two nodes at the same distance east and west on flat ground have the
// same loss; a yagi pointing east keeps the east node good and drops the
// west one 20 dB, to none. Each node carries its bearing.
func TestCoverage1017M4_DirectionalCounts(t *testing.T) {
	env, svc, centre := reachClaimEnv(t)
	east, west := reachPK('e'), reachPK('f')
	addReachNode(t, env, east, "East", "repeater", 5000, 0)
	addReachNode(t, env, west, "West", "repeater", -5000, 0)
	env.srv.store.InvalidateNodeCache()
	q := reachQuery(centre, "r=8")
	omni := decodeCoverage(t, env.get(q)).Reach
	if omni == nil || len(omni.Nodes) != 2 {
		t.Fatalf("reach %+v", omni)
	}
	loss := omni.Nodes[0].LossDb
	if math.Abs(omni.Nodes[1].LossDb-loss) > 0.2 {
		t.Fatalf("flat ground, unequal losses: %+v", omni.Nodes)
	}
	if omni.BudgetDb != 153 {
		t.Fatalf("operator budget %v, want 153", omni.BudgetDb)
	}
	// The owner's power puts the boresight margin at 15 dB (good); 20 dB
	// down is −5 dB (none).
	// (No gain and 20 dB of cable loss keep the power inside the claim
	// bounds over the ~108 dB of a flat 5 km path.)
	tx := math.Round((loss+15-(0+3-20+125))*10) / 10
	if tx < antennaclaim.MinTxPowerDbm || tx > antennaclaim.MaxTxPowerDbm {
		t.Fatalf("loss %v puts the owner power %v outside the claim bounds", loss, tx)
	}
	reachStation(t, env, svc, "a000000000000001", centre, func(r *claimRow898) {
		r.txPower, r.gain, r.cableLoss, r.azimuth = f64p(tx), f64p(0), f64p(20), intp(90)
	})
	r := decodeCoverage(t, env.get(q)).Reach
	if want := tx + 0 + 3 - 20 + 125; math.Abs(r.BudgetDb-want) > 1e-9 {
		t.Fatalf("budget %v, want the owner's %v", r.BudgetDb, want)
	}
	for _, n := range r.Nodes {
		want := map[string]float64{east: 90, west: 270}[n.PublicKey]
		if math.Abs(n.BearingDeg-want) > 2 {
			t.Fatalf("%s bearing %v, want ≈%v", n.Name, n.BearingDeg, want)
		}
	}
	if r.Counts != (CoverageReachCounts{Good: 1, None: 1}) {
		t.Fatalf("directional counts %+v, want 1 good (east) and 1 none (west): %+v", r.Counts, r.Nodes)
	}
	// The same owner values without a direction: both good.
	reachStation(t, env, svc, "a000000000000002", centre, func(r *claimRow898) {
		r.antennaType, r.txPower, r.gain, r.cableLoss = "omni", f64p(tx), f64p(0), f64p(20)
	})
	if r := decodeCoverage(t, env.get(q)).Reach; r.Counts != (CoverageReachCounts{Good: 2}) {
		t.Fatalf("omni owner counts %+v", r.Counts)
	}
}

// ── Terrain profile ───────────────────────────────────────────────────────

// hillySurface is a profile with two ridges, where Bullington and the
// complete method differ.
func hillySurface(n int) []float32 {
	s := make([]float32, n)
	for i := range s {
		x := float64(i) / float64(n-1)
		s[i] = float32(20 + 6*math.Exp(-math.Pow((x-0.3)/0.05, 2)) + 8*math.Exp(-math.Pow((x-0.7)/0.08, 2)) + 2*math.Sin(9*x))
	}
	return s
}

// TestProfile1017M4_LossIsTheReachModel: the profile's Link.LossDb is
// dhm.Link.PathLoss — the function every node in reach is evaluated with —
// on the same samples, under the reach's configured model.
func TestProfile1017M4_LossIsTheReachModel(t *testing.T) {
	surface := hillySurface(801)
	link := dhm.Link{DistanceM: 30000, HeightA: 20 + 2, HeightB: 20 + 2, LambdaM: dhm.Wavelength(869.618), K: dhm.DefaultKFactor}
	op := resolveCoverageRadio(nil, quietLogf)
	a, b := endpointRadio(op, nil, 90), endpointRadio(op, nil, 270)
	var losses []float64
	for _, model := range []string{"bullington", "delta"} {
		s := resolveTerrainLinkSettings(nil, &CoverageConfig{Model: &model})
		got := s.budget(link, surface, a, b)
		want, ok := link.PathLoss(surface, dhm.PathModel(model))
		if !ok || got == nil || got.LossDb != math.Round(want*10)/10 || got.Model != dhm.PathModel(model).ID() {
			t.Fatalf("%s: link %+v, PathLoss %v", model, got, want)
		}
		losses = append(losses, got.LossDb)
	}
	if losses[0] == losses[1] {
		t.Fatalf("the two models agree on a hilly path (%v): the test cannot tell them apart", losses)
	}
	// The default is the reach's default model.
	if s := resolveTerrainLinkSettings(nil, nil); s.model != dhm.PathDelta || s.envLossDb != coverageEnvLossDefaultDb {
		t.Fatalf("defaults %+v", s)
	}
	// A missing sample: no link.
	surface[400] = float32(math.NaN())
	if got := resolveTerrainLinkSettings(nil, nil).budget(link, surface, a, b); got != nil {
		t.Fatalf("a gap still has a link: %+v", got)
	}
}

func TestProfile1017M4_MarginsAreTheReachBudget(t *testing.T) {
	op := CoverageRadio{TxPowerDbm: 22, AntennaGainDbi: 3, RxGainDbi: 3, LossDb: 0, SensitivityDbm: -130}
	owner := &ownerRadio{txPowerDbm: f64p(30), gainDbi: f64p(8), cableLossDb: f64p(1.5), azimuthDeg: intp(0), beamwidthDeg: 60}
	a := endpointRadio(op, owner, 30) // 30° off boresight: −3 dB
	b := endpointRadio(op, nil, 210)
	if a.Source != "owner" || a.TxPowerDbm != 30 || a.GainDBi != 8 || a.CableLossDb != 1.5 || a.PatternDb == nil || *a.PatternDb != -3 ||
		*a.AzimuthDeg != 0 || *a.BeamwidthDeg != 60 || a.BeamwidthAssumed {
		t.Fatalf("owner end %+v", a)
	}
	if b.Source != "operator" || b.TxPowerDbm != 22 || b.GainDBi != 3 || b.PatternDb != nil || b.AzimuthDeg != nil {
		t.Fatalf("operator end %+v", b)
	}
	// A→B: 30 + (8 − 1.5 − 3) + 3 − 140 + 130 − 25 = 1.5; B→A: 22 + 3.5 + 3 − 140 + 130 − 25 = −6.5.
	if got := linkMarginDb(a, b, 140, -130, 25); math.Abs(got-1.5) > 1e-9 {
		t.Fatalf("A→B %v", got)
	}
	if got := linkMarginDb(b, a, 140, -130, 25); math.Abs(got+6.5) > 1e-9 {
		t.Fatalf("B→A %v", got)
	}
}

// profileClaimEnv is a profile env with station details enabled and a node
// at A with an approved station-details claim made by mod.
func profileClaimEnv(t *testing.T, mod func(*claimRow898)) (*claim789Env, string) {
	t.Helper()
	env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Yagi", "repeater", est789Lat, est789Lon)
	row := stationRow("a000000000000001", pk)
	row.antennaType, row.gain = "yagi", f64p(8)
	if mod != nil {
		mod(&row)
	}
	env.insert898(t, row)
	return env, pk
}

// TestProfile1017M4_EndpointRadioAndLink: the node end carries the owner's
// radio, the point end the operator's; the margins are the reach's budget
// with each end's values; turning the yagi away from B costs both
// directions 20 dB; a stale claim falls back to the operator.
func TestProfile1017M4_EndpointRadioAndLink(t *testing.T) {
	toward, pk := profileClaimEnv(t, func(r *claimRow898) { r.txPower, r.cableLoss, r.azimuth = f64p(30), f64p(1), intp(90) })
	b := offsetPt(est789Lat, est789Lon, 3000, 0)
	resp := decodeProfile(t, toward.get(pathQuery(pk, b)))
	ra, rb, l := resp.A.Radio, resp.B.Radio, resp.Link
	if ra == nil || rb == nil || l == nil {
		t.Fatalf("radio/link missing: %+v %+v %+v", ra, rb, l)
	}
	if ra.Source != "owner" || ra.TxPowerDbm != 30 || ra.GainDBi != 8 || ra.CableLossDb != 1 || *ra.AzimuthDeg != 90 ||
		*ra.BeamwidthDeg != 60 || !ra.BeamwidthAssumed || ra.PatternDb == nil || *ra.PatternDb < -0.1 {
		t.Fatalf("A radio %+v (pattern %v)", ra, ra.PatternDb)
	}
	if rb.Source != "operator" || rb.TxPowerDbm != 22 || rb.GainDBi != 3 || rb.CableLossDb != 0 || rb.PatternDb != nil {
		t.Fatalf("B radio %+v", rb)
	}
	if !reflect.DeepEqual(ra.OwnerStated, []string{"txPowerDbm", "gainDbi", "cableLossDb"}) || rb.OwnerStated != nil {
		t.Fatalf("owner-stated fields: A %v, B %v", ra.OwnerStated, rb.OwnerStated)
	}
	if l.Model != dhm.CoverageModelDelta || l.SensitivityDbm != -125 || l.EnvironmentLossDb != 25 {
		t.Fatalf("link %+v", l)
	}
	wantAB := math.Round(linkMarginDb(ra, rb, l.LossDb, -125, 25)*10) / 10
	wantBA := math.Round(linkMarginDb(rb, ra, l.LossDb, -125, 25)*10) / 10
	if l.MarginABDb != wantAB || l.MarginBADb != wantBA || l.MarginABDb-l.MarginBADb != 8 {
		t.Fatalf("margins %+v, want %v / %v", l, wantAB, wantBA)
	}
	// The loss is the reach model's over the profile's flat 30 m samples.
	surface := make([]float32, resp.SampleCount)
	for i := range surface {
		surface[i] = 30
	}
	ref := dhm.Link{DistanceM: resp.DistanceM, HeightA: 30 + resp.A.AntennaM, HeightB: 30 + resp.B.AntennaM,
		LambdaM: dhm.Wavelength(resp.Physics.FreqMHz), K: resp.Physics.K}
	if want, _ := ref.PathLoss(surface, dhm.PathDelta); math.Abs(l.LossDb-want) > 0.06 {
		t.Fatalf("loss %v, reach model %v", l.LossDb, want)
	}
	// #1830: An operator who explicitly kept the previous sensitivity
	// still gets 5 dB more predicted margin in both directions.
	legacy := resolveTerrainLinkSettings(&RadioConfig{SensitivityDbm: f64p(-130)}, nil).budget(ref, surface, ra, rb)
	if legacy == nil || legacy.SensitivityDbm != -130 || legacy.LossDb != l.LossDb || legacy.EnvironmentLossDb != 25 ||
		math.Abs(legacy.MarginABDb-l.MarginABDb-5) > 1e-9 || math.Abs(legacy.MarginBADb-l.MarginBADb-5) > 1e-9 {
		t.Fatalf("explicit -130 vs default -125: got %+v and %+v, want 5 dB difference in both directions", legacy, l)
	}

	away, pk2 := profileClaimEnv(t, func(r *claimRow898) { r.txPower, r.cableLoss, r.azimuth = f64p(30), f64p(1), intp(270) })
	l2 := decodeProfile(t, away.get(pathQuery(pk2, b))).Link
	if math.Abs((l.MarginABDb-l2.MarginABDb)-20) > 0.2 || math.Abs((l.MarginBADb-l2.MarginBADb)-20) > 0.2 {
		t.Fatalf("pointing away: %+v vs %+v, want both 20 dB lower", l2, l)
	}

	// Stale: the node moved away from where the claim was proven.
	toward.move(t, pk, est789Lat+0.05, est789Lon)
	toward.svc.invalidateOwners()
	resp = decodeProfile(t, toward.get(pathQuery(pk, b)))
	if resp.A.Radio == nil || resp.A.Radio.Source != "operator" || resp.A.Radio.PatternDb != nil {
		t.Fatalf("stale claim still used: %+v", resp.A.Radio)
	}
}

// TestProfile1017M4_OnlyGainStated (#1093 review F2): an owner who stated
// only the antenna gain makes the end Source "owner", but its TX power and
// cable loss stay the operator's, and OwnerStated says so field by field.
func TestProfile1017M4_OnlyGainStated(t *testing.T) {
	op := CoverageRadio{TxPowerDbm: 22, AntennaGainDbi: 3, RxGainDbi: 3, LossDb: 0, SensitivityDbm: -130}
	if got := endpointRadio(op, &ownerRadio{gainDbi: f64p(8)}, 0); got.Source != "owner" || got.TxPowerDbm != 22 || got.GainDBi != 8 ||
		got.CableLossDb != 0 || !reflect.DeepEqual(got.OwnerStated, []string{"gainDbi"}) {
		t.Fatalf("only gain: %+v", got)
	}
	if got := endpointRadio(op, &ownerRadio{azimuthDeg: intp(90), beamwidthDeg: 60}, 0); got.Source != "owner" || got.OwnerStated != nil {
		t.Fatalf("only a direction: %+v", got)
	}

	env, pk := profileClaimEnv(t, nil) // the fixture states gain 8 dBi and nothing else of the radio
	ra := decodeProfile(t, env.get(pathQuery(pk, offsetPt(est789Lat, est789Lon, 3000, 0)))).A.Radio
	if ra == nil || ra.Source != "owner" || ra.TxPowerDbm != 22 || ra.GainDBi != 8 || !reflect.DeepEqual(ra.OwnerStated, []string{"gainDbi"}) {
		t.Fatalf("A radio %+v", ra)
	}
}

// TestProfile1017M4_LinkNeedsNoUpstreamCall: the link is computed from the
// samples the profile already holds: a cached profile makes no upstream
// call and has the same link.
func TestProfile1017M4_LinkNeedsNoUpstreamCall(t *testing.T) {
	src := newFakeElevation(t, func(e, n float64) float32 { return float32(30 + 20*math.Sin(e/700)) })
	env := newTerrainEnv(t, src, dhm.ProfileConfig{RateLimitPerMin: intp(0)}, nil)
	q := pathQuery(aarhusPt, offsetPt(56.1629, 10.2039, 6000, 2000))
	first := decodeProfile(t, env.get(q))
	calls := src.calls.Load()
	w := env.get(q)
	second := decodeProfile(t, w)
	if w.Header().Get("X-CoreScope-Cache") != "hit" || src.calls.Load() != calls {
		t.Fatalf("cache %q, %d upstream calls on a hit", w.Header().Get("X-CoreScope-Cache"), src.calls.Load()-calls)
	}
	if first.Link == nil || second.Link == nil || *first.Link != *second.Link {
		t.Fatalf("links %+v / %+v", first.Link, second.Link)
	}
}

// TestProfile1017M4_LinkIsLinear: the link's cost grows with the samples,
// not faster: 8× the samples costs well under 24× the time (linear is 8×,
// quadratic 64×).
func TestProfile1017M4_LinkIsLinear(t *testing.T) {
	if testing.Short() {
		t.Skip("timing")
	}
	s := resolveTerrainLinkSettings(nil, nil)
	op := resolveCoverageRadio(nil, quietLogf)
	a, b := endpointRadio(op, nil, 0), endpointRadio(op, nil, 180)
	cost := func(n int) float64 {
		surface := hillySurface(n)
		link := dhm.Link{DistanceM: 30000, HeightA: 40, HeightB: 40, LambdaM: dhm.Wavelength(869.618), K: dhm.DefaultKFactor}
		best := math.Inf(1)
		for k := 0; k < 7; k++ {
			start := time.Now()
			for i := 0; i < 100; i++ {
				s.budget(link, surface, a, b)
			}
			best = math.Min(best, float64(time.Since(start).Nanoseconds())/100)
		}
		return best
	}
	small, large := cost(400), cost(3200)
	if ratio := large / small; ratio > 24 {
		t.Fatalf("400 → 3200 samples: %.0f → %.0f ns, ×%.1f (want < 24)", small, large, ratio)
	}
}

func BenchmarkProfileLink1017M4(b *testing.B) {
	s := resolveTerrainLinkSettings(nil, nil)
	op := resolveCoverageRadio(nil, quietLogf)
	ea, eb := endpointRadio(op, nil, 0), endpointRadio(op, nil, 180)
	for _, n := range []int{400, 1024, 3200} {
		surface := hillySurface(n)
		link := dhm.Link{DistanceM: 30000, HeightA: 40, HeightB: 40, LambdaM: dhm.Wavelength(869.618), K: dhm.DefaultKFactor}
		b.Run(strconv.Itoa(n), func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				s.budget(link, surface, ea, eb)
			}
		})
	}
}

var _ = context.Background
