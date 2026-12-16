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
