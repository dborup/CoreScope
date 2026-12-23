package gateway

// Background telemetry: MeshView's own key asks a repeater for its
// status and sensors. The owner grants that key read access on the repeater
// (`setperm <key> 1`): applyPermissions stores it in the ACL with
// its shared secret, saved to flash, so requests need no login
// (src/helpers/ClientACL.cpp). There is no guest fallback.
//
// What the firmware does with such a client (examples/simple_repeater/
// MyMesh.cpp):
//   - a REQ is answered with tag | data (handleRequest). The first byte
//     after the type is the inverse of a sensor mask (GET_TELEMETRY_DATA):
//     0 asks for every sensor its permission allows; a guest gets only the
//     base voltage and MCU temperature whatever it asks;
//   - a client with no out_path is answered by flood; a PATH from it stores
//     out_path in its ACL entry and later answers go direct.
// The layouts here are the ones public/mesh-remote.js builds and reads,
// checked against the same firmware vectors.

import (
	"bytes"
	"encoding/binary"
	"errors"
	"math"
)

// Request types (MyMesh.cpp) and other constants the packets use.
const (
	ReqTypeGetStatus     = 0x01
	ReqTypeGetTelemetry  = 0x03
	ReqTypeGetNeighbours = 0x06
	ReqTypeGetOwnerInfo  = 0x07
	pathNoExtra          = 0xFF // createPathReturn's dummy extra type
	repeaterStatsSize    = 56
)

// noHops is the path length byte of every packet built here: no
// hops, hash-size code 1 (2-byte hashes) in bits 6-7. A DIRECT packet with
// no hops is taken by whoever hears it whatever the code (Mesh.cpp:
// getPathHashCount() == 0), but a repeater that floods its answer gives it
// the request's hash size (simple_repeater/MyMesh.cpp sendFloodReply(…,
// packet->getPathHashSize())), so 1-byte hashes would make a flooded
// answer, and the path learned from it, ambiguous. As the way back inside a
// PATH or a clock request the repeater stores the byte and sends its DIRECT
// answers with it. public/mesh-remote.js NO_HOPS is the same.
const noHops = 0x40

// routeHashSize is a route's hash width: the 2-byte hashes noHops names.
const routeHashSize = 2

// MaxRouteHops is the most hops a route may have (gateway.maxHops 0
// to 4). The firmware takes up to 32 at 2-byte
// hashes (MAX_PATH_SIZE 64); each hop is one more send each way and one
// more chance to lose the answer.
const MaxRouteHops = 4

// Route is the way a packet goes to its target and the way back its answer
// takes: no hops (the zero Route), or a chain of up to
// MaxRouteHops repeaters in between, each named by the first routeHashSize
// bytes of its key, in order from the observer. A repeater sends on a
// DIRECT packet whose next hash is its own, without that hash (Mesh.cpp
// onRecvPacket: isHashMatch, removeSelfFromPath), so the target gets it with
// no hops left. The way back is the chain reversed: the target sends its
// answer DIRECT along it, through the repeater nearest to it first.
// public/mesh-remote.js takes the same route as {hashSize: 2, hops:
// ['<4 hex>', ...]}, and MeshRemote.loginRoutes reverses it for the way
// back.
type Route struct {
	Hops []byte
}

// hops is the route's hops, or an error for a route the builders refuse.
func (r Route) hops() ([][]byte, error) {
	if len(r.Hops)%routeHashSize != 0 || len(r.Hops) > MaxRouteHops*routeHashSize {
		return nil, errors.New("a route has up to 4 hops of 2 bytes")
	}
	hops := make([][]byte, 0, len(r.Hops)/routeHashSize)
	for i := 0; i < len(r.Hops); i += routeHashSize {
		hops = append(hops, r.Hops[i:i+routeHashSize])
	}
	return hops, nil
}

// encodePath is a path length byte at 2-byte hashes and the hops after it.
func encodePath(hops [][]byte) []byte {
	return append([]byte{noHops | byte(len(hops))}, bytes.Join(hops, nil)...)
}

// path is the way there, the packet's own path: the hops in order.
func (r Route) path() ([]byte, error) {
	hops, err := r.hops()
	if err != nil {
		return nil, err
	}
	return encodePath(hops), nil
}

// back is the way back inside a PATH or a clock request: the hops in
// reverse order. One hop is its own reverse.
func (r Route) back() ([]byte, error) {
	hops, err := r.hops()
	if err != nil {
		return nil, err
	}
	for i, j := 0, len(hops)-1; i < j; i, j = i+1, j-1 {
		hops[i], hops[j] = hops[j], hops[i]
	}
	return encodePath(hops), nil
}

// The neighbours request: the strongest first, each with a
// 6-byte key prefix. The firmware fills a 130-byte results buffer with
// prefix | heard seconds ago (4) | SNR (1), so one answer holds 11.
const (
	NeighbourPrefixLen         = 6
	NeighboursPerAnswer        = 11
	neighboursOrderByStrongest = 2
	neighbourEntrySize         = NeighbourPrefixLen + 4 + 1
)

// packetHeader packs a packet header: version 0, payload type, route type.
func packetHeader(payloadType, route int) byte { return byte(payloadType&0x0F)<<2 | byte(route&0x03) }

// sealDatagram is dest hash | src hash | MAC | ciphertext.
func sealDatagram(me *Identity, target, secret, plain []byte) ([]byte, error) {
	sealed, err := EncryptThenMAC(secret, plain)
	if err != nil {
		return nil, err
	}
	return append([]byte{target[0], me.PubKey[0]}, sealed...), nil
}

// BuildRequest is a REQ sent DIRECT along route: with no hops only a
// repeater that hears the observer directly takes it, along a chain each
// repeater in it sends it on to the next. Plaintext: tag | type | parameters | 4 random bytes,
// where the parameters are 0 0 0 0 (for the sensors: every one the
// permission allows) except for GET_NEIGHBOURS: version 0 | count | offset
// (2, LE) | order | prefix length. Either way it is one cipher block. tag
// must rise for this key. The answer comes back along the way the target
// keeps for our key (a PATH sets it).
func BuildRequest(me *Identity, target, secret []byte, route Route, tag uint32, reqType byte, rand4 []byte) ([]byte, error) {
	if len(target) != PubKeySize || len(rand4) != 4 {
		return nil, errors.New("a request needs the target's key and 4 random bytes")
	}
	path, err := route.path()
	if err != nil {
		return nil, err
	}
	params := []byte{0, 0, 0, 0}
	if reqType == ReqTypeGetNeighbours {
		params = []byte{0, NeighboursPerAnswer, 0, 0, neighboursOrderByStrongest, NeighbourPrefixLen}
	}
	plain := binary.LittleEndian.AppendUint32(nil, tag)
	plain = append(append(append(plain, reqType), params...), rand4...)
	payload, err := sealDatagram(me, target, secret, plain)
	if err != nil {
		return nil, err
	}
	return append(append([]byte{packetHeader(PayloadReq, RouteDirect)}, path...), payload...), nil
}

// BuildPath tells the target the way back to us and is sent DIRECT along
// route: with no hops the observer hears the target directly, along a chain
// through its repeaters. Plaintext: path length | the way back (route
// reversed) | no extra | 4 random bytes. The target keeps the way for our
// key (onPeerPathRecv) and sends its later answers along it.
func BuildPath(me *Identity, target, secret []byte, route Route, rand4 []byte) ([]byte, error) {
	if len(target) != PubKeySize || len(rand4) != 4 {
		return nil, errors.New("a path needs the target's key and 4 random bytes")
	}
	path, err := route.path()
	if err != nil {
		return nil, err
	}
	back, err := route.back()
	if err != nil {
		return nil, err
	}
	plain := append(append(back, pathNoExtra), rand4...)
	payload, err := sealDatagram(me, target, secret, plain)
	if err != nil {
		return nil, err
	}
	return append(append([]byte{packetHeader(PayloadPath, RouteDirect)}, path...), payload...), nil
}

// AnonReqTypeBasic is ANON_REQ_TYPE_BASIC: the repeater's
// clock and whether its forwarding is off. It is the same byte as
// ReqTypeGetTelemetry, so an answer is read by the kind of request it
// answers, never by this byte.
const AnonReqTypeBasic = 0x03

// BuildAnonBasic is the clock request: an ANON_REQ sent DIRECT along route,
// dest hash | our whole key (in clear) | MAC | one cipher block. Plaintext:
// tag | type | reply path length | reply path, the route reversed, so the
// answer comes DIRECT back along it (MyMesh.cpp onAnonDataRecv,
// handleAnonClockReq: sendDirect along the reply path).
// The repeater answers it only DIRECT, needs no ACL entry for it and stores
// nothing. It is the packet public/mesh-remote.js buildAnonRequest makes for
// the browser's ping.
func BuildAnonBasic(me *Identity, target, secret []byte, route Route, tag uint32) ([]byte, error) {
	if len(target) != PubKeySize {
		return nil, errors.New("a clock request needs the target's key")
	}
	path, err := route.path()
	if err != nil {
		return nil, err
	}
	back, err := route.back()
	if err != nil {
		return nil, err
	}
	plain := append(append(binary.LittleEndian.AppendUint32(nil, tag), AnonReqTypeBasic), back...)
	sealed, err := EncryptThenMAC(secret, plain)
	if err != nil {
		return nil, err
	}
	out := append(append(append([]byte{packetHeader(PayloadAnonReq, RouteDirect)}, path...), target[0]), me.PubKey[:]...)
	return append(out, sealed...), nil
}

// Clock is a clock answer: the repeater's clock in seconds, and whether it
// said its forwarding is off.
type Clock struct {
	Clock         uint32
	ForwardingOff bool
}

// clockForwardingOff is handleAnonClockReq's "is disabled" feature bit.
const clockForwardingOff = 0x80

// ParseClock reads a clock answer: tag | clock (4) | features (1). complete
// is false when what follows is not all zero: a cipher block from somewhere
// else (spec §10).
func ParseClock(response []byte) (c Clock, complete, ok bool) {
	if len(response) < 9 {
		return Clock{}, false, false
	}
	c = Clock{Clock: binary.LittleEndian.Uint32(response[4:]), ForwardingOff: response[8]&clockForwardingOff != 0}
	return c, allZero(response[9:]), true
}

// Reply is an answer from the target to our key.
type Reply struct {
	Response []byte // tag | data, with the cipher's zero padding
	Flood    bool   // it came by flood: the target has no route to us
	Hops     int    // hops a flooded copy took, or a DIRECT copy has still to go
	// Path is the copy's path as heard, Hops hashes of HashSize bytes. A
	// DIRECT copy the target sent itself carries the way it keeps for our
	// key; a repeater on that way sends it on without its own hash.
	Path     []byte
	HashSize int
}

// ReadReply opens a heard packet when it is the target's RESPONSE, or a PATH
// return carrying a RESPONSE, sent to our key. Anything else, or a packet
// that fails the MAC, gives nil. The caller still matches the tag.
func ReadReply(raw []byte, me *Identity, target, secret []byte) *Reply {
	if len(raw) < 2 || raw[0]>>6 != 0 || len(target) != PubKeySize {
		return nil
	}
	route := int(raw[0] & 0x03)
	ptype := int(raw[0]>>2) & 0x0F
	i := 1
	if route == RouteTransportFlood || route == RouteTransportDirect {
		i += 4
	}
	if i >= len(raw) {
		return nil
	}
	hashSize := int(raw[i]>>6) + 1
	hops := int(raw[i] & 0x3F)
	if hashSize > 3 {
		return nil
	}
	pathAt := i + 1
	i += 1 + hops*hashSize
	if i+2 > len(raw) {
		return nil
	}
	path := raw[pathAt:i]
	payload := raw[i:]
	if payload[0] != me.PubKey[0] || payload[1] != target[0] {
		return nil
	}
	if ptype != PayloadResponse && ptype != PayloadPath {
		return nil
	}
	plain, ok := MACThenDecrypt(secret, payload[2:])
	if !ok {
		return nil
	}
	r := &Reply{Flood: route == RouteFlood || route == RouteTransportFlood, Hops: hops, Path: path, HashSize: hashSize}
	if ptype == PayloadResponse {
		r.Response = plain
		return r
	}
	// A PATH return: path_len | path | extra type | extra.
	if len(plain) < 2 {
		return nil
	}
	ps := int(plain[0]>>6) + 1
	end := 1 + int(plain[0]&0x3F)*ps
	if ps > 3 || end >= len(plain) || plain[end]&0x0F != PayloadResponse {
		return nil
	}
	r.Response = plain[end+1:]
	return r
}

// Tag is the first four bytes of an answer: the request's tag.
func Tag(response []byte) (uint32, bool) {
	if len(response) < 4 {
		return 0, false
	}
	return binary.LittleEndian.Uint32(response), true
}

// Reading is one value from an answer: a status counter or a sensor.
type Reading struct {
	Name    string
	Channel int
	Value   float64
}

// Status readings: a GET_STATUS answer's RepeaterStats. The
// values are on channel 0, which MeshCore's sensor channels (from 1) never
// use. The battery is the sensors' own reading: the same
// board.getBattMilliVolts() they report as the voltage on TELEM_CHANNEL_SELF,
// so the status's hourly reading joins their graph.
const (
	StatUptime     = "uptime_secs"
	StatNoiseFloor = "noise_floor_dbm"
	StatLastRSSI   = "last_rssi_dbm" // of the last packet received
	StatLastSNR    = "last_snr_db"
	StatTxQueue    = "tx_queue" // packets waiting to go out
	// StatErrFlags is the radio's error flags since it started or its stats
	// were cleared (Dispatcher.h ERR_EVENT_*), a bit field, not a count.
	StatErrFlags = "radio_error_flags"

	// Rates between two answers of one run: the airtime as a share of the
	// time, in percent; the counters per hour.
	StatTxAirPct          = "tx_air_pct"
	StatRxAirPct          = "rx_air_pct"
	StatRecvPerHour       = "recv_per_hour"
	StatSentPerHour       = "sent_per_hour"
	StatRecvFloodPerHour  = "recv_flood_per_hour"
	StatRecvDirectPerHour = "recv_direct_per_hour"
	StatSentFloodPerHour  = "sent_flood_per_hour"
	StatSentDirectPerHour = "sent_direct_per_hour"
	StatFloodDupsPerHour  = "flood_dups_per_hour"
	StatDirectDupsPerHour = "direct_dups_per_hour"
	StatRecvErrorsPerHour = "recv_errors_per_hour"
)

// SensorVoltage and SelfChannel name the battery reading as the sensors
// report it (GET_TELEMETRY_DATA, TELEM_CHANNEL_SELF).
const (
	SensorVoltage = "voltage"
	SelfChannel   = 1
)

// A battery of 0 mV is the firmware's reading on a board without one
// (ESP32Board.h without PIN_VBAT_READ: "not supported"), in the status and
// as the sensors' own voltage alike. It is no reading, not 0 V, so
// neither stores it.

const (
	// StatusSlackSecs is how far the repeater's uptime between two answers
	// may differ from the time that passed here: answers arrive seconds
	// late. Any further, the repeater restarted in between (or its uptime
	// is not to be trusted), and there is no rate.
	StatusSlackSecs = 120
	// StatusMinSpanSecs is the shortest span worth a rate: the airtime
	// counters count whole seconds.
	StatusMinSpanSecs = 600
)

// StatusSample is RepeaterStats (examples/simple_repeater/MyMesh.h), every
// field. The counters count from the repeater's start: the airtimes in
// seconds of a millisecond count that wraps at 2^32 ms, the duplicates up
// to 0xFFFF and no further; `clear stats` clears the packet counts and the
// error flags, not the airtimes.
type StatusSample struct {
	BattMilliVolts, TxQueue                      uint16
	NoiseFloor, LastRSSI                         int16
	Recv, Sent, TxAir, Uptime                    uint32
	SentFlood, SentDirect, RecvFlood, RecvDirect uint32
	ErrFlags                                     uint16
	LastSNRx4                                    int16 // the SNR × 4
	DirectDups, FloodDups                        uint16
	RxAir, RecvErrors                            uint32
}

// DecodeStatus reads RepeaterStats, exactly 56 bytes.
func DecodeStatus(b []byte) (StatusSample, bool) {
	if len(b) != repeaterStatsSize {
		return StatusSample{}, false
	}
	le := binary.LittleEndian
	return StatusSample{
		BattMilliVolts: le.Uint16(b[0:]),
		TxQueue:        le.Uint16(b[2:]),
		NoiseFloor:     int16(le.Uint16(b[4:])),
		LastRSSI:       int16(le.Uint16(b[6:])),
		Recv:           le.Uint32(b[8:]),
		Sent:           le.Uint32(b[12:]),
		TxAir:          le.Uint32(b[16:]),
		Uptime:         le.Uint32(b[20:]),
		SentFlood:      le.Uint32(b[24:]),
		SentDirect:     le.Uint32(b[28:]),
		RecvFlood:      le.Uint32(b[32:]),
		RecvDirect:     le.Uint32(b[36:]),
		ErrFlags:       le.Uint16(b[40:]),
		LastSNRx4:      int16(le.Uint16(b[42:])),
		DirectDups:     le.Uint16(b[44:]),
		FloodDups:      le.Uint16(b[46:]),
		RxAir:          le.Uint32(b[48:]),
		RecvErrors:     le.Uint32(b[52:]),
	}, true
}

// ParseStatus reads a GET_STATUS answer: tag | RepeaterStats (56 bytes,
// MyMesh.cpp handleRequest), and hands back a copy of the stats as they
// came. complete is false when what follows them is not all zero: a cipher
// block from somewhere else (spec §10), or a newer firmware's longer stats,
// which are not read until this knows them.
func ParseStatus(response []byte) (stats []byte, complete, ok bool) {
	if len(response) < 4+repeaterStatsSize {
		return nil, false, false
	}
	stats = append([]byte(nil), response[4:4+repeaterStatsSize]...)
	complete = true
	for _, c := range response[4+repeaterStatsSize:] {
		if c != 0 {
			complete = false
		}
	}
	return stats, complete, true
}

// Readings are the values an answer stores. The counters are kept apart,
// for the next answer's rates.
func (s StatusSample) Readings() []Reading {
	var out []Reading
	if s.BattMilliVolts != 0 {
		out = append(out, Reading{Name: SensorVoltage, Channel: SelfChannel, Value: float64(s.BattMilliVolts) / 1000})
	}
	return append(out, []Reading{
		{Name: StatUptime, Value: float64(s.Uptime)},
		{Name: StatNoiseFloor, Value: float64(s.NoiseFloor)},
		{Name: StatLastRSSI, Value: float64(s.LastRSSI)},
		{Name: StatLastSNR, Value: float64(s.LastSNRx4) / 4},
		{Name: StatTxQueue, Value: float64(s.TxQueue)},
		{Name: StatErrFlags, Value: float64(s.ErrFlags)},
	}...)
}

// StatusRates works out the airtime shares and the counters' rates between
// two samples, over the repeater's own uptime between them, so a late
// answer does not skew them. There is none when the repeater restarted in
// between or the span is too short. A counter that fell (cleared or
// wrapped) has no rate, nor a duplicate count that reached 0xFFFF; the
// others do. A counter cleared and risen past its old value in between is
// not seen.
func StatusRates(prev StatusSample, prevAt int64, cur StatusSample, at int64) ([]Reading, bool) {
	up := int64(cur.Uptime) - int64(prev.Uptime)
	wall := at - prevAt
	if up < StatusMinSpanSecs || wall <= 0 || up < wall-StatusSlackSecs || up > wall+StatusSlackSecs {
		return nil, false
	}
	span := float64(up)
	out := make([]Reading, 0, 11)
	add := func(name string, p, c uint32, per float64) {
		if c >= p {
			out = append(out, Reading{Name: name, Value: float64(c-p) / span * per})
		}
	}
	dups := func(name string, p, c uint16) {
		if c != math.MaxUint16 {
			add(name, uint32(p), uint32(c), 3600)
		}
	}
	add(StatTxAirPct, prev.TxAir, cur.TxAir, 100)
	add(StatRxAirPct, prev.RxAir, cur.RxAir, 100)
	add(StatRecvPerHour, prev.Recv, cur.Recv, 3600)
	add(StatSentPerHour, prev.Sent, cur.Sent, 3600)
	add(StatRecvFloodPerHour, prev.RecvFlood, cur.RecvFlood, 3600)
	add(StatRecvDirectPerHour, prev.RecvDirect, cur.RecvDirect, 3600)
	add(StatSentFloodPerHour, prev.SentFlood, cur.SentFlood, 3600)
	add(StatSentDirectPerHour, prev.SentDirect, cur.SentDirect, 3600)
	dups(StatFloodDupsPerHour, prev.FloodDups, cur.FloodDups)
	dups(StatDirectDupsPerHour, prev.DirectDups, cur.DirectDups)
	add(StatRecvErrorsPerHour, prev.RecvErrors, cur.RecvErrors, 3600)
	return out, true
}

// lppType is one Cayenne LPP type: name, size, divisor, signed.
type lppType struct {
	name   string
	size   int
	mult   float64
	signed bool
}

var lppTypes = map[byte]lppType{
	0: {"digital_in", 1, 1, false}, 1: {"digital_out", 1, 1, false},
	2: {"analog_in", 2, 100, true}, 3: {"analog_out", 2, 100, true},
	100: {"generic", 4, 1, false}, 101: {"luminosity", 2, 1, false}, 102: {"presence", 1, 1, false},
	103: {"temperature", 2, 10, true}, 104: {"humidity", 1, 2, false}, 113: {"accelerometer", 6, 1000, true},
	115: {"pressure", 2, 10, false}, 116: {SensorVoltage, 2, 100, true}, 117: {"current", 2, 1000, true},
	118: {"frequency", 4, 1, false}, 120: {"percentage", 1, 1, false}, 121: {"altitude", 2, 1, true},
	125: {"concentration", 2, 1, false}, 128: {"power", 2, 1, false}, 130: {"distance", 4, 1000, false},
	131: {"energy", 4, 1000, false}, 132: {"direction", 2, 1, false}, 133: {"time", 4, 1, false},
	134: {"gyrometer", 6, 100, true}, 135: {"colour", 3, 1, false}, 136: {"gps", 9, 1, true},
	142: {"switch", 1, 1, false},
}

// lppValue is CayenneLPP::getValue: big-endian, two's complement if signed.
func lppValue(b []byte, size int, mult float64, signed bool) float64 {
	var v int64
	for i := 0; i < size; i++ {
		v = v<<8 | int64(b[i])
	}
	if signed && v >= 1<<(size*8-1) {
		v -= 1 << (size * 8)
	}
	return float64(v) / mult
}

// ParseTelemetry reads a GET_TELEMETRY_DATA answer: tag | Cayenne LPP. It
// keeps the single-value fields (the multi-value ones, GPS, axes and colour,
// are not graphed). complete is false when an unknown or cut-off field
// stopped the decoding, or when what follows the fields is not all zero;
// the fields before are kept. MeshCore numbers its channels from 1, so a
// channel byte 0 starts the cipher's zero padding. A sealed answer can only
// end in that padding: anything else there is a cipher block from somewhere
// else (spec §10), so the ingestor stores only complete answers.
func ParseTelemetry(response []byte) (readings []Reading, complete bool, ok bool) {
	if len(response) < 4 {
		return nil, false, false
	}
	b := response[4:]
	i := 0
	for i+2 <= len(b) {
		ch := b[i]
		if ch == 0 {
			break
		}
		t, known := lppTypes[b[i+1]]
		if !known || i+2+t.size > len(b) {
			return readings, false, true
		}
		at := i + 2
		v := lppValue(b[at:], t.size, t.mult, t.signed)
		switch {
		case b[i+1] == 136 || b[i+1] == 113 || b[i+1] == 134 || b[i+1] == 135:
		case t.name == SensorVoltage && ch == SelfChannel && v == 0: // no battery
		default:
			readings = append(readings, Reading{Name: t.name, Channel: int(ch), Value: v})
		}
		i = at + t.size
	}
	for ; i < len(b); i++ {
		if b[i] != 0 {
			return readings, false, true
		}
	}
	return readings, true, true
}

// Neighbour is one repeater a repeater hears directly, from its own table
// (MyMesh.cpp putNeighbour: zero-hop adverts of repeaters only).
type Neighbour struct {
	Prefix    []byte  // the first NeighbourPrefixLen bytes of its key
	HeardSecs uint32  // how long before the answer it was last heard, by the repeater's clock
	SNR       float64 // of that advert, dB
}

// ParseNeighbours reads a GET_NEIGHBOURS answer: tag | total (i16) | count
// (u16) | count × (prefix | heard seconds ago (u32) | SNR ×4 (i8)), all
// little-endian. total is how many the repeater keeps. An answer with more
// results than its total or than one answer holds, or cut off, is not
// read. complete is false when what follows the results is not all zero.
func ParseNeighbours(response []byte) (total int, list []Neighbour, complete, ok bool) {
	if len(response) < 8 {
		return 0, nil, false, false
	}
	le := binary.LittleEndian
	total = int(int16(le.Uint16(response[4:])))
	count := int(le.Uint16(response[6:]))
	end := 8 + count*neighbourEntrySize
	if total < count || count > NeighboursPerAnswer || end > len(response) {
		return 0, nil, false, false
	}
	list = make([]Neighbour, count)
	for i := range list {
		e := response[8+i*neighbourEntrySize:]
		list[i] = Neighbour{
			Prefix:    append([]byte(nil), e[:NeighbourPrefixLen]...),
			HeardSecs: le.Uint32(e[NeighbourPrefixLen:]),
			SNR:       float64(int8(e[NeighbourPrefixLen+4])) / 4,
		}
	}
	return total, list, allZero(response[end:]), true
}

// MaxFirmwareLen bounds the firmware version kept from an owner answer.
const MaxFirmwareLen = 32

// ParseOwnerInfo reads a GET_OWNER_INFO answer: tag | firmware version \n
// node name \n owner text (sprintf, no NUL), then the cipher's zero
// padding. Only the version is read, and only one of 1 to MaxFirmwareLen
// printable ASCII characters without a space; the name and the owner's
// text are not kept. complete is false when what follows the text is not
// all zero.
func ParseOwnerInfo(response []byte) (firmware string, complete, ok bool) {
	if len(response) < 4 {
		return "", false, false
	}
	b := response[4:]
	text := b
	if nul := bytes.IndexByte(b, 0); nul >= 0 {
		text = b[:nul]
	}
	nl := bytes.IndexByte(text, '\n')
	if nl < 1 || nl > MaxFirmwareLen {
		return "", false, false
	}
	for _, c := range text[:nl] {
		if c < 0x21 || c > 0x7E {
			return "", false, false
		}
	}
	return string(text[:nl]), allZero(b[len(text):]), true
}

func allZero(b []byte) bool {
	for _, c := range b {
		if c != 0 {
			return false
		}
	}
	return true
}
