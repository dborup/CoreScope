package main

import (
	"mime"
	"net/http"
	"path"
	"strings"
)

// MeshView's data in the admin console (contract §10, D2c). The
// console's listener passes a GET under /api/ to the main router, so the
// console reads exactly what MeshView's pages read, from the same handlers
// and caches. The data is public; what this guards is the console's origin,
// where the admin keys are unlocked:
//   - only with the console's session, and never a denied route;
//   - the request carries none of the browser's credentials, so no
//     MeshView session, API key or account route is reached, and no proxy
//     header but X-Forwarded-For;
//   - only JSON and raster images come back, under the console's own
//     headers, so nothing the browser could run as a page is served there;
//   - a 401 from a MeshView handler (no MeshView session, which the door
//     never has) leaves as 403, so a 401 on the console's listener always
//     means the console's own session;
//   - answers are compressed as on the main listener, whose gzip wraps the
//     router from outside.

// consoleDataDenied are the routes the console never passes on, each with
// everything under it: accounts and their requests, the console's own,
// the operator's routes behind the API key, server internals, the API's
// own description, the gateway's send route, and a site admin's Scout
// update door and read (the main listener's only, §9).
var consoleDataDenied = []string{
	"/api/account",
	"/api/console",
	"/api/admin",
	"/api/debug",
	"/api/backup",
	"/api/dropped-packets",
	"/api/perf",
	"/api/docs",
	"/api/spec",
	"/api/gateway/tx",
	"/api/gateway/update",
}

// consoleDataRequestHeaders are the only request headers passed on.
// X-Forwarded-For is one so that the per-client budgets (the terrain and DHM
// routes, ip_rate_limit.go) count each console user apart; the main router
// trusts it only from a configured proxy (clientAddr).
var consoleDataRequestHeaders = []string{"Accept", "If-None-Match", "If-Modified-Since", "X-Forwarded-For"}

// consoleDataResponseHeaders are the only response headers taken back,
// besides X-CoreScope-*. The console's own (CSP, no-store, nosniff, …) are
// already set and are never replaced.
var consoleDataResponseHeaders = []string{"Content-Type", "Content-Length", "ETag", "Last-Modified", "Retry-After", "X-Cache-Age-Seconds"}

// consoleDataTypes are the bodies the console takes: JSON and raster
// images. HTML, SVG, XML, text and anything unnamed are refused.
var consoleDataTypes = map[string]bool{
	"application/json": true,
	"image/png":        true,
	"image/jpeg":       true,
	"image/gif":        true,
	"image/webp":       true,
}

// consoleDataDeniedPath: a denied route, or a path that is not as written
// (dot segments, doubled or encoded slashes), which is never passed on.
func consoleDataDeniedPath(r *http.Request) bool {
	p := r.URL.Path
	if r.URL.RawPath != "" || path.Clean(p) != p {
		return true
	}
	for _, d := range consoleDataDenied {
		if p == d || strings.HasPrefix(p, d+"/") {
			return true
		}
	}
	return false
}

// handleConsoleData serves a GET under /api/ that no console route took.
func (s *Server) handleConsoleData(w http.ResponseWriter, r *http.Request) {
	if consoleDataDeniedPath(r) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		writeError(w, http.StatusMethodNotAllowed, "the admin console reads MeshView's data only")
		return
	}
	if _, ok := s.requireConsoleSession(w, r); !ok {
		return
	}
	if s.router == nil {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	in := r.Clone(r.Context())
	in.Header = http.Header{}
	for _, k := range consoleDataRequestHeaders {
		if v := r.Header.Values(k); len(v) > 0 {
			in.Header[http.CanonicalHeaderKey(k)] = v
		}
	}
	serve := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		d := &consoleDataWriter{w: w, h: http.Header{}}
		s.router.ServeHTTP(d, in)
		if !d.wroteHeader {
			d.WriteHeader(http.StatusOK)
		}
	})
	// The browser's Accept-Encoding decides, as on the main listener; the
	// request passed on never carries it.
	if s.cfg != nil && s.cfg.GZipEnabled() {
		gzipMiddlewareWithConfig(s.cfg.Compression, serve).ServeHTTP(w, r)
		return
	}
	serve.ServeHTTP(w, r)
}

// consoleDataWriter takes the main router's answer. The handler's headers
// go to h; at the status line the body type is checked, and only then is
// anything written. A refused body is replaced by the console's own error:
// 502 for an answer that was not an error, the same status for one that was.
type consoleDataWriter struct {
	w           http.ResponseWriter
	h           http.Header
	wroteHeader bool
	refused     bool
}

func (d *consoleDataWriter) Header() http.Header { return d.h }

func (d *consoleDataWriter) WriteHeader(code int) {
	if d.wroteHeader {
		return
	}
	d.wroteHeader = true
	if code == http.StatusUnauthorized {
		code = http.StatusForbidden
	}
	// 204 and 304 have no body, so no type to check.
	if code != http.StatusNoContent && code != http.StatusNotModified && !consoleDataType(d.h.Get("Content-Type")) {
		d.refused = true
		status := http.StatusBadGateway
		if code >= 400 {
			status = code
		}
		writeError(d.w, status, "this answer is not shown in the admin console")
		return
	}
	dst := d.w.Header()
	for _, k := range consoleDataResponseHeaders {
		if v := d.h.Values(k); len(v) > 0 {
			dst[http.CanonicalHeaderKey(k)] = v
		}
	}
	for k, v := range d.h {
		if strings.HasPrefix(k, "X-Corescope-") {
			dst[k] = v
		}
	}
	d.w.WriteHeader(code)
}

func (d *consoleDataWriter) Write(b []byte) (int, error) {
	if !d.wroteHeader {
		d.WriteHeader(http.StatusOK)
	}
	if d.refused {
		return len(b), nil
	}
	return d.w.Write(b)
}

// consoleDataType reports whether a Content-Type is one the console takes.
// An unset type is refused: net/http would sniff it, the console does not.
func consoleDataType(ct string) bool {
	mt, _, err := mime.ParseMediaType(ct)
	return err == nil && consoleDataTypes[mt]
}
