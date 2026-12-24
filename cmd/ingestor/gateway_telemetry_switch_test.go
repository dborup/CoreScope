package main

import (
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The automatic switch of route: the owner turns it on with
// an opt-in; the server's job queues a switch once the route stops
// answering, and the ingestor takes it only while the row still fits.

func switchAutoOn(on bool) func(*gateway.TelemetryRequest) {
	return func(q *gateway.TelemetryRequest) { q.AutoSwitch = &on }
}

// switchTo is the server job's switch to observer through hop, from the
// route fromObserver through fromHop.
func switchTo(hop, fromObserver, fromHop string) func(*gateway.TelemetryRequest) {
	return func(q *gateway.TelemetryRequest) {
		q.Hop = hop
		q.Auto = &gateway.TelemetrySwitch{FromObserver: fromObserver, FromHop: fromHop}
	}
}

type switchState struct {
	observer, hop         string
	auto                  int
	unanswered, pathDue   int
	switchedAt            sql.NullInt64
	fromObserver, fromHop sql.NullString
}

func (r *telRig) switchState() switchState {
	r.t.Helper()
	var s switchState
	if err := r.store.db.QueryRow(`SELECT observer, COALESCE(hop, ''), auto_switch, awaiting + misses, path_due, switched_at,
		switched_from_observer, switched_from_hop FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(
		&s.observer, &s.hop, &s.auto, &s.unanswered, &s.pathDue, &s.switchedAt, &s.fromObserver, &s.fromHop); err != nil {
		r.t.Fatal(err)
	}
	return s
}

// pickedADayAgo moves the owner's last pick of the route (enabled_at) a day
// back, so a switch is no longer held by it (switchHours is 24 by default).
func (r *telRig) pickedADayAgo() {
	r.t.Helper()
	r.exec(`UPDATE gateway_telemetry_nodes SET enabled_at = ? WHERE pubkey = ?`, r.clock.Add(-24*time.Hour).Unix(), r.repHex)
}

// unanswered marks n requests in a row unanswered, as the back-off counts
// them.
func (r *telRig) unanswered(n int) {
	r.t.Helper()
	r.exec(`UPDATE gateway_telemetry_nodes SET awaiting = 1, misses = ? WHERE pubkey = ?`, n-1, r.repHex)
}

func TestTelemetryAutoSwitch_TheOwnersChoice(t *testing.T) {
	r := newTelRig(t)
	m1 := r.hopNode(0x33)
	if res := r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true)); res.Status != telemetryStatusOK {
		t.Fatalf("on with the switch: %+v", res)
	}
	if s := r.switchState(); s.auto != 1 {
		t.Fatalf("auto_switch %d", s.auto)
	}
	if res := r.optIn(true, gwObserver, withHop(m1)); res.Status != telemetryStatusOK {
		t.Fatalf("on without it: %+v", res)
	}
	if s := r.switchState(); s.auto != 0 {
		t.Fatalf("no choice reads as off: auto_switch %d", s.auto)
	}
}

func TestTelemetryAutoSwitch_Applied(t *testing.T) {
	r := newTelRig(t)
	m1 := r.hopNode(0x33)
	r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true))
	r.pickedADayAgo()
	r.unanswered(3)
	if res := r.optIn(true, gwObserver, switchTo("", gwObserver, m1)); res.Status != telemetryStatusOK {
		t.Fatalf("the switch to direct: %+v", res)
	}
	s := r.switchState()
	if s.observer != gwObserver || s.hop != "" || s.auto != 1 || s.unanswered != 0 || s.pathDue != 1 {
		t.Fatalf("after the switch: %+v", s)
	}
	if !s.switchedAt.Valid || s.switchedAt.Int64 != r.clock.Unix() || s.fromObserver.String != gwObserver || s.fromHop.String != m1 {
		t.Fatalf("the route switched from: %+v", s)
	}
	// The owner picks the old route back: the note goes, the time stays.
	if res := r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true)); res.Status != telemetryStatusOK {
		t.Fatalf("back: %+v", res)
	}
	b := r.switchState()
	if b.hop != m1 || b.fromObserver.Valid || b.fromHop.Valid || !b.switchedAt.Valid || b.switchedAt.Int64 != s.switchedAt.Int64 {
		t.Fatalf("picked back: %+v", b)
	}
}

// From direct to a hop, and from one hop to another: the PATH is due when
// the hop changes, as on the owner's change.
func TestTelemetryAutoSwitch_ToAHop(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	r.optIn(true, gwObserver, switchAutoOn(true))
	r.pickedADayAgo()
	r.exec(`UPDATE gateway_telemetry_nodes SET path_due = 0 WHERE pubkey = ?`, r.repHex)
	r.unanswered(3)
	if res := r.optIn(true, gwObserver, switchTo(m1, gwObserver, "")); res.Status != telemetryStatusOK {
		t.Fatalf("direct to m1: %+v", res)
	}
	if s := r.switchState(); s.hop != m1 || s.pathDue != 1 || s.fromHop.Valid {
		t.Fatalf("to m1: %+v (from no hop is NULL)", s)
	}
	r.clock = r.clock.Add(25 * time.Hour)
	r.observerOn(r.clock)
	r.exec(`UPDATE gateway_telemetry_nodes SET path_due = 0 WHERE pubkey = ?`, r.repHex)
	r.unanswered(3)
	if res := r.optIn(true, gwObserver, switchTo(m2, gwObserver, m1)); res.Status != telemetryStatusOK {
		t.Fatalf("m1 to m2 a day later: %+v", res)
	}
	if s := r.switchState(); s.hop != m2 || s.pathDue != 1 || s.fromHop.String != m1 || s.switchedAt.Int64 != r.clock.Unix() {
		t.Fatalf("to m2: %+v", s)
	}
}

func TestTelemetryAutoSwitch_Refused(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	refused := func(name, reason string, mod ...func(*gateway.TelemetryRequest)) {
		t.Helper()
		before := r.switchState()
		if res := r.optIn(true, gwObserver, mod...); res.Status != gateway.StatusRefused || res.Reason != reason {
			t.Errorf("%s: %+v, want refused %s", name, res, reason)
		}
		if after := r.switchState(); after != before {
			t.Errorf("%s: the row changed: %+v -> %+v", name, before, after)
		}
	}
	// No row yet.
	if res := r.optIn(true, gwObserver, switchTo("", gwObserver, m1)); res.Status != gateway.StatusRefused || res.Reason != reasonTelemetryNoNode {
		t.Fatalf("no row: %+v", res)
	}
	r.optIn(true, gwObserver, withHop(m1))
	r.unanswered(3)
	refused("the switch off", reasonSwitchNotDue, switchTo("", gwObserver, m1))
	r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true))
	r.pickedADayAgo()
	r.unanswered(2)
	refused("two unanswered", reasonSwitchNotDue, switchTo("", gwObserver, m1))
	r.unanswered(3)
	refused("from another hop", reasonRouteChanged, switchTo("", gwObserver, m2))
	refused("from direct", reasonRouteChanged, switchTo(m2, gwObserver, ""))
	refused("from another observer", reasonRouteChanged, switchTo("", "C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1C1", m1))
	// Another account: not the owner, so refused before the switch's rules;
	// a co-owner is refused by them, since the row is the first owner's.
	other := "b2" + gwAccount[2:]
	refused("for another account", reasonNotOwner, switchTo("", gwObserver, m1), func(q *gateway.TelemetryRequest) { q.AccountID = other })
	r.exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, other)
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES ('link2', ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, other, r.repHex)
	refused("for a co-owner who does not own the observer", gateway.ReasonObserverNotOwned, switchTo("", gwObserver, m1), func(q *gateway.TelemetryRequest) { q.AccountID = other })
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES ('link3', ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, other, strings.ToLower(gwObserver))
	refused("for a co-owner", reasonRouteChanged, switchTo("", gwObserver, m1), func(q *gateway.TelemetryRequest) { q.AccountID = other })
	// A switch goes only through an observer whose node the account owns
	// (§9), its link checked again as the switch is applied.
	r.exec(`UPDATE account_node_links SET status = 'removed', ended_at = 2, ended_by = 'owner' WHERE link_id = 'link-obs'`)
	refused("to an observer no longer owned", gateway.ReasonObserverNotOwned, switchTo("", gwObserver, m1))
	r.linkObserver(gwObserver)
	refused("to a hop that does not pass", reasonHopInvalid, switchTo("abcd", gwObserver, m1))
	// One switch, then none within switchHours (24 by default).
	if res := r.optIn(true, gwObserver, switchTo(m2, gwObserver, m1)); res.Status != telemetryStatusOK {
		t.Fatalf("the first switch: %+v", res)
	}
	r.clock = r.clock.Add(24*time.Hour - time.Second)
	r.observerOn(r.clock)
	r.unanswered(3)
	refused("a second switch within the day", reasonSwitchNotDue, switchTo("", gwObserver, m2))
	r.clock = r.clock.Add(time.Second)
	r.observerOn(r.clock)
	if res := r.optIn(true, gwObserver, switchTo("", gwObserver, m2)); res.Status != telemetryStatusOK {
		t.Fatalf("a day after: %+v", res)
	}
}

// switchHours comes from the config.
func TestTelemetryAutoSwitch_SwitchHours(t *testing.T) {
	r := newTelRig(t)
	if r.tr.gw.cfg.Telemetry == nil {
		r.tr.gw.cfg.Telemetry = &gateway.TelemetryConfig{}
	}
	r.tr.gw.cfg.Telemetry.SwitchHours = 2
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true))
	r.pickedADayAgo()
	r.unanswered(3)
	if res := r.optIn(true, gwObserver, switchTo(m2, gwObserver, m1)); res.Status != telemetryStatusOK {
		t.Fatalf("first: %+v", res)
	}
	r.clock = r.clock.Add(2 * time.Hour)
	r.observerOn(r.clock)
	r.unanswered(3)
	if res := r.optIn(true, gwObserver, switchTo("", gwObserver, m2)); res.Status != telemetryStatusOK {
		t.Fatalf("two hours later, with switchHours 2: %+v", res)
	}
}

// The owner's choice alone keeps the row's route and counts, also while
// its observer is away; it needs a row and a verified owner.
func TestTelemetryAutoSwitch_TheChoiceAlone(t *testing.T) {
	r := newTelRig(t)
	m1 := r.hopNode(0x33)
	choice := func(on bool) func(*gateway.TelemetryRequest) {
		return func(q *gateway.TelemetryRequest) { q.On, q.Observer, q.AutoSwitch = false, "", &on }
	}
	if res := r.optIn(false, "", choice(true)); res.Status != gateway.StatusRefused || res.Reason != reasonTelemetryNoNode {
		t.Fatalf("no row: %+v", res)
	}
	r.optIn(true, gwObserver, withHop(m1))
	r.unanswered(3)
	r.exec(`UPDATE gateway_telemetry_nodes SET path_due = 0 WHERE pubkey = ?`, r.repHex)
	// The observer has been away for a day.
	r.clock = r.clock.Add(24 * time.Hour)
	before := r.switchState()
	if res := r.optIn(false, "", choice(true)); res.Status != telemetryStatusOK {
		t.Fatalf("on: %+v", res)
	}
	after := r.switchState()
	if after.auto != 1 {
		t.Fatalf("auto_switch %d", after.auto)
	}
	after.auto = before.auto
	if after != before {
		t.Fatalf("the row changed beyond the choice: %+v -> %+v", before, after)
	}
	if res := r.optIn(false, "", choice(false)); res.Status != telemetryStatusOK || r.switchState().auto != 0 {
		t.Fatalf("off: %+v %+v", res, r.switchState())
	}
	if res := r.optIn(false, "", choice(true), func(q *gateway.TelemetryRequest) { q.AccountID = "b2" + gwAccount[2:] }); res.Status != gateway.StatusRefused || res.Reason != reasonNotOwner {
		t.Fatalf("not an owner: %+v", res)
	}
}

// A route the owner picks, Go back included, is not switched away again
// within switchHours of the pick, also when the last switch came longer
// ago than that: the pick 20 hours after a switch holds for 24 hours, not
// 4. Turning on is a pick too.
func TestTelemetryAutoSwitch_TheOwnersPickHoldsSwitchHours(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	at := func(d time.Duration) {
		r.clock = r.clock.Add(d)
		r.observerOn(r.clock)
	}
	switchFrom := func(name, from, to, want string) {
		t.Helper()
		r.unanswered(3)
		read := false
		r.tr.afterSwitchRead = func() { read = true }
		res := r.optIn(true, gwObserver, switchTo(to, gwObserver, from))
		r.tr.afterSwitchRead = nil
		if want == "" && res.Status != telemetryStatusOK || want != "" && (res.Status != gateway.StatusRefused || res.Reason != want) {
			t.Fatalf("%s: %+v, want %q", name, res, want)
		}
		if want != "" && read {
			t.Fatalf("%s: refused only by the update, not by the read", name)
		}
	}
	switchAway := func(name, want string) { t.Helper(); switchFrom(name, m1, m2, want) }
	r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true))
	at(3 * time.Hour)
	switchAway("3 hours after turning on", reasonSwitchNotDue)
	at(21*time.Hour - time.Second)
	switchAway("a second short of a day after turning on", reasonSwitchNotDue)
	at(time.Second)
	switchAway("a day after turning on", "")
	// Go back 20 hours after the switch.
	at(20 * time.Hour)
	if res := r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true)); res.Status != telemetryStatusOK {
		t.Fatalf("Go back: %+v", res)
	}
	at(4 * time.Hour)
	switchAway("a day after the switch, 4 hours after the pick", reasonSwitchNotDue)
	at(20*time.Hour - time.Second)
	switchAway("a second short of a day after the pick", reasonSwitchNotDue)
	at(time.Second)
	switchAway("a day after the pick", "")
	// The switch an hour ago holds the next, though the pick is older.
	at(time.Hour)
	switchFrom("an hour after a switch, a day after the pick", m2, m1, reasonSwitchNotDue)
	// The owner's choice of the switch alone is no pick.
	at(24 * time.Hour)
	if res := r.optIn(true, "", func(q *gateway.TelemetryRequest) { on := true; q.On, q.AutoSwitch = false, &on }); res.Status != telemetryStatusOK {
		t.Fatalf("the choice alone: %+v", res)
	}
	r.exec(`UPDATE gateway_telemetry_nodes SET hop = ?, switched_from_observer = NULL, switched_from_hop = NULL WHERE pubkey = ?`, m1, r.repHex)
	switchAway("a day after the last switch, the choice alone just now", "")
}
