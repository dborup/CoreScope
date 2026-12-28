package main

// What became of an update the Scout answered started (contract §6, §9;
// gateway.Outcome* names the outcomes and the rules). The ingestor decides
// it in three places, each one indexed write at most:
//   - a live status of the Scout through the update's source
//     (storeUpdateOutcome): the build and the uptime it shows;
//   - one more result for the id (ApplyGatewayResult): failed or dropped,
//     which wins;
//   - the update runner's round (settle): the confirm window's end and the
//     "no new version seen" deadline.
// A started for an id with no row is logged for the operator
// (LogUnknownStarted), at most once per Scout per answer window.

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// openUpdate is a Scout's started update that a status may still change:
// no outcome before the deadline, or a new build inside its window.
type openUpdate struct {
	StartedAt      int64  // Unix s, our clock
	FirmwareBefore string // the build at the publish; "" unknown
	Outcome        string // "" or gateway.OutcomeUnconfirmed
}

// scoutStatus is what an outcome is read from in a Scout's status: its
// firmware_version, bounded as the observer row stores it ("" for none),
// and its uptime_secs (nil for none).
type scoutStatus struct {
	Firmware string
	Uptime   *int64
}

func scoutStatusOf(meta *ObserverMeta) scoutStatus {
	if meta == nil {
		return scoutStatus{}
	}
	s := scoutStatus{Uptime: meta.UptimeSecs}
	if f := boundObserverMetaField(meta.Firmware, maxObserverFirmwareRunes); f != nil {
		s.Firmware = *f
	}
	return s
}

// decideUpdateOutcome is the outcome a status at now gives an open update,
// or "" for none (gateway.Outcome*). The Scout restarted since started when
// its uptime is less than the time since: one that did not restart has
// been up since before it answered.
func decideUpdateOutcome(o openUpdate, s scoutStatus, now time.Time) string {
	if o.FirmwareBefore == "" || s.Firmware == "" {
		return ""
	}
	if s.Firmware != o.FirmwareBefore {
		if o.Outcome == "" {
			return gateway.OutcomeUnconfirmed
		}
		return "" // its window runs from the first status with it
	}
	if s.Uptime == nil {
		return ""
	}
	since := now.Unix() - o.StartedAt
	if *s.Uptime < since {
		return gateway.OutcomeRolledBack
	}
	// The old build, no restart: from before the Scout took its
	// connections down inside the grace, and after a new build a status
	// from before the update.
	// A status sent before it went down but handled past the grace still
	// counts: its own timestamp is optional and may be naive local time
	// (parseEnvelopeTime), so it is no match for started_at, our clock.
	if o.Outcome == "" && since >= int64(gateway.UpdateStatusGrace/time.Second) {
		return gateway.OutcomeNotUpdated
	}
	return ""
}

// sqlOpenUpdate is the Scout's open update through a source, if any. Its
// arguments: the Scout (64 uppercase hex), the source, now less the
// deadline and now less the confirm window (Unix s). One request per Scout
// at a time leaves at most one; the newest is taken all the same. kind is
// a literal so the partial index idx_gateway_log_update serves it.
const sqlOpenUpdate = `SELECT id, started_at, COALESCE(firmware_before, ''), COALESCE(outcome, '')
	FROM gateway_log
	WHERE kind = '` + gateway.LogKindUpdate + `' AND observer = ? AND source = ? AND status = '` + gateway.StatusStarted + `'
		AND ((outcome IS NULL AND started_at > ?) OR (outcome = '` + gateway.OutcomeUnconfirmed + `' AND outcome_at > ?))
	ORDER BY started_at DESC LIMIT 1`

// storeUpdateOutcome reads a live status of a Scout for its open update's
// outcome, while updates are on: only a status through a downlink source
// whose origin_id is the observer of its topic, as for the downlink state,
// and only for an update that went out through that source. Without an
// open update it costs the one indexed read.
func storeUpdateOutcome(store *Store, gw *gateway.Config, sourceName, observerID, originID string, meta *ObserverMeta, now time.Time) error {
	if !gw.UpdatesRequested() {
		return nil
	}
	key := gatewayStatusKey(gw, sourceName, observerID, originID)
	if key == "" {
		return nil
	}
	id, outcome, err := store.ApplyUpdateStatus(context.Background(), key, sourceName, scoutStatusOf(meta), now,
		gw.UpdateConfirm(), gw.UpdateNoNewVersion())
	if err == nil && outcome != "" {
		log.Printf("[gateway] update %s of Scout %.8s: %s", id, key, outcome)
	}
	return err
}

// ApplyUpdateStatus applies a status of Scout key through source to its
// open update, and returns the update's id and the outcome it set ("" for
// none). The write names the outcome it read, so a result or the runner
// that changed the row in between wins. firmware_after is the new build,
// set with OutcomeUnconfirmed and kept after it.
func (s *Store) ApplyUpdateStatus(ctx context.Context, key, source string, st scoutStatus, now time.Time,
	confirm, deadline time.Duration) (string, string, error) {
	var (
		id string
		o  openUpdate
	)
	err := s.db.QueryRowContext(ctx, sqlOpenUpdate, key, source, now.Add(-deadline).Unix(), now.Add(-confirm).Unix()).
		Scan(&id, &o.StartedAt, &o.FirmwareBefore, &o.Outcome)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	outcome := decideUpdateOutcome(o, st, now)
	if outcome == "" {
		return id, "", nil
	}
	var after interface{}
	if outcome == gateway.OutcomeUnconfirmed {
		after = st.Firmware
	}
	wrote, err := s.writeUpdateOutcome(ctx, id, o.Outcome, outcome, after, now)
	if err != nil || !wrote {
		return id, "", err
	}
	return id, outcome, nil
}

// writeUpdateOutcome sets outcome on update id, with after as its
// firmware_after unless nil, while the row is still started with the
// outcome read ("" for none): a result or the runner that changed it after
// the read wins. It reports whether it wrote.
func (s *Store) writeUpdateOutcome(ctx context.Context, id, read, outcome string, after interface{}, now time.Time) (bool, error) {
	res, err := s.db.ExecContext(ctx, `UPDATE gateway_log SET outcome = ?, outcome_at = ?,
		firmware_after = COALESCE(?, firmware_after), seq = `+nextSeq+`
		WHERE id = ? AND status = ? AND COALESCE(outcome, '') = ?`,
		outcome, now.Unix(), after, id, gateway.StatusStarted, read)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// applyUpdateSecondResult records the one more result an update the Scout
// answered started may get (§6): failed or dropped, through the source and
// from the observer it went to. It wins over an outcome a status set, and
// takes the row's status and reason; started_at stays for the per-Scout
// limit. A row whose status is no longer started has had it, so a third
// result is ignored. It reports the rows changed.
func (s *Store) applyUpdateSecondResult(ctx context.Context, observer, source string, r gateway.Result, now time.Time) (int64, error) {
	if r.Status != gateway.StatusFailed && r.Status != gateway.StatusDropped {
		return 0, nil
	}
	res, err := s.db.ExecContext(ctx, `UPDATE gateway_log SET status = ?, reason = ?, airtime_ms = ?, left_ms = ?,
		observer_at = ?, outcome = ?, outcome_at = ?, seq = `+nextSeq+`
		WHERE id = ? AND observer = ? AND source = ? AND kind = '`+gateway.LogKindUpdate+`' AND status = ?
			AND started_at IS NOT NULL`,
		r.Status, nullString(r.Reason), r.AirtimeMs, r.LeftMs, r.At, r.Status, now.Unix(),
		r.ID, observer, source, gateway.StatusStarted)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// sqlUnknownStartedRecent finds a row of a started nobody asked for, of
// one Scout, made after a time (Unix s). Only such a row is an update row
// with status started and no exp.
const sqlUnknownStartedRecent = `SELECT 1 FROM gateway_log
	WHERE kind = '` + gateway.LogKindUpdate + `' AND observer = ? AND exp IS NULL AND status = '` + gateway.StatusStarted + `'
		AND created_at > ?`

// sqlUnknownStartedCount counts the rows of starteds nobody asked for, of
// any Scout, made after a time (Unix s). It names no Scout, so it walks
// the log's rows of that time by idx_gateway_log_created: the update rows'
// index names no time, and by it the count would read every update row
// the log keeps.
const sqlUnknownStartedCount = `SELECT COUNT(*) FROM gateway_log
	WHERE kind = '` + gateway.LogKindUpdate + `' AND exp IS NULL AND status = '` + gateway.StatusStarted + `'
		AND created_at > ?`

// sqlIsScoutOf finds the observer (either spelling of its id) whose last
// status through a source said it takes an update message.
const sqlIsScoutOf = `SELECT 1 FROM observers WHERE id IN (?, ?) AND downlink_source = ? AND downlink_update = 1`

// unknownStartedCap is how many starteds nobody asked for the log takes in
// one gateway.UpdateAnswerWindow, of all Scouts together. A broker lets
// any new key publish, so the limit per Scout alone bounds nothing.
const unknownStartedCap = 20

// LogUnknownStarted logs a started for an id no row has: nobody's request
// (gateway.Outcome* says what such a row holds). Only a Scout's counts: an
// observer whose last status through source said it takes an update.
// At most one per Scout, and unknownStartedCap of all Scouts, in
// gateway.UpdateAnswerWindow, so a flood of them grows the log by no more
// than that. It reports whether it logged one. observer is the upper case
// NormalizeKey gives, as the log stores it; the observers table may hold
// either spelling.
func (s *Store) LogUnknownStarted(ctx context.Context, observer, source string, r gateway.Result, now time.Time) (bool, error) {
	up, low := observerIDs(observer)
	since := now.Add(-gateway.UpdateAnswerWindow).Unix()
	res, err := s.db.ExecContext(ctx, `INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target,
		source, route, payload_type, len, packet_hash, status, airtime_ms, left_ms, result_at, observer_at, kind)
		SELECT ?, `+nextSeq+`, ?, '', ?, '', ?, -1, -1, 0, '', ?, ?, ?, ?, ?, ?
		WHERE EXISTS (`+sqlIsScoutOf+`) AND NOT EXISTS (SELECT 1 FROM gateway_log WHERE id = ?)
			AND NOT EXISTS (`+sqlUnknownStartedRecent+`) AND (`+sqlUnknownStartedCount+`) < ?`,
		r.ID, now.Unix(), observer, source, gateway.StatusStarted, r.AirtimeMs, r.LeftMs, now.Unix(), r.At,
		gateway.LogKindUpdate, up, low, source, r.ID, observer, since, since, unknownStartedCap)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// The runner's reads for the two time-driven outcomes. Each takes now less
// its window (Unix s). They walk only the update rows, by the partial
// index idx_gateway_log_update. Unlike the reads by Scout they name no
// observer, so the index is pinned: a planner with statistics could
// otherwise pick a walk of the whole log. The ingestor's own migration
// makes the index before any runner starts.
const (
	sqlSettleUnconfirmed = `SELECT id FROM gateway_log INDEXED BY idx_gateway_log_update
		WHERE kind = '` + gateway.LogKindUpdate + `' AND status = '` + gateway.StatusStarted + `'
			AND outcome = '` + gateway.OutcomeUnconfirmed + `' AND outcome_at <= ?`
	sqlSettleNoNewVersion = `SELECT id FROM gateway_log INDEXED BY idx_gateway_log_update
		WHERE kind = '` + gateway.LogKindUpdate + `' AND status = '` + gateway.StatusStarted + `'
			AND outcome IS NULL AND started_at <= ?`
)

// SettleGatewayUpdates ends the windows and deadlines that passed by now:
// a new build not given up within confirm is updated, at the window's end;
// an update with no outcome deadline after started is "no new version
// seen", at the deadline. Each row is written by its id, with the next seq,
// and only if a status or a result did not change it in between.
func (s *Store) SettleGatewayUpdates(ctx context.Context, now time.Time, confirm, deadline time.Duration) error {
	for _, step := range []struct {
		find, set string
		window    time.Duration
	}{
		{sqlSettleUnconfirmed, `outcome = '` + gateway.OutcomeUpdated + `', outcome_at = outcome_at + ?
			WHERE id = ? AND status = '` + gateway.StatusStarted + `' AND outcome = '` + gateway.OutcomeUnconfirmed + `'`, confirm},
		{sqlSettleNoNewVersion, `outcome = '` + gateway.OutcomeNoNewVersion + `', outcome_at = started_at + ?
			WHERE id = ? AND status = '` + gateway.StatusStarted + `' AND outcome IS NULL`, deadline},
	} {
		ids, err := s.updateIDs(ctx, step.find, now.Add(-step.window).Unix())
		if err != nil {
			return err
		}
		for _, id := range ids {
			if _, err := s.db.ExecContext(ctx, `UPDATE gateway_log SET seq = `+nextSeq+`, `+step.set,
				int64(step.window/time.Second), id); err != nil {
				return err
			}
		}
	}
	return nil
}

// updateIDs runs a read of update row ids.
func (s *Store) updateIDs(ctx context.Context, q string, args ...interface{}) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// updateSettleEvery is how often the runner's round settles: the stored
// outcome lags the window's end or the deadline by this much at most.
// Whether a Scout is held is read from the times themselves.
const updateSettleEvery = 15 * time.Second

// settle ends the windows and deadlines that passed (SettleGatewayUpdates)
// with the runner's clock and the operator's times.
func (u *updateRunner) settle(ctx context.Context) error {
	g := u.gw
	return g.store.SettleGatewayUpdates(ctx, g.now(), g.cfg.UpdateConfirm(), g.cfg.UpdateNoNewVersion())
}

// settleDue settles when updateSettleEvery passed since the last time.
// Only RunOnce calls it, from the runner's one goroutine.
func (u *updateRunner) settleDue(ctx context.Context) {
	now := u.gw.now()
	if !u.settledAt.IsZero() && now.Sub(u.settledAt) < updateSettleEvery && !now.Before(u.settledAt) {
		return
	}
	u.settledAt = now
	if err := u.settle(ctx); err != nil {
		log.Printf("[gateway] settling update outcomes failed: %v", err)
	}
}
