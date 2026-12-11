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
// and, only for a device that never sent the key, the operator's firmware
// rules (Config.ObserverRoleRules).

// ObserverRoleExitNode is the one role the API serves: a companion radio
// with an agent that bridges the mesh to the internet.
const ObserverRoleExitNode = "exitnode"

// ObserverRoleSource says where an observer's role came from.
type ObserverRoleSource string

const (
	ObserverRoleSourceDevice ObserverRoleSource = "device"
	ObserverRoleSourceRule   ObserverRoleSource = "rule"
)

// ObserverRoleRule maps observers whose firmware string starts with
// FirmwarePrefix (case-insensitive, leading spaces ignored) to Role.
type ObserverRoleRule struct {
	FirmwarePrefix string `json:"firmwarePrefix"`
	Role           string `json:"role"`
}

// defaultObserverRoleRules apply when the config has no observerRoleRules
// key; an explicit empty list switches the rules off.
var defaultObserverRoleRules = []ObserverRoleRule{
	{FirmwarePrefix: "meshmaster-agent", Role: ObserverRoleExitNode},
}

// observerRoleCacheMax bounds the firmware → role cache. Distinct firmware
// strings number in the dozens; a full cache is simply dropped and refilled.
const observerRoleCacheMax = 1024

// observerRoleMatcher holds the compiled rules and a cache of each firmware
// string's result, so a rule is matched once per firmware string, not once
// per observer per request.
type observerRoleMatcher struct {
	rules   []ObserverRoleRule // validated, prefix and role lower-cased
	mu      sync.Mutex
	cache   map[string]string // firmware → role ("" = no rule matched)
	matches atomic.Int64      // rule evaluations (cache misses); a test seam
}

func newObserverRoleMatcher(rules []ObserverRoleRule) *observerRoleMatcher {
	if rules == nil {
		rules = defaultObserverRoleRules
	}
	m := &observerRoleMatcher{cache: make(map[string]string)}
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

// roleFor returns the role of the first rule whose prefix the firmware
// string starts with, "" when none does.
func (m *observerRoleMatcher) roleFor(firmware string) string {
	if len(m.rules) == 0 || firmware == "" {
		return ""
	}
	m.mu.Lock()
	role, ok := m.cache[firmware]
	m.mu.Unlock()
	if ok {
		return role
	}
	m.matches.Add(1)
	fw := strings.ToLower(strings.TrimSpace(firmware))
	for _, r := range m.rules {
		if strings.HasPrefix(fw, r.FirmwarePrefix) {
			role = r.Role
			break
		}
	}
	m.mu.Lock()
	if len(m.cache) >= observerRoleCacheMax {
		clear(m.cache)
	}
	m.cache[firmware] = role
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

// ObserverRoleForFirmware is the operator rules' role for a firmware
// string, "" when no rule matches.
func (c *Config) ObserverRoleForFirmware(firmware string) string {
	return c.observerRoleMatcher().roleFor(firmware)
}

// resolveObserverRole is the one place the precedence lives. A device that
// sent the key (RoleReported) decides alone: its role when it is
// "exitnode" (any case), otherwise none, also when it cleared it. Only a
// device that never sent the key gets the firmware rule.
func resolveObserverRole(o *Observer, cfg *Config) (*string, *ObserverRoleSource) {
	if o.RoleReported {
		source := ObserverRoleSourceDevice
		if o.ReportedRole != nil && strings.EqualFold(strings.TrimSpace(*o.ReportedRole), ObserverRoleExitNode) {
			role := ObserverRoleExitNode
			return &role, &source
		}
		return nil, &source
	}
	if o.Firmware == nil {
		return nil, nil
	}
	if role := cfg.ObserverRoleForFirmware(*o.Firmware); role != "" {
		source := ObserverRoleSourceRule
		return &role, &source
	}
	return nil, nil
}

// applyObserverRole sets the response's role and role_source.
func applyObserverRole(resp *ObserverResp, o *Observer, cfg *Config) {
	resp.Role, resp.RoleSource = resolveObserverRole(o, cfg)
}
