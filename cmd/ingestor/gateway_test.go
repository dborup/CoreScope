package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

const (
	gwObserver = "B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0"
	gwTarget   = "4fd099cc0e6bd4d1d1c22a0d9db8e8fb8e2b1d5e6f7a8b9c0d1e2f3a4b5c6d7e"
	gwSource   = "devauth"
	gwAccount  = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"
)

type published struct {
	topic   string
	payload []byte
}

type fakePublisher struct {
	// mu guards calls: Publish can run on a runner's goroutine (handleAs
	// publishes outside handleMu), so a reader while one is live uses
	// snapshot.
	mu    sync.Mutex
	calls []published
	err   error
	// down is a connection not open (yet): Publish fails as paho's does.
	down bool
	// onPublish, when set, runs inside Publish: an observer's result can
	// come back before the publisher returns.
	onPublish func(topic string, payload []byte)
}

func (f *fakePublisher) Publish(topic string, payload []byte) error {
	f.mu.Lock()
	f.calls = append(f.calls, published{topic, append([]byte(nil), payload...)})
	f.mu.Unlock()
	if f.down {
		return errNotConnected
	}
	if f.onPublish != nil {
		f.onPublish(topic, payload)
	}
	return f.err
}

func (f *fakePublisher) Connected() bool { return !f.down }

// snapshot is a copy of calls, taken under mu.
func (f *fakePublisher) snapshot() []published {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]published(nil), f.calls...)
}

type gwRig struct {
	t      *testing.T
	store  *Store
	runner *gatewayRunner
	pub    *fakePublisher
	queue  *channelregistry.Queue
	clock  time.Time
}

func on() *bool { b := true; return &b }

func gatewayTestConfig() *Config {
	return &Config{Accounts: &account.Config{Enabled: on()}, Gateway: &gateway.Config{Enabled: on(), Sources: []string{gwSource}}}
}

func newGwRig(t *testing.T) *gwRig {
	t.Helper()
	store := newTestStore(t)
	r := &gwRig{t: t, store: store, pub: &fakePublisher{}, clock: time.Unix(1_800_000_000, 0)}
	r.runner = newGatewayRunner(store, gatewayTestConfig().Gateway, map[string]gatewayPublisher{gwSource: r.pub})
	r.runner.now = func() time.Time { return r.clock }
	r.queue = channelregistry.NewQueue(gateway.QueueDir(store.path))
	r.observerOn(r.clock)
	r.exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, gwAccount)
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES ('link1', ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, gwAccount, gwTarget)
	// The account owns the observer's node too: the gateway sends only
	// through an observer whose node the account owns (§9).
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES ('link-obs', ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, gwAccount, strings.ToLower(gwObserver))
	return r
}

// linkObserver links observer id's node to the account (verified), as
// newGwRig does for gwObserver, so a test of another check gets past the
// ownership one. Linking one twice changes nothing.
func (r *gwRig) linkObserver(id string) {
	r.t.Helper()
	r.exec(`INSERT OR IGNORE INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES (?, ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, "link-"+strings.ToLower(id[:8]), gwAccount, strings.ToLower(id))
}

func (r *gwRig) exec(q string, args ...interface{}) {
	r.t.Helper()
	if _, err := r.store.db.Exec(q, args...); err != nil {
		r.t.Fatal(err)
	}
}

// retype is tx with its payload type bits replaced.
func retype(t *testing.T, tx string, typ byte) string {
	t.Helper()
	b, err := hex.DecodeString(tx)
	if err != nil {
		t.Fatal(err)
	}
	b[0] = b[0]&^0x3c | typ<<2
	return hex.EncodeToString(b)
}

func (r *gwRig) observerOn(at time.Time) {
	r.t.Helper()
	if err := r.store.UpsertObserverAt(gwObserver, "bench", "XXX", nil, ""); err != nil {
		r.t.Fatal(err)
	}
	d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}
	if err := r.store.UpdateObserverDownlink(gwObserver, gwSource, d, at); err != nil {
		r.t.Fatal(err)
	}
}

// packet builds an allowed packet with fresh random cipher bytes, so no two
// calls give a packet seen before.
func packet(t *testing.T, typ, route int, dest byte) string {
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

func (r *gwRig) request(tx string) gateway.Request {
	id, err := gateway.NewCommandID()
	if err != nil {
		r.t.Fatal(err)
	}
	return gateway.Request{RequestID: id, CreatedAt: r.clock.UnixMilli(), AccountID: gwAccount,
		Observer: gwObserver, Target: gwTarget, Source: gwSource, TX: tx}
}

// send queues req, runs the runner once and returns the queue result.
func (r *gwRig) send(req gateway.Request) gateway.QueueResult {
	r.t.Helper()
	if err := r.queue.EnqueueValue(req.RequestID, req, gateway.MaxQueued); err != nil {
		r.t.Fatal(err)
	}
	r.runner.RunOnce(context.Background())
	var res gateway.QueueResult
	queued, err := r.queue.LookupValue(req.RequestID, &res)
	if err != nil || queued {
		r.t.Fatalf("request %s not completed (queued %v, err %v)", req.RequestID, queued, err)
	}
	return res
}

func (r *gwRig) logRow(id string) (status, reason string, seq int64) {
	r.t.Helper()
	var rs *string
	if err := r.store.db.QueryRow(`SELECT status, reason, seq FROM gateway_log WHERE id = ?`, id).Scan(&status, &rs, &seq); err != nil {
		r.t.Fatalf("log row %s: %v", id, err)
	}
	if rs != nil {
		reason = *rs
	}
	return
}

func (r *gwRig) count(q string, args ...interface{}) int {
	r.t.Helper()
	var n int
	if err := r.store.db.QueryRow(q, args...).Scan(&n); err != nil {
		r.t.Fatal(err)
	}
	return n
}

func TestGatewayPublishesACheckedCommand(t *testing.T) {
	r := newGwRig(t)
	tx := packet(t, gateway.PayloadPath, gateway.RouteDirect, 0x4f)
	req := r.request(strings.ToLower(tx))
	res := r.send(req)
	if res.Status != gateway.StatusPublished || res.Reason != "" {
		t.Fatalf("result %+v", res)
	}
	if len(r.pub.calls) != 1 {
		t.Fatalf("%d publishes", len(r.pub.calls))
	}
	call := r.pub.calls[0]
	if call.topic != "meshcore/downlink/"+gwObserver {
		t.Fatalf("topic %q", call.topic)
	}
	var cmd gateway.Command
	if err := json.Unmarshal(call.payload, &cmd); err != nil {
		t.Fatal(err)
	}
	if cmd.V != 1 || cmd.ID != req.RequestID || cmd.TX != tx || cmd.Exp != r.clock.Unix()+30 {
		t.Fatalf("command %+v", cmd)
	}
	if strings.Contains(string(call.payload), `"raw"`) {
		t.Fatal("the command carries a raw field")
	}
	status, _, _ := r.logRow(req.RequestID)
	if status != gateway.StatusPublished {
		t.Fatalf("log status %q", status)
	}
	var route, typ, length int
	var hash string
	r.store.db.QueryRow(`SELECT route, payload_type, len, packet_hash FROM gateway_log WHERE id = ?`, req.RequestID).Scan(&route, &typ, &length, &hash)
	if route != gateway.RouteDirect || typ != gateway.PayloadPath || length != 22 || hash != ComputeContentHash(tx) {
		t.Fatalf("log header fields %d %d %d %q", route, typ, length, hash)
	}
}

func TestGatewayLogsTheAnonReqSenderKey(t *testing.T) {
	r := newGwRig(t)
	tx := packet(t, gateway.PayloadAnonReq, gateway.RouteDirect, 0x4f)
	req := r.request(tx)
	if res := r.send(req); res.Status != gateway.StatusPublished {
		t.Fatalf("result %+v", res)
	}
	var key string
	r.store.db.QueryRow(`SELECT sender_key FROM gateway_log WHERE id = ?`, req.RequestID).Scan(&key)
	if key != strings.ToUpper(tx[6:70]) {
		t.Fatalf("sender key %q", key)
	}
}

func TestGatewayRefusals(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(r *gwRig, req *gateway.Request)
		reason string
	}{
		{"request older than its TTL", func(r *gwRig, req *gateway.Request) {
			req.CreatedAt = r.clock.Add(-gateway.RequestTTL - time.Second).UnixMilli()
		}, reasonExpired},
		{"request from the future", func(r *gwRig, req *gateway.Request) {
			req.CreatedAt = r.clock.Add(gateway.RequestTTL + time.Second).UnixMilli()
		}, reasonExpired},
		{"packet breaking a rule", func(r *gwRig, req *gateway.Request) {
			req.TX = "01004f792eaef9afa7d7005c99cd690a35792ce0619b" // REQ as FLOOD
		}, "route"},
		{"CLI while allowCli is off", func(r *gwRig, req *gateway.Request) {
			req.TX = packet(r.t, gateway.PayloadTxtMsg, gateway.RouteDirect, 0x4f)
		}, reasonCliDisabled},
		{"destination hash not the target's", func(r *gwRig, req *gateway.Request) {
			req.TX = packet(r.t, gateway.PayloadReq, gateway.RouteDirect, 0x50)
		}, reasonBadRequest},
		{"source not configured", func(r *gwRig, req *gateway.Request) { req.Source = "other" }, reasonNoSource},
		{"publisher for a source not in gateway.sources", func(r *gwRig, req *gateway.Request) {
			r.runner.publishers["other"] = r.pub
			req.Source = "other"
		}, reasonNoSource},
		{"observer reported off", func(r *gwRig, req *gateway.Request) {
			d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOff}
			r.store.UpdateObserverDownlink(gwObserver, gwSource, d, r.clock)
		}, reasonObserver},
		{"observer state stale", func(r *gwRig, req *gateway.Request) {
			r.observerOn(r.clock.Add(-16 * time.Minute))
		}, reasonObserver},
		{"observer on through another source", func(r *gwRig, req *gateway.Request) {
			d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}
			r.store.UpdateObserverDownlink(gwObserver, "elsewhere", d, r.clock)
		}, reasonObserver},
		{"observer speaks a newer version", func(r *gwRig, req *gateway.Request) {
			d := &gateway.DownlinkStatus{V: 2, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}
			r.store.UpdateObserverDownlink(gwObserver, gwSource, d, r.clock)
		}, reasonObserver},
		{"unknown observer", func(r *gwRig, req *gateway.Request) {
			req.Observer = strings.Repeat("A", 64)
			r.linkObserver(req.Observer) // owned, so its state decides
		}, reasonObserver},
		// Every command goes only through an observer whose node the
		// account owns, and that link may have ended since the server's
		// check (§9).
		{"observer not linked", func(r *gwRig, req *gateway.Request) {
			r.exec(`DELETE FROM account_node_links WHERE link_id = 'link-obs'`)
		}, gateway.ReasonObserverNotOwned},
		{"observer link ended since the server's check", func(r *gwRig, req *gateway.Request) {
			r.exec(`UPDATE account_node_links SET status = 'removed', ended_at = 2, ended_by = 'admin' WHERE link_id = 'link-obs'`)
		}, gateway.ReasonObserverNotOwned},
		{"observer link only self-reported", func(r *gwRig, req *gateway.Request) {
			r.exec(`UPDATE account_node_links SET tier = 'self_reported', proof_hash = NULL WHERE link_id = 'link-obs'`)
		}, gateway.ReasonObserverNotOwned},
		{"observer owned by another account", func(r *gwRig, req *gateway.Request) {
			r.exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, strings.Repeat("e", 32))
			r.exec(`UPDATE account_node_links SET account_id = ? WHERE link_id = 'link-obs'`, strings.Repeat("e", 32))
		}, gateway.ReasonObserverNotOwned},
		{"packet heard on air before", func(r *gwRig, req *gateway.Request) {
			r.exec(`INSERT INTO transmissions (raw_hex, hash, first_seen) VALUES (?, ?, '2026-01-01')`,
				req.TX, ComputeContentHash(req.TX))
		}, reasonSeen},
		// The MAC covers only the ciphertext, so a REQ heard on air can be
		// replayed as a PATH, a TXT_MSG or a RESPONSE.
		{"packet heard on air as another type", func(r *gwRig, req *gateway.Request) {
			heard := retype(r.t, req.TX, gateway.PayloadResponse)
			r.exec(`INSERT INTO transmissions (raw_hex, hash, first_seen) VALUES (?, ?, '2026-01-01')`,
				heard, ComputeContentHash(heard))
		}, reasonSeen},
		{"link ended since the server's check", func(r *gwRig, req *gateway.Request) {
			r.exec(`UPDATE account_node_links SET status = 'removed', ended_at = 2, ended_by = 'admin'`)
		}, reasonNotOwner},
		{"link only self-reported", func(r *gwRig, req *gateway.Request) {
			r.exec(`UPDATE account_node_links SET tier = 'self_reported', proof_hash = NULL`)
		}, reasonNotOwner},
		{"another account's link", func(r *gwRig, req *gateway.Request) { req.AccountID = strings.Repeat("c", 32) }, reasonNotOwner},
		{"observer blacklisted", func(r *gwRig, req *gateway.Request) {
			r.runner.blacklisted = func(id string) bool { return strings.EqualFold(id, gwObserver) }
		}, reasonObserver},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newGwRig(t)
			req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
			c.setup(r, &req)
			res := r.send(req)
			if res.Status != gateway.StatusRefused || res.Reason != c.reason {
				t.Fatalf("result %+v, want refused %q", res, c.reason)
			}
			if len(r.pub.calls) != 0 {
				t.Fatal("a refused request was published")
			}
			if status, reason, _ := r.logRow(req.RequestID); status != gateway.StatusRefused || reason != c.reason {
				t.Fatalf("log %q %q", status, reason)
			}
		})
	}
}

// Observer ids are stored as their topic spelled them.
func TestGatewayObserverStoredInLowercase(t *testing.T) {
	r := newGwRig(t)
	low := strings.ToLower(strings.Repeat("E1", 32))
	r.linkObserver(low)
	if err := r.store.UpsertObserverAt(low, "low", "XXX", nil, ""); err != nil {
		t.Fatal(err)
	}
	d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}
	if err := r.store.UpdateObserverDownlink(low, gwSource, d, r.clock); err != nil {
		t.Fatal(err)
	}
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	req.Observer = strings.ToUpper(low)
	if res := r.send(req); res.Status != gateway.StatusPublished {
		t.Fatalf("result %+v", res)
	}
	msg := newMockMsg("meshcore/AAR/"+low+"/txresult", resultJSON(low, req.RequestID, "sent"))
	handleMessage(r.store, "test", MQTTSource{Name: gwSource}, msg, nil, nil, gatewayTestConfig())
	if status, _, _ := r.logRow(req.RequestID); status != gateway.StatusSent {
		t.Fatalf("log status %q", status)
	}
	if n := r.count(`SELECT downlink_left_ms FROM observers WHERE id = ?`, low); n != 19696 {
		t.Fatalf("observer budget left %d", n)
	}
}

func TestGatewayRefusesAReplayOfItsOwnCommand(t *testing.T) {
	r := newGwRig(t)
	tx := packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f)
	if res := r.send(r.request(tx)); res.Status != gateway.StatusPublished {
		t.Fatalf("first %+v", res)
	}
	r.clock = r.clock.Add(time.Minute)
	r.observerOn(r.clock)
	if res := r.send(r.request(tx)); res.Reason != reasonSeen {
		t.Fatalf("replay %+v", res)
	}
	r.clock = r.clock.Add(time.Minute)
	r.observerOn(r.clock)
	if res := r.send(r.request(retype(t, tx, gateway.PayloadPath))); res.Reason != reasonSeen {
		t.Fatalf("replay as a PATH %+v", res)
	}
}

func TestGatewayVariantHashes(t *testing.T) {
	tx := packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f)
	b, _ := hex.DecodeString(tx)
	hs := variantHashes(b)
	if len(hs) != 4 {
		t.Fatalf("%d hashes for a REQ", len(hs))
	}
	want := map[string]bool{}
	for _, typ := range []byte{gateway.PayloadReq, gateway.PayloadResponse, gateway.PayloadTxtMsg, gateway.PayloadPath} {
		want[ComputeContentHash(retype(t, tx, typ))] = true
	}
	for _, h := range hs {
		if !want[h] {
			t.Fatalf("unexpected hash %q", h)
		}
		delete(want, h)
	}
	anon, _ := hex.DecodeString(packet(t, gateway.PayloadAnonReq, gateway.RouteDirect, 0x4f))
	if hs := variantHashes(anon); len(hs) != 1 || hs[0] != ComputeContentHash(hex.EncodeToString(anon)) {
		t.Fatalf("ANON_REQ hashes %v", hs)
	}
}

func TestGatewayObserverSpacing(t *testing.T) {
	r := newGwRig(t)
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("first %+v", res)
	}
	r.clock = r.clock.Add(2 * time.Second)
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Reason != reasonObserverBusy {
		t.Fatalf("second within 3 s %+v", res)
	}
	r.clock = r.clock.Add(time.Second)
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("third after 3 s %+v", res)
	}
}

func seedSent(t *testing.T, s *Store, n int, account, observer string, at int64) {
	t.Helper()
	for i := 0; i < n; i++ {
		id, _ := gateway.NewCommandID()
		e := gatewayLogEntry{ID: id, CreatedAt: at, AccountID: account, Observer: observer, Target: gwTarget, Source: gwSource,
			Route: 2, Len: 22, PacketHash: id[:16], Status: gateway.StatusPublished, PublishedAt: at}
		if err := s.InsertGatewayLog(context.Background(), e); err != nil {
			t.Fatal(err)
		}
	}
}

func TestGatewayAccountLimit(t *testing.T) {
	r := newGwRig(t)
	other := strings.Repeat("B", 64)
	seedSent(t, r.store, 60, gwAccount, other, r.clock.Add(-30*time.Minute).Unix())
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Reason != reasonAccountLimit {
		t.Fatalf("61st in an hour %+v", res)
	}
	r.clock = r.clock.Add(31 * time.Minute)
	r.observerOn(r.clock)
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("after the hour %+v", res)
	}
}

func TestGatewayInstanceLimit(t *testing.T) {
	r := newGwRig(t)
	seedSent(t, r.store, 600, "someone-else", strings.Repeat("C", 64), r.clock.Add(-10*time.Minute).Unix())
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Reason != reasonInstanceCap {
		t.Fatalf("601st in an hour %+v", res)
	}
}

func TestGatewayFloodLoginLimit(t *testing.T) {
	r := newGwRig(t)
	if res := r.send(r.request(packet(t, gateway.PayloadAnonReq, gateway.RouteFlood, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("first flood %+v", res)
	}
	r.clock = r.clock.Add(5 * time.Minute)
	r.observerOn(r.clock)
	if res := r.send(r.request(packet(t, gateway.PayloadAnonReq, gateway.RouteFlood, 0x4f))); res.Reason != reasonFloodLimit {
		t.Fatalf("second flood within 10 min %+v", res)
	}
	if res := r.send(r.request(packet(t, gateway.PayloadAnonReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("a direct login is not a flood %+v", res)
	}
	r.clock = r.clock.Add(6 * time.Minute)
	r.observerOn(r.clock)
	if res := r.send(r.request(packet(t, gateway.PayloadAnonReq, gateway.RouteFlood, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("flood after 10 min %+v", res)
	}
}

func TestGatewayPublishFailure(t *testing.T) {
	r := newGwRig(t)
	r.pub.err = errors.New("broker gone")
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	if res := r.send(req); res.Status != gateway.StatusPublishFailed {
		t.Fatalf("result %+v", res)
	}
	if status, reason, _ := r.logRow(req.RequestID); status != gateway.StatusPublishFailed || reason != reasonPublish {
		t.Fatalf("log %q %q", status, reason)
	}
}

func TestGatewayDiscardsAnUnreadableQueueFile(t *testing.T) {
	r := newGwRig(t)
	bad := map[string]interface{}{"requestId": "0123456789abcdef0123456789abcdef", "createdAt": r.clock.UnixMilli(), "tx": "zz"}
	if err := r.queue.EnqueueValue("0123456789abcdef0123456789abcdef", bad, gateway.MaxQueued); err != nil {
		t.Fatal(err)
	}
	r.runner.RunOnce(context.Background())
	var res gateway.QueueResult
	r.queue.LookupValue("0123456789abcdef0123456789abcdef", &res)
	if res.Status != gateway.StatusRefused || res.Reason != reasonBadRequest || len(r.pub.calls) != 0 {
		t.Fatalf("result %+v, %d publishes", res, len(r.pub.calls))
	}
}

// --- results ----------------------------------------------------------------

func resultJSON(observer, id, status string) string {
	return `{"v":1,"origin_id":"` + observer + `","id":"` + id + `","status":"` + status +
		`","reason":"","airtime_ms":304,"left_ms":19696,"at":1800000001}`
}

func TestGatewayResultUpdatesTheLog(t *testing.T) {
	r := newGwRig(t)
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	r.send(req)
	_, _, seqBefore := r.logRow(req.RequestID)
	cfg := gatewayTestConfig()
	msg := newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", resultJSON(gwObserver, req.RequestID, "sent"))
	handleMessage(r.store, "test", MQTTSource{Name: gwSource}, msg, nil, nil, cfg)
	status, _, seq := r.logRow(req.RequestID)
	if status != gateway.StatusSent || seq <= seqBefore {
		t.Fatalf("status %q seq %d (was %d)", status, seq, seqBefore)
	}
	var airtime, left int64
	r.store.db.QueryRow(`SELECT airtime_ms, left_ms FROM gateway_log WHERE id = ?`, req.RequestID).Scan(&airtime, &left)
	if airtime != 304 || left != 19696 {
		t.Fatalf("airtime %d left %d", airtime, left)
	}
	if n := r.count(`SELECT downlink_left_ms FROM observers WHERE id = ?`, gwObserver); n != 19696 {
		t.Fatalf("observer budget left %d", n)
	}
	// A second result for the same command is ignored.
	handleMessage(r.store, "test", MQTTSource{Name: gwSource}, newMockMsg("meshcore/AAR/"+gwObserver+"/txresult",
		resultJSON(gwObserver, req.RequestID, "failed")), nil, nil, cfg)
	if status, _, _ := r.logRow(req.RequestID); status != gateway.StatusSent {
		t.Fatalf("second result overwrote the first: %q", status)
	}
}

func TestGatewayResultFromTheWrongObserverIsIgnored(t *testing.T) {
	r := newGwRig(t)
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	r.send(req)
	other := strings.Repeat("D", 64)
	cfg := gatewayTestConfig()
	for _, m := range []*mockMessage{
		newMockMsg("meshcore/AAR/"+other+"/txresult", resultJSON(other, req.RequestID, "sent")),
		newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", resultJSON(other, req.RequestID, "sent")),
		newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", resultJSON(gwObserver, req.RequestID, "bogus")),
		newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", resultJSON(gwObserver, "0000", "sent")),
	} {
		handleMessage(r.store, "test", MQTTSource{Name: gwSource}, m, nil, nil, cfg)
	}
	if status, _, _ := r.logRow(req.RequestID); status != gateway.StatusPublished {
		t.Fatalf("a foreign or malformed result changed the log: %q", status)
	}
}

func TestGatewayResultThroughAnotherSourceIsIgnored(t *testing.T) {
	r := newGwRig(t)
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	r.send(req)
	msg := newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", resultJSON(gwObserver, req.RequestID, "sent"))
	handleMessage(r.store, "test", MQTTSource{Name: "elsewhere"}, msg, nil, nil, gatewayTestConfig())
	if status, _, _ := r.logRow(req.RequestID); status != gateway.StatusPublished {
		t.Fatalf("a result through another source changed the log: %q", status)
	}
}

func TestGatewayResultIsSanitized(t *testing.T) {
	r := newGwRig(t)
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	r.send(req)
	body := `{"v":1,"origin_id":"` + gwObserver + `","id":"` + req.RequestID +
		`","status":"failed","reason":"<img src=x onerror=alert(1)>","airtime_ms":-5,"left_ms":99999999999,"at":1}`
	handleMessage(r.store, "test", MQTTSource{Name: gwSource}, newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", body), nil, nil, gatewayTestConfig())
	status, reason, _ := r.logRow(req.RequestID)
	var airtime, left int64
	r.store.db.QueryRow(`SELECT airtime_ms, left_ms FROM gateway_log WHERE id = ?`, req.RequestID).Scan(&airtime, &left)
	if status != gateway.StatusFailed || reason != "" || airtime != 0 || left != gateway.MaxResultMs {
		t.Fatalf("stored %q %q %d %d", status, reason, airtime, left)
	}
}

func TestGatewayPublishFailureNeverOverwritesAResult(t *testing.T) {
	r := newGwRig(t)
	req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	r.send(req)
	handleMessage(r.store, "test", MQTTSource{Name: gwSource}, newMockMsg("meshcore/AAR/"+gwObserver+"/txresult",
		resultJSON(gwObserver, req.RequestID, "sent")), nil, nil, gatewayTestConfig())
	if err := r.store.MarkGatewayPublishFailed(context.Background(), req.RequestID, reasonPublish); err != nil {
		t.Fatal(err)
	}
	if status, _, _ := r.logRow(req.RequestID); status != gateway.StatusSent {
		t.Fatalf("publish_failed overwrote the result: %q", status)
	}

	// A refused request has no result either, and stays refused.
	refused := r.request(packet(t, gateway.PayloadTxtMsg, gateway.RouteDirect, 0x4f))
	if res := r.send(refused); res.Status != gateway.StatusRefused {
		t.Fatalf("CLI request %+v, want refused", res)
	}
	_, _, seq := r.logRow(refused.RequestID)
	if err := r.store.MarkGatewayPublishFailed(context.Background(), refused.RequestID, reasonPublish); err != nil {
		t.Fatal(err)
	}
	if status, reason, after := r.logRow(refused.RequestID); status != gateway.StatusRefused || reason != reasonCliDisabled || after != seq {
		t.Fatalf("a refused row became %q %q (seq %d → %d)", status, reason, seq, after)
	}
}

func TestTxResultIsNeverStoredAsAPacket(t *testing.T) {
	store := newTestStore(t)
	raw := "22004f797fe9b912b15e3027a8e46b4b2a1095ba1299"
	for _, cfg := range []*Config{{}, gatewayTestConfig()} {
		msg := newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", `{"raw":"`+raw+`","origin_id":"`+gwObserver+`"}`)
		handleMessage(store, "test", MQTTSource{Name: gwSource}, msg, nil, nil, cfg)
	}
	var n int
	store.db.QueryRow(`SELECT COUNT(*) FROM transmissions`).Scan(&n)
	if n != 0 {
		t.Fatalf("%d transmissions from a txresult topic", n)
	}
}

func TestDownlinkTopicIsNeverIngested(t *testing.T) {
	store := newTestStore(t)
	raw := "22004f797fe9b912b15e3027a8e46b4b2a1095ba1299"
	msg := newMockMsg("meshcore/downlink/"+gwObserver, `{"raw":"`+raw+`","v":1}`)
	handleMessage(store, "test", MQTTSource{Name: gwSource}, msg, nil, nil, gatewayTestConfig())
	var n int
	store.db.QueryRow(`SELECT COUNT(*) FROM transmissions`).Scan(&n)
	if n != 0 {
		t.Fatalf("%d transmissions from a downlink topic", n)
	}
	store.db.QueryRow(`SELECT COUNT(*) FROM observers`).Scan(&n)
	if n != 0 {
		t.Fatalf("a downlink topic created %d observers", n)
	}
}

// --- observer status ----------------------------------------------------------

func statusJSON(downlink string) string { return statusFrom(gwObserver, downlink) }

func statusFrom(origin, downlink string) string {
	now := time.Now().UTC().Format(time.RFC3339)
	s := `{"status":"online","origin":"bench","origin_id":"` + origin + `","timestamp":"` + now + `"`
	if downlink != "" {
		s += `,"downlink":` + downlink
	}
	return s + `}`
}

func downlinkState(t *testing.T, s *Store) (state *string, source *string, left *int64) {
	t.Helper()
	if err := s.db.QueryRow(`SELECT downlink_state, downlink_source, downlink_left_ms FROM observers WHERE id = ?`, gwObserver).
		Scan(&state, &source, &left); err != nil {
		t.Fatal(err)
	}
	return
}

func showDownlink(state, source *string, left *int64) string {
	str := func(p *string) string {
		if p == nil {
			return "NULL"
		}
		return *p
	}
	l := "NULL"
	if left != nil {
		l = strconv.FormatInt(*left, 10)
	}
	return "state " + str(state) + ", source " + str(source) + ", left " + l
}

func TestStatusDownlinkIsStoredWhileTheGatewayIsOn(t *testing.T) {
	store := newTestStore(t)
	obj := `{"v":1,"state":"on","budget_ms":36000,"left_ms":35000}`
	handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg("meshcore/AAR/"+gwObserver+"/status", statusJSON(obj)), nil, nil, gatewayTestConfig())
	state, source, left := downlinkState(t, store)
	if state == nil || *state != "on" || source == nil || *source != gwSource || left == nil || *left != 35000 {
		t.Fatalf("stored %v %v %v", state, source, left)
	}
}

func downlinkCLI(t *testing.T, s *Store) *int64 {
	t.Helper()
	var cli *int64
	if err := s.db.QueryRow(`SELECT downlink_cli FROM observers WHERE id = ?`, gwObserver).Scan(&cli); err != nil {
		t.Fatal(err)
	}
	return cli
}

// §6 (phase 2): cli is stored as reported, and only a JSON true counts. A
// status that leaves it out stores false, so a slot whose filter stopped
// passing TXT_MSG never keeps an old true. A cli that is not a boolean makes
// the object malformed, which clears the state like any other bad field.
func TestStatusDownlinkStoresCli(t *testing.T) {
	topic := "meshcore/AAR/" + gwObserver + "/status"
	store := newTestStore(t)
	cfg := gatewayTestConfig()
	send := func(obj string) {
		handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg(topic, statusJSON(obj)), nil, nil, cfg)
	}
	steps := []struct {
		obj   string
		state string // "" = cleared
		cli   int64  // -1 = NULL
	}{
		{`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":true}`, "on", 1},
		{`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":false}`, "on", 0},
		{`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":true}`, "on", 1},
		{`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000}`, "on", 0}, // an older Scout
		{`{"v":1,"state":"no_uploads","budget_ms":36000,"left_ms":35000,"cli":true}`, "no_uploads", 1},
		{`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":"true"}`, "", -1},
		{`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":true}`, "on", 1},
		{`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":1}`, "", -1},
		{`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":true}`, "on", 1},
		{``, "", -1}, // downlink turned off: no object
	}
	for i, st := range steps {
		send(st.obj)
		state, _, _ := downlinkState(t, store)
		cli := downlinkCLI(t, store)
		gotState := ""
		if state != nil {
			gotState = *state
		}
		gotCLI := int64(-1)
		if cli != nil {
			gotCLI = *cli
		}
		if gotState != st.state || gotCLI != st.cli {
			t.Fatalf("step %d %s: state %q cli %d, want %q %d", i, st.obj, gotState, gotCLI, st.state, st.cli)
		}
	}
}

func TestStatusDownlinkIsNotStored(t *testing.T) {
	obj := `{"v":1,"state":"on","budget_ms":36000,"left_ms":35000}`
	topic := "meshcore/AAR/" + gwObserver + "/status"
	cases := []struct {
		name   string
		cfg    *Config
		source string
		msg    *mockMessage
	}{
		{"gateway off", &Config{}, gwSource, newMockMsg(topic, statusJSON(obj))},
		{"retained status", gatewayTestConfig(), gwSource, &mockMessage{topic: topic, payload: []byte(statusJSON(obj)), retained: true}},
		{"unknown state", gatewayTestConfig(), gwSource, newMockMsg(topic, statusJSON(`{"v":1,"state":"maybe"}`))},
		{"no object", gatewayTestConfig(), gwSource, newMockMsg(topic, statusJSON(""))},
		{"through a source that is not a downlink source", gatewayTestConfig(), "elsewhere", newMockMsg(topic, statusJSON(obj))},
		{"origin_id of another observer", gatewayTestConfig(), gwSource, newMockMsg(topic, statusFrom(strings.Repeat("D", 64), obj))},
		{"no origin_id", gatewayTestConfig(), gwSource, newMockMsg(topic, statusFrom("", obj))},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			store := newTestStore(t)
			// A retained status never creates the observer, so it exists first.
			if err := store.UpsertObserverAt(gwObserver, "bench", "XXX", nil, ""); err != nil {
				t.Fatal(err)
			}
			handleMessage(store, "test", MQTTSource{Name: c.source}, c.msg, nil, nil, c.cfg)
			if state, _, _ := downlinkState(t, store); state != nil {
				t.Fatalf("downlink state stored: %q", *state)
			}
		})
	}
}

// The firmware puts the downlink object only on the status of the slot that
// has downlink, and on none once the owner turns it off. A live status from
// that observer through the same source without a usable object therefore
// clears the state at once (§6: no object means no support), instead of
// leaving the last "on" usable until it ages out.
func TestStatusWithoutDownlinkClearsTheState(t *testing.T) {
	topic := "meshcore/AAR/" + gwObserver + "/status"
	cases := []struct {
		name    string
		payload string
	}{
		{"no object", statusJSON("")},
		{"unknown state", statusJSON(`{"v":1,"state":"maybe"}`)},
		{"not an object", statusJSON(`"on"`)},
		{"origin_id in lowercase", statusFrom(strings.ToLower(gwObserver), "")},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			store := newTestStore(t)
			cfg := gatewayTestConfig()
			handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg(topic, statusJSON(`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000}`)), nil, nil, cfg)
			if state, _, _ := downlinkState(t, store); state == nil || *state != "on" {
				t.Fatalf("setup: state %v", state)
			}
			handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg(topic, c.payload), nil, nil, cfg)
			if state, source, left := downlinkState(t, store); state != nil || source != nil || left != nil {
				t.Fatalf("still stored: %s", showDownlink(state, source, left))
			}
			d, err := store.ObserverDownlink(context.Background(), gwObserver)
			if err != nil || d.State != "" {
				t.Fatalf("the gateway still sees %+v (%v)", d, err)
			}
		})
	}
}

// Ids are stored as the topic spelled them, and the gateway reads both
// spellings, so the clear covers both.
func TestStatusWithoutDownlinkClearsBothSpellings(t *testing.T) {
	store := newTestStore(t)
	cfg := gatewayTestConfig()
	low := strings.ToLower(gwObserver)
	obj := `{"v":1,"state":"on","budget_ms":36000,"left_ms":35000}`
	handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg("meshcore/AAR/"+low+"/status", statusJSON(obj)), nil, nil, cfg)
	handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg("meshcore/AAR/"+gwObserver+"/status", statusJSON("")), nil, nil, cfg)
	var n int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM observers WHERE id IN (?, ?) AND downlink_state IS NOT NULL`, gwObserver, low).Scan(&n); err != nil || n != 0 {
		t.Fatalf("%d rows still have a state (%v)", n, err)
	}
	if d, err := store.ObserverDownlink(context.Background(), gwObserver); err != nil || d.State != "" {
		t.Fatalf("the gateway still sees %+v (%v)", d, err)
	}
}

// What may not clear a stored state: a status that is not live, one that
// does not prove it is the topic's observer, and one through any source but
// the one the state came through. The other slots of an observer with
// downlink never carry the object, so a status from one of them, even
// through another configured downlink source, says nothing about it.
func TestStatusWithoutDownlinkKeepsTheState(t *testing.T) {
	topic := "meshcore/AAR/" + gwObserver + "/status"
	twoSources := gatewayTestConfig()
	twoSources.Gateway.Sources = append(twoSources.Gateway.Sources, "second")
	cases := []struct {
		name   string
		cfg    *Config
		source string
		msg    *mockMessage
	}{
		{"retained status", gatewayTestConfig(), gwSource, &mockMessage{topic: topic, payload: []byte(statusJSON("")), retained: true}},
		{"through a source that is not a downlink source", gatewayTestConfig(), "elsewhere", newMockMsg(topic, statusJSON(""))},
		{"through another downlink source", twoSources, "second", newMockMsg(topic, statusJSON(""))},
		{"origin_id of another observer", gatewayTestConfig(), gwSource, newMockMsg(topic, statusFrom(strings.Repeat("D", 64), ""))},
		{"no origin_id", gatewayTestConfig(), gwSource, newMockMsg(topic, statusFrom("", ""))},
		{"gateway off", &Config{}, gwSource, newMockMsg(topic, statusJSON(""))},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			store := newTestStore(t)
			handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg(topic, statusJSON(`{"v":1,"state":"on","budget_ms":36000,"left_ms":35000}`)), nil, nil, twoSources)
			handleMessage(store, "test", MQTTSource{Name: c.source}, c.msg, nil, nil, c.cfg)
			state, source, left := downlinkState(t, store)
			if state == nil || *state != "on" || source == nil || *source != gwSource || left == nil || *left != 35000 {
				t.Fatalf("state changed: %s", showDownlink(state, source, left))
			}
		})
	}
}

func TestGatewayPruneDropsOldLogRows(t *testing.T) {
	r := newGwRig(t)
	seedSent(t, r.store, 3, gwAccount, gwObserver, r.clock.Add(-31*24*time.Hour).Unix())
	seedSent(t, r.store, 2, gwAccount, gwObserver, r.clock.Add(-29*24*time.Hour).Unix())
	r.runner.Prune(context.Background())
	if n := r.count(`SELECT COUNT(*) FROM gateway_log`); n != 2 {
		t.Fatalf("%d rows left, want 2", n)
	}
}

func TestGatewayLogRetentionRunsWhileTheGatewayIsOff(t *testing.T) {
	store := newTestStore(t)
	now := time.Now()
	seedSent(t, store, 3, gwAccount, gwObserver, now.Add(-31*24*time.Hour).Unix())
	seedSent(t, store, 2, gwAccount, gwObserver, now.Add(-29*24*time.Hour).Unix())
	stop := startGatewayLogRetention(store, (&Config{}).Gateway.Limits().LogRetention, time.Hour)
	defer stop()
	deadline := time.Now().Add(5 * time.Second)
	for {
		var n int
		store.db.QueryRow(`SELECT COUNT(*) FROM gateway_log`).Scan(&n)
		if n == 2 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d rows left, want 2", n)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// --- publishers ---------------------------------------------------------------

func TestGatewaySourcesSkipsAmbiguousAndUnconfiguredNames(t *testing.T) {
	gw := &gateway.Config{Sources: []string{"a", "b", "c"}}
	got := gatewaySources(gw, []MQTTSource{{Name: "a"}, {Name: "b"}, {Name: "b"}, {Name: "d"}, {Name: ""}})
	if len(got) != 1 || got[0].Name != "a" {
		t.Fatalf("sources %+v, want only a", got)
	}
}

func TestGatewayClientOptionsKeepNothingToResend(t *testing.T) {
	for _, c := range []struct {
		clientID string
		ok       func(string) bool
	}{
		{"ingest-1", func(id string) bool { return id == "ingest-1-gw" }},
		{"   ", func(id string) bool {
			return strings.HasPrefix(id, "corescope-devauth-") && strings.HasSuffix(id, "-gw")
		}},
		{"", func(id string) bool {
			return strings.HasPrefix(id, "corescope-devauth-") && strings.HasSuffix(id, "-gw")
		}},
	} {
		opts := gatewayClientOptions(MQTTSource{Name: "devauth", Broker: "tcp://127.0.0.1:1883", ClientID: c.clientID})
		if _, ok := opts.Store.(noStore); !ok {
			t.Fatalf("store %T, want noStore", opts.Store)
		}
		if !opts.CleanSession {
			t.Fatal("not a clean session")
		}
		if !c.ok(opts.ClientID) {
			t.Fatalf("client id %q for clientId %q", opts.ClientID, c.clientID)
		}
	}
	var s noStore
	s.Open()
	s.Put("k", nil)
	if s.Get("k") != nil || len(s.All()) != 0 {
		t.Fatal("noStore kept a message")
	}
	s.Del("k")
	s.Reset()
	s.Close()
}

// A paho publisher that has not connected (yet) says so, which the telemetry
// runner waits on, and its Publish fails at once without sending.
func TestGatewayPahoPublisherNotConnected(t *testing.T) {
	opts := gatewayClientOptions(MQTTSource{Name: "devauth", Broker: "tcp://127.0.0.1:1", ClientID: "ingest-1"})
	p := &pahoPublisher{client: mqtt.NewClient(opts), timeout: time.Second}
	if p.Connected() {
		t.Fatal("connected before Connect")
	}
	if err := p.Publish(gateway.CommandTopic(gwObserver), []byte("{}")); !errors.Is(err, errNotConnected) {
		t.Fatalf("publish %v", err)
	}
}

// doneToken is a paho token that has ended with err.
type doneToken struct{ err error }

func (doneToken) Wait() bool                     { return true }
func (doneToken) WaitTimeout(time.Duration) bool { return true }
func (doneToken) Done() <-chan struct{}          { c := make(chan struct{}); close(c); return c }
func (d doneToken) Error() error                 { return d.err }

// openClient is a paho client whose connection reads as open and whose
// publish ends at once with err: a connection that went between
// Connected() and Publish answers paho's ErrNotConnected so, before it
// writes anything.
type openClient struct {
	mqtt.Client
	err error
}

func (openClient) IsConnectionOpen() bool { return true }
func (c openClient) Publish(string, byte, bool, interface{}) mqtt.Token {
	return doneToken{c.err}
}

// That answer is a publish no broker got (errNotConnected, so its slot goes
// back); any other error stays as it is.
func TestGatewayPahoPublisherMapsANotConnectedAnswer(t *testing.T) {
	p := &pahoPublisher{client: openClient{err: mqtt.ErrNotConnected}, timeout: time.Second}
	if err := p.Publish(gateway.CommandTopic(gwObserver), []byte("{}")); !errors.Is(err, errNotConnected) {
		t.Fatalf("paho's not connected: %v", err)
	}
	other := errors.New("broker said no")
	p.client = openClient{err: other}
	if err := p.Publish(gateway.CommandTopic(gwObserver), []byte("{}")); err != other {
		t.Fatalf("another error: %v", err)
	}
	p.client = openClient{}
	if err := p.Publish(gateway.CommandTopic(gwObserver), []byte("{}")); err != nil {
		t.Fatalf("published: %v", err)
	}
}

func TestGatewayEnabledNeedsAccounts(t *testing.T) {
	c := gatewayTestConfig()
	if !c.GatewayEnabled() {
		t.Fatal("both on")
	}
	c.Accounts.Enabled = nil
	if c.GatewayEnabled() {
		t.Fatal("gateway without accounts")
	}
	if (&Config{}).GatewayEnabled() || (*Config)(nil).GatewayEnabled() {
		t.Fatal("empty config")
	}
}
