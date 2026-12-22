package main

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

// #1455: the declarations audit is built in the background, at most one build
// per window at a time, and requests serve the last finished report with its
// age. On a small, memory-starved server one 24h scan can take longer than any
// sensible request; building it inside the request with a 20 s limit meant a
// failed build cached nothing and every visit started over.
//
// Customizer candidates (AGENTS.md rule 8): scopeAuditBuildTimeout,
// scopeAuditRequestWait, scopeAuditStaleWait and scopeAuditRetryAfter.

// scopeAuditBuildTimeout bounds one background build. It is longer than the
// old 20 s request limit, but finite: an open read transaction keeps SQLite
// from checkpointing the WAL past it.
const scopeAuditBuildTimeout = 2 * time.Minute

// scopeAuditRequestWait is how long a request without a finished report waits
// for the running build before it answers "building". A fast build (the 1h
// window, a large server) still answers in one request.
const scopeAuditRequestWait = 5 * time.Second

// scopeAuditStaleWait is the same wait when a finished report exists: a fast
// refresh still answers in one request, but a slow one never holds the old
// report back.
const scopeAuditStaleWait = 500 * time.Millisecond

// scopeAuditRetryAfter is the cool-down after a failed build: visits during
// it get the failure (or the last finished report) without a new build.
const scopeAuditRetryAfter = scopeAuditTTL

// scopeAuditRetryPoll is the Retry-After of a "building" answer.
const scopeAuditRetryPoll = 5 * time.Second

// scopeAuditSlot is the state of one window. report is only ever replaced by
// a finished build; a failed or cut-short build records failedAt/lastErr.
type scopeAuditSlot struct {
	report     *ScopeAuditResponse
	at         time.Time     // the report's window end (its generatedAt): its age counts from here
	finishedAt time.Time     // when that build finished: scopeAuditTTL counts from here, so a build slower than the TTL is not restarted at once
	done       chan struct{} // non-nil while a build runs; closed when it ends
	startedAt  time.Time
	failedAt   time.Time
	lastErr    string
}

// scopeAuditView is what one request sees, copied out under the lock.
type scopeAuditView struct {
	report    *ScopeAuditResponse
	at        time.Time
	building  bool
	startedAt time.Time
	failed    bool // the last build after the served report (or with none) failed
	lastErr   string
}

// scopeAuditBuilder holds one slot per audit window (at most three: the
// handler rejects any other window before calling serve). Memory: one kept
// report per window; see BenchmarkScopeAudit1455KeptReport.
type scopeAuditBuilder struct {
	mu    sync.Mutex
	slots map[string]*scopeAuditSlot
	wg    sync.WaitGroup
	// Test seams; zero means the production constant.
	buildTimeout time.Duration
	requestWait  time.Duration
	// buildHook, if non-nil, runs at the start of every build.
	buildHook func()
}

type scopeAuditBuildFunc func(ctx context.Context, now time.Time) (*ScopeAuditResponse, error)

// serve returns the window's state, starting a background build when the
// last report finished more than scopeAuditTTL ago (or is missing), no build is
// running and no failure is cooling down. When a build runs it waits for it
// up to requestWait, only scopeAuditStaleWait when a finished report exists,
// or until ctx ends. It never builds under the lock.
func (b *scopeAuditBuilder) serve(ctx context.Context, window string, build scopeAuditBuildFunc) scopeAuditView {
	now := time.Now()
	b.mu.Lock()
	if b.slots == nil {
		b.slots = make(map[string]*scopeAuditSlot, 3)
	}
	slot := b.slots[window]
	if slot == nil {
		slot = &scopeAuditSlot{}
		b.slots[window] = slot
	}
	fresh := slot.report != nil && now.Sub(slot.finishedAt) < scopeAuditTTL
	cooling := !slot.failedAt.IsZero() && now.Sub(slot.failedAt) < scopeAuditRetryAfter
	if !fresh && slot.done == nil && !cooling {
		b.startLocked(slot, build, now)
	}
	done, stale := slot.done, slot.report != nil
	b.mu.Unlock()
	if !fresh && done != nil {
		wait := b.requestWait
		if wait <= 0 {
			wait = scopeAuditRequestWait
		}
		if stale && wait > scopeAuditStaleWait {
			wait = scopeAuditStaleWait
		}
		timer := time.NewTimer(wait)
		select {
		case <-done:
		case <-timer.C:
		case <-ctx.Done():
		}
		timer.Stop()
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return scopeAuditView{report: slot.report, at: slot.at, building: slot.done != nil, startedAt: slot.startedAt, failed: !slot.failedAt.IsZero(), lastErr: slot.lastErr}
}

// startLocked runs one build detached from any request: it ends only at its
// own limit. now is the window end, so the report's age counts from there.
func (b *scopeAuditBuilder) startLocked(slot *scopeAuditSlot, build scopeAuditBuildFunc, now time.Time) {
	done := make(chan struct{})
	slot.done, slot.startedAt = done, now
	timeout := b.buildTimeout
	if timeout <= 0 {
		timeout = scopeAuditBuildTimeout
	}
	hook := b.buildHook
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		var report *ScopeAuditResponse
		var err error
		defer func() {
			// The build no longer runs in a request goroutine, where net/http
			// would recover a panic: record it as a failed build instead.
			if p := recover(); p != nil {
				report, err = nil, fmt.Errorf("scope audit build panicked: %v", p)
			}
			if err == nil && report == nil {
				err = errors.New("scope audit build returned no report")
			}
			b.mu.Lock()
			if err == nil {
				slot.report, slot.at, slot.finishedAt, slot.lastErr, slot.failedAt = report, now, time.Now(), "", time.Time{}
			} else {
				slot.lastErr, slot.failedAt = err.Error(), time.Now()
			}
			slot.done = nil
			close(done)
			b.mu.Unlock()
		}()
		if hook != nil {
			hook()
		}
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		report, err = build(ctx, now)
	}()
}

// waitIdle blocks until no build is running (tests).
func (b *scopeAuditBuilder) waitIdle() { b.wg.Wait() }
