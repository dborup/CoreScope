package account

import (
	"bytes"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/hex"
	"strings"
	"testing"
)

// #1018 M1b — sign-in with a signed challenge: the challenge format, the
// signature check and the login-signed command. Every key here is a TEST
// key from a fixed seed; no real node key is used.

func signTestKey(b byte) (string, ed25519.PrivateKey) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, ed25519.SeedSize))
	return hex.EncodeToString(priv.Public().(ed25519.PublicKey)), priv
}

func signHex(priv ed25519.PrivateKey, msg string) string {
	return hex.EncodeToString(ed25519.Sign(priv, []byte(msg)))
}

const signExp = int64(1_800_000_120_000)

func TestSignChallengeFormat(t *testing.T) {
	pk, _ := signTestKey(1)
	nonce, msg, err := NewSignChallenge(pk, signExp)
	if err != nil {
		t.Fatal(err)
	}
	if !ValidAccountID(nonce) {
		t.Fatalf("nonce %q: want %d random hex characters", nonce, IDLen)
	}
	want := "MVLOGIN1\n" + pk + "\n" + nonce + "\n1800000120000"
	if msg != want || msg != SignChallengeMessage(pk, nonce, signExp) {
		t.Fatalf("message %q, want %q", msg, want)
	}
	if !strings.HasPrefix(msg, SignPrefix) {
		t.Fatal("the message must start with the domain prefix")
	}
	// One SIGN_DATA frame carries it (MAX_FRAME_SIZE 176 less the command
	// byte, firmware src/helpers/BaseSerialInterface.h:5), and it is far
	// below MAX_SIGN_DATA_LEN (examples/companion_radio/MyMesh.cpp:137).
	if len(msg) > MaxSignChallengeBytes || MaxSignChallengeBytes > 175 {
		t.Fatalf("message is %d bytes, cap %d", len(msg), MaxSignChallengeBytes)
	}
	gotPK, gotNonce, gotExp, ok := ParseSignChallenge(msg)
	if !ok || gotPK != pk || gotNonce != nonce || gotExp != signExp {
		t.Fatalf("parse: %q %q %d %v", gotPK, gotNonce, gotExp, ok)
	}
	nonce2, _, _ := NewSignChallenge(pk, signExp)
	if nonce2 == nonce {
		t.Fatal("two challenges share a nonce")
	}
	for name, bad := range map[string]string{
		"wrong prefix":   "XXLOGIN1\n" + pk + "\n" + nonce + "\n1800000120000",
		"no prefix":      pk + "\n" + nonce + "\n1800000120000",
		"upper-case key": "MVLOGIN1\n" + strings.ToUpper(pk) + "\n" + nonce + "\n1800000120000",
		"short nonce":    "MVLOGIN1\n" + pk + "\n" + nonce[:30] + "\n1800000120000",
		"extra line":     want + "\n",
		"bad time":       "MVLOGIN1\n" + pk + "\n" + nonce + "\n-5",
		"zero time":      "MVLOGIN1\n" + pk + "\n" + nonce + "\n0",
		"time with sign": "MVLOGIN1\n" + pk + "\n" + nonce + "\n+1800000120000",
	} {
		if _, _, _, ok := ParseSignChallenge(bad); ok {
			t.Errorf("%s: parsed %q", name, bad)
		}
	}
}

func TestVerifySignedChallenge(t *testing.T) {
	pk, priv := signTestKey(1)
	otherPK, otherPriv := signTestKey(2)
	nonce, msg, _ := NewSignChallenge(pk, signExp)
	if !VerifySignedChallenge(pk, msg, signHex(priv, msg)) {
		t.Fatal("a good signature was refused")
	}
	wrongPrefix := strings.Replace(msg, SignPrefix, "XXLOGIN1\n", 1)
	// An advert's signed bytes: pubkey ‖ timestamp ‖ appdata
	// (firmware src/Mesh.cpp, createAdvert). Never a sign-in.
	pub, _ := hex.DecodeString(pk)
	advert := append(append([]byte{}, pub...), binary.LittleEndian.AppendUint32(nil, 1_800_000_000)...)
	advert = append(advert, 0x81)
	advert = append(advert, msg...)
	for name, tc := range map[string]struct{ pk, msg, sig string }{
		"wrong key":                 {pk, msg, signHex(otherPriv, msg)},
		"key of the signer instead": {otherPK, msg, signHex(otherPriv, msg)},
		"wrong domain prefix":       {pk, wrongPrefix, signHex(priv, wrongPrefix)},
		"advert-shaped bytes":       {pk, string(advert), signHex(priv, string(advert))},
		"tampered message":          {pk, SignChallengeMessage(pk, nonce, signExp+1), signHex(priv, msg)},
		"upper-case signature":      {pk, msg, strings.ToUpper(signHex(priv, msg))},
		"short signature":           {pk, msg, signHex(priv, msg)[:126]},
		"no signature":              {pk, msg, ""},
		"invalid pubkey":            {"zz" + pk[2:], msg, signHex(priv, msg)},
	} {
		if VerifySignedChallenge(tc.pk, tc.msg, tc.sig) {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestLoginSignedCommandValidate(t *testing.T) {
	pk, priv := signTestKey(1)
	_, otherPriv := signTestKey(2)
	_, msg, _ := NewSignChallenge(pk, signExp)
	good := Command{RequestID: "e000000000000001", Op: OpLoginSigned, PubKey: pk, RedeemHash: HashRedeemSecret(strings.Repeat("7", 32)),
		Challenge: msg, Signature: signHex(priv, msg), CreatedAt: 1}
	if err := good.Validate(); err != nil {
		t.Fatalf("valid command refused: %v", err)
	}
	if IsRevocation(OpLoginSigned) || SkipsWriteBudget(OpLoginSigned) || IsAdminOp(OpLoginSigned) {
		t.Fatal("login-signed is a sign-in, not a revocation or an admin op")
	}
	bad := map[string]func(*Command){
		"wrong key":         func(c *Command) { c.Signature = signHex(otherPriv, msg) },
		"another companion": func(c *Command) { c.PubKey, _ = signTestKey(2) },
		"with an account":   func(c *Command) { c.AccountID = strings.Repeat("ab", 16); c.Gen = 1 },
		"with a code":       func(c *Command) { c.Code = "3HQ7ZB" },
		"no redeem hash":    func(c *Command) { c.RedeemHash = "" },
		"no challenge":      func(c *Command) { c.Challenge = "" },
		"no signature":      func(c *Command) { c.Signature = "" },
	}
	for name, mod := range bad {
		c := good
		mod(&c)
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// The challenge and signature fields belong to login-signed only.
	code := Command{RequestID: "e000000000000002", Op: OpLogin, PubKey: pk, Code: "3HQ7ZB", RedeemHash: good.RedeemHash}
	if err := code.Validate(); err != nil {
		t.Fatalf("plain login refused: %v", err)
	}
	code.Signature = good.Signature
	if code.Validate() == nil {
		t.Error("a code sign-in carrying a signature was accepted")
	}
}
