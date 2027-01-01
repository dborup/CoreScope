package account

import "strings"

// Companion Scouts (owner decisions 2026-12-31). A Scout is an observer
// that reports a downlink state (docs/specs/gateway-downlink.md §6); its
// observer id is its node's public key. Two rules follow for a companion
// whose key is a Scout:
//
//   - It can be linked like a repeater or room, by a code in its name and
//     its own advert: the link proves that the account controls the
//     node's name and advert, which is what owning a Scout means. A plain
//     companion stays an identity, never a node to own. Only by a code: a
//     companion has no admin login, so an admin-login link stays repeater
//     and room only.
//   - Its key never signs in and is never added as a companion while it is
//     a Scout, nor for ScoutSignInBlockDays after its last downlink status:
//     a Scout's key sits on a device that is on a network, so it is not
//     taken as a sign-in key. A session that exists is not ended: the rule
//     applies when a session is made and when a companion is added. The
//     period counts from the last downlink status, not from the state now;
//     it is how long an owner who moved their key off the Scout waits
//     before that key signs in.
//
// The two rules read a Scout differently. The link rule asks for a
// downlink state now, of any age: the state stays until a later status
// without the downlink object clears it, so a Scout that went silent stays
// linkable. That does no harm: a link still needs the key's own advert
// with the code, and the gateway sends only through an observer whose
// status is recent. The sign-in rule asks for a downlink status within the
// period, whatever the state now.

// ScoutSignInBlockDays is how long after a key's last downlink status it
// still cannot sign in or be added as a companion.
const ScoutSignInBlockDays = 7

// LinkableRole reports whether a node of role (as the nodes table stores
// it) can be linked by a code: a repeater or room always, a companion only
// while it is a Scout (scout: ScoutNowSQL found it).
func LinkableRole(role string, scout bool) bool {
	switch strings.ToLower(role) {
	case "repeater", "room":
		return true
	case "companion":
		return scout
	}
	return false
}

// ScoutNowSQL answers whether a key's observer reports a downlink state now:
// 1 or 0. Args: the key upper-case, then lower-case (ids are stored as
// their topics spell them; IN keeps the primary key's index).
const ScoutNowSQL = `SELECT EXISTS(SELECT 1 FROM observers WHERE id IN (?, ?) AND downlink_state IS NOT NULL)`

// ScoutShownSQL is ScoutNowSQL for an answer without a session (the node
// page's mark): a Scout whose state is off is left out, as every signed-in
// user's observer list leaves it out (docs/specs/gateway-downlink.md). Same
// args.
const ScoutShownSQL = `SELECT EXISTS(SELECT 1 FROM observers WHERE id IN (?, ?) AND downlink_state IS NOT NULL AND downlink_state <> 'off')`

// ScoutSinceSQL answers whether a key's observer reported a downlink state
// at or after a Unix second: 1 or 0. Args: the key upper-case, lower-case,
// then ScoutSignInCutoff.
func ScoutSinceSQL(withSeen bool) string {
	return `SELECT EXISTS(SELECT 1 FROM observers WHERE id IN (?, ?) AND ` + ScoutSeenColumn(withSeen) + ` >= ?)`
}

// ScoutSeenColumn is the time of an observer's last downlink status, the
// value ScoutSinceSQL compares with the cutoff. downlink_seen_at is never
// cleared, but an ingestor older than the column moves only downlink_at
// (after a rollback), so the later of the two counts; either may be NULL,
// and SQLite's MAX of a NULL is NULL, hence the zeros. withSeen false is
// for a database that does not have the column yet, where only the current
// state's time counts.
func ScoutSeenColumn(withSeen bool) string {
	if withSeen {
		return "MAX(COALESCE(downlink_seen_at, 0), COALESCE(downlink_at, 0))"
	}
	return "downlink_at"
}

// ScoutSignInCutoff is the Unix second from which a downlink status blocks
// a key's sign-in: ScoutSignInBlockDays before nowMs.
func ScoutSignInCutoff(nowMs int64) int64 { return nowMs/1000 - ScoutSignInBlockDays*86400 }
