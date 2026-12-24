package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// telRig is a gateway rig with background telemetry, MeshView's key and a
// repeater (with its own key, so it can answer) opted in by its owner.
type telRig struct {
	*gwRig
	tr       *telemetryRunner
	me       *gateway.Identity
	rep      *gateway.Identity
	repHex   string
	secret   []byte // the repeater's side of the shared secret
	randByte byte
}

func seedOf(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

func newTelRig(t *testing.T) *telRig {
	t.Helper()
	r := &telRig{gwRig: newGwRig(t)}
	var err error
	if r.me, err = gateway.IdentityFromSeed(seedOf(0x22)); err != nil {
		t.Fatal(err)
	}
	if r.rep, err = gateway.IdentityFromSeed(seedOf(0x11)); err != nil {
		t.Fatal(err)
	}
	if r.me.PubKey[0] == r.rep.PubKey[0] {
		t.Fatal("pick other seeds: the hashes collide")
	}
	if r.secret, err = r.rep.SharedSecret(r.me.PubKey[:]); err != nil {
		t.Fatal(err)
	}
	r.repHex = hex.EncodeToString(r.rep.PubKey[:])
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES ('link-rep', ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, gwAccount, r.repHex)
	r.exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, 'rep', 'repeater')`, r.repHex)
	r.tr = newTelemetryRunner(r.runner, r.me)
	// The sensors alone: the status along with them is tested in
	// gateway_telemetry_status_test.go, the daily requests in
	// gateway_telemetry_daily_test.go.
	r.tr.status = false
	r.tr.dailyEvery = 0
	r.tr.random = func(b []byte) error {
		for i := range b {
			r.randByte++
			b[i] = r.randByte
		}
		return nil
	}
	return r
}

// optIn queues an opt-in (or out) and applies it.
func (r *telRig) optIn(on bool, observer string, mod ...func(*gateway.TelemetryRequest)) gateway.QueueResult {
	r.t.Helper()
	id, err := gateway.NewCommandID()
	if err != nil {
		r.t.Fatal(err)
	}
	req := gateway.TelemetryRequest{RequestID: id, CreatedAt: r.clock.UnixMilli(), AccountID: gwAccount, Target: r.repHex, On: on}
	if on {
		req.Observer = observer
	}
	for _, m := range mod {
		m(&req)
	}
	if err := r.tr.queue.EnqueueValue(req.RequestID, req, gateway.MaxQueued); err != nil {
		r.t.Fatal(err)
	}
	r.tr.applyQueue(context.Background())
	var res gateway.QueueResult
	queued, err := r.tr.queue.LookupValue(req.RequestID, &res)
	if err != nil || queued {
		r.t.Fatalf("opt-in %s not completed (queued %v, err %v)", req.RequestID, queued, err)
	}
	return res
}

func (r *telRig) mustOptIn() {
	r.t.Helper()
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK {
		r.t.Fatalf("opt-in %+v", res)
	}
}

// tick moves the clock, keeps the observer fresh and runs the runner once.
func (r *telRig) tick(d time.Duration) {
	r.t.Helper()
	r.clock = r.clock.Add(d)
	r.observerOn(r.clock)
	r.tr.RunOnce(context.Background())
}

// lastTX is the packet of the last published command, opened by the
// repeater: its type, route and plaintext (nil if the MAC fails). An
// ANON_REQ (the clock) carries our whole key where the others carry its hash.
func (r *telRig) lastTX() (raw []byte, ptype, route int, plain []byte) {
	r.t.Helper()
	if len(r.pub.calls) == 0 {
		r.t.Fatal("nothing published")
	}
	var cmd gateway.Command
	if err := json.Unmarshal(r.pub.calls[len(r.pub.calls)-1].payload, &cmd); err != nil {
		r.t.Fatal(err)
	}
	raw, err := hex.DecodeString(cmd.TX)
	if err != nil {
		r.t.Fatal(err)
	}
	ptype = int(raw[0]>>2) & 0x0F
	sealedAt := 4
	if ptype == gateway.PayloadAnonReq {
		sealedAt = 35
		if !bytes.Equal(raw[3:35], r.me.PubKey[:]) {
			r.t.Fatalf("an ANON_REQ not from our key: %x", raw[:35])
		}
	} else if raw[3] != r.me.PubKey[0] {
		r.t.Fatalf("not from our key: %x", raw[:4])
	}
	// No hops at 2-byte hashes: path length 0x40.
	if raw[1] != 0x40 || raw[2] != r.rep.PubKey[0] {
		r.t.Fatalf("not a no-hop packet (0x40) to the repeater: %x", raw[:4])
	}
	plain, _ = gateway.MACThenDecrypt(r.secret, raw[sealedAt:])
	return raw, ptype, int(raw[0] & 0x03), plain
}

// answer is the repeater's RESPONSE to our key: flood over two hops, or
// direct with none.
func (r *telRig) answer(flood bool, tag uint32, data []byte) string {
	r.t.Helper()
	plain := binary.LittleEndian.AppendUint32(nil, tag)
	plain = append(plain, data...)
	sealed, err := gateway.EncryptThenMAC(r.secret, plain)
	if err != nil {
		r.t.Fatal(err)
	}
	head := []byte{gateway.PayloadResponse<<2 | gateway.RouteDirect, 0}
	if flood {
		head = []byte{gateway.PayloadResponse<<2 | gateway.RouteFlood, 2, 0x31, 0x32}
	}
	return hex.EncodeToString(append(append(head, r.me.PubKey[0], r.rep.PubKey[0]), sealed...))
}

// sentTag is the tag of the last request published.
func (r *telRig) sentTag() uint32 {
	r.t.Helper()
	_, _, _, plain := r.lastTX()
	if len(plain) < 4 {
		r.t.Fatal("the last packet has no tag")
	}
	return binary.LittleEndian.Uint32(plain)
}

// lpp is channel 1 voltage 4.12 V and channel 1 temperature 21.5 °C.
var lpp = []byte{1, 116, 0x01, 0x9c, 1, 103, 0x00, 0xd7}

func (r *telRig) node() (lastTry, lastOK, lastFlood, pathAt *int64, lastError *string) {
	r.t.Helper()
	if err := r.store.db.QueryRow(`SELECT last_try_at, last_ok_at, last_flood_at, path_at, last_error
		FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&lastTry, &lastOK, &lastFlood, &pathAt, &lastError); err != nil {
		r.t.Fatal(err)
	}
	return
}

func (r *telRig) readings() map[string]float64 {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT name, channel, value FROM `+telReadings+` WHERE pubkey = ?`, r.repHex)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var name string
		var ch int
		var v float64
		if err := rows.Scan(&name, &ch, &v); err != nil {
			r.t.Fatal(err)
		}
		out[name+"/"+string(rune('0'+ch))] = v
	}
	return out
}

func TestTelemetryKeyFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), TelemetryKeyFile)
	a, err := loadOrCreateTelemetryKey(path)
	if err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(path)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("made with %v (%v)", st.Mode().Perm(), err)
	}
	text, _ := os.ReadFile(path)
	if len(strings.TrimSpace(string(text))) != 64 {
		t.Fatalf("file holds %q", text)
	}
	// Written to a temporary file and linked into place: nothing else is left.
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Fatalf("left behind: %v", entries)
	}
	// Another process made the file first: its key is used, not replaced.
	if again, err := createTelemetryKey(path); err != nil || again.PubKey != a.PubKey {
		t.Fatalf("the key made first was not kept (%v)", err)
	}
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Fatalf("left behind after losing the race: %v", entries)
	}
	b, err := loadOrCreateTelemetryKey(path)
	if err != nil || b.PubKey != a.PubKey {
		t.Fatalf("read back a different key (%v)", err)
	}
	if err := os.Chmod(path, 0o640); err != nil {
		t.Fatal(err)
	}
	if _, err := loadOrCreateTelemetryKey(path); err == nil || !strings.Contains(err.Error(), "chmod 600") {
		t.Fatalf("a key others can read was taken: %v", err)
	}
	for name, body := range map[string]string{
		"short":   strings.Repeat("a", 63),
		"not hex": strings.Repeat("g", 64),
		"empty":   "",
	} {
		p := filepath.Join(t.TempDir(), TelemetryKeyFile)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := loadOrCreateTelemetryKey(p); err == nil {
			t.Errorf("%s: taken", name)
		}
	}
	if got := telemetryKeyPath("/data/meshcore.db"); got != "/data/"+TelemetryKeyFile {
		t.Fatalf("key path %s", got)
	}
}

func TestTelemetryPublishKey(t *testing.T) {
	r := newTelRig(t)
	ctx := context.Background()
	read := func() (pk string, at int64) {
		if err := r.store.db.QueryRow(`SELECT pubkey, created_at FROM gateway_telemetry_key WHERE id = 1`).Scan(&pk, &at); err != nil {
			t.Fatal(err)
		}
		return
	}
	if err := r.tr.PublishKey(ctx); err != nil {
		t.Fatal(err)
	}
	pk, at := read()
	if pk != hex.EncodeToString(r.me.PubKey[:]) || at != r.clock.Unix() {
		t.Fatalf("stored %s at %d", pk, at)
	}
	r.clock = r.clock.Add(time.Hour)
	if err := r.tr.PublishKey(ctx); err != nil {
		t.Fatal(err)
	}
	if _, at2 := read(); at2 != at {
		t.Fatal("the same key got a new date")
	}
	r.tr.id = r.rep
	if err := r.tr.PublishKey(ctx); err != nil {
		t.Fatal(err)
	}
	if pk, at2 := read(); pk != r.repHex || at2 != r.clock.Unix() {
		t.Fatalf("a new key kept the old row: %s at %d", pk, at2)
	}
}

func TestTelemetryOptIn(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	var account, observer string
	if err := r.store.db.QueryRow(`SELECT account_id, observer FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&account, &observer); err != nil {
		t.Fatal(err)
	}
	if account != gwAccount || observer != gwObserver {
		t.Fatalf("stored %s via %s", account, observer)
	}
	// Opting in again starts over: due at once, the old error gone.
	r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = 5, last_error = 'x', last_ok_at = 6 WHERE pubkey = ?`, r.repHex)
	r.mustOptIn()
	if lastTry, lastOK, _, _, lastErr := r.node(); lastTry != nil || lastErr != nil || lastOK == nil || *lastOK != 6 {
		t.Fatalf("a renewed opt-in kept %v %v (ok %v)", lastTry, lastErr, lastOK)
	}
	if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
		t.Fatalf("opt-out %+v", res)
	}
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`) != 0 {
		t.Fatal("opt-out left the row")
	}
	if res := r.optIn(false, ""); res.Reason != reasonTelemetryNoNode {
		t.Fatalf("a second opt-out %+v", res)
	}
}

func TestTelemetryOptInRefusals(t *testing.T) {
	for name, tc := range map[string]struct {
		setup  func(r *telRig)
		mod    func(*gateway.TelemetryRequest)
		reason string
	}{
		"not the owner": {mod: func(q *gateway.TelemetryRequest) { q.AccountID = "someone-else" }, reason: reasonNotOwner},
		"a self-reported link": {setup: func(r *telRig) {
			r.exec(`UPDATE account_node_links SET tier = 'self_reported', proof_hash = NULL WHERE link_id = 'link-rep'`)
		}, reason: reasonNotOwner},
		"a room":          {setup: func(r *telRig) { r.exec(`UPDATE nodes SET role = 'room' WHERE public_key = ?`, r.repHex) }, reason: reasonNotRepeater},
		"no role":         {setup: func(r *telRig) { r.exec(`UPDATE nodes SET role = NULL WHERE public_key = ?`, r.repHex) }, reason: reasonNotRepeater},
		"an unknown node": {setup: func(r *telRig) { r.exec(`DELETE FROM nodes WHERE public_key = ?`, r.repHex) }, reason: reasonNotRepeater},
		"a blacklisted observer": {setup: func(r *telRig) {
			r.runner.blacklisted = func(id string) bool { return id == gwObserver }
		}, reason: reasonObserver},
		"an observer gone quiet": {setup: func(r *telRig) { r.observerOn(r.clock.Add(-16 * time.Minute)) }, reason: reasonObserver},
		// Linked, so its observers row decides.
		"an unknown observer": {setup: func(r *telRig) { r.linkObserver(strings.Repeat("C", 64)) },
			mod: func(q *gateway.TelemetryRequest) { q.Observer = strings.Repeat("C", 64) }, reason: reasonObserver},
		"an observer whose downlink is off": {setup: func(r *telRig) {
			d := &gateway.DownlinkStatus{V: 1, State: "off"}
			if err := r.store.UpdateObserverDownlink(gwObserver, gwSource, d, r.clock); err != nil {
				r.t.Fatal(err)
			}
		}, reason: reasonObserver},
		"an observer on a source not configured": {setup: func(r *telRig) {
			d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn}
			if err := r.store.UpdateObserverDownlink(gwObserver, "elsewhere", d, r.clock); err != nil {
				r.t.Fatal(err)
			}
		}, reason: reasonObserver},
		"too old":    {mod: func(q *gateway.TelemetryRequest) { q.CreatedAt -= 61 * 1000 }, reason: reasonExpired},
		"from ahead": {mod: func(q *gateway.TelemetryRequest) { q.CreatedAt += 61 * 1000 }, reason: reasonExpired},
		"not valid":  {mod: func(q *gateway.TelemetryRequest) { q.Target = strings.ToUpper(q.Target) }, reason: reasonBadRequest},
	} {
		t.Run(name, func(t *testing.T) {
			r := newTelRig(t)
			if tc.setup != nil {
				tc.setup(r)
			}
			mods := []func(*gateway.TelemetryRequest){}
			if tc.mod != nil {
				mods = append(mods, tc.mod)
			}
			if res := r.optIn(true, gwObserver, mods...); res.Status != gateway.StatusRefused || res.Reason != tc.reason {
				t.Fatalf("%+v, want %s", res, tc.reason)
			}
			if r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`) != 0 {
				t.Fatal("a refused opt-in was stored")
			}
		})
	}
}

func TestTelemetryOptOutNeedsTheOwner(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	res := r.optIn(false, "", func(q *gateway.TelemetryRequest) { q.AccountID = "someone-else" })
	if res.Reason != reasonNotOwner || r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`) != 1 {
		t.Fatalf("a stranger opted it out: %+v", res)
	}
}

func TestTelemetryRefusesAMalformedQueueFile(t *testing.T) {
	r := newTelRig(t)
	id := "0123456789abcdef0123456789abcdef"
	bad := map[string]interface{}{"requestId": id, "createdAt": r.clock.UnixMilli(), "accountId": gwAccount, "target": "zz", "on": true}
	if err := r.tr.queue.EnqueueValue(id, bad, gateway.MaxQueued); err != nil {
		t.Fatal(err)
	}
	r.tr.applyQueue(context.Background())
	var res gateway.QueueResult
	if queued, err := r.tr.queue.LookupValue(id, &res); err != nil || queued || res.Reason != reasonBadRequest {
		t.Fatalf("result %+v (queued %v, %v)", res, queued, err)
	}
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`) != 0 {
		t.Fatal("stored")
	}
}

func TestTelemetryAsksWhenDue(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	if len(r.pub.calls) != 1 || r.pub.calls[0].topic != gateway.CommandTopic(gwObserver) {
		t.Fatalf("published %d", len(r.pub.calls))
	}
	_, ptype, route, plain := r.lastTX()
	if ptype != gateway.PayloadReq || route != gateway.RouteDirect || plain == nil {
		t.Fatalf("type %d route %d opened %v", ptype, route, plain != nil)
	}
	want := binary.LittleEndian.AppendUint32(nil, uint32(r.clock.Unix()))
	want = append(want, gateway.ReqTypeGetTelemetry, 0, 0, 0, 0, 1, 2, 3, 4)
	if !bytes.Equal(plain[:13], want) || !bytes.Equal(plain[13:], make([]byte, 3)) {
		t.Fatalf("plaintext %x", plain)
	}
	if lastTry, _, _, _, _ := r.node(); lastTry == nil || *lastTry != r.clock.Unix() {
		t.Fatalf("last try %v", lastTry)
	}
	// It is in the owner's own log, as any command, marked as telemetry.
	if r.count(`SELECT COUNT(*) FROM gateway_log WHERE account_id = ? AND target = ? AND status = ? AND kind = ?`,
		gwAccount, r.repHex, gateway.StatusPublished, logKindTelemetry) != 1 {
		t.Fatal("not in the owner's log as telemetry")
	}
	r.tick(10 * time.Second)
	if len(r.pub.calls) != 1 {
		t.Fatal("asked again before the interval")
	}
	r.tick(time.Hour - 10*time.Second - time.Second)
	if len(r.pub.calls) != 1 {
		t.Fatal("asked again a second early")
	}
	r.tick(time.Second)
	if len(r.pub.calls) != 2 {
		t.Fatal("not asked again after the interval")
	}
	_, _, _, plain2 := r.lastTX()
	if binary.LittleEndian.Uint32(plain2) != uint32(r.clock.Unix()) {
		t.Fatalf("tag %d", binary.LittleEndian.Uint32(plain2))
	}
}

func TestTelemetryTagsRise(t *testing.T) {
	r := newTelRig(t)
	a := r.tr.nextTag(r.clock)
	b := r.tr.nextTag(r.clock)
	c := r.tr.nextTag(r.clock.Add(-time.Hour))
	if a != uint32(r.clock.Unix()) || b != a+1 || c != b+1 {
		t.Fatalf("tags %d %d %d", a, b, c)
	}
	if d := r.tr.nextTag(r.clock.Add(time.Hour)); d != uint32(r.clock.Add(time.Hour).Unix()) {
		t.Fatalf("tag %d after a later clock", d)
	}
}

func TestTelemetryBusyObserverTriesNextTick(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	seedSent(t, r.store, 1, "someone-else", gwObserver, r.clock.Unix())
	r.tick(0)
	if len(r.pub.calls) != 0 {
		t.Fatal("sent inside the observer spacing")
	}
	if lastTry, _, _, _, lastErr := r.node(); lastTry != nil || lastErr != nil {
		t.Fatalf("a busy observer counted as a try: %v %v", lastTry, lastErr)
	}
	// Nothing went to the gateway: no refused row in the audit log (each one
	// would also reach every browser as a downlink_result).
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE reason = ?`, reasonObserverBusy); n != 0 {
		t.Fatalf("%d busy refusals logged", n)
	}
	if len(r.tr.pending) != 0 {
		t.Fatalf("%d tags waited for after nothing went out", len(r.tr.pending))
	}
	r.tick(3 * time.Second)
	if len(r.pub.calls) != 1 {
		t.Fatal("not sent once the observer was free")
	}
}

// A source with no publisher at all (named twice in mqttSources, say) is not
// waited for as one not yet connected is: the gateway refuses the request,
// and the turn counts as a try.
func TestTelemetrySourceWithoutAPublisherIsATry(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	delete(r.runner.publishers, gwSource)
	r.tick(0)
	if lastTry, _, _, _, lastErr := r.node(); lastTry == nil || *lastTry != r.clock.Unix() || lastErr == nil || *lastErr != reasonNoSource {
		t.Fatalf("try %v, error %v", lastTry, lastErr)
	}
}

// Several repeaters due at once on one observer: one goes out per spacing,
// and the others wait without a refused row each.
func TestTelemetryManyDueOnOneObserver(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	for i := byte(0x40); i < 0x45; i++ {
		id, err := gateway.IdentityFromSeed(seedOf(i))
		if err != nil {
			t.Fatal(err)
		}
		pk := hex.EncodeToString(id.PubKey[:])
		r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
			VALUES (?, ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, "link-"+pk[:8], gwAccount, pk)
		r.exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, 'rep', 'repeater')`, pk)
		if res := r.optIn(true, gwObserver, func(q *gateway.TelemetryRequest) { q.Target = pk }); res.Status != telemetryStatusOK {
			t.Fatalf("opt-in %s: %+v", pk[:8], res)
		}
	}
	r.tick(0)
	if len(r.pub.calls) != 1 {
		t.Fatalf("published %d in one tick, want 1", len(r.pub.calls))
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE status != ?`, gateway.StatusPublished); n != 0 {
		t.Fatalf("%d refused rows for waiting repeaters", n)
	}
}

// An answer whose tail is not the cipher's zero padding (a block from
// another packet) is not stored, and does not use up the request: the real
// answer that comes after it still counts.
func TestTelemetryIgnoresAnAnswerWithAForeignTail(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	tag := r.sentTag()
	forged := append(append([]byte(nil), lpp...), 0, 0, 0x41, 0x07)
	r.tr.Observe(r.answer(false, tag, forged))
	if got := r.readings(); len(got) != 0 {
		t.Fatalf("stored %v", got)
	}
	r.tr.Observe(r.answer(false, tag, lpp))
	if got := r.readings(); len(got) != 2 {
		t.Fatalf("the real answer after it: %v", got)
	}
}

// An answer that comes after the owner turned collecting off (before the
// runner reloads its list) is not stored.
func TestTelemetryNoReadingsAfterOptOut(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	tag := r.sentTag()
	if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
		t.Fatalf("off: %+v", res)
	}
	r.tr.Observe(r.answer(false, tag, lpp))
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); n != 0 {
		t.Fatalf("%d readings stored after the opt-out", n)
	}
}

// Readings and the opt-in queue keep their retention while telemetry is
// off (the gateway, or only its telemetry).
func TestTelemetryRetentionWhileOff(t *testing.T) {
	r := newTelRig(t)
	now := time.Now()
	keep := now.Add(-30*24*time.Hour + time.Minute).Unix()
	drop := now.Add(-30*24*time.Hour - time.Minute).Unix()
	for _, at := range []int64{keep, drop} {
		r.seedReading(r.repHex, at, "voltage", 1, 4)
	}
	stop := startTelemetryRetention(r.store, 30*24*time.Hour, time.Hour)
	defer stop()
	// The first prune runs at once, on its own goroutine.
	for deadline := time.Now().Add(5 * time.Second); r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings WHERE at = ?`, drop) != 0; {
		if time.Now().After(deadline) {
			t.Fatal("not pruned while off")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`) != 1 {
		t.Fatal("pruned a reading inside the retention")
	}
}

// Observe sees every packet the ingestor takes in: what is not an answer
// to our key is turned away without allocating.
func TestTelemetryObserveIsCheapForOtherPackets(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	other := r.answer(false, 1, lpp)
	other = other[:4] + "00" + other[6:] // to another key's hash
	if r.me.PubKey[0] == 0 {
		t.Fatal("pick another seed: our hash is 00")
	}
	advert := "11" + strings.Repeat("00", 100)
	for name, pkt := range map[string]string{"an advert": advert, "an answer to another key": other} {
		if n := testing.AllocsPerRun(100, func() { r.tr.Observe(pkt) }); n != 0 {
			t.Errorf("%s: %v allocations", name, n)
		}
	}
}

func TestTelemetryARefusalWaitsForTheInterval(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.runner.blacklisted = func(string) bool { return true }
	r.tick(0)
	lastTry, _, _, _, lastErr := r.node()
	if len(r.pub.calls) != 0 || lastTry == nil || lastErr == nil || *lastErr != reasonObserver {
		t.Fatalf("published %d, try %v, error %v", len(r.pub.calls), lastTry, lastErr)
	}
	r.tick(30 * time.Second)
	if r.count(`SELECT COUNT(*) FROM gateway_log WHERE target = ?`, r.repHex) != 1 {
		t.Fatal("a refused request was tried again before the interval")
	}
}

func TestTelemetryObserverWithoutASource(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.exec(`UPDATE observers SET downlink_source = NULL`)
	r.tr.RunOnce(context.Background())
	lastTry, _, _, _, lastErr := r.node()
	if len(r.pub.calls) != 0 || lastTry == nil || lastErr == nil || *lastErr != reasonObserver {
		t.Fatalf("published %d, try %v, error %v", len(r.pub.calls), lastTry, lastErr)
	}
}

func TestTelemetryStopsWhenTheLinkEnds(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.exec(`UPDATE account_node_links SET status = 'removed', ended_at = 2 WHERE link_id = 'link-rep'`)
	r.tick(0)
	if len(r.pub.calls) != 0 || r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`) != 0 {
		t.Fatalf("published %d after the link ended", len(r.pub.calls))
	}
}

// A repeater with nothing due does not read its owner's link on every tick
// (only the hourly prune stops it once the link ended, and keeps
// the repeaters whose link is still verified.
func TestTelemetryPruneStopsEndedLinks(t *testing.T) {
	for _, c := range []struct{ name, end string }{
		{"removed", `UPDATE account_node_links SET status = 'removed', ended_at = 2 WHERE link_id = 'link-rep'`},
		{"only self-reported", `UPDATE account_node_links SET tier = 'self_reported', proof_hash = NULL WHERE link_id = 'link-rep'`},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newTelRig(t)
			r.mustOptIn()
			other := r.addRepeater(0x41)
			r.tick(0)
			r.exec(c.end)
			r.tick(time.Minute)
			if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`); n != 2 {
				t.Fatalf("%d repeaters after a tick with nothing due", n)
			}
			pruneTelemetry(context.Background(), r.store, r.tr.queue, r.tr.series, r.clock, 30*24*time.Hour)
			var left []string
			rows, err := r.store.db.Query(`SELECT pubkey FROM gateway_telemetry_nodes`)
			if err != nil {
				t.Fatal(err)
			}
			for rows.Next() {
				var pk string
				rows.Scan(&pk)
				left = append(left, pk)
			}
			rows.Close()
			if len(left) != 1 || left[0] != other {
				t.Fatalf("after the prune: %v, want only %s", left, other[:8])
			}
		})
	}
}

func TestTelemetryRecordsAnAnswerAndSendsAPath(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	tag := uint32(r.clock.Unix())
	r.clock = r.clock.Add(4 * time.Second)
	ans := r.answer(true, tag, lpp)
	r.tr.Observe(ans)
	got := r.readings()
	if len(got) != 2 || got["voltage/1"] != 4.12 || got["temperature/1"] != 21.5 {
		t.Fatalf("readings %v", got)
	}
	_, lastOK, lastFlood, pathAt, _ := r.node()
	if lastOK == nil || *lastOK != r.clock.Unix() || lastFlood == nil || *lastFlood != r.clock.Unix() || pathAt != nil {
		t.Fatalf("ok %v flood %v path %v", lastOK, lastFlood, pathAt)
	}
	// Another observer's copy of the same answer counts once.
	r.tr.Observe(ans)
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`) != 2 {
		t.Fatal("a second copy was stored")
	}
	// It came by flood: the next tick tells the repeater the way back.
	r.tick(0)
	if len(r.pub.calls) != 2 {
		t.Fatalf("published %d", len(r.pub.calls))
	}
	_, ptype, route, plain := r.lastTX()
	if ptype != gateway.PayloadPath || route != gateway.RouteDirect || plain == nil || !bytes.Equal(plain[:2], []byte{0x40, 0xFF}) {
		t.Fatalf("path type %d route %d plaintext %x", ptype, route, plain)
	}
	if _, _, _, pathAt, _ := r.node(); pathAt == nil || *pathAt != r.clock.Unix() {
		t.Fatalf("path at %v", pathAt)
	}
	r.tick(time.Minute)
	if len(r.pub.calls) != 2 {
		t.Fatal("sent again with nothing due")
	}
	// The next answer comes direct: no more PATH.
	r.tick(time.Hour)
	if len(r.pub.calls) != 3 {
		t.Fatal("not asked after the interval")
	}
	r.tr.Observe(r.answer(false, uint32(r.clock.Unix()), lpp))
	r.tick(time.Minute)
	if len(r.pub.calls) != 3 || r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`) != 4 {
		t.Fatalf("published %d, readings %d", len(r.pub.calls), r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`))
	}
}

func TestTelemetryPathWaitsForAFreeObserver(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	r.tr.Observe(r.answer(true, uint32(r.clock.Unix()), lpp))
	// Same second as the request: the observer spacing refuses the PATH and
	// it comes again on the next tick.
	r.tr.RunOnce(context.Background())
	if _, _, _, pathAt, _ := r.node(); len(r.pub.calls) != 1 || pathAt != nil {
		t.Fatalf("published %d, path at %v", len(r.pub.calls), pathAt)
	}
	r.tick(3 * time.Second)
	if _, ptype, _, _ := r.lastTX(); len(r.pub.calls) != 2 || ptype != gateway.PayloadPath {
		t.Fatalf("published %d, type %d", len(r.pub.calls), ptype)
	}
}

func TestTelemetryARefusedPathIsNotRetried(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	r.tr.Observe(r.answer(true, uint32(r.clock.Unix()), lpp))
	r.runner.blacklisted = func(string) bool { return true }
	r.tick(5 * time.Second)
	_, _, _, pathAt, lastErr := r.node()
	if pathAt == nil || lastErr == nil || *lastErr != reasonObserver {
		t.Fatalf("path at %v, error %v", pathAt, lastErr)
	}
	before := r.count(`SELECT COUNT(*) FROM gateway_log`)
	r.tick(5 * time.Second)
	if r.count(`SELECT COUNT(*) FROM gateway_log`) != before {
		t.Fatal("a refused PATH was tried again")
	}
}

func TestTelemetryAnswerInsideAPathReturn(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	// A PATH return: path_len 1 | one hop | extra type RESPONSE | tag | data.
	plain := append([]byte{1, 0x31, gateway.PayloadResponse}, binary.LittleEndian.AppendUint32(nil, uint32(r.clock.Unix()))...)
	plain = append(plain, lpp...)
	sealed, err := gateway.EncryptThenMAC(r.secret, plain)
	if err != nil {
		t.Fatal(err)
	}
	raw := append([]byte{gateway.PayloadPath<<2 | gateway.RouteFlood, 0, r.me.PubKey[0], r.rep.PubKey[0]}, sealed...)
	r.tr.Observe(hex.EncodeToString(raw))
	if len(r.readings()) != 2 {
		t.Fatalf("readings %v", r.readings())
	}
}

func TestTelemetryIgnoresWhatIsNotAPendingAnswer(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	tag := uint32(r.clock.Unix())
	other, err := gateway.IdentityFromSeed(seedOf(0x33))
	if err != nil {
		t.Fatal(err)
	}
	otherSecret, _ := other.SharedSecret(r.me.PubKey[:])
	sealed, _ := gateway.EncryptThenMAC(otherSecret, append(binary.LittleEndian.AppendUint32(nil, tag), lpp...))
	strangers := append([]byte{gateway.PayloadResponse<<2 | gateway.RouteDirect, 0, r.me.PubKey[0], other.PubKey[0]}, sealed...)
	badMAC, _ := hex.DecodeString(r.answer(false, tag, lpp))
	badMAC[4] ^= 1
	for name, raw := range map[string]string{
		"another tag":         r.answer(false, tag+1, lpp),
		"a node not opted in": hex.EncodeToString(strangers),
		"a wrong MAC":         hex.EncodeToString(badMAC),
		"not hex":             strings.Repeat("zz", 30),
		"too short":           "0400",
		"an advert":           "11" + r.answer(false, tag, lpp)[2:],
	} {
		r.tr.Observe(raw)
		if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); n != 0 {
			t.Fatalf("%s: stored %d", name, n)
		}
	}
	// The pending tag is still there for the real answer.
	r.tr.Observe(r.answer(false, tag, lpp))
	if len(r.readings()) != 2 {
		t.Fatal("the real answer after the others was not taken")
	}
}

func TestTelemetryAnAnswerTooLateIsIgnored(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	tag := uint32(r.clock.Unix())
	r.clock = r.clock.Add(10*time.Minute + time.Second)
	r.tr.Observe(r.answer(false, tag, lpp))
	if len(r.readings()) != 0 || len(r.tr.pending) != 0 {
		t.Fatalf("an answer after ten minutes: %d readings, %d pending", len(r.readings()), len(r.tr.pending))
	}
	r2 := newTelRig(t)
	r2.mustOptIn()
	r2.tick(0)
	tag = uint32(r2.clock.Unix())
	r2.clock = r2.clock.Add(10*time.Minute - time.Second)
	r2.tr.Observe(r2.answer(false, tag, lpp))
	if len(r2.readings()) != 2 {
		t.Fatal("an answer within ten minutes was dropped")
	}
	// At ten minutes the window is over (gateway.TelemetryAnswerOver): the
	// request counts as unanswered, so its answer is not taken either.
	r4 := newTelRig(t)
	r4.mustOptIn()
	r4.tick(0)
	tag = uint32(r4.clock.Unix())
	r4.clock = r4.clock.Add(10 * time.Minute)
	r4.tr.Observe(r4.answer(false, tag, lpp))
	if len(r4.readings()) != 0 {
		t.Fatal("an answer at ten minutes was taken")
	}
	// The runner drops what was never answered.
	r3 := newTelRig(t)
	r3.mustOptIn()
	r3.tick(0)
	r3.tick(10*time.Minute - time.Second)
	if len(r3.tr.pending) != 1 {
		t.Fatal("dropped within ten minutes")
	}
	r3.tick(time.Second)
	if len(r3.tr.pending) != 0 {
		t.Fatal("kept at ten minutes")
	}
}

// Our own request, relabelled as the repeater's answer, passes the MAC (it
// covers only the ciphertext) and carries a pending tag. Its cipher blocks
// are ours, so it is refused.
func TestTelemetryRefusesItsOwnRequestRelabelled(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	raw, _, _, _ := r.lastTX()
	echo := append([]byte{gateway.PayloadResponse<<2 | gateway.RouteFlood, 0, r.me.PubKey[0], r.rep.PubKey[0]}, raw[4:]...)
	r.tr.Observe(hex.EncodeToString(echo))
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); n != 0 {
		t.Fatalf("stored %d from our own request", n)
	}
	r.tr.Observe(r.answer(false, uint32(r.clock.Unix()), lpp))
	if len(r.readings()) != 2 {
		t.Fatal("the real answer after the echo was not taken")
	}
}

func TestTelemetrySealedBlocksAreCapped(t *testing.T) {
	r := newTelRig(t)
	block := func(i int) []byte { b := make([]byte, 16); binary.BigEndian.PutUint32(b, uint32(i)); return b }
	pkt := func(i int) []byte { return append([]byte{0x0a, 0, 1, 2, 0, 0}, block(i)...) }
	for i := 0; i < telemetryMaxSealed; i++ {
		r.tr.rememberSealed(pkt(i))
	}
	if _, ok := r.tr.sealed[hex.EncodeToString(block(0))]; !ok || len(r.tr.sealed) != telemetryMaxSealed {
		t.Fatalf("holds %d", len(r.tr.sealed))
	}
	r.tr.rememberSealed(pkt(0)) // already there: no change
	r.tr.rememberSealed(pkt(telemetryMaxSealed))
	if _, ok := r.tr.sealed[hex.EncodeToString(block(0))]; ok || len(r.tr.sealed) != telemetryMaxSealed || len(r.tr.sealedFIFO) != telemetryMaxSealed {
		t.Fatalf("the oldest stayed: %d / %d", len(r.tr.sealed), len(r.tr.sealedFIFO))
	}
	if _, ok := r.tr.sealed[hex.EncodeToString(block(1))]; !ok {
		t.Fatal("the second oldest went")
	}
}

func TestTelemetrySealedBlocksOfTransportAndHops(t *testing.T) {
	c := bytes.Repeat([]byte{0xAB}, 32)
	for name, tc := range map[string]struct {
		raw  []byte
		want int
	}{
		"direct":          {append([]byte{0x02, 0, 1, 2, 9, 9}, c...), 2},
		"two 2-byte hops": {append([]byte{0x05, 0x42, 1, 1, 2, 2, 1, 2, 9, 9}, c...), 2},
		"transport":       {append([]byte{0x00, 7, 7, 7, 7, 0, 1, 2, 9, 9}, c...), 2},
		"a cut block":     {append([]byte{0x02, 0, 1, 2, 9, 9}, c[:31]...), 1},
		"hash size 4":     {append([]byte{0x02, 0xC0, 1, 2, 9, 9}, c...), 0},
		"cut in the path": {[]byte{0x02, 0x05, 1}, 0},
		"one byte":        {[]byte{0x02}, 0},
	} {
		got := sealedBlocks(tc.raw)
		if len(got) != tc.want {
			t.Errorf("%s: %d blocks", name, len(got))
		}
		for _, b := range got {
			if b != hex.EncodeToString(c[:16]) {
				t.Errorf("%s: block %s", name, b)
			}
		}
	}
}

func TestTelemetrySkipsARepeaterWithOurHash(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tr.id = &gateway.Identity{}
	*r.tr.id = *r.me
	r.tr.id.PubKey[0] = r.rep.PubKey[0]
	if err := r.tr.loadNodes(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(r.tr.nodes) != 0 {
		t.Fatal("a repeater with our hash was loaded")
	}
}

// An opt-in for a repeater whose hash is our key's is refused with its
// reason, not applied and then silently skipped.
func TestTelemetryRefusesAnOptInWithOurHash(t *testing.T) {
	r := newTelRig(t)
	r.tr.id = &gateway.Identity{}
	*r.tr.id = *r.me
	r.tr.id.PubKey[0] = r.rep.PubKey[0]
	if res := r.optIn(true, gwObserver); res.Status != gateway.StatusRefused || res.Reason != reasonSameHash {
		t.Fatalf("got %+v", res)
	}
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`) != 0 {
		t.Fatal("applied")
	}
	// Turning off is not refused for it.
	r.exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, r.repHex, gwAccount, gwObserver)
	if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
		t.Fatalf("off: %+v", res)
	}
}

// Result files of the opt-in queue are pruned with the readings, as the
// gateway prunes its own queue.
func TestTelemetryPrunesOldResults(t *testing.T) {
	r := newTelRig(t)
	r.clock = time.Now()
	r.observerOn(r.clock)
	r.mustOptIn()
	dir := r.tr.queue.Dir()
	results := func() []string {
		var names []string
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "result-") {
				names = append(names, e.Name())
			}
		}
		return names
	}
	if len(results()) != 1 {
		t.Fatalf("results %v, want 1", results())
	}
	// Age that result past the ten minutes the gateway keeps them; a newer
	// one (turning off) stays.
	at := time.Now().Add(-11 * time.Minute)
	stale := results()[0]
	if err := os.Chtimes(filepath.Join(dir, stale), at, at); err != nil {
		t.Fatal(err)
	}
	if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
		t.Fatalf("off: %+v", res)
	}
	r.tr.RunOnce(context.Background())
	if got := results(); len(got) != 1 || got[0] == stale {
		t.Fatalf("results %v after the prune, want only the newer one", got)
	}
}

// The runner prunes the readings (the series' readings and their
// day rows) past its retention once an hour; a reading at the cutoff or
// newer stays, and so does the series it belongs to.
func TestTelemetryPrunesOldReadings(t *testing.T) {
	r := newTelRig(t)
	r.tr.retention = 30 * 24 * time.Hour
	keep := r.clock.Add(-30*24*time.Hour + time.Minute).Unix()
	drop := r.clock.Add(-30*24*time.Hour - time.Minute).Unix()
	old := r.clock.Add(-40 * 24 * time.Hour).Unix()
	for _, at := range []int64{keep, drop, old} {
		r.seedReading(r.repHex, at, "voltage", 1, 4)
	}
	r.seedReading(r.repHex, old, "temperature", 1, 20) // a series with nothing newer
	r.tr.RunOnce(context.Background())
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings WHERE at < ?`, keep) != 0 || r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`) != 1 {
		t.Fatal("pruned wrong")
	}
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_daily WHERE day = ?`, old/86400) != 0 {
		t.Fatal("a day 40 days old kept its row")
	}
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_series WHERE name = 'voltage'`) != 1 ||
		r.count(`SELECT COUNT(*) FROM gateway_telemetry_series WHERE name = 'temperature'`) != 0 {
		t.Fatal("pruned the wrong series")
	}
	// Once an hour.
	r.seedReading(r.repHex, drop, "voltage", 1, 4)
	r.clock = r.clock.Add(59 * time.Minute)
	r.tr.RunOnce(context.Background())
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`) != 2 {
		t.Fatal("pruned again within the hour")
	}
	r.clock = r.clock.Add(time.Minute)
	r.tr.RunOnce(context.Background())
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings WHERE at = ?`, drop) != 0 {
		t.Fatal("not pruned after the hour")
	}
}

// The browser's commands and background telemetry share one observer
// spacing: handle runs one at a time.
func TestTelemetryAndCommandsShareTheSpacing(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
		if err := r.queue.EnqueueValue(req.RequestID, req, gateway.MaxQueued); err != nil {
			t.Fatal(err)
		}
	}
	wg.Add(2)
	go func() { defer wg.Done(); r.runner.RunOnce(context.Background()) }()
	go func() { defer wg.Done(); r.tr.RunOnce(context.Background()) }()
	wg.Wait()
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE status = ?`, gateway.StatusPublished); n != 1 {
		t.Fatalf("%d published inside one spacing", n)
	}
}

func TestTelemetryHookSeesIngestedPackets(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	telemetryHook.Store(r.tr)
	defer telemetryHook.Store(nil)
	ans := r.answer(true, uint32(r.clock.Unix()), lpp)
	handleMessage(r.store, "test", MQTTSource{Name: "test"}, newMockMsg("meshcore/DK/obs1/packet", `{"raw":"`+ans+`"}`), nil, nil, &Config{})
	if len(r.readings()) != 2 {
		t.Fatal("an ingested answer did not reach telemetry")
	}
}

func TestTelemetryStartAndStop(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	stop := r.tr.Start(20*time.Millisecond, time.Hour)
	defer func() { stop() }()
	wait := func(what string, done func() bool) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); !done(); time.Sleep(10 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s", what)
			}
		}
	}
	// It runs at once, then reads the queue between runs.
	wait("the first request", func() bool { return len(r.pubCalls()) == 1 })
	id, _ := gateway.NewCommandID()
	off := gateway.TelemetryRequest{RequestID: id, CreatedAt: r.clock.UnixMilli(), AccountID: gwAccount, Target: r.repHex}
	if err := r.tr.queue.EnqueueValue(id, off, gateway.MaxQueued); err != nil {
		t.Fatal(err)
	}
	wait("the opt-out", func() bool {
		var res gateway.QueueResult
		queued, err := r.tr.queue.LookupValue(id, &res)
		return err == nil && !queued && res.Status == telemetryStatusOK
	})
	stop()
	stop = func() {}
	if len(r.pubCalls()) != 1 {
		t.Fatalf("published %d", len(r.pubCalls()))
	}
}

// pubCalls reads the publisher's calls while the runner's goroutine may
// still publish: handleMu does not cover Publish, the publisher's own lock
// does (#1657).
func (r *telRig) pubCalls() []published { return r.pub.snapshot() }

func TestStartTelemetry(t *testing.T) {
	r := newTelRig(t)
	stop := startTelemetry(r.runner)
	if stop == nil {
		t.Fatal("did not start")
	}
	if telemetryHook.Load() == nil {
		t.Fatal("no hook")
	}
	var pk string
	if err := r.store.db.QueryRow(`SELECT pubkey FROM gateway_telemetry_key`).Scan(&pk); err != nil || len(pk) != 64 {
		t.Fatalf("key %q (%v)", pk, err)
	}
	stop()
	if telemetryHook.Load() != nil {
		t.Fatal("hook left after stop")
	}
	// A key file others can read keeps telemetry off.
	if err := os.Chmod(telemetryKeyPath(r.store.path), 0o644); err != nil {
		t.Fatal(err)
	}
	if startTelemetry(r.runner) != nil || telemetryHook.Load() != nil {
		t.Fatal("started with a key others can read")
	}
}

// The admin's hide and show (gateway.telemetry.adminCanHide): applied
// whether or not the repeater is opted in; a hide outlives an opt-out and a
// new opt-in; hiding needs the option, showing again does not.
func TestTelemetryVisibility(t *testing.T) {
	r := newTelRig(t)
	r.runner.cfg.Telemetry = &gateway.TelemetryConfig{AdminCanHide: true}
	vis := func(hide bool, mod ...func(*gateway.TelemetryRequest)) gateway.QueueResult {
		t.Helper()
		set := func(q *gateway.TelemetryRequest) { q.AccountID, q.Hide = "", &hide }
		return r.optIn(false, "", append([]func(*gateway.TelemetryRequest){set}, mod...)...)
	}
	hidden := func() int {
		return r.count(`SELECT COUNT(*) FROM gateway_telemetry_hidden WHERE pubkey = ?`, r.repHex)
	}
	// Not opted in: hidden all the same.
	if res := vis(true); res.Status != telemetryStatusOK || hidden() != 1 {
		t.Fatalf("hide: %+v, %d", res, hidden())
	}
	var at int64
	if err := r.store.db.QueryRow(`SELECT hidden_at FROM gateway_telemetry_hidden`).Scan(&at); err != nil || at != r.clock.Unix() {
		t.Fatalf("hidden_at %d (%v)", at, err)
	}
	// Again: still one row, the first time kept.
	r.clock = r.clock.Add(time.Minute)
	if res := vis(true); res.Status != telemetryStatusOK || hidden() != 1 {
		t.Fatalf("hide again: %+v, %d", res, hidden())
	}
	if err := r.store.db.QueryRow(`SELECT hidden_at FROM gateway_telemetry_hidden`).Scan(&at); err != nil || at != r.clock.Add(-time.Minute).Unix() {
		t.Fatalf("hidden_at moved to %d", at)
	}
	// The owner opts in and out: the hide stays. A visibility request never
	// touches the opt-in.
	r.mustOptIn()
	if res := r.optIn(false, ""); res.Status != telemetryStatusOK || hidden() != 1 {
		t.Fatalf("opt-out: %+v, %d", res, hidden())
	}
	r.mustOptIn()
	if res := vis(false); res.Status != telemetryStatusOK || hidden() != 0 {
		t.Fatalf("show: %+v, %d", res, hidden())
	}
	if r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`) != 1 {
		t.Fatal("showing again changed the opt-in")
	}
	// Showing what is not hidden is fine.
	if res := vis(false); res.Status != telemetryStatusOK {
		t.Fatalf("show again: %+v", res)
	}
	// The option off: no new hide, but a hide can be undone.
	r.runner.cfg.Telemetry.AdminCanHide = false
	if res := vis(true); res.Status != gateway.StatusRefused || res.Reason != reasonHidingOff || hidden() != 0 {
		t.Fatalf("hide while off: %+v, %d", res, hidden())
	}
	r.exec(`INSERT INTO gateway_telemetry_hidden (pubkey, hidden_at) VALUES (?, 1)`, r.repHex)
	if res := vis(false); res.Status != telemetryStatusOK || hidden() != 0 {
		t.Fatalf("show while off: %+v, %d", res, hidden())
	}
	// Old, or not a valid visibility request: refused, nothing changed.
	r.runner.cfg.Telemetry.AdminCanHide = true
	if res := vis(true, func(q *gateway.TelemetryRequest) { q.CreatedAt -= 61 * 1000 }); res.Reason != reasonExpired || hidden() != 0 {
		t.Fatalf("too old: %+v", res)
	}
	if res := vis(true, func(q *gateway.TelemetryRequest) { q.AccountID = gwAccount }); res.Reason != reasonBadRequest || hidden() != 0 {
		t.Fatalf("with an account: %+v", res)
	}
}

// addRepeater links and opts in one more repeater of the owner's, through
// gwObserver, and returns its key.
func (r *telRig) addRepeater(seed byte) string {
	r.t.Helper()
	id, err := gateway.IdentityFromSeed(seedOf(seed))
	if err != nil {
		r.t.Fatal(err)
	}
	pk := hex.EncodeToString(id.PubKey[:])
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES (?, ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, "link-"+pk[:8], gwAccount, pk)
	r.exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, 'rep', 'repeater')`, pk)
	if res := r.optIn(true, gwObserver, func(q *gateway.TelemetryRequest) { q.Target = pk }); res.Status != telemetryStatusOK {
		r.t.Fatalf("opt-in %s: %+v", pk[:8], res)
	}
	return pk
}

// seedTelemetrySent puts n published telemetry rows through observer at at.
func seedTelemetrySent(t *testing.T, s *Store, n int, observer string, at int64) {
	t.Helper()
	for i := 0; i < n; i++ {
		id, _ := gateway.NewCommandID()
		e := gatewayLogEntry{ID: id, CreatedAt: at, AccountID: gwAccount, Observer: observer, Target: gwTarget, Source: gwSource,
			Route: 2, Len: 22, PacketHash: id[:16], Status: gateway.StatusPublished, PublishedAt: at, Kind: logKindTelemetry}
		if err := s.InsertGatewayLog(context.Background(), e); err != nil {
			t.Fatal(err)
		}
	}
}

func (r *telRig) backoff() (awaiting, misses int) {
	r.t.Helper()
	if err := r.store.db.QueryRow(`SELECT awaiting, misses FROM gateway_telemetry_nodes WHERE pubkey = ?`, r.repHex).Scan(&awaiting, &misses); err != nil {
		r.t.Fatal(err)
	}
	return
}

// Telemetry has a budget of its own: it does not
// use up the owner's 60 commands an hour or the instance's 600, and their
// commands do not use up its budget.
func TestTelemetryHasItsOwnBudget(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	other := strings.Repeat("D", 64)
	seedSent(t, r.store, 60, gwAccount, other, r.clock.Add(-time.Minute).Unix())
	seedSent(t, r.store, 600, "someone-else", other, r.clock.Add(-time.Minute).Unix())
	r.tick(0)
	if len(r.pub.calls) != 1 {
		t.Fatal("telemetry used up the owner's or the instance's commands")
	}
	// The other way: a full telemetry hour does not stop the owner's command.
	r2 := newTelRig(t)
	seedTelemetrySent(t, r2.store, 600, strings.Repeat("E", 64), r2.clock.Add(-time.Minute).Unix())
	if res := r2.send(r2.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("a browser command refused after telemetry: %+v", res)
	}
	if n := r2.count(`SELECT COUNT(*) FROM gateway_log WHERE kind IS NULL AND status = ?`, gateway.StatusPublished); n != 1 {
		t.Fatalf("%d browser rows", n)
	}
}

// At its budget a repeater waits: no log row, no try, and it goes out once
// the hour has room again. Answers by flood count against it too.
func TestTelemetryBudgetWaits(t *testing.T) {
	for _, c := range []struct {
		name string
		cfg  gateway.TelemetryConfig
		seed func(r *telRig)
	}{
		{"observer", gateway.TelemetryConfig{ObserverPerHour: 3}, func(r *telRig) {
			seedTelemetrySent(t, r.store, 3, gwObserver, r.clock.Add(-50*time.Minute).Unix())
		}},
		{"instance", gateway.TelemetryConfig{InstancePerHour: 4}, func(r *telRig) {
			seedTelemetrySent(t, r.store, 4, strings.Repeat("E", 64), r.clock.Add(-50*time.Minute).Unix())
		}},
		{"floods through the observer", gateway.TelemetryConfig{ObserverPerHour: 3}, func(r *telRig) {
			for i := 0; i < 3; i++ {
				r.exec(`INSERT INTO gateway_telemetry_floods (at, pubkey, observer) VALUES (?, ?, ?)`, r.clock.Add(-50*time.Minute).Unix(), gwTarget, gwObserver)
			}
		}},
		{"floods anywhere", gateway.TelemetryConfig{InstancePerHour: 3}, func(r *telRig) {
			for i := 0; i < 3; i++ {
				r.exec(`INSERT INTO gateway_telemetry_floods (at, pubkey, observer) VALUES (?, ?, ?)`, r.clock.Add(-50*time.Minute).Unix(), gwTarget, strings.Repeat("E", 64))
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newTelRig(t)
			cfg := c.cfg
			r.runner.cfg.Telemetry = &cfg
			r.mustOptIn()
			c.seed(r)
			rows := r.count(`SELECT COUNT(*) FROM gateway_log`)
			r.tick(0)
			if len(r.pub.calls) != 0 || r.count(`SELECT COUNT(*) FROM gateway_log`) != rows {
				t.Fatalf("published %d, rows %d → %d", len(r.pub.calls), rows, r.count(`SELECT COUNT(*) FROM gateway_log`))
			}
			if lastTry, _, _, _, lastErr := r.node(); lastTry != nil || lastErr != nil {
				t.Fatalf("waiting counted as a try: %v %v", lastTry, lastErr)
			}
			r.tick(9*time.Minute + 59*time.Second)
			if len(r.pub.calls) != 0 {
				t.Fatal("sent while the hour was still full")
			}
			r.tick(2 * time.Second)
			if len(r.pub.calls) != 1 {
				t.Fatal("not sent once the hour had room")
			}
		})
	}
}

// An observer's budget counts only what went through it: other observers'
// commands and flood answers leave it alone.
func TestTelemetryBudgetIsPerObserver(t *testing.T) {
	for _, c := range []struct {
		name string
		seed func(r *telRig, other string)
	}{
		{"commands", func(r *telRig, other string) {
			seedTelemetrySent(t, r.store, 3, other, r.clock.Add(-50*time.Minute).Unix())
		}},
		{"floods", func(r *telRig, other string) {
			for i := 0; i < 3; i++ {
				r.exec(`INSERT INTO gateway_telemetry_floods (at, pubkey, observer) VALUES (?, ?, ?)`, r.clock.Add(-50*time.Minute).Unix(), gwTarget, other)
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newTelRig(t)
			r.runner.cfg.Telemetry = &gateway.TelemetryConfig{ObserverPerHour: 3}
			r.mustOptIn()
			c.seed(r, strings.Repeat("E", 64))
			r.tick(0)
			if len(r.pub.calls) != 1 {
				t.Fatalf("another observer's %s held this one back", c.name)
			}
		})
	}
}

// One tick does not go past the budget, and the repeater waiting longest
// goes first.
func TestTelemetryBudgetOldestFirst(t *testing.T) {
	for _, c := range []struct {
		name string
		cfg  gateway.TelemetryConfig
	}{
		{"instance", gateway.TelemetryConfig{InstancePerHour: 2}},
		{"observer", gateway.TelemetryConfig{ObserverPerHour: 2}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newTelRig(t)
			cfg := c.cfg
			r.runner.cfg.Telemetry = &cfg
			r.runner.limits.ObserverSpacing = 0
			r.mustOptIn()
			a := r.addRepeater(0x41)
			b := r.addRepeater(0x42)
			r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, r.clock.Add(-3*time.Hour).Unix(), b)
			r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, r.clock.Add(-2*time.Hour).Unix(), a)
			r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, r.clock.Add(-90*time.Minute).Unix(), r.repHex)
			r.tick(0)
			// Every row, refused ones too: the third must not even be tried.
			if got := r.logTargets(); len(got) != 2 || got[0] != b || got[1] != a {
				t.Fatalf("logged %v, want %s then %s", got, b[:8], a[:8])
			}
			if lastTry, _, _, _, lastErr := r.node(); *lastTry != r.clock.Add(-90*time.Minute).Unix() || lastErr != nil {
				t.Fatal("the third went past the budget")
			}
		})
	}
}

// logTargets lists every audit row's target, oldest first.
func (r *telRig) logTargets() []string {
	r.t.Helper()
	var got []string
	rows, err := r.store.db.Query(`SELECT target FROM gateway_log ORDER BY seq`)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			r.t.Fatal(err)
		}
		got = append(got, s)
	}
	return got
}

// A PATH is held to the budget like a request: at the budget it waits, and
// once sent it counts against what is left for the tick.
func TestTelemetryBudgetPath(t *testing.T) {
	t.Run("waits at the budget", func(t *testing.T) {
		r := newTelRig(t)
		r.runner.cfg.Telemetry = &gateway.TelemetryConfig{ObserverPerHour: 2}
		r.mustOptIn()
		seedTelemetrySent(t, r.store, 2, gwObserver, r.clock.Add(-50*time.Minute).Unix())
		r.exec(`UPDATE gateway_telemetry_nodes SET last_flood_at = ? WHERE pubkey = ?`, r.clock.Add(-time.Minute).Unix(), r.repHex)
		r.tick(0)
		if len(r.pub.calls) != 0 || r.count(`SELECT COUNT(*) FROM gateway_log`) != 2 {
			t.Fatalf("published %d, %d rows", len(r.pub.calls), r.count(`SELECT COUNT(*) FROM gateway_log`))
		}
		if _, _, _, pathAt, lastErr := r.node(); pathAt != nil || lastErr != nil {
			t.Fatalf("a waiting PATH was tried: %v %v", pathAt, lastErr)
		}
	})
	t.Run("spends the budget", func(t *testing.T) {
		r := newTelRig(t)
		r.runner.cfg.Telemetry = &gateway.TelemetryConfig{InstancePerHour: 1}
		r.runner.limits.ObserverSpacing = 0
		r.mustOptIn()
		a := r.addRepeater(0x41)
		r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ?, last_flood_at = ? WHERE pubkey = ?`,
			r.clock.Add(-3*time.Hour).Unix(), r.clock.Add(-time.Minute).Unix(), r.repHex)
		r.exec(`UPDATE gateway_telemetry_nodes SET last_try_at = ? WHERE pubkey = ?`, r.clock.Add(-2*time.Hour).Unix(), a)
		r.tick(0)
		if got := r.logTargets(); len(got) != 1 || got[0] != r.repHex {
			t.Fatalf("logged %v, want only the PATH to %s", got, r.repHex[:8])
		}
		var lastTry int64
		var lastErr *string
		if err := r.store.db.QueryRow(`SELECT last_try_at, last_error FROM gateway_telemetry_nodes WHERE pubkey = ?`, a).Scan(&lastTry, &lastErr); err != nil {
			t.Fatal(err)
		}
		if lastTry != r.clock.Add(-2*time.Hour).Unix() || lastErr != nil {
			t.Fatalf("the request after the PATH went past the budget: %d %v", lastTry, lastErr)
		}
	})
}

// The gateway checks the budget again (the durable check): a telemetry
// command at the observer's or the instance's budget is refused, one below
// both goes out, and a browser command is not held to it.
func TestTelemetryBudgetDurableCheck(t *testing.T) {
	elsewhere := strings.Repeat("E", 64)
	for _, c := range []struct {
		name     string
		cfg      gateway.TelemetryConfig
		observer string // the 2 earlier telemetry commands went through it
		reason   string
	}{
		{"at the observer's budget", gateway.TelemetryConfig{ObserverPerHour: 2}, gwObserver, reasonTelemetryLimit},
		{"at the instance's budget", gateway.TelemetryConfig{InstancePerHour: 2}, elsewhere, reasonTelemetryLimit},
		{"one below both", gateway.TelemetryConfig{InstancePerHour: 3, ObserverPerHour: 3}, gwObserver, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newTelRig(t)
			cfg := c.cfg
			r.runner.cfg.Telemetry = &cfg
			seedTelemetrySent(t, r.store, 2, c.observer, r.clock.Add(-10*time.Minute).Unix())
			data, _ := json.Marshal(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f)))
			res := r.runner.handleAs(context.Background(), data, logKindTelemetry)
			if c.reason == "" {
				if res.Status != gateway.StatusPublished {
					t.Fatalf("telemetry below its budget: %+v", res)
				}
				return
			}
			if res.Reason != c.reason {
				t.Fatalf("telemetry at its budget: %+v", res)
			}
			if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE reason = ? AND kind = ?`, reasonTelemetryLimit, logKindTelemetry); n != 1 {
				t.Fatalf("%d refused telemetry rows", n)
			}
			data, _ = json.Marshal(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f)))
			if res := r.runner.handle(context.Background(), data); res.Status != gateway.StatusPublished {
				t.Fatalf("a browser command: %+v", res)
			}
		})
	}
}

// Answers by flood that land during a tick can use up the budget after the
// tick counted it. The gateway's check then refuses (telemetry_limit), and
// the repeater waits as at a counted budget: no try, no
// PATH marked as sent, and the tick's budget is read again.
func TestTelemetryBudgetRaceWaits(t *testing.T) {
	for _, path := range []bool{false, true} {
		r := newTelRig(t)
		r.runner.cfg.Telemetry = &gateway.TelemetryConfig{ObserverPerHour: 2}
		r.mustOptIn()
		if path {
			r.exec(`UPDATE gateway_telemetry_nodes SET last_flood_at = ? WHERE pubkey = ?`, r.clock.Add(-time.Minute).Unix(), r.repHex)
		}
		r.observerOn(r.clock)
		ctx := context.Background()
		if err := r.tr.loadNodes(ctx); err != nil {
			t.Fatal(err)
		}
		budget, err := r.tr.newBudget(ctx, r.clock)
		if err != nil || !budget.allows(gwObserver) {
			t.Fatalf("budget %v", err)
		}
		for i := 0; i < 2; i++ {
			r.exec(`INSERT INTO gateway_telemetry_floods (at, pubkey, observer) VALUES (?, ?, ?)`, r.clock.Unix(), gwTarget, gwObserver)
		}
		r.tr.mu.Lock()
		n := r.tr.nodes[r.repHex]
		r.tr.mu.Unlock()
		r.tr.runNode(ctx, n, r.clock, budget)
		if got := r.count(`SELECT COUNT(*) FROM gateway_log WHERE reason = ?`, reasonTelemetryLimit); got != 1 || len(r.pub.calls) != 0 {
			t.Fatalf("path %v: %d refused rows, %d published", path, got, len(r.pub.calls))
		}
		if lastTry, _, _, pathAt, lastErr := r.node(); lastTry != nil || pathAt != nil || lastErr != nil {
			t.Fatalf("path %v: counted as a try: %v %v %v", path, lastTry, pathAt, lastErr)
		}
		if budget.allows(gwObserver) {
			t.Fatalf("path %v: the tick's budget was not read again", path)
		}
	}
}

// After BackoffAfter requests in a row get no answer, a repeater is asked
// only every BackoffHours; an answer brings the interval back.
func TestTelemetryBacksOff(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	r.tick(time.Hour)
	r.tick(time.Hour)
	if len(r.pub.calls) != 3 {
		t.Fatalf("published %d of the first three", len(r.pub.calls))
	}
	if aw, m := r.backoff(); aw != 1 || m != 2 {
		t.Fatalf("awaiting %d misses %d after three unanswered", aw, m)
	}
	r.tick(time.Hour)
	if len(r.pub.calls) != 3 {
		t.Fatal("asked hourly after three unanswered")
	}
	r.tick(5*time.Hour - time.Second)
	if len(r.pub.calls) != 3 {
		t.Fatal("asked before the back-off interval")
	}
	r.tick(time.Second)
	if len(r.pub.calls) != 4 {
		t.Fatal("not asked after the back-off interval")
	}
	r.clock = r.clock.Add(3 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))
	if aw, m := r.backoff(); aw != 0 || m != 0 {
		t.Fatalf("awaiting %d misses %d after an answer", aw, m)
	}
	r.tick(time.Hour)
	if len(r.pub.calls) != 5 {
		t.Fatal("not hourly again after an answer")
	}
	// Opting in again starts over too.
	r.tick(time.Hour)
	r.tick(time.Hour)
	if aw, m := r.backoff(); aw != 1 || m != 2 {
		t.Fatalf("awaiting %d misses %d", aw, m)
	}
	r.mustOptIn()
	if aw, m := r.backoff(); aw != 0 || m != 0 {
		t.Fatalf("awaiting %d misses %d after opting in again", aw, m)
	}
}

// A request the observer never put on air (dropped, or the radio failed) is
// not a request the repeater left unanswered; one it sent
// (or cannot tell, unknown) is. A browser command's result leaves the
// back-off alone.
func TestTelemetryUnsentIsNoMiss(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	cfg := gatewayTestConfig()
	result := func(status string) {
		t.Helper()
		var id string
		if err := r.store.db.QueryRow(`SELECT id FROM gateway_log ORDER BY seq DESC LIMIT 1`).Scan(&id); err != nil {
			t.Fatal(err)
		}
		handleMessage(r.store, "test", MQTTSource{Name: gwSource},
			newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", resultJSON(gwObserver, id, status)), nil, nil, cfg)
	}
	for i, c := range []struct {
		status           string
		awaiting, misses int
	}{
		{gateway.StatusDropped, 0, 0},
		{gateway.StatusSent, 1, 0},
		{gateway.StatusFailed, 0, 1},
		{gateway.StatusUnknown, 1, 1},
	} {
		if i == 0 {
			r.tick(0)
		} else {
			r.tick(time.Hour)
		}
		if len(r.pub.calls) != i+1 {
			t.Fatalf("request %d not sent", i+1)
		}
		result(c.status)
		if aw, m := r.backoff(); aw != c.awaiting || m != c.misses {
			t.Fatalf("after %s: awaiting %d misses %d, want %d %d", c.status, aw, m, c.awaiting, c.misses)
		}
	}
	// A browser command to the same repeater through the same observer, a
	// minute later, dropped: no change.
	r.clock = r.clock.Add(time.Minute)
	browser := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, r.rep.PubKey[0]))
	browser.Target = r.repHex
	if res := r.send(browser); res.Status != gateway.StatusPublished {
		t.Fatalf("browser command: %+v", res)
	}
	result(gateway.StatusDropped)
	if aw, m := r.backoff(); aw != 1 || m != 1 {
		t.Fatalf("a browser command's result changed the back-off: %d %d", aw, m)
	}
}

// The observer's result can come back before send returns (it dropped the
// command at once). The request is still no miss: it is
// awaited under its command id, and the runner reads the result already in.
func TestTelemetryQuickResultIsBoundToItsRequest(t *testing.T) {
	for _, c := range []struct {
		status   string
		awaiting int
	}{
		{gateway.StatusDropped, 0},
		{gateway.StatusFailed, 0},
		{gateway.StatusSent, 1},
	} {
		t.Run(c.status, func(t *testing.T) {
			r := newTelRig(t)
			r.mustOptIn()
			cfg := gatewayTestConfig()
			r.pub.onPublish = func(topic string, payload []byte) {
				var cmd struct {
					ID string `json:"id"`
				}
				if err := json.Unmarshal(payload, &cmd); err != nil || cmd.ID == "" {
					t.Fatalf("command %s: %v", payload, err)
				}
				handleMessage(r.store, "test", MQTTSource{Name: gwSource},
					newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", resultJSON(gwObserver, cmd.ID, c.status)), nil, nil, cfg)
			}
			r.tick(0)
			if len(r.pub.calls) != 1 {
				t.Fatal("not sent")
			}
			if aw, m := r.backoff(); aw != c.awaiting || m != 0 {
				t.Fatalf("awaiting %d misses %d, want %d 0", aw, m, c.awaiting)
			}
			// The next request: only a sent one before it is a miss.
			r.pub.onPublish = nil
			r.tick(time.Hour)
			if len(r.pub.calls) != 2 {
				t.Fatal("the next request not sent")
			}
			if aw, m := r.backoff(); aw != 1 || m != c.awaiting {
				t.Fatalf("next: awaiting %d misses %d, want 1 %d", aw, m, c.awaiting)
			}
		})
	}
}

// The repeater's answer can be heard before send returns: its tag is
// waited for from before the request goes out.
func TestTelemetryAnswerBeforeSendReturns(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.pub.onPublish = func(string, []byte) {
		r.tr.Observe(r.answer(false, uint32(r.clock.Unix()), lpp))
	}
	r.tick(0)
	if len(r.pub.calls) != 1 {
		t.Fatal("not sent")
	}
	if got := r.readings(); len(got) != 2 {
		t.Fatalf("readings %v", got)
	}
	if aw, m := r.backoff(); aw != 0 || m != 0 {
		t.Fatalf("answered, yet awaiting %d misses %d", aw, m)
	}
}

// An answer that comes after the owner's link ended stores nothing: the
// link is read in the transaction that would store it.
func TestTelemetryAnswerAfterTheLinkEndedIsNotStored(t *testing.T) {
	for _, c := range []struct{ name, end string }{
		{"removed", `UPDATE account_node_links SET status = 'removed', ended_at = 2 WHERE link_id = 'link-rep'`},
		{"only self-reported", `UPDATE account_node_links SET tier = 'self_reported', proof_hash = NULL WHERE link_id = 'link-rep'`},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newTelRig(t)
			r.mustOptIn()
			r.tick(0)
			tag := uint32(r.clock.Unix())
			r.exec(c.end)
			r.clock = r.clock.Add(4 * time.Second)
			r.tr.Observe(r.answer(true, tag, lpp))
			if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`) + r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods`); n != 0 {
				t.Fatalf("%d rows stored after the link ended", n)
			}
			if _, lastOK, lastFlood, _, _ := r.node(); lastOK != nil || lastFlood != nil {
				t.Fatalf("ok %v flood %v after the link ended", lastOK, lastFlood)
			}
		})
	}
}

// Opting in again, or off and on again, is no way to ask sooner: the next
// request is due an interval after the last one sent, and
// the repeater does not jump the budget's queue. The first opt-in is due at
// once, and the last answer comes back from the stored readings.
func TestTelemetryOptInAgainIsNoShortcut(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	if len(r.pub.calls) != 1 {
		t.Fatal("the first opt-in was not due at once")
	}
	sentAt := r.clock.Unix()
	r.seedReading(r.repHex, sentAt+2, "voltage", 1, 4)
	r.exec(`UPDATE gateway_telemetry_nodes SET last_ok_at = ? WHERE pubkey = ?`, sentAt+2, r.repHex)
	r.tick(time.Minute)
	r.mustOptIn()
	r.tick(time.Minute)
	if len(r.pub.calls) != 1 {
		t.Fatal("opting in again sent a request at once")
	}
	if lastTry, _, _, _, _ := r.node(); lastTry == nil || *lastTry != sentAt {
		t.Fatalf("opting in again lost the last try: %v", lastTry)
	}
	if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
		t.Fatalf("off: %+v", res)
	}
	r.mustOptIn()
	if lastTry, lastOK, _, _, _ := r.node(); lastTry == nil || *lastTry != sentAt || lastOK == nil || *lastOK != sentAt+2 {
		t.Fatalf("off and on again: last try %v, last answer %v", lastTry, lastOK)
	}
	r.tick(time.Minute)
	if len(r.pub.calls) != 1 {
		t.Fatal("off and on again sent a request at once")
	}
	r.tick(time.Hour - 3*time.Minute - time.Second)
	if len(r.pub.calls) != 1 {
		t.Fatal("asked before the interval")
	}
	r.tick(time.Second)
	if len(r.pub.calls) != 2 {
		t.Fatal("not asked an interval after the last request")
	}
}

// An answer stores the observer its request went through (last_ok_observer),
// for the Scout's list: a move to another observer keeps the repeater's last
// answer but not as the new observer's, an answer to a request sent through
// the observer before is that one's even when it comes after the move, and
// off and on again starts with none known. last_ok_at, which the node page
// and the follow-ups read, is as before.
func TestTelemetryLastAnswerKeepsItsObserver(t *testing.T) {
	r := newTelRig(t)
	other := strings.Repeat("E", 64)
	otherOn := func() {
		t.Helper()
		r.linkObserver(other)
		if err := r.store.UpsertObserverAt(other, "bench2", "XXX", nil, ""); err != nil {
			t.Fatal(err)
		}
		d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}
		if err := r.store.UpdateObserverDownlink(other, gwSource, d, r.clock); err != nil {
			t.Fatal(err)
		}
	}
	okObserver := func() (lastOK *int64, observer *string) {
		t.Helper()
		if err := r.store.db.QueryRow(`SELECT last_ok_at, last_ok_observer FROM gateway_telemetry_nodes WHERE pubkey = ?`,
			r.repHex).Scan(&lastOK, &observer); err != nil {
			t.Fatal(err)
		}
		return
	}
	want := func(step string, at int64, observer string) {
		t.Helper()
		lastOK, obs := okObserver()
		if lastOK == nil || *lastOK != at || (observer == "") != (obs == nil) || (obs != nil && *obs != observer) {
			t.Fatalf("%s: last answer %v through %v, want %d through %q", step, lastOK, obs, at, observer)
		}
	}
	r.mustOptIn()
	r.tick(0)
	r.tr.Observe(r.answer(false, uint32(r.clock.Unix()), lpp))
	first := r.clock.Unix()
	want("first answer", first, gwObserver)
	// The next request goes out through this observer; the owner moves the
	// repeater before its answer comes.
	r.tick(time.Hour)
	if len(r.pub.calls) != 2 {
		t.Fatalf("published %d", len(r.pub.calls))
	}
	tag := uint32(r.clock.Unix())
	r.clock = r.clock.Add(time.Minute)
	otherOn()
	if res := r.optIn(true, other); res.Status != telemetryStatusOK {
		t.Fatalf("move: %+v", res)
	}
	want("moved", first, gwObserver)
	// A tick between: the runner now has the repeater on the new observer,
	// and asks nothing yet (an interval after the last request).
	r.clock = r.clock.Add(time.Minute)
	otherOn()
	r.observerOn(r.clock)
	r.tr.RunOnce(context.Background())
	if len(r.pub.calls) != 2 {
		t.Fatalf("moving asked at once: published %d", len(r.pub.calls))
	}
	r.tr.Observe(r.answer(false, tag, lpp))
	late := r.clock.Unix()
	want("an answer to the request before the move", late, gwObserver)
	// The first request through the new observer, an interval after the last.
	r.clock = r.clock.Add(time.Hour)
	otherOn()
	r.observerOn(r.clock)
	r.tr.RunOnce(context.Background())
	if len(r.pub.calls) != 3 {
		t.Fatalf("published %d", len(r.pub.calls))
	}
	r.tr.Observe(r.answer(false, uint32(r.clock.Unix()), lpp))
	want("an answer through the new observer", r.clock.Unix(), other)
	// Off and on again: the time from the readings, through none known.
	if res := r.optIn(false, ""); res.Status != telemetryStatusOK {
		t.Fatalf("off: %+v", res)
	}
	if res := r.optIn(true, other); res.Status != telemetryStatusOK {
		t.Fatalf("on again: %+v", res)
	}
	want("off and on again", r.clock.Unix(), "")
}

// An answer by flood is kept for the budget, under the repeater's observer,
// and pruned once it no longer counts.
func TestTelemetryRecordsFloodAnswers(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	r.clock = r.clock.Add(4 * time.Second)
	r.tr.Observe(r.answer(true, r.sentTag(), lpp))
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods WHERE pubkey = ? AND observer = ? AND at = ?`, r.repHex, gwObserver, r.clock.Unix()); n != 1 {
		t.Fatalf("%d flood rows", n)
	}
	floodAt := r.clock
	r.tick(5 * time.Second) // the PATH
	r.tick(time.Hour)
	r.clock = r.clock.Add(4 * time.Second)
	r.tr.Observe(r.answer(false, r.sentTag(), lpp))
	if _, lastOK, _, _, _ := r.node(); lastOK == nil || *lastOK != r.clock.Unix() {
		t.Fatal("the direct answer was not taken")
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods`); n != 1 {
		t.Fatalf("a direct answer was kept as a flood: %d rows", n)
	}
	pruneTelemetry(context.Background(), r.store, r.tr.queue, r.tr.series, floodAt.Add(2*time.Hour), r.tr.retention)
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods`); n != 1 {
		t.Fatal("pruned while it may still count")
	}
	pruneTelemetry(context.Background(), r.store, r.tr.queue, r.tr.series, floodAt.Add(2*time.Hour+time.Second), r.tr.retention)
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods`); n != 0 {
		t.Fatal("not pruned")
	}
}
