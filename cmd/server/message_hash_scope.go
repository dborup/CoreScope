package main

// #1045: how many channel and direct messages were sent with a 1-byte path
// hash and/or without a scope, over 24 h, 7 days and 30 days. #1522 adds the
// 2-byte and 3-byte widths, each with its own "of these, no scope" count, so
// the three can be compared.
//
// What counts (owner/coordinator decision on #1045): GRP_TXT (channel) and
// TXT_MSG (direct message) transmissions sent as flood, once per
// transmission (the transmissions table, never observations). Direct-routed
// messages (routes 2/3) carry no scope by design and are left out; their
// count is reported as DirectRouted so the page can say so.
//
// The marks are the Channels page's, from the same inputs:
//   - 1/2/3-byte: packetpath.SenderHashSize over substr(raw_hex, 1, 12), the
//     helper and the prefix behind "Sent with: N-byte". A flood encodes the
//     width even with zero hops (firmware Mesh::sendFlood →
//     setPathHashSizeAndCount(size, 0); docs/packet_format.md path_length),
//     so a zero-hop 0x00 flood is 1-byte. A width SenderHashSize cannot
//     establish (missing path byte, the reserved 0b11 width) is counted as
//     UnknownHashSize, never as a width.
//   - no scope: route_type 1 (FLOOD), public/app.js isUnscopedFlood. A
//     TRANSPORT_FLOOD (0) carries a scope whether or not its region name was
//     resolved. A message whose route type was not decoded is UnknownScope,
//     never "no scope".
//
// Cost: one read-only GROUP BY over the idx_transmissions_first_seen range
// for the 30-day window, bucketed into the three windows in the same pass
// (messageHashScopeSQL; the "+payload_type" keeps the planner off the
// payload_type index, which would visit every message ever stored). The
// result is cached for all three windows together (messageHashScopeCache):
// single flight, a stale result is served at once with its age while one
// rebuild runs in the background with its own, longer limit (#1455: a
// request-bound build on a small server never finishes).

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/meshcore-analyzer/packetpath"
)

const (
	// messageHashScopeTTL: how long a finished result is served as fresh.
	messageHashScopeTTL = 5 * time.Minute
	// messageHashScopeWait: how long a request with no finished result waits
	// for the first build before it answers "building".
	messageHashScopeWait = 8 * time.Second
	// messageHashScopeBuildTimeout bounds one background build. Longer than a
	// request may wait, so a slow server still finishes and caches (#1455).
	messageHashScopeBuildTimeout = 5 * time.Minute
)

// MessageHashScopeCounts is one message kind in one window. Total is every
// counted message (flood, or route not decoded); the other fields are subsets
// of it. OneByte/NoScope/Both are the marks; UnknownHashSize and UnknownScope
// are messages whose width or scope could not be established.
//
// #1522: TwoByte and ThreeByte are the other two widths, so OneByte + TwoByte
// + ThreeByte + UnknownHashSize = Total. Both is OneByte's "of these, no
// scope"; TwoByteNoScope and ThreeByteNoScope are the same for the other two
// widths. The new fields follow the old ones, which keep their order and
// meaning.
type MessageHashScopeCounts struct {
	Total            int `json:"total"`
	OneByte          int `json:"oneByte"`
	NoScope          int `json:"noScope"`
	Both             int `json:"both"`
	UnknownHashSize  int `json:"unknownHashSize"`
	UnknownScope     int `json:"unknownScope"`
	TwoByte          int `json:"twoByte"`
	ThreeByte        int `json:"threeByte"`
	TwoByteNoScope   int `json:"twoByteNoScope"`
	ThreeByteNoScope int `json:"threeByteNoScope"`
}

func (c *MessageHashScopeCounts) add(o MessageHashScopeCounts) {
	c.Total += o.Total
	c.OneByte += o.OneByte
	c.NoScope += o.NoScope
	c.Both += o.Both
	c.UnknownHashSize += o.UnknownHashSize
	c.UnknownScope += o.UnknownScope
	c.TwoByte += o.TwoByte
	c.ThreeByte += o.ThreeByte
	c.TwoByteNoScope += o.TwoByteNoScope
	c.ThreeByteNoScope += o.ThreeByteNoScope
}

// MessageHashScopeWindow is one window. CoveredDays is how much of it the
// database holds of every kind of traffic, direct messages included; Complete
// is true only when that reaches back to Since. Channel messages can be kept
// longer (retention.channelDays, #296), so ChannelCoveredDays stands alone.
// Neither sees a pause in the reception inside the covered part.
type MessageHashScopeWindow struct {
	Window             string                 `json:"window"`
	Days               float64                `json:"days"`
	Since              string                 `json:"since"`
	CoveredDays        float64                `json:"coveredDays"`
	Complete           bool                   `json:"complete"`
	ChannelCoveredDays float64                `json:"channelCoveredDays"`
	Channel            MessageHashScopeCounts `json:"channel"`
	Direct             MessageHashScopeCounts `json:"direct"`
	All                MessageHashScopeCounts `json:"all"`
	DirectRouted       int                    `json:"directRouted"`
}

// MessageHashScopeResponse is GET /api/analytics/message-hash-scope.
type MessageHashScopeResponse struct {
	GeneratedAt  string                   `json:"generatedAt,omitempty"`
	AgeSeconds   int64                    `json:"ageSeconds"`
	Refreshing   bool                     `json:"refreshing"`
	Building     bool                     `json:"building"`
	LastError    string                   `json:"lastError,omitempty"`
	OldestPacket string                   `json:"oldestPacket,omitempty"`
	Windows      []MessageHashScopeWindow `json:"windows"`
}

var messageHashScopeWindows = []struct {
	name string
	dur  time.Duration
}{
	{"24h", 24 * time.Hour},
	{"7d", 7 * 24 * time.Hour},
	{"30d", 30 * 24 * time.Hour},
}

// messageHashScopeSQL: w is the narrowest window a row belongs to (0 = 24 h,
// 1 = 7 d, 2 = 30 d). Args: messageHashScopeArgs.
//
// head is the frame's header byte plus its path_length byte, read at the
// offset the header's own route bits give (firmware Packet::readFrom: 4
// transport-code bytes first on routes 0/3), exactly the two bytes
// packetpath.SenderHashSize reads. The route bits are the header's low two
// bits, so the header's second hex digit decides: 0/4/8/c (route 0) and
// 3/7/b/f (route 3) are transport. Grouping on these 4 hex digits instead of
// a longer prefix keeps the groups to a few hundred; messageHashScopeFrame
// rebuilds a frame SenderHashSize reads the same way.
const messageHashScopeSQL = `
	SELECT payload_type, route_type,
		CASE WHEN first_seen >= ? THEN 0 WHEN first_seen >= ? THEN 1 ELSE 2 END AS w,
		substr(raw_hex, 1, 2) ||
			CASE WHEN lower(substr(raw_hex, 2, 1)) IN ('0', '4', '8', 'c', '3', '7', 'b', 'f')
				THEN substr(raw_hex, 11, 2) ELSE substr(raw_hex, 3, 2) END AS head,
		COUNT(*)
	FROM transmissions
	WHERE first_seen >= ? AND +payload_type IN (2, 5) -- PayloadTXT_MSG, PayloadGRP_TXT
	GROUP BY payload_type, route_type, w, head`

// messageHashScopeFrame rebuilds a frame from messageHashScopeSQL's head: the
// header, zeroed transport codes when the header's route carries them, then
// the path byte (if the stored frame had one).
func messageHashScopeFrame(head string) string {
	if len(head) < 2 {
		return head
	}
	if route, ok := packetpath.RouteTypeFromRawHex(head); ok && packetpath.IsTransportRoute(route) {
		return head[:2] + "00000000" + head[2:]
	}
	return head
}

func messageHashScopeSince(now time.Time, d time.Duration) string {
	return now.Add(-d).UTC().Format(time.RFC3339)
}

func messageHashScopeArgs(now time.Time) []interface{} {
	return []interface{}{
		messageHashScopeSince(now, messageHashScopeWindows[0].dur),
		messageHashScopeSince(now, messageHashScopeWindows[1].dur),
		messageHashScopeSince(now, messageHashScopeWindows[2].dur),
	}
}

// classifyMessageHashScope returns one group's counts, or directRouted=true
// for a direct-routed message that is left out.
func classifyMessageHashScope(routeType sql.NullInt64, head string, n int) (c MessageHashScopeCounts, directRouted bool) {
	if routeType.Valid && (routeType.Int64 == RouteDirect || routeType.Int64 == RouteTransportDirect) {
		return c, true
	}
	c.Total = n
	// size counts the width; noScope its "of these, no scope" (#1522).
	var size, noScope *int
	switch packetpath.SenderHashSize(messageHashScopeFrame(head)) {
	case 1:
		size, noScope = &c.OneByte, &c.Both
	case 2:
		size, noScope = &c.TwoByte, &c.TwoByteNoScope
	case 3:
		size, noScope = &c.ThreeByte, &c.ThreeByteNoScope
	default:
		size = &c.UnknownHashSize
	}
	*size = n
	switch {
	case !routeType.Valid || (routeType.Int64 != RouteFlood && routeType.Int64 != RouteTransportFlood):
		c.UnknownScope = n
	case routeType.Int64 == RouteFlood:
		c.NoScope = n
		if noScope != nil {
			*noScope = n
		}
	}
	return c, false
}

// How far back the kept data reaches. Everything but channel messages is
// pruned at retention.packetDays, so the oldest other packet marks where
// direct messages end; channel messages can be kept longer
// (retention.channelDays, #296). The arg bounds both walks to
// messageHashScopeLookback: a year of kept channel messages is not read
// through, and an old row behind a long gap in the reception does not count.
const (
	messageHashScopeOldestOtherSQL = `
	SELECT first_seen FROM transmissions
	WHERE first_seen >= ? AND +payload_type IS NOT 5 -- PayloadGRP_TXT
	ORDER BY first_seen LIMIT 1`
	messageHashScopeOldestChannelSQL = `
	SELECT first_seen FROM transmissions
	WHERE first_seen >= ? AND +payload_type = 5 -- PayloadGRP_TXT
	ORDER BY first_seen LIMIT 1`
)

// messageHashScopeLookback is a day more than the widest window: traffic in
// that day shows that the window was covered from its start.
const messageHashScopeLookback = 31 * 24 * time.Hour

// messageHashScopeEdges returns the oldest kept packet that is not a channel
// message, and the oldest of any kind, within the lookback. With only one kind
// kept both are that one's; with neither both are zero.
func (db *DB) messageHashScopeEdges(ctx context.Context, now time.Time) (other, channel time.Time, err error) {
	since := messageHashScopeSince(now, messageHashScopeLookback)
	oldest := func(query string) (time.Time, error) {
		var v string
		err := db.conn.QueryRowContext(ctx, query, since).Scan(&v)
		if err == sql.ErrNoRows {
			return time.Time{}, nil
		}
		return parseMessageHashScopeTime(v), err
	}
	if other, err = oldest(messageHashScopeOldestOtherSQL); err != nil {
		return other, channel, err
	}
	if channel, err = oldest(messageHashScopeOldestChannelSQL); err != nil {
		return other, channel, err
	}
	if other.IsZero() {
		other = channel
	} else if channel.IsZero() || other.Before(channel) {
		channel = other // kept at least as long as the rest, just not heard
	}
	return other, channel, nil
}

func parseMessageHashScopeTime(v string) time.Time {
	for _, layout := range []string{time.RFC3339, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, v); err == nil {
			return t
		}
	}
	return time.Time{}
}

// messageHashScopeCovered is how many days of the window [now-dur, now] lie
// after oldest, and whether that is all of it.
func messageHashScopeCovered(oldest, now time.Time, dur time.Duration) (days float64, complete bool) {
	switch {
	case oldest.IsZero() || !oldest.Before(now):
		return 0, false
	case !oldest.After(now.Add(-dur)):
		return dur.Hours() / 24, true
	}
	return now.Sub(oldest).Hours() / 24, false
}

// GetMessageHashScopeStats builds all three windows in one read-only query.
func (db *DB) GetMessageHashScopeStats(ctx context.Context, now time.Time) (*MessageHashScopeResponse, error) {
	now = now.UTC()
	resp := &MessageHashScopeResponse{GeneratedAt: now.Format(time.RFC3339)}

	var oldest sql.NullString
	if err := db.conn.QueryRowContext(ctx, `SELECT MIN(first_seen) FROM transmissions`).Scan(&oldest); err != nil {
		return nil, fmt.Errorf("message hash/scope oldest packet: %w", err)
	}
	resp.OldestPacket = oldest.String
	otherEdge, channelEdge, err := db.messageHashScopeEdges(ctx, now)
	if err != nil {
		return nil, fmt.Errorf("message hash/scope coverage: %w", err)
	}

	resp.Windows = make([]MessageHashScopeWindow, len(messageHashScopeWindows))
	for i, w := range messageHashScopeWindows {
		since := now.Add(-w.dur)
		win := MessageHashScopeWindow{Window: w.name, Days: w.dur.Hours() / 24, Since: since.Format(time.RFC3339)}
		win.CoveredDays, win.Complete = messageHashScopeCovered(otherEdge, now, w.dur)
		win.ChannelCoveredDays, _ = messageHashScopeCovered(channelEdge, now, w.dur)
		resp.Windows[i] = win
	}

	rows, err := db.conn.QueryContext(ctx, messageHashScopeSQL, messageHashScopeArgs(now)...)
	if err != nil {
		return nil, fmt.Errorf("message hash/scope query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var payloadType int
		var routeType sql.NullInt64
		var bucket, n int
		var head sql.NullString
		if err := rows.Scan(&payloadType, &routeType, &bucket, &head, &n); err != nil {
			return nil, fmt.Errorf("message hash/scope scan: %w", err)
		}
		c, directRouted := classifyMessageHashScope(routeType, head.String, n)
		// A row in window b also belongs to every wider window.
		for i := bucket; i >= 0 && i < len(resp.Windows); i++ {
			win := &resp.Windows[i]
			if directRouted {
				win.DirectRouted += n
				continue
			}
			if payloadType == PayloadGRP_TXT {
				win.Channel.add(c)
			} else {
				win.Direct.add(c)
			}
			win.All.add(c)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("message hash/scope iteration: %w", err)
	}
	return resp, nil
}

// messageHashScopeCache holds the last finished result for all three windows.
type messageHashScopeCache struct {
	ttl   time.Duration
	wait  time.Duration
	build func(ctx context.Context) (*MessageHashScopeResponse, error)

	mu       sync.Mutex
	resp     *MessageHashScopeResponse
	at       time.Time
	lastErr  string
	failedAt time.Time     // when the last build failed; no new build for ttl after it
	building chan struct{} // non-nil while a build runs; closed when it ends
}

type messageHashScopeServe struct {
	resp       *MessageHashScopeResponse
	age        time.Duration
	refreshing bool
	lastErr    string
}

// startLocked starts one background build unless one runs. Caller holds mu.
func (c *messageHashScopeCache) startLocked() chan struct{} {
	if c.building != nil {
		return c.building
	}
	done := make(chan struct{})
	c.building = done
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), messageHashScopeBuildTimeout)
		defer cancel()
		resp, err := c.buildSafely(ctx)
		c.mu.Lock()
		if err != nil {
			c.lastErr, c.failedAt = err.Error(), time.Now()
		} else {
			c.resp, c.at, c.lastErr, c.failedAt = resp, time.Now(), "", time.Time{}
		}
		c.building = nil
		c.mu.Unlock()
		close(done)
	}()
	return done
}

// buildSafely turns a panic into a failed build: it runs in its own goroutine,
// where a panic would stop the server.
func (c *messageHashScopeCache) buildSafely(ctx context.Context) (resp *MessageHashScopeResponse, err error) {
	defer func() {
		if p := recover(); p != nil {
			resp, err = nil, fmt.Errorf("build panicked: %v", p)
		}
	}()
	return c.build(ctx)
}

func (c *messageHashScopeCache) snapshotLocked() messageHashScopeServe {
	s := messageHashScopeServe{resp: c.resp, refreshing: c.building != nil, lastErr: c.lastErr}
	if c.resp != nil {
		s.age = time.Since(c.at)
	}
	return s
}

// backingOffLocked: a build failed less than ttl ago, so a struggling
// database is not asked again at once. Caller holds mu.
func (c *messageHashScopeCache) backingOffLocked() bool {
	return !c.failedAt.IsZero() && time.Since(c.failedAt) < c.ttl
}

// serve returns a fresh result, else the last finished one with its age while
// one rebuild runs, else waits up to c.wait for the first build. After a
// failed build no new one starts for ttl.
func (c *messageHashScopeCache) serve() messageHashScopeServe {
	c.mu.Lock()
	if c.resp != nil || (c.building == nil && c.backingOffLocked()) {
		if c.resp != nil && time.Since(c.at) >= c.ttl && !c.backingOffLocked() {
			c.startLocked()
		}
		s := c.snapshotLocked()
		c.mu.Unlock()
		return s
	}
	done := c.startLocked()
	c.mu.Unlock()

	timer := time.NewTimer(c.wait)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.snapshotLocked()
}

func (s *Server) handleMessageHashScope(w http.ResponseWriter, r *http.Request) {
	got := s.messageHashScope.serve()
	if got.resp == nil {
		if !got.refreshing && got.lastErr != "" {
			writeError(w, http.StatusServiceUnavailable, "message hash/scope stats: "+got.lastErr)
			return
		}
		writeJSON(w, &MessageHashScopeResponse{Building: true, Refreshing: true, Windows: []MessageHashScopeWindow{}})
		return
	}
	out := *got.resp
	out.AgeSeconds = int64(got.age / time.Second)
	out.Refreshing = got.refreshing
	out.LastError = got.lastErr
	writeJSON(w, &out)
}

func messageHashScopeSchemas() map[string]*openAPISchema {
	count := func(d string) *openAPISchema { return &openAPISchema{Type: "integer", Description: d} }
	return map[string]*openAPISchema{
		"MessageHashScopeCounts": {Type: "object", Properties: map[string]*openAPISchema{
			"total":            count("Counted messages (flood, or route not decoded); the share denominator of every count except the three \"of these, no scope\" ones, whose denominator is their own width's count."),
			"oneByte":          count("Sent with a 1-byte path hash."),
			"noScope":          count("Sent as plain FLOOD, without a scope."),
			"both":             count("1-byte path hash and no scope (oneByte's \"of these, no scope\")."),
			"unknownHashSize":  count("Path hash width not readable from the stored frame."),
			"unknownScope":     count("Route type not decoded, so the scope is unknown."),
			"twoByte":          count("Sent with a 2-byte path hash. oneByte + twoByte + threeByte + unknownHashSize = total."),
			"threeByte":        count("Sent with a 3-byte path hash."),
			"twoByteNoScope":   count("2-byte path hash and no scope; a subset of twoByte and of noScope."),
			"threeByteNoScope": count("3-byte path hash and no scope; a subset of threeByte and of noScope."),
		}},
		"MessageHashScopeWindow": {Type: "object", Properties: map[string]*openAPISchema{
			"window":             {Type: "string", Enum: []string{"24h", "7d", "30d"}},
			"days":               {Type: "number", Description: "The window's length in days."},
			"since":              {Type: "string", Description: "Window start (RFC3339)."},
			"coveredDays":        {Type: "number", Description: "Days of the window the database holds of every kind of traffic, direct messages included."},
			"channelCoveredDays": {Type: "number", Description: "The same for channel messages alone, which the server can keep longer."},
			"complete":           {Type: "boolean", Description: "coveredDays is the whole window."},
			"channel":            openAPIRef("MessageHashScopeCounts"),
			"direct":             openAPIRef("MessageHashScopeCounts"),
			"all":                openAPIRef("MessageHashScopeCounts"),
			"directRouted":       count("Direct-routed channel and direct messages, left out of every count."),
		}},
		"MessageHashScopeResponse": {Type: "object", Properties: map[string]*openAPISchema{
			"generatedAt":  {Type: "string", Description: "When this result was built (RFC3339)."},
			"ageSeconds":   {Type: "integer", Description: "Seconds since generatedAt."},
			"refreshing":   {Type: "boolean", Description: "A rebuild is running."},
			"building":     {Type: "boolean", Description: "No result yet; the first build is running."},
			"lastError":    {Type: "string", Description: "Why the last rebuild failed, while an older result is served."},
			"oldestPacket": {Type: "string", Description: "first_seen of the oldest kept transmission."},
			"windows":      {Type: "array", Items: openAPIRef("MessageHashScopeWindow"), Description: "24h, 7d and 30d, in that order."},
		}},
	}
}
