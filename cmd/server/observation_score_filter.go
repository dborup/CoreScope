package main

import (
	"log"
	"strings"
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

// constantScoreObserverIDs returns the lower-cased IDs of the observers in
// an /api/observers roster whose client_version is constantScoreClient. It
// runs once per observers cache fill (observersDefaultEntry), not per
// request: O(observers).
func constantScoreObserverIDs(observers []ObserverResp) map[string]struct{} {
	ids := make(map[string]struct{})
	for _, o := range observers {
		var cv string
		switch v := o.ClientVersion.(type) {
		case *string:
			if v != nil {
				cv = *v
			}
		case string:
			cv = v
		}
		if constantScoreClient(cv) {
			ids[strings.ToLower(o.ID)] = struct{}{}
		}
	}
	return ids
}

// observationScoreFilter decides, per observation, whether its score is
// served. The zero value keeps every score.
type observationScoreFilter struct {
	// constant holds the lower-cased IDs of the observers whose score is
	// constant (constantScoreObserverIDs). Read-only once built.
	constant map[string]struct{}
	// dropAll is set when the observer roster could not be read: no score is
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

// observationScoreFilter returns the score filter for one request, from the
// cached /api/observers roster (observers_cache.go, 30 s TTL, singleflight
// fill): one cache read per request, no query per observation. The packets
// page loads /api/observers itself, so the entry is normally warm.
//
// A flight built under an older visibility generation is not served as an
// /api/observers response, but its client versions are still right, so the
// stored entry is used then.
func (s *Server) observationScoreFilter() observationScoreFilter {
	if s.db == nil {
		return observationScoreFilter{}
	}
	e, err := s.observersDefaultEntry()
	if err != nil {
		log.Printf("[packets] observer roster unavailable, observation scores left out: %v", err)
		return observationScoreFilter{dropAll: true}
	}
	if e == nil {
		e, _ = s.loadObserversCache()
	}
	if e == nil {
		return observationScoreFilter{dropAll: true}
	}
	return observationScoreFilter{constant: e.constantScore}
}
