package main

// Admin keys and access lists (gateway phase 2; contract
// docs/specs/gateway-downlink.md §11, step 5) — the read-only server side.
//
// The admin console reports, per node, a phase 2 key's status
// (POST /api/console/nodes/{pubkey}/admin-keys) and the last access list an
// admin session read from the node (POST /api/console/nodes/{pubkey}/access-list).
// Both are taken only on the console's listener, under its session and its
// strict write check, for a node the account has an active verified link
// to, and queued as account writes (charged to the account's write
// windows); the ingestor checks the link again and stores them
// (cmd/ingestor/accounts_adminkeys.go).
//
// GET .../admin-keys, on the console's listener and on the main one for the
// account page, returns the account's own reports and its last list, each
// entry matched to a key the server knows of: MeshView's telemetry key, the
// account's companions, then the keys the account reported. A known key
// explains one entry only, so a second key planted under the same 6-byte
// prefix stays unexplained. The console matches its own key from its own
// records; these reports are the account's word, for display, and
// other accounts never see them.

import (
	"context"
	"database/sql"
	"log"
	"net/http"
	"strings"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// What explains an access-list entry (AccessListEntry.Known).
const (
	KnownTelemetry = "telemetry" // MeshView's telemetry key
	KnownCompanion = "companion" // one of the account's companions
	KnownReported  = "reported"  // a key the account reported (Status says which)
)

// AdminKeysResponse is GET .../admin-keys: the account's reports for one
// node. CoOwners says another account also owns the node, whose browsers'
// keys show here as unknown entries.
type AdminKeysResponse struct {
	Keys       []AdminKeyEntry   `json:"keys"`
	AccessList *AccessListReport `json:"accessList"`
	CoOwners   bool              `json:"coOwners"`
	Max        int               `json:"max"`
}

// AdminKeyEntry is one reported key: its status, when it was first reported
// and when this status was (Unix ms, the server's clock).
type AdminKeyEntry struct {
	Key        string `json:"key"`
	Status     string `json:"status"`
	FirstAt    int64  `json:"firstAt"`
	ReportedAt int64  `json:"reportedAt"`
}

// AccessListReport is the last access list an admin session of the account
// read from the node, and when it was reported (Unix ms).
type AccessListReport struct {
	ReadAt  int64             `json:"readAt"`
	Entries []AccessListEntry `json:"entries"`
}

// AccessListEntry is one entry of the list. Known is "" when no key the
// server knows of explains it. BackAfterRemoval marks a reported key that
// was reported removed before this list was read: a replayed enrollment
// after a reboot can bring a key back (§12).
type AccessListEntry struct {
	Prefix           string `json:"prefix"`
	Perms            int    `json:"perms"`
	Admin            bool   `json:"admin"`
	Known            string `json:"known"`
	Key              string `json:"key,omitempty"`
	Status           string `json:"status,omitempty"`
	BackAfterRemoval bool   `json:"backAfterRemoval"`
}

// AdminKeyReportRequest is POST .../admin-keys.
type AdminKeyReportRequest struct {
	Key    string `json:"key"`
	Status string `json:"status"`
}

// AccessListReportRequest is POST .../access-list: the answer's entries in
// wire form, 7 bytes each (a 6-byte key prefix and the permissions), as hex.
type AccessListReportRequest struct {
	Entries string `json:"entries"`
}

// consoleNodeRoute splits /api/console/nodes/{pubkey}/{what}; pk is
// lower-cased and not yet checked.
func consoleNodeRoute(path string) (pk, what string, ok bool) {
	rest, found := strings.CutPrefix(path, "/api/console/nodes/")
	if !found {
		return "", "", false
	}
	pk, what, found = strings.Cut(rest, "/")
	if !found || strings.Contains(what, "/") {
		return "", "", false
	}
	return strings.ToLower(pk), what, true
}

// handleConsoleNode serves /api/console/nodes/{pubkey}/admin-keys (GET,
// POST), /access-list (POST), /direct-observers (GET) and
// /explain-access-list (POST) on the console's listener.
func (s *Server) handleConsoleNode(w http.ResponseWriter, r *http.Request, c *consoleService) bool {
	pk, what, ok := consoleNodeRoute(r.URL.Path)
	if !ok {
		return false
	}
	switch {
	case what == "admin-keys" && r.Method == http.MethodGet:
		sess, ok := s.requireConsoleSession(w, r)
		if !ok {
			return true
		}
		s.writeAdminKeys(w, r, sess.claims.AccountID, pk)
	case what == "admin-keys" && r.Method == http.MethodPost:
		s.consoleAccountWrite(w, r, c, pk, func(cmd *account.Command) bool {
			var req AdminKeyReportRequest
			if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &req); err != nil ||
				!antennaclaim.ValidPubKey(strings.ToLower(req.Key)) || !account.ValidKeyStatus(req.Status) {
				writeError(w, http.StatusBadRequest, "invalid request body")
				return false
			}
			cmd.Op, cmd.AdminKey, cmd.KeyStatus = account.OpAdminKeyReport, strings.ToLower(req.Key), req.Status
			return true
		})
	case what == "access-list" && r.Method == http.MethodPost:
		s.consoleAccountWrite(w, r, c, pk, func(cmd *account.Command) bool {
			var req AccessListReportRequest
			if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &req); err != nil ||
				!account.ValidAccessList(strings.ToLower(req.Entries)) {
				writeError(w, http.StatusBadRequest, "invalid request body")
				return false
			}
			cmd.Op, cmd.AccessList = account.OpAccessListReport, strings.ToLower(req.Entries)
			return true
		})
	case what == "direct-observers" && r.Method == http.MethodGet:
		s.handleConsoleDirectObservers(w, r, pk)
	case what == "explain-access-list" && r.Method == http.MethodPost:
		s.handleConsoleExplainAccessList(w, r, c, pk)
	default:
		return false
	}
	return true
}

// consoleAccountWrite is an account write from the admin console: its
// strict write check, its session, a node the account has an active
// verified link to, then the shared queue step (charged to the account's
// write windows). build reads the body and fills the op's fields.
func (s *Server) consoleAccountWrite(w http.ResponseWriter, r *http.Request, c *consoleService, pk string,
	build func(cmd *account.Command) bool) {
	if !consoleWrite(r, c.settings.Origin.Origin, true) {
		writeError(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	sess, ok := s.requireConsoleSession(w, r)
	if !ok {
		return
	}
	if !antennaclaim.ValidPubKey(pk) {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return
	}
	if !s.requireOwned(w, r, sess.claims.AccountID, pk, true) {
		return
	}
	s.queueAccountCommand(w, sess, false, func(cmd *account.Command) bool {
		cmd.PubKey = pk
		return build(cmd)
	}, nil)
}

// GET /api/console/requests/{requestId} on the console's listener: the
// status of a queued report, under the console's session.
func (s *Server) handleConsoleRequestStatus(w http.ResponseWriter, r *http.Request) bool {
	id, found := strings.CutPrefix(r.URL.Path, "/api/console/requests/")
	if !found || r.Method != http.MethodGet {
		return false
	}
	if _, ok := s.requireConsoleSession(w, r); !ok {
		return true
	}
	if !channelregistry.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid request id")
		return true
	}
	s.writeQueuedAccountStatus(w, r, id)
	return true
}

// GET /api/account/nodes/{pubkey}/admin-keys on the main listener, for the
// account page. 404 unless the admin console is configured.
func (s *Server) handleAccountAdminKeys(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	if !s.accountsSvc().enabled || !s.consoleSvc().enabled {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	if s.gatewayClosed(w, r, s.gatewaySvc(), sess.claims.AccountID) {
		return
	}
	pk, ok := linkPubKey(w, r)
	if !ok {
		return
	}
	s.writeAdminKeys(w, r, sess.claims.AccountID, pk)
}

// writeAdminKeys answers the account's reports for pk: 404 unless the
// account has an active verified link to it.
func (s *Server) writeAdminKeys(w http.ResponseWriter, r *http.Request, aid, pk string) {
	if !antennaclaim.ValidPubKey(pk) {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return
	}
	if !s.requireOwned(w, r, aid, pk, true) {
		return
	}
	resp, err := s.adminKeysOf(r.Context(), aid, pk)
	if err != nil {
		log.Printf("[accounts] admin keys read failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the admin keys")
		return
	}
	writeJSON(w, resp)
}

// adminKeysOf reads the account's reports for pk and matches the list's
// entries to the keys the server knows of.
func (s *Server) adminKeysOf(ctx context.Context, aid, pk string) (AdminKeysResponse, error) {
	resp := AdminKeysResponse{Keys: []AdminKeyEntry{}, Max: s.gatewaySvc().limits.AdminKeysMax}
	db := s.accountsSvc().db
	rows, err := db.QueryContext(ctx, `SELECT admin_key, status, first_at, reported_at FROM account_admin_keys
		WHERE account_id = ? AND pubkey = ? ORDER BY first_at, admin_key`, aid, pk)
	if isMissingAccountTable(err) {
		return resp, nil
	}
	if err != nil {
		return resp, err
	}
	for rows.Next() {
		var k AdminKeyEntry
		if err := rows.Scan(&k.Key, &k.Status, &k.FirstAt, &k.ReportedAt); err != nil {
			rows.Close()
			return resp, err
		}
		resp.Keys = append(resp.Keys, k)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return resp, err
	}
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM account_node_links
		WHERE pubkey = ? AND status = 'active' AND account_id <> ?)`, pk, aid).Scan(&resp.CoOwners); err != nil {
		return resp, err
	}
	var entries string
	var readAt int64
	err = db.QueryRowContext(ctx, `SELECT entries, read_at FROM account_access_lists WHERE account_id = ? AND pubkey = ?`,
		aid, pk).Scan(&entries, &readAt)
	if err == sql.ErrNoRows || isMissingAccountTable(err) {
		return resp, nil
	}
	if err != nil {
		return resp, err
	}
	list, ok := account.ParseAccessList(entries)
	if !ok {
		return resp, nil // the ingestor stored only valid lists
	}
	known, err := s.knownAdminKeys(ctx, aid, resp.Keys)
	if err != nil {
		return resp, err
	}
	resp.AccessList = &AccessListReport{ReadAt: readAt, Entries: explainAccessList(list, known, readAt)}
	return resp, nil
}

// knownKey is a key the server knows of, in the order they explain entries.
type knownKey struct {
	key, known string
	report     *AdminKeyEntry
}

func (s *Server) knownAdminKeys(ctx context.Context, aid string, reported []AdminKeyEntry) ([]knownKey, error) {
	var out []knownKey
	tk, err := s.db.GatewayTelemetryKey(ctx)
	if err != nil {
		return nil, err
	}
	if tk != "" {
		out = append(out, knownKey{key: tk, known: KnownTelemetry})
	}
	rows, err := s.accountsSvc().db.QueryContext(ctx, `SELECT pubkey FROM account_identities WHERE account_id = ? ORDER BY added_at, pubkey`, aid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pk string
		if err := rows.Scan(&pk); err != nil {
			return nil, err
		}
		out = append(out, knownKey{key: strings.ToLower(pk), known: KnownCompanion})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range reported {
		out = append(out, knownKey{key: reported[i].Key, known: KnownReported, report: &reported[i]})
	}
	return out, nil
}

// explainAccessList matches each entry, in list order, to the first known
// key with its prefix that explains no earlier entry.
func explainAccessList(list []account.AccessEntry, known []knownKey, readAt int64) []AccessListEntry {
	used := make([]bool, len(known))
	out := make([]AccessListEntry, 0, len(list))
	for _, e := range list {
		x := AccessListEntry{Prefix: e.Prefix, Perms: e.Perms, Admin: account.AdminPerms(e.Perms)}
		for i, k := range known {
			if used[i] || !strings.HasPrefix(k.key, e.Prefix) {
				continue
			}
			used[i] = true
			x.Known, x.Key = k.known, k.key
			if k.report != nil {
				x.Status = k.report.Status
				x.BackAfterRemoval = k.report.Status == account.KeyRemoved && k.report.ReportedAt < readAt
			}
			break
		}
		out = append(out, x)
	}
	return out
}
