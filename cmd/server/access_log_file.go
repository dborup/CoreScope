package main

// #1283 — the access log's file: a size-rolled, append-only file owned by
// the writer goroutine, and the maintenance that gzips rolled files and
// deletes them after keepDays. No dependency: the rolled files are named
// <path>.<UTC time>[-n], gzipped to <...>.gz, and nothing else in the
// directory is ever touched.

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const accessLogBufSize = 64 << 10

// accessLogMaxFileAge rolls the live file once a day even when it is far
// from maxSizeMB, so keepDays bounds how long any line is kept, not only
// lines that happen to sit in a file that filled up.
const accessLogMaxFileAge = 24 * time.Hour

// accessLogFile is used by the writer goroutine only, except for the
// counters.
type accessLogFile struct {
	path     string
	maxBytes int64
	now      func() time.Time
	// sink, when set, is what the buffer writes to instead of the file
	// itself: tests put a failing writer there.
	sink func(*os.File) io.Writer

	f    *os.File
	bw   *bufio.Writer
	size int64
	// pending is the number of lines in bw that have not reached the file
	// yet. A line counts as written only once it has (#1284 review F1): a
	// failed write or flush moves pending into lost instead.
	pending uint64
	// since is when the oldest line in the live file was written.
	since time.Time
	// rollAt is the size from which the next roll is tried; after a failed
	// roll it moves up, so a directory that refuses renames costs one try
	// per tenth of maxBytes instead of one per line.
	rollAt int64
	// rollErr is the last failed roll, for the logger to count; the line
	// that triggered it was still written.
	rollErr error

	// written counts lines that reached the file; lost counts lines that
	// reached the writer but not the file (a full disk, a write error).
	rotations, written, lost atomic.Uint64
}

func openAccessLogFile(path string, maxBytes int64, now func() time.Time) (*accessLogFile, error) {
	return openAccessLogFileWith(path, maxBytes, now, nil)
}

// openAccessLogFileWith is openAccessLogFile with the buffer writing through
// sink(file) instead of the file (see accessLogFile.sink).
func openAccessLogFileWith(path string, maxBytes int64, now func() time.Time, sink func(*os.File) io.Writer) (*accessLogFile, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return nil, err
	}
	a := &accessLogFile{path: path, maxBytes: maxBytes, now: now, sink: sink}
	if err := a.open(); err != nil {
		return nil, err
	}
	return a, nil
}

func (a *accessLogFile) open() error {
	f, err := os.OpenFile(a.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o640)
	if err != nil {
		return err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	a.f, a.size, a.rollAt = f, st.Size(), a.maxBytes
	a.since = a.now()
	if a.size > 0 {
		a.since = oldestAccessLogLine(a.path, st.ModTime())
	}
	var w io.Writer = f
	if a.sink != nil {
		w = a.sink(f)
	}
	if a.bw == nil {
		a.bw = bufio.NewWriterSize(w, accessLogBufSize)
	} else {
		a.bw.Reset(w)
	}
	return nil
}

// write appends one line. The file rolls first when the line would take it
// past maxBytes, or when its oldest line is a day old (a file always takes
// at least one line, so a line longer than the limit cannot roll forever).
// A failed roll is kept in rollErr and the line is still written. A failed
// write drops the file, so the next line reopens it instead of hitting the
// error bufio.Writer would otherwise return forever (a full disk recovers).
// Every line ends up in written or in lost: written once it reached the
// file, lost when this write, or the flush that would have taken it there,
// failed.
func (a *accessLogFile) write(p []byte) (rotated bool, err error) {
	if a.f == nil {
		if err := a.open(); err != nil {
			a.lost.Add(1)
			return false, err
		}
	}
	if a.size > 0 && (a.maxBytes > 0 && a.size+int64(len(p)) > a.rollAt || a.now().Sub(a.since) >= accessLogMaxFileAge) {
		rotated = a.roll()
		if a.f == nil {
			a.lost.Add(1)
			return false, a.takeRollErr()
		}
	}
	// Flush what is buffered before a line that does not fit, so the
	// buffer never reaches the file half a line at a time and a line is
	// never in two states at once: then pending is exact.
	if a.bw.Buffered() > 0 && len(p) > a.bw.Available() {
		if err := a.flush(); err != nil {
			a.lost.Add(1)
			return rotated, err
		}
	}
	n, err := a.bw.Write(p)
	a.size += int64(n)
	if err != nil {
		a.lost.Add(1)
		a.drop()
		return rotated, err
	}
	if a.bw.Buffered() == 0 {
		a.written.Add(1) // longer than the buffer: it went straight through
	} else {
		a.pending++
	}
	return rotated, nil
}

// roll rotates and reports whether it did; a failure is kept in rollErr.
func (a *accessLogFile) roll() bool {
	if err := a.rotate(); err != nil {
		a.rollErr = err
		step := a.maxBytes / 10
		if step < 1 {
			step = 1
		}
		a.rollAt = a.size + step
		a.since = a.now() // and try the daily roll again tomorrow
		return false
	}
	return true
}

// rollIfOld rolls a live file whose oldest line is a day old, for the hourly
// tick: an idle server writes no line that would trigger it.
func (a *accessLogFile) rollIfOld() bool {
	if a.f == nil || a.size == 0 || a.now().Sub(a.since) < accessLogMaxFileAge {
		return false
	}
	return a.roll()
}

func (a *accessLogFile) takeRollErr() error {
	err := a.rollErr
	a.rollErr = nil
	return err
}

// drop closes the file after a failed write or flush, discarding what the
// buffer still holds (counted as lost), so the next line starts over with a
// fresh writer.
func (a *accessLogFile) drop() {
	if a.f != nil {
		a.f.Close()
		a.f = nil
	}
	a.bw.Reset(io.Discard)
	a.lost.Add(a.pending)
	a.pending = 0
}

// flushed moves the buffered lines to written after a successful flush.
func (a *accessLogFile) flushed() {
	a.written.Add(a.pending)
	a.pending = 0
}

// rotate closes the file, renames it to its rolled name and opens a fresh
// one. When the rename fails the old file is reopened and appended to, so
// no line is lost.
func (a *accessLogFile) rotate() error {
	if err := a.flush(); err != nil {
		return err
	}
	err := a.f.Close()
	a.f = nil
	if err != nil {
		return err
	}
	renameErr := os.Rename(a.path, a.rolledName())
	if err := a.open(); err != nil {
		return err
	}
	if renameErr != nil {
		return renameErr
	}
	a.rotations.Add(1)
	return nil
}

// rolledName is a free <path>.<UTC time> name, with -n appended when a
// roll in the same millisecond took it already.
func (a *accessLogFile) rolledName() string {
	base := a.path + "." + a.now().UTC().Format("20060102T150405.000Z")
	name := base
	for i := 1; ; i++ {
		if _, err := os.Lstat(name); os.IsNotExist(err) {
			if _, err := os.Lstat(name + ".gz"); os.IsNotExist(err) {
				return name
			}
		}
		name = base + "-" + strconv.Itoa(i)
	}
}

func (a *accessLogFile) flush() error {
	if a.f == nil {
		return nil
	}
	err := a.bw.Flush()
	if err != nil {
		a.drop()
		return err
	}
	a.flushed()
	return nil
}

// oldestAccessLogLine reads the ts of the first line of an existing log;
// fallback when it cannot (an empty or foreign first line).
func oldestAccessLogLine(path string, fallback time.Time) time.Time {
	f, err := os.Open(path)
	if err != nil {
		return fallback
	}
	defer f.Close()
	line, err := bufio.NewReaderSize(f, 4096).ReadSlice('\n')
	if err != nil && len(line) == 0 {
		return fallback
	}
	var first struct {
		TS string `json:"ts"`
	}
	if json.Unmarshal(line, &first) != nil {
		return fallback
	}
	if t, err := time.Parse(time.RFC3339Nano, first.TS); err == nil {
		return t
	}
	return fallback
}

func (a *accessLogFile) close() error {
	if a.f == nil {
		return nil
	}
	if err := a.flush(); err != nil {
		return err // flush dropped the file and counted the lines lost
	}
	err := a.f.Close()
	a.f = nil
	return err
}

// rolledAccessLogRe matches the rolled files of the log at base (a file
// name, no directory), gzipped or not, and the temporary file of a gzip
// that was interrupted.
func rolledAccessLogRe(base string) *regexp.Regexp {
	return regexp.MustCompile(`^` + regexp.QuoteMeta(base) + `\.\d{8}T\d{6}\.\d{3}Z(-\d+)?(\.gz(\.tmp)?)?$`)
}

// kickMaintenance starts a maintenance run, or asks the one in flight to go
// again, so a roll during a run is never missed.
func (l *accessLogger) kickMaintenance() {
	l.maintMu.Lock()
	defer l.maintMu.Unlock()
	if l.maintRunning {
		l.maintAgain = true
		return
	}
	l.maintRunning = true
	l.maintWG.Add(1)
	go func() {
		defer l.maintWG.Done()
		for {
			l.maintain()
			l.maintMu.Lock()
			if !l.maintAgain {
				l.maintRunning = false
				l.maintMu.Unlock()
				return
			}
			l.maintAgain = false
			l.maintMu.Unlock()
		}
	}()
}

// errAccessLogClosing aborts a maintenance step because the logger is
// closing; it is not a failure, and the step runs again on the next start.
var errAccessLogClosing = errors.New("access log closing")

// maintain deletes rolled files older than keepDays (by modification time,
// which a gzip keeps) and gzips the rest. Errors are logged once and left
// for the next run. Close stops it between files and inside a gzip, so a
// shutdown never waits for a large file to compress (#1284 review F6).
func (l *accessLogger) maintain() {
	if l.closing() {
		return
	}
	dir, base := filepath.Split(l.set.path)
	if dir == "" {
		dir = "."
	}
	ents, err := os.ReadDir(dir)
	if err != nil {
		l.fail(err)
		return
	}
	re := rolledAccessLogRe(base)
	cutoff := l.set.now().Add(-time.Duration(l.set.keepDays) * 24 * time.Hour)
	for _, de := range ents {
		if l.closing() {
			return
		}
		name := de.Name()
		if !de.Type().IsRegular() || !re.MatchString(name) {
			continue
		}
		full := filepath.Join(dir, name)
		if strings.HasSuffix(name, ".gz.tmp") {
			os.Remove(full) // an interrupted gzip; its source is still there
			continue
		}
		info, err := de.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			if err := os.Remove(full); err != nil && !os.IsNotExist(err) {
				l.fail(err)
			}
			continue
		}
		if !strings.HasSuffix(name, ".gz") {
			if err := l.set.gzip(full, info.ModTime(), l.stop); errors.Is(err, errAccessLogClosing) {
				return
			} else if err != nil {
				l.fail(err)
			}
		}
	}
}

func (l *accessLogger) closing() bool {
	select {
	case <-l.stop:
		return true
	default:
		return false
	}
}

// stopReader fails with errAccessLogClosing once stop is closed, so a copy
// through it ends within one read.
type stopReader struct {
	r    io.Reader
	stop <-chan struct{}
}

func (s stopReader) Read(p []byte) (int, error) {
	select {
	case <-s.stop:
		return 0, errAccessLogClosing
	default:
		return s.r.Read(p)
	}
}

// gzipAccessLogFile replaces src with src.gz, written through a temporary
// file and given src's modification time, so retention counts from the roll.
// When stop closes it gives up with errAccessLogClosing: the temporary file
// is removed and src is kept for the next run.
func gzipAccessLogFile(src string, mtime time.Time, stop <-chan struct{}) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := src + ".gz.tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o640)
	if err != nil {
		return err
	}
	zw := gzip.NewWriter(out)
	_, err = io.Copy(zw, stopReader{r: in, stop: stop})
	if cerr := zw.Close(); err == nil {
		err = cerr
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Chtimes(tmp, mtime, mtime)
	}
	if err == nil {
		err = os.Rename(tmp, src+".gz")
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Remove(src)
}
