package gateway

import (
	"reflect"
	"strings"
	"testing"
)

// gateway.allowCompanions: the list as the server
// uses it, in lower case and without repeats, and how many entries were
// left out for not being 64 hex digits.
func TestConfigCompanions(t *testing.T) {
	a, b := strings.Repeat("a1", 32), strings.Repeat("b2", 32)
	cases := []struct {
		name string
		cfg  *Config
		want []string
		bad  int
	}{
		{"no config", nil, nil, 0},
		{"unset", &Config{}, nil, 0},
		{"empty", &Config{AllowCompanions: []string{}}, nil, 0},
		{"lower case, no repeats, spaces trimmed", &Config{AllowCompanions: []string{strings.ToUpper(a), " " + b + " ", a}}, []string{a, b}, 0},
		{"bad entries left out and counted", &Config{AllowCompanions: []string{"", a[:62], a + "00", strings.Repeat("zz", 32), b}}, []string{b}, 4},
		{"only bad entries", &Config{AllowCompanions: []string{"nope"}}, nil, 1},
	}
	for _, c := range cases {
		got, bad := c.cfg.Companions()
		if !reflect.DeepEqual(got, c.want) || bad != c.bad {
			t.Errorf("%s: %v, %d bad; want %v, %d bad", c.name, got, bad, c.want, c.bad)
		}
	}
}

// Restricted is what closes the gateway: any entry at all, valid or not,
// so a mistyped key leaves the gateway closed to everyone rather than open.
func TestConfigRestricted(t *testing.T) {
	for _, c := range []struct {
		cfg  *Config
		want bool
	}{
		{nil, false},
		{&Config{}, false},
		{&Config{AllowCompanions: []string{}}, false},
		{&Config{AllowCompanions: []string{"nope"}}, true},
		{&Config{AllowCompanions: []string{strings.Repeat("a1", 32)}}, true},
	} {
		if got := c.cfg.Restricted(); got != c.want {
			t.Errorf("%+v: restricted %v, want %v", c.cfg, got, c.want)
		}
	}
}
