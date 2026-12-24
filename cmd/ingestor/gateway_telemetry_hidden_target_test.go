package main

import (
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/gateway"
)

// A repeater the site hides (the node and observer blacklists, a hidden
// name, also an observer's name or the name it had before) gets no
// telemetry, as it gets no command: its opt-in is refused as one for a
// node that is not a repeater, and one opted in before it was hidden is
// not asked while it is hidden. Nothing is noted on its row, which keeps
// its readings, and it is asked again once shown.
func TestTelemetryAHiddenRepeaterIsNotAsked(t *testing.T) {
	r := newTelRig(t)
	r.exec(`UPDATE nodes SET name = 'secret rep' WHERE public_key = ?`, r.repHex)
	r.exec(`INSERT INTO observers (id, name) VALUES (?, 'lookout')`, strings.ToUpper(r.repHex))
	for name, vis := range map[string]ownertrend.Visibility{
		"a blacklisted node":     ownertrend.NewVisibility([]string{r.repHex}, nil, nil),
		"a blacklisted observer": ownertrend.NewVisibility(nil, []string{r.repHex}, nil),
		"a hidden name":          ownertrend.NewVisibility(nil, nil, []string{"secret"}),
		"a hidden observer name": ownertrend.NewVisibility(nil, nil, []string{"lookout"}),
	} {
		r.runner.hidden = vis.Hidden
		if res := r.optIn(true, gwObserver); res.Status != gateway.StatusRefused || res.Reason != reasonNotRepeater {
			t.Errorf("%s: %+v, want refused %s", name, res, reasonNotRepeater)
		}
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`); n != 0 {
		t.Fatalf("%d rows after refused opt-ins", n)
	}

	// Opted in while shown: asked.
	r.runner.hidden = nil
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK {
		t.Fatalf("shown: %+v", res)
	}
	r.tick(0)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("%d published while shown, want 1", len(r.pub.calls()))
	}
	lastTry, _, _, _, _ := r.node()

	// Hidden since: not asked, nothing noted.
	r.runner.hidden = ownertrend.NewVisibility(nil, nil, []string{"secret"}).Hidden
	r.tick(2 * time.Hour)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("%d published, want 1: asked while hidden", len(r.pub.calls()))
	}
	nowTry, _, _, _, lastErr := r.node()
	if lastTry == nil || nowTry == nil || *nowTry != *lastTry || lastErr != nil {
		t.Fatalf("row changed while hidden: try %v -> %v, error %v", lastTry, nowTry, lastErr)
	}

	// Shown again: asked again.
	r.runner.hidden = nil
	r.tick(time.Minute)
	if len(r.pub.calls()) != 2 {
		t.Fatalf("%d published, want 2: not asked once shown", len(r.pub.calls()))
	}
}

// The rule reads the name a node had before, while it has none now, as
// the identity rule does everywhere else.
func TestTelemetryAHiddenRepeaterByItsInactiveName(t *testing.T) {
	r := newTelRig(t)
	r.exec(`UPDATE nodes SET name = '' WHERE public_key = ?`, r.repHex)
	r.exec(`INSERT INTO inactive_nodes (public_key, name, role) VALUES (?, 'secret rep', 'repeater')`, r.repHex)
	r.runner.hidden = ownertrend.NewVisibility(nil, nil, []string{"secret"}).Hidden
	if res := r.optIn(true, gwObserver); res.Status != gateway.StatusRefused || res.Reason != reasonNotRepeater {
		t.Fatalf("hidden by its inactive name: %+v, want refused %s", res, reasonNotRepeater)
	}
	r.exec(`UPDATE nodes SET name = 'plain' WHERE public_key = ?`, r.repHex)
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK {
		t.Fatalf("a current name: %+v", res)
	}
}
