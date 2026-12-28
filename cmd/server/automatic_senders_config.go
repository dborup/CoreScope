package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/meshcore-analyzer/anomaly"
	"github.com/meshcore-analyzer/configkey"
)

// #1645: the automaticSenders section. Off by default; read once at
// startup by canonical keys. Every value has a default (the #474 round-3
// periodic rule and the plan's bounds); an unusable member logs one warning
// and keeps its default. If the members together do not make a valid
// detector (anomaly.Config.Validate, NormalizerConfig.Validate), the rule
// and the limits both fall back to their defaults with one warning.
type AutomaticSendersConfig struct {
	Enabled bool
	// ExcludeChannels as configured: "#name" or two hex digits.
	ExcludeChannels []string
	// excluded are their 1-byte hashes, deduplicated, in config order.
	excluded      []byte
	WindowDays    int
	MaxEntries    int
	MergeGapHours int
	EventTime     anomaly.EventTime
	Rule          AutomaticSendersRuleConfig
	Limits        AutomaticSendersLimits
	// Replies is replyBots (#1804, automatic_senders_replies.go).
	Replies AutomaticSendersReplyConfig
}

// AutomaticSendersRuleConfig is the periodic rule. The defaults are the
// validated #474 round-3 values; do not tune them without a new blind
// round.
type AutomaticSendersRuleConfig struct {
	MinPeriod, MaxPeriod, BurstGap, JitterAbs time.Duration
	JitterRel                                 float64
	MaxMissing, MinPulses, HistoryLen         int
	MinCoverage, MaxJitterFraction            float64
	MaxChance                                 float64
	EndAfterMissedPulses                      int
	EndAfterQuiet                             time.Duration
}

// AutomaticSendersLimits bound every piece of state.
type AutomaticSendersLimits struct {
	MaxKeys          int
	StateTTL         time.Duration
	DedupHorizon     time.Duration
	MaxDedupIDs      int
	ReorderDelay     time.Duration
	MaxReorderBuffer int // the detector's reorder buffer, and the worker's hold of events ahead of the arrival clock
	Settle           time.Duration
	MaxPendingTx     int
	// MaxObsPerTx: observations kept per message. A replay of 8 days of
	// real data cut 5,579 of 15,443 messages at 64 and none at 256; the
	// default is 512.
	MaxObsPerTx      int
	FinalizedHorizon time.Duration
	MaxFinalizedIDs  int
	Queue            int
}

const (
	asMaxWindowDays    = 14
	asMaxEntriesLimit  = 5000
	asMaxMergeGapHours = 48
	asMaxQueue         = 1 << 20
	// The detector's candidate buffer (plan: pending candidates 10,000).
	asMaxPendingCandidates = 10_000
	asMaxCandidatesPerCall = 1_000
	// Window entries are read by rate rules only; the periodic rule keeps
	// its own fixed pulse ring. The detector still requires the bound.
	asMaxWindowEntries = 2
)

func defaultAutomaticSendersConfig() AutomaticSendersConfig {
	c := AutomaticSendersConfig{
		ExcludeChannels: []string{"#wardriving"},
		WindowDays:      7,
		MaxEntries:      500,
		MergeGapHours:   6,
		EventTime:       anomaly.EventTimeMedian,
		Rule:            defaultAutomaticSendersRule(),
		Limits:          defaultAutomaticSendersLimits(),
		Replies:         defaultAutomaticSendersReplyConfig(),
	}
	c.excluded = []byte{hashtagChannelHash("#wardriving")}
	return c
}

func defaultAutomaticSendersRule() AutomaticSendersRuleConfig {
	return AutomaticSendersRuleConfig{MinPeriod: time.Minute, MaxPeriod: time.Hour, BurstGap: 15 * time.Second,
		JitterAbs: 10 * time.Second, JitterRel: 0.02, MaxMissing: 2, MinPulses: 8, HistoryLen: 32,
		MinCoverage: 0.6, MaxJitterFraction: 0.5, MaxChance: 0.01, EndAfterMissedPulses: 3,
		EndAfterQuiet: 60 * time.Minute}
}

func defaultAutomaticSendersLimits() AutomaticSendersLimits {
	return AutomaticSendersLimits{MaxKeys: 20_000, StateTTL: 48 * time.Hour, DedupHorizon: 6 * time.Hour,
		MaxDedupIDs: 200_000, ReorderDelay: 60 * time.Second, MaxReorderBuffer: 4096, Settle: 30 * time.Second,
		MaxPendingTx: 10_000, MaxObsPerTx: 512, FinalizedHorizon: 6 * time.Hour, MaxFinalizedIDs: 200_000,
		Queue: 65_536}
}

// automaticSendersConfig is the section in force (defaults when absent).
func (c *Config) automaticSendersConfig() AutomaticSendersConfig {
	if c == nil || c.AutomaticSenders == nil {
		return defaultAutomaticSendersConfig()
	}
	return *c.AutomaticSenders
}

// hashtagChannelHash is the 1-byte hash of a hashtag channel: the key is
// SHA-256(name)[:16] and the hash is SHA-256(key)[0] (firmware
// BaseChatMesh.cpp sets channel.hash = sha256(secret); Mesh.cpp puts
// hash[0] first in a GRP_TXT payload).
func hashtagChannelHash(name string) byte {
	k := sha256.Sum256([]byte(name))
	h := sha256.Sum256(k[:16])
	return h[0]
}

// parseExcludedChannel reads "#name" (hashed) or exactly two hex digits.
func parseExcludedChannel(s string) (byte, bool) {
	if strings.HasPrefix(s, "#") && len(s) > 1 {
		return hashtagChannelHash(s), true
	}
	if len(s) == 2 {
		if b, err := hex.DecodeString(s); err == nil {
			return b[0], true
		}
	}
	return 0, false
}

func readAutomaticSendersConfig(keys *configkey.Doc, logf func(string, ...interface{})) *AutomaticSendersConfig {
	const name = "automaticSenders"
	raw := keys.Get(name)
	if raw == nil {
		return nil
	}
	var section map[string]json.RawMessage
	if kioskDecode(raw, &section) != nil {
		logf("[config] %s must be an object, using defaults", name)
		return nil
	}
	c := defaultAutomaticSendersConfig()
	get := func(dst interface{}, valid func() bool, path ...string) bool {
		raw := keys.Get(append([]string{name}, path...)...)
		if raw == nil {
			return false
		}
		if kioskDecode(raw, dst) != nil || !valid() {
			logf("[config] invalid %s.%s, using default", name, strings.Join(path, "."))
			return false
		}
		return true
	}
	whole := func(f float64, lo, hi float64) bool { return f == math.Trunc(f) && f >= lo && f <= hi }
	getInt := func(dst *int, lo, hi float64, path ...string) {
		var f float64
		if get(&f, func() bool { return whole(f, lo, hi) }, path...) {
			*dst = int(f)
		}
	}
	getFloat := func(dst *float64, lo, hi float64, path ...string) {
		var f float64
		if get(&f, func() bool { return !math.IsNaN(f) && f >= lo && f <= hi }, path...) {
			*dst = f
		}
	}
	getDur := func(dst *time.Duration, lo, hi time.Duration, path ...string) {
		var s string
		var d time.Duration
		if get(&s, func() bool {
			var err error
			d, err = time.ParseDuration(s)
			return err == nil && d >= lo && d <= hi
		}, path...) {
			*dst = d
		}
	}

	var on bool
	if get(&on, func() bool { return true }, "enabled") {
		c.Enabled = on
	}
	var names []string
	var hashes []byte
	if get(&names, func() bool {
		hashes = hashes[:0]
		if len(names) > 256 {
			return false
		}
		for _, n := range names {
			b, ok := parseExcludedChannel(n)
			if !ok {
				return false
			}
			if !strings.Contains(string(hashes), string([]byte{b})) {
				hashes = append(hashes, b)
			}
		}
		return true
	}, "excludeChannels") {
		c.ExcludeChannels, c.excluded = names, hashes
	}
	getInt(&c.WindowDays, 1, asMaxWindowDays, "windowDays")
	getInt(&c.MaxEntries, 1, asMaxEntriesLimit, "maxEntries")
	getInt(&c.MergeGapHours, 0, asMaxMergeGapHours, "mergeGapHours")
	var et string
	var mode anomaly.EventTime
	if get(&et, func() bool {
		var err error
		mode, err = anomaly.ParseEventTime(et)
		return err == nil
	}, "eventTime") {
		c.EventTime = mode
	}

	r := &c.Rule
	getDur(&r.MinPeriod, time.Second, 24*time.Hour, "rule", "minPeriod")
	getDur(&r.MaxPeriod, time.Second, 24*time.Hour, "rule", "maxPeriod")
	getDur(&r.BurstGap, 0, 12*time.Hour, "rule", "burstGap")
	getDur(&r.JitterAbs, 0, 12*time.Hour, "rule", "jitterAbs")
	getFloat(&r.JitterRel, 0, 0.25, "rule", "jitterRel")
	getInt(&r.MaxMissing, 0, 8, "rule", "maxMissing")
	getInt(&r.MinPulses, 4, 256, "rule", "minPulses")
	getInt(&r.HistoryLen, 8, 256, "rule", "historyLen")
	getFloat(&r.MinCoverage, 0, 1, "rule", "minCoverage")
	getFloat(&r.MaxJitterFraction, 0, 1, "rule", "maxJitterFraction")
	getFloat(&r.MaxChance, 0, 1, "rule", "maxChance")
	getInt(&r.EndAfterMissedPulses, 0, 64, "rule", "endAfterMissedPulses")
	getDur(&r.EndAfterQuiet, time.Second, 24*time.Hour, "rule", "endAfterQuiet")

	l := &c.Limits
	getInt(&l.MaxKeys, 1, 1_000_000, "limits", "maxKeys")
	getDur(&l.StateTTL, time.Second, 30*24*time.Hour, "limits", "stateTtl")
	getDur(&l.DedupHorizon, time.Second, 30*24*time.Hour, "limits", "dedupHorizon")
	getInt(&l.MaxDedupIDs, 1, 10_000_000, "limits", "maxDedupIds")
	getDur(&l.ReorderDelay, 0, time.Hour, "limits", "reorderDelay")
	getInt(&l.MaxReorderBuffer, 1, 1_000_000, "limits", "maxReorderBuffer")
	getDur(&l.Settle, time.Second, time.Hour, "limits", "settle")
	getInt(&l.MaxPendingTx, 1, 1_000_000, "limits", "maxPendingTx")
	getInt(&l.MaxObsPerTx, 1, 4096, "limits", "maxObsPerTx")
	getDur(&l.FinalizedHorizon, time.Second, 30*24*time.Hour, "limits", "finalizedHorizon")
	getInt(&l.MaxFinalizedIDs, 1, 10_000_000, "limits", "maxFinalizedIds")
	getInt(&l.Queue, 1, asMaxQueue, "limits", "queue")

	if err := c.validate(); err != nil {
		logf("[config] %s.rule and %s.limits do not form a valid detector (%v); using the defaults for both", name, name, err)
		c.Rule, c.Limits = defaultAutomaticSendersRule(), defaultAutomaticSendersLimits()
	}

	// #1804: replyBots
	rb := &c.Replies
	if get(&on, func() bool { return true }, "replyBots", "enabled") {
		rb.Enabled = on
	}
	getDur(&rb.MaxDelay, 5*time.Second, 10*time.Minute, "replyBots", "maxDelay")
	getInt(&rb.MinMessages, 1, 100_000, "replyBots", "minMessages")
	getFloat(&rb.MinCommandShare, 0, 1, "replyBots", "minCommandShare")
	getInt(&rb.MinAskers, 1, 64, "replyBots", "minAskers")
	var list []string
	if get(&list, func() bool { return rbValidList(list, 16, 4) }, "replyBots", "commandPrefixes") {
		rb.CommandPrefixes = rbLowerList(list)
	}
	list = nil
	if get(&list, func() bool { return rbValidList(list, 256, rbWordMax) }, "replyBots", "commandWords") {
		rb.CommandWords = rbLowerList(list)
	}
	var byName bool
	if get(&byName, func() bool { return true }, "replyBots", "addressedByName") {
		rb.AddressedByName = byName
	}
	getInt(&rb.Limits.MaxSenders, 1, 100_000, "replyBots", "limits", "maxSenders")
	getInt(&rb.Limits.MaxCommandsPerChannel, 1, 256, "replyBots", "limits", "maxCommandsPerChannel")
	getInt(&rb.Limits.MaxChannels, 1, 4096, "replyBots", "limits", "maxChannels")
	getInt(&rb.Limits.MaxAskers, 1, 64, "replyBots", "limits", "maxAskers")
	if rb.MinAskers > rb.Limits.MaxAskers {
		logf("[config] %s.replyBots.minAskers (%d) is more than replyBots.limits.maxAskers (%d); using the defaults for both", name, rb.MinAskers, rb.Limits.MaxAskers)
		d := defaultAutomaticSendersReplyConfig()
		rb.MinAskers, rb.Limits.MaxAskers = d.MinAskers, d.Limits.MaxAskers
	}
	return &c
}

// validate builds the detector and normalizer configs and checks them.
func (c AutomaticSendersConfig) validate() error {
	// The Normalizer releases a transmission settle after its first
	// arrival; with a shorter reorder delay the detector would reject
	// ordinary settled events as late.
	if c.Limits.ReorderDelay < c.Limits.Settle {
		return fmt.Errorf("limits.reorderDelay (%s) must be at least limits.settle (%s)", c.Limits.ReorderDelay, c.Limits.Settle)
	}
	dc := c.detectorConfig()
	if err := dc.Validate(); err != nil {
		return err
	}
	return c.normalizerConfig().Validate()
}

const automaticSendersRuleName = "automatic-senders"

func (c AutomaticSendersConfig) periodicRule() anomaly.PeriodicRule {
	r := c.Rule
	var excl []anomaly.ChannelHash
	for _, b := range c.excluded {
		h, _ := anomaly.NewChannelHash([]byte{b})
		excl = append(excl, h)
	}
	return anomaly.PeriodicRule{Name: automaticSendersRuleName, Scope: anomaly.ScopeStream,
		PayloadTypes: []anomaly.PayloadType{PayloadGRP_TXT},
		MinPeriod:    r.MinPeriod, MaxPeriod: r.MaxPeriod, BurstGap: r.BurstGap,
		JitterAbs: r.JitterAbs, JitterRel: r.JitterRel, MaxMissing: r.MaxMissing, MinPulses: r.MinPulses,
		HistoryLen: r.HistoryLen, MinCoverage: r.MinCoverage, MaxJitterFraction: r.MaxJitterFraction,
		MaxChance: r.MaxChance, ExcludeChannels: excl, EndAfterMissedPulses: r.EndAfterMissedPulses,
		State: anomaly.StateParams{ConfirmAfter: 0, EndAfterQuiet: r.EndAfterQuiet, Cooldown: 0}}
}

func (c AutomaticSendersConfig) detectorConfig() anomaly.Config {
	l := c.Limits
	return anomaly.Config{
		Limits: anomaly.Limits{MaxKeysPerScope: l.MaxKeys, StateTTL: l.StateTTL, DedupHorizon: l.DedupHorizon,
			MaxDedupIDs: l.MaxDedupIDs, ReorderDelay: l.ReorderDelay, MaxReorderBuffer: l.MaxReorderBuffer,
			MaxWindowEntries: asMaxWindowEntries, MaxCandidatesPerCall: asMaxCandidatesPerCall,
			MaxPendingCandidates: asMaxPendingCandidates},
		Periodic: []anomaly.PeriodicRule{c.periodicRule()},
		Expected: anomaly.ExpectedPolicy{Mode: anomaly.ExpectedInclude},
	}
}

func (c AutomaticSendersConfig) normalizerConfig() anomaly.NormalizerConfig {
	l := c.Limits
	return anomaly.NormalizerConfig{SettleWindow: l.Settle, MaxPendingTransmissions: l.MaxPendingTx,
		MaxObservationsPerTransmission: l.MaxObsPerTx, FinalizedHorizon: l.FinalizedHorizon,
		MaxFinalizedIDs: l.MaxFinalizedIDs, EventTime: c.EventTime}
}

// excludedHex lists the excluded hashes as upper-case hex bytes.
func (c AutomaticSendersConfig) excludedHex() []string {
	out := make([]string, 0, len(c.excluded))
	for _, b := range c.excluded {
		out = append(out, fmt.Sprintf("%02X", b))
	}
	return out
}

func (c AutomaticSendersConfig) isExcluded(b byte) bool {
	for _, x := range c.excluded {
		if x == b {
			return true
		}
	}
	return false
}

// rbValidList: at most max entries, each 1..maxLen bytes without spaces.
func rbValidList(l []string, max, maxLen int) bool {
	if len(l) > max {
		return false
	}
	for _, x := range l {
		if x == "" || len(x) > maxLen || strings.ContainsAny(x, " \t\n\r") {
			return false
		}
	}
	return true
}

// rbLowerList lower-cases a list as the tracker compares first words.
func rbLowerList(l []string) []string {
	out := make([]string, 0, len(l))
	for _, x := range l {
		var buf [rbWordMax]byte
		out = append(out, string(buf[:rbLower(&buf, x)]))
	}
	return out
}
