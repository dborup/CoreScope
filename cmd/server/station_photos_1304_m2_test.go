package main

// #1304 M2 — the owner and administrator photo API, the read-only server
// side. A verified owner lists the node's photos (pending ones included)
// and their own thumbnails, reorders the approved photos, flags a pending
// photo "make primary when approved", removes a photo, and uploads with
// ?primary=1; the administrator approves every pending photo of one node.
// Every write queues one claim-queue command (no SQLite write, #1283), is
// same-origin and is charged to the account write windows. A self-reported
// owner gets 403 (Q6); a node the account is not linked to, and a hidden
// node, answer 404; signed out answers 401. Pending photos never reach a
// public response, and the public /station shape is unchanged.

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

const (
	m2PhotoA = "a1a1a1a1a1a1a1a1" // approved, first approved
	m2PhotoB = "b2b2b2b2b2b2b2b2" // approved, made primary
	m2PhotoC = "c3c3c3c3c3c3c3c3" // pending, flagged primary-on-approve
	m2PhotoD = "d4d4d4d4d4d4d4d4" // another node's approved photo
	m2PhotoE = "e5e5e5e5e5e5e5e5" // another node's pending photo
)

// storeTestPhoto writes a photo's two files under root and its row as the
// ingestor leaves them (test fixture: the server never writes the table);
// an approved photo goes last in its node's order.
func storeTestPhoto(t *testing.T, db *sql.DB, root string, now time.Time, id, claimID, pk, status string) (full, thumb []byte) {
	t.Helper()
	full, thumb = encodeTestJPEG(t, quadImage(160, 120)), encodeTestJPEG(t, quadImage(48, 36))
	dir := filepath.Join(root, id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, antennaclaim.PhotoFullName), full, 0o600)
	os.WriteFile(filepath.Join(dir, antennaclaim.PhotoThumbName), thumb, 0o600)
	var reviewed interface{}
	if status == antennaclaim.PhotoApproved {
		reviewed = now.UnixMilli()
	}
	sha := strings.Repeat("a", 64)
	if _, err := db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at, position)
		VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, 160, 120, ?7, ?8, CASE WHEN ?4 = 'approved'
			THEN COALESCE((SELECT MAX(position) + 1 FROM node_claim_photos WHERE pubkey = ?3 AND status = 'approved'), 0) ELSE 0 END)`,
		id, claimID, pk, status, sha, len(full)+len(thumb), now.UnixMilli(), reviewed); err != nil {
		t.Fatal(err)
	}
	return full, thumb
}

// photoMgmtEnv is the owner env with photos on: node mine (verified link, details
// in force) holds approved A then B (B made primary) and pending C
// (flagged); node theirs (no link) holds approved D and pending E.
type photoMgmtEnv struct {
	*acc1018Env
	tok           string
	mine, theirs  string
	thumbC, fullC []byte
}

func newPhotoMgmtEnv(t *testing.T, mod func(*antennaclaim.Config)) *photoMgmtEnv {
	t.Helper()
	e, tok := ownerPhotoEnv(t, mod)
	m := &photoMgmtEnv{acc1018Env: e, tok: tok, mine: pk789("1"), theirs: pk789("2")}
	e.addPlacedNode(m.mine, "Mine", true)
	e.addPlacedNode(m.theirs, "Theirs", true)
	// Where stationRow proves the details, so /station is not stale.
	if _, err := e.srv.db.conn.Exec(`UPDATE nodes SET lat = ?, lon = ? WHERE public_key IN (?, ?)`, est789Lat, est789Lon, m.mine, m.theirs); err != nil {
		t.Fatal(err)
	}
	e.srv.store.InvalidateNodeCache()
	e.linkFixture(lnkID(1), accAID, m.mine, account.TierVerified, e.now.Add(-time.Hour))
	e.station(stationRow("c000000000000001", m.mine))
	e.station(stationRow("c000000000000002", m.theirs))
	m.store(m2PhotoA, "c000000000000001", m.mine, antennaclaim.PhotoApproved)
	m.store(m2PhotoB, "c000000000000001", m.mine, antennaclaim.PhotoApproved)
	m.fullC, m.thumbC = m.store(m2PhotoC, "c000000000000001", m.mine, antennaclaim.PhotoPending)
	m.store(m2PhotoD, "c000000000000002", m.theirs, antennaclaim.PhotoApproved)
	m.store(m2PhotoE, "c000000000000002", m.theirs, antennaclaim.PhotoPending)
	m.exec(`UPDATE node_claim_photos SET position = -1 WHERE photo_id = ?`, m2PhotoB)
	m.exec(`UPDATE node_claim_photos SET primary_on_approve = 1 WHERE photo_id = ?`, m2PhotoC)
	return m
}

func (m *photoMgmtEnv) store(id, claimID, pk, status string) (full, thumb []byte) {
	m.t.Helper()
	full, thumb = storeTestPhoto(m.t, m.srv.db.conn, m.srv.claims.photos.root, m.now, id, claimID, pk, status)
	m.now = m.now.Add(time.Minute)
	m.srv.claims.invalidateOwners()
	return full, thumb
}

func (m *photoMgmtEnv) exec(q string, args ...interface{}) {
	m.t.Helper()
	if _, err := m.srv.db.conn.Exec(q, args...); err != nil {
		m.t.Fatal(err)
	}
	m.srv.claims.invalidateOwners()
}

func ownerPhotosPath(pk string) string { return "/api/account/nodes/" + pk + "/photos" }

func adminKey(r *http.Request) { r.Header.Set("X-API-Key", accountAdminKey) }

// m2Route is one of the owner routes, aimed at node pk.
type m2Route struct {
	method, path, body string
	ok                 int
	write              bool
}

func m2Routes(pk, approved1, approved2, pending string) map[string]m2Route {
	p := ownerPhotosPath(pk)
	return map[string]m2Route{
		"list":    {"GET", p, "", http.StatusOK, false},
		"image":   {"GET", p + "/" + pending + ".jpg?size=thumb", "", http.StatusOK, false},
		"order":   {"POST", p + "/order", `{"order":["` + approved1 + `","` + approved2 + `"]}`, http.StatusAccepted, true},
		"primary": {"POST", p + "/" + pending + "/primary-on-approve", `{"on":true}`, http.StatusAccepted, true},
		"remove":  {"DELETE", p + "/" + pending, "", http.StatusAccepted, true},
	}
}

// GET …/photos: every photo of the node, the approved ones in the owner's
// order (the first is the primary) then the pending ones in upload order,
// with the per-node caps; one node only.
func TestOwnerPhotos1304M2_List(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	w := m.req("GET", ownerPhotosPath(m.mine), "", withCookie(m.tok))
	if w.Code != http.StatusOK {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	var got AccountNodePhotosResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.MaxPendingPerNode != antennaclaim.DefaultPhotoMaxPendingPerNode || got.MaxApprovedPerNode != antennaclaim.DefaultPhotoMaxApprovedPerNode {
		t.Fatalf("caps %d/%d", got.MaxPendingPerNode, got.MaxApprovedPerNode)
	}
	var ids []string
	for _, p := range got.Photos {
		ids = append(ids, p.ID)
	}
	if strings.Join(ids, ",") != m2PhotoB+","+m2PhotoA+","+m2PhotoC {
		t.Fatalf("photos %v", ids)
	}
	b, a, c := got.Photos[0], got.Photos[1], got.Photos[2]
	if b.Status != antennaclaim.PhotoApproved || !b.Primary || b.Position != -1 || b.ApprovedAt == nil || b.PrimaryOnApprove {
		t.Fatalf("B %+v", b)
	}
	if a.Status != antennaclaim.PhotoApproved || a.Primary || a.Position != 0 || a.ApprovedAt == nil {
		t.Fatalf("A %+v", a)
	}
	if c.Status != antennaclaim.PhotoPending || c.Primary || !c.PrimaryOnApprove || c.ApprovedAt != nil || c.CreatedAt == 0 {
		t.Fatalf("C %+v", c)
	}
	// The JSON shape (AGENTS rule 4): exactly these keys.
	var raw struct {
		Photos []map[string]json.RawMessage `json:"photos"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	for i, want := range [][]string{
		{"approvedAt", "createdAt", "id", "position", "primary", "status"},
		{"approvedAt", "createdAt", "id", "position", "status"},
		{"createdAt", "id", "position", "primaryOnApprove", "status"},
	} {
		var keys []string
		for k := range raw.Photos[i] {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if !reflect.DeepEqual(keys, want) {
			t.Errorf("photo %d keys %v, want %v", i, keys, want)
		}
	}
	var top map[string]json.RawMessage
	json.Unmarshal(w.Body.Bytes(), &top)
	if len(top) != 3 || top["maxPendingPerNode"] == nil || top["maxApprovedPerNode"] == nil {
		t.Fatalf("top-level keys: %s", w.Body)
	}
	if strings.Contains(w.Body.String(), m2PhotoD) || strings.Contains(w.Body.String(), m2PhotoE) {
		t.Fatalf("another node's photo listed: %s", w.Body)
	}
	// The operator's caps.
	m2 := newPhotoMgmtEnv(t, func(c *antennaclaim.Config) {
		c.Photos = &antennaclaim.PhotoConfig{MaxPendingPerNode: 2, MaxApprovedPerNode: 4}
	})
	w = m2.req("GET", ownerPhotosPath(m2.mine), "", withCookie(m2.tok))
	json.Unmarshal(w.Body.Bytes(), &got)
	if got.MaxPendingPerNode != 2 || got.MaxApprovedPerNode != 4 {
		t.Fatalf("operator caps %d/%d", got.MaxPendingPerNode, got.MaxApprovedPerNode)
	}
}

// Who may use the owner routes: signed out 401; another signed-in account
// (no link), a node the owner is not linked to and a hidden node the
// owner is linked to 404; a self-reported owner 403 (Q6); photos or
// accounts off 403, except that an owner can remove a photo with photos
// off; a cross-site write 403. None of them queues anything.
func TestOwnerPhotos1304M2_Auth(t *testing.T) {
	no := false
	for name, tc := range map[string]struct {
		mod    func(*antennaclaim.Config)
		setup  func(m *photoMgmtEnv) (tok, pk string)
		req    func(*http.Request)
		writes bool // only the writes are checked
		want   int
	}{
		"owner": {setup: func(m *photoMgmtEnv) (string, string) { return m.tok, m.mine }, want: 0},
		"signed out": {setup: func(m *photoMgmtEnv) (string, string) { return "", m.mine },
			want: http.StatusUnauthorized},
		"another signed-in account": {setup: func(m *photoMgmtEnv) (string, string) {
			return m.signedInAs(pk789("b"), accOtherAID, "e000000000000009"), m.mine
		}, want: http.StatusNotFound},
		"a node the owner is not linked to": {setup: func(m *photoMgmtEnv) (string, string) { return m.tok, m.theirs },
			want: http.StatusNotFound},
		"self-reported owner": {setup: func(m *photoMgmtEnv) (string, string) {
			m.linkFixture(lnkID(2), accAID, m.theirs, account.TierSelfReported, m.now)
			return m.tok, m.theirs
		}, want: http.StatusForbidden},
		"hidden node": {setup: func(m *photoMgmtEnv) (string, string) {
			m.srv.cfg.SetNodeBlacklist([]string{m.mine})
			return m.tok, m.mine
		}, want: http.StatusNotFound},
		"photos off": {mod: func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} },
			setup: func(m *photoMgmtEnv) (string, string) { return m.tok, m.mine }, want: http.StatusForbidden},
		"accounts off": {setup: func(m *photoMgmtEnv) (string, string) {
			m.svc.enabled = false
			return m.tok, m.mine
		}, want: http.StatusForbidden},
		"cross-site": {setup: func(m *photoMgmtEnv) (string, string) { return m.tok, m.mine },
			req: func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }, writes: true, want: http.StatusForbidden},
		"cross-site fetch metadata": {setup: func(m *photoMgmtEnv) (string, string) { return m.tok, m.mine },
			req: func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, writes: true, want: http.StatusForbidden},
	} {
		for route := range m2Routes(pk789("1"), "", "", "") {
			t.Run(name+"/"+route, func(t *testing.T) {
				m := newPhotoMgmtEnv(t, tc.mod)
				tok, pk := tc.setup(m)
				ids := map[string][3]string{m.mine: {m2PhotoB, m2PhotoA, m2PhotoC}, m.theirs: {m2PhotoD, m2PhotoD, m2PhotoE}}[pk]
				rt := m2Routes(pk, ids[0], ids[1], ids[2])[route]
				if pk == m.theirs && route == "order" {
					rt.body = `{"order":["` + m2PhotoD + `"]}`
				}
				if tc.writes && !rt.write {
					t.Skip("a read")
				}
				mods := []func(*http.Request){}
				if tok != "" {
					mods = append(mods, withCookie(tok))
				}
				if tc.req != nil {
					mods = append(mods, tc.req)
				}
				w := m.req(rt.method, rt.path, rt.body, mods...)
				want := tc.want
				// With photos off an owner can still take a photo down, as
				// an administrator can reject one (the ingestor's remove
				// works while photos are off).
				if want == 0 || (name == "photos off" && route == "remove") {
					want = rt.ok
				}
				if w.Code != want {
					t.Fatalf("%s %s: %d %s, want %d", rt.method, rt.path, w.Code, w.Body, want)
				}
				if want != rt.ok && len(m.claimQueued()) != 0 {
					t.Fatalf("a refusal queued %+v", m.claimQueued())
				}
			})
		}
	}
}

// Order: the approved set in the new order is queued for the ingestor with
// the account and its session generation; a set that is not the node's
// approved photos is 409; a malformed body is 400. Nothing is written.
func TestOwnerPhotos1304M2_Order(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	path := ownerPhotosPath(m.mine) + "/order"
	w := m.req("POST", path, `{"order":["`+m2PhotoA+`","`+m2PhotoB+`"]}`, withCookie(m.tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("order: %d %s", w.Code, w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	var acc AntennaClaimAcceptedResponse
	if err := json.Unmarshal(w.Body.Bytes(), &acc); err != nil || acc.RequestID == "" {
		t.Fatalf("body %s", w.Body)
	}
	cmds := m.claimQueued()
	if len(cmds) != 1 {
		t.Fatalf("queued %+v", cmds)
	}
	c := cmds[0]
	if c.Op != antennaclaim.OpPhotoOrder || c.RequestID != acc.RequestID || c.PubKey != m.mine || strings.Join(c.PhotoIDs, ",") != m2PhotoA+","+m2PhotoB ||
		c.AccountID != accAID || c.AccountGen != 1 || c.Validate() != nil {
		t.Fatalf("command %+v", c)
	}
	for name, tc := range map[string]struct {
		body string
		want int
	}{
		"missing one":           {`{"order":["` + m2PhotoA + `"]}`, http.StatusConflict},
		"with a pending":        {`{"order":["` + m2PhotoA + `","` + m2PhotoB + `","` + m2PhotoC + `"]}`, http.StatusConflict},
		"with another node's":   {`{"order":["` + m2PhotoA + `","` + m2PhotoD + `"]}`, http.StatusConflict},
		"repeated":              {`{"order":["` + m2PhotoA + `","` + m2PhotoA + `"]}`, http.StatusBadRequest},
		"bad id":                {`{"order":["` + m2PhotoA + `","../../x"]}`, http.StatusBadRequest},
		"empty":                 {`{"order":[]}`, http.StatusBadRequest},
		"no order":              {`{}`, http.StatusBadRequest},
		"another field":         {`{"order":["` + m2PhotoA + `","` + m2PhotoB + `"],"x":1}`, http.StatusBadRequest},
		"two objects":           {`{"order":["` + m2PhotoA + `"]}{}`, http.StatusBadRequest},
		"not json":              {`order=` + m2PhotoA, http.StatusBadRequest},
		"too many (over bound)": {`{"order":["` + strings.Repeat(m2PhotoA+`","`, 10) + m2PhotoB + `"]}`, http.StatusBadRequest},
	} {
		if w := m.req("POST", path, tc.body, withCookie(m.tok)); w.Code != tc.want {
			t.Errorf("%s: %d %s, want %d", name, w.Code, w.Body, tc.want)
		}
	}
	if n := len(m.claimQueued()); n != 1 {
		t.Fatalf("refusals queued: %d commands", n)
	}
}

// Primary-on-approve: on and off for a pending photo of the node; an
// approved photo is 409, another node's or an unknown photo 404, a body
// without "on" 400.
func TestOwnerPhotos1304M2_PrimaryOnApprove(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	base := ownerPhotosPath(m.mine) + "/"
	for _, on := range []bool{false, true} {
		body := `{"on":false}`
		if on {
			body = `{"on":true}`
		}
		if w := m.req("POST", base+m2PhotoC+"/primary-on-approve", body, withCookie(m.tok)); w.Code != http.StatusAccepted {
			t.Fatalf("on=%v: %d %s", on, w.Code, w.Body)
		}
	}
	cmds := m.claimQueued()
	if len(cmds) != 2 {
		t.Fatalf("queued %+v", cmds)
	}
	// The queue lists commands by request id, not by time: one off, one on.
	on := 0
	for i, c := range cmds {
		if c.Op != antennaclaim.OpPhotoPrimaryOnApprove || c.PubKey != m.mine || c.PhotoID != m2PhotoC ||
			c.AccountID != accAID || c.AccountGen != 1 || c.Validate() != nil {
			t.Fatalf("command %d %+v", i, c)
		}
		if c.PrimaryOnApprove {
			on++
		}
	}
	if on != 1 {
		t.Fatalf("%d of the 2 commands set the flag, want 1", on)
	}
	for name, tc := range map[string]struct {
		id, body string
		want     int
	}{
		"approved photo":   {m2PhotoA, `{"on":true}`, http.StatusConflict},
		"another node's":   {m2PhotoE, `{"on":true}`, http.StatusNotFound},
		"unknown":          {"f6f6f6f6f6f6f6f6", `{"on":true}`, http.StatusNotFound},
		"bad id":           {"F6F6F6F6F6F6F6F6", `{"on":true}`, http.StatusBadRequest},
		"no on":            {m2PhotoC, `{}`, http.StatusBadRequest},
		"on is not a bool": {m2PhotoC, `{"on":"yes"}`, http.StatusBadRequest},
	} {
		if w := m.req("POST", base+tc.id+"/primary-on-approve", tc.body, withCookie(m.tok)); w.Code != tc.want {
			t.Errorf("%s: %d %s, want %d", name, w.Code, w.Body, tc.want)
		}
	}
	if n := len(m.claimQueued()); n != 2 {
		t.Fatalf("refusals queued: %d commands", n)
	}
}

// Remove: a pending or approved photo of the node; another node's or an
// unknown photo is 404.
func TestOwnerPhotos1304M2_Remove(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	base := ownerPhotosPath(m.mine) + "/"
	for _, id := range []string{m2PhotoC, m2PhotoB} {
		if w := m.req("DELETE", base+id, "", withCookie(m.tok)); w.Code != http.StatusAccepted {
			t.Fatalf("remove %s: %d %s", id, w.Code, w.Body)
		}
	}
	cmds := m.claimQueued()
	removed := map[string]bool{}
	for _, c := range cmds {
		if c.Op != antennaclaim.OpPhotoRemove || c.PubKey != m.mine || c.AccountID != accAID || c.AccountGen != 1 || c.Validate() != nil {
			t.Fatalf("queued %+v", c)
		}
		removed[c.PhotoID] = true
	}
	if len(cmds) != 2 || !removed[m2PhotoC] || !removed[m2PhotoB] {
		t.Fatalf("queued %+v", cmds)
	}
	for name, id := range map[string]string{"another node's approved": m2PhotoD, "another node's pending": m2PhotoE, "unknown": "f6f6f6f6f6f6f6f6"} {
		if w := m.req("DELETE", base+id, "", withCookie(m.tok)); w.Code != http.StatusNotFound {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if w := m.req("DELETE", base+"nothex", "", withCookie(m.tok)); w.Code != http.StatusBadRequest {
		t.Errorf("bad id: %d", w.Code)
	}
	if n := len(m.claimQueued()); n != 2 {
		t.Fatalf("refusals queued: %d commands", n)
	}
	// The server wrote nothing: the files are still there.
	if _, err := os.Stat(filepath.Join(m.srv.claims.photos.root, m2PhotoC, antennaclaim.PhotoThumbName)); err != nil {
		t.Fatalf("the server touched the files: %v", err)
	}
}

// Every owner write is charged to the account's write window (and the
// global one): at writesPerHourPerAccount the next write is 429 with
// Retry-After and queues nothing. A refused write costs nothing.
func TestOwnerPhotos1304M2_WriteWindow(t *testing.T) {
	e, tok := stationEnv(t, func(c *account.Config) { c.WritesPerHourPerAcct = 2 }, detailsOn(nil))
	m := &photoMgmtEnv{acc1018Env: e, tok: tok, mine: pk789("1"), theirs: pk789("2")}
	e.addPlacedNode(m.mine, "Mine", true)
	e.linkFixture(lnkID(1), accAID, m.mine, account.TierVerified, e.now.Add(-time.Hour))
	e.station(stationRow("c000000000000001", m.mine))
	m.store(m2PhotoA, "c000000000000001", m.mine, antennaclaim.PhotoApproved)
	m.store(m2PhotoC, "c000000000000001", m.mine, antennaclaim.PhotoPending)
	base := ownerPhotosPath(m.mine)
	if w := m.req("POST", base+"/order", `{"order":["`+m2PhotoD+`"]}`, withCookie(tok)); w.Code != http.StatusConflict {
		t.Fatalf("refused order: %d", w.Code)
	}
	for i, tc := range []struct {
		method, path, body string
		want               int
	}{
		{"POST", base + "/order", `{"order":["` + m2PhotoA + `"]}`, http.StatusAccepted},
		{"POST", base + "/" + m2PhotoC + "/primary-on-approve", `{"on":true}`, http.StatusAccepted},
		{"DELETE", base + "/" + m2PhotoC, "", http.StatusTooManyRequests},
	} {
		w := m.req(tc.method, tc.path, tc.body, withCookie(tok))
		if w.Code != tc.want {
			t.Fatalf("write %d: %d %s, want %d", i+1, w.Code, w.Body, tc.want)
		}
		if tc.want == http.StatusTooManyRequests && w.Header().Get("Retry-After") == "" {
			t.Fatal("429 without Retry-After")
		}
	}
	if n := len(m.claimQueued()); n != 2 {
		t.Fatalf("%d commands queued, want 2", n)
	}
	// The reads are not charged.
	if w := m.req("GET", base, "", withCookie(tok)); w.Code != http.StatusOK {
		t.Fatalf("list after the window: %d", w.Code)
	}
}

// The owner's own image route serves the node's pending (and approved)
// photos, privately and never cached; another node's photo through this
// node's path is 404, as is a bad size.
func TestOwnerPhotos1304M2_OwnerImage(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	base := ownerPhotosPath(m.mine) + "/"
	for size, want := range map[string][]byte{"thumb": m.thumbC, "full": m.fullC, "": m.fullC} {
		path := base + m2PhotoC + ".jpg"
		if size != "" {
			path += "?size=" + size
		}
		w := m.req("GET", path, "", withCookie(m.tok))
		if w.Code != http.StatusOK || !reflect.DeepEqual(w.Body.Bytes(), want) {
			t.Fatalf("size %q: %d (%d bytes)", size, w.Code, w.Body.Len())
		}
		if ct, cc := w.Header().Get("Content-Type"), w.Header().Get("Cache-Control"); ct != "image/jpeg" || cc != "private, no-store" {
			t.Fatalf("size %q: Content-Type %q Cache-Control %q", size, ct, cc)
		}
	}
	for name, path := range map[string]string{
		"another node's pending":  base + m2PhotoE + ".jpg?size=thumb",
		"another node's approved": base + m2PhotoD + ".jpg?size=thumb",
		"unknown":                 base + "f6f6f6f6f6f6f6f6.jpg",
		"bad size":                base + m2PhotoC + ".jpg?size=huge",
		"no .jpg":                 base + m2PhotoC,
	} {
		if w := m.req("GET", path, "", withCookie(m.tok)); w.Code != http.StatusNotFound {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
}

// The owner upload takes ?primary=1 ("make primary when approved") into
// the queued submit; without it, or with any other value, the flag is off.
// The anonymous claim-id route has no such flag (Q11).
func TestOwnerPhotos1304M2_UploadPrimaryFlag(t *testing.T) {
	e, tok := ownerPhotoEnv(t, nil)
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	e.station(stationRow(photoClaim, hill))
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	for _, q := range []string{"?primary=1", "", "?primary=0", "?primary=yes"} {
		w := e.ownerPhoto(tok, hill, "image/jpeg", jpg, func(r *http.Request) { r.URL.RawQuery = strings.TrimPrefix(q, "?") })
		if w.Code != http.StatusAccepted {
			t.Fatalf("upload %q: %d %s", q, w.Code, w.Body)
		}
	}
	cmds := e.claimQueued()
	if len(cmds) != 4 {
		t.Fatalf("queued %d", len(cmds))
	}
	on := 0
	for _, c := range cmds {
		if c.Validate() != nil {
			t.Fatalf("invalid %+v", c)
		}
		if c.PrimaryOnApprove {
			on++
		}
	}
	if on != 1 {
		t.Fatalf("%d uploads flagged, want 1 (?primary=1 only)", on)
	}
}

// The station history shows the photo change log to the node's owners,
// newest first, labelled like the station entries; the entries are
// unchanged. A database whose ingestor has not created the log yet
// answers an empty list.
func TestOwnerPhotos1304M2_HistoryPhotoChanges(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	m.linkFixture(lnkID(3), accOtherAID, m.mine, account.TierVerified, m.now.Add(-time.Minute))
	at := m.now.UnixMilli()
	for i, row := range []struct{ id, op, acc, link string }{
		{"f000000000000001", "remove", accAID, lnkID(1)},
		{"f000000000000002", "order", accOtherAID, lnkID(3)},
		{"f000000000000003", "order", "c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0", "dddddddddddddddddddddddddddddddd"},
	} {
		m.exec(`INSERT INTO node_claim_photo_changes (change_id, pubkey, op, account_id, link_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			row.id, m.mine, row.op, row.acc, row.link, at+int64(i))
	}
	m.exec(`INSERT INTO node_claim_photo_changes (change_id, pubkey, op, account_id, link_id, created_at) VALUES ('f000000000000009', ?, 'order', ?, ?, ?)`,
		m.theirs, accAID, lnkID(1), at)
	w := m.req("GET", historyPath(m.mine), "", withCookie(m.tok))
	if w.Code != http.StatusOK {
		t.Fatalf("history: %d %s", w.Code, w.Body)
	}
	var got AccountStationHistoryResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	want := []AccountPhotoChange{
		{At: at + 2, By: historyFormerOwner, Op: "order"},
		{At: at + 1, By: account.CoOwnerLabel(0), Op: "order"},
		{At: at, By: historyYou, Mine: true, Op: "remove"},
	}
	if !reflect.DeepEqual(got.PhotoChanges, want) {
		t.Fatalf("photoChanges %+v, want %+v", got.PhotoChanges, want)
	}
	if strings.Contains(w.Body.String(), accOtherAID) || strings.Contains(w.Body.String(), lnkID(3)) {
		t.Fatalf("history names another owner: %s", w.Body)
	}
	m.exec(`DROP TABLE node_claim_photo_changes`)
	w = m.req("GET", historyPath(m.mine), "", withCookie(m.tok))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"photoChanges":[]`) {
		t.Fatalf("without the log: %d %s", w.Code, w.Body)
	}
}

// POST /api/admin/antenna-claims/nodes/{pubkey}/photos/approve queues one
// approve-all for the node (Q10), behind the API key; photos off 403, a
// hidden node 404, nothing that can be approved 409.
func TestAdminPhotos1304M2_ApproveNode(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	path := func(pk string) string { return "/api/admin/antenna-claims/nodes/" + pk + "/photos/approve" }
	ids := func(id ...string) string { b, _ := json.Marshal(AdminNodePhotosApproveRequest{PhotoIDs: id}); return string(b) }
	if w := m.req("POST", path(m.mine), ids(m2PhotoC)); w.Code != http.StatusUnauthorized && w.Code != http.StatusForbidden {
		t.Fatalf("without the key: %d", w.Code)
	}
	if n := len(m.claimQueued()); n != 0 {
		t.Fatalf("queued without the key: %d", n)
	}
	w := m.req("POST", path(m.mine), ids(m2PhotoC), adminKey)
	if w.Code != http.StatusAccepted {
		t.Fatalf("approve all: %d %s", w.Code, w.Body)
	}
	var acc AntennaClaimAcceptedResponse
	json.Unmarshal(w.Body.Bytes(), &acc)
	cmds := m.claimQueued()
	if len(cmds) != 1 || cmds[0].Op != antennaclaim.OpPhotoApproveNode || cmds[0].PubKey != m.mine || cmds[0].RequestID != acc.RequestID ||
		cmds[0].AccountID != "" || cmds[0].Validate() != nil || len(cmds[0].PhotoIDs) != 1 || cmds[0].PhotoIDs[0] != m2PhotoC {
		t.Fatalf("queued %+v", cmds)
	}
	// Nothing pending: 409.
	lonely := pk789("3")
	m.addPlacedNode(lonely, "Lonely", true)
	m.station(stationRow("c000000000000003", lonely))
	m.store("f1f1f1f1f1f1f1f1", "c000000000000003", lonely, antennaclaim.PhotoApproved)
	if w := m.req("POST", path(lonely), ids("f1f1f1f1f1f1f1f1"), adminKey); w.Code != http.StatusConflict {
		t.Fatalf("nothing pending: %d %s", w.Code, w.Body)
	}
	// Only a photo of details that are not in force: 409.
	held := pk789("4")
	m.addPlacedNode(held, "Held", true)
	r := stationRow("c000000000000004", held)
	r.status, r.dIn = antennaclaim.StatusProven, false
	m.station(r)
	m.store("f2f2f2f2f2f2f2f2", "c000000000000004", held, antennaclaim.PhotoPending)
	if w := m.req("POST", path(held), ids("f2f2f2f2f2f2f2f2"), adminKey); w.Code != http.StatusConflict {
		t.Fatalf("not servable: %d %s", w.Code, w.Body)
	}
	if w := m.req("POST", path("zz"), ids(m2PhotoC), adminKey); w.Code != http.StatusBadRequest {
		t.Fatalf("bad key: %d", w.Code)
	}
	m.srv.cfg.SetNodeBlacklist([]string{m.theirs})
	if w := m.req("POST", path(m.theirs), ids(m2PhotoE), adminKey); w.Code != http.StatusNotFound {
		t.Fatalf("hidden node: %d %s", w.Code, w.Body)
	}
	if n := len(m.claimQueued()); n != 1 {
		t.Fatalf("refusals queued: %d", n)
	}
	off := newPhotoMgmtEnv(t, func(c *antennaclaim.Config) { no := false; c.Photos = &antennaclaim.PhotoConfig{Enabled: &no} })
	if w := off.req("POST", path(off.mine), ids(m2PhotoC), adminKey); w.Code != http.StatusForbidden {
		t.Fatalf("photos off: %d", w.Code)
	}
}

// The admin list gains position, primary and autoApproved, additively:
// primary only on each node's first approved photo.
func TestAdminPhotos1304M2_ListFields(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	w := m.req("GET", "/api/admin/antenna-claims/photos", "", adminKey)
	if w.Code != http.StatusOK {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	var got AdminClaimPhotoListResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	primary := map[string]bool{}
	pos := map[string]int{}
	for _, p := range got.Photos {
		primary[p.ID], pos[p.ID] = p.Primary, p.Position
		if p.AutoApproved {
			t.Fatalf("auto-approved %s", p.ID)
		}
	}
	if len(got.Photos) != 5 || !primary[m2PhotoB] || primary[m2PhotoA] || primary[m2PhotoC] || !primary[m2PhotoD] || primary[m2PhotoE] {
		t.Fatalf("primary %v", primary)
	}
	if pos[m2PhotoB] != -1 || pos[m2PhotoA] != 0 {
		t.Fatalf("positions %v", pos)
	}
	var raw struct {
		Photos []map[string]json.RawMessage `json:"photos"`
	}
	json.Unmarshal(w.Body.Bytes(), &raw)
	for _, p := range raw.Photos {
		for _, k := range []string{"id", "claimId", "pubkey", "status", "servable", "position", "createdAt"} {
			if p[k] == nil {
				t.Fatalf("admin photo lacks %s: %v", k, p)
			}
		}
	}
}

// Privacy and the public read shape (M1) are unchanged: /station lists
// only approved photos with exactly the M1 keys; a pending photo is never
// listed, never the cover and never served by the public image route.
func TestStationPhotos1304M2_PublicShapeUnchanged(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	w := m.req("GET", "/api/nodes/"+m.mine+"/station", "")
	if w.Code != http.StatusOK {
		t.Fatalf("station: %d %s", w.Code, w.Body)
	}
	var raw struct {
		Photos       []map[string]json.RawMessage `json:"photos"`
		CoverPhotoID string                       `json:"coverPhotoId"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if len(raw.Photos) != 2 || raw.CoverPhotoID != m2PhotoB {
		t.Fatalf("station %s", w.Body)
	}
	for i, want := range [][]string{{"approvedAt", "height", "id", "primary", "width"}, {"approvedAt", "height", "id", "width"}} {
		var keys []string
		for k := range raw.Photos[i] {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if !reflect.DeepEqual(keys, want) {
			t.Fatalf("photo %d keys %v, want %v", i, keys, want)
		}
	}
	for _, id := range []string{m2PhotoC, m2PhotoE} {
		if strings.Contains(w.Body.String(), id) {
			t.Fatalf("pending photo %s in /station: %s", id, w.Body)
		}
	}
	for _, pk := range []string{m.mine, m.theirs} {
		for _, id := range []string{m2PhotoC, m2PhotoE} {
			pw := m.req("GET", "/api/nodes/"+pk+"/photo/"+id+".jpg?size=thumb", "")
			if pw.Code != http.StatusNotFound {
				t.Fatalf("public image of pending %s: %d", id, pw.Code)
			}
		}
	}
	// A hidden node exposes nothing: no /station, no image, no owner list.
	m.srv.cfg.SetNodeBlacklist([]string{m.mine})
	m.srv.claims.invalidateOwners()
	for _, path := range []string{"/api/nodes/" + m.mine + "/station", "/api/nodes/" + m.mine + "/photo/" + m2PhotoB + ".jpg"} {
		if hw := m.req("GET", path, ""); hw.Code != http.StatusNotFound {
			t.Fatalf("hidden %s: %d", path, hw.Code)
		}
	}
	if hw := m.req("GET", ownerPhotosPath(m.mine), "", withCookie(m.tok)); hw.Code != http.StatusNotFound {
		t.Fatalf("hidden owner list: %d", hw.Code)
	}
	if hw := m.req("GET", "/api/admin/antenna-claims/photos", "", adminKey); strings.Contains(hw.Body.String(), m.mine) {
		t.Fatalf("hidden node in the admin list: %s", hw.Body)
	}
}

// Perf (AGENTS rule 0): photoSelect now finds each row's node primary with
// one indexed lookup. The admin list at its cap (1000 photos, here 200
// nodes × 3 approved + 2 pending) stays well under the bound; the median
// of 5 runs is logged for the PR, and the same test body times the list
// before #1304 M2 for comparison. Budget 500 ms (about 110 ms measured),
// 10 s under -race (about 4.6 s measured).
func TestAdminPhotos1304M2_ListPerf(t *testing.T) {
	e, _ := ownerPhotoEnv(t, nil)
	db := e.srv.db.conn
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	sha := strings.Repeat("a", 64)
	n := 0
	for i := 0; i < 200; i++ {
		pk := strings.Repeat("0", 60) + fmt.Sprintf("%04x", i)
		claim := fmt.Sprintf("c%015x", i)
		if _, err := tx.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, details_op, installation, details_in_force, proven_at)
			VALUES (?, ?, '7KX9QM', 'approved', 1, 2, 'set', 'mast', 1, 1)`, claim, pk); err != nil {
			t.Fatal(err)
		}
		for j := 0; j < 5; j++ {
			status, reviewed := "approved", interface{}(int64(1000+j))
			if j >= 3 {
				status, reviewed = "pending", nil
			}
			if _, err := tx.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at, position)
				VALUES (?, ?, ?, ?, ?, ?, 100, 160, 120, ?, ?, ?)`, fmt.Sprintf("%016x", n), claim, pk, status, sha, sha, n, reviewed, 4-j); err != nil {
				t.Fatal(err)
			}
			n++
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var times []time.Duration
	for i := 0; i < 5; i++ {
		start := time.Now()
		w := e.req("GET", "/api/admin/antenna-claims/photos", "", func(r *http.Request) { r.Header.Set("X-API-Key", accountAdminKey) })
		times = append(times, time.Since(start))
		var got AdminClaimPhotoListResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Photos) != 1000 {
			t.Fatalf("list: %d, %d photos", w.Code, len(got.Photos))
		}
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	t.Logf("admin photo list, 1000 photos / 200 nodes: median %v (min %v, max %v)", times[2], times[0], times[4])
	budget := 500 * time.Millisecond
	if raceBuild {
		budget = 10 * time.Second
	}
	if times[2] > budget {
		t.Fatalf("admin photo list took %v (median), want < %v", times[2], budget)
	}
}

// Review PR#1350 N1: an owner write the claim queue refuses (full: 503)
// gives its write-window charge back. With writesPerHourPerAccount 2,
// three writes against a full queue are each 503, never 429, and once the
// queue has room both writes of the window still go through. A mutant
// without the refund in queueOwnerPhotoOp answers 429 on the third.
func TestOwnerPhotos1304M2_QueueFullRefundsTheWrite(t *testing.T) {
	e, tok := stationEnv(t, func(c *account.Config) { c.WritesPerHourPerAcct = 2 }, detailsOn(nil))
	m := &photoMgmtEnv{acc1018Env: e, tok: tok, mine: pk789("1"), theirs: pk789("2")}
	e.addPlacedNode(m.mine, "Mine", true)
	e.linkFixture(lnkID(1), accAID, m.mine, account.TierVerified, e.now.Add(-time.Hour))
	e.station(stationRow("c000000000000001", m.mine))
	m.store(m2PhotoA, "c000000000000001", m.mine, antennaclaim.PhotoApproved)
	m.store(m2PhotoC, "c000000000000001", m.mine, antennaclaim.PhotoPending)
	base := ownerPhotosPath(m.mine)
	writes := []struct{ method, path, body string }{
		{"POST", base + "/order", `{"order":["` + m2PhotoA + `"]}`},
		{"POST", base + "/" + m2PhotoC + "/primary-on-approve", `{"on":true}`},
		{"DELETE", base + "/" + m2PhotoC, ""},
	}
	room := m.srv.claims.limits.MaxQueuedRequests
	m.srv.claims.limits.MaxQueuedRequests = 0 // every enqueue is ErrQueueFull
	for i, wr := range writes {
		w := m.req(wr.method, wr.path, wr.body, withCookie(tok))
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("write %d with the queue full: %d %s, want 503 (a refused write is refunded)", i+1, w.Code, w.Body)
		}
	}
	m.srv.claims.limits.MaxQueuedRequests = room
	for i, wr := range writes[:2] {
		if w := m.req(wr.method, wr.path, wr.body, withCookie(tok)); w.Code != http.StatusAccepted {
			t.Fatalf("write %d once the queue has room: %d %s, want the whole window", i+1, w.Code, w.Body)
		}
	}
	if w := m.req(writes[2].method, writes[2].path, "", withCookie(tok)); w.Code != http.StatusTooManyRequests {
		t.Fatalf("third write in the window: %d, want 429", w.Code)
	}
	if n := len(m.claimQueued()); n != 2 {
		t.Fatalf("%d commands queued, want 2", n)
	}
}

// Review PR#1350 N2: the owner list, the admin list and the public
// /station all name the same primary photo: the node's first approved
// photo by antennaclaim.PhotoOrderSQL. Approved photos always belong to
// the node's servable details (approval needs them; replacing, revoking
// or rejecting the details moves or deletes their photos in the same
// transaction), so /station's servable filter drops none of them. It
// holds after a reorder as well. The one documented difference: /station
// shows no photo, so no cover, while the node stands away from where its
// details were proven (stale); the owner and admin lists still mark the
// primary, the photo that becomes the cover again once it is back.
func TestPhotos1304M2_PrimaryAgreesEverywhere(t *testing.T) {
	m := newPhotoMgmtEnv(t, nil)
	primaries := func() (owner, admin, cover string) {
		t.Helper()
		var o AccountNodePhotosResponse
		if w := m.req("GET", ownerPhotosPath(m.mine), "", withCookie(m.tok)); w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &o) != nil {
			t.Fatalf("owner list: %d %s", w.Code, w.Body)
		}
		for _, p := range o.Photos {
			if p.Primary {
				owner = p.ID
			}
		}
		var a AdminClaimPhotoListResponse
		if w := m.req("GET", "/api/admin/antenna-claims/photos", "", adminKey); w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &a) != nil {
			t.Fatalf("admin list: %d %s", w.Code, w.Body)
		}
		for _, p := range a.Photos {
			if p.Primary && p.PubKey == m.mine {
				admin = p.ID
			}
		}
		var s struct {
			CoverPhotoID string `json:"coverPhotoId"`
		}
		if w := m.req("GET", "/api/nodes/"+m.mine+"/station", ""); w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &s) != nil {
			t.Fatalf("station: %d %s", w.Code, w.Body)
		}
		return owner, admin, s.CoverPhotoID
	}
	if o, a, c := primaries(); o != m2PhotoB || a != m2PhotoB || c != m2PhotoB {
		t.Fatalf("primary: owner %s, admin %s, cover %s; want %s everywhere", o, a, c, m2PhotoB)
	}
	// The order as the ingestor's photo-order leaves it: A first.
	m.exec(`UPDATE node_claim_photos SET position = CASE photo_id WHEN ? THEN 0 ELSE 1 END WHERE status = 'approved' AND pubkey = ?`, m2PhotoA, m.mine)
	if o, a, c := primaries(); o != m2PhotoA || a != m2PhotoA || c != m2PhotoA {
		t.Fatalf("after a reorder: owner %s, admin %s, cover %s; want %s everywhere", o, a, c, m2PhotoA)
	}
	// Stale: /station shows no photo and no cover; the lists keep the primary.
	m.exec(`UPDATE nodes SET lat = lat + 1 WHERE public_key = ?`, m.mine)
	m.srv.store.InvalidateNodeCache()
	if o, a, c := primaries(); o != m2PhotoA || a != m2PhotoA || c != "" {
		t.Fatalf("stale: owner %s, admin %s, cover %q; want %s, %s and no cover", o, a, c, m2PhotoA, m2PhotoA)
	}
}
