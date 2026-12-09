package main

// #1226 M3a: fetch the node lists of peer CoreScope instances into
// peer_nodes, so the server's Propagation detector (M3b) can resolve hop
// prefixes that no node of our own matches. All writes live here, in the
// ingestor (#1283); the server only ever reads the table.
//
// Budget per configured source: one sweep of GET <url>/api/nodes per 24 h
// (plus up to 2 h of jitter), at most ceil(nodes/500)+1 requests per sweep,
// spaced peerPageDelay apart. A restarted ingestor reads fetched_at back
// (and the time of an unfinished or failed sweep from peer_node_fetches)
// and does not sweep again inside the interval. Nothing is
// fetched unless propagation.peerNodeSources is configured.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"math/rand"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// PropagationConfig is the ingestor's part of the "propagation" block.
type PropagationConfig struct {
	// PeerNodeSources are the peer CoreScope instances whose node lists
	// are fetched (#1226). Each peer's operator must have agreed. Real
	// URLs belong in a deployment's config.json only.
	PeerNodeSources []PeerNodeSource `json:"peerNodeSources,omitempty"`
}

// PeerNodeSource is one peer CoreScope instance: Name labels its rows (and
// later the UI attribution), URL is the instance's base URL.
type PeerNodeSource struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

// maxPeerSourceNameBytes bounds a source name: it is stored on every row.
const maxPeerSourceNameBytes = 64

// PeerNodeSources returns the configured sources that are usable: a
// non-empty, unique name and an absolute http(s) URL with a host and no
// credentials, query or fragment. The URL comes back without a trailing
// slash. Invalid entries are logged and skipped. Empty by default.
func (c *Config) PeerNodeSources() []PeerNodeSource {
	if c == nil || c.Propagation == nil {
		return nil
	}
	var out []PeerNodeSource
	seen := map[string]bool{}
	for i, s := range c.Propagation.PeerNodeSources {
		name := strings.TrimSpace(s.Name)
		base, err := normalizePeerURL(s.URL)
		switch {
		case name == "" || len(name) > maxPeerSourceNameBytes:
			err = fmt.Errorf("name must be 1-%d bytes", maxPeerSourceNameBytes)
		case seen[name]:
			err = fmt.Errorf("duplicate name %q", name)
		}
		if err != nil {
			log.Printf("[peer-nodes] propagation.peerNodeSources[%d] ignored: %v", i, err)
			continue
		}
		seen[name] = true
		out = append(out, PeerNodeSource{Name: name, URL: base})
	}
	return out
}

func normalizePeerURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return "", fmt.Errorf("url: %v", err)
	}
	switch {
	case u.Scheme != "http" && u.Scheme != "https":
		return "", errors.New("url must be http or https")
	case u.Host == "":
		return "", errors.New("url has no host")
	case u.User != nil:
		return "", errors.New("url must not carry credentials")
	case u.RawQuery != "" || u.ForceQuery || u.Fragment != "":
		return "", errors.New("url must not have a query or fragment")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""
	return u.String(), nil
}

// Schedule and caps. The interval and jitter are fixed; they move to the
// customizer together with peerNodeSources (AGENTS.md rule 8).
const (
	peerFetchInterval   = 24 * time.Hour
	peerFetchJitter     = 2 * time.Hour
	peerStartDelay      = 5 * time.Minute  // first check after start ...
	peerStartJitter     = 30 * time.Minute // ... plus up to this much
	peerCheckEvery      = 30 * time.Minute // how often due sources are checked
	peerNodesUserAgent  = "CoreScope-ingestor/peer-node-fetch (+https://github.com/dborup/CoreScope)"
	maxPeerNodeNameByte = 64
	peerMaxRedirects    = 3 // redirects followed per request; the next one fails it
)

// peerFetchLimits are the per-run caps. Hitting one fails the run: nothing
// is written and the previous copy stays.
type peerFetchLimits struct {
	MaxBytes       int64         // response bytes across every page of a run
	MaxNodes       int           // node rows received in a run, valid or not
	MaxPages       int           // requests in a run
	PageSize       int           // ?limit= asked for
	RequestTimeout time.Duration // one page
	RunTimeout     time.Duration // the whole sweep
	PageDelay      time.Duration // pause between pages
}

func defaultPeerFetchLimits() peerFetchLimits {
	return peerFetchLimits{
		MaxBytes:       20 << 20,
		MaxNodes:       20000,
		MaxPages:       200,
		PageSize:       500,
		RequestTimeout: 30 * time.Second,
		RunTimeout:     5 * time.Minute,
		PageDelay:      500 * time.Millisecond,
	}
}

// PeerNodeRow is one validated peer node as stored.
type PeerNodeRow struct {
	PublicKey string
	Name      string
	Role      string
	Lat, Lon  *float64 // both set or both nil
	LastSeen  string   // RFC 3339 UTC, or "" when the peer gave none we could read
}

// peerNodeDrops counts the rows a run dropped, by reason.
type peerNodeDrops struct {
	BadRow      int // not a JSON object of the expected shape
	BadKey      int // public_key is not 64 hex characters
	BadRole     int // not repeater, companion, room or sensor
	BadPosition int // lat/lon out of range, not finite, or only one given
	Duplicate   int // a key already seen in this run
}

func (d peerNodeDrops) Total() int {
	return d.BadRow + d.BadKey + d.BadRole + d.BadPosition + d.Duplicate
}

// peerFetchResult is what one source's turn in a run did.
type peerFetchResult struct {
	Source   string
	Fetched  bool // a sweep ran (Err says whether it succeeded)
	Err      error
	Stored   int
	Dropped  peerNodeDrops
	Requests int
	Bytes    int64
}

type peerFetcherOptions struct {
	// Client replaces the whole HTTP client, redirect policy included.
	// Leave it nil to get the policy of checkRedirect.
	Client *http.Client
	// Transport is the default client's transport (nil: http.DefaultTransport).
	Transport http.RoundTripper
	// LookupIP resolves a redirect target's host (nil: the system resolver).
	LookupIP func(ctx context.Context, host string) ([]netip.Addr, error)
	Now      func() time.Time
	Jitter   func(max time.Duration) time.Duration
	Limits   peerFetchLimits
	Logf     func(format string, args ...interface{})
}

// peerNodeFetcher runs the sweeps. RunDue is called from one goroutine.
type peerNodeFetcher struct {
	store  *Store
	client *http.Client
	now    func() time.Time
	jitter func(max time.Duration) time.Duration
	limits peerFetchLimits
	logf   func(format string, args ...interface{})
	lookup func(ctx context.Context, host string) ([]netip.Addr, error)

	nextAttempt map[string]time.Time // in-process schedule per source
	failing     map[string]bool      // in a failure streak (logged once)
}

func newPeerNodeFetcher(store *Store, o peerFetcherOptions) *peerNodeFetcher {
	f := &peerNodeFetcher{
		store: store, client: o.Client, now: o.Now, jitter: o.Jitter, limits: o.Limits, logf: o.Logf,
		lookup:      o.LookupIP,
		nextAttempt: map[string]time.Time{},
		failing:     map[string]bool{},
	}
	if f.lookup == nil {
		f.lookup = func(ctx context.Context, host string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		}
	}
	if f.client == nil {
		f.client = &http.Client{Transport: o.Transport, CheckRedirect: f.checkRedirect}
	}
	if f.now == nil {
		f.now = time.Now
	}
	if f.jitter == nil {
		f.jitter = func(max time.Duration) time.Duration {
			if max <= 0 {
				return 0
			}
			return time.Duration(rand.Int63n(int64(max)))
		}
	}
	if f.limits == (peerFetchLimits{}) {
		f.limits = defaultPeerFetchLimits()
	}
	if f.logf == nil {
		f.logf = log.Printf
	}
	return f
}

// checkRedirect keeps a request on the configured source. A redirect must
// keep the scheme, host and port of the first request (the configured URL),
// at most peerMaxRedirects are followed, and https never drops to http. A
// redirect target that resolves to a loopback, link-local or private
// address is refused, unless the configured host is itself such an address
// literal or localhost (a peer on the LAN, or a test server).
func (f *peerNodeFetcher) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) > peerMaxRedirects {
		return fmt.Errorf("too many redirects (more than %d)", peerMaxRedirects)
	}
	from, to := via[0].URL, req.URL
	if from.Scheme == "https" && to.Scheme != "https" {
		return errors.New("redirect leaves https")
	}
	if to.Scheme != from.Scheme {
		return fmt.Errorf("redirect changes the scheme to %q", to.Scheme)
	}
	if !strings.EqualFold(from.Hostname(), to.Hostname()) || urlPort(from) != urlPort(to) {
		return fmt.Errorf("redirect leaves the configured host (to %s)", to.Host)
	}
	if internalHostLiteral(from.Hostname()) {
		return nil
	}
	addrs, err := f.lookup(req.Context(), to.Hostname())
	if err != nil {
		return fmt.Errorf("redirect: resolving %s: %w", to.Hostname(), err)
	}
	for _, a := range addrs {
		if internalAddr(a) {
			return fmt.Errorf("redirect to an internal address (%s)", a)
		}
	}
	return nil
}

// urlPort is u's port, or the scheme's default.
func urlPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if u.Scheme == "https" {
		return "443"
	}
	return "80"
}

// internalAddr reports loopback, private, link-local and unspecified addresses.
func internalAddr(a netip.Addr) bool {
	a = a.Unmap()
	return a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() ||
		a.IsLinkLocalMulticast() || a.IsUnspecified()
}

// internalHostLiteral reports whether host is localhost or an internal
// address literal. A host name is not resolved here: only a configured URL
// that names an internal address outright may redirect to one.
func internalHostLiteral(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	a, err := netip.ParseAddr(host)
	return err == nil && internalAddr(a)
}

// RunDue deletes the rows of sources no longer configured, then sweeps
// every configured source that is due. A source is due when its in-process
// schedule allows it and both its stored fetched_at and its last
// unfinished attempt are at least peerFetchInterval old, so a restarted
// process never sweeps early, whether the last sweep succeeded or not.
func (f *peerNodeFetcher) RunDue(ctx context.Context, sources []PeerNodeSource) []peerFetchResult {
	if n, err := f.store.DeletePeerNodesNotIn(peerSourceNames(sources)); err != nil {
		f.logf("[peer-nodes] removing rows of unconfigured sources: %v", err)
	} else if n > 0 {
		f.logf("[peer-nodes] removed %d rows of sources no longer configured", n)
	}
	results := make([]peerFetchResult, 0, len(sources))
	for _, s := range sources {
		if ctx.Err() != nil {
			break
		}
		results = append(results, f.runSource(ctx, s))
	}
	return results
}

func (f *peerNodeFetcher) runSource(ctx context.Context, s PeerNodeSource) peerFetchResult {
	res := peerFetchResult{Source: s.Name}
	now := f.now()
	if next, ok := f.nextAttempt[s.Name]; ok && now.Before(next) {
		return res
	}
	fetched, okF, errF := f.store.PeerNodesFetchedAt(s.Name)
	attempted, okA, errA := f.store.PeerFetchAttemptedAt(s.Name)
	if err := errors.Join(errF, errA); err != nil {
		res.Err = err
		f.logf("[peer-nodes] %s: reading the last fetch time: %v", s.Name, err)
		return res
	}
	if okA && (!okF || attempted.After(fetched)) {
		fetched, okF = attempted, true
	}
	if okF && now.Sub(fetched) < peerFetchInterval {
		// Swept recently (possibly by an earlier process): wait out the rest.
		f.nextAttempt[s.Name] = fetched.Add(peerFetchInterval + f.jitter(peerFetchJitter))
		return res
	}
	// One attempt per interval, success or not, recorded before any
	// request so a crash mid-sweep counts too. No record, no sweep.
	f.nextAttempt[s.Name] = now.Add(peerFetchInterval + f.jitter(peerFetchJitter))
	if err := f.store.RecordPeerFetchAttempt(s.Name, now); err != nil {
		res.Err = err
		f.logf("[peer-nodes] %s: recording the attempt: %v", s.Name, err)
		return res
	}
	res.Fetched = true

	rows, drops, stats, err := f.sweep(ctx, s)
	res.Dropped, res.Requests, res.Bytes = drops, stats.requests, stats.bytes
	if err == nil {
		err = f.store.ReplacePeerNodes(s.Name, rows, now)
	}
	if err != nil {
		res.Err = err
		if !f.failing[s.Name] {
			f.logf("[peer-nodes] %s: fetch failed, keeping the last good copy: %v", s.Name, err)
		}
		f.failing[s.Name] = true
		return res
	}
	res.Stored = len(rows)
	if f.failing[s.Name] {
		f.logf("[peer-nodes] %s: fetch recovered", s.Name)
	}
	delete(f.failing, s.Name)
	f.logf("[peer-nodes] %s: stored %d nodes, dropped %d invalid (%+v), %d requests, %d bytes",
		s.Name, len(rows), drops.Total(), drops, stats.requests, stats.bytes)
	return res
}

type peerSweepStats struct {
	requests int
	bytes    int64
}

// peerNodesPage is one /api/nodes response (cmd/server NodeListResponse).
// Rows stay raw so one malformed row is dropped instead of failing the page.
type peerNodesPage struct {
	Nodes      []json.RawMessage `json:"nodes"`
	NextOffset *int              `json:"nextOffset"`
}

// peerNodeJSON is the part of a /api/nodes row the fetcher keeps.
type peerNodeJSON struct {
	PublicKey string   `json:"public_key"`
	Name      *string  `json:"name"`
	Role      *string  `json:"role"`
	Lat       *float64 `json:"lat"`
	Lon       *float64 `json:"lon"`
	LastSeen  *string  `json:"last_seen"`
}

// sweep pages through <url>/api/nodes the way CoreScope's own client does
// (public/app.js fetchAllNodes): ?limit=&offset=, the next offset from
// nextOffset when it advances (#1057), else offset+len(page). The server
// may clamp ?limit (listLimits.nodesMax), so the end is an empty page or a
// page shorter than the largest one seen. sortBy=name keeps the order
// far steadier than the default last_seen while nodes advert during the
// sweep; it is not a total order (ties, renames), so a row can still move
// across a page boundary, and duplicates are dropped. Every row is
// validated here, before anything is written. A first page without a
// nodes array, or a sweep with no valid row at all, fails the run so an
// error answer never replaces the last good copy.
func (f *peerNodeFetcher) sweep(ctx context.Context, s PeerNodeSource) ([]PeerNodeRow, peerNodeDrops, peerSweepStats, error) {
	var (
		drops   peerNodeDrops
		stats   peerSweepStats
		rows    []PeerNodeRow
		seen    = map[string]bool{}
		offset  int
		largest int
		recv    int
	)
	ctx, cancel := context.WithTimeout(ctx, f.limits.RunTimeout)
	defer cancel()
	for {
		if stats.requests >= f.limits.MaxPages {
			return nil, drops, stats, fmt.Errorf("page cap: more than %d pages", f.limits.MaxPages)
		}
		if stats.requests > 0 && f.limits.PageDelay > 0 {
			select {
			case <-ctx.Done():
				return nil, drops, stats, ctx.Err()
			case <-time.After(f.limits.PageDelay):
			}
		}
		page, n, err := f.fetchPage(ctx, s.URL, offset, f.limits.MaxBytes-stats.bytes)
		stats.requests++
		stats.bytes += n
		if err != nil {
			return nil, drops, stats, err
		}
		if page.Nodes == nil && stats.requests == 1 {
			return nil, drops, stats, errors.New("first page has no nodes array")
		}
		recv += len(page.Nodes)
		if recv > f.limits.MaxNodes {
			return nil, drops, stats, fmt.Errorf("node cap: more than %d nodes", f.limits.MaxNodes)
		}
		for _, raw := range page.Nodes {
			if row, ok := validatePeerNode(raw, &drops); ok {
				if seen[row.PublicKey] {
					drops.Duplicate++
					continue
				}
				seen[row.PublicKey] = true
				rows = append(rows, row)
			}
		}
		got := len(page.Nodes)
		if got == 0 || got < largest {
			if len(rows) == 0 {
				return nil, drops, stats, fmt.Errorf("no valid nodes (%d dropped)", drops.Total())
			}
			return rows, drops, stats, nil
		}
		largest = got
		next := offset + got
		if page.NextOffset != nil && *page.NextOffset > offset {
			next = *page.NextOffset
		}
		offset = next
	}
}

// fetchPage GETs one page, reading at most budget bytes of it.
func (f *peerNodeFetcher) fetchPage(ctx context.Context, base string, offset int, budget int64) (peerNodesPage, int64, error) {
	var page peerNodesPage
	if budget <= 0 {
		return page, 0, fmt.Errorf("size cap: more than %d bytes", f.limits.MaxBytes)
	}
	q := url.Values{}
	q.Set("limit", strconv.Itoa(f.limits.PageSize))
	q.Set("offset", strconv.Itoa(offset))
	q.Set("sortBy", "name")
	// The whole public list: a peer's geo_filter hides the cross-border
	// nodes that hop fallback is for (owner decision on #1226).
	q.Set("geoFilter", "0")
	rctx, cancel := context.WithTimeout(ctx, f.limits.RequestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(rctx, http.MethodGet, base+"/api/nodes?"+q.Encode(), nil)
	if err != nil {
		return page, 0, err
	}
	req.Header.Set("User-Agent", peerNodesUserAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := f.client.Do(req)
	if err != nil {
		return page, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return page, 0, fmt.Errorf("offset %d: HTTP %d", offset, resp.StatusCode)
	}
	if resp.ContentLength > budget {
		return page, 0, fmt.Errorf("size cap: more than %d bytes", f.limits.MaxBytes)
	}
	// The transport decompresses gzip itself, so this bounds the decoded size.
	body, err := io.ReadAll(io.LimitReader(resp.Body, budget+1))
	n := int64(len(body))
	if err != nil {
		return page, n, err
	}
	if n > budget {
		return page, n, fmt.Errorf("size cap: more than %d bytes", f.limits.MaxBytes)
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return page, n, fmt.Errorf("offset %d: decoding page: %w", offset, err)
	}
	return page, n, nil
}

// peerNodeRoles are the MeshCore advert types a CoreScope node row carries
// (firmware AdvertDataHelpers.h: chat, repeater, room, sensor).
var peerNodeRoles = map[string]bool{"repeater": true, "companion": true, "room": true, "sensor": true}

// validatePeerNode checks one row and returns it normalised, or counts why
// it was dropped. A (0, 0) position is "no position", as on our own nodes.
func validatePeerNode(raw json.RawMessage, drops *peerNodeDrops) (PeerNodeRow, bool) {
	var n peerNodeJSON
	if err := json.Unmarshal(raw, &n); err != nil {
		drops.BadRow++
		return PeerNodeRow{}, false
	}
	key, ok := normalizeNodePubkey(n.PublicKey)
	if !ok {
		drops.BadKey++
		return PeerNodeRow{}, false
	}
	role := ""
	if n.Role != nil {
		role = strings.ToLower(strings.TrimSpace(*n.Role))
	}
	if !peerNodeRoles[role] {
		drops.BadRole++
		return PeerNodeRow{}, false
	}
	row := PeerNodeRow{PublicKey: key, Role: role}
	switch {
	case n.Lat == nil && n.Lon == nil:
	case n.Lat == nil || n.Lon == nil, !saneLatLon(*n.Lat, *n.Lon):
		drops.BadPosition++
		return PeerNodeRow{}, false
	case *n.Lat == 0 && *n.Lon == 0:
	default:
		lat, lon := *n.Lat, *n.Lon
		row.Lat, row.Lon = &lat, &lon
	}
	if n.Name != nil {
		row.Name = truncateUTF8(strings.ToValidUTF8(strings.TrimSpace(*n.Name), ""), maxPeerNodeNameByte)
	}
	if n.LastSeen != nil {
		row.LastSeen = normalizePeerTime(*n.LastSeen)
	}
	return row, true
}

func saneLatLon(lat, lon float64) bool {
	return !math.IsNaN(lat) && !math.IsNaN(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
}

func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	s = s[:max]
	for len(s) > 0 && !utf8.ValidString(s) {
		s = s[:len(s)-1]
	}
	return s
}

// normalizePeerTime returns ts as RFC 3339 UTC, or "" when it does not parse.
func normalizePeerTime(ts string) string {
	ts = strings.TrimSpace(ts)
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, ts); err == nil {
			return t.UTC().Format(time.RFC3339)
		}
	}
	return ""
}

// ── Store ──────────────────────────────────────────────────────────────

// ReplacePeerNodes replaces every row of source with rows in one
// transaction: a reader sees the old set or the new one, never a mix. The
// same transaction clears the source's pending attempt.
// rows are already validated; this is only ever called after a whole
// sweep parsed.
func (s *Store) ReplacePeerNodes(source string, rows []PeerNodeRow, fetchedAt time.Time) error {
	at := fetchedAt.UTC().Format(time.RFC3339)
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() // no-op after Commit
	if _, err := tx.Exec(`DELETE FROM peer_nodes WHERE source = ?`, source); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM peer_node_fetches WHERE source = ?`, source); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`INSERT INTO peer_nodes (source, public_key, name, role, lat, lon, last_seen, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, r := range rows {
		if _, err := stmt.Exec(source, r.PublicKey, nullString(r.Name), r.Role, r.Lat, r.Lon, nullString(r.LastSeen), at); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// DeletePeerNodesNotIn deletes the rows (and pending attempts) of every
// source not in keep, in one transaction.
func (s *Store) DeletePeerNodesNotIn(keep []string) (int64, error) {
	b, err := json.Marshal(keep)
	if err != nil {
		return 0, err
	}
	if keep == nil {
		b = []byte("[]")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback() // no-op after Commit
	r, err := tx.Exec(`DELETE FROM peer_nodes WHERE source NOT IN (SELECT value FROM json_each(?))`, string(b))
	if err != nil {
		return 0, err
	}
	if _, err := tx.Exec(`DELETE FROM peer_node_fetches WHERE source NOT IN (SELECT value FROM json_each(?))`, string(b)); err != nil {
		return 0, err
	}
	n, _ := r.RowsAffected()
	return n, tx.Commit()
}

// RecordPeerFetchAttempt notes that a sweep of source starts at at.
func (s *Store) RecordPeerFetchAttempt(source string, at time.Time) error {
	_, err := s.db.Exec(`INSERT INTO peer_node_fetches (source, attempted_at) VALUES (?, ?)
		ON CONFLICT(source) DO UPDATE SET attempted_at = excluded.attempted_at`, source, at.UTC().Format(time.RFC3339))
	return err
}

// PeerFetchAttemptedAt returns when the pending (unfinished or failed)
// sweep of source started, and false when none is pending.
func (s *Store) PeerFetchAttemptedAt(source string) (time.Time, bool, error) {
	return s.peerTime(`SELECT MAX(attempted_at) FROM peer_node_fetches WHERE source = ?`, source)
}

// PeerNodesFetchedAt returns when source's stored set was fetched, and
// false when it has none.
func (s *Store) PeerNodesFetchedAt(source string) (time.Time, bool, error) {
	return s.peerTime(`SELECT MAX(fetched_at) FROM peer_nodes WHERE source = ?`, source)
}

func (s *Store) peerTime(query, source string) (time.Time, bool, error) {
	var at sql.NullString
	if err := s.db.QueryRow(query, source).Scan(&at); err != nil {
		return time.Time{}, false, err
	}
	if !at.Valid || at.String == "" {
		return time.Time{}, false, nil
	}
	t, err := time.Parse(time.RFC3339, at.String)
	if err != nil {
		return time.Time{}, false, fmt.Errorf("peer time %q: %w", at.String, err)
	}
	return t, true, nil
}

// ── Wiring ─────────────────────────────────────────────────────────────

// startPeerNodeFetcher removes the rows of sources no longer configured
// and, when any source is configured, starts the background sweeps: the
// first check after peerStartDelay plus jitter, then every peerCheckEvery.
// With no source it starts nothing and makes no request. stop is always
// safe to call.
func startPeerNodeFetcher(cfg *Config, store *Store) (stop func(), started bool) {
	sources := cfg.PeerNodeSources()
	if n, err := store.DeletePeerNodesNotIn(peerSourceNames(sources)); err != nil {
		log.Printf("[peer-nodes] removing rows of unconfigured sources: %v", err)
	} else if n > 0 {
		log.Printf("[peer-nodes] removed %d rows of sources no longer configured", n)
	}
	if len(sources) == 0 {
		return func() {}, false
	}
	f := newPeerNodeFetcher(store, peerFetcherOptions{})
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		wait := peerStartDelay + f.jitter(peerStartJitter)
		for {
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
			}
			f.RunDue(ctx, sources)
			wait = peerCheckEvery
		}
	}()
	log.Printf("[peer-nodes] fetching node lists from %d peer source(s) every %v (+ up to %v jitter)",
		len(sources), peerFetchInterval, peerFetchJitter)
	return func() { cancel(); wg.Wait() }, true
}

func peerSourceNames(sources []PeerNodeSource) []string {
	names := make([]string, len(sources))
	for i, s := range sources {
		names[i] = s.Name
	}
	return names
}
