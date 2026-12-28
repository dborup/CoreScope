package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/cardkit"
	"github.com/meshcore-analyzer/dhm"
)

const (
	digestPNGPath = "/api/analytics/network-digest/card.png"
	// digestCardEntries bounds the per-scope cache: one entry per scope
	// (N1), and there are about 120 valid scopes (kommuner, landsdele,
	// regions and dk).
	digestCardEntries  = 128
	digestCardMaxBytes = 96 << 10
	// digestCardPNGBytes bounds the cached images together: 64 full-size
	// cards. The oldest images go first; their digests stay.
	digestCardPNGBytes = 64 * digestCardMaxBytes
	digestCardTTL      = 10 * time.Minute
	// digestSourceTTL is how long one scope's digest is reused (F3). Each
	// reuse first drops the identities hidden since it was built
	// (digestCardVisible), so only newly visible ones wait for the rebuild.
	digestSourceTTL = 60 * time.Second
	// Cached bytes are for in-process reuse only. A new request must recheck
	// the visibility of the displayed repeater, even on an old image URL.
	digestCardNoStore = "no-cache, no-store, must-revalidate"
)

type digestCards struct {
	look      cardSettings // map.dhm.profile.card, published as share.card
	palette   areacard.Palette
	paletteFP string
	site      string // configured public host, never the request Host
	names     bool   // existing map.dhm.profile.card.names operator setting
	prepare   dhm.Flight[digestCardBuilt]
	flight    dhm.Flight[[]byte]
	// admit is the digest's share of the render slots every share card
	// uses (digestCardSlots): never all of them, so a flood of digest
	// links cannot answer node, packet, area or growth cards with 503.
	admit   *dhm.Admission
	limiter *ipRateLimiter
	now     func() time.Time

	mu      sync.Mutex
	entries map[string]*digestCardEntry // by sharedDigest.key
}

// digestCardEntry is one scope's cached digest and image (N1: one entry
// per scope, so a newer image replaces the older one).
type digestCardEntry struct {
	src   *NetworkDigest // the card's part of the digest, as built
	srcAt time.Time      // when it was built: the card's date
	fp    string         // fingerprint of what png shows
	png   []byte
	pngAt time.Time
}

// digestCardBuilt is one build of a scope's digest for the card.
type digestCardBuilt struct {
	d  *NetworkDigest
	at time.Time
}

// initDigestCards sets s.digestCards from the config: nil unless
// share.digest.enabled, as the other share cards. The per-IP limiter and
// the render slots are the other cards' (sharedCardBudget).
func (s *Server) initDigestCards() {
	s.digestCards = nil
	if s.cfg == nil || !s.cfg.Share.Digest.Enabled {
		return
	}
	set := s.cardSettingsFor()
	c := &digestCards{look: set.card, names: set.card.names, entries: map[string]*digestCardEntry{}, now: time.Now}
	var shared *dhm.Admission
	c.limiter, shared = s.sharedCardBudget(set)
	c.admit = digestCardSlots(shared)
	c.palette, c.paletteFP = s.areaCardPalette(set.card, "digest card")
	s.digestCards = c
}

// digestCardSlots is the digest's share of the shared render slots: half
// of them, at least one. With two or more slots the other cards always
// keep at least one. A server with a single slot (one CPU) has nothing to
// spare, and every card waits its turn for that slot.
func digestCardSlots(shared *dhm.Admission) *dhm.Admission {
	return shared.Share(shared.Cap() / 2)
}

// source is the scope's digest while under digestSourceTTL old.
func (c *digestCards) source(key string, now time.Time) (*NetworkDigest, time.Time, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.entries[key]
	if e == nil || e.src == nil || now.Sub(e.srcAt) >= digestSourceTTL || now.Before(e.srcAt) {
		return nil, time.Time{}, false
	}
	return e.src, e.srcAt, true
}

// png is the scope's image if it still shows fp and is under
// digestCardTTL old. The key is the scope, never the request's v.
func (c *digestCards) png(key, fp string, now time.Time) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.entries[key]
	if e == nil || e.png == nil || e.fp != fp || now.Sub(e.pngAt) >= digestCardTTL {
		return nil, false
	}
	return e.png, true
}

// entry is key's entry, made room for when new. Call with c.mu held.
func (c *digestCards) entry(key string) *digestCardEntry {
	if e := c.entries[key]; e != nil {
		return e
	}
	if len(c.entries) >= digestCardEntries {
		var oldest string
		var at time.Time
		for k, e := range c.entries {
			last := e.srcAt
			if e.pngAt.After(last) {
				last = e.pngAt
			}
			if oldest == "" || last.Before(at) {
				oldest, at = k, last
			}
		}
		delete(c.entries, oldest)
	}
	e := &digestCardEntry{}
	c.entries[key] = e
	return e
}

func (c *digestCards) putSource(key string, d *NetworkDigest, at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.entry(key)
	e.src, e.srcAt = d, at
}

// putPNG replaces the scope's image, then drops the oldest other images
// until all of them fit digestCardPNGBytes.
func (c *digestCards) putPNG(key, fp string, b []byte, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.entry(key)
	e.fp, e.png, e.pngAt = fp, b, now
	for {
		total := 0
		var oldest *digestCardEntry
		for _, o := range c.entries {
			total += len(o.png)
			if o.png != nil && o != e && (oldest == nil || o.pngAt.Before(oldest.pngAt)) {
				oldest = o
			}
		}
		if total <= digestCardPNGBytes || oldest == nil {
			return
		}
		oldest.fp, oldest.png = "", nil
	}
}

// Validate the finite grammar before looking up membership or preparing
// data. Use the same layers and code format as the DAGI map share links;
// `region` here identifies a DAGI area, not an IATA observer region.
type sharedDigest struct {
	key, param, code string
}

func parseSharedDigest(q url.Values) (sharedDigest, bool) {
	for k, vs := range q {
		if isShareTrackingParam(k) {
			continue
		}
		if len(vs) != 1 || (k != "digest" && (k != "v" || len(vs[0]) > 64)) {
			return sharedDigest{}, false
		}
	}
	key := q.Get("digest")
	if key == "dk" {
		return sharedDigest{key: key}, true
	}
	layer, code, ok := strings.Cut(key, ":")
	if !ok || !isAreaCode(code) {
		return sharedDigest{}, false
	}
	param := layer
	switch layer {
	case "kommune", "landsdel":
	case "region":
		param = "dkregion"
	default:
		return sharedDigest{}, false
	}
	return sharedDigest{key, param, code}, true
}

var errDigestCardScope = errors.New("digest share scope not found")

// digestCardInput is the public projection of the API answer. These exact
// strings feed the OG tags, the image, its alt text and its cache identity.
// No selection or ranking is recomputed by the renderer.
type digestCardInput struct {
	Title, Date, Busiest, PassedOn string
	Counts                         [3]string
}

func digestCardCount(n int, capped bool, label string) string {
	lead := ""
	if capped {
		lead = "at least "
	}
	return lead + cardkit.FmtCount(n) + " " + label
}

func digestCardProjection(d *NetworkDigest, now time.Time, showNames bool) digestCardInput {
	name := "Whole network"
	if d.Scope != nil {
		name = d.Scope.Name
	}
	in := digestCardInput{Title: name + ": the last 7 days", Date: "Made " + now.Format("2 Jan 2006") + " (UTC)"}
	quiet := d.GoneQuiet
	if !d.NewNodesCapped && !d.ChangesCapped && d.NewNodes == 0 && d.Resurrections == 0 &&
		(quiet == nil || (quiet.Repeaters == 0 && !quiet.InactiveCapped)) {
		in.Counts[0] = "No new nodes or returns to report."
		if quiet != nil {
			in.Counts[0] = "No new nodes, returns or newly quiet repeaters."
		}
	} else {
		newLabel := "new nodes"
		if d.NewNodes == 1 {
			newLabel = "new node"
		}
		in.Counts[0] = digestCardCount(d.NewNodes, d.NewNodesCapped, newLabel)
		in.Counts[1] = digestCardCount(d.Resurrections, d.ChangesCapped, "back on the air")
		if quiet != nil {
			quietLabel := "repeaters went quiet"
			if quiet.Repeaters == 1 {
				quietLabel = "repeater went quiet"
			}
			in.Counts[2] = digestCardCount(quiet.Repeaters, quiet.InactiveCapped, quietLabel)
		}
	}
	if b := d.BusiestRepeaters; b != nil && !b.Pending && len(b.Repeaters) > 0 {
		r := b.Repeaters[0]
		// The page ranks by PassedOn, not Relayed. Don't introduce an
		// identity fallback involving a key into a social preview.
		if r.PassedOn > 0 {
			window := " in 24 h"
			if b.PartialWindow {
				window = " in less than 24 h of data"
			}
			// The page's words (#1829): "Repeaters by packets passed on".
			// "Busiest" is the Key relay badge, which has hysteresis.
			if name := ogClip(r.Name, 48); showNames && name != "" {
				in.Busiest = "Most passed on: " + name
				in.PassedOn = cardkit.FmtCount(r.PassedOn) + " passed on" + window
			} else {
				in.Busiest = "Repeaters by packets passed on"
				in.PassedOn = "Most passed on: " + cardkit.FmtCount(r.PassedOn) + window
			}
		}
	}
	return in
}

// errDigestRateLimited: this request would have to build a digest or
// draw a card, and the client's per-IP budget is spent.
type errDigestRateLimited struct{ retry time.Duration }

func (e errDigestRateLimited) Error() string { return "digest share rate limited" }

// charge charges r to the per-client budget at most once (F3), on the
// first step that has to build a digest or draw a card; charged records
// that it did, for a refund when the work is refused as busy.
func (c *digestCards) charge(r *http.Request, charged *bool) func() error {
	return func() error {
		if *charged {
			return nil
		}
		if ok, retry := c.limiter.allow(r); !ok {
			return errDigestRateLimited{retry}
		}
		*charged = true
		return nil
	}
}

// digestShareInput is the card for g. A digest of the scope under
// digestSourceTTL old is reused once the identities hidden since are taken
// out; anything else builds it, charged to the client and in the digest's
// share of the render slots. Concurrent builds of a scope are one build.
func (s *Server) digestShareInput(ctx context.Context, g sharedDigest, charge func() error) (digestCardInput, error) {
	c := s.digestCards
	if d, at, ok := c.source(g.key, c.now()); ok {
		v, err := s.digestCardVisible(ctx, d)
		if err != nil {
			return digestCardInput{}, err
		}
		return digestCardProjection(v, at, c.names), nil
	}
	if err := charge(); err != nil {
		return digestCardInput{}, err
	}
	q := url.Values{}
	if g.param != "" {
		q.Set(g.param, g.code)
	}
	built, _, err := c.prepare.DoAdmitted(ctx, g.key, 3*time.Second, c.admit, func(ctx context.Context) (digestCardBuilt, error) {
		sc, err := s.networkDigestScope(q)
		if err != nil {
			return digestCardBuilt{}, errDigestCardScope
		}
		now := c.now().UTC()
		dur, _ := parseWindowDuration(digestDefaultWindow)
		d, err := s.buildNetworkDigest(ctx, now, digestDefaultWindow, dur, digestDefaultOrigin, sc)
		if err != nil {
			return digestCardBuilt{}, err
		}
		src := digestCardSource(d)
		c.putSource(g.key, src, now)
		return digestCardBuilt{src, now}, nil
	})
	if err != nil {
		return digestCardInput{}, err
	}
	return digestCardProjection(built.d, built.at, c.names), nil
}

// digestCardSource is the part of d the card reads, to keep for reuse:
// the counts and the keys behind them, the scope and the busiest list.
func digestCardSource(d *NetworkDigest) *NetworkDigest {
	src := &NetworkDigest{NewNodes: d.NewNodes, NewNodesCapped: d.NewNodesCapped, Resurrections: d.Resurrections,
		ChangesCapped: d.ChangesCapped, Scope: d.Scope, newKeys: d.newKeys, backKeys: d.backKeys}
	if q := d.GoneQuiet; q != nil {
		src.GoneQuiet = &DigestGoneQuiet{Repeaters: q.Repeaters, InactiveCapped: q.InactiveCapped, repeaterKeys: q.repeaterKeys}
	}
	if b := d.BusiestRepeaters; b != nil {
		src.BusiestRepeaters = &DigestBusiest{PartialWindow: b.PartialWindow, Pending: b.Pending, Repeaters: b.Repeaters}
	}
	return src
}

// digestCardVisible is d (a digestCardSource) without the identities hidden
// since it was built: blacklisted, or named with a hidden prefix now, in
// the node list or inactive_nodes (one bulk lookup, only while hidden
// prefixes are set). They leave the counts and the busiest list, which is
// not re-ranked, as the page does. d itself is not changed.
func (s *Server) digestCardVisible(ctx context.Context, d *NetworkDigest) (*NetworkDigest, error) {
	keys := append(append([]string{}, d.newKeys...), d.backKeys...)
	if q := d.GoneQuiet; q != nil {
		keys = append(keys, q.repeaterKeys...)
	}
	if b := d.BusiestRepeaters; b != nil {
		for _, r := range b.Repeaters {
			keys = append(keys, r.PublicKey)
		}
	}
	lookup := hiddenNamesSQL
	if len(keys) >= digestPrefixFirstAt {
		lookup = hiddenNamesPrefixFirstSQL
	}
	var names map[string][]string
	if len(keys) > 0 {
		var err error
		if names, err = s.lookupHiddenIdentityNamesWith(ctx, keys, lookup); err != nil {
			return nil, err
		}
	}
	hidden := func(pk string) bool { return identityHidden(s.cfg, pk, names[strings.ToLower(pk)]...) }
	gone := func(pks []string) (n int) {
		for _, pk := range pks {
			if hidden(pk) {
				n++
			}
		}
		return n
	}
	v := *d
	v.NewNodes -= gone(d.newKeys)
	v.Resurrections -= gone(d.backKeys)
	if q := d.GoneQuiet; q != nil {
		vq := *q
		vq.Repeaters -= gone(q.repeaterKeys)
		v.GoneQuiet = &vq
	}
	if b := d.BusiestRepeaters; b != nil {
		vb := *b
		vb.Repeaters = make([]DagiAreaRepeater, 0, len(b.Repeaters))
		for _, r := range b.Repeaters {
			if !hidden(r.PublicKey) && !identityHidden(s.cfg, r.PublicKey, r.Name) {
				vb.Repeaters = append(vb.Repeaters, r)
			}
		}
		v.BusiestRepeaters = &vb
	}
	return &v, nil
}

func (c *digestCards) fingerprint(in digestCardInput) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "1781.1|%q|%q|%q|%q|%q|%q|%q", c.paletteFP, c.site, in.Title, in.Date, in.Busiest, in.PassedOn, in.Counts))
	return hex.EncodeToString(sum[:])[:12]
}

func (s *Server) handleShareDigest(doc *indexDoc, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", digestCardNoStore)
	g, ok := parseSharedDigest(r.URL.Query())
	c := s.digestCards
	if !ok || c == nil || s.db == nil {
		doc.serveSite(w, r, http.StatusOK)
		return
	}
	charged := false
	in, err := s.digestShareInput(r.Context(), g, c.charge(r, &charged))
	if err != nil {
		// The site's own page either way, so a browser still moves on to
		// the Digest; a crawler is told to come back.
		var limited errDigestRateLimited
		switch {
		case errors.As(err, &limited):
			setRetryAfter(w, limited.retry)
			doc.serveSite(w, r, http.StatusTooManyRequests)
		case isTerrainBusy(err):
			if charged {
				c.limiter.refund(r)
			}
			setRetryAfter(w, terrainBusyRetry)
			doc.serveSite(w, r, http.StatusServiceUnavailable)
		default:
			doc.serveSite(w, r, http.StatusOK)
		}
		return
	}
	q := url.Values{"digest": {g.key}}
	parts := []string{in.Date}
	for _, line := range in.Counts {
		if line != "" {
			parts = append(parts, line)
		}
	}
	if in.Busiest != "" {
		parts = append(parts, in.Busiest+" ("+in.PassedOn+")")
	}
	pg := ogPage{Title: in.Title, Path: sharePath + "?" + q.Encode(),
		Description: joinWithin("", parts, " · ", ogDescriptionMaxRunes),
		ImageAlt:    joinWithin(in.Title+". ", parts, ". ", ogImageAltMaxRunes)}
	q.Set("v", c.fingerprint(in))
	pg.Image = digestPNGPath + "?" + q.Encode()
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Write(doc.og.renderProfile(doc.profile, r, pg))
}

func (s *Server) handleDigestCard(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", digestCardNoStore)
	c := s.digestCards
	g, ok := parseSharedDigest(r.URL.Query())
	if c == nil || s.db == nil || !ok {
		refuseCard(w, http.StatusNotFound, "not found")
		return
	}
	charged := false
	charge := c.charge(r, &charged)
	in, err := s.digestShareInput(r.Context(), g, charge)
	if err != nil {
		if charged && isTerrainBusy(err) {
			c.limiter.refund(r)
		}
		writeDigestCardError(w, r, err)
		return
	}
	fp := c.fingerprint(in) // never fetch cached bytes by request v
	if b, ok := c.png(g.key, fp, c.now()); ok {
		writeCardAs(w, b, "hit", digestCardNoStore)
		return
	}
	if err := charge(); err != nil {
		writeDigestCardError(w, r, err)
		return
	}
	b, _, err := c.flight.DoAdmitted(r.Context(), g.key+"|"+fp, 0, c.admit, func(context.Context) ([]byte, error) {
		if b, ok := c.png(g.key, fp, c.now()); ok {
			return b, nil
		}
		out, err := renderDigestCard(in, c.palette, c.site)
		if err == nil {
			c.putPNG(g.key, fp, out, c.now())
		}
		return out, err
	})
	if err != nil {
		if isTerrainBusy(err) {
			c.limiter.refund(r)
		}
		writeDigestCardError(w, r, err)
		return
	}
	writeCardAs(w, b, "miss", digestCardNoStore)
}

func writeDigestCardError(w http.ResponseWriter, r *http.Request, err error) {
	var limited errDigestRateLimited
	switch {
	case r.Context().Err() != nil:
	case errors.As(err, &limited):
		markCardRefused(w)
		writeRateLimited(w, limited.retry)
	case errors.Is(err, errDigestCardScope):
		refuseCard(w, http.StatusNotFound, "not found")
	case isTerrainBusy(err):
		setRetryAfter(w, terrainBusyRetry)
		refuseCard(w, http.StatusServiceUnavailable, "card renders busy")
	default:
		refuseCard(w, http.StatusInternalServerError, "internal error")
	}
}
