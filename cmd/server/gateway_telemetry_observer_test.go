package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// The Scout's list: who is listed, what is
// left out without a word, the observer not checked, the key in any
// case, the guards, the cap and the order, and the reads it makes.

// scoutPath is the Scout's list of an observer key, as the page asks it.
func scoutPath(key string) string { return "/api/gateway/telemetry/observer/" + key }

// scoutList reads the Scout's list signed out (the public answer) and
// decodes a 200; every answer, 404 included, is no-store.
func (e *gwTelEnv) scoutList(key string) (*httptest.ResponseRecorder, GatewayTelemetryObserverRepeaters) {
	e.t.Helper()
	w := e.req("GET", scoutPath(key), "")
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		e.t.Fatalf("%s: Cache-Control %q", key, cc)
	}
	var got GatewayTelemetryObserverRepeaters
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
	}
	return w, got
}

// scoutOptIn opts pk in through observer as the ingestor would, with its
// last answer at lastOK (nil before the first).
func (e *gwTelEnv) scoutOptIn(pk, observer string, lastOK interface{}) {
	e.t.Helper()
	now := e.clock.Unix()
	e.seedNode(pk, accAID, observer, now-3600, now-60, lastOK, nil, nil, nil)
	if lastOK != nil { // that answer came through this observer
		e.setLastOKObserver(pk, observer)
	}
}

// setLastOKObserver writes the observer the last answer's request went
// through, as the ingestor does when it stores an answer.
func (e *gwTelEnv) setLastOKObserver(pk string, observer interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`UPDATE gateway_telemetry_nodes SET last_ok_observer = ? WHERE pubkey = ?`, observer, pk); err != nil {
		e.t.Fatal(err)
	}
}

// scoutPubkeys is the keys of a list, in its order.
func scoutPubkeys(l GatewayTelemetryObserverRepeaters) []string {
	out := []string{}
	for _, r := range l.Repeaters {
		out = append(out, r.Pubkey)
	}
	return out
}

// emptyScoutBody is the answer for an unknown key, and for one with nothing
// to show and no request through it in the last hour: never null, never
// a count of repeaters.
const emptyScoutBody = `{"repeaters":[],"schedule":` + defaultScheduleJSON + `,"lastHour":0,` + noAirtimeJSON + `}` + "\n"

// noAirtimeJSON is MeshView's airtime through an observer it sent nothing
// through in the last 24 h, with no airtime of its own to compare.
const noAirtimeJSON = `"airtime":{"dayMs":0,"share":null}`

// Only the repeaters opted in through this observer, by name, each with its
// key, its name and its last answer (null before the first); nothing of
// the opt-in's other fields, and nothing of another observer's repeaters.
func TestGatewayTelemetryObserver_ListsItsRepeaters(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	valley, ridge, other := pk789("2"), pk789("3"), pk789("4")
	e.addNode(valley, "Valley", "repeater", false)
	e.addNode(ridge, "ridge", "repeater", false)
	e.addNode(other, "Other's", "repeater", false)
	e.scoutOptIn(e.target, gwTestObserver, now-55)
	e.scoutOptIn(valley, gwTestObserver, nil) // opted in, no reading yet
	e.scoutOptIn(ridge, gwTestObserver, now-7200)
	e.scoutOptIn(other, strings.Repeat("C1", 32), now-30) // through another observer
	e.seedReading(e.target, now-55, "voltage", 1, 3.7)
	w, got := e.scoutList(gwTestObserver)
	lastHill, lastRidge := now-55, now-7200
	want := atDefaults(now, GatewayTelemetryObserverRepeaters{Repeaters: []GatewayTelemetryObserverRepeater{
		{Pubkey: e.target, Name: "Hilltop", LastOkAt: &lastHill, Hops: noHops},
		{Pubkey: ridge, Name: "ridge", LastOkAt: &lastRidge, Hops: noHops}, // by name, case ignored
		{Pubkey: valley, Name: "Valley", Hops: noHops},
	}})
	if w.Code != http.StatusOK || !reflect.DeepEqual(got, want) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if !strings.Contains(w.Body.String(), `{"pubkey":"`+valley+`","name":"Valley","lastOkAt":null,"hops":[],"intervalMinutes":60,"backedOff":false,"lastTryAt":`+jsonInt(now-60)+`,"nextAt":`+jsonInt(now+3540)+`}`) {
		t.Fatalf("no reading yet: lastOkAt is not null: %s", w.Body)
	}
	for _, secret := range []string{other, "Other's", accAID, gwTestObserver, "Bench", `"observer"`, `"enabledAt"`, `"lastError"`, `"followUps"`} {
		if strings.Contains(w.Body.String(), secret) {
			t.Fatalf("the list shows %s: %s", secret, w.Body)
		}
	}
	// The other observer lists its own one only.
	if w, got := e.scoutList(strings.Repeat("C1", 32)); w.Code != http.StatusOK || !reflect.DeepEqual(scoutPubkeys(got), []string{other}) {
		t.Fatalf("the other observer: %d %s", w.Code, w.Body)
	}
}

// A time on the list is the last answer to a request sent through this
// observer: after the owner moves the repeater to it, or turns telemetry
// off and on again, the list shows none until the first answer through it
// (an answer through the observer before, even one that comes after the
// move, is not this observer's). The node page keeps the repeater's last
// answer, whichever observer it came through.
func TestGatewayTelemetryObserver_TimeOnlyFromAnAnswerThroughIt(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	before := strings.Repeat("C1", 32)
	moved, again := pk789("2"), pk789("3")
	e.addNode(moved, "Moved", "repeater", false)
	e.addNode(again, "Again", "repeater", false)
	e.scoutOptIn(e.target, gwTestObserver, now-55) // answered through it
	e.scoutOptIn(moved, gwTestObserver, now-30)    // moved here; its last answer came through the one before
	e.setLastOKObserver(moved, before)
	e.scoutOptIn(again, gwTestObserver, now-7200) // off and on again: the time from the readings, through none known
	e.setLastOKObserver(again, nil)
	e.seedReading(e.target, now-55, "voltage", 1, 3.7)
	e.seedReading(moved, now-30, "voltage", 1, 3.9)
	lastHill, lastMoved := now-55, now-30
	want := atDefaults(now, GatewayTelemetryObserverRepeaters{Repeaters: []GatewayTelemetryObserverRepeater{
		{Pubkey: again, Name: "Again", Hops: noHops},
		{Pubkey: e.target, Name: "Hilltop", LastOkAt: &lastHill, Hops: noHops},
		{Pubkey: moved, Name: "Moved", Hops: noHops},
	}})
	if w, got := e.scoutList(gwTestObserver); w.Code != http.StatusOK || !reflect.DeepEqual(got, want) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	// The observer before does not list it: it is no longer asked through it.
	if w, got := e.scoutList(before); w.Code != http.StatusOK || len(got.Repeaters) != 0 {
		t.Fatalf("the observer before: %d %s", w.Code, w.Body)
	}
	// The node page still shows the repeater's last answer.
	if w, got := e.get("/api/gateway/telemetry/" + moved); w.Code != http.StatusOK || got.LastOkAt == nil || *got.LastOkAt != lastMoved {
		t.Fatalf("node page: %d %s", w.Code, w.Body)
	}
	// Its first answer through this observer shows.
	e.setLastOKObserver(moved, gwTestObserver)
	want.Repeaters[2].LastOkAt = &lastMoved
	if w, got := e.scoutList(gwTestObserver); w.Code != http.StatusOK || !reflect.DeepEqual(got, want) {
		t.Fatalf("after an answer through it: %d %s", w.Code, w.Body)
	}
}

// What the node page does not show is left out of the list, and the answer
// is then exactly the list of the others: no count, no other field. The
// ways are the node page's own (gwTelHides: the admin's hide, a blacklist,
// a hidden name, an observer blacklist on the repeater's key, a hidden
// observer name on it), and an opt-out (no opt-in row).
func TestGatewayTelemetryObserver_LeavesOutWithoutACount(t *testing.T) {
	cases := gwTelHides()
	cases["opted out"] = func(e *gwTelEnv) {
		// The ingestor deletes the opt-in row on an opt-out.
		if _, err := e.srv.db.conn.Exec(`DELETE FROM gateway_telemetry_nodes WHERE pubkey = ?`, e.target); err != nil {
			e.t.Fatal(err)
		}
	}
	for name, hide := range cases {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			now := e.clock.Unix()
			valley := pk789("2")
			e.addNode(valley, "Valley", "repeater", false)
			e.scoutOptIn(e.target, gwTestObserver, now-55)
			e.scoutOptIn(valley, gwTestObserver, now-60)
			e.seedReading(e.target, now-55, "voltage", 1, 3.7)
			if _, got := e.scoutList(gwTestObserver); !reflect.DeepEqual(scoutPubkeys(got), []string{e.target, valley}) {
				t.Fatalf("before: %v", scoutPubkeys(got))
			}
			hide(e)
			w, got := e.scoutList(gwTestObserver)
			last := now - 60
			want := `{"repeaters":[{"pubkey":"` + valley + `","name":"Valley","lastOkAt":` + jsonInt(last) + `,"hops":[],"intervalMinutes":60,"backedOff":false,"lastTryAt":` +
				jsonInt(now-60) + `,"nextAt":` + jsonInt(now+3540) + `}],"schedule":` + defaultScheduleJSON + `,"lastHour":0,` + noAirtimeJSON + `}` + "\n"
			if w.Code != http.StatusOK || w.Body.String() != want || len(got.Repeaters) != 1 {
				t.Fatalf("after: %d %s", w.Code, w.Body)
			}
			if strings.Contains(w.Body.String(), e.target) || strings.Contains(w.Body.String(), "Hilltop") {
				t.Fatalf("the left-out repeater shows: %s", w.Body)
			}
		})
	}
}

// An opted-out repeater is not listed (the Scout no longer asks it),
// while its own GET still answers its readings, and the period GET too.
func TestGatewayTelemetryObserver_OptedOutKeepsItsReadings(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.scoutOptIn(e.target, gwTestObserver, now-55)
	e.seedReading(e.target, now-1000, "voltage", 1, 3.7)
	if _, got := e.scoutList(gwTestObserver); !reflect.DeepEqual(scoutPubkeys(got), []string{e.target}) {
		t.Fatalf("before the opt-out: %v", scoutPubkeys(got))
	}
	if _, err := e.srv.db.conn.Exec(`DELETE FROM gateway_telemetry_nodes WHERE pubkey = ?`, e.target); err != nil {
		t.Fatal(err)
	}
	if w, _ := e.scoutList(gwTestObserver); w.Code != http.StatusOK || w.Body.String() != emptyScoutBody {
		t.Fatalf("after the opt-out: %d %q", w.Code, w.Body)
	}
	w, pub := e.gwPublic(e.target)
	if w.Code != http.StatusOK || pub.Enabled || pub.Via != nil || len(pub.Series) != 1 || len(pub.Series[0].Points) != 1 {
		t.Fatalf("its own GET after the opt-out: %d %s", w.Code, w.Body)
	}
	if w := e.req("GET", "/api/gateway/telemetry/"+e.target+"/series?range=7d", ""); w.Code != http.StatusOK {
		t.Fatalf("its period GET after the opt-out: %d %s", w.Code, w.Body)
	}
}

// The observer itself is not checked. A blacklisted observer, one a
// node blacklist names, one whose name has a hidden prefix and one its own
// owner hid with "🚫" all list their repeaters.
func TestGatewayTelemetryObserver_IgnoresTheObserverRules(t *testing.T) {
	for name, tc := range map[string]struct {
		obsName string
		hide    func(e *gwTelEnv)
	}{
		"observer-blacklisted":        {"Bench", func(e *gwTelEnv) { e.srv.cfg.ObserverBlacklist = []string{strings.ToLower(gwTestObserver)} }},
		"node-blacklisted":            {"Bench", func(e *gwTelEnv) { e.srv.cfg.SetNodeBlacklist([]string{gwTestObserver}) }},
		"a hidden name prefix":        {"Bench", func(e *gwTelEnv) { e.srv.cfg.SetHiddenNamePrefixes([]string{"Ben"}) }},
		"hidden by its own owner's 🚫": {"🚫 Bench", func(e *gwTelEnv) { e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"}) }},
	} {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			now := e.clock.Unix()
			if _, err := e.srv.db.conn.Exec(`UPDATE observers SET name = ? WHERE id = ?`, tc.obsName, gwTestObserver); err != nil {
				t.Fatal(err)
			}
			e.scoutOptIn(e.target, gwTestObserver, now-55)
			tc.hide(e)
			if !identityHidden(e.srv.cfg, gwTestObserver, tc.obsName) {
				t.Fatal("the rule does not hide the observer: the case tests nothing")
			}
			if w, got := e.scoutList(gwTestObserver); w.Code != http.StatusOK || !reflect.DeepEqual(scoutPubkeys(got), []string{e.target}) {
				t.Fatalf("%d %s", w.Code, w.Body)
			}
		})
	}
}

// An unknown key, a known observer with no repeaters, one whose only
// repeaters are left out, and a database from before the telemetry tables
// all answer {"repeaters": []}: never null, never a count.
func TestGatewayTelemetryObserver_NothingToShow(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	if w, _ := e.scoutList(strings.Repeat("D7", 32)); w.Code != http.StatusOK || w.Body.String() != emptyScoutBody {
		t.Fatalf("unknown: %d %q", w.Code, w.Body)
	}
	if w, _ := e.scoutList(gwTestObserver); w.Code != http.StatusOK || w.Body.String() != emptyScoutBody {
		t.Fatalf("no repeaters: %d %q", w.Code, w.Body)
	}
	e.scoutOptIn(e.target, gwTestObserver, now-55)
	e.seedHidden(e.target)
	if w, _ := e.scoutList(gwTestObserver); w.Code != http.StatusOK || w.Body.String() != emptyScoutBody {
		t.Fatalf("only hidden ones: %d %q", w.Code, w.Body)
	}
	e.srv.db.hasGatewayTelemetryFlag.v.Store(false)
	if _, err := e.srv.db.conn.Exec(`DROP TABLE gateway_telemetry_nodes`); err != nil {
		t.Fatal(err)
	}
	if w, _ := e.scoutList(gwTestObserver); w.Code != http.StatusOK || w.Body.String() != emptyScoutBody {
		t.Fatalf("no tables: %d %q", w.Code, w.Body)
	}
}

// The key in any case: upper (as stored), lower (the id an observers row
// keeps when its MQTT topic spells it so, which the observer page asks
// with) and mixed.
func TestGatewayTelemetryObserver_KeyInAnyCase(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	key := strings.Repeat("C4", 32)
	low := strings.ToLower(key)
	e.seedObserverRow(low, "Low", nil)
	e.scoutOptIn(e.target, key, now-55)
	o, err := e.srv.db.GetObserverByID(low)
	if err != nil || o.ID != low {
		t.Fatalf("the observers row keeps the id in lower case: %+v %v", o, err)
	}
	for _, k := range []string{key, low, "c4C4" + key[4:]} {
		if w, got := e.scoutList(k); w.Code != http.StatusOK || !reflect.DeepEqual(scoutPubkeys(got), []string{e.target}) {
			t.Fatalf("%s: %d %s", k, w.Code, w.Body)
		}
	}
}

// 400 for a key that is not 64 hex, 404 while telemetry is off; both
// no-store. "observer" is not a repeater's key: the {pubkey} route refuses
// it as before.
func TestGatewayTelemetryObserver_Guards(t *testing.T) {
	e := newGwTelEnv(t, nil)
	for _, bad := range []string{gwTestObserver[:62], gwTestObserver + "00", strings.Repeat("z", 64), "observer", "%20"} {
		if w, _ := e.scoutList(bad); w.Code != http.StatusBadRequest {
			t.Errorf("key %q: %d %s", bad, w.Code, w.Body)
		}
	}
	if w := e.req("GET", "/api/gateway/telemetry/observer", ""); w.Code != http.StatusBadRequest {
		t.Fatalf("the {pubkey} route with \"observer\": %d %s", w.Code, w.Body)
	}
	q := channelregistry.NewQueue(t.TempDir())
	e.srv.gatewayTelemetry = newGatewayTelemetryService(newGatewayService(&gateway.Config{Enabled: gwOn(), Sources: []string{gwTestSource}}, true, q), q)
	if w, _ := e.scoutList(gwTestObserver); w.Code != http.StatusNotFound {
		t.Fatalf("off: %d %s", w.Code, w.Body)
	}
	if w, _ := e.scoutList("bad"); w.Code != http.StatusNotFound {
		t.Fatalf("off, a bad key: %d (off answers first)", w.Code)
	}
}

// At most 200, the first by name (case ignored, then by key, a repeater
// with no name first); the cap counts the shown ones only, so repeaters
// left out ahead of the 200th do not shorten the list.
func TestGatewayTelemetryObserver_CapAndOrder(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	type rep struct{ pk, name string }
	var shown []rep
	for i := 0; i < gwScoutListMax+5; i++ {
		pk := fmt.Sprintf("%064x", 0x1000+i)
		name := fmt.Sprintf("Rep %03d", (i*37)%(gwScoutListMax+5))
		switch {
		case i%9 == 0:
			name = strings.ToLower(name)
		case i == 7 || i == 8:
			name = "" // no name: sorts first, by key
		}
		if name != "" {
			e.addNode(pk, name, "repeater", false)
		}
		e.scoutOptIn(pk, gwTestObserver, now-int64(i))
		shown = append(shown, rep{pk, name})
	}
	// Left out, all sorting before every shown one.
	for i, how := range []string{"admin", "blacklist", "name"} {
		pk := fmt.Sprintf("%064x", 0x9000+i)
		e.addNode(pk, "!"+how, "repeater", false)
		e.scoutOptIn(pk, gwTestObserver, now)
		switch how {
		case "admin":
			e.seedHidden(pk)
		case "blacklist":
			e.srv.cfg.SetNodeBlacklist([]string{pk})
		case "name":
			e.srv.cfg.SetHiddenNamePrefixes([]string{"!name"})
		}
	}
	sort.SliceStable(shown, func(i, j int) bool {
		a, b := strings.ToLower(shown[i].name), strings.ToLower(shown[j].name)
		if a != b {
			return a < b
		}
		return shown[i].pk < shown[j].pk
	})
	want := []string{}
	for _, r := range shown[:gwScoutListMax] {
		want = append(want, r.pk)
	}
	w, got := e.scoutList(gwTestObserver)
	if w.Code != http.StatusOK || len(got.Repeaters) != gwScoutListMax {
		t.Fatalf("%d: %d rows", w.Code, len(got.Repeaters))
	}
	if !reflect.DeepEqual(scoutPubkeys(got), want) {
		t.Fatalf("order:\n got %v\nwant %v", scoutPubkeys(got), want)
	}
	if got.Repeaters[0].Name != "" || got.Repeaters[1].Name != "" || got.Repeaters[2].Name == "" {
		t.Fatalf("no name first: %+v", got.Repeaters[:3])
	}
}

// One statement for the list and one names lookup for all its keys, never
// one per repeater; the statement reads the opt-in rows, the hide and the
// names by their primary keys, and never the readings (rule 0).
func TestGatewayTelemetryObserver_QueryPlan(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	keys := []string{}
	for i := 0; i < 12; i++ {
		pk := fmt.Sprintf("%064x", 0x2000+i)
		e.addNode(pk, fmt.Sprintf("Rep %02d", i), "repeater", false)
		e.scoutOptIn(pk, gwTestObserver, now)
		e.seedReading(pk, now-60, "voltage", 1, 3.7)
		keys = append(keys, pk)
	}
	q := sqlGatewayTelemetryObserverRepeaters(gateway.ScoutRead{Grants: true, Settings: true})
	for _, table := range []string{"gateway_telemetry_readings", "gateway_telemetry_daily", "gateway_telemetry_series"} {
		if strings.Contains(q, table) {
			t.Fatalf("the statement names %s", table)
		}
	}
	plan := explainPlan(t, e.srv.db.conn, q, gwTestObserver)
	all := strings.Join(plan, "\n")
	t.Logf("EXPLAIN QUERY PLAN:\n%s", all)
	// Every step is one of these: a scan of the opt-in rows (t, one row per
	// opted-in repeater; observer has no index), the hide and the name each
	// by primary key, the sort, and the shared rule's inputs and the
	// grants' filter each by a key (the links' two indexes, the pair's and
	// the Scout's settings' primary keys). Nothing else is read, so no
	// readings.
	allowed := []string{"SCAN t", "CORRELATED SCALAR SUBQUERY", "SEARCH gateway_telemetry_hidden USING COVERING INDEX sqlite_autoindex_gateway_telemetry_hidden_1 (pubkey=?)",
		"SEARCH n USING INDEX sqlite_autoindex_nodes_1 (public_key=?)", "USE TEMP B-TREE FOR ORDER BY",
		"SEARCH l USING INDEX idx_links_one_active (account_id=? AND pubkey=?)",
		"SEARCH account_node_links USING INDEX idx_links_node_active (pubkey=?)",
		"SEARCH gateway_scout_grants USING INDEX sqlite_autoindex_gateway_scout_grants_1 (observer=? AND target=?)",
		"SEARCH g USING INDEX sqlite_autoindex_gateway_scout_grants_1 (observer=? AND target=?)",
		"SEARCH g USING COVERING INDEX sqlite_autoindex_gateway_scout_grants_1 (observer=? AND target=?)",
		"SEARCH gateway_scout_settings USING INDEX sqlite_autoindex_gateway_scout_settings_1 (observer=?)"}
	seen := map[string]bool{}
	for _, line := range plan {
		ok := false
		for _, a := range allowed {
			if strings.HasPrefix(line, a) {
				ok, seen[a] = true, true
			}
		}
		if !ok {
			t.Fatalf("an unexpected read %q in\n%s", line, all)
		}
	}
	for _, a := range []string{"SCAN t", allowed[2], allowed[3]} {
		if !seen[a] {
			t.Fatalf("no %q in\n%s", a, all)
		}
	}
	// The names lookup runs once, for every listed key, with a hidden-name
	// prefix configured (without one it runs not at all).
	e.srv.cfg.SetHiddenNamePrefixes([]string{"🚫"})
	var lookups [][]string
	e.srv.db.identityNamesQueryHook = func(k []string) { lookups = append(lookups, append([]string(nil), k...)) }
	if w, got := e.scoutList(gwTestObserver); w.Code != http.StatusOK || len(got.Repeaters) != len(keys) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(lookups) != 1 || !reflect.DeepEqual(lookups[0], keys) {
		t.Fatalf("names lookups: %v", lookups)
	}
	e.srv.cfg.SetHiddenNamePrefixes(nil)
	lookups = nil
	if w, _ := e.scoutList(gwTestObserver); w.Code != http.StatusOK || len(lookups) != 0 {
		t.Fatalf("no prefix: %d lookups", len(lookups))
	}
}

// BenchmarkGatewayTelemetryObserverList times one Scout's list on a
// database with 2,000 opted-in repeaters, 50 of them through the observer
// asked for, each with a name and a week of hourly readings, without and
// with a hidden-name prefix (the names lookup); the JSON included.
func BenchmarkGatewayTelemetryObserverList(b *testing.B) {
	path := filepath.Join(b.TempDir(), "gw.db")
	rw, err := sql.Open("sqlite", path)
	if err != nil {
		b.Fatal(err)
	}
	for _, stmt := range []string{
		`CREATE TABLE observers (id TEXT PRIMARY KEY, name TEXT, iata TEXT, last_seen TEXT)`,
		`CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT)`,
		`CREATE TABLE inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT)`,
	} {
		if _, err := rw.Exec(stmt); err != nil {
			b.Fatal(err)
		}
	}
	if err := dbschema.EnsureGateway(rw); err != nil {
		b.Fatal(err)
	}
	const total, through = 2000, 50
	scout := strings.Repeat("B0", 32)
	tx, err := rw.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 0; i < total; i++ {
		pk := fmt.Sprintf("%064x", i+1)
		obs := fmt.Sprintf("%064X", 0xA000+i%40) // the rest spread over 40 other observers
		if i%(total/through) == 0 {
			obs = scout
		}
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, ?, 'repeater')`, pk, fmt.Sprintf("Repeater %04d", (i*7919)%total)); err != nil {
			b.Fatal(err)
		}
		if _, err := tx.Exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, last_ok_at) VALUES (?, 'acc', ?, 1, ?)`,
			pk, obs, 1_800_000_000+i); err != nil {
			b.Fatal(err)
		}
		if err := seedTelemetryReading(tx, pk, 1_800_000_000, "voltage", 1, 3.7); err != nil {
			b.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	if _, err := rw.Exec(`WITH RECURSIVE h(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM h WHERE i < 168)
		INSERT INTO gateway_telemetry_readings (series, at, value) SELECT s.id, 1_800_000_000 - h.i * 3600, 3.7 FROM gateway_telemetry_series s, h`); err != nil {
		b.Fatal(err)
	}
	rw.Close()
	db, err := OpenDB(path)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { db.Close() })
	if !db.hasGatewayTelemetry() {
		b.Fatal("the telemetry tables are not detected")
	}
	for _, prefixes := range [][]string{nil, {"🚫"}} {
		cfg := &Config{}
		cfg.SetHiddenNamePrefixes(prefixes)
		s := &Server{db: db, cfg: cfg}
		got, err := s.telemetryScoutList(context.Background(), scout)
		if err != nil || len(got.Repeaters) != through {
			b.Fatalf("%v: %d listed", err, len(got.Repeaters))
		}
		b.Run(fmt.Sprintf("optins=%d/through=%d/prefixes=%d", total, through, len(prefixes)), func(b *testing.B) {
			b.ReportAllocs()
			var buf strings.Builder
			ctx := b.Context()
			for b.Loop() {
				l, err := s.telemetryScoutList(ctx, scout)
				if err != nil {
					b.Fatal(err)
				}
				buf.Reset()
				if err := json.NewEncoder(&buf).Encode(l); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportMetric(float64(buf.Len()), "json-bytes")
		})
	}
}
