package main

import (
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// Telemetry through another owner's Scout, the runner's side: the shared
// rule in loadNodes, in the gateway's own check (checkDurable, for
// telemetry only) and in apply; the rule's refusals as no try; and others'
// share of the Scout's hourly budget, marked shared, with the Scout
// owners' own rows first. gwObserver is gwScoutOwner's Scout (newShareRig).

// shareRow puts the repeater's telemetry row through gwObserver for
// gwAccount, as a fixture: no apply, no request.
func (r *telRig) shareRow() {
	r.t.Helper()
	r.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, r.repHex, gwAccount, gwObserver)
}

// loaded reports whether the runner's last load has the repeater pk.
func (r *telRig) loaded(pk string) bool {
	r.t.Helper()
	if err := r.tr.loadNodes(context.Background()); err != nil {
		r.t.Fatal(err)
	}
	r.tr.mu.Lock()
	defer r.tr.mu.Unlock()
	return r.tr.nodes[pk] != nil
}

// telemetryCommand hands a telemetry request for the repeater through
// gwObserver to the gateway's checks, as the runner's send does.
func (r *telRig) telemetryCommand(mod ...func(*gateway.Request)) gateway.QueueResult {
	r.t.Helper()
	r.observerOn(r.clock)
	req := r.request(packet(r.t, gateway.PayloadReq, gateway.RouteDirect, r.rep.PubKey[0]))
	req.Target = r.repHex
	for _, m := range mod {
		m(&req)
	}
	data, err := json.Marshal(req)
	if err != nil {
		r.t.Fatal(err)
	}
	return r.runner.handleAs(context.Background(), data, logKindTelemetry)
}

// setting queues a Scout owner's value for others' share and applies it.
func (r *telRig) setting(aid, observer string, v *int) gateway.QueueResult {
	r.t.Helper()
	return r.optIn(false, "", func(q *gateway.TelemetryRequest) {
		q.AccountID, q.Observer, q.Target, q.Setting = aid, observer, "", &gateway.ScoutSetting{SharedPerHour: v}
	})
}

// storedShare is the Scout's stored value, -1 for none or NULL.
func (r *telRig) storedShare(observer string) int {
	r.t.Helper()
	return r.count(gateway.SQLStoredShare, observer)
}

// The rule table, line by line, in the runner's three places: whether
// loadNodes loads the row, what the gateway's own check answers a
// telemetry request (checkDurable), and what apply makes of the owner's
// pick. Each line in a rig of its own.
func TestScoutShareRuleInTheRunner(t *testing.T) {
	now := int64(1_800_000_000)
	day := int64(24 * 3600)
	type want struct {
		loaded  bool
		durable string // "" for passing
		status  string // apply's
		reason  string
	}
	for _, c := range []struct {
		line  string
		setup func(r *telRig)
		want  want
	}{
		{"the gateway closed to the row's account", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
			r.runner.cfg.AllowCompanions = []string{strings.Repeat("ee", 32)}
		}, want{false, reasonGatewayClosed, gateway.StatusRefused, reasonGatewayClosed}},
		{"the row's account owns the Scout", func(r *telRig) {
			r.linkNode(gwAccount, strings.ToLower(gwObserver))
		}, want{true, "", telemetryStatusOK, ""}},
		{"sharing off", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
			off := false
			r.runner.cfg.Telemetry = &gateway.TelemetryConfig{SharedScouts: &off}
		}, want{false, gateway.ReasonSharingOff, gateway.StatusRefused, gateway.ReasonSharingOff}},
		{"the Scout has no verified owner", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
			r.unlinkNode(gwScoutOwner, strings.ToLower(gwObserver))
		}, want{false, gateway.ReasonObserverNotOwned, gateway.StatusRefused, gateway.ReasonObserverNotOwned}},
		{"approved, the Scout's share 0", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
			r.exec(`INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, 0, 1)`, gwObserver)
		}, want{false, gateway.ReasonSharedLimit, telemetryStatusOK, gateway.ReasonSharedLimit}},
		{"approved", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
		}, want{true, "", telemetryStatusOK, ""}},
		{"requested", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantRequested, 0, nil, nil)
		}, want{false, gateway.ReasonAwaitingApproval, telemetryStatusOK, gateway.ReasonAwaitingApproval}},
		{"declined", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantDeclined, now-day, nil, gwScoutOwner)
		}, want{false, gateway.ReasonNotApproved, gateway.StatusRefused, gateway.ReasonNotApproved}},
		{"stopped", func(r *telRig) {
			r.setGrant(gwObserver, r.repHex, gateway.GrantStopped, now-day, 1, gwScoutOwner)
		}, want{false, gateway.ReasonScoutClosed, gateway.StatusRefused, gateway.ReasonScoutClosed}},
		{"no pair", func(r *telRig) {}, want{false, gateway.ReasonObserverNotOwned, telemetryStatusOK, gateway.ReasonAwaitingApproval}},
		// A share of 0 still takes new requests.
		{"no pair, the Scout's share 0", func(r *telRig) {
			r.exec(`INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, 0, 1)`, gwObserver)
		}, want{false, gateway.ReasonObserverNotOwned, telemetryStatusOK, gateway.ReasonAwaitingApproval}},
	} {
		t.Run(c.line, func(t *testing.T) {
			r := newShareRig(t)
			c.setup(r)
			r.shareRow()
			if got := r.loaded(r.repHex); got != c.want.loaded {
				t.Errorf("loadNodes: loaded %v, want %v", got, c.want.loaded)
			}
			res := r.telemetryCommand()
			if got := res.Reason; (c.want.durable == "" && res.Status != gateway.StatusPublished) || (c.want.durable != "" && got != c.want.durable) {
				t.Errorf("checkDurable: %+v, want %q", res, c.want.durable)
			}
			r2 := newShareRig(t)
			c.setup(r2)
			res = r2.optIn(true, gwObserver)
			if res.Status != c.want.status || res.Reason != c.want.reason {
				t.Errorf("apply: %+v, want %s %q", res, c.want.status, c.want.reason)
			}
		})
	}
}

// A Scout owner's stop pauses the row at the next load, and a request the
// round loaded before the stop is refused by the gateway's own check
// (scout_closed): not a try, nothing noted, the grant as decided.
func TestScoutShareStopPausesAtTheNextLoad(t *testing.T) {
	r := newShareRig(t)
	r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
	r.shareRow()
	r.tick(0)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("approved: %d sent", len(r.pub.calls()))
	}
	lastTry, _, _, _, _ := r.node()
	// The next turn: the round loads the row, then the stop comes.
	r.clock = r.clock.Add(61 * time.Minute)
	r.observerOn(r.clock)
	if !r.loaded(r.repHex) {
		t.Fatal("the approved row is not loaded")
	}
	if res := r.decide(gwScoutOwner, gwObserver, gateway.GrantStop); res.Status != telemetryStatusOK {
		t.Fatalf("the stop: %+v", res)
	}
	r.tr.mu.Lock()
	n := r.tr.nodes[r.repHex]
	r.tr.mu.Unlock()
	budget, err := r.tr.newBudget(context.Background(), r.clock)
	if err != nil {
		t.Fatal(err)
	}
	r.tr.runNode(context.Background(), n, r.clock, budget)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("sent after the stop: %d", len(r.pub.calls()))
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE status = ? AND reason = ?`, gateway.StatusRefused, gateway.ReasonScoutClosed); n != 1 {
		t.Fatalf("%d refusals scout_closed logged", n)
	}
	if after, _, _, _, lastErr := r.node(); *after != *lastTry || lastErr != nil {
		t.Fatalf("the refusal was noted as a try: last try %d -> %d, error %v", *lastTry, *after, lastErr)
	}
	if r.loaded(r.repHex) {
		t.Fatal("the stopped row is loaded")
	}
	if g, _ := r.grant(gwObserver, r.repHex); g.state != gateway.GrantStopped {
		t.Fatalf("the grant: %+v", g)
	}
}

// The rule's other no's are no try, as observer_not_owned is: a stop, a
// decline or sharing turned off between the round's load and the send
// costs the repeater no try, so no back-off and no automatic switch.
func TestScoutShareRefusalsWaitForTheNextTick(t *testing.T) {
	for _, reason := range []string{gateway.ReasonObserverNotOwned, gateway.ReasonAwaitingApproval, gateway.ReasonNotApproved,
		gateway.ReasonScoutClosed, gateway.ReasonSharingOff, gateway.ReasonSharedLimit} {
		if !waitsForNextTick(gateway.QueueResult{Status: gateway.StatusRefused, Reason: reason}) {
			t.Errorf("%s counts as a try", reason)
		}
	}
}

// Only telemetry's own requests are opened: a browser's Ping or status
// (REQ), Guest login (ANON_REQ) and CLI (TXT_MSG, on the console) to the
// same repeater through the same approved Scout stay observer_not_owned.
func TestScoutShareBrowserCommandsStayOwnOnly(t *testing.T) {
	for name, c := range map[string]struct {
		typ int
		mod func(r *telRig, req *gateway.Request)
	}{
		"Ping or status (REQ)":   {gateway.PayloadReq, nil},
		"Guest or login (ANON)":  {gateway.PayloadAnonReq, nil},
		"CLI (TXT_MSG, console)": {gateway.PayloadTxtMsg, func(r *telRig, req *gateway.Request) { r.runner.cfg.AllowCli = true; req.Via = gateway.ViaConsole }},
	} {
		t.Run(name, func(t *testing.T) {
			r := newShareRig(t)
			r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
			r.shareRow()
			req := r.request(packet(t, c.typ, gateway.RouteDirect, r.rep.PubKey[0]))
			req.Target = r.repHex
			if c.mod != nil {
				c.mod(r, &req)
			}
			if res := r.send(req); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonObserverNotOwned {
				t.Fatalf("%+v, want observer_not_owned", res)
			}
		})
	}
}

// A site admin gets no telemetry through another owner's Scout without
// the Scout owners' approval: the site's list never enters the rule, the
// request marked siteAdmin or not.
func TestScoutShareSiteAdminNeedsTheApproval(t *testing.T) {
	for _, grant := range []string{"", gateway.GrantRequested} {
		r := newShareRig(t)
		r.runner.cfg.SiteAdminAccounts = []string{gwAccount}
		if grant != "" {
			r.setGrant(gwObserver, r.repHex, grant, 0, nil, nil)
		}
		r.shareRow()
		if r.loaded(r.repHex) {
			t.Fatalf("pair %q: a site admin's row is loaded", grant)
		}
		for _, marked := range []bool{false, true} {
			res := r.telemetryCommand(func(q *gateway.Request) { q.SiteAdmin = marked })
			if res.Status != gateway.StatusRefused || (res.Reason != gateway.ReasonObserverNotOwned && res.Reason != gateway.ReasonAwaitingApproval) {
				t.Fatalf("pair %q, marked %v: %+v", grant, marked, res)
			}
		}
	}
}

// What a row of another account uses is marked shared when it goes out,
// in gateway_log and, for an answer by flood, in gateway_telemetry_floods;
// the Scout owners' own rows are not.
func TestScoutShareMarks(t *testing.T) {
	for _, own := range []bool{false, true} {
		r := newShareRig(t)
		if own {
			r.linkNode(gwAccount, strings.ToLower(gwObserver))
		} else {
			r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
		}
		r.shareRow()
		r.tick(0)
		tag := uint32(r.clock.Unix())
		r.clock = r.clock.Add(4 * time.Second)
		r.tr.Observe(r.answer(true, tag, lpp))
		want := 1
		if own {
			want = 0
		}
		if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND shared = 1`, logKindTelemetry); n != want {
			t.Errorf("own %v: %d log rows marked shared", own, n)
		}
		if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods WHERE shared = 1`); n != want {
			t.Errorf("own %v: %d flood answers marked shared", own, n)
		}
		if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods`); n != 1 {
			t.Errorf("own %v: %d flood answers", own, n)
		}
	}
}

// The share counts every request the runner sends for others' rows, the
// answers by flood, the PATH and the follow-ups too: at a value of 2 the
// request and its flood answer use it up, and the PATH waits; raised to 3,
// the PATH goes, marked shared; a follow-up goes marked shared as well.
func TestScoutShareCountsPathAndFollowUps(t *testing.T) {
	r := newShareRig(t)
	r.setGrant(gwObserver, r.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
	r.exec(`INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, 2, 1)`, gwObserver)
	r.shareRow()
	r.tick(0)
	tag := uint32(r.clock.Unix())
	r.clock = r.clock.Add(4 * time.Second)
	r.tr.Observe(r.answer(true, tag, lpp))
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("the PATH went over the share: %d sent", len(r.pub.calls()))
	}
	r.exec(`UPDATE gateway_scout_settings SET shared_per_hour = 3 WHERE observer = ?`, gwObserver)
	r.tick(30 * time.Second)
	if len(r.pub.calls()) != 2 {
		t.Fatalf("the PATH at a share of 3: %d sent", len(r.pub.calls()))
	}
	if _, ptype, _, _ := r.lastTX(); ptype != gateway.PayloadPath {
		t.Fatalf("not the PATH: type %d", ptype)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND shared = 1`, logKindTelemetry); n != 2 {
		t.Fatalf("%d requests marked shared, want the turn and the PATH", n)
	}
	// A follow-up after an answered turn (the daily ones), at a share
	// with room for it.
	r2 := newShareRig(t)
	r2.tr.dailyEvery = 24 * time.Hour
	r2.setGrant(gwObserver, r2.repHex, gateway.GrantApproved, 1, 1, gwScoutOwner)
	r2.shareRow()
	r2.tick(0)
	tag = uint32(r2.clock.Unix())
	r2.clock = r2.clock.Add(4 * time.Second)
	r2.tr.Observe(r2.answer(false, tag, lpp))
	r2.tick(30 * time.Second)
	if len(r2.pub.calls()) != 2 {
		t.Fatalf("the follow-up: %d sent", len(r2.pub.calls()))
	}
	if n := r2.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND shared = 1`, logKindTelemetry); n != 2 {
		t.Fatalf("%d requests marked shared, want the turn and the follow-up", n)
	}
}

// shareRepeaters opts n repeaters of aid in through gwObserver (fixtures:
// linked to aid, in nodes, with a telemetry row), approved for the Scout
// when aid does not own it. Keys whose hash is ours are skipped.
func (r *telRig) shareRepeaters(aid string, n int, seed byte) []string {
	r.t.Helper()
	var out []string
	for s := seed; len(out) < n; s++ {
		id, err := gateway.IdentityFromSeed(seedOf(s))
		if err != nil {
			r.t.Fatal(err)
		}
		if id.PubKey[0] == r.me.PubKey[0] {
			continue
		}
		pk := hex.EncodeToString(id.PubKey[:])
		r.linkNode(aid, pk)
		r.exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, 'rep', 'repeater')`, pk)
		r.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, pk, aid, gwObserver)
		if aid != gwScoutOwner {
			r.setGrant(gwObserver, pk, gateway.GrantApproved, 1, 1, gwScoutOwner)
		}
		out = append(out, pk)
	}
	return out
}

// sentTargets is the targets of the published log rows, in order.
func (r *telRig) sentTargets() []string {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT target FROM gateway_log WHERE status = ? AND kind = ? ORDER BY seq`, gateway.StatusPublished, logKindTelemetry)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			r.t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

// More approved rows than the share: at the default 10 of 20, 12 rows of
// another account take at most 10 in the first hour, the one waiting
// longest first, and all 12 are asked within two hours.
func TestScoutShareMoreRowsThanTheShare(t *testing.T) {
	r := newShareRig(t)
	reps := r.shareRepeaters(gwAccount, 12, 0x60)
	asked := map[string]bool{}
	start := r.clock
	for r.clock.Sub(start) < 2*time.Hour {
		r.tick(30 * time.Second)
		if r.clock.Sub(start) <= time.Hour {
			if n := len(r.sentTargets()); n > gateway.DefaultTelemetrySharedPerHour {
				t.Fatalf("%d sent in the first hour, over the share", n)
			}
		}
	}
	for _, pk := range r.sentTargets() {
		asked[pk] = true
	}
	for _, pk := range reps {
		if !asked[pk] {
			t.Errorf("%.8s was not asked within two hours", pk)
		}
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND shared = 1 AND status = ?`, logKindTelemetry, gateway.StatusPublished); n != len(r.sentTargets()) {
		t.Fatalf("%d of %d marked shared", n, len(r.sentTargets()))
	}
}

// The Scout owners' own rows go first when several are due in the same
// round, at a share of 20 too (as many as the Scout's hourly limit), and
// the others' rows still get their turn.
func TestScoutShareOwnRowsFirst(t *testing.T) {
	for _, share := range []int{10, 20} {
		r := newShareRig(t)
		r.exec(`INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, ?, 1)`, gwObserver, share)
		others := r.shareRepeaters(gwAccount, 3, 0x70)
		own := r.shareRepeaters(gwScoutOwner, 3, 0x80)
		for i := 0; i < 6; i++ {
			r.tick(30 * time.Second)
		}
		sent := r.sentTargets()
		if len(sent) != 6 {
			t.Fatalf("share %d: %d sent in six rounds", share, len(sent))
		}
		isOwn := map[string]bool{}
		for _, pk := range own {
			isOwn[pk] = true
		}
		for i, pk := range sent {
			if isOwn[pk] != (i < len(own)) {
				t.Fatalf("share %d: round %d sent %.8s (own %v): %v", share, i+1, pk, isOwn[pk], sent)
			}
		}
		_ = others
	}
}

// A share of 0: the approved rows of other accounts stand still (not
// loaded, nothing sent), the Scout owners' own rows run, and the grants
// are untouched.
func TestScoutShareZero(t *testing.T) {
	r := newShareRig(t)
	others := r.shareRepeaters(gwAccount, 2, 0x90)
	own := r.shareRepeaters(gwScoutOwner, 1, 0xa0)
	if res := r.setting(gwScoutOwner, gwObserver, intp(0)); res.Status != telemetryStatusOK {
		t.Fatalf("setting 0: %+v", res)
	}
	for i := 0; i < 4; i++ {
		r.tick(30 * time.Second)
	}
	if sent := r.sentTargets(); len(sent) != 1 || sent[0] != own[0] {
		t.Fatalf("sent %v, want only the own row", sent)
	}
	for _, pk := range others {
		if r.loaded(pk) {
			t.Errorf("%.8s loaded at a share of 0", pk)
		}
		if g, _ := r.grant(gwObserver, pk); g.state != gateway.GrantApproved {
			t.Errorf("%.8s: the grant changed: %+v", pk, g)
		}
	}
}

// A Scout owner's value for others' share: any verified owner of the
// Scout may set it from 0 to the hourly limit in force, or go back to the
// default; with two owners the last write wins. Anyone else, and a value
// over the hourly limit, is refused, the value as it was.
func TestScoutShareSetting(t *testing.T) {
	r := newShareRig(t)
	if v := r.storedShare(gwObserver); v != -1 {
		t.Fatalf("a value before any: %d", v)
	}
	if res := r.setting(gwScoutOwner, gwObserver, intp(4)); res.Status != telemetryStatusOK || r.storedShare(gwObserver) != 4 {
		t.Fatalf("an own value: %+v, stored %d", res, r.storedShare(gwObserver))
	}
	if res := r.setting(gwScoutOwner, gwObserver, intp(0)); res.Status != telemetryStatusOK || r.storedShare(gwObserver) != 0 {
		t.Fatalf("0: %+v, stored %d", res, r.storedShare(gwObserver))
	}
	if res := r.setting(gwScoutOwner, gwObserver, intp(20)); res.Status != telemetryStatusOK || r.storedShare(gwObserver) != 20 {
		t.Fatalf("the hourly limit: %+v, stored %d", res, r.storedShare(gwObserver))
	}
	for name, c := range map[string]struct {
		aid   string
		v     *int
		setup func()
	}{
		"over the hourly limit":       {gwScoutOwner, intp(21), nil},
		"over a lowered hourly limit": {gwScoutOwner, intp(9), func() { r.runner.cfg.Telemetry = &gateway.TelemetryConfig{ObserverPerHour: 8} }},
		"the repeater's owner":        {gwAccount, intp(5), nil},
		"a stranger":                  {gwStranger, intp(5), nil},
		"an owner whose link ended": {"d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4", intp(5), func() {
			r.addAccount("d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4")
			r.linkNode("d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4", strings.ToLower(gwObserver))
			r.unlinkNode("d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4", strings.ToLower(gwObserver))
		}},
		"a self-reported owner of the Scout": {gwStranger, intp(5), func() {
			r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
				VALUES ('link-self-scout', ?, ?, 'self_reported', 'admin_login', 'active', NULL, 1)`, gwStranger, strings.ToLower(gwObserver))
		}},
	} {
		if c.setup != nil {
			c.setup()
		}
		res := r.setting(c.aid, gwObserver, c.v)
		r.runner.cfg.Telemetry = nil
		if res.Status != gateway.StatusRefused || r.storedShare(gwObserver) != 20 {
			t.Errorf("%s: %+v, stored %d", name, res, r.storedShare(gwObserver))
		}
	}
	// Two owners: the last write wins.
	second := "e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5"
	r.addAccount(second)
	r.linkNode(second, strings.ToLower(gwObserver))
	r.setting(gwScoutOwner, gwObserver, intp(3))
	if res := r.setting(second, gwObserver, intp(7)); res.Status != telemetryStatusOK || r.storedShare(gwObserver) != 7 {
		t.Fatalf("the second owner: %+v, stored %d", res, r.storedShare(gwObserver))
	}
	// Back to the default.
	if res := r.setting(gwScoutOwner, gwObserver, nil); res.Status != telemetryStatusOK || r.storedShare(gwObserver) != -1 {
		t.Fatalf("back to the default: %+v, stored %d", res, r.storedShare(gwObserver))
	}
}

// loadNodes with 500 rows, half through another owner's approved Scout:
// the rule is read per row by its keys, in the query that already runs
// each round. The query-plan test carries the shape; the time is logged,
// and the bound only catches a real regression on a loaded runner.
func TestScoutShareLoadNodesTiming(t *testing.T) {
	r := newShareRig(t)
	for i, made := 0, 0; made < 500; i++ {
		seed := make([]byte, 32)
		binary.BigEndian.PutUint32(seed, uint32(1000+i))
		id, err := gateway.IdentityFromSeed(seed)
		if err != nil {
			t.Fatal(err)
		}
		if id.PubKey[0] == r.me.PubKey[0] {
			continue
		}
		pk := hex.EncodeToString(id.PubKey[:])
		made++
		aid := gwAccount
		if i%2 == 0 {
			aid = gwScoutOwner
		} else {
			r.setGrant(gwObserver, pk, gateway.GrantApproved, 1, 1, gwScoutOwner)
		}
		r.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, pk, aid, gwObserver)
	}
	if err := r.tr.loadNodes(context.Background()); err != nil { // warm
		t.Fatal(err)
	}
	const runs = 5
	start := time.Now()
	for i := 0; i < runs; i++ {
		if err := r.tr.loadNodes(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	per := time.Since(start) / runs
	t.Logf("loadNodes with 500 rows: %v", per)
	r.tr.mu.Lock()
	n := len(r.tr.nodes)
	r.tr.mu.Unlock()
	if n != 500 {
		t.Fatalf("%d rows loaded", n)
	}
	if per > 2*time.Second {
		t.Fatalf("loadNodes with 500 rows took %v", per)
	}
}

// The new reads each go by a key: others' use of a Scout in the hour by
// the observer indexes of the log and the floods, the flood answer's mark
// and the rule's inputs per row by the links', grants' and settings' keys.
// loadNodes reads the whole opt-in table, as before, and nothing else.
func TestScoutShareQueryPlans(t *testing.T) {
	r := newShareRig(t)
	read := r.runner.scoutRead()
	for _, c := range []struct {
		q    string
		scan string // the one table a SCAN may name, "" for none
	}{
		{gateway.SQLTelemetrySharedSpendByObserver, ""},
		{`SELECT ` + gateway.SQLVerifiedOwner("?", "?"), ""},
		{gateway.SQLStoredShare, ""},
		{sqlScoutSetting, ""},
		{sqlTelemetryLoad(read), "t"},
	} {
		args := make([]interface{}, strings.Count(c.q, "?"))
		for i := range args {
			args[i] = "x"
		}
		rows, err := r.store.db.Query(`EXPLAIN QUERY PLAN `+c.q, args...)
		if err != nil {
			t.Fatalf("%s: %v", c.q, err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		rows.Close()
		for _, p := range plan {
			if strings.HasPrefix(p, "SCAN ") && p != "SCAN CONSTANT ROW" && !(c.scan != "" && (p == "SCAN "+c.scan || strings.HasPrefix(p, "SCAN "+c.scan+" "))) {
				t.Errorf("%s\nscans: %v", c.q, plan)
			}
		}
		t.Logf("%.60s…\n  %s", strings.Join(strings.Fields(c.q), " "), strings.Join(plan, "\n  "))
	}
}

// A Scout's own value may be above the default: the default is no
// ceiling. At 15 (the default 10), 16 rows of another account get 15
// requests in the first hour, the 16th waits; the value is still capped
// by observerPerHour at read time: lowered to 12, they get 12.
func TestScoutShareValueAboveTheDefault(t *testing.T) {
	for _, c := range []struct {
		observerPerHour int
		want            int
	}{{0, 15}, {12, 12}} {
		r := newShareRig(t)
		if c.observerPerHour > 0 {
			r.runner.cfg.Telemetry = &gateway.TelemetryConfig{ObserverPerHour: c.observerPerHour}
		}
		r.exec(`INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, 15, 1)`, gwObserver)
		r.shareRepeaters(gwAccount, 16, 0xb0)
		start := r.clock
		for r.clock.Sub(start) < time.Hour-30*time.Second {
			r.tick(30 * time.Second)
		}
		if n := len(r.sentTargets()); n != c.want {
			t.Errorf("observerPerHour %d: %d sent in the first hour, want %d", c.observerPerHour, n, c.want)
		}
		if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND shared = 1 AND status = ?`, logKindTelemetry, gateway.StatusPublished); n != c.want {
			t.Errorf("observerPerHour %d: %d marked shared", c.observerPerHour, n)
		}
	}
	// Set through the queue by the Scout's owner: above the default is
	// taken.
	r := newShareRig(t)
	if res := r.setting(gwScoutOwner, gwObserver, intp(15)); res.Status != telemetryStatusOK || r.storedShare(gwObserver) != 15 {
		t.Fatalf("15 above the default 10: %+v, stored %d", res, r.storedShare(gwObserver))
	}
}
