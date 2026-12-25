package main

import (
	"net/url"
	"strings"
	"testing"
)

// The node filter's relay match looks for the quoted key in resolved_path
// text. A node value that brings its own quotes, or only a part of a key,
// must not list the packets a hidden node relayed; the check for hidden
// nodes knows whole keys and names only. Memory lists nothing for such a
// value (#1672, #1023).
func TestNodeFilterSQLCraftedValueHidesRelay1672(t *testing.T) {
	values := map[string]string{
		"quote and comma after": hidPK + `",`,
		"quote before":          `,"` + hidPK,
		"both":                  `"` + hidPK + `"`,
		"start of the next hop": hidPK + `","`,
		"part of the key":       hidPK[:16],
	}
	for _, mode := range []string{"prefix", "blacklist"} {
		f := hopFixture(t, mode) // relay packet: resolved_path [hidPK, visPK]
		for name, node := range values {
			for _, extra := range []string{"", "&since=2000-01-01T00:00:00Z", "&groupByHash=true&since=2000-01-01T00:00:00Z"} {
				w := f.get("/api/packets?limit=200&node=" + url.QueryEscape(node) + extra)
				if w.Code != 200 || !strings.Contains(w.Body.String(), `"packets":[]`) {
					t.Errorf("%s, %s%s: status %d, want no packets: %.200s", mode, name, extra, w.Code, w.Body.String())
				}
			}
		}
		// The filter still finds the relays of a node that is visible.
		w := f.get("/api/packets?limit=200&since=2000-01-01T00:00:00Z&node=" + visPK)
		if w.Code != 200 || strings.Contains(w.Body.String(), `"packets":[]`) {
			t.Errorf("%s: the visible relay lists nothing: %.200s", mode, w.Body.String())
		}
	}
}

// A row with malformed decoded_json is skipped; it does not fail the query.
func TestNodeFilterSQLMalformedJSON1672(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	pk := strings.Repeat("5e0de5", 10) + "5e0d"
	for i, dj := range []string{`{bad`, `{"srcPubKey":`, `[1,2`, ``, `{"srcPubKey":"` + pk + `"}`} {
		if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES ('11', ?, '2026-12-01T00:00:00Z', 1, 7, ?)`, "ffff00000000000"+string(rune('0'+i)), dj); err != nil {
			t.Fatal(err)
		}
	}
	flat, err := db.QueryPackets(PacketQuery{Node: pk, Limit: 10})
	if err != nil || flat.Total != 1 {
		t.Errorf("flat = %+v, %v; want 1 packet", flat, err)
	}
	grouped, err := db.QueryGroupedPackets(PacketQuery{Node: pk, Limit: 10})
	if err != nil || grouped.Total != 1 {
		t.Errorf("grouped = %+v, %v; want 1 packet", grouped, err)
	}
}
