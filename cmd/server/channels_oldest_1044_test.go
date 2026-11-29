package main

import (
	"encoding/json"
	"fmt"
	"testing"
)

// #1044: /api/channels says how far back each channel's count reaches, so the
// header can read "7,681 messages since 30 Oct".

func TestGetChannels_OldestMessage_1044(t *testing.T) {
	// Deliberately not in time order: the oldest is a minimum, not the first
	// or the last row seen.
	mk := func(ch, at string) *StoreTx {
		tx := makeGrpTx(72, ch, "hi", "alice")
		tx.FirstSeen = at
		return tx
	}
	store := newChannelTestStore([]*StoreTx{
		mk("#a", "2026-10-30T08:00:00Z"),
		mk("#a", "2026-09-07T08:00:00Z"),
		mk("#a", "2026-11-20T08:00:00Z"),
		mk("#b", "2026-11-01T08:00:00Z"),
	})
	rows := store.GetChannels("")
	got := map[string]interface{}{}
	for _, r := range rows {
		got[r["name"].(string)] = r["oldestMessage"]
	}
	if got["#a"] != "2026-09-07T08:00:00Z" {
		t.Errorf("#a oldestMessage = %v, want the oldest (2026-09-07), not the newest or first seen", got["#a"])
	}
	if got["#b"] != "2026-11-01T08:00:00Z" {
		t.Errorf("#b oldestMessage = %v, want 2026-11-01", got["#b"])
	}
}

func TestGetChannels_OldestMessage_DiscoveredHasNone_1044(t *testing.T) {
	// A channel only mentioned as a #hashtag has no messages of its own.
	store := newChannelTestStore([]*StoreTx{makeGrpTx(72, "#real", "join #elsewhere now", "bob")})
	for _, r := range store.GetChannels("") {
		if r["discovered"] == true {
			if v, ok := r["oldestMessage"]; ok && v != nil && v != "" {
				t.Errorf("discovered channel must carry no oldestMessage, got %v", v)
			}
			return
		}
	}
	t.Fatal("expected a discovered channel in the fixture")
}

func TestDBGetChannels_OldestMessage_Region_1044(t *testing.T) {
	for _, v3 := range []bool{true, false} {
		t.Run(fmt.Sprintf("v3=%v", v3), func(t *testing.T) {
			db := pinTestDB(t, v3, true)
			seedChannelRegion379(t, db, v3)
			// #r1044: the older message was heard only in CPH, the newer only in AAR.
			for _, x := range []struct {
				id      int
				at, obs string
			}{{44001, "2019-03-01T12:00:00Z", "region379-b"}, {44002, "2026-10-20T12:00:00Z", "region379-a1"}} {
				if _, err := db.conn.Exec(`INSERT INTO transmissions(id,raw_hex,hash,first_seen,payload_type,channel_hash,decoded_json) VALUES (?,'0500',?,?,5,'#r1044','{"text":"A: x","sender":"A"}')`, x.id, fmt.Sprintf("channel1044-%d", x.id), x.at); err != nil {
					t.Fatal(err)
				}
				q := `INSERT INTO observations(transmission_id,observer_id,path_json,timestamp) VALUES (?,?,'[]',1)`
				if v3 {
					q = `INSERT INTO observations(transmission_id,observer_idx,path_json,timestamp) VALUES (?,(SELECT rowid FROM observers WHERE id=?),'[]',1)`
				}
				if _, err := db.conn.Exec(q, x.id, x.obs); err != nil {
					t.Fatal(err)
				}
			}
			for _, c := range []struct{ region, want string }{
				{"", "2019-03-01T12:00:00Z"},
				{"CPH", "2019-03-01T12:00:00Z"},
				{"AAR", "2026-10-20T12:00:00Z"},
			} {
				rows, err := db.GetChannels(c.region)
				if err != nil {
					t.Fatal(err)
				}
				got := channel379ByHash(t, rows, "#r1044")["oldestMessage"]
				if got != c.want {
					t.Errorf("region %q: oldestMessage = %v, want %v", c.region, got, c.want)
				}
			}
		})
	}
}

// The tooltip "Messages are kept for N days" needs the packet retention on the
// client; 0 (no limit) must reach the page as 0, not vanish.
func TestClientConfigShipsPacketRetention_1044(t *testing.T) {
	for _, c := range []struct {
		cfg  string
		want float64
	}{
		{`{"retention": {"packetDays": 30}}`, 30},
		{`{}`, 0},
	} {
		body, _ := clientConfigFor(t, c.cfg)
		var resp struct {
			Retention *struct {
				PacketDays *float64 `json:"packetDays"`
			} `json:"retention"`
		}
		if err := json.Unmarshal([]byte(body), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Retention == nil || resp.Retention.PacketDays == nil || *resp.Retention.PacketDays != c.want {
			t.Errorf("config %s: retention.packetDays = %+v, want %v", c.cfg, resp.Retention, c.want)
		}
	}
}
