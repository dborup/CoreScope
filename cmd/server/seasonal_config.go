package main

import (
	"encoding/json"
	"math"

	"github.com/meshcore-analyzer/configkey"
)

// Live seasonal overlay (public/live-seasonal.js): a sleigh with Santa that
// now and then follows a packet with a long hop, and snow. Off unless the
// operator opts in. config.json:
//
//	"live": { "seasonal": {
//	  "enabled": false,
//	  "santa": { "enabled": true, "minGapMinutes": 10, "minHopKm": 100 },
//	  "snow":  { "enabled": false, "mode": "activity", "flakesPerPacket": 2, "baseRate": 2, "maxFlakes": 150 }
//	} }
//
// enabled is the master switch: false (the default) and the client creates
// nothing at all. santa and snow switch the two effects under it.
//
// The keys are read by their canonical names (#884). A boolean that is not
// true or false logs one warning and keeps its default. A number: missing
// is the default; not a number logs one warning and keeps the default;
// outside its bounds is clamped to the nearest bound with one warning;
// flakesPerPacket and maxFlakes are whole numbers (a fraction is rounded
// with one warning). snow.mode: "activity" or "constant"; anything else
// logs one warning and is "activity".
//
// Migration: an earlier draft had minGapMinutes and minHopKm directly under
// seasonal. They are still read as santa.minGapMinutes and santa.minHopKm
// (a santa.* key of the same name wins), with one warning. The date-window
// keys of an even earlier draft (from, to) are ignored with one warning.
// Customizer settings for these come later (AGENTS.md rule 8).

// Snow modes.
const (
	seasonalSnowActivity = "activity" // snow only from packets
	seasonalSnowConstant = "constant" // a steady baseRate plus the packet flakes
)

// seasonalNumber is one numeric key: its default, bounds, and whether it is
// a whole number.
type seasonalNumber struct {
	def, lo, hi float64
	whole       bool
}

var (
	seasonalMinGapMinutes   = seasonalNumber{def: 10, lo: 0.5, hi: 120}
	seasonalMinHopKm        = seasonalNumber{def: 100, lo: 20, hi: 1000}
	seasonalFlakesPerPacket = seasonalNumber{def: 2, lo: 0, hi: 10, whole: true}
	seasonalBaseRate        = seasonalNumber{def: 2, lo: 0, hi: 10}
	seasonalMaxFlakes       = seasonalNumber{def: 150, lo: 20, hi: 400, whole: true}
)

// SeasonalSantaConfig is live.seasonal.santa, resolved.
type SeasonalSantaConfig struct {
	Enabled       bool    `json:"enabled"`
	MinGapMinutes float64 `json:"minGapMinutes"`
	MinHopKm      float64 `json:"minHopKm"`
}

// SeasonalSnowConfig is live.seasonal.snow, resolved. BaseRate is flakes per
// second and is used only in the "constant" mode.
type SeasonalSnowConfig struct {
	Enabled         bool    `json:"enabled"`
	Mode            string  `json:"mode"`
	FlakesPerPacket int     `json:"flakesPerPacket"`
	BaseRate        float64 `json:"baseRate"`
	MaxFlakes       int     `json:"maxFlakes"`
}

// SeasonalClientConfig is the `seasonal` block of /api/config/client,
// always present and resolved.
type SeasonalClientConfig struct {
	Enabled bool                `json:"enabled"`
	Santa   SeasonalSantaConfig `json:"santa"`
	Snow    SeasonalSnowConfig  `json:"snow"`
}

// defaultSeasonalClientConfig: off; Santa on and snow off under the master
// switch, every value its default.
func defaultSeasonalClientConfig() SeasonalClientConfig {
	return SeasonalClientConfig{
		Santa: SeasonalSantaConfig{
			Enabled:       true,
			MinGapMinutes: seasonalMinGapMinutes.def,
			MinHopKm:      seasonalMinHopKm.def,
		},
		Snow: SeasonalSnowConfig{
			Mode:            seasonalSnowActivity,
			FlakesPerPacket: int(seasonalFlakesPerPacket.def),
			BaseRate:        seasonalBaseRate.def,
			MaxFlakes:       int(seasonalMaxFlakes.def),
		},
	}
}

// seasonalReader reads keys under live.seasonal and logs every warning with
// the key's full dotted name.
type seasonalReader struct {
	keys *configkey.Doc
	logf func(string, ...interface{})
}

func (r seasonalReader) get(path ...string) json.RawMessage {
	return r.keys.Get(append([]string{"live", "seasonal"}, path...)...)
}

func seasonalKeyName(path []string) string {
	name := "live.seasonal"
	for _, p := range path {
		name += "." + p
	}
	return name
}

// boolean: missing is def; not a boolean warns once and is def.
func (r seasonalReader) boolean(def bool, path ...string) bool {
	raw := r.get(path...)
	if raw == nil {
		return def
	}
	var b *bool // null leaves it nil: not a boolean either
	if json.Unmarshal(raw, &b) == nil && b != nil {
		return *b
	}
	r.logf("[config] %s is not true or false; using the default %t", seasonalKeyName(path), def)
	return def
}

// number reads raw (the value at path, nil when missing): missing is the
// default; not a number warns once and is the default; outside [lo, hi]
// warns once and clamps; a whole-number key rounds a fraction with one
// warning.
func (r seasonalReader) number(raw json.RawMessage, n seasonalNumber, path ...string) float64 {
	if raw == nil {
		return n.def
	}
	name := seasonalKeyName(path)
	var p *float64 // null leaves it nil: not a number either
	if err := json.Unmarshal(raw, &p); err != nil || p == nil {
		r.logf("[config] %s is not a number; using the default %g", name, n.def)
		return n.def
	}
	v := *p
	switch {
	case v < n.lo:
		r.logf("[config] %s %g is below %g; using %g", name, v, n.lo, n.lo)
		return n.lo
	case v > n.hi:
		r.logf("[config] %s %g is above %g; using %g", name, v, n.hi, n.hi)
		return n.hi
	case n.whole && v != math.Round(v):
		r.logf("[config] %s %g is not a whole number; using %g", name, v, math.Round(v))
		return math.Round(v)
	}
	return v
}

// santa reads live.seasonal.santa, with the flat keys of the earlier draft
// as a fallback for a missing santa.* key.
func (r seasonalReader) santa() SeasonalSantaConfig {
	s := defaultSeasonalClientConfig().Santa
	s.Enabled = r.boolean(s.Enabled, "santa", "enabled")
	flat := false
	read := func(key string, n seasonalNumber) float64 {
		if raw := r.get("santa", key); raw != nil {
			if r.get(key) != nil {
				flat = true
			}
			return r.number(raw, n, "santa", key)
		}
		if raw := r.get(key); raw != nil {
			flat = true
			return r.number(raw, n, "santa", key)
		}
		return n.def
	}
	s.MinGapMinutes = read("minGapMinutes", seasonalMinGapMinutes)
	s.MinHopKm = read("minHopKm", seasonalMinHopKm)
	if flat {
		r.logf("[config] live.seasonal.minGapMinutes/minHopKm belong under live.seasonal.santa; read as santa.* (a santa.* key wins)")
	}
	return s
}

// snow reads live.seasonal.snow.
func (r seasonalReader) snow() SeasonalSnowConfig {
	s := defaultSeasonalClientConfig().Snow
	s.Enabled = r.boolean(s.Enabled, "snow", "enabled")
	if raw := r.get("snow", "mode"); raw != nil {
		var m string
		if json.Unmarshal(raw, &m) == nil && (m == seasonalSnowActivity || m == seasonalSnowConstant) {
			s.Mode = m
		} else {
			r.logf("[config] live.seasonal.snow.mode is not \"activity\" or \"constant\"; using \"activity\"")
		}
	}
	s.FlakesPerPacket = int(r.number(r.get("snow", "flakesPerPacket"), seasonalFlakesPerPacket, "snow", "flakesPerPacket"))
	s.BaseRate = r.number(r.get("snow", "baseRate"), seasonalBaseRate, "snow", "baseRate")
	s.MaxFlakes = int(r.number(r.get("snow", "maxFlakes"), seasonalMaxFlakes, "snow", "maxFlakes"))
	return s
}

// readSeasonalConfig reads live.seasonal; a missing block is off.
func readSeasonalConfig(keys *configkey.Doc, logf func(string, ...interface{})) *SeasonalClientConfig {
	r := seasonalReader{keys: keys, logf: logf}
	c := defaultSeasonalClientConfig()
	c.Enabled = r.boolean(false, "enabled")
	c.Santa = r.santa()
	c.Snow = r.snow()
	if r.get("from") != nil || r.get("to") != nil {
		logf("[config] live.seasonal.from/to are no longer used and are ignored; live.seasonal.enabled alone switches the overlay")
	}
	return &c
}

// seasonalClientConfig is the served block: off, with the defaults, for a
// Config that did not come from LoadConfig.
func (c *Config) seasonalClientConfig() SeasonalClientConfig {
	if c == nil || c.Seasonal == nil {
		return defaultSeasonalClientConfig()
	}
	return *c.Seasonal
}
