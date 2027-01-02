package main

import (
	"fmt"
	"time"
)

// pollCursors is an immutable handoff from the startup load to the poller.
// Loaded maxima are not safe cursors: different chunks see different snapshots.
type pollCursors struct {
	transmissionID int
	observationID  int
	// at is read after both maxima. Every row at or below them was written
	// earlier, with a first_seen from the ingestor's clock (#1370), so a
	// transmission first seen at or after at reaches the store through the
	// poller from these cursors (#1458).
	at time.Time
}

// capturePollCursors runs before any packet-load cursor (and outside s.mu).
// One statement reads both maxima from the same SQLite snapshot. A failure
// aborts the load rather than guessing a later cursor or replaying all history.
func (s *PacketStore) capturePollCursors() error {
	var cursors pollCursors
	if err := s.db.conn.QueryRow(`SELECT
		(SELECT COALESCE(MAX(id), 0) FROM transmissions),
		(SELECT COALESCE(MAX(id), 0) FROM observations)`).Scan(&cursors.transmissionID, &cursors.observationID); err != nil {
		return fmt.Errorf("capture startup poll cursors: %w", err)
	}
	cursors.at = time.Now()
	s.pollStart.Store(&cursors)
	s.mu.Lock()
	s.reachTxPolled, s.reachObsPolled = cursors.transmissionID, cursors.observationID
	s.mu.Unlock()
	return nil
}

func (p *Poller) initialCursors() (int, int) {
	if p.store != nil {
		if cursors := p.store.pollStart.Load(); cursors != nil {
			return cursors.transmissionID, cursors.observationID
		}
	}
	// No startup load (the direct-DB fallback and a few manually constructed
	// stores): preserve the previous live-only starting point.
	lastID, lastObsID := p.db.GetMaxTransmissionID(), p.db.GetMaxObservationID()
	if p.store != nil {
		if id := p.store.MaxTransmissionID(); id > lastID {
			lastID = id
		}
		if id := p.store.MaxObservationID(); id > lastObsID {
			lastObsID = id
		}
	}
	return lastID, lastObsID
}
