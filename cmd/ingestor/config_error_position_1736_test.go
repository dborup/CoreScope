package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// #1736 (upgrade rehearsal from v0.2.13): the ingestor stops on a config it
// cannot decode, and its reason named no place at all for a syntax error
// ("invalid character '}' looking for beginning of object key string"). It
// now names the line and the column, as the server does.
func TestLoadConfigErrorNamesLineAndColumn1736(t *testing.T) {
	for _, tc := range []struct {
		name, body, want string
	}{
		{"trailing comma", "{\n  \"dbPath\": \"x.db\",\n  \"apiKey\": \"k\",\n}\n", "line 4, column 1: invalid character '}'"},
		{"wrong type in a nested block", "{\n  \"retention\": {\n    \"packetDays\": \"30\"\n  }\n}\n", "line 3, column 22: json: cannot unmarshal string"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(p, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			_, err := LoadConfig(p)
			if err == nil {
				t.Fatal("want an error")
			}
			if !strings.Contains(err.Error(), "parsing config "+p+": "+tc.want) {
				t.Errorf("error lacks %q:\n%s", tc.want, err)
			}
		})
	}
}
