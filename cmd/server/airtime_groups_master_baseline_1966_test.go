package main

import "sort"

// agMasterRelayAirtimeShare1966 is master's computeRelayAirtimeShare as it
// was when the #1966 speed gate was decided (origin/master 62fa9dbd,
// 2026-12-30), copied verbatim but for its name. It is the gate's fixed
// baseline, not code under test: TestAirtimeGroups1966MeasureGate measures
// groups on against what the server does on master today (the owner's
// decision on PR#1975), so it must not follow later changes to the walk.
// It holds the read lock for the whole call, as master does, so its time is
// master's lock hold. The walk it runs is "groups off, every first_seen
// parsed": TimeWindow.Includes parses each first_seen once for All data. A
// window with a Since bound is no stand-in for it, as Includes then also
// parses the bound for every packet (7-14 % slower on the gate's store).
// Do not edit.
func (s *PacketStore) agMasterRelayAirtimeShare1966(window TimeWindow) map[string]interface{} {
	s.mu.RLock()
	defer s.mu.RUnlock()

	preset := s.resolveLoRaPreset()

	type bucket struct {
		count int
		score int64 // sum of ToA(payload) × relays, in nanoseconds
	}
	buckets := make(map[relayAirtimeBucketKey]*bucket)
	seenHash := make(map[string]bool, len(s.packets))
	totalCount := 0
	var totalScore int64

	for _, tx := range s.packets {
		if tx == nil || tx.PayloadType == nil {
			continue
		}
		if !window.Includes(tx.FirstSeen) {
			continue
		}
		// Dedup per-hash: each distinct packet counted once. ACKs in the
		// test fixture have unique hashes so this only collapses true
		// re-observations of the same packet.
		if tx.Hash != "" {
			if seenHash[tx.Hash] {
				continue
			}
			seenHash[tx.Hash] = true
		}
		key := relayAirtimeKey(tx)
		b := buckets[key]
		if b == nil {
			b = &bucket{}
			buckets[key] = b
		}
		b.count++
		totalCount++

		// payload bytes from RawHex (2 hex chars per byte). Score is
		// LoRa Time-on-Air (nanoseconds) × distinct relays — see
		// resolveLoRaPreset for the assumed PHY block (issue #1768).
		score := int64(relayAirtime(len(tx.RawHex)/2, s.distinctRelayCount(tx), preset))
		b.score += score
		totalScore += score
	}

	rows := make([]map[string]interface{}, 0, len(buckets))
	for key, b := range buckets {
		name := relayAirtimeBucketName(key)
		var countPct, airtimePct float64
		if totalCount > 0 {
			countPct = float64(b.count) / float64(totalCount) * 100.0
		}
		if totalScore > 0 {
			airtimePct = float64(b.score) / float64(totalScore) * 100.0
		}
		rows = append(rows, map[string]interface{}{
			"payload_type": name,
			"type":         key.payloadType,
			"route_class":  relayAirtimeRouteClass(key),
			"count":        b.count,
			"count_pct":    countPct,
			"score":        b.score,
			"airtime_pct":  airtimePct,
		})
	}

	// Sort descending by airtime_pct; tiebreak count desc, then name asc,
	// then numeric type asc for deterministic ordering.
	sort.SliceStable(rows, func(i, j int) bool {
		ai, _ := rows[i]["airtime_pct"].(float64)
		aj, _ := rows[j]["airtime_pct"].(float64)
		if ai != aj {
			return ai > aj
		}
		ci, _ := rows[i]["count"].(int)
		cj, _ := rows[j]["count"].(int)
		if ci != cj {
			return ci > cj
		}
		ni, _ := rows[i]["payload_type"].(string)
		nj, _ := rows[j]["payload_type"].(string)
		if ni != nj {
			return ni < nj
		}
		// Unnamed payload types all share the "UNK" label.
		ti, _ := rows[i]["type"].(int)
		tj, _ := rows[j]["type"].(int)
		return ti < tj
	})

	label := ""
	if !window.IsZero() {
		label = window.Label
	}
	return map[string]interface{}{
		"rows":        rows,
		"total_count": totalCount,
		"total_score": totalScore,
		"preset":      presetJSON(preset),
		"window":      label,
		"cached":      false,
	}
}
