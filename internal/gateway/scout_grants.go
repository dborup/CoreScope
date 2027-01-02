package gateway

// Background telemetry through another owner's Scout. A repeater's owner
// may pick a Scout someone else owns; the pick is stored and waits as a
// request, one per (Scout, repeater) pair in gateway_scout_grants, until a
// verified owner of the Scout approves, declines or later stops it. Only
// telemetry's own requests are opened: every other command still goes
// only through an observer whose node the account owns (§9).
//
// ScoutAccess.Runs is the one rule for whether a row may be asked;
// ScoutChoice.Decide is what the two entries (the server's set handler and
// the ingestor's apply) make of an owner's pick. Access comes only from
// ownership and approval, never from a site admin's list.

import (
	"context"
	"time"
)

// A pair's states (gateway_scout_grants.state).
const (
	GrantRequested = "requested"
	GrantApproved  = "approved"
	GrantDeclined  = "declined"
	GrantStopped   = "stopped"
)

// The decisions a verified owner of the Scout may queue
// (TelemetryRequest.Grant).
const (
	GrantApprove = "approve"
	GrantDecline = "decline"
	GrantStop    = "stop"
)

// ValidGrantAction reports whether a is one of the three decisions.
func ValidGrantAction(a string) bool {
	return a == GrantApprove || a == GrantDecline || a == GrantStop
}

// Why a row through a Scout is not asked, or an owner's pick or a Scout
// owner's decision is refused. ReasonObserverNotOwned (messages.go) is
// also the rule's reason for a Scout with no verified owner and for a pair
// with no grant.
const (
	// ReasonGatewayClosed: gateway.allowCompanions leaves the row's account
	// out, or that could not be read.
	ReasonGatewayClosed = "gateway_closed"
	// ReasonSharingOff: gateway.telemetry.sharedScouts is false.
	ReasonSharingOff = "sharing_off"
	// ReasonAwaitingApproval: the pair is requested.
	ReasonAwaitingApproval = "awaiting_approval"
	// ReasonNotApproved: the pair is declined.
	ReasonNotApproved = "not_approved"
	// ReasonScoutClosed: the pair is stopped.
	ReasonScoutClosed = "scout_closed"
	// ReasonRequestLimit: the account already has MaxOpenGrantRequests
	// rows whose pair is requested.
	ReasonRequestLimit = "request_limit"
	// ReasonObserverUnavailable: the observer does not offer downlink now,
	// or (for a request) the public pages hide it.
	ReasonObserverUnavailable = "observer_unavailable"
	// ReasonGrantChanged: the pair is gone, or its state no longer fits
	// the decision (another owner decided first).
	ReasonGrantChanged = "grant_changed"
	// ReasonSharedLimit: the pair is approved, but the Scout's share of its
	// hourly budget for others is 0 (TelemetryLimits.SharedLimit).
	ReasonSharedLimit = "shared_limit"
)

// The limits of asking, constants rather than settings. One request per
// pair comes from the table's key (and one telemetry row per repeater).
const (
	// GrantAskAgainAfter is how long after a decline or a stop the
	// repeater's owner may ask the same Scout again. A Scout owner may
	// approve at any time.
	GrantAskAgainAfter = 30 * 24 * time.Hour
	// MaxOpenGrantRequests bounds an account's open requests, counted as
	// its telemetry rows whose pair is requested.
	MaxOpenGrantRequests = 20
)

// ScoutAccess is what the rule reads about one telemetry row and the Scout
// it is asked through.
type ScoutAccess struct {
	// Closed: gateway.allowCompanions leaves the row's account out.
	Closed bool
	// Owns: the row's account has an active verified link to the Scout's
	// node.
	Owns bool
	// Sharing: gateway.telemetry.sharedScouts.
	Sharing bool
	// ScoutOwned: any account has an active verified link to the Scout's
	// node.
	ScoutOwned bool
	// Grant is the pair's state, "" when it has none.
	Grant string
	// SharedClosed: the Scout's share of its hourly budget for others is
	// 0 (TelemetryLimits.SharedLimit of its own value or the default).
	SharedClosed bool
}

// Runs applies the check-order table: whether the row may be asked, and
// why not. The first line that fits decides:
//
//	the gateway closed to the row's account   no   gateway_closed
//	the row's account owns the Scout          yes
//	sharing off                               no   sharing_off
//	the Scout has no verified owner           no   observer_not_owned
//	the pair is approved, the Scout's share
//	for others 0                              no   shared_limit
//	the pair is approved                      yes
//	the pair is requested                     no   awaiting_approval
//	the pair is declined                      no   not_approved
//	the pair is stopped                       no   scout_closed
//	no pair                                   no   observer_not_owned
func (a ScoutAccess) Runs() (bool, string) {
	switch {
	case a.Closed:
		return false, ReasonGatewayClosed
	case a.Owns:
		return true, ""
	case !a.Sharing:
		return false, ReasonSharingOff
	case !a.ScoutOwned:
		return false, ReasonObserverNotOwned
	}
	switch a.Grant {
	case GrantApproved:
		if a.SharedClosed {
			return false, ReasonSharedLimit
		}
		return true, ""
	case GrantRequested:
		return false, ReasonAwaitingApproval
	case GrantDeclined:
		return false, ReasonNotApproved
	case GrantStopped:
		return false, ReasonScoutClosed
	}
	return false, ReasonObserverNotOwned
}

// Entry is what an owner's pick of a Scout becomes.
type Entry int

const (
	// EntryRefused: nothing is stored; the reason says why.
	EntryRefused Entry = iota
	// EntryRuns: the row is stored and asked.
	EntryRuns
	// EntryRequest: the row is stored and waits for the Scout's owner;
	// the pair is requested.
	EntryRequest
)

// ScoutChoice is an owner's pick of a Scout for a repeater, as the set
// handler and apply see it: the rule's inputs and what bounds a new
// request.
type ScoutChoice struct {
	ScoutAccess
	// Hidden: the public pages hide the Scout (observer blacklist, node
	// blacklist, hidden names). Such a Scout is never asked for.
	Hidden bool
	// DecidedAt is when the pair was last decided (Unix s), for the 30 days
	// after a decline or a stop.
	DecidedAt int64
	// OpenRequests is the account's other telemetry rows whose pair is
	// requested.
	OpenRequests int
	// Auto marks the server's automatic switch of route: it only ever
	// runs, never asks.
	Auto bool
	// Now is the time of the pick (Unix s).
	Now int64
}

// Decide gives runs when the rule lets the row be asked. Otherwise it
// asks the Scout's owner when the Scout is another's with a verified
// owner, sharing is on, the Scout is not hidden, and neither the 30 days
// after a decline or a stop nor the account's open requests stand in the
// way; a pair already requested is the same request, whatever the count.
// Everything else is refused with the table's reason. A hidden Scout is
// judged before its owner, so it answers observer_unavailable whether or
// not an account linked it. An approved pair whose Scout's share for
// others is 0 is stored as one that runs, and stands still with the
// reason shared_limit until the Scout's owners raise it; the automatic
// switch never takes such a route. Nor does it take another owner's Scout
// the public pages hide, approved or not (observer_unavailable), so the
// repeater's public page never names it; the owner's own pick of an
// approved pair through it still runs.
func (c ScoutChoice) Decide() (Entry, string) {
	runs, reason := c.Runs()
	switch {
	case runs && c.Auto && c.Hidden && !c.Owns:
		return EntryRefused, ReasonObserverUnavailable
	case runs:
		return EntryRuns, ""
	case c.Auto, c.Closed, !c.Sharing:
		return EntryRefused, reason
	case c.Hidden:
		return EntryRefused, ReasonObserverUnavailable
	case !c.ScoutOwned:
		return EntryRefused, reason
	}
	switch c.Grant {
	case GrantApproved: // only the share at 0 leaves an approval here
		return EntryRuns, reason
	case GrantRequested:
		return EntryRequest, ""
	case GrantDeclined, GrantStopped:
		if c.Now-c.DecidedAt < int64(GrantAskAgainAfter/time.Second) {
			return EntryRefused, reason
		}
	}
	if c.OpenRequests >= MaxOpenGrantRequests {
		return EntryRefused, ReasonRequestLimit
	}
	return EntryRequest, ""
}

// SQLVerifiedOwner holds when the account (an SQL expression) has an
// active verified link to the node of the Scout observer (an SQL
// expression, either case): one lookup by idx_links_one_active.
func SQLVerifiedOwner(account, observer string) string {
	return `EXISTS (SELECT 1 FROM account_node_links l WHERE l.account_id = ` + account + ` AND l.pubkey = lower(` + observer + `)
		AND l.status = 'active' AND l.tier = 'verified')`
}

// SQLGrantWaits holds for a pair g (requested) that still waits on the
// Scout's owners: a telemetry row points at it (its primary key), and
// that row's account does not own the Scout (a row of an owner runs as
// its own, by the rule's second line). The cleanup deletes the requested
// pairs it does not hold for; the owners' list leaves them out.
func SQLGrantWaits(g string) string {
	return `EXISTS (SELECT 1 FROM gateway_telemetry_nodes t WHERE t.pubkey = ` + g + `.target AND t.observer = ` + g + `.observer
		AND NOT ` + SQLVerifiedOwner("t.account_id", "t.observer") + `)`
}

// ScoutRead is how every place reads the rule's stored inputs for a row:
// the tables it may read, sharing, and the limits that turn a Scout's own
// value into its share for others. The ingestor migrates both tables; the
// server reads each behind its probe flag, so on a database the ingestor
// has not migrated a row has no pair and a Scout no value of its own.
type ScoutRead struct {
	// Grants: gateway_scout_grants may be read.
	Grants bool
	// Settings: gateway_scout_settings may be read.
	Settings bool
	// Sharing is gateway.telemetry.sharedScouts.
	Sharing bool
	// Limits gives a Scout's share (TelemetryLimits.SharedLimit).
	Limits TelemetryLimits
}

// ScoutRead is the reader with c's sharing and limits, reading the tables
// the caller may read.
func (c *Config) ScoutRead(grants, settings bool) ScoutRead {
	return ScoutRead{Grants: grants, Settings: settings, Sharing: c.TelemetrySharedScouts(), Limits: c.TelemetryLimits()}
}

// SQLCols is the four stored inputs of the row of account through the
// Scout observer for target, as SQL expressions (observer upper case, as
// rows keep it; target lower case): whether account owns the Scout's node
// and whether anyone does (active verified links, by idx_links_one_active
// and idx_links_node_active), the pair's state (empty for none; its primary
// key) and the Scout's own value for others' share (-1 for none; its
// primary key). Finish makes a ScoutAccess of them.
func (r ScoutRead) SQLCols(account, observer, target string) string {
	grant, stored := `''`, `-1`
	if r.Grants {
		grant = `COALESCE((SELECT state FROM gateway_scout_grants WHERE observer = ` + observer + ` AND target = ` + target + `), '')`
	}
	if r.Settings {
		stored = `COALESCE((SELECT shared_per_hour FROM gateway_scout_settings WHERE observer = ` + observer + `), -1)`
	}
	return SQLVerifiedOwner(account, observer) + `,
	EXISTS (SELECT 1 FROM account_node_links WHERE pubkey = lower(` + observer + `) AND status = 'active' AND tier = 'verified'),
	` + grant + `,
	` + stored
}

// Finish is the rule's access for the four columns SQLCols read; Closed
// (gateway.allowCompanions, per account) is left to the caller.
func (r ScoutRead) Finish(owns, scoutOwned bool, grant string, stored int) ScoutAccess {
	return ScoutAccess{Owns: owns, Sharing: r.Sharing, ScoutOwned: scoutOwned, Grant: grant,
		SharedClosed: r.Limits.SharedLimit(stored) == 0}
}

// Access reads the rule's access for account's row through observer for
// target in one statement (Closed left to the caller).
func (r ScoutRead) Access(ctx context.Context, q RowQuerier, account, observer, target string) (ScoutAccess, error) {
	var owns, scoutOwned bool
	var grant string
	var stored int
	err := q.QueryRowContext(ctx, `SELECT `+r.SQLCols("?1", "?2", "?3"), account, observer, target).
		Scan(&owns, &scoutOwned, &grant, &stored)
	return r.Finish(owns, scoutOwned, grant, stored), err
}

// SQLChoice reads an owner's pick of the Scout ?2 (upper case) for the
// repeater ?3 (lower case) by account ?1: SQLCols, then the pair's last
// decision (its primary key) and the account's other rows whose pair is
// requested and still waits (through a Scout the account does not own).
// The count scans the grants or the telemetry rows, as the planner picks
// (one row per pair asked, or per opted-in repeater: hundreds at most).
func (r ScoutRead) SQLChoice() string {
	decided, open := `0`, `0`
	if r.Grants {
		decided = `COALESCE((SELECT decided_at FROM gateway_scout_grants WHERE observer = ?2 AND target = ?3), 0)`
		open = `(SELECT COUNT(*) FROM gateway_telemetry_nodes t JOIN gateway_scout_grants g ON g.observer = t.observer AND g.target = t.pubkey
		WHERE t.account_id = ?1 AND t.pubkey != ?3 AND g.state = 'requested' AND NOT ` + SQLVerifiedOwner("?1", "t.observer") + `)`
	}
	return `SELECT ` + r.SQLCols("?1", "?2", "?3") + `,
	` + decided + `,
	` + open
}

// Choice reads the stored inputs of account's pick of observer (upper
// case) for target (lower case) in one statement. The caller sets the rest
// (Closed, Hidden, Auto, Now).
func (r ScoutRead) Choice(ctx context.Context, q RowQuerier, account, observer, target string) (ScoutChoice, error) {
	var owns, scoutOwned bool
	var grant string
	var stored int
	var c ScoutChoice
	err := q.QueryRowContext(ctx, r.SQLChoice(), account, observer, target).
		Scan(&owns, &scoutOwned, &grant, &stored, &c.DecidedAt, &c.OpenRequests)
	c.ScoutAccess = r.Finish(owns, scoutOwned, grant, stored)
	return c, err
}

// StoredShare is the Scout observer's (upper case) own value for others'
// share, -1 for none (or when the settings may not be read).
func (r ScoutRead) StoredShare(ctx context.Context, q RowQuerier, observer string) (int, error) {
	if !r.Settings {
		return -1, nil
	}
	var v int
	err := q.QueryRowContext(ctx, SQLStoredShare, observer).Scan(&v)
	return v, err
}

// SQLStoredShare is a Scout's own value for others' share, -1 for none or
// NULL (the default); by the settings' primary key. One argument: the
// observer, upper case.
const SQLStoredShare = `SELECT COALESCE((SELECT shared_per_hour FROM gateway_scout_settings WHERE observer = ?), -1)`

// SQLGrantGivenBefore holds for an approved grant g that no current
// verified owner of its Scout gave: decided_by is empty (its account was
// deleted) or has no active verified link to the Scout's node now. One
// lookup by idx_links_one_active. The account itself is never shown.
var SQLGrantGivenBefore = `(g.state = 'approved' AND (g.decided_by IS NULL OR NOT ` + SQLVerifiedOwner("g.decided_by", "g.observer") + `))`

// SQLGrantHidesRow is the public filter for the telemetry row named row
// (its pubkey, observer and account_id): it holds for a row that never
// was allowed through its Scout: the pair is requested or declined, with
// no approval before (approved_at empty), and the row's account does not
// own the Scout. A Scout's public list and a node page's via leave such a
// row out; every other row stands, stopped ones and today's paused ones
// too. One primary-key lookup, and one by idx_links_one_active.
func SQLGrantHidesRow(row string) string {
	return `EXISTS (SELECT 1 FROM gateway_scout_grants g WHERE g.observer = ` + row + `.observer AND g.target = ` + row + `.pubkey
		AND g.state IN ('requested', 'declined') AND g.approved_at IS NULL
		AND NOT ` + SQLVerifiedOwner(row+".account_id", row+".observer") + `)`
}

// GrantDecision is the state a Scout owner's decision action gives a pair
// in state from, and whether it fits that state at all: approve from any
// (approving an approved pair makes it the approver's), decline only what
// is requested, stop only what is approved. No pair (from "") fits none.
func GrantDecision(action, from string) (to string, ok bool) {
	switch {
	case action == GrantApprove && (from == GrantRequested || from == GrantApproved || from == GrantDeclined || from == GrantStopped):
		return GrantApproved, true
	case action == GrantDecline && from == GrantRequested:
		return GrantDeclined, true
	case action == GrantStop && from == GrantApproved:
		return GrantStopped, true
	}
	return "", false
}
