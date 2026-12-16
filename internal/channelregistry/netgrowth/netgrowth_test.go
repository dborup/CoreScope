package netgrowth

import (
	"math"
	"testing"
)

func TestRole(t *testing.T) {
	for in, want := range map[string]string{
		"repeater": "repeater", " Repeater ": "repeater", "companion": "companion", "room": "room",
		"room_server": "room", "sensor": "sensor", "observer": "", "none": "", "": "", "unknown": "",
	} {
		if got := Role(in); got != want {
			t.Errorf("Role(%q) = %q, want %q", in, got, want)
		}
	}
}

// The earliest first_seen of both tables wins; the nodes row's attributes
// win over the inactive_nodes row's, in either order.
func TestDirectoryFold(t *testing.T) {
	current := Row{Key: "k", Name: "Now", Role: "companion", Lat: 57, Lon: 10, HasPos: true, FirstSeen: "2026-12-14T09:00:00Z", Current: true}
	retired := Row{Key: "k", Name: "Then", Role: "repeater", Lat: 55, Lon: 12, HasPos: true, FirstSeen: "2026-10-01 08:00:00", Foreign: true}
	for _, order := range [][]Row{{current, retired}, {retired, current}} {
		d := Directory{}
		for _, r := range order {
			d.Add(r)
		}
		n := d["k"]
		if n.Role != "companion" || n.Lat != 57 || n.Foreign || n.Name != "Now" || n.InactiveName != "Then" {
			t.Errorf("attributes %+v, want the nodes row's", n)
		}
		if got := MonthKey(n.FirstDay); got != "2026-10" {
			t.Errorf("first month %s, want 2026-10", got)
		}
		if names := n.Names(); len(names) != 1 || names[0] != "Now" {
			t.Errorf("names %v", names)
		}
	}
	// #1338 review P2: the nodes row decides the role and the flag even
	// when its role is not counted: a node that is "unknown" or "none" now
	// is not counted as the repeater it once was.
	for _, role := range []string{"unknown", "none", "observer", ""} {
		now := Row{Key: "u", Role: role, Current: true}
		then := Row{Key: "u", Role: "repeater", Foreign: true}
		for _, order := range [][]Row{{now, then}, {then, now}} {
			d := Directory{}
			for _, r := range order {
				d.Add(r)
			}
			if n := d["u"]; n.Role != "" || n.Foreign {
				t.Errorf("nodes role %q, nodes row first %v: role %q foreign %v, want the nodes row's", role, order[0].Current, n.Role, n.Foreign)
			}
		}
	}
	d := Directory{}
	d.Add(Row{Key: "x", Name: "", Current: true, FirstSeen: "junk"})
	d.Add(Row{Key: "x", Name: "Old"})
	if n := d["x"]; n.FirstDay != NoDay || len(n.Names()) != 2 || n.Names()[1] != "Old" {
		t.Errorf("nameless node %+v names %v", n, n.Names())
	}
}

// #1038 N1: a returning node whose nodes row has no position (NULL, half
// NULL, or a 0 coordinate: the map's rule) takes its inactive_nodes row's,
// as the map's time machine (#1339) does, in either order; its role and
// flag stay the nodes row's.
func TestDirectoryPositionFromInactive(t *testing.T) {
	malmo := Row{Key: "k", Name: "Then", Role: "repeater", Lat: 55.605, Lon: 13.0038, HasPos: true, FirstSeen: "2026-10-01 08:00:00"}
	for _, c := range []struct {
		name     string
		lat, lon float64
		hasPos   bool
	}{
		{"NULL", 0, 0, false},
		{"NULL lat", 0, 12.5683, false},
		{"NULL lon", 55.6761, 0, false},
		{"0/0", 0, 0, true},
		{"lat 0", 0, 12.5683, true},
		{"lon 0", 55.6761, 0, true},
		// #1338 review P1: out of range is no position either.
		{"lat 95", 95, 12.5683, true},
		{"lat -91", -91, 12.5683, true},
		{"lon 200", 55.6761, 200, true},
		{"lon -181", 55.6761, -181, true},
	} {
		current := Row{Key: "k", Name: "Now", Role: "companion", Lat: c.lat, Lon: c.lon, HasPos: c.hasPos, Foreign: true, Current: true}
		for _, order := range [][]Row{{current, malmo}, {malmo, current}} {
			d := Directory{}
			for _, r := range order {
				d.Add(r)
			}
			n := d["k"]
			if !n.HasPos || n.Lat != malmo.Lat || n.Lon != malmo.Lon {
				t.Errorf("%s, nodes row first %v: position %v/%v (%v), want the inactive row's", c.name, order[0].Current, n.Lat, n.Lon, n.HasPos)
			}
			if n.Role != "companion" || !n.Foreign || n.Name != "Now" {
				t.Errorf("%s: attributes %+v, want the nodes row's", c.name, n)
			}
		}
	}
	// No row with a position: none at all, and no stray coordinate.
	d := Directory{}
	d.Add(Row{Key: "x", Lon: 12.5683, Current: true})
	d.Add(Row{Key: "x", Lat: 55.6761, HasPos: true})
	d.Add(Row{Key: "y", Lat: 55.6761, HasPos: true})
	d.Add(Row{Key: "z", Lat: 55.6761, Lon: 180.5, HasPos: true, Current: true})
	d.Add(Row{Key: "z", Lat: 90.5, Lon: 12.5683, HasPos: true})
	for _, k := range []string{"x", "y", "z"} {
		if n := d[k]; n.HasPos || n.Lat != 0 || n.Lon != 0 {
			t.Errorf("%s: position %v/%v (%v), want none", k, n.Lat, n.Lon, n.HasPos)
		}
	}
}

// The position rule: the map's (neither coordinate 0) and in range, the
// bounds included.
func TestHasPosition(t *testing.T) {
	for _, c := range []struct {
		lat, lon float64
		want     bool
	}{
		{55.6761, 12.5683, true}, {90, 180, true}, {-90, -180, true}, {-33.87, 151.21, true},
		{0, 0, false}, {0, 12.5, false}, {55.6, 0, false},
		{90.0001, 12.5, false}, {-90.0001, 12.5, false}, {55.6, 180.0001, false}, {55.6, -180.0001, false},
		{math.NaN(), 12.5, false}, {55.6, math.NaN(), false}, {math.Inf(1), 12.5, false}, {55.6, math.Inf(-1), false},
	} {
		if got := HasPosition(c.lat, c.lon); got != c.want {
			t.Errorf("HasPosition(%v, %v) = %v, want %v", c.lat, c.lon, got, c.want)
		}
	}
}

// The position decides when the rule decides it; the flag only without a
// position, without a rule (DAGI off), or when the rule cannot decide.
func TestNodeForeignBy(t *testing.T) {
	calls := 0
	rule := func(foreign, decided bool) func(lat, lon float64) (bool, bool) {
		return func(lat, lon float64) (bool, bool) {
			calls++
			if lat != 55.6 || lon != 12.5 {
				t.Errorf("rule called with %v/%v", lat, lon)
			}
			return foreign, decided
		}
	}
	for _, flag := range []bool{false, true} {
		placed := &Node{Lat: 55.6, Lon: 12.5, HasPos: true, Foreign: flag}
		if got := placed.ForeignBy(rule(!flag, true)); got != !flag {
			t.Errorf("flag %v, decided %v: %v", flag, !flag, got)
		}
		if got := placed.ForeignBy(rule(!flag, false)); got != flag {
			t.Errorf("flag %v, undecided: %v, want the flag", flag, got)
		}
		if got := placed.ForeignBy(nil); got != flag {
			t.Errorf("flag %v, no rule: %v, want the flag", flag, got)
		}
		before := calls
		if got := (&Node{Foreign: flag}).ForeignBy(rule(!flag, true)); got != flag || calls != before {
			t.Errorf("flag %v, no position: %v (rule called %d times), want the flag", flag, got, calls-before)
		}
	}
}
