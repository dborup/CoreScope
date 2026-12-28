package silencetrial

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

// #1389 M1: the trial log's settings, verdicts and queue are shared by the
// ingestor (which detects and writes) and the server (which serves the log
// to an admin and queues verdicts).

func TestDefaultsAreThePlanValues1389(t *testing.T) {
	d := Defaults()
	if d.Enabled {
		t.Fatal("the trial log must be off by default")
	}
	want := Settings{MaxNormalGapMinutes: 15, GapFactor: 3, MinSilenceMinutes: 45, MaxSilenceHours: 12,
		RadiusKm: 3, WindowMinutes: 20, MinRepeaters: 3, MinSites: 2, SiteMeters: 300,
		NationalGuardPct: 20, WarmupMinutes: 120, RetentionDays: 90,
		ObserverLookbackHours: 6, ObserverKm: 10} // M2: the plan's 6 h and 10 km
	if d != want {
		t.Fatalf("Defaults() = %+v, want %+v", d, want)
	}
}

func TestNormalizeFillsZeroAndClampsOutOfRange1389(t *testing.T) {
	var logs []string
	logf := func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) }
	s := Settings{Enabled: true, GapFactor: 500, MinRepeaters: 1, RadiusKm: -2, RetentionDays: 1}
	s.Normalize(logf)
	d := Defaults()
	if !s.Enabled {
		t.Fatal("Normalize must not touch the gate")
	}
	if s.GapFactor != 20 || s.MinRepeaters != 2 || s.RetentionDays != 7 {
		t.Fatalf("clamped = %+v", s)
	}
	if s.RadiusKm != d.RadiusKm || s.WindowMinutes != d.WindowMinutes || s.SiteMeters != d.SiteMeters {
		t.Fatalf("zero or negative must take the default: %+v", s)
	}
	if len(logs) != 4 { // gapFactor, minRepeaters, radiusKm (negative), retentionDays
		t.Fatalf("want one log line per clamped value, got %d: %q", len(logs), logs)
	}
	for _, l := range logs {
		if !strings.Contains(l, "silenceGroups.") {
			t.Fatalf("log line does not name the key: %q", l)
		}
	}
}

func TestSettingsJSONHasNoPowerOrGateLeak1389(t *testing.T) {
	b, err := json.Marshal(Defaults())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(b)), "power") {
		t.Fatalf("settings must not mention power classes: %s", b)
	}
	var back Settings
	if err := json.Unmarshal(b, &back); err != nil || back != Defaults() {
		t.Fatalf("round trip = %+v, %v", back, err)
	}
}

func TestVerdicts1389(t *testing.T) {
	for _, v := range []string{VerdictNone, VerdictRealCut, VerdictFalseAlarm} {
		if !ValidVerdict(v) {
			t.Errorf("ValidVerdict(%q) = false", v)
		}
	}
	for _, v := range []string{"real", "REAL-CUT", " false-alarm", "power-cut", "unscored"} {
		if ValidVerdict(v) {
			t.Errorf("ValidVerdict(%q) = true", v)
		}
	}
}

func TestQueueDirIsNextToTheDatabase1389(t *testing.T) {
	got := QueueDir(filepath.Join("data", "meshcore.db"))
	if got != filepath.Join("data", QueueDirName) {
		t.Fatalf("QueueDir = %q", got)
	}
}

func TestCommandValidate1389(t *testing.T) {
	ok := VerdictCommand{RequestID: "0123456789abcdef", GroupID: 7, Verdict: VerdictRealCut, CreatedAt: 1}
	if err := ok.Validate(); err != nil {
		t.Fatalf("valid command refused: %v", err)
	}
	for name, c := range map[string]VerdictCommand{
		"bad id":      {RequestID: "../x", GroupID: 7, Verdict: VerdictRealCut, CreatedAt: 1},
		"no group":    {RequestID: "0123456789abcdef", GroupID: 0, Verdict: VerdictRealCut, CreatedAt: 1},
		"bad verdict": {RequestID: "0123456789abcdef", GroupID: 7, Verdict: "maybe", CreatedAt: 1},
		"no time":     {RequestID: "0123456789abcdef", GroupID: 7, Verdict: VerdictFalseAlarm},
	} {
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// #1389 M2: the two thresholds of the explanations are config values with
// ranges, like the rest (AGENTS.md rule 8).
func TestNormalizeClampsTheExplanationThresholds1389(t *testing.T) {
	var logs []string
	logf := func(f string, a ...interface{}) { logs = append(logs, fmt.Sprintf(f, a...)) }
	s := Settings{ObserverLookbackHours: 500, ObserverKm: 0.1}
	s.Normalize(logf)
	if s.ObserverLookbackHours != 72 || s.ObserverKm != 1 || len(logs) != 2 {
		t.Fatalf("clamped = %+v, logs %q", s, logs)
	}
	s = Settings{ObserverLookbackHours: -1, ObserverKm: -3}
	s.Normalize(logf)
	if s.ObserverLookbackHours != 6 || s.ObserverKm != 10 {
		t.Fatalf("negative must take the default: %+v", s)
	}
}

// #1389 M2: an explanation is stored as JSON on its entry by the ingestor
// and read back by the server; it never names a power class.
func TestExplanationRoundTrip1389(t *testing.T) {
	e := Explanation{Reasons: []string{ReasonObserverQuiet, ReasonThinCoverage}, NearbyObservers: 1, QuietOnlyMembers: 3,
		QuietObservers: []QuietObserver{{Observer: "obs-a", LastPacketAt: 1700000000000, Near: false, OnlyMembers: 3}}}
	b, err := json.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(b)), "power") {
		t.Fatalf("an explanation must not mention power classes: %s", b)
	}
	var back Explanation
	if err := json.Unmarshal(b, &back); err != nil || !back.Explained() || back.QuietObservers[0] != e.QuietObservers[0] ||
		back.QuietOnlyMembers != 3 || back.NearbyObservers != 1 || len(back.Reasons) != 2 {
		t.Fatalf("round trip = %+v, %v", back, err)
	}
	if (Explanation{CannotTell: true, QuietObservers: e.QuietObservers}).Explained() {
		t.Fatal("an entry it cannot tell about is not explained")
	}
	for _, r := range []string{ReasonNetworkWide, ReasonOnePacket, ReasonObserverQuiet, ReasonThinCoverage} {
		if !ValidReason(r) {
			t.Errorf("ValidReason(%q) = false", r)
		}
	}
	if ValidReason("power-cut") || ValidReason("") {
		t.Error("ValidReason accepts what is no reason")
	}
}
