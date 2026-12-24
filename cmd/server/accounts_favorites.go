package main

// Favorites on the account (#342 M2) — the read-only server side.
//
// The owner's "Keep my favorites on my account" switch and every change to
// the list are queued through accountWrite like every other account write
// (CSRF, session, the write windows, the queue); the ingestor applies them.
// GET /api/account serves the switch and, while it is on, the favorites:
// to that account only (readAccountFavorites is called from readAccount
// alone, and no other code reads the table). The status of a done "turn
// off" carries the keys it deleted, from the ingestor's result, to a
// session of that account only (deletedFavoritesFor).

import (
	"context"
	"database/sql"
	"log"
	"net/http"
	"strings"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// maxFavoritesBodyBytes caps POST /api/account/favorites: an "Add all" of
// HardMaxFavorites keys, 67 bytes each in JSON, with room to spare.
const maxFavoritesBodyBytes = 96 << 10

// AccountFavoritesRequest is POST /api/account/favorites: op "add" stars
// pubkey, "remove" clears it, "add-all" adds pubkeys to the account's list
// (this browser's stars, a union: it removes nothing).
type AccountFavoritesRequest struct {
	Op      string   `json:"op"`
	PubKey  string   `json:"pubkey,omitempty"`
	PubKeys []string `json:"pubkeys,omitempty"`
}

// AccountSyncRequest is POST /api/account/sync: favorites turns "Keep my
// favorites on my account" on or off. Off deletes the account's favorites.
type AccountSyncRequest struct {
	Favorites *bool `json:"favorites"`
}

// AccountSync is what the account keeps on the server for its devices.
type AccountSync struct {
	Favorites bool `json:"favorites"`
}

// POST /api/account/favorites
func (s *Server) handleAccountFavorites(w http.ResponseWriter, r *http.Request) {
	a := s.accountsSvc()
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountFavoritesRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxFavoritesBodyBytes), &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		switch body.Op {
		case "add":
			cmd.Op = account.OpFavoriteAdd
		case "remove":
			cmd.Op = account.OpFavoriteRemove
		case "add-all":
			cmd.Op = account.OpFavoritesAdd
			if len(body.PubKeys) > a.limits.MaxFavorites {
				writeError(w, http.StatusBadRequest, "too many favorites")
				return false
			}
		default:
			writeError(w, http.StatusBadRequest, "op must be add, remove or add-all")
			return false
		}
		cmd.PubKey = strings.ToLower(body.PubKey)
		for _, k := range body.PubKeys {
			cmd.PubKeys = append(cmd.PubKeys, strings.ToLower(k))
		}
		if cmd.Validate() != nil {
			writeError(w, http.StatusBadRequest, "invalid favorites")
			return false
		}
		return true
	}, nil)
}

// POST /api/account/sync
func (s *Server) handleAccountSync(w http.ResponseWriter, r *http.Request) {
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountSyncRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil || body.Favorites == nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		cmd.Op, cmd.SyncFavorites = account.OpSyncSet, body.Favorites
		return true
	}, nil)
}

// readAccountFavorites fills resp.Sync and resp.Favorites for the account
// aid itself: one read of the switch by primary key and, while it is on,
// one indexed read of at most maxFavorites keys, oldest first, with the
// batched hidden-name lookup (#743: a hidden node is left out, never
// written). A database an ingestor older than #342 made has no column or
// table: switched off.
func (s *Server) readAccountFavorites(ctx context.Context, aid string, resp *AccountResponse) error {
	a := s.accountsSvc()
	resp.Favorites = []string{}
	var on bool
	err := a.db.QueryRowContext(ctx, `SELECT sync_favorites = 1 FROM accounts WHERE account_id = ?`, aid).Scan(&on)
	if isMissingSyncFavoritesColumn(err) || err == sql.ErrNoRows {
		return nil
	}
	if err != nil || !on {
		return err
	}
	rows, err := a.db.QueryContext(ctx, `SELECT f.pubkey, COALESCE(n.name, '') FROM account_favorites f
		LEFT JOIN nodes n ON n.public_key = f.pubkey
		WHERE f.account_id = ? ORDER BY f.added_at, f.pubkey LIMIT ?`, aid, a.limits.MaxFavorites)
	if isMissingAccountTable(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer rows.Close()
	nodeNames := make(map[string]string)
	keys := []string{}
	for rows.Next() {
		var key, name string
		if err := rows.Scan(&key, &name); err != nil {
			return err
		}
		nodeNames[key] = name
		keys = append(keys, key)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	visible, err := s.visibleFavorites(ctx, keys, nodeNames)
	if err != nil {
		return err
	}
	resp.Sync.Favorites = true
	resp.Favorites = visible
	return nil
}

// visibleFavorites leaves out of keys the nodes the operator hides (#743):
// a blacklisted key, or a node whose name (nodeNames, when the caller read
// them, and the batched hidden-name lookup) starts with a hidden prefix.
func (s *Server) visibleFavorites(ctx context.Context, keys []string, nodeNames map[string]string) ([]string, error) {
	names, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		n := names[k]
		if nodeNames != nil {
			n = append(n, nodeNames[k])
		}
		if !identityHidden(s.cfg, k, n...) {
			out = append(out, k)
		}
	}
	return out, nil
}

// deletedFavoritesFor is what a done "turn off" deleted (review F1), for
// its request status: only to a session of that account, and without the
// nodes the operator hides, as GET /api/account serves them. nil otherwise;
// the session is read only for such a result, so no other status costs a
// read.
func (s *Server) deletedFavoritesFor(w http.ResponseWriter, r *http.Request, off *account.FavoritesOff) []string {
	if off == nil || len(off.Deleted) == 0 {
		return nil
	}
	sess, err := s.session(w, r)
	if err != nil || sess.claims.AccountID != off.AccountID {
		return nil
	}
	keys, err := s.visibleFavorites(r.Context(), off.Deleted, nil)
	if err != nil {
		log.Printf("[accounts] deleted favorites: %v", err)
		return nil
	}
	return keys
}

// isMissingSyncFavoritesColumn reports an accounts table from an ingestor
// older than #342 (it adds the column at start-up).
func isMissingSyncFavoritesColumn(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no such column: sync_favorites")
}
