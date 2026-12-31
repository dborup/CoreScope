package main

import (
	"database/sql"
	"sync"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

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
// table (reload, and codeBook.commit for the rows a command adds). The
// ingest path costs one map lookup by the advert's key and a scan of that
// key's few codes over at most 32 name bytes; codes waiting on other keys
// cost nothing.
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
			p.removeAt(pubkey, i)
			return e, true
		}
	}
	var none T
	return none, false
}

// removeAt removes entry i of pubkey's list.
func (p pendingCodes[T]) removeAt(pubkey string, i int) {
	list := p[pubkey]
	rest := append(list[:i:i], list[i+1:]...)
	if len(rest) == 0 {
		delete(p, pubkey)
	} else {
		p[pubkey] = rest
	}
}

// put adds an entry unless the map has its id already: a code take removed
// when storing its proof failed, or one a command just stored
// (codeBook.commit). It never makes room: the table's caps, checked when
// the row was inserted, bound what is added.
func (p pendingCodes[T]) put(pubkey string, e T) {
	for _, have := range p[pubkey] {
		if have.pendingID() == e.pendingID() {
			return
		}
	}
	p[pubkey] = append(p[pubkey], e)
}

// drop removes pubkey's entry id, if the map has it.
func (p pendingCodes[T]) drop(pubkey, id string) {
	for i, e := range p[pubkey] {
		if e.pendingID() == id {
			p.removeAt(pubkey, i)
			return
		}
	}
}

// codeBook is a runner's matcher as a transaction that stores new codes
// sees it: the runner's lock and its map, which reload replaces whole.
type codeBook[T pendingEntry] struct {
	mu    *sync.Mutex
	codes *pendingCodes[T]
}

// commit commits tx, which stored the pending rows of add, with their codes
// already in the matcher (#1999). The server shows a code as pending as
// soon as its row is committed, and the page then asks the node to
// advertise; a code that reached the map only at the reload at the end of
// the pass missed an advert ingested in between, for good. So add goes in
// first, under the lock alone (never over the commit), and comes out again
// when the commit fails. An advert that takes a code in that moment proves
// nothing early: its proof transaction waits for the ingestor's one
// connection (SetMaxOpenConns(1), openStoreWith), so it reads the row once
// committed and finds none after a rollback.
func (b codeBook[T]) commit(tx *sql.Tx, add pendingCodes[T]) error {
	b.mu.Lock()
	for pk, list := range add {
		for _, e := range list {
			b.codes.put(pk, e)
		}
	}
	b.mu.Unlock()
	err := tx.Commit()
	if err != nil {
		b.mu.Lock()
		for pk, list := range add {
			for _, e := range list {
				b.codes.drop(pk, e.pendingID())
			}
		}
		b.mu.Unlock()
	}
	return err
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
