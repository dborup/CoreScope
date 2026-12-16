package main

import (
	"encoding/json"
	"math"
	"net/http/httptest"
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
					got = groupedTxsToPage([]*StoreTx{{}, {}, {}}, 3, tc.offset, tc.limit)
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
