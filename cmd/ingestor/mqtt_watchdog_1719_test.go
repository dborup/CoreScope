package main

import (
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// #1719 (PR 1635 review D1): the hang's edge in maybeBoundReconnecting was
// cut to whole seconds while the limit carries millisecond jitter. A WARN
// on the tick inside the same second as last attempt + limit, but before
// it, then stood in for the escalation, which came only with the hourly
// heartbeat. Both comparisons are in whole seconds now.
func TestMQTTStallWatchdog_HungEscalationNotHeldBackBySubSecondJitter_1719(t *testing.T) {
	base := disconnectedReconnectMultiplier * quietSourceThreshold
	const frac = 100 * time.Millisecond // every tick lands at x.1 s
	tag := ""
	for i := 0; i < 10000 && tag == ""; i++ {
		cand := fmt.Sprintf("d1-jitter-%d", i)
		if j := disconnectedEscalationGap(cand, quietSourceThreshold) - base; j > frac+100*time.Millisecond && j < time.Second {
			tag = cand
		}
	}
	if tag == "" {
		t.Fatal("precondition: no tag with a sub-second jitter above the tick fraction")
	}
	limit := disconnectedEscalationGap(tag, quietSourceThreshold)

	t0 := time.Unix(time.Now().Unix(), 0).Add(frac)
	w, open := retryingSim1571(tag, t0)
	w.s.MarkMessage(t0)
	atomic.StoreInt64(&w.s.AttemptCount, 3)
	open.Store(false)
	lastTry := t0.Add(2 * time.Minute) // one attempt, then paho hangs
	for at := t0.Add(time.Minute); !at.After(t0.Add(3 * time.Hour)); at = at.Add(time.Minute) {
		if at.Equal(lastTry) {
			atomic.AddInt64(&w.s.AttemptCount, 1)
		}
		tickStuck1571(w, at)
	}

	escalations := w.matching("ESCALATION")
	if len(escalations) == 0 {
		t.Fatalf("limit %s: no escalation in 3 h\n%s", limit, w.summary())
	}
	first := escalations[0]
	if strings.Contains(first.text, "heartbeat") || first.at.Before(lastTry.Add(limit)) || first.at.After(lastTry.Add(limit+time.Minute)) {
		t.Errorf("limit %s: the escalation must come within a tick of the limit after the last attempt (%s); got %s %q\n%s",
			limit, lastTry.Add(limit).Format("15:04:05.0"), first.at.Format("15:04:05.0"), first.text, w.summary())
	}
}
