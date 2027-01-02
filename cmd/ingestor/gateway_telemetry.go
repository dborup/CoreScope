package main

// Background telemetry, ingestor side (docs/specs/gateway-downlink.md).
//
// MeshView has one telemetry key per instance. Its private half lives in a
// file next to the database that only this process reads; its public half
// goes into gateway_telemetry_key so the server can show owners the key to
// grant on their repeater (`setperm <key> 1`). A verified owner opts
// a repeater in on its node page and picks the observer to ask through; the
// server hands that to this process as a queue file.
//
// Every interval (one hour by default) the runner sends the repeater a
// GET_TELEMETRY_DATA request through that observer. The request goes through
// the same checks and audit log as a browser's command (gatewayRunner.handleAs),
// on the owner's account: the owner's verified link, the observer's state,
// seen-before and the observer spacing all apply, and the owner sees the
// request in their own log. Telemetry has a budget of its own: per instance
// and per observer an hour, answers by flood included, and it does not use
// up the owner's or the instance's commands. A repeater whose turn would go over the budget waits, with no
// log row, and the one waiting longest goes first. After BackoffAfter
// requests in a row got no answer it is asked only every BackoffHours, until
// it answers again.
//
// The repeater answers only if the owner granted the key; there is no guest
// fallback. It answers by flood until it knows a way back, so after an
// answer that came by flood the runner sends a PATH with no hops (the
// observer hears the repeater directly) and later answers come direct.
//
// The owner may name repeaters in between, a chain of them:
// then every packet goes DIRECT along them and the PATH names them reversed
// as the way back. The
// target keeps that way for our key and MeshView cannot read it, and a way
// that went wrong does not show as a flood. So a PATH is also due on a new
// row with a hop and after every change of hop (path_due), when an answer's
// own copy names another way (notePath), and, with a hop, when a turn after
// the PATH went unanswered while no answer has yet followed it (path_ok).
// The route is checked again before each send (routeUsable).
//
// Answers arrive as ordinary packets (Observe, on the MQTT goroutines). A
// packet is opened only when it is addressed to our key from an opted-in
// repeater, and counts only if it carries the tag of a request still
// pending for that repeater. The MAC covers only the ciphertext, so our own
// request relabelled as a reply would pass it and carry our tag: cipher
// blocks we sealed are remembered and a reply holding one is refused (the
// browser does the same, public/mesh-remote.js).
//
// The readings are public on the node page. The instance admin may hide a
// repeater's graphs when gateway.telemetry.adminCanHide is on; the server
// queues that as a TelemetryRequest with Hide set (applyVisibility), kept in
// its own table so it outlives the owner opting out and in again.

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

// TelemetryKeyFile is the private key's file name, next to the database.
const TelemetryKeyFile = "gateway-telemetry.key"

const (
	telemetryMaxSealed  = 4096
	telemetryPruneEvery = time.Hour
	// Answers by flood count against the budget for an hour; kept a little
	// longer.
	telemetryFloodKeep    = 2 * time.Hour
	telemetryStatusOK     = "applied"
	reasonNotRepeater     = "target_not_repeater"
	reasonTelemetryNoNode = "not_enabled"
	// reasonSameHash: the repeater's hash (its key's first byte) is our
	// key's, so its answers could not be told from our requests.
	reasonSameHash = "same_hash"
	// reasonHidingOff: the admin may not hide graphs
	// (gateway.telemetry.adminCanHide is off); showing again is allowed.
	reasonHidingOff = "hiding_off"
	// reasonHopInvalid: a hop of the route is not one repeater MeshView
	// knows and shows by those 2 bytes with 2-byte paths confirmed and
	// forwarding not known to be off, is the target's or the observer's
	// prefix or comes twice, or the route has more hops than gateway.maxHops
	// (routeUsable).
	reasonHopInvalid = "hop_invalid"
	// An automatic switch of route the row no longer fits:
	// reasonRouteChanged, its route is not the one switched from (the owner
	// changed it, or another switch came first); reasonSwitchNotDue, the
	// owner turned the switch off, an answer came, or a switch came within
	// gateway.telemetry.switchHours.
	reasonRouteChanged = "route_changed"
	reasonSwitchNotDue = "switch_not_due"
	// The opt-in queue's result files are kept as the gateway keeps its own.
	telemetryResultTTL = 10 * time.Minute
	telemetryMaxResult = 1000
)

// telemetryHook is the running telemetry, for handleMessage (nil when off).
var telemetryHook atomic.Pointer[telemetryRunner]

// loadOrCreateTelemetryKey reads the key file, or creates it with a new
// random seed. The file holds the seed as 64 hex. A file others can read is
// refused, as ssh refuses a private key others can read.
func loadOrCreateTelemetryKey(path string) (*gateway.Identity, error) {
	id, err := readTelemetryKey(path)
	if !errors.Is(err, os.ErrNotExist) {
		return id, err
	}
	return createTelemetryKey(path)
}

// createTelemetryKey writes a new seed to a temporary file, syncs it and
// links it into place, so a crash never leaves a half-written key file
// (that would keep telemetry off until someone removed it). If another
// process made the file first, that one is used.
func createTelemetryKey(path string) (*gateway.Identity, error) {
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		return nil, err
	}
	defer wipe(seed)
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+TelemetryKeyFile+".*.tmp") // mode 0600
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp.Name())
	text := []byte(hex.EncodeToString(seed) + "\n")
	defer wipe(text)
	_, err = tmp.Write(text)
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return nil, err
	}
	if err := os.Link(tmp.Name(), path); err != nil {
		if errors.Is(err, os.ErrExist) {
			return readTelemetryKey(path)
		}
		return nil, err
	}
	if d, err := os.Open(dir); err == nil {
		d.Sync() // best effort: the new name survives a crash too
		d.Close()
	}
	return gateway.IdentityFromSeed(seed)
}

// readTelemetryKey reads the key file; os.ErrNotExist when there is none.
func readTelemetryKey(path string) (*gateway.Identity, error) {
	f, err := os.OpenFile(path, os.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if st.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%s can be read by others (mode %o); chmod 600 it", path, st.Mode().Perm())
	}
	buf := make([]byte, 80)
	n, _ := f.Read(buf)
	defer wipe(buf)
	text := strings.TrimSpace(string(buf[:n]))
	if len(text) != 64 {
		return nil, fmt.Errorf("%s does not hold a 64-hex seed", path)
	}
	seed, err := hex.DecodeString(text)
	if err != nil {
		return nil, fmt.Errorf("%s does not hold a 64-hex seed", path)
	}
	defer wipe(seed)
	return gateway.IdentityFromSeed(seed)
}

func wipe(b []byte) {
	for i := range b {
		b[i] = 0
	}
}

// telemetryNode is an opted-in repeater, as the runner keeps it.
type telemetryNode struct {
	pubkey   string // 64 lowercase hex
	pub      []byte
	secret   []byte
	account  string
	observer string
	// hop is the route's repeaters in between, their 4-hex prefixes run
	// together in order from the observer ("" for none, gateway.SplitHops),
	// and hopBytes those bytes (nil when malformed: such a route never
	// sends).
	hop       string
	hopBytes  []byte
	pathDue   bool
	pathOK    bool
	lastTry   int64
	lastOK    int64
	lastFlood int64
	pathAt    int64
	// With the status on: when the sensors were last asked, and
	// when the last status answer came.
	sensorsAt int64
	statusAt  int64
	// When the daily requests were last asked, when their last
	// answers came, and whether the last ask may be asked once more.
	ownerAt            int64
	neighboursAt       int64
	firmwareAt         int64
	neighboursAnswerAt int64
	ownerRetry         bool
	neighboursRetry    bool
	// The clock, daily like them.
	clockAt       int64
	clockAnswerAt int64
	clockRetry    bool
	// The back-off: awaiting is 1 while the last request has no answer,
	// misses counts the unanswered ones before it.
	awaiting int
	misses   int
	// shared: the row's account does not own the Scout, approved by its
	// owners (loadNodes); its requests count in others' share of the
	// Scout's budget, and the owners' own rows go first.
	shared bool
}

// unanswered is how many requests in a row got no answer, the last one
// counted at once (if its answer comes, it is reset).
func (n *telemetryNode) unanswered() int { return n.awaiting + n.misses }

// route is the way the node's packets go: along its hops, or with none.
func (n *telemetryNode) route() gateway.Route {
	if len(n.hopBytes) > 0 {
		return gateway.Route{Hops: n.hopBytes}
	}
	return gateway.Route{}
}

// pathWanted reports whether the target may keep another way back for our
// key than the node's, so a PATH should go before anything else: an answer
// came by flood after the last PATH; the row is new with a hop, its hop
// changed, or an answer's copy named another way (path_due); or, with a
// hop, the turn sent after the last PATH went unanswered for the answer
// window while no answer has followed that PATH. Each is answered by one
// PATH: sent or refused, it waits for the next sign.
func (n *telemetryNode) pathWanted(now time.Time) bool {
	if n.lastFlood > n.pathAt || n.pathDue {
		return true
	}
	return n.hop != "" && !n.pathOK && n.pathAt > 0 && n.lastTry > n.pathAt && n.awaiting > 0 &&
		gateway.TelemetryAnswerOver(n.lastTry, now.Unix())
}

// reqKindClock marks the clock request among the follow-ups and
// the awaited requests. It is an ANON_REQ whose type byte, 0x03, is
// GET_TELEMETRY_DATA's, so it has a kind of its own, outside the REQ types:
// a clock answer is never read as sensors, nor sensors as a clock.
const reqKindClock byte = 0x80 | gateway.AnonReqTypeBasic

// telemetryFollowUp is a request that follows an answered turn on a later
// tick, when it is due: the sensors (with the status on), the firmware
// version, the neighbours and the clock. None of them is a try or counts in the
// back-off. column is when it was last asked.
//
// The daily ones have a retryColumn: mayRetry while their last ask went out
// as the day's first, answerAt when their last answer came. retry marks a
// send as the once more of an unanswered ask.
type telemetryFollowUp struct {
	reqType     byte
	column      string
	every       time.Duration
	at          int64
	retryColumn string
	mayRetry    bool
	answerAt    int64
	retry       bool
}

// followUpDue is the first follow-up due after this turn, or nil. The turn
// must be answered: with the status on, its status (not just any answer:
// the turn before the status was on asked the sensors), else any answer
// since. A follow-up is due when it was not asked since the turn went out
// and was last asked its every ago at least, less half an interval for the
// ticks' drift (each turn comes up to a tick after its time). Never asked,
// it follows the first answered turn. A daily request that went out as the
// day's first and got no answer (none came in the same second or after) is
// asked once more at the next answered turn; its next day
// counts from that once more. They go in this order, one a tick.
func (t *telemetryRunner) followUpDue(n *telemetryNode) *telemetryFollowUp {
	if n.lastTry == 0 || (t.status && n.statusAt < n.lastTry) || (!t.status && n.lastOK < n.lastTry) {
		return nil
	}
	var list []telemetryFollowUp
	if t.status {
		list = append(list, telemetryFollowUp{reqType: gateway.ReqTypeGetTelemetry, column: "sensors_at", every: t.sensorsEvery, at: n.sensorsAt})
	}
	if t.dailyEvery > 0 {
		list = append(list,
			telemetryFollowUp{reqType: gateway.ReqTypeGetOwnerInfo, column: "owner_at", every: t.dailyEvery, at: n.ownerAt,
				retryColumn: "owner_retry", mayRetry: n.ownerRetry, answerAt: n.firmwareAt},
			telemetryFollowUp{reqType: gateway.ReqTypeGetNeighbours, column: "neighbours_at", every: t.dailyEvery, at: n.neighboursAt,
				retryColumn: "neighbours_retry", mayRetry: n.neighboursRetry, answerAt: n.neighboursAnswerAt},
			telemetryFollowUp{reqType: reqKindClock, column: "clock_at", every: t.dailyEvery, at: n.clockAt,
				retryColumn: "clock_retry", mayRetry: n.clockRetry, answerAt: n.clockAnswerAt})
	}
	for i := range list {
		f := &list[i]
		if f.at >= n.lastTry {
			continue
		}
		if f.at == 0 || n.lastTry >= gateway.TelemetryFollowUpAfter(f.at, f.every, t.interval) {
			return f
		}
		if f.mayRetry && f.answerAt < f.at {
			f.retry = true
			return f
		}
	}
	return nil
}

type telemetryPending struct {
	pubkey   string
	observer string // the observer it went through, kept with its answer
	sentAt   int64
	reqType  byte // its answer is read as this request's
}

type telemetryRunner struct {
	gw        *gatewayRunner // publishes through the same checks and log
	store     *Store
	queue     *channelregistry.Queue
	id        *gateway.Identity
	interval  time.Duration
	retention time.Duration
	// With the status on each turn is GET_STATUS, and the
	// sensors follow an answered turn every sensorsEvery. The firmware
	// version and the neighbours follow one every dailyEvery (0,
	// in the older tests' rigs, asks neither).
	status       bool
	sensorsEvery time.Duration
	dailyEvery   time.Duration
	now          func() time.Time
	random       func([]byte) error

	// series keeps the readings' series ids, so record() looks
	// a series up only the first time; bounded by the opted-in repeaters.
	series *telemetrySeriesIDs

	mu         sync.Mutex
	nodes      map[string]*telemetryNode   // by pubkey
	byHash     map[byte][]*telemetryNode   // by the key's first byte
	pending    map[uint32]telemetryPending // by tag
	lastTag    uint32
	sealed     map[string]struct{} // cipher blocks we sent, hex
	sealedFIFO []string
	lastPrune  time.Time
	// afterSwitchRead, tests only: runs between applySwitch's read of the
	// row and its update, to change the row in between.
	afterSwitchRead func()
}

func newTelemetryRunner(gw *gatewayRunner, id *gateway.Identity) *telemetryRunner {
	return &telemetryRunner{
		gw:           gw,
		store:        gw.store,
		queue:        channelregistry.NewQueue(gateway.TelemetryQueueDir(gw.store.path)),
		id:           id,
		interval:     gw.cfg.TelemetryInterval(),
		retention:    gw.cfg.TelemetryRetention(),
		status:       gw.cfg.TelemetryStatus(),
		sensorsEvery: gw.cfg.TelemetrySensorsEvery(),
		dailyEvery:   gw.cfg.TelemetryDailyEvery(),
		now:          gw.now,
		random:       func(b []byte) error { _, err := rand.Read(b); return err },
		series:       &telemetrySeriesIDs{},
		nodes:        map[string]*telemetryNode{},
		byHash:       map[byte][]*telemetryNode{},
		pending:      map[uint32]telemetryPending{},
		sealed:       map[string]struct{}{},
	}
}

// PublishKey stores the public key for the server.
func (t *telemetryRunner) PublishKey(ctx context.Context) error {
	_, err := t.store.db.ExecContext(ctx, `INSERT INTO gateway_telemetry_key (id, pubkey, created_at) VALUES (1, ?, ?)
		ON CONFLICT(id) DO UPDATE SET pubkey = excluded.pubkey, created_at = CASE
			WHEN gateway_telemetry_key.pubkey = excluded.pubkey THEN gateway_telemetry_key.created_at ELSE excluded.created_at END`,
		hex.EncodeToString(t.id.PubKey[:]), t.now().Unix())
	return err
}

// RunOnce applies waiting opt-ins, then sends what is due. One command per
// repeater per tick at most; the observer spacing spreads the rest.
func (t *telemetryRunner) RunOnce(ctx context.Context) {
	t.applyQueue(ctx)
	if err := t.loadNodes(ctx); err != nil {
		log.Printf("[telemetry] reading the opted-in repeaters failed: %v", err)
		return
	}
	now := t.now()
	t.expirePending(now)
	t.mu.Lock()
	nodes := make([]*telemetryNode, 0, len(t.nodes))
	for _, n := range t.nodes {
		nodes = append(nodes, n)
	}
	t.mu.Unlock()
	// The Scout owners' own rows first, then others' rows (approved through
	// a Scout their account does not own); within each, the one waiting
	// longest first, so a full budget is shared out in turn.
	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].shared != nodes[j].shared {
			return !nodes[i].shared
		}
		if nodes[i].lastTry != nodes[j].lastTry {
			return nodes[i].lastTry < nodes[j].lastTry
		}
		return nodes[i].pubkey < nodes[j].pubkey
	})
	budget, err := t.newBudget(ctx, now)
	if err != nil {
		log.Printf("[telemetry] reading the budget failed: %v", err)
		return
	}
	// Each repeater gets the time it is reached: a publish waits up to its
	// timeout for the PUBACK, so the tick's start can be well past
	// RequestTTL by the last one.
	for _, n := range nodes {
		if ctx.Err() != nil {
			return
		}
		t.runNode(ctx, n, t.now(), budget)
	}
	if now.Sub(t.lastPrune) >= telemetryPruneEvery {
		t.lastPrune = now
		pruneTelemetry(ctx, t.store, t.queue, t.series, now, t.retention)
	}
}

// telemetryBudget is one tick's view of telemetry's own budget: what it
// used in the last hour, for the instance and per observer, counted once
// and kept up to date as the tick sends (gatewayRunner.telemetryAllowed
// checks the same again for each command).
type telemetryBudget struct {
	ctx       context.Context
	store     *Store
	read      gateway.ScoutRead
	limits    gateway.TelemetryLimits
	since     int64
	instance  int
	observers map[string]int
	// shared is others' use of each Scout in the hour (the part marked
	// shared), and shareLimit each Scout's share for others
	// (TelemetryLimits.SharedLimit of its own value, read each tick).
	shared     map[string]int
	shareLimit map[string]int
}

func (t *telemetryRunner) newBudget(ctx context.Context, now time.Time) (*telemetryBudget, error) {
	read := t.gw.scoutRead()
	b := &telemetryBudget{ctx: ctx, store: t.store, read: read, limits: read.Limits, since: now.Add(-time.Hour).Unix(),
		observers: map[string]int{}, shared: map[string]int{}, shareLimit: map[string]int{}}
	var err error
	b.instance, err = t.store.CountTelemetrySpend(ctx, "", b.since)
	return b, err
}

// allows reports whether one more command may go for n through its
// observer: the instance's and the observer's budget, and for a row of
// another account (shared) the Scout's share for others too.
func (b *telemetryBudget) allows(n *telemetryNode) bool {
	observer := n.observer
	if b.instance >= b.limits.InstancePerHour {
		return false
	}
	used, ok := b.observers[observer]
	if !ok {
		var err error
		if used, err = b.store.CountTelemetrySpend(b.ctx, observer, b.since); err != nil {
			return false
		}
		b.observers[observer] = used
	}
	if used >= b.limits.ObserverPerHour {
		return false
	}
	if !n.shared {
		return true
	}
	limit, ok := b.shareLimit[observer]
	if !ok {
		stored, err := b.read.StoredShare(b.ctx, b.store.db, observer)
		if err != nil {
			return false
		}
		limit = b.limits.SharedLimit(stored)
		b.shareLimit[observer] = limit
	}
	others, ok := b.shared[observer]
	if !ok {
		var err error
		if others, err = b.store.CountTelemetrySharedSpend(b.ctx, observer, b.since); err != nil {
			return false
		}
		b.shared[observer] = others
	}
	return others < limit
}

func (b *telemetryBudget) spend(n *telemetryNode) {
	b.instance++
	b.observers[n.observer]++
	if n.shared {
		b.shared[n.observer]++
	}
}

// recount reads the budget again: the gateway's own check found it used
// up (an answer by flood arrived during the tick).
func (b *telemetryBudget) recount() {
	b.observers = map[string]int{}
	b.shared = map[string]int{}
	n, err := b.store.CountTelemetrySpend(b.ctx, "", b.since)
	if err != nil {
		n = b.limits.InstancePerHour
	}
	b.instance = n
}

// runNode sends a PATH when the last answer came by flood after the last
// PATH, else a follow-up of this turn when one is due (followUpDue), else
// the turn's request when it is due: GET_STATUS with the status on, the
// sensors with it off. The turn's request is the one the back-off counts.
// Over the budget it waits: nothing is sent or logged, and the next tick
// looks again. The same when the gateway's own check finds the budget used
// up (telemetry_limit), but that refusal is logged.
func (t *telemetryRunner) runNode(ctx context.Context, n *telemetryNode, now time.Time, budget *telemetryBudget) {
	pathDue := n.pathWanted(now)
	follow := t.followUpDue(n)
	if !pathDue && follow == nil {
		every, _ := t.gw.cfg.TelemetryEvery(n.unanswered())
		if now.Unix() < gateway.TelemetryNextTurnAt(n.lastTry, every) {
			return
		}
	}
	if !budget.allows(n) {
		return
	}
	// Only a repeater with something due reads its owner's link: a query
	// per due repeater, not per repeater per tick. The hourly prune stops
	// the others whose link ended (pruneTelemetry).
	owns, err := t.store.OwnsVerifiedLink(ctx, n.account, n.pubkey)
	if err != nil {
		return
	}
	if !owns {
		// The owner's link ended: collecting stops with it.
		if _, err := t.store.db.ExecContext(ctx, `DELETE FROM gateway_telemetry_nodes WHERE pubkey = ? AND account_id = ?`, n.pubkey, n.account); err == nil {
			log.Printf("[telemetry] %.8s: the owner's link ended, stopped", n.pubkey)
		}
		return
	}
	// A repeater the site hides is not asked, as the gateway sends it no
	// command: nothing goes out and nothing is noted, its row and readings
	// stay, and it is asked again once shown.
	if hidden, err := t.targetHidden(ctx, n.pubkey); err != nil || hidden {
		return
	}
	if pathDue {
		rand4 := make([]byte, 4)
		if t.random(rand4) != nil {
			return
		}
		tx, err := gateway.BuildPath(t.id, n.pub, n.secret, n.route(), rand4)
		if err != nil {
			return
		}
		// Sent or refused, it waits for the next sign (pathWanted); only a
		// busy observer, a publisher not connected, a request refused as
		// expired or a used-up budget (nothing went out) brings it again on
		// the next tick.
		switch res := t.send(ctx, n, tx, now); {
		case delivered(res):
			budget.spend(n)
			t.update(ctx, n.pubkey, `path_at = ?, path_due = 0, path_ok = 0, last_error = NULL`, now.Unix())
		case res.Reason == reasonTelemetryLimit:
			budget.recount()
		case !waitsForNextTick(res):
			t.update(ctx, n.pubkey, `path_at = ?, path_due = 0, last_error = ?`, now.Unix(), firstNonEmpty(res.Reason, res.Status))
		}
		return
	}
	reqType := byte(gateway.ReqTypeGetTelemetry)
	switch {
	case follow != nil:
		reqType = follow.reqType
	case t.status:
		reqType = gateway.ReqTypeGetStatus
	}
	rand4 := make([]byte, 4)
	if t.random(rand4) != nil {
		return
	}
	tag := t.nextTag(now)
	var tx []byte
	if reqType == reqKindClock {
		tx, err = gateway.BuildAnonBasic(t.id, n.pub, n.secret, n.route(), tag)
	} else {
		tx, err = gateway.BuildRequest(t.id, n.pub, n.secret, n.route(), tag, reqType, rand4)
	}
	if err != nil {
		return
	}
	// Waited for before it goes out: the answer may come before send returns.
	t.mu.Lock()
	t.pending[tag] = telemetryPending{pubkey: n.pubkey, observer: n.observer, sentAt: now.Unix(), reqType: reqType}
	t.mu.Unlock()
	res := t.send(ctx, n, tx, now)
	if !delivered(res) {
		t.mu.Lock()
		delete(t.pending, tag)
		t.mu.Unlock()
	}
	if follow != nil {
		// Not part of the back-off: the turn was answered. Refused, it waits
		// for its next time, not the next tick or turn: only a day's first ask
		// that went out may be asked once more.
		set, args := follow.column+` = ?`, []interface{}{now.Unix()}
		if follow.retryColumn != "" {
			set += `, ` + follow.retryColumn + ` = ?`
			args = append(args, delivered(res) && !follow.retry)
		}
		switch {
		case delivered(res):
			budget.spend(n)
			t.update(ctx, n.pubkey, set+`, last_error = NULL`, args...)
		case waitsForNextTick(res):
		case res.Reason == reasonTelemetryLimit:
			budget.recount()
		default:
			t.update(ctx, n.pubkey, set+`, last_error = ?`, append(args, firstNonEmpty(res.Reason, res.Status))...)
		}
		return
	}
	switch {
	case delivered(res):
		budget.spend(n)
		// The request before this one, if it is still unanswered, is a miss.
		// This one is awaited under its command id (try_id), unless what
		// happened to it came before send returned: its observer reported it
		// never went out (ApplyGatewayResult found no try_id yet), or its
		// answer was stored (last_ok_at from now on: an earlier request's tag
		// expires after TelemetryAnswerWindow, shorter than any interval).
		t.update(ctx, n.pubkey, `last_try_at = ?, try_id = ?, last_error = NULL, misses = misses + awaiting,
			awaiting = CASE WHEN COALESCE(last_ok_at, 0) >= ?
				OR EXISTS (SELECT 1 FROM gateway_log WHERE id = ? AND status IN (?, ?)) THEN 0 ELSE 1 END`,
			now.Unix(), res.RequestID, now.Unix(), res.RequestID, gateway.StatusDropped, gateway.StatusFailed)
	case waitsForNextTick(res):
		// Nothing went out: the next tick tries again.
	case res.Reason == reasonTelemetryLimit:
		// Nor here: it waits for the budget, as above.
		budget.recount()
	default:
		t.update(ctx, n.pubkey, `last_try_at = ?, last_error = ?`, now.Unix(), firstNonEmpty(res.Reason, res.Status))
	}
}

// delivered reports a request that may be on its way: published, or
// published with no PUBACK in time (the broker may have it, and the
// observer may send it). Its answer is waited for and the try counts; a
// late PUBACK or the observer's result changes nothing here.
func delivered(res gateway.QueueResult) bool {
	return res.Status == gateway.StatusPublished ||
		(res.Status == gateway.StatusPublishFailed && res.Reason == reasonPublishTimeout)
}

// waitsForNextTick reports a request that did not go out: held back before
// the gateway (a busy observer or a publisher not connected; nothing
// logged), or refused by it as too old (expired; logged). It is not a try,
// and the next tick sends it. Refused because the observer's link ended
// after the round loaded its repeaters (observer_not_owned; logged), or
// the shared rule no longer lets it through another owner's Scout (the
// rule's reason; logged), the row is paused from the next load on and is
// noted nothing, as one (§9).
func waitsForNextTick(res gateway.QueueResult) bool {
	switch res.Reason {
	case reasonObserverBusy, reasonSourceDown, reasonExpired, gateway.ReasonObserverNotOwned,
		// The shared rule's other no's, for a row through another owner's
		// Scout: a stop, a decline, sharing turned off or the share set to 0
		// between the round's load and the send is no try either.
		gateway.ReasonAwaitingApproval, gateway.ReasonNotApproved, gateway.ReasonScoutClosed,
		gateway.ReasonSharingOff, gateway.ReasonSharedLimit:
		return true
	}
	return false
}

// send hands one packet to the gateway's checks and log, through the
// node's observer and the source it last reported downlink on.
func (t *telemetryRunner) send(ctx context.Context, n *telemetryNode, tx []byte, now time.Time) gateway.QueueResult {
	st, err := t.store.ObserverDownlink(ctx, n.observer)
	if err != nil || st.Source == "" {
		t.update(ctx, n.pubkey, `last_try_at = ?, last_error = ?`, now.Unix(), reasonObserver)
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonObserver}
	}
	// An observer still inside its spacing is waited for here, not refused
	// by the gateway: each refusal would be an audit-log row, sent to every
	// browser as a downlink_result. The gateway checks it again.
	if last, err := t.store.LastGatewayPublish(ctx, n.observer); err != nil ||
		(last > 0 && now.Sub(time.Unix(last, 0)) < t.gw.limits.ObserverSpacing) {
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonObserverBusy}
	}
	// So is a publisher not connected yet: the first tick runs at start,
	// while it connects in the background. Through the gateway the request
	// would fail (publish_failed) and count as the turn's try.
	if pub := t.gw.publishers[st.Source]; pub != nil && !pub.Connected() {
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonSourceDown}
	}
	// The route is checked again before each send: a repeater with the
	// same 2 bytes may have turned up since, its forwarding gone off, the
	// identity rule hidden it, or gateway.maxHops been lowered under the
	// route. Refused here, the caller keeps the reason as it keeps any
	// refusal.
	if n.hop != "" {
		if ok, err := t.routeUsable(ctx, n.hop, n.pubkey, n.observer); err != nil || !ok || len(n.hopBytes) == 0 {
			return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonHopInvalid}
		}
	}
	id, err := gateway.NewCommandID()
	if err != nil {
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonBadRequest}
	}
	t.rememberSealed(tx)
	req := gateway.Request{RequestID: id, CreatedAt: now.UnixMilli(), AccountID: n.account, Observer: n.observer,
		Target: n.pubkey, Source: st.Source, TX: hex.EncodeToString(tx)}
	data, _ := json.Marshal(req)
	res := t.gw.handleAs(ctx, data, logKindTelemetry)
	res.RequestID = id
	return res
}

// targetHidden reports whether the identity rule hides the repeater pk
// (gateway.IdentityHidden).
func (t *telemetryRunner) targetHidden(ctx context.Context, pk string) (bool, error) {
	return gateway.IdentityHidden(ctx, t.store.db, pk, t.gw.hidden)
}

// routeUsable reports whether route may carry packets between observer
// and target on this instance: gateway.RouteUsable, with
// gateway.maxHops and the identity rule.
func (t *telemetryRunner) routeUsable(ctx context.Context, route, target, observer string) (bool, error) {
	_, ok, err := gateway.RouteUsable(ctx, t.store.db, route, target, observer, t.gw.limits.MaxHops, t.gw.hidden)
	return ok, err
}

func (t *telemetryRunner) update(ctx context.Context, pubkey, set string, args ...interface{}) {
	if _, err := t.store.db.ExecContext(ctx, `UPDATE gateway_telemetry_nodes SET `+set+` WHERE pubkey = ?`, append(args, pubkey)...); err != nil {
		log.Printf("[telemetry] updating %.8s failed: %v", pubkey, err)
	}
}

// nextTag rises strictly: the repeater ignores a timestamp that is not
// above the last one from this key. Seconds keep it rising across restarts.
func (t *telemetryRunner) nextTag(now time.Time) uint32 {
	t.mu.Lock()
	defer t.mu.Unlock()
	tag := uint32(now.Unix())
	if tag <= t.lastTag {
		tag = t.lastTag + 1
	}
	t.lastTag = tag
	return tag
}

func (t *telemetryRunner) expirePending(now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for tag, p := range t.pending {
		if expired(p, now) {
			delete(t.pending, tag)
		}
	}
}

// expired: an answer once the request's answer window is over is not taken.
func expired(p telemetryPending, now time.Time) bool {
	return gateway.TelemetryAnswerOver(p.sentAt, now.Unix())
}

// rememberSealed keeps the cipher blocks of a packet we send (its payload
// after the two hashes and the MAC), FIFO-bounded.
func (t *telemetryRunner) rememberSealed(tx []byte) {
	blocks := sealedBlocks(tx)
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, b := range blocks {
		if _, ok := t.sealed[b]; ok {
			continue
		}
		t.sealed[b] = struct{}{}
		t.sealedFIFO = append(t.sealedFIFO, b)
		if len(t.sealedFIFO) > telemetryMaxSealed {
			delete(t.sealed, t.sealedFIFO[0])
			t.sealedFIFO = t.sealedFIFO[1:]
		}
	}
}

// sealedBlocks is the 16-byte cipher blocks of a datagram packet (REQ,
// RESPONSE, PATH): header | path | dest | src | MAC(2) | blocks, or of an
// ANON_REQ (the clock): header | path | dest | key(32) | MAC(2) | blocks.
func sealedBlocks(raw []byte) []string {
	at, ok := payloadOffset(raw)
	head := 4
	if ok && (raw[0]>>2)&0x0F == gateway.PayloadAnonReq {
		head = 35
	}
	if !ok || at+head > len(raw) {
		return nil
	}
	c := raw[at+head:]
	out := make([]string, 0, len(c)/16)
	for i := 0; i+16 <= len(c); i += 16 {
		out = append(out, hex.EncodeToString(c[i:i+16]))
	}
	return out
}

// payloadOffset is where a packet's payload starts, or false.
func payloadOffset(raw []byte) (int, bool) {
	return payloadOffsetIn(raw, len(raw))
}

// payloadOffsetIn is payloadOffset from the first bytes of a packet of
// total bytes (the header, transport codes and path length: 6 at most).
func payloadOffsetIn(head []byte, total int) (int, bool) {
	if total < 2 || len(head) < 2 {
		return 0, false
	}
	i := 1
	if r := head[0] & 0x03; r == gateway.RouteTransportFlood || r == gateway.RouteTransportDirect {
		i += 4
	}
	if i >= len(head) || i >= total {
		return 0, false
	}
	size := int(head[i]>>6) + 1
	if size > 3 {
		return 0, false
	}
	i += 1 + int(head[i]&0x3F)*size
	return i, i <= total
}

// Observe is called with every raw packet the ingestor takes in. It reads
// the header from the hex without allocating, and decodes a packet only
// when it is an answer (RESPONSE or PATH) to our key's hash.
func (t *telemetryRunner) Observe(rawHex string) {
	total := len(rawHex) / 2
	if total < 4 {
		return
	}
	var head [6]byte
	k := len(head)
	if total < k {
		k = total
	}
	for i := 0; i < k; i++ {
		b, ok := hexByteAt(rawHex, i)
		if !ok {
			return
		}
		head[i] = b
	}
	if pt := (head[0] >> 2) & 0x0F; pt != gateway.PayloadResponse && pt != gateway.PayloadPath {
		return
	}
	at, ok := payloadOffsetIn(head[:k], total)
	if !ok || at+2 > total {
		return
	}
	if dest, ok := hexByteAt(rawHex, at); !ok || dest != t.id.PubKey[0] {
		return
	}
	raw, err := hex.DecodeString(rawHex)
	if err != nil {
		return
	}
	for _, b := range sealedBlocks(raw) {
		t.mu.Lock()
		_, ours := t.sealed[b]
		t.mu.Unlock()
		if ours {
			return
		}
	}
	t.mu.Lock()
	cands := append([]*telemetryNode(nil), t.byHash[raw[at+1]]...)
	t.mu.Unlock()
	for _, n := range cands {
		r := gateway.ReadReply(raw, t.id, n.pub, n.secret)
		if r == nil {
			continue
		}
		tag, ok := gateway.Tag(r.Response)
		if !ok {
			continue
		}
		t.mu.Lock()
		p, pending := t.pending[tag]
		t.mu.Unlock()
		if !pending || p.pubkey != n.pubkey {
			continue
		}
		// Read as the request the tag belongs to. Only a complete answer
		// counts, before it uses up the request: a tail that is not zero
		// padding is a cipher block from elsewhere.
		var ans telemetryAnswer
		complete := false
		switch p.reqType {
		case gateway.ReqTypeGetStatus:
			ans.stats, complete, ok = gateway.ParseStatus(r.Response)
		case gateway.ReqTypeGetOwnerInfo:
			ans.firmware, complete, ok = gateway.ParseOwnerInfo(r.Response)
		case gateway.ReqTypeGetNeighbours:
			ans.neighbours = &telemetryNeighbours{}
			ans.neighbours.total, ans.neighbours.list, complete, ok = gateway.ParseNeighbours(r.Response)
		case reqKindClock:
			var c gateway.Clock
			c, complete, ok = gateway.ParseClock(r.Response)
			ans.clock = &c
		default:
			ans.readings, complete, ok = gateway.ParseTelemetry(r.Response)
		}
		if !ok || !complete {
			continue
		}
		now := t.now()
		t.mu.Lock()
		_, ok = t.pending[tag]
		if ok {
			delete(t.pending, tag) // other observers' copies of it count once
			ok = !expired(p, now)
		}
		t.mu.Unlock()
		if !ok {
			continue
		}
		t.record(n, ans, r.Flood, p.observer, now)
		// The clock request carries its own way back and the repeater
		// answers along it, keeping nothing (the firmware's
		// handleAnonClockReq): its answer shows nothing of the way back
		// the repeater keeps.
		if p.reqType != reqKindClock {
			t.notePath(n, r, p.sentAt)
		}
		return
	}
}

// notePath keeps what an answer shows of the way back the target keeps for our
// key. The way back is the row's hops reversed (gateway.ReverseHops): the
// target sends along it, and each repeater in it sends on what is left after
// itself. The target's own DIRECT copy carries the whole way: one naming it
// shows the way working, if the request went after the last PATH. A copy with a
// tail of it (fewer hops, the last ones; none on a row with hops) may be one
// sent on by a repeater in the way, but also the target's own along a shorter
// way it kept when the PATH was lost, or an old way's sent on. It shows nothing
// either way and leaves path_ok as it is, so a turn with no answer still sends
// the PATH again (on a chain, the second repeater's copy names the first). A
// copy with any other path (1-byte hashes included) makes a PATH due. A flood
// answer leaves the PATH to the flood rule (last_flood_at). An answer to a
// request sent before the last PATH changes none of it: it shows the way before
// that PATH, not the one it set.
func (t *telemetryRunner) notePath(n *telemetryNode, r *gateway.Reply, sentAt int64) {
	var set string
	back, path := gateway.ReverseHops(n.hop), hex.EncodeToString(r.Path)
	switch {
	case r.Flood:
		set = `path_ok = 0`
	case r.Hops > 0 && r.HashSize != 2:
		set = `path_ok = 0, path_due = 1`
	case path == back:
		set = `path_ok = 1`
	case len(path) < len(back) && strings.HasSuffix(back, path):
		return
	default:
		set = `path_ok = 0, path_due = 1`
	}
	if _, err := t.store.db.ExecContext(context.Background(), `UPDATE gateway_telemetry_nodes SET `+set+` WHERE pubkey = ? AND ? >= COALESCE(path_at, 0)`,
		n.pubkey, sentAt); err != nil {
		log.Printf("[telemetry] updating %.8s failed: %v", n.pubkey, err)
	}
}

// telemetryAnswer is what an answer stores, by its request's kind: the
// sensors' readings, a status's stats, the firmware version, the
// neighbours, or the clock.
type telemetryAnswer struct {
	readings   []gateway.Reading
	stats      []byte
	firmware   string
	neighbours *telemetryNeighbours
	clock      *gateway.Clock
}

type telemetryNeighbours struct {
	total int
	list  []gateway.Neighbour
}

// hexByteAt is byte i of a hex string, without allocating.
func hexByteAt(s string, i int) (byte, bool) {
	if 2*i+1 >= len(s) {
		return 0, false
	}
	hi, ok1 := unhexNibble(s[2*i])
	lo, ok2 := unhexNibble(s[2*i+1])
	return hi<<4 | lo, ok1 && ok2
}

func unhexNibble(c byte) (byte, bool) {
	switch {
	case '0' <= c && c <= '9':
		return c - '0', true
	case 'a' <= c && c <= 'f':
		return c - 'a' + 10, true
	case 'A' <= c && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

// record stores an answer's readings and how it came, if the repeater is
// still opted in and its owner still has the verified link: an opt-out, or
// the end of the link, may have come since the request went out. The link is
// read in the same transaction, so an end written before it stores nothing.
// A status stores its values and its rates since the last status, and is
// kept in its place. The firmware version is kept on the repeater's row; a
// neighbours answer replaces the repeater's list. The clock is kept on the
// row as its offset from ours when the answer came, in seconds (positive:
// ahead), with the forwarding flag. observer is the one the request went
// through, kept as last_ok_observer beside last_ok_at: the Scout's list
// shows the time only on that observer's list.
func (t *telemetryRunner) record(n *telemetryNode, ans telemetryAnswer, flood bool, observer string, now time.Time) {
	readings, stats := ans.readings, ans.stats
	var cur gateway.StatusSample
	if stats != nil {
		var ok bool
		if cur, ok = gateway.DecodeStatus(stats); !ok {
			return
		}
		readings = cur.Readings()
	}
	ctx := context.Background()
	tx, err := t.store.db.BeginTx(ctx, nil)
	if err != nil {
		log.Printf("[telemetry] storing an answer failed: %v", err)
		return
	}
	defer tx.Rollback()
	var prev []byte
	var prevAt int64
	set := `last_ok_at = ?, last_ok_observer = ?, last_error = NULL, awaiting = 0, misses = 0`
	args := []interface{}{now.Unix(), observer}
	if stats != nil {
		err := tx.QueryRowContext(ctx, `SELECT last_status, COALESCE(last_status_at, 0) FROM gateway_telemetry_nodes WHERE pubkey = ?`,
			n.pubkey).Scan(&prev, &prevAt)
		if err == sql.ErrNoRows {
			return // opted out since
		}
		if err != nil {
			log.Printf("[telemetry] reading %.8s's last status failed: %v", n.pubkey, err)
			return
		}
		set += `, last_status = ?, last_status_at = ?`
		args = append(args, stats, now.Unix())
	}
	if ans.firmware != "" {
		set += `, firmware = ?, firmware_at = ?`
		args = append(args, ans.firmware, now.Unix())
	}
	if ans.neighbours != nil {
		set += `, neighbours_answer_at = ?, neighbours_total = ?`
		args = append(args, now.Unix(), ans.neighbours.total)
	}
	if ans.clock != nil {
		set += `, clock_offset = ?, forwarding_off = ?, clock_answer_at = ?`
		args = append(args, int64(ans.clock.Clock)-now.Unix(), ans.clock.ForwardingOff, now.Unix())
	}
	if flood {
		set += `, last_flood_at = ?`
		args = append(args, now.Unix())
	}
	res, err := tx.ExecContext(ctx, `UPDATE gateway_telemetry_nodes SET `+set+` WHERE pubkey = ?
		AND EXISTS (SELECT 1 FROM account_node_links l WHERE l.account_id = gateway_telemetry_nodes.account_id
			AND l.pubkey = gateway_telemetry_nodes.pubkey AND l.status = 'active' AND l.tier = 'verified')`, append(args, n.pubkey)...)
	if err != nil {
		log.Printf("[telemetry] updating %.8s failed: %v", n.pubkey, err)
		return
	}
	if k, err := res.RowsAffected(); err != nil || k != 1 {
		return // no longer opted in, or the owner's link ended
	}
	// An answer by flood counts against the budget of the observer that
	// asked (observer), not the row's now: a move or a route switch in the
	// answer window may have changed that.
	if flood {
		// Marked shared when the row's account does not own that
		// observer's node, as its requests are (checkDurable).
		if _, err := tx.ExecContext(ctx, `INSERT INTO gateway_telemetry_floods (at, pubkey, observer, shared)
			SELECT ?, ?, ?, CASE WHEN `+gateway.SQLVerifiedOwner("?", "?")+` THEN NULL ELSE 1 END`,
			now.Unix(), n.pubkey, observer, n.account, observer); err != nil {
			log.Printf("[telemetry] storing a flood answer failed: %v", err)
			return
		}
	}
	if p, ok := gateway.DecodeStatus(prev); ok {
		rates, _ := gateway.StatusRates(p, prevAt, cur, now.Unix())
		readings = append(readings, rates...)
	}
	if ans.neighbours != nil {
		if _, err := tx.ExecContext(ctx, `DELETE FROM gateway_telemetry_neighbours WHERE pubkey = ?`, n.pubkey); err != nil {
			log.Printf("[telemetry] replacing %.8s's neighbours failed: %v", n.pubkey, err)
			return
		}
		// A prefix twice in one answer (two keys alike in 6 bytes) keeps the
		// first, the stronger.
		for _, nb := range ans.neighbours.list {
			if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO gateway_telemetry_neighbours (pubkey, prefix, heard_secs, snr) VALUES (?, ?, ?, ?)`,
				n.pubkey, hex.EncodeToString(nb.Prefix), int64(nb.HeardSecs), nb.SNR); err != nil {
				log.Printf("[telemetry] storing a neighbour failed: %v", err)
				return
			}
		}
	}
	// Each reading under its series, the first of a second kept,
	// and its day row added to only when it went in. A series id found or
	// made here is kept only once the answer is committed: one rolled back
	// may be given to another series. The ids are read inside this
	// transaction, so the prune's removal of empty series (one write
	// connection, and its own transaction) is either wholly before or after.
	var found map[telemetrySeriesKey]int64
	var w *telemetryWriter
	if len(readings) > 0 {
		if w, err = newTelemetryWriter(ctx, tx); err != nil {
			log.Printf("[telemetry] storing a reading failed: %v", err)
			return
		}
		defer w.close()
	}
	for _, rd := range readings {
		key := telemetrySeriesKey{pubkey: n.pubkey, name: rd.Name, channel: rd.Channel}
		id, ok := found[key]
		if !ok {
			id, ok = t.series.get(key)
		}
		if !ok {
			if id, err = telemetrySeriesID(ctx, tx, key); err != nil {
				log.Printf("[telemetry] storing a reading failed: %v", err)
				return
			}
			if found == nil {
				found = map[telemetrySeriesKey]int64{}
			}
			found[key] = id
		}
		if _, err := w.store(id, now.Unix(), rd.Value); err != nil {
			log.Printf("[telemetry] storing a reading failed: %v", err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		log.Printf("[telemetry] storing an answer failed: %v", err)
		return
	}
	t.series.add(found, t.seriesLimit())
}

// seriesLimit is how many series ids the runner keeps: telemetrySeriesPerNode
// per opted-in repeater.
func (t *telemetryRunner) seriesLimit() int {
	t.mu.Lock()
	n := len(t.nodes)
	t.mu.Unlock()
	if n < 1 {
		n = 1
	}
	return n * telemetrySeriesPerNode
}

// sqlTelemetryLoad reads every opt-in row (t) with the shared rule's
// inputs for it, each by its keys (idx_links_one_active, the grants'
// primary key, the settings' primary key).
func sqlTelemetryLoad(read gateway.ScoutRead) string {
	return `SELECT pubkey, account_id, observer, COALESCE(last_try_at, 0),
		COALESCE(last_ok_at, 0), COALESCE(last_flood_at, 0), COALESCE(path_at, 0), COALESCE(sensors_at, 0), COALESCE(last_status_at, 0),
		COALESCE(owner_at, 0), COALESCE(neighbours_at, 0), COALESCE(firmware_at, 0), COALESCE(neighbours_answer_at, 0),
		owner_retry, neighbours_retry, COALESCE(clock_at, 0), COALESCE(clock_answer_at, 0), clock_retry,
		awaiting, misses, COALESCE(hop, ''), path_due, path_ok,
		` + read.SQLCols("t.account_id", "t.observer", "t.pubkey") + ` FROM gateway_telemetry_nodes t`
}

// loadNodes refreshes the opted-in repeaters from the table, keeping the
// shared secrets of the ones it already has. It loads only the rows the
// shared rule lets run (gateway.ScoutAccess: the account owns the
// observer's node, or the Scout's verified owners approved the repeater
// and its share for others is not 0; its inputs read per row by their keys,
// gateway.ScoutRead.SQLCols), and with gateway.allowCompanions set only
// those of the accounts of the listed companions (the rule's first line):
// the other rows stay, and are asked again once allowed. A row of an
// account that does not own its Scout is marked shared.
func (t *telemetryRunner) loadNodes(ctx context.Context) error {
	read := t.gw.scoutRead()
	q := sqlTelemetryLoad(read)
	var args []interface{}
	if t.gw.cfg.Restricted() {
		var in string
		in, args = t.gw.companionsIn()
		q += ` WHERE account_id IN (SELECT account_id FROM account_identities WHERE ` + in + `)`
	}
	rows, err := t.store.db.QueryContext(ctx, q, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	next := map[string]*telemetryNode{}
	for rows.Next() {
		n := &telemetryNode{}
		var owns, scoutOwned bool
		var grant string
		var stored int
		if err := rows.Scan(&n.pubkey, &n.account, &n.observer, &n.lastTry, &n.lastOK, &n.lastFlood, &n.pathAt, &n.sensorsAt, &n.statusAt,
			&n.ownerAt, &n.neighboursAt, &n.firmwareAt, &n.neighboursAnswerAt, &n.ownerRetry, &n.neighboursRetry,
			&n.clockAt, &n.clockAnswerAt, &n.clockRetry, &n.awaiting, &n.misses, &n.hop, &n.pathDue, &n.pathOK,
			&owns, &scoutOwned, &grant, &stored); err != nil {
			return err
		}
		if runs, _ := read.Finish(owns, scoutOwned, grant, stored).Runs(); !runs {
			continue
		}
		n.shared = !owns
		if _, ok := gateway.SplitHops(n.hop); ok {
			n.hopBytes, _ = hex.DecodeString(n.hop)
		}
		next[n.pubkey] = n
	}
	if err := rows.Err(); err != nil {
		return err
	}
	t.mu.Lock()
	old := t.nodes
	t.mu.Unlock()
	for pk, n := range next {
		if o := old[pk]; o != nil {
			n.pub, n.secret = o.pub, o.secret
			continue
		}
		pub, err := hex.DecodeString(pk)
		if err != nil || len(pub) != gateway.PubKeySize || pub[0] == t.id.PubKey[0] {
			// A repeater whose hash is our key's cannot tell our packets
			// from its answers; it is skipped.
			delete(next, pk)
			continue
		}
		secret, err := t.id.SharedSecret(pub)
		if err != nil {
			delete(next, pk)
			continue
		}
		n.pub, n.secret = pub, secret
	}
	byHash := map[byte][]*telemetryNode{}
	for _, n := range next {
		byHash[n.pub[0]] = append(byHash[n.pub[0]], n)
	}
	// A removed node's secret is left to the collector, not wiped: an
	// Observe on another goroutine may still be reading it.
	t.mu.Lock()
	t.nodes, t.byHash = next, byHash
	t.mu.Unlock()
	return nil
}

// applyQueue applies the opt-ins the server queued.
func (t *telemetryRunner) applyQueue(ctx context.Context) {
	pending, err := t.queue.PendingValues()
	if err != nil {
		log.Printf("[telemetry] reading the queue failed: %v", err)
		return
	}
	for _, rc := range pending {
		if rc.Err != nil {
			_ = t.queue.Discard(rc.Path)
			continue
		}
		res := t.apply(ctx, rc.Data)
		res.RequestID = rc.RequestID
		if err := t.queue.CompleteValue(rc.RequestID, res); err != nil {
			log.Printf("[telemetry] completing request %s failed: %v", rc.RequestID, err)
		}
	}
}

// apply checks one opt-in again and applies it.
func (t *telemetryRunner) apply(ctx context.Context, data []byte) gateway.QueueResult {
	refuse := func(reason string) gateway.QueueResult {
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reason}
	}
	var req gateway.TelemetryRequest
	if err := json.Unmarshal(data, &req); err != nil || req.Validate() != nil {
		return refuse(reasonBadRequest)
	}
	now := t.now()
	if age := now.Sub(time.UnixMilli(req.CreatedAt)); age > gateway.TelemetryRequestTTL || age < -gateway.TelemetryRequestTTL {
		return refuse(reasonExpired)
	}
	if req.Hide != nil {
		return t.applyVisibility(ctx, req.Target, *req.Hide, now)
	}
	if req.Grant != "" {
		return t.applyGrant(ctx, req, now)
	}
	if req.Setting != nil {
		return t.applySetting(ctx, req, now)
	}
	// The account may have lost access since the server took the request
	// (gateway.allowCompanions). Turning off still passes, as on the server,
	// and so does the owner's choice set to false; set to true it makes the
	// gateway act, as on does.
	switchOn := !req.On && req.AutoSwitch != nil && *req.AutoSwitch
	if (req.On || switchOn) && t.gw.accountClosed(ctx, req.AccountID) {
		return refuse(reasonGatewayClosed)
	}
	if owns, err := t.store.OwnsVerifiedLink(ctx, req.AccountID, req.Target); err != nil || !owns {
		return refuse(reasonNotOwner)
	}
	// The owner's choice alone, by a verified owner (to true
	// also one the gateway is open to, above): the row keeps its route and
	// its counts, so the choice can change while that route is not offered
	// or its observer is away, which is when it matters.
	if !req.On && req.AutoSwitch != nil {
		res, err := t.store.db.ExecContext(ctx, `UPDATE gateway_telemetry_nodes SET auto_switch = ? WHERE pubkey = ?`, *req.AutoSwitch, req.Target)
		if err != nil {
			return refuse(reasonBadRequest)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return refuse(reasonTelemetryNoNode)
		}
		return gateway.QueueResult{Status: telemetryStatusOK}
	}
	if !req.On {
		return t.applyOff(ctx, req.Target)
	}
	var role sql.NullString
	if err := t.store.db.QueryRowContext(ctx, `SELECT role FROM nodes WHERE public_key = ?`, req.Target).Scan(&role); err != nil ||
		strings.ToLower(strings.TrimSpace(role.String)) != "repeater" {
		return refuse(reasonNotRepeater)
	}
	// A repeater the site hides (the identity rule) is refused as one that
	// is not a repeater is, as the gateway's commands to it are.
	if hidden, err := t.targetHidden(ctx, req.Target); err != nil || hidden {
		return refuse(reasonNotRepeater)
	}
	if strings.EqualFold(req.Target[:2], hex.EncodeToString(t.id.PubKey[:1])) {
		return refuse(reasonSameHash)
	}
	// Through an observer whose node the account owns, as every command
	// (§9), or another owner's Scout whose verified owner approved the
	// repeater; an owner's pick of such a Scout otherwise asks its owners
	// (the row is stored and waits), a switch never does. Links and grants
	// may have changed since the server's check. Turning off, above, needs
	// neither.
	entry, reason, err := t.scoutEntry(ctx, req, now)
	if err != nil {
		log.Printf("[telemetry] reading the Scout's grant for %.8s failed: %v", req.Target, err)
		return refuse(gateway.ReasonObserverNotOwned)
	}
	if entry == gateway.EntryRefused {
		return refuse(reason)
	}
	if t.gw.blacklisted != nil && t.gw.blacklisted(req.Observer) {
		return refuse(reasonObserver)
	}
	st, err := t.store.ObserverDownlink(ctx, req.Observer)
	if err != nil || st.State != gateway.StateOn || st.V != gateway.ContractVersion || !t.gw.cfg.HasSource(st.Source) ||
		now.Sub(time.Unix(st.At, 0)) > t.gw.limits.ObserverFresh {
		return refuse(reasonObserver)
	}
	if req.Hop != "" {
		if ok, err := t.routeUsable(ctx, req.Hop, req.Target, req.Observer); err != nil || !ok {
			return refuse(reasonHopInvalid)
		}
	}
	if req.Auto != nil {
		return t.applySwitch(ctx, req, now)
	}
	// Turning it on (again) clears the back-off, but is no way to ask sooner:
	// the next request is due an interval after the last one MeshView sent
	// the repeater, through any observer, for any owner. Off and on again
	// would otherwise send one at once each time, and jump the queue for
	// the budget. Its last answer is taken from the stored readings.
	var lastTry, lastOK sql.NullInt64
	if err := t.store.db.QueryRowContext(ctx, `SELECT
		(SELECT MAX(published_at) FROM gateway_log WHERE created_at >= ? AND target = ? AND kind = ? AND payload_type = ?
			AND published_at IS NOT NULL),
		(`+sqlTelemetryLastAt+`)`,
		now.Add(-t.gw.cfg.TelemetryInterval()).Unix(), req.Target, logKindTelemetry, int(gateway.PayloadReq), req.Target).Scan(&lastTry, &lastOK); err != nil {
		return refuse(reasonBadRequest)
	}
	// A PATH goes first on a new row with a hop, and when the hop changes
	// (to none, too): the target may keep another way for our key. A new row
	// with no hop sends none first, as before; notePath sees an old way.
	var hop sql.NullString
	if req.Hop != "" {
		hop = sql.NullString{String: req.Hop, Valid: true}
	}
	// The owner's choice of the automatic switch comes with
	// each on. Picking a route clears the switch it replaces from the page;
	// switched_at stays for the page. enabled_at is set by each on, so no
	// switch takes a route the owner picked, Go back included, within
	// switchHours of the pick (applySwitch). The owner's own route is kept
	// apart, where a switch leaves it; a pick of a route the page offered
	// clears it.
	auto := req.AutoSwitch != nil && *req.AutoSwitch
	ownObserver := sql.NullString{String: req.Observer, Valid: req.Own}
	ownHops := sql.NullString{String: req.Hop, Valid: req.Own && req.Hop != ""}
	// The row, the request its pick makes and the one it leaves, in one
	// transaction.
	tx, err := t.store.db.BeginTx(ctx, nil)
	if err != nil {
		return refuse(reasonBadRequest)
	}
	defer tx.Rollback()
	from, err := rowObserverTx(ctx, tx, req.Target)
	if err != nil {
		return refuse(reasonBadRequest)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, hop, path_due, enabled_at, last_try_at, last_ok_at, auto_switch,
			own_observer, own_hops)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(pubkey) DO UPDATE SET account_id = excluded.account_id, observer = excluded.observer,
			path_due = CASE WHEN COALESCE(hop, '') != COALESCE(excluded.hop, '') THEN 1 ELSE path_due END,
			path_ok = CASE WHEN COALESCE(hop, '') != COALESCE(excluded.hop, '') THEN 0 ELSE path_ok END, hop = excluded.hop,
			enabled_at = excluded.enabled_at, last_try_at = excluded.last_try_at, last_error = NULL, awaiting = 0, misses = 0,
			auto_switch = excluded.auto_switch, switched_from_observer = NULL, switched_from_hop = NULL,
			own_observer = excluded.own_observer, own_hops = excluded.own_hops`,
		req.Target, req.AccountID, req.Observer, hop, hop.Valid, now.Unix(), lastTry, lastOK, auto, ownObserver, ownHops); err != nil {
		return refuse(reasonBadRequest)
	}
	if err := dropRequestTx(ctx, tx, from, req.Observer, req.Target); err != nil {
		return refuse(reasonBadRequest)
	}
	if entry == gateway.EntryRequest {
		if _, err := tx.ExecContext(ctx, sqlAskScout, req.Observer, req.Target, now.Unix()); err != nil {
			return refuse(reasonBadRequest)
		}
	}
	if err := tx.Commit(); err != nil {
		return refuse(reasonBadRequest)
	}
	if entry == gateway.EntryRequest {
		// Stored, and waiting for the Scout's owners.
		return gateway.QueueResult{Status: telemetryStatusOK, Reason: gateway.ReasonAwaitingApproval}
	}
	// Stored to run; an approved pair at a share of 0 stands still with
	// its reason (shared_limit) until the Scout's owners raise it.
	return gateway.QueueResult{Status: telemetryStatusOK, Reason: reason}
}

// applyOff turns the repeater's telemetry off: its row goes, and the
// request it made to a Scout with it, in one transaction.
func (t *telemetryRunner) applyOff(ctx context.Context, target string) gateway.QueueResult {
	refuse := func(reason string) gateway.QueueResult {
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reason}
	}
	tx, err := t.store.db.BeginTx(ctx, nil)
	if err != nil {
		return refuse(reasonBadRequest)
	}
	defer tx.Rollback()
	from, err := rowObserverTx(ctx, tx, target)
	if err != nil {
		return refuse(reasonBadRequest)
	}
	if from == "" {
		return refuse(reasonTelemetryNoNode)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM gateway_telemetry_nodes WHERE pubkey = ?`, target); err != nil {
		return refuse(reasonBadRequest)
	}
	if err := dropRequestTx(ctx, tx, from, "", target); err != nil || tx.Commit() != nil {
		return refuse(reasonBadRequest)
	}
	return gateway.QueueResult{Status: telemetryStatusOK}
}

// applySwitch applies an automatic switch of route the
// server's job queued, after the checks every opt-in has (owner, repeater,
// observer, hop). It is taken only for the owner it was made for, while
// the owner has the switch on, the row's route is still the one switched
// from, at least backoffAfter requests in a row went unanswered, and neither
// a switch nor the owner's pick of the route (enabled_at) came within
// switchHours. The back-off starts over on the new
// route, and a PATH goes first when the hop changes, as on the owner's
// change. The row keeps the route switched from, for the node page.
func (t *telemetryRunner) applySwitch(ctx context.Context, req gateway.TelemetryRequest, now time.Time) gateway.QueueResult {
	refuse := func(reason string) gateway.QueueResult {
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reason}
	}
	l := t.gw.cfg.TelemetryLimits()
	var account, observer, hop string
	var on bool
	var unanswered int
	var since int64 // the last switch or the owner's last pick, the later
	err := t.store.db.QueryRowContext(ctx, `SELECT account_id, observer, COALESCE(hop, ''), auto_switch, awaiting + misses,
		MAX(COALESCE(switched_at, 0), enabled_at)
		FROM gateway_telemetry_nodes WHERE pubkey = ?`, req.Target).Scan(&account, &observer, &hop, &on, &unanswered, &since)
	switch {
	case err == sql.ErrNoRows:
		return refuse(reasonTelemetryNoNode)
	case err != nil:
		return refuse(reasonBadRequest)
	case account != req.AccountID || !strings.EqualFold(observer, req.Auto.FromObserver) || hop != req.Auto.FromHop:
		return refuse(reasonRouteChanged)
	case !on, unanswered < l.BackoffAfter, now.Unix()-since < int64(l.SwitchInterval/time.Second):
		return refuse(reasonSwitchNotDue)
	}
	if t.afterSwitchRead != nil {
		t.afterSwitchRead()
	}
	var to sql.NullString
	if req.Hop != "" {
		to = sql.NullString{String: req.Hop, Valid: true}
	}
	// SQLite reads every right-hand side from the row as it was, so the
	// route switched from is the old one. The WHERE repeats every check
	// above, so it holds against a change between the read and here: an
	// answer that reset the count, the switch turned off, another switch or
	// another route.
	tx, err := t.store.db.BeginTx(ctx, nil)
	if err != nil {
		return refuse(reasonBadRequest)
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `UPDATE gateway_telemetry_nodes SET
			switched_from_observer = observer, switched_from_hop = hop, switched_at = ?,
			path_due = CASE WHEN COALESCE(hop, '') != COALESCE(?, '') THEN 1 ELSE path_due END,
			path_ok = CASE WHEN COALESCE(hop, '') != COALESCE(?, '') THEN 0 ELSE path_ok END,
			observer = ?, hop = ?, last_error = NULL, awaiting = 0, misses = 0
		WHERE pubkey = ? AND account_id = ? AND auto_switch = 1 AND observer = ? AND COALESCE(hop, '') = ?
			AND awaiting + misses >= ? AND ? - MAX(COALESCE(switched_at, 0), enabled_at) >= ?`,
		now.Unix(), to, to, req.Observer, to, req.Target, account, observer, hop,
		l.BackoffAfter, now.Unix(), int64(l.SwitchInterval/time.Second))
	if err != nil {
		return refuse(reasonBadRequest)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		// The one connection is the transaction's until it ends.
		tx.Rollback()
		return refuse(t.switchRefusal(ctx, req.Target, account, observer, hop))
	}
	// The route left takes its request along, as an owner's move does.
	if err := dropRequestTx(ctx, tx, observer, req.Observer, req.Target); err != nil || tx.Commit() != nil {
		return refuse(reasonBadRequest)
	}
	return gateway.QueueResult{Status: telemetryStatusOK}
}

// switchRefusal is why a switch the update did not take is refused: the
// route the switch was made for is still the row's (an answer, the switch
// turned off or another switch came between), or it is not.
func (t *telemetryRunner) switchRefusal(ctx context.Context, target, account, observer, hop string) string {
	var same int
	if err := t.store.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM gateway_telemetry_nodes
		WHERE pubkey = ? AND account_id = ? AND observer = ? AND COALESCE(hop, '') = ?`,
		target, account, observer, hop).Scan(&same); err == nil && same > 0 {
		return reasonSwitchNotDue
	}
	return reasonRouteChanged
}

// applyVisibility applies the admin's hide or show. Only the server's
// requireAPIKey handler queues one. The hide is its own row, so it outlives
// the owner opting out and in again.
func (t *telemetryRunner) applyVisibility(ctx context.Context, target string, hide bool, now time.Time) gateway.QueueResult {
	var err error
	if hide {
		if !t.gw.cfg.TelemetryAdminCanHide() {
			return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonHidingOff}
		}
		_, err = t.store.db.ExecContext(ctx, `INSERT INTO gateway_telemetry_hidden (pubkey, hidden_at) VALUES (?, ?)
			ON CONFLICT(pubkey) DO NOTHING`, target, now.Unix())
	} else {
		_, err = t.store.db.ExecContext(ctx, `DELETE FROM gateway_telemetry_hidden WHERE pubkey = ?`, target)
	}
	if err != nil {
		log.Printf("[telemetry] changing the visibility of %.8s failed: %v", target, err)
		return gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonBadRequest}
	}
	return gateway.QueueResult{Status: telemetryStatusOK}
}

// pruneTelemetry drops readings past the retention (in slices, with their
// day rows and the series left empty; pruneTelemetryReadings), the rows
// whose owner's link ended with the Scout requests no row waits on any
// more (pruneScoutRequests), and stale result files of the opt-in queue. ids is the running telemetry's series
// ids, nil while it is off.
func pruneTelemetry(ctx context.Context, store *Store, q *channelregistry.Queue, ids *telemetrySeriesIDs, now time.Time, retention time.Duration) {
	if res, err := pruneTelemetryReadings(ctx, store.db, ids, now.Add(-retention).Unix()); err != nil {
		log.Printf("[telemetry] pruning readings failed: %v", err)
	} else if res.slices > 1 {
		log.Printf("[telemetry] pruned %d readings and %d day rows in %d slices, and %d series left empty", res.readings, res.days, res.slices, res.series)
	}
	if _, err := store.db.ExecContext(ctx, `DELETE FROM gateway_telemetry_floods WHERE at < ?`, now.Add(-telemetryFloodKeep).Unix()); err != nil {
		log.Printf("[telemetry] pruning flood answers failed: %v", err)
	}
	// Collecting stops with the owner's link; runNode stops a due repeater
	// at once, this the ones that are not due.
	if res, err := store.db.ExecContext(ctx, `DELETE FROM gateway_telemetry_nodes WHERE NOT EXISTS (SELECT 1 FROM account_node_links l
		WHERE l.account_id = gateway_telemetry_nodes.account_id AND l.pubkey = gateway_telemetry_nodes.pubkey
		AND l.status = 'active' AND l.tier = 'verified')`); err != nil {
		log.Printf("[telemetry] stopping repeaters whose link ended failed: %v", err)
	} else if k, _ := res.RowsAffected(); k > 0 {
		log.Printf("[telemetry] %d repeater(s) stopped: the owner's link ended", k)
	}
	// A request goes with its row too (pruneScoutRequests).
	pruneScoutRequests(ctx, store.db)
	// A repeater's neighbours go with it: opted out, or its link ended. The
	// server shows them only while it is opted in, so this is tidying.
	if _, err := store.db.ExecContext(ctx, `DELETE FROM gateway_telemetry_neighbours
		WHERE pubkey NOT IN (SELECT pubkey FROM gateway_telemetry_nodes)`); err != nil {
		log.Printf("[telemetry] pruning neighbours failed: %v", err)
	}
	if _, err := q.Prune(now, telemetryResultTTL, telemetryMaxResult); err != nil {
		log.Printf("[telemetry] pruning the queue failed: %v", err)
	}
}

// startTelemetryRetention keeps the retention while telemetry is not
// running (the gateway or its telemetry is off): at once, then every
// interval.
func startTelemetryRetention(store *Store, retention, every time.Duration) (stop func()) {
	q := channelregistry.NewQueue(gateway.TelemetryQueueDir(store.path))
	return runEvery(every, func(ctx context.Context) { pruneTelemetry(ctx, store, q, nil, time.Now(), retention) })
}

// telemetryKeyPath is the key file next to the database at dbPath.
func telemetryKeyPath(dbPath string) string {
	return filepath.Join(filepath.Dir(dbPath), TelemetryKeyFile)
}

// startTelemetry loads (or makes) the key, publishes its public half, reads
// the opt-in queue every second and runs the runner every 30 s. nil when it
// cannot start; the gateway runs on.
func startTelemetry(gw *gatewayRunner) (stop func()) {
	id, err := loadOrCreateTelemetryKey(telemetryKeyPath(gw.store.path))
	if err != nil {
		log.Printf("[telemetry] off: %v", err)
		return nil
	}
	tr := newTelemetryRunner(gw, id)
	if err := tr.PublishKey(context.Background()); err != nil {
		log.Printf("[telemetry] off: storing the public key failed: %v", err)
		return nil
	}
	telemetryHook.Store(tr)
	stopRun := tr.Start(time.Second, gateway.TelemetryRunTick)
	log.Printf("[telemetry] on, every %v, key %X", tr.interval, id.PubKey[:4])
	return func() {
		telemetryHook.Store(nil)
		stopRun()
	}
}

// Start applies queued opt-ins every queueTick and runs the runner every
// runTick, until stopped. One goroutine: the two never overlap.
func (t *telemetryRunner) Start(queueTick, runTick time.Duration) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		queue := time.NewTicker(queueTick)
		defer queue.Stop()
		run := time.NewTicker(runTick)
		defer run.Stop()
		t.RunOnce(ctx)
		for {
			select {
			case <-ctx.Done():
				return
			case <-queue.C:
				t.applyQueue(ctx)
			case <-run.C:
				t.RunOnce(ctx)
			}
		}
	}()
	return func() { cancel(); <-done }
}
