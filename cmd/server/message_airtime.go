package main

import (
	"sort"
	"strconv"
	"strings"

	"github.com/meshcore-analyzer/packetpath"
)

// message_airtime.go — #2067: what one channel message cost on the air,
// "at least". Channels shows it under every message ("airtime at least
// 189 s"): (relayHashCount + 1) × the time on air of minFrameBytes
// (/api/config/client frameAirtimeMs, analytics.loraPreset), the 1 being
// the sender's own sending (a message that was heard was sent once).
//
// relayHashCount is the number of different hop hashes in the paths of the
// message's flood copies (observations.path_json), resolved or not, of the
// width the sender set (the width of most of those hashes). A flood
// forwarder appends its own hash before it retransmits (firmware Mesh.cpp
// routeRecvPacket), so every hash in a flood path is a repeater that sent
// the message, and two different hashes of one width are two different
// repeaters: a true minimum. Several repeaters sharing a one-byte hash make
// it lower, never higher.
//
// What can still make a hash count that no repeater sent is a byte changed
// on the way. A hash that only one observer saw and that matches no
// repeater a visitor may see (visibleRelayHashes) is left out. A hidden
// repeater counts as no repeater there, so whether such a hash is counted
// never tells whether a hidden node has that prefix; seen by two observers,
// a hash counts whatever it matches.
//
// minFrameBytes is the frame without any path hash: the frame the sender
// sends, and shorter than any repeater's (each adds its hash).
//
// The cost page (Tools › What does a message cost?, Relay Airtime Share)
// counts differently: the repeaters the ingestor recognised in the paths
// (resolved_path), times the stored frame, without the sender.
//
// #2092: only copies received by flood (route 0 or 1) count. One content
// hash can be heard by flood and by direct (the ingestor groups copies by
// content), and a direct copy's path is the route still to go: it does not
// say who sent the message on. Each copy is classified on its own, by the
// rule of Heard By (txRoute.wireRouteType): its own frame header, else
// unknown when the transmission was seen both ways (no evidence of a
// forward), else the transmission's route type. A message without a flood
// copy has no figure. The stored frame is only the first copy's, so neither
// the figure nor its frame may depend on its route: the frame comes from
// the part every copy shares (messageBareFrameBytes), the hash width from
// the flood paths themselves (hopTally.count).

// transportCodeBytes is the size of the transport codes a TRANSPORT_FLOOD
// or TRANSPORT_DIRECT frame carries after its header.
const transportCodeBytes = 4

// messageBareFrameBytes is a stored frame of frameBytes bytes that starts
// with rawHexHead (at least its header, transport codes and path byte: 12
// hex characters) without its path hashes and transport codes: header,
// path byte and payload, the same in every copy of the message whatever
// its route. ok is false for an unreadable path byte, the reserved hash
// size, a path longer than the frame or a frame no radio sends.
func messageBareFrameBytes(rawHexHead string, frameBytes int) (int, bool) {
	route, pb, ok := packetpath.PathByte(rawHexHead)
	if !ok {
		return 0, false
	}
	width := int(pb>>6) + 1
	if width > 3 {
		return 0, false
	}
	codes := 0
	if packetpath.IsTransportRoute(route) {
		codes = transportCodeBytes
	}
	pathBytes := int(pb&63) * width
	if frameBytes < 2+codes+pathBytes { // header and path byte
		return 0, false
	}
	n := frameBytes - codes - pathBytes
	if n > channelFrameMaxBytes {
		return 0, false
	}
	return n, true
}

// relayHashKnown reports whether a hop hash (lower-case hex) matches a
// repeater a visitor may see.
type relayHashKnown func(hash string) bool

// visibleRelayHashes is relayHashKnown over the store's repeaters (pm: the
// nodes that can appear in a path), hidden ones left out; nil without a node
// list, and then no hash is known.
func visibleRelayHashes(pm *prefixMap, hidden *hiddenPredicate) relayHashKnown {
	if pm == nil {
		return nil
	}
	return func(hash string) bool {
		for _, n := range pm.m[hash] {
			if !hidden.hidesIdentity(n.PublicKey, n.Name) {
				return true
			}
		}
		return false
	}
}

// hopTallyMaxHashes bounds one message's tally. A path holds at most 64
// hashes; past the bound the count stops growing, which keeps it a minimum.
const hopTallyMaxHashes = 1024

// hopSight is one hash of a message and the observer that first saw it
// (observerTag); observer 0 means two or more observers saw it. hash holds
// the hash width (1–3 bytes) in its top byte and the hash below it.
type hopSight struct{ hash, observer uint32 }

// hopTally is one message's flood evidence: whether it has a flood copy,
// and the different hop hashes of those copies' paths, sorted by width and
// hash. The message list builds one per message from the rows it reads,
// the store one per live message (liveHopTallies). Adding a copy twice
// changes nothing; the order of the copies changes nothing.
type hopTally struct {
	// route is the transmission's route state the copies were classified
	// under: a copy without a frame of its own is classified by it, so a
	// live tally built under another state is built again.
	route txRoute
	// flood: a copy was received by flood. plain: such a copy may have been
	// sent without transport codes (FLOOD, or a copy without a frame of its
	// own in a transmission also seen as FLOOD).
	flood, plain bool
	sights       []hopSight
}

func newHopTally(route txRoute) *hopTally { return &hopTally{route: route} }

// messageObserverKey is the observer a copy counts for, as the message list
// keys observers: its key, else its name.
func messageObserverKey(id, name string) string {
	if k := strings.ToLower(strings.TrimSpace(id)); k != "" {
		return k
	}
	return name
}

// observerTag is a small tag for an observer key (messageObserverKey):
// FNV-1a, never 0; every copy without an observer has one tag. Two observers
// with one tag count as one, which can only leave a hash out.
func observerTag(key string) uint32 {
	if key == "" {
		return 1
	}
	h := uint32(2166136261)
	for i := 0; i < len(key); i++ {
		h ^= uint32(key[i])
		h *= 16777619
	}
	if h <= 1 {
		h = 2
	}
	return h
}

// addCopy adds one copy, seen by observer: wire is the route in its own
// frame header (wireRouteFromRawHex, 0 without a frame), hops its path.
// Only a copy received by flood adds anything.
func (t *hopTally) addCopy(wire uint8, hops []string, observer uint32) {
	rt, ok := t.route.wireRouteType(wire)
	if !ok || !isFloodRouteType(rt) {
		return
	}
	t.flood = true
	if rt == RouteFlood || (wire == 0 && t.route.routeMaskKnown && t.route.routeMask&(1<<RouteFlood) != 0) {
		t.plain = true
	}
	t.addPath(hops, observer)
}

// addPath adds the hashes of one flood copy's path: hops that are not hex
// of 1–3 bytes are no hops.
func (t *hopTally) addPath(hops []string, observer uint32) {
	for _, h := range hops {
		w := len(h) / 2
		if len(h)%2 != 0 || w < 1 || w > 3 {
			continue
		}
		v, err := strconv.ParseUint(h, 16, 32)
		if err != nil {
			continue
		}
		t.add(uint32(w)<<24|uint32(v), observer)
	}
}

func (t *hopTally) add(hash, observer uint32) {
	i := sort.Search(len(t.sights), func(i int) bool { return t.sights[i].hash >= hash })
	if i < len(t.sights) && t.sights[i].hash == hash {
		if s := &t.sights[i]; s.observer != 0 && s.observer != observer {
			s.observer = 0
		}
		return
	}
	if len(t.sights) >= hopTallyMaxHashes {
		return
	}
	t.sights = append(t.sights, hopSight{})
	copy(t.sights[i+1:], t.sights[i:])
	t.sights[i] = hopSight{hash, observer}
}

// count is relayHashCount: the hashes two or more observers saw, and those
// one observer saw that match a known repeater, of one width. Every flood
// copy carries the sender's width, so the width is the one most hashes
// have (a tie: the one that counts fewer); a hash of another width is no
// hop of this message.
func (t *hopTally) count(known relayHashKnown) int {
	const digits = "0123456789abcdef"
	var buf [6]byte
	var seen, counted [4]int
	for _, s := range t.sights {
		width := int(s.hash >> 24)
		seen[width]++
		if s.observer == 0 {
			counted[width]++
			continue
		}
		if known == nil {
			continue
		}
		w := 2 * width
		for i := 0; i < w; i++ {
			buf[i] = digits[(s.hash>>(4*uint(w-1-i)))&15]
		}
		if known(string(buf[:w])) {
			counted[width]++
		}
	}
	best := 1
	for w := 2; w <= 3; w++ {
		if seen[w] > seen[best] || (seen[w] == seen[best] && counted[w] < counted[best]) {
			best = w
		}
	}
	return counted[best]
}

// figure is the message's relayHashCount and minFrameBytes, for a stored
// frame of bare bytes without path and transport codes
// (messageBareFrameBytes); ok is false without a flood copy. The frame has
// transport codes only when no flood copy may have been sent without them.
func (t *hopTally) figure(bare int, known relayHashKnown) (count, frame int, ok bool) {
	if !t.flood {
		return 0, 0, false
	}
	frame = bare
	if !t.plain {
		frame += transportCodeBytes
	}
	if frame > channelFrameMaxBytes {
		return 0, 0, false
	}
	return t.count(known), frame, true
}

// liveHopTalliesMax bounds the store's tallies: a message is heard within
// minutes, so the last 1,024 messages heard live are plenty; a message
// whose tally went is counted again from its copies.
const liveHopTalliesMax = 1024

// liveHopTallies holds the tallies of the messages heard live, the oldest
// dropped first. Guarded by s.mu.
type liveHopTallies struct {
	byTx  map[int]*hopTally
	order []int
	next  int
}

func (l *liveHopTallies) get(txID int) *hopTally { return l.byTx[txID] }

func (l *liveHopTallies) put(txID int, t *hopTally) {
	if l.byTx == nil {
		l.byTx = make(map[int]*hopTally)
	}
	if _, ok := l.byTx[txID]; ok { // built again: it keeps its place
		l.byTx[txID] = t
		return
	}
	if len(l.order) < liveHopTalliesMax {
		l.order = append(l.order, txID)
	} else {
		delete(l.byTx, l.order[l.next])
		l.order[l.next] = txID
		l.next = (l.next + 1) % liveHopTalliesMax
	}
	l.byTx[txID] = t
}

// isChannelMessageType reports whether tx is a channel message (text or
// data, the picture a page may show), the packets a live reception carries
// the figure for.
func isChannelMessageType(tx *StoreTx) bool {
	return tx.PayloadType != nil && (*tx.PayloadType == PayloadGRP_TXT || *tx.PayloadType == PayloadGRP_DATA)
}

// liveRelayFields is the figure a live reception of a channel message
// carries: the count of different hop hashes (relay_hash_count) and the
// frame without any path hash (min_frame_bytes).
type liveRelayFields struct {
	hashCount  int
	frameBytes int
}

// putInto writes the two WebSocket fields into a broadcast packet.
func (f liveRelayFields) putInto(pkt jsonObject) {
	pkt["relay_hash_count"] = f.hashCount
	pkt["min_frame_bytes"] = f.frameBytes
}

// liveRelayFields returns the fields of a live reception obs of a channel
// message with a flood copy, and false for any other packet. The message's
// tally is built once from its copies so far, then each reception adds its
// own copy: no walk over all observations per reception. When the
// transmission's route state has changed since (a route mask read later),
// the copies are classified again from tx.Observations. pm is the ingest's
// node snapshot. Must hold s.mu.
func (s *PacketStore) liveRelayFields(tx *StoreTx, obs *StoreObs, pm *prefixMap) (liveRelayFields, bool) {
	if !isChannelMessageType(tx) {
		return liveRelayFields{}, false
	}
	bare, ok := messageBareFrameBytes(tx.RawHex[:min(len(tx.RawHex), 12)], len(tx.RawHex)/2)
	if !ok {
		return liveRelayFields{}, false
	}
	route := snapshotTxRoute(tx)
	t := s.hopTallies.get(tx.ID)
	if t == nil || t.route != route {
		t = newHopTally(route)
		for _, o := range tx.Observations {
			t.addCopy(o.wireRoute, parsePathJSON(o.PathJSON), observerTag(messageObserverKey(o.ObserverID, o.ObserverName)))
		}
		s.hopTallies.put(tx.ID, t)
	} else if obs != nil {
		t.addCopy(obs.wireRoute, parsePathJSON(obs.PathJSON), observerTag(messageObserverKey(obs.ObserverID, obs.ObserverName)))
	}
	count, frame, ok := t.figure(bare, visibleRelayHashes(pm, s.hiddenHopPredicate()))
	if !ok {
		return liveRelayFields{}, false
	}
	return liveRelayFields{count, frame}, true
}
