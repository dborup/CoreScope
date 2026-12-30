package main

import (
	"encoding/json"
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
		for i, a := range agApartDays(dates, totals, airtimeGroupsApartPct) {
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
