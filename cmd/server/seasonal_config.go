package main

import (
	"encoding/json"

	"github.com/meshcore-analyzer/configkey"
)

// Live seasonal overlay (public/live-seasonal.js): snow driven by packet
// activity and a sleigh along a real route, on for every viewer between
// From and To (MM-DD, the viewer's local date; To before From wraps the
// new year). config.json:
//
//	"live": { "seasonal": { "enabled": true, "from": "12-01", "to": "01-06" } }
//
// enabled:false is the operator's kill switch. Every member is read by its
// canonical key (#884); a bad value logs one warning and keeps the default.

const (
	seasonalFromDefault = "12-01"
	seasonalToDefault   = "01-06"
)

// SeasonalClientConfig is the `seasonal` block of /api/config/client,
// always present and resolved.
type SeasonalClientConfig struct {
	Enabled bool   `json:"enabled"`
	From    string `json:"from"`
	To      string `json:"to"`
}

func seasonalDefaultConfig() SeasonalClientConfig {
	return SeasonalClientConfig{Enabled: true, From: seasonalFromDefault, To: seasonalToDefault}
}

var seasonalMonthDays = [12]int{31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}

// validSeasonalMonthDay reports whether s is "MM-DD" naming a real day
// (02-29 included).
func validSeasonalMonthDay(s string) bool {
	if len(s) != 5 || s[2] != '-' {
		return false
	}
	for _, i := range []int{0, 1, 3, 4} {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	m := int(s[0]-'0')*10 + int(s[1]-'0')
	d := int(s[3]-'0')*10 + int(s[4]-'0')
	return m >= 1 && m <= 12 && d >= 1 && d <= seasonalMonthDays[m-1]
}

// readSeasonalConfig reads live.seasonal; a missing block is the default.
func readSeasonalConfig(keys *configkey.Doc, logf func(string, ...interface{})) *SeasonalClientConfig {
	c := seasonalDefaultConfig()
	if raw := keys.Get("live", "seasonal", "enabled"); raw != nil {
		if b := keys.Bool("live", "seasonal", "enabled"); b != nil {
			c.Enabled = *b
		} else {
			logf("[config] live.seasonal.enabled is not true or false; using the default true")
		}
	}
	for _, m := range []struct {
		key, def string
		dst      *string
	}{{"from", seasonalFromDefault, &c.From}, {"to", seasonalToDefault, &c.To}} {
		raw := keys.Get("live", "seasonal", m.key)
		if raw == nil {
			continue
		}
		var s string
		if json.Unmarshal(raw, &s) != nil || !validSeasonalMonthDay(s) {
			logf("[config] live.seasonal.%s is not a date as \"MM-DD\"; using the default %s", m.key, m.def)
			continue
		}
		*m.dst = s
	}
	return &c
}

// seasonalClientConfig is the served block: the default for a Config that
// did not come from LoadConfig.
func (c *Config) seasonalClientConfig() SeasonalClientConfig {
	if c == nil || c.Seasonal == nil {
		return seasonalDefaultConfig()
	}
	return *c.Seasonal
}
