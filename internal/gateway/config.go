package gateway

import (
	"strings"
	"time"
)

// Config is the "gateway" block in config.json, read by the server and the
// ingestor. The gateway is off unless gateway.enabled is true and accounts
// are on as well. Zero, negative or out-of-bound values fall back to the
// defaults (contract §9).
type Config struct {
	// Enabled is read from the exact key gateway.enabled only (ApplyGates).
	Enabled *bool `json:"enabled,omitempty"`
	// AllowCli lets TXT_MSG (CLI) through, and only from the admin console's
	// own listener: it has no effect while no console is configured (§9).
	AllowCli bool `json:"allowCli,omitempty"`
	// AdminConsole is the admin console's own listener (phase 2, D2c).
	AdminConsole *AdminConsoleConfig `json:"adminConsole,omitempty"`
	// Sources names the mqttSources whose broker carries downlink. A command
	// goes out through the source the observer last reported downlink on.
	Sources []string `json:"sources,omitempty"`
	// AllowCompanions, when it names anything, closes the gateway to every
	// account that has none of these companions: to those accounts it looks
	// off. It lets a test instance keep the gateway to its own owner. Unset
	// or empty, every account may use it as §9 describes.
	AllowCompanions []string `json:"allowCompanions,omitempty"`
	// SiteAdminAccounts names the accounts (their ids) of the site's
	// admins: their Ping and Guest status may go to any repeater, through
	// any Scout with downlink on, theirs or not. Never CLI, and through the
	// main site only; the audit log marks such a send. Unset or empty: no
	// site admin (§9, Q10).
	SiteAdminAccounts []string `json:"siteAdminAccounts,omitempty"`

	AccountPerHour       int `json:"accountPerHour,omitempty"`
	AccountBurst         int `json:"accountBurst,omitempty"`
	CliPerHour           int `json:"cliPerHour,omitempty"`
	FloodLoginMinutes    int `json:"floodLoginMinutes,omitempty"`
	InstancePerHour      int `json:"instancePerHour,omitempty"`
	ObserverSpacingSecs  int `json:"observerSpacingSeconds,omitempty"`
	ObserverFreshMinutes int `json:"observerFreshMinutes,omitempty"`
	LogDays              int `json:"logDays,omitempty"`
	// AdminKeysMax bounds the phase 2 admin keys the ingestor keeps per
	// account and node.
	AdminKeysMax int `json:"adminKeysMax,omitempty"`
	// The admin console's two times (§11), resolved by Console: how long an
	// unlocked key stays unlocked without a command, and how long after the
	// last setperm the access list is read again.
	AdminIdleMinutes  int `json:"adminIdleMinutes,omitempty"`
	RemoveWaitSeconds int `json:"removeWaitSeconds,omitempty"`
	// MaxHops is the most hops a route through repeaters in between may
	// have on this instance: 0
	// (only direct) to MaxRouteHops, default 1. A pointer, since 0 is a
	// value of its own.
	MaxHops *int `json:"maxHops,omitempty"`
	// OwnRouteNeedsEvidence (default false): the owner's own
	// route is taken only when each of its links has evidence, as an
	// offered route's have. Off, each hop must still pass the checks of M.
	// The server checks it when the route is set; the ingestor has no Heard
	// By to check it with.
	OwnRouteNeedsEvidence bool `json:"ownRouteNeedsEvidence,omitempty"`

	// Telemetry is background telemetry, off unless the gateway is
	// on and gateway.telemetry.enabled is true as well.
	Telemetry *TelemetryConfig `json:"telemetry,omitempty"`

	// Updates is updates through MeshView (Scout), off unless the gateway
	// is on and gateway.updates.enabled is true as well.
	Updates *UpdatesConfig `json:"updates,omitempty"`
}

// UpdatesConfig is gateway.updates: asking a Scout to update itself (§9).
type UpdatesConfig struct {
	// Enabled is read from the exact key gateway.updates.enabled only.
	Enabled *bool `json:"enabled,omitempty"`
	// PerScoutHours: at most one update a Scout answered started in this
	// many hours, 1 to MaxUpdatePerScoutHours, default 6. An answer that
	// started nothing does not count.
	PerScoutHours int `json:"perScoutHours,omitempty"`
	// ConfirmMinutes: a new build counts as updated, not confirmed, for
	// this many minutes from the first status with it, then as updated.
	// 1 to MaxUpdateConfirmMinutes, default 12 (UpdateConfirm).
	ConfirmMinutes int `json:"confirmMinutes,omitempty"`
	// NoNewVersionMinutes: an update with no outcome this many minutes
	// after the Scout answered started is "no new version seen".
	// MinUpdateNoNewVersionMinutes to MaxUpdateNoNewVersionMinutes,
	// default 30 (UpdateNoNewVersion).
	NoNewVersionMinutes int `json:"noNewVersionMinutes,omitempty"`
}

// gateway.updates.perScoutHours's default and largest value. The log's
// prune keeps a started update row for the largest, whatever logDays.
const (
	DefaultUpdatePerScoutHours = 6
	MaxUpdatePerScoutHours     = 7 * 24
)

// gateway.updates.confirmMinutes and noNewVersionMinutes: defaults and
// ranges.
//   - The confirm window is 12 minutes by default: longer than the 10
//     minutes in which a new build would have to prove itself or go back
//     under the contract's proposal (its open items: proposed, not built).
//     A status with the new build came over a live connection, so the
//     window ends with nothing more from the Scout. A shorter window can
//     count an update as updated too early.
//   - The deadline is 30 minutes by default: the download and the flash
//     take a few minutes on a slow link, a build that does not work may
//     show the old one again some minutes later, and the Scout needs its
//     first status after that. 15 at least, for the same reason; 60
//     at most, the shortest per-Scout limit, so the limit takes over from
//     every time that holds a Scout.
const (
	DefaultUpdateConfirmMinutes      = 12
	MaxUpdateConfirmMinutes          = 60
	DefaultUpdateNoNewVersionMinutes = 30
	MinUpdateNoNewVersionMinutes     = 15
	MaxUpdateNoNewVersionMinutes     = 60
)

// UpdatesRequested reports whether the operator switched updates through
// MeshView on as well as the gateway. Callers must additionally require
// accounts to be on.
func (c *Config) UpdatesRequested() bool {
	return c.Requested() && c.Updates != nil && c.Updates.Enabled != nil && *c.Updates.Enabled
}

// UpdatePerScout is the per-Scout limit's window: one started update in
// it. Safe on nil.
func (c *Config) UpdatePerScout() time.Duration {
	h := 0
	if c != nil && c.Updates != nil {
		h = c.Updates.PerScoutHours
	}
	return time.Duration(bounded(h, MaxUpdatePerScoutHours, DefaultUpdatePerScoutHours)) * time.Hour
}

// UpdateConfirm is the window in which a new build counts as updated, not
// confirmed (gateway.updates.confirmMinutes). Safe on nil.
func (c *Config) UpdateConfirm() time.Duration {
	m := 0
	if c != nil && c.Updates != nil {
		m = c.Updates.ConfirmMinutes
	}
	return time.Duration(bounded(m, MaxUpdateConfirmMinutes, DefaultUpdateConfirmMinutes)) * time.Minute
}

// UpdateNoNewVersion is how long after started an update may go without
// an outcome before it is "no new version seen"
// (gateway.updates.noNewVersionMinutes). Safe on nil.
func (c *Config) UpdateNoNewVersion() time.Duration {
	m := 0
	if c != nil && c.Updates != nil {
		m = c.Updates.NoNewVersionMinutes
	}
	return time.Duration(within(m, MinUpdateNoNewVersionMinutes, MaxUpdateNoNewVersionMinutes,
		DefaultUpdateNoNewVersionMinutes)) * time.Minute
}

// OwnRouteEvidence reports gateway.ownRouteNeedsEvidence.
func (c *Config) OwnRouteEvidence() bool { return c != nil && c.OwnRouteNeedsEvidence }

// Restricted reports whether gateway.allowCompanions names anything. Any
// entry counts, valid or not, so a mistyped key closes the gateway to
// everyone rather than opening it.
func (c *Config) Restricted() bool { return c != nil && len(c.AllowCompanions) > 0 }

// SiteAdmin reports whether gateway.siteAdminAccounts names account aid, in
// any case, spaces trimmed. An empty id is never one.
func (c *Config) SiteAdmin(aid string) bool {
	aid = strings.TrimSpace(aid)
	if c == nil || aid == "" {
		return false
	}
	for _, a := range c.SiteAdminAccounts {
		if strings.EqualFold(strings.TrimSpace(a), aid) {
			return true
		}
	}
	return false
}

// Companions is gateway.allowCompanions as lower-case public keys, the way
// account_identities stores them, without repeats, and the number of
// entries left out for not being 64 hex digits.
func (c *Config) Companions() (keys []string, bad int) {
	if c == nil {
		return nil, 0
	}
	seen := map[string]bool{}
	for _, k := range c.AllowCompanions {
		n := strings.ToLower(NormalizeKey(strings.TrimSpace(k)))
		if n == "" {
			bad++
			continue
		}
		if !seen[n] {
			seen[n] = true
			keys = append(keys, n)
		}
	}
	return keys, bad
}

// TelemetryConfig is gateway.telemetry.
type TelemetryConfig struct {
	// Enabled is read from the exact key gateway.telemetry.enabled only.
	Enabled         *bool `json:"enabled,omitempty"`
	IntervalMinutes int   `json:"intervalMinutes,omitempty"`
	// Status makes each turn GET_STATUS: battery, airtime, noise
	// floor, packets. On unless false. The sensors then follow an answered
	// turn every SensorsHours (default 3); with the status off, every turn
	// asks the sensors.
	Status       *bool `json:"status,omitempty"`
	SensorsHours int   `json:"sensorsHours,omitempty"`
	// DailyHours is how often the firmware version and the neighbours are
	// asked, after an answered turn: default 24.
	DailyHours    int `json:"dailyHours,omitempty"`
	RetentionDays int `json:"retentionDays,omitempty"`
	// AdminCanHide lets the instance admin hide a repeater's graphs from its
	// public node page. Off, every collected repeater's graphs are public
	// (except nodes the node list hides); hides made earlier stay in force.
	AdminCanHide bool `json:"adminCanHide,omitempty"`
	// Telemetry's own budget, apart from the owners' account limit and the
	// instance limit of browser commands: requests and PATHs sent, plus
	// answers that came by flood, in the last hour, for the instance and per
	// observer. After BackoffAfter unanswered requests in a row a repeater is
	// asked only every BackoffHours.
	InstancePerHour int `json:"instancePerHour,omitempty"`
	ObserverPerHour int `json:"observerPerHour,omitempty"`
	BackoffAfter    int `json:"backoffAfter,omitempty"`
	BackoffHours    int `json:"backoffHours,omitempty"`
	// SwitchHours is the least time between two automatic switches of one
	// repeater's route, and between the owner's pick of the route (each on)
	// and a switch away from it: default 24. A switch comes after
	// BackoffAfter unanswered requests, for a repeater whose owner turned
	// it on.
	SwitchHours int `json:"switchHours,omitempty"`
	// SharedScouts lets a repeater's owner ask for telemetry through a
	// Scout another account owns, once a verified owner of that Scout
	// approves the repeater (scout_grants.go). On unless false; false
	// closes every Scout to everyone but its own owners.
	SharedScouts *bool `json:"sharedScouts,omitempty"`
	// SharedPerHour is how many of a Scout's observerPerHour the
	// repeaters of accounts that do not own it may use, unless the Scout's
	// owners set their own value: 0 to MaxTelemetrySharedPerHour, default
	// DefaultTelemetrySharedPerHour. Either is capped at observerPerHour
	// when read (TelemetryLimits.SharedLimit).
	SharedPerHour *int `json:"sharedPerHour,omitempty"`
}

// Defaults (contract §9).
const (
	DefaultAccountPerHour       = 60
	DefaultAccountBurst         = 10
	DefaultCliPerHour           = 30 // per account, on top of the account limit (§11)
	DefaultFloodLoginMinutes    = 10
	DefaultInstancePerHour      = 600
	DefaultObserverSpacingSecs  = 3
	DefaultObserverFreshMinutes = 15
	DefaultLogDays              = 30
	DefaultAdminKeysMax         = 20 // per account and node (§11)
	DefaultMaxHops              = 1  // a route's hops
	// Background telemetry: one request an hour per repeater,
	// readings kept ten years. A larger retention is cut to
	// MaxTelemetryRetentionDays.
	DefaultTelemetryIntervalMinutes = 60
	DefaultTelemetryRetentionDays   = 3650
	MaxTelemetryRetentionDays       = 3650
	DefaultTelemetrySensorsHours    = 3
	DefaultTelemetryDailyHours      = 24
	MinTelemetryIntervalMinutes     = 15
	// TelemetryAnswerWindow is how long the ingestor waits for a request's
	// answer. Below the shortest interval, so two requests never overlap;
	// until it passes, the request in flight is not yet unanswered.
	TelemetryAnswerWindow = 10 * time.Minute
	// Telemetry's budget: 20 an hour per
	// observer is ~6 s of airtime for 22-byte requests at SF8/BW62.5, a
	// sixth of an observer's default 36 s.
	DefaultTelemetryInstancePerHour = 200
	DefaultTelemetryObserverPerHour = 20
	DefaultTelemetryBackoffAfter    = 3
	DefaultTelemetryBackoffHours    = 6
	DefaultTelemetrySwitchHours     = 24
)

// Others' share of a Scout's observerPerHour (TelemetryLimits.SharedLimit).
const (
	// DefaultTelemetrySharedPerHour is the share when neither the Scout's
	// owners nor the operator set one.
	DefaultTelemetrySharedPerHour = 10
	// MaxTelemetrySharedPerHour bounds sharedPerHour and a Scout's own
	// value, as observerPerHour is bounded.
	MaxTelemetrySharedPerHour = 600
)

// TelemetryAnswerOver says whether the answer window of a request sent at
// sentAt (Unix seconds) is over at now: from then on the request counts as
// unanswered and its answer is not taken. The ingestor (answers, the PATH
// after a turn with no answer) and the server (back-off, the automatic
// switch) use this one rule.
func TelemetryAnswerOver(sentAt, now int64) bool {
	return now-sentAt >= int64(TelemetryAnswerWindow/time.Second)
}

// Fixed by the contract, not configurable.
const (
	// CommandTTL is how far ahead of publishing a command's exp is set (§3).
	CommandTTL = 30 * time.Second
	// RequestTTL is how old a queued request may be when the ingestor picks
	// it up; an older one is refused, so a request never goes out late after
	// an ingestor stall.
	RequestTTL = 10 * time.Second
	// MaxQueued bounds the request queue.
	MaxQueued = 64
)

// Requested reports whether the operator switched the gateway on. Callers
// must additionally require accounts to be on.
func (c *Config) Requested() bool { return c != nil && c.Enabled != nil && *c.Enabled }

// ApplyGates sets the switch from on (configkey.Doc.On), so a key in the
// wrong case never opens the gateway. Safe on nil.
func (c *Config) ApplyGates(on func(path ...string) bool) {
	if c == nil {
		return
	}
	enabled := on("gateway", "enabled")
	c.Enabled = &enabled
	if c.Telemetry != nil {
		t := on("gateway", "telemetry", "enabled")
		c.Telemetry.Enabled = &t
	}
	if c.Updates != nil {
		u := on("gateway", "updates", "enabled")
		c.Updates.Enabled = &u
	}
}

// TelemetryRequested reports whether the operator switched background
// telemetry on as well as the gateway. Callers must additionally require
// accounts to be on.
func (c *Config) TelemetryRequested() bool {
	return c.Requested() && c.Telemetry != nil && c.Telemetry.Enabled != nil && *c.Telemetry.Enabled
}

// TelemetryInterval is the time between two requests to one repeater, at
// least MinTelemetryIntervalMinutes. Safe on nil.
func (c *Config) TelemetryInterval() time.Duration {
	m := 0
	if c != nil && c.Telemetry != nil {
		m = c.Telemetry.IntervalMinutes
	}
	m = bounded(m, 7*24*60, DefaultTelemetryIntervalMinutes)
	if m < MinTelemetryIntervalMinutes {
		m = MinTelemetryIntervalMinutes
	}
	return time.Duration(m) * time.Minute
}

// TelemetryStatus reports whether each turn asks for the repeater's status
// as well as its sensors (gateway.telemetry.status, default true). Safe on
// nil.
func (c *Config) TelemetryStatus() bool {
	return c == nil || c.Telemetry == nil || c.Telemetry.Status == nil || *c.Telemetry.Status
}

// TelemetrySensorsEvery is how often the sensors are asked when the status
// is on: 1 hour to a week. Safe on nil.
func (c *Config) TelemetrySensorsEvery() time.Duration {
	h := 0
	if c != nil && c.Telemetry != nil {
		h = c.Telemetry.SensorsHours
	}
	return time.Duration(bounded(h, 7*24, DefaultTelemetrySensorsHours)) * time.Hour
}

// TelemetryDailyEvery is how often the firmware version and the neighbours
// are asked: 1 hour to a week. Safe on nil.
func (c *Config) TelemetryDailyEvery() time.Duration {
	h := 0
	if c != nil && c.Telemetry != nil {
		h = c.Telemetry.DailyHours
	}
	return time.Duration(bounded(h, 7*24, DefaultTelemetryDailyHours)) * time.Hour
}

// TelemetryRetention is how long readings are kept. Safe on nil. Unlike
// the other gateway values, a value above its most is cut to it, not the
// default: MaxTelemetryRetentionDays, with a warning in the
// ingestor's log (TelemetryRetentionClamped). Below 1 is the default.
func (c *Config) TelemetryRetention() time.Duration {
	d := c.telemetryRetentionDays()
	switch {
	case d > MaxTelemetryRetentionDays:
		d = MaxTelemetryRetentionDays
	case d < 1:
		d = DefaultTelemetryRetentionDays
	}
	return time.Duration(d) * 24 * time.Hour
}

// TelemetryRetentionClamped reports whether gateway.telemetry.retentionDays
// is above MaxTelemetryRetentionDays, so TelemetryRetention cut it. Safe on
// nil.
func (c *Config) TelemetryRetentionClamped() bool {
	return c.telemetryRetentionDays() > MaxTelemetryRetentionDays
}

func (c *Config) telemetryRetentionDays() int {
	if c == nil || c.Telemetry == nil {
		return 0
	}
	return c.Telemetry.RetentionDays
}

// TelemetryAdminCanHide reports whether the admin may hide a repeater's
// graphs (gateway.telemetry.adminCanHide). Safe on nil.
func (c *Config) TelemetryAdminCanHide() bool {
	return c != nil && c.Telemetry != nil && c.Telemetry.AdminCanHide
}

// TelemetrySharedScouts reports gateway.telemetry.sharedScouts, true
// unless set to false. Safe on nil.
func (c *Config) TelemetrySharedScouts() bool {
	return c == nil || c.Telemetry == nil || c.Telemetry.SharedScouts == nil || *c.Telemetry.SharedScouts
}

// TelemetryLimits are background telemetry's own resolved limits.
type TelemetryLimits struct {
	InstancePerHour int
	ObserverPerHour int
	BackoffAfter    int           // unanswered requests in a row before backing off
	BackoffInterval time.Duration // then, the time between two requests
	// SwitchInterval is the least time between two automatic switches of
	// one repeater's route.
	SwitchInterval time.Duration
	// SharedPerHour is others' share of a Scout's ObserverPerHour when
	// the Scout has no value of its own (SharedLimit).
	SharedPerHour int
}

// SharedLimit is how many of a Scout's ObserverPerHour the rows of
// accounts that do not own it may use in an hour: the Scout's own stored
// value (stored < 0 for none), else SharedPerHour, capped at
// ObserverPerHour, as config can change after a value is stored.
func (l TelemetryLimits) SharedLimit(stored int) int {
	v := stored
	if v < 0 {
		v = l.SharedPerHour
	}
	return min(max(v, 0), l.ObserverPerHour)
}

// TelemetryLimits resolves telemetry's budget and back-off. The back-off
// interval is never shorter than the interval. Safe on nil.
func (c *Config) TelemetryLimits() TelemetryLimits {
	var v TelemetryConfig
	if c != nil && c.Telemetry != nil {
		v = *c.Telemetry
	}
	l := TelemetryLimits{
		InstancePerHour: bounded(v.InstancePerHour, 10000, DefaultTelemetryInstancePerHour),
		ObserverPerHour: bounded(v.ObserverPerHour, 600, DefaultTelemetryObserverPerHour),
		BackoffAfter:    bounded(v.BackoffAfter, 100, DefaultTelemetryBackoffAfter),
		BackoffInterval: time.Duration(bounded(v.BackoffHours, 168, DefaultTelemetryBackoffHours)) * time.Hour,
		SwitchInterval:  time.Duration(bounded(v.SwitchHours, 168, DefaultTelemetrySwitchHours)) * time.Hour,
		SharedPerHour:   DefaultTelemetrySharedPerHour,
	}
	if v.SharedPerHour != nil {
		l.SharedPerHour = within(*v.SharedPerHour, 0, MaxTelemetrySharedPerHour, DefaultTelemetrySharedPerHour)
	}
	if every := c.TelemetryInterval(); l.BackoffInterval < every {
		l.BackoffInterval = every
	}
	return l
}

// TelemetryEvery is how often a repeater with this many unanswered requests
// in a row is asked: the interval, or the back-off interval once they reach
// BackoffAfter (then backedOff is true). Safe on nil.
func (c *Config) TelemetryEvery(unanswered int) (every time.Duration, backedOff bool) {
	l := c.TelemetryLimits()
	if unanswered >= l.BackoffAfter {
		return l.BackoffInterval, true
	}
	return c.TelemetryInterval(), false
}

// HasSource reports whether name is one of the configured downlink sources.
func (c *Config) HasSource(name string) bool {
	if c == nil || name == "" {
		return false
	}
	for _, s := range c.Sources {
		if s == name {
			return true
		}
	}
	return false
}

// Limits are the resolved limits.
type Limits struct {
	AccountPerHour  int
	AccountBurst    int
	CliPerHour      int           // TXT_MSG per account, on top of AccountPerHour
	FloodLoginEvery time.Duration // one flood login per account and target
	InstancePerHour int
	ObserverSpacing time.Duration // between two commands through one observer
	ObserverFresh   time.Duration // how recent the observer's "on" must be
	LogRetention    time.Duration
	AdminKeysMax    int // reported phase 2 keys kept per account and node
	MaxHops         int // a route's hops, 0 to MaxRouteHops
}

// Limits resolves the configured limits. Safe on a nil *Config.
func (c *Config) Limits() Limits {
	var v Config
	if c != nil {
		v = *c
	}
	return Limits{
		AccountPerHour:  bounded(v.AccountPerHour, 600, DefaultAccountPerHour),
		AccountBurst:    bounded(v.AccountBurst, 100, DefaultAccountBurst),
		CliPerHour:      bounded(v.CliPerHour, 600, DefaultCliPerHour),
		FloodLoginEvery: time.Duration(bounded(v.FloodLoginMinutes, 1440, DefaultFloodLoginMinutes)) * time.Minute,
		InstancePerHour: bounded(v.InstancePerHour, 10000, DefaultInstancePerHour),
		ObserverSpacing: time.Duration(bounded(v.ObserverSpacingSecs, 600, DefaultObserverSpacingSecs)) * time.Second,
		ObserverFresh:   time.Duration(bounded(v.ObserverFreshMinutes, 1440, DefaultObserverFreshMinutes)) * time.Minute,
		LogRetention:    time.Duration(bounded(v.LogDays, 3650, DefaultLogDays)) * 24 * time.Hour,
		AdminKeysMax:    bounded(v.AdminKeysMax, 100, DefaultAdminKeysMax),
		MaxHops:         maxHops(v.MaxHops),
	}
}

// maxHops is gateway.maxHops: unset or out of range, the default.
func maxHops(v *int) int {
	if v == nil {
		return DefaultMaxHops
	}
	return within(*v, 0, MaxRouteHops, DefaultMaxHops)
}

// bounded is v when 0 < v <= hi, else def.
func bounded(v, hi, def int) int { return within(v, 1, hi, def) }

// within is v when lo <= v <= hi, else def.
func within(v, lo, hi, def int) int {
	if v < lo || v > hi {
		return def
	}
	return v
}
