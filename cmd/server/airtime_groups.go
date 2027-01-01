package main

import (
	"encoding/json"
	"log"
	"math/bits"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/lora"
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
// count. Pairs are counted whoever holds their bytes: a pair is two bytes,
// never a name, and the senders and receivers list the same pairs, so no
// difference between two figures of one answer depends on whether a byte
// belongs to a hidden identity (#1977, PR#1990 review F1; the Requests tab
// counts its prefixes the same way). The hidden keys are the identities
// themselves (the hidden snapshot's keys and the config's blacklists),
// never the transmission predicate, which is nil while no hidden identity
// has an ADVERT or ANON_REQ in the store (#1975 review F1). A sender the
// predicate hides that the snapshot does not cover yet (an advert of any
// route with a new hidden name) is hidden in the whole answer, its adverts
// counted earlier in the same pass included (#1975 review R1).
//
// #1977: fetching is also split by route (fetchFlood), to the whole mesh or
// along a known route, in the same add: a route_mask test or one header
// nibble, and three adds into a two-entry array. The senders and receivers
// by airtime are summed from the pairs after the lock (askers), O(pairs).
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
// Cost: no map in the per-packet path but one lookup per spreading advert
// (its node's running number). Per scored packet: a type switch, its UTC
// day's small index (looked up only when the date changes from the last
// packet's), one bit for its hour; for fetching two to four header bytes
// read from the stored hex through a lookup table, the pair's running
// number from a 65,536-entry array and two adds into flat slices; for a
// spreading advert its 8 key bytes and one count in its day's slice; for
// GRP_TXT one search in its stored JSON and one pass over the rest of it
// (BenchmarkRelayAirtimeShareGroups7d1966). The walk starts reading those
// bytes before its own lookups, agTouchAhead packets at a time (touch,
// touchAhead).
//
// Memory, bounded: a 256 KiB array (pair to number), per pair 14 bytes
// (pair, REQs, airtime) plus 8 bytes for each of the newest
// airtimeGroupsMaxDays days that hold packets (older days need only the
// totals); per node about 17 bytes plus 4 bytes per day with packets. With
// 65,536 pairs, 2,000 nodes and 90 days that is at most 0.3 MB + 0.9 MB +
// 31 x 0.5 MB = 17 MB for the pairs (every byte pair fetching on every day,
// which no mesh does) and 2,000 x 90 x 4 B = 0.72 MB for the nodes; the
// week of BenchmarkRelayAirtimeShareGroups7d1966 (311 pairs, 1,600 nodes)
// adds about 0.6 MB to a pass, the 256 KiB array included. A day's slice is
// made on its first use and grows by doubling to the highest running number
// seen that day. A pass with a transmission predicate (only while the
// hidden snapshot does not cover every packet) also keeps 8 bytes per node
// and day for the airtime counted beyond (dayBeyond), up to the highest
// node beyond that day: at most 2,000 x 90 x 8 B = 1.4 MB. The hours of
// the day (#1977) keep 24 x 5 x 8 B = 960 B per day with packets, so days
// apart can be left out after the walk: 90 days are 86 KB. The pass and
// its hidden keys are built before the read lock; the thresholds, the days
// apart and the day list are applied after it is released.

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
	// airtimeGroupsApartPct: a stretch of days apart from the newest one
	// whose days together hold under this share (%) of the busiest day's
	// airtime is apart (agApartDays): days a few packets with old times
	// make, not data the server holds (#1977).
	airtimeGroupsApartPct = 1
	// airtimeGroupsAheadGrace: a UTC day that starts more than this after
	// the server's clock is ahead (agApartDays), and apart: a packet dated
	// tomorrow comes from a clock that is off, not from data the server
	// holds (#1992 review F4). The ingestor keeps times up to 14 hours ahead
	// (resolveRxTime), so without the rule such a packet adds a day to its
	// hour. The grace is the ingestor's own tolerance for an observer's
	// clock (naiveTolerance, 15 minutes): from 23:45 UTC the next day's
	// first packets are real packets around midnight, and stay.
	airtimeGroupsAheadGrace = 15 * time.Minute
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
	// askers: the request statistics are on (repeaterRequestStats.enabled),
	// so the answer lists the first bytes that ask and are asked, as the
	// Requests tab does; off, it lists none (#1977, PR#1990 review F4).
	askers bool
}

// resolveAirtimeGroupsConfig returns the effective settings. Unset values
// take the defaults silently; a value out of 1..1440 takes the default and
// warn (when not nil) logs it.
func resolveAirtimeGroupsConfig(c *Config, warn func(string, ...interface{})) airtimeGroupsSettings {
	out := airtimeGroupsSettings{enabled: true, askOftenPerDay: airtimeGroupsAskOftenDefault, advertsPerDay: airtimeGroupsAdvertsDefault,
		askers: c.repeaterRequestStatsConfig().Enabled}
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
	ShortWindow bool `json:"shortWindow"`
	// ShortSpan, only in a short answer: the time counted (span) is under a
	// day, so waiting adds hours. False when that time is longer but its
	// packets fall in fewer than 24 hours (#1975 review P2).
	ShortSpan bool     `json:"shortSpan"`
	Keys      []string `json:"keys"`
	Totals    []int64  `json:"totals"`
	// Days are the days that hold packets, the newest airtimeGroupsMaxDays
	// of them, oldest first; DaysLeftOut counts the older ones left out.
	Days        []AirtimeGroupDay `json:"days"`
	DaysLeftOut int               `json:"daysLeftOut"`
	// ApartPct is airtimeGroupsApartPct, for the page's words on days
	// apart (AirtimeGroupDay.Apart).
	ApartPct int                `json:"apartPct"`
	Fetch    AirtimeFetchPairs  `json:"fetch"`
	Adverts  AirtimeAdvertNodes `json:"adverts"`
	// Costs: what one message costs, by kind and scope (#1977,
	// airtime_costs.go).
	Costs *AirtimeCosts `json:"costs"`
	// Hours: the airtime per UTC hour of the day and main group (#1977).
	Hours *AirtimeHours `json:"hours"`
}

// AirtimeHours is the airtime per UTC hour of the day (#1977). Scores[h]
// are nanoseconds in Keys order, the main groups of the tiles: fetch
// (fetch_often and fetch), adverts (adverts_beyond and adverts), readable,
// unknown and rest (wardriving, paths and other). Days[h] counts the UTC
// days that hold a scored packet in hour h, so Scores[h][k] / Days[h] is
// the group's airtime in that hour on a day with data. Days apart
// (agApartDays) are in neither: a stray packet would add a day to its hour
// and make it read too low. Nor is an hour the span covers only in part
// (#1992 review F7). A packet whose first_seen has no readable date and
// hour is in no hour.
type AirtimeHours struct {
	Keys   []string  `json:"keys"`
	Scores [][]int64 `json:"scores"`
	Days   []int     `json:"days"`
}

// agHourKeys are AirtimeHours' keys; agHourGroup maps a group to one.
var agHourKeys = []string{"fetch", "adverts", "readable", "unknown", "rest"}
var agHourGroup = [agKeyCount]uint8{agFetchOften: 0, agFetch: 0, agAdvertsBeyond: 1, agAdverts: 1, agReadable: 2, agWardriving: 4, agUnknown: 3, agPaths: 4, agOther: 4}

// AirtimeGroupDay is one UTC day. Partial: the window, or the packets the
// server holds, start or end within the day.
type AirtimeGroupDay struct {
	Date    string  `json:"date"`
	Partial bool    `json:"partial"`
	Total   int64   `json:"total"`
	Scores  []int64 `json:"scores"`
	// Apart: a stray day by agApartDays (#1977). The days chart, the
	// period of What does a message cost? and the hours leave it out; its
	// airtime stays in the totals.
	Apart bool `json:"apart"`
	// Ahead: apart because it is after today by the server's clock
	// (airtimeGroupsAheadGrace, #1992 review F4).
	Ahead bool `json:"ahead"`
}

// AirtimeFetchPairs counts the pairs seen fetching; PerDay is the
// threshold for asking often.
type AirtimeFetchPairs struct {
	Pairs      int `json:"pairs"`
	OftenPairs int `json:"oftenPairs"`
	PerDay     int `json:"perDay"`
	// #1977: fetching by how it was sent, to the whole mesh (Flood) or
	// along a known route (Direct). The two hold every fetching packet:
	// their packets add up to the REQ, RESPONSE and ANON_REQ counted, their
	// scores to fetch_often + fetch.
	Flood  AirtimeRoutePart `json:"flood"`
	Direct AirtimeRoutePart `json:"direct"`
	// #1977: the first bytes that ask (Senders) and are asked (Receivers)
	// with the most airtime, at most airtimeAskersMax of each, by the
	// groups' rule: a pair's requests, the answers to them and its logins.
	// Only bytes with requests, as the Requests tab lists them; empty when
	// the request statistics are switched off.
	Senders   []AirtimeAsker `json:"senders"`
	Receivers []AirtimeAsker `json:"receivers"`
}

// AirtimeRoutePart is one way of sending fetching packets. ToANs is the
// time on air of one transmission of the part's average frame, so a page
// can estimate what a packet costs over repeaters it did not see.
type AirtimeRoutePart struct {
	Packets int   `json:"packets"`
	Score   int64 `json:"score"`
	ToANs   int64 `json:"toaNs"`
}

// AirtimeAsker is one first byte of a key: its REQs and the airtime of
// every fetching packet of its pairs, in the time window.
type AirtimeAsker struct {
	Prefix   string `json:"prefix"`
	Requests int    `json:"requests"`
	Score    int64  `json:"score"`
}

// airtimeAskersMax is how many senders and receivers the answer lists.
const airtimeAskersMax = 10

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

const (
	agStatusKey  = `"decryptionStatus":"`
	agChannelKey = `"channel":"`
)

// jsonFlatValue is the raw string value that starts at v (just after a
// key's opening quote), and the text after it from its closing quote on.
// ok is false when it does not end or holds an escape.
func jsonFlatValue(v string) (val, rest string, ok bool) {
	end := strings.IndexByte(v, '"')
	if end < 0 || strings.IndexByte(v[:end], '\\') >= 0 {
		return "", "", false
	}
	return v[:end], v[end:], true
}

// grpTxtGroupFast decides a row with an explicit decryption status, which
// the ingestor writes on every row it stores (its struct puts
// decryptionStatus, then channel, then text): any status but "decrypted"
// is unreadable; "decrypted" is readable when the channel is named. It
// reads compact JSON as Go's encoder writes it, where a quote inside a
// string value is escaped, so the searched text can only be a key. Like the
// decoder it takes a key's last value: the channel is the last one after
// the status, read in one pass over the rest of the row (#1975 F12). ok is
// false for any row it leaves to the decoder: no status or an empty one,
// the status twice, no channel after it, escapes, other spellings.
// TestAirtimeGroups1966_GrpTxtFastPathAgrees holds it to grpTxtGroupDecoded.
func grpTxtGroupFast(doc string) (airtimeGroupKey, bool) {
	i := strings.Index(doc, agStatusKey)
	if i < 0 {
		return 0, false
	}
	status, rest, ok := jsonFlatValue(doc[i+len(agStatusKey):])
	if !ok || status == "" {
		return 0, false
	}
	channel, haveChannel := "", false
	for k := strings.IndexByte(rest[1:], '"'); k >= 0; k = strings.IndexByte(rest[1:], '"') {
		rest = rest[1+k:] // at a quote
		switch {
		case strings.HasPrefix(rest, agStatusKey):
			return 0, false // the status twice: the decoder takes the last
		case strings.HasPrefix(rest, agChannelKey):
			channel, rest, ok = jsonFlatValue(rest[len(agChannelKey):])
			if !ok {
				return 0, false
			}
			haveChannel = true
		}
	}
	switch {
	case status != "decrypted":
		return agUnknown, true
	case !haveChannel:
		return 0, false
	case channel == "":
		return agUnknown, true
	case channel == airtimeGroupsWardriving:
		return agWardriving, true
	}
	return agReadable, true
}

// hexNibble is the value of a hex digit, 0xff for any other byte.
var hexNibble = func() (t [256]uint8) {
	for i := range t {
		t[i] = 0xff
	}
	for c := '0'; c <= '9'; c++ {
		t[c] = uint8(c - '0')
	}
	for c := 'a'; c <= 'f'; c++ {
		t[c] = uint8(c-'a') + 10
		t[c-'a'+'A'] = uint8(c-'a') + 10
	}
	return t
}()

// hexByteAt is byte i of a hex string, without allocating.
func hexByteAt(s string, i int) (byte, bool) {
	if i < 0 || 2*i+1 >= len(s) {
		return 0, false
	}
	hi, lo := hexNibble[s[2*i]], hexNibble[s[2*i+1]]
	return hi<<4 | lo, hi|lo < 16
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

// frameNode is the first 8 bytes of a key that starts at byte at of the
// payload, as one number: at 0 in an ADVERT, at 1 (after the dest byte) in
// an ANON_REQ.
func frameNode(tx *StoreTx, at int) (uint64, bool) {
	off, ok := framePayloadStart(tx.RawHex)
	off += at
	if !ok || 2*(off+8) > len(tx.RawHex) {
		return 0, false
	}
	h := tx.RawHex[2*off : 2*off+16]
	var n uint64
	var bad uint8
	for i := 0; i < 16; i++ {
		v := hexNibble[h[i]]
		bad |= v
		n = n<<4 | uint64(v&0x0f)
	}
	return n, bad < 16
}

// airtimeGroupsPass collects one walk. It is built before the store's read
// lock (startAirtimeGroupsPass); add runs under the lock; result runs after
// it is released.
type airtimeGroupsPass struct {
	cfg airtimeGroupsSettings
	// hidden is the store's transmission predicate (hiddenPredicateLocked),
	// set under the lock before the first add; nil when no stored
	// transmission is hidden. It only adds senders the snapshot does not
	// cover yet (fail closed, hideSender).
	hidden *hiddenPredicate
	// hiddenBytes and hiddenNodes come from the hidden identities' keys:
	// their first byte, and their first 8 bytes.
	hiddenBytes [256]bool
	hiddenNodes map[uint64]struct{}
	totals      [agKeyCount]int64

	// Days: a small index per UTC day, in order of first sight.
	dates    []string
	dateIdx  map[string]int32 // read only when the date changes
	days     [][agKeyCount]int64
	dayHours []uint32 // per day: bit h is set when hour h holds a packet
	curDate  string
	cur      int32
	// keep: the newest airtimeGroupsMaxDays days so far, whose per-pair
	// airtime is kept (dayPairs); kept[day] says whether a day is one.
	keep []int32
	kept []bool

	// Pairs: a running number per pair on first sight.
	pairNum  *[1 << 16]int32 // pair → number + 1; 0 for a pair not seen
	pairOf   []uint16        // number → pair
	pairReqs []int32         // number → REQs
	pairSum  []int64         // number → airtime over the whole window
	dayPairs [][]int64       // day → number → airtime; nil for a day not kept

	// Nodes that sent spreading adverts: a running number per node.
	nodeNum   map[uint64]int32
	nodeOf    []uint64  // number → node
	nodeOver  []bool    // number → beyond advertsPerDay on some day
	dayNodes  [][]int32 // day → number → spreading adverts that day
	noDayNode []int32   // the same for packets whose first_seen has no date
	// With a predicate only: day → number → airtime counted beyond, so a
	// node hidden later in the pass can be moved back (unBeyond).
	dayBeyond   [][]int64
	noDayBeyond []int64

	// #1977: fetching by route, 0 flood and 1 direct (fetchFlood).
	route [2]agRouteSum
	// preset is the walk's, for the route parts' time on air.
	preset lora.Preset
	// costs: what one message costs (#1977, airtime_costs.go).
	costs costsPass
	// dayHourSums: day → airtime per UTC hour and main group (#1977), so
	// days apart can be left out of the hours after the walk.
	dayHourSums [][24][5]int64
	// dayTotals: day → the airtime of every scored packet that day, the
	// size of a day for the days apart (#1992 review F5): fetching by a
	// pair reaches p.days only on kept days, and a packet without a
	// readable hour is in no hour sum.
	dayTotals []int64

	first, last string // the smallest and largest first_seen scored
	sink        byte   // touch's reads
}

// agRouteSum sums one route's fetching packets.
type agRouteSum struct {
	packets      int
	score, bytes int64
}

// fetchFlood: a fetching packet sent to the whole mesh (routes 0 and 1),
// not along a known route (2 and 3). Every route observed for its hash
// decides when known (route_mask, #89): seen both ways counts as flood, as
// the request statistics count it. Otherwise the stored frame's header,
// then the stored route type; a packet with neither counts as flood.
func fetchFlood(tx *StoreTx) bool {
	if m := int64(tx.routeMask); tx.routeMaskKnown && m&packetpath.RouteMaskAll != 0 {
		return m&packetpath.RouteMaskFlood != 0
	}
	if len(tx.RawHex) >= 2 {
		if v := hexNibble[tx.RawHex[1]]; v < 16 {
			return v&3 < RouteDirect
		}
	}
	return tx.RouteType == nil || *tx.RouteType == RouteFlood || *tx.RouteType == RouteTransportFlood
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
		pairNum:     new([1 << 16]int32),
		nodeNum:     make(map[uint64]int32, 256),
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
	p.costs.init(conf)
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

// hideKey marks a hidden key (lower-case hex): its first 8 bytes leave the
// node counts (hiddenBytes is the quick test before the node lookup).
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
// date. The index is looked up only when the date differs from the last
// packet's.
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
		idx = p.newDay(d)
	}
	p.curDate, p.cur = d, idx
	return idx
}

// newDay adds a UTC day and decides whether its per-pair airtime is kept:
// it is while it is one of the newest airtimeGroupsMaxDays days so far.
// Days come rarely, so the scan of at most that many is cheap.
func (p *airtimeGroupsPass) newDay(d string) int32 {
	idx := int32(len(p.dates))
	p.dates = append(p.dates, d)
	p.days = append(p.days, [agKeyCount]int64{})
	p.dayHours = append(p.dayHours, 0)
	p.dayHourSums = append(p.dayHourSums, [24][5]int64{})
	p.dayTotals = append(p.dayTotals, 0)
	p.dayNodes = append(p.dayNodes, nil)
	p.dayBeyond = append(p.dayBeyond, nil)
	p.dayPairs = append(p.dayPairs, nil)
	p.kept = append(p.kept, false)
	p.dateIdx[d] = idx
	if len(p.keep) < airtimeGroupsMaxDays {
		p.keep = append(p.keep, idx)
		p.kept[idx] = true
		return idx
	}
	oldest := 0
	for i, k := range p.keep {
		if p.dates[k] < p.dates[p.keep[oldest]] {
			oldest = i
		}
	}
	if old := p.keep[oldest]; d > p.dates[old] {
		p.kept[old], p.dayPairs[old] = false, nil // its totals are in pairSum
		p.keep[oldest] = idx
		p.kept[idx] = true
	}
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

// grow returns s long enough to index n, grown by doubling.
func grow[T int32 | int64](s []T, n int) []T {
	if n < len(s) {
		return s
	}
	t := make([]T, max(2*len(s), n+1, 16))
	copy(t, s)
	return t
}

func (p *airtimeGroupsPass) put(g airtimeGroupKey, day int32, score int64) {
	p.totals[g] += score
	if day >= 0 {
		p.days[day][g] += score
	}
}

// touch reads the first byte add will read of tx: its frame for fetching,
// adverts and TXT_MSG (whether a private message went by flood, #1977),
// its stored JSON and its frame for GRP_TXT (a readable message's scope,
// #1977). The walk calls it ahead of add (touchAhead), so the memory
// reads, which cost more than the work, run under other work instead of
// stalling add (#1975 F12; #1992 review F1). sink keeps the reads.
func (p *airtimeGroupsPass) touch(tx *StoreTx) {
	switch *tx.PayloadType {
	case PayloadREQ, PayloadRESPONSE, PayloadANON_REQ, PayloadADVERT, PayloadTXT_MSG:
		if tx.RawHex != "" {
			p.sink ^= tx.RawHex[0]
		}
	case PayloadGRP_TXT:
		if tx.DecodedJSON != "" {
			p.sink ^= tx.DecodedJSON[0]
		}
		if tx.RawHex != "" {
			p.sink ^= tx.RawHex[0]
		}
	}
}

// agTouchAhead is how many packets touchAhead reads ahead of the walk.
const agTouchAhead = 16

// touchAhead touches the next packets of the walk (touch) one after
// another, with no work between them, so their memory reads are under way
// together rather than one per packet; a packet outside the window is read
// for nothing. The walk calls it every agTouchAhead packets.
//
// Kept on purpose: on x86 it pays, and the servers are x86. On an Apple M4
// it costs about 3 % and helps nothing, so a run there looks slower with it.
func (p *airtimeGroupsPass) touchAhead(txs []*StoreTx) {
	for _, tx := range txs {
		if tx != nil && tx.PayloadType != nil {
			p.touch(tx)
		}
	}
}

// add puts one scored packet into its group; relays are its repeaters
// (distinctRelayCount), for what one message costs.
func (p *airtimeGroupsPass) add(tx *StoreTx, score int64, relays int) {
	fs := tx.FirstSeen
	if fs != "" && (p.first == "" || fs < p.first) { // "" is no time (#1975 P6)
		p.first = fs
	}
	if fs > p.last {
		p.last = fs
	}
	day := p.day(fs)
	g := airtimeGroupOf(tx)
	if day >= 0 {
		p.dayTotals[day] += score
		if h, ok := agHour(fs); ok {
			p.dayHours[day] |= 1 << h
			p.dayHourSums[day][h][agHourGroup[g]] += score
		}
	}
	if p.hidden != nil {
		p.hideSender(tx)
	}
	switch g {
	case agFetch:
		r := &p.route[1]
		if fetchFlood(tx) {
			r = &p.route[0]
			p.costs.fetchFlood.add(relays, score)
		}
		r.packets++
		r.score += score
		r.bytes += int64(len(tx.RawHex) >> 1)
		if pair, ok := fetchPair(tx); ok {
			p.addPair(pair, *tx.PayloadType == PayloadREQ, day, score)
			return
		}
	case agAdverts:
		p.costs.advert.add(relays, score)
		if num, over := p.beyond(tx, day); over {
			g = agAdvertsBeyond
			if p.hidden != nil {
				p.noteBeyond(num, day, score)
			}
		}
	case agReadable:
		p.costs.channel(tx, relays, score)
	case agUnknown:
		if *tx.PayloadType == PayloadTXT_MSG && len(tx.RawHex) >= 2 && hexNibble[tx.RawHex[1]]&3 < RouteDirect {
			p.costs.private.add(relays, score)
		}
	}
	p.put(g, day, score)
}

// hideSender: an ADVERT (any route, zero-hop too) or ANON_REQ the
// transmission predicate hides marks its sender's first byte and node, so
// a sender hidden after the snapshot was built (a new hidden name, a key
// blacklisted while the pass runs) leaves the node counts at once (#1975
// review R1). The snapshot's own senders are marked already.
func (p *airtimeGroupsPass) hideSender(tx *StoreTx) {
	at := 0
	switch *tx.PayloadType {
	case PayloadADVERT:
	case PayloadANON_REQ:
		at = 1 // the dest byte, then the sender's key
	default:
		return
	}
	if !p.hidden.hidesTx(tx) {
		return
	}
	if node, ok := frameNode(tx, at); ok {
		p.hiddenBytes[node>>56] = true
		p.hiddenNodes[node] = struct{}{}
	}
}

// noteBeyond records a spreading advert counted beyond for its node and
// day. Only a pass with a predicate can hide a node after its adverts were
// counted, so only that pass records them.
func (p *airtimeGroupsPass) noteBeyond(num int32, day int32, score int64) {
	if day >= 0 {
		sums := grow(p.dayBeyond[day], int(num))
		sums[num] += score
		p.dayBeyond[day] = sums
		return
	}
	p.noDayBeyond = grow(p.noDayBeyond, int(num))
	p.noDayBeyond[num] += score
}

// unBeyond moves the airtime a node had counted beyond back to adverts:
// the node was hidden later in the pass, and a hidden node is never
// beyond.
func (p *airtimeGroupsPass) unBeyond(num int) {
	move := func(v int64) {
		p.totals[agAdvertsBeyond] -= v
		p.totals[agAdverts] += v
	}
	for day, sums := range p.dayBeyond {
		if num < len(sums) && sums[num] != 0 {
			move(sums[num])
			p.days[day][agAdvertsBeyond] -= sums[num]
			p.days[day][agAdverts] += sums[num]
		}
	}
	if num < len(p.noDayBeyond) {
		move(p.noDayBeyond[num])
	}
}

// addPair counts one fetching packet for its pair: its airtime over the
// window and, on a kept day, that day's; a REQ toward how often it asks.
func (p *airtimeGroupsPass) addPair(pair uint16, req bool, day int32, score int64) {
	num := p.pairNum[pair] - 1
	if num < 0 {
		num = int32(len(p.pairOf))
		p.pairNum[pair] = num + 1
		p.pairOf = append(p.pairOf, pair)
		p.pairReqs = append(p.pairReqs, 0)
		p.pairSum = append(p.pairSum, 0)
	}
	if req {
		p.pairReqs[num]++
	}
	p.pairSum[num] += score
	if day >= 0 && p.kept[day] {
		sums := grow(p.dayPairs[day], int(num))
		sums[num] += score
		p.dayPairs[day] = sums
	}
}

// beyond counts a spreading advert for its node and day; over is true for
// the node's advertsPerDay+1st and later, num is the node's number. A
// hidden node is never counted (hideSender has marked this advert's own
// sender already).
func (p *airtimeGroupsPass) beyond(tx *StoreTx, day int32) (num int32, over bool) {
	node, ok := frameNode(tx, 0)
	if !ok {
		return 0, false
	}
	if p.hiddenBytes[node>>56] {
		if _, hid := p.hiddenNodes[node]; hid {
			return 0, false
		}
	}
	num, ok = p.nodeNum[node]
	if !ok {
		num = int32(len(p.nodeOf))
		p.nodeNum[node] = num
		p.nodeOf = append(p.nodeOf, node)
		p.nodeOver = append(p.nodeOver, false)
	}
	var counts []int32
	if day >= 0 {
		counts = grow(p.dayNodes[day], int(num))
		p.dayNodes[day] = counts
	} else {
		counts = grow(p.noDayNode, int(num))
		p.noDayNode = counts
	}
	counts[num]++ // a count of stored packets: int32 does not wrap (#1975 T1)
	over = int(counts[num]) > p.cfg.advertsPerDay
	if over {
		p.nodeOver[num] = true
	}
	return num, over
}

func agParse(ts string) (time.Time, bool) {
	t, err := parseAnyRFC3339(ts)
	return t.UTC(), err == nil
}

// span is the time the pass covers: from the window's start when the store
// holds packets that old (oldest is its first packet), else from the first
// packet scored; to the window's end, else now, and never before the last
// packet scored up to airtimeGroupsAheadGrace after now (a packet further
// ahead is on a day apart, #1992 review F4).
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
	// A last packet further ahead of the clock than the grace is not data
	// the server holds yet (#1992 review F4): it does not move the end.
	if !last.After(now.UTC().Add(airtimeGroupsAheadGrace)) && end.Before(last) {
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
	often := make([]bool, len(p.pairOf))
	for num := range p.pairOf {
		out.Fetch.Pairs++
		if !short && int64(p.pairReqs[num])*24 >= int64(p.cfg.askOftenPerDay)*hours {
			often[num] = true
			out.Fetch.OftenPairs++
		}
	}
	split := func(num int) airtimeGroupKey {
		if often[num] {
			return agFetchOften
		}
		return agFetch
	}
	for num, sum := range p.pairSum {
		p.totals[split(num)] += sum
	}
	for _, day := range p.keep {
		sums := p.dayPairs[day]
		for num, sum := range sums[:min(len(sums), len(often))] { // past it: slack from doubling, all zero
			p.days[day][split(num)] += sum
		}
	}
	for num, node := range p.nodeOf {
		if len(p.hiddenNodes) > 0 {
			if _, hid := p.hiddenNodes[node]; hid {
				p.unBeyond(num) // hidden after its adverts were counted
				continue
			}
		}
		out.Adverts.Nodes++
		if p.nodeOver[num] {
			out.Adverts.NodesBeyond++
		}
	}
	if short {
		p.totals[agAdverts] += p.totals[agAdvertsBeyond]
		p.totals[agAdvertsBeyond] = 0
		out.Adverts.NodesBeyond = 0
	}
	out.Fetch.Flood, out.Fetch.Direct = p.routePart(0), p.routePart(1)
	if p.cfg.askers {
		out.Fetch.Senders, out.Fetch.Receivers = p.askers()
	} else {
		out.Fetch.Senders, out.Fetch.Receivers = []AirtimeAsker{}, []AirtimeAsker{}
	}
	out.Costs = p.costs.result(out.Fetch.Direct, p.preset)
	apart, ahead := agApartDays(p.dates, p.dayTotals, airtimeGroupsApartPct, now.UTC().Add(airtimeGroupsAheadGrace))
	start, end, spanOK := p.span(window, oldest, now)
	out.Hours = p.hoursResult(apart, start, end, spanOK)
	out.ApartPct = airtimeGroupsApartPct
	out.Totals = append([]int64(nil), p.totals[:]...)
	if short {
		out.ShortSpan = spanOK && end.Sub(start) < 24*time.Hour
	} else {
		out.Days, out.DaysLeftOut = p.dayList(start, end, apart, ahead)
	}
	switch {
	case !loaded:
		out.State = "counting"
	case short:
		out.State = "short"
	}
	return out
}

// routePart is route r's packets and airtime, and the time on air of its
// average frame (rounded to whole bytes).
func (p *airtimeGroupsPass) routePart(r int) AirtimeRoutePart {
	sum := p.route[r]
	out := AirtimeRoutePart{Packets: sum.packets, Score: sum.score}
	if sum.packets > 0 {
		n := int64(sum.packets)
		out.ToANs = int64(lora.TimeOnAir(int((sum.bytes+n/2)/n), p.preset))
	}
	return out
}

// askers sums the pairs by the byte that asks and by the byte asked, after
// the walk: two 256-entry arrays each, O(pairs). Bytes are listed as the
// request statistics list them: only a byte with requests (one that only
// logs in or only answers is in no row, PR#1990 review F2), and a byte
// shared with a hidden identity included: a row is a byte, never a name,
// and leaving it out would mark the byte. Pairs whose frame could not be
// read are in no row.
func (p *airtimeGroupsPass) askers() (senders, receivers []AirtimeAsker) {
	var reqs [2][256]int
	var score [2][256]int64
	for num, pair := range p.pairOf {
		for side, b := range [2]byte{byte(pair >> 8), byte(pair)} {
			reqs[side][b] += int(p.pairReqs[num])
			score[side][b] += p.pairSum[num]
		}
	}
	top := func(side int) []AirtimeAsker {
		out := make([]AirtimeAsker, 0, 16)
		for b := 0; b < 256; b++ {
			if reqs[side][b] > 0 {
				out = append(out, AirtimeAsker{Prefix: hexPrefixByte(byte(b)), Requests: reqs[side][b], Score: score[side][b]})
			}
		}
		sort.Slice(out, func(i, j int) bool {
			a, c := out[i], out[j]
			if a.Score != c.Score {
				return a.Score > c.Score
			}
			if a.Requests != c.Requests {
				return a.Requests > c.Requests
			}
			return a.Prefix < c.Prefix
		})
		return out[:min(len(out), airtimeAskersMax)]
	}
	return top(0), top(1)
}

// hexPrefixByte is a byte as two lower-case hex digits.
func hexPrefixByte(b byte) string {
	const digits = "0123456789abcdef"
	return string([]byte{digits[b>>4], digits[b&15]})
}

// dayList is the days that hold packets, oldest first, at most the newest
// airtimeGroupsMaxDays; left is how many older ones are left out. A day is
// partial when the span [start, end) does not cover all of it; apart[idx]
// and ahead[idx] mark the days apart and those of them ahead of the clock.
func (p *airtimeGroupsPass) dayList(start, end time.Time, apart, ahead []bool) (out []AirtimeGroupDay, left int) {
	dates := append([]string(nil), p.dates...)
	sort.Strings(dates)
	if n := len(dates) - airtimeGroupsMaxDays; n > 0 {
		left, dates = n, dates[n:]
	}
	out = make([]AirtimeGroupDay, 0, len(dates))
	for _, date := range dates {
		idx := p.dateIdx[date]
		day := AirtimeGroupDay{Date: date, Scores: append([]int64(nil), p.days[idx][:]...), Apart: apart[idx], Ahead: ahead[idx]}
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

// hoursResult is the hours field: the sums, and the days per hour from the
// days' hour bits, over the days not apart and the hours wholly inside the
// span [start, end) when it is known (spanOK). An edge hour the span covers
// only in part (the hour that holds now, the window's first hour) is in
// neither the sums nor the days: counted as a day, it would read too low
// (#1992 review F7). O(days x 24).
func (p *airtimeGroupsPass) hoursResult(apart []bool, start, end time.Time, spanOK bool) *AirtimeHours {
	var sums [24][5]int64
	out := &AirtimeHours{Keys: agHourKeys, Scores: make([][]int64, 24), Days: make([]int, 24)}
	for day, bits := range p.dayHours {
		if apart[day] {
			continue
		}
		d0, err := time.Parse("2006-01-02", p.dates[day])
		edges := spanOK && err == nil
		for h := 0; h < 24; h++ {
			if edges {
				if hs := d0.Add(time.Duration(h) * time.Hour); hs.Before(start) || hs.Add(time.Hour).After(end) {
					continue
				}
			}
			if bits&(1<<h) != 0 {
				out.Days[h]++
			}
			for k, v := range p.dayHourSums[day][h] {
				sums[h][k] += v
			}
		}
	}
	for h := range sums {
		out.Scores[h] = append([]int64(nil), sums[h][:]...)
	}
	return out
}

// agApartDays is the one rule for stray days (#1977), for the days chart,
// the period of What does a message cost? and the hours of the day. dates
// (YYYY-MM-DD, any order) and totals (their airtime: every scored packet
// of the day, #1992 review F5) run in parallel. A day that starts after
// latest (now plus airtimeGroupsAheadGrace) is ahead of the server's
// clock, and apart (#1992 review F4); the rest fall into stretches of
// consecutive UTC days. A stretch apart from the newest one (a day without
// packets between them) is apart when its days together hold under pct %
// of the busiest day's airtime: a few packets with old times make such
// days. The newest stretch always stays; with no airtime at all only days
// ahead are apart. ahead marks the days apart for being ahead.
// O(days log days).
func agApartDays(dates []string, totals []int64, pct int64, latest time.Time) (apart, ahead []bool) {
	apart = make([]bool, len(dates))
	ahead = make([]bool, len(dates))
	order := make([]int, 0, len(dates))
	var top int64
	for i, d := range dates {
		if t, err := time.Parse("2006-01-02", d); err == nil && t.After(latest) {
			apart[i], ahead[i] = true, true
			continue
		}
		order = append(order, i)
		top = max(top, totals[i])
	}
	if top <= 0 {
		return apart, ahead
	}
	sort.Slice(order, func(a, b int) bool { return dates[order[a]] < dates[order[b]] })
	var stretch []int
	var sum int64
	var prev time.Time
	flush := func() {
		if sum*100 < top*pct {
			for _, i := range stretch {
				apart[i] = true
			}
		}
		stretch, sum = stretch[:0], 0
	}
	for _, i := range order {
		t, err := time.Parse("2006-01-02", dates[i])
		if len(stretch) > 0 && (err != nil || t.Sub(prev) != 24*time.Hour) {
			flush()
		}
		stretch = append(stretch, i)
		sum += totals[i]
		prev = t
	}
	return apart, ahead // the newest stretch stays: never flushed
}
