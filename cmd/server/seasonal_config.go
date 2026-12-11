package main

import (
	"encoding/json"

	"github.com/meshcore-analyzer/configkey"
)

// Live seasonal overlay (public/live-seasonal.js): now and then a sleigh
// with Santa follows a packet with a long hop along its route. Off unless
// the operator opts in. config.json:
//
//	"live": { "seasonal": { "enabled": true, "minGapMinutes": 10, "minHopKm": 100 } }
//
// The keys are read by their canonical names (#884). enabled: a value that
// is not a boolean logs one warning and keeps the default (off).
// minGapMinutes (minimum time between two flights, fractions allowed) and
// minHopKm (what counts as a long hop): a missing value is the default; a
// value that is not a number logs one warning and keeps the default; one
// outside its bounds is clamped to the nearest bound with one warning. The
// date-window keys of an earlier draft (from, to) are ignored with one
// warning. Customizer settings for these come later (AGENTS.md rule 8).

// Defaults and bounds of the Santa frequency keys.
const (
	seasonalDefaultMinGapMinutes = 10.0
	seasonalMinGapMinutesLo      = 0.5
	seasonalMinGapMinutesHi      = 120.0
	seasonalDefaultMinHopKm      = 100.0
	seasonalMinHopKmLo           = 20.0
	seasonalMinHopKmHi           = 1000.0
)

// SeasonalClientConfig is the `seasonal` block of /api/config/client,
// always present and resolved.
type SeasonalClientConfig struct {
	Enabled       bool    `json:"enabled"`
	MinGapMinutes float64 `json:"minGapMinutes"`
	MinHopKm      float64 `json:"minHopKm"`
}

// defaultSeasonalClientConfig: off, with the default Santa frequency.
func defaultSeasonalClientConfig() SeasonalClientConfig {
	return SeasonalClientConfig{MinGapMinutes: seasonalDefaultMinGapMinutes, MinHopKm: seasonalDefaultMinHopKm}
}

// readSeasonalNumber reads live.seasonal.<key>: missing is def; not a
// number warns once and is def; outside [lo, hi] warns once and clamps.
func readSeasonalNumber(keys *configkey.Doc, logf func(string, ...interface{}), key string, def, lo, hi float64) float64 {
	raw := keys.Get("live", "seasonal", key)
	if raw == nil {
		return def
	}
	var p *float64 // null leaves it nil: not a number either
	if err := json.Unmarshal(raw, &p); err != nil || p == nil {
		logf("[config] live.seasonal.%s is not a number; using the default %g", key, def)
		return def
	}
	v := *p
	if v < lo {
		logf("[config] live.seasonal.%s %g is below %g; using %g", key, v, lo, lo)
		return lo
	}
	if v > hi {
		logf("[config] live.seasonal.%s %g is above %g; using %g", key, v, hi, hi)
		return hi
	}
	return v
}

// readSeasonalConfig reads live.seasonal; a missing block is off.
func readSeasonalConfig(keys *configkey.Doc, logf func(string, ...interface{})) *SeasonalClientConfig {
	c := defaultSeasonalClientConfig()
	if raw := keys.Get("live", "seasonal", "enabled"); raw != nil {
		if b := keys.Bool("live", "seasonal", "enabled"); b != nil {
			c.Enabled = *b
		} else {
			logf("[config] live.seasonal.enabled is not true or false; using the default false")
		}
	}
	c.MinGapMinutes = readSeasonalNumber(keys, logf, "minGapMinutes", seasonalDefaultMinGapMinutes, seasonalMinGapMinutesLo, seasonalMinGapMinutesHi)
	c.MinHopKm = readSeasonalNumber(keys, logf, "minHopKm", seasonalDefaultMinHopKm, seasonalMinHopKmLo, seasonalMinHopKmHi)
	if keys.Get("live", "seasonal", "from") != nil || keys.Get("live", "seasonal", "to") != nil {
		logf("[config] live.seasonal.from/to are no longer used and are ignored; live.seasonal.enabled alone switches the overlay")
	}
	return &c
}

// seasonalClientConfig is the served block: off, with the default
// frequency, for a Config that did not come from LoadConfig.
func (c *Config) seasonalClientConfig() SeasonalClientConfig {
	if c == nil || c.Seasonal == nil {
		return defaultSeasonalClientConfig()
	}
	return *c.Seasonal
}
