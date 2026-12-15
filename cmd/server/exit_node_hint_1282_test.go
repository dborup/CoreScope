package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"
)

// #1282 M1a: the "behaves like an exit node" hint. Config, counter,
// precedence and API shape.

// Keys: the candidate exit (first byte ab), another observer (cd) that
// hears its traffic, a third observer (ab, same first byte as the
// candidate), and a repeater observer (ee).
var (
	eh1282Exit     = "ab" + strings.Repeat("01", 31)
	eh1282Other    = "cd" + strings.Repeat("02", 31)
	eh1282SameByte = "ab" + strings.Repeat("03", 31)
	eh1282Repeater = "ee" + strings.Repeat("04", 31)
	eh1282Now      = time.Date(2026, 12, 15, 12, 30, 0, 0, time.UTC)
)

func eh1282Counter(t testing.TB) *exitHintCounter {
	t.Helper()
	c := newExitHintCounter(defaultExitNodeHintConfig())
	c.now = func() time.Time { return eh1282Now }
	return c
}

var eh1282TxID int

// eh1282Tx is a transmission first seen at at, observed by each observer
// in turn (one path each).
func eh1282Tx(pt int, decoded string, at time.Time, observers ...string) *StoreTx {
	eh1282TxID++
	p := pt
	tx := &StoreTx{ID: eh1282TxID, PayloadType: &p, DecodedJSON: decoded, FirstSeen: at.Format(time.RFC3339)}
	for i, o := range observers {
		tx.Observations = append(tx.Observations, &StoreObs{
			ID: eh1282TxID*100 + i, ObserverID: o, PathJSON: fmt.Sprintf(`["%02x"]`, i),
			Timestamp: at.Format("2006-01-02T15:04:05.000Z"),
		})
	}
	return tx
}

func eh1282Feed(c *exitHintCounter, tx *StoreTx) {
	for i := range tx.Observations {
		c.observe(tx, i)
	}
}

func eh1282Req(src, dest string) string {
	return fmt.Sprintf(`{"type":"REQ","destHash":%q,"srcHash":%q,"mac":"0000","encryptedData":"00"}`, dest, src)
}

func eh1282Anon(field, key, dest string) string {
	return fmt.Sprintf(`{"type":"ANON_REQ","destHash":%q,%q:%q,"mac":"0000","encryptedData":"00"}`, dest, field, key)
}

// eh1282Present marks observer present in each of the hours hours before
// eh1282Now (the current hour included).
func eh1282Present(c *exitHintCounter, observer string, hours int) {
	for h := 0; h < hours; h++ {
		eh1282Feed(c, eh1282Tx(4, `{"type":"ADVERT"}`, eh1282Now.Add(-time.Duration(h)*time.Hour), observer))
	}
}

// eh1282Exit feeds a login by the candidate to dest 11, heard by the other
// observer, and reqs session REQs spread over the last hours hours.
func eh1282ExitTraffic(c *exitHintCounter, reqs, hours int) {
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now.Add(-time.Minute), eh1282Other))
	for i := 0; i < reqs; i++ {
		at := eh1282Now.Add(-time.Duration(i%hours) * time.Hour)
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), at, eh1282Other))
	}
}

func eh1282Basis(t testing.TB, c *exitHintCounter, cfg ExitNodeHintConfig, id, nodeRole string, source *ObserverRoleSource) ObserverResp {
	t.Helper()
	resp := ObserverResp{ID: strings.ToUpper(id), RoleSource: source}
	applyObserverRoleHint(&resp, nodeRole, cfg, c.evaluate())
	return resp
}

func eh1282MustBasis(t *testing.T, resp ObserverResp) *ExitNodeHintBasis {
	t.Helper()
	if resp.RoleHintBasis == nil {
		t.Fatalf("no role_hint_basis for %s", resp.ID)
	}
	return resp.RoleHintBasis
}

func eh1282Is(p *bool, want bool) bool { return p != nil && *p == want }

// ---- config ----

func TestExitNodeHintConfigDefaults1282(t *testing.T) {
	for _, cfgJSON := range []string{`{}`, `{"exitNodeHint":{}}`} {
		cfg, logged := loadConfigLogged(t, cfgJSON)
		if strings.Contains(logged, "[config] exitNodeHint") {
			t.Fatalf("%s: warning:\n%s", cfgJSON, logged)
		}
		got := cfg.exitNodeHintConfig()
		if !got.Enabled || got.WindowDays != 7 || fmt.Sprint(got.Roles) != "[companion]" ||
			got.MinLoginsHeardByOthers == nil || *got.MinLoginsHeardByOthers != 1 ||
			got.MinSessionReqPerDay == nil || *got.MinSessionReqPerDay != 160 ||
			got.MinActiveHours == nil || *got.MinActiveHours != 20 ||
			got.MinAnonReqPerDay != nil || got.MaxMedianAnonGapSec != nil {
			t.Fatalf("%s: resolved %+v, want the defaults", cfgJSON, got)
		}
		if want := cfgJSON != `{}`; cfg.exitNodeHintSet() != want {
			t.Fatalf("%s: exitNodeHintSet = %v, want %v", cfgJSON, cfg.exitNodeHintSet(), want)
		}
	}
}

func TestExitNodeHintConfigNullsTurnChecksOff1282(t *testing.T) {
	cfg, logged := loadConfigLogged(t, `{"exitNodeHint":{"minLoginsHeardByOthers":null,"minSessionReqPerDay":null,"minActiveHours":null,"minAnonReqPerDay":5,"maxMedianAnonGapSec":600}}`)
	if strings.Contains(logged, "[config] exitNodeHint") {
		t.Fatalf("warning:\n%s", logged)
	}
	hc := cfg.exitNodeHintConfig()
	if hc.MinLoginsHeardByOthers != nil || hc.MinSessionReqPerDay != nil || hc.MinActiveHours != nil {
		t.Fatalf("null did not switch the condition off: %+v", hc)
	}
	if hc.MinAnonReqPerDay == nil || *hc.MinAnonReqPerDay != 5 || hc.MaxMedianAnonGapSec == nil || *hc.MaxMedianAnonGapSec != 600 {
		t.Fatalf("optional conditions not read: %+v", hc)
	}
	// No session traffic at all: the null checks are off and do not fail
	// the flag; the two optional checks decide.
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 24)
	for i := 0; i < 6; i++ { // 6 logins, 10 minutes apart, heard by another observer
		eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now.Add(-time.Duration(10*i)*time.Minute), eh1282Other))
	}
	b := eh1282MustBasis(t, eh1282Basis(t, c, hc, eh1282Exit, "companion", nil))
	ch := b.Checks
	if ch.LoginsHeardByOthers != nil || ch.SessionReqPerDay != nil || ch.ActiveHours != nil {
		t.Fatalf("an off condition has a result: %+v", ch)
	}
	if !eh1282Is(ch.AnonReqPerDay, true) || !eh1282Is(ch.MedianAnonGapSec, true) || !b.Flagged {
		t.Fatalf("checks %+v flagged %v (anon/day %v, gap %v)", ch, b.Flagged, b.AnonReqPerDay, b.MedianAnonGapSec)
	}
}

func TestExitNodeHintConfigInvalidFallsBackPerMember1282(t *testing.T) {
	cfg, logged := loadConfigLogged(t, `{"exitNodeHint":{"windowDays":30,"roles":["companion","gateway"],"minSessionReqPerDay":-1,"minActiveHours":25,"minLoginsHeardByOthers":1.5,"minAnonReqPerDay":"x","maxMedianAnonGapSec":300,"enabled":"yes"}}`)
	if n := strings.Count(logged, "[config] exitNodeHint"); n != 1 {
		t.Fatalf("%d warnings, want one:\n%s", n, logged)
	}
	for _, m := range []string{"windowDays", "roles", "minSessionReqPerDay", "minActiveHours", "minLoginsHeardByOthers", "minAnonReqPerDay", "enabled"} {
		if !strings.Contains(logged, m) {
			t.Errorf("the warning does not name %s:\n%s", m, logged)
		}
	}
	hc := cfg.exitNodeHintConfig()
	def := defaultExitNodeHintConfig()
	if !hc.Enabled || hc.WindowDays != def.WindowDays || fmt.Sprint(hc.Roles) != fmt.Sprint(def.Roles) ||
		*hc.MinSessionReqPerDay != 160 || *hc.MinActiveHours != 20 || *hc.MinLoginsHeardByOthers != 1 || hc.MinAnonReqPerDay != nil {
		t.Fatalf("bad members did not fall back to their defaults: %+v", hc)
	}
	// The one good member is kept.
	if hc.MaxMedianAnonGapSec == nil || *hc.MaxMedianAnonGapSec != 300 {
		t.Fatalf("the valid member was dropped: %+v", hc)
	}
	// Not an object: the defaults, one warning, not "set".
	cfg, logged = loadConfigLogged(t, `{"exitNodeHint":[1]}`)
	if strings.Count(logged, "[config] exitNodeHint") != 1 || cfg.exitNodeHintSet() {
		t.Fatalf("non-object section: set=%v\n%s", cfg.exitNodeHintSet(), logged)
	}
}

func TestExitNodeHintConfigCanonicalKeys1282(t *testing.T) {
	for _, cfgJSON := range []string{
		`{"ExitNodeHint":{"minSessionReqPerDay":10}}`,
		`{"exitNodeHint":{"MinSessionReqPerDay":10}}`,
	} {
		cfg, logged := loadConfigLogged(t, cfgJSON)
		if ignoredWarnings(logged) == 0 {
			t.Fatalf("%s: no ignored-key warning:\n%s", cfgJSON, logged)
		}
		if got := cfg.exitNodeHintConfig(); *got.MinSessionReqPerDay != 160 {
			t.Fatalf("%s: a case variant was read: %+v", cfgJSON, got)
		}
	}
}

func TestExitNodeHintClientConfig1282(t *testing.T) {
	body, _ := clientConfigFor(t, `{"exitNodeHint":{"minActiveHours":18,"minAnonReqPerDay":null}}`)
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &raw); err != nil {
		t.Fatal(err)
	}
	if string(raw["exitNodeHintSet"]) != "true" {
		t.Fatalf("exitNodeHintSet = %s", raw["exitNodeHintSet"])
	}
	var section map[string]json.RawMessage
	if err := json.Unmarshal(raw["exitNodeHint"], &section); err != nil {
		t.Fatalf("exitNodeHint: %v in %s", err, body)
	}
	want := []string{"enabled", "maxMedianAnonGapSec", "minActiveHours", "minAnonReqPerDay", "minLoginsHeardByOthers", "minSessionReqPerDay", "roles", "windowDays"}
	if got := eh1282Keys(section); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("exitNodeHint members %v, want %v", got, want)
	}
	if string(section["minActiveHours"]) != "18" || string(section["minAnonReqPerDay"]) != "null" || string(section["minSessionReqPerDay"]) != "160" {
		t.Fatalf("exitNodeHint %s", raw["exitNodeHint"])
	}
	body, _ = clientConfigFor(t, `{}`)
	if !strings.Contains(body, `"exitNodeHintSet":false`) {
		t.Fatalf("no section: %s", body)
	}
}

// ---- counter ----

func TestExitNodeHintSessionReqThreshold1282(t *testing.T) {
	cfg := defaultExitNodeHintConfig()
	for _, tc := range []struct {
		reqs int
		want bool
	}{{159, false}, {160, true}} {
		c := eh1282Counter(t)
		eh1282Present(c, eh1282Exit, 24) // one day present
		eh1282ExitTraffic(c, tc.reqs, 24)
		resp := eh1282Basis(t, c, cfg, eh1282Exit, "companion", nil)
		b := eh1282MustBasis(t, resp)
		if b.SessionReqPerDay != float64(tc.reqs) || b.DaysPresent != 1 || b.ActiveHours != 24 || b.LoginsHeardByOthers != 1 || b.SessionDestinations != 1 {
			t.Fatalf("%d REQs: basis %+v", tc.reqs, b)
		}
		if !eh1282Is(b.Checks.SessionReqPerDay, tc.want) || b.Flagged != tc.want || (resp.RoleHint != nil) != tc.want {
			t.Fatalf("%d REQs/day: check %v flagged %v hint %v, want %v", tc.reqs, b.Checks.SessionReqPerDay, b.Flagged, resp.RoleHint, tc.want)
		}
		if tc.want && *resp.RoleHint != "exitnode" {
			t.Fatalf("role_hint %q", *resp.RoleHint)
		}
	}
}

func TestExitNodeHintActiveHours1282(t *testing.T) {
	cfg := defaultExitNodeHintConfig()
	for _, tc := range []struct {
		hours int
		want  bool
	}{{19, false}, {20, true}} {
		c := eh1282Counter(t)
		eh1282Present(c, eh1282Exit, 24)
		eh1282ExitTraffic(c, 400, tc.hours)
		b := eh1282MustBasis(t, eh1282Basis(t, c, cfg, eh1282Exit, "companion", nil))
		if b.ActiveHours != tc.hours || !eh1282Is(b.Checks.ActiveHours, tc.want) || b.Flagged != tc.want {
			t.Fatalf("%d hours: activeHours %d check %v flagged %v", tc.hours, b.ActiveHours, b.Checks.ActiveHours, b.Flagged)
		}
	}
}

// A repeater observer with a daily ANON_REQ burst under its own key is not
// a candidate: no basis, no hint. Neither is an observer whose node role
// is unknown (Q4).
func TestExitNodeHintRoleFilter1282(t *testing.T) {
	cfg := defaultExitNodeHintConfig()
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Repeater, 24)
	for i := 0; i < 300; i++ {
		eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Repeater, "11"), eh1282Now.Add(-time.Duration(i)*time.Second), eh1282Other))
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ee", "11"), eh1282Now.Add(-time.Duration(i%24)*time.Hour), eh1282Other))
	}
	for _, role := range []string{"repeater", "", "unknownrole"} {
		resp := eh1282Basis(t, c, cfg, eh1282Repeater, role, nil)
		if resp.RoleHint != nil || resp.RoleHintBasis != nil {
			t.Fatalf("role %q: hint %v basis %+v, want none", role, resp.RoleHint, resp.RoleHintBasis)
		}
	}
	// The same traffic under a companion role would be flagged: the role
	// alone kept the repeater out.
	if b := eh1282MustBasis(t, eh1282Basis(t, c, cfg, eh1282Repeater, "Companion", nil)); !b.Flagged {
		t.Fatalf("control: companion role not flagged: %+v", b)
	}
}

// Q3 (narrowed by the owner, 2026-12-15): only a login counts only when an
// observer other than the candidate heard it, and only such a login makes
// its dest byte a session destination. Session REQs count whoever heard
// them, the candidate's own uploads included, once per transmission.
func TestExitNodeHintQ3LoginsOnly1282(t *testing.T) {
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 24)
	// A login only the candidate uploaded, and a REQ only it uploaded.
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", strings.ToUpper(eh1282Exit), "11"), eh1282Now, eh1282Exit))
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Exit))
	m := c.evaluate().byObserver[eh1282Exit]
	if m.logins != 0 || m.sessionDests != 0 || m.sessionReq != 0 {
		t.Fatalf("a self-only login made a session destination: %+v", m)
	}
	// A login another observer heard (after the candidate's own upload):
	// one login, dest 11 is now a session destination, and the self-only
	// REQ above counts against it.
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now, eh1282Exit, eh1282Other, eh1282Repeater))
	m = c.evaluate().byObserver[eh1282Exit]
	if m.logins != 1 || m.sessionDests != 1 || m.sessionReq != 1 {
		t.Fatalf("logins %d dests %d sessionReq %d, want 1, 1 and 1 (the self-only REQ counts)", m.logins, m.sessionDests, m.sessionReq)
	}
	// More REQs, each counted once however many observers heard it.
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Exit, eh1282Other, eh1282Repeater))
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282SameByte))
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Exit))
	m = c.evaluate().byObserver[eh1282Exit]
	if m.logins != 1 || m.sessionReq != 4 {
		t.Fatalf("logins %d sessionReq %d, want 1 and 4", m.logins, m.sessionReq)
	}
}

// Both decoder field names: srcPubKey (current) and ephemeralPubKey (older
// rows). A REQ to a dest the observer never logged into is not a session
// REQ.
func TestExitNodeHintDecoderFieldsAndSessionDests1282(t *testing.T) {
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 24)
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now, eh1282Other))
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("ephemeralPubKey", eh1282Exit, "22"), eh1282Now.Add(-90*time.Second), eh1282Other))
	for _, d := range []string{"11", "22", "33", "33"} {
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", d), eh1282Now, eh1282Other))
	}
	m := c.evaluate().byObserver[eh1282Exit]
	if m.logins != 2 || m.sessionDests != 2 || m.sessionReq != 2 {
		t.Fatalf("logins %d dests %d sessionReq %d, want 2, 2, 2", m.logins, m.sessionDests, m.sessionReq)
	}
	if m.medianGap == nil || *m.medianGap != 90 {
		t.Fatalf("median gap %v, want 90", m.medianGap)
	}
}

// The window follows the wall clock: a bucket older than the window is
// dropped, its slot reused by a new hour; feeding out of order lands in
// the right bucket.
func TestExitNodeHintWindowAndOrder1282(t *testing.T) {
	c := eh1282Counter(t)
	nowH := eh1282Now.Unix() / 3600
	// Out of order: 5 hours ago, then now, then 3 hours ago.
	for _, back := range []int{5, 0, 3} {
		eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now.Add(-time.Duration(back)*time.Hour), eh1282Other))
	}
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now.Add(-8*24*time.Hour), eh1282Other)) // older than 7 days
	eh1282Present(c, eh1282Exit, 1)
	m := c.evaluate().byObserver[eh1282Exit]
	if m.logins != 3 || m.sessionReq != 0 {
		t.Fatalf("logins %d sessionReq %d, want 3 and 0", m.logins, m.sessionReq)
	}
	if st := c.stats(); st.OutOfWindow == 0 || st.Buckets != 3 {
		t.Fatalf("stats %+v", st)
	}
	// 7 days later the same slots hold new hours: the old counts are gone.
	later := eh1282Now.Add(7 * 24 * time.Hour)
	c.now = func() time.Time { return later }
	if got := c.evaluate().coverageHours; got != 0 {
		t.Fatalf("coverage %d after the window passed, want 0", got)
	}
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), later, eh1282Other))
	eh1282Feed(c, eh1282Tx(4, `{}`, later, eh1282Exit))
	snap := c.evaluate()
	if m := snap.byObserver[eh1282Exit]; m.logins != 1 || snap.coverageHours != 1 {
		t.Fatalf("after reuse: logins %d coverage %d, want 1 and 1", m.logins, snap.coverageHours)
	}
	if b := &c.buckets[(nowH+7*24)%int64(len(c.buckets))]; b.hour != nowH+7*24 {
		t.Fatalf("slot holds hour %d, want %d", b.hour, nowH+7*24)
	}
}

// Q8: fewer days than the window are averaged over the days present, and
// coverageHours says how many hours were fed.
func TestExitNodeHintCoverage1282(t *testing.T) {
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 48)
	eh1282ExitTraffic(c, 500, 24)
	b := eh1282MustBasis(t, eh1282Basis(t, c, defaultExitNodeHintConfig(), eh1282Exit, "companion", nil))
	if b.DaysPresent != 2 || b.SessionReqPerDay != 250 || b.CoverageHours != 48 {
		t.Fatalf("basis %+v", b)
	}
	// One hour present is 0.04 days, not 0.
	c = eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 1)
	if b := eh1282MustBasis(t, eh1282Basis(t, c, defaultExitNodeHintConfig(), eh1282Exit, "companion", nil)); b.DaysPresent != 0.04 {
		t.Fatalf("one hour: daysPresent %v, want 0.04", b.DaysPresent)
	}
}

func TestExitNodeHintCaps1282(t *testing.T) {
	c := eh1282Counter(t)
	for i := 0; i < exitHintMaxReqPairs+10; i++ {
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", i/256), fmt.Sprintf("%02x", i%256)), eh1282Now, eh1282Other))
	}
	st := c.stats()
	if st.ReqPairs != exitHintMaxReqPairs || st.Dropped != 10 {
		t.Fatalf("stats %+v, want %d pairs and 10 dropped", st, exitHintMaxReqPairs)
	}
}

// The other three per-bucket caps: ANON_REQ senders, ANON_REQ timestamps
// and present observers. A new key beyond a cap is dropped and counted.
func TestExitNodeHintAnonSenderCap1282(t *testing.T) {
	c := eh1282Counter(t)
	key := func(i int) string { return fmt.Sprintf("%064x", i+1) }
	for i := 0; i < exitHintMaxAnonSenders+10; i++ {
		eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", key(i), "11"), eh1282Now, eh1282Other))
	}
	if st := c.stats(); st.AnonSenders != exitHintMaxAnonSenders || st.AnonTimes != exitHintMaxAnonSenders || st.Dropped != 10 {
		t.Fatalf("stats %+v, want %d senders, %d times and 10 dropped", st, exitHintMaxAnonSenders, exitHintMaxAnonSenders)
	}
	// A sender refused at the cap has no login; an accepted one has.
	eh1282Present(c, key(0), 1)
	eh1282Present(c, key(exitHintMaxAnonSenders), 1)
	snap := c.evaluate()
	if first, over := snap.byObserver[key(0)], snap.byObserver[key(exitHintMaxAnonSenders)]; first.logins != 1 || over.logins != 0 {
		t.Fatalf("logins: first %d, over the cap %d; want 1 and 0", first.logins, over.logins)
	}
}

func TestExitNodeHintAnonTimesCap1282(t *testing.T) {
	c := eh1282Counter(t)
	n := exitHintMaxAnonTimes + 10
	for i := 0; i < n; i++ {
		eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now.Add(-time.Duration(i%1800)*time.Second), eh1282Other))
	}
	if st := c.stats(); st.AnonSenders != 1 || st.AnonTimes != exitHintMaxAnonTimes || st.Dropped != 10 {
		t.Fatalf("stats %+v, want 1 sender, %d times and 10 dropped", st, exitHintMaxAnonTimes)
	}
	// The login count is not capped, only the timestamps kept for the gap.
	eh1282Present(c, eh1282Exit, 1)
	if m := c.evaluate().byObserver[eh1282Exit]; m.logins != int64(n) {
		t.Fatalf("logins %d, want %d", m.logins, n)
	}
}

func TestExitNodeHintPresentCap1282(t *testing.T) {
	c := eh1282Counter(t)
	for i := 0; i < exitHintMaxPresent+10; i++ {
		eh1282Feed(c, eh1282Tx(4, `{"type":"ADVERT"}`, eh1282Now, fmt.Sprintf("%064x", i+1)))
	}
	// An observer already present costs nothing at the cap.
	eh1282Feed(c, eh1282Tx(4, `{"type":"ADVERT"}`, eh1282Now, fmt.Sprintf("%064x", 1)))
	if st := c.stats(); st.Present != exitHintMaxPresent || st.Dropped != 10 {
		t.Fatalf("stats %+v, want %d present and 10 dropped", st, exitHintMaxPresent)
	}
	if got := len(c.evaluate().byObserver); got != exitHintMaxPresent {
		t.Fatalf("%d observers evaluated, want %d", got, exitHintMaxPresent)
	}
}

// R4 counts distinct UTC hours of the day, across days: session REQs at
// 12:xx UTC on each of 7 days are one hour of the day, not seven. The
// ring is sparse here (7 slots used), so a slot's position in the copied
// window differs from its hour of day.
func TestExitNodeHintActiveHoursAcrossDays1282(t *testing.T) {
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 1)
	eh1282Feed(c, eh1282Tx(PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), eh1282Now.Add(-time.Minute), eh1282Other))
	for d := 0; d < 7; d++ {
		eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now.Add(-time.Duration(d)*24*time.Hour), eh1282Other))
	}
	snap := c.evaluate()
	if snap.coverageHours != 7 {
		t.Fatalf("coverage %d, want 7 (a sparse ring)", snap.coverageHours)
	}
	if m := snap.byObserver[eh1282Exit]; m.sessionReq != 7 || m.activeHours != 1 {
		t.Fatalf("sessionReq %d activeHours %d, want 7 and 1", m.sessionReq, m.activeHours)
	}
	// One more REQ at another hour of the day makes it two.
	eh1282Feed(c, eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now.Add(-3*24*time.Hour-5*time.Hour), eh1282Other))
	if m := c.evaluate().byObserver[eh1282Exit]; m.sessionReq != 8 || m.activeHours != 2 {
		t.Fatalf("sessionReq %d activeHours %d, want 8 and 2", m.sessionReq, m.activeHours)
	}
}

// The window's lower bound: the hour exactly windowDays × 24 hours back is
// outside it (its ring slot is the current hour's); one hour later is in.
func TestExitNodeHintWindowLowerBound1282(t *testing.T) {
	c := eh1282Counter(t)
	n := time.Duration(len(c.buckets)) * time.Hour
	eh1282Feed(c, eh1282Tx(4, `{"type":"ADVERT"}`, eh1282Now.Add(-n), eh1282Exit))
	if st := c.stats(); st.OutOfWindow != 1 || st.Buckets != 0 {
		t.Fatalf("hour now-%v: stats %+v, want out of window", n, st)
	}
	eh1282Feed(c, eh1282Tx(4, `{"type":"ADVERT"}`, eh1282Now.Add(-n+time.Hour), eh1282Exit))
	if st := c.stats(); st.OutOfWindow != 1 || st.Buckets != 1 || st.Present != 1 {
		t.Fatalf("hour now-%v: stats %+v, want one bucket in the window", n-time.Hour, st)
	}
}

// A disabled hint has no counter, no basis and role_hint null.
func TestExitNodeHintDisabled1282(t *testing.T) {
	cfg := defaultExitNodeHintConfig()
	cfg.Enabled = false
	if newExitHintCounter(cfg) != nil {
		t.Fatal("a disabled hint built a counter")
	}
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 24)
	eh1282ExitTraffic(c, 300, 24)
	if resp := eh1282Basis(t, c, cfg, eh1282Exit, "companion", nil); resp.RoleHint != nil || resp.RoleHintBasis != nil {
		t.Fatalf("disabled: %+v", resp)
	}
	var nilCounter *exitHintCounter
	nilCounter.observe(eh1282Tx(PayloadREQ, eh1282Req("ab", "11"), eh1282Now, eh1282Other), 0)
	if nilCounter.snapshot() != nil || nilCounter.stats() != nil {
		t.Fatal("nil counter")
	}
}

// ---- precedence ----

func TestExitNodeHintPrecedence1282(t *testing.T) {
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 24)
	eh1282ExitTraffic(c, 300, 24)
	device, rule := ObserverRoleSourceDevice, ObserverRoleSourceRule
	for _, tc := range []struct {
		name     string
		source   *ObserverRoleSource
		wantHint bool
		wantSupp string
	}{
		{"no role", nil, true, ""},
		{"device", &device, false, "device"},
		{"rule", &rule, false, "rule"},
	} {
		resp := eh1282Basis(t, c, defaultExitNodeHintConfig(), eh1282Exit, "companion", tc.source)
		b := eh1282MustBasis(t, resp)
		if !b.Flagged || (resp.RoleHint != nil) != tc.wantHint || derefSource(b.SuppressedBy) != tc.wantSupp {
			t.Fatalf("%s: flagged %v hint %v suppressedBy %q", tc.name, b.Flagged, resp.RoleHint, derefSource(b.SuppressedBy))
		}
	}
	// A device that sent the key without the exit role also suppresses (Q2).
	o := &Observer{RoleReported: true}
	var resp ObserverResp
	resp.ID = eh1282Exit
	applyObserverRole(&resp, o, &Config{})
	applyObserverRoleHint(&resp, "companion", defaultExitNodeHintConfig(), c.evaluate())
	if resp.Role != nil || resp.RoleHint != nil || derefSource(resp.RoleHintBasis.SuppressedBy) != "device" {
		t.Fatalf("device cleared role: role %v hint %v basis %+v", resp.Role, resp.RoleHint, resp.RoleHintBasis)
	}
}

// A changed threshold (a new config) changes the flag on the next
// evaluation; the counts stay the same.
func TestExitNodeHintThresholdChange1282(t *testing.T) {
	c := eh1282Counter(t)
	eh1282Present(c, eh1282Exit, 24)
	eh1282ExitTraffic(c, 150, 24)
	if b := eh1282MustBasis(t, eh1282Basis(t, c, defaultExitNodeHintConfig(), eh1282Exit, "companion", nil)); b.Flagged {
		t.Fatalf("150/day flagged at the default 160")
	}
	cfg, _ := loadConfigLogged(t, `{"exitNodeHint":{"minSessionReqPerDay":100}}`)
	if b := eh1282MustBasis(t, eh1282Basis(t, c, cfg.exitNodeHintConfig(), eh1282Exit, "companion", nil)); !b.Flagged {
		t.Fatalf("150/day not flagged at 100: %+v", b)
	}
}

// The snapshot is cached for its TTL and rebuilt after it.
func TestExitNodeHintSnapshotCache1282(t *testing.T) {
	c := eh1282Counter(t)
	now := eh1282Now
	c.now = func() time.Time { return now }
	eh1282Present(c, eh1282Exit, 1)
	s1 := c.snapshot()
	eh1282Present(c, eh1282Other, 1)
	if s2 := c.snapshot(); s2 != s1 || c.evaluations.Load() != 1 {
		t.Fatalf("snapshot rebuilt inside the TTL (%d evaluations)", c.evaluations.Load())
	}
	now = now.Add(exitHintSnapshotTTL)
	if s3 := c.snapshot(); s3 == s1 || len(s3.byObserver) != 2 {
		t.Fatalf("snapshot not rebuilt after the TTL")
	}
}

// ---- the store hooks ----

// eh1282DB is a store database with the candidate, the other observer and
// their node rows.
type eh1282DB struct {
	db  *DB
	obs int
}

func eh1282NewDB(t *testing.T) *eh1282DB {
	t.Helper()
	db := setupTestDB(t)
	for i, id := range []string{eh1282Exit, eh1282Other} {
		if _, err := db.conn.Exec(`INSERT INTO observers (rowid, id, name, iata, last_seen, first_seen, packet_count) VALUES (?, ?, ?, 'SJC', ?, '2026-01-01T00:00:00Z', 1)`,
			100+i, strings.ToUpper(id), fmt.Sprintf("eh%d", i), time.Now().UTC().Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES (?, 'exit', 'companion', ?, '2026-01-01T00:00:00Z', 1)`,
		eh1282Exit, time.Now().UTC().Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	return &eh1282DB{db: db}
}

func (d *eh1282DB) tx(t *testing.T, id, pt int, decoded string, at time.Time) {
	t.Helper()
	if _, err := d.db.conn.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (?, '00', ?, ?, 1, ?, ?)`,
		id, fmt.Sprintf("eh1282hash%04d", id), at.UTC().Format(time.RFC3339), pt, decoded); err != nil {
		t.Fatal(err)
	}
}

func (d *eh1282DB) observe(t *testing.T, txID, observerRow int, at time.Time) {
	t.Helper()
	d.obs++
	if _, err := d.db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, 1, -90, ?, ?)`,
		txID, observerRow, fmt.Sprintf(`["%02x"]`, d.obs%256), at.Unix()); err != nil {
		t.Fatal(err)
	}
}

// Load counts; a self-uploaded ANON_REQ heard later by another observer
// through IngestNewObservations counts then, once; a new transmission
// through IngestNewFromDB counts; packet eviction leaves the counter alone.
func TestExitNodeHintStoreHooks1282(t *testing.T) {
	d := eh1282NewDB(t)
	at := time.Now().UTC().Add(-30 * time.Minute)
	d.tx(t, 1, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), at)
	d.observe(t, 1, 100, at) // self-upload only
	d.tx(t, 2, PayloadREQ, eh1282Req("ab", "11"), at)
	d.observe(t, 2, 101, at)

	s := NewPacketStore(d.db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	m := s.exitHint.evaluate().byObserver[eh1282Exit]
	if m.logins != 0 || m.sessionReq != 0 || m.hoursPresent != 1 {
		t.Fatalf("after Load: %+v, want no login yet (self-upload) and presence", m)
	}

	d.observe(t, 1, 101, at) // another observer hears the login
	d.observe(t, 1, 101, at.Add(time.Second))
	s.IngestNewObservations(0, 1000)
	m = s.exitHint.evaluate().byObserver[eh1282Exit]
	if m.logins != 1 || m.sessionReq != 1 {
		t.Fatalf("after IngestNewObservations: %+v, want 1 login, 1 session REQ", m)
	}

	d.tx(t, 3, PayloadREQ, eh1282Req("ab", "11"), at)
	d.observe(t, 3, 101, at)
	s.IngestNewFromDB(0, 1000)
	if m = s.exitHint.evaluate().byObserver[eh1282Exit]; m.sessionReq != 2 {
		t.Fatalf("after IngestNewFromDB: sessionReq %d, want 2", m.sessionReq)
	}

	s.mu.Lock()
	s.retentionHours = 0.001
	evicted := s.EvictStale()
	s.mu.Unlock()
	if evicted == 0 {
		t.Fatal("nothing evicted; the eviction half of the test did not run")
	}
	if m2 := s.exitHint.evaluate().byObserver[eh1282Exit]; m2 != m {
		t.Fatalf("eviction changed the counter: %+v → %+v", m, m2)
	}
}

// The production startup path, LoadChunked, counts too.
func TestExitNodeHintLoadChunked1282(t *testing.T) {
	d := eh1282NewDB(t)
	at := time.Now().UTC().Add(-20 * time.Minute)
	d.tx(t, 1, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), at)
	d.observe(t, 1, 101, at)
	d.tx(t, 2, PayloadREQ, eh1282Req("ab", "11"), at)
	d.observe(t, 2, 101, at)
	d.observe(t, 2, 100, at)
	s := NewPacketStore(d.db, nil)
	if err := s.LoadChunked(1); err != nil {
		t.Fatal(err)
	}
	if m := s.exitHint.evaluate().byObserver[eh1282Exit]; m.logins != 1 || m.sessionReq != 1 || m.hoursPresent != 1 {
		t.Fatalf("after LoadChunked: %+v, want 1 login, 1 session REQ, 1 hour present", m)
	}
}

// The background chunk merge feeds only transmissions new to the store.
func TestExitNodeHintChunkMerge1282(t *testing.T) {
	d := eh1282NewDB(t)
	hot := time.Now().UTC().Add(-10 * time.Minute)
	old := time.Now().UTC().Add(-30 * time.Hour)
	d.tx(t, 1, PayloadANON_REQ, eh1282Anon("srcPubKey", eh1282Exit, "11"), old)
	d.observe(t, 1, 101, old)
	d.tx(t, 2, PayloadREQ, eh1282Req("ab", "11"), old)
	d.observe(t, 2, 101, old)
	d.tx(t, 3, PayloadREQ, eh1282Req("ab", "11"), hot)
	d.observe(t, 3, 101, hot)
	d.observe(t, 3, 100, hot) // the candidate uploads too, so it is present

	s := NewPacketStore(d.db, &PacketStoreConfig{RetentionHours: 72, HotStartupHours: 1})
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	if m := s.exitHint.evaluate().byObserver[eh1282Exit]; m.logins != 0 {
		t.Fatalf("hot load counted the old login: %+v", m)
	}
	// The chunk overlaps the hot window: tx 3 is already in the store and
	// must not be counted twice.
	if err := s.loadChunk(old.Add(-time.Hour), time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	ev := s.exitHint.evaluate()
	m := ev.byObserver[eh1282Exit]
	if m.logins != 1 || m.sessionReq != 2 {
		t.Fatalf("after the chunk: logins %d sessionReq %d, want 1 and 2", m.logins, m.sessionReq)
	}
}

// ---- API ----

func TestExitNodeHintAPIShape1282(t *testing.T) {
	srv, router := setupTestServer(t)
	db := srv.store.db
	now := time.Now().UTC()
	// eh1282Other has an observer row but no node row: its node role is
	// unknown.
	for _, id := range []string{eh1282Exit, eh1282Repeater, eh1282Other} {
		if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count) VALUES (?, ?, 'SJC', ?, '2026-01-01T00:00:00Z', 1)`,
			strings.ToUpper(id), id[:4], now.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	for id, role := range map[string]string{eh1282Exit: "companion", eh1282Repeater: "repeater"} {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z', 1)`,
			id, id[:4], role, now.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	c := newExitHintCounter(defaultExitNodeHintConfig())
	c.now = func() time.Time { return eh1282Now }
	eh1282Present(c, eh1282Exit, 24)
	eh1282ExitTraffic(c, 300, 24)
	srv.store.exitHint = c

	get := func(path string) []byte {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	var list struct {
		Observers []map[string]json.RawMessage `json:"observers"`
	}
	if err := json.Unmarshal(get("/api/observers?nocache=1"), &list); err != nil {
		t.Fatal(err)
	}
	byID := map[string]map[string]json.RawMessage{}
	for _, o := range list.Observers {
		var id string
		json.Unmarshal(o["id"], &id)
		byID[strings.ToLower(id)] = o
		if _, ok := o["role_hint"]; !ok {
			t.Fatalf("observer %s has no role_hint key", id)
		}
	}
	exit, rep := byID[eh1282Exit], byID[eh1282Repeater]
	if exit == nil || rep == nil {
		t.Fatalf("seeded observers missing: %v", keysOfRawMap(byID))
	}
	if string(exit["role_hint"]) != `"exitnode"` || string(rep["role_hint"]) != "null" {
		t.Fatalf("role_hint exit %s repeater %s", exit["role_hint"], rep["role_hint"])
	}
	if _, ok := rep["role_hint_basis"]; ok {
		t.Fatalf("repeater has a basis: %s", rep["role_hint_basis"])
	}
	var basis map[string]json.RawMessage
	if err := json.Unmarshal(exit["role_hint_basis"], &basis); err != nil {
		t.Fatal(err)
	}
	want := []string{"activeHours", "anonReqPerDay", "checks", "coverageHours", "daysPresent", "flagged", "loginsHeardByOthers", "medianAnonGapSec", "nodeRole", "sessionDestinations", "sessionReqPerDay", "suppressedBy"}
	if got := eh1282Keys(basis); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("basis members %v, want %v", got, want)
	}
	var checks map[string]json.RawMessage
	json.Unmarshal(basis["checks"], &checks)
	if got := eh1282Keys(checks); fmt.Sprint(got) != "[activeHours anonReqPerDay loginsHeardByOthers medianAnonGapSec sessionReqPerDay]" {
		t.Fatalf("checks members %v", got)
	}

	// The detail serves the same hint and basis as the list.
	var detail map[string]json.RawMessage
	if err := json.Unmarshal(get("/api/observers/"+strings.ToUpper(eh1282Exit)), &detail); err != nil {
		t.Fatal(err)
	}
	if string(detail["role_hint"]) != string(exit["role_hint"]) || string(detail["role_hint_basis"]) != string(exit["role_hint_basis"]) {
		t.Fatalf("detail differs from list:\n%s %s\n%s %s", detail["role_hint"], detail["role_hint_basis"], exit["role_hint"], exit["role_hint_basis"])
	}

	// M1b: the detail serves nodeRole too, as the list does, so a client
	// can tell "node role unknown" (null) from "not a candidate".
	for _, tc := range []struct{ id, want string }{
		{eh1282Exit, `"companion"`}, {eh1282Repeater, `"repeater"`}, {eh1282Other, "null"},
	} {
		var d map[string]json.RawMessage
		if err := json.Unmarshal(get("/api/observers/"+strings.ToUpper(tc.id)), &d); err != nil {
			t.Fatal(err)
		}
		got, ok := d["nodeRole"]
		if !ok || string(got) != tc.want || string(byID[tc.id]["nodeRole"]) != tc.want {
			t.Fatalf("%s: detail nodeRole %s (present %v), list %s; want %s", tc.id[:4], got, ok, byID[tc.id]["nodeRole"], tc.want)
		}
		if _, ok := d["role_hint_basis"]; ok != (tc.id == eh1282Exit) {
			t.Fatalf("%s: detail basis present %v", tc.id[:4], ok)
		}
	}

	// /api/perf carries the counter's size.
	var perf struct {
		ExitNodeHint *ExitNodeHintPerfStats `json:"exitNodeHint"`
	}
	if err := json.Unmarshal(get("/api/perf"), &perf); err != nil {
		t.Fatal(err)
	}
	if p := perf.ExitNodeHint; p == nil || p.WindowHours != 168 || p.Buckets != 24 || p.ReqPairs == 0 || p.Entries == 0 || p.Evaluations == 0 {
		t.Fatalf("/api/perf exitNodeHint %+v", perf.ExitNodeHint)
	}
}

func keysOfRawMap(m map[string]map[string]json.RawMessage) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func eh1282Keys(m map[string]json.RawMessage) []string {
	out := keysOfRaw(m)
	sort.Strings(out)
	return out
}
