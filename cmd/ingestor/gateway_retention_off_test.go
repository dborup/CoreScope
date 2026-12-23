package main

import (
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// While the gateway is off, what it stored keeps its retention: main starts
// it through startGatewayOrRetention, which prunes the telemetry readings
// and the audit log at once and then every hour.
func TestGatewayOffKeepsTheRetentionOfReadingsAndLog(t *testing.T) {
	r := &gwRig{t: t, store: newTestStore(t)}
	cfg := &Config{Gateway: &gateway.Config{Telemetry: &gateway.TelemetryConfig{RetentionDays: 30}}}
	if cfg.GatewayEnabled() {
		t.Fatal("the gateway is on")
	}
	now := time.Now()
	keep := now.Add(-30*24*time.Hour + time.Minute).Unix()
	drop := now.Add(-30*24*time.Hour - time.Minute).Unix()
	for _, at := range []int64{keep, drop} {
		r.seedReading(strings.Repeat("a", 64), at, "voltage", 1, 4)
	}
	seedSent(t, r.store, 3, gwAccount, gwObserver, now.Add(-31*24*time.Hour).Unix())
	seedSent(t, r.store, 2, gwAccount, gwObserver, now.Add(-29*24*time.Hour).Unix())
	stop := startGatewayOrRetention(cfg, r.store, nil)
	defer stop()
	// The first prunes run at once, each on its own goroutine.
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		readings := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings WHERE at = ?`, drop)
		logRows := r.count(`SELECT COUNT(*) FROM gateway_log`)
		if readings == 0 && logRows == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("while the gateway is off: %d readings past the retention, %d log rows (want 0 and 2)", readings, logRows)
		}
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); n != 1 {
		t.Fatalf("%d readings left, want the one inside the retention", n)
	}
}
