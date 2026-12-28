package regions

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"sync/atomic"
	"time"
)

// ScopeSupport is immutable evidence for passive display labels, not a
// protocol/key decision. The zero value and a nil snapshot support no names.
type ScopeSupport struct {
	names map[string]struct{}
}

const (
	minScopeSupport = 3
	maxScopeNames   = 16384
	// ScopeSupportInterval is the background refresh cadence.
	ScopeSupportInterval = time.Minute
	// ScopeSupportMaxAge bounds reuse of the last successful read, even when
	// repeated refreshes fail. It does not change the refresh cadence.
	ScopeSupportMaxAge = 30 * time.Minute
	// ScopeSupportStartupTimeout allows the first background scan a cold disk.
	ScopeSupportStartupTimeout = 60 * time.Second
	// ScopeSupportReadTimeout bounds later background and lazy server scans.
	ScopeSupportReadTimeout = 5 * time.Second
)

func scopeSupportName(raw string) string {
	n, ok := Normalize(raw)
	if !ok || n == "#" || n == "#*" {
		return ""
	}
	return n
}

func (s *ScopeSupport) Has(name string) bool {
	if s == nil || name == "" {
		return false
	}
	_, ok := s.names[scopeSupportName(name)]
	return ok
}

// Label suppresses unsupported stored labels without modifying the record.
func (s *ScopeSupport) Label(name string) string {
	if s.Has(name) {
		return name
	}
	return ""
}

func (s *ScopeSupport) OwnLabel(name, confirmedAt string) string {
	if strings.TrimSpace(confirmedAt) != "" {
		return name
	}
	return s.Label(name)
}

// SupportChoice consumes already-computed label candidates. Unique matches
// keep their existing storage semantics; support only resolves uncertainty in
// metadata. A zero value has no supported candidates.
type SupportChoice struct {
	last, supported       string
	count, supportedCount int
}

func (c *SupportChoice) Add(s *ScopeSupport, name string) {
	c.count++
	c.last = name
	if s.Has(name) {
		c.supported = name
		c.supportedCount++
	}
}

func (c SupportChoice) Name() string {
	if c.count == 1 {
		return c.last
	}
	if c.supportedCount == 1 {
		return c.supported
	}
	return ""
}

type SupportOptions struct {
	HasScopeName, HasConfiguredScope bool
	PacketDays, ChannelDays          int
}

// ReadScopeSupport reads one SQLite snapshot. Counts come from transmissions,
// never observations. Retention matches the ingestor's packet/channel policy;
// node declarations come only from the active node table, never default_scope.
func ReadScopeSupport(ctx context.Context, db *sql.DB, now time.Time, opts SupportOptions) (*ScopeSupport, error) {
	result := &ScopeSupport{names: make(map[string]struct{})}
	if !opts.HasScopeName && !opts.HasConfiguredScope {
		return result, nil
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if opts.HasScopeName {
		query := `SELECT scope_name, COUNT(*) FROM transmissions WHERE scope_name IS NOT NULL AND scope_name <> ''`
		args := []any{}
		if opts.PacketDays > 0 {
			cutoff := now.UTC().AddDate(0, 0, -opts.PacketDays).Format(time.RFC3339)
			query += ` AND (first_seen >= ?`
			args = append(args, cutoff)
			if opts.ChannelDays > opts.PacketDays {
				query += ` OR (payload_type = 5 AND first_seen >= ?)`
				args = append(args, now.UTC().AddDate(0, 0, -opts.ChannelDays).Format(time.RFC3339))
			}
			query += `)`
		}
		rows, err := tx.QueryContext(ctx, query+` GROUP BY scope_name LIMIT ?`, append(args, maxScopeNames+1)...)
		if err != nil {
			return nil, fmt.Errorf("read transmission scope support: %w", err)
		}
		counts := make(map[string]int)
		for i := 0; rows.Next(); i++ {
			var scope string
			var n int
			if err := rows.Scan(&scope, &n); err != nil {
				rows.Close()
				return nil, err
			}
			if i == maxScopeNames {
				rows.Close()
				return nil, fmt.Errorf("transmission scope evidence exceeds %d distinct labels", maxScopeNames)
			}
			if name := scopeSupportName(scope); name != "" {
				counts[name] += n
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
		for name, count := range counts {
			if count >= minScopeSupport {
				result.names[name] = struct{}{}
			}
		}
	}
	if opts.HasConfiguredScope {
		rows, err := tx.QueryContext(ctx, `SELECT configured_scope FROM nodes WHERE configured_scope IS NOT NULL AND configured_scope <> ''`)
		if err != nil {
			return nil, fmt.Errorf("read declared scope support: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var scopes string
			if err := rows.Scan(&scopes); err != nil {
				return nil, err
			}
			for more := true; more; {
				var raw string
				raw, scopes, more = strings.Cut(scopes, ",")
				if name := scopeSupportName(raw); name != "" {
					result.names[name] = struct{}{}
				}
				if len(result.names) > maxScopeNames {
					return nil, fmt.Errorf("scope evidence exceeds %d distinct labels", maxScopeNames)
				}
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return result, nil
}

type supportSnapshot struct {
	set     *ScopeSupport
	expires time.Time
}

// SupportCache publishes a complete snapshot atomically. Queries belong to
// its worker, outside packet and store locks. An expired set is never used.
type SupportCache struct {
	current atomic.Pointer[supportSnapshot]
}

func (c *SupportCache) Current(now time.Time) (*ScopeSupport, bool) {
	if v := c.current.Load(); v != nil && now.Before(v.expires) {
		return v.set, true
	}
	return nil, false
}

// Refresh replaces the cache only after a successful read. On a failure it
// returns the last good set if it is still within its original expiry.
func (c *SupportCache) Refresh(ctx context.Context, db *sql.DB, opts SupportOptions) (*ScopeSupport, error) {
	started := time.Now()
	set, err := ReadScopeSupport(ctx, db, started, opts)
	if err != nil {
		previous, _ := c.Current(time.Now())
		return previous, err
	}
	c.Publish(set, started.Add(ScopeSupportMaxAge))
	return set, nil
}

func (c *SupportCache) Publish(set *ScopeSupport, expires time.Time) {
	if old := c.current.Load(); old != nil && equalScopeSupport(old.set, set) {
		set = old.set // unchanged evidence keeps downstream cache identity
	}
	c.current.Store(&supportSnapshot{set: set, expires: expires})
}

func equalScopeSupport(a, b *ScopeSupport) bool {
	if a == nil || b == nil {
		return a == b
	}
	if len(a.names) != len(b.names) {
		return false
	}
	for name := range a.names {
		if _, ok := b.names[name]; !ok {
			return false
		}
	}
	return true
}
