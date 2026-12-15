package main

// Sign-in touch (#1170, owner decision 2026-12-05) — the read-only server
// side; see internal/channelregistry/account/signin_touch.go.

import (
	"log"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
)

// signInTouchCap bounds signInTouched: accounts (and companions) touched
// within the last SignInTouchInterval. Past it nothing more is queued until
// entries expire (the next day's sign-in touches the account then).
const signInTouchCap = 4096

// signInTouch is what a successful sign-in read for touchLastSignIn.
type signInTouch struct {
	aid         string // the account
	gen         int64  // the session's generation
	accountLast int64  // accounts.last_login_at as the sign-in read it
	// The companion that signed with its own key (#1170 R3), and its
	// account_identities.last_login_at (0 when NULL); "" for a passkey,
	// which is no companion.
	iid          string
	identityLast int64
}

// touchLastSignIn keeps the account's last sign-in (accounts.last_login_at,
// which the 24-month inactivity retention reads) fresh after a successful
// sign-in that wrote nothing else: the passkey sign-in, and the companion
// signature sign-in (#1172), which also moves that companion's own last
// sign-in, the line #/account shows (#1170 R3). Call it once the session
// token is minted.
//
// It queues account.OpSignInTouch to the ingestor (the server stays
// read-only, #1283) at most once per account, or per companion, per
// SignInTouchInterval: not at all when the rows read show a sign-in within
// the interval, and otherwise only when this server has not queued one for
// the same account or companion within it (signInTouched, bounded by
// signInTouchCap), so 50 sign-ins in a day queue at most one command.
//
// Best effort and never in the way: it is not an owner's request and is not
// charged to a write window, but it only uses the bottom half of
// MaxQueuedRequests, so touches can never take the room owners' own writes
// need. A full queue skips it silently, without using up the day (the next
// sign-in tries again); the sign-in itself has succeeded already.
func (a *accountService) touchLastSignIn(st signInTouch, nowMs int64) {
	interval := account.SignInTouchInterval.Milliseconds()
	due := nowMs-st.accountLast >= interval || (st.iid != "" && nowMs-st.identityLast >= interval)
	if a.queue == nil || !due {
		return
	}
	cmd := account.Command{RequestID: a.newRequestID(), Op: account.OpSignInTouch, AccountID: st.aid, Gen: st.gen, IdentityID: st.iid, CreatedAt: nowMs}
	if cmd.Validate() != nil {
		return
	}
	// A companion has its own day, so a second companion of the account
	// signing in the same day still gets its row touched.
	key := st.aid
	if st.iid != "" {
		key += "/" + st.iid
	}
	prev, had, ok := a.reserveSignInTouch(key, nowMs, interval)
	if !ok {
		return
	}
	// The file is written outside claimMu; the reservation keeps a
	// concurrent sign-in of the same account from queuing a second one.
	if err := a.queue.EnqueueValue(cmd.RequestID, cmd, max(1, a.limits.MaxQueuedRequests/2)); err != nil {
		if err != channelregistry.ErrQueueFull {
			log.Printf("[accounts] the sign-in touch was skipped: %s", capErr(err, cmd.RequestID))
		}
		a.claimMu.Lock()
		if a.signInTouched[key] == nowMs {
			if had {
				a.signInTouched[key] = prev
			} else {
				delete(a.signInTouched, key)
			}
		}
		a.claimMu.Unlock()
	}
}

// reserveSignInTouch records a touch of key (an account id, or account id
// "/" companion id) at nowMs unless one was
// recorded within interval or signInTouched is full of live entries; prev
// and had are the entry it replaced, for undoing it when the queue refuses.
func (a *accountService) reserveSignInTouch(key string, nowMs, interval int64) (prev int64, had, ok bool) {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	prev, had = a.signInTouched[key]
	if had && nowMs-prev < interval {
		return prev, had, false
	}
	if a.signInTouched == nil {
		a.signInTouched = map[string]int64{}
	}
	if !had && len(a.signInTouched) >= signInTouchCap {
		for k, t := range a.signInTouched {
			if nowMs-t >= interval {
				delete(a.signInTouched, k)
			}
		}
		if len(a.signInTouched) >= signInTouchCap {
			return 0, false, false
		}
	}
	a.signInTouched[key] = nowMs
	return prev, had, true
}

// newRequestID is the request id of a command the server queues on its own.
func (a *accountService) newRequestID() string {
	if a.requestID != nil {
		return a.requestID()
	}
	return channelregistry.NewID()
}
