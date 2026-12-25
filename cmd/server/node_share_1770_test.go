package main

// #1770 — /p?node= takes a key prefix of 8 to 64 hex characters (the #772
// short links), resolved against the node snapshot the share code already
// indexes by key: exactly one node of the snapshot (hidden ones included)
// has the prefix, or the answer is the same plain site document as for an
// unknown key. The card route stays full key only.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

// nsTwin shares nsRepeater's first 8 characters (and only those).
var nsTwin = nsRepeater[:8] + strings.Repeat("e1", 28)

// refusal is one refused /p answer: status, headers and body.
type refusal struct {
	code   int
	header http.Header
	body   string
}

func refusalOf(w *httptest.ResponseRecorder) refusal {
	return refusal{w.Code, w.Header().Clone(), w.Body.String()}
}

// fullKeyAnswer is the full key's answer, built the way handleShareNode
// built it before #1770: the parsed key, resolveNodeShare, the profile
// renderer and its two headers.
func fullKeyAnswer(t *testing.T, e *nodeShareEnv, pk string) refusal {
	t.Helper()
	ns, ok := e.srv.resolveNodeShare(context.Background(), e.c, pk)
	if !ok || !ns.carded {
		t.Fatalf("%s: found %t carded %t", pk[:8], ok, ns.carded)
	}
	req := httptest.NewRequest("GET", "http://example.test/p?node="+pk, nil)
	h := http.Header{}
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-store, must-revalidate")
	return refusal{200, h, string(e.doc.og.renderProfile(e.doc.profile, req, e.c.page(ns)))}
}

func TestNodeShare1770_PrefixGrammar(t *testing.T) {
	e := newNodeShareEnv(t, true, nil)
	site := e.siteDocument(t)
	full := e.get("/p?node=" + nsRepeater).Body.String()
	for _, c := range []struct {
		name, query string
		code        int
	}{
		{"7 characters", "node=" + nsRepeater[:7], 400},
		{"8 characters", "node=" + nsRepeater[:8], 200},
		{"9 characters (odd)", "node=" + nsRepeater[:9], 200},
		{"63 characters", "node=" + nsRepeater[:63], 200},
		{"64 characters", "node=" + nsRepeater, 200},
		{"65 characters", "node=" + nsRepeater + "a", 400},
		{"upper case", "node=" + strings.ToUpper(nsRepeater[:8]), 200},
		{"mixed case", "node=3F2a91C0", 200},
		{"not hex", "node=3f2a91cg", 400},
		{"a SQL wildcard %", "node=3f2a91c%25", 400},
		{"a SQL wildcard _", "node=3f2a91c_", 400},
		{"only a wildcard", "node=%25%25%25%25%25%25%25%25", 400},
		{"a space", "node=3f2a+91c0", 400},
		{"a duplicated key", "node=" + nsRepeater[:8] + "&node=" + nsRepeater[:8], 400},
		{"tracking keys are ignored", "node=" + nsRepeater[:8] + "&fbclid=x1&utm_source=discord&gclid=y", 200},
		{"v is ignored", "node=" + nsRepeater[:8] + "&v=abc", 200},
		{"an unknown key next to it", "node=" + nsRepeater[:8] + "&evil=%3Cscript%3E", 400},
		{"an unknown prefix", "node=9a9a9a9a", 404},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := e.get("/p?" + c.query)
			if w.Code != c.code {
				t.Fatalf("status %d, want %d", w.Code, c.code)
			}
			if c.code != 200 {
				if w.Body.String() != site {
					t.Error("a refused request is not the plain site document")
				}
				return
			}
			// The page names the full key: one card, one cache entry per
			// node; nothing of the request is echoed.
			body := w.Body.String()
			if got := mustMeta(t, body, "og:url"); got != "http://example.test/p?node="+nsRepeater {
				t.Errorf("og:url %q", got)
			}
			if img := mustMeta(t, body, "og:image"); !strings.HasPrefix(img, "http://example.test/api/nodes/"+nsRepeater+"/card.png?v=") {
				t.Errorf("og:image %q", img)
			}
			if body != full {
				t.Error("a prefix's page differs from the full key's")
			}
		})
	}
}

// The card route stays full key only (#1770: only /p takes a prefix).
func TestNodeShare1770_CardRouteStaysFullKeyOnly(t *testing.T) {
	e := newNodeShareEnv(t, true, nil)
	for _, n := range []int{8, 9, 63} {
		if w := e.get("/api/nodes/" + nsRepeater[:n] + "/card.png"); w.Code != 400 || w.Header().Get("Content-Type") == "image/png" {
			t.Errorf("%d characters: card %d %s", n, w.Code, w.Header().Get("Content-Type"))
		}
	}
	if w := e.get("/api/nodes/" + nsRepeater + "/card.png"); w.Code != 200 {
		t.Errorf("full key: card %d", w.Code)
	}
}

// The cache-bust stamp newIndexDoc takes from the clock.
var assetVersion1770 = regexp.MustCompile(`\?v=\d+`)

// One node or nothing: unknown, ambiguous, hidden, blacklisted and inactive
// prefixes give the same status, headers and body; ambiguity counts hidden
// nodes, and the answer does not show that they exist.
func TestNodeShare1770_OneNodeOrNothing(t *testing.T) {
	hideTwin := func(c *Config) { c.SetHiddenNamePrefixes([]string{"secret-"}) }
	cases := []struct {
		name   string
		edit   func(*Config)
		setup  func(*testing.T, *nodeShareEnv)
		prefix string
	}{
		{"unknown", nil, nil, "9a9a9a9a"},
		{"unknown, 63 characters", nil, nil, nsUnknown[:63]},
		{"two matches", nil, func(t *testing.T, e *nodeShareEnv) {
			e.addNode(t, nsTwin, "Twin Repeater", "repeater", 56.2, 9.5)
		}, nsRepeater[:8]},
		{"two matches, one hidden by name", hideTwin, func(t *testing.T, e *nodeShareEnv) {
			e.addNode(t, nsTwin, "secret-twin", "repeater", 56.2, 9.5)
		}, nsRepeater[:8]},
		{"two matches, one blacklisted", func(c *Config) { c.SetNodeBlacklist([]string{nsTwin}) }, func(t *testing.T, e *nodeShareEnv) {
			e.addNode(t, nsTwin, "Twin Repeater", "repeater", 56.2, 9.5)
		}, nsRepeater[:8]},
		{"only a hidden one", hideTwin, func(t *testing.T, e *nodeShareEnv) {
			e.addNode(t, nsTwin, "secret-twin", "repeater", 56.2, 9.5)
		}, nsTwin[:10]},
		{"only a blacklisted one", func(c *Config) { c.SetNodeBlacklist([]string{strings.ToUpper(nsRepeater)}) }, nil, nsRepeater[:8]},
		{"only an observer-blacklisted one", func(c *Config) { c.ObserverBlacklist = []string{nsRepeater} }, nil, nsRepeater[:8]},
		{"an inactive one", nil, func(t *testing.T, e *nodeShareEnv) {
			if _, err := e.srv.db.conn.Exec(`DELETE FROM nodes WHERE public_key = ?`, nsRepeater); err != nil {
				t.Fatal(err)
			}
			if _, err := e.srv.db.conn.Exec(`CREATE TABLE IF NOT EXISTS inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT)`); err != nil {
				t.Fatal(err)
			}
			if _, err := e.srv.db.conn.Exec(`INSERT INTO inactive_nodes (public_key, name, role) VALUES (?, 'DK_7800_Kjeldbjerg', 'repeater')`, nsRepeater); err != nil {
				t.Fatal(err)
			}
			e.srv.store.InvalidateNodeCache()
		}, nsRepeater[:8]},
	}
	var want *refusal
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newNodeShareEnv(t, true, c.edit)
			if c.setup != nil {
				c.setup(t, e)
			}
			w := e.get("/p?node=" + c.prefix + "&utm_source=x")
			got := refusalOf(w)
			if got.code != 404 || got.body != e.siteDocument(t) {
				t.Fatalf("status %d, site document %t", got.code, got.body == e.siteDocument(t))
			}
			for _, leak := range []string{c.prefix, nsRepeater, nsTwin, "Kjeldbjerg", "secret-", "Twin"} {
				if strings.Contains(got.body, leak) {
					t.Errorf("%q is echoed or named", leak)
				}
			}
			// The same answer as an unknown key's in this env, and as every
			// other case's (each env serves the same site document but for
			// its cache-bust second).
			if u := refusalOf(e.get("/p?node=" + nsUnknown)); !reflect.DeepEqual(got, u) {
				t.Errorf("differs from an unknown full key's answer: %d %v vs %d %v", got.code, got.header, u.code, u.header)
			}
			got.body = assetVersion1770.ReplaceAllString(got.body, "?v=")
			if want == nil {
				want = &got
			} else if !reflect.DeepEqual(got, *want) {
				t.Errorf("differs from the first case's answer")
			}
			// Another node stays shareable by its own prefix.
			if w := e.get("/p?node=" + nsRoom[:8]); w.Code != 200 {
				t.Errorf("an unrelated node's prefix is %d", w.Code)
			}
		})
	}
}

// A malformed 8-character key in the snapshot equals the prefix, but it is no
// node to share: the same refusal as an unknown one's.
func TestNodeShare1770_MalformedKey(t *testing.T) {
	e := newNodeShareEnv(t, true, nil)
	e.addNode(t, "9b9b9b9b", "Malformed", "repeater", 56.2, 9.5)
	if got, u := refusalOf(e.get("/p?node=9b9b9b9b")), refusalOf(e.get("/p?node="+nsUnknown)); got.code != 404 || !reflect.DeepEqual(got, u) {
		t.Errorf("status %d, like an unknown key's: %t", got.code, reflect.DeepEqual(got, u))
	}
}

// A longer prefix that only one of two nodes has resolves to it.
func TestNodeShare1770_LongerPrefixDisambiguates(t *testing.T) {
	e := newNodeShareEnv(t, true, nil)
	e.addNode(t, nsTwin, "Twin Repeater", "repeater", 56.2, 9.5)
	if w := e.get("/p?node=" + nsRepeater[:8]); w.Code != 404 {
		t.Fatalf("ambiguous 8: %d", w.Code)
	}
	for pk, name := range map[string]string{nsRepeater: "DK_7800_Kjeldbjerg", nsTwin: "Twin Repeater"} {
		w := e.get("/p?node=" + pk[:9])
		if w.Code != 200 || mustMeta(t, w.Body.String(), "og:url") != "http://example.test/p?node="+pk {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
}

// A companion's prefix is the plain site document with 200, as its full key.
func TestNodeShare1770_CompanionPrefix(t *testing.T) {
	e := newNodeShareEnv(t, true, nil)
	site := e.siteDocument(t)
	for _, k := range []string{nsCompanion, nsCompanion[:8]} {
		if w := e.get("/p?node=" + k); w.Code != 200 || w.Body.String() != site {
			t.Errorf("%d characters: %d, site document %t", len(k), w.Code, w.Body.String() == site)
		}
	}
}

// Sharing off: a prefix is the plain site document with 200, as a full key.
func TestNodeShare1770_SharingOff(t *testing.T) {
	e := newNodeShareEnv(t, false, nil)
	site := e.siteDocument(t)
	for _, k := range []string{nsRepeater[:8], nsRepeater[:63], nsRepeater} {
		if w := e.get("/p?node=" + k); w.Code != 200 || w.Body.String() != site {
			t.Errorf("%d characters: %d, site document %t", len(k), w.Code, w.Body.String() == site)
		}
	}
}

// The node snapshot not there yet (no store, or the empty cold-start
// fallback): a prefix is the unknown key's 404.
func TestNodeShare1770_NoSnapshotYet(t *testing.T) {
	e := newNodeShareEnv(t, true, nil)
	unknown := refusalOf(e.get("/p?node=" + nsUnknown))
	if _, err := e.srv.db.conn.Exec(`DELETE FROM nodes`); err != nil {
		t.Fatal(err)
	}
	e.srv.store.InvalidateNodeCache()
	if got := refusalOf(e.get("/p?node=" + nsRepeater[:8])); !reflect.DeepEqual(got, unknown) {
		t.Errorf("empty snapshot: %d", got.code)
	}
	e.srv.store = nil
	if got := refusalOf(e.get("/p?node=" + nsRepeater[:8])); !reflect.DeepEqual(got, unknown) {
		t.Errorf("no store: %d", got.code)
	}
}

// The full key's answer is the pre-#1770 composition (resolveNodeShare,
// the profile renderer, the same two headers), and a full key never builds
// the prefix index. The byte-for-byte comparison with master's binary is
// in the PR (the only difference is the edited handoff script).
func TestNodeShare1770_FullKeyUnchanged(t *testing.T) {
	e := newNodeShareEnv(t, true, nil)
	got := refusalOf(e.get("/p?node=" + nsRepeater))
	if want := fullKeyAnswer(t, e, nsRepeater); !reflect.DeepEqual(got, want) {
		t.Errorf("the full key's answer changed: %d %v", got.code, got.header)
	}
	if e.c.index.sorted != nil {
		t.Error("a full key built the prefix index")
	}
	// A prefix's answer is the same bytes.
	if p := refusalOf(e.get("/p?node=" + strings.ToUpper(nsRepeater[:8]))); !reflect.DeepEqual(p, got) {
		t.Error("a prefix's answer differs from the full key's")
	}
}

// The prefix index: one node or nothing, hidden nodes counted, malformed
// keys counted but never returned, built once per snapshot.
func TestNodeShare1770_PrefixIndex(t *testing.T) {
	nodes := []nodeInfo{
		{PublicKey: strings.ToUpper(nsRepeater)}, {PublicKey: nsRoom}, {PublicKey: nsTwin},
		{PublicKey: "abcdef01"}, {PublicKey: strings.Repeat("ab", 32)},
	}
	var x nodeKeyIndex
	for _, c := range []struct{ prefix, want string }{
		{nsRepeater[:8], ""},
		{nsRepeater[:9], nsRepeater},
		{nsTwin[:9], nsTwin},
		{nsRoom[:8], nsRoom},
		{nsRoom, nsRoom},
		{"abcdef01", ""}, // only a malformed 8-character key has it
		{"abababab", strings.Repeat("ab", 32)},
		{"00000000", ""},
		{"ffffffff", ""},
	} {
		if got := x.fullKey(nodes, c.prefix); got != c.want {
			t.Errorf("%s: %q, want %q", c.prefix, got, c.want)
		}
	}
	// Only the malformed key has the prefix: never returned.
	if got := x.fullKey([]nodeInfo{{PublicKey: "abcdef01"}}, "abcdef01"); got != "" {
		t.Errorf("a malformed key was returned: %q", got)
	}
	nodes2 := append([]nodeInfo(nil), nodes...)
	x.fullKey(nodes2, nsRoom[:8])
	sorted := x.sorted
	for i := 0; i < 10; i++ {
		x.fullKey(nodes2, nsRoom[:8])
	}
	if fmt.Sprintf("%p", x.sorted) != fmt.Sprintf("%p", sorted) {
		t.Error("the prefix index was rebuilt for the same snapshot")
	}
	if _, ok := x.find(nodes2, nsRoom); !ok || fmt.Sprintf("%p", x.sorted) != fmt.Sprintf("%p", sorted) {
		t.Error("a full-key lookup dropped the prefix index of the same snapshot")
	}
	if got := x.fullKey(nodes2[:1], nsRoom[:8]); got != "" {
		t.Error("a stale index answered for a new snapshot")
	}
	if got := x.fullKey(nil, nsRoom[:8]); got != "" {
		t.Error("found in an empty snapshot")
	}
}

// BenchmarkNodeShare_PagePrefix is /p?node=<8 characters>: the prefix
// lookup on a warm index plus the page.
func BenchmarkNodeShare_PagePrefix(b *testing.B) {
	for _, n := range benchNodeCounts {
		b.Run(fmt.Sprintf("nodes=%d", n), func(b *testing.B) {
			e := benchNodeShareEnv(b, n)
			e.get("/p?node=" + nsRepeater[:8])
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if w := e.get("/p?node=" + nsRepeater[:8]); w.Code != 200 {
					b.Fatal(w.Code)
				}
			}
		})
	}
}

// BenchmarkNodeShare_PrefixIndex is the prefix index alone: built (once per
// snapshot) and looked up.
func BenchmarkNodeShare_PrefixIndex(b *testing.B) {
	for _, n := range benchNodeCounts {
		nodes := make([]nodeInfo, n)
		for i := range nodes {
			sum := sha256.Sum256([]byte(fmt.Sprint(i)))
			nodes[i].PublicKey = hex.EncodeToString(sum[:])
		}
		probe := nodes[n/2].PublicKey[:8]
		b.Run(fmt.Sprintf("build/nodes=%d", n), func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				var x nodeKeyIndex
				x.fullKey(nodes, probe)
			}
		})
		b.Run(fmt.Sprintf("lookup/nodes=%d", n), func(b *testing.B) {
			var x nodeKeyIndex
			x.fullKey(nodes, probe)
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				x.fullKey(nodes, probe)
			}
		})
	}
}
