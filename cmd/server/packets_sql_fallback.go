package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/meshcore-analyzer/configkey"
)

// Limits on the SQLite fallbacks of GET /api/packets (#1697).
//
// A window that reaches packets no longer in memory is read from SQLite
// (#1533, #1653). On a large database such a query can run for seconds, and
// the read pool has four connections (OpenDB), so a few of them at once make
// every other SQLite read wait. Two limits bound them:
//
//   - A deadline: the query runs under a context that ends after
//     timeoutSeconds. modernc.org/sqlite interrupts a running statement when
//     its context ends, and the connection goes back to the pool. The answer
//     then comes from memory with partial: true, as when SQLite fails.
//   - A concurrency limit, the same bounded-wait limiter as cold Reach
//     reports (reachColdLimiter, #341): at most maxConcurrent fallbacks run at
//     once, so with the default of 2 they never hold more than two of the
//     four connections (cold Reach has its own two). A request that finds the limit reached waits up to
//     packetsSQLQueueWait for a slot, then is refused with 429 and
//     Retry-After.
//
// A window inside memory never reaches either limit. The Packets page asks
// for at most 24 h, which can reach further back than memory when little is
// kept or loaded.

// PacketsSQLFallbackConfig is config.json's packetsSqlFallback section.
type PacketsSQLFallbackConfig struct {
	TimeoutSeconds float64 `json:"timeoutSeconds"`
	MaxConcurrent  int     `json:"maxConcurrent"`
}

const (
	packetsSQLDefaultTimeoutSeconds = 8
	packetsSQLDefaultMaxConcurrent  = 2
	// packetsSQLMaxTimeoutSeconds bounds the deadline: a longer one is the
	// unbounded query this section exists to prevent.
	packetsSQLMaxTimeoutSeconds = 60
	// packetsSQLMaxConcurrent keeps at least two of the pool's four
	// connections free (OpenDB).
	packetsSQLMaxConcurrent = 2
	// packetsSQLRetryAfterSeconds is the Retry-After of a refused request:
	// a slot frees when a running fallback ends, at the latest at its
	// deadline.
	packetsSQLRetryAfterSeconds = 2
)

// packetsSQLQueueWait is how long a fallback waits for a slot before it is
// refused. Short: the page itself never needs a fallback, so a queue means
// someone is asking for history faster than it can be read. A var so tests
// can shorten it, as reachColdBuildWait.
var packetsSQLQueueWait = time.Second

// errPacketsSQLBusy says the fallback limit stayed reached for the whole
// queue wait; the handler answers 429.
var errPacketsSQLBusy = errors.New("packets SQL fallback limit reached")

func (c *Config) packetsSQLFallbackConfig() PacketsSQLFallbackConfig {
	if c == nil || c.PacketsSQLFallback == nil {
		return PacketsSQLFallbackConfig{TimeoutSeconds: packetsSQLDefaultTimeoutSeconds, MaxConcurrent: packetsSQLDefaultMaxConcurrent}
	}
	return *c.PacketsSQLFallback
}

// readPacketsSQLFallbackConfig reads packetsSqlFallback from the exact-case
// keys (#884). A value of the wrong type or out of range is logged and
// replaced by its default.
func readPacketsSQLFallbackConfig(keys *configkey.Doc, logf func(string, ...interface{})) *PacketsSQLFallbackConfig {
	const name = "packetsSqlFallback"
	raw := keys.Get(name)
	if raw == nil {
		return nil
	}
	var section map[string]json.RawMessage
	if kioskDecode(raw, &section) != nil {
		logf("[config] %s must be an object, using defaults", name)
		return nil
	}
	c := (*Config)(nil).packetsSQLFallbackConfig()
	var f float64
	get := func(key string, valid func() bool) bool {
		raw := keys.Get(name, key)
		if raw == nil {
			return false
		}
		if kioskDecode(raw, &f) != nil || !valid() {
			logf("[config] invalid %s.%s, using default", name, key)
			return false
		}
		return true
	}
	if get("timeoutSeconds", func() bool { return f > 0 && f <= packetsSQLMaxTimeoutSeconds }) {
		c.TimeoutSeconds = f
	}
	if get("maxConcurrent", func() bool { return f == math.Trunc(f) && f >= 1 && f <= packetsSQLMaxConcurrent }) {
		c.MaxConcurrent = int(f)
	}
	return &c
}

// sqlFallbackLimiter returns the store's fallback limiter, sized from the
// config on first use.
func (s *PacketStore) sqlFallbackLimiter() *reachColdLimiter {
	s.sqlFallbackOnce.Do(func() {
		s.sqlFallbackLim.configure(s.config.packetsSQLFallbackConfig().MaxConcurrent, packetsSQLQueueWait, nil)
	})
	return &s.sqlFallbackLim
}

// runPacketSQL reads q from SQLite under the fallback limits. It returns
// errPacketsSQLBusy when no slot freed within the queue wait, and the
// query's error (the deadline's among them) otherwise.
func (s *PacketStore) runPacketSQL(ctx context.Context, q PacketQuery, grouped bool) (*PacketResult, error) {
	q = s.sqlPacketQuery(q)
	lim := s.sqlFallbackLimiter()
	if err := lim.acquire(ctx); err != nil {
		if errors.Is(err, errReachColdBusy) {
			return nil, errPacketsSQLBusy
		}
		return nil, err
	}
	defer lim.release()
	secs := s.config.packetsSQLFallbackConfig().TimeoutSeconds
	ctx, cancel := context.WithTimeout(ctx, time.Duration(secs*float64(time.Second)))
	defer cancel()
	if s.packetSQL != nil {
		return s.packetSQL(ctx, q, grouped)
	}
	return s.db.queryPacketsSQL(ctx, q, grouped)
}

// queryPacketsSQL is QueryGroupedPacketsContext or QueryPacketsContext.
func (db *DB) queryPacketsSQL(ctx context.Context, q PacketQuery, grouped bool) (*PacketResult, error) {
	if grouped {
		return db.QueryGroupedPacketsContext(ctx, q)
	}
	return db.QueryPacketsContext(ctx, q)
}

// writePacketsSQLBusy429 refuses a history request while the fallback limit
// is reached. 429, not 503: the server is healthy, this work is limited.
func writePacketsSQLBusy429(w http.ResponseWriter) {
	ra := strconv.Itoa(packetsSQLRetryAfterSeconds)
	w.Header().Set("Retry-After", ra)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusTooManyRequests)
	_, _ = w.Write([]byte(`{"error":"too many packet history queries at once","retryAfter":` + ra + `}`))
}
