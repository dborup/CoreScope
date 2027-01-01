package main

// #1808 (PR #2079 hold): the prefix API never answers from an index that
// is missing rows it should count.
//   - With prefixApi.inactiveDays on, no usable archive snapshot (a failed
//     cold read, or one that was good and is now too old) is 503 not_ready
//     on both endpoints, and the active-only index is never cached. A legacy
//     database without inactive_nodes stays valid.
//   - A row with an unreadable coordinate keeps its key and role and blocks
//     like a repeater without a position (not_judged), active and archived.
//     A role that cannot be read blocks without naming a holder.

import (
	"testing"
	"time"
)

// archiveRefresh1808 runs the archive read now: no retry delay, and the
// last snapshot treated as due.
func archiveRefresh1808(t *testing.T, e *env1808) {
	t.Helper()
	ix := e.srv.store.prop
	ix.inactiveMu.Lock()
	ix.inactiveRetryAt = time.Time{}
	if p := ix.inactive.Load(); p != nil {
		due := *p
		due.readAt = due.readAt.Add(-nodeCacheTTL - time.Second)
		ix.inactive.Store(&due)
	}
	ix.inactiveMu.Unlock()
	e.srv.store.refreshPropInactive()
}

func mustExec1808(t *testing.T, e *env1808, q string, args ...interface{}) {
	t.Helper()
	if _, err := e.srv.db.conn.Exec(q, args...); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}

// prefixURLs1808 are both endpoints, with and without keep= and key=.
func prefixURLs1808(key string) []string {
	return []string{
		"/api/prefix/check?prefix=3A01&at=56,10",
		"/api/prefix/check?key=" + key + "&at=56,10",
		"/api/prefix/suggest?at=56,10",
		"/api/prefix/suggest?at=56,10&count=3&keep=3A01",
		"/api/prefix/suggest?at=56,10&count=0",
	}
}

func wantNotReady1808(t *testing.T, e *env1808, step string, urls []string) {
	t.Helper()
	for _, u := range urls {
		w := e.get(t, u)
		var r PrefixAPIError
		if w.Code != 503 {
			t.Errorf("%s: %s: %d, want 503: %.200s", step, u, w.Code, w.Body.String())
			continue
		}
		decodeStrict1808(t, w.Body.Bytes(), &r)
		if r.Code != "not_ready" {
			t.Errorf("%s: %s: code %q, want not_ready", step, u, r.Code)
		}
	}
}

func wantTaken1808(t *testing.T, e *env1808, step string, urls []string) {
	t.Helper()
	for _, u := range urls {
		if w := e.get(t, u); w.Code != 200 {
			t.Errorf("%s: %s: %d, want 200: %.200s", step, u, w.Code, w.Body.String())
		}
	}
	if s := checkStatus1808(t, e, urls[0]); s != "taken" {
		t.Errorf("%s: 3A01 %s, want taken (the archived repeater)", step, s)
	}
}

func archiveRows1808() []row1808 {
	return append(baseRows1808(), row1808{pk: key1808("3A01", "1"), name: "archived-5d", role: "repeater",
		lat: 56.05, lon: 10.0, seen: time.Now().Add(-5 * 24 * time.Hour), inactive: true})
}

// A failed cold read of the archive: 503 on both endpoints, nothing
// cached, then the next good read answers and caches as usual.
func TestPrefixArchiveColdReadFails1808(t *testing.T) {
	e := newEnv1808(t, nil, archiveRows1808(), nil)
	key := key1808("3A01", "1")
	urls := prefixURLs1808(key)
	// The cold state: the first read failed (the table is unreadable), so
	// there is no snapshot at all.
	mustExec1808(t, e, "ALTER TABLE inactive_nodes RENAME TO inactive_nodes_gone")
	e.srv.store.prop.inactive.Store(nil)
	archiveRefresh1808(t, e)
	if e.srv.store.prop.inactive.Load() != nil {
		t.Fatal("precondition: a failed read published a snapshot")
	}
	wantNotReady1808(t, e, "failed cold read", urls)
	if e.srv.prefix.ix != nil || e.srv.prefix.gen != 0 || e.srv.prefix.cache.len() != 0 {
		t.Fatalf("the active-only index was cached: ix %v gen %d answers %d", e.srv.prefix.ix != nil, e.srv.prefix.gen, e.srv.prefix.cache.len())
	}
	// Still failing: still 503.
	archiveRefresh1808(t, e)
	wantNotReady1808(t, e, "second failed read", urls)

	// Recovery after the next good read.
	mustExec1808(t, e, "ALTER TABLE inactive_nodes_gone RENAME TO inactive_nodes")
	archiveRefresh1808(t, e)
	wantTaken1808(t, e, "after the good read", urls)
	if e.srv.prefix.ix == nil || e.srv.prefix.gen == 0 {
		t.Fatal("the index over the good read was not cached")
	}
}

// A snapshot that was good and then became too old (every refresh since
// failed) is no usable archive either, even with its index cached: the
// check comes before the cache.
func TestPrefixArchiveTooOld1808(t *testing.T) {
	e := newEnv1808(t, nil, archiveRows1808(), nil)
	urls := prefixURLs1808(key1808("3A01", "1"))
	wantTaken1808(t, e, "fresh", urls)
	gen := e.srv.prefix.gen

	// Refreshes fail from now on; within the usable age the last good
	// snapshot still answers.
	mustExec1808(t, e, "ALTER TABLE inactive_nodes RENAME TO inactive_nodes_gone")
	archiveRefresh1808(t, e)
	if e.srv.store.prop.inactive.Load() == nil {
		t.Fatal("precondition: a usable snapshot was dropped on one failure")
	}
	wantTaken1808(t, e, "one failed refresh", urls)

	// The same snapshot, now as old as the usable limit (nodeDays).
	ix := e.srv.store.prop
	old := *ix.inactive.Load()
	old.readAt = time.Now().Add(-time.Duration(e.cfg.NodeDaysOrDefault()) * 24 * time.Hour)
	ix.inactive.Store(&old)
	wantNotReady1808(t, e, "too old", urls)
	// The pointer stays when nothing refreshes: the warm index must not
	// answer either.
	e.srv.prefix.mu.Lock()
	e.srv.prefix.ixKey.inactive = &old
	e.srv.prefix.mu.Unlock()
	wantNotReady1808(t, e, "too old, warm index", urls)

	mustExec1808(t, e, "ALTER TABLE inactive_nodes_gone RENAME TO inactive_nodes")
	archiveRefresh1808(t, e)
	wantTaken1808(t, e, "recovered", urls)
	if e.srv.prefix.gen == gen {
		t.Error("recovery answered from the old index")
	}
}

// Keys active at the last good read that are now in neither list (they
// moved to the archive while every refresh failed) still block, unnamed,
// until the next good read names them.
func TestPrefixArchiveMovedSinceRead1808(t *testing.T) {
	k := key1808("3C01", "1")
	rows := append(baseRows1808(), row1808{pk: k, name: "moving", role: "repeater", lat: 56.05, lon: 10.0, seen: time.Now().Add(-6 * 24 * time.Hour)})
	e := newEnv1808(t, nil, rows, nil)
	u := "/api/prefix/check?prefix=3C01&at=56,10"
	if s := checkStatus1808(t, e, u); s != "taken" {
		t.Fatalf("active: %s", s)
	}
	mustExec1808(t, e, "ALTER TABLE inactive_nodes RENAME TO inactive_nodes_gone")
	archiveRefresh1808(t, e) // fails; the good snapshot stays
	// The ingestor moves it to the archive; the node list no longer has it.
	mustExec1808(t, e, "INSERT INTO inactive_nodes_gone (public_key,name,role,lat,lon,last_seen) SELECT public_key,name,role,lat,lon,last_seen FROM nodes WHERE public_key=?", k)
	mustExec1808(t, e, "DELETE FROM nodes WHERE public_key=?", k)
	e.srv.store.InvalidateNodeCache()
	var r PrefixCheckResponse
	decodeStrict1808(t, e.get(t, u).Body.Bytes(), &r)
	res := r.Results[0]
	if res.Status != "not_judged" || len(res.InReach)+len(res.Outside)+len(res.NotJudged) != 0 {
		t.Fatalf("moved since the last read: %+v, want not_judged, nobody named", res)
	}
	mustExec1808(t, e, "ALTER TABLE inactive_nodes_gone RENAME TO inactive_nodes")
	archiveRefresh1808(t, e)
	decodeStrict1808(t, e.get(t, u).Body.Bytes(), &r)
	if res := r.Results[0]; res.Status != "taken" || len(res.InReach) != 1 || res.InReach[0].Name != "moving" {
		t.Fatalf("after the good read: %+v, want taken by the archived row", res)
	}
}

// inactiveDays 0 needs no archive; a legacy database without the table is
// valid (an empty archive).
func TestPrefixArchiveNotNeeded1808(t *testing.T) {
	cfg := &Config{Port: 3000, PrefixAPI: &PrefixAPIConfig{Enabled: true, DefaultReachKm: 50, InactiveDays: 0, MaxCount: 10}}
	e := newEnv1808(t, cfg, archiveRows1808(), nil)
	e.srv.store.prop.inactive.Store(nil)
	for _, u := range prefixURLs1808(key1808("3A01", "1")) {
		if w := e.get(t, u); w.Code != 200 {
			t.Errorf("inactiveDays 0, no archive: %s %d", u, w.Code)
		}
	}

	e = newEnv1808(t, nil, baseRows1808(), nil)
	mustExec1808(t, e, "DROP TABLE inactive_nodes")
	ix := e.srv.store.prop
	ix.inactiveMu.Lock()
	ix.inactiveTableSeen = false
	ix.inactiveMu.Unlock()
	ix.inactive.Store(nil)
	archiveRefresh1808(t, e)
	if p := ix.inactive.Load(); p == nil {
		t.Fatal("legacy database: no snapshot")
	}
	for _, u := range prefixURLs1808(key1808("3A01", "1")) {
		if w := e.get(t, u); w.Code != 200 {
			t.Errorf("legacy database: %s %d", u, w.Code)
		}
	}
	if s := checkStatus1808(t, e, "/api/prefix/check?prefix=3A01&at=56,10"); s != "free" {
		t.Errorf("legacy database: 3A01 %s, want free", s)
	}
}

func checkResult1808(t *testing.T, e *env1808, u string) (PrefixCheckResult, PrefixCounts) {
	t.Helper()
	w := e.get(t, u)
	if w.Code != 200 {
		t.Fatalf("%s: %d %.200s", u, w.Code, w.Body.String())
	}
	var r PrefixCheckResponse
	decodeStrict1808(t, w.Body.Bytes(), &r)
	return r.Results[0], r.Counts
}

// A row whose coordinate cannot be read keeps its key and role: a
// repeater blocks like one without a position (not_judged, named), active
// and archived; another role does not block; NULL coordinates as before.
// The propagation code's view of such rows is unchanged (key only).
func TestPrefixUnreadableCoordinate1808(t *testing.T) {
	day := 24 * time.Hour
	act, arc := key1808("3E01", "1"), key1808("3F01", "1")
	rows := append(baseRows1808(),
		row1808{pk: act, name: "bad-active", role: "repeater", lat: "56,05", lon: 10.0, seen: time.Now()},
		row1808{pk: arc, name: "bad-archived", role: "repeater", lat: 56.05, lon: "ten", seen: time.Now().Add(-2 * day), inactive: true},
		row1808{pk: key1808("3B02", "1"), name: "bad-companion", role: "companion", lat: "x", lon: "y", seen: time.Now()},
		row1808{pk: key1808("3B03", "1"), name: "bad-archived-companion", role: "companion", lat: "x", lon: "y", seen: time.Now(), inactive: true},
		row1808{pk: key1808("3B04", "1"), name: "bad-archived-old", role: "repeater", lat: "x", lon: "y", seen: time.Now().Add(-90 * day), inactive: true},
		row1808{pk: key1808("3D01", "1"), name: "null-archived", role: "repeater", seen: time.Now().Add(-2 * day), inactive: true},
		row1808{pk: key1808("3D02", "1"), name: "null-active", role: "repeater", seen: time.Now()},
	)
	e := newEnv1808(t, nil, rows, nil)
	for _, c := range []struct {
		prefix, status, name string
	}{
		{"3E01", "not_judged", "bad-active"},
		{"3F01", "not_judged", "bad-archived"},
		{"3D01", "not_judged", "null-archived"},
		{"3D02", "not_judged", "null-active"},
		{"3B02", "free", ""},
		{"3B03", "free", ""},
		{"3B04", "free", ""}, // archived longer ago than inactiveDays
	} {
		res, _ := checkResult1808(t, e, "/api/prefix/check?prefix="+c.prefix+"&at=56,10")
		if res.Status != c.status {
			t.Errorf("%s: %s, want %s", c.prefix, res.Status, c.status)
			continue
		}
		if c.name != "" && (len(res.NotJudged) != 1 || res.NotJudged[0].Name != c.name || res.NotJudged[0].Km != nil || res.NotJudged[0].Why != "no_position") {
			t.Errorf("%s: not judged %+v, want %s without a distance", c.prefix, res.NotJudged, c.name)
		}
	}
	// Its own key: left out of its holders, as any other.
	w := e.get(t, "/api/prefix/check?key="+act+"&at=56,10")
	var r PrefixCheckResponse
	decodeStrict1808(t, w.Body.Bytes(), &r)
	if r.Results[1].Status != "free" {
		t.Errorf("key= its own key: %+v", r.Results[1])
	}

	// The propagation code sees what it saw before: the key only.
	_, pm, _ := e.srv.store.getCachedNodesAndPMOK()
	found := false
	for _, n := range pm.propRoster {
		if n.PublicKey == act {
			found = true
			if n.Role != "" || n.Name != "" || n.HasGPS || !n.LastSeen.IsZero() {
				t.Errorf("propagation roster row changed: %+v", n)
			}
		}
	}
	if !found {
		t.Error("propagation roster lost the key")
	}
	found = false
	for _, n := range e.srv.store.prop.inactive.Load().nodes {
		if n.PublicKey == arc {
			found = true
			if n.Role != "" || n.Name != "" || n.HasGPS || !n.LastSeen.IsZero() {
				t.Errorf("propagation archive row changed: %+v", n)
			}
		}
	}
	if !found {
		t.Error("propagation archive lost the key")
	}

	// Hidden: it still blocks, never named.
	e.cfg.SetNodeBlacklist([]string{act, arc})
	for _, p := range []string{"3E01", "3F01"} {
		res, _ := checkResult1808(t, e, "/api/prefix/check?prefix="+p+"&at=56,10")
		if res.Status != "not_judged" || len(res.InReach)+len(res.Outside)+len(res.NotJudged) != 0 {
			t.Errorf("hidden %s: %+v, want not_judged, nobody named", p, res)
		}
	}
}

// A role that cannot be read blocks without naming a holder.
func TestPrefixUnreadableRole1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	// A table whose role column has no type keeps an integer as one.
	mustExec1808(t, e, "DROP TABLE inactive_nodes")
	mustExec1808(t, e, "CREATE TABLE inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role, lat REAL, lon REAL, last_seen TEXT)")
	mustExec1808(t, e, "INSERT INTO inactive_nodes VALUES (?, 'odd', 7, 'x', 10.0, ?)", key1808("3E02", "1"), time.Now().Add(-24*time.Hour).UTC().Format(time.RFC3339))
	archiveRefresh1808(t, e)
	res, counts := checkResult1808(t, e, "/api/prefix/check?prefix=3E02&at=56,10")
	if res.Status != "not_judged" || len(res.InReach)+len(res.Outside)+len(res.NotJudged) != 0 {
		t.Fatalf("unreadable role: %+v, want not_judged, nobody named", res)
	}
	if counts.NotJudged == 0 {
		t.Errorf("unreadable role: counts %+v, want it counted as not judged", counts)
	}
	if w := e.get(t, "/api/prefix/suggest?near="+key1808("3E02", "1")); w.Code != 404 {
		t.Errorf("near= an unreadable role: %d, want 404", w.Code)
	}
}
