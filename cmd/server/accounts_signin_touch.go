package main

// Sign-in touch (#1170, owner decision 2026-12-05) — the read-only server
// side; see internal/channelregistry/account/signin_touch.go.

import (
	"log"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
)

// signInTouchCap bounds signInTouched: accounts touched within the last
// SignInTouchInterval. Past it nothing more is queued until entries expire
// (the next day's sign-in touches the account then).
const signInTouchCap = 4096

// touchLastSignIn keeps account aid's last sign-in (accounts.last_login_at,
// which the 24-month inactivity retention reads) fresh after a successful
// sign-in that wrote nothing else: the passkey sign-in, and the companion
// signature sign-in (#1172). Call it once the session token is minted, with
// the session's generation gen and the last_login_at the sign-in read from
// the account row (lastLoginMs).
//
// It queues account.OpSignInTouch to the ingestor (the server stays
// read-only, #1283) at most once per account per SignInTouchInterval: not at
// all when lastLoginMs is within the interval, and otherwise only when this
// server has not queued one for aid within it (signInTouched, bounded by
// signInTouchCap), so 50 sign-ins in a day queue at most one command.
//
// Best effort and never in the way: it is not an owner's request and is not
// charged to a write window, but it only uses the bottom half of
// MaxQueuedRequests, so touches can never take the room owners' own writes
// need. A full queue skips it silently, without using up the day (the next
// sign-in tries again); the sign-in itself has succeeded already.
func (a *accountService) touchLastSignIn(aid string, gen, lastLoginMs, nowMs int64) {
	interval := account.SignInTouchInterval.Milliseconds()
	if a.queue == nil || nowMs-lastLoginMs < interval {
		return
	}
	cmd := account.Command{RequestID: channelregistry.NewID(), Op: account.OpSignInTouch, AccountID: aid, Gen: gen, CreatedAt: nowMs}
	if cmd.Validate() != nil {
		return
	}
	prev, had, ok := a.reserveSignInTouch(aid, nowMs, interval)
	if !ok {
		return
	}
	// The file is written outside claimMu; the reservation keeps a
	// concurrent sign-in of the same account from queuing a second one.
	if err := a.queue.EnqueueValue(cmd.RequestID, cmd, max(1, a.limits.MaxQueuedRequests/2)); err != nil {
		if err != channelregistry.ErrQueueFull {
			log.Printf("[accounts] the sign-in touch was skipped: %v", err)
		}
		a.claimMu.Lock()
		if a.signInTouched[aid] == nowMs {
			if had {
				a.signInTouched[aid] = prev
			} else {
				delete(a.signInTouched, aid)
			}
		}
		a.claimMu.Unlock()
	}
}

// reserveSignInTouch records a touch of aid at nowMs unless one was
// recorded within interval or signInTouched is full of live entries; prev
// and had are the entry it replaced, for undoing it when the queue refuses.
func (a *accountService) reserveSignInTouch(aid string, nowMs, interval int64) (prev int64, had, ok bool) {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	prev, had = a.signInTouched[aid]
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
	a.signInTouched[aid] = nowMs
	return prev, had, true
}
