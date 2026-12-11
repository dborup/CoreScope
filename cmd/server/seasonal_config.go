package main

import (
	"github.com/meshcore-analyzer/configkey"
)

// Live seasonal overlay (public/live-seasonal.js): now and then a sleigh
// with Santa follows a packet with a long hop along its route. Off unless
// the operator opts in. config.json:
//
//	"live": { "seasonal": { "enabled": true } }
//
// The key is read by its canonical name (#884); a value that is not a
// boolean logs one warning and keeps the default (off). The date-window
// keys of an earlier draft (from, to) are ignored with one warning.

// SeasonalClientConfig is the `seasonal` block of /api/config/client,
// always present and resolved.
type SeasonalClientConfig struct {
	Enabled bool `json:"enabled"`
}

// readSeasonalConfig reads live.seasonal; a missing block is off.
func readSeasonalConfig(keys *configkey.Doc, logf func(string, ...interface{})) *SeasonalClientConfig {
	c := SeasonalClientConfig{}
	if raw := keys.Get("live", "seasonal", "enabled"); raw != nil {
		if b := keys.Bool("live", "seasonal", "enabled"); b != nil {
			c.Enabled = *b
		} else {
			logf("[config] live.seasonal.enabled is not true or false; using the default false")
		}
	}
	if keys.Get("live", "seasonal", "from") != nil || keys.Get("live", "seasonal", "to") != nil {
		logf("[config] live.seasonal.from/to are no longer used and are ignored; live.seasonal.enabled alone switches the overlay")
	}
	return &c
}

// seasonalClientConfig is the served block: off for a Config that did not
// come from LoadConfig.
func (c *Config) seasonalClientConfig() SeasonalClientConfig {
	if c == nil || c.Seasonal == nil {
		return SeasonalClientConfig{}
	}
	return *c.Seasonal
}
