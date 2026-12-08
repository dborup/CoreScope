package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1172 review fixes — the signature paths of the read-only server.

// spoofHost is the header-spoof probe of the #1172 review (F1): a client
// that is not a browser sets Host and Origin to whatever it likes, and
// sameOriginWrite only checks that they agree.
func spoofHost(r *http.Request) {
	r.Host = "evil.example"
	r.Header.Set("Origin", "https://evil.example")
}

// m2SignIn signs in by signature as the env's companion and returns the
// session token.
func (e *acc1018Env) m2SignIn(pk string, priv ed25519.PrivateKey) string {
	e.t.Helper()
	c := e.challenge()
	w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge))
	ck := sessionCookie(w)
	if w.Code != http.StatusOK || ck == nil {
		e.t.Fatalf("sign-in: %d %s", w.Code, w.Body)
	}
	return ck.Value
}

// F1: without a configured public host (a missing or invalid
// branding.publicBaseUrl) both signature paths are off: 404, as with the
// switch off, and the config says so. A challenge is never bound to a host
// taken from the request.
func TestAccounts1172_NoPublicHostTurnsSignaturesOff(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	tok := e.m2SignIn(pk, priv)
	add, _ := m2Key(61)
	e.addNode(add, "Work", "companion", false)
	e.svc.publicHost = ""
	nonce := strings.Repeat("ab", 16)
	for _, mod := range []func(*http.Request){func(*http.Request) {}, spoofHost} {
		for _, p := range []struct{ path, body string }{
			{"/api/account/login/challenge", ""},
			{"/api/account/login/signed", `{"challengeId":"` + nonce + `","pubkey":"` + pk + `","signature":"` + strings.Repeat("0", 128) + `"}`},
			{"/api/account/identities/add/challenge", `{"pubkey":"` + add + `"}`},
			{"/api/account/identities/add/signed", `{"challengeId":"` + nonce + `","signature":"` + strings.Repeat("ab", 64) + `"}`},
		} {
			if w := e.req("POST", p.path, p.body, withCookie(tok), mod); w.Code != http.StatusNotFound {
				t.Errorf("%s without a public host: %d %s", p.path, w.Code, w.Body)
			}
		}
	}
	if n := len(e.svc.challenges); n != 0 {
		t.Fatalf("%d challenges issued without a public host", n)
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d commands queued without a public host", n)
	}
	var cfg AccountConfigResponse
	json.Unmarshal(e.req("GET", "/api/account/config", "").Body.Bytes(), &cfg)
	if !cfg.Enabled || cfg.CompanionSignIn || cfg.SignatureAdd {
		t.Fatalf("config without a public host: %+v", cfg)
	}
	// With one, both are on, and the code paths never depended on it.
	e.svc.publicHost = "scope.example"
	json.Unmarshal(e.req("GET", "/api/account/config", "").Body.Bytes(), &cfg)
	if !cfg.CompanionSignIn || !cfg.SignatureAdd {
		t.Fatalf("config with a public host: %+v", cfg)
	}
}

// F1, the review's probe: Host and Origin set to evil.example. With a
// public host configured the challenge names it, never the request's host;
// signed and sent back through the same spoofed headers it is still this
// site's challenge (the signature is only good here).
func TestAccounts1172_HeaderSpoofNeverNamesTheHost(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	w := e.req("POST", "/api/account/login/challenge", "", spoofHost)
	var c AccountChallengeResponse
	json.Unmarshal(w.Body.Bytes(), &c)
	host, _, _, ok := account.ParseSignChallenge(c.Challenge)
	if w.Code != http.StatusOK || !ok || host != "scope.example" || strings.Contains(c.Challenge, "evil") {
		t.Fatalf("spoofed challenge: %d %q", w.Code, c.Challenge)
	}
	// A challenge for evil.example, signed by the owner (as a relay would
	// get it), is not one this site issued: refused.
	msg := account.SignChallengeMessage("evil.example", c.ChallengeID, c.ExpiresAt)
	if w := e.signed(c.ChallengeID, pk, m2Sign(priv, msg), spoofHost); w.Code != http.StatusUnauthorized || sessionCookie(w) != nil {
		t.Fatalf("a signature over an evil.example challenge: %d %s", w.Code, w.Body)
	}
	// The add path names the configured host as well.
	tok := e.m2SignIn(pk, priv)
	add, _ := m2Key(62)
	e.addNode(add, "Work", "companion", false)
	w = e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+add+`"}`, withCookie(tok), spoofHost)
	json.Unmarshal(w.Body.Bytes(), &c)
	if h, _, _, _, ok := account.ParseAddIdentityChallenge(c.Challenge); w.Code != http.StatusOK || !ok || h != "scope.example" {
		t.Fatalf("spoofed add challenge: %d %q", w.Code, c.Challenge)
	}
}

// F1: setPublicHost keeps only a valid sign host and warns at startup when
// accounts are open without one.
func TestAccounts1172_SetPublicHost(t *testing.T) {
	var buf bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(prev)
	e, _, _ := newM2Env(t, nil)
	for in, want := range map[string]string{
		"Mesh.Example.org": "mesh.example.org",
		"":                 "",
		"bad host":         "",
		"a\nb":             "",
	} {
		buf.Reset()
		e.svc.setPublicHost(in)
		if e.svc.publicHost != want {
			t.Errorf("setPublicHost(%q) = %q, want %q", in, e.svc.publicHost, want)
		}
		warned := strings.Contains(buf.String(), "branding.publicBaseUrl is missing or invalid") &&
			strings.Contains(buf.String(), "companion sign-in")
		if warned != (want == "") {
			t.Errorf("setPublicHost(%q): warned %v, log %q", in, warned, buf.String())
		}
	}
	// Accounts closed: nothing to warn about.
	off := newAcc1018Env(t, accountAdminKey, &account.Config{})
	buf.Reset()
	off.svc.setPublicHost("")
	if buf.Len() != 0 {
		t.Fatalf("warned with accounts off: %q", buf.String())
	}
	// Accounts open, companion sign-in off: the warning names the add path.
	add := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	buf.Reset()
	add.svc.setPublicHost("")
	if s := buf.String(); !strings.Contains(s, "adding a companion by Bluetooth/USB is off") || strings.Contains(s, "companion sign-in") {
		t.Fatalf("accounts-only warning: %q", s)
	}
}

// F2: /login/signed takes a JSON body and requires its Content-Type, as
// every other account write does; the bodiless challenge does not.
func TestAccounts1172_SignedNeedsJSONContentType(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	c := e.challenge()
	body := `{"challengeId":"` + c.ChallengeID + `","pubkey":"` + pk + `","signature":"` + m2Sign(priv, c.Challenge) + `"}`
	for name, ct := range map[string]string{"text/plain": "text/plain", "none": "", "form": "application/x-www-form-urlencoded"} {
		w := e.req("POST", "/api/account/login/signed", body, func(r *http.Request) {
			if ct == "" {
				r.Header.Del("Content-Type")
			} else {
				r.Header.Set("Content-Type", ct)
			}
		})
		if w.Code != http.StatusForbidden || sessionCookie(w) != nil {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	// Refused before the challenge was taken: the JSON answer still works.
	if w := e.req("POST", "/api/account/login/signed", body); w.Code != http.StatusOK || sessionCookie(w) == nil {
		t.Fatalf("application/json: %d %s", w.Code, w.Body)
	}
	if w := e.req("POST", "/api/account/login/challenge", "", func(r *http.Request) { r.Header.Del("Content-Type") }); w.Code != http.StatusOK {
		t.Fatalf("bodiless challenge: %d", w.Code)
	}
}

// F4: the add challenge itself refuses a companion already on this account
// and an account at maxIdentities (identityRoom), before any challenge is
// issued; the ingestor's own cap is not the only guard.
func TestAccounts1172_AddChallengeChecksRoom(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.MaxIdentities = 2 }))
	tok := e.signedIn(pk789("a")) // a known companion, on this account
	ask := func(pk string) int {
		return e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+pk+`"}`, withCookie(tok)).Code
	}
	if code := ask(pk789("a")); code != http.StatusConflict {
		t.Fatalf("own companion: %d, want 409", code)
	}
	e.addCompanion1129(accAID, iid1129b, pk789("b"), "Pocket", e.now.UnixMilli()+1)
	if code := ask(pk789("b")); code != http.StatusConflict {
		t.Fatalf("own second companion: %d, want 409", code)
	}
	e.addNode(pk789("c"), "Work", "companion", false)
	w := e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+pk789("c")+`"}`, withCookie(tok))
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "maximum number of companions") {
		t.Fatalf("at the cap: %d %s", w.Code, w.Body)
	}
	if n := len(e.svc.challenges); n != 0 {
		t.Fatalf("%d challenges issued for refused adds", n)
	}
}

// N1: the challenge host drops a default port and is lower case, like the
// browser's location.host, so the client's comparison still matches.
func TestAccounts1172_PublicHostDefaultPort(t *testing.T) {
	for in, want := range map[string]string{
		"https://example.org:443":      "example.org",
		"http://example.org:80":        "example.org",
		"https://Mesh.Example.ORG:443": "mesh.example.org",
		"HTTP://Example.org:80/x":      "example.org",
		"https://example.org":          "example.org",
		"https://example.org:8443":     "example.org:8443",
		"http://example.org:443":       "example.org:443",
		"https://example.org:80":       "example.org:80",
	} {
		if got := (&ogMeta{publicBase: in}).publicHost(); got != want {
			t.Errorf("publicHost(%q) = %q, want %q", in, got, want)
		}
	}
}

// F3: a companion signature sign-in keeps the account's last sign-in fresh
// through the shared touchLastSignIn (as the passkey sign-in does): one
// signin-touch for the account and its session generation, at most once a
// day, none when the account row (and, since #1170 R3, the companion's row)
// already shows a sign-in within the day.
func TestAccounts1172_SignatureSignInTouchesLastSignIn(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	setLast := func(ago time.Duration) {
		if _, err := e.srv.db.conn.Exec(`UPDATE accounts SET last_login_at = ? WHERE account_id = ?`, e.now.Add(-ago).UnixMilli(), accAID); err != nil {
			t.Fatal(err)
		}
		if _, err := e.srv.db.conn.Exec(`UPDATE account_identities SET last_login_at = ? WHERE account_id = ?`, e.now.Add(-ago).UnixMilli(), accAID); err != nil {
			t.Fatal(err)
		}
	}
	setLast(30 * 24 * time.Hour)
	for i := 0; i < 5; i++ {
		e.m2SignIn(pk, priv)
	}
	touches := e.queuedOps(account.OpSignInTouch)
	if len(touches) != 1 {
		t.Fatalf("%d sign-in touches after 5 signature sign-ins in a day, want 1", len(touches))
	}
	if c := touches[0]; c.AccountID != accAID || c.Gen != 1 || c.Validate() != nil {
		t.Errorf("touch %+v", c)
	}
	// A row that already shows a sign-in within the day queues nothing.
	e.drain()
	e.now = e.now.Add(account.SignInTouchInterval + time.Hour) // the guard has expired
	setLast(2 * time.Hour)
	e.m2SignIn(pk, priv)
	if n := len(e.queuedOps(account.OpSignInTouch)); n != 0 {
		t.Errorf("%d touches for a sign-in 2 h after the last", n)
	}
}
