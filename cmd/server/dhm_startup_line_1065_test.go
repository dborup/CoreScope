package main

import (
	"fmt"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1065: with map.dhm enabled but no map.datafordeler.apiKey the one startup
// line must name every feature that is off, the orthophoto included.
func TestDHMStartupLine1065_NamesEveryFeatureOff(t *testing.T) {
	var lines []string
	o := dhmProxyOptions{}
	o.client.Logf = func(f string, a ...interface{}) { lines = append(lines, fmt.Sprintf(f, a...)) }
	if p := newDHMProxy(DHMConfig{Enabled: true, Token: "t"}, o); p != nil {
		t.Fatal("proxy must be nil without the key")
	}
	if len(lines) != 1 {
		t.Fatalf("want exactly one startup line, got %d: %v", len(lines), lines)
	}
	for _, f := range dhm.KeyFeatures {
		if !strings.Contains(lines[0], f) {
			t.Errorf("startup line does not name %q: %s", f, lines[0])
		}
	}
	if !strings.Contains(lines[0], "orthophoto") {
		t.Errorf("startup line must name the orthophoto: %s", lines[0])
	}
}
