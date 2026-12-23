package gateway

import (
	"encoding/json"
	"strings"
	"testing"
)

func boolp(b bool) *bool { return &b }

// A test instance's two names: the main app and, under it, the
// console. Browsers resolve every name under localhost to loopback.
const (
	testMainBase      = "http://main.localhost:18091"
	testConsoleOrigin = "http://admin.main.localhost:18092"
)

// The console's origin (contract §10, D2c) is a bare scheme://host[:port],
// https unless the host is a loopback name, because the console's cookies
// are Secure and a browser only keeps those on https or on localhost.
func TestParseConsoleOrigin(t *testing.T) {
	good := map[string]string{
		"http://127.0.0.1:18092":         "http://127.0.0.1:18092",
		"http://localhost:18092":         "http://localhost:18092",
		"http://admin.main.localhost:1":  "http://admin.main.localhost:1",
		"http://Main.Localhost:18091":    "http://main.localhost:18091",
		"http://LOCALHOST:18092":         "http://localhost:18092",
		"http://[::1]:18092":             "http://[::1]:18092",
		"http://127.8.9.10:1":            "http://127.8.9.10:1",
		"https://admin.example.org":      "https://admin.example.org",
		"https://Admin.Example.org/":     "https://admin.example.org",
		"HTTPS://admin.example.org":      "https://admin.example.org",
		"https://admin.example.org:8443": "https://admin.example.org:8443",
		// The browser drops a scheme's own port from the origin.
		"https://admin.example.org:443": "https://admin.example.org",
		"http://127.0.0.1:80":           "http://127.0.0.1",
		"http://localhost:443":          "http://localhost:443",
		"https://admin.example.org:80":  "https://admin.example.org:80",
		"https://xn--rdby-ura.dk":       "https://xn--rdby-ura.dk",
	}
	for in, want := range good {
		o, err := ParseConsoleOrigin(in)
		if err != nil {
			t.Errorf("ParseConsoleOrigin(%q): %v", in, err)
			continue
		}
		if o.Origin != want {
			t.Errorf("ParseConsoleOrigin(%q).Origin = %q, want %q", in, o.Origin, want)
		}
	}
	bad := []string{
		"",
		"127.0.0.1:18092",                 // no scheme
		"ftp://127.0.0.1:18092",           // not http(s)
		"http://admin.example.org",        // plain http off loopback
		"http://192.168.1.5:18092",        // plain http off loopback
		"http://localhost.example.org:1",  // only the exact loopback names
		"http://xlocalhost:1",             // only localhost and names under it
		"https://admin.example.org/admin", // a path
		"https://admin.example.org/?x=1",  // a query
		"https://admin.example.org/#x",    // a fragment
		"https://user@admin.example.org",  // userinfo
		"https://",                        // no host
		"https://admin.example.org:0",     // port 0
		"https://admin.example.org:99999", // port out of range
		"https://admin.example.org:x",     // not a port
		"https://admin example.org",       // space
		" https://admin.example.org",      // leading space
		"https://rødby.dk",                // not ASCII: the browser shows xn--rdby-ura.dk
		"https://r%C3%B8dby.dk",           // percent escapes
		"https://admin%2eexample.org",     // percent escapes
		"https://admin.example.org.",      // trailing dot
		"https://admin..example.org",      // empty label
		"https://127.1",                   // IPv4 shorthand: the browser shows 127.0.0.1
		"http://127.1:18092",              // IPv4 shorthand
		"https://0x7f.0.0.1",              // hex IPv4
		"https://1.2.3.04",                // a leading zero
		"http://[0:0:0:0:0:0:0:1]:1",      // IPv6 not in its short form
		"http://[::ffff:127.0.0.1]:1",     // an IPv4-mapped address
		"http://[::ffff:7f00:1]:1",        // an IPv4-mapped address, the browser's form
		"https://[::1.2.3.4]",             // a dotted part: the browser writes ::102:304
		"http://[fe80::1%25en0]:1",        // a zone
		"https://admin.example.org:0443",  // a port with a leading zero
	}
	for _, in := range bad {
		if o, err := ParseConsoleOrigin(in); err == nil {
			t.Errorf("ParseConsoleOrigin(%q) = %+v, want an error", in, o)
		}
	}
}

func TestParseConsoleOriginFields(t *testing.T) {
	o, err := ParseConsoleOrigin("https://admin.example.org:8443")
	if err != nil {
		t.Fatal(err)
	}
	if o.Host != "admin.example.org:8443" || !o.Secure || o.WebSocket != "wss://admin.example.org:8443" {
		t.Errorf("got %+v", o)
	}
	o, err = ParseConsoleOrigin("http://127.0.0.1:18092")
	if err != nil {
		t.Fatal(err)
	}
	if o.Host != "127.0.0.1:18092" || o.Secure || o.WebSocket != "ws://127.0.0.1:18092" {
		t.Errorf("got %+v", o)
	}
}

// The console runs only when the gateway is switched on and both listen and
// origin are set; a bad origin is an error, not a silent off.
func TestConsoleSettings(t *testing.T) {
	on := func(ac *AdminConsoleConfig) *Config { return &Config{Enabled: boolp(true), AdminConsole: ac} }
	off := &Config{Enabled: boolp(false), AdminConsole: &AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: testConsoleOrigin}}

	cases := []struct {
		name    string
		cfg     *Config
		want    bool
		wantErr bool
	}{
		{"nil config", nil, false, false},
		{"gateway off", off, false, false},
		{"no console block", on(nil), false, false},
		{"empty listen", on(&AdminConsoleConfig{Origin: testConsoleOrigin}), false, false},
		{"listen without origin", on(&AdminConsoleConfig{Listen: "127.0.0.1:18092"}), false, true},
		{"bad origin", on(&AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: "http://admin.example.org"}), false, true},
		{"on", on(&AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: testConsoleOrigin}), true, false},
	}
	for _, c := range cases {
		s, err := c.cfg.Console(testMainBase)
		if (err != nil) != c.wantErr {
			t.Errorf("%s: err = %v, wantErr %v", c.name, err, c.wantErr)
		}
		if (s != nil) != c.want {
			t.Errorf("%s: settings = %+v, want on=%v", c.name, s, c.want)
		}
	}
}

func TestConsoleSessionHours(t *testing.T) {
	mk := func(h int) *Config {
		return &Config{Enabled: boolp(true), AdminConsole: &AdminConsoleConfig{
			Listen: "127.0.0.1:18092", Origin: testConsoleOrigin, SessionHours: h}}
	}
	for h, want := range map[int]int{0: 8, -1: 8, 1: 1, 8: 8, 24: 24, 25: 8, 1000: 8} {
		s, err := mk(h).Console(testMainBase)
		if err != nil || s == nil {
			t.Fatalf("hours %d: %v", h, err)
		}
		if s.SessionHours != want {
			t.Errorf("sessionHours %d → %d, want %d", h, s.SessionHours, want)
		}
	}
}

// The console's two times (§11): gateway.adminIdleMinutes 1–60
// (default 10) and gateway.removeWaitSeconds 5–60 (default 6, past the
// firmware's 5 s lazy ACL save). A value outside its bounds is the default.
func TestConsoleTimes(t *testing.T) {
	mk := func(idle, wait int) *Config {
		return &Config{Enabled: boolp(true), AdminIdleMinutes: idle, RemoveWaitSeconds: wait,
			AdminConsole: &AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: testConsoleOrigin}}
	}
	for idle, want := range map[int]int{0: 10, -1: 10, 1: 1, 10: 10, 37: 37, 60: 60, 61: 10, 1000: 10} {
		s, err := mk(idle, 0).Console(testMainBase)
		if err != nil || s == nil {
			t.Fatalf("idle %d: %v", idle, err)
		}
		if s.AdminIdleMinutes != want || s.RemoveWaitSeconds != DefaultRemoveWaitSeconds {
			t.Errorf("adminIdleMinutes %d → %d (wait %d), want %d", idle, s.AdminIdleMinutes, s.RemoveWaitSeconds, want)
		}
	}
	for wait, want := range map[int]int{0: 6, -1: 6, 1: 6, 4: 6, 5: 5, 6: 6, 23: 23, 60: 60, 61: 6} {
		s, err := mk(0, wait).Console(testMainBase)
		if err != nil || s == nil {
			t.Fatalf("wait %d: %v", wait, err)
		}
		if s.RemoveWaitSeconds != want || s.AdminIdleMinutes != DefaultAdminIdleMinutes {
			t.Errorf("removeWaitSeconds %d → %d (idle %d), want %d", wait, s.RemoveWaitSeconds, s.AdminIdleMinutes, want)
		}
	}
	if DefaultAdminIdleMinutes != 10 || DefaultRemoveWaitSeconds != 6 {
		t.Errorf("defaults %d min, %d s; the contract says 10 and 6", DefaultAdminIdleMinutes, DefaultRemoveWaitSeconds)
	}
}

// The console gets the account's send limit as the server applies it
// (Limits().AccountPerHour), so it can say when a check refused for too many
// commands can be sent whole.
func TestConsoleAccountPerHour(t *testing.T) {
	for per, want := range map[int]int{0: 60, -1: 60, 1: 1, 60: 60, 120: 120, 600: 600, 601: 60} {
		c := &Config{Enabled: boolp(true), AccountPerHour: per,
			AdminConsole: &AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: testConsoleOrigin}}
		s, err := c.Console(testMainBase)
		if err != nil || s == nil {
			t.Fatalf("accountPerHour %d: %v", per, err)
		}
		if s.AccountPerHour != want || s.AccountPerHour != c.Limits().AccountPerHour {
			t.Errorf("accountPerHour %d → %d, want %d (limits %d)", per, s.AccountPerHour, want, c.Limits().AccountPerHour)
		}
	}
}

// The two times come from the gateway block by these JSON names.
func TestConsoleTimesJSON(t *testing.T) {
	var c Config
	if err := json.Unmarshal([]byte(`{"adminIdleMinutes":15,"removeWaitSeconds":8}`), &c); err != nil {
		t.Fatal(err)
	}
	if c.AdminIdleMinutes != 15 || c.RemoveWaitSeconds != 8 {
		t.Errorf("got %+v", c)
	}
}

// The console has its own host name under the main app's. Its
// passkeys' relying party is then its own, which the main app cannot ask
// for. No cookie is shared, so the main host needs no dot.
// MainOrigin is the main app's origin as a browser writes it, for the
// console's links into MeshView: lower case, no default port; empty
// when branding.publicBaseUrl has a path, as a link to its origin would miss
// it.
func TestConsoleMainOrigin(t *testing.T) {
	mk := func(origin string) *Config {
		return &Config{Enabled: boolp(true), AdminConsole: &AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: origin}}
	}
	for _, c := range []struct{ base, origin, want string }{
		{"https://scope.example", "https://admin.scope.example", "https://scope.example"},
		{"https://scope.example/", "https://admin.scope.example:8443", "https://scope.example"},
		{"https://Scope.Example:443/", "https://a.b.scope.example", "https://scope.example"},
		{" https://scope.example:8443 ", "https://admin.scope.example", "https://scope.example:8443"},
		{"http://localhost:18091", "http://admin.localhost:18092", "http://localhost:18091"},
		{"http://main.localhost:80", "http://admin.main.localhost:2", "http://main.localhost"},
		{"https://scope.example/meshview/", "https://admin.scope.example", ""},
		{"https://scope.example/?x=1", "https://admin.scope.example", ""},
		{"https://scope.example/#/nodes", "https://admin.scope.example", ""},
	} {
		s, err := mk(c.origin).Console(c.base)
		if err != nil || s == nil {
			t.Fatalf("%s under %s: %v", c.origin, c.base, err)
		}
		if s.MainOrigin != c.want {
			t.Errorf("%q: MainOrigin %q, want %q", c.base, s.MainOrigin, c.want)
		}
	}
}

func TestConsoleNeedsItsOwnHostNameUnderTheMainApps(t *testing.T) {
	mk := func(origin string) *Config {
		return &Config{Enabled: boolp(true), AdminConsole: &AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: origin}}
	}
	good := []struct{ base, origin string }{
		{"https://scope.example", "https://admin.scope.example"},
		{"https://scope.example/", "https://admin.scope.example:8443"},
		{"https://Scope.Example:443/", "https://a.b.scope.example"},
		{" https://scope.example ", "https://admin.scope.example"},
		{testMainBase, testConsoleOrigin},
		{"http://localhost:18091", "http://admin.localhost:18092"},
	}
	for _, g := range good {
		if s, err := mk(g.origin).Console(g.base); err != nil || s == nil {
			t.Errorf("%s under %s: %v", g.origin, g.base, err)
		}
	}
	bad := []struct{ name, base, origin string }{
		{"the same host, another port", "https://scope.example", "https://scope.example:8443"},
		{"the same host on a test instance", "http://localhost:18091", "http://localhost:18092"},
		{"a sibling", "https://scope.example", "https://console.example"},
		{"a name that only ends the same", "https://scope.example", "https://adminscope.example"},
		{"the main app under the console", "https://admin.scope.example", "https://scope.example"},
		{"an IP address", "http://127.0.0.1:18091", "http://127.0.0.1:18092"},
		{"no public base", "", "https://admin.scope.example"},
		{"a public base without a scheme", "scope.example", "https://admin.scope.example"},
		{"a public base with user info", "https://u@scope.example", "https://admin.scope.example"},
		{"a public base that is not http", "ftp://scope.example", "https://admin.scope.example"},
		{"a public base that is not http, on loopback", "ftp://main.localhost:1", "http://admin.main.localhost:2"},
		{"a main host with a trailing dot", "https://scope.example.", "https://admin.scope.example"},
		{"an IP console that ends like the main host", "http://0.0.1:1", "http://127.0.0.1:2"},
		{"another scheme", "https://main.localhost", "http://admin.main.localhost"},
	}
	for _, b := range bad {
		if s, err := mk(b.origin).Console(b.base); err == nil || s != nil {
			t.Errorf("%s (%s under %s): %+v, want an error", b.name, b.origin, b.base, s)
		}
	}
	// A main app on an IP address (an earlier test set-up) is told
	// so, not given an impossible example such as admin.127.0.0.1.
	_, err := mk("http://127.0.0.1:18092").Console("http://127.0.0.1:18091")
	if err == nil || !strings.Contains(err.Error(), "main app's host 127.0.0.1 is an IP address") || strings.Contains(err.Error(), "admin.127") {
		t.Errorf("main app on an IP address: %v", err)
	}
}
