package main

import (
	"context"
	"database/sql"
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dbschema"
)

// Updates through MeshView (Scout, docs/specs/gateway-downlink.md §6, §9):
// the ingestor stores a Scout's update in observers.downlink_update, the
// last observer column. The server reads it behind a self-healing flag of
// its own, since a database migrated before the column gets it after the
// log table. Only the operator and the Scout's owner may see it (§9), so
// the observer list every signed-in user gets never carries it.

// setUpdate sets the observer's downlink_update (nil for NULL).
func (e *gwEnv) setUpdate(id string, v interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`UPDATE observers SET downlink_update = ? WHERE id = ?`, v, id); err != nil {
		e.t.Fatal(err)
	}
}

func TestGatewayObserverReadsUpdateButNeverServesIt(t *testing.T) {
	e := newGwEnv(t, nil)
	e.srv.db.hasGatewayUpdateFlag.forceTrue()
	ctx := context.Background()
	for _, c := range []struct {
		v    interface{}
		want bool
	}{{1, true}, {0, false}, {nil, false}, {1, true}} {
		e.setUpdate(gwTestObserver, c.v)
		o, found, err := e.srv.db.GatewayObserver(ctx, gwTestObserver)
		if err != nil || !found || o.Update != c.want {
			t.Fatalf("downlink_update %v: %+v %v %v", c.v, o, found, err)
		}
		list, err := e.srv.db.GatewayObservers(ctx, 0)
		if err != nil || len(list) != 1 || list[0].Update != c.want {
			t.Fatalf("downlink_update %v: list %+v %v", c.v, list, err)
		}
	}
	w := e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	if w.Code != http.StatusOK {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	if !strings.Contains(w.Body.String(), gwTestObserver) || strings.Contains(w.Body.String(), "update") {
		t.Fatalf("the observer list carries update: %s", w.Body)
	}
	// Without the column every observer reads as no update.
	e.srv.db.hasGatewayUpdateFlag.v.Store(false)
	if o, found, err := e.srv.db.GatewayObserver(ctx, gwTestObserver); err != nil || !found || o.Update {
		t.Fatalf("without the flag: %+v %v %v", o, found, err)
	}
}

// TestGatewayUpdateSchemaDetection: downlink_update has a flag of its own,
// and a database without it still serves the gateway's reads.
func TestGatewayUpdateSchemaDetection(t *testing.T) {
	before := gwSchemaTestDB(t, func(rw *sql.DB) {
		if err := dbschema.EnsureGateway(rw); err != nil {
			t.Fatal(err)
		}
		if _, err := rw.Exec(`ALTER TABLE observers DROP COLUMN downlink_update`); err != nil {
			t.Fatal(err)
		}
		if _, err := rw.Exec(`INSERT INTO observers (id, name, iata, downlink_v, downlink_state, downlink_at, downlink_source, downlink_cli)
			VALUES (?, 'o', 'XXX', 1, 'off', 1, 'devauth', 1)`, gwTestObserver); err != nil {
			t.Fatal(err)
		}
	})
	if !before.hasGateway() || !before.hasGatewayCli() || before.hasGatewayUpdate() {
		t.Fatalf("before the update column: gateway %v, cli %v, update %v", before.hasGateway(), before.hasGatewayCli(), before.hasGatewayUpdate())
	}
	ctx := context.Background()
	o, found, err := before.GatewayObserver(ctx, gwTestObserver)
	if err != nil || !found || o.Update || !o.CLI || o.State != "off" {
		t.Fatalf("observer without the column: %+v %v %v", o, found, err)
	}
	if list, err := before.GatewayObservers(ctx, 0); err != nil || len(list) != 1 || list[0].Update {
		t.Fatalf("list without the column: %+v %v", list, err)
	}
	full := gwSchemaTestDB(t, func(rw *sql.DB) {
		if err := dbschema.EnsureGateway(rw); err != nil {
			t.Fatal(err)
		}
	})
	if !full.hasGatewayUpdate() {
		t.Fatal("not detected after the migration")
	}
}

// The flag means the whole update migration is in: the observer column,
// the log's started_at (added after the log's kind), its outcome (the
// last outcome column) and the partial index over the update rows, which
// the operator's reads pin. A database without any of them reads as
// without, so the operator's door answers not ready.
func TestGatewayUpdateSchemaNeedsTheUpdateLog(t *testing.T) {
	for _, drop := range []string{
		`ALTER TABLE gateway_log DROP COLUMN started_at`,
		`ALTER TABLE gateway_log DROP COLUMN outcome`,
		`DROP INDEX idx_gateway_log_update`,
	} {
		db := gwSchemaTestDB(t, func(rw *sql.DB) {
			if err := dbschema.EnsureGateway(rw); err != nil {
				t.Fatal(err)
			}
			if _, err := rw.Exec(drop); err != nil {
				t.Fatal(err)
			}
		})
		if !db.hasGateway() || db.hasGatewayUpdate() {
			t.Fatalf("after %s: gateway %v, update %v", drop, db.hasGateway(), db.hasGatewayUpdate())
		}
	}
}

// The audit log is the operator's alone (§9). The result poller sends every
// row's status change to every browser on the WebSocket, so it leaves the
// update rows out, before and after their answer; a packet command's
// results, also those logged after an update row, still go.
func TestGatewayResultPollerLeavesUpdateRowsOut(t *testing.T) {
	e := newGwEnv(t, nil)
	e.srv.db.hasGatewayUpdateFlag.forceTrue()
	c := &Client{send: make(chan []byte, 16), release: func() {}}
	e.srv.hub.Register(c)
	defer e.srv.hub.Unregister(c)
	add := func(id string, kind interface{}, status string) {
		t.Helper()
		if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route,
			payload_type, len, packet_hash, status, kind) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_log), 0, '', ?, '', ?, -1, -1, 0, '', ?, ?)`,
			id, gwTestObserver, gwTestSource, status, kind); err != nil {
			t.Fatal(err)
		}
	}
	bump := func(id, status string) {
		t.Helper()
		if _, err := e.srv.db.conn.Exec(`UPDATE gateway_log SET status = ?, seq = (SELECT MAX(seq) + 1 FROM gateway_log) WHERE id = ?`, status, id); err != nil {
			t.Fatal(err)
		}
	}
	upd, pkt, tel, later := strings.Repeat("d", 32), strings.Repeat("e", 32), strings.Repeat("f", 32), strings.Repeat("a", 32)
	p := &gatewayResultPoller{db: e.srv.db, hub: e.srv.hub}
	ctx := context.Background()
	p.poll(ctx) // starts at the newest row
	add(upd, "update", "published")
	add(pkt, nil, "published")
	add(tel, "telemetry", "published")
	bump(upd, "started")
	p.poll(ctx)
	var got []string
	for len(c.send) > 0 {
		got = append(got, string(<-c.send))
	}
	want := []string{
		`{"type":"downlink_result","data":{"id":"` + pkt + `","status":"published"}}`,
		`{"type":"downlink_result","data":{"id":"` + tel + `","status":"published"}}`,
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("broadcast\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	bump(upd, "dropped")
	add(later, nil, "published")
	p.poll(ctx)
	if len(c.send) != 1 {
		t.Fatalf("%d messages, want the later packet's alone", len(c.send))
	}
	if m := string(<-c.send); !strings.Contains(m, later) || strings.Contains(m, upd) {
		t.Fatalf("after the update's answer: %s", m)
	}
	if rows, err := e.srv.db.GatewayResultsSince(ctx, 0, 100); err != nil || len(rows) != 3 {
		t.Fatalf("results %+v (%v), want the three packet rows", rows, err)
	}
}

// A database from before the update log has no update rows, and the
// result stream reads it without the kind filter, also when its log table
// is older than kind.
func TestGatewayResultsWithoutTheUpdateLog(t *testing.T) {
	db := gwSchemaTestDB(t, func(rw *sql.DB) {
		for _, c := range []string{"downlink_v", "downlink_state", "downlink_budget_ms", "downlink_left_ms", "downlink_at", "downlink_source"} {
			if _, err := rw.Exec(`ALTER TABLE observers ADD COLUMN ` + c + ` TEXT`); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := rw.Exec(`CREATE TABLE gateway_log (id TEXT PRIMARY KEY, seq INTEGER, status TEXT, reason TEXT)`); err != nil {
			t.Fatal(err)
		}
		if _, err := rw.Exec(`INSERT INTO gateway_log (id, seq, status) VALUES ('x', 1, 'sent')`); err != nil {
			t.Fatal(err)
		}
	})
	if !db.hasGateway() || db.hasGatewayUpdate() {
		t.Fatalf("gateway %v, update %v", db.hasGateway(), db.hasGatewayUpdate())
	}
	rows, err := db.GatewayResultsSince(context.Background(), 0, 10)
	if err != nil || len(rows) != 1 || rows[0].ID != "x" {
		t.Fatalf("results %+v (%v)", rows, err)
	}
}
