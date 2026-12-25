package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

// #1389 M2 in the database: the runner writes each entry's explanation on
// its row (silence_groups.explanation, JSON) when it logs it; a log written
// before M2 gets the column, and its rows keep NULL ("not checked").

// stObserverKey is an observer whose id is its node's key, upper case as
// some observers report it; nodes keys are lower case.
const stObserverKey = "0B5E44E4F00D0B5E44E4F00D0B5E44E4F00D0B5E44E4F00D0B5E44E4F00D0B5E"

// observer adds the observer, last delivering at last, with its own node
// dLatKm north of the group (a companion, so the detector ignores it).
func (f *stRunFix) observer(dLatKm float64, last time.Time) {
	f.exec(`INSERT INTO observers (id, name, last_seen, last_packet_at) VALUES (?, 'obs', ?, ?)`,
		stObserverKey, last.Format(time.RFC3339), last.Format(time.RFC3339))
	f.exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, 'obs', 'companion', ?, ?, ?, ?)`,
		strings.ToLower(stObserverKey), stLat+dLatKm*stKm, stLon, last.Format(time.RFC3339), stBase.Format(time.RFC3339))
}

func (f *stRunFix) explanation(kind string) (silencetrial.Explanation, bool) {
	f.t.Helper()
	var raw sql.NullString
	if err := f.s.db.QueryRow(`SELECT explanation FROM silence_groups WHERE kind = ?`, kind).Scan(&raw); err != nil {
		f.t.Fatal(err)
	}
	var x silencetrial.Explanation
	if !raw.Valid {
		return x, false
	}
	if err := json.Unmarshal([]byte(raw.String), &x); err != nil {
		f.t.Fatalf("explanation %q: %v", raw.String, err)
	}
	return x, true
}

// stOneObserverScene: one observer hears every repeater of the scene and
// goes quiet with aaaa and bbbb at minute 100; cccc stopped at 95. (Had all
// three stopped in the same minute, the scene would stamp them in the same
// second through the one observer: one observation, one-packet.)
func stOneObserverScene(t *testing.T, observerKm float64) *stRunFix {
	f := newSTRunFix(t, nil)
	h := f.s.silenceHeardBy()
	f.onHeard = func(pk string, at time.Time) { h.note(pk, stObserverKey, at) }
	f.observer(observerKm, stBase.Add(100*time.Minute))
	f.scene(0, 170, map[string]int{"aaaa": 100, "bbbb": 100, "cccc": 95})
	return f
}

// The observer is 30 km from the group: its outage is not the group's
// cut, so it explains the entry; with no other observer near, coverage is
// thin too.
func TestSilenceTrialWritesTheExplanation1389(t *testing.T) {
	f := stOneObserverScene(t, 30)
	x, ok := f.explanation(silencetrial.KindGroup)
	if !ok {
		t.Fatal("the entry was logged without an explanation")
	}
	want := []string{silencetrial.ReasonObserverQuiet, silencetrial.ReasonThinCoverage}
	if !reflect.DeepEqual(x.Reasons, want) || x.CannotTell || x.QuietOnlyMembers != 3 {
		t.Fatalf("explanation = %+v, want reasons %v", x, want)
	}
	if len(x.QuietObservers) != 1 || x.QuietObservers[0].Observer != stObserverKey || x.QuietObservers[0].Near ||
		x.QuietObservers[0].LastPacketAt != stBase.Add(100*time.Minute).UnixMilli() {
		t.Fatalf("quiet observers = %+v", x.QuietObservers)
	}
	// Explained, it stays in the log, open like any other, to be scored.
	var state string
	if err := f.s.db.QueryRow(`SELECT state FROM silence_groups WHERE kind = 'group'`).Scan(&state); err != nil || state != silencetrial.StateOpen {
		t.Fatalf("state = %q (%v)", state, err)
	}
}

// The observer is in the town: it may be down in the same cut. The entry
// cannot tell, so it carries no reason and stays a candidate.
func TestSilenceTrialNearQuietObserverLeavesTheEntryACandidate1389(t *testing.T) {
	f := stOneObserverScene(t, 0.5)
	x, ok := f.explanation(silencetrial.KindGroup)
	if !ok || x.Explained() || !x.CannotTell || x.QuietOnlyMembers != 3 || len(x.QuietObservers) != 1 || !x.QuietObservers[0].Near {
		t.Fatalf("explanation = %+v (%v)", x, ok)
	}
}

func TestSilenceTrialNetworkWideEntryIsExplained1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	stop := map[string]int{}
	for _, pk := range []string{"aaaa", "bbbb", "cccc", "dddd"} {
		stop[pk] = 100
	}
	for i := 0; i < 17; i++ {
		stop[fmt.Sprintf("ctrl%02d", i)] = 100
	}
	f.scene(0, 160, stop)
	x, ok := f.explanation(silencetrial.KindNetworkWide)
	if !ok || !reflect.DeepEqual(x.Reasons, []string{silencetrial.ReasonNetworkWide}) {
		t.Fatalf("network-wide explanation = %+v (%v)", x, ok)
	}
}

// Without the observers table to read, the entry is still logged; its
// explanation is NULL, "not checked", never a wrong "no reason".
func TestSilenceTrialLogsTheEntryWhenTheObserversCannotBeRead1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	f.exec(`ALTER TABLE observers RENAME TO observers_gone`)
	f.scene(0, 170, stStop)
	if n := f.count(`SELECT COUNT(*) FROM silence_groups WHERE kind = 'group'`); n != 1 {
		t.Fatalf("entries = %d, want 1", n)
	}
	if _, ok := f.explanation(silencetrial.KindGroup); ok {
		t.Fatal("an entry whose observers could not be read must not claim an explanation")
	}
}

// A log an M1 build wrote has no explanation column: Init adds it, the old
// rows keep NULL, and a second Init changes nothing.
func TestSilenceTrialAddsTheExplanationColumnToAnM1Log1389(t *testing.T) {
	s := newTestStore(t)
	m1 := `CREATE TABLE silence_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, state TEXT NOT NULL,
		opened_at INTEGER NOT NULL, since INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT, repeaters INTEGER NOT NULL,
		sites INTEGER NOT NULL DEFAULT 0, still_heard INTEGER NOT NULL DEFAULT 0, spread_sec INTEGER NOT NULL DEFAULT 0,
		verdict TEXT NOT NULL DEFAULT '', verdict_at INTEGER)`
	if _, err := s.db.Exec(m1); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`INSERT INTO silence_groups (kind, state, opened_at, since, ended_at, repeaters, verdict) VALUES ('group', 'ended', ?, ?, ?, 3, 'false-alarm')`,
		stBase.UnixMilli(), stBase.UnixMilli(), stBase.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	r := newSilenceTrialRunner(s, stSettings(nil), ownertrend.Visibility{})
	r.now = func() time.Time { return stBase.Add(time.Hour) }
	for i := 0; i < 2; i++ {
		if err := r.Init(context.Background()); err != nil {
			t.Fatalf("Init %d: %v", i+1, err)
		}
	}
	var raw sql.NullString
	var verdict string
	if err := s.db.QueryRow(`SELECT explanation, verdict FROM silence_groups`).Scan(&raw, &verdict); err != nil {
		t.Fatal(err)
	}
	if raw.Valid || verdict != "false-alarm" {
		t.Fatalf("the M1 row = explanation %v verdict %q, want NULL and its verdict", raw, verdict)
	}
}

// The explanation reads the observers once, only when a group is logged:
// the observer join is a primary-key lookup per observer.
func TestSilenceTrialObserverReadUsesTheNodeKey1389(t *testing.T) {
	s := newTestStore(t)
	rows, err := s.db.Query(`EXPLAIN QUERY PLAN ` + silenceObserversQuery)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	joined := strings.Join(plan, " | ")
	if !strings.Contains(joined, "SEARCH n USING") {
		t.Fatalf("the node join must use the key, plan: %s", joined)
	}
}

// Review F3: when the observers cannot be read in the tick whose write
// fails too, the entry is explained when its write is retried.
func TestSilenceTrialExplainsARetriedEntry1389(t *testing.T) {
	f := newSTRunFix(t, nil)
	h := f.s.silenceHeardBy()
	f.onHeard = func(pk string, at time.Time) { h.note(pk, stObserverKey, at) }
	f.observer(30, stBase.Add(100*time.Minute))
	stop := map[string]int{"aaaa": 100, "bbbb": 100, "cccc": 95}
	f.scene(0, 165, stop)
	f.exec(`ALTER TABLE silence_groups RENAME TO silence_groups_away`)
	f.exec(`ALTER TABLE observers RENAME TO observers_away`)
	f.scene(166, 170, stop) // the group is logged while both are away
	f.exec(`ALTER TABLE silence_groups_away RENAME TO silence_groups`)
	f.exec(`ALTER TABLE observers_away RENAME TO observers`)
	f.scene(171, 171, stop)
	x, ok := f.explanation(silencetrial.KindGroup)
	if !ok || len(x.Reasons) == 0 || x.Reasons[0] != silencetrial.ReasonObserverQuiet {
		t.Fatalf("the retried entry = %+v (%v), want it explained", x, ok)
	}
}
