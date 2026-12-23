package main

// The admin console's node list (gateway phase 2; contract
// docs/specs/gateway-downlink.md §11).

import (
	"context"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// ConsoleNodesResponse lists the repeaters the console can administer: the
// account's active verified links to a node whose adverts call it a
// repeater, oldest link first. Name is the node's advertised name, which
// its owner chooses; the console shows it as text only.
type ConsoleNodesResponse struct {
	Nodes []ConsoleNode `json:"nodes"`
}

// ConsoleNode is one repeater in ConsoleNodesResponse.
type ConsoleNode struct {
	PubKey string `json:"pubkey"`
	Name   string `json:"name"`
}

// GET /api/console/nodes on the console's listener, under its session.
func (s *Server) handleConsoleNodes(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.requireConsoleSession(w, r)
	if !ok {
		return
	}
	nodes, err := s.consoleNodes(r.Context(), sess.claims.AccountID)
	if err != nil {
		log.Printf("[console] node list failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the nodes")
		return
	}
	writeJSON(w, ConsoleNodesResponse{Nodes: nodes})
}

// consoleNodes reads one account's links, at most MaxLinkedNodes of them.
// The role test is normalizeRole's, as the gateway's isRepeater applies it.
func (s *Server) consoleNodes(ctx context.Context, aid string) ([]ConsoleNode, error) {
	a := s.accountsSvc()
	nodes := []ConsoleNode{}
	rows, err := a.db.QueryContext(ctx, `SELECT l.pubkey, COALESCE(n.name, '') FROM account_node_links l
		JOIN nodes n ON n.public_key = l.pubkey
		WHERE l.account_id = ? AND l.status = 'active' AND l.tier = 'verified' AND LOWER(TRIM(n.role)) = 'repeater'
		ORDER BY l.created_at, l.pubkey LIMIT ?`, aid, a.limits.MaxLinkedNodes)
	if isMissingAccountTable(err) {
		return nodes, nil
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var n ConsoleNode
		if err := rows.Scan(&n.PubKey, &n.Name); err != nil {
			return nil, err
		}
		nodes = append(nodes, n)
	}
	return nodes, rows.Err()
}

// ConsoleDirectObserversResponse is GET
// /api/console/nodes/{pubkey}/direct-observers: the observers that received
// the node's own transmission, as its health lists them (HeardDirectObserver,
// most receptions first). The console offers those that also offer downlink
// (MeshSession.candidates), since a session's PATH asks the node to answer
// with no hops (§11, step 2).
type ConsoleDirectObserversResponse struct {
	Observers []HeardDirectObserver `json:"observers"`
}

// ConsoleExplainedAccessList is POST
// /api/console/nodes/{pubkey}/explain-access-list: a list the console has
// just read, each entry matched as GET .../admin-keys matches the stored one
// (explainAccessList), with nothing stored. The console matches its own key
// from its own state; CoOwners as in AdminKeysResponse.
type ConsoleExplainedAccessList struct {
	Entries  []AccessListEntry `json:"entries"`
	CoOwners bool              `json:"coOwners"`
}

// consoleOwnedNode is the shared start of the node routes below: the
// console's session, a node key, and the account's active verified link to
// it (404 otherwise, so a non-owner learns nothing more).
func (s *Server) consoleOwnedNode(w http.ResponseWriter, r *http.Request, pk string) (string, bool) {
	sess, ok := s.requireConsoleSession(w, r)
	if !ok {
		return "", false
	}
	if !antennaclaim.ValidPubKey(pk) {
		writeError(w, http.StatusBadRequest, "invalid public key")
		return "", false
	}
	if !s.requireOwned(w, r, sess.claims.AccountID, pk, true) {
		return "", false
	}
	return sess.claims.AccountID, true
}

// GET /api/console/nodes/{pubkey}/direct-observers on the console's listener.
// A hidden node answers 404 as its health does; hidden observers are left
// out as on its health.
func (s *Server) handleConsoleDirectObservers(w http.ResponseWriter, r *http.Request, pk string) {
	if _, ok := s.consoleOwnedNode(w, r, pk); !ok {
		return
	}
	if s.cfg.IsBlacklisted(pk) || s.isPubkeyHidden(pk) {
		writeError(w, http.StatusNotFound, "Not found")
		return
	}
	direct := []HeardDirectObserver{}
	if s.store != nil {
		direct = s.store.DirectObservers(pk)
	}
	hidden, err := s.heardByHiddenFilter(r.Context(), heardByIDs(nil, direct, nil))
	if err != nil {
		log.Printf("[console] direct observers visibility(%s): %v", pk, err)
		writeError(w, http.StatusInternalServerError, "observer visibility lookup failed")
		return
	}
	direct, _ = visibleHeardBy(direct, nil, hidden)
	writeJSON(w, ConsoleDirectObserversResponse{Observers: direct})
}

// POST /api/console/nodes/{pubkey}/explain-access-list {entries} on the
// console's listener, under its strict write check. A read: it stores
// nothing and is charged to no window.
func (s *Server) handleConsoleExplainAccessList(w http.ResponseWriter, r *http.Request, c *consoleService, pk string) {
	if !consoleWrite(r, c.settings.Origin.Origin, true) {
		writeError(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	aid, ok := s.consoleOwnedNode(w, r, pk)
	if !ok {
		return
	}
	var req AccessListReportRequest
	err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxAccountBodyBytes), &req)
	list, valid := account.ParseAccessList(strings.ToLower(req.Entries))
	if err != nil || !valid {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	keys, err := s.adminKeysOf(r.Context(), aid, pk)
	var known []knownKey
	if err == nil {
		known, err = s.knownAdminKeys(r.Context(), aid, keys.Keys)
	}
	if err != nil {
		log.Printf("[console] access list match failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the admin keys")
		return
	}
	writeJSON(w, ConsoleExplainedAccessList{Entries: explainAccessList(list, known, time.Now().UnixMilli()), CoOwners: keys.CoOwners})
}
