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
