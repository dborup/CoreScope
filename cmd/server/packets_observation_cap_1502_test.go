package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1502: an expanded /api/packets answer can be capped by the number of
// observations, not only by the number of packets, and says when it was cut.

// obsCap1502Counts is the number of observations of transmission i+1.
var obsCap1502Counts = []int{3, 1, 2, 5, 1, 1, 4, 2, 2, 3}

func setupObsCap1502Server(t *testing.T, ceiling int) (*mux.Router, time.Time) {
	t.Helper()
	router, base, _ := setupObsCap1502ServerStore(t, ceiling)
	return router, base
}

// setupObsCap1502ServerStore also returns the store, so a test can evict.
func setupObsCap1502ServerStore(t *testing.T, ceiling int) (*mux.Router, time.Time, *PacketStore) {
	t.Helper()
	db := setupTestDB(t)
	base := time.Now().UTC().Add(-30 * time.Minute).Truncate(time.Second)
	for i := 1; i <= 5; i++ {
		db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, 'CPH', ?, ?)`,
			fmt.Sprintf("obs%d", i), fmt.Sprintf("Observer %d", i), base.Format(time.RFC3339), base.Format(time.RFC3339))
	}
	// One older packet keeps since= inside the in-memory window (a since
	// before the oldest loaded packet goes to the SQL path, #1502 notes).
	db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
		VALUES ('AABB', 'ffffffffffffffff', ?, 1, 5, '{"type":"CHAN","text":"old"}')`, base.Add(-10*time.Minute).Format(time.RFC3339))
	db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
		VALUES (1, 1, 5.0, -90, '["aa"]', ?)`, base.Add(-10*time.Minute).Unix())
	for i, n := range obsCap1502Counts {
		// Transmissions 5 and 6 share a timestamp: a page boundary between
		// equal timestamps must neither drop nor repeat either.
		ts := base.Add(time.Duration(i+1) * time.Minute)
		if i == 5 {
			ts = base.Add(5 * time.Minute)
		}
		if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES ('AABB', ?, ?, 1, 5, '{"type":"CHAN","text":"x"}')`, fmt.Sprintf("%016x", i+1), ts.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
		for j := 0; j < n; j++ {
			if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
				VALUES (?, ?, 5.0, -90, '["aa"]', ?)`, i+2, j+1, ts.Add(time.Duration(j)*time.Second).Unix()); err != nil {
				t.Fatal(err)
			}
		}
	}
	cfg := &Config{Port: 3000}
	if ceiling > 0 {
		cfg.ListLimits = &ListLimitsConfig{ExpandedObservationsMax: ceiling}
	}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatalf("store.Load: %v", err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never became ready")
	}
	store.config = cfg
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return router, base, store
}

type obsCap1502Packet struct {
	ID           int               `json:"id"`
	Hash         string            `json:"hash"`
	Observations []json.RawMessage `json:"observations"`
}

type obsCap1502Answer struct {
	Packets    []obsCap1502Packet `json:"packets"`
	Total      int                `json:"total"`
	Offset     int                `json:"offset"`
	Truncated  bool               `json:"truncated"`
	NextOffset int                `json:"nextOffset"`
}

func obsCap1502Get(t *testing.T, router *mux.Router, path string) (int, []byte) {
	t.Helper()
	req := httptest.NewRequest("GET", path, nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	return w.Code, w.Body.Bytes()
}

func obsCap1502Decode(t *testing.T, body []byte) obsCap1502Answer {
	t.Helper()
	var a obsCap1502Answer
	if err := json.Unmarshal(body, &a); err != nil {
		t.Fatalf("decode: %v: %s", err, body)
	}
	return a
}

func obsCap1502Sum(a obsCap1502Answer) int {
	n := 0
	for _, p := range a.Packets {
		n += len(p.Observations)
	}
	return n
}

// An answer that fits under the cap is the same, byte for byte, as the
// answer without the parameter, and without the new fields.
func TestPacketsObservationCapUnderLimitIsByteIdentical1502(t *testing.T) {
	router, base := setupObsCap1502Server(t, 0)
	since := base.Format(time.RFC3339)
	for _, order := range []string{"asc", "desc"} {
		plain := fmt.Sprintf("/api/packets?limit=50&grouped=false&expand=observations&since=%s&order=%s", since, order)
		code, want := obsCap1502Get(t, router, plain)
		if code != 200 {
			t.Fatalf("%s: %d %s", order, code, want)
		}
		code, got := obsCap1502Get(t, router, plain+"&maxObservations=24")
		if code != 200 {
			t.Fatalf("%s capped: %d %s", order, code, got)
		}
		if string(got) != string(want) {
			t.Fatalf("%s: an answer under the cap changed:\nwant %s\ngot  %s", order, want, got)
		}
		var raw map[string]json.RawMessage
		json.Unmarshal(got, &raw)
		if _, ok := raw["truncated"]; ok {
			t.Errorf("%s: truncated must be absent under the cap", order)
		}
		if _, ok := raw["nextOffset"]; ok {
			t.Errorf("%s: nextOffset must be absent under the cap", order)
		}
	}
}

// Without expand=observations the parameter changes nothing.
func TestPacketsObservationCapIgnoredWithoutExpand1502(t *testing.T) {
	router, _ := setupObsCap1502Server(t, 0)
	_, want := obsCap1502Get(t, router, "/api/packets?limit=50&order=asc")
	_, got := obsCap1502Get(t, router, "/api/packets?limit=50&order=asc&maxObservations=2")
	if string(got) != string(want) {
		t.Fatalf("maxObservations without expand changed the answer:\nwant %s\ngot  %s", want, got)
	}
}

// Over the cap the answer stops before the packet that would pass it,
// says it was cut and where to continue.
func TestPacketsObservationCapCutsAndSaysSo1502(t *testing.T) {
	router, base := setupObsCap1502Server(t, 0)
	since := base.Format(time.RFC3339)
	path := fmt.Sprintf("/api/packets?limit=50&grouped=false&expand=observations&since=%s&order=asc&maxObservations=6", since)
	code, body := obsCap1502Get(t, router, path)
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	a := obsCap1502Decode(t, body)
	if len(a.Packets) != 3 || obsCap1502Sum(a) != 6 {
		t.Fatalf("want 3 packets with 6 observations (3+1+2), got %d with %d", len(a.Packets), obsCap1502Sum(a))
	}
	if !a.Truncated || a.NextOffset != 3 {
		t.Fatalf("want truncated=true nextOffset=3, got %v %d", a.Truncated, a.NextOffset)
	}
	if a.Total != len(obsCap1502Counts) {
		t.Errorf("total must still count every match: %d", a.Total)
	}
}

// One packet with more observations than the cap is still sent whole, alone,
// so a client always moves on.
func TestPacketsObservationCapSendsOneOversizedPacket1502(t *testing.T) {
	router, base := setupObsCap1502Server(t, 0)
	since := base.Format(time.RFC3339)
	path := fmt.Sprintf("/api/packets?limit=50&grouped=false&expand=observations&since=%s&order=asc&offset=3&maxObservations=2", since)
	_, body := obsCap1502Get(t, router, path)
	a := obsCap1502Decode(t, body)
	if len(a.Packets) != 1 || len(a.Packets[0].Observations) != 5 {
		t.Fatalf("want the one 5-observation packet, got %d packets (%d obs)", len(a.Packets), obsCap1502Sum(a))
	}
	if !a.Truncated || a.NextOffset != 4 {
		t.Fatalf("want truncated nextOffset=4, got %v %d", a.Truncated, a.NextOffset)
	}
}

// A page that ends on the packet limit, not on the cap, is not marked cut.
func TestPacketsObservationCapNotCutByPacketLimit1502(t *testing.T) {
	router, base := setupObsCap1502Server(t, 0)
	since := base.Format(time.RFC3339)
	path := fmt.Sprintf("/api/packets?limit=3&grouped=false&expand=observations&since=%s&order=asc&maxObservations=6", since)
	_, body := obsCap1502Get(t, router, path)
	a := obsCap1502Decode(t, body)
	if len(a.Packets) != 3 || a.Truncated || a.NextOffset != 0 {
		t.Fatalf("want 3 packets, not truncated; got %d %v %d", len(a.Packets), a.Truncated, a.NextOffset)
	}
}

// Following nextOffset (or offset+len) visits every packet once, in the
// order of the uncapped answer, across the equal-timestamp boundary.
func TestPacketsObservationCapPagesVisitEveryPacketOnce1502(t *testing.T) {
	router, base := setupObsCap1502Server(t, 0)
	since := base.Format(time.RFC3339)
	for _, order := range []string{"asc", "desc"} {
		_, body := obsCap1502Get(t, router, fmt.Sprintf("/api/packets?limit=50&grouped=false&expand=observations&since=%s&order=%s", since, order))
		var want []string
		for _, p := range obsCap1502Decode(t, body).Packets {
			want = append(want, p.Hash)
		}
		for _, maxObs := range []int{1, 2, 4, 5, 6, 7} {
			var got []string
			offset := 0
			for pages := 0; pages < 50; pages++ {
				_, body := obsCap1502Get(t, router, fmt.Sprintf("/api/packets?limit=4&grouped=false&expand=observations&since=%s&order=%s&offset=%d&maxObservations=%d", since, order, offset, maxObs))
				a := obsCap1502Decode(t, body)
				if len(a.Packets) > 1 && obsCap1502Sum(a) > maxObs {
					t.Fatalf("%s max=%d: %d observations in %d packets", order, maxObs, obsCap1502Sum(a), len(a.Packets))
				}
				for _, p := range a.Packets {
					got = append(got, p.Hash)
				}
				if a.Truncated {
					if a.NextOffset != offset+len(a.Packets) {
						t.Fatalf("%s max=%d: nextOffset %d, want %d", order, maxObs, a.NextOffset, offset+len(a.Packets))
					}
					offset = a.NextOffset
					continue
				}
				if len(a.Packets) < 4 {
					break
				}
				offset += len(a.Packets)
			}
			if fmt.Sprint(got) != fmt.Sprint(want) {
				t.Fatalf("%s max=%d:\nwant %v\ngot  %v", order, maxObs, want, got)
			}
		}
	}
}

// The server's ceiling bounds what a client may ask for.
func TestPacketsObservationCapClampedToServerCeiling1502(t *testing.T) {
	router, base := setupObsCap1502Server(t, 4)
	since := base.Format(time.RFC3339)
	path := fmt.Sprintf("/api/packets?limit=50&grouped=false&expand=observations&since=%s&order=asc&maxObservations=1000", since)
	_, body := obsCap1502Get(t, router, path)
	a := obsCap1502Decode(t, body)
	if len(a.Packets) != 2 || obsCap1502Sum(a) != 4 || !a.Truncated {
		t.Fatalf("ceiling 4: want 2 packets (3+1) and truncated, got %d (%d obs) %v", len(a.Packets), obsCap1502Sum(a), a.Truncated)
	}
}

func TestPacketsObservationCapRejectsBadValue1502(t *testing.T) {
	router, _ := setupObsCap1502Server(t, 0)
	for _, v := range []string{"0", "-1", "abc", "1.5"} {
		code, body := obsCap1502Get(t, router, "/api/packets?limit=5&expand=observations&maxObservations="+v)
		if code != 400 {
			t.Errorf("maxObservations=%s: want 400, got %d %s", v, code, body)
		}
	}
}

func TestListLimitsExpandedObservationsDefault1502(t *testing.T) {
	c := &Config{}
	c.applyListLimitsDefaults()
	if c.ListLimits.ExpandedObservationsMax != 20000 {
		t.Fatalf("default expandedObservationsMax: %d", c.ListLimits.ExpandedObservationsMax)
	}
}
