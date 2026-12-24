package gateway

import (
	"testing"
	"time"
)

func TestTelemetryNextTurnAt(t *testing.T) {
	for name, tc := range map[string]struct {
		lastTry int64
		every   time.Duration
		want    int64
	}{
		"never asked: the next tick":  {0, time.Hour, 0},
		"an hour after the last turn": {1000, time.Hour, 4600},
		"backed off: six hours after": {1000, 6 * time.Hour, 1000 + 6*3600},
	} {
		if got := TelemetryNextTurnAt(tc.lastTry, tc.every); got != tc.want {
			t.Errorf("%s: TelemetryNextTurnAt(%d, %v) = %d, want %d", name, tc.lastTry, tc.every, got, tc.want)
		}
	}
}

func TestTelemetryFollowUpAfter(t *testing.T) {
	// Half an interval early, for the ticks' drift: a follow-up every 3 h
	// with turns every hour may follow a turn 2.5 h after its last ask.
	if got, want := TelemetryFollowUpAfter(1000, 3*time.Hour, time.Hour), int64(1000+9000); got != want {
		t.Errorf("TelemetryFollowUpAfter = %d, want %d", got, want)
	}
	if got, want := TelemetryFollowUpAfter(1000, 24*time.Hour, time.Hour), int64(1000+24*3600-1800); got != want {
		t.Errorf("TelemetryFollowUpAfter daily = %d, want %d", got, want)
	}
}

func TestTelemetryFollowUpNext(t *testing.T) {
	const h = int64(3600)
	every, interval := 3*time.Hour, time.Hour
	for name, tc := range map[string]struct {
		at, lastTry, nextTurn int64
		answered              bool
		want                  int64
	}{
		"never asked a turn: none yet":              {0, 0, 0, false, 0},
		"never asked, last turn answered: now":      {0, 10 * h, 11 * h, true, 10 * h},
		"never asked, last turn not answered: next": {0, 10 * h, 11 * h, false, 11 * h},
		// Asked at 10 h: may follow a turn from 12.5 h, so the 13 h one.
		"asked lately: the first turn it may follow": {10 * h, 11 * h, 12 * h, true, 13 * h},
		"the next turn is late enough":               {10 * h, 12 * h, 13 * h, true, 13 * h},
		"due after the last turn, answered: now":     {10 * h, 13 * h, 14 * h, true, 13 * h},
		"due after the last turn, no answer: next":   {10 * h, 13 * h, 14 * h, false, 14 * h},
		"asked after the last turn: the next it may": {11 * h, 11 * h, 12 * h, true, 14 * h},
	} {
		got := TelemetryFollowUpNext(tc.at, tc.lastTry, tc.nextTurn, tc.answered, every, interval)
		if got != tc.want {
			t.Errorf("%s: TelemetryFollowUpNext(%d, %d, %d, %v) = %d, want %d", name, tc.at, tc.lastTry, tc.nextTurn, tc.answered, got, tc.want)
		}
	}
}

// The follow-up rule the ingestor applies (followUpDue) and the estimate the
// server shows agree: whenever the estimate says "after this turn", a turn
// at that time is one the rule lets the follow-up go after.
func TestTelemetryFollowUpNextMatchesTheRule(t *testing.T) {
	every, interval := 3*time.Hour, time.Hour
	step := int64(interval / time.Second)
	for at := int64(1); at < 6*step; at += 600 {
		for lastTry := at + 1; lastTry < at+8*step; lastTry += 900 {
			next := TelemetryFollowUpNext(at, lastTry, lastTry+step, true, every, interval)
			if next < TelemetryFollowUpAfter(at, every, interval) {
				t.Fatalf("at %d lastTry %d: estimate %d is before the rule allows (%d)", at, lastTry, next, TelemetryFollowUpAfter(at, every, interval))
			}
			if next != lastTry && next-step >= TelemetryFollowUpAfter(at, every, interval) && next-step > lastTry {
				t.Fatalf("at %d lastTry %d: estimate %d skips an earlier turn the rule allows", at, lastTry, next)
			}
		}
	}
}

func TestTelemetryRunTick(t *testing.T) {
	if TelemetryRunTick != 30*time.Second {
		t.Errorf("TelemetryRunTick = %v, want 30s", TelemetryRunTick)
	}
}
