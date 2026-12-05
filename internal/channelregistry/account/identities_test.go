package account

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

// #1129 — several companions per account: the identity ops, the
// add-companion challenge, the cap and the session's identity claim.

var testIID = strings.Repeat("ef", 16)

func idCmd(op string) Command {
	c := Command{RequestID: strings.Repeat("2", 16), Op: op, AccountID: testAID, Gen: 1, CreatedAt: 1}
	switch op {
	case OpIdentityAdd:
		c.PubKey, c.Code = testPK, "3HQ7ZB"
	case OpIdentityAddSigned:
		pk, priv := signTestKey(7)
		msg := AddIdentityChallengeMessage(signHost, pk, strings.Repeat("0a", 16), signExp)
		c.PubKey, c.Challenge, c.Signature = pk, msg, signHex(priv, msg)
	case OpIdentityRemove:
		c.IdentityID = testIID
	case OpIdentityLabel:
		l := "Pocket"
		c.IdentityID, c.Label = testIID, &l
	}
	return c
}

func TestIdentities1129_CommandsValidate(t *testing.T) {
	for _, op := range []string{OpIdentityAdd, OpIdentityAddSigned, OpIdentityRemove, OpIdentityLabel} {
		if err := idCmd(op).Validate(); err != nil {
			t.Errorf("%s: %v", op, err)
		}
	}
	empty := ""
	c := idCmd(OpIdentityLabel)
	c.Label = &empty
	if err := c.Validate(); err != nil {
		t.Errorf("an empty label clears it: %v", err)
	}
	bad := func(name string, c Command) {
		t.Helper()
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	c = idCmd(OpIdentityAdd)
	c.AccountID, c.Gen = "", 0
	bad("identity-add without an account (never on a claim alone)", c)
	c = idCmd(OpIdentityAdd)
	c.Code = ""
	bad("identity-add without a code", c)
	c = idCmd(OpIdentityAdd)
	c.RedeemHash = strings.Repeat("a", 64)
	bad("identity-add with a redeem hash", c)
	c = idCmd(OpIdentityAddSigned)
	c.Signature = strings.Repeat("0", SignatureHexLen)
	bad("identity-add-signed with a wrong signature", c)
	c = idCmd(OpIdentityRemove)
	c.IdentityID = "x"
	bad("identity-remove with a bad id", c)
	c = idCmd(OpIdentityRemove)
	c.PubKey = testPK
	bad("identity-remove naming a key", c)
	c = idCmd(OpIdentityLabel)
	c.Label = nil
	bad("identity-label without a label", c)
	long := strings.Repeat("x", MaxDisplayNameRunes+1)
	c = idCmd(OpIdentityLabel)
	c.Label = &long
	bad("identity-label too long", c)
	ctl := "a\x07b"
	c = idCmd(OpIdentityLabel)
	c.Label = &ctl
	bad("identity-label with a control character", c)
}

// A sign-in signature never adds a companion, and an add-companion
// signature never signs in: the two prefixes differ. Both are bound to the
// public host (#1170).
func TestIdentities1129_ChallengeDomainsAreSeparate(t *testing.T) {
	pk, priv := signTestKey(9)
	nonce, msg, err := NewAddIdentityChallenge(signHost, pk, signExp)
	if err != nil || !ValidAccountID(nonce) || !strings.HasPrefix(msg, AddIDPrefix) || len(msg) > MaxAddChallengeBytes {
		t.Fatalf("challenge %q %q %v", nonce, msg, err)
	}
	if want := "CoreScope-addid-v1\n" + signHost + "\n" + pk + "\n" + nonce + "\n1800000120000"; msg != want {
		t.Fatalf("message %q, want %q", msg, want)
	}
	gotHost, gotPK, gotNonce, gotExp, ok := ParseAddIdentityChallenge(msg)
	if !ok || gotHost != signHost || gotPK != pk || gotNonce != nonce || gotExp != signExp {
		t.Fatalf("parse: %q %q %q %d %v", gotHost, gotPK, gotNonce, gotExp, ok)
	}
	if !VerifyAddIdentityChallenge(pk, msg, signHex(priv, msg)) {
		t.Fatal("a good add signature is refused")
	}
	if VerifySignedChallenge(pk, msg, signHex(priv, msg)) {
		t.Fatal("an add-companion signature signs in")
	}
	login := SignChallengeMessage(signHost, nonce, signExp)
	if VerifyAddIdentityChallenge(pk, login, signHex(priv, login)) {
		t.Fatal("a sign-in signature adds a companion")
	}
	if _, _, _, _, ok := ParseAddIdentityChallenge(login); ok {
		t.Fatal("a sign-in challenge parses as an add challenge")
	}
	old := "MVADDID1\n" + pk + "\n" + nonce + "\n1800000120000"
	if VerifyAddIdentityChallenge(pk, old, signHex(priv, old)) {
		t.Fatal("a #1129 MVADDID1 signature (no host) still adds a companion")
	}
	other, _ := signTestKey(10)
	if VerifyAddIdentityChallenge(other, msg, signHex(priv, msg)) {
		t.Fatal("a signature for another key is accepted")
	}
	// The challenge must name the signing key: pk's own valid signature
	// over a challenge naming another companion adds nothing (#1172 F5).
	_, forOther, _ := NewAddIdentityChallenge(signHost, other, signExp)
	if VerifyAddIdentityChallenge(pk, forOther, signHex(priv, forOther)) {
		t.Fatal("a challenge naming another companion is accepted")
	}
	if _, _, err := NewAddIdentityChallenge("", pk, signExp); err == nil {
		t.Fatal("an add challenge without a host was issued")
	}
}

func TestIdentities1129_MaxIdentitiesLimit(t *testing.T) {
	if got := (*Config)(nil).Limits().MaxIdentities; DefaultMaxIdentities != 5 || got != 5 {
		t.Fatalf("default %d, want 5", got)
	}
	for in, want := range map[int]int{3: 3, 20: 20, 21: DefaultMaxIdentities, -1: DefaultMaxIdentities} {
		if got := (&Config{MaxIdentities: in}).Limits().MaxIdentities; got != want {
			t.Errorf("maxIdentities %d: got %d, want %d", in, got, want)
		}
	}
}

// Removing a companion is never charged to a write window: a stolen
// session cannot stop the owner from removing the stolen companion.
func TestIdentities1129_RemoveSkipsWriteBudget(t *testing.T) {
	if !SkipsWriteBudget(OpIdentityRemove) {
		t.Fatal("identity-remove is charged")
	}
	for _, op := range []string{OpIdentityAdd, OpIdentityAddSigned, OpIdentityLabel} {
		if SkipsWriteBudget(op) {
			t.Errorf("%s is free", op)
		}
	}
}

// The session names the companion that signed in by its random id, never
// its key; a token from before #1129 has no claim and still verifies.
func TestIdentities1129_SessionIdentityClaim(t *testing.T) {
	l := (*Config)(nil).Limits()
	now := int64(1_800_000_000_000)
	c, err := NewClaims(testAID, testIID, 1, now, now, l)
	if err != nil {
		t.Fatal(err)
	}
	tok, err := SignSession(testKeyA, c)
	if err != nil {
		t.Fatal(err)
	}
	got, err := VerifySession(testKeyA, tok, now+1, l.SessionMax.Milliseconds())
	if err != nil || got.IdentityID != testIID {
		t.Fatalf("round trip: %+v %v", got, err)
	}
	payload, _ := base64.RawURLEncoding.DecodeString(strings.SplitN(tok, ".", 2)[0])
	if strings.Contains(string(payload), testPK) {
		t.Fatal("the token carries a companion key")
	}
	// A pre-#1129 token: the same payload without iid.
	legacy, _ := json.Marshal(struct {
		V    int    `json:"v"`
		AID  string `json:"aid"`
		Gen  int64  `json:"gen"`
		Auth int64  `json:"auth"`
		IAT  int64  `json:"iat"`
		Exp  int64  `json:"exp"`
	}{1, testAID, 1, now, now, now + day})
	p := base64.RawURLEncoding.EncodeToString(legacy)
	old := p + "." + base64.RawURLEncoding.EncodeToString(mac(testKeyA, p))
	if got, err := VerifySession(testKeyA, old, now+1, l.SessionMax.Milliseconds()); err != nil || got.IdentityID != "" {
		t.Fatalf("a pre-#1129 token: %+v %v", got, err)
	}
	bad := c
	bad.IdentityID = "zz"
	tok, _ = SignSession(testKeyA, bad)
	if _, err := VerifySession(testKeyA, tok, now+1, l.SessionMax.Milliseconds()); err == nil {
		t.Fatal("a malformed identity id verifies")
	}
}

func TestIdentities1129_RefusalTexts(t *testing.T) {
	for _, r := range []string{RefusalCap, RefusalTaken, RefusalMine} {
		if IdentityRefusalText(r) == "" {
			t.Errorf("%s has no text", r)
		}
	}
	if !strings.Contains(IdentityRefusalText(RefusalTaken), "own account") {
		t.Error("taken must say the companion has its own account")
	}
}
