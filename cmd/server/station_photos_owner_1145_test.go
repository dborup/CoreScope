package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1145 — a permanent photo upload for signed-in owners, the read-only
// server side: POST /api/account/nodes/{pubkey}/photo is authorised by the
// account session and an active verified link, adds the photo to the
// node's station details in force with no upload window, and queues the
// same OpPhotoSubmit as the anonymous route (with the account and its
// session generation, which the ingestor checks again). Every refusal
// queues nothing and writes nothing. The anonymous claim-id route keeps
// its window.

func ownerPhotoPath(pk string) string { return "/api/account/nodes/" + pk + "/photo" }

// ownerPhotoEnv is stationEnv with photos on (the default) and the claim
// tables in place.
func ownerPhotoEnv(t *testing.T, mod func(*antennaclaim.Config)) (*acc1018Env, string) {
	t.Helper()
	e, tok := stationEnv(t, nil, detailsOn(mod))
	return e, tok
}

// ownerPhoto POSTs body as an owner's photo of pk, same-origin, with the
// session cookie when tok is not "".
func (e *acc1018Env) ownerPhoto(tok, pk, ct string, body []byte, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", ownerPhotoPath(pk), bytes.NewReader(body))
	r.Host = "scope.example"
	r.Header.Set("Origin", "https://scope.example")
	if ct != "" {
		r.Header.Set("Content-Type", ct)
	}
	if tok != "" {
		withCookie(tok)(r)
	}
	for _, m := range mod {
		m(r)
	}
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, r)
	e.now = e.now.Add(time.Millisecond)
	return w
}

// claimQueued is the antenna-claim queue's commands.
func (e *acc1018Env) claimQueued() []antennaclaim.Command {
	e.t.Helper()
	raw, err := e.srv.claims.queue.PendingValues()
	if err != nil {
		e.t.Fatal(err)
	}
	out := make([]antennaclaim.Command, 0, len(raw))
	for _, rc := range raw {
		var c antennaclaim.Command
		if err := json.Unmarshal(rc.Data, &c); err != nil {
			e.t.Fatal(err)
		}
		out = append(out, c)
	}
	return out
}

// station writes c as the ingestor would.
func (e *acc1018Env) station(c claimRow898) {
	e.t.Helper()
	insertClaimRow898(e.t, e.srv.db.conn, e.now, c)
	e.srv.claims.invalidateOwners()
}

// An owner with a verified link adds a photo to details proven 90 days ago:
// no recent claim is needed. The anonymous route refuses the same claim.
func TestOwnerPhoto1145_OwnerUploadsWithNoRecentClaim(t *testing.T) {
	e, tok := ownerPhotoEnv(t, nil)
	if !e.srv.claims.photos.enabled {
		t.Fatal("photos are off in the fixture")
	}
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	old := stationRow(photoClaim, hill)
	old.provenAt = e.now.Add(-90 * 24 * time.Hour).UnixMilli()
	e.station(old)
	jpg := encodeTestJPEG(t, quadImage(64, 48))

	anon := httptest.NewRequest("POST", "/api/antenna-claims/requests/"+photoClaim+"/photo", bytes.NewReader(jpg))
	anon.Header.Set("Content-Type", "image/jpeg")
	aw := httptest.NewRecorder()
	e.router.ServeHTTP(aw, anon)
	if aw.Code != http.StatusConflict {
		t.Fatalf("anonymous route outside the window: %d %s", aw.Code, aw.Body)
	}

	w := e.ownerPhoto(tok, hill, "image/jpeg", jpg)
	if w.Code != http.StatusAccepted {
		t.Fatalf("owner upload: %d %s", w.Code, w.Body)
	}
	var resp StationPhotoUploadResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || !antennaclaim.ValidPhotoID(resp.PhotoID) || resp.Status != antennaclaim.RequestQueued {
		t.Fatalf("response %s", w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	cmds := e.claimQueued()
	if len(cmds) != 1 {
		t.Fatalf("%d commands queued", len(cmds))
	}
	c := cmds[0]
	if c.Op != antennaclaim.OpPhotoSubmit || c.PhotoID != resp.PhotoID || c.ClaimID != photoClaim ||
		c.AccountID != accAID || c.AccountGen != 1 || c.Validate() != nil {
		t.Fatalf("command %+v", c)
	}
	if files := treeFiles(t, e.srv.claims.photos.root); len(files) != 2 {
		t.Fatalf("inbox files: %v", files)
	}
	// The status route the uploader polls takes the photo id as for any
	// upload.
	if w := e.req("GET", "/api/antenna-claims/photos/"+resp.PhotoID, ""); w.Code != http.StatusOK {
		t.Fatalf("status: %d %s", w.Code, w.Body)
	}
}

// The command carries the session's generation, not a constant: an owner
// who once signed out everywhere (or removed a companion) signs in at a
// later generation, and the ingestor refuses any other (review PR#1148 F2;
// cmd/ingestor TestPhotoOwner1145_LaterGeneration takes the other half).
func TestOwnerPhoto1145_CarriesTheSessionGeneration(t *testing.T) {
	e, _ := ownerPhotoEnv(t, nil)
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	e.station(stationRow(photoClaim, hill))
	// Two sign-outs everywhere later (as the ingestor applies them), the
	// owner signs in again: the new session is at generation 3.
	if _, err := e.srv.db.conn.Exec(`UPDATE accounts SET session_gen = 3 WHERE account_id = ?`, accAID); err != nil {
		t.Fatal(err)
	}
	e.proven("e000000000000002", pk789("a"), e.now)
	w := e.redeem("e000000000000002", accSecret)
	c := sessionCookie(w)
	if w.Code != http.StatusOK || c == nil || c.Value == "" {
		t.Fatalf("redeem at generation 3: %d %s", w.Code, w.Body)
	}
	if w := e.ownerPhoto(c.Value, hill, "image/jpeg", encodeTestJPEG(t, quadImage(64, 48))); w.Code != http.StatusAccepted {
		t.Fatalf("owner upload: %d %s", w.Code, w.Body)
	}
	cmds := e.claimQueued()
	if len(cmds) != 1 || cmds[0].AccountID != accAID || cmds[0].AccountGen != 3 || cmds[0].Validate() != nil {
		t.Fatalf("queued %+v, want account %s at generation 3", cmds, accAID)
	}
}

// The photo goes to the details in force, not to a newer row that does not
// carry them (one the administrator rejected; a newer one still waiting
// blocks the upload, TestOwnerPhoto1145_HeldEditBlocks) or an older one
// they replaced.
func TestOwnerPhoto1145_TakesTheDetailsInForce(t *testing.T) {
	e, tok := ownerPhotoEnv(t, nil)
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
	replaced := stationRow("b000000000000001", hill)
	replaced.dIn, replaced.provenAt = false, e.now.Add(-3*time.Hour).UnixMilli()
	e.station(replaced)
	inForce := stationRow("b000000000000002", hill)
	inForce.provenAt = e.now.Add(-2 * time.Hour).UnixMilli()
	e.station(inForce)
	rejected := stationRow("b000000000000003", hill)
	rejected.status, rejected.dIn, rejected.provenAt = antennaclaim.StatusRejected, false, e.now.Add(-time.Hour).UnixMilli()
	e.station(rejected)
	if w := e.ownerPhoto(tok, hill, "image/jpeg", encodeTestJPEG(t, quadImage(64, 48))); w.Code != http.StatusAccepted {
		t.Fatalf("owner upload: %d %s", w.Code, w.Body)
	}
	if c := e.claimQueued(); len(c) != 1 || c[0].ClaimID != inForce.id {
		t.Fatalf("queued %+v, want claim %s", c, inForce.id)
	}
}

// Every refusal: signed out and non-owners 403 (a self-reported link
// included), cross-site 403, a hidden, unknown or unplaced node the claim's
// 404, no station details in force 409, photos or accounts off 403. None
// queues a command or writes a file.
func TestOwnerPhoto1145_Refusals(t *testing.T) {
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	mine, theirs, self, hidden, nopos, bare, heightOnly, pending, ghost :=
		pk789("1"), pk789("2"), pk789("3"), pk789("4"), pk789("5"), pk789("6"), pk789("7"), pk789("8"), pk789("9")
	no := false
	for name, tc := range map[string]struct {
		mod    func(*antennaclaim.Config)
		accOff bool
		pk     string
		tok    bool
		req    func(*http.Request)
		want   int
	}{
		"signed out":                       {pk: mine, want: http.StatusForbidden},
		"cross-site":                       {pk: mine, tok: true, req: func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }, want: http.StatusForbidden},
		"cross-site fetch metadata":        {pk: mine, tok: true, req: func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, want: http.StatusForbidden},
		"another owner's node":             {pk: theirs, tok: true, want: http.StatusForbidden},
		"self-reported link":               {pk: self, tok: true, want: http.StatusForbidden},
		"forged session":                   {pk: mine, req: withCookie("forged.token"), want: http.StatusForbidden},
		"hidden node":                      {pk: hidden, tok: true, want: http.StatusNotFound},
		"node without a position":          {pk: nopos, tok: true, want: http.StatusNotFound},
		"linked node the server lacks":     {pk: ghost, tok: true, want: http.StatusNotFound},
		"no station details":               {pk: bare, tok: true, want: http.StatusConflict},
		"height only":                      {pk: heightOnly, tok: true, want: http.StatusConflict},
		"details proven, not yet in force": {pk: pending, tok: true, want: http.StatusConflict},
		"photos off": {pk: mine, tok: true, want: http.StatusForbidden,
			mod: func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} }},
		"accounts off":     {pk: mine, tok: true, accOff: true, want: http.StatusForbidden},
		"invalid key":      {pk: "zz", tok: true, want: http.StatusBadRequest},
		"wrong media type": {pk: mine, tok: true, req: func(r *http.Request) { r.Header.Set("Content-Type", "image/gif") }, want: http.StatusUnsupportedMediaType},
		"too large": {pk: mine, tok: true, req: func(r *http.Request) { r.ContentLength = 8<<20 + 1 },
			want: http.StatusRequestEntityTooLarge},
	} {
		t.Run(name, func(t *testing.T) {
			e, tok := ownerPhotoEnv(t, tc.mod)
			for _, n := range []struct {
				pk, name string
				pos      bool
			}{{mine, "Mine", true}, {theirs, "Theirs", true}, {self, "Self", true}, {hidden, "Hidden", true}, {nopos, "Nowhere", false},
				{bare, "Bare", true}, {heightOnly, "Tall", true}, {pending, "Waiting", true}} {
				e.addPlacedNode(n.pk, n.name, n.pos)
			}
			for i, pk := range []string{mine, hidden, nopos, bare, heightOnly, pending, ghost} {
				e.linkFixture(lnkID(i+1), accAID, pk, account.TierVerified, e.now)
			}
			e.linkFixture(lnkID(20), accAID, self, account.TierSelfReported, e.now)
			for i, pk := range []string{mine, theirs, self, hidden, nopos, ghost} {
				e.station(stationRow("c00000000000000"+string(rune('1'+i)), pk))
			}
			h := 10.0
			e.station(claimRow898{id: "d000000000000001", pk: heightOnly, status: antennaclaim.StatusApproved, heightM: &h, heightOp: "set", hIn: true, lat: est789Lat, lon: est789Lon})
			p := stationRow("d000000000000002", pending)
			p.status, p.dIn = antennaclaim.StatusProven, false
			e.station(p)
			e.srv.cfg.SetNodeBlacklist([]string{hidden})
			if tc.accOff {
				e.svc.enabled = false
			}
			token := ""
			if tc.tok {
				token = tok
			}
			var mods []func(*http.Request)
			if tc.req != nil {
				mods = append(mods, tc.req)
			}
			w := e.ownerPhoto(token, tc.pk, "image/jpeg", jpg, mods...)
			if w.Code != tc.want {
				t.Fatalf("status %d (%s), want %d", w.Code, w.Body, tc.want)
			}
			if n := len(e.claimQueued()); n != 0 {
				t.Fatalf("%d commands queued", n)
			}
			if root := e.srv.claims.photos.root; root != "" {
				if files := treeFiles(t, root); len(files) != 0 {
					t.Fatalf("files written: %v", files)
				}
			}
		})
	}
}

// The signed-out and non-owner 403s say the same and do not depend on the
// node: they tell nothing about a node the caller does not own.
func TestOwnerPhoto1145_Forbidden403sAlike(t *testing.T) {
	e, tok := ownerPhotoEnv(t, nil)
	theirs, hidden := pk789("2"), pk789("4")
	e.addPlacedNode(theirs, "Theirs", true)
	e.addPlacedNode(hidden, "Hidden", true)
	e.srv.cfg.SetNodeBlacklist([]string{hidden})
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	want := e.ownerPhoto(tok, theirs, "image/jpeg", jpg)
	for name, w := range map[string]*httptest.ResponseRecorder{
		"hidden, not owned":  e.ownerPhoto(tok, hidden, "image/jpeg", jpg),
		"unknown, not owned": e.ownerPhoto(tok, pk789("9"), "image/jpeg", jpg),
		"signed out":         e.ownerPhoto("", theirs, "image/jpeg", jpg),
	} {
		if w.Code != http.StatusForbidden || w.Body.String() != want.Body.String() {
			t.Errorf("%s: %d %s, want %d %s", name, w.Code, w.Body, want.Code, want.Body)
		}
	}
}

// The per-IP upload budget is the anonymous route's, shared by both routes;
// a refusal before the decode costs nothing.
func TestOwnerPhoto1145_RateLimitStillApplies(t *testing.T) {
	e, tok := ownerPhotoEnv(t, func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{UploadsPerHourPerIP: 2} })
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now)
	e.station(stationRow(photoClaim, hill))
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	if w := e.ownerPhoto(tok, hill, "image/png", jpg); w.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("png declared, jpeg sent: %d", w.Code)
	}
	for i, want := range []int{http.StatusAccepted, http.StatusAccepted, http.StatusTooManyRequests} {
		w := e.ownerPhoto(tok, hill, "image/jpeg", jpg)
		if w.Code != want {
			t.Fatalf("upload %d: %d %s, want %d", i+1, w.Code, w.Body, want)
		}
		if want == http.StatusTooManyRequests && w.Header().Get("Retry-After") == "" {
			t.Fatal("429 without Retry-After")
		}
	}
	// The anonymous route draws on the same budget.
	anon := httptest.NewRequest("POST", "/api/antenna-claims/requests/"+photoClaim+"/photo", bytes.NewReader(jpg))
	anon.Header.Set("Content-Type", "image/jpeg")
	aw := httptest.NewRecorder()
	e.router.ServeHTTP(aw, anon)
	if aw.Code != http.StatusTooManyRequests {
		t.Fatalf("anonymous after the owner's budget: %d", aw.Code)
	}
}

// heldEdit writes an owner's link edit as the ingestor stores one under
// probation or an open objection: proven, flagged, nothing in force.
// detailsOp is "set", "clear" or "" (a height-only edit).
func (e *acc1018Env) heldEdit(id, pk, aid, link, detailsOp, status string) {
	e.t.Helper()
	ms := e.now.UnixMilli()
	var typ interface{}
	if detailsOp == "set" {
		typ = "yagi"
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, height_m, height_op, details_op, antenna_type,
		code, status, created_at, expires_at, proven_at, proof_lat, proof_lon, needs_review, via, account_id, link_id)
		VALUES (?, ?, 12, 'set', ?, ?, '', ?, ?, ?, ?, ?, ?, 1, 'link', ?, ?)`,
		id, pk, nullIfEmpty(detailsOp), typ, status, ms, ms, ms, est789Lat, est789Lon, aid, link); err != nil {
		e.t.Fatal(err)
	}
}

// Review PR#1148 G1: while a claim that sets or clears the node's details
// waits for the administrator, the owner route refuses with 409 and its
// own words, also when no details are in force yet (not "save station
// details first"): approving that claim would replace the details in force
// and delete a photo added to them. Whoever made it (owner decisions): this
// owner's or a co-owner's link edit under probation or an objection
// (2026-12-04), or an advert claim (2026-12-05). A height-only claim
// waiting, or one the administrator already decided, blocks nothing.
// cmd/ingestor TestPhotoOwner1145_HeldEditBlocks and
// TestPhotoOwner1145_HeldAdvertClaimBlocks check the same rule on the
// writer side.
func TestOwnerPhoto1145_HeldEditBlocks(t *testing.T) {
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	for name, tc := range map[string]struct {
		inForce   bool
		coOwner   bool
		advert    bool
		detailsOp string
		status    string
		want      int
		msg       string
	}{
		"a co-owner's held details":          {inForce: true, coOwner: true, detailsOp: "set", status: antennaclaim.StatusProven, want: http.StatusConflict, msg: antennaclaim.OwnerPhotoHeldRefusal},
		"a co-owner's held removal":          {inForce: true, coOwner: true, detailsOp: "clear", status: antennaclaim.StatusProven, want: http.StatusConflict, msg: antennaclaim.OwnerPhotoHeldRefusal},
		"a held advert claim with details":   {inForce: true, advert: true, detailsOp: "set", status: antennaclaim.StatusProven, want: http.StatusConflict, msg: antennaclaim.OwnerPhotoHeldRefusal},
		"a held advert claim, none in force": {advert: true, detailsOp: "set", status: antennaclaim.StatusProven, want: http.StatusConflict, msg: antennaclaim.OwnerPhotoHeldRefusal},
		"a held advert claim, height only":   {inForce: true, advert: true, status: antennaclaim.StatusProven, want: http.StatusAccepted},
		"an advert claim rejected":           {inForce: true, advert: true, detailsOp: "set", status: antennaclaim.StatusRejected, want: http.StatusAccepted},
		"held details, old details in force": {inForce: true, detailsOp: "set", status: antennaclaim.StatusProven, want: http.StatusConflict, msg: antennaclaim.OwnerPhotoHeldRefusal},
		"held removal of the details":        {inForce: true, detailsOp: "clear", status: antennaclaim.StatusProven, want: http.StatusConflict, msg: antennaclaim.OwnerPhotoHeldRefusal},
		"held details, none in force yet":    {detailsOp: "set", status: antennaclaim.StatusProven, want: http.StatusConflict, msg: antennaclaim.OwnerPhotoHeldRefusal},
		"held height only":                   {inForce: true, status: antennaclaim.StatusProven, want: http.StatusAccepted},
		"held edit rejected":                 {inForce: true, detailsOp: "set", status: antennaclaim.StatusRejected, want: http.StatusAccepted},
		"no held edit, none in force":        {want: http.StatusConflict, msg: errOwnerPhotoNoDetails},
	} {
		t.Run(name, func(t *testing.T) {
			e, tok := ownerPhotoEnv(t, nil)
			hill := pk789("1")
			e.addPlacedNode(hill, "Hilltop", true)
			e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
			if tc.inForce {
				old := stationRow(photoClaim, hill)
				old.provenAt = e.now.Add(-30 * 24 * time.Hour).UnixMilli()
				e.station(old)
			}
			switch {
			case tc.advert:
				// An anonymous advert claim as the ingestor stores one
				// waiting for review: no via, account or link.
				h := 12.0
				c := claimRow898{id: "e000000000000001", pk: hill, status: tc.status, heightM: &h, heightOp: "set", lat: est789Lat, lon: est789Lon}
				if tc.detailsOp != "" {
					c = stationRow("e000000000000001", hill)
					c.status, c.dIn = tc.status, false
				}
				e.station(c)
			case tc.status != "":
				aid, link := accAID, lnkID(1)
				if tc.coOwner {
					aid, link = accOtherAID, lnkID(2)
					e.linkFixture(link, aid, hill, account.TierVerified, e.now.Add(-time.Minute))
				}
				e.heldEdit("e000000000000001", hill, aid, link, tc.detailsOp, tc.status)
			}
			w := e.ownerPhoto(tok, hill, "image/jpeg", jpg)
			if w.Code != tc.want {
				t.Fatalf("status %d (%s), want %d", w.Code, w.Body, tc.want)
			}
			// It names no other owner.
			for _, leak := range []string{accOtherAID, lnkID(2), "e000000000000001", "Co-owner"} {
				if strings.Contains(w.Body.String(), leak) {
					t.Fatalf("answer carries %q: %s", leak, w.Body)
				}
			}
			if tc.msg != "" && !strings.Contains(w.Body.String(), tc.msg) {
				t.Fatalf("body %s, want %q", w.Body, tc.msg)
			}
			queued := e.claimQueued()
			if tc.want != http.StatusAccepted {
				if len(queued) != 0 {
					t.Fatalf("%d commands queued", len(queued))
				}
				if files := treeFiles(t, e.srv.claims.photos.root); len(files) != 0 {
					t.Fatalf("files written: %v", files)
				}
			} else if len(queued) != 1 || queued[0].ClaimID != photoClaim {
				t.Fatalf("queued %+v", queued)
			}
		})
	}
}

// The change log gives the owner the request id of their own details edit
// that waits for review (the claim-id photo route takes it, so the node
// page can offer that upload after a reload; review PR#1148 G1), and no
// other entry's: not a co-owner's held edit, nor an edit already decided,
// nor a held height-only edit.
func TestOwnerPhoto1145_HistoryGivesTheHeldEditsID(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-2*time.Hour))
	e.linkFixture(lnkID(2), accOtherAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	e.heldEdit("e000000000000001", hill, accAID, lnkID(1), "set", antennaclaim.StatusApproved)
	e.now = e.now.Add(time.Second)
	e.heldEdit("e000000000000002", hill, accOtherAID, lnkID(2), "set", antennaclaim.StatusProven)
	e.now = e.now.Add(time.Second)
	e.heldEdit("e000000000000003", hill, accAID, lnkID(1), "", antennaclaim.StatusProven)
	e.now = e.now.Add(time.Second)
	e.heldEdit("e000000000000004", hill, accAID, lnkID(1), "set", antennaclaim.StatusProven)
	h := e.history(tok, hill)
	ids := []string{}
	for _, x := range h.Entries {
		ids = append(ids, x.RequestID)
	}
	if want := []string{"e000000000000004", "", "", ""}; !reflect.DeepEqual(ids, want) {
		t.Fatalf("request ids %q, want %q", ids, want)
	}
	w := e.req("GET", historyPath(hill), "", withCookie(tok))
	for _, other := range []string{"e000000000000001", "e000000000000002", "e000000000000003"} {
		if strings.Contains(w.Body.String(), other) {
			t.Fatalf("history carries %s: %s", other, w.Body)
		}
	}
}
