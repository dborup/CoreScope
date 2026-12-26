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
	"time"

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/cardkit"
	"github.com/meshcore-analyzer/dhm"
)

const (
	digestPNGPath      = "/api/analytics/network-digest/card.png"
	digestCardEntries  = 64
	digestCardMaxBytes = 96 << 10
	digestCardTTL      = 10 * time.Minute
	// Cached bytes are for in-process reuse only. A new request must recheck
	// the visibility of the displayed repeater, even on an old image URL.
	digestCardNoStore = "no-cache, no-store, must-revalidate"
)

type digestCards struct {
	palette   areacard.Palette
	paletteFP string
	site      string // configured public host, never the request Host
	names     bool   // existing map.dhm.profile.card.names operator setting
	cache     *dhm.Cache[string]
	prepare   dhm.Flight[digestCardInput]
	flight    dhm.Flight[[]byte]
	admit     *dhm.Admission
	limiter   *ipRateLimiter
	now       func() time.Time
}

func (s *Server) initDigestCards() {
	set := s.cardSettingsFor()
	c := &digestCards{names: set.card.names, cache: dhm.NewCache[string](digestCardEntries, digestCardEntries*digestCardMaxBytes, digestCardTTL), now: time.Now}
	c.limiter, c.admit = s.sharedCardBudget(set)
	c.palette, c.paletteFP = s.areaCardPalette(set.card, "digest card")
	s.digestCards = c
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
			in.Busiest = "Busiest repeater"
			if name := ogClip(r.Name, 48); showNames && name != "" {
				in.Busiest += ": " + name
			}
			in.PassedOn = cardkit.FmtCount(r.PassedOn) + " passed on" + window
		}
	}
	return in
}

func (s *Server) digestShareInput(ctx context.Context, g sharedDigest) (digestCardInput, error) {
	c := s.digestCards
	q := url.Values{}
	if g.param != "" {
		q.Set(g.param, g.code)
	}
	// Bound the DB/membership work too, not just the render. Coalesce only
	// concurrent builds, not results from an earlier request. The API's
	// two capped feeds and the immutable DAGI pass do the actual work.
	in, _, err := c.prepare.DoAdmitted(ctx, g.key, 3*time.Second, c.admit, func(ctx context.Context) (digestCardInput, error) {
		sc, err := s.networkDigestScope(q)
		if err != nil {
			return digestCardInput{}, errDigestCardScope
		}
		now := c.now().UTC()
		dur, _ := parseWindowDuration(digestDefaultWindow)
		d, err := s.buildNetworkDigest(ctx, now, digestDefaultWindow, dur, digestDefaultOrigin, sc)
		if err != nil {
			return digestCardInput{}, err
		}
		return digestCardProjection(d, now, c.names), nil
	})
	return in, err
}

func (c *digestCards) fingerprint(in digestCardInput) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "1781.1|%q|%q|%q|%q|%q|%q|%q", c.paletteFP, c.site, in.Title, in.Date, in.Busiest, in.PassedOn, in.Counts))
	return hex.EncodeToString(sum[:])[:12]
}

func (s *Server) handleShareDigest(doc *indexDoc, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", digestCardNoStore)
	g, ok := parseSharedDigest(r.URL.Query())
	if !ok || s.digestCards == nil || s.db == nil {
		doc.serveSite(w, r, http.StatusOK)
		return
	}
	in, err := s.digestShareInput(r.Context(), g)
	if err != nil {
		doc.serveSite(w, r, http.StatusOK)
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
	q.Set("v", s.digestCards.fingerprint(in))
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
	in, err := s.digestShareInput(r.Context(), g)
	if err != nil {
		writeDigestCardError(w, r, err)
		return
	}
	key := g.key + "|" + c.fingerprint(in) // never fetch cached bytes by request v
	if b, ok := c.cache.Get(key, c.now()); ok {
		writeCardAs(w, b, "hit", digestCardNoStore)
		return
	}
	if ok, retry := c.limiter.allow(r); !ok {
		markCardRefused(w)
		writeRateLimited(w, retry)
		return
	}
	b, _, err := c.flight.DoAdmitted(r.Context(), key, 0, c.admit, func(context.Context) ([]byte, error) {
		if b, ok := c.cache.Get(key, c.now()); ok {
			return b, nil
		}
		out, err := renderDigestCard(in, c.palette, c.site)
		if err == nil {
			c.cache.Put(key, out, c.now())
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
	switch {
	case r.Context().Err() != nil:
	case errors.Is(err, errDigestCardScope):
		refuseCard(w, http.StatusNotFound, "not found")
	case isTerrainBusy(err):
		setRetryAfter(w, terrainBusyRetry)
		refuseCard(w, http.StatusServiceUnavailable, "card renders busy")
	default:
		refuseCard(w, http.StatusInternalServerError, "internal error")
	}
}
