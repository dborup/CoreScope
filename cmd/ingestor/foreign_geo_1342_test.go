package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestDailyForeignGeo1342(t *testing.T) {
	f := newNDFixture(t)
	pk := ndKey64("dc")
	f.node("nodes", pk, "Malmö", "repeater", [2]float64{55.605, 13.0038}, "2026-01-01T00:00:00Z", false)
	for _, tc := range []struct {
		name, cfg string
		want      bool
	}{
		{"dagi", `{"areas":{"home":{"polygon":[[50,10],[60,10],[60,16],[50,16]]}},"homeArea":"home"}`, true},
		{"home", `{"dagi":{"enabled":false},"areas":{"home":{"polygon":[[50,9],[57,9],[57,12],[50,12]]}},"homeArea":"home","geo_filter":{"latMin":50,"latMax":60,"lonMin":9,"lonMax":16}}`, true},
		{"box", `{"dagi":{"enabled":false},"homeArea":"unknown","geo_filter":{"latMin":50,"latMax":60,"lonMin":9,"lonMax":12}}`, true},
		{"homeInside", `{"dagi":{"enabled":false},"areas":{"home":{"polygon":[[50,10],[60,10],[60,16],[50,16]]}},"homeArea":"home","geo_filter":{"latMin":50,"latMax":60,"lonMin":9,"lonMax":12}}`, false},
		{"flag", `{"dagi":{"enabled":false}}`, false},
		{"null", `{"dagi":{"enabled":null}}`, false},
		{"variant", `{"dagi":{"Enabled":false}}`, true},
		{"section", `{"Dagi":{"enabled":false}}`, true},
		{"duplicate", `{"dagi":{"enabled":false,"Enabled":true}}`, false},
	} {
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(tc.cfg), 0600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(path)
		if err != nil {
			t.Fatal(err)
		}
		dir, err := f.s.loadNetworkDirectory(context.Background(), newNetworkDailyConfig(cfg))
		if err != nil {
			t.Fatal(err)
		}
		// The existing daily split continues to use the embedded DAGI
		// data. A change to this input must not switch Growth in M1.
		if n := dir.nodes[pk]; n == nil || !n.foreign {
			t.Errorf("%s changed the existing Growth split for Malmö: %+v", tc.name, n)
		}
		if n := dir.nodes[pk]; n == nil || n.foreignGeo != tc.want {
			t.Errorf("%s got %+v want foreign=%v", tc.name, n, tc.want)
		}
	}
	var flag int
	if err := f.s.db.QueryRow("SELECT foreign_advert FROM nodes WHERE public_key=?", pk).Scan(&flag); err != nil || flag != 0 {
		t.Fatalf("ingest flag changed %d %v", flag, err)
	}
}
