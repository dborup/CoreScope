package lora

// The packet score as observers report it (#1742). The firmware logs and
// reports packetScoreInt as (int)(score * 1000) (src/Dispatcher.cpp RX log,
// examples/simple_repeater/MyMesh.cpp logRx), with score clamped to [0, 1]:
// always a whole number from 0 to 1000. A value with decimals, or outside
// that range, is not one the firmware reports, and nothing tells its scale:
// 0.028 may be the raw 0..1 score (28) or an untruncated 0..1000 one (0).
// Such a value is no score, the same as an observer that sends none.

import "math"

// ReportedScore returns the score a reported value stands for, and false
// when it is not a whole number from 0 to 1000.
func ReportedScore(v float64) (int, bool) {
	if !(v >= 0 && v <= 1000) || v != math.Trunc(v) { // NaN fails the range
		return 0, false
	}
	return int(v), true
}

// StoredScore scans observations.score. Ingest stores only whole numbers
// 0..1000 since #1742; an older ingestor stored what the observer sent, which
// SQLite keeps in the INTEGER column as REAL (3.5) or TEXT ('abc'). Scan
// never fails: any value ReportedScore rejects, and NULL, is no score, so one
// unreadable score never costs the row.
type StoredScore struct {
	Score int
	Valid bool
}

// Scan implements sql.Scanner. It overwrites both fields on every call, so a
// scan target can be reused row after row.
func (s *StoredScore) Scan(src any) error {
	switch v := src.(type) {
	case int64:
		if v >= 0 && v <= 1000 {
			s.Score, s.Valid = int(v), true
			return nil
		}
	case float64:
		s.Score, s.Valid = ReportedScore(v)
		return nil
	}
	s.Score, s.Valid = 0, false
	return nil
}

// Ptr returns the score, or nil when there is none.
func (s StoredScore) Ptr() *int {
	if !s.Valid {
		return nil
	}
	v := s.Score
	return &v
}
