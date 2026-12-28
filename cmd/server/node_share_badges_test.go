package main

import (
	"bytes"
	"slices"
	"testing"
	"time"
)

func TestNodeShareBadgesPending1780(t *testing.T) {
	dagiTestIndex(t)
	e := newNodeShareEnv(t, true, nil)
	path := nodeCardPath(nsRepeater, "old")
	for i := 0; i < 2; i++ {
		w := e.get(path)
		if w.Code != 200 || w.Header().Get("Cache-Control") != cardCacheDegraded {
			t.Fatalf("pending response %d: %d %v", i, w.Code, w.Header())
		}
	}
	if e.srv.areaLinksSnap.Load() != nil || e.srv.nodeBadgesSnap.Load() != nil {
		t.Fatal("built a snapshot on a cold request")
	}
}

func TestNodeShareBadgesVisible1780(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	pk := pk1002(n1002AarC)
	w.srv.cfg.Share.Nodes.Enabled = true
	e := &nodeShareEnv{srv: w.srv, now: w.now}
	e.build(t)
	for i := 0; i < 70; i++ {
		w.addTx(time.Minute, 2, nil, n1002AarC)
	}
	w.passRelays()
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	if got := nbKinds(nbBadges(nbGet(t, w), pk)); got != "busiest" {
		t.Fatalf("fixture %s", got)
	}
	before := w.srv.nodeBadgesSnap.Load()
	path := nodeCardPath(pk, "old")
	card := e.get(path)
	if card.Code != 200 {
		t.Fatalf("card %d", card.Code)
	}
	if !slices.Equal(e.input(t, pk).Badges, []string{"Key relay in Aarhus"}) || card.Header().Get("Cache-Control") != "no-cache, must-revalidate" {
		t.Fatal("missing or cacheable badge")
	}
	if before != w.srv.nodeBadgesSnap.Load() {
		t.Fatal("did not reuse the page answer")
	}
	off := false
	w.srv.cfg.NodeBadges = &NodeBadgesConfig{Enabled: &off}
	plain := e.get(path)
	if plain.Code != 200 || bytes.Equal(plain.Body.Bytes(), card.Body.Bytes()) {
		t.Error("old image address did not follow badges")
	}
	w.srv.cfg.NodeBadges = nil
	w.srv.cfg.SetNodeBlacklist([]string{pk})
	if got := e.get(path); got.Code != 404 {
		t.Errorf("cached badge for hidden node: %d", got.Code)
	}
}

func TestNodeShareBadgeLabels1780(t *testing.T) {
	a := NodeBadgeArea{Name: "Aalborg"}
	labels := cardBadgeLabels([]NodeBadge{
		{Kind: nodeBadgeLinks, Area: NodeBadgeArea{Name: "Landsdel Nordjylland"}, Other: &DagiArea{Name: "Region Midtjylland"}},
		{Kind: nodeBadgeHub, Area: a}, {Kind: nodeBadgeBusiest, Area: a}, {Kind: nodeBadgeDepends, CutOff: 41},
	})
	want := []string{"Links Nordjylland and Midtjylland", "Main hub in Aalborg", "Key relay in Aalborg", "41 repeaters depend on it"}
	if !slices.Equal(labels, want) {
		t.Fatalf("labels %v", labels)
	}
}
