package main

import (
	"crypto/ed25519"
	"encoding/hex"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1018 M1b — a sign-in the companion proved by signing a challenge, the
// writer side: the ingestor checks the signature again, refuses a replayed
// or expired challenge, and stores a proven sign-in the server redeems
// exactly as an advert-proven one. TEST keys only (testKey).

const (
	signedA = "e00000000000000a"
	signedB = "e00000000000000b"
)

// signedLogin builds a login-signed command for the rig's companion over a
// fresh challenge that expires ttl after the rig's clock.
func (r *accountRig) signedLogin(id string, priv ed25519.PrivateKey, ttl time.Duration) account.Command {
	r.t.Helper()
	_, msg, err := account.NewSignChallenge(r.pk, r.clock.Add(ttl).UnixMilli())
	if err != nil {
		r.t.Fatal(err)
	}
	return account.Command{RequestID: id, Op: account.OpLoginSigned, PubKey: r.pk, RedeemHash: r.hash,
		Challenge: msg, Signature: hex.EncodeToString(ed25519.Sign(priv, []byte(msg)))}
}

func TestAccount1018M1b_SignedLoginProvesAndCreatesAccount(t *testing.T) {
	r := newAccountRig(t, nil)
	cmd := r.signedLogin(signedA, r.priv, account.SignChallengeTTL)
	r.send(cmd)
	if res := r.res(signedA); res.Status != account.StatusProven {
		t.Fatalf("result %+v", res)
	}
	st, aid := r.proof(signedA)
	if st != account.StatusProven || !account.ValidAccountID(aid) || strings.Contains(aid, r.pk[:8]) {
		t.Fatalf("proof %s %q", st, aid)
	}
	// The row the server redeems: a login with the redeem hash, proven now
	// under the account's generation, never redeemed yet.
	var kind, hash, pk string
	var provenAt, provenGen, expires int64
	var redeemed *int64
	if err := r.store.db.QueryRow(`SELECT kind, redeem_hash, pubkey, proven_at, proven_gen, expires_at, redeemed_at FROM account_proofs WHERE request_id = ?`, signedA).
		Scan(&kind, &hash, &pk, &provenAt, &provenGen, &expires, &redeemed); err != nil {
		t.Fatal(err)
	}
	_, _, exp, _ := account.ParseSignChallenge(cmd.Challenge)
	if kind != account.ProofKindLogin || hash != r.hash || pk != r.pk || provenAt != r.clock.UnixMilli() || provenGen != r.gen(aid) ||
		expires != exp || redeemed != nil {
		t.Fatalf("row kind=%s hash=%s pk=%s proven=%d gen=%d expires=%d redeemed=%v", kind, hash, pk, provenAt, provenGen, expires, redeemed)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_identities WHERE pubkey = ?`, r.pk); n != 1 {
		t.Fatalf("%d accounts", n)
	}
	// A proven-at-once row never waits for an advert.
	if len(r.acc.pending[r.pk]) != 0 {
		t.Fatal("a signed sign-in must not enter the pending codes")
	}
	// The next sign-in of the same companion, by code or by signature,
	// reuses the account and refreshes its last sign-in.
	r.clock = r.clock.Add(time.Minute)
	r.send(r.signedLogin(signedB, r.priv, account.SignChallengeTTL))
	if _, aid2 := r.proof(signedB); aid2 != aid {
		t.Fatalf("second sign-in made account %q, want %q", aid2, aid)
	}
	if n := r.count(`SELECT COUNT(*) FROM accounts WHERE last_login_at = ?`, r.clock.UnixMilli()); n != 1 {
		t.Fatal("last_login_at not refreshed")
	}
	if aid3 := r.signIn(loginA); aid3 != aid {
		t.Fatalf("a code sign-in after a signed one made account %q, want %q", aid3, aid)
	}
	// The same request again is answered from the table, not stored twice.
	r.send(cmd)
	if res := r.res(signedA); res.Status != account.StatusProven {
		t.Fatalf("repeat %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_proofs WHERE request_id = ?`, signedA); n != 1 {
		t.Fatalf("%d rows", n)
	}
}

// The ingestor never trusts the queue: a wrong key, a replayed challenge
// under a new request id and an expired challenge store nothing.
func TestAccount1018M1b_SignedLoginRefusals(t *testing.T) {
	_, otherPriv := testKey(2)
	for name, tc := range map[string]struct {
		cmd  func(r *accountRig) account.Command
		want string
	}{
		"wrong key": {func(r *accountRig) account.Command {
			return r.signedLogin(signedA, otherPriv, account.SignChallengeTTL)
		},
			account.ErrInvalidCommand.Error()},
		"tampered challenge": {func(r *accountRig) account.Command {
			c := r.signedLogin(signedA, r.priv, account.SignChallengeTTL)
			c.Challenge = strings.Replace(c.Challenge, account.SignPrefix, "XXLOGIN1\n", 1)
			return c
		}, account.ErrInvalidCommand.Error()},
		"expired": {func(r *accountRig) account.Command {
			c := r.signedLogin(signedA, r.priv, account.SignChallengeTTL)
			r.clock = r.clock.Add(account.SignChallengeTTL + time.Millisecond)
			return c
		}, errAccountReqExpired.Error()},
	} {
		t.Run(name, func(t *testing.T) {
			r := newAccountRig(t, nil)
			r.send(tc.cmd(r))
			if res := r.res(signedA); res.Status != account.RequestError || res.Error != tc.want {
				t.Fatalf("result %+v, want error %q", res, tc.want)
			}
			if n := r.count(`SELECT COUNT(*) FROM account_proofs`) + r.count(`SELECT COUNT(*) FROM accounts`); n != 0 {
				t.Fatalf("%d rows stored", n)
			}
		})
	}
	// Replay: the same signed challenge under a second request id.
	r := newAccountRig(t, nil)
	first := r.signedLogin(signedA, r.priv, account.SignChallengeTTL)
	r.send(first)
	replay := first
	replay.RequestID = signedB
	r.send(replay)
	if res := r.res(signedB); res.Status != account.RequestError || res.Error != errChallengeUsed.Error() {
		t.Fatalf("replayed challenge: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_proofs`); n != 1 {
		t.Fatalf("%d proofs after a replay, want 1", n)
	}
	// At the last moment it is still good.
	r2 := newAccountRig(t, nil)
	c := r2.signedLogin(signedA, r2.priv, account.SignChallengeTTL)
	r2.clock = r2.clock.Add(account.SignChallengeTTL)
	r2.send(c)
	if res := r2.res(signedA); res.Status != account.StatusProven {
		t.Fatalf("at the expiry: %+v", res)
	}
}

// A signed sign-in is proven under the account's current generation, and
// sign out everywhere still ends one that was not redeemed: the proof
// carries its generation (#1020 F2).
func TestAccount1018M1b_SignedProofBoundToGeneration(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(loginA)
	r.send(account.Command{RequestID: writeA, Op: account.OpSignOutAll, AccountID: aid, Gen: r.gen(aid)})
	if r.gen(aid) != 2 {
		t.Fatalf("generation %d after sign out everywhere, want 2", r.gen(aid))
	}
	provenGen := func(id string) int64 {
		var g int64
		if err := r.store.db.QueryRow(`SELECT proven_gen FROM account_proofs WHERE request_id = ?`, id).Scan(&g); err != nil {
			t.Fatal(err)
		}
		return g
	}
	r.send(r.signedLogin(signedA, r.priv, account.SignChallengeTTL))
	if g := provenGen(signedA); g != 2 {
		t.Fatalf("proven under generation %d, want the account's 2", g)
	}
	r.send(account.Command{RequestID: writeB, Op: account.OpSignOutAll, AccountID: aid, Gen: 2})
	if r.gen(aid) == provenGen(signedA) {
		t.Fatalf("generation %d did not move past the proof's", r.gen(aid))
	}
}
