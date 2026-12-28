package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// #1806 part B: LIFTED. The Wire reads the Propagation hour index
// (propOpenings and its hidden and persistent rules) and reports an
// opening once, when two full UTC hours in a row are lifted, at most once
// in 24 hours. It never starts the Propagation judgement.

// wireLiftHour is a time inside the UTC hour k hours from propTestNow's.
func wireLiftHour(k int) time.Time {
	return propTestNow.Truncate(time.Hour).Add(time.Duration(k)*time.Hour + 30*time.Minute)
}

// wireLiftStore has sets 0..15 of five unrelated long pairs each.
func wireLiftStore(t *testing.T, extra ...nodeInfo) (*PacketStore, *propM2aFeed) {
	t.Helper()
	var nodes []nodeInfo
	for set := 0; set < 16; set++ {
		nodes = append(nodes, propM2aNodes(set, 5)...)
	}
	nodes = append(nodes, extra...)
	s, r := propTestStore(nodes, nil)
	return s, &propM2aFeed{s: s, r: r}
}

// wireLiftedFacts is wireLifted without the pending flag.
func wireLiftedFacts(s *PacketStore, now time.Time) []wireFact {
	facts, _ := s.wireLifted(now)
	return facts
}

// lift makes hour k lifted with set: 10 packets over 5 unrelated edges.
func (f *propM2aFeed) lift(k, set int) { f.set(wireLiftHour(k), 2, set, 5) }

func TestWireLiftedNeedsTwoFullHours(t *testing.T) {
	s, f := wireLiftStore(t)
	f.lift(-6, 1) // one lifted hour alone
	if got := wireLiftedFacts(s, propTestNow); len(got) != 0 {
		t.Fatalf("one lifted hour made news: %+v", got)
	}
	f.lift(-5, 1)
	got := wireLiftedFacts(s, propTestNow)
	if len(got) != 1 {
		t.Fatalf("two full lifted hours: got %+v, want one fact", got)
	}
	start := wireLiftHour(-6).Truncate(time.Hour)
	if g := got[0]; g.kind != "lifted" || !g.at.Equal(start.Add(2*time.Hour)) || !g.since.Equal(start) || g.links != 5 {
		t.Fatalf("fact %+v, want lifted at %v since %v with 5 links", g, start.Add(2*time.Hour), start)
	}

	// The hour that is still running is not a full hour.
	s2, f2 := wireLiftStore(t)
	f2.lift(-1, 2)
	f2.lift(0, 2)
	if got := wireLiftedFacts(s2, propTestNow.Add(40*time.Minute)); len(got) != 0 {
		t.Fatalf("the current hour counted as full: %+v", got)
	}
	if got := wireLiftedFacts(s2, propTestNow.Add(time.Hour)); len(got) != 1 {
		t.Fatalf("after the hour ended: %+v, want one fact", got)
	}
}

func TestWireLiftedOncePerOpeningAndPerDay(t *testing.T) {
	s, f := wireLiftStore(t)
	for k := -40; k <= -37; k++ { // A: four lifted hours, one opening
		f.lift(k, 1)
	}
	f.lift(-30, 2) // B: 10 hours after A's news: within 24 hours
	f.lift(-29, 2)
	f.lift(-10, 3) // C: 30 hours after A's news
	f.lift(-9, 3)
	got := wireLiftedFacts(s, propTestNow)
	if len(got) != 2 {
		t.Fatalf("facts %+v, want A and C", got)
	}
	a, c := wireLiftHour(-40).Truncate(time.Hour), wireLiftHour(-10).Truncate(time.Hour)
	if !got[0].since.Equal(a) || !got[0].at.Equal(a.Add(2*time.Hour)) || !got[1].since.Equal(c) {
		t.Fatalf("facts %+v, want openings from %v and %v", got, a, c)
	}
	// An hour later the same openings give the same subjects (stable ids).
	later := wireLiftedFacts(s, propTestNow.Add(time.Hour))
	if len(later) != 2 || !later[0].since.Equal(a) || !later[1].since.Equal(c) {
		t.Fatalf("an hour later: %+v", later)
	}
}

func TestWireLiftedHiddenAndPersistentRules(t *testing.T) {
	hidden := []nodeInfo{propNode("f100", "repeater", 50.0), propNode("f200", "repeater", 55.8)}
	s, f := wireLiftStore(t, hidden...)
	s.config = &Config{NodeBlacklist: []string{propKey("f200")}}
	// Hour -4 is lifted; hour -3 has four visible edges plus a hidden one,
	// so it is lifted only if the hidden edge counted.
	f.lift(-4, 4)
	f.set(wireLiftHour(-3), 2, 5, 4)
	f.edges(wireLiftHour(-3), 3, [2]string{"F100", "F200"})
	if got := wireLiftedFacts(s, propTestNow); len(got) != 0 {
		t.Fatalf("a hidden edge lifted an hour: %+v", got)
	}
	// With a fifth visible edge both hours are lifted; the count leaves
	// the hidden edge out.
	f.edges(wireLiftHour(-3), 1, propM2aPair(5, 4))
	got := wireLiftedFacts(s, propTestNow)
	if len(got) != 1 || got[0].links != 10 {
		t.Fatalf("facts %+v, want one opening with 10 visible links", got)
	}
	// Persistent edges (heard on 7 of 14 days) never lift an hour.
	s2, f2 := wireLiftStore(t)
	for d := 1; d <= 7; d++ {
		f2.set(propTestNow.Add(-time.Duration(d)*24*time.Hour-3*time.Hour), 1, 6, 5)
	}
	f2.lift(-3, 6)
	f2.lift(-2, 6)
	if got := wireLiftedFacts(s2, propTestNow); len(got) != 0 {
		t.Fatalf("persistent edges lifted hours: %+v", got)
	}
}

func TestWireLiftedNeedsAnIndexWithoutJudging(t *testing.T) {
	if got, pending := (&PacketStore{}).wireLifted(propTestNow); got != nil || pending {
		t.Fatalf("no index: %+v pending=%v", got, pending)
	}
	var nilStore *PacketStore
	if got, pending := nilStore.wireLifted(propTestNow); got != nil || pending {
		t.Fatalf("nil store: %+v pending=%v", got, pending)
	}
	s, f := wireLiftStore(t)
	f.lift(-3, 1)
	f.lift(-2, 1)
	s.prop.hist.loading.Store(true) // persistence is not known yet
	if got, pending := s.wireLifted(propTestNow); len(got) != 0 || !pending {
		t.Fatalf("history walk still running: %+v pending=%v, want none and pending", got, pending)
	}
	s.prop.hist.loading.Store(false)
	if got, pending := s.wireLifted(propTestNow); len(got) != 1 || pending {
		t.Fatalf("after the walk: %+v pending=%v", got, pending)
	}
	if n := s.prop.judgeRuns.Load(); n != 0 {
		t.Fatalf("the Wire started %d Propagation judgements", n)
	}
}

// Two lifted hours with an unlifted hour between them are one opening
// (the tab merges the gap) but not two lifted hours in a row: no news.
func TestWireLiftedNeedsTheHoursInARow(t *testing.T) {
	s, f := wireLiftStore(t)
	f.lift(-6, 1)
	f.lift(-4, 1)
	if got := wireLiftedFacts(s, propTestNow); len(got) != 0 {
		t.Fatalf("lifted, unlifted, lifted made news: %+v", got)
	}
	f.lift(-3, 1) // now -4 and -3 are in a row, inside the same opening
	got := wireLiftedFacts(s, propTestNow)
	if len(got) != 1 {
		t.Fatalf("facts %+v, want one", got)
	}
	start := wireLiftHour(-6).Truncate(time.Hour)
	if !got[0].since.Equal(start) || !got[0].at.Equal(start.Add(4*time.Hour)) {
		t.Fatalf("fact %+v, want since %v at %v (the end of the second hour in a row)", got[0], start, start.Add(4*time.Hour))
	}
}

// While the history walk runs the answer says LIFTED is pending, so the
// page keeps the LIFTED lines it shows instead of dropping them and
// counting them as new when the walk ends (F1). Only views that can hold
// LIFTED lines are pending.
func TestWireLiftedPendingInTheAnswer(t *testing.T) {
	srv := wireTestServer(t)
	s, f := wireLiftStore(t)
	srv.cfg.Dagi.Enabled = wireBool(true)
	s.config = srv.cfg
	srv.store = s
	f.lift(-5, 1)
	f.lift(-4, 1)
	s.prop.hist.loading.Store(true)
	now := propTestNow
	all := wireResponse(t, srv, now, "")
	if !all.LiftedPending || len(all.Events) != 0 {
		t.Fatalf("during the walk: pending=%v events=%+v", all.LiftedPending, all.Events)
	}
	if got := wireResponse(t, srv, now, "?kinds=new,back,role"); got.LiftedPending {
		t.Fatal("a view without LIFTED is pending")
	}
	// LIFTED names no kommune, so a view of one kommune never holds it.
	if got := wireResponse(t, srv, now, "?kommune=0851"); !got.Dagi || got.LiftedPending {
		t.Fatalf("a view of one kommune: dagi=%v pending=%v, want true and false", got.Dagi, got.LiftedPending)
	}
	body := httptest.NewRecorder()
	srv.serveWire(body, httptest.NewRequest("GET", "/api/wire", nil), now)
	if !strings.Contains(body.Body.String(), `"liftedPending":true`) {
		t.Fatalf("the answer has no liftedPending: %s", body.Body)
	}
	// The walk ends; the next snapshot (a minute later) has the line and
	// is no longer pending.
	s.prop.hist.loading.Store(false)
	if got := wireResponse(t, srv, now.Add(10*time.Second), ""); !got.LiftedPending {
		t.Fatal("the cached snapshot from the walk lost its pending flag")
	}
	after := wireResponse(t, srv, now.Add(wireSnapshotTTL), "")
	if after.LiftedPending || len(after.Events) != 1 || after.Events[0].Kind != "lifted" {
		t.Fatalf("after the walk: pending=%v events=%+v", after.LiftedPending, after.Events)
	}
	body = httptest.NewRecorder()
	srv.serveWire(body, httptest.NewRequest("GET", "/api/wire", nil), now.Add(wireSnapshotTTL))
	if strings.Contains(body.Body.String(), "liftedPending") {
		t.Fatalf("liftedPending is sent when false: %s", body.Body)
	}
}

func TestWireLiftedEventsInTheAnswer(t *testing.T) {
	srv := wireTestServer(t)
	hidden := []nodeInfo{propNode("f100", "repeater", 50.0), propNode("f200", "repeater", 55.8)}
	s, f := wireLiftStore(t, hidden...)
	s.config = srv.cfg
	srv.cfg.NodeBlacklist = []string{propKey("f200")}
	srv.store = s
	f.lift(-5, 1)
	f.lift(-4, 1)
	f.edges(wireLiftHour(-4), 3, [2]string{"F100", "F200"})
	now := propTestNow

	all := wireResponse(t, srv, now, "")
	if len(all.Events) != 1 {
		t.Fatalf("events %+v, want one LIFTED", all.Events)
	}
	e := all.Events[0]
	start := wireLiftHour(-5).Truncate(time.Hour)
	if e.Kind != "lifted" || !e.Big || e.Links != 5 || !e.At.Equal(start.Add(2*time.Hour)) ||
		e.PublicKey != "" || e.Name != "" || e.Kommune != "" || e.ID != wireID("lifted", "", start) || e.Since == nil || !e.Since.Equal(start) {
		t.Fatalf("event %+v", e)
	}
	body, _ := json.Marshal(all)
	if strings.Contains(strings.ToLower(string(body)), "f200") || strings.Contains(string(body), propKey("f200")) {
		t.Fatalf("the answer hints at a hidden node: %s", body)
	}
	if got := wireResponse(t, srv, now, "?big=1").Events; len(got) != 1 {
		t.Fatalf("big=1: %+v, LIFTED is always big", got)
	}
	if got := wireResponse(t, srv, now, "?kinds=lifted").Events; len(got) != 1 {
		t.Fatalf("kinds=lifted: %+v", got)
	}
	if got := wireResponse(t, srv, now, "?kinds=new,back,role").Events; len(got) != 0 {
		t.Fatalf("kinds without lifted: %+v", got)
	}
	if got := wireResponse(t, srv, now.Add(25*time.Hour), "").Events; len(got) != 0 {
		t.Fatalf("24h window a day later: %+v", got)
	}
	if got := wireResponse(t, srv, now.Add(25*time.Hour), "?window=7d").Events; len(got) != 1 {
		t.Fatalf("7d window a day later: %+v", got)
	}
	if s.prop.judgeRuns.Load() != 0 {
		t.Fatal("the Wire started a Propagation judgement")
	}
}

// LIFTED is about the whole network, not a kommune: a kommune view leaves
// it out instead of suggesting the opening happened there.
func TestWireLiftedLeftOutOfAKommuneView(t *testing.T) {
	at := wireTestTime.Add(-time.Hour)
	facts := []wireFact{{kind: "lifted", at: at, since: at.Add(-2 * time.Hour), links: 9}}
	q := wireQuery{window: "24h", lookback: wireDay, new: true, back: true, role: true, lifted: true}
	if got := wireEvents(facts, map[string]wireIdentity{}, q, wireTestTime); len(got) != 1 || got[0].Links != 9 {
		t.Fatalf("national view: %+v", got)
	}
	q.kommune = "0851"
	if got := wireEvents(facts, map[string]wireIdentity{}, q, wireTestTime); len(got) != 0 {
		t.Fatalf("kommune view: %+v", got)
	}
}
