package main

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/hardware"
)

const checkWorkflowRel = "../../../../.github/workflows/hardware-catalogue-check.yml"

// The weekly flasher check (owner decision 5, 2026-11-29): scheduled once a
// week and by hand, guarded so the schedule runs in dborup/CoreScope, the
// repository the owner asked for it in (review PR#1047 F2), read-only, cheap (no browser, no npm, one fetch), and it
// runs this generator's -check against the official flasher list.
func TestWorkflow1017_WeeklyFlasherCheck(t *testing.T) {
	raw, err := os.ReadFile(checkWorkflowRel)
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	cron := regexp.MustCompile(`(?m)^\s*- cron:\s*'([^']+)'`).FindAllStringSubmatch(src, -1)
	if len(cron) != 1 {
		t.Fatalf("want exactly one cron entry, got %v", cron)
	}
	f := strings.Fields(cron[0][1])
	if len(f) != 5 || f[2] != "*" || f[3] != "*" || strings.ContainsAny(f[4], "*,-/") {
		t.Fatalf("cron %q is not weekly (one fixed weekday)", cron[0][1])
	}
	for _, want := range []string{
		"workflow_dispatch:",
		"contents: read",
		"github.repository == 'dborup/CoreScope'",
		"go run ./hardware/gen -check -flasher " + hardware.FlasherURL,
		"working-directory: internal/channelregistry",
		"timeout-minutes:",
	} {
		if !strings.Contains(src, want) {
			t.Errorf("workflow lacks %q", want)
		}
	}
	// The guard: the scheduled run only in dborup/CoreScope; a manual run
	// anywhere. An upstream guard would never run here (review PR#1047 F2).
	if strings.Contains(src, "Kpa-clawbot") {
		t.Error("the schedule must run in dborup/CoreScope, not only upstream")
	}
	if !regexp.MustCompile(`(?m)^    if: github\.event_name == 'workflow_dispatch' \|\| github\.repository == 'dborup/CoreScope'$`).MatchString(src) {
		t.Error("the job must be guarded: if: github.event_name == 'workflow_dispatch' || github.repository == 'dborup/CoreScope'")
	}
	for _, banned := range []string{"playwright", "npm ", "npx ", "chromium", "contents: write", "pull-requests: write", "secrets."} {
		if strings.Contains(strings.ToLower(src), banned) {
			t.Errorf("workflow must stay cheap and read-only; found %q", banned)
		}
	}
	if n := strings.Count(src, "https://"); n != 1 {
		t.Errorf("workflow names %d URLs, want the one flasher fetch", n)
	}
}
