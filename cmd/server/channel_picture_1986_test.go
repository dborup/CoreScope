package main

import (
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

// #1986: a channel picture (GRP_DATA, data type 0x0120, MCOimg subtype 1)
// is listed in Channels as a message with its sender and the text a
// picture sent as channel text carries ("im4:" / "im3:" + Base91). The
// envelope rules match public/channel-data.js.

// picIM3 is a 16x16 im3 payload made for these tests with MeshMonitor's
// encoder; picIM4 is in channel_picture_visibility_1986_test.go.
const picIM3 = "1398123c6d8be84e58d5e21f2efcc0cbb88c43199402"

// The texts MeshMonitor's encoder gave for the same two pictures.
const (
	picIM4Text = "im4:OaI@wX{q5#LG)bE8p|ngxF;j[RUOH0CA"
	picIM3Text = "im3:&(5B;<Gw?NCe(}TQ+C^R{IL0DaB"
)

func picFields(dataType int, blobHex string) channelPictureFields {
	dt := dataType
	dl := len(blobHex) / 2
	return channelPictureFields{Type: "GRP_DATA", Channel: "Public", DecryptionStatus: "decrypted",
		DataType: &dt, DataLen: &dl, DecryptedBlob: blobHex}
}

func TestChannelPicture1986_Texts(t *testing.T) {
	cases := []struct {
		name, blob, sender, text string
	}{
		{"im4", pictureBlobHex("Tester", picIM4), "Tester", picIM4Text},
		{"im3", pictureBlobHex("Tester", picIM3), "Tester", picIM3Text},
		{"no sender", pictureBlobHex("", picIM4), "", picIM4Text},
		{"revision without a decoder keeps its payload", pictureBlobHex("Tester", "1501020304"), "Tester", "im5:" + base91Encode([]byte{0x15, 1, 2, 3, 4})},
		{"utf-8 name", pictureBlobHex("Tæster ✓", picIM4), "Tæster ✓", picIM4Text},
		{"two-byte varuint", "8201" + hex.EncodeToString([]byte(strings.Repeat("x", 130))) + picIM4, strings.Repeat("x", 130), picIM4Text},
	}
	for _, c := range cases {
		p, ok := channelPictureOf(picFields(0x0120, c.blob))
		if !ok {
			t.Errorf("%s: not a picture", c.name)
			continue
		}
		if p.Sender != c.sender || p.Text != c.text {
			t.Errorf("%s: got (%q, %q) want (%q, %q)", c.name, p.Sender, p.Text, c.sender, c.text)
		}
	}
}

func TestChannelPicture1986_NotAPicture(t *testing.T) {
	good := pictureBlobHex("Tester", picIM4)
	dl := func(n int) *int { return &n }
	cases := map[string]channelPictureFields{
		"other data type":    picFields(0x0150, good),
		"dev data type":      picFields(0xFFF0, good),
		"other MCO subtype":  picFields(0x0120, pictureBlobHex("Tester", "2401020304")),
		"no key":             {Type: "GRP_DATA", DecryptionStatus: "no_key"},
		"malformed":          {Type: "GRP_DATA", DecryptionStatus: "decrypted", Error: "inner too short"},
		"dataLen mismatch":   func() channelPictureFields { f := picFields(0x0120, good); f.DataLen = dl(3); return f }(),
		"not hex":            picFields(0x0120, "zz"+good[2:]),
		"name too long":      picFields(0x0120, "40"+hex.EncodeToString([]byte("Tester"))+picIM4),
		"non-minimal varint": picFields(0x0120, "8600"+hex.EncodeToString([]byte("Tester"))+picIM4),
		"varint never ends":  picFields(0x0120, "ffffffffff"+picIM4),
		"bad utf-8":          picFields(0x0120, "02c328"+picIM4),
		"overlong utf-8":     picFields(0x0120, "02c0af"+picIM4),
		"surrogate":          picFields(0x0120, "03eda080"+picIM4),
		"no body":            picFields(0x0120, pictureBlobHex("Tester", "14")),
		"im4 too short":      picFields(0x0120, pictureBlobHex("Tester", "14010203")),
		"im3 too short":      picFields(0x0120, pictureBlobHex("Tester", "13010203")),
		"empty":              picFields(0x0120, ""),
		"one byte":           picFields(0x0120, "00"),
		"two bytes":          picFields(0x0120, "0014"),
		"over 167 bytes":     picFields(0x0120, pictureBlobHex("Tester", "14"+strings.Repeat("00", 170))),
		"a text message":     {Type: "CHAN", DecryptionStatus: "decrypted"},
	}
	for name, f := range cases {
		if p, ok := channelPictureOf(f); ok {
			t.Errorf("%s: read as a picture %+v", name, p)
		}
	}
}

func TestChannelPicture1986_FromDecodedJSON(t *testing.T) {
	p, ok := channelPictureFromJSON(pictureDecodedJSON("public", "Tester"))
	if !ok {
		t.Fatal("not a picture")
	}
	// "public" is "Public", as the decoder writes it for a text message.
	if p.Channel != "Public" || p.Sender != "Tester" || p.Text != picIM4Text {
		t.Errorf("got %+v", p)
	}
	if p.MessageText() != "Tester: "+picIM4Text {
		t.Errorf("message text %q", p.MessageText())
	}
	if (channelPicture{Text: picIM4Text}).MessageText() != picIM4Text {
		t.Error("no sender: the text alone")
	}
	for _, bad := range []string{"", "{", `{"type":"GRP_DATA"}`, chanTextDecodedJSON("Public", "a", "b")} {
		if _, ok := channelPictureFromJSON(bad); ok {
			t.Errorf("%q read as a picture", bad)
		}
	}
	// A channel picture with no channel name is not listed (#1468).
	var m map[string]interface{}
	_ = json.Unmarshal([]byte(pictureDecodedJSON("Public", "Tester")), &m)
	delete(m, "channel")
	raw, _ := json.Marshal(m)
	if _, ok := channelPictureFromJSON(string(raw)); ok {
		t.Error("a picture with no channel name is listed")
	}
}

func TestChannelPicture1986_Base91MatchesTheReference(t *testing.T) {
	// The encoder's own texts for the two test pictures.
	for payload, want := range map[string]string{picIM4: picIM4Text, picIM3: picIM3Text} {
		b, _ := hex.DecodeString(payload)
		got := ""
		if b[0] == 0x14 {
			got = "im4:" + base91Encode(b[1:])
		} else {
			got = "im3:" + base91Encode(b)
		}
		if got != want {
			t.Errorf("base91: got %q want %q", got, want)
		}
	}
	if base91Encode(nil) != "" {
		t.Error("empty input")
	}
}

func TestChannelPicture1986_ConfigDefaultsOn(t *testing.T) {
	if !(&Config{}).ChannelPicturesEnabled() {
		t.Error("missing section: want on")
	}
	var nilCfg *Config
	if !nilCfg.ChannelPicturesEnabled() {
		t.Error("nil config: want on")
	}
	var cfg Config
	if err := json.Unmarshal([]byte(`{"channelPictures":{"enabled":false}}`), &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.ChannelPicturesEnabled() {
		t.Error("enabled false: want off")
	}
	if err := json.Unmarshal([]byte(`{"channelPictures":{"enabled":true}}`), &cfg); err != nil || !cfg.ChannelPicturesEnabled() {
		t.Error("enabled true: want on")
	}
}

func BenchmarkChannelPictureFromJSON(b *testing.B) {
	j := pictureDecodedJSON("Public", "Tester")
	for i := 0; i < b.N; i++ {
		channelPictureFromJSON(j)
	}
}
