package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Issue #694: LoadConfig walks several candidate files and used to decode
// every one of them into the same *Config. encoding/json fills fields as it
// goes and keeps going past a type error, so a candidate that was rejected
// still left its fields -- and its maps -- behind for the next candidate to
// be merged into. The DHM block made that security-relevant: a rejected file
// could switch the terrain overlay and the profile proxy on, with its own
// token, while the config the operator actually meant to serve has no
// map.dhm at all.
//
// Since #1527 a candidate that fails to decode stops the load instead of
// being skipped, and LoadConfig returns no Config with the error. The tests
// below keep #694's guarantee in that form: nothing of a rejected file can
// be served, because nothing is returned.
//
// The fixture below is the reproduction from the issue: map.dhm comes
// *before* the broken key in the document, so the decoder has already taken
// it when it hits the error. Key order is load-bearing in every fixture
// here, which is why they are literal JSON rather than marshalled maps --
// json.Marshal sorts map keys and would put "areas" first, aborting the
// decode before it ever reaches "map".
const rejectedDHMCandidate = `{
  "port": 8080,
  "branding": {"siteName": "Leaked"},
  "regions": {"SJC": "Leaked Region"},
  "map": {"dhm": {"enabled": true, "token": "leaked-dhm-token", "profile": {"enabled": true}}},
  "areas": 5
}`

func writeConfigFile(t *testing.T, dir, name, body string) {
	t.Helper()
	if d := filepath.Dir(filepath.Join(dir, name)); d != dir {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// assertNoConfigFrom694 is the #694 guarantee under #1527: a candidate that
// fails to decode stops the load, and LoadConfig hands back no Config at all,
// so nothing the decoder took from the file before the error -- map.dhm and
// its token, branding, regions, port -- can reach a served config.
func assertNoConfigFrom694(t *testing.T, cfg *Config, err error) {
	t.Helper()
	if err == nil {
		t.Fatalf("a candidate that fails to decode was accepted: port=%d dhm=%+v branding=%v", cfg.Port, cfg.DHM, cfg.Branding)
	}
	if cfg != nil {
		t.Fatalf("a Config came back alongside the error, so a partial decode can be served: %+v", cfg)
	}
}

// TestLoadConfigRejectedCandidateDoesNotEnableDHM is the #694 reproduction:
// an enabled map.dhm with a token in a file that fails to decode, and a
// valid file without any DHM block behind it. Before #1527 the valid second
// file was served; now the broken first one stops the load (it is the file
// the owner edits), and no partial decode of it is returned.
func TestLoadConfigRejectedCandidateDoesNotEnableDHM(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", rejectedDHMCandidate)
	writeConfigFile(t, dir, "data/config.json", `{"port": 9090}`)

	cfg, err := LoadConfig(dir)
	assertNoConfigFrom694(t, cfg, err)
}

// TestLoadConfigValidFirstCandidateWins pins the precedence the loop has
// always had: the first readable, decodable file is the one served, and the
// later candidate is never merged on top of it.
func TestLoadConfigValidFirstCandidateWins(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", `{"port": 8081, "branding": {"siteName": "First"}}`)
	writeConfigFile(t, dir, "data/config.json", `{"port": 9091, "dbPath": "/second.db"}`)

	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 8081 {
		t.Errorf("expected port 8081 from the first candidate, got %d", cfg.Port)
	}
	if cfg.DBPath != "" {
		t.Errorf("the second candidate was merged in: dbPath %q", cfg.DBPath)
	}
	if cfg.Branding == nil || cfg.Branding["siteName"] != "First" {
		t.Errorf("expected the first candidate's branding, got %v", cfg.Branding)
	}
}

// TestLoadConfigRejectionIsReportedWithoutValues: the operator has to be
// able to see which file stopped the start and why, and neither the error
// nor the log may carry config values -- the rejected file is exactly the
// one that may hold a token. (#1527: an error that stops the start, where
// it used to be an "ignored" log line.)
func TestLoadConfigRejectionIsReportedWithoutValues(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", rejectedDHMCandidate)

	var cfg *Config
	var err error
	out := captureLog(func() { cfg, err = LoadConfig(dir) })
	assertNoConfigFrom694(t, cfg, err)
	msg := err.Error()
	if !strings.Contains(msg, filepath.Join(dir, "config.json")) {
		t.Errorf("error does not name the rejected file; got %q", msg)
	}
	if !strings.Contains(msg, "areas") {
		t.Errorf("error does not name the offending field; got %q", msg)
	}
	for _, secret := range []string{"leaked-dhm-token", "Leaked", "Leaked Region", "8080"} {
		if strings.Contains(msg, secret) || strings.Contains(out, secret) {
			t.Errorf("a config value %q was reported; err %q, log %q", secret, msg, out)
		}
	}
}

// TestLoadConfigSyntaxErrorRejectionReportsOffset: a syntax error has no
// field to name, so the offset is what the operator gets. Still no values.
func TestLoadConfigSyntaxErrorRejectionReportsOffset(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", `{"port": 8080, "branding": {"siteName": "Leaked"`)
	writeConfigFile(t, dir, "data/config.json", `{"port": 9090}`)

	cfg, err := LoadConfig(dir)
	assertNoConfigFrom694(t, cfg, err)
	if !strings.Contains(err.Error(), "offset") {
		t.Errorf("syntax error does not carry an offset; got %q", err)
	}
	if strings.Contains(err.Error(), "Leaked") {
		t.Errorf("syntax error leaked a config value; got %q", err)
	}
}

// TestLoadConfigEstimatedPositionsStillFailsStartup: the per-candidate
// rewrite must not turn the explicit startup failure for a malformed
// estimatedPositions policy into a silent fall-through to the next file.
func TestLoadConfigEstimatedPositionsStillFailsStartup(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", `{"port": 8080, "estimatedPositions": {"enabled": "false"}}`)
	writeConfigFile(t, dir, "data/config.json", `{"port": 9090}`)

	cfg, err := LoadConfig(dir)
	if err == nil {
		t.Fatalf("expected startup to fail on estimatedPositions.enabled, got cfg %+v", cfg)
	}
	if cfg != nil {
		t.Errorf("expected no config alongside the error, got %+v", cfg)
	}
	if !strings.Contains(err.Error(), "estimatedPositions.enabled") {
		t.Errorf("unexpected error: %v", err)
	}
}

// TestConfigExampleDecodesCleanly: the shipped example is what manage.sh
// copies into place on a fresh deployment, so it has to survive the loader
// as a whole. Before #694 it did not: `areas` is a map of area objects and
// the block carried a string "_comment", so the file failed to decode and
// only reached the server through the partial decode this issue removes.
// Every documentation note therefore has to sit where it is either a
// top-level `_comment_*` key or a field of a struct, never a value in a map
// of typed entries.
func TestConfigExampleDecodesCleanly(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, newDefaultConfig()); err != nil {
		t.Fatalf("config.example.json does not decode into Config: %v", err)
	}

	// And end to end: the example must come back as itself, not as defaults.
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", string(data))
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Areas) == 0 {
		t.Error("example areas did not survive the load")
	}
	if _, ok := cfg.Areas["_comment"]; ok {
		t.Error("the areas documentation note is still an area entry")
	}
	if cfg.Branding == nil {
		t.Error("example branding did not survive the load")
	}
}

// TestLoadConfigRejectedSoleCandidateStops is the one-file variant. Before
// #694 the rejected file used to BE the served config -- every field it had
// got as far as, map.dhm included; after #694 it was dropped and the
// built-in defaults were served, which have no blacklists or hidden
// prefixes (#1527). Now the start stops, with no Config returned.
func TestLoadConfigRejectedSoleCandidateStops(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", rejectedDHMCandidate)

	cfg, err := LoadConfig(dir)
	assertNoConfigFrom694(t, cfg, err)
}
