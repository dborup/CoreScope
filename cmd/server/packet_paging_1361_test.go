package main

import (
	"encoding/json"
	"math"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPacketPagingBounds1361(t *testing.T) {
	for _, tc := range []struct{ offset, limit, want int }{
		{-1, 1, 1}, {math.MinInt, 1, 1}, {0, 0, 3}, {0, -1, 3},
		{1, math.MaxInt, 2}, {math.MaxInt, math.MaxInt, 0}, {3, 1, 0}, {1, 1, 1},
	} {
		for _, grouped := range []bool{false, true} {
			func() {
				defer func() {
					if p := recover(); p != nil {
						t.Errorf("offset=%d limit=%d grouped=%v: panic %v", tc.offset, tc.limit, grouped, p)
					}
				}()
				var got *PacketResult
				if grouped {
					var start int
					got, start = groupedTxsToPage([]*StoreTx{{}, {}, {}}, 3, tc.offset, tc.limit)
					if wantStart := min(max(tc.offset, 0), 3); start != wantStart {
						t.Errorf("offset=%d: clamped start=%d, want %d", tc.offset, start, wantStart)
					}
				} else {
					got = pagePacketResult(&PacketResult{Total: 3, Packets: make([]map[string]interface{}, 3)}, tc.offset, tc.limit)
				}
				if got.Total != 3 || len(got.Packets) != tc.want {
					t.Errorf("offset=%d limit=%d grouped=%v: total=%d len=%d want %d", tc.offset, tc.limit, grouped, got.Total, len(got.Packets), tc.want)
				}
			}()
		}
	}
}

func TestPacketPagingDefaultLimit1361(t *testing.T) {
	txs := make([]*StoreTx, 60)
	for i := range txs {
		txs[i] = &StoreTx{}
	}
	for _, limit := range []int{0, -1} {
		grouped, _ := groupedTxsToPage(txs, 60, 0, limit)
		ordinary := pagePacketResult(&PacketResult{Total: 60, Packets: make([]map[string]interface{}, 60)}, 0, limit)
		for _, result := range []*PacketResult{grouped, ordinary} {
			if result.Total != 60 || len(result.Packets) != 50 {
				t.Errorf("limit=%d: total=%d rows=%d, want total=60 rows=50", limit, result.Total, len(result.Packets))
			}
		}
	}
}

func TestGroupedPagingResolvedPathAlignment1361(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	seedGroupedRP165(t, db)
	// Give both rows distinct resolved paths, so an offset/observation-ID
	// mismatch cannot pass simply because one row omits resolved_path.
	if _, err := db.conn.Exec(`UPDATE observations SET resolved_path = ? WHERE transmission_id = 2`, `["`+rp165B+`"]`); err != nil {
		t.Fatal(err)
	}
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	txs := []*StoreTx{s.byHash["165a000000000001"], s.byHash["165b000000000002"]}
	for _, tc := range []struct {
		name   string
		offset int
		want   int
	}{
		{"first", 0, 0}, {"nonzero", 1, 1}, {"negative", -1, 0},
		{"min-int", math.MinInt, 0}, {"at-end", 2, -1}, {"past-end", math.MaxInt, -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			page := s.groupedPageWithRP(txs, 2, tc.offset, 1)
			if page.Total != 2 {
				t.Fatalf("total = %d, want 2", page.Total)
			}
			if tc.want < 0 {
				if len(page.Packets) != 0 {
					t.Fatalf("past-end page = %#v, want empty", page.Packets)
				}
				return
			}
			if len(page.Packets) != 1 {
				t.Fatalf("page rows = %d, want 1", len(page.Packets))
			}
			row := page.Packets[0]
			wantTx := txs[tc.want]
			if row["hash"] != wantTx.Hash || row["observer_id"] != wantTx.ObserverID || row["path_json"] != wantTx.PathJSON {
				t.Fatalf("wrong header at offset %d: %#v", tc.offset, row)
			}
			got, err := json.Marshal(row["resolved_path"])
			if err != nil {
				t.Fatal(err)
			}
			want := `["` + rp165A + `",null]`
			if tc.want == 1 {
				want = `["` + rp165B + `"]`
			}
			if string(got) != want {
				t.Fatalf("header %s resolved_path = %s, want %s", wantTx.Hash, got, want)
			}
		})
	}
}

func TestPacketPagingOpenAPI1361(t *testing.T) {
	_, router := setupTestServer(t)
	r := httptest.NewRecorder()
	router.ServeHTTP(r, httptest.NewRequest("GET", "/api/spec", nil))
	if r.Code != 200 {
		t.Fatalf("spec status = %d: %s", r.Code, r.Body.String())
	}
	var spec struct {
		Paths map[string]map[string]struct {
			Parameters []struct{ Name, Description string }
		}
	}
	if err := json.Unmarshal(r.Body.Bytes(), &spec); err != nil {
		t.Fatal(err)
	}
	for _, p := range spec.Paths["/api/packets"]["get"].Parameters {
		if p.Name != "offset" {
			continue
		}
		for _, contract := range []string{"Negative or unparseable", "0", "Past the end", "empty page"} {
			if !strings.Contains(p.Description, contract) {
				t.Errorf("offset description %q missing %q", p.Description, contract)
			}
		}
		return
	}
	t.Fatal("packets offset parameter missing")
}

func TestGroupedPagingUnlocksOnPanic1361(t *testing.T) {
	s := &PacketStore{}
	func() {
		defer func() {
			if recover() == nil {
				t.Error("expected malformed internal transmission to panic")
			}
		}()
		s.groupedPageWithRP([]*StoreTx{nil}, 1, 0, 1)
	}()
	if !s.mu.TryLock() {
		t.Fatal("panic leaked PacketStore read lock; later writer cannot proceed")
	}
	s.mu.Unlock()
}

func TestPacketPagingStorePaths1361(t *testing.T) {
	srv, _ := setupTestServer(t)
	seedConfirmTx(t, srv, "paging_1361", `["aa","bb"]`, `["aabbccdd11223344","eeff00112233aabb"]`)
	s := reloadConfirmStore(t, srv)
	for _, offset := range []int{-1, math.MinInt, 0, 1, math.MaxInt} {
		for _, limit := range []int{-1, 1, math.MaxInt} {
			for _, order := range []string{"ASC", "DESC"} {
				for _, name := range []string{"ordinary", "grouped", "multi"} {
					func() {
						defer func() {
							if p := recover(); p != nil {
								t.Errorf("%s offset=%d limit=%d: %v", name, offset, limit, p)
							}
						}()
						var got *PacketResult
						switch name {
						case "ordinary":
							got = s.QueryPackets(PacketQuery{Offset: offset, Limit: limit, Order: order})
						case "grouped":
							got = s.QueryGroupedPackets(PacketQuery{Offset: offset, Limit: limit, Order: order})
						case "multi":
							got = s.QueryMultiNodePackets([]string{confirmTestTarget}, limit, offset, order, "", "")
						}
						total := len(s.packets)
						if name == "multi" {
							total = len(s.byNode[confirmTestTarget])
						}
						want := max(total-max(offset, 0), 0)
						if limit > 0 {
							want = min(want, limit)
						}
						if len(got.Packets) != want || got.Total != total {
							t.Errorf("%s offset=%d limit=%d: total=%d len=%d want=%d", name, offset, limit, got.Total, len(got.Packets), want)
						}
					}()
				}
			}
		}
	}
}

func TestPacketOffsetHTTP1361(t *testing.T) {
	_, router := setupTestServer(t)
	for _, query := range []string{"", "groupByHash=true&", "nodes=unknown&"} {
		for _, offset := range []string{"-1", "-9223372036854775808", "9999999999999999999999999999999", "2"} {
			r := httptest.NewRecorder()
			router.ServeHTTP(r, httptest.NewRequest("GET", "/api/packets?"+query+"offset="+offset, nil))
			if r.Code != 200 {
				t.Errorf("%s offset=%s: %d %s", query, offset, r.Code, r.Body.String())
			}
			var got PacketResult
			if err := json.Unmarshal(r.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			want := 0
			if offset == "2" {
				want = 2
			}
			if got.Offset != want {
				t.Errorf("%s offset=%s: response offset=%d want %d", query, offset, got.Offset, want)
			}
		}
	}
}
