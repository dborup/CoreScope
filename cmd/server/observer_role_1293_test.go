package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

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
		{"only one leading meshcore/ part is dropped", "meshcore/meshcore/meshmaster-agent 1.0", "meshcore/meshcore/meshmaster-agent 1.0", ""},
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

// A custom rule whose prefix itself names the "meshcore/" part keeps
// matching what it matched before #1293: the field is matched as sent
// before the "meshcore/" part is dropped.
func TestObserverRoleRuleMeshcorePrefix1293(t *testing.T) {
	for _, prefix := range []string{"meshcore/foo-agent", "meshcore/", "meshcore"} {
		t.Run(prefix, func(t *testing.T) {
			cfg := &Config{ObserverRoleRules: []ObserverRoleRule{{FirmwarePrefix: prefix, Role: ObserverRoleExitNode}}}
			if got := cfg.ObserverRoleFor("meshcore/foo-agent 1.0", ""); got != ObserverRoleExitNode {
				t.Errorf("rule %q on firmware %q = %q, want exitnode", prefix, "meshcore/foo-agent 1.0", got)
			}
			if got := cfg.ObserverRoleFor(fw0712, "meshcore/foo-agent 1.0"); got != ObserverRoleExitNode {
				t.Errorf("rule %q on client_version %q = %q, want exitnode", prefix, "meshcore/foo-agent 1.0", got)
			}
		})
	}
	// The stripped form still matches too: "foo-agent" names the agent
	// after the "meshcore/" part.
	cfg := &Config{ObserverRoleRules: []ObserverRoleRule{{FirmwarePrefix: "foo-agent", Role: ObserverRoleExitNode}}}
	if got := cfg.ObserverRoleFor("meshcore/foo-agent 1.0", ""); got != ObserverRoleExitNode {
		t.Errorf("rule foo-agent on meshcore/foo-agent 1.0 = %q, want exitnode", got)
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

// Over the API: a 0.7.12-shaped observer (the radio's firmware, the agent
// in client_version) is served exitnode/rule by both read paths, a
// companion on the same radio firmware is not, and a 0.7.12 observer that
// withdrew its role is served null/device.
func TestObserversRoleAPIClientVersion1293(t *testing.T) {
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

	now := time.Now().UTC().Format(time.RFC3339)
	seed := []struct{ id, client, role, seenAt interface{} }{
		{"agent-0712", client0712, nil, nil},
		{"companion-0712", "meshcoretomqtt/1.0.8.0", nil, nil},
		{"withdrawn-0712", client0712, "", now},
	}
	for _, s := range seed {
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count, firmware, client_version, role, role_seen_at)
			VALUES (?, ?, 'SJC', ?, '2026-01-01T00:00:00Z', 1, ?, ?, ?, ?)`, s.id, s.id, now, fw0712, s.client, s.role, s.seenAt); err != nil {
			t.Fatalf("seed %v: %v", s.id, err)
		}
	}
	want := map[string][2]interface{}{
		"agent-0712":     {"exitnode", "rule"},
		"companion-0712": {nil, nil},
		"withdrawn-0712": {nil, "device"},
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
