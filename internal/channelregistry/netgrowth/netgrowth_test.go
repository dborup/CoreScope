package netgrowth

import "testing"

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
	d := Directory{}
	d.Add(Row{Key: "x", Name: "", Current: true, FirstSeen: "junk"})
	d.Add(Row{Key: "x", Name: "Old"})
	if n := d["x"]; n.FirstDay != NoDay || len(n.Names()) != 2 || n.Names()[1] != "Old" {
		t.Errorf("nameless node %+v names %v", n, n.Names())
	}
}
