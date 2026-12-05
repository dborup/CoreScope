package main

import (
	"database/sql"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1170 M1 — passkeys, the writer side.

func passkeysOn() *account.Config {
	on := true
	return &account.Config{Passkeys: &account.PasskeysConfig{Enabled: &on}}
}

const pkHandle = "abcdefabcdefabcdefabcdefabcdef01"

func credID(i int) string {
	return base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf("credential-%08d", i)))
}

func (r *accountRig) addPasskey(aid string, gen int64, i int, handle string) account.Result {
	r.t.Helper()
	id := nextID()
	r.send(account.Command{RequestID: id, Op: account.OpPasskeyAdd, AccountID: aid, Gen: gen, Passkey: &account.Passkey{
		CredentialID: credID(i), PublicKey: base64.RawURLEncoding.EncodeToString([]byte{0xa5, 1, 2, byte(i)}), UserHandle: handle,
		SignCount: 5, Flags: 0x1d, Name: fmt.Sprintf("Key %d", i)}})
	return r.res(id)
}

func (r *accountRig) passkeyCmd(op, aid string, gen int64, i int, count *int64) account.Result {
	r.t.Helper()
	id := nextID()
	r.send(account.Command{RequestID: id, Op: op, AccountID: aid, Gen: gen, CredentialID: credID(i), SignCount: count})
	return r.res(id)
}

func (r *accountRig) passkeys(aid string) int {
	return r.count(`SELECT COUNT(*) FROM account_passkeys WHERE account_id = ?`, aid)
}

func TestPasskeys1170_AddCapAndDuplicates(t *testing.T) {
	r := newAccountRig(t, passkeysOn())
	aid := r.signIn(loginA)
	if res := r.addPasskey(aid, 1, 0, pkHandle); res.Status != account.RequestDone {
		t.Fatalf("add: %+v", res)
	}
	var pub, handle, name string
	var count, flags int64
	var created int64
	var used sql.NullInt64
	if err := r.store.db.QueryRow(`SELECT public_key, user_handle, name, sign_count, flags, created_at, last_used_at FROM account_passkeys WHERE credential_id = ?`,
		credID(0)).Scan(&pub, &handle, &name, &count, &flags, &created, &used); err != nil {
		t.Fatal(err)
	}
	if handle != pkHandle || name != "Key 0" || count != 5 || flags != 0x1d || created != r.clock.UnixMilli() || used.Valid || pub == "" {
		t.Errorf("stored %q %q %d %d %d %v", handle, name, count, flags, created, used)
	}
	if res := r.addPasskey(aid, 1, 0, pkHandle); res.Status != account.RequestError || res.Error != errPasskeyExists.Error() {
		t.Errorf("a second add of the same credential: %+v", res)
	}
	if res := r.addPasskey(aid, 1, 1, strings.Repeat("9", 32)); res.Status != account.RequestError || res.Error != errPasskeyHandle.Error() {
		t.Errorf("another user handle: %+v", res)
	}
	for i := 1; i < account.MaxPasskeys; i++ {
		if res := r.addPasskey(aid, 1, i, pkHandle); res.Status != account.RequestDone {
			t.Fatalf("add %d: %+v", i, res)
		}
	}
	if res := r.addPasskey(aid, 1, 99, pkHandle); res.Status != account.RequestError || res.Error != errTooManyPasskeys.Error() {
		t.Errorf("past the cap: %+v", res)
	}
	if n := r.passkeys(aid); n != account.MaxPasskeys {
		t.Errorf("%d passkeys, want %d", n, account.MaxPasskeys)
	}
	// A credential another account has is refused.
	r.use(2)
	other := r.signIn(loginB)
	if res := r.addPasskey(other, 1, 3, strings.Repeat("8", 32)); res.Status != account.RequestError || res.Error != errPasskeyExists.Error() {
		t.Errorf("another account's credential: %+v", res)
	}
	// A stale generation is refused.
	if res := r.addPasskey(aid, 0+2, 50, pkHandle); res.Status != account.RequestError {
		t.Errorf("stale gen: %+v", res)
	}
}

func TestPasskeys1170_OffRefusesAddOnly(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(loginA)
	if res := r.addPasskey(aid, 1, 0, pkHandle); res.Status != account.RequestError || res.Error != errPasskeysOff.Error() {
		t.Fatalf("add with passkeys off: %+v", res)
	}
	// A passkey stored while it was on can still be removed.
	if _, err := r.store.db.Exec(`INSERT INTO account_passkeys (credential_id, account_id, user_handle, public_key, name, created_at) VALUES (?, ?, ?, 'pQEC', 'Old', 1)`,
		credID(1), aid, pkHandle); err != nil {
		t.Fatal(err)
	}
	if res := r.passkeyCmd(account.OpPasskeyRemove, aid, 1, 1, nil); res.Status != account.RequestDone {
		t.Errorf("remove with passkeys off: %+v", res)
	}
}

func TestPasskeys1170_RemoveEndsSessions(t *testing.T) {
	r := newAccountRig(t, passkeysOn())
	aid := r.signIn(loginA)
	r.addPasskey(aid, 1, 0, pkHandle)
	r.addPasskey(aid, 1, 1, pkHandle)
	r.use(2)
	other := r.signIn(loginB)
	if res := r.passkeyCmd(account.OpPasskeyRemove, other, 1, 0, nil); res.Status != account.RequestError || res.Error != errPasskeyNotFound.Error() {
		t.Errorf("another account removed it: %+v", res)
	}
	if res := r.passkeyCmd(account.OpPasskeyRemove, aid, 1, 0, nil); res.Status != account.RequestDone {
		t.Fatalf("remove: %+v", res)
	}
	if r.passkeys(aid) != 1 || r.gen(aid) != 2 {
		t.Errorf("after remove: %d passkeys, gen %d", r.passkeys(aid), r.gen(aid))
	}
	if r.gen(other) != 1 {
		t.Error("another account's sessions ended")
	}
	// The old session's generation can no longer remove the other one.
	if res := r.passkeyCmd(account.OpPasskeyRemove, aid, 1, 1, nil); res.Status != account.RequestError {
		t.Errorf("remove under the ended session: %+v", res)
	}
}

func TestPasskeys1170_UsedRecordsAndKeepsAccountAlive(t *testing.T) {
	r := newAccountRig(t, passkeysOn())
	aid := r.signIn(loginA)
	r.addPasskey(aid, 1, 0, pkHandle)
	r.clock = r.clock.Add(400 * 24 * time.Hour)
	n := int64(42)
	if res := r.passkeyCmd(account.OpPasskeyUsed, aid, 1, 0, &n); res.Status != account.RequestDone {
		t.Fatalf("used: %+v", res)
	}
	low := int64(3)
	if res := r.passkeyCmd(account.OpPasskeyUsed, aid, 1, 0, &low); res.Status != account.RequestDone {
		t.Fatalf("used: %+v", res)
	}
	var count, used, last int64
	if err := r.store.db.QueryRow(`SELECT p.sign_count, p.last_used_at, a.last_login_at FROM account_passkeys p JOIN accounts a USING (account_id)
		WHERE p.credential_id = ?`, credID(0)).Scan(&count, &used, &last); err != nil {
		t.Fatal(err)
	}
	if count != 42 || used != r.clock.UnixMilli() || last == r.clock.UnixMilli() {
		t.Errorf("count %d (the counter must never go down), used %d, last login %d (the sign-in touch's, not passkey-used's), now %d",
			count, used, last, r.clock.UnixMilli())
	}
	// 400 days of passkey sign-ins: the sign-in touch the server queues
	// with it keeps the account from retention (24 months).
	if res := r.touch(aid, 1); res.Status != account.RequestDone {
		t.Fatalf("touch: %+v", res)
	}
	r.acc.Prune(t.Context())
	if r.count(`SELECT COUNT(*) FROM accounts WHERE account_id = ?`, aid) != 1 {
		t.Error("an account that signs in by passkey was pruned")
	}
	if res := r.passkeyCmd(account.OpPasskeyUsed, aid, 1, 7, &n); res.Status != account.RequestError {
		t.Errorf("an unknown credential: %+v", res)
	}
}

func TestPasskeys1170_DeleteAccountRemovesPasskeys(t *testing.T) {
	r := newAccountRig(t, passkeysOn())
	aid := r.signIn(loginA)
	r.addPasskey(aid, 1, 0, pkHandle)
	r.send(account.Command{RequestID: writeA, Op: account.OpDelete, AccountID: aid, Gen: 1})
	if res := r.res(writeA); res.Status != account.RequestDone {
		t.Fatalf("delete: %+v", res)
	}
	if r.count(`SELECT COUNT(*) FROM account_passkeys`) != 0 {
		t.Error("the deleted account's passkeys are kept")
	}
}

// #1171 review F1: a passkey-add is bound to the generation and the account
// the server's challenge was bound to. One queued under a session that
// ended since (sign out everywhere) stores nothing; the same passkey under
// the current generation is stored, and only on the sender's account.
func TestPasskeys1171_AddBoundToGenerationAndAccount(t *testing.T) {
	r := newAccountRig(t, passkeysOn())
	aid := r.signIn(loginA)
	r.send(account.Command{RequestID: nextID(), Op: account.OpSignOutAll, AccountID: aid, Gen: 1})
	if r.gen(aid) != 2 {
		t.Fatalf("gen %d after sign out everywhere", r.gen(aid))
	}
	if res := r.addPasskey(aid, 1, 0, pkHandle); res.Status != account.RequestError || res.Error != errSessionEnded.Error() {
		t.Errorf("an ended generation's add: %+v", res)
	}
	if n := r.passkeys(aid); n != 0 {
		t.Fatalf("%d passkeys stored from an ended generation", n)
	}
	r.use(2)
	other := r.signIn(loginB)
	if res := r.addPasskey(aid, 2, 0, pkHandle); res.Status != account.RequestDone {
		t.Fatalf("add under the current generation: %+v", res)
	}
	if r.passkeys(aid) != 1 || r.passkeys(other) != 0 {
		t.Errorf("stored %d on the sender, %d on another account", r.passkeys(aid), r.passkeys(other))
	}
}
