package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// #1736 (upgrade rehearsal from v0.2.13): v0.2.14 stops the server on a
// config.json it cannot decode (#1527), where v0.2.13 ran on the defaults.
// The reason must let the operator find the spot in a config.json of about
// 1,000 lines without reading code, so it names the line and the column; the
// byte offset stays for anyone who already greps for it. Never a value.
func TestConfigStopNamesLineAndColumn1736(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		want       []string
	}{
		{"trailing comma", "{\n  \"apiKey\": \"secret-api-key-1736\",\n  \"port\": 3000,\n}\n",
			[]string{"invalid JSON at line 4, column 1 (byte offset 54)"}},
		{"wrong type in a nested block", "{\n  \"apiKey\": \"secret-api-key-1736\",\n  \"retention\": {\n    \"packetDays\": \"30\"\n  }\n}\n",
			[]string{"wrong JSON type for field retention.packetDays at line 4, column 22 (byte offset"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			writeConfigFile(t, dir, "config.json", tc.body)
			cfg, err := LoadConfig(dir)
			if err == nil || cfg != nil {
				t.Fatalf("want a stop, got cfg=%v err=%v", cfg, err)
			}
			for _, w := range tc.want {
				if !strings.Contains(err.Error(), w) {
					t.Errorf("error lacks %q:\n%s", w, err)
				}
			}
			if strings.Contains(err.Error(), "secret-api-key-1736") {
				t.Errorf("a config value reached the error: %s", err)
			}
		})
	}
}

// An error from decoding one member alone (applyCanonicalKeys) has an offset
// into that member, not into the file: it keeps the byte offset and names no
// line, rather than a wrong one.
func TestDescribeConfigDecodeErrorWithoutFile1736(t *testing.T) {
	var v struct{ A int }
	err := json.Unmarshal([]byte("{\n  \"a\": 1,\n}"), &v)
	if got := describeConfigDecodeError(err, nil); got != "invalid JSON at byte offset 13" {
		t.Errorf("got %q", got)
	}
	var n struct {
		Port int `json:"port"`
	}
	err = json.Unmarshal([]byte(`{"port":"x"}`), &n)
	if got := describeConfigDecodeError(err, nil); got != "wrong JSON type for field port at byte offset 11" {
		t.Errorf("got %q", got)
	}
}
