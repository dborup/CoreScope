package main

// #2115: the repeater lists of Analytics › Areas (DAGI) follow the node
// answers' visibility rule, at once.
//
// Every list the Areas page reads from the published pass (busiest, seen
// relay airtime, the card lists) checks the current names and the
// blacklist when it answers, as the digest does: no new pass.
// (The airtime list's rule: dagi_area_relay_airtime_2115_test.go.)

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// renamed2115 is the Areas answers as the page reads them, reduced to the
// keys and names each list carries.
type renamed2115 struct {
	busiest, airtime, repeaters, observers, nodes map[string]string
	observerNames                                 map[string]string
	totals                                        map[string]int
	generatedAt                                   string
}

func (w *world1002) lists2115() renamed2115 {
	w.t.Helper()
	out := renamed2115{busiest: map[string]string{}, airtime: map[string]string{}, repeaters: map[string]string{}, observers: map[string]string{},
		nodes: map[string]string{}, observerNames: map[string]string{}, totals: map[string]int{}}
	ov := w.overview("kommune=0751")
	out.generatedAt = ov.GeneratedAt
	for _, r := range ov.BusiestRepeaters {
		out.busiest[r.PublicKey] = r.Name
	}
	out.totals["busiest"] = len(ov.BusiestRepeaters)
	if ov.RelayAirtime != nil {
		for _, r := range ov.RelayAirtime.Repeaters {
			out.airtime[r.PublicKey] = r.Name
		}
		out.totals["airtime"] = len(ov.RelayAirtime.Repeaters)
	}
	for kind, m := range map[string]map[string]string{"repeaters": out.repeaters, "observers": out.observers, "nodes": out.nodes} {
		l := w.areaNodes("layer=kommune&key=0751&kind=" + kind + "&generatedAt=" + ov.GeneratedAt)
		if l.GeneratedAt != ov.GeneratedAt {
			w.t.Fatalf("%s list from pass %s, overview from %s", kind, l.GeneratedAt, ov.GeneratedAt)
		}
		if len(l.Rows) != l.Total {
			w.t.Errorf("%s: %d rows, total %d", kind, len(l.Rows), l.Total)
		}
		out.totals[kind] = l.Total
		for _, r := range l.Rows {
			m[r.PublicKey] = r.Name
			if kind == "observers" {
				out.observerNames[r.PublicKey] = r.ObserverName
			}
		}
	}
	return out
}

// world2115 is the 1829 world with the busiest lists ranked and the DAGI
// pass published by its recomputer: requests read that pass.
func world2115(t *testing.T, cfg *Config) *world1002 {
	t.Helper()
	w := newWorld1002(t, cfg, seed1829)
	for _, sp := range specs1829() {
		for i := 0; i < sp.n; i++ {
			w.addRelayTx1829(sp.ago-time.Duration(i)*time.Minute, sp.bytes, sp.route, sp.obs)
		}
	}
	w.store.passedOn.Store(&passedOnCounts{byPK: map[string]nodeAreaRelay{
		r1829A: {Relayed: 9, PassedOn: 8}, r1829B: {Relayed: 7, PassedOn: 6}, pk1002(n1002AarC): {Relayed: 5, PassedOn: 4},
	}, from: w.now.Add(-dagiAreaWindow), builtAt: w.now})
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	t.Cleanup(stop)
	return w
}

// A repeater renamed to a hidden name between two requests is gone from
// every list of the Areas page on the second one, from the same pass (no
// new pass), also with a multi-byte prefix; the card lists' totals follow
// their rows. Nothing else changes.
func TestDagiAreaLists2115RenameBetweenRequests(t *testing.T) {
	for _, tc := range []struct{ prefix, name string }{{"zzHidden", "zzHidden Relay A"}, {"🚫", "🚫 Relay A"}} {
		t.Run(tc.prefix, func(t *testing.T) {
			cfg := cfg1829()
			cfg.HiddenNamePrefixes = []string{"zzHidden", "🚫"}
			w := world2115(t, cfg)
			before := w.lists2115()
			for list, m := range map[string]map[string]string{"busiest": before.busiest, "airtime": before.airtime, "repeaters": before.repeaters, "observers": before.observers, "nodes": before.nodes} {
				if m[r1829A] != "Relay A" {
					t.Fatalf("before the rename %s lists A as %q: %v", list, m[r1829A], m)
				}
			}
			runs := w.store.recompDagiAreas.ComputeRuns()
			mustExec(t, w.srv.db, `UPDATE nodes SET name = ? WHERE public_key = ?`, tc.name, r1829A)
			after := w.lists2115()
			if got := w.store.recompDagiAreas.ComputeRuns(); got != runs || after.generatedAt != before.generatedAt {
				t.Fatalf("the rename ran a pass: %d → %d runs, %s → %s", runs, got, before.generatedAt, after.generatedAt)
			}
			for list, pair := range map[string][2]map[string]string{"busiest": {before.busiest, after.busiest}, "airtime": {before.airtime, after.airtime},
				"repeaters": {before.repeaters, after.repeaters}, "observers": {before.observers, after.observers}, "nodes": {before.nodes, after.nodes}} {
				want := map[string]string{}
				for k, v := range pair[0] {
					if k != r1829A {
						want[k] = v
					}
				}
				if fmt.Sprint(pair[1]) != fmt.Sprint(want) {
					t.Errorf("%s after the rename %v, want %v", list, pair[1], want)
				}
			}
			for kind, n := range before.totals {
				if after.totals[kind] != n-1 {
					t.Errorf("%s total %d → %d, want one less", kind, n, after.totals[kind])
				}
			}
			body := w.get("/api/analytics/dagi-area?kommune=0751").Body.String() + w.get("/api/analytics/dagi-area/nodes?layer=kommune&key=0751&kind=nodes").Body.String()
			if strings.Contains(body, r1829A) || strings.Contains(body, "Relay A\"") {
				t.Error("an answer still names A")
			}
		})
	}
}

// An observer renamed to a hidden observer name leaves the observers list
// (the pass's rule for observers is the identity's) and stays on the
// node lists, whose rule is the node list's (nodeListHidden).
func TestDagiAreaLists2115ObserverRenamed(t *testing.T) {
	w := world2115(t, cfg1829())
	aarN := strings.ToLower(o1829AarN)
	before := w.lists2115()
	if _, ok := before.observers[aarN]; !ok {
		t.Fatalf("Aarhus N is not on the observers list: %v", before.observers)
	}
	mustExec(t, w.srv.db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'zzHidden obs', 'AAR', ?, '2026-01-01T00:00:00Z')`,
		o1829AarN, w.now.Format(time.RFC3339))
	after := w.lists2115()
	if after.generatedAt != before.generatedAt {
		t.Fatalf("a new pass: %s → %s", before.generatedAt, after.generatedAt)
	}
	if _, ok := after.observers[aarN]; ok {
		t.Error("Aarhus N is still on the observers list")
	}
	if len(after.observers) != len(before.observers)-1 || after.totals["observers"] != before.totals["observers"]-1 {
		t.Errorf("observers %v → %v, want only Aarhus N gone", before.observers, after.observers)
	}
	for list, m := range map[string]map[string]string{"repeaters": after.repeaters, "nodes": after.nodes} {
		if m[aarN] != "Aarhus N" {
			t.Errorf("%s lost Aarhus N (%q): its node name is not hidden", list, m[aarN])
		}
	}
}

// A blacklist change is answered at once too (it forces a pass already;
// the lists check it as well).
func TestDagiAreaLists2115Blacklist(t *testing.T) {
	cfg := cfg1829()
	w := world2115(t, cfg)
	before := w.lists2115()
	if before.busiest[r1829B] == "" || before.airtime[r1829B] == "" {
		t.Fatalf("B not listed: %v %v", before.busiest, before.airtime)
	}
	cfg.SetNodeBlacklist(append(append([]string{}, cfg.NodeBlacklist...), r1829B))
	after := w.lists2115()
	for list, m := range map[string]map[string]string{"busiest": after.busiest, "airtime": after.airtime, "repeaters": after.repeaters, "nodes": after.nodes} {
		if _, ok := m[r1829B]; ok {
			t.Errorf("%s still lists the blacklisted B", list)
		}
	}
}

// With nothing hidden since the pass (a site with no hiding at all, and
// cfg1829's hidden nodes, which the pass left out already), every answer is
// byte for byte the pass's own unfiltered answer: the check changes
// nothing but what became hidden.
func TestDagiAreaLists2115NothingNewHiddenUnchanged(t *testing.T) {
	for name, cfg := range map[string]*Config{"nothing configured": {}, "cfg1829": cfg1829()} {
		t.Run(name, func(t *testing.T) {
			w := world2115(t, cfg)
			got := w.get("/api/analytics/dagi-area?kommune=0751").Body.Bytes()
			st := w.store.GetDagiAreaStats()
			ov, _ := st.overview(DagiKommune, "0751")
			if len(ov.BusiestRepeaters) == 0 || ov.RelayAirtime == nil || len(ov.RelayAirtime.Repeaters) == 0 {
				t.Fatalf("empty lists prove nothing: %+v %+v", ov.BusiestRepeaters, ov.RelayAirtime)
			}
			want, _ := json.Marshal(ov)
			if strings.TrimSpace(string(got)) != string(want) {
				t.Errorf("overview differs from the pass's answer:\n got %s\nwant %s", got, want)
			}
			for k, kind := range dagiAreaKinds {
				got := w.get("/api/analytics/dagi-area/nodes?layer=kommune&key=0751&kind=" + kind.name).Body.Bytes()
				l, _ := st.areaNodes(DagiKommune, "0751", k, "", nil)
				want, _ := json.Marshal(l)
				if strings.TrimSpace(string(got)) != string(want) {
					t.Errorf("%s list differs from the pass's answer:\n got %s\nwant %s", kind.name, got, want)
				}
			}
		})
	}
}

// identityHiddenNow is the digest's rule: the name a pass saw, a current
// name, or the blacklists.
func TestIdentityHiddenNow2115(t *testing.T) {
	cfg := &Config{HiddenNamePrefixes: []string{"🚫"}, NodeBlacklist: []string{"aa"}, ObserverBlacklist: []string{"bb"}}
	cur := map[string][]string{"cc": {"🚫 new"}}
	for _, tc := range []struct {
		pk, name string
		want     bool
	}{
		{"aa", "x", true}, {"AA", "x", true}, {"bb", "x", true}, {"cc", "old", true}, {"CC", "old", true},
		{"dd", "🚫 seen", true}, {"dd", "seen 🚫", false}, {"dd", "x", false},
	} {
		if got := identityHiddenNow(cfg, cur, tc.pk, tc.name); got != tc.want {
			t.Errorf("identityHiddenNow(%q, %q) = %v, want %v", tc.pk, tc.name, got, tc.want)
		}
	}
	if identityHiddenNow(&Config{}, nil, "cc", "🚫 x") {
		t.Error("hidden with nothing configured")
	}
}

// With no hidden-name prefix the answers run no name lookup (the site with
// nothing hidden pays nothing); with one, each answer runs exactly one,
// over the keys of its lists only.
func TestDagiAreaLists2115LookupCost(t *testing.T) {
	for _, prefixes := range [][]string{nil, {"zzHidden"}} {
		cfg := cfg1829()
		cfg.HiddenNamePrefixes = prefixes
		w := world2115(t, cfg)
		w.lists2115() // warm: the pass runs
		var lookups, keys int
		w.srv.db.identityNamesQueryHook = func(k []string) { lookups++; keys += len(k) }
		got := w.lists2115()
		w.srv.db.identityNamesQueryHook = nil
		want := 0
		if len(prefixes) > 0 {
			want = 4 // the overview and three lists
		}
		if lookups != want {
			t.Errorf("prefixes %v: %d lookups, want %d", prefixes, lookups, want)
		}
		if len(prefixes) > 0 {
			max := got.totals["busiest"] + got.totals["airtime"] + got.totals["repeaters"] + got.totals["observers"] + got.totals["nodes"]
			if keys > max || keys == 0 {
				t.Errorf("%d keys looked up, want at most the %d listed", keys, max)
			}
		}
	}
}

/* ---------- perf (AGENTS.md rule 0) ---------- */

// bench2115 is perfWorld1002's 2,000 nodes behind a router, a hidden-name
// prefix configured, and the pass published once.
func bench2115(b *testing.B, prefixes []string) (*Server, func(path string) *httptest.ResponseRecorder) {
	store := perfWorld1002(b, 2000, 20000)
	cfg := store.config
	cfg.HiddenNamePrefixes = prefixes
	// The worst case for the lists, as BenchmarkDagiAreaStats2K5_140KRelayAirtime1829:
	// every node ranked by the walk and listed by the relay pass.
	nodes, _ := store.getCachedNodesAndPM()
	byPK := make(map[string]nodeAreaRelay, len(nodes))
	info := make(map[string]RepeaterRelayInfo, len(nodes))
	seen := make(map[string][]string, len(nodes))
	for i := range nodes {
		pk := strings.ToLower(nodes[i].PublicKey)
		byPK[pk] = nodeAreaRelay{Relayed: i%500 + 1, PassedOn: int32(i%500 + 1)}
		info[pk] = RepeaterRelayInfo{EstAirtimePct24h: 1 + float64(i%100)/100}
		seen[pk] = []string{strings.ToLower(nodes[(i+1)%len(nodes)].PublicKey)}
	}
	store.passedOn.Store(&passedOnCounts{byPK: byPK})
	publish1829(store, info, seen)
	srv := NewServer(store.db, cfg, NewHub())
	srv.store = store
	r := mux.NewRouter()
	srv.RegisterRoutes(r)
	stop := store.StartAnalyticsRecomputers(time.Hour)
	b.Cleanup(stop)
	get := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != 200 {
			b.Fatalf("%s: %d %s", path, rec.Code, rec.Body.String())
		}
		return rec
	}
	return srv, get
}

// BenchmarkDagiAreaAnswers2115 is one answer of each kind the Areas page
// reads, at 2,000 nodes, every one ranked and listed: the overview of the
// kommune with the most nodes (its busiest and airtime lists) and the
// largest card list (every node of the region with the most nodes). Run
// with and without a hidden-name prefix; "listed" is the rows checked.
func BenchmarkDagiAreaAnswers2115(b *testing.B) {
	for _, tc := range []struct {
		name     string
		prefixes []string
	}{{"none", nil}, {"prefix", []string{"zzHidden"}}} {
		b.Run(tc.name, func(b *testing.B) {
			srv, get := bench2115(b, tc.prefixes)
			st := srv.store.GetDagiAreaStats()
			region, most := "", 0
			for _, si := range st.table.byLayer[DagiRegion] {
				if n := len(st.bySlot[si]); n > most {
					region, most = st.table.slots[si].key, n
				}
			}
			// The kommune with the most members: the longest airtime list.
			kommune, inKommune := "", 0
			for _, si := range st.table.byLayer[DagiKommune] {
				if n := len(st.bySlot[si]); n > inKommune {
					kommune, inKommune = st.table.slots[si].key, n
				}
			}
			paths := []string{"/api/analytics/dagi-area?kommune=" + kommune, "/api/analytics/dagi-area/nodes?layer=region&key=" + region + "&kind=nodes"}
			listed := map[string]int{paths[0]: len(st.rows[st.table.slotOf[DagiKommune][kommune]].relayAirtime) + len(st.rows[st.table.slotOf[DagiKommune][kommune]].busiest), paths[1]: most}
			for _, p := range paths {
				b.Run(strings.TrimPrefix(strings.SplitN(p, "?", 2)[0], "/api/analytics/"), func(b *testing.B) {
					b.ReportAllocs()
					for i := 0; i < b.N; i++ {
						get(p)
					}
					b.ReportMetric(float64(listed[p]), "listed")
				})
			}
		})
	}
}
