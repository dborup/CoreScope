package main

import (
	"strings"
	"testing"

	"github.com/meshcore-analyzer/gateway"
)

// A request the server marked siteAdmin (gateway.siteAdminAccounts, §9,
// Q10) skips the two ownership checks only when this instance's own list
// names the account, and only for a REQ or an ANON_REQ. The log row
// carries the mark, refused or published.

func (r *gwRig) unlinkAll() {
	r.t.Helper()
	r.exec(`DELETE FROM account_node_links WHERE account_id = ?`, gwAccount)
}

func (r *gwRig) siteAdminMark(id string) *int64 {
	r.t.Helper()
	var v *int64
	if err := r.store.db.QueryRow(`SELECT site_admin FROM gateway_log WHERE id = ?`, id).Scan(&v); err != nil {
		r.t.Fatalf("log row %s: %v", id, err)
	}
	return v
}

func TestGatewaySiteAdminSendsWithoutALink(t *testing.T) {
	for _, typ := range []int{gateway.PayloadReq, gateway.PayloadAnonReq} {
		r := newGwRig(t)
		r.runner.cfg.SiteAdminAccounts = []string{gwAccount}
		r.unlinkAll()
		req := r.request(packet(t, typ, gateway.RouteDirect, 0x4f))
		req.SiteAdmin = true
		if res := r.send(req); res.Status != gateway.StatusPublished {
			t.Fatalf("type %d: %+v", typ, res)
		}
		if v := r.siteAdminMark(req.RequestID); v == nil || *v != 1 {
			t.Fatalf("type %d: site_admin %v", typ, v)
		}
		if st, _, _ := r.logRow(req.RequestID); st != gateway.StatusPublished {
			t.Fatalf("type %d: log status %s", typ, st)
		}
	}
}

func TestGatewaySiteAdminMarkIsCheckedAgain(t *testing.T) {
	cases := []struct {
		name   string
		list   []string
		mod    func(r *gwRig, req *gateway.Request)
		reason string
	}{
		{"this instance's list does not name the account", []string{strings.Repeat("e", 32)}, nil, reasonNotOwner},
		{"no list here", nil, nil, reasonNotOwner},
		{"the target is owned, the observer is not, no list", nil, func(r *gwRig, req *gateway.Request) {
			r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
				VALUES ('link1', ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, gwAccount, gwTarget)
		}, gateway.ReasonObserverNotOwned},
		{"through the console", []string{gwAccount}, func(r *gwRig, req *gateway.Request) { req.Via = gateway.ViaConsole }, reasonBadRequest},
	}
	for _, c := range cases {
		r := newGwRig(t)
		r.runner.cfg.SiteAdminAccounts = c.list
		r.unlinkAll()
		req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
		req.SiteAdmin = true
		if c.mod != nil {
			c.mod(r, &req)
		}
		res := r.send(req)
		if res.Status != gateway.StatusRefused || res.Reason != c.reason {
			t.Fatalf("%s: %+v", c.name, res)
		}
		if v := r.siteAdminMark(req.RequestID); v == nil || *v != 1 {
			t.Fatalf("%s: site_admin %v", c.name, v)
		}
		if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE status = ?`, gateway.StatusPublished); n != 0 {
			t.Fatalf("%s: %d published", c.name, n)
		}
	}
}

// CLI knows no exception: a TXT_MSG marked siteAdmin through the console
// fails validation, and one through the main site is refused as CLI.
func TestGatewaySiteAdminNeverCli(t *testing.T) {
	r := newGwRig(t)
	r.runner.cfg.SiteAdminAccounts = []string{gwAccount}
	r.runner.cfg.AllowCli = true
	r.unlinkAll()
	req := r.request(packet(t, gateway.PayloadTxtMsg, gateway.RouteDirect, 0x4f))
	req.SiteAdmin = true
	if res := r.send(req); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonCliConsoleOnly {
		t.Fatalf("main site: %+v", res)
	}
}

// An unmarked request is checked as before, and its row carries no mark.
func TestGatewaySiteAdminUnmarkedIsPlain(t *testing.T) {
	r := newGwRig(t)
	r.runner.cfg.SiteAdminAccounts = []string{gwAccount}
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	if res := r.send(req); res.Status != gateway.StatusPublished {
		t.Fatalf("owned: %+v", res)
	}
	if v := r.siteAdminMark(req.RequestID); v != nil {
		t.Fatalf("site_admin %v", *v)
	}
	r.unlinkAll()
	req = r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	if res := r.send(req); res.Status != gateway.StatusRefused || res.Reason != reasonNotOwner {
		t.Fatalf("unmarked, unlinked: %+v", res)
	}
}
