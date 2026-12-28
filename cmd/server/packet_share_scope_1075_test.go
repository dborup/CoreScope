package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// #1075 — a packet's known scope is in its share preview and its card.

// seedScopes adds transmissions.scope_name (as the ingestor's migration
// does) and sets it on the given packets.
func seedScopes(t *testing.T, scopes map[string]string) func(*DB) {
	return func(db *DB) {
		declared := make([]string, 0, len(scopes))
		for _, name := range scopes {
			declared = append(declared, name)
		}
		sampleScopeSupport(t, db, declared...)
		if !db.hasScopeName() {
			if _, err := db.conn.Exec(`ALTER TABLE transmissions ADD COLUMN scope_name TEXT DEFAULT NULL`); err != nil {
				t.Fatal(err)
			}
			db.hasScopeNameFlag.forceTrue()
		}
		for h, sc := range scopes {
			if _, err := db.conn.Exec(`UPDATE transmissions SET scope_name = ? WHERE hash = ?`, sc, h); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestPacketShare_ScopeInPreview(t *testing.T) {
	e := newPacketShareEnvSeeded(t, true, nil, seedScopes(t, map[string]string{
		psFlood:          "#dk",
		psFirstUncounted: "", // a code that matches no known scope
	}))

	// Scoped flood: description, alt text and card input.
	body := e.get("/p?packet=" + psFlood).Body.String()
	desc := mustMeta(t, body, "og:description")
	if !strings.Contains(desc, " · Scope: #dk") {
		t.Errorf("og:description lacks the scope: %q", desc)
	}
	if alt := mustMeta(t, body, "og:image:alt"); !strings.Contains(alt, "Scope: #dk.") {
		t.Errorf("og:image:alt lacks the scope: %q", alt)
	}
	ps := e.share(t, psFlood)
	if ps.in.Scope != "#dk" {
		t.Errorf("card scope %q, want #dk", ps.in.Scope)
	}
	// The card (v) changes with the scope.
	unscoped := ps.in
	unscoped.Scope = ""
	if e.c.version(ps.in) == e.c.version(unscoped) {
		t.Error("the scope is not part of v: a cached unscoped card would be served")
	}

	// Unscoped flood (empty scope_name) and direct (NULL): nothing.
	for _, h := range []string{psFirstUncounted, psDirect, psAdvert} {
		body := e.get("/p?packet=" + h).Body.String()
		for _, k := range []string{"og:description", "og:image:alt"} {
			if v := mustMeta(t, body, k); strings.Contains(v, "Scope") {
				t.Errorf("%s: %s names a scope for an unscoped packet: %q", h, k, v)
			}
		}
		if got := e.share(t, h).in.Scope; got != "" {
			t.Errorf("%s: card scope %q, want none", h, got)
		}
	}
}

// A direct packet that carries a scope name (the detail page would show it)
// shows it too: same source, same rule.
func TestPacketShare_ScopeSameSourceAsDetailPage(t *testing.T) {
	e := newPacketShareEnvSeeded(t, true, nil, seedScopes(t, map[string]string{psFlood: "#dk", psDirect: "#nord"}))
	for h, want := range map[string]string{psFlood: "#dk", psDirect: "#nord"} {
		var d struct {
			Packet struct {
				ScopeName string `json:"scope_name"`
			} `json:"packet"`
		}
		w := e.get("/api/packets/" + h)
		if err := json.Unmarshal(w.Body.Bytes(), &d); err != nil {
			t.Fatalf("%s: %v (%s)", h, err, w.Body.String())
		}
		if d.Packet.ScopeName != want {
			t.Fatalf("%s: detail scope_name %q, want %q", h, d.Packet.ScopeName, want)
		}
		if got := e.share(t, h).in.Scope; got != d.Packet.ScopeName {
			t.Errorf("%s: share scope %q disagrees with the detail page %q", h, got, d.Packet.ScopeName)
		}
	}
}

// The DB fallback (packet not in the store) reads the same column.
func TestPacketShareMeta_ScopeFromDB(t *testing.T) {
	e := newPacketShareEnvSeeded(t, true, nil, seedScopes(t, map[string]string{psFlood: "#dk"}))
	m, ok, err := e.srv.db.packetShareMeta(psFlood)
	if err != nil || !ok || m.Scope != "#dk" {
		t.Errorf("db meta %+v ok=%v err=%v", m, ok, err)
	}
	m, ok, err = e.srv.db.packetShareMeta(psDirect)
	if err != nil || !ok || m.Scope != "" {
		t.Errorf("db meta for an unscoped packet %+v ok=%v err=%v", m, ok, err)
	}
	// A schema without the column still resolves.
	old := newPacketShareEnv(t, true, nil)
	if m, ok, err := old.srv.db.packetShareMeta(psFlood); err != nil || !ok || m.Scope != "" {
		t.Errorf("no-column meta %+v ok=%v err=%v", m, ok, err)
	}
}

func TestPacketShare_HostileScopeIsInert(t *testing.T) {
	evil := `<script>alert(1)</script>"><img src=x onerror=alert(2)>&amp;`
	e := newPacketShareEnvSeeded(t, true, nil, seedScopes(t, map[string]string{psFlood: evil}))
	if got := e.share(t, psFlood).in.Scope; got == "" || strings.ContainsAny(got, "<>") {
		t.Fatalf("the share sees scope %q: want the hostile text, without angle brackets", got)
	}
	body := e.get("/p?packet=" + psFlood).Body.String()
	for _, bad := range []string{"<script>alert", "<img", `"><img`, "onerror=alert(2)>"} {
		if strings.Contains(body, bad) {
			t.Errorf("%q survives in the document", bad)
		}
	}
	if d := mustMeta(t, body, "og:description"); !strings.Contains(d, "Scope: ") {
		t.Errorf("the hostile scope vanished instead of being inert text: %q", d)
	}
	// The card renders it without error.
	if w := e.get("/api/packets/" + psFlood + "/card.png"); w.Code != 200 {
		t.Errorf("card: %d", w.Code)
	}
}

// A very long scope name is clipped in the preview like the other names.
func TestPacketShare_LongScopeIsClipped(t *testing.T) {
	long := "#" + strings.Repeat("x", 500)
	e := newPacketShareEnvSeeded(t, true, nil, seedScopes(t, map[string]string{psFlood: long}))
	desc := mustMeta(t, e.get("/p?packet="+psFlood).Body.String(), "og:description")
	if strings.Contains(desc, long) {
		t.Errorf("an unbounded scope name reaches og:description (%d bytes)", len(desc))
	}
}
