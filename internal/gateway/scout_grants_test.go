package gateway

import (
	"reflect"
	"strings"
	"testing"
	"time"
)

// Telemetry through another owner's Scout: the one rule for whether a row
// may be asked, in its check order, and what the two entries (the
// server's set handler and the ingestor's apply) make of an owner's pick.

// Each line of the check-order table, with every later line's condition
// also true, so only the order can give the answer: the first line that
// fits decides.
func TestScoutAccessCheckOrder(t *testing.T) {
	all := ScoutAccess{Closed: true, Owns: true, Sharing: false, ScoutOwned: false, Grant: GrantApproved}
	cases := []struct {
		line   string
		a      ScoutAccess
		runs   bool
		reason string
	}{
		{"the gateway closed to the row's account, before ownership", all, false, ReasonGatewayClosed},
		{"the row's account owns the Scout, before sharing", ScoutAccess{Owns: true, Sharing: false, ScoutOwned: false}, true, ""},
		{"sharing off, before the Scout's owner", ScoutAccess{Sharing: false, ScoutOwned: false, Grant: GrantApproved}, false, ReasonSharingOff},
		{"no verified owner, before the pair", ScoutAccess{Sharing: true, ScoutOwned: false, Grant: GrantApproved}, false, ReasonObserverNotOwned},
		{"approved", ScoutAccess{Sharing: true, ScoutOwned: true, Grant: GrantApproved}, true, ""},
		{"requested", ScoutAccess{Sharing: true, ScoutOwned: true, Grant: GrantRequested}, false, ReasonAwaitingApproval},
		{"declined", ScoutAccess{Sharing: true, ScoutOwned: true, Grant: GrantDeclined}, false, ReasonNotApproved},
		{"stopped", ScoutAccess{Sharing: true, ScoutOwned: true, Grant: GrantStopped}, false, ReasonScoutClosed},
		{"no pair", ScoutAccess{Sharing: true, ScoutOwned: true}, false, ReasonObserverNotOwned},
		{"a state the table does not know", ScoutAccess{Sharing: true, ScoutOwned: true, Grant: "maybe"}, false, ReasonObserverNotOwned},
	}
	for _, c := range cases {
		runs, reason := c.a.Runs()
		if runs != c.runs || reason != c.reason {
			t.Errorf("%s: runs %v %q, want %v %q", c.line, runs, reason, c.runs, c.reason)
		}
		if runs && reason != "" {
			t.Errorf("%s: runs with a reason %q", c.line, reason)
		}
	}
}

// Nothing a site admin has enters the rule: access comes only from
// ownership and approval. Its inputs are exactly these five.
func TestScoutAccessHasNoSiteAdminInput(t *testing.T) {
	typ := reflect.TypeOf(ScoutAccess{})
	var names []string
	for i := 0; i < typ.NumField(); i++ {
		names = append(names, typ.Field(i).Name)
	}
	if got := strings.Join(names, " "); got != "Closed Owns Sharing ScoutOwned Grant" {
		t.Fatalf("ScoutAccess reads %s", got)
	}
}

const day = int64(24 * time.Hour / time.Second)

// another is a pick of another owner's Scout that has a verified owner,
// with sharing on: the request path, unless the test changes it.
func another(grant string) ScoutChoice {
	return ScoutChoice{ScoutAccess: ScoutAccess{Sharing: true, ScoutOwned: true, Grant: grant}, Now: 1_800_000_000}
}

// The two entries choose among runs, request and refused by the table;
// the 30 days and the 20 requests bound only a new request.
func TestScoutChoiceDecide(t *testing.T) {
	now := int64(1_800_000_000)
	cases := []struct {
		name   string
		c      ScoutChoice
		entry  Entry
		reason string
	}{
		{"own Scout", ScoutChoice{ScoutAccess: ScoutAccess{Owns: true}}, EntryRuns, ""},
		{"own Scout, hidden: apply's observer checks refuse it, not the rule", ScoutChoice{ScoutAccess: ScoutAccess{Owns: true}, Hidden: true}, EntryRuns, ""},
		{"own Scout, gateway closed", ScoutChoice{ScoutAccess: ScoutAccess{Owns: true, Closed: true}}, EntryRefused, ReasonGatewayClosed},
		{"approved", another(GrantApproved), EntryRuns, ""},
		{"approved, at the request limit", func() ScoutChoice { c := another(GrantApproved); c.OpenRequests = 99; return c }(), EntryRuns, ""},
		{"no pair: a request", another(""), EntryRequest, ""},
		{"requested again: the same request", another(GrantRequested), EntryRequest, ""},
		{"requested again at the limit: still the same one", func() ScoutChoice {
			c := another(GrantRequested)
			c.OpenRequests = MaxOpenGrantRequests
			return c
		}(), EntryRequest, ""},
		{"sharing off", func() ScoutChoice { c := another(""); c.Sharing = false; return c }(), EntryRefused, ReasonSharingOff},
		{"no verified owner", func() ScoutChoice { c := another(""); c.ScoutOwned = false; return c }(), EntryRefused, ReasonObserverNotOwned},
		{"the gateway closed", func() ScoutChoice { c := another(""); c.Closed = true; return c }(), EntryRefused, ReasonGatewayClosed},
		{"hidden Scout", func() ScoutChoice { c := another(""); c.Hidden = true; return c }(), EntryRefused, ReasonObserverUnavailable},
		// The same answer with or without an owner: a hidden Scout never
		// tells whether an account linked it.
		{"hidden Scout, no owner", func() ScoutChoice { c := another(""); c.Hidden = true; c.ScoutOwned = false; return c }(), EntryRefused, ReasonObserverUnavailable},
		{"hidden Scout, no owner, approved before", func() ScoutChoice {
			c := another(GrantApproved)
			c.Hidden = true
			c.ScoutOwned = false
			return c
		}(), EntryRefused, ReasonObserverUnavailable},
		{"hidden Scout, declined a second short of 30 days", func() ScoutChoice {
			c := another(GrantDeclined)
			c.Hidden = true
			c.DecidedAt = now - 30*day + 1
			return c
		}(), EntryRefused, ReasonObserverUnavailable},
		{"hidden Scout, approved: the rule lets it run", func() ScoutChoice { c := another(GrantApproved); c.Hidden = true; return c }(), EntryRuns, ""},
		{"one under the limit", func() ScoutChoice { c := another(""); c.OpenRequests = MaxOpenGrantRequests - 1; return c }(), EntryRequest, ""},
		{"at the limit", func() ScoutChoice { c := another(""); c.OpenRequests = MaxOpenGrantRequests; return c }(), EntryRefused, ReasonRequestLimit},
		{"declined a second short of 30 days", func() ScoutChoice {
			c := another(GrantDeclined)
			c.DecidedAt = now - 30*day + 1
			return c
		}(), EntryRefused, ReasonNotApproved},
		{"declined 30 days ago", func() ScoutChoice { c := another(GrantDeclined); c.DecidedAt = now - 30*day; return c }(), EntryRequest, ""},
		{"stopped a second short of 30 days", func() ScoutChoice {
			c := another(GrantStopped)
			c.DecidedAt = now - 30*day + 1
			return c
		}(), EntryRefused, ReasonScoutClosed},
		{"stopped 30 days ago", func() ScoutChoice { c := another(GrantStopped); c.DecidedAt = now - 30*day; return c }(), EntryRequest, ""},
		{"stopped 30 days ago, at the limit", func() ScoutChoice {
			c := another(GrantStopped)
			c.DecidedAt = now - 30*day
			c.OpenRequests = MaxOpenGrantRequests
			return c
		}(), EntryRefused, ReasonRequestLimit},
	}
	for _, c := range cases {
		entry, reason := c.c.Decide()
		if entry != c.entry || reason != c.reason {
			t.Errorf("%s: %v %q, want %v %q", c.name, entry, reason, c.entry, c.reason)
		}
	}
}

// An automatic switch only ever runs: every case that would ask is
// refused with the table's reason instead.
func TestScoutChoiceAutoNeverRequests(t *testing.T) {
	now := int64(1_800_000_000)
	for _, c := range []struct {
		grant     string
		decidedAt int64
		reason    string
	}{
		{"", 0, ReasonObserverNotOwned},
		{GrantRequested, 0, ReasonAwaitingApproval},
		{GrantDeclined, now - 40*day, ReasonNotApproved},
		{GrantStopped, now - 40*day, ReasonScoutClosed},
	} {
		ch := another(c.grant)
		ch.DecidedAt, ch.Auto = c.decidedAt, true
		if entry, reason := ch.Decide(); entry != EntryRefused || reason != c.reason {
			t.Errorf("auto, pair %q: %v %q, want refused %q", c.grant, entry, reason, c.reason)
		}
	}
	ch := another(GrantApproved)
	ch.Auto = true
	if entry, _ := ch.Decide(); entry != EntryRuns {
		t.Errorf("auto, approved: %v", entry)
	}
}

// The limits are the plan's constants.
func TestScoutGrantLimits(t *testing.T) {
	if GrantAskAgainAfter != 30*24*time.Hour || MaxOpenGrantRequests != 20 {
		t.Fatalf("ask again after %v, at most %d open", GrantAskAgainAfter, MaxOpenGrantRequests)
	}
}

// ValidGrantAction knows the three decisions only.
func TestValidGrantAction(t *testing.T) {
	for _, a := range []string{GrantApprove, GrantDecline, GrantStop} {
		if !ValidGrantAction(a) {
			t.Errorf("%s refused", a)
		}
	}
	for _, a := range []string{"", "Approve", "approved", "request", "delete"} {
		if ValidGrantAction(a) {
			t.Errorf("%q taken", a)
		}
	}
}

// A Scout owner's decision is a queue file of its own kind: the Scout,
// the repeater, the account and the decision, nothing of an opt-in.
func TestTelemetryRequestGrantValidate(t *testing.T) {
	valid := func() TelemetryRequest {
		return TelemetryRequest{RequestID: "5d1f0c2b9a8e47f3b6c4d2e1f0a9b8c7", CreatedAt: 1796385600000, AccountID: "acct1",
			Target: targetKey, Observer: obsKey, Grant: GrantApprove}
	}
	for _, a := range []string{GrantApprove, GrantDecline, GrantStop} {
		r := valid()
		r.Grant = a
		if err := r.Validate(); err != nil {
			t.Errorf("%s refused: %v", a, err)
		}
	}
	yes, no := true, false
	for name, mutate := range map[string]func(*TelemetryRequest){
		"unknown decision":   func(r *TelemetryRequest) { r.Grant = "approved" },
		"no account":         func(r *TelemetryRequest) { r.AccountID = "" },
		"no Scout":           func(r *TelemetryRequest) { r.Observer = "" },
		"lower-case Scout":   func(r *TelemetryRequest) { r.Observer = strings.ToLower(r.Observer) },
		"upper-case target":  func(r *TelemetryRequest) { r.Target = strings.ToUpper(r.Target) },
		"with on":            func(r *TelemetryRequest) { r.On = true },
		"with a hop":         func(r *TelemetryRequest) { r.Hop = "abcd" },
		"with hide":          func(r *TelemetryRequest) { r.Hide = &yes },
		"with own":           func(r *TelemetryRequest) { r.Own = true },
		"with the switch":    func(r *TelemetryRequest) { r.AutoSwitch = &no },
		"with an auto route": func(r *TelemetryRequest) { r.Auto = &TelemetrySwitch{FromObserver: obsKey} },
	} {
		r := valid()
		mutate(&r)
		if r.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// gateway.telemetry.sharedScouts is on unless set to false.
func TestTelemetrySharedScouts(t *testing.T) {
	off, on := false, true
	for _, c := range []struct {
		cfg  *Config
		want bool
	}{
		{nil, true},
		{&Config{}, true},
		{&Config{Telemetry: &TelemetryConfig{}}, true},
		{&Config{Telemetry: &TelemetryConfig{SharedScouts: &on}}, true},
		{&Config{Telemetry: &TelemetryConfig{SharedScouts: &off}}, false},
	} {
		if got := c.cfg.TelemetrySharedScouts(); got != c.want {
			t.Errorf("%+v: %v, want %v", c.cfg, got, c.want)
		}
	}
}

// A Scout owner's decision, from each state: approve from any (again on
// an approved pair, which makes it the approver's), decline only what is
// requested, stop only what is approved; nothing from no pair.
func TestGrantDecision(t *testing.T) {
	all := []string{"", GrantRequested, GrantApproved, GrantDeclined, GrantStopped, "maybe"}
	want := map[string]map[string]string{
		GrantApprove: {GrantRequested: GrantApproved, GrantApproved: GrantApproved, GrantDeclined: GrantApproved, GrantStopped: GrantApproved},
		GrantDecline: {GrantRequested: GrantDeclined},
		GrantStop:    {GrantApproved: GrantStopped},
		"request":    {},
	}
	for action, fits := range want {
		for _, from := range all {
			to, ok := GrantDecision(action, from)
			if w, fit := fits[from]; ok != fit || to != w {
				t.Errorf("%s from %q: %q %v, want %q %v", action, from, to, ok, w, fit)
			}
		}
	}
}
