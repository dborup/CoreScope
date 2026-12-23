package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/meshcore-analyzer/gateway"
)

// Node detail's telemetry field, which the side
// panel, the slide-over and the full node page read for their Telemetry
// button. True when the public would see readings in the Telemetry view:
// readings kept (a series), opted in now or not, not hidden by the
// admin, and an identity the node list shows. Only with include=advertRoutes
// and while gatewayTelemetry is on, and then one statement more.

// ndtGet is GET /api/nodes/{pk}[query], signed out (the public), with its
// code and the telemetry field: nil when the answer has none.
func (e *gwTelEnv) ndtGet(pk, query string) (int, *bool, string) {
	e.t.Helper()
	w := e.req("GET", "/api/nodes/"+pk+query, "")
	if w.Code != http.StatusOK {
		return w.Code, nil, w.Body.String()
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &top); err != nil {
		e.t.Fatal(err)
	}
	raw, ok := top["telemetry"]
	if !ok {
		return w.Code, nil, w.Body.String()
	}
	var v bool
	if err := json.Unmarshal(raw, &v); err != nil {
		e.t.Fatal(err)
	}
	return w.Code, &v, w.Body.String()
}

// ndtViewStatus is the public period GET's status for pk: 200 when the
// Telemetry view would show readings, 404 when it would not.
func (e *gwTelEnv) ndtViewStatus(pk string) int {
	e.t.Helper()
	return e.req("GET", "/api/gateway/telemetry/"+pk+"/series?range=all", "").Code
}

// The field is true exactly when the public would see readings in the
// view: for each case it agrees with the public period GET (200 ↔ true).
func TestNodeDetailTelemetry_TheField(t *testing.T) {
	for _, c := range []struct {
		name string
		seed func(e *gwTelEnv, now int64)
		want bool
	}{
		{"opted in, with readings", func(e *gwTelEnv, now int64) {
			e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
			e.seedReading(e.target, now-1000, gateway.SensorVoltage, 1, 3.7)
		}, true},
		// An opted-out repeater (no opt-in row) keeps its readings public.
		{"opted out, readings kept", func(e *gwTelEnv, now int64) {
			e.seedReading(e.target, now-1000, gateway.SensorVoltage, 1, 3.7)
		}, true},
		// Readings older than the node page's 7 days still fill the view.
		{"opted out, only old readings kept", func(e *gwTelEnv, now int64) {
			e.seedReading(e.target, now-400*86400, gateway.SensorVoltage, 1, 3.7)
		}, true},
		{"never collected", func(*gwTelEnv, int64) {}, false},
		// Opted in, but no reading yet: the view would answer 404.
		{"opted in, no reading yet", func(e *gwTelEnv, now int64) {
			e.seedNode(e.target, accAID, gwTestObserver, now-60, nil, nil, nil, nil, nil)
		}, false},
		{"hidden by the admin", func(e *gwTelEnv, now int64) {
			e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
			e.seedReading(e.target, now-1000, gateway.SensorVoltage, 1, 3.7)
			e.seedHidden(e.target)
		}, false},
		{"hidden by the admin, opted out", func(e *gwTelEnv, now int64) {
			e.seedReading(e.target, now-1000, gateway.SensorVoltage, 1, 3.7)
			e.seedHidden(e.target)
		}, false},
		{"another repeater's readings", func(e *gwTelEnv, now int64) {
			e.seedReading(pk789("2"), now-1000, gateway.SensorVoltage, 1, 3.7)
		}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			c.seed(e, e.clock.Unix())
			code, got, body := e.ndtGet(e.target, narIncludeQuery)
			if code != http.StatusOK {
				t.Fatalf("GET = %d: %s", code, body)
			}
			if c.want {
				if got == nil || !*got {
					t.Fatalf("telemetry = %v, want true: %s", got, body)
				}
			} else if got != nil {
				// omitempty: false is never sent.
				t.Fatalf("telemetry = %v, want it absent: %s", *got, body)
			}
			wantView := http.StatusNotFound
			if c.want {
				wantView = http.StatusOK
			}
			if v := e.ndtViewStatus(e.target); v != wantView {
				t.Fatalf("the view answers %d, the field says %v", v, c.want)
			}
		})
	}
}

// Every way telemetryShownPublicly hides a repeater's readings (gwTelHides:
// the admin's hide and each identity rule), and an inactive-node name with
// a hidden prefix (it counts while the nodes row has no name, as for a key
// that came back: hiddenNamesSQL): the field is absent, or node detail is
// 404 for the node itself. Its owner still sees the readings, but the field
// is the public's.
func TestNodeDetailTelemetry_HiddenIdentity(t *testing.T) {
	hides := gwTelHides()
	hides["an inactive-node name with a hidden prefix"] = func(e *gwTelEnv) {
		e.srv.cfg.SetHiddenNamePrefixes([]string{"zz-"})
		for _, q := range []string{`CREATE TABLE IF NOT EXISTS inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT)`,
			`INSERT INTO inactive_nodes (public_key, name) VALUES ('` + e.target + `', 'zz-gone')`,
			`UPDATE nodes SET name = NULL WHERE public_key = '` + e.target + `'`} {
			if _, err := e.srv.db.conn.Exec(q); err != nil {
				e.t.Fatal(err)
			}
		}
	}
	for name, hide := range hides {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			now := e.clock.Unix()
			e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
			e.seedReading(e.target, now-1000, gateway.SensorVoltage, 1, 3.7)
			if _, got, body := e.ndtGet(e.target, narIncludeQuery); got == nil || !*got {
				t.Fatalf("not shown before: %s", body)
			}
			hide(e)
			code, got, body := e.ndtGet(e.target, narIncludeQuery)
			if code != http.StatusOK && code != http.StatusNotFound {
				t.Fatalf("GET = %d: %s", code, body)
			}
			if got != nil || strings.Contains(body, `"telemetry"`) {
				t.Fatalf("%d, telemetry shown for a hidden repeater: %s", code, body)
			}
			if v := e.ndtViewStatus(e.target); v != http.StatusNotFound {
				t.Fatalf("the view answers %d for it", v)
			}
		})
	}
	// The two named stay 200, so the field itself is checked.
	for _, name := range []string{"observer-blacklisted", "an inactive-node name with a hidden prefix"} {
		e := newGwTelEnv(t, nil)
		e.seedReading(e.target, e.clock.Unix()-1000, gateway.SensorVoltage, 1, 3.7)
		hides[name](e)
		if code, got, body := e.ndtGet(e.target, narIncludeQuery); code != http.StatusOK || got != nil {
			t.Fatalf("%s: %d %s", name, code, body)
		}
	}
}

// Without include=advertRoutes, and while gatewayTelemetry is off, there is
// no field, whatever the readings.
func TestNodeDetailTelemetry_OnlyOnRequestAndWhileOn(t *testing.T) {
	e := newGwTelEnv(t, nil)
	e.seedReading(e.target, e.clock.Unix()-1000, gateway.SensorVoltage, 1, 3.7)
	if _, got, body := e.ndtGet(e.target, narIncludeQuery); got == nil || !*got {
		t.Fatalf("not shown with the opt-in: %s", body)
	}
	for _, q := range []string{"", "?include=other", "?include=advertroutes"} {
		if code, got, body := e.ndtGet(e.target, q); code != http.StatusOK || got != nil {
			t.Fatalf("%q: %d %s", q, code, body)
		}
	}
	e.tel.enabled = false
	if code, got, body := e.ndtGet(e.target, narIncludeQuery); code != http.StatusOK || got != nil {
		t.Fatalf("telemetry off: %d %s", code, body)
	}

	// Off in the config (gateway on, no gateway.telemetry): the same.
	off := newGwEnv(t, nil)
	if err := seedTelemetryReading(off.srv.db.conn, off.target, off.clock.Unix()-1000, gateway.SensorVoltage, 1, 3.7); err != nil {
		t.Fatal(err)
	}
	off.srv.db.hasGatewayTelemetryFlag.forceTrue()
	if off.srv.gatewayTelemetrySvc().enabled {
		t.Fatal("telemetry on without its config")
	}
	w := off.req("GET", "/api/nodes/"+off.target+narIncludeQuery, "")
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), `"telemetry"`) {
		t.Fatalf("off in the config: %d %s", w.Code, w.Body)
	}
}

// --- the statement count ------------------------------------------------------

// ndtStatements records every statement the node-detail counting driver
// runs, by its SQL text (this file's own driver, so no other test's count
// mixes in).
var (
	ndtStatementsMu sync.Mutex
	ndtStatements   []string
	ndtDriverOnce   sync.Once
)

type ndtDriver struct{ inner driver.Driver }

func (d ndtDriver) Open(name string) (driver.Conn, error) {
	c, err := d.inner.Open(name)
	if err != nil {
		return nil, err
	}
	return ndtConn{c}, nil
}

type ndtConn struct{ driver.Conn }

func ndtRecord(q string) {
	ndtStatementsMu.Lock()
	ndtStatements = append(ndtStatements, q)
	ndtStatementsMu.Unlock()
}

func (c ndtConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	ndtRecord(q)
	qc, ok := c.Conn.(driver.QueryerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	return qc.QueryContext(ctx, q, args)
}

func (c ndtConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	ndtRecord(q)
	ec, ok := c.Conn.(driver.ExecerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	return ec.ExecContext(ctx, q, args)
}

func (c ndtConn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	ndtRecord(q)
	if pc, ok := c.Conn.(driver.ConnPrepareContext); ok {
		return pc.PrepareContext(ctx, q)
	}
	return c.Conn.Prepare(q)
}

// ndtCounting moves e's server onto a copy of its database opened through
// the counting driver.
func ndtCounting(e *gwTelEnv) {
	e.t.Helper()
	ndtDriverOnce.Do(func() {
		tmp, err := sql.Open("sqlite", ":memory:")
		if err != nil {
			panic(err)
		}
		inner := tmp.Driver()
		tmp.Close()
		sql.Register("sqlite-counting-node-detail-telemetry", ndtDriver{inner: inner})
	})
	path := filepath.Join(e.t.TempDir(), "counting.db")
	if _, err := e.srv.db.conn.Exec(`VACUUM INTO ?`, path); err != nil {
		e.t.Fatal(err)
	}
	conn, err := sql.Open("sqlite-counting-node-detail-telemetry", path)
	if err != nil {
		e.t.Fatal(err)
	}
	conn.SetMaxOpenConns(1)
	e.t.Cleanup(func() { conn.Close() })
	e.srv.db.conn = conn
}

// ndtRun is the statements one GET /api/nodes/{pk}query runs, sorted.
func (e *gwTelEnv) ndtRun(query string, telemetryOn bool) []string {
	e.t.Helper()
	e.tel.enabled = telemetryOn
	ndtStatementsMu.Lock()
	ndtStatements = nil
	ndtStatementsMu.Unlock()
	if w := e.req("GET", "/api/nodes/"+e.target+query, ""); w.Code != http.StatusOK {
		e.t.Fatalf("%q: %d %s", query, w.Code, w.Body)
	}
	ndtStatementsMu.Lock()
	out := append([]string(nil), ndtStatements...)
	ndtStatementsMu.Unlock()
	sort.Strings(out)
	return out
}

// extra is what is in b and not in a, counted (a multiset difference).
func ndtExtra(a, b []string) []string {
	left := map[string]int{}
	for _, q := range a {
		left[q]++
	}
	var out []string
	for _, q := range b {
		if left[q] > 0 {
			left[q]--
		} else {
			out = append(out, q)
		}
	}
	return out
}

// The handler runs exactly one statement more when it computes the field
// (sqlNodeDetailTelemetry), and none otherwise: not without the opt-in, not
// for a hidden identity, not while telemetry is off. Each answer is asked
// twice first, so the advert breakdown's cache is warm in every run.
func TestNodeDetailTelemetry_OneStatementMore(t *testing.T) {
	e := newGwTelEnv(t, nil)
	e.seedReading(e.target, e.clock.Unix()-1000, gateway.SensorVoltage, 1, 3.7)
	ndtCounting(e)
	for _, c := range []struct {
		name, query string
		hide        func()
		extra       int
	}{
		{"with include=advertRoutes", narIncludeQuery, nil, 1},
		{"without it", "", nil, 0},
		{"another include", "?include=other", nil, 0},
		{"a hidden identity", narIncludeQuery, func() { e.srv.cfg.ObserverBlacklist = []string{strings.ToUpper(e.target)} }, 0},
	} {
		if c.hide != nil {
			c.hide()
		}
		for i := 0; i < 2; i++ {
			e.ndtRun(c.query, true)
			e.ndtRun(c.query, false)
		}
		off := e.ndtRun(c.query, false)
		on := e.ndtRun(c.query, true)
		off2 := e.ndtRun(c.query, false)
		on2 := e.ndtRun(c.query, true)
		if len(off) == 0 {
			t.Fatalf("%s: no statement counted: the driver is not in the path", c.name)
		}
		if fmt.Sprint(off) != fmt.Sprint(off2) || fmt.Sprint(on) != fmt.Sprint(on2) {
			t.Fatalf("%s: the runs differ: off %d/%d, on %d/%d", c.name, len(off), len(off2), len(on), len(on2))
		}
		extra := ndtExtra(off, on)
		if len(on) != len(off)+c.extra || len(extra) != c.extra || len(ndtExtra(on, off)) != 0 {
			t.Fatalf("%s: %d statements off, %d on, extra %q", c.name, len(off), len(on), extra)
		}
		if c.extra == 1 && extra[0] != sqlNodeDetailTelemetry {
			t.Fatalf("%s: the extra statement is %q", c.name, extra[0])
		}
		for _, q := range on {
			if c.extra == 0 && strings.Contains(q, "gateway_telemetry") {
				t.Fatalf("%s: read telemetry: %q", c.name, q)
			}
		}
		t.Logf("%s: %d statements while telemetry is off, %d while on", c.name, len(off), len(on))
	}
}

// The statement reads two primary keys, by seek: the series by the UNIQUE
// (pubkey, name, channel) index's prefix, the hide by its primary key;
// neither table is scanned.
func TestNodeDetailTelemetry_QueryPlan(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	for i := int64(0); i < 30; i++ {
		e.seedReading(pk789(fmt.Sprint(i%9)), now-i*3600, gateway.SensorVoltage, 1, 3.7)
		e.seedReading(pk789(fmt.Sprint(i%9)), now-i*3600, gateway.StatUptime, 0, float64(i))
	}
	e.seedHidden(pk789("3"))
	plan := strings.Join(explainPlan(t, e.srv.db.conn, sqlNodeDetailTelemetry, e.target), "\n")
	t.Logf("EXPLAIN QUERY PLAN:\n%s", plan)
	for _, w := range []string{
		"SEARCH gateway_telemetry_series USING COVERING INDEX sqlite_autoindex_gateway_telemetry_series_1 (pubkey=?)",
		"SEARCH gateway_telemetry_hidden USING COVERING INDEX sqlite_autoindex_gateway_telemetry_hidden_1 (pubkey=?)",
	} {
		if !strings.Contains(plan, w) {
			t.Fatalf("no %q in\n%s", w, plan)
		}
	}
	if strings.Contains(plan, "SCAN gateway_telemetry") {
		t.Fatalf("a scan:\n%s", plan)
	}
}
