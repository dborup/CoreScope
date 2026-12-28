package gateway

import (
	"path/filepath"
	"strings"
	"time"
)

// Updates through MeshView (Scout, contract §3, §5, §6 and §9): CoreScope
// asks one Scout to do what its own `ota update` does. The server writes
// an UpdateRequest to its own queue; the ingestor checks it again, logs it
// (kind LogKindUpdate) and publishes an UpdateCommand on the Scout's
// command topic, through the source its status came through.

// UpdateQueueDirName is the directory, next to the database, of the update
// requests the server hands the ingestor.
const UpdateQueueDirName = "gateway-update-requests"

// UpdateQueueDir is UpdateQueueDirName next to the database at dbPath.
func UpdateQueueDir(dbPath string) string {
	return filepath.Join(filepath.Dir(dbPath), UpdateQueueDirName)
}

// LogKindUpdate is the gateway_log kind of an update message's row. Such a
// row has no packet: target and packet_hash are empty, route and
// payload_type -1 and len 0. account_id is empty for the operator, and
// site_admin is 1 for a site admin's request.
const LogKindUpdate = "update"

// DoUpdate is the update message's do (§3).
const DoUpdate = "update"

// StatusStarted is a Scout's answer to an update message whose checks
// passed: it now downloads and flashes (§6). It is not the outcome.
const StatusStarted = "started"

// UpdateCommand is the update message (§3). It carries no tx, so every
// observer build reads it as no packet, and nothing to choose: no address,
// file, version or channel.
type UpdateCommand struct {
	V   int    `json:"v"`
	ID  string `json:"id"`
	Do  string `json:"do"`
	Exp int64  `json:"exp"`
}

// NewUpdateCommand is the update message with id, to be handed to the
// radio's checks by exp (Unix seconds).
func NewUpdateCommand(id string, exp int64) UpdateCommand {
	return UpdateCommand{V: ContractVersion, ID: id, Do: DoUpdate, Exp: exp}
}

// UpdateRequest is the queue file the read-only server writes for one
// update of one Scout. The ingestor never trusts it: it validates it and
// checks everything again before it publishes.
type UpdateRequest struct {
	RequestID string `json:"requestId"` // also the update message's id
	CreatedAt int64  `json:"createdAt"` // Unix ms
	// Operator marks the instance operator's request (the API key). It
	// has no account.
	Operator bool `json:"operator,omitempty"`
	// AccountID is the account that asked, marked SiteAdmin: a site admin
	// (gateway.siteAdminAccounts) may ask any Scout. The ingestor checks
	// the account against its own list again.
	AccountID string `json:"accountId,omitempty"`
	SiteAdmin bool   `json:"siteAdmin,omitempty"`
	Observer  string `json:"observer"` // the Scout, 64 uppercase hex
	Source    string `json:"source"`   // the gateway.sources name to publish through
}

// Validate checks the request's shape: the operator's, with no account, or
// a site admin's, with one. An owner's own request is not taken yet.
func (r UpdateRequest) Validate() error {
	switch {
	case !ValidCommandID(r.RequestID),
		r.CreatedAt <= 0,
		!isHex(r.Observer, 64) || r.Observer != strings.ToUpper(r.Observer),
		r.Source == "",
		r.Operator && (r.AccountID != "" || r.SiteAdmin),
		!r.Operator && (r.AccountID == "" || !r.SiteAdmin):
		return errBadRequest
	}
	return nil
}

// ValueQueue is the part of channelregistry.Queue a writer of request
// files uses.
type ValueQueue interface {
	EnqueueValue(id string, v interface{}, maxQueued int) error
}

// EnqueueUpdate validates r and writes it to q (the queue at
// UpdateQueueDir) under its id, refusing when MaxQueued requests wait.
func EnqueueUpdate(q ValueQueue, r UpdateRequest) error {
	if err := r.Validate(); err != nil {
		return err
	}
	return q.EnqueueValue(r.RequestID, r, MaxQueued)
}

// Refusal reasons of an update request, the same from the server and the
// ingestor. The rest are a packet command's (bad_request, expired,
// no_source, observer_unavailable, gateway_closed, log_failed and the
// publish reasons).
const (
	// ReasonGatewayDisabled: gateway.enabled is off.
	ReasonGatewayDisabled = "gateway_disabled"
	// ReasonUpdatesDisabled: the operator's switch, gateway.updates.enabled,
	// is off.
	ReasonUpdatesDisabled = "updates_disabled"
	// ReasonNotSiteAdmin: the account is not in gateway.siteAdminAccounts.
	ReasonNotSiteAdmin = "not_site_admin"
	// ReasonObserverNoUpdate: the Scout's fresh status, through the
	// request's source, does not say update: true.
	ReasonObserverNoUpdate = "observer_no_update"
	// ReasonUpdateInProgress: another update holds the Scout
	// (SQLUpdateInProgress).
	ReasonUpdateInProgress = "update_in_progress"
	// ReasonUpdateLimit: the Scout answered started within
	// gateway.updates.perScoutHours (SQLUpdatesStarted).
	ReasonUpdateLimit = "update_limit"
)

// One request per Scout at a time. An update message holds its Scout:
//   - from its log row's insert, before the publish, until its first
//     answer, for UpdateAnswerWindow at most. The Scout drops a message
//     past its exp (CommandTTL), looks for a build for up to about 45 s
//     and waits up to 10 s for the broker to take its started (§5), so an
//     answer comes well inside the window, or not at all. A publish that
//     found no connection holds nothing (its published_at is cleared); one
//     the broker may have taken (publish_timeout, or another publish
//     error) holds the Scout as a published one does;
//   - once answered started, until it has an outcome: while it has none,
//     up to the "no new version seen" deadline
//     (gateway.updates.noNewVersionMinutes), and while a new build counts
//     as updated, not confirmed, up to the end of that window
//     (gateway.updates.confirmMinutes).
//
// A dropped answer holds nothing, nor does any other outcome. A started
// one also counts against the per-Scout limit, whatever follows.
const UpdateAnswerWindow = 2 * time.Minute

// SQLUpdateInProgress counts the update messages that hold the Scout now
// (above). Its arguments: the Scout (64 uppercase hex, as the log stores
// it), now less UpdateAnswerWindow, now less the deadline and now less the
// confirm window (Unix seconds); a window ends at its length, so a Scout
// is free again exactly then. kind is a literal so the partial index
// idx_gateway_log_update serves it.
const SQLUpdateInProgress = `SELECT COUNT(*) FROM gateway_log
	WHERE kind = '` + LogKindUpdate + `' AND observer = ? AND ` + sqlUpdateHolds

// sqlUpdateHolds is the condition of an update row that holds its Scout
// now (above), with SQLUpdateInProgress's three times as its arguments.
const sqlUpdateHolds = `(
		(published_at IS NOT NULL AND result_at IS NULL AND published_at > ?)
		OR (status = '` + StatusStarted + `' AND outcome IS NULL AND started_at > ?)
		OR (status = '` + StatusStarted + `' AND outcome = '` + OutcomeUnconfirmed + `' AND outcome_at > ?))`

// SQLUpdateHolds reads both of the runner's checks for every Scout with an
// update row at once, for the operator's list and door: whether an update
// holds it now (SQLUpdateInProgress, 1 or 0) and its newest started_at (0
// for none; the limit holds while that is after now less perScoutHours,
// as SQLUpdatesStarted counts). Its arguments: SQLUpdateInProgress's
// three times. It names no Scout, so the partial index over the update
// rows is pinned, as for the runner's settling reads.
const SQLUpdateHolds = `SELECT observer, MAX(CASE WHEN ` + sqlUpdateHolds + ` THEN 1 ELSE 0 END), COALESCE(MAX(started_at), 0)
	FROM gateway_log INDEXED BY idx_gateway_log_update
	WHERE kind = '` + LogKindUpdate + `' GROUP BY observer`

// SQLUpdatesStarted counts the update messages the Scout answered started
// after a time: the per-Scout limit counts only those. Its arguments: the
// Scout and now less the limit's window (Unix seconds), so the next
// update may go exactly perScoutHours after a start.
const SQLUpdatesStarted = `SELECT COUNT(*) FROM gateway_log
	WHERE kind = '` + LogKindUpdate + `' AND observer = ? AND started_at > ?`

// What became of an update the Scout answered started (§6, §9). It is
// stored in the update row's outcome column, with outcome_at, our clock,
// in Unix seconds; NULL while there is none. The ingestor reads it from the
// Scout's statuses after started, through the source the update went out
// through: from firmware_version, against the build the Scout reported
// when the update was published (firmware_before), and from uptime_secs.
//
//   - OutcomeUnconfirmed: a status with another build. outcome_at is that
//     first status; for gateway.updates.confirmMinutes from it the Scout
//     can still go back, and it stays held. firmware_after is that build,
//     kept whatever follows.
//   - OutcomeUpdated: that window ended with no status of the old build
//     after a restart. outcome_at is the window's end.
//   - OutcomeNotUpdated: a status of the old build with no restart since
//     started, UpdateStatusGrace or more after it. The download or the
//     flash failed and the Scout kept running. It is not "back on the old
//     build".
//   - OutcomeRolledBack: a status of the old build after a restart, after
//     started or after OutcomeUnconfirmed: back on the old build.
//   - OutcomeNoNewVersion: none of these by the deadline
//     (gateway.updates.noNewVersionMinutes after started). outcome_at is
//     the deadline.
//   - OutcomeFailed, OutcomeDropped: the one more result the Scout may send
//     for the id (failed, update_failed; dropped, disabled; or a reason of
//     a newer build). It wins over what a status suggested, before or
//     after it: the row's status and reason become that result's, and its
//     started_at stays, so the per-Scout limit still counts the update.
//
// Restart: the status's uptime_secs is less than the time since started.
// A Scout that did not restart has been up since before it answered.
//
// A status after an outcome, or after the deadline, changes nothing; so
// does a status with no firmware_version, or one whose uptime_secs is
// missing while it shows the old build. A row without firmware_before
// gets its outcome from a result or the deadline only.
//
// A started for an id that has no row is nobody's request. Only a Scout's
// counts (its last status through that source said update). It gets a row
// of its own (kind update, account_id empty, site_admin NULL, status
// started), told apart from the operator's request by its NULL exp: every
// request that can be answered was published with one, and a refused one
// is never started. It has no started_at: it holds no Scout, counts
// against no limit and gets no outcome.
const (
	OutcomeUnconfirmed  = "unconfirmed"
	OutcomeUpdated      = "updated"
	OutcomeNotUpdated   = "not_updated"
	OutcomeRolledBack   = "rolled_back"
	OutcomeNoNewVersion = "no_new_version"
	OutcomeFailed       = StatusFailed
	OutcomeDropped      = StatusDropped
)

// UpdateStatusGrace is how long after started a status of the old build
// without a restart is not read as "not updated": the Scout publishes
// started, waits up to 10 s for the broker to take it and only then takes
// its connections down (§5), so a status in between still shows the old
// build. A failed result in that time still wins.
const UpdateStatusGrace = time.Minute
