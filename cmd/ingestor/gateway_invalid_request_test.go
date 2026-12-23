package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/gateway"
)

// A queue file that parses but does not validate is refused as
// bad_request and logged like any other refusal, with the fields it has
// (the spec exempts only a file that does not parse). Its id is the row's
// key, and every row's id is a command id: a request whose id is not one
// is refused without a row, as a file that does not parse is.
func TestGatewayAnInvalidRequestIsLogged(t *testing.T) {
	r := newGwRig(t)
	handle := func(v interface{}) gateway.QueueResult {
		t.Helper()
		data, ok := v.([]byte)
		if !ok {
			var err error
			if data, err = json.Marshal(v); err != nil {
				t.Fatal(err)
			}
		}
		res := r.runner.handle(context.Background(), data)
		if res.Status != gateway.StatusRefused || res.Reason != reasonBadRequest {
			t.Fatalf("%+v, want refused %s", res, reasonBadRequest)
		}
		return res
	}
	type row struct {
		account, observer, target, source, status, reason string
		publishedAt                                       sql.NullInt64
	}
	read := func(id string) row {
		t.Helper()
		var w row
		var reason sql.NullString
		if err := r.store.db.QueryRow(`SELECT account_id, observer, target, source, status, reason, published_at
			FROM gateway_log WHERE id = ?`, id).Scan(&w.account, &w.observer, &w.target, &w.source, &w.status, &reason, &w.publishedAt); err != nil {
			t.Fatalf("log row %s: %v", id, err)
		}
		w.reason = reason.String
		return w
	}

	// The observer in lower case: Validate wants it upper case.
	lower := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	lower.Observer = strings.ToLower(gwObserver)
	handle(lower)
	if got, want := read(lower.RequestID), (row{gwAccount, lower.Observer, gwTarget, gwSource, gateway.StatusRefused, reasonBadRequest, sql.NullInt64{}}); got != want {
		t.Fatalf("row %+v, want %+v", got, want)
	}
	// Fields it does not have are logged empty.
	empty := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	empty.AccountID, empty.Source = "", ""
	handle(empty)
	if got := read(empty.RequestID); got.account != "" || got.source != "" || got.status != gateway.StatusRefused || got.reason != reasonBadRequest {
		t.Fatalf("row %+v", got)
	}

	// No row without a command id, nor for a file that does not parse.
	noID := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	noID.RequestID = "not-a-command-id"
	handle(noID)
	handle([]byte(`{"requestId":`))
	if n := r.count(`SELECT COUNT(*) FROM gateway_log`); n != 2 {
		t.Fatalf("%d log rows, want the 2 with a command id", n)
	}
}
