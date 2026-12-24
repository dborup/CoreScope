package gateway

import (
	"encoding/json"
	"testing"
	"time"
)

// What became of an update the Scout answered started (contract §6, §9):
// the outcome is read from the Scout's next statuses, or from one more
// result for the same id. The two times it needs are the operator's.

// gateway.updates.confirmMinutes: how long a new build counts as updated,
// not confirmed, from the first status with it. 1 to 60, default 12.
func TestUpdateConfirm(t *testing.T) {
	var nilCfg *Config
	if got := nilCfg.UpdateConfirm(); got != 12*time.Minute {
		t.Errorf("nil config: %v", got)
	}
	for js, want := range map[string]time.Duration{
		`{}`: 12 * time.Minute, `{"updates":{}}`: 12 * time.Minute,
		`{"updates":{"confirmMinutes":1}}`:  time.Minute,
		`{"updates":{"confirmMinutes":20}}`: 20 * time.Minute,
		`{"updates":{"confirmMinutes":60}}`: time.Hour,
		`{"updates":{"confirmMinutes":0}}`:  12 * time.Minute,
		`{"updates":{"confirmMinutes":-5}}`: 12 * time.Minute,
		`{"updates":{"confirmMinutes":61}}`: 12 * time.Minute,
	} {
		var c Config
		if err := json.Unmarshal([]byte(js), &c); err != nil {
			t.Fatalf("%s: %v", js, err)
		}
		if got := c.UpdateConfirm(); got != want {
			t.Errorf("%s: %v, want %v", js, got, want)
		}
	}
}

// gateway.updates.noNewVersionMinutes: an update with no outcome this
// long after its started is "no new version seen". 15 to 60, default 30.
func TestUpdateNoNewVersion(t *testing.T) {
	var nilCfg *Config
	if got := nilCfg.UpdateNoNewVersion(); got != 30*time.Minute {
		t.Errorf("nil config: %v", got)
	}
	for js, want := range map[string]time.Duration{
		`{}`: 30 * time.Minute, `{"updates":{}}`: 30 * time.Minute,
		`{"updates":{"noNewVersionMinutes":15}}`: 15 * time.Minute,
		`{"updates":{"noNewVersionMinutes":45}}`: 45 * time.Minute,
		`{"updates":{"noNewVersionMinutes":60}}`: time.Hour,
		`{"updates":{"noNewVersionMinutes":14}}`: 30 * time.Minute,
		`{"updates":{"noNewVersionMinutes":0}}`:  30 * time.Minute,
		`{"updates":{"noNewVersionMinutes":61}}`: 30 * time.Minute,
	} {
		var c Config
		if err := json.Unmarshal([]byte(js), &c); err != nil {
			t.Fatalf("%s: %v", js, err)
		}
		if got := c.UpdateNoNewVersion(); got != want {
			t.Errorf("%s: %v, want %v", js, got, want)
		}
	}
}

// The defaults fit the Scout's own times (§5): a new build it does not
// keep is given up 10 minutes after it starts, and one that never reaches
// its loop is restarted by its own timer at 12, so the confirm window is
// at least 12 minutes. The deadline leaves room for that restart after the
// download, and every time that holds a Scout ends within the shortest
// per-Scout limit (an hour), so the limit takes over from it.
func TestUpdateOutcomeTimes(t *testing.T) {
	var c *Config
	if c.UpdateConfirm() < 12*time.Minute {
		t.Fatalf("confirm window %v is shorter than the Scout's 12-minute timer", c.UpdateConfirm())
	}
	if c.UpdateNoNewVersion() <= c.UpdateConfirm() || c.UpdateNoNewVersion() < 2*12*time.Minute {
		t.Fatalf("deadline %v leaves no room for a download and the 12-minute timer", c.UpdateNoNewVersion())
	}
	if MaxUpdateNoNewVersionMinutes*time.Minute > time.Hour {
		t.Fatalf("the longest deadline outlasts the shortest per-Scout limit")
	}
	if UpdateAnswerWindow <= CommandTTL || UpdateAnswerWindow >= MinUpdateNoNewVersionMinutes*time.Minute {
		t.Fatalf("answer window %v, command ttl %v", UpdateAnswerWindow, CommandTTL)
	}
	// A status from before the Scout took its connections down comes at
	// most the broker's 10 s after started (§5); the grace covers it.
	if UpdateStatusGrace < 30*time.Second || UpdateStatusGrace >= MinUpdateNoNewVersionMinutes*time.Minute {
		t.Fatalf("status grace %v", UpdateStatusGrace)
	}
}

// The outcome names are stored in gateway_log.outcome and read by the
// operator's page: they must not change.
func TestUpdateOutcomeNames(t *testing.T) {
	for got, want := range map[string]string{
		OutcomeUnconfirmed:  "unconfirmed",
		OutcomeUpdated:      "updated",
		OutcomeNotUpdated:   "not_updated",
		OutcomeRolledBack:   "rolled_back",
		OutcomeNoNewVersion: "no_new_version",
		OutcomeFailed:       StatusFailed,
		OutcomeDropped:      StatusDropped,
	} {
		if got != want {
			t.Errorf("outcome %q, want %q", got, want)
		}
	}
}
