package gateway

import (
	"reflect"
	"strings"
	"testing"
)

// A hop is 4 lowercase hex, and neither the target's prefix nor the
// observer's, whatever case the keys come in.
func TestHopClear(t *testing.T) {
	for h, want := range map[string]bool{"3333": true, "ab09": true, "AB09": false, "333": false, "33333": false, "zz33": false, "": false} {
		if got := ValidHop(h); got != want {
			t.Errorf("ValidHop(%q) = %v", h, got)
		}
	}
	target, observer := strings.Repeat("1", 64), strings.Repeat("B0", 32)
	for _, c := range []struct {
		hop, target, observer string
		want                  bool
	}{
		{"3333", target, observer, true},
		{"1111", target, observer, false},
		{"b0b0", target, observer, false},
		{"b0b0", target, strings.ToLower(observer), false},
		{"1111", strings.Repeat("A", 64), observer, true},
		{"3333", "11", observer, false},
		{"3333", target, "b0", false},
		{"333", target, observer, false},
	} {
		if got := HopClear(c.hop, c.target, c.observer); got != c.want {
			t.Errorf("HopClear(%q, %.6s, %.6s) = %v", c.hop, c.target, c.observer, got)
		}
	}
}

// A route as the queue files, the database and the API carry it: its hops'
// 4-hex prefixes run together, in order from the observer, one to MaxRouteHops
// of them, lowercase.
func TestSplitHops(t *testing.T) {
	for s, want := range map[string][]string{
		"5a17":             {"5a17"},
		"5a1777aa":         {"5a17", "77aa"},
		"5a1777aa9c3e":     {"5a17", "77aa", "9c3e"},
		"5a1777aa9c3e0102": {"5a17", "77aa", "9c3e", "0102"},
	} {
		got, ok := SplitHops(s)
		if !ok || strings.Join(got, ",") != strings.Join(want, ",") {
			t.Errorf("SplitHops(%q) = %v %v, want %v", s, got, ok, want)
		}
	}
	for _, s := range []string{"", "5a1", "5a177", "5a1777a", "5A1777aa", "5a17zzaa", "5a1777aa9c3e01020304", " 5a17", "5a17 "} {
		if got, ok := SplitHops(s); ok || got != nil {
			t.Errorf("SplitHops(%q) = %v %v, want refused", s, got, ok)
		}
	}
}

// Every hop of a chain passes HopClear, and no hop comes twice: a repeater that
// has sent a packet on drops it the second time (Dispatcher hasSeen), so a
// chain through it twice never arrives.
func TestHopsClear(t *testing.T) {
	target, observer := strings.Repeat("1", 64), strings.Repeat("B0", 32)
	for _, c := range []struct {
		hops string
		want bool
	}{
		{"3333", true},
		{"33334444", true},
		{"333344445555", true},
		{"3333444455556666", true},
		{"33334444555566667777", false}, // five
		{"", false},
		{"33333333", false},     // the same hop twice
		{"333344443333", false}, // again after another
		{"33331111", false},     // the target's prefix
		{"11113333", false},
		{"3333b0b0", false}, // the observer's
		{"b0b04444", false},
		{"3333444", false},
		{"3333444A", false},
	} {
		if got := HopsClear(c.hops, target, observer); got != c.want {
			t.Errorf("HopsClear(%q) = %v, want %v", c.hops, got, c.want)
		}
	}
	if HopsClear("33334444", "11", observer) || HopsClear("33334444", target, "b0") {
		t.Error("a key shorter than a hop clears nothing")
	}
}

// ReverseHops is the way back of a route: its hops in reverse
// order, as the target's own answer carries them. A route it cannot read
// has none.
func TestReverseHops(t *testing.T) {
	for route, want := range map[string]string{
		"":                 "",
		"5a17":             "5a17",
		"5a1777aa":         "77aa5a17",
		"5a1777aa9c3e":     "9c3e77aa5a17",
		"5a1777aa9c3e0102": "01029c3e77aa5a17",
		"5a1777a":          "",
		"5A17":             "",
	} {
		if got := ReverseHops(route); got != want {
			t.Errorf("ReverseHops(%q) = %q, want %q", route, got, want)
		}
	}
}

// IdentityNames is the node name and the inactive name, then every
// observer name of SQLObserverNames' array, in its order; an array it
// cannot read is an error, so the rule fails closed.
func TestIdentityNames(t *testing.T) {
	for observers, want := range map[string][]string{
		`[]`:                   {"Quarry", ""},
		`["Lookout"]`:          {"Quarry", "", "Lookout"},
		`["Open","Lookout"]`:   {"Quarry", "", "Open", "Lookout"},
		`["","say \"hi\", x"]`: {"Quarry", "", "", `say "hi", x`},
	} {
		got, err := IdentityNames("Quarry", "", observers)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("IdentityNames(%s) = %q, %v; want %q", observers, got, err, want)
		}
	}
	for _, bad := range []string{"", "Lookout", `["Lookout"`, `[1]`} {
		if got, err := IdentityNames("Quarry", "", bad); err == nil {
			t.Errorf("IdentityNames(%q) = %q, want an error", bad, got)
		}
	}
}
