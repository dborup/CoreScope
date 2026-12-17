package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/hex"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1304 M4 — auto-approve for verified owners, the writer side. With
// antennaClaims.photos.autoApproveVerified on, an upload is inserted
// approved (auto_approved = 1, reviewed_at = now) and placed as an
// administrator's approval would place it, only when every condition
// holds:
//  1. the switch is on (and photos are on);
//  2. the upload came through the account route (an active verified link
//     at the session generation, PhotoOwnerUploadSQL), never the claim-id
//     route;
//  3. the claim is servable (PhotoOwnerUploadSQL);
//  4. neither the node nor any companion of the account is in
//     nodeBlacklist (F16);
//  5. the link is not on probation and has no open objection (Q9);
//  6. fewer than maxApprovedPerNode photos of the node were auto-approved
//     in the last 24 h (Q9).
// Anything else leaves the upload pending, exactly as before M4, and every
// cap runs first and unchanged.

const otherAID = "7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b" // a co-owner; link id 31×"1" + "7"

// autoOn is photos on with autoApproveVerified, mod tuning the photo config.
func autoOn(mod func(*antennaclaim.PhotoConfig)) *antennaclaim.Config {
	return photosOn(func(c *antennaclaim.Config) {
		c.Photos = &antennaclaim.PhotoConfig{AutoApproveVerified: true}
		if mod != nil {
			mod(c.Photos)
		}
	})
}

// verifiedOwnerRig is the common start: details in force and a verified
// owner (ownerAID, generation 1), with guards wired that block nothing.
func verifiedOwnerRig(t *testing.T, cfg *antennaclaim.Config) *claimRig {
	t.Helper()
	r := newClaimRig(t, cfg)
	r.runner.photos.guards = &photoGuards{blacklisted: func(string) bool { return false }}
	r.verifiedOwner()
	return r
}

// verifiedOwner puts details in force and adds a verified owner (ownerAID,
// generation 1).
func (r *claimRig) verifiedOwner() {
	r.t.Helper()
	r.approvedDetails(claimA, claimCode, nil)
	r.ownerAccount(ownerAID, 1, "verified", "active")
}

// ownerUploadPrimary is ownerUpload with "make primary when approved".
func (r *claimRig) ownerUploadPrimary(id string) antennaclaim.Result {
	r.t.Helper()
	f := r.inboxPhoto(id)
	r.enqueue(antennaclaim.Command{RequestID: id, Op: antennaclaim.OpPhotoSubmit, PhotoID: id, ClaimID: claimA, Photo: &f,
		AccountID: ownerAID, AccountGen: 1, PrimaryOnApprove: true})
	r.runner.RunOnce(context.Background())
	r.clock = r.clock.Add(time.Second)
	return r.result(id)
}

// photoRowM4 is a stored photo row as M4 cares about it.
type photoRowM4 struct {
	status   string
	auto     bool
	reviewed sql.NullInt64
}

func (r *claimRig) rowM4(id string) photoRowM4 {
	r.t.Helper()
	var p photoRowM4
	if err := r.store.db.QueryRow(`SELECT status, auto_approved, reviewed_at FROM node_claim_photos WHERE photo_id = ?`, id).
		Scan(&p.status, &p.auto, &p.reviewed); err != nil {
		r.t.Fatalf("photo %s: %v", id, err)
	}
	return p
}

// wantPendingM4 checks that photo id was kept for review, untouched by M4.
func (r *claimRig) wantPendingM4(what, id string) {
	r.t.Helper()
	if p := r.rowM4(id); p.status != antennaclaim.PhotoPending || p.auto || p.reviewed.Valid {
		r.t.Fatalf("%s: photo %s is %+v, want pending, not auto, not reviewed", what, id, p)
	}
}

// With the switch on, a verified owner's upload is approved at once and
// marked auto, with the approval time of the ingestor's clock; as the
// node's first approved photo it is the primary.
func TestPhoto1304M4_VerifiedOwnerAutoApproved(t *testing.T) {
	r := verifiedOwnerRig(t, autoOn(nil))
	at := r.clock.UnixMilli()
	res := r.ownerUpload(photo1, claimA, ownerAID, 1)
	if res.Status != antennaclaim.PhotoApproved || res.ClaimID != claimA {
		t.Fatalf("owner upload: %+v", res)
	}
	p := r.rowM4(photo1)
	if p.status != antennaclaim.PhotoApproved || !p.auto || !p.reviewed.Valid || p.reviewed.Int64 != at {
		t.Fatalf("row %+v, want approved, auto, reviewed at %d", p, at)
	}
	if st := r.photo(photo1); !st.stored || st.inbox {
		t.Fatalf("files: %+v", st)
	}
	if got := r.approvedOrder(); len(got) != 1 || got[0] != photo1 {
		t.Fatalf("order %v: the first auto-approved photo is the primary", got)
	}
}

// Each condition failing alone keeps the photo pending (or, for the
// conditions the owner route already enforces, refused as before M4);
// nothing is ever auto-approved.
func TestPhoto1304M4_EachConditionAloneKeepsPending(t *testing.T) {
	for name, tc := range map[string]struct {
		cfg    *antennaclaim.Config
		setup  func(r *claimRig)
		upload func(r *claimRig) antennaclaim.Result
		refuse error // the owner route's own refusal, when it applies
	}{
		"1 switch off": {cfg: photosOn(nil)},
		"1 switch off explicitly": {cfg: photosOn(func(c *antennaclaim.Config) {
			c.Photos = &antennaclaim.PhotoConfig{AutoApproveVerified: false}
		})},
		"2 claim-id route": {upload: func(r *claimRig) antennaclaim.Result { return r.uploadPhoto(photo1, claimA) }},
		"2 self-reported link": {setup: func(r *claimRig) {
			r.store.db.Exec(`UPDATE account_node_links SET tier = 'self_reported', proof_hash = NULL, method = 'admin_login'`)
		}, refuse: errPhotoOwner},
		"2 stale session generation": {upload: func(r *claimRig) antennaclaim.Result {
			return r.ownerUpload(photo1, claimA, ownerAID, 2)
		}, refuse: errPhotoOwner},
		"4 node blacklisted": {setup: func(r *claimRig) {
			pk := r.pk
			r.runner.photos.guards.blacklisted = func(k string) bool { return strings.EqualFold(k, pk) }
		}},
		"4 companion blacklisted": {setup: func(r *claimRig) {
			companion := strings.Repeat("ce", 32)
			if _, err := r.store.db.Exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at)
				VALUES (?, ?, ?, 1)`, strings.Repeat("5", 32), ownerAID, companion); err != nil {
				r.t.Fatal(err)
			}
			r.runner.photos.guards.blacklisted = func(k string) bool { return k == companion }
		}},
		"5 probation": {setup: func(r *claimRig) {
			r.ownerAccount(otherAID, 1, "verified", "active") // made at 1, before this owner joined
			r.store.db.Exec(`UPDATE account_node_links SET created_at = ? WHERE account_id = ?`, r.clock.Add(-time.Hour).UnixMilli(), ownerAID)
			r.runner.photos.guards.probation = 72 * time.Hour
		}},
		"5 open objection": {setup: func(r *claimRig) {
			r.ownerAccount(otherAID, 1, "verified", "active")
			if _, err := r.store.db.Exec(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at)
				VALUES (?, ?, ?, 'other', 'open', 1)`, strings.Repeat("6", 32), ownerLink, otherAID); err != nil {
				r.t.Fatal(err)
			}
		}},
		"6 auto cap reached in 24 h": {cfg: autoOn(func(p *antennaclaim.PhotoConfig) { p.MaxApprovedPerNode = 1 }), setup: func(r *claimRig) {
			if res := r.ownerUpload(photo2, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoApproved {
				r.t.Fatalf("first upload: %+v", res)
			}
			r.clock = r.clock.Add(23 * time.Hour)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := tc.cfg
			if cfg == nil {
				cfg = autoOn(nil)
			}
			r := verifiedOwnerRig(t, cfg)
			if tc.setup != nil {
				tc.setup(r)
			}
			upload := tc.upload
			if upload == nil {
				upload = func(r *claimRig) antennaclaim.Result { return r.ownerUpload(photo1, claimA, ownerAID, 1) }
			}
			res := upload(r)
			if tc.refuse != nil {
				if res.Status != antennaclaim.RequestError || res.Error != tc.refuse.Error() {
					t.Fatalf("result %+v, want the refusal %q", res, tc.refuse)
				}
				r.wantGone("refused", photo1)
				return
			}
			if res.Status != antennaclaim.PhotoPending {
				t.Fatalf("result %+v, want pending", res)
			}
			r.wantPendingM4(name, photo1)
		})
	}
	// 3: the owner route refuses details that are not servable (here a
	// details claim still waiting for the administrator), as before M4.
	t.Run("3 details not in force", func(t *testing.T) {
		r := newClaimRig(t, autoOn(nil))
		r.provenDetails(claimA, claimCode, nil)
		r.ownerAccount(ownerAID, 1, "verified", "active")
		if res := r.ownerUpload(photo1, claimA, ownerAID, 1); res.Error != errPhotoOwnerHeld.Error() {
			t.Fatalf("result %+v", res)
		}
		r.wantGone("not servable", photo1)
	})
}

// The 24 h auto cap (Q9) counts this node's auto-approvals, by their
// approval time, from the ingestor's own record: an auto-approved photo
// evicted (or removed) since still counts, so upload, auto-approve and
// evict cannot loop. Past 24 h the next upload is auto-approved again, an
// administrator's approvals do not count, and the prune drops records
// older than the window.
func TestPhoto1304M4_AutoCapWindow(t *testing.T) {
	r := verifiedOwnerRig(t, autoOn(func(p *antennaclaim.PhotoConfig) { p.MaxApprovedPerNode = 3 }))
	r.mustUpload(photo4)
	r.mustApprove(photo4) // an administrator's approval: not counted
	for _, id := range []string{photo1, photo2} {
		if res := r.ownerUpload(id, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoApproved {
			t.Fatalf("upload %s: %+v", id, res)
		}
	}
	r.clock = r.clock.Add(time.Hour)
	if res := r.ownerUpload(photo5, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("third auto upload within the cap of 3: %+v", res)
	}
	// At the approved cap of 3, photo5 evicted photo1 (the oldest that is
	// not the primary photo4); photo1's auto-approval still counts.
	r.wantGone("evicted by the third auto-approval", photo1)
	if res := r.ownerUpload(photo3, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoPending {
		t.Fatalf("fourth upload in 24 h: %+v, want pending", res)
	}
	r.wantPendingM4("over the auto cap", photo3)
	// 24 h after the first two, two slots of the window are free again.
	r.clock = r.clock.Add(23 * time.Hour)
	const photo6 = "6000000000000006"
	if res := r.ownerUpload(photo6, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("upload after 24 h: %+v", res)
	}
	r.runner.Prune(context.Background())
	var records int
	r.store.db.QueryRow(`SELECT COUNT(*) FROM node_claim_photo_auto_approvals`).Scan(&records)
	if records != 2 { // photo5 and photo6; photo1 and photo2 left the window
		t.Fatalf("auto-approval records after the prune: %d, want 2", records)
	}
}

// An auto-approval places and evicts exactly as an administrator's
// approval: last in the order, or first with "make primary when
// approved"; at maxApprovedPerNode the oldest approved photo that is not
// the primary is deleted, row and files.
func TestPhoto1304M4_PlacementAndEviction(t *testing.T) {
	r := verifiedOwnerRig(t, autoOn(func(p *antennaclaim.PhotoConfig) { p.MaxApprovedPerNode = 3 }))
	r.mustUpload(photo1, photo2)
	r.mustApprove(photo1, photo2) // reviewed by the administrator: primary photo1
	if res := r.ownerUpload(photo3, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("auto upload: %+v", res)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != photo1+","+photo2+","+photo3 {
		t.Fatalf("order %s: an auto-approval goes last", got)
	}
	// At the cap: photo2 (oldest that is not the primary) makes way, and
	// the new photo goes first.
	if res := r.ownerUploadPrimary(photo4); res.Status != antennaclaim.PhotoApproved {
		t.Fatalf("auto upload with primary: %+v", res)
	}
	if got := strings.Join(r.approvedOrder(), ","); got != photo4+","+photo1+","+photo3 {
		t.Fatalf("order %s, want photo4 first and photo2 evicted", got)
	}
	r.wantGone("evicted by an auto-approval", photo2)
	if p := r.rowM4(photo4); !p.auto {
		t.Fatalf("photo4 %+v", p)
	}
	if p := r.rowM4(photo1); p.auto {
		t.Fatalf("the administrator's approval marked auto: %+v", p)
	}
	// Removed after auto-approval: the normal reject path.
	if res := r.decidePhoto(antennaclaim.OpPhotoReject, photo4); res.Status != antennaclaim.PhotoRejected {
		t.Fatalf("reject: %+v", res)
	}
	r.wantGone("rejected", photo4)
}

// Every cap runs first and unchanged: the per-node and global pending caps
// and the store cap refuse an upload that would have been auto-approved.
func TestPhoto1304M4_CapsStillRefuse(t *testing.T) {
	t.Run("per-node pending", func(t *testing.T) {
		r := verifiedOwnerRig(t, autoOn(func(p *antennaclaim.PhotoConfig) { p.MaxPendingPerNode = 2 }))
		r.mustUpload(photo1, photo2)
		if res := r.ownerUpload(photo3, claimA, ownerAID, 1); res.Error != errPhotosPendingNode(2).Error() {
			t.Fatalf("result %+v", res)
		}
		r.wantGone("per-node cap", photo3)
	})
	t.Run("global pending", func(t *testing.T) {
		r := verifiedOwnerRig(t, autoOn(func(p *antennaclaim.PhotoConfig) { p.MaxPending = 1 }))
		if _, err := r.store.db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at)
			VALUES (?, ?, ?, 'pending', ?, ?, 100, 10, 10, ?)`, photo5, claimA, strings.Repeat("c", 64), strings.Repeat("a", 64), strings.Repeat("a", 64), r.clock.UnixMilli()); err != nil {
			t.Fatal(err)
		}
		if res := r.ownerUpload(photo1, claimA, ownerAID, 1); res.Error != errPhotosPending.Error() {
			t.Fatalf("result %+v", res)
		}
		r.wantGone("global cap", photo1)
	})
	t.Run("store bytes", func(t *testing.T) {
		r := verifiedOwnerRig(t, autoOn(func(p *antennaclaim.PhotoConfig) { p.MaxStoreMiB = 1 }))
		if _, err := r.store.db.Exec(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
			VALUES (?, ?, ?, 'approved', ?, ?, ?, 10, 10, 1, 1)`, photo5, claimA, r.pk, strings.Repeat("a", 64), strings.Repeat("a", 64), 1<<20-100); err != nil {
			t.Fatal(err)
		}
		if res := r.ownerUpload(photo1, claimA, ownerAID, 1); res.Error != errPhotoStoreFull.Error() {
			t.Fatalf("result %+v", res)
		}
		r.wantGone("store full", photo1)
	})
}

// The guards fail closed (review of #1376, F1): a runner whose blacklist
// or guards were never wired auto-approves nothing, where it would
// otherwise skip F16 and Q9.
func TestPhoto1304M4_UnwiredGuardsFailClosed(t *testing.T) {
	for name, guards := range map[string]*photoGuards{
		"no guards":    nil,
		"no blacklist": {probation: 0},
	} {
		t.Run(name, func(t *testing.T) {
			r := verifiedOwnerRig(t, autoOn(nil))
			r.runner.photos.guards = guards
			if res := r.ownerUpload(photo1, claimA, ownerAID, 1); res.Status != antennaclaim.PhotoPending {
				t.Fatalf("result %+v, want pending", res)
			}
			r.wantPendingM4(name, photo1)
		})
	}
	// newAntennaClaimRunner alone wires no guards: only the ingestor's
	// constructor does.
	if g := newAntennaClaimRunner(&Store{path: filepath.Join(t.TempDir(), "test.db")}, autoOn(nil)).photos.guards; g != nil {
		t.Fatalf("newAntennaClaimRunner wired guards %+v", g)
	}
}

// The runner main starts takes nodeBlacklist and accounts.probationHours
// from the ingestor config (review of #1376, F1): each keeps a verified
// owner's upload pending through that constructor, and with neither the
// upload is auto-approved.
func TestPhoto1304M4_IngestorConfigWiresGuards(t *testing.T) {
	pub, _ := testKey(1)
	pk := hex.EncodeToString(pub)
	hours := 72
	for name, tc := range map[string]struct {
		cfg   func() *Config // a fresh Config: it holds a sync.Once
		setup func(r *claimRig)
		want  string
	}{
		"neither": {cfg: func() *Config { return &Config{} }, want: antennaclaim.PhotoApproved},
		"nodeBlacklist": {cfg: func() *Config {
			return &Config{NodeBlacklist: []string{" " + strings.ToUpper(pk) + " "}}
		}, want: antennaclaim.PhotoPending},
		"companion in nodeBlacklist": {cfg: func() *Config {
			return &Config{NodeBlacklist: []string{strings.Repeat("ce", 32)}}
		}, setup: func(r *claimRig) {
			if _, err := r.store.db.Exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at)
				VALUES (?, ?, ?, 1)`, strings.Repeat("5", 32), ownerAID, strings.Repeat("ce", 32)); err != nil {
				r.t.Fatal(err)
			}
		}, want: antennaclaim.PhotoPending},
		"accounts.probationHours": {cfg: func() *Config {
			return &Config{Accounts: &account.Config{ProbationHours: &hours}}
		}, setup: func(r *claimRig) {
			r.ownerAccount(otherAID, 1, "verified", "active") // made at 1, before this owner joined
			r.store.db.Exec(`UPDATE account_node_links SET created_at = ? WHERE account_id = ?`, r.clock.Add(-time.Hour).UnixMilli(), ownerAID)
		}, want: antennaclaim.PhotoPending},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := tc.cfg()
			cfg.AntennaClaims = autoOn(nil)
			r := newClaimRig(t, cfg.AntennaClaims)
			r.runner = newIngestorAntennaClaimRunner(r.store, cfg)
			r.runner.now = func() time.Time { return r.clock }
			r.store.antennaClaims = r.runner
			if r.pk != pk {
				t.Fatalf("rig key %s, want %s", r.pk, pk)
			}
			r.verifiedOwner()
			if tc.setup != nil {
				tc.setup(r)
			}
			res := r.ownerUpload(photo1, claimA, ownerAID, 1)
			if res.Status != tc.want {
				t.Fatalf("result %+v, want %s", res, tc.want)
			}
			if tc.want == antennaclaim.PhotoPending {
				r.wantPendingM4(name, photo1)
			} else if p := r.rowM4(photo1); !p.auto {
				t.Fatalf("row %+v, want auto-approved", p)
			}
		})
	}
}

// With the switch off nothing changes: the same owner upload stores exactly
// the row it stored before M4, and none of the auto-approve checks run
// (the blacklist is never consulted).
func TestPhoto1304M4_SwitchOffUnchanged(t *testing.T) {
	for name, cfg := range map[string]*antennaclaim.Config{
		"no key": photosOn(nil),
		"false":  photosOn(func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{AutoApproveVerified: false} }),
		// On, but photos off: the switch has no effect.
		"photos off": autoOn(func(p *antennaclaim.PhotoConfig) { off := false; p.Enabled = &off }),
	} {
		t.Run(name, func(t *testing.T) {
			r := verifiedOwnerRig(t, cfg)
			r.runner.photos.guards.blacklisted = func(string) bool { t.Fatal("the blacklist was consulted with the switch off"); return true }
			if r.runner.photos.autoApprove {
				t.Fatal("auto-approve resolved on")
			}
			res := r.ownerUploadPrimary(photo1)
			if name == "photos off" {
				if res.Error != errPhotosDisabled.Error() {
					t.Fatalf("result %+v", res)
				}
				return
			}
			if res.Status != antennaclaim.PhotoPending || res.ClaimID != claimA {
				t.Fatalf("result %+v", res)
			}
			var got struct {
				status          string
				position        int64
				primary, auto   bool
				reviewed        sql.NullInt64
				created, nbytes int64
			}
			if err := r.store.db.QueryRow(`SELECT status, position, primary_on_approve, auto_approved, reviewed_at, created_at, bytes
				FROM node_claim_photos WHERE photo_id = ?`, photo1).Scan(&got.status, &got.position, &got.primary, &got.auto, &got.reviewed, &got.created, &got.nbytes); err != nil {
				t.Fatal(err)
			}
			if got.status != "pending" || got.position != 0 || !got.primary || got.auto || got.reviewed.Valid || got.created == 0 || got.nbytes == 0 {
				t.Fatalf("row %+v", got)
			}
		})
	}
}

// The switch is logged at startup: a warning while it is on, a note that
// it has no effect while photos are off, nothing while it is off.
func TestPhoto1304M4_StartupWarning(t *testing.T) {
	// Goroutines of earlier tests (async migrations) may still log: the
	// writer is locked, and no database is opened here (the runner only
	// needs the path).
	buf := &lockedLog{}
	log.SetOutput(buf)
	defer log.SetOutput(os.Stderr)
	store := &Store{path: filepath.Join(t.TempDir(), "test.db")}
	for _, tc := range []struct {
		name string
		cfg  *antennaclaim.Config
		want string
	}{
		{"on", autoOn(nil), "WARNING: antennaClaims.photos.autoApproveVerified is on"},
		{"on, photos off", autoOn(func(p *antennaclaim.PhotoConfig) { off := false; p.Enabled = &off }), "antennaClaims.photos.autoApproveVerified is set but has no effect"},
		{"off", photosOn(nil), ""},
		{"nil config", nil, ""},
	} {
		buf.reset()
		newAntennaClaimRunner(store, tc.cfg)
		out := buf.String()
		if tc.want == "" {
			if strings.Contains(out, "autoApproveVerified") {
				t.Errorf("%s: logged %q", tc.name, out)
			}
			continue
		}
		if !strings.Contains(out, tc.want) {
			t.Errorf("%s: logged %q, want %q", tc.name, out, tc.want)
		}
	}
}

// lockedLog is a log writer safe for concurrent loggers.
type lockedLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *lockedLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func (l *lockedLog) reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.buf.Reset()
}

// F14: the ingestor reads the switch by its exact spelling only; a case
// variant that encoding/json would decode stays off.
func TestPhoto1304M4_ConfigExactSpelling(t *testing.T) {
	for _, tc := range []struct {
		photos string
		want   bool
	}{
		{`{"autoApproveVerified": true}`, true},
		{`{"autoApproveVerified": false}`, false},
		{`{"AutoApproveVerified": true}`, false},
		{`{"autoapproveverified": true}`, false},
		{`{}`, false},
	} {
		path := filepath.Join(t.TempDir(), "config.json")
		raw := `{"apiKey":"` + strings.Repeat("k", 40) + `","antennaClaims":{"enabled":true,"detailsEnabled":true,"photos":` + tc.photos + `}}`
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(path)
		if err != nil {
			t.Fatalf("%s: %v", tc.photos, err)
		}
		if got := cfg.AntennaClaims.PhotoAutoApproveRequested(); got != tc.want {
			t.Errorf("%s: switch %v, want %v", tc.photos, got, tc.want)
		}
	}
}
