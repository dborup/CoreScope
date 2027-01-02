package main

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/mbcapqueue"
)

// #2097: a Hash Sizes request with a region, an area/DAGI scope or a time
// window must not publish its result to the shared capability index
// (mbCapSnapshot / mbCapIndex, read by node detail and the node list) or to
// the snapshot file the ingestor persists. Its multiByteCapability is the
// whole network's, taken from the result that is already there.

var (
	pk2097Old   = pkDagi("3") // Kbh K, kommune 0101: 2-byte advert 8 days ago
	pk2097Fresh = pkDagi("2") // Aarhus N, kommune 0751: 2-byte advert 10 min ago
	pk2097Late  = pkDagi("5") // Odense, kommune 0461: 2-byte advert after the load
)

// seed2097 is the DAGI seed plus the two 2-byte adverts. Kbh K's is older
// than the 7-day advert window of GetNodeHashSizeInfo, so only its badge
// (the last-known snapshot) makes it an adopter, and it is confirmed only
// when the adopters are the whole network's.
func seed2097(now time.Time) func(*testing.T, *DB) {
	return func(t *testing.T, db *DB) {
		t.Helper()
		seedDagiRows(t, db, now)
		// 0x11: flood ADVERT. Path byte 0x41: 2-byte hashes, one hop F0F0
		// (no node's prefix, so no path evidence for anyone).
		dagiSeedFrame(t, db, 100, "1141F0F000", `["F0F0"]`,
			fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":"Kbh K"}`, pk2097Old), PayloadADVERT, pk2097Old, 2, now.Add(-8*24*time.Hour))
		dagiSeedFrame(t, db, 101, "1141F0F000", `["F0F0"]`,
			fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":"Aarhus N"}`, pk2097Fresh), PayloadADVERT, pk2097Fresh, 2, now.Add(-10*time.Minute))
	}
}

// newServer2097 is the DAGI test server over seed2097, its database given a
// path so the capability snapshot file is written (in a temp dir), with the
// last-known snapshot loaded as the server does at start-up.
func newServer2097(t *testing.T, now time.Time) (*Server, *mux.Router) {
	t.Helper()
	srv, router := newDagiServerSeeded(t, dagiSeedConfig(), "memory", seed2097(now))
	srv.store.db.path = filepath.Join(t.TempDir(), "meshcore.db")
	srv.store.refreshLastKnownAdverts()
	return srv, router
}

// hashSizes2097 is the served multiByteCapability and multiByteNodes.
type hashSizes2097 struct {
	MultiByteCapability []MultiByteCapEntry      `json:"multiByteCapability"`
	MultiByteNodes      []map[string]interface{} `json:"multiByteNodes"`
}

func (r hashSizes2097) status(pk string) string {
	for _, e := range r.MultiByteCapability {
		if e.PublicKey == pk {
			return e.Status
		}
	}
	return ""
}

func (r hashSizes2097) adopter(pk string) bool { return r.row(pk) != nil }

// row is pk's multiByteNodes row, nil when it is none.
func (r hashSizes2097) row(pk string) map[string]interface{} {
	for _, n := range r.MultiByteNodes {
		if n["pubkey"] == pk {
			return n
		}
	}
	return nil
}

// shared2097 is everything another reader sees: the index, node detail for
// the three nodes and the snapshot file (nil when there is none).
type shared2097 struct {
	index  map[string]MultiByteCapEntry
	detail map[string]string
	file   []byte
}

func sharedState2097(t *testing.T, srv *Server, get func(string, interface{})) shared2097 {
	t.Helper()
	s := srv.store
	s.cacheMu.RLock()
	idx := make(map[string]MultiByteCapEntry, len(s.mbCapIndex))
	for k, v := range s.mbCapIndex {
		idx[k] = v
	}
	s.cacheMu.RUnlock()
	detail := map[string]string{}
	for _, pk := range []string{pk2097Old, pk2097Fresh, pk2097Late} {
		detail[pk] = nodeDetailStatus2097(get, pk)
	}
	b, err := os.ReadFile(mbcapqueue.SnapshotPath(s.db.path))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	return shared2097{index: idx, detail: detail, file: b}
}

// nodeDetailStatus2097 is multi_byte_status in GET /api/nodes/{pk}.
func nodeDetailStatus2097(get func(string, interface{}), pk string) string {
	var resp struct {
		Node map[string]interface{} `json:"node"`
	}
	get("/api/nodes/"+pk, &resp)
	st, _ := resp.Node["multi_byte_status"].(string)
	return st
}

func snapshotStatus2097(t *testing.T, srv *Server, pk string) string {
	t.Helper()
	snap, err := mbcapqueue.ReadSnapshot(srv.store.db.path)
	if err != nil {
		t.Fatalf("snapshot file: %v", err)
	}
	for _, e := range snap.Entries {
		if e.PublicKey == pk {
			return e.Status
		}
	}
	return ""
}

// scopes2097 are the scoped requests of the issue, plus a region alone.
var scopes2097 = []string{
	"kommune=0751",
	"region=AAR&kommune=0751",
	"region=CPH",
	"area=AARC",
	"window=24h",
	"region=AAR&window=1h",
}

// TestHashSizesScopedRequestLeavesSharedCapability2097: after the global
// result is there, no scoped request changes the index, node detail or the
// snapshot file (not even rewriting it), and each still reports the whole
// network's capability for its own list while that list stays scoped.
func TestHashSizesScopedRequestLeavesSharedCapability2097(t *testing.T) {
	srv, router := newServer2097(t, time.Now().UTC().Truncate(time.Second))
	get := func(path string, out interface{}) { t.Helper(); dagiGetJSON(t, router, path, out) }

	var global hashSizes2097
	get("/api/analytics/hash-sizes", &global)
	if global.status(pk2097Old) != "confirmed" || global.status(pk2097Fresh) != "confirmed" {
		t.Fatalf("fixture: global statuses old=%q fresh=%q, want confirmed", global.status(pk2097Old), global.status(pk2097Fresh))
	}
	before := sharedState2097(t, srv, get)
	if before.index[pk2097Old].Status != "confirmed" || before.detail[pk2097Old] != "confirmed" || before.file == nil {
		t.Fatalf("fixture: index %q, detail %q, file %d bytes", before.index[pk2097Old].Status, before.detail[pk2097Old], len(before.file))
	}

	// A request without any scope, then every scoped one.
	for _, q := range append([]string{""}, scopes2097...) {
		if err := os.Remove(mbcapqueue.SnapshotPath(srv.store.db.path)); err != nil {
			t.Fatal(err)
		}
		var got hashSizes2097
		get("/api/analytics/hash-sizes?"+q, &got)
		if st := got.status(pk2097Old); st != "confirmed" {
			t.Errorf("%q: Kbh K's served status %q, want confirmed from the whole network's evidence (#1049)", q, st)
		}
		if st := got.status(pk2097Fresh); st != "confirmed" {
			t.Errorf("%q: Aarhus N's served status %q, want confirmed", q, st)
		}
		if _, err := os.Stat(mbcapqueue.SnapshotPath(srv.store.db.path)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%q: the request wrote the snapshot file (err %v)", q, err)
		}
		if err := os.WriteFile(mbcapqueue.SnapshotPath(srv.store.db.path), before.file, 0o644); err != nil {
			t.Fatal(err)
		}
		after := sharedState2097(t, srv, get)
		if len(after.index) != len(before.index) {
			t.Errorf("%q: index has %d entries, had %d", q, len(after.index), len(before.index))
		}
		for pk, e := range before.index {
			if after.index[pk] != e {
				t.Errorf("%q: index entry %.8s changed: %+v → %+v", q, pk, e, after.index[pk])
			}
		}
		for pk, st := range before.detail {
			if after.detail[pk] != st {
				t.Errorf("%q: node detail %.8s multi_byte_status %q → %q", q, pk, st, after.detail[pk])
			}
		}
	}

	// The lists themselves stay scoped.
	var kommune hashSizes2097
	get("/api/analytics/hash-sizes?kommune=0751", &kommune)
	if kommune.adopter(pk2097Old) || !kommune.adopter(pk2097Fresh) {
		t.Errorf("kommune=0751 adopters: Kbh K %v (want false), Aarhus N %v (want true)", kommune.adopter(pk2097Old), kommune.adopter(pk2097Fresh))
	}
	var area hashSizes2097
	get("/api/analytics/hash-sizes?area=AARC", &area)
	if area.adopter(pk2097Old) || area.adopter(pk2097Fresh) {
		t.Errorf("area=AARC adopters: Kbh K %v, Aarhus N %v, want neither", area.adopter(pk2097Old), area.adopter(pk2097Fresh))
	}
}

// TestHashSizesScopedReusesRecomputerCapability2097: with the recomputer's
// snapshot there, a scoped request serves that snapshot's capability list
// itself (no pass of its own), and only a recomputer pass moves the shared
// index. The control: a fresh 2-byte advert ingested after the load shows
// up in the index after the next global pass, not after a scoped request.
func TestHashSizesScopedReusesRecomputerCapability2097(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	srv, router := newServer2097(t, now)
	s := srv.store
	get := func(path string, out interface{}) { t.Helper(); dagiGetJSON(t, router, path, out) }

	rc := newAnalyticsRecomputer("hash-sizes", time.Hour, func() interface{} {
		return s.computeAnalyticsHashSizesWithCapability("", "", TimeWindow{})
	})
	s.analyticsRecomputerMu.Lock()
	s.recompHashSizes = rc
	s.analyticsRecomputerMu.Unlock()
	rc.Start()
	t.Cleanup(rc.Stop)

	snapCaps := func() []MultiByteCapEntry {
		return rc.Peek().(map[string]interface{})["multiByteCapability"].([]MultiByteCapEntry)
	}
	for _, q := range scopes2097 {
		area, _ := url.ParseQuery(q)
		region := area.Get("region")
		scope := area.Get("area")
		if k := area.Get("kommune"); k != "" {
			scope = nodeScopeKey("", dagiSelection{k})
		}
		w := TimeWindow{}
		if area.Get("window") != "" {
			w.Since = now.Add(-time.Hour).Format(time.RFC3339)
		}
		res := s.GetAnalyticsHashSizes(region, scope, w)
		caps, _ := res["multiByteCapability"].([]MultiByteCapEntry)
		want := snapCaps()
		if len(caps) == 0 || len(caps) != len(want) || &caps[0] != &want[0] {
			t.Errorf("%q: multiByteCapability is not the recomputer snapshot's list (len %d vs %d)", q, len(caps), len(want))
		}
	}

	// Control: a fresh 2-byte advert for Odense, ingested after the load.
	dagiSeedFrame(t, s.db, 200, "1141F0F000", `["F0F0"]`,
		fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":"Odense"}`, pk2097Late), PayloadADVERT, pk2097Late, 1, now.Add(-time.Minute))
	if _, n := s.IngestNewFromDB(0, 1000); n == 0 {
		t.Fatal("control advert not ingested")
	}
	s.invalidateCachesFor(cacheInvalidation{eviction: true})
	s.hashSizeInfoMu.Lock()
	s.hashSizeInfoCache = nil
	s.hashSizeInfoMu.Unlock()
	if e, _ := s.GetMultibyteCapFor(pk2097Late); e == nil || e.Status != "unknown" {
		t.Fatalf("fixture: Odense in the index before the advert counts: %+v", e)
	}
	var scoped hashSizes2097
	get("/api/analytics/hash-sizes?kommune=0461", &scoped)
	if !scoped.adopter(pk2097Late) {
		t.Errorf("kommune=0461 adopters miss Odense's fresh advert")
	}
	if st := scoped.status(pk2097Late); st != "confirmed" {
		t.Errorf("kommune=0461 serves its adopter Odense as %q, want confirmed (review F1)", st)
	}
	if e, _ := s.GetMultibyteCapFor(pk2097Late); e == nil || e.Status != "unknown" {
		t.Errorf("a scoped request moved Odense in the shared index: %+v", e)
	}
	rc.RecomputeNow()
	if e, _ := s.GetMultibyteCapFor(pk2097Late); e == nil || e.Status != "confirmed" {
		t.Errorf("the global pass did not confirm Odense in the index: %+v", e)
	}
	if st := snapshotStatus2097(t, srv, pk2097Late); st != "confirmed" {
		t.Errorf("snapshot file after the global pass: Odense %q, want confirmed", st)
	}
	if st := nodeDetailStatus2097(get, pk2097Late); st != "confirmed" {
		t.Errorf("node detail after the global pass: Odense %q, want confirmed", st)
	}
}

// TestHashSizesScopedFirstRequest2097: the first request is scoped and no
// global pass has run. It reports the whole network's capability, and all
// the shared index and the snapshot file get is the whole network's result.
// Two scoped requests at once (run it with -race) change nothing of that.
func TestHashSizesScopedFirstRequest2097(t *testing.T) {
	for _, q := range scopes2097 {
		t.Run(q, func(t *testing.T) {
			srv, router := newServer2097(t, time.Now().UTC().Truncate(time.Second))
			var got hashSizes2097
			dagiGetJSON(t, router, "/api/analytics/hash-sizes?"+q, &got)
			if st := got.status(pk2097Old); st != "confirmed" {
				t.Errorf("served Kbh K %q, want confirmed", st)
			}
			if e, _ := srv.store.GetMultibyteCapFor(pk2097Old); e == nil || e.Status != "confirmed" {
				t.Errorf("shared index Kbh K %+v, want confirmed", e)
			}
			if st := snapshotStatus2097(t, srv, pk2097Old); st != "confirmed" {
				t.Errorf("snapshot file Kbh K %q, want confirmed", st)
			}
		})
	}
	t.Run("concurrent", func(t *testing.T) {
		srv, router := newServer2097(t, time.Now().UTC().Truncate(time.Second))
		var wg sync.WaitGroup
		for _, q := range append([]string{"", ""}, scopes2097...) {
			wg.Add(1)
			go func(q string) {
				defer wg.Done()
				w := dagiGet(t, router, "/api/analytics/hash-sizes?"+q)
				if w.Code != 200 {
					t.Errorf("%q: %d", q, w.Code)
				}
			}(q)
		}
		wg.Wait()
		for _, pk := range []string{pk2097Old, pk2097Fresh} {
			if e, _ := srv.store.GetMultibyteCapFor(pk); e == nil || e.Status != "confirmed" {
				t.Errorf("shared index %.8s %+v, want confirmed", pk, e)
			}
			if st := snapshotStatus2097(t, srv, pk); st != "confirmed" {
				t.Errorf("snapshot file %.8s %q, want confirmed", pk, st)
			}
		}
	})
}

// BenchmarkHashSizesScopedRequest2097 is one scoped Hash Sizes cache miss on
// the #1788 synthetic store (2,000 nodes, 100,000 packets) with the
// recomputer's snapshot in place, as in production. region was a scoped
// pass plus a full global pass plus a capability pass; window (the branch
// area and DAGI scopes also took) was a scoped pass plus a capability pass
// and a snapshot-file write. Both are now a scoped pass only.
func BenchmarkHashSizesScopedRequest2097(b *testing.B) {
	s := hashSizes1788World(b)
	s.db.path = filepath.Join(b.TempDir(), "meshcore.db")
	rc := newAnalyticsRecomputer("hash-sizes", time.Hour, func() interface{} {
		return s.computeAnalyticsHashSizesWithCapability("", "", TimeWindow{})
	})
	s.analyticsRecomputerMu.Lock()
	s.recompHashSizes = rc
	s.analyticsRecomputerMu.Unlock()
	rc.Start()
	b.Cleanup(rc.Stop)
	window := TimeWindow{Since: time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)}
	for _, c := range []struct {
		name   string
		region string
		w      TimeWindow
	}{{"region", "AAR", TimeWindow{}}, {"window", "", window}} {
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				_ = s.computeAnalyticsHashSizesWithCapability(c.region, "", c.w)
			}
		})
	}
}

// TestHashSizesScopedAnswerConfirmsOwnAdopters2097 (review F1): a scoped
// answer borrows the last global pass's capability list, but it must not
// list a node as a 2-byte adopter in multiByteNodes and call it anything
// but confirmed in its own multiByteCapability. After a fresh 2-byte advert
// and before the next global pass, every scope serves the node as confirmed
// by the rule of computeMultiByteCapability (an adopter with hash size >= 2
// is confirmed, evidence advert), also a node the global list does not hold
// yet. The recomputer's list and the shared index stay as they were.
func TestHashSizesScopedAnswerConfirmsOwnAdopters2097(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	srv, router := newServer2097(t, now)
	s := srv.store
	get := func(path string, out interface{}) { t.Helper(); dagiGetJSON(t, router, path, out) }

	rc := newAnalyticsRecomputer("hash-sizes", time.Hour, func() interface{} {
		return s.computeAnalyticsHashSizesWithCapability("", "", TimeWindow{})
	})
	s.analyticsRecomputerMu.Lock()
	s.recompHashSizes = rc
	s.analyticsRecomputerMu.Unlock()
	rc.Start()
	t.Cleanup(rc.Stop)

	snapCaps := func() []MultiByteCapEntry {
		return rc.Peek().(map[string]interface{})["multiByteCapability"].([]MultiByteCapEntry)
	}
	pkOld := pkDagi("1") // Aarhus C: in the global list, unknown (its seed advert declares no size)
	pkNew := pkDagi("d") // Aarhus Havn: no node row at the global pass, so not in its list
	shared := snapCaps()
	sharedCopy := append([]MultiByteCapEntry(nil), shared...)
	var inList bool
	for _, e := range shared {
		if e.PublicKey == pkNew {
			inList = true
		}
		if e.PublicKey == pkOld && e.Status != "unknown" {
			t.Fatalf("fixture: Aarhus C in the global list: %+v, want unknown", e)
		}
	}
	if inList {
		t.Fatal("fixture: Aarhus Havn is in the global list already")
	}
	var unscoped hashSizes2097 // the global list as served (hidden nodes left out)
	get("/api/analytics/hash-sizes", &unscoped)

	// Fresh 2-byte adverts, heard by the AAR observer, after the global
	// pass: Aarhus C, and Aarhus Havn, a new node inside the AARC box and
	// kommune 0751.
	if _, err := s.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, 'Aarhus Havn', 'repeater', 56.155, 10.21, ?, ?)`,
		pkNew, now.Add(-time.Minute).Format(time.RFC3339), now.Add(-time.Minute).Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	for i, n := range []struct{ pk, name string }{{pkOld, "Aarhus C"}, {pkNew, "Aarhus Havn"}} {
		dagiSeedFrame(t, s.db, 300+i, "1141F0F000", `["F0F0"]`,
			fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":%q}`, n.pk, n.name), PayloadADVERT, n.pk, 1, now.Add(-time.Minute))
	}
	if _, n := s.IngestNewFromDB(0, 1000); n == 0 {
		t.Fatal("fresh adverts not ingested")
	}
	s.invalidateCachesFor(cacheInvalidation{eviction: true})
	s.hashSizeInfoMu.Lock()
	s.hashSizeInfoCache = nil
	s.hashSizeInfoMu.Unlock()

	// The kommune scope reads the DAGI membership of the node snapshot,
	// which holds the new node only after its next refresh.
	for _, c := range []struct {
		q       string
		withNew bool
	}{{"kommune=0751", false}, {"region=AAR", true}, {"area=AARC", true}, {"window=24h", true}} {
		q := c.q
		var got hashSizes2097
		get("/api/analytics/hash-sizes?"+q, &got)
		if !got.adopter(pkOld) || got.adopter(pkNew) != c.withNew {
			t.Errorf("%s: adopters Aarhus C %v (want true), Aarhus Havn %v (want %v)", q, got.adopter(pkOld), got.adopter(pkNew), c.withNew)
		}
		// Every adopter of the answer is confirmed in the same answer.
		for _, n := range got.MultiByteNodes {
			pk, _ := n["pubkey"].(string)
			if st := got.status(pk); st != "confirmed" {
				t.Errorf("%s: adopter %.8s served as %q, want confirmed", q, pk, st)
			}
		}
		for _, e := range got.MultiByteCapability {
			if (e.PublicKey == pkOld || e.PublicKey == pkNew) && (e.Evidence != "advert" || e.MaxHashSize != 2) {
				t.Errorf("%s: %.8s served %+v, want evidence advert, maxHashSize 2", q, e.PublicKey, e)
			}
			if e.PublicKey == pkNew && (e.Name != "Aarhus Havn" || e.Role != got.row(pkNew)["role"]) {
				t.Errorf("%s: the new node served %+v, want the name and role of its multiByteNodes row %v", q, e, got.row(pkNew))
			}
		}
		// In the order of computeMultiByteCapability: confirmed, suspected, unknown.
		rank := map[string]int{"confirmed": 0, "suspected": 1, "unknown": 2}
		for i := 1; i < len(got.MultiByteCapability); i++ {
			if a, b := got.MultiByteCapability[i-1], got.MultiByteCapability[i]; rank[a.Status] > rank[b.Status] {
				t.Errorf("%s: capability entry %d (%s) after %d (%s), want confirmed first", q, i, b.Status, i-1, a.Status)
				break
			}
		}
		want := len(unscoped.MultiByteCapability)
		if c.withNew {
			want++
		}
		if len(got.MultiByteCapability) != want {
			t.Errorf("%s: %d capability entries, want %d: the global list's %d, plus the new node when it is an adopter", q, len(got.MultiByteCapability), want, len(unscoped.MultiByteCapability))
		}
	}

	// The shared list, the index and node detail are untouched.
	if now := snapCaps(); len(now) != len(sharedCopy) || &now[0] != &shared[0] {
		t.Errorf("the recomputer's list was replaced")
	}
	for i := range sharedCopy {
		if shared[i] != sharedCopy[i] {
			t.Errorf("the recomputer's list was modified at %d: %+v → %+v", i, sharedCopy[i], shared[i])
		}
	}
	if e, _ := s.GetMultibyteCapFor(pkOld); e == nil || e.Status != "unknown" {
		t.Errorf("a scoped request moved Aarhus C in the shared index: %+v", e)
	}
	if e, ok := s.GetMultibyteCapFor(pkNew); ok {
		t.Errorf("a scoped request added Aarhus Havn to the shared index: %+v", e)
	}
	if st := nodeDetailStatus2097(get, pkOld); st != "unknown" {
		t.Errorf("node detail Aarhus C %q after scoped requests, want unknown until the global pass", st)
	}
	rc.RecomputeNow()
	for _, pk := range []string{pkOld, pkNew} {
		if e, _ := s.GetMultibyteCapFor(pk); e == nil || e.Status != "confirmed" {
			t.Errorf("the global pass did not confirm %.8s in the index: %+v", pk, e)
		}
	}
}
