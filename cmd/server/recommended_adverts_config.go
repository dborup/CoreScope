package main

import (
	"encoding/json"
	"fmt"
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
	// With a range (#1130) it is the lower bound, FloodIntervalMinHours.
	FloodIntervalHours int `json:"floodIntervalHours"`
	// FloodIntervalMinHours and FloodIntervalMaxHours are the recommended
	// flood.advert.interval range (#1130); min = max = FloodIntervalHours
	// in the single-value form, both 0 when flood adverts are recommended off.
	FloodIntervalMinHours int `json:"floodIntervalMinHours"`
	FloodIntervalMaxHours int `json:"floodIntervalMaxHours"`
	// MinObservations is the fewest adverts of a class the check uses.
	MinObservations int `json:"minObservations"`
	// TolerancePercent is how much shorter than recommended an observed
	// interval may be and still not count as a deviation.
	TolerancePercent float64 `json:"tolerancePercent"`
	// SourceName and SourceURL name and link the recommendation's source.
	SourceName string `json:"sourceName"`
	SourceURL  string `json:"sourceUrl"`
	// ZeroHopAllowOff (#1773): with a zero-hop interval set, zero-hop
	// adverts off are not in conflict either. false (omitted) when
	// zeroHopIntervalMinutes is 0, where it has no effect.
	ZeroHopAllowOff bool `json:"zeroHopAllowOff,omitempty"`
	// ZeroHopSourceName and ZeroHopSourceURL (#1773) credit the zero-hop
	// line; an empty (omitted) name means the shared SourceName/SourceURL.
	// The URL is set only with a name: a name alone has no link.
	ZeroHopSourceName string `json:"zeroHopSourceName,omitempty"`
	ZeroHopSourceURL  string `json:"zeroHopSourceUrl,omitempty"`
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
	readFloodRange(keys, &c, logf)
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
	readZeroHopExtras(keys, &c, read, logf)
	return &c
}

// readZeroHopExtras reads the #1773 keys on top of the resolved zero-hop
// interval: zeroHopAllowOff (only with an interval set; with 0 it has no
// effect and says so) and the zero-hop source, a name with an optional
// link. Without a name the zero-hop line keeps the shared source, so a URL
// alone is ignored; a name alone has no link, never the shared one.
func readZeroHopExtras(keys *configkey.Doc, c *RecommendedAdvertsConfig, read func(key, want, def string, v interface{}, ok func() bool), logf func(string, ...interface{})) {
	var allowOff bool
	var name, link string
	read("zeroHopAllowOff", "true or false", "false", &allowOff, func() bool { return true })
	if allowOff && c.ZeroHopIntervalMinutes == 0 {
		logf("[config] nodes.recommendedAdverts.zeroHopAllowOff has no effect while zeroHopIntervalMinutes is 0: off is already the recommendation")
		allowOff = false
	}
	c.ZeroHopAllowOff = allowOff
	read("zeroHopSourceName", "empty (the shared source) or a non-empty text of at most 64 characters", "(the shared source)", &name, func() bool {
		s := strings.TrimSpace(name)
		if name != "" && (s == "" || len([]rune(s)) > recAdvertsSourceNameMax) {
			return false
		}
		c.ZeroHopSourceName = s
		return true
	})
	read("zeroHopSourceUrl", "an absolute http(s) URL or empty (no link)", "(no link)", &link, func() bool {
		if link != "" && !validSourceURL(link) {
			return false
		}
		if link != "" && c.ZeroHopSourceName == "" {
			logf("[config] nodes.recommendedAdverts.zeroHopSourceUrl is set without zeroHopSourceName; ignored, the zero-hop line keeps the shared source")
			return true
		}
		c.ZeroHopSourceURL = link
		return true
	})
}

// readFloodRange applies the #1130 range floodIntervalMinHours /
// floodIntervalMaxHours on top of the single floodIntervalHours already in
// c. The range is a pair of whole hours in the firmware's 3-168 with
// min <= max; 0 (off) exists only in the single-value form. An unusable
// range logs one warning and is ignored as a whole, so the single value
// (or its default) applies as min = max; a usable one wins over the single
// value, with a warning when both are set.
func readFloodRange(keys *configkey.Doc, c *RecommendedAdvertsConfig, logf func(string, ...interface{})) {
	c.FloodIntervalMinHours, c.FloodIntervalMaxHours = c.FloodIntervalHours, c.FloodIntervalHours
	rawMin := keys.Get("nodes", "recommendedAdverts", "floodIntervalMinHours")
	rawMax := keys.Get("nodes", "recommendedAdverts", "floodIntervalMaxHours")
	if rawMin == nil && rawMax == nil {
		return
	}
	singleSet := keys.Get("nodes", "recommendedAdverts", "floodIntervalHours") != nil
	bound := func(raw json.RawMessage) (int, bool) {
		var h int
		ok := raw != nil && kioskDecode(raw, &h) == nil && h >= recAdvertsFloodMinH && h <= recAdvertsFloodMaxH
		return h, ok
	}
	lo, okLo := bound(rawMin)
	hi, okHi := bound(rawMax)
	problem := ""
	switch {
	case rawMin == nil || rawMax == nil:
		problem = "set only one of the pair; both are needed"
	case !okLo || !okHi:
		problem = "are not both whole numbers of hours in 3-168 (0, off, exists only as floodIntervalHours)"
	case lo > hi:
		problem = fmt.Sprintf("are %d-%d: the minimum is above the maximum", lo, hi)
	}
	if problem != "" {
		using := fmt.Sprintf("the default %d", recAdvertsDefaultFloodH)
		if singleSet {
			using = fmt.Sprintf("floodIntervalHours %d", c.FloodIntervalHours)
		}
		logf("[config] nodes.recommendedAdverts.floodIntervalMinHours/floodIntervalMaxHours %s; ignoring the range and using %s", problem, using)
		return
	}
	if singleSet {
		logf("[config] nodes.recommendedAdverts: floodIntervalHours and floodIntervalMinHours/floodIntervalMaxHours are both set; the range %d-%d h is used", lo, hi)
	}
	c.FloodIntervalHours, c.FloodIntervalMinHours, c.FloodIntervalMaxHours = lo, lo, hi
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
