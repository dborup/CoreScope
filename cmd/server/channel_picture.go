package main

// #1986: channel pictures. An app such as MeshCore Open sends a small
// picture to a channel as group data (GRP_DATA) instead of channel text.
// The decoder stores what it can read: dataType, dataLen and the decrypted
// blob. Channels lists such a picture as a message, with its sender and the
// text a picture sent as channel text carries, so the page shows both ways
// alike and draws either only when the reader presses "Show picture".
//
// Under data type 0x0120 (MCO Advanced in the firmware's
// docs/number_allocations.md) the blob is the MCO Advanced envelope
// (HDDen/meshcore-open docs/CHANNEL_APP_DATA.md):
//
//	senderNameLength (varuint) | senderName (UTF-8) | payload
//
// payload byte 0 is (subtype << 4) | revision; MCOimg is subtype 1:
//
//	0x14|body  ->  "im4:" + Base91(body)
//	0x1N|body  ->  "imN:" + Base91(0x1N|body), N != 4
//
// A revision without a decoder keeps its text, which the page shows as
// "Unsupported picture format". The rules are those of
// public/channel-data.js, which names the packet on Packets and Live: a
// 2-byte MAC matches by chance now and then, so a blob is a picture only
// when every layer of the envelope checks out.
//
// Everything in the blob is untrusted. The server only reads it; nothing
// is decoded beyond the envelope, and nothing is written (cmd/server is
// read-only, #1283).

import (
	"encoding/hex"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meshcore-analyzer/lora"
)

const (
	channelPictureDataType   = 0x0120 // MCO Advanced
	channelPictureSubtype    = 1      // MCOimg
	channelPictureMaxBlob    = 167    // firmware MAX_GROUP_DATA_LENGTH is 165; the companion frame allows 167
	channelPictureMaxVaruint = 5      // as the reference decoders
	channelPictureMinIM3     = 5      // the image text detectors' shortest payloads
	channelPictureMinIM4     = 5
	channelPictureMinOther   = 2
)

// ChannelPicturesConfig is config.json's "channelPictures" block.
type ChannelPicturesConfig struct {
	Enabled *bool `json:"enabled,omitempty"`
}

// ChannelPicturesEnabled reports whether channelPictures.enabled is on
// (missing: on). Off, Channels lists no GRP_DATA picture and the page never
// loads the decoder.
func (c *Config) ChannelPicturesEnabled() bool {
	return c == nil || c.ChannelPictures == nil || c.ChannelPictures.Enabled == nil || *c.ChannelPictures.Enabled
}

// channelPictureFields are the parts of a stored GRP_DATA decoded_json the
// picture rule reads.
type channelPictureFields struct {
	Type             string `json:"type"`
	Channel          string `json:"channel"`
	DecryptionStatus string `json:"decryptionStatus"`
	Error            string `json:"error"`
	DataType         *int   `json:"dataType"`
	DataLen          *int   `json:"dataLen"`
	DecryptedBlob    string `json:"decryptedBlob"`
}

// channelPicture is one picture as Channels lists it.
type channelPicture struct {
	Channel string // as the decoder names a text message's channel
	Sender  string // from the envelope; may be empty
	Text    string // "im4:…", "im3:…" or "imN:…"
}

// MessageText is the stored form of a channel text message: "Sender: text",
// or the text alone when the envelope names no sender.
func (p channelPicture) MessageText() string {
	if p.Sender == "" {
		return p.Text
	}
	return p.Sender + ": " + p.Text
}

// channelPictureFromJSON reads a stored decoded_json; ok is false for
// anything but a whole, valid picture on a named channel.
func channelPictureFromJSON(decodedJSON string) (channelPicture, bool) {
	if !channelPictureMayBe(decodedJSON) {
		return channelPicture{}, false
	}
	var f channelPictureFields
	if json.Unmarshal([]byte(decodedJSON), &f) != nil {
		return channelPicture{}, false
	}
	p, ok := channelPictureOf(f)
	if !ok || f.Channel == "" {
		return channelPicture{}, false
	}
	p.Channel = normalizeChannelName(f.Channel)
	return p, true
}

// channelPictureDataTypeJSON is the member a picture's decoded_json holds,
// as encoding/json writes it.
var channelPictureDataTypeJSON = `"dataType":` + strconv.Itoa(channelPictureDataType)

// channelPictureMayBe is a cheap pre-check: false means decodedJSON cannot
// be a picture, so a caller reading many rows skips the JSON parse.
func channelPictureMayBe(decodedJSON string) bool {
	i := strings.Index(decodedJSON, channelPictureDataTypeJSON)
	if i < 0 || !strings.Contains(decodedJSON, `"decryptedBlob"`) {
		return false
	}
	// A whole value, not the prefix of a longer number.
	rest := decodedJSON[i+len(channelPictureDataTypeJSON):]
	return rest != "" && (rest[0] == ',' || rest[0] == '}' || rest[0] == ' ')
}

// channelPictureOf applies the envelope rule; Channel is left empty.
func channelPictureOf(f channelPictureFields) (channelPicture, bool) {
	if f.Type != "GRP_DATA" || f.DecryptionStatus != "decrypted" || f.Error != "" ||
		f.DataType == nil || *f.DataType != channelPictureDataType || f.DataLen == nil {
		return channelPicture{}, false
	}
	blob, err := hex.DecodeString(f.DecryptedBlob)
	if err != nil || len(blob) != *f.DataLen || len(blob) == 0 || len(blob) > channelPictureMaxBlob {
		return channelPicture{}, false
	}
	nameLen, n, ok := readChannelPictureVaruint(blob)
	room := len(blob) - n - channelPictureMinOther // name bytes the payload leaves
	if !ok || room < 0 || nameLen > uint64(room) {
		return channelPicture{}, false
	}
	nameEnd := n + int(nameLen)
	name := blob[n:nameEnd]
	if !utf8.Valid(name) {
		return channelPicture{}, false
	}
	payload := blob[nameEnd:]
	if payload[0]>>4 != channelPictureSubtype {
		return channelPicture{}, false
	}
	revision := int(payload[0] & 0x0f)
	min := channelPictureMinOther
	switch revision {
	case 3:
		min = channelPictureMinIM3
	case 4:
		min = channelPictureMinIM4
	}
	if len(payload) < min {
		return channelPicture{}, false
	}
	var text string
	if revision == 4 {
		text = "im4:" + base91Encode(payload[1:])
	} else {
		text = "im" + strconv.Itoa(revision) + ":" + base91Encode(payload)
	}
	return channelPicture{Sender: string(name), Text: text}, true
}

// readChannelPictureVaruint reads an unsigned LEB128 value of at most
// channelPictureMaxVaruint bytes; a truncated, longer or non-minimal one (a
// last group of zero after the first byte) is not ok.
func readChannelPictureVaruint(b []byte) (value uint64, n int, ok bool) {
	for i := 0; i < len(b) && i < channelPictureMaxVaruint; i++ {
		group := b[i] & 0x7f
		value |= uint64(group) << (7 * uint(i))
		if b[i]&0x80 == 0 {
			if i > 0 && group == 0 {
				return 0, 0, false
			}
			return value, i + 1, true
		}
	}
	return 0, 0, false
}

// channelPictureTextMax is the longest picture text the page reads
// (public/channel-picture.js LIMITS.maxText).
const channelPictureTextMax = 512

// channelPictureTextShape reports whether text has the shape the page reads
// as a picture (public/channel-picture.js detect: "im", a revision of at most
// two digits, ":", and only Base91 characters, at least as many as the
// reference detectors ask for). #2057: a message with that shape carries
// airBytes. The page's own check stays the one that decides what is drawn;
// this one only keeps the field off ordinary messages.
func channelPictureTextShape(text string) bool {
	if len(text) > channelPictureTextMax || !strings.HasPrefix(text, "im") {
		return false
	}
	colon := strings.IndexByte(text, ':')
	if colon < 2 || colon > 4 {
		return false
	}
	rev := text[2:colon]
	for i := 0; i < len(rev); i++ {
		if rev[i] < '0' || rev[i] > '9' {
			return false
		}
	}
	body := text[colon+1:]
	min := 3 // another revision: 2 payload bytes
	switch rev {
	case "":
		min = 8 // "im:" without a revision: real ones are long
	case "3":
		min = 6
	case "4":
		min = 5
	}
	if len(body) < min {
		return false
	}
	for i := 0; i < len(body); i++ {
		if strings.IndexByte(base91Alphabet, body[i]) < 0 {
			return false
		}
	}
	return true
}

// channelFrameMaxBytes is the longest frame a radio sends, the firmware's
// MAX_TRANS_UNIT (src/MeshCore.h).
const channelFrameMaxBytes = 255

// frameAirtimeClientConfig is /api/config/client frameAirtimeMs (#2057):
// lora.TimeOnAir of a frame of 0..channelFrameMaxBytes bytes under
// analytics.loraPreset, in whole milliseconds. The page has no airtime
// formula of its own: it reads a picture's from this table, and (#2067)
// every channel message's "airtime at least", so it is there whether
// channelPictures is on or off. The preset is read without its warning, as
// the link margin reads it: that is logged where the airtime metric uses it.
func (c *Config) frameAirtimeClientConfig() []int64 {
	preset := resolveLoRaPresetConfig(c, nil)
	out := make([]int64, channelFrameMaxBytes+1)
	for n := range out {
		out[n] = int64(math.Round(float64(lora.TimeOnAir(n, preset)) / float64(time.Millisecond)))
	}
	return out
}

// knownChannelCasing and normalizeChannelName mirror the ingestor's
// (cmd/ingestor/decoder.go): a text message's channel is stored as
// "Public", while GRP_DATA keeps the key's own name, "public".
var knownChannelCasing = map[string]string{"public": "Public"}

func normalizeChannelName(name string) string {
	if corrected, ok := knownChannelCasing[strings.ToLower(name)]; ok {
		return corrected
	}
	return name
}

const base91Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789" +
	"!#$%&()*+,./:;<=>?@[]^_`{|}~\""

// base91Encode is basE91 with the MCOimg alphabet, as every reference codec
// encodes it: 13 bits per pair when the low 13 bits are > 88, else 14.
func base91Encode(data []byte) string {
	var sb strings.Builder
	sb.Grow(len(data)*123/100 + 2)
	var queue uint32
	var bits uint
	for _, c := range data {
		queue |= uint32(c) << bits
		bits += 8
		if bits > 13 {
			v := queue & 8191
			if v > 88 {
				queue >>= 13
				bits -= 13
			} else {
				v = queue & 16383
				queue >>= 14
				bits -= 14
			}
			sb.WriteByte(base91Alphabet[v%91])
			sb.WriteByte(base91Alphabet[v/91])
		}
	}
	if bits > 0 {
		sb.WriteByte(base91Alphabet[queue%91])
		if bits > 7 || queue > 90 {
			sb.WriteByte(base91Alphabet[queue/91])
		}
	}
	return sb.String()
}
