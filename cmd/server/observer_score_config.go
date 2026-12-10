package main

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"

	"github.com/meshcore-analyzer/configkey"
)

// #1183 M1 — config.json observerScore: the weights and thresholds of the
// observer score (public/observer-score.js). The score itself is computed
// in the browser from data the Observers page already loads; the server
// only validates this section and ships it, resolved, as observerScore of
// /api/config/client.
//
// Every member is a whole number. The weights are the most points each
// component can cost and must be >= 0 and add up to 100; packetGapMinutes
// and neighborsStaleHours are >= 1; offlineCap is 0-100. A missing member
// keeps its default. Anything unusable logs one warning and the whole
// section falls back to the defaults, so a typo never ships half a
// configuration. Read by canonical keys only (#884).
const (
	observerScoreDefaultReporting  = 30
	observerScoreDefaultPosition   = 20
	observerScoreDefaultPackets    = 20
	observerScoreDefaultClock      = 20
	observerScoreDefaultNeighbors  = 10
	observerScoreDefaultPacketGap  = 60 // minutes
	observerScoreDefaultNbrStale   = 48 // hours
	observerScoreDefaultOfflineCap = 30
)

// ObserverScoreWeights are the most points each score component can cost.
type ObserverScoreWeights struct {
	Reporting int `json:"reporting"`
	Position  int `json:"position"`
	Packets   int `json:"packets"`
	Clock     int `json:"clock"`
	Neighbors int `json:"neighbors"`
}

// ObserverScoreConfig is observerScore, resolved: every member set. It is
// also the /api/config/client block.
type ObserverScoreConfig struct {
	Weights ObserverScoreWeights `json:"weights"`
	// PacketGapMinutes: a last packet more than this much older than the
	// last status costs half the Packets weight.
	PacketGapMinutes int `json:"packetGapMinutes"`
	// NeighborsStaleHours: a /neighbors report older than this costs the
	// Neighbour reports weight (never sent costs nothing).
	NeighborsStaleHours int `json:"neighborsStaleHours"`
	// OfflineCap is the highest score an Offline observer shows.
	OfflineCap int `json:"offlineCap"`
}

func defaultObserverScoreConfig() ObserverScoreConfig {
	return ObserverScoreConfig{
		Weights: ObserverScoreWeights{
			Reporting: observerScoreDefaultReporting, Position: observerScoreDefaultPosition, Packets: observerScoreDefaultPackets,
			Clock: observerScoreDefaultClock, Neighbors: observerScoreDefaultNeighbors,
		},
		PacketGapMinutes:    observerScoreDefaultPacketGap,
		NeighborsStaleHours: observerScoreDefaultNbrStale,
		OfflineCap:          observerScoreDefaultOfflineCap,
	}
}

// readObserverScoreConfig reads observerScore by canonical keys. nil when
// the section is absent or, with one warning, when any member is unusable:
// the defaults apply either way, and observerScoreSet is false (#1243 N1).
func readObserverScoreConfig(keys *configkey.Doc, logf func(string, ...interface{})) *ObserverScoreConfig {
	raw := keys.Get("observerScore")
	if raw == nil {
		return nil
	}
	c := defaultObserverScoreConfig()
	var problems []string
	var section map[string]json.RawMessage
	if kioskDecode(raw, &section) != nil {
		problems = append(problems, "the section is not an object")
	} else {
		// whole reads path into dst when it is a whole number in [lo, hi].
		whole := func(dst *int, lo, hi int, path ...string) {
			v := keys.Get(append([]string{"observerScore"}, path...)...)
			if v == nil {
				return
			}
			var f float64
			name := strings.Join(path, ".")
			if kioskDecode(v, &f) != nil || f != math.Trunc(f) || f < float64(lo) || f > float64(hi) {
				problems = append(problems, fmt.Sprintf("%s is not a whole number in %d-%d", name, lo, hi))
				return
			}
			*dst = int(f)
		}
		// The weights are read even when the member is missing, so a
		// case variant of it gets configkey's warning.
		var obj map[string]json.RawMessage
		if w, ok := section["weights"]; ok && kioskDecode(w, &obj) != nil {
			problems = append(problems, "weights is not an object")
		} else {
			whole(&c.Weights.Reporting, 0, 100, "weights", "reporting")
			whole(&c.Weights.Position, 0, 100, "weights", "position")
			whole(&c.Weights.Packets, 0, 100, "weights", "packets")
			whole(&c.Weights.Clock, 0, 100, "weights", "clock")
			whole(&c.Weights.Neighbors, 0, 100, "weights", "neighbors")
		}
		whole(&c.PacketGapMinutes, 1, math.MaxInt32, "packetGapMinutes")
		whole(&c.NeighborsStaleHours, 1, math.MaxInt32, "neighborsStaleHours")
		whole(&c.OfflineCap, 0, 100, "offlineCap")
		w := c.Weights
		if len(problems) == 0 {
			if sum := w.Reporting + w.Position + w.Packets + w.Clock + w.Neighbors; sum != 100 {
				problems = append(problems, fmt.Sprintf("the weights add up to %d, not 100", sum))
			}
		}
	}
	if len(problems) > 0 {
		logf("[config] observerScore: %s; using the defaults for the whole section", strings.Join(problems, "; "))
		return nil
	}
	return &c
}

// observerScoreClientConfig is the /api/config/client observerScore block:
// the resolved section, or the defaults.
func (c *Config) observerScoreClientConfig() ObserverScoreConfig {
	if c == nil || c.ObserverScore == nil {
		return defaultObserverScoreConfig()
	}
	return *c.ObserverScore
}

// observerScoreSet is the /api/config/client observerScoreSet flag: whether
// config.json has a usable observerScore section, so the customizer can say
// whether the operator set the values it shows or they are the defaults
// (#1243 N1). Read only from the loaded config.
func (c *Config) observerScoreSet() bool {
	return c != nil && c.ObserverScore != nil
}
