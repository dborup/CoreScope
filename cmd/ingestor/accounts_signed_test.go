package main

import (
	"crypto/ed25519"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1170 M2 — a signature never creates an account (owner decision
// 2026-12-05). The #1018 M1b "login-signed" op is gone: the server signs a
// proven companion in by itself, with no command. A login-signed file still
// in the queue from before the upgrade is refused as an invalid command and
// stores nothing. TEST keys only (testKey).

// testSignHost is the public host the tests' challenges are bound to.
const testSignHost = "mesh.example.org"

// oldSignedLogin is the shape of a #1018 M1b login-signed queue file.
type oldSignedLogin struct {
	RequestID  string `json:"requestId"`
	Op         string `json:"op"`
	PubKey     string `json:"pubkey"`
	RedeemHash string `json:"redeemHash"`
	Challenge  string `json:"challenge"`
	Signature  string `json:"signature"`
	CreatedAt  int64  `json:"createdAt"`
}

func TestAccount1170_OldSignedLoginIsRefused(t *testing.T) {
	r := newAccountRig(t, nil)
	msg := "MVLOGIN1\n" + r.pk + "\n" + strings.Repeat("0a", 16) + "\n" + "1900000000000"
	const id = "e00000000000000a"
	old := oldSignedLogin{RequestID: id, Op: "login-signed", PubKey: r.pk, RedeemHash: r.hash, Challenge: msg,
		Signature: hex.EncodeToString(ed25519.Sign(r.priv, []byte(msg))), CreatedAt: r.clock.UnixMilli()}
	if err := r.aq.EnqueueValue(id, old, 100); err != nil {
		t.Fatal(err)
	}
	r.acc.RunOnce(t.Context())
	if res := r.res(id); res.Status != account.RequestError || res.Error != account.ErrInvalidCommand.Error() {
		t.Fatalf("result %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM accounts`); n != 0 {
		t.Fatalf("%d accounts created by a signature", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_proofs`); n != 0 {
		t.Fatalf("%d proofs stored", n)
	}
}
