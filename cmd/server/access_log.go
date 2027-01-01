package main

// #1283 — an optional, privacy-preserving HTTP access log, written by the
// server itself for deployments with no reverse proxy to log (a CDN straight
// to the server port, say). Off by default: with accessLog.enabled unset
// there is no file, no channel and no goroutine, and the handler chain is
// exactly what it was.
//
// Hot path. Every request passes the middleware, so the request pays for one
// small struct (the response-writer wrapper, which also carries the entry),
// two clock reads and a non-blocking channel send. It never touches the disk
// and never waits: when the channel is full the line is dropped and counted
// (/api/perf accessLog.dropped). Everything else, resolving the client
// address, masking it, redacting the query string and encoding the JSON
// line, runs on the one writer goroutine.
//
// Privacy. The client address is masked (/24 and /48 by default) before the
// line is encoded, so the full address never reaches the disk. Of the
// request headers only Host, User-Agent and Referer are written; the
// client-address headers (X-Forwarded-For, clientIPHeader) are read only to
// resolve the address that is then masked, and Upgrade only to set ws.
// Cookie, Authorization and Sec-WebSocket-Key are never read, nor are
// response headers or bodies. The values of secret query keys (accessLogSecretQueryKeys) are
// replaced with REDACTED, in the URI and the Referer alike, as are the
// capability ids in the path of a route marked capability() (#1297, see
// access_log_capability.go), and the userinfo (user:pass@) of an absolute
// URL is dropped from both. A Prefix API path (#1808) keeps only its route,
// without the query (redactPrefixPath).

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/mux"
)

// Defaults and bounds of the accessLog config (#1283). A value outside its
// range warns and uses the default.
const (
	accessLogDefaultV4Bits    = 24
	accessLogMaxV4Bits        = 24 // a longer prefix starts naming households
	accessLogDefaultV6Bits    = 48
	accessLogMaxV6Bits        = 64 // a /64 is one subscriber; never more
	accessLogDefaultMaxSizeMB = 50
	accessLogMaxMaxSizeMB     = 1024
	accessLogDefaultKeepDays  = 14
	accessLogMaxKeepDays      = 366
	accessLogFileName         = "access.log"

	// accessLogQueueSize bounds the channel between the handlers and the
	// writer: ~200 bytes an entry, so under 2 MB, and four seconds of a
	// 2,000 req/s burst while the disk stalls.
	accessLogQueueSize  = 8192
	accessLogFlushEvery = time.Second
	// accessLogMaintainEvery is how often the writer asks for the rolled
	// files to be compressed and pruned, besides after every rotation.
	accessLogMaintainEvery = time.Hour

	// Field caps, so one hostile request cannot write a megabyte line.
	accessLogMaxURI     = 2048
	accessLogMaxReferer = 1024
	accessLogMaxUA      = 512
	accessLogMaxHost    = 256
	accessLogMaxShort   = 32 // method, proto

	accessLogRedacted = "REDACTED"
)

// accessLogSecretQueryKeys is THE list of query keys whose values never reach
// the access log (#1283). A key matches when, lower-cased and with '-' and
// '_' removed, it equals name, or, for suffix entries, ends with it: so
// access_token, client_secret and x-api-key are caught, while the short
// names (key, sig, code) match only exactly and leave monkey or zipcode be.
var accessLogSecretQueryKeys = []struct {
	name   string
	suffix bool
}{
	{"token", true},
	{"apikey", true},
	{"secret", true},
	{"password", true},
	{"key", false},
	{"sig", false},
	{"code", false},
}

// AccessLogConfig is the "accessLog" config block (#1283). Off by default;
// enabled is read by its exact spelling (applyCanonicalKeys).
type AccessLogConfig struct {
	Enabled bool `json:"enabled"`
	// Path of the log file; empty means access.log next to the database.
	Path string `json:"path,omitempty"`
	// MaskIPv4Bits / MaskIPv6Bits are the prefix lengths kept of a client
	// address: 0-24 (default 24) and 0-64 (default 48).
	MaskIPv4Bits *int `json:"maskIPv4Bits,omitempty"`
	MaskIPv6Bits *int `json:"maskIPv6Bits,omitempty"`
	// MaxSizeMB rolls the file at this size (1-1024, default 50).
	MaxSizeMB int `json:"maxSizeMB,omitempty"`
	// KeepDays deletes rolled files this many days old (1-366, default 14).
	KeepDays int `json:"keepDays,omitempty"`
	// ClientIPHeader names a header carrying the client address (e.g.
	// CF-Connecting-IP), believed only from a webSocket.trustedProxies peer.
	// When it arrives as several lines only the last one is read: that is
	// the one the trusted proxy added, the earlier ones came from the client.
	ClientIPHeader string `json:"clientIPHeader,omitempty"`
}

// accessLogSettings is AccessLogConfig resolved: defaults applied, ranges
// checked, the trusted proxies parsed.
type accessLogSettings struct {
	path           string
	v4Bits, v6Bits int
	maxBytes       int64
	keepDays       int
	clientIPHeader string // canonical header key, or ""
	trusted        []*net.IPNet
	queueSize      int
	flushEvery     time.Duration
	maintainEvery  time.Duration
	now            func() time.Time
	// gzip compresses one rolled file (gzipAccessLogFile); tests replace it.
	gzip func(src string, mtime time.Time, stop <-chan struct{}) error
	// sink wraps the file the buffer writes to; nil in production, a
	// failing writer in tests.
	sink func(*os.File) io.Writer
	// capabilityPaths are the router's capability routes, whose variable
	// segments are redacted (#1297).
	capabilityPaths []capabilityPath
}

// accessLogSettings resolves the accessLog block; ok is false when the log
// is off. dbPath places the default file next to the database.
func (c *Config) accessLogSettings(dbPath string, logf func(string, ...interface{})) (set accessLogSettings, ok bool) {
	if c == nil || c.AccessLog == nil || !c.AccessLog.Enabled {
		return set, false
	}
	if logf == nil {
		logf = log.Printf
	}
	a := c.AccessLog
	set = accessLogSettings{
		path:          strings.TrimSpace(a.Path),
		v4Bits:        accessLogBits(a.MaskIPv4Bits, accessLogDefaultV4Bits, accessLogMaxV4Bits, "maskIPv4Bits", logf),
		v6Bits:        accessLogBits(a.MaskIPv6Bits, accessLogDefaultV6Bits, accessLogMaxV6Bits, "maskIPv6Bits", logf),
		maxBytes:      int64(accessLogRange(a.MaxSizeMB, accessLogDefaultMaxSizeMB, 1, accessLogMaxMaxSizeMB, "maxSizeMB", logf)) << 20,
		keepDays:      accessLogRange(a.KeepDays, accessLogDefaultKeepDays, 1, accessLogMaxKeepDays, "keepDays", logf),
		trusted:       parseCIDRListQuiet(c.WSTrustedProxies()),
		queueSize:     accessLogQueueSize,
		flushEvery:    accessLogFlushEvery,
		maintainEvery: accessLogMaintainEvery,
		now:           time.Now,
	}
	if set.path == "" {
		set.path = filepath.Join(filepath.Dir(dbPath), accessLogFileName)
	}
	if h := strings.TrimSpace(a.ClientIPHeader); h != "" {
		set.clientIPHeader = http.CanonicalHeaderKey(h)
		if len(set.trusted) == 0 {
			logf("[access-log] clientIPHeader %q is ignored: it is believed only from webSocket.trustedProxies, and none are set", h)
		}
	}
	return set, true
}

func accessLogBits(v *int, def, max int, key string, logf func(string, ...interface{})) int {
	if v == nil {
		return def
	}
	if *v < 0 || *v > max {
		logf("[access-log] %s %d is out of range 0-%d; using %d", key, *v, max, def)
		return def
	}
	return *v
}

func accessLogRange(v, def, min, max int, key string, logf func(string, ...interface{})) int {
	if v == 0 {
		return def
	}
	if v < min || v > max {
		logf("[access-log] %s %d is out of range %d-%d; using %d", key, v, min, max, def)
		return def
	}
	return v
}

// accessLogEntry is what a request hands the writer: raw request fields,
// none of them parsed yet. Fixed size, sent by value; the strings share the
// request's memory, which nothing mutates once the request has been read.
type accessLogEntry struct {
	start      time.Time
	dur        time.Duration
	remoteAddr string
	xff        []string // X-Forwarded-For lines, only believed from a trusted peer
	hdrIP      string   // the clientIPHeader value, ditto
	method     string
	host       string
	uri        string
	ua         string
	referer    string
	proto      string
	status     int
	bytes      int64
	ws         bool
	wsClose    bool
}

// accessLogLine is one JSON line of the access log.
type accessLogLine struct {
	TS      string  `json:"ts"`
	IP      string  `json:"ip"`
	Method  string  `json:"method"`
	Host    string  `json:"host"`
	URI     string  `json:"uri"`
	Status  int     `json:"status"`
	Bytes   int64   `json:"bytes"`
	DurMS   float64 `json:"dur_ms"`
	UA      string  `json:"ua"`
	Referer string  `json:"referer"`
	Proto   string  `json:"proto"`
	// WS marks a WebSocket upgrade request. Its first line is written when
	// the handler returns (status 101 once upgraded, or the refusal), and a
	// second one with ws_event "close" when the connection closes: ts is
	// then the close time, dur_ms the connection's lifetime and bytes what
	// the server sent over it.
	WS      bool   `json:"ws,omitempty"`
	WSEvent string `json:"ws_event,omitempty"`
}

// AccessLogStats is the /api/perf accessLog block; absent when the log is off.
// A recorded line ends up in one of written (it reached the file), dropped
// (the queue was full, or the logger closed) or lost (it reached the writer
// but a write or flush failed, e.g. a full disk). The one exception is a
// request that records in the instant Close finishes draining the queue:
// its line is in none of them.
// writeErrors counts failed file operations, not lines: one failed flush
// can lose many lines, and a failed roll, gzip or prune loses none.
type AccessLogStats struct {
	Written     uint64 `json:"written"`
	Dropped     uint64 `json:"dropped"`
	Lost        uint64 `json:"lost"`
	WriteErrors uint64 `json:"writeErrors"`
	Rotations   uint64 `json:"rotations"`
	Queued      int    `json:"queued"`
	QueueCap    int    `json:"queueCap"`
}

// accessLogger owns the channel, the writer goroutine and the file. A nil
// *accessLogger is the "off" logger: wrap returns the handler unchanged.
type accessLogger struct {
	set  accessLogSettings
	logf func(string, ...interface{})
	ch   chan accessLogEntry
	out  *accessLogFile

	closed    atomic.Bool
	stop      chan struct{}
	done      chan struct{}
	closeOnce sync.Once

	// written and lost live on out, which knows when a line reached the
	// file.
	dropped, writeErrors atomic.Uint64

	// maintenance (compress + prune rolled files) runs on a goroutine of its
	// own, started on demand, so a 50 MB gzip never stalls the writer.
	maintMu      sync.Mutex
	maintRunning bool
	maintAgain   bool
	maintWG      sync.WaitGroup

	errOnce sync.Once
}

// startAccessLog opens the access log when the config turns it on; nil, nil
// when it is off. The capability routes of router are redacted (#1297).
func startAccessLog(cfg *Config, dbPath string, router *mux.Router) (*accessLogger, error) {
	set, ok := cfg.accessLogSettings(dbPath, nil)
	if !ok {
		return nil, nil
	}
	set.capabilityPaths = capabilityPaths(router)
	return newAccessLogger(set, log.Printf)
}

func newAccessLogger(set accessLogSettings, logf func(string, ...interface{})) (*accessLogger, error) {
	if logf == nil {
		logf = log.Printf
	}
	if set.now == nil {
		set.now = time.Now
	}
	if set.queueSize <= 0 {
		set.queueSize = accessLogQueueSize
	}
	if set.flushEvery <= 0 {
		set.flushEvery = accessLogFlushEvery
	}
	if set.maintainEvery <= 0 {
		set.maintainEvery = accessLogMaintainEvery
	}
	if set.gzip == nil {
		set.gzip = gzipAccessLogFile
	}
	out, err := openAccessLogFileWith(set.path, set.maxBytes, set.now, set.sink)
	if err != nil {
		return nil, fmt.Errorf("access log: %w", err)
	}
	l := &accessLogger{
		set: set, logf: logf, out: out,
		ch:   make(chan accessLogEntry, set.queueSize),
		stop: make(chan struct{}),
		done: make(chan struct{}),
	}
	go l.run()
	l.kickMaintenance() // compress what a crash left uncompressed, prune old files
	logf("[access-log] writing to %s (IPv4 /%d, IPv6 /%d, roll at %d MB, keep %d days)",
		set.path, set.v4Bits, set.v6Bits, set.maxBytes>>20, set.keepDays)
	return l, nil
}

// record hands e to the writer without ever blocking; a full queue, or a
// closed logger, drops the line and counts it.
func (l *accessLogger) record(e *accessLogEntry) {
	if l.closed.Load() {
		l.dropped.Add(1)
		return
	}
	select {
	case l.ch <- *e:
	default:
		l.dropped.Add(1)
	}
}

// Stats is the /api/perf block; nil for the off logger.
func (l *accessLogger) Stats() *AccessLogStats {
	if l == nil {
		return nil
	}
	return &AccessLogStats{
		Written:     l.out.written.Load(),
		Dropped:     l.dropped.Load(),
		Lost:        l.out.lost.Load(),
		WriteErrors: l.writeErrors.Load(),
		Rotations:   l.out.rotations.Load(),
		Queued:      len(l.ch),
		QueueCap:    cap(l.ch),
	}
}

// Close writes what is queued, flushes and closes the file, and waits for a
// maintenance run in flight, which closing l.stop cancels within one read
// (a gzip in progress is abandoned and redone on the next start). Lines
// recorded afterwards are dropped. Safe to call twice and on the off logger.
func (l *accessLogger) Close() error {
	if l == nil {
		return nil
	}
	var err error
	l.closeOnce.Do(func() {
		l.closed.Store(true)
		close(l.stop)
		<-l.done
		// A record that passed the closed check while the writer drained
		// left its entry behind: count it as dropped, not lose it silently.
		for len(l.ch) > 0 {
			<-l.ch
			l.dropped.Add(1)
		}
		err = l.out.close()
		l.maintWG.Wait()
	})
	return err
}

// run is the writer goroutine: it owns l.out and the encoder.
func (l *accessLogger) run() {
	defer close(l.done)
	flush := time.NewTicker(l.set.flushEvery)
	defer flush.Stop()
	maint := time.NewTicker(l.set.maintainEvery)
	defer maint.Stop()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	for {
		select {
		case e := <-l.ch:
			l.write(&buf, enc, &e)
		case <-flush.C:
			l.flushOut()
		case <-maint.C:
			if l.out.rollIfOld() {
				l.flushOut()
			}
			if rerr := l.out.takeRollErr(); rerr != nil {
				l.fail(rerr)
			}
			l.kickMaintenance()
		case <-l.stop:
			for {
				select {
				case e := <-l.ch:
					l.write(&buf, enc, &e)
				default:
					l.flushOut()
					return
				}
			}
		}
	}
}

func (l *accessLogger) write(buf *bytes.Buffer, enc *json.Encoder, e *accessLogEntry) {
	buf.Reset()
	line := l.line(e)
	if err := enc.Encode(&line); err != nil {
		l.out.lost.Add(1)
		l.fail(err)
		return
	}
	rotated, err := l.out.write(buf.Bytes()) // counts the line written or lost
	if rerr := l.out.takeRollErr(); rerr != nil {
		l.fail(rerr)
	}
	if rotated { // also when the line then failed: the rolled file is there
		l.kickMaintenance()
	}
	if err != nil {
		l.fail(err)
	}
}

func (l *accessLogger) flushOut() {
	if err := l.out.flush(); err != nil {
		l.fail(err)
	}
}

// fail counts one failed file operation (an encode, write, flush, roll,
// gzip or prune) in writeErrors and logs the first error only, so a full
// disk does not flood the server log as well. It does not count lines: the
// lines an operation lost are counted in lost where they were lost.
func (l *accessLogger) fail(err error) {
	l.writeErrors.Add(1)
	l.errOnce.Do(func() {
		l.logf("[access-log] write error (further errors are only counted in /api/perf): %v", err)
	})
}

// line turns an entry into the JSON line: the only place a client address
// is resolved and masked, so nothing unmasked is ever encoded.
func (l *accessLogger) line(e *accessLogEntry) accessLogLine {
	ip := accessLogClientIP(e.remoteAddr, e.xff, e.hdrIP, l.set.trusted)
	ln := accessLogLine{
		TS:      e.start.UTC().Format("2006-01-02T15:04:05.000Z"),
		IP:      maskClientIP(ip, l.set.v4Bits, l.set.v6Bits),
		Method:  clipString(e.method, accessLogMaxShort),
		Host:    clipString(e.host, accessLogMaxHost),
		URI:     clipString(redactQuery(redactCapabilityPath(redactPrefixPath(stripUserinfo(e.uri)), l.set.capabilityPaths)), accessLogMaxURI),
		Status:  e.status,
		Bytes:   e.bytes,
		DurMS:   math.Round(float64(e.dur)/float64(time.Microsecond)) / 1000,
		UA:      clipString(e.ua, accessLogMaxUA),
		Referer: clipString(redactQuery(redactCapabilityPath(redactPrefixPath(stripUserinfo(e.referer)), l.set.capabilityPaths)), accessLogMaxReferer),
		Proto:   clipString(e.proto, accessLogMaxShort),
		WS:      e.ws,
	}
	if e.wsClose {
		ln.WSEvent = "close"
	}
	return ln
}

// accessLogClientIP resolves the client the way the per-IP limits do
// (clientAddrFrom: X-Forwarded-For only from a trusted peer, walked from the
// right). hdr, the clientIPHeader value, wins when the peer is trusted and
// it holds one address; from anyone else it is ignored, like the header.
func accessLogClientIP(remoteAddr string, xff []string, hdr string, trusted []*net.IPNet) net.IP {
	if hdr != "" && !strings.Contains(hdr, ",") && ipInAny(peerIP(remoteAddr), trusted) {
		if ip := parseForwardedHop(hdr); ip != nil {
			return ip
		}
	}
	ip, _ := clientAddrFrom(remoteAddr, xff, trusted)
	return ip
}

// maskClientIP keeps the first v4Bits (IPv4, including v4-mapped IPv6) or
// v6Bits of ip and writes it as a prefix, e.g. 203.0.113.0/24. "" for nil.
func maskClientIP(ip net.IP, v4Bits, v6Bits int) string {
	if ip == nil {
		return ""
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.Mask(net.CIDRMask(v4Bits, 32)).String() + "/" + strconv.Itoa(v4Bits)
	}
	if v6 := ip.To16(); v6 != nil {
		// 6to4 (2002::/16) carries the client's IPv4 address in bits 16-47,
		// which a /48 would keep whole: mask it like that IPv4 address.
		if v6[0] == 0x20 && v6[1] == 0x02 && v6Bits > 16+v4Bits {
			v6Bits = 16 + v4Bits
		}
		return v6.Mask(net.CIDRMask(v6Bits, 128)).String() + "/" + strconv.Itoa(v6Bits)
	}
	return ""
}

// stripUserinfo drops the userinfo (user:pass@) of an absolute URL, as in an
// absolute-form request target (GET http://user:pass@host/x HTTP/1.1, which
// Go accepts) or a Referer. Anything else is returned as is, without
// allocating.
func stripUserinfo(s string) string {
	i := strings.Index(s, "://")
	if i <= 0 {
		return s
	}
	for j := 0; j < i; j++ { // a scheme: ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )
		c := s[j]
		if !('a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || j > 0 && ('0' <= c && c <= '9' || c == '+' || c == '-' || c == '.')) {
			return s
		}
	}
	auth := i + 3
	end := len(s)
	if k := strings.IndexAny(s[auth:], "/?#"); k >= 0 {
		end = auth + k
	}
	at := strings.LastIndexByte(s[auth:end], '@')
	if at < 0 {
		return s
	}
	return s[:auth] + s[auth+at+1:]
}

// prefixAPIPath is where the Prefix API's routes live (#1808).
const prefixAPIPath = "/api/prefix"

// redactPrefixPath keeps only the route of a Prefix API request (#1808) in
// s, a request URI or a Referer URL, so neither a caller's point nor
// anything pasted (a key, in the query or in a path segment) is stored next
// to its address. A path that is or mentions /api/prefix, as sent, decoded
// or cleaned the way the router cleans it (routedPath), becomes the route
// the router sees when that is /api/prefix/suggest or /api/prefix/check,
// and /api/prefix/REDACTED otherwise; the query and fragment are dropped.
// Anything else is returned as is, without allocating.
func redactPrefixPath(s string) string {
	start, end := uriPath(s)
	if start == end {
		return s
	}
	raw, routed := s[start:end], routedPath(s[start:end])
	decoded := raw
	if strings.IndexByte(raw, '%') >= 0 {
		if d, err := url.PathUnescape(raw); err == nil {
			decoded = d
		}
	}
	if !containsFold(decoded, prefixAPIPath) && !containsFold(routed, prefixAPIPath) {
		return s
	}
	route := prefixAPIPath + "/" + accessLogRedacted
	if strings.EqualFold(routed, prefixAPIPath+"/suggest") || strings.EqualFold(routed, prefixAPIPath+"/check") {
		route = routed
	}
	return s[:start] + route
}

// containsFold reports whether s contains sub, case ignored, without
// allocating.
func containsFold(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if strings.EqualFold(s[i:i+len(sub)], sub) {
			return true
		}
	}
	return false
}

// redactQuery replaces the value of every secret query key in s (a request
// URI or a Referer URL) with REDACTED; everything else is kept as sent. It
// allocates only when it has something to redact.
func redactQuery(s string) string {
	q := strings.IndexByte(s, '?')
	if q < 0 {
		return s
	}
	end := len(s)
	if h := strings.IndexByte(s[q+1:], '#'); h >= 0 {
		end = q + 1 + h
	}
	var b strings.Builder
	copied := 0 // s[:copied] is in b once b is in use
	for i := q + 1; i <= end; {
		j := strings.IndexByte(s[i:end], '&')
		if j < 0 {
			j = end - i
		}
		part := s[i : i+j]
		if k, _, hasValue := strings.Cut(part, "="); hasValue && accessLogSecretKey(k) {
			if b.Len() == 0 {
				b.Grow(len(s))
			}
			b.WriteString(s[copied:i])
			b.WriteString(k)
			b.WriteString("=" + accessLogRedacted)
			copied = i + j
		}
		i += j + 1
	}
	if b.Len() == 0 {
		return s
	}
	b.WriteString(s[copied:])
	return b.String()
}

// accessLogSecretKey reports whether a raw (still escaped) query key is on
// accessLogSecretQueryKeys.
func accessLogSecretKey(raw string) bool {
	if strings.ContainsAny(raw, "%+") {
		if k, err := url.QueryUnescape(raw); err == nil {
			raw = k
		}
	}
	// Normalise from the right into buf, so a key too long for it still
	// keeps the suffix the suffix entries are matched against.
	var buf [64]byte
	n := 0
	for i := len(raw) - 1; i >= 0; i-- {
		c := raw[i]
		switch {
		case c == '-' || c == '_' || c == ' ':
			continue
		case 'A' <= c && c <= 'Z':
			c += 'a' - 'A'
		}
		if n == len(buf) {
			break // the suffix is all the matching needs
		}
		n++
		buf[len(buf)-n] = c
	}
	k := buf[len(buf)-n:]
	for _, s := range accessLogSecretQueryKeys {
		if string(k) == s.name || (s.suffix && n >= len(s.name) && string(k[n-len(s.name):]) == s.name) {
			return true
		}
	}
	return false
}

// clipString cuts s to at most n bytes, at a rune boundary.
func clipString(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && n < len(s) && s[n]&0xC0 == 0x80 {
		n--
	}
	return s[:n]
}

// wrap is the middleware. The off logger returns next itself, so a server
// without an access log runs the exact handler chain it always did.
func (l *accessLogger) wrap(next http.Handler) http.Handler {
	if l == nil {
		return next
	}
	hdrKey := l.set.clientIPHeader
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		aw := &accessLogWriter{rw: w, l: l}
		e := &aw.e
		e.start = time.Now()
		e.remoteAddr = r.RemoteAddr
		e.xff = r.Header["X-Forwarded-For"]
		if hdrKey != "" {
			e.hdrIP = lastHeader(r.Header[hdrKey])
		}
		e.method, e.host, e.uri, e.proto = r.Method, r.Host, r.RequestURI, r.Proto
		e.ua = firstHeader(r.Header["User-Agent"])
		e.referer = firstHeader(r.Header["Referer"])
		e.ws = strings.EqualFold(firstHeader(r.Header["Upgrade"]), "websocket")

		next.ServeHTTP(aw, r)

		e.dur = time.Since(e.start)
		if e.status == 0 {
			e.status = http.StatusOK
		}
		l.record(e)
	})
}

func firstHeader(v []string) string {
	if len(v) == 0 {
		return ""
	}
	return v[0]
}

// lastHeader is the last line of a header. For clientIPHeader it is the one
// to believe (#1284 review F4): a trusted proxy that appends its line
// rather than replacing the header leaves the client's own lines before
// it, so a first-line rule would let a client spoof its address past the
// proxy. A proxy that replaces the header sends one line, which is also the
// last.
func lastHeader(v []string) string {
	if len(v) == 0 {
		return ""
	}
	return v[len(v)-1]
}

// accessLogWriter records the status and the bytes written, and passes
// Flush, Hijack and ReadFrom (sendfile) through to the real writer.
type accessLogWriter struct {
	rw http.ResponseWriter
	l  *accessLogger
	e  accessLogEntry
}

func (w *accessLogWriter) Header() http.Header { return w.rw.Header() }

func (w *accessLogWriter) WriteHeader(code int) {
	// 1xx (other than 101) are informational: the real status follows.
	if w.e.status == 0 && (code >= 200 || code == http.StatusSwitchingProtocols) {
		w.e.status = code
	}
	w.rw.WriteHeader(code)
}

func (w *accessLogWriter) Write(b []byte) (int, error) {
	if w.e.status == 0 {
		w.e.status = http.StatusOK
	}
	n, err := w.rw.Write(b)
	w.e.bytes += int64(n)
	return n, err
}

// ReadFrom keeps http.ServeContent's sendfile path when the real writer has
// one.
func (w *accessLogWriter) ReadFrom(src io.Reader) (int64, error) {
	if w.e.status == 0 {
		w.e.status = http.StatusOK
	}
	var n int64
	var err error
	if rf, ok := w.rw.(io.ReaderFrom); ok {
		n, err = rf.ReadFrom(src)
	} else {
		n, err = io.Copy(w.rw, src)
	}
	w.e.bytes += n
	return n, err
}

func (w *accessLogWriter) Flush() {
	if f, ok := w.rw.(http.Flusher); ok {
		f.Flush()
	}
}

// Unwrap lets http.ResponseController reach the real writer's deadlines.
func (w *accessLogWriter) Unwrap() http.ResponseWriter { return w.rw }

// Hijack hands the connection over (the WebSocket upgrade) wrapped, so its
// close writes the second, ws_event "close" line.
func (w *accessLogWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.rw.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	conn, brw, err := h.Hijack()
	if err != nil {
		return conn, brw, err
	}
	if w.e.status == 0 {
		w.e.status = http.StatusSwitchingProtocols
	}
	c := &accessLogConn{Conn: conn, l: w.l, e: w.e, opened: time.Now()}
	c.e.xff = append([]string(nil), w.e.xff...) // outlives the request
	return c, brw, nil
}

// accessLogConn counts what the server sends over a hijacked connection and
// writes the close line once, however often Close is called.
type accessLogConn struct {
	net.Conn
	l      *accessLogger
	e      accessLogEntry
	opened time.Time
	sent   atomic.Int64
	once   sync.Once
}

func (c *accessLogConn) Write(b []byte) (int, error) {
	n, err := c.Conn.Write(b)
	c.sent.Add(int64(n))
	return n, err
}

func (c *accessLogConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() {
		e := c.e
		now := time.Now()
		e.start, e.dur = now, now.Sub(c.opened)
		e.status, e.bytes = http.StatusSwitchingProtocols, c.sent.Load()
		e.ws, e.wsClose = true, true
		c.l.record(&e)
	})
	return err
}
