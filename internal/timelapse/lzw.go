package timelapse

import "encoding/binary"

// lzwWriter is GIF's variable-width LSB-first LZW, code for code the
// stream compress/lzw's Writer emits (TestLZWMatchesTheStandardLibrary
// pins it), with the dictionary as a trie of arrays (a code's child for
// each literal) instead of a hash table: a frame is mostly long runs of
// the transparent index, and the hash probes made compress/lzw the
// largest cost of a render (#1038 M6 profile).
//
// Runs: the codes of a run of one literal x (x, xx, xxx, ...) form a chain
// LZW always extends by one, so runs[x] holds them by length. Inside a
// run, write jumps along that chain by the run's length instead of one
// trie step per byte (each step a cache miss): the codes are the same as
// walking it byte by byte.
type lzwWriter struct {
	out      *blockWriter
	lit      uint // literal width
	width    uint // code width
	hi       uint32
	overflow uint32
	code     uint32 // the code being extended; noCode before the first byte
	next     []uint16
	runLen   []uint16   // by code: k for the run of k times one literal, else 0
	runLit   []uint8    // by code: that literal
	runs     [][]uint16 // by literal: the codes of its runs, runs[x][k-1] of length k
	bits     uint32
	nBits    uint
}

const (
	lzwMaxCode = 1<<12 - 1
	noCode     = 1 << 31
)

func newLZWWriter(out *blockWriter, lit uint) *lzwWriter {
	w := &lzwWriter{lit: lit, next: make([]uint16, (lzwMaxCode+1)<<lit),
		runLen: make([]uint16, lzwMaxCode+1), runLit: make([]uint8, lzwMaxCode+1), runs: make([][]uint16, 1<<lit)}
	w.start(out)
	return w
}

// start begins a new stream into out (one per GIF frame).
func (w *lzwWriter) start(out *blockWriter) {
	w.out, w.code, w.bits, w.nBits = out, noCode, 0, 0
	w.reset()
}

// reset forgets the dictionary: only the literals are left.
func (w *lzwWriter) reset() {
	w.width = w.lit + 1
	w.hi = 1<<w.lit + 1
	w.overflow = 1 << (w.lit + 1)
	clear(w.next)
	clear(w.runLen)
	for x := range w.runs {
		w.runLen[x], w.runLit[x] = 1, uint8(x)
		w.runs[x] = append(w.runs[x][:0], uint16(x))
	}
}

func (w *lzwWriter) emit(c uint32) {
	w.bits |= c << w.nBits
	w.nBits += w.width
	for w.nBits >= 8 {
		w.out.writeByte(byte(w.bits))
		w.bits >>= 8
		w.nBits -= 8
	}
}

// incHi takes the next code; out of codes it sends a clear code, forgets
// the dictionary and reports false.
func (w *lzwWriter) incHi() bool {
	w.hi++
	if w.hi == w.overflow {
		w.width++
		w.overflow <<= 1
	}
	if w.hi == lzwMaxCode {
		w.emit(1 << w.lit)
		w.reset()
		return false
	}
	return true
}

// write encodes p, whose bytes must be below 1 << lit.
func (w *lzwWriter) write(p []byte) {
	if len(p) == 0 {
		return
	}
	if w.code == noCode {
		w.emit(1 << w.lit) // a clear code first (GIF89a appendix F)
		w.code, p = uint32(p[0]), p[1:]
	}
	code := w.code
	for i := 0; i < len(p); {
		x := p[i]
		if k := int(w.runLen[code]); k > 0 && w.runLit[code] == x && k < len(w.runs[x]) {
			// x^k followed by x: jump to the longest run code the input
			// and the dictionary both have.
			rs := w.runs[x]
			limit := min(len(rs)-k, len(p)-i)
			m := 1
			for pat := uint64(x) * 0x0101010101010101; m+8 <= limit && binary.LittleEndian.Uint64(p[i+m:]) == pat; {
				m += 8
			}
			for m < limit && p[i+m] == x {
				m++
			}
			code = uint32(rs[k+m-1])
			i += m
			continue
		}
		i++
		key := code<<w.lit | uint32(x)
		if c := w.next[key]; c != 0 {
			code = uint32(c)
			continue
		}
		w.emit(code)
		prev := code
		code = uint32(x)
		if w.incHi() {
			w.next[key] = uint16(w.hi)
			w.runLen[w.hi] = 0
			if k := w.runLen[prev]; k > 0 && w.runLit[prev] == x {
				w.runLen[w.hi], w.runLit[w.hi] = k+1, x
				w.runs[x] = append(w.runs[x], uint16(w.hi))
			}
		}
	}
	w.code = code
}

// close sends the last code, the end code and the last bits.
func (w *lzwWriter) close() {
	if w.code != noCode {
		w.emit(w.code)
		w.incHi()
	} else {
		w.emit(1 << w.lit)
	}
	w.emit(1<<w.lit + 1)
	if w.nBits > 0 {
		w.out.writeByte(byte(w.bits))
	}
}
