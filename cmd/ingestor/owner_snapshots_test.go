package main

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dbschema"
)

// #1114 M4b: the daily owner snapshot.

// snapNow is 2026-12-04 00:30 UTC: the run writes the row of 2026-12-03.
var snapNow = time.Date(2026, 12, 4, 0, 30, 0, 0, time.UTC)

const snapDay = "2026-12-03"

func snapKey(c string) string      { return strings.Repeat(c, 64) }
func snapAccount(i int) string     { return fmt.Sprintf("%032x", i) }
func snapMs(d time.Duration) int64 { return snapNow.Add(d).UnixMilli() }

type snapFixture struct {
	t     *testing.T
	store *Store
	links int
}

func (f *snapFixture) exec(q string, args ...any) {
	f.t.Helper()
	if _, err := f.store.db.Exec(q, args...); err != nil {
		f.t.Fatalf("%s: %v", q, err)
	}
}

func (f *snapFixture) node(pk, name, role string, seen time.Duration) {
	f.exec(`INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, ?, ?)`, pk, name, role, snapNow.Add(seen).UTC().Format(time.RFC3339))
}

func (f *snapFixture) account(i int) {
	f.exec(`INSERT INTO accounts (account_id, identity_pubkey, created_at, last_login_at) VALUES (?, ?, 1, 1)`, snapAccount(i), fmt.Sprintf("%064x", i))
}

// link adds a link; ended 0 is active. Returns its id.
func (f *snapFixture) link(acc int, pk, tier, method string, created, ended int64, public bool) string {
	f.t.Helper()
	f.links++
	id := fmt.Sprintf("%032x", 0x1000+f.links)
	status, endedAt := "active", any(nil)
	if ended != 0 {
		status, endedAt = "left", ended
	}
	proof := any(nil)
	if tier == "verified" {
		proof = "h"
	}
	show, consent := 0, 0
	if public {
		show, consent = 1, account.ConsentOwnerList
	}
	f.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, ended_at, show_public, show_public_consent)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, snapAccount(acc), pk, tier, method, status, proof, created, endedAt, show, consent)
	return id
}

func (f *snapFixture) edit(id int, pk, status string, viaLink bool, at int64) {
	via := any(nil)
	if viaLink {
		via = "link"
	}
	f.exec(`INSERT INTO node_antenna_claims (request_id, pubkey, height_m, height_op, code, status, created_at, expires_at, proven_at, via)
		VALUES (?, ?, 5, 'set', '', ?, ?, ?, ?, ?)`, fmt.Sprintf("%032x", 0x9000+id), pk, status, at, at+1, at, via)
}

func snapRow(t *testing.T, s *Store, day string) map[string]int {
	t.Helper()
	cols := append([]string{"taken_at"}, dbschema.OwnerSnapshotColumns...)
	vals := make([]any, len(cols))
	out := make([]int64, len(cols))
	for i := range vals {
		vals[i] = &out[i]
	}
	if err := s.db.QueryRow(`SELECT `+strings.Join(cols, ", ")+` FROM owner_daily_snapshots WHERE day = ?`, day).Scan(vals...); err != nil {
		t.Fatalf("row %s: %v", day, err)
	}
	m := map[string]int{}
	for i, c := range cols {
		m[c] = int(out[i])
	}
	return m
}

func snapCount(t *testing.T, s *Store) int {
	t.Helper()
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM owner_daily_snapshots`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// buildSnapFixture: repeaters A (owned verified, public), B (owned
// self-reported, ended at the day's end, so still counted that day), C
// (owned, silent), D (unowned, active), hidden H (owned, by prefix), room
// R (owned by two), unknown node U (a link only), and observer O whose
// report keeps silent repeater E active.
func buildSnapFixture(t *testing.T) (*snapFixture, ownerSnapshotConfig) {
	f := &snapFixture{t: t, store: newTestStore(t)}
	obs := snapKey("e")
	f.node(snapKey("a"), "Alpha", "repeater", -time.Hour)
	f.node(snapKey("b"), "Bravo", "repeater", -time.Hour)
	f.node(snapKey("c"), "Charlie", "repeater", -100*time.Hour)
	f.node(snapKey("d"), "Delta", "repeater", -2*time.Hour)
	f.node(obs, "Echo", "repeater", -200*time.Hour)
	f.node(snapKey("f"), "~hide Foxtrot", "repeater", -time.Hour)
	f.node(snapKey("1"), "Room", "room", -time.Hour)
	f.exec(`INSERT INTO observers (id, name, last_seen) VALUES (?, 'Echo obs', ?)`, obs, snapNow.Add(-5*time.Minute).UTC().Format(time.RFC3339))
	for i := 1; i <= 5; i++ {
		f.account(i)
	}
	dayStart := snapMs(-30 * time.Minute) // 2026-12-04 00:00 = end of the day
	f.link(1, snapKey("a"), "verified", account.MethodManual, dayStart-10*ownertrend.DayMs, 0, true)
	f.link(2, snapKey("b"), "self_reported", account.MethodAdminLogin, dayStart-5*ownertrend.DayMs, dayStart, false)
	f.link(2, snapKey("c"), "self_reported", account.MethodAdminLogin, dayStart-3*ownertrend.DayMs, 0, false)
	f.link(3, snapKey("f"), "verified", account.MethodManual, dayStart-3*ownertrend.DayMs, 0, true)
	f.link(3, snapKey("1"), "verified", account.MethodManual, dayStart-2*ownertrend.DayMs, 0, true)
	f.link(4, snapKey("1"), "self_reported", account.MethodAdminLogin, dayStart-2*ownertrend.DayMs, 0, false)
	f.link(5, snapKey("9"), "verified", account.MethodManual, dayStart-2*ownertrend.DayMs, 0, true)
	// Created after the day ended: not in the day's links, but owns now.
	f.link(4, snapKey("d"), "verified", account.MethodManual, dayStart+60000, 0, false)
	// Ended during the day: not counted.
	f.link(5, snapKey("a"), "self_reported", account.MethodAdminLogin, dayStart-4*ownertrend.DayMs, dayStart-1, false)
	// Edits: two on the day (link, advert), one before, one on a hidden node.
	f.edit(1, snapKey("a"), "approved", true, dayStart-1000)
	f.edit(2, snapKey("d"), "superseded", false, dayStart-ownertrend.DayMs)
	f.edit(3, snapKey("a"), "approved", true, dayStart-ownertrend.DayMs-1)
	f.edit(4, snapKey("f"), "approved", true, dayStart-1000)
	f.edit(5, snapKey("a"), "rejected", true, dayStart-1000)
	oc := ownerSnapshotConfig{
		vis:           ownertrend.NewVisibility(nil, nil, []string{"~hide"}),
		th:            (*ownertrend.ThresholdConfig)(nil).Resolve(),
		retentionDays: defaultOwnerSnapshotDays,
	}
	return f, oc
}

func TestOwnerSnapshotCounts(t *testing.T) {
	f, oc := buildSnapFixture(t)
	written, err := f.store.RunOwnerSnapshot(context.Background(), snapNow, oc)
	if err != nil || !written {
		t.Fatalf("written=%v err=%v", written, err)
	}
	got := snapRow(t, f.store, snapDay)
	want := map[string]int{
		"taken_at": int(snapNow.UnixMilli()),
		// a(1 verified), b(2 self, ended at midnight), c(2 self), room(3 verified, 4 self).
		"links": 5, "links_verified": 2, "links_self_reported": 3, "links_manual": 2, "links_admin_login": 3,
		"owners": 4, "linked_nodes": 4,
		// Public now: a (account 1) and the room (account 3); f is hidden, 9 unknown.
		"public_owners": 2, "public_links": 2,
		"link_edits": 1, "advert_edits": 1,
		// Active: a, b, d (repeaters), e (observer credit), the room. Owned
		// now: a (verified), c, d (verified), the room (verified); b's link
		// has ended.
		"active_repeaters": 4, "owned_active_repeaters": 2, "active_rooms": 1, "owned_active_rooms": 1,
		"verified_active": 3, "owned_not_active": 1,
		"accounts": 5, "open_objections": 0, "pending_photos": 0,
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %d, want %d", k, got[k], v)
		}
	}
}

// Idempotent per day: a second run the same day, even after the data
// changed, keeps the first row; the next day writes a new one.
func TestOwnerSnapshotIdempotentPerDay(t *testing.T) {
	f, oc := buildSnapFixture(t)
	ctx := context.Background()
	if w, err := f.store.RunOwnerSnapshot(ctx, snapNow, oc); err != nil || !w {
		t.Fatalf("first: %v %v", w, err)
	}
	first := snapRow(t, f.store, snapDay)
	f.link(1, snapKey("d"), "verified", account.MethodManual, snapMs(-2*time.Hour), 0, true)
	for _, at := range []time.Time{snapNow, snapNow.Add(time.Hour), snapNow.Add(23 * time.Hour)} {
		if w, err := f.store.RunOwnerSnapshot(ctx, at, oc); err != nil || w {
			t.Fatalf("again at %s: written=%v err=%v", at, w, err)
		}
	}
	if got := snapRow(t, f.store, snapDay); fmt.Sprint(got) != fmt.Sprint(first) {
		t.Fatalf("the row changed: %v → %v", first, got)
	}
	// The insert itself never overwrites, even when the pre-check is raced.
	if w, err := f.store.insertOwnerSnapshot(ownerSnapshot{day: snapDay, takenAt: 1, values: make([]int, len(dbschema.OwnerSnapshotColumns))}); err != nil || w {
		t.Fatalf("raced insert: written=%v err=%v", w, err)
	}
	if got := snapRow(t, f.store, snapDay); got["taken_at"] != first["taken_at"] {
		t.Fatal("a raced insert replaced the row")
	}
	if snapCount(t, f.store) != 1 {
		t.Fatalf("%d rows", snapCount(t, f.store))
	}
	if w, err := f.store.RunOwnerSnapshot(ctx, snapNow.Add(24*time.Hour), oc); err != nil || !w {
		t.Fatalf("next day: %v %v", w, err)
	}
	if got := snapRow(t, f.store, "2026-12-04"); got["links"] != 6 {
		t.Fatalf("next day's links = %d, want 6", got["links"])
	}
}

// Retention: rows older than the window go, by day; the default is 730
// days; a config value overrides it.
func TestOwnerSnapshotRetention(t *testing.T) {
	f, oc := buildSnapFixture(t)
	for _, d := range []string{"2024-12-03", "2024-12-04", "2024-12-05", "2026-11-01"} {
		f.exec(`INSERT INTO owner_daily_snapshots (day, taken_at) VALUES (?, 1)`, d)
	}
	if _, err := f.store.RunOwnerSnapshot(context.Background(), snapNow, oc); err != nil {
		t.Fatal(err)
	}
	// 730 days before 2026-12-04 is 2024-12-04: older days go.
	var days []string
	rows, err := f.store.db.Query(`SELECT day FROM owner_daily_snapshots ORDER BY day`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var d string
		rows.Scan(&d)
		days = append(days, d)
	}
	rows.Close()
	if fmt.Sprint(days) != "[2024-12-04 2024-12-05 2026-11-01 2026-12-03]" {
		t.Fatalf("days after retention: %v", days)
	}
	if n, err := f.store.PruneOwnerSnapshots(snapNow, 30); err != nil || n != 3 {
		t.Fatalf("30 days: removed %d, %v", n, err)
	}
	if n, err := f.store.PruneOwnerSnapshots(snapNow, 0); err != nil || n != 0 || snapCount(t, f.store) != 1 {
		t.Fatalf("0 keeps every row: removed %d, %v", n, err)
	}

	cfg := &Config{}
	if got := newOwnerSnapshotConfig(cfg).retentionDays; got != 730 {
		t.Fatalf("default retention %d", got)
	}
	cfg.Retention = &RetentionConfig{OwnerSnapshotDays: 90}
	if got := newOwnerSnapshotConfig(cfg).retentionDays; got != 90 {
		t.Fatalf("configured retention %d", got)
	}
}

// The config keys are the server's: nodeBlacklist, observerBlacklist,
// hiddenNamePrefixes and healthThresholds hide and classify as there.
func TestOwnerSnapshotConfigFromJSON(t *testing.T) {
	path := t.TempDir() + "/config.json"
	if err := os.WriteFile(path, []byte(`{"dbPath":"x.db","nodeBlacklist":["`+snapKey("a")+`"],"observerBlacklist":["`+snapKey("b")+`"],
		"hiddenNamePrefixes":["~h"],"healthThresholds":{"infraDegradedHours":2},"retention":{"ownerSnapshotDays":45}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	oc := newOwnerSnapshotConfig(cfg)
	if !oc.vis.Hidden(snapKey("a")) || !oc.vis.Hidden(snapKey("b")) || !oc.vis.Hidden(snapKey("c"), "~hx") || oc.vis.Hidden(snapKey("c"), "ok") {
		t.Fatal("visibility not read from config.json")
	}
	if oc.th.InfraDegradedMs != 2*3600000 || oc.th.InfraSilentMs != 72*3600000 || oc.retentionDays != 45 {
		t.Fatalf("thresholds/retention %+v %d", oc.th, oc.retentionDays)
	}
}

// The runner writes only when owner accounts are on (main sets snapshot).
func TestOwnerSnapshotRunnerGate(t *testing.T) {
	f, oc := buildSnapFixture(t)
	r := newAccountRunner(f.store, &account.Config{})
	r.now = func() time.Time { return snapNow }
	r.Prune(context.Background())
	if snapCount(t, f.store) != 0 {
		t.Fatal("a snapshot without accounts on")
	}
	r.snapshot = &oc
	r.Prune(context.Background())
	if snapCount(t, f.store) != 1 {
		t.Fatal("no snapshot from the runner's prune")
	}
}

// Observer-blacklisted observers earn no credit; a blacklisted node is not
// counted.
func TestOwnerSnapshotBlacklists(t *testing.T) {
	f, oc := buildSnapFixture(t)
	oc.vis = ownertrend.NewVisibility([]string{snapKey("a")}, []string{snapKey("e")}, []string{"~hide"})
	if _, err := f.store.RunOwnerSnapshot(context.Background(), snapNow, oc); err != nil {
		t.Fatal(err)
	}
	got := snapRow(t, f.store, snapDay)
	// a is gone (its link, public link and edit too); e is hidden itself.
	if got["links"] != 4 || got["public_links"] != 1 || got["link_edits"] != 0 || got["active_repeaters"] != 2 {
		t.Fatalf("with blacklists: %v", got)
	}
}
