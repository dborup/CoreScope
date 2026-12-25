package main

import (
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// #1389 M2: explain groups away. Each entry gets, when it is logged, the
// reasons that explain it away (observer-quiet, one-packet, thin-coverage,
// network-wide) and what was found about the observers. An explained entry
// stays in the log, so the owner can score it. observer-quiet must not
// explain a real cut away: an observer on mains goes down in the same cut,
// so a quiet observer near the group, or of unknown position, explains
// nothing; the entry says which observers went quiet and how many members
// only they heard, and stays a candidate.

// The group of the tests: three silent repeaters in Herning, aaaa and bbbb
// at one site, cccc 1.5 km north. since is aaaa's last heard; the entry is
// logged 70 minutes later.
var (
	sxSince = stBase.Add(100 * time.Minute)
	sxNow   = sxSince.Add(70 * time.Minute)
)

// sxKm is a position dKm north of the group's first member.
func sxKm(dKm float64) (float64, float64) { return stLat + dKm*stKm, stLon }

func sxMember(pk string, dKm float64, last time.Time, heardBy ...silenceObserverSeen) silenceEntryNode {
	lat, lon := sxKm(dKm)
	return silenceEntryNode{PubKey: pk, Name: "DK_7400_" + pk, Lat: lat, Lon: lon, LastHeard: last, NormalGapSec: 300, HeardBy: heardBy}
}

func sxSeen(obs string, at time.Time) silenceObserverSeen {
	return silenceObserverSeen{Observer: obs, At: at.UnixMilli()}
}

// sxGroup is the three members, each last heard by the given observers at
// its own last heard.
func sxGroup(observers ...string) *silenceEntry {
	seen := func(last time.Time) []silenceObserverSeen {
		var out []silenceObserverSeen
		for _, o := range observers {
			out = append(out, sxSeen(o, last))
		}
		return out
	}
	a, b, c := sxSince, sxSince.Add(2*time.Minute), sxSince.Add(4*time.Minute)
	return &silenceEntry{Kind: silencetrial.KindGroup, OpenedAt: sxNow, Since: sxSince, Repeaters: 3, Sites: 2,
		Members: []silenceEntryNode{sxMember("aaaa", 0, a, seen(a)...), sxMember("bbbb", 0.1, b, seen(b)...), sxMember("cccc", 1.5, c, seen(c)...)}}
}

// sxObs is an observer dKm north of the group, last delivering at last.
func sxObs(dKm float64, last time.Time) silenceObserverState {
	lat, lon := sxKm(dKm)
	return silenceObserverState{LastPacket: last.UnixMilli(), Lat: lat, Lon: lon, HasPos: true}
}

// sxLive is an observer still delivering when the entry is logged.
func sxLive(dKm float64) silenceObserverState { return sxObs(dKm, sxNow.Add(-time.Minute)) }

// sxQuiet is an observer silent since the members went silent.
func sxQuiet(dKm float64) silenceObserverState { return sxObs(dKm, sxSince.Add(3*time.Minute)) }

func sxExplain(e *silenceEntry, obs map[string]silenceObserverState) silencetrial.Explanation {
	return explainSilenceEntry(e, obs, stSettings(nil), sxNow)
}

func TestExplainGroupWithNoReason1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-a", "obs-b"), map[string]silenceObserverState{"obs-a": sxLive(2), "obs-b": sxLive(-5)})
	if x.Explained() || len(x.Reasons) != 0 || x.Reasons == nil || x.CannotTell || len(x.QuietObservers) != 0 || x.NearbyObservers != 2 {
		t.Fatalf("a group two live observers no longer hear is a candidate: %+v", x)
	}
}

func TestExplainNetworkWide1389(t *testing.T) {
	e := &silenceEntry{Kind: silencetrial.KindNetworkWide, OpenedAt: sxNow, Since: sxNow, Repeaters: 90}
	x := sxExplain(e, nil)
	if !reflect.DeepEqual(x.Reasons, []string{silencetrial.ReasonNetworkWide}) {
		t.Fatalf("reasons = %v", x.Reasons)
	}
}

// The observer that heard all three is 25 km away and went quiet with
// them; two other observers near the group are live (so coverage is not
// thin). It is not in the cut: explained.
func TestExplainObserverQuietFarAway1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-far"), map[string]silenceObserverState{
		"obs-far": sxQuiet(25), "obs-n1": sxLive(3), "obs-n2": sxLive(-4)})
	if !reflect.DeepEqual(x.Reasons, []string{silencetrial.ReasonObserverQuiet}) || x.CannotTell {
		t.Fatalf("reasons = %v cannotTell %v", x.Reasons, x.CannotTell)
	}
	want := []silencetrial.QuietObserver{{Observer: "obs-far", LastPacketAt: sxSince.Add(3 * time.Minute).UnixMilli(), Near: false, OnlyMembers: 3}}
	if !reflect.DeepEqual(x.QuietObservers, want) || x.QuietOnlyMembers != 3 {
		t.Fatalf("quiet observers = %+v, only %d", x.QuietObservers, x.QuietOnlyMembers)
	}
}

// The observer that heard all three is in the town and went quiet with
// them: it may be down in the same cut. It cannot tell: no reason, the
// entry says which observer went quiet and how many members only it heard,
// and stays a candidate.
func TestExplainObserverQuietNearCannotTell1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-town"), map[string]silenceObserverState{
		"obs-town": sxQuiet(0.5), "obs-n1": sxLive(3), "obs-n2": sxLive(-4)})
	if x.Explained() || !x.CannotTell {
		t.Fatalf("a quiet observer near the group must not explain it: %+v", x)
	}
	if len(x.QuietObservers) != 1 || x.QuietObservers[0].Observer != "obs-town" || !x.QuietObservers[0].Near ||
		x.QuietObservers[0].OnlyMembers != 3 || x.QuietOnlyMembers != 3 {
		t.Fatalf("quiet observers = %+v, only %d", x.QuietObservers, x.QuietOnlyMembers)
	}
}

// A quiet observer of unknown position may be near: it cannot tell.
func TestExplainObserverQuietUnknownPositionCannotTell1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-nopos"), map[string]silenceObserverState{
		"obs-nopos": {LastPacket: sxSince.Add(3 * time.Minute).UnixMilli()}, "obs-n1": sxLive(3), "obs-n2": sxLive(-4)})
	if x.Explained() || !x.CannotTell || len(x.QuietObservers) != 1 || !x.QuietObservers[0].Near {
		t.Fatalf("%+v", x)
	}
}

// The real cut of a small town: its one observer is on mains and goes down
// with the repeaters. Coverage counts it (it delivered before the
// silence), so at most one observer is near; but the entry cannot tell, so
// thin-coverage must not explain the cut away either.
func TestExplainCannotTellIsNotExplainedByThinCoverage1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-town"), map[string]silenceObserverState{"obs-town": sxQuiet(0.5)})
	if x.Explained() || !x.CannotTell || x.NearbyObservers != 1 {
		t.Fatalf("the real cut of a town with one observer must stay a candidate: %+v", x)
	}
}

// Three members a live observer no longer hears stand as a group on their
// own; the fourth, heard only by a quiet observer far away, changes
// nothing. The quiet observer is listed, but explains nothing.
func TestExplainObserverQuietDoesNotExplainAGroupThatStandsWithoutIt1389(t *testing.T) {
	e := sxGroup("obs-a")
	d := sxSince.Add(5 * time.Minute)
	e.Members = append(e.Members, sxMember("dddd", 2, d, sxSeen("obs-far", d)))
	e.Repeaters = 4
	x := sxExplain(e, map[string]silenceObserverState{"obs-a": sxLive(2), "obs-b": sxLive(-5), "obs-far": sxQuiet(30)})
	if x.Explained() || x.CannotTell || x.QuietOnlyMembers != 1 || len(x.QuietObservers) != 1 || x.QuietObservers[0].OnlyMembers != 1 {
		t.Fatalf("%+v", x)
	}
}

// A member heard by a live observer and by a quiet one is not one only
// quiet observers heard.
func TestExplainMemberAlsoHeardByALiveObserver1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-far", "obs-a"), map[string]silenceObserverState{
		"obs-far": sxQuiet(25), "obs-a": sxLive(2), "obs-n2": sxLive(-4)})
	if x.Explained() || x.CannotTell || x.QuietOnlyMembers != 0 || len(x.QuietObservers) != 1 || x.QuietObservers[0].OnlyMembers != 0 {
		t.Fatalf("%+v", x)
	}
}

// An observer that heard a member longer than observerLookbackHours before
// its last heard does not count for it.
func TestExplainObserverOutsideTheLookbackIsIgnored1389(t *testing.T) {
	e := sxGroup("obs-a")
	for i := range e.Members {
		e.Members[i].HeardBy = append(e.Members[i].HeardBy, sxSeen("obs-old", e.Members[i].LastHeard.Add(-7*time.Hour)))
	}
	x := sxExplain(e, map[string]silenceObserverState{"obs-a": sxLive(2), "obs-b": sxLive(-5), "obs-old": sxQuiet(25)})
	if x.Explained() || len(x.QuietObservers) != 0 {
		t.Fatalf("%+v", x)
	}
}

// An observer the observers table does not know (or that never delivered a
// packet) is neither live nor quiet.
func TestExplainUnknownObserverIsNeitherLiveNorQuiet1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-gone"), map[string]silenceObserverState{"obs-n1": sxLive(3), "obs-n2": sxLive(-4)})
	if x.Explained() || x.CannotTell || len(x.QuietObservers) != 0 {
		t.Fatalf("%+v", x)
	}
}

// All three last heard in the same second through one observer: one packet
// stamped them all. The observers table matches ids in any case.
func TestExplainOnePacket1389(t *testing.T) {
	e := sxGroup()
	at := sxSince.Add(300 * time.Millisecond)
	for i := range e.Members {
		e.Members[i].LastHeard = sxSince
		e.Members[i].HeardBy = []silenceObserverSeen{sxSeen("Obs-A", at), sxSeen("obs-b", sxSince.Add(-20*time.Minute))}
	}
	e.SpreadSec = 0
	x := sxExplain(e, map[string]silenceObserverState{"obs-a": sxLive(2), "obs-b": sxLive(-5)})
	if !reflect.DeepEqual(x.Reasons, []string{silencetrial.ReasonOnePacket}) {
		t.Fatalf("reasons = %v", x.Reasons)
	}
}

func TestExplainOnePacketNeedsOneObservation1389(t *testing.T) {
	obs := map[string]silenceObserverState{"obs-a": sxLive(2), "obs-b": sxLive(-5)}
	// The same second, but through different observers: different
	// observations.
	e := sxGroup()
	for i, o := range []string{"obs-a", "obs-b", "obs-a"} {
		e.Members[i].LastHeard = sxSince
		e.Members[i].HeardBy = []silenceObserverSeen{sxSeen(o, sxSince)}
	}
	e.Members[1].HeardBy = append(e.Members[1].HeardBy, sxSeen("obs-a", sxSince.Add(-10*time.Minute)))
	if x := sxExplain(e, obs); x.Explained() {
		t.Fatalf("different observations: %v", x.Reasons)
	}
	// One observer, but different seconds (the group's normal spread).
	if x := sxExplain(sxGroup("obs-a"), obs); x.Explained() {
		t.Fatalf("different seconds: %v", x.Reasons)
	}
	// A member without any observer cannot be shown to be in it.
	e = sxGroup("obs-a")
	for i := range e.Members {
		e.Members[i].LastHeard = sxSince
		e.Members[i].HeardBy = []silenceObserverSeen{sxSeen("obs-a", sxSince)}
	}
	e.Members[2].HeardBy = nil
	if x := sxExplain(e, obs); x.Explained() {
		t.Fatalf("a member without observers: %v", x.Reasons)
	}
}

// One live observer near the group: thin coverage. An observer near the
// group that last delivered longer than observerLookbackHours before the
// silence does not count, nor does one 30 km away.
func TestExplainThinCoverage1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-a"), map[string]silenceObserverState{
		"obs-a": sxLive(2), "obs-dead": sxObs(1, sxSince.Add(-7*time.Hour)), "obs-far": sxLive(30)})
	if !reflect.DeepEqual(x.Reasons, []string{silencetrial.ReasonThinCoverage}) || x.NearbyObservers != 1 {
		t.Fatalf("reasons = %v nearby %d", x.Reasons, x.NearbyObservers)
	}
	x = sxExplain(sxGroup("obs-far"), map[string]silenceObserverState{"obs-far": sxLive(30)})
	if !reflect.DeepEqual(x.Reasons, []string{silencetrial.ReasonThinCoverage}) || x.NearbyObservers != 0 {
		t.Fatalf("no observer near: reasons = %v nearby %d", x.Reasons, x.NearbyObservers)
	}
	// observerKm is the radius: at 40 km both count.
	x = explainSilenceEntry(sxGroup("obs-a"), map[string]silenceObserverState{"obs-a": sxLive(2), "obs-far": sxLive(30)},
		stSettings(func(s *silencetrial.Settings) { s.ObserverKm = 40 }), sxNow)
	if x.Explained() || x.NearbyObservers != 2 {
		t.Fatalf("observerKm 40: %+v", x)
	}
}

// Several reasons are listed in the plan's order.
func TestExplainSeveralReasonsInOrder1389(t *testing.T) {
	e := sxGroup()
	for i := range e.Members {
		e.Members[i].LastHeard = sxSince
		e.Members[i].HeardBy = []silenceObserverSeen{sxSeen("obs-far", sxSince)}
	}
	x := sxExplain(e, map[string]silenceObserverState{"obs-far": sxQuiet(25)})
	want := []string{silencetrial.ReasonObserverQuiet, silencetrial.ReasonOnePacket, silencetrial.ReasonThinCoverage}
	if !reflect.DeepEqual(x.Reasons, want) {
		t.Fatalf("reasons = %v, want %v", x.Reasons, want)
	}
}

// The quiet observers listed are bounded and in a fixed order: most members
// only they heard first, then by id.
func TestExplainQuietObserversAreBoundedAndOrdered1389(t *testing.T) {
	e := sxGroup()
	obs := map[string]silenceObserverState{"obs-a": sxLive(2), "obs-b": sxLive(-5)}
	for i := 0; i < 80; i++ {
		pk, id := fmt.Sprintf("m%03d", i), fmt.Sprintf("q%03d", i)
		last := sxSince.Add(time.Duration(i) * time.Second)
		obs[id] = sxQuiet(40)
		e.Members = append(e.Members, sxMember(pk, 0.5, last, sxSeen(id, last), sxSeen("obs-a", last)))
	}
	e.Members[0].HeardBy = []silenceObserverSeen{sxSeen("q079", e.Members[0].LastHeard)} // aaaa: only q079 heard it
	x := sxExplain(e, obs)
	if len(x.QuietObservers) != silenceMaxQuietObservers {
		t.Fatalf("%d quiet observers listed, want the cap %d", len(x.QuietObservers), silenceMaxQuietObservers)
	}
	if x.QuietObservers[0].Observer != "q079" || x.QuietObservers[0].OnlyMembers != 1 || x.QuietObservers[1].Observer != "q000" {
		t.Fatalf("order = %+v", x.QuietObservers[:2])
	}
}

// The M1 review's scenes (silence_trial_scenes_1389_test.go), now with
// observers. The town of 7 is heard by its own observer only, which goes
// quiet at minute 300 for 90 minutes:
//   - with the observer 30 km away, its outage explains the entry;
//   - with the observer in the town, it may be the same cut: it cannot
//     tell, and the entry stays a candidate.
//
// And the real cut of 6 of the 11 in the big town, which two live
// observers near it no longer hear, has no reason at all.
func TestSilenceScenesWithObservers1389(t *testing.T) {
	type scene struct {
		name     string
		town     int
		silent   int // how many of the town go silent
		obsKm    float64
		obsQuiet bool
		check    func(x silencetrial.Explanation) bool
	}
	scenes := []scene{
		{"observer outage, observer far", 1, 7, 30, true, func(x silencetrial.Explanation) bool {
			return x.Explained() && x.Reasons[0] == silencetrial.ReasonObserverQuiet && !x.CannotTell && x.QuietOnlyMembers == 7
		}},
		{"observer outage, observer in the town", 1, 7, 0, true, func(x silencetrial.Explanation) bool {
			return !x.Explained() && x.CannotTell && x.QuietOnlyMembers == 7 && len(x.QuietObservers) == 1 && x.QuietObservers[0].Near
		}},
		{"real cut, observers live", 0, 6, 2, false, func(x silencetrial.Explanation) bool {
			return !x.Explained() && !x.CannotTell && len(x.QuietObservers) == 0 && x.NearbyObservers == 2
		}},
	}
	for _, sc := range scenes {
		for seed := int64(1); seed <= 10; seed++ {
			sm := newSTSim(t, seed)
			town := sm.towns[sc.town]
			inTown := map[string]bool{}
			for _, n := range town {
				inTown[n.pk] = true
			}
			for _, n := range town[:sc.silent] {
				n.silent = stBetween(300, 390)
			}
			byKey := map[string]*stSimNode{}
			for _, n := range sm.nodes {
				byKey[n.pk] = n
			}
			sm.d.heardBy = func(pk string) []silenceObserverSeen {
				n := byKey[pk]
				if inTown[pk] {
					seen := []silenceObserverSeen{{Observer: "obs-town", At: n.last.UnixMilli()}}
					if !sc.obsQuiet { // the real cut: a second observer hears the town too
						seen = append(seen, silenceObserverSeen{Observer: "obs-town-2", At: n.last.Add(-5 * time.Minute).UnixMilli()})
					}
					return seen
				}
				return []silenceObserverSeen{{Observer: "obs-rest", At: n.last.UnixMilli()}}
			}
			sm.run(480)
			groups, _ := sm.kinds()
			if len(groups) != 1 {
				t.Fatalf("%s, seed %d: want one group, got %v", sc.name, seed, sm.trace)
			}
			lat, lon := town[0].lat+sc.obsKm/111.195, town[0].lon
			at := func(quiet bool) silenceObserverState {
				last := stBase.Add(479 * time.Minute)
				if quiet {
					last = stBase.Add(300 * time.Minute)
				}
				return silenceObserverState{LastPacket: last.UnixMilli(), Lat: lat, Lon: lon, HasPos: true}
			}
			obs := map[string]silenceObserverState{"obs-town": at(sc.obsQuiet), "obs-rest": {LastPacket: stBase.Add(479 * time.Minute).UnixMilli()}}
			if !sc.obsQuiet {
				obs["obs-town-2"] = at(false)
			}
			// The observer states stand for the whole run: explain at the
			// tick the entry was logged in.
			x := explainSilenceEntry(groups[0], obs, sm.d.set, groups[0].OpenedAt)
			if !sc.check(x) {
				t.Fatalf("%s, seed %d: explanation = %+v", sc.name, seed, x)
			}
		}
	}
}

// Review F1: a quiet observer near the group may be down in the same cut,
// even when a far observer still hears the members or the group stands
// without the members only it heard. Thin coverage then must not explain
// the entry away: the town's own observer went down with it.
func TestExplainNearQuietObserverKeepsThinCoverageOut1389(t *testing.T) {
	// A: the town's observer (near, quiet) and a far live observer both
	// heard every member.
	x := sxExplain(sxGroup("obs-town", "obs-far"), map[string]silenceObserverState{"obs-town": sxQuiet(0.5), "obs-far": sxLive(30)})
	if x.Explained() || x.CannotTell || x.NearbyObservers != 1 || len(x.QuietObservers) != 1 || !x.QuietObservers[0].Near {
		t.Fatalf("A: %+v", x)
	}
	// B: six members; three only the town's observer heard, three only the
	// far live one. The group stands without the first three.
	e := sxGroup("obs-far")
	for i, pk := range []string{"eeee", "ffff", "gggg"} {
		last := sxSince.Add(time.Duration(5+i) * time.Minute)
		e.Members = append(e.Members, sxMember(pk, 0.2+float64(i), last, sxSeen("obs-town", last)))
	}
	e.Repeaters = 6
	x = sxExplain(e, map[string]silenceObserverState{"obs-town": sxQuiet(0.5), "obs-far": sxLive(30)})
	if x.Explained() || x.CannotTell || x.QuietOnlyMembers != 3 || x.NearbyObservers != 1 {
		t.Fatalf("B: %+v", x)
	}
}

// Review F2: a member a far quiet observer heard, and also an observer the
// observers table does not know, may still be heard by that one: it is not
// one only quiet observers heard, and the quiet one explains nothing.
func TestExplainUnknownObserverBesideAQuietOne1389(t *testing.T) {
	x := sxExplain(sxGroup("obs-far", "obs-gone"), map[string]silenceObserverState{
		"obs-far": sxQuiet(25), "obs-n1": sxLive(3), "obs-n2": sxLive(-4)})
	if x.Explained() || x.CannotTell || x.QuietOnlyMembers != 0 || len(x.QuietObservers) != 1 || x.QuietObservers[0].OnlyMembers != 0 {
		t.Fatalf("%+v", x)
	}
}

// A quiet observer in the town keeps the entry a candidate also when a live
// observer far away heard every member it did (review of M2, F1).
func TestExplainNearQuietObserverBlocksObserverQuiet1389(t *testing.T) {
	a := sxSince
	seen := func(at time.Time, obs ...string) []silenceObserverSeen {
		var out []silenceObserverSeen
		for _, o := range obs {
			out = append(out, sxSeen(o, at))
		}
		return out
	}
	e := &silenceEntry{Kind: silencetrial.KindGroup, OpenedAt: sxNow, Since: sxSince, Repeaters: 4, Sites: 3,
		Members: []silenceEntryNode{
			sxMember("m1", 0, a, seen(a, "town", "far")...),
			sxMember("m2", 0.1, a.Add(time.Minute), seen(a.Add(time.Minute), "town", "far")...),
			sxMember("m3", 1.5, a.Add(2*time.Minute), seen(a.Add(2*time.Minute), "o12")...),
			sxMember("m4", 2.5, a.Add(3*time.Minute), seen(a.Add(3*time.Minute), "o12")...),
		}}
	x := sxExplain(e, map[string]silenceObserverState{"town": sxQuiet(0.5), "far": sxLive(30), "o12": sxQuiet(-12)})
	if x.Explained() || !x.CannotTell {
		t.Fatalf("a quiet observer in the town must keep the entry a candidate: %+v", x)
	}
}
