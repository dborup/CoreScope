package main

// Shared channel proposals — the read-only server side.
//
// Anyone may suggest a public hashtag channel; an administrator (the existing
// apiKey) approves or rejects it. The server never writes SQLite: every
// suggestion and decision becomes one atomic command file in the
// channelregistry queue next to the database, and the ingestor applies it and
// writes a result file the server reads back (cmd/ingestor/channel_proposals.go).
//
// Bounds: the queue holds at most MaxQueuedRequests commands, submissions are
// capped by a global sliding window of SubmissionsPerHour (a per-client limit
// would be unreliable behind a reverse proxy — see ws_limits.go), the ingestor
// enforces MaxPending/MaxApproved, and every list read is capped.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"golang.org/x/sync/singleflight"
)

// approvedCacheTTL bounds how stale GET /api/channels' approvedChannels can
// be. A request-status read that observes an approval or revocation the
// cached snapshot may predate invalidates it early (see noteDecision).
const approvedCacheTTL = 10 * time.Second

// maxProposalBodyBytes caps the POST body; a name is at most 31 bytes.
const maxProposalBodyBytes = 1024

// ChannelProposalConfigResponse is GET /api/channel-proposals/config.
type ChannelProposalConfigResponse struct {
	Enabled bool `json:"enabled"`
}

// ChannelProposalSubmitRequest is the body of POST /api/channel-proposals.
type ChannelProposalSubmitRequest struct {
	Name string `json:"name"`
}

// ChannelProposalAcceptedResponse is the 202 body of every queued request.
type ChannelProposalAcceptedResponse struct {
	RequestID string `json:"requestId"`
}

// AdminChannelProposal is one row of GET /api/admin/channel-proposals.
type AdminChannelProposal struct {
	channelregistry.Proposal
	// BuiltIn: the ingestor already decrypts this exact name through its
	// config-derived keys (built-in, rainbow table, hashChannels,
	// channelKeys), so approving it adds nothing and revoking it does not
	// stop decryption.
	BuiltIn bool `json:"builtIn,omitempty"`
	// NearDuplicateOf lists the other proposal names and built-in names that
	// differ from this one only by letter case (#251). Hashtag keys are
	// derived from the exact bytes of the name, so "#HelloWorld" and
	// "#helloworld" are different channels (different keys) and stay separate
	// proposals; this is a hint for the administrator, not a merge.
	NearDuplicateOf []string `json:"nearDuplicateOf,omitempty"`
}

// ChannelProposalRequestResponse is GET /api/channel-proposals/requests/{id}.
type ChannelProposalRequestResponse struct {
	channelregistry.RequestStatus
	// BuiltIn: see AdminChannelProposal.BuiltIn; set for the proposal's name.
	BuiltIn bool `json:"builtIn,omitempty"`
}

// ChannelProposalListResponse is GET /api/admin/channel-proposals.
type ChannelProposalListResponse struct {
	Proposals []AdminChannelProposal `json:"proposals"`
	// Enabled reports whether public submissions are currently open.
	Enabled bool `json:"enabled"`
}

type approvedSnapshot struct {
	channels []ApprovedChannel
	// hidden holds the names GET /api/channels leaves out (#251): channels
	// with stored messages whose proposal is not approved (revoked, rejected
	// or suggested again) and that the ingestor does not decrypt through its
	// config-derived keys. Built once per refresh and never mutated after.
	hidden  map[string]bool
	builtAt time.Time // when the list was last read successfully
	expires time.Time
}

// builtinNamesCache is the last parsed builtin names file, keyed by its
// modification time and size so an unchanged file is not parsed again.
type builtinNamesCache struct {
	mod   time.Time
	size  int64
	names map[string]bool
	ok    bool // the file parsed; false means the set is unknown
}

type channelProposalService struct {
	enabled bool // public submissions open
	limits  channelregistry.Limits
	queue   *channelregistry.Queue // nil when there is no database path
	db      *sql.DB                // read-only; nil without a database
	now     func() time.Time
	// hasApprovedBy reports whether channel_proposals.approved_by exists
	// (#616): the server's self-healing schema flag, nil without a database.
	hasApprovedBy func() bool

	submissionWindow

	approvedMu sync.Mutex
	approved   *approvedSnapshot
	// The approved list is read outside approvedMu (#583), one refresh at a
	// time: while it runs, other callers get the previous snapshot, and with
	// none they wait for it (approvedLoad). Guarded by approvedMu.
	refreshing        bool
	refreshStartedAt  time.Time
	refreshOverlapped bool // a newer decision completed during the read: do not cache it
	approvedLoad      singleflight.Group

	builtinMu sync.Mutex
	builtin   *builtinNamesCache
}

func newChannelProposalService(cfg *Config, db *sql.DB, queueDir string, hasApprovedBy func() bool) *channelProposalService {
	var pc *channelregistry.Config
	strongKey := false
	if cfg != nil {
		pc = cfg.ChannelProposals
		strongKey = cfg.APIKey != "" && !IsWeakAPIKey(cfg.APIKey)
	}
	svc := &channelProposalService{
		limits:        pc.Limits(),
		db:            db,
		now:           time.Now,
		hasApprovedBy: hasApprovedBy,
	}
	if queueDir != "" {
		svc.queue = channelregistry.NewQueue(queueDir)
	}
	svc.enabled = pc.SubmissionsRequested() && strongKey && svc.queue != nil && db != nil
	if pc.SubmissionsRequested() && !svc.enabled {
		log.Printf("[channel-proposals] WARNING: channelProposals.enabled is set but public suggestions stay closed: " +
			"they need a strong apiKey (16+ characters, not a placeholder) and a database")
	}
	return svc
}

// channelProposals returns the service, building it on first use.
func (s *Server) channelProposals() *channelProposalService {
	s.proposalsOnce.Do(func() {
		if s.proposals != nil {
			return
		}
		var conn *sql.DB
		var hasApprovedBy func() bool
		queueDir := ""
		if s.db != nil {
			conn = s.db.conn
			hasApprovedBy = s.db.hasProposalApprovedBy
			if s.db.path != "" {
				queueDir = channelregistry.QueueDir(s.db.path)
			}
		}
		s.proposals = newChannelProposalService(s.cfg, conn, queueDir, hasApprovedBy)
	})
	return s.proposals
}

// allowSubmission records a submission if the hourly budget allows it, or
// reports how long until it does.
func (p *channelProposalService) allowSubmission() (bool, time.Duration) {
	return p.allow(p.now(), p.limits.SubmissionsPerHour)
}

// refundSubmission gives back the budget of a submission that was not queued.
func (p *channelProposalService) refundSubmission() { p.refund() }

// snapshot returns the current approved/hidden snapshot, refreshing it when
// the TTL ran out. The snapshot is immutable once built: callers may read it
// after the lock is released but must never write to it. nil means no
// database or no snapshot could be read yet.
//
// The refresh runs no SQL under approvedMu (#583): with busy_timeout a read
// can wait seconds, and GET /api/channels and request-status polls
// (noteDecision) take this mutex. An expired snapshot is still served to
// everyone but the caller that refreshes it.
func (p *channelProposalService) snapshot(ctx context.Context) *approvedSnapshot {
	if p == nil || p.db == nil {
		return nil
	}
	p.approvedMu.Lock()
	cur := p.approved
	serve := cur != nil && (p.refreshing || !p.now().After(cur.expires))
	p.approvedMu.Unlock()
	if serve {
		return cur
	}
	// Shared by every caller waiting on this flight, so one request's
	// cancellation must not fail it for the others.
	ctx = context.WithoutCancel(ctx)
	v, _, _ := p.approvedLoad.Do("approved", func() (interface{}, error) {
		return p.refreshApproved(ctx), nil
	})
	return v.(*approvedSnapshot)
}

// refreshApproved reads the approved list and stores the new snapshot,
// unless a decision newer than the read completed meanwhile (noteDecision).
// On an error it keeps serving the last good snapshot.
func (p *channelProposalService) refreshApproved(ctx context.Context) *approvedSnapshot {
	p.approvedMu.Lock()
	now := p.now()
	if cur := p.approved; cur != nil && !now.After(cur.expires) {
		p.approvedMu.Unlock()
		return cur // a refresh that ended after our check stored it
	}
	p.refreshing, p.refreshStartedAt, p.refreshOverlapped = true, now, false
	p.approvedMu.Unlock()

	names, notApproved, err := p.readProposalNames(ctx)
	var hidden map[string]bool
	if err == nil {
		hidden = p.hiddenNames(notApproved)
	}

	p.approvedMu.Lock()
	defer p.approvedMu.Unlock()
	p.refreshing = false
	switch {
	case err == nil:
		chans := make([]ApprovedChannel, len(names))
		for i, n := range names {
			chans[i] = ApprovedChannel{Name: n, Hash: n}
		}
		snap := &approvedSnapshot{
			channels: chans,
			hidden:   hidden,
			builtAt:  now,
			expires:  now.Add(approvedCacheTTL),
		}
		if !p.refreshOverlapped {
			p.approved = snap
		}
		return snap
	case p.approved == nil:
		log.Printf("[channel-proposals] listing approved channels failed: %v", err)
		return nil
	default:
		// Keep serving the last good snapshot; retry after another TTL.
		log.Printf("[channel-proposals] listing approved channels failed, serving cached list: %v", err)
		p.approved.expires = now.Add(approvedCacheTTL)
		return p.approved
	}
}

// readProposalNames reads the approved names and the not-approved channels
// that have stored traffic (two read-only queries; one refresh per
// approvedCacheTTL at most).
func (p *channelProposalService) readProposalNames(ctx context.Context) (approved, notApproved []string, err error) {
	if approved, err = channelregistry.ListApprovedNames(ctx, p.db, channelregistry.MaxListed); err != nil {
		return nil, nil, err
	}
	if notApproved, err = channelregistry.ListNotApprovedChannelsWithTraffic(ctx, p.db); err != nil {
		return nil, nil, err
	}
	return approved, notApproved, nil
}

// hiddenNames returns the channels GET /api/channels must leave out, from the
// names of not-approved proposals that have stored traffic. Only a channel
// that was decrypted at some point has stored traffic, so such a name was
// approved or config-decrypted before; revoking, rejecting a re-suggestion or
// a re-suggestion that is still pending all keep it hidden, and only an
// approval lists it again. Exceptions:
//   - a name the ingestor decrypts through its config-derived keys (built-in,
//     rainbow table, hashChannels, channelKeys) is never hidden, whatever its
//     proposal says, because that traffic keeps being decrypted;
//   - when the ingestor's names file is missing or unreadable nothing is
//     hidden: a channel is only hidden once it is known not to be one of
//     those.
func (p *channelProposalService) hiddenNames(notApproved []string) map[string]bool {
	if len(notApproved) == 0 {
		return nil
	}
	builtin, ok := p.loadBuiltinNames()
	if !ok {
		return nil
	}
	hidden := make(map[string]bool, len(notApproved))
	for _, n := range notApproved {
		if !builtin[n] {
			hidden[n] = true
		}
	}
	if len(hidden) == 0 {
		return nil
	}
	return hidden
}

// hideRevoked drops the channels whose proposal is not approved from resp
// (#251) and names them in resp.HiddenChannels so the page can keep live
// updates from re-creating their rows.
// The messages stay in the database and readable per channel; only the list
// leaves them out, and the list returns when the proposal is approved again.
// With nothing revoked resp is left as is; otherwise resp.Channels becomes a
// filtered copy, because the slice it came in with is a cache's and must not
// be modified. O(len).
func (p *channelProposalService) hideRevoked(ctx context.Context, resp *ChannelListResponse) {
	snap := p.snapshot(ctx)
	if snap == nil || len(snap.hidden) == 0 {
		return
	}
	out := append(resp.Channels[:0:0], resp.Channels...) // copy, then compact in place
	kept := 0
	for _, ch := range out {
		if name, _ := ch["name"].(string); snap.hidden[name] {
			continue
		}
		out[kept] = ch
		kept++
	}
	resp.Channels = out[:kept]
	resp.HiddenChannels = make([]string, 0, len(snap.hidden))
	for name := range snap.hidden {
		resp.HiddenChannels = append(resp.HiddenChannels, name)
	}
	sort.Strings(resp.HiddenChannels)
}

// hiddenFolded is the set of hidden channels (hideRevoked's) in lower case,
// for suggestion lists that must never offer them (#1326 M3); nil when
// nothing is hidden or p is nil.
func (p *channelProposalService) hiddenFolded(ctx context.Context) map[string]bool {
	snap := p.snapshot(ctx)
	if snap == nil || len(snap.hidden) == 0 {
		return nil
	}
	out := make(map[string]bool, len(snap.hidden))
	for name := range snap.hidden {
		out[strings.ToLower(name)] = true
	}
	return out
}

// approvedChannels returns the approved channels for GET /api/channels from a
// short-lived cache. It returns a fresh slice the caller may keep; the cached
// one is never handed out or mutated.
func (p *channelProposalService) approvedChannels(ctx context.Context) []ApprovedChannel {
	snap := p.snapshot(ctx)
	if snap == nil || len(snap.channels) == 0 {
		return nil
	}
	out := make([]ApprovedChannel, len(snap.channels))
	copy(out, snap.channels)
	return out
}

// noteDecision invalidates the approved snapshot early for an approval or
// revocation result that completed after the snapshot was read, so the
// deciding admin sees the change without waiting out approvedCacheTTL. Anyone
// can poll a request id, so an older result, or the same result polled again
// once the list has been re-read, leaves the cache alone. Clock skew between
// the ingestor and the server only shifts this by the skew; the TTL still
// bounds staleness either way.
func (p *channelProposalService) noteDecision(st channelregistry.RequestStatus) {
	if st.Status != channelregistry.RequestApproved && st.Status != channelregistry.RequestRevoked {
		return
	}
	p.approvedMu.Lock()
	defer p.approvedMu.Unlock()
	if p.approved != nil && st.CompletedAt > p.approved.builtAt.UnixMilli() {
		p.approved = nil
	}
	// A refresh reading right now may have missed this decision.
	if p.refreshing && st.CompletedAt > p.refreshStartedAt.UnixMilli() {
		p.refreshOverlapped = true
	}
}

// builtinNames returns the hashtag names the ingestor already decrypts
// through its config-derived keys, from the file it publishes in the queue
// directory. One stat per call; the file is parsed again only when it
// changed, and a bad version is logged once, not on every poll. A missing or
// unreadable file means none are known.
func (p *channelProposalService) builtinNames() map[string]bool {
	names, _ := p.loadBuiltinNames()
	return names
}

// loadBuiltinNames is builtinNames plus whether the set is known: ok is
// false for a missing or unreadable file, where "no names" would be a guess.
func (p *channelProposalService) loadBuiltinNames() (names map[string]bool, ok bool) {
	if p == nil || p.queue == nil {
		return nil, false
	}
	info, err := os.Stat(p.queue.BuiltinNamesPath())
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[channel-proposals] reading built-in channel names failed: %v", err)
		}
		return nil, false
	}
	p.builtinMu.Lock()
	defer p.builtinMu.Unlock()
	if c := p.builtin; c != nil && c.mod.Equal(info.ModTime()) && c.size == info.Size() {
		return c.names, c.ok
	}
	names, err = p.queue.ReadBuiltinNames()
	if err != nil {
		log.Printf("[channel-proposals] reading built-in channel names failed: %v", err)
		names = nil
	}
	p.builtin = &builtinNamesCache{mod: info.ModTime(), size: info.Size(), names: names, ok: err == nil}
	return names, err == nil
}

func noStore(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
}

func setRetryAfter(w http.ResponseWriter, d time.Duration) {
	w.Header().Set("Retry-After", fmt.Sprintf("%d", int(math.Ceil(d.Seconds()))))
}

// GET /api/channel-proposals/config
func (s *Server) handleChannelProposalConfig(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	writeJSON(w, ChannelProposalConfigResponse{Enabled: s.channelProposals().enabled})
}

// POST /api/channel-proposals
func (s *Server) handleChannelProposalSubmit(w http.ResponseWriter, r *http.Request) {
	p := s.channelProposals()
	noStore(w)
	if !p.enabled {
		writeError(w, http.StatusForbidden, "channel suggestions are disabled")
		return
	}
	var body ChannelProposalSubmitRequest
	if err := decodeSingleJSONObject(http.MaxBytesReader(w, r.Body, maxProposalBodyBytes), &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	name, err := channelregistry.NormalizeName(body.Name)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ok, wait := p.allowSubmission()
	if !ok {
		setRetryAfter(w, wait)
		writeError(w, http.StatusTooManyRequests, "too many suggestions right now, please try again later")
		return
	}
	cmd := channelregistry.Command{
		RequestID: channelregistry.NewID(),
		Op:        channelregistry.OpSubmit,
		Name:      name,
		CreatedAt: p.now().UnixMilli(),
	}
	if !s.enqueueProposalCommand(w, p, cmd) {
		p.refundSubmission()
	}
}

// decodeSingleJSONObject decodes exactly one JSON value with only known
// fields into v; trailing data other than whitespace is an error.
func decodeSingleJSONObject(r io.Reader, v interface{}) error {
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("unexpected data after the JSON body")
	}
	return nil
}

// enqueueProposalCommand writes cmd and answers 202, or answers the error.
func (s *Server) enqueueProposalCommand(w http.ResponseWriter, p *channelProposalService, cmd channelregistry.Command) bool {
	if p.queue == nil {
		writeError(w, http.StatusServiceUnavailable, "channel suggestions are unavailable")
		return false
	}
	if err := p.queue.Enqueue(cmd, p.limits.MaxQueuedRequests); err != nil {
		if errors.Is(err, channelregistry.ErrQueueFull) {
			setRetryAfter(w, time.Minute)
			writeError(w, http.StatusServiceUnavailable, err.Error())
			return false
		}
		log.Printf("[channel-proposals] enqueue %s failed: %s", cmd.Op, capErr(err, cmd.RequestID))
		writeError(w, http.StatusInternalServerError, "could not queue the request")
		return false
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(ChannelProposalAcceptedResponse{RequestID: cmd.RequestID})
	return true
}

// GET /api/channel-proposals/requests/{requestId}
func (s *Server) handleChannelProposalRequest(w http.ResponseWriter, r *http.Request) {
	p := s.channelProposals()
	noStore(w)
	id := mux.Vars(r)["requestId"]
	if !channelregistry.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid request id")
		return
	}
	if p.queue == nil {
		writeError(w, http.StatusNotFound, channelregistry.ErrUnknownRequest.Error())
		return
	}
	st, err := p.queue.Lookup(id)
	if err != nil {
		if errors.Is(err, channelregistry.ErrUnknownRequest) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		log.Printf("[channel-proposals] lookup %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the request status")
		return
	}
	p.noteDecision(st)
	resp := ChannelProposalRequestResponse{RequestStatus: st}
	if st.Proposal != nil {
		resp.BuiltIn = p.builtinNames()[st.Proposal.Name]
	}
	writeJSON(w, resp)
}

// GET /api/admin/channel-proposals?status=pending|approved|rejected|revoked
func (s *Server) handleAdminChannelProposals(w http.ResponseWriter, r *http.Request) {
	p := s.channelProposals()
	noStore(w)
	status := r.URL.Query().Get("status")
	if status != "" && !channelregistry.ValidStatus(status) {
		writeError(w, http.StatusBadRequest, "status must be pending, approved, rejected or revoked")
		return
	}
	resp := ChannelProposalListResponse{Proposals: []AdminChannelProposal{}, Enabled: p.enabled}
	if p.db != nil {
		limit := p.limits.MaxPending + p.limits.MaxApproved + p.limits.MaxQueuedRequests
		withApprovedBy := p.hasApprovedBy != nil && p.hasApprovedBy()
		list, err := channelregistry.ListProposals(r.Context(), p.db, status, limit, withApprovedBy)
		if err != nil {
			log.Printf("[channel-proposals] admin list failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not list suggestions")
			return
		}
		// The near-duplicate hint must see a proposal in another status than
		// the one being viewed, so it reads every name separately; the rows
		// above keep the status filter in SQL (before the limit).
		names, err := channelregistry.ListAllNames(r.Context(), p.db, channelregistry.MaxListed)
		if err != nil {
			log.Printf("[channel-proposals] admin name list failed: %v", err)
			writeError(w, http.StatusInternalServerError, "could not list suggestions")
			return
		}
		builtin := p.builtinNames()
		byFold := caseFoldIndex(names, builtin)
		for _, pr := range list {
			resp.Proposals = append(resp.Proposals, AdminChannelProposal{
				Proposal:        pr,
				BuiltIn:         builtin[pr.Name],
				NearDuplicateOf: nearDuplicates(byFold, pr.Name),
			})
		}
	}
	writeJSON(w, resp)
}

// caseFoldIndex groups every proposal name and built-in name by its lower-case
// form, each distinct name once.
func caseFoldIndex(names []string, builtin map[string]bool) map[string][]string {
	seen := make(map[string]bool, len(names)+len(builtin))
	idx := make(map[string][]string, len(names)+len(builtin))
	add := func(name string) {
		if seen[name] {
			return
		}
		seen[name] = true
		k := strings.ToLower(name)
		idx[k] = append(idx[k], name)
	}
	for _, n := range names {
		add(n)
	}
	for n := range builtin {
		add(n)
	}
	return idx
}

// nearDuplicates returns the other names in idx that differ from name only by
// letter case, sorted; nil when there are none.
func nearDuplicates(idx map[string][]string, name string) []string {
	group := idx[strings.ToLower(name)]
	if len(group) < 2 {
		return nil
	}
	out := make([]string, 0, len(group)-1)
	for _, n := range group {
		if n != name {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}

// loadAdminProposal validates id and loads the proposal, writing the
// 400/404/500 response itself and returning ok=false when the caller must
// not proceed. Shared by the decision handler below and the revoke handler.
func (s *Server) loadAdminProposal(w http.ResponseWriter, r *http.Request, p *channelProposalService, id string) (proposal channelregistry.Proposal, ok bool) {
	if !channelregistry.ValidID(id) {
		writeError(w, http.StatusBadRequest, "invalid suggestion id")
		return channelregistry.Proposal{}, false
	}
	if p.db == nil {
		writeError(w, http.StatusNotFound, "suggestion not found")
		return channelregistry.Proposal{}, false
	}
	proposal, found, err := channelregistry.GetProposal(r.Context(), p.db, id)
	if err != nil {
		log.Printf("[channel-proposals] get %s failed: %s", capTag(id), capErr(err, id))
		writeError(w, http.StatusInternalServerError, "could not read the suggestion")
		return channelregistry.Proposal{}, false
	}
	if !found {
		writeError(w, http.StatusNotFound, "suggestion not found")
		return channelregistry.Proposal{}, false
	}
	return proposal, true
}

// POST /api/admin/channel-proposals/{id}/approve and .../reject
func (s *Server) handleAdminChannelProposalDecision(op string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p := s.channelProposals()
		noStore(w)
		id := mux.Vars(r)["id"]
		if _, ok := s.loadAdminProposal(w, r, p, id); !ok {
			return
		}
		s.enqueueProposalCommand(w, p, channelregistry.Command{
			RequestID:  channelregistry.NewID(),
			Op:         op,
			ProposalID: id,
			CreatedAt:  p.now().UnixMilli(),
		})
	}
}

// POST /api/admin/channel-proposals/{id}/revoke undoes a previous approval.
//
// Unlike approve/reject, this performs a synchronous precondition check
// before enqueueing anything: only a currently-approved proposal may be
// revoked, and a caller who asks to revoke something else gets an
// immediate 409 with no side effect at all (no command file is written).
// This is a deliberate, narrow exception to the rest of this package's
// "let the ingestor validate asynchronously" pattern — approve/reject
// always answer 202 and let a conflict surface later via polling
// GET /api/channel-proposals/requests/{requestId} — because the caller
// here specifically wants a synchronous, side-effect-free rejection for
// the common case of "it's not approved anymore" instead of having to
// poll a request that was never going to do anything.
//
// There is still a real TOCTOU window between this check and the ingestor
// actually applying the command: another admin could approve, reject or
// revoke the same proposal in the meantime. reviewChannelProposal in the
// ingestor (cmd/ingestor/channel_proposals.go) re-validates the status
// from scratch under its own transaction and is the true source of truth;
// the 409 here is only a best-effort fast-fail for the common case, not a
// substitute for that re-validation.
func (s *Server) handleAdminChannelProposalRevoke(w http.ResponseWriter, r *http.Request) {
	p := s.channelProposals()
	noStore(w)
	id := mux.Vars(r)["id"]
	proposal, ok := s.loadAdminProposal(w, r, p, id)
	if !ok {
		return
	}
	if proposal.Status != channelregistry.StatusApproved {
		writeError(w, http.StatusConflict, "suggestion is not currently approved")
		return
	}
	s.enqueueProposalCommand(w, p, channelregistry.Command{
		RequestID:  channelregistry.NewID(),
		Op:         channelregistry.OpRevoke,
		ProposalID: id,
		CreatedAt:  p.now().UnixMilli(),
	})
}
