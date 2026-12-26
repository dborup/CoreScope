package main

// Updates through MeshView (Scout), ingestor side
// (docs/specs/gateway-downlink.md §3, §5, §9).
//
// The read-only server writes a gateway.UpdateRequest to its own queue
// (gateway.UpdateQueueDir). This runner never trusts it: it checks every
// rule again, logs the request in gateway_log as kind 'update' with who
// asked, and publishes the update message on the Scout's command topic,
// through the source its status came through, over the gateway's own
// publisher. The Scout answers started or dropped on .../txresult
// (handleTxResult); a started one counts against the per-Scout limit, and
// its outcome is read afterwards (gateway_update_outcome.go).

import (
	"context"
	"encoding/json"
	"log"
	"sync"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

type updateRunner struct {
	// gw is the gateway's runner: its store, config, publishers, clock,
	// observer blacklist and secrets, and its publish step (sendCommand).
	gw    *gatewayRunner
	queue *channelregistry.Queue
	// mu makes a request's checks and the insert of its log row one step
	// (reserve), so two requests for one Scout never both pass the check
	// for an update in progress. The publish runs outside it.
	mu sync.Mutex
	// settledAt is when the round last settled outcomes (settleDue).
	settledAt time.Time
}

func newUpdateRunner(gw *gatewayRunner) *updateRunner {
	return &updateRunner{gw: gw, queue: channelregistry.NewQueue(gateway.UpdateQueueDir(gw.store.path))}
}

// RunOnce settles the outcomes whose window or deadline passed, at most
// every updateSettleEvery, then handles every waiting request, one after
// the other: updates are rare, so one publish waiting for its broker may
// hold up the next.
func (u *updateRunner) RunOnce(ctx context.Context) {
	u.settleDue(ctx)
	pending, err := u.queue.PendingValues()
	if err != nil {
		log.Printf("[gateway] reading the update queue failed: %v", err)
		return
	}
	for _, rc := range pending {
		if ctx.Err() != nil {
			return
		}
		if rc.Err != nil {
			log.Printf("[gateway] discarding an unreadable update request: %v", rc.Err)
			_ = u.queue.Discard(rc.Path)
			continue
		}
		res := u.handle(ctx, rc.Data)
		res.RequestID = rc.RequestID
		if err := u.queue.CompleteValue(rc.RequestID, res); err != nil {
			log.Printf("[gateway] completing update request %s failed: %v", rc.RequestID, err)
		}
	}
}

// handle checks one request, logs it and publishes it.
func (u *updateRunner) handle(ctx context.Context, data []byte) gateway.QueueResult {
	s, res, ok := u.reserve(ctx, data)
	if !ok {
		return res
	}
	res = u.gw.sendCommand(ctx, s.pub, s.req.RequestID, s.req.Observer, s.req.Source, s.payload)
	if res.Status == gateway.StatusPublished {
		log.Printf("[gateway] published update %s to Scout %.8s via %s", s.req.RequestID, s.req.Observer, s.req.Source)
	}
	return res
}

// updateSend is an update that passed the checks: its log row is in, as
// published, and holds the Scout.
type updateSend struct {
	req     gateway.UpdateRequest
	pub     gatewayPublisher
	payload []byte
}

// reserve checks one request and, when it passes, writes its log row as
// published, under mu. ok is false when it was refused; res is then the
// answer, and the refusal is logged with its reason.
func (u *updateRunner) reserve(ctx context.Context, data []byte) (s updateSend, res gateway.QueueResult, ok bool) {
	u.mu.Lock()
	defer u.mu.Unlock()
	var req gateway.UpdateRequest
	if err := json.Unmarshal(data, &req); err != nil {
		// A file that does not parse has nothing to log.
		return s, gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonBadRequest}, false
	}
	g := u.gw
	now := g.now()
	// No packet: no target, no packet fields (gateway.LogKindUpdate).
	entry := gatewayLogEntry{
		ID: req.RequestID, CreatedAt: now.Unix(), AccountID: req.AccountID, Observer: req.Observer,
		Source: req.Source, Route: -1, PayloadType: -1, Kind: gateway.LogKindUpdate, SiteAdmin: req.SiteAdmin,
	}
	refuse := func(reason string) (updateSend, gateway.QueueResult, bool) {
		log.Printf("[gateway] update %s for Scout %.8s refused: %s", req.RequestID, req.Observer, reason)
		entry.Status, entry.Reason = gateway.StatusRefused, reason
		if err := g.store.InsertGatewayLog(ctx, entry); err != nil {
			log.Printf("[gateway] logging refused update %s failed: %v", req.RequestID, err)
		}
		return s, gateway.QueueResult{Status: gateway.StatusRefused, Reason: reason}, false
	}
	if req.Validate() != nil {
		// Logged, with the fields it has, only when its id can be the row's.
		if !gateway.ValidCommandID(req.RequestID) {
			return s, gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonBadRequest}, false
		}
		return refuse(reasonBadRequest)
	}
	if age := now.Sub(time.UnixMilli(req.CreatedAt)); age > gateway.RequestTTL || age < -gateway.RequestTTL {
		return refuse(reasonExpired)
	}
	// The runner runs only while the gateway is on (with accounts); the
	// switches are read again all the same.
	if !g.cfg.Requested() {
		return refuse(gateway.ReasonGatewayDisabled)
	}
	if !g.cfg.UpdatesRequested() {
		return refuse(gateway.ReasonUpdatesDisabled)
	}
	// Who asked: the operator has no account; a site admin's account must
	// still be open to the gateway and on this instance's own list.
	if !req.Operator {
		if g.accountClosed(ctx, req.AccountID) {
			return refuse(reasonGatewayClosed)
		}
		if !req.SiteAdmin || !g.cfg.SiteAdmin(req.AccountID) {
			return refuse(gateway.ReasonNotSiteAdmin)
		}
	}
	pub := g.publishers[req.Source]
	if pub == nil || !g.cfg.HasSource(req.Source) {
		return refuse(reasonNoSource)
	}
	st, reason := u.checkScout(ctx, req, now)
	if reason != "" {
		return refuse(reason)
	}
	exp := now.Add(gateway.CommandTTL).Unix()
	payload, err := json.Marshal(gateway.NewUpdateCommand(req.RequestID, exp))
	if err != nil {
		return refuse(reasonBadRequest)
	}
	// The row goes in before the publish: from here it holds the Scout,
	// and a crash in between leaves a trace of a message that may have
	// gone out. It records the build the Scout reported last, for the
	// outcome.
	entry.Status, entry.Exp, entry.PublishedAt = gateway.StatusPublished, exp, now.Unix()
	entry.FirmwareBefore = st.Firmware
	if err := g.store.InsertGatewayLog(ctx, entry); err != nil {
		log.Printf("[gateway] logging update %s failed, not publishing: %v", req.RequestID, err)
		return s, gateway.QueueResult{Status: gateway.StatusRefused, Reason: "log_failed"}, false
	}
	return updateSend{req: req, pub: pub, payload: payload}, res, true
}

// checkScout applies the checks on the Scout itself: its last live status,
// as recent as a packet command needs, through the request's source, says
// update: true (its state need not be "on", §9); no other update holds it;
// and it answered no update started within the per-Scout limit. A read that
// fails refuses. It returns the Scout's stored state and the refusal's
// reason, "" when it passes.
func (u *updateRunner) checkScout(ctx context.Context, req gateway.UpdateRequest, now time.Time) (observerDownlink, string) {
	g := u.gw
	if g.blacklisted != nil && g.blacklisted(req.Observer) {
		return observerDownlink{}, reasonObserver
	}
	st, err := g.store.ObserverDownlink(ctx, req.Observer)
	if err != nil || st.State == "" || st.V != gateway.ContractVersion || st.Source != req.Source ||
		now.Sub(time.Unix(st.At, 0)) > g.limits.ObserverFresh {
		return st, reasonObserver
	}
	if !st.Update {
		return st, gateway.ReasonObserverNoUpdate
	}
	var n int
	if err := g.store.db.QueryRowContext(ctx, gateway.SQLUpdateInProgress, req.Observer,
		now.Add(-gateway.UpdateAnswerWindow).Unix(), now.Add(-g.cfg.UpdateNoNewVersion()).Unix(),
		now.Add(-g.cfg.UpdateConfirm()).Unix()).Scan(&n); err != nil || n > 0 {
		return st, gateway.ReasonUpdateInProgress
	}
	if err := g.store.db.QueryRowContext(ctx, gateway.SQLUpdatesStarted, req.Observer,
		now.Add(-g.cfg.UpdatePerScout()).Unix()).Scan(&n); err != nil || n > 0 {
		return st, gateway.ReasonUpdateLimit
	}
	return st, ""
}

// Prune drops the queue's old result files, as the gateway's own Prune
// does for its queue. The log rows are pruned with the rest of the log.
func (u *updateRunner) Prune(context.Context) {
	if _, err := u.queue.Prune(u.gw.now(), 10*time.Minute, 1000); err != nil {
		log.Printf("[gateway] pruning the update queue failed: %v", err)
	}
}

// Start runs RunOnce every tick and Prune every pruneEvery until stopped.
func (u *updateRunner) Start(tick, pruneEvery time.Duration) (stop func()) {
	return startLoop(tick, pruneEvery, u.RunOnce, u.Prune)
}
