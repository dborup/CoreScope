package main

import (
	"context"
	"crypto/ed25519"
	"database/sql"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1129 — several companions per account, the writer side. TEST keys only
// (testKey): companion 1 is the rig's own key, the others are switched in
// with use.

// use makes companion i the rig's key: the next advert is signed by it.
func (r *accountRig) use(i byte) {
	r.pub, r.priv = testKey(i)
	r.pk = hex.EncodeToString(r.pub)
}

var idSeq int

func nextID() string {
	idSeq++
	return fmt.Sprintf("%016x", 0xd00000+idSeq)
}

// addSigned queues identity-add-signed of the rig's current companion to
// account aid under generation gen, signed by that companion.
func (r *accountRig) addSigned(aid string, gen int64) (string, account.Result) {
	r.t.Helper()
	_, msg, err := account.NewAddIdentityChallenge(testSignHost, r.pk, r.clock.Add(account.SignChallengeTTL).UnixMilli())
	if err != nil {
		r.t.Fatal(err)
	}
	id := nextID()
	r.send(account.Command{RequestID: id, Op: account.OpIdentityAddSigned, AccountID: aid, Gen: gen, PubKey: r.pk,
		Challenge: msg, Signature: hex.EncodeToString(ed25519.Sign(r.priv, []byte(msg)))})
	return id, r.res(id)
}

// addByCode queues identity-add of the rig's current companion to aid;
// advert says whether the companion then sends its advert with the code.
func (r *accountRig) addByCode(aid string, gen int64, advert bool) string {
	r.t.Helper()
	id := nextID()
	r.send(account.Command{RequestID: id, Op: account.OpIdentityAdd, AccountID: aid, Gen: gen, PubKey: r.pk, Code: loginCode})
	if res := r.res(id); res.Status != account.StatusPending {
		r.t.Fatalf("identity-add result %+v", res)
	}
	if advert {
		r.typedAdvert(advChat, "Pocket "+loginCode, false)
	}
	return id
}

func (r *accountRig) identities(aid string) int {
	return r.count(`SELECT COUNT(*) FROM account_identities WHERE account_id = ?`, aid)
}

func (r *accountRig) identityOf(pk string) string {
	r.t.Helper()
	var aid string
	err := r.store.db.QueryRow(`SELECT account_id FROM account_identities WHERE pubkey = ?`, pk).Scan(&aid)
	if err != nil && err != sql.ErrNoRows {
		r.t.Fatal(err)
	}
	return aid
}

func (r *accountRig) refusal(id string) string {
	r.t.Helper()
	var ref sql.NullString
	if err := r.store.db.QueryRow(`SELECT refusal FROM account_proofs WHERE request_id = ?`, id).Scan(&ref); err != nil {
		r.t.Fatal(err)
	}
	return ref.String
}

// A second and a third companion, added with each proof, sign in to the
// same account, by code and by signature.
func TestAccount1129_SecondCompanionSignsInToSameAccount(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())
	pk1 := r.pk

	r.use(2)
	pk2 := r.pk
	if _, res := r.addSigned(aid, 1); res.Status != account.StatusProven {
		t.Fatalf("signed add: %+v", res)
	}
	r.use(3)
	pk3 := r.pk
	id := r.addByCode(aid, 1, true)
	if st, _ := r.proof(id); st != account.StatusProven || r.refusal(id) != "" {
		t.Fatalf("code add: %s refusal %q", st, r.refusal(id))
	}
	for _, pk := range []string{pk1, pk2, pk3} {
		if got := r.identityOf(pk); got != aid {
			t.Fatalf("companion %s… is on %q, want %q", pk[:8], got, aid)
		}
	}
	if r.count(`SELECT COUNT(*) FROM accounts`) != 1 {
		t.Fatal("adding a companion made another account")
	}
	// Companions 3 and 2 sign in by code: same account. (A signature sign-in
	// never reaches the ingestor since #1170: the server mints it itself.)
	r.clock = r.clock.Add(time.Minute)
	if got := r.signIn(nextID()); got != aid {
		t.Fatalf("companion 3 signed in to %q, want %q", got, aid)
	}
	var last int64
	r.store.db.QueryRow(`SELECT last_login_at FROM account_identities WHERE pubkey = ?`, pk3).Scan(&last)
	if last != r.clock.UnixMilli() {
		t.Fatal("the companion's last sign-in was not refreshed")
	}
	r.use(2)
	if got := r.signIn(nextID()); got != aid {
		t.Fatalf("companion 2 signed in to %q, want %q", got, aid)
	}
	// An unknown companion still creates a new account.
	r.use(4)
	if got := r.signIn(nextID()); got == aid || !account.ValidAccountID(got) {
		t.Fatalf("a new companion signed in to %q", got)
	}
}

// L2 of the #1129 review: the server checks nodeBlacklist when it issues an
// add code or challenge and when a signed add arrives, so a key blacklisted
// after that is refused here, when the proof completes: the proven code
// expires unused, the signed add answers its refusal, and nothing is added.
// Another companion of the same account is still added.
func TestAccount1129_BlacklistedSinceTheCodeIsNotAdded(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())
	hidden := map[string]bool{}
	r.acc.blacklisted = func(pk string) bool { return hidden[pk] }

	r.use(2)
	pk2 := r.pk
	id := r.addByCode(aid, 1, false)
	hidden[pk2] = true // blacklisted after the code was issued
	r.typedAdvert(advChat, "Pocket "+loginCode, false)
	if st, _ := r.proof(id); st != account.StatusExpired || r.identityOf(pk2) != "" {
		t.Fatalf("code add of a key blacklisted since: %s, on %q", st, r.identityOf(pk2))
	}

	r.use(3)
	pk3 := r.pk
	hidden[pk3] = true
	if _, res := r.addSigned(aid, 1); res.Status != account.RequestError || res.Error != errIdentityBlacklisted.Error() ||
		r.identityOf(pk3) != "" {
		t.Fatalf("signed add of a blacklisted key: %+v, on %q", res, r.identityOf(pk3))
	}

	r.use(4)
	if _, res := r.addSigned(aid, 1); res.Status != account.StatusProven || r.identities(aid) != 2 {
		t.Fatalf("a companion not blacklisted: %+v, %d companions", res, r.identities(aid))
	}
}

// The config reads the server's nodeBlacklist key, case- and space-blind.
func TestConfigIsNodeBlacklisted(t *testing.T) {
	c := &Config{NodeBlacklist: []string{" AA11 ", ""}}
	if !c.IsNodeBlacklisted("aa11") || c.IsNodeBlacklisted("bb22") || c.IsNodeBlacklisted("") {
		t.Fatal("IsNodeBlacklisted")
	}
	if (*Config)(nil).IsNodeBlacklisted("aa11") {
		t.Fatal("nil config")
	}
}

// Owner decision 1: a companion that already has its own account is
// refused, never merged, by either proof. Kills the implicit-merge mutant.
func TestAccount1129_KeyOfAnotherAccountIsRefused(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())
	r.use(2)
	other := r.signIn(nextID())
	pk2 := r.pk
	otherGen := r.gen(other)

	_, res := r.addSigned(aid, 1)
	if res.Status != account.RequestError || !strings.Contains(res.Error, "own account") {
		t.Fatalf("signed add of another account's companion: %+v", res)
	}
	id := r.addByCode(aid, 1, true)
	if st, _ := r.proof(id); st != account.StatusProven || r.refusal(id) != account.RefusalTaken {
		t.Fatalf("code add: %s refusal %q, want proven/taken", st, r.refusal(id))
	}
	if got := r.identityOf(pk2); got != other {
		t.Fatalf("companion 2 moved to %q (want it on %q): an implicit merge", got, other)
	}
	if r.identities(aid) != 1 || r.identities(other) != 1 || r.gen(other) != otherGen {
		t.Fatalf("identities %d/%d gen %d: the other account changed", r.identities(aid), r.identities(other), r.gen(other))
	}
	if r.count(`SELECT COUNT(*) FROM accounts`) != 2 {
		t.Fatal("an account disappeared")
	}
	// A companion that is on this account already is told so.
	r.use(1)
	if _, res := r.addSigned(aid, 1); res.Status != account.RequestError || !strings.Contains(res.Error, "on your account already") {
		t.Fatalf("adding the account's own companion: %+v", res)
	}
}

// Owner decision 2: no companion is added without a fresh proof from it,
// made under the session's generation. Kills the "add without a proof"
// mutant.
func TestAccount1129_AddNeedsAFreshProof(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())
	r.use(2)
	// The command alone adds nothing; nor does an advert without the code,
	// nor a re-received copy of an old advert, nor a repeater advert.
	id := r.addByCode(aid, 1, false)
	if r.identityOf(r.pk) != "" {
		t.Fatal("the companion was added on the request alone")
	}
	raw := r.typedAdvert(advChat, "Pocket", false)
	r.ingest(raw)
	r.typedAdvert(advRepeater, "Pocket "+loginCode, false)
	if st, _ := r.proof(id); st != account.StatusPending || r.identityOf(r.pk) != "" {
		t.Fatalf("added without the companion's advert with the code: %s", st)
	}
	// Another companion's advert with the code proves nothing either.
	pk2 := r.pk
	r.use(3)
	r.typedAdvert(advChat, "Pocket "+loginCode, false)
	if r.identityOf(pk2) != "" || r.identityOf(r.pk) != "" {
		t.Fatal("another companion's advert added a companion")
	}
	// A request under an ended generation is refused; a sign-out
	// everywhere expires a waiting code.
	r.use(2)
	r.send(account.Command{RequestID: nextID(), Op: account.OpSignOutAll, AccountID: aid, Gen: 1})
	if st, _ := r.proof(id); st != account.StatusExpired {
		t.Fatalf("a waiting add code survived sign-out everywhere: %s", st)
	}
	r.typedAdvert(advChat, "Pocket "+loginCode, false)
	if r.identityOf(r.pk) != "" {
		t.Fatal("an expired code added the companion")
	}
	stale := nextID()
	r.send(account.Command{RequestID: stale, Op: account.OpIdentityAdd, AccountID: aid, Gen: 1, PubKey: r.pk, Code: loginCode})
	if res := r.res(stale); res.Status != account.RequestError {
		t.Fatalf("an add under an old generation: %+v", res)
	}
	if _, res := r.addSigned(aid, 1); res.Status != account.RequestError || r.identityOf(r.pk) != "" {
		t.Fatalf("a signed add under an old generation: %+v", res)
	}
	// A signed challenge adds once: its nonce cannot be used again.
	_, msg, _ := account.NewAddIdentityChallenge(testSignHost, r.pk, r.clock.Add(time.Minute).UnixMilli())
	sig := hex.EncodeToString(ed25519.Sign(r.priv, []byte(msg)))
	first := nextID()
	r.send(account.Command{RequestID: first, Op: account.OpIdentityAddSigned, AccountID: aid, Gen: 2, PubKey: r.pk, Challenge: msg, Signature: sig})
	if res := r.res(first); res.Status != account.StatusProven {
		t.Fatalf("signed add: %+v", res)
	}
	r.send(account.Command{RequestID: nextID(), Op: account.OpIdentityRemove, AccountID: aid, Gen: 2,
		IdentityID: r.identityID(r.pk)})
	again := nextID()
	r.send(account.Command{RequestID: again, Op: account.OpIdentityAddSigned, AccountID: aid, Gen: 3, PubKey: r.pk, Challenge: msg, Signature: sig})
	if res := r.res(again); res.Status != account.RequestError || r.identityOf(r.pk) != "" {
		t.Fatalf("a replayed add challenge: %+v", res)
	}
	// An expired challenge adds nothing.
	_, old, _ := account.NewAddIdentityChallenge(testSignHost, r.pk, r.clock.Add(-time.Second).UnixMilli())
	late := nextID()
	r.send(account.Command{RequestID: late, Op: account.OpIdentityAddSigned, AccountID: aid, Gen: 3, PubKey: r.pk, Challenge: old,
		Signature: hex.EncodeToString(ed25519.Sign(r.priv, []byte(old)))})
	if res := r.res(late); res.Status != account.RequestError || r.identityOf(r.pk) != "" {
		t.Fatalf("an expired add challenge: %+v", res)
	}
}

// #1172 F5: the ingestor re-checks that the challenge names the signing
// key. Companion 2's own valid signature over a challenge naming
// companion 3 adds neither of them.
func TestAccount1172_AddChallengeMustNameTheSigner(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())
	r.use(3)
	pk3 := r.pk
	r.use(2)
	_, msg, err := account.NewAddIdentityChallenge(testSignHost, pk3, r.clock.Add(time.Minute).UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	id := nextID()
	r.send(account.Command{RequestID: id, Op: account.OpIdentityAddSigned, AccountID: aid, Gen: 1, PubKey: r.pk,
		Challenge: msg, Signature: hex.EncodeToString(ed25519.Sign(r.priv, []byte(msg)))})
	if res := r.res(id); res.Status != account.RequestError {
		t.Fatalf("a challenge naming another companion: %+v", res)
	}
	if r.identityOf(r.pk) != "" || r.identityOf(pk3) != "" || r.identities(aid) != 1 {
		t.Fatal("a challenge naming another companion added one")
	}
	// The same companion's challenge naming itself is added.
	if _, res := r.addSigned(aid, 1); res.Status != account.StatusProven || r.identityOf(r.pk) != aid {
		t.Fatalf("control: the signer's own challenge: %+v", res)
	}
}

func (r *accountRig) identityID(pk string) string {
	r.t.Helper()
	var id string
	if err := r.store.db.QueryRow(`SELECT identity_id FROM account_identities WHERE pubkey = ?`, pk).Scan(&id); err != nil {
		r.t.Fatal(err)
	}
	return id
}

func TestAccount1129_Cap(t *testing.T) {
	r := newAccountRig(t, &account.Config{MaxIdentities: 2})
	aid := r.signIn(nextID())
	r.use(2)
	if _, res := r.addSigned(aid, 1); res.Status != account.StatusProven {
		t.Fatalf("second companion: %+v", res)
	}
	r.use(3)
	if _, res := r.addSigned(aid, 1); res.Status != account.RequestError || !strings.Contains(res.Error, "maximum number of companions") {
		t.Fatalf("third companion past a cap of 2: %+v", res)
	}
	id := r.addByCode(aid, 1, true)
	if r.refusal(id) != account.RefusalCap || r.identities(aid) != 2 {
		t.Fatalf("code add past the cap: refusal %q, %d companions", r.refusal(id), r.identities(aid))
	}
	// The default is 5.
	if l := (*account.Config)(nil).Limits(); l.MaxIdentities != 5 {
		t.Fatalf("default cap %d", l.MaxIdentities)
	}
}

// Removing a companion ends every session (session_gen + 1) and its waiting
// codes, never removes the last one, and only touches the sender's
// account. Kills the "remove without a session bump" mutant.
func TestAccount1129_RemoveAndLabel(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())
	pk1 := r.pk
	r.use(2)
	r.addSigned(aid, 1)
	pk2 := r.pk
	r.use(5)
	waiting := r.addByCode(aid, 1, false)
	r.use(9)
	other := r.signIn(nextID())

	label := "Pocket"
	r.send(account.Command{RequestID: nextID(), Op: account.OpIdentityLabel, AccountID: aid, Gen: 1, IdentityID: r.identityID(pk2), Label: &label})
	var got sql.NullString
	r.store.db.QueryRow(`SELECT label FROM account_identities WHERE pubkey = ?`, pk2).Scan(&got)
	if got.String != "Pocket" {
		t.Fatalf("label %q", got.String)
	}
	empty := ""
	r.send(account.Command{RequestID: nextID(), Op: account.OpIdentityLabel, AccountID: aid, Gen: 1, IdentityID: r.identityID(pk2), Label: &empty})
	r.store.db.QueryRow(`SELECT label FROM account_identities WHERE pubkey = ?`, pk2).Scan(&got)
	if got.Valid {
		t.Fatal("an empty label did not clear it")
	}
	// Another account's companion is not this account's to remove or label.
	foreign := nextID()
	r.send(account.Command{RequestID: foreign, Op: account.OpIdentityRemove, AccountID: aid, Gen: 1, IdentityID: r.identityID(r.pk)})
	if res := r.res(foreign); res.Status != account.RequestError || r.identityOf(r.pk) != other {
		t.Fatalf("removed another account's companion: %+v", res)
	}

	rm := nextID()
	r.send(account.Command{RequestID: rm, Op: account.OpIdentityRemove, AccountID: aid, Gen: 1, IdentityID: r.identityID(pk2)})
	if res := r.res(rm); res.Status != account.RequestDone {
		t.Fatalf("remove: %+v", res)
	}
	if r.identityOf(pk2) != "" || r.identityOf(pk1) != aid {
		t.Fatal("the wrong companion was removed")
	}
	if r.gen(aid) != 2 {
		t.Fatalf("session_gen %d after a removal, want 2: the stolen companion's sessions live on", r.gen(aid))
	}
	if st, _ := r.proof(waiting); st != account.StatusExpired {
		t.Fatalf("a waiting add code survived the removal: %s", st)
	}
	if r.gen(other) != 1 {
		t.Fatal("the removal ended another account's sessions")
	}
	// The last companion stays: delete the account instead.
	last := nextID()
	r.send(account.Command{RequestID: last, Op: account.OpIdentityRemove, AccountID: aid, Gen: 2, IdentityID: r.identityID(pk1)})
	if res := r.res(last); res.Status != account.RequestError || !strings.Contains(res.Error, "only companion") {
		t.Fatalf("removing the last companion: %+v", res)
	}
	if r.identities(aid) != 1 || r.gen(aid) != 2 {
		t.Fatal("the last companion was removed")
	}
	// The removed companion signs in as a stranger: a new account.
	r.use(2)
	if got := r.signIn(nextID()); got == aid {
		t.Fatal("a removed companion still signs in to the account")
	}
	// Deleting the account deletes its companions.
	r.send(account.Command{RequestID: nextID(), Op: account.OpDelete, AccountID: aid, Gen: 2})
	if r.identityOf(pk1) != "" {
		t.Fatal("a deleted account's companion stayed")
	}
}

// countingQueryer counts the statements signInAccount runs.
type countingQueryer struct {
	queryer
	n int
}

func (c *countingQueryer) QueryRowContext(ctx context.Context, q string, args ...interface{}) *sql.Row {
	c.n++
	return c.queryer.QueryRowContext(ctx, q, args...)
}

func (c *countingQueryer) QueryContext(ctx context.Context, q string, args ...interface{}) (*sql.Rows, error) {
	c.n++
	return c.queryer.QueryContext(ctx, q, args...)
}

func (c *countingQueryer) ExecContext(ctx context.Context, q string, args ...interface{}) (sql.Result, error) {
	c.n++
	return c.queryer.ExecContext(ctx, q, args...)
}

// The sign-in path stays O(1): one indexed lookup and two writes, whether
// the companion is new or one of several on an account.
func TestAccount1129_SignInQueryCount(t *testing.T) {
	r := newAccountRig(t, nil)
	ctx := context.Background()
	run := func(pk string) (string, int) {
		t.Helper()
		tx, err := r.store.db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		c := &countingQueryer{queryer: tx}
		aid, _, err := signInAccount(ctx, c, pk, r.clock.UnixMilli())
		if err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		return aid, c.n
	}
	aid, n := run(r.pk)
	if n != 3 {
		t.Fatalf("a first sign-in ran %d statements, want 3", n)
	}
	r.use(2)
	r.addSigned(aid, 1)
	for i := 0; i < 2; i++ {
		got, n := run(r.pk)
		if got != aid || n != 3 {
			t.Fatalf("a second companion's sign-in: account %q, %d statements (want %q, 3)", got, n, aid)
		}
	}
}
