package main

import "github.com/meshcore-analyzer/packetpath"

// maxPathHashCount is the largest hop count path_len can carry: the count
// sits in bits 0-5 (firmware src/Packet.h:80 getPathHashCount = path_len & 63).
const maxPathHashCount = 63

// hopStatsPath returns the hops of tx that hop statistics count (#1033):
// Analytics → Topology (avg/median/max hops, hop distribution, hop and pair
// frequencies, per-observer reach), node health avgHops and the DAGI area
// hop averages. nil means tx adds nothing to them: no hops, or a path the
// firmware could not have sent.
//
//   - Normal packets: the decoded hop list (path_json). It is skipped when it
//     breaks Packet::isValidPathLen (firmware src/Packet.cpp:13-18): more
//     than 63 hops, or more than MAX_PATH_SIZE = 64 bytes of hashes
//     (src/MeshCore.h:22). Old rows written before the ingestor enforced
//     that rule (e.g. 37 two-byte hops) are the only source of such paths.
//   - TRACE: path_json is the planned route from the payload. Each repeater
//     that forwards the trace appends one SNR byte to the header path
//     (src/Mesh.cpp:42-66), so the header hop count is the completed hops,
//     and they are the first entries of the planned route. Only those count.
//     A TRACE whose frame is missing or unreadable, or claims more completed
//     hops than it planned, is skipped.
//
// Cost: O(1) beyond the cached path parse. The width check reads only the
// hex length of each hop and runs after the count is capped at 63; the
// TRACE path byte is read in place from raw_hex without allocating.
// The returned slice shares tx's cached path; callers must not modify it.
func hopStatsPath(tx *StoreTx) []string {
	return hopStatsHops(txGetParsedPath(tx), tx.PayloadType != nil && *tx.PayloadType == PayloadTRACE, tx.RawHex)
}

// hopStatsHops is hopStatsPath over values copied from a transmission: its
// display path's hops, whether it is a TRACE, and its raw_hex (read only
// for a TRACE). The topology pass calls it after releasing s.mu (#2143).
func hopStatsHops(hops []string, trace bool, rawHex string) []string {
	if len(hops) == 0 {
		return nil
	}
	if trace {
		_, pathByte, ok := packetpath.PathByte(rawHex)
		if !ok || !isValidPathLen(pathByte) {
			return nil
		}
		completed := int(pathByte & 0x3F)
		if completed == 0 || completed > len(hops) {
			return nil
		}
		return hops[:completed:completed]
	}
	if len(hops) > maxPathHashCount {
		return nil
	}
	hexChars := 0
	for _, h := range hops {
		hexChars += len(h)
	}
	if hexChars > 2*maxPathSize {
		return nil
	}
	return hops
}
