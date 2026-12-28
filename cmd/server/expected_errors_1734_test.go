package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// #1734 — ordinary pages make no request that must fail. Accounts: a
// signed-out visitor makes no account request that must fail:
// GET /api/account/config says whether the request carried a session
// cookie (sessionCookie; the page cannot see the HttpOnly cookie), and the
// page's own GET /api/account sends X-Account-Optional: 1, which answers a
// missing or refused session 200 {"signedIn":false} instead of 401. Every
// other caller keeps the 401.

func withOptional(r *http.Request) { r.Header.Set(accountOptionalHeader, "1") }

// configSessionCookie reads sessionCookie from GET /api/account/config and
// whether the field is there at all (an older client must be able to tell
// "no cookie" from "this server does not say").
func configSessionCookie(t *testing.T, e *acc1018Env, mod ...func(*http.Request)) (bool, bool) {
	t.Helper()
	w := e.req("GET", "/api/account/config", "", mod...)
	if w.Code != http.StatusOK {
		t.Fatalf("config: %d %s", w.Code, w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("config Cache-Control %q, want no-store", cc)
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	raw, present := body["sessionCookie"]
	if !present {
		return false, false
	}
	var on bool
	if err := json.Unmarshal(raw, &on); err != nil {
		t.Fatalf("sessionCookie %s: %v", raw, err)
	}
	return on, true
}

func TestAccountConfigSessionCookie1734(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	if on, present := configSessionCookie(t, e); on || !present {
		t.Fatalf("no cookie: sessionCookie %v (present %v), want false and present", on, present)
	}
	// Presence only: the config never checks the token, so a forged or
	// stale one says true and costs no session read; GET /api/account
	// then answers it (and clears it).
	if on, _ := configSessionCookie(t, e, withCookie("abc.def")); !on {
		t.Fatal("a cookie: sessionCookie false, want true")
	}
	if on, _ := configSessionCookie(t, e, withCookie("")); on {
		t.Fatal("an empty cookie is no session: sessionCookie true")
	}
	// Accounts off: the page never reads the account, and the config says
	// nothing about the cookie.
	off := newAcc1018Env(t, accountAdminKey, nil)
	if on, present := configSessionCookie(t, off, withCookie("abc.def")); on || !present {
		t.Fatalf("accounts off: sessionCookie %v (present %v), want false", on, present)
	}
}

// signedOutAnswer asserts the optional read's "not signed in": 200, no-store,
// exactly {"signedIn":false}, and whether the cookie is cleared.
func signedOutAnswer(t *testing.T, name string, w *httptest.ResponseRecorder, cleared bool) {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("%s: %d %s, want 200", name, w.Code, w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("%s: Cache-Control %q, want no-store", name, cc)
	}
	if got := w.Body.String(); got != "{\"signedIn\":false}\n" && got != "{\"signedIn\":false}" {
		t.Fatalf("%s: body %q, want {\"signedIn\":false}", name, got)
	}
	c := sessionCookie(w)
	if cleared && (c == nil || c.MaxAge >= 0) {
		t.Fatalf("%s: the stale cookie is not cleared", name)
	}
	if !cleared && c != nil {
		t.Fatalf("%s: sets a cookie %+v", name, c)
	}
}

func TestAccountOptionalRead1734(t *testing.T) {
	pk := pk789("a")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))

	// Signed out: 200 "not signed in" for the page, 401 for everyone else.
	signedOutAnswer(t, "no cookie", e.req("GET", "/api/account", "", withOptional), false)
	if w := e.req("GET", "/api/account", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("no cookie without the header: %d, want 401", w.Code)
	}
	for _, v := range []string{"0", "true", "yes"} {
		if w := e.req("GET", "/api/account", "", func(r *http.Request) { r.Header.Set(accountOptionalHeader, v) }); w.Code != http.StatusUnauthorized {
			t.Fatalf("header %q: %d, want 401 (only \"1\" opts in)", v, w.Code)
		}
	}
	signedOutAnswer(t, "garbage cookie", e.req("GET", "/api/account", "", withCookie("abc.def"), withOptional), true)

	// Signed in: the same account body with and without the header.
	tok := e.signedIn(pk)
	plain := e.req("GET", "/api/account", "", withCookie(tok))
	opt := e.req("GET", "/api/account", "", withCookie(tok), withOptional)
	if plain.Code != http.StatusOK || opt.Code != http.StatusOK || plain.Body.String() != opt.Body.String() {
		t.Fatalf("signed in: %d %s vs %d %s", plain.Code, plain.Body, opt.Code, opt.Body)
	}
	if cc := opt.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("signed in: Cache-Control %q", cc)
	}

	// Signed out in another tab (sign-out-all applied by the ingestor):
	// this tab's old cookie gets "not signed in" and is cleared.
	if w := e.req("POST", "/api/account/sign-out-all", "", withCookie(tok)); w.Code != http.StatusAccepted {
		t.Fatalf("sign-out-all: %d %s", w.Code, w.Body)
	}
	e.srv.db.conn.Exec(`UPDATE accounts SET session_gen = session_gen + 1 WHERE account_id = ?`, accAID)
	signedOutAnswer(t, "revoked", e.req("GET", "/api/account", "", withCookie(tok), withOptional), true)
	if w := e.req("GET", "/api/account", "", withCookie(tok)); w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked without the header: %d, want 401", w.Code)
	}

	// Expired: past the session's 30 days.
	e2 := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok2 := e2.signedIn(pk)
	e2.now = e2.now.Add(31 * 24 * time.Hour)
	signedOutAnswer(t, "expired", e2.req("GET", "/api/account", "", withCookie(tok2), withOptional), true)

	// Accounts off: no account to read, "not signed in".
	off := newAcc1018Env(t, accountAdminKey, nil)
	signedOutAnswer(t, "accounts off", off.req("GET", "/api/account", "", withOptional), false)
}

// The header changes only the answer to a missing session: the account
// being upgraded still says 503 with Retry-After, never "not signed in".
func TestAccountOptionalUpgrading1734(t *testing.T) {
	pk := pk789("a")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk)
	if _, err := e.srv.db.conn.Exec(`DROP TABLE account_identities`); err != nil {
		t.Fatal(err)
	}
	w := e.req("GET", "/api/account", "", withCookie(tok), withOptional)
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" {
		t.Fatalf("upgrading: %d %s, want 503 with Retry-After", w.Code, w.Body)
	}
}

// #1734: GET /api/antenna-claims/config says whether GET
// /api/nodes/{pk}/antenna answers (antennaHeights: the terrain profile is
// on), so the node page does not ask for the 503. Always present: an
// older server does not say, and the page asks as before.
func TestAntennaClaimConfigAntennaHeights1734(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, nil, nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	read := func() (bool, bool) {
		t.Helper()
		w := env.do("GET", "/api/antenna-claims/config", "", "")
		if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("config: %d %q", w.Code, w.Header().Get("Cache-Control"))
		}
		var body map[string]json.RawMessage
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		raw, ok := body["antennaHeights"]
		var on bool
		if ok {
			if err := json.Unmarshal(raw, &on); err != nil {
				t.Fatal(err)
			}
		}
		return on, ok
	}
	if env.srv.terrain == nil {
		t.Fatal("the fixture has the terrain profile on")
	}
	if on, ok := read(); !on || !ok {
		t.Fatalf("profile on: antennaHeights %v (present %v), want true", on, ok)
	}
	if w := env.do("GET", "/api/nodes/"+pk+"/antenna", "", ""); w.Code != http.StatusOK {
		t.Fatalf("profile on: /antenna %d", w.Code)
	}
	env.srv.terrain = nil
	if on, ok := read(); on || !ok {
		t.Fatalf("profile off: antennaHeights %v (present %v), want false", on, ok)
	}
	if w := env.do("GET", "/api/nodes/"+pk+"/antenna", "", ""); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("profile off: /antenna %d, want the 503 the flag predicts", w.Code)
	}
}

// The header never turns a failed session check into "not signed in": with
// the database gone the answer is still 500 (review of #1734).
func TestAccountOptionalSessionCheckFails1734(t *testing.T) {
	pk := pk789("a")
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	tok := e.signedIn(pk)
	e.srv.db.conn.Close()
	w := e.req("GET", "/api/account", "", withCookie(tok), withOptional)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("session check failed: %d %s, want 500", w.Code, w.Body)
	}
}
