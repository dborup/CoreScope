package main

// #1042 M2 — the Network Digest's regional sections: nodes gone quiet,
// missing observers and the busiest repeaters (network_digest_sections.go).
//
// The boundary tests call the section builders with a pinned clock; the
// endpoint tests run on the #1002 world (seed1002: roles, positions, hidden
// identities, relays) plus the nodes, inactive rows and observers below.

import (
	"context"
	"database/sql"
	"fmt"
	"hash/fnv"
	"math"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"
)

var digestM2Now = time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

func digestGoneQuiet(nodes []nodeInfo, inactive []inactiveNodeRow, inactiveCapped bool, now, since time.Time, cfg *Config, obs ObserverReports, place *digestPlacer) *DigestGoneQuiet {
	return collectDigestQuiet(nodes, inactive, now, since, cfg, obs, place).finish(inactiveCapped, nil)
}

func TestDigestQuietCandidateCap(t *testing.T) {
	now := digestM2Now
	nodes := make([]nodeInfo, digestQuietCandidateCap+1)
	for i := range nodes {
		nodes[i] = digestM2Node(fmt.Sprintf("Quiet %d", i), "repeater", now.Add(-4*24*time.Hour))
	}
	since := now.Add(-7 * 24 * time.Hour)
	if got := digestGoneQuiet(nodes[:digestQuietCandidateCap], nil, false, now, since, &Config{}, nil, nil); got == nil || got.Repeaters != digestQuietCandidateCap {
		t.Fatalf("exact candidate limit should still give a complete tally: %+v", got)
	}
	if got := digestGoneQuiet(nodes, nil, false, now, since, &Config{}, nil, nil); got != nil {
		t.Fatal("an unverifiable quiet total must be omitted")
	}
}

// digestM2Node is a node keyed by a hash of its name.
func digestM2Node(name, role string, lastSeen time.Time) nodeInfo {
	h := fnv.New64a()
	h.Write([]byte(name))
	return nodeInfo{PublicKey: fmt.Sprintf("%064x", h.Sum64()), Name: name, Role: role, LastSeen: lastSeen}
}

// quietNames is the listed nodes' names, in order.
func quietNames(q *DigestGoneQuiet) []string {
	out := []string{}
	for _, n := range q.Nodes {
		out = append(out, n.Name)
	}
	return out
}

// A node is gone quiet when its role's silent threshold ran out inside
// [since, now] and it is still silent: both edges are in, a second outside
// either is out, repeaters and rooms use the infrastructure threshold (72 h)
// and companions and sensors the node one (24 h), and observer credit keeps
// a node out.
func TestDigestGoneQuietBoundaries(t *testing.T) {
	now := digestM2Now
	since := now.Add(-7 * 24 * time.Hour)
	infra, node := 72*time.Hour, 24*time.Hour
	nodes := []nodeInfo{
		digestM2Node("rep at since", "repeater", since.Add(-infra)),
		digestM2Node("rep before since", "repeater", since.Add(-infra-time.Second)),
		digestM2Node("rep at now", "repeater", now.Add(-infra)),
		digestM2Node("rep not yet", "repeater", now.Add(-infra+time.Second)),
		digestM2Node("rep 30 h", "repeater", now.Add(-30*time.Hour)), // silent by the node threshold only
		digestM2Node("room at since", "room", since.Add(-infra)),
		digestM2Node("Room upper case", "Room", now.Add(-100*time.Hour)),
		digestM2Node("comp at now", "companion", now.Add(-node)),
		digestM2Node("comp not yet", "companion", now.Add(-node+time.Second)),
		digestM2Node("comp 30 h", "companion", now.Add(-30*time.Hour)), // degraded by the infra threshold
		digestM2Node("comp at since", "companion", since.Add(-node)),
		digestM2Node("comp before since", "companion", since.Add(-node-time.Second)),
		digestM2Node("sensor", "sensor", now.Add(-48*time.Hour)),
		digestM2Node("credited rep", "repeater", now.Add(-100*time.Hour)),
		digestM2Node("no role", "", now.Add(-100*time.Hour)),
		digestM2Node("never seen", "repeater", time.Time{}),
	}
	credited := nodes[13].PublicKey
	obs := ObserverReports{credited: now.Add(-time.Minute).UnixMilli()}
	q := digestGoneQuiet(nodes, nil, false, now, since, &Config{}, obs, nil)
	if got, want := quietNames(q), []string{"rep at now", "Room upper case", "rep at since", "room at since"}; !reflect.DeepEqual(got, want) {
		t.Errorf("listed %v, want %v", got, want)
	}
	if q.Repeaters != 2 || q.Rooms != 2 || q.Companions != 3 || q.Sensors != 1 || q.Capped || q.InactiveCapped {
		t.Errorf("counts %+v", q)
	}
	// silentSince is last_seen + the role's threshold; the role is reported
	// normalised.
	for _, n := range q.Nodes {
		if n.Name == "rep at now" && (n.SilentSince != now.Format(time.RFC3339) || n.LastSeen != now.Add(-infra).Format(time.RFC3339) || n.Role != "repeater" || n.Inactive) {
			t.Errorf("rep at now: %+v", n)
		}
		if n.Name == "Room upper case" && (n.Role != "room" || n.SilentSince != now.Add(-28*time.Hour).Format(time.RFC3339)) {
			t.Errorf("room: %+v", n)
		}
	}
	// Without the observer report the credited repeater is quiet too.
	if q := digestGoneQuiet(nodes, nil, false, now, since, &Config{}, nil, nil); q.Repeaters != 3 {
		t.Errorf("without credit: %d repeaters, want 3", q.Repeaters)
	}
	// Configured thresholds move the edges: an 8 h infra threshold makes
	// "rep 30 h" quiet.
	cfg := &Config{HealthThresholds: &HealthThresholds{InfraDegradedHours: 4, InfraSilentHours: 8}}
	if got := quietNames(digestGoneQuiet(nodes[4:5], nil, false, now, since, cfg, nil, nil)); !reflect.DeepEqual(got, []string{"rep 30 h"}) {
		t.Errorf("8 h threshold: %v", got)
	}
}

// Inactive rows count like snapshot nodes, are marked inactive, and a key
// that is in the snapshot too counts once, from the snapshot.
func TestDigestGoneQuietInactiveRows(t *testing.T) {
	now := digestM2Now
	since := now.Add(-7 * 24 * time.Hour)
	back := digestM2Node("back again", "repeater", now.Add(-time.Minute))
	inactive := []inactiveNodeRow{
		{PublicKey: back.PublicKey, Name: "back again", Role: "repeater", LastSeen: now.Add(-8 * 24 * time.Hour).Format(time.RFC3339)},
		{PublicKey: fmt.Sprintf("%064x", 7), Name: "moved away", Role: "repeater", LastSeen: now.Add(-8 * 24 * time.Hour).Format(time.RFC3339)},
		{PublicKey: fmt.Sprintf("%064x", 8), Name: "old phone", Role: "companion", LastSeen: now.Add(-3 * 24 * time.Hour).Format(time.RFC3339)},
		{PublicKey: fmt.Sprintf("%064x", 9), Name: "long gone", Role: "repeater", LastSeen: now.Add(-11 * 24 * time.Hour).Format(time.RFC3339)},
		{PublicKey: fmt.Sprintf("%064x", 10), Name: "bad time", Role: "repeater", LastSeen: "yesterday"},
	}
	q := digestGoneQuiet([]nodeInfo{back}, inactive, true, now, since, &Config{}, nil, nil)
	if got := quietNames(q); !reflect.DeepEqual(got, []string{"moved away"}) {
		t.Errorf("listed %v", got)
	}
	if q.Repeaters != 1 || q.Companions != 1 || !q.Nodes[0].Inactive || !q.InactiveCapped {
		t.Errorf("%+v", q)
	}
}

// Hidden identities are in no list and no count: a blacklisted key, an
// observer-blacklisted key and a hidden name prefix, from either source.
func TestDigestGoneQuietHidden(t *testing.T) {
	now := digestM2Now
	since := now.Add(-7 * 24 * time.Hour)
	ls := now.Add(-4 * 24 * time.Hour)
	black := digestM2Node("black rep", "repeater", ls)
	obsBlack := digestM2Node("obs black rep", "repeater", ls)
	nodes := []nodeInfo{black, obsBlack, digestM2Node("zzHidden room", "room", ls), digestM2Node("zzHidden phone", "companion", ls), digestM2Node("visible", "repeater", ls)}
	inactive := []inactiveNodeRow{{PublicKey: fmt.Sprintf("%064x", 11), Name: "zzHidden moved", Role: "repeater", LastSeen: ls.Format(time.RFC3339)}}
	cfg := &Config{NodeBlacklist: []string{black.PublicKey}, ObserverBlacklist: []string{obsBlack.PublicKey}, HiddenNamePrefixes: []string{"zzHidden"}}
	q := digestGoneQuiet(nodes, inactive, false, now, since, cfg, nil, nil)
	if got := quietNames(q); !reflect.DeepEqual(got, []string{"visible"}) || q.Repeaters != 1 || q.Rooms != 0 || q.Companions != 0 {
		t.Errorf("listed %v, %+v", got, q)
	}
	if q := digestGoneQuiet(nodes, inactive, false, now, since, &Config{}, nil, nil); q.Repeaters != 4 || q.Rooms != 1 || q.Companions != 1 {
		t.Errorf("seed check, nothing hidden: %+v", q)
	}
}

// The list holds the 20 newest; the counts and the capped flag tell the
// rest.
func TestDigestGoneQuietCap(t *testing.T) {
	now := digestM2Now
	since := now.Add(-7 * 24 * time.Hour)
	var nodes []nodeInfo
	for i := 0; i < 25; i++ {
		nodes = append(nodes, nodeInfo{PublicKey: fmt.Sprintf("%064x", i), Name: fmt.Sprintf("rep %02d", i), Role: "repeater", LastSeen: now.Add(-73*time.Hour - time.Duration(i)*time.Hour)})
	}
	q := digestGoneQuiet(nodes, nil, false, now, since, &Config{}, nil, nil)
	if len(q.Nodes) != digestListCap || !q.Capped || q.Repeaters != 25 || q.Nodes[0].Name != "rep 00" || q.Nodes[19].Name != "rep 19" {
		t.Errorf("25: %d listed, capped %v, %d repeaters, first %s", len(q.Nodes), q.Capped, q.Repeaters, q.Nodes[0].Name)
	}
	q = digestGoneQuiet(nodes[:digestListCap], nil, false, now, since, &Config{}, nil, nil)
	if len(q.Nodes) != digestListCap || q.Capped {
		t.Errorf("20: %d listed, capped %v", len(q.Nodes), q.Capped)
	}
	if q := digestGoneQuiet(nil, nil, false, now, since, &Config{}, nil, nil); q.Nodes == nil {
		t.Error("an empty list is [], not null")
	}
}

func digestM2Observer(id, name string, lastSeen *time.Time) Observer {
	o := Observer{ID: id}
	if name != "" {
		o.Name = &name
	}
	if lastSeen != nil {
		s := lastSeen.Format(time.RFC3339)
		o.LastSeen = &s
	}
	return o
}

func atTime(t time.Time) *time.Time { return &t }

// An observer is missing when it went Offline inside [since, now]: its last
// report plus observerStaleMinutes and the Observers page's 30 s
// tolerance. Both edges are in; one already Offline at since is counted as
// missing before.
func TestDigestMissingObserversBoundaries(t *testing.T) {
	now := digestM2Now
	since := now.Add(-7 * 24 * time.Hour)
	off := 24*time.Hour + 30*time.Second
	key := func(n int) string { return fmt.Sprintf("%064x", 0xabc00+n) }
	listed := []Observer{
		digestM2Observer(key(1), "at since", atTime(since.Add(-off))),
		digestM2Observer(key(2), "before since", atTime(since.Add(-off-time.Second))),
		digestM2Observer(strings.ToUpper(key(3)), "at now", atTime(now.Add(-off))),
		digestM2Observer(key(4), "not yet", atTime(now.Add(-off+time.Second))),
		digestM2Observer(key(5), "inside the tolerance", atTime(now.Add(-24*time.Hour-10*time.Second))),
		digestM2Observer("ABC", "no key", atTime(now.Add(-48*time.Hour))),
		digestM2Observer(key(6), "never reported", nil),
	}
	m := digestMissingObservers(listed, nil, nil, now, since, &Config{}, nil)
	var got []string
	for _, o := range m.Observers {
		got = append(got, o.Name)
	}
	if want := []string{"at now", "at since"}; !reflect.DeepEqual(got, want) || m.Count != 2 || m.MissingBefore != 1 {
		t.Errorf("listed %v count %d before %d", got, m.Count, m.MissingBefore)
	}
	if o := m.Observers[0]; o.ID != key(3) || o.MissingSince != now.Format(time.RFC3339) || o.LastSeen != now.Add(-off).Format(time.RFC3339) {
		t.Errorf("at now: %+v", o)
	}
	// The configured stale threshold moves the edge.
	cfg := &Config{HealthThresholds: &HealthThresholds{ObserverStaleMinutes: 60}}
	if m := digestMissingObservers(listed[4:5], nil, nil, now, since, cfg, nil); m.Count != 1 {
		t.Errorf("60 min threshold: count %d", m.Count)
	}
}

// Hidden identities are in no list and no count: the node's blacklisted
// key, a hidden prefix on the node's name, and one on the observer's name.
// (Observer-blacklisted ids never reach the section: GetListedObservers
// drops them, as the endpoint test checks.)
func TestDigestMissingObserversHidden(t *testing.T) {
	now := digestM2Now
	since := now.Add(-7 * 24 * time.Hour)
	ls := now.Add(-30 * time.Hour)
	old := since.Add(-48 * time.Hour)
	key := func(n int) string { return fmt.Sprintf("%064x", 0xdef00+n) }
	listed := []Observer{
		digestM2Observer(key(1), "black node", atTime(ls)),
		digestM2Observer(key(2), "renamed node", atTime(ls)),
		digestM2Observer(key(3), "zzHidden obs", atTime(ls)),
		digestM2Observer(key(4), "zzHidden old", atTime(old)),
		digestM2Observer(key(5), "visible", atTime(ls)),
	}
	nodes := []nodeInfo{{PublicKey: key(2), Name: "zzHidden node"}}
	cfg := &Config{NodeBlacklist: []string{key(1)}, HiddenNamePrefixes: []string{"zzHidden"}}
	m := digestMissingObservers(listed, nodes, nil, now, since, cfg, nil)
	if m.Count != 1 || m.MissingBefore != 0 || len(m.Observers) != 1 || m.Observers[0].Name != "visible" {
		t.Errorf("%+v", m)
	}
	if m := digestMissingObservers(listed, nodes, nil, now, since, &Config{}, nil); m.Count != 4 || m.MissingBefore != 1 {
		t.Errorf("seed check, nothing hidden: %+v", m)
	}
	// 25 missing: 20 listed, the count tells the rest.
	var many []Observer
	for i := 0; i < 25; i++ {
		many = append(many, digestM2Observer(key(100+i), fmt.Sprintf("obs %02d", i), atTime(ls.Add(-time.Duration(i)*time.Minute))))
	}
	if m := digestMissingObservers(many, nil, nil, now, since, &Config{}, nil); len(m.Observers) != digestListCap || m.Count != 25 || m.Observers[0].Name != "obs 00" {
		t.Errorf("25: %d listed, count %d", len(m.Observers), m.Count)
	}
	// #1214 N1: same missingSince and same name, so the ID decides, the
	// lower one first, whatever order the observers come in.
	twins := []Observer{
		digestM2Observer(key(301), "twin", atTime(ls)),
		digestM2Observer(key(300), "twin", atTime(ls)),
	}
	for _, in := range [][]Observer{twins, {twins[1], twins[0]}} {
		m := digestMissingObservers(in, nil, nil, now, since, &Config{}, nil)
		if len(m.Observers) != 2 || m.Observers[0].ID != key(300) || m.Observers[1].ID != key(301) {
			t.Errorf("tie-break: %+v", m.Observers)
		}
	}
}

// The inactive read is one range on last_seen, both ends in, newest first,
// capped at the limit; a schema without the table has none.
func TestInactiveNodesLastSeenBetween(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	all := []string{"repeater"}
	if rows, capped, err := db.inactiveNodesLastSeenBetween("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z", all, 10); err != nil || rows != nil || capped {
		t.Fatalf("no table: %v %v %v", rows, capped, err)
	}
	ensureDigestTables(t, db)
	for i, ls := range []string{"2026-12-01T09:59:59Z", "2026-12-01T10:00:00Z", "2026-12-03T10:00:00Z", "2026-12-04T10:00:00Z", "2026-12-04T10:00:01Z"} {
		mustExec(t, db, `INSERT INTO inactive_nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'repeater', ?, NULL, ?)`, fmt.Sprintf("%064x", i), fmt.Sprintf("n%d", i), 56.0, ls)
	}
	rows, capped, err := db.inactiveNodesLastSeenBetween("2026-12-01T10:00:00Z", "2026-12-04T10:00:00Z", all, 10)
	if err != nil || capped || len(rows) != 3 || rows[0].LastSeen != "2026-12-04T10:00:00Z" || rows[2].LastSeen != "2026-12-01T10:00:00Z" {
		t.Fatalf("%+v capped %v err %v", rows, capped, err)
	}
	if r := rows[0]; r.Name != "n3" || r.Role != "repeater" || !r.Lat.Valid || r.Lat.Float64 != 56 || r.Lon.Valid {
		t.Errorf("row %+v", r)
	}
	if rows, capped, _ := db.inactiveNodesLastSeenBetween("2026-12-01T10:00:00Z", "2026-12-04T10:00:00Z", all, 3); len(rows) != 3 || !capped {
		t.Errorf("limit 3: %d rows, capped %v", len(rows), capped)
	}
	// The read is per role group: newer phones do not crowd an older
	// repeater out of the cap, and roles match as normalizeRole does.
	for i, ls := range []string{"2026-12-03T11:00:00Z", "2026-12-03T12:00:00Z"} {
		mustExec(t, db, `INSERT INTO inactive_nodes (public_key, name, role, last_seen) VALUES (?, 'phone', 'companion', ?)`, fmt.Sprintf("%064x", 100+i), ls)
	}
	mustExec(t, db, `INSERT INTO inactive_nodes (public_key, name, role, last_seen) VALUES (?, 'room', ' Room ', '2026-12-01T12:00:00Z')`, fmt.Sprintf("%064x", 200))
	mustExec(t, db, `UPDATE inactive_nodes SET role = 'Repeater' WHERE name = 'n2'`)
	rows, capped, _ = db.inactiveNodesLastSeenBetween("2026-12-01T10:00:00Z", "2026-12-04T10:00:00Z", digestListedRoles, 1)
	if len(rows) != 1 || rows[0].Name != "n3" || !capped {
		t.Errorf("listed roles, limit 1: %+v", rows)
	}
	rows, _, _ = db.inactiveNodesLastSeenBetween("2026-12-01T10:00:00Z", "2026-12-04T10:00:00Z", digestListedRoles, 10)
	var names []string
	for _, r := range rows {
		names = append(names, r.Name)
	}
	if want := []string{"n3", "n2", "room", "n1"}; !reflect.DeepEqual(names, want) {
		t.Errorf("listed roles: %v, want %v", names, want)
	}
	if rows, _, _ := db.inactiveNodesLastSeenBetween("2026-12-01T10:00:00Z", "2026-12-04T10:00:00Z", digestCountedRoles, 10); len(rows) != 2 || rows[0].Name != "phone" {
		t.Errorf("counted roles: %+v", rows)
	}
}

// The read range covers every role: from since minus the longest silent
// threshold to now minus the shortest.
func TestDigestQuietReadRange(t *testing.T) {
	now := digestM2Now
	lo, hi := digestQuietReadRange(now, now.Add(-7*24*time.Hour), (&Config{}).GetHealthThresholds())
	if lo != now.Add(-10*24*time.Hour).Format(time.RFC3339) || hi != now.Add(-24*time.Hour).Format(time.RFC3339) {
		t.Errorf("default: %s .. %s", lo, hi)
	}
	// A node threshold longer than the infra one swaps the ends.
	cfg := &Config{HealthThresholds: &HealthThresholds{InfraSilentHours: 12, NodeSilentHours: 96}}
	lo, hi = digestQuietReadRange(now, now.Add(-24*time.Hour), cfg.GetHealthThresholds())
	if lo != now.Add(-120*time.Hour).Format(time.RFC3339) || hi != now.Add(-12*time.Hour).Format(time.RFC3339) {
		t.Errorf("node > infra: %s .. %s", lo, hi)
	}
}

// --- The endpoint, on the #1002 world. ---

const (
	m2AarGone      = 101 // repeater, Aarhus, quiet a day ago
	m2OdenseRoom   = 102 // room, Odense, quiet two days ago; an observer missing since 6 h
	m2AarPhone     = 103 // companion, Aarhus, quiet a day ago
	m2HiddenGone   = 104 // hidden name prefix, Aarhus, quiet
	m2BlackGone    = 105 // blacklisted, Aarhus, quiet
	m2NoGPSGone    = 106 // repeater without a position, quiet
	m2AarSensor    = 107 // sensor, Aarhus, quiet a day ago
	m2AarLongGone  = 108 // repeater, Aarhus, quiet before the window
	m2InactiveAar  = 111 // inactive_nodes only, Aarhus, quiet five days ago
	m2InactiveHide = 112 // inactive_nodes only, hidden name prefix
	m2InactiveNone = 113 // inactive_nodes only, no position, quiet six days ago
)

func cfgM2() *Config {
	cfg := cfg1002()
	cfg.NodeBlacklist = append(cfg.NodeBlacklist, pk1002(m2BlackGone))
	return cfg
}

// seedM2 adds the digest's nodes, inactive rows and observers to the #1002
// world.
func seedM2(t *testing.T, db *DB, now time.Time) {
	ensureDigestTables(t, db) // node_changes; the world has inactive_nodes already
	day := 24 * time.Hour
	for _, n := range []struct {
		n        int
		name     string
		role     string
		lat, lon interface{}
		lastSeen time.Duration
	}{
		{m2AarGone, "Aarhus gone", "repeater", 56.1560, 10.2000, 4 * day},
		{m2OdenseRoom, "Odense room", "room", 55.3959, 10.3883, 5 * day},
		{m2AarPhone, "Aarhus phone off", "companion", 56.1610, 10.2050, 2 * day},
		{m2HiddenGone, "zzHidden gone", "repeater", 56.1562, 10.2010, 4 * day},
		{m2BlackGone, "Black gone", "repeater", 56.1563, 10.2020, 4 * day},
		{m2NoGPSGone, "No GPS gone", "repeater", nil, nil, 4*day + time.Hour},
		{m2AarSensor, "Aarhus sensor", "sensor", 56.1620, 10.2060, 2 * day},
		{m2AarLongGone, "Aarhus long gone", "repeater", 56.1564, 10.2030, 11 * day},
	} {
		mustExec(t, db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			pk1002(n.n), n.name, n.role, n.lat, n.lon, now.Add(-n.lastSeen).Format(time.RFC3339), now.Add(-400*day).Format(time.RFC3339))
	}
	for _, c := range []string{"role TEXT", "lat REAL", "lon REAL"} {
		mustExec(t, db, `ALTER TABLE inactive_nodes ADD COLUMN `+c)
	}
	for _, r := range []struct {
		pk, name string
		lat, lon interface{}
		lastSeen time.Duration
	}{
		{pk1002(m2InactiveAar), "Aarhus moved", 56.1585, 10.2080, 8 * day},
		{pk1002(m2InactiveHide), "zzHidden moved", 56.1586, 10.2081, 8 * day},
		{pk1002(m2InactiveNone), "Moved no GPS", nil, nil, 9 * day},
		// Aarhus C is back in the node list (seen a minute ago): its old row
		// does not make it quiet.
		{pk1002(n1002AarC), "Aarhus C", 56.1567, 10.2108, 8 * day},
	} {
		mustExec(t, db, `INSERT INTO inactive_nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'repeater', ?, ?, ?)`,
			r.pk, r.name, r.lat, r.lon, now.Add(-r.lastSeen).Format(time.RFC3339))
	}
	for _, o := range []struct {
		id, name string
		lastSeen time.Duration
	}{
		{strings.ToUpper(pk1002(n1002AarN)), "Aarhus N obs", 30 * time.Hour}, // missing, Østjylland
		{pk1002(m2OdenseRoom), "Odense obs", 30 * time.Hour},                 // missing, Fyn
		{pk1002(n1002HvSande), "Hvide Sande obs", 10 * day},                  // missing before the window
		{pk1002(n1002ObsBlack), "Obs blacklisted", 30 * time.Hour},           // observer blacklist
		{pk1002(n1002ObsName), "zzHidden obs", 30 * time.Hour},               // hidden observer name
		{pk1002(n1002Black), "Black obs", 30 * time.Hour},                    // node blacklist
		{pk1002(n1002AarC), "Aarhus C obs", 10 * time.Minute},                // online
		{pk1002(n1002NoGPS), "No GPS obs", 30 * time.Hour},
		// Its node is only in inactive_nodes, under a hidden name: hidden too.
		{pk1002(m2InactiveHide), "Moved obs", 30 * time.Hour}, // missing, in no area
	} {
		mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, 'AAR', ?, '2026-01-01T00:00:00Z')`,
			o.id, o.name, now.Add(-o.lastSeen).Format(time.RFC3339))
	}
}

// newWorldM2 is the #1002 world with the M2 seed and relays: No GPS 3,
// Aarhus C 2, Aarhus N 1, Flensburg 1, and the hidden Black 5 and zzHidden
// Aarhus 4.
func newWorldM2(t *testing.T, cfg *Config) *world1002 {
	w := newWorld1002(t, cfg, seedM2)
	for relay, n := range map[int]int{n1002NoGPS: 3, n1002AarC: 2, n1002AarN: 1, n1002Abroad: 1, n1002Black: 5, n1002Prefix: 4} {
		for i := 0; i < n; i++ {
			w.addTx(time.Hour, 2, nil, relay)
		}
	}
	w.passRelays()
	return w
}

func (w *world1002) digest(q string) NetworkDigest {
	w.t.Helper()
	var d NetworkDigest
	dagiGetJSON(w.t, w.router, "/api/analytics/network-digest"+q, &d)
	return d
}

func repeaterNames(list []DagiAreaRepeater) []string {
	out := []string{}
	for _, r := range list {
		out = append(out, fmt.Sprintf("%s %d", r.Name, r.PassedOn))
	}
	return out
}

// Gone quiet, nationally and per scope: inactive rows placed by their own
// position, the returned key counted once, the credited and the hidden
// nodes nowhere.
func TestNetworkDigestGoneQuietEndpoint(t *testing.T) {
	w := newWorldM2(t, cfgM2())
	cases := []struct {
		q                     string
		names                 []string
		rep, room, comp, sens int
	}{
		{"", []string{"Aarhus gone", "No GPS gone", "Odense room", "Aarhus moved", "Moved no GPS"}, 4, 1, 1, 1},
		{"?landsdel=" + dagiLandsdelOestjylland, []string{"Aarhus gone", "Aarhus moved"}, 2, 0, 1, 1},
		{"?kommune=0751", []string{"Aarhus gone", "Aarhus moved"}, 2, 0, 1, 1},
		{"?landsdel=" + dagiLandsdelFyn, []string{"Odense room"}, 0, 1, 0, 0},
		{"?landsdel=" + dagiLandsdelBornholm, []string{}, 0, 0, 0, 0},
		// origin does not narrow the sections.
		{"?origin=foreign&landsdel=" + dagiLandsdelFyn, []string{"Odense room"}, 0, 1, 0, 0},
	}
	for _, c := range cases {
		q := w.digest(c.q).GoneQuiet
		if q == nil {
			t.Fatalf("%q: no goneQuiet", c.q)
		}
		if got := quietNames(q); !reflect.DeepEqual(got, c.names) || q.Repeaters != c.rep || q.Rooms != c.room || q.Companions != c.comp || q.Sensors != c.sens {
			t.Errorf("%q: %v %d/%d/%d/%d, want %v %d/%d/%d/%d", c.q, got, q.Repeaters, q.Rooms, q.Companions, q.Sensors, c.names, c.rep, c.room, c.comp, c.sens)
		}
	}
	for _, n := range w.digest("").GoneQuiet.Nodes {
		if wantInactive := n.Name == "Aarhus moved" || n.Name == "Moved no GPS"; n.Inactive != wantInactive {
			t.Errorf("%s inactive %v", n.Name, n.Inactive)
		}
	}
}

// Missing observers, nationally and per scope, with the gap list link.
func TestNetworkDigestMissingObserversEndpoint(t *testing.T) {
	w := newWorldM2(t, cfgM2())
	cases := []struct {
		q       string
		names   []string
		before  int
		gapList string
	}{
		{"", []string{"Aarhus N obs", "No GPS obs", "Odense obs"}, 1, "#/analytics?tab=dagi-areas&gap=observer"},
		{"?landsdel=" + dagiLandsdelOestjylland, []string{"Aarhus N obs"}, 0, "#/analytics?tab=dagi-areas&gap=observer&landsdel=" + dagiLandsdelOestjylland},
		{"?dkregion=1083", []string{"Odense obs"}, 0, "#/analytics?tab=dagi-areas&gap=observer&dkregion=1083"},
		{"?kommune=0760", []string{}, 1, "#/analytics?tab=dagi-areas&gap=observer&kommune=0760"},
	}
	for _, c := range cases {
		m := w.digest(c.q).MissingObservers
		if m == nil {
			t.Fatalf("%q: no missingObservers", c.q)
		}
		got := []string{}
		for _, o := range m.Observers {
			got = append(got, o.Name)
		}
		if !reflect.DeepEqual(got, c.names) || m.Count != len(c.names) || m.MissingBefore != c.before || m.GapList != c.gapList {
			t.Errorf("%q: %v count %d before %d gap %q", c.q, got, m.Count, m.MissingBefore, m.GapList)
		}
	}
	if o := w.digest("").MissingObservers.Observers[0]; o.ID != pk1002(n1002AarN) {
		t.Errorf("id %s, want the lower-case key", o.ID)
	}
}

// Busiest repeaters: one source with /api/analytics/dagi-area for a scope,
// and nationally every visible repeater, the ones in no area too; hidden
// relays are never ranked.
func TestNetworkDigestBusiestEndpoint(t *testing.T) {
	w := newWorldM2(t, cfgM2())
	for _, q := range []string{"kommune=0751", "landsdel=" + dagiLandsdelOestjylland, "postnr=8000", "landsdel=" + dagiLandsdelFyn} {
		ov := w.overview(q)
		b := w.digest("?" + q).BusiestRepeaters
		if b == nil {
			t.Fatalf("%s: no busiestRepeaters", q)
		}
		if !reflect.DeepEqual(b.Repeaters, ov.BusiestRepeaters) || b.WindowFrom != ov.WindowFrom || b.WindowTo != ov.WindowTo || b.PartialWindow != ov.PartialWindow {
			t.Errorf("%s: digest %+v, dagi-area %v %s..%s", q, b, ov.BusiestRepeaters, ov.WindowFrom, ov.WindowTo)
		}
	}
	if got := repeaterNames(w.digest("?kommune=0751").BusiestRepeaters.Repeaters); !reflect.DeepEqual(got, []string{"Aarhus C 2", "Aarhus N 1"}) {
		t.Errorf("0751: %v", got)
	}
	national := w.digest("").BusiestRepeaters
	if got := repeaterNames(national.Repeaters); !reflect.DeepEqual(got, []string{"No GPS 3", "Aarhus C 2", "Aarhus N 1", "Flensburg 1"}) {
		t.Errorf("national: %v", got)
	}
	if national.WindowTo != w.now.Format(time.RFC3339) || national.WindowFrom != w.now.Add(-24*time.Hour).Format(time.RFC3339) {
		t.Errorf("window %s..%s", national.WindowFrom, national.WindowTo)
	}
	// Unhidden, the blacklisted and prefixed relays lead the list.
	open := cfgM2()
	open.NodeBlacklist, open.HiddenNamePrefixes = nil, nil
	w2 := newWorldM2(t, open)
	if got := repeaterNames(w2.digest("").BusiestRepeaters.Repeaters); !reflect.DeepEqual(got, []string{"Black 5", "zzHidden Aarhus 4", "No GPS 3", "Aarhus C 2", "Aarhus N 1"}) {
		t.Errorf("seed check, nothing hidden: %v", got)
	}
}

// The pass's national list is kept to the top 5 and ranks like an area's.
func TestDagiAreaNationalBusiestTopFive(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i, relay := range []int{n1002AarC, n1002AarN, n1002KbhK, n1002HvSande, n1002Chr, n1002Abroad, n1002NoGPS} {
		for j := 0; j <= i; j++ {
			w.addTx(time.Hour, 1, nil, relay)
		}
	}
	w.passRelays()
	st := w.store.GetDagiAreaStats()
	if got := repeaterNames(st.busiest); !reflect.DeepEqual(got, []string{"No GPS 7", "Flensburg 6", "Christiansø 5", "Hvide Sande 4", "Kbh K 3"}) {
		t.Errorf("national: %v", got)
	}
	// The no-area relays add nothing to an area.
	if got := repeaterNames(w.overview("kommune=0751").BusiestRepeaters); !reflect.DeepEqual(got, []string{"Aarhus N 2", "Aarhus C 1"}) {
		t.Errorf("0751: %v", got)
	}
	// An observer-blacklisted relay in no area (the node list shows it, the
	// relay ranking does not) is never ranked either.
	cfg := cfg1002()
	cfg.ObserverBlacklist = append(cfg.ObserverBlacklist, pk1002(n1002NoGPS))
	w2 := newWorld1002(t, cfg)
	w2.addTx(time.Hour, 1, nil, n1002NoGPS)
	w2.addTx(time.Hour, 1, nil, n1002AarC)
	w2.passRelays()
	if got := repeaterNames(w2.store.GetDagiAreaStats().busiest); !reflect.DeepEqual(got, []string{"Aarhus C 1"}) {
		t.Errorf("observer-blacklisted relay: %v", got)
	}
}

// With DAGI off the quiet and missing sections are national and there is
// no busiest list (no pass) and no gap list link; without a store there are
// no sections.
func TestNetworkDigestSectionsDagiOff(t *testing.T) {
	cfg := cfgM2()
	off := false
	cfg.Dagi = &DagiConfig{Enabled: &off}
	w := newWorldM2(t, cfg)
	d := w.digest("")
	if d.GoneQuiet == nil || len(d.GoneQuiet.Nodes) != 5 || d.MissingObservers == nil || d.MissingObservers.Count != 3 {
		t.Errorf("DAGI off: %+v %+v", d.GoneQuiet, d.MissingObservers)
	}
	if d.BusiestRepeaters != nil || d.MissingObservers.GapList != "" {
		t.Errorf("DAGI off: busiest %+v gapList %q", d.BusiestRepeaters, d.MissingObservers.GapList)
	}
	w.srv.store = nil
	if d := w.digest(""); d.GoneQuiet != nil || d.MissingObservers != nil || d.BusiestRepeaters != nil {
		t.Errorf("no store: %+v", d)
	}
}

// The digest reads the busiest list from the published pass: with the
// recomputers running, requests start no pass.
func TestNetworkDigestBusiestFromPublishedPass(t *testing.T) {
	w := newWorldM2(t, cfgM2())
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	w.store.recomputer(&w.store.recompDagiAreas).RecomputeNow()
	runs := w.store.recompDagiAreas.ComputeRuns()
	for _, q := range []string{"", "?kommune=0751", "?landsdel=" + dagiLandsdelFyn} {
		if w.digest(q).BusiestRepeaters == nil {
			t.Fatalf("%q: no busiest list", q)
		}
	}
	if got := w.store.recompDagiAreas.ComputeRuns(); got != runs {
		t.Errorf("%d passes for three digests, want 0", got-runs)
	}
}

// An inactive row is in a scope only with a usable position inside it.
func TestDigestPlacerPosition(t *testing.T) {
	idx := dagiTestIndex(t)
	var sel dagiSelection
	sel[DagiLandsdel] = dagiLandsdelOestjylland
	p := &digestPlacer{idx: idx, sel: sel}
	f := func(v float64) sql.NullFloat64 { return sql.NullFloat64{Float64: v, Valid: true} }
	if !p.position(f(56.1585), f(10.2080)) {
		t.Error("Aarhus not in Østjylland")
	}
	for _, c := range [][2]sql.NullFloat64{{f(55.3959), f(10.3883)}, {{}, {}}, {f(0), f(0)}, {f(56.0), f(7.0)}} {
		if p.position(c[0], c[1]) {
			t.Errorf("%v in Østjylland", c)
		}
	}
	if !(*digestPlacer)(nil).position(sql.NullFloat64{}, sql.NullFloat64{}) {
		t.Error("nil placer excludes")
	}
}

// digestRounds is rounds rounds, after a warm-up one, of one timed call of
// each f, in turn: out[r][i] is f i's time in round r. The fs of a round run
// back to back, so a burst of load lands on the round, not on one f, and the
// ratio between them inside a round holds. A bound that must hold in only
// one round fails for a regression (every round is slower) and not for load
// (some round is quiet).
func digestRounds(t testing.TB, rounds int, fs ...func() error) [][]time.Duration {
	t.Helper()
	out := make([][]time.Duration, 0, rounds)
	for r := 0; r <= rounds; r++ {
		row := make([]time.Duration, len(fs))
		for i, f := range fs {
			start := time.Now()
			if err := f(); err != nil {
				t.Fatal(err)
			}
			row[i] = time.Since(start)
		}
		if r > 0 {
			out = append(out, row)
		}
	}
	return out
}

// The sections at the plan's scale (3K nodes, a third quiet; 2K inactive
// rows with the 500 cap hit; 300 observers, half gone; the published pass):
// a whole digest stays under an allocation ceiling, and in any build the
// sections cost no more than the M1 counts of the same request (two
// 500-row reads) times digestSectionsPerfRatio plus 2 ms. The ratio is the
// CI-safe bound under -race, where both sides slow down alike.
func TestNetworkDigestSectionsPerf(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	srv, router := digestPerfServer(t)
	national := digestGet(t, router, "")
	scoped := digestGet(t, router, "?landsdel="+dagiLandsdelOestjylland)
	// The sections must hold real data, or the timing measures nothing.
	if q := national.GoneQuiet; q == nil || q.Repeaters < 100 || !q.InactiveCapped || !q.Capped {
		t.Fatalf("national goneQuiet %+v", q)
	}
	if q := scoped.GoneQuiet; q.Repeaters < 20 || q.Repeaters >= national.GoneQuiet.Repeaters {
		t.Fatalf("scoped goneQuiet %d of %d repeaters", q.Repeaters, national.GoneQuiet.Repeaters)
	}
	if m := national.MissingObservers; m.Count < 20 || m.MissingBefore < 20 {
		t.Fatalf("missingObservers %d / %d before", m.Count, m.MissingBefore)
	}
	if national.BusiestRepeaters == nil || scoped.BusiestRepeaters == nil {
		t.Fatal("no busiest list")
	}
	// The absolute bounds are on allocations and bytes (#2027): the clock
	// moves with the machine's load, the work of a request does not.
	for _, q := range []string{"", "?landsdel=" + dagiLandsdelOestjylland, "?kommune=0751"} {
		requireDigestWork(t, router, q)
	}
	for _, q := range []string{"", "landsdel=" + dagiLandsdelOestjylland} {
		v, _ := url.ParseQuery(q)
		sc, err := srv.networkDigestScope(v)
		if err != nil {
			t.Fatalf("%q: scope", q)
		}
		var members map[string]bool
		if sc != nil {
			members = sc.members
		}
		now := time.Now().UTC()
		since := now.Add(-7 * 24 * time.Hour)
		rounds := digestRounds(t, digestSectionsPerfRounds,
			func() error { _, err := srv.computeNetworkDigest(since, "all", members); return err },
			func() error { return srv.addDigestSections(context.Background(), &NetworkDigest{}, now, since, sc) },
			func() error {
				if _, _, _, err := srv.fetchNewNodes(newNodesSQLFetchCap); err != nil {
					return err
				}
				_, _, _, err := srv.fetchNodeChanges(nodeChangesSQLFetchCap)
				return err
			})
		// Each bound must hold in one round. The counts are those two reads
		// and a pass over their rows (measured 1.0x, plain and -race), so a
		// delay in computeNetworkDigest, which the national, the scoped and
		// the sections comparisons all share, shows against the reads.
		// Relative: under -race, where the reads take ~200 ms, only a delay of
		// tens of milliseconds is over the bound.
		okCounts, okSections := false, false
		lo, hi := math.MaxFloat64, 0.0
		for _, r := range rounds {
			counts, sections, reads := r[0], r[1], r[2]
			okCounts = okCounts || counts <= reads*3/2+2*time.Millisecond
			okSections = okSections || sections <= time.Duration(float64(counts)*digestSectionsPerfRatio)+2*time.Millisecond
			ratio := float64(sections) / float64(counts)
			lo, hi = math.Min(lo, ratio), math.Max(hi, ratio)
		}
		last := rounds[len(rounds)-1]
		t.Logf("%q: sections/counts %.2f to %.2f over %d rounds (last: counts %v, sections %v, the two reads %v; race %v)", q, lo, hi, len(rounds), last[0], last[1], last[2], raceBuild)
		if !okCounts {
			t.Errorf("%q: the counts were over 1.5x their two reads in every one of %d rounds (last: %v against %v)", q, len(rounds), last[0], last[2])
		}
		if !okSections {
			t.Errorf("%q: the sections were over %.1fx the counts in every one of %d rounds (last: %v against %v)", q, digestSectionsPerfRatio, len(rounds), last[1], last[0])
		}
	}
}

// digestSectionsPerfRatio: see TestNetworkDigestSectionsPerf. Measured on
// an arm64 dev machine: sections/counts 0.53 plain (2.4 / 4.5 ms) and 0.46
// under -race (81 / 177 ms); on linux/amd64 (24 CPUs) 0.74 to 1.03 per round
// under load. The bound holds in one round of digestSectionsPerfRounds, so a
// round hit by load does not fail it; a per-node query or a nodes x
// inactive-rows loop is tens of times over it in every round.
const (
	digestSectionsPerfRatio  = 1.0
	digestSectionsPerfRounds = 4
)

// memberKey, the rule the membership sets and the inactive rows' placement
// share: no key outside the layer, and no postnummer outside every kommune
// (the land-clipped asset never has one, so this pins the rule itself).
func TestDagiMemberKeyRule(t *testing.T) {
	idx := dagiTestIndex(t)
	at := idx.locate(56.1567, 10.2108) // Aarhus C
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		if key, ok := idx.memberKey(at, l); !ok || key != idx.layers[l].features[at[l]].key {
			t.Errorf("%s: %q %v", l, key, ok)
		}
	}
	noKommune := at
	noKommune[DagiKommune] = -1
	if key, ok := idx.memberKey(noKommune, DagiPostnummer); ok {
		t.Errorf("postnummer without a kommune: %q", key)
	}
	if _, ok := idx.memberKey(noKommune, DagiLandsdel); !ok {
		t.Error("landsdel needs no kommune")
	}
	if _, ok := idx.memberKey([dagiLayerCount]int32{-1, -1, -1, -1}, DagiLandsdel); ok {
		t.Error("no feature, a key")
	}
}

// Each role group has its own inactive read and cap: newer moved-away
// phones do not crowd an older quiet repeater out, and the phones are still
// counted (as far as their own cap reaches).
func TestNetworkDigestInactiveCapPerRoleGroup(t *testing.T) {
	old := digestInactiveReadCap
	digestInactiveReadCap = 2
	t.Cleanup(func() { digestInactiveReadCap = old })
	w := newWorld1002(t, cfg1002(), func(t *testing.T, db *DB, now time.Time) {
		ensureDigestTables(t, db)
		for _, c := range []string{"role TEXT", "lat REAL", "lon REAL"} {
			mustExec(t, db, `ALTER TABLE inactive_nodes ADD COLUMN `+c)
		}
		for i := 0; i < 3; i++ {
			mustExec(t, db, `INSERT INTO inactive_nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'companion', 56.16, 10.20, ?)`,
				pk1002(120+i), fmt.Sprintf("Old phone %d", i), now.Add(-2*24*time.Hour-time.Duration(i)*time.Minute).Format(time.RFC3339))
		}
		mustExec(t, db, `INSERT INTO inactive_nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, 'Old rep', 'repeater', 56.16, 10.20, ?)`,
			pk1002(130), now.Add(-8*24*time.Hour).Format(time.RFC3339))
	})
	for _, q := range []string{"", "?landsdel=" + dagiLandsdelOestjylland} {
		g := w.digest(q).GoneQuiet
		if got := quietNames(g); !reflect.DeepEqual(got, []string{"Old rep"}) || g.Repeaters != 1 || g.Companions != 2 || !g.InactiveCapped {
			t.Errorf("%q: %v, %+v", q, got, g)
		}
	}
}
