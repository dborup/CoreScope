package main

import (
	"net/url"
	"strings"

	"github.com/meshcore-analyzer/configkey"
)

// #1076 M1 — config.json nodes.recommendedAdverts: the recommended repeater
// advert settings the My Mesh card and the health panel
// compare a repeater's or room server's observed advert intervals with
// (public/recommended-adverts.js; both roles run the same CommonCLI advert
// timers, and /health attaches advertIntervals for both). Recommendations
// change over time, so they are config, not code. Off unless nodes.recommendedAdverts.enabled is the
// canonical JSON true (#884); the browser gets the resolved block as
// nodes.recommendedAdverts of /api/config/client, absent when off.
//
// Ranges are the firmware's (MeshCore src/helpers/CommonCLI.cpp):
// flood.advert.interval 0 (off) or 3-168 hours, advert.interval 0 (off) or
// 60-240 minutes, stored as minutes / 2 (an odd value is rounded down to
// the even minutes the firmware actually runs, with a warning). A value
// outside them logs one warning and takes the default.
//
// #1076 M2 (owner, 2026-12-02): the defaults are this deployment's
// recommendation, advert.interval 240 min and flood.advert.interval 47 h
// (the firmware's default for new installs, examples/simple_repeater
// MyMesh.cpp). The recommendation is the admin's, so it lives only here:
// there is no customizer section, viewers cannot change it. The default
// source is "this server's admin" with no link; an admin whose
// recommendation is published elsewhere names it in sourceName/sourceUrl.
const (
	recAdvertsFloodMinH         = 3
	recAdvertsFloodMaxH         = 168
	recAdvertsZeroHopMinMin     = 60
	recAdvertsZeroHopMaxMin     = 240
	recAdvertsMinObsLow         = 3  // advertIntervalMinSamples: fewer is never estimated
	recAdvertsMinObsHigh        = 20 // nodeAdvertRouteLimit: the most adverts per class used
	recAdvertsTolMaxPercent     = 50
	recAdvertsSourceNameMax     = 64
	recAdvertsSourceURLMax      = 512
	recAdvertsDefaultSource     = "this server's admin"
	recAdvertsDefaultURL        = "" // no link
	recAdvertsDefaultZeroHopMin = 240
	recAdvertsDefaultFloodH     = 47
	recAdvertsDefaultMinObs     = 3
	recAdvertsDefaultTolPerc    = 10
)

// RecommendedAdvertsConfig is nodes.recommendedAdverts, resolved: every
// member set. It is also the /api/config/client block.
type RecommendedAdvertsConfig struct {
	Enabled bool `json:"enabled"`
	// ZeroHopIntervalMinutes is the recommended advert.interval, 0 = off.
	ZeroHopIntervalMinutes int `json:"zeroHopIntervalMinutes"`
	// FloodIntervalHours is the recommended flood.advert.interval, 0 = off.
	FloodIntervalHours int `json:"floodIntervalHours"`
	// MinObservations is the fewest adverts of a class the check uses.
	MinObservations int `json:"minObservations"`
	// TolerancePercent is how much shorter than recommended an observed
	// interval may be and still not count as a deviation.
	TolerancePercent float64 `json:"tolerancePercent"`
	// SourceName and SourceURL name and link the recommendation's source.
	SourceName string `json:"sourceName"`
	SourceURL  string `json:"sourceUrl"`
}

// NodesClientConfig is the nodes block of /api/config/client.
type NodesClientConfig struct {
	RecommendedAdverts *RecommendedAdvertsConfig `json:"recommendedAdverts"`
}

// readRecommendedAdverts reads nodes.recommendedAdverts by canonical keys
// only. nil when the block is missing or not switched on.
func readRecommendedAdverts(keys *configkey.Doc, logf func(string, ...interface{})) *RecommendedAdvertsConfig {
	if !keys.On("nodes", "recommendedAdverts", "enabled") {
		return nil
	}
	c := RecommendedAdvertsConfig{
		Enabled: true, ZeroHopIntervalMinutes: recAdvertsDefaultZeroHopMin, FloodIntervalHours: recAdvertsDefaultFloodH, MinObservations: recAdvertsDefaultMinObs,
		TolerancePercent: recAdvertsDefaultTolPerc, SourceName: recAdvertsDefaultSource, SourceURL: recAdvertsDefaultURL,
	}
	// read decodes the member into v (null refused) and keeps it when ok
	// accepts it; otherwise it warns and the default stays.
	read := func(key, want, def string, v interface{}, ok func() bool) {
		raw := keys.Get("nodes", "recommendedAdverts", key)
		if raw == nil {
			return
		}
		if kioskDecode(raw, v) != nil || !ok() {
			logf("[config] nodes.recommendedAdverts.%s is not %s; using the default %s", key, want, def)
		}
	}
	var zh, fl, mo int
	var tol float64
	var name, link string
	read("zeroHopIntervalMinutes", "0 or a whole number of minutes in 60-240", "240", &zh, func() bool {
		if zh == 0 || (zh >= recAdvertsZeroHopMinMin && zh <= recAdvertsZeroHopMaxMin) {
			// The firmware stores advert_interval = mins / 2 and runs the
			// timer every advert_interval * 2 minutes, so an odd value runs
			// one minute shorter. Use (and show) the effective value.
			if even := zh - zh%2; even != zh {
				logf("[config] nodes.recommendedAdverts.zeroHopIntervalMinutes %d is odd; the firmware stores minutes/2, so the effective %d is used", zh, even)
				zh = even
			}
			c.ZeroHopIntervalMinutes = zh
			return true
		}
		return false
	})
	read("floodIntervalHours", "0 or a whole number of hours in 3-168", "47", &fl, func() bool {
		if fl == 0 || (fl >= recAdvertsFloodMinH && fl <= recAdvertsFloodMaxH) {
			c.FloodIntervalHours = fl
			return true
		}
		return false
	})
	read("minObservations", "a whole number in 3-20", "3", &mo, func() bool {
		if mo >= recAdvertsMinObsLow && mo <= recAdvertsMinObsHigh {
			c.MinObservations = mo
			return true
		}
		return false
	})
	read("tolerancePercent", "a number in 0-50", "10", &tol, func() bool {
		if tol >= 0 && tol <= recAdvertsTolMaxPercent {
			c.TolerancePercent = tol
			return true
		}
		return false
	})
	read("sourceName", "a non-empty text of at most 64 characters", recAdvertsDefaultSource, &name, func() bool {
		if s := strings.TrimSpace(name); s != "" && len([]rune(s)) <= recAdvertsSourceNameMax {
			c.SourceName = s
			return true
		}
		return false
	})
	read("sourceUrl", "an absolute http(s) URL or empty (no link)", "(no link)", &link, func() bool {
		if link == "" || validSourceURL(link) {
			c.SourceURL = link
			return true
		}
		return false
	})
	return &c
}

// validSourceURL: an absolute http or https URL with a host and no
// whitespace, short enough for a link.
func validSourceURL(s string) bool {
	if len(s) > recAdvertsSourceURLMax || strings.ContainsAny(s, " \t\r\n") {
		return false
	}
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

// nodesClientConfig is the /api/config/client nodes block, nil when the
// check is off.
func (c *Config) nodesClientConfig() *NodesClientConfig {
	if c == nil || c.RecommendedAdverts == nil {
		return nil
	}
	ra := *c.RecommendedAdverts
	return &NodesClientConfig{RecommendedAdverts: &ra}
}
