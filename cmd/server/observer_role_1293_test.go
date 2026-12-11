package main

import "testing"

// #1293: meshmaster-agent 0.7.12 moved its name from `firmware` (now the
// radio's own firmware) to `client_version`. The rule's one prefix is
// checked against both fields, each after an optional "meshcore/" part.

const (
	fw0710     = "meshmaster-agent 0.7.10+abc on MeshCore companion-v1.18.0"
	client0710 = "meshcore/meshmaster-agent 0.7.10+abc"
	fw0712     = "v1.18.0-81dbae5"
	client0712 = "meshmaster-agent/0.7.12+f772df4"
)

func TestObserverRoleRuleBothFields1293(t *testing.T) {
	cfg := &Config{} // the default meshmaster-agent rule
	cases := []struct {
		name, firmware, client string
		want                   string
	}{
		{"0.7.10 as reported", fw0710, client0710, "exitnode"},
		{"0.7.12 as reported", fw0712, client0712, "exitnode"},
		{"0.7.10 firmware alone", fw0710, "", "exitnode"},
		{"0.7.10 client_version alone (meshcore/ part)", "", client0710, "exitnode"},
		{"0.7.12 client_version alone", "", client0712, "exitnode"},
		{"client_version any case and spaces", "", "  MeshCore/MeshMaster-Agent 0.8", "exitnode"},
		{"firmware with meshcore/ part", "meshcore/meshmaster-agent 0.9", "", "exitnode"},
		{"0.7.12 radio firmware alone carries no name", fw0712, "", ""},
		{"companion", "v1.18.0-81dbae5", "meshcoretomqtt/1.0.8.0", ""},
		{"name later in the string is no prefix", "", "meshcoretomqtt/1.0 meshmaster-agent", ""},
		{"another meshcore/ client", "", "meshcore/other-agent 1.0", ""},
		{"nothing", "", "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := cfg.ObserverRoleFor(c.firmware, c.client); got != c.want {
				t.Errorf("ObserverRoleFor(%q, %q) = %q, want %q", c.firmware, c.client, got, c.want)
			}
		})
	}
}

// The precedence is unchanged: the observer's own key wins over the rule,
// also when it is empty, and a rule match by client_version alone counts.
func TestResolveObserverRoleClientVersion1293(t *testing.T) {
	cfg := &Config{}
	cases := []struct {
		name       string
		reported   bool
		raw        *string
		firmware   *string
		client     *string
		wantRole   string
		wantSource string
	}{
		{"0.7.12 by client_version", false, nil, strPtr(fw0712), strPtr(client0712), "exitnode", "rule"},
		{"0.7.12, no firmware stored", false, nil, nil, strPtr(client0712), "exitnode", "rule"},
		{"0.7.10 as reported", false, nil, strPtr(fw0710), strPtr(client0710), "exitnode", "rule"},
		{"device empty role wins over client_version", true, strPtr(""), strPtr(fw0712), strPtr(client0712), "", "device"},
		{"device cleared role wins over client_version", true, nil, nil, strPtr(client0712), "", "device"},
		{"companion", false, nil, strPtr(fw0712), strPtr("meshcoretomqtt/1.0.8.0"), "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			o := &Observer{ReportedRole: c.raw, RoleReported: c.reported, Firmware: c.firmware, ClientVersion: c.client}
			role, source := resolveObserverRole(o, cfg)
			if got := derefRole(role); got != c.wantRole {
				t.Errorf("role = %q, want %q", got, c.wantRole)
			}
			if got := derefSource(source); got != c.wantSource {
				t.Errorf("role_source = %q, want %q", got, c.wantSource)
			}
		})
	}
}

// The cache key covers both fields: the same firmware string with another
// client_version is matched again, not served the first pair's result.
func TestObserverRoleCacheKeyBothFields1293(t *testing.T) {
	cfg := &Config{}
	m := cfg.observerRoleMatcher()
	if got := cfg.ObserverRoleFor(fw0712, "meshcoretomqtt/1.0.8.0"); got != "" {
		t.Fatalf("companion on radio firmware %q: %q, want none", fw0712, got)
	}
	if got := cfg.ObserverRoleFor(fw0712, client0712); got != ObserverRoleExitNode {
		t.Fatalf("0.7.12 on the same radio firmware: %q, want exitnode (cache keyed on firmware only?)", got)
	}
	if got := cfg.ObserverRoleFor(fw0712, ""); got != "" {
		t.Fatalf("radio firmware alone after a labelled pair: %q, want none", got)
	}
	for i := 0; i < 3; i++ {
		cfg.ObserverRoleFor(fw0712, client0712)
		cfg.ObserverRoleFor(fw0712, "meshcoretomqtt/1.0.8.0")
	}
	if got := m.matches.Load(); got != 3 {
		t.Fatalf("rule matched %d times for 3 distinct pairs, want 3", got)
	}
}
