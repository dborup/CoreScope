package main

import (
	"strings"

	"github.com/meshcore-analyzer/packetpath"
)

// message_airtime.go — #2067: what one channel message cost on the air,
// "at least". Channels shows it under every message ("airtime at least
// 189 s"); the figure is relayCount × the time on air of relayFrameBytes
// (/api/config/client frameAirtimeMs, analytics.loraPreset).
//
// relayCount is the count Relay Airtime Share and Tools › What does a
// message cost? use (distinctRelayCount): the distinct repeaters the
// ingestor identified in the paths of all the message's observations
// (observations.resolved_path; a hop it could not tell, null, is not
// counted), the sender's own sending not among them. The message list reads
// it from the resolved_path of the rows it reads anyway; a live reception
// carries the store's count (relayCountOf).
//
// relayFrameBytes is the shortest frame a repeater sends for the message:
// its stored frame with the path cut to one hash, the forwarder's own (a
// flood forwarder appends its hash before it retransmits, firmware
// Mesh.cpp routeRecvPacket). Every repeater sends at least that, so the
// figure stays a lower bound however long the path of the first stored
// reception was. The cost page times its repeaters by the stored frame
// instead (relayAirtime): for one message its figure can be higher by the
// time on air of the path bytes (#2067 PR, "Not tested / owner decision").
//
// Both only for a message sent by flood (route 0 or 1). A direct message's
// path is the route still to go (removeSelfFromPath): it does not say who
// sent it on, so there is no figure, as the cost page counts only flood
// messages too.

// messageRelayFrameBytes is relayFrameBytes for a stored frame of
// frameBytes bytes that starts with rawHexHead (at least its header,
// transport codes and path byte: 12 hex characters). ok is false for a
// direct route, an unreadable path byte, the reserved hash size, a path
// longer than the frame, or a frame no repeater could add a hash to.
func messageRelayFrameBytes(rawHexHead string, frameBytes int) (int, bool) {
	route, pb, ok := packetpath.PathByte(rawHexHead)
	if !ok || (route != packetpath.RouteFlood && route != packetpath.RouteTransportFlood) {
		return 0, false
	}
	size := int(pb>>6) + 1
	if size > 3 {
		return 0, false
	}
	head := 2 // header and path byte
	if route == packetpath.RouteTransportFlood {
		head += 4
	}
	pathBytes := int(pb&63) * size
	if frameBytes < head+pathBytes {
		return 0, false
	}
	n := frameBytes - pathBytes + size
	if n > channelFrameMaxBytes {
		return 0, false
	}
	return n, true
}

// relayKeySet collects one message's distinct repeaters from the resolved
// paths of its observations, as addToResolvedPubkeyIndex keys them (a
// pubkey in any case is one repeater).
type relayKeySet map[string]struct{}

func (s *relayKeySet) add(path []*string) {
	for _, p := range path {
		if p == nil || *p == "" {
			continue
		}
		if _, seen := (*s)[*p]; seen {
			continue // the usual case: a repeater again, as stored
		}
		if *s == nil {
			*s = make(relayKeySet, 8)
		}
		(*s)[strings.ToLower(*p)] = struct{}{}
	}
}

// isChannelMessageType reports whether tx is a channel message (text or
// data, the picture a page may show), the packets a live reception carries
// the figure for.
func isChannelMessageType(tx *StoreTx) bool {
	return tx.PayloadType != nil && (*tx.PayloadType == PayloadGRP_TXT || *tx.PayloadType == PayloadGRP_DATA)
}

// setLiveRelayFields puts relay_count and relay_frame_bytes into a live
// reception of a channel message sent by flood: the store's count for its
// transmission, which already holds this reception's repeaters (the
// ingest paths index an observation before they broadcast it). Left out
// while the resolved-path index is off: the page then shows no figure
// rather than one that is too low. Must hold s.mu.
func (s *PacketStore) setLiveRelayFields(pkt map[string]interface{}, tx *StoreTx) {
	if !s.useResolvedPathIndex || !isChannelMessageType(tx) {
		return
	}
	frame, ok := messageRelayFrameBytes(tx.RawHex[:min(len(tx.RawHex), 12)], len(tx.RawHex)/2)
	if !ok {
		return
	}
	pkt["relay_count"] = s.distinctRelayCount(tx)
	pkt["relay_frame_bytes"] = frame
}
