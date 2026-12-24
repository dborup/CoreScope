package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
	"github.com/meshcore-analyzer/gateway/gatewaytest"
)

// eachIdentityCase runs check for each case of the identity rule's matrix
// that the server's tests share (gatewaytest.IdentityCases) on the
// repeater key: key gets the matrix's node name and the case's observer
// rows, then check runs with the case's rules on (hidden) and off (none
// hidden). The rows go after each case.
func (r *telRig) eachIdentityCase(key string, check func(c string, hidden bool)) {
	r.t.Helper()
	if !gatewaytest.SpellingsDiffer(key) {
		r.t.Fatalf("%.8s: pick a seed whose key has hex letters in both halves", key)
	}
	r.exec(`UPDATE nodes SET name = ? WHERE public_key = ?`, gatewaytest.IdentityNode, key)
	for _, c := range gatewaytest.IdentityCases {
		for _, o := range c.Observers {
			r.exec(`INSERT INTO observers (id, name) VALUES (?, ?)`, o.ID.Spell(key), o.Name)
		}
		nodes, observers := c.Blacklists(key)
		r.runner.hidden = ownertrend.NewVisibility(nodes, observers, c.HiddenNamePrefixes).Hidden
		check(c.Name, true)
		r.runner.hidden = nil
		check(c.Name, false)
		r.exec(`DELETE FROM observers WHERE lower(id) = ?`, key)
	}
}

// A repeater the site hides (the identity rule's matrix: the node and
// observer blacklists, a hidden name, also an observer's name whatever
// case its id spells the key in, or the name it had before) gets no
// telemetry, as it gets no command: its opt-in is refused as one for a
// node that is not a repeater, and one opted in before it was hidden is
// not asked while it is hidden. Nothing is noted on its row, which keeps
// its readings, and it is asked again once shown.
func TestTelemetryAHiddenRepeaterIsNotAsked(t *testing.T) {
	r := newTelRig(t)
	r.eachIdentityCase(r.repHex, func(c string, hidden bool) {
		if got, err := r.tr.targetHidden(context.Background(), r.repHex); err != nil || got != hidden {
			t.Errorf("%s: target hidden %v (%v), want %v", c, got, err, hidden)
		}
		if !hidden {
			return
		}
		if res := r.optIn(true, gwObserver); res.Status != gateway.StatusRefused || res.Reason != reasonNotRepeater {
			t.Errorf("%s: %+v, want refused %s", c, res, reasonNotRepeater)
		}
	})
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`); n != 0 {
		t.Fatalf("%d rows after refused opt-ins", n)
	}
	r.exec(`UPDATE nodes SET name = 'secret rep' WHERE public_key = ?`, r.repHex)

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

// The identity rule reads a node's observer names
// (gateway.SQLObserverNames) by one search of the index on observers' ids
// in any case, which the ingestor's own schema makes
// (dbschema.ObserverIDNocaseIndex): never a scan of observers per hop, per
// target or per repeater of the server's hops call.
func TestIdentityObserverNamesUseTheIndex(t *testing.T) {
	s := newTestStore(t)
	rows, err := s.db.Query(`EXPLAIN QUERY PLAN SELECT `+gateway.SQLObserverNames+` FROM nodes n WHERE n.public_key = ?`, "ab")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, nu int
		var detail string
		if err := rows.Scan(&id, &parent, &nu, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	p := strings.Join(plan, " | ")
	if !strings.Contains(p, "SEARCH o USING INDEX "+dbschema.ObserverIDNocaseIndex) || strings.Contains(p, "SCAN o") {
		t.Fatalf("plan: %s", p)
	}
}
