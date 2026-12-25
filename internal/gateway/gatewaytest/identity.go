// Package gatewaytest holds fixtures that the tests of both binaries share,
// so that the server's paths and the ingestor's are checked by one rule.
// Only tests import it.
package gatewaytest

import "strings"

// IdentityNode is the node name of the repeater each IdentityCase hides.
const IdentityNode = "Quarry"

// Spelling is how an observer id or a blacklist entry spells a repeater's
// key: an observer's id is stored as its topic spells it.
type Spelling string

const (
	Lower Spelling = "lower"
	Upper Spelling = "upper"
	// Mixed is the first half upper case, the rest lower.
	Mixed Spelling = "mixed"
)

// Spell is key (64 lower-case hex) spelled s, "" for no spelling.
func (s Spelling) Spell(key string) string {
	switch s {
	case Lower:
		return strings.ToLower(key)
	case Upper:
		return strings.ToUpper(key)
	case Mixed:
		return strings.ToUpper(key[:len(key)/2]) + strings.ToLower(key[len(key)/2:])
	}
	return ""
}

// SpellingsDiffer reports whether key spelled Lower, Upper and Mixed is
// three different strings: a key without hex letters in both halves
// would test no case at all.
func SpellingsDiffer(key string) bool {
	l, u, m := Lower.Spell(key), Upper.Spell(key), Mixed.Spell(key)
	return l != u && l != m && u != m
}

// IdentityObserver is an observers row of the repeater: its id, the
// repeater's key spelled ID, and its name.
type IdentityObserver struct {
	ID   Spelling
	Name string
}

// IdentityCase is one way the identity rule hides a repeater named
// IdentityNode: with its rules on the repeater is hidden, with them off it
// is shown.
type IdentityCase struct {
	Name string
	// Observers are the repeater's observers rows, added in this order.
	Observers []IdentityObserver
	// NodeBlacklist and ObserverBlacklist spell the repeater's key on that
	// blacklist; "" leaves it off.
	NodeBlacklist, ObserverBlacklist Spelling
	HiddenNamePrefixes               []string
}

// Blacklists is the node and the observer blacklist of c for key.
func (c IdentityCase) Blacklists(key string) (nodes, observers []string) {
	if c.NodeBlacklist != "" {
		nodes = []string{c.NodeBlacklist.Spell(key)}
	}
	if c.ObserverBlacklist != "" {
		observers = []string{c.ObserverBlacklist.Spell(key)}
	}
	return nodes, observers
}

// IdentityCases is the identity rule's matrix for every gateway path that
// names a repeater: on the server the hops call, the routes call and the
// own-route check; in the ingestor the route check before each send and
// the target check. An observer's name counts whatever case its id spells
// the key in, and every row of the key counts, as the rule reads observer
// names everywhere else.
var IdentityCases = []IdentityCase{
	{Name: "the node blacklist", NodeBlacklist: Mixed},
	{Name: "the observer blacklist", ObserverBlacklist: Upper, Observers: []IdentityObserver{{Upper, "Lookout"}}},
	{Name: "a hidden node name", HiddenNamePrefixes: []string{"Quar"}},
	{Name: "a hidden observer name, its id in lower case", Observers: []IdentityObserver{{Lower, "Lookout"}}, HiddenNamePrefixes: []string{"Look"}},
	{Name: "a hidden observer name, its id in upper case", Observers: []IdentityObserver{{Upper, "Lookout"}}, HiddenNamePrefixes: []string{"Look"}},
	{Name: "a hidden observer name, its id in mixed case", Observers: []IdentityObserver{{Mixed, "Lookout"}}, HiddenNamePrefixes: []string{"Look"}},
	{Name: "a hidden name on the second of two observer rows", Observers: []IdentityObserver{{Upper, "Open"}, {Mixed, "Lookout"}}, HiddenNamePrefixes: []string{"Look"}},
}
