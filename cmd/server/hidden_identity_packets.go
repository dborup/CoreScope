package main

import (
	"time"
)

// #1023 M1 test seams (stub: nothing is hidden yet).

const hiddenIdentityTTL = 30 * time.Second

type hiddenIdentitySnapshot struct{}

type hiddenPredicate struct{}

func (s *PacketStore) rebuildHiddenIdentities() {}

func (s *PacketStore) hiddenPredicateLocked() *hiddenPredicate { return nil }

func (p *hiddenPredicate) hidesTx(tx *StoreTx) bool { return false }
