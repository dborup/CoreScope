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
// age. #1469: the transport view's scans (per window and region) use the same
// builder, with a bound on kept scans and on builds running at once. On a small, memory-starved server one 24h scan can take longer than any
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

// scopeAuditSlot is the state of one key. report is only ever replaced by
// a finished build; a failed or cut-short build records failedAt/lastErr.
type scopeAuditSlot[T any] struct {
	report     *T
	at         time.Time     // the report's window end (its generatedAt): its age counts from here
	finishedAt time.Time     // when that build finished: scopeAuditTTL counts from here, so a build slower than the TTL is not restarted at once
	done       chan struct{} // non-nil while a build runs; closed when it ends
	startedAt  time.Time
	failedAt   time.Time
	lastErr    string
	usedAt     time.Time // last request: the least recently used idle slot is evicted first
}

// scopeAuditView is what one request sees, copied out under the lock.
type scopeAuditView[T any] struct {
	report    *T
	at        time.Time
	building  bool
	queued    bool // no report and no build: every build slot is busy, nothing was started
	startedAt time.Time
	failed    bool // the last build after the served report (or with none) failed
	lastErr   string
}

// scopeAuditBuilder holds one slot per key, at most maxSlots. The handlers
// validate their parameters before calling serve, so only valid keys get a
// slot. Memory: one kept report per slot; see BenchmarkScopeAudit1455KeptReport.
type scopeAuditBuilder[T any] struct {
	mu      sync.Mutex
	slots   map[string]*scopeAuditSlot[T]
	running int
	wg      sync.WaitGroup
	// maxSlots bounds the kept reports (zero: scopeAuditCacheDefaultMax, the
	// three windows). A new key evicts the least recently used slot without a
	// running build; a running build is never evicted.
	maxSlots int
	// maxBuilds bounds the builds running at once (zero: only maxSlots does).
	// A key that cannot start a build is answered queued, without a slot.
	maxBuilds int
	// Test seams; zero means the production constant.
	buildTimeout time.Duration
	requestWait  time.Duration
	// buildHook, if non-nil, runs at the start of every build.
	buildHook func()
}

type scopeAuditBuildFunc[T any] func(ctx context.Context, now time.Time) (*T, error)

// serve returns the key's state, starting a background build when the
// last report finished more than scopeAuditTTL ago (or is missing), no build is
// running, no failure is cooling down and maxBuilds allows one more. When a
// build runs it waits for it up to requestWait, only scopeAuditStaleWait when a
// finished report exists, or until ctx ends. It never builds under the lock.
func (b *scopeAuditBuilder[T]) serve(ctx context.Context, key string, build scopeAuditBuildFunc[T]) scopeAuditView[T] {
	now := time.Now()
	b.mu.Lock()
	slot := b.slots[key]
	if slot == nil {
		if !b.canStartLocked() || !b.makeRoomLocked() {
			b.mu.Unlock()
			return scopeAuditView[T]{queued: true}
		}
		if b.slots == nil {
			b.slots = make(map[string]*scopeAuditSlot[T], b.slotLimit())
		}
		slot = &scopeAuditSlot[T]{}
		b.slots[key] = slot
	}
	slot.usedAt = now
	fresh := slot.report != nil && now.Sub(slot.finishedAt) < scopeAuditTTL
	cooling := !slot.failedAt.IsZero() && now.Sub(slot.failedAt) < scopeAuditRetryAfter
	// queued: a build is due but maxBuilds are running, so none was started.
	queued := !fresh && slot.done == nil && !cooling && !b.canStartLocked()
	if !fresh && slot.done == nil && !cooling && !queued {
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
	return scopeAuditView[T]{report: slot.report, at: slot.at, building: slot.done != nil, startedAt: slot.startedAt, failed: !slot.failedAt.IsZero(), lastErr: slot.lastErr,
		queued: queued && slot.report == nil && slot.done == nil}
}

// has reports whether key holds a slot. #1521: a handler checks a new key
// against data it reads from the database only before the key takes a slot,
// so requests for kept keys pay nothing for the check.
func (b *scopeAuditBuilder[T]) has(key string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.slots[key]
	return ok
}

func (b *scopeAuditBuilder[T]) slotLimit() int {
	if b.maxSlots > 0 {
		return b.maxSlots
	}
	return scopeAuditCacheDefaultMax
}

func (b *scopeAuditBuilder[T]) canStartLocked() bool {
	return b.maxBuilds <= 0 || b.running < b.maxBuilds
}

// makeRoomLocked frees a slot for a new key when all are taken: an evicted
// slot is the least recently used one without a running build. It reports
// false when every slot has a running build.
func (b *scopeAuditBuilder[T]) makeRoomLocked() bool {
	if len(b.slots) < b.slotLimit() {
		return true
	}
	victim := ""
	for k, s := range b.slots {
		if s.done == nil && (victim == "" || s.usedAt.Before(b.slots[victim].usedAt)) {
			victim = k
		}
	}
	if victim == "" {
		return false
	}
	delete(b.slots, victim)
	return true
}

// startLocked runs one build detached from any request: it ends only at its
// own limit. now is the window end, so the report's age counts from there.
func (b *scopeAuditBuilder[T]) startLocked(slot *scopeAuditSlot[T], build scopeAuditBuildFunc[T], now time.Time) {
	done := make(chan struct{})
	slot.done, slot.startedAt = done, now
	b.running++
	timeout := b.buildTimeout
	if timeout <= 0 {
		timeout = scopeAuditBuildTimeout
	}
	hook := b.buildHook
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		var report *T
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
			b.running--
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
func (b *scopeAuditBuilder[T]) waitIdle() { b.wg.Wait() }
