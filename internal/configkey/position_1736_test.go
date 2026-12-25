package configkey

import "testing"

// #1736: a config error names a line and a column, so an operator can find
// the spot in a 1,000-line config.json without counting bytes. The offset is
// the one encoding/json reports: the error sits at the last byte it read.
func TestPosition1736(t *testing.T) {
	for _, tc := range []struct {
		name      string
		raw       string
		offset    int64
		line, col int
	}{
		{"first byte", "{}", 1, 1, 1},
		{"start of the second line", "ab\ncd", 4, 2, 1},
		{"trailing comma: the closing brace", "{\n  \"port\": 3000,\n}\n", 19, 3, 1},
		{"columns count characters, not bytes", "{\n  \"navn\": \"Ærø\" \"x\": 1\n}", 21, 2, 17},
		{"truncated: the last value", "{\n  \"a\": 1", 10, 2, 8},
		{"a newline belongs to the line it ends", "{\n  \"a\": 1\n", 11, 2, 9},
		{"nothing read yet", "{}", 0, 1, 1},
		{"offset past the end stays on the last byte", "ab", 10, 1, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			line, col := Position([]byte(tc.raw), tc.offset)
			if line != tc.line || col != tc.col {
				t.Errorf("Position(%q, %d) = line %d, column %d; want line %d, column %d", tc.raw, tc.offset, line, col, tc.line, tc.col)
			}
		})
	}
}
