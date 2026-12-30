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
