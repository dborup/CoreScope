package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

func TestChannelPacketTypeFilterBeforeLimit1367(t *testing.T) {
	db := setupTestDB(t)
	for i, region := range []string{"AAR", "CPH"} {
		if _, err := db.conn.Exec(`INSERT INTO observers(id,name,iata) VALUES(?,?,?)`, fmt.Sprint(i+1), "Fixture observer", region); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	tx, err := db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for i := 0; i < 1003; i++ {
		kind, observer := 4, 1
		if i < 3 {
			kind = 5
		}
		if i == 2 {
			observer = 2
		}
		stamp := start.Add(time.Duration(i) * time.Second)
		res, err := tx.Exec(`INSERT INTO transmissions(raw_hex,hash,first_seen,route_type,payload_type,decoded_json) VALUES('150000',?,?,1,?,'{}')`, fmt.Sprintf("type-filter-%04d", i), stamp.Format(time.RFC3339), kind)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		if _, err := tx.Exec(`INSERT INTO observations(transmission_id,observer_idx,direction,path_json,timestamp) VALUES(?,?,'rx','[]',?)`, id, observer, stamp.Unix()); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	for _, useStore := range []bool{false, true} {
		t.Run(fmt.Sprintf("store=%v", useStore), func(t *testing.T) {
			cfg := &Config{}
			srv := NewServer(db, cfg, NewHub())
			if useStore {
				srv.store = NewPacketStore(db, nil)
				srv.store.config = cfg
				if err := srv.store.Load(); err != nil {
					t.Fatal(err)
				}
				if !srv.store.WaitIndexesReady(5 * time.Second) {
					t.Fatal("indexes not ready")
				}
			}
			router := mux.NewRouter()
			srv.RegisterRoutes(router)
			for _, tc := range []struct {
				query string
				want  int
			}{
				{"limit=1000&type=5", 3},
				{"limit=1000&type=5&region=AAR", 2},
				{"limit=1000&type=5&region=CPH", 1},
				{"limit=1&type=5&offset=1&order=ASC", 1},
			} {
				w := httptest.NewRecorder()
				router.ServeHTTP(w, httptest.NewRequest("GET", "/api/packets?"+tc.query, nil))
				if w.Code != 200 {
					t.Fatalf("%s: %d %s", tc.query, w.Code, w.Body.String())
				}
				var got PacketResult
				if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
					t.Fatal(err)
				}
				if len(got.Packets) != tc.want {
					t.Fatalf("%s: got%d want%d", tc.query, len(got.Packets), tc.want)
				}
				for _, p := range got.Packets {
					if p["payload_type"] != float64(5) {
						t.Fatalf("non-chat row: %v", p)
					}
				}
			}
		})
	}
}
