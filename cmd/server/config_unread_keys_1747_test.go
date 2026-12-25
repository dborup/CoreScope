package main

import (
	"bytes"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/configkey"
)

// exampleConfig1747 is the shipped config.example.json.
func exampleConfig1747(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func keySet1747(keys []string) map[string]bool {
	m := make(map[string]bool, len(keys))
	for _, k := range keys {
		m[k] = true
	}
	return m
}

// serverConfigTags1747 lists the top-level json tags of the server's Config.
func serverConfigTags1747() map[string]bool {
	tags := map[string]bool{}
	ct := reflect.TypeOf(Config{})
	for i := 0; i < ct.NumField(); i++ {
		f := ct.Field(i)
		name := strings.Split(f.Tag.Get("json"), ",")[0]
		if f.IsExported() && name != "" && name != "-" {
			tags[name] = true
		}
	}
	return tags
}

// serverExactReads1747 lists the top-level keys the server asks for by exact
// key while it loads doc.
//
// It sees only the reads that loading doc makes. A future configkey read
// that runs only when some other section is present is missed unless that
// section is in config.example.json; add the section to the example (or
// the key to configkey.ServerKeys by hand) when you add such a read.
func serverExactReads1747(t *testing.T, doc []byte) map[string]bool {
	t.Helper()
	cfg := newDefaultConfig()
	if err := json.Unmarshal(doc, cfg); err != nil {
		t.Fatal(err)
	}
	keys := configkey.New(doc, nil)
	if err := cfg.applyCanonicalKeys(keys); err != nil {
		t.Fatal(err)
	}
	cfg.extractTypedMapBlocks()
	return keySet1747(keys.Requested())
}

// #1747: the shared server list holds exactly the top-level keys the server
// reads: a key it reads is never named at start as doing nothing, and a key
// it stops reading is named again. The reads are the Config json tags plus
// the exact-key reads made while loading the example (see
// serverExactReads1747 for what that cannot see).
func TestServerKeyListMatchesWhatTheServerReads1747(t *testing.T) {
	list := keySet1747(configkey.ServerKeys())
	read := serverConfigTags1747()
	for k := range serverExactReads1747(t, exampleConfig1747(t)) {
		read[k] = true
	}
	var missing, stale []string
	for k := range read {
		if !list[k] {
			missing = append(missing, k)
		}
	}
	for k := range list {
		if !read[k] {
			stale = append(stale, k)
		}
	}
	sort.Strings(missing)
	sort.Strings(stale)
	if len(missing) > 0 {
		t.Errorf("the server reads %q, but configkey.ServerKeys does not list them", missing)
	}
	if len(stale) > 0 {
		t.Errorf("configkey.ServerKeys lists %q, which the server does not read", stale)
	}
}

// At start the server names, in one line, the top-level keys of the
// operator's file that nothing reads: names only, and an unknown key never
// stops the start.
func TestServerLogsTopLevelKeysNothingReads1747(t *testing.T) {
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", `{
		"port": 3123,
		"https": {"cert": "/secret-1747/cert.pem", "key": "/secret-1747/key.pem"},
		"defaultRegion": "SECRET1747",
		"mqttSources": [],
		"_comment_https": "old"
	}`)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	cfg, err := LoadConfig(dir)
	log.SetOutput(os.Stderr)
	if err != nil {
		t.Fatalf("an unknown key must not stop the start: %v", err)
	}
	if cfg.Port != 3123 {
		t.Fatalf("port = %d, want 3123", cfg.Port)
	}
	var lines []string
	for _, l := range strings.Split(buf.String(), "\n") {
		if strings.Contains(l, "defaultRegion") || strings.Contains(l, "https") {
			lines = append(lines, l)
		}
	}
	if len(lines) != 1 || !strings.Contains(lines[0], `"defaultRegion", "https"`) {
		t.Fatalf("want one line naming defaultRegion and https, got %q", lines)
	}
	if strings.Contains(buf.String(), "SECRET1747") || strings.Contains(buf.String(), "secret-1747") {
		t.Fatalf("the log carries a value: %q", buf.String())
	}
	for _, read := range []string{"mqttSources", "port", "_comment_https"} {
		if strings.Contains(lines[0], read) {
			t.Fatalf("line %q names %s", lines[0], read)
		}
	}
}
