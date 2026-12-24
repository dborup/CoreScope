package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// Background telemetry, the server side: the gate, CSRF and session,
// verified ownership, the repeater and observer checks that apply only to
// turning it on, the per-account limit and its refunds, the queue file
// handed to the ingestor, and the owner's view: key, opt-in, readings and a
// queued request's result.

// A made-up telemetry key: these tests never name a real one.
var gwTelKey = strings.Repeat("5e", 32)

type gwTelEnv struct {
	*gwEnv
	tel *gatewayTelemetryService
}

func gwTelOn(c *gateway.Config) { c.Telemetry = &gateway.TelemetryConfig{Enabled: gwOn()} }

// newGwTelEnv is newGwEnv with background telemetry on and its queue in a
// temp dir.
func newGwTelEnv(t *testing.T, mod func(*gateway.Config)) *gwTelEnv {
	t.Helper()
	ge := newGwEnv(t, func(c *gateway.Config) {
		gwTelOn(c)
		if mod != nil {
			mod(c)
		}
	})
	ge.srv.db.hasGatewayTelemetryFlag.forceTrue()
	e := &gwTelEnv{gwEnv: ge}
	e.tel = newGatewayTelemetryService(ge.g, channelregistry.NewQueue(gateway.TelemetryQueueDir(filepath.Join(t.TempDir(), "meshcore.db"))))
	ge.srv.gatewayTelemetry = e.tel
	return e
}

func gwTelBody(target, observer string, on bool) string {
	b, _ := json.Marshal(GatewayTelemetrySetRequest{Target: target, Observer: observer, On: &on})
	return string(b)
}

// set posts body signed in; it returns the code, a refusal and an accepted id.
func (e *gwTelEnv) set(body string, mod ...func(*http.Request)) (int, GatewayRefusal, string) {
	e.t.Helper()
	w := e.req("POST", "/api/gateway/telemetry", body, append([]func(*http.Request){withCookie(e.tok)}, mod...)...)
	var ref GatewayRefusal
	var ok GatewayTelemetryAccepted
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			e.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	if cc := w.Header().Get("Cache-Control"); w.Code != http.StatusNotFound && cc != "no-store" {
		e.t.Fatalf("Cache-Control %q", cc)
	}
	return w.Code, ref, ok.ID
}

func (e *gwTelEnv) turnOn() (int, GatewayRefusal, string) {
	return e.set(gwTelBody(e.target, gwTestObserver, true))
}

func (e *gwTelEnv) telQueued() []gateway.TelemetryRequest {
	e.t.Helper()
	raw, err := e.tel.queue.PendingValues()
	if err != nil {
		e.t.Fatal(err)
	}
	var out []gateway.TelemetryRequest
	for _, rc := range raw {
		var r gateway.TelemetryRequest
		if rc.Err != nil {
			e.t.Fatal(rc.Err)
		}
		if err := json.Unmarshal(rc.Data, &r); err != nil {
			e.t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

// get reads path signed in and decodes a 200.
func (e *gwTelEnv) get(path string, mod ...func(*http.Request)) (*httptest.ResponseRecorder, GatewayTelemetryResponse) {
	e.t.Helper()
	w := e.req("GET", path, "", append([]func(*http.Request){withCookie(e.tok)}, mod...)...)
	var got GatewayTelemetryResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			e.t.Fatalf("Cache-Control %q", cc)
		}
	}
	return w, got
}

// Test fixtures below write as the ingestor would; the server never does.
func (e *gwTelEnv) seedKey(key string) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_telemetry_key (id, pubkey, created_at) VALUES (1, ?, 1)
		ON CONFLICT(id) DO UPDATE SET pubkey = excluded.pubkey`, key); err != nil {
		e.t.Fatal(err)
	}
}

func (e *gwTelEnv) seedNode(pk, aid, observer string, enabledAt int64, lastTry, lastOK, lastFlood, pathAt, lastErr interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, last_try_at, last_ok_at, last_flood_at, path_at, last_error)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, pk, aid, observer, enabledAt, lastTry, lastOK, lastFlood, pathAt, lastErr); err != nil {
		e.t.Fatal(err)
	}
}

func (e *gwTelEnv) seedReading(pk string, at int64, name string, channel int, value float64) {
	e.t.Helper()
	if err := seedTelemetryReading(e.srv.db.conn, pk, at, name, channel, value); err != nil {
		e.t.Fatal(err)
	}
}

// seedTelemetryReading writes a reading as the ingestor does: its
// series, the reading (the first of a second kept) and its day row.
func seedTelemetryReading(conn interface {
	Exec(string, ...interface{}) (sql.Result, error)
	QueryRow(string, ...interface{}) *sql.Row
}, pk string, at int64, name string, channel int, value float64) error {
	if _, err := conn.Exec(`INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES (?, ?, ?)
		ON CONFLICT (pubkey, name, channel) DO NOTHING`, pk, name, channel); err != nil {
		return err
	}
	var id int64
	if err := conn.QueryRow(`SELECT id FROM gateway_telemetry_series WHERE pubkey = ? AND name = ? AND channel = ?`, pk, name, channel).Scan(&id); err != nil {
		return err
	}
	res, err := conn.Exec(`INSERT INTO gateway_telemetry_readings (series, at, value) VALUES (?, ?, ?) ON CONFLICT (series, at) DO NOTHING`, id, at, value)
	if err != nil {
		return err
	}
	if k, _ := res.RowsAffected(); k != 1 {
		return nil
	}
	_, err = conn.Exec(`INSERT INTO gateway_telemetry_daily (series, day, n, sum, min, max) VALUES (?, ?, 1, ?, ?, ?)
		ON CONFLICT (series, day) DO UPDATE SET n = n + 1, sum = sum + excluded.sum, min = MIN(min, excluded.min), max = MAX(max, excluded.max)`,
		id, at/86400, value, value, value)
	return err
}

func TestGatewayTelemetry_OffIsNotFound(t *testing.T) {
	q := channelregistry.NewQueue(t.TempDir())
	cfg := func(gatewayOn bool, tel *gateway.TelemetryConfig) *gateway.Config {
		c := &gateway.Config{Sources: []string{gwTestSource}, Telemetry: tel}
		if gatewayOn {
			c.Enabled = gwOn()
		}
		return c
	}
	off := false
	for name, svc := range map[string]*gatewayTelemetryService{
		"no config":                newGatewayTelemetryService(newGatewayService(nil, true, q), q),
		"telemetry not configured": newGatewayTelemetryService(newGatewayService(cfg(true, nil), true, q), q),
		"telemetry not enabled":    newGatewayTelemetryService(newGatewayService(cfg(true, &gateway.TelemetryConfig{}), true, q), q),
		"telemetry switched off":   newGatewayTelemetryService(newGatewayService(cfg(true, &gateway.TelemetryConfig{Enabled: &off}), true, q), q),
		"gateway off":              newGatewayTelemetryService(newGatewayService(cfg(false, &gateway.TelemetryConfig{Enabled: gwOn()}), true, q), q),
		"accounts off":             newGatewayTelemetryService(newGatewayService(cfg(true, &gateway.TelemetryConfig{Enabled: gwOn()}), false, q), q),
		"no queue":                 newGatewayTelemetryService(newGatewayService(cfg(true, &gateway.TelemetryConfig{Enabled: gwOn()}), true, q), nil),
	} {
		t.Run(name, func(t *testing.T) {
			if svc.enabled {
				t.Fatal("enabled")
			}
			e := newGwTelEnv(t, nil)
			e.srv.gatewayTelemetry = svc
			if code, _, _ := e.turnOn(); code != http.StatusNotFound {
				t.Fatalf("POST: %d", code)
			}
			if w, _ := e.get("/api/gateway/telemetry/" + e.target); w.Code != http.StatusNotFound {
				t.Fatalf("GET: %d", w.Code)
			}
		})
	}
}

// The server builds the service from its config and database: on only with
// a database path for the queue, which sits next to the database.
func TestGatewayTelemetry_ServiceFromConfig(t *testing.T) {
	e := newGwTelEnv(t, nil)
	inMemory := &Server{cfg: e.srv.cfg, db: e.srv.db, accounts: e.svc, gateway: e.g}
	if inMemory.gatewayTelemetrySvc().enabled {
		t.Fatal("enabled without a database path")
	}
	path := filepath.Join(t.TempDir(), "meshcore.db")
	srv := &Server{cfg: e.srv.cfg, db: &DB{conn: e.srv.db.conn, path: path}, accounts: e.svc, gateway: e.g}
	tel := srv.gatewayTelemetrySvc()
	if !tel.enabled || tel.gw != e.g || tel.queue == nil || tel.queue.Dir() != gateway.TelemetryQueueDir(path) {
		t.Fatalf("enabled %v, queue %v", tel.enabled, tel.queue)
	}
	if srv.gatewayTelemetrySvc() != tel {
		t.Fatal("built twice")
	}
}

func TestGatewayTelemetry_QueuesOnAndOff(t *testing.T) {
	e := newGwTelEnv(t, nil)
	// Keys in any case: the target goes in lowercase, the observer in upper.
	code, ref, onID := e.set(gwTelBody(strings.ToUpper(e.target), strings.ToLower(gwTestObserver), true))
	if code != http.StatusAccepted || !gateway.ValidCommandID(onID) {
		t.Fatalf("on: %d %+v id %q", code, ref, onID)
	}
	e.clock = e.clock.Add(time.Second)
	// Off ignores the observer, whatever it says.
	code, ref, offID := e.set(gwTelBody(e.target, "not a key", false))
	if code != http.StatusAccepted || !gateway.ValidCommandID(offID) || offID == onID {
		t.Fatalf("off: %d %+v id %q", code, ref, offID)
	}
	q := e.telQueued()
	want := []gateway.TelemetryRequest{
		{RequestID: onID, CreatedAt: e.clock.Add(-time.Second).UnixMilli(), AccountID: accAID, Target: e.target, Observer: gwTestObserver, On: true},
		{RequestID: offID, CreatedAt: e.clock.UnixMilli(), AccountID: accAID, Target: e.target, On: false},
	}
	if !reflect.DeepEqual(q, want) {
		t.Fatalf("queued %+v\nwant %+v", q, want)
	}
	for _, r := range q {
		if err := r.Validate(); err != nil {
			t.Fatalf("queued request %s invalid: %v", r.RequestID, err)
		}
	}
	// The server only queues: the queue holds command files alone, and the
	// opt-in table is the ingestor's to write.
	entries, err := os.ReadDir(e.tel.queue.Dir())
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range entries {
		if !strings.HasPrefix(f.Name(), "cmd-") {
			t.Fatalf("unexpected file %s", f.Name())
		}
	}
	var n int
	if err := e.srv.db.conn.QueryRow(`SELECT COUNT(*) FROM gateway_telemetry_nodes`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("server wrote %d opt-in row(s), %v", n, err)
	}
	// Nothing went into the packet queue.
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d packets queued", n)
	}
}

func TestGatewayTelemetry_CsrfSessionAndBody(t *testing.T) {
	e := newGwTelEnv(t, nil)
	body := gwTelBody(e.target, gwTestObserver, true)
	if w := e.req("POST", "/api/gateway/telemetry", body); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	if code, _, _ := e.set(body, func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", code)
	}
	if code, _, _ := e.set(body, func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }); code != http.StatusForbidden {
		t.Fatalf("not JSON: %d", code)
	}
	for name, b := range map[string]string{
		"not json":            `target=x`,
		"unknown field":       `{"target":"` + e.target + `","observer":"` + gwTestObserver + `","on":true,"interval":5}`,
		"two objects":         body + body,
		"too large":           `{"target":"` + e.target + `","observer":"` + strings.Repeat("0", 2000) + `","on":true}`,
		"no on":               `{"target":"` + e.target + `","observer":"` + gwTestObserver + `"}`,
		"on is not a bool":    `{"target":"` + e.target + `","observer":"` + gwTestObserver + `","on":"yes"}`,
		"short target":        gwTelBody(e.target[:62], gwTestObserver, true),
		"bad target":          gwTelBody(strings.Repeat("z", 64), gwTestObserver, true),
		"bad target, off":     gwTelBody(strings.Repeat("z", 64), "", false),
		"on without observer": gwTelBody(e.target, "", true),
		"short observer":      gwTelBody(e.target, "B0B0", true),
	} {
		if code, _, _ := e.set(b); code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, code)
		}
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

func TestGatewayTelemetry_OnlyAVerifiedOwner(t *testing.T) {
	e := newGwTelEnv(t, nil)
	self, theirs, none := pk789("2"), pk789("3"), pk789("4")
	for _, pk := range []string{self, theirs, none} {
		e.addNode(pk, "Repeater "+pk[:1], "repeater", true)
	}
	e.linkFixture(lnkID(2), accAID, self, account.TierSelfReported, e.now)
	other := strings.Repeat("7b", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("b"), nil, e.now.UnixMilli())
	e.linkFixture(lnkID(3), other, theirs, account.TierVerified, e.now)
	for name, target := range map[string]string{"self-reported": self, "another account's": theirs, "not linked": none} {
		for _, on := range []bool{true, false} {
			if code, ref, _ := e.set(gwTelBody(target, gwTestObserver, on)); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner || ref.Error == "" {
				t.Errorf("%s, on %v: %d %+v", name, on, code, ref)
			}
		}
		// A non-owner reads the public view, and may not follow a request.
		if w := e.req("GET", "/api/gateway/telemetry/"+target, "", withCookie(e.tok)); w.Code != http.StatusOK || strings.Contains(w.Body.String(), `"grant"`) {
			t.Errorf("%s, GET: %d %s", name, w.Code, w.Body)
		}
		w := e.req("GET", "/api/gateway/telemetry/"+target+"?request="+strings.Repeat("e", 32), "", withCookie(e.tok))
		var ref GatewayRefusal
		json.Unmarshal(w.Body.Bytes(), &ref)
		if w.Code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
			t.Errorf("%s, GET ?request: %d %s", name, w.Code, w.Body)
		}
	}
	// A link that was withdrawn no longer counts.
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'removed', ended_at = 1, ended_by = 'admin' WHERE link_id = ?`, lnkID(1)); err != nil {
		t.Fatal(err)
	}
	if code, ref, _ := e.turnOn(); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("removed link: %d %+v", code, ref)
	}
	if w, _ := e.get("/api/gateway/telemetry/" + e.target); w.Code != http.StatusOK || strings.Contains(w.Body.String(), `"grant"`) {
		t.Fatalf("removed link, GET: %d %s", w.Code, w.Body)
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

// A repeater the site hides (here the node blacklist and a hidden name;
// the rule is isIdentityHidden, as for commands) cannot be turned on, as it gets no command: refused as one that is
// not a repeater, and nothing is queued. Turning off still works, so an
// owner can stop collecting.
func TestGatewayTelemetry_OnRefusesAHiddenRepeater(t *testing.T) {
	e := newGwTelEnv(t, nil)
	for name, hide := range map[string]func(){
		"blacklisted":   func() { e.srv.cfg.SetNodeBlacklist([]string{strings.ToUpper(e.target)}) },
		"a hidden name": func() { e.srv.cfg.SetHiddenNamePrefixes([]string{"Hill"}) },
	} {
		hide()
		if code, ref, _ := e.turnOn(); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonNotRepeater {
			t.Errorf("%s, on: %d %+v", name, code, ref)
		}
		e.srv.cfg.SetNodeBlacklist(nil)
		e.srv.cfg.SetHiddenNamePrefixes(nil)
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("%d queued for a hidden repeater", n)
	}
	e.srv.cfg.SetNodeBlacklist([]string{e.target})
	if code, ref, _ := e.set(gwTelBody(e.target, "", false)); code != http.StatusAccepted {
		t.Fatalf("hidden, off: %d %+v", code, ref)
	}
	e.srv.cfg.SetNodeBlacklist(nil)
	if code, ref, _ := e.turnOn(); code != http.StatusAccepted {
		t.Fatalf("shown again, on: %d %+v", code, ref)
	}
}

// Turning on needs a repeater (phase 1 reaches repeaters only, spec §10);
// turning off needs only the owner, as in the ingestor, so collecting can
// always be stopped.
func TestGatewayTelemetry_OnNeedsARepeaterOffDoesNot(t *testing.T) {
	e := newGwTelEnv(t, nil)
	room, gone := pk789("2"), pk789("3")
	e.addNode(room, "Hall", "room", true)
	e.linkFixture(lnkID(2), accAID, room, account.TierVerified, e.now)
	e.linkFixture(lnkID(3), accAID, gone, account.TierVerified, e.now)
	for name, target := range map[string]string{"room": room, "not in nodes": gone} {
		if code, ref, _ := e.set(gwTelBody(target, gwTestObserver, true)); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonNotRepeater {
			t.Errorf("%s, on: %d %+v", name, code, ref)
		}
		if code, ref, _ := e.set(gwTelBody(target, "", false)); code != http.StatusAccepted {
			t.Errorf("%s, off: %d %+v", name, code, ref)
		}
	}
	// A non-owner learns nothing about the role: ownership is checked first.
	notMine := pk789("7")
	e.addNode(notMine, "Not mine", "room", true)
	if code, ref, _ := e.set(gwTelBody(notMine, gwTestObserver, true)); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("not owner of a room: %d %+v", code, ref)
	}
	if q := e.telQueued(); len(q) != 2 || q[0].On || q[1].On {
		t.Fatalf("queued %+v, want the two offs", q)
	}
}

func TestGatewayTelemetry_ObserverMustOfferDownlink(t *testing.T) {
	fresh := 15 * time.Minute
	for name, tc := range map[string]struct {
		state  string
		v      int
		source string
		age    time.Duration
	}{
		"stale":           {gateway.StateOn, 1, gwTestSource, fresh + time.Second},
		"off":             {gateway.StateOff, 1, gwTestSource, 0},
		"no uploads":      {gateway.StateNoUploads, 1, gwTestSource, 0},
		"another version": {gateway.StateOn, 2, gwTestSource, 0},
		"another source":  {gateway.StateOn, 1, "public", 0},
	} {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			e.setObserver(gwTestObserver, tc.state, tc.v, tc.source, e.clock.Add(-tc.age))
			if code, ref, _ := e.turnOn(); code != http.StatusConflict || ref.Reason != gwReasonObserver {
				t.Fatalf("on: %d %+v", code, ref)
			}
			// Off does not look at the observer.
			if code, ref, _ := e.set(gwTelBody(e.target, gwTestObserver, false)); code != http.StatusAccepted {
				t.Fatalf("off: %d %+v", code, ref)
			}
		})
	}
	e := newGwTelEnv(t, nil)
	e.linkObserver(strings.Repeat("C1", 32), 20) // owned, so its state decides
	if code, ref, _ := e.set(gwTelBody(e.target, strings.Repeat("C1", 32), true)); code != http.StatusConflict || ref.Reason != gwReasonObserver {
		t.Fatalf("unknown observer: %d %+v", code, ref)
	}
	e.g.blacklisted = func(id string) bool { return strings.EqualFold(id, gwTestObserver) }
	if code, ref, _ := e.turnOn(); code != http.StatusConflict || ref.Reason != gwReasonObserver {
		t.Fatalf("blacklisted observer: %d %+v", code, ref)
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
	e.g.blacklisted = nil
	if code, ref, _ := e.turnOn(); code != http.StatusAccepted {
		t.Fatalf("usable observer: %d %+v", code, ref)
	}
}

func TestGatewayTelemetry_AccountLimit(t *testing.T) {
	e := newGwTelEnv(t, nil)
	// A refused request is not charged.
	e.setObserver(gwTestObserver, gateway.StateOff, 1, gwTestSource, e.clock)
	if code, _, _ := e.turnOn(); code != http.StatusConflict {
		t.Fatalf("refused: %d", code)
	}
	e.setObserver(gwTestObserver, gateway.StateOn, 1, gwTestSource, e.clock)
	// The documented budget (OpenAPI): 30 an hour, bursts of 5.
	const burst = 5
	for i := 0; i < burst; i++ {
		if code, ref, _ := e.turnOn(); code != http.StatusAccepted {
			t.Fatalf("change %d: %d %+v", i, code, ref)
		}
	}
	w := e.req("POST", "/api/gateway/telemetry", gwTelBody(e.target, "", false), withCookie(e.tok))
	var ref GatewayRefusal
	json.Unmarshal(w.Body.Bytes(), &ref)
	if w.Code != http.StatusTooManyRequests || ref.Reason != gwReasonLimit || w.Header().Get("Retry-After") != "120" {
		t.Fatalf("over the burst: %d Retry-After %q %s", w.Code, w.Header().Get("Retry-After"), w.Body)
	}
	// One every two minutes on average (30 an hour).
	e.clock = e.clock.Add(2 * time.Minute)
	e.setObserver(gwTestObserver, gateway.StateOn, 1, gwTestSource, e.clock)
	if code, ref, _ := e.turnOn(); code != http.StatusAccepted {
		t.Fatalf("two minutes later: %d %+v", code, ref)
	}
	if code, _, _ := e.turnOn(); code != http.StatusTooManyRequests {
		t.Fatalf("and then: %d", code)
	}
	if n := len(e.telQueued()); n != burst+1 {
		t.Fatalf("%d queued", n)
	}
	// Another account has its own budget.
	other := strings.Repeat("7b", 16)
	if ok, _ := e.tel.limit.allowKey(other); !ok {
		t.Fatal("another account was charged")
	}
}

func TestGatewayTelemetry_QueueFullRefunds(t *testing.T) {
	e := newGwTelEnv(t, nil)
	for i := 0; i < gateway.MaxQueued; i++ {
		id, _ := gateway.NewCommandID()
		if err := e.tel.queue.EnqueueValue(id, gateway.TelemetryRequest{RequestID: id, CreatedAt: 1}, gateway.MaxQueued); err != nil {
			t.Fatal(err)
		}
	}
	w := e.req("POST", "/api/gateway/telemetry", gwTelBody(e.target, gwTestObserver, true), withCookie(e.tok))
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") != "5" {
		t.Fatalf("queue full: %d Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
	if tat, ok := e.tel.limit.clients[accAID]; ok && tat.After(e.clock) {
		t.Fatalf("account still charged until %v", tat)
	}
}

func TestGatewayTelemetry_StateForTheOwner(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	week := int64(gwTelemetryWindow / time.Second)
	// The ingestor stores the key in lowercase; any case reads the same.
	e.seedKey(strings.ToUpper(gwTelKey))
	// Opted in by a co-owner, who owns the observer's node too: the
	// repeater's opt-in is one, whoever made it.
	other := strings.Repeat("7b", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("b"), nil, e.now.UnixMilli())
	e.linkFixture(lnkID(30), other, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
	e.seedNode(e.target, other, gwTestObserver, now-3600, now-60, now-55, nil, nil, "observer_busy")
	e.seedReading(e.target, now-1000, "voltage", 1, 3.70)
	e.seedReading(e.target, now-1000, "temperature", 1, 21.0)
	e.seedReading(e.target, now-3000, "voltage", 1, 3.71)
	e.seedReading(e.target, now-3000, "temperature", 1, 21.5)
	e.seedReading(e.target, now-3000, "voltage", 2, 12.1)
	e.seedReading(e.target, now-week, "voltage", 1, 3.9)       // at the window's edge: in
	e.seedReading(e.target, now-week-1, "voltage", 1, 4.0)     // a second older: out
	e.seedReading(e.target, now-10, "voltage", 3, math.Inf(1)) // not a JSON number: skipped
	e.seedReading(pk789("2"), now-100, "voltage", 1, 5.0)      // another repeater's
	w, got := e.get("/api/gateway/telemetry/" + strings.ToUpper(e.target))
	if w.Code != http.StatusOK {
		t.Fatalf("GET: %d %s", w.Code, w.Body)
	}
	obs, enabledAt, lastTry, lastOK, lastErr := gwTestObserver, now-3600, now-60, now-55, "observer_busy"
	want := GatewayTelemetryResponse{
		Key: gwTelKey, Grant: "setperm " + gwTelKey + " 1", Enabled: true, Public: true,
		GatewayTelemetryNodeState: GatewayTelemetryNodeState{Observer: &obs, EnabledAt: &enabledAt, LastTryAt: &lastTry, LastOkAt: &lastOK, LastError: &lastErr},
		IntervalMinutes:           gateway.DefaultTelemetryIntervalMinutes,
		// Asked an hour after the last turn; that turn has no status
		// answer yet, so the follow-ups, never asked, wait for the next.
		Schedule: GatewayTelemetryOwnerSchedule{GatewayTelemetrySchedule: defaultSchedule, NextAt: i64(now - 60 + 3600), FollowUps: []GatewayTelemetryFollowUp{
			{Kind: "sensors", EveryHours: 3, NextAt: i64(now - 60 + 3600)},
			{Kind: "firmware", EveryHours: 24, NextAt: i64(now - 60 + 3600)},
			{Kind: "neighbours", EveryHours: 24, NextAt: i64(now - 60 + 3600)},
			{Kind: "clock", EveryHours: 24, NextAt: i64(now - 60 + 3600)},
		}},
		// The observer it is asked through, by its observers row.
		Via: &GatewayTelemetryVia{ID: gwTestObserver, Key: gwTestObserver, Name: "Bench", Hops: noHops},
		Series: []GatewayTelemetrySeries{
			{Name: "temperature", Channel: 1, Points: []GatewayTelemetryPoint{{float64(now - 3000), 21.5}, {float64(now - 1000), 21.0}}},
			{Name: "voltage", Channel: 1, Points: []GatewayTelemetryPoint{{float64(now - week), 3.9}, {float64(now - 3000), 3.71}, {float64(now - 1000), 3.70}}},
			{Name: "voltage", Channel: 2, Points: []GatewayTelemetryPoint{{float64(now - 3000), 12.1}}},
		},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("state\n%s\nwant %+v", w.Body, want)
	}
	// Times not yet reached are null, not 0; no request was asked about.
	body := w.Body.String()
	for _, s := range []string{`"lastFloodAt":null`, `"pathAt":null`, `"lastError":"observer_busy"`, `"points":[[` + jsonInt(now-3000) + `,21.5],`} {
		if !strings.Contains(body, s) {
			t.Errorf("body lacks %s: %s", s, body)
		}
	}
	if strings.Contains(body, `"request"`) || strings.Contains(body, other) {
		t.Fatalf("body: %s", body)
	}
}

func jsonInt(v int64) string { b, _ := json.Marshal(v); return string(b) }

func TestGatewayTelemetry_StateNotOptedIn(t *testing.T) {
	e := newGwTelEnv(t, func(c *gateway.Config) { c.Telemetry.IntervalMinutes = 5 })
	w, got := e.get("/api/gateway/telemetry/" + e.target)
	if w.Code != http.StatusOK {
		t.Fatalf("GET: %d %s", w.Code, w.Body)
	}
	// No key before the ingestor made one; the interval is at least 15 min.
	sched := defaultOwnerSchedule()
	sched.TurnMinutes = gateway.MinTelemetryIntervalMinutes
	want := GatewayTelemetryResponse{Public: true, IntervalMinutes: gateway.MinTelemetryIntervalMinutes, Schedule: sched, Series: []GatewayTelemetrySeries{}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("state %s", w.Body)
	}
	body := w.Body.String()
	for _, s := range []string{`"key":""`, `"grant":""`, `"enabled":false`, `"observer":null`, `"enabledAt":null`, `"lastTryAt":null`,
		`"lastOkAt":null`, `"lastFloodAt":null`, `"pathAt":null`, `"lastError":null`, `"series":[]`, `"via":null`} {
		if !strings.Contains(body, s) {
			t.Errorf("body lacks %s: %s", s, body)
		}
	}
	// A stored value that is not a key is not shown as one.
	e.seedKey("not-a-key")
	if _, got := e.get("/api/gateway/telemetry/" + e.target); got.Key != "" || got.Grant != "" {
		t.Fatalf("key %q grant %q", got.Key, got.Grant)
	}
}

// The newest gwTelemetryMaxRows rows are read, oldest first.
func TestGatewayTelemetry_SeriesRowCap(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	tx, err := e.srv.db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < gwTelemetryMaxRows+10; i++ {
		if err := seedTelemetryReading(tx, e.target, now-int64(i), "voltage", 1, float64(i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	w, got := e.get("/api/gateway/telemetry/" + e.target)
	if w.Code != http.StatusOK || len(got.Series) != 1 {
		t.Fatalf("GET: %d, %d series", w.Code, len(got.Series))
	}
	pts := got.Series[0].Points
	first, last := GatewayTelemetryPoint{float64(now - gwTelemetryMaxRows + 1), gwTelemetryMaxRows - 1}, GatewayTelemetryPoint{float64(now), 0}
	if len(pts) != gwTelemetryMaxRows || pts[0] != first || pts[len(pts)-1] != last {
		t.Fatalf("%d points, first %v last %v; want %d, %v, %v", len(pts), pts[0], pts[len(pts)-1], gwTelemetryMaxRows, first, last)
	}
}

// A reading after now (stored while the ingestor's clock ran ahead) is
// left out of today's points, for the owner and in public, so it is not
// the tile's latest until the clock catches up.
func TestGatewayTelemetry_SeriesStopAtNow(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
	e.seedReading(e.target, now-100, gateway.SensorVoltage, 1, 3.92)
	e.seedReading(e.target, now, gateway.SensorVoltage, 1, 3.93)
	e.seedReading(e.target, now+7200, gateway.SensorVoltage, 1, 4.1)
	e.seedReading(e.target, now+7200, "ahead", 2, 1)
	want := []GatewayTelemetryPoint{{float64(now - 100), 3.92}, {float64(now), 3.93}}
	check := func(who string, code int, series []GatewayTelemetrySeries, body string) {
		t.Helper()
		if code != http.StatusOK || len(series) != 1 || series[0].Name != gateway.SensorVoltage || !reflect.DeepEqual(series[0].Points, want) {
			t.Fatalf("%s: %d %s", who, code, body)
		}
	}
	w, got := e.get("/api/gateway/telemetry/" + e.target)
	check("owner", w.Code, got.Series, w.Body.String())
	w, pub := e.gwPublic(e.target)
	check("public", w.Code, pub.Series, w.Body.String())
}

// The repeater's status is served as stored: its values and
// rates on channel 0, its battery with the sensors' voltage on channel 1.
func TestGatewayTelemetry_SeriesServeTheStatus(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedReading(e.target, now-7200, gateway.SensorVoltage, gateway.SelfChannel, 4.1)
	e.seedReading(e.target, now-3600, gateway.SensorVoltage, gateway.SelfChannel, 4.123)
	names := []string{gateway.StatUptime, gateway.StatNoiseFloor, gateway.StatLastRSSI, gateway.StatLastSNR,
		gateway.StatTxQueue, gateway.StatErrFlags, gateway.StatTxAirPct, gateway.StatRxAirPct, gateway.StatRecvPerHour,
		gateway.StatSentPerHour, gateway.StatRecvFloodPerHour, gateway.StatRecvDirectPerHour, gateway.StatSentFloodPerHour,
		gateway.StatSentDirectPerHour, gateway.StatFloodDupsPerHour, gateway.StatDirectDupsPerHour, gateway.StatRecvErrorsPerHour}
	for i, name := range names {
		e.seedReading(e.target, now-3600, name, 0, float64(i))
	}
	w, got := e.get("/api/gateway/telemetry/" + e.target)
	if w.Code != http.StatusOK {
		t.Fatalf("GET: %d", w.Code)
	}
	served := map[string]int{}
	for _, s := range got.Series {
		served[fmt.Sprintf("%s/%d", s.Name, s.Channel)] = len(s.Points)
	}
	if len(served) != len(names)+1 || served["voltage/1"] != 2 {
		t.Fatalf("served %v", served)
	}
	for _, n := range names {
		if served[n+"/0"] != 1 {
			t.Errorf("%s not served", n)
		}
	}
}

func TestGatewayTelemetry_RequestStatus(t *testing.T) {
	e := newGwTelEnv(t, nil)
	_, _, refused := e.turnOn()
	_, _, applied := e.set(gwTelBody(e.target, "", false))
	path := "/api/gateway/telemetry/" + e.target + "?request="
	status := func(id string) GatewayTelemetryRequestStatus {
		t.Helper()
		w, got := e.get(path + id)
		if w.Code != http.StatusOK || got.Request == nil {
			t.Fatalf("GET %s: %d %s", id, w.Code, w.Body)
		}
		return *got.Request
	}
	if got := status(refused); got != (GatewayTelemetryRequestStatus{ID: refused, Status: gwTelemetryPending}) {
		t.Fatalf("queued: %+v", got)
	}
	// The ingestor answers (test fixture: it writes the result files).
	if err := e.tel.queue.CompleteValue(refused, gateway.QueueResult{RequestID: refused, Status: gateway.StatusRefused, Reason: gwReasonObserver}); err != nil {
		t.Fatal(err)
	}
	if err := e.tel.queue.CompleteValue(applied, gateway.QueueResult{RequestID: applied, Status: "applied"}); err != nil {
		t.Fatal(err)
	}
	if got := status(refused); got != (GatewayTelemetryRequestStatus{ID: refused, Status: gateway.StatusRefused, Reason: gwReasonObserver}) {
		t.Fatalf("refused: %+v", got)
	}
	if got := status(strings.ToUpper(applied)); got != (GatewayTelemetryRequestStatus{ID: applied, Status: "applied"}) {
		t.Fatalf("applied: %+v", got)
	}
	if w, _ := e.get(path + applied); strings.Contains(w.Body.String(), `"reason"`) {
		t.Fatalf("an empty reason is sent: %s", w.Body)
	}
	unknown := strings.Repeat("e", 32)
	if got := status(unknown); got != (GatewayTelemetryRequestStatus{ID: unknown, Status: gwTelemetryUnknown}) {
		t.Fatalf("unknown: %+v", got)
	}
	for _, bad := range []string{"abc", strings.Repeat("e", 31), strings.Repeat("g", 32), strings.Repeat("e", 33), "../" + strings.Repeat("e", 29)} {
		if w, _ := e.get(path + bad); w.Code != http.StatusBadRequest {
			t.Errorf("request %q: %d", bad, w.Code)
		}
	}
	// A corrupt result file is an error, not a status.
	if err := os.WriteFile(filepath.Join(e.tel.queue.Dir(), "result-"+unknown+".json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if w, _ := e.get(path + unknown); w.Code != http.StatusInternalServerError {
		t.Fatalf("corrupt result: %d", w.Code)
	}
}

func TestGatewayTelemetry_GetGuards(t *testing.T) {
	e := newGwTelEnv(t, nil)
	if w := e.req("GET", "/api/gateway/telemetry/"+e.target, ""); w.Code != http.StatusOK {
		t.Fatalf("signed out: %d", w.Code)
	}
	if w := e.req("GET", "/api/gateway/telemetry/"+e.target+"?request="+strings.Repeat("e", 32), ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out, ?request: %d", w.Code)
	}
	for _, bad := range []string{e.target[:62], strings.Repeat("z", 64), e.target + "00"} {
		if w, _ := e.get("/api/gateway/telemetry/" + bad); w.Code != http.StatusBadRequest {
			t.Errorf("key %q: %d", bad, w.Code)
		}
	}
	if w, _ := e.get("/api/gateway/telemetry/" + e.target); w.Code != http.StatusOK {
		t.Fatalf("owner: %d %s", w.Code, w.Body)
	}
}

// An ingestor from before telemetry left a database without the telemetry tables:
// the owner's view is empty, never an error, and opting in still queues.
func TestGatewayTelemetry_WithoutTheTables(t *testing.T) {
	e := newGwTelEnv(t, nil)
	e.seedKey(gwTelKey)
	e.seedNode(e.target, accAID, gwTestObserver, 1, nil, nil, nil, nil, nil)
	e.seedReading(e.target, e.clock.Unix(), "voltage", 1, 3.7)
	e.srv.db.hasGatewayTelemetryFlag.v.Store(false)
	empty := GatewayTelemetryResponse{Public: true, IntervalMinutes: gateway.DefaultTelemetryIntervalMinutes, Schedule: defaultOwnerSchedule(), Series: []GatewayTelemetrySeries{}}
	if w, got := e.get("/api/gateway/telemetry/" + e.target); w.Code != http.StatusOK || !reflect.DeepEqual(got, empty) {
		t.Fatalf("flag off: %d %s", w.Code, w.Body)
	}
	// The reads never touch the tables while the flag is off.
	for _, table := range []string{"gateway_telemetry_series", "gateway_telemetry_readings", "gateway_telemetry_daily", "gateway_telemetry_nodes",
		"gateway_telemetry_key", "gateway_telemetry_hidden", "gateway_telemetry_floods", "gateway_telemetry_neighbours"} {
		if _, err := e.srv.db.conn.Exec(`DROP TABLE ` + table); err != nil {
			t.Fatal(err)
		}
	}
	if w, got := e.get("/api/gateway/telemetry/" + e.target); w.Code != http.StatusOK || !reflect.DeepEqual(got, empty) {
		t.Fatalf("no tables: %d %s", w.Code, w.Body)
	}
	if w := e.req("GET", "/api/gateway/telemetry/"+e.target, ""); w.Code != http.StatusOK || w.Body.String() != `{"enabled":false,"intervalMinutes":60,"backedOff":false,"schedule":`+strings.TrimSuffix(defaultScheduleJSON, "}")+`,"nextAt":null},"lastOkAt":null,"series":[],"firmware":null,"neighbours":null,"clock":null,"via":null}`+"\n" {
		t.Fatalf("no tables, public: %d %q", w.Code, w.Body)
	}
	if w := e.req("GET", "/api/admin/gateway/telemetry", "", gwAdminKey); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"nodes":[]`) {
		t.Fatalf("no tables, admin: %d %s", w.Code, w.Body)
	}
	if code, ref, _ := e.turnOn(); code != http.StatusAccepted {
		t.Fatalf("on: %d %+v", code, ref)
	}
}

// The flag is set only when all eight tables and the back-off columns are
// in (the last added, own_hops, stands for them), and heals once the
// ingestor adds them after the server started. Since
// the daily rollup the readings are the series, readings and daily tables, and
// the flag latches without the readings table from before.
func TestGatewayTelemetrySchemaDetection(t *testing.T) {
	// The automatic switch's columns and the owner's own
	// route, in the order the ingestor adds
	// them.
	switchCols := []string{"auto_switch", "switched_at", "switched_from_observer", "switched_from_hop", "own_observer", "own_hops"}
	dropTables := func(tables ...string) func(*sql.DB) {
		return func(rw *sql.DB) {
			if err := dbschema.EnsureGateway(rw); err != nil {
				t.Fatal(err)
			}
			for _, table := range tables {
				if _, err := rw.Exec(`DROP TABLE ` + table); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	if db := gwSchemaTestDB(t, func(*sql.DB) {}); db.hasGatewayTelemetry() {
		t.Fatal("detected without the migration")
	}
	for _, table := range []string{"gateway_telemetry_series", "gateway_telemetry_readings", "gateway_telemetry_daily",
		"gateway_telemetry_hidden", "gateway_telemetry_floods", "gateway_telemetry_neighbours"} {
		if db := gwSchemaTestDB(t, dropTables(table)); db.hasGatewayTelemetry() || !db.hasGateway() {
			t.Fatalf("without %s: telemetry %v gateway %v", table, db.hasGatewayTelemetry(), db.hasGateway())
		}
	}
	// An earlier ingestor's nodes table, without the back-off columns.
	oldNodes := func(rw *sql.DB) {
		dropTables("gateway_telemetry_nodes")(rw)
		if _, err := rw.Exec(`CREATE TABLE gateway_telemetry_nodes (pubkey TEXT PRIMARY KEY, account_id TEXT NOT NULL,
			observer TEXT NOT NULL, enabled_at INTEGER NOT NULL, last_try_at INTEGER, last_ok_at INTEGER,
			last_flood_at INTEGER, path_at INTEGER, last_error TEXT, awaiting INTEGER NOT NULL DEFAULT 0)`); err != nil {
			t.Fatal(err)
		}
	}
	if db := gwSchemaTestDB(t, oldNodes); db.hasGatewayTelemetry() {
		t.Fatal("detected without nodes.misses")
	}
	// An older ingestor's: every table and column but the clock's
	// and those added after them. The neighbours table is there, so only
	// the last column tells.
	beforeClock := func(rw *sql.DB) {
		dropTables()(rw)
		for _, col := range append(append([]string{}, switchCols...), "path_ok", "path_due", "hop", "last_ok_observer", "clock_answer_at", "forwarding_off", "clock_offset", "clock_retry", "clock_at") {
			if _, err := rw.Exec(`ALTER TABLE gateway_telemetry_nodes DROP COLUMN ` + col); err != nil {
				t.Fatal(err)
			}
		}
	}
	if db := gwSchemaTestDB(t, beforeClock); db.hasGatewayTelemetry() {
		t.Fatal("detected without the clock's columns")
	}
	// An ingestor from before the Scout list's own time:
	// everything but last_ok_observer, which the list reads, and the
	// hop's columns added after it.
	dropCols := func(cols ...string) func(*sql.DB) {
		return func(rw *sql.DB) {
			dropTables()(rw)
			for _, col := range cols {
				if _, err := rw.Exec(`ALTER TABLE gateway_telemetry_nodes DROP COLUMN ` + col); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	if db := gwSchemaTestDB(t, dropCols(append(append([]string{}, switchCols...), "path_ok", "path_due", "hop", "last_ok_observer")...)); db.hasGatewayTelemetry() {
		t.Fatal("detected without last_ok_observer")
	}
	// An ingestor from before the hop: everything but hop,
	// path_due and path_ok, which the state and the Scout list read.
	if db := gwSchemaTestDB(t, dropCols(append(append([]string{}, switchCols...), "path_ok", "path_due", "hop")...)); db.hasGatewayTelemetry() {
		t.Fatal("detected without the hop's columns")
	}
	// An ingestor from before the automatic switch, or one
	// stopped part way through adding its columns (it adds them in order):
	// the state reads them all.
	for i := range switchCols {
		if db := gwSchemaTestDB(t, dropCols(switchCols[i:]...)); db.hasGatewayTelemetry() {
			t.Fatalf("detected without %v", switchCols[i:])
		}
	}
	before := gwSchemaTestDB(t, dropTables("gateway_telemetry_series", "gateway_telemetry_readings", "gateway_telemetry_daily", "gateway_telemetry_nodes",
		"gateway_telemetry_key", "gateway_telemetry_hidden", "gateway_telemetry_floods", "gateway_telemetry_neighbours"))
	if before.hasGatewayTelemetry() || !before.hasGateway() {
		t.Fatalf("gateway before telemetry: telemetry %v gateway %v", before.hasGatewayTelemetry(), before.hasGateway())
	}
	rw, err := sql.Open("sqlite", before.path)
	if err != nil {
		t.Fatal(err)
	}
	defer rw.Close()
	if err := dbschema.EnsureGateway(rw); err != nil {
		t.Fatal(err)
	}
	before.detectSchema() // one healSchemaFlags tick
	if !before.hasGatewayTelemetry() {
		t.Fatal("not detected after the ingestor added the tables")
	}
	full := gwSchemaTestDB(t, dropTables())
	if !full.hasGatewayTelemetry() {
		t.Fatal("not detected after the full migration")
	}
	var old int
	if err := full.conn.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name = 'gateway_telemetry'`).Scan(&old); err != nil || old != 0 {
		t.Fatalf("the old readings table is there (%d, %v)", old, err)
	}
}

// The healer keeps probing until the telemetry tables exist: with every
// other flag already true it latches this one and then exits.
func TestHealSchemaFlagsLatchesGatewayTelemetry(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	if err := dbschema.EnsureGateway(db.conn); err != nil {
		t.Fatal(err)
	}
	for _, f := range []*schemaFlag{&db.isV3Flag, &db.hasResolvedPathFlag, &db.hasObsRawHexFlag, &db.hasScopeNameFlag,
		&db.hasDefaultScopeFlag, &db.hasConfiguredScopeFlag, &db.hasDefaultScopeConfirmedAtFlag,
		&db.hasMultibyteSupColsFlag, &db.hasLastSeenFlag, &db.hasRouteMaskFlag, &db.hasClientDeclaredRegionsFlag,
		&db.hasProposalApprovedByFlag, &db.hasGatewayFlag,
		&db.hasObserverMetricsFlag, &db.hasNeighborsTotalFlag, &db.hasObserverRoleFlag} {
		f.forceTrue()
	}
	db.schemaHealerStop = make(chan struct{})
	done := make(chan struct{})
	go func() { db.healSchemaFlags(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("healSchemaFlags did not latch the telemetry tables within two ticks")
	}
	if !db.hasGatewayTelemetry() {
		t.Fatal("the healer exited without latching the telemetry flag")
	}
}

// The admin key the gateway test env accepts (accounts_1018_test.go).
func gwAdminKey(r *http.Request) { r.Header.Set("X-API-Key", accountAdminKey) }

// gwPublic reads the public view and decodes a 200.
func (e *gwTelEnv) gwPublic(pk string, mod ...func(*http.Request)) (*httptest.ResponseRecorder, GatewayTelemetryPublic) {
	e.t.Helper()
	w := e.req("GET", "/api/gateway/telemetry/"+pk, "", mod...)
	var got GatewayTelemetryPublic
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			e.t.Fatalf("Cache-Control %q", cc)
		}
	}
	return w, got
}

func (e *gwTelEnv) seedHidden(pk string) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_telemetry_hidden (pubkey, hidden_at) VALUES (?, 1)`, pk); err != nil {
		e.t.Fatal(err)
	}
}

// Everyone, signed in or not, sees the readings, how often they come and
// the observer they are asked through;
// nothing else of the owner's set-up.
func TestGatewayTelemetry_PublicView(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedKey(gwTelKey)
	e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, now-50, now-40, "observer_busy")
	e.seedReading(e.target, now-1000, "voltage", 1, 3.70)
	e.seedReading(e.target, now-int64(gwTelemetryWindow/time.Second)-1, "voltage", 1, 4.0) // past the window
	lastOK := now - 55
	want := GatewayTelemetryPublic{Enabled: true, IntervalMinutes: 60, Schedule: GatewayTelemetryPublicSchedule{GatewayTelemetrySchedule: defaultSchedule, NextAt: i64(now - 60 + 3600)}, LastOkAt: &lastOK,
		Series: []GatewayTelemetrySeries{{Name: "voltage", Channel: 1, Points: []GatewayTelemetryPoint{{float64(now - 1000), 3.70}}}},
		Via:    &GatewayTelemetryVia{ID: gwTestObserver, Key: gwTestObserver, Name: "Bench", Hops: noHops}}
	otherTok := e.signedInAs(pk789("c"), accOtherAID, "e000000000000009")
	for name, tc := range map[string]struct {
		pk  string
		mod []func(*http.Request)
	}{
		"signed out":        {e.target, nil},
		"another account":   {e.target, []func(*http.Request){withCookie(otherTok)}},
		"a stale cookie":    {e.target, []func(*http.Request){withCookie("not-a-token")}},
		"key in upper case": {strings.ToUpper(e.target), nil},
	} {
		w, got := e.gwPublic(tc.pk, tc.mod...)
		if w.Code != http.StatusOK || !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		// The observer is named now (via); the opt-in's own fields are not.
		for _, secret := range []string{gwTelKey, "observer_busy", accAID, `"grant"`, `"observer"`, `"enabledAt"`, `"lastTryAt"`, `"pathAt"`, `"public"`} {
			if strings.Contains(w.Body.String(), secret) {
				t.Fatalf("%s: the public view shows %s: %s", name, secret, w.Body)
			}
		}
	}
	// A repeater never collected reads empty, not 404 (no console noise on
	// every repeater page).
	if w, got := e.gwPublic(pk789("9")); w.Code != http.StatusOK || got.Enabled || got.LastOkAt != nil || len(got.Series) != 0 || got.Via != nil ||
		!strings.Contains(w.Body.String(), `"via":null`) {
		t.Fatalf("never collected: %d %s", w.Code, w.Body)
	}
}

// gwTelHides are the ways e.target's readings stop being public: the
// admin's hide, and the node page's own rule for a hidden identity
// (identityHidden).
func gwTelHides() map[string]func(e *gwTelEnv) {
	return map[string]func(e *gwTelEnv){
		"hidden by the admin":  func(e *gwTelEnv) { e.seedHidden(e.target) },
		"blacklisted":          func(e *gwTelEnv) { e.srv.cfg.SetNodeBlacklist([]string{strings.ToUpper(e.target)}) },
		"a hidden name":        func(e *gwTelEnv) { e.srv.cfg.SetHiddenNamePrefixes([]string{"Hill"}) },
		"observer-blacklisted": func(e *gwTelEnv) { e.srv.cfg.ObserverBlacklist = []string{strings.ToUpper(e.target)} },
		"a hidden observer name": func(e *gwTelEnv) {
			if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, 'Secret uplink', 'XXX')`, strings.ToUpper(e.target)); err != nil {
				e.t.Fatal(err)
			}
			e.srv.cfg.SetHiddenNamePrefixes([]string{"Secret"})
		},
	}
}

// A repeater the admin hid, or the node list hides, reads as never
// collected; its owner still sees everything, and that it is not public.
func TestGatewayTelemetry_NotPublic(t *testing.T) {
	for name, hide := range gwTelHides() {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			now := e.clock.Unix()
			e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
			e.seedReading(e.target, now-1000, "voltage", 1, 3.70)
			e.seedDaily(e.target, "v1.19.0", now-200, now-100, 1)
			e.seedNeighbour(e.target, gwNbUnknownPf, 10, 1)
			e.seedClock(e.target, 30, 0, now-50)
			if _, got := e.get("/api/gateway/telemetry/" + e.target); !got.Public {
				t.Fatal("not public before")
			}
			if _, got := e.gwPublic(e.target); got.Firmware == nil || got.Neighbours == nil || len(got.Neighbours.List) != 1 || got.Clock == nil {
				t.Fatal("daily answers not public before")
			}
			if _, got := e.gwPublic(e.target); got.Via == nil {
				t.Fatal("the observer not named before")
			}
			hide(e)
			// Never collected, so no observer either.
			w, got := e.gwPublic(e.target)
			if w.Code != http.StatusOK || got.Enabled || got.LastOkAt != nil || len(got.Series) != 0 || got.Firmware != nil || got.Neighbours != nil ||
				got.Clock != nil || got.Via != nil || !strings.Contains(w.Body.String(), `"via":null`) {
				t.Fatalf("public: %d %s", w.Code, w.Body)
			}
			w2, own := e.get("/api/gateway/telemetry/" + e.target)
			if w2.Code != http.StatusOK || own.Public || !own.Enabled || len(own.Series) != 1 || own.Firmware == nil || own.Neighbours == nil ||
				len(own.Neighbours.List) != 1 || own.Clock == nil || own.Via == nil || own.Via.Key != gwTestObserver {
				t.Fatalf("owner: %d %s", w2.Code, w2.Body)
			}
			if !strings.Contains(w2.Body.String(), `"public":false`) {
				t.Fatalf("owner body: %s", w2.Body)
			}
		})
	}
}

func TestGatewayTelemetry_AdminList(t *testing.T) {
	e := newGwTelEnv(t, func(c *gateway.Config) { c.Telemetry.AdminCanHide = true })
	now := e.clock.Unix()
	opted, hiddenOnly, both := e.target, pk789("2"), pk789("3")
	e.addNode(hiddenOnly, "Antenna", "repeater", true)
	e.addNode(both, "Zulu", "repeater", true)
	e.seedNode(opted, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
	e.seedNode(both, accAID, gwTestObserver, now-3600, nil, nil, nil, nil, nil)
	e.seedHidden(hiddenOnly)
	e.seedHidden(both)
	e.seedReading(pk789("4"), now, "voltage", 1, 1) // readings alone do not list a node
	if w := e.req("GET", "/api/admin/gateway/telemetry", ""); w.Code != http.StatusUnauthorized && w.Code != http.StatusForbidden {
		t.Fatalf("without the key: %d", w.Code)
	}
	w := e.req("GET", "/api/admin/gateway/telemetry", "", gwAdminKey)
	var got GatewayTelemetryAdminResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		t.Fatalf("GET: %d %s", w.Code, w.Body)
	}
	lastOK := now - 55
	want := GatewayTelemetryAdminResponse{CanHide: true, Nodes: []GatewayTelemetryAdminNode{
		{Pubkey: hiddenOnly, Name: "Antenna", Hidden: true},
		{Pubkey: opted, Name: "Hilltop", Enabled: true, LastOkAt: &lastOK},
		{Pubkey: both, Name: "Zulu", Enabled: true, Hidden: true},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("list %s", w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	off := newGwTelEnv(t, nil)
	w = off.req("GET", "/api/admin/gateway/telemetry", "", gwAdminKey)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"canHide":false`) {
		t.Fatalf("hiding off: %d %s", w.Code, w.Body)
	}
}

func TestGatewayTelemetry_AdminVisibility(t *testing.T) {
	e := newGwTelEnv(t, func(c *gateway.Config) { c.Telemetry.AdminCanHide = true })
	post := func(e *gwTelEnv, pk, body string, mod ...func(*http.Request)) (int, GatewayRefusal, string) {
		t.Helper()
		w := e.req("POST", "/api/admin/gateway/telemetry/"+pk+"/visibility", body, mod...)
		var ref GatewayRefusal
		var ok GatewayTelemetryAccepted
		if w.Code == http.StatusAccepted {
			json.Unmarshal(w.Body.Bytes(), &ok)
		} else {
			json.Unmarshal(w.Body.Bytes(), &ref)
		}
		if cc := w.Header().Get("Cache-Control"); w.Code != http.StatusUnauthorized && w.Code != http.StatusForbidden && cc != "no-store" {
			t.Fatalf("Cache-Control %q (%d)", cc, w.Code)
		}
		return w.Code, ref, ok.ID
	}
	if code, _, _ := post(e, e.target, `{"hidden":true}`); code != http.StatusUnauthorized && code != http.StatusForbidden {
		t.Fatalf("without the key: %d", code)
	}
	for name, tc := range map[string]struct{ pk, body string }{
		"no hidden":      {e.target, `{}`},
		"not a bool":     {e.target, `{"hidden":"yes"}`},
		"unknown field":  {e.target, `{"hidden":true,"pubkey":"x"}`},
		"two objects":    {e.target, `{"hidden":true}{"hidden":true}`},
		"short key":      {e.target[:62], `{"hidden":true}`},
		"not a hex key":  {strings.Repeat("z", 64), `{"hidden":true}`},
		"not json":       {e.target, `hidden=true`},
		"too large body": {e.target, `{"hidden":true,"x":"` + strings.Repeat("0", 2000) + `"}`},
	} {
		if code, _, _ := post(e, tc.pk, tc.body, gwAdminKey); code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, code)
		}
	}
	code, _, hideID := post(e, strings.ToUpper(e.target), `{"hidden":true}`, gwAdminKey)
	if code != http.StatusAccepted || !gateway.ValidCommandID(hideID) {
		t.Fatalf("hide: %d %q", code, hideID)
	}
	e.clock = e.clock.Add(time.Second)
	code, _, showID := post(e, e.target, `{"hidden":false}`, gwAdminKey)
	if code != http.StatusAccepted || showID == hideID {
		t.Fatalf("show: %d", code)
	}
	yes, no := true, false
	want := []gateway.TelemetryRequest{
		{RequestID: hideID, CreatedAt: e.clock.Add(-time.Second).UnixMilli(), Target: e.target, Hide: &yes},
		{RequestID: showID, CreatedAt: e.clock.UnixMilli(), Target: e.target, Hide: &no},
	}
	if q := e.telQueued(); !reflect.DeepEqual(q, want) {
		t.Fatalf("queued %+v", q)
	}
	// The result, through the admin's GET.
	if err := e.tel.queue.CompleteValue(hideID, gateway.QueueResult{RequestID: hideID, Status: "applied"}); err != nil {
		t.Fatal(err)
	}
	w := e.req("GET", "/api/admin/gateway/telemetry?request="+hideID, "", gwAdminKey)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"request":{"id":"`+hideID+`","status":"applied"}`) {
		t.Fatalf("result: %d %s", w.Code, w.Body)
	}
	if w := e.req("GET", "/api/admin/gateway/telemetry?request=abc", "", gwAdminKey); w.Code != http.StatusBadRequest {
		t.Fatalf("bad request id: %d", w.Code)
	}
	// Hiding off: nothing new is hidden, but a hide can always be undone.
	off := newGwTelEnv(t, nil)
	if code, ref, _ := post(off, off.target, `{"hidden":true}`, gwAdminKey); code != http.StatusForbidden || ref.Reason != gwReasonHidingOff {
		t.Fatalf("hide while off: %d %+v", code, ref)
	}
	if code, _, _ := post(off, off.target, `{"hidden":false}`, gwAdminKey); code != http.StatusAccepted {
		t.Fatalf("show while off: %d", code)
	}
	if q := off.telQueued(); len(q) != 1 || q[0].Hide == nil || *q[0].Hide {
		t.Fatalf("queued while off: %+v", q)
	}
	// A full queue.
	for i := 0; i < gateway.MaxQueued; i++ {
		id, _ := gateway.NewCommandID()
		if err := e.tel.queue.EnqueueValue(id, gateway.TelemetryRequest{RequestID: id, CreatedAt: 1}, gateway.MaxQueued); err != nil {
			break
		}
	}
	if w := e.req("POST", "/api/admin/gateway/telemetry/"+e.target+"/visibility", `{"hidden":true}`, gwAdminKey); w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") != "5" {
		t.Fatalf("queue full: %d %q", w.Code, w.Header().Get("Retry-After"))
	}
	// The server only queues.
	var n int
	if err := e.srv.db.conn.QueryRow(`SELECT COUNT(*) FROM gateway_telemetry_hidden`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("server wrote %d hidden row(s), %v", n, err)
	}
}

// With telemetry off the admin's endpoints are not there.
func TestGatewayTelemetry_AdminOffIsNotFound(t *testing.T) {
	e := newGwTelEnv(t, nil)
	q := channelregistry.NewQueue(t.TempDir())
	e.srv.gatewayTelemetry = newGatewayTelemetryService(newGatewayService(nil, true, q), q)
	if w := e.req("GET", "/api/admin/gateway/telemetry", "", gwAdminKey); w.Code != http.StatusNotFound {
		t.Fatalf("GET: %d", w.Code)
	}
	if w := e.req("POST", "/api/admin/gateway/telemetry/"+e.target+"/visibility", `{"hidden":false}`, gwAdminKey); w.Code != http.StatusNotFound {
		t.Fatalf("POST: %d", w.Code)
	}
}

// The client config says whether telemetry is on, so a repeater's page asks
// for its public readings only then (public/node-telemetry.js mountPublic).
func TestGatewayTelemetry_ClientConfig(t *testing.T) {
	flag := func(srv *Server) (bool, bool) {
		t.Helper()
		w := httptest.NewRecorder()
		srv.handleConfigClient(w, httptest.NewRequest("GET", "/api/config/client", nil))
		var got map[string]json.RawMessage // ad-hoc test assertion
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		raw, ok := got["gatewayTelemetry"]
		return ok, string(raw) == "true"
	}
	if present, on := flag(newGwTelEnv(t, nil).srv); !present || !on {
		t.Fatalf("telemetry on: present %v on %v", present, on)
	}
	if present, _ := flag(newGwEnv(t, nil).srv); present {
		t.Fatal("telemetry off: the flag is in the client config")
	}
}

// After BackoffAfter unanswered requests in a row the repeater is asked
// only every BackoffHours; both views say how often it is asked now.
func TestGatewayTelemetry_BackedOff(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedKey(gwTelKey)
	e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, nil, nil, nil, nil)
	// The request in flight counts once its answer window (10 min) passed.
	for _, c := range []struct {
		awaiting, misses, minutes int
		tryAgo                    int64
		backedOff                 bool
	}{
		{0, 0, 60, 3600, false}, {1, 1, 60, 3600, false}, {1, 2, 360, 3600, true}, {0, 3, 360, 60, true}, {1, 7, 360, 60, true},
		{1, 2, 60, 599, false}, {1, 2, 360, 600, true},
	} {
		if _, err := e.srv.db.conn.Exec(`UPDATE gateway_telemetry_nodes SET awaiting = ?, misses = ?, last_try_at = ?`, c.awaiting, c.misses, now-c.tryAgo); err != nil {
			t.Fatal(err)
		}
		w, got := e.get("/api/gateway/telemetry/" + e.target)
		if w.Code != http.StatusOK || got.IntervalMinutes != c.minutes || got.BackedOff != c.backedOff {
			t.Fatalf("owner, %d+%d %ds ago: %d %s", c.awaiting, c.misses, c.tryAgo, w.Code, w.Body)
		}
		w, pub := e.gwPublic(e.target)
		if w.Code != http.StatusOK || pub.IntervalMinutes != c.minutes || pub.BackedOff != c.backedOff {
			t.Fatalf("public, %d+%d %ds ago: %d %s", c.awaiting, c.misses, c.tryAgo, w.Code, w.Body)
		}
		if strings.Contains(w.Body.String(), "misses") || strings.Contains(w.Body.String(), "awaiting") || strings.Contains(w.Body.String(), "nanswered") {
			t.Fatalf("the counts are sent: %s", w.Body)
		}
	}
	// Opted out: the plain interval, never backed off.
	if _, err := e.srv.db.conn.Exec(`DELETE FROM gateway_telemetry_nodes`); err != nil {
		t.Fatal(err)
	}
	if w, got := e.get("/api/gateway/telemetry/" + e.target); got.IntervalMinutes != 60 || got.BackedOff {
		t.Fatalf("opted out: %s", w.Body)
	}
	// The operator's back-off.
	e2 := newGwTelEnv(t, func(c *gateway.Config) {
		c.Telemetry.BackoffAfter, c.Telemetry.BackoffHours, c.Telemetry.IntervalMinutes = 5, 12, 30
	})
	e2.seedNode(e2.target, accAID, gwTestObserver, now-3600, now-60, nil, nil, nil, nil)
	for _, c := range []struct{ misses, minutes int }{{4, 30}, {5, 720}} {
		if _, err := e2.srv.db.conn.Exec(`UPDATE gateway_telemetry_nodes SET misses = ?`, c.misses); err != nil {
			t.Fatal(err)
		}
		if w, pub := e2.gwPublic(e2.target); pub.IntervalMinutes != c.minutes {
			t.Fatalf("operator's back-off, %d misses: %s", c.misses, w.Body)
		}
	}
}

// --- the Scout named ------------------------------------

// seedObserverRow writes an observers row as the ingestor would; lastSeen nil
// leaves it NULL.
func (e *gwTelEnv) seedObserverRow(id string, name, lastSeen interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen) VALUES (?, ?, 'XXX', ?)`, id, name, lastSeen); err != nil {
		e.t.Fatal(err)
	}
}

// viaJSON is how a Scout reads in an answer's body.
func viaJSON(id, key, name string) string {
	b, _ := json.Marshal(GatewayTelemetryVia{ID: id, Key: key, Name: name, Hops: noHops})
	return `"via":` + string(b)
}

// The public answer names the observer the repeater is asked through, by its
// observers row, while it is collected; so does the owner's.
func TestGatewayTelemetry_ViaNamesTheScout(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
	e.seedReading(e.target, now-1000, "voltage", 1, 3.70)
	want := &GatewayTelemetryVia{ID: gwTestObserver, Key: gwTestObserver, Name: "Bench", Hops: noHops}
	w, pub := e.gwPublic(e.target)
	if w.Code != http.StatusOK || !reflect.DeepEqual(pub.Via, want) || !pub.Enabled || len(pub.Series) != 1 {
		t.Fatalf("public: %d %s", w.Code, w.Body)
	}
	if !strings.Contains(w.Body.String(), viaJSON(gwTestObserver, gwTestObserver, "Bench")) {
		t.Fatalf("public body: %s", w.Body)
	}
	w, own := e.get("/api/gateway/telemetry/" + e.target)
	if w.Code != http.StatusOK || !reflect.DeepEqual(own.Via, want) || own.Observer == nil || *own.Observer != gwTestObserver {
		t.Fatalf("owner: %d %s", w.Code, w.Body)
	}
}

// No identity rule applies to the observer. A blacklisted one, and one
// whose name has a hidden prefix (the "🚫" config.example.json ships
// included), is named all the same, to the public and to the owner, and the
// repeater's readings stay public.
func TestGatewayTelemetry_ViaIgnoresTheObserverRules(t *testing.T) {
	for name, tc := range map[string]struct {
		obsName string
		hide    func(e *gwTelEnv)
	}{
		"observer-blacklisted":        {"Bench", func(e *gwTelEnv) { e.srv.cfg.ObserverBlacklist = []string{strings.ToLower(gwTestObserver)} }},
		"node-blacklisted":            {"Bench", func(e *gwTelEnv) { e.srv.cfg.SetNodeBlacklist([]string{gwTestObserver}) }},
		"a hidden name prefix":        {"Bench", func(e *gwTelEnv) { e.srv.cfg.SetHiddenNamePrefixes([]string{"Ben"}) }},
		"hidden by its own owner's 🚫": {"🚫 Bench", func(e *gwTelEnv) { e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"}) }},
	} {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			now := e.clock.Unix()
			if _, err := e.srv.db.conn.Exec(`UPDATE observers SET name = ? WHERE id = ?`, tc.obsName, gwTestObserver); err != nil {
				t.Fatal(err)
			}
			e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
			e.seedReading(e.target, now-1000, "voltage", 1, 3.70)
			tc.hide(e)
			if !identityHidden(e.srv.cfg, gwTestObserver, tc.obsName) {
				t.Fatal("the rule does not hide the observer: the case tests nothing")
			}
			want := &GatewayTelemetryVia{ID: gwTestObserver, Key: gwTestObserver, Name: tc.obsName, Hops: noHops}
			w, pub := e.gwPublic(e.target)
			if w.Code != http.StatusOK || !reflect.DeepEqual(pub.Via, want) || !pub.Enabled || len(pub.Series) != 1 {
				t.Fatalf("public: %d %s", w.Code, w.Body)
			}
			w, own := e.get("/api/gateway/telemetry/" + e.target)
			if w.Code != http.StatusOK || !reflect.DeepEqual(own.Via, want) || !own.Public {
				t.Fatalf("owner: %d %s", w.Code, w.Body)
			}
		})
	}
}

// What the observers row holds: no name, no row, an id in lower case (the
// link's real target), and a key whose topic was seen in both cases.
func TestGatewayTelemetry_ViaFromTheObserversRow(t *testing.T) {
	type check func(t *testing.T, e *gwTelEnv, via *GatewayTelemetryVia, body string)
	for name, tc := range map[string]struct {
		key   string
		setup func(e *gwTelEnv, key string)
		check check
	}{
		"no name": {strings.Repeat("C2", 32),
			func(e *gwTelEnv, key string) { e.seedObserverRow(key, nil, nil) },
			func(t *testing.T, e *gwTelEnv, via *GatewayTelemetryVia, body string) {
				key := strings.Repeat("C2", 32)
				if !reflect.DeepEqual(via, &GatewayTelemetryVia{ID: key, Key: key, Hops: noHops}) || !strings.Contains(body, viaJSON(key, key, "")) {
					t.Fatalf("via %+v: %s", via, body)
				}
			}},
		"no observers row": {strings.Repeat("C3", 32),
			func(e *gwTelEnv, key string) {},
			func(t *testing.T, e *gwTelEnv, via *GatewayTelemetryVia, body string) {
				key := strings.Repeat("C3", 32)
				// id "" (no link) and the stored key, for the label.
				if !reflect.DeepEqual(via, &GatewayTelemetryVia{Key: key, Hops: noHops}) || !strings.Contains(body, viaJSON("", key, "")) {
					t.Fatalf("via %+v: %s", via, body)
				}
			}},
		"an id in lower case": {strings.Repeat("C4", 32),
			func(e *gwTelEnv, key string) { e.seedObserverRow(strings.ToLower(key), "Low", nil) },
			func(t *testing.T, e *gwTelEnv, via *GatewayTelemetryVia, body string) {
				key := strings.Repeat("C4", 32)
				low := strings.ToLower(key)
				if !reflect.DeepEqual(via, &GatewayTelemetryVia{ID: low, Key: key, Name: "Low", Hops: noHops}) || !strings.Contains(body, viaJSON(low, key, "Low")) {
					t.Fatalf("via %+v: %s", via, body)
				}
				// The link's target: the observer page asks GET /api/observers/{id},
				// which matches the id exactly. The id as sent finds the row; the
				// stored key in upper case does not.
				o, err := e.srv.db.GetObserverByID(via.ID)
				if err != nil || o.ID != low || o.Name == nil || *o.Name != "Low" {
					t.Fatalf("GetObserverByID(%q): %+v %v", via.ID, o, err)
				}
				if _, err := e.srv.db.GetObserverByID(via.Key); !errors.Is(err, sql.ErrNoRows) {
					t.Fatalf("GetObserverByID(the key in upper case) = %v, want no row", err)
				}
			}},
		"seen in both cases": {strings.Repeat("C5", 32),
			func(e *gwTelEnv, key string) {
				e.seedObserverRow(key, "Upper", "2026-12-01T00:00:00Z")
				e.seedObserverRow(strings.ToLower(key), "Lower", "2026-12-10T00:00:00Z")
			},
			func(t *testing.T, e *gwTelEnv, via *GatewayTelemetryVia, body string) {
				key := strings.Repeat("C5", 32)
				// The row seen last.
				if !reflect.DeepEqual(via, &GatewayTelemetryVia{ID: strings.ToLower(key), Key: key, Name: "Lower", Hops: noHops}) {
					t.Fatalf("lower seen last: via %+v", via)
				}
				if _, err := e.srv.db.conn.Exec(`UPDATE observers SET last_seen = '2026-12-12T00:00:00Z' WHERE id = ?`, key); err != nil {
					t.Fatal(err)
				}
				if _, pub := e.gwPublic(e.target); !reflect.DeepEqual(pub.Via, &GatewayTelemetryVia{ID: key, Key: key, Name: "Upper", Hops: noHops}) {
					t.Fatalf("upper seen last: via %+v", pub.Via)
				}
			}},
	} {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			now := e.clock.Unix()
			tc.setup(e, tc.key)
			e.seedNode(e.target, accAID, tc.key, now-3600, now-60, now-55, nil, nil, nil)
			e.seedReading(e.target, now-1000, "voltage", 1, 3.70)
			w, pub := e.gwPublic(e.target)
			if w.Code != http.StatusOK || !pub.Enabled {
				t.Fatalf("public: %d %s", w.Code, w.Body)
			}
			// The owner's answer carries the same.
			if _, own := e.get("/api/gateway/telemetry/" + e.target); !reflect.DeepEqual(own.Via, pub.Via) {
				t.Fatalf("owner via %+v, public %+v", own.Via, pub.Via)
			}
			tc.check(t, e, pub.Via, w.Body.String())
		})
	}
}

// Opted out: the readings stay public, with enabled false and no
// observer, since none asks it now; the owner's answer has none either.
func TestGatewayTelemetry_ViaNullAfterOptOut(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
	e.seedReading(e.target, now-1000, "voltage", 1, 3.70)
	if _, pub := e.gwPublic(e.target); pub.Via == nil {
		t.Fatal("not named before the opt-out")
	}
	// The ingestor deletes the opt-in row on an opt-out; the readings stay.
	if _, err := e.srv.db.conn.Exec(`DELETE FROM gateway_telemetry_nodes WHERE pubkey = ?`, e.target); err != nil {
		t.Fatal(err)
	}
	w, pub := e.gwPublic(e.target)
	if w.Code != http.StatusOK || pub.Enabled || pub.Via != nil || len(pub.Series) != 1 || !strings.Contains(w.Body.String(), `"via":null`) ||
		strings.Contains(w.Body.String(), gwTestObserver) || strings.Contains(w.Body.String(), "Bench") {
		t.Fatalf("public after the opt-out: %d %s", w.Code, w.Body)
	}
	w, own := e.get("/api/gateway/telemetry/" + e.target)
	if w.Code != http.StatusOK || own.Enabled || own.Via != nil || len(own.Series) != 1 || !strings.Contains(w.Body.String(), `"via":null`) {
		t.Fatalf("owner after the opt-out: %d %s", w.Code, w.Body)
	}
}

// The Scout is one read by the observers' primary key, in either case: no
// scan of the observers table (rule 0; a deterministic stand-in for timing).
func TestGatewayTelemetry_ViaReadUsesThePrimaryKey(t *testing.T) {
	e := newGwTelEnv(t, nil)
	rows, err := e.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+sqlGatewayTelemetryVia, gwTestObserver, strings.ToLower(gwTestObserver))
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	joined := strings.Join(plan, " | ")
	if !strings.Contains(joined, "SEARCH observers USING INDEX sqlite_autoindex_observers_1 (id=?)") || strings.Contains(joined, "SCAN observers") {
		t.Fatalf("plan: %s", joined)
	}
}
