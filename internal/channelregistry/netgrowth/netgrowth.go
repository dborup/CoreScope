// Package netgrowth is the shared vocabulary of the daily network snapshot
// (#1038): the roles and scopes of network_daily, how a stored node role maps
// to one, and how the two node tables fold into one identity. The ingestor
// writes the snapshot with it and the server computes the first-heard series
// with it, so both count a node the same way.
//
// Everything here is pure: no database, no clock, no config file.
package netgrowth

import (
	"math"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
)

// Roles are the roles of network_daily, in the order the server lists them.
var Roles = []string{"repeater", "companion", "room", "sensor", "observer"}

// NodeRoles are the roles a node row can have (observers come from the
// observers table).
var NodeRoles = Roles[:4]

// The scope kinds of network_daily: every node, a DAGI region (scope id the
// regionskode) and a DAGI kommune (scope id the kommunekode).
const (
	ScopeAll    = "all"
	ScopeRegion = "region"
	ScopeArea   = "area"
)

// Role maps a stored node role to its network_daily role, "" for a role
// that is not counted (unknown, none, anything else).
func Role(stored string) string {
	switch r := ownertrend.NormalizeRole(stored); r {
	case "repeater", "companion", "room", "sensor":
		return r
	case "room_server":
		return "room"
	}
	return ""
}

// NoDay is Node.FirstDay when no first_seen parsed.
const NoDay = math.MinInt64

// Row is one nodes or inactive_nodes row, as both readers scan it.
type Row struct {
	Key       string // lower-case public key
	Name      string
	Role      string // as stored
	Lat, Lon  float64
	HasPos    bool // lat and lon are both non-NULL
	FirstSeen string
	Foreign   bool // foreign_advert
	Current   bool // a nodes row (false: inactive_nodes)
}

// Node is one key of the two node tables.
type Node struct {
	Name         string // the nodes row's name
	InactiveName string // the inactive_nodes row's name
	Role         string // network role (Role), "" when not counted
	Lat, Lon     float64
	HasPos       bool
	// Foreign is the ingest flag (foreign_advert). The growth series split
	// by position (dagi.Places.Foreign) and use it only without one.
	Foreign bool
	// FirstDay is the UTC midnight (ms) of the earliest first_seen of the
	// two rows, NoDay when neither parses. A node that returns after being
	// pruned to inactive_nodes gets a fresh nodes.first_seen; only the older
	// row says when it was first heard (the New Nodes rule).
	FirstDay int64
	current  bool
}

// Directory folds node rows by key: the earliest first day of all rows,
// and the attributes of the nodes row when there is one, else of the
// inactive_nodes row.
type Directory map[string]*Node

// Add folds one row in.
func (d Directory) Add(r Row) {
	n := d[r.Key]
	if n == nil {
		n = &Node{FirstDay: NoDay}
		d[r.Key] = n
	}
	if ms, ok := ownertrend.ParseSeen(r.FirstSeen); ok {
		if day := ownertrend.DayStart(ms); n.FirstDay == NoDay || day < n.FirstDay {
			n.FirstDay = day
		}
	}
	if r.Current {
		n.Name = r.Name
	} else {
		n.InactiveName = r.Name
		if n.current {
			return
		}
	}
	n.Role, n.Lat, n.Lon, n.HasPos, n.Foreign, n.current = Role(r.Role), r.Lat, r.Lon, r.HasPos, r.Foreign, r.Current
}

// Names are the node's names that can hide it: its name, and its inactive
// name while it has none (the server's hiddenNamesSQL rule).
func (n *Node) Names() []string {
	if n.Name == "" {
		return []string{n.Name, n.InactiveName}
	}
	return []string{n.Name}
}

// MonthKey is the UTC month (YYYY-MM) of ms.
func MonthKey(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01")
}
