package main

import (
	"context"
	"database/sql"
	"log"
	"strings"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// Telemetry through another owner's Scout, the ingestor's side: the entry
// decision an opt-in goes through, the request its pick makes, the Scout
// owners' decisions, and the cleanup. The rule itself is
// gateway.ScoutAccess (internal/gateway/scout_grants.go).

// scoutEntry is what the owner's opt-in or the automatic switch req
// becomes through its observer: runs, a request to the Scout's owners, or
// refused with the rule's reason. The gateway-closed line was checked
// before, for every on (accountClosed), so it is not read again here.
func (t *telemetryRunner) scoutEntry(ctx context.Context, req gateway.TelemetryRequest, now time.Time) (gateway.Entry, string, error) {
	c, err := t.gw.scoutRead().Choice(ctx, t.store.db, req.AccountID, req.Observer, req.Target)
	if err != nil {
		return gateway.EntryRefused, "", err
	}
	c.Auto = req.Auto != nil
	c.Now = now.Unix()
	if !c.Owns {
		if c.Hidden, err = t.scoutHidden(ctx, req.Observer); err != nil {
			return gateway.EntryRefused, "", err
		}
	}
	entry, reason := c.Decide()
	return entry, reason, nil
}

// scoutRead is the shared rule's reader: the ingestor migrates the grants
// and the Scouts' settings, so it reads both.
func (g *gatewayRunner) scoutRead() gateway.ScoutRead {
	return g.cfg.ScoutRead(true, true)
}

// scoutHidden reports whether the public pages hide the Scout observer:
// observerBlacklist, or the identity rule on its node (nodeBlacklist,
// hidden names). Nobody is asked for such a Scout.
func (t *telemetryRunner) scoutHidden(ctx context.Context, observer string) (bool, error) {
	if t.gw.blacklisted != nil && t.gw.blacklisted(observer) {
		return true, nil
	}
	return t.targetHidden(ctx, strings.ToLower(observer))
}

// sqlAskScout makes the pair requested, asked now (?3): a new pair, or one
// declined or stopped (the 30 days were checked before). A pair already
// requested keeps its first time, and an approved one is left alone (the
// pick runs then, and asks nothing). decided_at, decided_by and approved_at
// stay as the record of the last decision and the first approval.
const sqlAskScout = `INSERT INTO gateway_scout_grants (observer, target, state, requested_at) VALUES (?1, ?2, 'requested', ?3)
	ON CONFLICT(observer, target) DO UPDATE SET state = 'requested', requested_at = excluded.requested_at
	WHERE state IN ('declined', 'stopped')`

// rowObserverTx is the repeater's row's observer inside tx, "" with no row.
func rowObserverTx(ctx context.Context, tx *sql.Tx, target string) (string, error) {
	var obs string
	err := tx.QueryRowContext(ctx, `SELECT observer FROM gateway_telemetry_nodes WHERE pubkey = ?`, target).Scan(&obs)
	if err == sql.ErrNoRows {
		return "", nil
	}
	return obs, err
}

// dropRequestTx deletes the request the repeater's row made to the Scout
// from, in the transaction that moves the row to the observer to ("" when
// it is turned off): a request lives only while the row points at it. A
// decided pair stays. Nothing when the row stays at its Scout or had none.
func dropRequestTx(ctx context.Context, tx *sql.Tx, from, to, target string) error {
	if from == "" || strings.EqualFold(from, to) {
		return nil
	}
	_, err := tx.ExecContext(ctx, `DELETE FROM gateway_scout_grants WHERE observer = ? AND target = ? AND state = 'requested'`,
		strings.ToUpper(from), target)
	return err
}

// sqlGrantDecision applies a Scout owner's decision (?1 the new state, ?2
// now, ?3 the account) to the pair (?4, ?5) while it is still in the state
// ?6 it was read in (gateway.GrantDecision judged the decision on it).
// approved_at is the first approval and stays.
const sqlGrantDecision = `UPDATE gateway_scout_grants SET state = ?1, decided_at = ?2, decided_by = ?3,
		approved_at = CASE WHEN ?1 = 'approved' THEN COALESCE(approved_at, ?2) ELSE approved_at END
	WHERE observer = ?4 AND target = ?5 AND state = ?6`

// applyGrant applies a Scout owner's decision on one repeater. Only a
// verified owner of the Scout's node decides, checked again here (the
// server checked before it queued the file); the pair must still be in a
// state the decision fits, else grant_changed (another owner decided
// first, or the request went with its row). Neither the gateway's
// allowCompanions nor sharedScouts stops a decision: the rule reads both
// each time a row would be asked.
func (t *telemetryRunner) applyGrant(ctx context.Context, req gateway.TelemetryRequest, now time.Time) gateway.QueueResult {
	refuse := func(reason string) gateway.QueueResult {
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reason}
	}
	if owns, err := t.store.OwnsVerifiedLink(ctx, req.AccountID, strings.ToLower(req.Observer)); err != nil || !owns {
		return refuse(gateway.ReasonObserverNotOwned)
	}
	var from string
	switch err := t.store.db.QueryRowContext(ctx, `SELECT state FROM gateway_scout_grants WHERE observer = ? AND target = ?`,
		req.Observer, req.Target).Scan(&from); {
	case err == sql.ErrNoRows:
		return refuse(gateway.ReasonGrantChanged)
	case err != nil:
		return refuse(reasonBadRequest)
	}
	to, fits := gateway.GrantDecision(req.Grant, from)
	if !fits {
		return refuse(gateway.ReasonGrantChanged)
	}
	res, err := t.store.db.ExecContext(ctx, sqlGrantDecision, to, now.Unix(), req.AccountID, req.Observer, req.Target, from)
	if err != nil {
		log.Printf("[telemetry] a Scout's decision on %.8s failed: %v", req.Target, err)
		return refuse(reasonBadRequest)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return refuse(gateway.ReasonGrantChanged)
	}
	return gateway.QueueResult{Status: telemetryStatusOK}
}

// sqlPruneScoutRequests deletes the requested pairs that no longer wait
// (gateway.SQLGrantWaits).
var sqlPruneScoutRequests = `DELETE FROM gateway_scout_grants WHERE state = 'requested' AND NOT ` +
	gateway.SQLGrantWaits("gateway_scout_grants")

// sqlScoutSetting stores a Scout's value for others' share; NULL goes back
// to the default (gateway.telemetry.sharedPerHour). One row per Scout, no
// account: with two owners the last write wins.
const sqlScoutSetting = `INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, ?, ?)
	ON CONFLICT(observer) DO UPDATE SET shared_per_hour = excluded.shared_per_hour, updated_at = excluded.updated_at`

// applySetting applies a Scout owner's value for others' share of the
// Scout's hourly budget. Checked again here, as the server did: any
// verified owner of the Scout, a value from 0 to the Scout's hourly limit
// in force (gateway.telemetry.observerPerHour), or none for the default.
// 0 makes the approved rows through the Scout stand still (shared_limit);
// the grants themselves stay as decided.
func (t *telemetryRunner) applySetting(ctx context.Context, req gateway.TelemetryRequest, now time.Time) gateway.QueueResult {
	refuse := func(reason string) gateway.QueueResult {
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reason}
	}
	if owns, err := t.store.OwnsVerifiedLink(ctx, req.AccountID, strings.ToLower(req.Observer)); err != nil || !owns {
		return refuse(gateway.ReasonObserverNotOwned)
	}
	var v interface{}
	if p := req.Setting.SharedPerHour; p != nil {
		if *p < 0 || *p > t.gw.cfg.TelemetryLimits().ObserverPerHour {
			return refuse(reasonBadRequest)
		}
		v = *p
	}
	if _, err := t.store.db.ExecContext(ctx, sqlScoutSetting, req.Observer, v, now.Unix()); err != nil {
		log.Printf("[telemetry] a Scout's share setting failed: %v", err)
		return refuse(reasonBadRequest)
	}
	return gateway.QueueResult{Status: telemetryStatusOK}
}

// pruneScoutRequests is the one cleanup of the grants, run with the
// telemetry retention whether telemetry is on or off: it deletes requested
// pairs that wait on nobody any more. Either no telemetry row points at
// the pair (the row opted out, moved, or went with its owner's link, where
// the apply that moved it did not take the request along), or the row's
// own account owns the Scout now (it linked the Scout, or a Scout owner
// took the repeater over), so the row runs as its own. It never deletes a
// decided pair, a Scout's with no verified owner included: those stand
// still by the rule until the Scout has an owner again.
func pruneScoutRequests(ctx context.Context, db *sql.DB) {
	res, err := db.ExecContext(ctx, sqlPruneScoutRequests)
	if err != nil {
		log.Printf("[telemetry] pruning Scout requests failed: %v", err)
		return
	}
	if n, _ := res.RowsAffected(); n > 0 {
		log.Printf("[telemetry] %d Scout request(s) dropped: no repeater waits on them", n)
	}
}
