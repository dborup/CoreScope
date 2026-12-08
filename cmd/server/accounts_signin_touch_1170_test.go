package main

import (
	"fmt"
	"net/http"
	"strings"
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
	if c := touches[0]; c.AccountID != accAID || c.Gen != 1 || c.IdentityID != "" || c.Validate() != nil {
		t.Errorf("touch %+v (a passkey is no companion: it names none)", c)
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
	a.touchLastSignIn(signInTouch{aid: accAID, gen: 1}, nowMs)
	if n := len(a.signInTouched); n != signInTouchCap || len(e.queuedOps(account.OpSignInTouch)) != 0 {
		t.Errorf("past the cap: %d entries, %d queued", n, len(e.queuedOps(account.OpSignInTouch)))
	}
	a.touchLastSignIn(signInTouch{aid: accAID, gen: 1}, nowMs+account.SignInTouchInterval.Milliseconds())
	if n := len(a.signInTouched); n != 1 || len(e.queuedOps(account.OpSignInTouch)) != 1 {
		t.Errorf("a day later: %d entries, %d queued; want the expired ones dropped and one touch", n, len(e.queuedOps(account.OpSignInTouch)))
	}
}

// #1170 R3: a companion signature sign-in also names the companion in the
// touch, so the ingestor moves that companion's own last sign-in (its
// "Last sign-in" line on #/account) and not only the account's. Once per
// companion per day, with the same rule as the account: nothing when the
// rows read at sign-in already show a sign-in within the day.
func TestSignInTouch1170_SignatureTouchesTheCompanion(t *testing.T) {
	e, pk, priv := newM2Env(t, nil) // account and companion signed in 1 h ago
	// A companion added by its signature has never signed in itself.
	if _, err := e.srv.db.conn.Exec(`UPDATE account_identities SET last_login_at = NULL WHERE account_id = ?`, accAID); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		e.m2SignIn(pk, priv)
		e.now = e.now.Add(10 * time.Minute)
	}
	touches := e.queuedOps(account.OpSignInTouch)
	if len(touches) != 1 {
		t.Fatalf("%d sign-in touches after 3 signature sign-ins, want 1", len(touches))
	}
	if c := touches[0]; c.AccountID != accAID || c.Gen != 1 || c.IdentityID != identityIDOf(accAID) || c.Validate() != nil {
		t.Fatalf("touch %+v, want one naming companion %s", c, identityIDOf(accAID))
	}

	// A second companion of the account, the same day: its own touch.
	pkB, privB := m2Key(6)
	iidB := strings.Repeat("1e", 16)
	e.addCompanion1129(accAID, iidB, pkB, "Anna pocket", e.now.UnixMilli())
	e.m2SignIn(pkB, privB)
	e.m2SignIn(pkB, privB)
	ids := map[string]int{}
	for _, c := range e.queuedOps(account.OpSignInTouch) {
		ids[c.IdentityID]++
	}
	if len(ids) != 2 || ids[identityIDOf(accAID)] != 1 || ids[iidB] != 1 {
		t.Fatalf("touches by companion %v, want one each", ids)
	}

	// Once the ingestor applied them, the rows show today's sign-in:
	// nothing more is queued, also after a restart emptied the guard.
	e.drain()
	e.now = e.now.Add(account.SignInTouchInterval / 2)
	if _, err := e.srv.db.conn.Exec(`UPDATE account_identities SET last_login_at = ? WHERE account_id = ?`, e.now.Add(-time.Hour).UnixMilli(), accAID); err != nil {
		t.Fatal(err)
	}
	e.svc.claimMu.Lock()
	e.svc.signInTouched = nil // as after a restart
	e.svc.claimMu.Unlock()
	e.m2SignIn(pk, priv)
	e.m2SignIn(pkB, privB)
	if n := len(e.queuedOps(account.OpSignInTouch)); n != 0 {
		t.Errorf("%d touches with both rows signed in within the day", n)
	}
}
