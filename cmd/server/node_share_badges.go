package main

import (
	"strconv"
	"strings"
)

// cardBadges uses the same answer as the page, even for an unfurl that
// comes first. Never start graph, traffic or DAGI work from an image URL.
// A stale input waits for its publisher, just like a missing one.
func (s *Server) cardBadges(pk string) ([]string, bool) {
	rc := s.store.recomputer(&s.store.recompDagiAreas)
	m := s.store.dagiPtr.Load()
	if rc == nil || m == nil {
		return nil, true
	}
	st, _ := rc.Load().(*dagiAreaStats)
	idx := s.dagiIndex()
	if st == nil || st.idx != idx || st.blacklistGen != s.cfg.BlacklistGeneration() || st.prefixGen != s.cfg.HiddenNamePrefixesGeneration() || (st.passedOn == nil && s.store.passedOn.Load() != nil) {
		return nil, true
	}
	hidden := s.hiddenIdentities()
	key := &nodeBadgesCache{areas: st, dagi: m.Snapshot(), scores: s.store.bridgeScoreFull.Load(), links: s.areaLinksSnap.Load(), gen: currentVisibilityGen(s.cfg), epoch: hiddenKeyEpochOf(hidden)}
	if key.dagi == nil || key.dagi.idx != idx {
		return nil, true
	}
	s.badgeKey(key)
	l := key.links
	if l != nil && (l.dagi != key.dagi || l.gen != key.gen || l.keyEpoch != key.epoch || l.graph != s.neighborGraph.Load() || l.traffic != s.areaTrafficSnap.Load()) {
		return nil, true
	}
	answer := s.badgeAnswer(key, hidden)
	// #2111: an expired pass is pending too, as before its first result.
	pending := l == nil || l.traffic == nil || st.passedOn == nil || key.scores == nil || (key.fwOn && key.fw == nil) || key.expired != 0
	return answer.labels[strings.ToLower(pk)], pending
}

// nodeBadgeFirewallLabel is public/node-badges.js NAMES.firewall (#2082;
// TestFirewallCardLabelIsNamesFirewall2082 keeps the two equal).
const nodeBadgeFirewallLabel = "Firewall"

// Mirror public/node-badges.js label. The source supplies the order.
func cardBadgeLabels(badges []NodeBadge) []string {
	short := func(s string) string { return strings.TrimPrefix(strings.TrimPrefix(s, "Region "), "Landsdel ") }
	labels := make([]string, 0, len(badges))
	for _, b := range badges {
		switch b.Kind {
		case nodeBadgeLinks:
			if b.Other != nil {
				labels = append(labels, "Links "+short(b.Area.Name)+" and "+short(b.Other.Name))
			}
		case nodeBadgeHub:
			labels = append(labels, "Main hub in "+b.Area.Name)
		case nodeBadgeBusiest:
			labels = append(labels, "Key relay in "+b.Area.Name)
		case nodeBadgeDepends:
			noun := " repeaters depend on it"
			if b.CutOff == 1 {
				noun = " repeater depends on it"
			}
			labels = append(labels, strconv.Itoa(b.CutOff)+noun)
		case nodeBadgeFirewall:
			labels = append(labels, nodeBadgeFirewallLabel)
		}
	}
	return labels
}
