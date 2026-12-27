package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// Updates through MeshView (Scout, docs/specs/gateway-downlink.md §9), the
// operator's side: POST /api/admin/gateway/update/{observer} asks one Scout,
// with the instance's API key, and GET /api/admin/gateway/update lists the
// Scouts, the update log and a queued request's result. The server only
// reads; its one output is the update queue's file, which the ingestor
// checks again (cmd/ingestor/gateway_update.go).

type updEnv struct {
	*gwEnv
	u *gatewayUpdateService
}

// newUpdEnv is newGwEnv with gateway.updates on, the update migration in,
// an update queue in a temp dir and gwTestObserver a Scout that offers
// updates, heard 30 s ago.
func newUpdEnv(t *testing.T, mod func(*gateway.Config)) *updEnv {
	t.Helper()
	return updatesOn(t, newGwEnv(t, withUpdatesOn(mod)))
}

// withUpdatesOn is mod with gateway.updates on first.
func withUpdatesOn(mod func(*gateway.Config)) func(*gateway.Config) {
	return func(c *gateway.Config) {
		c.Updates = &gateway.UpdatesConfig{Enabled: gwOn()}
		if mod != nil {
			mod(c)
		}
	}
}

// updatesOn gives e, whose config has gateway.updates on, what newUpdEnv
// adds: the update migration, an update queue in a temp dir and
// gwTestObserver a Scout that offers updates, heard 30 s ago.
func updatesOn(t *testing.T, e *gwEnv) *updEnv {
	t.Helper()
	e.srv.db.hasGatewayUpdateFlag.forceTrue()
	q := channelregistry.NewQueue(gateway.UpdateQueueDir(filepath.Join(t.TempDir(), "meshcore.db")))
	u := &updEnv{gwEnv: e, u: newGatewayUpdateService(e.g, q)}
	e.srv.gatewayUpdate = u.u
	u.scout(gwTestObserver, gateway.StateOn, true, e.clock.Add(-30*time.Second))
	return u
}

// scout reports observer id's downlink state through gwTestSource at at,
// with update, and the model, build and last_seen its row stores.
func (u *updEnv) scout(id, state string, update bool, at time.Time) {
	u.t.Helper()
	u.setObserver(id, state, 1, gwTestSource, at)
	flag := 0
	if update {
		flag = 1
	}
	u.setUpdate(id, flag)
	if _, err := u.srv.db.conn.Exec(`UPDATE observers SET model = 'Heltec V3', firmware = 'scout-1.4.0 (b120)', last_seen = ? WHERE id = ?`,
		at.UTC().Format(time.RFC3339), id); err != nil {
		u.t.Fatal(err)
	}
}

// heard sets observer id's last_seen alone, as a later status or packet does.
func (u *updEnv) heard(id string, at time.Time) {
	u.t.Helper()
	if _, err := u.srv.db.conn.Exec(`UPDATE observers SET last_seen = ? WHERE id = ?`, at.UTC().Format(time.RFC3339), id); err != nil {
		u.t.Fatal(err)
	}
}

func withKey(key string) func(*http.Request) {
	return func(r *http.Request) { r.Header.Set("X-API-Key", key) }
}

// ask posts the operator's request for observer with key ("" for none).
func (u *updEnv) ask(observer, key string) (*httptest.ResponseRecorder, GatewayRefusal, string) {
	u.t.Helper()
	var mod []func(*http.Request)
	if key != "" {
		mod = append(mod, withKey(key))
	}
	w := u.req("POST", "/api/admin/gateway/update/"+observer, "", mod...)
	var ref GatewayRefusal
	var ok GatewayUpdateAccepted
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			u.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		u.t.Fatalf("Cache-Control %q on %d", cc, w.Code)
	}
	return w, ref, ok.ID
}

// list reads the operator's list with the admin key, query "" or "?…".
func (u *updEnv) list(query string) (*httptest.ResponseRecorder, GatewayUpdateAdminResponse) {
	u.t.Helper()
	w := u.req("GET", "/api/admin/gateway/update"+query, "", gwAdminKey)
	var got GatewayUpdateAdminResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			u.t.Fatal(err)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			u.t.Fatalf("Cache-Control %q", cc)
		}
	}
	return w, got
}

func (u *updEnv) queuedUpdates() []gateway.UpdateRequest {
	u.t.Helper()
	raw, err := u.u.queue.PendingValues()
	if err != nil {
		u.t.Fatal(err)
	}
	out := []gateway.UpdateRequest{}
	for _, rc := range raw {
		var r gateway.UpdateRequest
		if err := json.Unmarshal(rc.Data, &r); err != nil {
			u.t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

// updRow is one update row of gateway_log; a time of 0 and an empty string
// are NULL (created is required).
type updRow struct {
	id, account, observer, status, reason, outcome, before, after string
	siteAdmin                                                     bool
	created, exp, published, result, started, outcomeAt           int64
}

func (u *updEnv) addRow(r updRow) {
	u.t.Helper()
	ni := func(v int64) interface{} {
		if v == 0 {
			return nil
		}
		return v
	}
	ns := func(s string) interface{} {
		if s == "" {
			return nil
		}
		return s
	}
	var site interface{}
	if r.siteAdmin {
		site = 1
	}
	if r.observer == "" {
		r.observer = gwTestObserver
	}
	if _, err := u.srv.db.conn.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route,
		payload_type, len, packet_hash, status, reason, exp, published_at, result_at, kind, site_admin, started_at, outcome,
		outcome_at, firmware_before, firmware_after)
		VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_log), ?, ?, ?, '', ?, -1, -1, 0, '', ?, ?, ?, ?, ?, 'update', ?, ?, ?, ?, ?, ?)`,
		r.id, r.created, r.account, r.observer, gwTestSource, r.status, ns(r.reason), ni(r.exp), ni(r.published), ni(r.result),
		site, ni(r.started), ns(r.outcome), ni(r.outcomeAt), ns(r.before), ns(r.after)); err != nil {
		u.t.Fatal(err)
	}
}

func updID(n int) string { return fmt.Sprintf("%032x", n) }

// Only the operator, with the API key, reaches either route: no key, a
// wrong one, or an account's session without it are refused before
// anything is read or queued; a server without apiKey has no such routes.
func TestGatewayUpdateAdmin_OnlyTheOperatorsKey(t *testing.T) {
	u := newUpdEnv(t, nil)
	for name, mod := range map[string][]func(*http.Request){
		"no key":                      nil,
		"a wrong key":                 {withKey("not-the-admin-key-at-all")},
		"a signed-in account, no key": {withCookie(u.tok)},
	} {
		if w := u.req("POST", "/api/admin/gateway/update/"+gwTestObserver, "", mod...); w.Code != http.StatusUnauthorized {
			t.Fatalf("POST, %s: %d %s", name, w.Code, w.Body)
		}
		if w := u.req("GET", "/api/admin/gateway/update", "", mod...); w.Code != http.StatusUnauthorized {
			t.Fatalf("GET, %s: %d %s", name, w.Code, w.Body)
		}
	}
	u.srv.cfg.APIKey = ""
	if w, _, _ := u.ask(gwTestObserver, accountAdminKey); w.Code != http.StatusForbidden {
		t.Fatalf("no apiKey configured: %d", w.Code)
	}
	if n := len(u.queuedUpdates()); n != 0 {
		t.Fatalf("%d requests queued", n)
	}
}

// While the database lacks the update migration (hasGatewayUpdate, which
// needs gateway_log.outcome too) the door answers 503 not_ready and queues
// nothing, and the list says so with empty lists.
func TestGatewayUpdateAdmin_NotReadyQueuesNothing(t *testing.T) {
	u := newUpdEnv(t, nil)
	u.srv.db.hasGatewayUpdateFlag.v.Store(false)
	w, ref, _ := u.ask(gwTestObserver, accountAdminKey)
	if w.Code != http.StatusServiceUnavailable || ref.Reason != gwReasonNotReady {
		t.Fatalf("door: %d %s", w.Code, w.Body)
	}
	// A 5xx of CoreScope's own says nothing was queued, so the page shows
	// it as a refusal, not as an answer that got lost.
	var nq GatewayRefusalNotQueued
	if err := json.Unmarshal(w.Body.Bytes(), &nq); err != nil || nq.Queued || !strings.Contains(w.Body.String(), `"queued":false`) {
		t.Fatalf("door: not marked queued false: %s", w.Body)
	}
	if n := len(u.queuedUpdates()); n != 0 {
		t.Fatalf("%d requests queued", n)
	}
	w, got := u.list("")
	if w.Code != http.StatusOK || got.Ready || got.Enabled || got.Reason != gwReasonNotReady ||
		!strings.Contains(w.Body.String(), `"scouts":[]`) || !strings.Contains(w.Body.String(), `"log":[]`) {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
}

// gateway.updates.enabled off refuses updates_disabled; the gateway off
// (gateway.enabled, or accounts off) refuses gateway_disabled, ahead of
// the rest. Nothing is queued; the list still reads, and names the reason.
func TestGatewayUpdateAdmin_TheSwitches(t *testing.T) {
	for name, c := range map[string]struct {
		mod    func(*gateway.Config)
		ready  bool
		reason string
	}{
		"updates off":                {func(c *gateway.Config) { c.Updates.Enabled = nil }, true, gateway.ReasonUpdatesDisabled},
		"no updates block":           {func(c *gateway.Config) { c.Updates = nil }, true, gateway.ReasonUpdatesDisabled},
		"the gateway off":            {func(c *gateway.Config) { c.Enabled = nil }, true, gateway.ReasonGatewayDisabled},
		"the gateway off, not ready": {func(c *gateway.Config) { c.Enabled = nil }, false, gateway.ReasonGatewayDisabled},
		"updates off, not ready":     {func(c *gateway.Config) { c.Updates.Enabled = nil }, false, gateway.ReasonUpdatesDisabled},
	} {
		u := newUpdEnv(t, c.mod)
		if !c.ready {
			u.srv.db.hasGatewayUpdateFlag.v.Store(false)
		}
		w, ref, _ := u.ask(gwTestObserver, accountAdminKey)
		if w.Code != http.StatusForbidden || ref.Reason != c.reason {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		if n := len(u.queuedUpdates()); n != 0 {
			t.Fatalf("%s: %d requests queued", name, n)
		}
		w, got := u.list("")
		if w.Code != http.StatusOK || got.Enabled || got.Reason != c.reason || got.Ready != c.ready {
			t.Fatalf("%s: list %d %s", name, w.Code, w.Body)
		}
	}
	// Accounts off: the gateway stays off (newGatewayService).
	u := newUpdEnv(t, nil)
	u.u.gw = newGatewayService(u.srv.cfg.Gateway, false, u.g.queue)
	if w, ref, _ := u.ask(gwTestObserver, accountAdminKey); w.Code != http.StatusForbidden || ref.Reason != gateway.ReasonGatewayDisabled {
		t.Fatalf("accounts off: %d %s", w.Code, w.Body)
	}
}

// The door refuses what the ingestor's checks would refuse, with their
// reasons, and queues nothing: a Scout with no fresh downlink status
// through a configured source at the contract's version, a blacklisted
// one, one whose status does not say update: true, one an update holds,
// and one that answered started within perScoutHours (429, with when it
// may go again). Each window ends at its length, as the ingestor's reads
// do: there the request is queued.
func TestGatewayUpdateAdmin_RefusesWhatTheIngestorWould(t *testing.T) {
	for name, c := range updDoorCases() {
		u := newUpdEnv(t, nil)
		c.setup(u)
		w, ref, id := u.ask(gwTestObserver, accountAdminKey)
		c.check(t, u, name, w, ref, id)
	}
	// A path that is no key.
	u := newUpdEnv(t, nil)
	for _, p := range []string{"xyz", strings.Repeat("G0", 32), gwTestObserver[:62]} {
		if w, _, _ := u.ask(p, accountAdminKey); w.Code != http.StatusBadRequest {
			t.Fatalf("observer %q: %d", p, w.Code)
		}
	}
}

// updDoorCase is one Scout's state and what a door answers for it: the
// operator's and the site admin's share these checks (gatewayUpdateAsk).
type updDoorCase struct {
	setup  func(u *updEnv)
	code   int
	reason string
}

// check asserts the answer and the queue: one request with the answer's id
// when accepted, none otherwise; a 429 says when the limit's window ends.
func (c updDoorCase) check(t *testing.T, u *updEnv, name string, w *httptest.ResponseRecorder, ref GatewayRefusal, id string) {
	t.Helper()
	if w.Code != c.code || ref.Reason != c.reason {
		t.Fatalf("%s: %d %s", name, w.Code, w.Body)
	}
	q := u.queuedUpdates()
	if c.code == http.StatusAccepted {
		if len(q) != 1 || q[0].RequestID != id {
			t.Fatalf("%s: queued %+v", name, q)
		}
		return
	}
	if len(q) != 0 {
		t.Fatalf("%s: queued %+v", name, q)
	}
	if c.code == http.StatusTooManyRequests {
		// The limit's window from the start: 6 h less the time since.
		ra, _ := strconv.Atoi(w.Header().Get("Retry-After"))
		var started int64
		u.srv.db.conn.QueryRow(`SELECT started_at FROM gateway_log WHERE id = ?`, updID(1)).Scan(&started)
		if want := started + 6*3600 - u.clock.Unix(); int64(ra) != want {
			t.Fatalf("%s: Retry-After %d, want %d", name, ra, want)
		}
	}
}

// updDoorCases is every Scout state a door checks, as the ingestor does.
func updDoorCases() map[string]updDoorCase {
	now := func(u *updEnv) int64 { return u.clock.Unix() }
	return map[string]updDoorCase{
		"no such observer": {func(u *updEnv) {
			u.srv.db.conn.Exec(`DELETE FROM observers WHERE id = ?`, gwTestObserver)
		}, http.StatusConflict, gwReasonObserver},
		"stale": {func(u *updEnv) {
			u.scout(gwTestObserver, gateway.StateOn, true, u.clock.Add(-u.g.limits.ObserverFresh-time.Second))
		}, http.StatusConflict, gwReasonObserver},
		"another source": {func(u *updEnv) {
			u.setObserver(gwTestObserver, gateway.StateOn, 1, "public", u.clock)
		}, http.StatusConflict, gwReasonObserver},
		"another version": {func(u *updEnv) {
			u.setObserver(gwTestObserver, gateway.StateOn, 2, gwTestSource, u.clock)
		}, http.StatusConflict, gwReasonObserver},
		"blacklisted": {func(u *updEnv) {
			u.g.blacklisted = func(id string) bool { return strings.EqualFold(id, gwTestObserver) }
		}, http.StatusConflict, gwReasonObserver},
		"no update": {func(u *updEnv) {
			u.setUpdate(gwTestObserver, 0)
		}, http.StatusConflict, gateway.ReasonObserverNoUpdate},
		"published, no answer yet": {func(u *updEnv) {
			u.addRow(updRow{id: updID(1), status: gateway.StatusPublished, created: now(u) - 60, exp: now(u) - 30, published: now(u) - 60})
		}, http.StatusConflict, gateway.ReasonUpdateInProgress},
		"started, no outcome yet": {func(u *updEnv) {
			u.addRow(updRow{id: updID(1), status: gateway.StatusStarted, created: now(u) - 600, exp: now(u) - 570, published: now(u) - 600,
				result: now(u) - 590, started: now(u) - 590})
		}, http.StatusConflict, gateway.ReasonUpdateInProgress},
		"updated, not confirmed": {func(u *updEnv) {
			u.addRow(updRow{id: updID(1), status: gateway.StatusStarted, created: now(u) - 1200, exp: now(u) - 1170, published: now(u) - 1200,
				result: now(u) - 1190, started: now(u) - 1190, outcome: gateway.OutcomeUnconfirmed, outcomeAt: now(u) - 60})
		}, http.StatusConflict, gateway.ReasonUpdateInProgress},
		// Each hold ends at its window's length (then the limit still holds).
		"started at the deadline": {func(u *updEnv) {
			at := now(u) - 30*60
			u.addRow(updRow{id: updID(1), status: gateway.StatusStarted, created: at - 10, exp: at + 20, published: at - 10, result: at, started: at})
		}, http.StatusTooManyRequests, gateway.ReasonUpdateLimit},
		"unconfirmed at the window's end": {func(u *updEnv) {
			u.addRow(updRow{id: updID(1), status: gateway.StatusStarted, created: now(u) - 1500, exp: now(u) - 1470, published: now(u) - 1500,
				result: now(u) - 1490, started: now(u) - 1490, outcome: gateway.OutcomeUnconfirmed, outcomeAt: now(u) - 12*60})
		}, http.StatusTooManyRequests, gateway.ReasonUpdateLimit},
		"started two hours ago": {func(u *updEnv) {
			u.addRow(updRow{id: updID(1), status: gateway.StatusStarted, created: now(u) - 7200, exp: now(u) - 7170, published: now(u) - 7200,
				result: now(u) - 7200, started: now(u) - 7200, outcome: gateway.OutcomeUpdated, outcomeAt: now(u) - 6000})
		}, http.StatusTooManyRequests, gateway.ReasonUpdateLimit},
		"started, then failed": {func(u *updEnv) {
			u.addRow(updRow{id: updID(1), status: gateway.StatusFailed, reason: "update_failed", created: now(u) - 3600, exp: now(u) - 3570,
				published: now(u) - 3600, result: now(u) - 3590, started: now(u) - 3590, outcome: gateway.OutcomeFailed, outcomeAt: now(u) - 3000})
		}, http.StatusTooManyRequests, gateway.ReasonUpdateLimit},
		// The answer window's and the limit's ends: free again.
		"published two minutes ago": {func(u *updEnv) {
			at := now(u) - int64(gateway.UpdateAnswerWindow/time.Second)
			u.addRow(updRow{id: updID(1), status: gateway.StatusPublished, created: at, exp: at + 30, published: at})
		}, http.StatusAccepted, ""},
		"started six hours ago": {func(u *updEnv) {
			at := now(u) - 6*3600
			u.addRow(updRow{id: updID(1), status: gateway.StatusStarted, created: at, exp: at + 30, published: at, result: at, started: at,
				outcome: gateway.OutcomeUpdated, outcomeAt: at + 900})
		}, http.StatusAccepted, ""},
		"dropped up to date": {func(u *updEnv) {
			u.addRow(updRow{id: updID(1), status: gateway.StatusDropped, reason: "up_to_date", created: now(u) - 60, exp: now(u) - 30,
				published: now(u) - 60, result: now(u) - 55})
		}, http.StatusAccepted, ""},
		"another Scout's update": {func(u *updEnv) {
			u.addRow(updRow{id: updID(1), observer: strings.Repeat("C1", 32), status: gateway.StatusStarted, created: now(u) - 60,
				exp: now(u) - 30, published: now(u) - 60, result: now(u) - 55, started: now(u) - 55})
		}, http.StatusAccepted, ""},
	}
}

// The happy path queues exactly one request: the operator's (no account),
// for the Scout in upper case, through the source its live status came
// through, with the id the answer carries and the server's time. A Scout
// with state "off" can be asked (§9: its state need not be on), and an id
// stored in lower case is found from either spelling.
func TestGatewayUpdateAdmin_QueuesOneOperatorRequest(t *testing.T) {
	other := strings.Repeat("c7", 32)
	for name, c := range map[string]struct {
		stored, asked, source, state string
	}{
		"on":                        {gwTestObserver, gwTestObserver, gwTestSource, gateway.StateOn},
		"state off":                 {gwTestObserver, gwTestObserver, gwTestSource, gateway.StateOff},
		"stored lower, asked upper": {other, strings.ToUpper(other), gwTestSource, gateway.StateOn},
		"stored lower, asked lower": {other, other, gwTestSource, gateway.StateOn},
		"through the second source": {gwTestObserver, gwTestObserver, "second", gateway.StateOn},
	} {
		u := newUpdEnv(t, func(c *gateway.Config) { c.Sources = append(c.Sources, "second") })
		u.scout(c.stored, c.state, true, u.clock.Add(-10*time.Second))
		u.setObserver(c.stored, c.state, 1, c.source, u.clock.Add(-10*time.Second))
		w, ref, id := u.ask(c.asked, accountAdminKey)
		if w.Code != http.StatusAccepted || ref.Reason != "" || !gateway.ValidCommandID(id) {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		q := u.queuedUpdates()
		want := gateway.UpdateRequest{RequestID: id, CreatedAt: u.clock.UnixMilli(), Operator: true,
			Observer: strings.ToUpper(c.stored), Source: c.source}
		if len(q) != 1 || q[0] != want || q[0].Validate() != nil {
			t.Fatalf("%s: queued %+v, want %+v", name, q, want)
		}
	}
}

// A full queue answers 503 with Retry-After and queued: false, as the
// packet route does.
func TestGatewayUpdateAdmin_QueueFull(t *testing.T) {
	u := newUpdEnv(t, nil)
	for i := 0; i < gateway.MaxQueued; i++ {
		if err := u.u.queue.EnqueueValue(updID(100+i), map[string]int{"n": i}, gateway.MaxQueued); err != nil {
			t.Fatal(err)
		}
	}
	w, _, _ := u.ask(gwTestObserver, accountAdminKey)
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" || !strings.Contains(w.Body.String(), `"queued":false`) {
		t.Fatalf("full queue: %d %q %s", w.Code, w.Header().Get("Retry-After"), w.Body)
	}
}

// A queued request's result is read back by its id, as the telemetry
// admin's is: pending while it waits, then the ingestor's answer
// (published, or refused with a reason), unknown for an id the queue does
// not know; an id that is no id is a 400.
func TestGatewayUpdateAdmin_ReadsARequestsResultBack(t *testing.T) {
	u := newUpdEnv(t, nil)
	_, _, id := u.ask(gwTestObserver, accountAdminKey)
	status := func(q string) GatewayUpdateRequestStatus {
		t.Helper()
		w, got := u.list("?request=" + q)
		if w.Code != http.StatusOK || got.Request == nil {
			t.Fatalf("?request=%s: %d %s", q, w.Code, w.Body)
		}
		return *got.Request
	}
	if got := status(id); got != (GatewayUpdateRequestStatus{ID: id, Status: gwRequestPending}) {
		t.Fatalf("queued: %+v", got)
	}
	if err := u.u.queue.CompleteValue(id, gateway.QueueResult{RequestID: id, Status: gateway.StatusPublished}); err != nil {
		t.Fatal(err)
	}
	if got := status(strings.ToUpper(id)); got != (GatewayUpdateRequestStatus{ID: id, Status: gateway.StatusPublished}) {
		t.Fatalf("published: %+v", got)
	}
	refused := updID(77)
	if err := u.u.queue.EnqueueValue(refused, map[string]int{}, gateway.MaxQueued); err != nil {
		t.Fatal(err)
	}
	if err := u.u.queue.CompleteValue(refused, gateway.QueueResult{RequestID: refused, Status: gateway.StatusRefused, Reason: gateway.ReasonUpdateLimit}); err != nil {
		t.Fatal(err)
	}
	if got := status(refused); got != (GatewayUpdateRequestStatus{ID: refused, Status: gateway.StatusRefused, Reason: gateway.ReasonUpdateLimit}) {
		t.Fatalf("refused: %+v", got)
	}
	if got := status(updID(5)); got != (GatewayUpdateRequestStatus{ID: updID(5), Status: gwRequestUnknown}) {
		t.Fatalf("unknown: %+v", got)
	}
	if w, _ := u.list("?request=xyz"); w.Code != http.StatusBadRequest {
		t.Fatalf("a bad id: %d", w.Code)
	}
	if _, got := u.list(""); got.Request != nil {
		t.Fatalf("no request asked: %+v", got.Request)
	}
}

// The list: every Scout with a fresh downlink status (state "off" too,
// which only the operator sees), blacklisted ones left out, each with its
// name, source, state, update, model, build, last status and last heard,
// and whether it can be asked now and, if not, why (the door's reasons);
// the update log, newest first, with who asked, what came of it and when
// the Scout was last heard; and the operator's windows.
func TestGatewayUpdateAdmin_TheList(t *testing.T) {
	u := newUpdEnv(t, nil)
	now := u.clock.Unix()
	off, noUpd, held, limited, stale, black, elsewhere := strings.Repeat("C1", 32), strings.Repeat("C2", 32), strings.Repeat("C3", 32),
		strings.Repeat("C4", 32), strings.Repeat("C5", 32), strings.Repeat("C6", 32), strings.Repeat("C7", 32)
	u.scout(off, gateway.StateOff, true, u.clock.Add(-time.Minute))
	u.scout(noUpd, gateway.StateOn, false, u.clock.Add(-2*time.Minute))
	u.scout(held, gateway.StateOn, true, u.clock.Add(-3*time.Minute))
	u.scout(limited, gateway.StateOn, true, u.clock.Add(-4*time.Minute))
	u.scout(stale, gateway.StateOn, true, u.clock.Add(-u.g.limits.ObserverFresh-time.Second))
	u.scout(black, gateway.StateOn, true, u.clock.Add(-5*time.Minute))
	u.scout(elsewhere, gateway.StateOn, true, u.clock.Add(-6*time.Minute))
	u.setObserver(elsewhere, gateway.StateOn, 1, "public", u.clock.Add(-6*time.Minute))
	u.g.blacklisted = func(id string) bool { return strings.EqualFold(id, black) }
	u.heard(gwTestObserver, u.clock.Add(-5*time.Second))
	// The log: the operator's update of held, still under way; limited's,
	// rolled back an hour ago; a site admin's refused one; a started
	// nobody asked; a no new version whose Scout was not heard since.
	u.addRow(updRow{id: updID(1), observer: limited, status: gateway.StatusStarted, created: now - 7000, exp: now - 6970, published: now - 7000,
		result: now - 6990, started: now - 6990, outcome: gateway.OutcomeRolledBack, outcomeAt: now - 3600, before: "b119", after: "b120"})
	u.addRow(updRow{id: updID(2), observer: noUpd, account: "acct-site-admin", siteAdmin: true, status: gateway.StatusRefused,
		reason: gateway.ReasonObserverNoUpdate, created: now - 3000})
	u.addRow(updRow{id: updID(3), observer: off, status: gateway.StatusStarted, created: now - 2400, result: now - 2400})
	u.addRow(updRow{id: updID(4), observer: gwTestObserver, status: gateway.StatusStarted, created: now - 25300, exp: now - 25270,
		published: now - 25300, result: now - 25290, started: now - 25290, outcome: gateway.OutcomeNoNewVersion, outcomeAt: now - 25290 + 1800,
		before: "scout-1.4.0 (b120)"})
	u.addRow(updRow{id: updID(5), observer: held, status: gateway.StatusStarted, created: now - 120, exp: now - 90, published: now - 120,
		result: now - 110, started: now - 110, before: "b118"})
	w, got := u.list("")
	if w.Code != http.StatusOK || !got.Ready || !got.Enabled || got.Reason != "" || got.Now != now ||
		got.PerScoutHours != 6 || got.ConfirmMinutes != 12 || got.NoNewVersionMinutes != 30 {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	byID := map[string]GatewayUpdateScout{}
	var order []string
	for _, s := range got.Scouts {
		byID[s.ID] = s
		order = append(order, s.ID[:2])
	}
	if strings.Join(order, ",") != "B0,C1,C2,C3,C4,C7" {
		t.Fatalf("Scouts, newest status first: %v", order)
	}
	heard := now - 5
	want := GatewayUpdateScout{GatewayUpdateScoutView: GatewayUpdateScoutView{ID: gwTestObserver, Name: "Bench", IATA: "XXX",
		State: gateway.StateOn, Update: true, Model: "Heltec V3", FirmwareVersion: "scout-1.4.0 (b120)", At: now - 30, HeardAt: &heard,
		Askable: true}, Source: gwTestSource}
	g := byID[gwTestObserver]
	if g.HeardAt == nil || *g.HeardAt != heard {
		t.Fatalf("heardAt %+v", g)
	}
	g.HeardAt = &heard
	if !reflect.DeepEqual(g, want) {
		t.Fatalf("Scout\n%+v\nwant\n%+v", g, want)
	}
	nextAt := now - 6990 + 6*3600
	for id, c := range map[string]struct {
		askable bool
		blocked string
		nextAt  *int64
		state   string
		update  bool
	}{
		off:       {true, "", nil, gateway.StateOff, true},
		noUpd:     {false, gateway.ReasonObserverNoUpdate, nil, gateway.StateOn, false},
		held:      {false, gateway.ReasonUpdateInProgress, nil, gateway.StateOn, true},
		limited:   {false, gateway.ReasonUpdateLimit, &nextAt, gateway.StateOn, true},
		elsewhere: {false, gwReasonObserver, nil, gateway.StateOn, true},
	} {
		s := byID[id]
		if s.Askable != c.askable || s.Blocked != c.blocked || (s.NextAt == nil) != (c.nextAt == nil) ||
			c.nextAt != nil && *s.NextAt != *c.nextAt || s.State != c.state || s.Update != c.update {
			t.Fatalf("Scout %s: %+v", id[:2], s)
		}
	}
	var ids []string
	for _, r := range got.Log {
		ids = append(ids, r.ID[30:])
	}
	if strings.Join(ids, ",") != "05,03,02,01,04" {
		t.Fatalf("log, newest first: %v", ids)
	}
	rows := map[string]GatewayUpdateLogRow{}
	for _, r := range got.Log {
		rows[r.ID] = r
	}
	rb := rows[updID(1)]
	if rb.AskedBy != gwAskedByOperator || rb.AccountID != "" || rb.Observer != limited || rb.Name != "Bench" || rb.Source != gwTestSource ||
		rb.Status != gateway.StatusStarted || rb.Outcome != gateway.OutcomeRolledBack || *rb.OutcomeAt != now-3600 || *rb.StartedAt != now-6990 ||
		*rb.PublishedAt != now-7000 || *rb.ResultAt != now-6990 || rb.FirmwareBefore != "b119" || rb.FirmwareAfter != "b120" ||
		rb.CreatedAt != now-7000 || rb.HeardAt == nil || *rb.HeardAt != now-240 {
		t.Fatalf("rolled back: %+v", rb)
	}
	if r := rows[updID(2)]; r.AskedBy != gwAskedBySiteAdmin || r.AccountID != "acct-site-admin" || r.Status != gateway.StatusRefused ||
		r.Reason != gateway.ReasonObserverNoUpdate || r.StartedAt != nil || r.Outcome != "" || r.OutcomeAt != nil || r.PublishedAt != nil {
		t.Fatalf("a site admin's refused: %+v", r)
	}
	if r := rows[updID(3)]; r.AskedBy != gwAskedByNobody || r.Status != gateway.StatusStarted || r.StartedAt != nil {
		t.Fatalf("nobody's started: %+v", r)
	}
	if r := rows[updID(4)]; r.AskedBy != gwAskedByOperator || r.Outcome != gateway.OutcomeNoNewVersion || *r.HeardAt != heard ||
		*r.OutcomeAt != now-25290+1800 || *r.StartedAt != now-25290 {
		t.Fatalf("no new version: %+v", r)
	}
	// The Scout of a row with no observer row left reads with no name and
	// no time heard.
	u.srv.db.conn.Exec(`DELETE FROM observers WHERE id = ?`, limited)
	if _, got := u.list(""); got.Log[3].ID != updID(1) || got.Log[3].Name != "" || got.Log[3].HeardAt != nil {
		t.Fatalf("a gone observer: %+v", got.Log[3])
	}
	// The served list carries no secret: no account cookie, no session.
	if strings.Contains(w.Body.String(), u.tok) {
		t.Fatal("a session token leaked")
	}
}

// The log is bounded: the newest gwUpdateLogMax update rows, and only
// update rows (a packet command's and telemetry's are not the operator's
// update log).
func TestGatewayUpdateAdmin_TheLogIsBounded(t *testing.T) {
	u := newUpdEnv(t, nil)
	now := u.clock.Unix()
	for i := 0; i < gwUpdateLogMax+5; i++ {
		u.addRow(updRow{id: updID(1000 + i), status: gateway.StatusRefused, reason: gateway.ReasonUpdateLimit, created: now - 10000 + int64(i)})
	}
	for i, kind := range []interface{}{nil, "telemetry"} {
		if _, err := u.srv.db.conn.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route,
			payload_type, len, packet_hash, status, kind) VALUES (?, (SELECT MAX(seq) + 1 FROM gateway_log), ?, 'a', ?, 't', ?, 2, 0, 20, 'h', 'sent', ?)`,
			updID(9000+i), now, gwTestObserver, gwTestSource, kind); err != nil {
			t.Fatal(err)
		}
	}
	_, got := u.list("")
	if len(got.Log) != gwUpdateLogMax {
		t.Fatalf("%d rows, want %d", len(got.Log), gwUpdateLogMax)
	}
	for i, r := range got.Log {
		if want := updID(1000 + gwUpdateLogMax + 4 - i); r.ID != want {
			t.Fatalf("row %d is %s, want %s", i, r.ID, want)
		}
	}
}

// A database from before the update migration serves both reads empty and
// without an error, also when its observers table is the oldest the server
// knows (no model, firmware or last_seen).
func TestGatewayUpdateAdmin_ReadsAnOlderDatabase(t *testing.T) {
	db := gwSchemaTestDB(t, func(rw *sql.DB) {
		if err := dbschema.EnsureGateway(rw); err != nil {
			t.Fatal(err)
		}
		if _, err := rw.Exec(`ALTER TABLE gateway_log DROP COLUMN outcome`); err != nil {
			t.Fatal(err)
		}
	})
	if !db.hasGateway() || db.hasGatewayUpdate() {
		t.Fatalf("gateway %v, update %v", db.hasGateway(), db.hasGatewayUpdate())
	}
	ctx := context.Background()
	if s, err := db.GatewayUpdateScouts(ctx, 0); err != nil || s == nil || len(s) != 0 {
		t.Fatalf("Scouts %v (%v)", s, err)
	}
	if l, err := db.GatewayUpdateLog(ctx, 10); err != nil || l == nil || len(l) != 0 {
		t.Fatalf("log %v (%v)", l, err)
	}
	if h, err := db.GatewayUpdateHolds(ctx, 0, 0, 0); err != nil || len(h) != 0 {
		t.Fatalf("holds %v (%v)", h, err)
	}
}

// The operator's reads of the update rows walk the partial index over
// them, not the whole log: they name no Scout.
func TestGatewayUpdateAdmin_ReadsUseTheUpdateIndex(t *testing.T) {
	u := newUpdEnv(t, nil)
	for name, c := range map[string]struct {
		q    string
		args []interface{}
	}{
		"holds": {gateway.SQLUpdateHolds, []interface{}{1, 1, 1}},
		"log":   {sqlGatewayUpdateLog, []interface{}{10}},
	} {
		rows, err := u.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+c.q, c.args...)
		if err != nil {
			t.Fatal(err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		rows.Close()
		if p := strings.Join(plan, "; "); !strings.Contains(p, "idx_gateway_log_update") {
			t.Errorf("%s: plan %q", name, p)
		}
	}
}

// GET /api/gateway/observers leaves out a row whose state is "off", for
// every signed-in user: a Scout sends it only while updates are on, so it
// gives update away (§9), and it is no use for packets. Before this the
// list served it with usable false. Its owner, a site admin and the
// console's listener get the same list; the operator sees the row on the
// admin page only.
func TestGatewayObservers_LeaveAStateOffRowOut(t *testing.T) {
	for name, mod := range map[string]func(*gateway.Config){
		"its owner":    nil,
		"a site admin": func(c *gateway.Config) { c.SiteAdminAccounts = []string{accAID} },
	} {
		u := newUpdEnv(t, mod)
		off := strings.Repeat("C1", 32)
		u.scout(off, gateway.StateOff, true, u.clock.Add(-time.Minute))
		u.linkObserver(off, 30)
		w := u.req("GET", "/api/gateway/observers", "", withCookie(u.tok))
		var got GatewayObserversResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		if len(got.Observers) != 1 || got.Observers[0].ID != gwTestObserver || strings.Contains(w.Body.String(), off) ||
			strings.Contains(w.Body.String(), `"off"`) {
			t.Fatalf("%s: %s", name, w.Body)
		}
		// Its owner still counts it among their own Scouts.
		if got.OwnScouts != 2 {
			t.Fatalf("%s: own_scouts %d", name, got.OwnScouts)
		}
		if _, adm := u.list(""); len(adm.Scouts) != 2 {
			t.Fatalf("%s: the operator's list %+v", name, adm.Scouts)
		}
	}
}

// The client config says whether updates through MeshView are on, so a site
// admin's node page reads a Scout's update state only then
// (public/node-scout-update.js).
func TestGatewayUpdate_ClientConfig(t *testing.T) {
	flag := func(srv *Server) (bool, bool) {
		t.Helper()
		w := httptest.NewRecorder()
		srv.handleConfigClient(w, httptest.NewRequest("GET", "/api/config/client", nil))
		var got map[string]json.RawMessage // ad-hoc test assertion
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		raw, ok := got["gatewayUpdates"]
		return ok, string(raw) == "true"
	}
	if present, on := flag(newUpdEnv(t, nil).srv); !present || !on {
		t.Fatalf("updates on: present %v on %v", present, on)
	}
	// The gateway on, a queue, and updates off: only updates.enabled is off.
	if present, _ := flag(updatesOn(t, newGwEnv(t, nil)).srv); present {
		t.Fatal("updates off: the flag is in the client config")
	}
	off := newUpdEnv(t, func(c *gateway.Config) { c.Enabled = nil })
	if present, _ := flag(off.srv); present {
		t.Fatal("gateway off: the flag is in the client config")
	}
}
