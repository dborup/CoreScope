package main

// Successions (#1340, owner part, M1) — the read-only server side: "my new
// node replaces my old one". Every write is a command in the account queue
// (#1283); the ingestor applies it (cmd/ingestor/accounts_successions.go)
// and the rules both share are in internal/channelregistry/account
// (succession.go).
//
// The add is queued only when the account holds an active verified link to
// both keys and neither is on a blacklist (owner decisions 1 and 2); every
// other case, a node that is unknown, another account's, linked only
// self-reported or blacklisted, gets one identical 404. A remove names the
// record by its id: 404 unless it is the account's own; never charged
// (account.SkipsWriteBudget).
//
// GET /api/account carries the account's records and the candidates for
// the old key: a node hidden by its name is named to its own account only
// while the account holds an active verified link to it, a blacklisted node
// never (account.SuccessionShown); a side that may not be named carries no
// key and no name. Nothing about a record reaches any other answer (owner
// decision 3).

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"sort"
	"strings"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// AccountSuccessionRequest is POST /api/account/successions: OldPubKey was
// replaced by NewPubKey.
type AccountSuccessionRequest struct {
	OldPubKey string `json:"oldPubkey"`
	NewPubKey string `json:"newPubkey"`
}

// AccountSuccessionNode is one side of a record, or a candidate for the old
// side, as its own account sees it. A side that may not be named
// (account.SuccessionShown) is empty: the page says "an earlier node".
type AccountSuccessionNode struct {
	PubKey   string `json:"pubkey,omitempty"`
	Name     string `json:"name,omitempty"`
	Role     string `json:"role,omitempty"`
	LastSeen string `json:"lastSeen,omitempty"`
	// Hidden: the node hides itself by its name; only this account sees it.
	Hidden bool `json:"hidden,omitempty"`
	// Gone: neither nodes nor inactive_nodes holds the key any more.
	Gone bool `json:"gone,omitempty"`
}

// AccountSuccession is one record: Old was replaced by New.
type AccountSuccession struct {
	ID        string                `json:"id"`
	Old       AccountSuccessionNode `json:"old"`
	New       AccountSuccessionNode `json:"new"`
	CreatedAt int64                 `json:"createdAt"`
}

// successionBlacklisted is decision 2's "never": a key on the node or the
// observer blacklist.
func (s *Server) successionBlacklisted(pk string) bool {
	return s.cfg != nil && (s.cfg.IsBlacklisted(pk) || s.cfg.IsObserverBlacklisted(pk))
}

// successionProven reports whether account aid may name pk in a record:
// an active verified link (account.VerifiedLinkSQL) and no blacklist. The
// ingestor checks the same again in the add's transaction.
func (s *Server) successionProven(ctx context.Context, aid, pk string) (bool, error) {
	var id string
	err := s.accountsSvc().db.QueryRowContext(ctx, account.VerifiedLinkSQL, aid, pk).Scan(&id)
	if err == sql.ErrNoRows || isMissingAccountTable(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return !s.successionBlacklisted(pk), nil
}

// POST /api/account/successions
func (s *Server) handleAccountSuccessionAdd(w http.ResponseWriter, r *http.Request) {
	s.accountWrite(w, r, true, false, func(cmd *account.Command) bool {
		var body AccountSuccessionRequest
		if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false
		}
		old, new := strings.ToLower(body.OldPubKey), strings.ToLower(body.NewPubKey)
		if !antennaclaim.ValidPubKey(old) || !antennaclaim.ValidPubKey(new) || old == new {
			writeError(w, http.StatusBadRequest, "oldPubkey and newPubkey must be two different public keys")
			return false
		}
		// Both checks always run, so the work does not depend on which key
		// failed.
		okOld, errOld := s.successionProven(r.Context(), cmd.AccountID, old)
		okNew, errNew := s.successionProven(r.Context(), cmd.AccountID, new)
		if errOld != nil || errNew != nil {
			log.Printf("[accounts] succession check failed: %v %v", errOld, errNew)
			writeError(w, http.StatusInternalServerError, "could not read the links")
			return false
		}
		if !okOld || !okNew {
			writeError(w, http.StatusNotFound, "Not found")
			return false
		}
		cmd.Op, cmd.OldPubKey, cmd.PubKey = account.OpSuccessionAdd, old, new
		return true
	}, nil)
}

// DELETE /api/account/successions/{id}: never charged to a write window.
func (s *Server) handleAccountSuccessionRemove(w http.ResponseWriter, r *http.Request) {
	s.accountWrite(w, r, false, false, func(cmd *account.Command) bool {
		id := mux.Vars(r)["id"]
		if !account.ValidAccountID(id) {
			writeError(w, http.StatusBadRequest, "invalid record id")
			return false
		}
		var n int
		err := s.accountsSvc().db.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM account_node_successions
			WHERE succession_id = ? AND account_id = ?`, id, cmd.AccountID).Scan(&n)
		if err != nil && !isMissingAccountTable(err) {
			log.Printf("[accounts] succession read failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not read the record")
			return false
		}
		if n == 0 {
			writeError(w, http.StatusNotFound, "Not found")
			return false
		}
		cmd.Op, cmd.SuccessionID = account.OpSuccessionRemove, id
		return true
	}, nil)
}

// successionNodeInfo is what nodes ∪ inactive_nodes hold for a key.
type successionNodeInfo struct {
	name, role, lastSeen string
	stored               bool
}

// readSuccessions fills the account's records and the candidates for the
// old key. Bounded reads: the records (at most HardMaxSuccessions, by
// idx_successions_old), the verified links (ownedNodes, at most
// maxLinkedNodes), then one bulk name read and one hidden-name lookup for
// the keys of both, and for keys no longer stored the account's own My
// nodes names (goneNameHints).
func (s *Server) readSuccessions(ctx context.Context, aid string, resp *AccountResponse) error {
	a := s.accountsSvc()
	resp.Successions, resp.SuccessionCandidates = []AccountSuccession{}, []AccountSuccessionNode{}
	rows, err := a.db.QueryContext(ctx, `SELECT succession_id, old_pubkey, new_pubkey, created_at FROM account_node_successions
		WHERE account_id = ? ORDER BY created_at, succession_id LIMIT ?`, aid, account.HardMaxSuccessions)
	if isMissingAccountTable(err) {
		rows, err = nil, nil
	}
	if err != nil {
		return err
	}
	type rec struct {
		id, old, new string
		created      int64
	}
	var recs []rec
	if rows != nil {
		for rows.Next() {
			var x rec
			if err := rows.Scan(&x.id, &x.old, &x.new, &x.created); err != nil {
				rows.Close()
				return err
			}
			recs = append(recs, x)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
	}
	verified, err := a.ownedNodes(ctx, aid)
	if err != nil {
		return err
	}
	if len(recs) == 0 && len(verified) == 0 {
		return nil
	}
	seen := map[string]bool{}
	keys := []string{}
	add := func(pk string) {
		pk = strings.ToLower(pk)
		if !seen[pk] {
			seen[pk] = true
			keys = append(keys, pk)
		}
	}
	for _, x := range recs {
		add(x.old)
		add(x.new)
	}
	for pk := range verified {
		add(pk)
	}
	info, err := s.successionNodeInfo(ctx, keys)
	if err != nil {
		return err
	}
	hidden, err := s.hiddenIdentityNames(ctx, keys)
	if err != nil {
		return err
	}
	hints, err := s.goneNameHints(ctx, aid, keys, info)
	if err != nil {
		return err
	}
	// side is pk as its own account may see it; ok is false for a side
	// that may not be named.
	side := func(pk string) (AccountSuccessionNode, bool) {
		pk = strings.ToLower(pk)
		in := info[pk]
		nameHidden := false
		for _, nm := range append(hidden[pk], in.name, hints[pk]) {
			nameHidden = nameHidden || s.cfg.IsNameHidden(nm)
		}
		if !account.SuccessionShown(s.successionBlacklisted(pk), nameHidden, verified[pk]) {
			return AccountSuccessionNode{}, false
		}
		return AccountSuccessionNode{PubKey: pk, Name: in.name, Role: in.role, LastSeen: in.lastSeen, Hidden: nameHidden, Gone: !in.stored}, true
	}
	for _, x := range recs {
		o, _ := side(x.old)
		n, _ := side(x.new)
		resp.Successions = append(resp.Successions, AccountSuccession{ID: x.id, Old: o, New: n, CreatedAt: x.created})
	}
	for pk := range verified {
		if c, ok := side(pk); ok {
			resp.SuccessionCandidates = append(resp.SuccessionCandidates, c)
		}
	}
	sort.Slice(resp.SuccessionCandidates, func(i, j int) bool {
		ci, cj := resp.SuccessionCandidates[i], resp.SuccessionCandidates[j]
		if ci.Name != cj.Name {
			return ci.Name < cj.Name
		}
		return ci.PubKey < cj.PubKey
	})
	return nil
}

// goneNameHints reads, for the keys neither nodes nor inactive_nodes holds
// any more, the name account aid's own My nodes list keeps for them
// (name_hint). Such a key has lost the name it hid itself with; when the
// account's own entry still shows a hidden name, the key counts as hidden
// (review F5 of PR#2008). Another account's entries are never read. No
// query when no key is gone or no hidden-name prefix is set; otherwise one
// read of at most maxMyNodes rows, by the primary key (account_id, pubkey).
func (s *Server) goneNameHints(ctx context.Context, aid string, keys []string, info map[string]successionNodeInfo) (map[string]string, error) {
	if len(s.cfg.EnforcedHiddenNamePrefixes()) == 0 {
		return nil, nil
	}
	var gone []string
	for _, pk := range keys {
		if !info[pk].stored {
			gone = append(gone, pk)
		}
	}
	if len(gone) == 0 {
		return nil, nil
	}
	arg, err := json.Marshal(gone)
	if err != nil {
		return nil, err
	}
	rows, err := s.accountsSvc().db.QueryContext(ctx, `SELECT pubkey, COALESCE(name_hint, '') FROM account_my_nodes
		WHERE account_id = ? AND pubkey IN (SELECT value FROM json_each(?))`, aid, string(arg))
	if isMissingAccountTable(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]string, len(gone))
	for rows.Next() {
		var pk, hint string
		if err := rows.Scan(&pk, &hint); err != nil {
			return nil, err
		}
		out[pk] = hint
	}
	return out, rows.Err()
}

// successionNodeInfo reads the name, role and last advert of keys from
// nodes and, when the table exists, inactive_nodes (a named nodes row wins):
// one statement over a JSON array of keys, each joined by primary key.
func (s *Server) successionNodeInfo(ctx context.Context, keys []string) (map[string]successionNodeInfo, error) {
	out := make(map[string]successionNodeInfo, len(keys))
	arg, err := json.Marshal(keys)
	if err != nil {
		return nil, err
	}
	hasInactive, err := s.hasInactiveNodesTable(ctx)
	if err != nil {
		return nil, err
	}
	q := `SELECT j.value, COALESCE(n.name, ''), COALESCE(n.role, ''), COALESCE(n.last_seen, ''), n.public_key IS NOT NULL
		FROM json_each(?) j LEFT JOIN nodes n ON n.public_key = j.value`
	if hasInactive {
		q = `SELECT j.value, COALESCE(NULLIF(n.name, ''), i.name, ''), COALESCE(NULLIF(n.role, ''), i.role, ''),
			COALESCE(NULLIF(n.last_seen, ''), i.last_seen, ''), n.public_key IS NOT NULL OR i.public_key IS NOT NULL
		FROM json_each(?) j LEFT JOIN nodes n ON n.public_key = j.value LEFT JOIN inactive_nodes i ON i.public_key = j.value`
	}
	rows, err := s.accountsSvc().db.QueryContext(ctx, q, string(arg))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		var in successionNodeInfo
		if err := rows.Scan(&pk, &in.name, &in.role, &in.lastSeen, &in.stored); err != nil {
			return nil, err
		}
		out[pk] = in
	}
	return out, rows.Err()
}
