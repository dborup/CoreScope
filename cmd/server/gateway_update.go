package main

// Updates through MeshView (Scout) (docs/specs/gateway-downlink.md §9): the
// operator's door and list, and a site admin's door and read.
//
// POST /api/admin/gateway/update/{observer}, with the instance's API key,
// asks one Scout to update itself. POST /api/gateway/update/{observer} does
// the same for an account gateway.siteAdminAccounts names, for any Scout, on
// the main listener only, with its session and the write check of POST
// /api/gateway/tx (gatewayUpdateSiteAdmin). Past its gate each door checks
// what the server can read, in one order and with the ingestor's reasons
// (gatewayUpdateAsk), and writes a gateway.UpdateRequest (Operator, or
// AccountID marked SiteAdmin) to the update queue (gateway.UpdateQueueDir),
// through the source the Scout's live status came through; the ingestor
// checks it all again, logs it and publishes it
// (cmd/ingestor/gateway_update.go).
//
// GET /api/admin/gateway/update lists the Scouts with a fresh downlink
// status and whether each can be asked now, the newest rows of the update
// log (the operator's alone, §9) and a queued request's result
// (?request=). GET /api/gateway/update/{observer} answers a site admin the
// same of one Scout, without its source, and what came of its own requests
// only. The server stays read-only: its one output is the queue file.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

const (
	// gwReasonNotReady: the database lacks the update migration
	// (hasGatewayUpdate), so the door queues nothing.
	gwReasonNotReady = "not_ready"
	// gwUpdateLogMax bounds the log the list returns: the newest rows.
	gwUpdateLogMax = 200
	// gwUpdateScoutsMax bounds the Scouts, as GatewayObservers does.
	gwUpdateScoutsMax = 500
)

// Who asked for an update, as the log shows it: the operator (the API key),
// a site admin's account, another account, or nobody (a started that no
// request of CoreScope's was waiting on).
const (
	gwAskedByOperator  = "operator"
	gwAskedBySiteAdmin = "site_admin"
	gwAskedByAccount   = "account"
	gwAskedByNobody    = "nobody"
)

type gatewayUpdateService struct {
	gw    *gatewayService // the gate, the clock, the config and the observer rules
	queue *channelregistry.Queue
}

// gatewayUpdateSvc returns the service, building it on first use.
func (s *Server) gatewayUpdateSvc() *gatewayUpdateService {
	s.gatewayUpdateOnce.Do(func() {
		if s.gatewayUpdate != nil {
			return
		}
		var q *channelregistry.Queue
		if s.db != nil && s.db.path != "" {
			q = channelregistry.NewQueue(gateway.UpdateQueueDir(s.db.path))
		}
		s.gatewayUpdate = newGatewayUpdateService(s.gatewaySvc(), q)
	})
	return s.gatewayUpdate
}

func newGatewayUpdateService(g *gatewayService, q *channelregistry.Queue) *gatewayUpdateService {
	return &gatewayUpdateService{gw: g, queue: q}
}

// off is why the door is shut, "" when it is open: the gateway off
// (gateway.enabled, accounts or a database missing), gateway.updates.enabled
// off, or, with ready false, a database without the update migration.
func (u *gatewayUpdateService) off(ready bool) string {
	switch {
	case !u.gw.enabled || u.queue == nil:
		return gateway.ReasonGatewayDisabled
	case !u.gw.cfg.UpdatesRequested():
		return gateway.ReasonUpdatesDisabled
	case !ready:
		return gwReasonNotReady
	}
	return ""
}

// on reports whether the config opens the doors: the gateway and
// gateway.updates.enabled on. The client config carries it, so a node page
// reads a Scout's update state only then.
func (u *gatewayUpdateService) on() bool { return u.off(true) == "" }

// gwUpdateHold is what the update log says of one Scout now
// (gateway.SQLUpdateHolds).
type gwUpdateHold struct {
	held        bool  // an update holds it
	lastStarted int64 // its newest started_at, Unix s; 0 for none
}

// holds reads every Scout's gwUpdateHold at now, with the operator's
// windows, keyed by the Scout as the log stores it (64 upper-case hex).
func (u *gatewayUpdateService) holds(ctx context.Context, db *DB, now time.Time) (map[string]gwUpdateHold, error) {
	c := u.gw.cfg
	return db.GatewayUpdateHolds(ctx, now.Add(-gateway.UpdateAnswerWindow).Unix(), now.Add(-c.UpdateNoNewVersion()).Unix(),
		now.Add(-c.UpdateConfirm()).Unix())
}

// block is why Scout o cannot be asked now, as the ingestor's checkScout
// would refuse it, in its order; "" when it can. With update_limit it also
// says when the Scout may be asked again (Unix s).
func (u *gatewayUpdateService) block(o GatewayObserver, h gwUpdateHold, now time.Time) (string, int64) {
	g := u.gw
	switch {
	// A fresh live status through a configured source, at the contract's
	// version, of an observer not blacklisted; its state need not be on.
	case o.State == "" || o.V != gateway.ContractVersion || !g.cfg.HasSource(o.Source) ||
		now.Sub(time.Unix(o.At, 0)) > g.limits.ObserverFresh || g.isBlacklisted(o.ID):
		return gwReasonObserver, 0
	case !o.Update:
		return gateway.ReasonObserverNoUpdate, 0
	case h.held:
		return gateway.ReasonUpdateInProgress, 0
	}
	if next := h.lastStarted + int64(g.cfg.UpdatePerScout()/time.Second); h.lastStarted > 0 && next > now.Unix() {
		return gateway.ReasonUpdateLimit, next
	}
	return "", 0
}

// GatewayUpdateAccepted answers a queued request with its id, the update
// message's and its log row's: GET /api/admin/gateway/update?request=<id>
// for the operator, GET /api/gateway/update/{observer}?request=<id> for a
// site admin.
type GatewayUpdateAccepted struct {
	ID string `json:"id"`
}

// gatewayUpdateFail answers 500 with what failed, marked queued: false.
func gatewayUpdateFail(w http.ResponseWriter, what string, err error) {
	log.Printf("[gateway] update: %s: %v", what, err)
	writeNotQueued(w, http.StatusInternalServerError, what)
}

// handleAdminGatewayUpdate serves POST /api/admin/gateway/update/{observer}
// (requireAPIKey): the operator asks one Scout to update itself. No body.
func (s *Server) handleAdminGatewayUpdate(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	s.gatewayUpdateAsk(w, r, gateway.UpdateRequest{Operator: true})
}

// handleGatewayUpdate serves POST /api/gateway/update/{observer} on the main
// listener: a site admin asks one Scout, any Scout, to update itself. No
// body is read; the write check wants a JSON one, as for every account
// write.
func (s *Server) handleGatewayUpdate(w http.ResponseWriter, r *http.Request) {
	aid, ok := s.gatewayUpdateSiteAdmin(w, r, true)
	if !ok {
		return
	}
	s.gatewayUpdateAsk(w, r, gateway.UpdateRequest{AccountID: aid, SiteAdmin: true})
}

// gatewayUpdateSiteAdmin is a site admin's gate on the main listener, in
// POST /api/gateway/tx's order: 404 while the gateway is off; for a write,
// 403 unless it is same-origin JSON (sameOriginWrite); 401 without the main
// session; 404 while gateway.allowCompanions closes the gateway to the
// account (gatewayClosedFor); 403 not_site_admin unless
// gateway.siteAdminAccounts names it. The admin console's listener has no
// such route (consoleDataDenied): there a site admin is an account like any
// other. It returns the account, and false when it answered.
func (s *Server) gatewayUpdateSiteAdmin(w http.ResponseWriter, r *http.Request, write bool) (string, bool) {
	g := s.gatewaySvc()
	if !g.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return "", false
	}
	noStore(w)
	if write && !sameOriginWrite(r, true, s.accountsSvc().trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return "", false
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return "", false
	}
	aid := sess.claims.AccountID
	if s.gatewayClosedFor(w, r, g, aid, write) {
		return "", false
	}
	if !g.siteAdmin(aid, "") {
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonNotSiteAdmin, "only a site admin may ask a Scout to update")
		return "", false
	}
	return aid, true
}

// gatewayUpdateAsk is either door past its gate: the checks the server can
// read, in the ingestor's order and with its reasons, then who's request
// for the Scout queued. who carries the asker: Operator, or AccountID with
// SiteAdmin; the rest is filled in here. It answers 202 {id}.
func (s *Server) gatewayUpdateAsk(w http.ResponseWriter, r *http.Request, who gateway.UpdateRequest) {
	u := s.gatewayUpdateSvc()
	switch u.off(s.db.hasGatewayUpdate()) {
	case gateway.ReasonGatewayDisabled:
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonGatewayDisabled, "the gateway is off on this server")
		return
	case gateway.ReasonUpdatesDisabled:
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonUpdatesDisabled, "updates through MeshView are off on this server (gateway.updates.enabled)")
		return
	case gwReasonNotReady:
		// Before anything is queued: queued false, so a page tells it from
		// a proxy's 503.
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(GatewayRefusalNotQueued{Error: "the database does not have the update migration yet; restart the ingestor", Reason: gwReasonNotReady})
		return
	}
	observer := gateway.NormalizeKey(mux.Vars(r)["observer"])
	if observer == "" {
		writeError(w, http.StatusBadRequest, "observer must be a 64-character public key")
		return
	}
	ctx := r.Context()
	g := u.gw
	now := g.now()
	o, found, err := s.db.GatewayObserver(ctx, observer)
	if err != nil {
		gatewayUpdateFail(w, "could not read the Scout", err)
		return
	}
	if !found {
		writeGatewayRefusal(w, http.StatusConflict, gwReasonObserver, "the Scout has no downlink status")
		return
	}
	holds, err := u.holds(ctx, s.db, now)
	if err != nil {
		gatewayUpdateFail(w, "could not read the update log", err)
		return
	}
	// The log stores the Scout in upper case, as observer is.
	reason, next := u.block(o, holds[observer], now)
	switch reason {
	case "":
	case gateway.ReasonUpdateLimit:
		setRetryAfter(w, time.Duration(next-now.Unix())*time.Second)
		writeGatewayRefusal(w, http.StatusTooManyRequests, reason, "the Scout already started an update within gateway.updates.perScoutHours")
		return
	case gateway.ReasonUpdateInProgress:
		writeGatewayRefusal(w, http.StatusConflict, reason, "an update of this Scout is under way")
		return
	case gateway.ReasonObserverNoUpdate:
		writeGatewayRefusal(w, http.StatusConflict, reason, "the Scout's last status does not offer updates")
		return
	default:
		writeGatewayRefusal(w, http.StatusConflict, reason, "the Scout has no fresh status through a gateway source")
		return
	}
	id, err := gateway.NewCommandID()
	if err != nil {
		gatewayUpdateFail(w, "could not make an id", err)
		return
	}
	req := who
	req.RequestID, req.CreatedAt, req.Observer, req.Source = id, now.UnixMilli(), observer, o.Source
	if err := gateway.EnqueueUpdate(u.queue, req); err != nil {
		if errors.Is(err, channelregistry.ErrQueueFull) {
			setRetryAfter(w, 5*time.Second)
			writeNotQueued(w, http.StatusServiceUnavailable, "the gateway is busy, please try again")
			return
		}
		gatewayUpdateFail(w, "could not queue the update", err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(GatewayUpdateAccepted{ID: id})
}

// GatewayUpdateScoutView is one Scout as a site admin's node page reads it:
// an observer with a fresh downlink status, state "off" included, and
// whether the door would take it now.
type GatewayUpdateScoutView struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	IATA   string `json:"iata,omitempty"`
	State  string `json:"state"`
	Update bool   `json:"update"` // its status says update: true
	// Model and FirmwareVersion are what the observer row stores from its
	// status (model, firmware_version); "" for none.
	Model           string `json:"model"`
	FirmwareVersion string `json:"firmwareVersion"`
	At              int64  `json:"at"`      // its last live status with a downlink state, Unix s
	HeardAt         *int64 `json:"heardAt"` // when it was last heard (observers.last_seen), Unix s
	// Askable: the door would queue a request now. Otherwise Blocked is the
	// door's reason, and NextAt, with update_limit, when it may go again.
	Askable bool   `json:"askable"`
	Blocked string `json:"blocked,omitempty"`
	NextAt  *int64 `json:"nextAt,omitempty"`
}

// GatewayUpdateScout is one Scout on the operator's list: the view, and the
// gateway source its status came through, which no other page shows (the
// observer list leaves it out too).
type GatewayUpdateScout struct {
	GatewayUpdateScoutView
	Source string `json:"source"`
}

// GatewayUpdateResult is what came of one update request, from its row of
// the audit log (kind update): the operator's log has it for every row, a
// site admin's read for its own newest one.
type GatewayUpdateResult struct {
	ID        string `json:"id"`
	CreatedAt int64  `json:"createdAt"`
	// Status and Reason are the row's: published, publish_failed, refused,
	// started, dropped, failed (§6).
	Status      string `json:"status"`
	Reason      string `json:"reason,omitempty"`
	PublishedAt *int64 `json:"publishedAt"`
	ResultAt    *int64 `json:"resultAt"`
	StartedAt   *int64 `json:"startedAt"`
	// Outcome is gateway.Outcome*, "" while there is none; OutcomeAt when it
	// was decided (Unix s, the ingestor's clock).
	Outcome        string `json:"outcome,omitempty"`
	OutcomeAt      *int64 `json:"outcomeAt"`
	FirmwareBefore string `json:"firmwareBefore,omitempty"`
	FirmwareAfter  string `json:"firmwareAfter,omitempty"`
	// HeardAt is when the Scout was last heard (observers.last_seen, the
	// ingestor's clock, as started_at): before StartedAt, it was not heard
	// since the update.
	HeardAt *int64 `json:"heardAt"`
}

// GatewayUpdateLogRow is one row of the operator's update log: what came of
// the request, who asked, for which Scout and through which source.
type GatewayUpdateLogRow struct {
	GatewayUpdateResult
	AskedBy   string `json:"askedBy"` // gwAskedBy*
	AccountID string `json:"accountId,omitempty"`
	Observer  string `json:"observer"`
	Name      string `json:"name"` // the observer row's name, "" when it has none
	Source    string `json:"source"`
}

// GatewayUpdateRequestStatus is a queued request's state: pending, the
// ingestor's answer (published, publish_failed or refused, with a reason),
// or unknown.
type GatewayUpdateRequestStatus struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// GatewayUpdateHead opens both reads: whether the door is open, the
// server's clock and the operator's settings (gateway.updates).
type GatewayUpdateHead struct {
	// Ready: the database has the update migration; without it nothing of
	// the log or the Scouts is read.
	Ready bool `json:"ready"`
	// Enabled: the door is open. Reason says why not: gateway_disabled,
	// updates_disabled or not_ready.
	Enabled             bool   `json:"enabled"`
	Reason              string `json:"reason,omitempty"`
	Now                 int64  `json:"now"` // the server's clock, Unix s
	PerScoutHours       int    `json:"perScoutHours"`
	ConfirmMinutes      int    `json:"confirmMinutes"`
	NoNewVersionMinutes int    `json:"noNewVersionMinutes"`
}

// head is GatewayUpdateHead at now.
func (u *gatewayUpdateService) head(ready bool, now time.Time) GatewayUpdateHead {
	c := u.gw.cfg
	reason := u.off(ready)
	return GatewayUpdateHead{Ready: ready, Enabled: reason == "", Reason: reason, Now: now.Unix(),
		PerScoutHours:       int(c.UpdatePerScout() / time.Hour),
		ConfirmMinutes:      int(c.UpdateConfirm() / time.Minute),
		NoNewVersionMinutes: int(c.UpdateNoNewVersion() / time.Minute)}
}

// GatewayUpdateAdminResponse is GET /api/admin/gateway/update. Without the
// update migration both lists are empty.
type GatewayUpdateAdminResponse struct {
	GatewayUpdateHead
	Scouts  []GatewayUpdateScout        `json:"scouts"`
	Log     []GatewayUpdateLogRow       `json:"log"`
	Request *GatewayUpdateRequestStatus `json:"request,omitempty"`
}

// handleAdminGatewayUpdates serves GET /api/admin/gateway/update
// (requireAPIKey), with ?request=<id> for a queued request's result. It
// answers whether the gateway and updates are on or not, so the log can
// be read with them off.
func (s *Server) handleAdminGatewayUpdates(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	reqID := strings.ToLower(r.URL.Query().Get("request"))
	if reqID != "" && !gateway.ValidCommandID(reqID) {
		writeError(w, http.StatusBadRequest, "request must be a 32-character request id")
		return
	}
	u := s.gatewayUpdateSvc()
	now := u.gw.now()
	ready := s.db.hasGatewayUpdate()
	resp := GatewayUpdateAdminResponse{GatewayUpdateHead: u.head(ready, now), Scouts: []GatewayUpdateScout{}, Log: []GatewayUpdateLogRow{}}
	ctx := r.Context()
	if ready {
		var err error
		if resp.Scouts, err = u.scouts(ctx, s.db, now); err != nil {
			log.Printf("[gateway] reading the Scouts failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the Scouts")
			return
		}
		if resp.Log, err = s.db.GatewayUpdateLog(ctx, gwUpdateLogMax); err != nil {
			log.Printf("[gateway] reading the update log failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the update log")
			return
		}
	}
	if reqID != "" {
		status, why, err := gatewayQueueStatus(u.queue, reqID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not read the request")
			return
		}
		resp.Request = &GatewayUpdateRequestStatus{ID: reqID, Status: status, Reason: why}
	}
	writeJSON(w, resp)
}

// GatewayUpdateScoutResponse is GET /api/gateway/update/{observer}, a site
// admin's view of one Scout.
type GatewayUpdateScoutResponse struct {
	GatewayUpdateHead
	// Scout is null while the observer is no Scout on the operator's list:
	// no fresh downlink status, blacklisted, or the database not ready.
	Scout *GatewayUpdateScoutView `json:"scout"`
	// Mine is what came of the account's own newest request for this
	// Scout; null for none. No other row of the log is served.
	Mine *GatewayUpdateResult `json:"mine"`
	// Request is ?request=<id>'s state (ownRequest).
	Request *GatewayUpdateRequestStatus `json:"request,omitempty"`
}

// handleGatewayUpdateScout serves GET /api/gateway/update/{observer} to a
// site admin on the main listener (gatewayUpdateSiteAdmin), with
// ?request=<id> for one of its own requests. Like the operator's list it
// answers whether updates are on or not.
func (s *Server) handleGatewayUpdateScout(w http.ResponseWriter, r *http.Request) {
	aid, ok := s.gatewayUpdateSiteAdmin(w, r, false)
	if !ok {
		return
	}
	observer := gateway.NormalizeKey(mux.Vars(r)["observer"])
	if observer == "" {
		writeError(w, http.StatusBadRequest, "observer must be a 64-character public key")
		return
	}
	reqID := strings.ToLower(r.URL.Query().Get("request"))
	if reqID != "" && !gateway.ValidCommandID(reqID) {
		writeError(w, http.StatusBadRequest, "request must be a 32-character request id")
		return
	}
	u := s.gatewayUpdateSvc()
	now := u.gw.now()
	ready := s.db.hasGatewayUpdate()
	resp := GatewayUpdateScoutResponse{GatewayUpdateHead: u.head(ready, now)}
	ctx := r.Context()
	if ready {
		var err error
		if resp.Scout, err = u.scout(ctx, s.db, observer, now); err != nil {
			log.Printf("[gateway] reading a Scout failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the Scout")
			return
		}
		if resp.Mine, err = s.db.GatewayUpdateOwnRow(ctx, observer, aid, ""); err != nil {
			log.Printf("[gateway] reading a site admin's update row failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read your requests")
			return
		}
	}
	if reqID != "" {
		st, err := u.ownRequest(ctx, s.db, reqID, aid, observer)
		if err != nil {
			log.Printf("[gateway] reading a site admin's request failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the request")
			return
		}
		resp.Request = &st
	}
	writeJSON(w, resp)
}

// ownRequest is request id's state for account aid and Scout observer
// (upper case): pending while its queue file waits, then the ingestor's
// answer, or, once that is pruned, its log row's (refused or publish_failed
// with the reason; published for every later status, the Scout's answer
// being the row's). An id that is not the account's own request for this
// Scout, by its waiting file or its row, is unknown whatever the queue
// holds: a site admin is shown its own requests only (§9).
func (u *gatewayUpdateService) ownRequest(ctx context.Context, db *DB, id, aid, observer string) (GatewayUpdateRequestStatus, error) {
	out := GatewayUpdateRequestStatus{ID: id, Status: gwRequestUnknown}
	status, why, err := gatewayQueueStatus(u.queue, id)
	if err != nil {
		return out, err
	}
	if status == gwRequestPending {
		own, err := u.ownPending(id, aid, observer)
		if err != nil || own {
			if own {
				out.Status = gwRequestPending
			}
			return out, err
		}
		// Not its own, or the ingestor took the file meanwhile: the row says.
	}
	row, err := db.GatewayUpdateOwnRow(ctx, observer, aid, id)
	if err != nil || row == nil {
		return out, err
	}
	switch {
	case status != gwRequestUnknown && status != gwRequestPending:
		out.Status, out.Reason = status, why
	case row.Status == gateway.StatusRefused || row.Status == gateway.StatusPublishFailed:
		out.Status, out.Reason = row.Status, row.Reason
	default:
		out.Status = gateway.StatusPublished
	}
	return out, nil
}

// ownPending reports whether request id waits in the queue as account aid's
// for Scout observer. It reads the waiting files, at most gateway.MaxQueued
// small ones, and only for an id the queue holds as waiting.
func (u *gatewayUpdateService) ownPending(id, aid, observer string) (bool, error) {
	raw, err := u.queue.PendingValues()
	if err != nil {
		return false, err
	}
	for _, rc := range raw {
		if rc.RequestID != id || rc.Err != nil {
			continue
		}
		var req gateway.UpdateRequest
		if json.Unmarshal(rc.Data, &req) != nil {
			return false, nil
		}
		return !req.Operator && req.SiteAdmin && req.AccountID == aid && req.Observer == observer, nil
	}
	return false, nil
}

// scouts is the operator's list: every observer with a fresh downlink
// status, blacklisted ones left out, and whether the door would take each
// now. Two reads, whatever the number of Scouts.
func (u *gatewayUpdateService) scouts(ctx context.Context, db *DB, now time.Time) ([]GatewayUpdateScout, error) {
	g := u.gw
	rows, err := db.GatewayUpdateScouts(ctx, now.Add(-g.limits.ObserverFresh).Unix())
	if err != nil {
		return nil, err
	}
	holds, err := u.holds(ctx, db, now)
	if err != nil {
		return nil, err
	}
	out := make([]GatewayUpdateScout, 0, len(rows))
	for _, r := range rows {
		if g.isBlacklisted(r.ID) {
			continue
		}
		out = append(out, u.scoutOf(r, holds, now))
	}
	return out, nil
}

// scout is Scout key as the operator's list has it, without its source;
// nil when the list leaves it out: no fresh downlink status, or
// blacklisted. Two reads.
func (u *gatewayUpdateService) scout(ctx context.Context, db *DB, key string, now time.Time) (*GatewayUpdateScoutView, error) {
	g := u.gw
	r, err := db.GatewayUpdateScout(ctx, key, now.Add(-g.limits.ObserverFresh).Unix())
	if err != nil || r == nil || g.isBlacklisted(r.ID) {
		return nil, err
	}
	holds, err := u.holds(ctx, db, now)
	if err != nil {
		return nil, err
	}
	sc := u.scoutOf(*r, holds, now)
	return &sc.GatewayUpdateScoutView, nil
}

// scoutOf is r as the operator's list shows it, with whether the door would
// take it now (block).
func (u *gatewayUpdateService) scoutOf(r gatewayUpdateScoutRow, holds map[string]gwUpdateHold, now time.Time) GatewayUpdateScout {
	sc := GatewayUpdateScout{GatewayUpdateScoutView: GatewayUpdateScoutView{ID: r.ID, Name: r.Name, IATA: r.IATA, State: r.State,
		Update: r.Update, Model: r.model, FirmwareVersion: r.firmware, At: r.At, HeardAt: nullInt64Ptr(r.heardAt)}, Source: r.Source}
	blocked, next := u.block(r.GatewayObserver, holds[strings.ToUpper(r.ID)], now)
	sc.Askable, sc.Blocked = blocked == "", blocked
	if next > 0 {
		sc.NextAt = &next
	}
	return sc
}

// --- database reads ---------------------------------------------------------

// GatewayUpdateHolds reads gateway.SQLUpdateHolds with its three times
// (Unix s), keyed by the Scout as the log stores it. Empty without the
// update migration.
func (db *DB) GatewayUpdateHolds(ctx context.Context, answerSince, deadlineSince, confirmSince int64) (map[string]gwUpdateHold, error) {
	out := map[string]gwUpdateHold{}
	if !db.hasGatewayUpdate() {
		return out, nil
	}
	rows, err := db.conn.QueryContext(ctx, gateway.SQLUpdateHolds, answerSince, deadlineSince, confirmSince)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var h gwUpdateHold
		if err := rows.Scan(&id, &h.held, &h.lastStarted); err != nil {
			return nil, err
		}
		out[id] = h
	}
	return out, rows.Err()
}

// gatewayUpdateScoutRow is a Scout as GatewayUpdateScouts reads it.
type gatewayUpdateScoutRow struct {
	GatewayObserver
	model, firmware string
	heardAt         sql.NullInt64
}

// GatewayUpdateScouts lists the observers whose downlink state is newer
// than since (Unix s), newest first, with their update flag, model, build
// and the time they were last heard. Empty without the update migration.
func (db *DB) GatewayUpdateScouts(ctx context.Context, since int64) ([]gatewayUpdateScoutRow, error) {
	return db.gatewayUpdateScoutRows(ctx, `downlink_at >= ? ORDER BY downlink_at DESC LIMIT ?`, since, gwUpdateScoutsMax)
}

// GatewayUpdateScout reads Scout key (any case) as GatewayUpdateScouts
// would list it; nil when its downlink state is not newer than since, and
// without the update migration.
func (db *DB) GatewayUpdateScout(ctx context.Context, key string, since int64) (*gatewayUpdateScoutRow, error) {
	// Ids are stored as their topics spell them; IN keeps the primary key.
	rows, err := db.gatewayUpdateScoutRows(ctx, `id IN (?, ?) AND downlink_at >= ? ORDER BY downlink_at DESC LIMIT 1`,
		strings.ToUpper(key), strings.ToLower(key), since)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &rows[0], nil
}

// gatewayUpdateScoutRows reads the observers with a downlink state that
// also match where (with its ORDER BY and LIMIT) and args.
func (db *DB) gatewayUpdateScoutRows(ctx context.Context, where string, args ...interface{}) ([]gatewayUpdateScoutRow, error) {
	out := []gatewayUpdateScoutRow{}
	cols := db.gatewayObserverCols()
	if !db.hasGatewayUpdate() || !cols.update {
		return out, nil
	}
	rows, err := db.conn.QueryContext(ctx, `SELECT `+gatewayObserverSelect(cols)+`, COALESCE(model, ''), COALESCE(firmware, ''),
		CAST(strftime('%s', last_seen) AS INTEGER)
		FROM observers WHERE downlink_state IS NOT NULL AND `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var r gatewayUpdateScoutRow
		o, err := scanGatewayObserver(rows, cols, &r.model, &r.firmware, &r.heardAt)
		if err != nil {
			return nil, err
		}
		r.GatewayObserver = o
		out = append(out, r)
	}
	return out, rows.Err()
}

// sqlGatewayUpdateRows is the update rows, with their Scout's name and the
// time it was last heard (either spelling of its id, as observers stores
// it). The partial index over the update rows is pinned.
const sqlGatewayUpdateRows = `SELECT l.id, l.created_at, l.account_id, COALESCE(l.site_admin, 0) = 1, l.exp IS NOT NULL,
	l.observer, l.source, l.status, COALESCE(l.reason, ''), l.published_at, l.result_at, l.started_at, COALESCE(l.outcome, ''),
	l.outcome_at, COALESCE(l.firmware_before, ''), COALESCE(l.firmware_after, ''),
	(SELECT COALESCE(name, '') FROM observers WHERE id IN (l.observer, lower(l.observer)) ORDER BY last_seen DESC LIMIT 1),
	(SELECT MAX(CAST(strftime('%s', last_seen) AS INTEGER)) FROM observers WHERE id IN (l.observer, lower(l.observer)))
	FROM gateway_log l INDEXED BY idx_gateway_log_update
	WHERE l.kind = '` + gateway.LogKindUpdate + `'`

// sqlGatewayUpdateLog is the newest update rows, newest first. Its
// argument: the most rows.
const sqlGatewayUpdateLog = sqlGatewayUpdateRows + ` ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`

// sqlGatewayUpdateOwn is an account's newest update row for one Scout, or,
// with an id, that row if it is one of them. Its arguments: the Scout (64
// upper-case hex, as the log stores it), the account, and the id twice (""
// for the newest).
const sqlGatewayUpdateOwn = sqlGatewayUpdateRows + ` AND l.observer = ? AND l.account_id = ? AND (? = '' OR l.id = ?)
	ORDER BY l.created_at DESC, l.rowid DESC LIMIT 1`

// GatewayUpdateLog reads the newest limit update rows. Empty without the
// update migration.
func (db *DB) GatewayUpdateLog(ctx context.Context, limit int) ([]GatewayUpdateLogRow, error) {
	out := []GatewayUpdateLogRow{}
	if !db.hasGatewayUpdate() {
		return out, nil
	}
	rows, err := db.conn.QueryContext(ctx, sqlGatewayUpdateLog, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		r, err := scanGatewayUpdateRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// GatewayUpdateOwnRow reads account aid's newest update row for Scout
// observer (upper case), or, with id, that row if it is one of them: what
// came of it, nil for none, and without the update migration.
func (db *DB) GatewayUpdateOwnRow(ctx context.Context, observer, aid, id string) (*GatewayUpdateResult, error) {
	if !db.hasGatewayUpdate() || aid == "" {
		return nil, nil
	}
	r, err := scanGatewayUpdateRow(db.conn.QueryRowContext(ctx, sqlGatewayUpdateOwn, observer, aid, id, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r.GatewayUpdateResult, nil
}

// scanGatewayUpdateRow scans one row of sqlGatewayUpdateRows.
func scanGatewayUpdateRow(sc interface{ Scan(...interface{}) error }) (GatewayUpdateLogRow, error) {
	var (
		r                                              GatewayUpdateLogRow
		siteAdmin, hasExp                              bool
		published, result, started, outcomeAt, heardAt sql.NullInt64
		name                                           sql.NullString
	)
	if err := sc.Scan(&r.ID, &r.CreatedAt, &r.AccountID, &siteAdmin, &hasExp, &r.Observer, &r.Source, &r.Status, &r.Reason,
		&published, &result, &started, &r.Outcome, &outcomeAt, &r.FirmwareBefore, &r.FirmwareAfter, &name, &heardAt); err != nil {
		return r, err
	}
	r.AskedBy = askedBy(r.AccountID, siteAdmin, hasExp, r.Status)
	r.PublishedAt, r.ResultAt, r.StartedAt = nullInt64Ptr(published), nullInt64Ptr(result), nullInt64Ptr(started)
	r.OutcomeAt, r.HeardAt, r.Name = nullInt64Ptr(outcomeAt), nullInt64Ptr(heardAt), name.String
	return r, nil
}

// askedBy is who asked for an update row: a row with an account is a site
// admin's (site_admin set) or another account's; one without is the
// operator's, unless it is a started with no exp, which no request of
// CoreScope's was waiting on (gateway.Outcome* says what such a row holds).
func askedBy(account string, siteAdmin, hasExp bool, status string) string {
	switch {
	case account != "" && siteAdmin:
		return gwAskedBySiteAdmin
	case account != "":
		return gwAskedByAccount
	case !hasExp && status == gateway.StatusStarted:
		return gwAskedByNobody
	}
	return gwAskedByOperator
}
