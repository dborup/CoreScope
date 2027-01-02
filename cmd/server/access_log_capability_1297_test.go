package main

import (
	"net/http"
	"net/http/httptest"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// accessLogCapID stands in for a live capability id: it must never appear in
// the log.
const accessLogCapID = "c0ffee0123456789abcdef0123456789"

// #1297: a capability id in a request path never reaches the access log.
// Through the production chain (newHTTPRouter, wrapHTTPHandler and the
// logger startAccessLog opens), every capability route is logged with the
// id replaced by REDACTED, and an ordinary route exactly as sent.
func TestAccessLogRedactsCapabilityPaths(t *testing.T) {
	srv, _ := setupTestServer(t)
	router := productionStyleRouter(t, srv)
	dir := t.TempDir()
	cfg := &Config{AccessLog: &AccessLogConfig{Enabled: true, Path: filepath.Join(dir, "access.log")}}
	l, err := startAccessLog(cfg, filepath.Join(dir, "meshcore.db"), router)
	if err != nil || l == nil {
		t.Fatalf("startAccessLog = %v, %v", l, err)
	}
	defer l.Close()
	ts := httptest.NewServer(wrapHTTPHandler(srv.cfg, srv.store, router, l))

	id := accessLogCapID
	cases := []struct{ method, uri, referer, want, wantReferer string }{
		// Capability routes: the id is the whole of the access.
		{"GET", "/api/account/login/" + id, "", "/api/account/login/REDACTED", ""},
		{"HEAD", "/api/account/login/" + id, "", "/api/account/login/REDACTED", ""},
		{"GET", "/api/account/requests/" + id, "", "/api/account/requests/REDACTED", ""},
		{"GET", "/api/account/identities/requests/" + id, "", "/api/account/identities/requests/REDACTED", ""},
		{"GET", "/api/account/links/requests/" + id, "", "/api/account/links/requests/REDACTED", ""},
		{"GET", "/api/antenna-claims/requests/" + id, "", "/api/antenna-claims/requests/REDACTED", ""},
		{"POST", "/api/antenna-claims/requests/" + id + "/photo", "", "/api/antenna-claims/requests/REDACTED/photo", ""},
		{"GET", "/api/antenna-claims/photos/" + id, "", "/api/antenna-claims/photos/REDACTED", ""},
		{"GET", "/api/channel-proposals/requests/" + id, "", "/api/channel-proposals/requests/REDACTED", ""},
		{"GET", "/api/admin/antenna-claims/photos/" + id, "", "/api/admin/antenna-claims/photos/REDACTED", ""},
		{"POST", "/api/admin/antenna-claims/photos/" + id + "/approve", "", "/api/admin/antenna-claims/photos/REDACTED/approve", ""},
		{"POST", "/api/admin/antenna-claims/photos/" + id + "/reject", "", "/api/admin/antenna-claims/photos/REDACTED/reject", ""},
		// The admin decisions on a claim and a proposal: {id} is the same
		// request id (#1313 review F1, F2).
		{"POST", "/api/admin/antenna-claims/" + id + "/approve", "", "/api/admin/antenna-claims/REDACTED/approve", ""},
		{"POST", "/api/admin/antenna-claims/" + id + "/reject", "", "/api/admin/antenna-claims/REDACTED/reject", ""},
		{"POST", "/api/admin/antenna-claims/" + id + "/revoke", "", "/api/admin/antenna-claims/REDACTED/revoke", ""},
		{"POST", "/api/admin/channel-proposals/" + id + "/approve", "", "/api/admin/channel-proposals/REDACTED/approve", ""},
		{"POST", "/api/admin/channel-proposals/" + id + "/reject", "", "/api/admin/channel-proposals/REDACTED/reject", ""},
		{"POST", "/api/admin/channel-proposals/" + id + "/revoke", "", "/api/admin/channel-proposals/REDACTED/revoke", ""},
		// The path mux routes, not the raw one (#1313 review N1): a
		// percent-encoded literal segment is routed to the sign-in handler,
		// and an unclean path is redirected to it, id and all.
		{"GET", "/api/%61ccount/login/" + id, "", "/api/account/login/REDACTED", ""},
		{"GET", "/%61pi/account/requests/" + id, "", "/api/account/requests/REDACTED", ""},
		{"GET", "/api/account/./login/" + id, "", "/api/account/login/REDACTED", ""},
		{"GET", "/api//account/login/" + id, "", "/api/account/login/REDACTED", ""},
		{"GET", "/api/stats", "https://site.example/api/%61ccount/login/" + id, "/api/stats", "https://site.example/api/account/login/REDACTED"},
		// With a secret query key as well, and in the Referer alike.
		{"GET", "/api/account/login/" + id + "?token=" + id + "&x=1", "https://site.example/api/account/requests/" + id + "?a=b",
			"/api/account/login/REDACTED?token=REDACTED&x=1", "https://site.example/api/account/requests/REDACTED?a=b"},
		// Ordinary routes, logged as sent: also the static siblings that
		// mux matches before /api/account/login/{requestId}.
		{"GET", "/api/stats", "https://site.example/#/nodes", "/api/stats", "https://site.example/#/nodes"},
		{"GET", "/api/nodes/aabbccddeeff00112233445566778899/health", "", "/api/nodes/aabbccddeeff00112233445566778899/health", ""},
		{"GET", "/api/packets/12345", "", "/api/packets/12345", ""},
		{"POST", "/api/account/login", "", "/api/account/login", ""},
		{"POST", "/api/account/login/challenge", "", "/api/account/login/challenge", ""},
		{"POST", "/api/account/login/signed", "", "/api/account/login/signed", ""},
		{"GET", "/api/antenna-claims/config", "", "/api/antenna-claims/config", ""},
		{"GET", "/api/admin/antenna-claims/photos", "", "/api/admin/antenna-claims/photos", ""},
		{"GET", "/api/nodes/%61abbccddeeff00112233445566778899/health", "", "/api/nodes/%61abbccddeeff00112233445566778899/health", ""},
		{"GET", "/api/account/login/" + id + "/extra", "", "/api/account/login/" + id + "/extra", ""},
	}
	// mux redirects an unclean path: one request, one line.
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for _, c := range cases {
		req, _ := http.NewRequest(c.method, ts.URL+c.uri, nil)
		if c.referer != "" {
			req.Header.Set("Referer", c.referer)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", c.method, c.uri, err)
		}
		resp.Body.Close()
	}
	ts.Close() // every handler has returned, so every line is queued
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}

	raw, lines := readAccessLogLines(t, cfg.AccessLog.Path)
	if len(lines) != len(cases) {
		t.Fatalf("%d lines for %d requests:\n%s", len(lines), len(cases), raw)
	}
	for i, c := range cases {
		ln := lines[i]
		if ln.Method != c.method || ln.URI != c.want || ln.Referer != c.wantReferer {
			t.Errorf("%s %s (referer %q) logged as %s %s (referer %q), want uri %s referer %q",
				c.method, c.uri, c.referer, ln.Method, ln.URI, ln.Referer, c.want, c.wantReferer)
		}
	}
	// Every case but the last puts the id in a capability position only.
	if n := strings.Count(raw, id); n != 1 {
		t.Errorf("the capability id appears %d times in the log, want once (the non-route /extra path):\n%s", n, raw)
	}
}

// A capability route whose template ends in '/' (#1313 review R2-N1): mux
// routes /api/slash/<id>/ to it and redirects an unclean path to that one,
// slash and all, so both lines are redacted and keep the slash. No
// production route ends in '/' today; this pins the trailing-slash branch
// of routedPath and the literal empty segment of the template.
func TestAccessLogRedactsTrailingSlashCapabilityRoute(t *testing.T) {
	srv, _ := setupTestServer(t)
	reached := 0
	router := mux.NewRouter()
	router.Handle("/api/slash/{requestId}/", capability(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		reached++
	}))).Methods("GET")
	dir := t.TempDir()
	cfg := &Config{AccessLog: &AccessLogConfig{Enabled: true, Path: filepath.Join(dir, "access.log")}}
	l, err := startAccessLog(cfg, filepath.Join(dir, "meshcore.db"), router)
	if err != nil || l == nil {
		t.Fatalf("startAccessLog = %v, %v", l, err)
	}
	defer l.Close()
	ts := httptest.NewServer(wrapHTTPHandler(srv.cfg, srv.store, router, l))

	id := accessLogCapID
	cases := []struct {
		uri, want string
		status    int
	}{
		{"/api/slash/" + id + "/", "/api/slash/REDACTED/", http.StatusOK},
		{"/api/slash/" + id + "/?x=1", "/api/slash/REDACTED/?x=1", http.StatusOK},
		// Redirected to /api/slash/<id>/: the clean path keeps the slash.
		{"/api/slash/./" + id + "/", "/api/slash/REDACTED/", http.StatusMovedPermanently},
		{"/api/slash//" + id + "/", "/api/slash/REDACTED/", http.StatusMovedPermanently},
		{"/api/x/../slash/" + id + "/", "/api/slash/REDACTED/", http.StatusMovedPermanently},
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for _, c := range cases {
		resp, err := client.Get(ts.URL + c.uri)
		if err != nil {
			t.Fatalf("GET %s: %v", c.uri, err)
		}
		resp.Body.Close()
		if resp.StatusCode != c.status {
			t.Errorf("GET %s = %d, want %d", c.uri, resp.StatusCode, c.status)
		}
	}
	ts.Close()
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	if reached != 2 {
		t.Errorf("the capability handler ran %d times, want 2: mux does not route the slash path to it", reached)
	}

	raw, lines := readAccessLogLines(t, cfg.AccessLog.Path)
	if len(lines) != len(cases) {
		t.Fatalf("%d lines for %d requests:\n%s", len(lines), len(cases), raw)
	}
	for i, c := range cases {
		if lines[i].URI != c.want || lines[i].Status != c.status {
			t.Errorf("GET %s logged as %s (%d), want %s (%d)", c.uri, lines[i].URI, lines[i].Status, c.want, c.status)
		}
	}
	if strings.Contains(raw, id) {
		t.Errorf("the capability id reached the log:\n%s", raw)
	}
}

// The routes of the production router whose path has a parameter, each
// reviewed (#1297, #1313 review F3). The decision rests on what the id IS,
// not on what the parameter is called: {id} on the admin claim decisions
// is a claim's request id, {id} on /api/packets/{id} is a packet id.
// Keyed "METHOD template", the value says why.
//
// capabilityRoutes carry a capability: whoever holds the id can read or act
// on a request, a claim, a proposal or a photo. Each must be registered
// capability(...), so the access log redacts it.
var capabilityRoutes = map[string]string{
	"GET /api/account/login/{requestId}":                      "sign-in request id",
	"GET /api/account/requests/{requestId}":                   "account change request id",
	"GET /api/account/identities/requests/{requestId}":        "companion add request id",
	"GET /api/account/links/requests/{requestId}":             "link code request id",
	"GET /api/antenna-claims/requests/{requestId}":            "claim request id",
	"POST /api/antenna-claims/requests/{requestId}/photo":     "claim request id (photo upload)",
	"GET /api/antenna-claims/photos/{photoId}":                "station photo id (status)",
	"GET /api/channel-proposals/requests/{requestId}":         "proposal request id",
	"GET /api/admin/antenna-claims/photos/{photoId}":          "station photo id",
	"POST /api/admin/antenna-claims/photos/{photoId}/approve": "station photo id",
	"POST /api/admin/antenna-claims/photos/{photoId}/reject":  "station photo id",
	// #1304 M2: the owner's photo routes name a pending photo's id, which
	// is the status route's capability.
	"GET /api/account/nodes/{pubkey}/photos/{file}":                        "station photo id (owner image)",
	"POST /api/account/nodes/{pubkey}/photos/{photoId}/primary-on-approve": "station photo id",
	"DELETE /api/account/nodes/{pubkey}/photos/{photoId}":                  "station photo id",
	"POST /api/admin/antenna-claims/{id}/approve":                          "claim request id (visibleClaim: WHERE request_id = ?)",
	"POST /api/admin/antenna-claims/{id}/reject":                           "claim request id",
	"POST /api/admin/antenna-claims/{id}/revoke":                           "claim request id",
	"POST /api/admin/channel-proposals/{id}/approve":                       "proposal id = the submitter's requestId",
	"POST /api/admin/channel-proposals/{id}/reject":                        "proposal id = the submitter's requestId",
	"POST /api/admin/channel-proposals/{id}/revoke":                        "proposal id = the submitter's requestId",
}

// Why a parameter of publicParamRoutes is no capability.
const (
	paramMeshID   = "public mesh id (node pubkey, observer, packet or channel hash)"
	paramGeo      = "public map, imagery or area coordinates"
	paramSession  = "needs a session; the SQL is scoped to the account"
	paramAdminKey = "needs the API key; the server-made id is on no public route"
	paramPhotoPub = "approved photo, whose id /api/nodes/{pubkey}/station publishes"
	paramMonth    = "a public calendar month (YYYY-MM)"
)

// publicParamRoutes are every other route with a path parameter: its id is
// public, or useless without a session or the API key. They must not carry
// the mark, or the log would hide ids an operator needs.
var publicParamRoutes = map[string]string{
	"GET /api/map/dhm/ortho/{z}/{x}/{y}":                           paramGeo,
	"GET /api/skraafoto/preview/{collection}/{item}":               paramGeo,
	"GET /api/dagi/{layer}/{code}/card.png":                        paramGeo,
	"GET /api/analytics/growth/{month}/card.png":                   paramMonth, // #1038 M4
	"GET /api/ping-scores/{hash}/path":                             paramMeshID,
	"GET /api/packets/{id}":                                        paramMeshID,
	"GET /api/packets/{hash}/path":                                 paramMeshID,
	"GET /api/packets/{hash}/card.png":                             paramMeshID,
	"GET /api/traces/{hash}":                                       paramMeshID,
	"GET /api/channels/{hash}/messages":                            paramMeshID,
	"GET /api/nodes/{pubkey}":                                      paramMeshID,
	"GET /api/nodes/{pubkey}/health":                               paramMeshID,
	"GET /api/nodes/{pubkey}/paths":                                paramMeshID,
	"GET /api/nodes/{pubkey}/analytics":                            paramMeshID,
	"GET /api/nodes/{pubkey}/analytics/summary":                    paramMeshID,
	"GET /api/nodes/{pubkey}/hop_analytics":                        paramMeshID,
	"GET /api/nodes/{pubkey}/battery":                              paramMeshID,
	"GET /api/nodes/{pubkey}/clock-skew":                           paramMeshID,
	"GET /api/nodes/{pubkey}/requests":                             paramMeshID,
	"GET /api/nodes/{pubkey}/neighbors":                            paramMeshID,
	"GET /api/nodes/{pubkey}/card.png":                             paramMeshID,
	"GET /api/nodes/{pubkey}/reach":                                paramMeshID,
	"GET /api/nodes/{pubkey}/relays":                               paramMeshID,
	"GET /api/nodes/{pubkey}/rx-coverage":                          paramMeshID,
	"GET /api/nodes/{pubkey}/declared-regions":                     paramMeshID,
	"GET /api/nodes/{pubkey}/scope-check":                          paramMeshID,
	"GET /api/nodes/{pubkey}/owners":                               paramMeshID,
	"GET /api/nodes/{pubkey}/antenna":                              paramMeshID,
	"GET /api/nodes/{pubkey}/station":                              paramMeshID,
	"POST /api/nodes/{pubkey}/antenna-claims":                      paramMeshID,
	"GET /api/nodes/{pubkey}/photo/{file}":                         paramPhotoPub,
	"GET /api/observers/{id}":                                      paramMeshID,
	"GET /api/observers/{id}/daily":                                paramMeshID,
	"GET /api/observers/{id}/metrics":                              paramMeshID,
	"GET /api/observers/{id}/analytics":                            paramMeshID,
	"GET /api/observers/{id}/neighbors":                            paramMeshID,
	"GET /api/observers/{id}/neighbors/metrics":                    paramMeshID,
	"GET /api/observers/{id}/neighbors/{pubkey}/metrics":           paramMeshID,
	"GET /api/observers/{id}/relays":                               paramMeshID,
	"DELETE /api/account/identities/{identityId}":                  paramSession,
	"POST /api/account/identities/{identityId}/label":              paramSession,
	"DELETE /api/account/passkeys/credentials/{credentialId}":      paramSession,
	"DELETE /api/account/links/{pubkey}":                           paramSession,
	"POST /api/account/links/{pubkey}/visibility":                  paramSession,
	"POST /api/account/objections/{id}/withdraw":                   paramSession,
	"DELETE /api/account/successions/{id}":                         paramSession,
	"POST /api/account/nodes/{pubkey}/station":                     paramSession,
	"GET /api/account/nodes/{pubkey}/history":                      paramSession,
	"POST /api/account/nodes/{pubkey}/photo":                       paramSession,
	"GET /api/account/nodes/{pubkey}/photos":                       paramSession,
	"POST /api/account/nodes/{pubkey}/photos/order":                paramSession,
	"POST /api/admin/antenna-claims/nodes/{pubkey}/photos/approve": paramMeshID,
	"POST /api/admin/account-links/{linkId}/remove":                paramAdminKey,
	"POST /api/admin/link-objections/{id}/decide":                  paramAdminKey,
	"GET /api/admin/region-scopes/requests/{id}":                   paramAdminKey,
	// The gateway's routes. The telemetry ones take a repeater's or an
	// observer's key; ?request={id} on GET /api/gateway/telemetry/{pubkey}
	// is a query, answered only to the owner's session (401, 403), so it
	// carries nothing on its own either.
	"GET /api/account/nodes/{pubkey}/admin-keys":            paramSession,
	"GET /api/gateway/telemetry/{pubkey}":                   paramMeshID,
	"GET /api/gateway/routes/{pubkey}":                      paramMeshID,
	"GET /api/gateway/hops/{pubkey}":                        paramMeshID,
	"GET /api/gateway/telemetry/{pubkey}/series":            paramMeshID,
	"GET /api/gateway/telemetry/observer/{key}":             paramMeshID,
	"POST /api/admin/gateway/telemetry/{pubkey}/visibility": paramMeshID,
	// The operator asks a Scout to update: its observer key.
	"POST /api/admin/gateway/update/{observer}": paramMeshID,
	// A site admin's read of one Scout and its door: the observer key.
	// ?request={id} on the read is a query, answered only for the
	// session's own requests.
	"GET /api/gateway/update/{observer}":  paramMeshID,
	"POST /api/gateway/update/{observer}": paramMeshID,
}

// capabilityParamNames only back the lists up: a parameter by one of these
// names is a capability wherever it appears, so it cannot be listed public.
var capabilityParamNames = map[string]bool{"requestId": true, "photoId": true}

// routeKey is "METHOD template" ("*" for a route without methods).
func routeKey(route *mux.Route, tmpl string) string {
	methods, _ := route.GetMethods()
	if len(methods) == 0 {
		return "* " + tmpl
	}
	return strings.Join(methods, ",") + " " + tmpl
}

// paramRouteProblems checks every route of router whose path has a
// parameter against the two lists: a capability route must carry the
// mark, a public one must not, a route in neither list (a new one) is a
// decision nobody made yet, and a list entry no route has is stale.
func paramRouteProblems(router *mux.Router, capRoutes, publicRoutes map[string]string) []string {
	var problems []string
	seen := map[string]bool{}
	router.Walk(func(route *mux.Route, _ *mux.Router, _ []*mux.Route) error {
		tmpl, err := route.GetPathTemplate()
		if err != nil || !strings.Contains(tmpl, "{") {
			return nil
		}
		key := routeKey(route, tmpl)
		seen[key] = true
		_, marked := route.GetHandler().(capabilityHandler)
		_, isCap := capRoutes[key]
		_, isPublic := publicRoutes[key]
		switch {
		case isCap && isPublic:
			problems = append(problems, key+": in both capabilityRoutes and publicParamRoutes")
		case isCap && !marked:
			problems = append(problems, key+": a capability route registered without capability()")
		case isPublic && marked:
			problems = append(problems, key+": listed public but registered capability()")
		case !isCap && !isPublic:
			problems = append(problems, key+": a route with a path parameter nobody reviewed: is the id a capability "+
				"(a request id or a photo id, under any name)? Add it to capabilityRoutes and register it capability(...), "+
				"or to publicParamRoutes with the reason")
		}
		if isPublic {
			names, _ := route.GetVarNames()
			for _, n := range names {
				if capabilityParamNames[n] {
					problems = append(problems, key+": {"+n+"} is a capability, it cannot be listed public")
				}
			}
		}
		return nil
	})
	for _, list := range []map[string]string{capRoutes, publicRoutes} {
		for key := range list {
			if !seen[key] {
				problems = append(problems, key+": listed, but the router has no such route")
			}
		}
	}
	sort.Strings(problems)
	return problems
}

// The guard (#1297, #1313 review F3): every route of the production router
// with a path parameter is reviewed, the capability ones carry the mark,
// and every marked route is one the access log redacts. A new route with
// a path parameter fails here until someone decides what its id is.
func TestCapabilityRoutesAreMarked(t *testing.T) {
	srv, _ := setupTestServer(t)
	router := productionStyleRouter(t, srv)
	for _, p := range paramRouteProblems(router, capabilityRoutes, publicParamRoutes) {
		t.Error(p)
	}
	marked := 0
	router.Walk(func(route *mux.Route, _ *mux.Router, _ []*mux.Route) error {
		if _, ok := route.GetHandler().(capabilityHandler); ok {
			marked++
		}
		return nil
	})
	paths := capabilityPaths(router)
	if marked != len(capabilityRoutes) || len(paths) != marked {
		t.Errorf("%d marked routes, %d capability paths for the access log, %d listed", marked, len(paths), len(capabilityRoutes))
	}
	for _, c := range paths {
		vars := 0
		for _, seg := range c.segs {
			if seg == capabilityVar {
				vars++
			}
		}
		if vars == 0 {
			t.Errorf("marked route /%s has no variable segment to redact", strings.Join(c.segs, "/"))
		}
		// redactCapabilityPath skips every path outside /api/.
		if !strings.HasPrefix(c.prefix, "/api/") {
			t.Errorf("marked route /%s is not an /api/ route: redactCapabilityPath would never see it", strings.Join(c.segs, "/"))
		}
	}
}

// The guard itself is not vacuous: it reports a fake {id} route nobody
// listed, a listed capability route without the mark, a public route with
// it, a {requestId} listed public and a stale entry; it passes a router
// that matches its lists.
func TestParamRouteProblemsReports(t *testing.T) {
	h := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	capRoutes := map[string]string{
		"GET /api/y/requests/{requestId}": "ok",
		"POST /api/x/{id}/approve":        "unmarked",
		"GET /api/gone/{requestId}":       "stale",
	}
	publicRoutes := map[string]string{
		"GET /api/nodes/{pubkey}":         "ok",
		"GET /api/marked/{id}":            "marked",
		"GET /api/z/requests/{requestId}": "named like a capability",
	}
	r := mux.NewRouter()
	r.Handle("/api/static", h).Methods("GET")
	r.Handle("/api/y/requests/{requestId}", capability(h)).Methods("GET")
	r.Handle("/api/x/{id}/approve", h).Methods("POST")
	r.Handle("/api/nodes/{pubkey}", h).Methods("GET")
	r.Handle("/api/marked/{id}", capability(h)).Methods("GET")
	r.Handle("/api/z/requests/{requestId}", h).Methods("GET")
	r.Handle("/api/fake/{id}", h).Methods("POST")
	want := []string{
		"GET /api/gone/{requestId}: listed",
		"GET /api/marked/{id}: listed public but registered",
		"GET /api/z/requests/{requestId}: {requestId} is a capability",
		"POST /api/fake/{id}: a route with a path parameter nobody reviewed",
		"POST /api/x/{id}/approve: a capability route registered without",
	}
	got := paramRouteProblems(r, capRoutes, publicRoutes)
	if len(got) != len(want) {
		t.Fatalf("problems %q, want %d", got, len(want))
	}
	for i := range want {
		if !strings.HasPrefix(got[i], want[i]) {
			t.Errorf("problem %d = %q, want prefix %q", i, got[i], want[i])
		}
	}

	ok := mux.NewRouter()
	ok.Handle("/api/y/requests/{requestId}", capability(h)).Methods("GET")
	ok.Handle("/api/nodes/{pubkey}", h).Methods("GET")
	if p := paramRouteProblems(ok, map[string]string{"GET /api/y/requests/{requestId}": ""},
		map[string]string{"GET /api/nodes/{pubkey}": ""}); len(p) > 0 {
		t.Errorf("a router that matches its lists: %q", p)
	}
}

// redactCapabilityPath on its own: the path is matched segment by segment
// as mux would, in an origin-form URI and an absolute URL alike, and
// anything that is not a marked route's path is returned as is.
func TestRedactCapabilityPath(t *testing.T) {
	h := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	r := mux.NewRouter()
	r.Handle("/api/login/challenge", h).Methods("POST")
	r.Handle("/api/login/{requestId}", capability(h)).Methods("GET")
	r.Handle("/api/claims/{requestId}/photo/{n:[0-9]+}", capability(h)).Methods("POST")
	r.Handle("/api/login/later", h).Methods("POST") // after: mux never reaches it as itself
	r.Handle("/api/{token}/cap", capability(h)).Methods("GET")
	routes := capabilityPaths(r)
	if len(routes) != 3 {
		t.Fatalf("capabilityPaths = %+v", routes)
	}
	for in, want := range map[string]string{
		"/api/login/abc":                       "/api/login/REDACTED",
		"/api/login/abc?x=1#f":                 "/api/login/REDACTED?x=1#f",
		"/api/login/abc#f":                     "/api/login/REDACTED#f",
		"/api/claims/abc/photo/7":              "/api/claims/REDACTED/photo/REDACTED",
		"http://h.example/api/login/abc?q":     "http://h.example/api/login/REDACTED?q",
		"https://h.example:8443/api/login/abc": "https://h.example:8443/api/login/REDACTED",
		"/api/login/later":                     "/api/login/REDACTED",
		"/api/abc/cap":                         "/api/REDACTED/cap",
		"/api/login/cap":                       "/api/login/REDACTED", // the first marked route wins, as in mux
		// The path mux routes (#1313 review N1): decoded, and cleaned as
		// mux's cleanPath does before it redirects.
		"/api/%6Cogin/abc":                    "/api/login/REDACTED",
		"/%61pi/login/abc?x=%2F":              "/api/login/REDACTED?x=%2F",
		"https://h.example/api/%6cogin/abc?q": "https://h.example/api/login/REDACTED?q",
		"/api/login/%61bc":                    "/api/login/REDACTED",
		"/api/login//abc":                     "/api/login/REDACTED",
		"/api/login/./abc":                    "/api/login/REDACTED",
		"/api/x/../login/abc":                 "/api/login/REDACTED",
		"/api/x/..%2Flogin/abc":               "/api/login/REDACTED",
		"/api/login/abc/.":                    "/api/login/REDACTED", // mux redirects to /api/login/abc
		"/api/login/%zz":                      "/api/login/REDACTED", // does not decode: matched as sent
		"/api/claims/abc/photo/7/.":           "/api/claims/REDACTED/photo/REDACTED",
		// As is.
		"/api/login/challenge":                  "/api/login/challenge",
		"/api/login/challenge?x=1":              "/api/login/challenge?x=1",
		"/api/login/%63hallenge":                "/api/login/%63hallenge", // mux routes the static sibling
		"/api/login/a%2Fb":                      "/api/login/a%2Fb",       // two segments once decoded
		"/api/nodes/%61bc/health":               "/api/nodes/%61bc/health",
		"/api/login/":                           "/api/login/",
		"/api/login":                            "/api/login",
		"/api/login/abc/":                       "/api/login/abc/",
		"/api/claims/abc/photo":                 "/api/claims/abc/photo",
		"/x/api/login/abc":                      "/x/api/login/abc",
		"/?next=/api/login/abc":                 "/?next=/api/login/abc",
		"https://h.example?next=/api/login/abc": "https://h.example?next=/api/login/abc",
		"https://h.example":                     "https://h.example",
		"*":                                     "*",
		"":                                      "",
	} {
		if got := redactCapabilityPath(in, routes); got != want {
			t.Errorf("redactCapabilityPath(%q) = %q, want %q", in, got, want)
		}
	}
	// isCleanPath agrees with mux's cleanPath on whether a path changes.
	for _, p := range []string{"/", "//", "/a", "/a/", "/a//", "/a//b", "/.", "/..", "/a/.", "/a/..", "/a/./b",
		"/a/../b", "/a/.b", "/a/..b", "/a/b.", "/.a/", "/api/nodes/abc/health", "/api/login/abc/."} {
		muxClean := path.Clean(p)
		if strings.HasSuffix(p, "/") && muxClean != "/" {
			muxClean += "/"
		}
		if got, want := isCleanPath(p), muxClean == p; got != want {
			t.Errorf("isCleanPath(%q) = %v, want %v (cleanPath gives %q)", p, got, want, muxClean)
		}
	}
	if got := redactCapabilityPath("/api/login/abc", nil); got != "/api/login/abc" {
		t.Errorf("no routes: %q", got)
	}
	// No allocation unless it redacts.
	if n := testing.AllocsPerRun(100, func() { redactCapabilityPath("/api/nodes/abc/health?x=1", routes) }); n != 0 {
		t.Errorf("an ordinary path allocates %v times", n)
	}
	if n := testing.AllocsPerRun(100, func() { redactCapabilityPath("/api/nodes/abc/", routes) }); n != 0 {
		t.Errorf("an ordinary path with a trailing slash allocates %v times", n)
	}
	if n := testing.AllocsPerRun(100, func() { redactCapabilityPath("/api/login/abc", routes) }); n != 1 {
		t.Errorf("a capability path allocates %v times, want 1", n)
	}
}

// BenchmarkAccessLogLine (#1297, AGENTS.md rule 0) is what building one log
// line costs the writer goroutine ((*accessLogger).line: resolve and mask
// the address, clean the URI and the Referer): for an ordinary route, and
// for a capability route whose id is redacted. No request waits for it.
func BenchmarkAccessLogLine(b *testing.B) {
	srv := NewServer(nil, &Config{Port: 3000}, NewHub())
	router := newHTTPRouter(srv, NewHub(), filepath.Join(b.TempDir(), "no-public"))
	l := &accessLogger{set: accessLogSettings{v4Bits: 24, v6Bits: 48, capabilityPaths: capabilityPaths(router)}}
	if len(l.set.capabilityPaths) == 0 {
		b.Fatal("no capability routes in the production router")
	}
	entry := func(uri string) accessLogEntry {
		return accessLogEntry{start: time.Now(), dur: 1234 * time.Microsecond, remoteAddr: "203.0.113.77:41234",
			method: "GET", host: "site.example", uri: uri, ua: "Mozilla/5.0 (X11; Linux x86_64)",
			referer: "https://site.example/", proto: "HTTP/1.1", status: 200, bytes: 512}
	}
	for _, bc := range []struct{ name, uri string }{
		{"ordinary", "/api/nodes/aabbccddeeff00112233445566778899/health?days=7"},
		{"capability", "/api/account/login/" + accessLogCapID},
	} {
		b.Run(bc.name, func(b *testing.B) {
			e := entry(bc.uri)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				_ = l.line(&e)
			}
		})
	}
}

// BenchmarkRedactCapabilityPath is the redaction alone, against the
// production router's capability routes: the match every line pays, and
// the one string a capability line allocates.
func BenchmarkRedactCapabilityPath(b *testing.B) {
	srv := NewServer(nil, &Config{Port: 3000}, NewHub())
	routes := capabilityPaths(newHTTPRouter(srv, NewHub(), filepath.Join(b.TempDir(), "no-public")))
	for _, bc := range []struct{ name, uri string }{
		{"spa", "/"},
		{"ordinary", "/api/nodes/aabbccddeeff00112233445566778899/health?days=7"},
		{"capability", "/api/account/login/" + accessLogCapID},
	} {
		b.Run(bc.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				_ = redactCapabilityPath(bc.uri, routes)
			}
		})
	}
}
