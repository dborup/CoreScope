package scopeguide

import "strings"

// Node is what is known about a node's own scopes (#899, #1865).
type Node struct {
	// Role is nodes.role; only repeaters and rooms are compared (owner
	// decision 8).
	Role string
	// DefaultScope is the scope of the node's own flood adverts
	// (nodes.default_scope), with or without "#". "" or the firmware's
	// "*" sentinel mean no default scope.
	DefaultScope string
	// DefaultUndecoded is true when the newest flood advert was scoped with
	// a code this instance cannot name (not among its hashRegions).
	DefaultUndecoded bool
	// Configured is the allow-list from an observer /neighbors report
	// (nodes.configured_scope): comma-separated, "#"-prefixed, or "*".
	Configured string
	// ConfiguredReported is true when such a report exists; Configured ""
	// with ConfiguredReported is a node that confirmed an empty list.
	ConfiguredReported bool
}

// DefaultStatus is how a node's default scope relates to the
// recommendation. None of them is a warning.
type DefaultStatus string

const (
	DefaultNone           DefaultStatus = "none"            // no scoped flood advert
	DefaultUndecoded      DefaultStatus = "undecoded"       // scoped, but the name cannot be decoded here
	DefaultRecommended    DefaultStatus = "recommended"     // the recommended default (dk)
	DefaultInList         DefaultStatus = "in_list"         // in the recommended list for this position
	DefaultOtherMeshguide DefaultStatus = "other_meshguide" // a meshguide scope, recommended elsewhere
	DefaultNotMeshguide   DefaultStatus = "not_meshguide"   // not among meshguide's scopes
)

// NotApplicable reasons.
const (
	NotApplicableRole    = "role"    // not a repeater or room
	NotApplicableOutside = "outside" // no recommendation: position outside Denmark
)

// DefaultCheck is the default-scope half of a verdict.
type DefaultCheck struct {
	Scope  string        `json:"scope,omitempty"` // without "#"
	Status DefaultStatus `json:"status"`
}

// ListCheck is the allow-list half of a verdict. The slices keep the
// recommendation's order (NotListed, Listed) or the node's list order.
type ListCheck struct {
	Reported bool `json:"reported"`
	// Wildcard is true when the list holds "*".
	Wildcard bool `json:"wildcard,omitempty"`
	// Listed are the recommended scopes the list has.
	Listed []string `json:"listed,omitempty"`
	// NotListed are the recommended scopes the list does not have.
	NotListed []Scope `json:"notListed,omitempty"`
	// OtherMeshguide are meshguide scopes in the list that are recommended
	// for other positions.
	OtherMeshguide []string `json:"otherMeshguide,omitempty"`
	// NotMeshguide are names in the list that are not meshguide scopes.
	NotMeshguide []string `json:"notMeshguide,omitempty"`
}

// Verdict sets a node's scopes next to the recommendation for its
// position. It is information only.
type Verdict struct {
	Applicable     bool           `json:"applicable"`
	NotApplicable  string         `json:"notApplicable,omitempty"`
	Recommendation Recommendation `json:"recommendation"`
	Default        DefaultCheck   `json:"default"`
	List           ListCheck      `json:"list"`
}

// ParseList splits a configured_scope value into scope names without "#",
// deduplicated in order, and says whether it holds the "*" wildcard.
func ParseList(s string) (names []string, wildcard bool) {
	for _, part := range strings.Split(s, ",") {
		name := strings.TrimSpace(part)
		if name == "*" {
			wildcard = true
			continue
		}
		name = strings.TrimPrefix(name, "#")
		if name == "" {
			continue
		}
		if contains(names, name) {
			continue
		}
		names = append(names, name)
	}
	return names, wildcard
}

func comparedRole(role string) bool {
	r := strings.ToLower(strings.TrimSpace(role))
	return r == "repeater" || r == "room"
}

// Compare sets node's scopes next to rec. It is pure: it reads only its
// arguments and the guide's immutable scope universe.
func (g *Guide) Compare(rec Recommendation, node Node) Verdict {
	if !comparedRole(node.Role) {
		return Verdict{NotApplicable: NotApplicableRole}
	}
	if !rec.Covered {
		return Verdict{NotApplicable: NotApplicableOutside}
	}
	return Verdict{
		Applicable:     true,
		Recommendation: rec,
		Default:        g.compareDefault(rec, node),
		List:           g.compareList(rec, node),
	}
}

// recommends reports whether name is in rec's list. The list is at most
// MaxScopes (31) long, so a scan beats building a set per node.
func recommends(rec Recommendation, name string) bool {
	for _, s := range rec.Scopes {
		if s.Name == name {
			return true
		}
	}
	return false
}

func (g *Guide) compareDefault(rec Recommendation, node Node) DefaultCheck {
	if node.DefaultUndecoded {
		return DefaultCheck{Status: DefaultUndecoded}
	}
	name := strings.TrimPrefix(strings.TrimSpace(node.DefaultScope), "#")
	if name == "" || name == "*" {
		return DefaultCheck{Status: DefaultNone}
	}
	c := DefaultCheck{Scope: name}
	if recommends(rec, name) {
		c.Status = DefaultInList
		if name == rec.Default {
			c.Status = DefaultRecommended
		}
	} else if g.IsMeshguideScope(name) {
		c.Status = DefaultOtherMeshguide
	} else {
		c.Status = DefaultNotMeshguide
	}
	return c
}

func (g *Guide) compareList(rec Recommendation, node Node) ListCheck {
	if !node.ConfiguredReported {
		return ListCheck{}
	}
	names, wildcard := ParseList(node.Configured)
	l := ListCheck{Reported: true, Wildcard: wildcard}
	for _, s := range rec.Scopes {
		if contains(names, s.Name) {
			l.Listed = append(l.Listed, s.Name)
		} else {
			l.NotListed = append(l.NotListed, s)
		}
	}
	for _, n := range names {
		if recommends(rec, n) {
			continue
		}
		if g.IsMeshguideScope(n) {
			l.OtherMeshguide = append(l.OtherMeshguide, n)
		} else {
			l.NotMeshguide = append(l.NotMeshguide, n)
		}
	}
	return l
}

func contains(list []string, name string) bool {
	for _, s := range list {
		if s == name {
			return true
		}
	}
	return false
}
