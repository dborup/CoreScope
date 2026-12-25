package main

// #1389 M1 — the hidden trial log of likely power cuts: the detector.
//
// When the mains power goes out in part of a town, the repeaters there that
// run on mains alone go silent at about the same time, while their
// neighbours on battery or solar keep being heard. For six weeks the
// ingestor logs groups of repeaters that look like that, only an admin sees
// them (GET /api/admin/silence-groups on the server), and the owner scores
// each entry as a real cut or a false alarm against the grid companies'
// outage pages. Whether anything ever becomes public is decided after the
// trial. The plan and the owner's decisions are on #1389.
//
// Why here and not in the server, as the plan had it: the log must survive a
// restart, and only the ingestor writes the database (#1283). Running the
// detector next to the writer keeps one process owning the whole log.
//
// The signal: nodes.last_seen, which this process writes from adverts and
// from relay hops with a unique prefix (touchRelayNodesLocked, debounced to
// one write per node per 5 min). A minute ticker reads the rows whose
// last_seen changed in the last ten minutes (an indexed range scan of
// idx_nodes_last_seen; rows read twice are harmless) — never anything per
// packet.
//
// The rule (#1389 §3–4, the traffic-aware rule):
//   - per repeater with a real position (hidden identities and every other
//     role are left out) the detector keeps its last-heard time and a ring
//     of its last 16 gaps between two last-heard updates;
//   - its normal gap is the nearest-rank 90th percentile of the ring, once
//     the ring holds 8 gaps. It is a sensor when that is at most
//     maxNormalGapMinutes: the plan picked sensors by 240 relays a day, which
//     the ingestor cannot count without work per packet, while the gap ring
//     measures the same thing, the real per-repeater rate the plan's caveat
//     asked for. A repeater silent longer than maxSilenceHours is no sensor;
//   - a sensor is overdue when its silence is longer than
//     max(minSilenceMinutes, gapFactor × normal gap);
//   - national guard: when more than nationalGuardPct of all sensors are
//     overdue at once (ingestor, broker or observer trouble), no group opens
//     and one network-wide entry is logged until it clears;
//   - grouping: overdue sensors in order of last heard; each one not yet in
//     a group is a seed, and the overdue sensors within radiusKm of it whose
//     last heard lies within windowMinutes after its own join it (a grid of
//     radiusKm cells, never a pairwise scan). Members closer than siteMeters
//     are one site. A group needs minRepeaters members from minSites sites;
//   - a group that meets the rule is held back for windowMinutes before it
//     is logged (review F2, F3). Repeaters are heard on their own phases, so
//     the members of one event go overdue over several minutes, and so do
//     all repeaters when a broker or the ingestor stops. While it is
//     pending, the overdue sensors that would have joined its seed join it;
//     a member heard again leaves it; and when the national guard trips, it
//     is dropped unlogged. When the window is over it is logged with all its
//     members if it still meets the rule, and otherwise dropped;
//   - the sensors within radiusKm of a member that are not overdue are the
//     ones still heard, the control;
//   - an entry ends when one member is heard again, when the guard clears
//     (sensors heard again), or after maxSilenceHours. A silence logged once
//     is never logged again: the rest of an ended group, and the sensors
//     still silent when the guard clears, open no group until they are
//     heard and go silent anew;
//   - warm-up: no entry opens for warmupMinutes after start (the rings fill
//     first). An entry still open when the ingestor stops is ended as
//     "restart" at the next start (silence_trial_store.go).
//
// The log carries what the six-week scoring needs: when (since, opened,
// ended), where (each node's position, which the server turns into
// postnummer and kommune with its own DAGI index when an admin reads the
// log), the silent repeaters with the observers that last heard each one
// (for M2, review F4), the sensors nearby that were still heard, and a
// verdict (real cut, false alarm). Power classes are never part of it
// (owner decision, #1389), and it stays separate from #1037.
//
// Cost per tick (TestSilenceDetectorBenchmark1389 measures it on 2,000
// repeaters): O(changed rows) to update the rings, O(sensors) to mark the
// overdue ones and fill the grid, and O(overdue × neighbours) to group;
// every buffer is reused, so a quiet tick allocates nothing per sensor.
// Memory is about 200 bytes per watched repeater, bounded by maxSensors.
//
// Config (silenceGroups, off by default; for the customizer later, AGENTS.md
// rule 8): see internal/channelregistry/silencetrial.Settings.

import (
	"math"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/channelregistry/silencetrial"
)

const (
	// silenceGapRing is how many gaps a repeater's ring holds.
	silenceGapRing = 16
	// silenceMinGaps is how many gaps a ring needs before its normal gap
	// means anything.
	silenceMinGaps = 8
	// silenceFutureTolerance: a last_seen further ahead of the clock than
	// this is clock skew and is ignored.
	silenceFutureTolerance = 5 * time.Minute
	// silenceMaxSensors bounds the repeater map; the most recently heard
	// are kept.
	silenceMaxSensors = 50000
	// silenceMaxHeard bounds the still-heard nodes listed per entry; the
	// count is always the full one.
	silenceMaxHeard = 50
	// silenceMaxMembers bounds the members listed per entry.
	silenceMaxMembers = 200
)

// silenceNodeRow is one row of the nodes.last_seen delta.
type silenceNodeRow struct {
	PubKey, Name, Role string
	Lat, Lon           float64
	HasPos             bool
	LastSeen           string
}

// silenceSensor is one watched repeater.
type silenceSensor struct {
	pubkey, name string
	lat, lon     float64
	last         int64 // unix ms of the last heard
	gaps         [silenceGapRing]uint32
	n, pos       uint8
	normalGap    uint32 // seconds; valid once n >= silenceMinGaps
	// consumed is the last-heard time whose silence an entry already
	// logged; the sensor joins no new group until it is heard again.
	consumed int64
	group    *silenceEntry   // the open group it is in, nil for none
	pending  *silencePending // the pending group it is in, nil for none
	// scratch of one evaluation
	overdue bool
	cx, cy  int32
}

// pushGap records one gap (seconds) and refreshes the normal gap.
func (s *silenceSensor) pushGap(g uint32) {
	s.gaps[s.pos] = g
	s.pos = (s.pos + 1) % silenceGapRing
	if s.n < silenceGapRing {
		s.n++
	}
	var sorted [silenceGapRing]uint32
	k := int(s.n)
	copy(sorted[:k], s.gaps[:k])
	for i := 1; i < k; i++ { // insertion sort of at most 16
		for j := i; j > 0 && sorted[j] < sorted[j-1]; j-- {
			sorted[j], sorted[j-1] = sorted[j-1], sorted[j]
		}
	}
	rank := (9*k + 9) / 10 // ceil(0.9 k), nearest rank
	s.normalGap = sorted[rank-1]
}

// silenceEntryNode is one node of an entry: a silent member or a sensor
// still heard nearby.
type silenceEntryNode struct {
	PubKey       string
	Name         string
	Lat, Lon     float64
	LastHeard    time.Time
	NormalGapSec int
	// HeardBy is, for a silent member, the observers that last heard it
	// (review F4, silence_heard_by.go), so M2 can tell an observer outage
	// from a cut afterwards; at most silenceHeardByMax, newest first.
	HeardBy []silenceObserverSeen
}

// silenceEntry is one entry of the trial log.
type silenceEntry struct {
	ID         int64 // the database row, set by the writer
	Kind       string
	OpenedAt   time.Time
	Since      time.Time // the earliest member's last heard; the tick for network-wide
	Repeaters  int       // members, or overdue sensors for network-wide
	Sites      int
	StillHeard int
	SpreadSec  int
	Members    []silenceEntryNode
	Heard      []silenceEntryNode
	// Explanation is what else could explain the entry (M2,
	// silence_explain.go), set by the runner before it is written; nil
	// when it could not be worked out.
	Explanation *silencetrial.Explanation
	members     []*silenceSensor
}

// silencePending is a group that meets the rule but is not logged yet: it
// is held back until due (unix ms), windowMinutes after it first met it.
type silencePending struct {
	seed    *silenceSensor
	from    int64 // the seed's last-heard time when the group formed
	members []*silenceSensor
	due     int64
}

// silenceEnd is an entry that ended in a tick.
type silenceEnd struct {
	Entry  *silenceEntry
	At     time.Time
	Reason string
}

// silenceStatus is what the detector saw in its last tick.
type silenceStatus struct {
	Sensors, Overdue       int
	NetworkWide, WarmingUp bool
}

// silenceTick is everything one tick changed.
type silenceTick struct {
	Opened []*silenceEntry
	Ended  []silenceEnd
	Status silenceStatus
}

type silenceCell struct{ x, y int32 }

// silenceDetector is the in-memory state. It is driven by one goroutine
// (the runner) and needs no lock.
type silenceDetector struct {
	set        silencetrial.Settings
	vis        ownertrend.Visibility
	started    time.Time
	maxSensors int
	sensors    map[string]*silenceSensor
	open       []*silenceEntry   // open groups
	pending    []*silencePending // groups held back before they are logged
	wide       *silenceEntry     // the open network-wide entry, nil for none
	// heardBy looks up the observers that last heard a node; nil when
	// nothing is known (the runner sets the Store's list).
	heardBy func(pubkey string) []silenceObserverSeen

	// reused buffers
	watched []*silenceSensor
	overdue []*silenceSensor
	grid    map[silenceCell][]*silenceSensor
	cand    []*silenceSensor
}

func newSilenceDetector(set silencetrial.Settings, vis ownertrend.Visibility, start time.Time) *silenceDetector {
	return &silenceDetector{set: set, vis: vis, started: start, maxSensors: silenceMaxSensors,
		sensors: make(map[string]*silenceSensor), grid: make(map[silenceCell][]*silenceSensor)}
}

// parseSilenceSeen reads nodes.last_seen in both formats it holds: RFC3339
// (what the ingestor writes) and SQLite's "2006-01-02 15:04:05" of older rows.
func parseSilenceSeen(s string) (time.Time, bool) {
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, true
	}
	if t, err := time.Parse("2006-01-02 15:04:05", s); err == nil {
		return t.UTC(), true
	}
	return time.Time{}, false
}

// silenceValidPosition: an advertised position, never the (0,0) sentinel.
func silenceValidPosition(lat, lon float64) bool {
	if math.IsNaN(lat) || math.IsNaN(lon) || math.IsInf(lat, 0) || math.IsInf(lon, 0) {
		return false
	}
	if lat == 0 && lon == 0 {
		return false
	}
	return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
}

// tick applies one delta and evaluates the sensors at now.
func (d *silenceDetector) tick(rows []silenceNodeRow, now time.Time) silenceTick {
	var res silenceTick
	d.apply(rows, now, &res)
	d.evict()
	d.evaluate(now, &res)
	return res
}

// apply records the rows: new last-heard times, gaps, and the groups a
// member heard again ends.
func (d *silenceDetector) apply(rows []silenceNodeRow, now time.Time, res *silenceTick) {
	limit := now.Add(silenceFutureTolerance)
	for i := range rows {
		r := &rows[i]
		if ownertrend.NormalizeRole(r.Role) != "repeater" || !r.HasPos || !silenceValidPosition(r.Lat, r.Lon) ||
			d.vis.Hidden(r.PubKey, r.Name) {
			if s, ok := d.sensors[r.PubKey]; ok && s.group == nil && s.pending == nil {
				delete(d.sensors, r.PubKey) // hidden, moved off the map or no longer a repeater
			}
			continue
		}
		t, ok := parseSilenceSeen(r.LastSeen)
		if !ok || t.After(limit) {
			continue
		}
		ms := t.UnixMilli()
		s, ok := d.sensors[r.PubKey]
		if !ok {
			s = &silenceSensor{pubkey: r.PubKey, last: ms}
			d.sensors[r.PubKey] = s
		}
		s.name, s.lat, s.lon = r.Name, r.Lat, r.Lon
		if ms <= s.last {
			continue
		}
		gap := (ms - s.last) / 1000
		if gap > math.MaxUint32 {
			gap = math.MaxUint32
		}
		s.pushGap(uint32(gap))
		s.last = ms
		if g := s.group; g != nil {
			d.endGroup(g, time.UnixMilli(ms).UTC(), silencetrial.EndHeardAgain, res)
		}
		if p := s.pending; p != nil {
			p.leave(s)
		}
	}
}

// endGroup ends an open group and frees its members.
func (d *silenceDetector) endGroup(g *silenceEntry, at time.Time, reason string, res *silenceTick) {
	for _, m := range g.members {
		if m.group == g {
			m.group = nil
		}
	}
	for i, o := range d.open {
		if o == g {
			d.open = append(d.open[:i], d.open[i+1:]...)
			break
		}
	}
	res.Ended = append(res.Ended, silenceEnd{Entry: g, At: at, Reason: reason})
}

// leave takes a member heard again out of a pending group.
func (p *silencePending) leave(s *silenceSensor) {
	for i, m := range p.members {
		if m == s {
			p.members = append(p.members[:i], p.members[i+1:]...)
			break
		}
	}
	s.pending = nil
}

// dropPending drops every pending group unlogged and frees its members.
func (d *silenceDetector) dropPending() {
	for _, p := range d.pending {
		for _, m := range p.members {
			m.pending = nil
		}
	}
	d.pending = d.pending[:0]
}

// evict keeps the map at maxSensors, dropping the least recently heard.
// Members of open and pending groups are kept.
func (d *silenceDetector) evict() {
	if len(d.sensors) <= d.maxSensors {
		return
	}
	all := d.watched[:0]
	for _, s := range d.sensors {
		all = append(all, s)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].last > all[j].last })
	for _, s := range all[d.maxSensors:] {
		if s.group == nil && s.pending == nil {
			delete(d.sensors, s.pubkey)
		}
	}
	d.watched = all[:0]
}

// evaluate marks the overdue sensors and opens and ends entries.
func (d *silenceDetector) evaluate(now time.Time, res *silenceTick) {
	nowMs := now.UnixMilli()
	maxSilence := int64(d.set.MaxSilenceHours) * int64(time.Hour/time.Millisecond)
	minSilence := int64(d.set.MinSilenceMinutes) * int64(time.Minute/time.Millisecond)
	maxGap := uint32(d.set.MaxNormalGapMinutes * 60)

	for i := 0; i < len(d.open); {
		g := d.open[i]
		if nowMs-g.Since.UnixMilli() > maxSilence {
			d.endGroup(g, now, silencetrial.EndTimeout, res) // removes d.open[i]
			continue
		}
		i++
	}

	d.watched, d.overdue = d.watched[:0], d.overdue[:0]
	for _, s := range d.sensors {
		s.overdue = false
		if s.n < silenceMinGaps || s.normalGap > maxGap {
			continue
		}
		silent := nowMs - s.last
		if silent > maxSilence {
			continue
		}
		threshold := int64(float64(s.normalGap) * 1000 * d.set.GapFactor)
		if threshold < minSilence {
			threshold = minSilence
		}
		d.watched = append(d.watched, s)
		if silent > threshold {
			s.overdue = true
			d.overdue = append(d.overdue, s)
		}
	}
	res.Status = silenceStatus{Sensors: len(d.watched), Overdue: len(d.overdue)}
	if now.Sub(d.started) < time.Duration(d.set.WarmupMinutes)*time.Minute {
		res.Status.WarmingUp = true
		return
	}

	// National guard. Its entry ends when sensors are heard again, or after
	// maxSilenceHours; never because every sensor aged out of watched.
	wide := len(d.watched) > 0 && len(d.overdue)*100 > d.set.NationalGuardPct*len(d.watched)
	res.Status.NetworkWide = wide
	if d.wide != nil && nowMs-d.wide.Since.UnixMilli() > maxSilence {
		res.Ended = append(res.Ended, silenceEnd{Entry: d.wide, At: now, Reason: silencetrial.EndTimeout})
		d.wide = nil
	}
	switch {
	case wide && d.wide == nil:
		d.wide = &silenceEntry{Kind: silencetrial.KindNetworkWide, OpenedAt: now, Since: now,
			Repeaters: len(d.overdue), StillHeard: len(d.watched) - len(d.overdue)}
		res.Opened = append(res.Opened, d.wide)
	case !wide && d.wide != nil && len(d.watched) > 0:
		res.Ended = append(res.Ended, silenceEnd{Entry: d.wide, At: now, Reason: silencetrial.EndCleared})
		d.wide = nil
	}
	if wide || d.wide != nil {
		// A pending group in a network-wide stop is the start of its
		// ramp, not an area (review F2).
		d.dropPending()
		// The guard logged these silences: when it clears, the sensors
		// not heard back yet must not open groups of the same outage.
		for _, s := range d.overdue {
			s.consumed = s.last
		}
		return
	}
	d.group(now, res)
}

// km is the equirectangular distance in km; plenty at a few km.
func silenceKm(lat1, lon1, lat2, lon2 float64) float64 {
	const kmPerDeg = 111.195
	x := (lon2 - lon1) * math.Cos((lat1+lat2)*math.Pi/360)
	y := lat2 - lat1
	return math.Sqrt(x*x+y*y) * kmPerDeg
}

// group grows the pending groups, logs those that are due, and holds back
// the new groups of this tick's overdue sensors.
func (d *silenceDetector) group(now time.Time, res *silenceTick) {
	if len(d.pending) == 0 && len(d.overdue) < d.set.MinRepeaters {
		return
	}
	// Grid cells of radiusKm, sized at the highest latitude watched so a
	// cell is at least radiusKm wide everywhere: every sensor within
	// radiusKm of another is in its cell or a neighbouring one.
	maxLat := 0.0
	for _, s := range d.watched {
		if a := math.Abs(s.lat); a > maxLat {
			maxLat = a
		}
	}
	if maxLat > 85 {
		maxLat = 85
	}
	r := d.set.RadiusKm
	dy := r / 111.195
	dx := r / (111.195 * math.Cos(maxLat*math.Pi/180))
	for k, v := range d.grid {
		d.grid[k] = v[:0]
	}
	for _, s := range d.watched {
		s.cx, s.cy = int32(math.Floor(s.lon/dx)), int32(math.Floor(s.lat/dy))
		c := silenceCell{s.cx, s.cy}
		d.grid[c] = append(d.grid[c], s)
	}
	// Cells left empty by an earlier tick are dropped, so the grid stays
	// bounded by the cells in use.
	for k, v := range d.grid {
		if len(v) == 0 {
			delete(d.grid, k)
		}
	}

	sort.Slice(d.overdue, func(i, j int) bool {
		a, b := d.overdue[i], d.overdue[j]
		if a.last != b.last {
			return a.last < b.last
		}
		return a.pubkey < b.pubkey
	})
	window := int64(d.set.WindowMinutes) * int64(time.Minute/time.Millisecond)
	free := func(s *silenceSensor) bool {
		return s.overdue && s.group == nil && s.pending == nil && s.consumed != s.last
	}
	joins := func(seed *silenceSensor, from int64, c *silenceSensor) bool {
		return c != seed && free(c) && c.last >= from && c.last-from <= window &&
			silenceKm(seed.lat, seed.lon, c.lat, c.lon) <= r
	}
	// The pending groups first take the sensors that went overdue since:
	// the members of one event join the group it already has. The window
	// counts from p.from: a seed heard again has a newer last, and the rest
	// of its event must still find the group.
	for _, p := range d.pending {
		d.near(p.seed, func(c *silenceSensor) {
			if joins(p.seed, p.from, c) {
				c.pending = p
				p.members = append(p.members, c)
			}
		})
	}
	// Then the due ones are logged, if they still meet the rule.
	nowMs := now.UnixMilli()
	siteKm := float64(d.set.SiteMeters) / 1000
	kept := d.pending[:0]
	for _, p := range d.pending {
		if nowMs < p.due {
			kept = append(kept, p)
			continue
		}
		for _, m := range p.members {
			m.pending = nil
		}
		if len(p.members) < d.set.MinRepeaters {
			continue
		}
		if sites := silenceSites(p.members, siteKm); sites >= d.set.MinSites {
			res.Opened = append(res.Opened, d.openGroup(p.members, sites, now))
		}
	}
	d.pending = kept
	// Then the free sensors seed new groups, held back for the window.
	for _, seed := range d.overdue {
		if !free(seed) {
			continue
		}
		d.cand = append(d.cand[:0], seed)
		d.near(seed, func(c *silenceSensor) {
			if joins(seed, seed.last, c) {
				d.cand = append(d.cand, c)
			}
		})
		if len(d.cand) < d.set.MinRepeaters || silenceSites(d.cand, siteKm) < d.set.MinSites {
			continue
		}
		p := &silencePending{seed: seed, from: seed.last, members: append([]*silenceSensor(nil), d.cand...), due: nowMs + window}
		for _, m := range p.members {
			m.pending = p
		}
		d.pending = append(d.pending, p)
	}
}

// near calls f for every watched sensor in s's cell and its neighbours.
func (d *silenceDetector) near(s *silenceSensor, f func(*silenceSensor)) {
	for x := s.cx - 1; x <= s.cx+1; x++ {
		for y := s.cy - 1; y <= s.cy+1; y++ {
			for _, c := range d.grid[silenceCell{x, y}] {
				f(c)
			}
		}
	}
}

// silenceSites counts the sites of members: a member within km of a site's
// first member is at that site.
func silenceSites(members []*silenceSensor, km float64) int {
	var anchors [silenceMaxMembers]*silenceSensor
	n := 0
	for _, m := range members {
		at := false
		for _, a := range anchors[:n] {
			if silenceKm(a.lat, a.lon, m.lat, m.lon) < km {
				at = true
				break
			}
		}
		if !at && n < len(anchors) {
			anchors[n] = m
			n++
		}
	}
	return n
}

func silenceNode(s *silenceSensor) silenceEntryNode {
	return silenceEntryNode{PubKey: s.pubkey, Name: s.name, Lat: s.lat, Lon: s.lon,
		LastHeard: time.UnixMilli(s.last).UTC(), NormalGapSec: int(s.normalGap)}
}

// openGroup builds an entry of members (sorted by last heard) and claims
// them. It allocates, but only when a group opens.
func (d *silenceDetector) openGroup(members []*silenceSensor, sites int, now time.Time) *silenceEntry {
	ms := append([]*silenceSensor(nil), members...)
	sort.Slice(ms, func(i, j int) bool {
		if ms[i].last != ms[j].last {
			return ms[i].last < ms[j].last
		}
		return ms[i].pubkey < ms[j].pubkey
	})
	if len(ms) > silenceMaxMembers {
		ms = ms[:silenceMaxMembers]
	}
	g := &silenceEntry{Kind: silencetrial.KindGroup, OpenedAt: now, Since: time.UnixMilli(ms[0].last).UTC(),
		Repeaters: len(ms), Sites: sites, SpreadSec: int((ms[len(ms)-1].last - ms[0].last) / 1000), members: ms}
	for _, m := range ms {
		m.group, m.consumed = g, m.last
		n := silenceNode(m)
		if d.heardBy != nil {
			n.HeardBy = d.heardBy(m.pubkey)
		}
		g.Members = append(g.Members, n)
	}
	// The control: sensors within radiusKm of any member, not overdue. The
	// list holds the first silenceMaxHeard by key, so it is the same every
	// run; the count is the full one.
	seen := map[*silenceSensor]bool{}
	var heard []*silenceSensor
	for _, m := range ms {
		d.near(m, func(c *silenceSensor) {
			if c.overdue || seen[c] || silenceKm(m.lat, m.lon, c.lat, c.lon) > d.set.RadiusKm {
				return
			}
			seen[c] = true
			heard = append(heard, c)
		})
	}
	sort.Slice(heard, func(i, j int) bool { return strings.Compare(heard[i].pubkey, heard[j].pubkey) < 0 })
	g.StillHeard = len(heard)
	if len(heard) > silenceMaxHeard {
		heard = heard[:silenceMaxHeard]
	}
	for _, c := range heard {
		g.Heard = append(g.Heard, silenceNode(c))
	}
	d.open = append(d.open, g)
	return g
}
