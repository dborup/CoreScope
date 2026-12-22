package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
	"time"
)

var _ = time.Second // suppress unused import

// Helper to create a minimal PacketStore with GRP_TXT packets for channel analytics testing.
func newChannelTestStore(packets []*StoreTx) *PacketStore {
	ps := &PacketStore{
		packets:        packets,
		byHash:         make(map[string]*StoreTx),
		byTxID:         make(map[int]*StoreTx),
		byObsID:        make(map[int]*StoreObs),
		byObserver:     make(map[string][]*StoreObs),
		byNode:         make(map[string][]*StoreTx),
		byPathHop:      make(map[string][]*StoreTx),
		nodeTxIDs:      newNodeTxIndex(),
		byPayloadType:  make(map[int][]*StoreTx),
		rfCache:        make(map[string]*cachedResult),
		topoCache:      make(map[string]*cachedResult),
		hashCache:      make(map[string]*cachedResult),
		collisionCache: make(map[string]*cachedResult),
		chanCache:      make(map[string]*cachedResult),
		distCache:      make(map[string]*cachedResult),
		subpathCache:   make(map[string]*cachedResult),
		advertPubkeys:  make(map[string]int),
		clockSkew:      NewClockSkewEngine(),
	}
	ps.byPayloadType[5] = packets
	return ps
}

func makeGrpTx(channelHash int, channel, text, sender string) *StoreTx {
	return makeGrpTxWithStatus(channelHash, channel, text, sender, "")
}

// makeGrpTxWithStatus is like makeGrpTx but lets the caller set the ingestor's
// decryptionStatus ("decrypted" / "no_key" / "decryption_failed" / ""), which
// computeAnalyticsChannels consults to decide whether a channel name is
// trustworthy (see #1729).
func makeGrpTxWithStatus(channelHash int, channel, text, sender, decryptionStatus string) *StoreTx {
	decoded := map[string]interface{}{
		"type":        "CHAN",
		"channelHash": float64(channelHash),
		"channel":     channel,
		"text":        text,
		"sender":      sender,
	}
	if decryptionStatus != "" {
		decoded["decryptionStatus"] = decryptionStatus
	}
	b, _ := json.Marshal(decoded)
	pt := 5
	return &StoreTx{
		ID:          1,
		DecodedJSON: string(b),
		FirstSeen:   "2026-05-01T12:00:00Z",
		PayloadType: &pt,
	}
}

// A byte is a candidate key hint, not a channel identity. This also covers
// legacy CHAN records with plaintext but no decryptionStatus.
func TestComputeAnalyticsChannels_SeparatesHashCollisions(t *testing.T) {
	const collision = "#test-collision-41"
	if !channelNameMatchesHash("#wardriving", "129") || !channelNameMatchesHash(collision, "129") {
		t.Fatal("fixture names must really share the on-wire hash byte")
	}
	packets := []*StoreTx{
		makeGrpTx(129, "", "", ""),
		makeGrpTxWithStatus(129, "#wardriving", "hello", "alice", "decrypted"),
		makeGrpTx(129, "#wardriving", "world", "bob"),
		makeGrpTx(129, collision, "hello", "charlie"),
		makeGrpTxWithStatus(129, collision, "world", "dave", "decrypted"),
		makeGrpTxWithStatus(129, "#wardriving", "untrusted", "ghost", "decryption_failed"),
		makeGrpTxWithStatus(129, collision, "", "", "no_key"),
		makeGrpTx(129, "#wardriving", "", ""), // legacy rainbow guess, no plaintext
		makeGrpTxWithStatus(17, "Public", "hi", "alice", "decrypted"),
		makeGrpTxWithStatus(17, "", "", "", "decryption_failed"),
		makeGrpTxWithStatus(42, "approved-key-name", "hi", "alice", "decrypted"),
		makeGrpTxWithStatus(42, "", "", "", "no_key"),
		makeGrpTxWithStatus(65, "", "", "", "no_key"),
	}

	store := newChannelTestStore(packets)
	type bucket struct {
		hash, name        string
		messages, senders int
		encrypted         bool
	}
	want := []bucket{
		{"129", "ch129", 4, 0, true},
		{"129", collision, 2, 2, false},
		{"129", "#wardriving", 2, 2, false},
		{"17", "Public", 1, 1, false},
		{"17", "ch17", 1, 0, true},
		{"42", "approved-key-name", 1, 1, false},
		{"42", "ch42", 1, 0, true},
		{"65", "ch65", 1, 0, true},
	}
	for i := 0; i < 10; i++ {
		result := store.computeAnalyticsChannels("", "", TimeWindow{})
		var got []bucket
		total := 0
		for _, ch := range result["channels"].([]map[string]interface{}) {
			got = append(got, bucket{ch["hash"].(string), ch["name"].(string), ch["messages"].(int), ch["senders"].(int), ch["encrypted"].(bool)})
			total += ch["messages"].(int)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("wrong or unstable channel buckets:\n got %+v\nwant %+v", got, want)
		}
		if total != len(packets) || result["activeChannels"] != len(want) || result["decryptable"] != 4 {
			t.Fatalf("wrong totals: messages=%d result=%+v", total, result)
		}
		timeline := result["channelTimeline"].([]map[string]interface{})
		if len(timeline) != len(want) {
			t.Fatalf("wrong timeline bucket count: %+v", timeline)
		}
		for _, ch := range want {
			found := false
			for _, row := range timeline {
				if row["hash"] == ch.hash && row["channel"] == ch.name && row["encrypted"] == ch.encrypted {
					found = row["count"] == ch.messages
				}
			}
			if !found {
				t.Fatalf("missing/mislabeled timeline bucket %+v: %+v", ch, timeline)
			}
		}
		if len(result["msgLengths"].([]int)) != 6 {
			t.Fatalf("unknown plaintext leaked into length stats: %+v", result["msgLengths"])
		}
		for _, s := range result["topSenders"].([]map[string]interface{}) {
			if s["name"] == "ghost" {
				t.Fatal("failed-decryption sender leaked into verified sender stats")
			}
		}
	}
}

func TestComputeAnalyticsChannels_CollisionRegionAndCache(t *testing.T) {
	known := makeGrpTx(129, "#wardriving", "hi", "alice")
	known.Observations = []*StoreObs{{ObserverID: "a"}, {ObserverID: "a"}, {ObserverID: "b"}}
	unknown := makeGrpTxWithStatus(129, "", "", "", "decryption_failed")
	unknown.Observations = []*StoreObs{{ObserverID: "b"}}
	store := newChannelTestStore([]*StoreTx{known, unknown})
	store.regionObsCacheTime = time.Now()
	store.regionObsCache = map[string]map[string]bool{"DK": {"a": true}, "SJC": {"b": true}}
	store.rfCacheTTL = time.Hour
	counts := func(region string) []map[string]interface{} {
		return store.GetAnalyticsChannels(region, "")["channels"].([]map[string]interface{})
	}
	dk := counts("DK")
	if len(dk) != 1 || dk[0]["name"] != "#wardriving" || dk[0]["messages"] != 1 {
		t.Fatalf("one tx observed twice is still one regional message: %+v", dk)
	}
	if both := counts("SJC"); len(both) != 2 {
		t.Fatalf("shared hash observations must not merge: %+v", both)
	}
	newUnknown := makeGrpTxWithStatus(129, "", "", "", "no_key")
	newUnknown.Observations = []*StoreObs{{ObserverID: "a"}}
	store.byPayloadType[5] = append(store.byPayloadType[5], newUnknown)
	store.invalidateCachesFor(cacheInvalidation{hasChannelData: true})
	updated := counts("DK")
	if len(updated) != 2 || updated[0]["messages"] != 1 || updated[1]["messages"] != 1 {
		t.Fatalf("cache carried pre-invalidation counts: %+v", updated)
	}
	if dk[0]["messages"] != 1 || len(dk) != 1 {
		t.Fatal("old shared cached response was mutated")
	}
}

func TestComputeAnalyticsChannels_PlaceholderNameIsNotIdentity(t *testing.T) {
	// A real approved PSK name can equal a synthetic placeholder, and the same
	// display name can be reported with different on-wire hash bytes. Both
	// cases require the full identity in the table AND timeline.
	packets := []*StoreTx{
		makeGrpTxWithStatus(129, "", "", "", "no_key"),
		makeGrpTxWithStatus(129, "ch129", "known", "sender", "decrypted"),
		makeGrpTxWithStatus(128, "ch129", "other key", "sender", "decrypted"),
	}
	store := newChannelTestStore(packets)
	result := store.computeAnalyticsChannels("", "", TimeWindow{})
	rows := result["channels"].([]map[string]interface{})
	timeline := result["channelTimeline"].([]map[string]interface{})
	if len(rows) != 3 || len(timeline) != 3 {
		t.Fatalf("display name is not identity: channels=%+v timeline=%+v", rows, timeline)
	}
	for _, list := range [][]map[string]interface{}{rows, timeline} {
		if list[0]["hash"] != "128" || list[1]["hash"] != "129" || list[2]["hash"] != "129" ||
			list[0]["encrypted"] != false || list[1]["encrypted"] != false || list[2]["encrypted"] != true {
			t.Fatalf("same-name ties must be ordered by hash then status: %+v", list)
		}
	}
}

func TestComputeAnalyticsChannels_WireHashHexAndLegacy(t *testing.T) {
	packet := func(decodedJSON string) *StoreTx {
		pt := 5
		return &StoreTx{PayloadType: &pt, DecodedJSON: decodedJSON, FirstSeen: "2026-05-01T12:00:00Z"}
	}
	// The actual decoder omits numeric channelHash=0 from its JSON, but
	// emits channelHashHex="00" for both successful and failed decryption.
	packets := []*StoreTx{
		packet(`{"type":"GRP_TXT","channelHashHex":"00","decryptionStatus":"no_key","mac":"aabb","encryptedData":"ccddee"}`),
		packet(`{"type":"CHAN","channel":"Zero key","channelHashHex":"00","decryptionStatus":"decrypted","text":"Alice: hello","sender":"Alice"}`),
		packet(`{"type":"GRP_TXT","channelHash":0,"decryptionStatus":"no_key"}`),
		packet(`{"type":"GRP_TXT","channelHash":129,"channelHashHex":"00","decryptionStatus":"no_key"}`), // authoritative wire byte wins
		packet(`{"type":"GRP_TXT","channelHashHex":"a7","decryptionStatus":"no_key"}`),
		packet(`{"type":"GRP_TXT","channelHash":"017","channelHashHex":17,"decryptionStatus":"no_key"}`), // malformed hex: retain legacy byte
		packet(`{"type":"GRP_TXT","channel_hash":"17","decryptionStatus":"no_key"}`),
		packet(`{"type":"GRP_TXT","channelHash":17,"channelHashHex":"11","decryptionStatus":"no_key"}`),
		packet(`{"type":"GRP_TXT","channelHash":"002","decryptionStatus":"no_key"}`),
		packet(`{"type":"GRP_TXT","decryptionStatus":"no_key"}`),
		packet(`{"type":"GRP_TXT","channelHash":256,"channelHashHex":"invalid","decryptionStatus":"no_key"}`),
	}
	result := newChannelTestStore(packets).computeAnalyticsChannels("", "", TimeWindow{})
	rows := result["channels"].([]map[string]interface{})
	type bucket struct {
		hash, name string
		messages   int
		encrypted  bool
	}
	var got []bucket
	for _, row := range rows {
		got = append(got, bucket{row["hash"].(string), row["name"].(string), row["messages"].(int), row["encrypted"].(bool)})
	}
	want := []bucket{
		{"0", "ch0", 3, true},
		{"17", "ch17", 3, true},
		{"?", "ch?", 2, true},
		{"0", "Zero key", 1, false},
		{"2", "ch2", 1, true},
		{"167", "ch167", 1, true},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("wire/legacy hash buckets (including zero and missing):\n got %+v\nwant %+v", got, want)
	}
	for _, b := range want {
		found := false
		for _, row := range result["channelTimeline"].([]map[string]interface{}) {
			if row["hash"] == b.hash && row["channel"] == b.name && row["encrypted"] == b.encrypted && row["count"] == b.messages {
				found = true
			}
		}
		if !found {
			t.Errorf("missing wire/legacy timeline bucket %+v", b)
		}
	}
}

func TestComputeAnalyticsChannels_CompanionPlaintext(t *testing.T) {
	// The companion bridge constructs these decoded payloads itself (not a
	// claim inferred from the RF hash) and stores an empty raw frame with its
	// synthetic observer. Its index is NOT a wire hash or channel identity.
	packet := func(decodedJSON, observer, raw string) *StoreTx {
		pt := 5
		return &StoreTx{PayloadType: &pt, DecodedJSON: decodedJSON, RawHex: raw, FirstSeen: "2026-05-01T12:00:00Z", Observations: []*StoreObs{{ObserverID: observer}}}
	}
	const plaintext = `{"type":"CHAN","channel":"ch3","text":"Bridge: hello","sender":"Bridge"}`
	// InsertTransmission can persist a NULL observer_idx if the synthetic
	// observer doesn't exist. The bridge's exact synthetic transmission hash
	// is still available and identifies this source shape independently.
	unindexed := packet(`{"type":"CHAN","channel":"ch5","text":"Bridge: unindexed","sender":"Bridge"}`, "", "")
	sum := sha256.Sum256([]byte("ch:5:Bridge: unindexed:" + unindexed.FirstSeen))
	unindexed.Hash = fmt.Sprintf("%x", sum[:8])
	packets := []*StoreTx{
		packet(plaintext, "companion", ""),
		packet(`{"type":"CHAN","channel":"ch4","text":"Bridge: bye","sender":"Bridge"}`, "companion", ""),
		unindexed,
		packet(`{"type":"CHAN","channel":"ch3","text":"Untrusted: no","sender":"Untrusted"}`, "other", ""),
		packet(`{"type":"CHAN","channel":"ch3","text":"Raw: no","sender":"Raw"}`, "companion", "110000"),
		packet(`{"type":"CHAN","channel":"ch3","text":"Failed: no","sender":"Failed","decryptionStatus":"decryption_failed"}`, "companion", ""),
		packet(`{"type":"CHAN","channel":"ch3","text":"Guess: no","sender":"Guess","channelHash":3}`, "companion", ""),
	}
	result := newChannelTestStore(packets).computeAnalyticsChannels("", "", TimeWindow{})
	if lengths := result["msgLengths"].([]int); !reflect.DeepEqual(lengths, []int{len("Bridge: hello"), len("Bridge: bye"), len("Bridge: unindexed")}) {
		t.Errorf("legitimate bridge lengths only: got %v", lengths)
	}
	if senders := result["topSenders"].([]map[string]interface{}); len(senders) != 1 || senders[0]["name"] != "Bridge" || senders[0]["count"] != 3 {
		t.Errorf("legitimate bridge senders only: got %+v", senders)
	}
	rows := result["channels"].([]map[string]interface{})
	if len(rows) != 2 || rows[0]["hash"] != "?" || rows[0]["messages"] != 6 || rows[0]["encrypted"] != true || rows[0]["name"] != "ch?" || rows[0]["senders"] != 1 || result["decryptable"] != 0 {
		t.Errorf("bridge must not invent a channel identity: %+v", result)
	}
}

// TestComputeAnalyticsChannels_RejectsRainbowTableMismatch verifies that a packet
// with channelHash=72 but channel="#wardriving" (mismatch) does NOT create a
// "#wardriving" bucket — it falls into "ch72" instead.
func TestComputeAnalyticsChannels_RejectsRainbowTableMismatch(t *testing.T) {
	// Hash 72 is NOT the correct hash for #wardriving (which is 129).
	// This simulates a rainbow-table collision/mismatch.
	packets := []*StoreTx{
		makeGrpTx(72, "#wardriving", "ghost", "eve"),   // mismatch: hash 72 != wardriving's real hash
		makeGrpTx(129, "#wardriving", "real", "alice"), // correct match
	}

	store := newChannelTestStore(packets)
	result := store.computeAnalyticsChannels("", "", TimeWindow{})

	channels := result["channels"].([]map[string]interface{})
	if len(channels) != 2 {
		t.Fatalf("expected 2 channel buckets, got %d: %+v", len(channels), channels)
	}

	// Find the buckets
	var ch72, ch129 map[string]interface{}
	for _, ch := range channels {
		if ch["hash"] == "72" {
			ch72 = ch
		} else if ch["hash"] == "129" {
			ch129 = ch
		}
	}

	if ch72 == nil {
		t.Fatal("expected a bucket for hash 72")
	}
	if ch129 == nil {
		t.Fatal("expected a bucket for hash 129")
	}

	// ch72 should NOT be named "#wardriving" — it should be the placeholder
	if ch72["name"] == "#wardriving" {
		t.Errorf("hash 72 bucket should NOT be named '#wardriving' (rainbow-table mismatch rejected)")
	}
	if ch72["name"] != "ch72" {
		t.Errorf("expected hash 72 bucket named 'ch72', got %q", ch72["name"])
	}

	// ch129 should be named "#wardriving"
	if ch129["name"] != "#wardriving" {
		t.Errorf("expected hash 129 bucket named '#wardriving', got %q", ch129["name"])
	}
}

// TestChannelNameMatchesHash verifies the hash validation function.
func TestChannelNameMatchesHash(t *testing.T) {
	// #wardriving hashes to 129
	if !channelNameMatchesHash("#wardriving", "129") {
		t.Error("expected #wardriving to match hash 129")
	}
	if channelNameMatchesHash("#wardriving", "72") {
		t.Error("expected #wardriving to NOT match hash 72")
	}
	// Without leading # should also work
	if !channelNameMatchesHash("wardriving", "129") {
		t.Error("expected wardriving (without #) to match hash 129")
	}
}

// TestIsPlaceholderName verifies placeholder detection.
func TestIsPlaceholderName(t *testing.T) {
	if !isPlaceholderName("ch129") {
		t.Error("ch129 should be placeholder")
	}
	if !isPlaceholderName("ch0") {
		t.Error("ch0 should be placeholder")
	}
	if isPlaceholderName("#wardriving") {
		t.Error("#wardriving should NOT be placeholder")
	}
	if isPlaceholderName("Public") {
		t.Error("Public should NOT be placeholder")
	}
}

// TestComputeAnalyticsChannels_PublicChannelPreserved is the regression test for
// #1729: the firmware-default "Public" channel (channel-hash byte 0x11 = 17,
// key-derived via SHA256(key)[0], NOT the hashtag scheme's 186) was being
// discarded by the #978 rainbow-table validation and rendered as
// "Encrypted (0x11)". The ingestor decrypts Public packets with the builtin
// well-known key and marks them decryptionStatus:"decrypted"; the server must
// trust that name instead of re-applying the hashtag hash check.
func TestComputeAnalyticsChannels_PublicChannelPreserved(t *testing.T) {
	packets := []*StoreTx{
		makeGrpTxWithStatus(17, "Public", "hello net", "alice", "decrypted"),
		makeGrpTxWithStatus(17, "Public", "morning", "bob", "decrypted"),
	}

	store := newChannelTestStore(packets)
	result := store.computeAnalyticsChannels("", "", TimeWindow{})

	channels := result["channels"].([]map[string]interface{})
	if len(channels) != 1 {
		t.Fatalf("expected 1 channel bucket, got %d: %+v", len(channels), channels)
	}
	ch := channels[0]
	if ch["name"] != "Public" {
		t.Errorf("expected name 'Public' preserved, got %q (must not be downgraded to ch17)", ch["name"])
	}
	if ch["encrypted"] != false {
		t.Errorf("expected encrypted=false for decrypted Public channel, got %v", ch["encrypted"])
	}
	if ch["hash"] != "17" {
		t.Errorf("expected hash '17', got %v", ch["hash"])
	}
}

// TestComputeAnalyticsChannels_UndecryptedNameStillValidated ensures the #1729
// fix does not weaken #978: when the ingestor did NOT mark the packet
// "decrypted" (no_key / decryption_failed / absent), a channel name that fails
// the hashtag hash check is still discarded to "chNN", even if text/sender
// happen to be present (e.g. a stale/foreign rainbow-table hit).
func TestComputeAnalyticsChannels_UndecryptedNameStillValidated(t *testing.T) {
	// Hash 17 is NOT the hashtag hash of #Public (that is 186). Without a
	// "decrypted" status, the name must be rejected.
	packets := []*StoreTx{
		makeGrpTxWithStatus(17, "#Public", "leaked", "eve", ""),
	}

	store := newChannelTestStore(packets)
	result := store.computeAnalyticsChannels("", "", TimeWindow{})

	channels := result["channels"].([]map[string]interface{})
	if len(channels) != 1 {
		t.Fatalf("expected 1 channel bucket, got %d: %+v", len(channels), channels)
	}
	ch := channels[0]
	if ch["name"] != "ch17" {
		t.Errorf("expected undecrypted mismatch downgraded to 'ch17', got %q", ch["name"])
	}
	if ch["encrypted"] != true {
		t.Errorf("expected encrypted=true for rejected rainbow-table name, got %v", ch["encrypted"])
	}
}
