package main

// #1397 M1: the link margin of an observation, SNR − threshold[SF].
//
// The firmware's packet score (packetScoreInt in
// firmware/src/helpers/radiolib/RadioLibWrappers.cpp) is
//
//	clamp((SNR − threshold[SF]) / 10 × (1 − packet_len / 256), 0, 1)
//
// The margin is its first factor in dB, with no length penalty and no clamp.
// The threshold table exists once, in internal/lora (SNRThreshold), which the
// ingestor's daily observer summary uses too. The browser receives only the
// configured SF's threshold (/api/config/client linkMargin) and computes the
// margin from each observation's SNR (public/link-margin.js).

import "github.com/meshcore-analyzer/lora"

// LinkMarginClientConfig is /api/config/client linkMargin: the SF the margin
// assumes (analytics.loraPreset.sf, the same key as the airtime metric) and
// its threshold, null when the SF has none.
type LinkMarginClientConfig struct {
	SF             int      `json:"sf"`
	SnrThresholdDb *float64 `json:"snrThresholdDb"`
}

// linkMarginClientConfig reads the SF through the airtime metric's resolver
// without its warning: that is logged where the preset is used, not on every
// page load.
func (c *Config) linkMarginClientConfig() LinkMarginClientConfig {
	sf := resolveLoRaPresetConfig(c, nil).SF
	out := LinkMarginClientConfig{SF: sf}
	if db, ok := lora.SNRThreshold(sf); ok {
		out.SnrThresholdDb = &db
	}
	return out
}
