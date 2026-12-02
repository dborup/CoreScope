package main

// #1030 M4 — postnummer links: /p?postnr=<code> and its card,
// /api/dagi/postnummer/{code}/card.png, now that postnumre are clipped to
// land (#1032). The page and the card are M1-M3's (area_share.go,
// area_card.go); what is new is the postnummer's name ("7620 Lemvig"; a
// street-postcode group by its code range) and the group card drawing
// every member's rings.

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/dhm"
)

// A single postnummer is "<code> <name>"; a street-postcode group is its
// code range and name, whichever member the link names, and its canonical
// key is the group's.
func TestAreaSharePostnummer_Names(t *testing.T) {
	idx := dagiIndexOrNil()
	for _, c := range []struct{ code, key, name, kind string }{
		{"7620", "7620", "7620 Lemvig", "Postnummer in Denmark"},
		{"8000", "8000", "8000 Aarhus C", "Postnummer in Denmark"},
		{"1050", "1050", "1050–1473 København K", "Postnummer group in Denmark"},
		{"1473", "1050", "1050–1473 København K", "Postnummer group in Denmark"},
		{"1800", "1800", "1800–1974 Frederiksberg C", "Postnummer group in Denmark"},
	} {
		as, ok := resolveArea(idx, sharedArea{DagiPostnummer, c.code})
		if !ok {
			t.Fatalf("%s: not found", c.code)
		}
		if as.key != c.key || as.in.Name != c.name || as.kind != c.kind || as.in.Kind != c.kind || as.in.Layer != "Postnummer" {
			t.Errorf("%s: key %q name %q kind %q/%q layer %q; want %q %q %q", c.code, as.key, as.in.Name, as.kind, as.in.Kind, as.in.Layer, c.key, c.name, c.kind)
		}
	}
}

// The group's members are every postnummer with its filter key, by code;
// a postnummer of its own is its own only member.
func TestAreaSharePostnummer_Members(t *testing.T) {
	li := &dagiIndexOrNil().layers[DagiPostnummer]
	for key, want := range map[string]int{"1050": 232, "7620": 1} {
		got := li.members(key)
		n := 0
		for i := range li.features {
			if li.features[i].key == key {
				n++
			}
		}
		if len(got) != want || n != want {
			t.Errorf("%s: %d members, %d features keyed so; want %d", key, len(got), n, want)
		}
		for j := 1; j < len(got); j++ {
			if li.features[got[j-1]].area.Code >= li.features[got[j]].area.Code {
				t.Fatalf("%s: members not in code order", key)
			}
		}
		for _, i := range got {
			if li.features[i].key != key {
				t.Errorf("%s: member %s has key %s", key, li.features[i].area.Code, li.features[i].key)
			}
		}
	}
	if li.members("9999") != nil || li.members("1051") != nil {
		t.Error("members of an unknown key or a member code that is no key")
	}
}

// The group card draws every member's rings, whichever member the card
// path names; a single postnummer draws its own.
func TestAreaSharePostnummer_CardDrawsEveryMember(t *testing.T) {
	e := newCardWorld(t, cfg1030(), false) // the card route is RegisterRoutes'

	li := &dagiIndexOrNil().layers[DagiPostnummer]
	wantRings := func(key string) int {
		n := 0
		for i := range li.features {
			if li.features[i].key == key {
				n += len(li.features[i].rings)
			}
		}
		return n
	}
	for path, key := range map[string]string{
		"/api/dagi/postnummer/1051/card.png": "1050",
		"/api/dagi/postnummer/1050/card.png": "1050",
		"/api/dagi/postnummer/7620/card.png": "7620",
	} {
		var drawn areacard.AreaCardInput
		e.srv.areaCards.cache = dhm.NewCache[areaCardKey](areaCardCacheEntries, areaCardCacheEntries*areaCardBytesPerEntry, areaCardCacheTTL)
		e.srv.areaCards.render = func(in areacard.AreaCardInput, o areacard.Options) ([]byte, error) {
			drawn = in
			return areacard.Render(in, o)
		}
		if w := e.get(path); w.Code != 200 || w.Header().Get("Content-Type") != "image/png" {
			t.Fatalf("%s: %d %q", path, w.Code, w.Header().Get("Content-Type"))
		}
		if want := wantRings(key); len(drawn.Rings) != want || want == 0 {
			t.Errorf("%s: %d rings drawn, want %d (every member of %s)", path, len(drawn.Rings), want, key)
		}
	}
}

// The page names the group's card by the group key, so every member's
// link is one card and one cache entry.
func TestAreaSharePostnummer_OneCardPerGroup(t *testing.T) {
	e := newAreaShareEnv(t, true, nil, nil)
	a := mustMeta(t, e.get("/p?postnr=1051").Body.String(), "og:image")
	b := mustMeta(t, e.get("/p?postnr=1473").Body.String(), "og:image")
	if a != b || !strings.Contains(a, "/api/dagi/postnummer/1050/card.png?v=") {
		t.Fatalf("og:image %q and %q", a, b)
	}
}

// 7620 Lemvig's card shows land: the rings the card fits are inside
// Lemvig Kommune's box (one 225 m simplification step of slack), where
// before the clip (#1032) they ran ~60 km into the North Sea.
func TestAreaSharePostnummer_LemvigOnLand(t *testing.T) {
	idx := dagiIndexOrNil()
	srv := &Server{}
	post, ok := srv.resolveAreaShare(idx, sharedArea{DagiPostnummer, "7620"}, true)
	if !ok {
		t.Fatal("7620 not found")
	}
	kom, ok := srv.resolveAreaShare(idx, sharedArea{DagiKommune, "0665"}, true)
	if !ok {
		t.Fatal("0665 not found")
	}
	pb, kb := ringsBox(post.in.Rings), ringsBox(kom.in.Rings)
	const slack = 400 // Q units (1e-5°): about 250 m east-west, 450 m north-south
	if pb[0] < kb[0]-slack || pb[1] < kb[1]-slack || pb[2] > kb[2]+slack || pb[3] > kb[3]+slack {
		t.Errorf("7620's box %v leaves Lemvig Kommune's %v", pb, kb)
	}
}

// ringsBox is [minLon, minLat, maxLon, maxLat] in Q units.
func ringsBox(rs []areacard.Ring) [4]int32 {
	b := [4]int32{1 << 30, 1 << 30, -1 << 30, -1 << 30}
	for _, r := range rs {
		for _, p := range r {
			// (the package's min and max take ints)
			if p.Lon < b[0] {
				b[0] = p.Lon
			}
			if p.Lat < b[1] {
				b[1] = p.Lat
			}
			if p.Lon > b[2] {
				b[2] = p.Lon
			}
			if p.Lat > b[3] {
				b[3] = p.Lat
			}
		}
	}
	return b
}

// The counts are the postnummer's slot in the published #1002 snapshot,
// by its filter key: a group member's link counts the whole group.
func TestAreaSharePostnummer_Counts(t *testing.T) {
	w := newCardWorld(t, cfg1030(), true)
	seedRoster1030(t, w)
	w.addTx(30*time.Minute, 2, []obs1002{obsNamed(n1002AarC), obsNamed(n1002AarN)})
	w.recompute()
	for q, want := range map[string]string{
		// Aarhus N: a repeater and an observer that heard something.
		"postnr=8200": "Active / total: 1 / 1 repeaters, 0 / 0 companions, 0 / 0 room servers, 1 / 1 observers (24 h)",
		// Kbh K, in the 1050 group, named by another member's code.
		"postnr=1051": "Active / total: 1 / 1 repeaters, 0 / 0 companions, 0 / 0 room servers, 0 / 0 observers (24 h)",
	} {
		body := w.get("/p?" + q).Body.String()
		if desc := mustMeta(t, body, "og:description"); !strings.Contains(desc, want) {
			t.Errorf("%s: description %q lacks %q", q, desc, want)
		}
		if alt := mustMeta(t, body, "og:image:alt"); !strings.Contains(alt, want) {
			t.Errorf("%s: alt %q lacks %q", q, alt, want)
		}
	}
}

// BenchmarkShareAreaPostnummer is the page for a postnummer and for a
// group member: the same cost class as a kommune (BenchmarkShareArea),
// the group's name from its precomputed member list, no scan.
func BenchmarkShareAreaPostnummer(b *testing.B) {
	e := newAreaShareEnv(b, true, nil, nil)
	for _, target := range []string{"/p?kommune=0665", "/p?postnr=7620", "/p?postnr=1051"} {
		b.Run(target, func(b *testing.B) {
			req := httptest.NewRequest("GET", "http://example.test"+target, nil)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				e.router.ServeHTTP(httptest.NewRecorder(), req)
			}
		})
	}
}
