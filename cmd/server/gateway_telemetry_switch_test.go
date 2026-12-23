package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The automatic switch of route on the server: the owner's
// choice on the opt-in, the state that shows a switch, and the job that
// queues one for a route that stopped answering.

// switchEnv is the routes env with two routes to the target: its
// observer directly (SNR 4), and through M 3333 (named "Middle").
func switchEnv(t *testing.T) (*routesEnv, string) {
	t.Helper()
	e := newRoutesEnv(t)
	m := pk789("3")
	e.heard(e.target, 4)
	e.middle(m, "Middle")
	e.heard(m, 8)
	e.listNames(m, 9.5, 60, 1_797_000_600)
	return e, m
}

// seedSwitch adds the target's row with the switch on, on observer through
// hop ("" for direct), with three requests unanswered: two misses and one
// in flight past its answer window.
func (e *routesEnv) seedSwitch(observer, hop string) {
	e.t.Helper()
	var h interface{}
	if hop != "" {
		h = hop
	}
	e.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, hop, enabled_at, awaiting, misses, last_try_at, auto_switch)
		VALUES (?, ?, ?, ?, 1, 1, 2, ?, 1)`, e.target, accAID, observer, h, e.clock.Add(-gateway.TelemetryAnswerWindow).Unix())
}

func (e *routesEnv) switchPass() int {
	e.t.Helper()
	n, err := e.srv.telemetrySwitchPass(context.Background())
	if err != nil {
		e.t.Fatal(err)
	}
	if q := e.telQueued(); len(q) != n {
		e.t.Fatalf("%d queued, the pass said %d", len(q), n)
	}
	return n
}

func TestTelemetrySwitch_QueuesTheBestOtherRoute(t *testing.T) {
	e, _ := switchEnv(t)
	e.seedSwitch(gwTestObserver, "")
	if n := e.switchPass(); n != 1 {
		t.Fatalf("queued %d", n)
	}
	q := e.telQueued()[0]
	if q.Validate() != nil || !q.On || q.AccountID != accAID || q.Target != e.target || q.Observer != gwTestObserver || q.Hop != "3333" ||
		q.AutoSwitch != nil || q.Auto == nil || *q.Auto != (gateway.TelemetrySwitch{FromObserver: gwTestObserver}) || q.CreatedAt != e.clock.UnixMilli() {
		t.Fatalf("from direct: %+v %+v", q, q.Auto)
	}
	// Through M, the best other route is the direct one.
	e2, _ := switchEnv(t)
	e2.seedSwitch(gwTestObserver, "3333")
	if n := e2.switchPass(); n != 1 {
		t.Fatalf("queued %d", n)
	}
	if q := e2.telQueued()[0]; q.Hop != "" || q.Observer != gwTestObserver || *q.Auto != (gateway.TelemetrySwitch{FromObserver: gwTestObserver, FromHop: "3333"}) {
		t.Fatalf("from M: %+v %+v", q, q.Auto)
	}
	// From a chain (an own route), the best other route is the
	// direct one, and the chain is the route switched from.
	e4, _ := switchEnv(t)
	e4.seedSwitch(gwTestObserver, "33334444")
	if n := e4.switchPass(); n != 1 {
		t.Fatalf("queued %d", n)
	}
	if q := e4.telQueued()[0]; q.Validate() != nil || q.Hop != "" || *q.Auto != (gateway.TelemetrySwitch{FromObserver: gwTestObserver, FromHop: "33334444"}) {
		t.Fatalf("from a chain: %+v %+v", q, q.Auto)
	}
	// A row stored in lower case is the same route, and is sent upper-cased.
	e3, _ := switchEnv(t)
	e3.seedSwitch(strings.ToLower(gwTestObserver), "")
	if e3.switchPass() != 1 || e3.telQueued()[0].Hop != "3333" || e3.telQueued()[0].Auto.FromObserver != gwTestObserver {
		t.Fatalf("lower case: %+v", e3.telQueued())
	}
}

// Due at the edges: the in-flight request exactly at its answer window,
// and the last switch exactly switchHours ago.
func TestTelemetrySwitch_TheEdges(t *testing.T) {
	e, _ := switchEnv(t)
	e.seedSwitch(gwTestObserver, "")
	e.exec(`UPDATE gateway_telemetry_nodes SET switched_at = ?`, e.clock.Add(-24*time.Hour).Unix())
	if n := e.switchPass(); n != 1 {
		t.Fatalf("a day after the last switch: %d", n)
	}
	e1, _ := switchEnv(t)
	e1.seedSwitch(gwTestObserver, "")
	e1.exec(`UPDATE gateway_telemetry_nodes SET enabled_at = ?`, e1.clock.Add(-24*time.Hour).Unix())
	if n := e1.switchPass(); n != 1 {
		t.Fatalf("a day after the owner's pick: %d", n)
	}
	e2, _ := switchEnv(t)
	e2.seedSwitch(gwTestObserver, "")
	e2.exec(`UPDATE gateway_telemetry_nodes SET awaiting = 0, misses = 3, last_try_at = ?`, e2.clock.Unix())
	if n := e2.switchPass(); n != 1 {
		t.Fatalf("three misses, nothing in flight: %d", n)
	}
}

func TestTelemetrySwitch_NotDue(t *testing.T) {
	for name, mod := range map[string]func(*routesEnv, string){
		"the switch off": func(e *routesEnv, _ string) {
			e.exec(`UPDATE gateway_telemetry_nodes SET auto_switch = 0 WHERE pubkey = ?`, e.target)
		},
		"two unanswered": func(e *routesEnv, _ string) {
			e.exec(`UPDATE gateway_telemetry_nodes SET awaiting = 0 WHERE pubkey = ?`, e.target)
		},
		"one in flight within its window": func(e *routesEnv, _ string) {
			e.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, e.clock.Add(-gateway.TelemetryAnswerWindow).Unix()+1, e.target)
		},
		"switched within the day": func(e *routesEnv, _ string) {
			e.exec(`UPDATE gateway_telemetry_nodes SET switched_at = ? WHERE pubkey = ?`, e.clock.Add(-24*time.Hour).Unix()+1, e.target)
		},
		"the owner's pick within the day": func(e *routesEnv, _ string) {
			e.exec(`UPDATE gateway_telemetry_nodes SET enabled_at = ?, switched_at = ? WHERE pubkey = ?`,
				e.clock.Add(-24*time.Hour).Unix()+1, e.clock.Add(-48*time.Hour).Unix(), e.target)
		},
		"no other route": func(e *routesEnv, m string) {
			e.exec(`DELETE FROM gateway_telemetry_neighbours WHERE pubkey = ?`, m)
		},
		"another account's row": func(e *routesEnv, _ string) {
			e.exec(`UPDATE gateway_telemetry_nodes SET account_id = 'someone else' WHERE pubkey = ?`, e.target)
		},
		"no longer a repeater": func(e *routesEnv, _ string) {
			e.exec(`UPDATE nodes SET role = 'companion' WHERE public_key = ?`, e.target)
		},
		"the gateway closed to the account": func(e *routesEnv, _ string) { e.allowOnly(pk789("b")) },
	} {
		e, m := switchEnv(t)
		e.seedSwitch(gwTestObserver, "")
		mod(e, m)
		if n := e.switchPass(); n != 0 {
			t.Errorf("%s: queued %d %+v", name, n, e.telQueued())
		}
	}
	// Telemetry off: no pass at all.
	e := &routesEnv{gwTelEnv: newGwTelEnv(t, func(c *gateway.Config) { off := false; c.Telemetry.Enabled = &off })}
	if n, err := e.srv.telemetrySwitchPass(context.Background()); n != 0 || err != nil {
		t.Fatalf("telemetry off: %d %v", n, err)
	}
}

// The owner's choice comes with on, as sent; off ignores it.
func TestTelemetrySwitch_TheOwnersChoice(t *testing.T) {
	e, _ := switchEnv(t)
	body := func(on bool, auto *bool) string {
		b, _ := json.Marshal(GatewayTelemetrySetRequest{Target: e.target, Observer: gwTestObserver, On: &on, AutoSwitch: auto})
		return string(b)
	}
	yes, no := true, false
	for name, tc := range map[string]struct {
		on   bool
		auto *bool
		want *bool
	}{
		"on with it":     {true, &yes, &yes},
		"on without it":  {true, &no, &no},
		"on, not sent":   {true, nil, nil},
		"off ignores it": {false, &yes, nil},
	} {
		code, ref, id := e.set(body(tc.on, tc.auto))
		q, ok := e.queuedByID(id)
		if code != http.StatusAccepted || !ok {
			t.Fatalf("%s: %d %+v", name, code, ref)
		}
		if (q.AutoSwitch == nil) != (tc.want == nil) || (q.AutoSwitch != nil && *q.AutoSwitch != *tc.want) || q.Auto != nil {
			t.Errorf("%s: autoSwitch %v auto %+v", name, q.AutoSwitch, q.Auto)
		}
	}
}

// The choice alone: {target, autoSwitch} without on queues it with no
// route, for the owner only. On an account gateway.allowCompanions leaves
// out, false passes as turning off does and true is refused as on is;
// neither on nor autoSwitch is a bad request.
func TestTelemetrySwitch_TheChoiceAlone(t *testing.T) {
	e, _ := switchEnv(t)
	for _, v := range []bool{true, false} {
		code, ref, id := e.set(fmt.Sprintf(`{"target":%q,"autoSwitch":%v}`, strings.ToUpper(e.target), v))
		q, ok := e.queuedByID(id)
		if code != http.StatusAccepted || !ok || q.On || q.Observer != "" || q.Hop != "" || q.Auto != nil || q.AutoSwitch == nil ||
			*q.AutoSwitch != v || q.AccountID != accAID || q.Target != e.target || q.Validate() != nil {
			t.Fatalf("%v: %d %+v %+v", v, code, ref, q)
		}
	}
	if code, _, _ := e.set(fmt.Sprintf(`{"target":%q}`, e.target)); code != http.StatusBadRequest {
		t.Fatalf("neither: %d", code)
	}
	if code, ref, _ := e.set(fmt.Sprintf(`{"target":%q,"autoSwitch":true}`, pk789("9"))); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("not the owner: %d %+v", code, ref)
	}
	e.allowOnly(pk789("b"))
	before := len(e.telQueued())
	if code, ref, _ := e.set(fmt.Sprintf(`{"target":%q,"autoSwitch":true}`, e.target)); code != http.StatusNotFound || len(e.telQueued()) != before {
		t.Fatalf("closed, true: %d %+v", code, ref)
	}
	if code, ref, _ := e.set(fmt.Sprintf(`{"target":%q,"autoSwitch":false}`, e.target)); code != http.StatusAccepted {
		t.Fatalf("closed, false: %d %+v", code, ref)
	}
}

// The owner's state shows the choice and the last switch, with the route
// switched from named as via is; everyone else sees neither.
func TestTelemetrySwitch_TheStateShowsIt(t *testing.T) {
	e, m := switchEnv(t)
	e.seedKey(gwTelKey)
	e.seedSwitch(gwTestObserver, "")
	_, got := e.get("/api/gateway/telemetry/" + e.target)
	if !got.AutoSwitch || got.SwitchedAt != nil || got.SwitchedFrom != nil {
		t.Fatalf("before a switch: %v %v %+v", got.AutoSwitch, got.SwitchedAt, got.SwitchedFrom)
	}
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = NULL, switched_at = 1797000000, switched_from_observer = ?, switched_from_hop = '3333'
		WHERE pubkey = ?`, gwTestObserver, e.target)
	_, got = e.get("/api/gateway/telemetry/" + e.target)
	if got.SwitchedAt == nil || *got.SwitchedAt != 1_797_000_000 || got.SwitchedFrom == nil || got.SwitchedFrom.Key != gwTestObserver ||
		!sameHops(got.SwitchedFrom.Hops, GatewayTelemetryHop{Prefix: "3333", Pubkey: m, Name: "Middle"}) {
		t.Fatalf("after a switch: %v %+v", got.SwitchedAt, got.SwitchedFrom)
	}
	if got.Via == nil || got.Via.Hops == nil || len(got.Via.Hops) != 0 {
		t.Fatalf("the route now: %+v", got.Via)
	}
	// A hidden M keeps its prefix alone there too.
	e.srv.cfg.SetNodeBlacklist([]string{m})
	_, got = e.get("/api/gateway/telemetry/" + e.target)
	if got.SwitchedFrom == nil || !sameHops(got.SwitchedFrom.Hops, GatewayTelemetryHop{Prefix: "3333"}) {
		t.Fatalf("hidden M: %+v", got.SwitchedFrom)
	}
	e.srv.cfg.SetNodeBlacklist(nil)
	// From direct: no hop.
	e.exec(`UPDATE gateway_telemetry_nodes SET switched_from_hop = NULL WHERE pubkey = ?`, e.target)
	if _, got = e.get("/api/gateway/telemetry/" + e.target); got.SwitchedFrom == nil || got.SwitchedFrom.Hops == nil || len(got.SwitchedFrom.Hops) != 0 {
		t.Fatalf("from direct: %+v", got.SwitchedFrom)
	}
	// The owner picked a route: the time stays, the route switched from goes.
	e.exec(`UPDATE gateway_telemetry_nodes SET switched_from_observer = NULL, auto_switch = 0 WHERE pubkey = ?`, e.target)
	if _, got = e.get("/api/gateway/telemetry/" + e.target); got.AutoSwitch || got.SwitchedFrom != nil || got.SwitchedAt == nil {
		t.Fatalf("picked: %v %+v %v", got.AutoSwitch, got.SwitchedFrom, got.SwitchedAt)
	}
	w := e.req("GET", "/api/gateway/telemetry/"+e.target, "")
	for _, k := range []string{`"autoSwitch"`, `"switchedAt"`, `"switchedFrom"`} {
		if w.Code != http.StatusOK || strings.Contains(w.Body.String(), k) {
			t.Fatalf("public %d has %s: %s", w.Code, k, w.Body)
		}
	}
}

// A switch from the owner's own route says so: own_observer
// and own_hops, which a switch leaves as they were, are the route switched
// from. Only switchedFrom carries it, and only the owner sees it.
func TestTelemetrySwitch_FromTheOwnRouteSaysSo(t *testing.T) {
	e, m := switchEnv(t)
	e.seedKey(gwTelKey)
	e.seedSwitch(gwTestObserver, "")
	// The own route went through Middle and then 4444 (one MeshView does
	// not know); the switch went to the observer directly.
	e.exec(`UPDATE gateway_telemetry_nodes SET hop = NULL, switched_at = 1797000000, switched_from_observer = ?, switched_from_hop = '33334444',
		own_observer = ?, own_hops = '33334444' WHERE pubkey = ?`, gwTestObserver, strings.ToLower(gwTestObserver), e.target)
	_, got := e.get("/api/gateway/telemetry/" + e.target)
	if got.SwitchedFrom == nil || !got.SwitchedFrom.Own || got.SwitchedFrom.Key != gwTestObserver ||
		!sameHops(got.SwitchedFrom.Hops, GatewayTelemetryHop{Prefix: "3333", Pubkey: m, Name: "Middle"}, GatewayTelemetryHop{Prefix: "4444"}) {
		t.Fatalf("from the own route: %+v", got.SwitchedFrom)
	}
	if got.Via == nil || got.Via.Own {
		t.Fatalf("the route now is not marked: %+v", got.Via)
	}
	if w, _ := e.get("/api/gateway/telemetry/" + e.target); strings.Count(w.Body.String(), `"own":true`) != 1 {
		t.Fatalf("own once, on switchedFrom: %s", w.Body)
	}
	for _, c := range []struct {
		name, set string
		own       bool
	}{
		{"another chain is own", `own_hops = '3333'`, false},
		{"the own chain's first hop alone was switched from", `own_hops = '33334444', switched_from_hop = '3333'`, false},
		{"another observer is own", `own_observer = '` + strings.Repeat("AB", 32) + `', own_hops = '3333', switched_from_hop = '3333'`, false},
		{"an offered route was in use", `own_observer = NULL, own_hops = NULL`, false},
		{"the own route was direct", `own_observer = '` + gwTestObserver + `', own_hops = NULL, switched_from_hop = NULL`, true},
		{"own direct, switched from a hop", `own_hops = NULL, switched_from_hop = '3333'`, false},
		{"own via a hop, switched from direct", `own_hops = '3333', switched_from_hop = NULL`, false},
	} {
		e.exec(`UPDATE gateway_telemetry_nodes SET `+c.set+` WHERE pubkey = ?`, e.target)
		if _, got = e.get("/api/gateway/telemetry/" + e.target); got.SwitchedFrom == nil || got.SwitchedFrom.Own != c.own {
			t.Fatalf("%s: %+v", c.name, got.SwitchedFrom)
		}
	}
	// No own route (own_observer NULL) is never the route switched from,
	// though an empty observer and no hops read as "" on both sides.
	e.exec(`UPDATE gateway_telemetry_nodes SET own_observer = NULL, own_hops = NULL, switched_from_observer = '', switched_from_hop = NULL
		WHERE pubkey = ?`, e.target)
	if st, _, err := e.srv.db.GatewayTelemetryNode(context.Background(), e.target); err != nil || st.SwitchedFromOwn {
		t.Fatalf("no own route, an empty observer: own %v, %v", st.SwitchedFromOwn, err)
	}
	// The owner picked a route: nothing switched from, nothing marked.
	e.exec(`UPDATE gateway_telemetry_nodes SET switched_from_observer = NULL WHERE pubkey = ?`, e.target)
	if _, got = e.get("/api/gateway/telemetry/" + e.target); got.SwitchedFrom != nil {
		t.Fatalf("picked: %+v", got.SwitchedFrom)
	}
	if w := e.req("GET", "/api/gateway/telemetry/"+e.target, ""); strings.Contains(w.Body.String(), `"own"`) {
		t.Fatalf("public has own: %s", w.Body)
	}
}

func TestRunEvery_NowThenEachTickAndStopWaits(t *testing.T) {
	var calls atomic.Int32
	started := make(chan struct{}, 1)
	stop := runEvery(time.Hour, func(context.Context) {
		calls.Add(1)
		started <- struct{}{}
	})
	<-started
	stop()
	if n := calls.Load(); n != 1 {
		t.Fatalf("calls %d", n)
	}
}

func TestOpenAPI_TelemetryNamesTheSwitch(t *testing.T) {
	docs := routeDescriptions()
	for route, wants := range map[string][]string{
		"POST /api/gateway/telemetry": {"autoSwitch", "gateway.telemetry.switchHours", "never switches back", "{target, autoSwitch} without on",
			"true, like on, answers 404 to an account gateway.allowCompanions leaves out"},
		"GET /api/gateway/telemetry/{pubkey}": {"autoSwitch", "switchedAt", "switchedFrom"},
	} {
		for _, want := range wants {
			if !strings.Contains(docs[route].Description, want) {
				t.Errorf("%s does not say %q", route, want)
			}
		}
	}
}

// The read itself: only rows with the switch on, enough requests
// unanswered and no switch since switchedBefore, by key, at most max, so
// rows that are not due never fill the pass's limit.
func TestTelemetrySwitchDue_ReadsOnlyDueRows(t *testing.T) {
	e := newRoutesEnv(t)
	row := func(pk string, auto, awaiting, misses int, switchedAt interface{}) {
		e.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, awaiting, misses, auto_switch, switched_at)
			VALUES (?, ?, ?, 1, ?, ?, ?, ?)`, pk, accAID, gwTestObserver, awaiting, misses, auto, switchedAt)
	}
	row(pk789("1"), 1, 0, 3, nil)
	row(pk789("2"), 1, 1, 1, nil) // two unanswered
	row(pk789("3"), 0, 0, 5, nil) // the switch off
	row(pk789("4"), 1, 1, 2, 1_000)
	row(pk789("5"), 1, 0, 9, 1_001) // switched after switchedBefore
	row(pk789("6"), 1, 0, 3, nil)
	e.exec(`UPDATE gateway_telemetry_nodes SET enabled_at = 1_001 WHERE pubkey = ?`, pk789("6")) // picked after it
	got, err := e.srv.db.telemetrySwitchDue(context.Background(), 3, 1_000, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	var keys []string
	for _, r := range got {
		keys = append(keys, r.target)
	}
	if strings.Join(keys, ",") != pk789("1")+","+pk789("4") {
		t.Fatalf("due %v", keys)
	}
	if got, _ := e.srv.db.telemetrySwitchDue(context.Background(), 3, 1_000, "", 1); len(got) != 1 || got[0].target != pk789("1") {
		t.Fatalf("limit 1: %+v", got)
	}
	if got, _ := e.srv.db.telemetrySwitchDue(context.Background(), 3, 1_000, pk789("1"), 10); len(got) != 1 || got[0].target != pk789("4") {
		t.Fatalf("after the first: %+v", got)
	}
}

// A pass reads on after the last key of a full pass before it, and starts
// over after one that was not full: a row that stays due with no other
// route (here one whose owner the account is not) never keeps a later row
// out of the pass.
func TestTelemetrySwitch_ThePassReadsOn(t *testing.T) {
	e, _ := switchEnv(t)
	e.seedSwitch(gwTestObserver, "")
	stuck := pk789("0")
	e.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, awaiting, misses, auto_switch)
		VALUES (?, ?, ?, 1, 0, 5, 1)`, stuck, accAID, gwTestObserver)
	e.tel.switchCursor.max = 1
	pass := func(want int, after string) {
		t.Helper()
		n, err := e.srv.telemetrySwitchPass(context.Background())
		if err != nil || n != want || e.tel.switchCursor.after != after {
			t.Fatalf("pass: %d %v, after %q; want %d after %q", n, err, e.tel.switchCursor.after, want, after)
		}
	}
	pass(0, stuck)
	pass(1, e.target)
	pass(0, "")
	pass(0, stuck)
}

// The job takes no pass before the data a switch is chosen from is loaded,
// and loadSettled says when it is: the start-up load ended and the
// background init is done. A load marked failed has ended too: the
// coverage gate marks a store capped below its database, and the job must
// not stand still for good there.
func TestTelemetrySwitch_WaitsForTheLoad(t *testing.T) {
	e, _ := switchEnv(t)
	e.seedSwitch(gwTestObserver, "")
	e.srv.telemetrySwitchTick(context.Background(), func() bool { return false })
	if q := e.telQueued(); len(q) != 0 {
		t.Fatalf("not ready: %d queued", len(q))
	}
	e.srv.telemetrySwitchTick(context.Background(), func() bool { return true })
	if q := e.telQueued(); len(q) != 1 {
		t.Fatalf("ready: %d queued", len(q))
	}

	prev := readiness.Load()
	t.Cleanup(func() { readiness.Store(prev) })
	st := e.srv.store
	check := func(label string, want bool) {
		t.Helper()
		if got := e.srv.loadSettled(); got != want {
			t.Fatalf("%s: %v", label, got)
		}
	}
	readiness.Store(1)
	check("the store still loading", false)
	st.signalStartupLoadDone()
	check("loaded", true)
	readiness.Store(0)
	check("the background init running", false)
	readiness.Store(1)
	st.backgroundLoadFailed.Store(true)
	check("the load marked failed", true)
	st.backgroundLoadFailed.Store(false)
	e.srv.store = nil
	check("no store", false)
	e.srv.store = st
	check("loaded again", true)
}
