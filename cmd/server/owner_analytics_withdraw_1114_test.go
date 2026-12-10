package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1114 M2 review F1: withdrawing consent takes the owner off the public
// owner list (and the node page's count) at once. The applied write's done
// bumps the owner-analytics epoch once, the way a station edit does; the
// pass is not rebuilt per request.
func TestOwnerAnalytics1114_WithdrawalLeavesTheListAtOnce(t *testing.T) {
	admin := func(r *http.Request) { r.Header.Set("X-API-Key", accountAdminKey) }
	for _, c := range []struct {
		name string
		// withdraw queues the write and returns its request id.
		withdraw func(e *acc1018Env, tok, pk string) string
		// applied is what the ingestor writes for it.
		applied string
	}{
		{"opt-out", func(e *acc1018Env, tok, pk string) string {
			w := e.req("POST", "/api/account/links/"+pk+"/visibility", `{"showPublic":false}`, withCookie(tok))
			if w.Code != http.StatusAccepted {
				e.t.Fatalf("opt-out: %d %s", w.Code, w.Body)
			}
			return acceptedID(e.t, w.Body.String())
		}, `UPDATE account_node_links SET show_public = 0, show_public_consent = 0`},
		{"leave", func(e *acc1018Env, tok, pk string) string {
			w := e.req("DELETE", "/api/account/links/"+pk, "", withCookie(tok))
			if w.Code != http.StatusAccepted {
				e.t.Fatalf("leave: %d %s", w.Code, w.Body)
			}
			return acceptedID(e.t, w.Body.String())
		}, `UPDATE account_node_links SET status = 'left', ended_at = 1`},
		{"admin remove", func(e *acc1018Env, tok, pk string) string {
			w := e.req("POST", "/api/admin/account-links/"+lnkID(1)+"/remove", "", admin)
			if w.Code != http.StatusAccepted {
				e.t.Fatalf("remove: %d %s", w.Code, w.Body)
			}
			return acceptedID(e.t, w.Body.String())
		}, `UPDATE account_node_links SET status = 'removed', ended_at = 1`},
	} {
		t.Run(c.name, func(t *testing.T) {
			e, tok := stationEnv(t, nil, detailsOn(nil))
			hill := pk789("1")
			e.addPlacedNode(hill, "Hilltop", true)
			e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
			if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET show_public = 1, show_public_consent = ?`, account.ConsentOwnerList); err != nil {
				t.Fatal(err)
			}
			listed := func() (int, int) {
				t.Helper()
				var resp OwnerAnalyticsResponse
				w := e.req("GET", "/api/analytics/owners", "")
				if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &resp) != nil {
					t.Fatalf("owners: %d %s", w.Code, w.Body)
				}
				n := 0
				for _, r := range resp.Owners.Rows {
					for _, nd := range r.Nodes {
						if nd.PubKey == hill {
							n++
						}
					}
				}
				var cnt NodeOwnersResponse
				if w := e.req("GET", "/api/nodes/"+hill+"/owners", ""); json.Unmarshal(w.Body.Bytes(), &cnt) != nil {
					t.Fatalf("node owners: %s", w.Body)
				}
				return n, cnt.VerifiedOwners
			}
			if n, cnt := listed(); n != 1 || cnt != 1 {
				t.Fatalf("opted in: listed %d, node page count %d; want 1, 1", n, cnt)
			}
			id := c.withdraw(e, tok, hill)
			if _, err := e.srv.db.conn.Exec(c.applied); err != nil {
				t.Fatal(err)
			}
			if err := e.svc.queue.CompleteValue(id, account.Result{RequestID: id, Status: account.RequestDone}); err != nil {
				t.Fatal(err)
			}
			// Until its done is read, the cached pass serves: no rebuild per request.
			if n, _ := listed(); n != 1 {
				t.Fatalf("rebuilt before the done was read: listed %d", n)
			}
			if w := e.req("GET", "/api/account/requests/"+id, ""); !strings.Contains(w.Body.String(), `"done"`) {
				t.Fatalf("status %s", w.Body)
			}
			if n, cnt := listed(); n != 0 || cnt != 0 {
				t.Fatalf("after the withdrawal was applied: listed %d, node page count %d; want 0, 0", n, cnt)
			}
			if e.svc.takeOwnerEdit(id) {
				t.Fatal("the write is remembered after its done was read")
			}
		})
	}
}

// Only the owner-list writes (and station edits) are remembered. A profile
// change is remembered by its handler only when it changes the public name
// (#1186, TestOwnerName1186_OnlyPublicNameChangesDropTheList).
func TestOwnerAnalytics1114_OwnerListOps(t *testing.T) {
	for _, op := range []string{account.OpLinkVisibility, account.OpLeave, account.OpDelete, account.OpAdminLinkRemove, account.OpAdminObjectionDecide} {
		if !ownerListOp(op) {
			t.Errorf("%s is not an owner-list op", op)
		}
	}
	for _, op := range []string{account.OpLink, account.OpNoticesRead, account.OpMyNodeAdd, account.OpStationSet, account.OpProfileSet} {
		if ownerListOp(op) {
			t.Errorf("%s is an owner-list op", op)
		}
	}
}

// A request after the bump never joins a build that started before it: that
// build read the DB before the withdrawal (#1114 M2 fix round).
func TestOwnerAnalytics1114_NoJoinAcrossABump(t *testing.T) {
	o := ownersFixture1114(t)
	o.claims.invalidateOwners()
	var builds atomic.Int32
	release := make(chan struct{})
	ownerAnalyticsBuildHook = func() {
		if builds.Add(1) == 1 {
			<-release
		}
	}
	t.Cleanup(func() { ownerAnalyticsBuildHook = nil })
	old := make(chan *ownerAnalyticsPass, 1)
	go func() { p, _ := o.srv.ownerAnalytics(context.Background()); old <- p }()
	deadline := time.Now().Add(5 * time.Second)
	for builds.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	// The first build waits in its hook, after its key was taken. The
	// withdrawal is applied and its done read.
	mustExec(t, o.srv.db, `UPDATE account_node_links SET show_public = 0, show_public_consent = 0`)
	o.claims.invalidateOwners()
	fresh := make(chan *ownerAnalyticsPass, 1)
	go func() { p, _ := o.srv.ownerAnalytics(context.Background()); fresh <- p }()
	var p *ownerAnalyticsPass
	select {
	case p = <-fresh:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("the request after the bump waited for the build before it")
	}
	close(release)
	<-old
	if p == nil || p.base.Totals.PublicOwners != 0 {
		t.Fatalf("after the bump: %+v", p)
	}
}
