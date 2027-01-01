package main

// Telemetry through another owner's Scout, the server's side. A repeater's
// owner may ask for background telemetry through a Scout another account
// owns; the request waits in gateway_scout_grants until a verified owner of
// the Scout approves, declines or later stops it. The rule is
// gateway.ScoutAccess (internal/gateway/scout_grants.go); the ingestor
// writes every row.
//
//	GET  /api/gateway/scout-grants   the Scouts the account owns, with
//	                                 their grants ("given before" as yes or
//	                                 no), and ?request=<id>'s result
//	POST /api/gateway/scout-grants   {observer, target, action}: approve,
//	                                 decline or stop, checked, then queued
//
// The server checks the Scout's owner and the pair's state before it
// writes the queue file; the ingestor checks both again before it writes.
// Neither gateway.allowCompanions nor sharedScouts stops a Scout owner's
// decision: the rule reads both each time a row would be asked, and a Scout
// owner must always be able to stop. No account is ever named in an answer.
// Every read of gateway_scout_grants waits for hasGatewayGrants, so a
// database the ingestor has not migrated answers as one with no grants.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

const (
	// gwGrantPerHour and gwGrantBurst bound a Scout owner's decisions: one a
	// minute on average, twenty at once (a page of waiting requests).
	// Nothing goes on the air because of one; the bound is on queue files.
	gwGrantPerHour = 60
	gwGrantBurst   = 20
	// gwScoutGrantsMax bounds the list: the grants of every Scout the
	// account owns together. A constant, not a setting.
	gwScoutGrantsMax = 500
)

// GatewayScoutGrantRequest is the body of POST /api/gateway/scout-grants:
// a verified owner of the Scout observer decides on telemetry for the
// repeater target through it. action is approve, decline or stop.
type GatewayScoutGrantRequest struct {
	Observer string `json:"observer"`
	Target   string `json:"target"`
	Action   string `json:"action"`
}

// GatewayScoutGrantsResponse is GET /api/gateway/scout-grants: the Scouts
// the account owns (an active verified link to the node) that have grants,
// never null, and a queued decision's result (?request=<id>).
type GatewayScoutGrantsResponse struct {
	Scouts  []GatewayScoutGrants           `json:"scouts"`
	Request *GatewayTelemetryRequestStatus `json:"request,omitempty"`
}

// GatewayScoutGrants is one Scout: its key (64 hex, upper case), its name
// ("" without an observers row), how many of its approvals were given
// before (by no current owner), and its grants, never null: requests
// first, then approvals, then the rest, by the repeater's name.
type GatewayScoutGrants struct {
	Observer     string              `json:"observer"`
	Name         string              `json:"name"`
	GrantsBefore int                 `json:"grantsBefore"`
	Grants       []GatewayScoutGrant `json:"grants"`
}

// GatewayScoutGrant is one repeater's pair with the Scout: its key
// (lower-case hex) and name ("" when the node list has none), the state
// (requested, approved, declined or stopped), when it was last asked and
// last decided (Unix seconds; decidedAt null before the first decision),
// and, for an approval, whether it was given before: by an account that
// is no current verified owner of the Scout, or was deleted. Use is the
// repeater's use of the Scout over the last 24 h (GatewayScoutUse), null
// when it sent nothing through it then, or before the shared marks'
// migration.
type GatewayScoutGrant struct {
	Target      string           `json:"target"`
	Name        string           `json:"name"`
	State       string           `json:"state"`
	RequestedAt int64            `json:"requestedAt"`
	DecidedAt   *int64           `json:"decidedAt"`
	GivenBefore bool             `json:"givenBefore"`
	Use         *GatewayScoutUse `json:"use"`
}

// scoutGrantRow is a grant as read, with its Scout.
type scoutGrantRow struct {
	observer, observerName string
	GatewayScoutGrant
}

// handleGatewayScoutGrants serves GET /api/gateway/scout-grants.
func (s *Server) handleGatewayScoutGrants(w http.ResponseWriter, r *http.Request) {
	t := s.gatewayTelemetrySvc()
	if !t.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	noStore(w)
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	reqID := strings.ToLower(r.URL.Query().Get("request"))
	if reqID != "" && !gateway.ValidCommandID(reqID) {
		writeError(w, http.StatusBadRequest, "request must be a 32-character request id")
		return
	}
	ctx := r.Context()
	rows, err := s.db.GatewayScoutGrants(ctx, sess.claims.AccountID, gwScoutGrantsMax)
	if err != nil {
		log.Printf("[gateway] reading a Scout owner's grants failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the grants")
		return
	}
	resp := GatewayScoutGrantsResponse{}
	if resp.Scouts, err = s.scoutGrantsView(ctx, rows); err != nil {
		log.Printf("[gateway] reading a Scout owner's grants failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the grants")
		return
	}
	if len(resp.Scouts) > 0 {
		since := t.gw.now().Add(-gwScoutUseWindow).Unix()
		use, err := s.db.scoutUse(ctx, sess.claims.AccountID, since)
		if err != nil {
			log.Printf("[gateway] reading the use of a Scout owner's Scouts failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the grants")
			return
		}
		for i := range resp.Scouts {
			sc := &resp.Scouts[i]
			for j := range sc.Grants {
				sc.Grants[j].Use = use[strings.ToUpper(sc.Observer)][strings.ToLower(sc.Grants[j].Target)]
			}
		}
	}
	if reqID != "" {
		st, err := t.requestStatus(reqID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not read the request")
			return
		}
		resp.Request = &st
	}
	writeJSON(w, resp)
}

// handleGatewayScoutGrantDecide serves POST /api/gateway/scout-grants: a
// verified owner of the Scout approves, declines or stops telemetry
// through it for one repeater. The pair must be in a state the decision
// fits (gateway.GrantDecision), else 409 grant_changed: another owner
// decided first, or the request went with its row.
func (s *Server) handleGatewayScoutGrantDecide(w http.ResponseWriter, r *http.Request) {
	t := s.gatewayTelemetrySvc()
	if !t.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	a := s.accountsSvc()
	noStore(w)
	if !sameOriginWrite(r, true, a.trusted) {
		writeError(w, http.StatusForbidden, "cross-site request refused")
		return
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	var body GatewayScoutGrantRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, gatewayMaxBody), &body); err != nil {
		writeError(w, http.StatusBadRequest, "expected {observer, target, action}")
		return
	}
	observer := gateway.NormalizeKey(body.Observer)
	target := strings.ToLower(gateway.NormalizeKey(body.Target))
	if observer == "" || target == "" || !gateway.ValidGrantAction(body.Action) {
		writeError(w, http.StatusBadRequest, "observer and target must be 64-character public keys, action approve, decline or stop")
		return
	}
	ctx := r.Context()
	aid := sess.claims.AccountID
	owns, err := a.ownsNode(ctx, aid, strings.ToLower(observer), true)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not check the Scout's link")
		return
	}
	if !owns {
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonObserverNotOwned, "only a verified owner of the Scout may decide on telemetry through it")
		return
	}
	state, found, err := s.db.GatewayScoutGrantState(ctx, observer, target)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read the grant")
		return
	}
	if _, fits := gateway.GrantDecision(body.Action, state); !found || !fits {
		writeGatewayRefusal(w, http.StatusConflict, gateway.ReasonGrantChanged, "the grant changed: reload and decide again")
		return
	}
	if ok, wait := t.grantLimit.allowKey(aid); !ok {
		setRetryAfter(w, wait)
		writeGatewayRefusal(w, http.StatusTooManyRequests, gwReasonLimit, "too many decisions right now, please try again later")
		return
	}
	id, err := gateway.NewCommandID()
	if err != nil {
		t.grantLimit.refundKey(aid)
		writeError(w, http.StatusInternalServerError, "could not make an id")
		return
	}
	req := gateway.TelemetryRequest{RequestID: id, CreatedAt: t.gw.now().UnixMilli(), AccountID: aid, Target: target, Observer: observer, Grant: body.Action}
	if err := req.Validate(); err != nil {
		t.grantLimit.refundKey(aid)
		writeError(w, http.StatusInternalServerError, "could not build the request")
		return
	}
	if err := t.queue.EnqueueValue(id, req, gateway.MaxQueued); err != nil {
		t.grantLimit.refundKey(aid)
		if errors.Is(err, channelregistry.ErrQueueFull) {
			setRetryAfter(w, 5*time.Second)
			writeError(w, http.StatusServiceUnavailable, "the gateway is busy, please try again")
			return
		}
		writeError(w, http.StatusInternalServerError, "could not queue the request")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(GatewayTelemetryAccepted{ID: id})
}

// scoutGrantsView groups grant rows by Scout, in the order read, leaving
// out the repeaters the node list hides (the identity rule; the runner
// asks none of them either), and counts each Scout's approvals given
// before among those shown. Never nil.
func (s *Server) scoutGrantsView(ctx context.Context, rows []scoutGrantRow) ([]GatewayScoutGrants, error) {
	out := []GatewayScoutGrants{}
	if len(rows) == 0 {
		return out, nil
	}
	keys := make([]string, len(rows))
	for i, r := range rows {
		keys[i] = r.Target
	}
	names, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return nil, err
	}
	at := map[string]int{} // Scout → index in out: the account's few
	for _, r := range rows {
		if identityHidden(s.cfg, r.Target, names[strings.ToLower(r.Target)]...) {
			continue
		}
		i, ok := at[r.observer]
		if !ok {
			out = append(out, GatewayScoutGrants{Observer: r.observer, Name: r.observerName, Grants: []GatewayScoutGrant{}})
			i = len(out) - 1
			at[r.observer] = i
		}
		out[i].Grants = append(out[i].Grants, r.GatewayScoutGrant)
		if r.GivenBefore {
			out[i].GrantsBefore++
		}
	}
	return out, nil
}

// scoutGrantsBefore is how many approvals the Scout on node pk (any case)
// was given before, as its owners' list counts them: for the link answer.
// 0 while telemetry is off.
func (s *Server) scoutGrantsBefore(ctx context.Context, pk string) (int, error) {
	if !s.gatewayTelemetrySvc().enabled {
		return 0, nil
	}
	rows, err := s.db.GatewayScoutGrantsOf(ctx, strings.ToUpper(pk), gwScoutGrantsMax)
	if err != nil || len(rows) == 0 {
		return 0, err
	}
	scouts, err := s.scoutGrantsView(ctx, rows)
	if err != nil || len(scouts) == 0 {
		return 0, err
	}
	return scouts[0].GrantsBefore, nil
}

// --- database reads ---------------------------------------------------------

// sqlScoutGrants reads grants with their Scout's name (its observers row,
// by the key in either case as sqlGatewayTelemetryVia does), the
// repeater's name and whether an approval was given before; a request
// that waits on nobody any more (gateway.SQLGrantWaits: no row points at
// it, or the row's account owns the Scout; the ingestor's cleanup drops it
// within the hour) is left out. The condition goes between the two halves.
var (
	sqlScoutGrantsHead = `SELECT g.observer,
		COALESCE((SELECT o.name FROM observers o WHERE o.id IN (g.observer, lower(g.observer)) ORDER BY o.last_seen DESC LIMIT 1), ''),
		g.target, COALESCE(n.name, ''), g.state, g.requested_at, g.decided_at, ` + gateway.SQLGrantGivenBefore + `
	FROM gateway_scout_grants g
	LEFT JOIN nodes n ON n.public_key = g.target
	WHERE `
	sqlScoutGrantsTail = `
		AND (g.state != 'requested' OR ` + gateway.SQLGrantWaits("g") + `)
	ORDER BY g.observer, CASE g.state WHEN 'requested' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, COALESCE(n.name, '') COLLATE NOCASE, g.target
	LIMIT ?`
)

// GatewayScoutGrants reads the grants of every Scout account aid owns (an
// active verified link, by idx_links_account; each Scout's grants by the
// primary key's first column), at most limit.
func (db *DB) GatewayScoutGrants(ctx context.Context, aid string, limit int) ([]scoutGrantRow, error) {
	return db.scoutGrants(ctx, `g.observer IN (SELECT upper(l.pubkey) FROM account_node_links l
		WHERE l.account_id = ? AND l.status = 'active' AND l.tier = 'verified')`, aid, limit)
}

// GatewayScoutGrantsOf reads the grants of the Scout observer (upper
// case), at most limit.
func (db *DB) GatewayScoutGrantsOf(ctx context.Context, observer string, limit int) ([]scoutGrantRow, error) {
	return db.scoutGrants(ctx, `g.observer = ?`, observer, limit)
}

func (db *DB) scoutGrants(ctx context.Context, cond string, arg string, limit int) ([]scoutGrantRow, error) {
	out := []scoutGrantRow{}
	if !db.hasGatewayGrants() || !db.hasGatewayTelemetry() {
		return out, nil
	}
	rows, err := db.conn.QueryContext(ctx, sqlScoutGrantsHead+cond+sqlScoutGrantsTail, arg, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var g scoutGrantRow
		var decided sql.NullInt64
		if err := rows.Scan(&g.observer, &g.observerName, &g.Target, &g.Name, &g.State, &g.RequestedAt, &decided, &g.GivenBefore); err != nil {
			return nil, err
		}
		g.DecidedAt = nullInt64Ptr(decided)
		out = append(out, g)
	}
	return out, rows.Err()
}

// GatewayScoutGrantState reads the pair's state; found is false when it
// has none (or the grants are not migrated yet).
func (db *DB) GatewayScoutGrantState(ctx context.Context, observer, target string) (state string, found bool, err error) {
	if !db.hasGatewayGrants() {
		return "", false, nil
	}
	err = db.conn.QueryRowContext(ctx, `SELECT state FROM gateway_scout_grants WHERE observer = ? AND target = ?`, observer, target).Scan(&state)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	return state, err == nil, err
}

// telemetryRowHiddenPublicly reports whether the public filter hides the
// repeater's opt-in row (gateway.SQLGrantHidesRow): its node page then
// names no observer it is asked through. One primary-key read of the row,
// of its pair and of its account's link.
func (db *DB) telemetryRowHiddenPublicly(ctx context.Context, pk string) (bool, error) {
	if !db.hasGatewayGrants() || !db.hasGatewayTelemetry() {
		return false, nil
	}
	var hidden bool
	err := db.conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM gateway_telemetry_nodes t WHERE t.pubkey = ? AND `+
		gateway.SQLGrantHidesRow("t")+`)`, pk).Scan(&hidden)
	return hidden, err
}
