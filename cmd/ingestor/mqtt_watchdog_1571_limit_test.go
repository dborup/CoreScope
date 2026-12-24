package main

import (
	"crypto/tls"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// #1571 review finding 1: LivenessReconnecting has a limit. A source that
// has been retrying for as long as the #1749 limit
// (disconnectedEscalationGap) gets one WARN with how long there has been no
// open connection and how many attempts paho made, repeated with the hourly
// heartbeat. If AttemptCount has not moved for that long, paho is not
// retrying, and the line is an escalation that says so. Nothing is forced:
// Connect() does nothing while paho reports a retry. Shorter outages stay
// silent.

const reconnectLimitLine1571 = "no open connection to"

var madeAttempts1571 = regexp.MustCompile(`paho made (\d+) connection attempts`)

// limitEdges1571 are the first reconnect-limit WARNs (heartbeats and the
// stuck-paho escalation excluded).
func limitEdges1571(w *watchdogSim) []simLine {
	var out []simLine
	for _, l := range w.matching(reconnectLimitLine1571) {
		if !strings.Contains(l.text, "heartbeat") && !strings.Contains(l.text, "ESCALATION") {
			out = append(out, l)
		}
	}
	return out
}

func madeIn1571(t *testing.T, line string) int {
	t.Helper()
	m := madeAttempts1571.FindStringSubmatch(line)
	if m == nil {
		t.Fatalf("the line must state how many attempts paho made; got %q", line)
	}
	n, _ := strconv.Atoi(m[1])
	return n
}

// tickStuck1571 is one watchdog tick in which a forced reconnect does not
// bring the connection back (paho's retry loop is stuck), unlike
// watchdogSim.tick, which runs MarkReconnected after it.
func tickStuck1571(w *watchdogSim, now time.Time) {
	w.mu.Lock()
	w.now = now
	w.mu.Unlock()
	watchdogTickSource(w.s, quietSourceThreshold, now, w.emit)
}

// A 2 h outage that paho retries (an attempt every 30 s): one WARN at the
// limit with the time and the attempt count, one heartbeat an hour later, no
// forced reconnect, and the recovery line once when messages flow again.
func TestMQTTStallWatchdog_LongRetryIsBounded_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	const tag = "retrying-bounded"
	w, open := retryingSim1571(tag, t0)
	limit := disconnectedEscalationGap(tag, quietSourceThreshold)

	w.s.MarkMessage(t0)
	open.Store(false)
	w.s.MarkDisconnected(t0.Add(30 * time.Second))
	back := t0.Add(2*time.Hour + 30*time.Second)
	reconnected := false
	for at := t0.Add(time.Minute); !at.After(back.Add(time.Hour)); at = at.Add(time.Minute) {
		if at.Before(back) {
			atomic.AddInt64(&w.s.AttemptCount, 2)
		} else if !reconnected {
			open.Store(true)
			w.s.MarkReconnected(back)
			reconnected = true
		}
		if at.After(back.Add(time.Minute)) && at.Sub(t0)%(2*time.Minute) == 0 {
			w.s.MarkMessage(at)
		}
		w.tick(at)
	}

	edges := limitEdges1571(w)
	if len(edges) != 1 {
		t.Fatalf("a 2 h outage that paho retries must log exactly one reconnect-limit WARN; got %d\n%s", len(edges), w.summary())
	}
	firstSeen := t0.Add(time.Minute) // the first tick that saw paho retrying
	if earliest, latest := firstSeen.Add(limit), firstSeen.Add(limit+time.Minute); edges[0].at.Before(earliest) || edges[0].at.After(latest) {
		t.Errorf("the WARN must come between %s and %s; got %s\n%s", earliest.Format("15:04:05"), latest.Format("15:04:05"), edges[0].at.Format("15:04:05"), w.summary())
	}
	if want := fmt.Sprintf("for %s", edges[0].at.Sub(firstSeen)); !strings.Contains(edges[0].text, want) {
		t.Errorf("the WARN must state how long there has been no open connection (%q); got %q", want, edges[0].text)
	}
	if got, want := madeIn1571(t, edges[0].text), int(2*edges[0].at.Sub(firstSeen)/time.Minute); got != want {
		t.Errorf("the WARN must count the attempts since the outage began: got %d, want %d (%q)", got, want, edges[0].text)
	}
	if n := len(w.matching("heartbeat: still reconnecting")); n != 1 {
		t.Errorf("one hourly heartbeat in the 2 h outage; got %d\n%s", n, w.summary())
	}
	for _, line := range []string{"WATCHDOG forcing reconnect", "ESCALATION", "no messages received for"} {
		if n := len(w.matching(line)); n != 0 {
			t.Errorf("paho is retrying: no %q; got %d\n%s", line, n, w.summary())
		}
	}
	recovered := w.matching("messages flowing again")
	if len(recovered) != 1 || recovered[0].at.Before(back) {
		t.Errorf("the recovery line must come once, after the reconnect; got %d\n%s", len(recovered), w.summary())
	}
}

// Short outages stay silent, also many in a row: every reconnect ends the
// episode, even one that no tick sees (30 s up between 20 min outages).
// Three long outages give one WARN each, counting only that outage's
// attempts, and one recovery line at the end.
func TestMQTTStallWatchdog_OutagesInARowAreBoundedEach_1571(t *testing.T) {
	type outage struct{ lost, back time.Time }
	run := func(tag string, down, up time.Duration, n int) (*watchdogSim, []outage) {
		t0 := time.Unix(time.Now().Unix(), 0)
		w, open := retryingSim1571(tag, t0)
		w.s.MarkMessage(t0)
		var outages []outage
		lost := t0.Add(30 * time.Second)
		for i := 0; i < n; i++ {
			outages = append(outages, outage{lost, lost.Add(down)})
			lost = lost.Add(down + up)
		}
		end := outages[n-1].back
		i, isDown := 0, false
		for at := t0.Add(15 * time.Second); !at.After(end.Add(30 * time.Minute)); at = at.Add(15 * time.Second) {
			if i < n && !isDown && !at.Before(outages[i].lost) {
				open.Store(false)
				w.s.MarkDisconnected(at)
				isDown = true
			}
			if isDown && !at.Before(outages[i].back) {
				open.Store(true)
				w.s.MarkReconnected(at)
				isDown = false
				i++
			}
			if at.Sub(t0)%time.Minute != 0 {
				continue // paho's 30 s retries and the 60 s tick below
			}
			if isDown {
				atomic.AddInt64(&w.s.AttemptCount, 2)
			}
			if at.After(end) && at.Sub(t0)%(2*time.Minute) == 0 {
				w.s.MarkMessage(at)
			}
			w.tick(at)
		}
		return w, outages
	}

	t.Run("short outages in a row", func(t *testing.T) {
		w, _ := run("short-in-a-row", 20*time.Minute, 30*time.Second, 6)
		for _, line := range []string{reconnectLimitLine1571, "WATCHDOG forcing reconnect", "ESCALATION", "no messages received for"} {
			if n := len(w.matching(line)); n != 0 {
				t.Errorf("20 min outages, each under the limit, must log no %q; got %d\n%s", line, n, w.summary())
			}
		}
	})

	t.Run("long outages in a row", func(t *testing.T) {
		const tag = "long-in-a-row"
		w, outages := run(tag, 30*time.Minute, time.Minute, 3)
		limit := disconnectedEscalationGap(tag, quietSourceThreshold)
		edges := limitEdges1571(w)
		if len(edges) != len(outages) {
			t.Fatalf("three 30 min outages: want one reconnect-limit WARN each; got %d\n%s", len(edges), w.summary())
		}
		for k, e := range edges {
			// Losses fall 30 s before a tick: the first tick of the outage.
			firstSeen := outages[k].lost.Add(30 * time.Second)
			if d := e.at.Sub(firstSeen); d < limit || d > limit+time.Minute {
				t.Errorf("WARN %d must come at the limit after its outage's first tick %s; got %s\n%s", k, firstSeen.Format("15:04:05"), e.at.Format("15:04:05"), w.summary())
			}
			if got, want := madeIn1571(t, e.text), int(2*e.at.Sub(firstSeen)/time.Minute); got != want {
				t.Errorf("WARN %d must count only its own outage's attempts: got %d, want %d (%q)", k, got, want, e.text)
			}
		}
		if n := len(w.matching("messages flowing again")); n != 1 {
			t.Errorf("one recovery line when messages flow again; got %d\n%s", n, w.summary())
		}
		for _, line := range []string{"WATCHDOG forcing reconnect", "ESCALATION", "no messages received for"} {
			if n := len(w.matching(line)); n != 0 {
				t.Errorf("paho retried every outage: no %q; got %d\n%s", line, n, w.summary())
			}
		}
	})
}

// The hang the review describes: paho reports a retry (IsConnected true, no
// open connection) but makes no attempt, and ConnectionLost never ran. One
// escalation once paho has made no attempt for the limit, then an hourly
// heartbeat, and never a forced reconnect: Connect() does nothing in this
// state (TestPahoConnectIsANoOpWhileRetrying_1571). The recovery line comes
// once when the source is back. Also when paho hangs after it made attempts.
func TestMQTTStallWatchdog_HungRetryEscalates_1571(t *testing.T) {
	for _, tc := range []struct {
		name     string
		trying   time.Duration // paho makes attempts this long, then hangs
		warnings int           // reconnect-limit WARNs before the hang counts
	}{
		{"hung from the start", 0, 0},
		{"hung after some attempts", 10 * time.Minute, 1},
		{"hung long after the WARN", 40 * time.Minute, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t0 := time.Unix(time.Now().Unix(), 0)
			const tag = "hung-retry"
			w, open := retryingSim1571(tag, t0)
			limit := disconnectedEscalationGap(tag, quietSourceThreshold)

			w.s.MarkMessage(t0)
			atomic.StoreInt64(&w.s.AttemptCount, 3) // attempts from before the outage
			open.Store(false)
			lastTry := t0.Add(time.Minute) // the first tick that sees the outage
			back := t0.Add(5 * time.Hour)
			for at := t0.Add(time.Minute); !at.After(back.Add(30 * time.Minute)); at = at.Add(time.Minute) {
				switch {
				case at.Sub(t0) > time.Minute && at.Sub(t0) <= tc.trying:
					atomic.AddInt64(&w.s.AttemptCount, 2)
					lastTry = at
				case at.Equal(back):
					open.Store(true)
					w.s.MarkReconnected(at)
				case at.After(back) && at.Sub(t0)%(2*time.Minute) == 0:
					w.s.MarkMessage(at)
				}
				tickStuck1571(w, at)
			}

			if n := len(limitEdges1571(w)); n != tc.warnings {
				t.Errorf("want %d reconnect-limit WARN; got %d\n%s", tc.warnings, n, w.summary())
			}
			escalations := w.matching("ESCALATION")
			if len(escalations) == 0 {
				t.Fatalf("paho made no attempt for hours: the escalation must fire\n%s", w.summary())
			}
			first := escalations[0]
			if strings.Contains(first.text, "heartbeat") || first.at.Before(lastTry.Add(limit)) || first.at.After(lastTry.Add(limit+time.Minute)) {
				t.Errorf("the escalation must come at the limit (%s) after the last attempt %s; got %s %q", limit, lastTry.Format("15:04:05"), first.at.Format("15:04:05"), first.text)
			}
			made := 0
			if tc.trying > 0 {
				made = 2 * int(tc.trying/time.Minute-1)
			}
			if !strings.Contains(first.text, reconnectLimitLine1571) || madeIn1571(t, first.text) != made {
				t.Errorf("the escalation must say there is no open connection and that paho made %d attempts; got %q", made, first.text)
			}
			for k := 1; k < len(escalations); k++ {
				if gap := escalations[k].at.Sub(escalations[k-1].at); gap != livenessHeartbeatInterval || !strings.Contains(escalations[k].text, "heartbeat") {
					t.Errorf("the escalation repeats with the hourly heartbeat; line %d came after %s: %q", k, gap, escalations[k].text)
				}
			}
			if want := 1 + int(back.Add(-time.Minute).Sub(first.at)/livenessHeartbeatInterval); len(escalations) != want {
				t.Errorf("want %d escalation lines until the source is back; got %d\n%s", want, len(escalations), w.summary())
			}
			if n := len(w.matching("WATCHDOG forcing reconnect")); n != 0 {
				t.Errorf("a forced reconnect does nothing while paho reports a retry; got %d\n%s", n, w.summary())
			}
			if n := len(w.stallEdges()); n != 0 {
				t.Errorf("no stall WARN while there is no open connection; got %d\n%s", n, w.summary())
			}
			if r := w.matching("messages flowing again"); len(r) != 1 || r[0].at.Before(back) {
				t.Errorf("the recovery line must come once, after the reconnect; got %d\n%s", len(r), w.summary())
			}
		})
	}
}

// Why the limit forces nothing: with a real paho client in its retry loop,
// Connect() returns without a new connection attempt and leaves the loop
// alone. If a paho update changes this, the escalation can force again.
func TestPahoConnectIsANoOpWhileRetrying_1571(t *testing.T) {
	var attempts atomic.Int64
	opts := mqtt.NewClientOptions().AddBroker("tcp://127.0.0.1:1").
		SetConnectRetry(true).SetConnectRetryInterval(time.Hour).
		SetConnectionAttemptHandler(func(_ *url.URL, c *tls.Config) *tls.Config {
			attempts.Add(1)
			return c
		})
	c := mqtt.NewClient(opts)
	c.Connect()
	t.Cleanup(func() { c.Disconnect(0) })
	if !pollUntil(forceReconnectTestDeadline, func() bool { return attempts.Load() == 1 }) {
		t.Fatal("precondition: paho must make its first attempt")
	}
	if !c.IsConnected() || c.IsConnectionOpen() {
		t.Fatalf("precondition: paho must report a retry; IsConnected=%v IsConnectionOpen=%v", c.IsConnected(), c.IsConnectionOpen())
	}
	if !c.Connect().WaitTimeout(forceReconnectTestDeadline) {
		t.Error("Connect() while paho retries must return at once")
	}
	time.Sleep(200 * time.Millisecond)
	if n := attempts.Load(); n != 1 {
		t.Errorf("Connect() while paho retries started an attempt (%d in all): the escalation of maybeBoundReconnecting could force a reconnect after all", n)
	}
}

// A source that never had a message is covered by the cold-start rule: it
// gets the NEVER received WARN and the heartbeat while paho retries, and no
// reconnect-limit line or forced reconnect on top (as on master).
func TestMQTTStallWatchdog_NeverSentRetryingIsNotSilent_1571(t *testing.T) {
	for _, attempting := range []bool{true, false} {
		t.Run(fmt.Sprintf("attempting=%v", attempting), func(t *testing.T) {
			t0 := time.Unix(time.Now().Unix(), 0)
			w, open := retryingSim1571("never-sent-retrying", t0)
			open.Store(false)
			for at := t0.Add(time.Minute); !at.After(t0.Add(2 * time.Hour)); at = at.Add(time.Minute) {
				if attempting {
					atomic.AddInt64(&w.s.AttemptCount, 2)
				}
				tickStuck1571(w, at)
			}
			never := w.matching("NEVER received")
			if len(never) < 2 || strings.Contains(never[0].text, "heartbeat") || !strings.Contains(never[1].text, "heartbeat") {
				t.Errorf("want the NEVER received WARN and then its heartbeat; got\n%s", w.summary())
			}
			for _, line := range []string{reconnectLimitLine1571, "WATCHDOG forcing reconnect", "ESCALATION"} {
				if n := len(w.matching(line)); n != 0 {
					t.Errorf("a source that never sent must log no %q; got %d\n%s", line, n, w.summary())
				}
			}
		})
	}
}

// The reconnect-limit WARN does not use up the stall edge: a source that
// comes back after a long outage and stays connected and silent still gets
// its own stall WARN and forced reconnect within threshold plus one tick.
func TestMQTTStallWatchdog_StallAfterBoundedOutageAlarms_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	w, open := retryingSim1571("stall-after-bounded-outage", t0)
	w.s.MarkMessage(t0)
	open.Store(false)
	w.s.MarkDisconnected(t0.Add(30 * time.Second))
	back := t0.Add(40*time.Minute + 30*time.Second)
	for at := t0.Add(time.Minute); !at.After(back.Add(30 * time.Minute)); at = at.Add(time.Minute) {
		if at.Before(back) {
			atomic.AddInt64(&w.s.AttemptCount, 2)
		} else if !open.Load() {
			open.Store(true)
			w.s.MarkReconnected(back)
		}
		w.tick(at)
	}
	if n := len(limitEdges1571(w)); n != 1 {
		t.Fatalf("want one reconnect-limit WARN during the 40 min outage; got %d\n%s", n, w.summary())
	}
	edges := w.stallEdges()
	if len(edges) != 1 {
		t.Fatalf("connected and silent after the outage: want one stall WARN; got %d\n%s", len(edges), w.summary())
	}
	if latest := back.Add(quietSourceThreshold + time.Minute); edges[0].at.After(latest) {
		t.Errorf("the stall WARN must come by %s; got %s\n%s", latest.Format("15:04:05"), edges[0].at.Format("15:04:05"), w.summary())
	}
	if forced := w.matching("WATCHDOG forcing reconnect"); len(forced) != 1 || forced[0].at.Before(back) {
		t.Errorf("one forced reconnect, at the stall edge; got %d\n%s", len(forced), w.summary())
	}
}

// syncConnectClient1571 runs OnConnect inside Connect(), so the forced
// reconnect's OnConnect has finished before ForceReconnectFn returns.
type syncConnectClient1571 struct {
	*subscribeClient1363
	onConnect func(mqtt.Client)
}

func (c *syncConnectClient1571) Disconnect(uint) { c.open.Store(false) }
func (c *syncConnectClient1571) Connect() mqtt.Token {
	c.open.Store(true)
	c.onConnect(c)
	return &fakeToken{}
}

// Review finding 2: the forced reconnect stamps the outage before it
// re-dials. If OnConnect finished before a late stamp, the stamp would sit
// on an open connection and the next reconnect would count connected
// silence as outage.
func TestMQTTForcedReconnectStampsBeforeRedial_1571(t *testing.T) {
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883"}, t.Name())
	setup.subscriptions.policy.ackTimeout = time.Hour
	t.Cleanup(setup.stopSubscriptions)
	c := &syncConnectClient1571{subscribeClient1363: newSubscribeClient1363(t), onConnect: setup.opts.OnConnect}
	c.results <- &delayedSUBACK1363{done: make(chan struct{})}
	setup.attachClient(c)

	setup.liveness.ForceReconnectFn()
	if !c.open.Load() {
		t.Fatal("precondition: the forced reconnect must leave the connection open")
	}
	if got := atomic.LoadInt64(&setup.liveness.OutageStartUnix); got != 0 {
		t.Fatalf("OutageStartUnix = %d on an open connection after the forced reconnect's OnConnect: the stamp must come before the re-dial", got)
	}
}

// With production's wiring and a real paho client that keeps retrying, a
// tick at the limit logs the reconnect-limit WARN with the attempts paho
// made, and forces nothing.
func TestMQTTStallWatchdog_RealPahoLongRetryWarnsWithoutForcing_1571(t *testing.T) {
	b := newForceReconnectTestBroker(t)
	w := newPahoWatchdog1571(t, b)
	s := w.setup.liveness
	limit := disconnectedEscalationGap(s.Tag, quietSourceThreshold)

	s.MarkMessage(time.Now())
	w.drop(t, b)
	start := time.Now()
	watchdogTickSource(s, quietSourceThreshold, start, w.emit) // the first tick that sees paho retrying
	base := atomic.LoadInt64(&s.AttemptCount)
	if !pollUntil(forceReconnectTestDeadline, func() bool { return atomic.LoadInt64(&s.AttemptCount) >= base+2 }) {
		t.Fatal("precondition: paho must keep dialing while the broker is down")
	}
	watchdogTickSource(s, quietSourceThreshold, start.Add(limit), w.emit)
	if n := w.count(reconnectLimitLine1571); n != 1 {
		t.Errorf("a tick at the limit of a retrying outage must log one reconnect-limit WARN; got %d\n%s", n, w.log())
	}
	if n := w.count("WATCHDOG forcing reconnect") + w.count("ESCALATION"); n != 0 {
		t.Errorf("paho is retrying: no forced reconnect; got\n%s", w.log())
	}
	if m := madeAttempts1571.FindStringSubmatch(w.log()); m == nil || m[1] == "0" {
		t.Errorf("the WARN must count paho's attempts (at least 2); got\n%s", w.log())
	}
}

// When paho gives up mid-outage (IsConnected false) the #1749 escalation
// takes over, and the reconnect limit starts over once paho retries again:
// 20 min retrying, 30 min given up, 20 min retrying gives the #1749 lines
// but no reconnect-limit line.
func TestMQTTStallWatchdog_GaveUpRestartsTheLimit_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	w, open := retryingSim1571("gave-up-mid-outage", t0)
	var gaveUp atomic.Bool
	w.s.IsConnectedFn = func() bool { return !gaveUp.Load() }
	w.s.MarkMessage(t0)
	open.Store(false)
	for at := t0.Add(time.Minute); !at.After(t0.Add(70 * time.Minute)); at = at.Add(time.Minute) {
		gaveUp.Store(at.After(t0.Add(20*time.Minute)) && !at.After(t0.Add(50*time.Minute)))
		atomic.AddInt64(&w.s.AttemptCount, 2)
		tickStuck1571(w, at)
	}
	if n := len(w.matching("paho disconnected for")); n == 0 {
		t.Errorf("30 min given up: the #1749 escalation must fire\n%s", w.summary())
	}
	if n := len(w.matching(reconnectLimitLine1571)); n != 0 {
		t.Errorf("each retrying stretch is 20 min, under the limit: no reconnect-limit line; got %d\n%s", n, w.summary())
	}
}
