package main

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/gateway"
)

// How often a repeater is asked: the instance's settings on every answer
// (node page and the Scout's list), when the next turn is due to everyone,
// the last and the next turn and the observer's last hour on the Scout's
// list, and to the owner only, the follow-ups and the unanswered count.

// defaultSchedule is the schedule with no telemetry settings: a turn an
// hour, sensors every 3 h, the daily ones every 24 h, the back-off after 3
// unanswered requests to every 6 h, 20 commands an hour through one
// observer, 3 s apart, the runner every 30 s.
var defaultSchedule = GatewayTelemetrySchedule{TurnMinutes: 60, SensorsHours: 3, DailyHours: 24,
	BackoffAfter: 3, BackoffHours: 6, ObserverPerHour: 20, SpacingSeconds: 3, TickSeconds: 30}

// defaultScheduleJSON is defaultSchedule as the answers spell it.
const defaultScheduleJSON = `{"turnMinutes":60,"sensorsHours":3,"dailyHours":24,"backoffAfter":3,"backoffHours":6,"observerPerHour":20,"spacingSeconds":3,"tickSeconds":30}`

// atDefaults is a Scout list as the default settings answer it for
// repeaters opted in by scoutOptIn (last asked a minute before now): the
// settings, and each repeater asked every hour, not backed off, its next
// turn an hour after the last.
func atDefaults(now int64, l GatewayTelemetryObserverRepeaters) GatewayTelemetryObserverRepeaters {
	for i := range l.Repeaters {
		l.Repeaters[i].IntervalMinutes = 60
		l.Repeaters[i].LastTryAt, l.Repeaters[i].NextAt = i64(now-60), i64(now-60+3600)
	}
	l.Schedule = defaultSchedule
	if l.Airtime == nil {
		l.Airtime = &GatewayScoutAirtime{} // none sent through it, no share
	}
	return l
}

// defaultOwnerSchedule is the owner's schedule with the default settings
// for a repeater not opted in: no next turn, no follow-ups.
func defaultOwnerSchedule() GatewayTelemetryOwnerSchedule {
	return GatewayTelemetryOwnerSchedule{GatewayTelemetrySchedule: defaultSchedule, FollowUps: []GatewayTelemetryFollowUp{}}
}

// setAsked writes the opt-in row's follow-up and status times as the
// ingestor does (nil leaves a column NULL).
func (e *gwTelEnv) setAsked(pk string, statusAt, sensorsAt, ownerAt, neighboursAt, clockAt interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`UPDATE gateway_telemetry_nodes SET last_status_at = ?, sensors_at = ?, owner_at = ?,
		neighbours_at = ?, clock_at = ? WHERE pubkey = ?`, statusAt, sensorsAt, ownerAt, neighboursAt, clockAt, pk); err != nil {
		e.t.Fatal(err)
	}
}

func (e *gwTelEnv) setMisses(pk string, awaiting, misses int) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`UPDATE gateway_telemetry_nodes SET awaiting = ?, misses = ? WHERE pubkey = ?`, awaiting, misses, pk); err != nil {
		e.t.Fatal(err)
	}
}

// Everyone sees the settings and when the next turn is due, and nothing
// else of the opt-in's times: no last try, no follow-ups, no count of
// unanswered requests.
func TestGatewayTelemetrySchedule_PublicShowsTheNextTurn(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedNode(e.target, accAID, gwTestObserver, now-7200, now-600, now-598, nil, nil, nil)
	e.setAsked(e.target, now-598, now-4000, now-20000, nil, nil)
	w, got := e.gwPublic(e.target)
	want := GatewayTelemetryPublicSchedule{GatewayTelemetrySchedule: defaultSchedule, NextAt: i64(now - 600 + 3600)}
	if w.Code != http.StatusOK || !reflect.DeepEqual(got.Schedule, want) {
		t.Fatalf("%d schedule %+v: %s", w.Code, got.Schedule, w.Body)
	}
	if !strings.Contains(w.Body.String(), `"schedule":{"turnMinutes":60,`) || !strings.Contains(w.Body.String(), `"tickSeconds":30,"nextAt":`+jsonInt(now+3000)+`}`) {
		t.Fatalf("the schedule as spelt: %s", w.Body)
	}
	for _, secret := range []string{`"followUps"`, `"unanswered"`, `"lastAt"`, `"lastTryAt"`} {
		if strings.Contains(w.Body.String(), secret) {
			t.Fatalf("the public view shows %s: %s", secret, w.Body)
		}
	}
	// Backed off: an hour later than the hour, at the back-off.
	e.setMisses(e.target, 0, 3)
	if _, got := e.gwPublic(e.target); !reflect.DeepEqual(got.Schedule.NextAt, i64(now-600+6*3600)) {
		t.Fatalf("backed off: next %v", got.Schedule.NextAt)
	}
	// A repeater never collected has the same settings, and no next turn:
	// they are the instance's, not the repeater's.
	never := GatewayTelemetryPublicSchedule{GatewayTelemetrySchedule: defaultSchedule}
	if w, got := e.gwPublic(pk789("9")); w.Code != http.StatusOK || !reflect.DeepEqual(got.Schedule, never) || !strings.Contains(w.Body.String(), `"nextAt":null`) {
		t.Fatalf("never collected: %d %s", w.Code, w.Body)
	}
	// Readings hidden from the public read as never collected: no next
	// turn either.
	e.seedHidden(e.target)
	if w, got := e.gwPublic(e.target); w.Code != http.StatusOK || !reflect.DeepEqual(got.Schedule, never) {
		t.Fatalf("not public: %d %s", w.Code, w.Body)
	}
}

// A repeater the runner does not ask, its account left out by
// gateway.allowCompanions, has no next times anywhere: not on its node
// page, not on the owner's, not on the Scout's list. Its settings, its last
// turn and how often it would be asked stay. Once the list allows the
// account again the times come back.
func TestGatewayTelemetrySchedule_NotAskedHasNoNext(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.scoutOptIn(e.target, gwTestObserver, now-55)
	e.setAsked(e.target, now-58, now-4000, now-20000, nil, nil)
	e.allowOnly(pk789("b")) // not the account's companion
	if w, got := e.gwPublic(e.target); w.Code != http.StatusOK || !got.Enabled || got.Schedule.NextAt != nil ||
		!strings.Contains(w.Body.String(), `"tickSeconds":30,"nextAt":null}`) {
		t.Fatalf("public: %d %s", w.Code, w.Body)
	}
	w, got := e.get("/api/gateway/telemetry/" + e.target)
	if w.Code != http.StatusOK || got.Schedule.NextAt != nil || len(got.Schedule.FollowUps) != 4 || got.LastTryAt == nil {
		t.Fatalf("owner: %d %s", w.Code, w.Body)
	}
	for _, f := range got.Schedule.FollowUps {
		if f.NextAt != nil || f.EveryHours == 0 {
			t.Fatalf("owner follow-up %+v: %s", f, w.Body)
		}
	}
	w2, list := e.scoutList(gwTestObserver)
	if w2.Code != http.StatusOK || len(list.Repeaters) != 1 || list.Repeaters[0].NextAt != nil ||
		!reflect.DeepEqual(list.Repeaters[0].LastTryAt, i64(now-60)) || list.Repeaters[0].IntervalMinutes != 60 {
		t.Fatalf("scout list: %d %s", w2.Code, w2.Body)
	}
	// On the list again: asked again, the times are back.
	e.allowOnly(pk789("a"))
	if _, got := e.gwPublic(e.target); !reflect.DeepEqual(got.Schedule.NextAt, i64(now-60+3600)) {
		t.Fatalf("public on the list: next %v", got.Schedule.NextAt)
	}
	if _, got := e.get("/api/gateway/telemetry/" + e.target); !reflect.DeepEqual(got.Schedule.NextAt, i64(now-60+3600)) {
		t.Fatalf("owner on the list: next %v", got.Schedule.NextAt)
	}
	if _, list := e.scoutList(gwTestObserver); len(list.Repeaters) != 1 || !reflect.DeepEqual(list.Repeaters[0].NextAt, i64(now-60+3600)) {
		t.Fatalf("scout list on the list: %+v", list.Repeaters)
	}
}

// The settings follow the configuration, and with the status off each turn
// asks the sensors, so there is no sensors follow-up (sensorsHours 0).
func TestGatewayTelemetrySchedule_FollowsTheSettings(t *testing.T) {
	off := false
	e := newGwTelEnv(t, func(c *gateway.Config) {
		c.Telemetry.IntervalMinutes = 30
		c.Telemetry.SensorsHours = 6
		c.Telemetry.DailyHours = 12
		c.Telemetry.BackoffAfter = 2
		c.Telemetry.BackoffHours = 4
		c.Telemetry.ObserverPerHour = 10
		c.ObserverSpacingSecs = 5
		c.Telemetry.Status = &off
	})
	want := GatewayTelemetrySchedule{TurnMinutes: 30, SensorsHours: 0, DailyHours: 12,
		BackoffAfter: 2, BackoffHours: 4, ObserverPerHour: 10, SpacingSeconds: 5, TickSeconds: 30}
	if w, got := e.gwPublic(e.target); w.Code != http.StatusOK || got.Schedule.GatewayTelemetrySchedule != want || got.Schedule.NextAt != nil {
		t.Fatalf("%d %+v", w.Code, got.Schedule)
	}
}

// The owner sees when the next turn is due (the last one plus the interval
// in force) and, for each follow-up in the order the runner asks them, how
// often, when it was last asked and when it goes next.
func TestGatewayTelemetrySchedule_OwnerSeesTheNextAsks(t *testing.T) {
	const h = int64(3600)
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	last := now - 600
	e.seedNode(e.target, accAID, gwTestObserver, now-30*h, last, last+2, nil, nil, nil)
	// The sensors were asked after the turn 2 h ago, the firmware after the
	// one 20 h ago, the neighbours never, the clock after the one 24 h ago.
	sensors, owner, clock := last-2*h+30, last-20*h+30, last-24*h+30
	e.setAsked(e.target, last+2, sensors, owner, nil, clock)
	w, got := e.get("/api/gateway/telemetry/" + e.target)
	want := GatewayTelemetryOwnerSchedule{GatewayTelemetrySchedule: defaultSchedule, NextAt: i64(last + h), FollowUps: []GatewayTelemetryFollowUp{
		// May follow a turn from 2.5 h after its ask: the next one.
		{Kind: "sensors", EveryHours: 3, LastAt: &sensors, NextAt: i64(last + h)},
		// From 23.5 h after: the fourth turn from now.
		{Kind: "firmware", EveryHours: 24, LastAt: &owner, NextAt: i64(last + 4*h)},
		// Never asked, the last turn answered: the next tick.
		{Kind: "neighbours", EveryHours: 24, NextAt: i64(last)},
		// Due since the last turn, which was answered: the next tick.
		{Kind: "clock", EveryHours: 24, LastAt: &clock, NextAt: i64(last)},
	}}
	if w.Code != http.StatusOK || !reflect.DeepEqual(got.Schedule, want) {
		gotJSON, _ := json.Marshal(got.Schedule)
		t.Fatalf("%d\n got %s\nwant %+v", w.Code, gotJSON, want)
	}
	if !strings.Contains(w.Body.String(), `"schedule":{"turnMinutes":60,`) {
		t.Fatalf("the settings are not flat in schedule: %s", w.Body)
	}
}

// With the last turn unanswered, what was due waits for the next turn.
func TestGatewayTelemetrySchedule_UnansweredTurnWaits(t *testing.T) {
	const h = int64(3600)
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	last := now - 600
	// The last answer came before the last turn.
	e.seedNode(e.target, accAID, gwTestObserver, now-30*h, last, last-h+2, nil, nil, nil)
	e.setAsked(e.target, last-h+2, last-h+30, last-h+30, nil, last-h+30)
	e.setMisses(e.target, 1, 0)
	_, got := e.get("/api/gateway/telemetry/" + e.target)
	if got.Schedule.Unanswered != 1 {
		t.Fatalf("unanswered %d, want 1 (the answer window is over)", got.Schedule.Unanswered)
	}
	for _, f := range got.Schedule.FollowUps {
		if f.Kind == "neighbours" && (f.NextAt == nil || *f.NextAt != last+h) {
			t.Fatalf("neighbours never asked, last turn unanswered: next %v, want the next turn %d", f.NextAt, last+h)
		}
	}
}

// Backed off, the next turn is the back-off interval after the last one.
func TestGatewayTelemetrySchedule_BackedOff(t *testing.T) {
	const h = int64(3600)
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	last := now - 600
	e.seedNode(e.target, accAID, gwTestObserver, now-30*h, last, nil, nil, nil, nil)
	e.setMisses(e.target, 1, 2)
	_, got := e.get("/api/gateway/telemetry/" + e.target)
	if !got.BackedOff || got.Schedule.Unanswered != 3 || got.Schedule.NextAt == nil || *got.Schedule.NextAt != last+6*h {
		t.Fatalf("backed off: %+v backedOff %v", got.Schedule, got.BackedOff)
	}
}

// Not opted in, or opted in and never asked: the settings, no next turn
// yet, and follow-ups as an empty list (never null) or with no times.
func TestGatewayTelemetrySchedule_NotYetAsked(t *testing.T) {
	e := newGwTelEnv(t, nil)
	w, got := e.get("/api/gateway/telemetry/" + e.target)
	want := GatewayTelemetryOwnerSchedule{GatewayTelemetrySchedule: defaultSchedule, FollowUps: []GatewayTelemetryFollowUp{}}
	if w.Code != http.StatusOK || !reflect.DeepEqual(got.Schedule, want) || !strings.Contains(w.Body.String(), `"nextAt":null,"unanswered":0,"followUps":[]`) {
		t.Fatalf("not opted in: %d %s", w.Code, w.Body)
	}
	now := e.clock.Unix()
	e.seedNode(e.target, accAID, gwTestObserver, now-10, nil, nil, nil, nil, nil)
	_, got = e.get("/api/gateway/telemetry/" + e.target)
	if got.Schedule.NextAt != nil || len(got.Schedule.FollowUps) != 4 {
		t.Fatalf("never asked: %+v", got.Schedule)
	}
	for _, f := range got.Schedule.FollowUps {
		if f.LastAt != nil || f.NextAt != nil {
			t.Fatalf("never asked: %+v", f)
		}
	}
}

// With the status off the turn asks the sensors: no sensors follow-up, and
// any answer counts for the turn.
func TestGatewayTelemetrySchedule_StatusOff(t *testing.T) {
	off := false
	e := newGwTelEnv(t, func(c *gateway.Config) { c.Telemetry.Status = &off })
	now := e.clock.Unix()
	last := now - 600
	e.seedNode(e.target, accAID, gwTestObserver, now-7200, last, last+2, nil, nil, nil)
	_, got := e.get("/api/gateway/telemetry/" + e.target)
	kinds := []string{}
	for _, f := range got.Schedule.FollowUps {
		kinds = append(kinds, f.Kind)
		if f.NextAt == nil || *f.NextAt != last {
			t.Fatalf("%s: answered by any answer, never asked: next %v, want %d", f.Kind, f.NextAt, last)
		}
	}
	if !reflect.DeepEqual(kinds, []string{"firmware", "neighbours", "clock"}) {
		t.Fatalf("follow-ups %v", kinds)
	}
}

// The Scout's list carries the settings once and, for each repeater, how
// often it is asked now, when it was last asked and when next: the
// back-off shows; the owner's follow-ups and counts do not.
func TestGatewayTelemetryObserver_HowOften(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	quiet := pk789("2")
	e.addNode(quiet, "Quiet", "repeater", false)
	e.scoutOptIn(e.target, gwTestObserver, now-55)
	e.scoutOptIn(quiet, gwTestObserver, nil)
	e.setMisses(quiet, 0, 3) // three misses; nothing in flight
	w, got := e.scoutList(gwTestObserver)
	if w.Code != http.StatusOK || got.Schedule != defaultSchedule || len(got.Repeaters) != 2 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	for _, r := range got.Repeaters {
		wantMin, wantOff := 60, false
		if r.Pubkey == quiet {
			wantMin, wantOff = 360, true
		}
		if r.IntervalMinutes != wantMin || r.BackedOff != wantOff {
			t.Fatalf("%s: every %d backedOff %v", r.Name, r.IntervalMinutes, r.BackedOff)
		}
		if !reflect.DeepEqual(r.LastTryAt, i64(now-60)) || !reflect.DeepEqual(r.NextAt, i64(now-60+int64(wantMin)*60)) {
			t.Fatalf("%s: last %v next %v", r.Name, r.LastTryAt, r.NextAt)
		}
	}
	for _, secret := range []string{`"unanswered"`, `"followUps"`, `"lastAt"`} {
		if strings.Contains(w.Body.String(), secret) {
			t.Fatalf("the list shows %s: %s", secret, w.Body)
		}
	}
}

// The observer's last hour: the telemetry requests published through it
// in the hour, as the runner's budget counts them (its commands and its
// flooded requests), the repeaters the list leaves out included; not a
// browser's command, not another observer's, not one older or never
// published.
func TestGatewayTelemetryObserver_LastHour(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.scoutOptIn(e.target, gwTestObserver, now-55)
	other := strings.Repeat("C1", 32)
	seq := 0
	logRow := func(observer string, published interface{}, kind interface{}) {
		t.Helper()
		seq++
		if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route, payload_type, len, packet_hash, status, published_at, kind)
			VALUES (?, ?, ?, ?, ?, ?, 'src', 'direct', 0, 10, ?, 'published', ?, ?)`,
			strings.Repeat("ab", 15)+string(rune('a'+seq%26))+string(rune('a'+seq/26)), seq, now-30, accAID, observer, e.target, strings.Repeat("cd", 8), published, kind); err != nil {
			t.Fatal(err)
		}
	}
	logRow(gwTestObserver, now-10, gateway.LogKindTelemetry)   // in
	logRow(gwTestObserver, now-3600, gateway.LogKindTelemetry) // at the hour's edge: in
	logRow(gwTestObserver, now-3601, gateway.LogKindTelemetry) // a second older: out
	logRow(gwTestObserver, nil, gateway.LogKindTelemetry)      // never published: out
	logRow(gwTestObserver, now-20, nil)                        // a browser's command: out
	logRow(other, now-20, gateway.LogKindTelemetry)            // another observer's: out
	for _, f := range []struct {
		at       int64
		observer string
	}{{now - 5, gwTestObserver}, {now - 4000, gwTestObserver}, {now - 5, other}} {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_telemetry_floods (at, pubkey, observer) VALUES (?, ?, ?)`, f.at, e.target, f.observer); err != nil {
			t.Fatal(err)
		}
	}
	w, got := e.scoutList(gwTestObserver)
	if w.Code != http.StatusOK || got.LastHour != 3 || !strings.HasSuffix(w.Body.String(), `,"lastHour":3,`+noAirtimeJSON+`}`+"\n") { // rows with no airtime: 0
		t.Fatalf("%d lastHour %d: %s", w.Code, got.LastHour, w.Body)
	}
	// With nothing to show, the load still shows: it is the observer's.
	e.seedHidden(e.target)
	if w, got := e.scoutList(gwTestObserver); w.Code != http.StatusOK || len(got.Repeaters) != 0 || got.LastHour != 3 {
		t.Fatalf("nothing to show: %d %s", w.Code, w.Body)
	}
	if w, got := e.scoutList(other); w.Code != http.StatusOK || got.LastHour != 2 {
		t.Fatalf("the other observer: %d %s", w.Code, w.Body)
	}
}

// A repeater the identity rule hides (the node blacklist, a hidden name) is
// not asked: the runner skips it and keeps its row. So its owner's answer
// gives no next time either, the follow-ups' included, while the last
// times stay; shown again, the times are back.
func TestGatewayTelemetrySchedule_HiddenHasNoNext(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.scoutOptIn(e.target, gwTestObserver, now-55)
	e.setAsked(e.target, now-58, now-4000, now-20000, nil, nil)
	for name, hide := range map[string]func(){
		"blacklisted":   func() { e.srv.cfg.SetNodeBlacklist([]string{strings.ToUpper(e.target)}) },
		"a hidden name": func() { e.srv.cfg.SetHiddenNamePrefixes([]string{"Hill"}) },
	} {
		hide()
		w, got := e.get("/api/gateway/telemetry/" + e.target)
		if w.Code != http.StatusOK || !got.Enabled || got.Schedule.NextAt != nil || len(got.Schedule.FollowUps) != 4 || got.LastTryAt == nil || got.Paused != nil {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		for _, f := range got.Schedule.FollowUps {
			if f.NextAt != nil {
				t.Fatalf("%s: follow-up %+v", name, f)
			}
		}
		e.srv.cfg.SetNodeBlacklist(nil)
		e.srv.cfg.SetHiddenNamePrefixes(nil)
		if _, got := e.get("/api/gateway/telemetry/" + e.target); !reflect.DeepEqual(got.Schedule.NextAt, i64(now-60+3600)) {
			t.Fatalf("%s, shown again: next %v", name, got.Schedule.NextAt)
		}
	}
}
