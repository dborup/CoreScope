package main

import (
	"context"
	"database/sql"
	"log"
	"time"

	"github.com/meshcore-analyzer/regions"
)

// startScopeSupport scans on a separate read-only connection: it never takes
// writerMu or blocks MQTT startup. Until the first successful refresh, only
// the existing unambiguous labels are stored. No stored packets are revisited.
func (s *Store) startScopeSupport(packetDays, channelDays int) func() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		db, err := sql.Open("sqlite", clientRxReadOnlyDSN(s.path))
		if err != nil {
			log.Printf("[regions] scope support unavailable: %v", err)
			return
		}
		defer db.Close()
		db.SetMaxOpenConns(1)
		opts := regions.SupportOptions{HasScopeName: true, HasConfiguredScope: true, PacketDays: packetDays, ChannelDays: channelDays}
		ticker := time.NewTicker(regions.ScopeSupportInterval)
		defer ticker.Stop()
		timeout := regions.ScopeSupportStartupTimeout
		for {
			s.refreshScopeSupport(ctx, db, opts, timeout)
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

func (s *Store) refreshScopeSupport(ctx context.Context, db *sql.DB, opts regions.SupportOptions, timeout time.Duration) {
	qctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	_, err := s.scopeSupport.Refresh(qctx, db, opts)
	if err != nil && ctx.Err() == nil {
		log.Printf("[regions] scope support refresh failed: %v", err)
	}
}
