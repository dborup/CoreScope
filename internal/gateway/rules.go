// Package gateway holds what CoreScope's server and ingestor share for the
// gateway downlink (docs/specs/gateway-downlink.md): the packet rules (§4),
// the queue file the read-only server hands to the ingestor, and the MQTT
// message shapes (§3, §6).
//
// The packet rules check form only. The contents are encrypted, so nothing
// here can tell a CLI command from a chat message. The same rules run in
// the observer firmware, against the same vector file (testdata).
package gateway

import (
	"encoding/hex"
	"strings"
)

// Firmware limits (MeshCore src/MeshCore.h, src/Packet.h).
const (
	MaxTransUnit     = 255
	MaxPathSize      = 64
	MaxPacketPayload = 184
)

// Route types (header bits 0-1).
const (
	RouteTransportFlood  = 0
	RouteFlood           = 1
	RouteDirect          = 2
	RouteTransportDirect = 3
)

// Payload types (header bits 2-5) a downlink may carry.
const (
	PayloadReq     = 0x00
	PayloadTxtMsg  = 0x02
	PayloadAnonReq = 0x07
	PayloadPath    = 0x08
)

// Reason says why a packet is refused. OK means it passed. The values are
// the contract's reason strings, so they can be shown and logged as is.
type Reason string

const (
	OK              Reason = ""
	ReasonBadPacket Reason = "bad_packet"
	ReasonType      Reason = "type"
	ReasonRoute     Reason = "route"
	// ReasonBadHex is CoreScope's own: the request's tx is not hex at all.
	ReasonBadHex Reason = "bad_hex"
)

// Info is what the rules learned about an allowed packet.
type Info struct {
	Route       int
	PayloadType int
	Hops        int
	HashSize    int
	Len         int
	Flood       bool
	// DestHash is the first payload byte: the first byte of the target's key.
	DestHash byte
	// SrcHash is the second payload byte, for every type but ANON_REQ.
	SrcHash byte
	// SenderKey is the sender's public key (64 uppercase hex), which an
	// ANON_REQ carries in clear. Empty for other types.
	SenderKey string
}

// Check applies the contract's packet rules (§4) in order; the first rule
// that fails gives the reason.
func Check(tx []byte) (Info, Reason) {
	var info Info
	// 1. Header: version bits 0, at most MaxTransUnit bytes.
	if len(tx) < 2 || len(tx) > MaxTransUnit || tx[0]>>6 != 0 {
		return info, ReasonBadPacket
	}
	info.Len = len(tx)
	info.Route = int(tx[0] & 0x03)
	info.PayloadType = int(tx[0]>>2) & 0x0f

	// 2. Payload type.
	switch info.PayloadType {
	case PayloadReq, PayloadTxtMsg, PayloadAnonReq, PayloadPath:
	default:
		return info, ReasonType
	}

	// 3. Route: DIRECT for all; FLOOD and TRANSPORT_FLOOD for ANON_REQ only.
	switch info.Route {
	case RouteDirect:
	case RouteFlood, RouteTransportFlood:
		if info.PayloadType != PayloadAnonReq {
			return info, ReasonRoute
		}
		info.Flood = true
	default:
		return info, ReasonRoute
	}

	// 4. Path: hash-size code not 3, path bytes present and at most
	// MaxPathSize, and a flood has no hops yet.
	i := 1
	if info.Route == RouteTransportFlood {
		i += 4 // transport codes
	}
	if len(tx) <= i {
		return info, ReasonBadPacket
	}
	pathLen := tx[i]
	i++
	code := int(pathLen >> 6)
	if code == 3 {
		return info, ReasonBadPacket
	}
	info.Hops = int(pathLen & 0x3f)
	info.HashSize = code + 1
	pathBytes := info.Hops * info.HashSize
	if pathBytes > MaxPathSize || len(tx) < i+pathBytes {
		return info, ReasonBadPacket
	}
	if info.Flood && info.Hops != 0 {
		return info, ReasonBadPacket
	}
	i += pathBytes

	// 5. Payload: at most MaxPacketPayload, whole AES blocks after the MAC.
	payload := tx[i:]
	head := 4 // dest, src, 2-byte MAC
	if info.PayloadType == PayloadAnonReq {
		head = 35 // dest, 32-byte sender key, 2-byte MAC
	}
	if len(payload) > MaxPacketPayload || len(payload) < head+16 || (len(payload)-head)%16 != 0 {
		return info, ReasonBadPacket
	}
	info.DestHash = payload[0]
	if info.PayloadType == PayloadAnonReq {
		info.SenderKey = strings.ToUpper(hex.EncodeToString(payload[1:33]))
	} else {
		info.SrcHash = payload[1]
	}
	return info, OK
}

// PayloadResponse is RESPONSE, which a downlink never carries but which
// shares REQ's layout (TypeVariants).
const PayloadResponse = 0x01

// TypeVariants returns tx under every payload type that shares its layout
// and its decrypt path in the firmware, so "seen before" can check them all.
// REQ, RESPONSE, TXT_MSG and PATH are all dest hash | src hash | MAC |
// ciphertext and are opened by the same code (Mesh::onRecvPacket), and the
// MAC covers only the ciphertext (Utils::encryptThenMAC): a packet heard as
// one of them can be replayed as any other. Other types (ANON_REQ) return tx
// alone. The copies share nothing with tx.
func TypeVariants(tx []byte) [][]byte {
	if len(tx) == 0 {
		return nil
	}
	switch int(tx[0]>>2) & 0x0f {
	case PayloadReq, PayloadResponse, PayloadTxtMsg, PayloadPath:
	default:
		return [][]byte{append([]byte(nil), tx...)}
	}
	out := make([][]byte, 0, 4)
	for _, t := range []byte{PayloadReq, PayloadResponse, PayloadTxtMsg, PayloadPath} {
		c := append([]byte(nil), tx...)
		c[0] = c[0]&^0x3c | t<<2
		out = append(out, c)
	}
	return out
}

// PathHex is the path of a packet Check allowed, as lowercase hex: its
// hops' hashes in order, "" for none (the server reads the hop
// of a packet sent through a repeater in between). Check allows hops on
// DIRECT only, whose path follows the header and the path length byte.
func PathHex(tx []byte, info Info) string {
	n := info.Hops * info.HashSize
	if len(tx) < 2+n {
		return "" // not the packet info is of
	}
	return hex.EncodeToString(tx[2 : 2+n])
}

// CheckHex decodes a hex packet (either case) and checks it.
func CheckHex(s string) ([]byte, Info, Reason) {
	if s == "" || len(s)%2 != 0 {
		return nil, Info{}, ReasonBadHex
	}
	tx, err := hex.DecodeString(s)
	if err != nil {
		return nil, Info{}, ReasonBadHex
	}
	info, reason := Check(tx)
	return tx, info, reason
}
