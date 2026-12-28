package lora

import (
	"database/sql"
	"math"
	"testing"
)

// #1742: the firmware reports its packet score as a whole number 0..1000;
// any other value is no score.

func TestReportedScore1742(t *testing.T) {
	cases := []struct {
		in   float64
		want int
		ok   bool
	}{
		{0, 0, true},
		{28, 28, true},
		{1000, 1000, true},
		{500.0, 500, true},
		{3.5, 0, false},   // a fraction: not a value the firmware reports
		{0.028, 0, false}, // the value from the issue's log line
		{999.999, 0, false},
		{-1, 0, false},
		{1001, 0, false},
		{1e30, 0, false},
		{-1e30, 0, false},
		{math.NaN(), 0, false},
		{math.Inf(1), 0, false},
		{math.Inf(-1), 0, false},
	}
	for _, c := range cases {
		got, ok := ReportedScore(c.in)
		if got != c.want || ok != c.ok {
			t.Errorf("ReportedScore(%v) = %d, %v; want %d, %v", c.in, got, ok, c.want, c.ok)
		}
	}
}

// StoredScore reads what an older ingestor may have left in the INTEGER
// column: SQLite keeps 3.5 as REAL and 'abc' as TEXT there.
func TestStoredScoreScan1742(t *testing.T) {
	cases := []struct {
		name string
		src  any
		want int
		ok   bool
	}{
		{"integer", int64(500), 500, true},
		{"zero", int64(0), 0, true},
		{"max", int64(1000), 1000, true},
		{"whole real", float64(28), 28, true},
		{"fraction 3.5", 3.5, 0, false},
		{"fraction 0.028", 0.028, 0, false},
		{"text", "abc", 0, false},
		{"numeric text", "28", 0, false},
		{"blob", []byte("28"), 0, false},
		{"null", nil, 0, false},
		{"large real", 1e30, 0, false},
		{"large integer", int64(math.MaxInt64), 0, false},
		{"negative integer", int64(-5), 0, false},
		{"bool", true, 0, false},
	}
	for _, c := range cases {
		// Start from a valid value: Scan reuses its target row after row and
		// must overwrite it every time.
		s := StoredScore{Score: 777, Valid: true}
		if err := s.Scan(c.src); err != nil {
			t.Errorf("%s: Scan(%v) error %v; want none", c.name, c.src, err)
		}
		if s.Score != c.want || s.Valid != c.ok {
			t.Errorf("%s: Scan(%v) = %+v; want {Score:%d Valid:%v}", c.name, c.src, s, c.want, c.ok)
		}
		p := s.Ptr()
		if c.ok != (p != nil) || (p != nil && *p != c.want) {
			t.Errorf("%s: Ptr() = %v; want %d, %v", c.name, p, c.want, c.ok)
		}
	}
}

// The scan runs once per observation on every store load and live poll; it
// must cost no more than the sql.NullInt64 it replaces (#1742).
//
//	go test -run '^$' -bench '1742' -benchmem .
func BenchmarkStoredScoreScan1742(b *testing.B) {
	srcs := []any{int64(500), nil, int64(1000), float64(3.5)}
	b.ReportAllocs()
	var s StoredScore
	for i := 0; i < b.N; i++ {
		_ = s.Scan(srcs[i&3])
	}
}

func BenchmarkNullInt64Scan1742(b *testing.B) {
	srcs := []any{int64(500), nil, int64(1000), int64(7)} // a float64 3.5 fails here
	b.ReportAllocs()
	var s sql.NullInt64
	for i := 0; i < b.N; i++ {
		_ = s.Scan(srcs[i&3])
	}
}

// ReportedScore runs once per inserted observation.
func BenchmarkReportedScore1742(b *testing.B) {
	vs := []float64{500, 3.5, 1000, 0.028}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		_, _ = ReportedScore(vs[i&3])
	}
}
