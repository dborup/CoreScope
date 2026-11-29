package main

import (
	"crypto/ed25519"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// #1048 — only an advert newer than the newest one already applied for a
// pubkey may change name/role/position and log a Node Change. Every advert
// here is firmware-shaped (Mesh::createAdvert: pubkey, the RTC timestamp,
// an Ed25519 signature over pubkey+timestamp+appdata, then appdata) and
// signed with a TEST key from testKey; no real node key is used.

// Advert types (firmware src/helpers/AdvertDataHelpers.h).
const advRoom byte = 0x03

// VolatileRTCClock's boot time (firmware src/helpers/ArduinoHelpers.h): a
// board without an RTC chip restarts its clock here on every reboot.
const volatileRTCBoot uint32 = 1715770351

var (
	posCph = [2]float64{55.676100, 12.568300}
	posAar = [2]float64{56.162900, 10.203900} // ~150 km from posCph
)

type advert1048 struct {
	ts   uint32
	role byte
	pos  [2]float64
	name string
}

type rig1048 struct {
	t     *testing.T
	path  string
	store *Store
	clock time.Time
	pub   ed25519.PublicKey
	priv  ed25519.PrivateKey
	pk    string
}

func newRig1048(t *testing.T) *rig1048 {
	t.Helper()
	r := &rig1048{t: t, path: filepath.Join(t.TempDir(), "test.db"), clock: time.Now().UTC().Truncate(time.Second)}
	r.pub, r.priv = testKey(48)
	r.pk = hex.EncodeToString(r.pub)
	r.open()
	return r
}

// open (re)opens the store on the same DB file, as an ingestor restart does.
func (r *rig1048) open() {
	r.t.Helper()
	if r.store != nil {
		r.store.Close()
	}
	r.store = nil
	s, err := openStore1048(r.path, func() time.Time { return r.clock })
	if err != nil {
		r.t.Fatal(err)
	}
	s.backfillWg.Wait()
	r.store = s
	r.t.Cleanup(func() { s.Close() })
}

// raw builds the advert's raw hex; copy k > 0 carries a k-byte path, as a
// copy relayed along a different route does (same content hash).
func (r *rig1048) raw(a advert1048, copyN int) string {
	lat, lon := a.pos[0], a.pos[1]
	full := buildAdvertHex(r.pub, r.priv, a.ts, firmwareAppdata(a.role, &lat, &lon, a.name))
	if copyN == 0 {
		return full
	}
	hops := ""
	for i := 0; i < copyN; i++ {
		hops += fmt.Sprintf("%02x", 0xa0+i)
	}
	return full[:2] + fmt.Sprintf("%02x", copyN) + hops + full[4:]
}

func (r *rig1048) ingest(a advert1048, copyN int, observer string) {
	r.t.Helper()
	msg := newMockMsg("meshcore/DK/"+observer+"/packet", `{"raw":"`+r.raw(a, copyN)+`","origin":"`+observer+`"}`)
	handleMessage(r.store, "test", MQTTSource{Name: "test"}, msg, nil, nil, &Config{})
}

func (r *rig1048) node() (name, role string, lat, lon float64) {
	r.t.Helper()
	if err := r.store.db.QueryRow(`SELECT name, role, lat, lon FROM nodes WHERE public_key = ?`, r.pk).Scan(&name, &role, &lat, &lon); err != nil {
		r.t.Fatalf("node row: %v", err)
	}
	return
}

func (r *rig1048) changes(kind string) int {
	r.t.Helper()
	var n int
	if err := r.store.db.QueryRow(`SELECT COUNT(*) FROM node_changes WHERE public_key = ? AND change_type = ?`, r.pk, kind).Scan(&n); err != nil {
		r.t.Fatal(err)
	}
	return n
}

func (r *rig1048) observations() int {
	r.t.Helper()
	var n int
	if err := r.store.db.QueryRow(`SELECT COUNT(*) FROM observations`).Scan(&n); err != nil {
		r.t.Fatal(err)
	}
	return n
}

// openStore1048 opens the store with the test clock, so the warm-up window
// is measured on the same clock as the ingest decisions.
func openStore1048(path string, now func() time.Time) (*Store, error) {
	return openStoreWith(path, 300, now)
}

func perms1048(n int) [][]int {
	if n == 1 {
		return [][]int{{0}}
	}
	var out [][]int
	for _, p := range perms1048(n - 1) {
		for i := 0; i <= len(p); i++ {
			q := append(append(append([]int{}, p[:i]...), n-1), p[i:]...)
			out = append(out, q)
		}
	}
	return out
}

// The base: a node first heard 30 minutes before the rename, so A and B
// below are both newer than anything applied.
var (
	adv1048Seed = advert1048{ts: 1_799_998_200, role: advRepeater, pos: posCph, name: "X"}
	adv1048Old  = advert1048{ts: 1_800_000_000, role: advRepeater, pos: posCph, name: "X"}
	adv1048New  = advert1048{ts: 1_800_000_060, role: advRoom, pos: posAar, name: "X CODE"}
)

// Interleaved copies of the old and the new advert, in every order: one
// name, one role and one position change, and the node ends on the newest
// advert. Every copy is still stored as an observation.
func TestAdvert1048_InterleavedCopiesEveryOrder(t *testing.T) {
	type cp struct {
		a advert1048
		n int
	}
	copies := []cp{{adv1048Old, 0}, {adv1048Old, 1}, {adv1048New, 0}, {adv1048New, 2}, {adv1048Old, 3}}
	for _, perm := range perms1048(len(copies)) {
		t.Run(fmt.Sprint(perm), func(t *testing.T) {
			r := newRig1048(t)
			r.ingest(adv1048Seed, 0, "obs0")
			r.clock = r.clock.Add(30 * time.Minute)
			for i, idx := range perm {
				r.clock = r.clock.Add(5 * time.Second)
				r.ingest(copies[idx].a, copies[idx].n, fmt.Sprintf("obs%d", i+1))
			}
			name, role, lat, lon := r.node()
			if name != "X CODE" || role != "room" || lat != posAar[0] || lon != posAar[1] {
				t.Fatalf("node = %q %q %v,%v, want the newest advert", name, role, lat, lon)
			}
			for _, kind := range []string{"name", "role", "position"} {
				if got := r.changes(kind); got != 1 {
					t.Errorf("%s changes = %d, want 1", kind, got)
				}
			}
			if got := r.observations(); got != 1+len(copies) {
				t.Errorf("observations = %d, want %d", got, 1+len(copies))
			}
		})
	}
}

// A late old advert, first heard after the new one (a slow route or an
// observer that delivers late), changes nothing.
func TestAdvert1048_LateOldAdvertAfterNew(t *testing.T) {
	r := newRig1048(t)
	r.ingest(adv1048New, 0, "obs1")
	r.clock = r.clock.Add(2 * time.Minute)
	r.ingest(adv1048Old, 0, "obs2")
	r.ingest(adv1048Old, 1, "obs3")
	name, role, lat, _ := r.node()
	if name != "X CODE" || role != "room" || lat != posAar[0] {
		t.Fatalf("node = %q %q %v, want the new advert kept", name, role, lat)
	}
	for _, kind := range []string{"name", "role", "position"} {
		if got := r.changes(kind); got != 0 {
			t.Errorf("%s changes = %d, want 0", kind, got)
		}
	}
}

// A clock that jumps backwards (a reboot of a board without an RTC chip
// restarts at VolatileRTCClock's boot time) is accepted once the last
// applied advert is at least advertClockResetGrace old, and never inside
// that window. Late copies of the pre-reset advert stay duplicates.
func TestAdvert1048_ClockReset(t *testing.T) {
	r := newRig1048(t)
	r.ingest(adv1048New, 0, "obs1") // applied at t0
	t0 := r.clock

	reset1 := advert1048{ts: volatileRTCBoot + 30, role: advRepeater, pos: posCph, name: "X"}
	r.clock = t0.Add(advertClockResetGrace - time.Second)
	r.ingest(reset1, 0, "obs2")
	if name, _, _, _ := r.node(); name != "X CODE" {
		t.Fatalf("inside the grace window an older clock was applied: name %q", name)
	}

	reset2 := advert1048{ts: volatileRTCBoot + 700, role: advRepeater, pos: posCph, name: "X"}
	r.clock = t0.Add(advertClockResetGrace)
	r.ingest(reset2, 0, "obs2")
	if name, role, _, _ := r.node(); name != "X" || role != "repeater" {
		t.Fatalf("after the grace window the reset clock was not applied: %q %q", name, role)
	}
	if got := r.changes("name"); got != 1 {
		t.Fatalf("name changes after reset = %d, want 1", got)
	}

	// A late copy of the pre-reset advert: its timestamp is higher, but it
	// is a copy of an advert already stored, so it must not flip back.
	r.clock = r.clock.Add(time.Minute)
	r.ingest(adv1048New, 3, "obs3")
	if name, _, _, _ := r.node(); name != "X" {
		t.Fatalf("late pre-reset copy flipped the name back to %q", name)
	}

	// The node's next advert after the reset is newer and applies at once.
	next := advert1048{ts: reset2.ts + 120, role: advRepeater, pos: posCph, name: "X v2"}
	r.clock = r.clock.Add(time.Minute)
	r.ingest(next, 0, "obs1")
	if name, _, _, _ := r.node(); name != "X v2" {
		t.Fatalf("next post-reset advert not applied: %q", name)
	}
	if got := r.changes("name"); got != 2 {
		t.Fatalf("name changes = %d, want 2", got)
	}
}

// Restart warm-up: the newest applied advert per pubkey inside the grace
// window survives an ingestor restart, so an older advert first heard just
// after the restart still changes nothing.
func TestAdvert1048_RestartWarmUp(t *testing.T) {
	r := newRig1048(t)
	r.ingest(adv1048New, 0, "obs1")
	r.clock = r.clock.Add(time.Minute)
	r.open()
	if got := r.store.advertAppliedLen(); got != 1 {
		t.Fatalf("warmed entries = %d, want 1", got)
	}
	r.ingest(adv1048Old, 0, "obs2")
	if name, role, _, _ := r.node(); name != "X CODE" || role != "room" {
		t.Fatalf("older advert applied after restart: %q %q", name, role)
	}
	if got := r.changes("name"); got != 0 {
		t.Fatalf("name changes = %d, want 0", got)
	}
}

// Warm-up only loads adverts inside the grace window: an entry older than
// that would decide nothing (every rule outside the window applies).
func TestAdvert1048_WarmUpWindow(t *testing.T) {
	r := newRig1048(t)
	r.ingest(adv1048New, 0, "obs1")
	// first_seen is the ingest wall clock (#1370); move the stored advert
	// out of the window rather than waiting.
	old := r.clock.Add(-advertClockResetGrace - time.Minute).Format(time.RFC3339)
	if _, err := r.store.db.Exec(`UPDATE transmissions SET first_seen = ?`, old); err != nil {
		t.Fatal(err)
	}
	r.open()
	if got := r.store.advertAppliedLen(); got != 0 {
		t.Fatalf("warmed entries = %d, want 0 (outside the window)", got)
	}
}

// A skipped copy still refreshes last_seen (the relay-aware/last_seen
// behaviour of every observation is unchanged), and a skipped copy of an
// unknown node still creates its row.
func TestAdvert1048_SkippedCopyKeepsLastSeen(t *testing.T) {
	r := newRig1048(t)
	s := r.store
	pk := "cafe" + r.pk[4:]
	lat, lon := posCph[0], posCph[1]
	if _, err := s.UpsertAdvertNode(pk, "New", "room", &lat, &lon, "2030-01-01T00:00:00Z", 2000, true); err != nil {
		t.Fatal(err)
	}
	d, err := s.UpsertAdvertNode(pk, "Old", "repeater", nil, nil, "2030-01-01T00:05:00Z", 1000, true)
	if err != nil || d.applied() {
		t.Fatalf("older advert: decision %v err %v", d, err)
	}
	var name, role, lastSeen string
	if err := s.db.QueryRow(`SELECT name, role, last_seen FROM nodes WHERE public_key = ?`, pk).Scan(&name, &role, &lastSeen); err != nil {
		t.Fatal(err)
	}
	if name != "New" || role != "room" || lastSeen != "2030-01-01T00:05:00Z" {
		t.Fatalf("row = %q %q %q, want identity kept and last_seen advanced", name, role, lastSeen)
	}

	pk2 := "beef" + r.pk[4:]
	if d, err := s.UpsertAdvertNode(pk2, "Fresh", "repeater", nil, nil, "2030-01-01T00:00:00Z", 1000, false); err != nil || d.applied() {
		t.Fatalf("duplicate of an unknown node: %v %v", d, err)
	}
	if err := s.db.QueryRow(`SELECT name FROM nodes WHERE public_key = ?`, pk2).Scan(&name); err != nil || name != "Fresh" {
		t.Fatalf("unknown node row: %q %v", name, err)
	}
}

func TestAdvert1048_Decide(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	prev := advertApplied{ts: 1000, at: now.Add(-time.Minute)}
	stale := advertApplied{ts: 1000, at: now.Add(-advertClockResetGrace)}
	cases := []struct {
		name  string
		prev  advertApplied
		known bool
		ts    uint32
		isNew bool
		want  advertDecision
	}{
		{"first advert", advertApplied{}, false, 5, true, advertApply},
		{"newer", prev, true, 1001, true, advertApply},
		{"same timestamp", prev, true, 1000, true, advertSkipOlder},
		{"older in window", prev, true, 999, true, advertSkipOlder},
		{"older after window", stale, true, 999, true, advertApplyClockReset},
		{"same ts after window", stale, true, 1000, true, advertApplyClockReset},
		{"copy of a newer advert", prev, true, 2000, false, advertSkipCopy},
		{"copy, unknown node", advertApplied{}, false, 2000, false, advertSkipCopy},
		{"copy after window", stale, true, 999, false, advertSkipCopy},
	}
	for _, c := range cases {
		if got := decideAdvertApply(c.prev, c.known, c.ts, c.isNew, now); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

// The map stays bounded: entries older than the grace window (which no
// longer decide anything) are dropped, and a full map of live entries
// refuses new ones rather than grow.
func TestAdvert1048_MapBounded(t *testing.T) {
	r := newRig1048(t)
	s := r.store
	s.advertAppliedMax = 4
	for i := 0; i < 4; i++ {
		s.rememberAdvertLocked(fmt.Sprintf("pk%d", i), advertApplied{ts: 1, at: r.clock})
	}
	s.rememberAdvertLocked("pk-full", advertApplied{ts: 1, at: r.clock})
	if got := s.advertAppliedLen(); got != 4 {
		t.Fatalf("len = %d, want capped at 4", got)
	}
	r.clock = r.clock.Add(advertClockResetGrace + time.Minute)
	s.rememberAdvertLocked("pk-late", advertApplied{ts: 1, at: r.clock})
	if got := s.advertAppliedLen(); got != 1 {
		t.Fatalf("len = %d, want 1 after dropping dead entries", got)
	}
}

// BenchmarkAdvertIngest1048 measures the advert ingest path end to end
// (handleMessage → InsertTransmission → node upsert): per iteration one new
// advert and three relayed copies, over 200 nodes.
func BenchmarkAdvertIngest1048(b *testing.B) {
	log.SetOutput(io.Discard)
	defer log.SetOutput(os.Stderr)
	s, err := OpenStore(filepath.Join(b.TempDir(), "bench.db"))
	if err != nil {
		b.Fatal(err)
	}
	defer s.Close()
	s.backfillWg.Wait()
	type key struct {
		pub  ed25519.PublicKey
		priv ed25519.PrivateKey
	}
	keys := make([]key, 200)
	for i := range keys {
		keys[i].pub, keys[i].priv = testKey(byte(i))
	}
	lat, lon := posCph[0], posCph[1]
	cfg := &Config{}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		k := keys[i%len(keys)]
		full := buildAdvertHex(k.pub, k.priv, uint32(1_800_000_000+i), firmwareAppdata(advRepeater, &lat, &lon, fmt.Sprintf("N%d", i)))
		for c := 0; c < 4; c++ {
			raw := full
			if c > 0 {
				raw = full[:2] + fmt.Sprintf("%02x", c) + "a1a2a3"[:2*c] + full[4:]
			}
			msg := newMockMsg(fmt.Sprintf("meshcore/DK/obs%d/packet", c), `{"raw":"`+raw+`","origin":"o"}`)
			handleMessage(s, "bench", MQTTSource{Name: "bench"}, msg, nil, nil, cfg)
		}
	}
}
