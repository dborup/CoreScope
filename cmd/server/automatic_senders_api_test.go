package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"reflect"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/anomaly"
	"github.com/meshcore-analyzer/configkey"
)

// #1645 M1: the endpoint, visibility, config, off, lifecycle.

func asKey(prefix string) string { return prefix + strings.Repeat("0", 64-len(prefix)) }

// asServer builds a server whose store has the feature on and a published
// snapshot, a node roster and observers in the DB.
func asServer(t *testing.T, cfg *Config, snap *asSnapshot, nodes []nodeInfo) (*Server, *mux.Router) {
	t.Helper()
	db := setupTestDB(t)
	exec158(t, db, `INSERT INTO observers (id, name, iata) VALUES (?, 'BlackObs', 'TST'), (?, 'GoodObs', 'TST')`,
		asKey("ab01"), asKey("ab02"))
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	store.config = cfg
	srv.store = store
	if snap != nil {
		on := &Config{AutomaticSenders: &AutomaticSendersConfig{}}
		*on.AutomaticSenders = defaultAutomaticSendersConfig()
		on.AutomaticSenders.Enabled = true
		store.autoSenders = newAutomaticSenders(on)
		store.autoSenders.snap.Store(snap)
	}
	store.cacheMu.Lock()
	store.nodeCache, store.nodePM, store.nodeCacheTime = nodes, buildPrefixMap(nodes), time.Now()
	store.cacheMu.Unlock()
	r := mux.NewRouter()
	srv.RegisterRoutes(r)
	return srv, r
}

func asGet(t *testing.T, r *mux.Router, path string) (int, string, AutomaticSendersResponse) {
	t.Helper()
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	var resp AutomaticSendersResponse
	if w.Code == 200 {
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("bad JSON: %v\n%s", err, w.Body.String())
		}
	}
	return w.Code, w.Body.String(), resp
}

func asView(id, hop string, senders ...string) asEntryView {
	v := asEntryView{ID: id, Key: "k-" + id, Channel: 0x22, Period: 10 * time.Minute, Messages: 40,
		Since: asAt(time.Hour).UnixNano(), LastSeen: asAt(2 * time.Hour).UnixNano(), Running: true}
	if hop == "" {
		v.Direct = true
	} else {
		v.HopW = uint8(len(hop) / 2)
		for i := 0; i < len(hop)/2; i++ {
			b, _ := hexByte(hop, i)
			v.Hop[i] = b
		}
	}
	for i, n := range senders {
		v.Senders = append(v.Senders, AutomaticSenderName{Name: n, Messages: 10 - i})
	}
	return v
}

// The visibility fixture: one entry per rule, and one entry whose sender
// names exercise every rule.
func asVisibilityFixture() (*asSnapshot, []nodeInfo) {
	nodes := []nodeInfo{
		{PublicKey: asKey("68ce01"), Name: "RPT-Hill", Role: "repeater"},
		{PublicKey: asKey("0284aa"), Name: "\U0001F6ABSecret", Role: "repeater"}, // hidden by its name
		{PublicKey: asKey("aa11bb"), Name: "BlackNode", Role: "repeater"},        // nodeBlacklist
		{PublicKey: asKey("ab01"), Name: "ObsNode", Role: "repeater"},            // observerBlacklist (key)
		{PublicKey: asKey("cc33dd"), Name: "SnapNode", Role: "repeater"},         // hidden advert (hiddenSnap)
		{PublicKey: asKey("dd4401"), Name: "Twin-A", Role: "repeater"},
		{PublicKey: asKey("dd4402"), Name: "Twin-B", Role: "repeater"}, // shares DD44
		{PublicKey: asKey("ee5501"), Name: "Lonely", Role: "repeater"}, // a hidden key not in the roster shares EE55
		{PublicKey: asKey("ff6601"), Name: "Comp", Role: "companion"},
	}
	snap := &asSnapshot{clock: asAt(3 * time.Hour).UnixNano(), coverageFrom: asAt(0).UnixNano(),
		rule: defaultAutomaticSendersConfig().ruleView(), entries: []asEntryView{
			asView("e-visible", "68CE", "WX-Bot", "\U0001F6ABHidden", "BlackNode", "BlackObs", "SnapNode", "Spare"),
			asView("e-nameprefix", "0284"),
			asView("e-nodebl", "AA11"),
			asView("e-obsbl", "AB01"),
			asView("e-snap", "CC33"),
			asView("e-twins", "DD44"),
			asView("e-unlisted", "EE55"),
			asView("e-companion", "FF66"),
			asView("e-direct", ""),
		}}
	return snap, nodes
}

func asVisibilityConfig() *Config {
	return &Config{Port: 3000, HiddenNamePrefixes: []string{"\U0001F6AB"},
		NodeBlacklist:     []string{asKey("aa11bb"), asKey("ee5599")},
		ObserverBlacklist: []string{asKey("ab01")}}
}

func asByID(resp AutomaticSendersResponse) map[string]AutomaticSenderEntry {
	m := map[string]AutomaticSenderEntry{}
	for _, e := range resp.Entries {
		m[e.ID] = e
	}
	return m
}

func TestAutomaticSendersVisibility1645(t *testing.T) {
	snap, nodes := asVisibilityFixture()
	cfg := asVisibilityConfig()
	srv, r := asServer(t, cfg, snap, nodes)
	srv.store.hiddenSnap.Store(&hiddenIdentitySnapshot{pk: map[string]struct{}{asKey("cc33dd"): {}}})
	code, body, resp := asGet(t, r, "/api/analytics/automatic-senders")
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	by := asByID(resp)
	if n := by["e-visible"].FirstHopNode; n == nil || n.Name != "RPT-Hill" || n.PublicKey != asKey("68ce01") {
		t.Fatalf("a unique visible repeater must be named: %+v", n)
	}
	for id, why := range map[string]string{
		"e-nameprefix": "hiddenNamePrefixes", "e-nodebl": "nodeBlacklist", "e-obsbl": "observerBlacklist",
		"e-snap": "hidden node", "e-twins": "two repeaters share the prefix",
		"e-unlisted": "a hidden key shares the prefix", "e-companion": "not a repeater"} {
		e, ok := by[id]
		if !ok {
			t.Fatalf("%s missing", id)
		}
		if e.FirstHopNode != nil {
			t.Errorf("%s (%s) named %+v", id, why, e.FirstHopNode)
		}
		if e.FirstHop == "" {
			t.Errorf("%s lost its raw prefix", id)
		}
	}
	if !by["e-direct"].HeardDirectly || by["e-direct"].FirstHop != "" {
		t.Errorf("direct entry: %+v", by["e-direct"])
	}
	// sender names: the hidden-prefix name, the blacklisted node's name, the
	// blacklisted observer's name and the hidden node's name are dropped;
	// at most three are served
	got := by["e-visible"].Senders
	want := []AutomaticSenderName{{"WX-Bot", 10}, {"Spare", 5}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("senders %+v, want %+v", got, want)
	}
	for _, bad := range []string{"\U0001F6AB", "BlackNode", "BlackObs", "SnapNode", "Secret", "ObsNode"} {
		if strings.Contains(body, bad) {
			t.Errorf("response names %q:\n%s", bad, body)
		}
	}
}

// Visibility is applied per request, outside the 30 s cache: a blacklist
// change shows on the next request, without waiting for the cache.
func TestAutomaticSendersVisibilityOutsideCache1645(t *testing.T) {
	snap, nodes := asVisibilityFixture()
	cfg := &Config{Port: 3000}
	srv, r := asServer(t, cfg, snap, nodes)
	_, _, before := asGet(t, r, "/api/analytics/automatic-senders")
	if asByID(before)["e-nodebl"].FirstHopNode == nil {
		t.Fatal("without a blacklist the repeater is named")
	}
	if len(asByID(before)["e-visible"].Senders) != 3 {
		t.Fatalf("without hiding, three names: %+v", asByID(before)["e-visible"].Senders)
	}
	base := srv.store.autoSenders.cache.base
	cfg.SetNodeBlacklist([]string{asKey("aa11bb")})
	cfg.SetHiddenNamePrefixes([]string{"WX"})
	_, _, after := asGet(t, r, "/api/analytics/automatic-senders")
	if srv.store.autoSenders.cache.base != base {
		t.Fatal("the cache was rebuilt; this test must hit it")
	}
	if asByID(after)["e-nodebl"].FirstHopNode != nil {
		t.Fatal("a newly blacklisted repeater is still named")
	}
	for _, n := range asByID(after)["e-visible"].Senders {
		if strings.HasPrefix(n.Name, "WX") {
			t.Fatalf("a newly hidden sender name is still served: %+v", n)
		}
	}
}

// Off: no worker, no queue, and the same answer as an unknown API path.
func TestAutomaticSendersOffIs404LikeUnknownPath1645(t *testing.T) {
	cfg := &Config{Port: 3000}
	if a := newAutomaticSenders(cfg); a != nil {
		t.Fatal("off must build nothing")
	}
	var a *automaticSenders
	a.observe(asTx("x", 1, 40, ""), &StoreObs{}, asRelayFig{}) // a nil hook is a no-op
	a.start(nil, nil)
	a.close()
	srv, r := asServer(t, cfg, nil, nil)
	if srv.store.autoSenders != nil {
		t.Fatal("store has a worker while off")
	}
	get := func(p string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest("GET", p, nil))
		return w
	}
	off, unknown := get("/api/analytics/automatic-senders"), get("/api/this-path-does-not-exist")
	if off.Code != 404 || off.Code != unknown.Code || off.Body.String() != unknown.Body.String() ||
		off.Header().Get("Content-Type") != unknown.Header().Get("Content-Type") {
		t.Fatalf("off: %d %q %q; unknown: %d %q %q", off.Code, off.Body.String(), off.Header().Get("Content-Type"),
			unknown.Code, unknown.Body.String(), unknown.Header().Get("Content-Type"))
	}
}

// The JSON keys are exactly the plan's struct.
func TestAutomaticSendersResponseShape1645(t *testing.T) {
	snap, nodes := asVisibilityFixture()
	snap.entries[0].Running, snap.entries[0].StoppedAt = false, asAt(150*time.Minute).UnixNano()
	snap.entries[0].ChanName = "#weather"
	_, r := asServer(t, &Config{Port: 3000}, snap, nodes)
	_, body, _ := asGet(t, r, "/api/analytics/automatic-senders")
	var raw struct {
		Top     map[string]json.RawMessage
		Entries []map[string]json.RawMessage `json:"entries"`
		Rule    map[string]json.RawMessage   `json:"rule"`
	}
	if err := json.Unmarshal([]byte(body), &raw.Top); err != nil {
		t.Fatal(err)
	}
	json.Unmarshal(raw.Top["entries"], &raw.Entries)
	json.Unmarshal(raw.Top["rule"], &raw.Rule)
	keys := func(m map[string]json.RawMessage) string {
		var ks []string
		for k := range m {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		return strings.Join(ks, ",")
	}
	// #1804 added replyRule, senders and totals; the #1645 keys are unchanged
	if got := keys(raw.Top); got != "coverageFrom,coverageReduced,entries,generatedAt,replyRule,rule,senders,totals,truncated,warmingUp" {
		t.Errorf("top-level keys %s", got)
	}
	if got := keys(raw.Rule); got != "excludedHashes,maxChance,maxPeriodSec,minPeriodSec,minPulses" {
		t.Errorf("rule keys %s", got)
	}
	var full map[string]json.RawMessage
	for _, e := range raw.Entries {
		if string(e["id"]) == `"e-visible"` {
			full = e
		}
	}
	if got := keys(full); got != "breaks,channelHash,channelName,firstHop,firstHopNode,groupId,heardDirectly,id,jitterSec,lastSeen,messages,periodSec,routeClass,running,samplePackets,senders,since,stoppedAt,typicalBytes" {
		t.Errorf("entry keys %s", got)
	}
	var rule AutomaticSenderRule
	json.Unmarshal(raw.Top["rule"], &rule)
	if rule.MinPeriodSec != 60 || rule.MaxPeriodSec != 3600 || rule.MinPulses != 8 || rule.MaxChance != 0.01 || len(rule.ExcludedHashes) != 1 {
		t.Errorf("rule %+v", rule)
	}
	var resp AutomaticSendersResponse
	json.Unmarshal([]byte(body), &resp)
	if e := asByID(resp)["e-visible"]; e.StoppedAt == "" || e.Running {
		t.Errorf("a stopped entry carries stoppedAt: %+v", e)
	}
	if !strings.Contains(body, `"samplePackets":[]`) {
		t.Error("samplePackets must be an array, never null")
	}
	// no untyped map anywhere in the response types
	var walk func(reflect.Type)
	walk = func(t2 reflect.Type) {
		switch t2.Kind() {
		case reflect.Map, reflect.Interface:
			t.Errorf("untyped %s in the response", t2)
		case reflect.Ptr, reflect.Slice:
			walk(t2.Elem())
		case reflect.Struct:
			for i := 0; i < t2.NumField(); i++ {
				walk(t2.Field(i).Type)
			}
		}
	}
	walk(reflect.TypeOf(AutomaticSendersResponse{}))
}

func TestAutomaticSendersWarmingUpUntilRebuilt1645(t *testing.T) {
	_, r := asServer(t, &Config{Port: 3000}, &asSnapshot{warmingUp: true, rule: defaultAutomaticSendersConfig().ruleView()}, nil)
	code, _, resp := asGet(t, r, "/api/analytics/automatic-senders")
	if code != 200 || !resp.WarmingUp || resp.Entries == nil || len(resp.Entries) != 0 {
		t.Fatalf("%d %+v", code, resp)
	}
}

// fakeASStore is a store for the worker's lifecycle. newest may change
// while the worker runs; during, when set, runs inside the rebuild's copy
// (live ingest while the store is being copied).
type fakeASStore struct {
	recs   []asRecord
	newest atomic.Int64
	during func()
}

func newFakeASStore(recs []asRecord, newest time.Time) *fakeASStore {
	f := &fakeASStore{recs: recs}
	f.newest.Store(newest.UnixNano())
	return f
}

func (f *fakeASStore) asRebuildRecords() []asRecord {
	out := append([]asRecord(nil), f.recs...)
	if f.during != nil {
		f.during()
	}
	return out
}
func (f *fakeASStore) asNewestObsTime() int64 { return f.newest.Load() }

func asWaitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// The worker skips the startup load (the hook is not armed), rebuilds once
// it is done, then follows live records; close stops it.
func TestAutomaticSendersLifecycle1645(t *testing.T) {
	cfg := &Config{AutomaticSenders: &AutomaticSendersConfig{}}
	*cfg.AutomaticSenders = defaultAutomaticSendersConfig()
	cfg.AutomaticSenders.Enabled = true
	a := newAutomaticSenders(cfg)
	now := asAt(30 * 24 * time.Hour)
	a.now = func() time.Time { return now }
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	for i := 0; i < 9; i++ {
		tx := asTx(fmt.Sprintf("w%04d", i), 0x7f, 99, "")
		for k := 1; k <= 3; k++ {
			h.hear(tx, start.Add(time.Duration(i)*10*time.Minute+time.Duration(k)*time.Second), `["68CE"]`)
		}
	}
	st := newFakeASStore(h.all, start.Add(81*time.Minute))
	ready := make(chan struct{})
	a.start(st, ready)
	defer a.close()
	// before the startup load is done: warming up, and the hook ignores records
	tx := asTx("live0", 0x7f, 99, "")
	o := &StoreObs{ID: 1000, Timestamp: start.Add(90 * time.Minute).Format(time.RFC3339), PathJSON: `["68CE"]`}
	tx.Observations = []*StoreObs{o}
	a.observe(tx, o, asRelayFig{})
	if a.enqueued.Load() != 0 || !a.snap.Load().warmingUp {
		t.Fatal("the hook must do nothing during the startup load")
	}
	close(ready)
	asWaitFor(t, "the rebuild", func() bool { return !a.snap.Load().warmingUp })
	if s := a.snap.Load(); len(s.entries) != 1 || !s.entries[0].Running {
		t.Fatalf("rebuild: %+v", s.entries)
	}
	a.observe(tx, o, asRelayFig{})
	if a.enqueued.Load() != 1 {
		t.Fatal("the hook must queue once armed")
	}
}

// A full queue drops the record (never blocks) and the answer says
// coverageReduced.
func TestAutomaticSendersQueueFullDropsAndFlags1645(t *testing.T) {
	cfg := &Config{AutomaticSenders: &AutomaticSendersConfig{}}
	*cfg.AutomaticSenders = defaultAutomaticSendersConfig()
	cfg.AutomaticSenders.Enabled = true
	cfg.AutomaticSenders.Limits.Queue = 2
	a := newAutomaticSenders(cfg)
	a.armed.Store(true)
	tx := asTx("q", 0x7f, 99, "")
	for i := 0; i < 3; i++ {
		o := &StoreObs{ID: i + 1, Timestamp: asT0.Format(time.RFC3339)}
		tx.Observations = append(tx.Observations, o)
		a.observe(tx, o, asRelayFig{})
	}
	if len(a.queue) != 2 || a.dropped.Load() != 1 {
		t.Fatalf("queue %d dropped %d", len(a.queue), a.dropped.Load())
	}
	w, err := newASWorker(a.cfg, func() time.Time { return asAt(24 * time.Hour) })
	if err != nil {
		t.Fatal(err)
	}
	w.feedAll(a.swap(nil))
	if s := w.snapshot(a.dropped.Load()); !s.coverageReduced {
		t.Fatal("a dropped record must set coverageReduced")
	}
}

// The rebuild copies what the hook would have queued, from the store's
// GRP_TXT list only.
func TestAutomaticSendersRebuildRecordsFromStore1645(t *testing.T) {
	s := &PacketStore{byPayloadType: map[int][]*StoreTx{}, byObsID: map[int]*StoreObs{}}
	tx := asTx("r1", 0x7f, 99, asChanDecoded("#weather", "WX-Bot"))
	for i := 1; i <= 3; i++ {
		o := &StoreObs{ID: i, Timestamp: asAt(time.Duration(i) * time.Second).Format(time.RFC3339), PathJSON: `["68CE"]`}
		tx.Observations = append(tx.Observations, o)
		s.byObsID[i] = o
		s.maxObsID = i
	}
	other := asTx("r2", 0x7f, 99, "")
	pt := PayloadTXT_MSG
	other.PayloadType = &pt
	other.Observations = []*StoreObs{{ID: 4, Timestamp: asT0.Format(time.RFC3339)}}
	s.byPayloadType[PayloadGRP_TXT] = []*StoreTx{tx}
	s.byPayloadType[PayloadTXT_MSG] = []*StoreTx{other}
	recs := s.asRebuildRecords()
	if len(recs) != 3 || recs[0].fx != recs[2].fx || !recs[0].fx.decrypted || recs[0].fx.sender != "WX-Bot" ||
		recs[0].fx.chanName != "#weather" || recs[0].fx.channel != 0x7f || recs[2].firstTs != recs[0].ts {
		t.Fatalf("records %+v", recs)
	}
	if got := s.asNewestObsTime(); got != asAt(3*time.Second).UnixNano() {
		t.Fatalf("newest %v", time.Unix(0, got).UTC())
	}
}

func asReadConfig(t *testing.T, raw string) (*AutomaticSendersConfig, []string) {
	t.Helper()
	var warns []string
	logf := func(f string, a ...interface{}) { warns = append(warns, fmt.Sprintf(f, a...)) }
	return readAutomaticSendersConfig(configkey.New([]byte(raw), logf), logf), warns
}

func TestAutomaticSendersConfigDefaults1645(t *testing.T) {
	if c := (*Config)(nil).automaticSendersConfig(); c.Enabled {
		t.Fatal("off by default")
	}
	c, warns := asReadConfig(t, `{"automaticSenders": {"enabled": true}}`)
	if c == nil || !c.Enabled || len(warns) != 0 {
		t.Fatalf("%+v %v", c, warns)
	}
	want := defaultAutomaticSendersConfig()
	want.Enabled = true
	if !reflect.DeepEqual(*c, want) {
		t.Fatalf("defaults differ:\n%+v\n%+v", *c, want)
	}
	// the plan's table: the validated round-3 values and the bounds
	r, l := c.Rule, c.Limits
	if r.MinPeriod != time.Minute || r.MaxPeriod != time.Hour || r.BurstGap != 15*time.Second || r.JitterAbs != 10*time.Second ||
		r.JitterRel != 0.02 || r.MaxMissing != 2 || r.MinPulses != 8 || r.HistoryLen != 32 || r.MinCoverage != 0.6 ||
		r.MaxJitterFraction != 0.5 || r.MaxChance != 0.01 || r.EndAfterMissedPulses != 3 || r.EndAfterQuiet != time.Hour {
		t.Fatalf("rule %+v", r)
	}
	if l.MaxKeys != 20000 || l.StateTTL != 48*time.Hour || l.DedupHorizon != 6*time.Hour || l.MaxDedupIDs != 200000 ||
		l.ReorderDelay != time.Minute || l.MaxReorderBuffer != 4096 || l.Settle != 30*time.Second || l.MaxPendingTx != 10000 ||
		l.MaxObsPerTx != 512 || l.FinalizedHorizon != 6*time.Hour || l.MaxFinalizedIDs != 200000 || l.Queue != 65536 {
		t.Fatalf("limits %+v", l)
	}
	if c.WindowDays != 7 || c.MaxEntries != 500 || c.MergeGapHours != 6 || c.EventTime != anomaly.EventTimeMedian ||
		!reflect.DeepEqual(c.ExcludeChannels, []string{"#wardriving"}) {
		t.Fatalf("%+v", c)
	}
	// the server's rule is the p474 replay rule of cmd/anomaly's tests
	pr := c.periodicRule()
	if pr.Scope != anomaly.ScopeStream || len(pr.PayloadTypes) != 1 || pr.PayloadTypes[0] != 5 ||
		pr.State.ConfirmAfter != 0 || pr.State.Cooldown != 0 || len(pr.ExcludeChannels) != 1 {
		t.Fatalf("periodic rule %+v", pr)
	}
}

func TestAutomaticSendersConfigValues1645(t *testing.T) {
	c, warns := asReadConfig(t, `{"automaticSenders": {"enabled": true, "excludeChannels": ["#wardriving", "7f", "#wardriving"],
		"windowDays": 3, "maxEntries": 50, "mergeGapHours": 0, "eventTime": "earliest",
		"rule": {"minPulses": 10}, "limits": {"maxKeys": 5000, "queue": 1024}}}`)
	if len(warns) != 0 {
		t.Fatal(warns)
	}
	if !reflect.DeepEqual(c.excludedHex(), []string{asHashHex(hashtagChannelHash("#wardriving")), "7F"}) ||
		c.WindowDays != 3 || c.MaxEntries != 50 || c.MergeGapHours != 0 || c.EventTime != anomaly.EventTimeEarliest ||
		c.Rule.MinPulses != 10 || c.Limits.MaxKeys != 5000 || c.Limits.Queue != 1024 {
		t.Fatalf("%+v", c)
	}
}

func TestAutomaticSendersConfigInvalid1645(t *testing.T) {
	for _, tc := range []struct{ raw, warn string }{
		{`{"automaticSenders": 5}`, "must be an object"},
		{`{"automaticSenders": {"windowDays": 0}}`, "windowDays"},
		{`{"automaticSenders": {"windowDays": 2.5}}`, "windowDays"},
		{`{"automaticSenders": {"maxEntries": 99999}}`, "maxEntries"},
		{`{"automaticSenders": {"eventTime": "mean"}}`, "eventTime"},
		{`{"automaticSenders": {"excludeChannels": ["wardriving"]}}`, "excludeChannels"},
		{`{"automaticSenders": {"excludeChannels": ["7g"]}}`, "excludeChannels"},
		{`{"automaticSenders": {"enabled": null}}`, "enabled"},
		{`{"automaticSenders": {"rule": {"minPeriod": "soon"}}}`, "rule.minPeriod"},
		{`{"automaticSenders": {"limits": {"maxKeys": -1}}}`, "limits.maxKeys"},
		// each value in range, but no valid detector together (MinPulses > HistoryLen)
		{`{"automaticSenders": {"rule": {"minPulses": 40}}}`, "do not form a valid detector"},
		{`{"automaticSenders": {"limits": {"reorderDelay": "10s"}}}`, "reorderDelay"},
	} {
		c, warns := asReadConfig(t, tc.raw)
		if len(warns) != 1 || !strings.Contains(warns[0], tc.warn) {
			t.Errorf("%s: warnings %v, want one about %q", tc.raw, warns, tc.warn)
			continue
		}
		if c == nil {
			continue
		}
		d := defaultAutomaticSendersConfig()
		if c.Enabled || c.WindowDays != d.WindowDays || c.MaxEntries != d.MaxEntries || !reflect.DeepEqual(c.Rule, d.Rule) ||
			!reflect.DeepEqual(c.Limits, d.Limits) || !reflect.DeepEqual(c.excluded, d.excluded) {
			t.Errorf("%s: an invalid value must keep the default: %+v", tc.raw, c)
		}
	}
}

// The detector the defaults build is valid (anomaly.Config.Validate).
func TestAutomaticSendersDefaultDetectorValid1645(t *testing.T) {
	if err := defaultAutomaticSendersConfig().validate(); err != nil {
		t.Fatal(err)
	}
}
