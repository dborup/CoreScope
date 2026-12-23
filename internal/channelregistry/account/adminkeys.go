package account

// Admin keys and access lists (gateway phase 2; contract
// docs/specs/gateway-downlink.md §11, step 5).
//
// The admin console reports, per node, what it knows about the account's
// phase 2 keys (OpAdminKeyReport) and the last access list an admin session
// read from the node (OpAccessListReport). The server takes both only on the
// console's listener and queues them as account writes; the ingestor checks
// the account's active verified link again and stores them per account, at
// most adminKeysMax keys and one list per node. They are the account's own
// word, for display: other accounts never see them, and the console decides
// which keys it knows from its own records, never from these.

import "encoding/hex"

// Ops.
const (
	OpAdminKeyReport   = "admin-key-report"   // PubKey, AdminKey, KeyStatus: a phase 2 key's status on the node
	OpAccessListReport = "access-list-report" // PubKey, AccessList: the node's access list as an admin session read it
)

// Statuses of a reported key. The browser that made a key reports pending,
// enrolled and removal_requested; any browser of the account reports
// removed, once a list it read no longer has the key.
const (
	KeyPending          = "pending"
	KeyEnrolled         = "enrolled"
	KeyRemovalRequested = "removal_requested"
	KeyRemoved          = "removed"
)

// ValidKeyStatus accepts the four statuses.
func ValidKeyStatus(s string) bool {
	switch s {
	case KeyPending, KeyEnrolled, KeyRemovalRequested, KeyRemoved:
		return true
	}
	return false
}

// Access-list bounds. REQ_TYPE_GET_ACCESS_LIST answers with a 6-byte key
// prefix and the permissions byte of every entry whose permissions are not
// 0 (firmware examples/simple_repeater/MyMesh.cpp, handleRequest); at 24
// entries or more the answer no longer fits one packet and none is sent.
const (
	AccessPrefixBytes     = 6
	AccessEntryBytes      = AccessPrefixBytes + 1
	MaxAccessListEntries  = 23
	accessEntryHexLen     = 2 * AccessEntryBytes
	maxAccessListHexBytes = MaxAccessListEntries * accessEntryHexLen
)

// AccessEntry is one entry of an access list: the key's first six bytes in
// lowercase hex and its permissions byte.
type AccessEntry struct {
	Prefix string
	Perms  int
}

// ParseAccessList reads a list in its wire form: the entries of the answer
// (after its 4-byte tag), 7 bytes each, as lowercase hex. It accepts 1 to
// MaxAccessListEntries entries, none with permissions 0, and at least one
// admin: the session that read the list is one. A prefix may repeat, as two
// keys can share one; the reader matches each known key to one entry only.
func ParseAccessList(s string) ([]AccessEntry, bool) {
	if len(s) == 0 || len(s) > maxAccessListHexBytes || len(s)%accessEntryHexLen != 0 || !isLowerHex(s) {
		return nil, false
	}
	b, err := hex.DecodeString(s)
	if err != nil {
		return nil, false
	}
	out := make([]AccessEntry, 0, len(b)/AccessEntryBytes)
	admin := false
	for i := 0; i < len(b); i += AccessEntryBytes {
		p := int(b[i+AccessPrefixBytes])
		if p == 0 {
			return nil, false
		}
		admin = admin || AdminPerms(p)
		out = append(out, AccessEntry{Prefix: s[2*i : 2*i+2*AccessPrefixBytes], Perms: p})
	}
	if !admin {
		return nil, false
	}
	return out, true
}

// ValidAccessList reports whether s is a list ParseAccessList accepts.
func ValidAccessList(s string) bool {
	_, ok := ParseAccessList(s)
	return ok
}
