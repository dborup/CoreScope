package main

import (
	"bytes"
	"encoding/json"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// GrowthEvent is a site-wide calendar milestone displayed alongside the growth
// series. Dates stay calendar strings in every client timezone.
type GrowthEvent struct {
	Date  string `json:"date"`
	Label string `json:"label"`
	URL   string `json:"url,omitempty"`
}

type GrowthConfig struct {
	Events []GrowthEvent `json:"events"`
}

const maxGrowthEvents = 128

// warnGrowthShape reports a growth section that is not an object; its events
// could not be read, so without the warning they would vanish silently (#1417).
func warnGrowthShape(raw json.RawMessage, warn func(string, ...interface{})) {
	var obj map[string]json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &obj) == nil { // null unmarshals into a map too
		return
	}
	warn("[config] WARN: growth must be an object like {\"events\": [...]}; the section was ignored")
}

func readGrowthConfig(raw json.RawMessage, warn func(string, ...interface{})) GrowthConfig {
	var growth GrowthConfig
	if len(raw) == 0 {
		return growth
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := d.Token(); err != nil || tok != json.Delim('[') {
		warn("[config] WARN: growth.events must be a list")
		return growth
	}
	for i := 0; d.More(); i++ {
		if i == maxGrowthEvents {
			warn("[config] WARN: growth.events entries after the first %d were skipped", maxGrowthEvents)
			break
		}
		var entry json.RawMessage
		if err := d.Decode(&entry); err != nil {
			break
		} // The parent document is already valid JSON.
		var event GrowthEvent
		if json.Unmarshal(entry, &event) != nil || !event.valid() {
			warn("[config] WARN: invalid growth.events[%d] skipped (check date, HTTPS link, and label, which may hide an invisible character such as a soft hyphen)", i)
			continue
		}
		growth.Events = append(growth.Events, event)
	}
	sort.SliceStable(growth.Events, func(i, j int) bool { return growth.Events[i].Date < growth.Events[j].Date })
	return growth
}

func (e *GrowthEvent) valid() bool {
	if _, err := time.Parse(time.DateOnly, e.Date); err != nil || strings.HasPrefix(e.Date, "0000-") {
		return false
	}
	e.Label = strings.TrimSpace(e.Label)
	if e.Label == "" || utf8.RuneCountInString(e.Label) > 40 || strings.IndexFunc(e.Label, invisibleLabelRune) >= 0 {
		return false
	}
	if e.URL == "" {
		return true
	}
	if len(e.URL) > 2048 || strings.ContainsAny(e.URL, "\\ \t\r\n") {
		return false
	}
	u, err := url.Parse(e.URL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
		return false
	}
	if port := u.Port(); port != "" {
		_, err := strconv.ParseUint(port, 10, 16)
		return err == nil
	}
	return true
}

func (c *Config) growthClientConfig() *GrowthConfig {
	if len(c.Growth.Events) == 0 {
		return nil
	}
	return &c.Growth
}

// invisibleLabelRune is a rune a label may not contain: controls, and the
// invisible format and separator classes (zero-width, bidi overrides, line
// and paragraph separators). Joined emoji use U+200D (Cf), so they are
// rejected too; plain emoji are fine.
func invisibleLabelRune(r rune) bool {
	return unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp)
}
