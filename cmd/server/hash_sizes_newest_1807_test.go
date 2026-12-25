package main

import (
	"testing"
	"time"
)

// #1807 point 4: Last advert in the 1-byte list (oneByteNodes.lastAdvert)
// and lastSeen in the adopters list (multiByteNodes) are the newest advert
// by time, not the one that happens to be last in the store. Ingest can be
// out of order (the store keeps it as it arrives between loads), so the
// adverts below are in the store newest first.
func TestHashSizesLastAdvertNewestByTime1807(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	newest, middle, oldest := now.Add(-10*time.Minute), now.Add(-2*time.Hour), now.Add(-5*time.Hour)

	adv := func(pk, name string, at time.Time, raw string) *StoreTx {
		tx := makeHashSizeAdvert(pk, name, at.Format(time.RFC3339))
		tx.RawHex = raw
		return tx
	}
	const oneByte, twoByte = "1101aa00", "1141aabbccdd" // path bytes 0x01 and 0x41
	packets := []*StoreTx{
		adv(ob1788Rep1Byte, "One Byte", newest, oneByte),
		adv(ob1788RepMoved, "Two Byte", newest, twoByte),
		adv(ob1788Rep1Byte, "One Byte", oldest, oneByte),
		adv(ob1788RepMoved, "Two Byte", oldest, twoByte),
		adv(ob1788Rep1Byte, "One Byte", middle, oneByte),
		adv(ob1788RepMoved, "Two Byte", middle, twoByte),
	}
	s := newTieOrderStore(packets)
	s.byPayloadType[PayloadADVERT] = packets
	s.nodeCache = []nodeInfo{
		{PublicKey: ob1788Rep1Byte, Name: "One Byte", Role: "repeater"},
		{PublicKey: ob1788RepMoved, Name: "Two Byte", Role: "repeater"},
	}

	res := s.computeAnalyticsHashSizes("", "", TimeWindow{})
	want := newest.Format(time.RFC3339)

	one, ok := oneByteByPK(t, res)[ob1788Rep1Byte]
	if !ok {
		t.Fatal("oneByteNodes lacks the 1-byte repeater")
	}
	if one.LastAdvert != want {
		t.Errorf("oneByteNodes lastAdvert = %s, want the newest advert %s", one.LastAdvert, want)
	}
	found := false
	for _, n := range res["multiByteNodes"].([]map[string]interface{}) {
		if n["pubkey"] != ob1788RepMoved {
			continue
		}
		found = true
		if n["lastSeen"] != want {
			t.Errorf("multiByteNodes lastSeen = %v, want the newest advert %s", n["lastSeen"], want)
		}
	}
	if !found {
		t.Fatalf("multiByteNodes = %v, want the 2-byte repeater", res["multiByteNodes"])
	}
}
