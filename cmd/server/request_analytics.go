package main

import (
	"encoding/hex"
	"net/http"
	"slices"
)

// GET /api/analytics/requests (#1548): who asks the most, and which
// receivers are asked the most, over the whole mesh. A request names
// sender and receiver by one byte each, so every row is a prefix, never a
// proven node. Built from the cached #1335 snapshot; the visibility of
// names and nodes is applied per request, as on the node page.
type RequestAnalytics struct {
	WindowDays    int `json:"windowDays"`
	CoverageHours int `json:"coverageHours"`
	// Pairs or logins were dropped somewhere in the window: sender totals
	// may be too low, and names are withheld where it happened.
	Incomplete bool                 `json:"incomplete"`
	RowLimit   int                  `json:"rowLimit"`
	Senders    RequestSenderTable   `json:"senders"`
	Receivers  RequestReceiverTable `json:"receivers"`
}

type RequestSenderTable struct {
	Total int                `json:"total"`
	Rows  []RequestSenderRow `json:"rows"`
}

type RequestReceiverTable struct {
	Total int                  `json:"total"`
	Rows  []RequestReceiverRow `json:"rows"`
}

type RequestSenderRow struct {
	Prefix   string `json:"prefix"`
	Requests uint32 `json:"requests"`
	RequestRates
	Receivers int `json:"receivers"`
	// More than one key is known on this byte (N4): the row can be the
	// requests of several nodes even where it has a name.
	Ambiguous    bool                 `json:"ambiguous"`
	TopReceivers []RequestTopReceiver `json:"topReceivers"`
	Name         *RequestSenderName   `json:"name,omitempty"`
}

// The row's probable name: given only when every pair named by the
// #1335 rule names this one key, and only for those pairs' receivers and
// requests, never for the whole row.
type RequestSenderName struct {
	RequesterIdentity
	Receivers int    `json:"receivers"`
	Requests  uint32 `json:"requests"`
}

// The sender's probable identity at one receiver (#1335 rule).
type RequestPairName struct {
	Sender           *RequesterIdentity  `json:"sender,omitempty"`
	SenderCandidates []RequesterIdentity `json:"senderCandidates,omitempty"`
}

type RequestTopReceiver struct {
	Prefix   string `json:"prefix"`
	Requests uint32 `json:"requests"`
	RequestPrefixNodes
	RequestPairName
}

type RequestReceiverRow struct {
	Prefix   string `json:"prefix"`
	Requests uint32 `json:"requests"`
	RequestRates
	Senders   int               `json:"senders"`
	TopSender *RequestTopSender `json:"topSender,omitempty"`
	RequestPrefixNodes
}

type RequestTopSender struct {
	Prefix   string `json:"prefix"`
	Requests uint32 `json:"requests"`
	RequestPairName
}

// The visible nodes behind a receiver prefix. Ambiguous: more than one
// key is known there, hidden, inactive and observer-only ones included;
// a prefix known only from inactive or observer rows is not.
type RequestPrefixNodes struct {
	Nodes     []RequestPeer `json:"nodes"`
	NodeCount int           `json:"nodeCount"`
	Ambiguous bool          `json:"ambiguous"`
}

const (
	requestAnalyticsRows  = 50
	requestPrefixNodesMax = 5
)

func (s *Server) handleRequestAnalytics(w http.ResponseWriter, r *http.Request) {
	cfg := s.cfg.repeaterRequestStatsConfig()
	if !cfg.Enabled || s.store == nil || s.store.exitHint == nil || s.store.exitHint.requestHours == 0 || s.db == nil {
		writeError(w, 404, "not found")
		return
	}
	p, hidden, visible, err := s.requestView()
	if err != nil {
		writeError(w, 503, "node data unavailable")
		return
	}
	writeJSON(w, p.requestAnalytics(cfg, hidden, visible))
}

func (p *requestSnapshot) requestAnalytics(cfg RepeaterRequestStatsConfig, hidden map[string]struct{}, visible func(string) bool) RequestAnalytics {
	days := float64(cfg.WindowDays)
	out := RequestAnalytics{WindowDays: cfg.WindowDays, CoverageHours: p.coverageHours, RowLimit: requestAnalyticsRows}
	// Hidden keys that are not in the roster still make a prefix shared.
	var extra [256]int
	for pk := range hidden {
		if _, listed := p.nodes[pk]; !listed && isHexPubkey(pk) {
			if k, ok := exitHintKey(pk); ok {
				extra[k[0]]++
			}
		}
	}
	// F1: a byte whose known keys are all hidden, blacklisted or under a
	// hidden name is left out as a receiver, as its node page answers 404.
	// A byte no listed node has (unknown, inactive, observer-only) stays.
	var hiddenOnly [256]bool
	for b := range hiddenOnly {
		shown := slices.ContainsFunc(p.peers[b], visible)
		hiddenOnly[b] = !shown && (len(p.peers[b]) > 0 || extra[b] > 0)
	}
	ambiguous := func(b byte) bool {
		known := len(p.peers[b]) + extra[b]
		return known > 1 || known == 1 && p.unlisted[b]
	}
	nodes := func(dest byte) RequestPrefixNodes {
		v := RequestPrefixNodes{Nodes: []RequestPeer{}, Ambiguous: ambiguous(dest)}
		for _, pk := range p.peers[dest] {
			if visible(pk) {
				v.NodeCount++
				v.Nodes = append(v.Nodes, p.nodes[pk])
			}
		}
		// Receivers of requests first; peers are sorted by key already.
		slices.SortStableFunc(v.Nodes, func(a, b RequestPeer) int { return requestRoleRank(a.Role) - requestRoleRank(b.Role) })
		if len(v.Nodes) > requestPrefixNodesMax {
			v.Nodes = v.Nodes[:requestPrefixNodesMax]
		}
		return v
	}
	pairName := func(rank rankedRequester, dest byte) RequestPairName {
		var v RequestPairName
		v.Sender, v.SenderCandidates = p.requesterNames(rank, p.totals[dest].incomplete || len(rank.keys) > requesterLimit, cfg, visible)
		return v
	}

	for dest := range p.totals {
		out.Incomplete = out.Incomplete || p.totals[dest].incomplete
	}
	var top []int
	top, out.Receivers.Total = requestTopBytes(func(i int) uint32 {
		if hiddenOnly[i] {
			return 0
		}
		return p.totals[i].requests
	})
	out.Receivers.Rows = make([]RequestReceiverRow, 0, len(top))
	for _, dest := range top {
		v := &p.totals[dest]
		row := RequestReceiverRow{Prefix: hex.EncodeToString([]byte{byte(dest)}), Requests: v.requests, RequestRates: *v.rates(days), Senders: v.distinct(), RequestPrefixNodes: nodes(byte(dest))}
		if len(v.top) > 0 {
			first := v.top[0]
			row.TopSender = &RequestTopSender{Prefix: hex.EncodeToString([]byte{first.src}), Requests: first.requests}
			// The node page's own entry, so both pages name it alike.
			row.TopSender.Sender, row.TopSender.SenderCandidates = p.requesterNames(first, v.incomplete, cfg, visible)
		}
		out.Receivers.Rows = append(out.Receivers.Rows, row)
	}
	top, out.Senders.Total = requestTopBytes(func(i int) uint32 { return p.senders[i].requests })
	out.Senders.Rows = make([]RequestSenderRow, 0, len(top))
	for _, src := range top {
		v := &p.senders[src]
		// The sender's totals keep its requests to hidden-only receivers,
		// unnamed, as a node page keeps a sender prefix's counts.
		row := RequestSenderRow{Prefix: hex.EncodeToString([]byte{byte(src)}), Requests: v.requests, RequestRates: *v.rates(days), Receivers: v.receivers, Ambiguous: ambiguous(byte(src)), TopReceivers: make([]RequestTopReceiver, 0, len(v.top))}
		// Pairs past the keyed cap are unknown and could name another key.
		name, single := RequestSenderName{}, !v.keyedFull
		claim := func(rank rankedRequester, n RequestPairName) {
			switch {
			case n.SenderCandidates != nil:
				single = false
			case n.Sender == nil:
			case name.Pubkey == "" || name.Pubkey == n.Sender.Pubkey:
				name.RequesterIdentity = *n.Sender
				name.Receivers++
				name.Requests += rank.requests
			default:
				single = false
			}
		}
		for _, rank := range v.top {
			if hiddenOnly[rank.src] {
				continue
			}
			n := pairName(rank, rank.src)
			claim(rank, n)
			row.TopReceivers = append(row.TopReceivers, RequestTopReceiver{Prefix: hex.EncodeToString([]byte{rank.src}), Requests: rank.requests, RequestPrefixNodes: nodes(rank.src), RequestPairName: n})
		}
		for _, rank := range v.keyed {
			if !hiddenOnly[rank.src] {
				claim(rank, pairName(rank, rank.src))
			}
		}
		if single && name.Pubkey != "" {
			row.Name = &name
		}
		out.Senders.Rows = append(out.Senders.Rows, row)
	}
	return out
}

// requestTopBytes returns the bytes with requests, most first, then the
// lowest byte, at most requestAnalyticsRows of them, and how many there are.
func requestTopBytes(requests func(int) uint32) ([]int, int) {
	var all []int
	for i := range 256 {
		if requests(i) > 0 {
			all = append(all, i)
		}
	}
	slices.SortFunc(all, func(a, b int) int {
		if ra, rb := requests(a), requests(b); ra != rb {
			return int(rb) - int(ra)
		}
		return a - b
	})
	return all[:min(len(all), requestAnalyticsRows)], len(all)
}

func requestRoleRank(role string) int {
	switch role {
	case "repeater", "room", "room_server", "sensor":
		return 0
	}
	return 1
}
