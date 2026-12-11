package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// #1247 M1: the observer's role. The device's own `role` key wins whenever
// it has spoken (role_seen_at non-NULL), even to clear it; only then does
// the operator's firmware rule apply. The API serves role ("exitnode" or
// null) and role_source ("device", "rule" or null).

func TestResolveObserverRole1247(t *testing.T) {
	cfg := &Config{} // nil rules: the default meshmaster-agent rule
	agent := "meshmaster-agent 0.7.10+abc on MeshCore companion-v1.18.0"
	other := "meshcoretomqtt/1.1.0.0"
	cases := []struct {
		name       string
		reported   bool
		raw        *string
		firmware   *string
		wantRole   string // "" = null
		wantSource string // "" = null
	}{
		{"device exitnode", true, strPtr("exitnode"), &other, "exitnode", "device"},
		{"device exitnode, any case and spaces", true, strPtr(" ExitNode "), nil, "exitnode", "device"},
		{"device cleared, rule firmware: device wins", true, nil, &agent, "", "device"},
		{"device empty string, rule firmware: device wins", true, strPtr(""), &agent, "", "device"},
		{"device unknown value is not shown", true, strPtr("gateway"), &agent, "", "device"},
		{"not reported, rule firmware", false, nil, &agent, "exitnode", "rule"},
		{"not reported, rule firmware any case", false, nil, strPtr("  MeshMaster-Agent 0.8"), "exitnode", "rule"},
		{"not reported, other firmware", false, nil, &other, "", ""},
		{"not reported, no firmware", false, nil, nil, "", ""},
		{"a stale raw value without role_seen_at is ignored", false, strPtr("exitnode"), &other, "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			o := &Observer{ReportedRole: c.raw, RoleReported: c.reported, Firmware: c.firmware}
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

func derefRole(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func derefSource(p *ObserverRoleSource) string {
	if p == nil {
		return ""
	}
	return string(*p)
}

func TestObserverRoleRulesConfig1247(t *testing.T) {
	agent := "meshmaster-agent 0.7.10"
	// nil: the default rule. An explicit empty list switches rules off.
	if got := (&Config{}).ObserverRoleForFirmware(agent); got != ObserverRoleExitNode {
		t.Errorf("default rules: %q, want exitnode", got)
	}
	if got := (*Config)(nil).ObserverRoleForFirmware(agent); got != ObserverRoleExitNode {
		t.Errorf("nil config: %q, want the default rule", got)
	}
	if got := (&Config{ObserverRoleRules: []ObserverRoleRule{}}).ObserverRoleForFirmware(agent); got != "" {
		t.Errorf("empty rule list: %q, want none", got)
	}
	// Custom rules replace the default. An empty prefix (would match every
	// observer) and a role the API does not know are skipped.
	cfg := &Config{ObserverRoleRules: []ObserverRoleRule{
		{FirmwarePrefix: "", Role: "exitnode"},
		{FirmwarePrefix: "  ", Role: "exitnode"},
		{FirmwarePrefix: "other-agent", Role: "gateway"},
		{FirmwarePrefix: " My-Bridge/", Role: "ExitNode"},
	}}
	for fw, want := range map[string]string{
		"my-bridge/2.0":           "exitnode",
		"MY-BRIDGE/3":             "exitnode",
		"other-agent 1.0":         "",
		agent:                     "",
		"meshcoretomqtt/1.1.0.0":  "",
		"":                        "",
		"prefix my-bridge/ later": "",
	} {
		if got := cfg.ObserverRoleForFirmware(fw); got != want {
			t.Errorf("custom rules, %q: %q, want %q", fw, got, want)
		}
	}
	var fromJSON Config
	if err := json.Unmarshal([]byte(`{"observerRoleRules":[{"firmwarePrefix":"x-agent","role":"exitnode"}]}`), &fromJSON); err != nil {
		t.Fatal(err)
	}
	if got := fromJSON.ObserverRoleForFirmware("x-agent 1"); got != ObserverRoleExitNode {
		t.Errorf("config JSON key observerRoleRules: %q, want exitnode", got)
	}
}

// The rule is matched once per firmware string, then served from a bounded
// cache: no per-request matching over every observer.
func TestObserverRoleRuleCache1247(t *testing.T) {
	cfg := &Config{}
	m := cfg.observerRoleMatcher()
	for i := 0; i < 5; i++ {
		cfg.ObserverRoleForFirmware("meshmaster-agent 0.7.10")
		cfg.ObserverRoleForFirmware("meshcoretomqtt/1.1.0.0")
	}
	if got := m.matches.Load(); got != 2 {
		t.Fatalf("rule matched %d times for 2 firmware strings over 10 lookups, want 2", got)
	}
	for i := 0; i < observerRoleCacheMax*3; i++ {
		cfg.ObserverRoleForFirmware(fmt.Sprintf("fw-%d", i))
	}
	m.mu.Lock()
	n := len(m.cache)
	m.mu.Unlock()
	if n > observerRoleCacheMax {
		t.Fatalf("cache holds %d entries, want at most %d", n, observerRoleCacheMax)
	}
	// Still correct after evictions.
	if got := cfg.ObserverRoleForFirmware("meshmaster-agent 0.7.10"); got != ObserverRoleExitNode {
		t.Fatalf("after eviction: %q, want exitnode", got)
	}
}

func TestObserversRoleAPI1247(t *testing.T) {
	srv, router := setupTestServer(t)
	db := srv.store.db
	for _, ddl := range []string{
		`ALTER TABLE observers ADD COLUMN role TEXT`,
		`ALTER TABLE observers ADD COLUMN role_seen_at TEXT`,
	} {
		if _, err := db.conn.Exec(ddl); err != nil {
			t.Fatalf("alter: %v", err)
		}
	}
	db.detectSchema()
	if !db.hasObserverRole() {
		t.Fatal("detectSchema did not latch the observers.role flag")
	}

	now := time.Now().UTC().Format(time.RFC3339)
	seed := []struct{ id, firmware, role, seenAt interface{} }{
		{"role-device", "meshcoretomqtt/1.1.0.0", "exitnode", now},
		{"role-rule", "meshmaster-agent 0.7.10+x on MeshCore companion-v1.18.0", nil, nil},
		{"role-cleared", "meshmaster-agent 0.7.10", nil, now},
		{"role-unknown", nil, "gateway", now},
		{"role-none", "meshcoretomqtt/1.1.0.0", nil, nil},
	}
	for _, s := range seed {
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count, firmware, role, role_seen_at)
			VALUES (?, ?, 'SJC', ?, '2026-01-01T00:00:00Z', 1, ?, ?, ?)`, s.id, s.id, now, s.firmware, s.role, s.seenAt); err != nil {
			t.Fatalf("seed %v: %v", s.id, err)
		}
	}
	want := map[string][2]interface{}{
		"role-device":  {"exitnode", "device"},
		"role-rule":    {"exitnode", "rule"},
		"role-cleared": {nil, "device"},
		"role-unknown": {nil, "device"},
		"role-none":    {nil, nil},
	}

	get := func(path string) []byte {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	check := func(where string, o map[string]interface{}, w [2]interface{}) {
		t.Helper()
		// Both keys are always sent, null when there is no role.
		for _, k := range []string{"role", "role_source"} {
			if _, ok := o[k]; !ok {
				t.Errorf("%s: key %q missing", where, k)
			}
		}
		if o["role"] != w[0] || o["role_source"] != w[1] {
			t.Errorf("%s: role/role_source = %v/%v, want %v/%v", where, o["role"], o["role_source"], w[0], w[1])
		}
	}

	var list struct {
		Observers []map[string]interface{} `json:"observers"`
	}
	if err := json.Unmarshal(get("/api/observers?nocache=1"), &list); err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, o := range list.Observers {
		id, _ := o["id"].(string)
		if w, ok := want[id]; ok {
			seen++
			check("list "+id, o, w)
		} else {
			// The seeded fixture observers report nothing and run no
			// rule firmware: null/null, keys still present.
			check("list fixture "+id, o, [2]interface{}{nil, nil})
		}
	}
	if seen != len(want) {
		t.Fatalf("list served %d of the %d seeded observers", seen, len(want))
	}
	for id, w := range want {
		var o map[string]interface{}
		if err := json.Unmarshal(get("/api/observers/"+id), &o); err != nil {
			t.Fatal(err)
		}
		check("detail "+id, o, w)
	}
}

// A database the ingestor has not migrated yet (no role columns): the API
// still answers, with the rule as the only source.
func TestObserversRoleAPIWithoutColumns1247(t *testing.T) {
	srv, router := setupTestServer(t)
	db := srv.store.db
	if db.hasObserverRole() {
		t.Skip("test DB already has observers.role")
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count, firmware)
		VALUES ('pre-rule', 'pre', 'SJC', ?, '2026-01-01T00:00:00Z', 1, 'meshmaster-agent 0.7')`, now); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/observers/pre-rule", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("detail: %d %s", w.Code, w.Body.String())
	}
	var o map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &o); err != nil {
		t.Fatal(err)
	}
	if o["role"] != "exitnode" || o["role_source"] != "rule" {
		t.Fatalf("pre-migration DB: role/role_source = %v/%v, want exitnode/rule", o["role"], o["role_source"])
	}
}
