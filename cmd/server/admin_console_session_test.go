package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// The admin console's sign-in (contract §10, D2c): a hand-over
// by a top-level navigation from a signed-in main page, single
// use and valid 60 s; the console's own session under its own cookie and key; the
// strict write check on the console's listener; its WebSocket.

const (
	// The console has its own host name under the main app's.
	consoleTestOrigin = "https://admin.scope.example:8443"
	consoleTestHost   = "admin.scope.example:8443"
	// branding.publicBaseUrl: the main app, whose host name the console's
	// is under.
	consoleTestBase = "https://scope.example"
)

// withPublicBase sets branding.publicBaseUrl.
func withPublicBase(cfg *Config, base string) {
	if cfg.Branding == nil {
		cfg.Branding = map[string]interface{}{}
	}
	cfg.Branding["publicBaseUrl"] = base
}

type consoleEnv struct {
	*acc1018Env
	tok     string       // the main session of pk789("a")
	console http.Handler // the console's listener
}

// newConsoleEnv signs in pk789("a") on the main listener and builds the
// console's listener for consoleTestOrigin, on its own host name under the
// main app's (scope.example).
func newConsoleEnv(t *testing.T, mod func(*gateway.AdminConsoleConfig)) *consoleEnv {
	t.Helper()
	return newConsoleEnvGW(t, mod, nil)
}

// newConsoleEnvGW is newConsoleEnv with gmod run on the gateway block too.
func newConsoleEnvGW(t *testing.T, mod func(*gateway.AdminConsoleConfig), gmod func(*gateway.Config)) *consoleEnv {
	t.Helper()
	acc, tok := linksEnv(t, nil)
	ac := &gateway.AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: consoleTestOrigin, SessionHours: 8}
	if mod != nil {
		mod(ac)
	}
	acc.srv.cfg.Gateway = &gateway.Config{Enabled: gwOn(), Sources: []string{gwTestSource}, AdminConsole: ac}
	withPublicBase(acc.srv.cfg, consoleTestBase)
	if gmod != nil {
		gmod(acc.srv.cfg.Gateway)
	}
	settings, err := acc.srv.cfg.Gateway.Console(consoleTestBase)
	if err != nil || settings == nil {
		t.Fatalf("console settings: %v", err)
	}
	cd, pd := consoleDirs(t)
	c, err := newAdminConsole(settings.Origin, cd, pd)
	if err != nil {
		t.Fatal(err)
	}
	c.api = acc.srv.consoleAPI()
	return &consoleEnv{acc1018Env: acc, tok: tok, console: c}
}

func withNamedCookie(name, value string) func(*http.Request) {
	return func(r *http.Request) { r.AddCookie(&http.Cookie{Name: name, Value: value}) }
}

func namedCookie(w *httptest.ResponseRecorder, name string) *http.Cookie {
	for _, c := range w.Result().Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// testNode is the node the node page's form hands over to the console.
var testNode = strings.Repeat("ab", 32)

// withForm makes body the request's form.
func withForm(body string) func(*http.Request) {
	return func(r *http.Request) {
		r.Body = io.NopCloser(strings.NewReader(body))
		r.ContentLength = int64(len(body))
	}
}

// navRequest is the node page's form, signed in, as a browser sends it: a
// top-level POST navigation from the main app's own page. mod
// runs last.
func (e *consoleEnv) navRequest(node string, mod ...func(*http.Request)) *http.Request {
	form := url.Values{"node": {node}}.Encode()
	r := httptest.NewRequest("POST", "/api/account/console-handover", strings.NewReader(form))
	r.Host = "scope.example"
	r.Header.Set("Origin", "https://scope.example")
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	r.Header.Set("Sec-Fetch-Mode", "navigate")
	r.Header.Set("Sec-Fetch-Dest", "document")
	r.Header.Set("Sec-Fetch-User", "?1")
	withCookie(e.tok)(r)
	for _, m := range mod {
		m(r)
	}
	return r
}

// nav sends navRequest through the main listener's router.
func (e *consoleEnv) nav(node string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, e.navRequest(node, mod...))
	return w
}

// backTo is where a hand-over that could not be made sends the browser:
// the node page's Remote access section, with why.
func backTo(node, why string) string {
	return "/#/nodes/" + node + "?section=node-remote&console-error=" + why
}

// handover runs the node page's hand-over for testNode and returns the
// token from the console address it redirects to; "" if it did not.
func (e *consoleEnv) handover() (tok string, w *httptest.ResponseRecorder) {
	e.t.Helper()
	w = e.nav(testNode)
	loc := w.Header().Get("Location")
	prefix, suffix := consoleTestOrigin+"/#handover=", "&node="+testNode
	if w.Code != http.StatusSeeOther || !strings.HasPrefix(loc, prefix) || !strings.HasSuffix(loc, suffix) {
		return "", w
	}
	return strings.TrimSuffix(strings.TrimPrefix(loc, prefix), suffix), w
}

// cReq sends a request to the console's listener as the console page would.
func (e *consoleEnv) cReq(method, path, body string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, bytes.NewReader([]byte(body)))
	r.Host = consoleTestHost
	r.Header.Set("Origin", consoleTestOrigin)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	for _, m := range mod {
		m(r)
	}
	w := httptest.NewRecorder()
	e.console.ServeHTTP(w, r)
	return w
}

// exchange swaps a hand-over token for a console session.
func (e *consoleEnv) exchange(tok string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	b, _ := json.Marshal(map[string]string{"token": tok})
	return e.cReq("POST", "/api/console/session", string(b), mod...)
}

// signedInConsole runs a hand-over and returns the console session token.
func (e *consoleEnv) signedInConsole() string {
	e.t.Helper()
	tok, w := e.handover()
	if tok == "" {
		e.t.Fatalf("hand-over: %d %q %s", w.Code, w.Header().Get("Location"), w.Body)
	}
	w = e.exchange(tok)
	c := namedCookie(w, account.ConsoleCookieName)
	if w.Code != http.StatusOK || c == nil || c.Value == "" {
		e.t.Fatalf("exchange: %d %s", w.Code, w.Body)
	}
	return c.Value
}

func (e *consoleEnv) me(tok string) *httptest.ResponseRecorder {
	return e.cReq("GET", "/api/console/me", "", withNamedCookie(account.ConsoleCookieName, tok))
}

// The location header of a redirect, or "".
func location(w *httptest.ResponseRecorder) string { return w.Header().Get("Location") }

// With no console, a hand-over sends the node page back with why, and the
// console's API is not there.
func TestConsoleHandover_OffSendsTheNodePageBack(t *testing.T) {
	e := newConsoleEnv(t, nil)
	e.srv.cfg.Gateway.AdminConsole = nil
	if w := e.nav(testNode); w.Code != http.StatusSeeOther || location(w) != backTo(testNode, "unavailable") {
		t.Fatalf("no console configured: %d %q", w.Code, location(w))
	}
	e = newConsoleEnv(t, nil)
	off := false
	e.srv.cfg.Gateway.Enabled = &off
	if w := e.nav(testNode); w.Code != http.StatusSeeOther || location(w) != backTo(testNode, "unavailable") {
		t.Fatalf("gateway off: %d %q", w.Code, location(w))
	}
	e = newConsoleEnv(t, nil)
	e.srv.cfg.Gateway.AdminConsole = nil
	if w := e.cReq("POST", "/api/console/session", `{"token":"x"}`); w.Code != http.StatusNotFound {
		t.Fatalf("console API without a console: %d", w.Code)
	}
}

// The hand-over answers the node page's form with a redirect into the
// console, the token in the fragment, and sets no cookie. The
// browser follows it across origins, so no script on the main app's page
// reads the token, and no other host name gets anything to keep.
func TestConsoleHandover_RedirectsTheNavigationIntoTheConsole(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok, w := e.handover()
	if tok == "" {
		t.Fatalf("hand-over: %d %q %s", w.Code, location(w), w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	// The handler's own no-store, not only the API middleware's: the
	// redirect carries a token.
	direct := httptest.NewRecorder()
	e.srv.handleConsoleHandover(direct, e.navRequest(testNode))
	if direct.Code != http.StatusSeeOther || direct.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("without the middleware: %d, Cache-Control %q", direct.Code, direct.Header().Get("Cache-Control"))
	}
	if got := w.Header().Values("Set-Cookie"); len(got) != 0 {
		t.Fatalf("cookies %q", got)
	}
	if strings.Contains(w.Body.String(), tok) {
		t.Fatal("the body carries the token")
	}
	hc, err := account.VerifyHandover(accKey, tok, e.now.UnixMilli())
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	if hc.AccountID != accAID || hc.IdentityID != identityIDOf(accAID) || hc.Gen != 1 || hc.AuthAt != e.now.UnixMilli() ||
		hc.Boot != e.srv.consoleSvc().boot || hc.IssuedAt != e.now.UnixMilli() || hc.ExpiresAt != e.now.Add(time.Minute).UnixMilli() {
		t.Fatalf("claims %+v", hc)
	}
	if tok2, _ := e.handover(); tok2 == "" || tok2 == tok {
		t.Fatal("two hand-overs share a token")
	}
	// The node goes on in lower case, whatever case the form sent.
	if w := e.nav(strings.ToUpper(testNode)); w.Code != http.StatusSeeOther || !strings.HasSuffix(location(w), "&node="+testNode) {
		t.Fatalf("upper case: %d %q", w.Code, location(w))
	}
}

// Only a top-level navigation from the main app's own page gets the
// redirect. A script's fetch, a frame, a prefetch, another site or the
// console gets a plain refusal, without a token, and uses none of the
// account's budget.
func TestConsoleHandover_OnlyATopLevelNavigationFromTheMainApp(t *testing.T) {
	e := newConsoleEnv(t, nil)
	set := func(k, v string) func(*http.Request) {
		return func(r *http.Request) {
			if v == "" {
				r.Header.Del(k)
			} else {
				r.Header.Set(k, v)
			}
		}
	}
	for name, mod := range map[string]func(*http.Request){
		"no Sec-Fetch-Site":        set("Sec-Fetch-Site", ""),
		"same-site, the console":   set("Sec-Fetch-Site", "same-site"),
		"cross-site":               set("Sec-Fetch-Site", "cross-site"),
		"typed in the address bar": set("Sec-Fetch-Site", "none"),
		"a script's fetch":         set("Sec-Fetch-Mode", "cors"),
		"a no-cors fetch":          set("Sec-Fetch-Mode", "no-cors"),
		"a same-origin fetch":      set("Sec-Fetch-Mode", "same-origin"),
		"no Sec-Fetch-Mode":        set("Sec-Fetch-Mode", ""),
		"a frame":                  set("Sec-Fetch-Dest", "iframe"),
		"an empty destination":     set("Sec-Fetch-Dest", "empty"),
		"no Sec-Fetch-Dest":        set("Sec-Fetch-Dest", ""),
		"a prefetch":               set("Sec-Purpose", "prefetch"),
		"a prerender":              set("Sec-Purpose", "prefetch;prerender"),
		"another origin":           set("Origin", "https://evil.example"),
		"no origin":                set("Origin", ""),
		"origin null":              set("Origin", "null"),
		"the console's origin":     set("Origin", consoleTestOrigin),
	} {
		w := e.nav(testNode, mod)
		if w.Code != http.StatusForbidden || location(w) != "" || len(w.Header().Values("Set-Cookie")) != 0 {
			t.Errorf("%s: %d %q", name, w.Code, location(w))
		}
	}
	if w := e.nav(testNode, func(r *http.Request) { r.Method = "GET" }); w.Code == http.StatusSeeOther || location(w) != "" {
		t.Errorf("GET: %d %q", w.Code, location(w))
	}
	for i := 0; i < consoleHandoversPerHour; i++ {
		if tok, w := e.handover(); tok == "" {
			t.Fatalf("hand-over %d after the refusals: %d %q", i+1, w.Code, location(w))
		}
	}
}

// A refused hand-over is a short page a person can read, not a JSON error
// (contract §10, decision A): fixed text, no script, nothing from the
// request in it. When only the origin is missing as "null", with every
// navigation header right, the browser was under Referrer-Policy:
// no-referrer, and the page says the site's operator must drop that policy.
func TestConsoleHandover_RefusalIsAReadablePage(t *testing.T) {
	e := newConsoleEnv(t, nil)
	set := func(kv ...string) func(*http.Request) {
		return func(r *http.Request) {
			for i := 0; i < len(kv); i += 2 {
				r.Header.Set(kv[i], kv[i+1])
			}
		}
	}
	const title = "<h1>The admin console did not open</h1>"
	for name, c := range map[string]struct {
		mod       func(*http.Request)
		noReferer bool
	}{
		"origin null from the main app's own page": {set("Origin", "null"), true},
		"origin null from another site":            {set("Origin", "null", "Sec-Fetch-Site", "cross-site"), false},
		"origin null in a frame":                   {set("Origin", "null", "Sec-Fetch-Dest", "iframe"), false},
		"origin null, a prefetch":                  {set("Origin", "null", "Sec-Purpose", "prefetch"), false},
		"another origin, markup in it":             {set("Origin", `https://evil.example"><img src=x>`), false},
		"a script's fetch":                         {set("Sec-Fetch-Mode", "cors"), false},
	} {
		w := e.nav(testNode, c.mod)
		h := w.Header()
		if w.Code != http.StatusForbidden || location(w) != "" || len(h.Values("Set-Cookie")) != 0 {
			t.Errorf("%s: %d %q", name, w.Code, location(w))
			continue
		}
		for k, want := range map[string]string{
			"Content-Type":            "text/html; charset=utf-8",
			"Cache-Control":           "no-store",
			"X-Content-Type-Options":  "nosniff",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
		} {
			if got := h.Get(k); got != want {
				t.Errorf("%s: %s %q, want %q", name, k, got, want)
			}
		}
		body := w.Body.String()
		if !strings.HasPrefix(body, "<!DOCTYPE html>") || !strings.Contains(body, title) || !strings.Contains(body, `<a href="/">Back to the site</a>`) {
			t.Errorf("%s: not the refusal page:\n%s", name, body)
		}
		if strings.Contains(body, "<script") || strings.Contains(body, "evil") || strings.Contains(body, testNode) {
			t.Errorf("%s: the page carries a script or the request:\n%s", name, body)
		}
		if said := strings.Contains(body, "<code>Referrer-Policy: no-referrer</code>"); said != c.noReferer {
			t.Errorf("%s: names the no-referrer policy %v, want %v", name, said, c.noReferer)
		}
		if said := strings.Contains(body, "Sec-Fetch"); said == c.noReferer {
			t.Errorf("%s: the old-browser hint %v, want %v", name, said, !c.noReferer)
		}
	}
	for i := 0; i < consoleHandoversPerHour; i++ {
		if tok, w := e.handover(); tok == "" {
			t.Fatalf("hand-over %d after the refusals: %d %q", i+1, w.Code, location(w))
		}
	}
}

// The console's address is built from the node, so the form must carry
// exactly one, as 64 hex digits, in a small form body.
func TestConsoleHandover_NeedsANode(t *testing.T) {
	e := newConsoleEnv(t, nil)
	for name, node := range map[string]string{"none": "", "63 digits": testNode[:63], "65 digits": testNode + "a",
		"not hex": strings.Repeat("g", 64), "an address": testNode[:60] + "&x=#"} {
		if w := e.nav(node); w.Code != http.StatusBadRequest || location(w) != "" {
			t.Errorf("%s: %d %q", name, w.Code, location(w))
		}
	}
	for name, mod := range map[string]func(*http.Request){
		"two nodes":         withForm("node=" + testNode + "&node=" + testNode),
		"a large form":      withForm("node=" + testNode + "&x=" + strings.Repeat("a", 2048)),
		"in the query only": func(r *http.Request) { withForm("")(r); r.URL.RawQuery = "node=" + testNode },
		"as JSON": func(r *http.Request) {
			withForm(`{"node":"` + testNode + `"}`)(r)
			r.Header.Set("Content-Type", "application/json")
		},
	} {
		if w := e.nav(testNode, mod); w.Code != http.StatusBadRequest || location(w) != "" {
			t.Errorf("%s: %d %q", name, w.Code, location(w))
		}
	}
}

// Signed out, the hand-over sends the node page back with why, and clears
// a stale session cookie as the API does.
func TestConsoleHandover_SignedOutSendsTheNodePageBack(t *testing.T) {
	e := newConsoleEnv(t, nil)
	if w := e.nav(testNode, func(r *http.Request) { r.Header.Del("Cookie") }); w.Code != http.StatusSeeOther ||
		location(w) != backTo(testNode, "signed_out") || len(w.Header().Values("Set-Cookie")) != 0 {
		t.Fatalf("no cookie: %d %q", w.Code, location(w))
	}
	w := e.nav(testNode, func(r *http.Request) {
		r.Header.Del("Cookie")
		r.AddCookie(&http.Cookie{Name: account.CookieName, Value: "garbage.token"})
	})
	if c := namedCookie(w, account.CookieName); w.Code != http.StatusSeeOther || location(w) != backTo(testNode, "signed_out") ||
		c == nil || c.MaxAge >= 0 {
		t.Fatalf("a stale cookie: %d %q %+v", w.Code, location(w), c)
	}
}

func TestConsoleHandover_PerAccountLimit(t *testing.T) {
	e := newConsoleEnv(t, nil)
	for i := 0; i < consoleHandoversPerHour; i++ {
		if tok, w := e.handover(); tok == "" {
			t.Fatalf("hand-over %d: %d %q", i+1, w.Code, location(w))
		}
	}
	if w := e.nav(testNode); w.Code != http.StatusSeeOther || location(w) != backTo(testNode, "too_many") {
		t.Fatalf("over the limit: %d %q", w.Code, location(w))
	}
	e.now = e.now.Add(time.Hour)
	if tok, w := e.handover(); tok == "" {
		t.Fatalf("an hour later: %d %q", w.Code, location(w))
	}
}

// onAnotherName sends a main-listener request as if the main app were
// opened under another host name than branding.publicBaseUrl's.
func onAnotherName(r *http.Request) {
	r.Host = "scope-alias.example"
	r.Header.Set("Origin", "https://scope-alias.example")
}

// With no cookie to share, a hand-over works under any host name the main
// app answers to, not only branding.publicBaseUrl's.
func TestConsoleHandover_WorksUnderAnyHostNameOfTheMainApp(t *testing.T) {
	e := newConsoleEnv(t, nil)
	if w := e.nav(testNode, onAnotherName); w.Code != http.StatusSeeOther || !strings.HasPrefix(location(w), consoleTestOrigin+"/#handover=") {
		t.Fatalf("another host name: %d %q", w.Code, location(w))
	}
}

// misplaced builds the rig with a console that is not on its own host name
// under the main app's, or with no main app's address: the console stays
// off, as at start-up.
func misplaced(t *testing.T, origin, base string) *consoleEnv {
	t.Helper()
	e := newConsoleEnv(t, nil)
	e.srv.cfg.Gateway.AdminConsole.Origin = origin
	withPublicBase(e.srv.cfg, base)
	return e
}

func TestConsoleHandover_OffWhenTheConsoleIsNotUnderTheMainApp(t *testing.T) {
	for name, e := range map[string]*consoleEnv{
		"the main app's own host name": misplaced(t, "https://scope.example:8443", consoleTestBase),
		"a sibling host name":          misplaced(t, "https://console.example", consoleTestBase),
		"no publicBaseUrl":             misplaced(t, consoleTestOrigin, ""),
	} {
		if w := e.nav(testNode); w.Code != http.StatusSeeOther || location(w) != backTo(testNode, "unavailable") {
			t.Errorf("%s: hand-over %d %q", name, w.Code, location(w))
		}
		if w := e.cReq("POST", "/api/console/session", `{"token":"x"}`); w.Code != http.StatusNotFound {
			t.Errorf("%s: console API %d", name, w.Code)
		}
	}
}

// A console whose listener cannot start (its address taken, or a setting
// newConsoleServer refused) is off everywhere: the account config leaves it
// out, and the hand-over sends the node page back instead of to an origin
// no one listens on. One that binds stays on.
func TestConsoleStaysOffWhenItsListenerCannotStart(t *testing.T) {
	configSays := func(e *consoleEnv) bool {
		t.Helper()
		w := e.req("GET", "/api/account/config", "")
		var cfg AccountConfigResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &cfg) != nil {
			t.Fatalf("config: %d %s", w.Code, w.Body)
		}
		return cfg.AdminConsole
	}
	handover := func(e *consoleEnv) string {
		t.Helper()
		w := httptest.NewRecorder()
		e.router.ServeHTTP(w, e.navRequest(testNode))
		return w.Header().Get("Location")
	}

	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	e := newConsoleEnv(t, nil)
	if ln := listenConsole(e.srv, &http.Server{Addr: taken.Addr().String()}); ln != nil {
		ln.Close()
		t.Fatal("bound an address already taken")
	}
	if configSays(e) {
		t.Fatal("the account config still offers a console that does not run")
	}
	if loc := handover(e); !strings.Contains(loc, "console-error=unavailable") {
		t.Fatalf("hand-over to a console that does not run: %q", loc)
	}

	e = newConsoleEnv(t, nil)
	if listenConsole(e.srv, nil) != nil || configSays(e) {
		t.Fatal("a console newConsoleServer refused is still offered")
	}

	e = newConsoleEnv(t, nil)
	ln := listenConsole(e.srv, &http.Server{Addr: "127.0.0.1:0"})
	if ln == nil {
		t.Fatal("a free address did not bind")
	}
	defer ln.Close()
	if !configSays(e) || strings.Contains(handover(e), "console-error=") {
		t.Fatal("a console that runs is not offered")
	}
}

// The account config says whether the console is on, so the node page
// offers it only then, under any of the main app's host names.
func TestAccountConfig_SaysWhetherTheConsoleIsOn(t *testing.T) {
	read := func(e *consoleEnv, mod ...func(*http.Request)) (AccountConfigResponse, string) {
		t.Helper()
		w := e.req("GET", "/api/account/config", "", mod...)
		var cfg AccountConfigResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &cfg) != nil {
			t.Fatalf("config: %d %s", w.Code, w.Body)
		}
		return cfg, w.Body.String()
	}
	if cfg, _ := read(newConsoleEnv(t, nil)); !cfg.AdminConsole || !cfg.Enabled {
		t.Fatalf("a console: %+v", cfg)
	}
	if cfg, _ := read(newConsoleEnv(t, nil), onAnotherName); !cfg.AdminConsole {
		t.Fatalf("the main app under another host name: %+v", cfg)
	}
	e := newConsoleEnv(t, nil)
	e.srv.cfg.Gateway.AdminConsole = nil
	if _, body := read(e); strings.Contains(body, "adminConsole") {
		t.Fatalf("no console configured: %s", body)
	}
	e = newConsoleEnv(t, nil)
	off := false
	e.srv.cfg.Gateway.Enabled = &off
	if _, body := read(e); strings.Contains(body, "adminConsole") {
		t.Fatalf("gateway off: %s", body)
	}
	if _, body := read(misplaced(t, "https://console.example", consoleTestBase)); strings.Contains(body, "adminConsole") {
		t.Fatalf("a console that is not under the main app: %s", body)
	}
}

func TestConsoleExchange_SignsInTheConsole(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok, _ := e.handover()
	w := e.exchange(tok)
	if w.Code != http.StatusOK {
		t.Fatalf("exchange: %d %s", w.Code, w.Body)
	}
	c := namedCookie(w, account.ConsoleCookieName)
	if c == nil || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode || c.Path != "/" || c.Domain != "" || c.MaxAge != 8*3600 {
		t.Fatalf("console cookie %+v", c)
	}
	if got := w.Header().Values("Set-Cookie"); len(got) != 1 {
		t.Fatalf("the console set other cookies too: %q", got)
	}
	if got := w.Header().Get("Content-Security-Policy"); !strings.Contains(got, "trusted-types 'none'") || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("headers: CSP %q, Cache-Control %q", got, w.Header().Get("Cache-Control"))
	}
	var me ConsoleMeResponse
	json.Unmarshal(w.Body.Bytes(), &me)
	want := ConsoleMeResponse{Companion: pk789("a")[:identityPrefixLen], Account: account.ConsoleAccountHandle(accAID),
		ExpiresAt: e.now.Add(8 * time.Hour).UnixMilli(), AdminIdleMinutes: 10, RemoveWaitSeconds: 6, AccountPerHour: 60,
		MeshViewOrigin: consoleTestBase}
	if me != want || strings.Contains(w.Body.String(), pk789("a")) || strings.Contains(w.Body.String(), accAID) {
		t.Fatalf("body %s, want %+v", w.Body, want)
	}
	cc, err := account.VerifyConsoleSession(accKey, c.Value, e.now.UnixMilli(), e.svc.limits.SessionMax.Milliseconds())
	if err != nil || cc.AccountID != accAID || cc.IdentityID != identityIDOf(accAID) || cc.Gen != 1 || cc.AuthAt != e.now.UnixMilli() {
		t.Fatalf("console claims %+v %v", cc, err)
	}
	w = e.me(c.Value)
	var me2 ConsoleMeResponse
	json.Unmarshal(w.Body.Bytes(), &me2)
	if w.Code != http.StatusOK || me2 != want {
		t.Fatalf("me: %d %s", w.Code, w.Body)
	}
}

// The console takes its two times from the sign-in and from /me
// (gateway.adminIdleMinutes and gateway.removeWaitSeconds, §11),
// resolved within their bounds; a value outside them is the default.
func TestConsoleMe_CarriesTheConsoleTimes(t *testing.T) {
	for _, c := range []struct {
		idle, wait, per             int
		wantIdle, wantWait, wantPer int
	}{
		{3, 9, 0, 3, 9, 60},
		{60, 60, 120, 60, 60, 120},
		{61, 4, 601, 10, 6, 60},
	} {
		e := newConsoleEnvGW(t, nil, func(g *gateway.Config) {
			g.AdminIdleMinutes, g.RemoveWaitSeconds, g.AccountPerHour = c.idle, c.wait, c.per
		})
		tok, _ := e.handover()
		w := e.exchange(tok)
		var me ConsoleMeResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &me) != nil {
			t.Fatalf("exchange: %d %s", w.Code, w.Body)
		}
		if me.AdminIdleMinutes != c.wantIdle || me.RemoveWaitSeconds != c.wantWait || me.AccountPerHour != c.wantPer {
			t.Errorf("%d min, %d s, %d/h: sign-in gave %s", c.idle, c.wait, c.per, w.Body)
		}
		w = e.me(namedCookie(w, account.ConsoleCookieName).Value)
		var me2 ConsoleMeResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &me2) != nil || me2 != me {
			t.Errorf("%d min, %d s: me gave %d %s, sign-in %+v", c.idle, c.wait, w.Code, w.Body, me)
		}
		if me.MeshViewOrigin != consoleTestBase {
			t.Errorf("meshViewOrigin %q, want %q", me.MeshViewOrigin, consoleTestBase)
		}
		for _, k := range []string{`"adminIdleMinutes":`, `"removeWaitSeconds":`, `"accountPerHour":`, `"meshViewOrigin":`} {
			if !strings.Contains(w.Body.String(), k) {
				t.Errorf("me has no %s: %s", k, w.Body)
			}
		}
	}
}

// The strict check runs before the token is looked at, so a refused write
// does not use the token up.
func TestConsoleExchange_StrictWriteCheck(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok, _ := e.handover()
	for name, mod := range map[string]func(*http.Request){
		"the main origin":    func(r *http.Request) { r.Header.Set("Origin", "https://scope.example") },
		"no origin":          func(r *http.Request) { r.Header.Del("Origin") },
		"origin, other case": func(r *http.Request) { r.Header.Set("Origin", "https://SCOPE.example:8443") },
		"no fetch site":      func(r *http.Request) { r.Header.Del("Sec-Fetch-Site") },
		"same-site fetch":    func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") },
		"not JSON":           func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") },
		"forwarded host": func(r *http.Request) {
			r.Header.Set("Origin", "https://evil.example")
			r.Header.Set("X-Forwarded-Host", consoleTestHost)
		},
	} {
		w := e.exchange(tok, mod)
		if w.Code != http.StatusForbidden || namedCookie(w, account.ConsoleCookieName) != nil {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	for name, body := range map[string]string{"not an object": `"x"`, "extra field": `{"token":"` + tok + `","x":1}`, "two objects": `{"token":"a"}{}`} {
		w := e.cReq("POST", "/api/console/session", body)
		if w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	if w := e.exchange(tok); w.Code != http.StatusOK {
		t.Fatalf("the token after refused writes: %d %s", w.Code, w.Body)
	}
	if w := e.cReq("GET", "/api/console/session", ""); w.Code != http.StatusNotFound && w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET session: %d", w.Code)
	}
}

func TestConsoleExchange_RefusesBadHandovers(t *testing.T) {
	e := newConsoleEnv(t, nil)
	refused := func(name string, w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Code != http.StatusUnauthorized || len(w.Header().Values("Set-Cookie")) != 0 {
			t.Errorf("%s: %d %s %q", name, w.Code, w.Body, w.Header().Values("Set-Cookie"))
		}
	}
	tok, _ := e.handover()
	refused("an edited token", e.exchange(tok[:len(tok)-3]+"AAA"))
	refused("the main session as a token", e.exchange(e.tok))
	refused("a console session as a token", e.exchange(e.signedInConsole()))
	if w := e.exchange(tok); w.Code != http.StatusOK {
		t.Fatalf("first use: %d %s", w.Code, w.Body)
	}
	refused("second use", e.exchange(tok))

	tok, _ = e.handover()
	e.now = e.now.Add(time.Minute)
	refused("after 60 s", e.exchange(tok))

	tok, _ = e.handover()
	e.srv.consoleSvc().boot = strings.Repeat("0f", 16)
	refused("from before a restart", e.exchange(tok))

	tok, _ = e.handover()
	e.srv.db.conn.Exec(`UPDATE accounts SET session_gen = session_gen + 1 WHERE account_id = ?`, accAID)
	refused("after sign-out everywhere", e.exchange(tok))
}

func TestConsoleExchange_RefusesARemovedOrBlacklistedCompanion(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok, _ := e.handover()
	e.srv.cfg.SetNodeBlacklist([]string{pk789("a")})
	if w := e.exchange(tok); w.Code != http.StatusUnauthorized {
		t.Fatalf("blacklisted: %d", w.Code)
	}
	e = newConsoleEnv(t, nil)
	tok, _ = e.handover()
	e.srv.db.conn.Exec(`DELETE FROM account_identities WHERE account_id = ?`, accAID)
	if w := e.exchange(tok); w.Code != http.StatusUnauthorized {
		t.Fatalf("removed: %d", w.Code)
	}
}

// A console session never outlives the main session's hard cap.
func TestConsoleExchange_KeepsTheHardCap(t *testing.T) {
	e := newConsoleEnv(t, nil)
	end := e.now.Add(e.svc.limits.SessionMax - 2*time.Hour)
	// The main session slides along (each use re-issues it, its proof time
	// kept) until two hours before its hard cap.
	for e.now.Before(end) {
		e.now = e.now.Add(20 * 24 * time.Hour)
		if e.now.After(end) {
			e.now = end
		}
		w := e.req("GET", "/api/account", "", withCookie(e.tok))
		if w.Code != http.StatusOK {
			t.Fatalf("main session at %v: %d", e.now, w.Code)
		}
		if mc := namedCookie(w, account.CookieName); mc != nil {
			e.tok = mc.Value
		}
	}
	tok, w := e.handover()
	if tok == "" {
		t.Fatalf("hand-over: %d %q %s", w.Code, location(w), w.Body)
	}
	w = e.exchange(tok)
	c := namedCookie(w, account.ConsoleCookieName)
	if w.Code != http.StatusOK || c == nil || c.MaxAge != 2*3600 {
		t.Fatalf("2 h before the cap: %d %+v", w.Code, c)
	}
}

func TestConsoleHandover_FullUsedSetRefusesInsteadOfEvicting(t *testing.T) {
	e := newConsoleEnv(t, nil)
	e.srv.consoleSvc().cap = 2
	var hs []string
	for i := 0; i < 3; i++ {
		tok, _ := e.handover()
		hs = append(hs, tok)
	}
	for _, x := range hs[:2] {
		if w := e.exchange(x); w.Code != http.StatusOK {
			t.Fatalf("exchange: %d", w.Code)
		}
	}
	if w := e.exchange(hs[2]); w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" {
		t.Fatalf("exchange with the set full: %d", w.Code)
	}
	if w := e.nav(testNode); w.Code != http.StatusSeeOther || location(w) != backTo(testNode, "busy") {
		t.Fatalf("hand-over with the set full: %d %q", w.Code, location(w))
	}
	for _, x := range hs[:2] {
		if w := e.exchange(x); w.Code != http.StatusUnauthorized {
			t.Fatalf("a used token while full: %d", w.Code)
		}
	}
	e.now = e.now.Add(time.Minute)
	if tok, w := e.handover(); tok == "" {
		t.Fatalf("once the marks expired: %d %q", w.Code, location(w))
	}
}

// Each check expects exactly one kind of token.
func TestConsoleSession_TokensWorkOnlyWhereTheyBelong(t *testing.T) {
	e := newConsoleEnv(t, nil)
	console := e.signedInConsole()
	hand, _ := e.handover()
	if w := e.me(e.tok); w.Code != http.StatusUnauthorized {
		t.Fatalf("main session on the console: %d", w.Code)
	}
	if w := e.me(hand); w.Code != http.StatusUnauthorized {
		t.Fatalf("hand-over token on the console: %d", w.Code)
	}
	for name, tok := range map[string]string{"console": console, "hand-over": hand} {
		if w := e.req("GET", "/api/account", "", withCookie(tok)); w.Code != http.StatusUnauthorized {
			t.Fatalf("%s token on the main app: %d", name, w.Code)
		}
	}
	w := e.me("garbage.token")
	if c := namedCookie(w, account.ConsoleCookieName); w.Code != http.StatusUnauthorized || c == nil || c.MaxAge >= 0 {
		t.Fatalf("a bad console cookie is cleared: %d %+v", w.Code, c)
	}
	if namedCookie(w, account.CookieName) != nil {
		t.Fatal("the console cleared the main cookie")
	}
	if w := e.cReq("GET", "/api/console/me", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("no cookie: %d", w.Code)
	}
}

func TestConsoleSession_LifetimeAndRevocation(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	start := e.now
	e.now = start.Add(7 * time.Hour)
	w := e.me(tok)
	if w.Code != http.StatusOK || namedCookie(w, account.ConsoleCookieName) != nil {
		t.Fatalf("7 h: %d, never renewed", w.Code)
	}
	// Signing out of the main app does not end it.
	if w := e.req("DELETE", "/api/account/session", "", withCookie(e.tok)); w.Code >= 300 {
		t.Fatalf("main sign-out: %d", w.Code)
	}
	if w := e.me(tok); w.Code != http.StatusOK {
		t.Fatalf("after the main sign-out: %d", w.Code)
	}
	e.now = start.Add(8 * time.Hour)
	if w := e.me(tok); w.Code != http.StatusUnauthorized {
		t.Fatalf("8 h: %d", w.Code)
	}

	e = newConsoleEnv(t, nil)
	tok = e.signedInConsole()
	e.srv.db.conn.Exec(`UPDATE accounts SET session_gen = session_gen + 1 WHERE account_id = ?`, accAID)
	if w := e.me(tok); w.Code != http.StatusUnauthorized {
		t.Fatalf("after sign-out everywhere: %d", w.Code)
	}

	e = newConsoleEnv(t, nil)
	tok = e.signedInConsole()
	e.srv.cfg.SetNodeBlacklist([]string{pk789("a")})
	if w := e.me(tok); w.Code != http.StatusUnauthorized {
		t.Fatalf("blacklisted companion: %d", w.Code)
	}
}

func TestConsoleSignOut(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	w := e.cReq("POST", "/api/console/sign-out", "", withNamedCookie(account.ConsoleCookieName, tok), func(r *http.Request) { r.Header.Set("Origin", "https://scope.example") })
	if w.Code != http.StatusForbidden || namedCookie(w, account.ConsoleCookieName) != nil {
		t.Fatalf("cross-origin sign-out: %d", w.Code)
	}
	w = e.cReq("POST", "/api/console/sign-out", "", withNamedCookie(account.ConsoleCookieName, tok))
	c := namedCookie(w, account.ConsoleCookieName)
	if w.Code != http.StatusNoContent || c == nil || c.MaxAge >= 0 || namedCookie(w, account.CookieName) != nil {
		t.Fatalf("sign-out: %d %+v", w.Code, c)
	}
}

func TestConsoleAPI_OnlyOnTheConsolesListener(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok, _ := e.handover()
	if w := e.req("POST", "/api/console/session", `{"token":"`+tok+`"}`); w.Code != http.StatusNotFound {
		t.Fatalf("console API on the main listener: %d", w.Code)
	}
	for _, p := range []string{"/api/console/nope", "/api/account", "/api/gateway/observers"} {
		if w := e.cReq("GET", p, "", withCookie(e.tok)); w.Code != http.StatusNotFound {
			t.Errorf("%s on the console: %d", p, w.Code)
		}
	}
	// MeshView's data is there only with the console's own session.
	if w := e.cReq("GET", "/api/nodes", "", withCookie(e.tok)); w.Code != http.StatusUnauthorized {
		t.Errorf("/api/nodes on the console with the main session: %d", w.Code)
	}
	w := e.cReq("GET", "/api/console/me", "", func(r *http.Request) { r.Host = "scope.example:3000" })
	if w.Code != http.StatusMisdirectedRequest {
		t.Fatalf("API under another Host: %d", w.Code)
	}
	if got := w.Header().Get("Content-Security-Policy"); !strings.Contains(got, "default-src 'none'") {
		t.Fatalf("headers on a refused API call: %q", got)
	}
}

func TestConsoleWebSocket(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	ts := httptest.NewServer(e.console)
	defer ts.Close()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
	dial := func(origin, cookie string) (*websocket.Conn, int) {
		h := http.Header{"Host": {consoleTestHost}}
		if origin != "" {
			h.Set("Origin", origin)
		}
		if cookie != "" {
			h.Set("Cookie", account.ConsoleCookieName+"="+cookie)
		}
		c, resp, err := websocket.DefaultDialer.Dial(url, h)
		code := 0
		if resp != nil {
			code = resp.StatusCode
		}
		if err == nil {
			return c, code
		}
		return nil, code
	}
	if c, code := dial(consoleTestOrigin, ""); c != nil || code != http.StatusUnauthorized {
		t.Fatalf("no session: %d", code)
	}
	if c, code := dial("https://scope.example", tok); c != nil || code != http.StatusForbidden {
		t.Fatalf("main origin: %d", code)
	}
	if c, code := dial("", tok); c != nil || code != http.StatusForbidden {
		t.Fatalf("no origin: %d", code)
	}
	if c, code := dial(consoleTestOrigin, e.tok); c != nil || code != http.StatusUnauthorized {
		t.Fatalf("main session: %d", code)
	}
	c, code := dial(consoleTestOrigin, tok)
	if c == nil || code != http.StatusSwitchingProtocols {
		t.Fatalf("console session: %d", code)
	}
	defer c.Close()
	// The hub registers the client after the 101 has gone back, so Dial can
	// return before it: a broadcast before that reaches no one.
	deadline := time.Now().Add(5 * time.Second)
	for e.srv.hub.ClientCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if n := e.srv.hub.ClientCount(); n != 1 {
		t.Fatalf("%d clients on the hub", n)
	}
	e.srv.hub.Broadcast(map[string]string{"type": "downlink_result", "id": "x"})
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, msg, err := c.ReadMessage()
	if err != nil || !strings.Contains(string(msg), "downlink_result") {
		t.Fatalf("broadcast: %v %s", err, msg)
	}
}
