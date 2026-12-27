package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

// Updates through MeshView (Scout, docs/specs/gateway-downlink.md §3, §5,
// §9): the update runner takes a gateway.UpdateRequest from its own queue,
// checks everything again, logs it as kind 'update' and publishes the update
// message on the Scout's command topic, through the source its status came
// through. Only an update the Scout answered started counts against the
// per-Scout limit.

const gwSiteAdmin = "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a"

type updateRig struct {
	*gwRig
	upd *updateRunner
	uq  *channelregistry.Queue
}

// newUpdateRig is newGwRig with updates switched on and the Scout's last
// status, now, saying update: true with downlink off: an update needs no
// state "on" (§9).
func newUpdateRig(t *testing.T) *updateRig {
	t.Helper()
	r := newGwRig(t)
	r.runner.cfg.Updates = &gateway.UpdatesConfig{Enabled: on()}
	u := &updateRig{gwRig: r, upd: newUpdateRunner(r.runner), uq: channelregistry.NewQueue(gateway.UpdateQueueDir(r.store.path))}
	u.scoutSays(true, gateway.StateOff, r.clock)
	return u
}

// scoutSays stores the Scout's downlink object as a status at at would.
func (u *updateRig) scoutSays(update bool, state string, at time.Time) {
	u.t.Helper()
	d := &gateway.DownlinkStatus{V: 1, State: state, BudgetMs: 36000, LeftMs: 36000, CLI: true, Update: update}
	if err := u.store.UpdateObserverDownlink(gwObserver, gwSource, d, at); err != nil {
		u.t.Fatal(err)
	}
}

func (u *updateRig) newID() string {
	u.t.Helper()
	id, err := gateway.NewCommandID()
	if err != nil {
		u.t.Fatal(err)
	}
	return id
}

func (u *updateRig) operatorRequest() gateway.UpdateRequest {
	return gateway.UpdateRequest{RequestID: u.newID(), CreatedAt: u.clock.UnixMilli(), Operator: true,
		Observer: gwObserver, Source: gwSource}
}

func (u *updateRig) siteAdminRequest(aid string) gateway.UpdateRequest {
	return gateway.UpdateRequest{RequestID: u.newID(), CreatedAt: u.clock.UnixMilli(), AccountID: aid, SiteAdmin: true,
		Observer: gwObserver, Source: gwSource}
}

// result reads request id's queue result; the request must be done.
func (u *updateRig) result(id string) gateway.QueueResult {
	u.t.Helper()
	var res gateway.QueueResult
	queued, err := u.uq.LookupValue(id, &res)
	if err != nil || queued {
		u.t.Fatalf("request %s not completed (queued %v, err %v)", id, queued, err)
	}
	return res
}

// ask queues req as the server's door will (gateway.EnqueueUpdate), runs
// the update runner once and returns the queue result.
func (u *updateRig) ask(req gateway.UpdateRequest) gateway.QueueResult {
	u.t.Helper()
	if err := gateway.EnqueueUpdate(u.uq, req); err != nil {
		u.t.Fatal(err)
	}
	u.upd.RunOnce(context.Background())
	return u.result(req.RequestID)
}

// askRaw queues v as it is, unchecked, as a file someone else wrote.
func (u *updateRig) askRaw(id string, v interface{}) gateway.QueueResult {
	u.t.Helper()
	if err := u.uq.EnqueueValue(id, v, gateway.MaxQueued); err != nil {
		u.t.Fatal(err)
	}
	u.upd.RunOnce(context.Background())
	return u.result(id)
}

// answer is the Scout's result for id, as it comes on .../txresult.
func (u *updateRig) answer(id, status, reason string) {
	u.t.Helper()
	r := ""
	if reason != "" {
		r = `,"reason":"` + reason + `"`
	}
	payload := fmt.Sprintf(`{"v":1,"origin_id":"%s","id":"%s","status":"%s"%s,"airtime_ms":0,"left_ms":36000,"at":%d}`,
		gwObserver, id, status, r, u.clock.Unix())
	handleTxResult(u.store, u.runner.cfg, "test", gwSource, gwObserver, []byte(payload), u.clock)
}

// updateRow is one update's log row, NULLs as -1 or "".
type updateRow struct {
	kind, account, observer, target, source, packetHash, status, reason string
	route, payloadType, length, siteAdmin, exp, publishedAt, startedAt  int64
}

func (u *updateRig) updateRow(id string) updateRow {
	u.t.Helper()
	var r updateRow
	if err := u.store.db.QueryRow(`SELECT COALESCE(kind, ''), account_id, observer, target, source, packet_hash, status,
		COALESCE(reason, ''), route, payload_type, len, COALESCE(site_admin, -1), COALESCE(exp, -1),
		COALESCE(published_at, -1), COALESCE(started_at, -1) FROM gateway_log WHERE id = ?`, id).Scan(
		&r.kind, &r.account, &r.observer, &r.target, &r.source, &r.packetHash, &r.status, &r.reason,
		&r.route, &r.payloadType, &r.length, &r.siteAdmin, &r.exp, &r.publishedAt, &r.startedAt); err != nil {
		u.t.Fatalf("log row %s: %v", id, err)
	}
	return r
}

// updatePublished is what p was handed, oldest first. The tests read the
// fake publisher only through it and never write its calls.
func updatePublished(p *fakePublisher) []published { return p.calls() }

func (u *updateRig) published() int {
	u.t.Helper()
	return u.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = 'update' AND published_at IS NOT NULL`)
}

func TestUpdatePublishesTheMessage(t *testing.T) {
	u := newUpdateRig(t)
	req := u.operatorRequest()
	if res := u.ask(req); res.Status != gateway.StatusPublished || res.Reason != "" {
		t.Fatalf("result %+v", res)
	}
	calls := updatePublished(u.pub)
	if len(calls) != 1 {
		t.Fatalf("%d publishes", len(calls))
	}
	call := calls[0]
	if call.topic != "meshcore/downlink/"+gwObserver {
		t.Fatalf("topic %q", call.topic)
	}
	want := `{"v":1,"id":"` + req.RequestID + `","do":"update","exp":` + strconv.FormatInt(u.clock.Add(30*time.Second).Unix(), 10) + `}`
	if string(call.payload) != want {
		t.Fatalf("payload\n%s\nwant\n%s", call.payload, want)
	}
	row := u.updateRow(req.RequestID)
	if row.kind != gateway.LogKindUpdate || row.status != gateway.StatusPublished || row.observer != gwObserver ||
		row.source != gwSource || row.exp != u.clock.Add(30*time.Second).Unix() || row.publishedAt != u.clock.Unix() ||
		row.startedAt != -1 {
		t.Fatalf("log row %+v", row)
	}
	// No packet: no target, no packet fields, nothing the packet checks
	// (seen before, the counts by type) could match.
	if row.target != "" || row.packetHash != "" || row.route != -1 || row.payloadType != -1 || row.length != 0 {
		t.Fatalf("packet fields %+v", row)
	}
}

// The log row records who asked: the operator (no account, no mark) or a
// site admin (the account, site_admin 1).
func TestUpdateLogsWhoAsked(t *testing.T) {
	u := newUpdateRig(t)
	u.runner.cfg.SiteAdminAccounts = []string{gwSiteAdmin}
	op := u.operatorRequest()
	if res := u.ask(op); res.Status != gateway.StatusPublished {
		t.Fatalf("operator %+v", res)
	}
	if row := u.updateRow(op.RequestID); row.account != "" || row.siteAdmin != -1 {
		t.Fatalf("operator's row %+v", row)
	}
	u.answer(op.RequestID, gateway.StatusDropped, "up_to_date")
	sa := u.siteAdminRequest(gwSiteAdmin)
	if res := u.ask(sa); res.Status != gateway.StatusPublished {
		t.Fatalf("site admin %+v", res)
	}
	if row := u.updateRow(sa.RequestID); row.account != gwSiteAdmin || row.siteAdmin != 1 || row.kind != gateway.LogKindUpdate {
		t.Fatalf("site admin's row %+v", row)
	}
}

func TestUpdateRefusals(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(u *updateRig, req *gateway.UpdateRequest)
		reason string
	}{
		{"the gateway is off", func(u *updateRig, _ *gateway.UpdateRequest) { u.runner.cfg.Enabled = nil }, gateway.ReasonGatewayDisabled},
		{"no updates block", func(u *updateRig, _ *gateway.UpdateRequest) { u.runner.cfg.Updates = nil }, gateway.ReasonUpdatesDisabled},
		{"the switch is off", func(u *updateRig, _ *gateway.UpdateRequest) {
			off := false
			u.runner.cfg.Updates.Enabled = &off
		}, gateway.ReasonUpdatesDisabled},
		{"expired", func(u *updateRig, req *gateway.UpdateRequest) {
			req.CreatedAt = u.clock.Add(-11 * time.Second).UnixMilli()
		}, reasonExpired},
		{"from the future", func(u *updateRig, req *gateway.UpdateRequest) {
			req.CreatedAt = u.clock.Add(11 * time.Second).UnixMilli()
		}, reasonExpired},
		{"no publisher for the source", func(u *updateRig, _ *gateway.UpdateRequest) {
			delete(u.runner.publishers, gwSource)
		}, reasonNoSource},
		{"the source is not a downlink source", func(u *updateRig, req *gateway.UpdateRequest) {
			u.runner.publishers["other"] = u.pub
			req.Source = "other"
		}, reasonNoSource},
		{"no status", func(u *updateRig, _ *gateway.UpdateRequest) {
			if err := u.store.ClearObserverDownlink(gwObserver, gwSource); err != nil {
				u.t.Fatal(err)
			}
		}, reasonObserver},
		{"a stale status", func(u *updateRig, _ *gateway.UpdateRequest) {
			u.scoutSays(true, gateway.StateOff, u.clock.Add(-16*time.Minute))
		}, reasonObserver},
		{"its status came through another source", func(u *updateRig, req *gateway.UpdateRequest) {
			u.runner.cfg.Sources = append(u.runner.cfg.Sources, "second")
			u.runner.publishers["second"] = u.pub
			req.Source = "second"
		}, reasonObserver},
		{"another contract version", func(u *updateRig, _ *gateway.UpdateRequest) {
			d := &gateway.DownlinkStatus{V: 2, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000, Update: true}
			if err := u.store.UpdateObserverDownlink(gwObserver, gwSource, d, u.clock); err != nil {
				u.t.Fatal(err)
			}
		}, reasonObserver},
		{"blacklisted", func(u *updateRig, _ *gateway.UpdateRequest) {
			u.runner.blacklisted = func(id string) bool { return strings.EqualFold(id, gwObserver) }
		}, reasonObserver},
		{"the Scout says update: false", func(u *updateRig, _ *gateway.UpdateRequest) {
			u.scoutSays(false, gateway.StateOn, u.clock)
		}, gateway.ReasonObserverNoUpdate},
		{"a site admin the list does not name", func(u *updateRig, req *gateway.UpdateRequest) {
			*req = u.siteAdminRequest(gwSiteAdmin)
			u.runner.cfg.SiteAdminAccounts = []string{strings.Repeat("e", 32)}
		}, gateway.ReasonNotSiteAdmin},
		{"a site admin, no list here", func(u *updateRig, req *gateway.UpdateRequest) {
			*req = u.siteAdminRequest(gwSiteAdmin)
		}, gateway.ReasonNotSiteAdmin},
		{"a site admin allowCompanions leaves out", func(u *updateRig, req *gateway.UpdateRequest) {
			*req = u.siteAdminRequest(gwSiteAdmin)
			u.runner.cfg.SiteAdminAccounts = []string{gwSiteAdmin}
			u.runner.cfg.AllowCompanions = []string{strings.Repeat("e5", 32)}
		}, reasonGatewayClosed},
		{"another update in progress", func(u *updateRig, _ *gateway.UpdateRequest) {
			if res := u.ask(u.operatorRequest()); res.Status != gateway.StatusPublished {
				u.t.Fatalf("setup: %+v", res)
			}
		}, gateway.ReasonUpdateInProgress},
		{"the per-Scout limit", func(u *updateRig, req *gateway.UpdateRequest) {
			first := u.operatorRequest()
			if res := u.ask(first); res.Status != gateway.StatusPublished {
				u.t.Fatalf("setup: %+v", res)
			}
			u.answer(first.RequestID, gateway.StatusStarted, "")
			u.clock = u.clock.Add(time.Hour)
			u.scoutSays(true, gateway.StateOff, u.clock)
			req.CreatedAt = u.clock.UnixMilli()
		}, gateway.ReasonUpdateLimit},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			u := newUpdateRig(t)
			req := u.operatorRequest()
			c.setup(u, &req)
			before := len(updatePublished(u.pub))
			res := u.askRaw(req.RequestID, req)
			if res.Status != gateway.StatusRefused || res.Reason != c.reason {
				t.Fatalf("%+v, want refused %s", res, c.reason)
			}
			if n := len(updatePublished(u.pub)) - before; n != 0 {
				t.Fatalf("published %d", n)
			}
			row := u.updateRow(req.RequestID)
			if row.kind != gateway.LogKindUpdate || row.status != gateway.StatusRefused || row.reason != c.reason ||
				row.publishedAt != -1 || row.exp != -1 {
				t.Fatalf("log row %+v", row)
			}
			if req.SiteAdmin && (row.account != req.AccountID || row.siteAdmin != 1) {
				t.Fatalf("a site admin's refused row %+v", row)
			}
		})
	}
}

// A file that does not parse is answered and not logged; one that parses
// but does not validate is logged when its id can be the row's.
func TestUpdateBadRequests(t *testing.T) {
	u := newUpdateRig(t)
	id := u.newID()
	if err := os.MkdirAll(gateway.UpdateQueueDir(u.store.path), 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(gateway.UpdateQueueDir(u.store.path), "cmd-"+id+".json")
	if err := os.WriteFile(path, []byte(`{"requestId":"`+id+`","createdAt":1,"operator":"yes"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	u.upd.RunOnce(context.Background())
	if res := u.result(id); res.Status != gateway.StatusRefused || res.Reason != reasonBadRequest {
		t.Fatalf("not JSON of the shape: %+v", res)
	}
	if n := u.count(`SELECT COUNT(*) FROM gateway_log WHERE id = ?`, id); n != 0 {
		t.Fatal("an unparsed file was logged")
	}
	bad := u.operatorRequest()
	bad.Observer = strings.ToLower(gwObserver)
	if res := u.askRaw(bad.RequestID, bad); res.Status != gateway.StatusRefused || res.Reason != reasonBadRequest {
		t.Fatalf("lowercase observer: %+v", res)
	}
	if row := u.updateRow(bad.RequestID); row.kind != gateway.LogKindUpdate || row.reason != reasonBadRequest {
		t.Fatalf("bad request's row %+v", row)
	}
	nobody := u.operatorRequest()
	nobody.Operator = false
	if res := u.askRaw(nobody.RequestID, nobody); res.Status != gateway.StatusRefused || res.Reason != reasonBadRequest {
		t.Fatalf("nobody asked: %+v", res)
	}
	// An unreadable file is discarded.
	junk := filepath.Join(gateway.UpdateQueueDir(u.store.path), "cmd-"+u.newID()+".json")
	if err := os.WriteFile(junk, []byte(`not json`), 0o600); err != nil {
		t.Fatal(err)
	}
	u.upd.RunOnce(context.Background())
	if _, err := os.Stat(junk); !os.IsNotExist(err) {
		t.Fatalf("unreadable file kept (%v)", err)
	}
	if len(updatePublished(u.pub)) != 0 || u.published() != 0 {
		t.Fatal("something was published")
	}
}

// The operator's switch, off by default: nothing goes out, whoever asks.
func TestUpdateSwitchOff(t *testing.T) {
	u := newUpdateRig(t)
	u.runner.cfg.Updates = &gateway.UpdatesConfig{}
	u.runner.cfg.SiteAdminAccounts = []string{gwSiteAdmin}
	for _, req := range []gateway.UpdateRequest{u.operatorRequest(), u.siteAdminRequest(gwSiteAdmin)} {
		if res := u.ask(req); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonUpdatesDisabled {
			t.Fatalf("%+v", res)
		}
	}
	if len(updatePublished(u.pub)) != 0 || u.published() != 0 {
		t.Fatal("published with the switch off")
	}
}

// One request per Scout at a time: two in one round, the second is refused.
func TestUpdateTwoInOneRound(t *testing.T) {
	u := newUpdateRig(t)
	a, b := u.operatorRequest(), u.operatorRequest()
	b.CreatedAt++ // after a in the queue's order
	for _, r := range []gateway.UpdateRequest{a, b} {
		if err := gateway.EnqueueUpdate(u.uq, r); err != nil {
			t.Fatal(err)
		}
	}
	u.upd.RunOnce(context.Background())
	if res := u.result(a.RequestID); res.Status != gateway.StatusPublished {
		t.Fatalf("first %+v", res)
	}
	if res := u.result(b.RequestID); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("second %+v", res)
	}
	if n := len(updatePublished(u.pub)); n != 1 {
		t.Fatalf("%d publishes", n)
	}
}

// Two requests for one Scout at the same moment: the checks and the log row
// are one step, so only one passes, also while its publish waits for the
// broker.
func TestUpdateRaceOnlyOnePublishes(t *testing.T) {
	u := newUpdateRig(t)
	pub := newHeldPublisher(gwObserver)
	u.runner.publishers[gwSource] = pub
	call := func(req gateway.UpdateRequest) <-chan gateway.QueueResult {
		data, err := json.Marshal(req)
		if err != nil {
			t.Fatal(err)
		}
		out := make(chan gateway.QueueResult, 1)
		go func() { out <- u.upd.handle(context.Background(), data) }()
		return out
	}
	first := call(u.operatorRequest())
	select {
	case <-pub.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the first request never reached the publisher")
	}
	second, ok := within(call(u.operatorRequest()), 2*time.Second)
	close(pub.release)
	if !ok {
		t.Fatal("the second request waited for the first's publish")
	}
	if second.Status != gateway.StatusRefused || second.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("second %+v", second)
	}
	if res, ok := within(first, 5*time.Second); !ok || res.Status != gateway.StatusPublished {
		t.Fatalf("first %+v (done %v)", res, ok)
	}
	if n := u.published(); n != 1 {
		t.Fatalf("%d published", n)
	}
}

// A failed read of what holds the Scout refuses, as an update in progress
// does: the runner never publishes on a check it could not make.
func TestUpdateInProgressReadErrorRefuses(t *testing.T) {
	u := newUpdateRig(t)
	// Of the runner's reads, only the hold names outcome_at.
	u.exec(`ALTER TABLE gateway_log RENAME COLUMN outcome_at TO outcome_at_gone`)
	if res := u.ask(u.operatorRequest()); res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("result %+v", res)
	}
	if n := len(updatePublished(u.pub)); n != 0 {
		t.Fatalf("published %d", n)
	}
}

// An update holds its Scout while it waits for its first answer, for
// UpdateAnswerWindow at most. A dropped answer ends it at once; a Scout
// that never answers holds it no longer than the window.
func TestUpdateInProgressEndsWithTheAnswer(t *testing.T) {
	u := newUpdateRig(t)
	first := u.operatorRequest()
	if res := u.ask(first); res.Status != gateway.StatusPublished {
		t.Fatalf("first %+v", res)
	}
	u.clock = u.clock.Add(time.Minute)
	u.scoutSays(true, gateway.StateOff, u.clock)
	if res := u.ask(u.operatorRequest()); res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("while the first waits: %+v", res)
	}
	u.answer(first.RequestID, gateway.StatusDropped, "busy")
	second := u.operatorRequest()
	if res := u.ask(second); res.Status != gateway.StatusPublished {
		t.Fatalf("after a dropped answer: %+v", res)
	}
	// No answer at all: held until the window ends, then free.
	u.clock = u.clock.Add(gateway.UpdateAnswerWindow - time.Second)
	u.scoutSays(true, gateway.StateOff, u.clock)
	if res := u.ask(u.operatorRequest()); res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("inside the answer window: %+v", res)
	}
	u.clock = u.clock.Add(time.Second)
	u.scoutSays(true, gateway.StateOff, u.clock)
	if res := u.ask(u.operatorRequest()); res.Status != gateway.StatusPublished {
		t.Fatalf("after the answer window: %+v", res)
	}
}

// The per-Scout limit (gateway.updates.perScoutHours, default 6) counts
// only updates the Scout answered started. A started update with no
// outcome also holds its Scout up to the "no new version seen" deadline
// (gateway.updates.noNewVersionMinutes, default 30), and the limit after
// that.
func TestUpdateLimitCountsOnlyStarted(t *testing.T) {
	u := newUpdateRig(t)
	first := u.operatorRequest()
	if res := u.ask(first); res.Status != gateway.StatusPublished {
		t.Fatalf("first %+v", res)
	}
	u.answer(first.RequestID, gateway.StatusStarted, "")
	if row := u.updateRow(first.RequestID); row.status != gateway.StatusStarted || row.startedAt != u.clock.Unix() {
		t.Fatalf("started row %+v", row)
	}
	step := func(d time.Duration, wantStatus, wantReason string) {
		t.Helper()
		u.clock = u.clock.Add(d)
		u.scoutSays(true, gateway.StateOff, u.clock)
		res := u.ask(u.operatorRequest())
		if res.Status != wantStatus || res.Reason != wantReason {
			t.Fatalf("at +%v: %+v, want %s %s", d, res, wantStatus, wantReason)
		}
	}
	start := u.clock
	step(30*time.Minute-time.Second, gateway.StatusRefused, gateway.ReasonUpdateInProgress)
	step(time.Second, gateway.StatusRefused, gateway.ReasonUpdateLimit)
	step(start.Add(6*time.Hour-time.Second).Sub(u.clock), gateway.StatusRefused, gateway.ReasonUpdateLimit)
	step(time.Second, gateway.StatusPublished, "")
}

// An answer that started nothing leaves the next request free at once,
// whatever its reason.
func TestUpdateDroppedStartsNothing(t *testing.T) {
	u := newUpdateRig(t)
	for _, reason := range []string{"up_to_date", "busy", "check_failed", "needs_cable", "disabled", "no_time", "a_new_reason"} {
		req := u.operatorRequest()
		if res := u.ask(req); res.Status != gateway.StatusPublished {
			t.Fatalf("before %s: %+v", reason, res)
		}
		u.answer(req.RequestID, gateway.StatusDropped, reason)
		if row := u.updateRow(req.RequestID); row.status != gateway.StatusDropped || row.reason != reason || row.startedAt != -1 {
			t.Fatalf("%s: row %+v", reason, row)
		}
	}
	if n := u.published(); n != 7 {
		t.Fatalf("%d published, want 7", n)
	}
}

func TestUpdateLimitFromTheConfig(t *testing.T) {
	u := newUpdateRig(t)
	u.runner.cfg.Updates.PerScoutHours = 1
	first := u.operatorRequest()
	if res := u.ask(first); res.Status != gateway.StatusPublished {
		t.Fatalf("first %+v", res)
	}
	u.answer(first.RequestID, gateway.StatusStarted, "")
	u.clock = u.clock.Add(time.Hour - time.Second)
	u.scoutSays(true, gateway.StateOff, u.clock)
	if res := u.ask(u.operatorRequest()); res.Reason != gateway.ReasonUpdateLimit {
		t.Fatalf("inside the hour: %+v", res)
	}
	u.clock = u.clock.Add(time.Second)
	u.scoutSays(true, gateway.StateOff, u.clock)
	if res := u.ask(u.operatorRequest()); res.Status != gateway.StatusPublished {
		t.Fatalf("after the hour: %+v", res)
	}
}

// The limit is the Scout's, not the asker's: a site admin's started update
// holds the operator back too, and the other way round.
func TestUpdateLimitIsTheScouts(t *testing.T) {
	u := newUpdateRig(t)
	u.runner.cfg.SiteAdminAccounts = []string{gwSiteAdmin}
	sa := u.siteAdminRequest(gwSiteAdmin)
	if res := u.ask(sa); res.Status != gateway.StatusPublished {
		t.Fatalf("site admin %+v", res)
	}
	u.answer(sa.RequestID, gateway.StatusStarted, "")
	u.clock = u.clock.Add(time.Hour)
	u.scoutSays(true, gateway.StateOff, u.clock)
	if res := u.ask(u.operatorRequest()); res.Reason != gateway.ReasonUpdateLimit {
		t.Fatalf("operator after a site admin's started update: %+v", res)
	}
}

// started is an update message's answer: for a packet command's id it is
// ignored, and the command keeps its status.
func TestUpdateStartedOnlyForAnUpdateRow(t *testing.T) {
	u := newUpdateRig(t)
	u.scoutSays(true, gateway.StateOn, u.clock)
	req := u.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	if res := u.send(req); res.Status != gateway.StatusPublished {
		t.Fatalf("packet %+v", res)
	}
	u.answer(req.RequestID, gateway.StatusStarted, "")
	if st, _, _ := u.logRow(req.RequestID); st != gateway.StatusPublished {
		t.Fatalf("a packet command took started: %s", st)
	}
	if n := u.count(`SELECT COUNT(*) FROM gateway_log WHERE started_at IS NOT NULL`); n != 0 {
		t.Fatalf("%d rows with a start time", n)
	}
	// Its sent still counts, as before.
	u.answer(req.RequestID, gateway.StatusSent, "")
	if st, _, _ := u.logRow(req.RequestID); st != gateway.StatusSent {
		t.Fatalf("after sent: %s", st)
	}
}

// A publish the broker may have taken (no PUBACK in time, or another
// error) holds the Scout as a published one does; a publish that found no
// connection gives the slot back.
func TestUpdatePublishFailure(t *testing.T) {
	u := newUpdateRig(t)
	u.pub.err = errPublishTimeout
	first := u.operatorRequest()
	if res := u.ask(first); res.Status != gateway.StatusPublishFailed || res.Reason != reasonPublishTimeout {
		t.Fatalf("timeout %+v", res)
	}
	u.pub.err = nil
	if res := u.ask(u.operatorRequest()); res.Reason != gateway.ReasonUpdateInProgress {
		t.Fatalf("after a timeout: %+v", res)
	}
	// Its started still counts.
	u.answer(first.RequestID, gateway.StatusStarted, "")
	if row := u.updateRow(first.RequestID); row.status != gateway.StatusStarted || row.startedAt != u.clock.Unix() {
		t.Fatalf("started after a timeout: %+v", row)
	}

	u = newUpdateRig(t)
	u.pub.down = true
	if res := u.ask(u.operatorRequest()); res.Status != gateway.StatusPublishFailed || res.Reason != reasonSourceDown {
		t.Fatalf("not connected %+v", res)
	}
	u.pub.down = false
	if res := u.ask(u.operatorRequest()); res.Status != gateway.StatusPublished {
		t.Fatalf("after no connection: %+v", res)
	}
}

// Update rows count against none of the packet limits: not the account's,
// not the instance's, not telemetry's budget.
func TestUpdateRowsCountAgainstNoPacketLimit(t *testing.T) {
	u := newUpdateRig(t)
	u.runner.cfg.SiteAdminAccounts = []string{gwAccount}
	if res := u.ask(u.siteAdminRequest(gwAccount)); res.Status != gateway.StatusPublished {
		t.Fatalf("%+v", res)
	}
	ctx := context.Background()
	since := u.clock.Add(-time.Hour).Unix()
	for name, f := range map[string]func() (int, error){
		"account":   func() (int, error) { return u.store.CountGatewaySent(ctx, "account_id", gwAccount, since) },
		"instance":  func() (int, error) { return u.store.CountGatewaySent(ctx, "", "", since) },
		"cli":       func() (int, error) { return u.store.CountGatewayCli(ctx, gwAccount, since) },
		"floods":    func() (int, error) { return u.store.CountGatewayFloods(ctx, gwAccount, "", since) },
		"telemetry": func() (int, error) { return u.store.CountTelemetrySpend(ctx, gwObserver, since) },
	} {
		if n, err := f(); err != nil || n != 0 {
			t.Errorf("%s count %d (%v)", name, n, err)
		}
	}
}

// Both of the runner's reads of a Scout's update rows use the partial index
// over those rows, not a walk of the Scout's whole log.
func TestUpdateQueriesUseTheUpdateIndex(t *testing.T) {
	u := newUpdateRig(t)
	for name, c := range map[string]struct {
		q    string
		args []interface{}
	}{
		"in progress": {gateway.SQLUpdateInProgress, []interface{}{gwObserver, 1, 1, 1}},
		"started":     {gateway.SQLUpdatesStarted, []interface{}{gwObserver, 1}},
	} {
		rows, err := u.store.db.Query(`EXPLAIN QUERY PLAN `+c.q, c.args...)
		if err != nil {
			t.Fatal(err)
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
		if p := strings.Join(plan, "; "); !strings.Contains(p, "idx_gateway_log_update") {
			t.Errorf("%s: plan %q", name, p)
		}
	}
}

// The runner prunes its own queue's result files, as the packet runner
// prunes its own.
func TestUpdatePrunesItsQueue(t *testing.T) {
	u := newUpdateRig(t)
	req := u.operatorRequest()
	u.ask(req)
	u.clock = u.clock.Add(11 * time.Minute)
	u.upd.Prune(context.Background())
	var res gateway.QueueResult
	if _, err := u.uq.LookupValue(req.RequestID, &res); err != channelregistry.ErrUnknownRequest {
		t.Fatalf("result kept after 11 minutes (%v)", err)
	}
}

// startGatewayOrRetention starts the update runner with the gateway, and
// stops it.
func TestStartGatewayStartsTheUpdateRunner(t *testing.T) {
	store := newTestStore(t)
	cfg := gatewayTestConfig()
	cfg.Gateway.Updates = &gateway.UpdatesConfig{}
	stop := startGatewayOrRetention(cfg, store, nil)
	req := gateway.UpdateRequest{RequestID: strings.Repeat("ab", 16), CreatedAt: time.Now().UnixMilli(), Operator: true,
		Observer: gwObserver, Source: gwSource}
	q := channelregistry.NewQueue(gateway.UpdateQueueDir(store.path))
	if err := gateway.EnqueueUpdate(q, req); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	var res gateway.QueueResult
	for {
		queued, err := q.LookupValue(req.RequestID, &res)
		if err == nil && !queued {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("not answered (queued %v, %v)", queued, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	done := make(chan struct{})
	go func() { stop(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("stop did not return")
	}
	if res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonUpdatesDisabled {
		t.Fatalf("%+v", res)
	}
}

// The limit counts started rows up to gateway.updates.perScoutHours back,
// at most 168 hours, and gateway.logDays may be as short as one day: the
// prune keeps an update the Scout answered started for 168 hours whatever
// the log's retention, so a short log does not shorten the limit. Every
// other row goes with the retention.
func TestPruneKeepsAStartedUpdateForTheLimit(t *testing.T) {
	u := newUpdateRig(t)
	u.runner.cfg.Updates.PerScoutHours = gateway.MaxUpdatePerScoutHours
	day := 24 * time.Hour
	add := func(id string, age time.Duration, kind interface{}, status string, started bool) {
		t.Helper()
		at := u.clock.Add(-age).Unix()
		var s interface{}
		if started {
			s = at
		}
		u.exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route, payload_type, len,
			packet_hash, status, kind, published_at, started_at) VALUES (?, `+nextSeq+`, ?, '', ?, '', ?, -1, -1, 0, '', ?, ?, ?, ?)`,
			id, at, gwObserver, gwSource, status, kind, at, s)
	}
	keep := strings.Repeat("1", 32)
	add(keep, 2*day, gateway.LogKindUpdate, gateway.StatusStarted, true)
	add(strings.Repeat("2", 32), 2*day, gateway.LogKindUpdate, gateway.StatusRefused, false)
	add(strings.Repeat("3", 32), 2*day, gateway.LogKindUpdate, gateway.StatusDropped, false)
	add(strings.Repeat("4", 32), 2*day, nil, gateway.StatusSent, false)
	add(strings.Repeat("5", 32), 7*day+time.Minute, gateway.LogKindUpdate, gateway.StatusStarted, true)
	add(strings.Repeat("6", 32), 0, nil, gateway.StatusSent, false) // the newest row, always kept
	pruneGatewayLog(context.Background(), u.store, u.clock, day)
	var ids []string
	rows, err := u.store.db.Query(`SELECT id FROM gateway_log ORDER BY seq`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	rows.Close()
	if got, want := strings.Join(ids, ","), keep+","+strings.Repeat("6", 32); got != want {
		t.Fatalf("kept %s, want %s", got, want)
	}
	// The kept row still holds the Scout back.
	if res := u.ask(u.operatorRequest()); res.Reason != gateway.ReasonUpdateLimit {
		t.Fatalf("after the prune: %+v", res)
	}
}
