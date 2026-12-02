package packetcard

import (
	"reflect"
	"strings"
	"testing"
)

// #1075: a known scope is a stat tile; an unknown one draws nothing.

func scopeStat(in PacketCardInput) (Stat, bool) {
	for _, s := range Stats(in) {
		if s.Label == "Scope" {
			return s, true
		}
	}
	return Stat{}, false
}

func TestStatsScope(t *testing.T) {
	for _, c := range []struct {
		name  string
		in    PacketCardInput
		scope string
		want  bool
	}{
		{"scoped flood", fxFlood(), "#dk", true},
		{"scoped advert", fxAdvert(), "#dk", true},
		{"scoped direct", fxDirect(), "#dk", true}, // the caller decides what is known
		{"unscoped flood", fxFlood(), "", false},
		{"unscoped direct", fxDirect(), "", false},
	} {
		in := c.in
		in.Scope = c.scope
		st, ok := scopeStat(in)
		if ok != c.want {
			t.Errorf("%s: Scope tile present=%v, want %v (%q)", c.name, ok, c.want, Stats(in))
			continue
		}
		if ok && st.Value != c.scope {
			t.Errorf("%s: Scope value %q, want %q", c.name, st.Value, c.scope)
		}
	}
}

// The unscoped card is exactly the card it was before #1075.
func TestStatsUnscopedUnchanged(t *testing.T) {
	in := fxFlood()
	want := []string{"Observers", "Spread", "Farthest from first", "Est. flood airtime"}
	var got []string
	for _, s := range Stats(in) {
		got = append(got, s.Label)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("labels %q, want %q", got, want)
	}
}

// Scope follows Observers, so the tile the share text starts with does not
// move, and no other tile is dropped for it.
func TestStatsScopeKeepsEveryOtherTile(t *testing.T) {
	in := fxFlood()
	in.Scope = "#dk"
	var got []string
	for _, s := range Stats(in) {
		got = append(got, s.Label)
	}
	want := []string{"Observers", "Scope", "Spread", "Farthest from first", "Est. flood airtime"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("labels %q, want %q", got, want)
	}
	_, tr, err := render(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	var drawn []string
	for _, r := range tr.runs {
		if r.Role == "label" {
			drawn = append(drawn, r.Text)
		}
	}
	if !reflect.DeepEqual(drawn, want) {
		t.Errorf("drawn labels %q, want all five untruncated: %q", drawn, want)
	}
}

// The scope name is node-controlled: it is sanitised and clipped like the
// other drawn names, never drawn raw.
func TestScopeHostileNameIsClipped(t *testing.T) {
	in := fxFlood()
	in.Scope = "#dk‮\x00" + strings.Repeat("W", 300)
	_, tr, err := render(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range tr.runs {
		if r.Role == "value" && strings.Contains(r.Text, "W") {
			if strings.ContainsAny(r.Text, "‮\x00") {
				t.Errorf("control or bidi characters drawn: %q", r.Text)
			}
			if r.X+r.W > Width {
				t.Errorf("scope value overflows the card: x=%d w=%d", r.X, r.W)
			}
			return
		}
	}
	t.Error("the scope value was not drawn")
}
