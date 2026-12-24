package account

import "github.com/meshcore-analyzer/channelregistry/antennaclaim"

// Favorites on the account (#342 M2). Off by default per account: the
// switch (accounts.sync_favorites) is turned on and off by OpSyncSet, and
// the ingestor refuses every favorites write while it is off. Writes name
// single nodes, so changes from two devices to different nodes never
// conflict; for the same node the change the ingestor applies last (queue
// order: when the server received it) wins. Nothing removes a favorite it
// does not name: the browser's "Add all" is a union (OpFavoritesAdd), never
// a replacement, so a star set on another device in the meantime stays.
const (
	OpFavoriteAdd    = "favorite-add"    // star one node (PubKey)
	OpFavoriteRemove = "favorite-remove" // clear one node's star (PubKey)
	OpFavoritesAdd   = "favorites-add"   // add this browser's stars (PubKeys), a union
	OpSyncSet        = "sync-set"        // the switch (SyncFavorites); off deletes the account's favorites
)

// FavoritesOff is what turning favorites off deleted (#342 M2 review F1):
// the account's keys, oldest first, at most maxFavorites of them (the list
// GET /api/account serves). The browser that turned the switch off keeps
// them as its own stars, including any another device added after this
// browser last read the account. The server hands Deleted only to a
// session of AccountID.
type FavoritesOff struct {
	AccountID string   `json:"accountId"`
	Deleted   []string `json:"deleted"`
}

// Favorites bounds: accounts.maxFavorites, each entry a 64-hex key.
const (
	DefaultMaxFavorites = 200
	HardMaxFavorites    = 1000
)

// validFavoriteKeys accepts 1 to HardMaxFavorites distinct valid keys.
func validFavoriteKeys(keys []string) bool {
	if len(keys) == 0 || len(keys) > HardMaxFavorites {
		return false
	}
	seen := make(map[string]bool, len(keys))
	for _, k := range keys {
		if !antennaclaim.ValidPubKey(k) || seen[k] {
			return false
		}
		seen[k] = true
	}
	return true
}
