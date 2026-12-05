package main

import (
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1170 owner decision 2026-12-05 — the sign-in touch, the writer side.

func (r *accountRig) touch(aid string, gen int64) account.Result {
	r.t.Helper()
	id := nextID()
	r.send(account.Command{RequestID: id, Op: account.OpSignInTouch, AccountID: aid, Gen: gen})
	return r.res(id)
}

func (r *accountRig) lastLogin(aid string) int64 {
	r.t.Helper()
	return int64(r.count(`SELECT last_login_at FROM accounts WHERE account_id = ?`, aid))
}

// The touch moves the column retention reads, so an account used only by
// passkey (or a companion signature) is kept; it never moves it back.
func TestSignInTouch1170_MovesTheInactivityClock(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(loginA)
	start := r.lastLogin(aid)
	r.clock = r.clock.Add(23 * 30 * 24 * time.Hour) // 23 months without an on-air sign-in
	if res := r.touch(aid, 1); res.Status != account.RequestDone {
		t.Fatalf("touch: %+v", res)
	}
	if got := r.lastLogin(aid); got != r.clock.UnixMilli() || got <= start {
		t.Fatalf("last sign-in %d, want %d", got, r.clock.UnixMilli())
	}
	// Two more months: inactive for 25 months by the on-air proof, but
	// touched 2 months ago, so retention keeps it.
	r.clock = r.clock.Add(2 * 30 * 24 * time.Hour)
	r.acc.Prune(t.Context())
	if r.count(`SELECT COUNT(*) FROM accounts WHERE account_id = ?`, aid) != 1 {
		t.Fatal("a touched account was pruned as inactive")
	}
	// Idempotent and never backwards: a late, older touch changes nothing.
	touched := r.lastLogin(aid)
	if res := r.touch(aid, 1); res.Status != account.RequestDone || r.lastLogin(aid) != r.clock.UnixMilli() {
		t.Fatalf("second touch: %+v", res)
	}
	r.clock = time.UnixMilli(touched).Add(-time.Hour)
	if res := r.touch(aid, 1); res.Status != account.RequestDone || r.lastLogin(aid) <= touched {
		t.Errorf("an older touch moved the clock back: %+v %d", res, r.lastLogin(aid))
	}
}

// Without the touch the same account is pruned: the test above proves the
// touch, not a retention setting.
func TestSignInTouch1170_UntouchedIsPruned(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(loginA)
	r.clock = r.clock.Add(25 * 30 * 24 * time.Hour)
	r.acc.Prune(t.Context())
	if r.count(`SELECT COUNT(*) FROM accounts WHERE account_id = ?`, aid) != 0 {
		t.Fatal("an untouched account inactive for 25 months was kept")
	}
}

// It never creates an account, and never touches a deleted one, one whose
// sessions ended since, or one whose every companion is blacklisted.
func TestSignInTouch1170_NeverCreatesOrRevives(t *testing.T) {
	r := newAccountRig(t, nil)
	ghost := "0123456789abcdef0123456789abcdef"
	if res := r.touch(ghost, 1); res.Status != account.RequestError {
		t.Errorf("an unknown account: %+v", res)
	}
	if r.count(`SELECT COUNT(*) FROM accounts`) != 0 {
		t.Fatal("the touch created an account")
	}

	aid := r.signIn(loginA)
	before := r.lastLogin(aid)
	r.clock = r.clock.Add(48 * time.Hour)
	if res := r.touch(aid, 2); res.Status != account.RequestError || r.lastLogin(aid) != before {
		t.Errorf("an ended session generation: %+v", res)
	}

	hidden := map[string]bool{r.pk: true}
	r.acc.blacklisted = func(pk string) bool { return hidden[pk] }
	if res := r.touch(aid, 1); res.Status != account.RequestDone || r.lastLogin(aid) != before {
		t.Errorf("every companion blacklisted: %+v, last sign-in %d, want %d", res, r.lastLogin(aid), before)
	}
	delete(hidden, r.pk)
	if res := r.touch(aid, 1); res.Status != account.RequestDone || r.lastLogin(aid) != r.clock.UnixMilli() {
		t.Errorf("not blacklisted any more: %+v", res)
	}

	r.send(account.Command{RequestID: writeA, Op: account.OpDelete, AccountID: aid, Gen: 1})
	if res := r.res(writeA); res.Status != account.RequestDone {
		t.Fatalf("delete: %+v", res)
	}
	if res := r.touch(aid, 1); res.Status != account.RequestError || r.count(`SELECT COUNT(*) FROM accounts`) != 0 {
		t.Errorf("a deleted account: %+v", res)
	}
}
