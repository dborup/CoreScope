package main

import (
	"testing"
	"time"
)

// #1742: an observation whose score an older ingestor stored with decimals
// (SQLite keeps 3.5 as REAL in the INTEGER column), or as text, used to fail
// the row scan, and the server left the whole observation out. Every reader
// of observations.score now loads the row; a score that is not a whole
// number 0..1000 is no score.

// badScores1742 are the scores of observations 2..8; want is the score the
// server serves (nil: no score).
var badScores1742 = []struct {
	score interface{}
	want  *int
}{
	{3.5, nil},
	{0.028, nil},
	{"abc", nil},
	{nil, nil},
	{1e30, nil},
	{int64(9223372036854775807), nil},
	{500, intp1742(500)},
}

func intp1742(v int) *int { return &v }

// insertBadScoreRows1742 adds one observation per badScores1742 entry, with
// ids firstObs.., by observer 2 on transmission txOf(i) and path pathOf(i).
func insertBadScoreRows1742(t *testing.T, db *DB, firstObs int, txOf func(i int) int, pathOf func(i int) string, ts int64) {
	t.Helper()
	for i, c := range badScores1742 {
		if _, err := db.conn.Exec(`INSERT INTO observations (id, transmission_id, observer_idx, path_json, timestamp, raw_hex, score)
			VALUES (?, ?, 2, ?, ?, '110000', ?)`, firstObs+i, txOf(i), pathOf(i), ts, c.score); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	if err := db.conn.QueryRow(`SELECT COUNT(*) FROM observations WHERE id >= ? AND typeof(score) IN ('real', 'text')`, firstObs).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 4 { // 3.5, 0.028, 'abc', 1e30
		t.Fatalf("setup: %d rows with a REAL or TEXT score, want 4", n)
	}
}

// badScoreTxDB1742 is rmChangesDB's transmission 1 plus transmissions 2..8,
// each with one observation (ids 2..8) carrying a badScores1742 score.
func badScoreTxDB1742(t *testing.T) (*DB, time.Time) {
	t.Helper()
	db := rmChangesDB(t, 1, 2, "110000")
	fs := time.Now().UTC().Add(-30 * time.Minute).Truncate(time.Second)
	for i := range badScores1742 {
		rmInsertTx(t, db, 2+i, "score-1742-"+string(rune('a'+i)), 1, 2, fs.Format(time.RFC3339))
	}
	insertBadScoreRows1742(t, db, 2, func(i int) int { return 2 + i }, func(int) string { return `[]` }, fs.Unix())
	return db, fs
}

func checkStoreScores1742(t *testing.T, s *PacketStore, firstObs int) {
	t.Helper()
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i, c := range badScores1742 {
		id := firstObs + i
		obs := s.byObsID[id]
		if obs == nil {
			t.Errorf("observation %d (score %v) not loaded", id, c.score)
			continue
		}
		if (obs.Score == nil) != (c.want == nil) || (obs.Score != nil && *obs.Score != *c.want) {
			t.Errorf("observation %d (score %v): Score = %v, want %v", id, c.score, derefInt1742(obs.Score), derefInt1742(c.want))
		}
	}
}

func derefInt1742(p *int) interface{} {
	if p == nil {
		return nil
	}
	return *p
}

func TestObservationScore1742_Load(t *testing.T) {
	db, _ := badScoreTxDB1742(t)
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	checkStoreScores1742(t, s, 2)
}

func TestObservationScore1742_LoadChunked(t *testing.T) {
	db, _ := badScoreTxDB1742(t)
	s := NewPacketStore(db, nil)
	if err := s.LoadChunked(3); err != nil {
		t.Fatal(err)
	}
	checkStoreScores1742(t, s, 2)
}

// loadChunk (loadChunkWhere) is the background load of older windows and
// the re-heard history reload.
func TestObservationScore1742_LoadChunkWhere(t *testing.T) {
	db, fs := badScoreTxDB1742(t)
	s := NewPacketStore(db, nil)
	if err := s.loadChunk(fs.Add(-2*time.Hour), time.Now().UTC().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	checkStoreScores1742(t, s, 2)
}

// The live poll: new transmissions (IngestNewFromDB) and new observations
// of transmissions already in memory (IngestNewObservations).
func TestObservationScore1742_LivePoll(t *testing.T) {
	db := rmChangesDB(t, 1, 2, "110000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	fs := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Second)
	for i := range badScores1742 {
		rmInsertTx(t, db, 2+i, "live-1742-"+string(rune('a'+i)), 1, 2, fs.Format(time.RFC3339))
	}
	insertBadScoreRows1742(t, db, 2, func(i int) int { return 2 + i }, func(int) string { return `[]` }, fs.Unix())
	s.IngestNewFromDB(1, 100)
	checkStoreScores1742(t, s, 2)

	// More receptions of transmission 1, which is in memory.
	first := 2 + len(badScores1742)
	insertBadScoreRows1742(t, db, first, func(int) int { return 1 }, func(i int) string { return `["` + string(rune('A'+i)) + `"]` }, fs.Add(time.Minute).Unix())
	s.IngestNewObservations(first-1, 100)
	checkStoreScores1742(t, s, first)
}

// Packet detail and the observations API read the rows from SQLite.
func TestObservationScore1742_GetObservationsForTransmissions(t *testing.T) {
	db, _ := badScoreTxDB1742(t)
	ids := make([]int, len(badScores1742))
	for i := range ids {
		ids[i] = 2 + i
	}
	got := db.getObservationsForTransmissions(ids)
	for i, c := range badScores1742 {
		obs := got[2+i]
		if len(obs) != 1 {
			t.Errorf("transmission %d (score %v): %d observations, want 1", 2+i, c.score, len(obs))
			continue
		}
		v, has := obs[0]["score"]
		if !has {
			t.Errorf("transmission %d: no score key", 2+i)
			continue
		}
		switch {
		case c.want == nil && v != nil:
			t.Errorf("transmission %d (score %v): score = %v, want nil", 2+i, c.score, v)
		case c.want != nil:
			if n, ok := v.(int); !ok || n != *c.want {
				t.Errorf("transmission %d (score %v): score = %#v, want int %d", 2+i, c.score, v, *c.want)
			}
		}
	}
}
