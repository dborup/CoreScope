package main

// Background telemetry, server side (docs/specs/gateway-downlink.md).
//
// A verified owner opts a repeater in (or out) with POST
// /api/gateway/telemetry. The server checks what it can read, then hands
// the request to the ingestor as a queue file in gateway-telemetry-requests;
// the ingestor checks it again, applies it to gateway_telemetry_nodes and
// collects the readings. GET /api/gateway/telemetry/{pubkey} shows the owner
// MeshView's key to grant, the opt-in, how collecting goes and the last
// seven days of readings, and shows everyone else the readings (CoreScope
// is open source, the graphs are public).
// With gateway.telemetry.adminCanHide the instance admin can hide a
// repeater's graphs (/api/admin/gateway/telemetry). The server stays
// read-only: everything here is a read, and its only output is queue files.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

const (
	// gwTelemetryPerHour and gwTelemetryBurst bound opt-in changes per
	// account: one every two minutes on average, five at once. Nothing goes
	// on the air because of one; the bound is on queue and result files.
	gwTelemetryPerHour = 30
	gwTelemetryBurst   = 5
	// gwTelemetryWindow is how far back GET reads readings, and
	// gwTelemetryMaxRows the most rows it reads (the newest win). At the
	// default interval (60 min) a week is ~170 answers.
	gwTelemetryWindow  = 7 * 24 * time.Hour
	gwTelemetryMaxRows = 5000
)

type gatewayTelemetryService struct {
	enabled bool
	gw      *gatewayService // the gate, the clock, the config and the observer rules
	queue   *channelregistry.Queue
	limit   *ipRateLimiter // per account
	// grantLimit bounds a Scout owner's decisions, per account
	// (gateway_scout_grants.go).
	grantLimit *ipRateLimiter
	// switchCursor is where the switch job's next pass reads on from.
	switchCursor telemetrySwitchCursor
}

// gatewayTelemetrySvc returns the service, building it on first use. It is
// on only when the gateway is and gateway.telemetry.enabled is set.
func (s *Server) gatewayTelemetrySvc() *gatewayTelemetryService {
	s.gatewayTelemetryOnce.Do(func() {
		if s.gatewayTelemetry != nil {
			return
		}
		var q *channelregistry.Queue
		if s.db != nil && s.db.path != "" {
			q = channelregistry.NewQueue(gateway.TelemetryQueueDir(s.db.path))
		}
		s.gatewayTelemetry = newGatewayTelemetryService(s.gatewaySvc(), q)
	})
	return s.gatewayTelemetry
}

func newGatewayTelemetryService(g *gatewayService, q *channelregistry.Queue) *gatewayTelemetryService {
	t := &gatewayTelemetryService{gw: g, queue: q}
	t.switchCursor.max = telemetrySwitchMaxRows
	t.enabled = g.enabled && g.cfg.TelemetryRequested() && q != nil
	if g.cfg.TelemetryRequested() && !t.enabled {
		log.Printf("[gateway] WARNING: gateway.telemetry.enabled is set but telemetry stays off: it needs the gateway on")
	}
	t.limit = newKeyedBurstLimiter(gwTelemetryPerHour, time.Hour, gwTelemetryBurst)
	t.limit.now = func() time.Time { return g.now() }
	t.grantLimit = newKeyedBurstLimiter(gwGrantPerHour, time.Hour, gwGrantBurst)
	t.grantLimit.now = func() time.Time { return g.now() }
	return t
}

// GatewayTelemetrySetRequest is the body of POST /api/gateway/telemetry.
// On is required, so a body that lost it never turns collecting off.
type GatewayTelemetrySetRequest struct {
	Target   string `json:"target"`
	Observer string `json:"observer,omitempty"` // required with on; ignored with off
	On       *bool  `json:"on"`
	// Hop is the route's repeaters in between (a chain):
	// the first 2 bytes of each one's key as 4 hex, run together in
	// order from the observer, one to four of them. With on, observer
	// through hop must be one of the routes GET /api/gateway/routes/{pubkey}
	// offers now, unless own. Ignored with off.
	Hop string `json:"hop,omitempty"`
	// Own: with on, observer through hop is the owner's own
	// route (hop "" for direct): taken when it passes ownRouteUsable, not
	// only when offered, and kept apart by the ingestor, so an automatic
	// switch does not lose it. Ignored with off.
	Own bool `json:"own,omitempty"`
	// AutoSwitch: switch the route by itself when this one
	// stops answering. With on it is sent each time (missing reads as off);
	// ignored with off. Without on, it alone changes the choice for a
	// repeater already collected, keeping its route.
	AutoSwitch *bool `json:"autoSwitch,omitempty"`
}

// GatewayTelemetryAccepted answers a queued opt-in with its request id, for
// GET /api/gateway/telemetry/{pubkey}?request=<id>. An on says what the
// shared rule made of the pick: entry runs (the account owns the Scout,
// or its owners approved the repeater) or request (it waits for the
// Scout's owners), and reason shared_limit for an approved pick that
// stands still at the Scout's share of 0. Both are left out elsewhere.
type GatewayTelemetryAccepted struct {
	ID     string `json:"id"`
	Entry  string `json:"entry,omitempty"`
	Reason string `json:"reason,omitempty"`
}

// handleGatewayTelemetrySet serves POST /api/gateway/telemetry: a verified
// owner turns background telemetry on (through an observer) or off for a
// repeater.
func (s *Server) handleGatewayTelemetrySet(w http.ResponseWriter, r *http.Request) {
	t := s.gatewayTelemetrySvc()
	if !t.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	g := t.gw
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
	var body GatewayTelemetrySetRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, gatewayMaxBody), &body); err != nil || (body.On == nil && body.AutoSwitch == nil) {
		writeError(w, http.StatusBadRequest, "expected {target, observer, on} or {target, autoSwitch}")
		return
	}
	// Without on, autoSwitch alone changes the owner's choice
	// for a repeater already collected. Set to false it passes as turning
	// off does; set to true it makes the gateway act, so it needs what on
	// needs from the account: the gateway open to it.
	choiceOnly := body.On == nil
	on := !choiceOnly && *body.On
	switchOn := choiceOnly && *body.AutoSwitch
	// gateway.allowCompanions stops new telemetry only: turning off still
	// works for a verified owner who is not on the list.
	if (on || switchOn) && s.gatewayClosed(w, r, g, sess.claims.AccountID) {
		return
	}
	target := strings.ToLower(gateway.NormalizeKey(body.Target))
	observer := ""
	if on {
		observer = gateway.NormalizeKey(body.Observer)
	}
	if target == "" || (on && observer == "") {
		writeError(w, http.StatusBadRequest, "target, and observer when on, must be 64-character public keys")
		return
	}
	ctx := r.Context()
	aid := sess.claims.AccountID
	owns, err := a.ownsNode(ctx, aid, target, true)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not check the node link")
		return
	}
	if !owns {
		writeGatewayRefusal(w, http.StatusForbidden, gwReasonNotOwner, "only a verified owner of the repeater may change its telemetry")
		return
	}
	now := g.now()
	var accepted GatewayTelemetryAccepted
	// Turning off needs only the owner, as in the ingestor: a node that
	// stopped being a repeater, or an observer that went away, must not keep
	// collecting on.
	if on {
		repeater, err := a.isRepeater(ctx, target)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not read the target")
			return
		}
		// A repeater the site hides is refused as one that is not a repeater
		// is, as commands to it are (gatewayTx); the ingestor checks again
		// and asks no hidden repeater.
		if repeater {
			hidden, err := s.isIdentityHidden(ctx, target)
			if err != nil {
				writeError(w, http.StatusInternalServerError, "could not read the target")
				return
			}
			repeater = !hidden
		}
		if !repeater {
			writeGatewayRefusal(w, http.StatusUnprocessableEntity, gwReasonNotRepeater, "background telemetry reaches repeaters only")
			return
		}
		// Telemetry goes through an observer whose node the account owns,
		// as every command does (§9), or by the shared rule through another
		// owner's Scout: its verified owners approved the repeater (runs),
		// or the pick asks them (request), or it is refused with the rule's
		// reason. Site admins get nothing more here. Turning off needs no
		// such link: a paused owner can always stop it.
		entry, why, err := s.scoutEntry(ctx, aid, observer, target)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not check the observer's link")
			return
		}
		if entry == gateway.EntryRefused {
			writeScoutRefusal(w, why)
			return
		}
		accepted.Entry, accepted.Reason = entryName(entry), why
		obs, found, err := s.db.GatewayObserver(ctx, observer)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not read the observer")
			return
		}
		if !found || !g.usable(obs, now) {
			writeGatewayRefusal(w, http.StatusConflict, gwReasonObserver, "the observer does not offer downlink right now")
			return
		}
	}
	hop := ""
	if on && body.Hop != "" {
		if hop = strings.ToLower(body.Hop); !validChain(hop) {
			writeError(w, http.StatusBadRequest, "hop must be 1 to 4 repeaters' prefixes, 4 hex digits each, run together")
			return
		}
	}
	// The owner's own route passes its own checks; any other
	// route with hops must be offered now.
	own := on && body.Own
	if own {
		usable, err := s.ownRouteUsable(ctx, g, target, observer, hop)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not check the route")
			return
		}
		if !usable {
			writeGatewayRefusal(w, http.StatusUnprocessableEntity, gwReasonHopInvalid, gwOwnRouteRefused)
			return
		}
	} else if hop != "" {
		offered, err := s.routeOffered(ctx, g, target, observer, hop, now)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not work out the routes")
			return
		}
		if !offered {
			writeGatewayRefusal(w, http.StatusUnprocessableEntity, gwReasonHopInvalid, "the observer through that hop is not a route MeshView offers for this repeater now")
			return
		}
	}
	if ok, wait := t.limit.allowKey(aid); !ok {
		setRetryAfter(w, wait)
		writeGatewayRefusal(w, http.StatusTooManyRequests, gwReasonLimit, "too many telemetry changes right now, please try again later")
		return
	}
	id, err := gateway.NewCommandID()
	if err != nil {
		t.limit.refundKey(aid)
		writeError(w, http.StatusInternalServerError, "could not make an id")
		return
	}
	req := gateway.TelemetryRequest{RequestID: id, CreatedAt: now.UnixMilli(), AccountID: aid, Target: target, Observer: observer, On: on, Hop: hop, Own: own}
	if body.AutoSwitch != nil && (on || choiceOnly) {
		auto := *body.AutoSwitch
		req.AutoSwitch = &auto
	}
	if err := req.Validate(); err != nil {
		t.limit.refundKey(aid)
		writeError(w, http.StatusInternalServerError, "could not build the request")
		return
	}
	if err := t.queue.EnqueueValue(id, req, gateway.MaxQueued); err != nil {
		t.limit.refundKey(aid)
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
	accepted.ID = id
	json.NewEncoder(w).Encode(accepted)
}

// --- state ------------------------------------------------------------------

// GatewayTelemetryNodeState is a repeater's opt-in and how collecting goes,
// times in Unix seconds. Every field is null while it is not opted in, and
// a time is null until it first happens.
type GatewayTelemetryNodeState struct {
	// Account is the account that opted the repeater in: the runner leaves
	// its rows out while gateway.allowCompanions closes the gateway to it.
	Account     string  `json:"-"`
	Observer    *string `json:"observer"`
	EnabledAt   *int64  `json:"enabledAt"`
	LastTryAt   *int64  `json:"lastTryAt"`
	LastOkAt    *int64  `json:"lastOkAt"`
	LastFloodAt *int64  `json:"lastFloodAt"`
	PathAt      *int64  `json:"pathAt"`
	LastError   *string `json:"lastError"`
	// Awaiting (the request in flight) and Misses count the requests in a
	// row that got no answer, for the back-off; not sent as such.
	Awaiting int `json:"-"`
	Misses   int `json:"-"`
	// The daily answers (nil until the first), served as Firmware and
	// Neighbours: the firmware version and when GET_OWNER_INFO reported
	// it, and when GET_NEIGHBOURS last answered and how many it hears.
	FirmwareVersion *string `json:"-"`
	FirmwareAt      *int64  `json:"-"`
	NeighboursAt    *int64  `json:"-"`
	NeighboursTotal int     `json:"-"`
	// The clock's last answer, served as Clock: its offset
	// from ours, the forwarding flag, and when it came (nil until then).
	ClockOffset   int64  `json:"-"`
	ForwardingOff bool   `json:"-"`
	ClockAt       *int64 `json:"-"`
	// For the owner's schedule: when the last status answer came, and
	// when each follow-up was last asked (nil until then).
	StatusAt          *int64 `json:"-"`
	SensorsAskedAt    *int64 `json:"-"`
	OwnerAskedAt      *int64 `json:"-"`
	NeighboursAskedAt *int64 `json:"-"`
	ClockAskedAt      *int64 `json:"-"`
	// Hop is the repeater in between as stored (4 lowercase hex), nil for
	// none; served on Via.
	Hop *string `json:"-"`
	// The automatic switch of route: AutoSwitch is the
	// owner's choice, SwitchedAt the last switch (nil before the first; kept
	// when the owner picks a route again). The route switched from, until
	// the owner picks a route again, is served on SwitchedFrom.
	AutoSwitch           bool    `json:"autoSwitch"`
	SwitchedAt           *int64  `json:"switchedAt"`
	SwitchedFromObserver *string `json:"-"`
	SwitchedFromHop      *string `json:"-"`
	// SwitchedFromOwn is whether the route switched from is the owner's
	// own: the same observer and chain as own_observer and
	// own_hops, which an automatic switch leaves as they were.
	SwitchedFromOwn bool `json:"-"`
}

// GatewayTelemetryPoint is one reading: [Unix seconds, value].
type GatewayTelemetryPoint [2]float64

// GatewayTelemetrySeries is one sensor's readings, oldest first.
type GatewayTelemetrySeries struct {
	Name    string                  `json:"name"`
	Channel int                     `json:"channel"`
	Points  []GatewayTelemetryPoint `json:"points"`
}

// GatewayTelemetryFirmware is the firmware version the repeater last
// reported (GET_OWNER_INFO, once a day) and when, in Unix seconds.
type GatewayTelemetryFirmware struct {
	Version string `json:"version"`
	At      int64  `json:"at"`
}

// GatewayTelemetryClock is the repeater's last clock answer
// (ANON_REQ_TYPE_BASIC, once a day): how far its clock was from ours when
// the answer came, in seconds (positive: ahead), whether it said its
// forwarding is off, and when, in Unix seconds. Anyone can ask a repeater
// this with a ping.
type GatewayTelemetryClock struct {
	OffsetSeconds int64 `json:"offsetSeconds"`
	ForwardingOff bool  `json:"forwardingOff"`
	At            int64 `json:"at"`
}

// telemetryClock is the clock the view shows, nil before the first answer.
func telemetryClock(st GatewayTelemetryNodeState) *GatewayTelemetryClock {
	if st.ClockAt == nil {
		return nil
	}
	return &GatewayTelemetryClock{OffsetSeconds: st.ClockOffset, ForwardingOff: st.ForwardingOff, At: *st.ClockAt}
}

// GatewayTelemetryNeighbour is a repeater the repeater hears directly: its
// key prefix (gateway.NeighbourPrefixLen bytes, hex), the known node it
// names when exactly one has it (else null), when the repeater last heard
// it (Unix seconds) and at what SNR (dB).
type GatewayTelemetryNeighbour struct {
	Prefix  string  `json:"prefix"`
	Pubkey  *string `json:"pubkey"`
	Name    *string `json:"name"`
	HeardAt int64   `json:"heardAt"`
	SNR     float64 `json:"snr"`
}

// GatewayTelemetryNeighbours is the repeater's last GET_NEIGHBOURS answer:
// when it came, how many repeaters it hears in all, and the strongest of
// them (at most gateway.NeighboursPerAnswer), strongest first.
type GatewayTelemetryNeighbours struct {
	At    int64                       `json:"at"`
	Total int                         `json:"total"`
	List  []GatewayTelemetryNeighbour `json:"list"`
}

// GatewayTelemetryRequestStatus is a queued opt-in's state: pending while
// the ingestor has not taken it, then its result (applied, or refused with
// a reason), or unknown.
type GatewayTelemetryRequestStatus struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// GatewayTelemetryResponse is GET /api/gateway/telemetry/{pubkey} for a
// verified owner of the repeater.
type GatewayTelemetryResponse struct {
	// Key is MeshView's telemetry public key, "" until the ingestor made
	// one; Grant is the command that gives it read access on the repeater.
	Key     string `json:"key"`
	Grant   string `json:"grant"`
	Enabled bool   `json:"enabled"`
	// Public is whether everyone sees the readings on the node page: not
	// when the admin hid them or the node list hides the node.
	Public bool `json:"public"`
	GatewayTelemetryNodeState
	// IntervalMinutes is how often the repeater is asked now: the back-off
	// interval while BackedOff (its last requests got no answer).
	IntervalMinutes int  `json:"intervalMinutes"`
	BackedOff       bool `json:"backedOff"`
	// Paused is why the runner does not ask the opted-in repeater now, by
	// the shared rule (telemetryPaused): observer_not_owned, sharing_off,
	// awaiting_approval, not_approved, scout_closed or shared_limit; the
	// row waits, and is asked again once allowed; else null. The account's
	// gatewayClosed tells the other pause.
	Paused *string `json:"paused"`
	// Schedule is the settings and when the next turn and each follow-up
	// are due.
	Schedule   GatewayTelemetryOwnerSchedule `json:"schedule"`
	Series     []GatewayTelemetrySeries      `json:"series"`
	Firmware   *GatewayTelemetryFirmware     `json:"firmware"`
	Neighbours *GatewayTelemetryNeighbours   `json:"neighbours"`
	Clock      *GatewayTelemetryClock        `json:"clock"`
	Via        *GatewayTelemetryVia          `json:"via"`
	// SwitchedFrom is the route MeshView switched from by itself,
	// shaped as Via, until the owner picks a route again; else null.
	SwitchedFrom *GatewayTelemetryVia           `json:"switchedFrom"`
	Request      *GatewayTelemetryRequestStatus `json:"request,omitempty"`
}

// GatewayTelemetryPublic is GET /api/gateway/telemetry/{pubkey} for anyone
// else: the readings, how often they come, when the next turn is due and
// the observer they are asked through now (Via); nothing else of the
// owner's set-up: not MeshView's key, the grant, the opt-in's other times
// or its errors. A repeater whose readings are not public reads as one
// never collected, with no Via and no next turn.
type GatewayTelemetryPublic struct {
	Enabled         bool                           `json:"enabled"`
	IntervalMinutes int                            `json:"intervalMinutes"`
	BackedOff       bool                           `json:"backedOff"`
	Schedule        GatewayTelemetryPublicSchedule `json:"schedule"`
	LastOkAt        *int64                         `json:"lastOkAt"`
	Series          []GatewayTelemetrySeries       `json:"series"`
	Firmware        *GatewayTelemetryFirmware      `json:"firmware"`
	Neighbours      *GatewayTelemetryNeighbours    `json:"neighbours"`
	Clock           *GatewayTelemetryClock         `json:"clock"`
	Via             *GatewayTelemetryVia           `json:"via"`
}

// GatewayTelemetryVia is the observer the repeater is asked through now, its
// Scout, on both answers. It is null while the repeater
// is not collected (no opt-in row, so no observer): a reading does not record
// its observer, so no earlier one can be named. ID is its id as its observers
// row spells it (the MQTT topic's case), so #/observers/{id} finds it; "" when
// it has no row, and the page then shows no link. Key is the opt-in row's
// observer as stored (64 hex, upper case), for the short label. Name is ""
// when it has none. The observer is named whether or not an identity rule
// (identityHidden) would hide it.
type GatewayTelemetryVia struct {
	ID   string `json:"id"`
	Key  string `json:"key"`
	Name string `json:"name"`
	// Hops is the repeaters in between (a chain), in
	// order from the observer; an empty list, never null, when the
	// repeater is asked directly.
	Hops []GatewayTelemetryHop `json:"hops"`
	// Own is set on SwitchedFrom only: the route switched from is the one
	// the owner built, so Go back picks it as an own route.
	Own bool `json:"own,omitempty"`
}

// GatewayTelemetryHop is a repeater in between: its prefix as the packets
// carry it (4 lowercase hex), and the one repeater MeshView knows by it, its
// key and name; both "" when MeshView knows none or more than one, or the
// node list hides it.
type GatewayTelemetryHop struct {
	Prefix string `json:"prefix"`
	Pubkey string `json:"pubkey"`
	Name   string `json:"name"`
}

// GatewayTelemetrySchedule is how often MeshView asks a repeater that
// answers, and the limits it asks within, from the instance's settings:
// the same for every repeater, so it says nothing of an owner's set-up.
// TurnMinutes is the time between two turns (intervalMinutes); each turn
// asks the status, and after an answered turn the follow-ups go one a tick:
// the sensors every SensorsHours (0 with the status off, when each turn asks
// the sensors), the firmware, the neighbours and the clock every
// DailyHours. After BackoffAfter unanswered requests in a row a repeater is
// asked every BackoffHours until it answers. Through one observer at most
// ObserverPerHour commands an hour go, SpacingSeconds apart at least, and
// the runner looks every TickSeconds.
type GatewayTelemetrySchedule struct {
	TurnMinutes     int `json:"turnMinutes"`
	SensorsHours    int `json:"sensorsHours"`
	DailyHours      int `json:"dailyHours"`
	BackoffAfter    int `json:"backoffAfter"`
	BackoffHours    int `json:"backoffHours"`
	ObserverPerHour int `json:"observerPerHour"`
	SpacingSeconds  int `json:"spacingSeconds"`
	TickSeconds     int `json:"tickSeconds"`
}

// GatewayTelemetryPublicSchedule is the schedule as everyone sees it: the
// settings, and for a collected repeater when its next turn is due (NextAt,
// Unix seconds, an estimate: the last turn plus the interval in force; null
// before the first turn, while it is not collected, while its readings are
// not public and while the runner does not ask it: telemetryPaused). The
// owner's (ownerSchedule) is null as well while the identity rule hides the
// repeater, which the runner skips.
type GatewayTelemetryPublicSchedule struct {
	GatewayTelemetrySchedule
	NextAt *int64 `json:"nextAt"`
}

// GatewayTelemetryOwnerSchedule is the schedule as the owner sees it: the
// settings, and for an opted-in repeater when its next turn is due
// (NextAt, Unix seconds; null before the first turn and while it is not
// opted in), the requests in a row that got no answer, and its follow-ups
// in the order the runner asks them (an empty list while it is not opted
// in, never null). The times are estimates: a due request goes on the
// first tick at or after its time that the budget allows.
type GatewayTelemetryOwnerSchedule struct {
	GatewayTelemetrySchedule
	NextAt     *int64                     `json:"nextAt"`
	Unanswered int                        `json:"unanswered"`
	FollowUps  []GatewayTelemetryFollowUp `json:"followUps"`
}

// GatewayTelemetryFollowUp is one follow-up: sensors, firmware,
// neighbours or clock, how often it is asked, when it was last asked and
// when it goes next (both null until there is one; NextAt at or before now
// means it goes on the next tick after an answered turn).
type GatewayTelemetryFollowUp struct {
	Kind       string `json:"kind"`
	EveryHours int    `json:"everyHours"`
	LastAt     *int64 `json:"lastAt"`
	NextAt     *int64 `json:"nextAt"`
}

// handleGatewayTelemetry serves GET /api/gateway/telemetry/{pubkey}: the
// full state to a verified owner of the repeater, the public readings to
// everyone else, signed in or not. A queued request's result
// (?request=<id>) is the owner's only.
func (s *Server) handleGatewayTelemetry(w http.ResponseWriter, r *http.Request) {
	t := s.gatewayTelemetrySvc()
	if !t.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	noStore(w)
	pk := strings.ToLower(gateway.NormalizeKey(mux.Vars(r)["pubkey"]))
	if pk == "" {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return
	}
	reqID := strings.ToLower(r.URL.Query().Get("request"))
	if reqID != "" && !gateway.ValidCommandID(reqID) {
		writeError(w, http.StatusBadRequest, "request must be a 32-character request id")
		return
	}
	ctx := r.Context()
	owns, signedIn, err := s.telemetryOwner(w, r, pk)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not check the node link")
		return
	}
	if !owns && reqID != "" {
		if !signedIn {
			writeError(w, http.StatusUnauthorized, "not signed in")
			return
		}
		writeGatewayRefusal(w, http.StatusForbidden, gwReasonNotOwner, "only a verified owner of the repeater may follow its telemetry changes")
		return
	}
	if !owns {
		pub, err := t.public(ctx, s, pk)
		if err != nil {
			log.Printf("[gateway] reading public telemetry failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the telemetry")
			return
		}
		writeJSON(w, pub)
		return
	}
	resp, err := t.state(ctx, s, pk)
	if err == nil {
		s.hideHops(resp.Via)
		s.hideHops(resp.SwitchedFrom)
		resp.Public, err = s.telemetryShownPublicly(ctx, pk)
	}
	if err == nil {
		resp.Firmware, resp.Neighbours, err = s.telemetryDaily(ctx, pk, resp.GatewayTelemetryNodeState)
		resp.Clock = telemetryClock(resp.GatewayTelemetryNodeState)
	}
	if err != nil {
		log.Printf("[gateway] reading telemetry failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the telemetry")
		return
	}
	if reqID != "" {
		st, err := t.requestStatus(reqID)
		if err != nil {
			log.Printf("[gateway] reading telemetry request %s failed: %v", reqID, err)
			writeError(w, http.StatusInternalServerError, "could not read the request")
			return
		}
		resp.Request = &st
	}
	writeJSON(w, resp)
}

// state reads the key, the repeater's opt-in, the observer it is asked
// through and its readings of the last gwTelemetryWindow: four indexed reads.
func (t *gatewayTelemetryService) state(ctx context.Context, s *Server, pk string) (GatewayTelemetryResponse, error) {
	db := s.db
	resp := GatewayTelemetryResponse{
		IntervalMinutes: int(t.gw.cfg.TelemetryInterval() / time.Minute),
		Series:          []GatewayTelemetrySeries{},
	}
	key, err := db.GatewayTelemetryKey(ctx)
	if err != nil {
		return resp, err
	}
	if key != "" {
		resp.Key, resp.Grant = key, "setperm "+key+" 1"
	}
	if resp.GatewayTelemetryNodeState, resp.Enabled, err = db.GatewayTelemetryNode(ctx, pk); err != nil {
		return resp, err
	}
	asked := false
	if resp.Enabled {
		resp.IntervalMinutes, resp.BackedOff = t.every(resp.GatewayTelemetryNodeState)
		paused, err := s.telemetryPaused(ctx, resp.Account, derefString(resp.Observer), pk)
		if err != nil {
			return resp, err
		}
		asked = paused == ""
		if paused != "" && paused != telemetryPausedClosed {
			resp.Paused = &paused
		}
		// Nor does the runner ask a repeater the identity rule hides: it
		// skips it and keeps its row (one names lookup, owner only).
		if asked {
			hidden, err := s.isIdentityHidden(ctx, pk)
			if err != nil {
				return resp, err
			}
			asked = !hidden
		}
	}
	resp.Schedule = t.ownerSchedule(resp.GatewayTelemetryNodeState, resp.Enabled, asked)
	if resp.Via, err = db.telemetryVia(ctx, resp.GatewayTelemetryNodeState, resp.Enabled); err != nil {
		return resp, err
	}
	if from := resp.SwitchedFromObserver; from != nil {
		if resp.SwitchedFrom, err = db.telemetryRoute(ctx, *from, resp.SwitchedFromHop); err != nil {
			return resp, err
		}
		if resp.SwitchedFrom != nil {
			resp.SwitchedFrom.Own = resp.SwitchedFromOwn
		}
	}
	now := t.gw.now()
	resp.Series, err = db.GatewayTelemetrySeries(ctx, pk, now.Add(-gwTelemetryWindow).Unix(), now.Unix(), gwTelemetryMaxRows)
	return resp, err
}

// public reads what everyone may see of a repeater's telemetry.
func (t *gatewayTelemetryService) public(ctx context.Context, s *Server, pk string) (GatewayTelemetryPublic, error) {
	out := GatewayTelemetryPublic{
		IntervalMinutes: int(t.gw.cfg.TelemetryInterval() / time.Minute),
		Schedule:        GatewayTelemetryPublicSchedule{GatewayTelemetrySchedule: t.schedule()},
		Series:          []GatewayTelemetrySeries{},
	}
	shown, err := s.telemetryShownPublicly(ctx, pk)
	if err != nil || !shown {
		return out, err
	}
	st, enabled, err := s.db.GatewayTelemetryNode(ctx, pk)
	if err != nil {
		return out, err
	}
	out.Enabled, out.LastOkAt = enabled, st.LastOkAt
	if enabled {
		out.IntervalMinutes, out.BackedOff = t.every(st)
		paused, err := s.telemetryPaused(ctx, st.Account, derefString(st.Observer), pk)
		if err != nil {
			return out, err
		}
		if paused == "" {
			next, _ := t.nextTurn(st)
			out.Schedule.NextAt = positiveInt64Ptr(next)
		}
	}
	if out.Via, err = s.db.telemetryVia(ctx, st, enabled); err != nil {
		return out, err
	}
	// A row never allowed through its Scout names no observer to the
	// public: it waits on a request, or was declined (the grants' filter).
	if out.Via != nil {
		hidden, err := s.db.telemetryRowHiddenPublicly(ctx, pk)
		if err != nil {
			return out, err
		}
		if hidden {
			out.Via = nil
		}
	}
	s.hideHops(out.Via)
	if out.Firmware, out.Neighbours, err = s.telemetryDaily(ctx, pk, st); err != nil {
		return out, err
	}
	out.Clock = telemetryClock(st)
	now := t.gw.now()
	out.Series, err = s.db.GatewayTelemetrySeries(ctx, pk, now.Add(-gwTelemetryWindow).Unix(), now.Unix(), gwTelemetryMaxRows)
	return out, err
}

// every is how often the repeater is asked now, in minutes, and whether
// that is the back-off. The request in flight counts as unanswered only
// once its answer window has passed: until then its answer can still come.
func (t *gatewayTelemetryService) every(st GatewayTelemetryNodeState) (int, bool) {
	d, backedOff := t.gw.cfg.TelemetryEvery(t.unanswered(st.Awaiting, st.Misses, st.LastTryAt))
	return int(d / time.Minute), backedOff
}

// schedule is the instance's telemetry settings as everyone sees them.
func (t *gatewayTelemetryService) schedule() GatewayTelemetrySchedule {
	c := t.gw.cfg
	l := c.TelemetryLimits()
	s := GatewayTelemetrySchedule{
		TurnMinutes:     int(c.TelemetryInterval() / time.Minute),
		DailyHours:      int(c.TelemetryDailyEvery() / time.Hour),
		BackoffAfter:    l.BackoffAfter,
		BackoffHours:    int(l.BackoffInterval / time.Hour),
		ObserverPerHour: l.ObserverPerHour,
		SpacingSeconds:  int(t.gw.limits.ObserverSpacing / time.Second),
		TickSeconds:     int(gateway.TelemetryRunTick / time.Second),
	}
	if c.TelemetryStatus() {
		s.SensorsHours = int(c.TelemetrySensorsEvery() / time.Hour)
	}
	return s
}

// ownerSchedule adds to the settings, for an opted-in repeater, when its
// next turn and its follow-ups are due, by the runner's own rules
// (gateway.TelemetryNextTurnAt, gateway.TelemetryFollowUpNext). The turn
// counts as answered by a status answer with the status on, by any answer
// with it off, as the runner's followUpDue has it. A repeater the runner
// does not ask (asked false, telemetryPaused) has no next times: null, not
// a time long past.
func (t *gatewayTelemetryService) ownerSchedule(st GatewayTelemetryNodeState, enabled, asked bool) GatewayTelemetryOwnerSchedule {
	out := GatewayTelemetryOwnerSchedule{GatewayTelemetrySchedule: t.schedule(), FollowUps: []GatewayTelemetryFollowUp{}}
	if !enabled {
		return out
	}
	nextTurn, unanswered := t.nextTurn(st)
	out.Unanswered, out.NextAt = unanswered, positiveInt64Ptr(nextTurn)
	lastTry, answeredAt := derefInt64(st.LastTryAt), derefInt64(st.LastOkAt)
	status := t.gw.cfg.TelemetryStatus()
	if status {
		answeredAt = derefInt64(st.StatusAt)
	}
	answered := lastTry > 0 && answeredAt >= lastTry
	interval := t.gw.cfg.TelemetryInterval()
	add := func(kind string, at *int64, every time.Duration) {
		next := gateway.TelemetryFollowUpNext(derefInt64(at), lastTry, nextTurn, answered, every, interval)
		out.FollowUps = append(out.FollowUps, GatewayTelemetryFollowUp{Kind: kind, EveryHours: int(every / time.Hour), LastAt: at, NextAt: positiveInt64Ptr(next)})
	}
	if status {
		add("sensors", st.SensorsAskedAt, t.gw.cfg.TelemetrySensorsEvery())
	}
	daily := t.gw.cfg.TelemetryDailyEvery()
	add("firmware", st.OwnerAskedAt, daily)
	add("neighbours", st.NeighboursAskedAt, daily)
	add("clock", st.ClockAskedAt, daily)
	if !asked {
		out.NextAt = nil
		for i := range out.FollowUps {
			out.FollowUps[i].NextAt = nil
		}
	}
	return out
}

// telemetryPausedClosed is telemetryPaused's reason while
// gateway.allowCompanions closes the gateway to the account.
const telemetryPausedClosed = "gateway_closed"

// telemetryPaused reports why the runner leaves out the row account aid
// opted in through observer for target, by the shared rule its loadNodes
// goes by (gateway.ScoutAccess): "" while it asks it;
// telemetryPausedClosed while gateway.allowCompanions closes the gateway
// to the account; else the rule's reason: observer_not_owned,
// sharing_off, awaiting_approval, not_approved, scout_closed or
// shared_limit (the Scout's share for others at 0). Such a row stays, and
// is asked again once allowed. One statement of keyed lookups
// (gateway.ScoutRead.Access), and one read by account_identities' while
// the list is set.
func (s *Server) telemetryPaused(ctx context.Context, aid, observer, target string) (string, error) {
	if closed, err := s.gatewayClosedTo(ctx, s.gatewayTelemetrySvc().gw, aid); err != nil || closed {
		return telemetryPausedClosed, err
	}
	a, err := s.scoutAccess(ctx, aid, observer, target)
	if err != nil {
		return gateway.ReasonObserverNotOwned, err
	}
	_, why := a.Runs()
	return why, nil
}

// nextTurn is when an opted-in repeater's next turn is due, by the
// runner's rule at the interval in force (gateway.TelemetryNextTurnAt; 0
// before the first turn), and the requests in a row that got no answer.
func (t *gatewayTelemetryService) nextTurn(st GatewayTelemetryNodeState) (int64, int) {
	unanswered := t.unanswered(st.Awaiting, st.Misses, st.LastTryAt)
	every, _ := t.gw.cfg.TelemetryEvery(unanswered)
	return gateway.TelemetryNextTurnAt(derefInt64(st.LastTryAt), every), unanswered
}

func derefInt64(p *int64) int64 {
	if p == nil {
		return 0
	}
	return *p
}

func positiveInt64Ptr(v int64) *int64 {
	if v <= 0 {
		return nil
	}
	return &v
}

// unanswered is the requests in a row that got no answer: the misses, and
// the one in flight (awaiting) only once its answer window has passed,
// since its answer can still come until then. The back-off the page shows
// and the automatic switch of route both count so.
func (t *gatewayTelemetryService) unanswered(awaiting, misses int, lastTryAt *int64) int {
	if awaiting > 0 && (lastTryAt == nil || gateway.TelemetryAnswerOver(*lastTryAt, t.gw.now().Unix())) {
		return misses + awaiting
	}
	return misses
}

// telemetryShownPublicly is false for a repeater the admin hid
// (sqlTelemetryAdminHidden), and for a hidden identity: the rule the node
// page's other per-node views use (isIdentityHidden: the node and observer
// blacklists, and a hidden-name prefix on its node, inactive-node or
// observer name). nodeDetailTelemetry applies the same two halves through
// the same two pieces, and the Scout's list (telemetryScoutList)
// applies them in bulk (sqlTelemetryAdminHiddenOf, then
// identityHidden with one hiddenIdentityNames lookup), so neither has a
// second copy.
func (s *Server) telemetryShownPublicly(ctx context.Context, pk string) (bool, error) {
	hidden, err := s.db.GatewayTelemetryHidden(ctx, pk)
	if err != nil || hidden {
		return false, err
	}
	idHidden, err := s.isIdentityHidden(ctx, pk)
	if err != nil {
		return false, err
	}
	return !idHidden, nil
}

// sqlTelemetryAdminHiddenOf is the admin's hide of the readings of the
// repeater whose key is the SQL expression pk
// (gateway.telemetry.adminCanHide), one seek on gateway_telemetry_hidden's
// primary key: the one copy of that half of telemetryShownPublicly's rule.
// GatewayTelemetryHidden and sqlNodeDetailTelemetry read it for one key
// (sqlTelemetryAdminHidden), the Scout's list for each of its rows
// (sqlGatewayTelemetryObserverRepeaters).
func sqlTelemetryAdminHiddenOf(pk string) string {
	return `EXISTS (SELECT 1 FROM gateway_telemetry_hidden WHERE pubkey = ` + pk + `)`
}

// sqlTelemetryAdminHidden is sqlTelemetryAdminHiddenOf for one key, bound as ?1.
var sqlTelemetryAdminHidden = sqlTelemetryAdminHiddenOf("?1")

// sqlNodeDetailTelemetry is nodeDetailTelemetry's statement: the repeater
// has readings kept, and the admin has not hidden them. Readings kept is a
// series row: the ingestor removes a series with neither readings nor day
// rows left (sqlTelemetryPruneSeries), and the period GET answers 404 for a
// repeater without one (GatewayTelemetryHistory), so a repeater opted in
// with no reading yet is false. Opted in now or out does not matter
// once readings are kept. Two indexed seeks: the series by its UNIQUE
// (pubkey, name, channel) index, the hide by its primary key
// (TestNodeDetailTelemetry_QueryPlan).
var sqlNodeDetailTelemetry = `SELECT EXISTS (SELECT 1 FROM gateway_telemetry_series WHERE pubkey = ?1) AND NOT ` + sqlTelemetryAdminHidden

// nodeDetailTelemetry is node detail's telemetry field:
// whether the public would see readings in the node's Telemetry
// view, telemetryShownPublicly's rule plus "collected". It is called only
// for a node whose identity the handler's own isIdentityHidden check shows
// (the rule's identity half, so no second names lookup); the rest is one
// statement, sqlNodeDetailTelemetry. No cache: an opt-in, an admin's hide
// and the last reading pruned show in the next answer. False, with nothing
// read, while gatewayTelemetry is off or before the ingestor's migration.
func (s *Server) nodeDetailTelemetry(ctx context.Context, pk string) (bool, error) {
	if !s.gatewayTelemetrySvc().enabled || !s.db.hasGatewayTelemetry() {
		return false, nil
	}
	var shown bool
	err := s.db.conn.QueryRowContext(ctx, sqlNodeDetailTelemetry, strings.ToLower(pk)).Scan(&shown)
	return shown && err == nil, err
}

// telemetryDaily is what the repeater's daily answers show: the firmware
// version, and the neighbours of its last GET_NEIGHBOURS answer without
// the hidden ones. A neighbour is hidden by the rule the repeater itself
// is (identityHidden, with every name hiddenIdentityNames reads), as in
// the node page's other neighbour lists; a prefix two known nodes share is
// left out when either is hidden. Two indexed reads at most.
func (s *Server) telemetryDaily(ctx context.Context, pk string, st GatewayTelemetryNodeState) (*GatewayTelemetryFirmware, *GatewayTelemetryNeighbours, error) {
	var fw *GatewayTelemetryFirmware
	if st.FirmwareVersion != nil && st.FirmwareAt != nil {
		fw = &GatewayTelemetryFirmware{Version: *st.FirmwareVersion, At: *st.FirmwareAt}
	}
	if st.NeighboursAt == nil {
		return fw, nil, nil
	}
	rows, err := s.db.GatewayTelemetryNeighbours(ctx, pk)
	if err != nil {
		return nil, nil, err
	}
	var keys []string
	for _, r := range rows {
		for _, c := range r.known {
			keys = append(keys, c.pubkey)
		}
	}
	names, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return nil, nil, err
	}
	nb := &GatewayTelemetryNeighbours{At: *st.NeighboursAt, Total: st.NeighboursTotal, List: []GatewayTelemetryNeighbour{}}
	for _, r := range rows {
		hidden := false
		for _, c := range r.known {
			hidden = hidden || identityHidden(s.cfg, c.pubkey, append(names[c.pubkey], c.name)...)
		}
		if hidden {
			continue
		}
		n := GatewayTelemetryNeighbour{Prefix: r.prefix, HeardAt: *st.NeighboursAt - r.heardSecs, SNR: r.snr}
		if len(r.known) == 1 {
			c := r.known[0]
			n.Pubkey = &c.pubkey
			if c.name != "" {
				n.Name = &c.name
			}
		}
		nb.List = append(nb.List, n)
	}
	return fw, nb, nil
}

// requestStatus reads a queued opt-in's state from the queue.
func (t *gatewayTelemetryService) requestStatus(id string) (GatewayTelemetryRequestStatus, error) {
	status, reason, err := gatewayQueueStatus(t.queue, id)
	if err != nil {
		return GatewayTelemetryRequestStatus{}, err
	}
	return GatewayTelemetryRequestStatus{ID: id, Status: status, Reason: reason}, nil
}

// Request statuses the server adds to the ingestor's: still queued, and
// no such request (never made, or its result was pruned).
const (
	gwRequestPending = "pending"
	gwRequestUnknown = "unknown"
)

// gatewayQueueStatus reads request id's state from one of the gateway's
// queues: the ingestor's result (gateway.QueueResult), pending while the
// request waits, or unknown. A nil queue (no database) knows no request.
func gatewayQueueStatus(q *channelregistry.Queue, id string) (status, reason string, err error) {
	if q == nil {
		return gwRequestUnknown, "", nil
	}
	var res gateway.QueueResult
	queued, err := q.LookupValue(id, &res)
	switch {
	case errors.Is(err, channelregistry.ErrUnknownRequest):
		return gwRequestUnknown, "", nil
	case err != nil:
		return "", "", err
	case queued:
		return gwRequestPending, "", nil
	}
	return res.Status, res.Reason, nil
}

// --- the admin's view ------------------------------------------------------

// gwReasonHidingOff: gateway.telemetry.adminCanHide is off, so nothing new
// can be hidden (what was hidden can still be shown again).
const gwReasonHidingOff = "hiding_off"

// gwTelemetryAdminMax bounds the admin's list.
const gwTelemetryAdminMax = 1000

// GatewayTelemetryAdminNode is one repeater in the admin's list: opted in
// now, or hidden earlier.
type GatewayTelemetryAdminNode struct {
	Pubkey   string `json:"pubkey"`
	Name     string `json:"name"`
	Enabled  bool   `json:"enabled"`
	LastOkAt *int64 `json:"lastOkAt"`
	Hidden   bool   `json:"hidden"`
}

// GatewayTelemetryAdminResponse is GET /api/admin/gateway/telemetry.
type GatewayTelemetryAdminResponse struct {
	CanHide bool                           `json:"canHide"`
	Nodes   []GatewayTelemetryAdminNode    `json:"nodes"`
	Request *GatewayTelemetryRequestStatus `json:"request,omitempty"`
}

// GatewayTelemetryVisibilityRequest is the body of POST
// /api/admin/gateway/telemetry/{pubkey}/visibility.
type GatewayTelemetryVisibilityRequest struct {
	Hidden *bool `json:"hidden"`
}

// handleAdminGatewayTelemetry serves GET /api/admin/gateway/telemetry
// (requireAPIKey): the collected and hidden repeaters, whether hiding is on,
// and a queued visibility change's result (?request=<id>).
func (s *Server) handleAdminGatewayTelemetry(w http.ResponseWriter, r *http.Request) {
	t := s.gatewayTelemetrySvc()
	if !t.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	noStore(w)
	reqID := strings.ToLower(r.URL.Query().Get("request"))
	if reqID != "" && !gateway.ValidCommandID(reqID) {
		writeError(w, http.StatusBadRequest, "request must be a 32-character request id")
		return
	}
	nodes, err := s.db.GatewayTelemetryAdminNodes(r.Context(), gwTelemetryAdminMax)
	if err != nil {
		log.Printf("[gateway] reading the telemetry list failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the telemetry")
		return
	}
	resp := GatewayTelemetryAdminResponse{CanHide: t.gw.cfg.TelemetryAdminCanHide(), Nodes: nodes}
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

// handleAdminGatewayTelemetryVisibility serves POST
// /api/admin/gateway/telemetry/{pubkey}/visibility {hidden} (requireAPIKey):
// the admin hides a repeater's graphs from the public, or shows them again.
// Hiding needs gateway.telemetry.adminCanHide; showing again does not, so
// switching the option off never locks a hide in. The ingestor applies it.
func (s *Server) handleAdminGatewayTelemetryVisibility(w http.ResponseWriter, r *http.Request) {
	t := s.gatewayTelemetrySvc()
	if !t.enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	noStore(w)
	pk := strings.ToLower(gateway.NormalizeKey(mux.Vars(r)["pubkey"]))
	var body GatewayTelemetryVisibilityRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, gatewayMaxBody), &body); err != nil || body.Hidden == nil || pk == "" {
		writeError(w, http.StatusBadRequest, "expected a repeater's public key and {hidden}")
		return
	}
	hide := *body.Hidden
	if hide && !t.gw.cfg.TelemetryAdminCanHide() {
		writeGatewayRefusal(w, http.StatusForbidden, gwReasonHidingOff, "hiding graphs is off on this server (gateway.telemetry.adminCanHide)")
		return
	}
	id, err := gateway.NewCommandID()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not make an id")
		return
	}
	req := gateway.TelemetryRequest{RequestID: id, CreatedAt: t.gw.now().UnixMilli(), Target: pk, Hide: &hide}
	if err := req.Validate(); err != nil {
		writeError(w, http.StatusInternalServerError, "could not build the request")
		return
	}
	if err := t.queue.EnqueueValue(id, req, gateway.MaxQueued); err != nil {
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

// --- database reads ---------------------------------------------------------

// GatewayTelemetryHidden reports whether the admin hid the repeater's
// graphs from the public.
func (db *DB) GatewayTelemetryHidden(ctx context.Context, pk string) (bool, error) {
	if !db.hasGatewayTelemetry() {
		return false, nil
	}
	var hidden bool
	err := db.conn.QueryRowContext(ctx, `SELECT `+sqlTelemetryAdminHidden, pk).Scan(&hidden)
	return hidden && err == nil, err
}

// GatewayTelemetryAdminNodes lists the opted-in and the hidden repeaters,
// by name, at most limit.
func (db *DB) GatewayTelemetryAdminNodes(ctx context.Context, limit int) ([]GatewayTelemetryAdminNode, error) {
	out := []GatewayTelemetryAdminNode{}
	if !db.hasGatewayTelemetry() {
		return out, nil
	}
	rows, err := db.conn.QueryContext(ctx, `SELECT k.pubkey, COALESCE(n.name, ''), t.pubkey IS NOT NULL, t.last_ok_at, h.pubkey IS NOT NULL
		FROM (SELECT pubkey FROM gateway_telemetry_nodes UNION SELECT pubkey FROM gateway_telemetry_hidden) k
		LEFT JOIN gateway_telemetry_nodes t ON t.pubkey = k.pubkey
		LEFT JOIN gateway_telemetry_hidden h ON h.pubkey = k.pubkey
		LEFT JOIN nodes n ON n.public_key = k.pubkey
		ORDER BY COALESCE(n.name, '') COLLATE NOCASE, k.pubkey LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var a GatewayTelemetryAdminNode
		var lastOK sql.NullInt64
		if err := rows.Scan(&a.Pubkey, &a.Name, &a.Enabled, &lastOK, &a.Hidden); err != nil {
			return nil, err
		}
		a.LastOkAt = nullInt64Ptr(lastOK)
		out = append(out, a)
	}
	return out, rows.Err()
}

// GatewayTelemetryKey is MeshView's telemetry public key in lowercase hex,
// or "" while the ingestor has not stored one (or stored something else).
func (db *DB) GatewayTelemetryKey(ctx context.Context) (string, error) {
	if !db.hasGatewayTelemetry() {
		return "", nil
	}
	var key string
	err := db.conn.QueryRowContext(ctx, `SELECT pubkey FROM gateway_telemetry_key WHERE id = 1`).Scan(&key)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return strings.ToLower(gateway.NormalizeKey(key)), nil
}

// GatewayTelemetryNode reads one repeater's opt-in; found is false when it
// is not opted in.
func (db *DB) GatewayTelemetryNode(ctx context.Context, pk string) (GatewayTelemetryNodeState, bool, error) {
	var st GatewayTelemetryNodeState
	if !db.hasGatewayTelemetry() {
		return st, false, nil
	}
	var (
		observer                            string
		enabledAt                           int64
		lastTry, lastOK, lastFlood, pathAt  sql.NullInt64
		lastErr, firmware                   sql.NullString
		firmwareAt, neighboursAt            sql.NullInt64
		neighboursTotal                     sql.NullInt64
		clockOffset, forwardingOff, clockAt sql.NullInt64
		statusAt, sensorsAt, ownerAt        sql.NullInt64
		neighboursAsked, clockAsked         sql.NullInt64
		hop                                 sql.NullString
		switchedAt                          sql.NullInt64
		fromObserver, fromHop               sql.NullString
		ownObserver, ownHops                sql.NullString
	)
	err := db.conn.QueryRowContext(ctx, `SELECT observer, enabled_at, last_try_at, last_ok_at, last_flood_at, path_at, last_error,
		awaiting, misses, firmware, firmware_at, neighbours_answer_at, neighbours_total, clock_offset, forwarding_off, clock_answer_at, hop,
		auto_switch, switched_at, switched_from_observer, switched_from_hop, own_observer, own_hops,
		last_status_at, sensors_at, owner_at, neighbours_at, clock_at, account_id
		FROM gateway_telemetry_nodes WHERE pubkey = ?`, pk).Scan(&observer, &enabledAt, &lastTry, &lastOK, &lastFlood,
		&pathAt, &lastErr, &st.Awaiting, &st.Misses, &firmware, &firmwareAt, &neighboursAt, &neighboursTotal,
		&clockOffset, &forwardingOff, &clockAt, &hop, &st.AutoSwitch, &switchedAt, &fromObserver, &fromHop, &ownObserver, &ownHops,
		&statusAt, &sensorsAt, &ownerAt, &neighboursAsked, &clockAsked, &st.Account)
	if errors.Is(err, sql.ErrNoRows) {
		return st, false, nil
	}
	if err != nil {
		return st, false, err
	}
	st.Observer, st.EnabledAt = &observer, &enabledAt
	st.LastTryAt, st.LastOkAt, st.LastFloodAt, st.PathAt = nullInt64Ptr(lastTry), nullInt64Ptr(lastOK), nullInt64Ptr(lastFlood), nullInt64Ptr(pathAt)
	if lastErr.Valid {
		st.LastError = &lastErr.String
	}
	if firmware.Valid {
		st.FirmwareVersion = &firmware.String
	}
	st.FirmwareAt, st.NeighboursAt, st.NeighboursTotal = nullInt64Ptr(firmwareAt), nullInt64Ptr(neighboursAt), int(neighboursTotal.Int64)
	st.ClockOffset, st.ForwardingOff, st.ClockAt = clockOffset.Int64, forwardingOff.Int64 != 0, nullInt64Ptr(clockAt)
	if hop.Valid {
		st.Hop = &hop.String
	}
	st.SwitchedAt = nullInt64Ptr(switchedAt)
	st.StatusAt, st.SensorsAskedAt, st.OwnerAskedAt = nullInt64Ptr(statusAt), nullInt64Ptr(sensorsAt), nullInt64Ptr(ownerAt)
	st.NeighboursAskedAt, st.ClockAskedAt = nullInt64Ptr(neighboursAsked), nullInt64Ptr(clockAsked)
	if fromObserver.Valid {
		st.SwitchedFromObserver = &fromObserver.String
		if fromHop.Valid {
			st.SwitchedFromHop = &fromHop.String
		}
		// An own route with no hops has own_hops NULL, as switched_from_hop
		// is for a route asked directly.
		st.SwitchedFromOwn = ownObserver.Valid && strings.EqualFold(ownObserver.String, fromObserver.String) &&
			ownHops.String == fromHop.String
	}
	return st, true, nil
}

// sqlGatewayTelemetryVia reads the observer a repeater is asked through, by
// its key in either case: ids are stored as their topics spell them, and IN
// keeps the primary key's index that UPPER(id) would lose (as GatewayObserver
// does, without its downlink condition). A key whose topic was seen in both
// cases gives the row seen last.
const sqlGatewayTelemetryVia = `SELECT id, COALESCE(name, '') FROM observers WHERE id IN (?, ?) ORDER BY last_seen DESC LIMIT 1`

// telemetryVia is the observer the repeater is asked through now,
// from its opt-in (st, found as GatewayTelemetryNode reads it):
// nil while it is not opted in, else one indexed read for the observer's row.
// Its ID is "" when the observer has no row. No identity rule is applied to
// the observer, so nothing more is read.
func (db *DB) telemetryVia(ctx context.Context, st GatewayTelemetryNodeState, found bool) (*GatewayTelemetryVia, error) {
	if !found || st.Observer == nil {
		return nil, nil
	}
	return db.telemetryRoute(ctx, *st.Observer, st.Hop)
}

// telemetryRoute names a route as Via does: the observer stored as key,
// its row's id and name, and the hops of the chain stored as hop (nil for
// none), each with the one repeater MeshView knows by it: one indexed read
// per hop, at most gateway.MaxRouteHops. The route switched from
// is named so too.
func (db *DB) telemetryRoute(ctx context.Context, key string, hop *string) (*GatewayTelemetryVia, error) {
	via := &GatewayTelemetryVia{Key: key, Hops: []GatewayTelemetryHop{}}
	err := db.conn.QueryRowContext(ctx, sqlGatewayTelemetryVia, strings.ToUpper(key), strings.ToLower(key)).Scan(&via.ID, &via.Name)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if hop != nil {
		for _, p := range storedHops(*hop) {
			h, err := db.telemetryHop(ctx, p)
			if err != nil {
				return nil, err
			}
			via.Hops = append(via.Hops, *h)
		}
	}
	return via, nil
}

// storedHops is a stored chain's hops. The ingestor stores only chains that
// gateway.SplitHops reads; anything else is named as it is, one hop that
// names no repeater, rather than as no hop at all.
func storedHops(chain string) []string {
	if hops, ok := gateway.SplitHops(chain); ok {
		return hops
	}
	return []string{chain}
}

// hideHops leaves only the prefix of each of via's hops whose repeater the
// node list hides: M is someone else's repeater, so its owner's hiding
// holds on every view, the hop's owner's included.
func (s *Server) hideHops(via *GatewayTelemetryVia) {
	if via == nil {
		return
	}
	for i := range via.Hops {
		s.hideHop(&via.Hops[i])
	}
}

// hideHop leaves only h's prefix when the node list hides the repeater it
// names.
func (s *Server) hideHop(h *GatewayTelemetryHop) {
	if h.Pubkey != "" && s.hiddenIdentities().hidesIdentity(h.Pubkey, h.Name) {
		h.Pubkey, h.Name = "", ""
	}
}

// sqlGatewayTelemetryHop reads the repeaters MeshView knows by a hop's
// prefix: a range on the nodes' primary key, at most two (two alike name
// none).
const sqlGatewayTelemetryHop = `SELECT public_key, COALESCE(name, '') FROM nodes
	WHERE public_key >= ? AND public_key < ? AND role = 'repeater' LIMIT 2`

// telemetryHop names the hop: its prefix, and the one repeater with it.
func (db *DB) telemetryHop(ctx context.Context, prefix string) (*GatewayTelemetryHop, error) {
	h := &GatewayTelemetryHop{Prefix: prefix}
	rows, err := db.conn.QueryContext(ctx, sqlGatewayTelemetryHop, prefix, prefix+"g")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		n++
		if err := rows.Scan(&h.Pubkey, &h.Name); err != nil {
			return nil, err
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if n != 1 {
		h.Pubkey, h.Name = "", ""
	}
	return h, nil
}

// gwTelemetryNeighbourRow is a stored neighbour and the known nodes whose
// key starts with its prefix.
type gwTelemetryNeighbourRow struct {
	prefix    string
	heardSecs int64
	snr       float64
	known     []gwTelemetryKnownNode
}

type gwTelemetryKnownNode struct {
	pubkey, name string
}

// GatewayTelemetryNeighbours reads the repeater's stored neighbours,
// strongest first, each with the nodes whose key starts with its prefix:
// a range on the nodes' primary key per neighbour (at most
// gateway.NeighboursPerAnswer). Keys and prefixes are lower-case hex (the
// ingestor writes both), and a prefix is always NeighbourPrefixLen bytes.
func (db *DB) GatewayTelemetryNeighbours(ctx context.Context, pk string) ([]gwTelemetryNeighbourRow, error) {
	if !db.hasGatewayTelemetry() {
		return nil, nil
	}
	rows, err := db.conn.QueryContext(ctx, `SELECT g.prefix, g.heard_secs, g.snr, n.public_key, n.name
		FROM gateway_telemetry_neighbours g
		LEFT JOIN nodes n ON n.public_key >= g.prefix AND n.public_key < g.prefix || 'g'
		WHERE g.pubkey = ? AND length(g.prefix) = ?
		ORDER BY g.snr DESC, g.prefix, n.public_key`, pk, 2*gateway.NeighbourPrefixLen)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []gwTelemetryNeighbourRow
	for rows.Next() {
		var r gwTelemetryNeighbourRow
		var key, name sql.NullString
		if err := rows.Scan(&r.prefix, &r.heardSecs, &r.snr, &key, &name); err != nil {
			return nil, err
		}
		if len(out) == 0 || out[len(out)-1].prefix != r.prefix {
			out = append(out, r)
		}
		if key.Valid {
			last := &out[len(out)-1]
			last.known = append(last.known, gwTelemetryKnownNode{pubkey: key.String, name: name.String})
		}
	}
	return out, rows.Err()
}

// gwTelemetrySeriesKey names a series.
type gwTelemetrySeriesKey struct {
	name    string
	channel int
}

// A repeater's readings, read in one snapshot: its series
// (sqlGatewayTelemetrySeriesKeys, by the unique key (pubkey, name, channel)),
// then each series' range by the readings' primary key (series, at), in that
// order and with no sort (sqlGatewayTelemetrySeries). The readings carry the
// series id, not its name: a third less work a row.
const (
	sqlGatewayTelemetrySeriesKeys = `SELECT id, name, channel FROM gateway_telemetry_series WHERE pubkey = ?`
	sqlGatewayTelemetrySeries     = `SELECT r.series, r.at, r.value
	FROM gateway_telemetry_series s JOIN gateway_telemetry_readings r ON r.series = s.id
	WHERE s.pubkey = ? AND r.at >= ? AND r.at <= ? ORDER BY s.name, s.channel, r.at`
)

// gwTelemetryReading is one stored reading as the series read returns it.
type gwTelemetryReading struct {
	series int64
	at     int64
	value  float64
}

// GatewayTelemetrySeries reads the repeater's readings at or after since
// and not after until, at most limit rows, the newest when there are more.
// Its callers pass now as until: a reading stored while the ingestor's
// clock ran ahead is then not the tile's latest until the clock catches
// up, as the period GET's latest is not. Series are ordered by
// channel, then name; points oldest first. A value JSON cannot carry (NaN,
// ±Inf) is skipped.
func (db *DB) GatewayTelemetrySeries(ctx context.Context, pk string, since, until int64, limit int) ([]GatewayTelemetrySeries, error) {
	out := []GatewayTelemetrySeries{}
	if !db.hasGatewayTelemetry() || limit < 1 {
		return out, nil
	}
	tx, err := db.conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback() // read-only: nothing to commit
	keys, err := gatewayTelemetrySeriesKeys(ctx, tx, pk)
	if err != nil || len(keys) == 0 {
		return out, err
	}
	kept, err := newestGatewayTelemetry(ctx, tx, pk, since, until, limit)
	if err != nil {
		return nil, err
	}
	index := map[int64]int{}
	for _, r := range kept {
		key, known := keys[r.series]
		if !known || math.IsNaN(r.value) || math.IsInf(r.value, 0) {
			continue
		}
		n, ok := index[r.series]
		if !ok {
			n = len(out)
			index[r.series] = n
			out = append(out, GatewayTelemetrySeries{Name: key.name, Channel: key.channel})
		}
		out[n].Points = append(out[n].Points, GatewayTelemetryPoint{float64(r.at), r.value})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Channel != out[j].Channel {
			return out[i].Channel < out[j].Channel
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// gatewayTelemetrySeriesKeys reads the repeater's series by id.
func gatewayTelemetrySeriesKeys(ctx context.Context, tx *sql.Tx, pk string) (map[int64]gwTelemetrySeriesKey, error) {
	rows, err := tx.QueryContext(ctx, sqlGatewayTelemetrySeriesKeys, pk)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := map[int64]gwTelemetrySeriesKey{}
	for rows.Next() {
		var id int64
		var k gwTelemetrySeriesKey
		if err := rows.Scan(&id, &k.name, &k.channel); err != nil {
			return nil, err
		}
		keys[id] = k
	}
	return keys, rows.Err()
}

// newestGatewayTelemetry reads the window in one pass, series by series and
// each oldest first. Within the cap that is the answer as read. Past it, the
// newest limit rows are kept in a min-heap on at (memory stays at the cap),
// then put oldest first. Which of the rows sharing the oldest kept second
// stay is not defined, as with an ORDER BY at DESC LIMIT
// (one answer writes all its series at the same second). The window bounds
// the rows read: the series a repeater answers, each at most once an
// interval.
func newestGatewayTelemetry(ctx context.Context, tx *sql.Tx, pk string, since, until int64, limit int) ([]gwTelemetryReading, error) {
	rows, err := tx.QueryContext(ctx, sqlGatewayTelemetrySeries, pk, since, until)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	kept, _, err := keepNewestReadings(rows, limit)
	return kept, err
}

// keepNewestReadings reads rows of (series, at, value) and keeps the newest
// limit of them, as newestGatewayTelemetry describes; over reports whether
// there were more. The period GET reads its raw ranges with it too.
func keepNewestReadings(rows *sql.Rows, limit int) (kept []gwTelemetryReading, over bool, err error) {
	if limit < 1 {
		return nil, rows.Next(), rows.Err()
	}
	for rows.Next() {
		var r gwTelemetryReading
		if err := rows.Scan(&r.series, &r.at, &r.value); err != nil {
			return nil, false, err
		}
		switch {
		case len(kept) < limit:
			kept = append(kept, r)
		case !over:
			over = true
			for i := len(kept)/2 - 1; i >= 0; i-- {
				siftDownReadings(kept, i)
			}
			fallthrough
		default:
			if r.at > kept[0].at {
				kept[0] = r
				siftDownReadings(kept, 0)
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	if over {
		sort.SliceStable(kept, func(i, j int) bool { return kept[i].at < kept[j].at })
	}
	return kept, over, nil
}

// siftDownReadings restores the min-heap on at below i.
func siftDownReadings(h []gwTelemetryReading, i int) {
	for {
		least := i
		if l := 2*i + 1; l < len(h) && h[l].at < h[least].at {
			least = l
		}
		if r := 2*i + 2; r < len(h) && h[r].at < h[least].at {
			least = r
		}
		if least == i {
			return
		}
		h[i], h[least] = h[least], h[i]
		i = least
	}
}
