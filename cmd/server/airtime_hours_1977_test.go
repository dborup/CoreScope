package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

// #1977 part 3: the airtime per UTC hour of the day and main group, in the
// groups' pass; the page shifts the hours to the reader's offset.

func TestAirtimeHours1977_PerHourAndGroup(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b) // an ACK in every hour of both days: 48 covered hours
	var want [24][5]int64
	type pk struct {
		at     time.Time
		pt     int
		route  int
		relays int
		group  int
	}
	pks := []pk{
		{agDay0.Add(3*time.Hour + 5*time.Minute), PayloadREQ, RouteFlood, 4, 0},
		{agDay0.Add(27*time.Hour + 9*time.Minute), PayloadRESPONSE, RouteDirect, 2, 0}, // 03 UTC, day two
		{agDay0.Add(8 * time.Hour), PayloadADVERT, RouteFlood, 5, 1},
		{agDay0.Add(20*time.Hour + 59*time.Minute), PayloadTXT_MSG, RouteFlood, 3, 3},
		{agDay0.Add(23*time.Hour + 30*time.Minute), PayloadPATH, RouteFlood, 2, 4},
		{agDay0.Add(30 * time.Hour), PayloadACK, RouteFlood, 1, 4},
	}
	var txs []*StoreTx
	for i, p := range pks {
		payload := agReq(byte(0x60+i), 0x19)
		if p.pt == PayloadADVERT {
			payload = agAdvert(agKey(0x41, i))
		}
		txs = append(txs, b.add(p.at, p.pt, p.route, payload, p.relays))
	}
	readable := costTx(b, agDay0.Add(13*time.Hour), RouteFlood, "", false, 6, 30)
	ward := b.add(agDay0.Add(13*time.Hour+time.Minute), PayloadGRP_TXT, RouteFlood, make([]byte, 30), 3)
	ward.DecodedJSON = `{"type":"CHAN","channelHash":129,"channelHashHex":"81","decryptionStatus":"decrypted","channel":"#wardriving","text":"x","sender":"b"}`
	s := b.store(nil)
	g := agGroups(t, s, w)
	for i, p := range pks {
		want[p.at.UTC().Hour()][p.group] += agScore(s, txs[i])
	}
	want[13][2] += agScore(s, readable)
	want[13][4] += agScore(s, ward) // wardriving with the rest
	h := g.Hours
	if h == nil {
		t.Fatal("no hours")
	}
	if strings.Join(h.Keys, ",") != "fetch,adverts,readable,unknown,rest" {
		t.Errorf("keys %v", h.Keys)
	}
	if len(h.Scores) != 24 || len(h.Days) != 24 {
		t.Fatalf("shape: %d scores, %d days", len(h.Scores), len(h.Days))
	}
	var sum int64
	for hr := 0; hr < 24; hr++ {
		for k := 0; k < 5; k++ {
			if h.Scores[hr][k] != want[hr][k] {
				t.Errorf("hour %d group %s: %d, want %d", hr, h.Keys[k], h.Scores[hr][k], want[hr][k])
			}
			sum += h.Scores[hr][k]
		}
		if h.Days[hr] != 2 {
			t.Errorf("hour %d: %d days, want 2", hr, h.Days[hr])
		}
	}
	if sum != g.TotalScore {
		t.Errorf("hours add up to %d, total %d", sum, g.TotalScore)
	}
}

// The days per hour count the UTC days that hold a packet in that hour.
func TestAirtimeHours1977_DaysPerHour(t *testing.T) {
	b := newAgBuilder()
	for d := 0; d < 3; d++ {
		b.add(agDay0.Add(time.Duration(d*24+5)*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 1)
	}
	b.add(agDay0.Add(17*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 1)
	coverHours(b, agDay0.Add(48*time.Hour), 24) // a third day, every hour
	w := TimeWindow{Since: agDay0.Format(time.RFC3339), Until: agDay0.Add(72 * time.Hour).Format(time.RFC3339)}
	g := agGroups(t, b.store(nil), w)
	if g.Hours.Days[5] != 3 || g.Hours.Days[17] != 2 || g.Hours.Days[0] != 1 {
		t.Errorf("days per hour: %v", g.Hours.Days)
	}
}

func TestAirtimeHours1977_JSON(t *testing.T) {
	b := newAgBuilder()
	w := twoDays(b)
	raw, err := json.Marshal(agGroups(t, b.store(nil), w).Hours)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(raw), `{"keys":["fetch","adverts","readable","unknown","rest"],"scores":[[0,0,0,0,0],`) || !strings.Contains(string(raw), `"days":[2,2,`) {
		t.Errorf("JSON %s", raw)
	}
}

// The days a few packets with old times make (stray days) are left out of
// the hours by the days chart's rule (agApartDays): a stretch of
// consecutive UTC days apart from the newest one, whose days together hold
// under airtimeGroupsApartPct % of the busiest day's airtime. Without it a
// stray packet adds a day to its hour, and that hour reads too low.
func TestAirtimeHours1977_StrayDaysLeftOut(t *testing.T) {
	b := newAgBuilder()
	ack := func(at time.Time, relays int) *StoreTx {
		return b.add(at, PayloadACK, RouteFlood, make([]byte, 4), relays)
	}
	// Seven days the server holds: an ACK in every hour, ten repeaters.
	for h := 0; h < 7*24; h++ {
		ack(agDay0.Add(time.Duration(h)*time.Hour), 10)
	}
	// Strays: two days in a row 20 and 19 days before, at 05 UTC (2 of the
	// busiest day's 240 units, 0.8 %), and one day 10 days before at 07.
	strays := []*StoreTx{
		ack(agDay0.Add(-20*24*time.Hour+5*time.Hour), 1),
		ack(agDay0.Add(-19*24*time.Hour+5*time.Hour+time.Minute), 1),
		ack(agDay0.Add(-10*24*time.Hour+7*time.Hour), 1),
	}
	s := b.store(nil)
	g := agGroups(t, s, TimeWindow{})
	if g.ApartPct != airtimeGroupsApartPct || airtimeGroupsApartPct != 1 {
		t.Errorf("apartPct %d (const %d), want 1", g.ApartPct, airtimeGroupsApartPct)
	}
	var apart []string
	for _, d := range g.Days {
		if d.Apart {
			apart = append(apart, d.Date)
		}
	}
	if strings.Join(apart, ",") != "2026-12-03,2026-12-04,2026-12-13" || len(g.Days) != 10 {
		t.Errorf("apart days %v of %d days", apart, len(g.Days))
	}
	one := agScore(s, strays[0]) // one repeater's airtime of an ACK
	var sum int64
	for h := 0; h < 24; h++ {
		if g.Hours.Days[h] != 7 {
			t.Errorf("hour %d: %d days, want 7 (stray days left out)", h, g.Hours.Days[h])
		}
		if got := g.Hours.Scores[h][4]; got != 7*10*one {
			t.Errorf("hour %d: rest %d, want %d (strays' airtime left out)", h, got, 7*10*one)
		}
		for _, v := range g.Hours.Scores[h] {
			sum += v
		}
	}
	var stray int64
	for _, tx := range strays {
		stray += agScore(s, tx)
	}
	if sum != g.TotalScore-stray || stray != 3*one {
		t.Errorf("hours add up to %d, want total %d less the strays' %d", sum, g.TotalScore, stray)
	}
	// Their airtime stays in the totals and the days.
	agGroupsAddUp(t, g)
}

// agApartDays, the rule itself, on the cases the page's daysShown used.
func TestAirtimeHours1977_ApartRule(t *testing.T) {
	// totals in 1/10,000 hours
	type day struct {
		date string
		tth  int64
	}
	rule := func(days ...day) string {
		dates := make([]string, len(days))
		totals := make([]int64, len(days))
		for i, d := range days {
			dates[i], totals[i] = d.date, d.tth*360_000_000
		}
		var out []string
		apart, _ := agApartDays(dates, totals, airtimeGroupsApartPct, time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC))
		for i, a := range apart {
			if a {
				out = append(out, dates[i])
			}
		}
		return strings.Join(out, ",")
	}
	held := []day{{"2026-12-24", 6000}, {"2026-12-25", 200000}, {"2026-12-26", 210000}, {"2026-12-27", 0}, {"2026-12-28", 190000}, {"2026-12-29", 220000}, {"2026-12-30", 90000}}
	strays := []day{{"2026-11-30", 100}, {"2026-12-01", 200}, {"2026-12-12", 50}}
	cases := []struct {
		name string
		days []day
		want string
	}{
		{"strays apart; a part day and a day without airtime in the stretch stay", append(append([]day{}, strays...), held...), "2026-11-30,2026-12-01,2026-12-12"},
		{"in first-sight order, not sorted", append(append([]day{}, held[3:]...), append(append([]day{}, strays...), held[:3]...)...), "2026-11-30,2026-12-01,2026-12-12"},
		{"a stretch after a day without packets that holds real airtime stays", append([]day{{"2026-12-20", 150000}, {"2026-12-21", 3000}}, held...), ""},
		{"at 1 %: 0.22 h of the busiest 22 h stays", append([]day{{"2026-12-01", 2200}}, held...), ""},
		{"under it goes", append([]day{{"2026-12-01", 2199}}, held...), "2026-12-01"},
		{"the newest stretch always stays, however small", []day{{"2026-12-01", 200000}, {"2026-12-30", 10}}, ""},
		{"no airtime at all", []day{{"2026-12-01", 0}, {"2026-12-30", 0}}, ""},
		{"no days", nil, ""},
	}
	for _, c := range cases {
		if got := rule(c.days...); got != c.want {
			t.Errorf("%s: apart %q, want %q", c.name, got, c.want)
		}
	}
}

// agGroupsAt is the groups of a pass whose result runs at now: the clock the
// days ahead and the hour that holds now are read from.
func agGroupsAt(t *testing.T, s *PacketStore, w TimeWindow, now time.Time) AirtimeGroups {
	t.Helper()
	pass := s.startAirtimeGroupsPass(s.airtimeGroupsSettings())
	s.mu.RLock()
	walk := s.relayAirtimeWalk(w, pass)
	s.mu.RUnlock()
	return walk.groups.result(w, walk.oldest, walk.totalScore, true, now)
}

func agDayFlags(g AirtimeGroups) (apart, ahead string) {
	var a, h []string
	for _, d := range g.Days {
		if d.Apart {
			a = append(a, d.Date)
		}
		if d.Ahead {
			h = append(h, d.Date)
		}
	}
	return strings.Join(a, ","), strings.Join(h, ",")
}

// #1992 review F4: a day after today by the server's clock is apart, so a
// packet dated tomorrow (the ingestor keeps times up to 14 hours ahead)
// adds no day to its hour; one 40 days ahead neither. Its airtime stays in
// the totals.
func TestAirtimeHours1992_DayAheadApart(t *testing.T) {
	b := newAgBuilder()
	ack := func(at time.Time, relays int) *StoreTx {
		return b.add(at, PayloadACK, RouteFlood, make([]byte, 4), relays)
	}
	// Hourly from 23 Dec 00:00 to 29 Dec 11:00; the clock reads 29 Dec 12:00.
	for h := 0; h < 6*24+12; h++ {
		ack(agDay0.Add(time.Duration(h)*time.Hour), 10)
	}
	now := agDay0.Add(6*24*time.Hour + 12*time.Hour)
	tomorrow := ack(agDay0.Add(7*24*time.Hour+time.Hour), 10) // 30 Dec 01:00, 13 h ahead
	far := ack(agDay0.Add(47*24*time.Hour+5*time.Hour), 10)   // 40 days ahead
	s := b.store(nil)
	g := agGroupsAt(t, s, TimeWindow{}, now)
	apart, ahead := agDayFlags(g)
	if apart != "2026-12-30,2027-02-08" || ahead != apart {
		t.Errorf("apart %q, ahead %q; want the two days ahead in both", apart, ahead)
	}
	for h := 0; h < 24; h++ {
		want := 6
		if h < 12 {
			want = 7
		}
		if g.Hours.Days[h] != want {
			t.Errorf("hour %d: %d days, want %d", h, g.Hours.Days[h], want)
		}
	}
	one := agScore(s, tomorrow) / 10
	if g.Hours.Scores[1][4] != 7*10*one || g.Hours.Scores[5][4] != 7*10*one {
		t.Errorf("hours 01 and 05: rest %d and %d, want %d (the days ahead left out)", g.Hours.Scores[1][4], g.Hours.Scores[5][4], 7*10*one)
	}
	if got := agTotal(t, g, "other"); got != int64(6*24+12+2)*10*one || agScore(s, far) != 10*one {
		t.Errorf("other %d: the days ahead stay in the totals", got)
	}
	// The span ends at now: today is a part day, not stretched to 8 Feb.
	for _, d := range g.Days {
		if d.Date == "2026-12-29" && !d.Partial {
			t.Error("29 Dec is a part day: the span ends at now")
		}
	}
	agGroupsAddUp(t, g)
}

// Around midnight a packet a few minutes ahead of the server's clock is a
// real packet (airtimeGroupsAheadGrace): its day stays. The hour it falls in
// is only partly covered, so it is in no hour (F7).
func TestAirtimeHours1992_MidnightPacketStays(t *testing.T) {
	b := newAgBuilder()
	for h := 0; h < 7*24; h++ {
		b.add(agDay0.Add(time.Duration(h)*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 10)
	}
	b.add(agDay0.Add(7*24*time.Hour+5*time.Minute), PayloadACK, RouteFlood, make([]byte, 4), 10) // 30 Dec 00:05
	now := agDay0.Add(7*24*time.Hour - 5*time.Minute)                                            // 29 Dec 23:55
	g := agGroupsAt(t, b.store(nil), TimeWindow{}, now)
	if apart, _ := agDayFlags(g); apart != "" || len(g.Days) != 8 || g.Days[7].Date != "2026-12-30" || !g.Days[7].Partial {
		t.Errorf("apart %q, days %+v: 30 Dec stays, as a part day", apart, g.Days)
	}
	for h := 0; h < 24; h++ {
		if g.Hours.Days[h] != 7 {
			t.Errorf("hour %d: %d days, want 7", h, g.Hours.Days[h])
		}
	}
	// 15 minutes ahead is the limit; 16 minutes is a day ahead.
	b2 := newAgBuilder()
	for h := 0; h < 7*24; h++ {
		b2.add(agDay0.Add(time.Duration(h)*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 10)
	}
	b2.add(agDay0.Add(7*24*time.Hour+time.Minute), PayloadACK, RouteFlood, make([]byte, 4), 10)
	s2 := b2.store(nil)
	for _, c := range []struct {
		before time.Duration
		ahead  string
	}{{15 * time.Minute, ""}, {16 * time.Minute, "2026-12-30"}} {
		_, ahead := agDayFlags(agGroupsAt(t, s2, TimeWindow{}, agDay0.Add(7*24*time.Hour-c.before)))
		if ahead != c.ahead {
			t.Errorf("clock %v before midnight: ahead %q, want %q", c.before, ahead, c.ahead)
		}
	}
}

// #1992 review F7: an hour the span covers only in part counts as no day:
// in a window from 23 Dec 00:30 to 30 Dec 00:30, hour 00 holds six whole
// days (24 to 29 Dec), every other hour seven.
// #1992 review F4: a packet more than 15 minutes ahead of the server's clock
// does not stretch the time counted, on its own day too: its hour and the
// hour of now are not whole hours. The clock is 29 Dec 12:50 and a packet
// is dated 14:00; the hour 12:00 of 29 Dec is not whole, so hour 12 has 6
// days (capping the packet to 13:05 would make it 7).
func TestAirtimeHours1992_AheadPacketKeepsEnd(t *testing.T) {
	b := newAgBuilder()
	for h := 0; h <= 6*24+12; h++ {
		b.add(agDay0.Add(time.Duration(h)*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 10)
	}
	b.add(agDay0.Add(6*24*time.Hour+14*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 10)
	now := agDay0.Add(6*24*time.Hour + 12*time.Hour + 50*time.Minute)
	g := agGroupsAt(t, b.store(nil), TimeWindow{}, now)
	if apart, ahead := agDayFlags(g); apart != "" || ahead != "" {
		t.Fatalf("apart %q, ahead %q: the packet's day is today", apart, ahead)
	}
	for h, want := range map[int]int{11: 7, 12: 6, 13: 6, 14: 6} {
		if g.Hours.Days[h] != want {
			t.Errorf("hour %d: %d days, want %d", h, g.Hours.Days[h], want)
		}
	}
}

func TestAirtimeHours1992_EdgeHoursLeftOut(t *testing.T) {
	b := newAgBuilder()
	for h := 0; h <= 7*24; h++ {
		at := agDay0.Add(time.Duration(h) * time.Hour)
		b.add(at, PayloadACK, RouteFlood, make([]byte, 4), 10)
		b.add(at.Add(45*time.Minute), PayloadACK, RouteFlood, make([]byte, 4), 10)
	}
	since, until := agDay0.Add(30*time.Minute), agDay0.Add(7*24*time.Hour+30*time.Minute)
	w := TimeWindow{Since: since.Format(time.RFC3339), Until: until.Format(time.RFC3339)}
	s := b.store(nil)
	g := agGroupsAt(t, s, w, until.Add(time.Hour))
	one := agScore(s, b.txs[0]) / 10
	for h := 0; h < 24; h++ {
		days := 7
		if h == 0 {
			days = 6
		}
		if g.Hours.Days[h] != days || g.Hours.Scores[h][4] != int64(days)*2*10*one {
			t.Errorf("hour %d: %d days, rest %d; want %d days, %d", h, g.Hours.Days[h], g.Hours.Scores[h][4], days, int64(days)*2*10*one)
		}
	}
}

// #1992 review F5: a day's size for the days apart is its airtime, every
// packet in it, not its hour sums: 200 packets on 13 Dec with a date but no
// readable hour hold 8 times the busiest day's airtime, so that stretch is
// not apart.
func TestAirtimeHours1992_ApartByDayAirtime(t *testing.T) {
	b := newAgBuilder()
	for h := 0; h < 7*24; h++ {
		b.add(agDay0.Add(time.Duration(h)*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 10)
	}
	b.add(agDay0.Add(-11*24*time.Hour+10*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 1) // 12 Dec 10:00
	for i := 0; i < 200; i++ {
		b.add(agDay0, PayloadACK, RouteFlood, make([]byte, 4), 10).FirstSeen = "2026-12-13Tnoon"
	}
	g := agGroupsAt(t, b.store(nil), TimeWindow{}, agDay0.Add(7*24*time.Hour))
	if apart, _ := agDayFlags(g); apart != "" {
		t.Errorf("apart %q: 12 and 13 Dec hold more airtime than the busiest day", apart)
	}
	if len(g.Days) != 9 {
		t.Errorf("%d days, want 9", len(g.Days))
	}
	if g.Hours.Days[10] != 8 || g.Hours.Days[11] != 7 {
		t.Errorf("days per hour %v: 12 Dec stays in hour 10, 13 Dec in no hour", g.Hours.Days)
	}
	// And with a little airtime on those days, they are apart.
	b2 := newAgBuilder()
	for h := 0; h < 7*24; h++ {
		b2.add(agDay0.Add(time.Duration(h)*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 10)
	}
	b2.add(agDay0.Add(-11*24*time.Hour+10*time.Hour), PayloadACK, RouteFlood, make([]byte, 4), 1)
	b2.add(agDay0, PayloadACK, RouteFlood, make([]byte, 4), 1).FirstSeen = "2026-12-13Tnoon"
	if apart, _ := agDayFlags(agGroupsAt(t, b2.store(nil), TimeWindow{}, agDay0.Add(7*24*time.Hour))); apart != "2026-12-12,2026-12-13" {
		t.Errorf("apart %q, want 12 and 13 Dec", apart)
	}
}

// The rule's days ahead: after latest, apart whatever their airtime, and
// left out of the busiest day and the stretches.
func TestAirtimeHours1992_ApartRuleAhead(t *testing.T) {
	latest := time.Date(2026, 12, 30, 12, 15, 0, 0, time.UTC)
	dates := []string{"2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-02-08", "2026-12-01"}
	totals := []int64{100, 100, 100, 1_000_000, 5, 2}
	// 1 Dec holds 2 % of the busiest day not ahead (100), so it stays;
	// measured against 31 Dec's 1,000,000 it would be apart.
	apart, ahead := agApartDays(dates, totals, 1, latest)
	if fmt.Sprint(apart) != "[false false false true true false]" || fmt.Sprint(ahead) != fmt.Sprint(apart) {
		t.Errorf("apart %v ahead %v", apart, ahead)
	}
	// No airtime at all: only the days ahead.
	apart, ahead = agApartDays(dates, make([]int64, len(dates)), 1, latest)
	if fmt.Sprint(apart) != "[false false false true true false]" || fmt.Sprint(ahead) != fmt.Sprint(apart) {
		t.Errorf("no airtime: apart %v ahead %v", apart, ahead)
	}
}
