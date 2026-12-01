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

// #1018 M1b — sign in with a challenge the companion signs, the read-only
// server side: the challenge is issued only for a known companion, held in
// memory, single use and short-lived; the server checks the ed25519
// signature itself and queues login-signed; the ingestor stores the proven
// sign-in and the browser redeems it exactly as an advert-proven one.
// Every key here is a TEST key from a fixed seed.

func m1bKey(b byte) (string, ed25519.PrivateKey) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, ed25519.SeedSize))
	return hex.EncodeToString(priv.Public().(ed25519.PublicKey)), priv
}

func m1bSign(priv ed25519.PrivateKey, msg string) string {
	return hex.EncodeToString(ed25519.Sign(priv, []byte(msg)))
}

// challenge asks for a challenge for pk and decodes the 200.
func (e *acc1018Env) challenge(pk string) AccountChallengeResponse {
	e.t.Helper()
	w := e.req("POST", "/api/account/login/challenge", `{"pubkey":"`+pk+`"}`)
	if w.Code != http.StatusOK {
		e.t.Fatalf("challenge: %d %s", w.Code, w.Body)
	}
	var c AccountChallengeResponse
	if err := json.Unmarshal(w.Body.Bytes(), &c); err != nil {
		e.t.Fatal(err)
	}
	return c
}

func (e *acc1018Env) signed(id, sig string) *httptest.ResponseRecorder {
	return e.req("POST", "/api/account/login/signed", `{"challengeId":"`+id+`","signature":"`+sig+`"}`)
}

func TestAccounts1018M1b_ChallengeShape(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	pk, _ := m1bKey(1)
	e.addNode(pk, "Anna T-Echo", "companion", false)
	c := e.challenge(strings.ToUpper(pk))
	gotPK, nonce, exp, ok := account.ParseSignChallenge(c.Challenge)
	if !ok || gotPK != pk || nonce != c.ChallengeID || exp != c.ExpiresAt ||
		exp != e.now.Add(account.SignChallengeTTL).UnixMilli() || !strings.HasPrefix(c.Challenge, account.SignPrefix) {
		t.Fatalf("challenge %+v", c)
	}
	if c2 := e.challenge(pk); c2.ChallengeID == c.ChallengeID {
		t.Fatal("two challenges share an id")
	}
	if n := len(e.allQueued()); n != 0 {
		t.Fatalf("issuing a challenge queued %d commands; it is memory only", n)
	}
}

func TestAccounts1018M1b_GoodSignatureQueuesProofAndRedeems(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	pk, priv := m1bKey(1)
	e.addNode(pk, "Anna T-Echo", "companion", false)
	c := e.challenge(pk)
	w := e.signed(c.ChallengeID, m1bSign(priv, c.Challenge))
	if w.Code != http.StatusAccepted {
		t.Fatalf("signed: %d %s", w.Code, w.Body)
	}
	var got AccountSignedLoginResponse
	json.Unmarshal(w.Body.Bytes(), &got)
	if !account.ValidRedeemSecret(got.RedeemSecret) || got.ExpiresAt != c.ExpiresAt || got.RequestID == "" {
		t.Fatalf("response %+v", got)
	}
	if sessionCookie(w) != nil {
		t.Fatal("a session is only handed out by the redeem, after the ingestor stored the proof")
	}
	cmds := e.allQueued()
	if len(cmds) != 1 {
		t.Fatalf("queued %+v", cmds)
	}
	cmd := cmds[0]
	if cmd.Op != account.OpLoginSigned || cmd.RequestID != got.RequestID || cmd.PubKey != pk || cmd.Challenge != c.Challenge ||
		cmd.RedeemHash != account.HashRedeemSecret(got.RedeemSecret) || cmd.AccountID != "" || cmd.Validate() != nil {
		t.Fatalf("queued %+v", cmd)
	}
	raw, _ := json.Marshal(cmd)
	if strings.Contains(string(raw), got.RedeemSecret) {
		t.Fatal("the redeem secret must never reach the queue")
	}
	// The ingestor stores the proven sign-in (test fixture: the row
	// proveLogin and the signed insert both write); the redeem is M1's.
	e.addProvenSignIn(got.RequestID, pk, got.RedeemSecret)
	r := e.redeem(got.RequestID, got.RedeemSecret)
	if r.Code != http.StatusOK || sessionCookie(r) == nil {
		t.Fatalf("redeem: %d %s", r.Code, r.Body)
	}
	if r := e.redeem(got.RequestID, got.RedeemSecret); r.Code != http.StatusUnauthorized {
		t.Fatalf("second redeem: %d", r.Code)
	}
}

// addProvenSignIn writes, as the ingestor would, an account for pk and the
// proven sign-in id with secret's hash.
func (e *acc1018Env) addProvenSignIn(id, pk, secret string) {
	e.t.Helper()
	c := e.srv.db.conn
	ms := e.now.UnixMilli()
	if _, err := c.Exec(`INSERT OR IGNORE INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, ?, ?)`,
		accAID, pk, ms, ms); err != nil {
		e.t.Fatal(err)
	}
	if _, err := c.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, redeem_hash, status, created_at, expires_at, proven_at, proven_gen)
		VALUES (?, 'login', ?, ?, 'signed', ?, 'proven', ?, ?, ?, 1)`, id, accAID, pk, account.HashRedeemSecret(secret), ms, ms+60000, ms); err != nil {
		e.t.Fatal(err)
	}
}

// The refusals: wrong key, replayed, expired, wrong domain prefix. Each is
// the same 401 and queues nothing.
func TestAccounts1018M1b_RefusedSignatures(t *testing.T) {
	pk, priv := m1bKey(1)
	_, otherPriv := m1bKey(2)
	for name, tc := range map[string]struct {
		sign func(c AccountChallengeResponse) string
		wait time.Duration
	}{
		"wrong key": {sign: func(c AccountChallengeResponse) string { return m1bSign(otherPriv, c.Challenge) }},
		"wrong domain prefix": {sign: func(c AccountChallengeResponse) string {
			return m1bSign(priv, strings.Replace(c.Challenge, account.SignPrefix, "XXLOGIN1\n", 1))
		}},
		"no prefix": {sign: func(c AccountChallengeResponse) string {
			return m1bSign(priv, strings.TrimPrefix(c.Challenge, account.SignPrefix))
		}},
		"another challenge's bytes": {sign: func(c AccountChallengeResponse) string {
			return m1bSign(priv, account.SignChallengeMessage(pk, strings.Repeat("0", 32), c.ExpiresAt))
		}},
		"expired": {sign: func(c AccountChallengeResponse) string { return m1bSign(priv, c.Challenge) },
			wait: account.SignChallengeTTL + time.Millisecond},
	} {
		t.Run(name, func(t *testing.T) {
			e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
			e.addNode(pk, "Anna", "companion", false)
			c := e.challenge(pk)
			e.now = e.now.Add(tc.wait)
			w := e.signed(c.ChallengeID, tc.sign(c))
			if w.Code != http.StatusUnauthorized || !strings.Contains(w.Body.String(), "signature") {
				t.Fatalf("%d %s, want 401", w.Code, w.Body)
			}
			if n := len(e.allQueued()); n != 0 {
				t.Fatalf("%d commands queued", n)
			}
		})
	}
	// At the last moment it is still good.
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.addNode(pk, "Anna", "companion", false)
	c := e.challenge(pk)
	e.now = e.now.Add(account.SignChallengeTTL)
	if w := e.signed(c.ChallengeID, m1bSign(priv, c.Challenge)); w.Code != http.StatusAccepted {
		t.Fatalf("at the expiry: %d %s", w.Code, w.Body)
	}
}

// A challenge is used once: a replay of a good signature, and a good one
// after a failed attempt, are refused.
func TestAccounts1018M1b_ChallengeSingleUse(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.LoginsPerMinutePerIP = 1000 }))
	pk, priv := m1bKey(1)
	_, otherPriv := m1bKey(2)
	e.addNode(pk, "Anna", "companion", false)
	c := e.challenge(pk)
	sig := m1bSign(priv, c.Challenge)
	if w := e.signed(c.ChallengeID, sig); w.Code != http.StatusAccepted {
		t.Fatalf("first: %d %s", w.Code, w.Body)
	}
	if w := e.signed(c.ChallengeID, sig); w.Code != http.StatusUnauthorized {
		t.Fatalf("replayed: %d %s", w.Code, w.Body)
	}
	c2 := e.challenge(pk)
	if w := e.signed(c2.ChallengeID, m1bSign(otherPriv, c2.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("wrong key: %d", w.Code)
	}
	if w := e.signed(c2.ChallengeID, m1bSign(priv, c2.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("a good signature after a failed attempt: %d", w.Code)
	}
	if w := e.signed(strings.Repeat("ab", 16), sig); w.Code != http.StatusUnauthorized {
		t.Fatalf("unknown challenge: %d", w.Code)
	}
	if n := len(e.allQueued()); n != 1 {
		t.Fatalf("%d commands queued, want 1", n)
	}
	// The server forgets every challenge on a restart: nothing to replay.
	c3 := e.challenge(pk)
	e.svc.challenges = nil
	if w := e.signed(c3.ChallengeID, m1bSign(priv, c3.Challenge)); w.Code != http.StatusUnauthorized {
		t.Fatalf("after a restart: %d", w.Code)
	}
}

// Owner decisions 2 and 10, as in M1: only a known companion; a
// blacklisted key is refused like an unknown node, at the challenge and
// again at the signature.
func TestAccounts1018M1b_UnknownOrBlacklistedCompanion(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	pk, priv := m1bKey(1)
	repeater, _ := m1bKey(3)
	unknown, _ := m1bKey(4)
	blacklisted, _ := m1bKey(5)
	e.addNode(pk, "Anna", "companion", false)
	e.addNode(repeater, "Roof", "repeater", true)
	e.addNode(blacklisted, "Bo", "companion", false)
	e.srv.cfg.SetNodeBlacklist([]string{blacklisted})
	ref := e.req("POST", "/api/account/login", `{"pubkey":"`+unknown+`"}`) // M1's refusal
	if ref.Code != http.StatusNotFound {
		t.Fatalf("M1 unknown: %d", ref.Code)
	}
	for name, k := range map[string]string{"unknown": unknown, "repeater": repeater, "blacklisted": blacklisted} {
		w := e.req("POST", "/api/account/login/challenge", `{"pubkey":"`+k+`"}`)
		if w.Code != ref.Code || w.Body.String() != ref.Body.String() {
			t.Errorf("%s: %d %s, want M1's %d %s", name, w.Code, w.Body, ref.Code, ref.Body)
		}
	}
	// Blacklisted after the challenge was issued.
	c := e.challenge(pk)
	e.srv.cfg.SetNodeBlacklist([]string{blacklisted, pk})
	w := e.signed(c.ChallengeID, m1bSign(priv, c.Challenge))
	if w.Code != ref.Code || w.Body.String() != ref.Body.String() {
		t.Fatalf("blacklisted before the signature came back: %d %s", w.Code, w.Body)
	}
	if n := len(e.allQueued()); n != 0 {
		t.Fatalf("%d commands queued", n)
	}
}

// The gate, the CSRF guard and the missing key behave as M1's sign-in.
func TestAccounts1018M1b_GateCSRFAndKey(t *testing.T) {
	pk, _ := m1bKey(1)
	body := `{"pubkey":"` + pk + `"}`
	off := newAcc1018Env(t, accountAdminKey, &account.Config{})
	off.addNode(pk, "Anna", "companion", false)
	if w := off.req("POST", "/api/account/login/challenge", body); w.Code != http.StatusForbidden {
		t.Fatalf("off: %d", w.Code)
	}
	if w := off.signed(strings.Repeat("ab", 16), strings.Repeat("0", 128)); w.Code != http.StatusForbidden {
		t.Fatalf("off, signed: %d", w.Code)
	}
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.addNode(pk, "Anna", "companion", false)
	cross := func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }
	if w := e.req("POST", "/api/account/login/challenge", body, cross); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site challenge: %d", w.Code)
	}
	c := e.challenge(pk)
	if w := e.req("POST", "/api/account/login/signed", `{"challengeId":"`+c.ChallengeID+`","signature":"`+strings.Repeat("0", 128)+`"}`, cross); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site signed: %d", w.Code)
	}
	for name, b := range map[string]string{
		"bad id":         `{"challengeId":"xyz","signature":"` + strings.Repeat("0", 128) + `"}`,
		"short sig":      `{"challengeId":"` + c.ChallengeID + `","signature":"00"}`,
		"unknown field":  `{"challengeId":"` + c.ChallengeID + `","signature":"` + strings.Repeat("0", 128) + `","pubkey":"` + pk + `"}`,
		"not an object":  `[]`,
		"upper-case sig": `{"challengeId":"` + c.ChallengeID + `","signature":"` + strings.Repeat("A", 128) + `"}`,
	} {
		if w := e.req("POST", "/api/account/login/signed", b); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d, want 400", name, w.Code)
		}
	}
	if w := e.req("POST", "/api/account/login/challenge", `{"pubkey":"nope"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("bad key: %d", w.Code)
	}
	nokey := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	nokey.svc.readKey = func() ([]byte, error) { return nil, account.ErrNoKey }
	nokey.addNode(pk, "Anna", "companion", false)
	if w := nokey.req("POST", "/api/account/login/challenge", body); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("no key: %d", w.Code)
	}
}

// The challenge is charged to the same sign-in windows as a code: the
// global loginsPerHour is shared, and a full challenge table is a 503 that
// gives the charge back.
func TestAccounts1018M1b_RateLimitsAndBound(t *testing.T) {
	pk, _ := m1bKey(1)
	body := `{"pubkey":"` + pk + `"}`
	e := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.LoginsPerHour = 2; c.LoginsPerMinutePerIP = 1000 }))
	e.addNode(pk, "Anna", "companion", false)
	if w := e.req("POST", "/api/account/login", body); w.Code != http.StatusAccepted {
		t.Fatalf("code sign-in: %d", w.Code)
	}
	e.challenge(pk)
	w := e.req("POST", "/api/account/login/challenge", body)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("third sign-in of the hour: %d %s", w.Code, w.Body)
	}

	ip := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.LoginsPerMinutePerIP = 1 }))
	ip.addNode(pk, "Anna", "companion", false)
	from := func(r *http.Request) { r.RemoteAddr = "203.0.113.9:4000" }
	if w := ip.req("POST", "/api/account/login/challenge", body, from); w.Code != http.StatusOK {
		t.Fatalf("per-IP first: %d", w.Code)
	}
	if w := ip.req("POST", "/api/account/login/challenge", body, from); w.Code != http.StatusTooManyRequests {
		t.Fatalf("per-IP second: %d", w.Code)
	}

	full := newAcc1018Env(t, accountAdminKey, accountsOn(func(c *account.Config) { c.MaxPendingLogins = 2; c.LoginsPerHour = 3; c.LoginsPerMinutePerIP = 1000 }))
	full.addNode(pk, "Anna", "companion", false)
	full.challenge(pk)
	full.challenge(pk)
	if w := full.req("POST", "/api/account/login/challenge", body); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("table full: %d", w.Code)
	}
	// Expired challenges make room, and the refused one gave its charge back.
	full.now = full.now.Add(account.SignChallengeTTL + time.Second)
	if w := full.req("POST", "/api/account/login/challenge", body); w.Code != http.StatusOK {
		t.Fatalf("after expiry: %d %s", w.Code, w.Body)
	}
	if n := len(full.svc.challenges); n != 1 {
		t.Fatalf("%d challenges held, want 1 (the expired ones swept)", n)
	}
}

// The new response types carry no account id, no contact and no other
// companion's key.
func TestAccounts1018M1b_ResponsesCarryNoAccountOrContact(t *testing.T) {
	for _, v := range []interface{}{AccountChallengeResponse{}, AccountSignedLoginResponse{}} {
		tp := reflect.TypeOf(v)
		for i := 0; i < tp.NumField(); i++ {
			tag := strings.ToLower(tp.Field(i).Tag.Get("json"))
			if strings.Contains(tag, "contact") || strings.HasPrefix(tag, "identitypubkey") || strings.HasPrefix(tag, "accountid") {
				t.Errorf("%s.%s (%s) must not be served", tp.Name(), tp.Field(i).Name, tag)
			}
		}
	}
}

func BenchmarkAccounts1018M1b_VerifySignedChallenge(b *testing.B) {
	pk, priv := m1bKey(1)
	_, msg, _ := account.NewSignChallenge(pk, 1)
	sig := m1bSign(priv, msg)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if !account.VerifySignedChallenge(pk, msg, sig) {
			b.Fatal("refused")
		}
	}
}
