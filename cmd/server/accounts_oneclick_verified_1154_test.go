package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1154 M3 — the server's read additions for the verified one-click link:
// GET /api/account/config says whether the flow is offered and how long
// the page waits (accounts.oneClickVerified), and GET /api/account marks an
// owner card whose node's current name still carries one of this account's
// own link codes (nameCarriesCode). Nothing is written.

// proof1154 inserts a link code row (test fixture only; the ingestor is the
// only writer of account_proofs in production).
func (e *acc1018Env) proof1154(n int, aid, pk, code, status string, expiresAt int64) {
	e.t.Helper()
	var provenAt interface{}
	if status == "proven" {
		provenAt = e.now.UnixMilli()
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, proven_at, batch_id)
		VALUES (?, 'link', ?, ?, ?, ?, ?, ?, ?, ?)`, fmt.Sprintf("%016x", 0x1154000+n), aid, pk, code, status, e.now.UnixMilli(), expiresAt, provenAt,
		fmt.Sprintf("%016x", 0x1154000+n)); err != nil {
		e.t.Fatal(err)
	}
}

func (e *acc1018Env) account1154(tok string) AccountResponse {
	e.t.Helper()
	w := e.req("GET", "/api/account", "", withCookie(tok))
	var acc AccountResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &acc) != nil {
		e.t.Fatalf("account: %d %s", w.Code, w.Body)
	}
	return acc
}

func carriesByNode(acc AccountResponse) map[string]bool {
	out := map[string]bool{}
	for _, l := range acc.Links {
		out[l.PubKey] = l.NameCarriesCode
	}
	return out
}

func TestOneClickVerified1154_NameCarriesCode(t *testing.T) {
	e, tok := linksEnv(t, nil)
	other := e.signedInAs(linkSecondCompanion, accOtherAID, "e000000000000009")
	live, gone := e.now.Add(time.Hour).UnixMilli(), e.now.Add(-time.Millisecond).UnixMilli()
	nodes := []struct{ pk, name string }{
		{pk789("1"), "Hilltop 7KX9QM"},              // my pending code, a whole token
		{pk789("2"), "Club 4MNP2R"},                 // my proven code (the restore failed)
		{pk789("3"), "Mast"},                        // my pending code, but the name was restored
		{pk789("4"), "Shared 9ZZZZ9"},               // the other account's pending code, a node we both own
		{pk789("5"), "Tower7KX9QN"},                 // my code glued to a word: not a whole token
		{pk789("6"), "Ridge 7KX9QNX"},               // my code with a trailing letter: not a whole token
		{pk789("7"), "Old 3PQR8T"},                  // my pending code, ran out
		{pk789("8"), "Pier 8HJK2M"},                 // my code issued for node 9, not this one
		{pk789("9"), "Bay"},                         // has the code node 8 carries
		{pk789("c"), "Quay 5TVW3X Annex"},           // my pending code in the middle
		{pk789("d"), "Weir 6HJK4P"},                 // my pending code, in its last millisecond
		{pk789("e"), "Lock 7LMN5Q"},                 // a sign-in code of mine, not a link code
		{pk789("f"), "Windmill on the hill 2WXY6R"}, // 27 bytes: past the 23 of a node with a position
	}
	for i, n := range nodes {
		e.addNode(n.pk, n.name, "repeater", true)
		e.linkFixture(lnkID(i+1), accAID, n.pk, account.TierSelfReported, e.now.Add(-time.Hour))
	}
	e.linkFixture(lnkID(50), accOtherAID, pk789("4"), account.TierVerified, e.now.Add(-time.Hour))
	e.linkFixture(lnkID(51), accOtherAID, pk789("1"), account.TierVerified, e.now.Add(-time.Hour))
	e.proof1154(1, accAID, pk789("1"), "7KX9QM", "pending", live)
	e.proof1154(2, accAID, pk789("2"), "4MNP2R", "proven", gone) // proven: the code's expiry no longer matters
	e.proof1154(3, accAID, pk789("3"), "2ABC3D", "pending", live)
	e.proof1154(4, accOtherAID, pk789("4"), "9ZZZZ9", "pending", live)
	e.proof1154(5, accAID, pk789("5"), "7KX9QN", "pending", live)
	e.proof1154(6, accAID, pk789("6"), "7KX9QN", "pending", live)
	e.proof1154(7, accAID, pk789("7"), "3PQR8T", "pending", gone)
	e.proof1154(8, accAID, pk789("9"), "8HJK2M", "pending", live)
	e.proof1154(9, accAID, pk789("c"), "5TVW3X", "pending", live)
	e.proof1154(10, accAID, pk789("3"), "6EFG7H", "expired", live) // a swept code never counts

	e.proof1154(11, accAID, pk789("d"), "6HJK4P", "pending", e.now.UnixMilli())
	e.proof1154(12, accAID, pk789("e"), "7LMN5Q", "pending", live)
	if _, err := e.srv.db.conn.Exec(`UPDATE account_proofs SET kind = 'identity' WHERE code = '7LMN5Q'`); err != nil {
		t.Fatal(err)
	}
	e.proof1154(13, accAID, pk789("f"), "2WXY6R", "pending", live)

	got := carriesByNode(e.account1154(tok))
	want := map[string]bool{pk789("1"): true, pk789("2"): true, pk789("3"): false, pk789("4"): false, pk789("5"): false,
		pk789("6"): false, pk789("7"): false, pk789("8"): false, pk789("9"): false, pk789("c"): true,
		pk789("d"): true, pk789("e"): false, pk789("f"): true}
	if len(got) != len(want) {
		t.Fatalf("links %v", got)
	}
	for pk, w := range want {
		if got[pk] != w {
			t.Errorf("node %s… (%q): nameCarriesCode %v, want %v", pk[:8], nodeName1154(nodes, pk), got[pk], w)
		}
	}
	// The other account sees only its own code: true for the shared node
	// carrying its code, false for node 1 although node 1 carries mine.
	o := carriesByNode(e.account1154(other))
	if !o[pk789("4")] || o[pk789("1")] || len(o) != 2 {
		t.Fatalf("other account: %v", o)
	}
	// The answer carries the flag, never a code: a node whose name is
	// unchanged since its code was issued names no code anywhere.
	if body := e.req("GET", "/api/account", "", withCookie(tok)).Body.String(); strings.Contains(body, "2ABC3D") {
		t.Errorf("GET /api/account names a code: %s", body)
	}
}

func nodeName1154(nodes []struct{ pk, name string }, pk string) string {
	for _, n := range nodes {
		if n.pk == pk {
			return n.name
		}
	}
	return ""
}

// Absent from the JSON when false (like objectionOpen), present when true.
func TestOneClickVerified1154_NameCarriesCodeJSON(t *testing.T) {
	e, tok := linksEnv(t, nil)
	e.addNode(pk789("1"), "Hilltop 7KX9QM", "repeater", true)
	e.addNode(pk789("2"), "Club", "room", false)
	e.linkFixture(lnkID(1), accAID, pk789("1"), account.TierVerified, e.now.Add(-time.Hour))
	e.linkFixture(lnkID(2), accAID, pk789("2"), account.TierVerified, e.now.Add(-time.Hour))
	e.proof1154(1, accAID, pk789("1"), "7KX9QM", "proven", e.now.UnixMilli())
	var raw struct {
		Links []map[string]json.RawMessage `json:"links"`
	}
	if err := json.Unmarshal(e.req("GET", "/api/account", "", withCookie(tok)).Body.Bytes(), &raw); err != nil || len(raw.Links) != 2 {
		t.Fatalf("links %v %v", raw.Links, err)
	}
	if v, ok := raw.Links[0]["nameCarriesCode"]; !ok || string(v) != "true" {
		t.Errorf("node with the code: nameCarriesCode %s (present %v)", v, ok)
	}
	if _, ok := raw.Links[1]["nameCarriesCode"]; ok {
		t.Error("node without the code: nameCarriesCode present")
	}
}

// GET /api/account/config: oneClickVerified needs accounts on and the
// switch; the wait is always the resolved value.
func TestOneClickVerified1154_Config(t *testing.T) {
	for name, tc := range map[string]struct {
		ac   *account.Config
		on   bool
		wait int
	}{
		"accounts off, switch on": {&account.Config{OneClickVerified: &account.OneClickVerifiedConfig{Enabled: true, WaitSeconds: 300}}, false, 300},
		"accounts on, unset":      {accountsOn(nil), false, 180},
		"accounts on, switch off": {accountsOn(func(c *account.Config) { c.OneClickVerified = &account.OneClickVerifiedConfig{WaitSeconds: 600} }), false, 600},
		"accounts on, switch on":  {accountsOn(func(c *account.Config) { c.OneClickVerified = &account.OneClickVerifiedConfig{Enabled: true} }), true, 180},
		"wait 60": {accountsOn(func(c *account.Config) {
			c.OneClickVerified = &account.OneClickVerifiedConfig{Enabled: true, WaitSeconds: 60}
		}), true, 60},
		"wait 900": {accountsOn(func(c *account.Config) {
			c.OneClickVerified = &account.OneClickVerifiedConfig{Enabled: true, WaitSeconds: 900}
		}), true, 900},
		"wait 59 is the default": {accountsOn(func(c *account.Config) {
			c.OneClickVerified = &account.OneClickVerifiedConfig{Enabled: true, WaitSeconds: 59}
		}), true, 180},
		"wait 901 is the default": {accountsOn(func(c *account.Config) {
			c.OneClickVerified = &account.OneClickVerifiedConfig{Enabled: true, WaitSeconds: 901}
		}), true, 180},
	} {
		t.Run(name, func(t *testing.T) {
			e := newAcc1018Env(t, accountAdminKey, tc.ac)
			w := e.req("GET", "/api/account/config", "")
			var raw map[string]json.RawMessage
			if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &raw) != nil {
				t.Fatalf("%d %s", w.Code, w.Body)
			}
			if string(raw["oneClickVerified"]) != fmt.Sprint(tc.on) || string(raw["oneClickVerifiedWaitSeconds"]) != fmt.Sprint(tc.wait) {
				t.Fatalf("oneClickVerified %s wait %s, want %v %d", raw["oneClickVerified"], raw["oneClickVerifiedWaitSeconds"], tc.on, tc.wait)
			}
		})
	}
}

// The real config.json path: the exact key switches it on, a variant
// spelling does not, and a wrong JSON type stops the start (#1527) naming
// the field.
func TestOneClickVerified1154_ConfigFile(t *testing.T) {
	for name, tc := range map[string]struct {
		body string
		on   bool
		wait int
	}{
		"absent":         {`{"accounts": {"enabled": true}}`, false, 180},
		"on":             {`{"accounts": {"oneClickVerified": {"enabled": true, "waitSeconds": 240}}}`, true, 240},
		"variant gate":   {`{"accounts": {"oneClickVerified": {"Enabled": true}}}`, false, 180},
		"out of range":   {`{"accounts": {"oneClickVerified": {"enabled": true, "waitSeconds": 30}}}`, true, 180},
		"explicit false": {`{"accounts": {"oneClickVerified": {"enabled": false, "waitSeconds": 900}}}`, false, 900},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(tc.body), 0o644); err != nil {
				t.Fatal(err)
			}
			cfg, err := LoadConfig(dir)
			if err != nil {
				t.Fatal(err)
			}
			if cfg.Accounts.OneClickVerifiedOn() != tc.on || cfg.Accounts.OneClickVerifiedWaitSeconds() != tc.wait {
				t.Fatalf("on %v wait %d, want %v %d", cfg.Accounts.OneClickVerifiedOn(), cfg.Accounts.OneClickVerifiedWaitSeconds(), tc.on, tc.wait)
			}
		})
	}
	assertConfigStopFor(t, `{"accounts": {"oneClickVerified": {"enabled": "true"}}}`, "accounts.oneClickVerified.enabled")
	assertConfigStopFor(t, `{"accounts": {"oneClickVerified": {"waitSeconds": "300"}}}`, "accounts.oneClickVerified.waitSeconds")
	assertConfigStopFor(t, `{"accounts": {"oneClickVerified": {"waitSeconds": 180.5}}}`, "accounts.oneClickVerified.waitSeconds")
}

// GET /api/account at the most links an account may have
// (account.HardMaxLinkedNodes), each node with this account's pending and
// proven code and the other owners' pending codes. Opt-in (it seeds 1000
// nodes; CORESCOPE_BENCH_1154_LINKS=n for fewer): CORESCOPE_BENCH_1154=1 go test -run TestOneClickVerified1154_AccountCost -v.
func TestOneClickVerified1154_AccountCost(t *testing.T) {
	if os.Getenv("CORESCOPE_BENCH_1154") != "1" {
		t.Skip("set CORESCOPE_BENCH_1154=1 to measure GET /api/account at 1000 links")
	}
	n := account.HardMaxLinkedNodes
	if v, err := strconv.Atoi(os.Getenv("CORESCOPE_BENCH_1154_LINKS")); err == nil && v > 0 && v <= n {
		n = v
	}
	e, tok := linksEnv(t, func(c *account.Config) { c.MaxLinkedNodes = account.HardMaxLinkedNodes })
	tx, err := e.srv.db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	live := e.now.Add(time.Hour).UnixMilli()
	for i := 0; i < n; i++ {
		pk := fmt.Sprintf("%064x", 0x1154_0000_0000+i)
		name := fmt.Sprintf("Node %04d", i)
		if i%2 == 0 {
			name += " 7KX9Q0"
		}
		tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES (?, ?, 'repeater', 55.6, 12.5, datetime('now'), datetime('now'), 1)`, pk, name)
		tx.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at) VALUES (?, ?, ?, 'verified', 'manual', 'active', 'ab', ?)`,
			fmt.Sprintf("%032x", 0x1154_0000+i), accAID, pk, e.now.UnixMilli())
		for k, st := range []string{"pending", "proven", "pending", "pending"} {
			aid := accAID
			if k >= 2 {
				aid = accOtherAID
			}
			if _, err := tx.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, proven_at) VALUES (?, 'link', ?, ?, ?, ?, ?, ?, ?)`,
				fmt.Sprintf("%016x", 0x1154_0000*4+i*4+k), aid, pk, fmt.Sprintf("7KX9Q%d", k), st, e.now.UnixMilli(), live, map[bool]interface{}{true: e.now.UnixMilli()}[st == "proven"]); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if got := len(e.account1154(tok).Links); got != n {
		t.Fatalf("links %d", got)
	}
	res := testing.Benchmark(func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			if w := e.req("GET", "/api/account", "", withCookie(tok)); w.Code != http.StatusOK {
				b.Fatal(w.Code)
			}
		}
	})
	t.Logf("GET /api/account, %d links: %s (%v per request)", n, res, time.Duration(res.NsPerOp()))
}
