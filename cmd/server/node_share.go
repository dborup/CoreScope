package main

// #811 M3 — node share previews: GET /p?node=<64-hex pubkey> and its card,
// GET /api/nodes/{pubkey}/card.png (internal/nodecard), the second card
// type after the terrain profile (#727).
//
// Properties, each pinned by node_share_test.go:
//   - Off unless share.nodes.enabled (owner decision Q2). Off, /p?node= is
//     the plain site document, as /p is when profile sharing is off, and
//     the card route is 404.
//   - The key is 8 to 64 hex characters, either case. #811 Q4 left the
//     #772 prefixes out "to start"; #1770 adds them: a prefix names the one
//     node of the node snapshot whose key starts with it (hidden nodes
//     count), and the page names that node's full key in og:url and
//     og:image, so each node has one card and one cache entry. A prefix of
//     no node, of several or of a hidden node is the unknown key's answer.
//     The card route takes the full key only. The only other keys are v,
//     accepted and ignored, and the click-tracking keys /p already
//     ignores; anything else is a 400.
//   - Visibility is identityHidden over hiddenIdentityNames, the rule the
//     terrain profile's node endpoints use (blacklist, observer blacklist,
//     hidden-name prefixes on node, inactive-node and observer names). A
//     hidden, unknown or inactive node is the plain site document with a
//     404 and the card route's 404; nothing from the request is echoed.
//   - Cards for repeaters, rooms and sensors only (Q3). A companion is the
//     plain site document (200: the browser still lands on its page) and
//     has no card.
//   - The area is the configured area the node's position is in, the same
//     matching as the rest of the site (AreaForPoint); without a position
//     or outside every area there is no area clause (Q5). No coordinate
//     reaches a tag or the card.
//   - Every value comes from a snapshot the server already keeps: the node
//     snapshot (getCachedNodesAndPM, indexed here by key), the published
//     relay snapshot and the published neighbour graph. A card never scans
//     packets or builds these inputs. The first consumer of changed inputs
//     can refresh the shared badge answer once (#1780). Between changes
//     badge lookup is O(1) in the size of the network.
//   - v is a content hash of what the card shows: last heard as its
//     relative wording ("3h ago"), every count as drawn. The card cache is
//     keyed by it, so a changed value is never served from the cache.
//   - The card cache is bounded (nodeCardCacheEntries, and by bytes); a
//     miss is charged to the per-IP limiter and drawn in the render slots
//     of the terrain card when that card exists (shared budget), else in
//     an equivalent pair of its own.
//   - The station photo (#1146 M2): the card draws the cover photo the
//     node's /station names (shownPhotos: photos and station details on,
//     approved and in force, not stale; the primary photo, #1304), so the card
//     never shows a photo /station does not list. A hidden node is refused
//     before any photo lookup. v hashes the photo's id, so a rejected or
//     replaced photo is never served from the cache. The thumbnail is read
//     and decoded only on a miss, in the render slot; a photo that cannot
//     be read is drawn without and that card is not cached.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dhm"
	"github.com/meshcore-analyzer/nodecard"
)

const (
	// nodeCardRendererVersion is part of every v: bump it when the node
	// card draws differently, so no crawler keeps a stale card.
	nodeCardRendererVersion = "1146m2.1"
	// nodeCardCacheEntries bounds the node card cache (#811 plan: about
	// 64).
	nodeCardCacheEntries = 64
	// nodeCardBytesPerEntry is the byte bound per cached card: the largest
	// card nodecard draws (nodecard.MaxCardBytes). A station photo panel
	// is photographic and PNG-compresses poorly: on real thumbnails a
	// photo card measured 157–437 KB (median 282 KB), against 58–83 KB
	// without one, which fit the terrain card's 128 KiB (cardBytesPerEntry)
	// (#1146 M2). The cache is at most 64 × 512 KiB = 32 MiB.
	nodeCardBytesPerEntry = nodecard.MaxCardBytes
	// nodeCardCacheTTL is short: a node's stats move, a terrain does not.
	nodeCardCacheTTL     = 10 * time.Minute
	nodeCardCacheControl = "public, max-age=600"
	// nodeCardDegradedCacheControl is for a card drawn without a photo it
	// should have shown (#1146 M2): the terrain card's short degraded
	// lifetime, so a crawler or unfurl does not keep it for the photo's URL.
	nodeCardDegradedCacheControl = cardCacheDegraded
)

// nodeCards is the node card's state, built once by initNodeCards.
type nodeCards struct {
	look  cardSettings // map.dhm.profile.card, published as share.card
	names bool         // map.dhm.profile.card.names
	pal   nodecard.Palette
	palFP string
	site  string // set by registerShareRoutes, before the server serves

	cache   *dhm.Cache[nodeCardKey]
	flight  dhm.Flight[[]byte]
	admit   *dhm.Admission
	limiter *ipRateLimiter
	render  func(nodecard.NodeCardInput, nodecard.Options) ([]byte, error)
	now     func() time.Time
	// readPhoto reads a station photo's thumbnail file (#1146 M2): a
	// read-only file read, no DB. A test swaps it to count reads.
	readPhoto func(id string) ([]byte, error)
	// photoLog makes an unreadable photo log once, not once per request.
	photoLog sync.Once

	index nodeKeyIndex
}

// nodeCardKey is a card's identity: the node and what the card shows.
type nodeCardKey struct {
	PubKey, V string
}

func (k nodeCardKey) String() string { return k.PubKey + "|" + k.V }

// initNodeCards sets s.nodeCards from the config: nil unless
// share.nodes.enabled. With the terrain card on, the per-IP limiter and
// the render slots are that card's, so both card types draw from one
// budget; call it again after replacing s.terrain.
func (s *Server) initNodeCards() {
	s.nodeCards = nil
	if s.cfg == nil || !s.cfg.Share.Nodes.Enabled {
		return
	}
	var set terrainSettings
	if s.terrain != nil {
		set = s.terrain.set
	} else {
		set = resolveTerrainSettings(s.cfg.DHM.Profile, log.Printf)
	}
	c := &nodeCards{
		look:      set.card,
		names:     set.card.names,
		cache:     dhm.NewCache[nodeCardKey](nodeCardCacheEntries, nodeCardCacheEntries*nodeCardBytesPerEntry, nodeCardCacheTTL),
		render:    nodecard.Render,
		now:       time.Now,
		readPhoto: s.readStationThumb,
	}
	if p := s.terrain; p != nil && p.card != nil {
		c.limiter, c.admit = p.limiter, p.card.admit
	} else {
		c.limiter = newIPRateLimiter("share", "map.dhm.profile.rateLimitPerMin", set.rateLimitPerMin, parseCIDRListQuiet(s.cfg.WSTrustedProxies()), log.Printf)
		c.admit = dhm.NewAdmission(cardRenderSlots())
	}
	// Read once, like the terrain card's palette and the og: tags.
	theme := LoadTheme(".")
	light, dark := cardThemeSections(s.cfg, theme)
	roles := map[string]string{}
	putStrings(roles, s.cfg.NodeColors)
	putStrings(roles, theme.NodeColors)
	c.usePalette(light, dark, roles, set.card.dark)
	s.nodeCards = c
}

// usePalette resolves the card palette and warns once per unparseable key,
// naming the key only.
func (c *nodeCards) usePalette(light, dark, roles map[string]string, darkMode bool) {
	pal, bad := nodecard.ResolveTheme(light, dark, roles, darkMode)
	for _, k := range bad {
		log.Printf("[share] node card: theme colour %q is not a colour the card can read; using the default", k)
	}
	c.pal = pal
	sum := sha256.Sum256([]byte(fmt.Sprintf("%+v", pal)))
	c.palFP = hex.EncodeToString(sum[:8])
}

func (c *nodeCards) options() nodecard.Options {
	return nodecard.Options{Palette: &c.pal, HideNames: !c.names, Site: c.site}
}

// ── The node snapshot, by key ──────────────────────────────────────────────

// nodeKeyIndex maps a lower-case key to its position in one node snapshot.
// It is rebuilt when the snapshot changes (at most once per snapshot
// refresh, every 30 s), so a lookup is O(1) between refreshes. It holds
// one entry per node of the snapshot it indexes and nothing else.
//
// sorted is the same snapshot's lower-case keys in order, for the #1770
// prefixes of /p?node=: built on the first prefix of a snapshot (a full
// key never builds it), O(n log n) once, then O(log n) per prefix.
type nodeKeyIndex struct {
	mu     sync.Mutex
	base   *nodeInfo
	n      int
	m      map[string]int
	sorted []string
}

// use points x at nodes, dropping what it built for another snapshot.
// The caller holds x.mu and has checked that nodes is not empty.
func (x *nodeKeyIndex) use(nodes []nodeInfo) {
	if x.base != &nodes[0] || x.n != len(nodes) {
		x.base, x.n, x.m, x.sorted = &nodes[0], len(nodes), nil, nil
	}
}

func (x *nodeKeyIndex) find(nodes []nodeInfo, pk string) (nodeInfo, bool) {
	if len(nodes) == 0 {
		return nodeInfo{}, false
	}
	x.mu.Lock()
	x.use(nodes)
	if x.m == nil {
		m := make(map[string]int, len(nodes))
		for i := range nodes {
			m[strings.ToLower(nodes[i].PublicKey)] = i
		}
		x.m = m
	}
	i, ok := x.m[pk]
	x.mu.Unlock()
	if !ok {
		return nodeInfo{}, false
	}
	return nodes[i], true
}

// fullKey is the one key of nodes that starts with prefix (lower-case
// hex), or "" when none or more than one does (#1770). Every node of the
// snapshot counts, hidden ones too; a key that is not a full 64-hex key
// counts but is never returned.
func (x *nodeKeyIndex) fullKey(nodes []nodeInfo, prefix string) string {
	if len(nodes) == 0 {
		return ""
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	x.use(nodes)
	if x.sorted == nil {
		keys := make([]string, len(nodes))
		for i := range nodes {
			keys[i] = strings.ToLower(nodes[i].PublicKey)
		}
		sort.Strings(keys)
		x.sorted = keys
	}
	i := sort.SearchStrings(x.sorted, prefix)
	if i >= len(x.sorted) || !strings.HasPrefix(x.sorted[i], prefix) {
		return ""
	}
	if i+1 < len(x.sorted) && strings.HasPrefix(x.sorted[i+1], prefix) {
		return ""
	}
	if !isHexPubkey(x.sorted[i]) {
		return ""
	}
	return x.sorted[i]
}

// ── Resolving a shared node ────────────────────────────────────────────────

// nodeShare is one visible node, ready to describe.
type nodeShare struct {
	in nodecard.NodeCardInput
	// carded is false for a role without a card (a companion).
	carded bool
	// photoID is the cover photo the card draws (#1146 M2), "" for none.
	// in.Photo stays nil until the card is drawn: the thumbnail is read
	// on a cache miss only.
	photoID       string
	badgesPending bool
}

// resolveNodeShare looks a lower-case 64-hex key up. found is false for a
// hidden, unknown or inactive node, and for a failed visibility lookup
// (fail closed). The visibility lookup runs for every key, known or not,
// so the work done does not tell a hidden node from a missing one.
func (s *Server) resolveNodeShare(ctx context.Context, c *nodeCards, pk string) (nodeShare, bool) {
	names, err := s.hiddenIdentityNames(ctx, []string{pk})
	if err != nil || identityHidden(s.cfg, pk, names[pk]...) {
		if err != nil {
			log.Printf("[share] node card: node visibility lookup failed; refused")
		}
		return nodeShare{}, false
	}
	if s.store == nil {
		return nodeShare{}, false
	}
	nodes, _ := s.store.getCachedNodesAndPM()
	n, ok := c.index.find(nodes, pk)
	if !ok || identityHidden(s.cfg, pk, n.Name) {
		return nodeShare{}, false
	}
	in := nodecard.NodeCardInput{PubKey: pk, Name: n.Name, Role: n.Role, LastHeard: n.LastSeen, AsOf: c.now()}
	if !nodecard.Carded(n.Role) {
		return nodeShare{in: in}, true
	}
	if n.HasGPS && isValidNodePosition(n.Lat, n.Lon) {
		if label, ok := AreaForPoint(n.Lat, n.Lon, s.cfg.Areas); ok {
			in.Area = label
		}
	}
	// A repeater or room missing from a published snapshot relayed nothing
	// in its window: the card shows 0, as the node page does. Only while no
	// snapshot exists yet are the relay lines left off (#811).
	if n.Role == "repeater" || n.Role == "room" {
		if info, ok := s.store.publishedRelayInfo(pk); ok {
			in.Relay = &nodecard.RelayStats{
				Relayed24h: &info.RelayCount24h, Relayed1h: &info.RelayCount1h,
				AirtimePct24h: &info.EstAirtimePct24h, AirtimePeakPct: &info.EstAirtimePeakPct,
			}
		}
	}
	if g := s.neighborGraph.Load(); g != nil {
		k := nodeNeighborCount(g, pk, in.AsOf)
		in.Neighbors = &k
	}
	s.addNodePageFields(&in, n)
	ns := nodeShare{in: in, carded: true}
	if n.Role == "repeater" && s.cfg.NodeBadgesEnabled() && s.dagiIndex() != nil {
		ns.in.Badges, ns.badgesPending = s.cardBadges(pk)
	}
	// The node's position from the same snapshot, as /station resolves it;
	// an unpositioned node has no station and so no photo.
	if n.HasGPS && isValidNodePosition(n.Lat, n.Lon) {
		if cover := s.antennaClaims().shownPhotos(ctx, pk, dhm.LatLon{Lat: n.Lat, Lon: n.Lon}).cover; cover != nil {
			ns.photoID = cover.ID
		}
	}
	return ns, true
}

// readStationThumb reads photo id's thumbnail file, at most
// MaxPhotoStoredBytes: a read-only file read (#1283), no DB.
func (s *Server) readStationThumb(id string) ([]byte, error) {
	f, _, err := s.antennaClaims().photos.openStoredPhoto(id, antennaclaim.PhotoThumbName)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, antennaclaim.MaxPhotoStoredBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > antennaclaim.MaxPhotoStoredBytes {
		return nil, errCardPhoto
	}
	return b, nil
}

var errCardPhoto = errors.New("station photo is not a thumbnail the card draws")

// photo decodes photo id's thumbnail for the card: a JPEG of at most
// nodecard.PhotoMaxPx a side, checked from its header before the pixels
// are decoded.
func (c *nodeCards) photo(id string) (image.Image, error) {
	b, err := c.readPhoto(id)
	if err != nil {
		return nil, err
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	if cfg.Width < 1 || cfg.Height < 1 || cfg.Width > nodecard.PhotoMaxPx || cfg.Height > nodecard.PhotoMaxPx {
		return nil, errCardPhoto
	}
	return jpeg.Decode(bytes.NewReader(b))
}

// draw renders ns's card. cacheable is false when its photo could not be
// used: the card is drawn without it and must not be cached, so the next
// request tries again.
func (c *nodeCards) draw(ns nodeShare) (out []byte, cacheable bool, err error) {
	in := ns.in
	cacheable = true
	if ns.photoID != "" {
		p, perr := c.photo(ns.photoID)
		if perr != nil {
			cacheable = false
			c.photoLog.Do(func() {
				log.Printf("[share] node card: a station photo could not be read; drawn without it, not cached (logged once)")
			})
		}
		in.Photo = p
	}
	out, err = c.render(in, c.options())
	return out, cacheable, err
}

// addNodePageFields adds the #857 fields, each from the source the node
// page reads, never re-derived:
//   - first seen: nodes.first_seen, from the node snapshot;
//   - avg hops: the health stats' avgHops over the in-memory window
//     (avgHopsOf), dropped when the window has no hop data (#848's DB
//     fallback covers adverts, not hops);
//   - own scope: default_scope and default_scope_confirmed_at of the node
//     row GET /api/nodes/{pk} reads (one primary-key read, no scan);
//   - transported scopes: the published relay snapshot's TransportedScopes
//     (repeaters and rooms; the relay lookup above);
//   - advert intervals: the published /api/analytics/advert-intervals
//     snapshot, the same estimator as node detail's advertIntervals. Node
//     detail's own path scans every ADVERT row of the node on a miss
//     (~110-330 ms for a busy node), which a crawler must not trigger.
func (s *Server) addNodePageFields(in *nodecard.NodeCardInput, n nodeInfo) {
	in.FirstSeen = parseNodeTimestamp(n.FirstSeen)
	if h, ok := s.store.NodeAvgHops(n.PublicKey); ok {
		in.AvgHops = &h
	}
	if s.db != nil && s.db.conn != nil {
		// The node page's reading: absent (an older schema) or NULL is no
		// row, "" stays "" ("unknown scope"); a non-empty
		// default_scope_confirmed_at is the confirmed mark.
		row, err := s.db.GetNodeByPubkey(n.PublicKey)
		if scope, ok := row["default_scope"].(string); err == nil && ok {
			at, _ := row["default_scope_confirmed_at"].(string)
			in.OwnScope, in.OwnScopeConfirmed = &scope, at != ""
		}
	}
	if in.Role == "repeater" || in.Role == "room" {
		if info, ok := s.store.publishedRelayInfo(in.PubKey); ok {
			in.TransportedScopes = info.TransportedScopes
		}
	}
	if flood, zeroHop, ok := s.store.publishedAdvertIntervals(in.PubKey); ok {
		in.FloodInterval, in.ZeroHopInterval = cardAdvertInterval(flood), cardAdvertInterval(zeroHop)
	}
}

// cardAdvertInterval is an estimate the card may draw: status estimated
// with an interval. The card itself drops a low-confidence one.
func cardAdvertInterval(e AdvertIntervalEstimate) *nodecard.AdvertInterval {
	if e.Status != advertIntervalEstimated || e.IntervalS == nil || *e.IntervalS <= 0 {
		return nil
	}
	return &nodecard.AdvertInterval{Seconds: *e.IntervalS, Confidence: e.Confidence, Snapped: e.Snapped}
}

// publishedRelayInfo is pk's entry in the published relay snapshot (the
// one /api/nodes reads), without ever computing it. ok is false only
// while no snapshot has been published yet; a key the published snapshot
// does not hold relayed nothing in its window and gets the zero value,
// which is what /api/nodes and the node page report for it.
func (s *PacketStore) publishedRelayInfo(pk string) (info RepeaterRelayInfo, ok bool) {
	s.repeaterEnrichMu.Lock()
	m := s.repeaterRelayCache
	s.repeaterEnrichMu.Unlock()
	if m == nil {
		return RepeaterRelayInfo{}, false
	}
	info, _ = lookupRelayInfo(m, pk)
	return relayScopesForRead(info, currentScopeSupport(s.db)), true
}

// nodeNeighborCount is the number of rows the node page's neighbour list
// shows: GET /api/nodes/{pk}/neighbors with its defaults (every edge,
// ambiguous ones included), after the same prefix de-duplication. It is
// O(degree²) in the node's own edges, never in the network.
func nodeNeighborCount(g *NeighborGraph, pk string, now time.Time) int {
	var entries []NeighborEntry
	for _, e := range g.Neighbors(pk) {
		if e.Count < 1 || e.Score(now) < 0 {
			continue
		}
		entry := NeighborEntry{Prefix: e.Prefix}
		other := e.NodeA
		if strings.EqualFold(other, pk) {
			other = e.NodeB
		}
		if !e.Ambiguous && other != "" {
			o := other
			entry.Pubkey = &o
		}
		entries = append(entries, entry)
	}
	return len(dedupPrefixEntries(entries))
}

// ── What the card and the page say ─────────────────────────────────────────

// title is the node's name as the card draws it (or its fallback) and its
// role: "DK_7800_Kjeldbjerg · Repeater".
func (c *nodeCards) title(in nodecard.NodeCardInput) string {
	name := ""
	if c.names {
		name = ogClip(in.Name, shareNameMaxRunes)
	}
	if name == "" {
		name = nodecard.FallbackTitle(in.PubKey)
	}
	return name + " · " + nodecard.RoleLabel(in.Role)
}

// clauses are the area and the card's stat clauses as text ("Last heard:
// 3h ago"), in the card's order, which is also their priority (#857): the
// #811 clauses first, then first seen, avg hops, own scope, transported
// scopes and the two advert intervals. A trace airtime, "<0.1%" on the
// card, is "under 0.1%" here: ogClip drops angle brackets, and "0.1%"
// would overstate it.
func clauses(in nodecard.NodeCardInput) []string {
	var out []string
	if in.Area != "" {
		out = append(out, in.Area)
	}
	for _, cl := range nodecard.Clauses(in) {
		v := cl.Value
		if strings.HasPrefix(v, "<") {
			v = "under " + v[1:]
		}
		out = append(out, cl.Label+": "+v)
	}
	return out
}

// version is v: a short hash of everything the card shows except the
// absolute times (the as-of footer and last heard's UTC detail), which
// follow the relative wording. It changes exactly when a displayed value,
// the palette, the options, the renderer or the station photo (photoID,
// "" for none; #1146 M2) change.
func (c *nodeCards) version(in nodecard.NodeCardInput, photoID string) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s|%s|%t|%q\n", nodeCardRendererVersion, c.palFP, c.names, c.site)
	fmt.Fprintf(h, "%s|%q|%s|%q|%q\n", in.PubKey, in.Name, in.Role, in.Area, photoID)
	for _, label := range in.Badges {
		fmt.Fprintf(h, "badge %q\n", label)
	}
	for _, cl := range nodecard.Clauses(in) {
		// An absolute-time detail follows the value's wording (#857: v is
		// bucketed by "3h ago" / "412d ago"); every other detail ("confirmed",
		// "high confidence") is a displayed value of its own.
		detail := cl.Detail
		if cl.AbsTime {
			detail = ""
		}
		// Scopes, not Value: the tile draws as many scopes as fit, and
		// Value names only three (#861).
		fmt.Fprintf(h, "%q|%q|%q|%t|%q\n", cl.Label, cl.Value, detail, cl.Over, cl.Scopes)
	}
	return hex.EncodeToString(h.Sum(nil))[:12]
}

// cardPath is the card's path and query, built from the parsed key only.
func nodeCardPath(pk, v string) string {
	return "/api/nodes/" + pk + "/card.png?v=" + v
}

// page is the preview of a carded node.
func (c *nodeCards) page(ns nodeShare) ogPage {
	in := ns.in
	title := c.title(in)
	cl := clauses(in)
	desc := nodecard.RoleLabel(in.Role)
	if len(cl) > 0 {
		desc = joinWithin("", cl, " · ", ogDescriptionMaxRunes)
	}
	alt := "Node card: " + title
	if len(cl) > 0 {
		alt = joinWithin(alt+". ", cl, ". ", ogImageAltMaxRunes)
	}
	return ogPage{
		Title:       title,
		Description: desc,
		Path:        sharePath + "?node=" + in.PubKey,
		Image:       nodeCardPath(in.PubKey, c.version(in, ns.photoID)),
		ImageAlt:    alt,
	}
}

// joinWithin is prefix and parts joined by sep, dropping the last parts
// (the lowest priority, #857) until the text as a tag shows it (ogClip)
// fits maxRunes. The first part is always kept; ogText still cuts it when
// it alone is too long.
func joinWithin(prefix string, parts []string, sep string, maxRunes int) string {
	for n := len(parts); ; n-- {
		s := prefix + strings.Join(parts[:n], sep)
		if n == 1 || utf8.RuneCountInString(ogClip(s, 0)) <= maxRunes {
			return s
		}
	}
}

// ── Requests ───────────────────────────────────────────────────────────────

// parseSharedNode is the /p?node= grammar: node, 8 to 64 hex characters
// of either case (a full key, or since #1770 a #772 key prefix), once; v
// once, at most 64 bytes, ignored; tracking keys ignored; nothing else. It
// returns the key in lower case.
func parseSharedNode(q url.Values) (string, bool) {
	for k, vs := range q {
		if isShareTrackingParam(k) {
			continue
		}
		if (k != "node" && k != "v") || len(vs) != 1 || len(vs[0]) > 64 {
			return "", false
		}
	}
	pk := strings.ToLower(q.Get("node"))
	return pk, len(pk) >= sharedNodeMinPrefix && len(pk) <= 64 && isHexLower(pk)
}

// sharedNodeMinPrefix is the shortest key /p?node= takes: the #772 short
// link's 8 characters, the node page's own minimum.
const sharedNodeMinPrefix = 8

// sharedNodeKey is the full key a /p?node= key names (#1770): a full key
// itself, a prefix the one key of the node snapshot that starts with it.
// A prefix that no key or more than one key of the snapshot starts with
// comes back unchanged; the caller then refuses it after the same
// visibility lookup a full key gets, so the work done does not tell an
// unknown prefix from a hidden node's. Never the DB, never a scan per
// request: the snapshot's sorted keys (nodeKeyIndex.fullKey).
func (s *Server) sharedNodeKey(c *nodeCards, pk string) string {
	if len(pk) == 64 || s.store == nil {
		return pk
	}
	nodes, _ := s.store.getCachedNodesAndPM()
	if full := c.index.fullKey(nodes, pk); full != "" {
		return full
	}
	return pk
}

// handleShareNode is /p with a node key.
func (s *Server) handleShareNode(doc *indexDoc, w http.ResponseWriter, r *http.Request) {
	c := s.nodeCards
	if c == nil {
		doc.serveSite(w, r, http.StatusOK)
		return
	}
	pk, ok := parseSharedNode(r.URL.Query())
	if !ok {
		doc.serveSite(w, r, http.StatusBadRequest)
		return
	}
	pk = s.sharedNodeKey(c, pk)
	ns, found := s.resolveNodeShare(r.Context(), c, pk)
	// An unresolved prefix is never found: isHexPubkey also refuses one
	// that a malformed key of the snapshot happens to equal.
	if !found || !isHexPubkey(pk) {
		doc.serveSite(w, r, http.StatusNotFound)
		return
	}
	if !ns.carded {
		doc.serveSite(w, r, http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Write(doc.og.renderProfile(doc.profile, r, c.page(ns)))
}

// handleNodeCard is GET /api/nodes/{pubkey}/card.png.
func (s *Server) handleNodeCard(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	c := s.nodeCards
	if c == nil {
		refuseCard(w, http.StatusNotFound, "not found")
		return
	}
	pk := strings.ToLower(mux.Vars(r)["pubkey"])
	if !isHexPubkey(pk) || !nodeCardQueryOK(r.URL.Query()) {
		refuseCard(w, http.StatusBadRequest, "bad request")
		return
	}
	ns, found := s.resolveNodeShare(r.Context(), c, pk)
	if !found || !ns.carded {
		refuseCard(w, http.StatusNotFound, "not found")
		return
	}
	key := nodeCardKey{PubKey: pk, V: c.version(ns.in, ns.photoID)}
	control := nodeCardCacheControl
	// Revalidate badge images at the origin, including old v addresses.
	if ns.badgesPending {
		control = cardCacheDegraded
	}
	if len(ns.in.Badges) > 0 {
		control = "no-cache, must-revalidate"
	}
	if b, ok := c.cache.Get(key, c.now()); ok {
		writeCardAs(w, b, "hit", control)
		return
	}
	if ok, retry := c.limiter.allow(r); !ok {
		markCardRefused(w)
		writeRateLimited(w, retry)
		return
	}
	b, _, err := c.flight.DoAdmitted(r.Context(), key.String(), 0, c.admit, func(context.Context) ([]byte, error) {
		out, cacheable, err := c.draw(ns)
		if err == nil && cacheable {
			c.cache.Put(key, out, c.now())
		}
		return out, err
	})
	switch {
	case err == nil:
		// A card with a photo that was not cached lost the photo (draw): it
		// is served as degraded, for the leader and any shared waiter alike.
		if _, cached := c.cache.Get(key, c.now()); ns.photoID != "" && !cached {
			if len(ns.in.Badges) == 0 {
				control = nodeCardDegradedCacheControl
			}
			writeCardAs(w, b, "degraded", control)
		} else {
			writeCardAs(w, b, "miss", control)
		}
	case r.Context().Err() != nil:
	case isTerrainBusy(err):
		c.limiter.refund(r)
		setRetryAfter(w, terrainBusyRetry)
		refuseCard(w, http.StatusServiceUnavailable, "card renders busy")
	default:
		refuseCard(w, http.StatusInternalServerError, "internal error")
	}
}

// nodeCardQueryOK: the card URL carries v only (at most once, 64 bytes),
// which is accepted and ignored.
func nodeCardQueryOK(q url.Values) bool {
	for k, vs := range q {
		if k != "v" || len(vs) != 1 || len(vs[0]) > 64 {
			return false
		}
	}
	return true
}

// ShareClientConfig is the `share` block of /api/config/client (#811 M4,
// #812 M4). Present only while share.nodes.enabled or share.packets.enabled
// is on: it tells the node page that Copy URL may hand out /p?node= links,
// and for which roles; the packet page and View Path that Copy link may
// hand out /p?packet= links; and how the card looks. Nothing else of the
// share config reaches the browser. With node sharing alone it is #811 M4's
// block: packets is omitted while false, roles while node sharing is off.
type ShareClientConfig struct {
	Nodes   bool                 `json:"nodes"`
	Packets bool                 `json:"packets,omitempty"`
	Areas   bool                 `json:"areas,omitempty"`  // #1030: /p area links preview
	Growth  bool                 `json:"growth,omitempty"` // #1038 M4: /p?growth= links preview
	Digest  bool                 `json:"digest,omitempty"` // #1781: /p?digest= links preview
	Roles   []string             `json:"roles,omitempty"`  // nodecard.CardedRoles
	Card    *DHMCardClientConfig `json:"card"`             // map.dhm.profile.card's theme and names
}

func (s *Server) shareClientConfig() *ShareClientConfig {
	n, p, a := s.nodeCards, s.packetCards, s.areaShareIndex() != nil
	var sc *ShareClientConfig
	switch {
	case n != nil:
		sc = &ShareClientConfig{Nodes: true, Packets: p != nil, Roles: nodecard.CardedRoles(), Card: cardClientConfig(n.look)}
	case p != nil:
		sc = &ShareClientConfig{Packets: true, Card: cardClientConfig(p.look)}
	case a:
		// #1030 M2: area links have a card (areaCards exists whenever a
		// is true), drawn with the card look.
		sc = &ShareClientConfig{}
		if s.areaCards != nil {
			sc.Card = cardClientConfig(s.areaCards.look)
		}
	case s.growthCards != nil:
		// #1038 M4: growth links alone.
		sc = &ShareClientConfig{Card: cardClientConfig(s.growthCards.look)}
	case s.digestCards != nil:
		// #1781: Network Digest links alone.
		sc = &ShareClientConfig{Card: cardClientConfig(s.digestCards.look)}
	default:
		return nil
	}
	sc.Areas = a
	sc.Growth = s.growthCards != nil
	sc.Digest = s.digestCards != nil
	return sc
}
