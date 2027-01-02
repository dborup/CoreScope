package gateway

import (
	"strings"
	"testing"
	"time"
)

func TestTelemetryGate(t *testing.T) {
	on := func(keys ...string) func(path ...string) bool {
		return func(path ...string) bool {
			p := strings.Join(path, ".")
			for _, k := range keys {
				if k == p {
					return true
				}
			}
			return false
		}
	}
	for name, tc := range map[string]struct {
		cfg  *Config
		keys []string
		want bool
	}{
		"nil":                     {nil, nil, false},
		"no telemetry block":      {&Config{}, []string{"gateway.enabled"}, false},
		"gateway off":             {&Config{Telemetry: &TelemetryConfig{}}, []string{"gateway.telemetry.enabled"}, false},
		"telemetry off":           {&Config{Telemetry: &TelemetryConfig{}}, []string{"gateway.enabled"}, false},
		"both on":                 {&Config{Telemetry: &TelemetryConfig{}}, []string{"gateway.enabled", "gateway.telemetry.enabled"}, true},
		"a key in the wrong case": {&Config{Telemetry: &TelemetryConfig{}}, []string{"gateway.enabled", "gateway.telemetry.Enabled"}, false},
	} {
		// The JSON value is ignored: only the exact key, through ApplyGates.
		if tc.cfg != nil && tc.cfg.Telemetry != nil {
			yes := true
			tc.cfg.Telemetry.Enabled = &yes
		}
		tc.cfg.ApplyGates(on(tc.keys...))
		if got := tc.cfg.TelemetryRequested(); got != tc.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}

func TestTelemetryDurations(t *testing.T) {
	const day = 24 * time.Hour
	for _, tc := range []struct {
		minutes, days int
		every, keep   time.Duration
	}{
		// The default retention is 3650 days, was 30.
		{0, 0, time.Hour, 3650 * day},
		{5, 7, 15 * time.Minute, 7 * day},
		{15, 3650, 15 * time.Minute, 3650 * day},
		// Above 3650 is 3650 (was the default, 30); the interval keeps
		// "outside its bounds is the default".
		{120, 3651, 2 * time.Hour, 3650 * day},
		// A larger value is 3650 too.
		{60, 4000, time.Hour, 3650 * day},
		// Below 1 is the default, now 3650 (was 30).
		{7*24*60 + 1, -1, time.Hour, 3650 * day},
		// The bounds themselves are kept as given.
		{60, 1, time.Hour, day},
	} {
		c := &Config{Telemetry: &TelemetryConfig{IntervalMinutes: tc.minutes, RetentionDays: tc.days}}
		if got := c.TelemetryInterval(); got != tc.every {
			t.Errorf("interval %d: %v", tc.minutes, got)
		}
		if got := c.TelemetryRetention(); got != tc.keep {
			t.Errorf("retention %d: %v", tc.days, got)
		}
	}
	// A nil config keeps readings for the new default, 3650 days.
	var nilCfg *Config
	if nilCfg.TelemetryInterval() != time.Hour || nilCfg.TelemetryRetention() != 3650*day {
		t.Fatal("nil config defaults")
	}
	if DefaultTelemetryRetentionDays != 3650 || MaxTelemetryRetentionDays != 3650 {
		t.Fatalf("default %d, max %d", DefaultTelemetryRetentionDays, MaxTelemetryRetentionDays)
	}
}

// A retention above the most is cut to it, and the ingestor warns
// about that once at start; a value below 1 is the default, not a cut.
func TestTelemetryRetentionClamped(t *testing.T) {
	for _, tc := range []struct {
		days int
		want bool
	}{
		{3651, true}, {4000, true},
		{3650, false}, {1, false}, {0, false}, {-1, false},
	} {
		c := &Config{Telemetry: &TelemetryConfig{RetentionDays: tc.days}}
		if got := c.TelemetryRetentionClamped(); got != tc.want {
			t.Errorf("%d days: clamped %v", tc.days, got)
		}
	}
	var nilCfg *Config
	if nilCfg.TelemetryRetentionClamped() || (&Config{}).TelemetryRetentionClamped() {
		t.Fatal("a config without telemetry reads as clamped")
	}
}

func TestTelemetryRequestValidate(t *testing.T) {
	target := strings.Repeat("ab", 32)
	observer := strings.Repeat("CD", 32)
	good := TelemetryRequest{RequestID: strings.Repeat("0", 31) + "1", CreatedAt: 1, AccountID: "a", Target: target, Observer: observer, On: true}
	if good.Validate() != nil {
		t.Fatal("a good opt-in refused")
	}
	off := TelemetryRequest{RequestID: good.RequestID, CreatedAt: 1, AccountID: "a", Target: target}
	if off.Validate() != nil {
		t.Fatal("a good opt-out refused")
	}
	for name, mod := range map[string]func(*TelemetryRequest){
		"bad id":                   func(r *TelemetryRequest) { r.RequestID = "x" },
		"no time":                  func(r *TelemetryRequest) { r.CreatedAt = 0 },
		"no account":               func(r *TelemetryRequest) { r.AccountID = "" },
		"upper target":             func(r *TelemetryRequest) { r.Target = strings.ToUpper(target) },
		"short target":             func(r *TelemetryRequest) { r.Target = target[:62] },
		"lower observer":           func(r *TelemetryRequest) { r.Observer = strings.ToLower(observer) },
		"on without an observer":   func(r *TelemetryRequest) { r.Observer = "" },
		"off with an observer":     func(r *TelemetryRequest) { r.On = false },
		"observer not hex":         func(r *TelemetryRequest) { r.Observer = strings.Repeat("ZZ", 32) },
		"target with a stray char": func(r *TelemetryRequest) { r.Target = target[:63] + "g" },
	} {
		r := good
		mod(&r)
		if r.Validate() == nil {
			t.Errorf("%s: taken", name)
		}
	}
	if got := TelemetryQueueDir("/data/meshcore.db"); got != "/data/"+TelemetryQueueDirName {
		t.Fatalf("queue dir %s", got)
	}
}

func TestTelemetryVisibilityRequestValidate(t *testing.T) {
	target := strings.Repeat("ab", 32)
	yes, no := true, false
	hide := TelemetryRequest{RequestID: strings.Repeat("0", 31) + "2", CreatedAt: 1, Target: target, Hide: &yes}
	if hide.Validate() != nil {
		t.Fatal("a good hide refused")
	}
	show := hide
	show.Hide = &no
	if show.Validate() != nil {
		t.Fatal("a good show refused")
	}
	for name, mod := range map[string]func(*TelemetryRequest){
		"with an account":  func(r *TelemetryRequest) { r.AccountID = "a" },
		"with an observer": func(r *TelemetryRequest) { r.Observer = strings.Repeat("CD", 32) },
		"with on":          func(r *TelemetryRequest) { r.On = true },
		"bad id":           func(r *TelemetryRequest) { r.RequestID = "x" },
		"no time":          func(r *TelemetryRequest) { r.CreatedAt = 0 },
		"upper target":     func(r *TelemetryRequest) { r.Target = strings.ToUpper(target) },
	} {
		r := hide
		mod(&r)
		if r.Validate() == nil {
			t.Errorf("%s: taken", name)
		}
	}
}

func TestTelemetryLimits(t *testing.T) {
	var nilCfg *Config
	want := TelemetryLimits{InstancePerHour: 200, ObserverPerHour: 20, BackoffAfter: 3, BackoffInterval: 6 * time.Hour, SwitchInterval: 24 * time.Hour,
		SharedPerHour: 10}
	if got := nilCfg.TelemetryLimits(); got != want {
		t.Fatalf("nil config %+v", got)
	}
	if got := (&Config{}).TelemetryLimits(); got != want {
		t.Fatalf("no telemetry block %+v", got)
	}
	for _, tc := range []struct {
		in   TelemetryConfig
		want TelemetryLimits
	}{
		{TelemetryConfig{InstancePerHour: 50, ObserverPerHour: 5, BackoffAfter: 1, BackoffHours: 24, SwitchHours: 1},
			TelemetryLimits{InstancePerHour: 50, ObserverPerHour: 5, BackoffAfter: 1, BackoffInterval: 24 * time.Hour, SwitchInterval: time.Hour, SharedPerHour: 10}},
		{TelemetryConfig{InstancePerHour: 10000, ObserverPerHour: 600, BackoffAfter: 100, BackoffHours: 168, SwitchHours: 168},
			TelemetryLimits{InstancePerHour: 10000, ObserverPerHour: 600, BackoffAfter: 100, BackoffInterval: 168 * time.Hour, SwitchInterval: 168 * time.Hour,
				SharedPerHour: 10}},
		{TelemetryConfig{InstancePerHour: 10001, ObserverPerHour: 601, BackoffAfter: 101, BackoffHours: 169, SwitchHours: 169}, want},
		{TelemetryConfig{InstancePerHour: -1, ObserverPerHour: -1, BackoffAfter: -1, BackoffHours: -1, SwitchHours: -1}, want},
	} {
		in := tc.in
		if got := (&Config{Telemetry: &in}).TelemetryLimits(); got != tc.want {
			t.Errorf("%+v: %+v", tc.in, got)
		}
	}
	// The back-off never asks more often than the interval does.
	c := &Config{Telemetry: &TelemetryConfig{IntervalMinutes: 12 * 60, BackoffHours: 6}}
	if got := c.TelemetryLimits().BackoffInterval; got != 12*time.Hour {
		t.Fatalf("back-off under the interval: %v", got)
	}
}

func TestTelemetryAdminCanHide(t *testing.T) {
	var nilCfg *Config
	if nilCfg.TelemetryAdminCanHide() || (&Config{}).TelemetryAdminCanHide() || (&Config{Telemetry: &TelemetryConfig{}}).TelemetryAdminCanHide() {
		t.Fatal("hiding on by default")
	}
	if !(&Config{Telemetry: &TelemetryConfig{AdminCanHide: true}}).TelemetryAdminCanHide() {
		t.Fatal("adminCanHide ignored")
	}
}

func TestTelemetryEvery(t *testing.T) {
	var nilCfg *Config
	for _, c := range []struct {
		cfg        *Config
		unanswered int
		every      time.Duration
		backedOff  bool
	}{
		{nilCfg, 0, time.Hour, false},
		{nilCfg, 2, time.Hour, false},
		{nilCfg, 3, 6 * time.Hour, true},
		{nilCfg, 50, 6 * time.Hour, true},
		{&Config{Telemetry: &TelemetryConfig{BackoffAfter: 1, BackoffHours: 2}}, 1, 2 * time.Hour, true},
		{&Config{Telemetry: &TelemetryConfig{BackoffAfter: 1, BackoffHours: 2}}, 0, time.Hour, false},
		// The back-off is never shorter than the interval.
		{&Config{Telemetry: &TelemetryConfig{IntervalMinutes: 600, BackoffHours: 2}}, 3, 10 * time.Hour, true},
	} {
		every, backedOff := c.cfg.TelemetryEvery(c.unanswered)
		if every != c.every || backedOff != c.backedOff {
			t.Fatalf("%+v, %d unanswered: %v %v", c.cfg, c.unanswered, every, backedOff)
		}
	}
}

// The ingestor takes an answer stored after a request went out as that
// request's: an earlier request's tag must have expired by then.
// One rule for the end of the answer window, used by the ingestor (an
// answer is taken, a PATH is due) and the server (back-off, switch): over
// at the window, so a request is never unanswered and answered at once.
func TestTelemetryAnswerOver(t *testing.T) {
	w := int64(TelemetryAnswerWindow / time.Second)
	for _, c := range []struct {
		after int64
		want  bool
	}{{0, false}, {w - 1, false}, {w, true}, {w + 1, true}} {
		if got := TelemetryAnswerOver(1000, 1000+c.after); got != c.want {
			t.Errorf("%d s after the request: over %v, want %v", c.after, got, c.want)
		}
	}
}

func TestTelemetryAnswerWindowIsShorterThanAnyInterval(t *testing.T) {
	if TelemetryAnswerWindow >= time.Duration(MinTelemetryIntervalMinutes)*time.Minute {
		t.Fatalf("answer window %v, shortest interval %d min", TelemetryAnswerWindow, MinTelemetryIntervalMinutes)
	}
}

// Status is asked along with the sensors unless gateway.telemetry.status
// is false.
func TestTelemetryStatus(t *testing.T) {
	no, yes := false, true
	for name, tc := range map[string]struct {
		cfg  *Config
		want bool
	}{
		"nil":                {nil, true},
		"no telemetry block": {&Config{}, true},
		"not set":            {&Config{Telemetry: &TelemetryConfig{}}, true},
		"true":               {&Config{Telemetry: &TelemetryConfig{Status: &yes}}, true},
		"false":              {&Config{Telemetry: &TelemetryConfig{Status: &no}}, false},
	} {
		if got := tc.cfg.TelemetryStatus(); got != tc.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}

// With the status on, the sensors are asked every gateway.telemetry.
// sensorsHours: 3 unless set, at most a week.
func TestTelemetrySensorsEvery(t *testing.T) {
	for name, tc := range map[string]struct {
		cfg  *Config
		want time.Duration
	}{
		"nil":      {nil, 3 * time.Hour},
		"not set":  {&Config{Telemetry: &TelemetryConfig{}}, 3 * time.Hour},
		"1":        {&Config{Telemetry: &TelemetryConfig{SensorsHours: 1}}, time.Hour},
		"6":        {&Config{Telemetry: &TelemetryConfig{SensorsHours: 6}}, 6 * time.Hour},
		"a week":   {&Config{Telemetry: &TelemetryConfig{SensorsHours: 168}}, 168 * time.Hour},
		"past":     {&Config{Telemetry: &TelemetryConfig{SensorsHours: 169}}, 3 * time.Hour},
		"negative": {&Config{Telemetry: &TelemetryConfig{SensorsHours: -2}}, 3 * time.Hour},
	} {
		if got := tc.cfg.TelemetrySensorsEvery(); got != tc.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}

// The firmware version and the neighbours are asked every gateway.telemetry.
// dailyHours: 24 unless set, at most a week.
func TestTelemetryDailyEvery(t *testing.T) {
	for name, tc := range map[string]struct {
		cfg  *Config
		want time.Duration
	}{
		"nil":      {nil, 24 * time.Hour},
		"not set":  {&Config{Telemetry: &TelemetryConfig{}}, 24 * time.Hour},
		"1":        {&Config{Telemetry: &TelemetryConfig{DailyHours: 1}}, time.Hour},
		"12":       {&Config{Telemetry: &TelemetryConfig{DailyHours: 12}}, 12 * time.Hour},
		"a week":   {&Config{Telemetry: &TelemetryConfig{DailyHours: 168}}, 168 * time.Hour},
		"past":     {&Config{Telemetry: &TelemetryConfig{DailyHours: 169}}, 24 * time.Hour},
		"negative": {&Config{Telemetry: &TelemetryConfig{DailyHours: -2}}, 24 * time.Hour},
	} {
		if got := tc.cfg.TelemetryDailyEvery(); got != tc.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}
