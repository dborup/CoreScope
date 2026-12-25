package main

import (
	"fmt"
	"math"
	"math/rand"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// Fix round F2 and F3 (#1389 M1): the review's scenes. 326 busy repeaters
// in a Danish-like layout, each heard every 5-8 minutes on its own phase,
// so a network-wide stop does not make them overdue in the same minute but
// over a ramp of several minutes, and the members of one real event do not
// go overdue in the same minute either.

type stSimNode struct {
	pk       string
	lat, lon float64
	next     int       // minute it is next heard (when not silenced)
	last     time.Time // its last heard
	silent   func(m int) bool
}

type stSim struct {
	t      *testing.T
	rng    *rand.Rand
	d      *silenceDetector
	nodes  []*stSimNode
	towns  [][]*stSimNode
	minute int
	opened []*silenceEntry
	ended  []silenceEnd
	trace  []string
}

// newSTSim lays out 326 repeaters: towns of 11, 7, 5 (x3), 4 (x4) and 3 (x7)
// busy repeaters within 1 km of the town centre (at most 2 km across), and
// the rest as singles and pairs spread over the country. Warm-up is the
// default 120 minutes.
func newSTSim(t *testing.T, seed int64) *stSim {
	t.Helper()
	sm := &stSim{t: t, rng: rand.New(rand.NewSource(seed))}
	set := silencetrial.Defaults()
	set.Enabled = true
	sm.d = newSilenceDetector(set, ownertrend.Visibility{}, stBase)
	var centres [][2]float64
	farFromTowns := func(lat, lon float64, km float64) bool {
		for _, c := range centres {
			if silenceKm(lat, lon, c[0], c[1]) < km {
				return false
			}
		}
		return true
	}
	place := func() (float64, float64) {
		for {
			lat, lon := 54.9+sm.rng.Float64()*2.6, 8.2+sm.rng.Float64()*4.3
			if farFromTowns(lat, lon, 15) {
				return lat, lon
			}
		}
	}
	around := func(lat, lon, km float64) (float64, float64) {
		r, a := km*math.Sqrt(sm.rng.Float64()), sm.rng.Float64()*2*math.Pi
		return lat + r*math.Sin(a)/111.195, lon + r*math.Cos(a)/(111.195*math.Cos(lat*math.Pi/180))
	}
	add := func(lat, lon float64) *stSimNode {
		n := &stSimNode{pk: fmt.Sprintf("%04x", len(sm.nodes)), lat: lat, lon: lon, next: sm.rng.Intn(8)}
		sm.nodes = append(sm.nodes, n)
		return n
	}
	for _, size := range []int{11, 7, 5, 5, 5, 4, 4, 4, 4, 3, 3, 3, 3, 3, 3, 3} {
		clat, clon := place()
		centres = append(centres, [2]float64{clat, clon})
		var town []*stSimNode
		for i := 0; i < size; i++ {
			town = append(town, add(around(clat, clon, 1)))
		}
		sm.towns = append(sm.towns, town)
	}
	for len(sm.nodes) < 326 {
		lat, lon := place()
		add(lat, lon)
		if len(sm.nodes) < 326 && sm.rng.Intn(3) == 0 { // a pair
			add(around(lat, lon, 0.8))
		}
	}
	return sm
}

// run ticks once a minute until minute end. A node is heard every 5-8
// minutes unless it is silenced then; the rows are the last ten minutes'
// changes, as the runner reads them.
func (sm *stSim) run(end int) {
	sm.t.Helper()
	for ; sm.minute <= end; sm.minute++ {
		m := sm.minute
		now := stBase.Add(time.Duration(m) * time.Minute)
		var rows []silenceNodeRow
		for _, n := range sm.nodes {
			if m >= n.next {
				if n.silent == nil || !n.silent(m) {
					n.last = now
				}
				n.next = m + 5 + sm.rng.Intn(4)
			}
			if !n.last.IsZero() && now.Sub(n.last) <= 10*time.Minute {
				rows = append(rows, silenceNodeRow{PubKey: n.pk, Name: "DK_" + n.pk, Role: "repeater",
					Lat: n.lat, Lon: n.lon, HasPos: true, LastSeen: n.last.Format(time.RFC3339)})
			}
		}
		res := sm.d.tick(rows, now)
		for _, e := range res.Opened {
			e.ID = int64(len(sm.opened) + 1)
			sm.trace = append(sm.trace, fmt.Sprintf("m%d open %s rep=%d sites=%d overdue=%d/%d",
				m, e.Kind, e.Repeaters, e.Sites, res.Status.Overdue, res.Status.Sensors))
		}
		for _, e := range res.Ended {
			sm.trace = append(sm.trace, fmt.Sprintf("m%d end %s %s", m, e.Entry.Kind, e.Reason))
		}
		sm.opened = append(sm.opened, res.Opened...)
		sm.ended = append(sm.ended, res.Ended...)
	}
}

func (sm *stSim) kinds() (groups, wide []*silenceEntry) {
	for _, e := range sm.opened {
		if e.Kind == silencetrial.KindGroup {
			groups = append(groups, e)
		} else {
			wide = append(wide, e)
		}
	}
	return groups, wide
}

func stBetween(from, to int) func(int) bool {
	return func(m int) bool { return m > from && m < to }
}

// F2: a broker (or ingestor) outage of 60 minutes stops every repeater.
// They go overdue over the 5-8 minute ramp of their phases; the national
// guard trips a minute or two into it. No group may come out of that ramp,
// in any of 50 layouts: one network-wide entry, cleared when they are back.
func TestSilenceBrokerOutageRampOpensNoGroup1389(t *testing.T) {
	falseGroups := 0
	for seed := int64(1); seed <= 50; seed++ {
		sm := newSTSim(t, seed)
		for _, n := range sm.nodes {
			n.silent = stBetween(300, 360)
		}
		sm.run(480)
		groups, wide := sm.kinds()
		falseGroups += len(groups)
		if len(groups) > 0 || len(wide) != 1 {
			t.Errorf("seed %d: %d groups, %d network-wide entries, want 0 and 1:\n%v", seed, len(groups), len(wide), sm.trace)
			continue
		}
		if len(sm.ended) != 1 || sm.ended[0].Reason != silencetrial.EndCleared {
			t.Errorf("seed %d: the network-wide entry must end as cleared: %v", seed, sm.trace)
		}
	}
	if falseGroups > 0 {
		t.Errorf("%d false groups in 50 broker outages", falseGroups)
	}
}

// F3 and F4: an observer outage takes the seven repeaters of one town with
// it at once. Their phases make them go overdue over several minutes; they
// are one event and give one entry with all seven members (M2 will explain
// it away as an observer outage; M1 logs it, with the observers that heard
// each member).
func TestSilenceOneEventIsOneEntryWithAllItsMembers1389(t *testing.T) {
	for seed := int64(1); seed <= 20; seed++ {
		sm := newSTSim(t, seed)
		town := sm.towns[1] // the town of 7
		for _, n := range town {
			n.silent = stBetween(300, 390)
		}
		sm.run(480)
		groups, wide := sm.kinds()
		if len(wide) != 0 || len(groups) != 1 {
			t.Fatalf("seed %d: want one group and no network-wide entry, got %v", seed, sm.trace)
		}
		if g := groups[0]; g.Repeaters != 7 || len(g.Members) != 7 {
			t.Fatalf("seed %d: the entry has %d members, want all 7: %v", seed, g.Repeaters, sm.trace)
		}
		if len(sm.ended) != 1 || sm.ended[0].Reason != silencetrial.EndHeardAgain {
			t.Fatalf("seed %d: the entry must end when the town is heard again: %v", seed, sm.trace)
		}
	}
}

// F3: a real cut silences 6 of the 11 repeaters of the big town for 100
// minutes; the 5 on battery or solar keep talking. One entry with all six,
// the five as still heard, ended when the power is back.
func TestSilenceRealCutIsOneEntryWithAllSix1389(t *testing.T) {
	for seed := int64(1); seed <= 20; seed++ {
		sm := newSTSim(t, seed)
		town := sm.towns[0] // the town of 11
		for _, n := range town[:6] {
			n.silent = stBetween(300, 400)
		}
		sm.run(480)
		groups, wide := sm.kinds()
		if len(wide) != 0 || len(groups) != 1 {
			t.Fatalf("seed %d: want one group, got %v", seed, sm.trace)
		}
		g := groups[0]
		if g.Repeaters != 6 || g.StillHeard < 5 {
			t.Fatalf("seed %d: entry has %d members and %d still heard, want 6 and at least 5: %v", seed, g.Repeaters, g.StillHeard, sm.trace)
		}
		if len(sm.ended) != 1 || sm.ended[0].Reason != silencetrial.EndHeardAgain {
			t.Fatalf("seed %d: %v", seed, sm.trace)
		}
	}
}

// A quiet network stays quiet: 50 layouts, eight hours, no entry at all.
func TestSilenceQuietNetworkLogsNothing1389(t *testing.T) {
	for seed := int64(1); seed <= 50; seed++ {
		sm := newSTSim(t, seed)
		sm.run(480)
		if len(sm.opened) != 0 {
			t.Fatalf("seed %d: %v", seed, sm.trace)
		}
	}
}
