package main

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// What became of an update the Scout answered started (contract §6, §9):
// the ingestor reads it from the Scout's next statuses (firmware_version
// against the build it reported at the publish, and uptime_secs), or from
// one more result for the same id, which wins. Times are the rig's clock.

const (
	oldBuild = "1.11.0-scout-41"
	newBuild = "1.11.0-scout-42"
	// longUp is the uptime of a Scout that has run for days, so a status
	// with it shows no restart.
	longUp = int64(400000)
)

// scoutRuns stores a live status of the Scout with build, as the status
// path's observer upsert does, so the next publish records it.
func (u *updateRig) scoutRuns(build string) {
	u.t.Helper()
	meta := &ObserverMeta{Firmware: &build}
	if err := u.store.UpsertObserverAt(gwObserver, "bench", "XXX", meta, ""); err != nil {
		u.t.Fatal(err)
	}
}

// started publishes an operator's update of the Scout, running oldBuild,
// and answers it started now.
func (u *updateRig) started() string {
	u.t.Helper()
	u.scoutRuns(oldBuild)
	req := u.operatorRequest()
	if res := u.ask(req); res.Status != gateway.StatusPublished {
		u.t.Fatalf("publish %+v", res)
	}
	u.answer(req.RequestID, gateway.StatusStarted, "")
	return req.RequestID
}

// status is the Scout's live status through its source, now, with build
// ("" for none) and uptime (-1 for none), as the status path hands it on.
func (u *updateRig) status(build string, uptime int64) {
	u.t.Helper()
	u.statusVia(gwSource, gwObserver, build, uptime)
}

func (u *updateRig) statusVia(source, origin, build string, uptime int64) {
	u.t.Helper()
	meta := &ObserverMeta{}
	if build != "" {
		meta.Firmware = &build
	}
	if uptime >= 0 {
		meta.UptimeSecs = &uptime
	}
	if err := storeUpdateOutcome(u.store, u.runner.cfg, source, gwObserver, origin, meta, u.clock); err != nil {
		u.t.Fatal(err)
	}
}

// settle runs the runner's step that ends windows and deadlines, now.
func (u *updateRig) settle() {
	u.t.Helper()
	if err := u.upd.settle(context.Background()); err != nil {
		u.t.Fatal(err)
	}
}

// outcomeRow is an update row's result and outcome, NULLs as "" or -1.
type outcomeRow struct {
	status, reason, outcome, before, after string
	startedAt, resultAt, outcomeAt, seq    int64
}

func (u *updateRig) outcome(id string) outcomeRow {
	u.t.Helper()
	var r outcomeRow
	if err := u.store.db.QueryRow(`SELECT status, COALESCE(reason, ''), COALESCE(outcome, ''),
		COALESCE(firmware_before, ''), COALESCE(firmware_after, ''), COALESCE(started_at, -1), COALESCE(result_at, -1),
		COALESCE(outcome_at, -1), seq FROM gateway_log WHERE id = ?`, id).Scan(&r.status, &r.reason, &r.outcome,
		&r.before, &r.after, &r.startedAt, &r.resultAt, &r.outcomeAt, &r.seq); err != nil {
		u.t.Fatalf("row %s: %v", id, err)
	}
	return r
}

func (u *updateRig) wantOutcome(id, outcome string, at int64) outcomeRow {
	u.t.Helper()
	r := u.outcome(id)
	if r.outcome != outcome || r.outcomeAt != at {
		u.t.Fatalf("outcome %q at %d, want %q at %d (row %+v)", r.outcome, r.outcomeAt, outcome, at, r)
	}
	return r
}

// next asks for another update of the Scout now and returns the answer.
func (u *updateRig) next() gateway.QueueResult {
	u.t.Helper()
	u.scoutSays(true, gateway.StateOff, u.clock)
	return u.ask(u.operatorRequest())
}

// The publish records the build the Scout reported last; with none
// reported, the row has none and a status cannot tell builds apart.
func TestUpdateRecordsTheBuildAtThePublish(t *testing.T) {
	u := newUpdateRig(t)
	plain := u.operatorRequest()
	if res := u.ask(plain); res.Status != gateway.StatusPublished {
		t.Fatalf("%+v", res)
	}
	if r := u.outcome(plain.RequestID); r.before != "" || r.outcome != "" {
		t.Fatalf("no build reported: %+v", r)
	}
	u.answer(plain.RequestID, gateway.StatusDropped, "up_to_date")
	id := u.started()
	if r := u.outcome(id); r.before != oldBuild || r.outcome != "" || r.after != "" {
		t.Fatalf("row %+v", r)
	}
	// A packet command records no build.
	if n := u.count(`SELECT COUNT(*) FROM gateway_log WHERE firmware_before IS NOT NULL AND kind IS NOT 'update'`); n != 0 {
		t.Fatalf("%d other rows with a build", n)
	}
}

// A new build is "updated, not confirmed" from its first status for the
// confirm window, then "updated" at the window's end, with nothing more
// from the Scout.
func TestUpdateNewBuildIsUpdatedAfterTheWindow(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	start := u.clock
	u.clock = u.clock.Add(2 * time.Minute)
	u.status(newBuild, 30)
	seen := u.clock.Unix()
	r := u.wantOutcome(id, gateway.OutcomeUnconfirmed, seen)
	if r.status != gateway.StatusStarted || r.after != newBuild || r.startedAt != start.Unix() {
		t.Fatalf("row %+v", r)
	}
	// More statuses with it keep the window where it started.
	u.clock = u.clock.Add(5 * time.Minute)
	u.status(newBuild, 330)
	u.wantOutcome(id, gateway.OutcomeUnconfirmed, seen)
	u.clock = time.Unix(seen, 0).Add(12*time.Minute - time.Second)
	u.settle()
	u.wantOutcome(id, gateway.OutcomeUnconfirmed, seen)
	u.clock = u.clock.Add(time.Second)
	u.settle()
	u.wantOutcome(id, gateway.OutcomeUpdated, seen+12*60)
	// An outcome is final: the old build after a restart changes nothing.
	u.clock = u.clock.Add(time.Minute)
	u.status(oldBuild, 5)
	u.wantOutcome(id, gateway.OutcomeUpdated, seen+12*60)
}

// The window is the operator's (gateway.updates.confirmMinutes).
func TestUpdateConfirmWindowFromTheConfig(t *testing.T) {
	u := newUpdateRig(t)
	u.runner.cfg.Updates.ConfirmMinutes = 20
	id := u.started()
	u.clock = u.clock.Add(time.Minute)
	u.status(newBuild, 20)
	seen := u.clock.Unix()
	u.clock = u.clock.Add(12 * time.Minute)
	u.settle()
	u.wantOutcome(id, gateway.OutcomeUnconfirmed, seen)
	u.clock = time.Unix(seen, 0).Add(20 * time.Minute)
	u.settle()
	u.wantOutcome(id, gateway.OutcomeUpdated, seen+20*60)
}

// A new build, then the old one after a restart inside the window: back on
// the old build. A status of the old build without a restart inside the
// window is one from before the update and changes nothing.
func TestUpdateNewBuildThenTheOldAfterARestartIsBack(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	u.clock = u.clock.Add(2 * time.Minute)
	u.status(newBuild, 30)
	seen := u.clock.Unix()
	u.clock = u.clock.Add(time.Minute)
	u.status(oldBuild, longUp)
	u.wantOutcome(id, gateway.OutcomeUnconfirmed, seen)
	u.clock = u.clock.Add(9 * time.Minute)
	u.status(oldBuild, 40)
	// firmware_after keeps the build it went to.
	r := u.wantOutcome(id, gateway.OutcomeRolledBack, u.clock.Unix())
	if r.after != newBuild || r.status != gateway.StatusStarted {
		t.Fatalf("row %+v", r)
	}
	// Final: the window's end does not make it updated.
	u.clock = time.Unix(seen, 0).Add(13 * time.Minute)
	u.settle()
	if got := u.outcome(id).outcome; got != gateway.OutcomeRolledBack {
		t.Fatalf("after the window: %q", got)
	}
}

// The old build with no restart since started: the download or the flash
// failed and the Scout kept running. Not before the grace, since a status
// sent before the Scout took its connections down shows the same.
func TestUpdateOldBuildWithoutARestartDidNotSucceed(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	start := u.clock
	u.clock = start.Add(gateway.UpdateStatusGrace - time.Second)
	u.status(oldBuild, longUp)
	u.wantOutcome(id, "", -1)
	u.clock = start.Add(gateway.UpdateStatusGrace)
	u.status(oldBuild, longUp+60)
	r := u.wantOutcome(id, gateway.OutcomeNotUpdated, u.clock.Unix())
	if r.after != "" || r.status != gateway.StatusStarted {
		t.Fatalf("row %+v", r)
	}
	// Even a Scout up only a little longer than the time since started
	// did not restart.
	u2 := newUpdateRig(t)
	id2 := u2.started()
	u2.clock = u2.clock.Add(3 * time.Minute)
	u2.status(oldBuild, 3*60)
	u2.wantOutcome(id2, gateway.OutcomeNotUpdated, u2.clock.Unix())
}

// The old build after a restart since started: back on the old build, also
// inside the grace (a restart cannot come from before the update).
func TestUpdateOldBuildAfterARestartIsBack(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	u.clock = u.clock.Add(40 * time.Second)
	u.status(oldBuild, 39)
	u.wantOutcome(id, gateway.OutcomeRolledBack, u.clock.Unix())
}

// A status that cannot decide changes nothing: one with no build, and one
// of the old build with no uptime.
func TestUpdateStatusThatCannotDecide(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	u.clock = u.clock.Add(5 * time.Minute)
	u.status("", 10)
	u.status(oldBuild, -1)
	u.wantOutcome(id, "", -1)
	// A new build needs no uptime.
	u.status(newBuild, -1)
	u.wantOutcome(id, gateway.OutcomeUnconfirmed, u.clock.Unix())
}

// A row with no build from the publish gets no outcome from a status, only
// from a result or the deadline.
func TestUpdateWithoutABuildWaitsForTheDeadline(t *testing.T) {
	u := newUpdateRig(t)
	req := u.operatorRequest()
	if res := u.ask(req); res.Status != gateway.StatusPublished {
		t.Fatalf("%+v", res)
	}
	u.answer(req.RequestID, gateway.StatusStarted, "")
	start := u.clock
	u.clock = u.clock.Add(5 * time.Minute)
	u.status(newBuild, 30)
	u.status(oldBuild, 10)
	u.wantOutcome(req.RequestID, "", -1)
	u.clock = start.Add(30 * time.Minute)
	u.settle()
	u.wantOutcome(req.RequestID, gateway.OutcomeNoNewVersion, start.Add(30*time.Minute).Unix())
}

// Only a live status through the source the update went out through, from
// the Scout itself, counts.
func TestUpdateStatusOnlyThroughItsSource(t *testing.T) {
	u := newUpdateRig(t)
	u.runner.cfg.Sources = []string{gwSource, "other"}
	id := u.started()
	u.clock = u.clock.Add(2 * time.Minute)
	u.statusVia("other", gwObserver, newBuild, 30)
	u.statusVia("unlisted", gwObserver, newBuild, 30)
	u.statusVia(gwSource, strings.Repeat("C", 64), newBuild, 30)
	u.wantOutcome(id, "", -1)
	// With updates switched off the status path reads nothing.
	u.runner.cfg.Updates.Enabled = nil
	u.status(newBuild, 30)
	u.wantOutcome(id, "", -1)
	u.runner.cfg.Updates.Enabled = on()
	u.status(newBuild, 30)
	u.wantOutcome(id, gateway.OutcomeUnconfirmed, u.clock.Unix())
}

// The status path: a live status message with firmware_version and
// uptime_secs decides; a retained one does not.
func TestUpdateOutcomeFromTheStatusTopic(t *testing.T) {
	store := newTestStore(t)
	cfg := gatewayTestConfig()
	cfg.Gateway.Updates = &gateway.UpdatesConfig{Enabled: on()}
	now := time.Now().UTC()
	if _, err := store.db.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source,
		route, payload_type, len, packet_hash, status, exp, published_at, result_at, started_at, kind, firmware_before)
		VALUES ('u1', 1, ?, '', ?, '', ?, -1, -1, 0, '', 'started', ?, ?, ?, ?, 'update', ?)`,
		now.Add(-3*time.Minute).Unix(), gwObserver, gwSource, now.Add(-3*time.Minute).Unix(),
		now.Add(-3*time.Minute).Unix(), now.Add(-2*time.Minute).Unix(), now.Add(-2*time.Minute).Unix(), oldBuild); err != nil {
		t.Fatal(err)
	}
	topic := "meshcore/AAR/" + gwObserver + "/status"
	payload := func(build string) string {
		return fmt.Sprintf(`{"status":"online","origin":"bench","origin_id":"%s","timestamp":"%s","firmware_version":"%s","stats":{"uptime_secs":30}}`,
			gwObserver, time.Now().UTC().Format(time.RFC3339), build)
	}
	outcome := func() string {
		var o *string
		if err := store.db.QueryRow(`SELECT outcome FROM gateway_log WHERE id = 'u1'`).Scan(&o); err != nil {
			t.Fatal(err)
		}
		if o == nil {
			return ""
		}
		return *o
	}
	retained := newMockMsg(topic, payload(newBuild))
	retained.retained = true
	handleMessage(store, "test", MQTTSource{Name: gwSource}, retained, nil, nil, cfg)
	if got := outcome(); got != "" {
		t.Fatalf("a retained status decided %q", got)
	}
	handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg(topic, payload(newBuild)), nil, nil, cfg)
	if got := outcome(); got != gateway.OutcomeUnconfirmed {
		t.Fatalf("outcome %q after a live status with the new build", got)
	}
}

// One more result after started wins over what a status suggested, in
// both orders.
func TestUpdateFailedWinsOverAStatus(t *testing.T) {
	// A failed after a status with the old build.
	u := newUpdateRig(t)
	id := u.started()
	start := u.clock
	u.clock = u.clock.Add(2 * time.Minute)
	u.status(oldBuild, longUp)
	u.wantOutcome(id, gateway.OutcomeNotUpdated, u.clock.Unix())
	u.clock = u.clock.Add(time.Minute)
	u.answer(id, gateway.StatusFailed, "update_failed")
	r := u.wantOutcome(id, gateway.OutcomeFailed, u.clock.Unix())
	if r.status != gateway.StatusFailed || r.reason != "update_failed" || r.startedAt != start.Unix() || r.resultAt != start.Unix() {
		t.Fatalf("row %+v", r)
	}
	// A status after failed changes nothing, whatever it shows.
	u.clock = u.clock.Add(time.Minute)
	u.status(newBuild, 10)
	u.status(oldBuild, 10)
	u.wantOutcome(id, gateway.OutcomeFailed, r.outcomeAt)

	// The other order: failed first, then the statuses.
	u2 := newUpdateRig(t)
	id2 := u2.started()
	u2.clock = u2.clock.Add(time.Minute)
	u2.answer(id2, gateway.StatusFailed, "update_failed")
	at := u2.clock.Unix()
	u2.clock = u2.clock.Add(time.Minute)
	u2.status(newBuild, 10)
	u2.status(oldBuild, longUp)
	u2.wantOutcome(id2, gateway.OutcomeFailed, at)
	u2.clock = u2.clock.Add(time.Hour)
	u2.settle()
	u2.wantOutcome(id2, gateway.OutcomeFailed, at)

	// And after a new build was seen.
	u3 := newUpdateRig(t)
	id3 := u3.started()
	u3.clock = u3.clock.Add(time.Minute)
	u3.status(newBuild, 10)
	u3.clock = u3.clock.Add(time.Minute)
	u3.answer(id3, gateway.StatusFailed, "update_failed")
	u3.wantOutcome(id3, gateway.OutcomeFailed, u3.clock.Unix())
}

// dropped after started: updates were switched off before the flash.
func TestUpdateDroppedAfterStarted(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	start := u.clock
	u.clock = u.clock.Add(20 * time.Second)
	u.answer(id, gateway.StatusDropped, "disabled")
	r := u.wantOutcome(id, gateway.OutcomeDropped, u.clock.Unix())
	if r.status != gateway.StatusDropped || r.reason != "disabled" || r.startedAt != start.Unix() {
		t.Fatalf("row %+v", r)
	}
	// Free again, but the limit counts the start.
	if res := u.next(); res.Reason != gateway.ReasonUpdateLimit {
		t.Fatalf("next %+v", res)
	}
}

// Only failed and dropped count after started.
func TestUpdateOnlyFailedOrDroppedAfterStarted(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	before := u.outcome(id)
	for _, st := range []string{gateway.StatusSent, gateway.StatusUnknown} {
		u.answer(id, st, "")
	}
	if r := u.outcome(id); r != before {
		t.Fatalf("row %+v, want %+v", r, before)
	}
}

// A reason CoreScope does not know is kept and does not fail the result,
// first or after started. One that is no token is dropped, the result
// still counts.
func TestUpdateUnknownReasonIsKept(t *testing.T) {
	u := newUpdateRig(t)
	first := u.operatorRequest()
	u.scoutRuns(oldBuild)
	if res := u.ask(first); res.Status != gateway.StatusPublished {
		t.Fatalf("%+v", res)
	}
	u.answer(first.RequestID, gateway.StatusDropped, "a_newer_reason")
	if r := u.outcome(first.RequestID); r.status != gateway.StatusDropped || r.reason != "a_newer_reason" || r.outcome != "" {
		t.Fatalf("first answer %+v", r)
	}
	id := u.started()
	u.answer(id, gateway.StatusFailed, "partition_gone")
	if r := u.wantOutcome(id, gateway.OutcomeFailed, u.clock.Unix()); r.reason != "partition_gone" {
		t.Fatalf("row %+v", r)
	}
	u2 := newUpdateRig(t)
	id2 := u2.started()
	u2.answer(id2, gateway.StatusFailed, "Not A Token!")
	if r := u2.wantOutcome(id2, gateway.OutcomeFailed, u2.clock.Unix()); r.reason != "" || r.status != gateway.StatusFailed {
		t.Fatalf("row %+v", r)
	}
}

// A second started for the same id is ignored: the first one's time
// stays, and nothing new is logged.
func TestUpdateSecondStartedIsIgnored(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	before := u.outcome(id)
	rows := u.count(`SELECT COUNT(*) FROM gateway_log`)
	u.clock = u.clock.Add(time.Minute)
	u.answer(id, gateway.StatusStarted, "")
	if r := u.outcome(id); r != before {
		t.Fatalf("row %+v, want %+v", r, before)
	}
	if n := u.count(`SELECT COUNT(*) FROM gateway_log`); n != rows {
		t.Fatalf("%d rows, want %d", n, rows)
	}
}

// One more result counts, and only one: a third is ignored.
func TestUpdateThirdResultIsIgnored(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	u.clock = u.clock.Add(time.Minute)
	u.answer(id, gateway.StatusFailed, "update_failed")
	before := u.outcome(id)
	u.clock = u.clock.Add(time.Minute)
	u.answer(id, gateway.StatusDropped, "disabled")
	u.answer(id, gateway.StatusFailed, "other")
	if r := u.outcome(id); r != before {
		t.Fatalf("row %+v, want %+v", r, before)
	}
}

// The per-Scout limit counts a started update that later failed.
func TestUpdateLimitCountsAStartedUpdateThatFailed(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	start := u.clock
	u.clock = u.clock.Add(time.Minute)
	u.answer(id, gateway.StatusFailed, "update_failed")
	u.clock = u.clock.Add(time.Minute)
	if res := u.next(); res.Reason != gateway.ReasonUpdateLimit {
		t.Fatalf("after the failure: %+v", res)
	}
	u.clock = start.Add(6 * time.Hour)
	if res := u.next(); res.Status != gateway.StatusPublished {
		t.Fatalf("after the limit: %+v", res)
	}
}

// A Scout is held while its update has no outcome, up to the deadline,
// and while a new build is not confirmed, up to the window's end; then
// only the limit holds it. The times are read when asked, so the runner's
// settle need not have run.
func TestUpdateScoutIsFreedByTheOutcome(t *testing.T) {
	u := newUpdateRig(t)
	u.started()
	start := u.clock
	u.clock = start.Add(gateway.UpdateStatusGrace - time.Second)
	if res := u.next(); res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("no outcome yet: %+v", res)
	}
	u.clock = start.Add(2 * time.Minute)
	u.status(newBuild, 60)
	seen := u.clock
	if res := u.next(); res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("not confirmed: %+v", res)
	}
	u.clock = seen.Add(12*time.Minute - time.Second)
	if res := u.next(); res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("at the window's last second: %+v", res)
	}
	u.clock = seen.Add(12 * time.Minute)
	if res := u.next(); res.Reason != gateway.ReasonUpdateLimit {
		t.Fatalf("after the window: %+v", res)
	}

	// An outcome that ends it at once.
	u2 := newUpdateRig(t)
	u2.started()
	u2.clock = u2.clock.Add(2 * time.Minute)
	u2.status(oldBuild, longUp)
	if res := u2.next(); res.Reason != gateway.ReasonUpdateLimit {
		t.Fatalf("after not updated: %+v", res)
	}

	// No outcome at all: held up to the deadline.
	u3 := newUpdateRig(t)
	u3.started()
	start3 := u3.clock
	u3.clock = start3.Add(30*time.Minute - time.Second)
	if res := u3.next(); res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("before the deadline: %+v", res)
	}
	u3.clock = start3.Add(30 * time.Minute)
	if res := u3.next(); res.Reason != gateway.ReasonUpdateLimit {
		t.Fatalf("at the deadline: %+v", res)
	}
}

// Nothing new by the deadline: "no new version seen", at the deadline. A
// status after it changes nothing, also before settle ran.
func TestUpdateNoNewVersionByTheDeadline(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	start := u.clock
	u.clock = start.Add(30*time.Minute - time.Second)
	u.settle()
	u.wantOutcome(id, "", -1)
	u.clock = start.Add(30 * time.Minute)
	u.status(newBuild, 60)
	u.wantOutcome(id, "", -1)
	u.settle()
	r := u.wantOutcome(id, gateway.OutcomeNoNewVersion, start.Add(30*time.Minute).Unix())
	if r.status != gateway.StatusStarted || r.after != "" {
		t.Fatalf("row %+v", r)
	}
	// From the config.
	u2 := newUpdateRig(t)
	u2.runner.cfg.Updates.NoNewVersionMinutes = 45
	id2 := u2.started()
	start2 := u2.clock
	u2.clock = start2.Add(30 * time.Minute)
	u2.settle()
	u2.wantOutcome(id2, "", -1)
	u2.clock = start2.Add(45 * time.Minute)
	u2.settle()
	u2.wantOutcome(id2, gateway.OutcomeNoNewVersion, start2.Add(45*time.Minute).Unix())
}

// settle runs from the runner's round, not more often than once in
// updateSettleEvery.
func TestUpdateRunnerSettles(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	start := u.clock
	deadline := start.Add(30 * time.Minute)
	u.clock = deadline.Add(-10 * time.Second)
	u.upd.RunOnce(context.Background())
	u.wantOutcome(id, "", -1)
	// 10 s after the last settle: the round does not settle.
	u.clock = deadline
	u.upd.RunOnce(context.Background())
	u.wantOutcome(id, "", -1)
	u.clock = deadline.Add(updateSettleEvery - 10*time.Second)
	u.upd.RunOnce(context.Background())
	u.wantOutcome(id, gateway.OutcomeNoNewVersion, deadline.Unix())
}

// A started for an id that has no row is nobody's request: a row of its
// own, for the operator, with no who and no exp. It holds no Scout and
// counts against no limit.
func TestUpdateUnknownStartedIsLogged(t *testing.T) {
	u := newUpdateRig(t)
	stray := u.newID()
	u.answer(stray, gateway.StatusStarted, "")
	row := u.updateRow(stray)
	if row.kind != gateway.LogKindUpdate || row.account != "" || row.siteAdmin != -1 || row.exp != -1 ||
		row.publishedAt != -1 || row.startedAt != -1 || row.status != gateway.StatusStarted ||
		row.observer != gwObserver || row.source != gwSource || row.target != "" || row.route != -1 {
		t.Fatalf("row %+v", row)
	}
	if r := u.outcome(stray); r.outcome != "" || r.resultAt != u.clock.Unix() {
		t.Fatalf("outcome %+v", r)
	}
	if res := u.next(); res.Status != gateway.StatusPublished {
		t.Fatalf("a request after it: %+v", res)
	}
}

// At most one such row per Scout per answer window, so a flood of them
// cannot grow the log faster than that.
func TestUpdateUnknownStartedIsBounded(t *testing.T) {
	u := newUpdateRig(t)
	unknown := func() int {
		return u.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = 'update' AND exp IS NULL AND status = 'started'`)
	}
	start := u.clock
	for i := 0; i < 50; i++ {
		u.answer(u.newID(), gateway.StatusStarted, "")
	}
	if n := unknown(); n != 1 {
		t.Fatalf("%d rows after a flood", n)
	}
	u.clock = start.Add(gateway.UpdateAnswerWindow - time.Second)
	u.answer(u.newID(), gateway.StatusStarted, "")
	if n := unknown(); n != 1 {
		t.Fatalf("%d rows inside the window", n)
	}
	u.clock = start.Add(gateway.UpdateAnswerWindow)
	u.answer(u.newID(), gateway.StatusStarted, "")
	if n := unknown(); n != 2 {
		t.Fatalf("%d rows after the window", n)
	}
	// Another Scout has a window of its own.
	other := strings.Repeat("D", 64)
	u.otherScout(other, true)
	u.startedFrom(other)
	if n := unknown(); n != 3 {
		t.Fatalf("%d rows after another Scout's", n)
	}
}

// otherScout stores key as an observer whose last status through the
// downlink source says update (or not), as a Scout's would.
func (u *updateRig) otherScout(key string, update bool) {
	u.t.Helper()
	if err := u.store.UpsertObserverAt(key, "other", "XXX", nil, ""); err != nil {
		u.t.Fatal(err)
	}
	d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOff, BudgetMs: 36000, LeftMs: 36000, Update: update}
	if err := u.store.UpdateObserverDownlink(key, gwSource, d, u.clock); err != nil {
		u.t.Fatal(err)
	}
}

// startedFrom sends a started for a new id as key would, on its own topic.
func (u *updateRig) startedFrom(key string) {
	u.t.Helper()
	payload := fmt.Sprintf(`{"v":1,"origin_id":"%s","id":"%s","status":"started","left_ms":1,"at":1}`, key, u.newID())
	handleTxResult(u.store, u.runner.cfg, "test", gwSource, key, []byte(payload), u.clock)
}

// An unknown started is logged only for a Scout: a key whose last status
// through that source said update. Any other key is nobody's Scout, and
// its started writes nothing, however many keys there are.
func TestUpdateUnknownStartedOnlyForAScout(t *testing.T) {
	u := newUpdateRig(t)
	rows := func() int {
		return u.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = 'update'`)
	}
	for i := 0; i < 500; i++ {
		u.startedFrom(fmt.Sprintf("%064X", i+1))
	}
	if n := rows(); n != 0 {
		t.Fatalf("%d rows for keys that are no observer", n)
	}
	noUpdate := strings.Repeat("A", 64)
	u.otherScout(noUpdate, false)
	u.startedFrom(noUpdate)
	if n := rows(); n != 0 {
		t.Fatalf("%d rows for an observer whose status says no update", n)
	}
	// A Scout whose state came through another source.
	elsewhere := strings.Repeat("B", 64)
	u.otherScout(elsewhere, true)
	u.exec(`UPDATE observers SET downlink_source = 'other' WHERE id = ?`, elsewhere)
	u.startedFrom(elsewhere)
	if n := rows(); n != 0 {
		t.Fatalf("%d rows for a Scout of another source", n)
	}
	// Lower case in the observers table is the same Scout.
	lower := strings.Repeat("c", 64)
	u.otherScout(lower, true)
	u.startedFrom(strings.ToUpper(lower))
	if n := rows(); n != 1 {
		t.Fatalf("%d rows for a Scout stored in lower case", n)
	}
}

// However many Scouts send one, the log takes at most
// unknownStartedCap such rows in an answer window.
func TestUpdateUnknownStartedHasAGlobalCap(t *testing.T) {
	u := newUpdateRig(t)
	unknown := func() int {
		return u.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = 'update' AND exp IS NULL AND status = 'started'`)
	}
	start := u.clock
	for i := 0; i < unknownStartedCap+5; i++ {
		key := fmt.Sprintf("%064X", i+1)
		u.otherScout(key, true)
		u.startedFrom(key)
	}
	if n := unknown(); n != unknownStartedCap {
		t.Fatalf("%d rows in one window, cap %d", n, unknownStartedCap)
	}
	u.clock = start.Add(gateway.UpdateAnswerWindow)
	u.startedFrom(fmt.Sprintf("%064X", unknownStartedCap+1))
	if n := unknown(); n != unknownStartedCap+1 {
		t.Fatalf("%d rows after the window", n)
	}
}

// An unknown started is logged only through a downlink source, while
// updates are on, and never for an id another row has.
func TestUpdateUnknownStartedOnlyWhereItCounts(t *testing.T) {
	u := newUpdateRig(t)
	send := func(source, id string) {
		payload := fmt.Sprintf(`{"v":1,"origin_id":"%s","id":"%s","status":"started","left_ms":1,"at":1}`, gwObserver, id)
		handleTxResult(u.store, u.runner.cfg, "test", source, gwObserver, []byte(payload), u.clock)
	}
	send("unlisted", u.newID())
	u.runner.cfg.Updates.Enabled = nil
	send(gwSource, u.newID())
	u.runner.cfg.Updates.Enabled = on()
	// A packet command's id.
	u.scoutSays(true, gateway.StateOn, u.clock)
	req := u.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	if res := u.send(req); res.Status != gateway.StatusPublished {
		t.Fatalf("packet %+v", res)
	}
	send(gwSource, req.RequestID)
	if n := u.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = 'update'`); n != 0 {
		t.Fatalf("%d update rows", n)
	}
}

// A failed for the id of a started nobody asked for changes nothing: only
// an update the Scout answered started (started_at set) takes a second
// result.
func TestUpdateFailedAfterAnUnknownStartedIsIgnored(t *testing.T) {
	u := newUpdateRig(t)
	stray := u.newID()
	u.answer(stray, gateway.StatusStarted, "")
	before := u.outcome(stray)
	u.clock = u.clock.Add(time.Second)
	u.answer(stray, gateway.StatusFailed, "flash")
	if r := u.outcome(stray); r != before {
		t.Fatalf("row after a failed %+v, before %+v", r, before)
	}
}

// The status path's outcome write names the outcome it read: a row a
// status, a result or the runner changed after the read keeps that.
func TestUpdateOutcomeWriteLosesToAChangeInBetween(t *testing.T) {
	u := newUpdateRig(t)
	id := u.started()
	u.clock = u.clock.Add(time.Minute)
	u.status(newBuild, 30)
	r := u.wantOutcome(id, gateway.OutcomeUnconfirmed, u.clock.Unix())
	// A write that read the row before that status.
	wrote, err := u.store.writeUpdateOutcome(context.Background(), id, "", gateway.OutcomeNotUpdated, nil, u.clock.Add(time.Second))
	if err != nil || wrote {
		t.Fatalf("wrote %v, err %v", wrote, err)
	}
	if got := u.outcome(id); got != r {
		t.Fatalf("row %+v, want %+v", got, r)
	}
	// The write that read the row as it is goes through.
	wrote, err = u.store.writeUpdateOutcome(context.Background(), id, gateway.OutcomeUnconfirmed, gateway.OutcomeRolledBack, nil, u.clock.Add(time.Second))
	if err != nil || !wrote {
		t.Fatalf("current read: wrote %v, err %v", wrote, err)
	}
}

// The status path's read, the unknown started's check and settle's reads
// use the partial index over the update rows. The cap's count over all
// Scouts uses the time index: the update index names no time, so by it the
// count would read every update row the log keeps, on every unknown
// started.
func TestUpdateOutcomeQueriesUseTheUpdateIndex(t *testing.T) {
	u := newUpdateRig(t)
	for name, c := range map[string]struct {
		q     string
		args  []interface{}
		index string
	}{
		"open update":     {sqlOpenUpdate, []interface{}{gwObserver, gwSource, 1, 1}, "idx_gateway_log_update"},
		"unknown started": {sqlUnknownStartedRecent, []interface{}{gwObserver, 1}, "idx_gateway_log_update"},
		"unknown count":   {sqlUnknownStartedCount, []interface{}{1}, "idx_gateway_log_created (created_at>?)"},
		"unconfirmed":     {sqlSettleUnconfirmed, []interface{}{1}, "idx_gateway_log_update"},
		"no new version":  {sqlSettleNoNewVersion, []interface{}{1}, "idx_gateway_log_update"},
	} {
		rows, err := u.store.db.Query(`EXPLAIN QUERY PLAN `+c.q, c.args...)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		rows.Close()
		p := strings.Join(plan, "; ")
		if !strings.Contains(p, c.index) || strings.Contains(p, "SCAN gateway_log;") ||
			strings.HasSuffix(p, "SCAN gateway_log") {
			t.Errorf("%s: plan %q", name, p)
		}
	}
}

// decideUpdateOutcome is the rule a status is read by.
func TestDecideUpdateOutcome(t *testing.T) {
	start := int64(1_800_000_000)
	up := func(v int64) *int64 { return &v }
	for _, c := range []struct {
		name    string
		outcome string
		build   string
		uptime  *int64
		since   int64 // seconds since started
		want    string
	}{
		{"new build", "", newBuild, up(10), 120, gateway.OutcomeUnconfirmed},
		{"new build, no uptime", "", newBuild, nil, 120, gateway.OutcomeUnconfirmed},
		{"new build again", gateway.OutcomeUnconfirmed, newBuild, up(10), 300, ""},
		{"old build, no restart", "", oldBuild, up(longUp), 120, gateway.OutcomeNotUpdated},
		{"old build, up exactly since started", "", oldBuild, up(120), 120, gateway.OutcomeNotUpdated},
		{"old build, no restart, inside the grace", "", oldBuild, up(longUp), 59, ""},
		{"old build, restarted", "", oldBuild, up(119), 120, gateway.OutcomeRolledBack},
		{"old build, restarted, inside the grace", "", oldBuild, up(5), 30, gateway.OutcomeRolledBack},
		{"old build, no uptime", "", oldBuild, nil, 600, ""},
		{"after a new build, old build restarted", gateway.OutcomeUnconfirmed, oldBuild, up(30), 600, gateway.OutcomeRolledBack},
		{"after a new build, old build not restarted", gateway.OutcomeUnconfirmed, oldBuild, up(longUp), 600, ""},
		{"no build", "", "", up(5), 600, ""},
	} {
		o := openUpdate{StartedAt: start, FirmwareBefore: oldBuild, Outcome: c.outcome}
		got := decideUpdateOutcome(o, scoutStatus{Firmware: c.build, Uptime: c.uptime}, time.Unix(start+c.since, 0))
		if got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
	if got := decideUpdateOutcome(openUpdate{StartedAt: start}, scoutStatus{Firmware: newBuild}, time.Unix(start+60, 0)); got != "" {
		t.Errorf("no build at the publish: %q", got)
	}
}
