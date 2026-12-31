package main

import (
	"context"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// Companion Scouts (account/scout.go): the two reads of a key's observer
// row the link and sign-in rules make, inside the caller's transaction.
// Each is one lookup by the observers' primary key, both spellings of the
// id, and runs only on a link code, a link proof or a companion add, never
// per packet.

// scoutNow reports whether pubkey's observer reports a downlink state now.
func scoutNow(ctx context.Context, q queryer, pubkey string) (bool, error) {
	up, low := observerIDs(pubkey)
	var yes bool
	err := q.QueryRowContext(ctx, account.ScoutNowSQL, up, low).Scan(&yes)
	return yes, err
}

// scoutSince reports whether pubkey's observer reported a downlink state at
// or after cutoff (Unix seconds). The ingestor makes downlink_seen_at
// itself, so it is always there.
func scoutSince(ctx context.Context, q queryer, pubkey string, cutoff int64) (bool, error) {
	up, low := observerIDs(pubkey)
	var yes bool
	err := q.QueryRowContext(ctx, account.ScoutSinceSQL(true), up, low, cutoff).Scan(&yes)
	return yes, err
}
