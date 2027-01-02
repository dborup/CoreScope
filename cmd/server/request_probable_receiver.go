package main

import (
	"cmp"
	"slices"
	"strings"
)

// #2064: Analytics › Requests › "Asked the most" names, per receiver
// prefix, the node or the two or three nodes a part of its requests was
// probably for. It reuses the #1769 evidence: the last hop of a direct
// route is the repeater next to the receiver. When exactly one, two or
// three nodes with the receiver's byte are resolved neighbours of that
// repeater, those requests point to them. On a measurement against known
// routes (#2064) a single node named this way was right in 78,615 of
// 78,628 held-out cases, a group of 2-3 held the right node in at least
// 99.8 %, and most requests point nowhere (flood, or heard without hops).
//
// Only data already kept is read: the window's last hops per receiver
// (requestSummary.routes) and the snapshot's hop facts. Nothing is kept
// per request, and the guess is never shown on a node page.

const (
	// A hop next to more nodes with the byte says nothing.
	requestGuessMaxNodes = 3
	// The entry is shown only with at least this many requests and at
	// least this share of the row's requests (#2064 floor).
	requestGuessMinRequests = 20
	requestGuessMinPercent  = 10
)

// RequestProbableReceiver is the row's one entry: the node, or the two or
// three nodes, that the most requests point to, and how many requests
// that is. Never a count of the node's requests: the share of the row's
// requests whose route points there, every other request saying nothing.
type RequestProbableReceiver struct {
	Nodes    []RequestPeer `json:"nodes"`
	Requests uint32        `json:"requests"`
	// Some last hops did not fit the hourly cap; their requests point
	// nowhere, so the entry may hold too few.
	Incomplete bool `json:"incomplete,omitempty"`
}

// requestGuessRoute is one kept last hop of a receiver byte whose
// repeater has one to three resolved neighbours with that byte. Hops next
// to none or more say nothing and are not kept.
type requestGuessRoute struct {
	hop      string   // the repeater or room server the hop names
	keys     []string // its resolved neighbours with the receiver's byte, sorted
	requests uint32
}

// requestGuessRoutes builds the visibility-free part once per snapshot:
// for each receiver byte, the hops that point to one to three nodes. A
// route scans its hop node's neighbours for keys with the receiver's byte
// and stops at the fourth, so the step is O(routes × neighbours) without a
// map per hop node.
func requestGuessRoutes(totals *[256]requestSummary, facts map[uint32]requestHopFact) *[256][]requestGuessRoute {
	var out [256][]requestGuessRoute
	if totals == nil || len(facts) == 0 {
		return &out
	}
	for dest := range totals {
		for _, h := range totals[dest].routes {
			fact, named := facts[h.hop]
			if !named {
				continue
			}
			keys := neighboursWithByte(fact.neighbours, byte(dest))
			if len(keys) == 0 {
				continue
			}
			out[dest] = append(out[dest], requestGuessRoute{hop: fact.pk, keys: keys, requests: h.requests})
		}
	}
	return &out
}

// neighboursWithByte returns the neighbour keys whose first byte is b,
// sorted, or nil when there are none or more than requestGuessMaxNodes.
func neighboursWithByte(neighbours map[string]struct{}, b byte) []string {
	var keys []string
	for pk := range neighbours {
		if first, ok := hexByteAt(pk, 0); !ok || first != b {
			continue
		}
		if len(keys) == requestGuessMaxNodes {
			return nil
		}
		keys = append(keys, pk)
	}
	slices.Sort(keys)
	return keys
}

// requestGuessEntry is one set of nodes and the requests pointing to it.
type requestGuessEntry struct {
	keys     []string
	requests uint32
}

// probableReceivers adds up dest's routes per set of nodes, under this
// request's visibility. A hop that names a hidden or blacklisted node
// says nothing, as in #1769. A set that holds any key outside the visible
// roster (blacklisted, hidden and not shown here, inactive, observer-only
// or unknown) says nothing either: naming its visible siblings alone
// would be a wrong guess about a real node. Nothing in the answer tells
// which of these happened. Most requests first, then the keys.
func (p *requestSnapshot) probableReceivers(dest byte, vis requestVisibility) []requestGuessEntry {
	if p.guesses == nil {
		return nil
	}
	shown := func(pk string) bool {
		_, listed := p.nodes[pk]
		return listed && vis.visible(pk)
	}
	var out []requestGuessEntry
	at := make(map[string]int)
routes:
	for _, r := range p.guesses[dest] {
		if !vis.visible(r.hop) {
			continue
		}
		for _, k := range r.keys {
			if !shown(k) {
				continue routes
			}
		}
		id := strings.Join(r.keys, ",")
		if i, seen := at[id]; seen {
			out[i].requests += r.requests
			continue
		}
		at[id] = len(out)
		out = append(out, requestGuessEntry{keys: r.keys, requests: r.requests})
	}
	slices.SortFunc(out, func(a, b requestGuessEntry) int {
		if c := cmp.Compare(b.requests, a.requests); c != 0 {
			return c
		}
		return slices.Compare(a.keys, b.keys)
	})
	return out
}

// requestGuessShown is the floor: at least requestGuessMinRequests
// requests and requestGuessMinPercent of the row's, exactly at the limit
// included.
func requestGuessShown(requests, total uint32) bool {
	return requests >= requestGuessMinRequests && uint64(requests)*100 >= uint64(requestGuessMinPercent)*uint64(total)
}

// probableReceiver is the row's entry, or nil below the floor. Its nodes
// are listed as the row lists them (a node hidden by its name marked so),
// by name, then key.
func (p *requestSnapshot) probableReceiver(dest byte, vis requestVisibility) *RequestProbableReceiver {
	entries := p.probableReceivers(dest, vis)
	sum := &p.totals[dest]
	if len(entries) == 0 || !requestGuessShown(entries[0].requests, sum.requests) {
		return nil
	}
	// Each request keeps at most one last hop, so the entry fits in the
	// row; the cap only guards the share against a count out of step.
	out := &RequestProbableReceiver{Nodes: make([]RequestPeer, 0, len(entries[0].keys)), Requests: entries[0].requests, Incomplete: sum.hopsIncomplete}
	if out.Requests > sum.requests {
		out.Requests = sum.requests
	}
	for _, k := range entries[0].keys {
		out.Nodes = append(out.Nodes, vis.peer(k))
	}
	slices.SortFunc(out.Nodes, func(a, b RequestPeer) int {
		if c := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return strings.Compare(a.Pubkey, b.Pubkey)
	})
	return out
}
