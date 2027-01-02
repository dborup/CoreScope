package main

import (
	"context"
	"database/sql"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The automatic switch of route. A repeater whose owner
// turned it on and whose route stopped answering is switched to the best
// other route the routes call offers now. The server only reads the
// database and queues the switch; the ingestor checks it again and applies
// it (the read/write split).

const (
	// telemetrySwitchEvery is how often the server looks for such rows.
	telemetrySwitchEvery = 10 * time.Minute
	// telemetrySwitchMaxRows bounds the rows one pass reads. The next pass
	// reads on after the last key read (telemetrySwitchCursor), so rows
	// that stay due without another route never keep later ones out.
	telemetrySwitchMaxRows = 200
)

// telemetrySwitchCursor is where the next pass reads on from: the last key
// a full pass read, or "" to start over.
type telemetrySwitchCursor struct {
	mu    sync.Mutex
	after string
	max   int // rows a pass reads; telemetrySwitchMaxRows but in tests
}

// telemetrySwitchRow is a row the switch may be due for.
type telemetrySwitchRow struct {
	target, account, observer, hop string
	awaiting, misses               int
	lastTryAt                      *int64
}

// sqlTelemetrySwitchDue reads the rows with the switch on, at least
// backoffAfter requests unanswered (the one in flight counted as sent), and
// neither a switch nor the owner's pick of the route (enabled_at, set by
// each on) within switchHours, by key from after the key given. The table
// has a row per collected repeater, so it is read whole.
const sqlTelemetrySwitchDue = `SELECT pubkey, account_id, observer, COALESCE(hop, ''), awaiting, misses, last_try_at
	FROM gateway_telemetry_nodes
	WHERE auto_switch = 1 AND awaiting + misses >= ? AND MAX(COALESCE(switched_at, 0), enabled_at) <= ? AND pubkey > ?
	ORDER BY pubkey LIMIT ?`

func (db *DB) telemetrySwitchDue(ctx context.Context, minUnanswered int, switchedBefore int64, after string, max int) ([]telemetrySwitchRow, error) {
	rows, err := db.conn.QueryContext(ctx, sqlTelemetrySwitchDue, minUnanswered, switchedBefore, after, max)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []telemetrySwitchRow
	for rows.Next() {
		var r telemetrySwitchRow
		var lastTry sql.NullInt64
		if err := rows.Scan(&r.target, &r.account, &r.observer, &r.hop, &r.awaiting, &r.misses, &lastTry); err != nil {
			return nil, err
		}
		r.lastTryAt = nullInt64Ptr(lastTry)
		out = append(out, r)
	}
	return out, rows.Err()
}

// startTelemetrySwitch runs a pass every interval until stop is called,
// once ready says the data a switch is chosen from is loaded: a switch
// chosen from a store still loading would take a lesser route and keep it
// for switchHours.
func (s *Server) startTelemetrySwitch(interval time.Duration, ready func() bool) (stop func()) {
	return runEvery(interval, func(ctx context.Context) { s.telemetrySwitchTick(ctx, ready) })
}

// telemetrySwitchTick is one tick of the job: a pass, once ready.
func (s *Server) telemetrySwitchTick(ctx context.Context, ready func() bool) {
	if !ready() {
		return
	}
	if n, err := s.telemetrySwitchPass(ctx); err != nil {
		log.Printf("[gateway] telemetry route switch: %v", err)
	} else if n > 0 {
		log.Printf("[gateway] telemetry route switch: %d queued", n)
	}
}

// telemetrySwitchPass queues a switch for each row it is due for, and
// returns how many it queued. A row whose owner may no longer turn
// telemetry on, or with no other route, is left as it is.
func (s *Server) telemetrySwitchPass(ctx context.Context) (int, error) {
	t := s.gatewayTelemetrySvc()
	if !t.enabled || t.queue == nil || !s.db.hasGatewayTelemetry() {
		return 0, nil
	}
	g := t.gw
	now := g.now()
	l := g.cfg.TelemetryLimits()
	c := &t.switchCursor
	c.mu.Lock()
	defer c.mu.Unlock()
	rows, err := s.db.telemetrySwitchDue(ctx, l.BackoffAfter, now.Add(-l.SwitchInterval).Unix(), c.after, c.max)
	if err != nil {
		return 0, err
	}
	c.after = ""
	if len(rows) == c.max {
		c.after = rows[len(rows)-1].target
	}
	queued := 0
	for _, row := range rows {
		// The request in flight counts once its answer window passed, as
		// for the back-off the page shows (every).
		if t.unanswered(row.awaiting, row.misses, row.lastTryAt) < l.BackoffAfter {
			continue
		}
		req, ok, err := s.telemetrySwitchFor(ctx, g, row, now)
		if err != nil {
			return queued, err
		}
		if !ok {
			continue
		}
		if err := t.queue.EnqueueValue(req.RequestID, req, gateway.MaxQueued); err != nil {
			return queued, err
		}
		queued++
	}
	return queued, nil
}

// telemetrySwitchFor is the switch for row: to the first route
// gatewayRoutes offers that is not the row's and goes through an observer
// whose node the account owns, or another owner's Scout the shared rule
// lets the row run through (switchScouts), after the checks the owner's
// own opt-in has (the gateway open to the account, a verified owner, a
// repeater). ok is false when there is none.
func (s *Server) telemetrySwitchFor(ctx context.Context, g *gatewayService, row telemetrySwitchRow, now time.Time) (gateway.TelemetryRequest, bool, error) {
	var none gateway.TelemetryRequest
	if closed, err := s.gatewayClosedTo(ctx, g, row.account); err != nil || closed {
		return none, false, err
	}
	a := s.accountsSvc()
	if owns, err := a.ownsNode(ctx, row.account, row.target, true); err != nil || !owns {
		return none, false, err
	}
	if repeater, err := a.isRepeater(ctx, row.target); err != nil || !repeater {
		return none, false, err
	}
	// Only to an observer whose node the account owns, or a Scout whose
	// owners approved the repeater: a Scout is closed to other accounts
	// otherwise (§9), and a switch never asks.
	scouts, err := s.switchScouts(ctx, row, now)
	if err != nil {
		return none, false, err
	}
	routes, err := s.gatewayRoutes(ctx, g, row.target, gatewayScouts{own: scouts}, now)
	if err != nil {
		return none, false, err
	}
	for _, r := range routes {
		hop := r.chain()
		observer := gateway.NormalizeKey(r.Observer)
		if observer == "" || (strings.EqualFold(observer, row.observer) && hop == row.hop) {
			continue
		}
		id, err := gateway.NewCommandID()
		if err != nil {
			return none, false, err
		}
		req := gateway.TelemetryRequest{RequestID: id, CreatedAt: now.UnixMilli(), AccountID: row.account, Target: row.target,
			Observer: observer, On: true, Hop: hop,
			Auto: &gateway.TelemetrySwitch{FromObserver: strings.ToUpper(row.observer), FromHop: row.hop}}
		if err := req.Validate(); err != nil {
			return none, false, err
		}
		return req, true, nil
	}
	return none, false, nil
}

// loadSettled reports whether the data a switch is chosen from has
// stopped growing at start-up: the store's start-up load has ended (the
// hot window and the background fill), and the background init behind
// /api/healthz (the neighbour graph's first build) is done. A load marked
// failed counts as ended: nothing more is loaded after it on any path,
// and the coverage gate also marks a store whose memory cap is below its
// database, which would otherwise keep the job off for good.
func (s *Server) loadSettled() bool {
	if s.store == nil || readiness.Load() == 0 {
		return false
	}
	select {
	case <-s.store.StartupLoadDone():
		return true
	default:
		return false
	}
}

// runEvery calls fn now and then every interval until stop is called; stop
// waits for a call in progress.
func runEvery(interval time.Duration, fn func(context.Context)) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(interval)
		defer t.Stop()
		for {
			fn(ctx)
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}
