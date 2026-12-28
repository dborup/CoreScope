package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// Updates through MeshView (Scout, docs/specs/gateway-downlink.md §9), the
// site admin's side. An account gateway.siteAdminAccounts names may ask any
// Scout to update, through POST /api/gateway/update/{observer} on the main
// listener only, with its session and the write check of POST
// /api/gateway/tx, while the gateway is on and open to it. The checks after
// that gate are the operator's door's, in their order and with their
// reasons (gatewayUpdateAsk). GET /api/gateway/update/{observer} answers
// the site admin alone what its node page needs of one Scout, and what
// came of its own requests; the update log stays the operator's.

// siteUpdEnv is newUpdEnv with the signed-in account a site admin that owns
// no Scout.
func siteUpdEnv(t *testing.T, mod func(*gateway.Config)) *updEnv {
	t.Helper()
	u := newUpdEnv(t, func(c *gateway.Config) {
		c.SiteAdminAccounts = []string{accAID}
		if mod != nil {
			mod(c)
		}
	})
	u.unlinkObserver()
	return u
}

// siteAsk posts the site admin's request for observer as the node page
// does: the session, a JSON body and the site's own Origin; mod changes
// the request after that.
func (u *updEnv) siteAsk(observer string, mod ...func(*http.Request)) (*httptest.ResponseRecorder, GatewayRefusal, string) {
	u.t.Helper()
	w := u.req("POST", "/api/gateway/update/"+observer, "{}", append([]func(*http.Request){withCookie(u.tok)}, mod...)...)
	var ref GatewayRefusal
	var ok GatewayUpdateAccepted
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			u.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	return w, ref, ok.ID
}

// siteRead reads the site admin's view of observer with the session, query
// "" or "?…".
func (u *updEnv) siteRead(observer, query string) (*httptest.ResponseRecorder, GatewayUpdateScoutResponse) {
	u.t.Helper()
	w := u.req("GET", "/api/gateway/update/"+observer+query, "", withCookie(u.tok))
	var got GatewayUpdateScoutResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			u.t.Fatal(err)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			u.t.Fatalf("Cache-Control %q", cc)
		}
	}
	return w, got
}

func updRefusalOf(t *testing.T, w *httptest.ResponseRecorder) GatewayRefusal {
	t.Helper()
	var ref GatewayRefusal
	if err := json.Unmarshal(w.Body.Bytes(), &ref); err != nil {
		t.Fatalf("%d is not JSON: %s", w.Code, w.Body)
	}
	return ref
}

// The gate, in POST /api/gateway/tx's order: signed out is 401; a write
// from another origin, or one that is not JSON, is refused 403 as tx
// refuses it; a signed-in account that is not a site admin gets 403
// not_site_admin on both routes. Nothing is queued.
func TestGatewayUpdateSiteAdmin_TheGate(t *testing.T) {
	u := siteUpdEnv(t, nil)
	path := "/api/gateway/update/" + gwTestObserver
	if w := u.req("POST", path, "{}"); w.Code != http.StatusUnauthorized {
		t.Fatalf("POST signed out: %d %s", w.Code, w.Body)
	}
	if w := u.req("GET", path, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("GET signed out: %d %s", w.Code, w.Body)
	}
	for name, mod := range map[string]func(*http.Request){
		"another origin":   func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") },
		"no origin":        func(r *http.Request) { r.Header.Del("Origin") },
		"a cross-site tab": func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") },
		"a same-site tab":  func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") },
		"a form post":      func(r *http.Request) { r.Header.Set("Content-Type", "application/x-www-form-urlencoded") },
		"no content type":  func(r *http.Request) { r.Header.Del("Content-Type") },
	} {
		w, _, _ := u.siteAsk(gwTestObserver, mod)
		if w.Code != http.StatusForbidden || strings.Contains(w.Body.String(), gateway.ReasonNotSiteAdmin) {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		tx := u.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, u.target, u.req1()), withCookie(u.tok), mod)
		if tx.Code != w.Code || tx.Body.String() != w.Body.String() {
			t.Fatalf("%s: tx answers %d %s, the door %d %s", name, tx.Code, tx.Body, w.Code, w.Body)
		}
	}
	for name, list := range map[string][]string{
		"no list":         nil,
		"another account": {strings.Repeat("7b", 16)},
	} {
		u.g.cfg.SiteAdminAccounts = list
		w, ref, _ := u.siteAsk(gwTestObserver)
		if w.Code != http.StatusForbidden || ref.Reason != gateway.ReasonNotSiteAdmin {
			t.Fatalf("POST, %s: %d %s", name, w.Code, w.Body)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("POST, %s: Cache-Control %q", name, cc)
		}
		w = u.req("GET", path, "", withCookie(u.tok))
		if ref := updRefusalOf(t, w); w.Code != http.StatusForbidden || ref.Reason != gateway.ReasonNotSiteAdmin {
			t.Fatalf("GET, %s: %d %s", name, w.Code, w.Body)
		}
	}
	if n := len(u.queuedUpdates()); n != 0 {
		t.Fatalf("%d requests queued", n)
	}
}

// With the gateway off (its switch, or accounts off) both routes are 404,
// as every gateway route on the main listener, before the session.
func TestGatewayUpdateSiteAdmin_GatewayOffIsNotFound(t *testing.T) {
	u := siteUpdEnv(t, func(c *gateway.Config) { c.Enabled = nil })
	if w, _, _ := u.siteAsk(gwTestObserver); w.Code != http.StatusNotFound {
		t.Fatalf("POST: %d %s", w.Code, w.Body)
	}
	if w, _ := u.siteRead(gwTestObserver, ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET: %d %s", w.Code, w.Body)
	}
	if w := u.req("POST", "/api/gateway/update/"+gwTestObserver, "{}"); w.Code != http.StatusNotFound {
		t.Fatalf("POST signed out: %d", w.Code)
	}
	if n := len(u.queuedUpdates()); n != 0 {
		t.Fatalf("%d requests queued", n)
	}
}

// gateway.allowCompanions closing the gateway to the account wins over the
// site admin list, as for tx: 404 on both routes, nothing queued. The
// list naming its companion opens it again. A failed check answers 500,
// on the door with queued: false, as tx's.
func TestGatewayUpdateSiteAdmin_ClosedToTheAccount(t *testing.T) {
	u := siteUpdEnv(t, nil)
	u.allowOnly(strings.Repeat("ab", 32))
	if w, _, _ := u.siteAsk(gwTestObserver); w.Code != http.StatusNotFound {
		t.Fatalf("POST, closed: %d %s", w.Code, w.Body)
	}
	if tx := u.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, u.target, u.req1()), withCookie(u.tok)); tx.Code != http.StatusNotFound {
		t.Fatalf("tx, closed: %d", tx.Code)
	}
	if w, _ := u.siteRead(gwTestObserver, ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET, closed: %d %s", w.Code, w.Body)
	}
	if n := len(u.queuedUpdates()); n != 0 {
		t.Fatalf("%d requests queued", n)
	}
	u.allowOnly(pk789("a"))
	if w, _, _ := u.siteAsk(gwTestObserver); w.Code != http.StatusAccepted {
		t.Fatalf("POST, its companion listed: %d %s", w.Code, w.Body)
	}
	u.g.allowSQL = `SELECT COUNT(*) FROM account_identities_gone WHERE account_id = ? AND pubkey IN (?)`
	w, _, _ := u.siteAsk(gwTestObserver)
	wantNotQueued(t, w, http.StatusInternalServerError, "could not check the account")
	w = u.req("GET", "/api/gateway/update/"+gwTestObserver, "", withCookie(u.tok))
	if a := readNotQueued(t, w); w.Code != http.StatusInternalServerError || a.Queued != nil {
		t.Fatalf("GET, a failed check: %d %s", w.Code, w.Body)
	}
	if n := len(u.queuedUpdates()); n != 1 {
		t.Fatalf("%d requests queued", n)
	}
}

// The admin console's listener has neither route: 404 under the console's
// session (the site admin is an account like any other there) and under
// the main one, and the main router is never reached. The main
// listener's door still takes the same account.
func TestGatewayUpdateSiteAdmin_NotOnTheConsole(t *testing.T) {
	c := newCliEnv(t, withUpdatesOn(func(g *gateway.Config) { g.SiteAdminAccounts = []string{accAID} }))
	u := updatesOn(t, c.gwEnv)
	for _, method := range []string{"POST", "GET"} {
		body := ""
		if method == "POST" {
			body = "{}"
		}
		for name, ck := range map[string]func(*http.Request){
			"the console's session": withNamedCookie(account.ConsoleCookieName, c.ctok),
			"the main session":      withCookie(c.tok),
		} {
			w := c.con.cReq(method, "/api/gateway/update/"+gwTestObserver, body, ck)
			if w.Code != http.StatusNotFound {
				t.Fatalf("console %s, %s: %d %s", method, name, w.Code, w.Body)
			}
		}
	}
	if n := len(u.queuedUpdates()); n != 0 {
		t.Fatalf("the console queued %d", n)
	}
	if w, _, _ := u.siteAsk(gwTestObserver); w.Code != http.StatusAccepted {
		t.Fatalf("main: %d %s", w.Code, w.Body)
	}
}

// Past the gate, the site admin's door checks what the operator's does, in
// the same order and with the same reasons: the switches, the key, the
// Scout's status, a hold and the limit. A site admin may ask any Scout;
// this one owns none.
func TestGatewayUpdateSiteAdmin_TheOperatorsChecks(t *testing.T) {
	for name, c := range updDoorCases() {
		u := siteUpdEnv(t, nil)
		c.setup(u)
		w, ref, id := u.siteAsk(gwTestObserver)
		c.check(t, u, name, w, ref, id)
	}
	for name, c := range map[string]struct {
		mod    func(*gateway.Config)
		ready  bool
		code   int
		reason string
	}{
		"updates off":            {func(c *gateway.Config) { c.Updates.Enabled = nil }, true, http.StatusForbidden, gateway.ReasonUpdatesDisabled},
		"no updates block":       {func(c *gateway.Config) { c.Updates = nil }, true, http.StatusForbidden, gateway.ReasonUpdatesDisabled},
		"updates off, not ready": {func(c *gateway.Config) { c.Updates.Enabled = nil }, false, http.StatusForbidden, gateway.ReasonUpdatesDisabled},
		"not ready":              {nil, false, http.StatusServiceUnavailable, gwReasonNotReady},
	} {
		u := siteUpdEnv(t, c.mod)
		if !c.ready {
			u.srv.db.hasGatewayUpdateFlag.v.Store(false)
		}
		w, ref, _ := u.siteAsk(gwTestObserver)
		if w.Code != c.code || ref.Reason != c.reason {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		if n := len(u.queuedUpdates()); n != 0 {
			t.Fatalf("%s: %d requests queued", name, n)
		}
	}
	u := siteUpdEnv(t, nil)
	for _, p := range []string{"xyz", strings.Repeat("G0", 32), gwTestObserver[:62]} {
		if w, _, _ := u.siteAsk(p); w.Code != http.StatusBadRequest {
			t.Fatalf("observer %q: %d", p, w.Code)
		}
	}
	for i := 0; i < gateway.MaxQueued; i++ {
		if err := u.u.queue.EnqueueValue(updID(100+i), map[string]int{"n": i}, gateway.MaxQueued); err != nil {
			t.Fatal(err)
		}
	}
	w, _, _ := u.siteAsk(gwTestObserver)
	wantNotQueued(t, w, http.StatusServiceUnavailable, "the gateway is busy, please try again")
}

// The happy path queues exactly one request: the account's, marked
// SiteAdmin, for the Scout in upper case, through the source its live
// status came through, with the answer's id and the server's time. The
// Scout is nobody's, stored in lower case, with state "off".
func TestGatewayUpdateSiteAdmin_QueuesOneSiteAdminRequest(t *testing.T) {
	u := siteUpdEnv(t, func(c *gateway.Config) { c.Sources = append(c.Sources, "second") })
	nobodys := strings.Repeat("c7", 32)
	u.scout(nobodys, gateway.StateOff, true, u.clock.Add(-10*time.Second))
	u.setObserver(nobodys, gateway.StateOff, 1, "second", u.clock.Add(-10*time.Second))
	w, ref, id := u.siteAsk(strings.ToUpper(nobodys))
	if w.Code != http.StatusAccepted || ref.Reason != "" || !gateway.ValidCommandID(id) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	want := gateway.UpdateRequest{RequestID: id, CreatedAt: u.clock.UnixMilli(), AccountID: accAID, SiteAdmin: true,
		Observer: strings.ToUpper(nobodys), Source: "second"}
	if q := u.queuedUpdates(); len(q) != 1 || q[0] != want || q[0].Validate() != nil {
		t.Fatalf("queued %+v, want %+v", q, want)
	}
}

// The limit and the hold are the Scout's, whoever asked: an update the
// operator asked holds the Scout for a site admin and counts against its
// limit, and the other way round, as do another site admin's.
func TestGatewayUpdateSiteAdmin_SharesTheScoutsLimitWithTheOperator(t *testing.T) {
	for _, by := range []struct {
		name, account string
		siteAdmin     bool
	}{
		{"the operator", "", false},
		{"this site admin", accAID, true},
		{"another site admin", strings.Repeat("7b", 16), true},
	} {
		for _, st := range []struct {
			name   string
			row    func(now int64) updRow
			code   int
			reason string
		}{
			{"under way", func(now int64) updRow {
				return updRow{status: gateway.StatusPublished, created: now - 60, exp: now - 30, published: now - 60}
			}, http.StatusConflict, gateway.ReasonUpdateInProgress},
			{"started an hour ago", func(now int64) updRow {
				return updRow{status: gateway.StatusStarted, created: now - 3600, exp: now - 3570, published: now - 3600, result: now - 3590,
					started: now - 3590, outcome: gateway.OutcomeUpdated, outcomeAt: now - 2000}
			}, http.StatusTooManyRequests, gateway.ReasonUpdateLimit},
		} {
			u := siteUpdEnv(t, nil)
			row := st.row(u.clock.Unix())
			row.id, row.account, row.siteAdmin = updID(1), by.account, by.siteAdmin
			u.addRow(row)
			for door, ask := range map[string]func() (*httptest.ResponseRecorder, GatewayRefusal, string){
				"the operator's door": func() (*httptest.ResponseRecorder, GatewayRefusal, string) {
					return u.ask(gwTestObserver, accountAdminKey)
				},
				"the site admin's door": func() (*httptest.ResponseRecorder, GatewayRefusal, string) { return u.siteAsk(gwTestObserver) },
			} {
				w, ref, _ := ask()
				if w.Code != st.code || ref.Reason != st.reason {
					t.Fatalf("%s %s, %s: %d %s", by.name, st.name, door, w.Code, w.Body)
				}
			}
			if _, got := u.siteRead(gwTestObserver, ""); got.Scout == nil || got.Scout.Askable || got.Scout.Blocked != st.reason {
				t.Fatalf("%s %s, the read: %+v", by.name, st.name, got.Scout)
			}
			if n := len(u.queuedUpdates()); n != 0 {
				t.Fatalf("%s %s: %d queued", by.name, st.name, n)
			}
		}
	}
}

// The read answers what the node page needs of one Scout: the operator's
// row for it, update, state, build and last heard included, and whether
// the door would take it now, with the door's reason and, for the limit,
// when it may go again; never its source, which only the operator sees.
// An observer that is no Scout now (no downlink status, a stale one, or
// blacklisted) reads as scout null.
func TestGatewayUpdateSiteAdmin_ReadsOneScout(t *testing.T) {
	u := siteUpdEnv(t, nil)
	now := u.clock.Unix()
	u.heard(gwTestObserver, u.clock.Add(-5*time.Second))
	w, got := u.siteRead(strings.ToLower(gwTestObserver), "")
	heard := now - 5
	want := GatewayUpdateScoutView{ID: gwTestObserver, Name: "Bench", IATA: "XXX", State: gateway.StateOn, Update: true,
		Model: "Heltec V3", FirmwareVersion: "scout-1.4.0 (b120)", At: now - 30, HeardAt: &heard, Askable: true}
	if w.Code != http.StatusOK || !got.Ready || !got.Enabled || got.Reason != "" || got.Now != now ||
		got.PerScoutHours != 6 || got.ConfirmMinutes != 12 || got.NoNewVersionMinutes != 30 || got.Scout == nil {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if !reflect.DeepEqual(*got.Scout, want) {
		t.Fatalf("Scout\n%+v\nwant\n%+v", *got.Scout, want)
	}
	if body := w.Body.String(); strings.Contains(body, "source") || strings.Contains(body, gwTestSource) ||
		!strings.Contains(body, `"mine":null`) || strings.Contains(body, `"request"`) {
		t.Fatalf("body %s", body)
	}
	// Why not, as the door would say.
	u.setUpdate(gwTestObserver, 0)
	if _, got := u.siteRead(gwTestObserver, ""); got.Scout == nil || got.Scout.Askable || got.Scout.Update ||
		got.Scout.Blocked != gateway.ReasonObserverNoUpdate || got.Scout.NextAt != nil {
		t.Fatalf("no update: %+v", got.Scout)
	}
	u.setUpdate(gwTestObserver, 1)
	u.addRow(updRow{id: updID(1), status: gateway.StatusStarted, created: now - 7000, exp: now - 6970, published: now - 7000,
		result: now - 6990, started: now - 6990, outcome: gateway.OutcomeUpdated, outcomeAt: now - 6000})
	nextAt := now - 6990 + 6*3600
	if _, got := u.siteRead(gwTestObserver, ""); got.Scout == nil || got.Scout.Blocked != gateway.ReasonUpdateLimit ||
		got.Scout.NextAt == nil || *got.Scout.NextAt != nextAt {
		t.Fatalf("the limit: %+v", got.Scout)
	}
	u.setObserver(gwTestObserver, gateway.StateOn, 1, "public", u.clock.Add(-30*time.Second))
	if _, got := u.siteRead(gwTestObserver, ""); got.Scout == nil || got.Scout.Blocked != gwReasonObserver {
		t.Fatalf("another source: %+v", got.Scout)
	}
	// No Scout now.
	for name, setup := range map[string]func(u *updEnv){
		"no downlink status": func(u *updEnv) { u.srv.db.conn.Exec(`DELETE FROM observers WHERE id = ?`, gwTestObserver) },
		"a stale one": func(u *updEnv) {
			u.scout(gwTestObserver, gateway.StateOn, true, u.clock.Add(-u.g.limits.ObserverFresh-time.Second))
		},
		"blacklisted": func(u *updEnv) {
			u.g.blacklisted = func(id string) bool { return strings.EqualFold(id, gwTestObserver) }
		},
	} {
		u := siteUpdEnv(t, nil)
		setup(u)
		w, got := u.siteRead(gwTestObserver, "")
		if w.Code != http.StatusOK || got.Scout != nil || !strings.Contains(w.Body.String(), `"scout":null`) {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	// A path that is no key, and a request id that is no id.
	for _, q := range []string{"xyz", gwTestObserver[:62], gwTestObserver + "?request=xyz"} {
		if w := u.req("GET", "/api/gateway/update/"+q, "", withCookie(u.tok)); w.Code != http.StatusBadRequest {
			t.Fatalf("%q: %d", q, w.Code)
		}
	}
}

// A site admin reads what came of its own requests only: mine is its own
// newest update row for this Scout, never the operator's, another
// account's or one for another Scout; ?request= answers its own request's
// state (the queue's answer, pending while its file waits, then the row's
// once the queue's answer is pruned) and unknown for anyone else's, whatever
// the queue holds. The update log's who-asked fields are not served.
func TestGatewayUpdateSiteAdmin_ReadsOnlyItsOwnRequests(t *testing.T) {
	u := siteUpdEnv(t, nil)
	now := u.clock.Unix()
	other := strings.Repeat("7b", 16)
	elsewhereScout := strings.Repeat("C1", 32)
	own, ownOld, ownFailed, operator, others, elsewhere := updID(1), updID(2), updID(3), updID(4), updID(5), updID(6)
	u.addRow(updRow{id: ownOld, account: accAID, siteAdmin: true, status: gateway.StatusRefused, reason: gateway.ReasonUpdateLimit, created: now - 9000})
	u.addRow(updRow{id: ownFailed, account: accAID, siteAdmin: true, status: gateway.StatusPublishFailed, reason: "publish_timeout",
		created: now - 8000, exp: now - 7970})
	u.addRow(updRow{id: own, account: accAID, siteAdmin: true, status: gateway.StatusStarted, created: now - 600, exp: now - 570,
		published: now - 600, result: now - 590, started: now - 590, outcome: gateway.OutcomeUnconfirmed, outcomeAt: now - 60,
		before: "b120", after: "b121"})
	u.addRow(updRow{id: operator, status: gateway.StatusPublished, created: now - 30, exp: now, published: now - 30})
	u.addRow(updRow{id: others, account: other, siteAdmin: true, status: gateway.StatusRefused, reason: gateway.ReasonUpdateInProgress, created: now - 20})
	u.addRow(updRow{id: elsewhere, observer: elsewhereScout, account: accAID, siteAdmin: true, status: gateway.StatusRefused,
		reason: gateway.ReasonObserverNoUpdate, created: now - 10})
	w, got := u.siteRead(gwTestObserver, "")
	heard := now - 30
	started, published, result, outcomeAt := now-590, now-600, now-590, now-60
	want := GatewayUpdateResult{ID: own, CreatedAt: now - 600, Status: gateway.StatusStarted, PublishedAt: &published, ResultAt: &result,
		StartedAt: &started, Outcome: gateway.OutcomeUnconfirmed, OutcomeAt: &outcomeAt, FirmwareBefore: "b120", FirmwareAfter: "b121", HeardAt: &heard}
	if w.Code != http.StatusOK || got.Mine == nil || !reflect.DeepEqual(*got.Mine, want) {
		t.Fatalf("mine: %d %s", w.Code, w.Body)
	}
	body := w.Body.String()
	for _, s := range []string{ownOld, ownFailed, operator, others, elsewhere, other, accAID, `"askedBy"`, `"accountId"`, `"log"`, `"observer"`} {
		if strings.Contains(body, s) {
			t.Fatalf("the read has %s: %s", s, body)
		}
	}
	status := func(id string) GatewayUpdateRequestStatus {
		t.Helper()
		w, got := u.siteRead(gwTestObserver, "?request="+id)
		if w.Code != http.StatusOK || got.Request == nil {
			t.Fatalf("?request=%s: %d %s", id, w.Code, w.Body)
		}
		return *got.Request
	}
	unknown := func(id string) GatewayUpdateRequestStatus {
		return GatewayUpdateRequestStatus{ID: id, Status: gwRequestUnknown}
	}
	complete := func(id, st, reason string) {
		t.Helper()
		if err := u.u.queue.EnqueueValue(id, map[string]int{}, gateway.MaxQueued); err != nil {
			t.Fatal(err)
		}
		if err := u.u.queue.CompleteValue(id, gateway.QueueResult{RequestID: id, Status: st, Reason: reason}); err != nil {
			t.Fatal(err)
		}
	}
	// Anyone else's, answered or not: unknown.
	complete(operator, gateway.StatusPublished, "")
	complete(others, gateway.StatusRefused, gateway.ReasonUpdateInProgress)
	complete(elsewhere, gateway.StatusRefused, gateway.ReasonObserverNoUpdate)
	for _, id := range []string{operator, others, elsewhere, updID(99)} {
		if got := status(id); got != unknown(id) {
			t.Fatalf("%s: %+v", id, got)
		}
	}
	// Its own: the queue's answer, in either case of the id.
	complete(own, gateway.StatusPublished, "")
	if got := status(strings.ToUpper(own)); got != (GatewayUpdateRequestStatus{ID: own, Status: gateway.StatusPublished}) {
		t.Fatalf("own, answered: %+v", got)
	}
	// Its own, the queue's answer pruned: the row's.
	if got := status(ownOld); got != (GatewayUpdateRequestStatus{ID: ownOld, Status: gateway.StatusRefused, Reason: gateway.ReasonUpdateLimit}) {
		t.Fatalf("own, refused, pruned: %+v", got)
	}
	if got := status(ownFailed); got != (GatewayUpdateRequestStatus{ID: ownFailed, Status: gateway.StatusPublishFailed, Reason: "publish_timeout"}) {
		t.Fatalf("own, not published, pruned: %+v", got)
	}
	u.addRow(updRow{id: updID(7), account: accAID, siteAdmin: true, status: gateway.StatusDropped, reason: "up_to_date", created: now - 500,
		exp: now - 470, published: now - 500, result: now - 495})
	if got := status(updID(7)); got != (GatewayUpdateRequestStatus{ID: updID(7), Status: gateway.StatusPublished}) {
		t.Fatalf("own, answered by the Scout, pruned: %+v", got)
	}
	// Waiting in the queue: its own file is pending; the operator's,
	// another account's and its own for another Scout are not its.
	pending := func(id string, r gateway.UpdateRequest) {
		t.Helper()
		r.RequestID, r.CreatedAt, r.Source = id, u.clock.UnixMilli(), gwTestSource
		if r.Observer == "" {
			r.Observer = gwTestObserver
		}
		if err := gateway.EnqueueUpdate(u.u.queue, r); err != nil {
			t.Fatal(err)
		}
	}
	pending(updID(20), gateway.UpdateRequest{AccountID: accAID, SiteAdmin: true})
	pending(updID(21), gateway.UpdateRequest{Operator: true})
	pending(updID(22), gateway.UpdateRequest{AccountID: other, SiteAdmin: true})
	pending(updID(23), gateway.UpdateRequest{AccountID: accAID, SiteAdmin: true, Observer: elsewhereScout})
	if got := status(updID(20)); got != (GatewayUpdateRequestStatus{ID: updID(20), Status: gwRequestPending}) {
		t.Fatalf("own, pending: %+v", got)
	}
	for _, id := range []string{updID(21), updID(22), updID(23)} {
		if got := status(id); got != unknown(id) {
			t.Fatalf("pending, not its own %s: %+v", id, got)
		}
	}
	// With no row of its own for this Scout: mine is null.
	u.srv.db.conn.Exec(`DELETE FROM gateway_log WHERE account_id = ? AND observer = ?`, accAID, gwTestObserver)
	if w, got := u.siteRead(gwTestObserver, ""); got.Mine != nil || !strings.Contains(w.Body.String(), `"mine":null`) {
		t.Fatalf("no row of its own: %s", w.Body)
	}
}

// Nobody but the operator and a site admin reads a Scout's update: a
// signed-in owner of the Scout that is no site admin gets 403 with no
// trace of it, and its observer list and account answer never carry it.
func TestGatewayUpdateSiteAdmin_NoUpdateForAnyoneElse(t *testing.T) {
	u := newUpdEnv(t, nil) // the account owns gwTestObserver's node
	w := u.req("GET", "/api/gateway/update/"+gwTestObserver, "", withCookie(u.tok))
	if ref := updRefusalOf(t, w); w.Code != http.StatusForbidden || ref.Reason != gateway.ReasonNotSiteAdmin {
		t.Fatalf("an owner, no site admin: %d %s", w.Code, w.Body)
	}
	for _, s := range []string{`"update"`, `"askable"`, `"scout"`, "Heltec", "b120"} {
		if strings.Contains(w.Body.String(), s) {
			t.Fatalf("the refusal has %s: %s", s, w.Body)
		}
	}
	for _, p := range []string{"/api/gateway/observers", "/api/account"} {
		w := u.req("GET", p, "", withCookie(u.tok))
		if w.Code != http.StatusOK || strings.Contains(w.Body.String(), `"update"`) {
			t.Fatalf("%s: %d %s", p, w.Code, w.Body)
		}
	}
}

// A database from before the update migration: the door answers 503
// not_ready and queues nothing; the read answers ready false with no
// Scout and no row of its own, and its own waiting file still reads as
// pending. The reads behind it serve nothing, without an error.
func TestGatewayUpdateSiteAdmin_AnOlderDatabase(t *testing.T) {
	u := siteUpdEnv(t, nil)
	u.srv.db.hasGatewayUpdateFlag.v.Store(false)
	if w, ref, _ := u.siteAsk(gwTestObserver); w.Code != http.StatusServiceUnavailable || ref.Reason != gwReasonNotReady ||
		!strings.Contains(w.Body.String(), `"queued":false`) {
		t.Fatalf("door: %d %s", w.Code, w.Body)
	}
	if n := len(u.queuedUpdates()); n != 0 {
		t.Fatalf("%d requests queued", n)
	}
	w, got := u.siteRead(gwTestObserver, "")
	if w.Code != http.StatusOK || got.Ready || got.Enabled || got.Reason != gwReasonNotReady || got.Scout != nil || got.Mine != nil ||
		!strings.Contains(w.Body.String(), `"scout":null`) {
		t.Fatalf("read: %d %s", w.Code, w.Body)
	}
	if err := gateway.EnqueueUpdate(u.u.queue, gateway.UpdateRequest{RequestID: updID(30), CreatedAt: u.clock.UnixMilli(),
		AccountID: accAID, SiteAdmin: true, Observer: gwTestObserver, Source: gwTestSource}); err != nil {
		t.Fatal(err)
	}
	if _, got := u.siteRead(gwTestObserver, "?request="+updID(30)); got.Request == nil || got.Request.Status != gwRequestPending {
		t.Fatalf("its own waiting file: %+v", got.Request)
	}
	db := gwSchemaTestDB(t, func(rw *sql.DB) {
		if err := dbschema.EnsureGateway(rw); err != nil {
			t.Fatal(err)
		}
		if _, err := rw.Exec(`ALTER TABLE gateway_log DROP COLUMN outcome`); err != nil {
			t.Fatal(err)
		}
	})
	ctx := context.Background()
	if s, err := db.GatewayUpdateScout(ctx, gwTestObserver, 0); err != nil || s != nil {
		t.Fatalf("Scout %+v (%v)", s, err)
	}
	if r, err := db.GatewayUpdateOwnRow(ctx, gwTestObserver, accAID, ""); err != nil || r != nil {
		t.Fatalf("own row %+v (%v)", r, err)
	}
}

// The site admin's reads walk the partial index over the update rows, as
// the operator's do: they name the Scout.
func TestGatewayUpdateSiteAdmin_ReadsUseTheUpdateIndex(t *testing.T) {
	u := siteUpdEnv(t, nil)
	for name, args := range map[string][]interface{}{
		"newest own": {gwTestObserver, accAID, "", ""},
		"own, by id": {gwTestObserver, accAID, updID(1), updID(1)},
	} {
		rows, err := u.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+sqlGatewayUpdateOwn, args...)
		if err != nil {
			t.Fatal(err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		rows.Close()
		if p := strings.Join(plan, "; "); !strings.Contains(p, "idx_gateway_log_update (observer=?)") {
			t.Errorf("%s: plan %q", name, p)
		}
	}
}
