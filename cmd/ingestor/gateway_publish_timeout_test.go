package main

import (
	"errors"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// No PUBACK in time is not a failed publish: the broker may have the
// command, and the observer may send it. The log says publish_timeout, and
// the telemetry runner treats the request as sent: its answer is taken,
// and the try counts.

func TestGatewayMissingPubackIsLoggedAsUnknownDelivery(t *testing.T) {
	r := newGwRig(t)
	r.pub.err = errPublishTimeout
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	res := r.send(req)
	if res.Status != gateway.StatusPublishFailed || res.Reason != reasonPublishTimeout {
		t.Fatalf("result %+v, want publish_failed with publish_timeout", res)
	}
	if status, reason, _ := r.logRow(req.RequestID); status != gateway.StatusPublishFailed || reason != reasonPublishTimeout {
		t.Fatalf("log %q %q", status, reason)
	}
	// Any other publish error is still a plain failure (past the observer's
	// spacing).
	r.clock = r.clock.Add(time.Minute)
	r.observerOn(r.clock)
	r.pub.err = errors.New("broker gone")
	req = r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	if res := r.send(req); res.Status != gateway.StatusPublishFailed || res.Reason != reasonPublish {
		t.Fatalf("result %+v, want publish_failed", res)
	}
}

func TestTelemetryAnAnswerAfterAMissingPubackIsTaken(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.pub.err = errPublishTimeout
	r.tick(0)
	tag := r.sentTag()
	lastTry, _, _, _, lastErr := r.node()
	if lastTry == nil || *lastTry != r.clock.Unix() || lastErr != nil {
		t.Fatalf("last try %v, last error %v: want the try counted, no error", optInt(lastTry), optStr(lastErr))
	}
	if awaiting, _ := r.backoff(); awaiting != 1 {
		t.Fatalf("awaiting %d: the request is not awaited", awaiting)
	}
	r.clock = r.clock.Add(4 * time.Second)
	r.tr.Observe(r.answer(false, tag, lpp))
	if got := r.readings(); len(got) != 2 {
		t.Fatalf("readings %v: the answer was dropped", got)
	}
	if _, lastOK, _, _, _ := r.node(); lastOK == nil || *lastOK != r.clock.Unix() {
		t.Fatalf("last ok %v", optInt(lastOK))
	}
}

func TestTelemetryAFollowUpAfterAMissingPubackIsTaken(t *testing.T) {
	r := newStatusRig(t)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.pub.err = errPublishTimeout
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 2 || r.sentType() != gateway.ReqTypeGetTelemetry {
		t.Fatalf("published %d, the second is not GET_TELEMETRY_DATA", len(r.pub.calls()))
	}
	if at := r.sensorsAt(); at == nil || *at != r.clock.Unix() {
		t.Fatalf("sensors_at %v", at)
	}
	if _, _, _, _, lastErr := r.node(); lastErr != nil {
		t.Fatalf("last error %q", *lastErr)
	}
	r.clock = r.clock.Add(4 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))
	if got := r.readings(); got["voltage/1"] != 4.12 {
		t.Fatalf("readings %v: the sensors' answer was dropped", got)
	}
}

func TestTelemetryAPathAfterAMissingPubackCountsAsSent(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	tag := uint32(r.clock.Unix())
	r.clock = r.clock.Add(4 * time.Second)
	r.tr.Observe(r.answer(true, tag, lpp))
	r.pub.err = errPublishTimeout
	r.tick(0)
	if _, ptype, _, _ := r.lastTX(); ptype != gateway.PayloadPath {
		t.Fatalf("type %d, want the PATH", ptype)
	}
	_, _, _, pathAt, lastErr := r.node()
	if pathAt == nil || *pathAt != r.clock.Unix() || lastErr != nil {
		t.Fatalf("path at %v, last error %v: want it sent, no error", optInt(pathAt), optStr(lastErr))
	}
}

// A day's first ask that may have gone out may be asked once more, as one
// that was published.
func TestTelemetryADailyAskAfterAMissingPubackMayBeAskedAgain(t *testing.T) {
	r := newDailyRig(t)
	r.tick(0)
	r.tr.Observe(r.answer(false, r.sentTag(), stats(10_000, 100, 1000, 5000, 800, -112)))
	r.tick(30 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))
	r.pub.err = errPublishTimeout
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 3 || r.sentType() != gateway.ReqTypeGetOwnerInfo {
		t.Fatalf("published %d, the third is not GET_OWNER_INFO", len(r.pub.calls()))
	}
	var retry int
	if err := r.store.db.QueryRow(`SELECT owner_retry FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&retry); err != nil {
		t.Fatal(err)
	}
	if retry != 1 {
		t.Fatalf("owner_retry %d: the first ask may be asked once more", retry)
	}
}
