package main

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/meshcore-analyzer/regions"
)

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
