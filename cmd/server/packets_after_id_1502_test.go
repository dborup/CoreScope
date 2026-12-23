package main

import (
	"fmt"
	"testing"
	"time"
)

// #1502 review F1: Live's replay pages with an "after this id" cursor, so a
// page cannot skip packets when the store evicts its oldest packets between
// two pages (an offset counts from the head, which eviction moves).

func afterID1502IDs(a obsCap1502Answer) []int {
	ids := make([]int, len(a.Packets))
	for i, p := range a.Packets {
		ids[i] = p.ID
	}
	return ids
}

func TestPacketsAfterIDSurvivesEvictionBetweenPages1502(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	// since = the oldest packet: the whole store, still in memory (an
	// earlier since goes to the SQL path).
	since := base.Add(-10 * time.Minute).Format(time.RFC3339)
	url := "/api/packets?limit=4&grouped=false&expand=observations&order=asc&since=" + since
	code, body := obsCap1502Get(t, router, url)
	if code != 200 {
		t.Fatalf("page 1: %d %s", code, body)
	}
	p1 := afterID1502IDs(obsCap1502Decode(t, body))
	if fmt.Sprint(p1) != "[2 3 4 5]" {
		t.Fatalf("page 1 = %v, want [2 3 4 5]", p1)
	}
	// The store evicts its 3 oldest packets (the old one and two played
	// ones) between pages. An offset of 4 would now skip 6 and 7.
	store.mu.Lock()
	evicted := store.evictHeadLocked(3)
	store.mu.Unlock()
	if evicted != 3 {
		t.Fatalf("evicted %d, want 3", evicted)
	}
	code, body = obsCap1502Get(t, router, url+"&afterId=5")
	if code != 200 {
		t.Fatalf("page 2: %d %s", code, body)
	}
	if got := afterID1502IDs(obsCap1502Decode(t, body)); fmt.Sprint(got) != "[6 7 8 9]" {
		t.Fatalf("page 2 after eviction = %v, want [6 7 8 9] (nothing skipped)", got)
	}
}

// Walking with afterId through observation-capped pages visits every
// packet once, in id order, for every cap.
func TestPacketsAfterIDWalkVisitsEveryPacketOnce1502(t *testing.T) {
	router, base := setupObsCap1502Server(t, 0)
	since := base.Format(time.RFC3339)
	for cap := 1; cap <= 7; cap++ {
		var seen []int
		after := 0
		for page := 0; page < 30; page++ {
			url := fmt.Sprintf("/api/packets?limit=3&grouped=false&expand=observations&order=asc&since=%s&maxObservations=%d&afterId=%d", since, cap, after)
			code, body := obsCap1502Get(t, router, url)
			if code != 200 {
				t.Fatalf("cap %d: %d %s", cap, code, body)
			}
			ids := afterID1502IDs(obsCap1502Decode(t, body))
			if len(ids) == 0 {
				break
			}
			seen = append(seen, ids...)
			after = ids[len(ids)-1]
		}
		if fmt.Sprint(seen) != "[2 3 4 5 6 7 8 9 10 11]" {
			t.Fatalf("cap %d: walk = %v", cap, seen)
		}
	}
}

// afterId is a filter applied before offset, limit and total.
func TestPacketsAfterIDCountsTotalAfterTheCursor1502(t *testing.T) {
	router, base := setupObsCap1502Server(t, 0)
	since := base.Format(time.RFC3339)
	code, body := obsCap1502Get(t, router, "/api/packets?limit=2&order=asc&since="+since+"&afterId=8")
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	a := obsCap1502Decode(t, body)
	if fmt.Sprint(afterID1502IDs(a)) != "[9 10]" || a.Total != 3 {
		t.Fatalf("got %v total %d, want [9 10] total 3", afterID1502IDs(a), a.Total)
	}
}

// The SQLite path (a since older than the in-memory window) honours the
// same cursor.
func TestDBQueryPacketsAfterID1502(t *testing.T) {
	db := setupTestDB(t)
	base := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	for i := 1; i <= 6; i++ {
		if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES ('AABB', ?, ?, 1, 5, '{}')`, fmt.Sprintf("%016x", i), base.Add(time.Duration(i)*time.Minute).Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	res, err := db.QueryPackets(PacketQuery{Limit: 2, Order: "ASC", AfterID: 3})
	if err != nil {
		t.Fatal(err)
	}
	var ids []int
	for _, p := range res.Packets {
		ids = append(ids, int(p["id"].(int)))
	}
	if fmt.Sprint(ids) != "[4 5]" || res.Total != 3 {
		t.Fatalf("got %v total %d, want [4 5] total 3", ids, res.Total)
	}
}

// Bad cursors and caps are 400 on every branch, including nodes= (F7), and
// afterId is refused where it cannot apply (nodes, groupByHash).
func TestPacketsAfterIDAndCapValidation1502(t *testing.T) {
	router, _ := setupObsCap1502Server(t, 0)
	for _, q := range []string{
		"afterId=abc", "afterId=-1", "afterId=1.5",
		"afterId=3&nodes=x", "afterId=3&groupByHash=true",
		"maxObservations=abc&nodes=x", "maxObservations=0&nodes=x",
	} {
		if code, body := obsCap1502Get(t, router, "/api/packets?"+q); code != 400 {
			t.Errorf("%s: %d %.120s, want 400", q, code, body)
		}
	}
	for _, q := range []string{"afterId=0", "afterId=", "maxObservations=5&nodes=x"} {
		if code, body := obsCap1502Get(t, router, "/api/packets?"+q); code != 200 {
			t.Errorf("%s: %d %.120s, want 200", q, code, body)
		}
	}
}
