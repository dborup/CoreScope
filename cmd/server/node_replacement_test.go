package main

// #1340 M3 — the replaced-hardware hint. The rule (findNodeReplacements)
// is tested as a pure function, then the API: GET /api/nodes/{pubkey}
// carries replacement on both keys' answers, the inactive 404 carries it
// too, and hidden or blacklisted keys never appear on either side.

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// rpNow is the "now" of the rule tests; rpT(h) is h hours before it.
var rpNow = time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

func rpT(hoursAgo float64) time.Time {
	return rpNow.Add(-time.Duration(hoursAgo * float64(time.Hour)))
}

// rpCand is a candidate at (56.0, 9.0) plus dNorthM metres north.
func rpCand(key, name, role string, dNorthM float64, first, last time.Time) replacementCand {
	return replacementCand{
		Key: key, Name: name, Role: role,
		Lat: 56.0 + dNorthM/111195.0, Lon: 9.0, HasPos: true,
		First: first, Last: last, HasFirst: true, HasLast: true,
	}
}

func rpPairs(cands []replacementCand) map[string]string {
	out := map[string]string{}
	for _, p := range findNodeReplacements(cands, rpNow) {
		out[p.Old] = p.New
	}
	return out
}

// The issue's pattern: the old key goes silent, the new one starts 4 minutes
// later with the same name, role and position (a few metres of jitter).
func TestReplacementRule_SwapMatches(t *testing.T) {
	got := rpPairs([]replacementCand{
		rpCand("old", "DK_Hill_OBS", "repeater", 0, rpT(2000), rpT(200)),
		rpCand("new", "DK_Hill_OBS", "repeater", 30, rpT(200-0.07), rpT(0.1)),
	})
	if got["old"] != "new" || len(got) != 1 {
		t.Fatalf("want old->new, got %v", got)
	}
}

func TestReplacementRule_Rejections(t *testing.T) {
	base := func() []replacementCand {
		return []replacementCand{
			rpCand("old", "Hill", "repeater", 0, rpT(2000), rpT(200)),
			rpCand("new", "Hill", "repeater", 0, rpT(199), rpT(1)),
		}
	}
	cases := []struct {
		name string
		mod  func(c []replacementCand) []replacementCand
	}{
		{"position differs (150 m)", func(c []replacementCand) []replacementCand { c[1].Lat += 150 / 111195.0; return c }},
		{"gap too long (25 h)", func(c []replacementCand) []replacementCand { c[1].First = rpT(175); return c }},
		{"different name", func(c []replacementCand) []replacementCand { c[1].Name = "Hill 2"; return c }},
		{"different role", func(c []replacementCand) []replacementCand { c[1].Role = "companion"; return c }},
		{"both still send (overlap)", func(c []replacementCand) []replacementCand { c[0].Last = rpT(0.5); c[1].First = rpT(100); return c }},
		{"old heard again after the new key appeared", func(c []replacementCand) []replacementCand { c[0].Last = rpT(150); c[1].First = rpT(170); return c }},
		{"old off for only a day (silent < 72 h)", func(c []replacementCand) []replacementCand { c[0].Last = rpT(24); c[1].First = rpT(23); return c }},
		{"old without position", func(c []replacementCand) []replacementCand { c[0].HasPos = false; return c }},
		{"new without position", func(c []replacementCand) []replacementCand { c[1].HasPos = false; return c }},
		{"empty name", func(c []replacementCand) []replacementCand { c[0].Name, c[1].Name = "", ""; return c }},
		{"unknown role", func(c []replacementCand) []replacementCand { c[0].Role, c[1].Role = "unknown", "unknown"; return c }},
		{"new first heard in the future (wrong clock)", func(c []replacementCand) []replacementCand {
			c[0].Last = rpNow.Add(48 * time.Hour)
			c[1].First = rpNow.Add(49 * time.Hour)
			c[1].Last = rpNow.Add(50 * time.Hour)
			return c
		}},
		{"new last heard in the future (wrong clock)", func(c []replacementCand) []replacementCand { c[1].Last = rpNow.Add(time.Hour); return c }},
		{"old last heard missing", func(c []replacementCand) []replacementCand { c[0].HasLast = false; return c }},
		{"new first heard missing", func(c []replacementCand) []replacementCand { c[1].HasFirst = false; return c }},
		{"second same-name new key in the window (ambiguous)", func(c []replacementCand) []replacementCand {
			return append(c, rpCand("new2", "Hill", "repeater", 20, rpT(190), rpT(2)))
		}},
		{"second same-name old key before the new one (ambiguous)", func(c []replacementCand) []replacementCand {
			return append(c, rpCand("old2", "Hill", "repeater", 20, rpT(3000), rpT(205)))
		}},
	}
	if got := rpPairs(base()); got["old"] != "new" {
		t.Fatalf("base case must match, got %v", got)
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := rpPairs(tc.mod(base())); len(got) != 0 {
				t.Fatalf("want no hint, got %v", got)
			}
		})
	}
}

// A key that went silent long ago still links to the key that took over
// within 24 h back then; a new key now does not link to it.
func TestReplacementRule_SilentLongAgo(t *testing.T) {
	got := rpPairs([]replacementCand{
		rpCand("a", "Mast", "repeater", 0, rpT(9000), rpT(5000)),
		rpCand("b", "Mast", "repeater", 0, rpT(4990), rpT(4000)),
	})
	if got["a"] != "b" {
		t.Fatalf("historic swap: want a->b, got %v", got)
	}
	got = rpPairs([]replacementCand{
		rpCand("a", "Mast", "repeater", 0, rpT(9000), rpT(5000)),
		rpCand("b", "Mast", "repeater", 0, rpT(10), rpT(1)),
	})
	if len(got) != 0 {
		t.Fatalf("new key long after the old went silent: want none, got %v", got)
	}
}

// Three keys in a row: each link is direct (a->b, b->c), never a->c.
func TestReplacementRule_ThreeKeysInARow(t *testing.T) {
	got := rpPairs([]replacementCand{
		rpCand("a", "Roof", "repeater", 0, rpT(5000), rpT(3000)),
		rpCand("b", "Roof", "repeater", 10, rpT(2995), rpT(1000)),
		rpCand("c", "Roof", "repeater", 20, rpT(990), rpT(200)),
	})
	if got["a"] != "b" || got["b"] != "c" || len(got) != 2 {
		t.Fatalf("want a->b and b->c, got %v", got)
	}
	// b lived only 10 hours: a has two keys inside its window (b and c)
	// and c has two old keys (a and b), so nobody gets a hint.
	got = rpPairs([]replacementCand{
		rpCand("a", "Roof", "repeater", 0, rpT(5000), rpT(300)),
		rpCand("b", "Roof", "repeater", 10, rpT(299), rpT(290)),
		rpCand("c", "Roof", "repeater", 20, rpT(289), rpT(1)),
	})
	if len(got) != 0 {
		t.Fatalf("ambiguous chain: want none, got %v", got)
	}
}

// A common name across the country: the swap in one town still matches,
// and nodes elsewhere with that name are not pulled in.
func TestReplacementRule_CommonNameElsewhere(t *testing.T) {
	c := []replacementCand{
		rpCand("old", "Repeater", "repeater", 0, rpT(2000), rpT(200)),
		rpCand("new", "Repeater", "repeater", 0, rpT(199), rpT(1)),
	}
	for i := 0; i < 10; i++ {
		c = append(c, rpCand(fmt.Sprintf("far%d", i), "Repeater", "repeater", float64(5000+1000*i), rpT(198), rpT(2)))
	}
	if got := rpPairs(c); got["old"] != "new" || len(got) != 1 {
		t.Fatalf("want only old->new, got %v", got)
	}
	// A name so common that the group passes the cap says nothing.
	c = c[:0]
	for i := 0; i <= replacementMaxGroup; i++ {
		c = append(c, rpCand(fmt.Sprintf("n%d", i), "Node", "companion", float64(i*10000), rpT(3000), rpT(2000)))
	}
	c = append(c, rpCand("old", "Node", "companion", -50000, rpT(2000), rpT(200)), rpCand("new", "Node", "companion", -50000, rpT(199), rpT(1)))
	if got := rpPairs(c); len(got) != 0 {
		t.Fatalf("name over the group cap: want none, got %v", got)
	}
}

// The name match is exact after trimming spaces; role through normalizeRole.
func TestReplacementRule_NameTrimRoleCase(t *testing.T) {
	got := rpPairs([]replacementCand{
		rpCand("old", " Hill ", "Repeater", 0, rpT(2000), rpT(200)),
		rpCand("new", "Hill", "repeater", 0, rpT(199), rpT(1)),
	})
	if got["old"] != "new" {
		t.Fatalf("want old->new, got %v", got)
	}
	if got := rpPairs([]replacementCand{
		rpCand("old", "hill", "repeater", 0, rpT(2000), rpT(200)),
		rpCand("new", "Hill", "repeater", 0, rpT(199), rpT(1)),
	}); len(got) != 0 {
		t.Fatalf("case differs: want none, got %v", got)
	}
}

// A companion adverts only when its user asks: its silence proves
// nothing, unless it uploads as an observer (the issue's example was one).
func TestReplacementRule_CompanionNeedsObserver(t *testing.T) {
	c := []replacementCand{
		rpCand("old", "Pocket", "companion", 0, rpT(2000), rpT(200)),
		rpCand("new", "Pocket", "companion", 0, rpT(199), rpT(1)),
	}
	if got := rpPairs(c); len(got) != 0 {
		t.Fatalf("plain companions: want none, got %v", got)
	}
	c[0].Observer = true
	if got := rpPairs(c); got["old"] != "new" {
		t.Fatalf("observer companion: want old->new, got %v", got)
	}
	for _, role := range []string{"room", "repeater"} {
		c := []replacementCand{
			rpCand("old", "R", role, 0, rpT(2000), rpT(200)),
			rpCand("new", "R", role, 0, rpT(199), rpT(1)),
		}
		if got := rpPairs(c); got["old"] != "new" {
			t.Fatalf("%s: want old->new, got %v", role, got)
		}
	}
}

// A same-name key that the data cannot rule out blocks the hint: no
// position, no readable time, or a time from a wrong clock.
func TestReplacementRule_UncertainSiblingBlocks(t *testing.T) {
	base := func() []replacementCand {
		return []replacementCand{
			rpCand("old", "Hill", "repeater", 0, rpT(2000), rpT(200)),
			rpCand("new", "Hill", "repeater", 0, rpT(199), rpT(1)),
		}
	}
	block := map[string]replacementCand{
		"no position, first heard in the window": func() replacementCand {
			c := rpCand("u", "Hill", "repeater", 0, rpT(195), rpT(2))
			c.HasPos = false
			return c
		}(),
		"no readable time": func() replacementCand {
			c := rpCand("u", "Hill", "repeater", 10, time.Time{}, time.Time{})
			c.HasFirst, c.HasLast = false, false
			return c
		}(),
		"a time in the future": rpCand("u", "Hill", "repeater", 10, rpT(195), rpNow.Add(5*time.Hour)),
		"no position, old key silent just before the new one": func() replacementCand {
			c := rpCand("u", "Hill", "repeater", 0, rpT(3000), rpT(201))
			c.HasPos = false
			return c
		}(),
	}
	for name, u := range block {
		t.Run(name, func(t *testing.T) {
			if got := rpPairs(append(base(), u)); len(got) != 0 {
				t.Fatalf("want none, got %v", got)
			}
		})
	}
	// Ruled out by what is known: far away, or times outside the window.
	keep := map[string]replacementCand{
		"no position, first heard long after": func() replacementCand {
			c := rpCand("u", "Hill", "repeater", 0, rpT(100), rpT(2))
			c.HasPos = false
			return c
		}(),
		"no readable time, 5 km away": func() replacementCand {
			c := rpCand("u", "Hill", "repeater", 5000, time.Time{}, time.Time{})
			c.HasFirst, c.HasLast = false, false
			return c
		}(),
	}
	for name, u := range keep {
		t.Run(name, func(t *testing.T) {
			if got := rpPairs(append(base(), u)); got["old"] != "new" {
				t.Fatalf("want old->new, got %v", got)
			}
		})
	}
}

// ---- API ----

func rpKey(c byte) string { return tlKey(c) }

func rpServer(t *testing.T, cfg *Config) (*Server, *mux.Router, *DB) {
	t.Helper()
	srv, router, db := timelineServer(t, cfg)
	return srv, router, db
}

func rpISO(t time.Time) string { return t.UTC().Format(time.RFC3339) }

func rpNodeDetail(t *testing.T, router *mux.Router, pk string) (int, NodeDetailResponse, nodeNotFoundResponse) {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/nodes/"+pk, nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	var ok NodeDetailResponse
	var nf nodeNotFoundResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			t.Fatalf("decode: %v", err)
		}
	} else if err := json.Unmarshal(w.Body.Bytes(), &nf); err != nil {
		t.Fatalf("decode 404: %v (%s)", err, w.Body.String())
	}
	return w.Code, ok, nf
}

// seedSwap writes an old key silent 10 days ago and a new key first heard
// 5 minutes later, both at the same place, with the given name.
func seedSwap(t *testing.T, db *DB, oldTable, oldPK, newPK, name string) (time.Time, time.Time) {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Second)
	oldLast := now.Add(-240 * time.Hour)
	newFirst := oldLast.Add(5 * time.Minute)
	tlInsert(t, db, oldTable, oldPK, name, "repeater", 56.1, 9.2, rpISO(now.Add(-2000*time.Hour)), rpISO(oldLast), 0)
	tlInsert(t, db, "nodes", newPK, name, "repeater", 56.1002, 9.2, rpISO(newFirst), rpISO(now.Add(-time.Hour)), 0)
	return oldLast, newFirst
}

func TestNodeDetailReplacement_BothSides(t *testing.T) {
	_, router, db := rpServer(t, nil)
	oldPK, newPK := rpKey('a'), rpKey('b')
	oldLast, newFirst := seedSwap(t, db, "nodes", oldPK, newPK, "Hill OBS")
	tlInsert(t, db, "nodes", rpKey('c'), "Lonely", "repeater", 55.0, 10.0, rpISO(time.Now().Add(-100*time.Hour)), rpISO(time.Now()), 0)

	code, oldResp, _ := rpNodeDetail(t, router, oldPK)
	if code != 200 || oldResp.Replacement == nil || oldResp.Replacement.ReplacedBy == nil {
		t.Fatalf("old key: want replacedBy, got %d %+v", code, oldResp.Replacement)
	}
	rb := oldResp.Replacement.ReplacedBy
	if rb.PublicKey != newPK || rb.Name != "Hill OBS" || rb.OldLastSeen != rpISO(oldLast) || rb.NewFirstSeen != rpISO(newFirst) {
		t.Fatalf("replacedBy = %+v", rb)
	}
	if oldResp.Replacement.Replaces != nil {
		t.Fatalf("old key must not have replaces: %+v", oldResp.Replacement.Replaces)
	}

	_, newResp, _ := rpNodeDetail(t, router, newPK)
	if newResp.Replacement == nil || newResp.Replacement.Replaces == nil || newResp.Replacement.Replaces.PublicKey != oldPK {
		t.Fatalf("new key: want replaces old, got %+v", newResp.Replacement)
	}
	if newResp.Replacement.ReplacedBy != nil {
		t.Fatalf("new key must not have replacedBy")
	}

	// The field is optional: absent (not null) on a node without a hint.
	req := httptest.NewRequest("GET", "/api/nodes/"+rpKey('c'), nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if _, has := raw["replacement"]; has {
		t.Fatalf("replacement must be omitted without a hint: %s", w.Body.String())
	}
}

// The old key retired to inactive_nodes: its inactive 404 still says what
// replaced it, and the new key links back.
func TestNodeDetailReplacement_InactiveOld(t *testing.T) {
	_, router, db := rpServer(t, nil)
	oldPK, newPK := rpKey('a'), rpKey('b')
	seedSwap(t, db, "inactive_nodes", oldPK, newPK, "Hill OBS")

	code, _, nf := rpNodeDetail(t, router, oldPK)
	if code != 404 || nf.InactiveNode == nil {
		t.Fatalf("want the inactive 404, got %d %+v", code, nf)
	}
	if nf.Replacement == nil || nf.Replacement.ReplacedBy == nil || nf.Replacement.ReplacedBy.PublicKey != newPK {
		t.Fatalf("inactive 404: want replacedBy new, got %+v", nf.Replacement)
	}
	_, newResp, _ := rpNodeDetail(t, router, newPK)
	if newResp.Replacement == nil || newResp.Replacement.Replaces == nil || newResp.Replacement.Replaces.PublicKey != oldPK {
		t.Fatalf("new key: want replaces old, got %+v", newResp.Replacement)
	}
}

// Hidden and blacklisted keys never appear in a hint, on either side.
func TestNodeDetailReplacement_HiddenNeverShown(t *testing.T) {
	t.Run("old blacklisted", func(t *testing.T) {
		oldPK, newPK := rpKey('a'), rpKey('b')
		_, router, db := rpServer(t, &Config{Port: 3000, NodeBlacklist: []string{oldPK}})
		seedSwap(t, db, "nodes", oldPK, newPK, "Hill")
		_, resp, _ := rpNodeDetail(t, router, newPK)
		if resp.Replacement != nil {
			t.Fatalf("blacklisted old key leaked: %+v", resp.Replacement)
		}
	})
	t.Run("new blacklisted", func(t *testing.T) {
		oldPK, newPK := rpKey('a'), rpKey('b')
		_, router, db := rpServer(t, &Config{Port: 3000, NodeBlacklist: []string{newPK}})
		seedSwap(t, db, "nodes", oldPK, newPK, "Hill")
		_, resp, _ := rpNodeDetail(t, router, oldPK)
		if resp.Replacement != nil {
			t.Fatalf("blacklisted new key leaked: %+v", resp.Replacement)
		}
	})
	t.Run("hidden name prefix", func(t *testing.T) {
		oldPK, newPK := rpKey('a'), rpKey('b')
		_, router, db := rpServer(t, &Config{Port: 3000, HiddenNamePrefixes: []string{"secret"}})
		seedSwap(t, db, "nodes", oldPK, newPK, "secret Hill")
		for _, pk := range []string{oldPK, newPK} {
			if code, resp, _ := rpNodeDetail(t, router, pk); code == 200 && resp.Replacement != nil {
				t.Fatalf("hidden node leaked: %+v", resp.Replacement)
			}
		}
	})
	t.Run("blacklist added after the cache was built", func(t *testing.T) {
		oldPK, newPK := rpKey('a'), rpKey('b')
		cfg := &Config{Port: 3000}
		srv, router, db := rpServer(t, cfg)
		seedSwap(t, db, "nodes", oldPK, newPK, "Hill")
		if _, resp, _ := rpNodeDetail(t, router, newPK); resp.Replacement == nil {
			t.Fatal("precondition: hint before the blacklist")
		}
		srv.cfg.SetNodeBlacklist([]string{oldPK})
		if _, resp, _ := rpNodeDetail(t, router, newPK); resp.Replacement != nil {
			t.Fatalf("hint survived a new blacklist entry: %+v", resp.Replacement)
		}
	})
}

// An observer's uploads count as heard: a companion observer whose old key
// still uploads after the new key appeared is two stations.
func TestNodeDetailReplacement_ObserverUploads(t *testing.T) {
	for _, tc := range []struct {
		name      string
		uploadAgo time.Duration // the old key's last upload, before now
		want      bool
	}{
		{"uploads stopped with its adverts", 240 * time.Hour, true},
		{"still uploads", time.Minute, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, router, db := rpServer(t, nil)
			oldPK, newPK := rpKey('a'), rpKey('b')
			now := time.Now().UTC().Truncate(time.Second)
			oldLast := now.Add(-240 * time.Hour)
			tlInsert(t, db, "nodes", oldPK, "Hill OBS", "companion", 56.1, 9.2, rpISO(now.Add(-2000*time.Hour)), rpISO(oldLast), 0)
			tlInsert(t, db, "nodes", newPK, "Hill OBS", "companion", 56.1, 9.2, rpISO(oldLast.Add(4*time.Minute)), rpISO(now), 0)
			if _, err := db.conn.Exec(`INSERT INTO observers (id, name, last_seen) VALUES (?, 'Hill OBS', ?), (?, 'Hill OBS', ?)`,
				strings.ToUpper(oldPK), rpISO(now.Add(-tc.uploadAgo)), strings.ToUpper(newPK), rpISO(now)); err != nil {
				t.Fatal(err)
			}
			_, resp, _ := rpNodeDetail(t, router, newPK)
			if got := resp.Replacement != nil; got != tc.want {
				t.Fatalf("hint = %v, want %v (%+v)", got, tc.want, resp.Replacement)
			}
		})
	}
}

// A failed build is served as "no hint" for nodeReplacementErrTTL, not
// retried by every node view.
func TestNodeReplacementIndex_FailureCached(t *testing.T) {
	srv, _, db := rpServer(t, nil)
	if _, err := db.conn.Exec(`ALTER TABLE nodes RENAME TO nodes_gone`); err != nil {
		t.Fatal(err)
	}
	builds := 0
	nodeReplacementBuildHook = func() { builds++ }
	defer func() { nodeReplacementBuildHook = nil }()
	for i := 0; i < 3; i++ {
		if _, err := srv.nodeReplacementIndex(); err == nil {
			t.Fatal("want the build error")
		}
		if h := srv.nodeReplacementFor(rpKey('a')); h != nil {
			t.Fatalf("no hint on a failed build, got %+v", h)
		}
	}
	if builds != 1 {
		t.Fatalf("want 1 build for 6 calls, got %d", builds)
	}
}

// The index is built once per TTL, not once per node view.
func TestNodeReplacementIndex_Cached(t *testing.T) {
	srv, router, db := rpServer(t, nil)
	seedSwap(t, db, "nodes", rpKey('a'), rpKey('b'), "Hill")
	builds := 0
	nodeReplacementBuildHook = func() { builds++ }
	defer func() { nodeReplacementBuildHook = nil }()
	for i := 0; i < 5; i++ {
		rpNodeDetail(t, router, rpKey('a'))
		rpNodeDetail(t, router, rpKey('b'))
	}
	if builds != 1 {
		t.Fatalf("want 1 build for 10 views, got %d", builds)
	}
	_ = srv
}

// BenchmarkNodeReplacementBuild5K: one index build over 5,000 nodes and
// 5,000 inactive rows (the real network keeps about 70% inactive-only),
// with realistic name reuse, read from a file DB opened read-only.
func BenchmarkNodeReplacementBuild5K(b *testing.B) {
	db := setupTestDB(b)
	if _, err := db.conn.Exec(`CREATE TABLE inactive_nodes (
		public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL,
		last_seen TEXT, first_seen TEXT, advert_count INTEGER DEFAULT 0,
		battery_mv INTEGER, temperature_c REAL, foreign_advert INTEGER DEFAULT 0)`); err != nil {
		b.Fatal(err)
	}
	rnd := rand.New(rand.NewSource(1340))
	now := time.Now().UTC()
	names := []string{"Repeater", "Node", "Home", "Mobile", "OBS", "Roof"}
	tx, _ := db.conn.Begin()
	key := make([]byte, 32)
	for i := 0; i < 10000; i++ {
		rnd.Read(key)
		table := "nodes"
		if i >= 5000 {
			table = "inactive_nodes"
		}
		name := fmt.Sprintf("%s-%d", names[rnd.Intn(len(names))], rnd.Intn(4000))
		first := now.Add(-time.Duration(rnd.Intn(5000)) * time.Hour)
		last := first.Add(time.Duration(rnd.Intn(2000)) * time.Hour)
		if last.After(now) {
			last = now
		}
		if _, err := tx.Exec(`INSERT INTO `+table+` (public_key, name, role, lat, lon, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			fmt.Sprintf("%x", key), name, "repeater", 54.5+rnd.Float64()*3, 8+rnd.Float64()*4, rpISO(first), rpISO(last)); err != nil {
			b.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	path := b.TempDir() + "/rp.db"
	if _, err := db.conn.Exec(`VACUUM INTO ?`, path); err != nil {
		b.Fatal(err)
	}
	fileDB, err := OpenDB(path)
	if err != nil {
		b.Fatal(err)
	}
	defer fileDB.Close()
	srv := NewServer(fileDB, &Config{Port: 3000}, NewHub())
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := srv.buildNodeReplacementIndex(now); err != nil {
			b.Fatal(err)
		}
	}
}
