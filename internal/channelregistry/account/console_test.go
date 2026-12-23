package account

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
	"time"
)

// Admin console sign-in (gateway contract §10, D2c): the
// hand-over token and the console's own session, each signed with its own
// key derived from the session key, so no token of one kind passes as
// another.

const consoleIID = "0123456789abcdef0123456789abcdef"

func testHandover(t *testing.T, nowMs int64) HandoverClaims {
	t.Helper()
	id := make([]byte, 16)
	rand.Read(id)
	return HandoverClaims{V: TokenVersion, ID: hex.EncodeToString(id), AccountID: testAID, IdentityID: consoleIID,
		Gen: 2, AuthAt: nowMs - 1000, Boot: strings.Repeat("be", 16),
		IssuedAt: nowMs, ExpiresAt: nowMs + HandoverTTL.Milliseconds()}
}

func TestConsoleKeysAreDerivedAndDistinct(t *testing.T) {
	keys := [][]byte{testKeyA, consoleSessionKey(testKeyA), handoverKey(testKeyA)}
	for i := range keys {
		if len(keys[i]) != KeyLen {
			t.Fatalf("key %d has %d bytes", i, len(keys[i]))
		}
		for j := range keys {
			if i != j && string(keys[i]) == string(keys[j]) {
				t.Fatalf("keys %d and %d are equal", i, j)
			}
		}
	}
	if string(consoleSessionKey(testKeyA)) == string(consoleSessionKey(testKeyB)) {
		t.Fatal("the derived key does not depend on the session key")
	}
	if consoleSessionKey(testKeyA[:KeyLen-1]) != nil || handoverKey(nil) != nil {
		t.Fatal("a short session key derives nothing")
	}
}

// Each check expects exactly one kind: a main session never signs in to the
// console, a console session never to the main app, and a hand-over token
// works as neither.
func TestConsoleTokensWorkOnlyAsTheirOwnKind(t *testing.T) {
	l := (*Config)(nil).Limits()
	now := int64(1_800_000_000_000)
	maxMs := l.SessionMax.Milliseconds()
	sc, err := NewClaims(testAID, consoleIID, 2, now-1000, now, l)
	if err != nil {
		t.Fatal(err)
	}
	mainTok, _ := SignSession(testKeyA, sc)
	cc, err := NewConsoleClaims(testAID, consoleIID, 2, now-1000, now, 8, l)
	if err != nil {
		t.Fatal(err)
	}
	consoleTok, err := SignConsoleSession(testKeyA, cc)
	if err != nil {
		t.Fatal(err)
	}
	hc := testHandover(t, now)
	handTok, err := SignHandover(testKeyA, hc)
	if err != nil {
		t.Fatal(err)
	}
	// A console token that names no companion, signed with the right key.
	noIID := cc
	noIID.IdentityID = ""
	noIIDTok, err := SignConsoleSession(testKeyA, noIID)
	if err != nil {
		t.Fatal(err)
	}

	if got, err := VerifySession(testKeyA, mainTok, now+1, maxMs); err != nil || got != sc {
		t.Fatalf("main: %+v %v", got, err)
	}
	if got, err := VerifyConsoleSession(testKeyA, consoleTok, now+1, maxMs); err != nil || got != cc {
		t.Fatalf("console: %+v %v", got, err)
	}
	if got, err := VerifyHandover(testKeyA, handTok, now+1); err != nil || got != hc {
		t.Fatalf("hand-over: %+v %v", got, err)
	}

	for name, err := range map[string]error{
		"main as console":       verr(VerifyConsoleSession(testKeyA, mainTok, now+1, maxMs)),
		"hand-over as console":  verr(VerifyConsoleSession(testKeyA, handTok, now+1, maxMs)),
		"console as main":       verr(VerifySession(testKeyA, consoleTok, now+1, maxMs)),
		"hand-over as main":     verr(VerifySession(testKeyA, handTok, now+1, maxMs)),
		"main as hand-over":     herr(VerifyHandover(testKeyA, mainTok, now+1)),
		"console as hand-over":  herr(VerifyHandover(testKeyA, consoleTok, now+1)),
		"console, other key":    verr(VerifyConsoleSession(testKeyB, consoleTok, now+1, maxMs)),
		"hand-over, other key":  herr(VerifyHandover(testKeyB, handTok, now+1)),
		"console, no companion": verr(VerifyConsoleSession(testKeyA, noIIDTok, now+1, maxMs)),
	} {
		if err != ErrTokenInvalid {
			t.Errorf("%s: %v, want ErrTokenInvalid", name, err)
		}
	}
}

func verr(_ SessionClaims, err error) error  { return err }
func herr(_ HandoverClaims, err error) error { return err }

// A console session lasts sessionHours and never past the main session's
// hard cap, counted from the proof that signed in.
func TestConsoleClaimsLifetime(t *testing.T) {
	l := (*Config)(nil).Limits()
	now := int64(1_800_000_000_000)
	c, err := NewConsoleClaims(testAID, consoleIID, 2, now-1000, now, 8, l)
	if err != nil || c.ExpiresAt != now+8*int64(time.Hour/time.Millisecond) || c.IssuedAt != now || c.AuthAt != now-1000 || c.Gen != 2 {
		t.Fatalf("8 hours: %+v %v", c, err)
	}
	near := now - l.SessionMax.Milliseconds() + int64(time.Hour/time.Millisecond)
	c, err = NewConsoleClaims(testAID, consoleIID, 2, near, now, 8, l)
	if err != nil || c.ExpiresAt != near+l.SessionMax.Milliseconds() {
		t.Fatalf("capped: %+v %v", c, err)
	}
	if _, err := NewConsoleClaims(testAID, consoleIID, 2, now-l.SessionMax.Milliseconds(), now, 8, l); err == nil {
		t.Fatal("a sign-in at the hard cap gives no console session")
	}
	for _, h := range []int{0, -1} {
		if _, err := NewConsoleClaims(testAID, consoleIID, 2, now-1000, now, h, l); err == nil {
			t.Fatalf("%d hours accepted", h)
		}
	}
	if _, err := NewConsoleClaims(testAID, "", 2, now-1000, now, 8, l); err == nil {
		t.Fatal("a console session names its companion")
	}
	tok, _ := SignConsoleSession(testKeyA, mustConsole(t, now, l))
	if _, err := VerifyConsoleSession(testKeyA, tok, now+8*int64(time.Hour/time.Millisecond), l.SessionMax.Milliseconds()); err != ErrTokenExpired {
		t.Fatalf("after 8 hours: %v", err)
	}
}

func mustConsole(t *testing.T, now int64, l Limits) SessionClaims {
	t.Helper()
	c, err := NewConsoleClaims(testAID, consoleIID, 2, now-1000, now, 8, l)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestHandoverTokenChecks(t *testing.T) {
	now := int64(1_800_000_000_000)
	ttl := HandoverTTL.Milliseconds()
	good := testHandover(t, now)
	tok, _ := SignHandover(testKeyA, good)
	if _, err := VerifyHandover(testKeyA, tok, now+ttl-1); err != nil {
		t.Fatalf("within 60 s: %v", err)
	}
	if _, err := VerifyHandover(testKeyA, tok, now+ttl); err != ErrTokenExpired {
		t.Fatalf("at 60 s: %v", err)
	}
	bad := map[string]func(*HandoverClaims){
		"version":       func(c *HandoverClaims) { c.V = 2 },
		"id":            func(c *HandoverClaims) { c.ID = "XYZ" },
		"short id":      func(c *HandoverClaims) { c.ID = c.ID[:30] },
		"account":       func(c *HandoverClaims) { c.AccountID = "nope" },
		"no companion":  func(c *HandoverClaims) { c.IdentityID = "" },
		"companion":     func(c *HandoverClaims) { c.IdentityID = "UPPER" },
		"generation":    func(c *HandoverClaims) { c.Gen = 0 },
		"auth":          func(c *HandoverClaims) { c.AuthAt = 0 },
		"issued early":  func(c *HandoverClaims) { c.IssuedAt = c.AuthAt - 1 },
		"boot":          func(c *HandoverClaims) { c.Boot = "be" },
		"long lifetime": func(c *HandoverClaims) { c.ExpiresAt = c.IssuedAt + ttl + 1 },
		"no lifetime":   func(c *HandoverClaims) { c.ExpiresAt = c.IssuedAt },
	}
	for name, mod := range bad {
		c := good
		mod(&c)
		tok, err := SignHandover(testKeyA, c)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := VerifyHandover(testKeyA, tok, now+1); err != ErrTokenInvalid {
			t.Errorf("%s: %v, want ErrTokenInvalid", name, err)
		}
	}
	for name, tok := range map[string]string{"empty": "", "no dot": "abc", "long": strings.Repeat("a", 600) + ".b"} {
		if _, err := VerifyHandover(testKeyA, tok, now+1); err != ErrTokenInvalid {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// The hand-over's key is labelled for its token format: v2 since the
// token carries no nonce hash, so no v1 token verifies.
func TestHandoverKeyLabelIsV2(t *testing.T) {
	if handoverLabel != "corescope admin console hand-over v2" {
		t.Fatalf("label %q", handoverLabel)
	}
	if string(handoverKey(testKeyA)) == string(deriveKey(testKeyA, "corescope admin console hand-over v1")) {
		t.Fatal("the v1 key")
	}
}

func TestConsoleAccountHandle(t *testing.T) {
	a := strings.Repeat("9a", 16)
	h := ConsoleAccountHandle(a)
	// hex(SHA-256("corescope admin console account v1" || 0x00 || id)[:16])
	sum := sha256.Sum256([]byte("corescope admin console account v1\x00" + a))
	if h != hex.EncodeToString(sum[:16]) || len(h) != 32 {
		t.Fatalf("handle %q", h)
	}
	if ConsoleAccountHandle(a) != h || ConsoleAccountHandle(strings.Repeat("9b", 16)) == h || strings.Contains(h, a) {
		t.Fatal("not a stable, per-account handle")
	}
	if plain := sha256.Sum256([]byte(a)); h == hex.EncodeToString(plain[:16]) {
		t.Fatal("the label is not mixed in")
	}
}
