package account

import "testing"

// A repeater or room is always linkable; a companion only while it is a
// Scout; a sensor, an unknown role or none never.
func TestLinkableRole(t *testing.T) {
	cases := []struct {
		role  string
		scout bool
		want  bool
	}{
		{"repeater", false, true},
		{"repeater", true, true},
		{"room", false, true},
		{"Room", false, true},
		{"companion", false, false},
		{"companion", true, true},
		{"COMPANION", true, true},
		{"sensor", true, false},
		{"none", true, false},
		{"", true, false},
	}
	for _, c := range cases {
		if got := LinkableRole(c.role, c.scout); got != c.want {
			t.Errorf("LinkableRole(%q, %v) = %v, want %v", c.role, c.scout, got, c.want)
		}
	}
}

// The cutoff is ScoutSignInBlockDays before now, in Unix seconds, so a
// status at the cutoff still blocks and one a second before it does not.
func TestScoutSignInCutoff(t *testing.T) {
	nowMs := int64(1_800_000_000_123)
	want := int64(1_800_000_000) - ScoutSignInBlockDays*86400
	if got := ScoutSignInCutoff(nowMs); got != want {
		t.Fatalf("cutoff %d, want %d", got, want)
	}
	if ScoutSignInBlockDays < 1 {
		t.Fatal("a Scout's key must be blocked for at least a day")
	}
}

// The two queries read both spellings of the id (ids are stored as their
// topics spell them) and the sign-in query falls back to downlink_at where
// the database has no downlink_seen_at yet.
func TestScoutSQL(t *testing.T) {
	if ScoutNowSQL != `SELECT EXISTS(SELECT 1 FROM observers WHERE id IN (?, ?) AND downlink_state IS NOT NULL)` {
		t.Fatalf("ScoutNowSQL %q", ScoutNowSQL)
	}
	if ScoutShownSQL != `SELECT EXISTS(SELECT 1 FROM observers WHERE id IN (?, ?) AND downlink_state IS NOT NULL AND downlink_state <> 'off')` {
		t.Fatalf("ScoutShownSQL %q", ScoutShownSQL)
	}
	if got := ScoutSinceSQL(true); got != `SELECT EXISTS(SELECT 1 FROM observers WHERE id IN (?, ?) AND MAX(COALESCE(downlink_seen_at, 0), COALESCE(downlink_at, 0)) >= ?)` {
		t.Fatalf("ScoutSinceSQL(true) %q", got)
	}
	if got := ScoutSinceSQL(false); got != `SELECT EXISTS(SELECT 1 FROM observers WHERE id IN (?, ?) AND downlink_at >= ?)` {
		t.Fatalf("ScoutSinceSQL(false) %q", got)
	}
	if IdentityRefusalText(RefusalScout) == "" {
		t.Fatal("RefusalScout has no text")
	}
}
