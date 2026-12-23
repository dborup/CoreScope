package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// The admin console's sign-in (contract §10, D2c).
//
// The node page's form asks POST /api/account/console-handover for a
// hand-over, as a top-level navigation. The answer redirects the browser
// into the console with a token in the URL fragment, so no script on the
// main app's page sees it, and no cookie is shared (a nonce
// cookie would reach every host under the main app's name). A hand-over that
// cannot be made sends the browser back to the node page with why.
// The token is signed with its own key and bound to the session's account,
// companion, generation and proof time, and this server's boot id; it
// lives 60 s and works once. The console exchanges it
// on its own listener (POST /api/console/session) for a console session
// under its own cookie and key. Used tokens are marked in memory only, so
// the server stays read-only (#1283).

const (
	// consoleHandoverCap bounds the used-token marks. When the marks of
	// unexpired tokens fill it, hand-overs are refused rather than a mark
	// evicted, since an evicted mark would let its token work again.
	consoleHandoverCap = 256
	// consoleHandoversPerHour is each account's hand-over budget.
	consoleHandoversPerHour = 20
	// consoleMaxBody bounds an exchange: one token.
	consoleMaxBody = 1024
	// consoleFormMax bounds the node page's form: node=<64 hex>.
	consoleFormMax = 256
)

type consoleService struct {
	enabled  bool
	settings *gateway.ConsoleSettings
	// boot is this process's id: a token from before a restart fails on it.
	boot  string
	issue *ipRateLimiter // per account
	cap   int

	mu   sync.Mutex
	used map[string]int64 // hand-over id → its expiry, Unix ms
}

// consoleSvc returns the console service, building it on first use. It is
// on when the console is configured (gateway on, adminConsole.listen set)
// and sign-in is open.
func (s *Server) consoleSvc() *consoleService {
	s.consoleOnce.Do(func() {
		if s.console != nil {
			return
		}
		var gc *gateway.Config
		if s.cfg != nil {
			gc = s.cfg.Gateway
		}
		a := s.accountsSvc()
		settings, err := gc.Console(configPublicBase(s.cfg))
		c := &consoleService{settings: settings, cap: consoleHandoverCap, used: map[string]int64{}, boot: newConsoleID()}
		c.enabled = err == nil && settings != nil && a.enabled && c.boot != ""
		c.issue = newKeyedRateLimiter(consoleHandoversPerHour, time.Hour)
		c.issue.now = func() time.Time { return a.now() }
		s.console = c
	})
	return s.console
}

// newConsoleID is 16 random bytes as lowercase hex, or "" without
// randomness.
func newConsoleID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return ""
	}
	return hex.EncodeToString(b)
}

type claimMark int

const (
	markTaken claimMark = iota
	markUsed
	markFull
)

// sweep drops the marks of expired tokens. Under mu.
func (c *consoleService) sweep(nowMs int64) {
	for id, exp := range c.used {
		if nowMs >= exp {
			delete(c.used, id)
		}
	}
}

// full reports whether no new mark fits.
func (c *consoleService) full(nowMs int64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweep(nowMs)
	return len(c.used) >= c.cap
}

// mark marks a token used, in one step under the lock.
func (c *consoleService) mark(id string, expMs, nowMs int64) claimMark {
	c.mu.Lock()
	defer c.mu.Unlock()
	if exp, ok := c.used[id]; ok && nowMs < exp {
		return markUsed
	}
	c.sweep(nowMs)
	if len(c.used) >= c.cap {
		return markFull
	}
	c.used[id] = expMs
	return markTaken
}

// topNavigationFromHere reports whether r is a top-level navigation from a
// page of the main app itself, as the node page's form sends one: a POST
// with Sec-Fetch-Site same-origin, Sec-Fetch-Mode navigate, Sec-Fetch-Dest
// document, no Sec-Purpose, and an Origin of this host (sameOriginWrite).
// A script's fetch, a frame, a prefetch or prerender, another site, the
// console (same-site, not same-origin) and a client that sends no
// Sec-Fetch headers all fail. A browser follows a redirect to another
// origin without showing its address to any script on the page.
func topNavigationFromHere(r *http.Request, trusted []*net.IPNet) bool {
	return topNavigationHeaders(r) && sameOriginWrite(r, false, trusted)
}

// topNavigationHeaders is topNavigationFromHere without the origin check.
func topNavigationHeaders(r *http.Request) bool {
	h := r.Header
	return h.Get("Sec-Fetch-Site") == "same-origin" && h.Get("Sec-Fetch-Mode") == "navigate" &&
		h.Get("Sec-Fetch-Dest") == "document" && h.Get("Sec-Purpose") == ""
}

// A refused hand-over shows one of two fixed pages, so a person who
// pressed the button reads why instead of a JSON error (contract §10,
// decision A). Nothing from the request goes into them, and they carry no
// script.
const (
	handoverPageHead = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The admin console did not open</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem}code{overflow-wrap:anywhere}</style>
</head>
<body>
<h1>The admin console did not open</h1>
`
	handoverPageFoot = `<p><a href="/">Back to the site</a></p>
</body>
</html>
`
	// Every navigation header was right and only the origin was "null":
	// the main app's page was served with Referrer-Policy: no-referrer.
	handoverNoReferrerPage = handoverPageHead +
		`<p>Your browser sent the button's request with <code>Origin: null</code>. Browsers do that when a site's pages are served with <code>Referrer-Policy: no-referrer</code>. Without the origin this site cannot tell that the request came from its own page, so it did not hand your sign-in over. Your sign-in here is unchanged.</p>
<p>Please tell whoever runs this site: its pages must not be served with that policy, as a header or as <code>&lt;meta name="referrer"&gt;</code>. Once it is gone, the button opens the admin console.</p>
` + handoverPageFoot
	handoverRefusedPage = handoverPageHead +
		`<p>The admin console opens only from the <b>Open the admin console</b> button on a node's page, in the same tab. This request did not show that it came from there, so this site did not hand your sign-in over.</p>
<p>Go back to the node's page and press the button. If this page comes again, your browser may be too old: the button needs a browser that sends Sec-Fetch headers.</p>
` + handoverPageFoot
	// No script, no frames around it, no form, no base.
	handoverPageCSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)

// refuseHandover answers a request that is not the node page's navigation
// with 403 and one of the two pages, and no redirect.
func refuseHandover(w http.ResponseWriter, r *http.Request) {
	page := handoverRefusedPage
	if r.Header.Get("Origin") == "null" && topNavigationHeaders(r) {
		page = handoverNoReferrerPage
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", handoverPageCSP)
	w.WriteHeader(http.StatusForbidden)
	io.WriteString(w, page)
}

// handoverNode reads the form's one node, 64 hex digits, in lower case, or
// "" when the form is not that. ParseForm reads a body only of type
// application/x-www-form-urlencoded.
func handoverNode(w http.ResponseWriter, r *http.Request) string {
	r.Body = http.MaxBytesReader(w, r.Body, consoleFormMax)
	if err := r.ParseForm(); err != nil {
		return ""
	}
	v := r.PostForm["node"]
	if len(v) != 1 || !isHexPubkey(strings.ToLower(v[0])) {
		return ""
	}
	return strings.ToLower(v[0])
}

// seeOther redirects with 303, without a body.
func seeOther(w http.ResponseWriter, to string) {
	w.Header().Set("Location", to)
	w.WriteHeader(http.StatusSeeOther)
}

// ConsoleMeResponse names the signed-in account on the console by its
// companion's key prefix, never by its display name, which anyone can
// choose. Account is the console's opaque name for the account in its key
// store (account.ConsoleAccountHandle), never the account id.
type ConsoleMeResponse struct {
	Companion string `json:"companion"`
	Account   string `json:"account"`
	ExpiresAt int64  `json:"expiresAt"` // Unix ms; the session is not renewed
	// The console's times (gateway.adminIdleMinutes and
	// gateway.removeWaitSeconds, §11), within their bounds.
	AdminIdleMinutes  int `json:"adminIdleMinutes"`
	RemoveWaitSeconds int `json:"removeWaitSeconds"`
	// The account's send limit (gateway.accountPerHour), for how long a
	// check refused for too many commands waits.
	AccountPerHour int `json:"accountPerHour"`
	// MeshView's origin, for the console's links to a node's page there
	//; "" when branding.publicBaseUrl is more than an origin.
	MeshViewOrigin string `json:"meshViewOrigin"`
}

// POST /api/account/console-handover (main listener): the node page's form,
// as a top-level navigation. A 303 into the console with the
// token, or back to the node page with why: unavailable, signed_out,
// too_many, busy or failed. Anything that is not that navigation gets a
// 403 page (refuseHandover) and no redirect.
func (s *Server) handleConsoleHandover(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	noStore(w)
	if !topNavigationFromHere(r, a.trusted) {
		refuseHandover(w, r)
		return
	}
	node := handoverNode(w, r)
	if node == "" {
		writeError(w, http.StatusBadRequest, "expected the form's node, 64 hex digits")
		return
	}
	back := func(why string) { seeOther(w, "/#/nodes/"+node+"?section=node-remote&console-error="+why) }
	c := s.consoleSvc()
	if !c.enabled {
		back("unavailable")
		return
	}
	sess, err := s.session(w, r)
	switch {
	case errors.Is(err, errNoSession):
		if _, cerr := r.Cookie(account.CookieName); cerr == nil {
			clearSessionCookie(w, account.CookieName)
		}
		back("signed_out")
		return
	case errors.Is(err, errAccountsUpgrading):
		back("busy")
		return
	case err != nil:
		log.Printf("[accounts] session check failed: %v", err)
		back("failed")
		return
	}
	aid := sess.claims.AccountID
	// gateway.allowCompanions: to an account it closes the gateway to, the
	// console is not there either.
	if closed, err := s.gatewayClosedTo(r.Context(), s.gatewaySvc(), aid); err != nil {
		log.Printf("[gateway] allowCompanions check failed: %v", err)
		back("failed")
		return
	} else if closed {
		back("unavailable")
		return
	}
	nowMs := a.now().UnixMilli()
	if c.full(nowMs) {
		back("busy")
		return
	}
	if ok, _ := c.issue.allowKey(aid); !ok {
		back("too_many")
		return
	}
	key := a.sessionKey()
	id := newConsoleID()
	if key == nil || id == "" {
		back("unavailable")
		return
	}
	tok, err := account.SignHandover(key, account.HandoverClaims{V: account.TokenVersion, ID: id, AccountID: aid,
		IdentityID: sess.identityID, Gen: sess.claims.Gen, AuthAt: sess.claims.AuthAt, Boot: c.boot,
		IssuedAt: nowMs, ExpiresAt: nowMs + account.HandoverTTL.Milliseconds()})
	if err != nil {
		back("failed")
		return
	}
	seeOther(w, c.settings.Origin.Origin+"/#handover="+tok+"&node="+node)
}

// consoleAPI serves the console listener's API and WebSocket. The console's
// headers and Host check come first (adminConsole.ServeHTTP). Besides its
// sign-in, it serves the gateway's routes under the console's session: the
// only way CLI goes out (§9).
func (s *Server) consoleAPI() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := s.consoleSvc()
		if !c.enabled {
			writeError(w, http.StatusNotFound, "not found")
			return
		}
		noStore(w)
		switch {
		case r.URL.Path == "/api/console/session" && r.Method == http.MethodPost:
			s.handleConsoleExchange(w, r, c)
		case r.URL.Path == "/api/console/me" && r.Method == http.MethodGet:
			s.handleConsoleMe(w, r, c)
		case r.URL.Path == "/api/console/sign-out" && r.Method == http.MethodPost:
			s.handleConsoleSignOut(w, r, c)
		case r.URL.Path == "/ws" && r.Method == http.MethodGet:
			s.handleConsoleWS(w, r, c)
		case r.URL.Path == "/api/gateway/tx" && r.Method == http.MethodPost:
			s.handleConsoleGatewayTx(w, r, c)
		case r.URL.Path == "/api/gateway/observers" && r.Method == http.MethodGet:
			s.handleConsoleGatewayObservers(w, r)
		case strings.HasPrefix(r.URL.Path, consoleRoutesPrefix) && r.Method == http.MethodGet:
			s.handleConsoleGatewayRoutes(w, r)
		case strings.HasPrefix(r.URL.Path, consoleHopsPrefix) && r.Method == http.MethodGet:
			s.handleConsoleGatewayHops(w, r)
		case r.URL.Path == "/api/console/nodes" && r.Method == http.MethodGet:
			s.handleConsoleNodes(w, r)
		case s.handleConsoleNode(w, r, c), s.handleConsoleRequestStatus(w, r):
			// Admin keys and access lists, and a report's status.
		case strings.HasPrefix(r.URL.Path, "/api/"):
			// MeshView's public data, read-only.
			s.handleConsoleData(w, r)
		default:
			writeError(w, http.StatusNotFound, "not found")
		}
	})
}

// consoleWrite is the console's write check (contract §10): JSON when there
// is a body, Sec-Fetch-Site present and same-origin, and Origin exactly the
// console's. No X-Forwarded-Host is consulted. A request from the main app
// is same-site, never same-origin, and fails here.
func consoleWrite(r *http.Request, origin string, withBody bool) bool {
	if withBody && !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
		return false
	}
	return r.Header.Get("Sec-Fetch-Site") == "same-origin" && r.Header.Get("Origin") == origin
}

type consoleExchangeRequest struct {
	Token string `json:"token"`
}

// POST /api/console/session (console listener).
func (s *Server) handleConsoleExchange(w http.ResponseWriter, r *http.Request, c *consoleService) {
	a := s.accountsSvc()
	if !consoleWrite(r, c.settings.Origin.Origin, true) {
		writeError(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	var body consoleExchangeRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, consoleMaxBody), &body); err != nil {
		writeError(w, http.StatusBadRequest, "expected {token}")
		return
	}
	refuse := func() {
		writeError(w, http.StatusUnauthorized, "the sign-in link is used or expired; start again from the node page")
	}
	key := a.sessionKey()
	if key == nil {
		writeError(w, http.StatusServiceUnavailable, "the admin console sign-in is not available right now")
		return
	}
	nowMs := a.now().UnixMilli()
	hc, err := account.VerifyHandover(key, body.Token, nowMs)
	if err != nil || hc.Boot != c.boot {
		refuse()
		return
	}
	// The token is spent here, before the session row is read: one use is
	// one use, so a passing error below (accounts upgrading, a 503) ends it
	// too, and the user presses the node page's button again for a new one.
	switch c.mark(hc.ID, hc.ExpiresAt, nowMs) {
	case markUsed:
		refuse()
		return
	case markFull:
		setRetryAfter(w, account.HandoverTTL)
		writeError(w, http.StatusServiceUnavailable, "too many sign-ins to the admin console right now, please try again in a minute")
		return
	}
	sess, err := s.checkSessionRow(r.Context(), account.SessionClaims{AccountID: hc.AccountID, IdentityID: hc.IdentityID, Gen: hc.Gen})
	if errors.Is(err, errNoSession) {
		refuse()
		return
	}
	if err != nil {
		s.writeConsoleSessionError(w, err, false)
		return
	}
	if s.gatewayClosed(w, r, s.gatewaySvc(), hc.AccountID) {
		return
	}
	cc, err := account.NewConsoleClaims(hc.AccountID, sess.identityID, hc.Gen, hc.AuthAt, nowMs, c.settings.SessionHours, a.limits)
	if err != nil {
		refuse()
		return
	}
	tok, err := account.SignConsoleSession(key, cc)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not sign in")
		return
	}
	setSessionCookie(w, account.ConsoleCookieName, tok, cc.ExpiresAt, nowMs)
	writeJSON(w, consoleMe(hc.AccountID, sess.identityPubKey, cc.ExpiresAt, c.settings))
}

func consoleMe(aid, pk string, expMs int64, cs *gateway.ConsoleSettings) ConsoleMeResponse {
	if len(pk) > identityPrefixLen {
		pk = pk[:identityPrefixLen]
	}
	return ConsoleMeResponse{Companion: strings.ToLower(pk), Account: account.ConsoleAccountHandle(aid), ExpiresAt: expMs,
		AdminIdleMinutes: cs.AdminIdleMinutes, RemoveWaitSeconds: cs.RemoveWaitSeconds, AccountPerHour: cs.AccountPerHour,
		MeshViewOrigin: cs.MainOrigin}
}

// consoleSession checks the console's own cookie: its signature under the
// console's key, its lifetime (never renewed) and the account row.
func (s *Server) consoleSession(r *http.Request) (accountSession, error) {
	a := s.accountsSvc()
	ck, err := r.Cookie(account.ConsoleCookieName)
	if err != nil || ck.Value == "" || a.db == nil {
		return accountSession{}, errNoSession
	}
	key := a.sessionKey()
	if key == nil {
		return accountSession{}, errNoSession
	}
	claims, err := account.VerifyConsoleSession(key, ck.Value, a.now().UnixMilli(), a.limits.SessionMax.Milliseconds())
	if err != nil {
		return accountSession{}, errNoSession
	}
	return s.checkSessionRow(r.Context(), claims)
}

// requireConsoleSession answers 401, clearing a bad console cookie, unless
// the console is signed in. It never touches the main session's cookie. To
// an account gateway.allowCompanions leaves out it answers 404, as with the
// gateway off, so a console session made before the list is of no use.
func (s *Server) requireConsoleSession(w http.ResponseWriter, r *http.Request) (accountSession, bool) {
	sess, err := s.consoleSession(r)
	if err != nil {
		_, cerr := r.Cookie(account.ConsoleCookieName)
		s.writeConsoleSessionError(w, err, cerr == nil)
		return sess, false
	}
	if s.gatewayClosed(w, r, s.gatewaySvc(), sess.claims.AccountID) {
		return sess, false
	}
	return sess, true
}

func (s *Server) writeConsoleSessionError(w http.ResponseWriter, err error, clear bool) {
	switch {
	case errors.Is(err, errNoSession):
		if clear {
			clearSessionCookie(w, account.ConsoleCookieName)
		}
		writeError(w, http.StatusUnauthorized, "not signed in to the admin console")
	case errors.Is(err, errAccountsUpgrading):
		setRetryAfter(w, time.Minute)
		writeError(w, http.StatusServiceUnavailable, "accounts are being upgraded, please try again in a minute")
	default:
		log.Printf("[console] session check failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not check the session")
	}
}

// GET /api/console/me (console listener).
func (s *Server) handleConsoleMe(w http.ResponseWriter, r *http.Request, c *consoleService) {
	sess, ok := s.requireConsoleSession(w, r)
	if !ok {
		return
	}
	writeJSON(w, consoleMe(sess.claims.AccountID, sess.identityPubKey, sess.claims.ExpiresAt, c.settings))
}

// POST /api/console/sign-out (console listener): ends this browser's
// console session only. Signing out everywhere in the main app ends it too,
// through the session generation.
func (s *Server) handleConsoleSignOut(w http.ResponseWriter, r *http.Request, c *consoleService) {
	if !consoleWrite(r, c.settings.Origin.Origin, false) {
		writeError(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	clearSessionCookie(w, account.ConsoleCookieName)
	w.WriteHeader(http.StatusNoContent)
}

// GET /ws (console listener): the console's own WebSocket, the same feed as
// the main one, for a signed-in console page only. The main WebSocket
// refuses an Origin on another port, and this one refuses every Origin but
// the console's.
func (s *Server) handleConsoleWS(w http.ResponseWriter, r *http.Request, c *consoleService) {
	if r.Header.Get("Origin") != c.settings.Origin.Origin {
		writeError(w, http.StatusForbidden, "cross-origin WebSocket refused")
		return
	}
	if _, ok := s.requireConsoleSession(w, r); !ok {
		return
	}
	if s.hub == nil {
		writeError(w, http.StatusServiceUnavailable, "no live feed")
		return
	}
	s.hub.ServeWS(w, r)
}
