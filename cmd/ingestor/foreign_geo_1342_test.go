package main

import (
	"bytes"
	"context"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/geofilter"
)

func TestLoadConfigForeignGeoSections1342(t *testing.T) {
	t.Setenv("DB_PATH", "")
	t.Setenv("MQTT_BROKER", "")
	const common = `"dbPath":"synthetic.db","mqttSources":[{"name":"fixture","broker":"tcp://localhost:1883","topics":["meshcore/#"]}]`
	const area = `"areas":{"home":{"latMin":50,"latMax":60,"lonMin":9,"lonMax":12}}`
	const dagiOff = `"dagi":{"enabled":false}`
	const home = `"homeArea":"home"`
	for _, tc := range []struct {
		name, sections, bad             string
		wantDagiOff, wantArea, wantHome bool
	}{
		{"dagi string switch", `"dagi":{"enabled":"false"},` + area + `,` + home, "dagi", false, true, true},
		{"dagi numeric switch", `"dagi":{"enabled":1},` + area + `,` + home, "dagi", false, true, true},
		{"dagi scalar", `"dagi":true,` + area + `,` + home, "dagi", false, true, true},
		{"dagi nested object", `"dagi":{"enabled":{}},` + area + `,` + home, "dagi", false, true, true},
		{"areas array", `"areas":[],` + dagiOff + `,` + home, "areas", true, false, true},
		{"homeArea number", `"homeArea":5,` + dagiOff + `,` + area, "homeArea", true, true, false},
		{"area buffer string", `"areas":{"home":{"polygon":[[50,9],[57,9],[57,12],[50,12]],"bufferKm":"5"}},` + dagiOff + `,` + home, "areas", true, false, true},
		{"area partly invalid", `"areas":{"home":{"latMin":50},"other":{"polygon":[[50,"bad"]]}},` + dagiOff + `,` + home, "areas", true, false, true},
		{"area scalar entry", `"areas":{"home":1},` + dagiOff + `,` + home, "areas", true, false, true},
		{"homeArea object", `"homeArea":{},` + dagiOff + `,` + area, "homeArea", true, true, false},
		{"valid", dagiOff + `,` + area + `,` + home, "", true, true, true},
		{"all absent", `"logLevel":"info"`, "", false, false, false},
		{"null sections", `"dagi":null,"areas":null,"homeArea":null`, "", false, false, false},
		{"null gate follows current canonical behavior", `"dagi":{"enabled":null}`, "", true, false, false},
		{"wrong-case malformed nested gate ignored", `"dagi":{"enabled":false,"Enabled":"bad"},` + area + `,` + home, "", true, true, true},
		{"wrong-case malformed section ignored", `"Dagi":true,"dagi":{"enabled":false},` + area + `,` + home, "", true, true, true},
		{"wrong-case area and home names", `"Areas":{"home":{"latMin":50}},"HomeArea":"home",` + dagiOff, "", true, true, true},
		{"valid duplicate areas merge", `"areas":{"home":{"latMin":50}},"Areas":{"other":{"latMin":40}},` + home + `,` + dagiOff, "", true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(path, []byte(`{`+common+`,`+tc.sections+`}`), 0600); err != nil {
				t.Fatal(err)
			}
			var logs bytes.Buffer
			previous := log.Writer()
			log.SetOutput(&logs)
			cfg, err := LoadConfig(path)
			log.SetOutput(previous)
			if err != nil {
				t.Fatalf("optional geography blocked LoadConfig: %v", err)
			}
			if cfg.DBPath != "synthetic.db" || len(cfg.MQTTSources) != 1 || cfg.MQTTSources[0].Name != "fixture" || cfg.MQTTSources[0].Broker != "tcp://localhost:1883" || len(cfg.MQTTSources[0].Topics) != 1 || cfg.MQTTSources[0].Topics[0] != "meshcore/#" {
				t.Fatalf("unrelated ingest configuration lost: %v %v", cfg.DBPath, cfg.MQTTSources)
			}
			dagiOff := cfg.Dagi != nil && cfg.Dagi.Enabled != nil && !*cfg.Dagi.Enabled
			_, hasArea := cfg.Areas["home"]
			if dagiOff != tc.wantDagiOff || hasArea != tc.wantArea || (cfg.HomeArea == "home") != tc.wantHome {
				t.Fatalf("geography fallback mismatch: dagi=%+v areas=%+v homeArea=%q", cfg.Dagi, cfg.Areas, cfg.HomeArea)
			}
			switch tc.bad {
			case "dagi":
				if cfg.Dagi != nil {
					t.Error("malformed dagi must be wholly absent")
				}
			case "areas":
				if cfg.Areas != nil {
					t.Error("malformed areas must be wholly absent")
				}
			case "homeArea":
				if cfg.HomeArea != "" {
					t.Error("malformed homeArea must be absent")
				}
			}
			if tc.bad != "" && !strings.Contains(logs.String(), "[config] "+tc.bad+" is ignored") {
				t.Errorf("missing warning naming invalid section: %s", logs.String())
			}
			if tc.name == "valid duplicate areas merge" && len(cfg.Areas) != 2 {
				t.Errorf("valid duplicate object decoding changed: %+v", cfg.Areas)
			}
		})
	}
	for _, body := range []string{`{"dagi":`, `{"dbPath":5,"dagi":true}`, `{"mqttSources":{},"areas":[]}`} {
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadConfig(path); err == nil {
			t.Errorf("malformed config or existing ingest field accepted: %s", body)
		}
	}
}

func TestDailyForeignGeoHomeAreaBuffer1342(t *testing.T) {
	f := newNDFixture(t)
	pk := ndKey64("dc")
	// Byrum on Læsø is domestic by DAGI but lies just north of this
	// synthetic home polygon. Its 20 km buffer would incorrectly admit it.
	const lat, lon = 57.254, 11.002
	f.node("nodes", pk, "Læsø", "repeater", [2]float64{lat, lon}, "2026-01-01T00:00:00Z", false)
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(`{"dagi":{"enabled":false},"areas":{"home":{"polygon":[[56.9,10.5],[57.2,10.5],[57.2,11.3],[56.9,11.3]],"bufferKm":20}},"homeArea":"home"}`), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	area := cfg.Areas["home"]
	if area.BufferKm != 20 || geofilter.PointInPolygon(lat, lon, area.Polygon) || !geofilter.PassesFilter(lat, lon, &area) {
		t.Fatal("fixture must lie outside the polygon but inside its configured buffer")
	}
	dir, err := f.s.loadNetworkDirectory(context.Background(), newNetworkDailyConfig(cfg))
	if err != nil {
		t.Fatal(err)
	}
	n := dir.nodes[pk]
	if n == nil || !n.foreignGeo || n.foreign {
		t.Fatalf("home area buffer must be ignored and legacy Growth split unchanged: %+v", n)
	}
	if cfg.Areas["home"].BufferKm != 20 {
		t.Fatal("classification mutated the configured area")
	}
	var flag int
	if err := f.s.db.QueryRow("SELECT foreign_advert FROM nodes WHERE public_key=?", pk).Scan(&flag); err != nil || flag != 0 {
		t.Fatalf("ingest flag changed %d %v", flag, err)
	}
}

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
