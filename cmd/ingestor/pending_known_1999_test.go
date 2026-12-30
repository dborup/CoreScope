package main

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1999 — a code is in the matcher before anyone can see it as pending.
//
// The server answers "pending" as soon as the code's row is committed (it
// reads account_proofs / node_antenna_claims), and the page then asks the
// node to advertise. The tests make the advert arrive at exactly that
// moment, with no sleep: the runner's clock (the now hook every rig already
// sets) runs the advert the first time it is read while a read-only
// connection, opened as the server opens it, sees the row as pending. Inside
// RunOnce that is after the commit and before the reload at the end of the
// pass. TEST keys only.

// gapStep is one advert the clock runs once the page sees its row.
type gapStep struct {
	query  string // a COUNT(*) the page's connection runs
	args   []interface{}
	advert func()
	fired  bool
}

type gapProbe struct {
	t     *testing.T
	ro    *sql.DB
	steps []*gapStep
	busy  bool
}

func newGapProbe(t *testing.T, dbPath string) *gapProbe {
	t.Helper()
	ro, err := sql.Open("sqlite", "file:"+dbPath+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ro.Close() })
	return &gapProbe{t: t, ro: ro}
}

// at adds a step: advert runs the first time the clock is read while query
// counts a row.
func (g *gapProbe) at(query string, advert func(), args ...interface{}) {
	g.steps = append(g.steps, &gapStep{query: query, args: args, advert: advert})
}

// clock is a runner clock reading *now that runs the due steps first. The
// adverts themselves read the clock again; busy keeps that from nesting.
func (g *gapProbe) clock(now *time.Time) func() time.Time {
	return func() time.Time {
		if g.busy {
			return *now
		}
		g.busy = true
		defer func() { g.busy = false }()
		for _, s := range g.steps {
			if s.fired {
				continue
			}
			var n int
			if err := g.ro.QueryRow(s.query, s.args...).Scan(&n); err != nil {
				g.t.Fatalf("page view %q: %v", s.query, err)
			}
			if n > 0 {
				s.fired = true
				s.advert()
			}
		}
		return *now
	}
}

func (g *gapProbe) mustHaveFired() {
	g.t.Helper()
	for _, s := range g.steps {
		if !s.fired {
			g.t.Fatalf("the advert of %q never ran in the gap", s.query)
		}
	}
}

const pendingProofSQL = `SELECT COUNT(*) FROM account_proofs WHERE request_id = ? AND status = 'pending'`

// knownLogin returns the matcher's entry for sign-in id of pubkey.
func (r *accountRig) knownLogin(pubkey, id string) (pendingLogin, bool) {
	r.acc.mu.Lock()
	defer r.acc.mu.Unlock()
	for _, pl := range r.acc.pending[pubkey] {
		if pl.id == id {
			return pl, true
		}
	}
	return pendingLogin{}, false
}

// The issue's case: the sign-in advert arrives while the page already shows
// the code as pending, before the pass reloads the map.
func TestPending1999_SignInAdvertRightAfterTheCommit(t *testing.T) {
	r := newAccountRig(t, nil)
	r.acc.RunOnce(context.Background()) // the first pass's load is done
	g := newGapProbe(t, r.store.path)
	var atAdvert pendingLogin
	g.at(pendingProofSQL, func() {
		atAdvert, _ = r.knownLogin(r.pk, loginA)
		r.typedAdvert(advChat, "Anna "+loginCode, false)
	}, loginA)
	r.acc.now = g.clock(&r.clock)
	r.login(loginA, loginCode)
	g.mustHaveFired()
	if st, aid := r.proof(loginA); st != account.StatusProven || !account.ValidAccountID(aid) {
		t.Fatalf("the advert in the gap was missed: status %s account %q", st, aid)
	}
	// What the matcher knew at the commit is what the reload builds from
	// the row: same key, kind, code and expiry, nothing earlier or wider.
	want := pendingLogin{id: loginA, kind: account.ProofKindLogin, code: loginCode,
		expiresAt: r.clock.UnixMilli() + r.acc.limits.LoginTTL.Milliseconds()}
	if atAdvert != want {
		t.Fatalf("entry at the commit %+v, want %+v", atAdvert, want)
	}
	// Used up once: neither the commit's entry nor the reload brings it back.
	if _, ok := r.knownLogin(r.pk, loginA); ok {
		t.Fatal("a proven code is still in the matcher")
	}
	var hash string
	r.store.db.QueryRow(`SELECT proof_hash FROM account_proofs WHERE request_id = ?`, loginA).Scan(&hash)
	r.clock = r.clock.Add(time.Second)
	r.typedAdvert(advChat, "Anna "+loginCode, false)
	var hash2 string
	r.store.db.QueryRow(`SELECT proof_hash FROM account_proofs WHERE request_id = ?`, loginA).Scan(&hash2)
	if hash2 != hash {
		t.Fatal("a second advert proved the code again")
	}
}

// The commit's entry equals the one reload builds, for every pending kind
// the map holds: one entry per id after the pass, not two.
func TestPending1999_CommitEntryMatchesReload(t *testing.T) {
	r := newAccountRig(t, nil)
	r.acc.RunOnce(context.Background())
	g := newGapProbe(t, r.store.path)
	var atCommit pendingLogin
	var seen bool
	g.at(pendingProofSQL, func() { atCommit, seen = r.knownLogin(r.pk, loginA) }, loginA)
	r.acc.now = g.clock(&r.clock)
	r.login(loginA, loginCode)
	g.mustHaveFired()
	afterReload, ok := r.knownLogin(r.pk, loginA)
	if !seen || !ok || atCommit != afterReload {
		t.Fatalf("at the commit %+v (%v), after the reload %+v (%v)", atCommit, seen, afterReload, ok)
	}
	if n := len(r.acc.pending[r.pk]); n != 1 {
		t.Fatalf("%d entries for one code", n)
	}
}

// Adding a companion by code (#1129) shares the sign-in map.
func TestPending1999_CompanionAdvertRightAfterTheCommit(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())
	r.use(2)
	id := nextID()
	g := newGapProbe(t, r.store.path)
	g.at(pendingProofSQL, func() { r.typedAdvert(advChat, "Pocket "+loginCode, false) }, id)
	r.acc.now = g.clock(&r.clock)
	r.send(account.Command{RequestID: id, Op: account.OpIdentityAdd, AccountID: aid, Gen: r.gen(aid), PubKey: r.pk, Code: loginCode})
	g.mustHaveFired()
	if st, _ := r.proof(id); st != account.StatusProven {
		t.Fatalf("the companion advert in the gap was missed: %s", st)
	}
	if got := r.identityOf(r.pk); got != aid {
		t.Fatalf("companion on account %q, want %q", got, aid)
	}
}

// A node link (#1018 M2a): each node of the command is known at the commit.
func TestPending1999_LinkAdvertRightAfterTheCommit(t *testing.T) {
	r := newLinkRig(t, nil)
	aid := r.acct(1)
	r.heard(0, advRepeater)
	r.heard(1, advRepeater)
	g := newGapProbe(t, r.store.path)
	const pendingLink = `SELECT COUNT(*) FROM account_proofs WHERE kind = 'link' AND pubkey = ? AND status = 'pending'`
	g.at(pendingLink, func() { r.nodeAdvert(0, advRepeater, "Node 0 "+linkCode) }, r.nodes[0].pk)
	g.at(pendingLink, func() { r.nodeAdvert(1, advRepeater, "Node 1 "+linkCode) }, r.nodes[1].pk)
	r.acc.now = g.clock(&r.clock)
	batch, res := r.link(aid, linkCode, 0, 1)
	if res.Status != account.StatusPending {
		t.Fatalf("link result %+v", res)
	}
	g.mustHaveFired()
	for n := 0; n < 2; n++ {
		if st, ref := r.linkStatus(batch, n); st != account.StatusProven || ref != "" {
			t.Fatalf("node %d: the link advert in the gap was missed: %s %q", n, st, ref)
		}
	}
}

// An antenna claim (#789) has the same order in its own runner.
func TestPending1999_ClaimAdvertRightAfterTheCommit(t *testing.T) {
	r := newClaimRig(t, nil)
	r.runner.RunOnce(context.Background())
	g := newGapProbe(t, r.store.path)
	g.at(`SELECT COUNT(*) FROM node_antenna_claims WHERE request_id = ? AND status = 'pending'`,
		func() { r.advert(r.pub, r.priv, "Mast "+claimCode, true) }, claimA)
	r.runner.now = g.clock(&r.clock)
	r.claim(claimA, 12, claimCode)
	g.mustHaveFired()
	if st := r.row(claimA).status; st != antennaclaim.StatusProven {
		t.Fatalf("the claim advert in the gap was missed: %s", st)
	}
}

// The commit's claim entry carries the same clearOnly as the reload's
// ClearOnlySQL, for every part a claim can carry: a wrong true would let an
// advert without a position prove a height.
func TestPending1999_ClaimEntryMatchesReload(t *testing.T) {
	h := 12.0
	details := &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{AntennaType: "omni"}}
	for _, tc := range []struct {
		name string
		cmd  antennaclaim.Command
	}{
		{"height", antennaclaim.Command{HeightM: &h}},
		{"clear", antennaclaim.Command{Clear: true}},
		{"details", antennaclaim.Command{Details: details}},
		{"clear details", antennaclaim.Command{ClearDetails: true}},
		{"height and clear details", antennaclaim.Command{HeightM: &h, ClearDetails: true}},
		{"clear and details", antennaclaim.Command{Clear: true, Details: details}},
		{"clear both", antennaclaim.Command{Clear: true, ClearDetails: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newClaimRig(t, &antennaclaim.Config{DetailsEnabled: true})
			r.runner.RunOnce(context.Background())
			var atCommit []pendingClaim
			g := newGapProbe(t, r.store.path)
			g.at(`SELECT COUNT(*) FROM node_antenna_claims WHERE request_id = ? AND status = 'pending'`, func() {
				r.runner.mu.Lock()
				atCommit = append(atCommit, r.runner.pending[r.pk]...)
				r.runner.mu.Unlock()
			}, claimA)
			r.runner.now = g.clock(&r.clock)
			c := tc.cmd
			c.RequestID, c.Op, c.PubKey, c.Code = claimA, antennaclaim.OpClaim, r.pk, claimCode
			r.enqueue(c)
			r.runner.RunOnce(context.Background())
			if res := r.result(claimA); res.Status != antennaclaim.StatusPending {
				t.Fatalf("claim result %+v", res)
			}
			g.mustHaveFired()
			r.runner.mu.Lock()
			afterReload := append([]pendingClaim(nil), r.runner.pending[r.pk]...)
			r.runner.mu.Unlock()
			if len(atCommit) != 1 || len(afterReload) != 1 || atCommit[0] != afterReload[0] {
				t.Fatalf("at the commit %+v, after the reload %+v", atCommit, afterReload)
			}
		})
	}
}

// Two commands in one pass: the first's advert arrives while the second is
// applied, the second's before the reload. Both are matched.
func TestPending1999_TwoCommandsInOnePass(t *testing.T) {
	r := newAccountRig(t, nil)
	r.acc.RunOnce(context.Background())
	const codeB = "4JR8ZC"
	g := newGapProbe(t, r.store.path)
	g.at(pendingProofSQL, func() { r.use(1); r.typedAdvert(advChat, "Anna "+loginCode, false) }, loginA)
	g.at(pendingProofSQL, func() { r.use(2); r.typedAdvert(advChat, "Bo "+codeB, false) }, loginB)
	r.acc.now = g.clock(&r.clock)
	r.use(1)
	pkA := r.pk
	r.use(2)
	pkB := r.pk
	for _, c := range []account.Command{
		{RequestID: loginA, Op: account.OpLogin, PubKey: pkA, Code: loginCode, RedeemHash: r.hash, CreatedAt: r.clock.UnixMilli()},
		{RequestID: loginB, Op: account.OpLogin, PubKey: pkB, Code: codeB, RedeemHash: r.hash, CreatedAt: r.clock.UnixMilli()},
	} {
		if err := r.aq.EnqueueValue(c.RequestID, c, 100); err != nil {
			t.Fatal(err)
		}
	}
	r.acc.RunOnce(context.Background())
	g.mustHaveFired()
	for _, id := range []string{loginA, loginB} {
		if st, _ := r.proof(id); st != account.StatusProven {
			t.Fatalf("%s: the advert in the gap was missed: %s", id, st)
		}
	}
	if r.identityOf(pkA) == r.identityOf(pkB) {
		t.Fatal("two companions landed on one account")
	}
}
