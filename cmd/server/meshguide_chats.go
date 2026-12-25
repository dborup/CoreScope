package main

// #1326 M3a: channel suggestions from meshguide.dk's public chat list.
//
// The operator's nightly job copies meshguide.dk's /api/chats.json unchanged
// into a file (temp file, then rename); meshguideChatsPath points at it.
// This server makes no outbound request for it and imports no network
// package here (TestMeshguideNoOutboundImports). Empty path = off: no file
// is read, no goroutine starts and /api/known-channels answers as before.
//
// The file's shape is meshguide's own:
//
//	{"chats":[{"key","name","scope","localChat","geometry":{"type":"Point","coordinates":[lon,lat]}}]}
//
// localChat is the channel name, name the place, scope the region scope.
// The file's "key" is meshguide's city id, not a channel key, and is never
// read: the only key ever used for a row is the one derived from its public
// #name (M3c).
//
// Which rows are kept: only the hand-made ones (owner decision 1 on #1326).
// meshguide generates a postnummer room per postnummer prefix, named "#dk"
// followed by 1 to 4 digits (#dk5, #dk52, #dk520, #dk5200); a row with such
// a name is generated and is left out. That is the whole rule: there is no
// list of names here. On the file of 2026-12-13 it splits the 412 rows into
// 385 generated and 27 hand-made rows, with none on the wrong side.
//
// Everything in the file is untrusted. A row is dropped and counted, never
// repaired, when it fails any check: the name ^#[a-z0-9-]{1,31}$, the place
// at most 40 characters with no control or format character (bidi
// overrides, zero-width characters), the scope
// ^[a-z0-9-]{0,31}$, a Point inside Denmark's bounding box, a name not seen
// before in the file, and at most 200 rows kept. The whole file is refused,
// and the last good list stays, when it is over 1 MB, not JSON, not an
// object with a "chats" array, empty, over 1,000 rows, has more failing rows
// than good ones, keeps no row, or keeps fewer than half the rows of the
// last good list. A refused file is read again only when it changes; a
// restart takes any valid file.
//
// Constants that may become config later (AGENTS.md rule 8): the check
// interval, the minimum file age and the caps.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"os"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	meshguideMaxFileBytes  = 1 << 20
	meshguideMaxRows       = 1000
	meshguideMaxKept       = 200
	meshguideMaxPlaceRunes = 40
	// meshguideCheckInterval is how often the file's modification time is
	// checked.
	meshguideCheckInterval = 10 * time.Minute
	// meshguideMinFileAge: a file changed less than this ago may still be
	// being written by a job that does not rename; it is read on a retry.
	meshguideMinFileAge = 5 * time.Second
	meshguideRetryFresh = 10 * time.Second
	// meshguideRegion is the catalogue region the rows are stamped with, so
	// ?region=dk keeps them.
	meshguideRegion     = "dk"
	meshguideRegionName = "Denmark"
	meshguideSourceName = "meshguide"
)

// Denmark's bounding box, Bornholm and Skagen included.
const (
	meshguideMinLat, meshguideMaxLat = 54.4, 57.9
	meshguideMinLon, meshguideMaxLon = 7.8, 15.3
)

var (
	meshguideNameRe      = regexp.MustCompile(`^#[a-z0-9-]{1,31}$`)
	meshguideScopeRe     = regexp.MustCompile(`^[a-z0-9-]{0,31}$`)
	meshguideGeneratedRe = regexp.MustCompile(`^#dk[0-9]{1,4}$`)
)

// meshguideStat and meshguideReadFile are the only file access; tests
// replace them to prove the feature touches no file when off.
var (
	meshguideStat     = os.Stat
	meshguideReadFile = readFileCapped
)

// readFileCapped reads at most one byte over meshguideMaxFileBytes, so a
// file that grew after the stat is refused by the size check without being
// read whole.
func readFileCapped(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, meshguideMaxFileBytes+1))
}

// meshguideGeneratedName reports whether a channel name is one of
// meshguide's generated postnummer rooms (see the file comment).
func meshguideGeneratedName(name string) bool {
	return meshguideGeneratedRe.MatchString(name)
}

// MeshguideChannel is one kept row.
type MeshguideChannel struct {
	Channel string // "#dk-fyn"
	Place   string // "Fyn", as written in the file
	Scope   string // "dk-fyn", may be ""
	Lat     float64
	Lon     float64
}

// meshguideList is one accepted version of the file. Immutable once stored.
type meshguideList struct {
	Channels       []MeshguideChannel
	Rows           int // rows in the file
	Generated      int // generated postnummer rooms left out
	Rejected       int // rows dropped by a check
	FileModifiedAt time.Time
	LoadedAt       time.Time
	// Areas is where each channel belongs, by index (M3b); nil when DAGI
	// is off.
	Areas []MeshguideAreas
}

// meshguideFile is the top level; Chats is nil when the key is missing or null.
type meshguideFile struct {
	Chats *[]json.RawMessage `json:"chats"`
}

// meshguideRow is one row as the file has it. "key" is deliberately absent.
type meshguideRow struct {
	Name      string `json:"name"`
	Scope     string `json:"scope"`
	LocalChat string `json:"localChat"`
	Geometry  *struct {
		Type        string    `json:"type"`
		Coordinates []float64 `json:"coordinates"`
	} `json:"geometry"`
}

// meshguideRefusal is why a version of the file was refused: reason, one of
// meshguideRefusalReasons, is served; detail is only logged.
type meshguideRefusal struct {
	reason, detail string
}

func (r *meshguideRefusal) Error() string {
	if r.detail == "" {
		return r.reason
	}
	return r.reason + " (" + r.detail + ")"
}

// parseMeshguideChats validates one version of the file (see the file
// comment). The list it returns has no timestamps yet.
func parseMeshguideChats(raw []byte) (*meshguideList, *meshguideRefusal) {
	if len(raw) > meshguideMaxFileBytes {
		return nil, &meshguideRefusal{meshguideRefusedTooBig, fmt.Sprintf("read %d bytes", len(raw))}
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '{' {
		return nil, &meshguideRefusal{reason: meshguideRefusedNotObject}
	}
	var f meshguideFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, &meshguideRefusal{meshguideRefusedBadJSON, err.Error()}
	}
	if f.Chats == nil {
		return nil, &meshguideRefusal{reason: meshguideRefusedNoChats}
	}
	rows := *f.Chats
	switch {
	case len(rows) == 0:
		return nil, &meshguideRefusal{reason: meshguideRefusedEmpty}
	case len(rows) > meshguideMaxRows:
		return nil, &meshguideRefusal{meshguideRefusedTooMany, fmt.Sprintf("%d rows", len(rows))}
	}
	l := &meshguideList{Rows: len(rows), Channels: make([]MeshguideChannel, 0, 32)}
	seen := make(map[string]bool, 32)
	bad := 0 // rows that are not a valid row at all (the format check)
	for _, r := range rows {
		c, ok := meshguideCheckRow(r)
		switch {
		case !ok:
			bad++
			l.Rejected++
		case meshguideGeneratedName(c.Channel):
			l.Generated++
		case seen[c.Channel] || len(l.Channels) >= meshguideMaxKept:
			l.Rejected++
		default:
			seen[c.Channel] = true
			l.Channels = append(l.Channels, c)
		}
	}
	if bad*2 > len(rows) {
		return nil, &meshguideRefusal{meshguideRefusedMostlyBad, fmt.Sprintf("%d of %d rows", bad, len(rows))}
	}
	if len(l.Channels) == 0 {
		return nil, &meshguideRefusal{reason: meshguideRefusedNoRow}
	}
	return l, nil
}

// meshguideCheckRow decodes and checks one row; ok is false for a bad row.
func meshguideCheckRow(raw json.RawMessage) (MeshguideChannel, bool) {
	var r meshguideRow
	if len(raw) == 0 || raw[0] != '{' || json.Unmarshal(raw, &r) != nil {
		return MeshguideChannel{}, false
	}
	if !meshguideNameRe.MatchString(r.LocalChat) || !meshguideScopeRe.MatchString(r.Scope) || !meshguidePlaceOK(r.Name) {
		return MeshguideChannel{}, false
	}
	g := r.Geometry
	if g == nil || g.Type != "Point" || len(g.Coordinates) != 2 {
		return MeshguideChannel{}, false
	}
	lon, lat := g.Coordinates[0], g.Coordinates[1]
	if math.IsNaN(lat) || math.IsNaN(lon) || lat < meshguideMinLat || lat > meshguideMaxLat || lon < meshguideMinLon || lon > meshguideMaxLon {
		return MeshguideChannel{}, false
	}
	return MeshguideChannel{Channel: r.LocalChat, Place: r.Name, Scope: r.Scope, Lat: lat, Lon: lon}, true
}

func meshguidePlaceOK(s string) bool {
	if !utf8.ValidString(s) || utf8.RuneCountInString(s) > meshguideMaxPlaceRunes {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return false
		}
	}
	return true
}

// Why a version of the file was refused, as served in meshguide.lastRefusal
// to anyone who asks. Each is a fixed text: no path, no operating-system
// error text and nothing read from the file reaches the answer. refuse logs
// the details for the operator.
const (
	meshguideRefusedUnreadable = "the file is missing or unreadable"
	meshguideRefusedTooBig     = "the file is over the 1 MB cap"
	meshguideRefusedNotObject  = "the file is not a JSON object"
	meshguideRefusedBadJSON    = "the file is not valid JSON of the expected shape"
	meshguideRefusedNoChats    = `the file has no "chats" array`
	meshguideRefusedEmpty      = "the chat list is empty"
	meshguideRefusedTooMany    = "the chat list is over the 1,000-row cap"
	meshguideRefusedMostlyBad  = "most rows fail the checks: unknown format"
	meshguideRefusedNoRow      = "no usable hand-made row"
	meshguideRefusedShrunk     = "under half the rows of the last good list"
)

// meshguideRefusalReasons is every reason above.
// TestMeshguideRefusalReasonsFixed drives each one.
var meshguideRefusalReasons = []string{
	meshguideRefusedUnreadable, meshguideRefusedTooBig, meshguideRefusedNotObject,
	meshguideRefusedBadJSON, meshguideRefusedNoChats, meshguideRefusedEmpty,
	meshguideRefusedTooMany, meshguideRefusedMostlyBad, meshguideRefusedNoRow,
	meshguideRefusedShrunk,
}

// meshguideCheck is what one check of the file did.
type meshguideCheck int

const (
	meshguideUnchanged meshguideCheck = iota
	meshguideLoaded
	meshguideRefused
	meshguideTooFresh
)

func (c meshguideCheck) String() string {
	return [...]string{"unchanged", "loaded", "refused", "too fresh"}[c]
}

// MeshguideStatus is the file's state, served with the rows.
type MeshguideStatus struct {
	LoadedAt       time.Time `json:"loadedAt"`
	FileModifiedAt time.Time `json:"fileModifiedAt"`
	Rows           int       `json:"rows"`
	Kept           int       `json:"kept"`
	Generated      int       `json:"generated"`
	Rejected       int       `json:"rejected"`
	// Refused counts versions of the file refused since the start;
	// LastRefusal says why the last one was, as one of the fixed
	// meshguideRefusalReasons (never a path or an error text).
	Refused     int64  `json:"refused,omitempty"`
	LastRefusal string `json:"lastRefusal,omitempty"`
	// LastRefusalAt is when LastRefusal happened. It stays after a later
	// good load, so a reader compares it with LoadedAt (review of M3).
	LastRefusalAt *time.Time `json:"lastRefusalAt,omitempty"`
	// Usage describes the last usage pass (M3c); omitted before the first.
	Usage *MeshguideUsageStatus `json:"usage,omitempty"`
}

// meshguideSource reads the file and holds the last good list. check runs
// on one goroutine at a time (the loop, or a test); readers use load.
type meshguideSource struct {
	path string
	now  func() time.Time

	cur atomic.Pointer[meshguideList]

	mu            sync.Mutex // guards the fields below
	lastMod       time.Time  // the version last read, accepted or refused
	lastSize      int64
	refused       int64
	lastRefusal   string
	lastRefusalAt time.Time

	// annotate adds to a new list before it is stored (the areas, M3b); an
	// error is logged and the list is stored without.
	annotate func(*meshguideList) error
	// onLoad runs after a new list is stored, on the checking goroutine.
	onLoad func(*meshguideList)

	// usage is the last usage pass (M3c); usageKick asks for a new one.
	usage     atomic.Pointer[meshguideUsageSnapshot]
	usageKick chan struct{}
}

func newMeshguideSource(path string) *meshguideSource {
	return &meshguideSource{path: path, now: time.Now, usageKick: make(chan struct{}, 1)}
}

// newMeshguideServed is a source that serves l without a file (tests).
func newMeshguideServed(l *meshguideList) *meshguideSource {
	s := &meshguideSource{now: time.Now, usageKick: make(chan struct{}, 1)}
	s.cur.Store(l)
	return s
}

// load is the last good list, or nil before the first.
func (m *meshguideSource) load() *meshguideList {
	if m == nil {
		return nil
	}
	return m.cur.Load()
}

// refuse records r: its fixed reason is served, the path and the details
// are only logged.
func (m *meshguideSource) refuse(r *meshguideRefusal, mod time.Time, size int64) meshguideCheck {
	m.mu.Lock()
	m.refused++
	m.lastRefusal, m.lastRefusalAt = r.reason, m.now().UTC()
	m.lastMod, m.lastSize = mod, size
	m.mu.Unlock()
	log.Printf("[meshguide] %q refused, keeping the last good list: %v", m.path, r)
	return meshguideRefused
}

// check reads the file if it changed since the last read (see the file
// comment for what is refused).
func (m *meshguideSource) check() meshguideCheck {
	fi, err := meshguideStat(m.path)
	if err != nil {
		m.mu.Lock()
		again := m.lastSize == -1 // the last check failed the same way
		m.mu.Unlock()
		if again {
			return meshguideUnchanged
		}
		return m.refuse(&meshguideRefusal{meshguideRefusedUnreadable, err.Error()}, time.Time{}, -1)
	}
	mod, size := fi.ModTime(), fi.Size()
	m.mu.Lock()
	// Keyed on the (symlink target's) mtime and size: a symlink retargeted to
	// a file of the same mtime and size is not re-read (rename rule above).
	same := mod.Equal(m.lastMod) && size == m.lastSize
	m.mu.Unlock()
	if same {
		return meshguideUnchanged
	}
	// A modification time in the future (clock skew, a touch) is read at
	// once rather than waited for forever.
	if age := m.now().Sub(mod); age >= 0 && age < meshguideMinFileAge {
		return meshguideTooFresh
	}
	if size > meshguideMaxFileBytes {
		return m.refuse(&meshguideRefusal{meshguideRefusedTooBig, fmt.Sprintf("%d bytes", size)}, mod, size)
	}
	raw, err := meshguideReadFile(m.path)
	if err != nil {
		return m.refuse(&meshguideRefusal{meshguideRefusedUnreadable, err.Error()}, mod, size)
	}
	l, r := parseMeshguideChats(raw)
	if r != nil {
		return m.refuse(r, mod, size)
	}
	if prev := m.cur.Load(); prev != nil && len(l.Channels)*2 < len(prev.Channels) {
		return m.refuse(&meshguideRefusal{meshguideRefusedShrunk, fmt.Sprintf("%d rows kept, the last good list had %d", len(l.Channels), len(prev.Channels))}, mod, size)
	}
	l.FileModifiedAt, l.LoadedAt = mod.UTC(), m.now().UTC()
	if m.annotate != nil {
		if err := m.annotate(l); err != nil {
			log.Printf("[meshguide] %q: no areas for the channels: %v", m.path, err)
		}
	}
	m.mu.Lock()
	m.lastMod, m.lastSize = mod, size
	m.mu.Unlock()
	m.cur.Store(l)
	log.Printf("[meshguide] loaded %q: %d channels (%d rows, %d generated left out, %d rejected)", m.path, len(l.Channels), l.Rows, l.Generated, l.Rejected)
	if m.onLoad != nil {
		m.onLoad(l)
	}
	return meshguideLoaded
}

// status is the served state; zero values before the first list.
func (m *meshguideSource) status() MeshguideStatus {
	var st MeshguideStatus
	if l := m.load(); l != nil {
		st = MeshguideStatus{LoadedAt: l.LoadedAt, FileModifiedAt: l.FileModifiedAt, Rows: l.Rows,
			Kept: len(l.Channels), Generated: l.Generated, Rejected: l.Rejected}
	}
	m.mu.Lock()
	st.Refused, st.LastRefusal = m.refused, m.lastRefusal
	if !m.lastRefusalAt.IsZero() {
		at := m.lastRefusalAt
		st.LastRefusalAt = &at
	}
	m.mu.Unlock()
	if u := m.usage.Load(); u != nil {
		st.Usage = u.status()
	}
	return st
}

// run checks the file now and then every meshguideCheckInterval (sooner
// after a file too fresh to read) until ctx ends.
func (m *meshguideSource) run(ctx context.Context) {
	go func() {
		for {
			next := meshguideCheckInterval
			if m.check() == meshguideTooFresh {
				next = meshguideRetryFresh
			}
			t := time.NewTimer(next)
			select {
			case <-ctx.Done():
				t.Stop()
				return
			case <-t.C:
			}
		}
	}()
}

// MeshguideChatsFile is the configured file, a relative path resolved
// against the config file's directory (like hashRegionsPath); "" is off.
func (c *Config) MeshguideChatsFile() string {
	if c == nil {
		return ""
	}
	if c.meshguideChatsFile != "" {
		return c.meshguideChatsFile
	}
	return strings.TrimSpace(c.MeshguideChatsPath)
}

// startMeshguideChats starts the file check, and with a store the usage
// counts, when meshguideChatsPath is set; with it unset it touches nothing
// and returns nil. store may be nil (no usage counts).
func startMeshguideChats(ctx context.Context, cfg *Config, store *PacketStore) *meshguideSource {
	path := cfg.MeshguideChatsFile()
	if path == "" {
		return nil
	}
	src := newMeshguideSource(path)
	if cfg.DagiEnabled() {
		src.annotate = func(l *meshguideList) error { return annotateMeshguideAreas(l, dagiIndexOrNil()) }
	}
	if store != nil {
		src.onLoad = func(*meshguideList) {
			select {
			case src.usageKick <- struct{}{}:
			default:
			}
		}
		src.runUsage(ctx, store)
	}
	src.run(ctx)
	return src
}
