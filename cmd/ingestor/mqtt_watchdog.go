package main

import (
	"fmt"
	"hash/fnv"
	"log"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

// heartbeatInterval is how often the watchdog re-emits a still-stalled
// reminder once the initial WARN edge has fired. 1h matches the pager
// budget — frequent enough that an unattended stall is noticed within a
// shift, infrequent enough not to spam ops chat.
const livenessHeartbeatInterval = time.Hour

// forceReconnectThrottle is the minimum interval between forced
// reconnects on the SAME source. See processLivenessTransition.
const forceReconnectThrottle = 60 * time.Second

// disconnectedReconnectMultiplier (#1749) governs how long a source may
// stay in LivenessDisconnected before the watchdog escalates with a
// forced reconnect. paho's SetAutoReconnect(true) normally recovers a
// dropped connection; in production we have observed paho's reconnect
// machinery silently dying for a single source while another source on
// the same binary reconnects fine (prod 2026-06-30: connectCount=1,
// disconnectCount=1, lastError="EOF", zero retries for 18h). When the
// source stays !IsConnected for more than `multiplier × threshold`,
// the watchdog forces a reconnect rather than trusting paho to recover.
const disconnectedReconnectMultiplier = 5

// watchdogLastTickUnix (#1749) is the wall-clock unix-seconds timestamp
// of the most recent runLivenessWatchdogLoop tick. The watchdog
// goroutine has itself gone silent in production (#1749: 3 sources
// stalled simultaneously for 75 min with zero WATCHDOG log lines),
// suggesting goroutine-level failure. Exposing this clock via
// /api/mqtt/status lets external monitoring assert that the watchdog
// is still ticking — a stale value (e.g. > 2× the scan interval)
// indicates the watchdog itself is dead.
//
// Style note (#1810 round-1, adv #5): new package-level counters in
// this file use atomic.Int64 (typed, method-based) while per-source
// state on SourceLivenessState uses plain int64 + atomic.StoreInt64.
// The struct fields stay int64 because they are accessed through
// pointer receivers all over the codebase and atomic.Int64 inside a
// struct breaks the "noCopy" semantics expected of value receivers
// in a few callsites; package-level vars have no such constraint and
// the typed form catches misuse at compile time. Kept-both is
// intentional, not drift.
var watchdogLastTickUnix atomic.Int64

// watchdogPanicCount (#1810 round-1, Taleb #3) counts recovered panics
// inside the per-source watchdog work IIFE. A loop that panic-loops
// every tick currently looks healthy by WatchdogLastTickUnix alone —
// the tick stamp lands BEFORE the per-source work, so a panic on every
// source still advances the clock. This counter, surfaced via
// /api/mqtt/status and the stats snapshot, lets external monitoring
// alarm on a rapidly-growing value (= the loop is alive but the work
// is broken).
var watchdogPanicCount atomic.Int64

// WatchdogLastTickUnix returns the unix-seconds timestamp of the most
// recent watchdog tick. Returns 0 if the watchdog has never ticked.
func WatchdogLastTickUnix() int64 {
	return watchdogLastTickUnix.Load()
}

// WatchdogPanicCount returns the running total of recovered panics
// inside the watchdog per-source work IIFE (#1810). Monotonic across
// the process lifetime; never decreases.
func WatchdogPanicCount() int64 {
	return watchdogPanicCount.Load()
}

// asyncEmitQueueSize bounds the pending-log queue newAsyncEmit drains in
// its background goroutine. Sized generously above realistic burst
// volume (roughly one call per source per tick) — the queue exists to
// absorb a transient stall in the sink, not to serve as a steady-state
// buffer.
const asyncEmitQueueSize = 256

// watchdogLogDropCount (#1853) counts emit calls dropped because
// newAsyncEmit's queue was full at send time. Mirrors watchdogPanicCount's
// role: WatchdogLastTickUnix alone cannot distinguish "healthy" from "the
// log sink is stuck and every emit is being silently discarded" — a
// growing WatchdogLogDropCount is that signal.
var watchdogLogDropCount atomic.Int64

// WatchdogLogDropCount returns the running total of watchdog log calls
// dropped by newAsyncEmit because its queue was full. Monotonic; 0 means
// no drops (or the watchdog has never run).
func WatchdogLogDropCount() int64 {
	return watchdogLogDropCount.Load()
}

// newAsyncEmit (#1853) wraps a potentially-blocking emit function —
// production passes log.Print — with a bounded, non-blocking queue and a
// dedicated drain goroutine.
//
// #1749/#1810 already recover a PANIC in emit so it cannot kill the
// watchdog loop; this closes the sibling failure mode where emit BLOCKS
// instead of panicking (a backpressured Docker JSON-file log driver, a
// stuck stderr pipe). A blocking call inside runLivenessWatchdogLoop's
// per-tick work hangs the entire watchdog goroutine — every source,
// forever — which is indistinguishable from #1749's original production
// symptom (WATCHDOG log lines simply stop).
//
// The returned emit never blocks: on a full queue it increments
// watchdogLogDropCount and returns immediately rather than waiting for
// the drain goroutine to catch up.
//
// stop closes the queue and blocks until the drain goroutine has flushed
// everything already queued. emit after stop is a no-op (#103): the
// force-reconnect goroutine (maybeForceReconnect) is not joined at
// shutdown and can emit "reconnect attempt issued" after stop. The mutex
// only orders emit against the close; nothing blocks while holding it.
func newAsyncEmit(realEmit func(...any)) (emit func(...any), stop func()) {
	queue := make(chan []any, asyncEmitQueueSize)
	drained := make(chan struct{})
	var mu sync.Mutex
	stopped := false
	go func() {
		defer close(drained)
		for args := range queue {
			realEmit(args...)
		}
	}()
	emit = func(args ...any) {
		mu.Lock()
		defer mu.Unlock()
		if stopped {
			return
		}
		select {
		case queue <- args:
		default:
			watchdogLogDropCount.Add(1)
		}
	}
	stop = func() {
		mu.Lock()
		stopped = true
		close(queue)
		mu.Unlock()
		<-drained
	}
	return emit, stop
}

// LivenessKind enumerates the watchdog verdicts for a source. Edge-triggered
// transitions use this to decide whether to emit (and what severity).
type LivenessKind int

const (
	LivenessOK LivenessKind = iota
	LivenessStalled
	LivenessNeverReceived
	LivenessRecovered
	LivenessHeartbeat
	// LivenessDisconnected (PR #1216 r2 item 1): paho reports !IsConnected.
	// Distinct from LivenessOK so processLivenessTransition does NOT
	// interpret a TCP drop as recovery and fire a spurious "messages
	// flowing again" INFO when the source actually went from silently
	// broken to overtly broken. paho's own reconnect logging already
	// covers the disconnect — this kind exists solely to keep the
	// transition engine from mis-classifying it.
	LivenessDisconnected
	// LivenessReconnecting (#1571): paho's IsConnected() is true but the
	// connection is not open, so paho's auto-reconnect is retrying on its
	// own (status reconnecting or connecting). The source cannot send, so
	// the silence is not a stall: no stall WARN and no stall-forced
	// reconnect. It is not LivenessDisconnected either, so it does not
	// start the #1749 escalation timer. It has its own limit instead
	// (maybeBoundReconnecting): one WARN once it has lasted the #1749 gap,
	// and an escalation line if paho makes no connection attempt.
	LivenessReconnecting
)

// SourceLivenessState tracks per-source last-message timestamp and connection
// state for the stall watchdog (#1212). LastMessageUnix is updated by the
// message handler via atomic store; the watchdog reads it via atomic load.
//
// PR #1216 r1 added:
//   - StartedAt: re-stamped on reconnect to suppress transient-stall WARNs
//     during paho's reconnect window.
//   - LastAlertUnix: edge-trigger cooldown; prevents 60-per-hour re-emits
//     of the same WARN.
//
// PR #1216 r2 added:
//   - FirstConnectedAt: stamped ONCE at registration, never reset. The
//     cold-start "NEVER received" alarm uses this so a broker that flaps
//     in CONNECT → SUBSCRIBE-deny cannot indefinitely re-arm the grace
//     window. r1's StartedAt-as-grace-clock conflated transient-stall
//     suppression with cold-start grace; r2 separates them.
type SourceLivenessState struct {
	Tag             string
	Broker          string
	LastMessageUnix int64 // atomic; unix seconds of last successfully WRITTEN MQTT message (handleMessage post-write)
	// LastMessageBeforeReconnectUnix is the LastMessageUnix value that the
	// first reconnect after it cleared. MarkReconnected stores it before
	// it clears the clock and never resets it to 0, so it is non-zero iff
	// the source received a message before some reconnect. While
	// LastMessageUnix is 0, checkSourceLiveness uses it to tell a quiet
	// source after a reconnect (stall rule, real silence in the text)
	// from a source that has never received a message (cold-start rule).
	LastMessageBeforeReconnectUnix int64 // atomic; unix seconds
	// LastReceiptUnix (PR #1609 M1) is stamped at MQTT receipt time —
	// BEFORE the message is handed to the buffer/writer. STUB: unused
	// in production until the green commit wires MarkReceipt at the
	// receipt callsite and surfaces it in stats/healthz.
	LastReceiptUnix int64 // atomic; unix seconds of last RECEIPT (broker liveness)
	// FirstConnectedAt (PR #1216 r2 item 2) is stamped ONCE at
	// registerLivenessState time and never reset. Cold-start grace
	// checks against this so a flapping broker (CONNECT ok, SUBSCRIBE
	// ACL-denied — the #1212 shape) can no longer suppress the
	// "NEVER received" alarm by re-stamping StartedAt on every reconnect.
	FirstConnectedAt int64 // atomic; unix seconds of first registration
	StartedAt        int64 // atomic; unix seconds of registration, re-stamped by the first reconnect after a message and moved forward by each outage after it (#1571): where the post-reconnect stall rule starts timing
	LastAlertUnix    int64 // atomic; unix seconds of last emit (WARN or heartbeat); 0 means quiet
	IsConnectedFn    func() bool
	// IsConnectionOpenFn (#1571) is paho's IsConnectionOpen(): true only
	// while a connection is open, unlike IsConnectedFn, which paho keeps
	// true for its whole auto-reconnect. While it is false and
	// IsConnectedFn is true, the stall rule does not time the silence
	// (LivenessReconnecting). Nil counts as open (tests, and states built
	// without a client).
	IsConnectionOpenFn func() bool
	// ForceReconnectFn (#1335) is called by the watchdog when a source
	// transitions INTO LivenessStalled. It must force the paho client
	// to drop its current TCP socket and re-establish (typically
	// client.Disconnect(250) followed by client.Connect()). Half-open
	// TCP sockets (Azure NAT idle timeout) report IsConnected==true so
	// paho's own auto-reconnect never fires; this is the recovery path.
	// May be nil (tests, or sources registered before wiring); the
	// watchdog must treat that as a safe no-op. Invocations are
	// throttled at forceReconnectThrottle per source so a
	// stall→reconnect→re-stall loop self-recovers without hammering
	// the broker.
	ForceReconnectFn func()
	// LastForceReconnectUnix is the unix-seconds timestamp of the most
	// recent forced reconnect for this source; the watchdog reads it
	// to enforce forceReconnectThrottle. atomic.
	LastForceReconnectUnix int64
	// DisconnectedSinceUnix (#1749) is the unix-seconds timestamp of
	// the FIRST tick on which the watchdog observed this source in
	// LivenessDisconnected (paho reports !IsConnected). Cleared back
	// to 0 on any tick where the source is NOT disconnected. When the
	// gap (now - DisconnectedSinceUnix) exceeds
	// disconnectedReconnectMultiplier × threshold, the watchdog
	// escalates with a forced reconnect on the assumption that paho's
	// own auto-reconnect machinery has silently died. atomic.
	DisconnectedSinceUnix int64
	// AttemptCount is incremented on every TCP/TLS connection attempt. Used
	// by ConnectionAttemptHandler to log attempt # independent of paho's
	// internal reconnect-loop state. atomic.
	AttemptCount int64
	// OutageStartUnix (#1571) is the unix-seconds time the connection was
	// lost: stamped by MarkDisconnected, taken and cleared by
	// MarkReconnected. atomic.
	OutageStartUnix int64
	// ReconnectingSinceUnix (#1571) is the first watchdog tick that saw the
	// source in LivenessReconnecting; 0 while it is not. The watchdog clears
	// it on any other verdict and MarkReconnected clears it too, so every
	// reconnect ends the episode, also one that falls between two ticks.
	// atomic.
	ReconnectingSinceUnix int64
	// ReconnectingAttemptsBase is AttemptCount at that first tick, for the
	// attempt count in the reconnect-limit WARN. ReconnectingAttemptsSeen
	// and ReconnectingAttemptsMovedUnix are the AttemptCount the watchdog
	// saw last and the tick it last saw it change: paho is not retrying if
	// it has not changed for the limit. Written by the watchdog only.
	// atomic.
	ReconnectingAttemptsBase      int64
	ReconnectingAttemptsSeen      int64
	ReconnectingAttemptsMovedUnix int64
	// ReconnectAlertUnix is the LastAlertUnix value the reconnect limit set
	// last. While LastAlertUnix still holds it, the open alert is about a
	// missing connection, so a stall on the connection that comes back is a
	// new edge (processLivenessTransition). atomic.
	ReconnectAlertUnix int64
}

// MarkDisconnected records that the connection was lost, for the outage
// rule in MarkReconnected (#1571). The first loss wins: a later stamp, such
// as a forced reconnect of a source that is already down, must not shorten
// the outage.
func (s *SourceLivenessState) MarkDisconnected(now time.Time) {
	atomic.CompareAndSwapInt64(&s.OutageStartUnix, 0, now.Unix())
}

// MarkMessage records the time of a received MQTT message. Cheap; safe to
// call from the message-handling hot path.
func (s *SourceLivenessState) MarkMessage(now time.Time) {
	atomic.StoreInt64(&s.LastMessageUnix, now.Unix())
}

// MarkReceipt records the time of an MQTT message receipt — stamped at the
// paho receipt callback BEFORE the message enters the ingest buffer. PR
// #1609 M1: kept separate from LastMessageUnix so the watchdog/healthz can
// distinguish "broker alive, write path stuck" (LastReceiptUnix fresh,
// LastMessageUnix stale) from "everything stalled" (both stale). Cheap;
// safe to call from the message-handling hot path.
func (s *SourceLivenessState) MarkReceipt(now time.Time) {
	atomic.StoreInt64(&s.LastReceiptUnix, now.Unix())
}

// MarkReconnected clears stale liveness state so the watchdog does not
// false-alarm on a pre-outage timestamp after paho re-establishes the
// connection (PR #1216 r1 item 2). Resets LastMessageUnix.
//
// On the first reconnect after a message it also keeps that message's
// time in LastMessageBeforeReconnectUnix and re-stamps StartedAt, so the
// stall rule waits threshold from this reconnect before it alarms. Later
// reconnects with no message in between change neither: a broker that
// keeps dropping the connection cannot postpone the alarm, and the log
// text keeps the real silence. Both are stored before the clock is
// cleared, StartedAt first, so a watchdog tick that reads the cleared
// clock sees them; the compare-and-swap retries if a message lands in
// between, so that message is not cleared without being kept.
//
// #1571: the time the source was disconnected does not count as silence.
// A reconnect that ends an outage (stamped by MarkDisconnected) and does not
// re-stamp StartedAt for a message moves StartedAt forward by the length of
// the outage, at most to now. The stall rule then alarms once the source
// has been connected and silent for threshold in total, however that time
// is split by outages: a long outage does not cause a false stall, and a
// source that is up for less than threshold at a time and never sends is
// still alarmed. A broker that drops and re-accepts the connection at once
// moves StartedAt by about nothing, so it still cannot postpone the alarm.
// The kept message time is not touched, so the text states the real
// silence. The outage stamp is taken with a swap first, so a loss stamped
// at any point after it belongs to a new outage and stays.
//
// LastAlertUnix is cleared (the edge re-arms) only if a message arrived
// after the alert. Otherwise the incident continues: a forced reconnect
// that brings no message must not open a new stall edge and force again,
// and repeat forced reconnects follow the hourly heartbeat.
//
// PR #1216 r2 item 2: FirstConnectedAt is INTENTIONALLY not touched here.
// Under broker flap (CONNECT ok, SUBSCRIBE ACL-denied — exact #1212
// class) r1 reset StartedAt on every reconnect, indefinitely re-arming
// the cold-start grace and silencing the headline "NEVER received"
// alarm. Cold-start grace now reads FirstConnectedAt instead, so the
// alarm fires after the FIRST grace window regardless of reconnect
// churn.
func (s *SourceLivenessState) MarkReconnected(now time.Time) {
	outageStart := atomic.SwapInt64(&s.OutageStartUnix, 0)
	nowUnix := now.Unix()
	for {
		last := atomic.LoadInt64(&s.LastMessageUnix)
		if last != 0 {
			atomic.StoreInt64(&s.StartedAt, nowUnix)
			atomic.StoreInt64(&s.LastMessageBeforeReconnectUnix, last)
			if alert := atomic.LoadInt64(&s.LastAlertUnix); alert != 0 && last >= alert {
				atomic.CompareAndSwapInt64(&s.LastAlertUnix, alert, 0)
			}
		} else if outageStart != 0 && outageStart < nowUnix {
			// If a message lands before the compare-and-swap below, the next pass
			// re-stamps StartedAt to now, so the shift is never applied twice.
			started := atomic.LoadInt64(&s.StartedAt) + (nowUnix - outageStart)
			atomic.StoreInt64(&s.StartedAt, min(started, nowUnix))
		}
		if atomic.CompareAndSwapInt64(&s.LastMessageUnix, last, 0) {
			break
		}
	}
	// #1810 round-1 (Taleb #5): clear DisconnectedSinceUnix so the
	// next LivenessDisconnected observation is treated as a NEW outage
	// and starts its escalation timer from scratch. Without this, a
	// post-recovery disconnect immediately satisfies (now -
	// DisconnectedSinceUnix > multiplier × threshold) and force-
	// reconnects on the first tick — making the escalation a
	// trigger-on-flap instead of trigger-on-persistent-failure.
	atomic.StoreInt64(&s.DisconnectedSinceUnix, 0)
	// #1571: the same for the reconnect limit. A reconnect ends the
	// episode, so a row of short outages stays silent.
	atomic.StoreInt64(&s.ReconnectingSinceUnix, 0)
}

// livenessBetweenClockLoadsHook, when set, runs in checkSourceLiveness
// between its loads of LastMessageBeforeReconnectUnix and StartedAt. Tests
// only (#1571): it lets a test run a reconnect in exactly that window and
// pin the load order. Nil in production.
var livenessBetweenClockLoadsHook atomic.Pointer[func(*SourceLivenessState)]

// checkSourceLiveness returns (message, kind) describing the source's
// liveness state. kind==LivenessOK means quiet/healthy; kind==
// LivenessDisconnected means paho is not connected (silent state — no
// emit, no recovery); kind==LivenessReconnecting means paho is retrying a
// lost connection by itself (silent too, #1571). Any other kind indicates
// the caller may want to emit (subject to edge-trigger).
//
// Cold-start (PR #1216 r1 item 1, r2 item 2): when LastMessageUnix==0,
// the source has never published a single message. If FirstConnectedAt
// was stamped at registration and more than `threshold` has elapsed,
// this is the #1212 failure class — wrong channel hash, ACL drops
// SUBSCRIBE, half-open TCP after CONNECT, or a broker that loops
// CONNECT-then-disconnect. We emit a DISTINCT "NEVER received" alarm
// so operators can grep for it independently of generic stalls. Using
// FirstConnectedAt (not the reconnect-reset StartedAt) ensures broker
// flap cannot silence this alarm.
//
// After a reconnect LastMessageUnix is 0 as well. If the source received
// messages before (LastMessageBeforeReconnectUnix), that is not a cold
// start: the stall rule applies, timed from the first reconnect after the
// last message (StartedAt, moved forward by later outages, #1571), until
// the next message arrives. The text states the real silence since that
// message and the time connected since the reconnect.
func checkSourceLiveness(s *SourceLivenessState, threshold time.Duration, now time.Time) (string, LivenessKind) {
	if s == nil || s.IsConnectedFn == nil {
		return "", LivenessOK
	}
	if !s.IsConnectedFn() {
		// paho's reconnect handler covers the disconnected case. Return
		// a DISTINCT kind so the transition engine does not mis-classify
		// disconnect as recovery (PR #1216 r2 item 1).
		return "", LivenessDisconnected
	}
	// #1571: paho keeps IsConnected() true while it retries a lost
	// connection, so ask whether a connection is open before timing any
	// silence. The cold-start rule below is left as it was.
	open := s.IsConnectionOpenFn == nil || s.IsConnectionOpenFn()
	last := atomic.LoadInt64(&s.LastMessageUnix)
	if last == 0 {
		// Read the kept message time before StartedAt: MarkReconnected
		// stores them in the opposite order, so a newly kept time always
		// comes with its own StartedAt.
		before := atomic.LoadInt64(&s.LastMessageBeforeReconnectUnix)
		if hook := livenessBetweenClockLoadsHook.Load(); hook != nil {
			(*hook)(s)
		}
		if before != 0 {
			if !open {
				return "", LivenessReconnecting
			}
			sinceReconnect := now.Sub(time.Unix(atomic.LoadInt64(&s.StartedAt), 0))
			if sinceReconnect < threshold {
				return "", LivenessOK
			}
			msg := fmt.Sprintf("MQTT [%s] WATCHDOG: client reports connected to %s but no messages received for %s (threshold %s, %s since reconnect, outages not counted) — possible half-open socket or upstream stall",
				s.Tag, s.Broker, now.Sub(time.Unix(before, 0)).Round(time.Second), threshold, sinceReconnect.Round(time.Second))
			return msg, LivenessStalled
		}
		firstConnected := atomic.LoadInt64(&s.FirstConnectedAt)
		if firstConnected == 0 {
			// Registration didn't stamp FirstConnectedAt — conservative: stay quiet.
			return "", LivenessOK
		}
		sinceFirst := now.Sub(time.Unix(firstConnected, 0))
		if sinceFirst < threshold {
			return "", LivenessOK
		}
		msg := fmt.Sprintf("MQTT [%s] WATCHDOG: client reports connected to %s but has NEVER received a message in %s (threshold %s) — check channel hash / subscribe ACL / half-open TCP",
			s.Tag, s.Broker, sinceFirst.Round(time.Second), threshold)
		return msg, LivenessNeverReceived
	}
	if !open {
		return "", LivenessReconnecting
	}
	silentFor := now.Sub(time.Unix(last, 0))
	if silentFor < threshold {
		return "", LivenessOK
	}
	msg := fmt.Sprintf("MQTT [%s] WATCHDOG: client reports connected to %s but no messages received for %s (threshold %s) — possible half-open socket or upstream stall",
		s.Tag, s.Broker, silentFor.Round(time.Second), threshold)
	return msg, LivenessStalled
}

// livenessRegistry is a package-level lookup so handleMessage (called with
// only `tag string`) can mark liveness without threading the state through
// every call site. Reads dominate (per message); writes happen once per
// source at startup.
var (
	livenessRegistry   = map[string]*SourceLivenessState{}
	livenessRegistryMu sync.RWMutex
)

// registerLivenessState publishes a state to the registry by tag. Returns
// an error on tag collision (PR #1216 r1 item 4) so operators see a
// startup misconfiguration instead of silently losing AttemptCount and
// LastMessageUnix for the clobbered source. The collision case is real:
// two MQTT sources with empty Name fall back to Broker; two sources with
// duplicate Name; copy-paste in config.json. Caller (main) decides whether
// to fatal or just log and skip. The first registration remains
// authoritative — we do NOT overwrite.
//
// Also stamps StartedAt (transient-stall window) and FirstConnectedAt
// (cold-start grace anchor — never reset; see r2 item 2 in
// MarkReconnected) so the cold-start watchdog has its clocks.
func registerLivenessState(s *SourceLivenessState) error {
	livenessRegistryMu.Lock()
	defer livenessRegistryMu.Unlock()
	if existing, ok := livenessRegistry[s.Tag]; ok {
		return fmt.Errorf("liveness registry: duplicate tag %q (existing broker=%s, new broker=%s) — fix config so each MQTT source has a unique Name", s.Tag, existing.Broker, s.Broker)
	}
	nowUnix := time.Now().Unix()
	if atomic.LoadInt64(&s.StartedAt) == 0 {
		atomic.StoreInt64(&s.StartedAt, nowUnix)
	}
	if atomic.LoadInt64(&s.FirstConnectedAt) == 0 {
		atomic.StoreInt64(&s.FirstConnectedAt, nowUnix)
	}
	livenessRegistry[s.Tag] = s
	return nil
}

// registerLivenessOrSkip (PR #1216 r2 item 3) is the main-callsite wrapper
// that replaces the previous log.Fatalf on tag collision. Fatal at
// startup over a config typo would kill the entire ingestor and recreate
// the #1212 total-ingest-stop class this PR exists to prevent. On
// collision we log ERROR + skip — the MQTT source still attempts to
// connect, it just won't be tracked by the liveness watchdog. Returns
// true iff the source was registered.
func registerLivenessOrSkip(s *SourceLivenessState) bool {
	if err := registerLivenessState(s); err != nil {
		log.Printf("[ingestor] ERROR: source tag collision %q — skipping duplicate liveness registration, this source will connect but will not be tracked by the watchdog (%v)", s.Tag, err)
		return false
	}
	return true
}

// markLivenessForTag is the hot-path entry point: O(1) map lookup +
// atomic store. Safe to call for unknown tags (no-op). Updates
// LastMessageUnix (post-write clock).
func markLivenessForTag(tag string, now time.Time) {
	livenessRegistryMu.RLock()
	s := livenessRegistry[tag]
	livenessRegistryMu.RUnlock()
	if s != nil {
		s.MarkMessage(now)
	}
}

// markReceiptForTag is the hot-path entry point used at MQTT receipt
// (BEFORE the message is buffered/written). Updates LastReceiptUnix only.
// PR #1609 M1 — separates broker-liveness signal from write-path
// liveness so /healthz can show a stalled writer with a live broker.
func markReceiptForTag(tag string, now time.Time) {
	livenessRegistryMu.RLock()
	s := livenessRegistry[tag]
	livenessRegistryMu.RUnlock()
	if s != nil {
		s.MarkReceipt(now)
	}
}

// SnapshotLivenessClocks returns the per-source receipt vs write-path
// liveness pair for every registered source. Read-only; safe to call
// from the stats-file writer. PR #1609 M1.
func SnapshotLivenessClocks() map[string]SourceLivenessSnapshot {
	livenessRegistryMu.RLock()
	defer livenessRegistryMu.RUnlock()
	if len(livenessRegistry) == 0 {
		return nil
	}
	out := make(map[string]SourceLivenessSnapshot, len(livenessRegistry))
	for tag, s := range livenessRegistry {
		out[tag] = SourceLivenessSnapshot{
			LastReceiptUnix: atomic.LoadInt64(&s.LastReceiptUnix),
			LastMessageUnix: atomic.LoadInt64(&s.LastMessageUnix),
		}
	}
	return out
}

// runLivenessWatchdog starts a goroutine that scans the registry every
// `interval` and logs a warning for any source that has been silent while
// connected for more than `threshold`. Returns a stop function that halts
// the ticker AND signals the goroutine to exit (time.Ticker.Stop does NOT
// close the channel, so a naive `for range t.C` would leak). interval
// should be a fraction of threshold (e.g. threshold/5) so detection
// latency is bounded.
func runLivenessWatchdog(interval, threshold time.Duration) (stop func()) {
	t := time.NewTicker(interval)
	done := make(chan struct{})
	emit, stopEmit := newAsyncEmit(log.Print)
	loopExited := make(chan struct{})
	go func() {
		defer close(loopExited)
		runLivenessWatchdogLoop(t.C, done, threshold, emit)
	}()
	return func() {
		t.Stop()
		close(done)
		// #1853: wait for the loop goroutine to fully exit before
		// stopping the emit queue. The loop's per-source work can still
		// be calling emit right up until it observes <-done at the top
		// of its next select; closing the queue out from under it would
		// panic on "send on closed channel" instead of letting the
		// in-flight tick finish cleanly.
		<-loopExited
		stopEmit()
	}
}

// runLivenessWatchdogLoop is the goroutine body, extracted so tests can
// drive it with a synthetic tick channel and capture log output without
// racing on the real ticker.
//
// Edge-triggered (PR #1216 r1 item 3):
//   - quiet → stalled / never-received: emit WARN once, record LastAlertUnix
//   - still stalled, < heartbeat interval since last alert: suppress
//   - still stalled, ≥ heartbeat interval since last alert: emit reminder,
//     refresh LastAlertUnix
//   - stalled → flowing: emit recovery INFO once, clear LastAlertUnix
//
// Without this, the original loop re-emitted the same WARN on every 60s
// tick (60 alerts/hr/source) — the kind of log flood that trains ops to
// mute alerts and miss the next real outage.
func runLivenessWatchdogLoop(tick <-chan time.Time, done <-chan struct{}, threshold time.Duration, emit func(...any)) {
	for {
		select {
		case <-done:
			return
		case now, ok := <-tick:
			if !ok {
				return
			}
			// #1749: stamp the watchdog clock BEFORE per-source work so
			// a panic or hang inside processLivenessTransition does
			// not freeze the heartbeat that /api/mqtt/status exposes.
			// External monitoring on WatchdogLastTickUnix detects a
			// wedged loop only if this clock is fresh-while-ticking
			// and stale-when-dead.
			watchdogLastTickUnix.Store(now.Unix())
			livenessRegistryMu.RLock()
			states := make([]*SourceLivenessState, 0, len(livenessRegistry))
			for _, s := range livenessRegistry {
				states = append(states, s)
			}
			livenessRegistryMu.RUnlock()
			for _, s := range states {
				// #1749: a panic in emit (blocked log pipe, full
				// Docker JSON-file driver, etc.) MUST NOT kill the
				// watchdog goroutine. Recover per-source so one bad
				// source — or one bad log call — does not silence
				// all monitoring across all sources. The whole
				// per-source tick runs inside the recover scope.
				func(state *SourceLivenessState) {
					defer func() {
						if r := recover(); r != nil {
							// #1810 round-1 (Taleb #2 + #3):
							// (a) Write to os.Stderr DIRECTLY rather than via
							// log.Printf. The original log sink is the prime
							// suspect for a panic in emit (blocked stderr pipe,
							// full Docker JSON-file driver) — using the same
							// sink to report the recovery risks a second
							// panic-on-recover that kills the goroutine the
							// recover was meant to save. os.Stderr.Write is a
							// raw syscall and bypasses log's own mutex.
							// (b) Increment watchdogPanicCount so a panic-per-
							// tick loop is visible to external monitoring even
							// though WatchdogLastTickUnix continues to advance.
							watchdogPanicCount.Add(1)
							fmt.Fprintf(os.Stderr, "[ingestor] WATCHDOG RECOVERED panic processing source %q: %v\n", state.Tag, r)
						}
					}()
					watchdogTickSource(state, threshold, now, emit)
				}(s)
			}
		}
	}
}

// watchdogTickSource is one watchdog tick for one source: the liveness
// verdict, the disconnect escalation and the alert transition. The loop
// runs it under its per-source recover; tests call it directly to step
// one source through many ticks on a simulated clock.
//
// #1749: disconnect-escalation bookkeeping runs BEFORE the transition
// dispatch. checkSourceLiveness returns LivenessDisconnected when paho
// reports !IsConnected; maybeEscalateDisconnected tracks how long that
// has persisted and escalates with a forced reconnect when paho's own
// auto-reconnect machinery has clearly failed (multiplier × threshold
// without recovery).
func watchdogTickSource(s *SourceLivenessState, threshold time.Duration, now time.Time, emit func(...any)) {
	msg, kind := checkSourceLiveness(s, threshold, now)
	maybeEscalateDisconnected(s, kind, threshold, now, emit)
	maybeBoundReconnecting(s, kind, threshold, now, emit)
	processLivenessTransition(s, kind, msg, now, emit)
}

// maybeEscalateDisconnected (#1749) tracks how long a source has
// continuously been observed in LivenessDisconnected and triggers a
// forced reconnect (subject to forceReconnectThrottle) once the gap
// exceeds disconnectedReconnectMultiplier × threshold.
//
// Background: paho's SetAutoReconnect(true) is supposed to recover
// dropped connections on its own. In production we have observed paho
// silently giving up on one source — connectCount=1, disconnectCount=1,
// lastError="EOF", zero retries for 18h — while another source on the
// same binary reconnects fine. The existing watchdog's
// processLivenessTransition stays silent on LivenessDisconnected to
// avoid double-logging paho's own disconnect line; this escalation
// path is the recovery hook for the case where paho never tries again.
//
// Behavior:
//   - kind != LivenessDisconnected: clear DisconnectedSinceUnix (reset
//     the timer; recovery or other state). LivenessReconnecting (#1571) is
//     such a state: paho is still retrying by itself.
//   - kind == LivenessDisconnected, first observation: stamp
//     DisconnectedSinceUnix = now.
//   - kind == LivenessDisconnected, gap >= multiplier × threshold:
//     emit a WARN and call maybeForceReconnect (throttled). The
//     timestamp is NOT advanced beyond the original observation so the
//     emit fires on every tick past the boundary; the throttle inside
//     maybeForceReconnect handles the broker-hammering concern.
//
// emit is wrapped in defer/recover by the caller — a panic here does
// not kill the loop.
// disconnectedEscalationGap returns the gap (now - DisconnectedSinceUnix)
// at which the watchdog escalates a persistent LivenessDisconnected
// observation into a forced reconnect. Hoisted out of
// maybeEscalateDisconnected (#1810 round-1, adv #6) so it is computed
// once per call site rather than per-source-per-tick. The result
// includes a per-source jitter offset (#1810 round-1, Taleb #4) so
// that a shared-broker outage across N sources does NOT cause a
// synchronized thundering-herd reconnect at the multiplier × threshold
// boundary. Jitter range: 0..forceReconnectThrottle, deterministic per
// tag (hash-based, no RNG state) so retries do not phase-walk.
func disconnectedEscalationGap(tag string, threshold time.Duration) time.Duration {
	base := disconnectedReconnectMultiplier * threshold
	if forceReconnectThrottle <= 0 {
		return base
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(tag))
	jitter := time.Duration(h.Sum32()%uint32(forceReconnectThrottle/time.Millisecond)) * time.Millisecond
	return base + jitter
}

func maybeEscalateDisconnected(s *SourceLivenessState, kind LivenessKind, threshold time.Duration, now time.Time, emit func(...any)) {
	if kind != LivenessDisconnected {
		atomic.StoreInt64(&s.DisconnectedSinceUnix, 0)
		return
	}
	disconnectedSince := atomic.LoadInt64(&s.DisconnectedSinceUnix)
	if disconnectedSince == 0 {
		atomic.StoreInt64(&s.DisconnectedSinceUnix, now.Unix())
		return
	}
	gap := now.Sub(time.Unix(disconnectedSince, 0))
	escalateAt := disconnectedEscalationGap(s.Tag, threshold)
	if gap < escalateAt {
		return
	}
	// #1810 round-1 (adv #2 + Taleb #1): only emit the ESCALATION WARN
	// when we are actually going to issue a force-reconnect. Without
	// this throttle, every tick past the boundary re-emits the WARN
	// — for a 1m scan interval and a 1h outage, that's 55+ duplicate
	// alert lines. maybeForceReconnect already enforces
	// forceReconnectThrottle and writes its own "forcing reconnect"
	// telemetry, so the operator-visible log surface is still
	// complete; we just no longer drown them in pre-amble.
	lastForce := atomic.LoadInt64(&s.LastForceReconnectUnix)
	if lastForce != 0 && now.Sub(time.Unix(lastForce, 0)) < forceReconnectThrottle {
		return
	}
	emit(fmt.Sprintf("MQTT [%s] WATCHDOG ESCALATION: paho disconnected for %s (>%d×threshold=%s) with no auto-reconnect — forcing reconnect (#1749)",
		s.Tag, gap.Round(time.Second), disconnectedReconnectMultiplier, escalateAt))
	maybeForceReconnect(s, now, emit)
}

// maybeBoundReconnecting (#1571) is the limit on LivenessReconnecting, so an
// outage is never silent for good. It times each episode from the first
// tick that saw the source retrying; any other verdict and every reconnect
// (MarkReconnected) end the episode. Shorter episodes than the #1749 gap
// (disconnectedEscalationGap) stay silent. After it:
//   - paho made a connection attempt within the gap (AttemptCount moved):
//     one WARN with how long there has been no open connection and how many
//     attempts paho made, repeated with the hourly heartbeat. No forced
//     reconnect: paho is doing that already.
//   - AttemptCount has not moved for the gap: paho reports a retry but is
//     not trying (a hang inside paho, where not even ConnectionLost may
//     run). One escalation line that says so, repeated with the hourly
//     heartbeat. No forced reconnect: while paho reports a retry its status
//     is connecting, reconnecting or disconnecting, and Connect() starts
//     nothing in any of them. Only a restart of the ingestor helps.
//
// The WARN and the escalation are alerts (LastAlertUnix), so the usual
// recovery line comes once when messages flow again. The time and attempts
// count from the episode's first tick, so they can miss up to one tick.
func maybeBoundReconnecting(s *SourceLivenessState, kind LivenessKind, threshold time.Duration, now time.Time, emit func(...any)) {
	if kind != LivenessReconnecting {
		atomic.StoreInt64(&s.ReconnectingSinceUnix, 0)
		return
	}
	nowUnix := now.Unix()
	attempts := atomic.LoadInt64(&s.AttemptCount)
	since := atomic.LoadInt64(&s.ReconnectingSinceUnix)
	if since == 0 {
		atomic.StoreInt64(&s.ReconnectingAttemptsBase, attempts)
		atomic.StoreInt64(&s.ReconnectingAttemptsSeen, attempts)
		atomic.StoreInt64(&s.ReconnectingAttemptsMovedUnix, nowUnix)
		atomic.StoreInt64(&s.ReconnectingSinceUnix, nowUnix)
		return
	}
	if attempts != atomic.LoadInt64(&s.ReconnectingAttemptsSeen) {
		atomic.StoreInt64(&s.ReconnectingAttemptsSeen, attempts)
		atomic.StoreInt64(&s.ReconnectingAttemptsMovedUnix, nowUnix)
	}
	limit := disconnectedEscalationGap(s.Tag, threshold)
	down := now.Sub(time.Unix(since, 0))
	if down < limit {
		return
	}
	made := attempts - atomic.LoadInt64(&s.ReconnectingAttemptsBase)
	msg := fmt.Sprintf("MQTT [%s] WATCHDOG: no open connection to %s for %s (limit %s); paho made %d connection attempts in that time and is still retrying",
		s.Tag, s.Broker, down.Round(time.Second), limit, made)
	// An alert from before edge does not stand in for this one: a stall on
	// the lost connection, an earlier outage, or the WARN above when paho
	// stopped trying after it.
	// The hang and its edge are in whole seconds, as LastAlertUnix is: the
	// limit carries millisecond jitter, and a WARN inside the second of
	// moved + limit but before it must still be below the edge (#1719).
	edge := since
	moved := atomic.LoadInt64(&s.ReconnectingAttemptsMovedUnix)
	if limitSec := int64((limit + time.Second - 1) / time.Second); nowUnix-moved >= limitSec {
		idle := now.Sub(time.Unix(moved, 0))
		msg = fmt.Sprintf("MQTT [%s] WATCHDOG ESCALATION: no open connection to %s for %s (limit %s) and paho made %d connection attempts, none for %s, although it reports a retry — a forced reconnect cannot help here; restart the ingestor if this does not clear",
			s.Tag, s.Broker, down.Round(time.Second), limit, made, idle.Round(time.Second))
		edge = moved + limitSec
	}
	lastAlert := atomic.LoadInt64(&s.LastAlertUnix)
	switch {
	case lastAlert < edge:
		emit(msg)
	case now.Sub(time.Unix(lastAlert, 0)) >= livenessHeartbeatInterval:
		emit(fmt.Sprintf("MQTT [%s] WATCHDOG heartbeat: still reconnecting — %s", s.Tag, msg))
	default:
		return
	}
	markReconnectAlert(s, nowUnix)
}

// markReconnectAlert records an alert of the reconnect limit. ReconnectAlertUnix
// is stored first, so processLivenessTransition never sees LastAlertUnix
// holding this alert without it.
func markReconnectAlert(s *SourceLivenessState, nowUnix int64) {
	atomic.StoreInt64(&s.ReconnectAlertUnix, nowUnix)
	atomic.StoreInt64(&s.LastAlertUnix, nowUnix)
}

// processLivenessTransition applies the edge-trigger rules and updates
// LastAlertUnix accordingly. Separated for testability and to keep the
// loop body small.
func processLivenessTransition(s *SourceLivenessState, kind LivenessKind, msg string, now time.Time, emit func(...any)) {
	lastAlert := atomic.LoadInt64(&s.LastAlertUnix)
	switch kind {
	case LivenessStalled, LivenessNeverReceived:
		// #1571: an open alert from the reconnect limit was about a missing
		// connection. A stall on the connection that came back is a new
		// edge, with its forced reconnect.
		if lastAlert == 0 || lastAlert == atomic.LoadInt64(&s.ReconnectAlertUnix) {
			// First detection — fire WARN edge.
			emit(msg)
			atomic.StoreInt64(&s.LastAlertUnix, now.Unix())
			// #1335: ONLY LivenessStalled (paho reports connected but no
			// messages past threshold — classic half-open TCP) gets
			// force-reconnected. LivenessNeverReceived is almost always
			// an ACL deny / wrong channel hash — a new TCP socket won't
			// fix it and would just churn the broker. The distinct
			// "NEVER received" alarm is the right operator signal for
			// that class.
			if kind == LivenessStalled {
				maybeForceReconnect(s, now, emit)
			}
			return
		}
		// Already alerted; only re-emit on heartbeat interval to avoid log flood.
		if now.Sub(time.Unix(lastAlert, 0)) >= livenessHeartbeatInterval {
			emit(fmt.Sprintf("MQTT [%s] WATCHDOG heartbeat: still stalled — %s", s.Tag, msg))
			atomic.StoreInt64(&s.LastAlertUnix, now.Unix())
			// Heartbeat re-emit on a still-Stalled source: try another
			// force-reconnect IF the throttle window has elapsed. Under
			// a persistent broker issue this caps at one attempt per
			// heartbeat (1h) — orders of magnitude under any rate
			// limit and well within "don't hammer the broker".
			if kind == LivenessStalled {
				maybeForceReconnect(s, now, emit)
			}
		}
	case LivenessOK:
		// A recovery needs a message. Right after a reconnect the clock is
		// cleared and the source is quiet within its grace; an alert that
		// the reconnect kept open stays open until a message arrives.
		if lastAlert != 0 && atomic.LoadInt64(&s.LastMessageUnix) != 0 {
			// Recovered: emit INFO once, clear the cooldown.
			emit(fmt.Sprintf("MQTT [%s] WATCHDOG INFO: messages flowing again (recovered)", s.Tag))
			atomic.StoreInt64(&s.LastAlertUnix, 0)
		}
	case LivenessDisconnected, LivenessReconnecting:
		// PR #1216 r2 item 1: disconnect is NOT recovery. Stay completely
		// silent — paho's reconnect handler already logs the drop — and
		// preserve LastAlertUnix so the WARN edge can re-fire if/when
		// the source comes back stalled. Clearing the cooldown here
		// would mean a flapping source spams the WARN every cycle.
	}
}

// maybeForceReconnect invokes ForceReconnectFn IFF (a) one is wired and
// (b) the throttle window (forceReconnectThrottle) has elapsed since
// the most recent forced reconnect for this source. Logs WATCHDOG
// telemetry before/after so operators can correlate the reconnect with
// downstream paho ConnectionAttempt/OnConnect lines.
func maybeForceReconnect(s *SourceLivenessState, now time.Time, emit func(...any)) {
	if s.ForceReconnectFn == nil {
		return
	}
	lastForce := atomic.LoadInt64(&s.LastForceReconnectUnix)
	if lastForce != 0 && now.Sub(time.Unix(lastForce, 0)) < forceReconnectThrottle {
		emit(fmt.Sprintf("MQTT [%s] WATCHDOG suppressing forced reconnect (last attempt %s ago, throttle %s)",
			s.Tag, now.Sub(time.Unix(lastForce, 0)).Round(time.Second), forceReconnectThrottle))
		return
	}
	atomic.StoreInt64(&s.LastForceReconnectUnix, now.Unix())
	emit(fmt.Sprintf("MQTT [%s] WATCHDOG forcing reconnect (half-open TCP suspected — paho.IsConnected==true but no messages)", s.Tag))
	// Run in a goroutine: ForceReconnectFn typically calls
	// client.Disconnect(250) which blocks up to 250ms, then
	// client.Connect() which can block on the connect timeout. The
	// watchdog goroutine must not stall a per-tick scan over a single
	// slow source. Shutdown does not wait for it, so its emit may come
	// after the watchdog stopped; newAsyncEmit drops that line (#103).
	go func() {
		s.ForceReconnectFn()
		emit(fmt.Sprintf("MQTT [%s] WATCHDOG reconnect attempt issued", s.Tag))
	}()
}
