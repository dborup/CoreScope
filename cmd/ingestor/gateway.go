package main

// Gateway downlink, ingestor side (docs/specs/gateway-downlink.md).
//
// The read-only server checks a signed-in account's request and drops a
// queue file; this process is the only writer and the only MQTT client, so
// it re-checks the request, writes the audit log, enforces the durable
// limits and publishes the command over a connection of its own (the broker
// closes a connection whose publish it refuses, and that must never take
// ingest with it). Results come back on .../txresult and update the log;
// the server streams them to browsers by polling gateway_log.seq.

import (
	"bytes"
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"strings"
	"sync"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
	"github.com/eclipse/paho.mqtt.golang/packets"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/gateway"
)

// GatewayEnabled reports whether the gateway runs: gateway.enabled and
// accounts.enabled, both off by default.
func (c *Config) GatewayEnabled() bool {
	return c != nil && c.Accounts.Requested() && c.Gateway.Requested()
}

// Reasons the ingestor refuses a request with. Packet-rule reasons come
// from gateway.Reason.
const (
	reasonBadRequest   = "bad_request"
	reasonExpired      = "expired"
	reasonCliDisabled  = "cli_disabled"
	reasonNoSource     = "no_source"
	reasonObserver     = "observer_unavailable"
	reasonObserverBusy = "observer_busy"
	// reasonSourceDown: the source's publisher has no open connection (at
	// start it connects in the background). The telemetry runner checks it
	// before the gateway: then, like reasonObserverBusy, nothing goes out
	// or is logged. A command whose publish finds no connection is
	// publish_failed with it, and its slot is given back.
	reasonSourceDown   = "source_not_connected"
	reasonNotOwner     = "not_verified_owner"
	reasonSeen         = "seen_before"
	reasonAccountLimit = "account_limit"
	reasonFloodLimit   = "flood_limit"
	reasonInstanceCap  = "instance_limit"
	reasonCliLimit     = "cli_limit" // the account's gateway.cliPerHour, counted from the log
	reasonPublish      = "publish_failed"
	// reasonPublishTimeout: no PUBACK came within the publisher's timeout.
	// The broker may have the command and the observer may send it, so the
	// delivery is unknown, not failed (status publish_failed with this
	// reason; contract §9).
	reasonPublishTimeout = "publish_timeout"
	// reasonTelemetryLimit: background telemetry's own budget is used up
	// (gateway.telemetry.instancePerHour / observerPerHour). The telemetry
	// runner waits before it gets here; this is the durable check behind it.
	reasonTelemetryLimit = "telemetry_limit"
	// reasonGatewayClosed: gateway.allowCompanions no longer allows the
	// account, or that cannot be read. The server checked it when it took
	// the request; the account may have lost access since.
	reasonGatewayClosed = "gateway_closed"
)

// logKindTelemetry marks gateway_log rows of MeshView's background telemetry.
// Only this process sets it, in-process (handleAs): a queue file
// has no field for it, so a browser command is never counted as telemetry.
// Browser commands are kind NULL.
const logKindTelemetry = gateway.LogKindTelemetry

// gatewayPublisher sends one command. Publish returns once the broker
// acknowledged it (QoS 1) or failed. Connected reports an open connection:
// a Publish without one fails before anything goes out.
type gatewayPublisher interface {
	Publish(topic string, payload []byte) error
	Connected() bool
}

type gatewayRunner struct {
	store      *Store
	queue      *channelregistry.Queue
	cfg        *gateway.Config
	limits     gateway.Limits
	publishers map[string]gatewayPublisher // by mqttSources name
	// secrets is each source's secrets by name (gatewaySecrets), masked in
	// what its publisher's errors say before they are logged (errForLog).
	secrets map[string][]string
	now     func() time.Time
	// blacklisted reports an observer in observerBlacklist (nil: none). Its
	// messages are dropped, but its last downlink state stays in the table.
	blacklisted func(string) bool
	// hidden is the identity rule (nodeBlacklist, observerBlacklist and
	// hiddenNamePrefixes, as ownertrend.Visibility reads them the server's
	// way): a repeater in between it hides is refused as an unknown one is.
	// nil: none hidden.
	hidden func(pubkey string, names ...string) bool
	// handleMu makes a request's checks and the insert of its log row one
	// step (reserve): background telemetry calls handleAs from its own
	// goroutine, and the spacing and limit checks read the log before the
	// insert that would change them. The publish, which may wait for the
	// broker up to the publisher's timeout, runs outside it.
	handleMu sync.Mutex
}

func newGatewayRunner(store *Store, cfg *gateway.Config, publishers map[string]gatewayPublisher) *gatewayRunner {
	return &gatewayRunner{
		store:      store,
		queue:      channelregistry.NewQueue(gateway.QueueDir(store.path)),
		cfg:        cfg,
		limits:     cfg.Limits(),
		publishers: publishers,
		now:        time.Now,
	}
}

// RunOnce handles every waiting request. It checks and reserves them in
// submission order (reserve), then publishes those that passed side by
// side, and returns once every publish has ended. So a broker that is slow
// to acknowledge holds up no other command of the same round, also not one
// through another source; one that arrives meanwhile waits for the round
// to end, at most the publisher's timeout, once, which stays well under
// gateway.RequestTTL. Stop (Start) waits for the publishes in flight. The
// queue holds at most gateway.MaxQueued requests, so at most that many
// publishes run at once.
func (g *gatewayRunner) RunOnce(ctx context.Context) {
	pending, err := g.queue.PendingValues()
	if err != nil {
		log.Printf("[gateway] reading the queue failed: %v", err)
		return
	}
	var publishing sync.WaitGroup
	defer publishing.Wait()
	for _, rc := range pending {
		if ctx.Err() != nil {
			return
		}
		if rc.Err != nil {
			log.Printf("[gateway] discarding an unreadable request: %v", rc.Err)
			_ = g.queue.Discard(rc.Path)
			continue
		}
		c, res, ok := g.reserve(ctx, rc.Data, "")
		if !ok {
			g.complete(rc.RequestID, res)
			continue
		}
		publishing.Add(1)
		go func(id string, c gatewaySend) {
			defer publishing.Done()
			g.complete(id, g.publish(ctx, c))
		}(rc.RequestID, c)
	}
}

// complete writes a queued request's result, which takes it off the queue.
func (g *gatewayRunner) complete(id string, res gateway.QueueResult) {
	res.RequestID = id
	if err := g.queue.CompleteValue(id, res); err != nil {
		log.Printf("[gateway] completing request %s failed: %v", id, err)
	}
}

// handle checks one browser request, logs it and publishes it, in one
// call: what RunOnce does for a queued request in two steps. It never
// trusts the queue file: every rule the server applied that matters for
// safety is applied again, and the limits are counted from the durable log.
func (g *gatewayRunner) handle(ctx context.Context, data []byte) gateway.QueueResult {
	return g.handleAs(ctx, data, "")
}

// handleAs is handle for a kind of command: "" for a browser's (the queue),
// logKindTelemetry for the telemetry runner's, which counts against
// telemetry's own budget instead of the account's and the instance's.
func (g *gatewayRunner) handleAs(ctx context.Context, data []byte, kind string) gateway.QueueResult {
	c, res, ok := g.reserve(ctx, data, kind)
	if !ok {
		return res
	}
	return g.publish(ctx, c)
}

// gatewaySend is a command that passed the checks and holds its slot: its
// log row is in, as published.
type gatewaySend struct {
	req     gateway.Request
	info    gateway.Info
	size    int // the packet's length in bytes
	pub     gatewayPublisher
	payload []byte
}

// reserve checks one request and, when it passes, writes its log row as
// published. From then on the row is the command's slot: every limit and
// the observer's spacing count it. Under handleMu, so two commands never
// pass on one slot. ok is false when the request was refused; res is then
// the answer.
func (g *gatewayRunner) reserve(ctx context.Context, data []byte, kind string) (c gatewaySend, res gateway.QueueResult, ok bool) {
	g.handleMu.Lock()
	defer g.handleMu.Unlock()
	var req gateway.Request
	if err := json.Unmarshal(data, &req); err != nil {
		// A file that does not parse has nothing to log.
		return c, gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonBadRequest}, false
	}
	now := g.now()
	tx, info, rule := gateway.CheckHex(req.TX)
	entry := gatewayLogEntry{
		ID: req.RequestID, CreatedAt: now.Unix(), AccountID: req.AccountID, Observer: req.Observer,
		Target: req.Target, Source: req.Source, Route: info.Route, PayloadType: info.PayloadType,
		Len: len(tx), PacketHash: ComputeContentHash(req.TX), SenderKey: info.SenderKey, Kind: kind, Via: req.Via,
		SiteAdmin: req.SiteAdmin,
	}
	refuse := func(reason string) (gatewaySend, gateway.QueueResult, bool) {
		entry.Status, entry.Reason = gateway.StatusRefused, reason
		if err := g.store.InsertGatewayLog(ctx, entry); err != nil {
			log.Printf("[gateway] logging refused request %s failed: %v", req.RequestID, err)
		}
		return c, gateway.QueueResult{Status: gateway.StatusRefused, Reason: reason}, false
	}

	// One that parses but does not validate is logged as any refusal is,
	// with the fields it has (missing ones empty), when its id can be the
	// row's: a command id, as every row's is. Without one it is not logged.
	if req.Validate() != nil {
		if !gateway.ValidCommandID(req.RequestID) {
			return c, gateway.QueueResult{Status: gateway.StatusRefused, Reason: reasonBadRequest}, false
		}
		return refuse(reasonBadRequest)
	}
	if age := now.Sub(time.UnixMilli(req.CreatedAt)); age > gateway.RequestTTL || age < -gateway.RequestTTL {
		return refuse(reasonExpired)
	}
	if rule != gateway.OK {
		return refuse(string(rule))
	}
	if info.PayloadType == gateway.PayloadTxtMsg && !g.cfg.AllowCli {
		return refuse(reasonCliDisabled)
	}
	// CLI only through the admin console's listener (§9). The server marks
	// the request; a queue file is never trusted further than that.
	if info.PayloadType == gateway.PayloadTxtMsg && req.Via != gateway.ViaConsole {
		return refuse(gateway.ReasonCliConsoleOnly)
	}
	if !strings.EqualFold(fmt.Sprintf("%02x", info.DestHash), req.Target[:2]) {
		return refuse(reasonBadRequest)
	}
	pub := g.publishers[req.Source]
	if pub == nil || !g.cfg.HasSource(req.Source) {
		return refuse(reasonNoSource)
	}
	reason, shared := g.checkDurable(ctx, req, info, variantHashes(tx), now, kind)
	entry.Shared = shared
	if reason != "" {
		return refuse(reason)
	}

	exp := now.Add(gateway.CommandTTL).Unix()
	entry.Status, entry.Exp = gateway.StatusPublished, exp
	payload, _ := json.Marshal(gateway.Command{V: gateway.ContractVersion, ID: req.RequestID, TX: strings.ToLower(req.TX), Exp: exp})
	// The log row goes in before the publish, so a crash in between leaves
	// a trace of a command that may have gone out.
	entry.PublishedAt = now.Unix()
	if err := g.store.InsertGatewayLog(ctx, entry); err != nil {
		log.Printf("[gateway] logging request %s failed, not publishing: %v", req.RequestID, err)
		return c, gateway.QueueResult{Status: gateway.StatusRefused, Reason: "log_failed"}, false
	}
	return gatewaySend{req: req, info: info, size: len(tx), pub: pub, payload: payload}, res, true
}

// publish hands a reserved command to its broker and marks the log row
// when that fails. It runs outside handleMu, and RunOnce runs each queued
// command's publish on its own goroutine, so a broker that is slow to
// acknowledge holds up neither background telemetry nor another browser's
// command.
func (g *gatewayRunner) publish(ctx context.Context, c gatewaySend) gateway.QueueResult {
	req := c.req
	res := g.sendCommand(ctx, c.pub, req.RequestID, req.Observer, req.Source, c.payload)
	if res.Status == gateway.StatusPublished {
		log.Printf("[gateway] published %s through observer %.8s via %s (type %d, route %d, %d bytes)",
			req.RequestID, req.Observer, req.Source, c.info.PayloadType, c.info.Route, c.size)
	}
	return res
}

// sendCommand hands payload, whose log row id is in as published, to pub
// on observer's command topic, and marks the row when that fails. The mark
// is one statement that changes the row's status only: a check that reads
// the row before it still counts the slot. A packet command and an update
// message (updateRunner) go out by it alike.
func (g *gatewayRunner) sendCommand(ctx context.Context, pub gatewayPublisher, id, observer, source string, payload []byte) gateway.QueueResult {
	err := pub.Publish(gateway.CommandTopic(observer), payload)
	if err == nil {
		return gateway.QueueResult{Status: gateway.StatusPublished}
	}
	log.Printf("[gateway] publishing %s through %s failed: %s", id, source, errForLog(err, g.secrets[source]...))
	reason, mark := reasonPublish, g.store.MarkGatewayPublishFailed
	switch {
	case errors.Is(err, errPublishTimeout):
		// No PUBACK in time: the broker may have it, so it may still go out.
		reason = reasonPublishTimeout
	case errors.Is(err, errNotConnected):
		// No broker got it: the slot goes back.
		reason, mark = reasonSourceDown, g.store.MarkGatewayNotSent
	}
	if err := mark(ctx, id, reason); err != nil {
		log.Printf("[gateway] marking %s failed: %v", id, err)
	}
	return gateway.QueueResult{Status: gateway.StatusPublishFailed, Reason: reason}
}

// companionsIn is gateway.allowCompanions as a condition on
// account_identities.pubkey, with its arguments. With no valid key the
// list holds only the empty string, which matches no account.
func (g *gatewayRunner) companionsIn() (string, []interface{}) {
	keys, _ := g.cfg.Companions()
	args := make([]interface{}, len(keys))
	for i, k := range keys {
		args[i] = k
	}
	return `pubkey IN (''` + strings.Repeat(", ?", len(keys)) + `)`, args
}

// accountClosed reports whether gateway.allowCompanions leaves aid out, as
// the server's gatewayClosedTo does. A read that fails counts as closed.
// With no list it reads nothing.
func (g *gatewayRunner) accountClosed(ctx context.Context, aid string) bool {
	if !g.cfg.Restricted() {
		return false
	}
	in, args := g.companionsIn()
	var n int
	if err := g.store.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_identities WHERE account_id = ? AND `+in,
		append([]interface{}{aid}, args...)...).Scan(&n); err != nil {
		log.Printf("[gateway] allowCompanions check failed: %v", err)
		return true
	}
	return n == 0
}

// checkDurable applies the checks that must hold across server restarts:
// the account's link, the observer's reported state, packets seen before,
// and the limits. hashes are the packet's content hashes under every type
// it could be replayed as (variantHashes). A browser's command counts
// against the account and the instance; telemetry against its own budget.
// shared is true for a telemetry request the shared rule lets through an
// observer the account does not own (another owner's approved Scout): it
// counts in that Scout's share for others, and its log row is marked.
func (g *gatewayRunner) checkDurable(ctx context.Context, req gateway.Request, info gateway.Info, hashes []string, now time.Time, kind string) (reason string, shared bool) {
	// So may the account's access (gateway.allowCompanions).
	if g.accountClosed(ctx, req.AccountID) {
		return reasonGatewayClosed, false
	}
	cli := info.PayloadType == gateway.PayloadTxtMsg
	// A site admin's Ping and Guest status, marked so by the server, may go
	// to a repeater and through an observer the account has no link to:
	// only when this instance's own gateway.siteAdminAccounts names the
	// account, never CLI and never telemetry. The console's listener never
	// marks one (Validate). The same limits follow (§9, Q10).
	admin := req.SiteAdmin && !cli && kind != logKindTelemetry && g.cfg.SiteAdmin(req.AccountID)
	if !admin {
		// The link may have ended between the server's check and this one.
		if owns, err := g.store.OwnsVerifiedLink(ctx, req.AccountID, req.Target); err != nil || !owns {
			return reasonNotOwner, false
		}
		// Every command goes only through an observer whose node the
		// account owns, and that link may have ended as well (§9). Only
		// telemetry's own requests may also go through another owner's
		// Scout, by the shared rule (its verified owners approved the
		// repeater, sharing on, the share not 0), read again here: a stop
		// between the round's load and this send is refused with its
		// reason, no try (waitsForNextTick).
		owns, err := g.store.OwnsVerifiedLink(ctx, req.AccountID, strings.ToLower(req.Observer))
		if err != nil {
			return gateway.ReasonObserverNotOwned, false
		}
		if !owns {
			if kind != logKindTelemetry {
				return gateway.ReasonObserverNotOwned, false
			}
			a, err := g.scoutRead().Access(ctx, g.store.db, req.AccountID, req.Observer, req.Target)
			if err != nil {
				return gateway.ReasonObserverNotOwned, false
			}
			if runs, why := a.Runs(); !runs {
				return why, false
			}
			shared = true
		}
	}
	if g.blacklisted != nil && g.blacklisted(req.Observer) {
		return reasonObserver, shared
	}
	st, err := g.store.ObserverDownlink(ctx, req.Observer)
	if err != nil || st.State != gateway.StateOn || st.V != gateway.ContractVersion || st.Source != req.Source ||
		now.Sub(time.Unix(st.At, 0)) > g.limits.ObserverFresh {
		return reasonObserver, shared
	}
	// Its slot must let the reply (a TXT_MSG) through, as its status says.
	if cli && !st.CLI {
		return gateway.ReasonObserverNoCli, shared
	}
	if seen, err := g.store.GatewayPacketSeen(ctx, hashes); err != nil || seen {
		return reasonSeen, shared
	}
	hourAgo := now.Add(-time.Hour).Unix()
	if kind == logKindTelemetry {
		if ok, err := g.telemetryAllowed(ctx, req.Observer, now, shared); err != nil || !ok {
			return reasonTelemetryLimit, shared
		}
	} else {
		n, err := g.store.CountGatewaySent(ctx, "account_id", req.AccountID, hourAgo)
		if err != nil || n >= g.limits.AccountPerHour {
			return reasonAccountLimit, shared
		}
	}
	if cli {
		n, err := g.store.CountGatewayCli(ctx, req.AccountID, hourAgo)
		if err != nil || n >= g.limits.CliPerHour {
			return reasonCliLimit, shared
		}
	}
	if info.Flood {
		n, err := g.store.CountGatewayFloods(ctx, req.AccountID, req.Target, now.Add(-g.limits.FloodLoginEvery).Unix())
		if err != nil || n > 0 {
			return reasonFloodLimit, shared
		}
	}
	if kind != logKindTelemetry {
		n, err := g.store.CountGatewaySent(ctx, "", "", hourAgo)
		if err != nil || n >= g.limits.InstancePerHour {
			return reasonInstanceCap, shared
		}
	}
	last, err := g.store.LastGatewayPublish(ctx, req.Observer)
	if err != nil || (last > 0 && now.Sub(time.Unix(last, 0)) < g.limits.ObserverSpacing) {
		return reasonObserverBusy, shared
	}
	return "", shared
}

// telemetryAllowed reports whether background telemetry may send one more
// command through observer: its own budget for the instance and for the
// observer, over the last hour, answers by flood included; for a shared
// request (a row of another account) the Scout's share for others too.
func (g *gatewayRunner) telemetryAllowed(ctx context.Context, observer string, now time.Time, shared bool) (bool, error) {
	read := g.scoutRead()
	l := read.Limits
	since := now.Add(-time.Hour).Unix()
	n, err := g.store.CountTelemetrySpend(ctx, "", since)
	if err != nil || n >= l.InstancePerHour {
		return false, err
	}
	n, err = g.store.CountTelemetrySpend(ctx, observer, since)
	if err != nil || n >= l.ObserverPerHour || !shared {
		return err == nil && n < l.ObserverPerHour, err
	}
	stored, err := read.StoredShare(ctx, g.store.db, observer)
	if err != nil {
		return false, err
	}
	n, err = g.store.CountTelemetrySharedSpend(ctx, observer, since)
	return err == nil && n < l.SharedLimit(stored), err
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

// Prune drops old log rows and stale queue files.
func (g *gatewayRunner) Prune(ctx context.Context) {
	pruneGatewayLog(ctx, g.store, g.now(), g.limits.LogRetention)
	if _, err := g.queue.Prune(g.now(), 10*time.Minute, 1000); err != nil {
		log.Printf("[gateway] pruning the queue failed: %v", err)
	}
}

// pruneGatewayLog drops audit log rows older than the retention. An
// update the Scout answered started stays for the longest per-Scout limit,
// which counts it, also when the retention is shorter.
func pruneGatewayLog(ctx context.Context, store *Store, now time.Time, retention time.Duration) {
	keepStarted := now.Add(-gateway.MaxUpdatePerScoutHours * time.Hour).Unix()
	if n, err := store.PruneGatewayLog(ctx, now.Add(-retention).Unix(), keepStarted); err != nil {
		log.Printf("[gateway] pruning the log failed: %v", err)
	} else if n > 0 {
		log.Printf("[gateway] pruned %d log rows older than %s", n, retention)
	}
}

// startGatewayLogRetention prunes the audit log while the gateway is off,
// so turning the gateway off does not keep its log past the retention.
func startGatewayLogRetention(store *Store, retention, every time.Duration) (stop func()) {
	return runEvery(every, func(ctx context.Context) { pruneGatewayLog(ctx, store, time.Now(), retention) })
}

// runEvery calls fn at once and then every interval, until stopped; stop
// waits for a call in progress.
func runEvery(every time.Duration, fn func(context.Context)) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			fn(ctx)
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

// Start runs RunOnce every tick and Prune every pruneEvery until stopped.
func (g *gatewayRunner) Start(tick, pruneEvery time.Duration) (stop func()) {
	return startLoop(tick, pruneEvery, g.RunOnce, g.Prune)
}

// startLoop calls run every tick, and prune after the first run and then
// every pruneEvery, until stopped; stop waits for a call in progress.
func startLoop(tick, pruneEvery time.Duration, run, prune func(context.Context)) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(tick)
		defer t.Stop()
		lastPrune := time.Time{}
		for {
			run(ctx)
			if time.Since(lastPrune) >= pruneEvery {
				prune(ctx)
				lastPrune = time.Now()
			}
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

// --- status and results ----------------------------------------------------

// extractDownlinkStatus reads the downlink object from a status payload, or
// nil when there is none or it does not have the contract's shape. The
// byte check keeps the second decode off every other status message.
func extractDownlinkStatus(payload []byte) *gateway.DownlinkStatus {
	if !bytes.Contains(payload, []byte(`"downlink"`)) {
		return nil
	}
	var env struct {
		Downlink *gateway.DownlinkStatus `json:"downlink"`
	}
	if json.Unmarshal(payload, &env) != nil || !env.Downlink.Valid() {
		return nil
	}
	return env.Downlink
}

// storeDownlinkStatus stores the downlink object of a live status, or clears
// the stored state when the status has none (§6: no object, no support).
// Only a configured downlink source counts, and only a status whose
// origin_id is the observer of its topic: the downlink source's broker
// checks origin_id against the device, another broker may not, and the
// state decides where commands go (§9). The firmware puts the object only
// on the status of the slot that has downlink, so a status without one
// clears only a state that came through the same source.
func storeDownlinkStatus(store *Store, gw *gateway.Config, sourceName, observerID, originID string, payload []byte, now time.Time) error {
	key := gatewayStatusKey(gw, sourceName, observerID, originID)
	if key == "" {
		return nil
	}
	if d := extractDownlinkStatus(payload); d != nil {
		return store.UpdateObserverDownlink(observerID, sourceName, d, now)
	}
	return store.ClearObserverDownlink(key, sourceName)
}

// gatewayStatusKey is the observer's key (64 uppercase hex) when a live
// status may change gateway state: it came through a configured downlink
// source and its origin_id is the observer of its topic. "" otherwise.
func gatewayStatusKey(gw *gateway.Config, sourceName, observerID, originID string) string {
	if !gw.HasSource(sourceName) {
		return ""
	}
	key := gateway.NormalizeKey(observerID)
	if key == "" || gateway.NormalizeKey(originID) != key {
		return ""
	}
	return key
}

// handleTxResult stores an observer's result for a command this instance
// sent. Results for unknown ids (another instance's, or forged), from any
// observer but the one the command went to, or through any source but the
// one it was published through are ignored. The id alone is no secret: the
// observer, and anyone it shares its broker traffic with, sees it. While
// updates are on, a started through a downlink source for an id no row has
// is logged as nobody's request (LogUnknownStarted).
func handleTxResult(store *Store, gw *gateway.Config, tag, sourceName, topicKey string, payload []byte, now time.Time) {
	var res gateway.Result
	if err := json.Unmarshal(payload, &res); err != nil {
		return
	}
	key := gateway.NormalizeKey(topicKey)
	if key == "" || res.V < 1 || gateway.NormalizeKey(res.OriginID) != key ||
		!gateway.ValidCommandID(res.ID) || !gateway.IsObserverStatus(res.Status) {
		return
	}
	res.Sanitize()
	ctx := context.Background()
	updated, err := store.ApplyGatewayResult(ctx, key, sourceName, res, now)
	if err != nil {
		log.Printf("MQTT [%s] gateway result error: %v", tag, err)
		return
	}
	if !updated && res.Status == gateway.StatusStarted && gw.UpdatesRequested() && gw.HasSource(sourceName) {
		if logged, err := store.LogUnknownStarted(ctx, key, sourceName, res, now); err != nil {
			log.Printf("MQTT [%s] gateway unknown started error: %v", tag, err)
		} else if logged {
			log.Printf("MQTT [%s] gateway started %s from %.8s, which no request has", tag, res.ID, key)
		}
		return
	}
	if updated {
		log.Printf("MQTT [%s] gateway result %s from %.8s: %s %s", tag, res.ID, key, res.Status, res.Reason)
	}
}

// --- store ------------------------------------------------------------------

type gatewayLogEntry struct {
	ID          string
	CreatedAt   int64
	AccountID   string
	Observer    string
	Target      string
	Source      string
	Route       int
	PayloadType int
	Len         int
	PacketHash  string
	SenderKey   string
	Status      string
	Reason      string
	Exp         int64
	PublishedAt int64
	Kind        string // "" for a browser's command, logKindTelemetry, gateway.LogKindUpdate
	Via         string // gateway.ViaConsole, or "" for the main app's listener
	SiteAdmin   bool   // the server's mark (site_admin 1, else NULL); a refused row keeps it
	// Shared marks a telemetry request for a row whose account did not own
	// the observer's node when it went out (shared 1, else NULL): others'
	// share of a Scout's budget counts these (checkDurable).
	Shared bool
	// FirmwareBefore is the build a Scout reported when its update was
	// published (an update row only; "" stores NULL).
	FirmwareBefore string
}

// nextSeq is the statement fragment that gives a row the next seq. The
// ingestor is the only writer and SQLite runs one statement at a time, so
// MAX+1 inside the statement cannot repeat (the unique index would refuse).
const nextSeq = `(SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_log)`

// nullTrue is 1 for true and NULL for false: a mark column.
func nullTrue(v bool) interface{} {
	if v {
		return 1
	}
	return nil
}

func nullInt64(v int64) interface{} {
	if v == 0 {
		return nil
	}
	return v
}

func (s *Store) InsertGatewayLog(ctx context.Context, e gatewayLogEntry) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target,
		source, route, payload_type, len, packet_hash, sender_key, status, reason, exp, published_at, kind, via, site_admin,
		firmware_before, shared)
		VALUES (?, `+nextSeq+`, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		e.ID, e.CreatedAt, e.AccountID, e.Observer, e.Target, e.Source, e.Route, e.PayloadType, e.Len,
		e.PacketHash, nullString(e.SenderKey), e.Status, nullString(e.Reason), nullInt64(e.Exp), nullInt64(e.PublishedAt),
		nullString(e.Kind), nullString(e.Via), nullTrue(e.SiteAdmin), nullString(e.FirmwareBefore), nullTrue(e.Shared))
	return err
}

// MarkGatewayPublishFailed marks a published command whose publish failed.
// A result that already arrived (the broker took it after all) wins.
func (s *Store) MarkGatewayPublishFailed(ctx context.Context, id, reason string) error {
	return s.markGatewayPublishFailed(ctx, id, reason, "")
}

// MarkGatewayNotSent marks a published command whose publish found no
// open connection, so no broker got it, and gives its slot back: without
// published_at it counts against no limit, no telemetry budget and no
// observer spacing. A result that already arrived wins, as above.
func (s *Store) MarkGatewayNotSent(ctx context.Context, id, reason string) error {
	return s.markGatewayPublishFailed(ctx, id, reason, `, published_at = NULL`)
}

// markGatewayPublishFailed sets the status publish_failed and reason, and
// the constant SQL in set besides.
func (s *Store) markGatewayPublishFailed(ctx context.Context, id, reason, set string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE gateway_log SET status = ?, reason = ?`+set+`, seq = `+nextSeq+`
		WHERE id = ? AND status = ? AND result_at IS NULL`,
		gateway.StatusPublishFailed, nullString(reason), id, gateway.StatusPublished)
	return err
}

// observerIDs is a 64-hex key in both cases, for "id IN (?, ?)": observer
// ids are stored as their topics spell them, and IN keeps the primary key
// index that UPPER(id) would lose.
func observerIDs(key string) (string, string) { return strings.ToUpper(key), strings.ToLower(key) }

// ApplyGatewayResult records the first result for a command published to
// this observer through this source; later ones are ignored, except the
// one more result an update the Scout answered started may get
// (applyUpdateSecondResult). It also refreshes the observer's reported
// budget when the result is newer than the stored status (below). started
// is an update message's answer (§6): only such a row takes it, and it
// sets the row's started_at, our clock, which the per-Scout limit counts.
func (s *Store) ApplyGatewayResult(ctx context.Context, observer, source string, r gateway.Result, now time.Time) (bool, error) {
	onlyUpdate, startedAt := ``, sql.NullInt64{}
	if r.Status == gateway.StatusStarted {
		onlyUpdate, startedAt = ` AND kind = '`+gateway.LogKindUpdate+`'`, sql.NullInt64{Int64: now.Unix(), Valid: true}
	}
	res, err := s.db.ExecContext(ctx, `UPDATE gateway_log SET status = ?, reason = ?, airtime_ms = ?, left_ms = ?,
		observer_at = ?, result_at = ?, started_at = COALESCE(?, started_at), seq = `+nextSeq+`
		WHERE id = ? AND observer = ? AND source = ? AND result_at IS NULL AND status IN (?, ?)`+onlyUpdate,
		r.Status, nullString(r.Reason), r.AirtimeMs, r.LeftMs, r.At, now.Unix(), startedAt, r.ID, observer, source,
		gateway.StatusPublished, gateway.StatusPublishFailed)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		if n, err = s.applyUpdateSecondResult(ctx, observer, source, r, now); err != nil || n == 0 {
			return false, err
		}
	} else if r.Status == gateway.StatusDropped || r.Status == gateway.StatusFailed {
		// A telemetry request the observer never put on air (dropped, or
		// the radio failed) is not one the repeater left unanswered: the
		// back-off does not count it. try_id names the request awaited;
		// when this comes before the runner set it, the runner reads this
		// status instead.
		if _, err := s.db.ExecContext(ctx, `UPDATE gateway_telemetry_nodes SET awaiting = 0
			WHERE awaiting = 1 AND try_id = ?`, r.ID); err != nil {
			return true, err
		}
	}
	// left_ms is the budget when the observer decided the command, but a
	// Scout keeps a result while its slot is offline and stamps "at" only
	// when it sends it, so neither the arrival nor "at" dates left_ms.
	// published_at is stamped before the publish, so the decision came
	// later; a status's left_ms was measured before its downlink_at. Both
	// are this process's clock: a result whose command was published no
	// earlier than the stored status is newer than it. Two results are
	// ordered the same way: downlink_result_published_at is the
	// published_at of the result that last moved the budget, and an older
	// one leaves it. In one second they cannot be ordered, so the later to
	// arrive wins, as it did before the column. A status sets it back to
	// NULL and starts afresh. A command no broker got has no published_at:
	// both comparisons are then NULL and its result leaves the budget. The
	// row holds what came through downlink_source, so a result through
	// another source leaves it alone, as a status through another source
	// does. The budget is advisory (the device keeps its own window), and
	// the next status replaces it. If this process's clock steps back,
	// later commands get an earlier published_at, so their results leave
	// the budget until the next status starts afresh.
	up, low := observerIDs(observer)
	_, err = s.db.ExecContext(ctx, `UPDATE observers SET downlink_left_ms = ?, downlink_result_published_at = c.published_at
		FROM (SELECT published_at FROM gateway_log WHERE id = ?) AS c
		WHERE id IN (?, ?) AND downlink_state IS NOT NULL AND downlink_source = ?
		AND downlink_at <= c.published_at
		AND (downlink_result_published_at IS NULL OR downlink_result_published_at <= c.published_at)`,
		r.LeftMs, r.ID, up, low, source)
	return true, err
}

// OwnsVerifiedLink reports whether the account has an active verified link
// to the node (pubkey as 64 lowercase hex).
func (s *Store) OwnsVerifiedLink(ctx context.Context, accountID, pubkey string) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_node_links
		WHERE account_id = ? AND pubkey = ? AND status = 'active' AND tier = 'verified'`, accountID, pubkey).Scan(&n)
	return n > 0, err
}

// UpdateObserverDownlink stores an observer's reported downlink object and
// the source it came through. Only live statuses call it. Its left_ms is
// the budget now, so no result is compared with an earlier one until a
// result moves it again (ApplyGatewayResult). downlink_seen_at moves with
// downlink_at but is never cleared (ClearObserverDownlink leaves it): a
// Scout's key stays blocked from signing in for its period after the
// downlink is turned off (channelregistry/account scout.go).
func (s *Store) UpdateObserverDownlink(id, source string, d *gateway.DownlinkStatus, at time.Time) error {
	_, err := s.db.Exec(`UPDATE observers SET downlink_v = ?, downlink_state = ?, downlink_budget_ms = ?,
		downlink_left_ms = ?, downlink_at = ?, downlink_source = ?, downlink_cli = ?, downlink_update = ?,
		downlink_seen_at = ?, downlink_result_published_at = NULL WHERE id = ?`,
		d.V, d.State, d.BudgetMs, d.LeftMs, at.Unix(), source, boolInt(d.CLI), boolInt(d.Update), at.Unix(), id)
	return err
}

// ClearObserverDownlink forgets the downlink state an observer reported
// through source. The gateway reads both spellings of the id, so both go.
// A row whose state came through another source is left alone.
func (s *Store) ClearObserverDownlink(key, source string) error {
	up, low := observerIDs(key)
	_, err := s.db.Exec(`UPDATE observers SET downlink_v = NULL, downlink_state = NULL, downlink_budget_ms = NULL,
		downlink_left_ms = NULL, downlink_at = NULL, downlink_source = NULL, downlink_cli = NULL, downlink_update = NULL,
		downlink_result_published_at = NULL
		WHERE id IN (?, ?) AND downlink_source = ?`, up, low, source)
	return err
}

type observerDownlink struct {
	V      int
	State  string
	At     int64
	Source string
	CLI    bool // the slot lets TXT_MSG through (status cli: true)
	Update bool // the Scout would act on an update message (status update: true)
	// Firmware is the observer's last reported build (observers.firmware,
	// from firmware_version), "" for none. Every slot of a device reports
	// the same build, so which status set it does not matter.
	Firmware string
}

func (s *Store) ObserverDownlink(ctx context.Context, key string) (observerDownlink, error) {
	var (
		d                       observerDownlink
		v, at, cli, update      sql.NullInt64
		state, source, firmware sql.NullString
	)
	up, low := observerIDs(key)
	err := s.db.QueryRowContext(ctx, `SELECT downlink_v, downlink_state, downlink_at, downlink_source, downlink_cli, downlink_update,
		firmware FROM observers WHERE id IN (?, ?) ORDER BY downlink_at DESC LIMIT 1`, up, low).Scan(&v, &state, &at, &source,
		&cli, &update, &firmware)
	if errors.Is(err, sql.ErrNoRows) {
		return d, nil
	}
	d.V, d.State, d.At, d.Source, d.Firmware = int(v.Int64), state.String, at.Int64, source.String, firmware.String
	d.CLI, d.Update = cli.Int64 == 1, update.Int64 == 1
	return d, err
}

// GatewayPacketSeen reports whether a packet with any of the content hashes
// was heard on air or sent through the gateway before (contract §9).
func (s *Store) GatewayPacketSeen(ctx context.Context, hashes []string) (bool, error) {
	if len(hashes) == 0 {
		return false, nil
	}
	in := strings.TrimSuffix(strings.Repeat("?, ", len(hashes)), ", ")
	args := make([]interface{}, 0, 2*len(hashes)+1)
	for _, h := range hashes {
		args = append(args, h)
	}
	for _, h := range hashes {
		args = append(args, h)
	}
	args = append(args, gateway.StatusRefused)
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT
		(SELECT COUNT(*) FROM transmissions WHERE hash IN (`+in+`)) +
		(SELECT COUNT(*) FROM gateway_log WHERE packet_hash IN (`+in+`) AND status <> ?)`, args...).Scan(&n)
	return n > 0, err
}

// CountGatewaySent counts browser commands handed to a broker since the
// given time, for one account (column "account_id") or for the instance
// (column ""). Telemetry's commands have a budget of their own
// (CountTelemetrySpend).
func (s *Store) CountGatewaySent(ctx context.Context, column, value string, since int64) (int, error) {
	q := `SELECT COUNT(*) FROM gateway_log WHERE created_at >= ? AND published_at IS NOT NULL AND kind IS NULL`
	args := []interface{}{since}
	if column == "account_id" {
		q += ` AND account_id = ?`
		args = append(args, value)
	}
	var n int
	err := s.db.QueryRowContext(ctx, q, args...).Scan(&n)
	return n, err
}

// CountGatewayCli counts an account's CLI packets (TXT_MSG) handed to a
// broker since the given time, for gateway.cliPerHour.
func (s *Store) CountGatewayCli(ctx context.Context, accountID string, since int64) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM gateway_log WHERE account_id = ? AND created_at >= ?
		AND published_at IS NOT NULL AND kind IS NULL AND payload_type = ?`, accountID, since, gateway.PayloadTxtMsg).Scan(&n)
	return n, err
}

// CountTelemetrySpend counts background telemetry's use of its own budget
// since the given time, for the instance (observer "") or through one
// observer: the commands it handed to a broker, and the answers that came
// back by flood (they take airtime across the mesh too).
func (s *Store) CountTelemetrySpend(ctx context.Context, observer string, since int64) (int, error) {
	var n int
	var err error
	if observer == "" {
		err = s.db.QueryRowContext(ctx, `SELECT
			(SELECT COUNT(*) FROM gateway_log WHERE created_at >= ? AND published_at IS NOT NULL AND kind = ?) +
			(SELECT COUNT(*) FROM gateway_telemetry_floods WHERE at >= ?)`, since, logKindTelemetry, since).Scan(&n)
	} else {
		// The same count the server shows on the observer page.
		err = s.db.QueryRowContext(ctx, gateway.SQLTelemetrySpendByObserver,
			observer, since, logKindTelemetry, observer, since).Scan(&n)
	}
	return n, err
}

// CountTelemetrySharedSpend counts the part of CountTelemetrySpend through
// observer marked shared: what rows of accounts that did not own it used,
// for the Scout's share for others.
func (s *Store) CountTelemetrySharedSpend(ctx context.Context, observer string, since int64) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, gateway.SQLTelemetrySharedSpendByObserver,
		observer, since, logKindTelemetry, observer, since).Scan(&n)
	return n, err
}

// CountGatewayFloods counts flood logins an account sent to a target since.
func (s *Store) CountGatewayFloods(ctx context.Context, accountID, target string, since int64) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM gateway_log WHERE account_id = ? AND target = ?
		AND created_at >= ? AND published_at IS NOT NULL AND payload_type = ? AND route IN (?, ?)`,
		accountID, target, since, gateway.PayloadAnonReq, gateway.RouteFlood, gateway.RouteTransportFlood).Scan(&n)
	return n, err
}

// LastGatewayPublish is the Unix time of the last command published to an
// observer, or 0.
func (s *Store) LastGatewayPublish(ctx context.Context, observer string) (int64, error) {
	var last sql.NullInt64
	err := s.db.QueryRowContext(ctx, `SELECT MAX(published_at) FROM gateway_log WHERE observer = ?`, observer).Scan(&last)
	return last.Int64, err
}

// PruneGatewayLog drops rows created before the time, except the row with
// the highest seq: seq is MAX+1 (nextSeq), and the server sends the browser
// every row above the last seq it sent, so with that row gone the next row
// could take a seq already sent and never reach the browser. An update row
// started at or after keepStarted stays too: the per-Scout limit counts it.
func (s *Store) PruneGatewayLog(ctx context.Context, before, keepStarted int64) (int64, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM gateway_log WHERE created_at < ?
		AND seq < (SELECT MAX(seq) FROM gateway_log)
		AND NOT (kind = '`+gateway.LogKindUpdate+`' AND started_at IS NOT NULL AND started_at >= ?)`, before, keepStarted)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// --- MQTT publisher -----------------------------------------------------------

// pahoPublisher publishes commands over a connection of its own: QoS 1,
// never retained, clean session, and a store that keeps nothing. paho's
// reconnect resends every stored QoS 1 publish even on a clean session
// (client.resume), so without noStore a command whose PUBACK was lost could
// go out again after its request was answered. With it a command goes out
// at most once from here.
type pahoPublisher struct {
	client  mqtt.Client
	timeout time.Duration
}

var errPublishTimeout = errors.New("no PUBACK in time")

// errNotConnected is a publish that found no open connection: nothing
// was handed to a broker.
var errNotConnected = errors.New("not connected")

func (p *pahoPublisher) Connected() bool { return p.client.IsConnectionOpen() }

func (p *pahoPublisher) Publish(topic string, payload []byte) error {
	if !p.Connected() {
		return errNotConnected
	}
	tok := p.client.Publish(topic, 1, false, payload)
	if !tok.WaitTimeout(p.timeout) {
		return errPublishTimeout
	}
	// paho answers so, at once, when the connection went in between: the
	// packet was never written.
	err := tok.Error()
	if errors.Is(err, mqtt.ErrNotConnected) {
		return errNotConnected
	}
	return err
}

// noStore is a paho message store that keeps nothing, so nothing is resent
// after a reconnect (pahoPublisher).
type noStore struct{}

func (noStore) Open()                             {}
func (noStore) Put(string, packets.ControlPacket) {}
func (noStore) Get(string) packets.ControlPacket  { return nil }
func (noStore) All() []string                     { return nil }
func (noStore) Del(string)                        {}
func (noStore) Close()                            {}
func (noStore) Reset()                            {}

// gatewaySources is the downlink sources that can get a publisher: in
// gateway.sources and named by exactly one mqttSources entry. A name used
// twice is ambiguous (which broker carries the observer?), so it gets none.
func gatewaySources(gw *gateway.Config, sources []MQTTSource) []MQTTSource {
	count := map[string]int{}
	for _, src := range sources {
		count[src.Name]++
	}
	var out []MQTTSource
	for _, src := range sources {
		if !gw.HasSource(src.Name) {
			continue
		}
		if count[src.Name] > 1 {
			log.Printf("[gateway] mqttSources names %q %d times; no downlink through it", src.Name, count[src.Name])
			continue
		}
		out = append(out, src)
	}
	return out
}

// gatewaySecrets is each source's secrets (mqttSourceSecrets) by name, for
// gatewayRunner.secrets. A name used twice gets no publisher
// (gatewaySources), so which entry's secrets it keeps does not matter.
func gatewaySecrets(sources []MQTTSource) map[string][]string {
	out := make(map[string][]string, len(sources))
	for _, src := range sources {
		out[src.Name] = mqttSourceSecrets(src)
	}
	return out
}

// newGatewayPublishers opens one publish-only connection per configured
// downlink source. The source's own credentials are used; the broker's
// DOWNLINK_PUBLISHERS must name that user.
func newGatewayPublishers(gw *gateway.Config, sources []MQTTSource) map[string]gatewayPublisher {
	out := map[string]gatewayPublisher{}
	for _, src := range gatewaySources(gw, sources) {
		c := mqtt.NewClient(gatewayClientOptions(src))
		c.Connect() // ConnectRetry keeps trying in the background
		out[src.Name] = &pahoPublisher{client: c, timeout: 5 * time.Second}
	}
	for _, name := range gw.Sources {
		if out[name] == nil {
			log.Printf("[gateway] gateway.sources names %q, which has no usable mqttSources entry", name)
		}
	}
	return out
}

// gatewayClientOptions is the publisher connection's options: the source's
// broker and credentials, its own client id, a clean session and noStore.
func gatewayClientOptions(src MQTTSource) *mqtt.ClientOptions {
	secrets := mqttSourceSecrets(src)
	return buildMQTTOpts(src).
		SetClientID(gatewayClientID(src)).
		SetCleanSession(true).
		SetStore(noStore{}).
		SetOrderMatters(false).
		SetConnectionAttemptHandler(func(broker *url.URL, tlsCfg *tls.Config) *tls.Config {
			log.Printf("[gateway] connecting the publisher for %s to %s", src.Name, brokerForLog(broker.String()))
			return tlsCfg
		}).
		SetOnConnectHandler(func(mqtt.Client) { log.Printf("[gateway] publisher for %s connected", src.Name) }).
		SetConnectionLostHandler(func(_ mqtt.Client, err error) {
			log.Printf("[gateway] publisher for %s lost its connection: %s", src.Name, errForLog(err, secrets...))
		})
}

// gatewayClientID is the ingest connection's client id plus "-gw", so the
// two connections never take each other's session.
func gatewayClientID(src MQTTSource) string { return mqttClientID(src) + "-gw" }
