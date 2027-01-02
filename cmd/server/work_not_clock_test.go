package main

import (
	"math"
	"runtime"
	"testing"
	"time"
)

// Helpers for the tests of #2027 that assert on work instead of on a fixed
// time. A fault can show up as extra allocations, as extra bytes (a copy of
// the whole store per row), as time that grows faster than the input
// (a quadratic scan that allocates nothing), or as constant time (a spin).
// No single measure sees all four, so a test picks the ones its fault
// class needs:
//
//   - workPerCall: allocations and bytes per call; the machine's load does
//     not change them.
//   - requireLinearWork: allocations or bytes at n and r*n.
//   - requireNotQuadraticTime: the test's own time at n and r*n in the same
//     run, best of several, with a limit midway (in the exponent) between
//     linear (r) and quadratic (r^2). No fixed milliseconds.
//
// A constant spin has no clock-free signal; a test that can has a reference
// measured in the same run, and one that cannot says so in its comment.

// workPerCall is the allocations and the bytes allocated by one call of f:
// the lowest of the rounds measured, each one call after a warm-up call.
// The lowest, not the mean: a call can allocate more than the code needs (a
// sync.Pool the collector emptied, or, under -race, one that drops a put at
// random, makes the next json.Encoder grow its buffer again), and so can
// anything else in the process, because the counters are the process's:
// a goroutine an earlier test left running allocates while f runs. Neither
// can make a round allocate less than f needs, so the lowest round is f's
// own cost as long as one round is clean. A fault that allocates on every
// call raises the lowest round too.
//
// One round is not enough, and neither is a fixed handful: a burst of
// another goroutine's allocations can land in every one of them, the more
// surely the longer f runs (a goroutine gets a time slice of up to 10 ms
// when f is preempted). So it measures at least calls rounds and then goes
// on until the lowest allocation count and the lowest byte count have each
// been seen in workStableRounds rounds, or workMaxRounds(calls) rounds have
// been measured. Before every round it yields, so that a goroutine that is
// already runnable runs its burst before the round, not in it. Like
// testing.AllocsPerRun it runs on one P.
func workPerCall(calls int, f func()) (allocs, bytes float64) {
	f()
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(1))
	allocs, bytes = math.Inf(1), math.Inf(1)
	allocHits, byteHits := 0, 0
	var before, after runtime.MemStats
	for i := 0; i < workMaxRounds(calls); i++ {
		if i >= calls && allocHits >= workStableRounds && byteHits >= workStableRounds {
			break
		}
		runtime.Gosched()
		runtime.ReadMemStats(&before)
		f()
		runtime.ReadMemStats(&after)
		a, b := float64(after.Mallocs-before.Mallocs), float64(after.TotalAlloc-before.TotalAlloc)
		allocs, allocHits = lowest(allocs, a, allocHits)
		bytes, byteHits = lowest(bytes, b, byteHits)
	}
	return allocs, bytes
}

// workStableRounds is how many rounds must show the lowest count before
// workPerCall believes it.
const workStableRounds = 3

// workMaxRounds is the most rounds workPerCall measures for calls: enough
// that a process that never goes quiet still ends the test.
func workMaxRounds(calls int) int { return max(10*calls, 30) }

// lowest is the lower of best and v, with how many rounds have shown it.
func lowest(best, v float64, hits int) (float64, int) {
	switch {
	case v < best:
		return v, 1
	case v == best:
		return best, hits + 1
	}
	return best, hits
}

// requireLinearWork fails when a measure (allocations or bytes per call)
// grew by more than slack*r from an input r times smaller: r for a linear
// build, r*r for a quadratic one.
func requireLinearWork(t testing.TB, what string, r, slack, small, big float64) {
	t.Helper()
	if big > small*r*slack {
		t.Errorf("%s grew %.2fx for an input %.0fx larger (%.0f -> %.0f), want about %.0fx", what, big/small, r, small, big, r)
	}
}

// bestOf is the fastest of runs calls of f after a warm-up call.
func bestOf(runs int, f func()) time.Duration {
	f()
	best := time.Duration(math.MaxInt64)
	for i := 0; i < runs; i++ {
		t0 := time.Now()
		f()
		if d := time.Since(t0); d < best {
			best = d
		}
	}
	return best
}

// timeGrowth is how much slower big is than small: the ratio of their best
// times over runs rounds. The two run alternately, so a burst of load in
// the run lands on both.
func timeGrowth(runs int, small, big func()) (ts, tb time.Duration, ratio float64) {
	small()
	big()
	ts, tb = time.Duration(math.MaxInt64), time.Duration(math.MaxInt64)
	for i := 0; i < runs; i++ {
		t0 := time.Now()
		small()
		if d := time.Since(t0); d < ts {
			ts = d
		}
		t0 = time.Now()
		big()
		if d := time.Since(t0); d < tb {
			tb = d
		}
	}
	return ts, tb, float64(tb) / float64(ts)
}

// requireNotQuadraticTime fails when big, an input r times larger than
// small's, takes more than r^1.5 times as long (best of runs, alternating):
// linear work shows r, a quadratic scan r^2, whatever the machine's speed.
// It cannot see a constant spin, nor work that is linear with a large
// factor. small must take long enough to measure.
func requireNotQuadraticTime(t testing.TB, what string, runs int, r float64, small, big func()) {
	t.Helper()
	ts, tb, ratio := timeGrowth(runs, small, big)
	t.Logf("%s: %v at n, %v at %.0fn (%.1fx; linear %.1fx, quadratic %.1fx)", what, ts, tb, r, ratio, r, r*r)
	if ts < 20*time.Microsecond {
		t.Fatalf("%s: %v at n is too short to measure; use a larger input", what, ts)
	}
	if limit := math.Pow(r, 1.5); ratio > limit {
		t.Errorf("%s: time grew %.1fx for an input %.0fx larger (%v -> %v), limit %.1fx; linear is %.1fx, quadratic %.1fx", what, ratio, r, ts, tb, limit, r, r*r)
	}
}

// The helpers themselves: a linear body passes, a quadratic one that
// allocates nothing fails the time bound, and a copy per row fails the
// bytes bound. Without these a helper that never fails would pass every
// test that uses it.
func TestWorkNotClockHelpers(t *testing.T) {
	sink := 0
	linear := func(n int) func() {
		return func() {
			for i := 0; i < n*1000; i++ {
				sink += i
			}
		}
	}
	quadratic := func(n int) func() {
		return func() {
			for i := 0; i < n; i++ {
				for j := 0; j < n; j++ {
					sink += j
				}
			}
		}
	}
	// n = 1000 and 4000: linear 4x (1M and 4M steps), quadratic 16x (1M and 16M).
	_, _, lin := timeGrowth(7, linear(1000), linear(4000))
	_, _, quad := timeGrowth(7, quadratic(1000), quadratic(4000))
	if lin > 8 {
		t.Errorf("linear body grew %.1fx for 4x the input", lin)
	}
	if quad < 10 {
		t.Errorf("quadratic body grew only %.1fx for 4x the input; the helper cannot tell it from a linear one", quad)
	}

	copyPerRow := func(n int) func() {
		rows := make([][8]int, n)
		return func() {
			for range rows {
				sink += len(append([][8]int(nil), rows...))
			}
		}
	}
	onePerRow := func(n int) func() {
		rows := make([][8]int, n)
		return func() {
			for i := range rows {
				sink += len(append([][8]int(nil), rows[i]))
			}
		}
	}
	// The inputs are small so that a round is far shorter than the 10 ms
	// after which a goroutine another test left running can preempt it and
	// allocate inside it: a clean round is then always there to be found.
	ca1, cb1 := workPerCall(5, copyPerRow(60))
	ca4, cb4 := workPerCall(5, copyPerRow(240))
	oa1, ob1 := workPerCall(5, onePerRow(60))
	oa4, ob4 := workPerCall(5, onePerRow(240))
	if !(ca4/ca1 < 4.5 && ca4/ca1 > 3.5 && oa4/oa1 < 4.5 && oa4/oa1 > 3.5) {
		t.Errorf("allocation counts of both bodies are linear: %v->%v and %v->%v", ca1, ca4, oa1, oa4)
	}
	if ob4/ob1 > 4.5 {
		t.Errorf("bytes of the one-element-per-row body grew %.1fx for 4x the input", ob4/ob1)
	}
	if cb4/cb1 < 10 {
		t.Errorf("bytes of the whole-copy-per-row body grew only %.1fx for 4x the input", cb4/cb1)
	}
	_ = sink
}
