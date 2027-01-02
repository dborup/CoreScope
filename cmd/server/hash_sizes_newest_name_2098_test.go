package main

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

// #2098: a node's name in the Hash Sizes lists is its newest non-empty
// advert name by the advert's time, not the first one the packet loop meets.
// Equal times: the higher store ID (ingested later), the order the hidden-
// identity snapshot calls newest. Hiding stays the identity's current state
// (the hidden-identity snapshot, unchanged): a node hidden by its newest name
// is in no list under an older one, and a node renamed back from a hidden
// name is listed under its newest name.

var (
	pk2098Multi  = strings.Repeat("d", 64)       // 2-byte adopter, renamed, newest advert has no name
	pk2098One    = strings.Repeat("e", 64)       // 1-byte node, renamed
	pk2098Tie    = strings.Repeat("f", 64)       // two names at the same time
	pk2098NoName = strings.Repeat("0", 64)       // adverts without a name only
	pk2098Hidden = strings.Repeat("d", 63) + "1" // renamed into a hidden prefix
	pk2098Back   = strings.Repeat("d", 63) + "2" // renamed back from a hidden prefix
	pk2098Mixed  = strings.Repeat("d", 63) + "3" // newest by time visible, newest by ID hidden
)

const (
	raw2098Multi = "1141F0F000" // flood ADVERT, path byte 0x41: 2-byte hashes, hop F0F0
	raw2098One   = "1101F000"   // flood ADVERT, path byte 0x01: 1-byte hashes, hop F0
)

// seed2098 adds the nodes (DB rows carry the current name, as the ingestor
// writes them) and their adverts. Insert order is not time order: the
// newest name by time is never the last one inserted, nor the first.
func seed2098(now time.Time) func(*testing.T, *DB) {
	return func(t *testing.T, db *DB) {
		t.Helper()
		seedDagiRows(t, db, now)
		for _, n := range []struct{ pk, name string }{
			{pk2098Multi, "Multi new"}, {pk2098One, "One new"}, {pk2098Tie, "Tie beta"},
			{pk2098NoName, ""}, {pk2098Hidden, "zzHidden now"}, {pk2098Back, "Back visible"},
			{pk2098Mixed, "Mixed visible"},
		} {
			mustExec(t, db, `INSERT INTO nodes (public_key, name, role, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, '2026-01-01T00:00:00Z')`,
				n.pk, n.name, now.Format(time.RFC3339))
		}
		i := 100
		advert := func(pk, name, raw string, ago time.Duration) {
			t.Helper()
			path := `["F0F0"]`
			if raw == raw2098One {
				path = `["F0"]`
			}
			dagiSeedFrame(t, db, i, raw, path, fmt.Sprintf(`{"type":"ADVERT","pubKey":%q,"name":%q}`, pk, name), PayloadADVERT, pk, 1, now.Add(-ago))
			i++
		}
		advert(pk2098Multi, "Multi middle", raw2098Multi, 2*time.Hour)
		advert(pk2098Multi, "Multi new", raw2098Multi, time.Hour)
		advert(pk2098Multi, "Multi old", raw2098Multi, 3*time.Hour)
		advert(pk2098Multi, "", raw2098Multi, 10*time.Minute) // newest, no name
		advert(pk2098One, "One middle", raw2098One, 2*time.Hour)
		advert(pk2098One, "One new", raw2098One, time.Hour)
		advert(pk2098One, "One old", raw2098One, 3*time.Hour)
		advert(pk2098Tie, "Tie alpha", raw2098Multi, time.Hour)
		advert(pk2098Tie, "Tie beta", raw2098Multi, time.Hour) // same time, higher ID
		advert(pk2098NoName, "", raw2098Multi, 2*time.Hour)
		advert(pk2098NoName, "", raw2098Multi, time.Hour)
		advert(pk2098Hidden, "zzHidden now", raw2098Multi, time.Hour)
		advert(pk2098Hidden, "Hidden was visible", raw2098Multi, 3*time.Hour)
		advert(pk2098Back, "zzHidden before", raw2098Multi, 3*time.Hour)
		advert(pk2098Back, "Back visible", raw2098Multi, time.Hour)
		// The hidden-identity snapshot takes the highest store ID as the
		// newest advert: the hidden name here, so the identity stays hidden
		// (fail closed) although its newest name by time is visible.
		advert(pk2098Mixed, "Mixed visible", raw2098Multi, time.Hour)
		advert(pk2098Mixed, "zzHidden mixed", raw2098Multi, 3*time.Hour)
		// The blacklisted seed node (pkDagi("a")) renamed, newest name visible.
		advert(pkDagi("a"), "Blacklisted new", raw2098Multi, time.Hour)
		advert(pkDagi("a"), "zzHidden black", raw2098Multi, 3*time.Hour)
	}
}

type hashSizes2098 struct {
	MultiByteNodes []struct {
		Pubkey string `json:"pubkey"`
		Name   string `json:"name"`
	} `json:"multiByteNodes"`
	OneByteNodes []OneByteNode `json:"oneByteNodes"`
}

func (r hashSizes2098) names() map[string]string {
	out := map[string]string{}
	for _, n := range r.MultiByteNodes {
		out[n.Pubkey] = n.Name
	}
	for _, n := range r.OneByteNodes {
		out[n.Pubkey] = n.Name
	}
	return out
}

func TestHashSizesNewestAdvertName2098(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	srv, router := newDagiServerSeeded(t, dagiSeedConfig(), "memory", seed2098(now))
	s := srv.store
	s.refreshLastKnownAdverts()

	want := map[string]string{
		pk2098Multi:  "Multi new",
		pk2098One:    "One new",
		pk2098Tie:    "Tie beta",
		pk2098NoName: pk2098NoName[:8],
		pk2098Back:   "Back visible",
	}
	absent := []string{pk2098Hidden, pk2098Mixed, pkDagi("a")}
	hiddenNames := []string{"zzHidden now", "Hidden was visible", "zzHidden before", "Mixed visible", "zzHidden mixed", "Blacklisted new", "zzHidden black"}

	check := func(label string) {
		t.Helper()
		for _, q := range []string{"", "?window=24h", "?region=AAR"} {
			w := dagiGet(t, router, "/api/analytics/hash-sizes"+q)
			if w.Code != 200 {
				t.Fatalf("%s %q: %d", label, q, w.Code)
			}
			body := w.Body.String()
			var got hashSizes2098
			dagiGetJSON(t, router, "/api/analytics/hash-sizes"+q, &got)
			names := got.names()
			for pk, name := range want {
				if names[pk] != name {
					t.Errorf("%s %q: …%s listed as %q, want %q", label, q, pk[56:], names[pk], name)
				}
			}
			for _, pk := range absent {
				if strings.Contains(body, pk) {
					t.Errorf("%s %q: hidden or blacklisted …%s is in the body", label, q, pk[56:])
				}
			}
			for _, name := range hiddenNames {
				if strings.Contains(body, name) {
					t.Errorf("%s %q: the body names %q", label, q, name)
				}
			}
		}
	}
	check("load order")

	// The same answer whatever order the loop meets the adverts in.
	s.mu.Lock()
	slices.Reverse(s.packets)
	s.mu.Unlock()
	s.invalidateCachesFor(cacheInvalidation{eviction: true})
	check("reversed")
}
