package main

// #1808 (PR #2079, review of e5b911e33): a key that moved between the node
// list and the archive never frees a taken prefix, and never names, counts
// or hints at a hidden repeater.
//   - The archive read is one statement over inactive_nodes and nodes, so
//     it also keeps each nodes row as it was then. A key active at that read
//     that is in neither list now moved after it, and the ingestor moves a
//     row as it is: the key is answered from its nodes row at the read,
//     hidden or not as that row is. Its archive row in the read, if any,
//     predates the move (a node that came back keeps its old row) and is
//     not used.
//   - A key the read has no row for (a veto key a failed refresh added) is
//     treated as hidden until the next good read, and so is a row whose
//     name cannot be read: it cannot be shown not to be a hidden one.
//   - The prefix route reads the archive itself only when it has no usable
//     snapshot, so a failed read at startup or an idle site recovers on the
//     next request, not on the next ingested packet; it never waits for a
//     read already running.

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

// moveToArchive1808 does what the ingestor's MoveStaleNodes does to k, and
// the node list follows; the archive is not read again.
func moveToArchive1808(t *testing.T, e *env1808, table, k string) {
	t.Helper()
	mustExec1808(t, e, "INSERT OR REPLACE INTO "+table+" (public_key,name,role,lat,lon,last_seen) SELECT public_key,name,role,lat,lon,last_seen FROM nodes WHERE public_key=?", k)
	mustExec1808(t, e, "DELETE FROM nodes WHERE public_key=?", k)
	e.srv.store.InvalidateNodeCache()
}

func wantTakenBy1808(t *testing.T, e *env1808, step, u, name string) {
	t.Helper()
	res, _ := checkResult1808(t, e, u)
	if res.Status != "taken" || len(res.InReach) != 1 || res.InReach[0].Name != name {
		t.Errorf("%s: %s: %+v, want taken by %s", step, u, res, name)
	}
}

// The review's first repro: a repeater that came back keeps its old
// archive row; it moves again after the last archive read, which then
// still has it active. No read fails.
func TestPrefixMovedKeyOldRow1808(t *testing.T) {
	k := key1808("3C01", "1")
	rows := append(baseRows1808(),
		row1808{pk: k, name: "back", role: "repeater", lat: 56.05, lon: 10.0, seen: time.Now().Add(-6 * 24 * time.Hour)},
		row1808{pk: k, name: "old", role: "repeater", lat: 56.05, lon: 10.0, seen: time.Now().Add(-60 * 24 * time.Hour), inactive: true})
	e := newEnv1808(t, nil, rows, nil)
	archiveRefresh1808(t, e)
	u := "/api/prefix/check?prefix=3C01&at=56,10"
	wantTakenBy1808(t, e, "active", u, "back")
	moveToArchive1808(t, e, "inactive_nodes", k)
	wantTakenBy1808(t, e, "moved, archive not yet re-read", u, "back")
}

// The review's second repro: the same, while every archive read since the
// last good one fails.
func TestPrefixMovedKeyOldRowFailedRead1808(t *testing.T) {
	k := key1808("3C01", "1")
	rows := append(baseRows1808(),
		row1808{pk: k, name: "back", role: "repeater", lat: 56.05, lon: 10.0, seen: time.Now().Add(-6 * 24 * time.Hour)},
		row1808{pk: k, name: "old", role: "repeater", lat: 56.05, lon: 10.0, seen: time.Now().Add(-60 * 24 * time.Hour), inactive: true})
	e := newEnv1808(t, nil, rows, nil)
	u := "/api/prefix/check?prefix=3C01&at=56,10"
	wantTakenBy1808(t, e, "active", u, "back")
	mustExec1808(t, e, "ALTER TABLE inactive_nodes RENAME TO inactive_nodes_gone")
	archiveRefresh1808(t, e) // fails; the good snapshot stays
	moveToArchive1808(t, e, "inactive_nodes_gone", k)
	wantTakenBy1808(t, e, "moved, archive reads failing", u, "back")
}

// A row as a holder-state case writes it: a readable repeater (in reach of
// the place), a readable companion, or an unreadable coordinate with a
// repeater, companion or unreadable (integer) role, or with a repeater role
// and an unreadable (integer) name.
type kind1808 int

const (
	kRep1808 kind1808 = iota
	kComp1808
	kBadRep1808
	kBadComp1808
	kBadRole1808
	kBadName1808
	nKinds1808
)

func (k kind1808) String() string {
	return [...]string{"repeater", "companion", "unreadable-repeater", "unreadable-companion", "unreadable-role", "unreadable-name"}[k]
}

// cols are the name, role and lat columns of a row of kind k named name.
func (k kind1808) cols(name string) (n, role, lat interface{}) {
	switch k {
	case kRep1808:
		return name, "repeater", 56.05
	case kComp1808:
		return name, "companion", 56.05
	case kBadRep1808:
		return name, "repeater", "x"
	case kBadComp1808:
		return name, "companion", "x"
	case kBadRole1808:
		return name, 7, "x"
	}
	return 7, "repeater", "x"
}

// want1808 is the answer for a prefix one repeater-state case holds alone.
type want1808 struct {
	status string
	named  string // the one holder listed ("" none), in in_reach for taken, else not_judged
	count  string // the count it adds: in_reach, not_judged or ""
}

// wantOf1808 is the answer for a key whose deciding row is of kind k,
// named n.
func wantOf1808(k kind1808, n string) want1808 {
	switch k {
	case kRep1808:
		return want1808{"taken", n, "in_reach"}
	case kBadRep1808:
		return want1808{"not_judged", n, "not_judged"}
	case kBadRole1808:
		// The name is known and not hidden: counted, never listed.
		return want1808{"not_judged", "", "not_judged"}
	case kBadName1808:
		// Whether it is hidden is not known: as a hidden repeater.
		return want1808{status: "not_judged"}
	}
	return want1808{status: "free"}
}

const (
	arcNone1808 = iota
	arcIn1808
	arcOut1808
)

// holderCase1808 is one combination: the key's row in nodes now (node,
// absent when !inNodes), whether the last good archive read saw it in
// nodes (atRead), how old its nodes row is (old: outside inactiveDays),
// and its archive row in that read (arc: none, or of kind arcKind, last
// seen within or outside inactiveDays). A key atRead and not inNodes moved
// after the read; node is then the row it moved with.
type holderCase1808 struct {
	prefix          string
	inNodes, atRead bool
	node            kind1808
	old             bool
	arc             int
	arcKind         kind1808
}

func (c holderCase1808) key() string { return key1808(c.prefix, "1") }

func (c holderCase1808) String() string {
	s := fmt.Sprintf("%s nodes=%v atRead=%v", c.prefix, c.inNodes, c.atRead)
	if c.inNodes || c.atRead {
		s += fmt.Sprintf(" row=%s old=%v", c.node, c.old)
	}
	switch c.arc {
	case arcIn1808:
		s += " archive=in-window " + c.arcKind.String()
	case arcOut1808:
		s += " archive=out-of-window " + c.arcKind.String()
	}
	return s
}

// want is the answer, before the next archive read and after it alike.
func (c holderCase1808) want() want1808 {
	switch {
	case c.inNodes:
		// An active row counts whatever its age.
		return wantOf1808(c.node, "n-"+c.prefix)
	case c.atRead:
		// Moved as it was at the read; archived, it counts only within
		// inactiveDays.
		if c.old {
			return want1808{status: "free"}
		}
		return wantOf1808(c.node, "n-"+c.prefix)
	case c.arc == arcIn1808:
		return wantOf1808(c.arcKind, "a-"+c.prefix)
	}
	return want1808{status: "free"}
}

func holderCases1808() []holderCase1808 {
	var cs []holderCase1808
	add := func(c holderCase1808) {
		c.prefix = fmt.Sprintf("5%03X", len(cs))
		cs = append(cs, c)
	}
	arcs := func(c holderCase1808) {
		c.arc = arcNone1808
		add(c)
		for _, a := range []int{arcIn1808, arcOut1808} {
			for k := kind1808(0); k < nKinds1808; k++ {
				c.arc, c.arcKind = a, k
				add(c)
			}
		}
	}
	for _, inNodes := range []bool{true, false} {
		for _, atRead := range []bool{true, false} {
			if !inNodes && !atRead {
				arcs(holderCase1808{})
				continue
			}
			for k := kind1808(0); k < nKinds1808; k++ {
				for _, old := range []bool{false, true} {
					arcs(holderCase1808{inNodes: inNodes, atRead: atRead, node: k, old: old})
				}
			}
		}
	}
	return cs
}

// Every combination of {in nodes now, active at the last good archive
// read, its nodes row within / outside inactiveDays, archive row within /
// outside inactiveDays, readable or not, role repeater / other /
// unreadable, name unreadable}: a taken prefix is never free while the
// truth is not known, a stale archive row never decides, a row whose name
// is not known is never named or counted, and a moved companion never
// blocks.
func TestPrefixHolderStates1808(t *testing.T) {
	day := 24 * time.Hour
	stamp := func(d time.Duration) string { return time.Now().Add(d).UTC().Format(time.RFC3339) }
	cases := holderCases1808()
	nodeRow := func(c holderCase1808) (name, role, lat interface{}, seen string) {
		name, role, lat = c.node.cols("n-" + c.prefix)
		seen = stamp(-6 * day)
		if c.old {
			seen = stamp(-40 * day)
		}
		return
	}
	prep := func(db *DB) {
		// Name and role columns without a type, so an integer stays one.
		for _, q := range []string{
			"DROP TABLE nodes",
			`CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name, role, lat REAL, lon REAL, last_seen TEXT,
				first_seen TEXT, advert_count INTEGER DEFAULT 0, battery_mv INTEGER, temperature_c REAL, foreign_advert INTEGER DEFAULT 0)`,
			"DROP TABLE inactive_nodes",
			"CREATE TABLE inactive_nodes (public_key TEXT PRIMARY KEY, name, role, lat REAL, lon REAL, last_seen TEXT)",
		} {
			if _, err := db.conn.Exec(q); err != nil {
				t.Fatalf("%s: %v", q, err)
			}
		}
		for _, c := range cases {
			if c.atRead {
				name, role, lat, seen := nodeRow(c)
				if _, err := db.conn.Exec("INSERT INTO nodes (public_key,name,role,lat,lon,last_seen) VALUES (?,?,?,?,10.0,?)",
					c.key(), name, role, lat, seen); err != nil {
					t.Fatal(err)
				}
			}
			if c.arc != arcNone1808 {
				name, role, lat := c.arcKind.cols("a-" + c.prefix)
				seen := stamp(-2 * day)
				if c.arc == arcOut1808 {
					seen = stamp(-90 * day)
				}
				if _, err := db.conn.Exec("INSERT INTO inactive_nodes (public_key,name,role,lat,lon,last_seen) VALUES (?,?,?,?,10.0,?)",
					c.key(), name, role, lat, seen); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	e := newEnvPrep1808(t, nil, nil, nil, prep) // its load is the last good archive read
	// After the read: keys move to the archive, or come (back) to nodes.
	for _, c := range cases {
		switch {
		case c.atRead && !c.inNodes:
			mustExec1808(t, e, "INSERT OR REPLACE INTO inactive_nodes (public_key,name,role,lat,lon,last_seen) SELECT public_key,name,role,lat,lon,last_seen FROM nodes WHERE public_key=?", c.key())
			mustExec1808(t, e, "DELETE FROM nodes WHERE public_key=?", c.key())
		case c.inNodes && !c.atRead:
			name, role, lat, seen := nodeRow(c)
			mustExec1808(t, e, "INSERT INTO nodes (public_key,name,role,lat,lon,last_seen) VALUES (?,?,?,?,10.0,?)",
				c.key(), name, role, lat, seen)
		}
	}
	e.srv.store.InvalidateNodeCache()

	check := func(step string) {
		t.Helper()
		var counts PrefixCounts
		for _, c := range cases {
			res, got := checkResult1808(t, e, "/api/prefix/check?prefix="+c.prefix+"&at=56,10")
			counts = got // place-wide: the same for every prefix
			w := c.want()
			var names []string
			for _, l := range [][]PrefixHolder{res.InReach, res.Outside, res.NotJudged} {
				for _, h := range l {
					names = append(names, h.Name)
				}
			}
			var wantNames []string
			if w.named != "" {
				wantNames = []string{w.named}
			}
			listed := res.NotJudged
			if w.status == "taken" {
				listed = res.InReach
			}
			if res.Status != w.status || !reflect.DeepEqual(names, wantNames) || (w.named != "" && (len(listed) != 1 || listed[0].Name != w.named)) {
				t.Errorf("%s: %s: %s holders %v, want %s holders %v", step, c, res.Status, names, w.status, wantNames)
			}
		}
		var wantCounts PrefixCounts
		for _, c := range cases {
			switch c.want().count {
			case "in_reach":
				wantCounts.InReach++
			case "not_judged":
				wantCounts.NotJudged++
			}
		}
		if counts != wantCounts {
			t.Errorf("%s: counts %+v, want %+v", step, counts, wantCounts)
		}
	}
	check("before the next read")
	archiveRefresh1808(t, e)
	check("after the next read")
}

// A moved key keeps the answers it had: while it is moved, the answers for
// a hidden (by name or by key) repeater's prefix, a visible one's and the
// counts are the same as before and after the next read.
func TestPrefixMovedHiddenStaysHidden1808(t *testing.T) {
	secret, black, vis := key1808("3C01", "1"), key1808("3C02", "1"), key1808("3C03", "1")
	seen := time.Now().Add(-6 * 24 * time.Hour)
	rows := append(baseRows1808(),
		row1808{pk: secret, name: "secret-rpt", role: "repeater", lat: 56.05, lon: 10.0, seen: seen},
		row1808{pk: black, name: "bl-rpt", role: "repeater", lat: 56.05, lon: 10.0, seen: seen},
		row1808{pk: vis, name: "vis-rpt", role: "repeater", lat: 56.05, lon: 10.0, seen: seen},
		row1808{pk: key1808("3C01", "2"), name: "vis-same", role: "repeater", lat: 56.1, lon: 10.0, seen: seen})
	e := newEnv1808(t, nil, rows, nil)
	e.cfg.SetHiddenNamePrefixes([]string{"secret"})
	e.cfg.SetNodeBlacklist([]string{black})
	urls := []string{
		"/api/prefix/check?prefix=3C01&at=56,10",
		"/api/prefix/check?prefix=3C02&at=56,10",
		"/api/prefix/check?prefix=3C03&at=56,10",
		"/api/prefix/check?prefix=3C&at=56,10",
		"/api/prefix/check?key=" + secret + "&at=56,10",
		"/api/prefix/check?key=" + black + "&at=56,10",
	}
	answers := func(step string) ([]PrefixCheckResponse, PrefixSuggestResponse) {
		t.Helper()
		var out []PrefixCheckResponse
		for _, u := range urls {
			w := e.get(t, u)
			if w.Code != 200 {
				t.Fatalf("%s: %s: %d %.200s", step, u, w.Code, w.Body.String())
			}
			var r PrefixCheckResponse
			decodeStrict1808(t, w.Body.Bytes(), &r)
			for _, res := range r.Results {
				for _, l := range [][]PrefixHolder{res.InReach, res.Outside, res.NotJudged} {
					for _, h := range l {
						if h.PublicKey == secret || h.PublicKey == black || strings.HasPrefix(h.Name, "secret") || h.Name == "bl-rpt" {
							t.Errorf("%s: %s names a hidden repeater: %+v", step, u, h)
						}
					}
				}
			}
			out = append(out, r)
		}
		var s PrefixSuggestResponse
		decodeStrict1808(t, e.get(t, "/api/prefix/suggest?count=0&at=56,10").Body.Bytes(), &s)
		return out, s
	}
	before, sBefore := answers("active")
	if r := before[0].Results[0]; r.Status != "taken" || len(r.InReach) != 1 || r.InReach[0].Name != "vis-same" {
		t.Fatalf("active: 3C01 %+v, want taken by vis-same alone", r)
	}
	if s := before[1].Results[0].Status; s != "not_judged" {
		t.Fatalf("active: 3C02 %s, want not_judged (the blacklisted repeater)", s)
	}
	if r := before[2].Results[0]; r.Status != "taken" || len(r.InReach) != 1 || r.InReach[0].Name != "vis-rpt" {
		t.Fatalf("active: 3C03 %+v, want taken by vis-rpt", r)
	}

	for _, k := range []string{secret, black, vis} {
		moveToArchive1808(t, e, "inactive_nodes", k)
	}
	during, sDuring := answers("moved")
	if !reflect.DeepEqual(before, during) || sBefore.Counts != sDuring.Counts || sBefore.FirstBytes != sDuring.FirstBytes {
		t.Errorf("moved: the answers changed\nbefore %+v %+v\nduring %+v %+v", before, sBefore.Counts, during, sDuring.Counts)
	}
	archiveRefresh1808(t, e)
	after, sAfter := answers("after the next read")
	if !reflect.DeepEqual(before, after) || sBefore.Counts != sAfter.Counts || sBefore.FirstBytes != sAfter.FirstBytes {
		t.Errorf("after the next read: the answers differ from before\nbefore %+v %+v\nafter  %+v %+v", before, sBefore.Counts, after, sAfter.Counts)
	}
}

// A key the last good read has no row for (a veto key a failed refresh
// added: it came to nodes after that read) that is then in neither list:
// nothing is known of it, so it blocks as a hidden repeater would, never
// named or counted, hidden by name or not alike, until the next good read.
func TestPrefixMovedUnknownRow1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	e.cfg.SetHiddenNamePrefixes([]string{"secret"})
	_, base := checkResult1808(t, e, "/api/prefix/check?prefix=3C01&at=56,10")
	secret, vis := key1808("3C01", "1"), key1808("3C02", "1")
	seen := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	mustExec1808(t, e, "INSERT INTO nodes (public_key,name,role,lat,lon,last_seen) VALUES (?,'secret-new','repeater',56.05,10.0,?),(?,'vis-new','repeater',56.05,10.0,?)", secret, seen, vis, seen)
	mustExec1808(t, e, "ALTER TABLE inactive_nodes RENAME TO inactive_nodes_gone")
	archiveRefresh1808(t, e) // fails; the veto scan adds both keys
	if _, ok := e.srv.store.prop.inactive.Load().activeKeys[vis]; !ok {
		t.Fatal("precondition: the failed refresh did not add the new key")
	}
	moveToArchive1808(t, e, "inactive_nodes_gone", secret)
	moveToArchive1808(t, e, "inactive_nodes_gone", vis)
	for _, p := range []string{"3C01", "3C02"} {
		res, counts := checkResult1808(t, e, "/api/prefix/check?prefix="+p+"&at=56,10")
		if res.Status != "not_judged" || len(res.InReach)+len(res.Outside)+len(res.NotJudged) != 0 {
			t.Errorf("no row at the read, %s: %+v, want not_judged, nobody named", p, res)
		}
		if counts != base {
			t.Errorf("no row at the read, %s: counts %+v, want %+v (never counted)", p, counts, base)
		}
	}
	mustExec1808(t, e, "ALTER TABLE inactive_nodes_gone RENAME TO inactive_nodes")
	archiveRefresh1808(t, e)
	wantTakenBy1808(t, e, "after the good read", "/api/prefix/check?prefix=3C02&at=56,10", "vis-new")
	if res, _ := checkResult1808(t, e, "/api/prefix/check?prefix=3C01&at=56,10"); res.Status != "not_judged" || len(res.NotJudged)+len(res.InReach) != 0 {
		t.Errorf("after the good read, hidden: %+v", res)
	}
}

// A node list older than the archive read (the node cache loaded before
// it) lacks keys the read saw in nodes: they are answered from that read.
func TestPrefixNodeCacheOlderThanRead1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	u := "/api/prefix/check?prefix=3C01&at=56,10"
	if s := checkStatus1808(t, e, u); s != "free" {
		t.Fatalf("before: %s", s)
	}
	mustExec1808(t, e, "INSERT INTO nodes (public_key,name,role,lat,lon,last_seen) VALUES (?,'fresh','repeater',56.05,10.0,?)",
		key1808("3C01", "1"), time.Now().UTC().Format(time.RFC3339))
	archiveRefresh1808(t, e) // the node cache is not reloaded
	wantTakenBy1808(t, e, "in the read, not yet in the node list", u, "fresh")
}

// A repeater that moved still joins two repeaters in the two-hop rule: a
// visible holder reached through it stays taken.
func TestPrefixMovedKeepsTwoHops1808(t *testing.T) {
	p, r, q := key1808("3D10", "1"), key1808("3D20", "1"), key1808("3D30", "1")
	seen := time.Now().Add(-6 * 24 * time.Hour)
	rows := append(baseRows1808(),
		row1808{pk: p, name: "place", role: "repeater", lat: 56.0, lon: 10.0, seen: time.Now()},
		row1808{pk: r, name: "middle", role: "repeater", lat: 57.5, lon: 10.0, seen: seen},
		row1808{pk: q, name: "far", role: "repeater", lat: 58.0, lon: 10.0, seen: time.Now()})
	e := newEnv1808(t, nil, rows, []GraphEdge{{Source: p, Target: r}, {Source: r, Target: q}})
	u := "/api/prefix/check?prefix=3D30&near=" + p
	wantTakenBy1808(t, e, "active", u, "far")
	moveToArchive1808(t, e, "inactive_nodes", r)
	wantTakenBy1808(t, e, "the middle one moved", u, "far")
}

// A row with an unreadable coordinate whose name is hidden stays unnamed
// and uncounted, active and archived (the review's mutant MB).
func TestPrefixUnreadableNameHidden1808(t *testing.T) {
	day := 24 * time.Hour
	rows := append(baseRows1808(),
		row1808{pk: key1808("3E01", "1"), name: "secret-bad-active", role: "repeater", lat: "56,05", lon: 10.0, seen: time.Now()},
		row1808{pk: key1808("3F01", "1"), name: "secret-bad-archived", role: "repeater", lat: 56.05, lon: "ten", seen: time.Now().Add(-2 * day), inactive: true})
	control := newEnv1808(t, nil, baseRows1808(), nil)
	_, want := checkResult1808(t, control, "/api/prefix/check?prefix=3E01&at=56,10")
	e := newEnv1808(t, nil, rows, nil)
	e.cfg.SetHiddenNamePrefixes([]string{"secret"})
	for _, p := range []string{"3E01", "3F01"} {
		res, counts := checkResult1808(t, e, "/api/prefix/check?prefix="+p+"&at=56,10")
		if res.Status != "not_judged" || len(res.InReach)+len(res.Outside)+len(res.NotJudged) != 0 {
			t.Errorf("hidden by name %s: %+v, want not_judged, nobody named", p, res)
		}
		if counts != want {
			t.Errorf("hidden by name %s: counts %+v, want %+v (never counted)", p, counts, want)
		}
	}
}

// The route reads the archive itself only when it has no usable snapshot:
// a failed read at startup recovers on the next request once the retry
// delay is over, and so does a site that ingested nothing for nodeDays. A
// request with a usable snapshot reads nothing, however old it is, nor
// does one with inactiveDays 0, and none waits for a read already running.
func TestPrefixArchiveRouteRefresh1808(t *testing.T) {
	retryNow := func(e *env1808) {
		ix := e.srv.store.prop
		ix.inactiveMu.Lock()
		ix.inactiveRetryAt = time.Time{}
		ix.inactiveMu.Unlock()
	}
	urls := prefixURLs1808(key1808("3A01", "1"))

	// A failed read at startup, then no ingest at all.
	e := newEnv1808(t, nil, archiveRows1808(), nil)
	mustExec1808(t, e, "ALTER TABLE inactive_nodes RENAME TO inactive_nodes_gone")
	e.srv.store.prop.inactive.Store(nil)
	archiveRefresh1808(t, e)
	wantNotReady1808(t, e, "failed read", urls)
	retryNow(e)
	wantNotReady1808(t, e, "still failing", urls) // the route's own read fails too
	mustExec1808(t, e, "ALTER TABLE inactive_nodes_gone RENAME TO inactive_nodes")
	retryNow(e)

	// A read already running: 503 at once rather than wait for it.
	ix := e.srv.store.prop
	ix.inactiveMu.Lock()
	done := make(chan int, 1)
	go func() { done <- e.get(t, urls[0]).Code }()
	waited := false
	select {
	case code := <-done:
		if code != 503 {
			t.Errorf("a read running: %d, want 503", code)
		}
	case <-time.After(5 * time.Second):
		waited = true
		t.Error("a request waited for a read already running")
	}
	ix.inactiveMu.Unlock()
	if waited {
		<-done
	}
	wantTaken1808(t, e, "readable again, no ingest", urls)

	// An idle site: the last good read is nodeDays old, nothing failed.
	e = newEnv1808(t, nil, archiveRows1808(), nil)
	ix = e.srv.store.prop
	old := *ix.inactive.Load()
	old.readAt = time.Now().Add(-time.Duration(e.cfg.NodeDaysOrDefault()) * 24 * time.Hour)
	ix.inactive.Store(&old)
	wantTaken1808(t, e, "idle site", urls)
	if p := ix.inactive.Load(); p == &old || time.Since(p.readAt) > time.Minute {
		t.Error("idle site: the route did not read the archive")
	}

	// A usable snapshot, due for a refresh: an ordinary request reads nothing.
	e = newEnv1808(t, nil, archiveRows1808(), nil)
	ix = e.srv.store.prop
	due := *ix.inactive.Load()
	due.readAt = due.readAt.Add(-nodeCacheTTL - time.Minute)
	ix.inactive.Store(&due)
	wantTaken1808(t, e, "usable snapshot", urls)
	if ix.inactive.Load() != &due {
		t.Error("an ordinary request read the archive")
	}

	// inactiveDays 0 needs no archive, and the route never reads one.
	cfg := &Config{Port: 3000, PrefixAPI: &PrefixAPIConfig{Enabled: true, DefaultReachKm: 50, InactiveDays: 0, MaxCount: 10}}
	e = newEnv1808(t, cfg, archiveRows1808(), nil)
	e.srv.store.prop.inactive.Store(nil)
	for _, u := range urls {
		if w := e.get(t, u); w.Code != 200 {
			t.Errorf("inactiveDays 0: %s %d", u, w.Code)
		}
	}
	if e.srv.store.prop.inactive.Load() != nil {
		t.Error("inactiveDays 0: the route read the archive")
	}
}
