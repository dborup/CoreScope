package gateway

import (
	"strings"
	"testing"
)

// gateway.siteAdminAccounts names the accounts whose Ping and Guest status
// may go to any repeater and through any Scout (contract §9, Q10's one
// exception). Unset or empty: no site admin.
func TestConfigSiteAdmin(t *testing.T) {
	a, b := strings.Repeat("9a", 16), strings.Repeat("7b", 16)
	cases := []struct {
		name string
		c    *Config
		aid  string
		want bool
	}{
		{"no config", nil, a, false},
		{"unset", &Config{}, a, false},
		{"empty list", &Config{SiteAdminAccounts: []string{}}, a, false},
		{"listed", &Config{SiteAdminAccounts: []string{b, a}}, a, true},
		{"another account", &Config{SiteAdminAccounts: []string{b}}, a, false},
		{"any case, spaces trimmed", &Config{SiteAdminAccounts: []string{" " + strings.ToUpper(a) + " "}}, a, true},
		{"an empty account id is never one", &Config{SiteAdminAccounts: []string{"", " "}}, "", false},
		// The whole id, nothing less and nothing more.
		{"a blank entry never matches a real account", &Config{SiteAdminAccounts: []string{"", " ", "\t"}}, a, false},
		{"a listed prefix is not the account", &Config{SiteAdminAccounts: []string{a[:31]}}, a, false},
		{"the account is not a listed id's prefix", &Config{SiteAdminAccounts: []string{a}}, a[:31], false},
		{"an extra character is another id", &Config{SiteAdminAccounts: []string{a + "0"}}, a, false},
	}
	for _, c := range cases {
		if got := c.c.SiteAdmin(c.aid); got != c.want {
			t.Errorf("%s: SiteAdmin = %v, want %v", c.name, got, c.want)
		}
	}
}

// A request marked siteAdmin never comes through the admin console's
// listener: the exception is the main site's Ping and Guest status.
func TestRequestSiteAdminNotFromTheConsole(t *testing.T) {
	r := Request{RequestID: strings.Repeat("ab", 16), CreatedAt: 1, AccountID: "x", Observer: strings.Repeat("B0", 32),
		Target: strings.Repeat("c1", 32), Source: "s", TX: "0011", SiteAdmin: true}
	if err := r.Validate(); err != nil {
		t.Fatalf("main site: %v", err)
	}
	r.Via = ViaConsole
	if err := r.Validate(); err == nil {
		t.Fatal("siteAdmin through the console validated")
	}
}
