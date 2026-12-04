package main

import (
	"net/http"
	"sort"
	"strings"
	"testing"

	"github.com/gorilla/mux"
)

// #1023 M3 inventory guard: every GET route the server registers is asked
// on m3Fixture, which seeds a hidden identity into every aggregate the
// fixture can reach (paths, neighbours, the neighbour graph, GPS sanity,
// observer neighbours, ping scores, adverts, scopes, collisions). Routes
// are found by walking the router, so a route added later is probed too:
// in the hiding modes no response may name, key or position the hidden
// node. Route templates are filled with a visible value and, as a second
// request, with the hidden node's own key or packet (its own sections,
// which must answer as for an unknown node). m3Routes pins the routes with
// a visible control; this test is the sweep over everything else.

// m3WalkSkip are the routes this sweep does not request: they fetch from
// outside services, serve binary images (the cards are gated where they
// are drawn), are the API description itself, or need a signed-in
// session (they answer 401 to an anonymous request).
var m3WalkSkip = []string{
	"/api/map/dhm/", "/api/skraafoto/", "/api/terrain/", "/api/masts",
	".png", "/photo/", "/api/docs", "/api/spec",
	"/api/account", "/api/antenna-claims/", "/api/channel-proposals",
}

// m3WalkVars fills a route variable: the visible value, then the hidden one
// ("" when the variable has no hidden counterpart).
func m3WalkVars(name string) (visible, hidden string) {
	switch name {
	case "pubkey":
		return visPK, hidPK
	case "id":
		return "obs1", hidPK
	case "hash":
		return "c3d0000000000070", "c3d0000000000030" // a ping; the hidden node's own advert
	}
	return "x", ""
}

// m3WalkQuery is appended to every request: wide windows so recent and
// older fixture traffic is in range, and the parameters routes refuse to
// answer without.
// m3UnknownPK is a key no fixture row has, as long as hidPK.
const m3UnknownPK = "e1a0ffffe1a0ffffe1a0ffffe1a0ffffe1a0ffffe1a0ffffe1a0ffffe1a0ffff"

const m3WalkQuery = "?days=365&window=7d&hours=8760&limit=500&min_count=1&min_score=0"

type m3WalkURL struct {
	route, url string
	target     bool // the hidden node's own key or packet
}

func m3WalkURLs(t *testing.T, r *mux.Router) []m3WalkURL {
	t.Helper()
	var out []m3WalkURL
	seen := map[string]bool{}
	err := r.Walk(func(route *mux.Route, _ *mux.Router, _ []*mux.Route) error {
		tpl, err := route.GetPathTemplate()
		if err != nil || !strings.HasPrefix(tpl, "/api/") {
			return nil
		}
		if methods, err := route.GetMethods(); err == nil && !containsString(methods, "GET") {
			return nil
		}
		for _, s := range m3WalkSkip {
			if strings.Contains(tpl, s) {
				return nil
			}
		}
		if seen[tpl] {
			return nil
		}
		seen[tpl] = true
		vis, hid, target := tpl, tpl, false
		for {
			i := strings.Index(vis, "{")
			if i < 0 {
				break
			}
			j := strings.Index(vis[i:], "}") + i
			name := strings.SplitN(vis[i+1:j], ":", 2)[0]
			v, h := m3WalkVars(name)
			vis = vis[:i] + v + vis[j+1:]
			k := strings.Index(hid, "{")
			l := strings.Index(hid[k:], "}") + k
			if h != "" {
				target = true
			} else {
				h = v
			}
			hid = hid[:k] + h + hid[l+1:]
		}
		out = append(out, m3WalkURL{route: tpl, url: vis + m3WalkQuery})
		if target {
			out = append(out, m3WalkURL{route: tpl, url: hid + m3WalkQuery, target: true})
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].url < out[j].url })
	return out
}

// m3WalkNodeLevel: an observer-blacklisted node is still shown as a node
// (see m3NodeLevel), so its own node sections and node lists are not
// checked in that mode.
func m3WalkNodeLevel(u m3WalkURL) bool {
	return u.target && strings.HasPrefix(u.route, "/api/nodes/{pubkey}")
}

func TestHiddenAggregates1023_EveryRoute(t *testing.T) {
	control := m3Fixture(t, "none")
	urls := m3WalkURLs(t, control.router)
	if len(urls) < 100 {
		t.Fatalf("walked only %d URLs: the router walk is broken", len(urls))
	}
	reached := map[string]bool{}
	for _, u := range urls {
		w := control.do("GET", u.url, "")
		low := strings.ToLower(w.Body.String())
		for _, n := range hidNeedles {
			if strings.Contains(low, n) {
				reached[u.url] = true
				break
			}
		}
	}
	// The fixture must reach the hidden node through these routes, or a
	// clean answer below proves nothing about them.
	for _, must := range []string{
		"/api/analytics/gps-sanity", "/api/observers/neighbors", "/api/observers/obs1/neighbors",
		"/api/ping-scores", "/api/analytics/neighbor-graph", "/api/analytics/topology",
		"/api/analytics/hash-collisions", "/api/nodes/clock-skew", "/api/nodes/" + visPK + "/paths",
	} {
		if !reached[must+m3WalkQuery] {
			t.Errorf("control: %s does not reach the hidden node", must)
		}
	}
	var list []string
	for u := range reached {
		list = append(list, u)
	}
	sort.Strings(list)
	t.Logf("control: %d of %d URLs reach the hidden node:\n%s", len(list), len(urls), strings.Join(list, "\n"))

	for _, mode := range []string{"prefix", "blacklist", "obs-blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			for _, u := range urls {
				if mode == "obs-blacklist" && (m3WalkNodeLevel(u) || u.route == "/api/nodes" || u.route == "/api/nodes/search" || u.route == "/api/nodes/bulk-health") {
					continue
				}
				w := f.do("GET", u.url, "")
				if w.Code >= http.StatusInternalServerError && reached[u.url] {
					t.Errorf("%s: status %d (200 in the control): %.300s", u.url, w.Code, w.Body.String())
				}
				body := w.Body.String()
				if u.target && strings.Contains(body, hidPK) {
					// A route may echo the key it was asked for. That tells
					// nothing when the answer is the one an unknown key gets.
					uw := f.do("GET", strings.ReplaceAll(u.url, hidPK, m3UnknownPK), "")
					if uw.Code == w.Code && strings.ReplaceAll(uw.Body.String(), m3UnknownPK, hidPK) == body {
						continue
					}
				}
				assertNoHiddenIdentity(t, u.url, body)
			}
		})
	}
}
