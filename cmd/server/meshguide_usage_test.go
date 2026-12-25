package main

import (
	"bytes"
	"crypto/aes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"log"
	"math/rand"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channel"
)

// #1326 M3c: how much each suggested channel is used, from our own data.

const meshguideSecretText = "Bob: SECRET-PLAINTEXT-1326"

var usageNow = time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

// grpPayload is hash byte, MAC and ciphertext of a message sent on name,
// built the way the firmware does (Utils::encryptThenMAC).
func grpPayload(t testing.TB, name, text string) (hash byte, mac, ct []byte) {
	t.Helper()
	key := channel.DeriveKey(name)
	plain := make([]byte, 48)
	copy(plain, append([]byte{0x01, 0x02, 0x03, 0x04, 0x00}, text...))
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	ct = make([]byte, len(plain))
	for i := 0; i < len(plain); i += aes.BlockSize {
		block.Encrypt(ct[i:i+aes.BlockSize], plain[i:i+aes.BlockSize])
	}
	secret := make([]byte, 32)
	copy(secret, key)
	h := hmac.New(sha256.New, secret)
	h.Write(ct)
	return channel.ChannelHash(key), h.Sum(nil)[:2], ct
}

var usageTxID int

func usageTx(firstSeen time.Time, decoded string) *StoreTx {
	usageTxID++
	pt := 5
	return &StoreTx{ID: usageTxID, Hash: fmt.Sprintf("u%06d", usageTxID), PayloadType: &pt,
		FirstSeen: firstSeen.UTC().Format(time.RFC3339), DecodedJSON: decoded}
}

// decodedTx is a message the ingestor decoded under name.
func decodedTx(at time.Time, name string) *StoreTx {
	k := channel.DeriveKey(name)
	b, _ := json.Marshal(map[string]any{"type": "CHAN", "channel": name, "channelHash": int(channel.ChannelHash(k)),
		"channelHashHex": fmt.Sprintf("%02X", channel.ChannelHash(k)), "decryptionStatus": "decrypted",
		"sender": "Bob", "text": meshguideSecretText})
	return usageTx(at, string(b))
}

// undecodedTx is a message on name the ingestor had no key for.
func undecodedTx(t testing.TB, at time.Time, name, status string) *StoreTx {
	h, mac, ct := grpPayload(t, name, meshguideSecretText)
	return rawGrpTx(at, h, mac, ct, status)
}

func rawGrpTx(at time.Time, h byte, mac, ct []byte, status string) *StoreTx {
	b, _ := json.Marshal(map[string]any{"type": "GRP_TXT", "channelHash": int(h), "channelHashHex": fmt.Sprintf("%02X", h),
		"decryptionStatus": status, "mac": hex.EncodeToString(mac), "encryptedData": hex.EncodeToString(ct)})
	return usageTx(at, string(b))
}

func usageStore(txs ...*StoreTx) *PacketStore {
	s := &PacketStore{byPayloadType: map[int][]*StoreTx{}, loaded: true}
	for _, tx := range txs {
		s.packets = append(s.packets, tx)
		s.byPayloadType[5] = append(s.byPayloadType[5], tx)
	}
	return s
}

func TestMeshguideUsageDecodedByName(t *testing.T) {
	l := parseMeshguideFixture(t)
	s := usageStore(
		decodedTx(usageNow.Add(-8*24*time.Hour), "#dk-fyn"), // outside the window
		decodedTx(usageNow.Add(-3*time.Hour), "#dk-fyn"),
		decodedTx(usageNow.Add(-2*time.Hour), "#DK-fyn"), // a different name: case counts
		decodedTx(usageNow.Add(-90*time.Minute), "#dk-fyn"),
		decodedTx(usageNow.Add(-1*time.Hour), "#dk-fyn"),
		decodedTx(usageNow.Add(-1*time.Hour), "#unlisted"),
	)
	u := meshguideUsagePass(s, l, usageNow)
	got := u.byName["#dk-fyn"]
	if got.Messages != 3 || got.Decoded != 3 || got.MACVerified != 0 || got.Method != "decoded" {
		t.Fatalf("#dk-fyn = %+v", got)
	}
	if got.LastHeard != usageNow.Add(-time.Hour).Format(time.RFC3339) || got.Days != 7 {
		t.Fatalf("#dk-fyn = %+v", got)
	}
	if n := u.byName["#dk"]; n.Messages != 0 || n.Method != "none" || n.LastHeard != "" {
		t.Fatalf("#dk = %+v", n)
	}
	if _, ok := u.byName["#unlisted"]; ok {
		t.Fatal("an unlisted channel got a count")
	}
}

// #gilleleje and #skanderborg share hash byte 7B; the MAC tells them apart,
// and a message of an unlisted channel on the same byte is never counted:
// #dk424 is a generated row (left out), #dk5883 too.
func TestMeshguideUsageMACVerified(t *testing.T) {
	l := parseMeshguideFixture(t)
	at := usageNow.Add(-time.Hour)
	h, mac, ct := grpPayload(t, "#gilleleje", "x")
	if h != 0x7B {
		t.Fatalf("#gilleleje hash %02X", h)
	}
	for _, n := range []string{"#skanderborg", "#dk424", "#dk5883"} {
		if hb, _, _ := grpPayload(t, n, "x"); hb != 0x7B {
			t.Fatalf("%s hash %02X", n, hb)
		}
	}
	s := usageStore(
		undecodedTx(t, at, "#gilleleje", "no_key"),
		undecodedTx(t, at, "#gilleleje", "decryption_failed"),
		undecodedTx(t, at, "#skanderborg", "no_key"),
		undecodedTx(t, at, "#dk424", "no_key"),
		undecodedTx(t, at, "#dk424", "no_key"),
		undecodedTx(t, at, "#dk5883", "decryption_failed"),
		rawGrpTx(at, 0x7B, []byte{mac[0] ^ 0xFF, mac[1]}, ct, "no_key"), // wrong MAC
		rawGrpTx(at, 0x7B, mac, ct[:17], "no_key"),                      // not block-aligned
		decodedTx(at, "#gilleleje"),
	)
	u := meshguideUsagePass(s, l, usageNow)
	if g := u.byName["#gilleleje"]; g.Messages != 3 || g.Decoded != 1 || g.MACVerified != 2 || g.Method != "decoded+mac" {
		t.Fatalf("#gilleleje = %+v", g)
	}
	if k := u.byName["#skanderborg"]; k.Messages != 1 || k.MACVerified != 1 || k.Method != "mac" {
		t.Fatalf("#skanderborg = %+v", k)
	}
	total := 0
	for _, v := range u.byName {
		total += v.Messages
	}
	if total != 4 {
		t.Fatalf("%d messages counted in all, want 4: %+v", total, u.byName)
	}
}

// No text is decrypted, logged, stored or served.
func TestMeshguideUsageNoTextAnywhere(t *testing.T) {
	var logs bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(prev)

	l := parseMeshguideFixture(t)
	at := usageNow.Add(-time.Hour)
	s := usageStore(undecodedTx(t, at, "#gilleleje", "no_key"), decodedTx(at, "#dk-fyn"))
	src := newMeshguideServed(l)
	src.refreshUsage(s, usageNow)
	srv := &Server{meshguide: src}
	body := getKnownChannels(t, srv, "/api/known-channels")
	stored := fmt.Sprintf("%+v", *src.usage.Load())
	for what, text := range map[string]string{"logs": logs.String(), "response": body, "snapshot": stored} {
		if strings.Contains(text, "SECRET-PLAINTEXT") || strings.Contains(text, "Bob") {
			t.Errorf("message text in the %s: %s", what, text)
		}
	}
	if !strings.Contains(body, `"macVerified":1`) {
		t.Fatalf("the MAC count is not served: %s", body)
	}
	// The pass reads no text field ...
	for _, typ := range []reflect.Type{reflect.TypeOf(meshguideUsageDecoded{}), reflect.TypeOf(MeshguideUsage{}), reflect.TypeOf(meshguideUsageTx{})} {
		for i := 0; i < typ.NumField(); i++ {
			if n := strings.ToLower(typ.Field(i).Name); strings.Contains(n, "text") || strings.Contains(n, "sender") || strings.Contains(n, "plain") {
				t.Errorf("%s has a text field %s", typ, typ.Field(i).Name)
			}
		}
	}
	// ... and cannot decrypt: no AES, no channel.Decrypt in its source.
	af, err := parser.ParseFile(token.NewFileSet(), "meshguide_usage.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, im := range af.Imports {
		if p, _ := strconv.Unquote(im.Path.Value); p == "crypto/aes" || p == "crypto/cipher" {
			t.Errorf("meshguide_usage.go imports %s", p)
		}
	}
	ast.Inspect(af, func(n ast.Node) bool {
		if sel, ok := n.(*ast.SelectorExpr); ok && (sel.Sel.Name == "Decrypt" || sel.Sel.Name == "ParsePlaintext") {
			t.Errorf("meshguide_usage.go calls %s", sel.Sel.Name)
		}
		return true
	})
}

// When the store holds less than 7 days, the window says so.
func TestMeshguideUsageWindowShortens(t *testing.T) {
	l := parseMeshguideFixture(t)
	s := usageStore(decodedTx(usageNow.Add(-50*time.Hour), "#dk"), decodedTx(usageNow.Add(-time.Hour), "#dk"))
	u := meshguideUsagePass(s, l, usageNow)
	if d := u.byName["#dk"]; d.Days != 2 || d.Since != usageNow.Add(-50*time.Hour).Format(time.RFC3339) || d.Messages != 2 {
		t.Fatalf("#dk = %+v", d)
	}
	if u.Days != 2 {
		t.Fatalf("snapshot days %d", u.Days)
	}
	empty := meshguideUsagePass(usageStore(), l, usageNow)
	if d := empty.byName["#dk"]; d.Days != 0 || d.Messages != 0 {
		t.Fatalf("empty store: %+v", d)
	}
}

// A hidden channel shows neither its row nor a count.
func TestMeshguideUsageHiddenNoCount(t *testing.T) {
	l := parseMeshguideFixture(t)
	at := usageNow.Add(-time.Hour)
	src := newMeshguideServed(l)
	src.refreshUsage(usageStore(undecodedTx(t, at, "#gilleleje", "no_key"), decodedTx(at, "#gilleleje")), usageNow)
	srv := &Server{meshguide: src, proposals: hiddenProposals("#Gilleleje")}
	body := getKnownChannels(t, srv, "/api/known-channels")
	if strings.Contains(body, "gilleleje") || strings.Contains(body, `"messages":2`) {
		t.Fatalf("a hidden channel is served: %s", body)
	}
}

func TestMeshguideUsageServed(t *testing.T) {
	l := parseMeshguideFixture(t)
	at := usageNow.Add(-time.Hour)
	src := newMeshguideServed(l)
	srv := &Server{meshguide: src}
	var resp KnownChannelsSnapshot
	if err := json.Unmarshal([]byte(getKnownChannels(t, srv, "/api/known-channels")), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Entries[0].Usage != nil || resp.Meshguide.Usage != nil {
		t.Fatal("usage before the first pass")
	}
	src.refreshUsage(usageStore(undecodedTx(t, at, "#horsens", "no_key"), decodedTx(at, "#horsens")), usageNow)
	if err := json.Unmarshal([]byte(getKnownChannels(t, srv, "/api/known-channels")), &resp); err != nil {
		t.Fatal(err)
	}
	u := resp.Entries[0].Usage
	if resp.Entries[0].Channel != "#horsens" || u == nil || u.Messages != 2 || u.Decoded != 1 || u.MACVerified != 1 ||
		u.Method != "decoded+mac" || u.Days != 1 || u.LastHeard == "" {
		t.Fatalf("usage %+v", u)
	}
	st := resp.Meshguide.Usage
	if st == nil || st.Packets != 2 || st.BuiltAt.IsZero() || st.Days != 1 || !strings.Contains(st.Methods, "MAC") {
		t.Fatalf("usage status %+v", st)
	}
	for _, e := range resp.Entries[1:] {
		if e.Usage == nil || e.Usage.Messages != 0 || e.Usage.Method != "none" {
			t.Fatalf("%s: %+v", e.Channel, e.Usage)
		}
	}
}

// synthUsageStore is n GRP_TXT over the last 7 days: 40 % decoded (half of
// them on a listed name), 60 % undecoded on random hash bytes, an eighth of
// those on a listed name.
func synthUsageStore(t testing.TB, l *meshguideList, n int) *PacketStore {
	t.Helper()
	r := rand.New(rand.NewSource(1326))
	txs := make([]*StoreTx, n)
	listed := make([]string, len(l.Channels))
	for i, c := range l.Channels {
		listed[i] = c.Channel
	}
	payloads := make([][3][]byte, len(listed))
	for i, name := range listed {
		h, mac, ct := grpPayload(t, name, "x")
		payloads[i] = [3][]byte{{h}, mac, ct}
	}
	start := usageNow.Add(-7 * 24 * time.Hour)
	for i := range txs {
		at := start.Add(time.Duration(i) * (7 * 24 * time.Hour / time.Duration(n)))
		switch {
		case i%5 < 2:
			name := "#other"
			if r.Intn(2) == 0 {
				name = listed[r.Intn(len(listed))]
			}
			txs[i] = decodedTx(at, name)
		case r.Intn(8) == 0:
			p := payloads[r.Intn(len(payloads))]
			txs[i] = rawGrpTx(at, p[0][0], p[1], p[2], "no_key")
		default:
			ct := make([]byte, 48)
			r.Read(ct)
			txs[i] = rawGrpTx(at, byte(r.Intn(256)), []byte{byte(r.Intn(256)), byte(r.Intn(256))}, ct, "no_key")
		}
	}
	return usageStore(txs...)
}

// The pass holds the store lock only while it copies references: a writer
// gets the lock while the pass parses and checks.
func TestMeshguideUsageLockOnlyForCopy(t *testing.T) {
	l := parseMeshguideFixture(t)
	s := synthUsageStore(t, l, 2000)
	called := false
	meshguideUsageAfterCopy = func() {
		called = true
		if !s.mu.TryLock() {
			t.Error("the store lock is held after the copy")
			return
		}
		s.mu.Unlock()
	}
	defer func() { meshguideUsageAfterCopy = nil }()
	u := meshguideUsagePass(s, l, usageNow)
	if !called || u.Packets == 0 {
		t.Fatalf("called=%v packets=%d", called, u.Packets)
	}
}

// A wall-clock guard on 80,000 packets. It catches a pass gone quadratic or
// a store lock held for the whole pass. The real guard on the lock is the
// structural TestMeshguideUsageLockOnlyForCopy. The plan's tight numbers
// (pass under 300 ms, lock under 1 ms) are BenchmarkMeshguideUsagePass80k's
// to show. The limits here are wide, so a loaded CI runner passes them, and
// wider still in a -race build. The best pass and the best lock are taken
// from the three runs separately.
func TestMeshguideUsagePassBudget(t *testing.T) {
	l := parseMeshguideFixture(t)
	s := synthUsageStore(t, l, 80000)
	u := meshguideUsagePass(s, l, usageNow)
	bestPass, bestLock := u.Pass, u.Lock
	for i := 0; i < 2; i++ {
		u := meshguideUsagePass(s, l, usageNow)
		if u.Pass < bestPass {
			bestPass = u.Pass
		}
		if u.Lock < bestLock {
			bestLock = u.Lock
		}
	}
	counted := 0
	for _, v := range u.byName {
		counted += v.Messages
	}
	t.Logf("80,000 GRP_TXT: best pass %v, best time under the store lock %v, %d in the window, %d counted on %d channels",
		bestPass, bestLock, u.Packets, counted, len(u.byName))
	// Measured: a pass of 53-84 ms and a lock of 0.55-0.96 ms without
	// -race, 1.07-1.52 s and 3.8-15.6 ms with it (idle and shared
	// machines). A lock held for the whole pass lasts as long as the pass,
	// so it is over the lock limit either way.
	passLimit, lockLimit := time.Second, 10*time.Millisecond
	if raceBuild {
		passLimit, lockLimit = 15*time.Second, 200*time.Millisecond
	}
	if bestPass > passLimit || bestLock > lockLimit {
		t.Fatalf("pass %v (limit %v), lock %v (limit %v)", bestPass, passLimit, bestLock, lockLimit)
	}
}

func BenchmarkMeshguideUsagePass80k(b *testing.B) {
	l := parseMeshguideFixture(b)
	s := synthUsageStore(b, l, 80000)
	b.ReportAllocs()
	b.ResetTimer()
	var lock time.Duration
	for i := 0; i < b.N; i++ {
		lock += meshguideUsagePass(s, l, usageNow).Lock
	}
	b.ReportMetric(float64(lock.Microseconds())/float64(b.N), "lock-µs/op")
}

// While the store is still loading at startup, a pass is not served: its
// counts would be partial. The previous pass stays.
func TestMeshguideUsageNotStoredWhileLoading(t *testing.T) {
	l := parseMeshguideFixture(t)
	src := newMeshguideServed(l)
	s := usageStore(decodedTx(usageNow.Add(-time.Hour), "#dk"))
	s.loaded = false
	if u := src.refreshUsage(s, usageNow); u == nil || !u.loading || src.usage.Load() != nil {
		t.Fatal("a pass made while loading was stored")
	}
	s.loaded = true
	if src.refreshUsage(s, usageNow); src.usage.Load() == nil || src.usage.Load().byName["#dk"].Messages != 1 {
		t.Fatal("the pass after loading was not stored")
	}
}
