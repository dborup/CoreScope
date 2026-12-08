package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Hidden identities' packets (#1023 M1).
//
// An ADVERT carries its sender's full public key, name and position, an
// ANON_REQ the sender's full key (srcPubKey). When that identity is hidden
// (identityHidden: node- or observer-blacklisted, or a current node,
// inactive-node or observer name starting with a hidden-name prefix), no
// packet endpoint and not the WebSocket serves those packets. Nothing is
// dropped at ingest: the rows stay, counts keep counting them, and hiding
// follows the identity's current state — renamed back, its adverts (the
// 🚫-era ones too) are served again. The newest advert's own name also
// counts as current, so the first 🚫 advert hides the identity before the
// ingestor's nodes row says so.
//
// The rule is applied from a snapshot: hiddenPK, the hidden sender keys,
// and hiddenTx, the store IDs of their ADVERT and ANON_REQ transmissions as
// a bitset, so a served packet costs one bit test. The snapshot is built
// outside s.mu (the store part copies two index slices under the read
// lock) and swapped
// atomically: on load, on a BlacklistGeneration/HiddenNamePrefixesGeneration
// change, on a poll whose advert disagrees with hiddenPK (at most once per
// poll), and after hiddenIdentityTTL, which picks up DB-side changes such as
// a rename back. Transmissions the snapshot was not built over — ingested
// since (ID above maxTxID) or merged by a bulk load since (hiddenCoverGen
// moved) — are checked one by one against hiddenPK, the live config and,
// for an advert, its own name: fail closed until the next rebuild.

// hiddenIdentityTTL bounds how long a DB-side change (a rename back, a node
// moving to inactive_nodes) waits for a rebuild; it matches nodeCache.
const hiddenIdentityTTL = 30 * time.Second

type hiddenIdentitySnapshot struct {
	off      bool                // no hiding configured when built
	pk       map[string]struct{} // lower-case sender keys of hidden identities
	tx       txIDSet             // store IDs of their ADVERT and ANON_REQ transmissions
	maxTxID  int                 // highest store ID the snapshot was built over
	coverGen uint64              // s.hiddenCoverGen when built
	vis      visibilityGen
	builtAt  time.Time // of the last full rebuild
	// epoch changes whenever pk or tx changes; caches keyed by it (the
	// grouped list) drop results computed under an older set.
	epoch uint64
	// keyEpoch changes only when pk changes. A cache whose results depend
	// on the hidden keys alone (the observer list's neighbour counts,
	// #633) keys on it, so a hidden identity's new ADVERT or ANON_REQ,
	// which only grows tx, does not force a refill.
	keyEpoch uint64
}

// hidingConfigured reports whether cfg can hide any identity at all.
func hidingConfigured(cfg *Config) bool {
	return cfg != nil && (cfg.HasNodeBlacklist() || len(cfg.obsBlacklistSet()) > 0 || len(cfg.EnforcedHiddenNamePrefixes()) > 0)
}

func (s *PacketStore) hiddenClock() time.Time {
	if s.hiddenNow != nil {
		return s.hiddenNow()
	}
	return time.Now()
}

// rebuildHiddenIdentities builds the snapshot from the config, the DB names
// and the store.
func (s *PacketStore) rebuildHiddenIdentities() {
	s.hiddenBuildMu.Lock()
	defer s.hiddenBuildMu.Unlock()
	s.rebuildHiddenLocked()
}

// hiddenConfigKeys are the keys cfg hides by itself: both blacklists.
func hiddenConfigKeys(cfg *Config, into map[string]struct{}) {
	for k := range cfg.blacklistSet() {
		into[k] = struct{}{}
	}
	for k := range cfg.obsBlacklistSet() {
		into[k] = struct{}{}
	}
}

// hiddenIdentityKeys is the DB and config part of hiddenPK: the blacklists
// and every key with a hidden current name, read in one query.
func hiddenIdentityKeys(db *DB, cfg *Config) (map[string]struct{}, error) {
	pk := make(map[string]struct{})
	hiddenConfigKeys(cfg, pk)
	prefixes := cfg.EnforcedHiddenNamePrefixes()
	if len(prefixes) == 0 || db == nil || db.conn == nil {
		return pk, nil
	}
	var n int
	if err := db.conn.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'inactive_nodes'`).Scan(&n); err != nil {
		return pk, err
	}
	args := make([]interface{}, len(prefixes))
	for i, p := range prefixes {
		args[i] = p
	}
	rows, err := db.conn.Query(hiddenNameKeysSQL(len(prefixes), n > 0), args...)
	if err != nil {
		return pk, err
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			return pk, err
		}
		pk[strings.ToLower(k)] = struct{}{}
	}
	return pk, rows.Err()
}

// rebuildHiddenLocked is rebuildHiddenIdentities; the caller holds
// hiddenBuildMu (lock order: hiddenBuildMu, then mu).
func (s *PacketStore) rebuildHiddenLocked() {
	cfg := s.config
	snap := &hiddenIdentitySnapshot{vis: currentVisibilityGen(cfg), builtAt: s.hiddenClock()}
	s.hiddenRebuilds.Add(1)
	if !hidingConfigured(cfg) {
		snap.off = true
		s.mu.RLock()
		snap.maxTxID, snap.coverGen = s.maxTxID, s.hiddenCoverGen
		s.mu.RUnlock()
		s.publishHiddenLocked(snap, true)
		return
	}
	pk, err := hiddenIdentityKeys(s.db, cfg)
	if err != nil {
		// Fail closed: keep the keys the last snapshot hid.
		log.Printf("[hidden] hidden-identity names lookup failed, keeping the previous set: %v", err)
		if prev := s.hiddenSnap.Load(); prev != nil {
			for k := range prev.pk {
				pk[k] = struct{}{}
			}
		}
	}
	s.mu.RLock()
	adverts := slices.Clone(s.byPayloadType[PayloadADVERT])
	anon := slices.Clone(s.byPayloadType[PayloadANON_REQ])
	snap.maxTxID, snap.coverGen = s.maxTxID, s.hiddenCoverGen
	s.mu.RUnlock()

	// One pass reads each transmission's sender. A sender whose newest
	// advert in the store has a hidden name is hidden even while its nodes
	// row still has the old name: its newest hidden-name advert is newer
	// than its newest plain one.
	type sent struct {
		id          int
		key         string
		plainAdvert bool
	}
	senders := make([]sent, 0, len(adverts)+len(anon))
	newestHidden := map[string]int{}
	checkNames := len(cfg.EnforcedHiddenNamePrefixes()) > 0
	for _, tx := range adverts {
		k, name := txSender(tx)
		if k == "" {
			continue
		}
		hiddenName := checkNames && cfg.IsNameHidden(name)
		if hiddenName && tx.ID > newestHidden[k] {
			newestHidden[k] = tx.ID
		}
		senders = append(senders, sent{tx.ID, k, !hiddenName})
	}
	for _, tx := range anon {
		if k, _ := txSender(tx); k != "" {
			senders = append(senders, sent{tx.ID, k, false})
		}
	}
	if len(newestHidden) > 0 {
		for _, e := range senders {
			if id, ok := newestHidden[e.key]; ok && e.plainAdvert && e.id > id {
				delete(newestHidden, e.key) // renamed back since
			}
		}
		for k := range newestHidden {
			pk[k] = struct{}{}
		}
	}

	var ids []int
	if len(pk) > 0 {
		for _, e := range senders {
			if _, ok := pk[e.key]; ok {
				ids = append(ids, e.id)
			}
		}
	}
	txs := txIDSet{}.with(ids)
	snap.pk, snap.tx = pk, txs
	s.publishHiddenLocked(snap, true)
}

// publishHiddenLocked swaps snap in, giving it a new epoch when its sets
// differ from the previous snapshot's, and a new keyEpoch when its keys
// do. compare is false when the caller knows neither set changed (a
// refresh that only advanced maxTxID).
func (s *PacketStore) publishHiddenLocked(snap *hiddenIdentitySnapshot, compare bool) {
	prev := s.hiddenSnap.Load()
	keysMoved := prev == nil || (compare && !sameKeys(prev.pk, snap.pk))
	if keysMoved || (compare && !prev.tx.equal(snap.tx)) {
		s.hiddenEpoch++
	}
	if keysMoved {
		s.hiddenKeyEpoch++
	}
	snap.epoch, snap.keyEpoch = s.hiddenEpoch, s.hiddenKeyEpoch
	s.hiddenSnap.Store(snap)
}

func sameKeys[K comparable](a, b map[K]struct{}) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if _, ok := b[k]; !ok {
			return false
		}
	}
	return true
}

// txIDSet is hiddenTx: a bitset of transmission IDs over a word-aligned
// window [base, base+64*len(words)), so a served packet costs a range check
// and a bit test, with no hashing. The window spans the hidden
// transmissions' IDs only, which lie within the store's ID range. A set is
// never changed once published; with returns a new one.
type txIDSet struct {
	base  int
	words []uint64
	n     int // members
}

func (s txIDSet) has(id int) bool {
	i := id - s.base
	return i >= 0 && i < len(s.words)<<6 && s.words[i>>6]&(1<<(uint(i)&63)) != 0
}

// with returns s plus ids.
func (s txIDSet) with(ids []int) txIDSet {
	if len(ids) == 0 {
		return s
	}
	lo, hi := ids[0], ids[0]
	for _, id := range ids {
		lo, hi = min(lo, id), max(hi, id)
	}
	if s.n > 0 {
		lo, hi = min(lo, s.base), max(hi, s.base+len(s.words)<<6-1)
	}
	base := lo &^ 63
	out := txIDSet{base: base, words: make([]uint64, (hi-base)>>6+1), n: s.n}
	if s.n > 0 {
		copy(out.words[(s.base-base)>>6:], s.words)
	}
	for _, id := range ids {
		i := id - base
		if w, bit := i>>6, uint64(1)<<(uint(i)&63); out.words[w]&bit == 0 {
			out.words[w] |= bit
			out.n++
		}
	}
	return out
}

func (s txIDSet) equal(o txIDSet) bool {
	if s.n != o.n {
		return false
	}
	if s.n == 0 {
		return true
	}
	return s.base == o.base && slices.Equal(s.words, o.words)
}

// txSender is the lower-case sender key of an ADVERT (and its name) or an
// ANON_REQ, from the cached decode; "" for any other payload.
func txSender(tx *StoreTx) (key, name string) {
	if tx.PayloadType == nil {
		return "", ""
	}
	switch *tx.PayloadType {
	case PayloadADVERT:
		d := tx.ParsedDecoded()
		name, _ = d["name"].(string)
		return strings.ToLower(advertSenderKey(d)), name
	case PayloadANON_REQ:
		key, _ = tx.ParsedDecoded()["srcPubKey"].(string)
		return strings.ToLower(key), ""
	}
	return "", ""
}

// hiddenSenderFields are the parts of a stored ADVERT or ANON_REQ payload
// the rule reads.
type hiddenSenderFields struct {
	PubKey    string `json:"pubKey"`
	PublicKey string `json:"public_key"`
	SrcPubKey string `json:"srcPubKey"`
	Name      string `json:"name"`
}

// refreshHiddenIdentities brings the snapshot up to date after a poll's
// ingest, before its broadcast. It rebuilds at most once: when the
// snapshot is missing, its generation or bulk-load coverage moved, its TTL
// passed, or a newly ingested advert disagrees with hiddenPK (a hidden name
// from a key not in it, a plain name from a key in it that the config does
// not hide). Otherwise it only adds the new transmissions of keys already
// hidden and advances maxTxID.
func (s *PacketStore) refreshHiddenIdentities() {
	s.hiddenBuildMu.Lock()
	defer s.hiddenBuildMu.Unlock()
	cfg := s.config
	prev := s.hiddenSnap.Load()
	if prev == nil || prev.vis != currentVisibilityGen(cfg) || s.hiddenClock().Sub(prev.builtAt) >= hiddenIdentityTTL {
		s.rebuildHiddenLocked()
		return
	}
	covered, maxID, newAdverts, newAnon := s.hiddenIngestedSince(prev)
	if !covered {
		s.rebuildHiddenLocked()
		return
	}
	if maxID <= prev.maxTxID {
		return
	}

	next := *prev
	next.maxTxID = maxID
	if prev.off {
		s.publishHiddenLocked(&next, false)
		return
	}
	var added []int
	for _, tx := range newAdverts {
		k, name := txSender(tx)
		if k == "" {
			continue
		}
		_, inPK := prev.pk[k]
		nameHidden := cfg.IsNameHidden(name)
		if (nameHidden && !inPK) || (!nameHidden && inPK && !identityHidden(cfg, k)) {
			s.rebuildHiddenLocked()
			return
		}
		if inPK {
			added = append(added, tx.ID)
		}
	}
	for _, tx := range newAnon {
		if k, _ := txSender(tx); k != "" {
			if _, ok := prev.pk[k]; ok {
				added = append(added, tx.ID)
			}
		}
	}
	if len(added) > 0 {
		next.tx = prev.tx.with(added)
	}
	s.publishHiddenLocked(&next, len(added) > 0)
}

// hiddenIngestedSince reads, under s.mu, whether prev still covers every
// bulk-loaded transmission, the store's highest ID, and the ADVERT and
// ANON_REQ transmissions ingested after prev was built. Ingest appends in
// ID order, so those are the index tails.
func (s *PacketStore) hiddenIngestedSince(prev *hiddenIdentitySnapshot) (covered bool, maxID int, adverts, anon []*StoreTx) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.hiddenCoverGen != prev.coverGen {
		return false, 0, nil, nil
	}
	if s.maxTxID <= prev.maxTxID {
		return true, s.maxTxID, nil, nil
	}
	return true, s.maxTxID, txTailAbove(s.byPayloadType[PayloadADVERT], prev.maxTxID), txTailAbove(s.byPayloadType[PayloadANON_REQ], prev.maxTxID)
}

// txTailAbove returns the trailing transmissions of list with an ID above
// id (list is in ingest order at its tail). Caller holds s.mu.
func txTailAbove(list []*StoreTx, id int) []*StoreTx {
	i := len(list)
	for i > 0 && list[i-1].ID > id {
		i--
	}
	return slices.Clone(list[i:])
}

// hiddenPredicate applies the rule to transmissions and rows. A nil
// predicate hides nothing.
type hiddenPredicate struct {
	snap *hiddenIdentitySnapshot
	cfg  *Config
	// from: transmissions with a higher ID are not covered by the snapshot
	// and are checked on their own. It is the snapshot's maxTxID, or
	// math.MinInt when the snapshot is stale (it misses bulk-loaded
	// transmissions or a config change).
	from int
}

// hiddenPredicateLocked returns the predicate for the store's transmissions,
// nil when nothing can be hidden. The caller holds s.mu (read or write),
// which guards the coverage it compares.
func (s *PacketStore) hiddenPredicateLocked() *hiddenPredicate {
	cfg := s.config
	snap := s.hiddenSnap.Load()
	if snap == nil {
		if !hidingConfigured(cfg) {
			return nil
		}
		return &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: cfg, from: math.MinInt}
	}
	stale := snap.coverGen != s.hiddenCoverGen || snap.vis != currentVisibilityGen(cfg)
	if !stale && (snap.off || (snap.tx.n == 0 && snap.maxTxID >= s.maxTxID)) {
		return nil
	}
	p := &hiddenPredicate{snap: snap, cfg: cfg, from: snap.maxTxID}
	if stale {
		p.from = math.MinInt
	}
	return p
}

// hiddenRowPredicate returns the predicate for rows read from SQLite, which
// only needs the keys; nil when nothing can be hidden.
func (s *PacketStore) hiddenRowPredicate() *hiddenPredicate {
	cfg := s.config
	snap := s.hiddenSnap.Load()
	if snap == nil {
		snap = &hiddenIdentitySnapshot{}
	}
	if len(snap.pk) == 0 && !hidingConfigured(cfg) {
		return nil
	}
	return &hiddenPredicate{snap: snap, cfg: cfg, from: math.MinInt}
}

// hidesTx reports whether tx must not be served: a transmission the
// snapshot covers costs one bit test. The packet filter's loop spells the
// same test out over local copies of tx and from, which the compiler
// inlines; this method is too large to be.
func (p *hiddenPredicate) hidesTx(tx *StoreTx) bool {
	return p != nil && tx != nil && (p.snap.tx.has(tx.ID) || (tx.ID > p.from && p.hidesUncovered(tx)))
}

// hidesUncovered checks a transmission the snapshot was not built over on
// its own: its sender against hiddenPK and the live config, and an advert's
// own name.
func (p *hiddenPredicate) hidesUncovered(tx *StoreTx) bool {
	if tx.PayloadType == nil {
		return false
	}
	key, name := txSender(tx)
	return p.hidesSender(key, name, *tx.PayloadType == PayloadADVERT)
}

// hidesSender applies the rule to one sender key. ownName, for an advert
// newer than the snapshot, applies its own name too: the newest advert is
// the identity's current state. A row read from SQLite is not known to be
// the newest, so its own name does not count.
func (p *hiddenPredicate) hidesSender(key, name string, ownName bool) bool {
	return p.hidesKey(key) || (ownName && p.cfg.IsNameHidden(name))
}

// hidesRow applies the rule to a transmission row read from SQLite: its
// payload_type and decoded_json, as the packet-detail fallback, the path
// lookup and the no-store poller read them.
func (p *hiddenPredicate) hidesRow(payloadType interface{}, decodedJSON interface{}, ownName bool) bool {
	if p == nil {
		return false
	}
	pt, _ := payloadType.(int)
	raw, _ := decodedJSON.(string)
	if (pt != PayloadADVERT && pt != PayloadANON_REQ) || raw == "" {
		return false
	}
	var f hiddenSenderFields
	if json.Unmarshal([]byte(raw), &f) != nil {
		return false
	}
	key := f.SrcPubKey
	if pt == PayloadADVERT {
		key = f.PubKey
		if key == "" {
			key = f.PublicKey
		}
	}
	return p.hidesSender(strings.ToLower(key), f.Name, ownName && pt == PayloadADVERT)
}

// sqlKeys are the hidden keys for the SQL fallbacks' NOT IN clause, sorted;
// nil when there are none.
func (p *hiddenPredicate) sqlKeys() []string {
	if p == nil {
		return nil
	}
	set := make(map[string]struct{}, len(p.snap.pk))
	for k := range p.snap.pk {
		set[k] = struct{}{}
	}
	hiddenConfigKeys(p.cfg, set)
	if len(set) == 0 {
		return nil
	}
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// filter returns list without its hidden transmissions: list itself when
// none is hidden, a new slice otherwise (list may be a shared index).
func (p *hiddenPredicate) filter(list []*StoreTx) []*StoreTx {
	if p == nil {
		return list
	}
	for i, tx := range list {
		if p.hidesTx(tx) {
			out := make([]*StoreTx, i, len(list)-1)
			copy(out, list[:i])
			for _, tx := range list[i+1:] {
				if !p.hidesTx(tx) {
					out = append(out, tx)
				}
			}
			return out
		}
	}
	return list
}

// hiddenCacheKey is the visibility part of the grouped list's cache key:
// the hidden set's epoch and the config generations.
func (s *PacketStore) hiddenCacheKey() string {
	var epoch uint64
	if snap := s.hiddenSnap.Load(); snap != nil {
		epoch = snap.epoch
	}
	vis := currentVisibilityGen(s.config)
	return fmt.Sprintf("|v%d.%d.%d", epoch, vis.blacklist, vis.hiddenPrefixes)
}

// hiddenTxIDs returns which of a poll's broadcast transmission IDs are
// hidden (nil when none). A transmission evicted since its ingest is
// treated as hidden while anything can be hidden: fail closed.
func (s *PacketStore) hiddenTxIDs(ids []int) map[int]struct{} {
	if len(ids) == 0 {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	p := s.hiddenPredicateLocked()
	if p == nil {
		return nil
	}
	var out map[int]struct{}
	for _, id := range ids {
		hidden := p.snap.tx.has(id)
		if !hidden && id > p.from {
			tx := s.byTxID[id]
			hidden = tx == nil || p.hidesTx(tx)
		}
		if hidden {
			if out == nil {
				out = make(map[int]struct{})
			}
			out[id] = struct{}{}
		}
	}
	return out
}

// hiddenSQLClause is the SQL fallbacks' rule (alias t = transmissions): no
// ADVERT or ANON_REQ whose sender key is in the JSON array bound to its one
// placeholder. from_pubkey is set for adverts only (cmd/ingestor buildPacketData,
// #1143); an ANON_REQ's key, and a legacy advert's whose from_pubkey is not
// backfilled yet, are read from decoded_json.
const hiddenSQLClause = `NOT (t.payload_type IN (4, 7) AND COALESCE(lower(CASE
	WHEN t.payload_type = 4 AND COALESCE(t.from_pubkey, '') != '' THEN t.from_pubkey
	WHEN json_valid(t.decoded_json) THEN json_extract(t.decoded_json, CASE t.payload_type WHEN 4 THEN '$.pubKey' ELSE '$.srcPubKey' END)
	END), '') IN (SELECT value FROM json_each(?)))`

func hiddenKeysJSON(keys []string) string {
	b, _ := json.Marshal(keys)
	return string(b)
}

// hiddenKeyEpoch is the key epoch of the store's hidden-identity snapshot,
// 0 without a store or before the first snapshot. Caches whose results
// leave hidden keys out record it and are not served under another one.
// It does not move when a hidden identity only sends another packet.
func (s *Server) hiddenKeyEpoch() uint64 {
	if s.store == nil {
		return 0
	}
	if snap := s.store.hiddenSnap.Load(); snap != nil {
		return snap.keyEpoch
	}
	return 0
}

// hiddenNeighborKeys is every key the neighbour lists' test
// (hidesObserverNeighbor: hidesIdentity over the nodes name) hides, as a
// set the neighbour counts can match in SQL (#633): the snapshot's keys
// (hidden adverts among them) plus hiddenIdentityKeys read live, i.e. both
// blacklists and every key whose current name has a hidden prefix. Live
// names make it a superset of the snapshot during its rebuild lag, never a
// subset. nil when nothing can be hidden.
func (s *Server) hiddenNeighborKeys() (map[string]struct{}, error) {
	p, err := s.hiddenRows()
	if err != nil || p == nil {
		return nil, err
	}
	keys, err := hiddenIdentityKeys(s.db, s.cfg)
	if err != nil {
		return nil, err
	}
	for k := range p.snap.pk {
		keys[k] = struct{}{}
	}
	return keys, nil
}

// hiddenRows returns the predicate for rows read from SQLite: the store's
// snapshot, or without a store the DB and config rule read now (an error
// fails the request: fail closed).
func (s *Server) hiddenRows() (*hiddenPredicate, error) {
	if s.store != nil {
		return s.store.hiddenRowPredicate(), nil
	}
	return dbHiddenPredicate(s.db, s.cfg)
}

func dbHiddenPredicate(db *DB, cfg *Config) (*hiddenPredicate, error) {
	if !hidingConfigured(cfg) {
		return nil, nil
	}
	pk, err := hiddenIdentityKeys(db, cfg)
	if err != nil {
		return nil, err
	}
	return &hiddenPredicate{snap: &hiddenIdentitySnapshot{pk: pk}, cfg: cfg, from: math.MinInt}, nil
}

// packetHashHidden reports whether the transmission with this hash is a
// hidden identity's: from the store when it holds it, else from its row.
func (s *Server) packetHashHidden(hash string) (bool, error) {
	hash = strings.ToLower(hash)
	if s.store != nil {
		s.store.mu.RLock()
		tx := s.store.byHash[hash]
		hidden := tx != nil && s.store.hiddenPredicateLocked().hidesTx(tx)
		s.store.mu.RUnlock()
		if tx != nil {
			return hidden, nil
		}
	}
	p, err := s.hiddenRows()
	if err != nil || p == nil || s.db == nil {
		return false, err
	}
	pt, decoded, err := s.db.packetSenderRow(hash)
	if err != nil {
		return false, err
	}
	return p.hidesRow(pt, decoded, false), nil
}

// packetSenderRow is what the rule reads of the transmission row with this
// hash: one indexed lookup; nil values when there is no such row.
func (db *DB) packetSenderRow(hash string) (payloadType, decodedJSON interface{}, err error) {
	var pt sql.NullInt64
	var dj sql.NullString
	err = db.conn.QueryRow(`SELECT payload_type, decoded_json FROM transmissions WHERE hash = ?`, hash).Scan(&pt, &dj)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	return nullInt(pt), nullStr(dj), nil
}

// hidesPacketParam reports whether the packet-detail parameter — a hash,
// a transmission id or an observation id, looked up in that order as the
// handler does — names a hidden transmission the store holds.
func (s *PacketStore) hidesPacketParam(param string, isHash bool) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	p := s.hiddenPredicateLocked()
	if p == nil {
		return false
	}
	if isHash {
		if tx := s.byHash[strings.ToLower(param)]; tx != nil {
			return p.hidesTx(tx)
		}
	}
	id, err := strconv.Atoi(param)
	if err != nil {
		return false
	}
	if tx := s.byTxID[id]; tx != nil {
		return p.hidesTx(tx)
	}
	if obs := s.byObsID[id]; obs != nil {
		return p.hidesTx(s.byTxID[obs.TransmissionID])
	}
	return false
}
