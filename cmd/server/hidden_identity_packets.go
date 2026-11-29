package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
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
// The rule is applied from a snapshot: hiddenPK, the hidden sender keys, and
// hiddenTx, the store IDs of their ADVERT and ANON_REQ transmissions, so a
// served packet costs one int-map lookup. The snapshot is built outside s.mu
// (the store part copies two index slices under the read lock) and swapped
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
	tx       map[int]struct{}    // store IDs of their ADVERT and ANON_REQ transmissions
	maxTxID  int                 // highest store ID the snapshot was built over
	coverGen uint64              // s.hiddenCoverGen when built
	vis      visibilityGen
	builtAt  time.Time // of the last full rebuild
	// epoch changes whenever pk or tx changes; caches keyed by it (the
	// grouped list) drop results computed under an older set.
	epoch uint64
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

	// A sender whose newest advert in the store has a hidden name is hidden
	// even while its nodes row still has the old name.
	if len(cfg.EnforcedHiddenNamePrefixes()) > 0 {
		newestHidden := map[string]int{}
		for _, tx := range adverts {
			if k, name := txSender(tx); k != "" && tx.ID > newestHidden[k] && cfg.IsNameHidden(name) {
				newestHidden[k] = tx.ID
			}
		}
		if len(newestHidden) > 0 {
			for _, tx := range adverts {
				k, name := txSender(tx)
				if id, ok := newestHidden[k]; ok && tx.ID > id && !cfg.IsNameHidden(name) {
					delete(newestHidden, k) // renamed back since
				}
			}
			for k := range newestHidden {
				pk[k] = struct{}{}
			}
		}
	}

	txs := make(map[int]struct{})
	if len(pk) > 0 {
		for _, list := range [][]*StoreTx{adverts, anon} {
			for _, tx := range list {
				if k, _ := txSender(tx); k != "" {
					if _, ok := pk[k]; ok {
						txs[tx.ID] = struct{}{}
					}
				}
			}
		}
	}
	snap.pk, snap.tx = pk, txs
	s.publishHiddenLocked(snap, true)
}

// publishHiddenLocked swaps snap in, giving it a new epoch when its sets
// differ from the previous snapshot's (changed may say so up front).
func (s *PacketStore) publishHiddenLocked(snap *hiddenIdentitySnapshot, compare bool) {
	prev := s.hiddenSnap.Load()
	snap.epoch = s.hiddenEpoch
	if prev == nil || (compare && !(sameKeys(prev.pk, snap.pk) && sameKeys(prev.tx, snap.tx))) {
		s.hiddenEpoch++
		snap.epoch = s.hiddenEpoch
	}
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
		next.tx = make(map[int]struct{}, len(prev.tx)+len(added))
		for id := range prev.tx {
			next.tx[id] = struct{}{}
		}
		for _, id := range added {
			next.tx[id] = struct{}{}
		}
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
	// stale: the snapshot misses bulk-loaded transmissions or a config
	// change, so every transmission not in tx is checked on its own.
	stale bool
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
		return &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: cfg, stale: true}
	}
	stale := snap.coverGen != s.hiddenCoverGen || snap.vis != currentVisibilityGen(cfg)
	if !stale && (snap.off || (len(snap.tx) == 0 && snap.maxTxID >= s.maxTxID)) {
		return nil
	}
	return &hiddenPredicate{snap: snap, cfg: cfg, stale: stale}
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
	return &hiddenPredicate{snap: snap, cfg: cfg}
}

// hidesTx reports whether tx must not be served.
func (p *hiddenPredicate) hidesTx(tx *StoreTx) bool {
	if p == nil || tx == nil {
		return false
	}
	if _, ok := p.snap.tx[tx.ID]; ok {
		return true
	}
	if (!p.stale && tx.ID <= p.snap.maxTxID) || tx.PayloadType == nil {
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
	if key != "" {
		if _, ok := p.snap.pk[key]; ok || identityHidden(p.cfg, key) {
			return true
		}
	}
	return ownName && p.cfg.IsNameHidden(name)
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
		if tx := s.byTxID[id]; tx == nil || p.hidesTx(tx) {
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
	return &hiddenPredicate{snap: &hiddenIdentitySnapshot{pk: pk}, cfg: cfg}, nil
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
