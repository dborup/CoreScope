package main

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/meshcore-analyzer/regions"
)

func TestScopeSupport1810_RefreshFailureAndRecovery(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	exec := func(statement string) {
		t.Helper()
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	ctx := context.Background()
	opts := regions.SupportOptions{HasConfiguredScope: true}
	store := &Store{}
	store.refreshScopeSupport(ctx, db, opts, regions.ScopeSupportStartupTimeout) // no nodes table
	if got, current := store.scopeSupport.Current(time.Now()); current || got != nil {
		t.Errorf("failed cold refresh published a snapshot: %v, %v", got, current)
	}
	exec(`CREATE TABLE nodes(configured_scope TEXT); INSERT INTO nodes VALUES ('#declared')`)
	started := time.Now()
	store.refreshScopeSupport(ctx, db, opts, regions.ScopeSupportReadTimeout)
	finished := time.Now()
	good, current := store.scopeSupport.Current(finished)
	if !current || !good.Has("#declared") {
		t.Fatal("successful retry did not publish the configured scope")
	}
	if _, current := store.scopeSupport.Current(started.Add(29 * time.Minute)); !current {
		t.Error("the last good snapshot must last for 30 minutes")
	}
	if _, current := store.scopeSupport.Current(finished.Add(30 * time.Minute)); current {
		t.Error("the last good snapshot must not outlive 30 minutes")
	}
	expires := time.Now().Add(10 * time.Minute)
	store.scopeSupport.Publish(good, expires)
	exec(`DROP TABLE nodes`)
	store.refreshScopeSupport(ctx, db, opts, regions.ScopeSupportReadTimeout)
	if got, current := store.scopeSupport.Current(expires.Add(-time.Nanosecond)); !current || got != good {
		t.Errorf("failed refresh lost the last good snapshot before its expiry: %v, %v", got, current)
	}
	if got, current := store.scopeSupport.Current(expires); current || got != nil {
		t.Errorf("failed refresh renewed the original expiry: %v, %v", got, current)
	}
	store.scopeSupport.Publish(good, time.Now().Add(-time.Minute))
	store.refreshScopeSupport(ctx, db, opts, regions.ScopeSupportReadTimeout)
	if got, current := store.scopeSupport.Current(time.Now()); current || got != nil {
		t.Errorf("failed refresh published or returned expired evidence: %v, %v", got, current)
	}
}

// Inject names downstream of matching: these are synthetic analytics labels,
// not packet bytes or test inputs for the protocol's matcher. Exercise the
// same cache lookup and storage decision as production BuildPacketData.
func TestBuildPacketDataScopesUseSupportForPreselectedCandidates(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE nodes(configured_scope TEXT); INSERT INTO nodes VALUES ('#a,#c')`); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	set, err := regions.ReadScopeSupport(context.Background(), db, now, regions.SupportOptions{HasConfiguredScope: true})
	if err != nil {
		t.Fatal(err)
	}
	var current, expired regions.SupportCache
	current.Publish(set, now.Add(time.Hour))
	expired.Publish(set, now.Add(-time.Hour))
	for _, tc := range []struct {
		name  string
		cache *regions.SupportCache
		names []string
		want  string
	}{
		{"sole-supported-not-last", &current, []string{"#a", "#b"}, "#a"},
		{"two-supported", &current, []string{"#a", "#c"}, ""},
		{"none-supported", &current, []string{"#b", "#d"}, ""},
		{"not-warmed", nil, []string{"#a", "#b"}, ""},
		{"expired", &expired, []string{"#a", "#b"}, ""},
		{"unambiguous-without-support", &current, []string{"#b"}, "#b"},
		{"no-match", &current, []string{}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			decoded := &DecodedPacket{TransportCodes: &TransportCodes{Code1: "synthetic-label-set"}}
			pkt := buildPacketData(&MQTTPacketMessage{}, decoded, "fixture", "", nil, tc.names, tc.cache)
			got := scopeNameForDB(pkt)
			if got == nil || *got != tc.want {
				t.Fatalf("stored scope = %q (scoped=%v), want %q", pkt.ScopeName, pkt.IsTransportScoped, tc.want)
			}
		})
	}
}
