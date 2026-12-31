package main

import (
	"fmt"
	"math/rand"
	"os"
	"sort"
	"strings"
	"testing"
	"time"
)

// #1986: Channels lists GRP_DATA pictures next to channel text. This
// measures the channel list and message queries on a store of 300,000
// transmissions with the production indexes (pinTestDB) and prints each
// query plan. It is slow (about a minute to seed), so it runs only with
// CORESCOPE_PICTURE_BENCH=1:
//
//	CORESCOPE_PICTURE_BENCH=1 go test -run TestChannelPictureBench1986 -v .

const picBenchTx = 300000

// picBenchSeed fills db with picBenchTx transmissions: 55% adverts, 30%
// channel text (a fifth of it on channels the server cannot read), 2%
// channel data (one in fifteen of it a picture, the rest other apps' data
// or unreadable) and the rest other types; 1-3 observations each.
func picBenchSeed(t testing.TB, db *DB) (pictures int) {
	t.Helper()
	rng := rand.New(rand.NewSource(1986))
	// The columns the message query reads that pinTestDB leaves out.
	for _, col := range []string{"snr REAL", "rssi REAL", "direction TEXT"} {
		if _, err := db.conn.Exec(`ALTER TABLE observations ADD COLUMN ` + col); err != nil {
			t.Fatal(err)
		}
	}
	tx, err := db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i, iata := range []string{"CPH", "AAR", "OSL", "STO", "ODE", "AAL"} {
		if _, err := tx.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, ?, ?)`, fmt.Sprintf("obs%d", i), fmt.Sprintf("Observer %d", i), iata); err != nil {
			t.Fatal(err)
		}
	}
	insTx, err := tx.Prepare(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash) VALUES ('1500AA', ?, ?, 1, ?, ?, ?)`)
	if err != nil {
		t.Fatal(err)
	}
	insObs, err := tx.Prepare(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp, snr, rssi, direction) VALUES (?, ?, '["AB","CD"]', ?, 6.5, -90, 'rx')`)
	if err != nil {
		t.Fatal(err)
	}
	channels := []string{"Public", "Public", "Public", "#test", "#dk", "#aarhus", "#mesh"}
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < picBenchTx; i++ {
		ts := start.Add(time.Duration(i) * 8 * time.Second)
		var pt int
		var dj, ch interface{}
		r := rng.Intn(100)
		switch {
		case r < 55:
			pt, dj = 4, `{"type":"ADVERT","name":"Node `+fmt.Sprint(rng.Intn(2000))+`"}`
		case r < 85:
			pt = 5
			if rng.Intn(5) == 0 {
				ch = fmt.Sprintf("enc_%02X", rng.Intn(256))
				dj = `{"type":"GRP_TXT","channelHash":12}`
			} else {
				c := channels[rng.Intn(len(channels))]
				ch = c
				dj = chanTextDecodedJSON(c, fmt.Sprintf("User%d", rng.Intn(300)), fmt.Sprintf("message %d", i))
			}
		case r < 87:
			pt = 6
			switch rng.Intn(15) {
			case 0:
				c := []string{"public", "public", "#test", "#dk"}[rng.Intn(4)]
				dj = pictureDecodedJSON(c, fmt.Sprintf("User%d", rng.Intn(300)))
				pictures++
			case 1, 2, 3, 4, 5:
				dj = `{"type":"GRP_DATA","channel":"public","decryptionStatus":"decrypted","dataType":336,"dataLen":2,"decryptedBlob":"0102"}`
			default:
				dj = `{"type":"GRP_DATA","channelHash":12,"decryptionStatus":"no_key"}`
			}
		default:
			pt, dj = []int{1, 2, 3, 8, 9}[rng.Intn(5)], `{"type":"OTHER"}`
		}
		res, err := insTx.Exec(fmt.Sprintf("%016x", i), ts.Format(time.RFC3339), pt, dj, ch)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		for o, n := 0, 1+rng.Intn(3); o < n; o++ {
			if _, err := insObs.Exec(id, 1+rng.Intn(6), ts.Unix()+int64(o)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return pictures
}

// picBenchTime returns the median of n runs of f.
func picBenchTime(n int, f func()) time.Duration {
	d := make([]time.Duration, n)
	for i := range d {
		t0 := time.Now()
		f()
		d[i] = time.Since(t0)
	}
	sort.Slice(d, func(a, b int) bool { return d[a] < d[b] })
	return d[n/2]
}

// picBenchPlan is EXPLAIN QUERY PLAN of query, one detail per line.
func picBenchPlan(t testing.TB, db *DB, query string, args ...interface{}) string {
	t.Helper()
	rows, err := db.conn.Query("EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatalf("explain: %v", err)
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		lines = append(lines, "    "+detail)
	}
	return strings.Join(lines, "\n")
}

func TestChannelPictureBench1986(t *testing.T) {
	if os.Getenv("CORESCOPE_PICTURE_BENCH") != "1" {
		t.Skip("set CORESCOPE_PICTURE_BENCH=1")
	}
	db := pinTestDB(t, true, false)
	t0 := time.Now()
	pictures := picBenchSeed(t, db)
	t.Logf("seeded %d transmissions (%d pictures) in %v", picBenchTx, pictures, time.Since(t0).Round(time.Millisecond))
	picBenchSetup(db)
	if db.channelPictures != nil {
		t0 = time.Now()
		mustNoErr(t, db.channelPictures.refresh(db.conn))
		t.Logf("picture index: first read (and each rebuild) %v, %d pictures", time.Since(t0).Round(10*time.Microsecond), db.channelPictures.n)
		t.Logf("picture index: read with no new rows median of 5: %v", picBenchTime(5, func() { mustNoErr(t, db.channelPictures.refresh(db.conn)) }).Round(time.Microsecond))
	}

	type run struct {
		name string
		f    func()
	}
	runs := []run{
		{"channel list, all regions (uncached)", func() { mustNoErr(t, db.queryChannelsErr("")) }},
		{"channel list, region CPH (uncached)", func() { mustNoErr(t, db.queryChannelsErr("CPH")) }},
		{"messages Public, newest 200", func() { _, _, err := db.getVisibleChannelMessages("Public", 200, 0, "", nil, nil); mustNoErr(t, err) }},
		{"messages Public, offset 5000", func() {
			_, _, err := db.getVisibleChannelMessages("Public", 200, 5000, "", nil, nil)
			mustNoErr(t, err)
		}},
		{"messages #test, region CPH", func() { _, _, err := db.getVisibleChannelMessages("#test", 200, 0, "CPH", nil, nil); mustNoErr(t, err) }},
	}
	for _, r := range runs {
		r.f() // warm the page cache and the picture index
		t.Logf("%-40s median of 5: %v", r.name, picBenchTime(5, r.f).Round(10*time.Microsecond))
	}
	for _, p := range picBenchPlans(t, db) {
		t.Logf("EXPLAIN QUERY PLAN %s\n%s", p[0], p[1])
	}
	if out := os.Getenv("CORESCOPE_PICTURE_BENCH_OUT"); out != "" {
		if _, err := db.conn.Exec(`VACUUM INTO ?`, out); err != nil {
			t.Fatal(err)
		}
	}
}

func mustNoErr(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (db *DB) queryChannelsErr(key string) error {
	_, err := db.queryChannels(key)
	return err
}

// picBenchSetup switches the picture index on, as channelPictures.enabled
// (the default) does.
func picBenchSetup(db *DB) { db.channelPictures = newChannelPictureIndex() }

// picBenchPlans are the plans of the queries #1986 adds or changes.
func picBenchPlans(t testing.TB, db *DB) [][2]string {
	ids, _ := db.channelPictures.ids("Public")
	return [][2]string{
		{"channel list (text, unchanged)", picBenchPlan(t, db, channelsSQL(true, "", true))},
		{"picture index read", picBenchPlan(t, db, channelPictureScanSQL, 0)},
		{"picture region filter", picBenchPlan(t, db, `SELECT t.id FROM transmissions t WHERE t.id IN (SELECT value FROM json_each(?2)) AND `+channelRegionSQL(true, "t", "?"), "CPH", db.channelPictures.allIDs())},
		{"messages count with pictures", picBenchPlan(t, db, `SELECT COUNT(*) FROM `+channelMessagesWithPicturesFrom, "Public", ids)},
		{"messages page with pictures", picBenchPlan(t, db, `SELECT t.id, COALESCE((SELECT MAX(timestamp) FROM observations WHERE transmission_id = t.id), 0) AS latest_obs_epoch FROM `+channelMessagesWithPicturesFrom+` ORDER BY latest_obs_epoch DESC, t.id DESC LIMIT ? OFFSET ?`, "Public", ids, 200, 0)},
	}
}
