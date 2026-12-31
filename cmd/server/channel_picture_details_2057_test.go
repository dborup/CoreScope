package main

import (
	"encoding/json"
	"math"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/lora"
)

// #2057: what Channels shows under a picture and in a message's meta line.
// The message list carries, from the one read it already makes:
//
//   - observerCount on every message: the distinct observers among the
//     observations repeats counts, so "236× heard by 81 observers";
//   - airBytes on a picture message only (channel data or channel text),
//     the length of its stored frame, and only while channelPictures is on;
//
// and /api/config/client carries frameAirtimeMs, the time on air of one
// transmission of a frame of n bytes under analytics.loraPreset, from
// lora.TimeOnAir, the formula the Airtime tab and Tools › What does a message
// cost? use; the page reads a picture's airtime from it, for the loaded and
// the live messages alike.

// picDetObs adds an observation of transmission id by observer rowid obs
// (1 = obsC, 2 = obsO, see picChDB) at base+minute, with path path.
func picDetObs(t *testing.T, db *DB, id int64, obs int, path string, at time.Time) {
	t.Helper()
	mustNoErr(t, execErr(db.conn, `INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp, snr) VALUES (?, ?, ?, ?, 5)`,
		id, obs, path, at.Unix()))
}

func picDetMessages(t *testing.T, db *DB, channel string) map[string]jsonObject {
	t.Helper()
	msgs, _, err := db.getVisibleChannelMessages(channel, 50, 0, "", nil, nil)
	mustNoErr(t, err)
	out := map[string]jsonObject{}
	for _, m := range msgs {
		out[m["sender"].(string)+"|"+m["text"].(string)] = m
	}
	return out
}

func picDetRows() []picChTx {
	return []picChTx{
		picChText("Public", "Ann", "hello", 0),             // ids[0]: heard 3 times by 2 observers
		picChPic("public", "Bo", 10),                       // ids[1]: channel data picture, heard by both
		picChText("Public", "Cy", picIM4Text, 20),          // ids[2]: channel text picture, heard once
		picChText("Public", "Di", "im4:not a picture", 30), // ids[3]: has a space: text, not a picture
	}
}

func TestChannelPictureDetails2057_ObserverCount(t *testing.T) {
	db, ids := picChDB(t, picDetRows())
	db.channelPictures = newChannelPictureIndex()
	// Ann's text: obsC once more on another path, obsO once.
	picDetObs(t, db, ids[0], 1, `["aa"]`, picChBase.Add(time.Minute))
	picDetObs(t, db, ids[0], 2, `["bb"]`, picChBase.Add(2*time.Minute))
	// Bo's picture: obsO too.
	picDetObs(t, db, ids[1], 2, `[]`, picChBase.Add(11*time.Minute))

	m := picDetMessages(t, db, "Public")
	for _, c := range []struct {
		key              string
		repeats, holders int
	}{
		{"Ann|hello", 3, 2},
		{"Bo|" + picIM4Text, 2, 2},
		{"Cy|" + picIM4Text, 1, 1},
	} {
		msg := m[c.key]
		if msg == nil {
			t.Fatalf("%s missing from %v", c.key, m)
		}
		if msg["repeats"] != c.repeats {
			t.Errorf("%s repeats = %v, want %d", c.key, msg["repeats"], c.repeats)
		}
		if msg["observerCount"] != c.holders {
			t.Errorf("%s observerCount = %v (%T), want %d", c.key, msg["observerCount"], msg["observerCount"], c.holders)
		}
	}
}

// Two observers count as two even when they share a name: the count goes
// by the observer's key, and by its name only when it has no key.
func TestChannelPictureDetails2057_ObserverCountByKeyNotName(t *testing.T) {
	db, ids := picChDB(t, picDetRows())
	// rowid 3: another station that calls itself "C", like obsC.
	mustNoErr(t, execErr(db.conn, `INSERT INTO observers (id, name, iata) VALUES ('obsC2', 'C', 'CPH')`))
	picDetObs(t, db, ids[0], 3, `["aa"]`, picChBase.Add(time.Minute))
	msg := picDetMessages(t, db, "Public")["Ann|hello"]
	if msg["repeats"] != 2 || msg["observerCount"] != 2 {
		t.Fatalf("two keys, one name: repeats %v, observerCount %v; want 2 and 2", msg["repeats"], msg["observerCount"])
	}
}

// An observation whose observer is not known (no observer row, or none at
// all) makes the count unknown: observerCount is left out, never a count
// that leaves that observation out. repeats still counts it.
func TestChannelPictureDetails2057_NoObserverLeavesCountOut(t *testing.T) {
	db, ids := picChDB(t, picDetRows())
	db.channelPictures = newChannelPictureIndex()
	// Ann's text: heard again by an observation without an observer.
	mustNoErr(t, execErr(db.conn, `INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp, snr) VALUES (?, NULL, '["aa"]', ?, 5)`,
		ids[0], picChBase.Add(time.Minute).Unix()))
	// Bo's picture: its first observation names an observer row that does
	// not exist; obsO heard it too.
	mustNoErr(t, execErr(db.conn, `UPDATE observations SET observer_idx = 99 WHERE transmission_id = ?`, ids[1]))
	picDetObs(t, db, ids[1], 2, `[]`, picChBase.Add(11*time.Minute))

	m := picDetMessages(t, db, "Public")
	for _, key := range []string{"Ann|hello", "Bo|" + picIM4Text} {
		msg := m[key]
		if msg == nil {
			t.Fatalf("%s missing from %v", key, m)
		}
		if msg["repeats"] != 2 {
			t.Errorf("%s repeats = %v, want 2", key, msg["repeats"])
		}
		if n, ok := msg["observerCount"]; ok {
			t.Errorf("%s observerCount = %v, want it left out", key, n)
		}
	}
	// Cy's picture, heard by obsC only, keeps its count.
	if m["Cy|"+picIM4Text]["observerCount"] != 1 {
		t.Errorf("Cy observerCount = %v, want 1", m["Cy|"+picIM4Text]["observerCount"])
	}
}

func TestChannelPictureDetails2057_ObserverCountV2(t *testing.T) {
	// The v2 schema names the observer in observations.observer_id.
	db := pinTestDB(t, false, false)
	mustNoErr(t, execErr(db.conn, `ALTER TABLE observations ADD COLUMN observer_name TEXT`))
	for _, col := range []string{"snr REAL", "rssi REAL", "direction TEXT"} {
		mustNoErr(t, execErr(db.conn, `ALTER TABLE observations ADD COLUMN `+col))
	}
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
		VALUES ('1500AA', 'v2hash', ?, 1, 5, ?, 'Public')`, picChBase.Format(time.RFC3339), chanTextDecodedJSON("Public", "Ann", "hello"))
	mustNoErr(t, err)
	id, _ := res.LastInsertId()
	for i, o := range []string{"obsA", "obsB", "obsA"} {
		mustNoErr(t, execErr(db.conn, `INSERT INTO observations (transmission_id, observer_id, observer_name, path_json, timestamp) VALUES (?, ?, ?, ?, ?)`,
			id, o, o, `["0`+string(rune('a'+i))+`"]`, picChBase.Unix()+int64(i)))
	}
	msgs, _, err := db.getVisibleChannelMessages("Public", 10, 0, "", nil, nil)
	mustNoErr(t, err)
	if len(msgs) != 1 || msgs[0]["repeats"] != 3 || msgs[0]["observerCount"] != 2 {
		t.Fatalf("v2 message = %v, want repeats 3 and observerCount 2", msgs)
	}
}

func TestChannelPictureDetails2057_AirBytesOnPicturesOnly(t *testing.T) {
	db, ids := picChDB(t, picDetRows())
	db.channelPictures = newChannelPictureIndex()
	// Frames of 89 and 41 bytes for the two pictures, 30 for the plain text.
	frame := func(n int) string {
		b := make([]byte, n*2)
		for i := range b {
			b[i] = 'a'
		}
		return string(b)
	}
	mustNoErr(t, execErr(db.conn, `UPDATE transmissions SET raw_hex = ? WHERE id = ?`, frame(89), ids[1]))
	mustNoErr(t, execErr(db.conn, `UPDATE transmissions SET raw_hex = ? WHERE id = ?`, frame(41), ids[2]))
	mustNoErr(t, execErr(db.conn, `UPDATE transmissions SET raw_hex = ? WHERE id = ?`, frame(30), ids[0]))
	mustNoErr(t, execErr(db.conn, `UPDATE transmissions SET raw_hex = ? WHERE id = ?`, frame(30), ids[3]))

	m := picDetMessages(t, db, "Public")
	if got := m["Bo|"+picIM4Text]["airBytes"]; got != 89 {
		t.Errorf("channel data picture airBytes = %v, want 89", got)
	}
	if got := m["Cy|"+picIM4Text]["airBytes"]; got != 41 {
		t.Errorf("channel text picture airBytes = %v, want 41", got)
	}
	for _, k := range []string{"Ann|hello", "Di|im4:not a picture"} {
		if v, ok := m[k]["airBytes"]; ok {
			t.Errorf("%s carries airBytes %v: only a picture message does", k, v)
		}
	}

	// channelPictures off: no picture, so no airBytes on the text either.
	db.channelPictures = nil
	m = picDetMessages(t, db, "Public")
	if v, ok := m["Cy|"+picIM4Text]["airBytes"]; ok {
		t.Errorf("channelPictures off: airBytes %v on a picture text", v)
	}
	if m["Cy|"+picIM4Text]["observerCount"] != 1 {
		t.Errorf("observerCount does not depend on channelPictures: %v", m["Cy|"+picIM4Text])
	}
}

func TestChannelPictureDetails2057_LookLikePictureText(t *testing.T) {
	for text, want := range map[string]bool{
		picIM4Text:                        true,
		"im3:&(5B;<Gw?NCe(}TQ+C^R{IL0DaB": true,
		"im:ABCDEFGHijklmno":              true,
		"im12:ABCDE":                      true,
		"im4:not a picture":               false,
		"im4:":                            false,
		"im123:ABCDEFGH":                  false,
		"hello":                           false,
		"im4:ABCæDEF":                     false,
		"":                                false,
	} {
		if got := channelPictureTextShape(text); got != want {
			t.Errorf("channelPictureTextShape(%q) = %v, want %v", text, got, want)
		}
	}
	long := "im4:"
	for len(long) < 513 {
		long += "A"
	}
	if channelPictureTextShape(long) {
		t.Errorf("a %d-character text is over the page's limit (512)", len(long))
	}
}

// A picture sent again days later as the very same packet: one message,
// first_seen its first reception, timestamp its latest; the page says "Sent
// more than once" from these two.
func TestChannelPictureDetails2057_SentAgainKeepsFirstSeen(t *testing.T) {
	db, ids := picChDB(t, picDetRows())
	db.channelPictures = newChannelPictureIndex()
	later := picChBase.Add(10*time.Minute + 9*24*time.Hour)
	picDetObs(t, db, ids[1], 2, `["cc"]`, later)
	msg := picDetMessages(t, db, "Public")["Bo|"+picIM4Text]
	if msg["first_seen"] != picChBase.Add(10*time.Minute).Format(time.RFC3339) {
		t.Errorf("first_seen = %v", msg["first_seen"])
	}
	if msg["timestamp"] != later.UTC().Format(time.RFC3339) {
		t.Errorf("timestamp = %v, want the latest reception %s", msg["timestamp"], later.UTC().Format(time.RFC3339))
	}
	if msg["repeats"] != 2 || msg["observerCount"] != 2 {
		t.Errorf("both sendings in one count: %v", msg)
	}
}

// Hidden and blacklisted observers: repeats counts every observation, a
// blacklisted observer's too; observerCount follows that rule.
func TestChannelPictureDetails2057_BlacklistedObserverFollowsRepeats(t *testing.T) {
	f := hidSetup(t, "none", "Somebody", []hidTx{
		{"c2057000000000a1", 5, chanTextDecodedJSON("Public", "Ann", "hello"), time.Hour},
	})
	id := f.ids["c2057000000000a1"]
	mustNoErr(t, execErr(f.srv.db.conn, `UPDATE transmissions SET channel_hash = 'Public' WHERE id = ?`, id))
	// obs2 (rowid 2) hears it too, and is blacklisted.
	mustNoErr(t, execErr(f.srv.db.conn, `INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
		VALUES (?, 2, 4, -100, '["bb"]', ?)`, id, time.Now().Add(-50*time.Minute).Unix()))
	f.cfg.ObserverBlacklist = []string{"obs2"}

	w := f.get("/api/channels/Public/messages")
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var body struct {
		Messages []struct {
			Text          string `json:"text"`
			Repeats       int    `json:"repeats"`
			ObserverCount *int   `json:"observerCount"`
		} `json:"messages"`
	}
	mustNoErr(t, json.Unmarshal(w.Body.Bytes(), &body))
	for _, m := range body.Messages {
		if m.Text != "hello" {
			continue
		}
		if m.ObserverCount == nil {
			t.Fatalf("observerCount missing: %s", w.Body.String())
		}
		if m.Repeats != 2 || *m.ObserverCount != 2 {
			t.Fatalf("repeats %d, observerCount %d: the blacklisted observer must count in both or in neither", m.Repeats, *m.ObserverCount)
		}
		return
	}
	t.Fatalf("message not listed: %s", w.Body.String())
}

func picDetClientConfig(t *testing.T, router *mux.Router) map[string]interface{} {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
	if w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	var body map[string]interface{}
	mustNoErr(t, json.Unmarshal(w.Body.Bytes(), &body))
	return body
}

func TestChannelPictureDetails2057_FrameAirtimeTable(t *testing.T) {
	srv, router := setupTestServer(t)
	check := func(t *testing.T, preset lora.Preset) {
		t.Helper()
		raw, ok := picDetClientConfig(t, router)["frameAirtimeMs"].([]interface{})
		if !ok {
			t.Fatalf("frameAirtimeMs missing or not an array")
		}
		if len(raw) != channelFrameMaxBytes+1 {
			t.Fatalf("frameAirtimeMs has %d entries, want %d (0..%d bytes)", len(raw), channelFrameMaxBytes+1, channelFrameMaxBytes)
		}
		for n, v := range raw {
			want := math.Round(float64(lora.TimeOnAir(n, preset)) / float64(time.Millisecond))
			if v != want {
				t.Fatalf("frameAirtimeMs[%d] = %v, want %v (lora.TimeOnAir)", n, v, want)
			}
		}
	}
	check(t, defaultLoRaPreset())
	// The default preset: a 89-byte frame is about 0.6 s, 161 bytes about 1 s.
	tbl := picDetClientConfig(t, router)["frameAirtimeMs"].([]interface{})
	if tbl[89].(float64) < 400 || tbl[161].(float64) > 1500 {
		t.Errorf("default preset: 89 bytes %v ms, 161 bytes %v ms", tbl[89], tbl[161])
	}

	srv.cfg.Analytics = &AnalyticsConfig{LoRaPreset: &LoRaPresetConfig{SF: 11, BWkHz: 250}}
	check(t, resolveLoRaPresetConfig(srv.cfg, nil))

	// #2067: every channel message's airtime reads it, so it stays with
	// channelPictures off.
	off := false
	srv.cfg.ChannelPictures = &ChannelPicturesConfig{Enabled: &off}
	check(t, resolveLoRaPresetConfig(srv.cfg, nil))
}
