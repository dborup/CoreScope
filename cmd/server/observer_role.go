package main

import (
	"log"
	"strings"
	"sync"
	"sync/atomic"
)

// #1247: an observer's role, a label only. It never grants access, raises
// trust, or changes how packets or positions are weighted.
//
// Two sources, the device wins: the observer's own `role` key in its
// /status JSON (stored by the ingestor in observers.role / role_seen_at),
// and, only for a device that never sent the key, the operator's rules
// (Config.ObserverRoleRules), matched against its firmware and client_version.

// ObserverRoleExitNode is the one role the API serves: a companion radio
// with an agent that bridges the mesh to the internet.
const ObserverRoleExitNode = "exitnode"

// ObserverRoleSource says where an observer's role came from.
type ObserverRoleSource string

const (
	ObserverRoleSourceDevice ObserverRoleSource = "device"
	ObserverRoleSourceRule   ObserverRoleSource = "rule"
)

// ObserverRoleRule maps observers whose firmware or client_version string
// starts with FirmwarePrefix to Role: case-insensitive, leading spaces
// ignored, matched both as sent and without one leading "meshcore/" part
// (so a prefix that names "meshcore/..." still matches). Both fields are
// checked because agents moved their name between them (#1293):
// meshmaster-agent 0.7.10 sends it in firmware, 0.7.12 only in
// client_version (its firmware is the radio's own).
type ObserverRoleRule struct {
	FirmwarePrefix string `json:"firmwarePrefix"`
	Role           string `json:"role"`
}

// defaultObserverRoleRules apply when the config has no observerRoleRules
// key; an explicit empty list switches the rules off.
var defaultObserverRoleRules = []ObserverRoleRule{
	{FirmwarePrefix: "meshmaster-agent", Role: ObserverRoleExitNode},
}

// observerRoleCacheMax bounds the (firmware, client_version) → role cache.
// Distinct pairs number in the dozens; a full cache is simply dropped and
// refilled.
const observerRoleCacheMax = 1024

// observerRoleKey is the cache key: both fields the rules look at (#1293).
type observerRoleKey struct {
	firmware, clientVersion string
}

// observerRoleMatcher holds the compiled rules and a cache of each
// (firmware, client_version) pair's result, so the rules are matched once
// per pair, not once per observer per request.
type observerRoleMatcher struct {
	rules   []ObserverRoleRule // validated, prefix and role lower-cased
	mu      sync.Mutex
	cache   map[observerRoleKey]string // → role ("" = no rule matched)
	matches atomic.Int64               // rule evaluations (cache misses); a test seam
}

func newObserverRoleMatcher(rules []ObserverRoleRule) *observerRoleMatcher {
	if rules == nil {
		rules = defaultObserverRoleRules
	}
	m := &observerRoleMatcher{cache: make(map[observerRoleKey]string)}
	for _, r := range rules {
		prefix := strings.ToLower(strings.TrimSpace(r.FirmwarePrefix))
		role := strings.ToLower(strings.TrimSpace(r.Role))
		switch {
		case prefix == "":
			log.Printf("[config] observerRoleRules: skipped a rule with an empty firmwarePrefix (it would match every observer)")
			continue
		case role != ObserverRoleExitNode:
			log.Printf("[config] observerRoleRules: skipped %q: unknown role %q", r.FirmwarePrefix, r.Role)
			continue
		}
		m.rules = append(m.rules, ObserverRoleRule{FirmwarePrefix: prefix, Role: role})
	}
	return m
}

// observerRoleMatches reports whether a firmware or client_version string
// starts with prefix (lower-cased) as sent, or after one leading
// "meshcore/" part (#1293). Matching the string as sent first keeps a rule
// whose prefix itself names "meshcore/..." working as it did before.
func observerRoleMatches(field, prefix string) bool {
	f := strings.ToLower(strings.TrimSpace(field))
	return f != "" && (strings.HasPrefix(f, prefix) ||
		strings.HasPrefix(strings.TrimPrefix(f, "meshcore/"), prefix))
}

// roleFor returns the role of the first rule whose prefix the firmware or
// the client_version string starts with, "" when none does.
func (m *observerRoleMatcher) roleFor(firmware, clientVersion string) string {
	if len(m.rules) == 0 || (firmware == "" && clientVersion == "") {
		return ""
	}
	key := observerRoleKey{firmware, clientVersion}
	m.mu.Lock()
	role, ok := m.cache[key]
	m.mu.Unlock()
	if ok {
		return role
	}
	m.matches.Add(1)
	for _, r := range m.rules {
		if observerRoleMatches(firmware, r.FirmwarePrefix) ||
			observerRoleMatches(clientVersion, r.FirmwarePrefix) {
			role = r.Role
			break
		}
	}
	m.mu.Lock()
	if len(m.cache) >= observerRoleCacheMax {
		clear(m.cache)
	}
	m.cache[key] = role
	m.mu.Unlock()
	return role
}

var (
	defaultObserverRoleMatcherOnce sync.Once
	defaultObserverRoleMatcherVal  *observerRoleMatcher
)

// observerRoleMatcher is the config's compiled rules, built once per Config
// (a reloaded config builds its own). A nil Config uses the default rules.
func (c *Config) observerRoleMatcher() *observerRoleMatcher {
	if c == nil {
		defaultObserverRoleMatcherOnce.Do(func() {
			defaultObserverRoleMatcherVal = newObserverRoleMatcher(nil)
		})
		return defaultObserverRoleMatcherVal
	}
	c.observerRoleOnce.Do(func() {
		c.observerRoleMatcherVal = newObserverRoleMatcher(c.ObserverRoleRules)
	})
	return c.observerRoleMatcherVal
}

// ObserverRoleFor is the operator rules' role for an observer's firmware
// and client_version strings (either may be ""), "" when no rule matches.
func (c *Config) ObserverRoleFor(firmware, clientVersion string) string {
	return c.observerRoleMatcher().roleFor(firmware, clientVersion)
}

// resolveObserverRole is the one place the precedence lives. A device that
// sent the key (RoleReported) decides alone: its role when it is
// "exitnode" (any case), otherwise none, also when it cleared it. Only a
// device that never sent the key gets the rules, on firmware and
// client_version.
func resolveObserverRole(o *Observer, cfg *Config) (*string, *ObserverRoleSource) {
	if o.RoleReported {
		source := ObserverRoleSourceDevice
		if o.ReportedRole != nil && strings.EqualFold(strings.TrimSpace(*o.ReportedRole), ObserverRoleExitNode) {
			role := ObserverRoleExitNode
			return &role, &source
		}
		return nil, &source
	}
	var firmware, clientVersion string
	if o.Firmware != nil {
		firmware = *o.Firmware
	}
	if o.ClientVersion != nil {
		clientVersion = *o.ClientVersion
	}
	if role := cfg.ObserverRoleFor(firmware, clientVersion); role != "" {
		source := ObserverRoleSourceRule
		return &role, &source
	}
	return nil, nil
}

// applyObserverRole sets the response's role and role_source.
func applyObserverRole(resp *ObserverResp, o *Observer, cfg *Config) {
	resp.Role, resp.RoleSource = resolveObserverRole(o, cfg)
}
