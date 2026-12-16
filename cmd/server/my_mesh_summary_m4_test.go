package main

import (
	"encoding/json"
	"testing"
)

// #1303 M4: the map panel and the "Who hears me" distances read the node's
// own position from the summary, so opening the map asks the server
// nothing. lat/lon are the node row's values, and only with hasPosition: a
// node without one carries neither key, and a hidden key still answers
// exactly {key, found:false}.
func TestMyMeshSummaryPosition(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	srv.cfg.SetHiddenNamePrefixes([]string{"zz-"})
	resp, raw := mmSummary(t, router, mmRepeater, mmCompanion, mmRoom, mmHiddenPfx)
	rep, comp, room := resp.Nodes[0], resp.Nodes[1], resp.Nodes[2]
	if rep.Lat == nil || rep.Lon == nil || *rep.Lat != 55.6 || *rep.Lon != 12.5 {
		t.Errorf("repeater position = %v/%v, want 55.6/12.5", rep.Lat, rep.Lon)
	}
	if room.Lat == nil || room.Lon == nil || *room.Lat != 55.7 || *room.Lon != 12.6 {
		t.Errorf("room position = %v/%v, want 55.7/12.6", room.Lat, room.Lon)
	}
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(raw[1], &keys); err != nil {
		t.Fatal(err)
	}
	if _, ok := keys["lat"]; ok || comp.HasPosition {
		t.Errorf("a node without a position carries lat: %s", raw[1])
	}
	if _, ok := keys["lon"]; ok {
		t.Errorf("a node without a position carries lon: %s", raw[1])
	}
	if string(raw[3]) != `{"key":"`+mmHiddenPfx+`","found":false}` {
		t.Errorf("hidden key = %s", raw[3])
	}
}

// PR #1346 review nit 2: a row that HAS lat/lon but fails
// isValidNodePosition (the firmware's 0,0 placeholder, or a value out of
// range) is a node without a position: hasPosition false and neither key,
// so the summary never sends a position the map would have to drop.
func TestMyMeshSummaryInvalidPositionSendsNoLatLon(t *testing.T) {
	srv, router := setupMyMeshServer(t)
	cases := []struct {
		key      string
		lat, lon float64
	}{
		{mmKey(901), 0, 0},
		{mmKey(902), 95, 12},
		{mmKey(903), 55, 200},
	}
	keys := make([]string, len(cases))
	for i, c := range cases {
		keys[i] = c.key
		if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES (?, ?, 'repeater', ?, ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 1)`, c.key, "Bad pos", c.lat, c.lon); err != nil {
			t.Fatal(err)
		}
	}
	resp, raw := mmSummary(t, router, keys...)
	for i, c := range cases {
		e := resp.Nodes[i]
		if !e.Found || e.HasPosition || e.Lat != nil || e.Lon != nil {
			t.Errorf("%v,%v: found %v hasPosition %v lat %v lon %v, want found and no position", c.lat, c.lon, e.Found, e.HasPosition, e.Lat, e.Lon)
		}
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(raw[i], &obj); err != nil {
			t.Fatal(err)
		}
		for _, k := range []string{"lat", "lon"} {
			if _, ok := obj[k]; ok {
				t.Errorf("%v,%v carries %q: %s", c.lat, c.lon, k, obj[k])
			}
		}
	}
}
