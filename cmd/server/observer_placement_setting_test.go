package main

// #1122 follow-up: estimatedPositions.observers is its own switch for the
// postnummer placement of observers without a position. Missing, it follows
// estimatedPositions.enabled; set, it decides the observer placement alone
// and leaves every other estimate to enabled. The owner's production config
// is {"enabled": false, "observers": true}: observers at their postnummer,
// no other estimate anywhere.

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

func op1122Bool(b bool) *bool { return &b }

// op1122PolicyConfig is a config with the two switches as given (nil leaves
// the key out).
func op1122PolicyConfig(enabled, observers *bool) *Config {
	return &Config{Port: 3000, EstimatedPositions: &EstimatedPositionsConfig{Enabled: enabled, Observers: observers}}
}

// op1122Policies is every combination of the two keys, with the observer
// placement and the other estimates each one must give.
var op1122Policies = []struct {
	name               string
	raw                string
	enabled, observers *bool
	wantEstimates      bool
	wantObservers      bool
}{
	{"no section", `{}`, nil, nil, true, true},
	{"empty section", `{"estimatedPositions":{}}`, nil, nil, true, true},
	{"enabled true, observers missing", `{"estimatedPositions":{"enabled":true}}`, op1122Bool(true), nil, true, true},
	{"enabled false, observers missing", `{"estimatedPositions":{"enabled":false}}`, op1122Bool(false), nil, false, false},
	{"enabled missing, observers true", `{"estimatedPositions":{"observers":true}}`, nil, op1122Bool(true), true, true},
	{"enabled missing, observers false", `{"estimatedPositions":{"observers":false}}`, nil, op1122Bool(false), true, false},
	{"enabled true, observers true", `{"estimatedPositions":{"enabled":true,"observers":true}}`, op1122Bool(true), op1122Bool(true), true, true},
	{"enabled true, observers false", `{"estimatedPositions":{"enabled":true,"observers":false}}`, op1122Bool(true), op1122Bool(false), true, false},
	{"enabled false, observers true", `{"estimatedPositions":{"enabled":false,"observers":true}}`, op1122Bool(false), op1122Bool(true), false, true},
	{"enabled false, observers false", `{"estimatedPositions":{"enabled":false,"observers":false}}`, op1122Bool(false), op1122Bool(false), false, false},
}

// The config file decides both switches at startup, /api/config/client
// publishes both effective values, and a later change to the config struct
// changes neither (restart required, as for enabled).
func TestObserverPlacementSettingConfig(t *testing.T) {
	for _, tc := range op1122Policies {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(tc.raw), 0600); err != nil {
				t.Fatal(err)
			}
			cfg, err := LoadConfig(dir)
			if err != nil {
				t.Fatal(err)
			}
			s := NewServer(nil, cfg, nil)
			if s.estimatedPositionsEnabled() != tc.wantEstimates || s.observerPlacementEnabled() != tc.wantObservers {
				t.Fatalf("estimates=%v observers=%v, want %v %v", s.estimatedPositionsEnabled(), s.observerPlacementEnabled(), tc.wantEstimates, tc.wantObservers)
			}
			flipE, flipO := !tc.wantEstimates, !tc.wantObservers
			cfg.EstimatedPositions = &EstimatedPositionsConfig{Enabled: &flipE, Observers: &flipO}
			w := httptest.NewRecorder()
			s.handleConfigClient(w, httptest.NewRequest("GET", "/api/config/client", nil))
			var resp struct {
				EstimatedPositions map[string]json.RawMessage `json:"estimatedPositions"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			want := map[string]string{"enabled": boolJSON(tc.wantEstimates), "observers": boolJSON(tc.wantObservers)}
			if len(resp.EstimatedPositions) != len(want) {
				t.Fatalf("estimatedPositions = %s, want exactly enabled and observers", w.Body.String())
			}
			for k, v := range want {
				if string(resp.EstimatedPositions[k]) != v {
					t.Fatalf("estimatedPositions.%s = %s, want %s (%s)", k, resp.EstimatedPositions[k], v, w.Body.String())
				}
			}
		})
	}
}

func boolJSON(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

// A non-boolean observers key stops LoadConfig with a clear error, as one
// for enabled does: a string "false" must not silently place observers.
func TestObserverPlacementSettingInvalid(t *testing.T) {
	for _, raw := range []string{
		`{"estimatedPositions":{"observers":"false"}}`,
		`{"estimatedPositions":{"observers":0}}`,
		`{"estimatedPositions":{"observers":null}}`,
		`{"estimatedPositions":{"enabled":false,"observers":"true"}}`,
	} {
		t.Run(raw, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(raw), 0600); err != nil {
				t.Fatal(err)
			}
			_, err := LoadConfig(dir)
			if err == nil || !strings.Contains(err.Error(), "estimatedPositions.observers must be a boolean") {
				t.Fatalf("want an explicit config error, got %v", err)
			}
		})
	}
}

// Only the canonical key decides, as for enabled: a case variant such as
// "Observers" (which encoding/json alone would accept) is ignored, so the
// placement follows enabled.
func TestObserverPlacementSettingCanonicalKeyOnly(t *testing.T) {
	for _, tc := range []struct {
		raw  string
		want bool
	}{
		{`{"estimatedPositions":{"enabled":false,"Observers":true}}`, false},
		{`{"estimatedPositions":{"enabled":true,"OBSERVERS":false}}`, true},
	} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(tc.raw), 0600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(dir)
		if err != nil {
			t.Fatal(err)
		}
		if got := NewServer(nil, cfg, nil).observerPlacementEnabled(); got != tc.want {
			t.Errorf("%s: observer placement %v, want %v", tc.raw, got, tc.want)
		}
	}
}

// The real binary refuses to start on a non-boolean observers key. The
// 30 s bound leaves room for a -race test binary's own start-up (about 9 s
// on a 4-CPU machine); a server that went on to serve would never exit.
func TestObserverPlacementSettingInvalidStartup(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"estimatedPositions":{"enabled":false,"observers":"true"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestEstimatedPositionsStartupHelper$", "-test.count=1")
	cmd.Env = append(os.Environ(), "CORESCOPE_ESTIMATED_POSITIONS_HELPER=1", "CORESCOPE_ESTIMATED_POSITIONS_TEST_CONFIG="+dir, "ENABLE_PPROF=false")
	out, err := cmd.CombinedOutput()
	if err == nil || ctx.Err() != nil {
		t.Fatalf("must reject startup promptly: %v, %s", err, out)
	}
	if !strings.Contains(string(out), "[config] fatal:") || !strings.Contains(string(out), "estimatedPositions.observers must be a boolean") || strings.Contains(string(out), "panic:") {
		t.Fatalf("expected clear startup rejection, got %s", out)
	}
}

// The startup log line names the effective observer placement and why.
func TestObserverPlacementSettingLogLine(t *testing.T) {
	for _, tc := range []struct {
		cfg  *Config
		want string
	}{
		{&Config{}, "observer postnummer placement ON (follows estimatedPositions.enabled, default true)"},
		{op1122PolicyConfig(op1122Bool(true), nil), "observer postnummer placement ON (follows estimatedPositions.enabled=true)"},
		{op1122PolicyConfig(op1122Bool(false), nil), "observer postnummer placement OFF (follows estimatedPositions.enabled=false)"},
		{op1122PolicyConfig(op1122Bool(false), op1122Bool(true)), "observer postnummer placement ON (estimatedPositions.observers=true; other estimates OFF)"},
		{op1122PolicyConfig(op1122Bool(true), op1122Bool(false)), "observer postnummer placement OFF (estimatedPositions.observers=false; other estimates ON)"},
		{op1122PolicyConfig(nil, op1122Bool(true)), "observer postnummer placement ON (estimatedPositions.observers=true; other estimates ON)"},
	} {
		if got := tc.cfg.observerPlacementLogLine(); got != "[config] estimatedPositions: "+tc.want {
			t.Errorf("got %q, want %q", got, tc.want)
		}
	}
}

// /api/observers (list and detail) and the wardriving observer coverage
// follow observers alone, under every combination of the two keys.
func TestObserverPlacementSettingServes(t *testing.T) {
	for _, tc := range op1122Policies {
		t.Run(tc.name, func(t *testing.T) {
			srv, router := op1122ServerIATA(t, op1122PolicyConfig(tc.enabled, tc.observers))
			op1122Wardriving(t, srv.db)
			srv.recomputeObserverPostnummer()

			list := op1122List(t, router, "/api/observers?bypass=1")
			detail, raw := op1122Detail(t, router, op1122Inside)
			rows, wraw := op1122WardrivingRows(t, router)
			if tc.wantObservers {
				op1122AssertPlaced(t, list[op1122Inside], "8000", "Aarhus C", 2)
				op1122AssertPlaced(t, detail, "8000", "Aarhus C", 2)
				op1122AssertWardrivingPlaced(t, rows, wraw, "IATA", "8000", "Aarhus C", 1)
				return
			}
			for _, o := range list {
				op1122AssertNotPlaced(t, o)
			}
			op1122AssertNotPlaced(t, detail)
			for k := range raw {
				if strings.HasPrefix(k, "approx") || k == "positionSource" {
					t.Errorf("detail leaks %s", k)
				}
			}
			// Wardriving falls back to the IATA centroid, as with the
			// whole feature off.
			op1122AssertWardrivingSource(t, rows, wraw, "IATA", PositionSourceIATA)
			op1122AssertWardrivingSource(t, rows, wraw, "Inside", PositionSourceNone)
			for name, r := range wraw {
				for k := range r {
					if strings.HasPrefix(k, "approx") {
						t.Errorf("wardriving %s leaks %s", name, k)
					}
				}
			}
		})
	}
}

// With {"enabled": false, "observers": true} the placement is still
// computed by the neighbour-graph rebuild (which nothing gates on enabled),
// and the hidden rules still hold: a hidden neighbour shapes no estimate and
// a hidden observer is never placed.
func TestObserverPlacementSettingRebuildAndHiding(t *testing.T) {
	prod := func() *Config { return op1122PolicyConfig(op1122Bool(false), op1122Bool(true)) }
	srv, router := op1122Server(t, prod())
	srv.recomputeNeighborGraphCacheTick(true)
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside], "8000", "Aarhus C", 2)
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Hidden], "5000", "Odense C", 1)

	cfg := prod()
	cfg.SetNodeBlacklist([]string{nb1122Odense})
	srv, router = op1122Server(t, cfg)
	srv.recomputeObserverPostnummer()
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Hidden], "8000", "Aarhus C", 1)

	cfg = prod()
	cfg.SetHiddenNamePrefixes([]string{"🚫"})
	srv, router = op1122Server(t, cfg)
	op1122Exec(t, srv.db, "UPDATE observers SET name = '🚫 Inside' WHERE id = ?", op1122Inside)
	srv.recomputeObserverPostnummer()
	op1122AssertNotPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside])
	o, _ := op1122Detail(t, router, op1122Inside)
	op1122AssertNotPlaced(t, o)
}

// The production combination turns on nothing but the observer placement:
// a node without GPS gets no estimated position, gps-sanity and the Areas
// position gaps stay off.
func TestObserverPlacementSettingOtherEstimatesStayOff(t *testing.T) {
	const ghost = "c1220000000000000000000000000000000000000000000000000000000000c1"
	for _, tc := range []struct {
		name          string
		cfg           *Config
		wantEstimates bool
	}{
		{"enabled false, observers true", op1122PolicyConfig(op1122Bool(false), op1122Bool(true)), false},
		{"enabled true, observers false", op1122PolicyConfig(op1122Bool(true), op1122Bool(false)), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, router := op1122Server(t, tc.cfg)
			op1122Exec(t, srv.db, "INSERT INTO nodes (public_key, name, role) VALUES (?, 'No GPS', 'repeater')", ghost)
			op1122Exec(t, srv.db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, 9, ?)", ghost, nb1122Aarhus, time.Now().UTC().Format(time.RFC3339))

			w := httptest.NewRecorder()
			srv.handleNodeDetail(w, mux.SetURLVars(httptest.NewRequest("GET", "/api/nodes/"+ghost, nil), map[string]string{"pubkey": ghost}))
			if w.Code != 200 {
				t.Fatalf("node detail: %d %s", w.Code, w.Body.String())
			}
			var node struct {
				Node map[string]json.RawMessage `json:"node"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &node); err != nil {
				t.Fatal(err)
			}
			if _, has := node.Node["estimated_lat"]; has != tc.wantEstimates {
				t.Fatalf("node estimate present=%v, want %v: %s", has, tc.wantEstimates, w.Body.String())
			}

			w = httptest.NewRecorder()
			router.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/gps-sanity", nil))
			disabled := strings.Contains(w.Body.String(), `"estimatedPositionsEnabled":false`)
			if w.Code != 200 || disabled == tc.wantEstimates {
				t.Fatalf("gps-sanity: %d %s, want estimates %v", w.Code, w.Body.String(), tc.wantEstimates)
			}
			if _, _, _, _, _, ok := srv.estimateNodePosition(ghost); ok != tc.wantEstimates {
				t.Fatalf("estimateNodePosition ok=%v, want %v", ok, tc.wantEstimates)
			}
		})
	}
}

// The OpenAPI document names the new key on the client config and on the
// observer placement.
func TestObserverPlacementSettingOpenAPI(t *testing.T) {
	cc := routeDescriptions()["GET /api/config/client"].Description
	if !strings.Contains(cc, "estimatedPositions: {enabled: boolean, observers: boolean}") {
		t.Errorf("client config description lacks observers: %q", cc)
	}
	ps := componentSchemas()["Observer"].(*openAPISchema).Properties["positionSource"].Description
	if !strings.Contains(ps, "Turned off by estimatedPositions.observers=false") {
		t.Errorf("Observer.positionSource does not name its switch: %q", ps)
	}
	wd := routeDescriptions()["GET /api/analytics/wardriving"].Description
	if !strings.Contains(wd, "estimatedPositions.observers switch") {
		t.Errorf("wardriving description does not name its switch: %q", wd)
	}
}
