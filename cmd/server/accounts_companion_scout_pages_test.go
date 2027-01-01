package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// Companion Scouts on the pages: the three fields the pages read to offer
// a companion Scout for a link (the link rule's Scout: a downlink state
// now, of any age, channelregistry/account scout.go). Every key here is a
// TEST key.
//
//   - GET /api/account myNodes[].scout: the link page lists the companion;
//   - POST /api/account/links nodes[].role: the code view tells a companion
//     to set its name in the app;
//   - GET /api/nodes/{pk}?include=advertRoutes node.scout: the node page
//     offers the claim link and the owner count.

// myNodeScout puts pk on accAID's My nodes list (a fixture: the ingestor
// writes it).
func (e *acc1018Env) myNodeScout(pk string, at int64) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_my_nodes (account_id, pubkey, name_hint, added_at) VALUES (?, ?, '', ?)`,
		accAID, pk, at); err != nil {
		e.t.Fatal(err)
	}
}

// nodeDetailScout reads node detail as the node page asks for it
// (include=advertRoutes) or as other callers do.
func (e *acc1018Env) nodeDetailScout(pk string, nodePage bool) jsonObject {
	e.t.Helper()
	path := "/api/nodes/" + pk
	if nodePage {
		path += "?include=advertRoutes"
	}
	w := e.req("GET", path, "")
	var got struct {
		Node jsonObject `json:"node"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		e.t.Fatalf("detail %s…: %d %s", pk[:4], w.Code, w.Body)
	}
	return got.Node
}

// My nodes marks a companion whose key is a Scout now, with its observer
// id in either case and a state of any age; not a plain companion, not one
// whose last status had no downlink object, and not a repeater (it is
// linkable anyway).
func TestCompanionScoutPages_MyNodesMarkAScout(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.scoutSchema()
	tok := e.signedIn(pk789("a"))
	scout, upper, plain, rep, quiet := pk789("1"), pk789("2"), pk789("3"), pk789("4"), pk789("5")
	e.addNode(scout, "Pocket", "companion", false)
	e.addNode(upper, "Desk", "companion", false)
	e.addNode(plain, "Phone", "companion", false)
	e.addNode(rep, "Hill", "repeater", true)
	e.addNode(quiet, "Shelf", "companion", false)
	month := e.now.Add(-30 * 24 * time.Hour)
	e.scoutRow(scout, false, "ready", e.now, e.now)
	e.scoutRow(upper, true, "ready", month, month)
	e.scoutRow(rep, false, "ready", e.now, e.now)
	e.scoutRow(quiet, false, "", time.Time{}, e.now)
	for i, pk := range []string{scout, upper, plain, rep, quiet} {
		e.myNodeScout(pk, int64(i+1))
	}
	code, acc, body := e.account1129(tok)
	if code != http.StatusOK || len(acc.MyNodes) != 5 {
		t.Fatalf("%d %s", code, body)
	}
	want := map[string]bool{scout: true, upper: true}
	for _, n := range acc.MyNodes {
		if n.Scout != want[n.PubKey] {
			t.Fatalf("%s… (%s) scout %v", n.PubKey[:4], n.Role, n.Scout)
		}
	}
	if c := strings.Count(body, `"scout":true`); c != 2 {
		t.Fatalf("%d scout marks: %s", c, body)
	}
}

// Without the gateway schema nothing is marked, on My nodes or on node
// detail.
func TestCompanionScoutPages_NoGatewaySchemaMarksNothing(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	if e.srv.db.hasGateway() {
		t.Skip("the test database has the gateway schema")
	}
	tok := e.signedIn(pk789("a"))
	e.addNode(pk789("1"), "Pocket", "companion", false)
	e.myNodeScout(pk789("1"), 1)
	if code, acc, body := e.account1129(tok); code != http.StatusOK || len(acc.MyNodes) != 1 || strings.Contains(body, `"scout"`) {
		t.Fatalf("%d %s", code, body)
	}
	if _, ok := e.nodeDetailScout(pk789("1"), true)["scout"]; ok {
		t.Fatal("node detail marks a Scout without the gateway schema")
	}
}

// A link code names each node's role, so the code view can tell a
// companion apart (its name is set in the app, not by the repeater CLI).
func TestCompanionScoutPages_LinkCodeNamesTheRole(t *testing.T) {
	e, tok := linksEnv(t, nil)
	e.scoutSchema()
	scout, rep := pk789("1"), pk789("2")
	e.addNode(scout, "Pocket", "companion", false)
	e.addNode(rep, "Hill", "repeater", true)
	e.scoutRow(scout, false, "ready", e.now, e.now)
	w := e.req("POST", "/api/account/links", `{"pubkeys":["`+scout+`","`+rep+`"]}`, withCookie(tok))
	var got AccountLinkIssuedResponse
	if w.Code != http.StatusAccepted || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Nodes) != 2 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	roles := map[string]string{}
	for _, n := range got.Nodes {
		roles[n.PubKey] = n.Role
	}
	if roles[scout] != "companion" || roles[rep] != "repeater" {
		t.Fatalf("roles %v", roles)
	}
}

// Node detail marks a companion that is a Scout now, as the node page asks
// for it (include=advertRoutes, which also checks the identity is not
// hidden); never on the plain URL, never a plain companion, never a
// repeater.
func TestCompanionScoutPages_NodeDetailMarksAScout(t *testing.T) {
	e, _ := linksEnv(t, nil)
	e.scoutSchema()
	scout, plain, rep := pk789("1"), pk789("2"), pk789("3")
	e.addNode(scout, "Pocket", "companion", false)
	e.addNode(plain, "Phone", "companion", false)
	e.addNode(rep, "Hill", "repeater", true)
	e.scoutRow(scout, true, "ready", e.now, e.now)
	e.scoutRow(rep, false, "ready", e.now, e.now)
	if v := e.nodeDetailScout(scout, true)["scout"]; v != true {
		t.Fatalf("a companion Scout: %v", v)
	}
	if _, ok := e.nodeDetailScout(scout, false)["scout"]; ok {
		t.Fatal("marked on the plain URL")
	}
	for _, pk := range []string{plain, rep} {
		if _, ok := e.nodeDetailScout(pk, true)["scout"]; ok {
			t.Fatalf("%s… marked", pk[:4])
		}
	}
	// The mark is an answer without a session: a Scout whose owner turned
	// downlink off is left out, as every signed-in observer list leaves it
	// out. Its owner's account page still offers it (myNodes scout).
	e.scoutRow(scout, true, "off", e.now, e.now)
	if _, ok := e.nodeDetailScout(scout, true)["scout"]; ok {
		t.Fatal("marked with state off")
	}
	// A Scout that went quiet (no state now) is a plain companion again.
	e.scoutRow(scout, true, "", time.Time{}, e.now)
	if _, ok := e.nodeDetailScout(scout, true)["scout"]; ok {
		t.Fatal("marked without a downlink state now")
	}
}

// A companion Scout hidden only through its observer's name (a hidden-name
// prefix on the observer row, not on the node) gets no mark: the mark sits
// behind the node page's identity check, which reads observer names too.
func TestCompanionScoutPages_NodeDetailSkipsAnObserverHiddenScout(t *testing.T) {
	e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
	e.srv.cfg.HiddenNamePrefixes = []string{"🚫"}
	e.scoutSchema()
	pk := pk789("1")
	e.addNode(pk, "Pocket", "companion", false)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name, downlink_state, downlink_at, downlink_source, downlink_seen_at)
		VALUES (?, '🚫 Pocket', 'ready', ?, 'meshview', ?)`, strings.ToUpper(pk), e.now.Unix(), e.now.Unix()); err != nil {
		t.Fatal(err)
	}
	if _, ok := e.nodeDetailScout(pk, true)["scout"]; ok {
		t.Fatal("a companion Scout hidden by its observer's name is marked")
	}
}
