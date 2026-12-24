package main

// #1326 M3c: how much each suggested channel is used, from our own data.
//
// A background pass (every 10 minutes, and after each new file) counts the
// GRP_TXT transmissions in the in-memory store first seen in the last 7
// days, once each (not observations), per listed channel:
//   - decoded: the ingestor decoded it under exactly that name (case
//     counts; the ingestor has verified its MAC);
//   - mac: the ingestor had no key for it (decryptionStatus no_key or
//     decryption_failed), and its 2-byte MAC verifies with the key derived
//     from the listed public #name (owner decision 2 on #1326). Only the
//     listed names whose key has the message's hash byte are tried.
//
// Only the MAC is compared (channel.VerifyMAC). Nothing is decrypted, and no
// text or sender is read, kept, logged or served: the structs here have no
// such field (TestMeshguideUsageNoTextAnywhere). A shared hash byte alone
// never counts: #gilleleje and #skanderborg both hash to 7B, and so do
// unlisted channels. A 2-byte MAC matches by chance once in 65,536 checks.
//
// The store's read lock is held only while the pass copies the
// transmissions' first-seen and decoded strings (references, no parsing);
// the JSON, hex and MAC work runs outside it. Requests read the immutable
// result. Constants that may become config later (rule 8): the window and
// the refresh interval.

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"log"
	"math"
	"time"

	"github.com/meshcore-analyzer/channel"
)

const (
	meshguideUsageWindow   = 7 * 24 * time.Hour
	meshguideUsageInterval = 10 * time.Minute
	// meshguideUsageRetry is the next try after a pass made while the
	// store was still loading.
	meshguideUsageRetry   = 30 * time.Second
	meshguideUsageMethods = "decoded: the ingestor decoded the message under this exact name; mac: the message's 2-byte MAC verifies with the key derived from the public #name (no text is decrypted). A shared channel hash byte alone never counts."
)

// MeshguideUsage is one channel's count, served with its row.
type MeshguideUsage struct {
	Messages    int `json:"messages"`
	Decoded     int `json:"decoded"`
	MACVerified int `json:"macVerified"`
	// Days is the window in whole days: 7, or less when the store holds
	// less; Since is where it starts.
	Days  int    `json:"days"`
	Since string `json:"since,omitempty"`
	// LastHeard is the newest counted message's first-seen time.
	LastHeard string `json:"lastHeard,omitempty"`
	// Method is which check gave the number: decoded, mac, decoded+mac,
	// or none when nothing was counted.
	Method string `json:"method"`
}

// MeshguideUsageStatus describes the last pass, served under meshguide.
type MeshguideUsageStatus struct {
	BuiltAt time.Time `json:"builtAt"`
	Days    int       `json:"days"`
	Since   string    `json:"since,omitempty"`
	// Packets is the GRP_TXT transmissions in the window.
	Packets int     `json:"packets"`
	PassMs  float64 `json:"passMs"`
	LockMs  float64 `json:"lockMs"`
	Methods string  `json:"methods"`
}

// meshguideUsageSnapshot is one pass's result. Immutable once stored.
type meshguideUsageSnapshot struct {
	byName  map[string]MeshguideUsage
	BuiltAt time.Time
	Days    int
	Since   string
	Packets int
	Pass    time.Duration
	Lock    time.Duration
	// loading: the store was still loading at startup, so the counts are
	// partial and are not served (refreshUsage).
	loading bool
}

func (u *meshguideUsageSnapshot) status() *MeshguideUsageStatus {
	return &MeshguideUsageStatus{BuiltAt: u.BuiltAt, Days: u.Days, Since: u.Since, Packets: u.Packets,
		PassMs:  float64(u.Pass.Microseconds()) / 1000,
		LockMs:  float64(u.Lock.Microseconds()) / 1000,
		Methods: meshguideUsageMethods}
}

// meshguideUsageTx is what the pass copies of a transmission under the lock.
type meshguideUsageTx struct {
	firstSeen string
	decoded   string
}

// meshguideUsageDecoded is the part of a GRP_TXT's decoded JSON the pass
// reads: never the text or the sender.
type meshguideUsageDecoded struct {
	Type             string `json:"type"`
	Channel          string `json:"channel"`
	ChannelHash      *int   `json:"channelHash"`
	ChannelHashHex   string `json:"channelHashHex"`
	DecryptionStatus string `json:"decryptionStatus"`
	MAC              string `json:"mac"`
	EncryptedData    string `json:"encryptedData"`
}

// meshguideUsageAfterCopy runs right after the lock is released (tests).
var meshguideUsageAfterCopy func()

// meshguideUsagePass counts the listed channels' messages (see the file
// comment). store must not be locked by the caller.
func meshguideUsagePass(store *PacketStore, l *meshguideList, now time.Time) *meshguideUsageSnapshot {
	start := time.Now()
	// Size the copy first and allocate it outside the lock; the list can
	// grow in between, and append covers that.
	store.mu.RLock()
	size := len(store.byPayloadType[5])
	store.mu.RUnlock()
	txs := make([]meshguideUsageTx, 0, size+size/16+64)
	lockStart := time.Now()
	store.mu.RLock()
	for _, tx := range store.byPayloadType[5] {
		txs = append(txs, meshguideUsageTx{tx.FirstSeen, tx.DecodedJSON})
	}
	oldest := ""
	if len(store.packets) > 0 {
		oldest = store.packets[0].FirstSeen
	}
	loading := !store.loaded
	store.mu.RUnlock()
	lock := time.Since(lockStart)
	if meshguideUsageAfterCopy != nil {
		meshguideUsageAfterCopy()
	}

	cut := now.Add(-meshguideUsageWindow)
	since := cut
	days := 0
	if t, ok := parseObsTimestamp(oldest); ok {
		if t.After(since) {
			since = t
		}
		days = int(math.Round(now.Sub(since).Hours() / 24))
		days = max(1, min(days, int(meshguideUsageWindow/(24*time.Hour))))
	}
	sinceStr := ""
	if days > 0 {
		sinceStr = since.UTC().Format(time.RFC3339)
	}

	type cand struct {
		idx int
		key []byte
	}
	n := len(l.Channels)
	byName := make(map[string]int, n)
	var byHash [256][]cand
	for i, c := range l.Channels {
		byName[c.Channel] = i
		key := channel.DeriveKey(c.Channel)
		h := channel.ChannelHash(key)
		byHash[h] = append(byHash[h], cand{i, key})
	}
	counts := make([]MeshguideUsage, n)
	last := make([]time.Time, n)
	packets := 0
	var mac [2]byte
	ct := make([]byte, 0, 256)
	for _, tx := range txs {
		at, ok := parseObsTimestamp(tx.firstSeen)
		if !ok || at.Before(cut) || at.After(now) {
			continue
		}
		var d meshguideUsageDecoded
		if json.Unmarshal([]byte(tx.decoded), &d) != nil {
			continue
		}
		hit, macHit := -1, false
		switch {
		case d.Type == "CHAN":
			packets++
			if i, ok := byName[d.Channel]; ok {
				hit = i
			}
		case d.Type == "GRP_TXT" && (d.DecryptionStatus == "no_key" || d.DecryptionStatus == "decryption_failed"):
			packets++
			h, ok := meshguideHashByte(&d)
			if !ok || len(byHash[h]) == 0 || len(d.MAC) != 4 || len(d.EncryptedData)%2 != 0 {
				continue
			}
			if _, err := hex.Decode(mac[:], []byte(d.MAC)); err != nil {
				continue
			}
			ct = ct[:0]
			if ct, ok = meshguideHexAppend(ct, d.EncryptedData); !ok {
				continue
			}
			for _, c := range byHash[h] {
				if channel.VerifyMAC(c.key, mac[:], ct) {
					hit, macHit = c.idx, true
					break
				}
			}
		}
		if hit < 0 {
			continue
		}
		u := &counts[hit]
		u.Messages++
		if macHit {
			u.MACVerified++
		} else {
			u.Decoded++
		}
		if at.After(last[hit]) {
			last[hit] = at
		}
	}

	out := &meshguideUsageSnapshot{byName: make(map[string]MeshguideUsage, n), BuiltAt: now.UTC(),
		Days: days, Since: sinceStr, Packets: packets, Lock: lock, loading: loading}
	for i, c := range l.Channels {
		u := counts[i]
		u.Days, u.Since = days, sinceStr
		switch {
		case u.Decoded > 0 && u.MACVerified > 0:
			u.Method = "decoded+mac"
		case u.Decoded > 0:
			u.Method = "decoded"
		case u.MACVerified > 0:
			u.Method = "mac"
		default:
			u.Method = "none"
		}
		if !last[i].IsZero() {
			u.LastHeard = last[i].UTC().Format(time.RFC3339)
		}
		out.byName[c.Channel] = u
	}
	out.Pass = time.Since(start)
	return out
}

// meshguideHashByte is the message's channel hash byte.
func meshguideHashByte(d *meshguideUsageDecoded) (byte, bool) {
	if len(d.ChannelHashHex) == 2 {
		var b [1]byte
		if _, err := hex.Decode(b[:], []byte(d.ChannelHashHex)); err == nil {
			return b[0], true
		}
		return 0, false
	}
	if d.ChannelHash != nil && *d.ChannelHash >= 0 && *d.ChannelHash <= 255 {
		return byte(*d.ChannelHash), true
	}
	return 0, false
}

// meshguideHexAppend appends the bytes of hex string s to dst.
func meshguideHexAppend(dst []byte, s string) ([]byte, bool) {
	n := len(s) / 2
	if cap(dst)-len(dst) < n {
		dst = append(make([]byte, 0, len(dst)+n), dst...)
	}
	out := dst[len(dst) : len(dst)+n]
	if _, err := hex.Decode(out, []byte(s)); err != nil {
		return dst, false
	}
	return dst[:len(dst)+n], true
}

// refreshUsage runs one pass on the current list and stores the result;
// a no-op before the first list. A pass made while the store is still
// loading at startup is not stored (the previous one, if any, stays):
// its counts would be partial.
func (m *meshguideSource) refreshUsage(store *PacketStore, now time.Time) *meshguideUsageSnapshot {
	l := m.load()
	if l == nil || store == nil {
		return nil
	}
	u := meshguideUsagePass(store, l, now)
	if !u.loading {
		m.usage.Store(u)
	}
	return u
}

// runUsage refreshes the counts every meshguideUsageInterval and after each
// new list, until ctx ends.
func (m *meshguideSource) runUsage(ctx context.Context, store *PacketStore) {
	go func() {
		t := time.NewTimer(meshguideUsageInterval)
		defer t.Stop()
		first := true
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			case <-m.usageKick:
				if !t.Stop() {
					select {
					case <-t.C:
					default:
					}
				}
			}
			next := meshguideUsageInterval
			u := m.refreshUsage(store, time.Now())
			switch {
			case u != nil && u.loading:
				next = meshguideUsageRetry
			case u != nil && first:
				first = false
				log.Printf("[meshguide] usage counted: %d GRP_TXT in %d days, pass %v (store lock %v)", u.Packets, u.Days, u.Pass, u.Lock)
			}
			t.Reset(next)
		}
	}()
}
