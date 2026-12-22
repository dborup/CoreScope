package main

import (
	"log"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sync/singleflight"
)

// #1397 (review F1 on PR #1398): observers whose software sends a constant
// score instead of the firmware's packetScoreInt.
//
// meshcore-ha (client_version "meshcore-dev/meshcore-ha:<version>") reports
// a score of 1000 for every packet, whatever its SNR, so the API serves its
// score as missing (null), the same as an observer that sends none. Its SNR
// and RSSI are its own radio's readings and stay, so the margin, which is
// computed from the SNR, still shows.
const constantScoreClientPrefix = "meshcore-dev/meshcore-ha"

// constantScoreClient reports whether a client_version string names software
// that sends a constant score. Same matching as the observer role rules:
// case-insensitive, leading spaces ignored, also after one leading
// "meshcore/" part.
func constantScoreClient(clientVersion string) bool {
	return observerRoleMatches(clientVersion, constantScoreClientPrefix)
}

// constantScoreEntry is one read of the observers whose score is constant.
// Immutable once stored.
type constantScoreEntry struct {
	ids map[string]struct{} // lower-cased observer IDs
	at  time.Time
}

// constantScoreCache holds the last read (constantScoreObservers).
type constantScoreCache struct {
	ptr atomic.Pointer[constantScoreEntry]
	sf  singleflight.Group

	// fillCount increments once per query. Only tests read it.
	fillCount atomic.Int64
}

// ConstantScoreObserverIDs returns the lower-cased IDs of every observer
// whose client_version is constantScoreClient. Inactive and blacklisted
// observers are included, unlike in the /api/observers roster: their stored
// observations are still served.
func (db *DB) ConstantScoreObserverIDs() (map[string]struct{}, error) {
	rows, err := db.conn.Query(`SELECT id, client_version FROM observers WHERE client_version IS NOT NULL AND client_version != ''`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make(map[string]struct{})
	for rows.Next() {
		var id, clientVersion string
		if err := rows.Scan(&id, &clientVersion); err != nil {
			return nil, err
		}
		if constantScoreClient(clientVersion) {
			ids[strings.ToLower(id)] = struct{}{}
		}
	}
	return ids, rows.Err()
}

// constantScoreObservers is the cached ConstantScoreObserverIDs: one small
// read of the observers table per observers-cache TTL (30 s by default),
// shared by concurrent callers. It does not go through the /api/observers
// roster, whose build also counts packets and neighbours. After a failed
// read the previous entry is used; the error is returned only without one.
func (s *Server) constantScoreObservers() (map[string]struct{}, error) {
	fresh := func(e *constantScoreEntry) bool {
		return e != nil && !s.observersCacheExpired(e.at)
	}
	if e := s.constantScores.ptr.Load(); fresh(e) {
		return e.ids, nil
	}
	v, err, _ := s.constantScores.sf.Do("constant-score", func() (interface{}, error) {
		if e := s.constantScores.ptr.Load(); fresh(e) {
			return e, nil // another flight has just stored it
		}
		ids, err := s.db.ConstantScoreObserverIDs()
		if err != nil {
			return nil, err
		}
		s.constantScores.fillCount.Add(1)
		e := &constantScoreEntry{ids: ids, at: time.Now()}
		s.constantScores.ptr.Store(e)
		return e, nil
	})
	if err != nil {
		if e := s.constantScores.ptr.Load(); e != nil {
			return e.ids, nil
		}
		return nil, err
	}
	return v.(*constantScoreEntry).ids, nil
}

// observationScoreFilter decides, per observation, whether its score is
// served. The zero value keeps every score.
type observationScoreFilter struct {
	// constant holds the lower-cased IDs of the observers whose score is
	// constant (constantScoreObservers). Read-only once built.
	constant map[string]struct{}
	// dropAll is set when the observers' software could not be read: no score is
	// served rather than one that may be a constant.
	dropAll bool
}

// keeps reports whether the score of an observation by observerID is served.
func (f observationScoreFilter) keeps(observerID interface{}) bool {
	if f.dropAll {
		return false
	}
	if len(f.constant) == 0 {
		return true
	}
	id, _ := observerID.(string)
	_, constant := f.constant[strings.ToLower(id)]
	return !constant
}

// observationScoreFilter returns the score filter for one request: one cache
// read (constantScoreObservers), no query per observation.
//
// It goes by the observer's current software, not the software at reception:
// after an observer changes to or from meshcore-ha, its older observations
// follow the new software.
func (s *Server) observationScoreFilter() observationScoreFilter {
	if s.db == nil {
		return observationScoreFilter{}
	}
	ids, err := s.constantScoreObservers()
	if err != nil {
		log.Printf("[packets] observer software unavailable, observation scores left out: %v", err)
		return observationScoreFilter{dropAll: true}
	}
	return observationScoreFilter{constant: ids}
}
