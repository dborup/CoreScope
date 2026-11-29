package main

import "github.com/meshcore-analyzer/channelregistry/antennaclaim"

// pendingEntry is one code waiting for an advert: an antenna claim
// (#789), a sign-in (#1018 M1) or a node link (#1018 M2a).
type pendingEntry interface {
	pendingID() string
	pendingCode() string
	pendingExpiresAt() int64 // Unix ms
}

// pendingCodes maps a public key to the codes waiting for an advert from
// it. It is the one matcher the claim and account runners share: each
// runner holds its own lock around every call and bounds the map by its
// table (reload). The ingest path costs one map lookup by the advert's key
// and a scan of that key's few codes over at most 32 name bytes; codes
// waiting on other keys cost nothing.
type pendingCodes[T pendingEntry] map[string][]T

// take finds and removes the code of pubkey that is a whole token within
// the first budget bytes of name, skipping expired entries and those
// eligible refuses (nil accepts all).
func (p pendingCodes[T]) take(pubkey, name string, budget int, nowMs int64, eligible func(T) bool) (T, bool) {
	list := p[pubkey]
	for i, e := range list {
		if e.pendingExpiresAt() < nowMs || (eligible != nil && !eligible(e)) {
			continue
		}
		if antennaclaim.ContainsCode(name, budget, e.pendingCode()) {
			rest := append(list[:i:i], list[i+1:]...)
			if len(rest) == 0 {
				delete(p, pubkey)
			} else {
				p[pubkey] = rest
			}
			return e, true
		}
	}
	var none T
	return none, false
}

// put gives back an entry take removed when storing its proof failed,
// unless a reload in between already brought it back. The slot it left is
// still free: nothing else adds to the map outside reload.
func (p pendingCodes[T]) put(pubkey string, e T) {
	for _, have := range p[pubkey] {
		if have.pendingID() == e.pendingID() {
			return
		}
	}
	p[pubkey] = append(p[pubkey], e)
}

// anyExpired reports whether an entry ran out (the sweep is due).
func (p pendingCodes[T]) anyExpired(nowMs int64) bool {
	for _, l := range p {
		for _, e := range l {
			if e.pendingExpiresAt() < nowMs {
				return true
			}
		}
	}
	return false
}

// size counts the entries.
func (p pendingCodes[T]) size() int {
	n := 0
	for _, l := range p {
		n += len(l)
	}
	return n
}
