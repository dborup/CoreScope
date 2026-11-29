package main

import (
	"fmt"
	"net/url"
	"testing"
	"time"
)

// #1057: under a post-filter (area, DAGI, blacklist, hidden prefix, geo),
// handleNodes walks DB rows to fill a page, but the client used to advance
// its offset by the number of rows it got back. From the second page on,
// each request started inside DB rows the server had already scanned, so a
// filtered set larger than one page came back several times over. The
// response's nextOffset says where the next page starts, in the same units
// as ?offset=.

// seed1057 writes n repeaters with distinct last_seen (newest first, so the
// default order is stable); every third node (i%3 == 0) sits inside the
// Aarhus C box (area AARC, kommune 0751), the rest in Odense (0461).
func seed1057(n int) func(*testing.T, *DB) {
	return func(t *testing.T, db *DB) {
		t.Helper()
		now := time.Now().UTC()
		for i := 0; i < n; i++ {
			lat, lon := 55.3959, 10.3883
			if i%3 == 0 {
				lat, lon = 56.1567, 10.2108
			}
			seen := now.Add(-time.Duration(i+1) * time.Minute).Format(time.RFC3339)
			if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, ?, '2026-01-01T00:00:00Z')`,
				fmt.Sprintf("%064x", i+1), fmt.Sprintf("N%03d", i), lat, lon, seen); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func members1057(n int) map[string]bool {
	out := map[string]bool{}
	for i := 0; i < n; i += 3 {
		out[fmt.Sprintf("%064x", i+1)] = true
	}
	return out
}

type page1057 struct {
	Nodes []struct {
		PublicKey string `json:"public_key"`
	} `json:"nodes"`
	NextOffset *int `json:"nextOffset"`
}

// walkNodes1057 pages like fetchAllNodes: follow nextOffset, stop on a
// short page. It returns every row (repeats included) and the request count.
func walkNodes1057(t *testing.T, srvRouter func(path string, out interface{}), query string, limit int) ([]string, int) {
	t.Helper()
	var rows []string
	requests := 0
	offset := 0
	for requests < 100 {
		var p page1057
		srvRouter(fmt.Sprintf("/api/nodes?limit=%d&offset=%d%s", limit, offset, query), &p)
		requests++
		for _, n := range p.Nodes {
			rows = append(rows, n.PublicKey)
		}
		if len(p.Nodes) < limit {
			break
		}
		if p.NextOffset == nil {
			offset += len(p.Nodes) // the pre-#1057 client contract
		} else {
			if *p.NextOffset <= offset {
				t.Fatalf("nextOffset %d does not advance past offset %d", *p.NextOffset, offset)
			}
			offset = *p.NextOffset
		}
	}
	return rows, requests
}

func TestHandleNodes_FilteredPagingReturnsEachMemberOnce_1057(t *testing.T) {
	const n, limit = 40, 5
	members := members1057(n) // 14 members
	cfg := dagiSeedConfig()
	_, router := newDagiServerSeeded(t, cfg, "memory", seed1057(n))
	get := func(path string, out interface{}) { dagiGetJSON(t, router, path, out) }

	for _, q := range []string{"&area=AARC", "&kommune=0751", "&area=AARC&geoFilter=0"} {
		t.Run(url.QueryEscape(q), func(t *testing.T) {
			rows, requests := walkNodes1057(t, get, q, limit)
			seen := map[string]int{}
			for _, pk := range rows {
				seen[pk]++
				if !members[pk] {
					t.Errorf("non-member %s returned", pk)
				}
			}
			for pk, c := range seen {
				if c != 1 {
					t.Errorf("%s returned %d times", pk, c)
				}
			}
			if len(seen) != len(members) {
				t.Errorf("got %d distinct members, want %d", len(seen), len(members))
			}
			// 14 members at 5 per page: 5, 5, 4 — three requests, no more.
			if want := (len(members) + limit - 1) / limit; requests != want {
				t.Errorf("requests = %d, want %d (rows %d)", requests, want, len(rows))
			}
		})
	}
}

// The cursor is in DB rows: after the first full filtered page it points
// just past the last member returned (member index 4 = node 12), not at 5.
func TestHandleNodes_FilteredNextOffsetIsDBRowCursor_1057(t *testing.T) {
	_, router := newDagiServerSeeded(t, dagiSeedConfig(), "memory", seed1057(40))
	var p page1057
	dagiGetJSON(t, router, "/api/nodes?limit=5&offset=0&area=AARC", &p)
	if p.NextOffset == nil || *p.NextOffset != 13 {
		t.Fatalf("nextOffset = %v, want 13", p.NextOffset)
	}
	var p2 page1057
	dagiGetJSON(t, router, "/api/nodes?limit=5&offset=13&area=AARC", &p2)
	if len(p2.Nodes) != 5 || p2.Nodes[0].PublicKey != fmt.Sprintf("%064x", 16) {
		t.Fatalf("second page starts at %v, want node 15", p2.Nodes)
	}
}

// Unfiltered paging is unchanged: offset advances by limit, and nextOffset
// is exactly offset+len(page).
func TestHandleNodes_UnfilteredPagingUnchanged_1057(t *testing.T) {
	const n, limit = 23, 5
	_, router := newDagiServerSeeded(t, &Config{}, "memory", seed1057(n))
	seen := map[string]int{}
	requests := 0
	for offset := 0; ; offset += limit {
		var p page1057
		dagiGetJSON(t, router, fmt.Sprintf("/api/nodes?limit=%d&offset=%d", limit, offset), &p)
		requests++
		if p.NextOffset == nil || *p.NextOffset != offset+len(p.Nodes) {
			t.Fatalf("offset %d: nextOffset = %v, want %d", offset, p.NextOffset, offset+len(p.Nodes))
		}
		for _, x := range p.Nodes {
			seen[x.PublicKey]++
		}
		if len(p.Nodes) < limit {
			break
		}
	}
	if len(seen) != n || requests != 5 {
		t.Fatalf("distinct=%d requests=%d, want %d and 5", len(seen), requests, n)
	}
	for pk, c := range seen {
		if c != 1 {
			t.Errorf("%s returned %d times", pk, c)
		}
	}
}
