package configkey

import (
	"bytes"
	"unicode/utf8"
)

// Position turns an encoding/json error offset in raw (json.SyntaxError and
// json.UnmarshalTypeError report "after reading offset bytes") into the
// 1-based line and column of the last byte read, which is where the error
// sits. The column counts characters, as an editor does. Both programs name
// it in their config errors (#1736): a config.json runs to about 1,000
// lines, and a byte offset alone is no way to find the spot by hand.
func Position(raw []byte, offset int64) (line, col int) {
	if offset > int64(len(raw)) {
		offset = int64(len(raw))
	}
	if offset <= 0 {
		return 1, 1
	}
	at := int(offset) - 1
	start := bytes.LastIndexByte(raw[:at], '\n') + 1
	return bytes.Count(raw[:start], []byte{'\n'}) + 1, utf8.RuneCount(raw[start : at+1])
}
