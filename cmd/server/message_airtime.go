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
// relayHashCount is the number of different hop hashes in the paths of all
// the message's copies (observations.path_json), resolved or not, of the
// width the sender set (its path byte). A flood forwarder appends its own
// hash before it retransmits (firmware Mesh.cpp routeRecvPacket), so every
// hash in a path is a repeater that sent the message, and two different
// hashes of one width are two different repeaters: a true minimum. Several
// repeaters sharing a one-byte hash make it lower, never higher.
//
// What can still make a hash count that no repeater sent is a byte changed
// on the way. A hash that only one observer saw and that matches no
// repeater a visitor may see (visibleRelayHashes) is left out. A hidden
// repeater counts as no repeater there, so whether such a hash is counted
// never tells whether a hidden node has that prefix; seen by two observers,
// a hash counts whatever it matches.
//
// minFrameBytes is the stored frame without any path hash: the frame the
// sender sends, and shorter than any repeater's (each adds its hash).
//
// The cost page (Tools › What does a message cost?, Relay Airtime Share)
// counts differently: the repeaters the ingestor recognised in the paths
// (resolved_path), times the stored frame, without the sender.
//
// Both only for a message sent by flood (route 0 or 1). A direct message's
// path is the route still to go: it does not say who sent it on.

// messageMinFrameBytes is minFrameBytes and the hash width for a stored
// frame of frameBytes bytes that starts with rawHexHead (at least its
// header, transport codes and path byte: 12 hex characters). ok is false
// for a direct route, an unreadable path byte, the reserved hash size or a
// path longer than the frame.
func messageMinFrameBytes(rawHexHead string, frameBytes int) (n, width int, ok bool) {
	route, pb, ok := packetpath.PathByte(rawHexHead)
	if !ok || (route != packetpath.RouteFlood && route != packetpath.RouteTransportFlood) {
		return 0, 0, false
	}
	width = int(pb>>6) + 1
	if width > 3 {
		return 0, 0, false
	}
	head := 2 // header and path byte
	if route == packetpath.RouteTransportFlood {
		head += 4
	}
	pathBytes := int(pb&63) * width
	if frameBytes < head+pathBytes || frameBytes-pathBytes > channelFrameMaxBytes {
		return 0, 0, false
	}
	return frameBytes - pathBytes, width, true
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
// (observerTag); observer 0 means two or more observers saw it.
type hopSight struct{ hash, observer uint32 }

// hopTally is one message's different hop hashes, sorted by hash: the
// message list builds one per message from the rows it reads, the store one
// per live message (liveHopTallies). Adding a copy twice changes nothing.
type hopTally struct {
	width  int
	sights []hopSight
}

func newHopTally(width int) *hopTally { return &hopTally{width: width} }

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

// addPath adds the hashes of one copy's path, seen by observer: hashes of
// another width and hops that are not hex are no hops of this message.
func (t *hopTally) addPath(hops []string, observer uint32) {
	for _, h := range hops {
		if len(h) != 2*t.width {
			continue
		}
		v, err := strconv.ParseUint(h, 16, 32)
		if err != nil {
			continue
		}
		t.add(uint32(v), observer)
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
// one observer saw that match a known repeater.
func (t *hopTally) count(known relayHashKnown) int {
	const digits = "0123456789abcdef"
	var buf [6]byte
	w := 2 * t.width
	n := 0
	for _, s := range t.sights {
		if s.observer == 0 {
			n++
			continue
		}
		if known == nil {
			continue
		}
		for i := 0; i < w; i++ {
			buf[i] = digits[(s.hash>>(4*uint(w-1-i)))&15]
		}
		if known(string(buf[:w])) {
			n++
		}
	}
	return n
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
// message sent by flood, and false for any other packet. The message's
// tally is built once from its copies so far, then each reception adds its
// own path: no walk over all observations per reception. pm is the ingest's
// node snapshot. Must hold s.mu.
func (s *PacketStore) liveRelayFields(tx *StoreTx, obs *StoreObs, pm *prefixMap) (liveRelayFields, bool) {
	if !isChannelMessageType(tx) {
		return liveRelayFields{}, false
	}
	frame, width, ok := messageMinFrameBytes(tx.RawHex[:min(len(tx.RawHex), 12)], len(tx.RawHex)/2)
	if !ok {
		return liveRelayFields{}, false
	}
	t := s.hopTallies.get(tx.ID)
	if t == nil || t.width != width {
		t = newHopTally(width)
		for _, o := range tx.Observations {
			t.addPath(parsePathJSON(o.PathJSON), observerTag(messageObserverKey(o.ObserverID, o.ObserverName)))
		}
		s.hopTallies.put(tx.ID, t)
	} else if obs != nil {
		t.addPath(parsePathJSON(obs.PathJSON), observerTag(messageObserverKey(obs.ObserverID, obs.ObserverName)))
	}
	return liveRelayFields{t.count(visibleRelayHashes(pm, s.hiddenHopPredicate())), frame}, true
}
