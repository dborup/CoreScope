package main

import "time"

// LIFTED news for MeshView Wire (#1806 part B).
//
// The Propagation hour index is kept up to date by ingest anyway. The Wire
// copies the edges heard in its window (no rows, no judgement: the lifted
// rule does not depend on the suspect verdicts), fills the hours with the
// tab's own code (propBuildHours: the hidden and persistent rules) and
// takes the tab's openings (propOpenings). An opening is news once, when
// two full UTC hours in a row are lifted, and at most once in 24 hours.
// It runs inside the Wire's snapshot build: at most once a minute, and only
// while somebody reads the Wire.

// wireLiftedHours is the Wire's longest window plus one day before it, so
// the 24-hour rule sees an opening just before the window (as BACK does).
const wireLiftedHours = int32((wireWeek + wireDay) / time.Hour)

// wireLifted returns the LIFTED facts up to now, oldest first: at is the end
// of the opening's second lifted full hour in a row, since the opening's
// first hour (its stable subject), links its distinct visible long links.
// It returns nil without an index, and nil with pending set while the
// history walk runs (persistent links are not known before it ends, as for
// the badge): the page then keeps the LIFTED lines it already shows.
func (s *PacketStore) wireLifted(now time.Time) (facts []wireFact, pending bool) {
	if s == nil || s.prop == nil {
		return nil, false
	}
	if s.prop.hist.loading.Load() {
		return nil, true
	}
	nowHour := int32(now.Unix() / 3600)
	toHour := nowHour - 1 // the running hour is not a full hour
	fromHour := max(toHour-wireLiftedHours+1, nowHour-int32(s.propMaxHours())+1)
	if fromHour > toHour {
		return nil, false
	}
	resp, w := propNewRangeResponse(fromHour, toHour, s.propMaxHours(), now)
	snap := s.prop.snapshot(w.fromUnix, false)
	views, byHour := propBuildHours(&resp, &snap, &propJudged{}, s.hiddenRowPredicate(), w)
	var last time.Time
	for _, o := range propOpenings(resp.Buckets, views, byHour) {
		first, err := time.Parse(time.RFC3339, o.Start)
		if err != nil {
			continue
		}
		i := int32(first.Unix()/3600) - fromHour
		end := i + int32(o.Hours) - 1
		for ; i < end; i++ {
			if resp.Buckets[i].Lifted && resp.Buckets[i+1].Lifted {
				break
			}
		}
		if i >= end {
			continue // no two lifted hours in a row
		}
		at := time.Unix(int64(fromHour+i+2)*3600, 0).UTC()
		if !last.IsZero() && at.Sub(last) < wireDay {
			continue
		}
		last = at
		facts = append(facts, wireFact{kind: "lifted", at: at, since: first.UTC(), links: o.DistinctEdges})
	}
	return facts, false
}
