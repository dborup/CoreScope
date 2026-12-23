package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/gateway"
)

// The admin console's own listener (contract §10, D2c). It
// serves only the console's files and an allowlist of shared modules, with
// strict headers on every answer, and refuses any other Host.

const testConsoleIndex = `<!DOCTYPE html><html><head>` +
	`<meta name="mv-console-origin" content="__CONSOLE_ORIGIN__">` +
	`</head><body>console</body></html>`

func consoleDirs(t *testing.T) (consoleDir, publicDir string) {
	t.Helper()
	consoleDir, publicDir = t.TempDir(), t.TempDir()
	write := func(dir, name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(consoleDir, "index.html", testConsoleIndex)
	write(consoleDir, "console.js", "/* console */")
	write(consoleDir, "console.css", "/* css */")
	write(consoleDir, "notes.txt", "not served")
	if err := os.Mkdir(filepath.Join(consoleDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(consoleDir, "sub"), "deep.js", "/* deep */")
	write(publicDir, "mesh-crypto.js", "/* mesh-crypto */")
	write(publicDir, "mesh-remote.js", "/* mesh-remote */")
	write(publicDir, "mesh-session.js", "/* mesh-session */")
	write(publicDir, "node-remote.js", "/* the main app's remote access */")
	write(publicDir, "app.js", "/* the main app */")
	write(publicDir, "index.html", "<html>SPA</html>")
	write(publicDir, "favicon.ico", "ICO")
	write(publicDir, "favicon.svg", "<svg/>")
	return consoleDir, publicDir
}

func testConsole(t *testing.T, origin string) *adminConsole {
	t.Helper()
	cd, pd := consoleDirs(t)
	o, err := gateway.ParseConsoleOrigin(origin)
	if err != nil {
		t.Fatal(err)
	}
	c, err := newAdminConsole(o, cd, pd)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func consoleGet(c http.Handler, method, host, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	req.Host = host
	w := httptest.NewRecorder()
	c.ServeHTTP(w, req)
	return w
}

const wantConsoleCSP = "default-src 'none'; script-src 'self'; style-src 'self'; " +
	"connect-src 'self' ws://127.0.0.1:18092; img-src 'self'; worker-src 'none'; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
	"require-trusted-types-for 'script'; trusted-types 'none'"

func assertConsoleHeaders(t *testing.T, what string, w *httptest.ResponseRecorder, wantCSP string, hsts bool) {
	t.Helper()
	h := w.Header()
	if got := h.Get("Content-Security-Policy"); got != wantCSP {
		t.Errorf("%s: CSP\n got %q\nwant %q", what, got, wantCSP)
	}
	for k, v := range map[string]string{
		"Cross-Origin-Opener-Policy":   "same-origin",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Referrer-Policy":              "no-referrer",
		"X-Content-Type-Options":       "nosniff",
		"X-Frame-Options":              "DENY",
		"Cache-Control":                "no-store",
	} {
		if got := h.Get(k); got != v {
			t.Errorf("%s: %s = %q, want %q", what, k, got, v)
		}
	}
	if got := h.Get("Strict-Transport-Security"); (got != "") != hsts {
		t.Errorf("%s: Strict-Transport-Security = %q, want present=%v", what, got, hsts)
	}
}

func TestAdminConsoleServesItsFilesWithStrictHeaders(t *testing.T) {
	c := testConsole(t, "http://127.0.0.1:18092")
	const host = "127.0.0.1:18092"

	for _, p := range []string{"/", "/index.html"} {
		w := consoleGet(c, "GET", host, p)
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s: %d", p, w.Code)
		}
		if ct := w.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
			t.Errorf("GET %s: Content-Type %q", p, ct)
		}
		body := w.Body.String()
		if !strings.Contains(body, `content="http://127.0.0.1:18092"`) || strings.Contains(body, "__CONSOLE_ORIGIN__") {
			t.Errorf("GET %s: the origin is not filled in: %s", p, body)
		}
		assertConsoleHeaders(t, "GET "+p, w, wantConsoleCSP, false)
	}

	for path, want := range map[string]string{
		"/console.js":      "/* console */",
		"/console.css":     "/* css */",
		"/mesh-crypto.js":  "/* mesh-crypto */", // the shared allowlist
		"/mesh-remote.js":  "/* mesh-remote */",
		"/mesh-session.js": "/* mesh-session */",
	} {
		w := consoleGet(c, "GET", host, path)
		if w.Code != http.StatusOK || w.Body.String() != want {
			t.Errorf("GET %s: %d %q", path, w.Code, w.Body.String())
		}
		assertConsoleHeaders(t, "GET "+path, w, wantConsoleCSP, false)
	}
	if ct := consoleGet(c, "GET", host, "/console.js").Header().Get("Content-Type"); ct != "text/javascript; charset=utf-8" {
		t.Errorf("console.js Content-Type %q", ct)
	}
	if ct := consoleGet(c, "GET", host, "/console.css").Header().Get("Content-Type"); ct != "text/css; charset=utf-8" {
		t.Errorf("console.css Content-Type %q", ct)
	}
	// HEAD answers like GET, without a body.
	if w := consoleGet(c, "HEAD", host, "/console.js"); w.Code != http.StatusOK || w.Body.Len() != 0 {
		t.Errorf("HEAD /console.js: %d, %d bytes", w.Code, w.Body.Len())
	}
	// The tab icon: CoreScope's favicon.ico from public/, under the console's
	// headers, so the browser's own request for it finds it.
	w := consoleGet(c, "GET", host, "/favicon.ico")
	if w.Code != http.StatusOK || w.Body.String() != "ICO" || w.Header().Get("Content-Type") != "image/x-icon" {
		t.Errorf("GET /favicon.ico: %d %q %q", w.Code, w.Body.String(), w.Header().Get("Content-Type"))
	}
	assertConsoleHeaders(t, "GET /favicon.ico", w, wantConsoleCSP, false)
	if w := consoleGet(c, "HEAD", host, "/favicon.ico"); w.Code != http.StatusOK || w.Body.Len() != 0 || w.Header().Get("Content-Length") != "3" {
		t.Errorf("HEAD /favicon.ico: %d, %d bytes, Content-Length %q", w.Code, w.Body.Len(), w.Header().Get("Content-Length"))
	}
	// Without the icon in public/: a plain 404, with the console's headers.
	if err := os.Remove(filepath.Join(c.publicDir, "favicon.ico")); err != nil {
		t.Fatal(err)
	}
	w = consoleGet(c, "GET", host, "/favicon.ico")
	if w.Code != http.StatusNotFound {
		t.Errorf("GET /favicon.ico without the icon: %d", w.Code)
	}
	assertConsoleHeaders(t, "GET /favicon.ico without the icon", w, wantConsoleCSP, false)
}

func TestAdminConsoleRefusesEverythingElse(t *testing.T) {
	c := testConsole(t, "http://127.0.0.1:18092")
	const host = "127.0.0.1:18092"
	for _, p := range []string{
		"/app.js",          // a main-app file is not on the allowlist
		"/node-remote.js",  // nor the node page's remote access, which builds DOM
		"/favicon.svg",     // only the icon the browser asks for by itself
		"/sub/favicon.ico", // the icon only at the root
		"/notes.txt",       // not a type the console serves
		"/sub/deep.js",     // no subdirectories
		"/sub/",            // no listings
		"/.hidden.js",      // no dot files
		// Related origins (WebAuthn): a list here could let another origin
		// use the console's passkeys.
		"/.well-known/webauthn",
		"/missing.js",        // absent
		"/api/account",       // no APIs yet
		"/ws",                // no WebSocket yet
		"/..%2fapp.js",       // traversal, encoded
		"/%2e%2e/index.html", // traversal, encoded dots
		"/console.js/",       // a trailing slash is another path
	} {
		w := consoleGet(c, "GET", host, p)
		if w.Code != http.StatusNotFound && w.Code != http.StatusBadRequest {
			t.Errorf("GET %s: %d, want 404 or 400 (body %q)", p, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "main app") || strings.Contains(w.Body.String(), "deep") {
			t.Errorf("GET %s leaked a file: %q", p, w.Body.String())
		}
		assertConsoleHeaders(t, "GET "+p, w, wantConsoleCSP, false)
	}
	for _, m := range []string{"POST", "PUT", "DELETE", "OPTIONS"} {
		w := consoleGet(c, m, host, "/")
		if w.Code != http.StatusMethodNotAllowed {
			t.Errorf("%s /: %d, want 405", m, w.Code)
		}
		assertConsoleHeaders(t, m+" /", w, wantConsoleCSP, false)
	}
}

// A request for another Host is refused, so the console never answers under
// a name the browser would treat as another origin (localhost and 127.0.0.1
// are two origins with two IndexedDBs).
func TestAdminConsoleRefusesOtherHosts(t *testing.T) {
	c := testConsole(t, "http://127.0.0.1:18092")
	for _, host := range []string{"localhost:18092", "127.0.0.1:18091", "127.0.0.1", "evil.example:18092", ""} {
		w := consoleGet(c, "GET", host, "/")
		if w.Code != http.StatusMisdirectedRequest {
			t.Errorf("Host %q: %d, want 421", host, w.Code)
		}
		if strings.Contains(w.Body.String(), "console") {
			t.Errorf("Host %q: served the console: %q", host, w.Body.String())
		}
		assertConsoleHeaders(t, "Host "+host, w, wantConsoleCSP, false)
	}
	// The Host comparison ignores case, as host names do.
	c2 := testConsole(t, "https://admin.example.org")
	if w := consoleGet(c2, "GET", "ADMIN.example.org", "/"); w.Code != http.StatusOK {
		t.Errorf("Host in upper case: %d", w.Code)
	}
}

func TestAdminConsoleHTTPSHeaders(t *testing.T) {
	c := testConsole(t, "https://admin.example.org")
	w := consoleGet(c, "GET", "admin.example.org", "/")
	want := strings.Replace(wantConsoleCSP, "ws://127.0.0.1:18092", "wss://admin.example.org", 1)
	assertConsoleHeaders(t, "https", w, want, true)
	if got := w.Header().Get("Strict-Transport-Security"); got != "max-age=63072000" {
		t.Errorf("HSTS %q", got)
	}
}

// A console directory without the origin placeholder, or without an
// index.html, is a broken build: the listener does not start.
func TestAdminConsoleNeedsItsIndex(t *testing.T) {
	o, _ := gateway.ParseConsoleOrigin("http://127.0.0.1:18092")
	cd, pd := consoleDirs(t)
	if err := os.WriteFile(filepath.Join(cd, "index.html"), []byte("<html>no meta</html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := newAdminConsole(o, cd, pd); err == nil {
		t.Error("an index.html without __CONSOLE_ORIGIN__ was accepted")
	}
	if _, err := newAdminConsole(o, t.TempDir(), pd); err == nil {
		t.Error("a console directory without index.html was accepted")
	}
}

// The real files: the console's index.html carries its placeholder, the
// shared allowlist exists in public/, and the main listener never serves a
// console file (its SPA fallback answers with the main index instead).
func TestAdminConsoleRealFiles(t *testing.T) {
	const consoleDir, publicDir = "../../admin-console", "../../public"
	o, _ := gateway.ParseConsoleOrigin("http://127.0.0.1:18092")
	c, err := newAdminConsole(o, consoleDir, publicDir)
	if err != nil {
		t.Fatalf("the real console directory: %v", err)
	}
	for name := range consoleSharedModules {
		if w := consoleGet(c, "GET", "127.0.0.1:18092", "/"+name); w.Code != http.StatusOK {
			t.Errorf("shared module %s: %d", name, w.Code)
		}
	}
	if w := consoleGet(c, "GET", "127.0.0.1:18092", "/favicon.ico"); w.Code != http.StatusOK || w.Header().Get("Content-Type") != "image/x-icon" {
		t.Errorf("the real favicon.ico: %d %q", w.Code, w.Header().Get("Content-Type"))
	}
	entries, err := os.ReadDir(consoleDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, _ := setupTestServer(t)
	router := newHTTPRouter(srv, NewHub(), publicDir)
	for _, e := range entries {
		if e.IsDir() || e.Name() == "index.html" {
			continue
		}
		if _, err := os.Stat(filepath.Join(publicDir, e.Name())); err == nil {
			t.Errorf("%s exists in public/ too: the main listener would serve it", e.Name())
		}
		own, err := os.ReadFile(filepath.Join(consoleDir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/"+e.Name(), nil))
		if strings.Contains(w.Body.String(), string(own)) {
			t.Errorf("the main listener served the console's %s", e.Name())
		}
		if w := consoleGet(c, "GET", "127.0.0.1:18092", "/"+e.Name()); w.Code != http.StatusOK {
			t.Errorf("the console did not serve its own %s: %d", e.Name(), w.Code)
		}
	}
}

// The listener starts only when configured; a bad origin or a port the site
// already uses keeps it off with an error, and the files default to
// admin-console beside public/.
// consoleSrv is a server with only a gateway block, enough for the listener.
// consoleSrv is a server with the gateway block gc, as a test instance:
// the main app on main.localhost, the console under it.
func consoleSrv(gc *gateway.Config) *Server {
	cfg := &Config{Gateway: gc}
	withPublicBase(cfg, "http://main.localhost:3000")
	return &Server{cfg: cfg}
}

func TestNewConsoleServer(t *testing.T) {
	on := true
	cd, pd := consoleDirs(t)
	cfg := &gateway.Config{Enabled: &on, AdminConsole: &gateway.AdminConsoleConfig{
		Listen: "127.0.0.1:18092", Origin: "http://admin.main.localhost:18092"}}
	s, err := newConsoleServer(consoleSrv(cfg), cd, pd, 3000)
	if err != nil || s == nil {
		t.Fatalf("configured console: %v, %v", s, err)
	}
	if s.Addr != "127.0.0.1:18092" || s.ReadHeaderTimeout == 0 || s.MaxHeaderBytes == 0 {
		t.Errorf("server settings: %+v", s)
	}
	if h, ok := s.Handler.(*adminConsole); !ok || h.api == nil {
		t.Errorf("handler %T, with its API", s.Handler)
	}
	if s, err := newConsoleServer(nil, cd, pd, 3000); s != nil || err != nil {
		t.Errorf("no server: %v, %v", s, err)
	}
	if s, err := newConsoleServer(consoleSrv(nil), cd, pd, 3000); s != nil || err != nil {
		t.Errorf("no gateway block: %v, %v", s, err)
	}
	off := false
	if s, err := newConsoleServer(consoleSrv(&gateway.Config{Enabled: &off, AdminConsole: cfg.AdminConsole}), cd, pd, 3000); s != nil || err != nil {
		t.Errorf("gateway off: %v, %v", s, err)
	}
	bad := &gateway.Config{Enabled: &on, AdminConsole: &gateway.AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: "http://admin.example.org"}}
	if s, err := newConsoleServer(consoleSrv(bad), cd, pd, 3000); s != nil || err == nil {
		t.Errorf("plain http off loopback: %v, %v", s, err)
	}
	// Its own host name under the main app's, or no console.
	same := &gateway.Config{Enabled: &on, AdminConsole: &gateway.AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: "http://main.localhost:18092"}}
	if s, err := newConsoleServer(consoleSrv(same), cd, pd, 3000); s != nil || err == nil {
		t.Errorf("a console on the main app's host name: %v, %v", s, err)
	}
	noBase := consoleSrv(cfg)
	noBase.cfg.Branding = nil
	if s, err := newConsoleServer(noBase, cd, pd, 3000); s != nil || err == nil {
		t.Errorf("a console without branding.publicBaseUrl: %v, %v", s, err)
	}
	for _, listen := range []string{"127.0.0.1:3000", ":3000", "[::1]:3000", "0.0.0.0:3000", "127.0.0.1:0", "127.0.0.1:http", "127.0.0.1", "127.0.0.1:65536"} {
		c := &gateway.Config{Enabled: &on, AdminConsole: &gateway.AdminConsoleConfig{Listen: listen, Origin: "http://admin.main.localhost:18092"}}
		if s, err := newConsoleServer(consoleSrv(c), cd, pd, 3000); s != nil || err == nil {
			t.Errorf("listen %q beside a site on 3000 started", listen)
		}
	}
	if _, err := newConsoleServer(consoleSrv(cfg), t.TempDir(), pd, 3000); err == nil {
		t.Error("a console directory without index.html started")
	}
	if got := defaultConsoleDir("/app/public"); got != "/app/admin-console" {
		t.Errorf("defaultConsoleDir(/app/public) = %q", got)
	}
	// The repository's own layout: the default finds the real files.
	if s, err := newConsoleServer(consoleSrv(cfg), "", "../../public", 3000); err != nil || s == nil {
		t.Errorf("default console directory beside ../../public: %v", err)
	}
}

// The site's listener refuses the console's host name (contract §10), so a
// misrouted proxy cannot run the main app on the console's origin.
func TestSiteRefusesTheConsolesHostName(t *testing.T) {
	on := true
	cfg := &gateway.Config{Enabled: &on, AdminConsole: &gateway.AdminConsoleConfig{
		Listen: "127.0.0.1:18092", Origin: "http://admin.main.localhost:18092"}}
	site := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("site")) })
	h := refuseConsoleHost(consoleSrv(cfg), site)
	get := func(host, fwd string) int {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Host = host
		if fwd != "" {
			r.Header.Set("X-Forwarded-Host", fwd)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code == http.StatusOK && w.Body.String() != "site" {
			t.Errorf("Host %q: 200 without the site", host)
		}
		return w.Code
	}
	for _, host := range []string{"admin.main.localhost:18092", "admin.main.localhost", "admin.main.localhost:3000",
		"ADMIN.Main.localhost:18092", "admin.main.localhost.", "admin.main.localhost.:18092"} {
		if c := get(host, ""); c != http.StatusMisdirectedRequest {
			t.Errorf("Host %q: %d, want 421", host, c)
		}
	}
	for _, fwd := range []string{"admin.main.localhost:18092", "admin.main.localhost, main.localhost:3000"} {
		if c := get("main.localhost:3000", fwd); c != http.StatusMisdirectedRequest {
			t.Errorf("X-Forwarded-Host %q: %d, want 421", fwd, c)
		}
	}
	for _, host := range []string{"main.localhost:3000", "main.localhost", "127.0.0.1:3000", "other.main.localhost", "xadmin.main.localhost", ""} {
		if c := get(host, ""); c != http.StatusOK {
			t.Errorf("Host %q: %d, want the site", host, c)
		}
	}
	if c := get("main.localhost:3000", "main.localhost:3000"); c != http.StatusOK {
		t.Errorf("the site's own X-Forwarded-Host: %d, want the site", c)
	}
	// No console, or a broken setting (the console stays off): the site as it is.
	for name, srv := range map[string]*Server{
		"no gateway": consoleSrv(nil),
		"no console": consoleSrv(&gateway.Config{Enabled: &on}),
		"broken": consoleSrv(&gateway.Config{Enabled: &on, AdminConsole: &gateway.AdminConsoleConfig{
			Listen: "127.0.0.1:18092", Origin: "http://elsewhere.example:18092"}}),
	} {
		if got := refuseConsoleHost(srv, site); got == nil {
			t.Errorf("%s: nil handler", name)
		} else {
			r := httptest.NewRequest(http.MethodGet, "/", nil)
			r.Host = "admin.main.localhost:18092"
			w := httptest.NewRecorder()
			got.ServeHTTP(w, r)
			if w.Code != http.StatusOK {
				t.Errorf("%s: %d, want the site", name, w.Code)
			}
		}
	}
}
