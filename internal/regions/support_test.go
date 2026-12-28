package regions

import (
	"testing"
	"time"
)

// Test only precomputed synthetic label candidates. No packet/key generation
// or search is needed to exercise how passive analytics handles ambiguity.
func TestSupportChoiceUsesSoleSupportedPrecomputedLabel(t *testing.T) {
	set := &ScopeSupport{names: map[string]struct{}{"#a": {}, "#c": {}}}
	for _, tc := range []struct {
		names []string
		want  string
	}{
		{nil, ""},
		{[]string{"#b"}, "#b"},
		{[]string{"#a", "#b"}, "#a"},
		{[]string{"#b", "#a"}, "#a"},
		{[]string{"#a", "#c", "#b"}, ""},
		{[]string{"#b", "#d"}, ""},
	} {
		var c SupportChoice
		for _, n := range tc.names {
			c.Add(set, n)
		}
		if got := c.Name(); got != tc.want {
			t.Errorf("%v: got %q want %q", tc.names, got, tc.want)
		}
	}
}

func TestScopeSupportCacheFailsClosedAndReusesEqualSets(t *testing.T) {
	var cache SupportCache
	now := time.Date(2026, 12, 24, 21, 0, 0, 0, time.UTC)
	if got, current := cache.Current(now); current || got.Has("#a") {
		t.Fatal("startup must not pretend to have evidence")
	}
	set := &ScopeSupport{names: map[string]struct{}{"#a": {}}}
	cache.Publish(set, now.Add(time.Minute))
	copySet := &ScopeSupport{names: map[string]struct{}{"#a": {}}}
	cache.Publish(copySet, now.Add(time.Minute))
	if got, current := cache.Current(now); !current || got != set || !got.Has("#a") || got.Has("#b") {
		t.Fatal("current snapshot must be immutable and reuse its identity")
	}
	if got, current := cache.Current(now.Add(time.Minute)); current || got.Has("#a") {
		t.Fatal("expired evidence must not still name a label")
	}
	cache.Publish(nil, now.Add(time.Minute))
	if got, current := cache.Current(now); !current || got.Has("#a") {
		t.Fatal("a failed refresh caches abstention, not stale evidence")
	}
}
