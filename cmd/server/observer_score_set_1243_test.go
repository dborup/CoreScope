package main

import (
	"encoding/json"
	"testing"
)

// #1243 N1: /api/config/client always sends observerScore (the defaults
// when config.json has no usable section), so observerScoreSet tells the
// customizer whether the operator set it. True for a usable section, also
// an empty or partial one; false when the section is absent or unusable
// (the whole section falls back to the defaults).
func TestObserverScoreSet1243(t *testing.T) {
	cases := []struct {
		cfgJSON string
		want    bool
	}{
		{`{}`, false},
		{`{"observerScore":{"weights":{"reporting":50,"position":10,"packets":20,"clock":20,"neighbors":10}}}`, false}, // adds up to 110
		{`{"observerScore":{"offlineCap":"ten"}}`, false},
		{`{"observerScore":[]}`, false},
		{`{"observerScore":{}}`, true},
		{`{"observerScore":{"offlineCap":10}}`, true},
		{`{"observerScore":{"weights":{"reporting":40,"position":10,"packets":20,"clock":20,"neighbors":10},"packetGapMinutes":90}}`, true},
	}
	for _, tc := range cases {
		cfg, _ := loadConfigLogged(t, tc.cfgJSON)
		if got := cfg.observerScoreSet(); got != tc.want {
			t.Errorf("%s: observerScoreSet() = %v, want %v", tc.cfgJSON, got, tc.want)
		}
		body, _ := clientConfigFor(t, tc.cfgJSON)
		var resp struct {
			ObserverScoreSet *bool               `json:"observerScoreSet"`
			ObserverScore    ObserverScoreConfig `json:"observerScore"`
		}
		if err := json.Unmarshal([]byte(body), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.ObserverScoreSet == nil {
			t.Fatalf("%s: /api/config/client has no observerScoreSet: %s", tc.cfgJSON, body)
		}
		if *resp.ObserverScoreSet != tc.want {
			t.Errorf("%s: /api/config/client observerScoreSet = %v, want %v", tc.cfgJSON, *resp.ObserverScoreSet, tc.want)
		}
		if !tc.want && resp.ObserverScore != observerScoreDefaults() {
			t.Errorf("%s: not set, but observerScore is %+v, not the defaults", tc.cfgJSON, resp.ObserverScore)
		}
	}
	if (&Config{}).observerScoreSet() || (*Config)(nil).observerScoreSet() {
		t.Fatal("a Config with no section read says observerScoreSet")
	}
}
