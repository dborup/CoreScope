package main

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

// #1765: a sender row of Analytics › Requests shows its probable name only
// when the pairs naming it account for at least
// repeaterRequestStats.nameMinSharePercent of the row's requests.

func TestRequestNameShareConfig1765(t *testing.T) {
	for _, tc := range []struct {
		value string // "" leaves the key out
		want  int
		warns bool
	}{
		{"", 50, false},
		{"0", 0, false},
		{"100", 100, false},
		{"30", 30, false},
		{"30.0", 30, false},
		{"-1", 50, true},
		{"101", 50, true},
		{"33.5", 50, true},
		{`"40"`, 50, true},
		{"null", 50, true},
		{"true", 50, true},
	} {
		section := `{"repeaterRequestStats":{"windowDays":3}}`
		if tc.value != "" {
			section = `{"repeaterRequestStats":{"windowDays":3,"nameMinSharePercent":` + tc.value + `}}`
		}
		cfg, logged := loadConfigLogged(t, section)
		got := cfg.repeaterRequestStatsConfig()
		if got.NameMinSharePercent != tc.want || got.WindowDays != 3 {
			t.Errorf("%q: %+v", tc.value, got)
		}
		if warned := strings.Contains(logged, "invalid repeaterRequestStats.nameMinSharePercent, using default"); warned != tc.warns {
			t.Errorf("%q: warning %v, log %q", tc.value, warned, logged)
		}
	}
	if got := (*Config)(nil).repeaterRequestStatsConfig().NameMinSharePercent; got != 50 {
		t.Errorf("no section: %d", got)
	}
}

// Whole numbers only: 290 of 1,000 is 29 % exactly, which float64
// 290/1000*100 puts just below 29.
func TestRequestNameShareEnough1765(t *testing.T) {
	for _, tc := range []struct {
		named   uint32
		total   uint64
		percent int
		want    bool
	}{
		{290, 1000, 29, true},
		{289, 1000, 29, false},
		{120, 150, 80, true},
		{120, 150, 81, false},
		{0, 150, 0, true},
		{1, 150, 0, true},
		{150, 150, 100, true},
		{149, 150, 100, false},
		{math.MaxUint32, math.MaxUint32, 100, true},
		{math.MaxUint32 - 1, math.MaxUint32, 100, false},
		{math.MaxUint32, uint64(math.MaxUint32) + 1, 100, false},
		{math.MaxUint32, uint64(math.MaxUint32) * 256, 1, false},
		// Wrong if either product were kept in 32 bits.
		{50_000_000, 100_000_000, 50, true},
		{49_999_999, 100_000_000, 50, false},
	} {
		if got := requestNameShareEnough(tc.named, tc.total, tc.percent); got != tc.want {
			t.Errorf("%d of %d at %d%%: %v", tc.named, tc.total, tc.percent, got)
		}
	}
}

func req1765Share(cfg *Config, percent int) {
	cfg.RepeaterRequestStats.NameMinSharePercent = percent
}

// req1548Scenario's ef is named at 11 by 120 of its 150 requests (80 %)
// and asks 12, where it has no login, 30 times.
func TestRequestNameShareLimit1765(t *testing.T) {
	_, cfg, _, get := req1548Scenario(t)
	for _, tc := range []struct {
		percent int
		named   bool
	}{{0, true}, {50, true}, {79, true}, {80, true}, {81, false}, {100, false}} {
		req1765Share(cfg, tc.percent)
		ef := req1548Sender(t, req1548GET(t, get), "ef")
		if (ef.Name != nil) != tc.named {
			t.Fatalf("%d%%: name %+v", tc.percent, ef.Name)
		}
		if ef.Name != nil && (ef.Name.Name != "one sided" || ef.Name.Receivers != 1 || ef.Name.Requests != 120 || ef.Requests != 150) {
			t.Fatalf("%d%%: %+v %+v", tc.percent, ef, ef.Name)
		}
		// One receiver of two names it; that receiver keeps the name
		// whether or not the row has it, the other has none.
		if len(ef.TopReceivers) != 2 || ef.TopReceivers[0].Prefix != "11" || ef.TopReceivers[0].Sender == nil ||
			ef.TopReceivers[0].Sender.Name != "one sided" || ef.TopReceivers[1].Sender != nil || ef.TopReceivers[1].SenderCandidates != nil {
			t.Fatalf("%d%%: receivers %+v", tc.percent, ef.TopReceivers)
		}
	}
}

func TestRequestAnalyticsPairOverflow1772(t *testing.T) {
	s, cfg, _, get := req1548Scenario(t)
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	near, other := eh1282SynthID(0x73), eh1282SynthID(0x74)
	for _, src := range []struct {
		key            string
		named, unnamed int
	}{{near, 110, 105}, {other, 129, 43}} {
		requestNode(t, s.db, src.key, "test sender", "companion")
		req1548Login(c, src.key, "11", at.Add(-time.Minute))
		req1548Send(c, src.key[:2], "11", src.named, at)
		req1548Send(c, src.key[:2], "12", src.unnamed, at)
	}
	// 14 already has twelve retained pairs. Using its display top ten as
	// the stored total would add three spurious requests to the bound.
	req1548Send(c, "20", "15", 1, at)
	b := &c.buckets[exitHintFloorHour(at.Unix())%int64(len(c.buckets))]
	for i := range exitHintMaxReqPairs - len(b.req) {
		req1548Send(c, fmt.Sprintf("%02x", i%64), fmt.Sprintf("%02x", 0x50+i/64), 1, at)
	}
	if got := len(b.req); got != exitHintMaxReqPairs {
		t.Fatalf("pair table has %d entries, not the cap %d", got, exitHintMaxReqPairs)
	}
	// Both senders could have made every omitted request at 14 and 15,
	// since the receiver's sources track even the refused pairs. 74 asked
	// neither receiver, so its denominator does not grow.
	req1548Send(c, "ef", "14", 4, at)
	req1548Send(c, "73", "14", 2, at)
	req1548Send(c, "ef", "15", 1, at)
	req1548Send(c, "73", "15", 3, at)
	if len(b.req) != exitHintMaxReqPairs || !b.totals[0x14].incomplete || !b.totals[0x15].incomplete {
		t.Fatal("the cap must refuse the new pairs but still mark their receivers incomplete")
	}
	for _, test := range []struct {
		percent  int
		nameRows [3]bool
	}{
		{0, [3]bool{true, true, true}},
		{50, [3]bool{true, false, true}},
		{75, [3]bool{true, false, true}}, // ef: 120/(150+10); 74: 129/172
		{76, [3]bool{false, false, false}},
	} {
		t.Run(fmt.Sprintf("%d%%", test.percent), func(t *testing.T) {
			req1765Share(cfg, test.percent)
			a := req1548GET(t, get)
			if !a.Incomplete || req1548Receiver(t, a, "14").Requests != 84 || req1548Receiver(t, a, "15").Requests != 5 {
				t.Fatal("the receiver totals must include the refused requests")
			}
			for i, sender := range []struct {
				key          string
				known, named uint32
			}{{req1548OneSided, 150, 120}, {near, 215, 110}, {other, 172, 129}} {
				row := req1548Sender(t, a, sender.key[:2])
				if row.Requests != sender.known || row.Receivers != 2 {
					t.Errorf("%s: public totals must not include the upper bound: %+v", row.Prefix, row)
				}
				if (row.Name != nil) != test.nameRows[i] || row.Name != nil && row.Name.Requests != sender.named {
					t.Errorf("%s: name %+v, want present=%t with %d requests", row.Prefix, row.Name, test.nameRows[i], sender.named)
				}
				if len(row.TopReceivers) != 2 || row.TopReceivers[0].Prefix != "11" ||
					row.TopReceivers[0].Sender == nil || row.TopReceivers[0].Sender.Pubkey != sender.key || row.TopReceivers[1].Sender != nil {
					t.Errorf("%s: individual pair names changed: %+v", row.Prefix, row.TopReceivers)
				}
			}
		})
	}
}

func TestRequestAnalyticsNonPairIncomplete1772(t *testing.T) {
	for _, test := range []struct {
		name string
		feed func(c *exitHintCounter)
	}{
		{"login cap", func(c *exitHintCounter) {
			for i := range exitHintMaxAnonSenders {
				req1548Login(c, eh1282SynthID(i), "12", eh1282Now.Add(-20*time.Minute))
			}
		}},
		{"timestamp refusal", func(c *exitHintCounter) {
			req1548Send(c, "ef", "12", 1, eh1282Now.Add(2*time.Hour))
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, cfg, _, get := req1548Scenario(t)
			test.feed(s.store.exitHint)
			req1765Share(cfg, 80)
			a := req1548GET(t, get)
			if !a.Incomplete || req1548Receiver(t, a, "12").Requests != 280 {
				t.Fatal("incompleteness must not change the stored request totals")
			}
			ef := req1548Sender(t, a, "ef")
			if ef.Name == nil || ef.Name.Pubkey != req1548OneSided || ef.Name.Requests != 120 || ef.Requests != 150 {
				t.Errorf("ef must still qualify at exactly 80%%: %+v", ef)
			}
			ab := req1548Sender(t, a, "ab")
			if len(ab.TopReceivers) != 2 || ab.TopReceivers[0].Prefix != "11" || ab.TopReceivers[0].Sender == nil ||
				ab.TopReceivers[1].Prefix != "12" || ab.TopReceivers[1].Sender != nil || ab.TopReceivers[1].SenderCandidates != nil {
				t.Errorf("only the affected receiver should withhold its pair name: %+v", ab.TopReceivers)
			}
		})
	}
}

// At 100 a row named by every one of its requests keeps its name: ef logs
// in at 12 too and reaches the naming rate there.
func TestRequestNameShareWhole1765(t *testing.T) {
	s, cfg, _, get := req1548Scenario(t)
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	req1548Login(c, req1548OneSided, "12", at.Add(-time.Minute))
	req1548Send(c, "ef", "12", 80, at)
	c.requests.Store(nil)
	req1765Share(cfg, 100)
	ef := req1548Sender(t, req1548GET(t, get), "ef")
	if ef.Name == nil || ef.Name.Receivers != 2 || ef.Name.Requests != 230 || ef.Requests != 230 {
		t.Fatalf("ef: %+v %+v", ef, ef.Name)
	}
}

// Only the row's name follows the setting: the receivers table, every
// other field of the sender rows and the node pages stay as they are.
func TestRequestNameShareOnlyRowName1765(t *testing.T) {
	_, cfg, _, get := req1548Scenario(t)
	req1765Share(cfg, 0)
	before := req1548GET(t, get)
	req1765Share(cfg, 100)
	after := req1548GET(t, get)
	if !reflect.DeepEqual(before.Receivers, after.Receivers) {
		t.Fatalf("receivers changed:\n%+v\n%+v", before.Receivers, after.Receivers)
	}
	before.Receivers, after.Receivers = RequestReceiverTable{}, RequestReceiverTable{}
	var named int
	for i := range before.Senders.Rows {
		if before.Senders.Rows[i].Name != nil {
			named++
		}
		before.Senders.Rows[i].Name, after.Senders.Rows[i].Name = nil, nil
	}
	if named == 0 {
		t.Fatal("scenario has no named row")
	}
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("sender rows changed beyond the name:\n%+v\n%+v", before, after)
	}
	for _, pk := range []string{requestTarget, req1548Second, req1548ShareA} {
		if got := req1548WithoutReceiver(t, pk, get("/api/nodes/"+pk+"/requests").Body.String()); got != req1548Golden[pk] {
			t.Errorf("node page %s changed at 100%%:\n got %s\nwant %s", pk, got, req1548Golden[pk])
		}
	}
}

// The live case of the issue: a name found for 3 of a row's 200 requests,
// at receivers outside the row's busiest five. With the default share the
// row has no name, and this page shows it nowhere; the receiver's node page
// still names the sender where that receiver is a node and the sender is
// among its ten busiest.
func TestRequestNameShareDefault1765(t *testing.T) {
	parsed, _ := loadConfigLogged(t, `{"repeaterRequestStats":{"windowDays":1,"listRequestersFromPerDay":0}}`)
	cfg := &Config{RepeaterRequestStats: parsed.RepeaterRequestStats}
	s, h := requestServer(t, cfg)
	requestProof1335(s.store, eh1282Now.Truncate(time.Hour).Add(-23*time.Hour))
	c := s.store.exitHint
	at := eh1282Now.Add(-10 * time.Minute)
	key50 := "50" + strings.Repeat("0c", 31)
	requestNode(t, s.db, key50, "fifty", "companion")
	receiver := "64" + strings.Repeat("0e", 31)
	requestNode(t, s.db, receiver, "far receiver", "repeater")
	for i := range 200 {
		dest := fmt.Sprintf("%02x", i)
		if i >= 100 && i < 103 {
			req1548Login(c, key50, dest, at.Add(-time.Minute))
		}
		req1548Send(c, "50", dest, 1, at)
	}
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	s50 := req1548Sender(t, req1548GET(t, get), "50")
	if s50.Name != nil {
		t.Fatalf("3 of 200 named at the default: %+v", s50.Name)
	}
	for _, p := range s50.TopReceivers {
		if p.Sender != nil {
			t.Fatalf("listed receiver %s is not one that names it: %+v", p.Prefix, p.Sender)
		}
	}
	var page RepeaterRequestStats
	if err := json.Unmarshal(get("/api/nodes/"+receiver+"/requests").Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Requesters) != 1 || page.Requesters[0].Pubkey != key50 {
		t.Fatalf("the receiver's own page should name it: %+v", page.Requesters)
	}
	req1765Share(cfg, 0)
	if s50 := req1548Sender(t, req1548GET(t, get), "50"); s50.Name == nil || s50.Name.Receivers != 3 || s50.Name.Requests != 3 {
		t.Fatalf("0 is the old rule: %+v", s50.Name)
	}
}
