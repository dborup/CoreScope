package gateway

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

// AdminConsoleConfig is gateway.adminConsole (contract §10, D2c): the admin
// console's own listener. Phase 2 keys live in the console origin's
// IndexedDB, so that origin must never change once a key is made.
type AdminConsoleConfig struct {
	// Listen is the console listener's address, e.g. 127.0.0.1:18092. Empty
	// means no console.
	Listen string `json:"listen,omitempty"`
	// Origin is the console's public origin, exactly as the browser sees it
	// (scheme://host[:port]). https, except on a loopback name. Its host is
	// its own, under the main app's (branding.publicBaseUrl), e.g.
	// admin.<main host>.
	Origin string `json:"origin,omitempty"`
	// SessionHours is how long a console session lasts; it is not
	// renewed.
	SessionHours int `json:"sessionHours,omitempty"`
}

const (
	DefaultConsoleSessionHours = 8
	MaxConsoleSessionHours     = 24
	// gateway.adminIdleMinutes: 1 to 60.
	DefaultAdminIdleMinutes = 10
	MaxAdminIdleMinutes     = 60
	// gateway.removeWaitSeconds: never below the firmware's lazy ACL save
	// (LAZY_CONTACTS_WRITE_DELAY, 5 s).
	DefaultRemoveWaitSeconds = 6
	MinRemoveWaitSeconds     = 5
	MaxRemoveWaitSeconds     = 60
)

// ConsoleOrigin is a checked console origin.
type ConsoleOrigin struct {
	Origin    string // scheme://host[:port], lower case
	Host      string // host[:port] as it appears in the Host header
	Secure    bool   // https
	WebSocket string // the same origin with ws or wss
}

// ConsoleSettings is a console that is switched on, with its values checked.
type ConsoleSettings struct {
	Listen       string
	Origin       ConsoleOrigin
	SessionHours int
	// The console's times from the gateway block, which the console page
	// gets from its sign-in and /api/console/me.
	AdminIdleMinutes  int
	RemoveWaitSeconds int
	// The account's send limit (gateway.accountPerHour, as Limits), so the
	// console can say when a check refused for too many commands can be
	// sent whole.
	AccountPerHour int
	// MainOrigin is the main app's origin as a browser writes it (lower
	// case, no default port), for the console's links into MeshView.
	// Empty when branding.publicBaseUrl has a path, a query or a
	// fragment, as a link to its origin would miss them.
	MainOrigin string
}

// Console returns the console's settings when it is on: the gateway is
// switched on and gateway.adminConsole.listen is set. publicBase is
// branding.publicBaseUrl, the main app's address. A listen without a valid
// origin, or with one that is not its own host name under the main app's,
// is an error, so a typo never runs a console under an origin the browser
// would not use.
func (c *Config) Console(publicBase string) (*ConsoleSettings, error) {
	if !c.Requested() || c.AdminConsole == nil || strings.TrimSpace(c.AdminConsole.Listen) == "" {
		return nil, nil
	}
	o, err := ParseConsoleOrigin(c.AdminConsole.Origin)
	if err != nil {
		return nil, fmt.Errorf("gateway.adminConsole.origin: %w", err)
	}
	if err := checkConsoleUnderMain(publicBase, o); err != nil {
		return nil, fmt.Errorf("gateway.adminConsole.origin %s: %w", o.Origin, err)
	}
	return &ConsoleSettings{
		Listen:            strings.TrimSpace(c.AdminConsole.Listen),
		Origin:            o,
		SessionHours:      bounded(c.AdminConsole.SessionHours, MaxConsoleSessionHours, DefaultConsoleSessionHours),
		AdminIdleMinutes:  bounded(c.AdminIdleMinutes, MaxAdminIdleMinutes, DefaultAdminIdleMinutes),
		RemoveWaitSeconds: within(c.RemoveWaitSeconds, MinRemoveWaitSeconds, MaxRemoveWaitSeconds, DefaultRemoveWaitSeconds),
		AccountPerHour:    c.Limits().AccountPerHour,
		MainOrigin:        mainOrigin(publicBase),
	}, nil
}

// mainOrigin is publicBase's origin in a browser's form, or "" when
// publicBase is more than an origin. checkConsoleUnderMain has checked it is
// an absolute http(s) address.
func mainOrigin(publicBase string) string {
	u, err := url.Parse(strings.TrimSpace(publicBase))
	if err != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	if p := u.Port(); p != "" && !(scheme == "https" && p == "443") && !(scheme == "http" && p == "80") {
		host += ":" + p
	}
	return scheme + "://" + host
}

// checkConsoleUnderMain checks that the console has its own host name under
// the main app's. A page may ask for a passkey only for its own
// host name or one it is under, so the console's passkeys, whose relying
// party is the console's host name, are out of the main app's reach (the
// console's listener serves no /.well-known/webauthn that could widen it).
// No cookie is shared between them.
func checkConsoleUnderMain(publicBase string, o ConsoleOrigin) error {
	u, err := url.Parse(strings.TrimSpace(publicBase))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return errors.New("needs branding.publicBaseUrl, the main app's absolute http(s) address")
	}
	if (u.Scheme == "https") != o.Secure {
		return errors.New("the console and the main app (branding.publicBaseUrl) must both use https, or both plain http on localhost")
	}
	main := strings.ToLower(u.Hostname())
	if net.ParseIP(main) != nil {
		return fmt.Errorf("the main app's host %s is an IP address, which has no names under it: "+
			"give it a host name, such as main.localhost on a test instance", main)
	}
	// The console's host is in the browser's form (ParseConsoleOrigin). A
	// name that ends in "."+main makes main a valid name too; an IP address
	// could only end in one by accident (127.0.0.1 under 0.0.1).
	ou, err := url.Parse(o.Origin)
	if err != nil {
		return err
	}
	if net.ParseIP(ou.Hostname()) != nil {
		return errors.New("needs a host name, not an IP address")
	}
	if !strings.HasSuffix(ou.Hostname(), "."+main) {
		return fmt.Errorf("must be a host name of its own under the main app's, such as admin.%s", main)
	}
	return nil
}

// ParseConsoleOrigin checks a console origin: http or https, a host, an
// optional port, nothing else. Plain http only on a loopback name
// (localhost or a name under it, 127.0.0.0/8, ::1), where browsers keep
// Secure cookies.
func ParseConsoleOrigin(s string) (ConsoleOrigin, error) {
	var o ConsoleOrigin
	if s == "" {
		return o, errors.New("empty")
	}
	if strings.TrimSpace(s) != s || strings.ContainsAny(s, " \t\r\n") {
		return o, errors.New("contains white space")
	}
	u, err := url.Parse(s)
	if err != nil {
		return o, err
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return o, errors.New("not http or https")
	}
	if u.User != nil {
		return o, errors.New("has user info")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.Opaque != "" {
		return o, errors.New("has more than scheme, host and port")
	}
	if strings.HasSuffix(s, "#") {
		return o, errors.New("has a fragment")
	}
	hostname := strings.ToLower(u.Hostname())
	if hostname == "" {
		return o, errors.New("no host")
	}
	if err := checkOriginHost(hostname); err != nil {
		return o, err
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
			return o, errors.New("bad port")
		}
	}
	if strings.HasSuffix(u.Host, ":") {
		return o, errors.New("bad port")
	}
	// The browser leaves a scheme's own port out of the origin.
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	if scheme == "http" && !isLoopbackName(hostname) {
		return o, errors.New("plain http is allowed only on localhost (or a name under it), 127.0.0.0/8 or ::1")
	}
	host := hostname
	if strings.Contains(hostname, ":") {
		host = "[" + hostname + "]"
	}
	if port != "" {
		host += ":" + port
	}
	o.Origin = scheme + "://" + host
	o.Host = host
	o.Secure = scheme == "https"
	if o.Secure {
		o.WebSocket = "wss://" + host
	} else {
		o.WebSocket = "ws://" + host
	}
	return o, nil
}

// checkOriginHost accepts the host only in the form a browser serialises it
// in an origin, so the configured origin compares equal to the Origin and
// Host headers: an ASCII name (an internationalised one in its xn-- form), a
// dotted-quad IPv4 address, or a bracketed IPv6 address. No trailing dot, no
// IPv4 shorthand such as 127.1 or 0x7f.1. (url.Parse already refuses ASCII
// percent escapes in a host; non-ASCII ones fail the ASCII check here.)
func checkOriginHost(hostname string) error {
	if strings.Contains(hostname, ":") {
		ip, err := netip.ParseAddr(hostname)
		if err != nil || !ip.Is6() || ip.Zone() != "" {
			return errors.New("not an IPv6 address")
		}
		if ip.Is4In6() {
			// Go and the browser write these differently (::ffff:127.0.0.1
			// against ::ffff:7f00:1); write the IPv4 address instead.
			return errors.New("an IPv4-mapped IPv6 address; write the IPv4 address")
		}
		if ip.String() != hostname {
			return fmt.Errorf("write the IPv6 address as %s", ip.String())
		}
		return nil
	}
	for _, r := range hostname {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '.' || r == '-') {
			return errors.New("the host is not plain ASCII; write an internationalised name in its xn-- form")
		}
	}
	labels := strings.Split(hostname, ".")
	for _, l := range labels {
		if l == "" {
			return errors.New("the host has an empty label or a trailing dot")
		}
	}
	last := labels[len(labels)-1]
	if isAllDigits(last) || strings.HasPrefix(last, "0x") {
		ip, err := netip.ParseAddr(hostname)
		if err != nil || !ip.Is4() { // netip refuses leading zeros and shorthand
			return errors.New("write an IPv4 address as four decimal numbers")
		}
	}
	return nil
}

func isAllDigits(s string) bool {
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return s != ""
}

func isLoopbackName(h string) bool {
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}
