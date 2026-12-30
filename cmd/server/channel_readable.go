package main

import (
	"math"
	"strconv"
)

// grpTxtDecoded is the part of a GRP_TXT's decoded_json that the channel
// rules read. Channel analytics (computeAnalyticsChannels) and "Where the
// airtime goes" (#1966, airtime_groups.go) both decide with it whether the
// server could read a channel message, so the two cannot disagree.
type grpTxtDecoded struct {
	Type             string      `json:"type"`
	Channel          string      `json:"channel"`
	ChannelHash      interface{} `json:"channelHash"`
	ChannelHash2     interface{} `json:"channel_hash"`
	ChannelHashHex   interface{} `json:"channelHashHex"`
	Text             string      `json:"text"`
	Sender           string      `json:"sender"`
	DecryptionStatus string      `json:"decryptionStatus,omitempty"`
}

// grpChannelHashStr canonicalises a legacy channel hash: numeric and
// decimal-string hashes describe the same byte. Malformed values are not
// protocol evidence and give "".
func grpChannelHashStr(v interface{}) string {
	switch val := v.(type) {
	case string:
		if n, err := strconv.ParseUint(val, 10, 8); err == nil {
			return strconv.FormatUint(n, 10)
		}
	case float64:
		if val >= 0 && val <= 255 && val == math.Trunc(val) {
			return strconv.Itoa(int(val))
		}
	}
	return ""
}

// channelHash is the channel byte as a canonical decimal string, or "?".
// The decoder's channelHashHex is the authoritative wire byte, including 00
// (numeric channelHash has omitempty). For older rows without a valid wire
// field, the legacy decimal byte is kept.
func (d *grpTxtDecoded) channelHash() string {
	var hash string
	if wire, valid := normalizeChannelHashHex(d.ChannelHashHex); valid {
		n, _ := strconv.ParseUint(wire, 16, 8)
		hash = strconv.FormatUint(n, 10)
	} else {
		hash = grpChannelHashStr(d.ChannelHash)
	}
	if hash == "" {
		hash = grpChannelHashStr(d.ChannelHash2)
	}
	if hash == "" {
		hash = "?"
	}
	return hash
}

// readable reports whether the server read the message; hash is
// channelHash(). The ingestor's successful MAC-checked decryption is
// authoritative even for non-hashtag PSKs (Public, approved operator keys).
// Older CHAN rows without a status need real plaintext AND a valid named
// hashtag match. A known/guessed name alone is not evidence, and explicit
// no_key/decryption_failed must stay opaque.
func (d *grpTxtDecoded) readable(hash string) bool {
	if d.Channel == "" {
		return false
	}
	if d.DecryptionStatus == "decrypted" {
		return true
	}
	return d.DecryptionStatus == "" && d.Type == "CHAN" &&
		(d.Text != "" || d.Sender != "") &&
		!isPlaceholderName(d.Channel) && channelNameMatchesHash(d.Channel, hash)
}
