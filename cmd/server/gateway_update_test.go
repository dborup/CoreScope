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
