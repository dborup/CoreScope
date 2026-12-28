package main

import (
	"os"
	"path/filepath"
	"testing"
)

// #1765: repeaterRequestStats.nameMinSharePercent is a server setting.
// The ingestor decodes the same file and must start with any value of it,
// a usable one or not, and with config.example.json.
func TestLoadConfigNameMinSharePercent1765(t *testing.T) {
	dir := t.TempDir()
	for _, v := range []string{"0", "50", "100", "-1", "101", "33.5", `"half"`, "null"} {
		path := filepath.Join(dir, "config.json")
		body := `{"dbPath":"x.db","repeaterRequestStats":{"enabled":true,"windowDays":7,"nameMinSharePercent":` + v + `}}`
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(path)
		if err != nil || cfg.DBPath != "x.db" {
			t.Fatalf("%s: %v %+v", v, err, cfg)
		}
	}
	if _, err := LoadConfig(filepath.Join("..", "..", "config.example.json")); err != nil {
		t.Fatalf("config.example.json: %v", err)
	}
}
