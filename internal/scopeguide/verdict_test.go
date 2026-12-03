package scopeguide

import (
	"reflect"
	"testing"
)

// Positions used below.
var (
	odense = struct{ lat, lon float64 }{55.3959, 10.3883} // 5000, dk-fyn-odense + dk-fyn
	aarhus = struct{ lat, lon float64 }{56.1629, 10.2039} // 8000, regions only
	frb    = struct{ lat, lon float64 }{55.6785, 12.5328} // 2000 Frederiksberg
)

func recAt(t *testing.T, lat, lon float64, code string) Recommendation {
	t.Helper()
	r := mustGuide(t).Recommend(lat, lon, code)
	if !r.Covered {
		t.Fatalf("%s not covered", code)
	}
	return r
}

// The M0 findings, one case each. Every result is neutral information:
// the verdict never says "wrong", it says how the node's scopes relate to
// the recommendation for its position.
func TestCompareDefaultScope(t *testing.T) {
	g := mustGuide(t)
	fyn := recAt(t, odense.lat, odense.lon, "5000")
	cases := []struct {
		name      string
		rec       Recommendation
		def       string
		undecoded bool
		want      DefaultStatus
		wantScope string
	}{
		{"default #dk is the recommended default", fyn, "#dk", false, DefaultRecommended, "dk"},
		{"without # it is the same scope", fyn, "dk", false, DefaultRecommended, "dk"},
		{"local region scope covering the position", fyn, "#dk-fyn-odense", false, DefaultInList, "dk-fyn-odense"},
		{"local postal scope covering the position", fyn, "#dk5000", false, DefaultInList, "dk5000"},
		{"neighbour prefix layer is recommended here", fyn, "#dk52", false, DefaultInList, "dk52"},
		{"neighbour postnummer: a meshguide scope, not recommended here", fyn, "#dk5200", false, DefaultOtherMeshguide, "dk5200"},
		{"another region's scope", recAt(t, aarhus.lat, aarhus.lon, "8000"), "#dk-sjl", false, DefaultOtherMeshguide, "dk-sjl"},
		{"Copenhagen-style postal name meshguide does not have", recAt(t, frb.lat, frb.lon, "2000"), "#dk2100", false, DefaultNotMeshguide, "dk2100"},
		{"name not among meshguide's scopes", fyn, "#dk-kb", false, DefaultNotMeshguide, "dk-kb"},
		{"case matters: #DK is not dk", fyn, "#DK", false, DefaultNotMeshguide, "DK"},
		{"no scoped advert seen", fyn, "", false, DefaultNone, ""},
		{"firmware's no-default sentinel", fyn, "*", false, DefaultNone, ""},
		{"scoped advert whose name this instance cannot decode", fyn, "", true, DefaultUndecoded, ""},
		{"undecoded wins over a stale column value", fyn, "#dk", true, DefaultUndecoded, ""},
	}
	for _, c := range cases {
		v := g.Compare(c.rec, Node{Role: "repeater", DefaultScope: c.def, DefaultUndecoded: c.undecoded})
		if !v.Applicable || v.Default.Status != c.want || v.Default.Scope != c.wantScope {
			t.Errorf("%s: %+v", c.name, v.Default)
		}
	}
}

func TestCompareConfiguredList(t *testing.T) {
	g := mustGuide(t)
	fyn := recAt(t, odense.lat, odense.lon, "5000")
	aar := recAt(t, aarhus.lat, aarhus.lon, "8000")

	t.Run("no report", func(t *testing.T) {
		v := g.Compare(fyn, Node{Role: "repeater"})
		if v.List.Reported || v.List.NotListed != nil || v.List.Listed != nil {
			t.Errorf("%+v", v.List)
		}
	})
	t.Run("the full recommended list", func(t *testing.T) {
		v := g.Compare(aar, Node{Role: "room", ConfiguredReported: true, Configured: "*,#eu,#europe,#dk,#dk-aarhus,#dk-mj,#dk-oj,#dk-jylland"})
		l := v.List
		if !l.Reported || !l.Wildcard || len(l.NotListed) != 0 || len(l.OtherMeshguide) != 0 || len(l.NotMeshguide) != 0 ||
			!reflect.DeepEqual(l.Listed, []string{"eu", "europe", "dk", "dk-aarhus", "dk-mj", "dk-oj", "dk-jylland"}) {
			t.Errorf("%+v", l)
		}
	})
	t.Run("list without dk", func(t *testing.T) {
		v := g.Compare(aar, Node{Role: "repeater", ConfiguredReported: true, Configured: "#eu,#europe,#dk-aarhus,#dk-mj,#dk-oj,#dk-jylland"})
		if !reflect.DeepEqual(v.List.NotListed, []Scope{{"dk", KindFixed}}) {
			t.Errorf("%+v", v.List.NotListed)
		}
	})
	t.Run("list without a covering region scope", func(t *testing.T) {
		v := g.Compare(aar, Node{Role: "repeater", ConfiguredReported: true, Configured: "#eu,#europe,#dk,#dk-aarhus,#dk-oj,#dk-jylland"})
		if !reflect.DeepEqual(v.List.NotListed, []Scope{{"dk-mj", KindRegion}}) {
			t.Errorf("%+v", v.List.NotListed)
		}
	})
	t.Run("postal layers not listed, other region and unknown names", func(t *testing.T) {
		v := g.Compare(fyn, Node{Role: "repeater", ConfiguredReported: true, Configured: "#eu,#europe,#dk,#dk-fyn,#dk-fyn-odense,#dk5,#dk-sjl,#dk-kb,#europa,#dk-kb,$priv"})
		l := v.List
		wantNot := []Scope{{"dk50", KindPostal}, {"dk52", KindPostal}, {"dk53", KindPostal}, {"dk54", KindPostal}, {"dk500", KindPostal}, {"dk5000", KindPostal}}
		if !reflect.DeepEqual(l.NotListed, wantNot) {
			t.Errorf("NotListed %+v", l.NotListed)
		}
		if !reflect.DeepEqual(l.OtherMeshguide, []string{"dk-sjl"}) {
			t.Errorf("OtherMeshguide %v", l.OtherMeshguide)
		}
		if !reflect.DeepEqual(l.NotMeshguide, []string{"dk-kb", "europa", "$priv"}) {
			t.Errorf("NotMeshguide %v", l.NotMeshguide)
		}
		if l.Wildcard {
			t.Error("wildcard")
		}
	})
	t.Run("reported empty list: everything recommended is not listed", func(t *testing.T) {
		v := g.Compare(aar, Node{Role: "repeater", ConfiguredReported: true, Configured: ""})
		if !v.List.Reported || len(v.List.NotListed) != 7 || v.List.NotListed[0] != (Scope{"eu", KindFixed}) {
			t.Errorf("%+v", v.List)
		}
	})
}

// Repeaters and rooms only, and only with a recommendation (a position in a
// DAGI postnummer).
func TestCompareApplicability(t *testing.T) {
	g := mustGuide(t)
	fyn := recAt(t, odense.lat, odense.lon, "5000")
	for _, role := range []string{"repeater", "room", "Repeater"} {
		if v := g.Compare(fyn, Node{Role: role, DefaultScope: "#dk"}); !v.Applicable || v.NotApplicable != "" {
			t.Errorf("%s: %+v", role, v)
		}
	}
	for _, role := range []string{"companion", "sensor", ""} {
		v := g.Compare(fyn, Node{Role: role, DefaultScope: "#dk"})
		if v.Applicable || v.NotApplicable != NotApplicableRole || v.Default.Status != "" || v.Recommendation.Covered {
			t.Errorf("%s: %+v", role, v)
		}
	}
	outside := g.Recommend(55.605, 13.0038, "")
	v := g.Compare(outside, Node{Role: "repeater", DefaultScope: "#se"})
	if v.Applicable || v.NotApplicable != NotApplicableOutside || v.Default.Status != "" {
		t.Errorf("outside: %+v", v)
	}
}

// Compare is pure: it does not mutate the recommendation it is given, and
// the same input gives the same output.
func TestComparePure(t *testing.T) {
	g := mustGuide(t)
	fyn := recAt(t, odense.lat, odense.lon, "5000")
	before := append([]Scope(nil), fyn.Scopes...)
	n := Node{Role: "repeater", DefaultScope: "#dk5200", ConfiguredReported: true, Configured: "#dk,#dk-kb"}
	a, b := g.Compare(fyn, n), g.Compare(fyn, n)
	if !reflect.DeepEqual(a, b) || !reflect.DeepEqual(fyn.Scopes, before) {
		t.Error("Compare is not pure")
	}
}
