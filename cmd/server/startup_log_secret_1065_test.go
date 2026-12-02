package main

import (
	"bytes"
	"database/sql"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dbschema"
	_ "modernc.org/sqlite"
)

// Issue #1065, last nits of the #1084 review: the startup lines that echo
// an operator URL or path (knownChannelsUrl, db=, historyPath=) go through
// the secret-redacting logger, so a server secret pasted there never
// reaches the log. Dummy keys only.

func TestStartupLogSecretHelper1065(t *testing.T) {
	if os.Getenv("CORESCOPE_STARTUP_LOG_HELPER") != "1" {
		t.Skip("subprocess helper")
	}
	os.Args = []string{"corescope-server",
		"-config-dir", os.Getenv("CORESCOPE_STARTUP_LOG_CONFIG"),
		"-db", os.Getenv("CORESCOPE_STARTUP_LOG_DB"),
		"-public", "../../public", "-port", "0"}
	main()
}

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *syncBuf) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func TestStartupLogNeverSpellsAServerSecret1065(t *testing.T) {
	dir := t.TempDir()
	fixture, err := os.ReadFile("../../test-fixtures/e2e-fixture.db")
	if err != nil {
		t.Skipf("no fixture db: %v", err)
	}
	db := filepath.Join(dir, "pasted-"+dhmTestAPIKey+".db")
	if err := os.WriteFile(db, fixture, 0600); err != nil {
		t.Fatal(err)
	}
	// The ingestor migrates the schema in production; the server waits for it.
	rw, err := sql.Open("sqlite", db)
	if err != nil {
		t.Fatal(err)
	}
	if err := dbschema.Apply(rw, nil); err != nil {
		t.Fatalf("migrate fixture: %v", err)
	}
	rw.Close()
	writeConfigFile(t, dir, "config.json", `{"map": {`+srvKey+`, "dhm": {"enabled": true, "token": "`+dhmTestToken+`"}},
		"knownChannelsUrl": "http://127.0.0.1:1/channels.json?apikey=`+dhmTestAPIKey+`&t=`+dhmTestToken+`"}`)
	cmd := exec.Command(os.Args[0], "-test.run=^TestStartupLogSecretHelper1065$", "-test.count=1")
	cmd.Env = append(os.Environ(), "CORESCOPE_STARTUP_LOG_HELPER=1", "CORESCOPE_STARTUP_LOG_CONFIG="+dir,
		"CORESCOPE_STARTUP_LOG_DB="+db, "ENABLE_PPROF=false")
	out := &syncBuf{}
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	// The ping-scores line is the last startup line that echoes a path.
	deadline := time.Now().Add(40 * time.Second)
	for !strings.Contains(out.String(), "[ping-scores-history] worker enabled") {
		if time.Now().After(deadline) {
			t.Fatalf("server did not reach the end of startup:\n%s", out.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
	logged := out.String()
	assertNoSecretIn(t, logged, "", dhmTestAPIKey, dhmTestToken)
	for _, want := range []string{"[known-channels] background fetch enabled", "[config] port="} {
		if !strings.Contains(logged, want) {
			t.Errorf("startup line %q is gone:\n%s", want, logged)
		}
	}
}

// A line that echoes no secret is logged as it was.
func TestStartupLogKeepsAnInnocentURL1065(t *testing.T) {
	cfg := &Config{}
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	cfg.logf("[known-channels] background fetch enabled (url=%s)", "https://example.org/channels.json")
	if !strings.Contains(buf.String(), "url=https://example.org/channels.json") {
		t.Fatalf("an innocent URL was changed: %s", buf.String())
	}
}
