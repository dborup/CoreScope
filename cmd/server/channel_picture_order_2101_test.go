package main

import (
	"fmt"
	"sort"
	"testing"
)

// #2101: the picture index keeps what it holds by time and then id (not by
// arrival), and the channel list names the same last message as the newest
// page when two messages share a time.

// picOrderPageLast is the sender of the newest message on the page.
func picOrderPageLast(t *testing.T, db *DB, channel string) string {
	t.Helper()
	msgs, _, err := db.getVisibleChannelMessages(channel, 50, 0, "", nil, nil)
	mustNoErr(t, err)
	if len(msgs) == 0 {
		t.Fatal("no messages")
	}
	s, _ := msgs[len(msgs)-1]["sender"].(string)
	return s
}

func TestChannelPictures2101_LastSenderEqualTimes(t *testing.T) {
	const ch = "Public"
	cases := []struct {
		name string
		rows []picChTx // all at the same minute, in insertion order
		want string    // the higher id: the last row
	}{
		{"text then picture", []picChTx{picChText(ch, "A", "hi", 10), picChPic(ch, "B", 10)}, "B"},
		{"picture then text", []picChTx{picChPic(ch, "B", 10), picChText(ch, "A", "hi", 10)}, "A"},
		{"two pictures", []picChTx{picChPic(ch, "B", 10), picChPic(ch, "C", 10)}, "C"},
		{"two pictures, other order", []picChTx{picChPic(ch, "C", 10), picChPic(ch, "B", 10)}, "B"},
	}
	for _, tc := range cases {
		for _, region := range []string{"", "CPH"} {
			t.Run(tc.name+"/region="+region, func(t *testing.T) {
				db, _ := picChDB(t, tc.rows)
				db.channelPictures = newChannelPictureIndex()
				if got := picOrderPageLast(t, db, ch); got != tc.want {
					t.Fatalf("page newest sender %q, want %q (test setup)", got, tc.want)
				}
				c := picChannel(t, db, region, ch)
				if c == nil || c["lastSender"] != tc.want {
					t.Errorf("list lastSender %v, want %q", c["lastSender"], tc.want)
				}
			})
		}
	}
}

// picOrderRefs indexes a database with one picture per (minute) entry in
// insertion order and returns the kept ids.
func picOrderKept(t *testing.T, idx *channelPictureIndex, minutes []int, channel string) (ids []int64, kept func(ch string) map[int64]bool) {
	t.Helper()
	rows := make([]picChTx, len(minutes))
	for i, m := range minutes {
		rows[i] = picChPic(channel, "S", m)
	}
	db, ids := picChDB(t, rows)
	mustNoErr(t, idx.refresh(db.conn))
	return ids, func(ch string) map[int64]bool {
		out := map[int64]bool{}
		idx.mu.RLock()
		defer idx.mu.RUnlock()
		for _, r := range idx.byChannel[ch] {
			out[r.id] = true
		}
		return out
	}
}

func picOrderWant(ids []int64, idx ...int) map[int64]bool {
	m := map[int64]bool{}
	for _, i := range idx {
		m[ids[i]] = true
	}
	return m
}

func picOrderEq(a, b map[int64]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if !b[k] {
			return false
		}
	}
	return true
}

func TestChannelPictures2101_TotalLimitByTime(t *testing.T) {
	// Arrival order 30, 20, 10: the late, older picture is the one dropped.
	for _, tc := range []struct {
		name    string
		minutes []int
		keep    []int // indexes into the insertion order
	}{
		{"late older arrival", []int{30, 20, 10}, []int{0, 1}},
		{"in time order", []int{10, 20, 30}, []int{1, 2}},
		{"late arrival in between", []int{30, 10, 20}, []int{0, 2}},
		{"equal times: higher id kept", []int{10, 10, 10}, []int{1, 2}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			idx := newChannelPictureIndex()
			idx.max = 2
			ids, kept := picOrderKept(t, idx, tc.minutes, "Public")
			if got, want := kept("Public"), picOrderWant(ids, tc.keep...); !picOrderEq(got, want) {
				t.Errorf("kept %v, want %v", got, want)
			}
			if idx.n != 2 {
				t.Errorf("n = %d", idx.n)
			}
		})
	}
}

func TestChannelPictures2101_TotalLimitAcrossChannels(t *testing.T) {
	rows := []picChTx{
		picChPic("#a", "S", 30), picChPic("#b", "S", 20), picChPic("#c", "S", 10), // #c arrives last, oldest
	}
	db, ids := picChDB(t, rows)
	idx := newChannelPictureIndex()
	idx.max = 2
	mustNoErr(t, idx.refresh(db.conn))
	if a, _ := idx.ids("#a"); a != fmt.Sprintf("[%d]", ids[0]) {
		t.Errorf("#a %s", a)
	}
	if b, _ := idx.ids("#b"); b != fmt.Sprintf("[%d]", ids[1]) {
		t.Errorf("#b %s", b)
	}
	if c, n := idx.ids("#c"); n != 0 {
		t.Errorf("#c kept %s", c)
	}
}

func TestChannelPictures2101_ChannelLimitByTime(t *testing.T) {
	// 7 pictures, a channel holds 3: the scan's compaction (at 2*3) and the
	// final cut both go by time, then id.
	for _, tc := range []struct {
		name    string
		minutes []int
		keep    []int
	}{
		{"late older arrivals", []int{50, 60, 70, 10, 20, 80, 5}, []int{1, 2, 5}},
		{"in time order", []int{1, 2, 3, 4, 5, 6, 7}, []int{4, 5, 6}},
		{"newest first", []int{7, 6, 5, 4, 3, 2, 1}, []int{0, 1, 2}},
		{"equal times", []int{9, 9, 9, 9, 9, 9, 9}, []int{4, 5, 6}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			idx := newChannelPictureIndex()
			idx.perChannel = 3
			ids, kept := picOrderKept(t, idx, tc.minutes, "Public")
			if got, want := kept("Public"), picOrderWant(ids, tc.keep...); !picOrderEq(got, want) {
				t.Errorf("kept %v, want %v", got, want)
			}
		})
	}
}

// A later refresh (the incremental path) cuts by time too, and the cursor
// still follows the id.
func TestChannelPictures2101_IncrementalRefresh(t *testing.T) {
	db, ids := picChDB(t, []picChTx{picChPic("Public", "S", 30), picChPic("Public", "S", 20)})
	idx := newChannelPictureIndex()
	idx.perChannel = 2
	mustNoErr(t, idx.refresh(db.conn))
	more := picChInsert(t, db, []picChTx{picChPic("Public", "S", 10)}) // late and older
	mustNoErr(t, idx.refresh(db.conn))
	if idx.cursor != more[0] {
		t.Errorf("cursor %d, want the highest id %d", idx.cursor, more[0])
	}
	idx.mu.RLock()
	var got []int64
	for _, r := range idx.byChannel["Public"] {
		got = append(got, r.id)
	}
	idx.mu.RUnlock()
	sort.Slice(got, func(a, b int) bool { return got[a] < got[b] })
	if len(got) != 2 || got[0] != ids[0] || got[1] != ids[1] {
		t.Errorf("kept %v, want %v", got, ids)
	}
}
