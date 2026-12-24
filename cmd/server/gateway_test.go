package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// Gateway downlink, the server side (docs/specs/gateway-downlink.md §9):
// the gate, CSRF and session, the packet rules, verified ownership of the
// target, the observer's reported downlink state, packets seen before, the
// limits and their refunds, the queue file handed to the ingestor, the
// observers list and the results streamed on the WebSocket.

const gwTestSource = "devauth"

// A made-up observer key: these tests never name a real radio.
var gwTestObserver = strings.Repeat("B0", 32)

type gwEnv struct {
	*acc1018Env
	tok    string
	target string
	g      *gatewayService
	clock  time.Time
}

func gwOn() *bool { b := true; return &b }

// newGwEnv signs in pk789("a"), gives the account a verified link to
// pk789("1") and reports gwTestObserver as offering downlink now.
func newGwEnv(t *testing.T, mod func(*gateway.Config)) *gwEnv {
	t.Helper()
	acc, tok := linksEnv(t, nil)
	e := &gwEnv{acc1018Env: acc, tok: tok, target: pk789("1"), clock: acc.now}
	// Test fixture only: the ingestor runs this migration in production.
	if err := dbschema.EnsureGateway(e.srv.db.conn); err != nil {
		t.Fatal(err)
	}
	e.srv.db.hasGatewayFlag.forceTrue()
	gc := &gateway.Config{Enabled: gwOn(), Sources: []string{gwTestSource}}
	if mod != nil {
		mod(gc)
	}
	e.srv.cfg.Gateway = gc
	// The test database is in memory, so the queue lives in a temp dir.
	e.g = newGatewayService(gc, e.svc.enabled, channelregistry.NewQueue(gateway.QueueDir(filepath.Join(t.TempDir(), "meshcore.db"))))
	e.g.now = func() time.Time { return e.clock }
	e.srv.gateway = e.g
	e.addNode(e.target, "Hilltop", "repeater", true)
	e.linkFixture(lnkID(1), accAID, e.target, account.TierVerified, e.now)
	// The account owns the observer's node too: the gateway sends only
	// through an observer whose node the account owns (§9).
	e.linkFixture(lnkID(9), accAID, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
	e.setObserver(gwTestObserver, gateway.StateOn, 1, gwTestSource, e.clock)
	return e
}

func (e *gwEnv) setObserver(id, state string, v int, source string, at time.Time) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name, iata, downlink_v, downlink_state, downlink_budget_ms, downlink_left_ms, downlink_at, downlink_source)
		VALUES (?, 'Bench', 'XXX', ?, ?, 36000, 30000, ?, ?)
		ON CONFLICT(id) DO UPDATE SET downlink_v = excluded.downlink_v, downlink_state = excluded.downlink_state,
			downlink_at = excluded.downlink_at, downlink_source = excluded.downlink_source`, id, v, state, at.Unix(), source); err != nil {
		e.t.Fatal(err)
	}
}

// gwPacket builds an allowed packet for dest with fresh random cipher
// bytes, so no two calls give a packet seen before.
func gwPacket(t *testing.T, typ, route int, dest byte) string {
	t.Helper()
	b := []byte{byte(typ<<2 | route), 0x00, dest}
	n := 3 + 16
	if typ == gateway.PayloadAnonReq {
		n = 34 + 16
	}
	rest := make([]byte, n)
	if _, err := rand.Read(rest); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(append(b, rest...))
}

func destOf(t *testing.T, pk string) byte {
	b, err := hex.DecodeString(pk[:2])
	if err != nil {
		t.Fatal(err)
	}
	return b[0]
}

func (e *gwEnv) req1() string { return gwPacket(e.t, gateway.PayloadReq, gateway.RouteDirect, 0x11) }

// gwRetype is tx with its payload type bits replaced.
func gwRetype(t *testing.T, tx string, typ byte) string {
	t.Helper()
	b, err := hex.DecodeString(tx)
	if err != nil {
		t.Fatal(err)
	}
	b[0] = b[0]&^0x3c | typ<<2
	return hex.EncodeToString(b)
}

// gwTwoByte is a no-hop tx at 2-byte hashes (path length 0x40), as the
// builders make them.
func gwTwoByte(t *testing.T, tx string) string {
	t.Helper()
	if tx[2:4] != "00" {
		t.Fatalf("not a no-hop packet: %s", tx)
	}
	return tx[:2] + "40" + tx[4:]
}

func gwBody(observer, target, tx string) string {
	b, _ := json.Marshal(GatewayTxRequest{Observer: observer, Target: target, TX: tx})
	return string(b)
}

func (e *gwEnv) send(tx string, mod ...func(*http.Request)) (int, GatewayRefusal, string) {
	e.t.Helper()
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, tx), append([]func(*http.Request){withCookie(e.tok)}, mod...)...)
	var ref GatewayRefusal
	var ok GatewayTxResponse
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			e.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		e.t.Fatalf("Cache-Control %q", cc)
	}
	return w.Code, ref, ok.ID
}

func (e *gwEnv) queued() []gateway.Request {
	e.t.Helper()
	raw, err := e.g.queue.PendingValues()
	if err != nil {
		e.t.Fatal(err)
	}
	var out []gateway.Request
	for _, rc := range raw {
		var r gateway.Request
		if err := json.Unmarshal(rc.Data, &r); err != nil {
			e.t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func TestGatewayTx_OffIsNotFound(t *testing.T) {
	q := channelregistry.NewQueue(t.TempDir())
	for name, g := range map[string]*gatewayService{
		"no config":    newGatewayService(nil, true, q),
		"not enabled":  newGatewayService(&gateway.Config{}, true, q),
		"accounts off": newGatewayService(&gateway.Config{Enabled: gwOn()}, false, q),
		"no database":  newGatewayService(&gateway.Config{Enabled: gwOn()}, true, nil),
	} {
		t.Run(name, func(t *testing.T) {
			if g.enabled {
				t.Fatal("enabled")
			}
			e := newGwEnv(t, nil)
			e.srv.gateway = g
			if w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok)); w.Code != http.StatusNotFound {
				t.Fatalf("tx: %d", w.Code)
			}
			if w := e.req("GET", "/api/gateway/observers", "", withCookie(e.tok)); w.Code != http.StatusNotFound {
				t.Fatalf("observers: %d", w.Code)
			}
		})
	}
	// The server builds it from the config: a database without a path (in
	// memory) has nowhere to queue, so the gateway stays off.
	e := newGwEnv(t, nil)
	e.srv.cfg.ObserverBlacklist = []string{strings.ToLower(gwTestObserver)}
	srv := &Server{cfg: e.srv.cfg, db: e.srv.db, accounts: e.svc}
	g := srv.gatewaySvc()
	if g.enabled || g.queue != nil || !e.srv.cfg.Gateway.Requested() {
		t.Fatalf("enabled %v without a database path", g.enabled)
	}
	if !g.isBlacklisted(gwTestObserver) || g.isBlacklisted(strings.Repeat("C1", 32)) {
		t.Fatal("the service does not use the config's observerBlacklist")
	}
}

func TestGatewayTx_QueuesACheckedPacket(t *testing.T) {
	e := newGwEnv(t, nil)
	tx := strings.ToUpper(e.req1())
	w := e.req("POST", "/api/gateway/tx", gwBody(strings.ToLower(gwTestObserver), strings.ToUpper(e.target), tx), withCookie(e.tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("send: %d %s", w.Code, w.Body)
	}
	var got GatewayTxResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || !gateway.ValidCommandID(got.ID) {
		t.Fatalf("response %s (%v)", w.Body, err)
	}
	q := e.queued()
	want := gateway.Request{RequestID: got.ID, CreatedAt: e.clock.UnixMilli(), AccountID: accAID, Observer: gwTestObserver,
		Target: e.target, Source: gwTestSource, TX: strings.ToLower(tx)}
	if len(q) != 1 || q[0] != want {
		t.Fatalf("queued %+v, want %+v", q, want)
	}
	if err := q[0].Validate(); err != nil {
		t.Fatalf("queued request invalid: %v", err)
	}
}

func TestGatewayTx_CsrfSessionAndBody(t *testing.T) {
	e := newGwEnv(t, nil)
	body := gwBody(gwTestObserver, e.target, e.req1())
	if w := e.req("POST", "/api/gateway/tx", body); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	if w := e.req("POST", "/api/gateway/tx", body, withCookie(e.tok), func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", w.Code)
	}
	for name, b := range map[string]string{
		"not json":       `observer=x`,
		"unknown field":  `{"observer":"` + gwTestObserver + `","target":"` + e.target + `","tx":"00","path":"x"}`,
		"two objects":    body + body,
		"too large":      `{"observer":"` + gwTestObserver + `","target":"` + e.target + `","tx":"` + strings.Repeat("00", 600) + `"}`,
		"short observer": gwBody("B0B0", e.target, e.req1()),
		"bad target":     gwBody(gwTestObserver, strings.Repeat("z", 64), e.req1()),
		"no tx":          `{"observer":"` + gwTestObserver + `","target":"` + e.target + `"}`,
		"empty tx":       gwBody(gwTestObserver, e.target, ""),
	} {
		if w := e.req("POST", "/api/gateway/tx", b, withCookie(e.tok)); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

func TestGatewayTx_PacketRules(t *testing.T) {
	e := newGwEnv(t, nil)
	advert := gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x11)
	advert = "10" + advert[2:] // type 4 (ADVERT), DIRECT
	for name, tc := range map[string]struct {
		tx     string
		code   int
		reason string
	}{
		"odd hex":       {"abc", http.StatusUnprocessableEntity, "bad_hex"},
		"not hex":       {"zz" + e.req1()[2:], http.StatusUnprocessableEntity, "bad_hex"},
		"version bits":  {"4" + e.req1()[1:], http.StatusUnprocessableEntity, "bad_packet"},
		"advert":        {advert, http.StatusUnprocessableEntity, "type"},
		"flooded REQ":   {gwPacket(t, gateway.PayloadReq, gateway.RouteFlood, 0x11), http.StatusUnprocessableEntity, "route"},
		"CLI":           {gwPacket(t, gateway.PayloadTxtMsg, gateway.RouteDirect, 0x11), http.StatusForbidden, gwReasonCliDisabled},
		"other node":    {gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x12), http.StatusUnprocessableEntity, gwReasonTarget},
		"anon to other": {gwPacket(t, gateway.PayloadAnonReq, gateway.RouteFlood, 0x22), http.StatusUnprocessableEntity, gwReasonTarget},
	} {
		code, ref, _ := e.send(tc.tx)
		if code != tc.code || ref.Reason != tc.reason || ref.Error == "" {
			t.Errorf("%s: %d %+v, want %d %s", name, code, ref, tc.code, tc.reason)
		}
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
	// Every allowed type and route goes through, with no hops at 1-byte
	// or 2-byte hashes.
	for _, tx := range []string{
		gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x11),
		gwPacket(t, gateway.PayloadPath, gateway.RouteDirect, 0x11),
		gwPacket(t, gateway.PayloadAnonReq, gateway.RouteDirect, 0x11),
		gwTwoByte(t, gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, 0x11)),
		gwTwoByte(t, gwPacket(t, gateway.PayloadPath, gateway.RouteDirect, 0x11)),
		gwTwoByte(t, gwPacket(t, gateway.PayloadAnonReq, gateway.RouteDirect, 0x11)),
	} {
		if code, ref, _ := e.send(tx); code != http.StatusAccepted {
			t.Errorf("%s…: %d %+v", tx[:6], code, ref)
		}
	}
}

func TestGatewayTx_OnlyAVerifiedOwner(t *testing.T) {
	e := newGwEnv(t, nil)
	self, theirs, none := pk789("2"), pk789("3"), pk789("4")
	e.linkFixture(lnkID(2), accAID, self, account.TierSelfReported, e.now)
	other := strings.Repeat("7b", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("b"), nil, e.now.UnixMilli())
	e.linkFixture(lnkID(3), other, theirs, account.TierVerified, e.now)
	for name, target := range map[string]string{"self-reported": self, "another account's": theirs, "not linked": none} {
		tx := gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, target))
		w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, target, tx), withCookie(e.tok))
		var ref GatewayRefusal
		json.Unmarshal(w.Body.Bytes(), &ref)
		if w.Code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	// A link that was withdrawn no longer counts.
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'removed', ended_at = 1, ended_by = 'admin' WHERE link_id = ?`, lnkID(1)); err != nil {
		t.Fatal(err)
	}
	if code, ref, _ := e.send(e.req1()); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("removed link: %d %+v", code, ref)
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

// Phase 1 reaches repeaters only (spec §10): a room server keeps a guest
// login in flash and answers in another layout. The role comes from the
// node's adverts, so a verified owner of a room is still refused.
func TestGatewayTx_OnlyARepeater(t *testing.T) {
	e := newGwEnv(t, nil)
	room, companion, blank, gone, upper := pk789("2"), pk789("3"), pk789("4"), pk789("5"), pk789("6")
	e.addNode(room, "Hall", "room", true)
	e.addNode(companion, "Pocket", "companion", true)
	e.addNode(blank, "Unknown", "", true)
	e.addNode(upper, "Ridge", " Repeater ", true)
	for i, pk := range []string{room, companion, blank, gone, upper} {
		e.linkFixture(lnkID(2+i), accAID, pk, account.TierVerified, e.now)
	}
	for name, target := range map[string]string{"room": room, "companion": companion, "no role": blank, "not in nodes": gone} {
		tx := gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, target))
		w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, target, tx), withCookie(e.tok))
		var ref GatewayRefusal
		json.Unmarshal(w.Body.Bytes(), &ref)
		if w.Code != http.StatusUnprocessableEntity || ref.Reason != gwReasonNotRepeater {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
	// The role is matched without case or spaces, as normalizeRole does.
	tx := gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, upper))
	if w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, upper, tx), withCookie(e.tok)); w.Code != http.StatusAccepted {
		t.Fatalf("repeater in capitals: %d %s", w.Code, w.Body)
	}
	// A non-owner learns nothing about the role: ownership is checked first.
	other := pk789("7")
	e.addNode(other, "Not mine", "room", true)
	tx = gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, other))
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, other, tx), withCookie(e.tok))
	var ref GatewayRefusal
	json.Unmarshal(w.Body.Bytes(), &ref)
	if w.Code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("not owner of a room: %d %s", w.Code, w.Body)
	}
}

// A target the site hides is refused as a node it does not know is: by the
// node blacklist (any case) or a hidden name prefix, with nothing queued and
// nothing charged, so the one send the burst allows still goes once it is
// shown again. A non-owner still gets the owner refusal first.
func TestGatewayTx_RefusesAHiddenTarget(t *testing.T) {
	e := newGwEnv(t, func(c *gateway.Config) { c.AccountBurst = 1 })
	refused := func(name string) {
		t.Helper()
		code, ref, _ := e.send(e.req1())
		if code != http.StatusUnprocessableEntity || ref.Reason != gwReasonNotRepeater {
			t.Fatalf("%s: %d %+v", name, code, ref)
		}
	}
	e.srv.cfg.SetNodeBlacklist([]string{strings.ToUpper(e.target)})
	refused("blacklisted")
	e.srv.cfg.SetNodeBlacklist(nil)
	e.srv.cfg.SetHiddenNamePrefixes([]string{"Hill"})
	refused("a hidden name")
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued for a hidden target", n)
	}
	e.srv.cfg.SetHiddenNamePrefixes(nil)
	if code, ref, _ := e.send(e.req1()); code != http.StatusAccepted {
		t.Fatalf("shown again, the burst's one send: %d %+v (a refusal was charged)", code, ref)
	}
	other := pk789("7")
	e.addNode(other, "Hill two", "repeater", true)
	e.srv.cfg.SetHiddenNamePrefixes([]string{"Hill"})
	tx := gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, other))
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, other, tx), withCookie(e.tok))
	var ref GatewayRefusal
	json.Unmarshal(w.Body.Bytes(), &ref)
	if w.Code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("a hidden node the account does not own: %d %s", w.Code, w.Body)
	}
}

// A 500 in the send handler says in the log what failed and why, so it can
// be told apart; the answer names only what failed.
func TestGatewayTx_LogsWhatFailed(t *testing.T) {
	e := newGwEnv(t, nil)
	if _, err := e.srv.db.conn.Exec(`ALTER TABLE transmissions RENAME TO transmissions_gone`); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok))
	if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "could not check the packet") || strings.Contains(w.Body.String(), "transmissions") {
		t.Fatalf("send: %d %s", w.Code, w.Body)
	}
	if got := buf.String(); !strings.Contains(got, "[gateway] send: could not check the packet: ") || !strings.Contains(got, "transmissions") {
		t.Fatalf("log %q", got)
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

func TestGatewayTx_ObserverMustOfferDownlink(t *testing.T) {
	fresh := 15 * time.Minute
	for name, tc := range map[string]struct {
		state  string
		v      int
		source string
		age    time.Duration
		ok     bool
	}{
		"on":               {gateway.StateOn, 1, gwTestSource, 0, true},
		"on, at the limit": {gateway.StateOn, 1, gwTestSource, fresh, true},
		"stale":            {gateway.StateOn, 1, gwTestSource, fresh + time.Second, false},
		"off":              {gateway.StateOff, 1, gwTestSource, 0, false},
		"refused":          {gateway.StateRefused, 1, gwTestSource, 0, false},
		"no uploads":       {gateway.StateNoUploads, 1, gwTestSource, 0, false},
		"another version":  {gateway.StateOn, 2, gwTestSource, 0, false},
		"another source":   {gateway.StateOn, 1, "public", 0, false},
	} {
		t.Run(name, func(t *testing.T) {
			e := newGwEnv(t, nil)
			e.setObserver(gwTestObserver, tc.state, tc.v, tc.source, e.clock.Add(-tc.age))
			code, ref, _ := e.send(e.req1())
			if tc.ok != (code == http.StatusAccepted) || (!tc.ok && (code != http.StatusConflict || ref.Reason != gwReasonObserver)) {
				t.Fatalf("%d %+v", code, ref)
			}
		})
	}
	// The observers below are each linked to the account, so their
	// downlink state decides, not the ownership check before it.
	e := newGwEnv(t, nil)
	e.linkObserver(strings.Repeat("C1", 32), 20)
	w := e.req("POST", "/api/gateway/tx", gwBody(strings.Repeat("C1", 32), e.target, e.req1()), withCookie(e.tok))
	if w.Code != http.StatusConflict {
		t.Fatalf("unknown observer: %d %s", w.Code, w.Body)
	}
	// Blacklisted: refused, whatever state it last reported.
	e.g.blacklisted = func(id string) bool { return strings.EqualFold(id, gwTestObserver) }
	if code, ref, _ := e.send(e.req1()); code != http.StatusConflict || ref.Reason != gwReasonObserver {
		t.Fatalf("blacklisted observer: %d %+v", code, ref)
	}
	e.g.blacklisted = nil
	// An observer that never reported downlink has no state.
	plain := strings.Repeat("C4", 32)
	e.linkObserver(plain, 21)
	if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, 'Plain', 'XXX')`, plain); err != nil {
		t.Fatal(err)
	}
	w = e.req("POST", "/api/gateway/tx", gwBody(plain, e.target, e.req1()), withCookie(e.tok))
	if w.Code != http.StatusConflict {
		t.Fatalf("observer without downlink: %d %s", w.Code, w.Body)
	}
	// Ids are stored as the topic spelled them: a lowercase one is found too.
	lower := strings.ToLower(strings.Repeat("C6", 32))
	e.linkObserver(lower, 22)
	e.setObserver(lower, gateway.StateOn, 1, gwTestSource, e.clock)
	w = e.req("POST", "/api/gateway/tx", gwBody(strings.ToUpper(lower), e.target, e.req1()), withCookie(e.tok))
	if w.Code != http.StatusAccepted {
		t.Fatalf("observer stored in lowercase: %d %s", w.Code, w.Body)
	}
}

func TestGatewayTx_SeenBefore(t *testing.T) {
	e := newGwEnv(t, nil)
	heard, sent, refused := e.req1(), e.req1(), e.req1()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen) VALUES (?, ?, '2026-12-01T00:00:00Z')`,
		heard, ComputeContentHash(heard)); err != nil {
		t.Fatal(err)
	}
	logRow := func(id, tx, status string) {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route, payload_type, len, packet_hash, status)
			VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_log), 0, ?, ?, ?, ?, 2, 0, 22, ?, ?)`,
			id, accAID, gwTestObserver, e.target, gwTestSource, ComputeContentHash(tx), status); err != nil {
			t.Fatal(err)
		}
	}
	logRow(strings.Repeat("1", 32), sent, gateway.StatusSent)
	logRow(strings.Repeat("2", 32), refused, gateway.StatusRefused)
	// The MAC covers only the ciphertext, so a REQ heard as a RESPONSE or
	// sent as a TXT_MSG is the same packet to the target.
	heardOther, sentOther := e.req1(), e.req1()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen) VALUES (?, ?, '2026-12-01T00:00:00Z')`,
		gwRetype(t, heardOther, gateway.PayloadResponse), ComputeContentHash(gwRetype(t, heardOther, gateway.PayloadResponse))); err != nil {
		t.Fatal(err)
	}
	logRow(strings.Repeat("3", 32), gwRetype(t, sentOther, gateway.PayloadTxtMsg), gateway.StatusSent)
	for name, tx := range map[string]string{"heard on air": heard, "sent before": sent, "in upper case": strings.ToUpper(sent),
		"heard as another type": heardOther, "sent as another type": sentOther,
		"sent before, now as a PATH": gwRetype(t, sent, gateway.PayloadPath),
		// The content hash skips the path length byte: the same
		// packet at another hash size is the same packet.
		"heard at 1-byte hashes, sent at 2-byte": gwTwoByte(t, heard)} {
		if code, ref, _ := e.send(tx); code != http.StatusConflict || ref.Reason != gwReasonSeen {
			t.Errorf("%s: %d %+v", name, code, ref)
		}
	}
	// A packet the ingestor refused never left; it may be sent.
	if code, ref, _ := e.send(refused); code != http.StatusAccepted {
		t.Fatalf("refused before: %d %+v", code, ref)
	}
}

func TestGatewayTx_AccountLimitAndBurst(t *testing.T) {
	e := newGwEnv(t, nil)
	for i := 0; i < gateway.DefaultAccountBurst; i++ {
		if code, ref, _ := e.send(e.req1()); code != http.StatusAccepted {
			t.Fatalf("send %d: %d %+v", i, code, ref)
		}
	}
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok))
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "60" {
		t.Fatalf("over the burst: %d Retry-After %q %s", w.Code, w.Header().Get("Retry-After"), w.Body)
	}
	var ref GatewayRefusal
	if err := json.Unmarshal(w.Body.Bytes(), &ref); err != nil || ref.Reason != gwReasonLimit || ref.Window != "account" {
		t.Fatalf("over the burst: %v %+v", err, ref)
	}
	e.clock = e.clock.Add(time.Minute)
	if code, ref, _ := e.send(e.req1()); code != http.StatusAccepted {
		t.Fatalf("a minute later: %d %+v", code, ref)
	}
	if code, _, _ := e.send(e.req1()); code != http.StatusTooManyRequests {
		t.Fatalf("and then: %d", code)
	}
	if n := len(e.queued()); n != gateway.DefaultAccountBurst+1 {
		t.Fatalf("%d queued", n)
	}
}

func TestGatewayTx_FloodLoginLimitRefundsTheAccount(t *testing.T) {
	e := newGwEnv(t, nil)
	flood := func(dest byte) (int, GatewayRefusal) {
		code, ref, _ := e.send(gwPacket(t, gateway.PayloadAnonReq, gateway.RouteFlood, dest))
		return code, ref
	}
	if code, ref := flood(0x11); code != http.StatusAccepted {
		t.Fatalf("first flood login: %d %+v", code, ref)
	}
	if code, ref := flood(0x11); code != http.StatusTooManyRequests || ref.Reason != gwReasonLimit || ref.Window != "flood" {
		t.Fatalf("second flood login: %d %+v", code, ref)
	}
	// The refused flood gave its account charge back: nine more fit the burst.
	for i := 0; i < gateway.DefaultAccountBurst-1; i++ {
		if code, ref, _ := e.send(e.req1()); code != http.StatusAccepted {
			t.Fatalf("direct %d: %d %+v", i, code, ref)
		}
	}
	if code, _, _ := e.send(e.req1()); code != http.StatusTooManyRequests {
		t.Fatalf("over the burst: %d", code)
	}
	// After the flood window, a flood login is allowed again.
	e.clock = e.clock.Add(time.Duration(gateway.DefaultFloodLoginMinutes) * time.Minute)
	if code, ref := flood(0x11); code != http.StatusAccepted {
		t.Fatalf("flood login after the window: %d %+v", code, ref)
	}
}

func TestGatewayTx_InstanceLimit(t *testing.T) {
	e := newGwEnv(t, func(c *gateway.Config) { c.InstancePerHour = 3 })
	for i := 0; i < 3; i++ {
		if code, ref, _ := e.send(e.req1()); code != http.StatusAccepted {
			t.Fatalf("send %d: %d %+v", i, code, ref)
		}
	}
	if code, ref, _ := e.send(e.req1()); code != http.StatusTooManyRequests || ref.Reason != gwReasonLimit || ref.Window != "instance" {
		t.Fatalf("over the instance limit: %d %+v", code, ref)
	}
	// The refusal gave the account charge back: 3 charged of a burst of 10.
	if tat := e.g.acct.clients[accAID]; !tat.Equal(e.clock.Add(3 * time.Minute)) {
		t.Fatalf("account charged until %v, want %v", tat, e.clock.Add(3*time.Minute))
	}
}

// A full limiter table (every account's window in use, ipLimiterMaxClients)
// refuses a new account for a flat minute. That is the instance's load, not
// this account's sending, so the refusal names the instance's window,
// and nothing is charged.
func TestGatewayTx_AFullLimiterTableIsTheInstances(t *testing.T) {
	e := newGwEnv(t, nil)
	e.g.acct.maxClients = 0
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok))
	var ref GatewayRefusal
	json.Unmarshal(w.Body.Bytes(), &ref)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "60" || ref.Reason != gwReasonLimit || ref.Window != "instance" {
		t.Fatalf("full table: %d Retry-After %q %+v", w.Code, w.Header().Get("Retry-After"), ref)
	}
	if n := len(e.g.instance.recent); n != 0 {
		t.Fatalf("instance window holds %d", n)
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

func TestGatewayTx_QueueFullRefundsEverything(t *testing.T) {
	e := newGwEnv(t, func(c *gateway.Config) { c.InstancePerHour = 5 })
	for i := 0; i < gateway.MaxQueued; i++ {
		id, _ := gateway.NewCommandID()
		if err := e.g.queue.EnqueueValue(id, gateway.Request{RequestID: id}, gateway.MaxQueued); err != nil {
			t.Fatal(err)
		}
	}
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, gwPacket(t, gateway.PayloadAnonReq, gateway.RouteFlood, 0x11)), withCookie(e.tok))
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") != "5" {
		t.Fatalf("queue full: %d Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
	if tat, ok := e.g.acct.clients[accAID]; ok && tat.After(e.clock) {
		t.Fatalf("account still charged until %v", tat)
	}
	if tat, ok := e.g.flood.clients[accAID+"|"+e.target]; ok && tat.After(e.clock) {
		t.Fatalf("flood window still charged until %v", tat)
	}
	if n := len(e.g.instance.recent); n != 0 {
		t.Fatalf("instance window holds %d", n)
	}
}

func TestGatewayObservers(t *testing.T) {
	e := newGwEnv(t, nil)
	e.setObserver(strings.Repeat("C1", 32), gateway.StateOff, 1, gwTestSource, e.clock.Add(-time.Minute))
	e.setObserver(strings.Repeat("C2", 32), gateway.StateOn, 1, "public", e.clock.Add(-2*time.Minute))
	e.setObserver(strings.Repeat("C3", 32), gateway.StateOn, 1, gwTestSource, e.clock.Add(-16*time.Minute))
	// Blacklisted observers are hidden, as on every other list.
	e.setObserver(strings.Repeat("C5", 32), gateway.StateOn, 1, gwTestSource, e.clock.Add(-3*time.Minute))
	e.g.blacklisted = func(id string) bool { return strings.EqualFold(id, strings.Repeat("C5", 32)) }
	// All the account's own, so their state decides (gateway_own_scouts_test.go
	// has the others).
	for i, c := range []string{"C1", "C2", "C3", "C5"} {
		e.linkObserver(strings.Repeat(c, 32), 20+i)
	}
	if w := e.req("GET", "/api/gateway/observers", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	w := e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("list: %d %q", w.Code, w.Header().Get("Cache-Control"))
	}
	if strings.Contains(w.Body.String(), gwTestSource) || strings.Contains(w.Body.String(), "source") {
		t.Fatalf("the source leaked: %s", w.Body)
	}
	var got GatewayObserversResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	usable := map[string]bool{}
	for _, o := range got.Observers {
		usable[o.ID] = o.Usable
	}
	// C1's state "off" is left out (§9, TestGatewayObservers_LeaveAStateOffRowOut).
	want := map[string]bool{gwTestObserver: true, strings.Repeat("C2", 32): false}
	if len(usable) != len(want) {
		t.Fatalf("observers %+v", got.Observers)
	}
	for id, u := range want {
		if v, ok := usable[id]; !ok || v != u {
			t.Fatalf("observer %s usable %v (listed %v), want %v", id[:4], v, ok, u)
		}
	}
	first := got.Observers[0]
	if first.ID != gwTestObserver || first.Name != "Bench" || first.IATA != "XXX" || first.V != 1 || first.State != gateway.StateOn ||
		first.BudgetMs != 36000 || first.LeftMs != 30000 || first.At != e.clock.Unix() {
		t.Fatalf("newest first: %+v", first)
	}
	// The page spaces its commands to one observer as the ingestor does.
	if got.SpacingMs != e.g.limits.ObserverSpacing.Milliseconds() || got.SpacingMs != 3000 {
		t.Fatalf("spacing_ms %d, want %d", got.SpacingMs, e.g.limits.ObserverSpacing.Milliseconds())
	}
}

func TestGatewayReadsWithoutTheMigration(t *testing.T) {
	e := newGwEnv(t, nil)
	e.srv.db.hasGatewayFlag.v.Store(false)
	ctx := context.Background()
	if _, found, err := e.srv.db.GatewayObserver(ctx, gwTestObserver); found || err != nil {
		t.Fatalf("observer found %v err %v", found, err)
	}
	if list, err := e.srv.db.GatewayObservers(ctx, 0); len(list) != 0 || err != nil {
		t.Fatalf("observers %v err %v", list, err)
	}
	if rows, err := e.srv.db.GatewayResultsSince(ctx, 0, 10); rows != nil || err != nil {
		t.Fatalf("results %v err %v", rows, err)
	}
	if seq, err := e.srv.db.GatewayMaxSeq(ctx); seq != 0 || err != nil {
		t.Fatalf("max seq %d err %v", seq, err)
	}
	if code, ref, _ := e.send(e.req1()); code != http.StatusConflict || ref.Reason != gwReasonObserver {
		t.Fatalf("send: %d %+v", code, ref)
	}
}

// gwSchemaTestDB opens, read-only as the server does, a file database with
// the tables the server probes, after migrate ran on a write handle (test
// fixture: the ingestor migrates in production).
func gwSchemaTestDB(t *testing.T, migrate func(*sql.DB)) *DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "gw.db")
	rw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`CREATE TABLE transmissions (id INTEGER PRIMARY KEY, hash TEXT)`,
		`CREATE TABLE nodes (public_key TEXT PRIMARY KEY)`,
		`CREATE TABLE observations (id INTEGER PRIMARY KEY)`,
		`CREATE TABLE observers (id TEXT PRIMARY KEY, name TEXT, iata TEXT)`,
	} {
		if _, err := rw.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	migrate(rw)
	rw.Close()
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

// TestGatewaySchemaDetection: the flag is set only when the whole migration
// is in: the observer columns and the log table.
func TestGatewaySchemaDetection(t *testing.T) {
	build := gwSchemaTestDB
	if db := build(t, func(*sql.DB) {}); db.hasGateway() {
		t.Fatal("detected without the migration")
	}
	columnsOnly := build(t, func(rw *sql.DB) {
		for _, c := range dbschema.GatewayObserverColumns {
			if _, err := rw.Exec(`ALTER TABLE observers ADD COLUMN ` + c + ` TEXT`); err != nil {
				t.Fatal(err)
			}
		}
	})
	if columnsOnly.hasGateway() {
		t.Fatal("detected with the columns but no log table")
	}
	full := build(t, func(rw *sql.DB) {
		if err := dbschema.EnsureGateway(rw); err != nil {
			t.Fatal(err)
		}
	})
	if !full.hasGateway() {
		t.Fatal("not detected after the migration")
	}
}

func TestGatewayResultPoller(t *testing.T) {
	e := newGwEnv(t, nil)
	c := &Client{send: make(chan []byte, 16), release: func() {}}
	e.srv.hub.Register(c)
	defer e.srv.hub.Unregister(c)
	add := func(id, status, reason string) {
		var r interface{}
		if reason != "" {
			r = reason
		}
		if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route, payload_type, len, packet_hash, status, reason)
			VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_log), 0, ?, ?, ?, ?, 2, 0, 22, ?, ?, ?)`,
			id, accAID, gwTestObserver, e.target, gwTestSource, id, status, r); err != nil {
			t.Fatal(err)
		}
	}
	bump := func(id, status string) {
		if _, err := e.srv.db.conn.Exec(`UPDATE gateway_log SET status = ?, seq = (SELECT MAX(seq) + 1 FROM gateway_log) WHERE id = ?`, status, id); err != nil {
			t.Fatal(err)
		}
	}
	old, a, b := strings.Repeat("0", 32), strings.Repeat("a", 32), strings.Repeat("b", 32)
	add(old, gateway.StatusSent, "")
	p := &gatewayResultPoller{db: e.srv.db, hub: e.srv.hub}
	ctx := context.Background()
	p.poll(ctx) // starts at the newest row: a restart replays nothing
	add(a, gateway.StatusPublished, "")
	add(b, gateway.StatusPublishFailed, "publish_failed")
	bump(a, gateway.StatusSent)
	p.poll(ctx)
	p.poll(ctx) // nothing new
	var got []string
	for len(c.send) > 0 {
		got = append(got, string(<-c.send))
	}
	want := []string{
		`{"type":"downlink_result","data":{"id":"` + b + `","status":"publish_failed","reason":"publish_failed"}}`,
		`{"type":"downlink_result","data":{"id":"` + a + `","status":"sent"}}`,
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("broadcast\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	for _, m := range got {
		if strings.Contains(m, accAID) || strings.Contains(m, gwTestObserver) || strings.Contains(m, e.target) {
			t.Fatalf("a result names who or where: %s", m)
		}
	}

	// The log pruned empty: seq starts again at 1, below the cursor. The
	// next change still goes out, on the same tick.
	if _, err := e.srv.db.conn.Exec(`DELETE FROM gateway_log`); err != nil {
		t.Fatal(err)
	}
	p.poll(ctx)
	c2 := strings.Repeat("c", 32)
	add(c2, gateway.StatusPublished, "")
	p.poll(ctx)
	if len(c.send) != 1 {
		t.Fatalf("%d messages after the log was pruned, want 1", len(c.send))
	}
	if m := string(<-c.send); !strings.Contains(m, c2) {
		t.Fatalf("after the prune: %s", m)
	}
	p.poll(ctx)
	if len(c.send) != 0 {
		t.Fatalf("%d messages repeated", len(c.send))
	}
}

// A server restart while a page waits for a command (a deploy): the
// poller starts a minute back, so the results the ingestor logged meanwhile
// still go out, and older ones do not. A result that came in the minute
// counts, also for a command made before it.
// The replay is bounded: with 600 status changes in the last minute it
// starts at the newest 500 of them (gatewayReplayRows), so one start-up
// sends at most 500 results again, however many there were.
func TestGatewayReplayFromKeepsTheBound(t *testing.T) {
	e := newGwEnv(t, nil)
	now := int64(1_900_000_000)
	tx, err := e.srv.db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	const total, bound = 600, 500
	for i := 1; i <= total; i++ {
		id := fmt.Sprintf("%032x", i)
		if _, err := tx.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route, payload_type, len, packet_hash, status, published_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, 2, 0, 22, ?, ?, ?)`,
			id, i, now-10, accAID, gwTestObserver, e.target, gwTestSource, id, gateway.StatusPublished, now-10); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	from, err := e.srv.db.GatewayReplayFrom(context.Background(), now-gatewayReplaySeconds)
	if err != nil {
		t.Fatal(err)
	}
	if want := int64(total - bound); from != want {
		t.Fatalf("replay from seq %d, want %d: %d rows sent again", from, want, int64(total)-from)
	}
}

func TestGatewayResultPollerReplaysTheLastMinute(t *testing.T) {
	now := time.Unix(1_900_000_000, 0)
	run := func(t *testing.T, rows func(add func(id string, created int64), result func(id string, at int64))) []string {
		e := newGwEnv(t, nil)
		c := &Client{send: make(chan []byte, 16), release: func() {}}
		e.srv.hub.Register(c)
		defer e.srv.hub.Unregister(c)
		add := func(id string, created int64) {
			if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route, payload_type, len, packet_hash, status, published_at)
				VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM gateway_log), ?, ?, ?, ?, ?, 2, 0, 22, ?, ?, ?)`,
				id, created, accAID, gwTestObserver, e.target, gwTestSource, id, gateway.StatusPublished, created); err != nil {
				t.Fatal(err)
			}
		}
		result := func(id string, at int64) {
			if _, err := e.srv.db.conn.Exec(`UPDATE gateway_log SET status = ?, result_at = ?, seq = (SELECT MAX(seq) + 1 FROM gateway_log) WHERE id = ?`,
				gateway.StatusSent, at, id); err != nil {
				t.Fatal(err)
			}
		}
		rows(add, result)
		p := &gatewayResultPoller{db: e.srv.db, hub: e.srv.hub, now: func() time.Time { return now }}
		p.poll(context.Background())
		p.poll(context.Background())
		var got []string
		for len(c.send) > 0 {
			var m struct {
				Data DownlinkResult `json:"data"`
			}
			if err := json.Unmarshal(<-c.send, &m); err != nil {
				t.Fatal(err)
			}
			got = append(got, m.Data.ID[:1]+":"+m.Data.Status)
		}
		return got
	}
	id := func(ch string) string { return strings.Repeat(ch, 32) }
	t.Run("the last minute's commands", func(t *testing.T) {
		got := run(t, func(add func(string, int64), _ func(string, int64)) {
			add(id("0"), 0)
			add(id("a"), now.Unix()-120)
			add(id("b"), now.Unix()-30)
		})
		if strings.Join(got, " ") != "b:published" {
			t.Fatalf("sent again %v, want only the command of 30 s ago", got)
		}
	})
	t.Run("a result in the last minute", func(t *testing.T) {
		got := run(t, func(add func(string, int64), result func(string, int64)) {
			add(id("0"), 0)
			add(id("c"), now.Unix()-200)
			result(id("c"), now.Unix()-10)
		})
		if strings.Join(got, " ") != "c:sent" {
			t.Fatalf("sent again %v, want the result of 10 s ago", got)
		}
	})
	t.Run("nothing in the last minute", func(t *testing.T) {
		got := run(t, func(add func(string, int64), result func(string, int64)) {
			add(id("d"), now.Unix()-300)
			result(id("d"), now.Unix()-61)
		})
		if len(got) != 0 {
			t.Fatalf("sent again %v, want nothing", got)
		}
	})
}

func TestGatewayResultPollerWaitsForTheMigration(t *testing.T) {
	e := newGwEnv(t, nil)
	e.srv.db.hasGatewayFlag.v.Store(false)
	p := &gatewayResultPoller{db: e.srv.db, hub: e.srv.hub}
	p.poll(context.Background())
	if p.started {
		t.Fatal("started without the migration")
	}
	e.srv.db.hasGatewayFlag.forceTrue()
	p.poll(context.Background())
	if !p.started || p.cursor != 0 {
		t.Fatalf("started %v cursor %d", p.started, p.cursor)
	}
}

func TestStartGatewayResultsStops(t *testing.T) {
	e := newGwEnv(t, nil)
	stop := e.srv.startGatewayResults(5 * time.Millisecond)
	time.Sleep(20 * time.Millisecond)
	done := make(chan struct{})
	go func() { stop(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("stop did not return")
	}
}
