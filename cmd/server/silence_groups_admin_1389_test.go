package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// #1389 M1: the server's side of the hidden trial log of likely power cuts.
// It reads what the ingestor wrote, for an admin only, and queues verdicts;
// it never writes the database. To anyone without the admin key the routes
// answer exactly like a path that does not exist, and nothing about the
// feature reaches the client config, the API spec or the public perf stats.

// stSchema is the ingestor's silenceTrialSchema (cmd/ingestor/
// silence_trial_store.go): the server cannot import the ingestor, so the
// fixture repeats it.
const stSchema = `
CREATE TABLE silence_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, state TEXT NOT NULL,
	opened_at INTEGER NOT NULL, since INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT, repeaters INTEGER NOT NULL,
	sites INTEGER NOT NULL DEFAULT 0, still_heard INTEGER NOT NULL DEFAULT 0, spread_sec INTEGER NOT NULL DEFAULT 0,
	verdict TEXT NOT NULL DEFAULT '', verdict_at INTEGER, explanation TEXT);
CREATE TABLE silence_group_nodes (group_id INTEGER NOT NULL, kind TEXT NOT NULL, public_key TEXT NOT NULL,
	name TEXT NOT NULL DEFAULT '', lat REAL NOT NULL, lon REAL NOT NULL, last_heard INTEGER NOT NULL,
	normal_gap_sec INTEGER NOT NULL, PRIMARY KEY (group_id, public_key)) WITHOUT ROWID;
CREATE TABLE silence_group_node_observers (group_id INTEGER NOT NULL, public_key TEXT NOT NULL, observer_id TEXT NOT NULL,
	last_heard INTEGER NOT NULL, PRIMARY KEY (group_id, public_key, observer_id)) WITHOUT ROWID;
CREATE TABLE silence_trial_status (id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL, sensors INTEGER NOT NULL, overdue INTEGER NOT NULL, network_wide INTEGER NOT NULL,
	warming_up INTEGER NOT NULL, settings TEXT NOT NULL);`

var stT0 = time.Date(2026, 12, 20, 14, 5, 0, 0, time.UTC)

type stServerFix struct {
	t      *testing.T
	db     *DB
	s      *Server
	router *mux.Router
}

func newSTServerFix(t *testing.T, enabled, tables bool) *stServerFix {
	t.Helper()
	db := setupTestDB(t)
	db.path = filepath.Join(t.TempDir(), "meshcore.db")
	if tables {
		if _, err := db.conn.Exec(stSchema); err != nil {
			t.Fatal(err)
		}
	}
	s := NewServer(db, &Config{APIKey: strongTestKey, SilenceGroupsEnabled: enabled}, NewHub())
	router := mux.NewRouter()
	s.RegisterRoutes(router)
	return &stServerFix{t: t, db: db, s: s, router: router}
}

func (f *stServerFix) exec(q string, args ...any) {
	f.t.Helper()
	if _, err := f.db.conn.Exec(q, args...); err != nil {
		f.t.Fatalf("%s: %v", q, err)
	}
}

func (f *stServerFix) do(method, path, key, body string) *httptest.ResponseRecorder {
	f.t.Helper()
	var rd *bytes.Reader
	if body != "" {
		rd = bytes.NewReader([]byte(body))
	} else {
		rd = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, rd)
	if key != "" {
		req.Header.Set("X-API-Key", key)
	}
	w := httptest.NewRecorder()
	f.router.ServeHTTP(w, req)
	return w
}

// seed writes what the ingestor writes for one open group in Herning (three
// silent repeaters, one still heard) and one ended network-wide entry that
// was scored a false alarm.
func (f *stServerFix) seed() {
	ms := func(d time.Duration) int64 { return stT0.Add(d).UnixMilli() }
	set := silencetrial.Defaults()
	set.Enabled = true
	b, _ := json.Marshal(set)
	f.exec(`INSERT INTO silence_trial_status VALUES (1, ?, ?, 326, 4, 0, 0, ?)`, ms(-3*time.Hour), ms(time.Hour), string(b))
	// M2: the explanation the ingestor found when it logged each entry.
	f.exec(`INSERT INTO silence_groups (kind, state, opened_at, since, ended_at, end_reason, repeaters, sites, still_heard, spread_sec, verdict, verdict_at, explanation)
		VALUES ('network-wide', 'ended', ?, ?, ?, 'cleared', 90, 0, 236, 0, 'false-alarm', ?, ?)`, ms(-2*time.Hour), ms(-2*time.Hour), ms(-time.Hour), ms(-30*time.Minute),
		`{"reasons":["network-wide"],"nearbyObservers":0}`)
	f.exec(`INSERT INTO silence_groups (kind, state, opened_at, since, repeaters, sites, still_heard, spread_sec, explanation)
		VALUES ('group', 'open', ?, ?, 3, 2, 1, 240, ?)`, ms(46*time.Minute), ms(0),
		fmt.Sprintf(`{"reasons":[],"quietObservers":[{"observer":"obs-north","lastPacketAt":%d,"near":true,"onlyMembers":2}],"quietOnlyMembers":2,"cannotTell":true,"nearbyObservers":1}`, ms(5*time.Minute)))
	for _, n := range []struct {
		kind, pk, name string
		lat, lon       float64
		last           time.Duration
	}{
		{"silent", "aaaa", "DK_7400_A", 56.1360, 8.9760, 0},
		{"silent", "bbbb", "DK_7400_B", 56.1369, 8.9760, 2 * time.Minute},
		{"silent", "cccc", "DK_7400_C", 56.1495, 8.9760, 4 * time.Minute},
		{"heard", "dddd", "DK_7400_D", 56.1180, 8.9760, 50 * time.Minute},
	} {
		f.exec(`INSERT INTO silence_group_nodes VALUES (2, ?, ?, ?, ?, ?, ?, 300)`, n.kind, n.pk, n.name, n.lat, n.lon, ms(n.last))
	}
	// Review F4: the observers that last heard each silent member.
	f.exec(`INSERT INTO silence_group_node_observers VALUES (2, 'aaaa', 'obs-north', ?), (2, 'aaaa', 'obs-south', ?), (2, 'cccc', 'obs-north', ?)`,
		ms(-time.Minute), ms(0), ms(4*time.Minute))
}

func TestSilenceGroupsAnswerNonAdminsLikeAnUnknownPath1389(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		f := newSTServerFix(t, enabled, true)
		f.seed()
		for _, key := range []string{"", "wrong-key-wrong-key-wrong-key", "weak"} {
			for _, rq := range []struct{ method, path, body string }{
				{"GET", "/api/admin/silence-groups", ""},
				{"HEAD", "/api/admin/silence-groups", ""},
				{"GET", "/api/admin/silence-groups?limit=5", ""},
				{"POST", "/api/admin/silence-groups/2/verdict", `{"verdict":"real-cut"}`},
				{"DELETE", "/api/admin/silence-groups/2", ""},
			} {
				got := f.do(rq.method, rq.path, key, rq.body)
				want := f.do(rq.method, "/api/admin/no-such-route-1389", key, rq.body)
				if got.Code != want.Code || got.Body.String() != want.Body.String() {
					t.Errorf("enabled=%v key=%q %s %s = %d %q, an unknown path = %d %q",
						enabled, key, rq.method, rq.path, got.Code, got.Body, want.Code, want.Body)
				}
			}
		}
	}
	// No admin key configured at all: still an unknown path.
	db := setupTestDB(t)
	s := NewServer(db, &Config{SilenceGroupsEnabled: true}, NewHub())
	router := mux.NewRouter()
	s.RegisterRoutes(router)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/admin/silence-groups", nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("without an apiKey = %d %s, want 404", w.Code, w.Body)
	}
	if _, err := os.Stat(silencetrial.QueueDir(filepath.Join(t.TempDir(), "x.db"))); err == nil {
		t.Fatal("no verdict may be queued for a non-admin")
	}
}

func TestSilenceGroupsServesTheLogToAnAdmin1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	w := f.do("GET", "/api/admin/silence-groups", strongTestKey, "")
	if w.Code != 200 {
		t.Fatalf("admin = %d %s", w.Code, w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q", cc)
	}
	if strings.Contains(strings.ToLower(w.Body.String()), "power") {
		t.Fatalf("the log must never carry power classes: %s", w.Body)
	}
	var resp SilenceGroupsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.Enabled || resp.Sensors != 326 || resp.Overdue != 4 || resp.NetworkWide || resp.WarmingUp {
		t.Fatalf("status = %+v", resp)
	}
	if resp.Settings == nil || resp.Settings.RadiusKm != 3 || resp.Settings.MinSites != 2 {
		t.Fatalf("settings = %+v", resp.Settings)
	}
	if resp.StatusAt != stT0.Add(time.Hour).Format(time.RFC3339) {
		t.Fatalf("statusAt = %q", resp.StatusAt)
	}
	if len(resp.Groups) != 2 || resp.Groups[0].ID != "2" || resp.Groups[1].ID != "1" {
		t.Fatalf("groups must be newest first: %+v", resp.Groups)
	}
	g := resp.Groups[0]
	if g.Kind != "group" || g.State != "open" || g.Repeaters != 3 || g.Sites != 2 || g.StillHeard != 1 || g.SpreadSec != 240 || g.Verdict != "" {
		t.Fatalf("group = %+v", g)
	}
	if g.Since != stT0.Format(time.RFC3339) || g.OpenedAt != stT0.Add(46*time.Minute).Format(time.RFC3339) || g.EndedAt != "" {
		t.Fatalf("group times = since %q opened %q ended %q", g.Since, g.OpenedAt, g.EndedAt)
	}
	if g.Postnummer == nil || g.Postnummer.Code != "7400" || g.Postnummer.Name != "Herning" {
		t.Fatalf("postnummer = %+v, want 7400 Herning", g.Postnummer)
	}
	if g.Kommune == nil || g.Kommune.Code != "0657" || g.Kommune.Name != "Herning" {
		t.Fatalf("kommune = %+v, want 0657 Herning", g.Kommune)
	}
	if len(g.Members) != 3 || g.Members[0].PubKey != "aaaa" || g.Members[0].Name != "DK_7400_A" ||
		g.Members[0].NormalGapSec != 300 || g.Members[2].LastHeard != stT0.Add(4*time.Minute).Format(time.RFC3339) {
		t.Fatalf("members = %+v", g.Members)
	}
	if g.Members[0].Postnummer == nil || g.Members[0].Postnummer.Code != "7400" {
		t.Fatalf("a member's postnummer = %+v", g.Members[0].Postnummer)
	}
	// Review F4: each member's observers, newest first; absent when none.
	hb := g.Members[0].HeardBy
	if len(hb) != 2 || hb[0].Observer != "obs-south" || hb[0].LastHeard != stT0.Format(time.RFC3339) || hb[1].Observer != "obs-north" {
		t.Fatalf("aaaa heard by = %+v, want obs-south then obs-north", hb)
	}
	if len(g.Members[1].HeardBy) != 0 || len(g.Members[2].HeardBy) != 1 || len(g.StillHeardNodes[0].HeardBy) != 0 {
		t.Fatalf("heard by of bbbb and cccc = %+v, %+v", g.Members[1].HeardBy, g.Members[2].HeardBy)
	}
	if len(g.StillHeardNodes) != 1 || g.StillHeardNodes[0].PubKey != "dddd" {
		t.Fatalf("still heard = %+v", g.StillHeardNodes)
	}
	e := resp.Groups[1]
	if e.Kind != "network-wide" || e.State != "ended" || e.EndReason != "cleared" || e.Verdict != "false-alarm" ||
		e.VerdictAt != stT0.Add(-30*time.Minute).Format(time.RFC3339) || e.Postnummer != nil || len(e.Members) != 0 {
		t.Fatalf("network-wide entry = %+v", e)
	}
	if e.Members == nil || e.StillHeardNodes == nil {
		t.Fatal("empty lists must be [] not null")
	}

	w = f.do("GET", "/api/admin/silence-groups?limit=1", strongTestKey, "")
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || len(resp.Groups) != 1 || resp.Groups[0].ID != "2" {
		t.Fatalf("limit=1 = %s", w.Body)
	}
	for _, bad := range []string{"0", "-1", "abc", "100000"} {
		if w := f.do("GET", "/api/admin/silence-groups?limit="+bad, strongTestKey, ""); w.Code != 400 {
			t.Errorf("limit=%s = %d, want 400", bad, w.Code)
		}
	}
}

func TestSilenceGroupsWithoutTablesIsAnEmptyLog1389(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		f := newSTServerFix(t, enabled, false)
		w := f.do("GET", "/api/admin/silence-groups", strongTestKey, "")
		if w.Code != 200 {
			t.Fatalf("enabled=%v: %d %s", enabled, w.Code, w.Body)
		}
		var resp SilenceGroupsResponse
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Enabled != enabled || resp.Groups == nil || len(resp.Groups) != 0 || resp.Settings != nil {
			t.Fatalf("enabled=%v: %s", enabled, w.Body)
		}
	}
}

func TestSilenceGroupsVerdictIsQueuedForTheIngestor1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	w := f.do("POST", "/api/admin/silence-groups/2/verdict", strongTestKey, `{"verdict":"real-cut"}`)
	if w.Code != http.StatusAccepted {
		t.Fatalf("verdict = %d %s", w.Code, w.Body)
	}
	var acc SilenceGroupVerdictAccepted
	if err := json.Unmarshal(w.Body.Bytes(), &acc); err != nil || !channelregistry.ValidID(acc.RequestID) {
		t.Fatalf("accepted = %s", w.Body)
	}
	q := channelregistry.NewQueue(silencetrial.QueueDir(f.db.path))
	pending, err := q.PendingValues()
	if err != nil || len(pending) != 1 {
		t.Fatalf("queued = %d (%v)", len(pending), err)
	}
	var cmd silencetrial.VerdictCommand
	if err := json.Unmarshal(pending[0].Data, &cmd); err != nil {
		t.Fatal(err)
	}
	if cmd.RequestID != acc.RequestID || cmd.GroupID != 2 || cmd.Verdict != silencetrial.VerdictRealCut || cmd.Validate() != nil {
		t.Fatalf("command = %+v", cmd)
	}
	// Clearing a verdict is allowed.
	if w := f.do("POST", "/api/admin/silence-groups/1/verdict", strongTestKey, `{"verdict":""}`); w.Code != http.StatusAccepted {
		t.Fatalf("clear = %d %s", w.Code, w.Body)
	}
	for _, tc := range []struct {
		path, body string
		code       int
	}{
		{"/api/admin/silence-groups/99/verdict", `{"verdict":"real-cut"}`, 404},
		{"/api/admin/silence-groups/abc/verdict", `{"verdict":"real-cut"}`, 404},
		{"/api/admin/silence-groups/2/verdict", `{"verdict":"power-cut"}`, 400},
		{"/api/admin/silence-groups/2/verdict", `{"verdict":"real-cut","note":"x"}`, 400},
		{"/api/admin/silence-groups/2/verdict", `not json`, 400},
		{"/api/admin/silence-groups/2/verdict", `{"verdict":"real-cut"}{}`, 400},
	} {
		if w := f.do("POST", tc.path, strongTestKey, tc.body); w.Code != tc.code {
			t.Errorf("POST %s %s = %d %s, want %d", tc.path, tc.body, w.Code, w.Body, tc.code)
		}
	}
	if pending, _ := q.PendingValues(); len(pending) != 2 {
		t.Fatalf("a refused request was queued: %d commands", len(pending))
	}
	// With the trial off nothing applies a verdict, so none is queued.
	off := newSTServerFix(t, false, true)
	off.seed()
	if w := off.do("POST", "/api/admin/silence-groups/2/verdict", strongTestKey, `{"verdict":"real-cut"}`); w.Code != http.StatusConflict {
		t.Fatalf("verdict with the trial off = %d %s, want 409", w.Code, w.Body)
	}
}

func TestSilenceGroupsLeaveNoPublicTrace1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	// RegisterRoutes installs perfMiddleware on the router itself.
	hit := func(method, path, key string) { f.do(method, path, key, "") }
	hit("GET", "/api/admin/silence-groups", "")
	hit("GET", "/api/admin/silence-groups", strongTestKey)
	hit("GET", "/api/admin/no-such-route-1389", "")
	for _, path := range []string{"/api/config/client", "/api/spec", "/api/perf"} {
		w := f.do("GET", path, "", "")
		if w.Code != 200 {
			t.Fatalf("%s = %d", path, w.Code)
		}
		// "silence" alone is in older texts (moments: "hours of silence").
		if body := strings.ToLower(w.Body.String()); stMentionsTrial(body) {
			t.Errorf("%s mentions the trial log: %s", path, body)
		}
	}
	// A probe of the trial route and of an unknown path count the same; the
	// admin's request is not counted at all.
	f.s.perfStats.mu.Lock()
	ep := f.s.perfStats.Endpoints["/api/"]
	f.s.perfStats.mu.Unlock()
	if ep == nil || ep.Count != 2 {
		t.Fatalf("perf must fold the trial route into the unknown-path key: %+v", ep)
	}
}

// stMentionsTrial reports whether low (lower case) names the trial log.
func stMentionsTrial(low string) bool {
	for _, s := range []string{"silence-group", "silencegroup", "silence_group", "silence-trial", "silencetrial", "silence_trial",
		// M2: the explanations' words and keys.
		"observer-quiet", "thin-coverage", "one-packet", "cannottell", "quietobservers", "quietonlymembers", "nearbyobservers"} {
		if strings.Contains(low, s) {
			return true
		}
	}
	return false
}

func TestSilenceGroupsPublicFilesDoNotMentionIt1389(t *testing.T) {
	err := filepath.Walk("../../public", func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if stMentionsTrial(strings.ToLower(string(b))) {
			t.Errorf("%s mentions the trial log", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Review F1: an admin's reads and verdicts leave no trace in the public
// perf stats at all (a slow one would otherwise list its path with 200 or
// 202, which no unknown path answers).
func TestSilenceGroupsAdminTrafficIsNotInPerf1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	f.s.perfStats.mu.Lock()
	before := f.s.perfStats.Requests
	f.s.perfStats.mu.Unlock()
	f.do("GET", "/api/admin/silence-groups", strongTestKey, "")
	f.do("POST", "/api/admin/silence-groups/2/verdict", strongTestKey, `{"verdict":"real-cut"}`)
	f.s.perfStats.mu.Lock()
	after := f.s.perfStats.Requests
	f.s.perfStats.mu.Unlock()
	if after != before {
		t.Fatalf("admin trial requests were counted in the public perf stats: %d -> %d", before, after)
	}
}

// Fix round F1: no public endpoint that lists components, tables, files or
// timings names the trial, whether it is on or off, and also when an
// earlier trial left its tables, its verdict queue and a stats file whose
// writer_perf holds the trial's component (an older ingestor build wrote
// it). The test walks the router: every GET route without path variables
// is asked without a key, so an endpoint added later is covered without
// editing the list. M2 (#1389) widened the walk from the diagnostic
// prefixes to every such route, with the entries' explanations (reasons,
// quiet observers) in the log; the diagnostic ones must also answer
// without a 500.
func TestSilenceTrialLeavesNoTraceOnPublicDiagnostics1389(t *testing.T) {
	prefixes := []string{"/api/perf", "/api/health", "/api/stats", "/api/config", "/api/mqtt", "/api/spec", "/api/docs"}
	mustWalk := []string{"/api/perf", "/api/perf/io", "/api/perf/sqlite", "/api/perf/write-sources", "/api/perf/ws-clients",
		"/api/healthz", "/api/health", "/api/stats", "/api/mqtt/status", "/api/config/client", "/api/config/cache", "/api/spec",
		"/api/nodes", "/api/observers", "/api/packets", "/api/analytics/stations", "/api/moments"}
	diagnostic := func(p string) bool {
		for _, pre := range prefixes {
			if strings.HasPrefix(p, pre) {
				return true
			}
		}
		return false
	}
	for _, enabled := range []bool{true, false} {
		f := newSTServerFix(t, enabled, true)
		f.seed()
		stats := filepath.Join(t.TempDir(), "ingestor-stats.json")
		t.Setenv("CORESCOPE_INGESTOR_STATS", stats)
		resetSourceLivenessCache()
		snap := `{"count":3,"contention_total":0,"wait_ms_p50":0.1,"wait_ms_p95":0.1,"wait_ms_p99":0.1,"wait_ms_max":0.1,` +
			`"hold_ms_p50":0.2,"hold_ms_p95":0.2,"hold_ms_p99":0.2,"hold_ms_max":0.2}`
		body := `{"sampledAt":"` + time.Now().UTC().Format(time.RFC3339) + `","tx_inserted":5,` +
			`"writer_perf":{"mqtt_handler":` + snap + `,"` + silencetrial.WriterComponent + `":` + snap + `}}`
		if err := os.WriteFile(stats, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		q := channelregistry.NewQueue(silencetrial.QueueDir(f.db.path))
		if err := q.EnqueueValue("0123456789abcdef1389", silencetrial.VerdictCommand{RequestID: "0123456789abcdef1389", GroupID: 2,
			Verdict: silencetrial.VerdictRealCut, CreatedAt: 1}, silencetrial.MaxQueued); err != nil {
			t.Fatal(err)
		}
		// Traffic on the trial route first, admin and not, so the perf
		// stats have had their chance to record it.
		f.do("GET", "/api/admin/silence-groups", strongTestKey, "")
		f.do("GET", "/api/admin/silence-groups", "", "")
		f.do("POST", "/api/admin/silence-groups/2/verdict", strongTestKey, `{"verdict":"false-alarm"}`)

		var walked []string
		err := f.router.Walk(func(route *mux.Route, _ *mux.Router, _ []*mux.Route) error {
			tmpl, err := route.GetPathTemplate()
			if err != nil || strings.Contains(tmpl, "{") {
				return nil
			}
			if ms, err := route.GetMethods(); err != nil || !stHas(ms, "GET") {
				return nil
			}
			walked = append(walked, tmpl)
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range mustWalk {
			if !stHas(walked, p) {
				t.Fatalf("the walk missed %s (walked %v)", p, walked)
			}
		}
		for _, p := range walked {
			w := f.do("GET", p, "", "")
			// 503 is healthz without a loaded store; other routes may fail
			// on this bare fixture, but must still name nothing.
			// The routes the walk must reach answer too (review F4), so
			// the check on their body means something.
			if (diagnostic(p) || stHas(mustWalk, p)) && w.Code == http.StatusInternalServerError {
				t.Errorf("enabled=%v %s = %d", enabled, p, w.Code)
			}
			if low := strings.ToLower(w.Body.String() + fmt.Sprint(w.Header())); stMentionsTrial(low) {
				t.Errorf("enabled=%v %s names the trial: %.400s", enabled, p, low)
			}
		}
		// The filter is surgical: the other components stay.
		if w := f.do("GET", "/api/perf/write-sources", "", ""); !strings.Contains(w.Body.String(), `"mqtt_handler"`) {
			t.Errorf("write-sources lost the other writer components: %s", w.Body)
		}
	}
}

func stHas(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

// Fix round F5 (review mutant A1): a server whose configured apiKey is weak
// never opens the trial log, not even to the right (weak) key: the route
// answers like an unknown path, as requireAPIKey's weak-key rule demands.
func TestSilenceGroupsWeakConfiguredKeyIsNoAdmin1389(t *testing.T) {
	for _, weak := range []string{"weak", "your-secret-api-key-here", "short-key-1389"} {
		if !IsWeakAPIKey(weak) {
			t.Fatalf("%q must count as weak for this test", weak)
		}
		f := newSTServerFix(t, true, true)
		f.seed()
		f.s.cfg.APIKey = weak
		for _, rq := range []struct{ method, path, body string }{
			{"GET", "/api/admin/silence-groups", ""},
			{"POST", "/api/admin/silence-groups/2/verdict", `{"verdict":"real-cut"}`},
		} {
			got := f.do(rq.method, rq.path, weak, rq.body)
			want := f.do(rq.method, "/api/admin/no-such-route-1389", weak, rq.body)
			if got.Code != want.Code || got.Body.String() != want.Body.String() {
				t.Errorf("apiKey %q: %s %s = %d %q, an unknown path = %d %q", weak, rq.method, rq.path, got.Code, got.Body, want.Code, want.Body)
			}
		}
		if _, err := os.Stat(silencetrial.QueueDir(f.db.path)); err == nil {
			t.Errorf("apiKey %q: a verdict was queued", weak)
		}
	}
}

// Fix round F5 (review mutant A6): only POST queues a verdict; any other
// method on the verdict path, even an admin's, is an unknown path and
// queues nothing.
func TestSilenceGroupsVerdictIsPostOnly1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	for _, method := range []string{"GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"} {
		w := f.do(method, "/api/admin/silence-groups/2/verdict", strongTestKey, `{"verdict":"real-cut"}`)
		if w.Code != http.StatusNotFound {
			t.Errorf("%s on the verdict path = %d %s, want 404", method, w.Code, w.Body)
		}
	}
	if _, err := os.Stat(silencetrial.QueueDir(f.db.path)); err == nil {
		t.Fatal("a verdict was queued by a method other than POST")
	}
	if w := f.do("POST", "/api/admin/silence-groups/2/verdict", strongTestKey, `{"verdict":"real-cut"}`); w.Code != http.StatusAccepted {
		t.Fatalf("POST = %d %s, want 202", w.Code, w.Body)
	}
}

// Review F4: a log written before the observer table existed is still
// served, without observers.
func TestSilenceGroupsServeALogWithoutTheObserverTable1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	f.exec(`DROP TABLE silence_group_node_observers`)
	w := f.do("GET", "/api/admin/silence-groups", strongTestKey, "")
	var resp SilenceGroupsResponse
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &resp) != nil || len(resp.Groups) != 2 || len(resp.Groups[0].Members) != 3 {
		t.Fatalf("= %d %s", w.Code, w.Body)
	}
	if len(resp.Groups[0].Members[0].HeardBy) != 0 {
		t.Fatalf("heard by without a table = %+v", resp.Groups[0].Members[0].HeardBy)
	}
}
