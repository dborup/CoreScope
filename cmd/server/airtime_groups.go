package main

import (
	"encoding/json"
	"log"
	"math/bits"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/packetpath"
)

// airtime_groups.go — issue #1966 M1: Analytics › Airtime, "Where the
// airtime goes".
//
// Relay Airtime Share's walk (computeRelayAirtimeShare) puts every packet it
// scores into exactly one group, so the groups add up to its total_score by
// construction, with no second walk:
//
//	fetch          REQ, RESPONSE, ANON_REQ; split by pair into
//	               fetch_often (pairs that ask askOftenPerDay times a day
//	               or more) and fetch (the rest)
//	adverts        ADVERT by flood or seen both ways (advertRouteClass);
//	               split into adverts_beyond (a node's spreading adverts
//	               beyond advertsPerDay in a UTC day) and adverts
//	readable       GRP_TXT the server read (grpTxtDecoded.readable, the
//	               channel analytics' rule), except #wardriving
//	wardriving     GRP_TXT the server read in #wardriving, the channel
//	               the Wardriving tab counts
//	unknown        TXT_MSG, GRP_DATA, GRP_TXT it could not read
//	paths          PATH
//	other          everything else: zero-hop and legacy adverts, ACK,
//	               TRACE, CONTROL, the rest
//
// A pair is (asker byte, asked byte) from the frame: REQ (src, dest),
// RESPONSE reversed (dest, src), ANON_REQ (pubkey[0], dest)
// (firmware docs/payloads.md). Only REQs count toward how often a pair
// asks; its answers and logins count with it. A node is the first 8 bytes
// of the key in an ADVERT's frame. Hidden identities (plan §3, D2): their
// spreading adverts always count as within, and they are in neither node
// count; a pair that touches a hidden key's first byte is in no pair count
// and its airtime stays in fetch. The hidden keys are the identities
// themselves (the hidden snapshot's keys and the config's blacklists),
// never the transmission predicate, which is nil while no hidden identity
// has an ADVERT or ANON_REQ in the store (#1975 review F1).
//
// Averages run over the time that holds data: the UTC hours of the window
// with at least one packet counted (coveredHours, one bit per hour of each
// day). A pair asks often at askOftenPerDay REQs a day or more over those
// hours / 24 days; under 24 such hours the answer is short.
//
// Nothing depends on the order of s.packets, which live ingest appends in
// ID order while first_seen is the observer's time: adverts are counted per
// (node, UTC day), and the first and last packet are a minimum and maximum.
//
// Cost: per scored packet a type switch, one bit for its hour and, for
// fetching and spreading adverts, two to eight bytes read from the stored
// hex and one map update; for GRP_TXT two short searches in its stored
// JSON (BenchmarkRelayAirtimeShareGroups7d1966). The maps are bounded by
// the window: one entry per pair and day and per node and day. The pass and
// its hidden keys are built before the read lock; the thresholds and the
// day list are applied after it is released.

const (
	airtimeGroupsAskOftenDefault = 48
	airtimeGroupsAdvertsDefault  = 2
	airtimeGroupsMaxPerDay       = 1440
	// airtimeGroupsShortHours: under this many covered hours, how often
	// pairs ask and adverts per day cannot be told.
	airtimeGroupsShortHours = 24
	// airtimeGroupsMaxDays is how many days (the newest that hold packets)
	// the answer lists.
	airtimeGroupsMaxDays = 31
	// airtimeGroupsWardriving is the wardriving channel, as /api/wardriving
	// names it (routes.go handleWardrivingStats).
	airtimeGroupsWardriving = "#wardriving"
)

// AirtimeGroupsConfig is analytics.airtimeGroups in config.json.
type AirtimeGroupsConfig struct {
	Enabled        *bool `json:"enabled,omitempty"`
	AskOftenPerDay int   `json:"askOftenPerDay,omitempty"`
	AdvertsPerDay  int   `json:"advertsPerDay,omitempty"`
}

type airtimeGroupsSettings struct {
	enabled        bool
	askOftenPerDay int
	advertsPerDay  int
}

// resolveAirtimeGroupsConfig returns the effective settings. Unset values
// take the defaults silently; a value out of 1..1440 takes the default and
// warn (when not nil) logs it.
func resolveAirtimeGroupsConfig(c *Config, warn func(string, ...interface{})) airtimeGroupsSettings {
	out := airtimeGroupsSettings{enabled: true, askOftenPerDay: airtimeGroupsAskOftenDefault, advertsPerDay: airtimeGroupsAdvertsDefault}
	if c == nil || c.Analytics == nil || c.Analytics.AirtimeGroups == nil {
		return out
	}
	if warn == nil {
		warn = func(string, ...interface{}) {}
	}
	cfg := c.Analytics.AirtimeGroups
	if cfg.Enabled != nil {
		out.enabled = *cfg.Enabled
	}
	pick := func(name string, v int, into *int) {
		switch {
		case v == 0:
		case v < 1 || v > airtimeGroupsMaxPerDay:
			warn("[analytics.airtimeGroups] WARN: %s=%d out of range [1,%d], using default %d", name, v, airtimeGroupsMaxPerDay, *into)
		default:
			*into = v
		}
	}
	pick("askOftenPerDay", cfg.AskOftenPerDay, &out.askOftenPerDay)
	pick("advertsPerDay", cfg.AdvertsPerDay, &out.advertsPerDay)
	return out
}

// airtimeGroupsSettings resolves the config; an invalid value is logged once
// per store, not on every pass.
func (s *PacketStore) airtimeGroupsSettings() airtimeGroupsSettings {
	if s == nil {
		return resolveAirtimeGroupsConfig(nil, nil)
	}
	s.airtimeGroupsWarnOnce.Do(func() { resolveAirtimeGroupsConfig(s.config, log.Printf) })
	return resolveAirtimeGroupsConfig(s.config, nil)
}

// AirtimeGroups is the "groups" field of /api/analytics/relay-airtime-share.
// Totals and each day's Scores are nanoseconds in Keys order; they add up to
// TotalScore, which equals the answer's total_score.
type AirtimeGroups struct {
	// State is ok, counting (the startup load still runs: the oldest days
	// are not all read) or short (under 24 covered hours: the often and
	// beyond parts are folded into their groups and there are no days).
	State      string `json:"state"`
	TotalScore int64  `json:"totalScore"`
	// CoveredHours are the UTC hours of the window that hold at least one
	// packet counted; the averages run over CoveredHours / 24 days.
	CoveredHours int `json:"coveredHours"`
	// ShortWindow: the time window itself is shorter than a day, so it can
	// never cover 24 hours.
	ShortWindow bool     `json:"shortWindow"`
	Keys        []string `json:"keys"`
	Totals      []int64  `json:"totals"`
	// Days are the days that hold packets, the newest airtimeGroupsMaxDays
	// of them, oldest first; DaysLeftOut counts the older ones left out.
	Days        []AirtimeGroupDay  `json:"days"`
	DaysLeftOut int                `json:"daysLeftOut"`
	Fetch       AirtimeFetchPairs  `json:"fetch"`
	Adverts     AirtimeAdvertNodes `json:"adverts"`
}

// AirtimeGroupDay is one UTC day. Partial: the window, or the packets the
// server holds, start or end within the day.
type AirtimeGroupDay struct {
	Date    string  `json:"date"`
	Partial bool    `json:"partial"`
	Total   int64   `json:"total"`
	Scores  []int64 `json:"scores"`
}

// AirtimeFetchPairs counts the pairs seen fetching; PerDay is the
// threshold for asking often.
type AirtimeFetchPairs struct {
	Pairs      int `json:"pairs"`
	OftenPairs int `json:"oftenPairs"`
	PerDay     int `json:"perDay"`
}

// AirtimeAdvertNodes counts the nodes that sent adverts that spread;
// PerDay is how many a UTC day count as within.
type AirtimeAdvertNodes struct {
	Nodes       int `json:"nodes"`
	NodesBeyond int `json:"nodesBeyond"`
	PerDay      int `json:"perDay"`
}

type airtimeGroupKey uint8

const (
	agFetchOften airtimeGroupKey = iota
	agFetch
	agAdvertsBeyond
	agAdverts
	agReadable
	agWardriving
	agUnknown
	agPaths
	agOther
	agKeyCount
)

var airtimeGroupKeys = [agKeyCount]string{"fetch_often", "fetch", "adverts_beyond", "adverts", "readable", "wardriving", "unknown", "paths", "other"}

// airtimeGroupOf is the group of a packet by kind alone: fetch, adverts,
// readable, unknown, paths or other. tx.PayloadType must be non-nil.
func airtimeGroupOf(tx *StoreTx) airtimeGroupKey {
	switch *tx.PayloadType {
	case PayloadREQ, PayloadRESPONSE, PayloadANON_REQ:
		return agFetch
	case PayloadADVERT:
		switch advertRouteClass(tx) {
		case relayAirtimeAdvertFlood, relayAirtimeAdvertMixed:
			return agAdverts
		}
		return agOther
	case PayloadGRP_TXT:
		return grpTxtAirtimeGroup(tx.DecodedJSON)
	case PayloadTXT_MSG, PayloadGRP_DATA:
		return agUnknown
	case PayloadPATH:
		return agPaths
	}
	return agOther
}

// grpTxtAirtimeGroup: readable, wardriving for #wardriving, unknown when the
// server could not read it, by grpTxtDecoded.readable. grpTxtGroupFast
// decides most stored rows without decoding them; anything it cannot
// decide is decoded in full.
func grpTxtAirtimeGroup(decodedJSON string) airtimeGroupKey {
	if decodedJSON == "" {
		return agUnknown
	}
	if g, ok := grpTxtGroupFast(decodedJSON); ok {
		return g
	}
	return grpTxtGroupDecoded(decodedJSON)
}

func grpTxtGroupDecoded(decodedJSON string) airtimeGroupKey {
	var d grpTxtDecoded
	if json.Unmarshal([]byte(decodedJSON), &d) != nil || !d.readable(d.channelHash()) {
		return agUnknown
	}
	if d.Channel == airtimeGroupsWardriving {
		return agWardriving
	}
	return agReadable
}

// jsonFlatString is the raw value of "key":"…" in compact JSON as Go's
// encoder writes it. A quote inside a string value is escaped, so the
// searched text can only be a key. ok is false when the key is absent, its
// value is not a plain string, or the value holds an escape.
func jsonFlatString(doc, key string) (string, bool) {
	i := strings.Index(doc, `"`+key+`":"`)
	if i < 0 || strings.Index(doc[i+1:], `"`+key+`":"`) >= 0 {
		return "", false // absent, or twice: let the decoder decide
	}
	v := doc[i+len(key)+4:]
	end := strings.IndexByte(v, '"')
	if end < 0 || strings.IndexByte(v[:end], '\\') >= 0 {
		return "", false
	}
	return v[:end], true
}

// grpTxtGroupFast decides a row with an explicit decryption status, which
// the ingestor writes on every row it stores: any status but "decrypted" is
// unreadable; "decrypted" is readable when the channel is named. ok is
// false for rows it leaves to the decoder (legacy rows without a status,
// escapes, other spellings); TestAirtimeGroups1966_GrpTxtFastPathAgrees
// holds it to grpTxtGroupDecoded.
func grpTxtGroupFast(doc string) (airtimeGroupKey, bool) {
	status, ok := jsonFlatString(doc, "decryptionStatus")
	if !ok || status == "" {
		return 0, false
	}
	if status != "decrypted" {
		return agUnknown, true
	}
	channel, ok := jsonFlatString(doc, "channel")
	switch {
	case !ok:
		return 0, false
	case channel == "":
		return agUnknown, true
	case channel == airtimeGroupsWardriving:
		return agWardriving, true
	}
	return agReadable, true
}

func unhexNibble(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

// hexByteAt is byte i of a hex string, without allocating.
func hexByteAt(s string, i int) (byte, bool) {
	if i < 0 || 2*i+1 >= len(s) {
		return 0, false
	}
	hi, ok1 := unhexNibble(s[2*i])
	lo, ok2 := unhexNibble(s[2*i+1])
	return hi<<4 | lo, ok1 && ok2
}

// framePayloadStart is the byte offset of the payload in a stored frame:
// after the header, the transport codes on transport routes and the path
// (decoder.go DecodePacket). ok is false for a frame that does not parse.
func framePayloadStart(rawHex string) (int, bool) {
	h, ok := hexByteAt(rawHex, 0)
	if !ok {
		return 0, false
	}
	off := 1
	if packetpath.IsTransportRoute(int(h & 0x03)) {
		off += 4
	}
	pb, ok := hexByteAt(rawHex, off)
	if !ok || !isValidPathLen(pb) {
		return 0, false
	}
	off += 1 + (int(pb>>6)+1)*int(pb&0x3F)
	return off, 2*off <= len(rawHex)
}

// fetchPair is the pair (asker byte << 8 | asked byte) of a REQ, RESPONSE
// or ANON_REQ, read from its frame.
func fetchPair(tx *StoreTx) (uint16, bool) {
	off, ok := framePayloadStart(tx.RawHex)
	if !ok {
		return 0, false
	}
	b0, ok0 := hexByteAt(tx.RawHex, off)
	b1, ok1 := hexByteAt(tx.RawHex, off+1)
	if !ok0 || !ok1 {
		return 0, false
	}
	asker, asked := b1, b0 // REQ: dest, src; ANON_REQ: dest, pubkey[0]
	if *tx.PayloadType == PayloadRESPONSE {
		asker, asked = b0, b1 // the answer goes from the asked to the asker
	}
	return uint16(asker)<<8 | uint16(asked), true
}

// advertNode is the first 8 bytes of the key in an ADVERT's frame, as one
// number.
func advertNode(tx *StoreTx) (uint64, bool) {
	off, ok := framePayloadStart(tx.RawHex)
	if !ok {
		return 0, false
	}
	var n uint64
	for i := 0; i < 8; i++ {
		b, ok := hexByteAt(tx.RawHex, off+i)
		if !ok {
			return 0, false
		}
		n = n<<8 | uint64(b)
	}
	return n, true
}

// agPairDay is a pair and a day index (-1 for no date) as one map key.
func agPairDay(pair uint16, day int32) uint64 { return uint64(pair)<<32 | uint64(uint32(day)) }

// agNodeDay is a node and a day index: a node's spreading adverts are
// counted per UTC day whatever order the store holds them in.
type agNodeDay struct {
	node uint64
	day  int32
}

// airtimeGroupsPass collects one walk. It is built before the store's read
// lock (startAirtimeGroupsPass); add runs under the lock; result runs after
// it is released.
type airtimeGroupsPass struct {
	cfg airtimeGroupsSettings
	// hidden is the store's transmission predicate (hiddenPredicateLocked),
	// set under the lock; nil when no stored transmission is hidden. It
	// only adds adverts the snapshot does not cover yet (fail closed).
	hidden *hiddenPredicate
	// hiddenBytes and hiddenNodes come from the hidden identities' keys:
	// their first byte, and their first 8 bytes.
	hiddenBytes [256]bool
	hiddenNodes map[uint64]struct{}
	totals      [agKeyCount]int64
	dates       []string
	dateIdx     map[string]int32
	days        [][agKeyCount]int64
	dayHours    []uint32 // per day index: bit h is set when hour h holds a packet
	curDate     string
	cur         int32
	pairDay     map[uint64]int64 // agPairDay → airtime
	pairReqs    *[1 << 16]int32  // REQs per pair; -1 marks a pair seen without a REQ
	dayAdverts  map[agNodeDay]int
	nodes       map[uint64]bool
	first, last string // the smallest and largest first_seen scored
}

// newAirtimeGroupsPass starts a pass. snap is the hidden snapshot (nil
// before the first build) and conf the config: the hidden identities are
// snap.pk plus the config's blacklists (hiddenConfigKeys), whether or not
// any of them has a transmission in the store. It takes no store lock.
func newAirtimeGroupsPass(cfg airtimeGroupsSettings, snap *hiddenIdentitySnapshot, conf *Config) *airtimeGroupsPass {
	p := &airtimeGroupsPass{
		cfg:         cfg,
		hiddenNodes: make(map[uint64]struct{}),
		dateIdx:     make(map[string]int32, 16),
		cur:         -1,
		pairDay:     make(map[uint64]int64),
		pairReqs:    new([1 << 16]int32),
		dayAdverts:  make(map[agNodeDay]int),
		nodes:       make(map[uint64]bool),
	}
	keys := make(map[string]struct{})
	if snap != nil {
		for k := range snap.pk {
			keys[k] = struct{}{}
		}
	}
	if conf != nil {
		hiddenConfigKeys(conf, keys)
	}
	for k := range keys {
		p.hideKey(k)
	}
	return p
}

// startAirtimeGroupsPass is newAirtimeGroupsPass for the store, called
// before s.mu is taken; nil when the groups are switched off.
func (s *PacketStore) startAirtimeGroupsPass(cfg airtimeGroupsSettings) *airtimeGroupsPass {
	if !cfg.enabled {
		return nil
	}
	return newAirtimeGroupsPass(cfg, s.hiddenSnap.Load(), s.config)
}

// hideKey marks a hidden key (lower-case hex): its first byte leaves the
// pair counts, its first 8 bytes the node counts.
func (p *airtimeGroupsPass) hideKey(k string) {
	b, ok := hexByteAt(k, 0)
	if !ok {
		return
	}
	p.hiddenBytes[b] = true
	var n uint64
	for i := 0; i < 8; i++ {
		b, ok := hexByteAt(k, i)
		if !ok {
			return // shorter than 8 bytes: in no node count's form
		}
		n = n<<8 | uint64(b)
	}
	p.hiddenNodes[n] = struct{}{}
}

// day is the index of the packet's UTC day, -1 when its first_seen has no
// date.
func (p *airtimeGroupsPass) day(firstSeen string) int32 {
	if len(firstSeen) < 10 || firstSeen[4] != '-' || firstSeen[7] != '-' {
		return -1
	}
	d := firstSeen[:10]
	if d == p.curDate {
		return p.cur
	}
	idx, ok := p.dateIdx[d]
	if !ok {
		idx = int32(len(p.dates))
		p.dates = append(p.dates, d)
		p.days = append(p.days, [agKeyCount]int64{})
		p.dayHours = append(p.dayHours, 0)
		p.dateIdx[d] = idx
	}
	p.curDate, p.cur = d, idx
	return idx
}

// agHour is the UTC hour of a first_seen whose date day() read, from the
// same string: "2006-01-02T15…" or "2006-01-02 15…".
func agHour(firstSeen string) (uint, bool) {
	if len(firstSeen) < 13 || (firstSeen[10] != 'T' && firstSeen[10] != ' ') {
		return 0, false
	}
	hi, lo := firstSeen[11]-'0', firstSeen[12]-'0'
	if hi > 9 || lo > 9 || hi*10+lo > 23 {
		return 0, false
	}
	return uint(hi*10 + lo), true
}

func (p *airtimeGroupsPass) put(g airtimeGroupKey, day int32, score int64) {
	p.totals[g] += score
	if day >= 0 {
		p.days[day][g] += score
	}
}

// add puts one scored packet into its group.
func (p *airtimeGroupsPass) add(tx *StoreTx, score int64) {
	fs := tx.FirstSeen
	if p.first == "" || fs < p.first {
		p.first = fs
	}
	if fs > p.last {
		p.last = fs
	}
	day := p.day(fs)
	if day >= 0 {
		if h, ok := agHour(fs); ok {
			p.dayHours[day] |= 1 << h
		}
	}
	g := airtimeGroupOf(tx)
	switch g {
	case agFetch:
		if pair, ok := fetchPair(tx); ok {
			n := &p.pairReqs[pair]
			if *n == 0 {
				*n = -1
			}
			if *tx.PayloadType == PayloadREQ {
				*n = max(*n, 0) + 1
			}
			p.pairDay[agPairDay(pair, day)] += score
			return
		}
	case agAdverts:
		if p.beyond(tx, day) {
			g = agAdvertsBeyond
		}
	}
	p.put(g, day, score)
}

// beyond counts a spreading advert for its node and day; true for the
// node's advertsPerDay+1st and later. A hidden node is never counted: a
// hidden key's, or one the transmission predicate hides that the snapshot
// does not cover yet, whose first byte then leaves the pair counts too.
func (p *airtimeGroupsPass) beyond(tx *StoreTx, day int32) bool {
	node, ok := advertNode(tx)
	if !ok {
		return false
	}
	if p.hiddenBytes[node>>56] {
		if _, hid := p.hiddenNodes[node]; hid {
			return false
		}
	}
	if p.hidden.hidesTx(tx) {
		p.hiddenBytes[node>>56] = true
		p.hiddenNodes[node] = struct{}{}
		return false
	}
	k := agNodeDay{node, day}
	n := p.dayAdverts[k] + 1
	p.dayAdverts[k] = n
	over := n > p.cfg.advertsPerDay
	if over || !p.nodes[node] {
		p.nodes[node] = over
	}
	return over
}

func agParse(ts string) (time.Time, bool) {
	t, err := parseAnyRFC3339(ts)
	return t.UTC(), err == nil
}

// span is the time the pass covers: from the window's start when the store
// holds packets that old (oldest is its first packet), else from the first
// packet scored; to the window's end, else now, and never before the last
// packet scored.
func (p *airtimeGroupsPass) span(window TimeWindow, oldest string, now time.Time) (start, end time.Time, ok bool) {
	first, ok1 := agParse(p.first)
	last, ok2 := agParse(p.last)
	if !ok1 || !ok2 {
		return time.Time{}, time.Time{}, false
	}
	start = first
	if since, ok := agParse(window.Since); ok && window.Since != "" {
		if o, ok := agParse(oldest); ok && !o.After(since) {
			start = since
		}
	}
	end = now.UTC()
	if until, ok := agParse(window.Until); ok && window.Until != "" {
		end = until
	}
	if end.Before(last) {
		end = last
	}
	return start, end, true
}

// coveredHours are the hours that hold a packet, over every day.
func (p *airtimeGroupsPass) coveredHours() int {
	n := 0
	for _, h := range p.dayHours {
		n += bits.OnesCount32(h)
	}
	return n
}

// shortWindow: the window is shorter than a day (All data never is).
func shortWindow(window TimeWindow, now time.Time) bool {
	since, ok := agParse(window.Since)
	if window.Since == "" || !ok {
		return false
	}
	end := now.UTC()
	if until, ok := agParse(window.Until); ok && window.Until != "" {
		end = until
	}
	return end.Sub(since) < 24*time.Hour
}

// result applies the thresholds and builds the answer. total is the walk's
// total_score; loaded is startupLoaded() read before the walk.
func (p *airtimeGroupsPass) result(window TimeWindow, oldest string, total int64, loaded bool, now time.Time) AirtimeGroups {
	out := AirtimeGroups{
		State:        "ok",
		TotalScore:   total,
		CoveredHours: p.coveredHours(),
		ShortWindow:  shortWindow(window, now),
		Keys:         airtimeGroupKeys[:],
		Fetch:        AirtimeFetchPairs{PerDay: p.cfg.askOftenPerDay},
		Adverts:      AirtimeAdvertNodes{PerDay: p.cfg.advertsPerDay},
	}
	short := out.CoveredHours < airtimeGroupsShortHours

	// Often: reqs / (coveredHours / 24) >= perDay, in whole numbers.
	hours := int64(out.CoveredHours)
	var often [1 << 16]bool
	for pair, reqs := range p.pairReqs {
		if reqs == 0 || p.hiddenBytes[pair>>8] || p.hiddenBytes[pair&0xFF] {
			continue
		}
		out.Fetch.Pairs++
		if !short && int64(max(reqs, 0))*24 >= int64(p.cfg.askOftenPerDay)*hours {
			often[pair] = true
			out.Fetch.OftenPairs++
		}
	}
	for k, score := range p.pairDay {
		g := agFetch
		if often[uint16(k>>32)] {
			g = agFetchOften
		}
		p.put(g, int32(uint32(k)), score)
	}
	for k, over := range p.nodes {
		if _, hid := p.hiddenNodes[k]; hid {
			// Hidden after its adverts were counted (fail closed above).
			delete(p.nodes, k)
			continue
		}
		if over {
			out.Adverts.NodesBeyond++
		}
	}
	out.Adverts.Nodes = len(p.nodes)
	if short {
		p.totals[agAdverts] += p.totals[agAdvertsBeyond]
		p.totals[agAdvertsBeyond] = 0
		out.Adverts.NodesBeyond = 0
	}
	out.Totals = append([]int64(nil), p.totals[:]...)
	if !short {
		start, end, _ := p.span(window, oldest, now)
		out.Days, out.DaysLeftOut = p.dayList(start, end)
	}
	switch {
	case !loaded:
		out.State = "counting"
	case short:
		out.State = "short"
	}
	return out
}

// dayList is the days that hold packets, oldest first, at most the newest
// airtimeGroupsMaxDays; left is how many older ones are left out. A day is
// partial when the span [start, end) does not cover all of it.
func (p *airtimeGroupsPass) dayList(start, end time.Time) (out []AirtimeGroupDay, left int) {
	dates := append([]string(nil), p.dates...)
	sort.Strings(dates)
	if n := len(dates) - airtimeGroupsMaxDays; n > 0 {
		left, dates = n, dates[n:]
	}
	out = make([]AirtimeGroupDay, 0, len(dates))
	for _, date := range dates {
		idx := p.dateIdx[date]
		day := AirtimeGroupDay{Date: date, Scores: append([]int64(nil), p.days[idx][:]...)}
		if d, err := time.Parse("2006-01-02", date); err == nil {
			day.Partial = d.Before(start) || d.Add(24*time.Hour).After(end)
		}
		for _, v := range p.days[idx] {
			day.Total += v
		}
		out = append(out, day)
	}
	return out, left
}
