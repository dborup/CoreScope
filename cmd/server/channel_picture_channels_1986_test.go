package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

// #1986: Channels lists a GRP_DATA picture as one message of its channel:
// in the channel list (count, last message, oldest), on a page of messages
// (count, order, offset), under a region filter, from rows stored before
// the server started and from rows added since; channelPictures.enabled
// false lists none.

type picChTx struct {
	pt      int
	channel string // channel_hash for a text message
	json    string
	minute  int // first_seen and observation time, minutes after the base
	iata    string
}

var picChBase = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

// picChDB is a pinTestDB (the production indexes, v3) with two observers,
// CPH (rowid 1) and OSL (rowid 2), and rows.
func picChDB(t *testing.T, rows []picChTx) (*DB, []int64) {
	t.Helper()
	db := pinTestDB(t, true, false)
	for _, col := range []string{"snr REAL", "rssi REAL", "direction TEXT"} {
		mustNoErr(t, execErr(db.conn, `ALTER TABLE observations ADD COLUMN `+col))
	}
	mustNoErr(t, execErr(db.conn, `INSERT INTO observers (id, name, iata) VALUES ('obsC', 'C', 'CPH'), ('obsO', 'O', 'OSL')`))
	return db, picChInsert(t, db, rows)
}

func execErr(conn *sql.DB, q string, args ...interface{}) error {
	_, err := conn.Exec(q, args...)
	return err
}

func picChInsert(t *testing.T, db *DB, rows []picChTx) []int64 {
	t.Helper()
	var ids []int64
	for i, r := range rows {
		at := picChBase.Add(time.Duration(r.minute) * time.Minute)
		var ch interface{}
		if r.channel != "" {
			ch = r.channel
		}
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES ('1500AA', ?, ?, 1, ?, ?, ?)`, fmt.Sprintf("%x-%d", at.UnixNano(), i), at.Format(time.RFC3339), r.pt, r.json, ch)
		mustNoErr(t, err)
		id, _ := res.LastInsertId()
		obs := 1
		if r.iata == "OSL" {
			obs = 2
		}
		mustNoErr(t, execErr(db.conn, `INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp, snr) VALUES (?, ?, '[]', ?, 5)`, id, obs, at.Unix()))
		ids = append(ids, id)
	}
	return ids
}

func picChText(channel, sender, text string, minute int) picChTx {
	return picChTx{5, channel, chanTextDecodedJSON(channel, sender, text), minute, "CPH"}
}

func picChPic(channel, sender string, minute int) picChTx {
	return picChTx{6, "", pictureDecodedJSON(channel, sender), minute, "CPH"}
}

// picChRows: Public has three texts and two pictures (sent to the key
// "public"), the newest message a picture; #pics has only a picture;
// noise that is not a picture sits on Public too.
func picChRows() []picChTx {
	osl := picChPic("public", "Far", 25)
	osl.iata = "OSL"
	return []picChTx{
		picChText("Public", "Ann", "one", 0),
		picChPic("public", "Bo", 10),
		picChText("Public", "Cy", "two", 20),
		osl,
		picChText("Public", "Di", "three", 30),
		picChPic("#pics", "Ed", 35),
		picChPic("public", "Bo", 40),
		{6, "", `{"type":"GRP_DATA","channel":"public","decryptionStatus":"decrypted","dataType":336,"dataLen":2,"decryptedBlob":"0102"}`, 45, "CPH"},
		{6, "", `{"type":"GRP_DATA","channelHash":12,"decryptionStatus":"no_key"}`, 46, "CPH"},
		picChText("#test", "Fa", "text only", 50),
	}
}

func picChannel(t *testing.T, db *DB, region, name string) map[string]interface{} {
	t.Helper()
	e, err := db.queryChannels(channelsRegionKey(region))
	mustNoErr(t, err)
	for _, c := range e.channels {
		if c["name"] == name {
			return c
		}
	}
	return nil
}

func TestChannelPictures1986_ChannelList(t *testing.T) {
	db, _ := picChDB(t, picChRows())
	db.channelPictures = newChannelPictureIndex()

	pub := picChannel(t, db, "", "Public")
	if pub == nil {
		t.Fatal("Public missing")
	}
	if pub["messageCount"] != 6 {
		t.Errorf("Public messageCount = %v, want 6 (3 texts + 3 pictures, noise left out)", pub["messageCount"])
	}
	if pub["lastMessage"] != picIM4Text || pub["lastSender"] != "Bo" {
		t.Errorf("last message = %v / %v, want the picture from Bo", pub["lastMessage"], pub["lastSender"])
	}
	if pub["lastActivity"] != picChBase.Add(40*time.Minute).Format(time.RFC3339) || pub["oldestMessage"] != picChBase.Format(time.RFC3339) {
		t.Errorf("times %v / %v", pub["lastActivity"], pub["oldestMessage"])
	}
	pics := picChannel(t, db, "", "#pics")
	if pics == nil || pics["messageCount"] != 1 || pics["lastSender"] != "Ed" || pics["hash"] != "#pics" {
		t.Errorf("#pics (pictures only) = %v", pics)
	}
	if c := picChannel(t, db, "", "#test"); c == nil || c["messageCount"] != 1 || c["lastMessage"] != "text only" {
		t.Errorf("#test unchanged: %v", c)
	}
	e, _ := db.queryChannels("")
	var order []string
	for _, c := range e.channels {
		order = append(order, c["name"].(string))
	}
	if strings.Join(order, ",") != "#test,Public,#pics" {
		t.Errorf("order by last activity = %v", order)
	}

	// Region: the picture heard only in OSL does not count under CPH.
	if c := picChannel(t, db, "CPH", "Public"); c == nil || c["messageCount"] != 5 {
		t.Errorf("Public under CPH = %v, want 5", c)
	}
	if c := picChannel(t, db, "OSL", "Public"); c == nil || c["messageCount"] != 1 || c["lastSender"] != "Far" {
		t.Errorf("Public under OSL = %v, want only the OSL picture", c)
	}
}

func TestChannelPictures1986_OffListsAsBefore(t *testing.T) {
	db, _ := picChDB(t, picChRows())
	// db.channelPictures stays nil: channelPictures.enabled false.
	pub := picChannel(t, db, "", "Public")
	if pub["messageCount"] != 3 || pub["lastMessage"] != "three" {
		t.Errorf("off: Public = %v, want the 3 texts only", pub)
	}
	if picChannel(t, db, "", "#pics") != nil {
		t.Error("off: a pictures-only channel is listed")
	}
	msgs, total, err := db.getVisibleChannelMessages("Public", 50, 0, "", nil, nil)
	mustNoErr(t, err)
	if total != 3 || len(msgs) != 3 {
		t.Errorf("off: %d of %d messages, want 3", len(msgs), total)
	}
}

func picChTexts(msgs []jsonObject) string {
	var s []string
	for _, m := range msgs {
		s = append(s, fmt.Sprintf("%v|%v", m["sender"], m["text"]))
	}
	return strings.Join(s, " ; ")
}

func TestChannelPictures1986_Messages(t *testing.T) {
	db, ids := picChDB(t, picChRows())
	db.channelPictures = newChannelPictureIndex()

	msgs, total, err := db.getVisibleChannelMessages("Public", 50, 0, "", nil, nil)
	mustNoErr(t, err)
	want := "Ann|one ; Bo|" + picIM4Text + " ; Cy|two ; Far|" + picIM4Text + " ; Di|three ; Bo|" + picIM4Text
	if total != 6 || picChTexts(msgs) != want {
		t.Fatalf("total %d\n got %s\nwant %s", total, picChTexts(msgs), want)
	}
	if msgs[1]["packetId"] != int(ids[1]) {
		t.Errorf("the picture's packetId = %v, want %d", msgs[1]["packetId"], ids[1])
	}

	// Pages of two, newest first: every message once.
	seen := map[interface{}]int{}
	for off := 0; off < 8; off += 2 {
		page, tot, err := db.getVisibleChannelMessages("Public", 2, off, "", nil, nil)
		mustNoErr(t, err)
		if tot != 6 {
			t.Errorf("offset %d: total %d", off, tot)
		}
		for _, m := range page {
			seen[m["packetId"]]++
		}
	}
	if len(seen) != 6 {
		t.Errorf("pages held %d distinct messages, want 6: %v", len(seen), seen)
	}
	for id, n := range seen {
		if n != 1 {
			t.Errorf("message %v on %d pages", id, n)
		}
	}

	// Region filter.
	cph, total, err := db.getVisibleChannelMessages("Public", 50, 0, "CPH", nil, nil)
	mustNoErr(t, err)
	if total != 5 || strings.Contains(picChTexts(cph), "Far|") {
		t.Errorf("CPH: total %d %s", total, picChTexts(cph))
	}
	pics, total, err := db.getVisibleChannelMessages("#pics", 50, 0, "", nil, nil)
	mustNoErr(t, err)
	if total != 1 || picChTexts(pics) != "Ed|"+picIM4Text {
		t.Errorf("#pics: %d %s", total, picChTexts(pics))
	}
	// A channel without pictures keeps the text query.
	tst, total, err := db.getVisibleChannelMessages("#test", 50, 0, "", nil, nil)
	mustNoErr(t, err)
	if total != 1 || picChTexts(tst) != "Fa|text only" {
		t.Errorf("#test: %d %s", total, picChTexts(tst))
	}
}

func TestChannelPictures1986_NewRowsAndRebuild(t *testing.T) {
	db, ids := picChDB(t, picChRows())
	idx := newChannelPictureIndex()
	now := picChBase
	idx.now = func() time.Time { return now }
	db.channelPictures = idx

	if c := picChannel(t, db, "", "Public"); c["messageCount"] != 6 {
		t.Fatalf("start: %v", c["messageCount"])
	}
	// A picture stored after the first read is listed on the next.
	picChInsert(t, db, []picChTx{picChPic("public", "Gus", 60)})
	if c := picChannel(t, db, "", "Public"); c["messageCount"] != 7 || c["lastSender"] != "Gus" {
		t.Errorf("new picture: %v / %v", c["messageCount"], c["lastSender"])
	}
	// A removed row stays until the next rebuild, then drops out.
	mustNoErr(t, execErr(db.conn, `DELETE FROM observations WHERE transmission_id = ?`, ids[1]))
	mustNoErr(t, execErr(db.conn, `DELETE FROM transmissions WHERE id = ?`, ids[1]))
	if _, total, _ := db.getVisibleChannelMessages("Public", 50, 0, "", nil, nil); total != 6 {
		t.Errorf("a removed picture is never counted by the message query: total %d", total)
	}
	now = now.Add(channelPictureRebuildEvery)
	if c := picChannel(t, db, "", "Public"); c["messageCount"] != 6 {
		t.Errorf("after the rebuild: %v, want 6", c["messageCount"])
	}
}

func TestChannelPictures1986_IndexIsBounded(t *testing.T) {
	db, ids := picChDB(t, picChRows())
	idx := newChannelPictureIndex()
	idx.max = 2
	db.channelPictures = idx
	mustNoErr(t, idx.refresh(db.conn))
	if idx.n != 2 {
		t.Fatalf("held %d, want 2", idx.n)
	}
	// The newest two: the #pics picture (ids[5]) and Bo's at 40 (ids[6]).
	got, _ := idx.ids("Public")
	gotPics, _ := idx.ids("#pics")
	if got != fmt.Sprintf("[%d]", ids[6]) || gotPics != fmt.Sprintf("[%d]", ids[5]) {
		t.Errorf("kept Public %s #pics %s", got, gotPics)
	}
}

// TestChannelPictures1986_LegacyPublicCasing: text stored before the
// ingestor's casing migration says "public"; its pictures join that channel
// instead of making a second one.
func TestChannelPictures1986_LegacyPublicCasing(t *testing.T) {
	db, _ := picChDB(t, []picChTx{
		picChText("public", "Ann", "old casing", 0),
		picChPic("public", "Bo", 10),
	})
	db.channelPictures = newChannelPictureIndex()
	e, err := db.queryChannels("")
	mustNoErr(t, err)
	if len(e.channels) != 1 || e.channels[0]["name"] != "public" || e.channels[0]["messageCount"] != 2 {
		t.Fatalf("want one channel public with 2 messages, got %v", e.channels)
	}
	_, total, err := db.getVisibleChannelMessages("public", 50, 0, "", nil, nil)
	mustNoErr(t, err)
	if total != 2 {
		t.Errorf("messages of public: %d, want 2", total)
	}
}

// TestChannelPictures1986_QueryPlans: neither the index's read nor the
// message queries scan the transmissions table.
func TestChannelPictures1986_QueryPlans(t *testing.T) {
	db, _ := picChDB(t, picChRows())
	db.channelPictures = newChannelPictureIndex()
	mustNoErr(t, db.channelPictures.refresh(db.conn))
	ids, _ := db.channelPictures.ids("Public")
	for name, q := range map[string]struct {
		sql  string
		args []interface{}
	}{
		"index read": {channelPictureScanSQL, []interface{}{0}},
		"count":      {`SELECT COUNT(*) FROM ` + channelMessagesWithPicturesFrom, []interface{}{"Public", ids}},
		"page": {`SELECT t.id, COALESCE((SELECT MAX(timestamp) FROM observations WHERE transmission_id = t.id), 0) AS e
			FROM ` + channelMessagesWithPicturesFrom + ` ORDER BY e DESC, t.id DESC LIMIT ? OFFSET ?`, []interface{}{"Public", ids, 50, 0}},
	} {
		plan := picBenchPlan(t, db, q.sql, q.args...)
		t.Logf("%s:\n%s", name, plan)
		for _, line := range strings.Split(plan, "\n") {
			l := strings.TrimSpace(line)
			// These queries name the table transmissions; "SCAN t" is the
			// derived table of ids, read once.
			if l == "SCAN transmissions" || strings.HasPrefix(l, "SCAN transmissions ") {
				t.Errorf("%s scans the table: %s", name, l)
			}
		}
		if name == "index read" && !strings.Contains(plan, "idx_transmissions_payload_type") {
			t.Errorf("index read does not use idx_transmissions_payload_type:\n%s", plan)
		}
	}
}

// TestChannelPictures1986_HiddenSenderParity: Channels shows a picture from
// a hidden or blacklisted sender's name exactly as it shows that sender's
// text message, in the list and on the message page.
func TestChannelPictures1986_HiddenSenderParity(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f, name := picVisibilityFixture(t, mode)
			mustNoErr(t, execErr(f.srv.db.conn, `UPDATE transmissions SET channel_hash = json_extract(decoded_json, '$.channel') WHERE payload_type = 5 AND json_extract(decoded_json, '$.type') = 'CHAN'`))
			f.srv.db.channelPictures = newChannelPictureIndex()

			var resp struct {
				Messages []struct {
					Sender     string `json:"sender"`
					Text       string `json:"text"`
					PacketHash string `json:"packetHash"`
				} `json:"messages"`
				Total int `json:"total"`
			}
			w := f.get("/api/channels/Public/messages?limit=200")
			mustNoErr(t, json.Unmarshal(w.Body.Bytes(), &resp))
			var text, pic bool
			for _, m := range resp.Messages {
				if m.PacketHash == picHashText {
					text = m.Sender == name
				}
				if m.PacketHash == picHashPic {
					pic = m.Sender == name && m.Text == picIM4Text
				}
			}
			if !text {
				t.Fatalf("the sender's text message is not shown, so the rule changed: %s", w.Body.String())
			}
			if !pic {
				t.Errorf("text shown, picture not: a picture must follow the text message's rule: %s", w.Body.String())
			}
			lw := f.get("/api/channels")
			if !strings.Contains(lw.Body.String(), `"name":"Public"`) {
				t.Errorf("channel list: %s", lw.Body.String())
			}
		})
	}
}
