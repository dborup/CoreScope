package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Issue #1527: a config.json that exists but cannot be read or decoded used
// to be skipped with one log line, and the server started on the built-in
// defaults -- which have no nodeBlacklist, observerBlacklist or
// hiddenNamePrefixes, so a typo in an unrelated setting made hidden nodes
// public. Now LoadConfig returns an error for it and hands back no Config
// at all, so no partial decode can be served (#694), and main stops.

// hiddenNodesConfig is the shape the issue is about: the privacy lists come
// first, so the decoder has already filled them when it reaches the broken
// field, and the API key sits beside them. Neither may survive.
func hiddenNodesConfig(broken string) string {
	return `{
  "apiKey": "secret-api-key-1527",
  "nodeBlacklist": ["aabbccdd"],
  "hiddenNamePrefixes": ["🚫"],
  ` + broken + `
}`
}

// assertConfigStop checks one stop case: an error that names the file and
// says why, and no Config alongside it.
func assertConfigStop(t *testing.T, dir, file string, wantInErr ...string) {
	t.Helper()
	var cfg *Config
	var err error
	logged := captureLog(func() { cfg, err = LoadConfig(dir) })
	if err == nil {
		t.Fatalf("LoadConfig accepted a broken %s and served port=%d nodeBlacklist=%v", file, cfg.Port, cfg.NodeBlacklist)
	}
	if cfg != nil {
		t.Errorf("LoadConfig returned a Config alongside the error: %+v", cfg)
	}
	msg := err.Error()
	if !strings.Contains(msg, filepath.Join(dir, file)) {
		t.Errorf("error does not name the file %s: %q", filepath.Join(dir, file), msg)
	}
	for _, w := range wantInErr {
		if !strings.Contains(msg, w) {
			t.Errorf("error does not contain %q: %q", w, msg)
		}
	}
	for _, secret := range []string{"secret-api-key-1527", "aabbccdd", "🚫", "not-a-port"} {
		if strings.Contains(msg, secret) || strings.Contains(logged, secret) {
			t.Errorf("a config value %q reached the error or the log:\nerr: %s\nlog: %s", secret, msg, logged)
		}
	}
}

func TestLoadConfigStopsOnBrokenFile1527(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		want       []string
	}{
		{"wrong type in a top-level field", hiddenNodesConfig(`"port": "not-a-port"`),
			[]string{"wrong JSON type for field port", "byte offset"}},
		{"wrong type in a nested block", hiddenNodesConfig(`"retention": {"packetDays": "30"}`),
			[]string{"wrong JSON type for field retention.packetDays", "byte offset"}},
		{"wrong type in a list", hiddenNodesConfig(`"observerBlacklist": ["ok", 7]`),
			[]string{"wrong JSON type for field observerBlacklist", "byte offset"}},
		{"invalid JSON", hiddenNodesConfig(`"port": 3000,`),
			[]string{"invalid JSON at line ", "(byte offset "}},
		{"truncated JSON", `{"apiKey": "secret-api-key-1527", "nodeBlacklist": ["aabbccdd"`,
			[]string{"invalid JSON at line ", "(byte offset "}},
		{"empty file", ``, []string{"empty"}},
		{"whitespace only", " \n\t\n", []string{"empty"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			writeConfigFile(t, dir, "config.json", tc.body)
			assertConfigStop(t, dir, "config.json", tc.want...)
		})
	}
}

// The second candidate is read only when the first does not exist. A broken
// config.json does not fall through to data/config.json: that file may be a
// stale copy, SaveGeoFilter writes to the first file that exists, and the
// Docker ingestor reads the first path too -- so serving the second would
// silently run on settings the owner is not editing.
func TestLoadConfigBrokenFirstDoesNotFallThrough1527(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", hiddenNodesConfig(`"retention": {"packetDays": "30"}`))
	writeConfigFile(t, dir, "data/config.json", `{"port": 9090, "nodeBlacklist": []}`)
	assertConfigStop(t, dir, "config.json", "retention.packetDays")
}

// A good data/config.json is still used when there is no config.json, and a
// broken data/config.json stops the start like a broken first file.
func TestLoadConfigSecondCandidate1527(t *testing.T) {
	t.Run("good second, no first", func(t *testing.T) {
		dir := t.TempDir()
		writeConfigFile(t, dir, "data/config.json", `{"port": 9090, "nodeBlacklist": ["aabbccdd"]}`)
		cfg, err := LoadConfig(dir)
		if err != nil {
			t.Fatal(err)
		}
		if cfg.Port != 9090 || len(cfg.NodeBlacklist) != 1 {
			t.Errorf("data/config.json not served: port=%d nodeBlacklist=%v", cfg.Port, cfg.NodeBlacklist)
		}
	})
	t.Run("broken second, no first", func(t *testing.T) {
		dir := t.TempDir()
		writeConfigFile(t, dir, "data/config.json", hiddenNodesConfig(`"port": "not-a-port"`))
		assertConfigStop(t, dir, filepath.Join("data", "config.json"), "wrong JSON type for field port")
	})
}

func TestLoadConfigStopsOnUnreadableFile1527(t *testing.T) {
	t.Run("directory in place of the file", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.Mkdir(filepath.Join(dir, "config.json"), 0o755); err != nil {
			t.Fatal(err)
		}
		writeConfigFile(t, dir, "data/config.json", `{"port": 9090}`)
		assertConfigStop(t, dir, "config.json", "could not be read")
	})
	t.Run("no read permission", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root reads a mode-000 file")
		}
		dir := t.TempDir()
		writeConfigFile(t, dir, "config.json", `{"port": 8080}`)
		p := filepath.Join(dir, "config.json")
		if err := os.Chmod(p, 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.Chmod(p, 0o644) })
		assertConfigStop(t, dir, "config.json", "could not be read", "permission denied")
	})
}

// No file at all, and a dangling link (Docker links config.json into the
// data volume), are "no config": the start continues on the defaults. So do
// `{}` and a file with only unknown keys -- the fresh-volume and old-config
// cases must keep starting.
func TestLoadConfigStillStartsWithoutUsableSettings1527(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(t *testing.T, dir string)
		port  int
	}{
		{"no file", func(t *testing.T, dir string) {}, 3000},
		{"dangling link", func(t *testing.T, dir string) {
			if err := os.Symlink(filepath.Join(dir, "gone.json"), filepath.Join(dir, "config.json")); err != nil {
				t.Skip(err)
			}
		}, 3000},
		{"empty object", func(t *testing.T, dir string) { writeConfigFile(t, dir, "config.json", `{}`) }, 3000},
		{"unknown keys are accepted", func(t *testing.T, dir string) {
			writeConfigFile(t, dir, "config.json", `{"port": 8088, "noSuchSetting": {"x": [1, "y"]}, "_comment": "note"}`)
		}, 8088},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			tc.setup(t, dir)
			cfg, err := LoadConfig(dir)
			if err != nil {
				t.Fatalf("LoadConfig refused the start: %v", err)
			}
			if cfg == nil || cfg.Port != tc.port {
				t.Fatalf("got %+v, want port %d", cfg, tc.port)
			}
		})
	}
}

func TestConfigStopStartupHelper1527(t *testing.T) {
	if os.Getenv("CORESCOPE_1527_HELPER") != "1" {
		t.Skip("subprocess helper")
	}
	os.Args = []string{"corescope-server", "-config-dir", os.Getenv("CORESCOPE_1527_CONFIG_DIR")}
	main()
}

// The process itself stops, promptly, with the file, the field and the
// offset in its output -- not a warning followed by a start on defaults.
func TestServerStopsOnBrokenConfig1527(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", hiddenNodesConfig(`"retention": {"packetDays": "30"}`))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestConfigStopStartupHelper1527$", "-test.count=1")
	cmd.Env = append(os.Environ(), "CORESCOPE_1527_HELPER=1", "CORESCOPE_1527_CONFIG_DIR="+dir, "ENABLE_PPROF=false")
	out, err := cmd.CombinedOutput()
	if err == nil || ctx.Err() != nil {
		t.Fatalf("server must stop promptly on a broken config.json: err=%v\n%s", err, out)
	}
	s := string(out)
	for _, want := range []string{"[config] fatal:", filepath.Join(dir, "config.json"), "retention.packetDays", "byte offset"} {
		if !strings.Contains(s, want) {
			t.Errorf("output lacks %q:\n%s", want, s)
		}
	}
	for _, bad := range []string{"using defaults", "panic:", "secret-api-key-1527", "aabbccdd"} {
		if strings.Contains(s, bad) {
			t.Errorf("output contains %q:\n%s", bad, s)
		}
	}
}

// assertConfigStopFor is the one-line form for the per-feature tests that
// used to pin "a wrong type drops the file": config.json holding cfgJSON
// must stop the load with an error that names field.
func assertConfigStopFor(t *testing.T, cfgJSON, field string) {
	t.Helper()
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", cfgJSON)
	cfg, err := LoadConfig(dir)
	if err == nil || cfg != nil {
		t.Fatalf("%s: want a stop, got cfg=%v err=%v", cfgJSON, cfg, err)
	}
	if !strings.Contains(err.Error(), "field "+field+" ") {
		t.Errorf("%s: error does not name field %s: %v", cfgJSON, field, err)
	}
}
