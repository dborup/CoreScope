package main

// Gateway downlink, server side (docs/specs/gateway-downlink.md §9).
//
// POST /api/gateway/tx takes a ready-made packet from a signed-in account,
// checks it and queues it for the ingestor, which logs and publishes it. The
// admin console's listener serves the same route under the console's own
// session (phase 2, §10); only there may a packet be CLI (TXT_MSG). The
// server stays read-only: everything it checks it reads, and its only
// output is the queue file. Results reach browsers as "downlink_result"
// WebSocket messages, polled from gateway_log.seq.

import (
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

// gatewayMaxBody bounds a request: two keys and at most 255 bytes of hex.
const gatewayMaxBody = 1024

type gatewayService struct {
	enabled  bool
	cfg      *gateway.Config
	limits   gateway.Limits
	queue    *channelregistry.Queue
	now      func() time.Time
	acct     *ipRateLimiter // per account: AccountPerHour, bursts of AccountBurst
	cli      *ipRateLimiter // per account: CliPerHour TXT_MSG, on top of acct
	flood    *ipRateLimiter // per account and target: one flood login per FloodLoginEvery
	instance submissionWindow
	// blacklisted reports an observer in observerBlacklist (nil: none).
	// Such an observer is never offered, whatever state it last reported.
	blacklisted func(string) bool
	// restricted: gateway.allowCompanions names something, so only the
	// accounts of the companions in allow (lower case) may use the gateway.
	// allow may be empty while restricted: then no account may.
	restricted bool
	allow      []string
	allowSQL   string // the account_identities read for allow
	// hops keeps the hops call's base (gateway_hops.go).
	hops gwHopsCache
}

// gatewaySvc returns the service, building it on first use. The gateway is
// on only when gateway.enabled is set and sign-in is open.
func (s *Server) gatewaySvc() *gatewayService {
	s.gatewayOnce.Do(func() {
		if s.gateway != nil {
			return
		}
		var gc *gateway.Config
		if s.cfg != nil {
			gc = s.cfg.Gateway
		}
		var q *channelregistry.Queue
		if s.db != nil && s.db.path != "" {
			q = channelregistry.NewQueue(gateway.QueueDir(s.db.path))
		}
		s.gateway = newGatewayService(gc, s.accountsSvc().enabled, q)
		s.gateway.blacklisted = s.cfg.IsObserverBlacklisted
	})
	return s.gateway
}

// newGatewayService builds the service. It is on only when gc asks for it,
// accounts are on and there is a queue to hand requests to the ingestor.
func newGatewayService(gc *gateway.Config, accountsOn bool, q *channelregistry.Queue) *gatewayService {
	g := &gatewayService{cfg: gc, limits: gc.Limits(), now: time.Now, queue: q}
	g.enabled = gc.Requested() && accountsOn && q != nil
	if gc.Requested() && !g.enabled {
		log.Printf("[gateway] WARNING: gateway.enabled is set but the gateway stays off: it needs accounts on and a database")
	}
	g.acct = newKeyedBurstLimiter(g.limits.AccountPerHour, time.Hour, g.limits.AccountBurst)
	g.cli = newKeyedRateLimiter(g.limits.CliPerHour, time.Hour)
	g.flood = newKeyedRateLimiter(1, g.limits.FloodLoginEvery)
	g.allowFrom(gc)
	for _, l := range []*ipRateLimiter{g.acct, g.cli, g.flood} {
		l.now = func() time.Time { return g.now() }
	}
	return g
}

// allowFrom reads gateway.allowCompanions into the service and says so in
// the log: how many companions it keeps the gateway to, and how many
// entries it left out.
func (g *gatewayService) allowFrom(gc *gateway.Config) {
	g.restricted = gc.Restricted()
	g.allow, g.allowSQL = nil, ""
	if !g.restricted {
		return
	}
	keys, bad := gc.Companions()
	g.allow = keys
	if len(keys) > 0 {
		g.allowSQL = `SELECT COUNT(*) FROM account_identities WHERE account_id = ? AND pubkey IN (?` + strings.Repeat(", ?", len(keys)-1) + `)`
	}
	if bad > 0 {
		log.Printf("[gateway] WARNING: %d gateway.allowCompanions entries are not 64-hex public keys and are left out", bad)
	}
	if g.enabled {
		log.Printf("[gateway] gateway.allowCompanions: only the accounts of %d companion(s) may use the gateway; to every other account it looks off", len(keys))
	}
}

// gatewayClosedTo reports whether gateway.allowCompanions closes the
// gateway to account aid: the list is set and none of its companions is
// on the account. While the list is set it is one read by account_identities'
// unique key; otherwise no read. An error counts as closed.
func (s *Server) gatewayClosedTo(ctx context.Context, g *gatewayService, aid string) (bool, error) {
	if !g.restricted {
		return false, nil
	}
	if len(g.allow) == 0 {
		return true, nil
	}
	args := make([]interface{}, 0, len(g.allow)+1)
	args = append(args, aid)
	for _, k := range g.allow {
		args = append(args, k)
	}
	var n int
	if err := s.accountsSvc().db.QueryRowContext(ctx, g.allowSQL, args...).Scan(&n); err != nil {
		return true, err
	}
	return n == 0, nil
}

// gatewayClosed answers 404, as a gateway that is off does, when
// gateway.allowCompanions closes the gateway to aid, and 500 when that
// cannot be read. It reports whether it answered.
func (s *Server) gatewayClosed(w http.ResponseWriter, r *http.Request, g *gatewayService, aid string) bool {
	return s.gatewayClosedFor(w, r, g, aid, false)
}

// gatewayClosedFor is gatewayClosed; for a send (write) its 500 carries
// queued: false, as every 5xx a send route writes before it queues.
func (s *Server) gatewayClosedFor(w http.ResponseWriter, r *http.Request, g *gatewayService, aid string, write bool) bool {
	closed, err := s.gatewayClosedTo(r.Context(), g, aid)
	if err != nil {
		log.Printf("[gateway] allowCompanions check failed: %v", err)
		if write {
			writeNotQueued(w, http.StatusInternalServerError, "could not check the account")
		} else {
			writeError(w, http.StatusInternalServerError, "could not check the account")
		}
		return true
	}
	if closed {
		writeError(w, http.StatusNotFound, "not found")
	}
	return closed
}

// GatewayTxRequest is the body of POST /api/gateway/tx (§3).
type GatewayTxRequest struct {
	Observer string `json:"observer"`
	Target   string `json:"target"`
	TX       string `json:"tx"`
	// Own: the packet's path is the owner's own route, taken
	// when it passes ownRouteUsable, not only when offered. Nothing for a
	// packet without hops.
	Own bool `json:"own,omitempty"`
}

// GatewayTxResponse answers an accepted request with the command id the
// result will carry on the WebSocket.
type GatewayTxResponse struct {
	ID string `json:"id"`
}

// GatewayRefusal is a refused request: a human message and a stable reason.
type GatewayRefusal struct {
	Error  string `json:"error"`
	Reason string `json:"reason"`
	// Window names the send limit behind a rate_limited refusal: one of
	// the gwWindow values; empty for other refusals.
	Window string `json:"window,omitempty"`
}

// GatewayNotQueued is a 500 or 503 the send route writes itself: each comes
// before anything is queued, and Queued (always false) says so. A proxy in
// front of CoreScope can answer 500 or 503 with a JSON error of its own
// after the command was queued; the page takes a 5xx as a refusal only with
// this marker.
type GatewayNotQueued struct {
	Error  string `json:"error"`
	Queued bool   `json:"queued"`
}

// GatewayRefusalNotQueued is a 5xx refusal with a reason that a route
// writes itself before anything is queued, marked as GatewayNotQueued is.
type GatewayRefusalNotQueued struct {
	Error  string `json:"error"`
	Reason string `json:"reason"`
	Queued bool   `json:"queued"`
}

func writeNotQueued(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(GatewayNotQueued{Error: msg})
}

func writeGatewayRefusal(w http.ResponseWriter, code int, reason, msg string) {
	writeGatewayRefusalOf(w, code, GatewayRefusal{Error: msg, Reason: reason})
}

func writeGatewayRefusalOf(w http.ResponseWriter, code int, ref GatewayRefusal) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(ref)
}

// Server-side refusal reasons. Packet-rule reasons are gateway.Reason.
const (
	gwReasonCliDisabled = "cli_disabled"
	gwReasonTarget      = "target_mismatch"
	gwReasonNotOwner    = "not_verified_owner"
	gwReasonNotRepeater = "target_not_repeater"
	gwReasonObserver    = "observer_unavailable"
	gwReasonSeen        = "seen_before"
	gwReasonLimit       = "rate_limited"
)

// The send limits a rate_limited refusal names. The account's, its CLI and
// its flood logins to one node are the account's own sending; the
// instance's is everyone's together, as is a limiter table full of other
// accounts' windows.
const (
	gwWindowAccount  = "account"
	gwWindowCli      = "cli"
	gwWindowFlood    = "flood"
	gwWindowInstance = "instance"
)

// handleGatewayTx is POST /api/gateway/tx on the main listener: the main
// session and the same-origin write check. It never sends CLI.
func (s *Server) handleGatewayTx(w http.ResponseWriter, r *http.Request) {
	g := s.gatewaySvc()
	if !g.enabled {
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
	s.gatewayTx(w, r, g, sess, "")
}

// handleConsoleGatewayTx is POST /api/gateway/tx on the admin console's
// listener: the console's session and its strict write check. The request
// is marked as the console's, which CLI needs (§9).
func (s *Server) handleConsoleGatewayTx(w http.ResponseWriter, r *http.Request, c *consoleService) {
	g := s.gatewaySvc()
	if !g.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if !consoleWrite(r, c.settings.Origin.Origin, true) {
		writeError(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	sess, ok := s.requireConsoleSession(w, r)
	if !ok {
		return
	}
	s.gatewayTx(w, r, g, sess, gateway.ViaConsole)
}

// cliOn reports whether CLI may go out at all: allowCli, and a console to
// send it from (allowCli has no effect without one).
func (s *Server) cliOn(g *gatewayService) bool {
	return g.cfg != nil && g.cfg.AllowCli && s.consoleSvc().enabled
}

// gatewayFail answers 500 with what failed, marked queued: false (each
// comes before the queue), and logs it with the error, so a failure in
// gatewayTx can be told apart. Its errors are the database's, the route
// checks' and the queue's, none with a secret.
func gatewayFail(w http.ResponseWriter, what string, err error) {
	log.Printf("[gateway] send: %s: %v", what, err)
	writeNotQueued(w, http.StatusInternalServerError, what)
}

// gatewayTx checks a request that came through listener via (gateway.ViaConsole
// or "") from a checked session, and queues it.
func (s *Server) gatewayTx(w http.ResponseWriter, r *http.Request, g *gatewayService, sess accountSession, via string) {
	// gatewayClosed's rule, with the send route's own 500.
	if s.gatewayClosedFor(w, r, g, sess.claims.AccountID, true) {
		return
	}
	a := s.accountsSvc()
	var body GatewayTxRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, gatewayMaxBody), &body); err != nil {
		writeError(w, http.StatusBadRequest, "expected {observer, target, tx}")
		return
	}
	observer := gateway.NormalizeKey(body.Observer)
	target := strings.ToLower(gateway.NormalizeKey(body.Target))
	if observer == "" || target == "" {
		writeError(w, http.StatusBadRequest, "observer and target must be 64-character public keys")
		return
	}
	if body.TX == "" {
		writeError(w, http.StatusBadRequest, "expected {observer, target, tx}")
		return
	}
	tx, info, rule := gateway.CheckHex(body.TX)
	if rule != gateway.OK {
		writeGatewayRefusal(w, http.StatusUnprocessableEntity, string(rule), "the packet breaks the downlink rules")
		return
	}
	cli := info.PayloadType == gateway.PayloadTxtMsg
	if cli && !s.cliOn(g) {
		writeGatewayRefusal(w, http.StatusForbidden, gwReasonCliDisabled, "CLI commands are not allowed through the gateway")
		return
	}
	if cli && via != gateway.ViaConsole {
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonCliConsoleOnly, "CLI commands go only through the admin console")
		return
	}
	if fmt.Sprintf("%02x", info.DestHash) != target[:2] {
		writeGatewayRefusal(w, http.StatusUnprocessableEntity, gwReasonTarget, "the packet is not addressed to the target")
		return
	}
	ctx := r.Context()
	aid := sess.claims.AccountID
	// A site admin's Ping and Guest status (gateway.siteAdminAccounts) may
	// go to any repeater and through any Scout: on the main site only, never
	// CLI, within the same windows (§9, Q10).
	admin := !cli && g.siteAdmin(aid, via)
	owns, err := a.ownsNode(ctx, aid, target, true)
	if err != nil {
		gatewayFail(w, "could not check the node link", err)
		return
	}
	if !owns && !admin {
		writeGatewayRefusal(w, http.StatusForbidden, gwReasonNotOwner, "only a verified owner of the target may send to it")
		return
	}
	repeater, err := a.isRepeater(ctx, target)
	if err != nil {
		gatewayFail(w, "could not read the target", err)
		return
	}
	// A node the site hides (the node and observer blacklists, a hidden
	// name) is refused as a node it does not know is, before any window is
	// charged: nothing is sent and nothing counts (§9). A failed name
	// lookup refuses too.
	if repeater {
		hidden, err := s.isIdentityHidden(ctx, target)
		if err != nil {
			gatewayFail(w, "could not read the target", err)
			return
		}
		repeater = !hidden
	}
	if !repeater {
		writeGatewayRefusal(w, http.StatusUnprocessableEntity, gwReasonNotRepeater, "the gateway reaches repeaters only")
		return
	}
	// Every command goes only through an observer whose node the account
	// owns (its key is its node's): a Scout is closed to everyone else
	// (§9).
	ownsObs, err := a.ownsNode(ctx, aid, strings.ToLower(observer), true)
	if err != nil {
		gatewayFail(w, "could not check the observer's link", err)
		return
	}
	if !ownsObs && !admin {
		writeGatewayRefusal(w, http.StatusForbidden, gateway.ReasonObserverNotOwned, "the gateway sends only through an observer whose node you own")
		return
	}
	// Past here without a link to either, only as a site admin: the queue
	// and the audit log mark it.
	siteAdmin := !owns || !ownsObs
	now := g.now()
	obs, found, err := s.db.GatewayObserver(ctx, observer)
	if err != nil {
		gatewayFail(w, "could not read the observer", err)
		return
	}
	if !found || !g.usable(obs, now) {
		writeGatewayRefusal(w, http.StatusConflict, gwReasonObserver, "the observer does not offer downlink right now")
		return
	}
	if cli && !obs.CLI {
		writeGatewayRefusal(w, http.StatusConflict, gateway.ReasonObserverNoCli, "the observer's filter does not pass CLI replies")
		return
	}
	// A packet with hops goes only along a route the routes
	// call offers for this target through this observer now: one 2-byte hop
	// M that passes the checks of M, with evidence it hears the target, as
	// an opt-in to background telemetry with a hop must be (routeOffered).
	// Marked own, along the owner's own route instead: 2-byte
	// hops, each passing the checks of M (ownRouteUsable), as an own opt-in.
	// So the path must have that shape, 2-byte hashes, before its bytes are
	// compared: two 1-byte hops are also two bytes, and would spell M's
	// prefix. Refused before the windows are charged. No hops: as before.
	// Cost: one gatewayRoutes for this target, only for a packet with one
	// 2-byte hop (gateway_routes.go); for an own route, two indexed reads
	// per hop, and with gateway.ownRouteNeedsEvidence ownRouteEvidence's
	// (about 0.3 ms at a site's size).
	if info.Hops > 0 {
		taken := false
		if info.HashSize == 2 && (body.Own || info.Hops == 1) {
			var err error
			if body.Own {
				taken, err = s.ownRouteUsable(ctx, g, target, observer, gateway.PathHex(tx, info))
			} else {
				taken, err = s.routeOffered(ctx, g, target, observer, gateway.PathHex(tx, info), now)
			}
			if err != nil {
				gatewayFail(w, "could not check the route", err)
				return
			}
		}
		if !taken && body.Own {
			writeGatewayRefusal(w, http.StatusUnprocessableEntity, gwReasonHopInvalid, gwOwnRouteRefused)
			return
		}
		if !taken {
			writeGatewayRefusal(w, http.StatusUnprocessableEntity, gwReasonHopInvalid, "that route through a repeater in between is not offered for this target now")
			return
		}
	}
	txHex := hex.EncodeToString(tx)
	seen, err := s.db.GatewayPacketSeen(ctx, variantHashes(tx))
	if err != nil {
		gatewayFail(w, "could not check the packet", err)
		return
	}
	if seen {
		writeGatewayRefusal(w, http.StatusConflict, gwReasonSeen, "this packet was sent or heard before; build a new one")
		return
	}
	if !g.charge(w, aid, target, info.Flood, cli) {
		return
	}
	id, err := gateway.NewCommandID()
	if err != nil {
		g.refund(aid, target, info.Flood, cli)
		gatewayFail(w, "could not make an id", err)
		return
	}
	req := gateway.Request{RequestID: id, CreatedAt: now.UnixMilli(), AccountID: aid, Observer: observer,
		Target: target, Source: obs.Source, TX: txHex, Via: via, SiteAdmin: siteAdmin}
	if err := req.Validate(); err != nil {
		g.refund(aid, target, info.Flood, cli)
		gatewayFail(w, "could not build the request", err)
		return
	}
	if err := g.queue.EnqueueValue(id, req, gateway.MaxQueued); err != nil {
		g.refund(aid, target, info.Flood, cli)
		if errors.Is(err, channelregistry.ErrQueueFull) {
			setRetryAfter(w, 5*time.Second)
			writeNotQueued(w, http.StatusServiceUnavailable, "the gateway is busy, please try again")
			return
		}
		gatewayFail(w, "could not queue the packet", err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(GatewayTxResponse{ID: id})
}

// siteAdmin reports whether account aid is a site admin on this listener:
// gateway.siteAdminAccounts names it and the request came through the main
// site. The admin console's listener knows no exception (§9, Q10).
func (g *gatewayService) siteAdmin(aid, via string) bool {
	return via != gateway.ViaConsole && g.cfg.SiteAdmin(aid)
}

// gatewayScouts is the observers an account may send through: those on
// nodes it owns (own, keys in lower case, ownedNodes), or, for a site
// admin, every one (all). own is read either way, for own_scouts. shared,
// set only in the routes call's telemetry mode (the repeater's own owner,
// all false), is its access to other owners' Scouts for background
// telemetry (scoutTelemetryAccess): that call then also offers a route
// through one it is granted or may ask, marked so (access). Ping, Guest
// status and the console never see it.
type gatewayScouts struct {
	all    bool
	own    map[string]bool
	shared func(observer string) (string, error)
}

func (s gatewayScouts) has(id string) bool { return s.all || s.own[strings.ToLower(id)] }

// onlyAsAdmin reports whether id is offered only as a site admin: not on a
// node the account owns. The pages mark it so (siteAdmin).
func (s gatewayScouts) onlyAsAdmin(id string) bool { return s.all && !s.own[strings.ToLower(id)] }

// gatewayScoutsFor is account aid's gatewayScouts on the listener via: one
// indexed read of its links.
func (s *Server) gatewayScoutsFor(ctx context.Context, g *gatewayService, aid, via string) (gatewayScouts, error) {
	own, err := s.accountsSvc().ownedNodes(ctx, aid)
	return gatewayScouts{all: g.siteAdmin(aid, via), own: own}, err
}

// charge takes the request from the account's window, the CLI window for
// CLI, the flood window for a flood login, and the instance window, giving
// back what it took when a later one refuses. A refusal names its window.
func (g *gatewayService) charge(w http.ResponseWriter, aid, target string, flood, cli bool) bool {
	tooMany := func(wait time.Duration, window string) bool {
		setRetryAfter(w, wait)
		writeGatewayRefusalOf(w, http.StatusTooManyRequests, GatewayRefusal{
			Error: "too many packets right now, please try again later", Reason: gwReasonLimit, Window: window})
		return false
	}
	keyed := func(l *ipRateLimiter, key, window string) (bool, time.Duration, string) {
		ok, wait, full := l.allowKeyWhy(key)
		if full {
			window = gwWindowInstance
		}
		return ok, wait, window
	}
	if ok, wait, window := keyed(g.acct, aid, gwWindowAccount); !ok {
		return tooMany(wait, window)
	}
	if cli {
		if ok, wait, window := keyed(g.cli, aid, gwWindowCli); !ok {
			g.acct.refundKey(aid)
			return tooMany(wait, window)
		}
	}
	if flood {
		if ok, wait, window := keyed(g.flood, aid+"|"+target, gwWindowFlood); !ok {
			g.acct.refundKey(aid)
			if cli {
				g.cli.refundKey(aid)
			}
			return tooMany(wait, window)
		}
	}
	if ok, wait := g.instance.allow(g.now(), g.limits.InstancePerHour); !ok {
		g.acct.refundKey(aid)
		if cli {
			g.cli.refundKey(aid)
		}
		if flood {
			g.flood.refundKey(aid + "|" + target)
		}
		return tooMany(wait, gwWindowInstance)
	}
	return true
}

func (g *gatewayService) refund(aid, target string, flood, cli bool) {
	g.acct.refundKey(aid)
	if cli {
		g.cli.refundKey(aid)
	}
	if flood {
		g.flood.refundKey(aid + "|" + target)
	}
	g.instance.refund()
}

// --- observers ----------------------------------------------------------------

// GatewayObserver is an observer's last reported downlink state.
type GatewayObserver struct {
	ID       string `json:"id"`
	Name     string `json:"name,omitempty"`
	IATA     string `json:"iata,omitempty"`
	V        int    `json:"v"`
	State    string `json:"state"`
	BudgetMs int64  `json:"budget_ms"`
	LeftMs   int64  `json:"left_ms"`
	At       int64  `json:"at"` // Unix seconds of the status that carried it
	Source   string `json:"-"`
	// CLI: the observer's slot also passes TXT_MSG, so a CLI reply gets
	// back (status cli: true, phase 2). False on a database without it.
	CLI bool `json:"cli"`
	// Update: the Scout would act on an update message (status update:
	// true, §6). False on a database without it. Never served on the
	// observer list: only the operator and the Scout's owner see it (§9).
	Update bool `json:"-"`
	Usable bool `json:"usable"` // on, fresh, a known version and a configured source
	// SiteAdmin: offered to this account only as a site admin, on a node it
	// does not own: Ping and Guest status may go through it, telemetry
	// may not (§9, Q10). Left out otherwise.
	SiteAdmin bool `json:"siteAdmin,omitempty"`
}

// usable reports whether commands may go to the observer: on, fresh, a
// known version, a configured source, and not blacklisted.
func (g *gatewayService) usable(o GatewayObserver, now time.Time) bool {
	return o.State == gateway.StateOn && o.V == gateway.ContractVersion && g.cfg.HasSource(o.Source) &&
		now.Sub(time.Unix(o.At, 0)) <= g.limits.ObserverFresh && !g.isBlacklisted(o.ID)
}

func (g *gatewayService) isBlacklisted(id string) bool {
	return g.blacklisted != nil && g.blacklisted(id)
}

// variantHashes is the packet's content hash under every payload type it
// could be replayed as (gateway.TypeVariants), for the seen-before check.
func variantHashes(tx []byte) []string {
	vs := gateway.TypeVariants(tx)
	out := make([]string, 0, len(vs))
	for _, v := range vs {
		out = append(out, ComputeContentHash(hex.EncodeToString(v)))
	}
	return out
}

// GatewayObserversResponse lists the observers that reported downlink
// recently, usable or not, so the page can say why one is not offered; a
// state "off" is left out (gatewayObservers).
type GatewayObserversResponse struct {
	Observers []GatewayObserver `json:"observers"`
	// SpacingMs is the least time between two commands to one observer;
	// the ingestor refuses a closer one as observer_busy.
	SpacingMs int64 `json:"spacing_ms"`
	// OwnScouts is how many observers on nodes the account owns have ever
	// reported a downlink state, fresh or not (blacklisted ones left out):
	// with Observers empty, a Scout that is linked but quiet tells apart
	// from none at all.
	OwnScouts int `json:"own_scouts"`
}

// handleGatewayObservers serves GET /api/gateway/observers to a signed-in
// account.
func (s *Server) handleGatewayObservers(w http.ResponseWriter, r *http.Request) {
	g := s.gatewaySvc()
	if !g.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	noStore(w)
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	s.gatewayObservers(w, r, g, sess, "")
}

// handleConsoleGatewayObservers serves the same list on the admin console's
// listener, to a signed-in console.
func (s *Server) handleConsoleGatewayObservers(w http.ResponseWriter, r *http.Request) {
	g := s.gatewaySvc()
	if !g.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	sess, ok := s.requireConsoleSession(w, r)
	if !ok {
		return
	}
	s.gatewayObservers(w, r, g, sess, gateway.ViaConsole)
}

func (s *Server) gatewayObservers(w http.ResponseWriter, r *http.Request, g *gatewayService, sess accountSession, via string) {
	aid := sess.claims.AccountID
	if s.gatewayClosed(w, r, g, aid) {
		return
	}
	// Only the account's own Scouts: only they send for it (§9). A site
	// admin on the main site: every one.
	scouts, err := s.gatewayScoutsFor(r.Context(), g, aid, via)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read your links")
		return
	}
	now := g.now()
	list, err := s.db.GatewayObservers(r.Context(), now.Add(-g.limits.ObserverFresh).Unix())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read the observers")
		return
	}
	// A blacklisted observer is hidden here as everywhere else. So is a
	// state "off": a Scout sends it only while updates through MeshView are
	// on, so it gives update away, which only the operator and the Scout's
	// owner may see (§9), and it takes no packets. The operator sees it on
	// the admin page (gateway_update.go).
	shown := list[:0]
	for _, o := range list {
		if g.isBlacklisted(o.ID) || !scouts.has(o.ID) || o.State == gateway.StateOff {
			continue
		}
		o.Usable = g.usable(o, now)
		o.SiteAdmin = scouts.onlyAsAdmin(o.ID)
		shown = append(shown, o)
	}
	// Its own Scouts, quiet ones too, for a page that lists none.
	ids, err := s.db.GatewayScoutsAmong(r.Context(), scouts.own)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read the observers")
		return
	}
	own := 0
	for _, id := range ids {
		if !g.isBlacklisted(id) {
			own++
		}
	}
	writeJSON(w, GatewayObserversResponse{Observers: shown, SpacingMs: g.limits.ObserverSpacing.Milliseconds(), OwnScouts: own})
}

// --- database reads ---------------------------------------------------------

const gatewayObserverCols = `id, COALESCE(name, ''), COALESCE(iata, ''), COALESCE(downlink_v, 0),
	COALESCE(downlink_state, ''), COALESCE(downlink_budget_ms, 0), COALESCE(downlink_left_ms, 0),
	COALESCE(downlink_at, 0), COALESCE(downlink_source, '')`

// gwObserverCols is one reading of the optional observer columns' flags.
// A caller takes one and passes it to both gatewayObserverSelect and
// scanGatewayObserver: a flag may latch between two reads, and a query
// built with one answer and scanned with the other fails.
type gwObserverCols struct{ cli, update bool }

func (db *DB) gatewayObserverCols() gwObserverCols {
	return gwObserverCols{cli: db.hasGatewayCli(), update: db.hasGatewayUpdate()}
}

// gatewayObserverSelect is the column list, with downlink_cli and
// downlink_update where the database has them.
func gatewayObserverSelect(c gwObserverCols) string {
	q := gatewayObserverCols
	if c.cli {
		q += `, COALESCE(downlink_cli, 0) = 1`
	}
	if c.update {
		q += `, COALESCE(downlink_update, 0) = 1`
	}
	return q
}

// scanGatewayObserver scans gatewayObserverSelect(c), then extra, the
// destinations of any columns a caller selected after it.
func scanGatewayObserver(sc interface{ Scan(...interface{}) error }, c gwObserverCols, extra ...interface{}) (GatewayObserver, error) {
	var o GatewayObserver
	dest := []interface{}{&o.ID, &o.Name, &o.IATA, &o.V, &o.State, &o.BudgetMs, &o.LeftMs, &o.At, &o.Source}
	if c.cli {
		dest = append(dest, &o.CLI)
	}
	if c.update {
		dest = append(dest, &o.Update)
	}
	err := sc.Scan(append(dest, extra...)...)
	return o, err
}

// GatewayObserver reads one observer's downlink state by its key (any case).
func (db *DB) GatewayObserver(ctx context.Context, key string) (GatewayObserver, bool, error) {
	if !db.hasGateway() {
		return GatewayObserver{}, false, nil
	}
	// Ids are stored as their topics spell them; IN keeps the primary key
	// index that UPPER(id) would lose.
	cols := db.gatewayObserverCols()
	o, err := scanGatewayObserver(db.conn.QueryRowContext(ctx, `SELECT `+gatewayObserverSelect(cols)+`
		FROM observers WHERE id IN (?, ?) AND downlink_state IS NOT NULL ORDER BY downlink_at DESC LIMIT 1`,
		strings.ToUpper(key), strings.ToLower(key)), cols)
	if errors.Is(err, sql.ErrNoRows) {
		return GatewayObserver{}, false, nil
	}
	return o, err == nil, err
}

// GatewayObservers lists the observers whose downlink state is newer than since.
func (db *DB) GatewayObservers(ctx context.Context, since int64) ([]GatewayObserver, error) {
	out := []GatewayObserver{}
	if !db.hasGateway() {
		return out, nil
	}
	cols := db.gatewayObserverCols()
	rows, err := db.conn.QueryContext(ctx, `SELECT `+gatewayObserverSelect(cols)+`
		FROM observers WHERE downlink_state IS NOT NULL AND downlink_at >= ? ORDER BY downlink_at DESC LIMIT 500`, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		o, err := scanGatewayObserver(rows, cols)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// GatewayScoutsAmong is the ids of the observers among keys (lower-case
// hex: an account's owned nodes, a handful) that have ever reported a
// downlink state, fresh or not. One read of the observers table, a few
// hundred rows at a site's size.
func (db *DB) GatewayScoutsAmong(ctx context.Context, keys map[string]bool) ([]string, error) {
	out := []string{}
	if len(keys) == 0 || !db.hasGateway() {
		return out, nil
	}
	args := make([]interface{}, 0, len(keys))
	for k := range keys {
		args = append(args, k)
	}
	in := strings.TrimSuffix(strings.Repeat("?, ", len(args)), ", ")
	rows, err := db.conn.QueryContext(ctx, `SELECT id FROM observers WHERE downlink_state IS NOT NULL AND lower(id) IN (`+in+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// GatewayPacketSeen reports whether a packet with any of the content hashes
// was heard on air or sent through the gateway before (§9).
func (db *DB) GatewayPacketSeen(ctx context.Context, hashes []string) (bool, error) {
	if len(hashes) == 0 {
		return false, nil
	}
	in := strings.TrimSuffix(strings.Repeat("?, ", len(hashes)), ", ")
	args := make([]interface{}, 0, 2*len(hashes)+1)
	for _, h := range hashes {
		args = append(args, h)
	}
	q := `SELECT (SELECT COUNT(*) FROM transmissions WHERE hash IN (` + in + `))`
	if db.hasGateway() {
		q += ` + (SELECT COUNT(*) FROM gateway_log WHERE packet_hash IN (` + in + `) AND status <> ?)`
		for _, h := range hashes {
			args = append(args, h)
		}
		args = append(args, gateway.StatusRefused)
	}
	var n int
	err := db.conn.QueryRowContext(ctx, q, args...).Scan(&n)
	return n > 0, err
}

// --- results on the WebSocket -----------------------------------------------

// DownlinkResult is the WebSocket message for one command's status change.
// It carries no identity: every browser gets every result. The id is random
// and unguessable, but not secret: the observer and its broker see it too,
// so the browser shows a result only for an id it sent itself.
type DownlinkResult struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

type gatewayResultRow struct {
	seq int64
	DownlinkResult
}

// GatewayResultsSince returns status changes after seq, oldest first. An
// update message's rows are left out: every browser gets what this
// returns, and the update log is the operator's alone (§9). Without the
// update migration there are none, and kind may be missing.
func (db *DB) GatewayResultsSince(ctx context.Context, seq int64, limit int) ([]gatewayResultRow, error) {
	if !db.hasGateway() {
		return nil, nil
	}
	notUpdates := ``
	if db.hasGatewayUpdate() {
		notUpdates = ` AND kind IS NOT '` + gateway.LogKindUpdate + `'`
	}
	rows, err := db.conn.QueryContext(ctx, `SELECT seq, id, status, COALESCE(reason, '') FROM gateway_log
		WHERE seq > ?`+notUpdates+` ORDER BY seq LIMIT ?`, seq, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []gatewayResultRow
	for rows.Next() {
		var r gatewayResultRow
		if err := rows.Scan(&r.seq, &r.ID, &r.Status, &r.Reason); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// GatewayMaxSeq is the newest seq, or 0.
func (db *DB) GatewayMaxSeq(ctx context.Context) (int64, error) {
	if !db.hasGateway() {
		return 0, nil
	}
	var seq sql.NullInt64
	err := db.conn.QueryRowContext(ctx, `SELECT MAX(seq) FROM gateway_log`).Scan(&seq)
	return seq.Int64, err
}

// GatewayReplayFrom is the cursor a starting result poller takes: just
// below the oldest of the newest rows whose last change (made, published
// or its result) is at or after since, in Unix seconds; with none, the
// newest seq. Bounded: it reads the gatewayReplayRows newest rows by seq,
// on the seq index.
func (db *DB) GatewayReplayFrom(ctx context.Context, since int64) (int64, error) {
	if !db.hasGateway() {
		return 0, nil
	}
	var first sql.NullInt64
	err := db.conn.QueryRowContext(ctx, `SELECT MIN(seq) FROM (
		SELECT seq, MAX(created_at, COALESCE(published_at, 0), COALESCE(result_at, 0)) AS at
		FROM gateway_log ORDER BY seq DESC LIMIT ?) WHERE at >= ?`, gatewayReplayRows, since).Scan(&first)
	if err != nil {
		return 0, err
	}
	if first.Valid {
		return first.Int64 - 1, nil
	}
	return db.GatewayMaxSeq(ctx)
}

// On start, the result poller sends again the status changes of the last
// gatewayReplaySeconds, at most gatewayReplayRows of them. A deploy
// restarts the server while a page may wait for a command (a step waits
// up to 20 s), and the ingestor keeps logging its results meanwhile; a
// page that reconnected in time then still gets its command's result.
// Older results are not sent again. A browser shows a result only for an
// id it sent, and a status it already has changes nothing.
const (
	gatewayReplaySeconds = 60
	gatewayReplayRows    = 500
)

// gatewayResultPoller streams gateway_log status changes to the WebSocket.
// It starts gatewayReplaySeconds back (GatewayReplayFrom). now is the
// clock, time.Now when nil.
type gatewayResultPoller struct {
	db      *DB
	hub     *Hub
	cursor  int64
	started bool
	now     func() time.Time
}

// poll broadcasts every change since the last call. Bounded: at most 500
// rows a call; the rest follow on the next tick.
func (p *gatewayResultPoller) poll(ctx context.Context) {
	if !p.started {
		if !p.db.hasGateway() {
			return
		}
		now := time.Now
		if p.now != nil {
			now = p.now
		}
		seq, err := p.db.GatewayReplayFrom(ctx, now().Unix()-gatewayReplaySeconds)
		if err != nil {
			return
		}
		p.cursor, p.started = seq, true
		return
	}
	rows, err := p.db.GatewayResultsSince(ctx, p.cursor, 500)
	if err != nil {
		log.Printf("[gateway] reading results failed: %v", err)
		return
	}
	if len(rows) == 0 {
		// seq is MAX+1 and the prune keeps the row with the highest seq,
		// so the log's MAX only falls below the cursor when the database is
		// put back to an older copy (a rollback); every later change would
		// then be skipped until seq climbed past it. Start over from 0: the
		// rows there now are new (resending an old one is harmless, the
		// browser already has that status).
		seq, err := p.db.GatewayMaxSeq(ctx)
		if err != nil || seq >= p.cursor {
			return
		}
		p.cursor = 0
		if rows, err = p.db.GatewayResultsSince(ctx, 0, 500); err != nil {
			log.Printf("[gateway] reading results failed: %v", err)
			return
		}
	}
	for _, r := range rows {
		p.cursor = r.seq
		p.hub.Broadcast(WSMessage{Type: "downlink_result", Data: r.DownlinkResult})
	}
}

// startGatewayResults polls every interval until stop is closed.
func (s *Server) startGatewayResults(interval time.Duration) (stop func()) {
	p := &gatewayResultPoller{db: s.db, hub: s.hub}
	return runEvery(interval, p.poll)
}

// isRepeater reports whether the node's adverts call it a repeater. The
// gateway reaches repeaters only in phase 1: a room server keeps a guest
// login in flash and answers it in another layout (gateway spec §10).
func (a *accountService) isRepeater(ctx context.Context, pk string) (bool, error) {
	var role sql.NullString
	err := a.db.QueryRowContext(ctx, `SELECT role FROM nodes WHERE public_key = ?`, pk).Scan(&role)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return normalizeRole(role.String) == "repeater", nil
}
