package main

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// Telemetry through another owner's Scout: the request an owner's pick
// makes, the Scout owners' decisions, the limits of asking, and the one
// cleanup. gwObserver is the Scout; gwScoutOwner owns its node, the
// repeater's owner gwAccount does not.

const (
	gwScoutOwner = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"
	gwStranger   = "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"
)

// gwScout2 is a second Scout, with downlink on once scoutOn is called.
var gwScout2 = strings.Repeat("C0", 32)

// newShareRig is a telemetry rig whose gwObserver is gwScoutOwner's
// Scout: the repeater's owner has no link to it.
func newShareRig(t *testing.T) *telRig {
	t.Helper()
	r := newTelRig(t)
	r.exec(`DELETE FROM account_node_links WHERE link_id = 'link-obs'`)
	r.addAccount(gwScoutOwner)
	r.addAccount(gwStranger)
	r.linkNode(gwScoutOwner, strings.ToLower(gwObserver))
	return r
}

func (r *gwRig) addAccount(aid string) {
	r.t.Helper()
	r.exec(`INSERT OR IGNORE INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, aid)
}

// linkNode links account aid to node pk, active and verified.
func (r *gwRig) linkNode(aid, pk string) {
	r.t.Helper()
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES (?, ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, "link-"+aid[:6]+"-"+pk[:8], aid, pk)
}

// unlinkNode ends aid's link to node pk as its owner leaving does.
func (r *gwRig) unlinkNode(aid, pk string) {
	r.t.Helper()
	r.exec(`UPDATE account_node_links SET status = 'left', ended_at = 2, ended_by = 'owner' WHERE account_id = ? AND pubkey = ? AND status = 'active'`, aid, pk)
}

// scoutOn makes observer id a Scout with downlink on now.
func (r *gwRig) scoutOn(id string) {
	r.t.Helper()
	if err := r.store.UpsertObserverAt(id, "scout", "XXX", nil, ""); err != nil {
		r.t.Fatal(err)
	}
	d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}
	if err := r.store.UpdateObserverDownlink(id, gwSource, d, r.clock); err != nil {
		r.t.Fatal(err)
	}
}

// decide queues a Scout owner's decision on the repeater through observer
// and applies it.
func (r *telRig) decide(aid, observer, action string) gateway.QueueResult {
	r.t.Helper()
	return r.optIn(false, "", func(q *gateway.TelemetryRequest) {
		q.AccountID, q.Observer, q.Grant = aid, observer, action
	})
}

type grantRow struct {
	state                              string
	requestedAt, decidedAt, approvedAt sql.NullInt64
	decidedBy                          sql.NullString
}

// grant is the pair (observer, target)'s row; ok is false when it has none.
func (r *gwRig) grant(observer, target string) (g grantRow, ok bool) {
	r.t.Helper()
	err := r.store.db.QueryRow(`SELECT state, requested_at, decided_at, approved_at, decided_by FROM gateway_scout_grants
		WHERE observer = ? AND target = ?`, observer, target).Scan(&g.state, &g.requestedAt, &g.decidedAt, &g.approvedAt, &g.decidedBy)
	if err == sql.ErrNoRows {
		return g, false
	}
	if err != nil {
		r.t.Fatal(err)
	}
	return g, true
}

// setGrant writes the pair's row as a fixture.
func (r *gwRig) setGrant(observer, target, state string, decidedAt int64, approvedAt interface{}, by interface{}) {
	r.t.Helper()
	r.exec(`INSERT INTO gateway_scout_grants (observer, target, state, requested_at, decided_at, approved_at, decided_by)
		VALUES (?, ?, ?, 1, ?, ?, ?) ON CONFLICT(observer, target) DO UPDATE SET state = excluded.state,
		decided_at = excluded.decided_at, approved_at = excluded.approved_at, decided_by = excluded.decided_by`,
		observer, target, state, decidedAt, approvedAt, by)
}

// rowObserver is the repeater's row's observer, "" with no row.
func (r *telRig) rowObserver() string {
	r.t.Helper()
	var obs string
	if err := r.store.db.QueryRow(`SELECT observer FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&obs); err != nil && err != sql.ErrNoRows {
		r.t.Fatal(err)
	}
	return obs
}

// rule is the shared rule's answer for the row of account aid through
// observer for target, with sharing on.
func rule(t *testing.T, db *sql.DB, aid, observer, target string) (bool, string) {
	t.Helper()
	a, err := gateway.ScoutRead{Grants: true, Settings: true, Sharing: true, Limits: (*gateway.Config)(nil).TelemetryLimits()}.
		Access(context.Background(), db, aid, observer, target)
	if err != nil {
		t.Fatal(err)
	}
	return a.Runs()
}

// An owner's pick of another owner's Scout is stored and waits as a
// request: the row, and the pair requested now, in the same apply.
func TestScoutGrantPickOfAnothersScoutAsks(t *testing.T) {
	r := newShareRig(t)
	res := r.optIn(true, gwObserver)
	if res.Status != telemetryStatusOK || res.Reason != gateway.ReasonAwaitingApproval {
		t.Fatalf("the pick: %+v, want applied awaiting_approval", res)
	}
	if r.rowObserver() != gwObserver {
		t.Fatalf("the row is through %q", r.rowObserver())
	}
	g, ok := r.grant(gwObserver, r.repHex)
	if !ok || g.state != gateway.GrantRequested || g.requestedAt.Int64 != r.clock.Unix() || g.decidedAt.Valid || g.approvedAt.Valid || g.decidedBy.Valid {
		t.Fatalf("the pair: %+v %v", g, ok)
	}
	if runs, reason := rule(t, r.store.db, gwAccount, gwObserver, r.repHex); runs || reason != gateway.ReasonAwaitingApproval {
		t.Fatalf("the rule: %v %q", runs, reason)
	}
	// Asked again: the same request, asked at the first time.
	r.clock = r.clock.Add(time.Hour)
	r.observerOn(r.clock)
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK || res.Reason != gateway.ReasonAwaitingApproval {
		t.Fatalf("asked again: %+v", res)
	}
	if g2, _ := r.grant(gwObserver, r.repHex); g2.requestedAt != g.requestedAt || r.count(`SELECT COUNT(*) FROM gateway_scout_grants`) != 1 {
		t.Fatalf("asked again: %+v", g2)
	}
	// One's own Scout makes no request and keeps the answer as before.
	r.linkNode(gwAccount, strings.ToLower(gwScout2))
	r.scoutOn(gwScout2)
	if res := r.optIn(true, gwScout2); res.Status != telemetryStatusOK || res.Reason != "" {
		t.Fatalf("own Scout: %+v", res)
	}
	if _, ok := r.grant(gwScout2, r.repHex); ok {
		t.Fatal("own Scout: a pair")
	}
}

// An approved pair runs: the pick is applied with no request.
func TestScoutGrantApprovedPickRuns(t *testing.T) {
	r := newShareRig(t)
	r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 5, 5, gwScoutOwner)
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK || res.Reason != "" {
		t.Fatalf("approved: %+v", res)
	}
	if g, _ := r.grant(gwObserver, r.repHex); g.state != gateway.GrantApproved || g.decidedBy.String != gwScoutOwner {
		t.Fatalf("the pair changed: %+v", g)
	}
	if runs, reason := rule(t, r.store.db, gwAccount, gwObserver, r.repHex); !runs || reason != "" {
		t.Fatalf("the rule: %v %q", runs, reason)
	}
}

// What is refused stores neither the row nor a pair.
func TestScoutGrantPickRefused(t *testing.T) {
	now := int64(1_800_000_000)
	day := int64(24 * 3600)
	cases := []struct {
		name   string
		setup  func(r *telRig)
		reason string
	}{
		{"sharing off", func(r *telRig) {
			off := false
			r.runner.cfg.Telemetry = &gateway.TelemetryConfig{SharedScouts: &off}
		}, gateway.ReasonSharingOff},
		{"a Scout with no verified owner", func(r *telRig) { r.unlinkNode(gwScoutOwner, strings.ToLower(gwObserver)) }, gateway.ReasonObserverNotOwned},
		{"a Scout with a self-reported owner only", func(r *telRig) {
			r.exec(`UPDATE account_node_links SET tier = 'self_reported', method = 'admin_login', proof_hash = NULL WHERE account_id = ?`, gwScoutOwner)
		}, gateway.ReasonObserverNotOwned},
		{"a Scout the identity rule hides", func(r *telRig) {
			r.runner.hidden = func(pk string, _ ...string) bool { return strings.EqualFold(pk, gwObserver) }
		}, gateway.ReasonObserverUnavailable},
		{"a Scout in observerBlacklist", func(r *telRig) {
			r.runner.blacklisted = func(id string) bool { return strings.EqualFold(id, gwObserver) }
		}, gateway.ReasonObserverUnavailable},
		// The same answer as with an owner: a hidden Scout never tells
		// whether an account linked it.
		{"a hidden Scout with no verified owner", func(r *telRig) {
			r.unlinkNode(gwScoutOwner, strings.ToLower(gwObserver))
			r.runner.hidden = func(pk string, _ ...string) bool { return strings.EqualFold(pk, gwObserver) }
		}, gateway.ReasonObserverUnavailable},
		{"declined a second short of 30 days", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantDeclined, now-30*day+1, nil, gwScoutOwner)
		}, gateway.ReasonNotApproved},
		{"stopped a second short of 30 days", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantStopped, now-30*day+1, now-40*day, gwScoutOwner)
		}, gateway.ReasonScoutClosed},
		{"20 open requests", func(r *telRig) { r.openRequests(gateway.MaxOpenGrantRequests) }, gateway.ReasonRequestLimit},
		{"the gateway closed to the account", func(r *telRig) {
			r.runner.cfg.AllowCompanions = []string{strings.Repeat("ee", 32)}
		}, reasonGatewayClosed},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newShareRig(t)
			if r.clock.Unix() != now {
				t.Fatalf("the rig's clock moved: %d", r.clock.Unix())
			}
			c.setup(r)
			before, hadPair := r.grant(gwObserver, r.repHex)
			res := r.optIn(true, gwObserver)
			if res.Status != gateway.StatusRefused || res.Reason != c.reason {
				t.Fatalf("%+v, want refused %s", res, c.reason)
			}
			if r.rowObserver() != "" {
				t.Fatal("a row was stored")
			}
			if after, has := r.grant(gwObserver, r.repHex); has != hadPair || after != before {
				t.Fatalf("the pair changed: %+v -> %+v", before, after)
			}
		})
	}
}

// openRequests gives the account n other repeaters waiting on requests to
// another Scout (fixtures).
func (r *telRig) openRequests(n int) {
	r.t.Helper()
	for i := 0; i < n; i++ {
		pk := fmt.Sprintf("%064x", 0xe000+i)
		r.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, pk, gwAccount, gwScout2)
		r.setGrant(gwScout2, pk, gateway.GrantRequested, 0, nil, nil)
	}
}

// The limits: 30 days after a decline or a stop the owner may ask again
// (approved_at kept); 19 open requests leave room for one more; a pair
// already requested is asked again at the limit; and only the account's
// own rows whose pair is requested count.
func TestScoutGrantLimits(t *testing.T) {
	now := int64(1_800_000_000)
	day := int64(24 * 3600)
	for _, state := range []string{gateway.GrantDeclined, gateway.GrantStopped} {
		r := newShareRig(t)
		r.setGrant(gwObserver, r.repHex, state, now-30*day, now-50*day, gwScoutOwner)
		if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK || res.Reason != gateway.ReasonAwaitingApproval {
			t.Fatalf("%s 30 days ago: %+v", state, res)
		}
		g, _ := r.grant(gwObserver, r.repHex)
		if g.state != gateway.GrantRequested || g.requestedAt.Int64 != now || g.approvedAt.Int64 != now-50*day || g.decidedAt.Int64 != now-30*day {
			t.Fatalf("%s 30 days ago: %+v", state, g)
		}
	}

	r := newShareRig(t)
	r.openRequests(gateway.MaxOpenGrantRequests - 1)
	// Other rows do not count: approved pairs, another account's requests.
	r.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, strings.Repeat("d1", 32), gwAccount, gwScout2)
	r.setGrant(gwScout2, strings.Repeat("d1", 32), gateway.GrantApproved, 1, 1, gwScoutOwner)
	r.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, strings.Repeat("d2", 32), gwStranger, gwScout2)
	r.setGrant(gwScout2, strings.Repeat("d2", 32), gateway.GrantRequested, 0, nil, nil)
	// A requested pair no row of the account points at does not count.
	r.setGrant(gwScout2, strings.Repeat("d3", 32), gateway.GrantRequested, 0, nil, nil)
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK || res.Reason != gateway.ReasonAwaitingApproval {
		t.Fatalf("the 20th request: %+v", res)
	}
	// Now 20 open, this one among them: asking again is the same request.
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK || res.Reason != gateway.ReasonAwaitingApproval {
		t.Fatalf("the same request at the limit: %+v", res)
	}
	// Another of the account's repeaters is refused.
	pk := r.addRepeaterOf(gwAccount, 0x55)
	res := r.optIn(true, gwObserver, func(q *gateway.TelemetryRequest) { q.Target = pk })
	if res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonRequestLimit {
		t.Fatalf("the 21st: %+v", res)
	}
	// Its own Scout is not limited.
	r.linkNode(gwAccount, strings.ToLower(gwScout2))
	r.scoutOn(gwScout2)
	if res := r.optIn(true, gwScout2, func(q *gateway.TelemetryRequest) { q.Target = pk }); res.Status != telemetryStatusOK {
		t.Fatalf("own Scout at the limit: %+v", res)
	}
}

// addRepeaterOf links a repeater node (seed) to aid without opting it in.
func (r *telRig) addRepeaterOf(aid string, seed byte) string {
	r.t.Helper()
	id, err := gateway.IdentityFromSeed(seedOf(seed))
	if err != nil {
		r.t.Fatal(err)
	}
	pk := fmt.Sprintf("%x", id.PubKey[:])
	r.linkNode(aid, pk)
	r.exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, 'rep', 'repeater')`, pk)
	return pk
}

// An automatic switch never asks: to another's Scout it is refused with
// the table's reason, and nothing is stored; to an approved one it gets
// past the rule to the switch's own checks.
func TestScoutGrantAutoSwitchNeverAsks(t *testing.T) {
	r := newShareRig(t)
	r.linkNode(gwAccount, strings.ToLower(gwScout2))
	r.scoutOn(gwScout2)
	if res := r.optIn(true, gwScout2, switchAutoOn(true)); res.Status != telemetryStatusOK {
		t.Fatalf("on: %+v", res)
	}
	r.pickedADayAgo()
	r.unanswered(3)
	for _, c := range []struct {
		state  string
		reason string
	}{
		{"", gateway.ReasonObserverNotOwned},
		{gateway.GrantRequested, gateway.ReasonAwaitingApproval},
		{gateway.GrantDeclined, gateway.ReasonNotApproved},
		{gateway.GrantStopped, gateway.ReasonScoutClosed},
	} {
		if c.state != "" {
			r.setGrant(gwObserver, r.repHex, c.state, 1, nil, gwScoutOwner)
		}
		before, _ := r.grant(gwObserver, r.repHex)
		res := r.optIn(true, gwObserver, switchTo("", gwScout2, ""))
		if res.Status != gateway.StatusRefused || res.Reason != c.reason {
			t.Errorf("pair %q: %+v, want refused %s", c.state, res, c.reason)
		}
		if after, _ := r.grant(gwObserver, r.repHex); after != before || r.rowObserver() != gwScout2 {
			t.Errorf("pair %q: changed to %+v through %s", c.state, after, r.rowObserver())
		}
	}
	r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
	// Hidden between the server's check and the apply: still refused.
	was := r.runner.hidden
	r.runner.hidden = func(pk string, _ ...string) bool { return strings.EqualFold(pk, gwObserver) }
	if res := r.optIn(true, gwObserver, switchTo("", gwScout2, "")); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonObserverUnavailable || r.rowObserver() != gwScout2 {
		t.Fatalf("to an approved Scout the public pages hide: %+v through %s", res, r.rowObserver())
	}
	r.runner.hidden = was
	if res := r.optIn(true, gwObserver, switchTo("", gwScout2, "")); res.Status != telemetryStatusOK || r.rowObserver() != gwObserver {
		t.Fatalf("to an approved Scout: %+v through %s", res, r.rowObserver())
	}
}

// The request goes in the same apply as the row leaves the Scout: opted
// out, switched by the owner to another Scout, or by the automatic switch.
// A decided pair stays.
func TestScoutGrantRequestGoesWithTheRow(t *testing.T) {
	t.Run("opted out", func(t *testing.T) {
		r := newShareRig(t)
		r.optIn(true, gwObserver)
		if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
			t.Fatalf("off: %+v", res)
		}
		if _, ok := r.grant(gwObserver, r.repHex); ok {
			t.Fatal("the request outlived the row")
		}
	})
	t.Run("another Scout picked", func(t *testing.T) {
		r := newShareRig(t)
		r.optIn(true, gwObserver)
		// Another owner's Scout: that one is asked instead.
		r.linkNode(gwStranger, strings.ToLower(gwScout2))
		r.scoutOn(gwScout2)
		if res := r.optIn(true, gwScout2); res.Reason != gateway.ReasonAwaitingApproval {
			t.Fatalf("to Scout 2: %+v", res)
		}
		if _, ok := r.grant(gwObserver, r.repHex); ok {
			t.Fatal("the first request stayed")
		}
		if g, ok := r.grant(gwScout2, r.repHex); !ok || g.state != gateway.GrantRequested {
			t.Fatalf("Scout 2's pair: %+v %v", g, ok)
		}
		// Back to the first, approved meanwhile by nobody: asked again; and
		// the second's request goes.
		if res := r.optIn(true, gwObserver); res.Reason != gateway.ReasonAwaitingApproval {
			t.Fatalf("back: %+v", res)
		}
		if _, ok := r.grant(gwScout2, r.repHex); ok {
			t.Fatal("Scout 2's request stayed")
		}
	})
	t.Run("a decided pair stays", func(t *testing.T) {
		r := newShareRig(t)
		for _, state := range []string{gateway.GrantApproved, gateway.GrantDeclined, gateway.GrantStopped} {
			r.setGrant(gwObserver, r.repHex, state, 1, 1, gwScoutOwner)
			r.exec(`INSERT OR REPLACE INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, r.repHex, gwAccount, gwObserver)
			if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
				t.Fatalf("%s off: %+v", state, res)
			}
			if g, ok := r.grant(gwObserver, r.repHex); !ok || g.state != state {
				t.Fatalf("%s: %+v %v", state, g, ok)
			}
		}
	})
	t.Run("the automatic switch", func(t *testing.T) {
		r := newShareRig(t)
		r.optIn(true, gwObserver, switchAutoOn(true))
		// The account comes to own the Scout too: its row runs, the old
		// request still points at it.
		r.linkNode(gwAccount, strings.ToLower(gwObserver))
		r.linkNode(gwAccount, strings.ToLower(gwScout2))
		r.scoutOn(gwScout2)
		r.pickedADayAgo()
		r.unanswered(3)
		if res := r.optIn(true, gwScout2, switchTo("", gwObserver, "")); res.Status != telemetryStatusOK || r.rowObserver() != gwScout2 {
			t.Fatalf("the switch: %+v through %s", res, r.rowObserver())
		}
		if _, ok := r.grant(gwObserver, r.repHex); ok {
			t.Fatal("the request stayed after the switch")
		}
	})
}

// Each decision by a verified owner of the Scout, and by any other account
// (the repeater's owner, a stranger, an owner whose link ended, a
// self-reported owner): refused observer_not_owned, the pair unchanged.
// A decision that no longer fits the pair is refused grant_changed.
func TestScoutGrantDecisions(t *testing.T) {
	r := newShareRig(t)
	r.optIn(true, gwObserver)
	r.linkNode(gwStranger, r.repHex) // a co-owner of the repeater, not of the Scout
	selfRep := "d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4"
	r.addAccount(selfRep)
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, created_at)
		VALUES ('link-self', ?, ?, 'self_reported', 'admin_login', 'active', 1)`, selfRep, strings.ToLower(gwObserver))
	gone := "d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5"
	r.addAccount(gone)
	r.linkNode(gone, strings.ToLower(gwObserver))
	r.unlinkNode(gone, strings.ToLower(gwObserver))
	for _, action := range []string{gateway.GrantApprove, gateway.GrantDecline, gateway.GrantStop} {
		for _, wrong := range []string{gwAccount, gwStranger, selfRep, gone, "e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6"} {
			before, _ := r.grant(gwObserver, r.repHex)
			if res := r.decide(wrong, gwObserver, action); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonObserverNotOwned {
				t.Errorf("%s by %.6s: %+v", action, wrong, res)
			}
			if after, _ := r.grant(gwObserver, r.repHex); after != before {
				t.Errorf("%s by %.6s changed the pair", action, wrong)
			}
		}
	}

	step := func(name, aid, action, status, reason, state string) grantRow {
		t.Helper()
		r.clock = r.clock.Add(time.Minute)
		r.observerOn(r.clock)
		res := r.decide(aid, gwObserver, action)
		if res.Status != status || res.Reason != reason {
			t.Fatalf("%s: %+v, want %s %q", name, res, status, reason)
		}
		g, _ := r.grant(gwObserver, r.repHex)
		if g.state != state {
			t.Fatalf("%s: state %s, want %s", name, g.state, state)
		}
		return g
	}
	refused, ok := gateway.StatusRefused, telemetryStatusOK
	step("stop while requested", gwScoutOwner, gateway.GrantStop, refused, gateway.ReasonGrantChanged, gateway.GrantRequested)
	g := step("decline", gwScoutOwner, gateway.GrantDecline, ok, "", gateway.GrantDeclined)
	if g.decidedAt.Int64 != r.clock.Unix() || g.decidedBy.String != gwScoutOwner || g.approvedAt.Valid {
		t.Fatalf("declined: %+v", g)
	}
	step("decline again", gwScoutOwner, gateway.GrantDecline, refused, gateway.ReasonGrantChanged, gateway.GrantDeclined)
	step("stop while declined", gwScoutOwner, gateway.GrantStop, refused, gateway.ReasonGrantChanged, gateway.GrantDeclined)
	// The Scout's owner may approve at any time, within the 30 days too.
	g = step("approve after a decline", gwScoutOwner, gateway.GrantApprove, ok, "", gateway.GrantApproved)
	firstApproval := r.clock.Unix()
	if g.approvedAt.Int64 != firstApproval || g.decidedAt.Int64 != firstApproval {
		t.Fatalf("approved: %+v", g)
	}
	step("decline once approved", gwScoutOwner, gateway.GrantDecline, refused, gateway.ReasonGrantChanged, gateway.GrantApproved)
	g = step("stop", gwScoutOwner, gateway.GrantStop, ok, "", gateway.GrantStopped)
	if g.approvedAt.Int64 != firstApproval || g.decidedAt.Int64 != r.clock.Unix() {
		t.Fatalf("stopped: %+v", g)
	}
	// A second verified owner decides as the first may; approved_at stays
	// the first approval, decided_by becomes the one who decided last.
	second := "f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7"
	r.addAccount(second)
	r.linkNode(second, strings.ToLower(gwObserver))
	g = step("approve again by a second owner", second, gateway.GrantApprove, ok, "", gateway.GrantApproved)
	if g.approvedAt.Int64 != firstApproval || g.decidedBy.String != second {
		t.Fatalf("approved again: %+v", g)
	}
	g = step("approve an approved pair: now the approver's", gwScoutOwner, gateway.GrantApprove, ok, "", gateway.GrantApproved)
	if g.decidedBy.String != gwScoutOwner {
		t.Fatalf("approved over: %+v", g)
	}
	// No pair: nothing to decide.
	r.exec(`DELETE FROM gateway_scout_grants`)
	for _, action := range []string{gateway.GrantApprove, gateway.GrantDecline, gateway.GrantStop} {
		if res := r.decide(gwScoutOwner, gwObserver, action); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonGrantChanged {
			t.Errorf("%s with no pair: %+v", action, res)
		}
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_scout_grants`); n != 0 {
		t.Fatalf("a decision made a pair: %d", n)
	}
}

// A decision is checked as any queued request is: its shape, and its age.
func TestScoutGrantDecisionExpires(t *testing.T) {
	r := newShareRig(t)
	r.optIn(true, gwObserver)
	res := r.optIn(false, "", func(q *gateway.TelemetryRequest) {
		q.AccountID, q.Observer, q.Grant = gwScoutOwner, gwObserver, gateway.GrantApprove
		q.CreatedAt = r.clock.Add(-2 * gateway.TelemetryRequestTTL).UnixMilli()
	})
	if res.Status != gateway.StatusRefused || res.Reason != reasonExpired {
		t.Fatalf("expired: %+v", res)
	}
	if g, _ := r.grant(gwObserver, r.repHex); g.state != gateway.GrantRequested {
		t.Fatalf("the pair: %+v", g)
	}
}

// The one cleanup, as telemetry on and off both run it: requested pairs
// no row points at go; every decided pair stays, a Scout's with no owner
// too, and so does a request its row still points at. A row dropped for
// an ended link takes its request in the same round.
func TestScoutGrantCleanup(t *testing.T) {
	r := newShareRig(t)
	r.optIn(true, gwObserver) // requested, the row points at it
	orphan := strings.Repeat("a9", 32)
	r.setGrant(gwObserver, orphan, gateway.GrantRequested, 0, nil, nil)
	for i, state := range []string{gateway.GrantApproved, gateway.GrantDeclined, gateway.GrantStopped} {
		r.setGrant(gwObserver, fmt.Sprintf("%064x", 0xf0+i), state, 1, 1, gwScoutOwner)
		r.setGrant(gwScout2, fmt.Sprintf("%064x", 0xf0+i), state, 1, nil, nil) // a Scout nobody owns
	}
	pruneTelemetry(context.Background(), r.store, r.tr.queue, nil, r.clock, 30*24*time.Hour)
	if _, ok := r.grant(gwObserver, orphan); ok {
		t.Fatal("a request no row points at stayed")
	}
	if _, ok := r.grant(gwObserver, r.repHex); !ok {
		t.Fatal("a request its row points at went")
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_scout_grants WHERE state != 'requested'`); n != 6 {
		t.Fatalf("%d decided pairs kept, want 6", n)
	}
	// The owner's link to the repeater ends: the row goes, and its request
	// with it in the same round.
	r.unlinkNode(gwAccount, r.repHex)
	pruneTelemetry(context.Background(), r.store, r.tr.queue, nil, r.clock, 30*24*time.Hour)
	if r.rowObserver() != "" {
		t.Fatal("the row outlived its link")
	}
	if _, ok := r.grant(gwObserver, r.repHex); ok {
		t.Fatal("the request outlived its row")
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_scout_grants`); n != 6 {
		t.Fatalf("%d pairs left, want the 6 decided", n)
	}
}

// A request stops waiting once the row's own account owns the Scout: it
// no longer counts in the account's open requests, and the cleanup
// deletes it. Both ways: the asker links the Scout, or a Scout owner
// takes the repeater over and picks the same Scout (the row runs as own).
func TestScoutGrantOwnRowNoLongerWaits(t *testing.T) {
	t.Run("the asker links the Scout", func(t *testing.T) {
		r := newShareRig(t)
		r.linkNode(gwScoutOwner, strings.ToLower(gwScout2))
		r.scoutOn(gwScout2)
		r.openRequests(gateway.MaxOpenGrantRequests - 1) // through gwScout2
		if res := r.optIn(true, gwObserver); res.Reason != gateway.ReasonAwaitingApproval {
			t.Fatalf("the 20th request: %+v", res)
		}
		pk := r.addRepeaterOf(gwAccount, 0x56)
		if res := r.optIn(true, gwObserver, func(q *gateway.TelemetryRequest) { q.Target = pk }); res.Reason != gateway.ReasonRequestLimit {
			t.Fatalf("the 21st before: %+v", res)
		}
		// The account links gwScout2: its 19 rows there run as own, and
		// their requests wait on nobody.
		r.linkNode(gwAccount, strings.ToLower(gwScout2))
		if runs, _ := rule(t, r.store.db, gwAccount, gwScout2, fmt.Sprintf("%064x", 0xe000)); !runs {
			t.Fatal("a row through the account's own Scout does not run")
		}
		if res := r.optIn(true, gwObserver, func(q *gateway.TelemetryRequest) { q.Target = pk }); res.Reason != gateway.ReasonAwaitingApproval {
			t.Fatalf("the 21st once the 19 are own: %+v", res)
		}
		pruneTelemetry(context.Background(), r.store, r.tr.queue, nil, r.clock, 30*24*time.Hour)
		if n := r.count(`SELECT COUNT(*) FROM gateway_scout_grants WHERE observer = ?`, gwScout2); n != 0 {
			t.Fatalf("%d requests to the account's own Scout kept", n)
		}
		if n := r.count(`SELECT COUNT(*) FROM gateway_scout_grants WHERE observer = ? AND state = 'requested'`, gwObserver); n != 2 {
			t.Fatalf("%d requests to another's Scout kept, want 2", n)
		}
	})
	t.Run("a Scout owner takes the repeater over", func(t *testing.T) {
		r := newShareRig(t)
		r.optIn(true, gwObserver)
		r.unlinkNode(gwAccount, r.repHex)
		r.linkNode(gwScoutOwner, r.repHex)
		res := r.optIn(true, gwObserver, func(q *gateway.TelemetryRequest) { q.AccountID = gwScoutOwner })
		if res.Status != telemetryStatusOK || res.Reason != "" {
			t.Fatalf("the Scout owner's pick of its own Scout: %+v", res)
		}
		pruneTelemetry(context.Background(), r.store, r.tr.queue, nil, r.clock, 30*24*time.Hour)
		if r.rowObserver() != gwObserver {
			t.Fatalf("the row is through %q", r.rowObserver())
		}
		if _, ok := r.grant(gwObserver, r.repHex); ok {
			t.Fatal("the request outlived its asker becoming the Scout's owner")
		}
	})
	t.Run("a self-reported link is no owner", func(t *testing.T) {
		r := newShareRig(t)
		r.optIn(true, gwObserver)
		r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
			VALUES ('link-self', ?, ?, 'self_reported', 'admin_login', 'active', NULL, 1)`, gwAccount, strings.ToLower(gwObserver))
		pruneTelemetry(context.Background(), r.store, r.tr.queue, nil, r.clock, 30*24*time.Hour)
		if g, ok := r.grant(gwObserver, r.repHex); !ok || g.state != gateway.GrantRequested {
			t.Fatal("a request still waiting went")
		}
	})
}

// The cleanup runs while telemetry is off too: the retention loop calls it.
func TestScoutGrantCleanupWhileTelemetryOff(t *testing.T) {
	r := newShareRig(t)
	r.setGrant(gwObserver, strings.Repeat("a9", 32), gateway.GrantRequested, 0, nil, nil)
	r.setGrant(gwObserver, strings.Repeat("a8", 32), gateway.GrantApproved, 1, 1, gwScoutOwner)
	stop := startTelemetryRetention(r.store, 30*24*time.Hour, time.Hour)
	defer stop()
	deadline := time.Now().Add(5 * time.Second)
	for r.count(`SELECT COUNT(*) FROM gateway_scout_grants WHERE state = 'requested'`) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("the request stayed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if r.count(`SELECT COUNT(*) FROM gateway_scout_grants WHERE state = 'approved'`) != 1 {
		t.Fatal("the approval went")
	}
}
