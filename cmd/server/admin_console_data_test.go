package main

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry/account"
)

// MeshView's data in the admin console (contract §10, D2c): the
// console's listener passes MeshView's public read endpoints to the main
// router, only with the console's session, with no credentials, and only
// JSON and raster images back, under the console's own headers.

// dataReq is a GET on the console's listener with the console's session.
func (e *consoleEnv) dataReq(tok, path string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	return e.cReq("GET", path, "", append([]func(*http.Request){withNamedCookie(account.ConsoleCookieName, tok)}, mod...)...)
}

// withMainRouter swaps the main router the door passes requests to for r.
func (e *consoleEnv) withMainRouter(r *mux.Router) {
	e.srv.router = r
}

func consoleHeaders(t *testing.T, path string, w *httptest.ResponseRecorder) {
	t.Helper()
	h := w.Header()
	if got := h.Get("Content-Security-Policy"); !strings.HasPrefix(got, "default-src 'none'") {
		t.Errorf("%s: CSP %q", path, got)
	}
	for k, want := range map[string]string{
		"Cache-Control":                "no-store",
		"X-Content-Type-Options":       "nosniff",
		"X-Frame-Options":              "DENY",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Access-Control-Allow-Origin":  "",
	} {
		if got := h.Get(k); got != want {
			t.Errorf("%s: %s = %q, want %q", path, k, got, want)
		}
	}
}

func TestConsoleData_PassesMeshViewsReadsOn(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	pk := pk789("1")
	e.addNode(pk, "Hilltop <img src=x onerror=alert(1)>", "repeater", true)
	for _, p := range []string{"/api/nodes/" + pk, "/api/nodes/" + pk + "/neighbors", "/api/nodes?limit=5"} {
		main := e.req("GET", p, "")
		w := e.dataReq(tok, p)
		if main.Code != http.StatusOK {
			t.Fatalf("%s on the main listener: %d %s", p, main.Code, main.Body)
		}
		if w.Code != main.Code || w.Body.String() != main.Body.String() {
			t.Errorf("%s: console %d %s\nmain %d %s", p, w.Code, w.Body, main.Code, main.Body)
		}
		if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Errorf("%s: Content-Type %q", p, ct)
		}
		consoleHeaders(t, p, w)
	}
}

func TestConsoleData_NeedsTheConsolesSession(t *testing.T) {
	e := newConsoleEnv(t, nil)
	pk := pk789("1")
	e.addNode(pk, "Hilltop", "repeater", true)
	p := "/api/nodes/" + pk
	if w := e.cReq("GET", p, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("no session: %d %s", w.Code, w.Body)
	}
	// MeshView's own session is not the console's.
	if w := e.cReq("GET", p, "", withCookie(e.tok)); w.Code != http.StatusUnauthorized {
		t.Fatalf("the main session: %d %s", w.Code, w.Body)
	}
	w := e.cReq("GET", p, "", withNamedCookie(account.ConsoleCookieName, "forged"))
	if c := namedCookie(w, account.ConsoleCookieName); w.Code != http.StatusUnauthorized || c == nil || c.MaxAge >= 0 {
		t.Fatalf("a bad console cookie: %d, cookie %+v", w.Code, c)
	}
	consoleHeaders(t, p, w)
	// Under another Host: the console's usual refusal, before the session.
	tok := e.signedInConsole()
	if w := e.dataReq(tok, p, func(r *http.Request) { r.Host = "scope.example:3000" }); w.Code != http.StatusMisdirectedRequest {
		t.Fatalf("another Host: %d", w.Code)
	}
}

func TestConsoleData_NeverPassesTheDeniedRoutes(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	reached := 0
	r := mux.NewRouter()
	r.PathPrefix("/").HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached++
		writeJSON(w, struct{}{})
	})
	e.withMainRouter(r)
	for _, p := range []string{
		"/api/account", "/api/account/nodes/" + testNode + "/admin-keys", "/api/account/config",
		"/api/console/nope",
		"/api/admin/check", "/api/admin/gateway/telemetry", "/api/admin/account-links",
		"/api/debug/affinity", "/api/backup", "/api/dropped-packets",
		"/api/perf", "/api/perf/io", "/api/perf/reset",
		"/api/docs", "/api/spec",
		"/api/gateway/tx", "/api/gateway/update/" + strings.Repeat("B0", 32),
		// A path that is not as written, or an encoded slash: never passed on.
		"/api/nodes/../admin/check", "/api/nodes//x", "/api/nodes/./x", "/api/admin%2Fcheck", "/api/nodes%2Fx",
	} {
		w := e.dataReq(tok, p)
		if w.Code != http.StatusNotFound {
			t.Errorf("%s: %d %s", p, w.Code, w.Body)
		}
		consoleHeaders(t, p, w)
	}
	if reached != 0 {
		t.Fatalf("the main router was reached %d times", reached)
	}
	// Whole segments only: a route that only starts like a denied one is passed on.
	for _, p := range []string{"/api/performance", "/api/accounts-of-nodes", "/api/nodes"} {
		if w := e.dataReq(tok, p); w.Code != http.StatusOK {
			t.Errorf("%s: %d %s", p, w.Code, w.Body)
		}
	}
	if reached != 3 {
		t.Fatalf("passed on %d of 3", reached)
	}
}

func TestConsoleData_OnlyGET(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	reached := 0
	r := mux.NewRouter()
	r.PathPrefix("/").HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached++
		writeJSON(w, struct{}{})
	})
	e.withMainRouter(r)
	for _, m := range []string{"POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"} {
		w := e.cReq(m, "/api/config/geo-filter", "", withNamedCookie(account.ConsoleCookieName, tok))
		if w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != "GET" {
			t.Errorf("%s: %d, Allow %q", m, w.Code, w.Header().Get("Allow"))
		}
	}
	if reached != 0 {
		t.Fatalf("the main router was reached %d times", reached)
	}
}

func TestConsoleData_PassesNoCredentials(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	var seen http.Header
	var host string
	r := mux.NewRouter()
	r.HandleFunc("/api/zz/echo", func(w http.ResponseWriter, r *http.Request) {
		seen, host = r.Header.Clone(), r.Host
		writeJSON(w, struct{}{})
	})
	e.withMainRouter(r)
	w := e.dataReq(tok, "/api/zz/echo", withCookie(e.tok), func(r *http.Request) {
		for k, v := range map[string]string{
			"Authorization":     "Bearer secret",
			"X-API-Key":         "secret",
			"X-Forwarded-For":   "203.0.113.9",
			"X-Forwarded-Host":  "evil.example",
			"X-Forwarded-Proto": "http",
			"Forwarded":         "for=203.0.113.9",
			"X-Real-IP":         "203.0.113.9",
			"CF-Connecting-IP":  "203.0.113.9",
			"Accept":            "application/json",
			"If-None-Match":     `"v1"`,
			"If-Modified-Since": "Wed, 09 Dec 2026 10:00:00 GMT",
		} {
			r.Header.Set(k, v)
		}
	})
	if w.Code != http.StatusOK {
		t.Fatalf("echo: %d %s", w.Code, w.Body)
	}
	for k := range seen {
		switch k {
		case "Accept", "If-None-Match", "If-Modified-Since", "X-Forwarded-For":
		default:
			t.Errorf("header %s reached the main router: %q", k, seen.Values(k))
		}
	}
	if seen.Get("If-None-Match") != `"v1"` || seen.Get("Accept") != "application/json" || seen.Get("If-Modified-Since") == "" ||
		seen.Get("X-Forwarded-For") != "203.0.113.9" {
		t.Errorf("the request's own headers: %v", seen)
	}
	if host != consoleTestHost {
		t.Errorf("Host %q", host)
	}
}

func TestConsoleData_OnlyJSONAndRasterImages(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	const evil = "<script>alert(1)</script>"
	r := mux.NewRouter()
	typed := func(ct string, code int) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			if ct != "" {
				w.Header().Set("Content-Type", ct)
			}
			w.WriteHeader(code)
			w.Write([]byte(evil))
		}
	}
	r.HandleFunc("/api/zz/html", typed("text/html; charset=utf-8", 200))
	r.HandleFunc("/api/zz/svg", typed("image/svg+xml", 200))
	r.HandleFunc("/api/zz/xml", typed("application/xml", 200))
	r.HandleFunc("/api/zz/gml", typed("application/gml+xml", 200))
	r.HandleFunc("/api/zz/text", typed("text/plain; charset=utf-8", 200))
	r.HandleFunc("/api/zz/octet", typed("application/octet-stream", 200))
	r.HandleFunc("/api/zz/tiff", typed("image/tiff", 200))
	r.HandleFunc("/api/zz/sniffed", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("<html>" + evil)) })
	r.HandleFunc("/api/zz/html-error", typed("text/html", 500))
	r.HandleFunc("/api/zz/empty-html", func(w http.ResponseWriter, _ *http.Request) { w.Header().Set("Content-Type", "text/html") })
	r.HandleFunc("/api/zz/text-error", func(w http.ResponseWriter, _ *http.Request) { http.Error(w, evil, http.StatusBadRequest) })
	r.HandleFunc("/api/zz/redirect", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example/", http.StatusFound)
	})
	for p, want := range map[string]int{
		"/api/zz/html": 502, "/api/zz/svg": 502, "/api/zz/xml": 502, "/api/zz/gml": 502, "/api/zz/text": 502,
		"/api/zz/octet": 502, "/api/zz/tiff": 502, "/api/zz/sniffed": 502, "/api/zz/redirect": 502, "/api/zz/empty-html": 502,
		"/api/zz/html-error": 500, "/api/zz/text-error": 400,
	} {
		e.withMainRouter(r)
		w := e.dataReq(tok, p)
		if w.Code != want {
			t.Errorf("%s: %d, want %d", p, w.Code, want)
		}
		if strings.Contains(w.Body.String(), "script") || w.Header().Get("Location") != "" {
			t.Errorf("%s: the body or Location got through: %q %q", p, w.Body, w.Header().Get("Location"))
		}
		var body struct {
			Error string `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Error == "" {
			t.Errorf("%s: not the console's own error: %q", p, w.Body)
		}
		if ct := w.Header().Get("Content-Type"); ct != "application/json" {
			t.Errorf("%s: Content-Type %q", p, ct)
		}
		consoleHeaders(t, p, w)
	}
	r = mux.NewRouter()
	png := []byte("\x89PNG\r\n\x1a\nrest")
	for _, ct := range []string{"image/png", "image/jpeg", "image/gif", "image/webp", "application/json; charset=utf-8", "Application/JSON"} {
		ct := ct
		r.HandleFunc("/api/zz/ok/"+strings.NewReplacer("/", "-", ";", "", " ", "", "=", "").Replace(ct), func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", ct)
			w.Write(png)
		})
	}
	r.HandleFunc("/api/zz/not-modified", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("ETag", `"v1"`)
		w.WriteHeader(http.StatusNotModified)
	})
	e.withMainRouter(r)
	for _, ct := range []string{"image/png", "image/jpeg", "image/gif", "image/webp", "application/json; charset=utf-8", "Application/JSON"} {
		p := "/api/zz/ok/" + strings.NewReplacer("/", "-", ";", "", " ", "", "=", "").Replace(ct)
		w := e.dataReq(tok, p)
		if w.Code != 200 || w.Body.String() != string(png) || w.Header().Get("Content-Type") != ct {
			t.Errorf("%s: %d %q %q", ct, w.Code, w.Body, w.Header().Get("Content-Type"))
		}
		consoleHeaders(t, p, w)
	}
	w := e.dataReq(tok, "/api/zz/not-modified")
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 || w.Header().Get("ETag") != `"v1"` {
		t.Errorf("not modified: %d %q %q", w.Code, w.Body, w.Header().Get("ETag"))
	}
}

func TestConsoleData_TheConsolesHeadersWin(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	r := mux.NewRouter()
	r.HandleFunc("/api/zz/headers", func(w http.ResponseWriter, _ *http.Request) {
		h := w.Header()
		h.Set("Content-Type", "application/json")
		h.Set("Content-Security-Policy", "default-src *")
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("X-Frame-Options", "ALLOWALL")
		h.Set("X-Content-Type-Options", "")
		h.Set("Cache-Control", "public, max-age=600")
		h.Set("Cross-Origin-Resource-Policy", "cross-origin")
		h.Set("Location", "https://evil.example/")
		h.Set("Refresh", "0; url=https://evil.example/")
		h.Set("Link", "<https://evil.example/x.js>; rel=preload")
		h.Set("Content-Disposition", "attachment; filename=x.html")
		h.Add("Set-Cookie", "zz=1; Path=/")
		h.Set("ETag", `"v2"`)
		h.Set("Last-Modified", "Wed, 09 Dec 2026 10:00:00 GMT")
		h.Set("Retry-After", "30")
		h.Set("X-CoreScope-Cache", "hit")
		h.Set("X-Cache-Age-Seconds", "12")
		w.Write([]byte(`{}`))
	})
	e.withMainRouter(r)
	w := e.dataReq(tok, "/api/zz/headers")
	if w.Code != http.StatusOK || w.Body.String() != "{}" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	consoleHeaders(t, "/api/zz/headers", w)
	for _, k := range []string{"Location", "Refresh", "Link", "Content-Disposition"} {
		if v := w.Header().Get(k); v != "" {
			t.Errorf("%s got through: %q", k, v)
		}
	}
	if namedCookie(w, "zz") != nil {
		t.Errorf("a cookie of the main router got through")
	}
	for k, want := range map[string]string{
		"ETag": `"v2"`, "Last-Modified": "Wed, 09 Dec 2026 10:00:00 GMT", "Retry-After": "30",
		"X-CoreScope-Cache": "hit", "X-Cache-Age-Seconds": "12",
	} {
		if got := w.Header().Get(k); got != want {
			t.Errorf("%s = %q, want %q", k, got, want)
		}
	}
}

func TestConsoleData_NoMainRouter(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	e.withMainRouter(nil)
	if w := e.dataReq(tok, "/api/nodes"); w.Code != http.StatusNotFound {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

// A 401 from a MeshView handler means no MeshView session, which a request
// through the door never has: it leaves as 403, so a 401 on the console's
// listener always means the console's own session, which the view kit's
// reader takes as signed out.
func TestConsoleData_AMeshView401LeavesAs403(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	r := mux.NewRouter()
	r.HandleFunc("/api/zz/signed-out", func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusUnauthorized, "not signed in")
	})
	r.HandleFunc("/api/zz/signed-out-text", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "not signed in", http.StatusUnauthorized)
	})
	r.HandleFunc("/api/zz/forbidden", func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusForbidden, "not yours")
	})
	e.withMainRouter(r)
	for _, p := range []string{"/api/zz/signed-out", "/api/zz/signed-out-text", "/api/zz/forbidden"} {
		w := e.dataReq(tok, p)
		if w.Code != http.StatusForbidden {
			t.Errorf("%s: %d %s, want 403", p, w.Code, w.Body)
		}
		if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Errorf("%s: Content-Type %q", p, ct)
		}
		consoleHeaders(t, p, w)
	}
	// The console's own session still answers 401 when it is missing.
	if w := e.dataReq("", "/api/zz/signed-out"); w.Code != http.StatusUnauthorized {
		t.Errorf("no console session: %d, want 401", w.Code)
	}
}

// Answers through the door are compressed as the main listener compresses
// them (its gzip wraps the router from outside): only when gzip is on, the
// browser asks for it and the type is one gzip takes.
func TestConsoleData_CompressedLikeTheMainListener(t *testing.T) {
	e := newConsoleEnv(t, nil)
	tok := e.signedInConsole()
	big := `{"x":"` + strings.Repeat("a", 4000) + `"}`
	var seen []string
	r := mux.NewRouter()
	r.HandleFunc("/api/zz/big", func(w http.ResponseWriter, q *http.Request) {
		seen = append(seen, q.Header.Get("Accept-Encoding"))
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(big)))
		w.Write([]byte(big))
	})
	r.HandleFunc("/api/zz/png", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Write([]byte("PNG"))
	})
	e.withMainRouter(r)
	askGzip := func(q *http.Request) { q.Header.Set("Accept-Encoding", "gzip, deflate") }
	plain := func(what string, w *httptest.ResponseRecorder, body string) {
		t.Helper()
		if w.Code != http.StatusOK || w.Header().Get("Content-Encoding") != "" || w.Body.String() != body {
			t.Errorf("%s: %d %q, %d bytes", what, w.Code, w.Header().Get("Content-Encoding"), w.Body.Len())
		}
	}
	// Gzip off, as by default: as before.
	plain("gzip off", e.dataReq(tok, "/api/zz/big", askGzip), big)
	e.srv.cfg.Compression = &CompressionConfig{GZip: true}
	w := e.dataReq(tok, "/api/zz/big", askGzip)
	if w.Code != http.StatusOK || w.Header().Get("Content-Encoding") != "gzip" || w.Header().Get("Content-Length") != "" ||
		!strings.Contains(w.Header().Get("Vary"), "Accept-Encoding") {
		t.Fatalf("gzip on: %d %v", w.Code, w.Header())
	}
	zr, err := gzip.NewReader(w.Body)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(zr)
	if err != nil || string(got) != big {
		t.Fatalf("gunzipped: %v, %d bytes", err, len(got))
	}
	if w.Body.Len() >= len(big) {
		t.Errorf("not smaller: %d bytes for %d", w.Body.Len(), len(big))
	}
	consoleHeaders(t, "gzip on", w)
	plain("not asked for", e.dataReq(tok, "/api/zz/big"), big)
	plain("an image", e.dataReq(tok, "/api/zz/png", askGzip), "PNG")
	// The request passed on never carries the browser's Accept-Encoding.
	for i, v := range seen {
		if v != "" {
			t.Errorf("request %d reached the main router with Accept-Encoding %q", i, v)
		}
	}
}
