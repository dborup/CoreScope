package main

// #1114 M1 — GET /api/analytics/owners: the owners aggregate. Counts on a
// mixed fixture (tiers, methods, co-owners, an upgrade, an ended link,
// opted in and not, named and anonymous owners); the public-name rule;
// hidden, blacklisted, inactive-name, observer-blacklisted, unknown,
// unpositioned and moved nodes; coverage against the Areas (DAGI) pass;
// completeness; activity; pagination; the cache; and the response shape.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

const (
	n1114InactHid   = 30 // a nameless node whose inactive_nodes name is hidden
	n1114InactHidNL = 31 // the same, with no link and no claim: only the coverage reads its key (#1115 review N4)
)

func acc1114(i int) string { return fmt.Sprintf("%032x", 0xacc0000+i) }

// owners1114 is the DAGI world with owner accounts and station claims on.
type owners1114 struct {
	*world1002
	claims *antennaClaimService
}

func newOwners1114(t *testing.T, accountsEnabled bool) *owners1114 {
	t.Helper()
	cfg := cfg1002()
	cfg.APIKey = claimAdminKey
	cfg.AntennaClaims = detailsOn(nil)
	if accountsEnabled {
		cfg.Accounts = accountsOn(nil)
	}
	w := newWorld1002(t, cfg)
	db := w.srv.db.conn
	// Test fixture only: the ingestor creates and writes these tables.
	if err := dbschema.EnsureAccounts(db); err != nil {
		t.Fatal(err)
	}
	if err := dbschema.EnsureNodeAntennaClaims(db); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	w.srv.accounts = newAccountService(cfg, db, filepath.Join(dir, "meshcore.db"))
	if accountsEnabled && !w.srv.accounts.enabled {
		t.Fatal("accounts are not enabled")
	}
	o := &owners1114{world1002: w, claims: newAntennaClaimService(cfg, db, filepath.Join(dir, antennaclaim.QueueDirName))}
	w.srv.claims = o.claims
	if !o.claims.detailsEnabled || !o.claims.photos.enabled {
		t.Fatal("station details or photos are off")
	}
	return o
}

func (o *owners1114) ms(ago time.Duration) int64 { return o.now.Add(-ago).UnixMilli() }

// link writes a link as the ingestor would. ended 0: active.
type link1114 struct {
	acc, node      int // acc1114(acc); seed node number (pk1002)
	tier, method   string
	status         string
	created, ended time.Duration // before now
	public         bool          // opted in under the owner-list label (account.ConsentOwnerList)
	id             int
	pubkey         string // a key that is not a seeded node
}

func (o *owners1114) link(l link1114) string {
	o.t.Helper()
	pk := pk1002(l.node)
	if l.pubkey != "" {
		pk = l.pubkey
	}
	var hash, ended interface{}
	if l.tier == account.TierVerified {
		hash = "ab12cd34ef567890"
	}
	if l.status == "" {
		l.status = account.LinkActive
	}
	if l.status != account.LinkActive {
		ended = o.ms(l.ended)
	}
	id := fmt.Sprintf("%032x", 0x1114000+l.id)
	seedAccount1129(o.t, o.srv.db.conn, acc1114(l.acc), fmt.Sprintf("%064x", 0xfeed0000+l.acc), "ZZDISPLAY", 1)
	consent := account.ConsentNodeCount
	if l.public {
		consent = account.ConsentOwnerList
	}
	mustExec(o.t, o.srv.db, `INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, ended_at,
		show_public, show_public_consent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, acc1114(l.acc), pk, l.tier, l.method, l.status, hash, o.ms(l.created), ended, l.public, consent)
	return id
}

// claim writes an approved, in-force details claim on node n at its own
// position, reviewed ago; viaAcc > 0 makes it an edit through that
// account's link, viaAcc 0 an advert claim, viaAcc < 0 an old advert row
// (via NULL).
func (o *owners1114) claim(id string, n int, viaAcc int, ago time.Duration, mod func(*claimRow898)) {
	o.t.Helper()
	var lat, lon float64 = est789Lat, est789Lon
	for _, s := range seed1002 {
		if s.n == n {
			if la, ok := s.lat.(float64); ok {
				lat, lon = la, s.lon.(float64)
			}
		}
	}
	row := claimRow898{id: id, pk: pk1002(n), status: antennaclaim.StatusApproved, detailsOp: "set", dIn: true,
		contactAdmin: "ZZADMINCONTACT", lat: lat, lon: lon, reviewedAt: o.ms(ago), provenAt: o.ms(ago)}
	if mod != nil {
		mod(&row)
	}
	insertClaimRow898(o.t, o.srv.db.conn, o.now, row)
	switch {
	case viaAcc > 0:
		mustExec(o.t, o.srv.db, `UPDATE node_antenna_claims SET via = 'link', account_id = ?, link_id = ? WHERE request_id = ?`,
			acc1114(viaAcc), fmt.Sprintf("%032x", 0x2114000+viaAcc), id)
	case viaAcc == 0:
		mustExec(o.t, o.srv.db, `UPDATE node_antenna_claims SET via = 'advert' WHERE request_id = ?`, id)
	}
	o.claims.invalidateOwners()
}

func (o *owners1114) photo(id, requestID string, n int, approved bool) {
	o.t.Helper()
	status, reviewed := "pending", interface{}(nil)
	if approved {
		status, reviewed = "approved", o.ms(time.Hour)
	}
	mustExec(o.t, o.srv.db, `INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
		VALUES (?, ?, ?, ?, ?, ?, 100, 640, 480, 1, ?)`, id, requestID, pk1002(n), status, strings.Repeat("a", 64), strings.Repeat("b", 64), reviewed)
	o.claims.invalidateOwners()
}

// The mixed fixture. Accounts: A 1, B 2, C 3, D 4, E 5, F 6, G 7, H 8, I 9,
// J 10, K 11.
func ownersFixture1114(t *testing.T) *owners1114 {
	o := newOwners1114(t, true)
	v, s := account.TierVerified, account.TierSelfReported
	man, adm := account.MethodManual, account.MethodAdminLogin
	d := 24 * time.Hour
	// A nameless node whose inactive name is hidden (#1023), in Aarhus.
	mustExec(t, o.srv.db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, '', 'repeater', 56.1571, 10.2101, ?, ?)`,
		pk1002(n1114InactHid), o.now.Add(-time.Minute).Format(time.RFC3339), o.now.Add(-400*d).Format(time.RFC3339))
	mustExec(t, o.srv.db, `INSERT INTO inactive_nodes (public_key, name, last_seen) VALUES (?, 'zzHidden old', '2025-01-01T00:00:00Z')`, pk1002(n1114InactHid))
	mustExec(t, o.srv.db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, '', 'repeater', 56.1569, 10.2104, ?, ?)`,
		pk1002(n1114InactHidNL), o.now.Add(-time.Minute).Format(time.RFC3339), o.now.Add(-400*d).Format(time.RFC3339))
	mustExec(t, o.srv.db, `INSERT INTO inactive_nodes (public_key, name, last_seen) VALUES (?, 'zzHidden unlinked', '2025-01-01T00:00:00Z')`, pk1002(n1114InactHidNL))
	o.store.InvalidateNodeCache()

	for i, l := range []link1114{
		{acc: 1, node: n1002AarC, tier: v, method: man, created: 40 * d, public: true},                                // L1
		{acc: 1, node: n1002KbhK, tier: s, method: adm, created: 40 * d, public: true},                                // L2
		{acc: 1, node: n1002HvSande, tier: v, method: man, created: 2 * d},                                            // L3
		{acc: 2, node: n1002AarC, tier: v, method: man, created: 40 * d, public: true},                                // L4 co-owner
		{acc: 2, node: n1002Black, tier: v, method: man, created: d, public: true},                                    // L5 blacklisted
		{acc: 3, node: n1002AarN, tier: s, method: adm, status: account.LinkUpgraded, created: 40 * d, ended: 3 * d},  // L6
		{acc: 3, node: n1002AarN, tier: v, method: man, created: 3 * d},                                               // L7 the upgrade
		{acc: 4, node: n1002Prefix, tier: v, method: man, created: d, public: true},                                   // L8 hidden name
		{acc: 5, tier: v, method: man, created: d, public: true, pubkey: pk1002(99)},                                  // L9 unknown node
		{acc: 6, node: n1002AarStale, tier: s, method: adm, created: 5 * d, public: true},                             // L10 degraded
		{acc: 6, node: n1002AarRoom, tier: s, method: adm, created: 40 * d},                                           // L11 room
		{acc: 7, node: n1002NoGPS, tier: v, method: man, created: 40 * d, public: true},                               // L12 unpositioned
		{acc: 8, node: n1002AarN, tier: v, method: man, created: 40 * d, public: true},                                // L13 co-owner
		{acc: 1, node: n1002Abroad, tier: v, method: man, status: account.LinkLeft, created: 10 * d, ended: 5 * d},    // L14 left
		{acc: 9, node: n1114InactHid, tier: v, method: man, created: d, public: true},                                 // L15 inactive name
		{acc: 10, node: n1002ObsBlack, tier: v, method: man, created: d, public: true},                                // L16 observer blacklist
		{acc: 11, node: n1002AarC, tier: s, method: adm, created: 40 * d},                                             // L17 third owner
		{acc: 2, node: n1002KbhK, tier: v, method: man, status: account.LinkRemoved, created: 100 * d, ended: 50 * d}, // L18 long ended
	} {
		l.id = i + 1
		o.link(l)
	}
	// L7 replaced L6 at the same millisecond, as the ingestor writes an upgrade.
	mustExec(t, o.srv.db, `UPDATE account_node_links SET created_at = (SELECT ended_at FROM account_node_links WHERE link_id = ?) WHERE link_id = ?`,
		fmt.Sprintf("%032x", 0x1114000+6), fmt.Sprintf("%032x", 0x1114000+7))

	h12, tx, az := 12.0, 22.0, 90
	o.claim("b000000000000001", n1002AarC, 1, 2*d, func(r *claimRow898) {
		r.contactPublic, r.hardware, r.antennaType, r.azimuth, r.txPower, r.powerMask = "Alpha", "heltec-v3", "yagi", &az, &tx, 6
		r.heightM, r.heightOp, r.hIn = &h12, "set", true
	})
	o.claim("b000000000000002", n1002KbhK, 1, d, func(r *claimRow898) { r.contactPublic, r.antennaType, r.powerMask = "Alpha2", "omni", 1 })
	o.claim("b000000000000003", n1002AarN, 3, 10*d, func(r *claimRow898) { r.contactPublic, r.hardware, r.antennaType = "Charlie", "rak-4631", "panel" })
	o.claim("b000000000000004", n1002HvSande, 0, 20*d, func(r *claimRow898) { r.contactPublic, r.hardware, r.antennaType = "Advert", "heltec-v3", "omni" })
	o.claim("b000000000000005", n1002AarRoom, 6, 40*d, func(r *claimRow898) { r.contactPublic = "Foxtrot" })
	o.claim("b000000000000006", n1002NoGPS, 7, 3*d, func(r *claimRow898) { r.contactPublic = "Gamma" })
	o.claim("b000000000000007", n1002Abroad, 1, time.Hour, func(r *claimRow898) { r.contactPublic = "Zed" })
	o.claim("b000000000000008", n1002Chr, -1, time.Hour, func(r *claimRow898) { r.antennaType = "omni" })
	o.claim("b000000000000009", n1002Black, 2, time.Hour, func(r *claimRow898) { r.contactPublic = "Bravo" })
	o.claim("b000000000000010", n1002AarStale, 0, 5*d, func(r *claimRow898) {
		r.antennaType, r.lat = "omni", r.lat+0.45 // moved: stale, details and height
		r.heightM, r.heightOp, r.hIn = &h12, "set", true
	})
	// A rejected edit is not activity.
	o.claim("b000000000000014", n1002AarN, 3, time.Hour, func(r *claimRow898) { r.status, r.dIn, r.contactPublic = "rejected", false, "Rejected" })
	o.photo("c000000000000001", "b000000000000001", n1002AarC, true)
	o.photo("c000000000000002", "b000000000000001", n1002AarC, true)
	o.photo("c000000000000003", "b000000000000001", n1002AarC, false)
	return o
}

func (o *owners1114) owners(q string) (OwnerAnalyticsResponse, string) {
	o.t.Helper()
	w := o.get("/api/analytics/owners" + q)
	if w.Code != http.StatusOK {
		o.t.Fatalf("/api/analytics/owners%s: %d %s", q, w.Code, w.Body)
	}
	var resp OwnerAnalyticsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		o.t.Fatal(err)
	}
	return resp, w.Body.String()
}

func TestOwnerAnalytics1114_CountsOnMixedFixture(t *testing.T) {
	o := ownersFixture1114(t)
	got, _ := o.owners("")
	if !got.Enabled {
		t.Fatal("not enabled")
	}
	if want := (OwnerTotals{Owners: 7, LinkedNodes: 7, Links: 10, PublicOwners: 5, PublicLinks: 6}); got.Totals != want {
		t.Errorf("totals %+v, want %+v", got.Totals, want)
	}
	if want := (OwnerTierCounts{VerifiedLinks: 6, SelfReportedLinks: 4, NodesWithVerified: 4, NodesSelfReportedOnly: 3}); got.Tiers != want {
		t.Errorf("tiers %+v, want %+v", got.Tiers, want)
	}
	wantMethods := []OwnerMethodCount{{"manual", 6}, {"admin_login", 4}}
	if !reflect.DeepEqual(got.Methods, wantMethods) {
		t.Errorf("methods %+v, want %+v (code in the name and admin login only)", got.Methods, wantMethods)
	}
	if want := (OwnersPerNodeCounts{One: 5, Two: 1, ThreeToFive: 1}); got.OwnersPerNode != want {
		t.Errorf("owners per node %+v, want %+v", got.OwnersPerNode, want)
	}
	if want := (OwnerCoverageCounts{ActiveRepeaters: 10, OwnedActiveRepeaters: 5, ActiveRooms: 1, OwnedActiveRooms: 1,
		VerifiedActive: 4, OwnedNotActive: 1}); got.Coverage.Overall != want {
		t.Errorf("coverage %+v, want %+v", got.Coverage.Overall, want)
	}
	wantComp := StationCompleteness{OwnedNodes: 7, WithStation: 5, Hardware: 3, Antenna: 4, Height: 1, TxPower: 1, Power: 2,
		DirectionalAntennas: 2, Direction: 1, NodesWithPhotos: 1, ApprovedPhotos: 2, UnownedWithStation: 2}
	if got.Completeness != wantComp {
		t.Errorf("completeness %+v, want %+v", got.Completeness, wantComp)
	}
	wantAct := OwnerActivity{Last7d: OwnerActivityWindow{NewLinks: 2, LinkEdits: 4, AdvertEdits: 2},
		Last30d: OwnerActivityWindow{NewLinks: 3, LinkEdits: 5, AdvertEdits: 3}}
	if got.Activity != wantAct {
		t.Errorf("activity %+v, want %+v", got.Activity, wantAct)
	}
}

// The public list: only opted-in links, one row per owner, the name rule.
func TestOwnerAnalytics1114_PublicOwnerList(t *testing.T) {
	o := ownersFixture1114(t)
	got, body := o.owners("")
	node := func(n int, name, role, tier string) PublicOwnerNode {
		return PublicOwnerNode{PubKey: pk1002(n), Name: name, Role: role, Tier: tier}
	}
	v, s := account.TierVerified, account.TierSelfReported
	alpha := PublicOwnerRow{Name: "Alpha2", NodeCount: 2, Nodes: []PublicOwnerNode{node(n1002AarC, "Aarhus C", "repeater", v), node(n1002KbhK, "Kbh K", "repeater", s)}}
	// F's only contact (Foxtrot) is on the room F did not opt in to show:
	// F is anonymous (owner decision N2 on the #1115 review).
	anonF := PublicOwnerRow{Anonymous: true, NodeCount: 1, Nodes: []PublicOwnerNode{node(n1002AarStale, "Aarhus stale", "repeater", s)}}
	anonB := PublicOwnerRow{Anonymous: true, NodeCount: 1, Nodes: []PublicOwnerNode{node(n1002AarC, "Aarhus C", "repeater", v)}}
	anonH := PublicOwnerRow{Anonymous: true, NodeCount: 1, Nodes: []PublicOwnerNode{node(n1002AarN, "Aarhus N", "repeater", v)}}
	anonG := PublicOwnerRow{Anonymous: true, NodeCount: 1, Nodes: []PublicOwnerNode{node(n1002NoGPS, "No GPS", "repeater", v)}}
	want := OwnerListPage{Total: 5, Named: 1, Anonymous: 4, Sort: "nodes", Offset: 0, Limit: 50,
		Rows: []PublicOwnerRow{alpha, anonB, anonH, anonF, anonG}}
	if !reflect.DeepEqual(got.Owners, want) {
		t.Fatalf("owners\n got %+v\nwant %+v", got.Owners, want)
	}
	byName, _ := o.owners("?sort=name")
	if wantRows := []PublicOwnerRow{alpha, anonB, anonH, anonF, anonG}; !reflect.DeepEqual(byName.Owners.Rows, wantRows) || byName.Owners.Sort != "name" {
		t.Fatalf("by name %+v", byName.Owners)
	}
	// Names that must never appear: another owner's or an advert claim's
	// contact (Charlie, Advert), a claim on a left node (Zed), on an
	// unpositioned node (Gamma), on a hidden node (Bravo), on a node the
	// owner did not opt in to show (Foxtrot); account data.
	for _, leak := range []string{"Charlie", "Advert", "Rejected", "Zed", "Gamma", "Bravo", "Foxtrot", "ZZDISPLAY", "ZZADMINCONTACT", acc1114(1), "feed000",
		pk1002(n1002Black), pk1002(n1002Prefix), pk1002(99), pk1002(n1114InactHid), pk1002(n1002ObsBlack), "zzHidden"} {
		if strings.Contains(body, leak) {
			t.Errorf("the answer contains %q", leak)
		}
	}
}

// The sort orders on rows the fixture does not have: equal node counts
// named, a case-insensitive name order, anonymous rows by their nodes.
func TestOwnerAnalytics1114_RowOrder(t *testing.T) {
	row := func(name string, keys ...string) PublicOwnerRow {
		r := PublicOwnerRow{Name: name, Anonymous: name == "", NodeCount: len(keys)}
		for _, k := range keys {
			r.Nodes = append(r.Nodes, PublicOwnerNode{PubKey: k})
		}
		return r
	}
	zed, bob, anna, anonA, anonB := row("zed", "a1", "a2"), row("Bob", "b1"), row("anna", "c1"), row("", "a0"), row("", "b0", "b9")
	cases := []struct {
		a, b PublicOwnerRow
		by   string
		less bool
	}{
		{zed, bob, OwnerSortNodes, true},    // more nodes first
		{bob, zed, OwnerSortName, true},     // by name: Bob before zed
		{anna, bob, OwnerSortName, true},    // case-insensitive
		{anna, bob, OwnerSortNodes, true},   // equal counts: by name
		{bob, anonA, OwnerSortNodes, true},  // named before anonymous
		{anonA, zed, OwnerSortName, false},  // anonymous last by name
		{anonB, anonA, OwnerSortName, true}, // anonymous: more nodes first
		{anonA, row("", "a9"), OwnerSortNodes, true},
		{row("", "a9"), anonA, OwnerSortNodes, false},
	}
	for i, c := range cases {
		if got := ownerRowLess(c.a, c.b, c.by); got != c.less {
			t.Errorf("case %d: less(%q, %q, %s) = %v", i, c.a.Name, c.b.Name, c.by, got)
		}
	}
}

func TestOwnerAnalytics1114_Pagination(t *testing.T) {
	o := ownersFixture1114(t)
	names := func(p OwnerListPage) string {
		var out []string
		for _, r := range p.Rows {
			if r.Anonymous {
				out = append(out, "~"+r.Nodes[0].Name)
			} else {
				out = append(out, r.Name)
			}
		}
		return strings.Join(out, ",")
	}
	for _, c := range []struct {
		q, want       string
		offset, limit int
	}{
		{"?limit=2", "Alpha2,~Aarhus C", 0, 2},
		{"?limit=2&offset=2", "~Aarhus N,~Aarhus stale", 2, 2},
		{"?limit=2&offset=4", "~No GPS", 4, 2},
		{"?offset=5", "", 5, 50},
		{"?offset=99", "", 99, 50},
		{"?offset=-3&limit=1", "Alpha2", 0, 1},
		{"?limit=0", "Alpha2,~Aarhus C,~Aarhus N,~Aarhus stale,~No GPS", 0, 50},
		{"?limit=100000", "Alpha2,~Aarhus C,~Aarhus N,~Aarhus stale,~No GPS", 0, 200},
		{"?sort=bogus&limit=1", "Alpha2", 0, 1},
		{"?sort=name&offset=1&limit=1", "~Aarhus C", 1, 1},
	} {
		got, _ := o.owners(c.q)
		if n := names(got.Owners); n != c.want || got.Owners.Offset != c.offset || got.Owners.Limit != c.limit || got.Owners.Total != 5 {
			t.Errorf("%s: rows %q offset %d limit %d total %d, want %q %d %d 5", c.q, n, got.Owners.Offset, got.Owners.Limit, got.Owners.Total,
				c.want, c.offset, c.limit)
		}
		if got.Owners.Rows == nil {
			t.Errorf("%s: rows is null", c.q)
		}
	}
}

// Coverage per area is the Areas (DAGI) pass's ActiveRepeaters, less the
// active repeaters this pass also hides (observer blacklist, inactive name).
func TestOwnerAnalytics1114_CoverageMatchesDagiAreas(t *testing.T) {
	o := ownersFixture1114(t)
	got, _ := o.owners("")
	snap := o.store.dagiSnapshot()
	// n1114InactHidNL has no link and no claim: only the coverage's own
	// lookup of every repeater and room key hides it (#1115 review N4).
	strictlyHidden := []int{n1002ObsBlack, n1114InactHid, n1114InactHidNL}
	if len(got.Coverage.Layers) != 3 {
		t.Fatalf("%d layers, want kommune, landsdel, region", len(got.Coverage.Layers))
	}
	for li, l := range []DagiLayer{DagiKommune, DagiLandsdel, DagiRegion} {
		layer := got.Coverage.Layers[li]
		if layer.Layer != l.String() || layer.Param != dagiParams[l] {
			t.Fatalf("layer %d is %s/%s", li, layer.Layer, layer.Param)
		}
		cmp := o.comparison(l.String())
		if len(layer.Rows) != len(cmp.Rows) {
			t.Fatalf("%s: %d rows, the Areas tab has %d", l, len(layer.Rows), len(cmp.Rows))
		}
		less := map[string]int{}
		for _, n := range strictlyHidden {
			if pl, ok := snap.nodes[pk1002(n)]; ok && pl.at[l] >= 0 {
				less[snap.idx.layers[l].features[pl.at[l]].key]++
			}
		}
		for i, row := range layer.Rows {
			dr := cmp.Rows[i]
			if row.Code != dr.Code || row.Name != dr.Name {
				t.Fatalf("%s row %d: %s %s, the Areas tab has %s %s", l, i, row.Code, row.Name, dr.Code, dr.Name)
			}
			if row.ActiveRepeaters != dr.ActiveRepeaters-less[row.Code] {
				t.Errorf("%s %s: %d active repeaters, the Areas tab %d less %d", l, row.Code, row.ActiveRepeaters, dr.ActiveRepeaters, less[row.Code])
			}
		}
	}
	if less := 0; true {
		for _, r := range got.Coverage.Layers[0].Rows {
			if r.Code == "0751" {
				want := OwnerCoverageRow{Code: "0751", Name: r.Name, OwnerCoverageCounts: OwnerCoverageCounts{ActiveRepeaters: 3, OwnedActiveRepeaters: 2,
					ActiveRooms: 1, OwnedActiveRooms: 1, VerifiedActive: 2, OwnedNotActive: 1}}
				if r != want {
					t.Errorf("Aarhus %+v, want %+v", r, want)
				}
				less++
			}
			if r.Code == "0101" && (r.OwnedActiveRepeaters != 1 || r.VerifiedActive != 0) {
				t.Errorf("København %+v: one self-reported owned repeater", r)
			}
		}
		if less != 1 {
			t.Fatal("no Aarhus row")
		}
	}
}

// Hiding a node takes it out of everything, at once (the cache is keyed by
// the visibility generations).
func TestOwnerAnalytics1114_HidingANodeLeavesItOut(t *testing.T) {
	o := ownersFixture1114(t)
	before, _ := o.owners("")
	o.srv.cfg.SetNodeBlacklist(append(o.srv.cfg.NodeBlacklist, pk1002(n1002AarC)))
	after, body := o.owners("")
	if strings.Contains(body, pk1002(n1002AarC)) {
		t.Fatal("the blacklisted node is still listed")
	}
	// AarC had 3 links (A, B, K): B had only it in the list and K only it.
	if after.Totals.Links != before.Totals.Links-3 || after.Totals.Owners != before.Totals.Owners-2 || after.Totals.PublicOwners != before.Totals.PublicOwners-1 {
		t.Fatalf("totals %+v after hiding, before %+v", after.Totals, before.Totals)
	}
	if after.Coverage.Overall.ActiveRepeaters != before.Coverage.Overall.ActiveRepeaters-1 ||
		after.Completeness.ApprovedPhotos != 0 || after.Activity.Last7d.LinkEdits != before.Activity.Last7d.LinkEdits-1 {
		t.Fatalf("coverage/completeness/activity still count the hidden node: %+v %+v %+v", after.Coverage.Overall, after.Completeness, after.Activity)
	}
	// A's name came from KbhK: unchanged.
	if after.Owners.Rows[0].Name != "Alpha2" || after.Owners.Rows[0].NodeCount != 1 {
		t.Fatalf("first row %+v", after.Owners.Rows[0])
	}
}

// The public name is the newest served claim the account saved through a
// link on a node it opted in to show: a newer one renames the owner; a
// co-owner's newer claim does not; a claim on a node the owner did not opt
// in to show names nobody until they do.
func TestOwnerAnalytics1114_PublicNameNewestOwnClaim(t *testing.T) {
	o := ownersFixture1114(t)
	// F's Foxtrot is on the room F has not opted in to show: anonymous.
	if got, _ := o.owners("?sort=name"); got.Owners.Named != 1 || got.Owners.Rows[1].Name != "" {
		t.Fatalf("F is named from a node it does not show: %+v", got.Owners)
	}
	// F opts the room in, under the owner-list label: named Foxtrot.
	mustExec(t, o.srv.db, `UPDATE account_node_links SET show_public = 1, show_public_consent = ? WHERE link_id = ?`,
		account.ConsentOwnerList, fmt.Sprintf("%032x", 0x1114000+11))
	o.claims.invalidateOwners()
	if got, _ := o.owners("?sort=name"); got.Owners.Rows[1].Name != "Foxtrot" || got.Owners.Rows[1].NodeCount != 2 {
		t.Fatalf("F after opting the room in: %+v", got.Owners.Rows[1])
	}
	// A newer claim by A on AarC (supersedes the old one in force).
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET details_in_force = 0 WHERE request_id = 'b000000000000001'`)
	o.claim("b000000000000011", n1002AarC, 1, time.Minute, func(r *claimRow898) { r.contactPublic = "AlphaNew" })
	o.claim("b000000000000012", n1002AarStale, 6, time.Minute, func(r *claimRow898) { r.contactPublic, r.lat = "Fox moved", r.lat+0.45 })
	got, _ := o.owners("")
	if got.Owners.Rows[0].Name != "AlphaNew" {
		t.Fatalf("A is %q, want the newest claim's AlphaNew", got.Owners.Rows[0].Name)
	}
	// The same approval time: the higher request id wins, deterministically.
	at := o.ms(time.Minute)
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET reviewed_at = ? WHERE request_id IN ('b000000000000002', 'b000000000000011')`, at)
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET contact_public = 'AlphaTie' WHERE request_id = 'b000000000000011'`)
	o.claims.invalidateOwners()
	got, _ = o.owners("")
	if got.Owners.Rows[0].Name != "AlphaTie" {
		t.Fatalf("A is %q, want AlphaTie (the higher request id at the same time)", got.Owners.Rows[0].Name)
	}
	// F's newer claim on the moved (stale) node is not served: still Foxtrot.
	if got.Owners.Rows[1].Name != "Foxtrot" {
		t.Fatalf("F is %q, want Foxtrot", got.Owners.Rows[1].Name)
	}
	// B saves a contact on the co-owned AarC: B is named, A keeps its own.
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET details_in_force = 0 WHERE pubkey = ?`, pk1002(n1002AarC))
	o.claim("b000000000000013", n1002AarC, 2, time.Second, func(r *claimRow898) { r.contactPublic = "Bravo2" })
	got, _ = o.owners("?sort=name")
	var names []string
	for _, r := range got.Owners.Rows {
		names = append(names, r.Name)
	}
	if strings.Join(names, ",") != "Alpha2,Bravo2,Foxtrot,," {
		t.Fatalf("names %q", names)
	}
}

// The browser method is not in the breakdown (owner decision update of
// 2026-12-03, replacing answer 10): it can no longer be created. A legacy
// row the schema still allows counts as a link, in no method.
func TestOwnerAnalytics1114_NoBrowserMethod(t *testing.T) {
	o := ownersFixture1114(t)
	o.link(link1114{id: 60, acc: 12, node: n1002HvSande, tier: account.TierSelfReported, method: account.MethodBrowser, created: 40 * 24 * time.Hour})
	got, body := o.owners("")
	if want := []OwnerMethodCount{{"manual", 6}, {"admin_login", 4}}; !reflect.DeepEqual(got.Methods, want) {
		t.Fatalf("methods %+v, want %+v", got.Methods, want)
	}
	if got.Totals.Links != 11 || got.Tiers.SelfReportedLinks != 5 {
		t.Fatalf("the legacy link is not counted as a link: %+v %+v", got.Totals, got.Tiers)
	}
	if strings.Contains(body, "browser") {
		t.Fatal("the answer names the browser method")
	}
}

// Accounts off: no numbers, the shape stays.
func TestOwnerAnalytics1114_AccountsOff(t *testing.T) {
	o := newOwners1114(t, false)
	got, body := o.owners("")
	want := OwnerAnalyticsResponse{Methods: []OwnerMethodCount{{"manual", 0}, {"admin_login", 0}},
		Coverage: OwnerCoverage{Layers: []OwnerCoverageLayer{}}, Owners: OwnerListPage{Sort: "nodes", Limit: 50, Rows: []PublicOwnerRow{}},
		GeneratedAt: got.GeneratedAt}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("accounts off: %+v", got)
	}
	if strings.Contains(body, "null") {
		t.Fatalf("a null in %s", body)
	}
}

// One pass per TTL: a second request reads nothing (the links are gone
// and it still answers them); invalidateOwners, a visibility change and
// the TTL each rebuild it.
func TestOwnerAnalytics1114_Cache(t *testing.T) {
	o := ownersFixture1114(t)
	first, _ := o.owners("")
	mustExec(t, o.srv.db, `DELETE FROM account_node_links`)
	if again, _ := o.owners("?sort=name"); again.Totals != first.Totals || again.Owners.Total != 5 {
		t.Fatalf("a cached serve read the DB: %+v", again.Totals)
	}
	o.claims.invalidateOwners()
	if got, _ := o.owners(""); got.Totals.Links != 0 {
		t.Fatalf("invalidateOwners did not rebuild: %+v", got.Totals)
	}
	o.link(link1114{id: 50, acc: 1, node: n1002AarN, tier: account.TierVerified, method: account.MethodManual, created: time.Hour})
	if got, _ := o.owners(""); got.Totals.Links != 0 {
		t.Fatalf("rebuilt within the TTL: %+v", got.Totals)
	}
	o.srv.cfg.SetHiddenNamePrefixes([]string{"zzHidden", "qqNone"})
	if got, _ := o.owners(""); got.Totals.Links != 1 {
		t.Fatalf("a hidden-prefix change did not rebuild: %+v", got.Totals)
	}
	o.link(link1114{id: 51, acc: 2, node: n1002AarN, tier: account.TierVerified, method: account.MethodManual, created: time.Hour})
	o.srv.cfg.SetNodeBlacklist(append(o.srv.cfg.NodeBlacklist, pk1002(77)))
	if got, _ := o.owners(""); got.Totals.Links != 2 {
		t.Fatalf("a blacklist change did not rebuild: %+v", got.Totals)
	}
	o.link(link1114{id: 52, acc: 3, node: n1002AarN, tier: account.TierVerified, method: account.MethodManual, created: time.Hour})
	o.srv.ownerAnalyticsMu.Lock()
	o.srv.ownerAnalyticsAt = time.Now().Add(-ownerAnalyticsTTL - time.Second)
	o.srv.ownerAnalyticsMu.Unlock()
	if got, _ := o.owners(""); got.Totals.Links != 3 {
		t.Fatalf("an expired pass was served: %+v", got.Totals)
	}
}

// A self-reported owner's opt-in lists them, but the node page's "N
// verified owners" still counts verified owners only (#1018 decision 8).
func TestOwnerAnalytics1114_NodePageCountStaysVerified(t *testing.T) {
	o := ownersFixture1114(t)
	for _, c := range []struct {
		n, want int
	}{{n1002KbhK, 0}, {n1002AarC, 2}, {n1002AarStale, 0}} {
		var resp NodeOwnersResponse
		w := o.get("/api/nodes/" + pk1002(c.n) + "/owners")
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || resp.VerifiedOwners != c.want {
			t.Errorf("node %d: %s, want %d verified owners", c.n, w.Body, c.want)
		}
	}
}

// The response is named structs all the way down, with no account data.
func TestOwnerAnalytics1114_ResponseShape(t *testing.T) {
	forbidden := map[string]bool{"accountId": true, "displayName": true, "identityPubkey": true, "contactAdmin": true, "note": true,
		"linkId": true, "companionKey": true}
	seen := map[reflect.Type]bool{}
	var walk func(t2 reflect.Type, path string)
	walk = func(t2 reflect.Type, path string) {
		switch t2.Kind() {
		case reflect.Map, reflect.Interface:
			t.Errorf("%s is a %s", path, t2.Kind())
		case reflect.Slice, reflect.Array, reflect.Ptr:
			walk(t2.Elem(), path+"[]")
		case reflect.Struct:
			if t2.Name() == "" {
				t.Errorf("%s is an unnamed struct", path)
			}
			if seen[t2] {
				return
			}
			seen[t2] = true
			for i := 0; i < t2.NumField(); i++ {
				f := t2.Field(i)
				tag := strings.Split(f.Tag.Get("json"), ",")[0]
				if forbidden[tag] {
					t.Errorf("%s.%s is %q", path, f.Name, tag)
				}
				if tag == "" && !f.Anonymous {
					t.Errorf("%s.%s has no json tag", path, f.Name)
				}
				walk(f.Type, path+"."+f.Name)
			}
		}
	}
	walk(reflect.TypeOf(OwnerAnalyticsResponse{}), "OwnerAnalyticsResponse")
}

// The OpenAPI spec documents the route and its schema.
func TestOwnerAnalytics1114_OpenAPI(t *testing.T) {
	m, ok := routeDescriptions()["GET /api/analytics/owners"]
	if !ok || m.Response == nil || len(m.QueryParams) != 3 {
		t.Fatalf("route meta %+v", m)
	}
	s := componentSchemas()
	for _, name := range []string{"OwnerAnalyticsResponse", "PublicOwnerRow"} {
		if s[name] == nil {
			t.Errorf("no %s schema", name)
		}
	}
	b, _ := json.Marshal(s["OwnerAnalyticsResponse"])
	for _, want := range []string{`"manual"`, `"admin_login"`, `"coverage"`, `"completeness"`, `"activity"`} {
		if !strings.Contains(string(b), want) {
			t.Errorf("the schema lacks %s", want)
		}
	}
	if strings.Contains(string(b), "browser") || strings.Contains(m.Description, "browser") {
		t.Error("the docs still name the browser method")
	}
}

// linkID1114 is the id o.link gave link1114.id i.
func linkID1114(i int) string { return fmt.Sprintf("%032x", 0x1114000+i) }

// Owner decision N1 on the #1115 review: an opt-in given under the old
// "Show 'N verified owners'" label does not list its owner; the list starts
// empty. The aggregates and the node page's verified-owner count do not
// change. One link opted in again under the new label lists that link only.
// On a table from before the consent column, every opt-in is old-label.
func TestOwnerAnalytics1114_OldLabelOptInsAreNotListed(t *testing.T) {
	o := ownersFixture1114(t)
	before, _ := o.owners("")
	mustExec(t, o.srv.db, `UPDATE account_node_links SET show_public_consent = ?`, account.ConsentNodeCount)
	o.claims.invalidateOwners()
	got, body := o.owners("")
	if got.Owners.Total != 0 || len(got.Owners.Rows) != 0 || got.Totals.PublicOwners != 0 || got.Totals.PublicLinks != 0 {
		t.Fatalf("old-label opt-ins are listed: %+v %+v", got.Totals, got.Owners)
	}
	if strings.Contains(body, "Alpha") {
		t.Fatal("an old-label owner is named")
	}
	wantTotals := before.Totals
	wantTotals.PublicOwners, wantTotals.PublicLinks = 0, 0
	if got.Totals != wantTotals || got.Tiers != before.Tiers || got.Coverage.Overall != before.Coverage.Overall ||
		got.Completeness != before.Completeness || got.Activity != before.Activity {
		t.Fatalf("the aggregates changed: %+v, before %+v", got, before)
	}
	var page NodeOwnersResponse
	if w := o.get("/api/nodes/" + pk1002(n1002AarC) + "/owners"); json.Unmarshal(w.Body.Bytes(), &page) != nil || page.VerifiedOwners != 2 {
		t.Fatalf("the node page count changed: %s", w.Body)
	}
	// A opts KbhK in under the owner-list label: listed with that node only.
	mustExec(t, o.srv.db, `UPDATE account_node_links SET show_public_consent = ? WHERE link_id = ?`, account.ConsentOwnerList, linkID1114(2))
	o.claims.invalidateOwners()
	got, _ = o.owners("")
	if got.Owners.Total != 1 || got.Totals.PublicLinks != 1 || got.Owners.Rows[0].Name != "Alpha2" ||
		len(got.Owners.Rows[0].Nodes) != 1 || got.Owners.Rows[0].Nodes[0].PubKey != pk1002(n1002KbhK) {
		t.Fatalf("after one new-label opt-in: %+v", got.Owners)
	}
	// Test fixture only: the table as an ingestor older than #1114 left it.
	mustExec(t, o.srv.db, `ALTER TABLE account_node_links DROP COLUMN show_public_consent`)
	o.claims.invalidateOwners()
	got, _ = o.owners("")
	if got.Owners.Total != 0 || got.Totals.Links != before.Totals.Links {
		t.Fatalf("without the consent column: %+v %+v", got.Totals, got.Owners)
	}
}

// Owner decision N2 and review N3: the name comes from the newest served
// claim the owner saved through a link on a node they opted in to show.
// A newer claim on a node they did not opt in to show never names them;
// when the newest claim on a shown node has no contact text, the owner is
// anonymous, even with an older text on another of their nodes.
func TestOwnerAnalytics1114_NameOnlyFromShownNodesNewestClaim(t *testing.T) {
	o := ownersFixture1114(t)
	// A's newest claim on HvSande, which A does not show: A stays Alpha2.
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET details_in_force = 0 WHERE pubkey = ?`, pk1002(n1002HvSande))
	o.claim("b000000000000031", n1002HvSande, 1, time.Minute, func(r *claimRow898) { r.contactPublic = "Unshown" })
	got, body := o.owners("")
	if got.Owners.Rows[0].Name != "Alpha2" || strings.Contains(body, "Unshown") {
		t.Fatalf("A is named from a node A does not show: %q", got.Owners.Rows[0].Name)
	}
	// A's newest claim on the shown AarC has no contact text: anonymous,
	// although KbhK still has Alpha2.
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET details_in_force = 0 WHERE request_id = 'b000000000000001'`)
	o.claim("b000000000000032", n1002AarC, 1, time.Second, func(r *claimRow898) { r.antennaType = "omni" })
	got, body = o.owners("")
	if r := got.Owners.Rows[0]; !r.Anonymous || r.Name != "" || r.NodeCount != 2 || got.Owners.Named != 0 {
		t.Fatalf("A's newest claim has no contact, A is %+v", got.Owners)
	}
	if strings.Contains(body, "Alpha2") {
		t.Fatal("the older contact text still names A")
	}
	// A saves a contact again on KbhK, newer still: named by it.
	mustExec(t, o.srv.db, `UPDATE node_antenna_claims SET details_in_force = 0 WHERE request_id = 'b000000000000002'`)
	o.claim("b000000000000033", n1002KbhK, 1, time.Millisecond, func(r *claimRow898) { r.contactPublic = "Alpha3" })
	if got, _ = o.owners(""); got.Owners.Rows[0].Name != "Alpha3" {
		t.Fatalf("A is %q, want Alpha3", got.Owners.Rows[0].Name)
	}
}

// Review F2: an owner who edits a node again supersedes the older claim,
// and the ingestor's retireOthers (cmd/ingestor/antenna_claims.go) then
// rewrites its reviewed_at to the time it was retired. Every approved edit
// still counts once, at its edit time (proven_at): three link edits on one
// node in the week are three, and an advert claim proven 40 days ago and
// retired now is not in either window.
func TestOwnerAnalytics1114_SupersededEditsStillCount(t *testing.T) {
	o := ownersFixture1114(t)
	before, _ := o.owners("")
	o.supersedeEdits()
	got, _ := o.owners("")
	want := before.Activity
	want.Last7d.LinkEdits += 3
	want.Last30d.LinkEdits += 3
	want.Last7d.AdvertEdits++
	want.Last30d.AdvertEdits++
	if got.Activity != want {
		t.Fatalf("activity %+v, want %+v", got.Activity, want)
	}
}

// retire is retireOthers' details path for a claim keep just approved
// now: the other approved claims lose their details and contact, and
// those left with nothing in force are superseded now.
func (o *owners1114) retire(pk, keep string) {
	o.t.Helper()
	nowMs := o.now.UnixMilli()
	mustExec(o.t, o.srv.db, `UPDATE node_antenna_claims SET details_in_force = 0, contact_public = NULL
		WHERE pubkey = ? AND status = 'approved' AND request_id != ? AND details_in_force = 1`, pk, keep)
	mustExec(o.t, o.srv.db, `UPDATE node_antenna_claims SET status = 'superseded', reviewed_at = ?
		WHERE pubkey = ? AND status = 'approved' AND request_id != ? AND height_in_force = 0 AND details_in_force = 0`, nowMs, pk, keep)
	o.claims.invalidateOwners()
}

// supersedeEdits adds A's three link edits on Kbh K (3, 2 and 1 hour ago,
// b…040-042, each superseding the one before) and two advert edits on
// Christiansø (b…050 proven 40 days ago, b…051 a minute ago). Five claims
// end up superseded, all with reviewed_at = now.
func (o *owners1114) supersedeEdits() {
	o.t.Helper()
	kbh := pk1002(n1002KbhK)
	for i, ago := range []time.Duration{3 * time.Hour, 2 * time.Hour, time.Hour} {
		id := fmt.Sprintf("b00000000000004%d", i)
		o.claim(id, n1002KbhK, 1, ago, func(r *claimRow898) { r.contactPublic = "Alpha2" })
		o.retire(kbh, id)
	}
	chr := pk1002(n1002Chr)
	o.claim("b000000000000050", n1002Chr, 0, 40*24*time.Hour, func(r *claimRow898) { r.antennaType = "omni" })
	mustExec(o.t, o.srv.db, `UPDATE node_antenna_claims SET details_in_force = 0 WHERE request_id = 'b000000000000008'`)
	o.claim("b000000000000051", n1002Chr, 0, time.Minute, func(r *claimRow898) { r.antennaType = "panel" })
	o.retire(chr, "b000000000000051")
	var superseded int
	if err := o.srv.db.conn.QueryRow(`SELECT COUNT(*) FROM node_antenna_claims WHERE status = 'superseded'`).Scan(&superseded); err != nil || superseded != 5 {
		o.t.Fatalf("%d superseded claims (%v), want 5", superseded, err)
	}
}

// Review N9: a row's nodes are sorted by name, then key, whatever order
// the links come back in. The nodes' key order (Kbh K 7, Hvide Sande 10,
// Christiansø 17) is the reverse of their name order.
func TestOwnerAnalytics1114_RowNodesSorted(t *testing.T) {
	o := newOwners1114(t, true)
	v := account.TierVerified
	for i, n := range []int{n1002KbhK, n1002HvSande, n1002Chr} {
		o.link(link1114{id: 80 + i, acc: 13, node: n, tier: v, method: account.MethodManual, created: time.Hour, public: true})
	}
	got, _ := o.owners("")
	if len(got.Owners.Rows) != 1 {
		t.Fatalf("rows %+v", got.Owners.Rows)
	}
	var names []string
	for _, n := range got.Owners.Rows[0].Nodes {
		names = append(names, n.Name)
	}
	if strings.Join(names, ",") != "Christiansø,Hvide Sande,Kbh K" {
		t.Fatalf("nodes %q, want sorted by name", names)
	}
}

// Review N7: concurrent misses share one build. The first build is held
// until every request is waiting; all get the same pass.
func TestOwnerAnalytics1114_ConcurrentMissesBuildOnce(t *testing.T) {
	o := ownersFixture1114(t)
	const n = 8
	var builds atomic.Int32
	release := make(chan struct{})
	ownerAnalyticsBuildHook = func() {
		builds.Add(1)
		<-release
	}
	t.Cleanup(func() { ownerAnalyticsBuildHook = nil })
	passes := make(chan *ownerAnalyticsPass, n)
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		go func() {
			p, err := o.srv.ownerAnalytics(context.Background())
			passes <- p
			errs <- err
		}()
	}
	deadline := time.Now().Add(5 * time.Second)
	for builds.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond) // the other requests join the flight
	close(release)
	var first *ownerAnalyticsPass
	for i := 0; i < n; i++ {
		p, err := <-passes, <-errs
		if err != nil || p == nil {
			t.Fatalf("request %d: %v", i, err)
		}
		if first == nil {
			first = p
		} else if p != first {
			t.Fatal("two passes were built")
		}
	}
	if b := builds.Load(); b != 1 {
		t.Fatalf("%d builds for %d concurrent misses, want 1", b, n)
	}
	// A cancelled request does not fail the build it joined.
	o.claims.invalidateOwners()
	ctx, cancel := context.WithCancel(context.Background())
	release = make(chan struct{})
	ownerAnalyticsBuildHook = func() { cancel(); <-release }
	done := make(chan error, 1)
	go func() { _, err := o.srv.ownerAnalytics(ctx); done <- err }()
	if err := <-done; err == nil {
		t.Fatal("a cancelled request got an answer")
	}
	close(release)
	if p, err := o.srv.ownerAnalytics(context.Background()); err != nil || p == nil || p.base.Totals.Links == 0 {
		t.Fatalf("after a cancelled request: %v", err)
	}
}

// #1129: three companions are one owner, and no public response names an
// account's companions. Every account of the mixed fixture gets two more
// companions (keys that are no node, so any appearance is a leak); the
// public owner figures stay exactly as with one companion each, and no
// public owner, node or station response carries any companion key.
func TestOwnerAnalytics1129_CompanionsAreOneOwnerAndNeverPublic(t *testing.T) {
	strip := func(body string) string {
		var resp OwnerAnalyticsResponse
		json.Unmarshal([]byte(body), &resp)
		resp.GeneratedAt = ""
		b, _ := json.Marshal(resp)
		return string(b)
	}
	_, before := ownersFixture1114(t).owners("")

	o := ownersFixture1114(t)
	var companions []string
	rows, err := o.srv.db.conn.Query(`SELECT account_id, pubkey FROM account_identities`)
	if err != nil {
		t.Fatal(err)
	}
	type acct struct{ aid, pk string }
	var accts []acct
	for rows.Next() {
		var a acct
		rows.Scan(&a.aid, &a.pk)
		accts = append(accts, a)
	}
	rows.Close()
	if len(accts) < 5 {
		t.Fatalf("fixture has %d accounts", len(accts))
	}
	for i, a := range accts {
		companions = append(companions, a.pk)
		for j := 1; j <= 2; j++ {
			pk := fmt.Sprintf("c0ffee%02d%02d", i, j) + strings.Repeat("5a", 27)
			mustExec(t, o.srv.db, `INSERT INTO account_identities (identity_id, account_id, pubkey, label, added_at) VALUES (?, ?, ?, 'ZZLABEL', 2)`,
				fmt.Sprintf("%032x", 0x1129000+i*10+j), a.aid, pk)
			companions = append(companions, pk)
		}
	}
	_, after := o.owners("")
	if strip(after) != strip(before) {
		t.Fatalf("extra companions changed the public owner figures:\nbefore %s\nafter  %s", strip(before), strip(after))
	}
	paths := []string{"/api/analytics/owners", "/api/analytics/owners?sort=nodes", "/api/account/config"}
	for _, n := range []int{n1002AarC, n1002KbhK, n1002HvSande, n1002AarN, n1002Prefix, n1002AarStale, n1002AarRoom} {
		pk := pk1002(n)
		paths = append(paths, "/api/nodes/"+pk, "/api/nodes/"+pk+"/owners", "/api/nodes/"+pk+"/station")
	}
	for _, p := range paths {
		body := o.get(p).Body.String()
		if strings.Contains(body, "ZZLABEL") {
			t.Errorf("%s carries a companion label", p)
		}
		for _, c := range companions {
			// The fixture's own keys are zero-padded: only the full key
			// is distinctive there; the added ones are from their start.
			if strings.Contains(body, c) || (strings.HasPrefix(c, "c0ffee") && strings.Contains(body, c[:16])) {
				t.Errorf("%s carries companion %s…", p, c[:8])
			}
		}
	}
}
