package anomaly

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

// #1645: the opt-in median event time.

// feedArrivals runs one Normalizer over observations that arrive in the
// given order at the given arrival times, then flushes, and returns the
// events.
func feedArrivals(t *testing.T, cfg NormalizerConfig, os []Observation) []Event {
	t.Helper()
	n, err := NewNormalizer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var evs []Event
	for _, o := range os {
		r := n.Add(o)
		evs = append(evs, r.Events...)
	}
	return append(evs, n.Flush().Events...)
}

// One observer whose clock runs 10 min behind hears the packet among five
// others. Its observation arrives within the settle window.
func skewedFanout(t *testing.T) []Observation {
	t.Helper()
	var os []Observation
	for i := 0; i < 5; i++ {
		o := obs(t, "tx", fmt.Sprintf("o%d", i), at(time.Duration(i)*time.Second), RouteClassFlood, 1, 0x10, 0x99)
		o.ArrivedAt = at(time.Duration(i) * time.Second)
		os = append(os, o)
	}
	late := obs(t, "tx", "skew", at(-10*time.Minute), RouteClassFlood, 1, 0x10, 0x99)
	late.ArrivedAt = at(5 * time.Second)
	return append(os, late)
}

func TestEventTimeMedianIgnoresOneSkewedObserver1645(t *testing.T) {
	cfg := normCfg()
	evs := feedArrivals(t, cfg, skewedFanout(t))
	if len(evs) != 1 || !evs[0].Time.Equal(at(-10*time.Minute)) {
		t.Fatalf("earliest (default): want the skewed time, got %+v", evs)
	}
	cfg.EventTime = EventTimeMedian
	evs = feedArrivals(t, cfg, skewedFanout(t))
	// sorted times: -10m, 0, 1, 2, 3, 4 s; the lower median is index 2 = 1 s
	if len(evs) != 1 || !evs[0].Time.Equal(at(time.Second)) {
		t.Fatalf("median: want %v, got %+v", at(time.Second), evs)
	}
	if evs[0].Observations != 6 || evs[0].FinalAt.Before(evs[0].Time) {
		t.Fatalf("median event: %+v", evs[0])
	}
}

// An observation that arrives after the settle window is rejected as late
// and never moves the median, even when its own time is far later (a
// re-hearing 40 min on, inside normCfg's 1 h finalized horizon; after the
// horizon the caller must filter, as cmd/server's hook does).
func TestEventTimeMedianIgnoresLateObservations1645(t *testing.T) {
	cfg := normCfg()
	cfg.EventTime = EventTimeMedian
	n, err := NewNormalizer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		o := obs(t, "tx", fmt.Sprintf("o%d", i), at(time.Duration(i)*time.Second), RouteClassFlood, 1, 0x10)
		if r := n.Add(o); r.Status != ObsAccepted {
			t.Fatalf("obs %d: %v", i, r.Status)
		}
	}
	var evs []Event
	// three re-hearings 40 min later, after the settle deadline
	for i := 0; i < 3; i++ {
		o := obs(t, "tx", fmt.Sprintf("late%d", i), at(40*time.Minute+time.Duration(i)*time.Second), RouteClassFlood, 1, 0x10)
		r := n.Add(o)
		evs = append(evs, r.Events...)
		if r.Status != ObsLate {
			t.Fatalf("re-hearing %d: status %v, want late", i, r.Status)
		}
	}
	evs = append(evs, n.Flush().Events...)
	if len(evs) != 1 || !evs[0].Time.Equal(at(time.Second)) || evs[0].Observations != 3 {
		t.Fatalf("want one event at the median of the first three (1 s), got %+v", evs)
	}
}

func TestEventTimeDefaultIsEarliestAndValidated1645(t *testing.T) {
	var zero NormalizerConfig
	if zero.EventTime != EventTimeEarliest {
		t.Fatal("the zero value must be the earliest time")
	}
	cfg := normCfg()
	cfg.EventTime = EventTime(2)
	if err := cfg.Validate(); err == nil {
		t.Fatal("an unknown event time must be rejected")
	}
	for s, want := range map[string]EventTime{"earliest": EventTimeEarliest, "median": EventTimeMedian} {
		got, err := ParseEventTime(s)
		if err != nil || got != want || got.String() != s {
			t.Fatalf("ParseEventTime(%q) = %v, %v", s, got, err)
		}
	}
	if _, err := ParseEventTime("mean"); err == nil {
		t.Fatal("ParseEventTime must refuse other words")
	}
}

// The median with an even count is the lower one, so a two-observation
// transmission keeps the earlier of its two times.
func TestEventTimeMedianEvenCountIsLower1645(t *testing.T) {
	cfg := normCfg()
	cfg.EventTime = EventTimeMedian
	a := obs(t, "tx", "a", at(0), RouteClassFlood, 0)
	b := obs(t, "tx", "b", at(4*time.Second), RouteClassFlood, 0)
	evs := feedArrivals(t, cfg, []Observation{a, b})
	if len(evs) != 1 || !evs[0].Time.Equal(at(0)) {
		t.Fatalf("got %+v", evs)
	}
}

// PeriodicEvidence.ChainStart is the chain's first pulse and is not written
// to JSON, so replay reports keep their bytes.
func TestPeriodicEvidenceChainStart1645(t *testing.T) {
	rule := PeriodicRule{Name: "p", Scope: ScopeStream, MinPeriod: time.Minute, MaxPeriod: time.Hour,
		BurstGap: 15 * time.Second, JitterAbs: 10 * time.Second, JitterRel: 0.02, MaxMissing: 2, MinPulses: 8,
		HistoryLen: 32, MinCoverage: 0.6, MaxJitterFraction: 0.5, MaxChance: 0.01,
		State: StateParams{EndAfterQuiet: time.Hour}}
	d := newDet(t, Config{Periodic: []PeriodicRule{rule}})
	start := at(time.Hour)
	cs := run(t, d, series(t, "bot", start, 12, 10*time.Minute, nil, 0x42, 0x10))
	var ev *PeriodicEvidence
	for i := range cs {
		if cs[i].Periodic != nil && cs[i].To == StateSuspicious {
			ev = cs[i].Periodic
			break
		}
	}
	if ev == nil {
		t.Fatalf("no periodic signal:\n%s", describe(cs))
	}
	if !ev.ChainStart.Equal(start) {
		t.Fatalf("ChainStart %v, want the first pulse %v", ev.ChainStart, start)
	}
	b, err := json.Marshal(ev)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "ChainStart") {
		t.Fatalf("ChainStart must not be in JSON: %s", b)
	}
}
