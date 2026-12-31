package account

// Successions (#1340, owner part, M1): an owner records that a new node of
// theirs replaces an old one ("O was replaced by N"), sees the list and can
// remove it. The record is private to the account: nothing about it is
// shown publicly (owner decision 3), and it links the two pages only, it
// never merges their numbers (decision 4).
//
// Proof (decision 1): the account needs an active verified link to both
// keys, checked by the server before it queues the add and again by the
// ingestor in the add's transaction. A self-reported link never counts. A
// key on either blacklist is refused (decision 2); a key hidden by its name
// is allowed, as the account proved it controls it.
//
// Per account, a key has at most one successor and one predecessor, so a
// chain is a line; an add that would close a loop is refused
// (SuccessionCycle). At most accounts.maxSuccessions records per account.
//
// Lifetime (decision 5): leaving either node keeps the record; the
// administrator removing the account's link to either node (directly or by
// upholding an objection) and deleting the account delete it.

import "github.com/meshcore-analyzer/channelregistry/antennaclaim"

// Succession operations.
const (
	OpSuccessionAdd    = "succession-add"    // OldPubKey was replaced by PubKey
	OpSuccessionRemove = "succession-remove" // remove SuccessionID, never charged
)

// Succession bounds: accounts.maxSuccessions.
const (
	DefaultMaxSuccessions = 50
	HardMaxSuccessions    = 200
)

// VerifiedLinkSQL selects account ?1's active verified link to node ?2:
// the proof both keys of a succession need. The server's pre-check and the
// ingestor's transaction share it, and both also refuse a key on the node
// or the observer blacklist. They can still disagree when a link ends or a
// key is blacklisted between the check and the apply (the queue is applied
// every 2 s); then the ingestor's transaction refuses the add.
const VerifiedLinkSQL = `SELECT link_id FROM account_node_links
	WHERE account_id = ?1 AND pubkey = ?2 AND status = 'active' AND tier = 'verified'`

// validSuccessionAdd checks an add's keys: two valid, different keys.
func validSuccessionAdd(c Command) bool {
	return antennaclaim.ValidPubKey(c.OldPubKey) && antennaclaim.ValidPubKey(c.PubKey) && c.OldPubKey != c.PubKey
}

// SuccessionShown reports whether one side of a succession may be named
// (key and name) to its own account (owner decision 2): never when the key
// is on a blacklist; when it is hidden by its name, only while the account
// holds an active verified link to it.
func SuccessionShown(blacklisted, nameHidden, verifiedLinked bool) bool {
	return !blacklisted && (!nameHidden || verifiedLinked)
}

// SuccessionCycle reports whether adding old→new closes a loop: whether new
// already leads to old through next (each key's successor in the account's
// records). The walk takes at most len(next) steps, so even a stored loop
// that does not reach old ends.
func SuccessionCycle(next map[string]string, old, new string) bool {
	cur := new
	for i := 0; i <= len(next); i++ {
		n, ok := next[cur]
		if !ok {
			return false
		}
		if n == old {
			return true
		}
		cur = n
	}
	return false
}
