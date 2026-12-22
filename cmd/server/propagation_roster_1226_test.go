package main

import (
	"testing"
	"time"
)

func TestPropagationInactiveMalformedNewerThanSnapshot1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	propSeedInactive1226(t, db, "bbcc", now.Add(-time.Hour))
	s := propHistStore(db, 48, 30, now)
	s.refreshPropInactive()

	// The snapshot predates this key. Only the active roster's key-only
	// entry can veto BBCC when the latitude fails to scan.
	tlInsert(t, db, "nodes", propKey("bbccff"), "New", "repeater", "broken", 10.0, "", now.Format(time.RFC3339), 0)
	propHistTx(t, db, 1, 1, RouteFlood, now, `["A1B2","BBCC"]`)
	propHistTx(t, db, 2, 2, RouteFlood, now, `["A1B200","BBCC00"]`)
	s.IngestNewFromDB(0, 100)
	resp := s.GetPropagation(24)
	if edge := propEdgeOf(resp, resp.TopEdges, "a1b2", "bbcc"); edge == nil || edge.Packets != 1 {
		t.Fatalf("only the unambiguous three-byte path should count, got %+v", resp.TopEdges)
	}
}

func TestPropagationInactiveReturningRepeaterWithoutGPS1226(t *testing.T) {
	db := propInactiveDB(t)
	now := time.Now().UTC().Truncate(time.Second)
	propSeedInactive1226(t, db, "bbcc", now.Add(-time.Hour))
	s := propHistStore(db, 48, 30, now)
	const path = `["A1B2","BBCC"]`
	propHistTx(t, db, 1, 1, RouteFlood, now, path)
	s.IngestNewFromDB(0, 100)
	if s.GetPropagation(24).LongestLink == nil {
		t.Fatal("expected a link to the inactive repeater")
	}

	// The role still qualifies. Only the missing position should hide
	// the stored link when the active row supersedes the archived row.
	tlInsert(t, db, "nodes", propKey("bbcc"), "Current", "repeater", nil, nil, "", now.Format(time.RFC3339), 0)
	s.InvalidateNodeCache()
	propHistTx(t, db, 2, 2, RouteFlood, now, path)
	s.IngestNewFromDB(1, 100)
	resp := s.GetPropagation(24)
	if resp.WithheldEdges != 1 || resp.LongestLink != nil || len(resp.TopEdges) != 0 {
		t.Fatalf("expected the old link to be withheld, got withheld=%d longest=%+v edges=%+v", resp.WithheldEdges, resp.LongestLink, resp.TopEdges)
	}
}
