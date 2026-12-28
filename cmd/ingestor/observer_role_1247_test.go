package main

import (
	"database/sql"
	"encoding/json"
	"strings"
	"testing"
)

// #1247 M1: the observer's self-reported `role` key in its /status JSON.
// A present key is the device speaking (stored, role_seen_at stamped); a
// present-but-empty key clears the stored role; a missing key keeps it.

func roleMsg(t *testing.T, payload string) map[string]interface{} {
	t.Helper()
	var m map[string]interface{}
	if err := json.Unmarshal([]byte(payload), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestExtractObserverMetaRole1247(t *testing.T) {
	cases := []struct {
		name    string
		payload string
		want    *string // nil: the key counts as missing
		nilMeta bool    // the whole meta is nil (nothing else in the message)
	}{
		{"exitnode", `{"role":"exitnode"}`, strPtr("exitnode"), false},
		{"trimmed", `{"role":"  exitnode \t"}`, strPtr("exitnode"), false},
		{"empty clears", `{"role":""}`, strPtr(""), false},
		{"blank clears", `{"role":"   "}`, strPtr(""), false},
		{"unknown kept as-is", `{"role":"Gateway-X"}`, strPtr("Gateway-X"), false},
		{"missing", `{"model":"Heltec V3"}`, nil, false},
		{"missing, nothing else", `{"origin":"x"}`, nil, true},
		{"json null is missing", `{"role":null,"model":"m"}`, nil, false},
		{"number is missing", `{"role":1,"model":"m"}`, nil, false},
		{"bool is missing", `{"role":true,"model":"m"}`, nil, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			meta := extractObserverMeta(roleMsg(t, c.payload))
			if c.nilMeta {
				if meta != nil {
					t.Fatalf("meta = %+v, want nil", meta)
				}
				return
			}
			if meta == nil {
				t.Fatal("meta = nil: a present role key alone must count as data")
			}
			switch {
			case c.want == nil && meta.Role != nil:
				t.Fatalf("Role = %q, want nil (missing)", *meta.Role)
			case c.want != nil && meta.Role == nil:
				t.Fatalf("Role = nil, want %q", *c.want)
			case c.want != nil && *meta.Role != *c.want:
				t.Fatalf("Role = %q, want %q", *meta.Role, *c.want)
			}
		})
	}
}

func strPtr(s string) *string { return &s }

type storedRole struct {
	role   sql.NullString
	seenAt sql.NullString
}

func readRole(t *testing.T, s *Store, id string) storedRole {
	t.Helper()
	var r storedRole
	if err := s.db.QueryRow(`SELECT role, role_seen_at FROM observers WHERE id = ?`, id).Scan(&r.role, &r.seenAt); err != nil {
		t.Fatal(err)
	}
	return r
}

func liveStatus(store *Store, id, body string) {
	handleMessage(store, "test", MQTTSource{Name: "test"},
		liveStatusMsg("meshcore/LAX/"+id+"/status", `{"origin":"`+id+`"`+body+`}`),
		nil, nil, &Config{})
}

func TestObserverRoleStore1247(t *testing.T) {
	store := newTestStore(t)
	const id = "obs-exit"

	// A new observer that reports the role is created with it.
	liveStatus(store, id, `,"role":"exitnode"`)
	r := readRole(t, store, id)
	if !r.role.Valid || r.role.String != "exitnode" {
		t.Fatalf("role = %+v, want exitnode", r.role)
	}
	if !r.seenAt.Valid || r.seenAt.String == "" {
		t.Fatalf("role_seen_at = %+v, want a timestamp", r.seenAt)
	}

	// A missing key keeps the stored value and its timestamp.
	if _, err := store.db.Exec(`UPDATE observers SET role_seen_at = '2026-01-01T00:00:00Z' WHERE id = ?`, id); err != nil {
		t.Fatal(err)
	}
	liveStatus(store, id, `,"noise_floor":-100`)
	r = readRole(t, store, id)
	if !r.role.Valid || r.role.String != "exitnode" {
		t.Fatalf("after a status without the key: role = %+v, want exitnode kept", r.role)
	}
	if r.seenAt.String != "2026-01-01T00:00:00Z" {
		t.Fatalf("after a status without the key: role_seen_at = %q, want unchanged", r.seenAt.String)
	}

	// A data packet's upsert (meta nil) keeps it too.
	if err := store.UpsertObserver(id, id, "LAX", nil); err != nil {
		t.Fatal(err)
	}
	if r = readRole(t, store, id); r.role.String != "exitnode" {
		t.Fatalf("after a nil-meta upsert: role = %+v, want exitnode kept", r.role)
	}

	// An empty role clears the value; the device still spoke, so
	// role_seen_at moves on and stays non-NULL.
	liveStatus(store, id, `,"role":""`)
	r = readRole(t, store, id)
	if r.role.Valid {
		t.Fatalf("after role \"\": role = %q, want NULL", r.role.String)
	}
	if !r.seenAt.Valid || r.seenAt.String == "2026-01-01T00:00:00Z" {
		t.Fatalf("after role \"\": role_seen_at = %+v, want a fresh timestamp", r.seenAt)
	}

	// An unknown value is stored as-is.
	liveStatus(store, id, `,"role":"Gateway-X"`)
	if r = readRole(t, store, id); r.role.String != "Gateway-X" {
		t.Fatalf("unknown value: role = %+v, want Gateway-X stored as-is", r.role)
	}

	// The value is bounded like the other display fields.
	liveStatus(store, id, `,"role":"`+strings.Repeat("x", 500)+`"`)
	if r = readRole(t, store, id); len([]rune(r.role.String)) != maxObserverRoleRunes {
		t.Fatalf("long role stored with %d runes, want %d", len([]rune(r.role.String)), maxObserverRoleRunes)
	}

	// An observer that never reported the key has neither column set.
	liveStatus(store, "obs-plain", `,"noise_floor":-100`)
	if r = readRole(t, store, "obs-plain"); r.role.Valid || r.seenAt.Valid {
		t.Fatalf("never reported: role/role_seen_at = %+v, want NULL/NULL", r)
	}
}

// The retained path applies the role like its other metadata, never
// clears role_seen_at, and only stamps it when it was never set.
func TestObserverRoleRetained1247(t *testing.T) {
	store := newTestStore(t)
	const id = "obs-ret"
	seedObserver(t, store, id, 60)

	retained := func(body string) {
		handleMessage(store, "test", MQTTSource{Name: "test"},
			retainedStatusMsg("meshcore/LAX/"+id+"/status", `{"origin":"`+id+`"`+body+`}`),
			nil, nil, &Config{})
	}

	retained(`,"role":"exitnode"`)
	r := readRole(t, store, id)
	if r.role.String != "exitnode" || !r.seenAt.Valid {
		t.Fatalf("retained role: %+v, want exitnode with a timestamp", r)
	}

	if _, err := store.db.Exec(`UPDATE observers SET role_seen_at = '2026-01-01T00:00:00Z' WHERE id = ?`, id); err != nil {
		t.Fatal(err)
	}
	retained(`,"noise_floor":-90`)
	if r = readRole(t, store, id); r.role.String != "exitnode" || r.seenAt.String != "2026-01-01T00:00:00Z" {
		t.Fatalf("retained without the key: %+v, want both kept", r)
	}

	// A replay is not a sign of life: it clears the role but keeps the
	// earlier timestamp instead of stamping the restart time.
	retained(`,"role":""`)
	if r = readRole(t, store, id); r.role.Valid || r.seenAt.String != "2026-01-01T00:00:00Z" {
		t.Fatalf("retained role \"\": %+v, want NULL role and the old timestamp", r)
	}
}

// A Scout says "exitnode" only on MeshView's own connection; on a
// connection to another service the release firmware reports what it is
// built into ("repeater", "room_server", "companion"). With the gateway on
// and gateway.sources listing MeshView's sources, a status through any
// other source does not overwrite the stored role with such a value: only
// "exitnode" (any case) and "" count from there, so a device can always
// withdraw the mark itself. Without the gateway, or with no sources listed,
// every source counts as before.
func TestObserverRoleFromAnotherSource(t *testing.T) {
	const id = "obs-scout"
	status := func(store *Store, cfg *Config, source string, retained bool, body string) {
		t.Helper()
		topic, payload := "meshcore/LAX/"+id+"/status", `{"origin":"`+id+`"`+body+`}`
		m := liveStatusMsg(topic, payload)
		if retained {
			m = retainedStatusMsg(topic, payload)
		}
		handleMessage(store, "test", MQTTSource{Name: source}, m, nil, nil, cfg)
	}
	role := func(store *Store) string {
		t.Helper()
		r := readRole(t, store, id)
		if !r.role.Valid {
			return "NULL"
		}
		return r.role.String
	}
	gw := gatewayTestConfig()

	t.Run("gateway on: another source keeps the stored exitnode", func(t *testing.T) {
		store := newTestStore(t)
		status(store, gw, gwSource, false, `,"role":"exitnode"`)
		if _, err := store.db.Exec(`UPDATE observers SET role_seen_at = '2026-01-01T00:00:00Z' WHERE id = ?`, id); err != nil {
			t.Fatal(err)
		}
		for _, v := range []string{"repeater", "room_server", "companion", "Gateway-X"} {
			status(store, gw, "other", false, `,"role":"`+v+`","noise_floor":-100`)
			if got := role(store); got != "exitnode" {
				t.Fatalf("after %q through another source: role %s, want exitnode kept", v, got)
			}
		}
		status(store, gw, "other", true, `,"role":"repeater"`)
		if got := role(store); got != "exitnode" {
			t.Fatalf("after a retained repeater through another source: role %s, want exitnode kept", got)
		}
		if r := readRole(t, store, id); r.seenAt.String != "2026-01-01T00:00:00Z" {
			t.Fatalf("role_seen_at = %q, want unchanged: the ignored role is not the device speaking here", r.seenAt.String)
		}
	})
	t.Run("gateway on: exitnode and empty count from any source", func(t *testing.T) {
		store := newTestStore(t)
		status(store, gw, "other", false, `,"role":"ExitNode"`)
		if got := role(store); got != "ExitNode" {
			t.Fatalf("exitnode through another source: role %s, want it stored", got)
		}
		status(store, gw, "other", false, `,"role":""`)
		if got := role(store); got != "NULL" {
			t.Fatalf("empty through another source: role %s, want it cleared", got)
		}
	})
	t.Run("gateway on: a listed source decides alone", func(t *testing.T) {
		store := newTestStore(t)
		status(store, gw, gwSource, false, `,"role":"exitnode"`)
		status(store, gw, gwSource, false, `,"role":"repeater"`)
		if got := role(store); got != "repeater" {
			t.Fatalf("repeater through a listed source: role %s, want it stored", got)
		}
	})
	noSources := gatewayTestConfig()
	noSources.Gateway.Sources = nil
	for _, c := range []struct {
		name string
		cfg  *Config
	}{{"gateway off", &Config{}}, {"no sources listed", noSources}} {
		t.Run(c.name+": every source counts as before", func(t *testing.T) {
			store := newTestStore(t)
			status(store, c.cfg, gwSource, false, `,"role":"exitnode"`)
			status(store, c.cfg, "other", false, `,"role":"repeater"`)
			if got := role(store); got != "repeater" {
				t.Fatalf("role %s, want repeater", got)
			}
		})
	}
}

// The migration adds both columns to an existing observers table whose rows
// predate it, and leaves those rows unreported (NULL/NULL).
func TestObserverRoleMigrationExistingDB1247(t *testing.T) {
	store := newTestStore(t)
	liveStatus(store, "obs-old", `,"noise_floor":-100`)
	if _, err := store.db.Exec(`ALTER TABLE observers DROP COLUMN role_seen_at`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec(`ALTER TABLE observers DROP COLUMN role`); err != nil {
		t.Fatal(err)
	}
	path := store.path
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenStore(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	t.Cleanup(func() { reopened.Close() })
	if r := readRole(t, reopened, "obs-old"); r.role.Valid || r.seenAt.Valid {
		t.Fatalf("pre-existing row after migration: %+v, want NULL/NULL", r)
	}
	liveStatus(reopened, "obs-old", `,"role":"exitnode"`)
	if r := readRole(t, reopened, "obs-old"); r.role.String != "exitnode" {
		t.Fatalf("after migration: role = %+v, want exitnode", r.role)
	}
}
