package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGrowthEventConfig(t *testing.T) {
	const invalid = "PRIVATE_LOG_CANARY"
	cfg, logged := loadConfigLogged(t, `{"port":5555,"growth":{"events":[
 {"date":"2026-11-08","label":"  DR  ","url":"https://www.dr.dk/article"},
 {"date":"2025-02-29","label":"PRIVATE_LOG_CANARY"},
 {"date":"2026-07-12","label":"<b>News</b>"},
 {"date":"2026-11-08","label":"A"},
 {"date":"2026-11-08","label":27},
 {"date":"2026-11-08","label":"A","url":"javascript:alert(1)"},
 {"date":"2026-11-08","label":"B","url":"https:////relative"},
 {"date":"2026-11-08","label":"C","url":"https://user:PRIVATE_LOG_CANARY@example.org"}
 ]}}`)
	if cfg.Port != 5555 || len(cfg.Growth.Events) != 3 {
		t.Fatalf("config lost valid fields: port=%d, events=%v", cfg.Port, cfg.Growth.Events)
	}
	got := cfg.Growth.Events
	if got[0].Label != "<b>News</b>" || got[1].Label != "DR" || got[1].URL != "https://www.dr.dk/article" || got[2].Label != "A" {
		t.Fatalf("unexpected order or data %+v", got)
	}
	if !strings.Contains(logged, "WARN") || strings.Contains(logged, invalid) {
		t.Fatal("expected value-free validation warning")
	}
}

func TestGrowthEventsLimitsAndClient(t *testing.T) {
	const sample = `{"date":"2024-02-29","label":"OK"}`
	cases := []struct {
		name, raw string
		count     int
	}{
		{"omitted", `{}`, 0}, {"empty", `{"growth":{"events":[]}}`, 0},
		{"bad-list", `{"growth":{"events":"bad"}}`, 0},
		{"limits", `{"growth":{"events":[` + strings.Repeat(sample+",", 129) + sample + `]}}`, 128},
		{"label length", fmt.Sprintf(`{"growth":{"events":[{"date":"2026-01-01","label":%q},{"date":"2026-01-01","label":%q}]}}`, strings.Repeat("ø", 40), strings.Repeat("ø", 41)), 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, _ := loadConfigLogged(t, tc.raw)
			srv, router := setupTestServer(t)
			srv.cfg.Growth = cfg.Growth
			w := httptest.NewRecorder()
			router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
			var response struct {
				Growth *struct {
					Events []struct{ Date, Label, URL string }
				}
			}
			if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil || w.Code != 200 {
				t.Fatalf("invalid client response: %v, %d", err, w.Code)
			}
			if tc.count == 0 {
				if response.Growth != nil {
					t.Fatal("empty list should omit growth")
				}
				return
			}
			if response.Growth == nil || len(response.Growth.Events) != tc.count || response.Growth.Events[0].Date != cfg.Growth.Events[0].Date {
				t.Fatalf("client did not receive %d milestones", tc.count)
			}
		})
	}
}

func TestGrowthEventConfigHTTPSPorts(t *testing.T) {
	tests := []struct {
		authority string
		valid     bool
	}{
		{"news.example", true},
		{"news.example:443", true},
		{"[2001:db8::1]", true},
		{"[2001:db8::1]:8443", true},
		{"news.example:65535", true},
		{"news.example:65536", false},
		{"[2001:db8::1]:999999999999999999999", false},
		{"news.example:invalid", false},
	}
	for _, tc := range tests {
		t.Run(tc.authority, func(t *testing.T) {
			article := "https://" + tc.authority + "/article"
			cfg, logged := loadConfigLogged(t, fmt.Sprintf(`{"growth":{"events":[{"date":"2026-07-27","label":"News","url":%q}]}}`, article))
			const warning = "WARN: invalid growth.events[0] skipped"
			if tc.valid {
				if len(cfg.Growth.Events) != 1 || cfg.Growth.Events[0].URL != article || strings.Contains(logged, warning) {
					t.Fatalf("valid article rejected or changed: %+v", cfg.Growth.Events)
				}
			} else if len(cfg.Growth.Events) != 0 || !strings.Contains(logged, warning) {
				t.Fatalf("invalid article should be skipped with a warning: %+v", cfg.Growth.Events)
			}
		})
	}
}

// Invisible characters make a label that looks empty or reads backwards (#1417).
func TestGrowthEventRejectsInvisibleLabels(t *testing.T) {
	for name, label := range map[string]string{
		"zero-width space":    "\u200b",
		"rtl override":        "abc\u202edef",
		"zero-width joiner":   "a\u200db",
		"line separator":      "a\u2028b",
		"paragraph separator": "a\u2029b",
		"newline":             "a\nb",
		"tab":                 "a\tb",
		"nul":                 "a\x00b",
		"delete":              "a\x7fb",
		"c1 control":          "a\u0085b",
	} {
		t.Run(name, func(t *testing.T) {
			e := GrowthEvent{Date: "2026-11-08", Label: label}
			if e.valid() {
				t.Fatalf("label %q accepted", label)
			}
		})
	}
	for _, label := range []string{"Åbenrå øl ÆØÅ", "Storm 🌪", "a-b_c ·"} {
		e := GrowthEvent{Date: "2026-11-08", Label: label}
		if !e.valid() {
			t.Fatalf("label %q rejected", label)
		}
	}
}

// A growth section that is not an object is reported, not ignored (#1417).
func TestGrowthSectionWrongShapeWarns(t *testing.T) {
	for _, raw := range []string{`{"growth":[]}`, `{"growth":"x"}`, `{"growth":5}`} {
		if _, logged := loadConfigLogged(t, raw); !strings.Contains(logged, "growth must be an object") {
			t.Errorf("%s: no warning in %q", raw, logged)
		}
	}
	for _, raw := range []string{`{}`, `{"growth":null}`, `{"growth" : null }`, `{"growth":{}}`, `{"growth":{"events":[]}}`} {
		if _, logged := loadConfigLogged(t, raw); strings.Contains(logged, "growth must be") {
			t.Errorf("%s: unexpected warning in %q", raw, logged)
		}
	}
}

// A skipped entry names an invisible character as a possible cause, so an
// operator can find a soft hyphen copied from a headline; the label itself
// stays out of the log (#1417).
func TestGrowthEventInvisibleLabelWarning(t *testing.T) {
	_, logged := loadConfigLogged(t, `{"growth":{"events":[{"date":"2026-11-08","label":"Qzx\u00adqzx"}]}}`)
	if !strings.Contains(logged, "growth.events[0] skipped") || !strings.Contains(logged, "invisible character") {
		t.Fatalf("no invisible-character hint in %q", logged)
	}
	if strings.Contains(logged, "Qzx") {
		t.Fatalf("label printed in %q", logged)
	}
}
