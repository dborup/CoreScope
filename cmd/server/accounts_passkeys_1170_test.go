package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/protocol/webauthncbor"
	"github.com/go-webauthn/webauthn/protocol/webauthncose"
	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1170 M1 — passkeys, the read-only server side. A software authenticator
// (P-256, "none" attestation, built byte by byte to the WebAuthn spec) runs
// both ceremonies against the real handlers; the ingestor's part (storing a
// queued passkey-add) is played by a test fixture insert.

const (
	pkOrigin = "https://scope.example"
	pkRPID   = "scope.example"
)

// Authenticator data flags (WebAuthn §6.1).
const (
	afUP byte = 0x01
	afUV byte = 0x04
	afBE byte = 0x08
	afBS byte = 0x10
	afAT byte = 0x40
)

type softAuth struct {
	t      *testing.T
	priv   *ecdsa.PrivateKey
	credID []byte
	handle []byte // the user handle the authenticator stored
	count  uint32 // the next counter; 0 stays 0 (a synced passkey)
	extra  byte   // BE/BS
}

func newSoftAuth(t *testing.T, count uint32) *softAuth {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	id := make([]byte, 32)
	rand.Read(id)
	return &softAuth{t: t, priv: priv, credID: id, count: count}
}

func (sa *softAuth) authData(rpID string, flags byte, attested bool) []byte {
	h := sha256.Sum256([]byte(rpID))
	out := append([]byte{}, h[:]...)
	out = append(out, flags|sa.extra)
	var c [4]byte
	binary.BigEndian.PutUint32(c[:], sa.count)
	out = append(out, c[:]...)
	if attested {
		out = append(out, make([]byte, 16)...) // AAGUID: none
		var l [2]byte
		binary.BigEndian.PutUint16(l[:], uint16(len(sa.credID)))
		out = append(out, l[:]...)
		out = append(out, sa.credID...)
		x, y := make([]byte, 32), make([]byte, 32)
		sa.priv.PublicKey.X.FillBytes(x)
		sa.priv.PublicKey.Y.FillBytes(y)
		key, err := webauthncbor.Marshal(webauthncose.EC2PublicKeyData{
			PublicKeyData: webauthncose.PublicKeyData{KeyType: int64(webauthncose.EllipticKey), Algorithm: int64(webauthncose.AlgES256)},
			Curve:         1, XCoord: x, YCoord: y})
		if err != nil {
			sa.t.Fatal(err)
		}
		out = append(out, key...)
	}
	return out
}

func clientData(typ, challenge, origin string) []byte {
	b, _ := json.Marshal(map[string]interface{}{"type": typ, "challenge": challenge, "origin": origin, "crossOrigin": false})
	return b
}

var enc = base64.RawURLEncoding.EncodeToString

// options is an options answer: the challenge id and the fields we use.
type pkOptions struct {
	ChallengeID string `json:"challengeId"`
	PublicKey   struct {
		Challenge string `json:"challenge"`
		RPID      string `json:"rpId"`
		RP        struct {
			ID string `json:"id"`
		} `json:"rp"`
		User struct {
			ID string `json:"id"`
		} `json:"user"`
		ExcludeCredentials []struct {
			ID string `json:"id"`
		} `json:"excludeCredentials"`
		AuthenticatorSelection struct {
			ResidentKey      string `json:"residentKey"`
			UserVerification string `json:"userVerification"`
		} `json:"authenticatorSelection"`
		UserVerification string `json:"userVerification"`
		Attestation      string `json:"attestation"`
	} `json:"publicKey"`
}

// attest answers creation options as a browser would: origin and rpID are
// what the authenticator and the browser put in; flags the UP/UV bits.
func (sa *softAuth) attest(o pkOptions, origin, rpID string, flags byte) json.RawMessage {
	sa.t.Helper()
	handle, err := base64.RawURLEncoding.DecodeString(o.PublicKey.User.ID)
	if err != nil {
		sa.t.Fatal(err)
	}
	sa.handle = handle
	ao, err := webauthncbor.Marshal(map[string]interface{}{"fmt": "none", "attStmt": map[string]interface{}{}, "authData": sa.authData(rpID, flags|afAT, true)})
	if err != nil {
		sa.t.Fatal(err)
	}
	b, _ := json.Marshal(map[string]interface{}{"id": enc(sa.credID), "rawId": enc(sa.credID), "type": "public-key",
		"response":               map[string]string{"clientDataJSON": enc(clientData("webauthn.create", o.PublicKey.Challenge, origin)), "attestationObject": enc(ao)},
		"clientExtensionResults": map[string]interface{}{}})
	return b
}

// assert answers request options; the counter advances unless it is 0.
func (sa *softAuth) assert(o pkOptions, origin, rpID string, flags byte) json.RawMessage {
	sa.t.Helper()
	if sa.count != 0 {
		sa.count++
	}
	ad := sa.authData(rpID, flags, false)
	cd := clientData("webauthn.get", o.PublicKey.Challenge, origin)
	h := sha256.Sum256(cd)
	digest := sha256.Sum256(append(append([]byte{}, ad...), h[:]...))
	sig, err := ecdsa.SignASN1(rand.Reader, sa.priv, digest[:])
	if err != nil {
		sa.t.Fatal(err)
	}
	b, _ := json.Marshal(map[string]interface{}{"id": enc(sa.credID), "rawId": enc(sa.credID), "type": "public-key",
		"response": map[string]string{"clientDataJSON": enc(cd), "authenticatorData": enc(ad), "signature": enc(sig),
			"userHandle": enc(sa.handle)},
		"clientExtensionResults": map[string]interface{}{}})
	return b
}

// newPasskeyEnv is the #1018 rig with passkeys on and publicBaseUrl set.
func newPasskeyEnv(t *testing.T, mod func(*account.Config)) *acc1018Env {
	t.Helper()
	ac := accountsOn(func(c *account.Config) {
		on := true
		c.Passkeys = &account.PasskeysConfig{Enabled: &on}
		c.LoginsPerMinutePerIP = 1000 // the tests sign in many times from one address
		if mod != nil {
			mod(c)
		}
	})
	e := newAcc1018Env(t, accountAdminKey, ac)
	e.srv.cfg.Branding = map[string]interface{}{"publicBaseUrl": pkOrigin + "/", "siteName": "Scope"}
	e.rebuild()
	return e
}

// rebuild makes the account service again from the server's config.
func (e *acc1018Env) rebuild() {
	e.svc = newAccountService(e.srv.cfg, e.srv.db.conn, filepath.Join(e.t.TempDir(), "meshcore.db"))
	e.svc.now = func() time.Time { return e.now }
	e.svc.readKey = func() ([]byte, error) { return accKey, nil }
	e.srv.accounts = e.svc
}

func (e *acc1018Env) options(path, tok string) (pkOptions, *httptest.ResponseRecorder) {
	e.t.Helper()
	var mods []func(*http.Request)
	if tok != "" {
		mods = append(mods, withCookie(tok))
	}
	w := e.req("POST", path, `{}`, mods...)
	var o pkOptions
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &o); err != nil {
			e.t.Fatal(err)
		}
	}
	return o, w
}

func (e *acc1018Env) post(path, tok string, body interface{}) *httptest.ResponseRecorder {
	b, _ := json.Marshal(body)
	var mods []func(*http.Request)
	if tok != "" {
		mods = append(mods, withCookie(tok))
	}
	return e.req("POST", path, string(b), mods...)
}

// storeQueued plays the ingestor for the queued passkey-adds: it stores
// them (test fixture; the server never writes) and empties the queue.
func (e *acc1018Env) storeQueued() int {
	e.t.Helper()
	n := 0
	for _, c := range e.allQueued() {
		if c.Op != account.OpPasskeyAdd {
			continue
		}
		p := c.Passkey
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_passkeys (credential_id, account_id, user_handle, public_key, sign_count, flags, name, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, p.CredentialID, c.AccountID, p.UserHandle, p.PublicKey, p.SignCount, p.Flags, p.Name, e.now.UnixMilli()); err != nil {
			e.t.Fatal(err)
		}
		n++
	}
	e.drain()
	return n
}

func (e *acc1018Env) drain() {
	e.t.Helper()
	raw, err := e.svc.queue.PendingValues()
	if err != nil {
		e.t.Fatal(err)
	}
	for _, rc := range raw {
		if err := e.svc.queue.CompleteValue(rc.RequestID, account.Result{RequestID: rc.RequestID, Status: account.RequestDone}); err != nil {
			e.t.Fatal(err)
		}
	}
}

// register adds sa to the account of session tok and stores it.
func (e *acc1018Env) register(sa *softAuth, tok string) {
	e.t.Helper()
	o, w := e.options("/api/account/passkeys/register/options", tok)
	if w.Code != http.StatusOK {
		e.t.Fatalf("register options: %d %s", w.Code, w.Body)
	}
	w = e.post("/api/account/passkeys/register", tok, map[string]interface{}{"challengeId": o.ChallengeID, "name": "Phone",
		"credential": sa.attest(o, pkOrigin, pkRPID, afUP|afUV)})
	if w.Code != http.StatusAccepted {
		e.t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	if n := e.storeQueued(); n != 1 {
		e.t.Fatalf("%d passkey-adds queued", n)
	}
}

// passkeySignIn runs a passkey sign-in; mod may change the assertion.
func (e *acc1018Env) passkeySignIn(sa *softAuth, origin, rpID string, flags byte) *httptest.ResponseRecorder {
	e.t.Helper()
	o, w := e.options("/api/account/passkeys/login/options", "")
	if w.Code != http.StatusOK {
		e.t.Fatalf("login options: %d %s", w.Code, w.Body)
	}
	return e.post("/api/account/passkeys/login", "", map[string]interface{}{"challengeId": o.ChallengeID, "credential": sa.assert(o, origin, rpID, flags)})
}

func (e *acc1018Env) queuedOps(op string) []account.Command {
	var out []account.Command
	for _, c := range e.allQueued() {
		if c.Op == op {
			out = append(out, c)
		}
	}
	return out
}

func TestPasskeys1170_RegisterThenSignIn(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	pk := pk789("a")
	tok := e.signedIn(pk)
	var cfg map[string]interface{}
	json.Unmarshal(e.req("GET", "/api/account/config", "").Body.Bytes(), &cfg)
	if cfg["passkeys"] != true {
		t.Fatalf("config: %v", cfg)
	}

	o, w := e.options("/api/account/passkeys/register/options", tok)
	if w.Code != http.StatusOK {
		t.Fatalf("options: %d %s", w.Code, w.Body)
	}
	if o.PublicKey.RP.ID != pkRPID || o.PublicKey.AuthenticatorSelection.UserVerification != "required" ||
		o.PublicKey.AuthenticatorSelection.ResidentKey != "required" || (o.PublicKey.Attestation != "" && o.PublicKey.Attestation != "none") {
		t.Errorf("creation options: %+v", o.PublicKey)
	}
	handle, _ := base64.RawURLEncoding.DecodeString(o.PublicKey.User.ID)
	if !account.ValidUserHandle(string(handle)) || string(handle) == accAID {
		t.Errorf("user handle %q: random hex, never the account id", handle)
	}
	sa := newSoftAuth(t, 1)
	w = e.post("/api/account/passkeys/register", tok, map[string]interface{}{"challengeId": o.ChallengeID, "name": "  Anna's phone ",
		"credential": sa.attest(o, pkOrigin, pkRPID, afUP|afUV)})
	if w.Code != http.StatusAccepted {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	adds := e.queuedOps(account.OpPasskeyAdd)
	if len(adds) != 1 {
		t.Fatalf("queued %v", e.allQueued())
	}
	c := adds[0]
	if c.AccountID != accAID || c.Gen != 1 || c.Passkey.Name != "Anna's phone" || c.Passkey.CredentialID != enc(sa.credID) ||
		c.Passkey.UserHandle != string(handle) || c.Passkey.SignCount != 1 || c.Passkey.PublicKey == "" {
		t.Errorf("passkey-add %+v %+v", c, c.Passkey)
	}
	e.storeQueued()

	// The account lists it.
	var acc AccountResponse
	json.Unmarshal(e.req("GET", "/api/account", "", withCookie(tok)).Body.Bytes(), &acc)
	if len(acc.Passkeys) != 1 || acc.Passkeys[0].ID != enc(sa.credID) || acc.Passkeys[0].Name != "Anna's phone" ||
		acc.Passkeys[0].LastUsedAt != 0 || acc.Limits.MaxPasskeys != account.MaxPasskeys {
		t.Errorf("account passkeys %+v limits %+v", acc.Passkeys, acc.Limits)
	}

	// A second registration excludes the first and keeps the handle.
	o2, _ := e.options("/api/account/passkeys/register/options", tok)
	if h2, _ := base64.RawURLEncoding.DecodeString(o2.PublicKey.User.ID); string(h2) != string(handle) ||
		len(o2.PublicKey.ExcludeCredentials) != 1 || o2.PublicKey.ExcludeCredentials[0].ID != enc(sa.credID) {
		t.Errorf("second options: %+v", o2.PublicKey)
	}

	// Signed out: sign in with the passkey alone.
	lo, w := e.options("/api/account/passkeys/login/options", "")
	if w.Code != http.StatusOK || lo.PublicKey.RPID != pkRPID || lo.PublicKey.UserVerification != "required" {
		t.Fatalf("login options: %d %s", w.Code, w.Body)
	}
	w = e.post("/api/account/passkeys/login", "", map[string]interface{}{"challengeId": lo.ChallengeID, "credential": sa.assert(lo, pkOrigin, pkRPID, afUP|afUV)})
	cookie := sessionCookie(w)
	if w.Code != http.StatusOK || cookie == nil || !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("login: %d %s %+v", w.Code, w.Body, cookie)
	}
	var who AccountSessionResponse
	json.Unmarshal(w.Body.Bytes(), &who)
	if who.IdentityPrefix != pk[:identityPrefixLen] || who.IdentityName != "Anna T-Echo" {
		t.Errorf("session names %+v", who)
	}
	claims, err := account.VerifySession(accKey, cookie.Value, e.now.UnixMilli(), e.svc.limits.SessionMax.Milliseconds())
	if err != nil || claims.AccountID != accAID || claims.IdentityID != identityIDOf(accAID) || claims.AuthAt != e.now.UnixMilli() {
		t.Fatalf("token %+v %v", claims, err)
	}
	if w := e.req("GET", "/api/account", "", withCookie(cookie.Value)); w.Code != http.StatusOK {
		t.Fatalf("the passkey session does not work: %d", w.Code)
	}

	// One passkey-used per credential per day, not one per sign-in.
	used := e.queuedOps(account.OpPasskeyUsed)
	if len(used) != 1 || used[0].CredentialID != enc(sa.credID) || *used[0].SignCount != 2 || used[0].AccountID != accAID || used[0].Gen != 1 {
		t.Fatalf("passkey-used %+v", used)
	}
	e.now = e.now.Add(time.Hour)
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Fatalf("second login: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpPasskeyUsed)); n != 1 {
		t.Errorf("%d passkey-used after two sign-ins within a day", n)
	}
	e.now = e.now.Add(account.PasskeyUseInterval)
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Fatalf("next-day login: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpPasskeyUsed)); n != 2 {
		t.Errorf("%d passkey-used after a day", n)
	}
}

func TestPasskeys1170_RefusedCeremonies(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	tok := e.signedIn(pk789("a"))
	register := func(origin, rpID string, flags byte) int {
		o, _ := e.options("/api/account/passkeys/register/options", tok)
		return e.post("/api/account/passkeys/register", tok, map[string]interface{}{"challengeId": o.ChallengeID, "name": "X",
			"credential": newSoftAuth(t, 0).attest(o, origin, rpID, flags)}).Code
	}
	for name, tc := range map[string]struct {
		origin, rpID string
		flags        byte
	}{
		"another origin":           {"https://evil.example", pkRPID, afUP | afUV},
		"another port":             {"https://scope.example:8443", pkRPID, afUP | afUV},
		"http instead of https":    {"http://scope.example", pkRPID, afUP | afUV},
		"another relying party id": {pkOrigin, "evil.example", afUP | afUV},
		"no user verification":     {pkOrigin, pkRPID, afUP},
	} {
		if code := register(tc.origin, tc.rpID, tc.flags); code != http.StatusBadRequest {
			t.Errorf("register with %s: %d, want 400", name, code)
		}
	}
	if n := len(e.queuedOps(account.OpPasskeyAdd)); n != 0 {
		t.Fatalf("%d refused registrations queued", n)
	}
	sa := newSoftAuth(t, 0)
	e.register(sa, tok)
	for name, tc := range map[string]struct {
		origin, rpID string
		flags        byte
	}{
		"another origin":           {"https://evil.example", pkRPID, afUP | afUV},
		"another relying party id": {pkOrigin, "evil.example", afUP | afUV},
		"no user verification":     {pkOrigin, pkRPID, afUP},
		"backup eligibility flips": {pkOrigin, pkRPID, afUP | afUV | afBE},
	} {
		if w := e.passkeySignIn(sa, tc.origin, tc.rpID, tc.flags); w.Code != http.StatusUnauthorized || sessionCookie(w) != nil {
			t.Errorf("sign-in with %s: %d %s", name, w.Code, w.Body)
		}
	}
	// A credential that is not stored, and a stored one under another
	// user handle.
	if w := e.passkeySignIn(newSoftAuth(t, 0), pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusUnauthorized {
		t.Errorf("unknown passkey: %d", w.Code)
	}
	sa.handle = []byte(strings.Repeat("e", 32))
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusUnauthorized {
		t.Errorf("another user handle: %d", w.Code)
	}
}

func TestPasskeys1170_ChallengesAreSingleUseAndExpire(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	tok := e.signedIn(pk789("a"))
	sa := newSoftAuth(t, 0)
	e.register(sa, tok)

	// Replayed sign-in: the same answer twice.
	o, _ := e.options("/api/account/passkeys/login/options", "")
	answer := map[string]interface{}{"challengeId": o.ChallengeID, "credential": sa.assert(o, pkOrigin, pkRPID, afUP|afUV)}
	if w := e.post("/api/account/passkeys/login", "", answer); w.Code != http.StatusOK {
		t.Fatalf("first: %d %s", w.Code, w.Body)
	}
	if w := e.post("/api/account/passkeys/login", "", answer); w.Code != http.StatusUnauthorized {
		t.Errorf("replayed: %d", w.Code)
	}
	// A wrong first answer uses the challenge up too.
	o, _ = e.options("/api/account/passkeys/login/options", "")
	bad := map[string]interface{}{"challengeId": o.ChallengeID, "credential": sa.assert(o, "https://evil.example", pkRPID, afUP|afUV)}
	e.post("/api/account/passkeys/login", "", bad)
	if w := e.post("/api/account/passkeys/login", "", map[string]interface{}{"challengeId": o.ChallengeID,
		"credential": sa.assert(o, pkOrigin, pkRPID, afUP|afUV)}); w.Code != http.StatusUnauthorized {
		t.Errorf("after a wrong answer: %d", w.Code)
	}
	// Expired.
	o, _ = e.options("/api/account/passkeys/login/options", "")
	e.now = e.now.Add(passkeyChallengeTTL + time.Second)
	if w := e.post("/api/account/passkeys/login", "", map[string]interface{}{"challengeId": o.ChallengeID,
		"credential": sa.assert(o, pkOrigin, pkRPID, afUP|afUV)}); w.Code != http.StatusUnauthorized {
		t.Errorf("expired: %d", w.Code)
	}
	// A registration challenge never signs in, and an expired one never
	// registers.
	tok = e.signedInAgain()
	ro, _ := e.options("/api/account/passkeys/register/options", tok)
	if w := e.post("/api/account/passkeys/login", "", map[string]interface{}{"challengeId": ro.ChallengeID,
		"credential": sa.assert(ro, pkOrigin, pkRPID, afUP|afUV)}); w.Code != http.StatusUnauthorized {
		t.Errorf("a registration challenge signed in: %d", w.Code)
	}
	ro, _ = e.options("/api/account/passkeys/register/options", tok)
	e.now = e.now.Add(passkeyChallengeTTL + time.Second)
	tok = e.signedInAgain()
	if w := e.post("/api/account/passkeys/register", tok, map[string]interface{}{"challengeId": ro.ChallengeID, "name": "X",
		"credential": newSoftAuth(t, 0).attest(ro, pkOrigin, pkRPID, afUP|afUV)}); w.Code != http.StatusBadRequest {
		t.Errorf("expired registration: %d", w.Code)
	}
	// A login challenge never registers.
	lo, _ := e.options("/api/account/passkeys/login/options", "")
	lo.PublicKey.User.ID = enc([]byte(strings.Repeat("a", 32)))
	if w := e.post("/api/account/passkeys/register", tok, map[string]interface{}{"challengeId": lo.ChallengeID, "name": "X",
		"credential": newSoftAuth(t, 0).attest(lo, pkOrigin, pkRPID, afUP|afUV)}); w.Code != http.StatusBadRequest {
		t.Errorf("a login challenge registered: %d", w.Code)
	}
}

// signedInAgain mints a fresh session for the rig's account (its first
// companion), as a sign-in would.
func (e *acc1018Env) signedInAgain() string {
	e.t.Helper()
	claims, err := account.NewClaims(accAID, identityIDOf(accAID), 1, e.now.UnixMilli(), e.now.UnixMilli(), e.svc.limits)
	if err != nil {
		e.t.Fatal(err)
	}
	tok, err := account.SignSession(accKey, claims)
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

func TestPasskeys1170_Counter(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	tok := e.signedIn(pk789("a"))
	sa := newSoftAuth(t, 5)
	e.register(sa, tok)
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK { // counter 6
		t.Fatalf("login: %d %s", w.Code, w.Body)
	}
	// A clone replays counter 6 within the day: refused from memory.
	sa.count = 5
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusUnauthorized {
		t.Errorf("a counter that went back (in memory): %d", w.Code)
	}
	// After a restart only the stored counter is known: one at or below it
	// is refused by go-webauthn.
	if _, err := e.srv.db.conn.Exec(`UPDATE account_passkeys SET sign_count = 50`); err != nil {
		t.Fatal(err)
	}
	e.rebuild()
	sa.count = 40
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusUnauthorized {
		t.Errorf("a counter below the stored one: %d", w.Code)
	}
	sa.count = 60
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Errorf("a counter above the stored one: %d %s", w.Code, w.Body)
	}
	// A synced passkey reports 0 every time and is not checked.
	e2 := newPasskeyEnv(t, nil)
	tok = e2.signedIn(pk789("b"))
	synced := newSoftAuth(t, 0)
	synced.extra = afBE | afBS
	e2.register(synced, tok)
	for i := 0; i < 3; i++ {
		if w := e2.passkeySignIn(synced, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
			t.Fatalf("synced passkey sign-in %d: %d %s", i, w.Code, w.Body)
		}
	}
}

func TestPasskeys1170_NeedsSessionAndCap(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	if _, w := e.options("/api/account/passkeys/register/options", ""); w.Code != http.StatusUnauthorized {
		t.Errorf("options without a session: %d", w.Code)
	}
	if w := e.post("/api/account/passkeys/register", "", map[string]interface{}{"challengeId": strings.Repeat("a", 32), "name": "X",
		"credential": json.RawMessage(`{}`)}); w.Code != http.StatusUnauthorized {
		t.Errorf("register without a session: %d", w.Code)
	}
	tok := e.signedIn(pk789("a"))
	// A forged session cannot either.
	forged, _ := account.SignSession(accOtherKey, account.SessionClaims{AccountID: accAID, Gen: 1, AuthAt: e.now.UnixMilli(), ExpiresAt: e.now.Add(time.Hour).UnixMilli()})
	if _, w := e.options("/api/account/passkeys/register/options", forged); w.Code != http.StatusUnauthorized {
		t.Errorf("options with a forged session: %d", w.Code)
	}
	// Cross-site.
	if w := e.req("POST", "/api/account/passkeys/register/options", `{}`, withCookie(tok), func(r *http.Request) {
		r.Header.Set("Origin", "https://evil.example")
	}); w.Code != http.StatusForbidden {
		t.Errorf("cross-site options: %d", w.Code)
	}
	for i := 0; i < account.MaxPasskeys; i++ {
		e.register(newSoftAuth(t, 0), tok)
	}
	if _, w := e.options("/api/account/passkeys/register/options", tok); w.Code != http.StatusConflict {
		t.Errorf("options at the cap: %d", w.Code)
	}
	// A registration started under the cap is refused once it is reached.
	if _, err := e.srv.db.conn.Exec(`DELETE FROM account_passkeys WHERE rowid = (SELECT MIN(rowid) FROM account_passkeys)`); err != nil {
		t.Fatal(err)
	}
	o, _ := e.options("/api/account/passkeys/register/options", tok)
	e.register(newSoftAuth(t, 0), tok)
	if w := e.post("/api/account/passkeys/register", tok, map[string]interface{}{"challengeId": o.ChallengeID, "name": "X",
		"credential": newSoftAuth(t, 0).attest(o, pkOrigin, pkRPID, afUP|afUV)}); w.Code != http.StatusConflict {
		t.Errorf("register past the cap: %d", w.Code)
	}
	// At most maxPasskeyRegsPerAccount live registrations.
	e.srv.db.conn.Exec(`DELETE FROM account_passkeys`)
	for i := 0; i < maxPasskeyRegsPerAccount; i++ {
		e.options("/api/account/passkeys/register/options", tok)
	}
	if _, w := e.options("/api/account/passkeys/register/options", tok); w.Code != http.StatusServiceUnavailable {
		t.Errorf("one registration too many: %d", w.Code)
	}
}

func TestPasskeys1170_Remove(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	tok := e.signedIn(pk789("a"))
	sa := newSoftAuth(t, 0)
	e.register(sa, tok)
	// Another account's passkey.
	seedAccount1129(t, e.srv.db.conn, strings.Repeat("7b", 16), pk789("c"), nil, e.now.UnixMilli())
	other := newSoftAuth(t, 0)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_passkeys (credential_id, account_id, user_handle, public_key, name, created_at)
		VALUES (?, ?, ?, 'pQEC', 'Other', 1)`, enc(other.credID), strings.Repeat("7b", 16), strings.Repeat("d", 32)); err != nil {
		t.Fatal(err)
	}
	if w := e.req("DELETE", "/api/account/passkeys/credentials/"+enc(other.credID), "", withCookie(tok)); w.Code != http.StatusNotFound {
		t.Errorf("another account's passkey: %d", w.Code)
	}
	if w := e.req("DELETE", "/api/account/passkeys/credentials/not-base64!", "", withCookie(tok)); w.Code != http.StatusBadRequest {
		t.Errorf("a bad id: %d", w.Code)
	}
	if w := e.req("DELETE", "/api/account/passkeys/credentials/"+enc(sa.credID), ""); w.Code != http.StatusUnauthorized {
		t.Errorf("without a session: %d", w.Code)
	}
	// A spent write budget never blocks a removal (a revocation).
	e.svc.limits.WritesPerHourPerAcct = 0
	w := e.req("DELETE", "/api/account/passkeys/credentials/"+enc(sa.credID), "", withCookie(tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("remove: %d %s", w.Code, w.Body)
	}
	if c := sessionCookie(w); c == nil || c.MaxAge >= 0 {
		t.Error("removing a passkey did not end this browser's session")
	}
	rm := e.queuedOps(account.OpPasskeyRemove)
	if len(rm) != 1 || rm[0].CredentialID != enc(sa.credID) || rm[0].AccountID != accAID {
		t.Fatalf("passkey-remove %+v", rm)
	}
	var first AccountAcceptedResponse
	json.Unmarshal(w.Body.Bytes(), &first)
	var again AccountAcceptedResponse
	json.Unmarshal(e.req("DELETE", "/api/account/passkeys/credentials/"+enc(sa.credID), "", withCookie(tok)).Body.Bytes(), &again)
	if again.RequestID != first.RequestID || len(e.queuedOps(account.OpPasskeyRemove)) != 1 {
		t.Error("a repeat while queued queued another removal")
	}
}

// A passkey belongs to the account: its sign-in names the oldest companion
// that is not blacklisted, and none when all are.
func TestPasskeys1170_Blacklist(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	pk1, pk2 := pk789("a"), pk789("b")
	tok := e.signedIn(pk1)
	e.addNode(pk2, "Anna Pocket", "companion", false)
	second := strings.Repeat("2d", 16)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, ?)`,
		second, accAID, pk2, e.now.Add(time.Hour).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	sa := newSoftAuth(t, 0)
	e.register(sa, tok)
	e.srv.cfg.SetNodeBlacklist([]string{pk1})
	w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV)
	if w.Code != http.StatusOK {
		t.Fatalf("one companion blacklisted: %d %s", w.Code, w.Body)
	}
	claims, _ := account.VerifySession(accKey, sessionCookie(w).Value, e.now.UnixMilli(), e.svc.limits.SessionMax.Milliseconds())
	var who AccountSessionResponse
	json.Unmarshal(w.Body.Bytes(), &who)
	if claims.IdentityID != second || who.IdentityPrefix != pk2[:8] || who.IdentityName != "Anna Pocket" {
		t.Errorf("named %q %+v, want the second companion", claims.IdentityID, who)
	}
	e.srv.cfg.SetNodeBlacklist([]string{pk1, pk2})
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusUnauthorized || sessionCookie(w) != nil {
		t.Errorf("every companion blacklisted: %d", w.Code)
	}
}

func TestPasskeys1170_LoginWindows(t *testing.T) {
	e := newPasskeyEnv(t, func(c *account.Config) { c.LoginsPerHour = 2 })
	for i := 0; i < 2; i++ {
		if _, w := e.options("/api/account/passkeys/login/options", ""); w.Code != http.StatusOK {
			t.Fatalf("options %d: %d", i, w.Code)
		}
	}
	if _, w := e.options("/api/account/passkeys/login/options", ""); w.Code != http.StatusTooManyRequests {
		t.Errorf("past loginsPerHour: %d", w.Code)
	}
	// They share the window with the code sign-ins.
	pk := pk789("a")
	e.addNode(pk, "Anna", "companion", false)
	if w := e.req("POST", "/api/account/login", `{"pubkey":"`+pk+`"}`); w.Code != http.StatusTooManyRequests {
		t.Errorf("a code sign-in after the passkey ones spent the window: %d", w.Code)
	}
}

// Off (the default, or without publicBaseUrl): every passkey route is 404
// and no response has a passkey field.
func TestPasskeys1170_OffIs404AndNoFields(t *testing.T) {
	envs := map[string]*acc1018Env{}
	envs["passkeys not set"] = newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	envs["passkeys not set"].srv.cfg.Branding = map[string]interface{}{"publicBaseUrl": pkOrigin}
	envs["passkeys not set"].rebuild()
	noBase := newPasskeyEnv(t, nil)
	noBase.srv.cfg.Branding = map[string]interface{}{"publicBaseUrl": "scope.example"} // not an absolute URL
	noBase.rebuild()
	envs["no publicBaseUrl"] = noBase
	accountsOff := newPasskeyEnv(t, func(c *account.Config) { off := false; c.Enabled = &off })
	envs["accounts off"] = accountsOff
	for name, e := range envs {
		t.Run(name, func(t *testing.T) {
			tok := ""
			if e.svc.enabled {
				tok = e.signedIn(pk789("a"))
			}
			for _, rt := range []struct{ m, p, body string }{
				{"POST", "/api/account/passkeys/register/options", `{}`},
				{"POST", "/api/account/passkeys/register", `{}`},
				{"POST", "/api/account/passkeys/login/options", `{}`},
				{"POST", "/api/account/passkeys/login", `{}`},
				{"DELETE", "/api/account/passkeys/credentials/" + enc(make([]byte, 20)), ""},
			} {
				if w := e.req(rt.m, rt.p, rt.body, withCookie(tok)); w.Code != http.StatusNotFound {
					t.Errorf("%s %s: %d, want 404", rt.m, rt.p, w.Code)
				}
			}
			if body := e.req("GET", "/api/account/config", "").Body.String(); strings.Contains(body, "passkeys") {
				t.Errorf("config: %s", body)
			}
			if tok != "" {
				if body := e.req("GET", "/api/account", "", withCookie(tok)).Body.String(); strings.Contains(body, "asskey") {
					t.Errorf("account: %s", body)
				}
			}
		})
	}
}
