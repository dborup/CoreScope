package main

// gen writes a deterministic stream of MQTT messages (one JSON object per
// line: {"topic":..., "payload":...}) that the CoreScope ingestor accepts as
// observer uploads: signed ADVERTs, Public-channel GRP_TXT it can decrypt,
// and the other packet types as opaque encrypted payloads. The same seed and
// end time always give the same bytes, so two releases ingest the same data.

import (
	"bufio"
	"crypto/aes"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"sort"
	"strings"
	"time"
)

// publicChannelKey is the MeshCore firmware's well-known Public channel PSK.
// Both releases decrypt it without any config (builtinChannelKeys).
const publicChannelKey = "8b3387e9c5cdea6ac9e5edbaa115cd72"

// Payload and route type numbers from firmware/src/Mesh.h / docs/packet_format.md.
const (
	ptREQ      = 0x00
	ptRESPONSE = 0x01
	ptTXTMSG   = 0x02
	ptACK      = 0x03
	ptADVERT   = 0x04
	ptGRPTXT   = 0x05
	ptANONREQ  = 0x07
	ptPATH     = 0x08

	rtFlood  = 1
	rtDirect = 2
)

// Advert types (firmware/src/helpers/AdvertDataHelpers.h).
const (
	advChat     = 1
	advRepeater = 2
	advRoom     = 3
	advSensor   = 4
)

type genConfig struct {
	Seed       uint64
	PacketSeed uint64 // 0 = draw packets from Seed too
	Tx         int
	Nodes      int
	Observers  int
	Days       float64
	End        time.Time
}

type node struct {
	priv     ed25519.PrivateKey
	pub      []byte
	kind     int
	name     string
	lat, lon float64
	hashSize int // 1 or 2 bytes per path hop
}

type observer struct {
	id   string // uppercase hex public key, as observers upload it
	name string
	iata string
	node *node
}

// Message is one MQTT publish.
type Message struct {
	Topic   string          `json:"topic"`
	Payload json.RawMessage `json:"payload"`
	at      time.Time
}

type packetEnvelope struct {
	Raw       string  `json:"raw"`
	SNR       float64 `json:"SNR"`
	RSSI      float64 `json:"RSSI"`
	Score     int     `json:"score"` // integer: the server scans observations.score as INTEGER
	Direction string  `json:"direction"`
	Origin    string  `json:"origin"`
	Timestamp string  `json:"timestamp"`
}

type statusEnvelope struct {
	Status          string `json:"status"`
	Origin          string `json:"origin"`
	Model           string `json:"model"`
	FirmwareVersion string `json:"firmware_version"`
	Timestamp       string `json:"timestamp"`
}

var iataCodes = []string{"AAA", "BBB", "CCC"}

func buildNodes(r *rand.Rand, n int) []*node {
	nodes := make([]*node, n)
	for i := range nodes {
		seed := make([]byte, ed25519.SeedSize)
		for j := range seed {
			seed[j] = byte(r.UintN(256))
		}
		priv := ed25519.NewKeyFromSeed(seed)
		kind := advChat
		switch x := r.Float64(); {
		case x < 0.40:
			kind = advRepeater
		case x < 0.90:
			kind = advChat
		case x < 0.97:
			kind = advRoom
		default:
			kind = advSensor
		}
		hs := 1
		if r.Float64() < 0.2 {
			hs = 2
		}
		nodes[i] = &node{
			priv:     priv,
			pub:      []byte(priv.Public().(ed25519.PublicKey)),
			kind:     kind,
			name:     fmt.Sprintf("Synth-%s-%04d", kindName(kind), i),
			lat:      54.6 + r.Float64()*3.0,
			lon:      8.2 + r.Float64()*4.4,
			hashSize: hs,
		}
	}
	return nodes
}

func kindName(k int) string {
	switch k {
	case advRepeater:
		return "R"
	case advRoom:
		return "Room"
	case advSensor:
		return "S"
	}
	return "C"
}

// advertPayload builds a signed ADVERT payload: pubkey(32) ts(4) sig(64) appdata.
func advertPayload(n *node, ts uint32) []byte {
	app := []byte{byte(n.kind) | 0x10 | 0x80}
	app = binary.LittleEndian.AppendUint32(app, uint32(int32(n.lat*1e6)))
	app = binary.LittleEndian.AppendUint32(app, uint32(int32(n.lon*1e6)))
	app = append(app, n.name...)
	if n.kind == advSensor {
		app = append(app, 0)
		app = binary.LittleEndian.AppendUint16(app, 3900)
		app = binary.LittleEndian.AppendUint16(app, uint16(int16(1850)))
	}
	msg := make([]byte, 0, 36+len(app))
	msg = append(msg, n.pub...)
	msg = binary.LittleEndian.AppendUint32(msg, ts)
	msg = append(msg, app...)
	sig := ed25519.Sign(n.priv, msg)
	out := make([]byte, 0, 100+len(app))
	out = append(out, n.pub...)
	out = binary.LittleEndian.AppendUint32(out, ts)
	out = append(out, sig...)
	return append(out, app...)
}

// grpTxtPayload encrypts "sender: text" for a channel key the way the
// firmware does: AES-128-ECB, zero padded, 2-byte HMAC-SHA256 MAC over the
// ciphertext keyed with the 32-byte secret (key + 16 zero bytes).
func grpTxtPayload(keyHex string, ts uint32, sender, text string) []byte {
	key, _ := hex.DecodeString(keyHex)
	plain := binary.LittleEndian.AppendUint32(nil, ts)
	plain = append(plain, 0)
	plain = append(plain, sender+": "+text...)
	for len(plain)%aes.BlockSize != 0 {
		plain = append(plain, 0)
	}
	block, _ := aes.NewCipher(key)
	ct := make([]byte, len(plain))
	for i := 0; i < len(plain); i += aes.BlockSize {
		block.Encrypt(ct[i:i+aes.BlockSize], plain[i:i+aes.BlockSize])
	}
	secret := make([]byte, 32)
	copy(secret, key)
	h := hmac.New(sha256.New, secret)
	h.Write(ct)
	mac := h.Sum(nil)
	sum := sha256.Sum256(key)
	out := []byte{sum[0], mac[0], mac[1]}
	return append(out, ct...)
}

func randBytes(r *rand.Rand, n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.UintN(256))
	}
	return b
}

var words = strings.Fields("hello mesh test ok anyone copy loud clear repeater battery " +
	"weather antenna signal route north south good evening morning ping pong check")

func sentence(r *rand.Rand) string {
	n := 2 + r.IntN(7)
	w := make([]string, n)
	for i := range w {
		w[i] = words[r.IntN(len(words))]
	}
	return strings.Join(w, " ")
}

// rawPacket assembles header, path length byte, path hops and payload.
func rawPacket(route, ptype int, hashSize int, hops [][]byte, payload []byte) string {
	b := []byte{byte(ptype<<2 | route), byte((hashSize-1)<<6 | len(hops))}
	for _, h := range hops {
		b = append(b, h[:hashSize]...)
	}
	b = append(b, payload...)
	return strings.ToUpper(hex.EncodeToString(b))
}

func isoMillis(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// Generate returns every message, sorted by upload time; observer status
// messages come first, stamped with the end time.
func Generate(c genConfig) []Message {
	r := rand.New(rand.NewPCG(c.Seed, c.Seed^0x9e3779b97f4a7c15))
	nodes := buildNodes(r, c.Nodes)
	if c.PacketSeed != 0 {
		// Same nodes and observers, different packets: a live stream for
		// a database built from the default seed.
		r = rand.New(rand.NewPCG(c.PacketSeed, c.PacketSeed^0x9e3779b97f4a7c15))
	}
	var repeaters []*node
	for _, n := range nodes {
		if n.kind == advRepeater {
			repeaters = append(repeaters, n)
		}
	}
	obs := make([]observer, c.Observers)
	for i := range obs {
		n := repeaters[i%len(repeaters)]
		obs[i] = observer{
			id:   strings.ToUpper(hex.EncodeToString(n.pub)),
			name: n.name,
			iata: iataCodes[i%len(iataCodes)],
			node: n,
		}
	}

	msgs := make([]Message, 0, c.Tx*3+c.Observers)
	for _, o := range obs {
		p, _ := json.Marshal(statusEnvelope{Status: "online", Origin: o.name, Model: "Synthetic", FirmwareVersion: "v1.0.0", Timestamp: isoMillis(c.End)})
		msgs = append(msgs, Message{Topic: "meshcore/" + o.iata + "/" + o.id + "/status", Payload: p, at: time.Time{}})
	}

	span := time.Duration(c.Days * 24 * float64(time.Hour))
	start := c.End.Add(-span)
	for i := 0; i < c.Tx; i++ {
		at := start.Add(time.Duration(float64(span) * float64(i) / float64(c.Tx)))
		src := nodes[r.IntN(len(nodes))]
		ts := uint32(at.Unix())
		route := rtFlood
		var ptype int
		var payload []byte
		switch x := r.Float64(); {
		case x < 0.15:
			ptype, payload = ptADVERT, advertPayload(src, ts)
		case x < 0.42:
			ptype = ptGRPTXT
			payload = grpTxtPayload(publicChannelKey, ts, src.name, sentence(r))
		case x < 0.45: // channel we have no key for
			ptype = ptGRPTXT
			payload = append([]byte{byte(r.UintN(256))}, randBytes(r, 2+16*(1+r.IntN(4)))...)
		case x < 0.60:
			ptype, payload = ptTXTMSG, randBytes(r, 4+16*(1+r.IntN(4)))
			if r.Float64() < 0.5 {
				route = rtDirect
			}
		case x < 0.72:
			ptype, payload = ptACK, randBytes(r, 4)
			route = rtDirect
		case x < 0.82:
			ptype, payload = ptREQ, randBytes(r, 4+16*(1+r.IntN(2)))
			if r.Float64() < 0.6 {
				route = rtDirect
			}
		case x < 0.90:
			ptype, payload = ptRESPONSE, randBytes(r, 4+16*(1+r.IntN(5)))
			route = rtDirect
		case x < 0.97:
			ptype, payload = ptPATH, randBytes(r, 4+16*(1+r.IntN(2)))
		default:
			ptype, payload = ptANONREQ, append(append([]byte{byte(r.UintN(256))}, src.pub...), randBytes(r, 2+16)...)
		}
		// Path the packet travelled; each observer heard it after a prefix.
		maxHops := r.IntN(7)
		if route == rtDirect && maxHops == 0 {
			maxHops = 1
		}
		hops := make([][]byte, maxHops)
		for h := range hops {
			hops[h] = repeaters[r.IntN(len(repeaters))].pub
		}
		nObs := 1
		for nObs < 8 && r.Float64() < 0.6 {
			nObs++
		}
		seen := map[int]bool{}
		for k := 0; k < nObs; k++ {
			oi := r.IntN(len(obs))
			if seen[oi] {
				continue
			}
			seen[oi] = true
			o := obs[oi]
			n := len(hops)
			if route == rtFlood && n > 0 {
				n = r.IntN(n + 1)
			}
			obsAt := at.Add(time.Duration(r.IntN(2000)) * time.Millisecond)
			env := packetEnvelope{
				Raw:       rawPacket(route, ptype, src.hashSize, hops[:n], payload),
				SNR:       float64(int(-150+r.IntN(270))) / 10,
				RSSI:      float64(-125 + r.IntN(75)),
				Score:     r.IntN(1000),
				Direction: "rx",
				Origin:    o.name,
				Timestamp: isoMillis(obsAt),
			}
			p, _ := json.Marshal(env)
			msgs = append(msgs, Message{Topic: "meshcore/" + o.iata + "/" + o.id + "/packets", Payload: p, at: obsAt})
		}
	}
	sort.SliceStable(msgs, func(i, j int) bool { return msgs[i].at.Before(msgs[j].at) })
	return msgs
}

func writeMessages(w io.Writer, msgs []Message) error {
	bw := bufio.NewWriterSize(w, 1<<20)
	enc := json.NewEncoder(bw)
	for _, m := range msgs {
		if err := enc.Encode(m); err != nil {
			return err
		}
	}
	return bw.Flush()
}

func cmdGen(args []string) error {
	fs := flag.NewFlagSet("gen", flag.ExitOnError)
	c := genConfig{}
	fs.Uint64Var(&c.Seed, "seed", 1723, "random seed (nodes, observers and packets)")
	fs.Uint64Var(&c.PacketSeed, "packet-seed", 0, "if set, draw the packets from this seed instead (same nodes and observers)")
	fs.IntVar(&c.Tx, "tx", 100000, "transmissions (distinct packets)")
	fs.IntVar(&c.Nodes, "nodes", 2000, "nodes")
	fs.IntVar(&c.Observers, "observers", 60, "observers")
	fs.Float64Var(&c.Days, "days", 7, "time span the packets cover, ending at -end")
	end := fs.String("end", "", "RFC3339 end time (default: now, rounded to the minute)")
	out := fs.String("out", "-", "output file")
	fs.Parse(args)
	c.End = time.Now().UTC().Truncate(time.Minute)
	if *end != "" {
		t, err := time.Parse(time.RFC3339, *end)
		if err != nil {
			return err
		}
		c.End = t
	}
	msgs := Generate(c)
	w := io.Writer(os.Stdout)
	if *out != "-" {
		f, err := os.Create(*out)
		if err != nil {
			return err
		}
		defer f.Close()
		w = f
	}
	fmt.Fprintf(os.Stderr, "gen: %d messages (%d tx, %d nodes, %d observers, end %s)\n", len(msgs), c.Tx, c.Nodes, c.Observers, c.End.Format(time.RFC3339))
	return writeMessages(w, msgs)
}
