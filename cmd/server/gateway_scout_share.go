package main

// Others' share of a Scout, and the shared rule's reads on the server. A
// verified owner of a Scout sets how many of its hourly requests the
// approved repeaters of other accounts may use; the operator's
// gateway.telemetry.sharedPerHour is the default. The ingestor writes the
// value; the server reads it, with the grants, behind the probe flags
// (hasGatewayGrants, hasGatewayShared).
//
//	GET  /api/gateway/scout-settings   the default, the hourly limit and
//	                                   each Scout the account owns with its
//	                                   own value (null for the default) and
//	                                   the value in force; ?request=<id>'s
//	                                   result
//	POST /api/gateway/scout-settings   {observer, sharedPerHour}: 0 up to
//	                                   the hourly limit, or null for the
//	                                   default, checked, then queued

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

// gwScoutSettingsMax bounds the list: the Scouts one account owns.
const gwScoutSettingsMax = 100

// scoutRead is the shared rule's reader as far as the ingestor has
// migrated: without the grants no pair exists, without the settings every
// Scout has the default.
func (s *Server) scoutRead() gateway.ScoutRead {
	return s.gatewayTelemetrySvc().gw.cfg.ScoutRead(s.db.hasGatewayGrants(), s.db.hasGatewayShared())
}

// scoutEntry is what the owner's pick of observer for target becomes by
// the shared rule: runs, a request to the Scout's owners, or refused with
// the rule's reason. Before the grants' migration a Scout the account does
// not own is refused as before (observer_not_owned). The gateway-closed
// line was checked before (gatewayClosed). The ingestor decides again.
func (s *Server) scoutEntry(ctx context.Context, aid, observer, target string) (gateway.Entry, string, error) {
	read := s.scoutRead()
	if !read.Grants || !s.db.hasGatewayTelemetry() {
		owns, err := s.accountsSvc().ownsNode(ctx, aid, strings.ToLower(observer), true)
		if err != nil || !owns {
			return gateway.EntryRefused, gateway.ReasonObserverNotOwned, err
		}
		return gateway.EntryRuns, "", nil
	}
	c, err := read.Choice(ctx, s.db.conn, aid, observer, target)
	if err != nil {
		return gateway.EntryRefused, "", err
	}
	c.Now = s.gatewayTelemetrySvc().gw.now().Unix()
	if !c.Owns {
		if c.Hidden, err = s.scoutHidden(ctx, observer); err != nil {
			return gateway.EntryRefused, "", err
		}
	}
	entry, reason := c.Decide()
	return entry, reason, nil
}

// scoutAccess is the shared rule's access for the row of account aid
// through observer for target (Closed left to the caller). Before the
// grants' migration only the account's own link counts, as before: a Scout
// it does not own answers observer_not_owned (no pair can exist yet).
func (s *Server) scoutAccess(ctx context.Context, aid, observer, target string) (gateway.ScoutAccess, error) {
	read := s.scoutRead()
	if !read.Grants {
		owns, err := s.accountsSvc().ownsNode(ctx, aid, strings.ToLower(observer), true)
		return gateway.ScoutAccess{Owns: owns, Sharing: true}, err
	}
	return read.Access(ctx, s.db.conn, aid, observer, target)
}

// switchScouts is the Scouts an automatic switch of row may take (keys in
// lower case): the account's own, and by the shared rule another owner's
// Scout whose verified owners approved the repeater, not hidden, with a
// share for others above 0. A switch never asks (Auto).
func (s *Server) switchScouts(ctx context.Context, row telemetrySwitchRow, now time.Time) (map[string]bool, error) {
	out, err := s.accountsSvc().ownedNodes(ctx, row.account)
	if err != nil {
		return nil, err
	}
	read := s.scoutRead()
	if !read.Grants || !s.db.hasGatewayTelemetry() {
		return out, nil
	}
	approved, err := s.db.approvedScouts(ctx, row.target)
	if err != nil {
		return nil, err
	}
	for _, o := range approved {
		if out[strings.ToLower(o)] {
			continue
		}
		c, err := read.Choice(ctx, s.db.conn, row.account, o, row.target)
		if err != nil {
			return nil, err
		}
		// With Auto the rule refuses a Scout the public pages hide, even
		// for an approved pair.
		c.Auto, c.Now = true, now.Unix()
		if c.Hidden, err = s.scoutHidden(ctx, o); err != nil {
			return nil, err
		}
		if entry, _ := c.Decide(); entry == gateway.EntryRuns {
			out[strings.ToLower(o)] = true
		}
	}
	return out, nil
}

// scoutHidden reports whether the public pages hide the Scout observer:
// observerBlacklist, or the identity rule on its node.
func (s *Server) scoutHidden(ctx context.Context, observer string) (bool, error) {
	if s.gatewayTelemetrySvc().gw.isBlacklisted(observer) {
		return true, nil
	}
	return s.isIdentityHidden(ctx, strings.ToLower(observer))
}

// scoutRefusalCode is the status of a refusal by the rule on the owner's
// pick: 403 for the rule's no, 409 for what may change (the Scout hidden
// or away, the account's open requests).
func scoutRefusalCode(reason string) int {
	switch reason {
	case gateway.ReasonObserverUnavailable, gateway.ReasonRequestLimit:
		return http.StatusConflict
	}
	return http.StatusForbidden
}

// scoutRefusalText is the message for a refusal by the rule.
var scoutRefusalText = map[string]string{
	gateway.ReasonObserverNotOwned:    "background telemetry goes only through an observer whose node you own, or a Scout whose owner approved it",
	gateway.ReasonSharingOff:          "telemetry through another owner's Scout is off on this instance",
	gateway.ReasonNotApproved:         "the Scout's owner declined telemetry for this repeater",
	gateway.ReasonScoutClosed:         "the Scout's owner stopped telemetry for this repeater",
	gateway.ReasonObserverUnavailable: "that Scout is not available",
	gateway.ReasonRequestLimit:        "too many requests wait for Scouts' owners: wait for an answer first",
}

func writeScoutRefusal(w http.ResponseWriter, reason string) {
	msg, ok := scoutRefusalText[reason]
	if !ok {
		msg = "the Scout's owners have not allowed telemetry for this repeater"
	}
	writeGatewayRefusal(w, scoutRefusalCode(reason), reason, msg)
}

// entryName is the accepted answer's entry: runs or request.
func entryName(e gateway.Entry) string {
	if e == gateway.EntryRequest {
		return "request"
	}
	return "runs"
}

// --- the Scouts' own values ------------------------------------------------

// GatewayScoutSettingRequest is the body of POST
// /api/gateway/scout-settings: a verified owner of the Scout observer sets
// how many of its hourly requests others' approved repeaters may use, 0 up
// to the hourly limit, or null for the default.
type GatewayScoutSettingRequest struct {
	Observer      string `json:"observer"`
	SharedPerHour *int   `json:"sharedPerHour"`
}

// GatewayScoutSettingsResponse is GET /api/gateway/scout-settings: the
// operator's default (in force: at most the hourly limit), the Scout's
// hourly limit, whether the site runs others' repeaters through Scouts
// (gateway.telemetry.sharedScouts; decisions are taken either way), the
// Scouts the account owns (never null) and a queued setting's result
// (?request=<id>).
type GatewayScoutSettingsResponse struct {
	DefaultSharedPerHour int                            `json:"defaultSharedPerHour"`
	ObserverPerHour      int                            `json:"observerPerHour"`
	Sharing              bool                           `json:"sharing"`
	Scouts               []GatewayScoutSetting          `json:"scouts"`
	Request              *GatewayTelemetryRequestStatus `json:"request,omitempty"`
}

// GatewayScoutSetting is one Scout the account owns: its key (64 hex,
// upper case), its name ("" without an observers row), its own value (null
// for the default) and the value in force (the smaller of it, or the
// default, and the hourly limit).
type GatewayScoutSetting struct {
	Observer      string `json:"observer"`
	Name          string `json:"name"`
	SharedPerHour *int   `json:"sharedPerHour"`
	InForce       int    `json:"inForce"`
}

// handleGatewayScoutSettings serves GET /api/gateway/scout-settings.
func (s *Server) handleGatewayScoutSettings(w http.ResponseWriter, r *http.Request) {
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
	read := s.scoutRead()
	resp := GatewayScoutSettingsResponse{DefaultSharedPerHour: read.Limits.SharedLimit(-1), ObserverPerHour: read.Limits.ObserverPerHour,
		Sharing: read.Sharing}
	var err error
	if resp.Scouts, err = s.db.GatewayScoutSettings(r.Context(), sess.claims.AccountID, gwScoutSettingsMax); err != nil {
		log.Printf("[gateway] reading a Scout owner's settings failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the settings")
		return
	}
	for i := range resp.Scouts {
		stored := -1
		if v := resp.Scouts[i].SharedPerHour; v != nil {
			stored = *v
		}
		resp.Scouts[i].InForce = read.Limits.SharedLimit(stored)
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

// handleGatewayScoutSettingSet serves POST /api/gateway/scout-settings.
// Any verified owner of the Scout may set it; with two owners the last
// write wins. Over the hourly limit in force is 400; the ingestor checks
// the owner and the range again before it writes.
func (s *Server) handleGatewayScoutSettingSet(w http.ResponseWriter, r *http.Request) {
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
	var body GatewayScoutSettingRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, gatewayMaxBody), &body); err != nil {
		writeError(w, http.StatusBadRequest, "expected {observer, sharedPerHour}")
		return
	}
	observer := gateway.NormalizeKey(body.Observer)
	limit := t.gw.cfg.TelemetryLimits().ObserverPerHour
	if observer == "" || (body.SharedPerHour != nil && (*body.SharedPerHour < 0 || *body.SharedPerHour > limit)) {
		writeError(w, http.StatusBadRequest, "observer must be a 64-character public key, sharedPerHour 0 up to the Scout's hourly limit, or null for the default")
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
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonObserverNotOwned, "only a verified owner of the Scout may set its share")
		return
	}
	if ok, wait := t.grantLimit.allowKey(aid); !ok {
		setRetryAfter(w, wait)
		writeGatewayRefusal(w, http.StatusTooManyRequests, gwReasonLimit, "too many changes right now, please try again later")
		return
	}
	id, err := gateway.NewCommandID()
	if err != nil {
		t.grantLimit.refundKey(aid)
		writeError(w, http.StatusInternalServerError, "could not make an id")
		return
	}
	req := gateway.TelemetryRequest{RequestID: id, CreatedAt: t.gw.now().UnixMilli(), AccountID: aid, Observer: observer,
		Setting: &gateway.ScoutSetting{SharedPerHour: body.SharedPerHour}}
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

// scoutShareNotice is the Scout's own value for the link notice: set
// only when it is stored and its value in force differs from the
// default's, so a new owner sees what the Scout inherited.
func (s *Server) scoutShareNotice(ctx context.Context, pk string) (*int, error) {
	if !s.gatewayTelemetrySvc().enabled {
		return nil, nil
	}
	read := s.scoutRead()
	stored, err := read.StoredShare(ctx, s.db.conn, strings.ToUpper(pk))
	if err != nil || stored < 0 {
		return nil, err
	}
	v := read.Limits.SharedLimit(stored)
	if v == read.Limits.SharedLimit(-1) {
		return nil, nil
	}
	return &v, nil
}

// --- database reads ---------------------------------------------------------

// sqlScoutSettings reads the Scouts account ?1 owns (an active verified
// link, by idx_links_account) with their names (their observers row, by
// the key in either case; empty without one) and their own values (the
// settings' primary key), the Scouts by key. A Scout is a linked node with
// an observers row, or with grants (the grants' primary key): one whose
// row the observer list dropped keeps its value, 0 included. The settings
// table comes after the grants, so both exist here.
const sqlScoutSettings = `SELECT upper(l.pubkey),
		COALESCE((SELECT o.name FROM observers o WHERE o.id IN (upper(l.pubkey), l.pubkey) ORDER BY o.last_seen DESC LIMIT 1), ''),
		(SELECT st.shared_per_hour FROM gateway_scout_settings st WHERE st.observer = upper(l.pubkey))
	FROM account_node_links l
	WHERE l.account_id = ?1 AND l.status = 'active' AND l.tier = 'verified'
		AND (EXISTS (SELECT 1 FROM observers o WHERE o.id IN (upper(l.pubkey), l.pubkey))
			OR EXISTS (SELECT 1 FROM gateway_scout_grants g WHERE g.observer = upper(l.pubkey)))
	ORDER BY upper(l.pubkey)
	LIMIT ?2`

// sqlScoutSettingsDefault is sqlScoutSettings before the settings table:
// every Scout has the default.
const sqlScoutSettingsDefault = `SELECT upper(l.pubkey),
		COALESCE((SELECT o.name FROM observers o WHERE o.id IN (upper(l.pubkey), l.pubkey) ORDER BY o.last_seen DESC LIMIT 1), ''),
		NULL
	FROM account_node_links l
	WHERE l.account_id = ?1 AND l.status = 'active' AND l.tier = 'verified'
		AND EXISTS (SELECT 1 FROM observers o WHERE o.id IN (upper(l.pubkey), l.pubkey))
	ORDER BY upper(l.pubkey)
	LIMIT ?2`

// sqlApprovedScouts is the Scouts (upper case) whose owners approved
// telemetry for the repeater ?1, by the partial index on the approved
// pairs' target.
const sqlApprovedScouts = `SELECT observer FROM gateway_scout_grants WHERE target = ?1 AND state = 'approved' ORDER BY observer LIMIT ?2`

// approvedScouts reads sqlApprovedScouts, at most gwScoutSettingsMax.
func (db *DB) approvedScouts(ctx context.Context, target string) ([]string, error) {
	rows, err := db.conn.QueryContext(ctx, sqlApprovedScouts, target, gwScoutSettingsMax)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var o string
		if err := rows.Scan(&o); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// GatewayScoutSettings reads the Scouts (nodes with an observers row, or
// with grants once the settings exist) account aid owns, with their own
// values, at most limit. Never nil.
func (db *DB) GatewayScoutSettings(ctx context.Context, aid string, limit int) ([]GatewayScoutSetting, error) {
	out := []GatewayScoutSetting{}
	q := sqlScoutSettingsDefault
	if db.hasGatewayShared() {
		q = sqlScoutSettings
	}
	rows, err := db.conn.QueryContext(ctx, q, aid, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var st GatewayScoutSetting
		var v *int64
		if err := rows.Scan(&st.Observer, &st.Name, &v); err != nil {
			return nil, err
		}
		if v != nil {
			n := int(*v)
			st.SharedPerHour = &n
		}
		out = append(out, st)
	}
	return out, rows.Err()
}
