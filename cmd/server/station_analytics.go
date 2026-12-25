package main

// #1017 M7 — GET /api/analytics/stations: the Analytics "Hardware" and
// "Power cut" tabs.
//
//   - The hardware breakdown counts ESP / nRF / other by role, then by
//     device, for two sources kept apart: the approved station claims (the
//     owner's hardware key) and the observers (the model they report over
//     MQTT, matched to the catalogue).
//   - The power-cut view puts each approved station into a class from its
//     power sources alone (M0 §7; no runtime estimate, open question 11).
//
// A claim counts exactly when GET /api/nodes/{pubkey}/station would serve
// it: station details on, an approved claim in force, a known positioned
// node that is not hidden, and not moved away from where it was proven.
// Hidden and blacklisted observers are left out too.
//
// Cost: one pass over the claims snapshot (already cached 30 s), the
// observer list, one hidden-name lookup for those keys and one pass over the
// cached node list. The answer is cached for 30 s and rebuilt early when the
// blacklist or hidden prefixes change. Read-only: nothing is written.

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/hardware"
	"github.com/meshcore-analyzer/dhm"
)

const stationAnalyticsTTL = 30 * time.Second

// maxPowerCutListed caps the power-cut station list (the counts cover every
// station). A variable so a test can lower it.
var maxPowerCutListed = 1000

// Power-cut classes, best first (the list order).
const (
	PowerIndependent  = "independent"   // solar + battery
	PowerRidesThrough = "rides-through" // mains + battery, no solar
	PowerBatteryOnly  = "battery-only"  // battery, no mains or solar
	PowerDaylightOnly = "daylight-only" // solar without a battery
	PowerGoesDown     = "goes-down"     // mains only
	PowerUnknown      = "unknown"       // no power sources given
)

var powerClassRank = map[string]int{PowerIndependent: 0, PowerRidesThrough: 1, PowerBatteryOnly: 2,
	PowerDaylightOnly: 3, PowerGoesDown: 4, PowerUnknown: 5}

// StationAnalyticsResponse is GET /api/analytics/stations.
type StationAnalyticsResponse struct {
	Hardware    HardwareBreakdown `json:"hardware"`
	Power       PowerCutView      `json:"power"`
	GeneratedAt string            `json:"generatedAt"`
}

// HardwareBreakdown keeps the two sources apart: they count different
// things (an owner's statement vs a reported model) and can overlap.
type HardwareBreakdown struct {
	Claims    HardwareSourceBreakdown `json:"claims"`
	Observers HardwareSourceBreakdown `json:"observers"`
}

// HardwareSourceBreakdown is one source's counts.
type HardwareSourceBreakdown struct {
	Total   int                   `json:"total"`
	ByRole  []HardwareRoleCounts  `json:"byRole"`  // repeater, room, companion, sensor, others, unknown
	Devices []HardwareDeviceCount `json:"devices"` // most first, then by name
}

// HardwareRoleCounts is one role's stations by catalogue group. Unknown is
// a claim without hardware or an observer model the catalogue does not match.
type HardwareRoleCounts struct {
	Role    string `json:"role"`
	ESP     int    `json:"esp"`
	NRF     int    `json:"nrf"`
	Other   int    `json:"other"`
	Unknown int    `json:"unknown"`
	Total   int    `json:"total"`
}

// HardwareDeviceCount is one catalogue entry and how many stations use it.
type HardwareDeviceCount struct {
	Key   string `json:"key"`
	Name  string `json:"name"`
	Group string `json:"group"` // esp | nrf | other
	Count int    `json:"count"`
}

// PowerCutView is the "keeps running in a power cut" view: classes only.
type PowerCutView struct {
	Totals    PowerClassCounts  `json:"totals"`
	ByRole    []PowerRoleCounts `json:"byRole"`
	Total     int               `json:"total"`     // stations counted
	Stations  []PowerCutStation `json:"stations"`  // best class first, then name; at most maxPowerCutListed
	Truncated bool              `json:"truncated"` // the list was capped
}

// PowerClassCounts counts stations per power-cut class.
type PowerClassCounts struct {
	Independent  int `json:"independent"`
	RidesThrough int `json:"ridesThrough"`
	BatteryOnly  int `json:"batteryOnly"`
	DaylightOnly int `json:"daylightOnly"`
	GoesDown     int `json:"goesDown"`
	Unknown      int `json:"unknown"`
}

// PowerRoleCounts is one role's classes.
type PowerRoleCounts struct {
	Role string `json:"role"`
	PowerClassCounts
}

// PowerCutStation is one approved station in the list.
type PowerCutStation struct {
	PubKey    string   `json:"pubkey"`
	Name      string   `json:"name"`
	Role      string   `json:"role"`
	Class     string   `json:"class"`
	BatteryWh *float64 `json:"batteryWh,omitempty"`
	SolarW    *float64 `json:"solarW,omitempty"`
}

func (c *PowerClassCounts) add(class string) {
	switch class {
	case PowerIndependent:
		c.Independent++
	case PowerRidesThrough:
		c.RidesThrough++
	case PowerBatteryOnly:
		c.BatteryOnly++
	case PowerDaylightOnly:
		c.DaylightOnly++
	case PowerGoesDown:
		c.GoesDown++
	default:
		c.Unknown++
	}
}

// powerCutClass classifies a station by its power sources (M0 §7). Solar
// without a battery is not in the plan's table: it runs only while the sun
// shines, so it gets its own class rather than a guess.
func powerCutClass(power []string) string {
	var mains, solar, battery bool
	for _, p := range power {
		switch p {
		case "mains":
			mains = true
		case "solar":
			solar = true
		case "battery":
			battery = true
		}
	}
	switch {
	case solar && battery:
		return PowerIndependent
	case battery && mains:
		return PowerRidesThrough
	case battery:
		return PowerBatteryOnly
	case solar:
		return PowerDaylightOnly
	case mains:
		return PowerGoesDown
	}
	return PowerUnknown
}

var stationRoleRank = map[string]int{"repeater": 0, "room": 1, "companion": 2, "sensor": 3}

func stationRole(role string) string {
	if role = strings.ToLower(strings.TrimSpace(role)); role == "" {
		return "unknown"
	}
	return role
}

// stationRoleLess orders roles: the known ones first, then others by name,
// unknown last.
func stationRoleLess(a, b string) bool {
	rank := func(r string) int {
		if n, ok := stationRoleRank[r]; ok {
			return n
		}
		if r == "unknown" {
			return 9
		}
		return 5
	}
	if ra, rb := rank(a), rank(b); ra != rb {
		return ra < rb
	}
	return a < b
}

// hardwareTally counts one source.
type hardwareTally struct {
	total   int
	roles   map[string]*HardwareRoleCounts
	devices map[string]int
}

func (t *hardwareTally) add(role, key string) {
	if t.roles == nil {
		t.roles, t.devices = map[string]*HardwareRoleCounts{}, map[string]int{}
	}
	rc := t.roles[role]
	if rc == nil {
		rc = &HardwareRoleCounts{Role: role}
		t.roles[role] = rc
	}
	t.total++
	rc.Total++
	e, ok := hardware.Lookup(key)
	if key == "" || !ok {
		rc.Unknown++
		return
	}
	switch e.Group {
	case hardware.GroupESP:
		rc.ESP++
	case hardware.GroupNRF:
		rc.NRF++
	default:
		rc.Other++
	}
	t.devices[key]++
}

func (t *hardwareTally) result() HardwareSourceBreakdown {
	out := HardwareSourceBreakdown{Total: t.total, ByRole: []HardwareRoleCounts{}, Devices: []HardwareDeviceCount{}}
	for _, rc := range t.roles {
		out.ByRole = append(out.ByRole, *rc)
	}
	sort.Slice(out.ByRole, func(i, j int) bool { return stationRoleLess(out.ByRole[i].Role, out.ByRole[j].Role) })
	for key, n := range t.devices {
		e, _ := hardware.Lookup(key)
		out.Devices = append(out.Devices, HardwareDeviceCount{Key: key, Name: e.Name, Group: e.Group, Count: n})
	}
	sort.Slice(out.Devices, func(i, j int) bool {
		a, b := out.Devices[i], out.Devices[j]
		if a.Count != b.Count {
			return a.Count > b.Count
		}
		if a.Name != b.Name {
			return a.Name < b.Name
		}
		return a.Key < b.Key
	})
	return out
}

// GET /api/analytics/stations (#1017 M7).
func (s *Server) handleStationAnalytics(w http.ResponseWriter, r *http.Request) {
	gen := currentVisibilityGen(s.cfg)
	s.stationAnalyticsMu.Lock()
	if s.stationAnalyticsCache != nil && s.stationAnalyticsGen == gen && time.Since(s.stationAnalyticsAt) < stationAnalyticsTTL {
		cached := s.stationAnalyticsCache
		s.stationAnalyticsMu.Unlock()
		writeJSON(w, cached)
		return
	}
	s.stationAnalyticsMu.Unlock()

	resp, err := s.buildStationAnalytics(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "station analytics unavailable")
		return
	}
	s.stationAnalyticsMu.Lock()
	s.stationAnalyticsCache, s.stationAnalyticsAt, s.stationAnalyticsGen = resp, time.Now(), gen
	s.stationAnalyticsMu.Unlock()
	writeJSON(w, resp)
}

// visibleStation is one approved station as the station card shows it
// (#1037: one filter for the Power cut tab and the per-area counts).
type visibleStation struct {
	pk    string // lower case
	node  *nodeInfo
	role  string // stationRole
	st    ownerStation
	class string // powerCutClass
}

// visibleStations is every station GET /api/nodes/{pubkey}/station would
// serve: station details on, an approved claim in force, a known
// positioned node that is not hidden, and not moved away from where it was
// proven. nil with details off. A failed hidden-name lookup fails (closed),
// so a hidden node is never counted.
func (s *Server) visibleStations(ctx context.Context) ([]visibleStation, error) {
	c := s.antennaClaims()
	if !c.detailsEnabled || s.store == nil {
		return nil, nil
	}
	stations := c.ownerStations(ctx)
	if len(stations) == 0 {
		return []visibleStation{}, nil
	}
	keys := make([]string, 0, len(stations))
	for pk := range stations {
		keys = append(keys, pk)
	}
	hiddenNames, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return nil, err
	}
	nodes, _ := s.store.getCachedNodesAndPM()
	out := make([]visibleStation, 0, len(stations))
	seen := make(map[string]bool, len(stations))
	for i := range nodes {
		n := &nodes[i]
		pk := strings.ToLower(n.PublicKey)
		st, ok := stations[pk]
		if !ok || seen[pk] || !n.HasGPS || !isValidNodePosition(n.Lat, n.Lon) ||
			identityHidden(s.cfg, pk, n.Name) || identityHidden(s.cfg, pk, hiddenNames[pk]...) ||
			st.staleAt(c, dhm.LatLon{Lat: n.Lat, Lon: n.Lon}) {
			continue
		}
		seen[pk] = true
		out = append(out, visibleStation{pk: pk, node: n, role: stationRole(n.Role), st: st, class: powerCutClass(st.details.Power)})
	}
	return out, nil
}

// buildStationAnalytics computes the answer. A failed hidden-name lookup
// fails the whole answer (closed), so a hidden node is never counted.
func (s *Server) buildStationAnalytics(ctx context.Context) (*StationAnalyticsResponse, error) {
	stations, err := s.visibleStations(ctx)
	if err != nil {
		return nil, err
	}
	var observers []Observer
	if s.db != nil {
		if observers, err = s.db.GetListedObservers(s.cfg.IsObserverBlacklisted); err != nil {
			return nil, err
		}
	}

	keys := make([]string, len(observers))
	want := make(map[string]bool, len(observers))
	for i := range observers {
		id := strings.ToLower(observers[i].ID)
		keys[i] = id
		want[id] = true
	}
	hiddenNames, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return nil, err
	}
	nodeOf := make(map[string]*nodeInfo, len(want))
	if s.store != nil && len(want) > 0 {
		nodes, _ := s.store.getCachedNodesAndPM()
		for i := range nodes {
			if pk := strings.ToLower(nodes[i].PublicKey); want[pk] {
				nodeOf[pk] = &nodes[i]
			}
		}
	}
	hidden := func(pk string, names ...string) bool {
		return identityHidden(s.cfg, pk, names...) || identityHidden(s.cfg, pk, hiddenNames[pk]...)
	}

	var claims, obs hardwareTally
	power := PowerCutView{Stations: []PowerCutStation{}, ByRole: []PowerRoleCounts{}}
	powerRoles := map[string]*PowerRoleCounts{}
	for _, v := range stations {
		claims.add(v.role, v.st.details.Hardware)
		power.Totals.add(v.class)
		pr := powerRoles[v.role]
		if pr == nil {
			pr = &PowerRoleCounts{Role: v.role}
			powerRoles[v.role] = pr
		}
		pr.add(v.class)
		power.Stations = append(power.Stations, v.powerCutStation())
	}
	for i := range observers {
		o := &observers[i]
		id := strings.ToLower(o.ID)
		var name string
		if o.Name != nil {
			name = *o.Name
		}
		role := "unknown"
		if n := nodeOf[id]; n != nil {
			role = stationRole(n.Role)
		}
		// hiddenNames carries the node's stored name too, so an observer
		// of a hidden node is left out here as well.
		if hidden(id, name) {
			continue
		}
		obs.add(role, observerHardware(o.Model))
	}

	for _, pr := range powerRoles {
		power.ByRole = append(power.ByRole, *pr)
	}
	sort.Slice(power.ByRole, func(i, j int) bool { return stationRoleLess(power.ByRole[i].Role, power.ByRole[j].Role) })
	sortPowerCutStations(power.Stations)
	power.Total = len(power.Stations)
	if len(power.Stations) > maxPowerCutListed {
		power.Stations, power.Truncated = power.Stations[:maxPowerCutListed], true
	}
	return &StationAnalyticsResponse{
		Hardware:    HardwareBreakdown{Claims: claims.result(), Observers: obs.result()},
		Power:       power,
		GeneratedAt: time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func (v *visibleStation) powerCutStation() PowerCutStation {
	return PowerCutStation{PubKey: v.pk, Name: v.node.Name, Role: v.role, Class: v.class,
		BatteryWh: v.st.details.BatteryWh, SolarW: v.st.details.SolarW}
}

// sortPowerCutStations orders a list best class first, then by name.
func sortPowerCutStations(list []PowerCutStation) {
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if ra, rb := powerClassRank[a.Class], powerClassRank[b.Class]; ra != rb {
			return ra < rb
		}
		if a.Name != b.Name {
			return a.Name < b.Name
		}
		return a.PubKey < b.PubKey
	})
}
