package main

import (
	"context"
	"log"
	"net/http"
	"strings"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// Companion Scouts (channelregistry/account scout.go), the server's reads of
// a key's observer row. Each is one lookup by the observers' primary key,
// both spellings of the id (ids are stored as their topics spell them), on
// a link code, a sign-in, a redeem, a companion add, the account page or
// the node page of a companion; never per packet. Without the gateway
// schema no key is a Scout.

// scoutNow reports whether pk's observer reports a downlink state now: the
// link rule's Scout.
func (s *Server) scoutNow(ctx context.Context, pk string) (bool, error) {
	if s.db == nil || !s.db.hasGateway() {
		return false, nil
	}
	var yes bool
	err := s.db.conn.QueryRowContext(ctx, account.ScoutNowSQL, strings.ToUpper(pk), strings.ToLower(pk)).Scan(&yes)
	return yes, err
}

// scoutSignInBlocked reports whether pk's observer reported a downlink state
// within ScoutSignInBlockDays of nowMs: such a key does not sign in and is
// not added as a companion.
func (s *Server) scoutSignInBlocked(ctx context.Context, pk string, nowMs int64) (bool, error) {
	if s.db == nil || !s.db.hasGateway() {
		return false, nil
	}
	var yes bool
	err := s.db.conn.QueryRowContext(ctx, account.ScoutSinceSQL(s.db.hasGatewaySeen()),
		strings.ToUpper(pk), strings.ToLower(pk), account.ScoutSignInCutoff(nowMs)).Scan(&yes)
	return yes, err
}

// scoutSignInBlockedAmong is the keys among pks (lower-case hex: an
// account's companions, at most HardMaxIdentities) whose sign-in is
// blocked.
func (s *Server) scoutSignInBlockedAmong(ctx context.Context, pks []string, nowMs int64) (map[string]bool, error) {
	if s.db == nil || !s.db.hasGateway() {
		return map[string]bool{}, nil
	}
	return s.scoutsAmong(ctx, pks, account.ScoutSeenColumn(s.db.hasGatewaySeen())+` >= ?`, account.ScoutSignInCutoff(nowMs))
}

// scoutNowAmong is the keys among pks (lower-case hex: the companions of an
// account's My nodes, at most maxMyNodes) that are Scouts now, so the link
// page offers them.
func (s *Server) scoutNowAmong(ctx context.Context, pks []string) (map[string]bool, error) {
	return s.scoutsAmong(ctx, pks, `downlink_state IS NOT NULL`)
}

// scoutsAmong is the keys among pks whose observer row matches cond (with
// its args): one read by the primary key, both spellings of each id.
func (s *Server) scoutsAmong(ctx context.Context, pks []string, cond string, condArgs ...interface{}) (map[string]bool, error) {
	out := map[string]bool{}
	if len(pks) == 0 || s.db == nil || !s.db.hasGateway() {
		return out, nil
	}
	args := make([]interface{}, 0, 2*len(pks)+len(condArgs))
	for _, pk := range pks {
		args = append(args, strings.ToUpper(pk), strings.ToLower(pk))
	}
	args = append(args, condArgs...)
	in := strings.TrimSuffix(strings.Repeat("?, ", 2*len(pks)), ", ")
	rows, err := s.db.conn.QueryContext(ctx, `SELECT id FROM observers WHERE id IN (`+in+`) AND `+cond, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[strings.ToLower(id)] = true
	}
	return out, rows.Err()
}

// scoutAddRefused answers 409 with the Scout refusal (or a 500) and returns
// true when pk is blocked from signing in. It answers any signed-in
// account, before a proof; whether a key reports a downlink state is
// public on the observers list already, so the reason adds nothing to it.
func (s *Server) scoutAddRefused(w http.ResponseWriter, r *http.Request, pk string) bool {
	blocked, err := s.scoutSignInBlocked(r.Context(), pk, s.accountsSvc().now().UnixMilli())
	if err != nil {
		log.Printf("[accounts] Scout lookup failed: %v", err)
		writeError(w, http.StatusInternalServerError, "could not read the node")
		return true
	}
	if blocked {
		writeError(w, http.StatusConflict, account.IdentityRefusalText(account.RefusalScout))
	}
	return blocked
}
