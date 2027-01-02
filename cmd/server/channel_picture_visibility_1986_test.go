package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

// #1986: a channel picture (GRP_DATA, data type 0x0120) names its sender
// inside its envelope. Hidden and blacklisted senders follow the rules a
// channel text message follows, also for that name: hiding applies to the
// packets that carry an identity's key (ADVERT, ANON_REQ, #1023), and a
// channel message, text or picture, carries only an unverified name. So a
// picture from a name with a hidden prefix, or from a blacklisted node's
// name, is served exactly where the same sender's text message is, and a
// share card names neither.

// picIM4 is a 16x16 im4 payload made for these tests with MeshMonitor's
// encoder (subtype/revision byte 0x14 first).
const picIM4 = "144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400"

// pictureBlobHex is an MCO Advanced envelope: varuint name length, name,
// payload.
func pictureBlobHex(name, payloadHex string) string {
	return fmt.Sprintf("%02x", len(name)) + hex.EncodeToString([]byte(name)) + payloadHex
}

func pictureDecodedJSON(channel, name string) string {
	blob := pictureBlobHex(name, picIM4)
	return fmt.Sprintf(`{"type":"GRP_DATA","channel":%q,"channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","dataType":288,"dataLen":%d,"decryptedBlob":%q}`,
		channel, len(blob)/2, blob)
}

func chanTextDecodedJSON(channel, name, text string) string {
	return fmt.Sprintf(`{"type":"CHAN","channel":%q,"channelHash":17,"channelHashHex":"11","decryptionStatus":"decrypted","sender":%q,"text":%q,"sender_timestamp":1767000000}`,
		channel, name, name+": "+text)
}

const (
	picHashText = "c1e0000000000001" // a channel text message from the sender
	picHashPic  = "c1e0000000000002" // a channel picture from the same sender
)

// picVisibilityFixture: the identity hidPK named nodeName is hidden by
// mode, and it sent one channel text and one channel picture under that
// name.
func picVisibilityFixture(t *testing.T, mode string) (*hidFixture, string) {
	name := "🚫HideMe"
	if mode == "blacklist" {
		name = "HideMe"
	}
	f := hidSetup(t, mode, name, []hidTx{
		{hidHashNew, 4, hidAdvertJSON(name), 2 * time.Hour},
		{picHashText, 5, chanTextDecodedJSON("Public", name, "hello"), time.Hour},
		{picHashPic, 6, pictureDecodedJSON("Public", name), 50 * time.Minute},
	})
	return f, name
}

func TestChannelPictureVisibility1986_PacketEndpoints(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f, _ := picVisibilityFixture(t, mode)
			for _, path := range []string{
				"/api/packets?limit=200",
				"/api/packets?groupByHash=true&limit=200",
				"/api/packets?limit=200&order=asc",
			} {
				body := f.get(path).Body.String()
				hasText, hasPic := strings.Contains(body, picHashText), strings.Contains(body, picHashPic)
				if !hasText {
					t.Fatalf("%s: the sender's text message is not listed, so the rule changed: %.300s", path, body)
				}
				if hasPic != hasText {
					t.Errorf("%s: text listed %v, picture listed %v: a picture must follow the text message's rule", path, hasText, hasPic)
				}
				// The hidden identity's advert stays hidden: the fixture hides.
				if strings.Contains(body, hidHashNew) {
					t.Errorf("%s: the hidden advert is served, the fixture does not hide", path)
				}
			}
			for _, h := range []string{picHashText, picHashPic} {
				if w := f.get("/api/packets/" + h); w.Code != 200 {
					t.Errorf("detail %s: %d, want 200 as for a channel text message", h, w.Code)
				}
			}
		})
	}
}

func TestChannelPictureVisibility1986_WebSocket(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f, name := picVisibilityFixture(t, mode)
			ws := newHidWS(f)
			now := time.Now()
			insertHidTx(t, f.srv.db, "c1e0000000000011", 5, chanTextDecodedJSON("Public", name, "again"), now)
			insertHidTx(t, f.srv.db, "c1e0000000000012", 6, pictureDecodedJSON("Public", name), now)
			insertHidTx(t, f.srv.db, "c1e0000000000013", 4, hidAdvertJSON(name), now)
			got := ws.tick()
			if !strings.Contains(got, "c1e0000000000011") {
				t.Fatalf("the sender's text message is not broadcast: %.300s", got)
			}
			if !strings.Contains(got, "c1e0000000000012") {
				t.Errorf("the sender's picture is not broadcast, unlike the text message: %.300s", got)
			}
			if strings.Contains(got, "c1e0000000000013") {
				t.Errorf("the hidden advert is broadcast, the fixture does not hide")
			}
		})
	}
}

// A share card names no sender: not a text message's, not the name inside
// a picture's envelope, and it carries none of the picture's bytes.
func TestChannelPictureVisibility1986_ShareCard(t *testing.T) {
	const hash = "c1e0000000000021"
	const sender = "PicSender1986"
	e := newPacketShareEnvSeeded(t, true, nil, func(db *DB) {
		first := time.Now().Add(-time.Hour)
		seedSharePacket(t, db, hash, 6, 1, pictureDecodedJSON("Public", sender), first)
		seedShareObservation(t, db, hash, "obs1", nil, first)
	})
	w := e.get("/p?packet=" + hash)
	if w.Code != 200 {
		t.Fatalf("/p?packet=: %d", w.Code)
	}
	ps := e.share(t, hash)
	js, _ := json.Marshal(ps.in)
	texts := []string{w.Body.String(), string(js), fmt.Sprintf("%+v", ps.in), e.c.page(sharedPacket{Hash: hash}, ps).ImageAlt}
	texts = append(texts, packetCardStrings(reflect.ValueOf(ps.in))...)
	for _, text := range texts {
		for _, secret := range []string{sender, hex.EncodeToString([]byte(sender)), picIM4[2:20]} {
			if strings.Contains(text, secret) {
				t.Errorf("%q reaches the share preview: %.200q", secret, text)
			}
		}
	}
}
