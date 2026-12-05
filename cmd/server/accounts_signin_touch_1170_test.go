package main

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1170 owner decision 2026-12-05 — the sign-in touch, the read-only
// server side: a passkey sign-in queues signin-touch at most once per
// account per day, skips it when the account row already shows a sign-in
// within the day, and never fails the sign-in over it.

// passkeyAccount is a signed-in account with one stored passkey whose last
// sign-in (accounts.last_login_at, test fixture) was ago.
func passkeyAccount(t *testing.T, mod func(*account.Config), ago time.Duration) (*acc1018Env, *softAuth) {
	t.Helper()
	e := newPasskeyEnv(t, mod)
	tok := e.signedIn(pk789("a"))
	sa := newSoftAuth(t, 1)
	e.register(sa, tok)
	e.drain()
	if _, err := e.srv.db.conn.Exec(`UPDATE accounts SET last_login_at = ? WHERE account_id = ?`, e.now.Add(-ago).UnixMilli(), accAID); err != nil {
		t.Fatal(err)
	}
	return e, sa
}

func TestSignInTouch1170_OncePerDay(t *testing.T) {
	e, sa := passkeyAccount(t, nil, 30*24*time.Hour)
	for i := 0; i < 50; i++ {
		if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
			t.Fatalf("sign-in %d: %d %s", i, w.Code, w.Body)
		}
		e.now = e.now.Add(10 * time.Minute) // 50 sign-ins within 9 h
	}
	touches := e.queuedOps(account.OpSignInTouch)
	if len(touches) != 1 {
		t.Fatalf("%d sign-in touches after 50 sign-ins in a day, want 1", len(touches))
	}
	if c := touches[0]; c.AccountID != accAID || c.Gen != 1 || c.Validate() != nil {
		t.Errorf("touch %+v", c)
	}
	// The ingestor has not applied it yet (the row still says 30 days ago):
	// the in-memory guard alone holds the second one back.
	e.now = e.now.Add(account.SignInTouchInterval)
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Fatalf("next-day sign-in: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpSignInTouch)); n != 2 {
		t.Errorf("%d sign-in touches after a day, want 2", n)
	}
}

// The account row read at sign-in already shows a sign-in within the day
// (an on-air proof, or a touch the ingestor applied): nothing is queued,
// also after a restart emptied the in-memory guard.
func TestSignInTouch1170_RowWithinADaySkips(t *testing.T) {
	e, sa := passkeyAccount(t, nil, 23*time.Hour)
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Fatalf("sign-in: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpSignInTouch)); n != 0 {
		t.Errorf("%d touches for a sign-in 23 h after the last", n)
	}
	e.now = e.now.Add(2 * time.Hour)
	e.rebuild()
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Fatalf("sign-in: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpSignInTouch)); n != 1 {
		t.Errorf("%d touches 25 h after the last sign-in, want 1", n)
	}
}

// A full queue skips the touch silently: the sign-in succeeds, nothing is
// queued, and the guard is not used up, so the next sign-in once the queue
// drained queues it. The touch keeps the top half of MaxQueuedRequests free
// for the owners' own writes.
func TestSignInTouch1170_FullQueueStillSignsIn(t *testing.T) {
	e, sa := passkeyAccount(t, func(c *account.Config) { c.MaxQueuedRequests = 4 }, 30*24*time.Hour)
	for _, id := range []string{"f000000000000001", "f000000000000002"} { // half of 4
		if err := e.svc.queue.EnqueueValue(id, account.Command{RequestID: id}, 10); err != nil {
			t.Fatal(err)
		}
	}
	w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV)
	if w.Code != http.StatusOK || sessionCookie(w) == nil {
		t.Fatalf("sign-in with a full queue: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpSignInTouch)); n != 0 {
		t.Fatalf("%d touches queued into a full queue", n)
	}
	e.drain()
	e.now = e.now.Add(time.Minute)
	if w := e.passkeySignIn(sa, pkOrigin, pkRPID, afUP|afUV); w.Code != http.StatusOK {
		t.Fatalf("sign-in: %d %s", w.Code, w.Body)
	}
	if n := len(e.queuedOps(account.OpSignInTouch)); n != 1 {
		t.Errorf("%d touches once the queue drained, want 1", n)
	}
}

// The guard is bounded: at signInTouchCap it drops entries older than the
// interval, and while every entry is live it queues and remembers nothing
// more, so it never grows past the cap.
func TestSignInTouch1170_GuardBounded(t *testing.T) {
	e := newPasskeyEnv(t, nil)
	a := e.svc
	nowMs := e.now.UnixMilli()
	aid := func(i int) string { return fmt.Sprintf("%032x", i) }
	a.signInTouched = map[string]int64{}
	for i := 0; i < signInTouchCap; i++ {
		a.signInTouched[aid(i)] = nowMs
	}
	a.touchLastSignIn(accAID, 1, 0, nowMs)
	if n := len(a.signInTouched); n != signInTouchCap || len(e.queuedOps(account.OpSignInTouch)) != 0 {
		t.Errorf("past the cap: %d entries, %d queued", n, len(e.queuedOps(account.OpSignInTouch)))
	}
	a.touchLastSignIn(accAID, 1, 0, nowMs+account.SignInTouchInterval.Milliseconds())
	if n := len(a.signInTouched); n != 1 || len(e.queuedOps(account.OpSignInTouch)) != 1 {
		t.Errorf("a day later: %d entries, %d queued; want the expired ones dropped and one touch", n, len(e.queuedOps(account.OpSignInTouch)))
	}
}
