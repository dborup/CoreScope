package main

import (
	"context"
	"net/http"
	"strings"
	"time"
)

// handleKnownChannels — GET /api/known-channels?region=XX
//
// Returns the cached community catalogue of hashtag channels (issue #1323),
// optionally filtered to one region (ISO 3166-1 alpha-2, case-insensitive).
// Empty/missing cache returns 200 with an empty Entries list so the UI
// degrades gracefully (fail-soft). Never blocks on the upstream fetch:
// the response is served straight off an atomic snapshot pointer.
//
// With meshguideChatsPath set (#1326 M3), the meshguide rows come first
// (source "meshguide", region "dk"), without the channels the operator
// hides, and the response carries the file's state in "meshguide". With it
// unset, the answer is exactly the catalogue's, as before.
func (s *Server) handleKnownChannels(w http.ResponseWriter, r *http.Request) {
	region := r.URL.Query().Get("region")
	var snap *KnownChannelsSnapshot
	if s.knownChannels != nil {
		snap = s.knownChannels.load()
	}
	if s.meshguide != nil {
		// Built per request: O(rows + catalogue), a few hundred entries.
		w.Header().Set("Cache-Control", "public, max-age=300")
		writeJSON(w, filterSnapshotByRegion(s.withMeshguide(r.Context(), snap), region))
		return
	}
	if snap == nil {
		// Empty cache — return a well-formed empty snapshot. Short
		// max-age so a slow first fetch (or disabled feature) doesn't
		// freeze the UI for the whole page lifetime.
		w.Header().Set("Cache-Control", "public, max-age=30")
		writeJSON(w, &KnownChannelsSnapshot{
			FetchedAt: time.Time{},
			Source:    "",
			Entries:   []KnownChannelEntry{},
		})
		return
	}
	// Catalogue refreshes every 24h upstream; 5 min browser cache is
	// well under that and avoids hammering the endpoint when the UI
	// re-renders the sidebar.
	w.Header().Set("Cache-Control", "public, max-age=300")
	writeJSON(w, filterSnapshotByRegion(snap, region))
}

// withMeshguide is a new snapshot: the meshguide rows that are not hidden,
// then the catalogue's entries (snap may be nil). A catalogue entry of
// region dk with the name of a meshguide row (any case) is left out and
// gives the row its description; an entry of another region is kept.
// Neither input is modified.
func (s *Server) withMeshguide(ctx context.Context, snap *KnownChannelsSnapshot) *KnownChannelsSnapshot {
	out := &KnownChannelsSnapshot{Entries: []KnownChannelEntry{}}
	var cat []KnownChannelEntry
	if snap != nil {
		out.GeneratedAt, out.License, out.FetchedAt, out.Source = snap.GeneratedAt, snap.License, snap.FetchedAt, snap.Source
		cat = snap.Entries
	}
	st := s.meshguide.status()
	out.Meshguide = &st
	l := s.meshguide.load()
	if l == nil {
		out.Entries = append(out.Entries, cat...)
		return out
	}
	hidden := s.proposals.hiddenFolded(ctx)
	listed := make(map[string]int, len(l.Channels)) // folded name → index in out.Entries
	for i := range l.Channels {
		c := &l.Channels[i]
		folded := strings.ToLower(c.Channel)
		if hidden[folded] {
			continue
		}
		listed[folded] = len(out.Entries)
		out.Entries = append(out.Entries, KnownChannelEntry{
			Channel:    c.Channel,
			Region:     meshguideRegion,
			RegionName: meshguideRegionName,
			Source:     meshguideSourceName,
			Place:      c.Place,
			Scope:      c.Scope,
		})
	}
	for _, e := range cat {
		folded := strings.ToLower(e.Channel)
		if i, ok := listed[folded]; ok && e.Region == meshguideRegion {
			if out.Entries[i].Description == "" {
				out.Entries[i].Description = e.Description
			}
			continue
		}
		if hidden[folded] {
			continue
		}
		out.Entries = append(out.Entries, e)
	}
	return out
}
