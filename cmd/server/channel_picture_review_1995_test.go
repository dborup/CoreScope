package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Review of PR 1995 (#1986), findings 4 and 9a.

// channelListSeed1995 is a channel list without a single picture: Public
// with two texts (CPH and OSL), #test with a text whose stored JSON has no
// text (lastMessage and lastSender null), and a GRP_DATA row of another
// app on Public, which the picture index reads and drops.
func channelListSeed1995(t *testing.T) *DB {
	t.Helper()
	db := pinTestDB(t, true, false)
	exec := func(q string, args ...interface{}) sql.Result {
		t.Helper()
		res, err := db.conn.Exec(q, args...)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	exec(`INSERT INTO observers (id, name, iata) VALUES ('obsC', 'C', 'CPH'), ('obsO', 'O', 'OSL')`)
	base := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	for i, r := range []struct {
		pt      int
		channel interface{}
		json    string
		minute  int
		obs     int
	}{
		{5, "Public", `{"type":"CHAN","channel":"Public","sender":"Ann","text":"Ann: hello"}`, 0, 1},
		{5, "Public", `{"type":"CHAN","channel":"Public","sender":"Bo","text":"Bo: hi \u003cthere\u003e \u0026 more"}`, 5, 2},
		{5, "#test", `{"type":"CHAN","channel":"#test","decryptionStatus":"decrypted"}`, 3, 1},
		{6, nil, `{"type":"GRP_DATA","channel":"Public","decryptionStatus":"decrypted","dataType":336,"dataLen":3,"decryptedBlob":"010203"}`, 7, 1},
	} {
		at := base.Add(time.Duration(r.minute) * time.Minute)
		res := exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES ('1500AA', ?, ?, 1, ?, ?, ?)`, fmt.Sprintf("h1995-%d", i), at.Format(time.RFC3339), r.pt, r.json, r.channel)
		id, _ := res.LastInsertId()
		exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp) VALUES (?, ?, '[]', ?)`, id, r.obs, at.Unix())
	}
	return db
}

// channelListGolden1995 is the JSON of queryChannels on master (62fa9dbd)
// for the seed above, all regions and region CPH: the same test body run
// against master's cmd/server printed exactly these bytes.
var channelListGolden1995 = map[string]string{
	"":    `[{"hash":"Public","lastActivity":"2026-12-01T12:05:00Z","lastMessage":"hi \u003cthere\u003e \u0026 more","lastSender":"Bo","messageCount":2,"name":"Public","oldestMessage":"2026-12-01T12:00:00Z"},{"hash":"#test","lastActivity":"2026-12-01T12:03:00Z","lastMessage":null,"lastSender":null,"messageCount":1,"name":"#test","oldestMessage":"2026-12-01T12:03:00Z"}]`,
	"CPH": `[{"hash":"#test","lastActivity":"2026-12-01T12:03:00Z","lastMessage":null,"lastSender":null,"messageCount":1,"name":"#test","oldestMessage":"2026-12-01T12:03:00Z"},{"hash":"Public","lastActivity":"2026-12-01T12:00:00Z","lastMessage":"hello","lastSender":"Ann","messageCount":1,"name":"Public","oldestMessage":"2026-12-01T12:00:00Z"}]`,
}

func channelListJSON1995(t *testing.T, db *DB, key string) string {
	t.Helper()
	e, err := db.queryChannels(channelsRegionKey(key))
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(e.channels)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// TestChannelPictures1995_ChannelListJSONUnchanged: with no picture in the
// database, /api/channels' list is byte for byte master's, with the
// picture index off and on (finding 4: the list is built from a named row
// type now, and must not change shape).
func TestChannelPictures1995_ChannelListJSONUnchanged(t *testing.T) {
	db := channelListSeed1995(t)
	for _, on := range []bool{false, true} {
		db.channelPictures = nil
		if on {
			db.channelPictures = newChannelPictureIndex()
		}
		for _, key := range []string{"", "CPH"} {
			if got := channelListJSON1995(t, db, key); got != channelListGolden1995[key] {
				t.Errorf("pictures on=%v region %q:\n got %s\nwant %s", on, key, got, channelListGolden1995[key])
			}
		}
	}
}

// TestChannelPictures1995_PerChannelLimit: one channel full of pictures
// keeps only its newest perChannel, and the pictures of the other channels
// stay (finding 9a), on the first read, on a read of new rows and on a
// rebuild.
func TestChannelPictures1995_PerChannelLimit(t *testing.T) {
	var rows []picChTx
	rows = append(rows, picChPic("#quiet", "Q", 0))
	for i := 1; i <= 9; i++ {
		rows = append(rows, picChPic("#flood", "F", i))
	}
	db, ids := picChDB(t, rows)
	idx := newChannelPictureIndex()
	idx.max, idx.perChannel = 5, 3
	now := picChBase
	idx.now = func() time.Time { return now }
	db.channelPictures = idx

	check := func(stage string, wantFlood []int64) {
		t.Helper()
		gotFlood, _ := idx.ids("#flood")
		gotQuiet, _ := idx.ids("#quiet")
		want, _ := json.Marshal(wantFlood)
		if gotFlood != string(want) || gotQuiet != fmt.Sprintf("[%d]", ids[0]) || idx.n != len(wantFlood)+1 {
			t.Errorf("%s: #flood %s (want %s), #quiet %s (want [%d]), n %d", stage, gotFlood, want, gotQuiet, ids[0], idx.n)
		}
	}
	mustNoErr(t, idx.refresh(db.conn))
	check("first read", ids[7:10])

	more := picChInsert(t, db, []picChTx{picChPic("#flood", "F", 20), picChPic("#flood", "F", 21)})
	mustNoErr(t, idx.refresh(db.conn))
	check("new rows", []int64{ids[9], more[0], more[1]})

	now = now.Add(channelPictureRebuildEvery)
	mustNoErr(t, idx.refresh(db.conn))
	check("rebuild", []int64{ids[9], more[0], more[1]})

	// The total cap still holds across channels.
	idx.perChannel = 100
	idx.max = 2
	now = now.Add(channelPictureRebuildEvery)
	mustNoErr(t, idx.refresh(db.conn))
	if idx.n != 2 {
		t.Errorf("total cap: n %d, want 2", idx.n)
	}
}

// TestChannelPictures1995_VendorLicenceLink: the served decoder bundle,
// which carries no licence banner, names its licences in a Link header,
// and the licence texts it names are served (finding 10).
func TestChannelPictures1995_VendorLicenceLink(t *testing.T) {
	h := spaHandler("../../public", http.FileServer(http.Dir("../../public")))
	get := func(path string) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		return rec
	}
	const dir = "/vendor/mcoimg-meshmonitor-46a0d4b/"
	rec := get(dir + "mcoimg-meshmonitor.global.js")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "MCOImgMeshMonitor") {
		t.Fatalf("bundle: %d", rec.Code)
	}
	link := rec.Header().Get("Link")
	for _, want := range []string{`<` + dir + `LICENSE>; rel="license"`, `<` + dir + `LICENSE-meshcore-open>; rel="license"`} {
		if !strings.Contains(link, want) {
			t.Errorf("Link %q lacks %q", link, want)
		}
	}
	for path, text := range map[string]string{dir + "LICENSE": "BSD 3-Clause", dir + "LICENSE-meshcore-open": "MIT License"} {
		if r := get(path); r.Code != 200 || !strings.Contains(r.Body.String(), text) || strings.Contains(r.Body.String(), "<html") {
			t.Errorf("%s: %d, want the licence text", path, r.Code)
		}
	}
	if l := get("/app.js").Header().Get("Link"); l != "" {
		t.Errorf("another file got a Link header: %q", l)
	}
}
