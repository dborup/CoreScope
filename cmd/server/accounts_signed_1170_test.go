package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1170 M2 (replacing #1018 M1b) — sign in with the companion's signature
// over Bluetooth/USB, the read-only server side. Only a companion already
// on an account and not blacklisted signs in; the server checks everything
// itself and mints the session at once: no command, no write. Every
// refusal is one identical 401. Every key here is a TEST key from a fixed
// seed.

func m2Key(b byte) (string, ed25519.PrivateKey) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, ed25519.SeedSize))
	return hex.EncodeToString(priv.Public().(ed25519.PublicKey)), priv
}

func m2Sign(priv ed25519.PrivateKey, msg string) string {
	return hex.EncodeToString(ed25519.Sign(priv, []byte(msg)))
}

// companionSignInOn is accounts on with accounts.companionSignIn.enabled.
func companionSignInOn(mod func(*account.Config)) *account.Config {
	return accountsOn(func(c *account.Config) {
		c.CompanionSignIn = &account.CompanionSignInConfig{Enabled: true}
		if mod != nil {
			mod(c)
		}
	})
}

// newM2Env is an env with the companion sign-in on and companion pk (key
// seed 1) on account accAID.
func newM2Env(t *testing.T, mod func(*account.Config)) (*acc1018Env, string, ed25519.PrivateKey) {
	t.Helper()
	e := newAcc1018Env(t, accountAdminKey, companionSignInOn(func(c *account.Config) {
		c.LoginsPerMinutePerIP = 1000
		if mod != nil {
			mod(c)
		}
	}))
	pk, priv := m2Key(1)
	e.addNode(pk, "Anna T-Echo", "companion", false)
	seedAccount1129(t, e.srv.db.conn, accAID, pk, nil, e.now.Add(-time.Hour).UnixMilli())
	return e, pk, priv
}

// challenge asks for a sign-in challenge and decodes the 200.
func (e *acc1018Env) challenge() AccountChallengeResponse {
	e.t.Helper()
	w := e.req("POST", "/api/account/login/challenge", "")
	if w.Code != http.StatusOK {
		e.t.Fatalf("challenge: %d %s", w.Code, w.Body)
	}
	var c AccountChallengeResponse
	if err := json.Unmarshal(w.Body.Bytes(), &c); err != nil {
		e.t.Fatal(err)
	}
	return c
}

func (e *acc1018Env) signed(id, pk, sig string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	return e.req("POST", "/api/account/login/signed", `{"challengeId":"`+id+`","pubkey":"`+pk+`","signature":"`+sig+`"}`, mod...)
}

// writes counts what a sign-in could have written: queued commands and
// account rows changed.
func (e *acc1018Env) writes() string {
	e.t.Helper()
	var proofs, accounts, lastLogin int64
	c := e.srv.db.conn
	c.QueryRow(`SELECT COUNT(*) FROM account_proofs`).Scan(&proofs)
	c.QueryRow(`SELECT COUNT(*) FROM accounts`).Scan(&accounts)
	c.QueryRow(`SELECT COALESCE(SUM(last_login_at), 0) FROM account_identities`).Scan(&lastLogin)
	b, _ := json.Marshal([]int64{int64(len(e.allQueued())), proofs, accounts, lastLogin})
	return string(b)
}

func TestAccounts1170M2_ChallengeShape(t *testing.T) {
	e, _, _ := newM2Env(t, nil)
	c := e.challenge()
	host, nonce, exp, ok := account.ParseSignChallenge(c.Challenge)
	if !ok || host != "scope.example" || nonce != c.ChallengeID || len(nonce)*4 < 128 || exp != c.ExpiresAt ||
		exp != e.now.Add(account.SignChallengeTTL).UnixMilli() || !strings.HasPrefix(c.Challenge, "CoreScope-login-v1\n") {
		t.Fatalf("challenge %+v", c)
	}
	if c2 := e.challenge(); c2.ChallengeID == c.ChallengeID {
		t.Fatal("two challenges share an id")
	}
	// The configured public host wins over the request's.
	e.svc.publicHost = "mesh.example.org"
	if h, _, _, _ := account.ParseSignChallenge(e.challenge().Challenge); h != "mesh.example.org" {
		t.Fatalf("host %q, want the configured public host", h)
	}
	if n := len(e.allQueued()); n != 0 {
		t.Fatalf("issuing a challenge queued %d commands; it is memory only", n)
	}
	// The challenge never asks for a key: a body is ignored.
	if w := e.req("POST", "/api/account/login/challenge", `{"pubkey":"x"}`); w.Code != http.StatusOK {
		t.Fatalf("with a body: %d", w.Code)
	}
}

func TestAccounts1170M2_GoodSignatureMintsSession(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	before := e.writes()
	c := e.challenge()
	w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge))
	if w.Code != http.StatusOK {
		t.Fatalf("signed: %d %s", w.Code, w.Body)
	}
	var who AccountSessionResponse
	json.Unmarshal(w.Body.Bytes(), &who)
	if who.IdentityPrefix != pk[:8] || who.IdentityName != "Anna T-Echo" || who.ExpiresAt != e.now.Add(e.svc.limits.SessionTTL).UnixMilli() {
		t.Fatalf("response %+v", who)
	}
	ck := sessionCookie(w)
	if ck == nil || !ck.HttpOnly || !ck.Secure || ck.SameSite != http.SameSiteStrictMode {
		t.Fatalf("cookie %+v", ck)
	}
	// The session names this companion (#1129) and passes the session
	// check, with its per-request revocation read.
	claims, err := account.VerifySession(accKey, ck.Value, e.now.UnixMilli(), e.svc.limits.SessionMax.Milliseconds())
	if err != nil || claims.AccountID != accAID || claims.IdentityID != identityIDOf(accAID) || claims.Gen != 1 || claims.AuthAt != e.now.UnixMilli() {
		t.Fatalf("claims %+v %v", claims, err)
	}
	acc := e.req("GET", "/api/account", "", withCookie(ck.Value))
	if acc.Code != http.StatusOK || !strings.Contains(acc.Body.String(), `"identityPrefix":"`+pk[:8]+`"`) {
		t.Fatalf("account: %d %s", acc.Code, acc.Body)
	}
	// The server wrote nothing (#1283), and the account's sign-in an hour
	// ago means no signin-touch was due either.
	if after := e.writes(); after != before {
		t.Fatalf("a signature sign-in wrote: %s → %s", before, after)
	}
	// Revocation still applies: sign out everywhere (session_gen + 1, as the
	// ingestor applies it) ends this session.
	e.srv.db.conn.Exec(`UPDATE accounts SET session_gen = session_gen + 1 WHERE account_id = ?`, accAID)
	if w := e.req("GET", "/api/account", "", withCookie(ck.Value)); w.Code != http.StatusUnauthorized {
		t.Fatalf("after sign out everywhere: %d", w.Code)
	}
}

// Every refusal is one identical answer: nobody learns whether a key is on
// an account, nor which check failed. And a refusal never touches the
// last sign-in (#1170 R2): every account starts with a sign-in 30 days old,
// so a touch would be queued if a refusal reached touchLastSignIn.
func TestAccounts1170M2_RefusalsAreIdentical(t *testing.T) {
	unknown, unknownPriv := m2Key(4)
	blacklisted, blPriv := m2Key(5)
	_, otherPriv := m2Key(9)
	var ref *httptest.ResponseRecorder
	for name, tc := range map[string]func(e *acc1018Env, pk string, priv ed25519.PrivateKey) *httptest.ResponseRecorder{
		"unknown key": func(e *acc1018Env, _ string, _ ed25519.PrivateKey) *httptest.ResponseRecorder {
			e.addNode(unknown, "Stranger", "companion", false) // heard, but on no account
			c := e.challenge()
			return e.signed(c.ChallengeID, unknown, m2Sign(unknownPriv, c.Challenge))
		},
		"blacklisted key": func(e *acc1018Env, _ string, _ ed25519.PrivateKey) *httptest.ResponseRecorder {
			seedAccount1129(e.t, e.srv.db.conn, strings.Repeat("7b", 16), blacklisted, nil, 1)
			e.srv.cfg.SetNodeBlacklist([]string{blacklisted})
			c := e.challenge()
			return e.signed(c.ChallengeID, blacklisted, m2Sign(blPriv, c.Challenge))
		},
		// A blacklisted second companion of an account that still has a
		// usable one: the ingestor would apply a touch for this account.
		"blacklisted second companion": func(e *acc1018Env, _ string, _ ed25519.PrivateKey) *httptest.ResponseRecorder {
			e.addCompanion1129(accAID, strings.Repeat("1e", 16), blacklisted, "Anna spare", 1)
			e.srv.cfg.SetNodeBlacklist([]string{blacklisted})
			c := e.challenge()
			return e.signed(c.ChallengeID, blacklisted, m2Sign(blPriv, c.Challenge))
		},
		"wrong host": func(e *acc1018Env, pk string, priv ed25519.PrivateKey) *httptest.ResponseRecorder {
			c := e.challenge() // names scope.example
			e.svc.publicHost = "other.example"
			return e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge))
		},
		"expired": func(e *acc1018Env, pk string, priv ed25519.PrivateKey) *httptest.ResponseRecorder {
			c := e.challenge()
			e.now = e.now.Add(account.SignChallengeTTL + time.Millisecond)
			return e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge))
		},
		"reused": func(e *acc1018Env, pk string, priv ed25519.PrivateKey) *httptest.ResponseRecorder {
			c := e.challenge()
			if w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge)); w.Code != http.StatusOK {
				e.t.Fatalf("first use: %d", w.Code)
			}
			return e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge))
		},
		"unknown challenge": func(e *acc1018Env, pk string, priv ed25519.PrivateKey) *httptest.ResponseRecorder {
			msg := account.SignChallengeMessage("scope.example", strings.Repeat("ab", 16), e.now.Add(time.Minute).UnixMilli())
			return e.signed(strings.Repeat("ab", 16), pk, m2Sign(priv, msg))
		},
		"malformed signature": func(e *acc1018Env, pk string, _ ed25519.PrivateKey) *httptest.ResponseRecorder {
			return e.signed(e.challenge().ChallengeID, pk, "00")
		},
		"upper-case signature": func(e *acc1018Env, pk string, priv ed25519.PrivateKey) *httptest.ResponseRecorder {
			c := e.challenge()
			return e.signed(c.ChallengeID, pk, strings.ToUpper(m2Sign(priv, c.Challenge)))
		},
		"malformed key": func(e *acc1018Env, _ string, priv ed25519.PrivateKey) *httptest.ResponseRecorder {
			c := e.challenge()
			return e.signed(c.ChallengeID, "nope", m2Sign(priv, c.Challenge))
		},
		"signature over other bytes": func(e *acc1018Env, pk string, priv ed25519.PrivateKey) *httptest.ResponseRecorder {
			c := e.challenge()
			return e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge+"x"))
		},
		"another key's signature": func(e *acc1018Env, pk string, _ ed25519.PrivateKey) *httptest.ResponseRecorder {
			c := e.challenge()
			return e.signed(c.ChallengeID, pk, m2Sign(otherPriv, c.Challenge))
		},
		"an M1b-style challenge": func(e *acc1018Env, pk string, priv ed25519.PrivateKey) *httptest.ResponseRecorder {
			c := e.challenge()
			old := "MVLOGIN1\n" + pk + "\n" + c.ChallengeID + "\n" + "1900000000000"
			return e.signed(c.ChallengeID, pk, m2Sign(priv, old))
		},
	} {
		e, pk, priv := newM2Env(t, nil)
		old := e.now.Add(-30 * 24 * time.Hour).UnixMilli()
		if _, err := e.srv.db.conn.Exec(`UPDATE accounts SET last_login_at = ?`, old); err != nil {
			t.Fatal(err)
		}
		if _, err := e.srv.db.conn.Exec(`UPDATE account_identities SET last_login_at = ?`, old); err != nil {
			t.Fatal(err)
		}
		before := e.writes()
		w := tc(e, pk, priv)
		if w.Code != http.StatusUnauthorized || sessionCookie(w) != nil {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
			continue
		}
		if ref == nil {
			ref = w
		} else if w.Body.String() != ref.Body.String() {
			t.Errorf("%s: %s, want the one answer %s", name, w.Body, ref.Body)
		}
		if !strings.Contains(w.Body.String(), "prove it once with the code in the name") {
			t.Errorf("%s: the answer must point to the code in the name: %s", name, w.Body)
		}
		// Only "reused" signed in once before its refusal, and that success
		// queued the one touch of the day.
		wantTouches := 0
		if name == "reused" {
			wantTouches = 1
		}
		if n := len(e.queuedOps(account.OpSignInTouch)); n != wantTouches {
			t.Errorf("%s: %d sign-in touches queued, want %d", name, n, wantTouches)
		}
		if name != "reused" && !strings.HasPrefix(name, "blacklisted") { // those seed rows or sign in themselves
			if after := e.writes(); after != before {
				t.Errorf("%s: wrote %s → %s", name, before, after)
			}
		}
	}
}

// Blacklisted after the challenge, the signature no longer signs in.
func TestAccounts1170M2_BlacklistedSinceTheChallenge(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	c := e.challenge()
	e.srv.cfg.SetNodeBlacklist([]string{pk})
	if w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

// Off by default: with accounts off, or on without companionSignIn, both
// routes are 404; the config says so to the page.
func TestAccounts1170M2_FeatureOff(t *testing.T) {
	pk, _ := m2Key(1)
	for name, ac := range map[string]*account.Config{
		"accounts off":            {},
		"companion sign-in unset": accountsOn(nil),
		"companion sign-in false": accountsOn(func(c *account.Config) { c.CompanionSignIn = &account.CompanionSignInConfig{} }),
	} {
		e := newAcc1018Env(t, accountAdminKey, ac)
		if w := e.req("POST", "/api/account/login/challenge", ""); w.Code != http.StatusNotFound {
			t.Errorf("%s challenge: %d", name, w.Code)
		}
		if w := e.signed(strings.Repeat("ab", 16), pk, strings.Repeat("0", 128)); w.Code != http.StatusNotFound {
			t.Errorf("%s signed: %d", name, w.Code)
		}
		var cfg AccountConfigResponse
		json.Unmarshal(e.req("GET", "/api/account/config", "").Body.Bytes(), &cfg)
		if cfg.CompanionSignIn {
			t.Errorf("%s: config says companionSignIn", name)
		}
	}
	e, _, _ := newM2Env(t, nil)
	var cfg AccountConfigResponse
	json.Unmarshal(e.req("GET", "/api/account/config", "").Body.Bytes(), &cfg)
	if !cfg.CompanionSignIn || !cfg.Enabled {
		t.Fatalf("on: %+v", cfg)
	}
	// Without a strong apiKey accounts stay closed, and so does this.
	weak := newAcc1018Env(t, "", companionSignInOn(nil))
	if w := weak.req("POST", "/api/account/login/challenge", ""); w.Code != http.StatusNotFound {
		t.Fatalf("weak key: %d", w.Code)
	}
}

func TestAccounts1170M2_CSRFBodyAndKey(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	cross := func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }
	if w := e.req("POST", "/api/account/login/challenge", "", cross); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site challenge: %d", w.Code)
	}
	noOrigin := func(r *http.Request) { r.Header.Del("Origin") }
	if w := e.req("POST", "/api/account/login/challenge", "", noOrigin); w.Code != http.StatusForbidden {
		t.Fatalf("no Origin: %d", w.Code)
	}
	c := e.challenge()
	if w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge), cross); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site signed: %d", w.Code)
	}
	for name, b := range map[string]string{
		"unknown field": `{"challengeId":"` + c.ChallengeID + `","pubkey":"` + pk + `","signature":"00","extra":1}`,
		"not an object": `[]`,
		"two objects":   `{}{}`,
	} {
		if w := e.req("POST", "/api/account/login/signed", b); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d, want 400", name, w.Code)
		}
	}
	nokey := newAcc1018Env(t, accountAdminKey, companionSignInOn(nil))
	nokey.svc.readKey = func() ([]byte, error) { return nil, account.ErrNoKey }
	if w := nokey.req("POST", "/api/account/login/challenge", ""); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("no key: %d", w.Code)
	}
}

// The challenge is charged to the same sign-in windows as a code, and a
// full challenge table is a 503 that gives the charge back.
func TestAccounts1170M2_RateLimitsAndBound(t *testing.T) {
	pk, _ := m2Key(1)
	e := newAcc1018Env(t, accountAdminKey, companionSignInOn(func(c *account.Config) { c.LoginsPerHour = 2; c.LoginsPerMinutePerIP = 1000 }))
	e.addNode(pk, "Anna", "companion", false)
	if w := e.req("POST", "/api/account/login", `{"pubkey":"`+pk+`"}`); w.Code != http.StatusAccepted {
		t.Fatalf("code sign-in: %d", w.Code)
	}
	e.challenge()
	w := e.req("POST", "/api/account/login/challenge", "")
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("third sign-in of the hour: %d %s", w.Code, w.Body)
	}

	ip := newAcc1018Env(t, accountAdminKey, companionSignInOn(func(c *account.Config) { c.LoginsPerMinutePerIP = 1 }))
	from := func(r *http.Request) { r.RemoteAddr = "203.0.113.9:4000" }
	if w := ip.req("POST", "/api/account/login/challenge", "", from); w.Code != http.StatusOK {
		t.Fatalf("per-IP first: %d", w.Code)
	}
	if w := ip.req("POST", "/api/account/login/challenge", "", from); w.Code != http.StatusTooManyRequests {
		t.Fatalf("per-IP second: %d", w.Code)
	}

	full := newAcc1018Env(t, accountAdminKey, companionSignInOn(func(c *account.Config) { c.MaxPendingLogins = 2; c.LoginsPerHour = 3; c.LoginsPerMinutePerIP = 1000 }))
	full.challenge()
	full.challenge()
	if w := full.req("POST", "/api/account/login/challenge", ""); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("table full: %d", w.Code)
	}
	full.now = full.now.Add(account.SignChallengeTTL + time.Second)
	if w := full.req("POST", "/api/account/login/challenge", ""); w.Code != http.StatusOK {
		t.Fatalf("after expiry: %d %s", w.Code, w.Body)
	}
	if n := len(full.svc.challenges); n != 1 {
		t.Fatalf("%d challenges held, want 1 (the expired ones swept)", n)
	}
}

// The response types carry no account id, no contact and no full key.
func TestAccounts1170M2_ResponsesCarryNoAccountOrContact(t *testing.T) {
	for _, v := range []interface{}{AccountChallengeResponse{}, AccountSessionResponse{}} {
		tp := reflect.TypeOf(v)
		for i := 0; i < tp.NumField(); i++ {
			tag := strings.ToLower(tp.Field(i).Tag.Get("json"))
			if strings.Contains(tag, "contact") || strings.HasPrefix(tag, "pubkey") || strings.HasPrefix(tag, "identitypubkey") || strings.HasPrefix(tag, "accountid") {
				t.Errorf("%s.%s (%s) must not be served", tp.Name(), tp.Field(i).Name, tag)
			}
		}
	}
}

// Perf proof: one sign-in costs one ed25519 verify and one indexed read.
func BenchmarkAccounts1170M2_SignedLogin(b *testing.B) {
	pk, priv := m2Key(1)
	_, msg, _ := account.NewSignChallenge("scope.example", 1)
	sig := m2Sign(priv, msg)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if !account.VerifySignedChallenge(pk, msg, sig) {
			b.Fatal("refused")
		}
	}
}

// With branding.publicBaseUrl set, the challenge names it and a request
// through another host name cannot use it.
func TestAccounts1170M2_ConfiguredHost(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	e.svc.publicHost = "scope.example"
	c := e.challenge()
	other := func(r *http.Request) {
		r.Host = "mirror.example"
		r.Header.Set("Origin", "https://mirror.example")
	}
	// The challenge itself names the configured host, whatever the request.
	w := e.req("POST", "/api/account/login/challenge", "", other)
	var mc AccountChallengeResponse
	json.Unmarshal(w.Body.Bytes(), &mc)
	if h, _, _, _ := account.ParseSignChallenge(mc.Challenge); w.Code != http.StatusOK || h != "scope.example" {
		t.Fatalf("challenge via another host: %d %q", w.Code, h)
	}
	// Changing the configured host invalidates challenges issued before.
	e.svc.publicHost = "new.example"
	if w := e.signed(c.ChallengeID, pk, m2Sign(priv, c.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("challenge for the old host: %d", w.Code)
	}
}

// An add-companion challenge never signs in, and a sign-in challenge never
// adds a companion, even with a valid signature.
func TestAccounts1170M2_ChallengeKindsDoNotMix(t *testing.T) {
	e, pk, priv := newM2Env(t, nil)
	sc := e.challenge()
	sw := e.signed(sc.ChallengeID, pk, m2Sign(priv, sc.Challenge))
	if sw.Code != http.StatusOK || sessionCookie(sw) == nil {
		t.Fatalf("sign-in: %d", sw.Code)
	}
	tok := sessionCookie(sw).Value
	add, addPriv := m2Key(51)
	e.addNode(add, "Work", "companion", false)
	w := e.req("POST", "/api/account/identities/add/challenge", `{"pubkey":"`+add+`"}`, withCookie(tok))
	var ac AccountChallengeResponse
	json.Unmarshal(w.Body.Bytes(), &ac)
	if w.Code != http.StatusOK {
		t.Fatalf("add challenge: %d %s", w.Code, w.Body)
	}
	if w := e.signed(ac.ChallengeID, add, m2Sign(addPriv, ac.Challenge)); w.Code != http.StatusUnauthorized || sessionCookie(w) != nil {
		t.Fatalf("an add challenge signed in: %d", w.Code)
	}
	lc := e.challenge()
	w = e.req("POST", "/api/account/identities/add/signed", `{"challengeId":"`+lc.ChallengeID+`","signature":"`+m2Sign(priv, lc.Challenge)+`"}`, withCookie(tok))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("a sign-in challenge added a companion: %d %s", w.Code, w.Body)
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d commands queued", n)
	}
}
