package main

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"
)

var testEnd = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

func smallStream() []Message {
	return Generate(genConfig{Seed: 7, Tx: 400, Nodes: 50, Observers: 6, Days: 1, End: testEnd})
}

func TestGenerateIsDeterministic(t *testing.T) {
	var a, b bytes.Buffer
	writeMessages(&a, smallStream())
	writeMessages(&b, smallStream())
	if a.Len() == 0 || !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Fatalf("same seed gave different streams (%d vs %d bytes)", a.Len(), b.Len())
	}
}

func TestGenerateShape(t *testing.T) {
	msgs := smallStream()
	status, packets := 0, 0
	observers := map[string]bool{}
	var last time.Time
	for _, m := range msgs {
		parts := strings.Split(m.Topic, "/")
		if len(parts) != 4 || parts[0] != "meshcore" {
			t.Fatalf("bad topic %q", m.Topic)
		}
		switch parts[3] {
		case "status":
			status++
		case "packets":
			packets++
			observers[parts[2]] = true
			var env packetEnvelope
			if err := json.Unmarshal(m.Payload, &env); err != nil {
				t.Fatal(err)
			}
			ts, err := time.Parse(time.RFC3339, env.Timestamp)
			if err != nil {
				t.Fatalf("timestamp %q: %v", env.Timestamp, err)
			}
			if ts.Before(last) {
				t.Fatalf("stream not sorted by time")
			}
			last = ts
			if ts.After(testEnd.Add(3*time.Second)) || ts.Before(testEnd.Add(-25*time.Hour)) {
				t.Fatalf("timestamp %s outside the span", ts)
			}
		}
	}
	if status != 6 || len(observers) == 0 || len(observers) > 6 {
		t.Fatalf("status=%d observers=%d", status, len(observers))
	}
	if packets < 400 {
		t.Fatalf("want at least one observation per tx, got %d", packets)
	}
}

// decodeRaw splits a raw packet the way docs/packet_format.md describes.
func decodeRaw(t *testing.T, rawHex string) (route, ptype, hashSize int, hops int, payload []byte) {
	b, err := hex.DecodeString(rawHex)
	if err != nil {
		t.Fatal(err)
	}
	route, ptype = int(b[0]&3), int(b[0]>>2&0x0f)
	hashSize, hops = int(b[1]>>6)+1, int(b[1]&0x3f)
	if hashSize == 4 || hashSize*hops > 64 {
		t.Fatalf("invalid path byte %02x", b[1])
	}
	payload = b[2+hashSize*hops:]
	if len(payload) > 184 {
		t.Fatalf("payload %d bytes > MAX_PACKET_PAYLOAD", len(payload))
	}
	return
}

func TestAdvertsAreSigned(t *testing.T) {
	adverts, public := 0, 0
	for _, m := range smallStream() {
		var env packetEnvelope
		json.Unmarshal(m.Payload, &env)
		if env.Raw == "" {
			continue
		}
		_, ptype, _, _, p := decodeRaw(t, env.Raw)
		switch {
		case ptype == ptADVERT:
			adverts++
			msg := append(append([]byte{}, p[:36]...), p[100:]...)
			if !ed25519.Verify(p[:32], msg, p[36:100]) {
				t.Fatalf("advert signature invalid (ts %d)", binary.LittleEndian.Uint32(p[32:36]))
			}
		case ptype == ptGRPTXT && p[0] == 0x11: // Public channel hash
			public++
		}
	}
	if adverts == 0 || public == 0 {
		t.Fatalf("adverts=%d public=%d", adverts, public)
	}
}

// The frozen Public channel vector of cmd/ingestor/channel_hash_gate_1364_test.go,
// generated independently of any CoreScope code from the firmware's
// encryptThenMAC: channel hash byte, MAC over the ciphertext, AES-128-ECB.
func TestGrpTxtMatchesGoldenVector(t *testing.T) {
	want := strings.ToUpper("150011ec740086d5c3495d25db7f76495e0a3d5bee4a39e6043e3c99aea0ea65be798c7c22")
	p := grpTxtPayload(publicChannelKey, 1700000000, "PublicGolden", "hello mesh")
	if got := rawPacket(rtFlood, ptGRPTXT, 1, nil, p); got != want {
		t.Fatalf("GRP_TXT\n got %s\nwant %s", got, want)
	}
}

func TestTopicMatch(t *testing.T) {
	cases := []struct {
		f, t string
		want bool
	}{
		{"meshcore/#", "meshcore/AAA/X/packets", true},
		{"meshcore/+/+/packets", "meshcore/AAA/X/packets", true},
		{"meshcore/+/+/packets", "meshcore/AAA/X/status", false},
		{"meshcore/+", "meshcore/AAA/X", false},
		{"other/#", "meshcore/AAA", false},
	}
	for _, c := range cases {
		if got := topicMatch(c.f, c.t); got != c.want {
			t.Errorf("topicMatch(%q,%q)=%v", c.f, c.t, got)
		}
	}
}

func TestBrokerForwardsToSubscriber(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	b := &broker{clients: map[*client]bool{}}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go b.serve(c)
		}
	}()
	addr := ln.Addr().String()

	sub, err := dialPublisher(addr, "sub")
	if err != nil {
		t.Fatal(err)
	}
	body := []byte{0, 1}
	body = appendString(body, "meshcore/+/+/packets")
	body = append(body, 0)
	sub.conn.Write(appendPacket(nil, pktSubscribe<<4|2, body))
	r := bufio.NewReader(sub.conn)
	if h, _, err := readPacket(r); err != nil || h>>4 != pktSuback {
		t.Fatalf("no SUBACK: %v", err)
	}

	pub, err := dialPublisher(addr, "pub")
	if err != nil {
		t.Fatal(err)
	}
	pub.publish("meshcore/AAA/X/status", []byte("skip"))
	pub.publish("meshcore/AAA/X/packets", []byte(`{"raw":"00"}`))
	pub.w.Flush()

	sub.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	h, got, err := readPacket(r)
	if err != nil || h>>4 != pktPublish {
		t.Fatalf("no PUBLISH: %v", err)
	}
	topic, payload, _ := readString(got)
	if topic != "meshcore/AAA/X/packets" || string(payload) != `{"raw":"00"}` {
		t.Fatalf("got %q %q", topic, payload)
	}
	pub.close()
	sub.close()
}

func TestRestamp(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	out := restamp([]byte(`{"raw":"AA","timestamp":"2020-01-01T00:00:00.000Z"}`), now)
	var m map[string]string
	json.Unmarshal(out, &m)
	if m["timestamp"] != "2026-01-02T03:04:05.000Z" || m["raw"] != "AA" {
		t.Fatalf("restamp gave %s", out)
	}
}

func TestPacketSeedKeepsNodesAndChangesPackets(t *testing.T) {
	base := smallStream()
	live := Generate(genConfig{Seed: 7, PacketSeed: 99, Tx: 400, Nodes: 50, Observers: 6, Days: 1, End: testEnd})
	if string(base[0].Payload) != string(live[0].Payload) || base[0].Topic != live[0].Topic {
		t.Fatalf("observer status differs: %s vs %s", base[0].Topic, live[0].Topic)
	}
	raws := map[string]bool{}
	for _, m := range base {
		var env packetEnvelope
		json.Unmarshal(m.Payload, &env)
		raws[env.Raw] = true
	}
	same := 0
	for _, m := range live {
		var env packetEnvelope
		json.Unmarshal(m.Payload, &env)
		if env.Raw != "" && raws[env.Raw] {
			same++
		}
	}
	if same > 5 {
		t.Fatalf("%d live packets repeat the base stream", same)
	}
}
