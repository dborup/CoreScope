package gateway

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

// The daily requests, against examples/simple_repeater/
// MyMesh.cpp handleRequest: GET_NEIGHBOURS reads payload[1] as the request
// version, [2] the count, [3..4] the offset (little-endian), [5] the order
// and [6] the key prefix length; GET_OWNER_INFO reads only the type.
func TestBuildDailyRequests(t *testing.T) {
	a, b, s := keys(t)
	rand4 := unhex(t, "a1b2c3d4")
	open := func(req []byte) []byte {
		t.Helper()
		if !bytes.Equal(req[:4], []byte{0x02, 0x40, b.PubKey[0], a.PubKey[0]}) {
			t.Fatalf("not a no-hop REQ from A to B: %x", req[:4])
		}
		plain, ok := MACThenDecrypt(s, req[4:])
		if !ok {
			t.Fatal("the repeater cannot open it")
		}
		return plain
	}
	req, err := BuildRequest(a, b.PubKey[:], s, Route{}, 77, ReqTypeGetNeighbours, rand4)
	if err != nil {
		t.Fatal(err)
	}
	plain := open(req)
	want := []byte{
		ReqTypeGetNeighbours,
		0,                   // request version 0
		NeighboursPerAnswer, // count
		0, 0,                // offset 0
		2,                      // strongest to weakest
		NeighbourPrefixLen,     // key prefix bytes
		0xa1, 0xb2, 0xc3, 0xd4, // random
	}
	if binary.LittleEndian.Uint32(plain) != 77 || !bytes.Equal(plain[4:4+len(want)], want) {
		t.Fatalf("neighbours request %x, want tag 77 + %x", plain, want)
	}
	if !bytesZero(plain[4+len(want):]) {
		t.Fatalf("neighbours request carries more: %x", plain)
	}
	// Still one cipher block: the request is the same 22 bytes on air.
	if len(req) != 22 {
		t.Fatalf("neighbours request %d bytes", len(req))
	}

	req, err = BuildRequest(a, b.PubKey[:], s, Route{}, 78, ReqTypeGetOwnerInfo, rand4)
	if err != nil {
		t.Fatal(err)
	}
	plain = open(req)
	if binary.LittleEndian.Uint32(plain) != 78 || plain[4] != ReqTypeGetOwnerInfo || !bytes.Equal(plain[9:13], rand4) {
		t.Fatalf("owner request %x", plain)
	}
}

// The firmware's results buffer is 130 bytes; one neighbour with a 6-byte
// prefix is 11, so one answer holds 11.
func TestNeighboursPerAnswerFitsTheFirmwareBuffer(t *testing.T) {
	entry := NeighbourPrefixLen + 4 + 1
	if NeighboursPerAnswer*entry > 130 || (NeighboursPerAnswer+1)*entry <= 130 {
		t.Fatalf("%d neighbours of %d bytes in a 130-byte buffer", NeighboursPerAnswer, entry)
	}
}

// neighbourEntry is one result as the firmware writes it: prefix | heard
// seconds ago (u32 LE) | snr ×4 (i8).
func neighbourEntry(prefix byte, heard uint32, snrX4 int8) []byte {
	b := bytes.Repeat([]byte{prefix}, NeighbourPrefixLen)
	b = binary.LittleEndian.AppendUint32(b, heard)
	return append(b, byte(snrX4))
}

func neighboursAnswer(total int16, entries ...[]byte) []byte {
	b := binary.LittleEndian.AppendUint32(nil, 9)
	b = binary.LittleEndian.AppendUint16(b, uint16(total))
	b = binary.LittleEndian.AppendUint16(b, uint16(len(entries)))
	for _, e := range entries {
		b = append(b, e...)
	}
	return b
}

// padded is b with the cipher's zero padding to whole 16-byte blocks.
func padded(b []byte) []byte {
	return append(b, make([]byte, (16-len(b)%16)%16)...)
}

func TestParseNeighbours(t *testing.T) {
	ans := padded(neighboursAnswer(23,
		neighbourEntry(0xa1, 125, 47),   // 11.75 dB
		neighbourEntry(0xb2, 3600, -20), // -5 dB
	))
	total, list, complete, ok := ParseNeighbours(ans)
	if !ok || !complete || total != 23 || len(list) != 2 {
		t.Fatalf("total %d, %d neighbours, complete %v, ok %v", total, len(list), complete, ok)
	}
	if !bytes.Equal(list[0].Prefix, bytes.Repeat([]byte{0xa1}, 6)) || list[0].HeardSecs != 125 || list[0].SNR != 11.75 {
		t.Fatalf("first %+v", list[0])
	}
	if list[1].HeardSecs != 3600 || list[1].SNR != -5 {
		t.Fatalf("second %+v", list[1])
	}
	// The prefix is a copy, not the answer's own bytes.
	ans[8] = 0
	if list[0].Prefix[0] != 0xa1 {
		t.Fatal("the prefix shares the answer's memory")
	}

	// A repeater with none: the firmware's minimal answer, 0 and 0.
	total, list, complete, ok = ParseNeighbours(padded(neighboursAnswer(0)))
	if !ok || !complete || total != 0 || len(list) != 0 {
		t.Fatalf("none: %d %d %v %v", total, len(list), complete, ok)
	}

	// The most one answer holds.
	full := make([][]byte, NeighboursPerAnswer)
	for i := range full {
		full[i] = neighbourEntry(byte(i+1), uint32(i), int8(i))
	}
	if total, list, complete, ok = ParseNeighbours(padded(neighboursAnswer(50, full...))); !ok || !complete || total != 50 || len(list) != NeighboursPerAnswer {
		t.Fatalf("full: %d %d %v %v", total, len(list), complete, ok)
	}

	// What follows the results is not all zero: a cipher block from
	// somewhere else (spec §10).
	foreign := padded(neighboursAnswer(3, neighbourEntry(0xa1, 1, 1)))
	foreign[len(foreign)-1] = 7
	if _, list, complete, ok = ParseNeighbours(foreign); !ok || complete || len(list) != 1 {
		t.Fatalf("foreign tail: %d %v %v", len(list), complete, ok)
	}

	for name, b := range map[string][]byte{
		"no tag":              {1, 2, 3},
		"no counts":           binary.LittleEndian.AppendUint32(nil, 9),
		"half the counts":     append(binary.LittleEndian.AppendUint32(nil, 9), 1, 0),
		"more than one holds": neighboursAnswer(50, append(full, neighbourEntry(0xcc, 1, 1))...),
		"results cut off":     neighboursAnswer(2, neighbourEntry(0xa1, 1, 1), neighbourEntry(0xb2, 1, 1))[:8+11+5],
		"more than the total": neighboursAnswer(1, neighbourEntry(0xa1, 1, 1), neighbourEntry(0xb2, 1, 1)),
		"a negative total":    neighboursAnswer(-1),
		"results with none":   append(binary.LittleEndian.AppendUint32(nil, 9), 0, 0, 1, 0),
	} {
		if _, _, _, ok := ParseNeighbours(b); ok {
			t.Errorf("%s: read", name)
		}
	}
}

func ownerAnswer(text string) []byte {
	return padded(append(binary.LittleEndian.AppendUint32(nil, 9), text...))
}

func TestParseOwnerInfo(t *testing.T) {
	fw, complete, ok := ParseOwnerInfo(ownerAnswer("v1.19.0\nRAKetten\nSee meshview.dk"))
	if !ok || !complete || fw != "v1.19.0" {
		t.Fatalf("%q %v %v", fw, complete, ok)
	}
	// Name and owner text may be empty; the firmware's sprintf still writes
	// both newlines.
	if fw, complete, ok = ParseOwnerInfo(ownerAnswer("v1.15.0\n\n")); !ok || !complete || fw != "v1.15.0" {
		t.Fatalf("empty name: %q %v %v", fw, complete, ok)
	}
	// Owner text over several lines: only the first line is read.
	if fw, _, ok = ParseOwnerInfo(ownerAnswer("v1.11.0-custom+abc\nX\nline 1\nline 2")); !ok || fw != "v1.11.0-custom+abc" {
		t.Fatalf("custom build: %q %v", fw, ok)
	}
	longest := strings.Repeat("9", MaxFirmwareLen)
	if fw, _, ok = ParseOwnerInfo(ownerAnswer(longest + "\nn\no")); !ok || fw != longest {
		t.Fatalf("longest: %q %v", fw, ok)
	}

	// Anything after the text that is not zero: a cipher block from
	// somewhere else. The version is still read, but not complete.
	b := ownerAnswer("v1.19.0\nRAK\nO") // 17 bytes with the tag: 15 of padding
	b[len(b)-1] = 'x'
	if fw, complete, ok = ParseOwnerInfo(b); !ok || complete || fw != "v1.19.0" {
		t.Fatalf("foreign tail: %q %v %v", fw, complete, ok)
	}

	for name, b := range map[string][]byte{
		"no tag":                 {1, 2, 3},
		"nothing":                ownerAnswer(""),
		"no newline":             ownerAnswer("v1.19.0"),
		"an empty version":       ownerAnswer("\nname\nowner"),
		"a space in it":          ownerAnswer("v1.19 beta\nn\no"),
		"a control byte":         ownerAnswer("v1.19\x01\nn\no"),
		"not ASCII":              ownerAnswer("v1.19é\nn\no"),
		"longer than the limit":  ownerAnswer(longest + "9\nn\no"),
		"a newline past padding": append(binary.LittleEndian.AppendUint32(nil, 9), 'v', 0, '\n', 'n'),
	} {
		if fw, _, ok := ParseOwnerInfo(b); ok {
			t.Errorf("%s: read as %q", name, fw)
		}
	}
}

func bytesZero(b []byte) bool {
	for _, c := range b {
		if c != 0 {
			return false
		}
	}
	return true
}
