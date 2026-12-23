package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// A command whose publish found no open connection reached no broker: it
// gives its slot back, so it counts against neither the account's nor the
// instance's hour, nor the observer's spacing. The browser is told it
// failed; the log keeps the row, with no published_at.
func TestGatewayACommandThatReachedNoBrokerCountsAgainstNoLimit(t *testing.T) {
	for _, c := range []struct {
		name    string
		account string // whose earlier commands fill the hour
		limit   func(gateway.Limits) int
		reason  string
	}{
		{"the account's hour", gwAccount, func(l gateway.Limits) int { return l.AccountPerHour }, reasonAccountLimit},
		{"the instance's hour", "someone-else", func(l gateway.Limits) int { return l.InstancePerHour }, reasonInstanceCap},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newGwRig(t)
			seedSent(t, r.store, c.limit(r.runner.limits)-1, c.account, strings.Repeat("C", 64), r.clock.Add(-30*time.Minute).Unix())
			r.pub.down = true
			req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
			if res := r.send(req); res.Status != gateway.StatusPublishFailed || res.Reason != reasonSourceDown {
				t.Fatalf("not connected: %+v, want publish_failed %s", res, reasonSourceDown)
			}
			var publishedAt sql.NullInt64
			if err := r.store.db.QueryRow(`SELECT published_at FROM gateway_log WHERE id = ?`, req.RequestID).Scan(&publishedAt); err != nil {
				t.Fatal(err)
			}
			if publishedAt.Valid {
				t.Fatalf("published_at %d on a command no broker got", publishedAt.Int64)
			}
			// The last slot is still free, and the observer not busy.
			r.pub.down = false
			if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublished {
				t.Fatalf("after the failed one: %+v", res)
			}
			// And now it is taken.
			r.clock = r.clock.Add(time.Minute)
			r.observerOn(r.clock)
			if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Reason != c.reason {
				t.Fatalf("past the limit: %+v, want %s", res, c.reason)
			}
		})
	}
}

// A publish that may have reached the broker (no PUBACK in time) keeps its
// slot: the observer may still send it.
func TestGatewayAPublishTimeoutKeepsItsSlot(t *testing.T) {
	r := newGwRig(t)
	seedSent(t, r.store, r.runner.limits.AccountPerHour-1, gwAccount, strings.Repeat("C", 64), r.clock.Add(-30*time.Minute).Unix())
	r.pub.err = errPublishTimeout
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Reason != reasonPublishTimeout {
		t.Fatalf("%+v", res)
	}
	r.pub.err = nil
	r.clock = r.clock.Add(time.Minute)
	r.observerOn(r.clock)
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Reason != reasonAccountLimit {
		t.Fatalf("after a timeout: %+v, want %s", res, reasonAccountLimit)
	}
}

// So does telemetry's: its own budget does not count it either.
func TestGatewayATelemetryCommandThatReachedNoBrokerSpendsNoBudget(t *testing.T) {
	r := newGwRig(t)
	r.pub.down = true
	data, _ := json.Marshal(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f)))
	if res := r.runner.handleAs(context.Background(), data, logKindTelemetry); res.Status != gateway.StatusPublishFailed || res.Reason != reasonSourceDown {
		t.Fatalf("%+v, want publish_failed %s", res, reasonSourceDown)
	}
	since := r.clock.Add(-time.Hour).Unix()
	for _, observer := range []string{"", gwObserver} {
		if n, err := r.store.CountTelemetrySpend(context.Background(), observer, since); err != nil || n != 0 {
			t.Fatalf("telemetry spend through %q: %d %v", observer, n, err)
		}
	}
}
