package main

// #1986: the channel picture index. Channels lists text messages from the
// partial index idx_tx_channel_hash (payload_type = 5); the ingestor sets no
// channel_hash on GRP_DATA, and the picture rule (channel_picture.go) is not
// something SQL can check. So the server keeps a small index of the
// pictures it has read, by channel:
//
//   - each use reads only the GRP_DATA rows added since the last one:
//     payload_type = 6 AND id > cursor, a range search on
//     idx_transmissions_payload_type (payload_type, rowid); nothing but
//     new rows is read, and never the whole table;
//   - every channelPictureRebuildEvery it is read again from the start, so
//     rows retention removed, or a decoded_json written again, drop out;
//   - it holds at most channelPictureIndexMax pictures, the newest, and at
//     most channelPictureChannelMax of one channel, so a channel flooded
//     with pictures cannot push out the pictures of the others while fewer
//     than channelPictureIndexMax/channelPictureChannelMax channels are
//     full; beyond that the globally oldest go first, quiet channels too. A
//     rebuild's scan compacts each channel as it reads, so it never holds
//     more than twice that per channel either.
//
// A channel's message queries then add the picture ids to the text
// messages' (json_each), so count, order, offset and the region filter treat
// a picture as one message like any other. Nothing is written (#1283).

import (
	"database/sql"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	channelPictureIndexMax     = 20000
	channelPictureChannelMax   = 2000 // per channel, within channelPictureIndexMax
	channelPictureRebuildEvery = 10 * time.Minute
)

// channelPictureRef is one indexed picture.
type channelPictureRef struct {
	id        int64
	firstSeen string
	sender    string
	text      string
}

type channelPictureIndex struct {
	refreshMu sync.Mutex // one reader of the database at a time

	mu        sync.RWMutex
	cursor    int64 // highest GRP_DATA id read
	builtAt   time.Time
	byChannel map[string][]channelPictureRef // ascending id
	n         int

	max          int
	perChannel   int
	rebuildEvery time.Duration
	now          func() time.Time
}

func newChannelPictureIndex() *channelPictureIndex {
	return &channelPictureIndex{
		cursor:       math.MinInt64,
		byChannel:    map[string][]channelPictureRef{},
		max:          channelPictureIndexMax,
		perChannel:   channelPictureChannelMax,
		rebuildEvery: channelPictureRebuildEvery,
		now:          time.Now,
	}
}

const channelPictureScanSQL = `SELECT id, first_seen, decoded_json FROM transmissions
	WHERE payload_type = 6 AND id > ? ORDER BY id`

// refresh reads the GRP_DATA rows added since the last refresh, or all of
// them when the index is due for a rebuild. The query runs outside mu.
func (idx *channelPictureIndex) refresh(conn *sql.DB) error {
	idx.refreshMu.Lock()
	defer idx.refreshMu.Unlock()

	idx.mu.RLock()
	cursor := idx.cursor
	rebuild := idx.builtAt.IsZero() || idx.now().Sub(idx.builtAt) >= idx.rebuildEvery
	idx.mu.RUnlock()
	if rebuild {
		cursor = math.MinInt64
	}
	startedAt := idx.now()

	rows, err := conn.Query(channelPictureScanSQL, cursor)
	if err != nil {
		return err
	}
	defer rows.Close()
	maxID := cursor
	added := map[string][]channelPictureRef{}
	for rows.Next() {
		var id int64
		var firstSeen, dj sql.NullString
		if err := rows.Scan(&id, &firstSeen, &dj); err != nil {
			return err
		}
		if id > maxID {
			maxID = id
		}
		p, ok := channelPictureFromJSON(dj.String)
		if !ok {
			continue
		}
		refs := append(added[p.Channel], channelPictureRef{id: id, firstSeen: firstSeen.String, sender: p.Sender, text: p.Text})
		if len(refs) >= 2*idx.perChannel {
			refs = newestRefs(refs, idx.perChannel)
		}
		added[p.Channel] = refs
	}
	if err := rows.Err(); err != nil {
		return err
	}

	idx.mu.Lock()
	defer idx.mu.Unlock()
	if rebuild {
		idx.byChannel = map[string][]channelPictureRef{}
		idx.n = 0
		idx.builtAt = startedAt
	}
	for ch, refs := range added {
		old := len(idx.byChannel[ch])
		all := append(idx.byChannel[ch], refs...)
		if len(all) > idx.perChannel {
			all = newestRefs(all, idx.perChannel)
		}
		idx.byChannel[ch] = all
		idx.n += len(all) - old
	}
	idx.cursor = maxID
	if idx.n > idx.max {
		idx.trimLocked()
	}
	return nil
}

// newestRefs is the last n of refs (ascending id) in a slice of their own,
// so the dropped ones are not kept alive by its backing array.
func newestRefs(refs []channelPictureRef, n int) []channelPictureRef {
	return append([]channelPictureRef(nil), refs[len(refs)-n:]...)
}

// trimLocked keeps the newest max pictures.
func (idx *channelPictureIndex) trimLocked() {
	type entry struct {
		ch string
		r  channelPictureRef
	}
	all := make([]entry, 0, idx.n)
	for ch, refs := range idx.byChannel {
		for _, r := range refs {
			all = append(all, entry{ch, r})
		}
	}
	sort.Slice(all, func(a, b int) bool { return all[a].r.id < all[b].r.id })
	all = all[len(all)-idx.max:]
	idx.byChannel = map[string][]channelPictureRef{}
	for _, e := range all {
		idx.byChannel[e.ch] = append(idx.byChannel[e.ch], e.r)
	}
	idx.n = len(all)
}

// ids returns a channel's picture ids as a JSON array for json_each, and
// how many there are. The name is matched as the ingestor writes it, so a
// text channel stored as "public" gets the pictures indexed as "Public".
func (idx *channelPictureIndex) ids(channel string) (string, int) {
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	refs := idx.byChannel[normalizeChannelName(channel)]
	if len(refs) == 0 {
		return "", 0
	}
	var sb strings.Builder
	sb.Grow(len(refs)*8 + 2)
	sb.WriteByte('[')
	for i, r := range refs {
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteString(strconv.FormatInt(r.id, 10))
	}
	sb.WriteByte(']')
	return sb.String(), len(refs)
}

// channelPictureSummary is one channel's pictures as the channel list
// counts them.
type channelPictureSummary struct {
	count        int
	lastActivity string
	oldest       string
	lastSender   string
	lastText     string
}

// summaries counts each channel's pictures; keep, when not nil, says which
// ids count (the region filter).
func (idx *channelPictureIndex) summaries(keep map[int64]bool) map[string]channelPictureSummary {
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	out := make(map[string]channelPictureSummary, len(idx.byChannel))
	for ch, refs := range idx.byChannel {
		var s channelPictureSummary
		for _, r := range refs {
			if keep != nil && !keep[r.id] {
				continue
			}
			if s.count == 0 || r.firstSeen < s.oldest {
				s.oldest = r.firstSeen
			}
			// The newest by first_seen; on a tie the higher id, as the text
			// query's ORDER BY first_seen DESC picks one of them.
			if s.count == 0 || r.firstSeen >= s.lastActivity {
				s.lastActivity, s.lastSender, s.lastText = r.firstSeen, r.sender, r.text
			}
			s.count++
		}
		if s.count > 0 {
			out[ch] = s
		}
	}
	return out
}

// allIDs is every indexed id as a JSON array, for the region query.
func (idx *channelPictureIndex) allIDs() string {
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	var sb strings.Builder
	sb.WriteByte('[')
	first := true
	for _, refs := range idx.byChannel {
		for _, r := range refs {
			if !first {
				sb.WriteByte(',')
			}
			first = false
			sb.WriteString(strconv.FormatInt(r.id, 10))
		}
	}
	sb.WriteByte(']')
	return sb.String()
}
