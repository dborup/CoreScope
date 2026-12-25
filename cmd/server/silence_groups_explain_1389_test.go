package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// #1389 M2: the admin read serves each entry's explanation (what else could
// explain it, as the ingestor found when it logged it) and whether a reason
// explains it away. An explained entry is still served and can be scored.
// An entry logged before M2 has none ("not checked"), and a log an M1 build
// wrote, without the column, is still served.

func stGetLog(t *testing.T, f *stServerFix) SilenceGroupsResponse {
	t.Helper()
	w := f.do("GET", "/api/admin/silence-groups", strongTestKey, "")
	var resp SilenceGroupsResponse
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &resp) != nil {
		t.Fatalf("admin read = %d %s", w.Code, w.Body)
	}
	if strings.Contains(strings.ToLower(w.Body.String()), "power") {
		t.Fatalf("the log must never carry power classes: %s", w.Body)
	}
	return resp
}

func TestSilenceGroupsServeTheExplanation1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	// A third entry that a reason explains away; its verdict can still be
	// given.
	f.exec(`INSERT INTO silence_groups (kind, state, opened_at, since, ended_at, end_reason, repeaters, sites, explanation)
		VALUES ('group', 'ended', ?, ?, ?, 'heard-again', 4, 2, ?)`, stT0.Add(2*time.Hour).UnixMilli(), stT0.Add(time.Hour).UnixMilli(),
		stT0.Add(3*time.Hour).UnixMilli(), `{"reasons":["observer-quiet","thin-coverage","power-cut"],"quietObservers":[{"observer":"obs-far","lastPacketAt":1,"near":false,"onlyMembers":4}],"quietOnlyMembers":4,"nearbyObservers":0}`)
	resp := stGetLog(t, f)
	if len(resp.Groups) != 3 {
		t.Fatalf("groups = %d", len(resp.Groups))
	}
	explained, open, wide := resp.Groups[0], resp.Groups[1], resp.Groups[2]

	x := explained.Explanation
	if !explained.Explained || x == nil || strings.Join(x.Reasons, ",") != "observer-quiet,thin-coverage" {
		t.Fatalf("explained entry = %+v %+v (an unknown reason is dropped)", explained, x)
	}
	if len(x.QuietObservers) != 1 || x.QuietObservers[0].Observer != "obs-far" || x.QuietObservers[0].Near ||
		x.QuietObservers[0].OnlyMembers != 4 || x.QuietObservers[0].LastPacketAt != "1970-01-01T00:00:00Z" || x.QuietOnlyMembers != 4 || x.CannotTell {
		t.Fatalf("explained entry's explanation = %+v", x)
	}

	// The open group: an observer near it went quiet, so it cannot tell;
	// no reason, a candidate.
	x = open.Explanation
	if open.Explained || x == nil || x.Reasons == nil || len(x.Reasons) != 0 || !x.CannotTell || x.QuietOnlyMembers != 2 || x.NearbyObservers != 1 {
		t.Fatalf("open entry = explained %v, %+v", open.Explained, x)
	}
	if len(x.QuietObservers) != 1 || x.QuietObservers[0].Observer != "obs-north" || !x.QuietObservers[0].Near ||
		x.QuietObservers[0].LastPacketAt != stT0.Add(5*time.Minute).Format(time.RFC3339) {
		t.Fatalf("open entry's quiet observers = %+v", x.QuietObservers)
	}
	if x.QuietObservers == nil {
		t.Fatal("empty lists must be [] not null")
	}

	if !wide.Explained || wide.Explanation == nil || strings.Join(wide.Explanation.Reasons, ",") != "network-wide" ||
		wide.Explanation.QuietObservers == nil || len(wide.Explanation.QuietObservers) != 0 {
		t.Fatalf("network-wide entry = %+v %+v", wide, wide.Explanation)
	}

	// Explained entries are scored like any other.
	if w := f.do("POST", "/api/admin/silence-groups/3/verdict", strongTestKey, `{"verdict":"false-alarm"}`); w.Code != 202 {
		t.Fatalf("verdict on an explained entry = %d %s", w.Code, w.Body)
	}
}

// An entry logged before M2, or whose observers could not be read, has no
// explanation: not checked, and not explained.
func TestSilenceGroupsEntryWithoutExplanationIsNotChecked1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	f.exec(`UPDATE silence_groups SET explanation = NULL WHERE id = 2`)
	f.exec(`UPDATE silence_groups SET explanation = 'not json' WHERE id = 1`)
	resp := stGetLog(t, f)
	for _, g := range resp.Groups {
		if g.Explained || g.Explanation != nil {
			t.Fatalf("entry %s = explained %v %+v, want not checked", g.ID, g.Explained, g.Explanation)
		}
	}
}

// A log an M1 build wrote has no explanation column until the ingestor's
// next start with the trial on; it is still served.
func TestSilenceGroupsServeAnM1LogWithoutTheColumn1389(t *testing.T) {
	f := newSTServerFix(t, true, true)
	f.seed()
	f.exec(`ALTER TABLE silence_groups DROP COLUMN explanation`)
	resp := stGetLog(t, f)
	if len(resp.Groups) != 2 || len(resp.Groups[0].Members) != 3 {
		t.Fatalf("groups = %+v", resp.Groups)
	}
	for _, g := range resp.Groups {
		if g.Explained || g.Explanation != nil {
			t.Fatalf("entry %s of an M1 log = %+v", g.ID, g.Explanation)
		}
	}
}
