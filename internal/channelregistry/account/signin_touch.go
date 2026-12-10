package account

// Sign-in touch (#1170, owner decision 2026-12-05).
//
// Accounts inactive for InactiveAfter (24 months) are deleted by the
// ingestor's retention, which reads accounts.last_login_at. The on-air proof
// writes that column because it is a write anyway; a passkey sign-in (and
// the companion-signature sign-in of #1172) is checked from reads alone and
// would otherwise never move it, so an account used only that way would be
// deleted while in use.
//
// OpSignInTouch moves accounts.last_login_at to the time the ingestor
// applies it. The server queues it after such a sign-in at most once per
// account per SignInTouchInterval (the account row it read already shows
// a sign-in within the interval, or it queued one itself), best effort: a
// full queue skips it and the sign-in still succeeds. It is not an owner's
// request and is never charged to a write window; the server bounds it by
// the interval and by a queue cap below the one owners' writes use.
//
// The ingestor applies it idempotently (last_login_at never goes back), only
// to an account that exists at the command's session generation and has at
// least one companion that is not blacklisted. It never creates an account.
//
// A companion signature sign-in also names the companion (IdentityID,
// #1170 R3), and the ingestor then moves that companion's own
// account_identities.last_login_at too, the "Last sign-in" line of its row
// on #/account, with the same never-backwards rule; only a companion of
// that account that is not blacklisted. The server queues such a touch once
// per companion per SignInTouchInterval. A passkey names no companion.

import "time"

// OpSignInTouch records a sign-in that wrote nothing else. No fields beyond
// AccountID, Gen and, for a companion signature sign-in, IdentityID.
const OpSignInTouch = "signin-touch"

// SignInTouchInterval is how seldom one account's sign-in is written.
const SignInTouchInterval = 24 * time.Hour
