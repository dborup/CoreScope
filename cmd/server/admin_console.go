package main

import (
	"bytes"
	"fmt"
	"html"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The admin console's own listener (contract §10, D2c).
//
// Phase 2 admin keys live in the console origin's IndexedDB, apart from
// CoreScope's other pages, which render node-controlled text from the mesh.
// This listener serves only the console's own files and an allowlist of
// shared modules, with a strict CSP and Trusted Types on every answer, and
// refuses any Host but the console's. Its API and WebSocket (the hand-over
// sign-in and the console's session) are Server.consoleAPI. It reads
// files only: the server stays read-only (#1283).

// consoleSharedModules are the files from public/ the console may load.
// They must contain no HTML sinks and reach no global document
// (test-admin-console-keystore.js checks the console's own files and
// these): mesh-crypto.js is pure crypto, mesh-remote.js the packet formats,
// mesh-session.js the transport and the answer checks,
// own-route.js and own-route-picker.js the owner's own route (the picker
// takes the page's DOM as an option).
var consoleSharedModules = map[string]bool{
	"mesh-crypto.js":      true,
	"mesh-remote.js":      true,
	"mesh-session.js":     true,
	"own-route.js":        true,
	"own-route-picker.js": true,
}

// consoleIcon is the tab icon the browser asks for by itself: CoreScope's
// favicon from public/, under the console's headers (its CSP allows
// img-src 'self'). Without it Chrome logs a 404 on every load.
const consoleIcon = "favicon.ico"

// consoleFileName is one path segment: no directories, no dot files.
var consoleFileName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]*\.(js|css)$`)

const consoleOriginPlaceholder = "__CONSOLE_ORIGIN__"

type adminConsole struct {
	origin    gateway.ConsoleOrigin
	dir       string
	publicDir string
	index     []byte
	csp       string
	// api serves /api/ and /ws (Server.consoleAPI); nil answers 404.
	api http.Handler
}

// newAdminConsole reads the console's index.html once and fills in its
// origin. A missing index or placeholder is a broken build: no console.
func newAdminConsole(o gateway.ConsoleOrigin, consoleDir, publicDir string) (*adminConsole, error) {
	dir, err := filepath.Abs(consoleDir)
	if err != nil {
		return nil, err
	}
	pub, err := filepath.Abs(publicDir)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, "index.html"))
	if err != nil {
		return nil, fmt.Errorf("admin console index: %w", err)
	}
	if bytes.Count(raw, []byte(consoleOriginPlaceholder)) != 1 {
		return nil, fmt.Errorf("admin console index: want %s exactly once", consoleOriginPlaceholder)
	}
	index := bytes.Replace(raw, []byte(consoleOriginPlaceholder), []byte(html.EscapeString(o.Origin)), 1)
	return &adminConsole{origin: o, dir: dir, publicDir: pub, index: index, csp: consoleCSP(o)}, nil
}

// consoleCSP is the console's policy (contract §10). The WebSocket origin
// is named because some browsers do not match ws/wss to 'self'.
func consoleCSP(o gateway.ConsoleOrigin) string {
	return "default-src 'none'; script-src 'self'; style-src 'self'; " +
		"connect-src 'self' " + o.WebSocket + "; img-src 'self'; worker-src 'none'; " +
		"base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
		"require-trusted-types-for 'script'; trusted-types 'none'"
}

func (c *adminConsole) setHeaders(h http.Header) {
	h.Set("Content-Security-Policy", c.csp)
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Cache-Control", "no-store")
	if c.origin.Secure {
		h.Set("Strict-Transport-Security", "max-age=63072000")
	}
}

func (c *adminConsole) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.setHeaders(w.Header())
	// Another name for this listener is another origin to the browser, with
	// its own IndexedDB: answer only under the console's own.
	if !strings.EqualFold(r.Host, c.origin.Host) {
		http.Error(w, "misdirected request", http.StatusMisdirectedRequest)
		return
	}
	if p := r.URL.Path; p == "/ws" || strings.HasPrefix(p, "/api/") {
		if c.api == nil {
			http.NotFound(w, r)
			return
		}
		c.api.ServeHTTP(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	p := r.URL.Path
	if r.URL.RawPath != "" || !isSafeStaticPath(p, r.URL.RawPath) {
		http.NotFound(w, r)
		return
	}
	if p == "/" || p == "/index.html" {
		c.write(w, r, "text/html; charset=utf-8", c.index)
		return
	}
	if p == "/"+consoleIcon {
		body, err := readRegularFile(filepath.Join(c.publicDir, consoleIcon))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		c.write(w, r, "image/x-icon", body)
		return
	}
	name := strings.TrimPrefix(p, "/")
	if !consoleFileName.MatchString(name) {
		http.NotFound(w, r)
		return
	}
	dir := c.dir
	if consoleSharedModules[name] {
		dir = c.publicDir
	}
	body, err := readRegularFile(filepath.Join(dir, name))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	ct := "text/javascript; charset=utf-8"
	if strings.HasSuffix(name, ".css") {
		ct = "text/css; charset=utf-8"
	}
	c.write(w, r, ct, body)
}

func (c *adminConsole) write(w http.ResponseWriter, r *http.Request, contentType string, body []byte) {
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", fmt.Sprint(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		w.Write(body)
	}
}

// readRegularFile reads a regular file, never a directory or a link.
func readRegularFile(path string) ([]byte, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("%s: not a regular file", path)
	}
	return os.ReadFile(path)
}

// consoleSettings is the configured console with its values checked, or nil
// when none is configured (gateway on and gateway.adminConsole.listen set).
func consoleSettings(srv *Server) (*gateway.ConsoleSettings, error) {
	var gc *gateway.Config
	var base string
	if srv != nil && srv.cfg != nil {
		gc = srv.cfg.Gateway
		base = configPublicBase(srv.cfg)
	}
	return gc.Console(base)
}

// refuseConsoleHost answers 421 on the site's listener for the console's
// host name, at any port and in Host or X-Forwarded-Host: nothing else may
// live under that name (contract §10). A proxy that sent it to the site, by
// a wildcard, a default server or a fallback, would otherwise run the main
// app, which renders node-controlled text, on the console's origin, where a
// script could ask for the admin passkeys. Without a console (or with a
// broken setting, which keeps the console off) it returns site.
func refuseConsoleHost(srv *Server, site http.Handler) http.Handler {
	s, err := consoleSettings(srv)
	if err != nil || s == nil {
		return site
	}
	name := hostName(s.Origin.Host)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fwd, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Host"), ",")
		if hostName(r.Host) == name || hostName(strings.TrimSpace(fwd)) == name {
			http.Error(w, "misdirected request", http.StatusMisdirectedRequest)
			return
		}
		site.ServeHTTP(w, r)
	})
}

// hostName is a Host header's name: no port, lower case, no trailing dot.
func hostName(h string) string {
	if n, _, err := net.SplitHostPort(h); err == nil {
		h = n
	}
	return strings.TrimSuffix(strings.ToLower(h), ".")
}

// newConsoleServer builds the console's listener, or nil when no console is
// configured (gateway on and gateway.adminConsole.listen set).
func newConsoleServer(srv *Server, consoleDir, publicDir string, sitePort int) (*http.Server, error) {
	s, err := consoleSettings(srv)
	if err != nil || s == nil {
		return nil, err
	}
	// The site listens on every address. A console on the same port could
	// bind 127.0.0.1 beside it on some systems and take the site's loopback
	// traffic, or lose the race and stay off; refuse it instead.
	_, p, err := net.SplitHostPort(s.Listen)
	if err != nil {
		return nil, fmt.Errorf("gateway.adminConsole.listen %q: %v", s.Listen, err)
	}
	port, err := strconv.Atoi(p)
	if err != nil || port < 1 || port > 65535 {
		return nil, fmt.Errorf("gateway.adminConsole.listen %q needs a port from 1 to 65535", s.Listen)
	}
	if port == sitePort {
		return nil, fmt.Errorf("gateway.adminConsole.listen %q uses the site's port %d", s.Listen, sitePort)
	}
	if consoleDir == "" {
		consoleDir = defaultConsoleDir(publicDir)
	}
	c, err := newAdminConsole(s.Origin, consoleDir, publicDir)
	if err != nil {
		return nil, err
	}
	c.api = srv.consoleAPI()
	log.Printf("[console] admin console on %s as %s", s.Listen, s.Origin.Origin)
	return &http.Server{
		Addr:              s.Listen,
		Handler:           c,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 16,
	}, nil
}

// listenConsole binds the console's address before the site starts, so a
// console that cannot run is known at once. Without a listener (no console,
// a setting newConsoleServer refused, the address taken) the console is off
// everywhere: the account config says so and the hand-over sends nobody to
// an origin no one listens on.
func listenConsole(srv *Server, cs *http.Server) net.Listener {
	var ln net.Listener
	if cs != nil {
		var err error
		if ln, err = net.Listen("tcp", cs.Addr); err != nil {
			log.Printf("[console] WARNING: the admin console stays off: %v", err)
			ln = nil
		}
	}
	if ln == nil {
		srv.consoleSvc().enabled = false
	}
	return ln
}

// defaultConsoleDir is admin-console beside the public directory, as in the
// repository and the Docker image (/app/public, /app/admin-console).
func defaultConsoleDir(publicDir string) string {
	abs, err := filepath.Abs(publicDir)
	if err != nil {
		abs = publicDir
	}
	return filepath.Join(filepath.Dir(abs), "admin-console")
}
