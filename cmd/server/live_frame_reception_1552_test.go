package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"testing"
	"time"
)

// #1552: a live frame carries the time and the id of the reception it
// reports, as new fields. `timestamp` and `first_seen` stay the
// transmission's first reception, so readers that use them see no change.

type frame1552 struct {
	ID                   int    `json:"id"`
	Timestamp            string `json:"timestamp"`
	FirstSeen            string `json:"first_seen"`
	ObservationID        *int   `json:"observation_id"`
	ObservationTimestamp string `json:"observation_timestamp"`
	Path                 string `json:"path_json"`
	Packet               struct {
		ID                   int    `json:"id"`
		Timestamp            string `json:"timestamp"`
		FirstSeen            string `json:"first_seen"`
		ObservationID        *int   `json:"observation_id"`
		ObservationTimestamp string `json:"observation_timestamp"`
	} `json:"packet"`
}

// decodeFrames1552 marshals the maps the way the hub does (json.Marshal of
// the frame's data) and reads them back, keyed by the reception's path.
func decodeFrames1552(t *testing.T, maps []map[string]interface{}) map[string]frame1552 {
	t.Helper()
	out := make(map[string]frame1552, len(maps))
	for _, m := range maps {
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		var f frame1552
		if err := json.Unmarshal(b, &f); err != nil {
			t.Fatal(err)
		}
		out[f.Path] = f
	}
	return out
}

func checkFrame1552(t *testing.T, f frame1552, obsID int, obsTime, firstSeen string, txID int) {
	t.Helper()
	// The reception rides in data.packet only (the Packets page's object);
	// the top-level copy of the frame does not repeat it.
	if f.ObservationID != nil || f.ObservationTimestamp != "" {
		t.Errorf("top-level observation_id/observation_timestamp = %v/%q, want absent", f.ObservationID, f.ObservationTimestamp)
	}
	if f.Packet.ObservationID == nil || *f.Packet.ObservationID != obsID {
		t.Errorf("packet.observation_id = %v, want %d", f.Packet.ObservationID, obsID)
	}
	if f.Packet.ObservationTimestamp != obsTime {
		t.Errorf("packet.observation_timestamp = %q, want %q", f.Packet.ObservationTimestamp, obsTime)
	}
	// Existing fields keep their meaning: the transmission's id and its
	// first reception.
	if f.ID != txID || f.Packet.ID != txID {
		t.Errorf("id = %d / packet %d, want the transmission's %d", f.ID, f.Packet.ID, txID)
	}
	if f.Timestamp != firstSeen || f.FirstSeen != firstSeen || f.Packet.Timestamp != firstSeen || f.Packet.FirstSeen != firstSeen {
		t.Errorf("timestamp/first_seen = %q/%q (packet %q/%q), want %q", f.Timestamp, f.FirstSeen, f.Packet.Timestamp, f.Packet.FirstSeen, firstSeen)
	}
}

func TestLiveFrameReception1552_NewTransmissionAndLateObservation(t *testing.T) {
	db := rmChangesDB(t, 1, 2, "110000")
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Second)
	firstSeen := base.Format(time.RFC3339)
	rmInsertTx(t, db, 2, "live-1552", 1, 2, firstSeen)
	rmInsertObs(t, db, 2, 2, 1, `["AA"]`, "110000", base.Unix())
	rmInsertObs(t, db, 3, 2, 2, `["BB"]`, "110000", base.Add(20*time.Second).Unix())

	maps, _ := s.IngestNewFromDB(1, 100)
	frames := decodeFrames1552(t, maps)
	if len(frames) != 2 {
		t.Fatalf("IngestNewFromDB frames = %d, want 2", len(frames))
	}
	s.mu.RLock()
	tx := s.byTxID[2]
	fs := tx.FirstSeen
	t2, t3 := s.byObsID[2].Timestamp, s.byObsID[3].Timestamp
	s.mu.RUnlock()
	if t2 == t3 {
		t.Fatalf("setup: both receptions have time %q", t2)
	}
	checkFrame1552(t, frames[`["AA"]`], 2, t2, fs, 2)
	checkFrame1552(t, frames[`["BB"]`], 3, t3, fs, 2)

	// Two receptions of a transmission already in the store. The second is
	// older than the first (#1578): a frame that carried the transmission's
	// newest time instead of its own reception's would show here.
	rmInsertObs(t, db, 4, 2, 1, `["CC"]`, "110000", base.Add(50*time.Second).Unix())
	rmInsertObs(t, db, 5, 2, 2, `["DD"]`, "110000", base.Add(35*time.Second).Unix())
	maps, _ = s.IngestNewObservations(3, 100)
	frames = decodeFrames1552(t, maps)
	if len(frames) != 2 {
		t.Fatalf("IngestNewObservations frames = %d, want 2", len(frames))
	}
	s.mu.RLock()
	t4, t5, latest := s.byObsID[4].Timestamp, s.byObsID[5].Timestamp, tx.LatestSeen
	s.mu.RUnlock()
	if t5 >= t4 || t5 == latest {
		t.Fatalf("setup: reception 5 (%q) must be older than 4 (%q) and the newest (%q)", t5, t4, latest)
	}
	checkFrame1552(t, frames[`["CC"]`], 4, t4, fs, 2)
	checkFrame1552(t, frames[`["DD"]`], 5, t5, fs, 2)
	// The newest frame's time is what a reload shows as the row's time:
	// the grouped row's `latest` (groupedTxsToPage).
	if got := frames[`["CC"]`].Packet.ObservationTimestamp; got != latest {
		t.Errorf("newest packet.observation_timestamp %q != grouped latest %q", got, latest)
	}
}

// benchDB1552 is rmChangesDB's schema for a benchmark: 50 transmissions
// with one reception each, loaded, then 500 receptions the poll ingests.
func benchDB1552(b *testing.B) (*PacketStore, int) {
	db := setupTestDB(b)
	exec := func(q string, args ...interface{}) {
		if _, err := db.conn.Exec(q, args...); err != nil {
			b.Fatal(err)
		}
	}
	exec(`ALTER TABLE transmissions ADD COLUMN route_mask INTEGER`)
	db.hasRouteMaskFlag.forceTrue()
	db.hasObsRawHexFlag.forceTrue()
	exec(`INSERT INTO observers (rowid, id, name, iata) VALUES (1, 'obs-a', 'obs-a', 'TST'), (2, 'obs-b', 'obs-b', 'TST')`)
	now := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	ins := `INSERT INTO observations (id, transmission_id, observer_idx, path_json, timestamp, raw_hex) VALUES (?, ?, ?, ?, ?, '110000')`
	for tx := 1; tx <= 50; tx++ {
		exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json, route_mask)
			VALUES (?, '11020a0b', ?, ?, 1, 4, '{}', 2)`, tx, fmt.Sprintf("bench-%d", tx), now.Format(time.RFC3339))
		exec(ins, tx, tx, 1, `[]`, now.Unix())
	}
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 500; i++ {
		exec(ins, 51+i, 1+i%50, 1+i%2, fmt.Sprintf(`["%04X"]`, i), now.Add(time.Duration(i)*time.Second).Unix())
	}
	return s, 50
}

// BenchmarkLiveFrames1552 measures the broadcast work of one poll: 500
// late observations over 50 transmissions turned into frames
// (IngestNewObservations) and marshalled as the hub does. The bytes per
// frame are reported as frame-B.
func BenchmarkLiveFrames1552(b *testing.B) {
	log.SetOutput(io.Discard) // the store logs every Load
	defer log.SetOutput(os.Stderr)
	var frameBytes, frames int
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		s, cursor := benchDB1552(b)
		b.StartTimer()
		maps, _ := s.IngestNewObservations(cursor, 1000)
		for _, m := range maps {
			out, err := json.Marshal(m)
			if err != nil {
				b.Fatal(err)
			}
			frameBytes += len(out)
			frames++
		}
	}
	if frames > 0 {
		b.ReportMetric(float64(frameBytes)/float64(frames), "frame-B")
		b.ReportMetric(float64(frames)/float64(b.N), "frames/op")
	}
}
