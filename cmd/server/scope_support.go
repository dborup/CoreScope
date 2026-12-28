package main

import (
	"context"
	"database/sql"
	"log"
	"strings"
	"time"

	"github.com/meshcore-analyzer/regions"
)

// scopeSupportSnapshot is an atomic lookup in the running server. Standalone
// DB users without a background worker coalesce one bounded, lazy refresh;
// call before opening another cursor or taking a store lock.
func (db *DB) scopeSupportSnapshot(ctx context.Context) *regions.ScopeSupport {
	if db == nil {
		return nil
	}
	if set, current := db.scopeSupport.Current(time.Now()); current {
		return set
	}
	if db.scopeSupportBackground {
		return nil
	}
	ch := db.scopeSupportLoad.DoChan("snapshot", func() (any, error) {
		if set, current := db.scopeSupport.Current(time.Now()); current {
			return set, nil
		}
		// A single request going away must not cancel the coalesced read.
		return db.refreshScopeSupport(context.Background(), regions.ScopeSupportReadTimeout), nil
	})
	select {
	case <-ctx.Done():
		return nil
	case result := <-ch:
		set, _ := result.Val.(*regions.ScopeSupport)
		return set
	}
}

func (db *DB) refreshScopeSupport(ctx context.Context, timeout time.Duration) *regions.ScopeSupport {
	opts := regions.SupportOptions{HasScopeName: db.hasScopeName(), HasConfiguredScope: db.hasConfiguredScope(), PacketDays: db.scopeSupportPacketDays, ChannelDays: db.scopeSupportChannelDays}
	qctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	set, err := db.scopeSupport.Refresh(qctx, db.conn, opts)
	if err != nil && ctx.Err() == nil {
		log.Printf("[regions] scope support refresh failed: %v", err)
	}
	return set
}

// currentScopeSupport is safe while a store lock or cursor is already held.
func currentScopeSupport(db *DB) *regions.ScopeSupport {
	if db == nil {
		return nil
	}
	set, _ := db.scopeSupport.Current(time.Now())
	return set
}

func (db *DB) startScopeSupport(retention *RetentionConfig) func() {
	db.scopeSupportBackground = true
	if retention != nil {
		db.scopeSupportPacketDays, db.scopeSupportChannelDays = retention.PacketDays, retention.ChannelDays
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(regions.ScopeSupportInterval)
		defer ticker.Stop()
		timeout := regions.ScopeSupportStartupTimeout
		for {
			db.refreshScopeSupport(ctx, timeout)
			timeout = regions.ScopeSupportReadTimeout
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

// scopeNameValue preserves the API distinction between NULL (unscoped)
// and the empty string (scope present, name unknown).
func scopeNameValue(set *regions.ScopeSupport, stored sql.NullString) any {
	if !stored.Valid {
		return nil
	}
	return set.Label(stored.String)
}

func storeScopeNameValue(set *regions.ScopeSupport, stored string) any {
	if stored == "" {
		return nil // StoreTx does not retain the SQL NULL marker.
	}
	return set.Label(stored)
}

func ownScopeValue(set *regions.ScopeSupport, stored, confirmedAt sql.NullString) any {
	// Legacy rows can explicitly say the advert's scope was unknown (empty
	// string). That is distinct from SQL NULL; neither supplies evidence.
	if !stored.Valid || stored.String == "" || strings.TrimSpace(confirmedAt.String) != "" {
		return nullStr(stored)
	}
	return nilIfEmpty(set.Label(stored.String))
}

func (db *DB) ownScopeSupport() *regions.ScopeSupport {
	if !db.hasDefaultScope() {
		return nil
	}
	return db.scopeSupportSnapshot(context.Background())
}

func (db *DB) packetScopeSupport(ctx context.Context) *regions.ScopeSupport {
	if db == nil || !db.hasScopeName() {
		return nil
	}
	return db.scopeSupportSnapshot(ctx)
}

func (db *DB) defaultScopeConfirmationColumn() string {
	if db.hasDefaultScopeConfirmedAt() {
		return "default_scope_confirmed_at"
	}
	return "NULL"
}
