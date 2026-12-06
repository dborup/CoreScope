package account

import (
	"bytes"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

// #1170 M2 — companion signature sign-in: the host-bound challenge format,
// the signature check, and that the old #1018 M1b account-creating
// login-signed command is gone. Every key here is a TEST key from a fixed
// seed; no real node key is used.

func signTestKey(b byte) (string, ed25519.PrivateKey) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, ed25519.SeedSize))
	return hex.EncodeToString(priv.Public().(ed25519.PublicKey)), priv
}

func signHex(priv ed25519.PrivateKey, msg string) string {
	return hex.EncodeToString(ed25519.Sign(priv, []byte(msg)))
}

const (
	signExp  = int64(1_800_000_120_000)
	signHost = "mesh.example.org"
)

func TestSignChallengeFormat1170(t *testing.T) {
	nonce, msg, err := NewSignChallenge(signHost, signExp)
	if err != nil {
		t.Fatal(err)
	}
	if !ValidAccountID(nonce) || len(nonce)*4 < 128 {
		t.Fatalf("nonce %q: want at least 128 random bits", nonce)
	}
	want := "CoreScope-login-v1\n" + signHost + "\n" + nonce + "\n1800000120000"
	if msg != want || msg != SignChallengeMessage(signHost, nonce, signExp) {
		t.Fatalf("message %q, want %q", msg, want)
	}
	// Far under the firmware's MAX_SIGN_DATA_LEN (8 KiB,
	// examples/companion_radio/MyMesh.cpp), even with the longest host.
	long := strings.Repeat("a", MaxSignHostLen)
	_, lmsg, err := NewSignChallenge(long, signExp)
	if err != nil || len(lmsg) > MaxSignChallengeBytes || MaxSignChallengeBytes > 8*1024 {
		t.Fatalf("longest message %d bytes, cap %d: %v", len(lmsg), MaxSignChallengeBytes, err)
	}
	gotHost, gotNonce, gotExp, ok := ParseSignChallenge(msg)
	if !ok || gotHost != signHost || gotNonce != nonce || gotExp != signExp {
		t.Fatalf("parse: %q %q %d %v", gotHost, gotNonce, gotExp, ok)
	}
	nonce2, _, _ := NewSignChallenge(signHost, signExp)
	if nonce2 == nonce {
		t.Fatal("two challenges share a nonce")
	}
	for name, host := range map[string]string{"empty": "", "space": "a b", "newline": "a\nb", "upper case": "Mesh.example.org",
		"too long": strings.Repeat("a", MaxSignHostLen+1), "non-ascii": "mesh.exämple.org"} {
		if _, _, err := NewSignChallenge(host, signExp); err == nil {
			t.Errorf("host %s: issued", name)
		}
	}
	for name, bad := range map[string]string{
		"M1b prefix":     "MVLOGIN1\n" + signHost + "\n" + nonce + "\n1800000120000",
		"no prefix":      signHost + "\n" + nonce + "\n1800000120000",
		"short nonce":    SignPrefix + signHost + "\n" + nonce[:30] + "\n1800000120000",
		"extra line":     want + "\n",
		"no host":        SignPrefix + nonce + "\n1800000120000",
		"bad time":       SignPrefix + signHost + "\n" + nonce + "\n-5",
		"zero time":      SignPrefix + signHost + "\n" + nonce + "\n0",
		"time with sign": SignPrefix + signHost + "\n" + nonce + "\n+1800000120000",
		"oversized":      SignPrefix + strings.Repeat("a", 9000) + "\n" + nonce + "\n1800000120000",
	} {
		if _, _, _, ok := ParseSignChallenge(bad); ok {
			t.Errorf("%s: parsed %q", name, bad)
		}
	}
}

// The challenge can never be an advert's signed bytes, nor an advert a
// challenge: an advert signs pub_key(32) ‖ timestamp(4) ‖ app_data
// (firmware src/Mesh.cpp, createAdvert), and the challenge's first 32 bytes
// are fixed ASCII that no key equals.
func TestSignChallengeNeverAnAdvert1170(t *testing.T) {
	pk, priv := signTestKey(1)
	_, msg, _ := NewSignChallenge(signHost, signExp)
	if strings.HasPrefix(msg, string(mustHex(pk))) {
		t.Fatal("the challenge starts with the signer's key")
	}
	if len(SignPrefix) < 18 || strings.ContainsAny(SignPrefix[:len(SignPrefix)-1], "\x00\n") {
		t.Fatal("the prefix must be fixed printable ASCII")
	}
	advert := append(append([]byte{}, mustHex(pk)...), binary.LittleEndian.AppendUint32(nil, 1_800_000_000)...)
	advert = append(advert, 0x81)
	advert = append(advert, msg...)
	if VerifySignedChallenge(pk, string(advert), signHex(priv, string(advert))) {
		t.Fatal("advert-shaped bytes verify as a sign-in")
	}
	if _, _, _, ok := ParseSignChallenge(string(advert)); ok {
		t.Fatal("advert-shaped bytes parse as a challenge")
	}
}

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func TestVerifySignedChallenge1170(t *testing.T) {
	pk, priv := signTestKey(1)
	otherPK, otherPriv := signTestKey(2)
	nonce, msg, _ := NewSignChallenge(signHost, signExp)
	if !VerifySignedChallenge(pk, msg, signHex(priv, msg)) {
		t.Fatal("a good signature was refused")
	}
	m1b := "MVLOGIN1\n" + pk + "\n" + nonce + "\n1800000120000"
	for name, tc := range map[string]struct{ pk, msg, sig string }{
		"wrong key":                 {pk, msg, signHex(otherPriv, msg)},
		"key of the signer instead": {otherPK, msg, signHex(priv, msg)},
		"an M1b challenge":          {pk, m1b, signHex(priv, m1b)},
		"tampered message":          {pk, SignChallengeMessage(signHost, nonce, signExp+1), signHex(priv, msg)},
		"other host":                {pk, SignChallengeMessage("evil.example", nonce, signExp), signHex(priv, msg)},
		"upper-case signature":      {pk, msg, strings.ToUpper(signHex(priv, msg))},
		"short signature":           {pk, msg, signHex(priv, msg)[:126]},
		"no signature":              {pk, msg, ""},
		"non-hex signature":         {pk, msg, "zz" + signHex(priv, msg)[2:]},
		"invalid pubkey":            {"zz" + pk[2:], msg, signHex(priv, msg)},
		"upper-case pubkey":         {strings.ToUpper(pk), msg, signHex(priv, msg)},
	} {
		if VerifySignedChallenge(tc.pk, tc.msg, tc.sig) {
			t.Errorf("%s: accepted", name)
		}
	}
}

// A signature never creates an account (owner decision 2026-12-05): the
// M1b op is gone, so an old queued login-signed file is refused.
func TestLoginSignedOpRemoved1170(t *testing.T) {
	pk, priv := signTestKey(1)
	msg := "MVLOGIN1\n" + pk + "\n" + strings.Repeat("0a", 16) + "\n1800000120000"
	raw := `{"requestId":"e000000000000001","op":"login-signed","pubkey":"` + pk +
		`","redeemHash":"` + HashRedeemSecret(strings.Repeat("7", 32)) + `","challenge":` + jsonString(msg) +
		`,"signature":"` + signHex(priv, msg) + `","createdAt":1}`
	var c Command
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		t.Fatal(err)
	}
	if c.Validate() == nil {
		t.Fatal("an old login-signed command is still accepted")
	}
	// The challenge and signature fields belong to identity-add-signed only.
	code := Command{RequestID: "e000000000000002", Op: OpLogin, PubKey: pk, Code: "3HQ7ZB", RedeemHash: HashRedeemSecret(strings.Repeat("7", 32))}
	if err := code.Validate(); err != nil {
		t.Fatalf("plain login refused: %v", err)
	}
	code.Signature = signHex(priv, msg)
	if code.Validate() == nil {
		t.Error("a code sign-in carrying a signature was accepted")
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestCompanionSignInConfig1170(t *testing.T) {
	var nilCfg *Config
	if nilCfg.CompanionSignInOn() || (&Config{}).CompanionSignInOn() {
		t.Fatal("companion sign-in must be off by default")
	}
	c := &Config{}
	c.ApplyGates(func(path ...string) bool { return strings.Join(path, ".") == "accounts.companionSignIn.enabled" })
	if !c.CompanionSignInOn() || c.Requested() {
		t.Fatalf("gates: companionSignIn %v, accounts %v", c.CompanionSignInOn(), c.Requested())
	}
	c.ApplyGates(func(path ...string) bool { return false })
	if c.CompanionSignInOn() {
		t.Fatal("the gate did not switch it off")
	}
}
