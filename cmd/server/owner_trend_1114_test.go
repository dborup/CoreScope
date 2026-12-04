package main

// #1114 M4 — the owner trends: the reconstruction from the link rows on the
// M1 fixture, the hand-off to the daily snapshots (#1114 M4b), the public
// and admin field split, the parity of the ingestor's shared rules
// (ownertrend) with the server's, the read-only invariant for the snapshot
// table, the indexed bounded read, and the cache.

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dbschema"
)

const ownerTrendPath1114 = "/api/analytics/owners/trend"

func (o *owners1114) trend() (OwnerTrendResponse, string) {
	o.t.Helper()
	w := o.get(ownerTrendPath1114)
	if w.Code != http.StatusOK {
		o.t.Fatalf("%s: %d %s", ownerTrendPath1114, w.Code, w.Body)
	}
	var resp OwnerTrendResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		o.t.Fatal(err)
	}
	return resp, w.Body.String()
}

// trendDayKey is the day that ends daysBack midnights before today: 1 is
// yesterday.
func trendDayKey(daysBack int) string {
	return ownertrend.DayKey(ownertrend.DayStart(time.Now().UnixMilli()) - int64(daysBack)*ownertrend.DayMs)
}

func trendPoint(t *testing.T, pts []OwnerTrendPoint, day string) OwnerTrendPoint {
	t.Helper()
	for _, p := range pts {
		if p.Day == day {
			return p
		}
	}
	t.Fatalf("no point for %s", day)
	return OwnerTrendPoint{}
}

// snapshot1114 writes a snapshot row as the ingestor would, every count
// base+index of its column.
func (o *owners1114) snapshot(day string, base int) {
	o.t.Helper()
	if err := dbschema.EnsureOwnerSnapshots(o.srv.db.conn); err != nil {
		o.t.Fatal(err)
	}
	cols := append([]string{"day", "taken_at"}, dbschema.OwnerSnapshotColumns...)
	args := []any{day, int64(1)}
	for i := range dbschema.OwnerSnapshotColumns {
		args = append(args, base+i)
	}
	mustExec(o.t, o.srv.db, `INSERT INTO owner_daily_snapshots (`+strings.Join(cols, ", ")+`) VALUES (?`+strings.Repeat(", ?", len(cols)-1)+`)`, args...)
}

// Without a snapshot table every day of the last 180 is rebuilt from the
// link rows, hand-checked on the M1 fixture.
func TestOwnerTrend1114_ReconstructionOnFixture(t *testing.T) {
	o := ownersFixture1114(t)
	got, _ := o.trend()
	if !got.Enabled || got.ReconstructDays != 180 || got.MaxDays != 730 {
		t.Fatalf("header %+v", got)
	}
	if len(got.Points) != 180 || got.Points[0].Day != trendDayKey(180) || got.Points[179].Day != trendDayKey(1) {
		t.Fatalf("%d points, %s … %s", len(got.Points), got.Points[0].Day, got.Points[len(got.Points)-1].Day)
	}
	for i, p := range got.Points {
		if p.Source != OwnerTrendReconstructed || p.Coverage != nil || p.PublicOwners != nil || p.PublicLinks != nil {
			t.Fatalf("point %d: %+v", i, p)
		}
		if i > 0 && got.Points[i-1].Day >= p.Day {
			t.Fatalf("not oldest first at %d", i)
		}
	}
	// Yesterday: the active visible links, as M1's totals count them.
	m1, _ := o.owners("")
	y := trendPoint(t, got.Points, trendDayKey(1))
	if y.Links != m1.Totals.Links || y.Owners != m1.Totals.Owners || y.LinkedNodes != m1.Totals.LinkedNodes ||
		y.VerifiedLinks != m1.Tiers.VerifiedLinks || y.SelfReportedLinks != m1.Tiers.SelfReportedLinks ||
		y.ManualLinks != m1.Methods[0].Links || y.AdminLoginLinks != m1.Methods[1].Links {
		t.Fatalf("yesterday %+v vs M1 totals %+v tiers %+v methods %+v", y, m1.Totals, m1.Tiers, m1.Methods)
	}
	// The day ending four midnights ago: before the upgrade (L6 still
	// self-reported, L7 not yet), before L3, after L14 ended.
	want := OwnerTrendPoint{Day: trendDayKey(5), Source: OwnerTrendReconstructed, Links: 9, VerifiedLinks: 4, SelfReportedLinks: 5,
		ManualLinks: 4, AdminLoginLinks: 5, Owners: 7, LinkedNodes: 6}
	p := trendPoint(t, got.Points, trendDayKey(5))
	p.LinkEdits, p.AdvertEdits = nil, nil
	if p != want {
		t.Fatalf("four days back\n got %+v\nwant %+v", p, want)
	}
	// 60 days back only L18 (created 100 days ago, removed 50 days ago).
	if p := trendPoint(t, got.Points, trendDayKey(60)); p.Links != 1 || p.VerifiedLinks != 1 || p.Owners != 1 || p.LinkedNodes != 1 {
		t.Fatalf("60 days back %+v", p)
	}
	if p := trendPoint(t, got.Points, trendDayKey(120)); p.Links != 0 || p.Owners != 0 {
		t.Fatalf("120 days back %+v", p)
	}
	// Edits inside the 30-day window are counted per day; older days have
	// none to count (null).
	if p := trendPoint(t, got.Points, ownertrend.DayKey(o.ms(10*24*time.Hour))); p.LinkEdits == nil || *p.LinkEdits < 1 {
		t.Fatalf("the link edit 10 days back: %+v", p)
	}
	if p := trendPoint(t, got.Points, ownertrend.DayKey(o.ms(20*24*time.Hour))); p.AdvertEdits == nil || *p.AdvertEdits != 1 || p.LinkEdits == nil || *p.LinkEdits != 0 {
		t.Fatalf("the advert edit 20 days back: %+v", p)
	}
	if p := trendPoint(t, got.Points, trendDayKey(40)); p.LinkEdits != nil || p.AdvertEdits != nil {
		t.Fatalf("40 days back has edit counts: %+v", p)
	}
	// Hidden and unknown nodes are never counted: no day reaches 11 links.
	for _, p := range got.Points {
		if p.Links > m1.Totals.Links+1 {
			t.Fatalf("%s: %d links", p.Day, p.Links)
		}
	}
}

// A day with a snapshot is that snapshot; other days of the last 180 are
// rebuilt; older snapshots are served up to 730 days; today and older rows
// are not.
func TestOwnerTrend1114_SnapshotHandOff(t *testing.T) {
	o := ownersFixture1114(t)
	o.snapshot(trendDayKey(1), 100)
	o.snapshot(trendDayKey(3), 200)
	o.snapshot(trendDayKey(200), 300)
	o.snapshot(trendDayKey(730), 400)
	o.snapshot(trendDayKey(731), 500)
	o.snapshot(trendDayKey(0), 600)
	got, _ := o.trend()
	if len(got.Points) != 180+2 {
		t.Fatalf("%d points", len(got.Points))
	}
	seen := map[string]bool{}
	for i, p := range got.Points {
		if seen[p.Day] {
			t.Fatalf("day %s twice", p.Day)
		}
		seen[p.Day] = true
		if i > 0 && got.Points[i-1].Day >= p.Day {
			t.Fatal("not oldest first")
		}
	}
	if seen[trendDayKey(731)] || seen[trendDayKey(0)] || !seen[trendDayKey(730)] || !seen[trendDayKey(200)] {
		t.Fatalf("window: %v", seen)
	}
	y := trendPoint(t, got.Points, trendDayKey(1))
	if y.Source != OwnerTrendSnapshot || y.Links != 100 || y.VerifiedLinks != 101 || y.LinkedNodes != 106 ||
		y.PublicOwners == nil || *y.PublicOwners != 107 || *y.PublicLinks != 108 || *y.LinkEdits != 109 || *y.AdvertEdits != 110 ||
		y.Coverage == nil || *y.Coverage != (OwnerCoverageCounts{ActiveRepeaters: 111, OwnedActiveRepeaters: 112, ActiveRooms: 113,
		OwnedActiveRooms: 114, VerifiedActive: 115, OwnedNotActive: 116}) {
		t.Fatalf("yesterday's snapshot %+v cov %+v", y, y.Coverage)
	}
	if p := trendPoint(t, got.Points, trendDayKey(2)); p.Source != OwnerTrendReconstructed {
		t.Fatalf("a day without a row: %+v", p)
	}
	if p := trendPoint(t, got.Points, trendDayKey(3)); p.Source != OwnerTrendSnapshot || p.Links != 200 {
		t.Fatalf("a snapshot between reconstructed days: %+v", p)
	}
	if p := trendPoint(t, got.Points, trendDayKey(200)); p.Source != OwnerTrendSnapshot || p.Links != 300 {
		t.Fatalf("an old snapshot: %+v", p)
	}
}

// The admin-only counts are only in the admin trend; the public trend and
// a probe without a key never carry them.
func TestOwnerTrend1114_PublicAdminSeparation(t *testing.T) {
	o := ownersFixture1114(t)
	o.snapshot(trendDayKey(1), 100)
	_, body := o.trend()
	for _, k := range []string{`"accounts"`, `"openObjections"`, `"pendingPhotos"`, "ZZDISPLAY", acc1114(1), "feed000", `"pubkey"`, `"name"`} {
		if strings.Contains(body, k) {
			t.Errorf("the public trend contains %s", k)
		}
	}
	for _, key := range []string{"", "wrong-key-but-long-enough-1114"} {
		if code, body, _ := o.adminGet(key); code != http.StatusUnauthorized && code != http.StatusForbidden || strings.Contains(body, `"trend"`) {
			t.Fatalf("admin with key %q: %d %s", key, code, body)
		}
	}
	adm := o.admin()
	if len(adm.Trend.Points) != 180 || adm.Trend.ReconstructDays != 180 || adm.Trend.MaxDays != 730 {
		t.Fatalf("admin trend: %d points", len(adm.Trend.Points))
	}
	last := adm.Trend.Points[len(adm.Trend.Points)-1]
	if last.Accounts == nil || *last.Accounts != 117 || *last.OpenObjections != 118 || *last.PendingPhotos != 119 || last.Links != 100 {
		t.Fatalf("admin snapshot point %+v", last)
	}
	if first := adm.Trend.Points[0]; first.Accounts != nil || first.OpenObjections != nil || first.PendingPhotos != nil {
		t.Fatalf("a reconstructed admin point has admin counts: %+v", first)
	}
	// The public points are the admin points without the admin counts.
	pub, _ := o.trend()
	for i := range pub.Points {
		if !reflect.DeepEqual(pub.Points[i], adm.Trend.Points[i].OwnerTrendPoint) {
			t.Fatalf("point %d differs", i)
		}
	}
}

// Every trend type is a named struct with explicit JSON tags, and the
// public point has no admin or identity field.
func TestOwnerTrend1114_ResponseShape(t *testing.T) {
	forbidden := map[string]bool{"accounts": true, "openObjections": true, "pendingPhotos": true, "accountId": true, "displayName": true,
		"identityPubkey": true, "pubkey": true, "name": true}
	var walk func(reflect.Type, bool)
	walk = func(tp reflect.Type, public bool) {
		for tp.Kind() == reflect.Pointer || tp.Kind() == reflect.Slice {
			tp = tp.Elem()
		}
		if tp.Kind() == reflect.Map || tp.Kind() == reflect.Interface {
			t.Fatalf("%v is a map or interface", tp)
		}
		if tp.Kind() != reflect.Struct {
			return
		}
		for i := 0; i < tp.NumField(); i++ {
			f := tp.Field(i)
			tag := strings.Split(f.Tag.Get("json"), ",")[0]
			if tag == "" && !f.Anonymous {
				t.Fatalf("%s.%s has no json tag", tp.Name(), f.Name)
			}
			if public && forbidden[tag] {
				t.Fatalf("public %s carries %s", tp.Name(), tag)
			}
			walk(f.Type, public)
		}
	}
	walk(reflect.TypeOf(OwnerTrendResponse{}), true)
	walk(reflect.TypeOf(AdminOwnerTrend{}), false)
	for _, name := range []string{"OwnerTrendResponse", "OwnerTrendPoint", "AdminOwnerTrendPoint"} {
		if ownerTrendSchemas()[name] == nil {
			t.Fatalf("no OpenAPI schema %s", name)
		}
	}
	pt := ownerTrendSchemas()["OwnerTrendPoint"].Properties
	jt := reflect.TypeOf(OwnerTrendPoint{})
	for i := 0; i < jt.NumField(); i++ {
		if tag := strings.Split(jt.Field(i).Tag.Get("json"), ",")[0]; pt[tag] == nil {
			t.Fatalf("OpenAPI OwnerTrendPoint lacks %s", tag)
		}
	}
}

// With accounts off: enabled false and no points.
func TestOwnerTrend1114_AccountsOff(t *testing.T) {
	o := newOwners1114(t, false)
	got, _ := o.trend()
	if got.Enabled || len(got.Points) != 0 || got.Points == nil {
		t.Fatalf("%+v", got)
	}
}

// The trend is served from the cached pass: repeated requests build once.
func TestOwnerTrend1114_Cached(t *testing.T) {
	o := ownersFixture1114(t)
	var builds atomic.Int32
	ownerAnalyticsBuildHook = func() { builds.Add(1) }
	t.Cleanup(func() { ownerAnalyticsBuildHook = nil })
	o.trend()
	o.trend()
	o.owners("")
	if n := builds.Load(); n != 1 {
		t.Fatalf("%d builds", n)
	}
}

// The snapshot read is one SELECT over the table's primary key, bounded.
func TestOwnerTrend1114_IndexedBoundedRead(t *testing.T) {
	o := ownersFixture1114(t)
	o.snapshot(trendDayKey(1), 1)
	rows, err := o.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+ownerSnapshotsSQL, "a", "b", 1)
	if err != nil {
		t.Fatal(err)
	}
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		rows.Scan(&id, &parent, &notused, &detail)
		plan = append(plan, detail)
	}
	rows.Close()
	if p := strings.Join(plan, "; "); !strings.Contains(p, "PRIMARY KEY") || strings.Contains(p, "TEMP B-TREE") {
		t.Fatalf("plan: %s", p)
	}
	if !strings.Contains(ownerSnapshotsSQL, "LIMIT ?") {
		t.Fatal("unbounded")
	}
	// More rows than the window holds are never read.
	for i := 2; i <= 740; i++ {
		o.snapshot(trendDayKey(i), 1)
	}
	snaps, err := readOwnerSnapshots(context.Background(), o.srv.db.conn, "0000-00-00", "9999-99-99")
	if err != nil || len(snaps) != ownerTrendMaxDays {
		t.Fatalf("%d rows, %v", len(snaps), err)
	}
}

// #1283: cmd/server never writes owner_daily_snapshots; only the ingestor
// does.
func TestOwnerTrend1114_ServerNeverWritesSnapshots(t *testing.T) {
	files, _ := filepath.Glob("*.go")
	write := regexp.MustCompile(`(?i)(insert|update|delete|replace|create|alter|drop)[^;]*owner_daily_snapshots`)
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if write.Match(b) || strings.Contains(string(b), "EnsureOwnerSnapshots") {
			t.Fatalf("%s writes owner_daily_snapshots", f)
		}
	}
}

// The ingestor counts with ownertrend; these keep its rules equal to the
// server's: health, hidden identities and the M1 coverage.
func TestOwnerTrend1114_HealthParity(t *testing.T) {
	obsKey := strings.Repeat("c3", 32)
	now := time.Now().UnixMilli()
	for _, cfgTh := range []*HealthThresholds{nil, {InfraDegradedHours: 2, InfraSilentHours: 5, NodeDegradedHours: 0.5, NodeSilentHours: 3, ObserverOnlineMinutes: 7}} {
		cfg := &Config{HealthThresholds: cfgTh}
		th := cfg.GetHealthThresholds()
		var tc *ownertrend.ThresholdConfig
		if cfgTh != nil {
			tc = &ownertrend.ThresholdConfig{InfraDegradedHours: cfgTh.InfraDegradedHours, InfraSilentHours: cfgTh.InfraSilentHours,
				NodeDegradedHours: cfgTh.NodeDegradedHours, NodeSilentHours: cfgTh.NodeSilentHours, ObserverOnlineMinutes: cfgTh.ObserverOnlineMinutes}
		}
		oth := tc.Resolve()
		for _, obsAgo := range []int64{-1, 0, 5 * 60000, 7*60000 + 29000, 7*60000 + 31000, 3600000 + 29000, 3600000 + 31000, -31000} {
			var obs ObserverReports = ObserverReports{}
			oobs := map[string]int64{}
			if obsAgo != -1 {
				seen := time.UnixMilli(now - obsAgo).UTC().Format(time.RFC3339)
				obs = observerReportsOf([]Observer{{ID: strings.ToUpper(obsKey), LastSeen: &seen}})
				if ms, ok := ownertrend.ParseSeen(seen); ok {
					oobs[obsKey] = ms
				}
			}
			for _, role := range []string{"repeater", "room", "room_server", "companion", "unknown"} {
				for _, pk := range []string{obsKey, "x"} {
					for _, ageH := range []float64{0, 0.4, 0.6, 1.9, 2.1, 4, 23.9, 24.1, 71, 73, 1000} {
						seen := now - int64(ageH*3600000)
						for _, known := range []bool{true, false} {
							a := classifyNodeHealthAt(role, pk, seen, known, now, th, obs)
							b := ownertrend.Health(role, pk, seen, known, now, oth, oobs)
							if a != b {
								t.Fatalf("th %+v obs %d role %s pk %s age %vh known %v: server %s, ownertrend %s", cfgTh, obsAgo, role, pk, ageH, known, a, b)
							}
						}
					}
				}
			}
		}
	}
}

func TestOwnerTrend1114_VisibilityParity(t *testing.T) {
	cfg := cfg1002()
	cfg.HiddenNamePrefixes = append(cfg.HiddenNamePrefixes, "", "Ø")
	v := ownertrend.NewVisibility(cfg.NodeBlacklist, cfg.ObserverBlacklist, cfg.HiddenNamePrefixes)
	keys := []string{pk1002(n1002Black), strings.ToUpper(pk1002(n1002Black)), " " + pk1002(n1002ObsBlack), pk1002(n1002AarC), ""}
	names := [][]string{nil, {""}, {"zzHidden x"}, {"ok", "Øster"}, {"zzhidden"}, {"Aarhus"}}
	for _, k := range keys {
		for _, n := range names {
			if a, b := identityHidden(cfg, k, n...), v.Hidden(k, n...); a != b {
				t.Fatalf("%q %q: server %v, ownertrend %v", k, n, a, b)
			}
		}
	}
}

// The coverage the ingestor computes (ownertrend.CoverageOf over the nodes,
// names and observers it reads) equals the M1 pass's overall coverage on
// the M1 fixture.
func TestOwnerTrend1114_CoverageParity(t *testing.T) {
	o := ownersFixture1114(t)
	m1, _ := o.owners("")
	cfg := o.srv.cfg
	vis := ownertrend.NewVisibility(cfg.NodeBlacklist, cfg.ObserverBlacklist, cfg.HiddenNamePrefixes)
	db := o.srv.db.conn
	extra := map[string][]string{}
	for _, q := range []string{
		`SELECT lower(i.public_key), COALESCE(i.name, '') FROM inactive_nodes i JOIN nodes n ON n.public_key = i.public_key WHERE COALESCE(n.name, '') = ''`,
		`SELECT lower(id), COALESCE(name, '') FROM observers`,
	} {
		rows, err := db.Query(q)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var pk, name string
			rows.Scan(&pk, &name)
			extra[pk] = append(extra[pk], name)
		}
		rows.Close()
	}
	rows, err := db.Query(`SELECT public_key, COALESCE(name, ''), COALESCE(role, ''), COALESCE(last_seen, '') FROM nodes`)
	if err != nil {
		t.Fatal(err)
	}
	visible := map[string]bool{}
	var nodes []ownertrend.Node
	for rows.Next() {
		var pk, name, role, seen string
		rows.Scan(&pk, &name, &role, &seen)
		pk = strings.ToLower(pk)
		if vis.Hidden(pk, append([]string{name}, extra[pk]...)...) {
			continue
		}
		visible[pk] = true
		n := ownertrend.Node{PubKey: pk, Role: role}
		n.LastSeenMs, n.Known = ownertrend.ParseSeen(seen)
		nodes = append(nodes, n)
	}
	rows.Close()
	obs := map[string]int64{}
	rows, err = db.Query(`SELECT id, COALESCE(last_seen, '') FROM observers WHERE inactive IS NULL OR inactive = 0`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id, seen string
		rows.Scan(&id, &seen)
		if vis.ObserverBlacklisted(id) {
			continue
		}
		if k, ok := ownertrend.ObserverKey(id); ok {
			if ms, ok := ownertrend.ParseSeen(seen); ok {
				obs[k] = ms
			}
		}
	}
	rows.Close()
	owned := map[string]ownertrend.Ownership{}
	rows, err = db.Query(`SELECT lower(pubkey), tier FROM account_node_links WHERE status = 'active'`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var pk, tier string
		rows.Scan(&pk, &tier)
		if !visible[pk] {
			continue
		}
		w := owned[pk]
		w.Owned, w.Verified = true, w.Verified || tier == ownertrend.TierVerified
		owned[pk] = w
	}
	rows.Close()
	c := ownertrend.CoverageOf(nodes, owned, time.Now().UnixMilli(), cfg.healthForTrend(), obs)
	got := OwnerCoverageCounts{ActiveRepeaters: c.ActiveRepeaters, OwnedActiveRepeaters: c.OwnedActiveRepeaters, ActiveRooms: c.ActiveRooms,
		OwnedActiveRooms: c.OwnedActiveRooms, VerifiedActive: c.VerifiedActive, OwnedNotActive: c.OwnedNotActive}
	if got != m1.Coverage.Overall {
		t.Fatalf("ingestor rules %+v, M1 %+v", got, m1.Coverage.Overall)
	}
	if got.ActiveRepeaters == 0 || got.OwnedNotActive == 0 {
		t.Fatalf("the fixture does not exercise the coverage: %+v", got)
	}
}

// healthForTrend is the server config's thresholds in ownertrend's form.
func (c *Config) healthForTrend() ownertrend.Thresholds {
	if c.HealthThresholds == nil {
		return (*ownertrend.ThresholdConfig)(nil).Resolve()
	}
	h := c.HealthThresholds
	return (&ownertrend.ThresholdConfig{InfraDegradedHours: h.InfraDegradedHours, InfraSilentHours: h.InfraSilentHours,
		NodeDegradedHours: h.NodeDegradedHours, NodeSilentHours: h.NodeSilentHours, ObserverOnlineMinutes: h.ObserverOnlineMinutes}).Resolve()
}
