package timelapse

import (
	"bytes"
	"compress/lzw"
	"testing"
)

// The trie encoder emits exactly compress/lzw's stream: every GIF decoder
// reads what the standard library's writer writes. Inputs: long runs (a
// frame's transparent pixels), noise (many dictionary resets), a mix, the
// shortest inputs, each written in pieces as frame rows are.
func TestLZWMatchesTheStandardLibrary(t *testing.T) {
	l := lcg(7)
	noise := make([]byte, 300_000)
	for i := range noise {
		noise[i] = byte(l.next(64))
	}
	mixed := make([]byte, 1_000_000)
	for i := range mixed {
		if i%1080 > 900 || i%7919 < 40 {
			mixed[i] = byte(1 + l.next(40))
		}
	}
	for name, in := range map[string][]byte{
		"empty": nil, "one": {5}, "two": {5, 5}, "run": make([]byte, 2_000_000),
		"noise": noise, "mixed": mixed,
	} {
		for _, lit := range []uint{2, 6} {
			src := append([]byte(nil), in...)
			for i := range src {
				src[i] &= 1<<lit - 1
			}
			var want bytes.Buffer
			sw := lzw.NewWriter(&want, lzw.LSB, int(lit))
			var got bytes.Buffer
			bw := &blockWriter{b: &got}
			w := newLZWWriter(bw, lit)
			for i := 0; i < len(src); i += 1080 {
				row := src[i:min(i+1080, len(src))]
				sw.Write(row)
				w.write(row)
			}
			sw.Close()
			w.close()
			bw.flush()
			if un := unblock(got.Bytes()); !bytes.Equal(un, want.Bytes()) {
				t.Errorf("%s lit %d: %d bytes, compress/lzw %d bytes, not the same stream", name, lit, len(un), want.Len())
			}
		}
	}
}

// unblock joins GIF data sub-blocks.
func unblock(b []byte) []byte {
	var out []byte
	for len(b) > 0 {
		n := int(b[0])
		out = append(out, b[1:1+n]...)
		b = b[1+n:]
	}
	return out
}
