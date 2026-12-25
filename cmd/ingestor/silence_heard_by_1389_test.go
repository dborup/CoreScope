package main

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// Fix round F4 (#1389 M1): per silent member, the trial log records which
// observers last heard it (a capped list), so that M2 can tell an observer
// outage from a power cut afterwards, also for entries logged before M2.
// The list follows the writes that move nodes.last_seen (the debounced
// relay touch and the advert upsert), only while the trial is on.

func TestSilenceHeardByKeepsTheLatestObserversCapped1389(t *testing.T) {
	h := newSilenceHeardBy()
	pk := "aa11"
	for i := 0; i < silenceHeardByMax+4; i++ {
		h.note(pk, fmt.Sprintf("obs%02d", i), stBase.Add(time.Duration(i)*time.Minute))
	}
	h.note(pk, "obs05", stBase.Add(time.Hour)) // an observer already listed, heard again
	h.note(pk, "obs99", stBase)                // older than every listed one: ignored
	h.note(pk, "", stBase.Add(2*time.Hour))    // no observer: ignored
	got := h.lookup("AA11")                    // keys are case-insensitive
	if len(got) != silenceHeardByMax {
		t.Fatalf("listed %d observers, cap %d: %+v", len(got), silenceHeardByMax, got)
	}
	if got[0].Observer != "obs05" || got[0].At != stBase.Add(time.Hour).UnixMilli() {
		t.Fatalf("the newest first: %+v", got[0])
	}
	if got[1].Observer != "obs11" || got[len(got)-1].Observer != "obs04" {
		t.Fatalf("want obs05, then obs11 down to obs04 (obs00-obs03 dropped): %+v", got)
	}
	if h.lookup("bb22") != nil {
		t.Fatal("an unknown node has no list")
	}
	// Bounded in nodes: at the cap, nodes not heard for a day go first,
	// and a map full of live ones refuses the new one.
	h.maxNodes = 3
	h.note("n1", "o", stBase)
	h.note("n2", "o", stBase.Add(25*time.Hour))
	h.note("n3", "o", stBase.Add(26*time.Hour)) // aa11 (heard at 13:00) is stale now
	if len(h.nodes) > 3 {
		t.Fatalf("%d nodes, cap 3", len(h.nodes))
	}
	if h.lookup("n3") == nil || h.lookup("n2") == nil {
		t.Fatal("the live nodes must be kept")
	}
	h.note("n4", "o", stBase.Add(26*time.Hour))
	h.note("n5", "o", stBase.Add(26*time.Hour))
	if len(h.nodes) != 3 || h.lookup("n4") == nil || h.lookup("n5") != nil {
		t.Fatalf("a full map of live nodes must refuse a new one: %d nodes", len(h.nodes))
	}
}

func TestSilenceHeardByFollowsRelayTouches1389(t *testing.T) {
	store := newTestStore(t)
	const relay = "aa11223344556677889900aabbccddeeff00112233445566778899aabbccddee"
	seedRelayNode(t, store, relay, "RelayOnly", "2026-07-01T00:00:00Z")
	// Off: the touch works as before and nothing is remembered.
	store.touchRelayNodesLocked([]string{relay}, "2026-07-10T12:00:00Z", "obsA")
	if store.silenceHeardBy() != nil {
		t.Fatal("the list is off unless the trial turns it on")
	}
	h := store.enableSilenceHeardBy()
	store.touchRelayNodesLocked([]string{relay}, "2026-07-10T12:06:00Z", "obsB")
	store.touchRelayNodesLocked([]string{relay}, "2026-07-10T12:07:00Z", "obsC") // debounced: no write, not listed
	store.touchRelayNodesLocked([]string{relay}, "2026-07-10T12:12:00Z", "obsC")
	got := h.lookup(relay)
	if len(got) != 2 || got[0].Observer != "obsC" || got[1].Observer != "obsB" {
		t.Fatalf("want obsC then obsB, the observers whose packets moved last_seen: %+v", got)
	}
	if store.enableSilenceHeardBy() != h {
		t.Fatal("turning it on twice must keep the one list")
	}
}

func TestSilenceHeardByFollowsAdverts1389(t *testing.T) {
	r := newRig1048(t)
	h := r.store.enableSilenceHeardBy()
	r.ingest(advert1048{ts: 1_800_000_000, role: advRepeater, pos: posCph, name: "R1"}, 0, "obs-advert")
	got := h.lookup(r.pk)
	if len(got) != 1 || got[0].Observer != "obs-advert" {
		t.Fatalf("the advert's observer must be listed: %+v", got)
	}
}

// The runner turns the list on, and an entry logs each member's observers.
func TestSilenceTrialLogsWhichObserversHeardEachMember1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	h := f.s.silenceHeardBy()
	if h == nil {
		t.Fatal("Init must turn the list on")
	}
	f.onHeard = func(pk string, at time.Time) {
		h.note(pk, "obs-north", at)
		if pk == "cccc" {
			h.note(pk, "obs-south", at.Add(-time.Minute))
		}
	}
	f.scene(0, 170, stStop)
	var id int64
	if err := f.s.db.QueryRow(`SELECT id FROM silence_groups WHERE kind = 'group'`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_group_node_observers WHERE group_id = ?`, id); n != 4 {
		t.Fatalf("observer rows = %d, want 4 (aaaa, bbbb, cccc twice)", n)
	}
	var last int64
	if err := f.s.db.QueryRow(`SELECT last_heard FROM silence_group_node_observers WHERE group_id = ? AND public_key = 'cccc' AND observer_id = 'obs-south'`, id).
		Scan(&last); err != nil || last != stBase.Add(99*time.Minute).UnixMilli() {
		t.Fatalf("cccc's obs-south row = %d (%v)", last, err)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_group_node_observers o JOIN silence_group_nodes n
		ON n.group_id = o.group_id AND n.public_key = o.public_key WHERE n.kind = 'heard'`); n != 0 {
		t.Fatalf("observers are listed for the silent members only, got %d for still-heard nodes", n)
	}
	// Pruned with their entry.
	f.exec(`UPDATE silence_groups SET state = 'ended', opened_at = ?`, stBase.AddDate(0, 0, -200).UnixMilli())
	if err := f.r.prune(context.Background()); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT COUNT(*) FROM silence_group_node_observers`); n != 0 {
		t.Fatalf("%d observer rows outlived their entry", n)
	}
}

// With the trial off the list stays off (no memory, no work), and the
// prune of an earlier trial's log copes with a log written before the
// observer table existed.
func TestSilenceHeardByIsOffWithTheTrial1389(t *testing.T) {
	s := newTestStore(t)
	cfg := &Config{}
	stop := startSilenceTrial(cfg, s)
	defer stop()
	if s.silenceHeardBy() != nil {
		t.Fatal("the trial is off: the list must be too")
	}
	old := newTestStore(t)
	if _, err := old.db.Exec(silenceTrialSchema); err != nil {
		t.Fatal(err)
	}
	if _, err := old.db.Exec(`DROP TABLE silence_group_node_observers`); err != nil {
		t.Fatal(err)
	}
	if _, err := old.db.Exec(`INSERT INTO silence_groups (kind, state, opened_at, since, repeaters) VALUES ('group', 'ended', 1, 1, 3)`); err != nil {
		t.Fatal(err)
	}
	if err := pruneSilenceTrialAtStart(context.Background(), old, silencetrial.Defaults(), stBase); err != nil {
		t.Fatalf("prune of a log without the observer table: %v", err)
	}
	var n int
	if err := old.db.QueryRow(`SELECT COUNT(*) FROM silence_groups`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("the old entry must be pruned: %d (%v)", n, err)
	}
}

// The relay touch with the list off and on, and as it was before the list
// existed (git show HEAD~:cmd/ingestor/db.go): the PR body has the numbers.
func BenchmarkSilenceHeardByRelayTouch1389(b *testing.B) {
	for _, on := range []bool{false, true} {
		b.Run(fmt.Sprintf("on=%v", on), func(b *testing.B) {
			store := newTestStore(b)
			keys := make([]string, 64)
			for i := range keys {
				keys[i] = fmt.Sprintf("%064x", i+1)
				if _, err := store.db.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen) VALUES (?, 'r', 'repeater', ?, ?)`,
					keys[i], "2026-07-01T00:00:00Z", "2026-07-01T00:00:00Z"); err != nil {
					b.Fatal(err)
				}
			}
			if on {
				store.enableSilenceHeardBy()
			}
			base := time.Date(2026, 7, 10, 0, 0, 0, 0, time.UTC)
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				// Every call is past the debounce, so every call writes.
				ts := base.Add(time.Duration(i) * relayTouchDebounce).Format(time.RFC3339)
				store.touchRelayNodesLocked(keys[i%len(keys):i%len(keys)+1], ts, "obs1")
			}
		})
	}
}

// One note, as the advert path adds it per advert copy while the trial is
// on (parse of the observation time included); 4,000 nodes, 130 observers.
func BenchmarkSilenceHeardByNote1389(b *testing.B) {
	store := &Store{}
	store.enableSilenceHeardBy()
	keys := make([]string, 4000)
	for i := range keys {
		keys[i] = fmt.Sprintf("%064x", i+1)
	}
	obs := make([]string, 130)
	for i := range obs {
		obs[i] = fmt.Sprintf("obs%03d", i)
	}
	ts := stBase.Format(time.RFC3339)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		store.noteSilenceHeardBy(keys[i%len(keys)], obs[i%len(obs)], ts)
	}
}
