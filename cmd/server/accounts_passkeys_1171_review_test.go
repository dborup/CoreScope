package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1171 review round — regression tests for the review's findings: the
// registration challenge's account and generation binding (F1), the bound
// on the challenge map, user verification read from this assertion (F2),
// no display name sent to the passkey's provider (F3), a refused sign-in
// keeps the credential's daily use slot (F5), and passkey sign-in options
// on their own window (O1).

// F1: account B cannot register with account A's challenge.
func TestPasskeys1171_RegisterChallengeBoundToAccount(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	tokA := e.signedIn(pk789("a"))
	aidB := strings.Repeat("7b", 16)
	seedAccount1129(t, e.srv.db.conn, aidB, pk789("c"), nil, e.now.UnixMilli())
	claims, err := account.NewClaims(aidB, identityIDOf(aidB), 1, e.now.UnixMilli(), e.now.UnixMilli(), e.svc.limits)
	if err != nil {
		t.Fatal(err)
	}
	tokB, err := account.SignSession(accKey, claims)
	if err != nil {
		t.Fatal(err)
	}
	oA, w := e.options("/api/account/passkeys/register/options", tokA)
	if w.Code != http.StatusOK {
		t.Fatalf("options: %d %s", w.Code, w.Body)
	}
	w = e.post("/api/account/passkeys/register", tokB, map[string]interface{}{"challengeId": oA.ChallengeID, "name": "X",
		"credential": newSoftAuth(t, 0).attest(oA, pkOrigin, pkRPID, afUP|afUV)})
	if w.Code != http.StatusBadRequest {
		t.Errorf("B registered with A's challenge: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpPasskeyAdd)); n != 0 {
		t.Errorf("%d passkey-adds queued", n)
	}
}

// F1: a challenge from an ended session generation cannot register, even
// from a fresh session of the same account.
func TestPasskeys1171_RegisterChallengeBoundToGeneration(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	tok := e.signedIn(pk789("a"))
	o, w := e.options("/api/account/passkeys/register/options", tok)
	if w.Code != http.StatusOK {
		t.Fatalf("options: %d %s", w.Code, w.Body)
	}
	// Sign out everywhere, as the ingestor applies it.
	if _, err := e.srv.db.conn.Exec(`UPDATE accounts SET session_gen = session_gen + 1 WHERE account_id = ?`, accAID); err != nil {
		t.Fatal(err)
	}
	claims, err := account.NewClaims(accAID, identityIDOf(accAID), 2, e.now.UnixMilli(), e.now.UnixMilli(), e.svc.limits)
	if err != nil {
		t.Fatal(err)
	}
	tok2, err := account.SignSession(accKey, claims)
	if err != nil {
		t.Fatal(err)
	}
	w = e.post("/api/account/passkeys/register", tok2, map[string]interface{}{"challengeId": o.ChallengeID, "name": "X",
		"credential": newSoftAuth(t, 0).attest(o, pkOrigin, pkRPID, afUP|afUV)})
	if w.Code != http.StatusBadRequest {
		t.Errorf("an older generation's challenge registered: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpPasskeyAdd)); n != 0 {
		t.Errorf("%d passkey-adds queued", n)
	}
	// The same flow under the current generation works (the test is sound).
	e.register(newSoftAuth(t, 0), tok2)
}

// The challenge map holds at most maxPendingLogins live ceremonies.
func TestPasskeys1171_ChallengeMapBound(t *testing.T) {
	e := newPasskeyEnv(t, func(c *account.Config) { c.MaxPendingLogins = 20; c.LoginsPerHour = 1000 })
	ok, full := 0, 0
	for i := 0; i < 60; i++ {
		switch _, w := e.options("/api/account/passkeys/login/options", ""); w.Code {
		case http.StatusOK:
			ok++
		case http.StatusServiceUnavailable:
			full++
		default:
			t.Fatalf("options %d: %d", i, w.Code)
		}
	}
	if ok != 20 || full != 40 || len(e.svc.passkeyChallenges) != 20 {
		t.Errorf("ok %d, full %d, held %d; want 20, 40, 20", ok, full, len(e.svc.passkeyChallenges))
	}
	// Expired ones make room again.
	e.now = e.now.Add(passkeyChallengeTTL + time.Millisecond)
	if _, w := e.options("/api/account/passkeys/login/options", ""); w.Code != http.StatusOK {
		t.Errorf("after expiry: %d", w.Code)
	}
}

// F2: user verification is read from this assertion's authenticator data,
// never from the stored credential's flag.
func TestPasskeys1171_UserVerifiedFromThisAssertion(t *testing.T) {
	stored := &webauthn.Credential{Flags: webauthn.CredentialFlags{UserPresent: true, UserVerified: true}}
	noUV := &protocol.ParsedCredentialAssertionData{}
	noUV.Response.AuthenticatorData.Flags = protocol.FlagUserPresent
	if passkeyAssertionOK(noUV, stored) {
		t.Error("an assertion with UV=0 passed because the stored credential had UV=1")
	}
	uv := &protocol.ParsedCredentialAssertionData{}
	uv.Response.AuthenticatorData.Flags = protocol.FlagUserPresent | protocol.FlagUserVerified
	if !passkeyAssertionOK(uv, stored) {
		t.Error("an assertion with UV=1 was refused")
	}
	clone := *stored
	clone.Authenticator.CloneWarning = true
	if passkeyAssertionOK(uv, &clone) || passkeyAssertionOK(uv, nil) {
		t.Error("a clone warning or no credential passed")
	}

	// End to end: a passkey registered with UV=1, then an assertion without UV.
	e := newPasskeyEnv(t, nil)
	tok := e.signedIn(pk789("a"))
	sa := newSoftAuth(t, 0)
	e.register(sa, tok)
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP); w.Code != http.StatusUnauthorized || sessionCookie(w) != nil {
		t.Errorf("UV=0 assertion on a UV=1 passkey: %d", w.Code)
	}
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Errorf("UV=1 assertion: %d %s", w.Code, w.Body)
	}
}

// F3: the account's display name never reaches the passkey's provider; the
// user is "<site> account, added <date>".
func TestPasskeys1171_DisplayNameNeverInCreationOptions(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	tok := e.signedIn(pk789("a"))
	if _, err := e.srv.db.conn.Exec(`UPDATE accounts SET display_name = 'Anna Secretname' WHERE account_id = ?`, accAID); err != nil {
		t.Fatal(err)
	}
	var acct AccountResponse
	json.Unmarshal(e.req("GET", "/api/account", "", withCookie(tok)).Body.Bytes(), &acct)
	if acct.DisplayName != "Anna Secretname" {
		t.Fatalf("fixture: display name %q", acct.DisplayName)
	}
	_, w := e.options("/api/account/passkeys/register/options", tok)
	if w.Code != http.StatusOK {
		t.Fatalf("options: %d %s", w.Code, w.Body)
	}
	body := w.Body.String()
	if strings.Contains(body, "Secretname") || strings.Contains(body, "Anna") {
		t.Errorf("the display name or companion name reached the creation options: %s", body)
	}
	var o struct {
		PublicKey struct {
			User struct {
				Name        string `json:"name"`
				DisplayName string `json:"displayName"`
			} `json:"user"`
		} `json:"publicKey"`
	}
	json.Unmarshal(w.Body.Bytes(), &o)
	want := "Scope account, added " + e.now.UTC().Format("2006-01-02")
	if o.PublicKey.User.Name != want || o.PublicKey.User.DisplayName != want {
		t.Errorf("user %+v, want %q", o.PublicKey.User, want)
	}
}

// F5: a sign-in refused after the assertion verified (every companion
// blacklisted) does not use up the credential's daily passkey-used slot.
func TestPasskeys1171_RefusedSignInKeepsUseSlot(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	pk := pk789("a")
	tok := e.signedIn(pk)
	sa := newSoftAuth(t, 3)
	e.register(sa, tok)
	e.srv.cfg.SetNodeBlacklist([]string{pk})
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusUnauthorized {
		t.Fatalf("blacklisted: %d", w.Code)
	}
	if n := len(e.queuedOps(account.OpPasskeyUsed)); n != 0 {
		t.Fatalf("a refused sign-in queued %d passkey-used", n)
	}
	e.srv.cfg.SetNodeBlacklist(nil)
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Fatalf("sign-in: %d %s", w.Code, w.Body)
	}
	used := e.queuedOps(account.OpPasskeyUsed)
	if len(used) != 1 || used[0].SignCount == nil || *used[0].SignCount != 5 {
		t.Errorf("the first successful sign-in's use was not queued: %+v", used)
	}
}

// O1: passkey sign-in options have their own window, so a client spending
// it cannot block code or companion sign-ins (and code sign-ins spending
// loginsPerHour do not block passkey options).
func TestPasskeys1171_LoginOptionsOwnWindow(t *testing.T) {
	e := newPasskeyEnv(t, func(c *account.Config) { c.LoginsPerHour = 2 })
	for i := 0; i < 2; i++ {
		if _, w := e.options("/api/account/passkeys/login/options", ""); w.Code != http.StatusOK {
			t.Fatalf("options %d: %d", i, w.Code)
		}
	}
	if _, w := e.options("/api/account/passkeys/login/options", ""); w.Code != http.StatusTooManyRequests {
		t.Errorf("past the passkey options window: %d", w.Code)
	}
	pk := pk789("a")
	e.addNode(pk, "Anna", "companion", false)
	if w := e.req("POST", "/api/account/login", `{"pubkey":"`+pk+`"}`); w.Code == http.StatusTooManyRequests {
		t.Errorf("passkey options spent the code sign-in window: %d", w.Code)
	}
	// And the other way round.
	e2 := newPasskeyEnv(t, func(c *account.Config) { c.LoginsPerHour = 1 })
	e2.addNode(pk, "Anna", "companion", false)
	if w := e2.req("POST", "/api/account/login", `{"pubkey":"`+pk+`"}`); w.Code == http.StatusTooManyRequests {
		t.Fatalf("code sign-in: %d", w.Code)
	}
	if _, w := e2.options("/api/account/passkeys/login/options", ""); w.Code != http.StatusOK {
		t.Errorf("code sign-ins spent the passkey options window: %d", w.Code)
	}
}
