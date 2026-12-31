package main

// Owner antenna-height claims (#789 M2a) and station details (#898) — the
// writer side.
//
// The read-only server issues a claim (a random code bound to one public key
// and one height, or a clear) as a command file in the antenna-claim queue.
// This file turns it into a node_antenna_claims row and keeps the pending
// claims in a bounded in-memory map. At advert ingest, an advert that is new
// (not a re-received copy: same content hash) and whose ed25519 signature
// verified is looked up in that map by its full public key, and a pending
// code found as a whole token in the on-air part of its name proves the claim.
// The code is then used up.
//
// Why nobody else can prove it: the signature covers the name, so the advert
// must come from the key holder or the node's admin CLI; the code is drawn
// from crypto/rand after the claim was issued, so no earlier advert carries
// it; a re-received or replayed advert has the same content hash and is never
// new. No advert timestamp or observer time is trusted.
//
// The ingestor knows nothing about hidden identities (#743): the server
// refuses to issue claims for hidden nodes and never serves their heights.
//
// #898: one claim carries a height part, a details part or both, each a set
// or an explicit clear (height_op, details_op). Approval is all-or-nothing;
// approving a claim retires on older approved claims only the parts it
// carries (the in-force flags). The admin contact lives in
// node_claim_admin_contacts and, like contact_public, exists only while
// antennaclaim.ContactLiveSQL holds: every other transition deletes it in
// the same transaction, and every prune sweeps orphans.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// User-facing outcomes, returned verbatim in the request status.
var (
	errTooManyClaims     = errors.New("too many antenna height claims are waiting, please try again later")
	errTooManyNodeClaims = errors.New("this node already has the maximum number of claims waiting for an advert")
	errClaimNotFound     = errors.New("claim not found")
	errClaimExpired      = errors.New("the request expired before it could be processed")
	errClaimStorage      = errors.New("the claim could not be saved")
)

// errClaimConflict is a decision on a claim that is not in a status it
// applies to.
type errClaimConflict struct{ status string }

func (e errClaimConflict) Error() string { return "claim is " + e.status }

// pendingClaim is one claim waiting for its advert.
type pendingClaim struct {
	id        string
	code      string
	expiresAt int64 // Unix ms
	// clearOnly: every part the claim carries is a clear, so it needs no
	// proof position (antennaclaim.ClearOnlySQL).
	clearOnly bool
}

func (pc pendingClaim) pendingID() string       { return pc.id }
func (pc pendingClaim) pendingCode() string     { return pc.code }
func (pc pendingClaim) pendingExpiresAt() int64 { return pc.expiresAt }

// autoApproval is which proven, unflagged claims are approved without an
// administrator: proven covers claims that set no station details
// (autoApproveProven), details the claims that do (autoApproveDetails with
// detailsEnabled, #1007). The two are independent.
type autoApproval struct {
	proven, details bool
}

type antennaClaimRunner struct {
	store  *Store
	queue  *channelregistry.Queue
	limits antennaclaim.Limits
	auto   autoApproval
	now    func() time.Time
	// photos are the station photo switch and caps (#1017 M5).
	photos photoPolicy

	mu sync.Mutex
	// pending maps a public key to its pending claims: at most
	// MaxPendingPerNode each and MaxPending in all, both enforced when a
	// claim is inserted. A new claim goes in just before its commit
	// (#1999); rebuilt from the table after every pass that changed it.
	pending pendingCodes[pendingClaim]
	loaded  bool
}

func newAntennaClaimRunner(store *Store, cfg *antennaclaim.Config) *antennaClaimRunner {
	if cfg != nil && cfg.AutoApproveDetails && !cfg.DetailsRequested() {
		log.Printf("[antenna-claims] WARNING: antennaClaims.autoApproveDetails is set but has no effect without antennaClaims.detailsEnabled")
	}
	autoPhotos := cfg.PhotoAutoApproveRequested() && cfg.PhotosRequested()
	switch {
	case autoPhotos:
		log.Printf("[antenna-claims] WARNING: antennaClaims.photos.autoApproveVerified is on: photos uploaded by verified owners are shown without review (GET /api/admin/antenna-claims/photos?auto=1 lists them)")
	case cfg.PhotoAutoApproveRequested():
		log.Printf("[antenna-claims] WARNING: antennaClaims.photos.autoApproveVerified is set but has no effect while station photos are off")
	}
	return &antennaClaimRunner{
		store:   store,
		queue:   channelregistry.NewQueue(antennaclaim.QueueDir(store.path)),
		limits:  cfg.Limits(),
		auto:    autoApproval{proven: cfg.AutoApprove(), details: cfg.AutoApproveDetailsOn()},
		photos:  photoPolicy{on: cfg.PhotosRequested(), limits: cfg.PhotoLimits(), autoApprove: autoPhotos},
		now:     time.Now,
		pending: pendingCodes[pendingClaim]{},
	}
}

// newIngestorAntennaClaimRunner is the runner main starts: the
// antennaClaims runner with the photo auto-approval guards taken from the
// rest of the ingestor config (#1304 M4: nodeBlacklist for F16,
// accounts.probationHours for Q9), as for the accounts runner.
func newIngestorAntennaClaimRunner(store *Store, cfg *Config) *antennaClaimRunner {
	r := newAntennaClaimRunner(store, cfg.AntennaClaims)
	r.photos.guards = &photoGuards{blacklisted: cfg.IsNodeBlacklisted, probation: cfg.Accounts.Limits().Probation}
	return r
}

func (r *antennaClaimRunner) pendingCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pending.size()
}

// match finds and removes the pending claim of pubkey whose code is a whole
// token within the first budget bytes of name. hasPos is whether the advert
// carries a position: a height and details are bound to where they were
// proven, so only a clear-only claim may be proven without one. O(1) map lookup plus a scan of at
// most MaxPendingPerNode codes over at most 32 bytes.
func (r *antennaClaimRunner) match(pubkey, name string, budget int, hasPos bool) (pendingClaim, bool) {
	nowMs := r.now().UnixMilli()
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pending.take(pubkey, name, budget, nowMs, func(pc pendingClaim) bool { return pc.clearOnly || hasPos })
}

// observeAdvert is the ingest hook, called for every advert after it was
// stored. Only a new transmission with a verified signature can prove a
// claim; with signature validation off, nothing is ever proven.
func (r *antennaClaimRunner) observeAdvert(p *Payload, hash string, isNew bool) {
	if r == nil || !isNew || p == nil || p.SignatureValid == nil || !*p.SignatureValid || p.Flags == nil {
		return
	}
	pubkey := strings.ToLower(p.PubKey)
	budget := antennaclaim.NameBudget(p.Flags.HasLocation, p.Flags.HasFeat1, p.Flags.HasFeat2)
	hasPos := p.Lat != nil && p.Lon != nil
	pc, ok := r.match(pubkey, p.Name, budget, hasPos)
	if !ok {
		return
	}
	status, err := r.store.proveAntennaClaim(context.Background(), pc.id, hash, p.Lat, p.Lon, r.auto, r.now().UnixMilli())
	if err != nil {
		// The row is still pending: put the code back so a re-sent advert
		// proves it without waiting for the next reload.
		r.restore(pubkey, pc)
		log.Printf("[antenna-claims] proving %s failed: %v", pc.id, err)
		return
	}
	if status != "" {
		log.Printf("[antenna-claims] claim %s for %s… is now %s", pc.id, pubkey[:16], status)
	}
}

// restore puts back a claim match took out, unless a reload in between
// already brought it back. The slot it left is still free: only reload and
// a claim's own commit add to the map, and both are bounded by the table.
func (r *antennaClaimRunner) restore(pubkey string, pc pendingClaim) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pending.put(pubkey, pc)
}

// proveAntennaClaim records the proof of a pending claim. A clear-only claim
// takes effect at once (the owner withdraws their own data, owner decision
// 4). A flagged claim (needs_review: the server's plausibility checks, a
// height far from the surface estimate or an unusual gain) always waits for
// an administrator: one approval decides the whole claim. A claim that sets
// details, a free-text hardware model under `other` and contactPublic
// included, is approved automatically only with auto.details (#1007; #1018
// owner decision of 2026-12-03, "only photos are reviewed", which ends the
// #1017 hold on a hardware model), any other claim only with auto.proven;
// otherwise it waits as proven. Both switches are off by default. The policy is
// applied at proof time only: a claim proven before a switch was turned on
// stays proven. Returns the new status, or "" when the claim was no longer
// pending or had expired (a racing match, a reject).
func (s *Store) proveAntennaClaim(ctx context.Context, id, hash string, lat, lon *float64, auto autoApproval, nowMs int64) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var (
		pubkey      string
		clearOnly   bool
		setsDetails bool
		needsReview bool
	)
	err = tx.QueryRowContext(ctx, `SELECT pubkey, `+antennaclaim.ClearOnlySQL+`, COALESCE(details_op = 'set', 0), needs_review
		FROM node_antenna_claims WHERE request_id = ? AND status = 'pending' AND expires_at >= ?`, id, nowMs).Scan(&pubkey, &clearOnly, &setsDetails, &needsReview)
	if err == sql.ErrNoRows {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	status, approvedBy := antennaclaim.StatusProven, sql.NullString{}
	var reviewedAt sql.NullInt64
	switch {
	case clearOnly:
		status, approvedBy = antennaclaim.StatusApproved, sql.NullString{String: antennaclaim.ApprovedByOwner, Valid: true}
	case needsReview:
	case setsDetails && auto.details, !setsDetails && auto.proven:
		status, approvedBy = antennaclaim.StatusApproved, sql.NullString{String: antennaclaim.ApprovedByAuto, Valid: true}
	}
	if status == antennaclaim.StatusApproved {
		reviewedAt = sql.NullInt64{Int64: nowMs, Valid: true}
	}
	if _, err := tx.ExecContext(ctx, `UPDATE node_antenna_claims
		SET status = ?, proven_at = ?, proof_hash = ?, proof_lat = ?, proof_lon = ?, reviewed_at = ?, approved_by = ?
		WHERE request_id = ? AND status = 'pending'`,
		status, nowMs, hash, lat, lon, reviewedAt, approvedBy, id); err != nil {
		return "", err
	}
	var dropped []string
	if status == antennaclaim.StatusApproved {
		if dropped, err = putInForce(ctx, tx, pubkey, id, nowMs); err != nil {
			return "", err
		}
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	s.unlinkPhotos(dropped)
	return status, nil
}

// putInForce runs inside an approval's transaction, after the claim's status
// became approved: the claim's in-force flags become the parts it carries,
// and every other approved claim of pubkey loses the parts this one carries
// (a part replaced by details also loses its contacts). An older claim whose
// flags are both 0 is superseded; one that still has a part in force stays
// approved. Nothing is ever put back in force: a later revoke of this claim
// leaves the node without the part (no resurrection, #898 T5).
//
// #1017 M5: the photos of a claim whose details are replaced or cleared are
// deleted, and their ids returned for unlinking after the commit, unless
// this claim keeps them (keep_photos): then they move to this claim.
func putInForce(ctx context.Context, tx *sql.Tx, pubkey, id string, nowMs int64) (dropped []string, err error) {
	var carriesHeight, carriesDetails, keepPhotos bool
	if err := tx.QueryRowContext(ctx, `UPDATE node_antenna_claims
		SET height_in_force = (height_op IS NOT NULL), details_in_force = (details_op IS NOT NULL)
		WHERE request_id = ? RETURNING height_in_force, details_in_force, keep_photos`, id).Scan(&carriesHeight, &carriesDetails, &keepPhotos); err != nil {
		return nil, err
	}
	return retireOthers(ctx, tx, pubkey, id, carriesHeight, carriesDetails, keepPhotos, nowMs)
}

// retireOthers runs after claim id of pubkey took the parts it holds in
// force (height, details): every other approved claim loses those parts (a
// part replaced by details also loses its contacts, and its photos unless
// keepPhotos moves them to claim id), and one left with no part in force is
// superseded. It returns the deleted photo ids, to be unlinked after the
// commit.
func retireOthers(ctx context.Context, tx *sql.Tx, pubkey, id string, height, details, keepPhotos bool, nowMs int64) (dropped []string, err error) {
	const others = ` WHERE pubkey = ? AND status = 'approved' AND request_id != ?`
	if height {
		if _, err := tx.ExecContext(ctx, `UPDATE node_antenna_claims SET height_in_force = 0`+others+` AND height_in_force = 1`, pubkey, id); err != nil {
			return nil, err
		}
	}
	if details {
		if _, err := tx.ExecContext(ctx, `DELETE FROM node_claim_admin_contacts WHERE request_id IN
			(SELECT request_id FROM node_antenna_claims`+others+` AND details_in_force = 1)`, pubkey, id); err != nil {
			return nil, err
		}
		replaced := `(SELECT request_id FROM node_antenna_claims` + others + ` AND details_in_force = 1)`
		if keepPhotos {
			_, err = tx.ExecContext(ctx, `UPDATE node_claim_photos SET request_id = ? WHERE request_id IN `+replaced, id, pubkey, id)
		} else {
			dropped, err = deletePhotos(ctx, tx, `request_id IN `+replaced, pubkey, id)
		}
		if err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE node_antenna_claims SET details_in_force = 0, contact_public = NULL`+others+` AND details_in_force = 1`, pubkey, id); err != nil {
			return nil, err
		}
	}
	_, err = tx.ExecContext(ctx, `UPDATE node_antenna_claims SET status = 'superseded', reviewed_at = ?`+others+`
		AND height_in_force = 0 AND details_in_force = 0`, nowMs, pubkey, id)
	return dropped, err
}

// dropContacts deletes the contacts of claim id, inside a transition out of
// antennaclaim.ContactLiveSQL (reject, revoke).
func dropContacts(ctx context.Context, tx *sql.Tx, id string) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM node_claim_admin_contacts WHERE request_id = ?`, id); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE node_antenna_claims SET contact_public = NULL WHERE request_id = ?`, id)
	return err
}

// insertAntennaClaim stores a new pending claim, or reports the stored status
// of a replayed command (the claim's id is its request id). The caps are
// checked here, inside the transaction: a claim over a cap is refused, it
// never evicts another (a stranger's request must not cancel the owner's).
// The code is in book before the row can be seen (#1999).
func (s *Store) insertAntennaClaim(ctx context.Context, cmd antennaclaim.Command, l antennaclaim.Limits, nowMs int64, book codeBook[pendingClaim]) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var status string
	err = tx.QueryRowContext(ctx, `SELECT status FROM node_antenna_claims WHERE request_id = ?`, cmd.RequestID).Scan(&status)
	if err == nil {
		return status, nil
	}
	if err != sql.ErrNoRows {
		return "", err
	}
	// Only live claims count: one that expired while the ingestor was down
	// is still 'pending' until the expiry sweep, and must not hold a slot.
	var total, forKey int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(pubkey = ?), 0) FROM node_antenna_claims
		WHERE status = 'pending' AND expires_at >= ?`, cmd.PubKey, nowMs).Scan(&total, &forKey); err != nil {
		return "", err
	}
	if total >= l.MaxPending {
		return "", errTooManyClaims
	}
	if forKey >= l.MaxPendingPerNode {
		return "", errTooManyNodeClaims
	}
	created := cmd.CreatedAt
	if created <= 0 {
		created = nowMs
	}
	// clearOnly from the edit is ClearOnlySQL of the row insertClaimRow
	// writes from the same Parts (Validate refuses an edit with none).
	e := cmd.Edit()
	pc := pendingClaim{id: cmd.RequestID, code: cmd.Code, expiresAt: created + l.RequestTTL.Milliseconds(), clearOnly: e.ClearOnly()}
	if err := insertClaimRow(ctx, tx, pc.id, cmd.PubKey, pc.code, e, cmd.NeedsReview, created, pc.expiresAt); err != nil {
		return "", err
	}
	return antennaclaim.StatusPending, book.commit(tx, pendingCodes[pendingClaim]{cmd.PubKey: {pc}})
}

// insertClaimRow stores one pending claim row carrying e, and its admin
// contact, inside tx. An advert claim (insertAntennaClaim) and an owner's
// edit through a link (applyStationEdit, which then moves it on) share it.
func insertClaimRow(ctx context.Context, tx *sql.Tx, id, pubkey, code string, e antennaclaim.Edit, needsReview bool, created, expires int64) error {
	parts := e.Parts()
	var (
		d                           antennaclaim.DetailsInput
		antennaType, installation   sql.NullString
		contactPublic, contactAdmin sql.NullString
		hardware, hardwareModel     sql.NullString
		installationNote            sql.NullString
		powerMask                   sql.NullInt64
	)
	if e.Details != nil {
		d = *e.Details
		antennaType, installation = nullString(d.AntennaType), nullString(d.Installation)
		hardware, hardwareModel = nullString(d.Hardware), nullString(d.HardwareModel)
		installationNote = nullString(d.InstallationNote) // #1150, only under "other"
		contactPublic, contactAdmin = nullString(d.ContactPublic), nullString(d.ContactAdmin)
		if m, ok := antennaclaim.PowerMask(d.Power); ok {
			powerMask = sql.NullInt64{Int64: int64(m), Valid: true}
		}
	}
	// The #1017 M3 fields are nil (NULL) when not given; a zero is stored.
	if _, err := tx.ExecContext(ctx, `INSERT INTO node_antenna_claims
		(request_id, pubkey, height_m, height_op, details_op, antenna_type, gain_dbi, power_mask, installation, installation_note, contact_public,
		 hardware, hardware_model, tx_power_dbm, cable_loss_db, azimuth_deg, beamwidth_deg, battery_wh, solar_w,
		 keep_photos, code, status, needs_review, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
		id, pubkey, e.HeightM, nullString(parts.Height), nullString(parts.Details),
		antennaType, d.GainDBi, powerMask, installation, installationNote, contactPublic, hardware, hardwareModel,
		d.TxPowerDbm, d.CableLossDb, d.AzimuthDeg, d.BeamwidthDeg, d.BatteryWh, d.SolarW,
		e.KeepPhotos(), code, needsReview, created, expires); err != nil {
		return err
	}
	if contactAdmin.Valid {
		if _, err := tx.ExecContext(ctx, `INSERT INTO node_claim_admin_contacts (request_id, contact) VALUES (?, ?)`,
			id, contactAdmin); err != nil {
			return err
		}
	}
	return nil
}

func nullString(s string) sql.NullString { return sql.NullString{String: s, Valid: s != ""} }

// reviewAntennaClaim applies an administrator's decision to the whole claim
// (#898: no part is decided alone): a claim in one of sources moves to
// target. Repeating a decision is idempotent. An approval whose proof is
// older than an approved claim that carries one of its parts is refused
// (ErrNewerApproved): the newest proof by the key holder wins, whatever order
// an administrator reviews them in. A reject or revoke deletes the claim's
// contacts and its photos (#1017 M5), and a revoke takes its parts out of
// force.
func (s *Store) reviewAntennaClaim(ctx context.Context, id string, sources []string, target string, nowMs int64) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var status, pubkey string
	var provenAt sql.NullInt64
	var carriesHeight, carriesDetails bool
	err = tx.QueryRowContext(ctx, `SELECT status, pubkey, proven_at, height_op IS NOT NULL, details_op IS NOT NULL
		FROM node_antenna_claims WHERE request_id = ?`, id).Scan(&status, &pubkey, &provenAt, &carriesHeight, &carriesDetails)
	if err == sql.ErrNoRows {
		return "", errClaimNotFound
	}
	if err != nil {
		return "", err
	}
	if status == target {
		return status, nil
	}
	allowed := false
	for _, src := range sources {
		allowed = allowed || status == src
	}
	if !allowed {
		return status, errClaimConflict{status: status}
	}
	var approvedBy sql.NullString
	if target == antennaclaim.StatusApproved {
		approvedBy = sql.NullString{String: antennaclaim.ApprovedByAdmin, Valid: true}
		var newer bool
		if err := tx.QueryRowContext(ctx, antennaclaim.NewerApprovedQuery, pubkey, id, provenAt.Int64, carriesHeight, carriesDetails).Scan(&newer); err != nil {
			return "", err
		}
		if newer {
			return status, antennaclaim.ErrNewerApproved
		}
	}
	if _, err := tx.ExecContext(ctx, `UPDATE node_antenna_claims SET status = ?, reviewed_at = ?, approved_by = ?
		WHERE request_id = ? AND status = ?`, target, nowMs, approvedBy, id, status); err != nil {
		return "", err
	}
	var dropped []string
	switch target {
	case antennaclaim.StatusApproved:
		if dropped, err = putInForce(ctx, tx, pubkey, id, nowMs); err != nil {
			return "", err
		}
	case antennaclaim.StatusRevoked:
		if _, err := tx.ExecContext(ctx, `UPDATE node_antenna_claims SET height_in_force = 0, details_in_force = 0 WHERE request_id = ?`, id); err != nil {
			return "", err
		}
		fallthrough
	case antennaclaim.StatusRejected:
		if err := dropContacts(ctx, tx, id); err != nil {
			return "", err
		}
		if dropped, err = deletePhotos(ctx, tx, `request_id = ?`, id); err != nil {
			return "", err
		}
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	s.unlinkPhotos(dropped)
	return target, nil
}

// PruneAntennaClaims deletes finished claims decided before cutoffMs and
// claims still pending or proven that were issued before it; their admin
// contacts go with them (ON DELETE CASCADE). The claims in force (approved)
// are kept: at most one per part and key. Then it sweeps the contacts of
// every claim outside antennaclaim.ContactLiveSQL, defence in depth for the
// per-transition deletes. One transaction.
func (s *Store) PruneAntennaClaims(ctx context.Context, cutoffMs int64) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `DELETE FROM node_antenna_claims
		WHERE (status IN ('rejected', 'revoked', 'expired', 'superseded') AND COALESCE(reviewed_at, created_at) < ?)
		   OR (status IN ('pending', 'proven') AND created_at < ?)`, cutoffMs, cutoffMs)
	if err != nil {
		return 0, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM node_claim_admin_contacts WHERE request_id NOT IN
		(SELECT request_id FROM node_antenna_claims WHERE `+antennaclaim.ContactLiveSQL+`)`); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE node_antenna_claims SET contact_public = NULL
		WHERE contact_public IS NOT NULL AND NOT `+antennaclaim.ContactLiveSQL); err != nil {
		return 0, err
	}
	return n, tx.Commit()
}

// expireAntennaClaims marks pending claims whose code ran out as expired and
// deletes their contacts, in one transaction.
func (s *Store) expireAntennaClaims(ctx context.Context, nowMs int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	const due = `status = 'pending' AND expires_at < ?`
	if _, err := tx.ExecContext(ctx, `DELETE FROM node_claim_admin_contacts WHERE request_id IN
		(SELECT request_id FROM node_antenna_claims WHERE `+due+`)`, nowMs); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE node_antenna_claims SET status = 'expired', contact_public = NULL WHERE `+due, nowMs); err != nil {
		return err
	}
	return tx.Commit()
}

// RunOnce applies the waiting commands, expires claims whose code ran out,
// and rebuilds the pending map after any change. The first run after a start
// always sweeps: claims that expired while the ingestor was down are in no
// map yet. With nothing to do it lists the queue directory and writes
// nothing.
func (r *antennaClaimRunner) RunOnce(ctx context.Context) {
	changed := !r.loaded
	cmds, err := r.queue.PendingValues()
	if err != nil {
		log.Printf("[antenna-claims] list queue failed: %v", err)
	}
	for _, rc := range cmds {
		if rc.Err != nil {
			log.Printf("[antenna-claims] discarding unreadable command %s: %v", rc.Path, rc.Err)
			if err := r.queue.Discard(rc.Path); err != nil {
				log.Printf("[antenna-claims] discard %s failed: %v", rc.Path, err)
			}
			continue
		}
		res := r.apply(ctx, rc.Data)
		res.RequestID = rc.RequestID
		if err := r.queue.CompleteValue(rc.RequestID, res); err != nil {
			log.Printf("[antenna-claims] write result %s failed: %v", rc.RequestID, err)
		}
		changed = true
	}
	nowMs := r.now().UnixMilli()
	if !r.loaded || r.hasExpired(nowMs) {
		if err := r.store.expireAntennaClaims(ctx, nowMs); err != nil {
			log.Printf("[antenna-claims] expiry failed: %v", err)
		}
		changed = true
	}
	if changed {
		r.reload(ctx, nowMs)
	}
}

func (r *antennaClaimRunner) hasExpired(nowMs int64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pending.anyExpired(nowMs)
}

// reload rebuilds the pending map from the table, bounded by MaxPending.
func (r *antennaClaimRunner) reload(ctx context.Context, nowMs int64) {
	rows, err := r.store.db.QueryContext(ctx, `SELECT request_id, pubkey, code, expires_at, `+antennaclaim.ClearOnlySQL+`
		FROM node_antenna_claims WHERE status = 'pending' AND expires_at >= ?
		ORDER BY created_at LIMIT ?`, nowMs, r.limits.MaxPending)
	if err != nil {
		log.Printf("[antenna-claims] loading pending claims failed: %v", err)
		return
	}
	defer rows.Close()
	next := pendingCodes[pendingClaim]{}
	for rows.Next() {
		var pc pendingClaim
		var pubkey string
		if err := rows.Scan(&pc.id, &pubkey, &pc.code, &pc.expiresAt, &pc.clearOnly); err != nil {
			log.Printf("[antenna-claims] loading pending claims failed: %v", err)
			return
		}
		next[pubkey] = append(next[pubkey], pc)
	}
	if err := rows.Err(); err != nil {
		log.Printf("[antenna-claims] loading pending claims failed: %v", err)
		return
	}
	r.mu.Lock()
	r.pending, r.loaded = next, true
	r.mu.Unlock()
}

func (r *antennaClaimRunner) apply(ctx context.Context, data []byte) antennaclaim.Result {
	nowMs := r.now().UnixMilli()
	res := antennaclaim.Result{CompletedAt: nowMs}
	fail := func(err error) antennaclaim.Result {
		res.Status, res.Error = antennaclaim.RequestError, userFacingClaimError(err)
		return res
	}
	var cmd antennaclaim.Command
	if err := json.Unmarshal(data, &cmd); err != nil {
		return fail(antennaclaim.ErrInvalidCommand)
	}
	// Never trust the queue file: validate again with the shared rules.
	if err := cmd.Validate(); err != nil {
		return fail(err)
	}
	if cmd.CreatedAt > 0 && nowMs-cmd.CreatedAt > r.limits.RequestTTL.Milliseconds() {
		return fail(errClaimExpired)
	}
	var (
		status string
		err    error
	)
	switch cmd.Op {
	case antennaclaim.OpClaim:
		res.ClaimID = cmd.RequestID
		status, err = r.store.insertAntennaClaim(ctx, cmd, r.limits, nowMs, codeBook[pendingClaim]{&r.mu, &r.pending})
	case antennaclaim.OpApprove:
		res.ClaimID = cmd.ClaimID
		status, err = r.store.reviewAntennaClaim(ctx, cmd.ClaimID, []string{antennaclaim.StatusProven}, antennaclaim.StatusApproved, nowMs)
	case antennaclaim.OpReject:
		res.ClaimID = cmd.ClaimID
		status, err = r.store.reviewAntennaClaim(ctx, cmd.ClaimID, []string{antennaclaim.StatusPending, antennaclaim.StatusProven}, antennaclaim.StatusRejected, nowMs)
	case antennaclaim.OpRevoke:
		res.ClaimID = cmd.ClaimID
		status, err = r.store.reviewAntennaClaim(ctx, cmd.ClaimID, []string{antennaclaim.StatusApproved}, antennaclaim.StatusRevoked, nowMs)
	case antennaclaim.OpPhotoSubmit:
		res.ClaimID = cmd.ClaimID
		status, err = r.store.submitPhoto(ctx, cmd, r.photos, nowMs)
	case antennaclaim.OpPhotoApprove:
		status, err = r.store.approvePhoto(ctx, cmd.PhotoID, r.photos, nowMs)
	case antennaclaim.OpPhotoReject:
		status, err = r.store.rejectPhoto(ctx, cmd.PhotoID)
	case antennaclaim.OpPhotoOrder:
		status, err = r.store.orderPhotos(ctx, cmd, r.photos, nowMs)
	case antennaclaim.OpPhotoPrimaryOnApprove:
		status, err = r.store.setPrimaryOnApprove(ctx, cmd, r.photos)
	case antennaclaim.OpPhotoRemove:
		status, err = r.store.removePhoto(ctx, cmd, nowMs)
	case antennaclaim.OpPhotoApproveNode:
		status, err = r.store.approveNodePhotos(ctx, cmd.PubKey, cmd.PhotoIDs, r.photos, nowMs)
	}
	if err != nil {
		if cmd.Op == antennaclaim.OpClaim {
			res.ClaimID = ""
		}
		return fail(err)
	}
	res.Status = status
	return res
}

// userFacingClaimError keeps known outcomes readable and hides storage
// details, which are logged instead.
func userFacingClaimError(err error) string {
	var conflict errClaimConflict
	switch {
	case errors.As(err, &conflict), errors.Is(err, errTooManyClaims), errors.Is(err, errTooManyNodeClaims),
		errors.Is(err, errClaimNotFound), errors.Is(err, errClaimExpired), errors.Is(err, antennaclaim.ErrInvalidCommand),
		errors.Is(err, antennaclaim.ErrNewerApproved), isPhotoRefusal(err):
		return err.Error()
	}
	log.Printf("[antenna-claims] command failed: %v", err)
	return errClaimStorage.Error()
}

// Prune applies retention to the table and to this queue's result files.
func (r *antennaClaimRunner) Prune(ctx context.Context) {
	now := r.now()
	cutoff := now.Add(-time.Duration(r.limits.RetentionDays) * 24 * time.Hour).UnixMilli()
	if n, err := r.store.PruneAntennaClaims(ctx, cutoff); err != nil {
		log.Printf("[antenna-claims] retention failed: %v", err)
	} else if n > 0 {
		log.Printf("[antenna-claims] retention removed %d old claim(s)", n)
	}
	if _, err := r.queue.Prune(now, r.limits.RequestTTL, r.limits.MaxResults); err != nil {
		log.Printf("[antenna-claims] queue prune failed: %v", err)
	}
	r.store.sweepPhotos(ctx, now, r.photos.limits.UploadWindow)
	if err := r.store.pruneAutoApprovals(ctx, now); err != nil {
		log.Printf("[antenna-claims] photo auto-approval record retention failed: %v", err)
	}
	if err := r.store.prunePhotoChanges(ctx, now.Add(-account.LinkHistoryRetentionDays*24*time.Hour).UnixMilli()); err != nil {
		log.Printf("[antenna-claims] photo change log retention failed: %v", err)
	}
}

// Start runs RunOnce every tick and Prune every pruneEvery. The returned func
// stops the loop and waits for it.
func (r *antennaClaimRunner) Start(tick, pruneEvery time.Duration) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(tick)
		defer t.Stop()
		lastPrune := time.Time{}
		for {
			r.RunOnce(ctx)
			if time.Since(lastPrune) >= pruneEvery {
				r.Prune(ctx)
				lastPrune = time.Now()
			}
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}
