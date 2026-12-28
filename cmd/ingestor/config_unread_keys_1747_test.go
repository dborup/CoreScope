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

func exampleConfig1747(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// ingestorReads1747 lists the top-level keys the ingestor reads: its
// Config's json tags, and the keys it asks for by exact key while it loads
// the example.
//
// It sees only the reads that loading the example makes. A future configkey
// read that runs only when some other section is present is missed unless
// that section is in config.example.json; add the section to the example
// (or the key to configkey.IngestorKeys by hand) when you add such a read.
func ingestorReads1747(t *testing.T) map[string]bool {
	t.Helper()
	read := map[string]bool{}
	ct := reflect.TypeOf(Config{})
	for i := 0; i < ct.NumField(); i++ {
		f := ct.Field(i)
		name := strings.Split(f.Tag.Get("json"), ",")[0]
		if f.IsExported() && name != "" && name != "-" {
			read[name] = true
		}
	}
	keys := configkey.New(exampleConfig1747(t), nil)
	readDailyDagi(keys)
	var cfg Config
	if err := json.Unmarshal(exampleConfig1747(t), &cfg); err != nil {
		t.Fatal(err)
	}
	cfg.applyGates(keys)
	for _, k := range keys.Requested() {
		read[k] = true
	}
	return read
}

// #1747: the shared ingestor list holds exactly the top-level keys the
// ingestor reads.
func TestIngestorKeyListMatchesWhatTheIngestorReads1747(t *testing.T) {
	read := ingestorReads1747(t)
	list := map[string]bool{}
	for _, k := range configkey.IngestorKeys() {
		list[k] = true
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
		t.Errorf("the ingestor reads %q, but configkey.IngestorKeys does not list them", missing)
	}
	if len(stale) > 0 {
		t.Errorf("configkey.IngestorKeys lists %q, which the ingestor does not read", stale)
	}
}

// At start the ingestor names, in one line, the top-level keys nothing reads;
// a key only the server reads is not among them, and the start goes on.
func TestIngestorLogsTopLevelKeysNothingReads1747(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	doc := `{
		"dbPath": "x.db",
		"https": {"cert": "/secret-1747/cert.pem"},
		"defaultRegion": "SECRET1747",
		"logLevel": "debug",
		"port": 3000,
		"theme": {"accent": "#000"},
		"_comment": "ok"
	}`
	if err := os.WriteFile(path, []byte(doc), 0o644); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	log.SetOutput(&buf)
	cfg, err := LoadConfig(path)
	log.SetOutput(os.Stderr)
	if err != nil {
		t.Fatalf("an unknown key must not stop the start: %v", err)
	}
	if cfg.DBPath != "x.db" {
		t.Fatalf("dbPath = %q", cfg.DBPath)
	}
	var lines []string
	for _, l := range strings.Split(buf.String(), "\n") {
		if strings.Contains(l, "defaultRegion") || strings.Contains(l, "https") {
			lines = append(lines, l)
		}
	}
	// logLevel was documented once and never read (#1747 review F2): an old
	// config that still sets it starts, and the line names it.
	if len(lines) != 1 || !strings.Contains(lines[0], `"defaultRegion", "https", "logLevel"`) {
		t.Fatalf("want one line naming defaultRegion, https and logLevel, got %q", lines)
	}
	for _, read := range []string{"port", "theme", "dbPath", "_comment"} {
		if strings.Contains(lines[0], read) {
			t.Fatalf("line %q names %s, which a program reads", lines[0], read)
		}
	}
	if strings.Contains(buf.String(), "secret-1747") || strings.Contains(buf.String(), "SECRET1747") {
		t.Fatalf("the log carries a value: %q", buf.String())
	}
}
