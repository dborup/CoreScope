package main

// Updates through MeshView (Scout), the operator's side
// (docs/specs/gateway-downlink.md §9).
//
// POST /api/admin/gateway/update/{observer}, with the instance's API key,
// asks one Scout to update itself. The server checks what it can read, with
// the ingestor's reasons, and writes a gateway.UpdateRequest (Operator) to
// the update queue (gateway.UpdateQueueDir), through the source the Scout's
// live status came through; the ingestor checks it all again, logs it and
// publishes it (cmd/ingestor/gateway_update.go). GET
// /api/admin/gateway/update lists the Scouts with a fresh downlink status
// and whether each can be asked now, the newest rows of the update log
// (the operator's alone, §9) and a queued request's result (?request=).
// The server stays read-only: its one output is the queue file.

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
// message's and its log row's: GET /api/admin/gateway/update?request=<id>.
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
	u := s.gatewayUpdateSvc()
	switch u.off(s.db.hasGatewayUpdate()) {
	case gateway.ReasonGatewayDisabled:
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonGatewayDisabled, "the gateway is off on this server")
		return
	case gateway.ReasonUpdatesDisabled:
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonUpdatesDisabled, "updates through MeshView are off on this server (gateway.updates.enabled)")
		return
	case gwReasonNotReady:
		writeGatewayRefusal(w, http.StatusServiceUnavailable, gwReasonNotReady, "the database does not have the update migration yet; restart the ingestor")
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
	req := gateway.UpdateRequest{RequestID: id, CreatedAt: now.UnixMilli(), Operator: true, Observer: observer, Source: o.Source}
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

// GatewayUpdateScout is one Scout on the operator's list: an observer with
// a fresh downlink status, state "off" included.
type GatewayUpdateScout struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	IATA   string `json:"iata,omitempty"`
	Source string `json:"source"` // the gateway source its status came through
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

// GatewayUpdateLogRow is one update row of the audit log (kind update).
type GatewayUpdateLogRow struct {
	ID        string `json:"id"`
	CreatedAt int64  `json:"createdAt"`
	AskedBy   string `json:"askedBy"` // gwAskedBy*
	AccountID string `json:"accountId,omitempty"`
	Observer  string `json:"observer"`
	Name      string `json:"name"` // the observer row's name, "" when it has none
	Source    string `json:"source"`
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

// GatewayUpdateRequestStatus is a queued request's state: pending, the
// ingestor's answer (published, publish_failed or refused, with a reason),
// or unknown.
type GatewayUpdateRequestStatus struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// GatewayUpdateAdminResponse is GET /api/admin/gateway/update.
type GatewayUpdateAdminResponse struct {
	// Ready: the database has the update migration; without it both lists
	// are empty.
	Ready bool `json:"ready"`
	// Enabled: the door is open. Reason says why not: gateway_disabled,
	// updates_disabled or not_ready.
	Enabled bool   `json:"enabled"`
	Reason  string `json:"reason,omitempty"`
	Now     int64  `json:"now"` // the server's clock, Unix s
	// The operator's settings (gateway.updates).
	PerScoutHours       int                         `json:"perScoutHours"`
	ConfirmMinutes      int                         `json:"confirmMinutes"`
	NoNewVersionMinutes int                         `json:"noNewVersionMinutes"`
	Scouts              []GatewayUpdateScout        `json:"scouts"`
	Log                 []GatewayUpdateLogRow       `json:"log"`
	Request             *GatewayUpdateRequestStatus `json:"request,omitempty"`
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
	g := u.gw
	now := g.now()
	ready := s.db.hasGatewayUpdate()
	reason := u.off(ready)
	resp := GatewayUpdateAdminResponse{Ready: ready, Enabled: reason == "", Reason: reason, Now: now.Unix(),
		PerScoutHours:       int(g.cfg.UpdatePerScout() / time.Hour),
		ConfirmMinutes:      int(g.cfg.UpdateConfirm() / time.Minute),
		NoNewVersionMinutes: int(g.cfg.UpdateNoNewVersion() / time.Minute),
		Scouts:              []GatewayUpdateScout{}, Log: []GatewayUpdateLogRow{}}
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
		sc := GatewayUpdateScout{ID: r.ID, Name: r.Name, IATA: r.IATA, Source: r.Source, State: r.State, Update: r.Update,
			Model: r.model, FirmwareVersion: r.firmware, At: r.At, HeardAt: nullInt64Ptr(r.heardAt)}
		blocked, next := u.block(r.GatewayObserver, holds[strings.ToUpper(r.ID)], now)
		sc.Askable, sc.Blocked = blocked == "", blocked
		if next > 0 {
			sc.NextAt = &next
		}
		out = append(out, sc)
	}
	return out, nil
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
	out := []gatewayUpdateScoutRow{}
	cols := db.gatewayObserverCols()
	if !db.hasGatewayUpdate() || !cols.update {
		return out, nil
	}
	rows, err := db.conn.QueryContext(ctx, `SELECT `+gatewayObserverSelect(cols)+`, COALESCE(model, ''), COALESCE(firmware, ''),
		CAST(strftime('%s', last_seen) AS INTEGER)
		FROM observers WHERE downlink_state IS NOT NULL AND downlink_at >= ? ORDER BY downlink_at DESC LIMIT ?`, since, gwUpdateScoutsMax)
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

// sqlGatewayUpdateLog is the newest update rows, newest first, with their
// Scout's name and the time it was last heard (either spelling of its id,
// as observers stores it). Its argument: the most rows. It names no Scout,
// so the partial index over the update rows is pinned.
const sqlGatewayUpdateLog = `SELECT l.id, l.created_at, l.account_id, COALESCE(l.site_admin, 0) = 1, l.exp IS NOT NULL,
	l.observer, l.source, l.status, COALESCE(l.reason, ''), l.published_at, l.result_at, l.started_at, COALESCE(l.outcome, ''),
	l.outcome_at, COALESCE(l.firmware_before, ''), COALESCE(l.firmware_after, ''),
	(SELECT COALESCE(name, '') FROM observers WHERE id IN (l.observer, lower(l.observer)) ORDER BY last_seen DESC LIMIT 1),
	(SELECT MAX(CAST(strftime('%s', last_seen) AS INTEGER)) FROM observers WHERE id IN (l.observer, lower(l.observer)))
	FROM gateway_log l INDEXED BY idx_gateway_log_update
	WHERE l.kind = '` + gateway.LogKindUpdate + `' ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`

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
		var (
			r                                              GatewayUpdateLogRow
			siteAdmin, hasExp                              bool
			published, result, started, outcomeAt, heardAt sql.NullInt64
			name                                           sql.NullString
		)
		if err := rows.Scan(&r.ID, &r.CreatedAt, &r.AccountID, &siteAdmin, &hasExp, &r.Observer, &r.Source, &r.Status, &r.Reason,
			&published, &result, &started, &r.Outcome, &outcomeAt, &r.FirmwareBefore, &r.FirmwareAfter, &name, &heardAt); err != nil {
			return nil, err
		}
		r.AskedBy = askedBy(r.AccountID, siteAdmin, hasExp, r.Status)
		r.PublishedAt, r.ResultAt, r.StartedAt = nullInt64Ptr(published), nullInt64Ptr(result), nullInt64Ptr(started)
		r.OutcomeAt, r.HeardAt, r.Name = nullInt64Ptr(outcomeAt), nullInt64Ptr(heardAt), name.String
		out = append(out, r)
	}
	return out, rows.Err()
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
