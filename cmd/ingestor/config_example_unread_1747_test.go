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
	"github.com/meshcore-analyzer/configkey/configkeytest"
)

// #1747: config.example.json holds no key that nothing reads.

// Loading the example names no key: every key in it is read.
func TestIngestorLoadOfTheExampleNamesNoKey1747(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, exampleConfig1747(t), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadConfig(path); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(buf.String(), "do nothing") {
		t.Fatalf("loading the example names keys that do nothing: %q", buf.String())
	}
}

// Below the top level, every key of a section only the ingestor reads has a
// struct field with that exact tag.
func TestExampleIngestorSectionsHoldOnlyFieldsTheIngestorDecodes1747(t *testing.T) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(exampleConfig1747(t), &top); err != nil {
		t.Fatal(err)
	}
	server := map[string]bool{}
	for _, k := range configkey.ServerKeys() {
		server[k] = true
	}
	ct := reflect.TypeOf(Config{})
	var untagged []string
	for i := 0; i < ct.NumField(); i++ {
		f := ct.Field(i)
		k := strings.Split(f.Tag.Get("json"), ",")[0]
		raw, ok := top[k]
		if !ok || server[k] || k == "" || k == "-" {
			continue
		}
		untagged = append(untagged, configkeytest.UntaggedPaths(raw, f.Type, k, nil)...)
	}
	sort.Strings(untagged)
	if len(untagged) > 0 {
		t.Fatalf("config.example.json has keys the ingestor has no field for: %q", untagged)
	}
}
